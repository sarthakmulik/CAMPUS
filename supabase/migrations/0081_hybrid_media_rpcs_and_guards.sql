-- ============================================================================
-- 0081 — HYBRID MEDIA RPC COLUMNS & SECURITY GUARDS (STAGED — DO NOT AUTO-APPLY)
--
-- Depends on: 0080_hybrid_media_storage_prep.sql (posts.thumbnail_url,
--             posts.storage_provider).
--
-- What this migration does:
--   1. Extends the feed/reel/deep-link/profile/search/group RPCs (from 0052 +
--      0071) to project trailing `thumbnail_url` and `storage_provider` columns,
--      preserving all 0046 anonymous masking, 0049 audience visibility gates
--      (`post_visible_to`), and 0071 SECURITY DEFINER grants identically.
--   2. Refines `post_media_gate_sync()` (0051/0055) so legacy Supabase `media`
--      and `r2://` paths sync as before, while external ImageKit/B2 URLs skip
--      unnecessary entries in `post_media_gate` (external college-only assets
--      are gated directly via `get-media-url` + `public.posts` RLS).
--   3. Adds a defense-in-depth constraint trigger (`posts_college_media_guard`)
--      rejecting writes where `audience = 'college'` pairs with explicitly public
--      ImageKit/B2 folder paths (`/campus/public/` or `/posts/public/`).
-- ============================================================================

-- 1. Defense-in-depth guard: college-scoped external URLs must stay restricted
create or replace function public.posts_college_media_guard_fn()
returns trigger
language plpgsql
as $$
declare
  u text;
begin
  if new.audience = 'college' and new.storage_provider in ('imagekit', 'b2') then
    if new.thumbnail_url is not null and (
      new.thumbnail_url ~* '/campus/public/' or new.thumbnail_url ~* '/posts/public/'
    ) then
      raise exception 'College-only posts cannot store a public-folder thumbnail URL'
        using errcode = '22023';
    end if;
    for u in select unnest(coalesce(new.media_urls, '{}'))
    loop
      if u ~* '/campus/public/' or u ~* '/posts/public/' then
        raise exception 'College-only posts cannot store a public-folder media URL'
          using errcode = '22023';
      end if;
    end loop;
  end if;
  return new;
end;
$$;

drop trigger if exists posts_college_media_guard on public.posts;
create trigger posts_college_media_guard
  before insert or update of audience, storage_provider, media_urls, thumbnail_url
  on public.posts
  for each row
  execute function public.posts_college_media_guard_fn();

-- 2. Gate sync: preserve 0051/0055 Supabase + R2 sync; skip external CDN URLs
create or replace function public.post_media_gate_sync()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  u text;
begin
  if TG_OP = 'DELETE' then
    delete from public.post_media_gate where post_id = old.id;
    return old;
  end if;

  delete from public.post_media_gate where post_id = new.id;
  for u in select unnest(coalesce(new.media_urls, '{}'))
  loop
    continue when u is null or length(u) = 0;
    -- Skip external CDN / object-storage URLs managed by ImageKit or Backblaze B2
    if u ~* '^https?://' and u !~* '/storage/v1/object/(public|authenticated)/media/' then
      continue;
    end if;
    u := regexp_replace(u, '^.*' || '/storage/v1/object/public/media/', '');
    u := regexp_replace(u, '^.*' || '/storage/v1/object/authenticated/media/', '');
    u := regexp_replace(u, '^r2://[^/]+/', '');
    continue when u is null or length(u) = 0;
    insert into public.post_media_gate (name, post_id, audience, college_id, author_id)
    values (u, new.id, new.audience, new.college_id, new.author_id)
    on conflict (name, post_id) do nothing;
  end loop;
  return new;
end;
$$;

