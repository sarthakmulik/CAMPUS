-- ============================================================================
-- CAMPUS GAMES — Phase 4: Core Real-World Manhunt Engine & Privacy Vault
-- Migration: 0088_campus_games_manhunt_engine.sql
--
-- Security model:
--   - `game_player_positions` and `game_position_breadcrumbs` have RLS enabled
--     with ZERO client SELECT policies and REVOKE ALL from anon/authenticated.
--   - All live coordinate reads go exclusively through `game_match_state()`,
--     which checks membership, active match status, role visibility, Ghost Mode,
--     Final Hunt, and Location Mode (`tactical_clues` vs `live_turns`).
--   - When a match ends or is cancelled, or a player leaves, their GPS rows
--     are immediately deleted from the vault.
-- ============================================================================

-- ---------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------
create table if not exists public.game_matches (
  id                    uuid primary key default gen_random_uuid(),
  room_id               uuid not null references public.game_rooms(id) on delete cascade,
  game_key              text not null default 'manhunt' references public.game_catalog(key),
  mode_key              text not null default 'classic',
  arena_name            text not null,
  center_lat            double precision not null,
  center_lng            double precision not null,
  initial_radius_m      integer not null,
  current_safe_radius_m integer not null,
  zone_shrink_speed     text not null default 'normal',
  location_mode         text not null default 'tactical_clues',
  abilities_enabled     boolean not null default true,
  capture_radius_m      integer not null default 22,
  duration_min          integer not null,
  head_start_sec        integer not null,
  phase                 text not null default 'head_start'
                        check (phase in ('head_start', 'active', 'final_hunt', 'ended', 'cancelled')),
  winner_side           text check (winner_side in ('hunters', 'runners', 'cancelled')),
  end_reason            text,
  smoke_until           timestamptz,
  smoke_by              uuid references public.profiles(id) on delete set null,
  started_at            timestamptz not null default now(),
  hunt_starts_at        timestamptz not null,
  ends_at               timestamptz not null,
  ended_at              timestamptz
);

create index if not exists game_matches_room_idx on public.game_matches (room_id);
create index if not exists game_matches_phase_idx on public.game_matches (phase, ended_at desc);

create table if not exists public.game_match_players (
  id                   uuid primary key default gen_random_uuid(),
  match_id             uuid not null references public.game_matches(id) on delete cascade,
  user_id              uuid not null references public.profiles(id) on delete cascade,
  role                 text not null check (role in ('hunter', 'runner')),
  status               text not null default 'active'
                       check (status in ('active', 'captured', 'left', 'eliminated')),
  captures_count       integer not null default 0,
  objectives_count     integer not null default 0,
  xp_earned            integer not null default 0,
  out_of_zone_since    timestamptz,
  ghost_until          timestamptz,
  revealed_until       timestamptz,
  is_bounty            boolean not null default false,
  joined_at            timestamptz not null default now(),
  captured_at          timestamptz,
  captured_by          uuid references public.profiles(id) on delete set null,
  unique (match_id, user_id)
);

create index if not exists game_match_players_user_idx on public.game_match_players (user_id, match_id);

-- Privacy Vault: GPS live coordinates — NEVER directly readable via PostgREST
create table if not exists public.game_player_positions (
  match_id         uuid not null references public.game_matches(id) on delete cascade,
  user_id          uuid not null references public.profiles(id) on delete cascade,
  lat              double precision not null,
  lng              double precision not null,
  accuracy_m       double precision not null default 20,
  heading_deg      double precision,
  speed_mps        double precision,
  inside_safe_zone boolean not null default true,
  updated_at       timestamptz not null default now(),
  primary key (match_id, user_id)
);

-- Rolling footprint trail for Footprint Scanner (last ~4 minutes only)
create table if not exists public.game_position_breadcrumbs (
  id          uuid primary key default gen_random_uuid(),
  match_id    uuid not null references public.game_matches(id) on delete cascade,
  user_id     uuid not null references public.profiles(id) on delete cascade,
  lat         double precision not null,
  lng         double precision not null,
  recorded_at timestamptz not null default now()
);

create index if not exists game_breadcrumbs_lookup_idx
  on public.game_position_breadcrumbs (match_id, recorded_at desc);

