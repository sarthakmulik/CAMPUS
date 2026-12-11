-- ============================================================================
-- 0103 — BRAND MARKETING SYSTEM (Meta-style Brand IDs, Self-Serve Campaigns,
--        Placements, Scannable Brand/Campaign QR Codes, and Ad Exit Classes)
--
-- Backward-compatibility guarantees:
--   * Preserves all existing `ad_campaigns` columns, admin RPCs, triggers,
--     and `serve_sponsored_ads(p_limit)` default invocation.
--   * Normal authenticated users can create & manage Brand IDs and draft/submit
--     campaigns ONLY under `owner_profile_id = auth.uid()` and `owner_kind = 'business'`.
--   * Self-serve campaigns NEVER self-publish to `active`/`scheduled` — they go
--     through `pending_review` and require `public.is_admin()` approval.
--   * Ownership NEVER grants admin privileges (`profiles.role` remains sole authority).
-- ============================================================================

-- --------------------------------------------------------------- ad_brands --
create table if not exists public.ad_brands (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete cascade,
  handle text not null,
  name text not null check (char_length(btrim(name)) between 2 and 80),
  tagline text check (tagline is null or char_length(btrim(tagline)) <= 140),
  category text not null default 'other' check (category in (
    'cafe_food', 'events_fests', 'student_clubs', 'edtech_courses',
    'fashion_merch', 'tech_apps', 'local_services', 'other'
  )),
  bio text check (bio is null or char_length(btrim(bio)) <= 500),
  website_url text check (website_url is null or website_url ~* '^https?://[^\s]+$'),
  instagram_handle text check (instagram_handle is null or char_length(btrim(instagram_handle)) <= 40),
  contact_email text check (contact_email is null or contact_email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  contact_phone text check (contact_phone is null or char_length(btrim(contact_phone)) <= 24),
  logo_path text check (logo_path is null or logo_path like 'brands/%'),
  logo_url text,
  qr_slug text not null,
  verification_status text not null default 'unverified' check (
    verification_status in ('unverified', 'pending', 'verified', 'suspended')
  ),
  verification_note text check (verification_note is null or char_length(btrim(verification_note)) <= 300),
  verified_by uuid references public.profiles (id) on delete set null,
  verified_at timestamptz,
  qr_scans_count bigint not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint ad_brands_handle_format check (handle ~ '^[a-z0-9][a-z0-9_-]{1,30}[a-z0-9]$'),
  constraint ad_brands_qr_slug_format check (qr_slug ~ '^[a-z0-9][a-z0-9_-]{1,46}[a-z0-9]$')
);

create unique index if not exists ad_brands_handle_uidx on public.ad_brands (lower(handle));
create unique index if not exists ad_brands_qr_slug_uidx on public.ad_brands (lower(qr_slug));
create index if not exists ad_brands_owner_idx on public.ad_brands (owner_id, created_at desc);
create index if not exists ad_brands_verif_idx on public.ad_brands (verification_status, updated_at desc);

-- ---------------------------------------------------- extend ad_campaigns --
alter table public.ad_campaigns
  add column if not exists brand_id uuid references public.ad_brands (id) on delete set null,
  add column if not exists objective text not null default 'traffic',
  add column if not exists placements text[] not null default array['feed']::text[],
  add column if not exists qr_enabled boolean not null default true,
  add column if not exists qr_slug text,
  add column if not exists exits_count bigint not null default 0,
  add column if not exists qr_scans_count bigint not null default 0,
  add column if not exists review_status_note text,
  add column if not exists reviewed_by uuid references public.profiles (id) on delete set null,
  add column if not exists reviewed_at timestamptz;

create unique index if not exists ad_campaigns_qr_slug_uidx
  on public.ad_campaigns (lower(qr_slug))
  where qr_slug is not null;

create index if not exists ad_campaigns_owner_profile_idx
  on public.ad_campaigns (owner_profile_id, created_at desc)
  where owner_profile_id is not null;

create index if not exists ad_campaigns_brand_idx
  on public.ad_campaigns (brand_id, status)
  where brand_id is not null;

-- Drop old check constraints safely by matching definition, then apply expanded checks
do $$
declare
  r record;
begin
  for r in
    select c.conname, pg_get_constraintdef(c.oid) as def
    from pg_constraint c
    where c.conrelid = 'public.ad_campaigns'::regclass
      and c.contype = 'c'
  loop
    if r.def ilike '%status%' and r.def ilike '%scheduled%' and r.conname <> 'ad_campaigns_published_creative_check' then
      execute format('alter table public.ad_campaigns drop constraint if exists %I', r.conname);
    end if;
  end loop;
end $$;

alter table public.ad_campaigns
  drop constraint if exists ad_campaigns_status_check,
  drop constraint if exists ad_campaigns_published_creative_check,
  drop constraint if exists ad_campaigns_objective_check,
  drop constraint if exists ad_campaigns_placements_check;

alter table public.ad_campaigns
  add constraint ad_campaigns_status_check
    check (status in ('draft', 'pending_review', 'scheduled', 'active', 'paused', 'rejected', 'completed', 'archived')),
  add constraint ad_campaigns_published_creative_check
    check (status in ('draft', 'rejected', 'archived')
      or (creative_path is not null and creative_kind is not null and creative_mime is not null)),
  add constraint ad_campaigns_objective_check
    check (objective in ('awareness', 'traffic', 'event', 'offer', 'engagement')),
  add constraint ad_campaigns_placements_check
    check (cardinality(placements) >= 1 and placements <@ array['feed', 'discover', 'reels']::text[]);

-- Auto-assign clean qr_slug to campaigns that don't have one yet
update public.ad_campaigns
  set qr_slug = 'camp-' || substring(replace(id::text, '-', '') from 1 for 10)
  where qr_slug is null;

-- ---------------------------------------------------------------- ad_exits --
create table if not exists public.ad_exits (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.ad_campaigns (id) on delete cascade,
  brand_id uuid references public.ad_brands (id) on delete set null,
  user_id uuid not null references public.profiles (id) on delete cascade,
  display_id uuid,
  placement text not null default 'feed' check (placement in ('feed', 'discover', 'reels')),
  exit_class text not null check (exit_class in (
    'irrelevant', 'seen_too_often', 'misleading', 'inappropriate', 'hide_brand'
  )),
  reason_note text check (reason_note is null or char_length(btrim(reason_note)) <= 240),
  expires_at timestamptz not null default (now() + interval '30 days'),
  created_at timestamptz not null default now()
);

create index if not exists ad_exits_user_campaign_idx
  on public.ad_exits (user_id, campaign_id, expires_at desc);
create index if not exists ad_exits_user_brand_idx
  on public.ad_exits (user_id, brand_id, expires_at desc)
  where brand_id is not null;
create index if not exists ad_exits_campaign_class_idx
  on public.ad_exits (campaign_id, exit_class, created_at desc);

create or replace function public.bump_ad_exits_count()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  update public.ad_campaigns
    set exits_count = exits_count + 1
    where id = new.campaign_id;
  return new;
end $$;

drop trigger if exists ad_exits_bump_count on public.ad_exits;
create trigger ad_exits_bump_count
  after insert on public.ad_exits
  for each row execute function public.bump_ad_exits_count();

-- ------------------------------------------------------------ ad_qr_events --
create table if not exists public.ad_qr_events (
  id uuid primary key default gen_random_uuid(),
  qr_slug text not null,
  brand_id uuid references public.ad_brands (id) on delete set null,
  campaign_id uuid references public.ad_campaigns (id) on delete set null,
  scanner_user_id uuid references public.profiles (id) on delete set null,
  source text not null default 'qr' check (source in ('qr', 'share_link', 'profile_card')),
  created_at timestamptz not null default now()
);

create index if not exists ad_qr_events_slug_idx
  on public.ad_qr_events (lower(qr_slug), created_at desc);
create index if not exists ad_qr_events_campaign_idx
  on public.ad_qr_events (campaign_id, created_at desc)
  where campaign_id is not null;

-- ---------------------------------------------------------- storage policies --
drop policy if exists "ad-media brand owner write" on storage.objects;
create policy "ad-media brand owner write" on storage.objects
  for all to authenticated
  using (
    bucket_id = 'ad-media'
    and (storage.foldername(name))[1] = 'brands'
    and (storage.foldername(name))[2] ~* '^[0-9a-f-]{36}$'
    and exists (
      select 1 from public.ad_brands b
      where b.id::text = (storage.foldername(name))[2]
        and b.owner_id = auth.uid()
    )
  )
  with check (
    bucket_id = 'ad-media'
    and (storage.foldername(name))[1] = 'brands'
    and (storage.foldername(name))[2] ~* '^[0-9a-f-]{36}$'
    and exists (
      select 1 from public.ad_brands b
      where b.id::text = (storage.foldername(name))[2]
        and b.owner_id = auth.uid()
    )
  );

drop policy if exists "ad-media campaign owner write" on storage.objects;
create policy "ad-media campaign owner write" on storage.objects
  for all to authenticated
  using (
    bucket_id = 'ad-media'
    and (storage.foldername(name))[1] = 'campaigns'
    and (storage.foldername(name))[2] ~* '^[0-9a-f-]{36}$'
    and exists (
      select 1 from public.ad_campaigns c
      where c.id::text = (storage.foldername(name))[2]
        and c.owner_profile_id = auth.uid()
        and c.status in ('draft', 'rejected', 'paused')
    )
  )
  with check (
    bucket_id = 'ad-media'
    and (storage.foldername(name))[1] = 'campaigns'
    and (storage.foldername(name))[2] ~* '^[0-9a-f-]{36}$'
    and exists (
      select 1 from public.ad_campaigns c
      where c.id::text = (storage.foldername(name))[2]
        and c.owner_profile_id = auth.uid()
        and c.status in ('draft', 'rejected', 'paused')
    )
  );

-- ---------------------------------------------------------------------- RLS --
alter table public.ad_brands enable row level security;
alter table public.ad_exits enable row level security;
alter table public.ad_qr_events enable row level security;

-- Helper avoids RLS recursion cycle when ad_cam_target checks ownership
create or replace function public.ad_campaign_is_owned(c uuid)
returns boolean
language sql stable security definer
set search_path = public as $$
  select exists (
    select 1 from public.ad_campaigns x
    where x.id = c and x.owner_profile_id = auth.uid()
  )
$$;
grant execute on function public.ad_campaign_is_owned(uuid) to authenticated;

create or replace function public.ad_brand_is_serving(b uuid)
returns boolean
language sql stable security definer
set search_path = public as $$
  select exists (
    select 1 from public.ad_campaigns x
    where x.brand_id = b
      and x.status = 'active'
      and now() >= x.start_at and now() <= x.end_at
      and x.creative_path is not null
  )
$$;
grant execute on function public.ad_brand_is_serving(uuid) to authenticated;

drop policy if exists "ad brands read" on public.ad_brands;
create policy "ad brands read" on public.ad_brands
  for select to authenticated
  using (
    public.is_admin()
    or owner_id = auth.uid()
    or verification_status = 'verified'
    or public.ad_brand_is_serving(ad_brands.id)
  );

drop policy if exists "ad brands admin all" on public.ad_brands;
create policy "ad brands admin all" on public.ad_brands
  for all to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- Allow campaign owners to read their own campaigns & targets cleanly
drop policy if exists "ad campaigns read" on public.ad_campaigns;
create policy "ad campaigns read" on public.ad_campaigns
  for select to authenticated
  using (
    public.is_admin()
    or owner_profile_id = auth.uid()
    or (
      status = 'active'
      and now() >= start_at
      and now() <= end_at
      and creative_path is not null
      and public.ad_campaign_targets_viewer(ad_campaigns.id)
    )
  );

drop policy if exists "ad targets read" on public.ad_cam_target;
create policy "ad targets read" on public.ad_cam_target
  for select to authenticated
  using (
    public.is_admin()
    or public.ad_campaign_is_owned(ad_cam_target.campaign_id)
    or (
      ad_cam_target.college_id = (select p.college_id from public.profiles p where p.id = auth.uid())
      and public.ad_campaign_is_serving(ad_cam_target.campaign_id)
    )
  );

-- Exits: viewers manage their own hide feedback; admins read all
drop policy if exists "ad exits insert self" on public.ad_exits;
create policy "ad exits insert self" on public.ad_exits
  for insert to authenticated
  with check (user_id = auth.uid());

drop policy if exists "ad exits read self_or_admin" on public.ad_exits;
create policy "ad exits read self_or_admin" on public.ad_exits
  for select to authenticated
  using (user_id = auth.uid() or public.is_admin());

drop policy if exists "ad qr events read admin" on public.ad_qr_events;
create policy "ad qr events read admin" on public.ad_qr_events
  for select to authenticated using (public.is_admin());

-- ============================================================================
--  SELF-SERVE BRAND ID RPCs (any authenticated user)
-- ============================================================================

create or replace function public.upsert_my_brand(
  p_id uuid default null,
  p_handle text default null,
  p_name text default null,
  p_tagline text default null,
  p_category text default 'other',
  p_bio text default null,
  p_website_url text default null,
  p_instagram_handle text default null,
  p_contact_email text default null,
  p_contact_phone text default null,
  p_logo_path text default null,
  p_logo_url text default null,
  p_request_verification boolean default false
)
returns public.ad_brands
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_row public.ad_brands%rowtype;
  v_handle text;
  v_name text;
  v_category text := coalesce(nullif(btrim(p_category), ''), 'other');
  v_verif text;
  v_qr text;
begin
  if v_uid is null then
    raise exception 'Sign in to create or manage a Brand ID.' using hint = 'auth_required';
  end if;

  v_name := btrim(coalesce(p_name, ''));
  if char_length(v_name) not between 2 and 80 then
    raise exception 'Brand name must be 2–80 characters.' using hint = 'invalid_name';
  end if;

  v_handle := lower(regexp_replace(btrim(coalesce(p_handle, '')), '^@+', ''));
  if v_handle !~ '^[a-z0-9][a-z0-9_-]{1,30}[a-z0-9]$' then
    raise exception 'Brand handle must be 3–32 lowercase letters, numbers, underscores or hyphens.' using hint = 'invalid_handle';
  end if;

  if v_category not in (
    'cafe_food', 'events_fests', 'student_clubs', 'edtech_courses',
    'fashion_merch', 'tech_apps', 'local_services', 'other'
  ) then
    raise exception 'Unsupported brand category.' using hint = 'invalid_category';
  end if;

  if nullif(btrim(coalesce(p_website_url, '')), '') is not null
     and btrim(p_website_url) !~* '^https?://[^\s]+$' then
    raise exception 'Website must be a valid http(s) URL.' using hint = 'invalid_url';
  end if;

  if p_id is null then
    if (select count(*) from public.ad_brands where owner_id = v_uid) >= 5 and not public.is_admin() then
      raise exception 'Each account can create up to 5 Brand IDs.' using hint = 'brand_limit';
    end if;

    v_qr := v_handle;
    if exists (select 1 from public.ad_brands where lower(qr_slug) = lower(v_qr)) then
      v_qr := v_handle || '-' || substring(replace(gen_random_uuid()::text, '-', '') from 1 for 5);
    end if;

    insert into public.ad_brands (
      owner_id, handle, name, tagline, category, bio,
      website_url, instagram_handle, contact_email, contact_phone,
      logo_path, logo_url, qr_slug,
      verification_status
    )
    values (
      v_uid,
      v_handle,
      v_name,
      nullif(btrim(coalesce(p_tagline, '')), ''),
      v_category,
      nullif(btrim(coalesce(p_bio, '')), ''),
      nullif(btrim(coalesce(p_website_url, '')), ''),
      nullif(regexp_replace(btrim(coalesce(p_instagram_handle, '')), '^@+', ''), ''),
      nullif(btrim(coalesce(p_contact_email, '')), ''),
      nullif(btrim(coalesce(p_contact_phone, '')), ''),
      nullif(btrim(coalesce(p_logo_path, '')), ''),
      nullif(btrim(coalesce(p_logo_url, '')), ''),
      v_qr,
      case when p_request_verification then 'pending' else 'unverified' end
    )
    returning * into v_row;
  else
    select * into v_row from public.ad_brands where id = p_id;
    if not found then
      raise exception 'Brand ID not found.' using hint = 'not_found';
    end if;
    if v_row.owner_id <> v_uid and not public.is_admin() then
      raise exception 'You can only edit your own Brand ID.' using hint = 'forbidden';
    end if;
    if v_row.verification_status = 'suspended' and not public.is_admin() then
      raise exception 'This Brand ID is suspended and requires admin review.' using hint = 'suspended';
    end if;

    v_verif := v_row.verification_status;
    if p_request_verification and v_row.verification_status = 'unverified' then
      v_verif := 'pending';
    end if;

    update public.ad_brands
      set handle = v_handle,
          name = v_name,
          tagline = nullif(btrim(coalesce(p_tagline, '')), ''),
          category = v_category,
          bio = nullif(btrim(coalesce(p_bio, '')), ''),
          website_url = nullif(btrim(coalesce(p_website_url, '')), ''),
          instagram_handle = nullif(regexp_replace(btrim(coalesce(p_instagram_handle, '')), '^@+', ''), ''),
          contact_email = nullif(btrim(coalesce(p_contact_email, '')), ''),
          contact_phone = nullif(btrim(coalesce(p_contact_phone, '')), ''),
          logo_path = coalesce(nullif(btrim(coalesce(p_logo_path, '')), ''), logo_path),
          logo_url = case
            when p_logo_url is not null then nullif(btrim(p_logo_url), '')
            else logo_url
          end,
          verification_status = v_verif,
          updated_at = now()
      where id = p_id
      returning * into v_row;
  end if;

  return v_row;
end $$;

grant execute on function public.upsert_my_brand(
  uuid, text, text, text, text, text, text, text, text, text, text, text, boolean
) to authenticated;

create or replace function public.list_my_brands()
returns setof public.ad_brands
language sql stable security definer set search_path = public as $$
  select * from public.ad_brands
  where owner_id = auth.uid()
  order by created_at desc
$$;
grant execute on function public.list_my_brands() to authenticated;

-- ============================================================================
--  SELF-SERVE CAMPAIGN RPCs (always owned by auth.uid(), never self-activated)
-- ============================================================================

create or replace function public.create_brand_campaign(
  p_brand_id uuid,
  p_name text,
  p_headline text,
  p_description text,
  p_cta text,
  p_destination_url text,
  p_start_at timestamptz,
  p_end_at timestamptz,
  p_objective text default 'traffic',
  p_placements text[] default array['feed']::text[],
  p_qr_enabled boolean default true,
  p_budget numeric default null
)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_brand public.ad_brands%rowtype;
  v_id uuid;
  v_slug text;
begin
  if v_uid is null then
    raise exception 'Sign in to create a campaign.' using hint = 'auth_required';
  end if;

  select * into v_brand from public.ad_brands where id = p_brand_id;
  if not found then
    raise exception 'Select a valid Brand ID first.' using hint = 'brand_not_found';
  end if;
  if v_brand.owner_id <> v_uid and not public.is_admin() then
    raise exception 'You do not own this Brand ID.' using hint = 'forbidden';
  end if;
  if v_brand.verification_status = 'suspended' then
    raise exception 'This Brand ID is suspended and cannot create campaigns.' using hint = 'brand_suspended';
  end if;

  if p_objective not in ('awareness', 'traffic', 'event', 'offer', 'engagement') then
    raise exception 'Unsupported campaign objective.' using hint = 'invalid_objective';
  end if;
  if p_placements is null or cardinality(p_placements) = 0
     or not (p_placements <@ array['feed', 'discover', 'reels']::text[]) then
    raise exception 'Choose at least one valid placement (Feed, Discover, or Reels).' using hint = 'invalid_placements';
  end if;
  if p_end_at <= p_start_at then
    raise exception 'Campaign end date must be after start date.' using hint = 'invalid_window';
  end if;
  if p_end_at <= now() then
    raise exception 'Campaign end date must be in the future.' using hint = 'window_ended';
  end if;

  v_id := gen_random_uuid();
  v_slug := 'camp-' || substring(replace(v_id::text, '-', '') from 1 for 10);

  insert into public.ad_campaigns (
    id, name, advertiser_name, advertiser_logo_url, headline, description,
    cta, destination_url, status, start_at, end_at, budget,
    created_by, owner_profile_id, owner_kind,
    brand_id, objective, placements, qr_enabled, qr_slug
  )
  values (
    v_id,
    btrim(p_name),
    v_brand.name,
    v_brand.logo_url,
    btrim(p_headline),
    btrim(p_description),
    p_cta,
    btrim(p_destination_url),
    'draft',
    p_start_at,
    p_end_at,
    p_budget,
    v_uid,
    v_uid,
    'business',
    v_brand.id,
    p_objective,
    p_placements,
    coalesce(p_qr_enabled, true),
    v_slug
  );

  return v_id;
end $$;

grant execute on function public.create_brand_campaign(
  uuid, text, text, text, text, text, timestamptz, timestamptz, text, text[], boolean, numeric
) to authenticated;

create or replace function public.set_my_campaign_targets(
  p_campaign uuid,
  p_colleges uuid[]
)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_row public.ad_campaigns%rowtype;
begin
  select * into v_row from public.ad_campaigns where id = p_campaign;
  if not found then
    raise exception 'Campaign not found.' using hint = 'not_found';
  end if;
  if v_row.owner_profile_id <> auth.uid() and not public.is_admin() then
    raise exception 'You do not own this campaign.' using hint = 'forbidden';
  end if;
  if v_row.status = 'active' then
    raise exception 'Pause an active campaign before editing its targeting.' using hint = 'pause_first';
  end if;
  if p_colleges is null or cardinality(p_colleges) = 0 then
    raise exception 'Target at least one college.' using hint = 'empty_targets';
  end if;
  if cardinality(p_colleges) > 200 then
    raise exception 'A campaign can target at most 200 colleges.' using hint = 'too_many_targets';
  end if;

  delete from public.ad_cam_target where campaign_id = p_campaign;
  insert into public.ad_cam_target (campaign_id, college_id)
  select p_campaign, c
  from unnest(array(select distinct c from unnest(p_colleges) as c order by 1)) as ids (c);
end $$;

grant execute on function public.set_my_campaign_targets(uuid, uuid[]) to authenticated;

create or replace function public.update_my_campaign(
  p_campaign uuid,
  p_patch jsonb
)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_row public.ad_campaigns%rowtype;
  v_name text;
  v_headline text;
  v_desc text;
  v_cta text;
  v_url text;
  v_objective text;
  v_placements text[];
  v_budget numeric;
  v_start timestamptz;
  v_end timestamptz;
  v_qr_enabled boolean;
begin
  select * into v_row from public.ad_campaigns where id = p_campaign;
  if not found then
    raise exception 'Campaign not found.' using hint = 'not_found';
  end if;
  if v_row.owner_profile_id <> auth.uid() and not public.is_admin() then
    raise exception 'You do not own this campaign.' using hint = 'forbidden';
  end if;
  if v_row.status not in ('draft', 'rejected', 'paused') then
    raise exception 'Pause or revise a draft/paused/rejected campaign before editing.' using hint = 'pause_first';
  end if;

  v_name := case when p_patch ? 'name' then btrim(p_patch ->> 'name') end;
  if v_name is not null and char_length(v_name) not between 3 and 80 then
    raise exception 'Campaign name must be 3–80 characters.' using hint = 'invalid_copy';
  end if;

  v_headline := case when p_patch ? 'headline' then btrim(p_patch ->> 'headline') end;
  if v_headline is not null and char_length(v_headline) not between 4 and 96 then
    raise exception 'Headline must be 4–96 characters.' using hint = 'invalid_copy';
  end if;

  v_desc := case when p_patch ? 'description' then btrim(p_patch ->> 'description') end;
  if v_desc is not null and char_length(v_desc) not between 4 and 280 then
    raise exception 'Description must be 4–280 characters.' using hint = 'invalid_copy';
  end if;

  v_cta := case when p_patch ? 'cta' then p_patch ->> 'cta' end;
  if v_cta is not null and v_cta not in ('learn_more', 'visit_website', 'get_directions', 'view_offer', 'register_now', 'explore_event') then
    raise exception 'Unsupported call-to-action.' using hint = 'invalid_cta';
  end if;

  v_url := case when p_patch ? 'destination_url' then btrim(p_patch ->> 'destination_url') end;
  if v_url is not null and v_url !~* '^https?://[^\s]+$' then
    raise exception 'Destination URL must start with http:// or https://.' using hint = 'invalid_url';
  end if;

  v_objective := case when p_patch ? 'objective' then p_patch ->> 'objective' end;
  if v_objective is not null and v_objective not in ('awareness', 'traffic', 'event', 'offer', 'engagement') then
    raise exception 'Unsupported campaign objective.' using hint = 'invalid_objective';
  end if;

  if p_patch ? 'placements' then
    v_placements := array(select jsonb_array_elements_text(p_patch -> 'placements'));
    if cardinality(v_placements) = 0 or not (v_placements <@ array['feed', 'discover', 'reels']::text[]) then
      raise exception 'Choose at least one valid placement.' using hint = 'invalid_placements';
    end if;
  end if;

  v_budget := case when p_patch ? 'budget' then nullif(p_patch ->> 'budget', '')::numeric end;
  if v_budget is not null and v_budget < 0 then
    raise exception 'Budget cannot be negative.' using hint = 'invalid_budget';
  end if;

  v_start := case when p_patch ? 'start_at' then (p_patch ->> 'start_at')::timestamptz end;
  v_end := case when p_patch ? 'end_at' then (p_patch ->> 'end_at')::timestamptz end;
  v_qr_enabled := case when p_patch ? 'qr_enabled' then (p_patch ->> 'qr_enabled')::boolean end;

  update public.ad_campaigns
    set name = coalesce(v_name, name),
        headline = coalesce(v_headline, headline),
        description = coalesce(v_desc, description),
        cta = coalesce(v_cta, cta),
        destination_url = coalesce(v_url, destination_url),
        objective = coalesce(v_objective, objective),
        placements = coalesce(v_placements, placements),
        qr_enabled = coalesce(v_qr_enabled, qr_enabled),
        budget = case when p_patch ? 'budget' then v_budget else budget end,
        start_at = coalesce(v_start, start_at),
        end_at = coalesce(v_end, end_at),
        updated_at = now()
    where id = p_campaign;

  if exists (select 1 from public.ad_campaigns where id = p_campaign and end_at <= start_at) then
    raise exception 'Campaign end date must be after start date.' using hint = 'invalid_window';
  end if;
end $$;

grant execute on function public.update_my_campaign(uuid, jsonb) to authenticated;

create or replace function public.attach_my_campaign_creative(
  p_campaign uuid,
  p_kind text,
  p_mime text,
  p_path text,
  p_size_bytes bigint,
  p_duration_seconds numeric default null,
  p_thumb_path text default null
)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_row public.ad_campaigns%rowtype;
begin
  select * into v_row from public.ad_campaigns where id = p_campaign;
  if not found then
    raise exception 'Campaign not found.' using hint = 'not_found';
  end if;
  if v_row.owner_profile_id <> auth.uid() and not public.is_admin() then
    raise exception 'You do not own this campaign.' using hint = 'forbidden';
  end if;
  if v_row.status = 'active' then
    raise exception 'Pause an active campaign before replacing its creative.' using hint = 'pause_first';
  end if;
  if p_kind not in ('image', 'video') then
    raise exception 'Creative kind must be image or video.' using hint = 'invalid_kind';
  end if;
  if p_size_bytes is null or p_size_bytes < 1 or p_size_bytes > 26214400 then
    raise exception 'Creative exceeds the 25 MB limit.' using hint = 'invalid_size';
  end if;
  if p_path !~ ('^campaigns/' || p_campaign::text || '/') then
    raise exception 'Creative path must stay inside this campaign folder.' using hint = 'invalid_path';
  end if;
  if p_kind = 'video' and (p_duration_seconds is null or p_duration_seconds <= 0 or p_duration_seconds > 31) then
    raise exception 'Video creatives can be at most 30 seconds.' using hint = 'invalid_duration';
  end if;

  update public.ad_campaigns
    set creative_kind = p_kind,
        creative_mime = p_mime,
        creative_path = p_path,
        creative_size_bytes = p_size_bytes,
        creative_duration_seconds = p_duration_seconds,
        creative_thumb_path = nullif(btrim(coalesce(p_thumb_path, '')), ''),
        updated_at = now()
    where id = p_campaign;
end $$;

grant execute on function public.attach_my_campaign_creative(
  uuid, text, text, text, bigint, numeric, text
) to authenticated;

create or replace function public.submit_my_campaign_for_review(p_campaign uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_row public.ad_campaigns%rowtype;
begin
  select * into v_row from public.ad_campaigns where id = p_campaign;
  if not found then
    raise exception 'Campaign not found.' using hint = 'not_found';
  end if;
  if v_row.owner_profile_id <> auth.uid() and not public.is_admin() then
    raise exception 'You do not own this campaign.' using hint = 'forbidden';
  end if;
  if v_row.status not in ('draft', 'rejected', 'paused') then
    raise exception 'Only draft, paused, or revised campaigns can be submitted for review.' using hint = 'invalid_transition';
  end if;
  if v_row.creative_path is null then
    raise exception 'Upload a creative before submitting for review.' using hint = 'no_creative';
  end if;
  if not exists (select 1 from public.ad_cam_target where campaign_id = p_campaign) then
    raise exception 'Select at least one target college before submitting.' using hint = 'empty_targets';
  end if;
  if now() > v_row.end_at then
    raise exception 'Extend the campaign end date into the future before submitting.' using hint = 'window_ended';
  end if;

  update public.ad_campaigns
    set status = 'pending_review',
        review_status_note = null,
        updated_at = now()
    where id = p_campaign;
end $$;

grant execute on function public.submit_my_campaign_for_review(uuid) to authenticated;

create or replace function public.set_my_campaign_pause(
  p_campaign uuid,
  p_action text -- 'pause' | 'archive'
)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_row public.ad_campaigns%rowtype;
begin
  select * into v_row from public.ad_campaigns where id = p_campaign;
  if not found then
    raise exception 'Campaign not found.' using hint = 'not_found';
  end if;
  if v_row.owner_profile_id <> auth.uid() and not public.is_admin() then
    raise exception 'You do not own this campaign.' using hint = 'forbidden';
  end if;

  if p_action = 'pause' then
    if v_row.status not in ('active', 'scheduled', 'pending_review') then
      raise exception 'Only active, scheduled, or pending campaigns can be paused.' using hint = 'invalid_transition';
    end if;
    update public.ad_campaigns
      set status = 'paused', updated_at = now()
      where id = p_campaign;
  elsif p_action = 'archive' then
    update public.ad_campaigns
      set status = 'archived', updated_at = now()
      where id = p_campaign;
  else
    raise exception 'Unsupported action.' using hint = 'invalid_action';
  end if;
end $$;

grant execute on function public.set_my_campaign_pause(uuid, text) to authenticated;

create or replace function public.list_my_campaigns()
returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if auth.uid() is null then
    return '[]'::jsonb;
  end if;
  return coalesce((
    select jsonb_agg(
      jsonb_build_object(
        'id', c.id,
        'brand_id', c.brand_id,
        'brand_handle', b.handle,
        'brand_name', coalesce(b.name, c.advertiser_name),
        'brand_verified', coalesce(b.verification_status = 'verified', false),
        'name', c.name,
        'advertiser_name', c.advertiser_name,
        'advertiser_logo_url', coalesce(b.logo_url, c.advertiser_logo_url),
        'headline', c.headline,
        'description', c.description,
        'cta', c.cta,
        'destination_url', c.destination_url,
        'objective', c.objective,
        'placements', c.placements,
        'qr_enabled', c.qr_enabled,
        'qr_slug', c.qr_slug,
        'status', c.status,
        'review_status_note', c.review_status_note,
        'creative_kind', c.creative_kind,
        'creative_mime', c.creative_mime,
        'creative_path', c.creative_path,
        'creative_thumb_path', c.creative_thumb_path,
        'creative_duration_seconds', c.creative_duration_seconds,
        'start_at', c.start_at,
        'end_at', c.end_at,
        'budget', c.budget,
        'impressions_count', c.impressions_count,
        'clicks_count', c.clicks_count,
        'exits_count', c.exits_count,
        'qr_scans_count', c.qr_scans_count,
        'colleges', coalesce((
          select jsonb_agg(jsonb_build_object('id', g.id, 'name', g.name, 'short_name', g.short_name) order by g.name)
          from public.ad_cam_target t join public.colleges g on g.id = t.college_id
          where t.campaign_id = c.id
        ), '[]'::jsonb),
        'created_at', c.created_at,
        'updated_at', c.updated_at
      ) order by c.created_at desc
    )
    from public.ad_campaigns c
    left join public.ad_brands b on b.id = c.brand_id
    where c.owner_profile_id = auth.uid()
  ), '[]'::jsonb);
end $$;

grant execute on function public.list_my_campaigns() to authenticated;

create or replace function public.get_my_campaign_analytics(p_campaign uuid)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_row public.ad_campaigns%rowtype;
begin
  select * into v_row from public.ad_campaigns where id = p_campaign;
  if not found then
    raise exception 'Campaign not found.' using hint = 'not_found';
  end if;
  if v_row.owner_profile_id <> auth.uid() and not public.is_admin() then
    raise exception 'Access denied.' using hint = 'forbidden';
  end if;

  return (
    with d as (
      select day, sum(impressions) as imps, sum(clicks) as clicks, sum(exits) as exits from (
        select date_trunc('day', created_at) as day, count(*)::int as impressions, 0 as clicks, 0 as exits
          from public.ad_impressions where campaign_id = p_campaign group by 1
        union all
        select date_trunc('day', created_at), 0, count(*)::int, 0
          from public.ad_clicks where campaign_id = p_campaign group by 1
        union all
        select date_trunc('day', created_at), 0, 0, count(*)::int
          from public.ad_exits where campaign_id = p_campaign group by 1
      ) u
      group by day
    )
    select jsonb_build_object(
      'impressions', v_row.impressions_count,
      'clicks', v_row.clicks_count,
      'exits', v_row.exits_count,
      'qr_scans', v_row.qr_scans_count,
      'ctr', case when v_row.impressions_count = 0 then 0
             else round(100.0 * v_row.clicks_count / v_row.impressions_count, 2) end,
      'exit_rate', case when v_row.impressions_count = 0 then 0
             else round(100.0 * v_row.exits_count / v_row.impressions_count, 2) end,
      'by_exit_class', coalesce((
        select jsonb_agg(jsonb_build_object('exit_class', e.exit_class, 'count', e.cnt) order by e.cnt desc)
        from (
          select exit_class, count(*)::int as cnt
          from public.ad_exits
          where campaign_id = p_campaign
          group by exit_class
        ) e
      ), '[]'::jsonb),
      'by_day', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'day', to_char(day, 'YYYY-MM-DD'),
                 'impressions', imps,
                 'clicks', clicks,
                 'exits', exits) order by day)
        from d
      ), '[]'::jsonb),
      'by_college', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'college', coalesce(x.short, x.nm, 'No college'),
                 'impressions', coalesce(x.imps, 0),
                 'clicks', coalesce(x.clicks, 0),
                 'ctr', case when coalesce(x.imps, 0) = 0 then 0
                        else round(100.0 * coalesce(x.clicks, 0) / x.imps, 2) end
               ) order by x.imps desc nulls last, x.short, x.nm)
        from (
          select g.short_name as short, g.name as nm, ii.imps as imps, kk.clicks as clicks
          from (select distinct college_id from public.ad_impressions where campaign_id = p_campaign) cells
          left join public.colleges g on g.id = cells.college_id
          left join (
            select college_id, count(*)::int as imps from public.ad_impressions
            where campaign_id = p_campaign group by college_id
          ) ii on ii.college_id = cells.college_id
          left join (
            select college_id, count(*)::int as clicks from public.ad_clicks
            where campaign_id = p_campaign group by college_id
          ) kk on kk.college_id = cells.college_id
        ) x
      ), '[]'::jsonb)
    )
  );
