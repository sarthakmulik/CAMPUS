-- =====================================================================
-- 0123: QA-002 Storage Signing 42P17 RLS Recursion Fix & Marketplace Media Auth
--
-- Forward-only remediation for two verified production issues:
--   1. Breaks the mutual RLS recursion cycle (SQLSTATE 42P17 -> Storage 503
--      DatabaseInvalidObjectDefinition) between public.opportunity_applications,
--      public.opportunity_interviews, dependent ATS tables, and the
--      storage.objects policy "career_resumes_select_authorized" from 0121.
--   2. Introduces a server-managed Marketplace asset registry
--      (public.marketplace_media_assets and public.marketplace_media_asset_links),
--      server-configured origin/tenant pinning (public.marketplace_media_config),
--      service-role-only verified registration via Edge raw-byte inspection
--      (admin_register_verified_marketplace_asset), strict no-auto-upsert
--      listing writes, college-audience private-storage enforcement, non-recursive
--      scoped public.can_view_media_object(text), and legacy 0121 p_user oracle
--      closure without modifying public.authorize_media_access(text, uuid) or
--      making any private storage bucket public.
--
-- Preserves all historical migrations (0001-0122) untouched.
-- Security invariants:
--   - All new helpers bind strictly to auth.uid() (no caller-supplied user ID).
--   - Fixed empty search_path (`set search_path = ''`) with schema-qualified calls.
--   - Private buckets (`media`, `career-resumes`, `resources`, `chat-media`,
--     `org-verification-docs`) remain private (`public = false`).
-- =====================================================================

begin;

-- ---------------------------------------------------------------------------
-- 1. Recursion-safe SECURITY DEFINER ATS & Career Resume helpers (auth.uid()-bound)
--    Plus P6-05 closure of legacy 0121 `p_user` authorization oracle overloads.
-- ---------------------------------------------------------------------------