create table if not exists public.game_match_events (
  id         uuid primary key default gen_random_uuid(),
  match_id   uuid not null references public.game_matches(id) on delete cascade,
  actor_id   uuid references public.profiles(id) on delete set null,
  event_type text not null,
  payload    jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists game_match_events_idx
  on public.game_match_events (match_id, created_at desc);

-- ---------------------------------------------------------------------
-- 2. Non-recursive Membership Helper & RLS Lockdown
-- ---------------------------------------------------------------------
create or replace function public.is_game_match_member(p_match uuid, p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.game_match_players m
    where m.match_id = p_match and m.user_id = p_user
  );
$$;

alter table public.game_matches enable row level security;
alter table public.game_match_players enable row level security;
alter table public.game_player_positions enable row level security;
alter table public.game_position_breadcrumbs enable row level security;
alter table public.game_match_events enable row level security;

-- Revoke ALL direct client access on raw GPS tables
revoke all on table public.game_player_positions from public, anon, authenticated;
revoke all on table public.game_position_breadcrumbs from public, anon, authenticated;

drop policy if exists game_matches_read on public.game_matches;
create policy game_matches_read on public.game_matches
  for select to authenticated
  using (public.is_game_match_member(id, auth.uid()));

drop policy if exists game_match_players_read on public.game_match_players;
create policy game_match_players_read on public.game_match_players
  for select to authenticated
  using (public.is_game_match_member(match_id, auth.uid()));

drop policy if exists game_match_events_read on public.game_match_events;
create policy game_match_events_read on public.game_match_events
  for select to authenticated
  using (public.is_game_match_member(match_id, auth.uid()));

-- Publish match metadata & events to Realtime (NEVER positions table!)
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin
      alter publication supabase_realtime add table public.game_matches;
    exception when duplicate_object then null;
    end;
    begin
      alter publication supabase_realtime add table public.game_match_players;
    exception when duplicate_object then null;
    end;
    begin
      alter publication supabase_realtime add table public.game_match_events;
    exception when duplicate_object then null;
    end;
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 3. Spatial & Progression Helpers
-- ---------------------------------------------------------------------
create or replace function public.game_haversine_m(
  lat1 double precision,
  lng1 double precision,
  lat2 double precision,
  lng2 double precision
)
returns double precision
language plpgsql
immutable
as $$
declare
  r double precision := 6371000.0;
  dlat double precision;
  dlng double precision;
  a double precision;
begin
  if lat1 is null or lng1 is null or lat2 is null or lng2 is null then
    return 1e9;
  end if;
  dlat := radians(lat2 - lat1);
  dlng := radians(lng2 - lng1);
  a := sin(dlat / 2)^2 + cos(radians(lat1)) * cos(radians(lat2)) * sin(dlng / 2)^2;
  return 2 * r * atan2(sqrt(greatest(0, least(1, a))), sqrt(greatest(0, 1 - a)));
end;
$$;

create or replace function public.game_xp_level(p_xp integer)
returns integer
language plpgsql
immutable
as $$
declare
  v_rem int := greatest(0, coalesce(p_xp, 0));
  v_lvl int := 1;
  v_need int := 200;
begin
  while v_rem >= v_need loop
    v_rem := v_rem - v_need;
    v_lvl := v_lvl + 1;
    v_need := 200 * v_lvl;
  end loop;
  return v_lvl;
end;
$$;

create or replace function public.game_compute_safe_radius(
  p_initial_m integer,
  p_speed text,
  p_hunt_starts_at timestamptz,
  p_ends_at timestamptz
)
returns integer
language plpgsql
stable
as $$
declare
  v_min_floor integer := greatest(45, round(p_initial_m * 0.22)::int);
  v_total_sec double precision := greatest(60.0, extract(epoch from (p_ends_at - p_hunt_starts_at)));
  v_elapsed double precision := extract(epoch from (now() - p_hunt_starts_at));
  v_progress double precision;
  v_shrink_share double precision;
begin
  if p_speed = 'none' or v_elapsed <= 0 then
    return p_initial_m;
  end if;
  v_progress := greatest(0.0, least(1.0, v_elapsed / v_total_sec));
  v_shrink_share := case p_speed
    when 'slow' then 0.55
    when 'fast' then 0.92
    else 0.78
  end;
  return greatest(
    v_min_floor,
    round(p_initial_m - (p_initial_m - v_min_floor) * least(1.0, v_progress * v_shrink_share / 0.92))::int
  );
end;
$$;

-- ---------------------------------------------------------------------
-- 4. Match Finalizer (XP, Achievements, Leaderboard Ledger, Privacy Purge)
-- ---------------------------------------------------------------------
create or replace function public.game_finalize_match(
  p_match_id uuid,
  p_winner_side text,
  p_end_reason text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_match public.game_matches%rowtype;
  v_rec public.game_match_players%rowtype;
  v_survival_sec int;
  v_won boolean;
  v_xp int;
  v_total_xp int;
  v_played_count int;
  v_wins_count int;
  v_obj_count int;
begin
  select * into v_match from public.game_matches where id = p_match_id for update;
  if not found or v_match.ended_at is not null then
    return;
  end if;

  update public.game_matches set
    phase = case when p_winner_side = 'cancelled' then 'cancelled' else 'ended' end,
    winner_side = p_winner_side,
    end_reason = p_end_reason,
    ended_at = now()
  where id = p_match_id;

  update public.game_rooms set
    status = case when p_winner_side = 'cancelled' then 'cancelled' else 'ended' end
  where id = v_match.room_id;

  -- Privacy purge: immediately remove raw GPS coordinates & trails
  delete from public.game_player_positions where match_id = p_match_id;
  delete from public.game_position_breadcrumbs where match_id = p_match_id;

  if p_winner_side <> 'cancelled' then
    for v_rec in
      select * from public.game_match_players where match_id = p_match_id
    loop
      v_won := (v_rec.role = 'hunter' and p_winner_side = 'hunters')
            or (v_rec.role = 'runner' and p_winner_side = 'runners' and v_rec.status = 'active');
      v_survival_sec := greatest(
        0,
        extract(epoch from (coalesce(v_rec.captured_at, now()) - v_match.started_at))::int
      );
      v_xp := case when v_rec.status = 'left' then 15 else 45 end
            + (case when v_won then 65 else 0 end)
            + (v_rec.captures_count * 25)
            + (v_rec.objectives_count * 20)
            + (case when v_rec.role = 'runner' and v_rec.status = 'active' then 30 else 0 end);

      update public.game_match_players set xp_earned = v_xp where id = v_rec.id;

      insert into public.game_statistics (user_id) values (v_rec.user_id) on conflict (user_id) do nothing;

      update public.game_statistics set
        games_played = games_played + 1,
        games_won = games_won + (case when v_won then 1 else 0 end),
        hunter_wins = hunter_wins + (case when v_won and v_rec.role = 'hunter' then 1 else 0 end),
        runner_wins = runner_wins + (case when v_won and v_rec.role = 'runner' then 1 else 0 end),
        total_captures = total_captures + v_rec.captures_count,
        total_escapes = total_escapes + (case when v_rec.role = 'runner' and v_rec.status = 'active' then 1 else 0 end),
        objectives_completed = objectives_completed + v_rec.objectives_count,
        total_survival_sec = total_survival_sec + v_survival_sec,
        xp = xp + v_xp,
        season_xp = season_xp + v_xp,
        level = public.game_xp_level(xp + v_xp),
        updated_at = now()
      where user_id = v_rec.user_id
      returning games_played, games_won, objectives_completed, xp
        into v_played_count, v_wins_count, v_obj_count, v_total_xp;

      -- Achievement unlocks (atomic & idempotent)
      insert into public.game_user_achievements (user_id, achievement_key)
      values (v_rec.user_id, 'first_deploy') on conflict do nothing;

      if v_rec.captures_count > 0 then
        insert into public.game_user_achievements (user_id, achievement_key)
        values (v_rec.user_id, 'first_capture') on conflict do nothing;
      end if;

      if v_rec.role = 'runner' and v_rec.status = 'active' and p_winner_side = 'runners' then
        insert into public.game_user_achievements (user_id, achievement_key)
        values (v_rec.user_id, 'ghost_survivor') on conflict do nothing;
      end if;

      if v_obj_count >= 5 then
        insert into public.game_user_achievements (user_id, achievement_key)
        values (v_rec.user_id, 'objective_pro') on conflict do nothing;
      end if;

      if v_played_count >= 10 then
        insert into public.game_user_achievements (user_id, achievement_key)
        values (v_rec.user_id, 'campus_veteran') on conflict do nothing;
      end if;

      if v_wins_count >= 3 then
        insert into public.game_user_achievements (user_id, achievement_key)
        values (v_rec.user_id, 'win_streak_3') on conflict do nothing;
      end if;

      -- Award CAMPUS global leaderboard points (anti-farm daily capped in weights)
      if public.account_can_write(v_rec.user_id) then
        perform public.lb_award(
          v_rec.user_id,
          'game_match_played',
          'game_match',
          p_match_id,
          'main',
          'game_played:' || v_rec.user_id || ':' || p_match_id
        );
        if v_won then
          perform public.lb_award(
            v_rec.user_id,
            'game_match_won',
            'game_match',
            p_match_id,
            'main',
            'game_won:' || v_rec.user_id || ':' || p_match_id
          );
        end if;
      end if;
    end loop;
  end if;

  insert into public.game_match_events (match_id, event_type, payload)
  values (
    p_match_id,
    case when p_winner_side = 'cancelled' then 'match_cancelled' else 'match_ended' end,
    jsonb_build_object('winnerSide', p_winner_side, 'reason', p_end_reason)
  );
end;
$$;

revoke all on function public.game_finalize_match(uuid, text, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 5. Clock & Zone State Advancement Helper
-- ---------------------------------------------------------------------
create or replace function public.game_advance_match_state(p_match_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_match public.game_matches%rowtype;
  v_active_runners int;
  v_active_hunters int;
  v_next_radius int;
  v_next_phase text;
  v_final_hunt_at timestamptz;
begin
  select * into v_match from public.game_matches where id = p_match_id for update;
  if not found or v_match.phase in ('ended', 'cancelled') then
    return;
  end if;

  -- Eliminate runners continuously outside safe zone for > 45s
  update public.game_match_players set
    status = 'eliminated',
    captured_at = now()
  where match_id = p_match_id
    and role = 'runner'
    and status = 'active'
    and out_of_zone_since is not null
    and out_of_zone_since < now() - interval '45 seconds';

  select count(*) filter (where role = 'runner' and status = 'active'),
         count(*) filter (where role = 'hunter' and status = 'active')
    into v_active_runners, v_active_hunters
  from public.game_match_players
  where match_id = p_match_id;

  if v_active_runners = 0 then
    perform public.game_finalize_match(p_match_id, 'hunters', 'All runners captured!');
    return;
  end if;

  if v_active_hunters = 0 then
    perform public.game_finalize_match(p_match_id, 'runners', 'All hunters left the match.');
    return;
  end if;

  if now() >= v_match.ends_at then
    perform public.game_finalize_match(p_match_id, 'runners', 'Runners survived until time expired!');
    return;
  end if;

  v_final_hunt_at := v_match.ends_at - greatest(interval '45 seconds', (v_match.ends_at - v_match.hunt_starts_at) * 0.15);

  v_next_phase := case
    when now() < v_match.hunt_starts_at then 'head_start'
    when now() >= v_final_hunt_at then 'final_hunt'
    else 'active'
  end;

  v_next_radius := public.game_compute_safe_radius(
    v_match.initial_radius_m,
    v_match.zone_shrink_speed,
    v_match.hunt_starts_at,
    v_match.ends_at
  );

  if v_next_phase is distinct from v_match.phase or v_next_radius is distinct from v_match.current_safe_radius_m then
    update public.game_matches set
      phase = v_next_phase,
      current_safe_radius_m = v_next_radius
    where id = p_match_id;

    if v_match.phase = 'head_start' and v_next_phase = 'active' then
      insert into public.game_match_events (match_id, event_type, payload)
      values (p_match_id, 'hunt_begun', jsonb_build_object('message', 'Head start ended — hunters unleashed!'));
    elsif v_match.phase <> 'final_hunt' and v_next_phase = 'final_hunt' then
      insert into public.game_match_events (match_id, event_type, payload)
      values (p_match_id, 'final_hunt', jsonb_build_object('message', 'Final Hunt! Runner signatures amplified.'));
    end if;
  end if;
end;
$$;

revoke all on function public.game_advance_match_state(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 6. Privacy-Enforced Match Snapshot JSON Builder
-- ---------------------------------------------------------------------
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

  -- Build players array with strictly enforced server-side GPS visibility
  select coalesce(jsonb_agg(
    jsonb_build_object(
      'userId', mp.user_id,
      'displayName', coalesce(nullif(p.name, ''), p.username, 'Player'),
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
    order by mp.role asc, mp.captures_count desc, p.name asc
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

  -- If Phase 5 tables already exist, populate active objectives & role-scoped clues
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

-- ---------------------------------------------------------------------
-- 7. Public Player RPCs (Start, Poll, Update GPS, Capture, Emergency/Cancel)
-- ---------------------------------------------------------------------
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
        v_room.code,
        jsonb_build_object(
          'roomId', v_room.id,
          'roomCode', v_room.code,
          'matchId', v_match_id,
          'title', 'Manhunt started in ' || v_room.name || '!',
          'detail', 'Tap now to see your role and live 3D map.'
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

  return json_build_object(
    'ok', true,
    'match', public.game_match_snapshot_json(v_match_id, v_user)
  );
end;
$$;

create or replace function public.game_match_state(p_match_id uuid)
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
begin
  if v_user is null then return json_build_object('error', 'Please sign in.'); end if;
  if not public.is_game_match_member(p_match_id, v_user) then
    return json_build_object('error', 'Not a participant of this match.');
  end if;
  perform public.game_advance_match_state(p_match_id);
  return json_build_object('ok', true, 'match', public.game_match_snapshot_json(p_match_id, v_user));
end;
$$;

create or replace function public.game_update_gps(
  p_match_id uuid,
  p_lat double precision,
  p_lng double precision,
  p_accuracy_m double precision default 15,
  p_heading_deg double precision default null,
  p_speed_mps double precision default null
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

  -- Basic teleport / spoofing speed guard (allow initial lock, guard unrealistic leaps > 50 m/s)
  select * into v_prev from public.game_player_positions where match_id = p_match_id and user_id = v_user;
  if found then
    v_dt := greatest(1.0, extract(epoch from (now() - v_prev.updated_at)));
    v_jump_dist := public.game_haversine_m(v_prev.lat, v_prev.lng, p_lat, p_lng);
    if v_dt >= 2.0 and (v_jump_dist / v_dt) > 55.0 then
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
    match_id, user_id, lat, lng, accuracy_m, heading_deg, speed_mps, inside_safe_zone, updated_at
  )
  values (
    p_match_id, v_user, p_lat, p_lng, least(500, greatest(1, coalesce(p_accuracy_m, 20))),
    p_heading_deg, p_speed_mps, v_inside_safe, now()
  )
  on conflict (match_id, user_id) do update set
    lat = excluded.lat,
    lng = excluded.lng,
    accuracy_m = excluded.accuracy_m,
    heading_deg = excluded.heading_deg,
    speed_mps = excluded.speed_mps,
    inside_safe_zone = excluded.inside_safe_zone,
    updated_at = now();

  if v_me.role = 'runner' then
    if v_inside_safe then
      update public.game_match_players set out_of_zone_since = null
      where id = v_me.id and out_of_zone_since is not null;
    else
      update public.game_match_players set out_of_zone_since = coalesce(out_of_zone_since, now())
      where id = v_me.id;
    end if;
  end if;

  -- Store rolling breadcrumb every 12s (pruned after 5m) for Footprint Scanner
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

  select coalesce(nullif(name, ''), username, 'Runner') into v_target_name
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

create or replace function public.game_emergency_exit(p_match_id uuid)
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_match public.game_matches%rowtype;
begin
  if v_user is null then return json_build_object('error', 'Please sign in.'); end if;
  select * into v_match from public.game_matches where id = p_match_id;
  if not found then return json_build_object('error', 'Match not found.'); end if;

  update public.game_match_players set status = 'left'
  where match_id = p_match_id and user_id = v_user and status = 'active';

  delete from public.game_player_positions where match_id = p_match_id and user_id = v_user;
  delete from public.game_room_members where room_id = v_match.room_id and user_id = v_user;

  insert into public.game_match_events (match_id, actor_id, event_type, payload)
  values (p_match_id, v_user, 'emergency_exit', jsonb_build_object('message', 'Player safely exited match.'));

  perform public.game_advance_match_state(p_match_id);
  return json_build_object('ok', true, 'match', public.game_match_snapshot_json(p_match_id, v_user));
end;
$$;

create or replace function public.game_cancel_match(p_match_id uuid)
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_match public.game_matches%rowtype;
  v_room public.game_rooms%rowtype;
begin
  if v_user is null then return json_build_object('error', 'Please sign in.'); end if;
  select * into v_match from public.game_matches where id = p_match_id;
  if not found then return json_build_object('error', 'Match not found.'); end if;

  select * into v_room from public.game_rooms where id = v_match.room_id;
  if v_room.host_id <> v_user then
    return json_build_object('error', 'Only the match host can trigger emergency match cancellation.');
  end if;

  perform public.game_finalize_match(p_match_id, 'cancelled', 'Match stopped by host.');
  return json_build_object('ok', true, 'match', public.game_match_snapshot_json(p_match_id, v_user));
end;
$$;

-- ---------------------------------------------------------------------
-- 8. Extend `game_room_detail_json` & `games_home_summary` with `activeMatchId` + real `recentMatches`
-- ---------------------------------------------------------------------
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
      'displayName', coalesce(nullif(p.name, ''), p.username, 'Campus Player'),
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
    ) order by a.is_preset desc, a.name asc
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
      'hostName', coalesce(nullif(hp.name, ''), hp.username, 'Host'),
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
      'displayName', coalesce(nullif(fp.name, ''), fp.username, 'Friend'),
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
      'inviterName', coalesce(nullif(ip.name, ''), ip.username, 'Friend'),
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
