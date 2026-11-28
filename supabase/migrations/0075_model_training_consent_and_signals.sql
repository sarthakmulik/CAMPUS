-- ============================================================================
-- Migration 0075: Model Training Consent & Privacy-Safe Behavioral Signals
--
-- Gives every member explicit, granular control over:
--   1. Personalization (on-device / server topic & feed ranking preferences)
--   2. Model training data contribution (strictly opt-in; never enabled silently)
--
-- Privacy invariants enforced at the database layer:
--   * log_training_signals_batch rejects/no-ops unless training_consent = true.
--   * Only pseudonymized user_hash (HMAC-style SHA-256 of internal id) is
--     exposed in admin export RPCs; user_id is never exported.
--   * Private DM content, emails, phone numbers, and anonymous confession
--     author IDs are never accepted or stored.
--   * Users can revoke consent and delete all collected training rows at any
--     time via delete_my_training_data().
-- ============================================================================

create extension if not exists pgcrypto;

-- 1. User consent preferences ------------------------------------------------
create table if not exists public.user_data_consents (
  user_id                uuid primary key references auth.users(id) on delete cascade,
  personalization_enabled boolean not null default true,
  training_consent       boolean not null default false,
  consent_version        text not null default 'v1',
  prompted_at            timestamptz,
  consented_at           timestamptz,
  revoked_at             timestamptz,
  updated_at             timestamptz not null default now()
);

alter table public.user_data_consents enable row level security;

drop policy if exists "user_data_consents_own_select" on public.user_data_consents;
create policy "user_data_consents_own_select"
  on public.user_data_consents
  for select
  using (auth.uid() = user_id);

-- Writes go exclusively through set_data_consent / delete_my_training_data.
revoke insert, update, delete on public.user_data_consents from anon, authenticated;
grant select on public.user_data_consents to authenticated;

-- 2. Pseudonymized behavioral training signals -------------------------------
create table if not exists public.model_training_signals (
  id          bigserial primary key,
  user_id     uuid not null references auth.users(id) on delete cascade,
  user_hash   text not null,
  signal_type text not null check (signal_type in (
    'impression', 'dwell', 'skip',
    'like', 'unlike', 'save', 'unsave',
    'comment', 'share', 'repost', 'poll_vote',
    'reel_watch', 'reel_complete', 'reel_skip',
    'profile_open', 'follow', 'unfollow',
    'hide', 'report', 'search', 'topic_click'
  )),
  target_kind text not null check (target_kind in (
    'post', 'reel', 'poll', 'confession', 'profile', 'topic', 'search', 'community'
  )),
  target_id   text,
  topics      text[] not null default '{}',
  dwell_ms    integer not null default 0 check (dwell_ms >= 0 and dwell_ms <= 600000),
  surface     text not null check (surface in (
    'for_you', 'latest', 'trending', 'following', 'my_college',
    'discover_posts', 'reels', 'people', 'search', 'profile', 'pulse'
  )),
  context     jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);

create index if not exists idx_model_training_signals_user_time
  on public.model_training_signals (user_id, created_at desc);

create index if not exists idx_model_training_signals_time
  on public.model_training_signals (created_at desc);

create index if not exists idx_model_training_signals_type_surface
  on public.model_training_signals (signal_type, surface, created_at desc);

alter table public.model_training_signals enable row level security;

-- Strict privacy: no direct table access from client roles.
revoke all on public.model_training_signals from anon, authenticated;

-- 3. RPC: Get caller consent state + count of collected signals --------------
create or replace function public.get_data_consent()
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_uid uuid := auth.uid();
  v_row public.user_data_consents%rowtype;
  v_count integer := 0;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  select * into v_row
  from public.user_data_consents
  where user_id = v_uid;

  select count(*)::integer into v_count
  from public.model_training_signals
  where user_id = v_uid;

  if not found then
    return jsonb_build_object(
      'personalization_enabled', true,
      'training_consent', false,
      'consent_version', 'v1',
      'prompted_at', null,
      'consented_at', null,
      'revoked_at', null,
      'updated_at', null,
      'collected_signal_count', v_count
    );
  end if;

  return jsonb_build_object(
    'personalization_enabled', v_row.personalization_enabled,
    'training_consent', v_row.training_consent,
    'consent_version', v_row.consent_version,
    'prompted_at', v_row.prompted_at,
    'consented_at', v_row.consented_at,
    'revoked_at', v_row.revoked_at,
    'updated_at', v_row.updated_at,
    'collected_signal_count', v_count
  );
end;
$$;

revoke all on function public.get_data_consent() from anon;
grant execute on function public.get_data_consent() to authenticated;

