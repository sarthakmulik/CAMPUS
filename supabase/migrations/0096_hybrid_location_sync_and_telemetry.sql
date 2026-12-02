-- ============================================================================
-- CAMPUS GAMES — Migration 0096: Hybrid Location Telemetry, Smart Upgrade/Teleport
-- Recovery, Monotonic Sequence Ordering, and Backward-Compatible Sync
--
-- PostGIS evaluation:
--   `game_player_positions` stores a single active coordinate per player per
--   match (primary key: match_id, user_id), and existing match RPCs evaluate
--   0-5 km walking distances via `public.game_haversine_m` (exact WGS84 sphere,
--   R = 6,371,000 m, < 0.3% difference vs ellipsoidal geodesic at campus scale).
--   Keeping additive DOUBLE PRECISION + telemetry columns preserves all zero-read
--   RLS locks, existing RPC signatures, and avoids schema/extension permission
--   dependencies while permanently fixing the 500-800m teleport lockout bug.
-- ============================================================================

-- 1. Additive telemetry columns on `public.game_player_positions` (RLS stays REVOKE ALL)
alter table public.game_player_positions
  add column if not exists source             text not null default 'FUSED',
  add column if not exists provider           text,
  add column if not exists quality            text not null default 'FAIR',
  add column if not exists altitude_m         double precision,
  add column if not exists satellites_used    integer,
  add column if not exists cn0_avg            double precision,
  add column if not exists is_mock            boolean not null default false,
  add column if not exists is_estimated       boolean not null default false,
  add column if not exists seq                bigint not null default 0,
  add column if not exists received_at        timestamptz not null default now(),
  add column if not exists pending_jump_lat   double precision,
  add column if not exists pending_jump_lng   double precision,
  add column if not exists pending_jump_count integer not null default 0;

-- Preserve strict Privacy Vault lock-down
alter table public.game_player_positions enable row level security;
revoke all on table public.game_player_positions from public, anon, authenticated;

