/* =====================================================================
   0087_campus_games_rooms_and_invites.sql — Phase 2: Multiplayer Rooms
   ---------------------------------------------------------------------
   Adds real-time multiplayer rooms, 6-char join codes, friend invites,
   custom "Play Anywhere" coordinates, and host/member lobby controls.

   Design & Security:
   - Reuses public.profiles, public.follows, public.user_blocks,
     public.account_can_write(), and public.create_notification().
   - Uses SECURITY DEFINER membership helper `is_game_room_member()` so
     RLS policies on game_rooms / game_room_members never self-recurse.
   - Publishes game_rooms, game_room_members, and game_room_invites onto
     supabase_realtime for live lobby synchronization.
   ===================================================================== */

-- ---------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------
create table if not exists public.game_rooms (
  id                uuid primary key default gen_random_uuid(),
  code              text not null unique,
  game_key          text not null default 'manhunt' references public.game_catalog(key),
  mode_key          text not null default 'classic' check (mode_key in ('classic','infection','bounty_hunter')),
  host_id           uuid not null references public.profiles(id) on delete cascade,
  name              text not null check (char_length(btrim(name)) between 2 and 60),
  visibility        text not null default 'private' check (visibility in ('private','friends','public')),
  arena_id          uuid references public.game_arenas(id) on delete set null,
  custom_area_name  text,
  center_lat        double precision,
  center_lng        double precision,
  radius_m          integer not null default 450 check (radius_m between 100 and 10000),
  is_anywhere       boolean not null default true,
  max_players       integer not null default 10 check (max_players between 2 and 30),
  duration_min      integer not null default 20 check (duration_min between 5 and 90),
  hunter_count      integer not null default 1 check (hunter_count between 1 and 10),
  head_start_sec    integer not null default 60 check (head_start_sec between 0 and 300),
  zone_shrink_speed text not null default 'normal' check (zone_shrink_speed in ('slow','normal','fast','none')),
  abilities_enabled boolean not null default true,
  location_mode     text not null default 'tactical_clues' check (location_mode in ('tactical_clues','live_turns')),
  status            text not null default 'lobby' check (status in ('lobby','starting','in_progress','completed','cancelled')),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  expires_at        timestamptz not null default (now() + interval '4 hours')
);

create index if not exists game_rooms_status_idx on public.game_rooms (status, visibility, updated_at desc);
create index if not exists game_rooms_host_idx on public.game_rooms (host_id, created_at desc);

create table if not exists public.game_room_members (
  room_id          uuid not null references public.game_rooms(id) on delete cascade,
  user_id          uuid not null references public.profiles(id) on delete cascade,
  is_ready         boolean not null default false,
  safety_accepted  boolean not null default false,
  joined_at        timestamptz not null default now(),
  primary key (room_id, user_id)
);

create index if not exists game_room_members_user_idx on public.game_room_members (user_id, joined_at desc);

create table if not exists public.game_room_invites (
  id          uuid primary key default gen_random_uuid(),
  room_id     uuid not null references public.game_rooms(id) on delete cascade,
  inviter_id  uuid not null references public.profiles(id) on delete cascade,
  invitee_id  uuid not null references public.profiles(id) on delete cascade,
  status      text not null default 'pending' check (status in ('pending','accepted','declined','expired')),
  created_at  timestamptz not null default now(),
  unique (room_id, invitee_id)
);

create index if not exists game_room_invites_invitee_idx on public.game_room_invites (invitee_id, status, created_at desc);

-- Non-recursive RLS membership helper
create or replace function public.is_game_room_member(p_room uuid, p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.game_room_members m
     where m.room_id = p_room and m.user_id = p_user
  );
$$;

revoke all on function public.is_game_room_member(uuid, uuid) from public;
grant execute on function public.is_game_room_member(uuid, uuid) to authenticated;

alter table public.game_rooms enable row level security;
alter table public.game_room_members enable row level security;
alter table public.game_room_invites enable row level security;

