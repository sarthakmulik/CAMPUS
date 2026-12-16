-- 0110: Communities Phase 1 — Critical Bug Fixes & Security/Privacy Hardening
--
-- Additive migration fixing:
--   1. Reporter identity privacy in list_club_reports() (never expose reporter PII to community moderators)
--   2. Archived community feed & post media read-only retention (posts + media remain readable per privacy rules while writes stay blocked)
--   3. Banned-user rejection across club_id_by_slug(), club_detail(), list_clubs(), list_club_posts(), list_club_members(), list_club_events()
--   4. Pending-membership isolation on hidden communities
--   5. Escaped ILIKE wildcard search via escape_like_pattern() + EXPLICIT ESCAPE '\'
--   6. Failure-safe resource upload limits & atomic delete_club_resource() RPC

-- -------------------------------------------------------------------------- --
-- 1. Helpers: safe ILIKE escaping + self-only ban check (no enumeration)      --
-- -------------------------------------------------------------------------- --

create or replace function public.escape_like_pattern(p_text text)
returns text
language sql
immutable
strict
set search_path = ''
as $$
  select replace(replace(replace(p_text, '\', '\\'), '%', '\%'), '_', '\_')
$$;

revoke all on function public.escape_like_pattern(text) from public;
grant execute on function public.escape_like_pattern(text) to anon, authenticated;

-- Self-scoped ban check usable inside RLS policies and SECURITY DEFINER RPCs
-- without ever allowing callers to probe another user's ban status.
create or replace function public.am_i_club_banned(p_club uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select case
    when auth.uid() is null then false
    else exists (
      select 1
      from public.club_members cm
      where cm.club_id = p_club
        and cm.user_id = auth.uid()
        and cm.status = 'banned'
    )
  end
$$;

revoke all on function public.am_i_club_banned(uuid) from public;
grant execute on function public.am_i_club_banned(uuid) to anon, authenticated;

-- -------------------------------------------------------------------------- --
-- 2. Task 2 — Reporter identity privacy in community moderation               --
-- -------------------------------------------------------------------------- --
-- Platform staff continue using staff_list_reports() (guarded by
-- has_op('moderation.read')). Community moderators never receive reporter_id,
-- username, or display_name.

drop function if exists public.list_club_reports(uuid);
create function public.list_club_reports(p_club uuid)
returns table (
  id uuid,
  reason text,
  details text,
  status text,
  created_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select r.id, r.reason, r.details, r.status::text, r.created_at
  from public.reports r
  where r.club_id = p_club
    and public.is_club_moderator(p_club, auth.uid())
  order by r.created_at desc
  limit 100
$$;

revoke all on function public.list_club_reports(uuid) from public, anon;
grant execute on function public.list_club_reports(uuid) to authenticated;

-- -------------------------------------------------------------------------- --
-- 3. Task 3 & Task 4 — Archived feed read-only access + ban isolation         --
-- -------------------------------------------------------------------------- --

create or replace function public.list_club_posts(
  p_club uuid,
  p_limit integer default 20,
  p_offset integer default 0
)
returns table (
  id uuid,
  body text,
  kind public.post_kind,
  media_urls text[],
  is_anonymous boolean,
  created_at timestamptz,
  edited_at timestamptz,
  author_id uuid,
  author_display_name text,
  author_username text,
  author_avatar_url text,
  author_is_verified boolean,
  college_id uuid,
  college_short_name text,
  like_count bigint,
  comment_count bigint,
  liked_by_me boolean,
  is_pinned boolean
)
language sql
stable
security definer
set search_path = public
as $$
  select
    p.id, p.body, p.kind, p.media_urls, p.is_anonymous, p.created_at, p.edited_at,
    p.author_id, pr.display_name, pr.username, pr.avatar_url, pr.is_verified,
    p.college_id, c.short_name,
    (select count(*) from public.post_likes l where l.post_id = p.id),
    (select count(*) from public.post_comments cc where cc.post_id = p.id),
    coalesce((select true from public.post_likes l where l.post_id = p.id and l.user_id = auth.uid()), false),
    exists (select 1 from public.club_pinned_posts pp where pp.post_id = p.id)
  from public.posts p
  left join public.profiles pr on pr.id = p.author_id
  left join public.colleges c on c.id = p.college_id
  where p.community_id = p_club
    and p.is_published = true
    and p.is_anonymous = false
    and not public.am_i_club_banned(p_club)
    and exists (
      select 1
      from public.clubs cl
      where cl.id = p_club
        and (
          cl.privacy = 'public'
          or public.is_club_active_member(p_club, auth.uid())
        )
    )
  order by exists (select 1 from public.club_pinned_posts pp2 where pp2.post_id = p.id) desc,
    p.created_at desc
  limit least(greatest(coalesce(p_limit, 20), 1), 50)
  offset greatest(coalesce(p_offset, 0), 0)
$$;

revoke all on function public.list_club_posts(uuid, integer, integer) from public;
grant execute on function public.list_club_posts(uuid, integer, integer) to anon, authenticated;

-- Consolidate published post reads into one policy ("post visibility by
-- audience") so 0049's college audience restriction is preserved everywhere,
-- while archived community posts remain readable under privacy/active-member
-- rules and banned users are excluded.
drop policy if exists "published posts readable" on public.posts;
drop policy if exists "post visibility by audience" on public.posts;
create policy "post visibility by audience" on public.posts
  for select
  using (
    is_published = true
    and public.post_visible_to(audience, college_id, author_id)
    and (
      community_id is null
      or (
        not public.am_i_club_banned(public.posts.community_id)
        and exists (
          select 1
          from public.clubs c
          where c.id = public.posts.community_id
            and (
              c.privacy = 'public'
              or public.is_club_active_member(c.id, auth.uid())
            )
        )
      )
    )
  );

-- Keep legacy Supabase Storage `media` bucket signing (0051/0053) working for
-- archived community posts while preserving moderation.read, plain-post audience
-- checks, and banned-user exclusion.
create or replace function public.can_view_media_object(p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.post_media_gate g
    join public.posts p on p.id = g.post_id
    left join public.clubs c on c.id = p.community_id
    where g.name = p_name
      and p.is_published = true
      and (
        public.has_op('moderation.read')
        or (
          p.community_id is null
          and public.post_visible_to(p.audience, p.college_id, p.author_id)
        )
        or (
          c.id is not null
          and public.post_visible_to(p.audience, p.college_id, p.author_id)
          and not public.am_i_club_banned(c.id)
          and (
            c.privacy = 'public'
            or public.is_club_active_member(c.id, auth.uid())
          )
        )
      )
  )
$$;

revoke all on function public.can_view_media_object(text) from public;
grant execute on function public.can_view_media_object(text) to anon, authenticated;

-- Keep signed media access working for archived community posts (built on 0104).
create or replace function public.authorize_media_access(
  p_canonical_url text,
  p_post_id uuid default null
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (
    exists (
      select 1
      from public.posts p
      where p.is_published = true
        and (p_post_id is null or p.id = p_post_id)
        and (
          coalesce(p.media_urls, '{}') @> array[p_canonical_url]
          or p.thumbnail_url = p_canonical_url
        )
        and public.post_visible_to(p.audience, p.college_id, p.author_id)
        and (
          not public.author_hidden(p.author_id)
          or exists (
            select 1 from public.staff_accounts sa
            where sa.user_id = auth.uid()
              and sa.is_active
          )
        )
        and (
          p.community_id is null
          or (
            not public.am_i_club_banned(p.community_id)
            and exists (
              select 1
              from public.clubs c
              where c.id = p.community_id
                and (
                  c.privacy = 'public'
                  or public.is_club_active_member(c.id, auth.uid())
                )
            )
          )
        )
        and (
          auth.uid() is null
          or p.author_id = auth.uid()
          or exists (
            select 1 from public.staff_accounts sa
            where sa.user_id = auth.uid()
              and sa.is_active
          )
          or (
            not exists (
              select 1
              from public.user_blocks b
              where (b.blocker_id = auth.uid() and b.blocked_id = p.author_id)
                 or (b.blocker_id = p.author_id and b.blocked_id = auth.uid())
            )
            and not exists (
              select 1
              from public.user_mutes m
              where m.blocker_id = auth.uid()
                and m.blocked_id = p.author_id
            )
          )
        )
    )
    or exists (
      select 1
      from public.ad_campaigns c
      where (
          c.creative_path = p_canonical_url
          or c.creative_thumb_path = p_canonical_url
          or exists (
            select 1
            from jsonb_array_elements(coalesce(c.creative_slides, '[]'::jsonb)) as s
            where s ->> 'media_url' = p_canonical_url
               or s ->> 'thumb_url' = p_canonical_url
          )
          or exists (
            select 1
            from jsonb_array_elements(coalesce(c.collection_items, '[]'::jsonb)) as item
            where item ->> 'image_url' = p_canonical_url
          )
        )
        and (
          public.is_admin()
          or c.owner_profile_id = auth.uid()
          or (
            c.status = 'active'
            and now() >= c.start_at
            and now() <= c.end_at
            and (
              public.ad_campaign_targets_viewer(c.id)
              or c.qr_enabled = true
            )
          )
          or (
            c.qr_enabled = true
            and c.status in ('active', 'scheduled')
          )
        )
    )
  )
$$;

revoke all on function public.authorize_media_access(text, uuid) from public;
grant execute on function public.authorize_media_access(text, uuid) to anon, authenticated;

-- Archived communities remain strictly read-only across pins, resources, events.
create or replace function public.set_club_post_pin(p_club uuid, p_post uuid, p_pinned boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_club_moderator(p_club, auth.uid()) then
    raise exception 'Only owners and moderators pin posts.';
  end if;
  if exists (select 1 from public.clubs where id = p_club and archived_at is not null) then
    raise exception 'Archived communities are read-only.';
  end if;
  if not exists (select 1 from public.posts where id = p_post and community_id = p_club) then
    raise exception 'That post does not belong to this community.';
  end if;
  if p_pinned then
    insert into public.club_pinned_posts (club_id, post_id, pinned_by)
    values (p_club, p_post, auth.uid())
    on conflict (club_id, post_id) do nothing;
  else
    delete from public.club_pinned_posts where club_id = p_club and post_id = p_post;
  end if;
end $$;

revoke all on function public.set_club_post_pin(uuid, uuid, boolean) from public, anon;
grant execute on function public.set_club_post_pin(uuid, uuid, boolean) to authenticated;

-- -------------------------------------------------------------------------- --
-- 4. Task 4 & Task 5 — Reject banned users + escape ILIKE search wildcards   --
-- -------------------------------------------------------------------------- --

create or replace function public.club_id_by_slug(p_slug text)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select c.id
  from public.clubs c
  where lower(btrim(p_slug)) = lower(c.slug)
    and not public.am_i_club_banned(c.id)
    and (
      (c.archived_at is null and c.privacy <> 'hidden')
      or public.is_club_active_member(c.id, auth.uid())
    )
  limit 1
$$;

revoke all on function public.club_id_by_slug(text) from public;
grant execute on function public.club_id_by_slug(text) to anon, authenticated;

create or replace function public.club_detail(p_club uuid)
returns table (
  id uuid,
  slug text,
  name text,
  description text,
  logo_url text,
  cover_image_url text,
  category text,
  privacy text,
  scope text,
  rules text,
  college_id uuid,
  college_name text,
  college_short_name text,
  member_count bigint,
  post_count bigint,
  event_count bigint,
  creator_id uuid,
  creator_name text,
  creator_username text,
  my_status text,
  my_role text,
  archived boolean,
  created_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select
    c.id, c.slug, c.name, c.description, c.logo_url, c.cover_image_url,
    c.category, c.privacy, c.scope, c.rules,
    c.college_id, col.name, col.short_name,
    (select count(*) from public.club_members m where m.club_id = c.id and m.status = 'active'),
    (select count(*) from public.posts p where p.community_id = c.id and p.is_published = true),
    (select count(*) from public.events e where e.club_id = c.id and e.cancelled_at is null and e.starts_at > now()),
    c.created_by, cr.display_name, cr.username,
    me.status, me.role,
    c.archived_at is not null,
    c.created_at
  from public.clubs c
  left join public.colleges col on col.id = c.college_id
  left join public.profiles cr on cr.id = c.created_by
  left join public.club_members me
    on me.club_id = c.id and me.user_id = auth.uid()
  where c.id = p_club
    and coalesce(me.status, '') <> 'banned'
    and (c.privacy <> 'hidden' or me.status = 'active')
$$;

revoke all on function public.club_detail(uuid) from public;
grant execute on function public.club_detail(uuid) to anon, authenticated;

create or replace function public.list_clubs(
  p_query text default '',
  p_scope text default 'any',
  p_category text default 'any',
  p_college_id uuid default null,
  p_membership text default 'any',
  p_sort text default 'popular',
  p_limit integer default 24,
  p_offset integer default 0
)
returns table (
  id uuid,
  slug text,
  name text,
  description text,
  logo_url text,
  cover_image_url text,
  category text,
  privacy text,
  scope text,
  college_id uuid,
  college_name text,
  college_short_name text,
  member_count bigint,
  recent_post_at timestamptz,
  my_status text,
  my_role text,
  created_at timestamptz,
  created_by uuid,
  creator_name text
)
language sql
stable
security definer
set search_path = public
as $$
  select
    c.id, c.slug, c.name, c.description, c.logo_url, c.cover_image_url,
    c.category, c.privacy, c.scope,
    c.college_id,
    col.name, col.short_name,
    (select count(*) from public.club_members m where m.club_id = c.id and m.status = 'active'),
    (select max(p.created_at) from public.posts p where p.community_id = c.id),
    me.status, me.role,
    c.created_at, c.created_by,
    cr.display_name
  from public.clubs c
  left join public.colleges col on col.id = c.college_id
  left join public.profiles cr on cr.id = c.created_by
  left join public.club_members me
    on me.club_id = c.id and me.user_id = auth.uid()
  where c.archived_at is null
    and coalesce(me.status, '') <> 'banned'
    and (c.privacy <> 'hidden' or me.status = 'active')
    and (
      coalesce(btrim(p_query), '') = ''
      or c.name ilike '%' || public.escape_like_pattern(btrim(p_query)) || '%' escape '\'
      or c.description ilike '%' || public.escape_like_pattern(btrim(p_query)) || '%' escape '\'
    )
    and (p_scope = 'any' or c.scope = p_scope)
    and (p_category = 'any' or c.category = p_category)
    and (p_college_id is null or c.college_id = p_college_id)
    and (p_membership <> 'member' or me.status = 'active')
  order by
    case when p_sort = 'new' then (extract(epoch from c.created_at) * -1)
      when p_sort = 'relevant' then (case when me.status = 'active' then 0 else 1 end) * 1e18 + (extract(epoch from c.created_at) * -1)
      else 0 end,
    case when p_sort = 'popular' then (select count(*) from public.club_members mm where mm.club_id = c.id and mm.status = 'active') end desc nulls last,
    c.name asc
  limit least(greatest(coalesce(p_limit, 24), 1), 60)
  offset greatest(coalesce(p_offset, 0), 0)
$$;

revoke all on function public.list_clubs(text, text, text, uuid, text, text, integer, integer) from public;
grant execute on function public.list_clubs(text, text, text, uuid, text, text, integer, integer) to anon, authenticated;

create or replace function public.list_club_members(
  p_club uuid,
  p_query text default '',
  p_limit integer default 50,
  p_offset integer default 0
)
returns table (
  user_id uuid,
  username text,
  display_name text,
  avatar_url text,
  is_verified boolean,
  role text,
  status text,
  joined_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select
    cm.user_id, pr.username, pr.display_name, pr.avatar_url, pr.is_verified,
    cm.role, cm.status, cm.joined_at
  from public.club_members cm
  left join public.profiles pr on pr.id = cm.user_id
  where cm.club_id = p_club
    and cm.status = 'active'
    and not public.am_i_club_banned(p_club)
    and (
      public.is_club_active_member(p_club, auth.uid())
      or exists (
        select 1 from public.clubs c2
        where c2.id = p_club and c2.privacy = 'public' and c2.archived_at is null
      )
    )
    and (
      coalesce(btrim(p_query), '') = ''
      or pr.display_name ilike '%' || public.escape_like_pattern(btrim(p_query)) || '%' escape '\'
      or pr.username ilike '%' || public.escape_like_pattern(btrim(p_query)) || '%' escape '\'
    )
  order by case cm.role when 'owner' then 0 when 'admin' then 0 when 'moderator' then 1 else 2 end,
    cm.joined_at asc
  limit least(greatest(coalesce(p_limit, 50), 1), 200)
  offset greatest(coalesce(p_offset, 0), 0)
$$;

revoke all on function public.list_club_members(uuid, text, integer, integer) from public;
grant execute on function public.list_club_members(uuid, text, integer, integer) to anon, authenticated;

create or replace function public.list_club_events(p_club uuid)
returns table (
  id uuid,
  title text,
  description text,
  venue text,
  cover_url text,
  registration_url text,
  starts_at timestamptz,
  ends_at timestamptz,
  capacity integer,
  going_count bigint,
  interested_count bigint,
  my_status text,
  is_organizer boolean,
  created_by uuid,
  creator_name text,
  past boolean,
  cancelled boolean
)
language sql
stable
security definer
set search_path = public
as $$
  select
    e.id, e.title, e.description, e.venue, e.cover_url, e.registration_url,
    e.starts_at, e.ends_at, e.capacity,
    (select count(*) from public.event_rsvps r where r.event_id = e.id and r.status = 'going'),
    (select count(*) from public.event_rsvps r where r.event_id = e.id and r.status = 'interested'),
    (select status from public.event_rsvps r where r.event_id = e.id and r.user_id = auth.uid()),
    (e.created_by = auth.uid()),
    e.created_by,
    cr.display_name,
    (e.starts_at < now()),
    (e.cancelled_at is not null)
  from public.events e
  left join public.profiles cr on cr.id = e.created_by
  where e.club_id = p_club
    and not public.am_i_club_banned(p_club)
    and (
      public.is_club_active_member(p_club, auth.uid())
      or exists (
        select 1 from public.clubs c where c.id = p_club and c.privacy = 'public' and c.archived_at is null
      )
    )
  order by
    (e.cancelled_at is null) desc,
    (e.starts_at > now()) desc,
    case when e.starts_at > now() then extract(epoch from e.starts_at)
      else -extract(epoch from e.starts_at) end asc
$$;

revoke all on function public.list_club_events(uuid) from public;
grant execute on function public.list_club_events(uuid) to anon, authenticated;

-- -------------------------------------------------------------------------- --
-- 5. Task 7 — Failure-safe & hardened community resources + storage bucket    --
-- -------------------------------------------------------------------------- --

-- Enforce the 25 MB limit on the private resources bucket itself.
update storage.buckets
set file_size_limit = 26214400
where id = 'resources'
  and (file_size_limit is null or file_size_limit > 26214400);

drop policy if exists "community members upload resources" on storage.objects;
create policy "community members upload resources" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'resources'
    and (storage.foldername(name))[1] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and (storage.foldername(name))[2] = auth.uid()::text
    and public.is_club_active_member((storage.foldername(name))[1]::uuid, auth.uid())
    and exists (
      select 1
      from public.clubs c
      where c.id = (storage.foldername(name))[1]::uuid
        and c.archived_at is null
    )
  );

drop policy if exists "resource owner or moderator deletes" on storage.objects;
create policy "resource owner or moderator deletes" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'resources'
    and (storage.foldername(name))[1] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and exists (
      select 1
      from public.clubs c
      where c.id = (storage.foldername(name))[1]::uuid
        and c.archived_at is null
    )
    and (
      (
        (storage.foldername(name))[2] = auth.uid()::text
        and public.is_club_active_member((storage.foldername(name))[1]::uuid, auth.uid())
      )
      or public.is_club_moderator((storage.foldername(name))[1]::uuid, auth.uid())
    )
  );

drop policy if exists "resource uploader deletes row" on public.community_resources;
drop policy if exists "resource uploader or moderator deletes row" on public.community_resources;
create policy "resource uploader or moderator deletes row" on public.community_resources
  for delete to authenticated
  using (
    exists (
      select 1
      from public.clubs c
      where c.id = club_id
        and c.archived_at is null
    )
    and (
      (uploader_id = auth.uid() and public.is_club_active_member(club_id, auth.uid()))
      or public.is_club_moderator(club_id, auth.uid())
    )
  );

create or replace function public.add_club_resource(
  p_club uuid,
  p_title text,
  p_description text default '',
  p_link_url text default '',
  p_storage_path text default null,
  p_file_name text default null,
  p_mime_type text default null,
  p_file_size bigint default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  if not public.is_club_active_member(p_club, auth.uid()) then
    raise exception 'Community resources are for members.';
  end if;
  if exists (select 1 from public.clubs where id = p_club and archived_at is not null) then
    raise exception 'Archived communities are read-only.';
  end if;
  if p_title is null or length(btrim(p_title)) < 1 then
    raise exception 'Give the resource a title.';
  end if;
  if coalesce(p_storage_path, '') <> '' and coalesce(btrim(p_link_url), '') <> '' then
    raise exception 'A resource is either a file or a link.';
  end if;
  if coalesce(p_storage_path, '') = '' and coalesce(btrim(p_link_url), '') = '' then
    raise exception 'Attach a file or add a link.';
  end if;
  if coalesce(p_storage_path, '') <> '' then
    if (storage.foldername(p_storage_path))[1] <> p_club::text
      or (storage.foldername(p_storage_path))[2] <> auth.uid()::text then
      raise exception 'That storage location is not valid for this community.';
    end if;
    if coalesce(btrim(p_file_name), '') = '' then
      raise exception 'The uploaded file is missing a filename.';
    end if;
    if p_file_size is null or p_file_size <= 0 or p_file_size > 26214400 then
      raise exception 'Files must be between 1 byte and 25 MB.';
    end if;
  end if;
  insert into public.community_resources
    (club_id, uploader_id, title, description, link_url, file_name, mime_type, file_size, storage_path)
  values (
    p_club, auth.uid(), btrim(p_title), btrim(coalesce(p_description, '')),
    btrim(coalesce(p_link_url, '')), p_file_name, p_mime_type, p_file_size, nullif(p_storage_path, '')
  )
  returning id into v_id;
  return v_id;
end $$;

revoke all on function public.add_club_resource(uuid, text, text, text, text, text, text, bigint) from public, anon;
grant execute on function public.add_club_resource(uuid, text, text, text, text, text, text, bigint) to authenticated;

create or replace function public.save_club_event(
  p_club uuid,
  p_event uuid,
  p_title text,
  p_description text,
  p_venue text,
  p_start_at timestamptz,
  p_end_at timestamptz,
  p_cover_url text,
  p_registration_url text,
  p_capacity integer
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
  v_creator uuid;
begin
  if not public.is_club_moderator(p_club, auth.uid()) then
    raise exception 'Only owners and moderators manage events.';
  end if;
  if exists (select 1 from public.clubs where id = p_club and archived_at is not null) then
    raise exception 'Archived communities are read-only.';
  end if;
  if p_title is null or length(btrim(p_title)) < 3 then
    raise exception 'Give the event a title.';
  end if;
  if p_start_at is null then
    raise exception 'Pick a start time.';
  end if;
  if p_end_at is not null and p_end_at < p_start_at then
    raise exception 'The end time must come after the start.';
  end if;
  if p_event is null then
    insert into public.events
      (club_id, created_by, title, description, venue, starts_at, ends_at, cover_url, registration_url, capacity)
    values
      (p_club, auth.uid(), btrim(p_title), btrim(coalesce(p_description, '')), nullif(btrim(coalesce(p_venue, '')), ''),
       p_start_at, p_end_at, p_cover_url, nullif(btrim(coalesce(p_registration_url, '')), ''), p_capacity)
    returning id into v_id;
    return v_id;
  end if;
  select created_by into v_creator from public.events where id = p_event and club_id = p_club;
  if v_creator is null then
    raise exception 'That event does not belong to this community.';
  end if;
  if v_creator <> auth.uid() and not public.is_club_owner(p_club, auth.uid()) then
    raise exception 'Only the organizer or the owner can edit an event.';
  end if;
  update public.events set
    title = btrim(p_title),
    description = btrim(coalesce(p_description, '')),
    venue = nullif(btrim(coalesce(p_venue, '')), ''),
    starts_at = p_start_at,
    ends_at = p_end_at,
    cover_url = p_cover_url,
    registration_url = nullif(btrim(coalesce(p_registration_url, '')), ''),
    capacity = p_capacity
  where id = p_event
  returning id into v_id;
  return v_id;
end $$;

revoke all on function public.save_club_event(uuid, uuid, text, text, text, timestamptz, timestamptz, text, text, integer) from public, anon;
grant execute on function public.save_club_event(uuid, uuid, text, text, text, timestamptz, timestamptz, text, text, integer) to authenticated;

-- Atomic server-authorized metadata deletion that returns the server-owned
-- storage_path so the caller cleans storage afterward (never before DB delete)
-- and cross-community deletes are rejected when p_club is supplied.
drop function if exists public.delete_club_resource(uuid, uuid);
create function public.delete_club_resource(
  p_resource uuid,
  p_club uuid default null
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.community_resources;
begin
  if auth.uid() is null then
    raise exception 'Sign in first.';
  end if;

  select * into v_row
  from public.community_resources
  where id = p_resource;

  if v_row.id is null then
    raise exception 'That resource no longer exists.';
  end if;

  if p_club is not null and v_row.club_id <> p_club then
    raise exception 'That resource does not belong to this community.';
  end if;

  if not public.is_club_moderator(v_row.club_id, auth.uid())
    and not (v_row.uploader_id = auth.uid() and public.is_club_active_member(v_row.club_id, auth.uid())) then
    raise exception 'Only the uploader or moderators can remove this resource.';
  end if;

  if exists (select 1 from public.clubs where id = v_row.club_id and archived_at is not null) then
    raise exception 'Archived communities are read-only.';
  end if;

  delete from public.community_resources
  where id = v_row.id;

  return v_row.storage_path;
end $$;

revoke all on function public.delete_club_resource(uuid, uuid) from public, anon;
grant execute on function public.delete_club_resource(uuid, uuid) to authenticated;
