-- 0120: CAMPUS Careers — Opportunities Evolution, Private Resumes, Student Applications & Org ATS (Pass 4)
--
-- Evolves public.opportunities safely (no duplicate opportunity table):
--   1. Widens organization roles to support 'reviewer' alongside 'owner', 'admin', 'recruiter'.
--   2. Adds can_manage_org_careers() and can_review_org_applications() DB guards.
--   3. Creates dedicated private resume bucket `career-resumes` + strict path/role RLS.
--   4. Evolves public.opportunities with verified organization relationships, work_mode,
--      compensation, skills, eligibility, apply_mode ('campus' | 'external'), audience,
--      and publication_status ('draft' | 'published' | 'paused' | 'closed' | 'archived').
--   5. Hardens legacy public.opportunities SELECT policy (`using (true)` -> scoped RLS).
--   6. Adds saved_opportunities, opportunity_applications, private opportunity_application_notes,
--      and immutable opportunity_application_history + complete RPC-only security boundary.

begin;

-- ---------------------------------------------------------------------------
-- 1. Organization role widening ('reviewer') & Career permission helpers
-- ---------------------------------------------------------------------------
alter table public.organization_members
  drop constraint if exists organization_members_role_check;
alter table public.organization_members
  add constraint organization_members_role_check
  check (role in ('owner', 'admin', 'event_manager', 'recruiter', 'reviewer', 'editor', 'viewer'));

alter table public.organization_invitations
  drop constraint if exists organization_invitations_role_check;
alter table public.organization_invitations
  add constraint organization_invitations_role_check
  check (role in ('admin', 'event_manager', 'recruiter', 'reviewer', 'editor', 'viewer'));