-- 2. Upgrade `game_match_snapshot_json` to expose authorized source/quality telemetry
create or replace function public.game_match_snapshot_json(p_match_id uuid, p_viewer uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_match        public.game_matches%rowtype;
  v_me           public.game_match_players%rowtype;
  v_smoke_active boolean;
  v_players      jsonb;
  v_objectives   jsonb;
  v_clues        jsonb;
  v_events       jsonb;
begin
  select * into v_match from public.game_matches where id = p_match_id;
  if not found then return null; end if;

  select * into v_me
  from public.game_match_players
  where match_id = p_match_id and user_id = p_viewer;

  if not found then return null; end if;

  v_smoke_active := (v_match.smoke_until is not null and v_match.smoke_until > now());

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'userId', mp.user_id,
      'displayName', coalesce(nullif(p.display_name, ''), p.username, 'Player'),
      'username', p.username,
      'avatarUrl', p.avatar_url,
      'role', mp.role,
      'status', mp.status,
      'capturesCount', mp.captures_count,
      'objectivesCount', mp.objectives_count,
      'xpEarned', mp.xp_earned,
      'isBounty', mp.is_bounty,
      'ghostActive', (mp.ghost_until is not null and mp.ghost_until > now()),
      'revealed', (mp.revealed_until is not null and mp.revealed_until > now()),
      'insideSafeZone', coalesce(pos.inside_safe_zone, true),
      'hasPosition', (pos.user_id is not null),
      'lat', case
        when v_match.phase in ('ended', 'cancelled') then null
        when mp.user_id = p_viewer then pos.lat
        when mp.status <> 'active' then null
        when mp.role = v_me.role then pos.lat
        when v_smoke_active and v_me.role = 'hunter' and mp.role = 'runner' then null
        when mp.ghost_until is not null and mp.ghost_until > now() then null
        when v_match.location_mode = 'live_turns' then pos.lat
        when v_match.phase = 'final_hunt' then pos.lat
        when mp.revealed_until is not null and mp.revealed_until > now() then pos.lat
        else null
      end,
      'lng', case
        when v_match.phase in ('ended', 'cancelled') then null
        when mp.user_id = p_viewer then pos.lng
        when mp.status <> 'active' then null
        when mp.role = v_me.role then pos.lng
        when v_smoke_active and v_me.role = 'hunter' and mp.role = 'runner' then null
        when mp.ghost_until is not null and mp.ghost_until > now() then null
        when v_match.location_mode = 'live_turns' then pos.lng
        when v_match.phase = 'final_hunt' then pos.lng
        when mp.revealed_until is not null and mp.revealed_until > now() then pos.lng
        else null
      end,
      'headingDeg', case
        when v_match.phase in ('ended', 'cancelled') then null
        when mp.user_id = p_viewer then pos.heading_deg
        when mp.status <> 'active' then null
        when mp.role = v_me.role then pos.heading_deg
        when v_match.location_mode = 'live_turns'
             and not (v_smoke_active and v_me.role = 'hunter' and mp.role = 'runner')
             and not (mp.ghost_until is not null and mp.ghost_until > now())
          then pos.heading_deg
        else null
      end,
      'speedMps', case
        when v_match.phase in ('ended', 'cancelled') then null
        when mp.user_id = p_viewer then pos.speed_mps
        when mp.status <> 'active' then null
        when mp.role = v_me.role then pos.speed_mps
        when v_match.location_mode = 'live_turns'
             and not (v_smoke_active and v_me.role = 'hunter' and mp.role = 'runner')
             and not (mp.ghost_until is not null and mp.ghost_until > now())
          then pos.speed_mps
        else null
      end,
      'accuracyM', case
        when mp.user_id = p_viewer then pos.accuracy_m
        when mp.status <> 'active' then null
        when mp.role = v_me.role then pos.accuracy_m
        when not (v_smoke_active and v_me.role = 'hunter' and mp.role = 'runner')
             and not (mp.ghost_until is not null and mp.ghost_until > now())
             and (v_match.location_mode = 'live_turns' or v_match.phase = 'final_hunt' or (mp.revealed_until is not null and mp.revealed_until > now()))
          then pos.accuracy_m
        else null
      end,
      'source', case
        when mp.user_id = p_viewer then pos.source
        when mp.status <> 'active' then null
        when mp.role = v_me.role then pos.source
        when not (v_smoke_active and v_me.role = 'hunter' and mp.role = 'runner')
             and not (mp.ghost_until is not null and mp.ghost_until > now())
             and (v_match.location_mode = 'live_turns' or v_match.phase = 'final_hunt' or (mp.revealed_until is not null and mp.revealed_until > now()))
          then pos.source
        else null
      end,
      'quality', case
        when mp.user_id = p_viewer then pos.quality
        when mp.status <> 'active' then null
        when mp.role = v_me.role then pos.quality
        when not (v_smoke_active and v_me.role = 'hunter' and mp.role = 'runner')
             and not (mp.ghost_until is not null and mp.ghost_until > now())
             and (v_match.location_mode = 'live_turns' or v_match.phase = 'final_hunt' or (mp.revealed_until is not null and mp.revealed_until > now()))
          then pos.quality
        else null
      end,
      'altitudeM', case
        when mp.user_id = p_viewer then pos.altitude_m
        else null
      end,
      'satellitesUsed', case
        when mp.user_id = p_viewer then pos.satellites_used
        else null
      end,
      'isEstimated', coalesce(pos.is_estimated, false),
      'positionUpdatedAt', case
        when v_match.phase in ('ended', 'cancelled') then null
        when mp.user_id = p_viewer then pos.updated_at
        when mp.status <> 'active' then null
        when mp.role = v_me.role then pos.updated_at
        when v_smoke_active and v_me.role = 'hunter' and mp.role = 'runner' then null
        when mp.ghost_until is not null and mp.ghost_until > now() then null
        when v_match.location_mode = 'live_turns'
          or v_match.phase = 'final_hunt'
          or (mp.revealed_until is not null and mp.revealed_until > now())
          then pos.updated_at
        else null
      end
    )
    order by mp.role asc, mp.captures_count desc, p.display_name asc
  ), '[]'::jsonb)
  into v_players
  from public.game_match_players mp
  join public.profiles p on p.id = mp.user_id
  left join public.game_player_positions pos
    on pos.match_id = mp.match_id and pos.user_id = mp.user_id
  where mp.match_id = p_match_id;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', o.id,
      'title', o.title,
      'kind', o.kind,
      'lat', o.lat,
      'lng', o.lng,
      'radiusM', o.radius_m,
      'xpReward', o.xp_reward,
      'status', o.status,
      'completedBy', o.completed_by
    )
    order by o.created_at asc
  ), '[]'::jsonb)
  into v_objectives
  from public.game_match_objectives o
  where o.match_id = p_match_id
    and (
      v_me.role = 'runner'
      or o.status = 'completed'
      or v_match.phase in ('ended', 'cancelled')
    );

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', c.id,
      'kind', c.kind,
      'label', c.label,
      'lat', c.lat,
      'lng', c.lng,
      'radiusM', c.radius_m,
      'expiresAt', c.expires_at
    )
    order by c.created_at desc
  ), '[]'::jsonb)
  into v_clues
  from public.game_clue_pings c
  where c.match_id = p_match_id
    and c.expires_at > now()
    and (c.target_side = 'all' or c.target_side = v_me.role);

  select coalesce(jsonb_agg(sub.ev), '[]'::jsonb)
  into v_events
  from (
    select jsonb_build_object(
      'id', e.id,
      'eventType', e.event_type,
      'actorId', e.actor_id,
      'payload', e.payload,
      'createdAt', e.created_at
    ) as ev
    from public.game_match_events e
    where e.match_id = p_match_id
    order by e.created_at desc
    limit 20
  ) sub;

  return jsonb_build_object(
    'id', v_match.id,
    'roomId', v_match.room_id,
    'gameKey', v_match.game_key,
    'modeKey', v_match.mode_key,
    'arenaName', v_match.arena_name,
    'centerLat', v_match.center_lat,
    'centerLng', v_match.center_lng,
    'initialRadiusM', v_match.initial_radius_m,
    'currentSafeRadiusM', v_match.current_safe_radius_m,
    'zoneShrinkSpeed', v_match.zone_shrink_speed,
    'locationMode', v_match.location_mode,
    'abilitiesEnabled', v_match.abilities_enabled,
    'captureRadiusM', v_match.capture_radius_m,
    'phase', v_match.phase,
    'winnerSide', v_match.winner_side,
    'endReason', v_match.end_reason,
    'smokeActive', v_smoke_active,
    'startedAt', v_match.started_at,
    'huntStartsAt', v_match.hunt_starts_at,
    'endsAt', v_match.ends_at,
    'endedAt', v_match.ended_at,
    'serverNow', now(),
    'myRole', v_me.role,
    'myStatus', v_me.status,
    'myGhostUntil', v_me.ghost_until,
    'players', v_players,
    'objectives', v_objectives,
    'clues', v_clues,
    'events', v_events
  );