drop policy if exists game_rooms_read on public.game_rooms;
create policy game_rooms_read on public.game_rooms
  for select to authenticated
  using (
    public.is_game_room_member(id, auth.uid())
    or (status = 'lobby' and visibility = 'public')
    or (
      status = 'lobby'
      and visibility = 'friends'
      and exists (
        select 1 from public.follows f1
         where f1.follower_id = auth.uid() and f1.followed_id = host_id
      )
    )
    or exists (
      select 1 from public.game_room_invites inv
       where inv.room_id = id and inv.invitee_id = auth.uid() and inv.status = 'pending'
    )
  );

drop policy if exists game_room_members_read on public.game_room_members;
create policy game_room_members_read on public.game_room_members
  for select to authenticated
  using (public.is_game_room_member(room_id, auth.uid()));

drop policy if exists game_room_invites_read on public.game_room_invites;
create policy game_room_invites_read on public.game_room_invites
  for select to authenticated
  using (
    invitee_id = auth.uid()
    or inviter_id = auth.uid()
    or public.is_game_room_member(room_id, auth.uid())
  );

-- Enable Realtime broadcasts on lobby tables safely
do $$
begin
  begin
    alter publication supabase_realtime add table public.game_rooms;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.game_room_members;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.game_room_invites;
  exception when duplicate_object then null;
  end;
end $$;

-- ---------------------------------------------------------------------
-- 2. Room Code Generator + Internal JSON Serializer
-- ---------------------------------------------------------------------
create or replace function public.game_generate_room_code()
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_chars text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_code  text;
  v_tries int := 0;
begin
  loop
    v_code := '';
    for i in 1..6 loop
      v_code := v_code || substr(v_chars, 1 + floor(random() * length(v_chars))::int, 1);
    end loop;
    exit when not exists (
      select 1 from public.game_rooms r
       where r.code = v_code and r.status in ('lobby','starting','in_progress')
    );
    v_tries := v_tries + 1;
    if v_tries > 20 then
      raise exception 'Could not allocate a unique room code. Try again.';
    end if;
  end loop;
  return v_code;
end $$;

revoke all on function public.game_generate_room_code() from public, anon, authenticated;

create or replace function public.game_room_detail_json(p_room uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_r public.game_rooms;
  v_arena record;
  v_members jsonb;
  v_invites_cnt int;
begin
  select * into v_r from public.game_rooms where id = p_room;
  if not found then return null; end if;

  if v_r.arena_id is not null then
    select id, name, locality, city, center_lat, center_lng, default_radius_m, safety_notes
      into v_arena
      from public.game_arenas
     where id = v_r.arena_id;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'userId', m.user_id,
    'displayName', p.display_name,
    'username', p.username,
    'avatarUrl', p.avatar_url,
    'collegeShortName', c.short_name,
    'isHost', (m.user_id = v_r.host_id),
    'isReady', m.is_ready,
    'safetyAccepted', m.safety_accepted,
    'joinedAt', m.joined_at
  ) order by (m.user_id = v_r.host_id) desc, m.joined_at asc), '[]'::jsonb)
  into v_members
  from public.game_room_members m
  join public.profiles p on p.id = m.user_id
  left join public.colleges c on c.id = p.college_id
  where m.room_id = p_room;

  select count(*)::int into v_invites_cnt
    from public.game_room_invites i
   where i.room_id = p_room and i.status = 'pending';

  return jsonb_build_object(
    'id', v_r.id,
    'code', v_r.code,
    'gameKey', v_r.game_key,
    'modeKey', v_r.mode_key,
    'hostId', v_r.host_id,
    'name', v_r.name,
    'visibility', v_r.visibility,
    'arenaId', v_r.arena_id,
    'arenaName', coalesce(nullif(btrim(v_r.custom_area_name), ''), v_arena.name, 'Play Anywhere Zone'),
    'arenaSafetyNotes', coalesce(v_arena.safety_notes, 'Stay on pedestrian paths. Keep eyes up near roads and private property.'),
    'centerLat', coalesce(v_r.center_lat, v_arena.center_lat),
    'centerLng', coalesce(v_r.center_lng, v_arena.center_lng),
    'radiusM', v_r.radius_m,
    'isAnywhere', v_r.is_anywhere,
    'maxPlayers', v_r.max_players,
    'durationMin', v_r.duration_min,
    'hunterCount', v_r.hunter_count,
    'headStartSec', v_r.head_start_sec,
    'zoneShrinkSpeed', v_r.zone_shrink_speed,
    'abilitiesEnabled', v_r.abilities_enabled,
    'locationMode', v_r.location_mode,
    'status', v_r.status,
    'createdAt', v_r.created_at,
    'expiresAt', v_r.expires_at,
    'pendingInvitesCount', v_invites_cnt,
    'members', v_members
  );
