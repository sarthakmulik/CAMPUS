-- 0121: CAMPUS Pass 5 — Advanced Recruitment, Multi-Stage ATS, Interviews,
-- Assessments, Candidate Career Profiles, Placement Cell Drives & Analytics
--
-- Extends Pass 4 (0120_campus_careers_system.sql) additively:
--   1. Adds 'interviewer' role to organization_members / organization_invitations.
--   2. Strict role & assignment permissions:
--        - owner / admin / recruiter: full org careers + ATS access.
--        - reviewer: assigned candidate applications + assessment/stage reviews only.
--        - interviewer: assigned interviews + their own private interview feedback only.
--        - placement_cell verified orgs: scoped drives & consented student applications only.
--   3. Configurable pipeline stages per opportunity + validated stage transitions +
--      updated withdraw/offer acceptance lifecycle + fixed notification metadata.
--   4. Recruiter collaboration (`opportunity_application_assignments`), structured
--      interviews & private panel feedback (`opportunity_interviews`,
--      `opportunity_interview_panelists`, `opportunity_interview_feedback`),
--      assessments (`opportunity_assessments`, `opportunity_assessment_submissions`),
--      optional privacy-controlled `candidate_career_profiles`, verified
--      `placement_drives` & `placement_outcomes`, auditable `opportunity_application_messages`,
--      and safe aggregate analytics RPCs.

begin;

-- ---------------------------------------------------------------------------
-- 1. Organization role widening ('interviewer') + membership helpers
-- ---------------------------------------------------------------------------
alter table public.organization_members
  drop constraint if exists organization_members_role_check;
alter table public.organization_members
  add constraint organization_members_role_check
  check (role in ('owner', 'admin', 'event_manager', 'recruiter', 'reviewer', 'interviewer', 'editor', 'viewer'));

alter table public.organization_invitations
  drop constraint if exists organization_invitations_role_check;
alter table public.organization_invitations
  add constraint organization_invitations_role_check
  check (role in ('admin', 'event_manager', 'recruiter', 'reviewer', 'interviewer', 'editor', 'viewer'));