end;
$$;

revoke all on function public.game_match_snapshot_json(uuid, uuid) from public, anon, authenticated;

-- 3. Drop old 7-arg signature to guarantee ZERO PostgREST PGRST203 overload ambiguity,
--    then recreate `game_update_gps` with default args for full backwards compatibility.
drop function if exists public.game_update_gps(
  uuid, double precision, double precision, double precision, double precision, double precision, timestamptz
);

create or replace function public.game_update_gps(
  p_match_id        uuid,
  p_lat             double precision,
  p_lng             double precision,
  p_accuracy_m      double precision default 20,
  p_heading_deg     double precision default null,
  p_speed_mps       double precision default null,
  p_client_ts       timestamptz default null,
  p_source          text default 'FUSED',
  p_provider        text default null,
  p_quality         text default 'FAIR',
  p_altitude_m      double precision default null,
  p_satellites_used integer default null,
  p_cn0_avg         double precision default null,
  p_seq             bigint default 0,
  p_is_mock         boolean default false,
  p_is_estimated    boolean default false
)
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user                 uuid := auth.uid();
  v_match                public.game_matches%rowtype;
  v_me                   public.game_match_players%rowtype;
  v_prev                 public.game_player_positions%rowtype;
  v_fix_ts               timestamptz := least(now() + interval '30 seconds', coalesce(p_client_ts, now()));
  v_acc                  double precision := least(2500.0, greatest(1.0, coalesce(p_accuracy_m, 25.0)));
  v_source               text := upper(coalesce(nullif(btrim(p_source), ''), 'FUSED'));
  v_quality              text := upper(coalesce(nullif(btrim(p_quality), ''), 'FAIR'));
  v_seq                  bigint := greatest(0, coalesce(p_seq, 0));
  v_dist_center          double precision;
  v_jump_dist            double precision;
  v_dt                   double precision;
  v_is_precision_upgrade boolean := false;
  v_is_source_upgrade    boolean := false;
  v_confirm_jump         boolean := false;
  v_inside_safe          boolean;
  v_last_crumb           timestamptz;
