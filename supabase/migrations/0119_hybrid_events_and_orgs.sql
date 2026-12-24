-- 0119: Hybrid Events & Official Organization Publishing (Pass 3)
--
-- Integrates official organization-managed events into public.events and
-- public.event_rsvps while preserving student events, club events, RSVPs,
-- notifications, saved items, and media security.
--
-- Also resolves verified pre-Pass-3 audit findings cleanly:
--   1. Adds `event_manager` role to organization_members & invitations.
--   2. Adds organization_id, event_source, publication_status, published_by
--      to public.events + authoritative source/lifecycle trigger.
--   3. Fixes 0062 group/campus audience parity gaps in event_detail(),
--      report_event(), and list_saved_items().
--   4. Locks event rows (FOR UPDATE) inside register_event() and
--      cancel_registration() so concurrent registrations cannot exceed capacity.
--   5. Extends can_view_media_object() & authorize_media_access() for visible
--      event cover images + enforces uploader-scoped URL validation.
--   6. Updates save_club_event() to assign canonical slugs & 'club' source
--      while preserving its exact signature.

begin;

-- ---------------------------------------------------------------------------
-- 1. Organization role widening (`event_manager`) & event permission helper
-- ---------------------------------------------------------------------------
alter table public.organization_members
  drop constraint if exists organization_members_role_check;
alter table public.organization_members
  add constraint organization_members_role_check
  check (role in ('owner', 'admin', 'event_manager', 'editor', 'recruiter', 'viewer'));

alter table public.organization_invitations
  drop constraint if exists organization_invitations_role_check;
alter table public.organization_invitations
  add constraint organization_invitations_role_check
  check (role in ('admin', 'event_manager', 'editor', 'recruiter', 'viewer'));

