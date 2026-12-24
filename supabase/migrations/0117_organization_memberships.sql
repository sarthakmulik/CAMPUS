-- 0117: Organization Memberships, Invitations, Helpers, RLS & RPCs (Pass 1)
--
-- Builds on 0116_organizations_foundation.sql:
--   - public.organization_members
--   - public.organization_invitations
--   - SECURITY DEFINER non-recursive role helpers (search_path = '')
--   - Expanded organizations SELECT policy for active members
--   - Last-owner protection trigger & RPC locks
--   - Tight RPC-driven mutation API (no direct client table writes)

begin;

-- ---------------------------------------------------------------------------
-- 1. organization_members
-- ---------------------------------------------------------------------------
create table if not exists public.organization_members (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references public.organizations(id) on delete cascade,
  user_id    uuid not null references public.profiles(id) on delete cascade,
  role       text not null
    check (role in ('owner', 'admin', 'editor', 'recruiter', 'viewer')),
  status     text not null default 'active'
    check (status in ('active', 'invited', 'suspended', 'revoked')),
  invited_by uuid references public.profiles(id) on delete set null,
  joined_at  timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint organization_members_org_user_uniq unique (org_id, user_id)
);

create index if not exists organization_members_user_active_idx
  on public.organization_members (user_id, status, org_id);

create index if not exists organization_members_org_role_idx
  on public.organization_members (org_id, role, status);

