-- 0105 - PRIVACY-SAFE BRAND COLLEGE TARGETING & TARGET ISOLATION
--
-- Fixes "College directory search is admin-only." for self-serve Brand ID owners
-- without weakening `public.search_colleges_for_ads` (which remains strictly admin-only
-- and continues to return internal member counts only to platform admins).
--
-- Security & Data Isolation guarantees:
--   1. `public.search_colleges_for_ads` stays admin-only (`public.is_admin()`).
--   2. `public.search_colleges_for_brand_targeting` requires `auth.uid() is not null` AND
--      at least one non-suspended Brand ID owned by `auth.uid()` (or `public.is_admin()`).
--   3. Returns ONLY verified colleges (`verification_status = 'verified'` or legacy
--      `verified = true` when not `'rejected'`), NEVER unverified/pending/rejected institutions.
--   4. Returns `null::bigint` for `member_count` so advertisers cannot enumerate or infer
--      student headcounts from `public.profiles`.
--   5. Escapes LIKE wildcards (`\`, `%`, `_`) and bounds `p_limit` (1..25) and `p_offset` (0..2000).
--   6. Tightens `public.set_my_campaign_targets` so non-admin campaign owners can only attach
--      verified colleges to their campaigns (admins may attach any college row).

create or replace function public.search_colleges_for_brand_targeting(
  p_q text default null,
  p_limit int default 20,
  p_offset int default 0
)
returns table (
  id uuid,
  name text,
  short_name text,
  city text,
  state text,
  verified boolean,
  member_count bigint
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_raw text := left(btrim(coalesce(p_q, '')), 80);
  v_escaped text;
  v_pattern text;
  v_limit int := greatest(1, least(coalesce(p_limit, 20), 25));
  v_offset int := greatest(0, least(coalesce(p_offset, 0), 2000));
begin
  if v_uid is null then
    raise exception 'Sign in required.' using hint = 'unauthorized';
  end if;

  if not public.is_admin() and not exists (
    select 1
    from public.ad_brands b
    where b.owner_id = v_uid
      and b.verification_status <> 'suspended'
  ) then
    raise exception 'Create an active Brand ID first to search target campuses.'
      using hint = 'brand_required';
  end if;

  v_escaped := replace(replace(replace(v_raw, '\', '\\'), '%', '\%'), '_', '\_');
  v_pattern := '%' || lower(v_escaped) || '%';

  return query
  select
    g.id,
    g.name,
    g.short_name,
    g.city,
    g.state,
    (g.verification_status = 'verified' or g.verified)::boolean as verified,
    null::bigint as member_count
  from public.colleges g
  where coalesce(g.verification_status, 'pending_review') <> 'rejected'
    and (g.verification_status = 'verified' or g.verified = true)
    and (
      v_raw = ''
      or lower(g.name) like v_pattern escape '\'
      or lower(coalesce(g.official_name, '')) like v_pattern escape '\'
      or lower(coalesce(g.short_name, '')) like v_pattern escape '\'
      or lower(coalesce(g.city, '')) like v_pattern escape '\'
      or lower(coalesce(g.state, '')) like v_pattern escape '\'
      or lower(coalesce(g.locality, '')) like v_pattern escape '\'
      or lower(coalesce(g.domain, '')) like v_pattern escape '\'
      or exists (
        select 1
        from unnest(coalesce(g.aliases, '{}'::text[])) as a
        where lower(a) like v_pattern escape '\'
      )
    )
  order by
    case when v_raw <> '' and lower(coalesce(g.short_name, '')) = lower(v_raw) then 0 else 1 end,
    case when v_raw <> '' and lower(g.name) like lower(v_escaped) || '%' escape '\' then 0 else 1 end,
    lower(g.name) asc
  limit v_limit
  offset v_offset;
end $$;

revoke all on function public.search_colleges_for_brand_targeting(text, int, int) from public;
grant execute on function public.search_colleges_for_brand_targeting(text, int, int) to authenticated;

create or replace function public.set_my_campaign_targets(
  p_campaign uuid,
  p_colleges uuid[]
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.ad_campaigns%rowtype;
  v_is_admin boolean := public.is_admin();
  v_unique_ids uuid[];
  v_allowed_ids uuid[];
begin
  if auth.uid() is null then
    raise exception 'Sign in required.' using hint = 'unauthorized';
  end if;

  select * into v_row from public.ad_campaigns where id = p_campaign;
  if not found then
    raise exception 'Campaign not found.' using hint = 'not_found';
  end if;
  if v_row.owner_profile_id <> auth.uid() and not v_is_admin then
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

  select array(
    select distinct c
    from unnest(p_colleges) as c
    where c is not null
    order by 1
  ) into v_unique_ids;

  if v_unique_ids is null or cardinality(v_unique_ids) = 0 then
    raise exception 'Target at least one valid college.' using hint = 'empty_targets';
  end if;

  select array(
    select g.id
    from public.colleges g
    where g.id = any(v_unique_ids)
      and (
        v_is_admin
        or (
          coalesce(g.verification_status, 'pending_review') <> 'rejected'
          and (g.verification_status = 'verified' or g.verified = true)
        )
      )
    order by g.id
  ) into v_allowed_ids;

  if v_allowed_ids is null or cardinality(v_allowed_ids) <> cardinality(v_unique_ids) then
    raise exception 'One or more selected campuses are unavailable for targeting.'
      using hint = 'invalid_targets';
  end if;

  delete from public.ad_cam_target where campaign_id = p_campaign;
  insert into public.ad_cam_target (campaign_id, college_id)
  select p_campaign, cid
  from unnest(v_allowed_ids) as cid;
end $$;

grant execute on function public.set_my_campaign_targets(uuid, uuid[]) to authenticated;