-- 3. Home feed + My College ---------------------------------------------------
drop function if exists public.list_public_posts(integer, integer, uuid);
create or replace function public.list_public_posts(
  p_limit integer default 20,
  p_offset integer default 0,
  p_college_id uuid default null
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
  audience text,
  thumbnail_url text,
  storage_provider text
)
language sql stable security definer set search_path = '' as $$
  select
    p.id,
    p.body,
    p.kind,
    p.media_urls,
    p.is_anonymous,
    p.created_at,
    p.edited_at,
    case when p.is_anonymous then null else p.author_id end,
    case when p.is_anonymous then null else pr.display_name end,
    case when p.is_anonymous then null else pr.username end,
    case when p.is_anonymous then null else pr.avatar_url end,
    case when p.is_anonymous then null else pr.is_verified end,
    p.college_id,
    c.short_name,
    (select count(*) from public.post_likes l where l.post_id = p.id),
    (select count(*) from public.post_comments cc where cc.post_id = p.id),
    coalesce(
      (select true from public.post_likes l where l.post_id = p.id and l.user_id = auth.uid()),
      false
    ),
    p.audience,
    p.thumbnail_url,
    p.storage_provider
  from public.posts p
  left join public.profiles pr on pr.id = p.author_id
  left join public.colleges c on c.id = p.college_id
  where p.is_published = true
    and p.community_id is null
    and not public.author_hidden(p.author_id)
    and public.post_visible_to(p.audience, p.college_id, p.author_id)
    and (p_college_id is null or p.college_id = p_college_id)
  order by p.created_at desc
  limit least(greatest(coalesce(p_limit, 20), 1), 50)
  offset greatest(coalesce(p_offset, 0), 0)
$$;

revoke all on function public.list_public_posts(integer, integer, uuid) from public;
grant execute on function public.list_public_posts(integer, integer, uuid) to anon, authenticated;