end $$;

grant execute on function public.get_my_campaign_analytics(uuid) to authenticated;

-- ============================================================================
--  AD EXIT CLASSES + QR RESOLUTION & ATTRIBUTION
-- ============================================================================

create or replace function public.record_ad_exit(
  p_campaign uuid,
  p_display uuid default null,
  p_exit_class text default 'irrelevant',
  p_placement text default 'feed',
  p_note text default null
)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_camp public.ad_campaigns%rowtype;
  v_days int := 30;
begin
  if v_uid is null or p_campaign is null then
    return jsonb_build_object('ok', false);
  end if;
  if p_exit_class not in ('irrelevant', 'seen_too_often', 'misleading', 'inappropriate', 'hide_brand') then
    raise exception 'Unsupported ad exit class.' using hint = 'invalid_exit_class';
  end if;
  if p_placement not in ('feed', 'discover', 'reels') then
    p_placement := 'feed';
  end if;

  select * into v_camp from public.ad_campaigns where id = p_campaign;
  if not found then
    return jsonb_build_object('ok', false);
  end if;

  if p_exit_class = 'hide_brand' then
    v_days := 90;
  elsif p_exit_class in ('misleading', 'inappropriate') then
    v_days := 180;
  end if;

  -- throttle identical exits per viewer per 24h
  if exists (
    select 1 from public.ad_exits
    where user_id = v_uid
      and campaign_id = p_campaign
      and exit_class = p_exit_class
      and created_at > now() - interval '24 hours'
  ) then
    return jsonb_build_object('ok', true, 'deduped', true, 'exit_class', p_exit_class, 'hide_days', v_days);
  end if;

  insert into public.ad_exits (
    campaign_id, brand_id, user_id, display_id, placement, exit_class, reason_note, expires_at
  )
  values (
    p_campaign,
    v_camp.brand_id,
    v_uid,
    p_display,
    p_placement,
    p_exit_class,
    nullif(btrim(coalesce(p_note, '')), ''),
    now() + make_interval(days => v_days)
  );

  return jsonb_build_object('ok', true, 'deduped', false, 'exit_class', p_exit_class, 'hide_days', v_days);