-- ---------------------------------------------------------------------------
-- 2. organization_invitations
-- ---------------------------------------------------------------------------
create table if not exists public.organization_invitations (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references public.organizations(id) on delete cascade,
  invited_user_id uuid references public.profiles(id) on delete cascade,
  invited_email   text,
  role            text not null
    check (role in ('admin', 'editor', 'recruiter', 'viewer')),
  status          text not null default 'pending'
    check (status in ('pending', 'accepted', 'declined', 'revoked', 'expired')),
  token_hash      text not null default encode(
    sha256(convert_to(gen_random_uuid()::text || ':' || clock_timestamp()::text, 'UTF8')),
    'hex'
  ),
  invited_by      uuid not null references public.profiles(id) on delete restrict,
  expires_at      timestamptz not null default (now() + interval '14 days'),
  created_at      timestamptz not null default now(),
  constraint organization_invitations_target_check
    check (invited_user_id is not null or nullif(btrim(coalesce(invited_email, '')), '') is not null),
  constraint organization_invitations_email_format_check
    check (invited_email is null or invited_email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$')
);

create unique index if not exists organization_invitations_pending_user_uniq
  on public.organization_invitations (org_id, invited_user_id)
  where status = 'pending' and invited_user_id is not null;

create unique index if not exists organization_invitations_pending_email_uniq
  on public.organization_invitations (org_id, lower(invited_email))
  where status = 'pending' and invited_email is not null;

create index if not exists organization_invitations_user_idx
  on public.organization_invitations (invited_user_id, status)
  where invited_user_id is not null;

-- ---------------------------------------------------------------------------
-- 3. SECURITY DEFINER non-recursive role helpers (search_path = '')
-- ---------------------------------------------------------------------------
create or replace function public.has_org_role(p_org_id uuid, p_roles text[])
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select auth.uid() is not null
    and exists (
      select 1
      from public.organization_members m
      join public.profiles p on p.id = m.user_id
      where m.org_id = p_org_id
        and m.user_id = auth.uid()
        and m.status = 'active'
        and m.role = any(p_roles)
        and p.account_status <> 'suspended'
    );
$$;

create or replace function public.is_org_member(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.has_org_role(
    p_org_id,
    array['owner', 'admin', 'editor', 'recruiter', 'viewer']::text[]
  );
$$;

create or replace function public.is_org_owner(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.has_org_role(p_org_id, array['owner']::text[]);
$$;

create or replace function public.is_org_admin(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.has_org_role(p_org_id, array['owner', 'admin']::text[]);
$$;

revoke all on function public.has_org_role(uuid, text[]) from public, anon;
revoke all on function public.is_org_member(uuid) from public, anon;
revoke all on function public.is_org_owner(uuid) from public, anon;
revoke all on function public.is_org_admin(uuid) from public, anon;

grant execute on function public.has_org_role(uuid, text[]) to authenticated;
grant execute on function public.is_org_member(uuid) to authenticated;
grant execute on function public.is_org_owner(uuid) to authenticated;
grant execute on function public.is_org_admin(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Expand public.organizations SELECT policy to active members
-- ---------------------------------------------------------------------------
drop policy if exists "organizations_select_policy" on public.organizations;
create policy "organizations_select_policy"
  on public.organizations
  for select
  to anon, authenticated
  using (
    public.is_admin()
    or public.is_org_member(id)
    or created_by = auth.uid()
    or (status = 'active' and verification_status = 'verified')
  );

-- ---------------------------------------------------------------------------
-- 5. Triggers: timestamps, suspension guard, and last-owner lock
-- ---------------------------------------------------------------------------
create or replace function public.prevent_last_active_org_owner_loss()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_other_owners integer;
begin
  if old.role = 'owner' and old.status = 'active' then
    if tg_op = 'DELETE' or new.role <> 'owner' or new.status <> 'active' then
      -- Allow CASCADE deletion when the parent organization itself is deleted
      if tg_op = 'DELETE' and not exists (
        select 1 from public.organizations o where o.id = old.org_id
      ) then
        return old;
      end if;

      select count(*)
      into v_other_owners
      from public.organization_members m
      where m.org_id = old.org_id
        and m.id <> old.id
        and m.role = 'owner'
        and m.status = 'active';

      if v_other_owners = 0 then
        raise exception 'An organization must retain at least one active owner.'
          using errcode = '22023';
      end if;
    end if;
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

drop trigger if exists organization_members_last_owner_guard on public.organization_members;
create trigger organization_members_last_owner_guard
  before update or delete on public.organization_members
  for each row execute function public.prevent_last_active_org_owner_loss();

drop trigger if exists organization_members_touch on public.organization_members;
create trigger organization_members_touch
  before update on public.organization_members
  for each row execute function public.touch_updated_at();

drop trigger if exists tr_block_suspended_writes on public.organization_members;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.organization_members
  for each row execute function public.assert_caller_not_suspended();

drop trigger if exists tr_block_suspended_writes on public.organization_invitations;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.organization_invitations
  for each row execute function public.assert_caller_not_suspended();

-- ---------------------------------------------------------------------------
-- 6. RLS for organization_members & organization_invitations (RPC-only writes)
-- ---------------------------------------------------------------------------
alter table public.organization_members enable row level security;
alter table public.organization_invitations enable row level security;

revoke all on public.organization_members from public;
revoke insert, update, delete on public.organization_members from anon, authenticated;
grant select on public.organization_members to authenticated;

drop policy if exists "organization_members_select_policy" on public.organization_members;
create policy "organization_members_select_policy"
  on public.organization_members
  for select
  to authenticated
  using (
    public.is_admin()
    or (user_id = auth.uid() and status in ('active', 'invited'))
    or public.is_org_member(org_id)
  );

revoke all on public.organization_invitations from public;
revoke select, insert, update, delete on public.organization_invitations from anon, authenticated;
grant select (
  id, org_id, invited_user_id, invited_email, role, status, invited_by, expires_at, created_at
) on public.organization_invitations to authenticated;

drop policy if exists "organization_invitations_select_policy" on public.organization_invitations;
create policy "organization_invitations_select_policy"
  on public.organization_invitations
  for select
  to authenticated
  using (
    public.is_admin()
    or invited_user_id = auth.uid()
    or public.is_org_admin(org_id)
  );

-- ---------------------------------------------------------------------------
-- 7. Mutation & Query RPCs
-- ---------------------------------------------------------------------------

-- 7a. create_organization
create or replace function public.create_organization(
  p_name            text,
  p_slug            text default null,
  p_org_type        text default 'club',
  p_description     text default '',
  p_website_url     text default null,
  p_contact_email   text default null,
  p_college_id      uuid default null,
  p_department_id   uuid default null,
  p_linked_club_id  uuid default null,
  p_linked_brand_id uuid default null
)
returns public.organizations
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_name text := btrim(coalesce(p_name, ''));
  v_slug text;
  v_org_type text := lower(btrim(coalesce(p_org_type, 'club')));
  v_desc text := btrim(coalesce(p_description, ''));
  v_website text := nullif(btrim(coalesce(p_website_url, '')), '');
  v_email text := nullif(lower(btrim(coalesce(p_contact_email, ''))), '');
  v_row public.organizations%rowtype;
begin
  if v_uid is null then
    raise exception 'Sign in to create an organization.' using errcode = '42501';
  end if;

  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  if not exists (select 1 from public.profiles p where p.id = v_uid) then
    raise exception 'Complete your CAMPUS profile before creating an organization.' using errcode = '42501';
  end if;

  if char_length(v_name) not between 2 and 120 then
    raise exception 'Organization name must be between 2 and 120 characters.' using errcode = '22023';
  end if;

  if v_org_type not in (
    'institution', 'club', 'committee', 'placement_cell',
    'company', 'startup', 'organizer', 'recruiter', 'brand'
  ) then
    raise exception 'Unsupported organization type.' using errcode = '22023';
  end if;

  v_slug := nullif(lower(btrim(coalesce(p_slug, ''))), '');
  if v_slug is null then
    v_slug := regexp_replace(regexp_replace(lower(v_name), '[^a-z0-9]+', '-', 'g'), '^-+|-+$', '', 'g');
  else
    v_slug := regexp_replace(v_slug, '^@+', '');
  end if;

  if v_slug !~ '^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$' then
    raise exception 'Handle/slug must be 3–64 lowercase letters, numbers, or hyphens.' using errcode = '22023';
  end if;

  if char_length(v_desc) > 2000 then
    raise exception 'Description must be 2000 characters or fewer.' using errcode = '22023';
  end if;

  if v_website is not null and v_website !~* '^https?://[^\s]+$' then
    raise exception 'Website URL must start with http:// or https://.' using errcode = '22023';
  end if;

  if v_email is not null and v_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Enter a valid contact email address.' using errcode = '22023';
  end if;

  if p_linked_club_id is not null then
    if not (public.is_admin() or public.is_club_owner(p_linked_club_id)) then
      raise exception 'Only a community owner may link that community to an organization.'
        using errcode = '42501';
    end if;
  end if;

  if p_linked_brand_id is not null then
    if not (
      public.is_admin()
      or exists (
        select 1 from public.ad_brands b
        where b.id = p_linked_brand_id and b.owner_id = v_uid
      )
    ) then
      raise exception 'Only the Brand ID owner may link that brand to an organization.'
        using errcode = '42501';
    end if;
  end if;

  if not public.is_admin() and (
    select count(*) from public.organizations o
    where o.created_by = v_uid and o.status = 'active'
  ) >= 10 then
    raise exception 'Each account can create up to 10 active organizations.' using errcode = '22023';
  end if;

  begin
    insert into public.organizations (
      name, slug, org_type, description, website_url, contact_email,
      parent_org_id, college_id, department_id, linked_club_id, linked_brand_id,
      verification_status, verified_at, verified_by, status, created_by
    )
    values (
      v_name, v_slug, v_org_type, v_desc, v_website, v_email,
      null, p_college_id, p_department_id, p_linked_club_id, p_linked_brand_id,
      'unverified', null, null, 'active', v_uid
    )
    returning * into v_row;
  exception
    when unique_violation then
      raise exception 'That organization handle or linked workspace is already in use.'
        using errcode = '23505';
  end;

  insert into public.organization_members (
    org_id, user_id, role, status, invited_by, joined_at
  )
  values (
    v_row.id, v_uid, 'owner', 'active', v_uid, now()
  );

  return v_row;
end;
$$;

-- 7b. update_organization
create or replace function public.update_organization(
  p_org_id        uuid,
  p_name          text default null,
  p_description   text default null,
  p_website_url   text default null,
  p_contact_email text default null,
  p_logo_url      text default null,
  p_cover_url     text default null,
  p_clear_logo    boolean default false,
  p_clear_cover   boolean default false
)
returns public.organizations
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_row public.organizations%rowtype;
  v_name text;
  v_desc text;
  v_website text;
  v_email text;
  v_logo text;
  v_cover text;
begin
  if v_uid is null then
    raise exception 'Sign in to update an organization.' using errcode = '42501';
  end if;

  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  if p_clear_logo and p_logo_url is not null then
    raise exception 'Cannot both clear and set an organization logo.' using errcode = '22023';
  end if;

  if p_clear_cover and p_cover_url is not null then
    raise exception 'Cannot both clear and set an organization cover image.' using errcode = '22023';
  end if;

  select *
  into v_row
  from public.organizations o
  where o.id = p_org_id
  for update;

  if not found then
    raise exception 'Organization not found.' using errcode = 'P0002';
  end if;

  if not (public.is_org_admin(p_org_id) or public.is_admin()) then
    raise exception 'Only organization owners or admins can update profile details.'
      using errcode = '42501';
  end if;

  if v_row.status <> 'active' then
    raise exception 'Inactive or archived organizations cannot be edited.'
      using errcode = '22023';
  end if;

  v_name := case when p_name is not null then btrim(p_name) else v_row.name end;
  if char_length(v_name) not between 2 and 120 then
    raise exception 'Organization name must be between 2 and 120 characters.' using errcode = '22023';
  end if;

  v_desc := case when p_description is not null then btrim(p_description) else v_row.description end;
  if char_length(v_desc) > 2000 then
    raise exception 'Description must be 2000 characters or fewer.' using errcode = '22023';
  end if;

  v_website := case
    when p_website_url is null then v_row.website_url
    else nullif(btrim(p_website_url), '')
  end;
  if v_website is not null and v_website !~* '^https?://[^\s]+$' then
    raise exception 'Website URL must start with http:// or https://.' using errcode = '22023';
  end if;

  v_email := case
    when p_contact_email is null then v_row.contact_email
    else nullif(lower(btrim(p_contact_email)), '')
  end;
  if v_email is not null and v_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Enter a valid contact email address.' using errcode = '22023';
  end if;

  v_logo := case
    when p_clear_logo then null
    when p_logo_url is not null then nullif(btrim(p_logo_url), '')
    else v_row.logo_url
  end;
  if v_logo is not null and v_logo !~* '^https?://[^\s]+$' then
    raise exception 'Logo URL must start with http:// or https://.' using errcode = '22023';
  end if;

  v_cover := case
    when p_clear_cover then null
    when p_cover_url is not null then nullif(btrim(p_cover_url), '')
    else v_row.cover_url
  end;
  if v_cover is not null and v_cover !~* '^https?://[^\s]+$' then
    raise exception 'Cover URL must start with http:// or https://.' using errcode = '22023';
  end if;

  update public.organizations
  set name = v_name,
      description = v_desc,
      website_url = v_website,
      contact_email = v_email,
      logo_url = v_logo,
      cover_url = v_cover
  where id = p_org_id
  returning * into v_row;

  return v_row;
end;
$$;

-- 7c. create_child_organization
create or replace function public.create_child_organization(
  p_parent_org_id  uuid,
  p_name           text,
  p_slug           text default null,
  p_org_type       text default 'club',
  p_description    text default '',
  p_website_url    text default null,
  p_contact_email  text default null,
  p_department_id  uuid default null,
  p_linked_club_id uuid default null
)
returns public.organizations
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_parent public.organizations%rowtype;
  v_name text := btrim(coalesce(p_name, ''));
  v_slug text;
  v_org_type text := lower(btrim(coalesce(p_org_type, 'club')));
  v_desc text := btrim(coalesce(p_description, ''));
  v_website text := nullif(btrim(coalesce(p_website_url, '')), '');
  v_email text := nullif(lower(btrim(coalesce(p_contact_email, ''))), '');
  v_row public.organizations%rowtype;
begin
  if v_uid is null then
    raise exception 'Sign in to create a child organization.' using errcode = '42501';
  end if;

  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  select *
  into v_parent
  from public.organizations o
  where o.id = p_parent_org_id
  for share;

  if not found then
    raise exception 'Parent organization not found.' using errcode = 'P0002';
  end if;

  if not (public.is_org_admin(p_parent_org_id) or public.is_admin()) then
    raise exception 'Only parent institution owners or admins may create child organizations.'
      using errcode = '42501';
  end if;

  if v_parent.org_type <> 'institution' or v_parent.parent_org_id is not null then
    raise exception 'Child workspaces may only be created under a top-level institution.'
      using errcode = '22023';
  end if;

  if v_parent.status <> 'active' then
    raise exception 'Parent institution is not active.' using errcode = '22023';
  end if;

  if v_org_type not in ('club', 'committee', 'placement_cell') then
    raise exception 'Child organization type must be club, committee, or placement_cell.'
      using errcode = '22023';
  end if;

  if char_length(v_name) not between 2 and 120 then
    raise exception 'Organization name must be between 2 and 120 characters.' using errcode = '22023';
  end if;

  v_slug := nullif(lower(btrim(coalesce(p_slug, ''))), '');
  if v_slug is null then
    v_slug := regexp_replace(regexp_replace(lower(v_name), '[^a-z0-9]+', '-', 'g'), '^-+|-+$', '', 'g');
  else
    v_slug := regexp_replace(v_slug, '^@+', '');
  end if;

  if v_slug !~ '^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$' then
    raise exception 'Handle/slug must be 3–64 lowercase letters, numbers, or hyphens.' using errcode = '22023';
  end if;

  if char_length(v_desc) > 2000 then
    raise exception 'Description must be 2000 characters or fewer.' using errcode = '22023';
  end if;

  if v_website is not null and v_website !~* '^https?://[^\s]+$' then
    raise exception 'Website URL must start with http:// or https://.' using errcode = '22023';
  end if;

  if v_email is not null and v_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Enter a valid contact email address.' using errcode = '22023';
  end if;

  if p_linked_club_id is not null then
    if not (public.is_admin() or public.is_club_owner(p_linked_club_id)) then
      raise exception 'Only a community owner may link that community.' using errcode = '42501';
    end if;
  end if;

  begin
    insert into public.organizations (
      name, slug, org_type, description, website_url, contact_email,
      parent_org_id, college_id, department_id, linked_club_id, linked_brand_id,
      verification_status, verified_at, verified_by, status, created_by
    )
    values (
      v_name, v_slug, v_org_type, v_desc, v_website, v_email,
      v_parent.id, v_parent.college_id, p_department_id, p_linked_club_id, null,
      'unverified', null, null, 'active', v_uid
    )
    returning * into v_row;
  exception
    when unique_violation then
      raise exception 'That organization handle or linked community is already in use.'
        using errcode = '23505';
  end;

  insert into public.organization_members (
    org_id, user_id, role, status, invited_by, joined_at
  )
  values (
    v_row.id, v_uid, 'owner', 'active', v_uid, now()
  );

  return v_row;
end;
$$;

-- 7d. invite_org_member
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

  select *
  into v_org
  from public.organizations o
  where o.id = p_org_id
  for share;

  if not found then
    raise exception 'Organization not found.' using errcode = 'P0002';
  end if;

  if not (public.is_org_admin(p_org_id) or public.is_admin()) then
    raise exception 'Only organization owners or admins can invite members.'
      using errcode = '42501';
  end if;

  if v_org.status <> 'active' then
    raise exception 'Cannot invite members to an inactive organization.' using errcode = '22023';
  end if;

  if v_role not in ('admin', 'editor', 'recruiter', 'viewer') then
    raise exception 'Invited role must be admin, editor, recruiter, or viewer.' using errcode = '22023';
  end if;

  if v_target_uid is null and v_username is not null then
    select p.id
    into v_target_uid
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

    select m.status
    into v_existing_member_status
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

  -- Expire any lapsed pending invitations before duplicate checks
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

-- 7e. respond_org_invite
create or replace function public.respond_org_invite(
  p_invitation_id uuid,
  p_accept        boolean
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
  v_inv public.organization_invitations%rowtype;
  v_org_status text;
  v_user_email text;
begin
  if v_uid is null then
    raise exception 'Sign in to respond to an invitation.' using errcode = '42501';
  end if;

  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  select *
  into v_inv
  from public.organization_invitations oi
  where oi.id = p_invitation_id
  for update;

  if not found then
    raise exception 'Invitation not found.' using errcode = 'P0002';
  end if;

  select case when u.email_confirmed_at is not null then lower(u.email) else null end
  into v_user_email
  from auth.users u
  where u.id = v_uid;

  if not (
    v_inv.invited_user_id = v_uid
    or (v_inv.invited_user_id is null and v_inv.invited_email is not null and v_user_email = lower(v_inv.invited_email))
  ) then
    raise exception 'You are not authorized to respond to this invitation.' using errcode = '42501';
  end if;

  if v_inv.status <> 'pending' then
    raise exception 'This invitation has already been processed.' using errcode = '22023';
  end if;

  if v_inv.expires_at <= now() then
    raise exception 'This invitation has expired.' using errcode = '22023';
  end if;

  select o.status into v_org_status
  from public.organizations o
  where o.id = v_inv.org_id;

  if v_org_status <> 'active' then
    raise exception 'This organization is no longer active.' using errcode = '22023';
  end if;

  if p_accept then
    update public.organization_invitations
    set status = 'accepted',
        invited_user_id = coalesce(invited_user_id, v_uid)
    where id = p_invitation_id
    returning * into v_inv;

    insert into public.organization_members (
      org_id, user_id, role, status, invited_by, joined_at
    )
    values (
      v_inv.org_id, v_uid, v_inv.role, 'active', v_inv.invited_by, now()
    )
    on conflict (org_id, user_id) do update
      set role = v_inv.role,
          status = 'active',
          invited_by = v_inv.invited_by,
          joined_at = coalesce(public.organization_members.joined_at, now())
      where public.organization_members.status <> 'suspended';
  else
    update public.organization_invitations
    set status = 'declined'
    where id = p_invitation_id
    returning * into v_inv;

    update public.organization_members
    set status = 'revoked'
    where org_id = v_inv.org_id
      and user_id = v_uid
      and status = 'invited';
  end if;

  return query
  select v_inv.id, v_inv.org_id, v_inv.invited_user_id, v_inv.invited_email,
         v_inv.role, v_inv.status, v_inv.invited_by, v_inv.expires_at, v_inv.created_at;
end;
$$;

-- 7f. set_org_member_role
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

  if v_new_role not in ('owner', 'admin', 'editor', 'recruiter', 'viewer') then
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

  select *
  into v_target
  from public.organization_members m
  where m.org_id = p_org_id
    and m.user_id = p_target_user_id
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
    select count(*)
    into v_other_owners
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

-- 7g. remove_org_member
create or replace function public.remove_org_member(
  p_org_id         uuid,
  p_target_user_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_target public.organization_members%rowtype;
  v_caller_is_owner boolean;
  v_other_owners integer;
begin
  if v_uid is null then
    raise exception 'Sign in to remove organization members.' using errcode = '42501';
  end if;

  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  perform 1 from public.organizations o where o.id = p_org_id for update;
  if not found then
    raise exception 'Organization not found.' using errcode = 'P0002';
  end if;

  if p_target_user_id <> v_uid
     and not (public.is_org_admin(p_org_id) or public.is_admin()) then
    raise exception 'Only organization owners or admins can remove other members.'
      using errcode = '42501';
  end if;

  select *
  into v_target
  from public.organization_members m
  where m.org_id = p_org_id
    and m.user_id = p_target_user_id
  for update;

  if not found or v_target.status = 'revoked' then
    raise exception 'Organization member not found.' using errcode = 'P0002';
  end if;

  v_caller_is_owner := public.is_org_owner(p_org_id) or public.is_admin();
  if p_target_user_id <> v_uid and v_target.role = 'owner' and not v_caller_is_owner then
    raise exception 'Only an organization owner can remove another owner.'
      using errcode = '42501';
  end if;

  if v_target.role = 'owner' and v_target.status = 'active' then
    select count(*)
    into v_other_owners
    from public.organization_members m
    where m.org_id = p_org_id
      and m.user_id <> p_target_user_id
      and m.role = 'owner'
      and m.status = 'active';

    if v_other_owners = 0 then
      raise exception 'Cannot remove the last active owner. Transfer ownership first.'
        using errcode = '22023';
    end if;
  end if;

  update public.organization_members
  set status = 'revoked'
  where id = v_target.id;

  update public.organization_invitations
  set status = 'revoked'
  where org_id = p_org_id
    and invited_user_id = p_target_user_id
    and status = 'pending';

  return true;
end;
$$;

-- 7h. list_my_organizations
create or replace function public.list_my_organizations()
returns table (
  id                  uuid,
  name                text,
  slug                text,
  org_type            text,
  description         text,
  logo_url            text,
  cover_url           text,
  website_url         text,
  contact_email       text,
  parent_org_id       uuid,
  parent_org_name     text,
  college_id          uuid,
  college_name        text,
  department_id       uuid,
  linked_club_id      uuid,
  linked_brand_id     uuid,
  verification_status text,
  verified_at         timestamptz,
  status              text,
  created_by          uuid,
  created_at          timestamptz,
  updated_at          timestamptz,
  my_role             text,
  my_status           text,
  member_count        bigint
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    o.id,
    o.name,
    o.slug,
    o.org_type,
    o.description,
    o.logo_url,
    o.cover_url,
    o.website_url,
    o.contact_email,
    o.parent_org_id,
    parent_o.name as parent_org_name,
    o.college_id,
    c.name as college_name,
    o.department_id,
    o.linked_club_id,
    o.linked_brand_id,
    o.verification_status,
    o.verified_at,
    o.status,
    o.created_by,
    o.created_at,
    o.updated_at,
    m.role as my_role,
    m.status as my_status,
    (
      select count(*)
      from public.organization_members mc
      where mc.org_id = o.id and mc.status = 'active'
    ) as member_count
  from public.organization_members m
  join public.organizations o on o.id = m.org_id
  left join public.organizations parent_o on parent_o.id = o.parent_org_id
  left join public.colleges c on c.id = o.college_id
  where m.user_id = auth.uid()
    and m.status = 'active'
    and o.status <> 'suspended'
  order by
    case m.role when 'owner' then 0 when 'admin' then 1 else 2 end,
    o.name asc;
$$;

-- 7i. list_org_members
create or replace function public.list_org_members(p_org_id uuid)
returns table (
  id         uuid,
  org_id     uuid,
  user_id    uuid,
  role       text,
  status     text,
  joined_at  timestamptz,
  created_at timestamptz,
  full_name  text,
  username   text,
  avatar_url text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'Sign in to view organization members.' using errcode = '42501';
  end if;

  if not (public.is_org_member(p_org_id) or public.is_admin()) then
    raise exception 'Only active organization members can view this roster.'
      using errcode = '42501';
  end if;

  return query
  select
    m.id,
    m.org_id,
    m.user_id,
    m.role,
    m.status,
    m.joined_at,
    m.created_at,
    p.display_name as full_name,
    p.username,
    p.avatar_url
  from public.organization_members m
  join public.profiles p on p.id = m.user_id
  where m.org_id = p_org_id
    and m.status <> 'revoked'
  order by
    case m.status when 'active' then 0 when 'invited' then 1 else 2 end,
    case m.role when 'owner' then 0 when 'admin' then 1 when 'editor' then 2 when 'recruiter' then 3 else 4 end,
    m.created_at asc;
end;
$$;

-- 7j. list_my_org_invites (caller's pending invitations inbox)
create or replace function public.list_my_org_invites()
returns table (
  id               uuid,
  org_id           uuid,
  org_name         text,
  org_slug         text,
  org_type         text,
  role             text,
  status           text,
  invited_by       uuid,
  inviter_name     text,
  inviter_username text,
  expires_at       timestamptz,
  created_at       timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    oi.id,
    oi.org_id,
    o.name as org_name,
    o.slug as org_slug,
    o.org_type,
    oi.role,
    oi.status,
    oi.invited_by,
    p.display_name as inviter_name,
    p.username as inviter_username,
    oi.expires_at,
    oi.created_at
  from public.organization_invitations oi
  join public.organizations o on o.id = oi.org_id
  join public.profiles p on p.id = oi.invited_by
  left join auth.users u on u.id = auth.uid()
  where oi.status = 'pending'
    and oi.expires_at > now()
    and o.status = 'active'
    and (
      oi.invited_user_id = auth.uid()
      or (
        oi.invited_user_id is null
        and oi.invited_email is not null
        and u.email_confirmed_at is not null
        and lower(u.email) = lower(oi.invited_email)
      )
    )
  order by oi.created_at desc;
$$;

-- 7k. list_org_invites (outgoing pending invites for owner/admin)
create or replace function public.list_org_invites(p_org_id uuid)
returns table (
  id               uuid,
  org_id           uuid,
  invited_user_id  uuid,
  invited_email    text,
  target_name      text,
  target_username  text,
  role             text,
  status           text,
  invited_by       uuid,
  expires_at       timestamptz,
  created_at       timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'Sign in to view organization invitations.' using errcode = '42501';
  end if;

  if not (public.is_org_admin(p_org_id) or public.is_admin()) then
    raise exception 'Only organization owners or admins can view outgoing invitations.'
      using errcode = '42501';
  end if;

  return query
  select
    oi.id,
    oi.org_id,
    oi.invited_user_id,
    oi.invited_email,
    p.display_name as target_name,
    p.username as target_username,
    oi.role,
    oi.status,
    oi.invited_by,
    oi.expires_at,
    oi.created_at
  from public.organization_invitations oi
  left join public.profiles p on p.id = oi.invited_user_id
  where oi.org_id = p_org_id
    and oi.status = 'pending'
    and oi.expires_at > now()
  order by oi.created_at desc;
end;
$$;

-- 7l. revoke_org_invite (org owner/admin cancels a pending invite)
create or replace function public.revoke_org_invite(p_invitation_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_inv public.organization_invitations%rowtype;
begin
  if v_uid is null then
    raise exception 'Sign in to revoke invitations.' using errcode = '42501';
  end if;

  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  select *
  into v_inv
  from public.organization_invitations oi
  where oi.id = p_invitation_id
  for update;

  if not found then
    raise exception 'Invitation not found.' using errcode = 'P0002';
  end if;

  if not (public.is_org_admin(v_inv.org_id) or public.is_admin()) then
    raise exception 'Only organization owners or admins can revoke invitations.'
      using errcode = '42501';
  end if;

  update public.organization_invitations
  set status = 'revoked'
  where id = p_invitation_id
    and status = 'pending';

  if v_inv.invited_user_id is not null then
    update public.organization_members
    set status = 'revoked'
    where org_id = v_inv.org_id
      and user_id = v_inv.invited_user_id
      and status = 'invited';
  end if;

  return true;
end;
$$;

-- Explicit RPC execution grants
revoke all on function public.create_organization(text, text, text, text, text, text, uuid, uuid, uuid, uuid) from public, anon;
revoke all on function public.update_organization(uuid, text, text, text, text, text, text, boolean, boolean) from public, anon;
revoke all on function public.create_child_organization(uuid, text, text, text, text, text, text, uuid, uuid) from public, anon;
revoke all on function public.invite_org_member(uuid, text, uuid, text, text) from public, anon;
revoke all on function public.respond_org_invite(uuid, boolean) from public, anon;
revoke all on function public.set_org_member_role(uuid, uuid, text) from public, anon;
revoke all on function public.remove_org_member(uuid, uuid) from public, anon;
revoke all on function public.list_my_organizations() from public, anon;
revoke all on function public.list_org_members(uuid) from public, anon;
revoke all on function public.list_my_org_invites() from public, anon;
revoke all on function public.list_org_invites(uuid) from public, anon;
revoke all on function public.revoke_org_invite(uuid) from public, anon;

grant execute on function public.create_organization(text, text, text, text, text, text, uuid, uuid, uuid, uuid) to authenticated;
grant execute on function public.update_organization(uuid, text, text, text, text, text, text, boolean, boolean) to authenticated;
grant execute on function public.create_child_organization(uuid, text, text, text, text, text, text, uuid, uuid) to authenticated;
grant execute on function public.invite_org_member(uuid, text, uuid, text, text) to authenticated;
grant execute on function public.respond_org_invite(uuid, boolean) to authenticated;
grant execute on function public.set_org_member_role(uuid, uuid, text) to authenticated;
grant execute on function public.remove_org_member(uuid, uuid) to authenticated;
grant execute on function public.list_my_organizations() to authenticated;
grant execute on function public.list_org_members(uuid) to authenticated;
grant execute on function public.list_my_org_invites() to authenticated;
grant execute on function public.list_org_invites(uuid) to authenticated;
grant execute on function public.revoke_org_invite(uuid) to authenticated;

commit;