-- 4. RPC: Set caller consent state -------------------------------------------
create or replace function public.set_data_consent(
  p_personalization boolean,
  p_training boolean,
  p_version text default 'v1'
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_uid uuid := auth.uid();
  v_prev public.user_data_consents%rowtype;
  v_now timestamptz := now();
  v_version text := coalesce(nullif(left(trim(p_version), 24), ''), 'v1');
  v_count integer := 0;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  select * into v_prev
  from public.user_data_consents
  where user_id = v_uid;

  insert into public.user_data_consents (
    user_id,
    personalization_enabled,
    training_consent,
    consent_version,
    prompted_at,
    consented_at,
    revoked_at,
    updated_at
  ) values (
    v_uid,
    coalesce(p_personalization, true),
    coalesce(p_training, false),
    v_version,
    v_now,
    case when coalesce(p_training, false) then v_now else null end,
    case when not coalesce(p_training, false) then null else null end,
    v_now
  )
  on conflict (user_id) do update set
    personalization_enabled = excluded.personalization_enabled,
    training_consent = excluded.training_consent,
    consent_version = excluded.consent_version,
    prompted_at = coalesce(public.user_data_consents.prompted_at, v_now),
    consented_at = case
      when excluded.training_consent and not public.user_data_consents.training_consent then v_now
      when excluded.training_consent then coalesce(public.user_data_consents.consented_at, v_now)
      else public.user_data_consents.consented_at
    end,
    revoked_at = case
      when not excluded.training_consent and public.user_data_consents.training_consent then v_now
      when excluded.training_consent then null
      else public.user_data_consents.revoked_at
    end,
    updated_at = v_now;

  select count(*)::integer into v_count
  from public.model_training_signals
  where user_id = v_uid;

  return (
    select jsonb_build_object(
      'personalization_enabled', personalization_enabled,
      'training_consent', training_consent,
      'consent_version', consent_version,
      'prompted_at', prompted_at,
      'consented_at', consented_at,
      'revoked_at', revoked_at,
      'updated_at', updated_at,
      'collected_signal_count', v_count
    )
    from public.user_data_consents
    where user_id = v_uid
  );
end;
$$;

revoke all on function public.set_data_consent(boolean, boolean, text) from anon;
grant execute on function public.set_data_consent(boolean, boolean, text) to authenticated;

-- 5. RPC: Log anonymized behavioral signals (server-enforced consent gate) ----
create or replace function public.log_training_signals_batch(
  p_signals jsonb
)
returns integer
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_uid uuid := auth.uid();
  v_consented boolean := false;
  v_recent_count integer := 0;
  v_user_hash text;
  v_elem jsonb;
  v_signal text;
  v_kind text;
  v_surface text;
  v_target_id text;
  v_dwell integer;
  v_topics text[];
  v_ctx jsonb;
  v_inserted integer := 0;
begin
  if v_uid is null then
    return 0;
  end if;

  if p_signals is null or jsonb_typeof(p_signals) <> 'array' then
    return 0;
  end if;

  -- Strictly verify user opt-in on server before accepting anything.
  select training_consent into v_consented
  from public.user_data_consents
  where user_id = v_uid;

  if coalesce(v_consented, false) = false then
    return 0;
  end if;

  -- Daily quota per user (prevents flooding/abuse while covering heavy usage).
  select count(*)::integer into v_recent_count
  from public.model_training_signals
  where user_id = v_uid
    and created_at >= now() - interval '24 hours';

  if v_recent_count >= 2500 then
    return 0;
  end if;

  v_user_hash := encode(digest('campus_train_v1:' || v_uid::text, 'sha256'), 'hex');

  for v_elem in
    select value from jsonb_array_elements(p_signals) limit 40
  loop
    exit when v_recent_count + v_inserted >= 2500;

    v_signal := coalesce(v_elem->>'signal_type', '');
    v_kind := coalesce(v_elem->>'target_kind', '');
    v_surface := coalesce(v_elem->>'surface', '');

    if v_signal not in (
      'impression', 'dwell', 'skip',
      'like', 'unlike', 'save', 'unsave',
      'comment', 'share', 'repost', 'poll_vote',
      'reel_watch', 'reel_complete', 'reel_skip',
      'profile_open', 'follow', 'unfollow',
      'hide', 'report', 'search', 'topic_click'
    ) then
      continue;
    end if;

    if v_kind not in ('post', 'reel', 'poll', 'confession', 'profile', 'topic', 'search', 'community') then
      continue;
    end if;

    if v_surface not in (
      'for_you', 'latest', 'trending', 'following', 'my_college',
      'discover_posts', 'reels', 'people', 'search', 'profile', 'pulse'
    ) then
      continue;
    end if;

    v_target_id := nullif(left(trim(coalesce(v_elem->>'target_id', '')), 80), '');
    v_dwell := greatest(0, least(600000, coalesce(nullif(v_elem->>'dwell_ms', '')::integer, 0)));

    v_topics := array(
      select lower(left(trim(t), 40))
      from jsonb_array_elements_text(
        case when jsonb_typeof(v_elem->'topics') = 'array' then v_elem->'topics' else '[]'::jsonb end
      ) as t
      where length(trim(t)) > 0
      limit 8
    );

    -- Allow only whitelisted scalar metadata keys inside context (no raw text/PII).
    v_ctx := jsonb_strip_nulls(jsonb_build_object(
      'platform', nullif(left(coalesce(v_elem->'context'->>'platform', ''), 24), ''),
      'format', nullif(left(coalesce(v_elem->'context'->>'format', ''), 24), ''),
      'position', case when (v_elem->'context'->>'position') ~ '^\d{1,5}$' then (v_elem->'context'->>'position')::integer else null end,
      'hasMedia', case when jsonb_typeof(v_elem->'context'->'hasMedia') = 'boolean' then (v_elem->'context'->'hasMedia')::boolean else null end,
      'sameCollege', case when jsonb_typeof(v_elem->'context'->'sameCollege') = 'boolean' then (v_elem->'context'->'sameCollege')::boolean else null end,
      'followed', case when jsonb_typeof(v_elem->'context'->'followed') = 'boolean' then (v_elem->'context'->'followed')::boolean else null end,
      'queryLen', case when (v_elem->'context'->>'queryLen') ~ '^\d{1,3}$' then (v_elem->'context'->>'queryLen')::integer else null end
    ));

    insert into public.model_training_signals (
      user_id, user_hash, signal_type, target_kind, target_id, topics, dwell_ms, surface, context
    ) values (
      v_uid, v_user_hash, v_signal, v_kind, v_target_id, coalesce(v_topics, '{}'), v_dwell, v_surface, v_ctx
    );

    v_inserted := v_inserted + 1;
  end loop;

  return v_inserted;
end;
$$;

revoke all on function public.log_training_signals_batch(jsonb) from anon;
grant execute on function public.log_training_signals_batch(jsonb) to authenticated;

-- 6. RPC: Delete caller collected training data & revoke consent ------------
create or replace function public.delete_my_training_data()
returns integer
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_uid uuid := auth.uid();
  v_deleted integer := 0;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  delete from public.model_training_signals
  where user_id = v_uid;
  get diagnostics v_deleted = row_count;

  insert into public.user_data_consents (
    user_id, personalization_enabled, training_consent, prompted_at, revoked_at, updated_at
  ) values (
    v_uid, true, false, now(), now(), now()
  )
  on conflict (user_id) do update set
    training_consent = false,
    revoked_at = now(),
    updated_at = now();

  return v_deleted;
end;
$$;

revoke all on function public.delete_my_training_data() from anon;
grant execute on function public.delete_my_training_data() to authenticated;

-- 7. Staff/Admin aggregate & anonymized dataset export RPCs ------------------
create or replace function public.admin_training_dataset_stats()
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if not public.is_admin() then
    raise exception 'Admin access required';
  end if;

  return jsonb_build_object(
    'consented_users', (select count(*)::integer from public.user_data_consents where training_consent = true),
    'personalization_enabled_users', (select count(*)::integer from public.user_data_consents where personalization_enabled = true),
    'total_signals', (select count(*)::bigint from public.model_training_signals),
    'signals_last_24h', (select count(*)::bigint from public.model_training_signals where created_at >= now() - interval '24 hours'),
    'by_signal', coalesce((
      select jsonb_object_agg(signal_type, cnt)
      from (
        select signal_type, count(*)::bigint as cnt
        from public.model_training_signals
        group by signal_type
      ) s
    ), '{}'::jsonb),
    'by_surface', coalesce((
      select jsonb_object_agg(surface, cnt)
      from (
        select surface, count(*)::bigint as cnt
        from public.model_training_signals
        group by surface
      ) sf
    ), '{}'::jsonb)
  );
end;
$$;

revoke all on function public.admin_training_dataset_stats() from anon;
grant execute on function public.admin_training_dataset_stats() to authenticated;

create or replace function public.admin_export_training_signals(
  p_limit integer default 1000,
  p_since timestamptz default null
)
returns table (
  user_hash text,
  signal_type text,
  target_kind text,
  target_id text,
  topics text[],
  dwell_ms integer,
  surface text,
  context jsonb,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if not public.is_admin() then
    raise exception 'Admin access required';
  end if;

  return query
  select
    s.user_hash,
    s.signal_type,
    s.target_kind,
    s.target_id,
    s.topics,
    s.dwell_ms,
    s.surface,
    s.context,
    s.created_at
  from public.model_training_signals s
  where (p_since is null or s.created_at >= p_since)
  order by s.created_at desc
  limit greatest(1, least(coalesce(p_limit, 1000), 5000));
end;
$$;

revoke all on function public.admin_export_training_signals(integer, timestamptz) from anon;
grant execute on function public.admin_export_training_signals(integer, timestamptz) to authenticated;
