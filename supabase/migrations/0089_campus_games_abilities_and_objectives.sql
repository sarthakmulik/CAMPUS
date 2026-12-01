-- ============================================================================
-- CAMPUS GAMES — Phase 5: Special Abilities, Clues & Field Objectives Engine
-- Migration: 0089_campus_games_abilities_and_objectives.sql
-- ============================================================================

-- ---------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------
create table if not exists public.game_match_objectives (
  id           uuid primary key default gen_random_uuid(),
  match_id     uuid not null references public.game_matches(id) on delete cascade,
  title        text not null,
  kind         text not null default 'supply_drop'
               check (kind in ('supply_drop', 'extraction_beacon', 'intel_node')),
  lat          double precision not null,
  lng          double precision not null,
  radius_m     integer not null default 28,
  xp_reward    integer not null default 25,
  status       text not null default 'active' check (status in ('active', 'completed')),
  completed_by uuid references public.profiles(id) on delete set null,
  completed_at timestamptz,
  created_at   timestamptz not null default now()
);

create index if not exists game_objectives_match_idx on public.game_match_objectives (match_id, status);

create table if not exists public.game_ability_uses (
  id             uuid primary key default gen_random_uuid(),
  match_id       uuid not null references public.game_matches(id) on delete cascade,
  user_id        uuid not null references public.profiles(id) on delete cascade,
  ability_key    text not null,
  cooldown_until timestamptz not null,
  used_at        timestamptz not null default now()
);

create index if not exists game_ability_uses_cd_idx
  on public.game_ability_uses (match_id, user_id, ability_key, cooldown_until desc);

create table if not exists public.game_clue_pings (
  id          uuid primary key default gen_random_uuid(),
  match_id    uuid not null references public.game_matches(id) on delete cascade,
  created_by  uuid references public.profiles(id) on delete set null,
  target_side text not null default 'hunter' check (target_side in ('hunter', 'runner', 'all')),
  kind        text not null check (kind in ('radar', 'footprint', 'area_scan', 'decoy', 'bounty')),
  label       text not null,
  lat         double precision not null,
  lng         double precision not null,
  radius_m    integer not null default 35,
  expires_at  timestamptz not null,
  created_at  timestamptz not null default now()
);

create index if not exists game_clue_pings_active_idx
  on public.game_clue_pings (match_id, expires_at desc);

alter table public.game_match_objectives enable row level security;
alter table public.game_ability_uses enable row level security;
alter table public.game_clue_pings enable row level security;

drop policy if exists game_objectives_read on public.game_match_objectives;
create policy game_objectives_read on public.game_match_objectives
  for select to authenticated
  using (public.is_game_match_member(match_id, auth.uid()));

drop policy if exists game_ability_uses_own_read on public.game_ability_uses;
create policy game_ability_uses_own_read on public.game_ability_uses
  for select to authenticated
  using (user_id = auth.uid() and public.is_game_match_member(match_id, auth.uid()));

-- Role-filtered clue pings (never leak hunter radar pings to runners or vice versa unless target_side='all')
drop policy if exists game_clue_pings_read on public.game_clue_pings;
create policy game_clue_pings_read on public.game_clue_pings
  for select to authenticated
  using (
    exists (
      select 1 from public.game_match_players mp
      where mp.match_id = game_clue_pings.match_id
        and mp.user_id = auth.uid()
        and (game_clue_pings.target_side = 'all' or game_clue_pings.target_side = mp.role)
    )
  );

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin
      alter publication supabase_realtime add table public.game_match_objectives;
    exception when duplicate_object then null;
    end;
    begin
      alter publication supabase_realtime add table public.game_clue_pings;
    exception when duplicate_object then null;
    end;
  end if;
end $$;