-- Legacy 0121 helpers retain exact signatures for existing 0121 RLS/RPC callers,
-- but strictly reject any caller-supplied p_user <> auth.uid() (eliminating the
-- cross-user boolean membership oracle while preserving legitimate self-bound flows).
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
  select auth.uid() is not null
    and p_user is not null
    and p_user = auth.uid()
    and public.account_can_write(auth.uid())
    and exists (
      select 1
      from public.opportunity_applications a
      join public.opportunities o on o.id = a.opportunity_id
      join public.organizations org on org.id = o.organization_id
      join public.organization_members m on m.org_id = o.organization_id and m.user_id = auth.uid()
      join public.profiles up on up.id = auth.uid()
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
              a.assigned_recruiter_id = auth.uid()
              or exists (
                select 1 from public.opportunity_application_assignments asgn
                where asgn.application_id = a.id and asgn.user_id = auth.uid()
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
  select auth.uid() is not null
    and p_user is not null
    and p_user = auth.uid()
    and public.account_can_write(auth.uid())
    and exists (
      select 1
      from public.opportunity_interviews iv
      join public.opportunity_applications a on a.id = iv.application_id
      join public.organizations org on org.id = iv.organization_id
      join public.organization_members m on m.org_id = iv.organization_id and m.user_id = auth.uid()
      join public.profiles up on up.id = auth.uid()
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
              a.assigned_recruiter_id = auth.uid()
              or exists (
                select 1 from public.opportunity_application_assignments asgn
                where asgn.application_id = a.id and asgn.user_id = auth.uid()
              )
            )
          )
          or (
            m.role = 'interviewer'
            and iv.status <> 'cancelled'
            and exists (
              select 1 from public.opportunity_interview_panelists pnl
              where pnl.interview_id = iv.id and pnl.user_id = auth.uid()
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
  select auth.uid() is not null
    and p_user is not null
    and p_user = auth.uid()
    and public.account_can_write(auth.uid())
    and exists (
      select 1
      from public.organizations org
      join public.organization_members m on m.org_id = org.id and m.user_id = auth.uid()
      join public.profiles p on p.id = auth.uid()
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
  select auth.uid() is not null
    and p_user is not null
    and p_user = auth.uid()
    and public.is_verified_placement_cell_member(p_org_id, auth.uid())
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

-- Residual 0120 Careers helpers: preserve signature/callers while binding p_user strictly to auth.uid() (P7-06)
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
  select auth.uid() is not null
    and p_user is not null
    and p_user = auth.uid()
    and exists (
      select 1
      from public.organizations o
      join public.organization_members m
        on m.org_id = o.id and m.user_id = auth.uid()
      join public.profiles p on p.id = auth.uid()
      where o.id = p_org_id
        and o.status = 'active'
        and o.verification_status = 'verified'
        and m.status = 'active'
        and m.role in ('owner', 'admin', 'recruiter')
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
  select auth.uid() is not null
    and p_user is not null
    and p_user = auth.uid()
    and exists (
      select 1
      from public.organizations o
      join public.organization_members m
        on m.org_id = o.id and m.user_id = auth.uid()
      join public.profiles p on p.id = auth.uid()
      where o.id = p_org_id
        and o.status = 'active'
        and o.verification_status = 'verified'
        and m.status = 'active'
        and m.role in ('owner', 'admin', 'recruiter', 'reviewer')
        and p.account_status <> 'suspended'
    );
$$;

revoke all on function public.can_manage_org_careers(uuid, uuid) from public, anon;
revoke all on function public.can_review_org_applications(uuid, uuid) from public, anon;
grant execute on function public.can_manage_org_careers(uuid, uuid) to authenticated;
grant execute on function public.can_review_org_applications(uuid, uuid) to authenticated;

create or replace function public.is_application_applicant(
  p_application_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select auth.uid() is not null
    and exists (
      select 1
      from public.opportunity_applications a
      where a.id = p_application_id
        and a.applicant_id = auth.uid()
    );
$$;

create or replace function public.has_applied_to_opportunity(
  p_opportunity_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select auth.uid() is not null
    and exists (
      select 1
      from public.opportunity_applications a
      where a.opportunity_id = p_opportunity_id
        and a.applicant_id = auth.uid()
    );
$$;

create or replace function public.has_interview_access_for_application(
  p_application_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select auth.uid() is not null
    and exists (
      select 1
      from public.opportunity_interviews iv
      where iv.application_id = p_application_id
        and public.can_access_interview(iv.id, auth.uid())
    );
$$;

create or replace function public.can_view_career_resume_object(
  p_object_name text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select auth.uid() is not null
    and coalesce(p_object_name, '') <> ''
    and (
      (storage.foldername(p_object_name))[1] = auth.uid()::text
      or exists (
        select 1
        from public.opportunity_applications a
        where a.resume_path = p_object_name
          and a.status <> 'withdrawn'
          and (
            public.can_access_application(a.id, auth.uid())
            or exists (
              select 1
              from public.opportunity_interviews iv
              where iv.application_id = a.id
                and public.can_access_interview(iv.id, auth.uid())
            )
            or (
              a.placement_consent_granted = true
              and a.placement_drive_id is not null
              and exists (
                select 1
                from public.placement_drives d
                where d.id = a.placement_drive_id
                  and public.can_placement_cell_view_application(d.organization_id, a.id, auth.uid())
              )
            )
          )
      )
    );
$$;

revoke all on function public.is_application_applicant(uuid) from public, anon;
revoke all on function public.has_applied_to_opportunity(uuid) from public, anon;
revoke all on function public.has_interview_access_for_application(uuid) from public, anon;
revoke all on function public.can_view_career_resume_object(text) from public, anon;

grant execute on function public.is_application_applicant(uuid) to authenticated;
grant execute on function public.has_applied_to_opportunity(uuid) to authenticated;
grant execute on function public.has_interview_access_for_application(uuid) to authenticated;
grant execute on function public.can_view_career_resume_object(text) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. Break 42P17 RLS recursion across 0121 ATS tables & storage.objects
-- ---------------------------------------------------------------------------

drop policy if exists "opp_applications_select_policy" on public.opportunity_applications;
create policy "opp_applications_select_policy"
  on public.opportunity_applications
  for select
  to authenticated
  using (
    applicant_id = auth.uid()
    or public.can_access_application(id, auth.uid())
    or public.has_interview_access_for_application(id)
    or (
      placement_consent_granted = true
      and placement_drive_id is not null
      and exists (
        select 1
        from public.placement_drives d
        where d.id = opportunity_applications.placement_drive_id
          and public.is_verified_placement_cell_member(d.organization_id, auth.uid())
          and public.can_placement_cell_view_application(d.organization_id, opportunity_applications.id, auth.uid())
      )
    )
  );

drop policy if exists "opp_interviews_select_authorized" on public.opportunity_interviews;
create policy "opp_interviews_select_authorized"
  on public.opportunity_interviews
  for select
  to authenticated
  using (
    public.can_access_interview(id, auth.uid())
    or public.is_application_applicant(application_id)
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
      and public.is_application_applicant(application_id)
    )
  );

drop policy if exists "opp_assessments_select_authorized" on public.opportunity_assessments;
create policy "opp_assessments_select_authorized"
  on public.opportunity_assessments
  for select
  to authenticated
  using (
    public.is_org_member(organization_id)
    or public.has_applied_to_opportunity(opportunity_id)
  );

drop policy if exists "opp_assess_subs_select_authorized" on public.opportunity_assessment_submissions;
create policy "opp_assess_subs_select_authorized"
  on public.opportunity_assessment_submissions
  for select
  to authenticated
  using (
    public.can_access_application(application_id, auth.uid())
    or public.is_application_applicant(application_id)
  );

drop policy if exists "opp_app_msgs_select_authorized" on public.opportunity_application_messages;
create policy "opp_app_msgs_select_authorized"
  on public.opportunity_application_messages
  for select
  to authenticated
  using (
    public.can_access_application(application_id, auth.uid())
    or public.is_application_applicant(application_id)
  );

drop policy if exists "career_resumes_select_authorized" on storage.objects;
create policy "career_resumes_select_authorized"
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'career-resumes'
    and public.can_view_career_resume_object(storage.objects.name)
  );

-- ---------------------------------------------------------------------------
-- 3. Server-Pinned Origin Config, Marketplace Media Registry & Server Checks
--    (Pass 6 hardening: pins origins/tenants via marketplace_media_config,
--     enforces storage.objects metadata MIME & 5 MB size checks server-side,
--     removes storage.objects self-join from can_view_media_object to prevent
--     N-01 recursion, and preserves all 0119 post/club/event/authorize paths)
-- ---------------------------------------------------------------------------

create table if not exists public.marketplace_media_config (
  id integer primary key default 1 check (id = 1),
  allowed_supabase_origin text null check (
    allowed_supabase_origin is null
    or allowed_supabase_origin ~ '^https://[a-z0-9-]+\.supabase\.co$'
    or (
      allow_localhost_origin = true
      and allowed_supabase_origin ~ '^http://(?:localhost|127\.0\.0\.1)(?::[0-9]+)?$'
    )
  ),
  allowed_imagekit_endpoint text null check (
    allowed_imagekit_endpoint is null
    or allowed_imagekit_endpoint ~ '^https://ik\.imagekit\.io/[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*$'
  ),
  max_image_bytes integer not null default 5242880 check (max_image_bytes between 1024 and 5242880),
  allow_localhost_origin boolean not null default false,
  updated_at timestamptz not null default now()
);

alter table public.marketplace_media_config enable row level security;
revoke all on table public.marketplace_media_config from public, anon, authenticated;

insert into public.marketplace_media_config (id)
values (1)
on conflict (id) do nothing;

create table if not exists public.marketplace_upload_intents (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles(id) on delete cascade,
  object_key text not null check (
    object_key ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/marketplace/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|webp|gif)$'
    and split_part(object_key, '/', 1) = owner_id::text
  ),
  canonical_url text not null check (canonical_url <> '' and length(canonical_url) <= 512),
  expected_ext text not null check (expected_ext in ('jpg', 'png', 'webp', 'gif')),
  expires_at timestamptz not null default (now() + interval '5 minutes'),
  claimed_at timestamptz null,
  claim_token uuid null,
  consumed_at timestamptz null,
  created_at timestamptz not null default now(),
  constraint marketplace_upload_intents_object_key_uniq unique (object_key)
);

create index if not exists marketplace_upload_intents_expired_unconsumed_idx
  on public.marketplace_upload_intents (expires_at)
  where consumed_at is null;

alter table public.marketplace_upload_intents enable row level security;
revoke all on table public.marketplace_upload_intents from public, anon, authenticated;

create table if not exists public.marketplace_verify_rate_limits (
  bucket_key text not null,
  window_start timestamptz not null,
  request_count integer not null default 1 check (request_count >= 1),
  primary key (bucket_key, window_start)
);

create index if not exists marketplace_verify_rate_limits_window_idx
  on public.marketplace_verify_rate_limits (window_start);

alter table public.marketplace_verify_rate_limits enable row level security;
revoke all on table public.marketplace_verify_rate_limits from public, anon, authenticated;

create table if not exists public.marketplace_orphan_cleanup_queue (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid null references public.profiles(id) on delete set null,
  external_file_id text not null check (external_file_id <> '' and length(external_file_id) <= 256),
  object_key text not null check (object_key <> '' and length(object_key) <= 512),
  reason text not null check (reason <> '' and length(reason) <= 256),
  attempts integer not null default 1 check (attempts >= 1),
  last_error text null,
  claimed_at timestamptz null,
  claim_token uuid null,
  resolved_at timestamptz null,
  created_at timestamptz not null default now()
);

create index if not exists marketplace_orphan_cleanup_pending_idx
  on public.marketplace_orphan_cleanup_queue (resolved_at, attempts, claimed_at, created_at)
  where resolved_at is null;

alter table public.marketplace_orphan_cleanup_queue enable row level security;
revoke all on table public.marketplace_orphan_cleanup_queue from public, anon, authenticated;

create table if not exists public.marketplace_backfill_audit (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null,
  listing_id uuid null references public.marketplace_listings(id) on delete set null,
  owner_id uuid null references public.profiles(id) on delete set null,
  storage_provider text null check (storage_provider is null or storage_provider in ('supabase', 'imagekit')),
  object_key text null,
  raw_url text not null,
  disposition text not null check (disposition in (
    'verified_and_registered',
    'intentionally_skipped',
    'missing_object',
    'invalid_content',
    'ownership_mismatch',
    'provider_verification_failure'
  )),
  reason text not null,
  verified_mime text null,
  verified_bytes integer null,
  created_at timestamptz not null default now()
);

alter table public.marketplace_backfill_audit enable row level security;
revoke all on table public.marketplace_backfill_audit from public, anon, authenticated;

create table if not exists public.marketplace_media_assets (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles(id) on delete cascade,
  storage_provider text not null check (storage_provider in ('supabase', 'imagekit')),
  object_key text not null check (object_key <> '' and length(object_key) <= 512),
  canonical_url text not null check (canonical_url <> '' and length(canonical_url) <= 512),
  verified_mime text not null check (verified_mime in ('image/jpeg', 'image/png', 'image/webp', 'image/gif')),
  verified_bytes integer not null check (verified_bytes between 1 and 5242880),
  verification_method text not null check (verification_method in ('edge_proxy_magic_bytes', 'edge_storage_inspect', 'edge_backfill_verified')),
  external_file_id text null,
  verified_object_etag text null,
  storage_intent_id uuid null references public.marketplace_upload_intents(id) on delete set null,
  verified_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint marketplace_media_assets_provider_key_uniq unique (storage_provider, object_key),
  constraint marketplace_media_assets_owner_prefix_chk check (
    (
      storage_provider = 'supabase'
      and object_key ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/(?:marketplace/)?[^/?#\\]+$'
      and split_part(object_key, '/', 1) = owner_id::text
    )
    or (
      storage_provider = 'imagekit'
      and object_key ~ '^/campus/public/(?:posts|marketplace)/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[^/?#\\]+$'
      and split_part(ltrim(object_key, '/'), '/', 4) = owner_id::text
    )
  ),
  constraint marketplace_media_assets_new_supabase_intent_chk check (
    storage_provider <> 'supabase'
    or verification_method <> 'edge_storage_inspect'
    or (
      object_key ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/marketplace/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|webp|gif)$'
      and storage_intent_id is not null
    )
  ),
  constraint marketplace_media_assets_ik_file_id_chk check (
    storage_provider <> 'imagekit'
    or verification_method <> 'edge_proxy_magic_bytes'
    or nullif(btrim(coalesce(external_file_id, '')), '') is not null
  )
);

-- Storage immutability guards (P8-02): prevent post-verification overwrite,
-- x-upsert replacement, or delete+re-insert at verified Marketplace keys without
-- introducing storage.objects self-recursion (queries marketplace_* tables only).
create or replace function public.is_verified_marketplace_storage_key(
  p_name text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(btrim(coalesce(p_name, '')), '') <> ''
    and exists (
      select 1
      from public.marketplace_media_assets a
      where a.storage_provider = 'supabase'
        and a.object_key = p_name
    );
$$;

create or replace function public.has_active_marketplace_upload_intent(
  p_owner_id uuid,
  p_object_key text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_owner_id is not null
    and coalesce(btrim(coalesce(p_object_key, '')), '') <> ''
    and exists (
      select 1
      from public.marketplace_upload_intents ui
      where ui.owner_id = p_owner_id
        and ui.object_key = p_object_key
        and ui.consumed_at is null
        and ui.expires_at > now()
    );
$$;

revoke all on function public.is_verified_marketplace_storage_key(text) from public, anon;
revoke all on function public.has_active_marketplace_upload_intent(uuid, text) from public, anon;
grant execute on function public.is_verified_marketplace_storage_key(text) to authenticated;
grant execute on function public.has_active_marketplace_upload_intent(uuid, text) to authenticated;

drop policy if exists "members upload campus media" on storage.objects;
create policy "members upload campus media" on storage.objects
  for insert to authenticated
  with check (
    bucket_id in ('media', 'avatars')
    and (storage.foldername(name))[1] = auth.uid()::text
    and (
      bucket_id <> 'media'
      or (
        not public.is_verified_marketplace_storage_key(name)
        and (
          split_part(name, '/', 2) <> 'marketplace'
          or public.has_active_marketplace_upload_intent(auth.uid(), name)
        )
      )
    )
  );

drop policy if exists "members manage own campus media" on storage.objects;
create policy "members manage own campus media" on storage.objects
  for update to authenticated
  using (
    bucket_id in ('media', 'avatars')
    and (storage.foldername(name))[1] = auth.uid()::text
    and (
      bucket_id <> 'media'
      or (
        split_part(name, '/', 2) <> 'marketplace'
        and not public.is_verified_marketplace_storage_key(name)
      )
    )
  )
  with check (
    bucket_id in ('media', 'avatars')
    and (storage.foldername(name))[1] = auth.uid()::text
    and (
      bucket_id <> 'media'
      or (
        split_part(name, '/', 2) <> 'marketplace'
        and not public.is_verified_marketplace_storage_key(name)
      )
    )
  );

drop policy if exists "members delete own campus media" on storage.objects;
create policy "members delete own campus media" on storage.objects
  for delete to authenticated
  using (
    bucket_id in ('media', 'avatars')
    and (storage.foldername(name))[1] = auth.uid()::text
    and (
      bucket_id <> 'media'
      or not public.is_verified_marketplace_storage_key(name)
    )
  );

create index if not exists marketplace_media_assets_owner_idx
  on public.marketplace_media_assets (owner_id);

create table if not exists public.marketplace_media_asset_links (
  asset_id uuid not null references public.marketplace_media_assets(id) on delete cascade,
  listing_id uuid not null references public.marketplace_listings(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (asset_id, listing_id)
);

create index if not exists marketplace_media_asset_links_listing_idx
  on public.marketplace_media_asset_links (listing_id);

alter table public.marketplace_media_assets enable row level security;
alter table public.marketplace_media_asset_links enable row level security;

-- Server-managed only: clients cannot insert/update/delete rows directly via PostgREST.
revoke all on table public.marketplace_media_assets from public, anon, authenticated;
grant select on table public.marketplace_media_assets to authenticated;

revoke all on table public.marketplace_media_asset_links from public, anon, authenticated;
grant select on table public.marketplace_media_asset_links to authenticated;

drop policy if exists "marketplace_media_assets_select_own_or_mod" on public.marketplace_media_assets;
create policy "marketplace_media_assets_select_own_or_mod"
  on public.marketplace_media_assets
  for select
  to authenticated
  using (
    auth.uid() is not null
    and (
      owner_id = auth.uid()
      or public.has_op('moderation.read')
    )
  );

drop policy if exists "marketplace_media_asset_links_select_scoped" on public.marketplace_media_asset_links;
create policy "marketplace_media_asset_links_select_scoped"
  on public.marketplace_media_asset_links
  for select
  to authenticated
  using (
    auth.uid() is not null
    and (
      public.has_op('moderation.read')
      or exists (
        select 1
        from public.marketplace_listings l
        where l.id = listing_id
          and (
            l.owner_id = auth.uid()
            or (
              l.status = 'active'
              and l.moderation_status = 'clean'
              and (
                l.audience = 'global'
                or (
                  l.audience = 'college'
                  and l.college_id is not null
                  and l.college_id = (
                    select p.college_id
                    from public.profiles p
                    where p.id = auth.uid()
                  )
                )
              )
            )
          )
      )
    )
  );

create or replace function public.parse_marketplace_media_ref(p_url text)
returns table (
  storage_provider text,
  object_key text,
  owner_id uuid,
  canonical_url text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_url text := btrim(coalesce(p_url, ''));
  v_cfg record;
  v_match text[];
  v_origin text;
  v_owner_text text;
  v_file text;
  v_is_local boolean;
  v_ik_prefix text;
  v_ik_suffix text;
begin
  if v_url = '' or length(v_url) > 512 then
    return;
  end if;

  if v_url ~ '[@?#\\%]'
     or v_url ~ '[[:space:]]'
     or v_url like '%..%'
     or lower(v_url) ~ '(/campus/restricted/|backblazeb2\.com)' then
    return;
  end if;

  select
    c.allowed_supabase_origin,
    c.allowed_imagekit_endpoint,
    coalesce(c.allow_localhost_origin, false) as allow_localhost_origin
  into v_cfg
  from public.marketplace_media_config c
  where c.id = 1;

  -- Supabase `media` bucket object URL (strictly pinned to configured origin;
  -- supports historical <uid>/<file> backfill and new <uid>/marketplace/<file> uploads).
  v_match := regexp_match(
    v_url,
    '^(https://[a-z0-9-]+\.supabase\.co|http://(?:localhost|127\.0\.0\.1)(?::[0-9]+)?)/storage/v1/object/(?:public|authenticated)/media/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/((?:marketplace/)?[A-Za-z0-9][A-Za-z0-9._-]{0,180}\.(?:jpe?g|png|webp|gif))$',
    'i'
  );
  if v_match is not null then
    if v_cfg.allowed_supabase_origin is null then
      return;
    end if;
    v_origin := lower(v_match[1]);
    v_is_local := v_origin ~ '^http://(?:localhost|127\.0\.0\.1)(?::[0-9]+)?$';
    if v_is_local and not v_cfg.allow_localhost_origin then
      return;
    end if;
    if v_origin <> lower(v_cfg.allowed_supabase_origin) then
      return;
    end if;
    v_owner_text := lower(v_match[2]);
    v_file := v_match[3];
    storage_provider := 'supabase';
    object_key := v_owner_text || '/' || v_file;
    owner_id := v_owner_text::uuid;
    canonical_url := lower(v_cfg.allowed_supabase_origin) || '/storage/v1/object/public/media/' || v_owner_text || '/' || v_file;
    return next;
    return;
  end if;

  -- ImageKit public CDN folder ONLY (strictly pinned to configured endpoint;
  -- fails closed when allowed_imagekit_endpoint is null or tenant differs).
  if v_cfg.allowed_imagekit_endpoint is null then
    return;
  end if;
  v_ik_prefix := rtrim(v_cfg.allowed_imagekit_endpoint, '/');
  if left(v_url, length(v_ik_prefix) + 1) <> v_ik_prefix || '/' then
    return;
  end if;
  v_ik_suffix := substr(v_url, length(v_ik_prefix) + 1);
  v_match := regexp_match(
    v_ik_suffix,
    '^/campus/public/(posts|marketplace)/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/([A-Za-z0-9][A-Za-z0-9._-]{0,180}\.(?:jpe?g|png|webp|gif))$',
    'i'
  );
  if v_match is not null then
    v_owner_text := lower(v_match[2]);
    v_file := v_match[3];
    storage_provider := 'imagekit';
    object_key := '/campus/public/' || lower(v_match[1]) || '/' || v_owner_text || '/' || v_file;
    owner_id := v_owner_text::uuid;
    canonical_url := v_ik_prefix || object_key;
    return next;
    return;
  end if;
end $$;

revoke all on function public.parse_marketplace_media_ref(text) from public, anon;
grant execute on function public.parse_marketplace_media_ref(text) to authenticated;

-- Checks whether a Supabase `media` object key is already bound to posts,
-- communities branding, or event covers so existing objects cannot be repurposed
-- as Marketplace images (P7-02).
create or replace function public.is_marketplace_object_conflicting(
  p_object_key text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(btrim(coalesce(p_object_key, '')), '') = ''
    or exists (
      select 1
      from public.post_media_gate g
      where g.name = p_object_key
    )
    or exists (
      select 1
      from public.clubs c
      where (
        coalesce(c.logo_url, '') <> ''
        and c.logo_url ~ '^https?://[^/]+/storage/v1/object/(?:public|authenticated)/media/'
        and regexp_replace(c.logo_url, '^.*/storage/v1/object/(?:public|authenticated)/media/', '') = p_object_key
      )
      or (
        coalesce(c.cover_image_url, '') <> ''
        and c.cover_image_url ~ '^https?://[^/]+/storage/v1/object/(?:public|authenticated)/media/'
        and regexp_replace(c.cover_image_url, '^.*/storage/v1/object/(?:public|authenticated)/media/', '') = p_object_key
      )
    )
    or exists (
      select 1
      from public.events e
      where coalesce(e.cover_url, '') <> ''
        and e.cover_url ~ '^https?://[^/]+/storage/v1/object/(?:public|authenticated)/media/'
        and regexp_replace(e.cover_url, '^.*/storage/v1/object/(?:public|authenticated)/media/', '') = p_object_key
    );
$$;

revoke all on function public.is_marketplace_object_conflicting(text) from public, anon, authenticated;

create or replace function public.admin_check_marketplace_object_conflicts(
  p_object_key text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.is_marketplace_object_conflicting(p_object_key);
$$;

revoke all on function public.admin_check_marketplace_object_conflicts(text) from public, anon, authenticated;
grant execute on function public.admin_check_marketplace_object_conflicts(text) to service_role;

-- Pre-registered verified asset check (NO auto-upsert on listing create/update;
-- rejects unregistered ImageKit/Supabase URLs, post_media_gate reuse, missing/
-- altered Storage objects, and >5 MiB or disallowed MIME objects).
create or replace function public.assert_marketplace_image_owned(
  p_owner_id uuid,
  p_url text
)
returns table (
  asset_id uuid,
  storage_provider text,
  object_key text,
  owner_id uuid,
  canonical_url text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ref record;
  v_asset record;
  v_meta record;
  v_max_bytes integer;
  v_mime text;
begin
  if p_owner_id is null then
    raise exception 'Sign in to attach marketplace images.';
  end if;

  select r.storage_provider, r.object_key, r.owner_id, r.canonical_url
    into v_ref
  from public.parse_marketplace_media_ref(p_url) r
  limit 1;

  if v_ref.storage_provider is null then
    raise exception 'Listing images must be uploaded through CAMPUS.';
  end if;

  if v_ref.owner_id <> p_owner_id then
    raise exception 'Listing images must belong to your own uploads.';
  end if;

  select coalesce(c.max_image_bytes, 5242880)
    into v_max_bytes
  from public.marketplace_media_config c
  where c.id = 1;
  v_max_bytes := least(coalesce(v_max_bytes, 5242880), 5242880);

  select
    a.id,
    a.owner_id,
    a.canonical_url,
    a.verified_mime,
    a.verified_bytes,
    a.verification_method,
    a.external_file_id,
    a.verified_object_etag
  into v_asset
  from public.marketplace_media_assets a
  where a.storage_provider = v_ref.storage_provider
    and a.object_key = v_ref.object_key;

  if v_asset.id is null or v_asset.owner_id <> p_owner_id then
    raise exception 'Listing images must be verified through CAMPUS before attaching.';
  end if;

  if v_asset.verified_mime not in ('image/jpeg', 'image/png', 'image/webp', 'image/gif')
     or v_asset.verified_bytes is null
     or v_asset.verified_bytes <= 0
     or v_asset.verified_bytes > v_max_bytes then
    raise exception 'Listing image verification metadata is invalid.';
  end if;

  if v_ref.storage_provider = 'supabase' then
    select
      so.metadata ->> 'mimetype' as mime_type,
      so.metadata ->> 'size' as byte_size_text,
      so.metadata ->> 'eTag' as etag
    into v_meta
    from storage.objects so
    where so.bucket_id = 'media'
      and so.name = v_ref.object_key
      and (storage.foldername(so.name))[1] = p_owner_id::text
    limit 1;

    if not found then
      raise exception 'Listing images must be uploaded before attaching them.';
    end if;

    v_mime := lower(split_part(coalesce(v_meta.mime_type, ''), ';', 1));
    if v_mime not in ('image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif') then
      raise exception 'Listing images must be JPEG, PNG, WebP, or GIF.';
    end if;

    if coalesce(v_meta.byte_size_text, '') !~ '^[0-9]+$'
       or (v_meta.byte_size_text)::bigint <= 0
       or (v_meta.byte_size_text)::bigint > v_max_bytes
       or (v_meta.byte_size_text)::bigint <> v_asset.verified_bytes::bigint then
      raise exception 'Listing images must be 5 MB or smaller and unmodified since verification.';
    end if;

    -- Fail closed when either the registered asset eTag or Storage object eTag is missing/empty/mismatched (P7-08)
    if nullif(btrim(coalesce(v_asset.verified_object_etag, '')), '') is null
       or nullif(btrim(coalesce(v_meta.etag, '')), '') is null
       or btrim(v_meta.etag) <> btrim(v_asset.verified_object_etag) then
      raise exception 'Listing image changed after verification — please re-upload.';
    end if;

    if public.is_marketplace_object_conflicting(v_ref.object_key) then
      raise exception 'This media object cannot be reused as a marketplace image.';
    end if;
  elsif v_asset.verification_method not in ('edge_proxy_magic_bytes', 'edge_backfill_verified')
     or (
       v_asset.verification_method = 'edge_proxy_magic_bytes'
       and nullif(btrim(coalesce(v_asset.external_file_id, '')), '') is null
     ) then
    raise exception 'Listing images must be verified through CAMPUS before attaching.';
  end if;

  asset_id := v_asset.id;
  storage_provider := v_ref.storage_provider;
  object_key := v_ref.object_key;
  owner_id := v_ref.owner_id;
  canonical_url := v_ref.canonical_url;
  return next;
end $$;

revoke all on function public.assert_marketplace_image_owned(uuid, text) from public, anon, authenticated;

-- Service-role-only asset registration RPC invoked exclusively by the
-- `marketplace-media-verify` Edge Function after real raster decode & size inspection.
drop function if exists public.register_marketplace_media_asset(text);
drop function if exists public.verify_and_upsert_marketplace_asset(uuid, text);
drop function if exists public.admin_register_verified_marketplace_asset(uuid, text, text, text, text, integer, text, text);
drop function if exists public.admin_register_verified_marketplace_asset(uuid, text, text, text, text, integer, text, text, uuid);

create or replace function public.admin_get_marketplace_storage_object_meta(
  p_object_key text
)
returns table (
  object_exists boolean,
  owner_text text,
  mime_type text,
  byte_size bigint,
  etag text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_row record;
begin
  if coalesce(btrim(coalesce(p_object_key, '')), '') = '' then
    object_exists := false;
    return next;
    return;
  end if;

  select
    split_part(so.name, '/', 1) as path_owner,
    lower(split_part(coalesce(so.metadata ->> 'mimetype', ''), ';', 1)) as norm_mime,
    case
      when coalesce(so.metadata ->> 'size', '') ~ '^[0-9]+$' then (so.metadata ->> 'size')::bigint
      else null
    end as parsed_size,
    nullif(btrim(coalesce(so.metadata ->> 'eTag', '')), '') as norm_etag
  into v_row
  from storage.objects so
  where so.bucket_id = 'media'
    and so.name = p_object_key
  limit 1;

  if not found then
    object_exists := false;
    return next;
    return;
  end if;

  object_exists := true;
  owner_text := lower(v_row.path_owner);
  mime_type := case when v_row.norm_mime = 'image/jpg' then 'image/jpeg' else v_row.norm_mime end;
  byte_size := v_row.parsed_size;
  etag := v_row.norm_etag;
  return next;
end $$;

revoke all on function public.admin_get_marketplace_storage_object_meta(text) from public, anon, authenticated;
grant execute on function public.admin_get_marketplace_storage_object_meta(text) to service_role;

drop function if exists public.admin_register_verified_marketplace_asset(uuid, text, text, text, text, integer, text, text, uuid, text);

create or replace function public.admin_register_verified_marketplace_asset(
  p_owner_id uuid,
  p_provider text,
  p_object_key text,
  p_canonical_url text,
  p_verified_mime text,
  p_verified_bytes integer,
  p_verification_method text,
  p_external_file_id text default null,
  p_storage_intent_id uuid default null,
  p_expected_etag text default null,
  p_claim_token uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ref record;
  v_max_bytes integer;
  v_existing_owner uuid;
  v_etag text := null;
  v_meta_size text := null;
  v_meta_mime text := null;
  v_expected_etag text := nullif(btrim(coalesce(p_expected_etag, '')), '');
  v_ext_file_id text := nullif(btrim(coalesce(p_external_file_id, '')), '');
  v_intent record;
  v_asset_id uuid;
begin
  if p_owner_id is null then
    raise exception 'Owner ID is required.';
  end if;
  if p_provider not in ('supabase', 'imagekit') then
    raise exception 'Invalid storage provider.';
  end if;
  if p_verified_mime not in ('image/jpeg', 'image/png', 'image/webp', 'image/gif') then
    raise exception 'Unsupported verified image MIME type.';
  end if;
  if p_verification_method not in ('edge_proxy_magic_bytes', 'edge_storage_inspect', 'edge_backfill_verified') then
    raise exception 'Unsupported verification method.';
  end if;

  select coalesce(c.max_image_bytes, 5242880)
    into v_max_bytes
  from public.marketplace_media_config c
  where c.id = 1;
  v_max_bytes := least(coalesce(v_max_bytes, 5242880), 5242880);

  if p_verified_bytes is null or p_verified_bytes <= 0 or p_verified_bytes > v_max_bytes then
    raise exception 'Verified image byte count must be between 1 and 5242880.';
  end if;

  select r.storage_provider, r.object_key, r.owner_id, r.canonical_url
    into v_ref
  from public.parse_marketplace_media_ref(p_canonical_url) r
  limit 1;

  if v_ref.storage_provider is null
     or v_ref.storage_provider <> p_provider
     or v_ref.object_key <> p_object_key
     or v_ref.owner_id <> p_owner_id then
    raise exception 'Verified asset reference does not match pinned CAMPUS origin or owner.';
  end if;

  if p_provider = 'imagekit' then
    if p_verification_method = 'edge_storage_inspect' then
      raise exception 'Invalid verification method for ImageKit asset.';
    end if;
    if p_verification_method = 'edge_proxy_magic_bytes' and v_ext_file_id is null then
      raise exception 'ImageKit fileId is required for verified uploads.';
    end if;
  end if;

  if p_provider = 'supabase' then
    if p_verification_method = 'edge_proxy_magic_bytes' then
      raise exception 'Invalid verification method for Supabase Storage asset.';
    end if;

    select
      so.metadata ->> 'eTag',
      so.metadata ->> 'size',
      lower(split_part(coalesce(so.metadata ->> 'mimetype', ''), ';', 1))
    into v_etag, v_meta_size, v_meta_mime
    from storage.objects so
    where so.bucket_id = 'media'
      and so.name = p_object_key
      and (storage.foldername(so.name))[1] = p_owner_id::text
    for update
    limit 1;

    if not found then
      raise exception 'Storage object must exist before registration.';
    end if;

    -- P7-08 / P8-02 fail-closed: require valid integer size matching p_verified_bytes,
    -- matching normalized MIME, non-empty eTag, and exact pre-decode eTag match when pinned.
    if coalesce(v_meta_size, '') !~ '^[0-9]+$'
       or (v_meta_size)::bigint <> p_verified_bytes::bigint then
      raise exception 'Verified byte count does not match Storage object size.';
    end if;

    v_meta_mime := case when v_meta_mime = 'image/jpg' then 'image/jpeg' else v_meta_mime end;
    if v_meta_mime <> p_verified_mime then
      raise exception 'Storage object MIME type does not match verified raster image format.';
    end if;

    v_etag := nullif(btrim(coalesce(v_etag, '')), '');
    if v_etag is null then
      raise exception 'Storage object eTag is required before marketplace registration.';
    end if;
    if v_expected_etag is not null and v_etag <> v_expected_etag then
      raise exception 'Storage object eTag changed during verification.';
    end if;

    if public.is_marketplace_object_conflicting(p_object_key) then
      raise exception 'This media object cannot be reused as a marketplace image.';
    end if;

    if p_verification_method = 'edge_storage_inspect' then
      if p_storage_intent_id is null then
        raise exception 'A valid marketplace upload intent is required.';
      end if;
      if p_object_key !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/marketplace/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|webp|gif)$' then
        raise exception 'New marketplace uploads must use a server-allocated marketplace object path.';
      end if;

      update public.marketplace_upload_intents ui
         set consumed_at = now(),
             claimed_at = null,
             claim_token = null
       where ui.id = p_storage_intent_id
         and ui.owner_id = p_owner_id
         and ui.object_key = p_object_key
         and ui.consumed_at is null
         and ui.expires_at > now()
         and (
           (p_claim_token is not null and ui.claim_token = p_claim_token)
           or (p_claim_token is null and ui.claim_token is null)
         )
      returning ui.id into v_intent;

      if v_intent.id is null then
        raise exception 'Marketplace upload intent is missing, expired, mismatched, superseded, or already consumed.';
      end if;
    end if;
  end if;

  select a.id, a.owner_id
    into v_asset_id, v_existing_owner
  from public.marketplace_media_assets a
  where a.storage_provider = p_provider
    and a.object_key = p_object_key;

  if v_asset_id is not null and v_existing_owner <> p_owner_id then
    raise exception 'Listing images must belong to your own uploads.';
  end if;

  insert into public.marketplace_media_assets (
    owner_id,
    storage_provider,
    object_key,
    canonical_url,
    verified_mime,
    verified_bytes,
    verification_method,
    external_file_id,
    verified_object_etag,
    storage_intent_id,
    verified_at
  ) values (
    p_owner_id,
    p_provider,
    p_object_key,
    v_ref.canonical_url,
    p_verified_mime,
    p_verified_bytes,
    p_verification_method,
    v_ext_file_id,
    v_etag,
    case when p_verification_method = 'edge_storage_inspect' then p_storage_intent_id else null end,
    now()
  )
  on conflict (storage_provider, object_key) do update
    set canonical_url = excluded.canonical_url,
        verified_mime = excluded.verified_mime,
        verified_bytes = excluded.verified_bytes,
        verification_method = excluded.verification_method,
        external_file_id = coalesce(excluded.external_file_id, public.marketplace_media_assets.external_file_id),
        verified_object_etag = excluded.verified_object_etag,
        storage_intent_id = coalesce(excluded.storage_intent_id, public.marketplace_media_assets.storage_intent_id),
        verified_at = now()
    where public.marketplace_media_assets.owner_id = excluded.owner_id
  returning id into v_asset_id;

  if v_asset_id is null then
    raise exception 'Listing images must belong to your own uploads.';
  end if;

  return v_asset_id;
end $$;

revoke all on function public.admin_register_verified_marketplace_asset(uuid, text, text, text, text, integer, text, text, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.admin_register_verified_marketplace_asset(uuid, text, text, text, text, integer, text, text, uuid, text, uuid) to service_role;

create or replace function public.consume_marketplace_rate_limit(
  p_bucket text,
  p_limit integer default 30,
  p_window_seconds integer default 60
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_bucket text := nullif(btrim(coalesce(p_bucket, '')), '');
  v_window_sec integer := greatest(1, least(coalesce(p_window_seconds, 60), 3600));
  v_limit integer := greatest(1, least(coalesce(p_limit, 30), 10000));
  v_window_start timestamptz;
  v_count integer;
begin
  if v_bucket is null or length(v_bucket) > 160 then
    raise exception 'Invalid rate-limit bucket key.';
  end if;

  v_window_start := to_timestamp(
    floor(extract(epoch from now()) / v_window_sec) * v_window_sec
  );

  delete from public.marketplace_verify_rate_limits rl
  where rl.ctid in (
    select r2.ctid
    from public.marketplace_verify_rate_limits r2
    where r2.window_start < now() - interval '1 hour'
    limit 200
  );

  insert into public.marketplace_verify_rate_limits (bucket_key, window_start, request_count)
  values (v_bucket, v_window_start, 1)
  on conflict (bucket_key, window_start) do update
    set request_count = public.marketplace_verify_rate_limits.request_count + 1
  returning request_count into v_count;

  return v_count <= v_limit;
end $$;

revoke all on function public.consume_marketplace_rate_limit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.consume_marketplace_rate_limit(text, integer, integer) to service_role;

create or replace function public.admin_create_marketplace_upload_intent(
  p_owner_id uuid,
  p_ext text
)
returns table (
  intent_id uuid,
  object_key text,
  canonical_url text,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ext text := lower(btrim(coalesce(p_ext, '')));
  v_origin text;
  v_key text;
  v_url text;
  v_id uuid;
  v_exp timestamptz;
begin
  if p_owner_id is null then
    raise exception 'Owner ID is required.';
  end if;
  if v_ext = 'jpeg' then
    v_ext := 'jpg';
  end if;
  if v_ext not in ('jpg', 'png', 'webp', 'gif') then
    raise exception 'Unsupported upload image extension.';
  end if;

  select c.allowed_supabase_origin
    into v_origin
  from public.marketplace_media_config c
  where c.id = 1;

  if v_origin is null then
    raise exception 'Marketplace Supabase origin is not configured.';
  end if;

  v_key := lower(p_owner_id::text) || '/marketplace/' || gen_random_uuid()::text || '.' || v_ext;
  v_url := lower(v_origin) || '/storage/v1/object/public/media/' || v_key;

  delete from public.marketplace_upload_intents ui
  where ui.id in (
    select u2.id
    from public.marketplace_upload_intents u2
    where u2.consumed_at is null
      and u2.expires_at < now() - interval '1 hour'
    limit 200
  );

  insert into public.marketplace_upload_intents (
    owner_id,
    object_key,
    canonical_url,
    expected_ext
  ) values (
    p_owner_id,
    v_key,
    v_url,
    v_ext
  )
  returning id, marketplace_upload_intents.expires_at into v_id, v_exp;

  intent_id := v_id;
  object_key := v_key;
  canonical_url := v_url;
  expires_at := v_exp;
  return next;
end $$;

revoke all on function public.admin_create_marketplace_upload_intent(uuid, text) from public, anon, authenticated;
grant execute on function public.admin_create_marketplace_upload_intent(uuid, text) to service_role;

drop function if exists public.admin_claim_marketplace_upload_intent(uuid, uuid, text);
drop function if exists public.admin_release_marketplace_upload_intent(uuid, boolean);
drop function if exists public.admin_list_pending_orphan_cleanups(integer);
drop function if exists public.admin_mark_orphan_cleanup_resolved(uuid);
drop function if exists public.admin_record_orphan_cleanup_attempt(uuid, text);

-- Per-claim token lease (90s default > max sequential upstream verify steps) (P9-05)
create or replace function public.admin_claim_marketplace_upload_intent(
  p_intent_id uuid,
  p_owner_id uuid,
  p_object_key text,
  p_lease_seconds integer default 90
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lease_sec integer := greatest(30, least(coalesce(p_lease_seconds, 90), 300));
  v_token uuid := gen_random_uuid();
  v_claimed uuid;
begin
  if p_intent_id is null or p_owner_id is null or coalesce(btrim(coalesce(p_object_key, '')), '') = '' then
    return null;
  end if;

  update public.marketplace_upload_intents ui
     set claimed_at = now(),
         claim_token = v_token
   where ui.id = p_intent_id
     and ui.owner_id = p_owner_id
     and ui.object_key = p_object_key
     and ui.consumed_at is null
     and ui.expires_at > now()
     and (ui.claimed_at is null or ui.claimed_at < now() - make_interval(secs => v_lease_sec))
  returning ui.claim_token into v_claimed;

  return v_claimed;
end $$;

revoke all on function public.admin_claim_marketplace_upload_intent(uuid, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.admin_claim_marketplace_upload_intent(uuid, uuid, text, integer) to service_role;

create or replace function public.admin_release_marketplace_upload_intent(
  p_intent_id uuid,
  p_claim_token uuid,
  p_mark_consumed boolean default false
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if p_intent_id is null or p_claim_token is null then
    return false;
  end if;

  if coalesce(p_mark_consumed, false) then
    update public.marketplace_upload_intents ui
       set consumed_at = coalesce(ui.consumed_at, now()),
           claimed_at = null,
           claim_token = null
     where ui.id = p_intent_id
       and ui.claim_token = p_claim_token
       and ui.consumed_at is null
    returning ui.id into v_id;
  else
    update public.marketplace_upload_intents ui
       set claimed_at = null,
           claim_token = null
     where ui.id = p_intent_id
       and ui.claim_token = p_claim_token
       and ui.consumed_at is null
    returning ui.id into v_id;
  end if;

  return v_id is not null;
end $$;

revoke all on function public.admin_release_marketplace_upload_intent(uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.admin_release_marketplace_upload_intent(uuid, uuid, boolean) to service_role;

create or replace function public.admin_cleanup_expired_marketplace_state(
  p_batch_size integer default 500
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_batch_size, 500), 5000));
  v_intents_deleted integer := 0;
  v_rate_deleted integer := 0;
begin
  delete from public.marketplace_upload_intents ui
  where ui.id in (
    select u2.id
    from public.marketplace_upload_intents u2
    where u2.consumed_at is null
      and u2.expires_at < now() - interval '1 hour'
    limit v_limit
  );
  get diagnostics v_intents_deleted = row_count;

  delete from public.marketplace_verify_rate_limits rl
  where rl.ctid in (
    select r2.ctid
    from public.marketplace_verify_rate_limits r2
    where r2.window_start < now() - interval '1 hour'
    limit v_limit
  );
  get diagnostics v_rate_deleted = row_count;

  return jsonb_build_object(
    'expired_intents_deleted', v_intents_deleted,
    'expired_rate_windows_deleted', v_rate_deleted
  );
end $$;

revoke all on function public.admin_cleanup_expired_marketplace_state(integer) from public, anon, authenticated;
grant execute on function public.admin_cleanup_expired_marketplace_state(integer) to service_role;

-- Atomic FOR UPDATE SKIP LOCKED orphan-queue worker lease claiming (P9-02)
create or replace function public.admin_claim_pending_orphan_cleanups(
  p_limit integer default 50,
  p_lease_seconds integer default 60
)
returns table (
  id uuid,
  owner_id uuid,
  external_file_id text,
  object_key text,
  reason text,
  attempts integer,
  created_at timestamptz,
  claim_token uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 200));
  v_lease_sec integer := greatest(15, least(coalesce(p_lease_seconds, 60), 600));
  v_token uuid := gen_random_uuid();
begin
  return query
  with picked as (
    select q.id
    from public.marketplace_orphan_cleanup_queue q
    where q.resolved_at is null
      and q.attempts < 20
      and (q.claimed_at is null or q.claimed_at < now() - make_interval(secs => v_lease_sec))
    order by q.created_at asc, q.id asc
    limit v_limit
    for update skip locked
  )
  update public.marketplace_orphan_cleanup_queue q
     set claimed_at = now(),
         claim_token = v_token
    from picked
   where q.id = picked.id
  returning
    q.id,
    q.owner_id,
    q.external_file_id,
    q.object_key,
    q.reason,
    q.attempts,
    q.created_at,
    q.claim_token;
end $$;

revoke all on function public.admin_claim_pending_orphan_cleanups(integer, integer) from public, anon, authenticated;
grant execute on function public.admin_claim_pending_orphan_cleanups(integer, integer) to service_role;

create or replace function public.admin_mark_orphan_cleanup_resolved(
  p_queue_id uuid,
  p_claim_token uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if p_queue_id is null or p_claim_token is null then
    return false;
  end if;

  update public.marketplace_orphan_cleanup_queue q
     set resolved_at = now(),
         last_error = null,
         claimed_at = null,
         claim_token = null
   where q.id = p_queue_id
     and q.claim_token = p_claim_token
     and q.resolved_at is null
  returning q.id into v_id;

  return v_id is not null;
end $$;

revoke all on function public.admin_mark_orphan_cleanup_resolved(uuid, uuid) from public, anon, authenticated;
grant execute on function public.admin_mark_orphan_cleanup_resolved(uuid, uuid) to service_role;

create or replace function public.admin_record_orphan_cleanup_attempt(
  p_queue_id uuid,
  p_claim_token uuid,
  p_error text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if p_queue_id is null or p_claim_token is null then
    return false;
  end if;

  update public.marketplace_orphan_cleanup_queue q
     set attempts = q.attempts + 1,
         last_error = left(coalesce(nullif(btrim(p_error), ''), 'cleanup_attempt_failed'), 256),
         claimed_at = null,
         claim_token = null
   where q.id = p_queue_id
     and q.claim_token = p_claim_token
     and q.resolved_at is null
  returning q.id into v_id;

  return v_id is not null;
end $$;

revoke all on function public.admin_record_orphan_cleanup_attempt(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.admin_record_orphan_cleanup_attempt(uuid, uuid, text) to service_role;

create or replace function public.admin_record_marketplace_orphan_cleanup(
  p_owner_id uuid,
  p_external_file_id text,
  p_object_key text,
  p_reason text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  insert into public.marketplace_orphan_cleanup_queue (
    owner_id,
    external_file_id,
    object_key,
    reason
  ) values (
    p_owner_id,
    left(coalesce(nullif(btrim(p_external_file_id), ''), 'unknown'), 256),
    left(coalesce(nullif(btrim(p_object_key), ''), 'unknown'), 512),
    left(coalesce(nullif(btrim(p_reason), ''), 'cleanup_failed'), 256)
  )
  returning id into v_id;

  return v_id;
end $$;

revoke all on function public.admin_record_marketplace_orphan_cleanup(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.admin_record_marketplace_orphan_cleanup(uuid, text, text, text) to service_role;

create or replace function public.sync_listing_media_assets(
  p_listing_id uuid,
  p_owner_id uuid,
  p_images text[]
)
returns text[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_img text;
  v_ref record;
  v_asset_ids uuid[] := '{}'::uuid[];
  v_out text[] := '{}'::text[];
begin
  if p_listing_id is null or p_owner_id is null then
    raise exception 'Invalid listing asset synchronization context.';
  end if;

  foreach v_img in array coalesce(p_images, '{}'::text[]) loop
    select r.asset_id, r.canonical_url
      into v_ref
    from public.assert_marketplace_image_owned(p_owner_id, v_img) r
    limit 1;

    if v_ref.asset_id is null then
      raise exception 'Listing images must be verified through CAMPUS before attaching.';
    end if;

    insert into public.marketplace_media_asset_links (asset_id, listing_id)
    values (v_ref.asset_id, p_listing_id)
    on conflict (asset_id, listing_id) do nothing;

    v_asset_ids := array_append(v_asset_ids, v_ref.asset_id);
    v_out := array_append(v_out, v_ref.canonical_url);
  end loop;

  delete from public.marketplace_media_asset_links lnk
  where lnk.listing_id = p_listing_id
    and (
      cardinality(v_asset_ids) = 0
      or not (lnk.asset_id = any(v_asset_ids))
    );

  return v_out;
end $$;

revoke all on function public.sync_listing_media_assets(uuid, uuid, text[]) from public, anon, authenticated;

-- Idempotent canonical URL refresh helper restricted to service_role (P7-01).
-- Never trusts URL shape or unverified Storage metadata to insert assets!
-- Legacy/unverified assets MUST be verified by actual byte download + raster
-- decoding via `marketplace-media-verify` (`action = 'backfill_verify'`).
create or replace function public.backfill_marketplace_media_assets()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cfg record;
  v_assets_refreshed integer := 0;
  v_listings_refreshed integer := 0;
  v_unverified_candidates integer := 0;
  v_visible_storage_count integer := 0;
begin
  select
    c.allowed_supabase_origin,
    c.allowed_imagekit_endpoint
  into v_cfg
  from public.marketplace_media_config c
  where c.id = 1;

  select count(*)::integer
    into v_visible_storage_count
  from storage.objects so
  where so.bucket_id = 'media';

  update public.marketplace_media_assets a
     set canonical_url = case
       when a.storage_provider = 'supabase' and v_cfg.allowed_supabase_origin is not null then
         lower(v_cfg.allowed_supabase_origin) || '/storage/v1/object/public/media/' || a.object_key
       when a.storage_provider = 'imagekit' and v_cfg.allowed_imagekit_endpoint is not null then
         rtrim(v_cfg.allowed_imagekit_endpoint, '/') || a.object_key
       else a.canonical_url
     end
   where (
     a.storage_provider = 'supabase'
     and v_cfg.allowed_supabase_origin is not null
     and a.canonical_url is distinct from (lower(v_cfg.allowed_supabase_origin) || '/storage/v1/object/public/media/' || a.object_key)
   )
   or (
     a.storage_provider = 'imagekit'
     and v_cfg.allowed_imagekit_endpoint is not null
     and a.canonical_url is distinct from (rtrim(v_cfg.allowed_imagekit_endpoint, '/') || a.object_key)
   );
  get diagnostics v_assets_refreshed = row_count;

  with desired_images as (
    select
      l.id as listing_id,
      array_agg(
        coalesce(
          (
            select a.canonical_url
            from public.marketplace_media_asset_links lnk
            join public.marketplace_media_assets a on a.id = lnk.asset_id
            join lateral public.parse_marketplace_media_ref(u.img) r on true
            where lnk.listing_id = l.id
              and a.owner_id = l.owner_id
              and a.storage_provider = r.storage_provider
              and a.object_key = r.object_key
            order by a.verified_at desc, a.id asc
            limit 1
          ),
          u.img
        )
        order by u.ord
      ) as next_images
    from public.marketplace_listings l
    cross join lateral unnest(coalesce(l.images, '{}'::text[])) with ordinality as u(img, ord)
    where exists (
      select 1 from public.marketplace_media_asset_links lnk
      where lnk.listing_id = l.id
    )
    group by l.id
  )
  update public.marketplace_listings l
     set images = di.next_images
    from desired_images di
   where l.id = di.listing_id
     and l.images is distinct from di.next_images;
  get diagnostics v_listings_refreshed = row_count;

  select count(*)::integer
    into v_unverified_candidates
  from public.marketplace_listings l
  cross join lateral unnest(coalesce(l.images, '{}'::text[])) as u(img)
  where not exists (
    select 1
    from public.parse_marketplace_media_ref(u.img) r
    join public.marketplace_media_assets a
      on a.storage_provider = r.storage_provider
     and a.object_key = r.object_key
     and a.owner_id = l.owner_id
    join public.marketplace_media_asset_links lnk
      on lnk.asset_id = a.id
     and lnk.listing_id = l.id
  );

  return jsonb_build_object(
    'assets_refreshed', v_assets_refreshed,
    'listings_refreshed', v_listings_refreshed,
    'assets_upserted', 0,
    'links_inserted', 0,
    'unverified_candidates', v_unverified_candidates,
    'visible_media_storage_objects', v_visible_storage_count
  );
end $$;

revoke all on function public.backfill_marketplace_media_assets() from public, anon, authenticated;
grant execute on function public.backfill_marketplace_media_assets() to service_role;

create or replace function public.admin_list_unverified_marketplace_backfill_candidates(
  p_limit integer default 100
)
returns table (
  listing_id uuid,
  listing_owner_id uuid,
  listing_audience text,
  raw_url text,
  storage_provider text,
  object_key text,
  parsed_owner_id uuid,
  canonical_url text,
  existing_asset_id uuid,
  conflict_detected boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    l.id as listing_id,
    l.owner_id as listing_owner_id,
    l.audience as listing_audience,
    u.img as raw_url,
    r.storage_provider,
    r.object_key,
    r.owner_id as parsed_owner_id,
    r.canonical_url,
    a.id as existing_asset_id,
    case
      when r.storage_provider = 'supabase' then public.is_marketplace_object_conflicting(r.object_key)
      else false
    end as conflict_detected
  from public.marketplace_listings l
  cross join lateral unnest(coalesce(l.images, '{}'::text[])) with ordinality as u(img, ord)
  left join lateral public.parse_marketplace_media_ref(u.img) r on true
  left join public.marketplace_media_assets a
    on a.storage_provider = r.storage_provider
   and a.object_key = r.object_key
   and a.owner_id = l.owner_id
  left join public.marketplace_media_asset_links lnk
    on lnk.asset_id = a.id
   and lnk.listing_id = l.id
  where lnk.asset_id is null
  order by l.created_at asc, l.id asc, u.ord asc
  limit greatest(1, least(coalesce(p_limit, 100), 500));
$$;

revoke all on function public.admin_list_unverified_marketplace_backfill_candidates(integer) from public, anon, authenticated;
grant execute on function public.admin_list_unverified_marketplace_backfill_candidates(integer) to service_role;

create or replace function public.admin_record_marketplace_backfill_outcome(
  p_run_id uuid,
  p_listing_id uuid,
  p_owner_id uuid,
  p_provider text,
  p_object_key text,
  p_raw_url text,
  p_disposition text,
  p_reason text,
  p_verified_mime text default null,
  p_verified_bytes integer default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  insert into public.marketplace_backfill_audit (
    run_id,
    listing_id,
    owner_id,
    storage_provider,
    object_key,
    raw_url,
    disposition,
    reason,
    verified_mime,
    verified_bytes
  ) values (
    p_run_id,
    p_listing_id,
    p_owner_id,
    p_provider,
    p_object_key,
    coalesce(p_raw_url, ''),
    p_disposition,
    coalesce(nullif(btrim(p_reason), ''), p_disposition),
    p_verified_mime,
    p_verified_bytes
  )
  returning id into v_id;

  return v_id;
end $$;

revoke all on function public.admin_record_marketplace_backfill_outcome(uuid, uuid, uuid, text, text, text, text, text, text, integer) from public, anon, authenticated;
grant execute on function public.admin_record_marketplace_backfill_outcome(uuid, uuid, uuid, text, text, text, text, text, text, integer) to service_role;

create or replace function public.admin_link_verified_backfill_asset(
  p_asset_id uuid,
  p_listing_id uuid,
  p_owner_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ok boolean := false;
begin
  if p_asset_id is null or p_listing_id is null or p_owner_id is null then
    raise exception 'Asset, listing, and owner IDs are required.';
  end if;

  insert into public.marketplace_media_asset_links (asset_id, listing_id)
  select a.id, l.id
  from public.marketplace_media_assets a
  join public.marketplace_listings l on l.id = p_listing_id
  where a.id = p_asset_id
    and a.owner_id = p_owner_id
    and l.owner_id = p_owner_id
    and (a.storage_provider <> 'imagekit' or l.audience = 'global')
  on conflict (asset_id, listing_id) do nothing;

  select exists (
    select 1
    from public.marketplace_media_asset_links lnk
    where lnk.asset_id = p_asset_id
      and lnk.listing_id = p_listing_id
  ) into v_ok;

  return v_ok;
end $$;

revoke all on function public.admin_link_verified_backfill_asset(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.admin_link_verified_backfill_asset(uuid, uuid, uuid) to service_role;

-- Atomic single-transaction verified backfill registration + listing link + audit log (P8-04)
create or replace function public.admin_register_and_link_backfill_asset(
  p_run_id uuid,
  p_listing_id uuid,
  p_owner_id uuid,
  p_provider text,
  p_object_key text,
  p_canonical_url text,
  p_verified_mime text,
  p_verified_bytes integer,
  p_expected_etag text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_asset_id uuid;
  v_linked boolean := false;
begin
  if p_run_id is null or p_listing_id is null or p_owner_id is null then
    raise exception 'Run, listing, and owner IDs are required for atomic backfill.';
  end if;

  v_asset_id := public.admin_register_verified_marketplace_asset(
    p_owner_id,
    p_provider,
    p_object_key,
    p_canonical_url,
    p_verified_mime,
    p_verified_bytes,
    'edge_backfill_verified',
    null,
    null,
    p_expected_etag
  );

  v_linked := public.admin_link_verified_backfill_asset(v_asset_id, p_listing_id, p_owner_id);
  if not v_linked then
    raise exception 'Could not link verified backfill asset to listing.';
  end if;

  insert into public.marketplace_backfill_audit (
    run_id,
    listing_id,
    owner_id,
    storage_provider,
    object_key,
    raw_url,
    disposition,
    reason,
    verified_mime,
    verified_bytes
  ) values (
    p_run_id,
    p_listing_id,
    p_owner_id,
    p_provider,
    p_object_key,
    p_canonical_url,
    'verified_and_registered',
    'verified_raster_and_linked',
    p_verified_mime,
    p_verified_bytes
  );

  return v_asset_id;
end $$;

revoke all on function public.admin_register_and_link_backfill_asset(uuid, uuid, uuid, text, text, text, text, integer, text) from public, anon, authenticated;
grant execute on function public.admin_register_and_link_backfill_asset(uuid, uuid, uuid, text, text, text, text, integer, text) to service_role;

create or replace function public.configure_marketplace_media_origin(
  p_supabase_origin text,
  p_imagekit_endpoint text default null,
  p_max_image_bytes integer default 5242880,
  p_allow_localhost boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_origin text := nullif(rtrim(btrim(coalesce(p_supabase_origin, '')), '/'), '');
  v_ik text := nullif(rtrim(btrim(coalesce(p_imagekit_endpoint, '')), '/'), '');
  v_bytes integer := coalesce(p_max_image_bytes, 5242880);
begin
  if v_origin is null then
    raise exception 'allowed_supabase_origin is required.';
  end if;
  if v_bytes < 1024 or v_bytes > 5242880 then
    raise exception 'Marketplace max_image_bytes must be between 1024 and 5242880.';
  end if;

  insert into public.marketplace_media_config (
    id,
    allowed_supabase_origin,
    allowed_imagekit_endpoint,
    max_image_bytes,
    allow_localhost_origin,
    updated_at
  ) values (
    1,
    lower(v_origin),
    v_ik,
    v_bytes,
    coalesce(p_allow_localhost, false),
    now()
  )
  on conflict (id) do update
    set allowed_supabase_origin = excluded.allowed_supabase_origin,
        allowed_imagekit_endpoint = excluded.allowed_imagekit_endpoint,
        max_image_bytes = excluded.max_image_bytes,
        allow_localhost_origin = excluded.allow_localhost_origin,
        updated_at = now();

  return public.backfill_marketplace_media_assets();
end $$;

revoke all on function public.configure_marketplace_media_origin(text, text, integer, boolean) from public, anon, authenticated;
grant execute on function public.configure_marketplace_media_origin(text, text, integer, boolean) to service_role;

-- Tighten listing write validation and bind assets atomically on create/update
create or replace function public.assert_listing_payload(
  p_title text,
  p_description text,
  p_category text,
  p_tx_type text,
  p_condition text,
  p_brand text,
  p_model text,
  p_quantity integer,
  p_price numeric,
  p_negotiable boolean,
  p_budget_max numeric,
  p_exchange_for text,
  p_images text[],
  p_audience text,
  p_handover text,
  p_handover_spot text,
  p_college_id uuid,
  p_status text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_img text;
  v_provider text;
begin
  if v_me is null then
    raise exception 'Sign in to list an item.';
  end if;
  if p_title is null or length(btrim(p_title)) < 3 or length(btrim(p_title)) > 120 then
    raise exception 'Add a title between 3 and 120 characters.';
  end if;
  if p_description is null or length(btrim(p_description)) < 10 or length(btrim(p_description)) > 4000 then
    raise exception 'Add a full description (10–4000 characters) so buyers know what to expect.';
  end if;
  if p_category is null or p_category not in (
    'Books & Study Materials', 'Electronics', 'Engineering & Lab Equipment',
    'Hostel & Room Essentials', 'Cycles & Mobility', 'Fashion & Accessories',
    'Sports & Fitness', 'Art & Creativity', 'Furniture', 'Free & Exchange', 'Other'
  ) then
    raise exception 'Pick a marketplace category for this item.';
  end if;
  if p_tx_type not in ('for_sale', 'free', 'exchange', 'wanted') then
    raise exception 'Choose what kind of listing this is.';
  end if;
  if p_tx_type = 'wanted' then
    if p_condition is not null then
      raise exception 'Wanted requests do not have a condition yet.';
    end if;
  else
    if p_condition is null or p_condition not in ('new', 'like_new', 'good', 'fair', 'parts') then
      raise exception 'Pick the item condition.';
    end if;
  end if;
  if p_brand is not null and length(p_brand) > 60 then
    raise exception 'Brand names are at most 60 characters.';
  end if;
  if p_model is not null and length(p_model) > 60 then
    raise exception 'Model names are at most 60 characters.';
  end if;
  if p_quantity is null or p_quantity < 1 or p_quantity > 999 then
    raise exception 'Quantity must be between 1 and 999.';
  end if;

  if p_tx_type = 'for_sale' then
    if p_price is null or p_price < 0 then
      raise exception 'For-sale listings need an asking price of 0 or more.';
    end if;
  elsif p_tx_type = 'free' then
    if p_price is not null then
      raise exception 'Free listings cannot carry a price.';
    end if;
  elsif p_tx_type = 'exchange' then
    if p_exchange_for is null or length(btrim(p_exchange_for)) < 3 then
      raise exception 'Describe what you would accept in exchange.';
    end if;
    if length(btrim(p_exchange_for)) > 500 then
      raise exception 'Keep the exchange note under 500 characters.';
    end if;
    if p_price is not null then
      raise exception 'Exchange listings cannot carry an asking price.';
    end if;
  else
    if p_budget_max is not null and p_budget_max < 0 then
      raise exception 'Budgets cannot be negative.';
    end if;
  end if;

  if p_images is not null and coalesce(array_length(p_images, 1), 0) > 8 then
    raise exception 'A listing can hold at most 8 images.';
  end if;

  if p_audience not in ('college', 'global') then
    raise exception 'Choose who this listing reaches.';
  end if;

  foreach v_img in array coalesce(p_images, '{}'::text[]) loop
    select r.storage_provider
      into v_provider
    from public.assert_marketplace_image_owned(v_me, v_img) r
    limit 1;

    if p_audience = 'college' and v_provider = 'imagekit' then
      raise exception 'College-only listings must use private CAMPUS storage images.';
    end if;
  end loop;
  if p_handover not in ('campus_meetup', 'public_spot', 'pickup', 'mutual') then
    raise exception 'Choose how the item changes hands.';
  end if;
  if p_handover_spot is not null and length(p_handover_spot) > 160 then
    raise exception 'Keep the meetup hint under 160 characters — never share your home address.';
  end if;

  if p_status not in ('draft', 'active') then
    raise exception 'A new listing starts as a draft or goes live.';
  end if;
end $$;

revoke all on function public.assert_listing_payload(text, text, text, text, text, text, text, integer, numeric, boolean, numeric, text, text[], text, text, text, uuid, text) from public, anon;
grant execute on function public.assert_listing_payload(text, text, text, text, text, text, text, integer, numeric, boolean, numeric, text, text[], text, text, text, uuid, text) to authenticated;

create or replace function public.create_listing(
  p_title text,
  p_description text,
  p_category text,
  p_tx_type text,
  p_condition text default null,
  p_brand text default null,
  p_model text default null,
  p_quantity integer default 1,
  p_price numeric default null,
  p_negotiable boolean default false,
  p_budget_max numeric default null,
  p_exchange_for text default null,
  p_exchange_cash boolean default false,
  p_images text[] default '{}',
  p_audience text default 'college',
  p_handover text default 'campus_meetup',
  p_handover_spot text default null,
  p_status text default 'active'
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_my_college uuid;
  v_listing_id uuid;
  v_slug text;
  v_recent integer;
  v_synced_images text[];
begin
  perform public.assert_listing_payload(
    p_title, p_description, p_category, p_tx_type, p_condition,
    p_brand, p_model, p_quantity, p_price, p_negotiable,
    p_budget_max, p_exchange_for, p_images, p_audience,
    p_handover, p_handover_spot, null, p_status
  );

  select count(*) into v_recent
  from public.marketplace_listings
  where owner_id = v_me and created_at > now() - interval '10 minutes';
  if v_recent >= 8 then
    raise exception 'You are listing items very quickly — take a short break and try again soon.';
  end if;

  if p_status = 'active' and exists (
    select 1 from public.marketplace_listings
    where owner_id = v_me
      and lower(btrim(p_title)) = lower(title)
      and status in ('active', 'reserved', 'draft')
  ) then
    raise exception 'You already have a live listing with this exact title.';
  end if;

  select college_id into v_my_college from public.profiles where id = v_me;
  if p_audience = 'college' and v_my_college is null then
    raise exception 'Set your college on your profile first so classmates can find this listing.';
  end if;

  v_slug := lower(regexp_replace(btrim(p_title), '[^a-z0-9]+', '-', 'gi'));
  v_slug := regexp_replace(v_slug, '^-+|-+$', '', 'g');
  if v_slug = '' or v_slug is null then v_slug := 'listing'; end if;
  v_slug := left(v_slug, 60) || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8);

  insert into public.marketplace_listings (
    slug, owner_id, title, description, category, transaction_type,
    condition, brand, model, quantity, price, negotiable,
    budget_max, exchange_for, exchange_cash, images,
    college_id, audience, handover, handover_spot, status,
    published_at
  ) values (
    v_slug, v_me, btrim(p_title), btrim(p_description), p_category, p_tx_type,
    p_condition, p_brand, p_model, p_quantity,
    case when p_tx_type = 'for_sale' then p_price else null end,
    coalesce(p_negotiable, false),
    case when p_tx_type = 'wanted' then p_budget_max else null end,
    case when p_tx_type = 'exchange' then btrim(p_exchange_for) else null end,
    coalesce(p_exchange_cash, false), coalesce(p_images, '{}'::text[]),
    v_my_college, p_audience, p_handover, p_handover_spot, p_status,
    case when p_status = 'active' then now() else null end
  )
  returning id into v_listing_id;

  v_synced_images := public.sync_listing_media_assets(v_listing_id, v_me, p_images);
  update public.marketplace_listings
     set images = coalesce(v_synced_images, '{}'::text[])
   where id = v_listing_id;

  return v_slug;
end $$;

revoke all on function public.create_listing(text, text, text, text, text, text, text, integer, numeric, boolean, numeric, text, boolean, text[], text, text, text, text) from public, anon;
grant execute on function public.create_listing(text, text, text, text, text, text, text, integer, numeric, boolean, numeric, text, boolean, text[], text, text, text, text) to authenticated;

create or replace function public.update_listing(
  p_id uuid,
  p_title text,
  p_description text,
  p_category text,
  p_tx_type text,
  p_condition text default null,
  p_brand text default null,
  p_model text default null,
  p_quantity integer default 1,
  p_price numeric default null,
  p_negotiable boolean default false,
  p_budget_max numeric default null,
  p_exchange_for text default null,
  p_exchange_cash boolean default false,
  p_images text[] default '{}',
  p_audience text default 'college',
  p_handover text default 'campus_meetup',
  p_handover_spot text default null
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_row public.marketplace_listings;
  v_my_college uuid;
  v_synced_images text[];
begin
  if v_me is null then raise exception 'Sign in to edit your listings.'; end if;
  if p_id is null then raise exception 'Choose a listing to edit.'; end if;

  select * into v_row from public.marketplace_listings
    where id = p_id and owner_id = v_me;
  if v_row.id is null then raise exception 'You can only edit your own listings.'; end if;
  if v_row.status in ('sold', 'archived') then
    raise exception 'Reopen this listing before editing it.';
  end if;

  perform public.assert_listing_payload(
    p_title, p_description, p_category, p_tx_type, p_condition,
    p_brand, p_model, p_quantity, p_price, p_negotiable,
    p_budget_max, p_exchange_for, p_images, p_audience,
    p_handover, p_handover_spot, null, 'active'
  );

  select college_id into v_my_college from public.profiles where id = v_me;
  if p_audience = 'college' and v_my_college is null then
    raise exception 'Set your college on your profile first so classmates can find this listing.';
  end if;

  v_synced_images := public.sync_listing_media_assets(v_row.id, v_me, p_images);

  update public.marketplace_listings set
    title = btrim(p_title),
    description = btrim(p_description),
    category = p_category,
    transaction_type = p_tx_type,
    condition = p_condition,
    brand = p_brand,
    model = p_model,
    quantity = p_quantity,
    price = case when p_tx_type = 'for_sale' then p_price else null end,
    negotiable = coalesce(p_negotiable, false),
    budget_max = case when p_tx_type = 'wanted' then p_budget_max else null end,
    exchange_for = case when p_tx_type = 'exchange' then btrim(p_exchange_for) else null end,
    exchange_cash = coalesce(p_exchange_cash, false),
    images = coalesce(v_synced_images, '{}'::text[]),
    audience = p_audience,
    handover = p_handover,
    handover_spot = p_handover_spot,
    updated_at = now()
  where id = v_row.id;

  return v_row.slug;
end $$;

revoke all on function public.update_listing(uuid, text, text, text, text, text, text, text, integer, numeric, boolean, numeric, text, boolean, text[], text, text, text) from public, anon;
grant execute on function public.update_listing(uuid, text, text, text, text, text, text, text, integer, numeric, boolean, numeric, text, boolean, text[], text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Scoped Media Object Visibility (joins trusted assets table, never raw
--    marketplace_listings.images; leaves 0119 authorize_media_access untouched)
-- ---------------------------------------------------------------------------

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
    or exists (
      select 1
      from public.marketplace_media_assets a
      where coalesce(p_name, '') <> ''
        and auth.uid() is not null
        and a.storage_provider = 'supabase'
        and a.object_key = p_name
        and split_part(a.object_key, '/', 1) = a.owner_id::text
        and a.verified_mime in ('image/jpeg', 'image/png', 'image/webp', 'image/gif')
        and a.verified_bytes between 1 and 5242880
        and a.verification_method in ('edge_storage_inspect', 'edge_backfill_verified')
        and not public.is_marketplace_object_conflicting(a.object_key)
        and (
          public.has_op('moderation.read')
          or a.owner_id = auth.uid()
          or exists (
            select 1
            from public.marketplace_media_asset_links lnk
            join public.marketplace_listings l on l.id = lnk.listing_id
            where lnk.asset_id = a.id
              and l.owner_id = a.owner_id
              and l.status = 'active'
              and l.moderation_status = 'clean'
              and (
                l.audience = 'global'
                or (
                  l.audience = 'college'
                  and l.college_id is not null
                  and l.college_id = (
                    select p.college_id
                    from public.profiles p
                    where p.id = auth.uid()
                  )
                )
              )
          )
        )
    )
  );
$$;

revoke all on function public.can_view_media_object(text) from public;
grant execute on function public.can_view_media_object(text) to anon, authenticated;

commit;
