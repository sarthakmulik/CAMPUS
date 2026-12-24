-- 0118: Organization Verification, Private Document Bucket, Audit History & Admin Review (Pass 2)
--
-- Builds additively on 0116_organizations_foundation.sql & 0117_organization_memberships.sql:
--   1. Dedicated private storage bucket `org-verification-docs` + strict path/role RLS.
--   2. public.organization_verification_requests + public.organization_verification_history
--      (append-only review & submission timeline, synced with staff_audit_log).
--   3. Staff scope gate `public.can_review_org_verification()` enforcing active
--      staff_accounts membership, admin role, and org verification scope.
--   4. Refined `public.enforce_organization_integrity()` allowing trusted member
--      submit/withdraw RPC transitions via transaction-local GUC without exposing
--      verification approval fields to direct writes or non-staff RPCs.
--   5. Complete RPC-only verification & review API preventing self-approval,
--      cross-organization document access, and unauthorized status mutations.

begin;

-- ---------------------------------------------------------------------------
-- 1. Staff verification authorization gate
-- ---------------------------------------------------------------------------
create or replace function public.can_review_org_verification()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select auth.uid() is not null
    and public.is_admin()
    and (
      public.has_op('org.verify')
      or public.has_op('colleges.manage')
      or public.has_op('moderation.act')
    );
$$;

revoke all on function public.can_review_org_verification() from public, anon;
grant execute on function public.can_review_org_verification() to authenticated;

