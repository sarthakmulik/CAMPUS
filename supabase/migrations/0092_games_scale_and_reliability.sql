-- ============================================================================
-- CAMPUS GAMES — Migration 0092: High-Traffic Scaling, Stale-Packet Protection
-- & Motion Prediction Telemetry (Uber/Blinkit/Zomato Adaptive Architecture)
-- ============================================================================

-- 1. Monotonic client timestamp on live GPS table to drop delayed out-of-order packets
alter table public.game_player_positions
  add column if not exists client_fix_at timestamptz not null default now();

-- Covering index for multi-room active discovery & breadcrumb cleanup
create index if not exists game_rooms_active_lobby_idx
  on public.game_rooms (status, visibility, expires_at desc)
  where status = 'lobby';

create index if not exists game_breadcrumbs_user_time_idx
  on public.game_position_breadcrumbs (match_id, user_id, recorded_at desc);

-- 2. Upgrade snapshot JSON to expose `speedMps` strictly under same privacy gate
--    so teammates & revealed enemies animate smoothly via dead-reckoning.
create or replace function public.game_match_snapshot_json(p_match_id uuid, p_viewer uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_match public.game_matches%rowtype;
  v_me public.game_match_players%rowtype;
  v_players jsonb;
  v_events jsonb;
  v_objectives jsonb := '[]'::jsonb;
  v_clues jsonb := '[]'::jsonb;
  v_smoke_active boolean;
begin
  select * into v_match from public.game_matches where id = p_match_id;
  if not found then
    return jsonb_build_object('error', 'Match not found.');
  end if;

  select * into v_me from public.game_match_players
  where match_id = p_match_id and user_id = p_viewer;
  if not found then
    return jsonb_build_object('error', 'Only participants in this match can view match data.');
  end if;

  v_smoke_active := v_match.smoke_until is not null and v_match.smoke_until > now();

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
        else null
      end,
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
      'id', e.id,
      'eventType', e.event_type,
      'actorId', e.actor_id,
      'payload', e.payload,
      'createdAt', e.created_at
    )
    order by e.created_at desc
  ), '[]'::jsonb)
  into v_events
  from (
    select * from public.game_match_events
    where match_id = p_match_id
    order by created_at desc
    limit 20
  ) e;

  if to_regclass('public.game_match_objectives') is not null then
    execute $q$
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
      from public.game_match_objectives o
      where o.match_id = $1
    $q$ into v_objectives using p_match_id;
  end if;

  if to_regclass('public.game_clue_pings') is not null then
    execute $q$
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
      from public.game_clue_pings c
      where c.match_id = $1
        and c.expires_at > now()
        and (c.target_side = 'all' or c.target_side = $2)
    $q$ into v_clues using p_match_id, v_me.role;
  end if;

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

-- 3. Upgrade `game_update_gps` with optional monotonic `p_client_ts` guard
create or replace function public.game_update_gps(
  p_match_id uuid,
  p_lat double precision,
  p_lng double precision,
  p_accuracy_m double precision default 15,
  p_heading_deg double precision default null,
  p_speed_mps double precision default null,
  p_client_ts timestamptz default null
)
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_match public.game_matches%rowtype;
  v_me public.game_match_players%rowtype;
  v_prev public.game_player_positions%rowtype;
  v_fix_ts timestamptz := least(now() + interval '30 seconds', coalesce(p_client_ts, now()));
  v_dist_center double precision;
  v_jump_dist double precision;
  v_dt double precision;
  v_inside_safe boolean;
  v_last_crumb timestamptz;
begin
  if v_user is null then return json_build_object('error', 'Please sign in.'); end if;
  if p_lat is null or p_lng is null or p_lat < -90 or p_lat > 90 or p_lng < -180 or p_lng > 180 then
    return json_build_object('error', 'Invalid GPS coordinates.');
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

  -- Monotonic out-of-order delayed packet guard + impossible teleport guard
  select * into v_prev from public.game_player_positions where match_id = p_match_id and user_id = v_user;
  if found then
    if p_client_ts is not null and v_fix_ts < v_prev.client_fix_at then
      return json_build_object(
        'ok', true,
        'staleIgnored', true,
        'match', public.game_match_snapshot_json(p_match_id, v_user)
      );
    end if;

    v_dt := greatest(1.0, extract(epoch from (now() - v_prev.updated_at)));
    v_jump_dist := public.game_haversine_m(v_prev.lat, v_prev.lng, p_lat, p_lng);
    if v_dt >= 2.0 and (v_jump_dist / v_dt) > 45.0 then
      return json_build_object(
        'ok', true,
        'warning', 'Ignored abnormal GPS spike.',
        'match', public.game_match_snapshot_json(p_match_id, v_user)
      );
    end if;
  end if;

  v_dist_center := public.game_haversine_m(v_match.center_lat, v_match.center_lng, p_lat, p_lng);
  v_inside_safe := v_dist_center <= greatest(v_match.current_safe_radius_m, 40);

  insert into public.game_player_positions (
    match_id, user_id, lat, lng, accuracy_m, heading_deg, speed_mps, inside_safe_zone, client_fix_at, updated_at
  )
  values (
    p_match_id, v_user, p_lat, p_lng,
    least(500, greatest(1, coalesce(p_accuracy_m, 20))),
    p_heading_deg,
    case when p_speed_mps is not null then least(45.0, greatest(0.0, p_speed_mps)) else null end,
    v_inside_safe, v_fix_ts, now()
  )
  on conflict (match_id, user_id) do update set
    lat = excluded.lat,
    lng = excluded.lng,
    accuracy_m = excluded.accuracy_m,
    heading_deg = excluded.heading_deg,
    speed_mps = excluded.speed_mps,
    inside_safe_zone = excluded.inside_safe_zone,
    client_fix_at = excluded.client_fix_at,
    updated_at = now()
  where excluded.client_fix_at >= public.game_player_positions.client_fix_at;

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

-- Note: drop old 6-arg overload if present so PostgREST never hits PGRST203 ambiguous candidate!
drop function if exists public.game_update_gps(uuid, double precision, double precision, double precision, double precision, double precision);