begin
  if v_user is null then return json_build_object('error', 'Please sign in.'); end if;
  if coalesce(p_is_mock, false) then
    return json_build_object('error', 'Mock or spoofed GPS locations are not permitted in matches.');
  end if;

  if p_lat is null or p_lng is null
     or p_lat < -90 or p_lat > 90 or p_lng < -180 or p_lng > 180
     or (abs(p_lat) < 0.0001 and abs(p_lng) < 0.0001) then
    return json_build_object('error', 'Invalid GPS coordinates.');
  end if;

  if v_source not in ('GNSS_GPS', 'FUSED', 'NETWORK', 'BROWSER', 'PDR_ESTIMATED') then
    v_source := 'FUSED';
  end if;
  if v_quality not in ('EXCELLENT', 'GOOD', 'FAIR', 'POOR', 'STALE', 'UNAVAILABLE') then
    v_quality := 'FAIR';
  end if;

  select * into v_match from public.game_matches where id = p_match_id;
  if not found then return json_build_object('error', 'Match not found.'); end if;

  select * into v_me from public.game_match_players where match_id = p_match_id and user_id = v_user;
  if not found or v_me.status <> 'active' then
    return json_build_object('error', 'You are no longer active in this match.');
  end if;

  perform public.game_advance_match_state(p_match_id);
  select * into v_match from public.game_matches where id = p_match_id;
  if v_match.phase in ('ended', 'cancelled') then
    return json_build_object('ok', true, 'match', public.game_match_snapshot_json(p_match_id, v_user));
  end if;

  select * into v_prev from public.game_player_positions where match_id = p_match_id and user_id = v_user;
  if found then
    -- Monotonic sequence guard (preferred) and timestamp guard (for legacy clients)
    if v_seq > 0 and coalesce(v_prev.seq, 0) > 0 and v_seq < v_prev.seq then
      return json_build_object(
        'ok', true,
        'staleIgnored', true,
        'match', public.game_match_snapshot_json(p_match_id, v_user)
      );
    end if;
    if v_seq = 0 and p_client_ts is not null and v_prev.client_fix_at is not null and v_fix_ts < v_prev.client_fix_at then
      return json_build_object(
        'ok', true,
        'staleIgnored', true,
        'match', public.game_match_snapshot_json(p_match_id, v_user)
      );
    end if;

    v_dt := greatest(
      0.8,
      coalesce(abs(extract(epoch from (v_fix_ts - v_prev.client_fix_at))), 0.8),
      extract(epoch from (now() - v_prev.updated_at))
    );
    v_jump_dist := public.game_haversine_m(v_prev.lat, v_prev.lng, p_lat, p_lng);

    -- Allow immediate upgrades from coarse/network/cold-start positions to tighter GPS locks!
    v_is_precision_upgrade :=
      (v_acc <= greatest(1.0, v_prev.accuracy_m) * 0.65)
      or (v_prev.accuracy_m > 35.0 and v_acc <= 25.0);
    v_is_source_upgrade :=
      (v_source = 'GNSS_GPS' and coalesce(v_prev.source, 'FUSED') <> 'GNSS_GPS' and coalesce(p_satellites_used, 4) >= 4)
      or (coalesce(v_prev.source, 'FUSED') = 'NETWORK' and v_source in ('GNSS_GPS', 'FUSED'));

    if v_dt >= 1.5 and (v_jump_dist / v_dt) > 45.0 and not v_is_precision_upgrade and not v_is_source_upgrade then
      -- Never permanently trap a player on a bad anchor: 2nd consistent coherent fix recovers cleanly
      v_confirm_jump :=
        v_prev.pending_jump_lat is not null
        and v_prev.pending_jump_lng is not null
        and coalesce(v_prev.pending_jump_count, 0) >= 1
        and public.game_haversine_m(v_prev.pending_jump_lat, v_prev.pending_jump_lng, p_lat, p_lng) <= 85.0
        and v_acc <= 75.0
        and v_source <> 'NETWORK';

      if not v_confirm_jump then
        update public.game_player_positions
           set pending_jump_lat = p_lat,
               pending_jump_lng = p_lng,
               pending_jump_count = coalesce(pending_jump_count, 0) + 1
         where match_id = p_match_id and user_id = v_user;

        return json_build_object(
          'ok', true,
          'warning', 'Verifying sudden location shift — send next coherent fix.',
          'match', public.game_match_snapshot_json(p_match_id, v_user)
        );
      end if;
    end if;
  end if;

  v_dist_center := public.game_haversine_m(v_match.center_lat, v_match.center_lng, p_lat, p_lng);
  v_inside_safe := v_dist_center <= greatest(v_match.current_safe_radius_m, 40);

  insert into public.game_player_positions (
    match_id, user_id, lat, lng, accuracy_m, heading_deg, speed_mps, inside_safe_zone,
    client_fix_at, updated_at, source, provider, quality, altitude_m, satellites_used,
    cn0_avg, is_mock, is_estimated, seq, received_at,
    pending_jump_lat, pending_jump_lng, pending_jump_count
  )
  values (
    p_match_id, v_user, p_lat, p_lng, v_acc, p_heading_deg,
    case when p_speed_mps is not null then least(45.0, greatest(0.0, p_speed_mps)) else null end,
    v_inside_safe, v_fix_ts, now(), v_source, p_provider, v_quality, p_altitude_m,
    p_satellites_used, p_cn0_avg, coalesce(p_is_mock, false), coalesce(p_is_estimated, false),
    v_seq, now(), null, null, 0
  )
  on conflict (match_id, user_id) do update set
    lat = excluded.lat,
    lng = excluded.lng,
    accuracy_m = excluded.accuracy_m,
    heading_deg = excluded.heading_deg,
    speed_mps = excluded.speed_mps,
    inside_safe_zone = excluded.inside_safe_zone,
    client_fix_at = excluded.client_fix_at,
    updated_at = now(),
    source = excluded.source,
    provider = excluded.provider,
    quality = excluded.quality,
    altitude_m = excluded.altitude_m,
    satellites_used = excluded.satellites_used,
    cn0_avg = excluded.cn0_avg,
    is_mock = excluded.is_mock,
    is_estimated = excluded.is_estimated,
    seq = greatest(public.game_player_positions.seq, excluded.seq),
    received_at = now(),
    pending_jump_lat = null,
    pending_jump_lng = null,
    pending_jump_count = 0;

  if v_me.role = 'runner' then
    if v_inside_safe then
      update public.game_match_players set out_of_zone_since = null
      where id = v_me.id and out_of_zone_since is not null;
    else
      update public.game_match_players set out_of_zone_since = coalesce(out_of_zone_since, now())
      where id = v_me.id;
    end if;
  end if;

  select max(recorded_at) into v_last_crumb
  from public.game_position_breadcrumbs where match_id = p_match_id and user_id = v_user;

  if v_last_crumb is null or v_last_crumb < now() - interval '12 seconds' then
    insert into public.game_position_breadcrumbs (match_id, user_id, lat, lng, recorded_at)
    values (p_match_id, v_user, p_lat, p_lng, now());
    delete from public.game_position_breadcrumbs
    where match_id = p_match_id and recorded_at < now() - interval '5 minutes';
  end if;

  return json_build_object(
    'ok', true,
    'distanceToCenterM', round(v_dist_center)::int,
    'insideSafeZone', v_inside_safe,
    'match', public.game_match_snapshot_json(p_match_id, v_user)
  );
end;
$$;