create or replace function public.is_org_member(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.has_org_role(
    p_org_id,
    array['owner', 'admin', 'event_manager', 'recruiter', 'reviewer', 'editor', 'viewer']::text[]
  );
$$;

revoke all on function public.is_org_member(uuid) from public, anon;
grant execute on function public.is_org_member(uuid) to authenticated;

create or replace function public.can_manage_org_careers(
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
        and m.role in ('owner', 'admin', 'recruiter')
        and o.status = 'active'
        and o.verification_status <> 'suspended'
        and p.account_status <> 'suspended'
    );
$$;

create or replace function public.can_review_org_applications(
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
        and m.role in ('owner', 'admin', 'recruiter', 'reviewer')
        and o.status = 'active'
        and o.verification_status <> 'suspended'
        and p.account_status <> 'suspended'
    );
$$;

revoke all on function public.can_manage_org_careers(uuid, uuid) from public, anon;
revoke all on function public.can_review_org_applications(uuid, uuid) from public, anon;
grant execute on function public.can_manage_org_careers(uuid, uuid) to authenticated;
grant execute on function public.can_review_org_applications(uuid, uuid) to authenticated;

-- Update invite_org_member & set_org_member_role cleanly for 'reviewer'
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
  if v_role not in ('admin', 'event_manager', 'recruiter', 'reviewer', 'editor', 'viewer') then
    raise exception 'Invited role must be admin, event_manager, recruiter, reviewer, editor, or viewer.'
      using errcode = '22023';
  end if;

  if v_target_uid is null and v_username is not null then
    select p.id into v_target_uid from public.profiles p where lower(p.username) = v_username;
    if not found then
      raise exception 'No member found with username @%.', v_username using errcode = 'P0002';
    end if;
  end if;

  if v_target_uid is not null then
    if not exists (
      select 1 from public.profiles p where p.id = v_target_uid and p.account_status <> 'suspended'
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
  where oi.org_id = p_org_id and oi.status = 'pending' and oi.expires_at <= now();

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
  if v_new_role not in ('owner', 'admin', 'event_manager', 'recruiter', 'reviewer', 'editor', 'viewer') then
    raise exception 'Unsupported organization role.' using errcode = '22023';
  end if;

  perform 1 from public.organizations o where o.id = p_org_id for update;
  if not found then
    raise exception 'Organization not found.' using errcode = 'P0002';
  end if;
  if not (public.is_org_admin(p_org_id) or public.is_admin()) then
    raise exception 'Only organization owners or admins can update member roles.' using errcode = '42501';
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

  update public.organization_members set role = v_new_role where id = v_target.id returning * into v_target;
  return v_target;
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. Private storage bucket `career-resumes`
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'career-resumes',
  'career-resumes',
  false,
  10485760, -- 10 MB per resume
  array[
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ]
)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Storage RLS policies for career-resumes are attached right after
-- public.opportunity_applications is created below.

-- ---------------------------------------------------------------------------
-- 3. Evolve public.opportunities (preserving existing rows & schema cleanly)
-- ---------------------------------------------------------------------------
alter table public.opportunities
  add column if not exists slug                  text,
  add column if not exists organization_id       uuid references public.organizations(id) on delete set null,
  add column if not exists summary               text,
  add column if not exists responsibilities      text not null default '',
  add column if not exists qualifications        text not null default '',
  add column if not exists skills                text[] not null default '{}',
  add column if not exists work_mode             text not null default 'onsite',
  add column if not exists location              text,
  add column if not exists experience_level      text not null default 'entry',
  add column if not exists compensation_text     text,
  add column if not exists compensation_min      integer,
  add column if not exists compensation_max      integer,
  add column if not exists openings_count        integer,
  add column if not exists eligibility_notes     text,
  add column if not exists apply_mode            text not null default 'external',
  add column if not exists audience              text not null default 'public',
  add column if not exists publication_status    text not null default 'published',
  add column if not exists published_at          timestamptz,
  add column if not exists published_by          uuid references public.profiles(id) on delete set null,
  add column if not exists featured              boolean not null default false,
  add column if not exists allow_resubmission    boolean not null default false,
  add column if not exists external_clicks_count integer not null default 0,
  add column if not exists updated_at            timestamptz not null default now();

-- Normalize existing opportunity_type strings before constraint widening
update public.opportunities
set opportunity_type = case lower(btrim(coalesce(opportunity_type, 'other')))
  when 'full_time' then 'full_time'
  when 'full-time' then 'full_time'
  when 'job' then 'full_time'
  when 'internship' then 'internship'
  when 'part_time' then 'part_time'
  when 'part-time' then 'part_time'
  when 'freelance' then 'freelance'
  when 'apprenticeship' then 'apprenticeship'
  when 'graduate_program' then 'graduate_program'
  when 'graduate' then 'graduate_program'
  else 'other'
end;

-- Backfill unique slugs for pre-existing opportunities
update public.opportunities
set slug = coalesce(
  nullif(btrim(regexp_replace(lower(coalesce(title, 'opportunity')), '[^a-z0-9]+', '-', 'g'), '-'), ''),
  'opportunity'
) || '-' || substr(md5(id::text), 1, 6)
where slug is null;

alter table public.opportunities alter column slug set not null;
alter table public.opportunities
  drop constraint if exists opportunities_slug_uniq;
alter table public.opportunities
  add constraint opportunities_slug_uniq unique (slug);

alter table public.opportunities
  drop constraint if exists opportunities_type_check;
alter table public.opportunities
  add constraint opportunities_type_check
  check (opportunity_type in (
    'full_time', 'internship', 'part_time', 'freelance',
    'apprenticeship', 'graduate_program', 'other'
  ));

alter table public.opportunities
  drop constraint if exists opportunities_work_mode_check;
alter table public.opportunities
  add constraint opportunities_work_mode_check
  check (work_mode in ('onsite', 'remote', 'hybrid'));

alter table public.opportunities
  drop constraint if exists opportunities_experience_check;
alter table public.opportunities
  add constraint opportunities_experience_check
  check (experience_level in ('student', 'entry', 'associate', 'mid', 'senior', 'any'));

alter table public.opportunities
  drop constraint if exists opportunities_apply_mode_check;
alter table public.opportunities
  add constraint opportunities_apply_mode_check
  check (apply_mode in ('campus', 'external'));

alter table public.opportunities
  drop constraint if exists opportunities_audience_check;
alter table public.opportunities
  add constraint opportunities_audience_check
  check (audience in ('public', 'college', 'group', 'campus'));

alter table public.opportunities
  drop constraint if exists opportunities_pub_status_check;
alter table public.opportunities
  add constraint opportunities_pub_status_check
  check (publication_status in ('draft', 'published', 'paused', 'closed', 'archived'));

alter table public.opportunities
  drop constraint if exists opportunities_openings_check;
alter table public.opportunities
  add constraint opportunities_openings_check
  check (openings_count is null or openings_count >= 1);

alter table public.opportunities
  drop constraint if exists opportunities_comp_range_check;
alter table public.opportunities
  add constraint opportunities_comp_range_check
  check (
    (compensation_min is null or compensation_min >= 0)
    and (compensation_max is null or compensation_max >= 0)
    and (compensation_min is null or compensation_max is null or compensation_max >= compensation_min)
  );

alter table public.opportunities
  drop constraint if exists opportunities_url_scheme_check;
alter table public.opportunities
  add constraint opportunities_url_scheme_check
  check (
    application_url is null
    or btrim(application_url) = ''
    or btrim(application_url) ~* '^https?://[^\s]+$'
  );

create index if not exists opportunities_org_idx
  on public.opportunities (organization_id, publication_status, created_at desc)
  where organization_id is not null;

create index if not exists opportunities_discovery_idx
  on public.opportunities (publication_status, audience, deadline, created_at desc);

create index if not exists opportunities_type_mode_idx
  on public.opportunities (opportunity_type, work_mode, experience_level);

-- Authoritative source & verified organization lock trigger
create or replace function public.enforce_opportunity_integrity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org record;
begin
  if new.organization_id is not null then
    select o.id, o.name, o.verification_status, o.status, o.college_id
    into v_org
    from public.organizations o
    where o.id = new.organization_id;

    if not found then
      raise exception 'Organization not found.' using errcode = '22023';
    end if;

    -- Keep organization display label synchronized from trusted record
    new.organization := v_org.name;

    if new.publication_status = 'published' then
      if v_org.status <> 'active' or v_org.verification_status <> 'verified' then
        raise exception 'Only verified, active organizations can publish opportunities.'
          using errcode = '42501';
      end if;
    end if;
  end if;

  if new.publication_status = 'published' and new.published_at is null then
    new.published_at := now();
  end if;

  if new.application_url is not null and btrim(new.application_url) <> '' then
    if btrim(new.application_url) !~* '^https?://[^\s]+$' then
      raise exception 'External application URL must start with http:// or https://.'
        using errcode = '22023';
    end if;
    new.application_url := btrim(new.application_url);
  else
    new.application_url := null;
  end if;

  return new;
end;
$$;

drop trigger if exists opportunities_integrity_trg on public.opportunities;
create trigger opportunities_integrity_trg
  before insert or update on public.opportunities
  for each row execute function public.enforce_opportunity_integrity();

drop trigger if exists opportunities_touch on public.opportunities;
create trigger opportunities_touch
  before update on public.opportunities
  for each row execute function public.touch_updated_at();

drop trigger if exists tr_block_suspended_writes on public.opportunities;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.opportunities
  for each row execute function public.assert_caller_not_suspended();

-- ---------------------------------------------------------------------------
-- 4. Applications, Private Notes, History & Bookmarks
-- ---------------------------------------------------------------------------
create table if not exists public.saved_opportunities (
  opportunity_id uuid not null references public.opportunities(id) on delete cascade,
  user_id        uuid not null references public.profiles(id) on delete cascade,
  created_at     timestamptz not null default now(),
  primary key (opportunity_id, user_id)
);

create index if not exists saved_opportunities_user_idx
  on public.saved_opportunities (user_id, created_at desc);

alter table public.saved_opportunities enable row level security;
drop policy if exists "saved opportunities owned by caller" on public.saved_opportunities;
create policy "saved opportunities owned by caller"
  on public.saved_opportunities
  for all
  to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

create table if not exists public.opportunity_applications (
  id                uuid primary key default gen_random_uuid(),
  opportunity_id    uuid not null references public.opportunities(id) on delete cascade,
  applicant_id      uuid not null references public.profiles(id) on delete cascade,
  status            text not null default 'submitted'
    check (status in (
      'submitted',
      'under_review',
      'shortlisted',
      'interview',
      'selected',
      'rejected',
      'withdrawn'
    )),
  cover_letter      text not null default '',
  resume_path       text,
  resume_filename   text,
  resume_mime_type  text,
  resume_size_bytes bigint,
  portfolio_url     text,
  github_url        text,
  linkedin_url      text,
  interview_at      timestamptz,
  interview_notes   text,
  status_reason     text,
  submitted_at      timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint opportunity_applications_uniq unique (opportunity_id, applicant_id),
  constraint opp_app_cover_len check (char_length(cover_letter) <= 4000),
  constraint opp_app_portfolio_url check (portfolio_url is null or portfolio_url ~* '^https?://[^\s]+$'),
  constraint opp_app_github_url check (github_url is null or github_url ~* '^https?://[^\s]+$'),
  constraint opp_app_linkedin_url check (linkedin_url is null or linkedin_url ~* '^https?://[^\s]+$')
);

create index if not exists opportunity_applications_opp_status_idx
  on public.opportunity_applications (opportunity_id, status, submitted_at desc);

create index if not exists opportunity_applications_applicant_idx
  on public.opportunity_applications (applicant_id, submitted_at desc);

drop trigger if exists opportunity_applications_touch on public.opportunity_applications;
create trigger opportunity_applications_touch
  before update on public.opportunity_applications
  for each row execute function public.touch_updated_at();

drop trigger if exists tr_block_suspended_writes on public.opportunity_applications;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.opportunity_applications
  for each row execute function public.assert_caller_not_suspended();

-- Private internal notes (NEVER visible to applicants)
create table if not exists public.opportunity_application_notes (
  id              uuid primary key default gen_random_uuid(),
  application_id  uuid not null references public.opportunity_applications(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  author_id       uuid not null references public.profiles(id) on delete restrict,
  note            text not null,
  created_at      timestamptz not null default now(),
  constraint opp_app_note_len_check check (char_length(btrim(note)) between 1 and 2000)
);

create index if not exists opportunity_application_notes_app_idx
  on public.opportunity_application_notes (application_id, created_at desc);

drop trigger if exists tr_block_suspended_writes on public.opportunity_application_notes;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.opportunity_application_notes
  for each row execute function public.assert_caller_not_suspended();

-- Append-only application history
create table if not exists public.opportunity_application_history (
  id              uuid primary key default gen_random_uuid(),
  application_id  uuid not null references public.opportunity_applications(id) on delete cascade,
  organization_id uuid references public.organizations(id) on delete cascade,
  actor_id        uuid references public.profiles(id) on delete set null,
  actor_kind      text not null check (actor_kind in ('applicant', 'reviewer', 'system')),
  action          text not null
    check (action in ('submitted', 'resubmitted', 'withdrawn', 'status_changed', 'interview_scheduled', 'note_added')),
  previous_status text,
  new_status      text,
  details         text,
  created_at      timestamptz not null default now()
);

create index if not exists opportunity_application_history_app_idx
  on public.opportunity_application_history (application_id, created_at desc);

create or replace function public.prevent_opp_app_history_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' and not exists (
    select 1 from public.opportunity_applications a where a.id = old.application_id
  ) then
    return old;
  end if;
  raise exception 'Application history is append-only.' using errcode = '42501';
end;
$$;

drop trigger if exists opp_app_history_immutable on public.opportunity_application_history;
create trigger opp_app_history_immutable
  before update or delete on public.opportunity_application_history
  for each row execute function public.prevent_opp_app_history_mutation();

-- Path format: <applicant_user_id>/<opportunity_id>/<filename>
drop policy if exists "career_resumes_insert_applicant" on storage.objects;
create policy "career_resumes_insert_applicant"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'career-resumes'
    and (storage.foldername(storage.objects.name))[1] = auth.uid()::text
    and (storage.foldername(storage.objects.name))[2] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and array_length(storage.foldername(storage.objects.name), 1) = 2
    and public.account_can_write(auth.uid())
  );