create or replace function public.is_org_member(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.has_org_role(
    p_org_id,
    array['owner', 'admin', 'event_manager', 'editor', 'recruiter', 'viewer']::text[]
  );
$$;

revoke all on function public.is_org_member(uuid) from public, anon;
grant execute on function public.is_org_member(uuid) to authenticated;

create or replace function public.can_manage_org_events(
  p_org_id uuid,
  p_user   uuid default auth.uid()
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_user is not null
    and public.account_can_write(p_user)
    and exists (
      select 1
      from public.organization_members m
      join public.organizations o on o.id = m.org_id
      join public.profiles p on p.id = m.user_id
      where m.org_id = p_org_id
        and m.user_id = p_user
        and m.status = 'active'
        and m.role in ('owner', 'admin', 'event_manager')
        and o.status = 'active'
        and o.verification_status <> 'suspended'
        and p.account_status <> 'suspended'
    );
$$;

revoke all on function public.can_manage_org_events(uuid, uuid) from public, anon;
grant execute on function public.can_manage_org_events(uuid, uuid) to authenticated;

-- Update invite_org_member & set_org_member_role & list_org_members to recognize event_manager
create or replace function public.invite_org_member(
  p_org_id          uuid,
  p_role            text,
  p_target_user_id  uuid default null,
  p_target_username text default null,
  p_invited_email   text default null
)
returns table (
  id              uuid,
  org_id          uuid,
  invited_user_id uuid,
  invited_email   text,
  role            text,
  status          text,
  invited_by      uuid,
  expires_at      timestamptz,
  created_at      timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_role text := lower(btrim(coalesce(p_role, '')));
  v_username text := nullif(lower(regexp_replace(btrim(coalesce(p_target_username, '')), '^@+', '')), '');
  v_email text := nullif(lower(btrim(coalesce(p_invited_email, ''))), '');
  v_target_uid uuid := p_target_user_id;
  v_org public.organizations%rowtype;
  v_existing_member_status text;
  v_inv public.organization_invitations%rowtype;
begin
  if v_uid is null then
    raise exception 'Sign in to invite organization members.' using errcode = '42501';
  end if;

  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  select * into v_org from public.organizations o where o.id = p_org_id for share;
  if not found then
    raise exception 'Organization not found.' using errcode = 'P0002';
  end if;

  if not (public.is_org_admin(p_org_id) or public.is_admin()) then
    raise exception 'Only organization owners or admins can invite members.' using errcode = '42501';
  end if;

  if v_org.status <> 'active' then
    raise exception 'Cannot invite members to an inactive organization.' using errcode = '22023';
  end if;

  if v_role not in ('admin', 'event_manager', 'editor', 'recruiter', 'viewer') then
    raise exception 'Invited role must be admin, event_manager, editor, recruiter, or viewer.'
      using errcode = '22023';
  end if;

  if v_target_uid is null and v_username is not null then
    select p.id into v_target_uid
    from public.profiles p
    where lower(p.username) = v_username;
    if not found then
      raise exception 'No member found with username @%.', v_username using errcode = 'P0002';
    end if;
  end if;

  if v_target_uid is not null then
    if not exists (
      select 1 from public.profiles p
      where p.id = v_target_uid and p.account_status <> 'suspended'
    ) then
      raise exception 'Target account was not found or is unavailable.' using errcode = '22023';
    end if;

    select m.status into v_existing_member_status
    from public.organization_members m
    where m.org_id = p_org_id and m.user_id = v_target_uid;

    if v_existing_member_status = 'active' then
      raise exception 'This user is already an active member of the organization.'
        using errcode = '23505';
    end if;
  elsif v_email is null or v_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Provide a target @username, user id, or valid email address.'
      using errcode = '22023';
  end if;

  update public.organization_invitations oi
  set status = 'expired'
  where oi.org_id = p_org_id
    and oi.status = 'pending'
    and oi.expires_at <= now();

  begin
    insert into public.organization_invitations (
      org_id, invited_user_id, invited_email, role, status, invited_by
    )
    values (
      p_org_id, v_target_uid, v_email, v_role, 'pending', v_uid
    )
    returning * into v_inv;
  exception
    when unique_violation then
      raise exception 'A pending invitation already exists for this recipient.'
        using errcode = '23505';
  end;

  if v_target_uid is not null then
    insert into public.organization_members (
      org_id, user_id, role, status, invited_by, joined_at
    )
    values (
      p_org_id, v_target_uid, v_role, 'invited', v_uid, null
    )
    on conflict (org_id, user_id) do update
      set role = excluded.role,
          status = 'invited',
          invited_by = excluded.invited_by
      where public.organization_members.status in ('invited', 'revoked');
  end if;

  return query
  select v_inv.id, v_inv.org_id, v_inv.invited_user_id, v_inv.invited_email,
         v_inv.role, v_inv.status, v_inv.invited_by, v_inv.expires_at, v_inv.created_at;
end;
$$;

create or replace function public.set_org_member_role(
  p_org_id         uuid,
  p_target_user_id uuid,
  p_new_role       text
)
returns public.organization_members
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_new_role text := lower(btrim(coalesce(p_new_role, '')));
  v_target public.organization_members%rowtype;
  v_caller_is_owner boolean;
  v_other_owners integer;
begin
  if v_uid is null then
    raise exception 'Sign in to change organization roles.' using errcode = '42501';
  end if;

  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  if v_new_role not in ('owner', 'admin', 'event_manager', 'editor', 'recruiter', 'viewer') then
    raise exception 'Unsupported organization role.' using errcode = '22023';
  end if;

  perform 1 from public.organizations o where o.id = p_org_id for update;
  if not found then
    raise exception 'Organization not found.' using errcode = 'P0002';
  end if;

  if not (public.is_org_admin(p_org_id) or public.is_admin()) then
    raise exception 'Only organization owners or admins can update member roles.'
      using errcode = '42501';
  end if;

  select * into v_target
  from public.organization_members m
  where m.org_id = p_org_id and m.user_id = p_target_user_id
  for update;

  if not found or v_target.status <> 'active' then
    raise exception 'Active organization member not found.' using errcode = 'P0002';
  end if;

  v_caller_is_owner := public.is_org_owner(p_org_id) or public.is_admin();

  if (v_target.role = 'owner' or v_new_role = 'owner') and not v_caller_is_owner then
    raise exception 'Only an organization owner can assign or modify the owner role.'
      using errcode = '42501';
  end if;

  if v_target.role = 'owner' and v_new_role <> 'owner' then
    select count(*) into v_other_owners
    from public.organization_members m
    where m.org_id = p_org_id
      and m.user_id <> p_target_user_id
      and m.role = 'owner'
      and m.status = 'active';

    if v_other_owners = 0 then
      raise exception 'Cannot demote the last active owner of this organization.'
        using errcode = '22023';
    end if;
  end if;

  update public.organization_members
  set role = v_new_role
  where id = v_target.id
  returning * into v_target;

  return v_target;
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. Extend public.events additively for hybrid student / club / org events
-- ---------------------------------------------------------------------------
alter table public.events
  add column if not exists organization_id uuid references public.organizations(id) on delete set null,
  add column if not exists event_source text not null default 'student',
  add column if not exists publication_status text not null default 'published',
  add column if not exists published_by uuid references public.profiles(id) on delete set null;

alter table public.events
  drop constraint if exists events_event_source_check;
alter table public.events
  add constraint events_event_source_check
  check (event_source in ('student', 'club', 'organization'));

alter table public.events
  drop constraint if exists events_publication_status_check;
alter table public.events
  add constraint events_publication_status_check
  check (publication_status in ('draft', 'pending', 'published', 'cancelled', 'archived'));

-- Backfill existing rows safely
update public.events
set
  event_source = case
    when organization_id is not null then 'organization'
    when club_id is not null then 'club'
    else 'student'
  end,
  publication_status = case
    when cancelled_at is not null then 'cancelled'
    when not published then 'draft'
    else 'published'
  end;

create index if not exists events_organization_idx
  on public.events (organization_id, published, starts_at desc)
  where organization_id is not null;

create index if not exists events_source_idx
  on public.events (event_source, published, starts_at);

-- Authoritative source derivation & verification/status trigger
create or replace function public.enforce_event_source_integrity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org record;
begin
  if new.organization_id is not null then
    select o.id, o.verification_status, o.status, o.linked_club_id
    into v_org
    from public.organizations o
    where o.id = new.organization_id;

    if not found then
      raise exception 'Organization not found.' using errcode = '22023';
    end if;

    if new.club_id is not null and (v_org.linked_club_id is null or v_org.linked_club_id <> new.club_id) then
      raise exception 'An event cannot mix an unrelated community with an organization workspace.'
        using errcode = '22023';
    end if;

    if new.published and new.cancelled_at is null and tg_op in ('INSERT', 'UPDATE') then
      if (tg_op = 'INSERT' or old.published = false or new.organization_id is distinct from old.organization_id)
         and (v_org.status <> 'active' or v_org.verification_status <> 'verified') then
        raise exception 'Only verified, active organizations can publish official events.'
          using errcode = '42501';
      end if;
    end if;

    new.event_source := 'organization';
  elsif new.club_id is not null then
    new.event_source := 'club';
  else
    new.event_source := 'student';
  end if;

  if new.cancelled_at is not null then
    new.publication_status := 'cancelled';
  elsif new.publication_status = 'archived' and not new.published then
    new.publication_status := 'archived';
  elsif new.published then
    new.publication_status := 'published';
    if new.published_at is null then
      new.published_at := now();
    end if;
  else
    new.publication_status := 'draft';
  end if;

  return new;
end;
$$;

drop trigger if exists events_source_integrity_trg on public.events;
create trigger events_source_integrity_trg
  before insert or update on public.events
  for each row execute function public.enforce_event_source_integrity();

drop trigger if exists tr_block_suspended_writes on public.events;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.events
  for each row execute function public.assert_caller_not_suspended();

drop trigger if exists tr_block_suspended_writes on public.event_rsvps;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.event_rsvps
  for each row execute function public.assert_caller_not_suspended();

-- ---------------------------------------------------------------------------
-- 3. Authorization, visibility & cover media helpers
-- ---------------------------------------------------------------------------
create or replace function public.can_manage_event(p_event uuid, p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select
      case
        when e.organization_id is not null then
          public.can_manage_org_events(e.organization_id, p_user)
        when e.club_id is not null then
          e.created_by = p_user or public.is_club_moderator(e.club_id, p_user)
        else
          e.created_by = p_user
      end
    from public.events e
    where e.id = p_event
  ), false);
$$;

revoke all on function public.can_manage_event(uuid, uuid) from public;
grant execute on function public.can_manage_event(uuid, uuid) to authenticated;

create or replace function public.is_event_visible_to(
  p_event_id uuid,
  p_user_id  uuid default auth.uid()
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.events e
    left join public.organizations o on o.id = e.organization_id
    left join public.profiles p on p.id = p_user_id
    where e.id = p_event_id
      and (
        (e.organization_id is null and e.created_by = p_user_id)
        or (e.organization_id is not null and p_user_id is not null and public.is_org_member(e.organization_id))
        or exists (
          select 1 from public.event_rsvps r
          where r.event_id = e.id and r.user_id = p_user_id
            and r.status in ('registered', 'waitlisted', 'going', 'interested')
        )
        or (
          e.published
          and (
            e.organization_id is null
            or (o.id is not null and o.status = 'active' and o.verification_status = 'verified')
          )
          and (
            e.audience = 'public'
            or (
              p_user_id is not null
              and (
                (e.audience = 'college' and e.college_id = p.college_id)
                or (e.audience = 'community' and e.club_id is not null
                    and public.is_club_active_member(e.club_id, p_user_id))
                or (e.audience = 'group' and e.college_id is not null
                    and public.shares_institution_group(e.college_id, p.college_id))
                or (e.audience = 'campus' and e.college_id is not null
                    and public.colleges_share_campus(e.college_id, p.college_id))
              )
            )
          )
        )
      )
  );
$$;

revoke all on function public.is_event_visible_to(uuid, uuid) from public, anon, authenticated;

-- Strict URL validator for event covers (prevents javascript:/data:/path-traversal
-- and binds new uploads to the caller's own folder on storage/ImageKit).
create or replace function public.is_valid_event_cover_url(
  p_url      text,
  p_uploader uuid
)
returns boolean
language plpgsql
immutable
strict
set search_path = ''
as $$
declare
  v_url text := btrim(p_url);
  v_uid text := lower(p_uploader::text);
begin
  if char_length(v_url) = 0 or char_length(v_url) > 1000 then
    return false;
  end if;
  if v_url ~ '[[:space:]?#]' or position('..' in v_url) > 0 then
    return false;
  end if;
  if v_url ~* ('^https://[^/]+(?:/[^/]+)*/campus/(?:public|restricted)/(?:posts|avatars)/' || v_uid || '/[a-z0-9._-]+\.(?:jpg|jpeg|png|webp|gif)$') then
    return true;
  end if;
  if v_url ~* ('^(?:https://[^/]+|http://(?:localhost|127\.0\.0\.1)(?::\d+)?)/storage/v1/object/(?:public/avatars|(?:public|authenticated)/media)/' || v_uid || '/[a-z0-9._-]+\.(?:jpg|jpeg|png|webp|gif)$') then
    return true;
  end if;
  return false;
end;
$$;

revoke all on function public.is_valid_event_cover_url(text, uuid) from public, anon, authenticated;

-- Update events SELECT RLS policy cleanly (preserves RPC-only writes)
drop policy if exists "events visible per audience" on public.events;
create policy "events visible per audience"
  on public.events
  for select
  to anon, authenticated
  using (
    public.is_event_visible_to(events.id, auth.uid())
  );

-- Extend media visibility checks so private event covers resolve ONLY for authorized event viewers
create or replace function public.can_view_media_object(p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (
    exists (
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
    or exists (
      select 1
      from public.clubs c
      where coalesce(p_name, '') <> ''
        and not public.am_i_club_banned(c.id)
        and (
          (
            coalesce(c.logo_url, '') <> ''
            and c.logo_url ~ '^https?://[^/]+/storage/v1/object/(?:public|authenticated)/media/'
            and regexp_replace(c.logo_url, '^.*/storage/v1/object/(?:public|authenticated)/media/', '') = p_name
          )
          or (
            coalesce(c.cover_image_url, '') <> ''
            and c.cover_image_url ~ '^https?://[^/]+/storage/v1/object/(?:public|authenticated)/media/'
            and regexp_replace(c.cover_image_url, '^.*/storage/v1/object/(?:public|authenticated)/media/', '') = p_name
          )
        )
        and (
          public.has_op('moderation.read')
          or (c.archived_at is null and c.privacy <> 'hidden')
          or public.is_club_active_member(c.id, auth.uid())
        )
    )
    or exists (
      select 1
      from public.events e
      where coalesce(p_name, '') <> ''
        and coalesce(e.cover_url, '') <> ''
        and e.cover_url ~ '^https?://[^/]+/storage/v1/object/(?:public|authenticated)/media/'
        and regexp_replace(e.cover_url, '^.*/storage/v1/object/(?:public|authenticated)/media/', '') = p_name
        and (
          public.has_op('moderation.read')
          or public.is_event_visible_to(e.id, auth.uid())
        )
    )
  );
$$;

revoke all on function public.can_view_media_object(text) from public;
grant execute on function public.can_view_media_object(text) to anon, authenticated;

create or replace function public.authorize_media_access(
  p_canonical_url text,
  p_post_id       uuid default null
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
            where sa.user_id = auth.uid() and sa.is_active
          )
        )
        and (
          p.community_id is null
          or (
            not public.am_i_club_banned(p.community_id)
            and exists (
              select 1 from public.clubs c
              where c.id = p.community_id
                and (c.privacy = 'public' or public.is_club_active_member(c.id, auth.uid()))
            )
          )
        )
        and (
          auth.uid() is null
          or p.author_id = auth.uid()
          or exists (
            select 1 from public.staff_accounts sa
            where sa.user_id = auth.uid() and sa.is_active
          )
          or (
            not exists (
              select 1 from public.user_blocks b
              where (b.blocker_id = auth.uid() and b.blocked_id = p.author_id)
                 or (b.blocker_id = p.author_id and b.blocked_id = auth.uid())
            )
            and not exists (
              select 1 from public.user_mutes m
              where m.blocker_id = auth.uid() and m.blocked_id = p.author_id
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
            select 1 from jsonb_array_elements(coalesce(c.creative_slides, '[]'::jsonb)) as s
            where s ->> 'media_url' = p_canonical_url or s ->> 'thumb_url' = p_canonical_url
          )
          or exists (
            select 1 from jsonb_array_elements(coalesce(c.collection_items, '[]'::jsonb)) as item
            where item ->> 'image_url' = p_canonical_url
          )
        )
        and (
          public.is_admin()
          or c.owner_profile_id = auth.uid()
          or (
            c.status = 'active' and now() >= c.start_at and now() <= c.end_at
            and (public.ad_campaign_targets_viewer(c.id) or c.qr_enabled = true)
          )
          or (c.qr_enabled = true and c.status in ('active', 'scheduled'))
        )
    )
    or exists (
      select 1
      from public.events e
      where p_post_id is null
        and e.cover_url = p_canonical_url
        and (
          public.has_op('moderation.read')
          or public.is_event_visible_to(e.id, auth.uid())
        )
    )
  );
$$;

revoke all on function public.authorize_media_access(text, uuid) from public;
grant execute on function public.authorize_media_access(text, uuid) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 4. Event write & lifecycle RPCs (single non-overloaded signatures)
-- ---------------------------------------------------------------------------

drop function if exists public.create_event(
  text, text, text, text, text[], text, uuid, uuid, text, text, text, text,
  text, text, text, text, text, text, text, timestamptz, timestamptz, integer,
  timestamptz, timestamptz, text, boolean, boolean
);

create function public.create_event(
  p_title text,
  p_summary text default null,
  p_description text default null,
  p_category text default 'Other',
  p_tags text[] default '{}',
  p_cover_url text default null,
  p_college uuid default null,
  p_club uuid default null,
  p_audience text default 'public',
  p_reg_eligibility text default 'everyone',
  p_reg_type text default 'registration',
  p_format text default 'offline',
  p_venue text default null,
  p_venue_address text default null,
  p_city text default null,
  p_map_url text default null,
  p_online_url text default null,
  p_access_notes text default null,
  p_timezone text default null,
  p_starts_at timestamptz default null,
  p_ends_at timestamptz default null,
  p_capacity integer default null,
  p_reg_opens_at timestamptz default null,
  p_reg_deadline timestamptz default null,
  p_registration_url text default null,
  p_featured boolean default false,
  p_publish boolean default true,
  p_organization uuid default null
)
returns text
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_id uuid;
  v_tags text[];
  v_base text;
  v_slug text;
  v_my_college uuid;
  v_college uuid := p_college;
  v_description text;
  v_cover text := nullif(btrim(coalesce(p_cover_url, '')), '');
  v_org public.organizations%rowtype;
begin
  if v_uid is null then
    raise exception 'Sign in to create events.';
  end if;

  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  v_description := nullif(btrim(coalesce(p_description, '')), '');
  if v_description is null then
    raise exception 'Add a full description so people know what to expect.';
  end if;

  if v_cover is not null and not public.is_valid_event_cover_url(v_cover, v_uid) then
    raise exception 'That event cover image location is not valid.' using errcode = '22023';
  end if;

  v_tags := public.assert_event_payload(
    p_title, p_summary, p_category, p_tags,
    p_format, p_venue, p_online_url, p_timezone,
    p_starts_at, p_ends_at, p_audience, p_reg_eligibility, p_reg_type,
    p_capacity, p_reg_opens_at, p_reg_deadline);

  select college_id into v_my_college from public.profiles where id = v_uid;

  if p_organization is not null then
    if not public.can_manage_org_events(p_organization, v_uid) then
      raise exception 'Only owners, admins, or event managers of this organization can create official events.'
        using errcode = '42501';
    end if;

    select * into v_org from public.organizations where id = p_organization;
    if v_org.id is null or v_org.status <> 'active' then
      raise exception 'This organization workspace is not active.' using errcode = '22023';
    end if;
    if v_org.verification_status = 'suspended' then
      raise exception 'Suspended organizations cannot create or publish events.' using errcode = '42501';
    end if;
    if p_publish and v_org.verification_status <> 'verified' then
      raise exception 'Only verified organizations can publish official events. Save as a draft until verification is approved.'
        using errcode = '42501';
    end if;
    if p_club is not null and (v_org.linked_club_id is null or v_org.linked_club_id <> p_club) then
      raise exception 'Organization events cannot be attached to an unrelated community.' using errcode = '22023';
    end if;

    if v_org.college_id is not null then
      if v_college is null then
        v_college := v_org.college_id;
      elsif v_college <> v_org.college_id then
        raise exception 'Organization events scoped to a college must match the organization college.'
          using errcode = '22023';
      end if;
    elsif v_college is not null and (v_my_college is null or v_my_college <> v_college) then
      raise exception 'You can only scope unlinked college events to your declared college.';
    end if;
  elsif p_club is not null then
    if not public.is_club_moderator(p_club, v_uid) then
      raise exception 'Only owners and moderators of the chosen community can create its events.';
    end if;
    if exists (select 1 from public.clubs where id = p_club and archived_at is not null) then
      raise exception 'Archived communities are read-only.';
    end if;
  elsif v_college is not null then
    if v_my_college is null or v_my_college <> v_college then
      raise exception 'You can only create events for your declared college.';
    end if;
  end if;

  v_base := left(regexp_replace(lower(btrim(p_title)), '[^a-z0-9]+', '-', 'g'), 60);
  v_base := btrim(v_base, '-');
  if v_base = '' then v_base := 'event'; end if;
  loop
    v_slug := v_base || '-' || substr(md5(v_base || clock_timestamp()::text || random()::text), 1, 6);
    exit when not exists (select 1 from public.events e where e.slug = v_slug);
  end loop;

  insert into public.events (
    slug, title, summary, description, category, tags, cover_url,
    college_id, club_id, organization_id, created_by, audience, reg_eligibility, reg_type,
    format, venue, venue_address, city, map_url, online_url, access_notes,
    timezone, starts_at, ends_at, registration_url, capacity,
    reg_opens_at, reg_deadline, published, published_at, published_by, featured
  ) values (
    v_slug, btrim(p_title), nullif(btrim(coalesce(p_summary, '')), ''),
    v_description, p_category, v_tags, v_cover,
    v_college, p_club, p_organization, v_uid,
    p_audience,
    case when p_audience = 'community' then 'community' else p_reg_eligibility end,
    p_reg_type,
    p_format, nullif(btrim(coalesce(p_venue, '')), ''),
    nullif(btrim(coalesce(p_venue_address, '')), ''),
    nullif(btrim(coalesce(p_city, '')), ''),
    nullif(btrim(coalesce(p_map_url, '')), ''),
    nullif(btrim(coalesce(p_online_url, '')), ''),
    nullif(btrim(coalesce(p_access_notes, '')), ''),
    coalesce(nullif(btrim(p_timezone), ''), 'Asia/Kolkata'),
    p_starts_at, p_ends_at,
    nullif(btrim(coalesce(p_registration_url, '')), ''),
    p_capacity, p_reg_opens_at, p_reg_deadline,
    p_publish,
    case when p_publish then now() else null end,
    case when p_publish then v_uid else null end,
    p_publish and p_featured
  )
  returning id into v_id;

  -- Notify active organization team members when an official event publishes immediately
  if p_organization is not null and p_publish then
    perform public.notify_member(m.user_id, v_uid, 'event_updated', 'event', v_id)
    from public.organization_members m
    where m.org_id = p_organization
      and m.status = 'active'
      and m.user_id <> v_uid;
  end if;

  return v_slug;
end;
$$;

drop function if exists public.update_event(
  uuid, text, text, text, text, text[], text, uuid, uuid, text, text, text,
  text, text, text, text, text, text, text, text, timestamptz, timestamptz,
  integer, timestamptz, timestamptz, text, boolean
);

create function public.update_event(
  p_event uuid,
  p_title text,
  p_summary text default null,
  p_description text default null,
  p_category text default 'Other',
  p_tags text[] default null,
  p_cover_url text default null,
  p_college uuid default null,
  p_club uuid default null,
  p_audience text default 'public',
  p_reg_eligibility text default 'everyone',
  p_reg_type text default 'registration',
  p_format text default 'offline',
  p_venue text default null,
  p_venue_address text default null,
  p_city text default null,
  p_map_url text default null,
  p_online_url text default null,
  p_access_notes text default null,
  p_timezone text default null,
  p_starts_at timestamptz default null,
  p_ends_at timestamptz default null,
  p_capacity integer default null,
  p_reg_opens_at timestamptz default null,
  p_reg_deadline timestamptz default null,
  p_registration_url text default null,
  p_featured boolean default false,
  p_organization uuid default null
)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_row public.events;
  v_tags text[];
  v_seats integer;
  v_my_college uuid;
  v_college uuid := p_college;
  v_org_id uuid := coalesce(p_organization, null);
  v_description text;
  v_cover text := nullif(btrim(coalesce(p_cover_url, '')), '');
  v_org public.organizations%rowtype;
begin
  if v_uid is null then
    raise exception 'Sign in to manage events.';
  end if;

  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  v_description := nullif(btrim(coalesce(p_description, '')), '');
  if v_description is null then
    raise exception 'Add a full description so people know what to expect.';
  end if;

  select * into v_row from public.events where id = p_event for update;
  if v_row is null then
    raise exception 'That event does not exist.';
  end if;

  -- Preserve existing organization attachment when callers omit p_organization explicitly unless clearing is authorized
  if p_organization is null and v_row.organization_id is not null and p_club is null then
    v_org_id := v_row.organization_id;
  end if;

  if not public.can_manage_event(p_event, v_uid) then
    raise exception 'Only authorized organizers can edit this event.' using errcode = '42501';
  end if;

  if v_row.cancelled_at is not null then
    raise exception 'Cancelled events cannot be edited.';
  end if;

  if v_cover is not null and v_cover <> coalesce(v_row.cover_url, '') then
    if not public.is_valid_event_cover_url(v_cover, v_uid) then
      raise exception 'That event cover image location is not valid.' using errcode = '22023';
    end if;
  end if;

  v_tags := public.assert_event_payload(
    p_title, p_summary, p_category, coalesce(p_tags, v_row.tags),
    p_format, p_venue, p_online_url, p_timezone,
    p_starts_at, p_ends_at, p_audience, p_reg_eligibility, p_reg_type,
    p_capacity, p_reg_opens_at, p_reg_deadline);

  select college_id into v_my_college from public.profiles where id = v_uid;

  if v_org_id is distinct from v_row.organization_id then
    if v_org_id is not null and not public.can_manage_org_events(v_org_id, v_uid) then
      raise exception 'Only owners, admins, or event managers of that organization can attach its events.'
        using errcode = '42501';
    end if;
    if v_org_id is null and v_row.created_by <> v_uid then
      raise exception 'Only the original creator can detach an organization.' using errcode = '42501';
    end if;
  end if;

  if v_org_id is not null then
    select * into v_org from public.organizations where id = v_org_id;
    if v_org.id is null or v_org.status <> 'active' or v_org.verification_status = 'suspended' then
      raise exception 'Events for inactive or suspended organizations cannot be edited.'
        using errcode = '42501';
    end if;
    if v_org.college_id is not null then
      if v_college is null then v_college := v_org.college_id;
      elsif v_college <> v_org.college_id then
        raise exception 'Organization college events must belong to the organization college.'
          using errcode = '22023';
      end if;
    end if;
  else
    if p_club is distinct from v_row.club_id then
      if p_club is not null and not public.is_club_moderator(p_club, v_uid) then
        raise exception 'Only owners and moderators of the chosen community can attach its events.';
      end if;
      if p_club is null and v_row.created_by <> v_uid then
        raise exception 'Only the original organizer can detach the community.';
      end if;
    end if;

    if v_college is distinct from v_row.college_id and v_college is not null then
      if v_my_college is null or v_my_college <> v_college then
        raise exception 'You can only publish events for your declared college.';
      end if;
    end if;
  end if;

  if p_reg_type is distinct from v_row.reg_type then
    if exists (
      select 1 from public.event_rsvps r
      where r.event_id = v_row.id and r.status <> 'cancelled'
    ) then
      raise exception 'Responses already exist — registration mode cannot be switched.';
    end if;
  end if;

  if p_capacity is not null then
    select count(*) into v_seats
    from public.event_rsvps r
    where r.event_id = v_row.id and r.status in ('registered', 'going');
    if v_seats > p_capacity then
      raise exception 'Registrations exceed the new capacity.';
    end if;
  end if;

  update public.events set
    title = btrim(p_title),
    summary = nullif(btrim(coalesce(p_summary, '')), ''),
    description = v_description,
    category = p_category,
    tags = v_tags,
    cover_url = v_cover,
    college_id = v_college,
    club_id = p_club,
    organization_id = v_org_id,
    audience = p_audience,
    reg_eligibility = case when p_audience = 'community' then 'community' else p_reg_eligibility end,
    reg_type = p_reg_type,
    format = p_format,
    venue = nullif(btrim(coalesce(p_venue, '')), ''),
    venue_address = nullif(btrim(coalesce(p_venue_address, '')), ''),
    city = nullif(btrim(coalesce(p_city, '')), ''),
    map_url = nullif(btrim(coalesce(p_map_url, '')), ''),
    online_url = nullif(btrim(coalesce(p_online_url, '')), ''),
    access_notes = nullif(btrim(coalesce(p_access_notes, '')), ''),
    timezone = coalesce(nullif(btrim(p_timezone), ''), 'Asia/Kolkata'),
    starts_at = p_starts_at,
    ends_at = p_ends_at,
    registration_url = nullif(btrim(coalesce(p_registration_url, '')), ''),
    capacity = p_capacity,
    reg_opens_at = p_reg_opens_at,
    reg_deadline = p_reg_deadline,
    featured = p_featured,
    updated_at = now()
  where id = p_event;

  if v_row.published then
    perform public.notify_member(r.user_id, v_uid, 'event_updated', 'event', v_row.id)
    from public.event_rsvps r
    where r.event_id = v_row.id
      and r.status in ('registered', 'waitlisted', 'going', 'interested');
  end if;
end;
$$;

-- Updated publish_event: enforces verified active organization gate & notifies team
create or replace function public.publish_event(
  p_event   uuid,
  p_publish boolean default true
)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_row public.events;
  v_org public.organizations%rowtype;
begin
  if v_uid is null then
    raise exception 'Sign in to manage events.';
  end if;

  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  select * into v_row from public.events where id = p_event for update;
  if v_row is null then
    raise exception 'That event does not exist.';
  end if;

  if not public.can_manage_event(p_event, v_uid) then
    raise exception 'Only authorized organizers can manage publishing.' using errcode = '42501';
  end if;

  if p_publish then
    if v_row.cancelled_at is not null then
      raise exception 'Cancelled events cannot be republished.';
    end if;
    if v_row.published then
      raise exception 'This event is already published.';
    end if;

    if v_row.organization_id is not null then
      select * into v_org from public.organizations where id = v_row.organization_id;
      if v_org.id is null or v_org.status <> 'active' or v_org.verification_status <> 'verified' then
        raise exception 'Only verified, active organizations can publish official events.'
          using errcode = '42501';
      end if;
    end if;

    update public.events
    set published = true,
        published_at = coalesce(published_at, now()),
        published_by = v_uid
    where id = p_event;

    if v_row.organization_id is not null then
      perform public.notify_member(m.user_id, v_uid, 'event_updated', 'event', p_event)
      from public.organization_members m
      where m.org_id = v_row.organization_id
        and m.status = 'active'
        and m.user_id <> v_uid;
    end if;
  else
    update public.events set published = false where id = p_event;
  end if;
end;
$$;

-- Updated save_club_event (0110 signature preserved, generates slug + 'club' source)
create or replace function public.save_club_event(
  p_club             uuid,
  p_event            uuid,
  p_title            text,
  p_description      text,
  p_venue            text,
  p_start_at         timestamptz,
  p_end_at           timestamptz,
  p_cover_url        text,
  p_registration_url text,
  p_capacity         integer
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_id uuid;
  v_creator uuid;
  v_existing_cover text;
  v_base text;
  v_slug text;
  v_cover text := nullif(btrim(coalesce(p_cover_url, '')), '');
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Sign in with an active account to manage club events.' using errcode = '42501';
  end if;
  if not public.is_club_moderator(p_club, v_uid) then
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
    if v_cover is not null and not public.is_valid_event_cover_url(v_cover, v_uid) then
      raise exception 'That event cover image location is not valid.' using errcode = '22023';
    end if;

    v_base := left(regexp_replace(lower(btrim(p_title)), '[^a-z0-9]+', '-', 'g'), 60);
    v_base := btrim(v_base, '-');
    if v_base = '' then v_base := 'event'; end if;
    loop
      v_slug := v_base || '-' || substr(md5(v_base || clock_timestamp()::text || random()::text), 1, 6);
      exit when not exists (select 1 from public.events e where e.slug = v_slug);
    end loop;

    insert into public.events (
      slug, club_id, created_by, title, description, venue, starts_at, ends_at,
      cover_url, registration_url, capacity, audience, reg_eligibility, reg_type,
      published, published_at, event_source, publication_status
    )
    values (
      v_slug, p_club, v_uid, btrim(p_title), btrim(coalesce(p_description, '')),
      nullif(btrim(coalesce(p_venue, '')), ''), p_start_at, p_end_at, v_cover,
      nullif(btrim(coalesce(p_registration_url, '')), ''), p_capacity,
      'community', 'community', 'rsvp', true, now(), 'club', 'published'
    )
    returning id into v_id;
    return v_id;
  end if;

  select created_by, cover_url into v_creator, v_existing_cover
  from public.events where id = p_event and club_id = p_club;
  if v_creator is null then
    raise exception 'That event does not belong to this community.';
  end if;
  if v_creator <> v_uid and not public.is_club_owner(p_club, v_uid) then
    raise exception 'Only the organizer or the owner can edit an event.';
  end if;
  if v_cover is not null and v_cover <> coalesce(v_existing_cover, '')
     and not public.is_valid_event_cover_url(v_cover, v_uid) then
    raise exception 'That event cover image location is not valid.' using errcode = '22023';
  end if;

  update public.events set
    title = btrim(p_title),
    description = btrim(coalesce(p_description, '')),
    venue = nullif(btrim(coalesce(p_venue, '')), ''),
    starts_at = p_start_at,
    ends_at = p_end_at,
    cover_url = v_cover,
    registration_url = nullif(btrim(coalesce(p_registration_url, '')), ''),
    capacity = p_capacity
  where id = p_event
  returning id into v_id;
  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. Atomic capacity-locked registration & waitlist promotion
-- ---------------------------------------------------------------------------
create or replace function public.register_event(
  p_event  uuid,
  p_status text default 'registered'
)
returns text
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_ev record;
  v_current text;
  v_my_college uuid;
  v_seats integer;
begin
  if v_uid is null then
    raise exception 'Sign in to join events.';
  end if;

  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  select e.id, e.published, e.cancelled_at, e.reg_type, e.reg_eligibility, e.club_id,
         e.college_id, e.organization_id, e.reg_opens_at, e.reg_deadline,
         e.starts_at, e.capacity, e.waitlist, e.created_by,
         o.status as org_status, o.verification_status as org_verif
    into v_ev
  from public.events e
  left join public.organizations o on o.id = e.organization_id
  where e.id = p_event
  for update of e;

  if v_ev.id is null then
    raise exception 'That event does not exist.';
  end if;
  if not (p_status = any (array['registered', 'going', 'interested', 'not_going'])) then
    raise exception 'Unknown registration request.';
  end if;
  if v_ev.cancelled_at is not null then
    raise exception 'This event was cancelled.';
  end if;
  if not v_ev.published then
    raise exception 'This event is not open yet.';
  end if;
  if v_ev.organization_id is not null
     and (v_ev.org_status <> 'active' or v_ev.org_verif <> 'verified') then
    raise exception 'Registrations are closed because this organization is not currently verified and active.';
  end if;

  select college_id into v_my_college from public.profiles where id = v_uid;

  select r.status into v_current
  from public.event_rsvps r
  where r.event_id = p_event and r.user_id = v_uid
  for update;

  if v_current = 'registered' and p_status = 'registered' then
    raise exception 'You are already registered for this event.';
  end if;
  if v_current = 'waitlisted' and p_status = 'registered' then
    raise exception 'You are already on the waitlist for this event.';
  end if;

  if p_status = 'not_going' then
    if v_ev.reg_type = 'registration' then
      raise exception 'Cancel your registration instead of un-RSVPing.';
    end if;
    if v_current is null then
      raise exception 'You have not responded to this event yet.';
    end if;
    insert into public.event_rsvps (event_id, user_id, status)
    values (p_event, v_uid, p_status)
    on conflict (event_id, user_id) do update set status = excluded.status;
    return p_status;
  end if;

  if v_ev.reg_eligibility = 'college'
     and (v_ev.college_id is null or v_ev.college_id is distinct from v_my_college) then
    raise exception 'Registration is limited to students of the host college.';
  end if;
  if v_ev.reg_eligibility = 'community'
     and (v_ev.club_id is null or not public.is_club_active_member(v_ev.club_id, v_uid)) then
    raise exception 'Registration is limited to members of the hosting community.';
  end if;

  if p_status = 'registered' then
    if v_ev.reg_type <> 'registration' then
      raise exception 'This event uses RSVP controls instead of registration.';
    end if;
    if v_ev.reg_opens_at is not null and v_ev.reg_opens_at > now() then
      raise exception 'Registration opens soon.';
    end if;
    if v_ev.reg_deadline is not null and v_ev.reg_deadline < now() then
      raise exception 'Registration is closed — the deadline has passed.';
    end if;
    if v_ev.starts_at < now() then
      raise exception 'Registration is closed — the event already started.';
    end if;

    if v_ev.capacity is not null then
      select count(*) into v_seats
      from public.event_rsvps r
      where r.event_id = p_event and r.status = 'registered'
        and r.user_id <> v_uid;
      if v_seats >= v_ev.capacity then
        if not coalesce(v_ev.waitlist, true) then
          raise exception 'The event is full (% of % seats taken).', v_seats, v_ev.capacity;
        end if;
        insert into public.event_rsvps (event_id, user_id, status)
        values (p_event, v_uid, 'waitlisted')
        on conflict (event_id, user_id) do update
          set status = 'waitlisted', created_at = now();
        return 'waitlisted';
      end if;
    end if;

    insert into public.event_rsvps (event_id, user_id, status)
    values (p_event, v_uid, 'registered')
    on conflict (event_id, user_id) do update
      set status = 'registered', created_at = now();
    perform public.notify_member(v_ev.created_by, v_uid, 'event_registered', 'event', p_event);
    return 'registered';
  end if;

  if v_ev.reg_type = 'registration' then
    raise exception 'This event requires registration instead of RSVP.';
  end if;
  if p_status = 'going' and v_ev.capacity is not null then
    select count(*) into v_seats
    from public.event_rsvps r
    where r.event_id = p_event and r.status = 'going'
      and r.user_id <> v_uid;
    if v_seats >= v_ev.capacity then
      raise exception 'The event is full (% of % seats taken).', v_seats, v_ev.capacity;
    end if;
  end if;

  insert into public.event_rsvps (event_id, user_id, status)
  values (p_event, v_uid, p_status)
  on conflict (event_id, user_id) do update
    set status = excluded.status, created_at = now();
  return p_status;
end;
$$;

create or replace function public.cancel_registration(p_event uuid)
returns text
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_ev record;
  v_row record;
  v_promoted uuid;
begin
  if v_uid is null then
    raise exception 'Sign in first.';
  end if;

  select id, starts_at, cancelled_at into v_ev
  from public.events where id = p_event for update;
  if v_ev.id is null then
    raise exception 'That event does not exist.';
  end if;

  select * into v_row
  from public.event_rsvps r
  where r.event_id = p_event and r.user_id = v_uid
  for update;

  if v_row is null or v_row.status = 'cancelled' then
    raise exception 'You are not registered for this event.';
  end if;

  if v_row.status = 'waitlisted' then
    delete from public.event_rsvps
    where event_id = p_event and user_id = v_uid and status = 'waitlisted';
    return 'left_waitlist';
  end if;

  if v_row.status = 'registered' then
    if v_ev.starts_at < now() then
      raise exception 'The event already started — contact the organizer.';
    end if;
    delete from public.event_rsvps
    where event_id = p_event and user_id = v_uid and status = 'registered';

    select r.user_id into v_promoted
    from public.event_rsvps r
    where r.event_id = p_event and r.status = 'waitlisted'
    order by r.created_at asc
    limit 1
    for update;

    if v_promoted is not null then
      update public.event_rsvps
      set status = 'registered'
      where event_id = p_event and user_id = v_promoted and status = 'waitlisted';
      perform public.notify_member(v_promoted, v_uid, 'event_promoted', 'event', p_event);
      return 'promoted';
    end if;
    return 'cancelled';
  end if;

  raise exception 'This event uses RSVP controls — change your response there.';
end;
$$;

-- ---------------------------------------------------------------------------
-- 6. Fix report_event() & list_saved_items() for 0062 + organization parity
-- ---------------------------------------------------------------------------
create or replace function public.report_event(
  p_event   uuid,
  p_reason  text,
  p_details text default ''
)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'Sign in to report a problem.';
  end if;
  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;
  if p_reason is null or length(btrim(p_reason)) < 3 then
    raise exception 'Describe the problem in a few words.';
  end if;

  if not public.is_event_visible_to(p_event, v_uid) then
    raise exception 'That event is not available.';
  end if;

  insert into public.reports (reporter_id, event_id, reason, details)
  values (v_uid, p_event, btrim(p_reason), nullif(btrim(coalesce(p_details, '')), ''));
end;
$$;

create or replace function public.list_saved_items(
  p_kind     text default 'all',
  p_query    text default null,
  p_before   timestamptz default null,
  p_limit    integer default 12,
  p_after_id uuid default null
)
returns table (
  kind       text,
  content_id uuid,
  saved_at   timestamptz,
  payload    jsonb
)
language sql
stable
security definer
set search_path = public
as $$
  with me as (
    select w.uid as me_id, p.college_id as my_college
    from (select auth.uid() as uid) w
    left join public.profiles p on p.id = w.uid
  ),
  q as (
    select '%' || replace(replace(replace(t, '\', '\\'), '%', '\%'), '_', '\_') || '%' as term
    from (select nullif(btrim(coalesce(p_query, '')), '') as t) x
  ),
  m as (
    select w.me_id, w.my_college, coalesce(q.term, '') as term,
           coalesce(p_before, 'infinity'::timestamptz) as cutoff
    from me w cross join q
  ),
  items as (
    select
      b.created_at as saved_at,
      'post'::text as kind,
      p.id as content_id,
      jsonb_build_object(
        'body', p.body,
        'kind', p.kind,
        'media', to_jsonb(case when coalesce(array_length(p.media_urls, 1), 0) > 0 then p.media_urls[1] end),
        'anonymous', p.is_anonymous,
        'author_id', case when p.is_anonymous then null else p.author_id end,
        'author_name', case when p.is_anonymous then null else pr.display_name end,
        'author_username', case when p.is_anonymous then null else pr.username end,
        'author_avatar', case when p.is_anonymous then null else pr.avatar_url end,
        'author_verified', case when p.is_anonymous then null else coalesce(pr.is_verified, false) end,
        'college', c.short_name,
        'created_at', p.created_at,
        'like_count', (select count(*) from public.post_likes pl where pl.post_id = p.id),
        'comment_count', (select count(*) from public.post_comments pc where pc.post_id = p.id)
      ) as payload
    from public.post_bookmarks b
    join public.posts p
      on p.id = b.post_id
     and p.is_published = true
     and (p.kind is distinct from 'reel')
     and (p.community_id is null or exists (
           select 1 from public.clubs cxc
           where cxc.id = p.community_id
             and cxc.archived_at is null
             and (cxc.privacy = 'public'
                  or public.is_club_active_member(cxc.id, (select me_id from m))))
         )
    left join public.profiles pr on pr.id = p.author_id
    left join public.colleges c on c.id = p.college_id
    cross join m
    where b.user_id = (select me_id from m)
      and (
        b.created_at < (select cutoff from m)
        or (p_before is not null and b.created_at = p_before
            and (p_after_id is null or b.post_id < p_after_id))
      )
      and ((select term from m) = '' or p.body ilike (select term from m))
      and (p_kind in ('all', 'post'))

    union all

    select
      b.created_at,
      'reel'::text,
      p.id,
      jsonb_build_object(
        'body', p.body,
        'media', to_jsonb(case when coalesce(array_length(p.media_urls, 1), 0) > 0 then p.media_urls[1] end),
        'thumbnail', p.thumbnail_url,
        'author_id', p.author_id,
        'author_name', pr.display_name,
        'author_username', pr.username,
        'author_avatar', pr.avatar_url,
        'author_verified', coalesce(pr.is_verified, false),
        'college', c.short_name,
        'created_at', p.created_at,
        'like_count', (select count(*) from public.post_likes pl where pl.post_id = p.id),
        'comment_count', (select count(*) from public.post_comments pc where pc.post_id = p.id)
      )
    from public.post_bookmarks b
    join public.posts p
      on p.id = b.post_id
     and p.is_published = true
     and p.kind = 'reel'
     and (p.community_id is null or exists (
           select 1 from public.clubs cxc
           where cxc.id = p.community_id
             and cxc.archived_at is null
             and (cxc.privacy = 'public'
                  or public.is_club_active_member(cxc.id, (select me_id from m))))
         )
    left join public.profiles pr on pr.id = p.author_id
    left join public.colleges c on c.id = p.college_id
    cross join m
    where b.user_id = (select me_id from m)
      and (
        b.created_at < (select cutoff from m)
        or (p_before is not null and b.created_at = p_before
            and (p_after_id is null or b.post_id < p_after_id))
      )
      and ((select term from m) = '' or p.body ilike (select term from m))
      and (p_kind in ('all', 'reel'))

    union all

    select
      v.created_at,
      'event'::text,
      e.id,
      jsonb_build_object(
        'title', e.title,
        'slug', e.slug,
        'cover', e.cover_url,
        'category', e.category,
        'format', e.format,
        'venue', e.venue,
        'city', e.city,
        'starts_at', e.starts_at,
        'ends_at', e.ends_at,
        'audience', e.audience,
        'published', e.published,
        'cancelled_at', e.cancelled_at,
        'event_source', e.event_source,
        'college_name', cg.name,
        'club_name', cb.name,
        'club_slug', cb.slug,
        'organization_name', o.name,
        'organization_slug', o.slug,
        'organization_verified', (o.verification_status = 'verified'),
        'capacity', e.capacity,
        'registered_count', (select count(*) from public.event_rsvps er
                              where er.event_id = e.id and er.status = 'registered')
      ) as payload
    from public.saved_events v
    join public.events e
      on e.id = v.event_id
     and public.is_event_visible_to(e.id, (select me_id from m))
    left join public.colleges cg on cg.id = e.college_id
    left join public.clubs cb on cb.id = e.club_id
    left join public.organizations o on o.id = e.organization_id
    cross join m
    where v.user_id = (select me_id from m)
      and (
        v.created_at < (select cutoff from m)
        or (p_before is not null and v.created_at = p_before
            and (p_after_id is null or v.event_id < p_after_id))
      )
      and ((select term from m) = ''
           or e.title ilike (select term from m)
           or coalesce(e.venue, '') ilike (select term from m)
           or coalesce(o.name, '') ilike (select term from m))
      and (p_kind in ('all', 'event'))

    union all

    select
      v.created_at,
      'listing'::text,
      l.id,
      jsonb_build_object(
        'title', l.title,
        'slug', l.slug,
        'price', l.price,
        'transaction_type', l.transaction_type,
        'category', l.category,
        'condition', l.condition,
        'image', to_jsonb(case when coalesce(array_length(l.images, 1), 0) > 0 then l.images[1] end),
        'status', l.status,
        'audience', l.audience,
        'college_name', (select name from public.colleges c where c.id = l.college_id),
        'owner_name', op.display_name,
        'owner_id', l.owner_id,
        'created_at', l.created_at
      ) as payload
    from public.saved_listings v
    join public.marketplace_listings l
      on l.id = v.listing_id
     and l.moderation_status = 'clean'
     and l.status in ('active', 'sold')
     and (l.audience = 'global'
          or (l.audience = 'college' and l.college_id = (select my_college from m)))
    left join public.profiles op on op.id = l.owner_id
    cross join m
    where v.user_id = (select me_id from m)
      and (
        v.created_at < (select cutoff from m)
        or (p_before is not null and v.created_at = p_before
            and (p_after_id is null or v.listing_id < p_after_id))
      )
      and ((select term from m) = '' or l.title ilike (select term from m))
      and (p_kind in ('all', 'listing'))

    union all

    select
      sr.created_at,
      'resource'::text,
      r.id,
      jsonb_build_object(
        'title', r.title,
        'description', r.description,
        'link_url', r.link_url,
        'file_name', r.file_name,
        'mime_type', r.mime_type,
        'file_size', r.file_size,
        'storage_path', r.storage_path,
        'club_id', r.club_id,
        'club_name', c.name,
        'club_slug', c.slug
      )
    from public.saved_resources sr
    join public.community_resources r on r.id = sr.resource_id
    join public.clubs c
      on c.id = r.club_id
     and c.archived_at is null
     and (c.privacy = 'public' or public.is_club_active_member(c.id, (select me_id from m)))
    cross join m
    where sr.user_id = (select me_id from m)
      and (
        sr.created_at < (select cutoff from m)
        or (p_before is not null and sr.created_at = p_before
            and (p_after_id is null or sr.resource_id < p_after_id))
      )
      and ((select term from m) = ''
           or r.title ilike (select term from m)
           or coalesce(r.description, '') ilike (select term from m))
      and (p_kind in ('all', 'resource'))
  )
  select items.kind, items.content_id, items.saved_at, items.payload
  from items
  order by items.saved_at desc, items.content_id desc
  limit least(greatest(coalesce(p_limit, 12), 1), 50);
$$;

-- ---------------------------------------------------------------------------
-- 7. Hybrid discovery, detail & Org Studio event analytics RPCs
-- ---------------------------------------------------------------------------
drop function if exists public.list_events(text, text, text, text, text, text, text, integer, integer);
create function public.list_events(
  p_mode     text default 'discover',
  p_query    text default null,
  p_category text default null,
  p_format   text default null,
  p_scope    text default null,
  p_month    text default null,
  p_sort     text default null,
  p_limit    integer default 24,
  p_offset   integer default 0,
  p_source   text default null
)
returns table (
  id                              uuid,
  slug                            text,
  title                           text,
  summary                         text,
  category                        text,
  tags                            text[],
  cover_url                       text,
  format                          text,
  venue                           text,
  venue_address                   text,
  city                            text,
  map_url                         text,
  starts_at                       timestamptz,
  ends_at                         timestamptz,
  timezone_name                   text,
  audience                        text,
  reg_eligibility                 text,
  reg_type                        text,
  reg_opens_at                    timestamptz,
  reg_deadline                    timestamptz,
  registration_url                text,
  capacity                        integer,
  seats_taken                     integer,
  going_count                     integer,
  interested_count                integer,
  featured                        boolean,
  published                       boolean,
  cancelled_at                    timestamptz,
  created_at                      timestamptz,
  updated_at                      timestamptz,
  college_id                      uuid,
  college_name                    text,
  college_short_name              text,
  club_id                         uuid,
  club_name                       text,
  club_slug                       text,
  organizer_id                    uuid,
  organizer_name                  text,
  organizer_username              text,
  my_status                       text,
  saved                           boolean,
  can_manage                      boolean,
  event_source                    text,
  publication_status              text,
  organization_id                 uuid,
  organization_name               text,
  organization_slug               text,
  organization_logo_url           text,
  organization_verification_status text,
  organization_type               text
)
language sql
stable
security definer
set search_path = public
as $$
  with whoami as (
    select w.uid as me_id, p.college_id as my_college
    from (select auth.uid() as uid) w
    left join public.profiles p on p.id = w.uid
  ),
  q as (
    select '%' || replace(replace(replace(t, '\', '\\'), '%', '\%'), '_', '\_') || '%' as term
    from (select nullif(btrim(coalesce(p_query, '')), '') as t) x
  ),
  scoped as (
    select e.*, w.me_id, w.my_college
    from public.events e
    cross join whoami w
    left join public.organizations o on o.id = e.organization_id
    where (
      (e.organization_id is null and e.created_by = w.me_id)
      or (e.organization_id is not null and w.me_id is not null and public.is_org_member(e.organization_id))
      or exists (
        select 1 from public.event_rsvps r
        where r.event_id = e.id and r.user_id = w.me_id
          and r.status = any (array['registered', 'waitlisted', 'going', 'interested'])
      )
      or (
        e.published
        and (
          e.organization_id is null
          or (o.id is not null and o.status = 'active' and o.verification_status = 'verified')
        )
        and (
          e.audience = 'public'
          or (
            w.me_id is not null
            and (
              (e.audience = 'college' and e.college_id = w.my_college)
              or (e.audience = 'community' and e.club_id is not null
                  and public.is_club_active_member(e.club_id, w.me_id))
              or (e.audience = 'group' and e.college_id is not null
                  and public.shares_institution_group(e.college_id, w.my_college))
              or (e.audience = 'campus' and e.college_id is not null
                  and public.colleges_share_campus(e.college_id, w.my_college))
            )
          )
        )
      )
    )
    and (
      (p_mode = 'organized' and (
        e.created_by = w.me_id
        or (e.organization_id is not null and public.can_manage_org_events(e.organization_id, w.me_id))
      ))
      or (p_mode = 'registered' and exists (
          select 1 from public.event_rsvps r2
          where r2.event_id = e.id and r2.user_id = w.me_id
            and r2.status = any (array['registered', 'waitlisted', 'going', 'interested'])))
      or (p_mode = 'saved' and exists (
          select 1 from public.saved_events s
          where s.event_id = e.id and s.user_id = w.me_id))
      or (p_mode = 'mycollege' and e.published
          and (e.organization_id is null or (o.status = 'active' and o.verification_status = 'verified'))
          and e.college_id = w.my_college)
      or (p_mode = 'following' and e.published
          and (e.organization_id is null or (o.status = 'active' and o.verification_status = 'verified'))
          and (
            (e.club_id is not null and exists (
              select 1 from public.club_members cm
              where cm.club_id = e.club_id and cm.user_id = w.me_id and cm.status = 'active'))
            or (e.organization_id is not null and public.is_org_member(e.organization_id))
          ))
      or (p_mode in ('discover', 'foryou', 'upcoming') and e.published
          and (e.organization_id is null or (o.status = 'active' and o.verification_status = 'verified'))
          and coalesce(e.ends_at, e.starts_at) >= now())
      or (p_mode = 'past' and e.published and coalesce(e.ends_at, e.starts_at) < now())
    )
    and (e.cancelled_at is null or p_mode in ('organized', 'registered', 'saved', 'past'))
  )
  select
    s.id, s.slug, s.title, s.summary, s.category, s.tags, s.cover_url, s.format,
    s.venue, s.venue_address, s.city, s.map_url, s.starts_at, s.ends_at,
    s.timezone as timezone_name, s.audience, s.reg_eligibility, s.reg_type,
    s.reg_opens_at, s.reg_deadline, s.registration_url, s.capacity,
    (select count(*) from public.event_rsvps r where r.event_id = s.id and r.status = 'registered')::int,
    (select count(*) from public.event_rsvps r where r.event_id = s.id and r.status = 'going')::int,
    (select count(*) from public.event_rsvps r where r.event_id = s.id and r.status = 'interested')::int,
    s.featured, s.published, s.cancelled_at, s.created_at, s.updated_at,
    s.college_id, cg.name, cg.short_name, s.club_id, cb.name, cb.slug,
    s.created_by, op.display_name, op.username,
    (select r.status from public.event_rsvps r where r.event_id = s.id and r.user_id = s.me_id limit 1),
    exists (select 1 from public.saved_events sv where sv.event_id = s.id and sv.user_id = s.me_id),
    public.can_manage_event(s.id, s.me_id),
    s.event_source,
    s.publication_status,
    s.organization_id,
    org.name as organization_name,
    org.slug as organization_slug,
    org.logo_url as organization_logo_url,
    org.verification_status as organization_verification_status,
    org.org_type as organization_type
  from scoped s
  cross join q
  left join public.colleges cg on cg.id = s.college_id
  left join public.clubs cb on cb.id = s.club_id
  left join public.organizations org on org.id = s.organization_id
  left join public.profiles op on op.id = s.created_by
  where (
    q.term is null
    or s.title ilike q.term
    or s.summary ilike q.term
    or (s.description is not null and s.description ilike q.term)
    or s.city ilike q.term
    or s.venue ilike q.term
    or cg.name ilike q.term
    or cg.short_name ilike q.term
    or cb.name ilike q.term
    or org.name ilike q.term
    or org.slug ilike q.term
    or op.display_name ilike q.term
    or exists (select 1 from unnest(s.tags) tg where tg ilike q.term)
  )
  and (p_category is null or btrim(p_category) in ('', 'All') or s.category = btrim(p_category))
  and (p_format is null or btrim(p_format) in ('', 'any') or s.format = btrim(p_format))
  and (p_source is null or btrim(p_source) in ('', 'any') or s.event_source = btrim(p_source))
  and (
    p_scope is null or btrim(coalesce(p_scope, '')) in ('', 'any')
    or (btrim(p_scope) = 'global' and s.club_id is null and s.college_id is null)
    or (btrim(p_scope) = 'college' and s.audience = 'college')
    or (btrim(p_scope) = 'community' and s.club_id is not null)
    or (btrim(p_scope) = 'group' and s.audience = 'group')
    or (btrim(p_scope) = 'campus' and s.audience = 'campus')
  )
  and (
    p_month is null or btrim(p_month) = ''
    or (
      s.starts_at < to_date(btrim(p_month), 'YYYY-MM') + interval '1 month'
      and coalesce(s.ends_at, s.starts_at + interval '1 second') >= to_date(btrim(p_month), 'YYYY-MM')
    )
  )
  order by
    (case when p_mode in ('discover', 'foryou')
              and coalesce(btrim(coalesce(p_sort, 'recommended')), 'recommended') = 'recommended'
          then (case
                  when (s.my_college is not null and s.college_id = s.my_college)
                       or (s.club_id is not null and exists (
                             select 1 from public.club_members cm2
                             where cm2.club_id = s.club_id
                               and cm2.user_id = s.me_id and cm2.status = 'active'))
                  then 1 else 0 end)
          else 0 end) desc,
    (case
      when (coalesce(btrim(coalesce(p_sort, '')), '') = 'new'
            and p_mode not in ('registered', 'saved')) or p_mode = 'organized'
        then 2000000000 - extract(epoch from coalesce(s.updated_at, s.created_at))
      when p_mode = 'past'
        then -extract(epoch from s.starts_at)
      when p_mode = 'registered'
        then (case when coalesce(s.ends_at, s.starts_at) >= now()
                   then extract(epoch from s.starts_at)
                   else 2000000000 - extract(epoch from s.starts_at) end)
      else (case when coalesce(s.ends_at, s.starts_at) >= now()
                 then extract(epoch from s.starts_at)
                 else -extract(epoch from s.starts_at) end)
    end),
    s.id
  limit least(greatest(coalesce(p_limit, 24), 1), 60)
  offset greatest(coalesce(p_offset, 0), 0);
$$;

drop function if exists public.event_detail(text);
create function public.event_detail(p_slug text)
returns table (
  id                              uuid,
  slug                            text,
  title                           text,
  summary                         text,
  description                     text,
  category                        text,
  tags                            text[],
  cover_url                       text,
  format                          text,
  venue                           text,
  venue_address                   text,
  city                            text,
  map_url                         text,
  online_url                      text,
  access_notes                    text,
  starts_at                       timestamptz,
  ends_at                         timestamptz,
  timezone_name                   text,
  audience                        text,
  reg_eligibility                 text,
  reg_type                        text,
  reg_opens_at                    timestamptz,
  reg_deadline                    timestamptz,
  registration_url                text,
  capacity                        integer,
  seats_taken                     integer,
  going_count                     integer,
  interested_count                integer,
  waitlist_enabled                boolean,
  featured                        boolean,
  published                       boolean,
  cancelled_at                    timestamptz,
  created_at                      timestamptz,
  updated_at                      timestamptz,
  college_id                      uuid,
  college_name                    text,
  college_short_name              text,
  club_id                         uuid,
  club_name                       text,
  club_slug                       text,
  organizer_id                    uuid,
  organizer_name                  text,
  organizer_username              text,
  my_status                       text,
  saved                           boolean,
  can_manage                      boolean,
  links_revealed                  boolean,
  event_source                    text,
  publication_status              text,
  organization_id                 uuid,
  organization_name               text,
  organization_slug               text,
  organization_logo_url           text,
  organization_verification_status text,
  organization_type               text,
  organization_website_url        text,
  organization_contact_email      text
)
language sql
stable
security definer
set search_path = public
as $$
  with whoami as (
    select auth.uid() as me_id
  ),
  core as (
    select e.*, w.me_id
    from public.events e
    cross join whoami w
    where e.slug = lower(btrim(p_slug))
      and public.is_event_visible_to(e.id, w.me_id)
  ),
  flags as (
    select
      c.*,
      public.can_manage_event(c.id, c.me_id) as can_manage,
      (select r.status from public.event_rsvps r where r.event_id = c.id and r.user_id = c.me_id limit 1) as my_status
    from core c
  )
  select
    f.id, f.slug, f.title, f.summary, f.description, f.category, f.tags, f.cover_url, f.format,
    f.venue, f.venue_address, f.city, f.map_url,
    case when f.can_manage
              or f.my_status = any (array['registered', 'waitlisted', 'going', 'interested'])
         then f.online_url end,
    case when f.can_manage
              or f.my_status = any (array['registered', 'waitlisted', 'going', 'interested'])
         then f.access_notes end,
    f.starts_at, f.ends_at, f.timezone as timezone_name, f.audience, f.reg_eligibility, f.reg_type,
    f.reg_opens_at, f.reg_deadline, f.registration_url, f.capacity,
    (select count(*) from public.event_rsvps r where r.event_id = f.id and r.status = 'registered')::int,
    (select count(*) from public.event_rsvps r where r.event_id = f.id and r.status = 'going')::int,
    (select count(*) from public.event_rsvps r where r.event_id = f.id and r.status = 'interested')::int,
    f.waitlist as waitlist_enabled, f.featured, f.published, f.cancelled_at, f.created_at, f.updated_at,
    f.college_id, cg.name, cg.short_name, f.club_id, cb.name, cb.slug,
    f.created_by, op.display_name, op.username,
    f.my_status,
    exists (select 1 from public.saved_events sv where sv.event_id = f.id and sv.user_id = f.me_id),
    f.can_manage,
    (f.can_manage or f.my_status = any (array['registered', 'waitlisted', 'going', 'interested'])) as links_revealed,
    f.event_source,
    f.publication_status,
    f.organization_id,
    org.name as organization_name,
    org.slug as organization_slug,
    org.logo_url as organization_logo_url,
    org.verification_status as organization_verification_status,
    org.org_type as organization_type,
    org.website_url as organization_website_url,
    org.contact_email as organization_contact_email
  from flags f
  left join public.colleges cg on cg.id = f.college_id
  left join public.clubs cb on cb.id = f.club_id
  left join public.organizations org on org.id = f.organization_id
  left join public.profiles op on op.id = f.created_by;
$$;

-- Authorized Org Studio event listing & registration counts
create or replace function public.list_org_events(
  p_org_id uuid,
  p_status text default 'all'
)
returns table (
  id                  uuid,
  slug                text,
  title               text,
  summary             text,
  category            text,
  cover_url           text,
  format              text,
  venue               text,
  city                text,
  starts_at           timestamptz,
  ends_at             timestamptz,
  timezone_name       text,
  audience            text,
  reg_eligibility     text,
  reg_type            text,
  reg_deadline        timestamptz,
  capacity            integer,
  published           boolean,
  publication_status  text,
  cancelled_at        timestamptz,
  created_at          timestamptz,
  seats_taken         integer,
  waitlisted_count    integer,
  going_count         integer,
  interested_count    integer,
  attended_count      integer,
  can_manage          boolean
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_filter text := lower(btrim(coalesce(p_status, 'all')));
begin
  if v_uid is null or not (public.is_org_member(p_org_id) or public.is_admin()) then
    raise exception 'Only active organization members can view workspace events.'
      using errcode = '42501';
  end if;

  return query
  select
    e.id,
    e.slug,
    e.title,
    e.summary,
    e.category,
    e.cover_url,
    e.format,
    e.venue,
    e.city,
    e.starts_at,
    e.ends_at,
    e.timezone as timezone_name,
    e.audience,
    e.reg_eligibility,
    e.reg_type,
    e.reg_deadline,
    e.capacity,
    e.published,
    e.publication_status,
    e.cancelled_at,
    e.created_at,
    (select count(*) from public.event_rsvps r where r.event_id = e.id and r.status = 'registered')::int as seats_taken,
    (select count(*) from public.event_rsvps r where r.event_id = e.id and r.status = 'waitlisted')::int as waitlisted_count,
    (select count(*) from public.event_rsvps r where r.event_id = e.id and r.status = 'going')::int as going_count,
    (select count(*) from public.event_rsvps r where r.event_id = e.id and r.status = 'interested')::int as interested_count,
    (select count(*) from public.event_rsvps r where r.event_id = e.id and r.attendance_status = 'attended')::int as attended_count,
    public.can_manage_org_events(p_org_id, v_uid) as can_manage
  from public.events e
  where e.organization_id = p_org_id
    and (
      v_filter = 'all'
      or (v_filter = 'published' and e.published and e.cancelled_at is null)
      or (v_filter = 'draft' and not e.published and e.cancelled_at is null)
      or (v_filter = 'cancelled' and e.cancelled_at is not null)
    )
  order by
    (e.cancelled_at is null) desc,
    (not e.published) desc,
    e.starts_at desc;
end;
$$;

-- ---------------------------------------------------------------------------
-- 8. Explicit RPC execution permissions
-- ---------------------------------------------------------------------------
revoke all on function public.create_event(
  text, text, text, text, text[], text, uuid, uuid, text, text, text, text,
  text, text, text, text, text, text, text, timestamptz, timestamptz, integer,
  timestamptz, timestamptz, text, boolean, boolean, uuid
) from public, anon;
grant execute on function public.create_event(
  text, text, text, text, text[], text, uuid, uuid, text, text, text, text,
  text, text, text, text, text, text, text, timestamptz, timestamptz, integer,
  timestamptz, timestamptz, text, boolean, boolean, uuid
) to authenticated;

revoke all on function public.update_event(
  uuid, text, text, text, text, text[], text, uuid, uuid, text, text, text,
  text, text, text, text, text, text, text, text, timestamptz, timestamptz,
  integer, timestamptz, timestamptz, text, boolean, uuid
) from public, anon;
grant execute on function public.update_event(
  uuid, text, text, text, text, text[], text, uuid, uuid, text, text, text,
  text, text, text, text, text, text, text, text, timestamptz, timestamptz,
  integer, timestamptz, timestamptz, text, boolean, uuid
) to authenticated;

revoke all on function public.publish_event(uuid, boolean) from public, anon;
grant execute on function public.publish_event(uuid, boolean) to authenticated;

revoke all on function public.save_club_event(uuid, uuid, text, text, text, timestamptz, timestamptz, text, text, integer) from public, anon;
grant execute on function public.save_club_event(uuid, uuid, text, text, text, timestamptz, timestamptz, text, text, integer) to authenticated;

revoke all on function public.register_event(uuid, text) from public, anon;
grant execute on function public.register_event(uuid, text) to authenticated;

revoke all on function public.cancel_registration(uuid) from public, anon;
grant execute on function public.cancel_registration(uuid) to authenticated;

revoke all on function public.report_event(uuid, text, text) from public, anon;
grant execute on function public.report_event(uuid, text, text) to authenticated;

revoke all on function public.list_events(text, text, text, text, text, text, text, integer, integer, text) from public;
grant execute on function public.list_events(text, text, text, text, text, text, text, integer, integer, text) to anon, authenticated;

revoke all on function public.event_detail(text) from public;
grant execute on function public.event_detail(text) to anon, authenticated;

revoke all on function public.list_org_events(uuid, text) from public, anon;
grant execute on function public.list_org_events(uuid, text) to authenticated;

commit;