-- ---------------------------------------------------------------------------
-- 2. Private storage bucket for organization verification documents
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'org-verification-docs',
  'org-verification-docs',
  false,
  10485760, -- 10 MB per supporting document
  array['application/pdf', 'image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Storage RLS policies for org-verification-docs are attached right after
-- public.organization_verification_requests is created below.

-- ---------------------------------------------------------------------------
-- 3. Verification requests & append-only review history tables
-- ---------------------------------------------------------------------------
create table if not exists public.organization_verification_requests (
  id                    uuid primary key default gen_random_uuid(),
  organization_id       uuid not null references public.organizations(id) on delete cascade,
  submitted_by          uuid not null references public.profiles(id) on delete restrict,
  legal_name            text not null,
  organization_type     text not null
    check (organization_type in (
      'institution', 'club', 'committee', 'placement_cell',
      'company', 'startup', 'organizer', 'recruiter', 'brand'
    )),
  official_website      text,
  official_email        text,
  contact_person_name   text not null default '',
  contact_person_role   text not null default '',
  contact_email         text not null default '',
  contact_phone         text,
  registration_number   text,
  description           text not null default '',
  document_references   jsonb not null default '[]'::jsonb,
  status                text not null default 'draft'
    check (status in (
      'draft',
      'pending',
      'under_review',
      'additional_information_required',
      'approved',
      'rejected',
      'withdrawn'
    )),
  reviewed_by           uuid references public.profiles(id) on delete set null,
  reviewed_at           timestamptz,
  review_notes          text,
  rejection_reason      text,
  submitted_at          timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  constraint org_verif_legal_name_len_check
    check (char_length(btrim(legal_name)) between 2 and 160),
  constraint org_verif_website_check
    check (official_website is null or official_website ~* '^https?://[^\s]+$'),
  constraint org_verif_official_email_check
    check (official_email is null or official_email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  constraint org_verif_contact_email_check
    check (contact_email = '' or contact_email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  constraint org_verif_contact_phone_check
    check (contact_phone is null or char_length(btrim(contact_phone)) between 7 and 24),
  constraint org_verif_reg_no_len_check
    check (registration_number is null or char_length(btrim(registration_number)) <= 100),
  constraint org_verif_description_len_check
    check (char_length(description) <= 3000),
  constraint org_verif_docs_array_check
    check (jsonb_typeof(document_references) = 'array')
);

create unique index if not exists org_verif_active_request_uniq
  on public.organization_verification_requests (organization_id)
  where status in ('draft', 'pending', 'under_review', 'additional_information_required');

create index if not exists org_verif_requests_status_idx
  on public.organization_verification_requests (status, created_at desc);

create index if not exists org_verif_requests_org_idx
  on public.organization_verification_requests (organization_id, created_at desc);

create table if not exists public.organization_verification_history (
  id                      uuid primary key default gen_random_uuid(),
  organization_id         uuid not null references public.organizations(id) on delete cascade,
  request_id              uuid references public.organization_verification_requests(id) on delete cascade,
  actor_id                uuid references public.profiles(id) on delete set null,
  actor_kind              text not null check (actor_kind in ('org_member', 'staff', 'system')),
  action                  text not null
    check (action in (
      'draft_saved',
      'submitted',
      'resubmitted',
      'withdrawn',
      'marked_under_review',
      'info_requested',
      'approved',
      'rejected',
      'org_suspended'
    )),
  previous_request_status text,
  new_request_status      text,
  previous_org_status     text,
  new_org_status          text,
  notes                   text,
  created_at              timestamptz not null default now()
);

create index if not exists org_verif_history_org_idx
  on public.organization_verification_history (organization_id, created_at desc);

create index if not exists org_verif_history_req_idx
  on public.organization_verification_history (request_id, created_at desc);

-- Append-only guard for review & submission history
create or replace function public.prevent_org_verification_history_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' and not exists (
    select 1 from public.organizations o where o.id = old.organization_id
  ) then
    return old;
  end if;

  raise exception 'Organization verification history is append-only and immutable.'
    using errcode = '42501';
end;
$$;

drop trigger if exists org_verif_history_immutable on public.organization_verification_history;
create trigger org_verif_history_immutable
  before update or delete on public.organization_verification_history
  for each row execute function public.prevent_org_verification_history_mutation();

drop trigger if exists opp_app_verif_history_dummy_anchor on public.organization_verification_history;
-- ^ keep existing triggers below untouched; attach storage policies right after table creation:
drop policy if exists "org_verif_docs_insert_admin" on storage.objects;
create policy "org_verif_docs_insert_admin"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'org-verification-docs'
    and (storage.foldername(storage.objects.name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and (storage.foldername(storage.objects.name))[2] = auth.uid()::text
    and array_length(storage.foldername(storage.objects.name), 1) = 2
    and public.account_can_write(auth.uid())
    and public.is_org_admin((storage.foldername(storage.objects.name))[1]::uuid)
    and exists (
      select 1
      from public.organizations o
      where o.id = (storage.foldername(storage.objects.name))[1]::uuid
        and o.status = 'active'
        and o.verification_status <> 'suspended'
    )
  );

drop policy if exists "org_verif_docs_select_authorized" on storage.objects;
create policy "org_verif_docs_select_authorized"
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'org-verification-docs'
    and (storage.foldername(storage.objects.name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and (
      public.can_review_org_verification()
      or public.is_org_admin((storage.foldername(storage.objects.name))[1]::uuid)
    )
  );

drop policy if exists "org_verif_docs_delete_draft_only" on storage.objects;
create policy "org_verif_docs_delete_draft_only"
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'org-verification-docs'
    and (storage.foldername(storage.objects.name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and public.account_can_write(auth.uid())
    and public.is_org_admin((storage.foldername(storage.objects.name))[1]::uuid)
    and not exists (
      select 1
      from public.organization_verification_requests r
      where r.organization_id = (storage.foldername(storage.objects.name))[1]::uuid
        and r.status in ('pending', 'under_review', 'additional_information_required', 'approved')
        and exists (
          select 1
          from jsonb_array_elements(r.document_references) doc
          where doc->>'path' = storage.objects.name
        )
    )
  );

drop trigger if exists org_verif_requests_touch on public.organization_verification_requests;
create trigger org_verif_requests_touch
  before update on public.organization_verification_requests
  for each row execute function public.touch_updated_at();

drop trigger if exists tr_block_suspended_writes on public.organization_verification_requests;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.organization_verification_requests
  for each row execute function public.assert_caller_not_suspended();

-- ---------------------------------------------------------------------------
-- 4. RLS for verification requests & history (RPC-only writes)
-- ---------------------------------------------------------------------------
alter table public.organization_verification_requests enable row level security;
alter table public.organization_verification_history enable row level security;

revoke all on public.organization_verification_requests from public;
revoke insert, update, delete on public.organization_verification_requests from anon, authenticated;
grant select on public.organization_verification_requests to authenticated;

drop policy if exists "org_verif_requests_select_policy" on public.organization_verification_requests;
create policy "org_verif_requests_select_policy"
  on public.organization_verification_requests
  for select
  to authenticated
  using (
    public.can_review_org_verification()
    or public.is_org_admin(organization_id)
  );

revoke all on public.organization_verification_history from public;
revoke insert, update, delete on public.organization_verification_history from anon, authenticated;
grant select on public.organization_verification_history to authenticated;

drop policy if exists "org_verif_history_select_policy" on public.organization_verification_history;
create policy "org_verif_history_select_policy"
  on public.organization_verification_history
  for select
  to authenticated
  using (
    public.can_review_org_verification()
    or public.is_org_admin(organization_id)
  );

-- ---------------------------------------------------------------------------
-- 5. Extend enforce_organization_integrity() cleanly for Pass 2 GUC transitions
-- ---------------------------------------------------------------------------
-- Preserves all 0116 hierarchy/department/verification-lock rules while
-- allowing trusted member verification RPCs (submit / withdraw) to update
-- verification_status between unverified/rejected and pending without exposing
-- approval fields (`verified`, `suspended`, `verified_at`, `verified_by`).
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
  v_trusted_verif text := coalesce(current_setting('app.trusted_org_verification', true), '');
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
    if new.verification_status is distinct from old.verification_status
       or new.verified_at is distinct from old.verified_at
       or new.verified_by is distinct from old.verified_by then
      if v_is_admin then
        null; -- platform admins / staff review RPCs
      elsif v_trusted_verif = 'member_submit'
            and old.verification_status in ('unverified', 'rejected', 'pending')
            and new.verification_status = 'pending'
            and new.verified_at is null
            and new.verified_by is null then
        null; -- member submission RPC only
      elsif v_trusted_verif = 'member_withdraw'
            and old.verification_status = 'pending'
            and new.verification_status in ('unverified', 'rejected')
            and new.verified_at is null
            and new.verified_by is null then
        null; -- member withdraw RPC only
      else
        raise exception 'Only administrators may modify organization verification fields.'
          using errcode = '42501';
      end if;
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

-- ---------------------------------------------------------------------------
-- 6. Internal document-reference & audit helpers (SECURITY DEFINER, private)
-- ---------------------------------------------------------------------------
create or replace function public.validate_org_doc_references(
  p_org_id uuid,
  p_docs jsonb
)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_elem jsonb;
  v_out jsonb := '[]'::jsonb;
  v_path text;
  v_name text;
  v_mime text;
  v_size bigint;
  v_prefix text := p_org_id::text || '/';
begin
  if p_docs is null then
    return '[]'::jsonb;
  end if;

  if jsonb_typeof(p_docs) <> 'array' then
    raise exception 'Document references must be a JSON array.' using errcode = '22023';
  end if;

  if jsonb_array_length(p_docs) > 8 then
    raise exception 'Attach up to 8 supporting verification documents.' using errcode = '22023';
  end if;

  for v_elem in select * from jsonb_array_elements(p_docs) loop
    if jsonb_typeof(v_elem) <> 'object' then
      raise exception 'Invalid verification document entry.' using errcode = '22023';
    end if;

    v_path := btrim(coalesce(v_elem->>'path', ''));
    v_name := btrim(coalesce(v_elem->>'name', ''));
    v_mime := lower(btrim(coalesce(v_elem->>'mime_type', '')));
    v_size := coalesce(nullif(v_elem->>'size_bytes', '')::bigint, 0);

    if not starts_with(v_path, v_prefix)
       or position('..' in v_path) > 0
       or v_path ~ '[[:space:]?#]'
       or char_length(v_path) > 300 then
      raise exception 'Verification document path is outside this organization workspace.'
        using errcode = '42501';
    end if;

    if char_length(v_name) not between 1 and 180 then
      raise exception 'Verification document filename must be between 1 and 180 characters.'
        using errcode = '22023';
    end if;

    if v_mime not in ('application/pdf', 'image/jpeg', 'image/png', 'image/webp') then
      raise exception 'Verification documents must be PDF, JPEG, PNG, or WebP.'
        using errcode = '22023';
    end if;

    if v_size <= 0 or v_size > 10485760 then
      raise exception 'Each verification document must be between 1 byte and 10 MB.'
        using errcode = '22023';
    end if;

    v_out := v_out || jsonb_build_array(
      jsonb_build_object(
        'path', v_path,
        'name', v_name,
        'mime_type', v_mime,
        'size_bytes', v_size,
        'doc_type', coalesce(nullif(btrim(v_elem->>'doc_type'), ''), 'supporting_document'),
        'uploaded_at', coalesce(nullif(btrim(v_elem->>'uploaded_at'), ''), now()::text)
      )
    );
  end loop;

  return v_out;
end;
$$;

revoke all on function public.validate_org_doc_references(uuid, jsonb) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 7. Organization-side Verification RPCs
-- ---------------------------------------------------------------------------

-- 7a. update_org_verification_draft
create or replace function public.update_org_verification_draft(
  p_organization_id     uuid,
  p_legal_name          text,
  p_organization_type   text default null,
  p_official_website    text default null,
  p_official_email      text default null,
  p_contact_person_name text default '',
  p_contact_person_role text default '',
  p_contact_email       text default '',
  p_contact_phone       text default null,
  p_registration_number text default null,
  p_description         text default '',
  p_document_references jsonb default '[]'::jsonb
)
returns public.organization_verification_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_org public.organizations%rowtype;
  v_req public.organization_verification_requests%rowtype;
  v_legal_name text := btrim(coalesce(p_legal_name, ''));
  v_org_type text;
  v_website text := nullif(btrim(coalesce(p_official_website, '')), '');
  v_official_email text := nullif(lower(btrim(coalesce(p_official_email, ''))), '');
  v_contact_name text := btrim(coalesce(p_contact_person_name, ''));
  v_contact_role text := btrim(coalesce(p_contact_person_role, ''));
  v_contact_email text := lower(btrim(coalesce(p_contact_email, '')));
  v_phone text := nullif(btrim(coalesce(p_contact_phone, '')), '');
  v_reg text := nullif(btrim(coalesce(p_registration_number, '')), '');
  v_desc text := btrim(coalesce(p_description, ''));
  v_docs jsonb;
begin
  if v_uid is null then
    raise exception 'Sign in to save a verification draft.' using errcode = '42501';
  end if;

  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  select *
  into v_org
  from public.organizations o
  where o.id = p_organization_id
  for update;

  if not found then
    raise exception 'Organization not found.' using errcode = 'P0002';
  end if;

  if not public.is_org_admin(p_organization_id) then
    raise exception 'Only organization owners or admins can edit verification details.'
      using errcode = '42501';
  end if;

  if v_org.status <> 'active' then
    raise exception 'Inactive or archived organizations cannot save verification drafts.'
      using errcode = '22023';
  end if;

  if v_org.verification_status in ('verified', 'suspended') then
    raise exception 'This organization cannot start a verification draft in its current state.'
      using errcode = '22023';
  end if;

  if char_length(v_legal_name) not between 2 and 160 then
    raise exception 'Legal organization name must be 2–160 characters.' using errcode = '22023';
  end if;

  v_org_type := lower(coalesce(nullif(btrim(p_organization_type), ''), v_org.org_type));
  if v_org_type not in (
    'institution', 'club', 'committee', 'placement_cell',
    'company', 'startup', 'organizer', 'recruiter', 'brand'
  ) then
    raise exception 'Unsupported organization type.' using errcode = '22023';
  end if;

  if v_website is not null and v_website !~* '^https?://[^\s]+$' then
    raise exception 'Official website must start with http:// or https://.' using errcode = '22023';
  end if;

  if v_official_email is not null and v_official_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Enter a valid official email address.' using errcode = '22023';
  end if;

  if v_contact_email <> '' and v_contact_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Enter a valid contact email address.' using errcode = '22023';
  end if;

  if v_phone is not null and char_length(v_phone) not between 7 and 24 then
    raise exception 'Contact phone must be 7–24 characters.' using errcode = '22023';
  end if;

  if v_reg is not null and char_length(v_reg) > 100 then
    raise exception 'Registration number must be 100 characters or fewer.' using errcode = '22023';
  end if;

  if char_length(v_desc) > 3000 then
    raise exception 'Verification summary must be 3000 characters or fewer.' using errcode = '22023';
  end if;

  v_docs := public.validate_org_doc_references(p_organization_id, p_document_references);

  select *
  into v_req
  from public.organization_verification_requests r
  where r.organization_id = p_organization_id
    and r.status in ('draft', 'pending', 'under_review', 'additional_information_required')
  for update;

  if found then
    if v_req.status in ('pending', 'under_review') then
      raise exception 'A submitted verification request is already under review. Withdraw or wait for reviewer feedback first.'
        using errcode = '22023';
    end if;

    update public.organization_verification_requests
    set submitted_by = v_uid,
        legal_name = v_legal_name,
        organization_type = v_org_type,
        official_website = v_website,
        official_email = v_official_email,
        contact_person_name = v_contact_name,
        contact_person_role = v_contact_role,
        contact_email = v_contact_email,
        contact_phone = v_phone,
        registration_number = v_reg,
        description = v_desc,
        document_references = v_docs
    where id = v_req.id
    returning * into v_req;
  else
    insert into public.organization_verification_requests (
      organization_id, submitted_by, legal_name, organization_type,
      official_website, official_email, contact_person_name, contact_person_role,
      contact_email, contact_phone, registration_number, description,
      document_references, status
    )
    values (
      p_organization_id, v_uid, v_legal_name, v_org_type,
      v_website, v_official_email, v_contact_name, v_contact_role,
      v_contact_email, v_phone, v_reg, v_desc,
      v_docs, 'draft'
    )
    returning * into v_req;
  end if;

  insert into public.organization_verification_history (
    organization_id, request_id, actor_id, actor_kind, action,
    previous_request_status, new_request_status, previous_org_status, new_org_status, notes
  )
  values (
    p_organization_id, v_req.id, v_uid, 'org_member', 'draft_saved',
    v_req.status, v_req.status, v_org.verification_status, v_org.verification_status, null
  );

  return v_req;
end;
$$;

-- 7b. submit_org_verification
create or replace function public.submit_org_verification(
  p_organization_id     uuid,
  p_legal_name          text,
  p_organization_type   text default null,
  p_official_website    text default null,
  p_official_email      text default null,
  p_contact_person_name text default '',
  p_contact_person_role text default '',
  p_contact_email       text default '',
  p_contact_phone       text default null,
  p_registration_number text default null,
  p_description         text default '',
  p_document_references jsonb default '[]'::jsonb
)
returns public.organization_verification_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_org public.organizations%rowtype;
  v_req public.organization_verification_requests%rowtype;
  v_prev_req_status text := null;
  v_prev_org_status text;
  v_legal_name text := btrim(coalesce(p_legal_name, ''));
  v_org_type text;
  v_website text := nullif(btrim(coalesce(p_official_website, '')), '');
  v_official_email text := nullif(lower(btrim(coalesce(p_official_email, ''))), '');
  v_contact_name text := btrim(coalesce(p_contact_person_name, ''));
  v_contact_role text := btrim(coalesce(p_contact_person_role, ''));
  v_contact_email text := lower(btrim(coalesce(p_contact_email, '')));
  v_phone text := nullif(btrim(coalesce(p_contact_phone, '')), '');
  v_reg text := nullif(btrim(coalesce(p_registration_number, '')), '');
  v_desc text := btrim(coalesce(p_description, ''));
  v_docs jsonb;
  v_is_resubmit boolean := false;
begin
  if v_uid is null then
    raise exception 'Sign in to submit an organization verification request.' using errcode = '42501';
  end if;

  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  select *
  into v_org
  from public.organizations o
  where o.id = p_organization_id
  for update;

  if not found then
    raise exception 'Organization not found.' using errcode = 'P0002';
  end if;

  if not public.is_org_admin(p_organization_id) then
    raise exception 'Only organization owners or admins can submit verification requests.'
      using errcode = '42501';
  end if;

  if v_org.status <> 'active' then
    raise exception 'Inactive or archived organizations cannot request verification.'
      using errcode = '22023';
  end if;

  if v_org.verification_status = 'verified' then
    raise exception 'This organization is already verified.' using errcode = '22023';
  end if;

  if v_org.verification_status = 'suspended' then
    raise exception 'Verification for suspended organizations must be handled by CAMPUS staff.'
      using errcode = '42501';
  end if;

  if char_length(v_legal_name) not between 2 and 160 then
    raise exception 'Legal organization name must be 2–160 characters.' using errcode = '22023';
  end if;

  v_org_type := lower(coalesce(nullif(btrim(p_organization_type), ''), v_org.org_type));
  if v_org_type not in (
    'institution', 'club', 'committee', 'placement_cell',
    'company', 'startup', 'organizer', 'recruiter', 'brand'
  ) then
    raise exception 'Unsupported organization type.' using errcode = '22023';
  end if;

  if v_website is not null and v_website !~* '^https?://[^\s]+$' then
    raise exception 'Official website must start with http:// or https://.' using errcode = '22023';
  end if;

  if v_official_email is not null and v_official_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Enter a valid official email address.' using errcode = '22023';
  end if;

  if char_length(v_contact_name) not between 2 and 120 then
    raise exception 'Enter the primary contact person''s full name.' using errcode = '22023';
  end if;

  if char_length(v_contact_role) not between 2 and 80 then
    raise exception 'Enter the contact person''s role or title.' using errcode = '22023';
  end if;

  if v_contact_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Enter a valid contact email address.' using errcode = '22023';
  end if;

  if v_phone is not null and char_length(v_phone) not between 7 and 24 then
    raise exception 'Contact phone must be 7–24 characters.' using errcode = '22023';
  end if;

  if v_reg is not null and char_length(v_reg) > 100 then
    raise exception 'Registration number must be 100 characters or fewer.' using errcode = '22023';
  end if;

  if char_length(v_desc) not between 10 and 3000 then
    raise exception 'Provide an organization summary (10–3000 characters).' using errcode = '22023';
  end if;

  v_docs := public.validate_org_doc_references(p_organization_id, p_document_references);
  if jsonb_array_length(v_docs) < 1 then
    raise exception 'Upload at least one supporting verification document before submitting.'
      using errcode = '22023';
  end if;

  v_prev_org_status := v_org.verification_status;
  v_is_resubmit := (v_prev_org_status = 'rejected')
    or exists (
      select 1 from public.organization_verification_requests r_old
      where r_old.organization_id = p_organization_id
        and r_old.status in ('rejected', 'additional_information_required')
    );

  select *
  into v_req
  from public.organization_verification_requests r
  where r.organization_id = p_organization_id
    and r.status in ('draft', 'pending', 'under_review', 'additional_information_required')
  for update;

  if found then
    if v_req.status in ('pending', 'under_review') then
      raise exception 'A verification request is already pending review for this organization.'
        using errcode = '23505';
    end if;

    v_prev_req_status := v_req.status;
    update public.organization_verification_requests
    set submitted_by = v_uid,
        legal_name = v_legal_name,
        organization_type = v_org_type,
        official_website = v_website,
        official_email = v_official_email,
        contact_person_name = v_contact_name,
        contact_person_role = v_contact_role,
        contact_email = v_contact_email,
        contact_phone = v_phone,
        registration_number = v_reg,
        description = v_desc,
        document_references = v_docs,
        status = 'pending',
        rejection_reason = null,
        submitted_at = now()
    where id = v_req.id
    returning * into v_req;
  else
    insert into public.organization_verification_requests (
      organization_id, submitted_by, legal_name, organization_type,
      official_website, official_email, contact_person_name, contact_person_role,
      contact_email, contact_phone, registration_number, description,
      document_references, status, submitted_at
    )
    values (
      p_organization_id, v_uid, v_legal_name, v_org_type,
      v_website, v_official_email, v_contact_name, v_contact_role,
      v_contact_email, v_phone, v_reg, v_desc,
      v_docs, 'pending', now()
    )
    returning * into v_req;
  end if;

  perform set_config('app.trusted_org_verification', 'member_submit', true);
  update public.organizations
  set verification_status = 'pending',
      verified_at = null,
      verified_by = null
  where id = p_organization_id;

  insert into public.organization_verification_history (
    organization_id, request_id, actor_id, actor_kind, action,
    previous_request_status, new_request_status, previous_org_status, new_org_status, notes
  )
  values (
    p_organization_id,
    v_req.id,
    v_uid,
    'org_member',
    case when v_is_resubmit then 'resubmitted' else 'submitted' end,
    v_prev_req_status,
    'pending',
    v_prev_org_status,
    'pending',
    null
  );

  return v_req;
end;
$$;

-- 7c. withdraw_org_verification
create or replace function public.withdraw_org_verification(p_organization_id uuid)
returns public.organization_verification_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_org public.organizations%rowtype;
  v_req public.organization_verification_requests%rowtype;
  v_prev_req_status text;
  v_prev_org_status text;
  v_restore_org_status text;
begin
  if v_uid is null then
    raise exception 'Sign in to withdraw a verification request.' using errcode = '42501';
  end if;

  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  select *
  into v_org
  from public.organizations o
  where o.id = p_organization_id
  for update;

  if not found then
    raise exception 'Organization not found.' using errcode = 'P0002';
  end if;

  if not public.is_org_admin(p_organization_id) then
    raise exception 'Only organization owners or admins can withdraw verification requests.'
      using errcode = '42501';
  end if;

  select *
  into v_req
  from public.organization_verification_requests r
  where r.organization_id = p_organization_id
    and r.status in ('draft', 'pending', 'additional_information_required')
  for update;

  if not found then
    raise exception 'No withdrawable verification request was found.' using errcode = 'P0002';
  end if;

  v_prev_req_status := v_req.status;
  v_prev_org_status := v_org.verification_status;

  update public.organization_verification_requests
  set status = 'withdrawn'
  where id = v_req.id
  returning * into v_req;

  if v_org.verification_status = 'pending' then
    if exists (
      select 1 from public.organization_verification_requests r_rej
      where r_rej.organization_id = p_organization_id
        and r_rej.status = 'rejected'
    ) then
      v_restore_org_status := 'rejected';
    else
      v_restore_org_status := 'unverified';
    end if;

    perform set_config('app.trusted_org_verification', 'member_withdraw', true);
    update public.organizations
    set verification_status = v_restore_org_status,
        verified_at = null,
        verified_by = null
    where id = p_organization_id;
  else
    v_restore_org_status := v_org.verification_status;
  end if;

  insert into public.organization_verification_history (
    organization_id, request_id, actor_id, actor_kind, action,
    previous_request_status, new_request_status, previous_org_status, new_org_status, notes
  )
  values (
    p_organization_id, v_req.id, v_uid, 'org_member', 'withdrawn',
    v_prev_req_status, 'withdrawn', v_prev_org_status, v_restore_org_status, null
  );

  return v_req;
end;
$$;

-- 7d. get_org_verification_status (org owner/admin or verification reviewer)
create or replace function public.get_org_verification_status(p_organization_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_org public.organizations%rowtype;
  v_latest jsonb;
  v_history jsonb;
begin
  if v_uid is null then
    raise exception 'Sign in to view verification status.' using errcode = '42501';
  end if;

  select *
  into v_org
  from public.organizations o
  where o.id = p_organization_id;

  if not found then
    raise exception 'Organization not found.' using errcode = 'P0002';
  end if;

  if not (public.is_org_admin(p_organization_id) or public.can_review_org_verification()) then
    raise exception 'Only organization owners, admins, or CAMPUS reviewers can inspect verification records.'
      using errcode = '42501';
  end if;

  select to_jsonb(r_sub)
  into v_latest
  from (
    select
      r.id,
      r.organization_id,
      r.submitted_by,
      sp.display_name as submitted_by_name,
      sp.username as submitted_by_username,
      r.legal_name,
      r.organization_type,
      r.official_website,
      r.official_email,
      r.contact_person_name,
      r.contact_person_role,
      r.contact_email,
      r.contact_phone,
      r.registration_number,
      r.description,
      r.document_references,
      r.status,
      r.reviewed_by,
      rp.display_name as reviewed_by_name,
      rp.username as reviewed_by_username,
      r.reviewed_at,
      r.review_notes,
      r.rejection_reason,
      r.submitted_at,
      r.created_at,
      r.updated_at
    from public.organization_verification_requests r
    left join public.profiles sp on sp.id = r.submitted_by
    left join public.profiles rp on rp.id = r.reviewed_by
    where r.organization_id = p_organization_id
    order by
      case when r.status in ('pending', 'under_review', 'additional_information_required', 'draft') then 0 else 1 end,
      r.created_at desc
    limit 1
  ) r_sub;

  select coalesce(jsonb_agg(to_jsonb(h_sub)), '[]'::jsonb)
  into v_history
  from (
    select
      h.id,
      h.organization_id,
      h.request_id,
      h.actor_id,
      ap.display_name as actor_name,
      ap.username as actor_username,
      h.actor_kind,
      h.action,
      h.previous_request_status,
      h.new_request_status,
      h.previous_org_status,
      h.new_org_status,
      h.notes,
      h.created_at
    from public.organization_verification_history h
    left join public.profiles ap on ap.id = h.actor_id
    where h.organization_id = p_organization_id
    order by h.created_at desc
    limit 40
  ) h_sub;

  return jsonb_build_object(
    'organization_id', v_org.id,
    'verification_status', v_org.verification_status,
    'verified_at', v_org.verified_at,
    'lifecycle_status', v_org.status,
    'latest_request', v_latest,
    'history', v_history
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 8. Staff Verification Console RPCs (can_review_org_verification + anti-self-review)
-- ---------------------------------------------------------------------------

-- 8a. list_org_verification_requests
create or replace function public.list_org_verification_requests(
  p_status text default 'all',
  p_search text default null,
  p_limit  integer default 50
)
returns table (
  request_id           uuid,
  organization_id      uuid,
  org_name             text,
  org_slug             text,
  org_type             text,
  org_status           text,
  org_verification_status text,
  college_name         text,
  legal_name           text,
  request_status       text,
  submitted_by         uuid,
  submitter_name       text,
  submitter_username   text,
  reviewed_by          uuid,
  reviewer_name        text,
  reviewer_username    text,
  submitted_at         timestamptz,
  reviewed_at          timestamptz,
  rejection_reason     text,
  review_notes         text,
  doc_count            integer,
  created_at           timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_filter text := lower(btrim(coalesce(p_status, 'all')));
  v_search text := nullif(lower(btrim(coalesce(p_search, ''))), '');
  v_lim integer := least(greatest(coalesce(p_limit, 50), 1), 100);
begin
  if auth.uid() is null or not public.can_review_org_verification() then
    raise exception 'Organization verification review permissions required.'
      using errcode = '42501';
  end if;

  if v_filter = 'suspended' then
    return query
    select
      lr.id as request_id,
      o.id as organization_id,
      o.name as org_name,
      o.slug as org_slug,
      o.org_type,
      o.status as org_status,
      o.verification_status as org_verification_status,
      c.name as college_name,
      coalesce(lr.legal_name, o.name) as legal_name,
      coalesce(lr.status, 'approved') as request_status,
      lr.submitted_by,
      sp.display_name as submitter_name,
      sp.username as submitter_username,
      coalesce(lr.reviewed_by, o.verified_by) as reviewed_by,
      rp.display_name as reviewer_name,
      rp.username as reviewer_username,
      lr.submitted_at,
      lr.reviewed_at,
      lr.rejection_reason,
      lr.review_notes,
      coalesce(jsonb_array_length(lr.document_references), 0) as doc_count,
      coalesce(lr.created_at, o.updated_at) as created_at
    from public.organizations o
    left join lateral (
      select r.*
      from public.organization_verification_requests r
      where r.organization_id = o.id
      order by r.created_at desc
      limit 1
    ) lr on true
    left join public.colleges c on c.id = o.college_id
    left join public.profiles sp on sp.id = lr.submitted_by
    left join public.profiles rp on rp.id = lr.reviewed_by
    where o.verification_status = 'suspended'
      and (
        v_search is null
        or lower(o.name) like '%' || v_search || '%'
        or lower(o.slug) like '%' || v_search || '%'
        or lower(coalesce(lr.legal_name, '')) like '%' || v_search || '%'
      )
    order by o.updated_at desc
    limit v_lim;
    return;
  end if;

  return query
  select
    r.id as request_id,
    o.id as organization_id,
    o.name as org_name,
    o.slug as org_slug,
    o.org_type,
    o.status as org_status,
    o.verification_status as org_verification_status,
    c.name as college_name,
    r.legal_name,
    r.status as request_status,
    r.submitted_by,
    sp.display_name as submitter_name,
    sp.username as submitter_username,
    r.reviewed_by,
    rp.display_name as reviewer_name,
    rp.username as reviewer_username,
    r.submitted_at,
    r.reviewed_at,
    r.rejection_reason,
    r.review_notes,
    jsonb_array_length(r.document_references) as doc_count,
    r.created_at
  from public.organization_verification_requests r
  join public.organizations o on o.id = r.organization_id
  left join public.colleges c on c.id = o.college_id
  left join public.profiles sp on sp.id = r.submitted_by
  left join public.profiles rp on rp.id = r.reviewed_by
  where r.status <> 'draft'
    and (v_filter = 'all' or r.status = v_filter)
    and (
      v_search is null
      or lower(o.name) like '%' || v_search || '%'
      or lower(o.slug) like '%' || v_search || '%'
      or lower(r.legal_name) like '%' || v_search || '%'
    )
  order by
    case r.status
      when 'pending' then 0
      when 'under_review' then 1
      when 'additional_information_required' then 2
      else 3
    end,
    coalesce(r.submitted_at, r.created_at) desc
  limit v_lim;
end;
$$;

-- 8b. get_org_verification_review_details
create or replace function public.get_org_verification_review_details(p_request_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_req record;
  v_history jsonb;
begin
  if auth.uid() is null or not public.can_review_org_verification() then
    raise exception 'Organization verification review permissions required.'
      using errcode = '42501';
  end if;

  select
    r.*,
    o.name as org_name,
    o.slug as org_slug,
    o.org_type as workspace_org_type,
    o.status as org_status,
    o.verification_status as org_verification_status,
    o.verified_at as org_verified_at,
    o.verified_by as org_verified_by,
    o.website_url as org_website_url,
    o.contact_email as org_contact_email,
    o.created_by as org_created_by,
    o.created_at as org_created_at,
    c.name as college_name,
    po.name as parent_org_name,
    sp.display_name as submitter_name,
    sp.username as submitter_username,
    rp.display_name as reviewer_name,
    rp.username as reviewer_username
  into v_req
  from public.organization_verification_requests r
  join public.organizations o on o.id = r.organization_id
  left join public.colleges c on c.id = o.college_id
  left join public.organizations po on po.id = o.parent_org_id
  left join public.profiles sp on sp.id = r.submitted_by
  left join public.profiles rp on rp.id = r.reviewed_by
  where r.id = p_request_id;

  if not found then
    raise exception 'Verification request not found.' using errcode = 'P0002';
  end if;

  select coalesce(jsonb_agg(to_jsonb(h_sub)), '[]'::jsonb)
  into v_history
  from (
    select
      h.id,
      h.organization_id,
      h.request_id,
      h.actor_id,
      ap.display_name as actor_name,
      ap.username as actor_username,
      h.actor_kind,
      h.action,
      h.previous_request_status,
      h.new_request_status,
      h.previous_org_status,
      h.new_org_status,
      h.notes,
      h.created_at
    from public.organization_verification_history h
    left join public.profiles ap on ap.id = h.actor_id
    where h.organization_id = v_req.organization_id
    order by h.created_at desc
    limit 60
  ) h_sub;

  return jsonb_build_object(
    'request', to_jsonb(v_req),
    'history', v_history
  );
end;
$$;

-- 8c. mark_org_verification_under_review
create or replace function public.mark_org_verification_under_review(
  p_request_id uuid,
  p_notes      text default null
)
returns public.organization_verification_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_req public.organization_verification_requests%rowtype;
  v_org public.organizations%rowtype;
  v_prev_req_status text;
  v_notes text := nullif(btrim(coalesce(p_notes, '')), '');
begin
  if v_uid is null or not public.can_review_org_verification() then
    raise exception 'Organization verification review permissions required.'
      using errcode = '42501';
  end if;

  select * into v_req
  from public.organization_verification_requests r
  where r.id = p_request_id
  for update;

  if not found then
    raise exception 'Verification request not found.' using errcode = 'P0002';
  end if;

  select * into v_org
  from public.organizations o
  where o.id = v_req.organization_id
  for update;

  if v_req.submitted_by = v_uid
     or v_org.created_by = v_uid
     or public.is_org_member(v_org.id) then
    raise exception 'Staff members cannot review or approve their own organization.'
      using errcode = '42501';
  end if;

  if v_req.status not in ('pending', 'additional_information_required') then
    raise exception 'Only pending requests can be marked under review.' using errcode = '22023';
  end if;

  v_prev_req_status := v_req.status;

  update public.organization_verification_requests
  set status = 'under_review',
      reviewed_by = v_uid,
      reviewed_at = now(),
      review_notes = coalesce(v_notes, review_notes)
  where id = p_request_id
  returning * into v_req;

  insert into public.organization_verification_history (
    organization_id, request_id, actor_id, actor_kind, action,
    previous_request_status, new_request_status, previous_org_status, new_org_status, notes
  )
  values (
    v_org.id, v_req.id, v_uid, 'staff', 'marked_under_review',
    v_prev_req_status, 'under_review', v_org.verification_status, v_org.verification_status, v_notes
  );

  perform public.log_staff_action(
    'org.verify.under_review',
    'organization',
    v_org.id,
    jsonb_build_object('request_id', v_req.id, 'notes', v_notes)
  );

  return v_req;
end;
$$;

-- 8d. request_org_verification_information
create or replace function public.request_org_verification_information(
  p_request_id uuid,
  p_notes      text
)
returns public.organization_verification_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_req public.organization_verification_requests%rowtype;
  v_org public.organizations%rowtype;
  v_prev_req_status text;
  v_notes text := btrim(coalesce(p_notes, ''));
begin
  if v_uid is null or not public.can_review_org_verification() then
    raise exception 'Organization verification review permissions required.'
      using errcode = '42501';
  end if;

  if char_length(v_notes) < 5 then
    raise exception 'Specify what additional information is needed (at least 5 characters).'
      using errcode = '22023';
  end if;

  select * into v_req
  from public.organization_verification_requests r
  where r.id = p_request_id
  for update;

  if not found then
    raise exception 'Verification request not found.' using errcode = 'P0002';
  end if;

  select * into v_org
  from public.organizations o
  where o.id = v_req.organization_id
  for update;

  if v_req.submitted_by = v_uid
     or v_org.created_by = v_uid
     or public.is_org_member(v_org.id) then
    raise exception 'Staff members cannot review their own organization.'
      using errcode = '42501';
  end if;

  if v_req.status not in ('pending', 'under_review') then
    raise exception 'Additional information can only be requested on pending or under-review submissions.'
      using errcode = '22023';
  end if;

  v_prev_req_status := v_req.status;

  update public.organization_verification_requests
  set status = 'additional_information_required',
      reviewed_by = v_uid,
      reviewed_at = now(),
      review_notes = v_notes
  where id = p_request_id
  returning * into v_req;

  insert into public.organization_verification_history (
    organization_id, request_id, actor_id, actor_kind, action,
    previous_request_status, new_request_status, previous_org_status, new_org_status, notes
  )
  values (
    v_org.id, v_req.id, v_uid, 'staff', 'info_requested',
    v_prev_req_status, 'additional_information_required',
    v_org.verification_status, v_org.verification_status, v_notes
  );

  perform public.log_staff_action(
    'org.verify.info_requested',
    'organization',
    v_org.id,
    jsonb_build_object('request_id', v_req.id, 'notes', v_notes)
  );

  return v_req;
end;
$$;

-- 8e. approve_org_verification
create or replace function public.approve_org_verification(
  p_request_id uuid,
  p_notes      text default null
)
returns public.organization_verification_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_req public.organization_verification_requests%rowtype;
  v_org public.organizations%rowtype;
  v_prev_req_status text;
  v_prev_org_status text;
  v_notes text := nullif(btrim(coalesce(p_notes, '')), '');
begin
  if v_uid is null or not public.can_review_org_verification() then
    raise exception 'Organization verification review permissions required.'
      using errcode = '42501';
  end if;

  select * into v_req
  from public.organization_verification_requests r
  where r.id = p_request_id
  for update;

  if not found then
    raise exception 'Verification request not found.' using errcode = 'P0002';
  end if;

  select * into v_org
  from public.organizations o
  where o.id = v_req.organization_id
  for update;

  if v_req.submitted_by = v_uid
     or v_org.created_by = v_uid
     or public.is_org_member(v_org.id) then
    raise exception 'Self-approval is not permitted: staff cannot approve their own organization.'
      using errcode = '42501';
  end if;

  if v_org.status <> 'active' then
    raise exception 'Cannot verify an inactive or archived organization.'
      using errcode = '22023';
  end if;

  if v_req.status not in ('pending', 'under_review', 'additional_information_required') then
    raise exception 'This request is not awaiting review.' using errcode = '22023';
  end if;

  v_prev_req_status := v_req.status;
  v_prev_org_status := v_org.verification_status;

  update public.organization_verification_requests
  set status = 'approved',
      reviewed_by = v_uid,
      reviewed_at = now(),
      review_notes = v_notes,
      rejection_reason = null
  where id = p_request_id
  returning * into v_req;

  -- Note: verification_status transitions to 'verified' while lifecycle status remains intact
  update public.organizations
  set verification_status = 'verified',
      verified_at = now(),
      verified_by = v_uid
  where id = v_org.id;

  insert into public.organization_verification_history (
    organization_id, request_id, actor_id, actor_kind, action,
    previous_request_status, new_request_status, previous_org_status, new_org_status, notes
  )
  values (
    v_org.id, v_req.id, v_uid, 'staff', 'approved',
    v_prev_req_status, 'approved', v_prev_org_status, 'verified', v_notes
  );

  perform public.log_staff_action(
    'org.verify.approved',
    'organization',
    v_org.id,
    jsonb_build_object('request_id', v_req.id, 'notes', v_notes)
  );

  return v_req;
end;
$$;

-- 8f. reject_org_verification
create or replace function public.reject_org_verification(
  p_request_id uuid,
  p_reason     text,
  p_notes      text default null
)
returns public.organization_verification_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_req public.organization_verification_requests%rowtype;
  v_org public.organizations%rowtype;
  v_prev_req_status text;
  v_prev_org_status text;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_notes text := nullif(btrim(coalesce(p_notes, '')), '');
begin
  if v_uid is null or not public.can_review_org_verification() then
    raise exception 'Organization verification review permissions required.'
      using errcode = '42501';
  end if;

  if char_length(v_reason) < 5 then
    raise exception 'A rejection reason of at least 5 characters is required.'
      using errcode = '22023';
  end if;

  select * into v_req
  from public.organization_verification_requests r
  where r.id = p_request_id
  for update;

  if not found then
    raise exception 'Verification request not found.' using errcode = 'P0002';
  end if;

  select * into v_org
  from public.organizations o
  where o.id = v_req.organization_id
  for update;

  if v_req.submitted_by = v_uid
     or v_org.created_by = v_uid
     or public.is_org_member(v_org.id) then
    raise exception 'Staff members cannot review their own organization.'
      using errcode = '42501';
  end if;

  if v_req.status not in ('pending', 'under_review', 'additional_information_required') then
    raise exception 'This request is not awaiting review.' using errcode = '22023';
  end if;

  v_prev_req_status := v_req.status;
  v_prev_org_status := v_org.verification_status;

  update public.organization_verification_requests
  set status = 'rejected',
      reviewed_by = v_uid,
      reviewed_at = now(),
      rejection_reason = v_reason,
      review_notes = coalesce(v_notes, review_notes)
  where id = p_request_id
  returning * into v_req;

  -- Lifecycle status remains unchanged; only verification_status becomes rejected
  update public.organizations
  set verification_status = 'rejected',
      verified_at = null,
      verified_by = null
  where id = v_org.id;

  insert into public.organization_verification_history (
    organization_id, request_id, actor_id, actor_kind, action,
    previous_request_status, new_request_status, previous_org_status, new_org_status, notes
  )
  values (
    v_org.id, v_req.id, v_uid, 'staff', 'rejected',
    v_prev_req_status, 'rejected', v_prev_org_status, 'rejected', v_reason
  );

  perform public.log_staff_action(
    'org.verify.rejected',
    'organization',
    v_org.id,
    jsonb_build_object('request_id', v_req.id, 'reason', v_reason, 'notes', v_notes)
  );

  return v_req;
end;
$$;

-- 8g. suspend_verified_organization
create or replace function public.suspend_verified_organization(
  p_organization_id uuid,
  p_reason          text
)
returns public.organizations
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_org public.organizations%rowtype;
  v_prev_org_status text;
  v_latest_req_id uuid;
  v_reason text := btrim(coalesce(p_reason, ''));
begin
  if v_uid is null or not public.can_review_org_verification() then
    raise exception 'Organization verification review permissions required.'
      using errcode = '42501';
  end if;

  if char_length(v_reason) < 5 then
    raise exception 'Provide a suspension reason of at least 5 characters.'
      using errcode = '22023';
  end if;

  select * into v_org
  from public.organizations o
  where o.id = p_organization_id
  for update;

  if not found then
    raise exception 'Organization not found.' using errcode = 'P0002';
  end if;

  if v_org.created_by = v_uid or public.is_org_member(v_org.id) then
    raise exception 'Staff members cannot suspend their own organization through self-review.'
      using errcode = '42501';
  end if;

  if v_org.verification_status = 'suspended' then
    raise exception 'This organization''s verified status is already suspended.'
      using errcode = '22023';
  end if;

  v_prev_org_status := v_org.verification_status;

  update public.organizations
  set verification_status = 'suspended',
      verified_at = null,
      verified_by = null
  where id = p_organization_id
  returning * into v_org;

  select r.id
  into v_latest_req_id
  from public.organization_verification_requests r
  where r.organization_id = p_organization_id
  order by r.created_at desc
  limit 1;

  insert into public.organization_verification_history (
    organization_id, request_id, actor_id, actor_kind, action,
    previous_request_status, new_request_status, previous_org_status, new_org_status, notes
  )
  values (
    v_org.id, v_latest_req_id, v_uid, 'staff', 'org_suspended',
    null, null, v_prev_org_status, 'suspended', v_reason
  );

  perform public.log_staff_action(
    'org.verify.suspended',
    'organization',
    v_org.id,
    jsonb_build_object('previous_status', v_prev_org_status, 'reason', v_reason)
  );

  return v_org;
end;
$$;

-- ---------------------------------------------------------------------------
-- 9. Explicit RPC execution permissions
-- ---------------------------------------------------------------------------
revoke all on function public.update_org_verification_draft(uuid, text, text, text, text, text, text, text, text, text, text, jsonb) from public, anon;
revoke all on function public.submit_org_verification(uuid, text, text, text, text, text, text, text, text, text, text, jsonb) from public, anon;
revoke all on function public.withdraw_org_verification(uuid) from public, anon;
revoke all on function public.get_org_verification_status(uuid) from public, anon;
revoke all on function public.list_org_verification_requests(text, text, integer) from public, anon;
revoke all on function public.get_org_verification_review_details(uuid) from public, anon;
revoke all on function public.mark_org_verification_under_review(uuid, text) from public, anon;
revoke all on function public.request_org_verification_information(uuid, text) from public, anon;
revoke all on function public.approve_org_verification(uuid, text) from public, anon;
revoke all on function public.reject_org_verification(uuid, text, text) from public, anon;
revoke all on function public.suspend_verified_organization(uuid, text) from public, anon;

grant execute on function public.update_org_verification_draft(uuid, text, text, text, text, text, text, text, text, text, text, jsonb) to authenticated;
grant execute on function public.submit_org_verification(uuid, text, text, text, text, text, text, text, text, text, text, jsonb) to authenticated;
grant execute on function public.withdraw_org_verification(uuid) to authenticated;
grant execute on function public.get_org_verification_status(uuid) to authenticated;
grant execute on function public.list_org_verification_requests(text, text, integer) to authenticated;
grant execute on function public.get_org_verification_review_details(uuid) to authenticated;
grant execute on function public.mark_org_verification_under_review(uuid, text) to authenticated;
grant execute on function public.request_org_verification_information(uuid, text) to authenticated;
grant execute on function public.approve_org_verification(uuid, text) to authenticated;
grant execute on function public.reject_org_verification(uuid, text, text) to authenticated;
grant execute on function public.suspend_verified_organization(uuid, text) to authenticated;

commit;