drop policy if exists "career_resumes_select_authorized" on storage.objects;
create policy "career_resumes_select_authorized"
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'career-resumes'
    and (
      (storage.foldername(storage.objects.name))[1] = auth.uid()::text
      or exists (
        select 1
        from public.opportunity_applications a
        join public.opportunities o on o.id = a.opportunity_id
        where a.resume_path = storage.objects.name
          and a.status <> 'withdrawn'
          and o.organization_id is not null
          and public.can_review_org_applications(o.organization_id, auth.uid())
      )
    )
  );

drop policy if exists "career_resumes_delete_unsubmitted_or_withdrawn" on storage.objects;
create policy "career_resumes_delete_unsubmitted_or_withdrawn"
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'career-resumes'
    and (storage.foldername(storage.objects.name))[1] = auth.uid()::text
    and public.account_can_write(auth.uid())
    and not exists (
      select 1
      from public.opportunity_applications a
      where a.resume_path = storage.objects.name
        and a.applicant_id = auth.uid()
        and a.status in ('submitted', 'under_review', 'shortlisted', 'interview', 'selected')
    )
  );

-- ---------------------------------------------------------------------------
-- 5. Hardened Visibility Helper & RLS Policies (RPC-only writes)
-- ---------------------------------------------------------------------------
create or replace function public.is_opportunity_visible_to(
  p_opp_id  uuid,
  p_user_id uuid default auth.uid()
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.opportunities o
    left join public.organizations org on org.id = o.organization_id
    left join public.profiles p on p.id = p_user_id
    where o.id = p_opp_id
      and (
        (o.organization_id is null and o.created_by = p_user_id)
        or (o.organization_id is not null and p_user_id is not null and public.is_org_member(o.organization_id))
        or exists (
          select 1 from public.opportunity_applications a
          where a.opportunity_id = o.id and a.applicant_id = p_user_id
        )
        or (
          o.publication_status in ('published', 'paused', 'closed')
          and (
            o.organization_id is null
            or (org.id is not null and org.status = 'active' and org.verification_status = 'verified')
          )
          and (
            o.audience = 'public'
            or (
              p_user_id is not null
              and (
                (o.audience = 'college' and o.college_id = p.college_id)
                or (o.audience = 'group' and o.college_id is not null
                    and public.shares_institution_group(o.college_id, p.college_id))
                or (o.audience = 'campus' and o.college_id is not null
                    and public.colleges_share_campus(o.college_id, p.college_id))
              )
            )
          )
        )
      )
  );
$$;

revoke all on function public.is_opportunity_visible_to(uuid, uuid) from public, anon, authenticated;

-- Lock down opportunities table
alter table public.opportunities enable row level security;
revoke all on public.opportunities from public;
revoke insert, update, delete on public.opportunities from anon, authenticated;
grant select on public.opportunities to anon, authenticated;

drop policy if exists "opportunities readable" on public.opportunities;
drop policy if exists "opportunities_select_policy" on public.opportunities;
create policy "opportunities_select_policy"
  on public.opportunities
  for select
  to anon, authenticated
  using (
    public.is_opportunity_visible_to(opportunities.id, auth.uid())
  );

-- Lock down applications, notes, and history (RPC-only mutations; strict read RLS)
alter table public.opportunity_applications enable row level security;
revoke all on public.opportunity_applications from public;
revoke insert, update, delete on public.opportunity_applications from anon, authenticated;
grant select on public.opportunity_applications to authenticated;

drop policy if exists "opp_applications_select_policy" on public.opportunity_applications;
create policy "opp_applications_select_policy"
  on public.opportunity_applications
  for select
  to authenticated
  using (
    applicant_id = auth.uid()
    or exists (
      select 1 from public.opportunities o
      where o.id = opportunity_applications.opportunity_id
        and o.organization_id is not null
        and public.can_review_org_applications(o.organization_id, auth.uid())
    )
  );

alter table public.opportunity_application_notes enable row level security;
revoke all on public.opportunity_application_notes from public;
revoke insert, update, delete on public.opportunity_application_notes from anon, authenticated;
grant select on public.opportunity_application_notes to authenticated;

drop policy if exists "opp_app_notes_select_reviewers" on public.opportunity_application_notes;
create policy "opp_app_notes_select_reviewers"
  on public.opportunity_application_notes
  for select
  to authenticated
  using (
    public.can_review_org_applications(organization_id, auth.uid())
  );

alter table public.opportunity_application_history enable row level security;
revoke all on public.opportunity_application_history from public;
revoke insert, update, delete on public.opportunity_application_history from anon, authenticated;
grant select on public.opportunity_application_history to authenticated;