end $$;

revoke all on function public.game_room_detail_json(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 3. Multiplayer Lobby RPCs
-- ---------------------------------------------------------------------
create or replace function public.game_create_room(p_params jsonb default '{}'::jsonb)
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user        uuid := auth.uid();
  v_name        text := btrim(coalesce(p_params ->> 'name', ''));
  v_game_key    text := coalesce(nullif(p_params ->> 'gameKey', ''), 'manhunt');
  v_mode_key    text := coalesce(nullif(p_params ->> 'modeKey', ''), 'classic');
  v_visibility  text := coalesce(nullif(p_params ->> 'visibility', ''), 'private');
  v_arena_id    uuid := nullif(p_params ->> 'arenaId', '')::uuid;
  v_custom_name text := nullif(btrim(coalesce(p_params ->> 'customAreaName', '')), '');
  v_lat         double precision := nullif(p_params ->> 'centerLat', '')::double precision;
  v_lng         double precision := nullif(p_params ->> 'centerLng', '')::double precision;
  v_radius      int := coalesce(nullif(p_params ->> 'radiusM', '')::int, 450);
  v_max         int := coalesce(nullif(p_params ->> 'maxPlayers', '')::int, 10);
  v_duration    int := coalesce(nullif(p_params ->> 'durationMin', '')::int, 20);
  v_hunters     int := coalesce(nullif(p_params ->> 'hunterCount', '')::int, 1);
  v_head_start  int := coalesce(nullif(p_params ->> 'headStartSec', '')::int, 60);
  v_shrink      text := coalesce(nullif(p_params ->> 'zoneShrinkSpeed', ''), 'normal');
  v_abilities   boolean := coalesce((p_params ->> 'abilitiesEnabled')::boolean, true);
  v_loc_mode    text := coalesce(nullif(p_params ->> 'locationMode', ''), 'tactical_clues');
  v_code        text;
  v_room_id     uuid;
begin
  if v_user is null then return jsonb_build_object('error', 'signin'); end if;
  if not public.account_can_write(v_user) then
    return jsonb_build_object('error', 'Your account cannot create game rooms right now.');
  end if;

  if char_length(v_name) < 2 then v_name := 'Manhunt Squad'; end if;
  if char_length(v_name) > 60 then v_name := left(v_name, 60); end if;

  if v_visibility not in ('private','friends','public') then v_visibility := 'private'; end if;
  if v_mode_key not in ('classic','infection','bounty_hunter') then v_mode_key := 'classic'; end if;
  if v_shrink not in ('slow','normal','fast','none') then v_shrink := 'normal'; end if;
  if v_loc_mode not in ('tactical_clues','live_turns') then v_loc_mode := 'tactical_clues'; end if;

  v_radius     := least(greatest(v_radius, 100), 10000);
  v_max        := least(greatest(v_max, 2), 30);
  v_duration   := least(greatest(v_duration, 5), 90);
  v_hunters    := least(greatest(v_hunters, 1), greatest(1, v_max - 1));
  v_head_start := least(greatest(v_head_start, 0), 300);

  if v_arena_id is not null then
    select a.center_lat, a.center_lng into v_lat, v_lng
      from public.game_arenas a
     where a.id = v_arena_id and a.status = 'active';
  end if;

  -- Cancel any stale previous open lobby hosted by the same user so a host
  -- doesn't accidentally leave ghost rooms behind
  update public.game_rooms
     set status = 'cancelled', updated_at = now()
   where host_id = v_user and status = 'lobby';

  v_code := public.game_generate_room_code();

  insert into public.game_rooms (
    code, game_key, mode_key, host_id, name, visibility,
    arena_id, custom_area_name, center_lat, center_lng, radius_m, is_anywhere,
    max_players, duration_min, hunter_count, head_start_sec,
    zone_shrink_speed, abilities_enabled, location_mode
  ) values (
    v_code, v_game_key, v_mode_key, v_user, v_name, v_visibility,
    v_arena_id, v_custom_name, v_lat, v_lng, v_radius, (v_arena_id is null),
    v_max, v_duration, v_hunters, v_head_start,
    v_shrink, v_abilities, v_loc_mode
  )
  returning id into v_room_id;

  insert into public.game_room_members (room_id, user_id, is_ready, safety_accepted)
  values (v_room_id, v_user, true, true);

  return jsonb_build_object('ok', true, 'room', public.game_room_detail_json(v_room_id));
end $$;

create or replace function public.game_join_room(
  p_code text default null,
  p_room_id uuid default null
)
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user     uuid := auth.uid();
  v_room     public.game_rooms;
  v_clean    text := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  v_cnt      int;
  v_invited  boolean;
begin
  if v_user is null then return jsonb_build_object('error', 'signin'); end if;
  if not public.account_can_write(v_user) then
    return jsonb_build_object('error', 'Your account cannot join game rooms right now.');
  end if;

  if p_room_id is not null then
    select * into v_room from public.game_rooms where id = p_room_id;
  elsif char_length(v_clean) >= 4 then
    select * into v_room
      from public.game_rooms
     where code = v_clean and status = 'lobby' and expires_at > now()
     limit 1;
  end if;

  if v_room.id is null then
    return jsonb_build_object('error', 'Room not found or has already expired.');
  end if;
  if v_room.status <> 'lobby' then
    return jsonb_build_object('error', 'That match has already started or ended.');
  end if;
  if v_room.expires_at <= now() then
    update public.game_rooms set status = 'cancelled', updated_at = now() where id = v_room.id;
    return jsonb_build_object('error', 'That room expired.');
  end if;

  -- Blocked players cannot enter a room containing someone they block or who blocks them
  if exists (
    select 1 from public.game_room_members m
    join public.user_blocks b
      on (b.blocker_id = v_user and b.blocked_id = m.user_id)
      or (b.blocker_id = m.user_id and b.blocked_id = v_user)
    where m.room_id = v_room.id
  ) then
    return jsonb_build_object('error', 'Unable to join this room due to a block preference.');
  end if;

  -- Already in room? Return cleanly
  if public.is_game_room_member(v_room.id, v_user) then
    return jsonb_build_object('ok', true, 'room', public.game_room_detail_json(v_room.id));
  end if;

  v_invited := exists (
    select 1 from public.game_room_invites i
     where i.room_id = v_room.id and i.invitee_id = v_user and i.status = 'pending'
  );

  -- If joined by UUID without code/invite, verify friends or public visibility
  if p_room_id is not null and v_clean = '' and not v_invited and v_room.visibility = 'private' then
    return jsonb_build_object('error', 'Private rooms require a room code or invite.');
  end if;

  select count(*)::int into v_cnt from public.game_room_members where room_id = v_room.id;
  if v_cnt >= v_room.max_players then
    return jsonb_build_object('error', 'This room is full.');
  end if;

  insert into public.game_room_members (room_id, user_id, is_ready, safety_accepted)
  values (v_room.id, v_user, false, false)
  on conflict (room_id, user_id) do nothing;

  update public.game_room_invites
     set status = 'accepted'
   where room_id = v_room.id and invitee_id = v_user and status = 'pending';

  update public.game_rooms set updated_at = now() where id = v_room.id;

  return jsonb_build_object('ok', true, 'room', public.game_room_detail_json(v_room.id));
end $$;

create or replace function public.game_room_detail(p_room_id uuid)
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
begin
  if v_user is null then return jsonb_build_object('error', 'signin'); end if;
  if not public.is_game_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'Join this room to view its lobby.');
  end if;
  return jsonb_build_object('ok', true, 'room', public.game_room_detail_json(p_room_id));