end $$;

grant execute on function public.record_ad_exit(uuid, uuid, text, text, text) to authenticated;

create or replace function public.resolve_brand_qr(p_slug text)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_slug text := lower(regexp_replace(btrim(coalesce(p_slug, '')), '^@+', ''));
  v_brand public.ad_brands%rowtype;
  v_campaign public.ad_campaigns%rowtype;
  v_campaigns jsonb;
begin
  if v_slug = '' then
    return null;
  end if;

  select * into v_brand
  from public.ad_brands
  where lower(qr_slug) = v_slug or lower(handle) = v_slug
  limit 1;

  if not found then
    select * into v_campaign
    from public.ad_campaigns
    where lower(qr_slug) = v_slug
    limit 1;

    if not found then
      return null;
    end if;

    if v_campaign.brand_id is not null then
      select * into v_brand from public.ad_brands where id = v_campaign.brand_id;
    end if;
  end if;

  if v_brand.id is not null and v_brand.verification_status = 'suspended' then
    return null;
  end if;

  v_campaigns := coalesce((
    select jsonb_agg(
      jsonb_build_object(
        'id', c.id,
        'name', c.name,
        'headline', c.headline,
        'description', c.description,
        'cta', c.cta,
        'destination_url', c.destination_url,
        'objective', c.objective,
        'creative_kind', c.creative_kind,
        'creative_path', c.creative_path,
        'creative_thumb_path', c.creative_thumb_path,
        'qr_slug', c.qr_slug,
        'end_at', c.end_at
      ) order by c.created_at desc
    )
    from public.ad_campaigns c
    where (
        (v_brand.id is not null and c.brand_id = v_brand.id)
        or (v_campaign.id is not null and c.id = v_campaign.id)
      )
      and c.status in ('active', 'scheduled')
      and c.creative_path is not null
  ), '[]'::jsonb);

  return jsonb_build_object(
    'brand', case when v_brand.id is not null then jsonb_build_object(
      'id', v_brand.id,
      'handle', v_brand.handle,
      'name', v_brand.name,
      'tagline', v_brand.tagline,
      'category', v_brand.category,
      'bio', v_brand.bio,
      'website_url', v_brand.website_url,
      'instagram_handle', v_brand.instagram_handle,
      'logo_path', v_brand.logo_path,
      'logo_url', v_brand.logo_url,
      'qr_slug', v_brand.qr_slug,
      'verified', v_brand.verification_status = 'verified',
      'verification_status', v_brand.verification_status,
      'qr_scans_count', v_brand.qr_scans_count
    ) else null end,
    'campaigns', v_campaigns,
    'matched_campaign_id', v_campaign.id
  );
