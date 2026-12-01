-- ============================================================================
-- CAMPUS GAMES — Migration 0091: Fix `connection_state` and `inv.expires_at`
-- column references in `game_room_detail_json` and `games_home_summary`.
-- ============================================================================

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
      'connectionState', 'online',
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
    and r.expires_at > now()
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