end $$;

create or replace function public.game_set_ready(
  p_room_id uuid,
  p_ready boolean,
  p_safety_accepted boolean default true
)
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
begin
  if v_user is null then return jsonb_build_object('error', 'signin'); end if;
  if not public.is_game_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'You are no longer in this room.');
  end if;
  if p_ready and not p_safety_accepted then
    return jsonb_build_object('error', 'Confirm real-world safety rules before readying up.');
  end if;

  update public.game_room_members
     set is_ready = p_ready,
         safety_accepted = (safety_accepted or p_safety_accepted)
   where room_id = p_room_id and user_id = v_user;

  update public.game_rooms set updated_at = now() where id = p_room_id;

  return jsonb_build_object('ok', true, 'room', public.game_room_detail_json(p_room_id));
end $$;

create or replace function public.game_update_room(p_room_id uuid, p_patch jsonb)
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_room public.game_rooms;
  v_max  int;
  v_hunters int;
begin
  if v_user is null then return jsonb_build_object('error', 'signin'); end if;
  select * into v_room from public.game_rooms where id = p_room_id;
  if v_room.id is null or v_room.host_id <> v_user then
    return jsonb_build_object('error', 'Only the host can update room settings.');
  end if;
  if v_room.status <> 'lobby' then
    return jsonb_build_object('error', 'Settings lock once a match starts.');
  end if;

  v_max := least(greatest(coalesce(nullif(p_patch ->> 'maxPlayers', '')::int, v_room.max_players), 2), 30);
  v_hunters := least(greatest(coalesce(nullif(p_patch ->> 'hunterCount', '')::int, v_room.hunter_count), 1), greatest(1, v_max - 1));

  update public.game_rooms
     set name = coalesce(nullif(left(btrim(p_patch ->> 'name'), 60), ''), name),
         visibility = case when (p_patch ->> 'visibility') in ('private','friends','public') then p_patch ->> 'visibility' else visibility end,
         mode_key = case when (p_patch ->> 'modeKey') in ('classic','infection','bounty_hunter') then p_patch ->> 'modeKey' else mode_key end,
         max_players = v_max,
         duration_min = least(greatest(coalesce(nullif(p_patch ->> 'durationMin', '')::int, duration_min), 5), 90),
         hunter_count = v_hunters,
         head_start_sec = least(greatest(coalesce(nullif(p_patch ->> 'headStartSec', '')::int, head_start_sec), 0), 300),
         zone_shrink_speed = case when (p_patch ->> 'zoneShrinkSpeed') in ('slow','normal','fast','none') then p_patch ->> 'zoneShrinkSpeed' else zone_shrink_speed end,
         abilities_enabled = coalesce((p_patch ->> 'abilitiesEnabled')::boolean, abilities_enabled),
         location_mode = case when (p_patch ->> 'locationMode') in ('tactical_clues','live_turns') then p_patch ->> 'locationMode' else location_mode end,
         arena_id = case when p_patch ? 'arenaId' then nullif(p_patch ->> 'arenaId', '')::uuid else arena_id end,
         custom_area_name = case when p_patch ? 'customAreaName' then nullif(btrim(p_patch ->> 'customAreaName'), '') else custom_area_name end,
         center_lat = case when p_patch ? 'centerLat' then nullif(p_patch ->> 'centerLat', '')::double precision else center_lat end,
         center_lng = case when p_patch ? 'centerLng' then nullif(p_patch ->> 'centerLng', '')::double precision else center_lng end,
         radius_m = least(greatest(coalesce(nullif(p_patch ->> 'radiusM', '')::int, radius_m), 100), 10000),
         is_anywhere = case when p_patch ? 'arenaId' then (nullif(p_patch ->> 'arenaId', '') is null) else is_anywhere end,
         updated_at = now()
   where id = p_room_id;

  return jsonb_build_object('ok', true, 'room', public.game_room_detail_json(p_room_id));
