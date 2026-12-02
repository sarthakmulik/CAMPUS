-- ============================================================================
-- CAMPUS GAMES — Migration 0093: Fix `game_start_match` 6-arg `create_notification`
-- call AND enable REPLICA IDENTITY FULL on all Realtime-published Games tables
-- so lobby joins, readies, kicks, and match starts sync instantaneously.
-- ============================================================================

-- 1. Enable REPLICA IDENTITY FULL so Supabase Realtime WAL evaluates filters &
--    DELETE / UPDATE payloads accurately for all joined/leaving room members.
alter table public.game_rooms replica identity full;
alter table public.game_room_members replica identity full;
alter table public.game_room_invites replica identity full;
alter table public.game_matches replica identity full;
alter table public.game_match_players replica identity full;
alter table public.game_match_events replica identity full;

do $$
begin
  if to_regclass('public.game_match_objectives') is not null then
    alter table public.game_match_objectives replica identity full;
  end if;
  if to_regclass('public.game_clue_pings') is not null then
    alter table public.game_clue_pings replica identity full;
  end if;
end $$;

-- 2. Fix `game_start_match`: call 6-arg `public.create_notification` cleanly
--    (previous 7-arg signature caused 42883 function-not-found error on start)
create or replace function public.game_start_match(p_room_id uuid)
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_room public.game_rooms%rowtype;
  v_member_count int;
  v_ready_count int;
  v_hunters int;
  v_match_id uuid;
  v_hunt_at timestamptz;
  v_ends_at timestamptz;
  v_rec record;
  v_idx int := 0;
begin
  if v_user is null then return json_build_object('error', 'Please sign in.'); end if;
  if not public.account_can_write(v_user) then
    return json_build_object('error', 'Your account cannot start matches right now.');
  end if;

  select * into v_room from public.game_rooms where id = p_room_id for update;
  if not found then return json_build_object('error', 'Room not found.'); end if;
  if v_room.host_id <> v_user then
    return json_build_object('error', 'Only the room host can start the match.');
  end if;
  if v_room.status <> 'lobby' then
    return json_build_object('error', 'Match has already started or ended.');
  end if;

  select count(*),
         count(*) filter (where is_ready and safety_accepted)
    into v_member_count, v_ready_count
  from public.game_room_members where room_id = p_room_id;

  if v_member_count < 2 then
    return json_build_object('error', 'Need at least 2 players in the room to start.');
  end if;
  if v_ready_count < v_member_count then
    return json_build_object('error', 'All joined players must accept safety guidelines and mark Ready.');
  end if;

  v_hunters := greatest(1, least(v_member_count - 1, v_room.hunter_count));
  v_hunt_at := now() + make_interval(secs => v_room.head_start_sec);
  v_ends_at := v_hunt_at + make_interval(mins => v_room.duration_min);

  insert into public.game_matches (
    room_id, game_key, mode_key, arena_name, center_lat, center_lng,
    initial_radius_m, current_safe_radius_m, zone_shrink_speed,
    location_mode, abilities_enabled, duration_min, head_start_sec,
    phase, hunt_starts_at, ends_at
  )
  values (
    v_room.id, v_room.game_key, v_room.mode_key,
    coalesce(
      (select name from public.game_arenas where id = v_room.arena_id),
      nullif(v_room.custom_area_name, ''),
      'Open Play Zone'
    ),
    v_room.center_lat, v_room.center_lng,
    v_room.radius_m, v_room.radius_m, v_room.zone_shrink_speed,
    v_room.location_mode, v_room.abilities_enabled, v_room.duration_min, v_room.head_start_sec,
    case when v_room.head_start_sec > 0 then 'head_start' else 'active' end,
    v_hunt_at, v_ends_at
  )
  returning id into v_match_id;

  -- Fair randomized server role assignment
  for v_rec in
    select m.user_id
    from public.game_room_members m
    where m.room_id = p_room_id
    order by random()
  loop
    v_idx := v_idx + 1;
    insert into public.game_match_players (match_id, user_id, role)
    values (
      v_match_id,
      v_rec.user_id,
      case when v_idx <= v_hunters then 'hunter' else 'runner' end
    );

    if v_rec.user_id <> v_user then
      perform public.create_notification(
        v_rec.user_id,
        v_user,
        'game_started',
        'game_match',
        v_room.id,
        jsonb_build_object(
          'roomId', v_room.id,
          'roomCode', v_room.code,
          'slug', v_room.code,
          'matchId', v_match_id,
          'title', 'Manhunt started in ' || v_room.name || '!',
          'detail', 'Tap now to see your role and live 3D map.',
          'push_title', '🏃 Manhunt Started: ' || v_room.name,
          'push_body', 'Tap now to see your assigned role and live 3D map!',
          'push_url', '#game/' || v_room.code,
          'push_tag', 'game_match:' || v_match_id::text
        )
      );
    end if;
  end loop;

  update public.game_rooms set status = 'in_progress' where id = p_room_id;

  insert into public.game_match_events (match_id, actor_id, event_type, payload)
  values (
    v_match_id, v_user, 'match_started',
    jsonb_build_object('hunters', v_hunters, 'runners', v_member_count - v_hunters)
  );

  -- Pre-spawn live field objectives at match start
  if to_regclass('public.game_match_objectives') is not null then
    perform public.game_ensure_objectives(v_match_id);
  end if;

  return json_build_object(
    'ok', true,
    'match', public.game_match_snapshot_json(v_match_id, v_user)
  );
end;
$$;
