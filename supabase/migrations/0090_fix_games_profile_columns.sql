-- ============================================================================
-- CAMPUS GAMES — Migration 0090: Fix `profiles.display_name` references in
-- Phase 4/5 RPCs, add real custom Play Zone saving, and remove sample presets.
-- ============================================================================

delete from public.game_arenas where is_preset = true;

-- Safe helper: allow authenticated members to save real custom play zones
create or replace function public.game_save_arena(
  p_name text,
  p_locality text default '',
  p_city text default '',
  p_center_lat double precision default 0,
  p_center_lng double precision default 0,
  p_radius_m integer default 450,
  p_safety_notes text default ''
)
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_row public.game_arenas%rowtype;
begin
  if v_user is null then
    return json_build_object('error', 'Please sign in.');
  end if;
  if not public.account_can_write(v_user) then
    return json_build_object('error', 'Your account cannot save play areas right now.');
  end if;
  if length(trim(coalesce(p_name, ''))) < 2 then
    return json_build_object('error', 'Enter a name for this play zone.');
  end if;

  insert into public.game_arenas (
    campus_id, name, locality, city, center_lat, center_lng,
    default_radius_m, safety_notes, is_preset, created_by
  ) values (
    (select campus_id from public.profiles where id = v_user),
    left(trim(p_name), 60),
    left(trim(coalesce(p_locality, '')), 60),
    left(trim(coalesce(p_city, '')), 60),
    p_center_lat,
    p_center_lng,
    greatest(100, least(10000, coalesce(p_radius_m, 450))),
    coalesce(nullif(trim(p_safety_notes), ''), 'Play safely in pedestrian areas and obey local campus & traffic rules.'),
    false,
    v_user
  )
  returning * into v_row;

  return json_build_object(
    'ok', true,
    'arena', json_build_object(
      'id', v_row.id,
      'campusId', v_row.campus_id,
      'name', v_row.name,
      'locality', v_row.locality,
      'city', v_row.city,
      'centerLat', v_row.center_lat,
      'centerLng', v_row.center_lng,
      'defaultRadiusM', v_row.default_radius_m,
      'safetyNotes', v_row.safety_notes,
      'isPreset', v_row.is_preset
    )
  );
end;
$$;

grant execute on function public.game_save_arena(text, text, text, double precision, double precision, integer, text) to authenticated;

-- 1. Fix `game_room_detail_json` (`profiles.display_name`)
create or replace function public.game_room_detail_json(p_room uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_room public.game_rooms%rowtype;
  v_arena_name text;
  v_members jsonb;
  v_active_match_id uuid;
begin
  select * into v_room from public.game_rooms where id = p_room;
  if not found then
    return null;
  end if;

  if v_room.arena_id is not null then
    select name into v_arena_name from public.game_arenas where id = v_room.arena_id;
  end if;

  select m.id into v_active_match_id
  from public.game_matches m
  where m.room_id = v_room.id
    and m.phase in ('head_start', 'active', 'final_hunt')
  order by m.started_at desc
  limit 1;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'userId', m.user_id,
      'displayName', coalesce(nullif(p.display_name, ''), p.username, 'Campus Player'),
      'username', p.username,
      'avatarUrl', p.avatar_url,
      'collegeShortName', c.short_name,
      'isHost', (m.user_id = v_room.host_id),
      'isReady', m.is_ready,
      'safetyAccepted', m.safety_accepted,
      'connectionState', m.connection_state,
      'joinedAt', m.joined_at
    )
    order by (m.user_id = v_room.host_id) desc, m.joined_at asc
  ), '[]'::jsonb)
  into v_members
  from public.game_room_members m
  join public.profiles p on p.id = m.user_id
  left join public.colleges c on c.id = p.college_id
  where m.room_id = p_room;

  return jsonb_build_object(
    'id', v_room.id,
    'code', v_room.code,
    'name', v_room.name,
    'gameKey', v_room.game_key,
    'modeKey', v_room.mode_key,
    'visibility', v_room.visibility,
    'hostId', v_room.host_id,
    'arenaId', v_room.arena_id,
    'arenaName', coalesce(v_arena_name, nullif(v_room.custom_area_name, ''), 'Open Play Zone'),
    'customAreaName', v_room.custom_area_name,
    'centerLat', v_room.center_lat,
    'centerLng', v_room.center_lng,
    'radiusM', v_room.radius_m,
    'maxPlayers', v_room.max_players,
    'durationMin', v_room.duration_min,
    'hunterCount', v_room.hunter_count,
    'headStartSec', v_room.head_start_sec,
    'zoneShrinkSpeed', v_room.zone_shrink_speed,
    'abilitiesEnabled', v_room.abilities_enabled,
    'locationMode', v_room.location_mode,
    'status', v_room.status,
    'activeMatchId', v_active_match_id,
    'playerCount', jsonb_array_length(v_members),
    'readyCount', (
      select count(*) from public.game_room_members rm
      where rm.room_id = p_room and rm.is_ready = true
    ),
    'createdAt', v_room.created_at,
    'members', v_members
  );