end $$;

create or replace function public.game_leave_or_kick(
  p_room_id uuid,
  p_target_user uuid default null
)
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user   uuid := auth.uid();
  v_room   public.game_rooms;
  v_victim uuid := coalesce(p_target_user, v_user);
  v_next   uuid;
begin
  if v_user is null then return jsonb_build_object('error', 'signin'); end if;
  select * into v_room from public.game_rooms where id = p_room_id;
  if v_room.id is null then return jsonb_build_object('ok', true); end if;

  if v_victim <> v_user and v_room.host_id <> v_user then
    return jsonb_build_object('error', 'Only the host can remove other players.');
  end if;

  delete from public.game_room_members where room_id = p_room_id and user_id = v_victim;

  if v_victim = v_room.host_id then
    select m.user_id into v_next
      from public.game_room_members m
     where m.room_id = p_room_id
     order by m.joined_at asc
     limit 1;
    if v_next is null then
      update public.game_rooms set status = 'cancelled', updated_at = now() where id = p_room_id;
      return jsonb_build_object('ok', true, 'roomClosed', true);
    else
      update public.game_rooms set host_id = v_next, updated_at = now() where id = p_room_id;
      update public.game_room_members set is_ready = true where room_id = p_room_id and user_id = v_next;
    end if;
  else
    update public.game_rooms set updated_at = now() where id = p_room_id;
  end if;

  return jsonb_build_object('ok', true, 'room', case when v_victim = v_user then null else public.game_room_detail_json(p_room_id) end);