create or replace function public.is_org_member(p_org_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.has_org_role(
    p_org_id,
    array['owner', 'admin', 'event_manager', 'recruiter', 'reviewer', 'interviewer', 'editor', 'viewer']::text[]
  );
$$;

revoke all on function public.is_org_member(uuid) from public, anon;
grant execute on function public.is_org_member(uuid) to authenticated;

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
  if v_role not in ('admin', 'event_manager', 'recruiter', 'reviewer', 'interviewer', 'editor', 'viewer') then
    raise exception 'Invited role must be admin, event_manager, recruiter, reviewer, interviewer, editor, or viewer.'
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
  if v_new_role not in ('owner', 'admin', 'event_manager', 'recruiter', 'reviewer', 'interviewer', 'editor', 'viewer') then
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
-- 2. Placement Cell Drives (verified college placement_cell workspaces)
-- ---------------------------------------------------------------------------
create table if not exists public.placement_drives (
  id                     uuid primary key default gen_random_uuid(),
  organization_id        uuid not null references public.organizations(id) on delete cascade,
  college_id             uuid not null references public.colleges(id) on delete restrict,
  title                  text not null,
  description            text not null default '',
  academic_year          text not null default '2026-27',
  drive_type             text not null default 'campus_placement'
    check (drive_type in ('campus_placement', 'internship_drive', 'pool_campus', 'pre_placement')),
  target_department_ids  uuid[] not null default '{}',
  target_program_ids     uuid[] not null default '{}',
  target_graduation_years integer[] not null default '{}',
  starts_at              timestamptz,
  ends_at                timestamptz,
  status                 text not null default 'draft'
    check (status in ('draft', 'active', 'completed', 'cancelled')),
  created_by             uuid not null references public.profiles(id) on delete restrict,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  constraint placement_drives_title_len check (char_length(btrim(title)) between 3 and 140),
  constraint placement_drives_desc_len check (char_length(description) <= 3000)
);

create index if not exists placement_drives_org_idx
  on public.placement_drives (organization_id, status, created_at desc);

create index if not exists placement_drives_college_idx
  on public.placement_drives (college_id, status, starts_at desc);

drop trigger if exists placement_drives_touch on public.placement_drives;
create trigger placement_drives_touch
  before update on public.placement_drives
  for each row execute function public.touch_updated_at();

drop trigger if exists tr_block_suspended_writes on public.placement_drives;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.placement_drives
  for each row execute function public.assert_caller_not_suspended();

alter table public.placement_drives enable row level security;
revoke all on public.placement_drives from public;
revoke insert, update, delete on public.placement_drives from anon, authenticated;
grant select on public.placement_drives to authenticated;

drop policy if exists "placement_drives_select_scoped" on public.placement_drives;
create policy "placement_drives_select_scoped"
  on public.placement_drives
  for select
  to authenticated
  using (
    public.can_review_org_applications(organization_id, auth.uid())
    or public.is_org_member(organization_id)
    or (
      status in ('active', 'completed')
      and exists (
        select 1
        from public.profiles p
        join public.organizations org on org.id = placement_drives.organization_id
        where p.id = auth.uid()
          and p.college_id = placement_drives.college_id
          and org.status = 'active'
          and org.verification_status = 'verified'
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 3. Opportunities Pipeline Stages & Placement Drive Link
-- ---------------------------------------------------------------------------
alter table public.opportunities
  add column if not exists pipeline_stages text[] not null
    default array['applied', 'screening', 'assessment', 'shortlisted', 'interview', 'final_interview', 'selected', 'offer_extended', 'offer_accepted', 'rejected', 'withdrawn']::text[],
  add column if not exists placement_drive_id uuid references public.placement_drives(id) on delete set null;

create index if not exists opportunities_placement_drive_idx
  on public.opportunities (placement_drive_id)
  where placement_drive_id is not null;

-- ---------------------------------------------------------------------------
-- 4. Upgrade opportunity_applications & Assignments / Collaboration
-- ---------------------------------------------------------------------------
alter table public.opportunity_applications
  drop constraint if exists opportunity_applications_status_check;
alter table public.opportunity_applications
  add constraint opportunity_applications_status_check
  check (status in (
    'submitted',
    'under_review',
    'applied',
    'screening',
    'assessment',
    'shortlisted',
    'interview',
    'final_interview',
    'selected',
    'offer_extended',
    'offer_accepted',
    'rejected',
    'withdrawn'
  ));

alter table public.opportunity_applications
  add column if not exists assigned_recruiter_id      uuid references public.profiles(id) on delete set null,
  add column if not exists last_stage_changed_by      uuid references public.profiles(id) on delete set null,
  add column if not exists last_stage_changed_at      timestamptz,
  add column if not exists offer_extended_at          timestamptz,
  add column if not exists offer_accepted_at          timestamptz,
  add column if not exists placement_drive_id         uuid references public.placement_drives(id) on delete set null,
  add column if not exists placement_consent_granted  boolean not null default false,
  add column if not exists candidate_profile_snapshot jsonb not null default '{}'::jsonb;

create index if not exists opportunity_applications_assigned_idx
  on public.opportunity_applications (assigned_recruiter_id, status)
  where assigned_recruiter_id is not null;

create index if not exists opportunity_applications_placement_idx
  on public.opportunity_applications (placement_drive_id, placement_consent_granted)
  where placement_drive_id is not null;

create table if not exists public.opportunity_application_assignments (
  id              uuid primary key default gen_random_uuid(),
  application_id  uuid not null references public.opportunity_applications(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id         uuid not null references public.profiles(id) on delete cascade,
  assignment_role text not null check (assignment_role in ('recruiter', 'reviewer')),
  assigned_by     uuid references public.profiles(id) on delete set null,
  created_at      timestamptz not null default now(),
  constraint opp_app_assignments_uniq unique (application_id, user_id, assignment_role)
);

create index if not exists opp_app_assignments_user_idx
  on public.opportunity_application_assignments (user_id, organization_id, application_id);

alter table public.opportunity_application_assignments enable row level security;
revoke all on public.opportunity_application_assignments from public;
revoke insert, update, delete on public.opportunity_application_assignments from anon, authenticated;
grant select on public.opportunity_application_assignments to authenticated;

drop trigger if exists tr_block_suspended_writes on public.opportunity_application_assignments;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.opportunity_application_assignments
  for each row execute function public.assert_caller_not_suspended();

-- Extend private notes category tag while keeping strictly non-applicant visible
alter table public.opportunity_application_notes
  add column if not exists note_type text not null default 'general'
    check (note_type in ('general', 'evaluation', 'screening', 'team_activity'));

-- Expand immutable history allowed action values cleanly
alter table public.opportunity_application_history
  drop constraint if exists opportunity_application_history_action_check;
alter table public.opportunity_application_history
  add constraint opportunity_application_history_action_check
  check (action in (
    'submitted',
    'resubmitted',
    'withdrawn',
    'status_changed',
    'interview_scheduled',
    'interview_updated',
    'interview_feedback',
    'assessment_assigned',
    'assessment_submitted',
    'assessment_reviewed',
    'assigned',
    'offer_accepted',
    'placement_recorded',
    'communication',
    'note_added'
  ));

-- ---------------------------------------------------------------------------
-- 5. Structured Interview Management, Panelists & Private Feedback
-- ---------------------------------------------------------------------------
create table if not exists public.opportunity_interviews (
  id                     uuid primary key default gen_random_uuid(),
  application_id         uuid not null references public.opportunity_applications(id) on delete cascade,
  opportunity_id         uuid not null references public.opportunities(id) on delete cascade,
  organization_id        uuid not null references public.organizations(id) on delete cascade,
  round_number           integer not null default 1 check (round_number >= 1 and round_number <= 20),
  round_name             text not null,
  scheduled_at           timestamptz not null,
  duration_minutes       integer not null default 45 check (duration_minutes between 10 and 480),
  timezone_name          text not null default 'Asia/Kolkata',
  interview_mode         text not null default 'online' check (interview_mode in ('online', 'in_person')),
  meeting_url            text,
  venue                  text,
  candidate_instructions text not null default '',
  status                 text not null default 'scheduled'
    check (status in ('scheduled', 'rescheduled', 'completed', 'cancelled')),
  outcome                text not null default 'pending'
    check (outcome in ('pending', 'pass', 'hold', 'fail')),
  created_by             uuid not null references public.profiles(id) on delete restrict,
  updated_by             uuid references public.profiles(id) on delete set null,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  constraint opp_interview_round_len check (char_length(btrim(round_name)) between 2 and 120),
  constraint opp_interview_meeting_url check (meeting_url is null or meeting_url ~* '^https?://[^\s]+$'),
  constraint opp_interview_instructions_len check (char_length(candidate_instructions) <= 2000)
);

create index if not exists opp_interviews_app_idx
  on public.opportunity_interviews (application_id, round_number, scheduled_at desc);
create index if not exists opp_interviews_org_sched_idx
  on public.opportunity_interviews (organization_id, status, scheduled_at asc);

drop trigger if exists opportunity_interviews_touch on public.opportunity_interviews;
create trigger opportunity_interviews_touch
  before update on public.opportunity_interviews
  for each row execute function public.touch_updated_at();

drop trigger if exists tr_block_suspended_writes on public.opportunity_interviews;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.opportunity_interviews
  for each row execute function public.assert_caller_not_suspended();

create table if not exists public.opportunity_interview_panelists (
  interview_id    uuid not null references public.opportunity_interviews(id) on delete cascade,
  user_id         uuid not null references public.profiles(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  assigned_by     uuid references public.profiles(id) on delete set null,
  created_at      timestamptz not null default now(),
  primary key (interview_id, user_id)
);

create index if not exists opp_interview_panelists_user_idx
  on public.opportunity_interview_panelists (user_id, organization_id, interview_id);

drop trigger if exists tr_block_suspended_writes on public.opportunity_interview_panelists;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.opportunity_interview_panelists
  for each row execute function public.assert_caller_not_suspended();

-- Private Interview Feedback (NEVER visible to students!)
create table if not exists public.opportunity_interview_feedback (
  id              uuid primary key default gen_random_uuid(),
  interview_id    uuid not null references public.opportunity_interviews(id) on delete cascade,
  application_id  uuid not null references public.opportunity_applications(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  author_id       uuid not null references public.profiles(id) on delete restrict,
  recommendation  text not null
    check (recommendation in ('strong_yes', 'yes', 'mixed', 'no', 'strong_no')),
  strengths       text not null default '',
  concerns        text not null default '',
  summary         text not null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint opp_interview_fb_uniq unique (interview_id, author_id),
  constraint opp_interview_fb_sum_len check (char_length(btrim(summary)) between 2 and 3000)
);

create index if not exists opp_interview_fb_interview_idx
  on public.opportunity_interview_feedback (interview_id, created_at desc);

drop trigger if exists opportunity_interview_feedback_touch on public.opportunity_interview_feedback;
create trigger opportunity_interview_feedback_touch
  before update on public.opportunity_interview_feedback
  for each row execute function public.touch_updated_at();

drop trigger if exists tr_block_suspended_writes on public.opportunity_interview_feedback;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.opportunity_interview_feedback
  for each row execute function public.assert_caller_not_suspended();

-- ---------------------------------------------------------------------------
-- 6. Assessments & Screening
-- ---------------------------------------------------------------------------
create table if not exists public.opportunity_assessments (
  id              uuid primary key default gen_random_uuid(),
  opportunity_id  uuid not null references public.opportunities(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  title           text not null,
  description     text not null default '',
  instructions    text not null default '',
  assessment_type text not null default 'case_study'
    check (assessment_type in ('coding', 'case_study', 'design', 'aptitude', 'portfolio_review', 'other')),
  external_url    text,
  deadline        timestamptz,
  is_required     boolean not null default true,
  created_by      uuid not null references public.profiles(id) on delete restrict,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint opp_assess_title_len check (char_length(btrim(title)) between 3 and 140),
  constraint opp_assess_desc_len check (char_length(description) <= 3000),
  constraint opp_assess_instr_len check (char_length(instructions) <= 4000),
  constraint opp_assess_url check (external_url is null or external_url ~* '^https?://[^\s]+$')
);

create index if not exists opp_assessments_opp_idx
  on public.opportunity_assessments (opportunity_id, created_at desc);

drop trigger if exists opportunity_assessments_touch on public.opportunity_assessments;
create trigger opportunity_assessments_touch
  before update on public.opportunity_assessments
  for each row execute function public.touch_updated_at();

drop trigger if exists tr_block_suspended_writes on public.opportunity_assessments;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.opportunity_assessments
  for each row execute function public.assert_caller_not_suspended();

create table if not exists public.opportunity_assessment_submissions (
  id                    uuid primary key default gen_random_uuid(),
  assessment_id         uuid not null references public.opportunity_assessments(id) on delete cascade,
  application_id        uuid not null references public.opportunity_applications(id) on delete cascade,
  organization_id       uuid not null references public.organizations(id) on delete cascade,
  submission_status     text not null default 'pending'
    check (submission_status in ('pending', 'in_progress', 'submitted', 'reviewed')),
  candidate_notes       text not null default '',
  submission_url        text,
  submitted_at          timestamptz,
  score_label           text,
  review_result         text not null default 'pending'
    check (review_result in ('pending', 'passed', 'hold', 'failed')),
  reviewer_feedback     text,
  release_feedback      boolean not null default false,
  reviewed_by           uuid references public.profiles(id) on delete set null,
  reviewed_at           timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  constraint opp_assess_sub_uniq unique (assessment_id, application_id),
  constraint opp_assess_sub_url check (submission_url is null or submission_url ~* '^https?://[^\s]+$'),
  constraint opp_assess_sub_notes check (char_length(candidate_notes) <= 3000)
);

create index if not exists opp_assess_subs_app_idx
  on public.opportunity_assessment_submissions (application_id, submission_status);

drop trigger if exists opp_assess_subs_touch on public.opportunity_assessment_submissions;
create trigger opp_assess_subs_touch
  before update on public.opportunity_assessment_submissions
  for each row execute function public.touch_updated_at();

drop trigger if exists tr_block_suspended_writes on public.opportunity_assessment_submissions;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.opportunity_assessment_submissions
  for each row execute function public.assert_caller_not_suspended();

-- ---------------------------------------------------------------------------
-- 7. Optional Candidate Career Profile (privacy-first, explicit sharing)
-- ---------------------------------------------------------------------------
create table if not exists public.candidate_career_profiles (
  user_id                   uuid primary key references public.profiles(id) on delete cascade,
  headline                  text not null default '',
  skills                    text[] not null default '{}',
  projects                  jsonb not null default '[]'::jsonb,
  experience                jsonb not null default '[]'::jsonb,
  default_portfolio_url     text,
  default_github_url        text,
  default_linkedin_url      text,
  default_resume_path       text,
  default_resume_filename   text,
  default_resume_mime_type  text,
  default_resume_size_bytes bigint,
  share_education           boolean not null default true,
  share_department          boolean not null default true,
  share_graduation_year     boolean not null default true,
  share_projects            boolean not null default true,
  share_experience          boolean not null default true,
  share_links               boolean not null default true,
  allow_recruiter_discovery boolean not null default false,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  constraint cand_headline_len check (char_length(headline) <= 180),
  constraint cand_portfolio_url check (default_portfolio_url is null or default_portfolio_url ~* '^https?://[^\s]+$'),
  constraint cand_github_url check (default_github_url is null or default_github_url ~* '^https?://[^\s]+$'),
  constraint cand_linkedin_url check (default_linkedin_url is null or default_linkedin_url ~* '^https?://[^\s]+$')
);

drop trigger if exists cand_career_profiles_touch on public.candidate_career_profiles;
create trigger cand_career_profiles_touch
  before update on public.candidate_career_profiles
  for each row execute function public.touch_updated_at();

drop trigger if exists tr_block_suspended_writes on public.candidate_career_profiles;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.candidate_career_profiles
  for each row execute function public.assert_caller_not_suspended();

alter table public.candidate_career_profiles enable row level security;
revoke all on public.candidate_career_profiles from public;
revoke insert, update, delete on public.candidate_career_profiles from anon, authenticated;
grant select on public.candidate_career_profiles to authenticated;

drop policy if exists "cand_career_profile_owner_select" on public.candidate_career_profiles;
create policy "cand_career_profile_owner_select"
  on public.candidate_career_profiles
  for select
  to authenticated
  using (user_id = auth.uid());

-- ---------------------------------------------------------------------------
-- 8. Auditable Candidate Recruitment Messages & Placement Outcomes
-- ---------------------------------------------------------------------------
create table if not exists public.opportunity_application_messages (
  id              uuid primary key default gen_random_uuid(),
  application_id  uuid not null references public.opportunity_applications(id) on delete cascade,
  organization_id uuid references public.organizations(id) on delete cascade,
  sender_id       uuid not null references public.profiles(id) on delete restrict,
  sender_role     text not null check (sender_role in ('applicant', 'recruitment_team')),
  sender_label    text not null default 'Hiring Team',
  message_kind    text not null default 'message'
    check (message_kind in ('message', 'interview_update', 'assessment_reminder', 'offer_update')),
  body            text not null,
  created_at      timestamptz not null default now(),
  constraint opp_app_msg_len check (char_length(btrim(body)) between 1 and 2000)
);

create index if not exists opp_app_msgs_app_idx
  on public.opportunity_application_messages (application_id, created_at asc);

drop trigger if exists tr_block_suspended_writes on public.opportunity_application_messages;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.opportunity_application_messages
  for each row execute function public.assert_caller_not_suspended();

create table if not exists public.placement_outcomes (
  id               uuid primary key default gen_random_uuid(),
  drive_id         uuid references public.placement_drives(id) on delete set null,
  organization_id  uuid not null references public.organizations(id) on delete cascade,
  college_id       uuid not null references public.colleges(id) on delete restrict,
  opportunity_id   uuid not null references public.opportunities(id) on delete cascade,
  application_id   uuid not null references public.opportunity_applications(id) on delete cascade,
  student_id       uuid not null references public.profiles(id) on delete cascade,
  outcome_status   text not null default 'offer_accepted'
    check (outcome_status in ('selected', 'offer_extended', 'offer_accepted', 'declined', 'joined')),
  compensation_text text,
  recorded_by      uuid references public.profiles(id) on delete set null,
  recorded_at      timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint placement_outcomes_app_uniq unique (application_id)
);

create index if not exists placement_outcomes_college_idx
  on public.placement_outcomes (college_id, outcome_status, recorded_at desc);

drop trigger if exists placement_outcomes_touch on public.placement_outcomes;
create trigger placement_outcomes_touch
  before update on public.placement_outcomes
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- 9. Strict Permission Functions & Hardened RLS Policies
-- ---------------------------------------------------------------------------
create or replace function public.can_access_application(
  p_application_id uuid,
  p_user           uuid default auth.uid()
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
      from public.opportunity_applications a
      join public.opportunities o on o.id = a.opportunity_id
      join public.organizations org on org.id = o.organization_id
      join public.organization_members m on m.org_id = o.organization_id and m.user_id = p_user
      join public.profiles up on up.id = p_user
      where a.id = p_application_id
        and a.status <> 'withdrawn'
        and org.status = 'active'
        and org.verification_status <> 'suspended'
        and m.status = 'active'
        and up.account_status <> 'suspended'
        and (
          m.role in ('owner', 'admin', 'recruiter')
          or (
            m.role = 'reviewer'
            and (
              a.assigned_recruiter_id = p_user
              or exists (
                select 1 from public.opportunity_application_assignments asgn
                where asgn.application_id = a.id and asgn.user_id = p_user
              )
            )
          )
        )
    );
$$;

create or replace function public.can_access_interview(
  p_interview_id uuid,
  p_user         uuid default auth.uid()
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
      from public.opportunity_interviews iv
      join public.opportunity_applications a on a.id = iv.application_id
      join public.organizations org on org.id = iv.organization_id
      join public.organization_members m on m.org_id = iv.organization_id and m.user_id = p_user
      join public.profiles up on up.id = p_user
      where iv.id = p_interview_id
        and a.status <> 'withdrawn'
        and org.status = 'active'
        and org.verification_status <> 'suspended'
        and m.status = 'active'
        and up.account_status <> 'suspended'
        and (
          m.role in ('owner', 'admin', 'recruiter')
          or (
            m.role = 'reviewer'
            and (
              a.assigned_recruiter_id = p_user
              or exists (
                select 1 from public.opportunity_application_assignments asgn
                where asgn.application_id = a.id and asgn.user_id = p_user
              )
            )
          )
          or (
            m.role = 'interviewer'
            and iv.status <> 'cancelled'
            and exists (
              select 1 from public.opportunity_interview_panelists pnl
              where pnl.interview_id = iv.id and pnl.user_id = p_user
            )
          )
        )
    );
$$;

create or replace function public.is_verified_placement_cell_member(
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
      from public.organizations org
      join public.organization_members m on m.org_id = org.id and m.user_id = p_user
      join public.profiles p on p.id = p_user
      where org.id = p_org_id
        and org.org_type = 'placement_cell'
        and org.college_id is not null
        and org.status = 'active'
        and org.verification_status = 'verified'
        and m.status = 'active'
        and m.role in ('owner', 'admin', 'recruiter', 'reviewer')
        and p.account_status <> 'suspended'
    );
$$;

create or replace function public.can_placement_cell_view_application(
  p_org_id         uuid,
  p_application_id uuid,
  p_user           uuid default auth.uid()
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.is_verified_placement_cell_member(p_org_id, p_user)
    and exists (
      select 1
      from public.opportunity_applications a
      join public.opportunities o on o.id = a.opportunity_id
      join public.organizations org on org.id = p_org_id
      join public.profiles stud on stud.id = a.applicant_id
      left join public.placement_drives d on d.id = coalesce(a.placement_drive_id, o.placement_drive_id)
      where a.id = p_application_id
        and stud.college_id = org.college_id
        and (
          o.organization_id = p_org_id
          or (
            d.id is not null
            and d.organization_id = p_org_id
            and d.college_id = org.college_id
            and a.placement_consent_granted = true
          )
        )
    );
$$;

revoke all on function public.can_access_application(uuid, uuid) from public, anon;
revoke all on function public.can_access_interview(uuid, uuid) from public, anon;
revoke all on function public.is_verified_placement_cell_member(uuid, uuid) from public, anon;
revoke all on function public.can_placement_cell_view_application(uuid, uuid, uuid) from public, anon;
grant execute on function public.can_access_application(uuid, uuid) to authenticated;
grant execute on function public.can_access_interview(uuid, uuid) to authenticated;
grant execute on function public.is_verified_placement_cell_member(uuid, uuid) to authenticated;
grant execute on function public.can_placement_cell_view_application(uuid, uuid, uuid) to authenticated;

-- Update SELECT policies on applications, notes, assignments, interviews, feedback, assessments, messages, outcomes
drop policy if exists "opp_applications_select_policy" on public.opportunity_applications;
create policy "opp_applications_select_policy"
  on public.opportunity_applications
  for select
  to authenticated
  using (
    applicant_id = auth.uid()
    or public.can_access_application(id, auth.uid())
    or exists (
      select 1 from public.opportunity_interviews iv
      where iv.application_id = opportunity_applications.id
        and public.can_access_interview(iv.id, auth.uid())
    )
    or (
      placement_consent_granted = true
      and exists (
        select 1 from public.placement_drives d
        where d.id = opportunity_applications.placement_drive_id
          and public.is_verified_placement_cell_member(d.organization_id, auth.uid())
          and public.can_placement_cell_view_application(d.organization_id, opportunity_applications.id, auth.uid())
      )
    )
  );

drop policy if exists "opp_app_notes_select_reviewers" on public.opportunity_application_notes;
create policy "opp_app_notes_select_reviewers"
  on public.opportunity_application_notes
  for select
  to authenticated
  using (
    public.can_access_application(application_id, auth.uid())
  );

drop policy if exists "opp_app_history_select_authorized" on public.opportunity_application_history;
create policy "opp_app_history_select_authorized"
  on public.opportunity_application_history
  for select
  to authenticated
  using (
    public.can_access_application(application_id, auth.uid())
    or (
      action not in ('note_added', 'interview_feedback', 'assigned')
      and exists (
        select 1 from public.opportunity_applications a
        where a.id = opportunity_application_history.application_id
          and a.applicant_id = auth.uid()
      )
    )
  );

drop policy if exists "opp_app_assignments_select_authorized" on public.opportunity_application_assignments;
create policy "opp_app_assignments_select_authorized"
  on public.opportunity_application_assignments
  for select
  to authenticated
  using (
    user_id = auth.uid()
    or public.can_manage_org_careers(organization_id, auth.uid())
  );

alter table public.opportunity_interviews enable row level security;
revoke all on public.opportunity_interviews from public;
revoke insert, update, delete on public.opportunity_interviews from anon, authenticated;
grant select on public.opportunity_interviews to authenticated;

drop policy if exists "opp_interviews_select_authorized" on public.opportunity_interviews;
create policy "opp_interviews_select_authorized"
  on public.opportunity_interviews
  for select
  to authenticated
  using (
    public.can_access_interview(id, auth.uid())
    or exists (
      select 1 from public.opportunity_applications a
      where a.id = opportunity_interviews.application_id and a.applicant_id = auth.uid()
    )
  );

alter table public.opportunity_interview_panelists enable row level security;
revoke all on public.opportunity_interview_panelists from public;
revoke insert, update, delete on public.opportunity_interview_panelists from anon, authenticated;
grant select on public.opportunity_interview_panelists to authenticated;

drop policy if exists "opp_interview_panelists_select" on public.opportunity_interview_panelists;
create policy "opp_interview_panelists_select"
  on public.opportunity_interview_panelists
  for select
  to authenticated
  using (
    user_id = auth.uid()
    or public.can_access_interview(interview_id, auth.uid())
  );

alter table public.opportunity_interview_feedback enable row level security;
revoke all on public.opportunity_interview_feedback from public;
revoke insert, update, delete on public.opportunity_interview_feedback from anon, authenticated;
grant select on public.opportunity_interview_feedback to authenticated;

-- NEVER visible to students / applicants!
drop policy if exists "opp_interview_feedback_select_private" on public.opportunity_interview_feedback;
create policy "opp_interview_feedback_select_private"
  on public.opportunity_interview_feedback
  for select
  to authenticated
  using (
    public.can_manage_org_careers(organization_id, auth.uid())
    or (
      author_id = auth.uid()
      and public.can_access_interview(interview_id, auth.uid())
    )
  );

alter table public.opportunity_assessments enable row level security;
revoke all on public.opportunity_assessments from public;
revoke insert, update, delete on public.opportunity_assessments from anon, authenticated;
grant select on public.opportunity_assessments to authenticated;

drop policy if exists "opp_assessments_select_authorized" on public.opportunity_assessments;
create policy "opp_assessments_select_authorized"
  on public.opportunity_assessments
  for select
  to authenticated
  using (
    public.is_org_member(organization_id)
    or exists (
      select 1 from public.opportunity_applications a
      where a.opportunity_id = opportunity_assessments.opportunity_id
        and a.applicant_id = auth.uid()
    )
  );

alter table public.opportunity_assessment_submissions enable row level security;
revoke all on public.opportunity_assessment_submissions from public;
revoke insert, update, delete on public.opportunity_assessment_submissions from anon, authenticated;
grant select on public.opportunity_assessment_submissions to authenticated;

drop policy if exists "opp_assess_subs_select_authorized" on public.opportunity_assessment_submissions;
create policy "opp_assess_subs_select_authorized"
  on public.opportunity_assessment_submissions
  for select
  to authenticated
  using (
    public.can_access_application(application_id, auth.uid())
    or exists (
      select 1 from public.opportunity_applications a
      where a.id = opportunity_assessment_submissions.application_id
        and a.applicant_id = auth.uid()
    )
  );

alter table public.opportunity_application_messages enable row level security;
revoke all on public.opportunity_application_messages from public;
revoke insert, update, delete on public.opportunity_application_messages from anon, authenticated;
grant select on public.opportunity_application_messages to authenticated;

drop policy if exists "opp_app_msgs_select_authorized" on public.opportunity_application_messages;
create policy "opp_app_msgs_select_authorized"
  on public.opportunity_application_messages
  for select
  to authenticated
  using (
    public.can_access_application(application_id, auth.uid())
    or exists (
      select 1 from public.opportunity_applications a
      where a.id = opportunity_application_messages.application_id
        and a.applicant_id = auth.uid()
    )
  );

alter table public.placement_outcomes enable row level security;
revoke all on public.placement_outcomes from public;
revoke insert, update, delete on public.placement_outcomes from anon, authenticated;
grant select on public.placement_outcomes to authenticated;

drop policy if exists "placement_outcomes_select_scoped" on public.placement_outcomes;
create policy "placement_outcomes_select_scoped"
  on public.placement_outcomes
  for select
  to authenticated
  using (
    student_id = auth.uid()
    or public.can_placement_cell_view_application(organization_id, application_id, auth.uid())
    or exists (
      select 1 from public.opportunities o
      where o.id = placement_outcomes.opportunity_id
        and o.organization_id is not null
        and public.can_manage_org_careers(o.organization_id, auth.uid())
    )
  );

-- Update career-resumes bucket policies so applicants can also store an optional
-- default profile resume at <uid>/profile/<filename> and assigned reviewers,
-- assigned interviewers, and consented placement-cell staff respect strict boundaries
drop policy if exists "career_resumes_insert_applicant" on storage.objects;
create policy "career_resumes_insert_applicant"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'career-resumes'
    and (storage.foldername(storage.objects.name))[1] = auth.uid()::text
    and (
      (storage.foldername(storage.objects.name))[2] = 'profile'
      or (storage.foldername(storage.objects.name))[2] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    )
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
        where a.resume_path = storage.objects.name
          and a.status <> 'withdrawn'
          and (
            public.can_access_application(a.id, auth.uid())
            or exists (
              select 1 from public.opportunity_interviews iv
              where iv.application_id = a.id
                and public.can_access_interview(iv.id, auth.uid())
            )
            or (
              a.placement_consent_granted = true
              and a.placement_drive_id is not null
              and exists (
                select 1 from public.placement_drives d
                where d.id = a.placement_drive_id
                  and public.can_placement_cell_view_application(d.organization_id, a.id, auth.uid())
              )
            )
          )
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 10. Pipeline Configuration & Validated Stage Transition Logic
-- ---------------------------------------------------------------------------
create or replace function public.configure_opportunity_pipeline(
  p_opportunity_id  uuid,
  p_pipeline_stages text[]
)
returns public.opportunities
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_opp public.opportunities%rowtype;
  v_clean text[];
  v_allowed text[] := array[
    'applied', 'screening', 'assessment', 'shortlisted',
    'interview', 'final_interview', 'selected',
    'offer_extended', 'offer_accepted', 'rejected', 'withdrawn'
  ];
  v_item text;
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;

  select * into v_opp from public.opportunities where id = p_opportunity_id for update;
  if not found or v_opp.organization_id is null then
    raise exception 'Organization opportunity not found.' using errcode = 'P0002';
  end if;

  if not public.can_manage_org_careers(v_opp.organization_id, v_uid) then
    raise exception 'Only owners, admins, or recruiters can configure recruitment stages.'
      using errcode = '42501';
  end if;

  select array_agg(lower(btrim(s)))
  into v_clean
  from unnest(coalesce(p_pipeline_stages, '{}')) with ordinality as t(s, ord)
  where nullif(btrim(s), '') is not null;

  if coalesce(array_length(v_clean, 1), 0) < 3 then
    raise exception 'Pipeline must define at least 3 stages.' using errcode = '22023';
  end if;

  foreach v_item in array v_clean loop
    if not (v_item = any(v_allowed)) then
      raise exception 'Unsupported pipeline stage: %', v_item using errcode = '22023';
    end if;
  end loop;

  if not ('applied' = any(v_clean)) then
    v_clean := array['applied'] || v_clean;
  end if;
  if not ('rejected' = any(v_clean)) then
    v_clean := v_clean || array['rejected'];
  end if;
  if not ('withdrawn' = any(v_clean)) then
    v_clean := v_clean || array['withdrawn'];
  end if;

  update public.opportunities
  set pipeline_stages = v_clean
  where id = p_opportunity_id
  returning * into v_opp;

  return v_opp;
end;
$$;

create or replace function public.link_opportunity_placement_drive(
  p_opportunity_id uuid,
  p_drive_id       uuid
)
returns public.opportunities
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_opp public.opportunities%rowtype;
  v_drive public.placement_drives%rowtype;
  v_org public.organizations%rowtype;
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;

  select * into v_opp from public.opportunities where id = p_opportunity_id for update;
  if not found or v_opp.organization_id is null then
    raise exception 'Opportunity not found.' using errcode = 'P0002';
  end if;
  if not public.can_manage_org_careers(v_opp.organization_id, v_uid) then
    raise exception 'Only hiring managers can link placement drives.' using errcode = '42501';
  end if;

  if p_drive_id is not null then
    select * into v_drive from public.placement_drives where id = p_drive_id;
    select * into v_org from public.organizations where id = v_drive.organization_id;
    if not found or v_org.verification_status <> 'verified' or v_org.status <> 'active' then
      raise exception 'Verified placement drive not found.' using errcode = 'P0002';
    end if;
  end if;

  update public.opportunities
  set placement_drive_id = p_drive_id
  where id = p_opportunity_id
  returning * into v_opp;

  return v_opp;
end;
$$;

-- Upgrade apply_to_opportunity to a single non-overloaded signature (trailing default preserves 9-arg callers cleanly)
drop function if exists public.apply_to_opportunity(uuid, text, text, text, text, bigint, text, text, text);
create or replace function public.apply_to_opportunity(
  p_opportunity_id            uuid,
  p_cover_letter              text default '',
  p_resume_path               text default null,
  p_resume_filename           text default null,
  p_resume_mime_type          text default null,
  p_resume_size               bigint default null,
  p_portfolio_url             text default null,
  p_github_url                text default null,
  p_linkedin_url              text default null,
  p_placement_consent_granted boolean default false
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
  v_prof public.profiles%rowtype;
  v_cand public.candidate_career_profiles%rowtype;
  v_college_name text;
  v_dept_name text;
  v_prog_name text;
  v_snapshot jsonb;
  v_resume_path text := nullif(btrim(coalesce(p_resume_path, '')), '');
  v_resume_mime text := lower(nullif(btrim(coalesce(p_resume_mime_type, '')), ''));
  v_cover text := btrim(coalesce(p_cover_letter, ''));
  v_portfolio text := nullif(btrim(coalesce(p_portfolio_url, '')), '');
  v_github text := nullif(btrim(coalesce(p_github_url, '')), '');
  v_linkedin text := nullif(btrim(coalesce(p_linkedin_url, '')), '');
  v_prefix text;
  v_is_resubmit boolean := false;
  v_drive_id uuid;
  v_consent boolean := false;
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

  select * into v_prof from public.profiles where id = v_uid;
  select * into v_cand from public.candidate_career_profiles where user_id = v_uid;

  if v_resume_path is null and v_cand.default_resume_path is not null then
    v_resume_path := v_cand.default_resume_path;
    v_resume_mime := v_cand.default_resume_mime_type;
    p_resume_filename := coalesce(nullif(btrim(coalesce(p_resume_filename, '')), ''), v_cand.default_resume_filename);
    p_resume_size := coalesce(p_resume_size, v_cand.default_resume_size_bytes);
  end if;

  if v_resume_path is not null then
    v_prefix := v_uid::text || '/' || p_opportunity_id::text || '/';
    -- Also allow candidate's own default resume folder <uid>/profile/
    if not (
      starts_with(v_resume_path, v_prefix)
      or starts_with(v_resume_path, v_uid::text || '/profile/')
    )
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

  if v_cand.user_id is not null then
    if coalesce(v_cand.share_links, true) then
      v_portfolio := coalesce(v_portfolio, v_cand.default_portfolio_url);
      v_github := coalesce(v_github, v_cand.default_github_url);
      v_linkedin := coalesce(v_linkedin, v_cand.default_linkedin_url);
    end if;
  end if;

  select c.name into v_college_name from public.colleges c where c.id = v_prof.college_id;
  select d.name into v_dept_name from public.departments d where d.id = v_prof.department_id;
  select ap.name into v_prog_name from public.academic_programs ap where ap.id = v_prof.academic_program_id;

  v_snapshot := jsonb_strip_nulls(jsonb_build_object(
    'headline', nullif(coalesce(v_cand.headline, ''), ''),
    'skills', coalesce(to_jsonb(v_cand.skills), '[]'::jsonb),
    'education', case when coalesce(v_cand.share_education, true) then jsonb_strip_nulls(jsonb_build_object(
      'college', v_college_name,
      'program', coalesce(v_prog_name, v_prof.course),
      'department', case when coalesce(v_cand.share_department, true) then coalesce(v_dept_name, v_prof.department) else null end,
      'graduation_year', case when coalesce(v_cand.share_graduation_year, true) then v_prof.year_of_study::integer else null end
    )) else null end,
    'projects', case when coalesce(v_cand.share_projects, true) then coalesce(v_cand.projects, '[]'::jsonb) else '[]'::jsonb end,
    'experience', case when coalesce(v_cand.share_experience, true) then coalesce(v_cand.experience, '[]'::jsonb) else '[]'::jsonb end
  ));

  v_drive_id := v_opp.placement_drive_id;
  if v_org.org_type = 'placement_cell' then
    v_consent := true;
  elsif v_drive_id is not null then
    v_consent := coalesce(p_placement_consent_granted, false);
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
        placement_drive_id = v_drive_id,
        placement_consent_granted = v_consent,
        candidate_profile_snapshot = v_snapshot,
        status_reason = null,
        submitted_at = now()
    where id = v_existing.id
    returning * into v_app;
  else
    insert into public.opportunity_applications (
      opportunity_id, applicant_id, status, cover_letter,
      resume_path, resume_filename, resume_mime_type, resume_size_bytes,
      portfolio_url, github_url, linkedin_url,
      placement_drive_id, placement_consent_granted, candidate_profile_snapshot
    )
    values (
      p_opportunity_id, v_uid, 'submitted', v_cover,
      v_resume_path, nullif(btrim(coalesce(p_resume_filename, '')), ''), v_resume_mime, p_resume_size,
      v_portfolio, v_github, v_linkedin,
      v_drive_id, v_consent, v_snapshot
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

  perform public.create_notification(
    v_uid,
    case when v_opp.created_by is distinct from v_uid then v_opp.created_by else null end,
    'opportunity_application_received',
    'opportunity',
    v_opp.id,
    jsonb_build_object(
      'opportunity_title', v_opp.title,
      'opportunity_slug', v_opp.slug,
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
        'opportunity_slug', v_opp.slug,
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

-- Validate transitions + support configurable stages, offers, and notifications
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
  v_role text;
  v_prev text;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_int_notes text := nullif(btrim(coalesce(p_interview_notes, '')), '');
  v_allowed_next text[];
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;

  if v_next not in (
    'submitted', 'under_review', 'applied', 'screening', 'assessment',
    'shortlisted', 'interview', 'final_interview',
    'selected', 'offer_extended', 'offer_accepted', 'rejected'
  ) then
    raise exception 'Invalid application status.' using errcode = '22023';
  end if;

  select * into v_app from public.opportunity_applications where id = p_application_id for update;
  if not found then
    raise exception 'Application not found.' using errcode = 'P0002';
  end if;
  if v_app.status = 'withdrawn' then
    raise exception 'Applicant withdrew this application.' using errcode = '22023';
  end if;
  if not public.can_access_application(p_application_id, v_uid) then
    raise exception 'Only authorized hiring team members assigned to this candidate can update application status.'
      using errcode = '42501';
  end if;

  select * into v_opp from public.opportunities where id = v_app.opportunity_id;
  select * into v_org from public.organizations where id = v_opp.organization_id;
  select m.role into v_role
  from public.organization_members m
  where m.org_id = v_opp.organization_id and m.user_id = v_uid and m.status = 'active';

  v_prev := v_app.status;

  if v_role = 'reviewer' and v_next in ('selected', 'offer_extended', 'offer_accepted') then
    raise exception 'Only owners, admins, or recruiters can finalize offers or selections.'
      using errcode = '42501';
  end if;

  -- Legal state transition enforcement
  if v_prev = 'offer_accepted' and v_role not in ('owner', 'admin') and v_next <> v_prev then
    raise exception 'Accepted offers can only be amended by an organization owner or admin.'
      using errcode = '42501';
  end if;
  if v_prev = 'rejected' and v_next <> 'rejected' then
    if v_role not in ('owner', 'admin', 'recruiter') or v_reason is null then
      raise exception 'Reopening a rejected application requires an owner, admin, or recruiter and a reason.'
        using errcode = '22023';
    end if;
  end if;
  if v_prev <> v_next and v_next in ('offer_extended', 'offer_accepted') then
    v_allowed_next := array['shortlisted', 'interview', 'final_interview', 'selected', 'offer_extended'];
    if not (v_prev = any(v_allowed_next)) and v_role not in ('owner', 'admin') then
      raise exception 'Candidate must pass screening or selection stages before extending an offer.'
        using errcode = '22023';
    end if;
  end if;

  -- Validate custom opportunity stages when configured (allowing standard aliases)
  if v_next not in ('submitted', 'under_review', 'applied', 'rejected')
     and v_opp.pipeline_stages is not null
     and not (v_next = any(v_opp.pipeline_stages)) then
    raise exception 'Stage % is not enabled in this opportunity pipeline configuration.', v_next
      using errcode = '22023';
  end if;

  update public.opportunity_applications
  set status = v_next,
      status_reason = coalesce(v_reason, status_reason),
      interview_at = coalesce(p_interview_at, interview_at),
      interview_notes = coalesce(v_int_notes, interview_notes),
      last_stage_changed_by = v_uid,
      last_stage_changed_at = now(),
      offer_extended_at = case when v_next = 'offer_extended' and offer_extended_at is null then now() else offer_extended_at end,
      offer_accepted_at = case when v_next = 'offer_accepted' and offer_accepted_at is null then now() else offer_accepted_at end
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
    case when p_interview_at is not null or v_next in ('interview', 'final_interview') then 'interview_scheduled' else 'status_changed' end,
    v_prev,
    v_next,
    coalesce(v_reason, v_int_notes)
  );

  if v_next in ('screening', 'assessment', 'shortlisted', 'interview', 'final_interview', 'selected', 'offer_extended', 'offer_accepted', 'rejected') then
    perform public.create_notification(
      v_app.applicant_id,
      v_uid,
      'opportunity_status_updated',
      'opportunity',
      v_opp.id,
      jsonb_build_object(
        'status', v_next,
        'new_status', v_next,
        'opportunity_title', v_opp.title,
        'opportunity_slug', v_opp.slug,
        'organization_name', coalesce(v_org.name, v_opp.organization),
        'application_id', v_app.id
      )
    );
  end if;

  return v_app;
end;
$$;

create or replace function public.respond_to_job_offer(
  p_application_id uuid,
  p_accept         boolean,
  p_note           text default null
)
returns public.opportunity_applications
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_app public.opportunity_applications%rowtype;
  v_opp public.opportunities%rowtype;
  v_org public.organizations%rowtype;
  v_next text := case when p_accept then 'offer_accepted' else 'withdrawn' end;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;

  select * into v_app
  from public.opportunity_applications
  where id = p_application_id and applicant_id = v_uid
  for update;

  if not found then
    raise exception 'Application not found.' using errcode = 'P0002';
  end if;
  if v_app.status not in ('selected', 'offer_extended') then
    raise exception 'No active offer is awaiting your response.' using errcode = '22023';
  end if;

  select * into v_opp from public.opportunities where id = v_app.opportunity_id;
  select * into v_org from public.organizations where id = v_opp.organization_id;

  update public.opportunity_applications
  set status = v_next,
      offer_accepted_at = case when p_accept then now() else offer_accepted_at end,
      status_reason = coalesce(v_note, status_reason)
  where id = p_application_id
  returning * into v_app;

  insert into public.opportunity_application_history (
    application_id, organization_id, actor_id, actor_kind, action, previous_status, new_status, details
  )
  values (
    v_app.id, v_opp.organization_id, v_uid, 'applicant',
    case when p_accept then 'offer_accepted' else 'withdrawn' end,
    'offer_extended',
    v_next,
    v_note
  );

  if v_opp.organization_id is not null then
    perform public.create_notification(
      m.user_id,
      v_uid,
      'opportunity_status_updated',
      'opportunity',
      v_opp.id,
      jsonb_build_object(
        'new_status', v_next,
        'opportunity_title', v_opp.title,
        'opportunity_slug', v_opp.slug,
        'organization_name', coalesce(v_org.name, v_opp.organization),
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
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;

  select * into v_app
  from public.opportunity_applications
  where id = p_application_id and applicant_id = v_uid
  for update;

  if not found then
    raise exception 'Application not found.' using errcode = 'P0002';
  end if;
  if v_app.status in ('selected', 'offer_accepted', 'rejected', 'withdrawn') then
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

-- ---------------------------------------------------------------------------
-- 11. Assignment, Team Collaboration & Updated ATS Queries
-- ---------------------------------------------------------------------------
create or replace function public.assign_application_member(
  p_application_id  uuid,
  p_target_user_id  uuid,
  p_assignment_role text default 'reviewer',
  p_remove          boolean default false
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_role text := lower(btrim(coalesce(p_assignment_role, 'reviewer')));
  v_app public.opportunity_applications%rowtype;
  v_opp public.opportunities%rowtype;
  v_org public.organizations%rowtype;
  v_target_role text;
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;
  if v_role not in ('recruiter', 'reviewer') then
    raise exception 'Assignment role must be recruiter or reviewer.' using errcode = '22023';
  end if;

  select * into v_app from public.opportunity_applications where id = p_application_id for update;
  if not found or v_app.status = 'withdrawn' then
    raise exception 'Active application not found.' using errcode = 'P0002';
  end if;

  select * into v_opp from public.opportunities where id = v_app.opportunity_id;
  if not public.can_manage_org_careers(v_opp.organization_id, v_uid) then
    raise exception 'Only owners, admins, or recruiters can assign hiring team members.'
      using errcode = '42501';
  end if;

  select * into v_org from public.organizations where id = v_opp.organization_id;

  if p_remove then
    delete from public.opportunity_application_assignments
    where application_id = p_application_id
      and user_id = p_target_user_id
      and assignment_role = v_role;
    if v_role = 'recruiter' and v_app.assigned_recruiter_id = p_target_user_id then
      update public.opportunity_applications set assigned_recruiter_id = null where id = p_application_id;
    end if;
    return true;
  end if;

  select m.role into v_target_role
  from public.organization_members m
  where m.org_id = v_opp.organization_id
    and m.user_id = p_target_user_id
    and m.status = 'active';
  if v_target_role is null or v_target_role not in ('owner', 'admin', 'recruiter', 'reviewer') then
    raise exception 'Assignee must be an active owner, admin, recruiter, or reviewer in this organization.'
      using errcode = '22023';
  end if;

  insert into public.opportunity_application_assignments (
    application_id, organization_id, user_id, assignment_role, assigned_by
  )
  values (p_application_id, v_opp.organization_id, p_target_user_id, v_role, v_uid)
  on conflict (application_id, user_id, assignment_role) do nothing;

  if v_role = 'recruiter' then
    update public.opportunity_applications
    set assigned_recruiter_id = p_target_user_id
    where id = p_application_id;
  end if;

  insert into public.opportunity_application_history (
    application_id, organization_id, actor_id, actor_kind, action, details
  )
  values (
    p_application_id, v_opp.organization_id, v_uid, 'reviewer', 'assigned',
    'Assigned as ' || v_role
  );

  perform public.create_notification(
    p_target_user_id,
    v_uid,
    'opportunity_assigned',
    'opportunity',
    v_opp.id,
    jsonb_build_object(
      'opportunity_title', v_opp.title,
      'opportunity_slug', v_opp.slug,
      'organization_name', v_org.name,
      'application_id', v_app.id
    )
  );

  return true;
end;
$$;

-- Tighten list_org_applications & get_org_application_details to respect reviewer scope!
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
    and public.can_access_application(a.id, v_uid)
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
  v_assignments jsonb;
  v_interviews jsonb;
  v_assessments jsonb;
  v_messages jsonb;
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;

  if not public.can_access_application(p_application_id, v_uid) then
    raise exception 'Only authorized hiring team members assigned to this candidate can inspect candidate details.'
      using errcode = '42501';
  end if;

  select
    a.*,
    o.title as opportunity_title,
    o.organization_id,
    o.opportunity_type,
    o.pipeline_stages,
    p.display_name as applicant_name,
    p.username as applicant_username,
    p.avatar_url as applicant_avatar,
    p.bio as applicant_bio,
    case when coalesce((a.candidate_profile_snapshot->>'education') is not null, true)
         then coalesce(a.candidate_profile_snapshot->'education'->>'program', p.course) else null end as applicant_course,
    a.candidate_profile_snapshot->'education'->>'department' as applicant_department,
    (a.candidate_profile_snapshot->'education'->>'graduation_year')::integer as applicant_graduation_year,
    coalesce(a.candidate_profile_snapshot->'education'->>'college', c.name) as applicant_college_name
  into v_row
  from public.opportunity_applications a
  join public.opportunities o on o.id = a.opportunity_id
  join public.profiles p on p.id = a.applicant_id
  left join public.colleges c on c.id = p.college_id
  where a.id = p_application_id;

  select coalesce(jsonb_agg(to_jsonb(n_sub)), '[]'::jsonb)
  into v_notes
  from (
    select n.id, n.author_id, ap.display_name as author_name, ap.username as author_username, n.note_type, n.note, n.created_at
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

  select coalesce(jsonb_agg(to_jsonb(a_sub)), '[]'::jsonb)
  into v_assignments
  from (
    select asgn.id, asgn.user_id, asgn.assignment_role, ap.display_name as full_name, ap.username, ap.avatar_url, asgn.created_at
    from public.opportunity_application_assignments asgn
    join public.profiles ap on ap.id = asgn.user_id
    where asgn.application_id = p_application_id
    order by asgn.created_at asc
  ) a_sub;

  select coalesce(jsonb_agg(to_jsonb(iv_sub)), '[]'::jsonb)
  into v_interviews
  from (
    select iv.*,
      (
        select coalesce(jsonb_agg(jsonb_build_object('user_id', pnl.user_id, 'full_name', pp.display_name, 'username', pp.username)), '[]'::jsonb)
        from public.opportunity_interview_panelists pnl
        join public.profiles pp on pp.id = pnl.user_id
        where pnl.interview_id = iv.id
      ) as panelists
    from public.opportunity_interviews iv
    where iv.application_id = p_application_id
    order by iv.round_number asc, iv.scheduled_at desc
  ) iv_sub;

  select coalesce(jsonb_agg(to_jsonb(as_sub)), '[]'::jsonb)
  into v_assessments
  from (
    select sub.*, ass.title as assessment_title, ass.assessment_type, ass.external_url, ass.deadline
    from public.opportunity_assessment_submissions sub
    join public.opportunity_assessments ass on ass.id = sub.assessment_id
    where sub.application_id = p_application_id
    order by ass.created_at desc
  ) as_sub;

  select coalesce(jsonb_agg(to_jsonb(m_sub)), '[]'::jsonb)
  into v_messages
  from (
    select m.id, m.sender_id, m.sender_role, m.sender_label, m.message_kind, m.body, m.created_at
    from public.opportunity_application_messages m
    where m.application_id = p_application_id
    order by m.created_at asc
  ) m_sub;

  return jsonb_build_object(
    'application', to_jsonb(v_row),
    'notes', v_notes,
    'history', v_history,
    'assignments', v_assignments,
    'interviews', v_interviews,
    'assessments', v_assessments,
    'messages', v_messages
  );
end;
$$;

drop function if exists public.add_application_private_note(uuid, text);
create or replace function public.add_application_private_note(
  p_application_id uuid,
  p_note           text,
  p_note_type      text default 'general'
)
returns public.opportunity_application_notes
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_clean text := btrim(coalesce(p_note, ''));
  v_type text := lower(btrim(coalesce(p_note_type, 'general')));
  v_app public.opportunity_applications%rowtype;
  v_opp public.opportunities%rowtype;
  v_note public.opportunity_application_notes%rowtype;
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;
  if char_length(v_clean) not between 1 and 2000 then
    raise exception 'Private note must be between 1 and 2000 characters.' using errcode = '22023';
  end if;
  if v_type not in ('general', 'evaluation', 'screening', 'team_activity') then
    raise exception 'Invalid note type.' using errcode = '22023';
  end if;

  select * into v_app from public.opportunity_applications where id = p_application_id;
  if not found then
    raise exception 'Application not found.' using errcode = 'P0002';
  end if;
  select * into v_opp from public.opportunities where id = v_app.opportunity_id;
  if not public.can_access_application(p_application_id, v_uid) then
    raise exception 'Only authorized assigned reviewers or recruiters can add private notes.'
      using errcode = '42501';
  end if;

  insert into public.opportunity_application_notes (
    application_id, organization_id, author_id, note_type, note
  )
  values (
    p_application_id, v_opp.organization_id, v_uid, v_type, v_clean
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
-- 12. Interview Scheduling, Panelists & Private Feedback RPCs
-- ---------------------------------------------------------------------------
create or replace function public.schedule_opportunity_interview(
  p_application_id         uuid,
  p_round_number           integer default 1,
  p_round_name             text default 'Interview Round 1',
  p_scheduled_at           timestamptz default null,
  p_duration_minutes       integer default 45,
  p_timezone_name          text default 'Asia/Kolkata',
  p_interview_mode         text default 'online',
  p_meeting_url            text default null,
  p_venue                  text default null,
  p_candidate_instructions text default '',
  p_panelist_ids           uuid[] default '{}'
)
returns public.opportunity_interviews
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_app public.opportunity_applications%rowtype;
  v_opp public.opportunities%rowtype;
  v_org public.organizations%rowtype;
  v_iv public.opportunity_interviews%rowtype;
  v_mode text := lower(btrim(coalesce(p_interview_mode, 'online')));
  v_url text := nullif(btrim(coalesce(p_meeting_url, '')), '');
  v_pid uuid;
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;
  if p_scheduled_at is null then
    raise exception 'Interview date and time are required.' using errcode = '22023';
  end if;
  if v_mode not in ('online', 'in_person') then
    raise exception 'Interview mode must be online or in_person.' using errcode = '22023';
  end if;
  if v_mode = 'online' and v_url is not null and v_url !~* '^https?://[^\s]+$' then
    raise exception 'Meeting URL must start with http:// or https://.' using errcode = '22023';
  end if;

  select * into v_app from public.opportunity_applications where id = p_application_id for update;
  if not found or v_app.status = 'withdrawn' then
    raise exception 'Active application not found.' using errcode = 'P0002';
  end if;
  select * into v_opp from public.opportunities where id = v_app.opportunity_id;
  if not public.can_manage_org_careers(v_opp.organization_id, v_uid) then
    raise exception 'Only owners, admins, or recruiters can schedule interviews.' using errcode = '42501';
  end if;
  select * into v_org from public.organizations where id = v_opp.organization_id;

  insert into public.opportunity_interviews (
    application_id, opportunity_id, organization_id, round_number, round_name,
    scheduled_at, duration_minutes, timezone_name, interview_mode,
    meeting_url, venue, candidate_instructions, status, created_by
  )
  values (
    p_application_id, v_opp.id, v_opp.organization_id, greatest(1, coalesce(p_round_number, 1)),
    btrim(coalesce(p_round_name, 'Interview')), p_scheduled_at, least(480, greatest(10, coalesce(p_duration_minutes, 45))),
    coalesce(nullif(btrim(p_timezone_name), ''), 'Asia/Kolkata'), v_mode,
    v_url, nullif(btrim(coalesce(p_venue, '')), ''), btrim(coalesce(p_candidate_instructions, '')),
    'scheduled', v_uid
  )
  returning * into v_iv;

  foreach v_pid in array coalesce(p_panelist_ids, '{}') loop
    if exists (
      select 1 from public.organization_members m
      where m.org_id = v_opp.organization_id
        and m.user_id = v_pid
        and m.status = 'active'
        and m.role in ('owner', 'admin', 'recruiter', 'reviewer', 'interviewer')
    ) then
      insert into public.opportunity_interview_panelists (interview_id, user_id, organization_id, assigned_by)
      values (v_iv.id, v_pid, v_opp.organization_id, v_uid)
      on conflict do nothing;

      if v_pid <> v_uid then
        perform public.create_notification(
          v_pid, v_uid, 'opportunity_interview_assigned', 'opportunity', v_opp.id,
          jsonb_build_object(
            'opportunity_title', v_opp.title,
            'opportunity_slug', v_opp.slug,
            'round_name', v_iv.round_name,
            'scheduled_at', v_iv.scheduled_at,
            'interview_id', v_iv.id
          )
        );
      end if;
    end if;
  end loop;

  if v_app.status in ('submitted', 'applied', 'under_review', 'screening', 'assessment', 'shortlisted') then
    update public.opportunity_applications
    set status = 'interview',
        interview_at = v_iv.scheduled_at,
        interview_notes = nullif(v_iv.candidate_instructions, ''),
        last_stage_changed_by = v_uid,
        last_stage_changed_at = now()
    where id = v_app.id;
  end if;

  insert into public.opportunity_application_history (
    application_id, organization_id, actor_id, actor_kind, action, previous_status, new_status, details
  )
  values (
    v_app.id, v_opp.organization_id, v_uid, 'reviewer', 'interview_scheduled',
    v_app.status, 'interview', v_iv.round_name || ' scheduled'
  );

  perform public.create_notification(
    v_app.applicant_id, v_uid, 'opportunity_interview_scheduled', 'opportunity', v_opp.id,
    jsonb_build_object(
      'opportunity_title', v_opp.title,
      'opportunity_slug', v_opp.slug,
      'organization_name', v_org.name,
      'round_name', v_iv.round_name,
      'scheduled_at', v_iv.scheduled_at,
      'interview_id', v_iv.id
    )
  );

  return v_iv;
end;
$$;

create or replace function public.update_opportunity_interview(
  p_interview_id           uuid,
  p_status                 text default null,
  p_outcome                text default null,
  p_scheduled_at           timestamptz default null,
  p_meeting_url            text default null,
  p_venue                  text default null,
  p_candidate_instructions text default null
)
returns public.opportunity_interviews
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_iv public.opportunity_interviews%rowtype;
  v_opp public.opportunities%rowtype;
  v_app public.opportunity_applications%rowtype;
  v_next_status text := coalesce(nullif(lower(btrim(coalesce(p_status, ''))), ''), null);
  v_next_outcome text := coalesce(nullif(lower(btrim(coalesce(p_outcome, ''))), ''), null);
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;

  select * into v_iv from public.opportunity_interviews where id = p_interview_id for update;
  if not found then
    raise exception 'Interview not found.' using errcode = 'P0002';
  end if;
  if not public.can_manage_org_careers(v_iv.organization_id, v_uid) then
    raise exception 'Only owners, admins, or recruiters can modify interview schedules.'
      using errcode = '42501';
  end if;

  if v_next_status is not null and v_next_status not in ('scheduled', 'rescheduled', 'completed', 'cancelled') then
    raise exception 'Invalid interview status.' using errcode = '22023';
  end if;
  if v_next_outcome is not null and v_next_outcome not in ('pending', 'pass', 'hold', 'fail') then
    raise exception 'Invalid interview outcome.' using errcode = '22023';
  end if;
  if p_meeting_url is not null and btrim(p_meeting_url) <> '' and btrim(p_meeting_url) !~* '^https?://[^\s]+$' then
    raise exception 'Meeting URL must start with http:// or https://.' using errcode = '22023';
  end if;

  update public.opportunity_interviews
  set status = coalesce(v_next_status, status),
      outcome = coalesce(v_next_outcome, outcome),
      scheduled_at = coalesce(p_scheduled_at, scheduled_at),
      meeting_url = coalesce(nullif(btrim(p_meeting_url), ''), meeting_url),
      venue = coalesce(nullif(btrim(p_venue), ''), venue),
      candidate_instructions = coalesce(p_candidate_instructions, candidate_instructions),
      updated_by = v_uid
  where id = p_interview_id
  returning * into v_iv;

  select * into v_opp from public.opportunities where id = v_iv.opportunity_id;
  select * into v_app from public.opportunity_applications where id = v_iv.application_id;

  insert into public.opportunity_application_history (
    application_id, organization_id, actor_id, actor_kind, action, details
  )
  values (
    v_app.id, v_iv.organization_id, v_uid, 'reviewer', 'interview_updated',
    v_iv.round_name || ' (' || v_iv.status || ')'
  );

  perform public.create_notification(
    v_app.applicant_id, v_uid, 'opportunity_interview_scheduled', 'opportunity', v_opp.id,
    jsonb_build_object(
      'opportunity_title', v_opp.title,
      'opportunity_slug', v_opp.slug,
      'round_name', v_iv.round_name,
      'status', v_iv.status,
      'scheduled_at', v_iv.scheduled_at,
      'interview_id', v_iv.id
    )
  );

  return v_iv;
end;
$$;

create or replace function public.submit_interview_feedback(
  p_interview_id   uuid,
  p_recommendation text,
  p_summary        text,
  p_strengths      text default '',
  p_concerns       text default ''
)
returns public.opportunity_interview_feedback
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_iv public.opportunity_interviews%rowtype;
  v_rec text := lower(btrim(coalesce(p_recommendation, '')));
  v_fb public.opportunity_interview_feedback%rowtype;
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;
  if not public.can_access_interview(p_interview_id, v_uid) then
    raise exception 'Only assigned interviewers or hiring managers can submit interview feedback.'
      using errcode = '42501';
  end if;
  if v_rec not in ('strong_yes', 'yes', 'mixed', 'no', 'strong_no') then
    raise exception 'Invalid interview recommendation.' using errcode = '22023';
  end if;
  if char_length(btrim(coalesce(p_summary, ''))) not between 2 and 3000 then
    raise exception 'Feedback summary must be 2–3000 characters.' using errcode = '22023';
  end if;

  select * into v_iv from public.opportunity_interviews where id = p_interview_id;

  insert into public.opportunity_interview_feedback (
    interview_id, application_id, organization_id, author_id, recommendation, strengths, concerns, summary
  )
  values (
    v_iv.id, v_iv.application_id, v_iv.organization_id, v_uid,
    v_rec, btrim(coalesce(p_strengths, '')), btrim(coalesce(p_concerns, '')), btrim(p_summary)
  )
  on conflict (interview_id, author_id) do update
    set recommendation = excluded.recommendation,
        strengths = excluded.strengths,
        concerns = excluded.concerns,
        summary = excluded.summary
  returning * into v_fb;

  insert into public.opportunity_application_history (
    application_id, organization_id, actor_id, actor_kind, action, details
  )
  values (
    v_iv.application_id, v_iv.organization_id, v_uid, 'reviewer', 'interview_feedback', v_iv.round_name
  );

  return v_fb;
end;
$$;

create or replace function public.list_my_student_interviews()
returns table (
  interview_id           uuid,
  application_id         uuid,
  opportunity_id         uuid,
  opportunity_slug       text,
  opportunity_title      text,
  organization_name      text,
  round_number           integer,
  round_name             text,
  scheduled_at           timestamptz,
  duration_minutes       integer,
  timezone_name          text,
  interview_mode         text,
  meeting_url            text,
  venue                  text,
  candidate_instructions text,
  status                 text
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    iv.id as interview_id,
    iv.application_id,
    iv.opportunity_id,
    o.slug as opportunity_slug,
    o.title as opportunity_title,
    org.name as organization_name,
    iv.round_number,
    iv.round_name,
    iv.scheduled_at,
    iv.duration_minutes,
    iv.timezone_name,
    iv.interview_mode,
    iv.meeting_url,
    iv.venue,
    iv.candidate_instructions,
    iv.status
  from public.opportunity_interviews iv
  join public.opportunity_applications a on a.id = iv.application_id
  join public.opportunities o on o.id = iv.opportunity_id
  join public.organizations org on org.id = iv.organization_id
  where a.applicant_id = auth.uid()
  order by iv.scheduled_at asc;
$$;

create or replace function public.list_my_assigned_interviews(p_org_id uuid)
returns table (
  interview_id           uuid,
  application_id         uuid,
  opportunity_id         uuid,
  opportunity_title      text,
  applicant_id           uuid,
  applicant_name         text,
  applicant_username     text,
  resume_path            text,
  resume_filename        text,
  round_number           integer,
  round_name             text,
  scheduled_at           timestamptz,
  duration_minutes       integer,
  timezone_name          text,
  interview_mode         text,
  meeting_url            text,
  venue                  text,
  status                 text,
  outcome                text,
  my_recommendation      text,
  my_feedback_summary    text
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    iv.id as interview_id,
    iv.application_id,
    iv.opportunity_id,
    o.title as opportunity_title,
    a.applicant_id,
    p.display_name as applicant_name,
    p.username as applicant_username,
    a.resume_path,
    a.resume_filename,
    iv.round_number,
    iv.round_name,
    iv.scheduled_at,
    iv.duration_minutes,
    iv.timezone_name,
    iv.interview_mode,
    iv.meeting_url,
    iv.venue,
    iv.status,
    iv.outcome,
    fb.recommendation as my_recommendation,
    fb.summary as my_feedback_summary
  from public.opportunity_interviews iv
  join public.opportunity_applications a on a.id = iv.application_id
  join public.opportunities o on o.id = iv.opportunity_id
  join public.profiles p on p.id = a.applicant_id
  left join public.opportunity_interview_feedback fb
    on fb.interview_id = iv.id and fb.author_id = auth.uid()
  where iv.organization_id = p_org_id
    and public.can_access_interview(iv.id, auth.uid())
  order by iv.scheduled_at asc;
$$;

-- ---------------------------------------------------------------------------
-- 13. Assessments & Screening RPCs
-- ---------------------------------------------------------------------------
create or replace function public.create_opportunity_assessment(
  p_opportunity_id  uuid,
  p_title           text,
  p_description     text default '',
  p_instructions    text default '',
  p_assessment_type text default 'case_study',
  p_external_url    text default null,
  p_deadline        timestamptz default null,
  p_is_required     boolean default true
)
returns public.opportunity_assessments
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_opp public.opportunities%rowtype;
  v_type text := lower(btrim(coalesce(p_assessment_type, 'case_study')));
  v_url text := nullif(btrim(coalesce(p_external_url, '')), '');
  v_row public.opportunity_assessments%rowtype;
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;
  select * into v_opp from public.opportunities where id = p_opportunity_id;
  if not found or not public.can_manage_org_careers(v_opp.organization_id, v_uid) then
    raise exception 'Only hiring managers can create assessments.' using errcode = '42501';
  end if;
  if v_type not in ('coding', 'case_study', 'design', 'aptitude', 'portfolio_review', 'other') then
    raise exception 'Invalid assessment type.' using errcode = '22023';
  end if;
  if v_url is not null and v_url !~* '^https?://[^\s]+$' then
    raise exception 'External assessment URL must start with http:// or https://.' using errcode = '22023';
  end if;

  insert into public.opportunity_assessments (
    opportunity_id, organization_id, title, description, instructions,
    assessment_type, external_url, deadline, is_required, created_by
  )
  values (
    p_opportunity_id, v_opp.organization_id, btrim(p_title), btrim(coalesce(p_description, '')),
    btrim(coalesce(p_instructions, '')), v_type, v_url, p_deadline, coalesce(p_is_required, true), v_uid
  )
  returning * into v_row;

  return v_row;
end;
$$;

create or replace function public.assign_assessment_to_application(
  p_assessment_id  uuid,
  p_application_id uuid
)
returns public.opportunity_assessment_submissions
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_ass public.opportunity_assessments%rowtype;
  v_app public.opportunity_applications%rowtype;
  v_opp public.opportunities%rowtype;
  v_sub public.opportunity_assessment_submissions%rowtype;
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;
  select * into v_ass from public.opportunity_assessments where id = p_assessment_id;
  select * into v_app from public.opportunity_applications where id = p_application_id;
  if v_ass.id is null or v_app.id is null or v_app.opportunity_id <> v_ass.opportunity_id or v_app.status = 'withdrawn' then
    raise exception 'Assessment or active application mismatch.' using errcode = '22023';
  end if;
  if not public.can_access_application(p_application_id, v_uid) then
    raise exception 'Unauthorized to assign assessment.' using errcode = '42501';
  end if;

  select * into v_opp from public.opportunities where id = v_ass.opportunity_id;

  insert into public.opportunity_assessment_submissions (
    assessment_id, application_id, organization_id, submission_status
  )
  values (p_assessment_id, p_application_id, v_ass.organization_id, 'pending')
  on conflict (assessment_id, application_id) do update set updated_at = now()
  returning * into v_sub;

  insert into public.opportunity_application_history (
    application_id, organization_id, actor_id, actor_kind, action, details
  )
  values (
    p_application_id, v_ass.organization_id, v_uid, 'reviewer', 'assessment_assigned', v_ass.title
  );

  perform public.create_notification(
    v_app.applicant_id, v_uid, 'opportunity_assessment_assigned', 'opportunity', v_opp.id,
    jsonb_build_object(
      'opportunity_title', v_opp.title,
      'opportunity_slug', v_opp.slug,
      'assessment_title', v_ass.title,
      'deadline', v_ass.deadline
    )
  );

  return v_sub;
end;
$$;

create or replace function public.submit_candidate_assessment(
  p_submission_id   uuid,
  p_candidate_notes text default '',
  p_submission_url  text default null
)
returns public.opportunity_assessment_submissions
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_sub public.opportunity_assessment_submissions%rowtype;
  v_ass public.opportunity_assessments%rowtype;
  v_app public.opportunity_applications%rowtype;
  v_url text := nullif(btrim(coalesce(p_submission_url, '')), '');
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;
  select * into v_sub from public.opportunity_assessment_submissions where id = p_submission_id for update;
  if not found then
    raise exception 'Assessment task not found.' using errcode = 'P0002';
  end if;
  select * into v_app from public.opportunity_applications where id = v_sub.application_id;
  if v_app.applicant_id <> v_uid or v_app.status = 'withdrawn' then
    raise exception 'You cannot submit this assessment.' using errcode = '42501';
  end if;
  select * into v_ass from public.opportunity_assessments where id = v_sub.assessment_id;
  if v_ass.deadline is not null and v_ass.deadline < now() then
    raise exception 'Assessment submission deadline has passed.' using errcode = '22023';
  end if;
  if v_url is not null and v_url !~* '^https?://[^\s]+$' then
    raise exception 'Submission link must start with http:// or https://.' using errcode = '22023';
  end if;

  update public.opportunity_assessment_submissions
  set submission_status = 'submitted',
      candidate_notes = btrim(coalesce(p_candidate_notes, '')),
      submission_url = v_url,
      submitted_at = now()
  where id = p_submission_id
  returning * into v_sub;

  insert into public.opportunity_application_history (
    application_id, organization_id, actor_id, actor_kind, action, details
  )
  values (
    v_app.id, v_sub.organization_id, v_uid, 'applicant', 'assessment_submitted', v_ass.title
  );

  return v_sub;
end;
$$;

create or replace function public.review_assessment_submission(
  p_submission_id     uuid,
  p_review_result     text,
  p_score_label       text default null,
  p_reviewer_feedback text default null,
  p_release_feedback  boolean default false
)
returns public.opportunity_assessment_submissions
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_res text := lower(btrim(coalesce(p_review_result, '')));
  v_sub public.opportunity_assessment_submissions%rowtype;
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;
  if v_res not in ('pending', 'passed', 'hold', 'failed') then
    raise exception 'Invalid assessment review result.' using errcode = '22023';
  end if;

  select * into v_sub from public.opportunity_assessment_submissions where id = p_submission_id for update;
  if not found or not public.can_access_application(v_sub.application_id, v_uid) then
    raise exception 'Only authorized reviewers can grade this assessment.' using errcode = '42501';
  end if;

  update public.opportunity_assessment_submissions
  set submission_status = 'reviewed',
      review_result = v_res,
      score_label = nullif(btrim(coalesce(p_score_label, '')), ''),
      reviewer_feedback = nullif(btrim(coalesce(p_reviewer_feedback, '')), ''),
      release_feedback = coalesce(p_release_feedback, false),
      reviewed_by = v_uid,
      reviewed_at = now()
  where id = p_submission_id
  returning * into v_sub;

  insert into public.opportunity_application_history (
    application_id, organization_id, actor_id, actor_kind, action, details
  )
  values (
    v_sub.application_id, v_sub.organization_id, v_uid, 'reviewer', 'assessment_reviewed', v_res
  );

  return v_sub;
end;
$$;

create or replace function public.list_my_student_assessments(p_application_id uuid default null)
returns table (
  submission_id     uuid,
  assessment_id     uuid,
  application_id    uuid,
  opportunity_id    uuid,
  opportunity_title text,
  title             text,
  description       text,
  instructions      text,
  assessment_type   text,
  external_url      text,
  deadline          timestamptz,
  submission_status text,
  candidate_notes   text,
  submission_url    text,
  submitted_at      timestamptz,
  score_label       text,
  review_result     text,
  reviewer_feedback text
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    sub.id as submission_id,
    ass.id as assessment_id,
    sub.application_id,
    ass.opportunity_id,
    o.title as opportunity_title,
    ass.title,
    ass.description,
    ass.instructions,
    ass.assessment_type,
    ass.external_url,
    ass.deadline,
    sub.submission_status,
    sub.candidate_notes,
    sub.submission_url,
    sub.submitted_at,
    case when sub.release_feedback then sub.score_label else null end,
    case when sub.release_feedback then sub.review_result else 'pending' end,
    case when sub.release_feedback then sub.reviewer_feedback else null end
  from public.opportunity_assessment_submissions sub
  join public.opportunity_assessments ass on ass.id = sub.assessment_id
  join public.opportunity_applications a on a.id = sub.application_id
  join public.opportunities o on o.id = ass.opportunity_id
  where a.applicant_id = auth.uid()
    and (p_application_id is null or sub.application_id = p_application_id)
  order by coalesce(ass.deadline, sub.created_at) asc;
$$;

-- ---------------------------------------------------------------------------
-- 14. Candidate Career Profile & Communication RPCs
-- ---------------------------------------------------------------------------
create or replace function public.get_my_candidate_career_profile()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_prof public.profiles%rowtype;
  v_cand public.candidate_career_profiles%rowtype;
  v_college text;
  v_dept text;
  v_prog text;
begin
  if v_uid is null then
    return null;
  end if;
  select * into v_prof from public.profiles where id = v_uid;
  select * into v_cand from public.candidate_career_profiles where user_id = v_uid;
  select name into v_college from public.colleges where id = v_prof.college_id;
  select name into v_dept from public.departments where id = v_prof.department_id;
  select name into v_prog from public.academic_programs where id = v_prof.academic_program_id;

  return jsonb_build_object(
    'profile', to_jsonb(v_cand),
    'education', jsonb_build_object(
      'college', v_college,
      'department', coalesce(v_dept, v_prof.department),
      'program', coalesce(v_prog, v_prof.course),
      'graduation_year', v_prof.year_of_study::integer,
      'semester', v_prof.semester
    )
  );
end;
$$;

create or replace function public.upsert_candidate_career_profile(
  p_headline                  text default '',
  p_skills                    text[] default '{}',
  p_projects                  jsonb default '[]'::jsonb,
  p_experience                jsonb default '[]'::jsonb,
  p_default_portfolio_url     text default null,
  p_default_github_url        text default null,
  p_default_linkedin_url      text default null,
  p_default_resume_path       text default null,
  p_default_resume_filename   text default null,
  p_default_resume_mime_type  text default null,
  p_default_resume_size_bytes bigint default null,
  p_share_education           boolean default true,
  p_share_department          boolean default true,
  p_share_graduation_year     boolean default true,
  p_share_projects            boolean default true,
  p_share_experience          boolean default true,
  p_share_links               boolean default true,
  p_allow_recruiter_discovery boolean default false
)
returns public.candidate_career_profiles
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_row public.candidate_career_profiles%rowtype;
  v_port text := nullif(btrim(coalesce(p_default_portfolio_url, '')), '');
  v_git text := nullif(btrim(coalesce(p_default_github_url, '')), '');
  v_in text := nullif(btrim(coalesce(p_default_linkedin_url, '')), '');
  v_res_path text := nullif(btrim(coalesce(p_default_resume_path, '')), '');
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;
  if v_port is not null and v_port !~* '^https?://[^\s]+$' then
    raise exception 'Invalid portfolio URL.' using errcode = '22023';
  end if;
  if v_git is not null and v_git !~* '^https?://[^\s]+$' then
    raise exception 'Invalid GitHub URL.' using errcode = '22023';
  end if;
  if v_in is not null and v_in !~* '^https?://[^\s]+$' then
    raise exception 'Invalid LinkedIn URL.' using errcode = '22023';
  end if;
  if v_res_path is not null and not starts_with(v_res_path, v_uid::text || '/') then
    raise exception 'Resume path must belong to your profile storage folder.' using errcode = '42501';
  end if;

  insert into public.candidate_career_profiles (
    user_id, headline, skills, projects, experience,
    default_portfolio_url, default_github_url, default_linkedin_url,
    default_resume_path, default_resume_filename, default_resume_mime_type, default_resume_size_bytes,
    share_education, share_department, share_graduation_year, share_projects,
    share_experience, share_links, allow_recruiter_discovery
  )
  values (
    v_uid, left(btrim(coalesce(p_headline, '')), 180),
    coalesce(p_skills, '{}'), coalesce(p_projects, '[]'::jsonb), coalesce(p_experience, '[]'::jsonb),
    v_port, v_git, v_in,
    v_res_path, nullif(btrim(coalesce(p_default_resume_filename, '')), ''),
    nullif(btrim(coalesce(p_default_resume_mime_type, '')), ''), p_default_resume_size_bytes,
    coalesce(p_share_education, true), coalesce(p_share_department, true),
    coalesce(p_share_graduation_year, true), coalesce(p_share_projects, true),
    coalesce(p_share_experience, true), coalesce(p_share_links, true),
    coalesce(p_allow_recruiter_discovery, false)
  )
  on conflict (user_id) do update
    set headline = excluded.headline,
        skills = excluded.skills,
        projects = excluded.projects,
        experience = excluded.experience,
        default_portfolio_url = excluded.default_portfolio_url,
        default_github_url = excluded.default_github_url,
        default_linkedin_url = excluded.default_linkedin_url,
        default_resume_path = coalesce(excluded.default_resume_path, candidate_career_profiles.default_resume_path),
        default_resume_filename = coalesce(excluded.default_resume_filename, candidate_career_profiles.default_resume_filename),
        default_resume_mime_type = coalesce(excluded.default_resume_mime_type, candidate_career_profiles.default_resume_mime_type),
        default_resume_size_bytes = coalesce(excluded.default_resume_size_bytes, candidate_career_profiles.default_resume_size_bytes),
        share_education = excluded.share_education,
        share_department = excluded.share_department,
        share_graduation_year = excluded.share_graduation_year,
        share_projects = excluded.share_projects,
        share_experience = excluded.share_experience,
        share_links = excluded.share_links,
        allow_recruiter_discovery = excluded.allow_recruiter_discovery
  returning * into v_row;

  return v_row;
end;
$$;

create or replace function public.send_application_message(
  p_application_id uuid,
  p_body           text,
  p_message_kind   text default 'message'
)
returns public.opportunity_application_messages
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_body text := btrim(coalesce(p_body, ''));
  v_kind text := lower(btrim(coalesce(p_message_kind, 'message')));
  v_app public.opportunity_applications%rowtype;
  v_opp public.opportunities%rowtype;
  v_org public.organizations%rowtype;
  v_is_applicant boolean := false;
  v_sender_role text;
  v_sender_label text;
  v_msg public.opportunity_application_messages%rowtype;
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;
  if char_length(v_body) not between 1 and 2000 then
    raise exception 'Message must be between 1 and 2000 characters.' using errcode = '22023';
  end if;
  if v_kind not in ('message', 'interview_update', 'assessment_reminder', 'offer_update') then
    raise exception 'Invalid message kind.' using errcode = '22023';
  end if;

  select * into v_app from public.opportunity_applications where id = p_application_id;
  if not found then
    raise exception 'Application not found.' using errcode = 'P0002';
  end if;
  select * into v_opp from public.opportunities where id = v_app.opportunity_id;
  select * into v_org from public.organizations where id = v_opp.organization_id;

  v_is_applicant := (v_app.applicant_id = v_uid);
  if not v_is_applicant and not public.can_access_application(p_application_id, v_uid) then
    raise exception 'Only the applicant or authorized hiring team may send application messages.'
      using errcode = '42501';
  end if;

  if v_is_applicant then
    v_sender_role := 'applicant';
    v_sender_label := 'Candidate';
  else
    v_sender_role := 'recruitment_team';
    -- Use organization display name so recruiter personal contact stays private
    v_sender_label := coalesce(v_org.name, v_opp.organization) || ' Hiring Team';
  end if;

  insert into public.opportunity_application_messages (
    application_id, organization_id, sender_id, sender_role, sender_label, message_kind, body
  )
  values (
    p_application_id, v_opp.organization_id, v_uid, v_sender_role, v_sender_label, v_kind, v_body
  )
  returning * into v_msg;

  insert into public.opportunity_application_history (
    application_id, organization_id, actor_id, actor_kind, action, details
  )
  values (
    p_application_id, v_opp.organization_id, v_uid,
    case when v_is_applicant then 'applicant' else 'reviewer' end,
    'communication', v_kind
  );

  if v_is_applicant and v_opp.organization_id is not null then
    perform public.create_notification(
      m.user_id, v_uid, 'opportunity_message_received', 'opportunity', v_opp.id,
      jsonb_build_object(
        'opportunity_title', v_opp.title,
        'opportunity_slug', v_opp.slug,
        'sender_label', v_sender_label,
        'application_id', v_app.id
      )
    )
    from public.organization_members m
    where m.org_id = v_opp.organization_id
      and m.status = 'active'
      and m.role in ('owner', 'admin', 'recruiter')
      and m.user_id <> v_uid;
  elsif not v_is_applicant then
    perform public.create_notification(
      v_app.applicant_id, v_uid, 'opportunity_message_received', 'opportunity', v_opp.id,
      jsonb_build_object(
        'opportunity_title', v_opp.title,
        'opportunity_slug', v_opp.slug,
        'sender_label', v_sender_label,
        'application_id', v_app.id
      )
    );
  end if;

  return v_msg;
end;
$$;

create or replace function public.list_application_messages(p_application_id uuid)
returns setof public.opportunity_application_messages
language sql
stable
security definer
set search_path = ''
as $$
  select m.*
  from public.opportunity_application_messages m
  join public.opportunity_applications a on a.id = m.application_id
  where m.application_id = p_application_id
    and (a.applicant_id = auth.uid() or public.can_access_application(p_application_id, auth.uid()))
  order by m.created_at asc;
$$;

-- ---------------------------------------------------------------------------
-- 15. Placement Cell Drive & Scoped Tracking RPCs
-- ---------------------------------------------------------------------------
create or replace function public.upsert_placement_drive(
  p_org_id                  uuid,
  p_drive_id                uuid default null,
  p_title                   text default '',
  p_description             text default '',
  p_academic_year           text default '2026-27',
  p_drive_type              text default 'campus_placement',
  p_target_department_ids   uuid[] default '{}',
  p_target_program_ids      uuid[] default '{}',
  p_target_graduation_years integer[] default '{}',
  p_starts_at               timestamptz default null,
  p_ends_at                 timestamptz default null,
  p_status                  text default 'active'
)
returns public.placement_drives
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_org public.organizations%rowtype;
  v_row public.placement_drives%rowtype;
  v_title text := btrim(coalesce(p_title, ''));
  v_type text := lower(btrim(coalesce(p_drive_type, 'campus_placement')));
  v_status text := lower(btrim(coalesce(p_status, 'active')));
begin
  if v_uid is null or not public.is_verified_placement_cell_member(p_org_id, v_uid) then
    raise exception 'Only active verified placement cells with a linked college can manage placement drives.'
      using errcode = '42501';
  end if;
  if not public.can_manage_org_careers(p_org_id, v_uid) then
    raise exception 'Only placement cell owners, admins, or recruiters can create or edit drives.'
      using errcode = '42501';
  end if;
  if char_length(v_title) not between 3 and 140 then
    raise exception 'Drive title must be 3–140 characters.' using errcode = '22023';
  end if;
  if v_type not in ('campus_placement', 'internship_drive', 'pool_campus', 'pre_placement') then
    raise exception 'Invalid placement drive type.' using errcode = '22023';
  end if;
  if v_status not in ('draft', 'active', 'completed', 'cancelled') then
    raise exception 'Invalid placement drive status.' using errcode = '22023';
  end if;

  select * into v_org from public.organizations where id = p_org_id;

  if p_drive_id is not null then
    update public.placement_drives
    set title = v_title,
        description = btrim(coalesce(p_description, '')),
        academic_year = coalesce(nullif(btrim(p_academic_year), ''), '2026-27'),
        drive_type = v_type,
        target_department_ids = coalesce(p_target_department_ids, '{}'),
        target_program_ids = coalesce(p_target_program_ids, '{}'),
        target_graduation_years = coalesce(p_target_graduation_years, '{}'),
        starts_at = p_starts_at,
        ends_at = p_ends_at,
        status = v_status
    where id = p_drive_id and organization_id = p_org_id
    returning * into v_row;
    if not found then
      raise exception 'Placement drive not found in this workspace.' using errcode = 'P0002';
    end if;
  else
    insert into public.placement_drives (
      organization_id, college_id, title, description, academic_year, drive_type,
      target_department_ids, target_program_ids, target_graduation_years,
      starts_at, ends_at, status, created_by
    )
    values (
      p_org_id, v_org.college_id, v_title, btrim(coalesce(p_description, '')),
      coalesce(nullif(btrim(p_academic_year), ''), '2026-27'), v_type,
      coalesce(p_target_department_ids, '{}'), coalesce(p_target_program_ids, '{}'),
      coalesce(p_target_graduation_years, '{}'), p_starts_at, p_ends_at, v_status, v_uid
    )
    returning * into v_row;
  end if;

  return v_row;
end;
$$;

create or replace function public.list_placement_drives(p_org_id uuid)
returns table (
  id                     uuid,
  organization_id        uuid,
  college_id             uuid,
  title                  text,
  description            text,
  academic_year          text,
  drive_type             text,
  status                 text,
  starts_at              timestamptz,
  ends_at                timestamptz,
  linked_opportunities   integer,
  consented_applications integer,
  offers_accepted        integer
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null or not public.is_verified_placement_cell_member(p_org_id, v_uid) then
    raise exception 'Verified placement cell membership required.' using errcode = '42501';
  end if;

  return query
  select
    d.id, d.organization_id, d.college_id, d.title, d.description, d.academic_year, d.drive_type,
    d.status, d.starts_at, d.ends_at,
    (select count(*)::int from public.opportunities o where o.placement_drive_id = d.id),
    (select count(*)::int from public.opportunity_applications a
      where a.placement_drive_id = d.id and a.placement_consent_granted = true and a.status <> 'withdrawn'),
    (select count(*)::int from public.placement_outcomes po
      where po.drive_id = d.id and po.outcome_status in ('offer_accepted', 'joined'))
  from public.placement_drives d
  where d.organization_id = p_org_id
  order by d.created_at desc;
end;
$$;

create or replace function public.list_placement_consented_applications(
  p_org_id   uuid,
  p_drive_id uuid default null
)
returns table (
  application_id    uuid,
  drive_id          uuid,
  opportunity_id    uuid,
  opportunity_title text,
  company_name      text,
  applicant_id      uuid,
  applicant_name    text,
  applicant_username text,
  department_name   text,
  program_name      text,
  graduation_year   integer,
  status            text,
  submitted_at      timestamptz,
  outcome_status    text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null or not public.is_verified_placement_cell_member(p_org_id, v_uid) then
    raise exception 'Verified placement cell membership required.' using errcode = '42501';
  end if;

  return query
  select
    a.id as application_id,
    a.placement_drive_id as drive_id,
    a.opportunity_id,
    o.title as opportunity_title,
    coalesce(org.name, o.organization) as company_name,
    a.applicant_id,
    p.display_name as applicant_name,
    p.username as applicant_username,
    coalesce(dept.name, p.department) as department_name,
    coalesce(prog.name, p.course) as program_name,
    p.year_of_study::integer as graduation_year,
    a.status,
    a.submitted_at,
    po.outcome_status
  from public.opportunity_applications a
  join public.opportunities o on o.id = a.opportunity_id
  join public.profiles p on p.id = a.applicant_id
  left join public.organizations org on org.id = o.organization_id
  left join public.departments dept on dept.id = p.department_id
  left join public.academic_programs prog on prog.id = p.academic_program_id
  left join public.placement_outcomes po on po.application_id = a.id
  where public.can_placement_cell_view_application(p_org_id, a.id, v_uid)
    and a.status <> 'withdrawn'
    and (p_drive_id is null or a.placement_drive_id = p_drive_id)
  order by a.submitted_at desc
  limit 200;
end;
$$;

create or replace function public.record_placement_outcome(
  p_org_id            uuid,
  p_application_id    uuid,
  p_outcome_status    text,
  p_compensation_text text default null
)
returns public.placement_outcomes
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_out_status text := lower(btrim(coalesce(p_outcome_status, '')));
  v_app public.opportunity_applications%rowtype;
  v_opp public.opportunities%rowtype;
  v_org public.organizations%rowtype;
  v_row public.placement_outcomes%rowtype;
begin
  if v_uid is null or not public.can_placement_cell_view_application(p_org_id, p_application_id, v_uid) then
    raise exception 'Unauthorized to record placement outcome for this application.' using errcode = '42501';
  end if;
  if v_out_status not in ('selected', 'offer_extended', 'offer_accepted', 'declined', 'joined') then
    raise exception 'Invalid placement outcome status.' using errcode = '22023';
  end if;

  select * into v_org from public.organizations where id = p_org_id;
  select * into v_app from public.opportunity_applications where id = p_application_id;
  select * into v_opp from public.opportunities where id = v_app.opportunity_id;

  insert into public.placement_outcomes (
    drive_id, organization_id, college_id, opportunity_id, application_id,
    student_id, outcome_status, compensation_text, recorded_by
  )
  values (
    v_app.placement_drive_id, p_org_id, v_org.college_id, v_opp.id, v_app.id,
    v_app.applicant_id, v_out_status, nullif(btrim(coalesce(p_compensation_text, '')), ''), v_uid
  )
  on conflict (application_id) do update
    set outcome_status = excluded.outcome_status,
        compensation_text = coalesce(excluded.compensation_text, placement_outcomes.compensation_text),
        recorded_by = v_uid
  returning * into v_row;

  insert into public.opportunity_application_history (
    application_id, organization_id, actor_id, actor_kind, action, details
  )
  values (
    v_app.id, p_org_id, v_uid, 'reviewer', 'placement_recorded', v_out_status
  );

  return v_row;
end;
$$;

-- ---------------------------------------------------------------------------
-- 16. Scoped Aggregate Recruitment & Placement Analytics RPCs
-- ---------------------------------------------------------------------------
create or replace function public.get_org_recruitment_analytics(
  p_org_id uuid,
  p_days   integer default 90
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_days integer := least(greatest(coalesce(p_days, 90), 7), 365);
  v_since timestamptz := now() - make_interval(days => v_days);
  v_totals record;
  v_by_stage jsonb;
  v_opp_breakdown jsonb;
begin
  if v_uid is null or not public.can_manage_org_careers(p_org_id, v_uid) then
    raise exception 'Only organization owners, admins, or recruiters can view recruitment analytics.'
      using errcode = '42501';
  end if;

  select
    (select count(*)::int from public.opportunities o where o.organization_id = p_org_id) as total_opportunities,
    (select count(*)::int from public.opportunities o where o.organization_id = p_org_id and o.publication_status = 'published') as active_opportunities,
    count(a.id)::int as total_applications,
    count(a.id) filter (where a.status <> 'withdrawn')::int as active_applications,
    count(a.id) filter (where a.status = 'withdrawn')::int as withdrawn_count,
    count(a.id) filter (where a.status in ('shortlisted', 'interview', 'final_interview', 'selected', 'offer_extended', 'offer_accepted'))::int as shortlisted_or_beyond,
    count(a.id) filter (where a.status in ('interview', 'final_interview', 'selected', 'offer_extended', 'offer_accepted'))::int as interviewed_or_beyond,
    count(a.id) filter (where a.status in ('selected', 'offer_extended', 'offer_accepted'))::int as offers_count,
    count(a.id) filter (where a.status = 'offer_accepted')::int as accepted_count,
    count(a.id) filter (where a.status = 'rejected')::int as rejected_count,
    round(avg(extract(epoch from (coalesce(a.offer_accepted_at, a.offer_extended_at, a.last_stage_changed_at) - a.submitted_at)) / 86400.0)
      filter (where a.status in ('selected', 'offer_extended', 'offer_accepted'))::numeric, 1) as avg_days_to_hire
  into v_totals
  from public.opportunity_applications a
  join public.opportunities o on o.id = a.opportunity_id
  where o.organization_id = p_org_id
    and a.submitted_at >= v_since;

  select coalesce(jsonb_agg(jsonb_build_object('status', st, 'count', cnt)), '[]'::jsonb)
  into v_by_stage
  from (
    select a.status as st, count(*)::int as cnt
    from public.opportunity_applications a
    join public.opportunities o on o.id = a.opportunity_id
    where o.organization_id = p_org_id and a.submitted_at >= v_since
    group by a.status
    order by cnt desc
  ) s;

  select coalesce(jsonb_agg(jsonb_build_object(
    'opportunity_id', op.id,
    'title', op.title,
    'status', op.publication_status,
    'applications', coalesce(op.app_cnt, 0),
    'shortlisted', coalesce(op.short_cnt, 0),
    'offers', coalesce(op.off_cnt, 0)
  )), '[]'::jsonb)
  into v_opp_breakdown
  from (
    select
      o.id, o.title, o.publication_status,
      count(a.id) filter (where a.status <> 'withdrawn')::int as app_cnt,
      count(a.id) filter (where a.status in ('shortlisted', 'interview', 'final_interview', 'selected', 'offer_extended', 'offer_accepted'))::int as short_cnt,
      count(a.id) filter (where a.status in ('selected', 'offer_extended', 'offer_accepted'))::int as off_cnt
    from public.opportunities o
    left join public.opportunity_applications a on a.opportunity_id = o.id and a.submitted_at >= v_since
    where o.organization_id = p_org_id
    group by o.id, o.title, o.publication_status, o.created_at
    order by o.created_at desc
    limit 20
  ) op;

  return jsonb_build_object(
    'window_days', v_days,
    'total_opportunities', v_totals.total_opportunities,
    'active_opportunities', v_totals.active_opportunities,
    'total_applications', v_totals.total_applications,
    'active_applications', v_totals.active_applications,
    'withdrawn_count', v_totals.withdrawn_count,
    'shortlisting_rate_pct', case when v_totals.active_applications > 0
      then round((v_totals.shortlisted_or_beyond::numeric / v_totals.active_applications) * 100, 1) else 0 end,
    'interview_conversion_pct', case when v_totals.active_applications > 0
      then round((v_totals.interviewed_or_beyond::numeric / v_totals.active_applications) * 100, 1) else 0 end,
    'offer_rate_pct', case when v_totals.active_applications > 0
      then round((v_totals.offers_count::numeric / v_totals.active_applications) * 100, 1) else 0 end,
    'offer_acceptance_count', v_totals.accepted_count,
    'rejected_count', v_totals.rejected_count,
    'avg_days_to_hire', v_totals.avg_days_to_hire,
    'by_stage', v_by_stage,
    'opportunity_breakdown', v_opp_breakdown
  );
end;
$$;

create or replace function public.get_placement_cell_analytics(
  p_org_id   uuid,
  p_drive_id uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_org public.organizations%rowtype;
  v_counts record;
  v_dept jsonb;
begin
  if v_uid is null or not public.is_verified_placement_cell_member(p_org_id, v_uid) then
    raise exception 'Verified placement cell membership required.' using errcode = '42501';
  end if;

  select * into v_org from public.organizations where id = p_org_id;

  -- Aggregate counts ONLY (never expose individual non-consented PII!)
  select
    (select count(*)::int from public.placement_drives d where d.organization_id = p_org_id) as total_drives,
    (select count(*)::int from public.placement_drives d where d.organization_id = p_org_id and d.status = 'active') as active_drives,
    count(a.id)::int as total_consented_applications,
    count(a.id) filter (where a.status in ('interview', 'final_interview'))::int as in_interview_count,
    count(a.id) filter (where a.status in ('selected', 'offer_extended', 'offer_accepted'))::int as offers_count,
    count(distinct po.student_id) filter (where po.outcome_status in ('offer_accepted', 'joined'))::int as placed_students_count
  into v_counts
  from public.opportunity_applications a
  left join public.placement_outcomes po on po.application_id = a.id
  where public.can_placement_cell_view_application(p_org_id, a.id, v_uid)
    and a.status <> 'withdrawn'
    and (p_drive_id is null or a.placement_drive_id = p_drive_id);

  select coalesce(jsonb_agg(jsonb_build_object('department', dept_name, 'applications', app_cnt, 'offers', off_cnt)), '[]'::jsonb)
  into v_dept
  from (
    select
      coalesce(dept.name, p.department, 'Unspecified') as dept_name,
      count(a.id)::int as app_cnt,
      count(a.id) filter (where a.status in ('selected', 'offer_extended', 'offer_accepted'))::int as off_cnt
    from public.opportunity_applications a
    join public.profiles p on p.id = a.applicant_id
    left join public.departments dept on dept.id = p.department_id
    where public.can_placement_cell_view_application(p_org_id, a.id, v_uid)
      and a.status <> 'withdrawn'
      and (p_drive_id is null or a.placement_drive_id = p_drive_id)
    group by 1
    order by 2 desc
    limit 20
  ) ds;

  return jsonb_build_object(
    'college_id', v_org.college_id,
    'total_drives', v_counts.total_drives,
    'active_drives', v_counts.active_drives,
    'total_consented_applications', v_counts.total_consented_applications,
    'in_interview_count', v_counts.in_interview_count,
    'offers_count', v_counts.offers_count,
    'placed_students_count', v_counts.placed_students_count,
    'by_department', v_dept
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 17. Explicit Grants & Revokes
-- ---------------------------------------------------------------------------
revoke all on function public.configure_opportunity_pipeline(uuid, text[]) from public, anon;
revoke all on function public.link_opportunity_placement_drive(uuid, uuid) from public, anon;
revoke all on function public.apply_to_opportunity(uuid, text, text, text, text, bigint, text, text, text, boolean) from public, anon;
revoke all on function public.respond_to_job_offer(uuid, boolean, text) from public, anon;
revoke all on function public.assign_application_member(uuid, uuid, text, boolean) from public, anon;
revoke all on function public.add_application_private_note(uuid, text, text) from public, anon;
revoke all on function public.schedule_opportunity_interview(uuid, integer, text, timestamptz, integer, text, text, text, text, text, uuid[]) from public, anon;
revoke all on function public.update_opportunity_interview(uuid, text, text, timestamptz, text, text, text) from public, anon;
revoke all on function public.submit_interview_feedback(uuid, text, text, text, text) from public, anon;
revoke all on function public.list_my_student_interviews() from public, anon;
revoke all on function public.list_my_assigned_interviews(uuid) from public, anon;
revoke all on function public.create_opportunity_assessment(uuid, text, text, text, text, text, timestamptz, boolean) from public, anon;
revoke all on function public.assign_assessment_to_application(uuid, uuid) from public, anon;
revoke all on function public.submit_candidate_assessment(uuid, text, text) from public, anon;
revoke all on function public.review_assessment_submission(uuid, text, text, text, boolean) from public, anon;
revoke all on function public.list_my_student_assessments(uuid) from public, anon;
revoke all on function public.get_my_candidate_career_profile() from public, anon;
revoke all on function public.upsert_candidate_career_profile(text, text[], jsonb, jsonb, text, text, text, text, text, text, bigint, boolean, boolean, boolean, boolean, boolean, boolean, boolean) from public, anon;
revoke all on function public.send_application_message(uuid, text, text) from public, anon;
revoke all on function public.list_application_messages(uuid) from public, anon;
revoke all on function public.upsert_placement_drive(uuid, uuid, text, text, text, text, uuid[], uuid[], integer[], timestamptz, timestamptz, text) from public, anon;
revoke all on function public.list_placement_drives(uuid) from public, anon;
revoke all on function public.list_placement_consented_applications(uuid, uuid) from public, anon;
revoke all on function public.record_placement_outcome(uuid, uuid, text, text) from public, anon;
revoke all on function public.get_org_recruitment_analytics(uuid, integer) from public, anon;
revoke all on function public.get_placement_cell_analytics(uuid, uuid) from public, anon;

grant execute on function public.configure_opportunity_pipeline(uuid, text[]) to authenticated;
grant execute on function public.link_opportunity_placement_drive(uuid, uuid) to authenticated;
grant execute on function public.apply_to_opportunity(uuid, text, text, text, text, bigint, text, text, text, boolean) to authenticated;
grant execute on function public.respond_to_job_offer(uuid, boolean, text) to authenticated;
grant execute on function public.assign_application_member(uuid, uuid, text, boolean) to authenticated;
grant execute on function public.add_application_private_note(uuid, text, text) to authenticated;
grant execute on function public.schedule_opportunity_interview(uuid, integer, text, timestamptz, integer, text, text, text, text, text, uuid[]) to authenticated;
grant execute on function public.update_opportunity_interview(uuid, text, text, timestamptz, text, text, text) to authenticated;
grant execute on function public.submit_interview_feedback(uuid, text, text, text, text) to authenticated;
grant execute on function public.list_my_student_interviews() to authenticated;
grant execute on function public.list_my_assigned_interviews(uuid) to authenticated;
grant execute on function public.create_opportunity_assessment(uuid, text, text, text, text, text, timestamptz, boolean) to authenticated;
grant execute on function public.assign_assessment_to_application(uuid, uuid) to authenticated;
grant execute on function public.submit_candidate_assessment(uuid, text, text) to authenticated;
grant execute on function public.review_assessment_submission(uuid, text, text, text, boolean) to authenticated;
grant execute on function public.list_my_student_assessments(uuid) to authenticated;
grant execute on function public.get_my_candidate_career_profile() to authenticated;
grant execute on function public.upsert_candidate_career_profile(text, text[], jsonb, jsonb, text, text, text, text, text, text, bigint, boolean, boolean, boolean, boolean, boolean, boolean, boolean) to authenticated;
grant execute on function public.send_application_message(uuid, text, text) to authenticated;
grant execute on function public.list_application_messages(uuid) to authenticated;
grant execute on function public.upsert_placement_drive(uuid, uuid, text, text, text, text, uuid[], uuid[], integer[], timestamptz, timestamptz, text) to authenticated;
grant execute on function public.list_placement_drives(uuid) to authenticated;
grant execute on function public.list_placement_consented_applications(uuid, uuid) to authenticated;
grant execute on function public.record_placement_outcome(uuid, uuid, text, text) to authenticated;
grant execute on function public.get_org_recruitment_analytics(uuid, integer) to authenticated;
grant execute on function public.get_placement_cell_analytics(uuid, uuid) to authenticated;

commit;