-- 4. Discover reels -----------------------------------------------------------
drop function if exists public.list_public_reels(integer, integer);
create or replace function public.list_public_reels(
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
  college_id uuid,
  college_short_name text,
  like_count bigint,
  comment_count bigint,
  liked_by_me boolean,
  audience text,
  thumbnail_url text,
  storage_provider text
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    p.id,
    p.body,
    p.kind,
    p.media_urls,
    p.is_anonymous,
    p.created_at,
    p.edited_at,
    case when p.is_anonymous then null else p.author_id end,
    case when p.is_anonymous then null else pr.display_name end,
    case when p.is_anonymous then null else pr.username end,
    case when p.is_anonymous then null else pr.avatar_url end,
    p.college_id,
    c.short_name,
    (select count(*) from public.post_likes l where l.post_id = p.id),
    (select count(*) from public.post_comments cc where cc.post_id = p.id),
    coalesce(
      (select true from public.post_likes l where l.post_id = p.id and l.user_id = auth.uid()),
      false
    ),
    p.audience,
    p.thumbnail_url,
    p.storage_provider
  from public.posts p
  left join public.profiles pr on pr.id = p.author_id
  left join public.colleges c on c.id = p.college_id
  where p.is_published = true
    and p.kind = 'reel'
    and coalesce(array_length(p.media_urls, 1), 0) > 0
    and public.post_visible_to(p.audience, p.college_id, p.author_id)
  order by p.created_at desc
  limit least(greatest(coalesce(p_limit, 20), 1), 50)
  offset greatest(coalesce(p_offset, 0), 0);
$$;

revoke all on function public.list_public_reels(integer, integer) from public;
grant execute on function public.list_public_reels(integer, integer) to anon, authenticated;

-- 5. Deep links #p/<id> -------------------------------------------------------
drop function if exists public.get_public_post(uuid);
create or replace function public.get_public_post(
  p_post uuid
)
returns table (
  id uuid,
  body text,
  kind public.post_kind,
  media_urls text[],
  is_anonymous boolean,
  created_at timestamptz,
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
  audience text,
  thumbnail_url text,
  storage_provider text
)
language sql stable security definer set search_path = '' as $$
  select
    p.id,
    p.body,
    p.kind,
    p.media_urls,
    p.is_anonymous,
    p.created_at,
    case when p.is_anonymous then null else p.author_id end,
    case when p.is_anonymous then null else pr.display_name end,
    case when p.is_anonymous then null else pr.username end,
    case when p.is_anonymous then null else pr.avatar_url end,
    case when p.is_anonymous then null else pr.is_verified end,
    p.college_id,
    c.short_name,
    (select count(*) from public.post_likes l where l.post_id = p.id),
    (select count(*) from public.post_comments cc where cc.post_id = p.id),
    coalesce(
      (select true from public.post_likes l where l.post_id = p.id and l.user_id = auth.uid()),
      false
    ),
    p.audience,
    p.thumbnail_url,
    p.storage_provider
  from public.posts p
  left join public.profiles pr on pr.id = p.author_id
  left join public.colleges c on c.id = p.college_id
  where p.id = p_post
    and p.is_published = true
    and public.post_visible_to(p.audience, p.college_id, p.author_id)
$$;

revoke all on function public.get_public_post(uuid) from public;
grant execute on function public.get_public_post(uuid) to anon, authenticated;

-- 6. Profile grids ------------------------------------------------------------
drop function if exists public.list_member_posts(uuid, text, integer);
create or replace function public.list_member_posts(
  p_profile uuid,
  p_kind text default 'post',
  p_limit integer default 24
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
  college_id uuid,
  college_short_name text,
  like_count bigint,
  comment_count bigint,
  liked_by_me boolean,
  audience text,
  thumbnail_url text,
  storage_provider text
)
language sql stable security definer set search_path = '' as $$
  select
    p.id, p.body, p.kind, p.media_urls, p.is_anonymous, p.created_at, p.edited_at,
    case when p.is_anonymous then null else p.author_id end,
    case when p.is_anonymous then null else pr.display_name end,
    case when p.is_anonymous then null else pr.username end,
    case when p.is_anonymous then null else pr.avatar_url end,
    p.college_id, c.short_name,
    (select count(*) from public.post_likes l where l.post_id = p.id),
    (select count(*) from public.post_comments cc where cc.post_id = p.id),
    coalesce((select true from public.post_likes l where l.post_id = p.id and l.user_id = auth.uid()), false),
    p.audience,
    p.thumbnail_url,
    p.storage_provider
  from public.posts p
  left join public.profiles pr on pr.id = p.author_id
  left join public.colleges c on c.id = p.college_id
  where p.is_published = true
    and p.is_anonymous = false
    and p.community_id is null
    and p.author_id = p_profile
    and p.kind = (coalesce(nullif(btrim(p_kind), ''), 'post'))::public.post_kind
    and public.post_visible_to(p.audience, p.college_id, p.author_id)
  order by p.created_at desc
  limit least(greatest(coalesce(p_limit, 24), 1), 50)
$$;

revoke all on function public.list_member_posts(uuid, text, integer) from public;
grant execute on function public.list_member_posts(uuid, text, integer) to anon, authenticated;

-- 7. Search / #hashtags -------------------------------------------------------
drop function if exists public.search_posts(text, integer);
create or replace function public.search_posts(
  p_query text,
  p_limit integer default 10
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
  audience text,
  thumbnail_url text,
  storage_provider text
)
language sql stable security definer set search_path = '' as $$
  select
    p.id,
    p.body,
    p.kind,
    p.media_urls,
    p.is_anonymous,
    p.created_at,
    p.edited_at,
    case when p.is_anonymous then null else p.author_id end,
    case when p.is_anonymous then null else pr.display_name end,
    case when p.is_anonymous then null else pr.username end,
    case when p.is_anonymous then null else pr.avatar_url end,
    case when p.is_anonymous then null else pr.is_verified end,
    p.college_id,
    c.short_name,
    (select count(*) from public.post_likes l where l.post_id = p.id),
    (select count(*) from public.post_comments cc where cc.post_id = p.id),
    coalesce(
      (select true from public.post_likes l where l.post_id = p.id and l.user_id = auth.uid()),
      false
    ),
    p.audience,
    p.thumbnail_url,
    p.storage_provider
  from public.posts p
  left join public.profiles pr on pr.id = p.author_id
  left join public.colleges c on c.id = p.college_id
  where p.is_published = true
    and p.community_id is null
    and public.post_visible_to(p.audience, p.college_id, p.author_id)
    and (
      p.body ilike '%' || btrim(p_query) || '%'
      or (
        btrim(p_query) <> ''
        and p.is_anonymous = false
        and (
          pr.display_name ilike '%' || btrim(p_query) || '%'
          or pr.username ilike '%' || btrim(p_query) || '%'
        )
      )
    )
  order by p.created_at desc
  limit greatest(least(coalesce(p_limit, 10), 25), 1)
$$;

revoke all on function public.search_posts(text, integer) from public;
grant execute on function public.search_posts(text, integer) to anon, authenticated;

-- 8. Institution-group discovery feed (0071 SECURITY DEFINER kept intact) -----
drop function if exists public.list_group_posts(integer, integer);
create or replace function public.list_group_posts(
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
  audience text,
  thumbnail_url text,
  storage_provider text
)
language sql stable security definer set search_path = '' as $$
  with me as (
    select pr.college_id as my_college, c.institution_group_id as my_group
    from public.profiles pr
    left join public.colleges c on c.id = pr.college_id
    where pr.id = auth.uid()
  )
  select
    p.id,
    p.body,
    p.kind,
    p.media_urls,
    p.is_anonymous,
    p.created_at,
    p.edited_at,
    case when p.is_anonymous then null else p.author_id end,
    case when p.is_anonymous then null else pr.display_name end,
    case when p.is_anonymous then null else pr.username end,
    case when p.is_anonymous then null else pr.avatar_url end,
    case when p.is_anonymous then null else pr.is_verified end,
    p.college_id,
    c.short_name,
    (select count(*) from public.post_likes l where l.post_id = p.id),
    (select count(*) from public.post_comments cc where cc.post_id = p.id),
    coalesce(
      (select true from public.post_likes l where l.post_id = p.id and l.user_id = auth.uid()),
      false
    ),
    p.audience,
    p.thumbnail_url,
    p.storage_provider
  from me
  join public.colleges gc
    on gc.institution_group_id = me.my_group
   and gc.id <> me.my_college
  join public.posts p
    on p.college_id = gc.id
  left join public.profiles pr on pr.id = p.author_id
  left join public.colleges c on c.id = p.college_id
  where p.is_published = true
    and p.community_id is null
    and not public.author_hidden(p.author_id)
    and public.post_visible_to(p.audience, p.college_id, p.author_id)
  order by p.created_at desc
  limit least(greatest(coalesce(p_limit, 20), 1), 50)
  offset greatest(coalesce(p_offset, 0), 0)
$$;

revoke all on function public.list_group_posts(integer, integer) from public;
grant execute on function public.list_group_posts(integer, integer) to authenticated;

do $$
declare
  v_def text;
begin
  select pg_get_functiondef('public.list_group_posts(integer, integer)'::regprocedure)
    into v_def;
  if v_def is null then
    raise exception '0081 check failed: list_group_posts is missing';
  elsif v_def not ilike '%security definer%' then
    raise exception '0081 check failed: list_group_posts is not SECURITY DEFINER';
  end if;
end $$;

-- 9. Server-side hybrid media access check for Edge Function `get-media-url` --
--    Single source of truth reusing 0049 post_visible_to, 0043 author_hidden,
--    0016a community visibility, deletion/publish state, and user_blocks/mutes.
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
  select exists (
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
        or exists (
          select 1
          from public.clubs c
          where c.id = p.community_id
            and c.archived_at is null
            and (
              c.privacy = 'public'
              or public.is_club_active_member(c.id, auth.uid())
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
$$;

revoke all on function public.authorize_media_access(text, uuid) from public;
grant execute on function public.authorize_media_access(text, uuid) to anon, authenticated;