end $$;

grant execute on function public.resolve_brand_qr(text) to anon, authenticated;

create or replace function public.record_brand_qr_scan(
  p_slug text,
  p_campaign uuid default null,
  p_source text default 'qr'
)
returns boolean
language plpgsql security definer set search_path = public as $$
declare
  v_slug text := lower(btrim(coalesce(p_slug, '')));
  v_brand_id uuid;
  v_camp_id uuid := p_campaign;
  v_src text := case when p_source in ('qr', 'share_link', 'profile_card') then p_source else 'qr' end;
begin
  if v_slug = '' then
    return false;
  end if;

  select id into v_brand_id
  from public.ad_brands
  where lower(qr_slug) = v_slug or lower(handle) = v_slug
  limit 1;

  if v_camp_id is null then
    select id, coalesce(v_brand_id, brand_id) into v_camp_id, v_brand_id
    from public.ad_campaigns
    where lower(qr_slug) = v_slug
    limit 1;
  end if;

  if v_brand_id is null and v_camp_id is null then
    return false;
  end if;

  -- Prevent duplicate inflation by same authenticated user within 30 minutes
  if auth.uid() is not null and exists (
    select 1 from public.ad_qr_events
    where scanner_user_id = auth.uid()
      and lower(qr_slug) = v_slug
      and created_at > now() - interval '30 minutes'
  ) then
    return true;
  end if;

  insert into public.ad_qr_events (qr_slug, brand_id, campaign_id, scanner_user_id, source)
  values (v_slug, v_brand_id, v_camp_id, auth.uid(), v_src);

  if v_brand_id is not null then
    update public.ad_brands set qr_scans_count = qr_scans_count + 1 where id = v_brand_id;
  end if;
  if v_camp_id is not null then
    update public.ad_campaigns set qr_scans_count = qr_scans_count + 1 where id = v_camp_id;
  end if;

  return true;
