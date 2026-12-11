-- ============================================================================
-- 0104 — 7 AD FORMATS + IMAGEKIT / BACKBLAZE B2 HYBRID STORAGE & SIGNING
--
-- Supports all 7 Meta-style ad formats:
--   'image', 'video', 'carousel', 'slideshow', 'collection', 'story', 'reels'
--
-- Storage architecture:
--   * Images, brand logos, thumbnails, carousel/slideshow frames, product items
--     -> Compressed WebP/JPEG on ImageKit CDN (`https://...`)
--   * Videos, Reels, Story videos, Video Carousels, Rendered Slideshow videos
--     -> Compressed H.264/WebM on private Backblaze B2 (`https://...`),
--        signed short-lived per-request via `get-media-url` + `authorize_media_access`.
--   * Preserves 100% compatibility with legacy `campaigns/...` Supabase Storage paths.
-- ============================================================================

-- 1) Relax legacy path-only CHECK constraints so ImageKit & B2 URLs are valid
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
    if r.def ilike '%campaigns/%' or r.def ilike '%creative_duration_seconds%' then
      execute format('alter table public.ad_campaigns drop constraint if exists %I', r.conname);
    end if;
  end loop;

  for r in
    select c.conname, pg_get_constraintdef(c.oid) as def
    from pg_constraint c
    where c.conrelid = 'public.ad_brands'::regclass
      and c.contype = 'c'
  loop
    if r.def ilike '%brands/%' then
      execute format('alter table public.ad_brands drop constraint if exists %I', r.conname);
    end if;
  end loop;
end $$;

alter table public.ad_campaigns
  add column if not exists ad_format text not null default 'image',
  add column if not exists media_provider text not null default 'supabase',
  add column if not exists creative_slides jsonb not null default '[]'::jsonb,
  add column if not exists collection_items jsonb not null default '[]'::jsonb;

alter table public.ad_campaigns
  drop constraint if exists ad_campaigns_creative_path_check,
  drop constraint if exists ad_campaigns_creative_thumb_path_check,
  drop constraint if exists ad_campaigns_creative_duration_check,
  drop constraint if exists ad_campaigns_ad_format_check,
  drop constraint if exists ad_campaigns_media_provider_check,
  drop constraint if exists ad_campaigns_creative_slides_check,
  drop constraint if exists ad_campaigns_collection_items_check;

alter table public.ad_campaigns
  add constraint ad_campaigns_creative_path_check
    check (creative_path is null or creative_path like 'campaigns/%' or creative_path ~* '^https?://[^[:space:]]+$'),
  add constraint ad_campaigns_creative_thumb_path_check
    check (creative_thumb_path is null or creative_thumb_path like 'campaigns/%' or creative_thumb_path ~* '^https?://[^[:space:]]+$'),
  add constraint ad_campaigns_creative_duration_check
    check (creative_duration_seconds is null or (creative_duration_seconds > 0 and creative_duration_seconds <= 60)),
  add constraint ad_campaigns_ad_format_check
    check (ad_format in ('image', 'video', 'carousel', 'slideshow', 'collection', 'story', 'reels')),
  add constraint ad_campaigns_media_provider_check
    check (media_provider in ('supabase', 'imagekit', 'b2', 'hybrid')),
  add constraint ad_campaigns_creative_slides_check
    check (jsonb_typeof(creative_slides) = 'array' and jsonb_array_length(creative_slides) <= 10),
  add constraint ad_campaigns_collection_items_check
    check (jsonb_typeof(collection_items) = 'array' and jsonb_array_length(collection_items) <= 12);

alter table public.ad_brands
  drop constraint if exists ad_brands_logo_path_check;

alter table public.ad_brands
  add constraint ad_brands_logo_path_check
    check (logo_path is null or logo_path like 'brands/%' or logo_path ~* '^https?://[^[:space:]]+$');

-- 2) Extend `authorize_media_access` so Backblaze B2 ad videos & thumbnails
--    are authorized and signed cleanly via `get-media-url` without touching Edge code.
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

-- 3) Upgrade `create_brand_campaign` to accept `p_ad_format` cleanly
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
  p_budget numeric default null,
  p_ad_format text default 'image'
)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_brand public.ad_brands%rowtype;
  v_id uuid;
  v_slug text;
  v_format text := coalesce(nullif(btrim(p_ad_format), ''), 'image');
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

  if v_format not in ('image', 'video', 'carousel', 'slideshow', 'collection', 'story', 'reels') then
    raise exception 'Unsupported ad format.' using hint = 'invalid_format';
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
    brand_id, objective, placements, qr_enabled, qr_slug, ad_format
  )
  values (
    v_id,
    btrim(p_name),
    v_brand.name,
    coalesce(v_brand.logo_url, case when v_brand.logo_path ~* '^https?://' then v_brand.logo_path else null end),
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
    v_slug,
    v_format
  );

  return v_id;
end $$;

grant execute on function public.create_brand_campaign(
  uuid, text, text, text, text, text, timestamptz, timestamptz, text, text[], boolean, numeric, text
) to authenticated;