end;
$$;

-- 2. Fix `game_match_snapshot_json` (`profiles.display_name`)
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
        when mp.role = v_me.role then pos.heading_deg
        when v_match.location_mode = 'live_turns' and not (mp.ghost_until is not null and mp.ghost_until > now()) then pos.heading_deg
        else null
      end,
      'accuracyM', case
        when mp.user_id = p_viewer then pos.accuracy_m
        else null
      end,
      'positionUpdatedAt', case
        when v_match.phase in ('ended', 'cancelled') then null
        else pos.updated_at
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

-- 3. Fix `game_attempt_capture` (`profiles.display_name`)
create or replace function public.game_attempt_capture(
  p_match_id uuid,
  p_target_user uuid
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
  v_hunter public.game_match_players%rowtype;
  v_target public.game_match_players%rowtype;
  v_h_pos public.game_player_positions%rowtype;
  v_t_pos public.game_player_positions%rowtype;
  v_dist double precision;
  v_target_name text;
begin
  if v_user is null then return json_build_object('error', 'Please sign in.'); end if;
  if v_user = p_target_user then return json_build_object('error', 'Cannot capture yourself.'); end if;

  perform public.game_advance_match_state(p_match_id);
  select * into v_match from public.game_matches where id = p_match_id for update;
  if not found or v_match.phase in ('ended', 'cancelled') then
    return json_build_object('error', 'Match has already ended.');
  end if;
  if v_match.phase = 'head_start' then
    return json_build_object('error', 'Hunters are locked until the head start countdown ends.');
  end if;

  select * into v_hunter from public.game_match_players where match_id = p_match_id and user_id = v_user;
  select * into v_target from public.game_match_players where match_id = p_match_id and user_id = p_target_user for update;

  if v_hunter.id is null or v_hunter.role <> 'hunter' or v_hunter.status <> 'active' then
    return json_build_object('error', 'Only active hunters can attempt captures.');
  end if;
  if v_target.id is null or v_target.role <> 'runner' or v_target.status <> 'active' then
    return json_build_object('error', 'Target runner is no longer active.');
  end if;

  select * into v_h_pos from public.game_player_positions where match_id = p_match_id and user_id = v_user;
  select * into v_t_pos from public.game_player_positions where match_id = p_match_id and user_id = p_target_user;

  if v_h_pos.user_id is null or v_t_pos.user_id is null then
    return json_build_object('error', 'Waiting for live GPS signal from both players.');
  end if;

  if v_h_pos.updated_at < now() - interval '35 seconds' or v_t_pos.updated_at < now() - interval '35 seconds' then
    return json_build_object('error', 'GPS signal too stale to verify capture.');
  end if;

  v_dist := public.game_haversine_m(v_h_pos.lat, v_h_pos.lng, v_t_pos.lat, v_t_pos.lng);
  if v_dist > v_match.capture_radius_m then
    return json_build_object(
      'error',
      format('Too far to capture (%sm away — get within %sm).', round(v_dist)::int, v_match.capture_radius_m)
    );
  end if;

  if v_match.mode_key = 'infection' then
    update public.game_match_players set
      role = 'hunter',
      captured_at = now(),
      captured_by = v_user
    where id = v_target.id;
  else
    update public.game_match_players set
      status = 'captured',
      captured_at = now(),
      captured_by = v_user
    where id = v_target.id;
  end if;

  update public.game_match_players set captures_count = captures_count + 1 where id = v_hunter.id;

  select coalesce(nullif(display_name, ''), username, 'Runner') into v_target_name
  from public.profiles where id = p_target_user;

  insert into public.game_match_events (match_id, actor_id, event_type, payload)
  values (
    p_match_id, v_user, 'capture',
    jsonb_build_object('targetId', p_target_user, 'targetName', v_target_name, 'distanceM', round(v_dist)::int)
  );

  perform public.game_advance_match_state(p_match_id);

  return json_build_object('ok', true, 'match', public.game_match_snapshot_json(p_match_id, v_user));
end;
$$;

-- 4. Fix `game_use_ability` (`profiles.display_name`)
create or replace function public.game_use_ability(
  p_match_id uuid,
  p_ability_key text,
  p_target_user uuid default null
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
  v_my_pos public.game_player_positions%rowtype;
  v_last_cd timestamptz;
  v_cd_sec int;
  v_hits int := 0;
  v_msg text := 'Ability activated.';
  v_rec record;
  v_angle double precision;
  v_lat double precision;
  v_lng double precision;
begin
  if v_user is null then return json_build_object('error', 'Please sign in.'); end if;

  perform public.game_advance_match_state(p_match_id);
  select * into v_match from public.game_matches where id = p_match_id for update;
  if not found or v_match.phase in ('ended', 'cancelled') then
    return json_build_object('error', 'Match has already ended.');
  end if;
  if not v_match.abilities_enabled then
    return json_build_object('error', 'Special abilities are disabled in this room.');
  end if;

  select * into v_me from public.game_match_players where match_id = p_match_id and user_id = v_user;
  if not found or v_me.status <> 'active' then
    return json_build_object('error', 'Only active players can trigger abilities.');
  end if;

  if v_me.role = 'hunter' and p_ability_key in ('radar_pulse', 'footprint_scanner', 'area_scan', 'bounty_target') then
    if v_match.phase = 'head_start' then
      return json_build_object('error', 'Hunter abilities unlock after the head start countdown.');
    end if;
    v_cd_sec := case p_ability_key
      when 'radar_pulse' then 45
      when 'footprint_scanner' then 40
      when 'area_scan' then 50
      else 75
    end;
  elsif v_me.role = 'runner' and p_ability_key in ('ghost_mode', 'decoy_signal', 'smoke_screen', 'emergency_escape') then
    v_cd_sec := case p_ability_key
      when 'ghost_mode' then 55
      when 'decoy_signal' then 45
      when 'smoke_screen' then 75
      else 90
    end;
  else
    return json_build_object('error', 'This ability is not available for your role.');
  end if;

  select max(cooldown_until) into v_last_cd
  from public.game_ability_uses
  where match_id = p_match_id and user_id = v_user and ability_key = p_ability_key;

  if v_last_cd is not null and v_last_cd > now() then
    return json_build_object(
      'error',
      format('Recharging (%ss remaining).', ceil(extract(epoch from (v_last_cd - now())))::int)
    );
  end if;

  select * into v_my_pos from public.game_player_positions
  where match_id = p_match_id and user_id = v_user;

  if p_ability_key = 'radar_pulse' then
    if v_my_pos.user_id is null then
      return json_build_object('error', 'Lock GPS before activating Radar Pulse.');
    end if;
    for v_rec in
      select mp.id as mp_id, mp.user_id, pos.lat, pos.lng,
             coalesce(nullif(p.display_name, ''), p.username, 'Runner') as pname
      from public.game_match_players mp
      join public.game_player_positions pos on pos.match_id = mp.match_id and pos.user_id = mp.user_id
      join public.profiles p on p.id = mp.user_id
      where mp.match_id = p_match_id
        and mp.role = 'runner'
        and mp.status = 'active'
        and (mp.ghost_until is null or mp.ghost_until < now())
        and public.game_haversine_m(v_my_pos.lat, v_my_pos.lng, pos.lat, pos.lng)
            <= greatest(200.0, v_match.current_safe_radius_m * 0.70)
    loop
      v_hits := v_hits + 1;
      update public.game_match_players set revealed_until = now() + interval '12 seconds'
      where id = v_rec.mp_id;
      insert into public.game_clue_pings (
        match_id, created_by, target_side, kind, label, lat, lng, radius_m, expires_at
      ) values (
        p_match_id, v_user, 'hunter', 'radar',
        'Radar: ' || v_rec.pname, v_rec.lat, v_rec.lng, 32, now() + interval '18 seconds'
      );
    end loop;
    v_msg := case when v_hits > 0
      then format('Radar Pulse locked %s runner signature(s)!', v_hits)
      else 'Radar Pulse swept nearby area — zero unmasked signatures.'
    end;

  elsif p_ability_key = 'footprint_scanner' then
    for v_rec in
      select distinct on (bc.user_id) bc.lat, bc.lng, bc.recorded_at
      from public.game_position_breadcrumbs bc
      join public.game_match_players mp on mp.match_id = bc.match_id and mp.user_id = bc.user_id
      where bc.match_id = p_match_id
        and mp.role = 'runner'
        and mp.status = 'active'
        and (mp.ghost_until is null or mp.ghost_until < now())
        and bc.recorded_at > now() - interval '3 minutes'
      order by bc.user_id, bc.recorded_at desc
    loop
      v_hits := v_hits + 1;
      insert into public.game_clue_pings (
        match_id, created_by, target_side, kind, label, lat, lng, radius_m, expires_at
      ) values (
        p_match_id, v_user, 'hunter', 'footprint',
        'Recent Footprints', v_rec.lat, v_rec.lng, 45, now() + interval '24 seconds'
      );
    end loop;
    v_msg := case when v_hits > 0
      then format('Revealed %s recent runner trail ping(s).', v_hits)
      else 'No fresh runner footprints detected.'
    end;

  elsif p_ability_key = 'area_scan' then
    select pos.lat, pos.lng into v_rec
    from public.game_match_players mp
    join public.game_player_positions pos on pos.match_id = mp.match_id and pos.user_id = mp.user_id
    where mp.match_id = p_match_id
      and mp.role = 'runner'
      and mp.status = 'active'
      and (mp.ghost_until is null or mp.ghost_until < now())
    order by random()
    limit 1;
    if found then
      v_hits := 1;
      v_angle := random() * 2 * pi();
      v_lat := v_rec.lat + (40.0 * cos(v_angle)) / 111320.0;
      v_lng := v_rec.lng + (40.0 * sin(v_angle)) / greatest(20000.0, 111320.0 * cos(radians(v_rec.lat)));
      insert into public.game_clue_pings (
        match_id, created_by, target_side, kind, label, lat, lng, radius_m, expires_at
      ) values (
        p_match_id, v_user, 'hunter', 'area_scan',
        'Area Scan Sector', v_lat, v_lng, greatest(80, round(v_match.current_safe_radius_m * 0.28)::int),
        now() + interval '22 seconds'
      );
      v_msg := 'Area Scan narrowed down a runner sector!';
    else
      v_msg := 'Area Scan clear — runners may be Ghosted.';
    end if;

  elsif p_ability_key = 'bounty_target' then
    update public.game_match_players set is_bounty = false
    where match_id = p_match_id and is_bounty = true;

    select mp.id as mp_id, mp.user_id, coalesce(nullif(p.display_name, ''), p.username, 'Runner') as pname, pos.lat, pos.lng
    into v_rec
    from public.game_match_players mp
    join public.profiles p on p.id = mp.user_id
    left join public.game_player_positions pos on pos.match_id = mp.match_id and pos.user_id = mp.user_id
    where mp.match_id = p_match_id
      and mp.role = 'runner'
      and mp.status = 'active'
      and (p_target_user is null or mp.user_id = p_target_user)
    order by random()
    limit 1;
    if found then
      update public.game_match_players
      set is_bounty = true, revealed_until = now() + interval '15 seconds'
      where id = v_rec.mp_id;
      if v_rec.lat is not null then
        insert into public.game_clue_pings (
          match_id, created_by, target_side, kind, label, lat, lng, radius_m, expires_at
        ) values (
          p_match_id, v_user, 'hunter', 'bounty',
          'BOUNTY: ' || v_rec.pname, v_rec.lat, v_rec.lng, 35, now() + interval '20 seconds'
        );
      end if;
      v_msg := 'Bounty assigned to ' || v_rec.pname || ' (+Bonus XP on capture)!';
    end if;

  elsif p_ability_key = 'ghost_mode' then
    update public.game_match_players
    set ghost_until = now() + interval '20 seconds', revealed_until = null
    where id = v_me.id;
    v_msg := 'Ghost Mode active for 20s — hidden from hunter scans & pings.';

  elsif p_ability_key = 'decoy_signal' then
    v_angle := random() * 2 * pi();
    v_lat := coalesce(v_my_pos.lat, v_match.center_lat) + (75.0 * cos(v_angle)) / 111320.0;
    v_lng := coalesce(v_my_pos.lng, v_match.center_lng) + (75.0 * sin(v_angle)) / greatest(20000.0, 111320.0 * cos(radians(v_match.center_lat)));
    insert into public.game_clue_pings (
      match_id, created_by, target_side, kind, label, lat, lng, radius_m, expires_at
    ) values (
      p_match_id, v_user, 'hunter', 'decoy',
      'Runner Ping', v_lat, v_lng, 30, now() + interval '22 seconds'
    );
    v_msg := 'Fake signal decoy deployed to throw hunters off your trail!';

  elsif p_ability_key = 'smoke_screen' then
    update public.game_matches set
      smoke_until = now() + interval '15 seconds',
      smoke_by = v_user
    where id = p_match_id;
    v_msg := 'Smoke Screen deployed for 15s — all runner live pins scrambled!';

  elsif p_ability_key = 'emergency_escape' then
    update public.game_match_players set
      ghost_until = now() + interval '12 seconds',
      revealed_until = null,
      is_bounty = false
    where id = v_me.id;
    v_msg := 'Emergency Escape triggered — bounty & scans cleared for 12s!';
  end if;

  insert into public.game_ability_uses (match_id, user_id, ability_key, cooldown_until)
  values (p_match_id, v_user, p_ability_key, now() + make_interval(secs => v_cd_sec));

  insert into public.game_match_events (match_id, actor_id, event_type, payload)
  values (
    p_match_id, v_user, 'ability_used',
    jsonb_build_object('ability', p_ability_key, 'message', v_msg)
  );

  return json_build_object(
    'ok', true,
    'message', v_msg,
    'cooldownUntil', now() + make_interval(secs => v_cd_sec),
    'match', public.game_match_snapshot_json(p_match_id, v_user)
  );
end;
$$;

-- 5. Fix `games_home_summary` (`profiles.display_name` everywhere)
create or replace function public.games_home_summary()
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_stats jsonb;
  v_catalog jsonb;
  v_arenas jsonb;
  v_achievements jsonb;
  v_friends_count int := 0;
  v_current_room_id uuid;
  v_current_room jsonb := null;
  v_active_rooms jsonb := '[]'::jsonb;
  v_friends_playing jsonb := '[]'::jsonb;
  v_my_invites jsonb := '[]'::jsonb;
  v_recent_matches jsonb := '[]'::jsonb;
begin
  if v_user is null then
    return jsonb_build_object('error', 'signin');
  end if;

  insert into public.game_statistics (user_id)
  values (v_user)
  on conflict (user_id) do nothing;

  select jsonb_build_object(
    'gamesPlayed', s.games_played,
    'gamesWon', s.games_won,
    'hunterWins', s.hunter_wins,
    'runnerWins', s.runner_wins,
    'totalCaptures', s.total_captures,
    'totalEscapes', s.total_escapes,
    'objectivesCompleted', s.objectives_completed,
    'totalSurvivalSec', s.total_survival_sec,
    'xp', s.xp,
    'level', s.level,
    'seasonXp', s.season_xp
  )
  into v_stats
  from public.game_statistics s
  where s.user_id = v_user;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'key', c.key,
      'title', c.title,
      'tagline', c.tagline,
      'description', c.description,
      'category', c.category,
      'minPlayers', c.min_players,
      'maxPlayers', c.max_players,
      'supportsGps', c.supports_gps,
      'supports3d', c.supports_3d,
      'status', c.status,
      'config', c.config
    ) order by c.sort_order asc
  ), '[]'::jsonb)
  into v_catalog
  from public.game_catalog c;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', a.id,
      'campusId', a.campus_id,
      'name', a.name,
      'locality', a.locality,
      'city', a.city,
      'centerLat', a.center_lat,
      'centerLng', a.center_lng,
      'defaultRadiusM', a.default_radius_m,
      'safetyNotes', a.safety_notes,
      'isPreset', a.is_preset
    ) order by a.created_at desc, a.name asc
  ), '[]'::jsonb)
  into v_arenas
  from public.game_arenas a
  where a.status = 'active';

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'key', a.key,
      'title', a.title,
      'description', a.description,
      'xpReward', a.xp_reward,
      'icon', a.icon,
      'earnedAt', ua.awarded_at
    ) order by a.sort_order asc
  ), '[]'::jsonb)
  into v_achievements
  from public.game_achievements a
  left join public.game_user_achievements ua
    on ua.achievement_key = a.key and ua.user_id = v_user;

  select count(*) into v_friends_count
  from public.follows f1
  join public.follows f2
    on f1.followed_id = f2.follower_id
   and f2.followed_id = f1.follower_id
  where f1.follower_id = v_user;

  select rm.room_id into v_current_room_id
  from public.game_room_members rm
  join public.game_rooms r on r.id = rm.room_id
  where rm.user_id = v_user
    and r.status in ('lobby', 'starting', 'in_progress')
  order by rm.joined_at desc
  limit 1;

  if v_current_room_id is not null then
    v_current_room := public.game_room_detail_json(v_current_room_id);
  end if;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', r.id,
      'code', r.code,
      'name', r.name,
      'gameKey', r.game_key,
      'modeKey', r.mode_key,
      'visibility', r.visibility,
      'playerCount', (select count(*) from public.game_room_members m where m.room_id = r.id),
      'maxPlayers', r.max_players,
      'arenaName', coalesce(a.name, nullif(r.custom_area_name, ''), 'Open Play Zone'),
      'hostName', coalesce(nullif(hp.display_name, ''), hp.username, 'Host'),
      'status', r.status
    ) order by r.created_at desc
  ), '[]'::jsonb)
  into v_active_rooms
  from public.game_rooms r
  join public.profiles hp on hp.id = r.host_id
  left join public.game_arenas a on a.id = r.arena_id
  where r.status = 'lobby'
    and r.expires_at > now()
    and (
      r.visibility = 'public'
      or (r.visibility = 'friends' and (
        r.host_id = v_user
        or exists (
          select 1 from public.follows f1
          where f1.follower_id = v_user and f1.followed_id = r.host_id
        )
      ))
    )
    and not exists (
      select 1 from public.user_blocks b
      where (b.blocker_id = v_user and b.blocked_id = r.host_id)
         or (b.blocker_id = r.host_id and b.blocked_id = v_user)
    )
  limit 12;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'userId', fp.id,
      'displayName', coalesce(nullif(fp.display_name, ''), fp.username, 'Friend'),
      'username', fp.username,
      'avatarUrl', fp.avatar_url,
      'roomId', r.id,
      'roomCode', r.code,
      'gameTitle', coalesce(c.title, 'Real-World Manhunt'),
      'status', r.status
    )
  ), '[]'::jsonb)
  into v_friends_playing
  from public.game_room_members rm
  join public.game_rooms r on r.id = rm.room_id
  join public.profiles fp on fp.id = rm.user_id
  left join public.game_catalog c on c.key = r.game_key
  where rm.user_id <> v_user
    and r.status in ('lobby', 'in_progress')
    and r.expires_at > now()
    and exists (
      select 1 from public.follows f1
      where f1.follower_id = v_user and f1.followed_id = rm.user_id
    )
  limit 10;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'inviteId', inv.id,
      'roomId', r.id,
      'roomCode', r.code,
      'roomName', r.name,
      'inviterId', inv.inviter_id,
      'inviterName', coalesce(nullif(ip.display_name, ''), ip.username, 'Friend'),
      'inviterAvatarUrl', ip.avatar_url,
      'arenaName', coalesce(a.name, nullif(r.custom_area_name, ''), 'Open Play Zone'),
      'createdAt', inv.created_at
    ) order by inv.created_at desc
  ), '[]'::jsonb)
  into v_my_invites
  from public.game_room_invites inv
  join public.game_rooms r on r.id = inv.room_id
  join public.profiles ip on ip.id = inv.inviter_id
  left join public.game_arenas a on a.id = r.arena_id
  where inv.invitee_id = v_user
    and inv.status = 'pending'
    and inv.expires_at > now()
    and r.status = 'lobby'
  limit 10;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'matchId', m.id,
      'gameKey', m.game_key,
      'modeKey', m.mode_key,
      'arenaName', m.arena_name,
      'role', mp.role,
      'won', (
        (mp.role = 'hunter' and m.winner_side = 'hunters')
        or (mp.role = 'runner' and m.winner_side = 'runners' and mp.status = 'active')
      ),
      'xpEarned', mp.xp_earned,
      'endedAt', m.ended_at
    ) order by m.ended_at desc
  ), '[]'::jsonb)
  into v_recent_matches
  from public.game_match_players mp
  join public.game_matches m on m.id = mp.match_id
  where mp.user_id = v_user
    and m.phase in ('ended', 'cancelled')
    and m.ended_at is not null
  limit 15;

  return jsonb_build_object(
    'stats', v_stats,
    'catalog', v_catalog,
    'arenas', v_arenas,
    'achievements', v_achievements,
    'friendsCount', v_friends_count,
    'currentRoom', v_current_room,
    'activeRooms', v_active_rooms,
    'friendsPlaying', v_friends_playing,
    'myInvites', v_my_invites,
    'recentMatches', v_recent_matches
  );
end;
$$;