end $$;

grant execute on function public.record_brand_qr_scan(text, uuid, text) to anon, authenticated;

-- ============================================================================
--  UPGRADED PLACEMENT- & EXIT-AWARE DELIVERY
-- ============================================================================

drop function if exists public.serve_sponsored_ads(int);
drop function if exists public.serve_sponsored_ads(int, text);

create or replace function public.serve_sponsored_ads(
  p_limit int default 2,
  p_placement text default 'feed'
)
returns table (
  id uuid,
  advertiser_name text,
  advertiser_logo_url text,
  headline text,
  description text,
  cta text,
  destination_url text,
  creative_kind text,
  creative_path text,
  creative_mime text,
  creative_thumb_path text,
  creative_duration_seconds numeric,
  brand_id uuid,
  brand_handle text,
  brand_name text,
  brand_verified boolean,
  brand_category text,
  brand_logo_path text,
  brand_qr_slug text,
  objective text,
  campaign_qr_slug text,
  placements text[],
  target_college_name text
)
language sql stable security definer set search_path = public as $$
  select
    c.id,
    coalesce(b.name, c.advertiser_name) as advertiser_name,
    coalesce(b.logo_url, c.advertiser_logo_url) as advertiser_logo_url,
    c.headline,
    c.description,
    c.cta,
    c.destination_url,
    c.creative_kind,
    c.creative_path,
    c.creative_mime,
    c.creative_thumb_path,
    c.creative_duration_seconds,
    b.id as brand_id,
    b.handle as brand_handle,
    coalesce(b.name, c.advertiser_name) as brand_name,
    coalesce(b.verification_status = 'verified', false) as brand_verified,
    b.category as brand_category,
    b.logo_path as brand_logo_path,
    b.qr_slug as brand_qr_slug,
    c.objective,
    c.qr_slug as campaign_qr_slug,
    c.placements,
    (
      select coalesce(g.short_name, g.name)
      from public.profiles p
      join public.colleges g on g.id = p.college_id
      where p.id = auth.uid()
      limit 1
    ) as target_college_name
  from public.ad_campaigns c
  left join public.ad_brands b on b.id = c.brand_id
  where c.status = 'active'
    and c.creative_path is not null
    and (b.id is null or b.verification_status <> 'suspended')
    and now() >= c.start_at
    and now() <= c.end_at
    and coalesce(nullif(p_placement, ''), 'feed') = any(c.placements)
    and exists (
      select 1
      from public.ad_cam_target t
      join public.profiles p on p.college_id = t.college_id
      where t.campaign_id = c.id
        and p.id = auth.uid()
    )
    -- Per-user frequency guard (6h per campaign)
    and not exists (
      select 1 from public.ad_impressions i
      where i.user_id = auth.uid()
        and i.campaign_id = c.id
        and i.created_at > now() - interval '6 hours'
    )
    -- Ad Exit Class guard: hide exited campaign or muted brand
    and not exists (
      select 1 from public.ad_exits e
      where e.user_id = auth.uid()
        and e.expires_at > now()
        and (
          e.campaign_id = c.id
          or (c.brand_id is not null and e.brand_id = c.brand_id and e.exit_class = 'hide_brand')
        )
    )
  order by random()
  limit greatest(least(coalesce(p_limit, 2), 6), 1)
