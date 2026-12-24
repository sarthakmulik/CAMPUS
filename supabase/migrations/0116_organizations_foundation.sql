-- 0116: Organization Foundation (Pass 1)
--
-- Introduces public.organizations as an additive multi-tenant workspace layer
-- alongside existing CAMPUS profiles, colleges, clubs, and ad_brands.
--
-- Security & design rules:
--   1. Shared identity: auth.users / public.profiles remain the single identity
--      model (no duplicate auth system).
--   2. Safe coexistence: optional nullable linked_club_id and linked_brand_id
--      allow future or incremental linkage without migrating existing rows.
--   3. Verification lock: organizations start 'unverified'. Only platform
--      administrators (public.is_admin()) may alter verification_status,
--      verified_at, or verified_by.
--   4. Two-level hierarchy lock: parent_org_id may only reference a top-level
--      'institution' organization (parent_org_id is null), preventing cycles
--      and unbounded nesting.
--   5. RPC-only writes: zero permissive INSERT/UPDATE/DELETE policies on
--      public.organizations; all member writes flow through SECURITY DEFINER
--      RPCs introduced in 0117.

begin;

create table if not exists public.organizations (
  id                  uuid primary key default gen_random_uuid(),
  name                text not null,
  slug                text not null,
  org_type            text not null
    check (org_type in (
      'institution',
      'club',
      'committee',
      'placement_cell',
      'company',
      'startup',
      'organizer',
      'recruiter',
      'brand'
    )),
  description         text not null default '',
  logo_url            text,
  cover_url           text,
  website_url         text,
  contact_email       text,
  parent_org_id       uuid references public.organizations(id) on delete restrict,
  college_id          uuid references public.colleges(id) on delete set null,
  department_id       uuid references public.departments(id) on delete set null,
  linked_club_id      uuid references public.clubs(id) on delete set null,
  linked_brand_id     uuid references public.ad_brands(id) on delete set null,
  verification_status text not null default 'unverified'
    check (verification_status in ('unverified', 'pending', 'verified', 'rejected', 'suspended')),
  verified_at         timestamptz,
  verified_by         uuid references public.profiles(id) on delete set null,
  status              text not null default 'active'
    check (status in ('active', 'archived', 'suspended')),
  created_by          uuid not null references public.profiles(id) on delete restrict,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint organizations_name_len_check
    check (char_length(btrim(name)) between 2 and 120),
  constraint organizations_slug_format_check
    check (slug ~ '^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$'),
  constraint organizations_description_len_check
    check (char_length(description) <= 2000),
  constraint organizations_website_check
    check (website_url is null or website_url ~* '^https?://[^\s]+$'),
  constraint organizations_contact_email_check
    check (contact_email is null or contact_email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  constraint organizations_logo_url_check
    check (logo_url is null or logo_url ~* '^https?://[^\s]+$'),
  constraint organizations_cover_url_check
    check (cover_url is null or cover_url ~* '^https?://[^\s]+$'),
  constraint organizations_no_self_parent_check
    check (parent_org_id is null or parent_org_id <> id)
);

-- Indexes
create unique index if not exists organizations_slug_uniq
  on public.organizations (lower(slug));

create index if not exists organizations_parent_idx
  on public.organizations (parent_org_id)
  where parent_org_id is not null;

create index if not exists organizations_college_idx
  on public.organizations (college_id)
  where college_id is not null;

create index if not exists organizations_type_status_idx
  on public.organizations (org_type, verification_status, status);

create index if not exists organizations_created_by_idx
  on public.organizations (created_by);

create unique index if not exists organizations_linked_club_uniq
  on public.organizations (linked_club_id)
  where linked_club_id is not null;

create unique index if not exists organizations_linked_brand_uniq
  on public.organizations (linked_brand_id)
  where linked_brand_id is not null;

-- Integrity, verification-lock, and hierarchy trigger
create or replace function public.enforce_organization_integrity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_parent record;
  v_dept_college_id uuid;
  v_uid uuid := auth.uid();
  v_jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
  v_is_admin boolean := (v_uid is null and v_jwt_role in ('', 'service_role')) or public.is_admin();
begin
  new.name := btrim(coalesce(new.name, ''));
  new.slug := lower(btrim(coalesce(new.slug, '')));

  if tg_op = 'INSERT' then
    if not v_is_admin and (
      new.verification_status <> 'unverified'
      or new.verified_at is not null
      or new.verified_by is not null
      or new.status <> 'active'
    ) then
      raise exception 'Organizations must start unverified and active.'
        using errcode = '42501';
    end if;
  elsif tg_op = 'UPDATE' then
    if not v_is_admin and (
      new.verification_status is distinct from old.verification_status
      or new.verified_at is distinct from old.verified_at
      or new.verified_by is distinct from old.verified_by
    ) then
      raise exception 'Only administrators may modify organization verification fields.'
        using errcode = '42501';
    end if;
  end if;

  if new.parent_org_id is not null then
    if new.parent_org_id = new.id then
      raise exception 'An organization cannot be its own parent.'
        using errcode = '22023';
    end if;

    if new.org_type not in ('club', 'committee', 'placement_cell') then
      raise exception 'Only clubs, committees, and placement cells may have a parent organization.'
        using errcode = '22023';
    end if;

    select o.id, o.org_type, o.parent_org_id, o.college_id, o.status
    into v_parent
    from public.organizations o
    where o.id = new.parent_org_id
    for share;

    if not found then
      raise exception 'Parent organization not found.'
        using errcode = '22023';
    end if;

    if v_parent.org_type <> 'institution' then
      raise exception 'Parent organization must be an institution.'
        using errcode = '22023';
    end if;

    if v_parent.parent_org_id is not null then
      raise exception 'Parent organization cannot itself be a child organization.'
        using errcode = '22023';
    end if;

    if (tg_op = 'INSERT' or new.parent_org_id is distinct from old.parent_org_id)
       and v_parent.status <> 'active' then
      raise exception 'Parent organization is not active.'
        using errcode = '22023';
    end if;

    if v_parent.college_id is not null then
      if new.college_id is null then
        new.college_id := v_parent.college_id;
      elsif new.college_id <> v_parent.college_id then
        raise exception 'Child organization college must match its parent institution.'
          using errcode = '22023';
      end if;
    end if;
  end if;

  if tg_op = 'UPDATE' then
    if exists (select 1 from public.organizations ch where ch.parent_org_id = new.id) then
      if new.parent_org_id is not null or new.org_type <> 'institution' then
        raise exception 'Organizations with child workspaces must remain top-level institutions.'
          using errcode = '22023';
      end if;
    end if;
  end if;

  if new.department_id is not null then
    select d.college_id
    into v_dept_college_id
    from public.departments d
    where d.id = new.department_id;

    if not found then
      raise exception 'Department not found.'
        using errcode = '22023';
    end if;

    if new.college_id is not null and v_dept_college_id <> new.college_id then
      raise exception 'Department does not belong to the organization college.'
        using errcode = '22023';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists organizations_integrity on public.organizations;
create trigger organizations_integrity
  before insert or update on public.organizations
  for each row execute function public.enforce_organization_integrity();

drop trigger if exists organizations_touch on public.organizations;
create trigger organizations_touch
  before update on public.organizations
  for each row execute function public.touch_updated_at();

drop trigger if exists tr_block_suspended_writes on public.organizations;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.organizations
  for each row execute function public.assert_caller_not_suspended();

-- Row Level Security: read-only baseline; all writes execute through RPCs (0117)
alter table public.organizations enable row level security;

revoke all on public.organizations from public;
revoke insert, update, delete on public.organizations from anon, authenticated;
grant select on public.organizations to anon, authenticated;

drop policy if exists "organizations_select_policy" on public.organizations;
create policy "organizations_select_policy"
  on public.organizations
  for select
  to anon, authenticated
  using (
    public.is_admin()
    or created_by = auth.uid()
    or (status = 'active' and verification_status = 'verified')
  );

commit;