-- ---------------------------------------------------------------------
-- 2. Auto-Spawn Field Objectives inside Match Radius
-- ---------------------------------------------------------------------
create or replace function public.game_ensure_objectives(p_match_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_match public.game_matches%rowtype;
  v_existing int;
  v_titles text[] := array[
    'Alpha Relay Node',
    'Bravo Supply Cache',
    'Charlie Signal Post',
    'Delta Extraction Point'
  ];
  v_kinds text[] := array['intel_node', 'supply_drop', 'intel_node', 'extraction_beacon'];
  v_i int;
  v_dist_m double precision;
  v_angle double precision;
  v_lat_off double precision;
  v_lng_off double precision;
begin
  select count(*) into v_existing from public.game_match_objectives where match_id = p_match_id;
  if v_existing > 0 then
    return;
  end if;

  select * into v_match from public.game_matches where id = p_match_id;
  if not found or v_match.phase in ('ended', 'cancelled') then
    return;
  end if;

  for v_i in 1..4 loop
    v_angle := ((v_i - 1) * 90.0 + (random() * 50.0)) * pi() / 180.0;
    v_dist_m := greatest(35.0, v_match.initial_radius_m * (0.28 + random() * 0.42));
    v_lat_off := (v_dist_m * cos(v_angle)) / 111320.0;
    v_lng_off := (v_dist_m * sin(v_angle)) / greatest(20000.0, 111320.0 * cos(radians(v_match.center_lat)));

    insert into public.game_match_objectives (
      match_id, title, kind, lat, lng, radius_m, xp_reward
    ) values (
      p_match_id,
      v_titles[v_i],
      v_kinds[v_i],
      v_match.center_lat + v_lat_off,
      v_match.center_lng + v_lng_off,
      30,
      25
    );
  end loop;
end;
$$;

revoke all on function public.game_ensure_objectives(uuid) from public, anon, authenticated;

-- Upgrade game_start_match slightly by hooking objective generation directly
create or replace function public.game_match_state(p_match_id uuid)
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_cooldowns jsonb;
begin
  if v_user is null then return json_build_object('error', 'Please sign in.'); end if;
  if not public.is_game_match_member(p_match_id, v_user) then
    return json_build_object('error', 'Not a participant of this match.');
  end if;
  perform public.game_ensure_objectives(p_match_id);
  perform public.game_advance_match_state(p_match_id);

  select coalesce(jsonb_object_agg(u.ability_key, u.cooldown_until), '{}'::jsonb)
  into v_cooldowns
  from (
    select distinct on (ability_key) ability_key, cooldown_until
    from public.game_ability_uses
    where match_id = p_match_id and user_id = v_user and cooldown_until > now()
    order by ability_key, cooldown_until desc
  ) u;

  return json_build_object(
    'ok', true,
    'cooldowns', coalesce(v_cooldowns, '{}'::jsonb),
    'match', public.game_match_snapshot_json(p_match_id, v_user)
  );
end;
$$;

-- ---------------------------------------------------------------------
-- 3. Server-Validated Special Abilities Engine
-- ---------------------------------------------------------------------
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

  -- Check role permission & cooldown config per ability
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

  -- Execute ability effect cleanly on server
  if p_ability_key = 'radar_pulse' then
    if v_my_pos.user_id is null then
      return json_build_object('error', 'Lock GPS before activating Radar Pulse.');
    end if;
    for v_rec in
      select mp.id as mp_id, mp.user_id, pos.lat, pos.lng,
             coalesce(nullif(p.name, ''), p.username, 'Runner') as pname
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
    -- Reveal center sector of an active non-ghost runner with a generous privacy ring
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

    select mp.id as mp_id, mp.user_id, coalesce(nullif(p.name, ''), p.username, 'Runner') as pname, pos.lat, pos.lng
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

-- ---------------------------------------------------------------------
-- 4. Server-Validated Field Objective Completion
-- ---------------------------------------------------------------------
create or replace function public.game_complete_objective(
  p_match_id uuid,
  p_objective_id uuid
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
  v_obj public.game_match_objectives%rowtype;
  v_pos public.game_player_positions%rowtype;
  v_dist double precision;
  v_effect text;
begin
  if v_user is null then return json_build_object('error', 'Please sign in.'); end if;

  perform public.game_advance_match_state(p_match_id);
  select * into v_match from public.game_matches where id = p_match_id for update;
  if not found or v_match.phase in ('ended', 'cancelled') then
    return json_build_object('error', 'Match has already ended.');
  end if;

  select * into v_me from public.game_match_players where match_id = p_match_id and user_id = v_user;
  if not found or v_me.status <> 'active' then
    return json_build_object('error', 'Only active match participants can capture objectives.');
  end if;

  select * into v_obj from public.game_match_objectives
  where id = p_objective_id and match_id = p_match_id for update;
  if not found or v_obj.status <> 'active' then
    return json_build_object('error', 'This objective has already been claimed.');
  end if;

  select * into v_pos from public.game_player_positions
  where match_id = p_match_id and user_id = v_user;
  if not found or v_pos.updated_at < now() - interval '35 seconds' then
    return json_build_object('error', 'Lock your live GPS near the checkpoint first.');
  end if;

  v_dist := public.game_haversine_m(v_pos.lat, v_pos.lng, v_obj.lat, v_obj.lng);
  if v_dist > v_obj.radius_m then
    return json_build_object(
      'error',
      format('Move closer to %s (%sm away — need %sm).', v_obj.title, round(v_dist)::int, v_obj.radius_m)
    );
  end if;

  update public.game_match_objectives set
    status = 'completed',
    completed_by = v_user,
    completed_at = now()
  where id = v_obj.id;

  update public.game_match_players set
    objectives_count = objectives_count + 1
  where id = v_me.id;

  if v_me.role = 'runner' then
    update public.game_matches set
      ends_at = greatest(now() + interval '15 seconds', ends_at - interval '25 seconds')
    where id = p_match_id;
    update public.game_match_players set ghost_until = now() + interval '12 seconds'
    where id = v_me.id;
    v_effect := v_obj.title || ' secured! Extraction clock cut by 25s + 12s stealth.';
  else
    update public.game_match_players set revealed_until = now() + interval '10 seconds'
    where match_id = p_match_id and role = 'runner' and status = 'active'
      and (ghost_until is null or ghost_until < now());
    v_effect := v_obj.title || ' hacked! Exposed runner pings revealed for 10s.';
  end if;

  insert into public.game_match_events (match_id, actor_id, event_type, payload)
  values (
    p_match_id, v_user, 'objective_completed',
    jsonb_build_object('objectiveId', v_obj.id, 'title', v_obj.title, 'message', v_effect)
  );

  perform public.game_advance_match_state(p_match_id);

  return json_build_object(
    'ok', true,
    'message', v_effect,
    'match', public.game_match_snapshot_json(p_match_id, v_user)
  );
end;
$$;