$$;

grant execute on function public.serve_sponsored_ads(int, text) to authenticated;

-- ============================================================================
--  UPGRADED ADMIN MODERATION + EXTENDED ANALYTICS
-- ============================================================================

create or replace function public.list_review_queue_admin()
returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception 'Only CAMPUS admins can inspect the review queue.' using hint = 'admin_only';
  end if;

  return jsonb_build_object(
    'campaigns', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', c.id,
          'name', c.name,
          'advertiser_name', coalesce(b.name, c.advertiser_name),
          'brand_id', c.brand_id,
          'brand_handle', b.handle,
          'brand_verified', coalesce(b.verification_status = 'verified', false),
          'headline', c.headline,
          'description', c.description,
          'cta', c.cta,
          'destination_url', c.destination_url,
          'objective', c.objective,
          'placements', c.placements,
          'status', c.status,
          'creative_kind', c.creative_kind,
          'creative_path', c.creative_path,
          'creative_thumb_path', c.creative_thumb_path,
          'start_at', c.start_at,
          'end_at', c.end_at,
          'owner_name', coalesce(pr.display_name, pr.username, 'Member'),
          'colleges', coalesce((
            select jsonb_agg(jsonb_build_object('id', g.id, 'name', g.name, 'short_name', g.short_name) order by g.name)
            from public.ad_cam_target t join public.colleges g on g.id = t.college_id
            where t.campaign_id = c.id
          ), '[]'::jsonb),
          'created_at', c.created_at
        ) order by c.updated_at asc
      )
      from public.ad_campaigns c
      left join public.ad_brands b on b.id = c.brand_id
      left join public.profiles pr on pr.id = c.owner_profile_id
      where c.status = 'pending_review'
    ), '[]'::jsonb),
    'brands', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', b.id,
          'handle', b.handle,
          'name', b.name,
          'tagline', b.tagline,
          'category', b.category,
          'website_url', b.website_url,
          'instagram_handle', b.instagram_handle,
          'contact_email', b.contact_email,
          'logo_path', b.logo_path,
          'logo_url', b.logo_url,
          'qr_slug', b.qr_slug,
          'verification_status', b.verification_status,
          'verification_note', b.verification_note,
          'qr_scans_count', b.qr_scans_count,
          'owner_name', coalesce(pr.display_name, pr.username, 'Member'),
          'created_at', b.created_at
        ) order by (case b.verification_status when 'pending' then 0 when 'unverified' then 1 when 'verified' then 2 else 3 end), b.created_at desc
      )
      from public.ad_brands b
      left join public.profiles pr on pr.id = b.owner_id
    ), '[]'::jsonb)
  );