end $$;

create or replace function public.game_list_invitable_friends(p_room_id uuid)
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
begin
  if v_user is null then return jsonb_build_object('error', 'signin'); end if;
  if not public.is_game_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'Only room members can see eligible friends.');
  end if;

  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'userId', p.id,
      'displayName', p.display_name,
      'username', p.username,
      'avatarUrl', p.avatar_url,
      'collegeShortName', c.short_name,
      'alreadyInvited', exists (
        select 1 from public.game_room_invites i
         where i.room_id = p_room_id and i.invitee_id = p.id and i.status = 'pending'
      )
    ) order by p.display_name asc), '[]'::jsonb)
    from public.follows f1
    join public.follows f2
      on f2.follower_id = f1.followed_id and f2.followed_id = f1.follower_id
    join public.profiles p on p.id = f1.followed_id
    left join public.colleges c on c.id = p.college_id
    where f1.follower_id = v_user
      and coalesce(p.account_status, 'active') = 'active'
      and not public.is_game_room_member(p_room_id, p.id)
      and not exists (
        select 1 from public.user_blocks b
         where (b.blocker_id = v_user and b.blocked_id = p.id)
            or (b.blocker_id = p.id and b.blocked_id = v_user)
      )
  );
end $$;

create or replace function public.game_invite_friend(p_room_id uuid, p_invitee_id uuid)
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_room public.game_rooms;
  v_actor record;
  v_is_mutual boolean;