-- 4) Upgrade creative attachment RPCs (self-serve & admin) for hybrid ImageKit/B2 + multi-item JSONB
create or replace function public.attach_my_campaign_creative(
  p_campaign uuid,
  p_kind text,
  p_mime text,
  p_path text,
  p_size_bytes bigint,
  p_duration_seconds numeric default null,
  p_thumb_path text default null,
  p_ad_format text default null,
  p_media_provider text default null,
  p_creative_slides jsonb default null,
  p_collection_items jsonb default null
)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_row public.ad_campaigns%rowtype;
  v_format text;
  v_provider text;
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
    raise exception 'Primary creative kind must be image or video.' using hint = 'invalid_kind';
  end if;
  if p_size_bytes is null or p_size_bytes < 1 or p_size_bytes > 52428800 then
    raise exception 'Creative exceeds the 50 MB size limit.' using hint = 'invalid_size';
  end if;
  if p_path !~ ('^(campaigns/' || p_campaign::text || '/|https?://[^[:space:]]+$)') then
    raise exception 'Creative must live in this campaign folder or a valid ImageKit/B2 URL.' using hint = 'invalid_path';
  end if;
  if p_kind = 'video' and (p_duration_seconds is null or p_duration_seconds <= 0 or p_duration_seconds > 60) then
    raise exception 'Video creatives must be between 1 and 60 seconds.' using hint = 'invalid_duration';
  end if;

  v_format := coalesce(nullif(btrim(coalesce(p_ad_format, '')), ''), v_row.ad_format, 'image');
  if v_format not in ('image', 'video', 'carousel', 'slideshow', 'collection', 'story', 'reels') then
    raise exception 'Unsupported ad format.' using hint = 'invalid_format';
  end if;

  v_provider := coalesce(
    nullif(btrim(coalesce(p_media_provider, '')), ''),
    case
      when p_path ~* '^https?://' and p_kind = 'video' then 'b2'
      when p_path ~* '^https?://' then 'imagekit'
      else 'supabase'
    end
  );
  if v_provider not in ('supabase', 'imagekit', 'b2', 'hybrid') then
    raise exception 'Unsupported media storage provider.' using hint = 'invalid_provider';
  end if;

  if p_creative_slides is not null and (
    jsonb_typeof(p_creative_slides) <> 'array' or jsonb_array_length(p_creative_slides) > 10
  ) then
    raise exception 'Carousel / slideshow supports up to 10 items.' using hint = 'invalid_slides';
  end if;

  if p_collection_items is not null and (
    jsonb_typeof(p_collection_items) <> 'array' or jsonb_array_length(p_collection_items) > 12
  ) then
    raise exception 'Collection catalogue supports up to 12 products.' using hint = 'invalid_collection';
  end if;

  update public.ad_campaigns
    set creative_kind = p_kind,
        creative_mime = p_mime,
        creative_path = p_path,
        creative_size_bytes = p_size_bytes,
        creative_duration_seconds = p_duration_seconds,
        creative_thumb_path = nullif(btrim(coalesce(p_thumb_path, '')), ''),
        ad_format = v_format,
        media_provider = v_provider,
        creative_slides = coalesce(p_creative_slides, creative_slides),
        collection_items = coalesce(p_collection_items, collection_items),
        updated_at = now()
    where id = p_campaign;
end $$;

grant execute on function public.attach_my_campaign_creative(
  uuid, text, text, text, bigint, numeric, text, text, text, jsonb, jsonb
) to authenticated;

create or replace function public.attach_sponsored_creative(
  p_campaign uuid,
  p_kind text,
  p_mime text,
  p_path text,
  p_size_bytes bigint,
  p_duration_seconds numeric default null,
  p_thumb_path text default null,
  p_ad_format text default null,
  p_media_provider text default null,
  p_creative_slides jsonb default null,
  p_collection_items jsonb default null
)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception 'Only CAMPUS admins can manage advertising campaigns.' using hint = 'admin_only';
  end if;
  perform public.attach_my_campaign_creative(
    p_campaign, p_kind, p_mime, p_path, p_size_bytes,
    p_duration_seconds, p_thumb_path, p_ad_format, p_media_provider,
    p_creative_slides, p_collection_items
  );
end $$;

grant execute on function public.attach_sponsored_creative(
  uuid, text, text, text, bigint, numeric, text, text, text, jsonb, jsonb
) to authenticated;

-- 5) Allow updating `ad_format`, `creative_slides`, `collection_items` in update_my_campaign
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
  v_format text;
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

  v_format := case when p_patch ? 'ad_format' then p_patch ->> 'ad_format' end;
  if v_format is not null and v_format not in ('image', 'video', 'carousel', 'slideshow', 'collection', 'story', 'reels') then
    raise exception 'Unsupported ad format.' using hint = 'invalid_format';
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
        ad_format = coalesce(v_format, ad_format),
        placements = coalesce(v_placements, placements),
        qr_enabled = coalesce(v_qr_enabled, qr_enabled),
        creative_slides = case when p_patch ? 'creative_slides' then coalesce(p_patch -> 'creative_slides', creative_slides) else creative_slides end,
        collection_items = case when p_patch ? 'collection_items' then coalesce(p_patch -> 'collection_items', collection_items) else collection_items end,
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

-- 6) Extend delivery, studio list, review queue, and QR landing RPCs with format + slides + collection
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
  target_college_name text,
  ad_format text,
  media_provider text,
  creative_slides jsonb,
  collection_items jsonb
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
    ) as target_college_name,
    c.ad_format,
    c.media_provider,
    c.creative_slides,
    c.collection_items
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
    and not exists (
      select 1 from public.ad_impressions i
      where i.user_id = auth.uid()
        and i.campaign_id = c.id
        and i.created_at > now() - interval '6 hours'
    )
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
        'ad_format', c.ad_format,
        'media_provider', c.media_provider,
        'creative_slides', c.creative_slides,
        'collection_items', c.collection_items,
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
          'ad_format', c.ad_format,
          'media_provider', c.media_provider,
          'creative_slides', c.creative_slides,
          'collection_items', c.collection_items,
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
        'ad_format', c.ad_format,
        'media_provider', c.media_provider,
        'creative_kind', c.creative_kind,
        'creative_path', c.creative_path,
        'creative_thumb_path', c.creative_thumb_path,
        'creative_slides', c.creative_slides,
        'collection_items', c.collection_items,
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