drop policy if exists "opp_app_history_select_authorized" on public.opportunity_application_history;
create policy "opp_app_history_select_authorized"
  on public.opportunity_application_history
  for select
  to authenticated
  using (
    (
      organization_id is not null
      and public.can_review_org_applications(organization_id, auth.uid())
    )
    or (
      action <> 'note_added'
      and exists (
        select 1 from public.opportunity_applications a
        where a.id = opportunity_application_history.application_id
          and a.applicant_id = auth.uid()
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 6. Organization Hiring & Job Management RPCs
-- ---------------------------------------------------------------------------
create or replace function public.upsert_org_opportunity(
  p_organization_id    uuid,
  p_opportunity_id     uuid default null,
  p_title              text default '',
  p_summary            text default null,
  p_description        text default '',
  p_responsibilities   text default '',
  p_qualifications     text default '',
  p_skills             text[] default '{}',
  p_opportunity_type   text default 'internship',
  p_work_mode          text default 'onsite',
  p_location           text default null,
  p_experience_level   text default 'entry',
  p_compensation_text  text default null,
  p_compensation_min   integer default null,
  p_compensation_max   integer default null,
  p_openings_count     integer default null,
  p_eligibility_notes  text default null,
  p_apply_mode         text default 'campus',
  p_application_url    text default null,
  p_audience           text default 'public',
  p_college_id         uuid default null,
  p_deadline           timestamptz default null,
  p_allow_resubmission boolean default false,
  p_publish            boolean default false
)
returns public.opportunities
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_org public.organizations%rowtype;
  v_row public.opportunities%rowtype;
  v_title text := btrim(coalesce(p_title, ''));
  v_summary text := nullif(btrim(coalesce(p_summary, '')), '');
  v_desc text := btrim(coalesce(p_description, ''));
  v_resp text := btrim(coalesce(p_responsibilities, ''));
  v_qual text := btrim(coalesce(p_qualifications, ''));
  v_type text := lower(btrim(coalesce(p_opportunity_type, 'internship')));
  v_mode text := lower(btrim(coalesce(p_work_mode, 'onsite')));
  v_exp text := lower(btrim(coalesce(p_experience_level, 'entry')));
  v_apply_mode text := lower(btrim(coalesce(p_apply_mode, 'campus')));
  v_app_url text := nullif(btrim(coalesce(p_application_url, '')), '');
  v_audience text := lower(btrim(coalesce(p_audience, 'public')));
  v_college uuid := p_college_id;
  v_skills text[];
  v_base text;
  v_slug text;
  v_pub_status text;
begin
  if v_uid is null then
    raise exception 'Sign in to manage organization opportunities.' using errcode = '42501';
  end if;
  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  if not public.can_manage_org_careers(p_organization_id, v_uid) then
    raise exception 'Only organization owners, admins, or recruiters can manage opportunities.'
      using errcode = '42501';
  end if;

  select * into v_org from public.organizations where id = p_organization_id for share;
  if v_org.id is null or v_org.status <> 'active' then
    raise exception 'Organization workspace is not active.' using errcode = '22023';
  end if;
  if v_org.verification_status = 'suspended' then
    raise exception 'Suspended organizations cannot create or edit job postings.' using errcode = '42501';
  end if;
  if p_publish and v_org.verification_status <> 'verified' then
    raise exception 'Only verified organizations can publish live opportunities. Save a draft until verification is approved.'
      using errcode = '42501';
  end if;

  if char_length(v_title) not between 3 and 140 then
    raise exception 'Role title must be 3–140 characters.' using errcode = '22023';
  end if;
  if v_summary is not null and char_length(v_summary) > 300 then
    raise exception 'Summary must be 300 characters or fewer.' using errcode = '22023';
  end if;
  if char_length(v_desc) < 10 or char_length(v_desc) > 6000 then
    raise exception 'Provide a role description (10–6000 characters).' using errcode = '22023';
  end if;

  if v_type not in ('full_time', 'internship', 'part_time', 'freelance', 'apprenticeship', 'graduate_program', 'other') then
    raise exception 'Unsupported opportunity type.' using errcode = '22023';
  end if;
  if v_mode not in ('onsite', 'remote', 'hybrid') then
    raise exception 'Work mode must be onsite, remote, or hybrid.' using errcode = '22023';
  end if;
  if v_exp not in ('student', 'entry', 'associate', 'mid', 'senior', 'any') then
    raise exception 'Unsupported experience level.' using errcode = '22023';
  end if;
  if v_apply_mode not in ('campus', 'external') then
    raise exception 'Apply mode must be campus or external.' using errcode = '22023';
  end if;
  if v_apply_mode = 'external' then
    if v_app_url is null or v_app_url !~* '^https?://[^\s]+$' then
      raise exception 'External application mode requires a valid http:// or https:// URL.'
        using errcode = '22023';
    end if;
  elsif v_app_url is not null and v_app_url !~* '^https?://[^\s]+$' then
    raise exception 'Application URL must start with http:// or https://.' using errcode = '22023';
  end if;

  if v_audience not in ('public', 'college', 'group', 'campus') then
    raise exception 'Audience must be public, college, group, or campus.' using errcode = '22023';
  end if;
  if v_audience in ('college', 'group', 'campus') then
    if v_org.college_id is not null then
      v_college := coalesce(v_college, v_org.college_id);
      if v_college <> v_org.college_id then
        raise exception 'Scoped organization opportunities must match the linked institution college.'
          using errcode = '22023';
      end if;
    elsif v_college is null then
      raise exception 'Select a college for college/group/campus-scoped opportunities.'
        using errcode = '22023';
    end if;
  end if;

  select coalesce(array_agg(distinct btrim(s)), '{}')
  into v_skills
  from unnest(coalesce(p_skills, '{}')) s
  where btrim(s) <> '';

  if coalesce(array_length(v_skills, 1), 0) > 15 then
    raise exception 'List up to 15 skills per opportunity.' using errcode = '22023';
  end if;

  if p_openings_count is not null and p_openings_count < 1 then
    raise exception 'Openings count must be at least 1.' using errcode = '22023';
  end if;
  if p_compensation_min is not null and p_compensation_max is not null and p_compensation_max < p_compensation_min then
    raise exception 'Maximum compensation must be greater than or equal to minimum compensation.'
      using errcode = '22023';
  end if;

  v_pub_status := case when p_publish then 'published' else 'draft' end;

  if p_opportunity_id is null then
    v_base := coalesce(
      nullif(btrim(regexp_replace(lower(v_title), '[^a-z0-9]+', '-', 'g'), '-'), ''),
      'opportunity'
    );
    v_base := left(v_base, 54);
    loop
      v_slug := v_base || '-' || substr(md5(v_base || pg_catalog.clock_timestamp()::text || random()::text), 1, 6);
      exit when not exists (select 1 from public.opportunities o where o.slug = v_slug);
    end loop;

    insert into public.opportunities (
      slug, college_id, created_by, organization_id, title, organization,
      summary, description, responsibilities, qualifications, skills,
      opportunity_type, work_mode, location, experience_level,
      compensation_text, compensation_min, compensation_max, openings_count,
      eligibility_notes, apply_mode, application_url, audience, deadline,
      allow_resubmission, publication_status, published_at, published_by
    )
    values (
      v_slug, v_college, v_uid, p_organization_id, v_title, v_org.name,
      v_summary, v_desc, v_resp, v_qual, v_skills,
      v_type, v_mode, nullif(btrim(coalesce(p_location, '')), ''), v_exp,
      nullif(btrim(coalesce(p_compensation_text, '')), ''), p_compensation_min, p_compensation_max, p_openings_count,
      nullif(btrim(coalesce(p_eligibility_notes, '')), ''), v_apply_mode, v_app_url, v_audience, p_deadline,
      coalesce(p_allow_resubmission, false), v_pub_status,
      case when p_publish then now() else null end,
      case when p_publish then v_uid else null end
    )
    returning * into v_row;
  else
    select * into v_row
    from public.opportunities
    where id = p_opportunity_id and organization_id = p_organization_id
    for update;

    if not found then
      raise exception 'Opportunity not found in this organization workspace.' using errcode = 'P0002';
    end if;

    v_pub_status := case
      when p_publish then 'published'
      when v_row.publication_status in ('published', 'paused', 'closed') then v_row.publication_status
      else 'draft'
    end;

    update public.opportunities
    set college_id = v_college,
        title = v_title,
        summary = v_summary,
        description = v_desc,
        responsibilities = v_resp,
        qualifications = v_qual,
        skills = v_skills,
        opportunity_type = v_type,
        work_mode = v_mode,
        location = nullif(btrim(coalesce(p_location, '')), ''),
        experience_level = v_exp,
        compensation_text = nullif(btrim(coalesce(p_compensation_text, '')), ''),
        compensation_min = p_compensation_min,
        compensation_max = p_compensation_max,
        openings_count = p_openings_count,
        eligibility_notes = nullif(btrim(coalesce(p_eligibility_notes, '')), ''),
        apply_mode = v_apply_mode,
        application_url = v_app_url,
        audience = v_audience,
        deadline = p_deadline,
        allow_resubmission = coalesce(p_allow_resubmission, false),
        publication_status = v_pub_status,
        published_at = case when v_pub_status = 'published' then coalesce(published_at, now()) else published_at end,
        published_by = case when v_pub_status = 'published' then coalesce(published_by, v_uid) else published_by end
    where id = p_opportunity_id
    returning * into v_row;
  end if;

  return v_row;
end;
$$;

create or replace function public.set_opportunity_status(
  p_opportunity_id uuid,
  p_next_status    text
)
returns public.opportunities
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_next text := lower(btrim(coalesce(p_next_status, '')));
  v_row public.opportunities%rowtype;
  v_org public.organizations%rowtype;
begin
  if v_uid is null then
    raise exception 'Sign in to update opportunity status.' using errcode = '42501';
  end if;
  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;
  if v_next not in ('draft', 'published', 'paused', 'closed', 'archived') then
    raise exception 'Invalid opportunity status.' using errcode = '22023';
  end if;

  select * into v_row from public.opportunities where id = p_opportunity_id for update;
  if not found or v_row.organization_id is null then
    raise exception 'Organization opportunity not found.' using errcode = 'P0002';
  end if;

  if not public.can_manage_org_careers(v_row.organization_id, v_uid) then
    raise exception 'Only organization owners, admins, or recruiters can change job status.'
      using errcode = '42501';
  end if;

  select * into v_org from public.organizations where id = v_row.organization_id;
  if v_next = 'published' and (v_org.status <> 'active' or v_org.verification_status <> 'verified') then
    raise exception 'Only verified, active organizations can publish or reopen opportunities.'
      using errcode = '42501';
  end if;

  update public.opportunities
  set publication_status = v_next,
      published_at = case when v_next = 'published' then coalesce(published_at, now()) else published_at end,
      published_by = case when v_next = 'published' then coalesce(published_by, v_uid) else published_by end
  where id = p_opportunity_id
  returning * into v_row;

  return v_row;
end;
$$;

-- ---------------------------------------------------------------------------
-- 7. Student Discovery, Saved, Detail & External Click RPCs
-- ---------------------------------------------------------------------------
create or replace function public.list_opportunities(
  p_query      text default null,
  p_type       text default null,
  p_work_mode  text default null,
  p_experience text default null,
  p_scope      text default 'all',
  p_sort       text default 'newest',
  p_saved_only boolean default false,
  p_limit      integer default 24,
  p_offset     integer default 0
)
returns table (
  id                              uuid,
  slug                            text,
  title                           text,
  summary                         text,
  opportunity_type                text,
  work_mode                       text,
  location                        text,
  experience_level                text,
  compensation_text               text,
  compensation_min                integer,
  compensation_max                integer,
  openings_count                  integer,
  skills                          text[],
  apply_mode                      text,
  application_url                 text,
  audience                        text,
  publication_status              text,
  deadline                        timestamptz,
  featured                        boolean,
  allow_resubmission              boolean,
  created_at                      timestamptz,
  published_at                    timestamptz,
  college_id                      uuid,
  college_name                    text,
  college_short_name              text,
  organization_id                 uuid,
  organization_name               text,
  organization_slug               text,
  organization_logo_url           text,
  organization_verification_status text,
  organization_type               text,
  saved                           boolean,
  my_application_status           text,
  applications_count              integer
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
    select '%' || replace(replace(replace(t, '\', '\\'), '%', '\%'), '_', '\_') || '%' as term,
           lower(t) as raw_q
    from (select nullif(btrim(coalesce(p_query, '')), '') as t) x
  ),
  base as (
    select
      o.*,
      m.me_id,
      m.my_college,
      org.name as org_name,
      org.slug as org_slug,
      org.logo_url as org_logo_url,
      org.verification_status as org_verif_status,
      org.org_type as org_type,
      cg.name as cg_name,
      cg.short_name as cg_short_name,
      exists (select 1 from public.saved_opportunities sv where sv.opportunity_id = o.id and sv.user_id = m.me_id) as is_saved,
      (select a.status from public.opportunity_applications a where a.opportunity_id = o.id and a.applicant_id = m.me_id limit 1) as my_app_status
    from public.opportunities o
    cross join me m
    left join public.organizations org on org.id = o.organization_id
    left join public.colleges cg on cg.id = o.college_id
    where o.publication_status in ('published', 'paused')
      and (
        o.organization_id is null
        or (org.id is not null and org.status = 'active' and org.verification_status = 'verified')
      )
      and (
        o.audience = 'public'
        or (
          m.me_id is not null
          and (
            (o.audience = 'college' and o.college_id = m.my_college)
            or (o.audience = 'group' and o.college_id is not null
                and public.shares_institution_group(o.college_id, m.my_college))
            or (o.audience = 'campus' and o.college_id is not null
                and public.colleges_share_campus(o.college_id, m.my_college))
          )
        )
      )
  )
  select
    b.id,
    b.slug,
    b.title,
    b.summary,
    b.opportunity_type,
    b.work_mode,
    b.location,
    b.experience_level,
    b.compensation_text,
    b.compensation_min,
    b.compensation_max,
    b.openings_count,
    b.skills,
    b.apply_mode,
    b.application_url,
    b.audience,
    b.publication_status,
    b.deadline,
    b.featured,
    b.allow_resubmission,
    b.created_at,
    b.published_at,
    b.college_id,
    b.cg_name,
    b.cg_short_name,
    b.organization_id,
    coalesce(b.org_name, b.organization) as organization_name,
    b.org_slug,
    b.org_logo_url,
    b.org_verif_status,
    b.org_type,
    b.is_saved,
    b.my_app_status,
    (select count(*)::int from public.opportunity_applications a where a.opportunity_id = b.id and a.status <> 'withdrawn')
  from base b
  cross join q
  where (
    q.term is null
    or b.title ilike q.term
    or coalesce(b.summary, '') ilike q.term
    or b.description ilike q.term
    or coalesce(b.org_name, b.organization) ilike q.term
    or coalesce(b.location, '') ilike q.term
    or exists (select 1 from unnest(b.skills) sk where sk ilike q.term)
  )
  and (p_type is null or btrim(p_type) in ('', 'all') or b.opportunity_type = btrim(p_type))
  and (p_work_mode is null or btrim(p_work_mode) in ('', 'all') or b.work_mode = btrim(p_work_mode))
  and (p_experience is null or btrim(p_experience) in ('', 'all') or b.experience_level = btrim(p_experience))
  and (
    p_scope is null or btrim(p_scope) in ('', 'all')
    or (btrim(p_scope) = 'featured' and b.featured)
    or (btrim(p_scope) = 'remote' and b.work_mode = 'remote')
    or (btrim(p_scope) = 'college' and b.my_college is not null and b.college_id = b.my_college)
    or (btrim(p_scope) = 'internships' and b.opportunity_type = 'internship')
  )
  and (not coalesce(p_saved_only, false) or b.is_saved)
  order by
    case when coalesce(p_sort, 'newest') = 'relevance'
         then (case when b.my_college is not null and b.college_id = b.my_college then 2 else 0 end)
            + (case when b.featured then 1 else 0 end)
         else 0 end desc,
    case when coalesce(p_sort, 'newest') = 'deadline'
         then coalesce(extract(epoch from b.deadline), 9999999999)
         else -extract(epoch from coalesce(b.published_at, b.created_at)) end asc,
    b.id
  limit least(greatest(coalesce(p_limit, 24), 1), 60)
  offset greatest(coalesce(p_offset, 0), 0);
$$;

create or replace function public.get_opportunity_detail(p_slug_or_id text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_key text := lower(btrim(coalesce(p_slug_or_id, '')));
  v_row record;
  v_my_app jsonb;
begin
  if v_key = '' then
    return null;
  end if;

  select
    o.*,
    cg.name as college_name,
    cg.short_name as college_short_name,
    org.name as org_name,
    org.slug as org_slug,
    org.logo_url as org_logo_url,
    org.website_url as org_website_url,
    org.verification_status as org_verification_status,
    org.status as org_status,
    org.org_type as org_type,
    exists (
      select 1 from public.saved_opportunities sv
      where sv.opportunity_id = o.id and sv.user_id = v_uid
    ) as saved,
    (
      select count(*)::int from public.opportunity_applications a
      where a.opportunity_id = o.id and a.status <> 'withdrawn'
    ) as applications_count,
    (
      o.organization_id is not null
      and v_uid is not null
      and public.can_manage_org_careers(o.organization_id, v_uid)
    ) as can_manage
  into v_row
  from public.opportunities o
  left join public.colleges cg on cg.id = o.college_id
  left join public.organizations org on org.id = o.organization_id
  where (o.slug = v_key or o.id::text = v_key)
    and public.is_opportunity_visible_to(o.id, v_uid)
  limit 1;

  if not found then
    return null;
  end if;

  if v_uid is not null then
    select to_jsonb(app_sub)
    into v_my_app
    from (
      select
        a.id,
        a.opportunity_id,
        a.status,
        a.cover_letter,
        a.resume_path,
        a.resume_filename,
        a.portfolio_url,
        a.github_url,
        a.linkedin_url,
        a.interview_at,
        a.interview_notes,
        a.status_reason,
        a.submitted_at,
        a.updated_at
      from public.opportunity_applications a
      where a.opportunity_id = v_row.id and a.applicant_id = v_uid
    ) app_sub;
  end if;

  return jsonb_build_object(
    'opportunity', to_jsonb(v_row),
    'my_application', v_my_app
  );
end;
$$;

create or replace function public.toggle_saved_opportunity(
  p_opportunity_id uuid,
  p_saved          boolean
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'Sign in to save opportunities.' using errcode = '42501';
  end if;
  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;
  if not public.is_opportunity_visible_to(p_opportunity_id, v_uid) then
    raise exception 'Opportunity not available.' using errcode = 'P0002';
  end if;

  if p_saved then
    insert into public.saved_opportunities (opportunity_id, user_id)
    values (p_opportunity_id, v_uid)
    on conflict (opportunity_id, user_id) do nothing;
    return true;
  else
    delete from public.saved_opportunities
    where opportunity_id = p_opportunity_id and user_id = v_uid;
    return false;
  end if;
end;
$$;

create or replace function public.record_opportunity_external_click(p_opportunity_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    return;
  end if;
  if not public.is_opportunity_visible_to(p_opportunity_id, auth.uid()) then
    return;
  end if;
  update public.opportunities
  set external_clicks_count = external_clicks_count + 1
  where id = p_opportunity_id
    and apply_mode = 'external'
    and publication_status = 'published';
end;
$$;

-- ---------------------------------------------------------------------------
-- 8. Student Application Workflow RPCs
-- ---------------------------------------------------------------------------
create or replace function public.apply_to_opportunity(
  p_opportunity_id   uuid,
  p_cover_letter     text default '',
  p_resume_path      text default null,
  p_resume_filename  text default null,
  p_resume_mime_type text default null,
  p_resume_size      bigint default null,
  p_portfolio_url    text default null,
  p_github_url       text default null,
  p_linkedin_url     text default null
)
returns public.opportunity_applications
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_opp public.opportunities%rowtype;
  v_org public.organizations%rowtype;
  v_existing public.opportunity_applications%rowtype;
  v_app public.opportunity_applications%rowtype;
  v_resume_path text := nullif(btrim(coalesce(p_resume_path, '')), '');
  v_resume_mime text := lower(nullif(btrim(coalesce(p_resume_mime_type, '')), ''));
  v_cover text := btrim(coalesce(p_cover_letter, ''));
  v_portfolio text := nullif(btrim(coalesce(p_portfolio_url, '')), '');
  v_github text := nullif(btrim(coalesce(p_github_url, '')), '');
  v_linkedin text := nullif(btrim(coalesce(p_linkedin_url, '')), '');
  v_prefix text;
  v_is_resubmit boolean := false;
begin
  if v_uid is null then
    raise exception 'Sign in to submit an application.' using errcode = '42501';
  end if;
  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  select * into v_opp from public.opportunities where id = p_opportunity_id for update;
  if not found or not public.is_opportunity_visible_to(p_opportunity_id, v_uid) then
    raise exception 'This opportunity is not available.' using errcode = 'P0002';
  end if;

  if v_opp.apply_mode <> 'campus' then
    raise exception 'This role accepts applications through its external career portal.'
      using errcode = '22023';
  end if;
  if v_opp.publication_status <> 'published' then
    raise exception 'Applications for this role are currently paused or closed.' using errcode = '22023';
  end if;
  if v_opp.deadline is not null and v_opp.deadline < now() then
    raise exception 'The application deadline for this role has passed.' using errcode = '22023';
  end if;

  if v_opp.organization_id is not null then
    select * into v_org from public.organizations where id = v_opp.organization_id;
    if v_org.id is null or v_org.status <> 'active' or v_org.verification_status <> 'verified' then
      raise exception 'This organization is not currently verified to receive applications.'
        using errcode = '42501';
    end if;
  end if;

  if char_length(v_cover) > 4000 then
    raise exception 'Cover note must be 4000 characters or fewer.' using errcode = '22023';
  end if;
  if v_portfolio is not null and v_portfolio !~* '^https?://[^\s]+$' then
    raise exception 'Portfolio URL must start with http:// or https://.' using errcode = '22023';
  end if;
  if v_github is not null and v_github !~* '^https?://[^\s]+$' then
    raise exception 'GitHub URL must start with http:// or https://.' using errcode = '22023';
  end if;
  if v_linkedin is not null and v_linkedin !~* '^https?://[^\s]+$' then
    raise exception 'LinkedIn URL must start with http:// or https://.' using errcode = '22023';
  end if;

  if v_resume_path is not null then
    v_prefix := v_uid::text || '/' || p_opportunity_id::text || '/';
    if not starts_with(v_resume_path, v_prefix)
       or position('..' in v_resume_path) > 0
       or v_resume_path ~ '[[:space:]?#]' then
      raise exception 'Invalid resume file location.' using errcode = '42501';
    end if;
    if v_resume_mime not in (
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ) then
      raise exception 'Resume must be a PDF or Word document.' using errcode = '22023';
    end if;
    if coalesce(p_resume_size, 0) <= 0 or coalesce(p_resume_size, 0) > 10485760 then
      raise exception 'Resume file size must be 10 MB or smaller.' using errcode = '22023';
    end if;
  end if;

  select * into v_existing
  from public.opportunity_applications a
  where a.opportunity_id = p_opportunity_id and a.applicant_id = v_uid
  for update;

  if found then
    if v_existing.status <> 'withdrawn' then
      raise exception 'You have already applied to this opportunity.' using errcode = '23505';
    end if;
    if not v_opp.allow_resubmission then
      raise exception 'Withdrawn applications cannot be resubmitted for this opportunity.'
        using errcode = '23505';
    end if;
    v_is_resubmit := true;

    update public.opportunity_applications
    set status = 'submitted',
        cover_letter = v_cover,
        resume_path = coalesce(v_resume_path, resume_path),
        resume_filename = coalesce(nullif(btrim(coalesce(p_resume_filename, '')), ''), resume_filename),
        resume_mime_type = coalesce(v_resume_mime, resume_mime_type),
        resume_size_bytes = coalesce(p_resume_size, resume_size_bytes),
        portfolio_url = v_portfolio,
        github_url = v_github,
        linkedin_url = v_linkedin,
        status_reason = null,
        submitted_at = now()
    where id = v_existing.id
    returning * into v_app;
  else
    insert into public.opportunity_applications (
      opportunity_id, applicant_id, status, cover_letter,
      resume_path, resume_filename, resume_mime_type, resume_size_bytes,
      portfolio_url, github_url, linkedin_url
    )
    values (
      p_opportunity_id, v_uid, 'submitted', v_cover,
      v_resume_path, nullif(btrim(coalesce(p_resume_filename, '')), ''), v_resume_mime, p_resume_size,
      v_portfolio, v_github, v_linkedin
    )
    returning * into v_app;
  end if;

  insert into public.opportunity_application_history (
    application_id, organization_id, actor_id, actor_kind, action, previous_status, new_status, details
  )
  values (
    v_app.id, v_opp.organization_id, v_uid, 'applicant',
    case when v_is_resubmit then 'resubmitted' else 'submitted' end,
    case when v_is_resubmit then 'withdrawn' else null end,
    'submitted',
    null
  );

  -- Confirmation to student + notice to org hiring team
  perform public.create_notification(
    v_uid,
    case when v_opp.created_by is distinct from v_uid then v_opp.created_by else null end,
    'opportunity_application_received',
    'opportunity',
    v_opp.id,
    jsonb_build_object(
      'opportunity_title', v_opp.title,
      'organization_name', coalesce(v_org.name, v_opp.organization),
      'application_id', v_app.id
    )
  );

  if v_opp.organization_id is not null then
    perform public.create_notification(
      m.user_id,
      v_uid,
      'opportunity_new_applicant',
      'opportunity',
      v_opp.id,
      jsonb_build_object(
        'opportunity_title', v_opp.title,
        'organization_name', v_org.name,
        'application_id', v_app.id
      )
    )
    from public.organization_members m
    where m.org_id = v_opp.organization_id
      and m.status = 'active'
      and m.role in ('owner', 'admin', 'recruiter')
      and m.user_id <> v_uid;
  end if;

  return v_app;
end;
$$;

create or replace function public.withdraw_opportunity_application(p_application_id uuid)
returns public.opportunity_applications
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_app public.opportunity_applications%rowtype;
  v_opp public.opportunities%rowtype;
  v_prev text;
begin
  if v_uid is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;
  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  select * into v_app
  from public.opportunity_applications
  where id = p_application_id and applicant_id = v_uid
  for update;

  if not found then
    raise exception 'Application not found.' using errcode = 'P0002';
  end if;
  if v_app.status in ('selected', 'rejected', 'withdrawn') then
    raise exception 'This application can no longer be withdrawn.' using errcode = '22023';
  end if;

  select * into v_opp from public.opportunities where id = v_app.opportunity_id;
  v_prev := v_app.status;

  update public.opportunity_applications
  set status = 'withdrawn'
  where id = p_application_id
  returning * into v_app;

  insert into public.opportunity_application_history (
    application_id, organization_id, actor_id, actor_kind, action, previous_status, new_status
  )
  values (
    v_app.id, v_opp.organization_id, v_uid, 'applicant', 'withdrawn', v_prev, 'withdrawn'
  );

  return v_app;
end;
$$;

create or replace function public.list_my_applications()
returns table (
  application_id    uuid,
  opportunity_id    uuid,
  opportunity_slug  text,
  opportunity_title text,
  opportunity_type  text,
  work_mode         text,
  organization_id   uuid,
  organization_name text,
  organization_logo text,
  org_verified      boolean,
  status            text,
  resume_filename   text,
  interview_at      timestamptz,
  interview_notes   text,
  status_reason     text,
  submitted_at      timestamptz,
  updated_at        timestamptz,
  allow_resubmission boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    a.id as application_id,
    o.id as opportunity_id,
    o.slug as opportunity_slug,
    o.title as opportunity_title,
    o.opportunity_type,
    o.work_mode,
    o.organization_id,
    coalesce(org.name, o.organization) as organization_name,
    org.logo_url as organization_logo,
    coalesce(org.verification_status = 'verified', false) as org_verified,
    a.status,
    a.resume_filename,
    a.interview_at,
    a.interview_notes,
    a.status_reason,
    a.submitted_at,
    a.updated_at,
    o.allow_resubmission
  from public.opportunity_applications a
  join public.opportunities o on o.id = a.opportunity_id
  left join public.organizations org on org.id = o.organization_id
  where a.applicant_id = auth.uid()
  order by a.submitted_at desc;
$$;

-- ---------------------------------------------------------------------------
-- 9. Organization ATS / Reviewer RPCs
-- ---------------------------------------------------------------------------
create or replace function public.list_org_opportunities(
  p_org_id uuid,
  p_status text default 'all'
)
returns table (
  id                 uuid,
  slug               text,
  title              text,
  summary            text,
  opportunity_type   text,
  work_mode          text,
  location           text,
  experience_level   text,
  compensation_text  text,
  apply_mode         text,
  audience           text,
  publication_status text,
  deadline           timestamptz,
  published_at       timestamptz,
  created_at         timestamptz,
  total_apps         integer,
  new_apps           integer,
  shortlisted_apps   integer,
  interview_apps     integer,
  selected_apps      integer,
  can_manage         boolean,
  can_review         boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_filter text := lower(btrim(coalesce(p_status, 'all')));
begin
  if v_uid is null or not (public.can_review_org_applications(p_org_id, v_uid) or public.can_manage_org_careers(p_org_id, v_uid)) then
    raise exception 'Only organization owners, admins, recruiters, or reviewers can access hiring records.'
      using errcode = '42501';
  end if;

  return query
  select
    o.id,
    o.slug,
    o.title,
    o.summary,
    o.opportunity_type,
    o.work_mode,
    o.location,
    o.experience_level,
    o.compensation_text,
    o.apply_mode,
    o.audience,
    o.publication_status,
    o.deadline,
    o.published_at,
    o.created_at,
    (select count(*)::int from public.opportunity_applications a where a.opportunity_id = o.id and a.status <> 'withdrawn'),
    (select count(*)::int from public.opportunity_applications a where a.opportunity_id = o.id and a.status = 'submitted'),
    (select count(*)::int from public.opportunity_applications a where a.opportunity_id = o.id and a.status = 'shortlisted'),
    (select count(*)::int from public.opportunity_applications a where a.opportunity_id = o.id and a.status = 'interview'),
    (select count(*)::int from public.opportunity_applications a where a.opportunity_id = o.id and a.status = 'selected'),
    public.can_manage_org_careers(p_org_id, v_uid),
    public.can_review_org_applications(p_org_id, v_uid)
  from public.opportunities o
  where o.organization_id = p_org_id
    and (v_filter = 'all' or o.publication_status = v_filter)
  order by o.created_at desc;
end;
$$;

create or replace function public.list_org_applications(
  p_org_id         uuid,
  p_opportunity_id uuid default null,
  p_status         text default 'all',
  p_search         text default null
)
returns table (
  application_id    uuid,
  opportunity_id    uuid,
  opportunity_title text,
  applicant_id      uuid,
  applicant_name    text,
  applicant_username text,
  applicant_avatar  text,
  college_name      text,
  course            text,
  graduation_year   integer,
  status            text,
  resume_path       text,
  resume_filename   text,
  interview_at      timestamptz,
  submitted_at      timestamptz,
  notes_count       integer
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_filter text := lower(btrim(coalesce(p_status, 'all')));
  v_q text := nullif(lower(btrim(coalesce(p_search, ''))), '');
begin
  if v_uid is null or not public.can_review_org_applications(p_org_id, v_uid) then
    raise exception 'Only authorized hiring team members can view applications.'
      using errcode = '42501';
  end if;

  return query
  select
    a.id as application_id,
    a.opportunity_id,
    o.title as opportunity_title,
    a.applicant_id,
    p.display_name as applicant_name,
    p.username as applicant_username,
    p.avatar_url as applicant_avatar,
    c.short_name as college_name,
    p.course,
    p.year_of_study::integer as graduation_year,
    a.status,
    a.resume_path,
    a.resume_filename,
    a.interview_at,
    a.submitted_at,
    (select count(*)::int from public.opportunity_application_notes n where n.application_id = a.id) as notes_count
  from public.opportunity_applications a
  join public.opportunities o on o.id = a.opportunity_id
  join public.profiles p on p.id = a.applicant_id
  left join public.colleges c on c.id = p.college_id
  where o.organization_id = p_org_id
    and a.status <> 'withdrawn'
    and (p_opportunity_id is null or a.opportunity_id = p_opportunity_id)
    and (v_filter = 'all' or a.status = v_filter)
    and (
      v_q is null
      or lower(coalesce(p.display_name, '')) like '%' || v_q || '%'
      or lower(coalesce(p.username, '')) like '%' || v_q || '%'
      or lower(o.title) like '%' || v_q || '%'
    )
  order by a.submitted_at desc
  limit 200;
end;
$$;

create or replace function public.get_org_application_details(p_application_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_row record;
  v_notes jsonb;
  v_history jsonb;
begin
  if v_uid is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;

  select
    a.*,
    o.title as opportunity_title,
    o.organization_id,
    o.opportunity_type,
    p.display_name as applicant_name,
    p.username as applicant_username,
    p.avatar_url as applicant_avatar,
    p.bio as applicant_bio,
    p.course as applicant_course,
    p.department as applicant_department,
    p.year_of_study::integer as applicant_graduation_year,
    c.name as applicant_college_name
  into v_row
  from public.opportunity_applications a
  join public.opportunities o on o.id = a.opportunity_id
  join public.profiles p on p.id = a.applicant_id
  left join public.colleges c on c.id = p.college_id
  where a.id = p_application_id;

  if not found or v_row.organization_id is null then
    raise exception 'Application not found.' using errcode = 'P0002';
  end if;

  if not public.can_review_org_applications(v_row.organization_id, v_uid) then
    raise exception 'Only authorized reviewers can inspect candidate details.'
      using errcode = '42501';
  end if;

  select coalesce(jsonb_agg(to_jsonb(n_sub)), '[]'::jsonb)
  into v_notes
  from (
    select n.id, n.author_id, ap.display_name as author_name, ap.username as author_username, n.note, n.created_at
    from public.opportunity_application_notes n
    left join public.profiles ap on ap.id = n.author_id
    where n.application_id = p_application_id
    order by n.created_at desc
  ) n_sub;

  select coalesce(jsonb_agg(to_jsonb(h_sub)), '[]'::jsonb)
  into v_history
  from (
    select h.id, h.actor_id, ap.username as actor_username, h.actor_kind, h.action,
           h.previous_status, h.new_status, h.details, h.created_at
    from public.opportunity_application_history h
    left join public.profiles ap on ap.id = h.actor_id
    where h.application_id = p_application_id
    order by h.created_at desc
  ) h_sub;

  return jsonb_build_object(
    'application', to_jsonb(v_row),
    'notes', v_notes,
    'history', v_history
  );
end;
$$;

create or replace function public.update_application_status(
  p_application_id  uuid,
  p_new_status      text,
  p_reason          text default null,
  p_interview_at    timestamptz default null,
  p_interview_notes text default null
)
returns public.opportunity_applications
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_next text := lower(btrim(coalesce(p_new_status, '')));
  v_app public.opportunity_applications%rowtype;
  v_opp public.opportunities%rowtype;
  v_org public.organizations%rowtype;
  v_prev text;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_int_notes text := nullif(btrim(coalesce(p_interview_notes, '')), '');
begin
  if v_uid is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;
  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;
  if v_next not in ('submitted', 'under_review', 'shortlisted', 'interview', 'selected', 'rejected') then
    raise exception 'Invalid application status.' using errcode = '22023';
  end if;

  select * into v_app from public.opportunity_applications where id = p_application_id for update;
  if not found then
    raise exception 'Application not found.' using errcode = 'P0002';
  end if;
  if v_app.status = 'withdrawn' then
    raise exception 'Applicant withdrew this application.' using errcode = '22023';
  end if;

  select * into v_opp from public.opportunities where id = v_app.opportunity_id;
  if v_opp.organization_id is null or not public.can_review_org_applications(v_opp.organization_id, v_uid) then
    raise exception 'Only authorized hiring team members can update application status.'
      using errcode = '42501';
  end if;

  select * into v_org from public.organizations where id = v_opp.organization_id;
  v_prev := v_app.status;

  update public.opportunity_applications
  set status = v_next,
      status_reason = coalesce(v_reason, status_reason),
      interview_at = coalesce(p_interview_at, interview_at),
      interview_notes = coalesce(v_int_notes, interview_notes)
  where id = p_application_id
  returning * into v_app;

  insert into public.opportunity_application_history (
    application_id, organization_id, actor_id, actor_kind, action, previous_status, new_status, details
  )
  values (
    v_app.id,
    v_opp.organization_id,
    v_uid,
    'reviewer',
    case when p_interview_at is not null or v_next = 'interview' then 'interview_scheduled' else 'status_changed' end,
    v_prev,
    v_next,
    coalesce(v_reason, v_int_notes)
  );

  if v_next in ('shortlisted', 'interview', 'selected', 'rejected') then
    perform public.create_notification(
      v_app.applicant_id,
      v_uid,
      'opportunity_status_updated',
      'opportunity',
      v_opp.id,
      jsonb_build_object(
        'status', v_next,
        'opportunity_title', v_opp.title,
        'organization_name', coalesce(v_org.name, v_opp.organization),
        'application_id', v_app.id
      )
    );
  end if;

  return v_app;
end;
$$;

create or replace function public.add_application_private_note(
  p_application_id uuid,
  p_note           text
)
returns public.opportunity_application_notes
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_clean text := btrim(coalesce(p_note, ''));
  v_app public.opportunity_applications%rowtype;
  v_opp public.opportunities%rowtype;
  v_note public.opportunity_application_notes%rowtype;
begin
  if v_uid is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;
  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;
  if char_length(v_clean) not between 1 and 2000 then
    raise exception 'Private note must be between 1 and 2000 characters.' using errcode = '22023';
  end if;

  select * into v_app from public.opportunity_applications where id = p_application_id;
  if not found then
    raise exception 'Application not found.' using errcode = 'P0002';
  end if;

  select * into v_opp from public.opportunities where id = v_app.opportunity_id;
  if v_opp.organization_id is null or not public.can_review_org_applications(v_opp.organization_id, v_uid) then
    raise exception 'Only authorized reviewers can add private candidate notes.'
      using errcode = '42501';
  end if;

  insert into public.opportunity_application_notes (
    application_id, organization_id, author_id, note
  )
  values (
    p_application_id, v_opp.organization_id, v_uid, v_clean
  )
  returning * into v_note;

  insert into public.opportunity_application_history (
    application_id, organization_id, actor_id, actor_kind, action, details
  )
  values (
    p_application_id, v_opp.organization_id, v_uid, 'reviewer', 'note_added', null
  );

  return v_note;
end;
$$;

-- ---------------------------------------------------------------------------
-- 10. Explicit RPC execution permissions
-- ---------------------------------------------------------------------------
revoke all on function public.upsert_org_opportunity(uuid, uuid, text, text, text, text, text, text[], text, text, text, text, text, integer, integer, integer, text, text, text, text, uuid, timestamptz, boolean, boolean) from public, anon;
revoke all on function public.set_opportunity_status(uuid, text) from public, anon;
revoke all on function public.list_opportunities(text, text, text, text, text, text, boolean, integer, integer) from public;
revoke all on function public.get_opportunity_detail(text) from public;
revoke all on function public.toggle_saved_opportunity(uuid, boolean) from public, anon;
revoke all on function public.record_opportunity_external_click(uuid) from public, anon;
revoke all on function public.apply_to_opportunity(uuid, text, text, text, text, bigint, text, text, text) from public, anon;
revoke all on function public.withdraw_opportunity_application(uuid) from public, anon;
revoke all on function public.list_my_applications() from public, anon;
revoke all on function public.list_org_opportunities(uuid, text) from public, anon;
revoke all on function public.list_org_applications(uuid, uuid, text, text) from public, anon;
revoke all on function public.get_org_application_details(uuid) from public, anon;
revoke all on function public.update_application_status(uuid, text, text, timestamptz, text) from public, anon;
revoke all on function public.add_application_private_note(uuid, text) from public, anon;

grant execute on function public.upsert_org_opportunity(uuid, uuid, text, text, text, text, text, text[], text, text, text, text, text, integer, integer, integer, text, text, text, text, uuid, timestamptz, boolean, boolean) to authenticated;
grant execute on function public.set_opportunity_status(uuid, text) to authenticated;
grant execute on function public.list_opportunities(text, text, text, text, text, text, boolean, integer, integer) to anon, authenticated;
grant execute on function public.get_opportunity_detail(text) to anon, authenticated;
grant execute on function public.toggle_saved_opportunity(uuid, boolean) to authenticated;
grant execute on function public.record_opportunity_external_click(uuid) to authenticated;
grant execute on function public.apply_to_opportunity(uuid, text, text, text, text, bigint, text, text, text) to authenticated;
grant execute on function public.withdraw_opportunity_application(uuid) to authenticated;
grant execute on function public.list_my_applications() to authenticated;
grant execute on function public.list_org_opportunities(uuid, text) to authenticated;
grant execute on function public.list_org_applications(uuid, uuid, text, text) to authenticated;
grant execute on function public.get_org_application_details(uuid) to authenticated;
grant execute on function public.update_application_status(uuid, text, text, timestamptz, text) to authenticated;
grant execute on function public.add_application_private_note(uuid, text) to authenticated;

commit;