end $$;

grant execute on function public.list_review_queue_admin() to authenticated;

create or replace function public.review_sponsored_campaign_admin(
  p_campaign uuid,
  p_decision text, -- 'approve' | 'reject'
  p_note text default null
)
returns text
language plpgsql security definer set search_path = public as $$
declare
  v_row public.ad_campaigns%rowtype;
  v_next text;
begin
  if not public.is_admin() then
    raise exception 'Only CAMPUS admins can review campaigns.' using hint = 'admin_only';
  end if;
  select * into v_row from public.ad_campaigns where id = p_campaign;
  if not found then
    raise exception 'Campaign not found.' using hint = 'not_found';
  end if;

  if p_decision = 'approve' then
    if v_row.creative_path is null then
      raise exception 'Cannot approve a campaign without a creative.' using hint = 'no_creative';
    end if;
    if now() > v_row.end_at then
      raise exception 'Campaign schedule window has already ended.' using hint = 'window_ended';
    end if;
    v_next := case when now() >= v_row.start_at then 'active' else 'scheduled' end;
  elsif p_decision = 'reject' then
    if nullif(btrim(coalesce(p_note, '')), '') is null then
      raise exception 'Add a clear rejection reason so the advertiser can fix it.' using hint = 'note_required';
    end if;
    v_next := 'rejected';
  else
    raise exception 'Decision must be approve or reject.' using hint = 'invalid_decision';
  end if;

  update public.ad_campaigns
    set status = v_next,
        review_status_note = nullif(btrim(coalesce(p_note, '')), ''),
        reviewed_by = auth.uid(),
        reviewed_at = now(),
        updated_at = now()
    where id = p_campaign;

  return v_next;