begin
  if v_user is null then return jsonb_build_object('error', 'signin'); end if;
  if not public.account_can_write(v_user) then
    return jsonb_build_object('error', 'Your account cannot send invites right now.');
  end if;
  if not public.is_game_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'Join the room first before inviting friends.');
  end if;

  select * into v_room from public.game_rooms where id = p_room_id and status = 'lobby';
  if v_room.id is null then
    return jsonb_build_object('error', 'That lobby is no longer accepting players.');
  end if;

  v_is_mutual := exists (
    select 1 from public.follows f1
    join public.follows f2
      on f2.follower_id = f1.followed_id and f2.followed_id = f1.follower_id
    where f1.follower_id = v_user and f1.followed_id = p_invitee_id
  );
  if not v_is_mutual then
    return jsonb_build_object('error', 'You can only invite mutual friends on CAMPUS.');
  end if;

  if exists (
    select 1 from public.user_blocks b
     where (b.blocker_id = v_user and b.blocked_id = p_invitee_id)
        or (b.blocker_id = p_invitee_id and b.blocked_id = v_user)
  ) then
    return jsonb_build_object('error', 'Cannot invite this user.');
  end if;

  insert into public.game_room_invites (room_id, inviter_id, invitee_id, status)
  values (p_room_id, v_user, p_invitee_id, 'pending')
  on conflict (room_id, invitee_id) do update
    set status = 'pending', inviter_id = excluded.inviter_id, created_at = now();

  select display_name into v_actor from public.profiles where id = v_user;

  perform public.create_notification(
    p_invitee_id,
    v_user,
    'game_invite',
    'game_room',
    p_room_id,
    jsonb_build_object(
      'roomId', p_room_id,
      'roomCode', v_room.code,
      'roomName', v_room.name,
      'title', coalesce(v_actor.display_name, 'A friend') || ' invited you to Real-World Manhunt',
      'detail', v_room.name || ' · Code ' || v_room.code,
      'push_title', '🎯 Manhunt squad invite from ' || coalesce(v_actor.display_name, 'a friend'),
      'push_body', 'Tap to join "' || v_room.name || '" (Code: ' || v_room.code || ')',
      'push_url', '#game/' || v_room.code,
      'push_tag', 'game_invite:' || p_room_id::text
    )
  );

  return jsonb_build_object('ok', true);
end $$;

create or replace function public.game_respond_invite(p_invite_id uuid, p_accept boolean)
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_inv  public.game_room_invites;
begin
  if v_user is null then return jsonb_build_object('error', 'signin'); end if;
  select * into v_inv
    from public.game_room_invites
   where id = p_invite_id and invitee_id = v_user;
  if v_inv.id is null then
    return jsonb_build_object('error', 'Invite not found.');
  end if;

  if not p_accept then
    update public.game_room_invites set status = 'declined' where id = p_invite_id;
    return jsonb_build_object('ok', true, 'declined', true);
  end if;

  return public.game_join_room(null, v_inv.room_id);
end $$;

-- ---------------------------------------------------------------------
-- 4. Update games_home_summary() with LIVE rooms, friends & invites
-- ---------------------------------------------------------------------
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
  v_active_rooms jsonb;
  v_friends_playing jsonb;
  v_my_invites jsonb;
  v_current_room jsonb;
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
  ) into v_stats
  from public.game_statistics s
  where s.user_id = v_user;

  select coalesce(jsonb_agg(jsonb_build_object(
    'key', g.key,
    'title', g.title,
    'tagline', g.tagline,
    'description', g.description,
    'category', g.category,
    'minPlayers', g.min_players,
    'maxPlayers', g.max_players,
    'supportsGps', g.supports_gps,
    'supports3d', g.supports_3d,
    'status', g.status,
    'config', g.config
  ) order by g.sort_order), '[]'::jsonb)
  into v_catalog
  from public.game_catalog g;

  select coalesce(jsonb_agg(jsonb_build_object(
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
  ) order by a.is_preset desc, a.name asc), '[]'::jsonb)
  into v_arenas
  from public.game_arenas a
  where a.status = 'active'
    and (a.is_preset = true or a.created_by = v_user);

  select coalesce(jsonb_agg(jsonb_build_object(
    'key', a.key,
    'title', a.title,
    'description', a.description,
    'xpReward', a.xp_reward,
    'icon', a.icon,
    'earnedAt', ua.awarded_at
  ) order by a.sort_order), '[]'::jsonb)
  into v_achievements
  from public.game_achievements a
  left join public.game_user_achievements ua
    on ua.achievement_key = a.key and ua.user_id = v_user;

  select count(*)::int into v_friends_count
  from public.follows f1
  join public.follows f2
    on f2.follower_id = f1.followed_id and f2.followed_id = f1.follower_id
  where f1.follower_id = v_user;

  -- Active lobby the user currently belongs to (if any)
  select public.game_room_detail_json(r.id) into v_current_room
    from public.game_room_members m
    join public.game_rooms r on r.id = m.room_id
   where m.user_id = v_user
     and r.status in ('lobby','starting','in_progress')
     and r.expires_at > now()
   order by r.updated_at desc
   limit 1;

  -- Visible open lobbies (public or hosted by people the user follows)
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', r.id,
    'code', r.code,
    'name', r.name,
    'gameKey', r.game_key,
    'modeKey', r.mode_key,
    'visibility', r.visibility,
    'playerCount', (select count(*)::int from public.game_room_members m where m.room_id = r.id),
    'maxPlayers', r.max_players,
    'arenaName', coalesce(nullif(btrim(r.custom_area_name), ''), ar.name, 'Play Anywhere Zone'),
    'hostName', hp.display_name,
    'status', r.status
  ) order by r.updated_at desc), '[]'::jsonb)
  into v_active_rooms
  from public.game_rooms r
  join public.profiles hp on hp.id = r.host_id
  left join public.game_arenas ar on ar.id = r.arena_id
  where r.status = 'lobby'
    and r.expires_at > now()
    and (
      r.visibility = 'public'
      or (r.visibility = 'friends' and (
        r.host_id = v_user
        or exists (select 1 from public.follows f where f.follower_id = v_user and f.followed_id = r.host_id)
      ))
    )
    and not exists (
      select 1 from public.user_blocks b
       where (b.blocker_id = v_user and b.blocked_id = r.host_id)
          or (b.blocker_id = r.host_id and b.blocked_id = v_user)
    )
  limit 12;

  -- Friends currently inside a room/match
  select coalesce(jsonb_agg(jsonb_build_object(
    'userId', fp.id,
    'displayName', fp.display_name,
    'username', fp.username,
    'avatarUrl', fp.avatar_url,
    'roomId', r.id,
    'roomCode', r.code,
    'gameTitle', gc.title,
    'status', r.status
  ) order by r.updated_at desc), '[]'::jsonb)
  into v_friends_playing
  from public.follows f1
  join public.follows f2
    on f2.follower_id = f1.followed_id and f2.followed_id = f1.follower_id
  join public.game_room_members rm on rm.user_id = f1.followed_id
  join public.game_rooms r on r.id = rm.room_id
  join public.profiles fp on fp.id = f1.followed_id
  join public.game_catalog gc on gc.key = r.game_key
  where f1.follower_id = v_user
    and r.status in ('lobby','in_progress')
    and r.expires_at > now()
    and r.visibility <> 'private'
  limit 12;

  -- Pending room invitations for caller
  select coalesce(jsonb_agg(jsonb_build_object(
    'inviteId', inv.id,
    'roomId', r.id,
    'roomCode', r.code,
    'roomName', r.name,
    'inviterId', inv.inviter_id,
    'inviterName', ip.display_name,
    'inviterAvatarUrl', ip.avatar_url,
    'arenaName', coalesce(nullif(btrim(r.custom_area_name), ''), ar.name, 'Play Anywhere Zone'),
    'createdAt', inv.created_at
  ) order by inv.created_at desc), '[]'::jsonb)
  into v_my_invites
  from public.game_room_invites inv
  join public.game_rooms r on r.id = inv.room_id
  join public.profiles ip on ip.id = inv.inviter_id
  left join public.game_arenas ar on ar.id = r.arena_id
  where inv.invitee_id = v_user
    and inv.status = 'pending'
    and r.status = 'lobby'
    and r.expires_at > now();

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
    'recentMatches', '[]'::jsonb
  );
end $$;

grant execute on function public.game_create_room(jsonb)               to authenticated;
grant execute on function public.game_join_room(text, uuid)            to authenticated;
grant execute on function public.game_room_detail(uuid)                to authenticated;
grant execute on function public.game_set_ready(uuid, boolean, boolean) to authenticated;
grant execute on function public.game_update_room(uuid, jsonb)         to authenticated;
grant execute on function public.game_leave_or_kick(uuid, uuid)        to authenticated;
grant execute on function public.game_list_invitable_friends(uuid)     to authenticated;
grant execute on function public.game_invite_friend(uuid, uuid)        to authenticated;
grant execute on function public.game_respond_invite(uuid, boolean)    to authenticated;