end $$;

grant execute on function public.review_sponsored_campaign_admin(uuid, text, text) to authenticated;

create or replace function public.verify_brand_admin(
  p_brand uuid,
  p_status text, -- 'verified' | 'unverified' | 'suspended'
  p_note text default null
)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception 'Only CAMPUS admins can verify Brand IDs.' using hint = 'admin_only';
  end if;
  if p_status not in ('verified', 'unverified', 'suspended') then
    raise exception 'Invalid brand verification status.' using hint = 'invalid_status';
  end if;

  update public.ad_brands
    set verification_status = p_status,
        verification_note = nullif(btrim(coalesce(p_note, '')), ''),
        verified_by = auth.uid(),
        verified_at = case when p_status = 'verified' then now() else verified_at end,
        updated_at = now()
    where id = p_brand;

  if not found then
    raise exception 'Brand ID not found.' using hint = 'not_found';
  end if;

  if p_status = 'suspended' then
    update public.ad_campaigns
      set status = 'paused', updated_at = now()
      where brand_id = p_brand and status in ('active', 'scheduled', 'pending_review');
  end if;
end $$;

grant execute on function public.verify_brand_admin(uuid, text, text) to authenticated;

-- Extend admin overview & analytics cleanly without breaking existing consumers
create or replace function public.ad_overview_metrics()
returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception 'Campaign analytics are admin-only.' using hint = 'admin_only';
  end if;

  return (
    select jsonb_build_object(
      'total', count(*),
      'draft', count(*) filter (where status = 'draft'),
      'pending_review', count(*) filter (where status = 'pending_review'),
      'scheduled', count(*) filter (where status = 'scheduled'),
      'active', count(*) filter (where status = 'active'),
      'paused', count(*) filter (where status = 'paused'),
      'rejected', count(*) filter (where status = 'rejected'),
      'completed', count(*) filter (where status = 'completed'),
      'archived', count(*) filter (where status = 'archived'),
      'impressions', coalesce(sum(impressions_count), 0),
      'clicks', coalesce(sum(clicks_count), 0),
      'exits', coalesce(sum(exits_count), 0),
      'qr_scans', coalesce(sum(qr_scans_count), 0),
      'brands_total', (select count(*) from public.ad_brands),
      'brands_pending', (select count(*) from public.ad_brands where verification_status = 'pending'),
      'ctr', case when coalesce(sum(impressions_count), 0) = 0 then 0
             else round(100.0 * coalesce(sum(clicks_count), 0) / sum(impressions_count), 2) end,
      'ending_soon', count(*) filter (
        where status = 'active' and end_at <= now() + interval '3 days'
      )
    )
    from public.ad_campaigns
  );
end $$;

create or replace function public.ad_campaign_analytics(p_campaign uuid)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_result jsonb;
begin
  if not public.is_admin() then
    raise exception 'Campaign analytics are admin-only.' using hint = 'admin_only';
  end if;
  if not exists (select 1 from public.ad_campaigns where id = p_campaign) then
    raise exception 'Campaign not found.' using hint = 'not_found';
  end if;

  with d as (
    select day, sum(impressions) as imps, sum(clicks) as clicks, sum(exits) as exits from (
      select date_trunc('day', created_at) as day, count(*)::int as impressions, 0 as clicks, 0 as exits
        from public.ad_impressions where campaign_id = p_campaign group by 1
      union all
      select date_trunc('day', created_at), 0, count(*)::int, 0
        from public.ad_clicks where campaign_id = p_campaign group by 1
      union all
      select date_trunc('day', created_at), 0, 0, count(*)::int
        from public.ad_exits where campaign_id = p_campaign group by 1
    ) u
    group by day
  )
  select jsonb_build_object(
    'impressions', (select count(*) from public.ad_impressions where campaign_id = p_campaign),
    'clicks', (select count(*) from public.ad_clicks where campaign_id = p_campaign),
    'exits', (select count(*) from public.ad_exits where campaign_id = p_campaign),
    'qr_scans', (select coalesce(qr_scans_count, 0) from public.ad_campaigns where id = p_campaign),
    'ctr', (
      select case when count(*) = 0 then 0
             else round(100.0 * (select count(*) from public.ad_clicks where campaign_id = p_campaign) / count(*), 2) end
      from public.ad_impressions where campaign_id = p_campaign
    ),
    'exit_rate', (
      select case when count(*) = 0 then 0
             else round(100.0 * (select count(*) from public.ad_exits where campaign_id = p_campaign) / count(*), 2) end
      from public.ad_impressions where campaign_id = p_campaign
    ),
    'by_exit_class', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'exit_class', e.exit_class,
               'count', e.cnt) order by e.cnt desc), '[]'::jsonb)
      from (
        select exit_class, count(*)::int as cnt
        from public.ad_exits
        where campaign_id = p_campaign
        group by exit_class
      ) e
    ),
    'by_day', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'day', to_char(day, 'YYYY-MM-DD'),
               'impressions', imps,
               'clicks', clicks,
               'exits', exits) order by day), '[]'::jsonb)
      from d
    ),
    'by_college', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'college', coalesce(x.short, x.nm, 'No college'),
               'impressions', coalesce(x.imps, 0),
               'clicks', coalesce(x.clicks, 0),
               'ctr', case when coalesce(x.imps, 0) = 0 then 0
                      else round(100.0 * coalesce(x.clicks, 0) / x.imps, 2) end
             ) order by x.imps desc nulls last, x.short, x.nm), '[]'::jsonb)
      from (
        select g.short_name as short, g.name as nm, ii.imps as imps, kk.clicks as clicks
        from (select distinct college_id from public.ad_impressions where campaign_id = p_campaign) cells
        left join public.colleges g on g.id = cells.college_id
        left join (
          select college_id, count(*)::int as imps from public.ad_impressions
          where campaign_id = p_campaign group by college_id
        ) ii on ii.college_id = cells.college_id
        left join (
          select college_id, count(*)::int as clicks from public.ad_clicks
          where campaign_id = p_campaign group by college_id
        ) kk on kk.college_id = cells.college_id
      ) x
    )
  )
  into v_result;

  return v_result;
end $$;
