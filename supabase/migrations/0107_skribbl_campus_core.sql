/* =====================================================================
   0107_skribbl_campus_core.sql — CAMPUS GAMES Phase 1: Skribbl Campus
   ---------------------------------------------------------------------
   Production-quality, server-authoritative multiplayer drawing & guessing:
     1. Registers `skribbl` in `public.game_catalog` (non-GPS party game, 2-12).
     2. Curated `public.sk_word_bank` (easy / medium / hard + campus packs).
     3. Isolated `public.sk_room_secrets` with ZERO client SELECT privileges;
        secret words are released strictly to the current artist during drawing
        via `sk_get_my_secret_word()`, or revealed into `sk_rooms.revealed_word`
        only after round completion.
     4. Server-validated guessing, rank/speed scoring, anti-spam rate limits,
        progressive server-controlled letter hints, artist & host disconnect
        failover, public matchmaking + private 7-char codes + friend invites.
     5. Idempotent match finalization crediting existing `public.game_statistics`,
        `public.game_user_achievements`, and `public.lb_award` without creating
        any parallel progression system.
   ===================================================================== */

-- ---------------------------------------------------------------------
-- 0. Register Skribbl Campus in shared game_catalog
-- ---------------------------------------------------------------------
insert into public.game_catalog (
  key, title, tagline, description, category,
  min_players, max_players, supports_gps, supports_3d, status, sort_order, config
) values (
  'skribbl',
  'Skribbl Campus',
  'Draw fast. Guess faster. Live campus sketching.',
  '2-12 player real-time drawing and word guessing with PixiJS canvas, curated campus & pop packs, live hints, and shared CAMPUS XP.',
  'party',
  2,
  12,
  false,
  false,
  'live',
  2,
  jsonb_build_object(
    'onlineEnabled', true,
    'supportsPractice', true,
    'seededBy0107', true
  )
)
on conflict (key) do update set
  title        = excluded.title,
  tagline      = excluded.tagline,
  description  = excluded.description,
  category     = excluded.category,
  min_players  = excluded.min_players,
  max_players  = excluded.max_players,
  supports_gps = excluded.supports_gps,
  supports_3d  = excluded.supports_3d,
  status       = excluded.status,
  sort_order   = excluded.sort_order,
  config       = coalesce(public.game_catalog.config, '{}'::jsonb) || excluded.config;

-- ---------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------

create table if not exists public.sk_word_bank (
  id              serial primary key,
  word            text not null unique,
  normalized_word text not null,
  difficulty      text not null check (difficulty in ('easy', 'medium', 'hard')),
  category        text not null default 'general',
  is_active       boolean not null default true
);

create index if not exists sk_word_bank_diff_idx
  on public.sk_word_bank (difficulty, is_active);

create table if not exists public.sk_rooms (
  id                 uuid primary key default gen_random_uuid(),
  code               text not null unique,
  host_id            uuid not null references public.profiles(id) on delete cascade,
  visibility         text not null default 'private' check (visibility in ('public', 'friends', 'private')),
  status             text not null default 'lobby' check (status in ('lobby', 'drawing', 'round_reveal', 'finished', 'expired')),
  max_players        integer not null default 12 check (max_players between 2 and 12),
  round_count        integer not null default 3 check (round_count between 1 and 8),
  draw_time_sec      integer not null default 75 check (draw_time_sec in (45, 60, 75, 90, 120)),
  difficulty         text not null default 'mixed' check (difficulty in ('easy', 'medium', 'hard', 'mixed')),
  current_round      integer not null default 0,
  current_turn_index integer not null default 0,
  total_turns        integer not null default 0,
  current_artist_id  uuid references public.profiles(id) on delete set null,
  artist_order       jsonb not null default '[]'::jsonb,
  used_words         jsonb not null default '[]'::jsonb,
  word_category      text,
  word_length        integer not null default 0,
  masked_hint        text not null default '',
  revealed_word      text,
  turn_started_at    timestamptz,
  turn_ends_at       timestamptz,
  reveal_ends_at     timestamptz,
  xp_awarded         boolean not null default false,
  match_no           integer not null default 1,
  event_seq          bigint not null default 1,
  last_activity_at   timestamptz not null default now(),
  expires_at         timestamptz not null default (now() + interval '4 hours'),
  created_at         timestamptz not null default now()
);

create index if not exists sk_rooms_public_lobby_idx
  on public.sk_rooms (visibility, status, expires_at desc, created_at desc);

create table if not exists public.sk_room_secrets (
  room_id            uuid primary key references public.sk_rooms(id) on delete cascade,
  round_no           integer not null default 0,
  turn_index         integer not null default 0,
  secret_word        text not null,
  normalized_word    text not null,
  revealed_positions integer[] not null default '{}',
  updated_at         timestamptz not null default now()
);

create table if not exists public.sk_room_players (
  id                uuid primary key default gen_random_uuid(),
  room_id           uuid not null references public.sk_rooms(id) on delete cascade,
  user_id           uuid not null references public.profiles(id) on delete cascade,
  display_name      text not null,
  username          text,
  avatar_url        text,
  seat_index        integer not null,
  is_ready          boolean not null default false,
  score             integer not null default 0,
  round_score       integer not null default 0,
  has_guessed       boolean not null default false,
  guessed_at        timestamptz,
  guess_rank        integer,
  xp_earned         integer not null default 0,
  is_active         boolean not null default true,
  is_kicked         boolean not null default false,
  connection_state  text not null default 'online' check (connection_state in ('online', 'reconnecting', 'disconnected')),
  last_heartbeat_at timestamptz not null default now(),
  joined_at         timestamptz not null default now(),
  unique (room_id, user_id)
);

create index if not exists sk_room_players_room_idx
  on public.sk_room_players (room_id, is_active, seat_index);

create index if not exists sk_room_players_user_idx
  on public.sk_room_players (user_id, is_active);

create table if not exists public.sk_room_invites (
  id         uuid primary key default gen_random_uuid(),
  room_id    uuid not null references public.sk_rooms(id) on delete cascade,
  inviter_id uuid not null references public.profiles(id) on delete cascade,
  invitee_id uuid not null references public.profiles(id) on delete cascade,
  status     text not null default 'pending' check (status in ('pending', 'accepted', 'declined', 'expired', 'revoked')),
  expires_at timestamptz not null default (now() + interval '4 hours'),
  created_at timestamptz not null default now(),
  unique (room_id, invitee_id)
);

create index if not exists sk_room_invites_invitee_idx
  on public.sk_room_invites (invitee_id, status, expires_at desc);

create table if not exists public.sk_guesses (
  id             uuid primary key default gen_random_uuid(),
  room_id        uuid not null references public.sk_rooms(id) on delete cascade,
  round_no       integer not null default 0,
  turn_index     integer not null default 0,
  user_id        uuid references public.profiles(id) on delete set null,
  author_name    text not null default 'System',
  kind           text not null check (kind in ('guess', 'close', 'correct', 'system')),
  message        text not null,
  points_awarded integer not null default 0,
  created_at     timestamptz not null default now()
);

create index if not exists sk_guesses_room_created_idx
  on public.sk_guesses (room_id, created_at desc);

create table if not exists public.sk_rate_limits (
  user_id           uuid not null references public.profiles(id) on delete cascade,
  action_key        text not null,
  window_started_at timestamptz not null default now(),
  attempt_count     integer not null default 0,
  locked_until      timestamptz,
  primary key (user_id, action_key)
);

-- ---------------------------------------------------------------------
-- 2. RLS Enablement & Default-Privilege Lockdowns
-- ---------------------------------------------------------------------

alter table public.sk_word_bank    enable row level security;
alter table public.sk_rooms        enable row level security;
alter table public.sk_room_secrets enable row level security;
alter table public.sk_room_players enable row level security;
alter table public.sk_room_invites enable row level security;
alter table public.sk_guesses      enable row level security;
alter table public.sk_rate_limits  enable row level security;

revoke all on table
  public.sk_word_bank,
  public.sk_rooms,
  public.sk_room_secrets,
  public.sk_room_players,
  public.sk_room_invites,
  public.sk_guesses,
  public.sk_rate_limits
from public, anon, authenticated;

-- Only joined room members can select room state, player roster, or chat feed;
-- word_bank, secrets, and rate_limits have ZERO direct client SELECT access.
grant select on table
  public.sk_rooms,
  public.sk_room_players,
  public.sk_room_invites,
  public.sk_guesses
to authenticated;

create or replace function public.sk_is_room_member(p_room uuid, p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.sk_room_players p
     where p.room_id = p_room
       and p.user_id = p_user
       and p.is_active = true
  );
$$;

revoke all on function public.sk_is_room_member(uuid, uuid) from public, anon;
grant execute on function public.sk_is_room_member(uuid, uuid) to authenticated;

drop policy if exists sk_rooms_member_select on public.sk_rooms;
create policy sk_rooms_member_select on public.sk_rooms
  for select to authenticated
  using (public.sk_is_room_member(id));

drop policy if exists sk_room_players_member_select on public.sk_room_players;
create policy sk_room_players_member_select on public.sk_room_players
  for select to authenticated
  using (public.sk_is_room_member(room_id));

drop policy if exists sk_guesses_member_select on public.sk_guesses;
create policy sk_guesses_member_select on public.sk_guesses
  for select to authenticated
  using (public.sk_is_room_member(room_id));

drop policy if exists sk_room_invites_participant_select on public.sk_room_invites;
create policy sk_room_invites_participant_select on public.sk_room_invites
  for select to authenticated
  using (inviter_id = auth.uid() or invitee_id = auth.uid());

-- ---------------------------------------------------------------------
-- 3. Seed Word Bank (Indian Campus + Universal Sketch Prompts)
-- ---------------------------------------------------------------------

insert into public.sk_word_bank (word, normalized_word, difficulty, category) values
  -- Easy (Campus & Everyday)
  ('apple', 'apple', 'easy', 'food'),
  ('chai', 'chai', 'easy', 'campus'),
  ('hostel', 'hostel', 'easy', 'campus'),
  ('laptop', 'laptop', 'easy', 'tech'),
  ('backpack', 'backpack', 'easy', 'campus'),
  ('coffee', 'coffee', 'easy', 'food'),
  ('samosa', 'samosa', 'easy', 'food'),
  ('bicycle', 'bicycle', 'easy', 'transport'),
  ('umbrella', 'umbrella', 'easy', 'objects'),
  ('camera', 'camera', 'easy', 'tech'),
  ('pizza', 'pizza', 'easy', 'food'),
  ('guitar', 'guitar', 'easy', 'music'),
  ('notebook', 'notebook', 'easy', 'campus'),
  ('sunglasses', 'sunglasses', 'easy', 'objects'),
  ('headset', 'headset', 'easy', 'tech'),
  ('rocket', 'rocket', 'easy', 'space'),
  ('banana', 'banana', 'easy', 'food'),
  ('soccer', 'soccer', 'easy', 'sports'),
  ('cricket', 'cricket', 'easy', 'sports'),
  ('burger', 'burger', 'easy', 'food'),
  ('cactus', 'cactus', 'easy', 'nature'),
  ('rainbow', 'rainbow', 'easy', 'nature'),
  ('trophy', 'trophy', 'easy', 'objects'),
  ('clock', 'clock', 'easy', 'objects'),
  ('candle', 'candle', 'easy', 'objects'),
  ('bridge', 'bridge', 'easy', 'places'),
  ('library', 'library', 'easy', 'campus'),
  ('pencil', 'pencil', 'easy', 'campus'),
  ('icecream', 'icecream', 'easy', 'food'),
  ('scooter', 'scooter', 'easy', 'transport'),
  ('balloon', 'balloon', 'easy', 'objects'),
  ('castle', 'castle', 'easy', 'places'),
  ('mountain', 'mountain', 'easy', 'nature'),
  ('dolphin', 'dolphin', 'easy', 'animals'),
  ('penguin', 'penguin', 'easy', 'animals'),
  ('octopus', 'octopus', 'easy', 'animals'),
  ('butterfly', 'butterfly', 'easy', 'animals'),
  ('diamond', 'diamond', 'easy', 'objects'),
  ('compass', 'compass', 'easy', 'objects'),
  ('megaphone', 'megaphone', 'easy', 'objects'),
  -- Medium
  ('canteen', 'canteen', 'medium', 'campus'),
  ('whiteboard', 'whiteboard', 'medium', 'campus'),
  ('exam hall', 'examhall', 'medium', 'campus'),
  ('proxy', 'proxy', 'medium', 'campus'),
  ('hackathon', 'hackathon', 'medium', 'tech'),
  ('maggi', 'maggi', 'medium', 'food'),
  ('streetlamp', 'streetlamp', 'medium', 'places'),
  ('headphones', 'headphones', 'medium', 'tech'),
  ('skateboard', 'skateboard', 'medium', 'sports'),
  ('microscope', 'microscope', 'medium', 'campus'),
  ('telescope', 'telescope', 'medium', 'space'),
  ('submarine', 'submarine', 'medium', 'transport'),
  ('volcano', 'volcano', 'medium', 'nature'),
  ('waterfall', 'waterfall', 'medium', 'nature'),
  ('treehouse', 'treehouse', 'medium', 'places'),
  ('parachute', 'parachute', 'medium', 'actions'),
  ('flashlight', 'flashlight', 'medium', 'objects'),
  ('hourglass', 'hourglass', 'medium', 'objects'),
  ('stethoscope', 'stethoscope', 'medium', 'objects'),
  ('projector', 'projector', 'medium', 'campus'),
  ('microphone', 'microphone', 'medium', 'music'),
  ('basketball', 'basketball', 'medium', 'sports'),
  ('badminton', 'badminton', 'medium', 'sports'),
  ('chessboard', 'chessboard', 'medium', 'objects'),
  ('rollercoaster', 'rollercoaster', 'medium', 'places'),
  ('boomerang', 'boomerang', 'medium', 'objects'),
  ('windmill', 'windmill', 'medium', 'places'),
  ('lighthouse', 'lighthouse', 'medium', 'places'),
  ('fireworks', 'fireworks', 'medium', 'events'),
  ('flamingo', 'flamingo', 'medium', 'animals'),
  ('hedgehog', 'hedgehog', 'medium', 'animals'),
  ('chameleon', 'chameleon', 'medium', 'animals'),
  ('astronaut', 'astronaut', 'medium', 'space'),
  ('keyboard', 'keyboard', 'medium', 'tech'),
  ('smartwatch', 'smartwatch', 'medium', 'tech'),
  ('drone', 'drone', 'medium', 'tech'),
  ('popcorn', 'popcorn', 'medium', 'food'),
  ('panipuri', 'panipuri', 'medium', 'food'),
  ('biryani', 'biryani', 'medium', 'food'),
  ('dosa', 'dosa', 'medium', 'food'),
  ('chai tapri', 'chaitapri', 'medium', 'campus'),
  ('all nighter', 'allnighter', 'medium', 'campus'),
  ('viva', 'viva', 'medium', 'campus'),
  ('graduation', 'graduation', 'medium', 'campus'),
  -- Hard
  ('procrastination', 'procrastination', 'hard', 'campus'),
  ('wifi signal', 'wifisignal', 'hard', 'tech'),
  ('constellation', 'constellation', 'hard', 'space'),
  ('eclipse', 'eclipse', 'hard', 'space'),
  ('mirage', 'mirage', 'hard', 'nature'),
  ('deja vu', 'dejavu', 'hard', 'abstract'),
  ('black hole', 'blackhole', 'hard', 'space'),
  ('time travel', 'timetravel', 'hard', 'space'),
  ('camouflage', 'camouflage', 'hard', 'nature'),
  ('gravity', 'gravity', 'hard', 'science'),
  ('magnetism', 'magnetism', 'hard', 'science'),
  ('photosynthesis', 'photosynthesis', 'hard', 'science'),
  ('brainstorm', 'brainstorm', 'hard', 'actions'),
  ('deadline', 'deadline', 'hard', 'campus'),
  ('attendance', 'attendance', 'hard', 'campus'),
  ('internship', 'internship', 'hard', 'campus'),
  ('scholarship', 'scholarship', 'hard', 'campus'),
  ('sleepwalk', 'sleepwalk', 'hard', 'actions'),
  ('juggling', 'juggling', 'hard', 'actions'),
  ('daydreaming', 'daydreaming', 'hard', 'actions'),
  ('whisper', 'whisper', 'hard', 'actions'),
  ('photobomb', 'photobomb', 'hard', 'actions'),
  ('karaoke', 'karaoke', 'hard', 'music'),
  ('avalanche', 'avalanche', 'hard', 'nature'),
  ('tornado', 'tornado', 'hard', 'nature'),
  ('compass rose', 'compassrose', 'hard', 'objects'),
  ('silhouette', 'silhouette', 'hard', 'art'),
  ('Origami', 'origami', 'hard', 'art'),
  ('kaleidoscope', 'kaleidoscope', 'hard', 'objects'),
  ('escalator', 'escalator', 'hard', 'places'),
  ('trampoline', 'trampoline', 'hard', 'objects'),
  ('pendulum', 'pendulum', 'hard', 'science'),
  ('metronome', 'metronome', 'hard', 'music'),
  ('paparazzi', 'paparazzi', 'hard', 'actions'),
  ('bungee jump', 'bungeejump', 'hard', 'actions'),
  ('scuba diving', 'scubadiving', 'hard', 'actions'),
  ('midnight snack', 'midnightsnack', 'hard', 'food'),
  ('power bank', 'powerbank', 'hard', 'tech'),
  ('QR code', 'qrcode', 'hard', 'tech'),
  ('algorithm', 'algorithm', 'hard', 'tech')
on conflict (word) do nothing;

-- ---------------------------------------------------------------------
-- 4. Internal Helpers
-- ---------------------------------------------------------------------

create or replace function public.sk_normalize_guess(p_text text)
returns text
language sql
immutable
as $$
  select regexp_replace(lower(btrim(coalesce(p_text, ''))), '[^a-z0-9]+', '', 'g');
$$;

create or replace function public.sk_csprng_u32()
returns bigint
language sql
volatile
security definer
set search_path = ''
as $$
  with raw as (
    select pg_catalog.decode(pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), 'hex') as b
  )
  select
    (pg_catalog.get_byte(b, 0)::bigint << 24)
    + (pg_catalog.get_byte(b, 1)::bigint << 16)
    + (pg_catalog.get_byte(b, 2)::bigint << 8)
    + pg_catalog.get_byte(b, 3)::bigint
  from raw;
$$;

revoke all on function public.sk_csprng_u32() from public, anon, authenticated;

create or replace function public.sk_generate_room_code()
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_chars  constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_r      bigint;
  v_code   text := '';
  v_idx    integer;
  v_try    integer := 0;
begin
  loop
    v_try := v_try + 1;
    v_code := '';
    for i in 1..7 loop
      v_r := public.sk_csprng_u32();
      v_idx := (v_r % 32)::integer + 1;
      v_code := v_code || substr(v_chars, v_idx, 1);
    end loop;
    exit when not exists (select 1 from public.sk_rooms where code = v_code) or v_try > 16;
  end loop;
  return v_code;
end;
$$;

revoke all on function public.sk_generate_room_code() from public, anon, authenticated;

create or replace function public.sk_rate_limit_check_and_hit(
  p_user_id   uuid,
  p_action    text,
  p_max_hits  integer,
  p_window_s  integer,
  p_lock_s    integer
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.sk_rate_limits%rowtype;
  v_now timestamptz := now();
begin
  select * into v_row
    from public.sk_rate_limits
   where user_id = p_user_id and action_key = p_action
   for update;

  if not found then
    insert into public.sk_rate_limits (user_id, action_key, window_started_at, attempt_count)
    values (p_user_id, p_action, v_now, 1);
    return true;
  end if;

  if v_row.locked_until is not null and v_row.locked_until > v_now then
    return false;
  end if;

  if v_row.window_started_at + make_interval(secs => p_window_s) <= v_now then
    update public.sk_rate_limits
       set window_started_at = v_now, attempt_count = 1, locked_until = null
     where user_id = p_user_id and action_key = p_action;
    return true;
  end if;

  if v_row.attempt_count >= p_max_hits then
    update public.sk_rate_limits
       set attempt_count = v_row.attempt_count + 1,
           locked_until = v_now + make_interval(secs => p_lock_s)
     where user_id = p_user_id and action_key = p_action;
    return false;
  end if;

  update public.sk_rate_limits
     set attempt_count = v_row.attempt_count + 1
   where user_id = p_user_id and action_key = p_action;
  return true;
end;
$$;

revoke all on function public.sk_rate_limit_check_and_hit(uuid, text, integer, integer, integer) from public, anon, authenticated;

create or replace function public.sk_edit_distance_le1(a text, b text)
returns boolean
language plpgsql
immutable
as $$
declare
  la integer := char_length(a);
  lb integer := char_length(b);
  ia integer := 1;
  ib integer := 1;
  diffs integer := 0;
begin
  if a = b then return true; end if;
  if abs(la - lb) > 1 then return false; end if;
  if la < 3 or lb < 3 then return false; end if;

  while ia <= la and ib <= lb loop
    if substr(a, ia, 1) = substr(b, ib, 1) then
      ia := ia + 1;
      ib := ib + 1;
    else
      diffs := diffs + 1;
      if diffs > 1 then return false; end if;
      if la > lb then
        ia := ia + 1;
      elsif lb > la then
        ib := ib + 1;
      else
        ia := ia + 1;
        ib := ib + 1;
      end if;
    end if;
  end loop;
  if ia <= la or ib <= lb then
    diffs := diffs + 1;
  end if;
  return diffs <= 1;
end;
$$;

create or replace function public.sk_build_masked_hint(
  p_word text,
  p_revealed integer[] default '{}'
)
returns text
language plpgsql
immutable
as $$
declare
  v_len integer := char_length(p_word);
  v_out text := '';
  v_ch  text;
begin
  for i in 1..v_len loop
    v_ch := substr(p_word, i, 1);
    if i > 1 then
      v_out := v_out || ' ';
    end if;
    if v_ch = ' ' then
      v_out := v_out || '/';
    elsif i = any(coalesce(p_revealed, '{}'::integer[])) then
      v_out := v_out || upper(v_ch);
    else
      v_out := v_out || '_';
    end if;
  end loop;
  return v_out;
end;
$$;

create or replace function public.sk_level_from_xp(p_xp integer)
returns integer
language plpgsql
immutable
as $$
declare
  v_rem integer := greatest(0, coalesce(p_xp, 0));
  v_lvl integer := 1;
  v_th  integer := 200;
begin
  while v_rem >= v_th loop
    v_rem := v_rem - v_th;
    v_lvl := v_lvl + 1;
    v_th := 200 * v_lvl;
  end loop;
  return v_lvl;
end;
$$;

-- Internal: start a specific turn with secret word isolated in sk_room_secrets
create or replace function public.sk_begin_turn_internal(
  p_room_id    uuid,
  p_turn_index integer,
  p_artist_id  uuid,
  p_round_no   integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room      public.sk_rooms%rowtype;
  v_word_row  public.sk_word_bank%rowtype;
  v_used      jsonb;
  v_hint      text;
  v_now       timestamptz := now();
begin
  select * into v_room from public.sk_rooms where id = p_room_id for update;
  if not found then return; end if;

  -- Pick CSPRNG-ordered unused word matching configured difficulty
  select * into v_word_row
    from public.sk_word_bank w
   where w.is_active = true
     and (v_room.difficulty = 'mixed' or w.difficulty = v_room.difficulty)
     and not (coalesce(v_room.used_words, '[]'::jsonb) ? lower(w.word))
   order by pg_catalog.gen_random_uuid()
   limit 1;

  -- Recycle bank cleanly if exhausted inside long matches
  if not found then
    select * into v_word_row
      from public.sk_word_bank w
     where w.is_active = true
       and (v_room.difficulty = 'mixed' or w.difficulty = v_room.difficulty)
     order by pg_catalog.gen_random_uuid()
     limit 1;
    v_used := jsonb_build_array(lower(v_word_row.word));
  else
    v_used := coalesce(v_room.used_words, '[]'::jsonb) || jsonb_build_array(lower(v_word_row.word));
  end if;

  v_hint := public.sk_build_masked_hint(v_word_row.word, '{}'::integer[]);

  insert into public.sk_room_secrets (room_id, round_no, turn_index, secret_word, normalized_word, revealed_positions, updated_at)
  values (p_room_id, p_round_no, p_turn_index, lower(v_word_row.word), v_word_row.normalized_word, '{}', v_now)
  on conflict (room_id) do update set
    round_no = excluded.round_no,
    turn_index = excluded.turn_index,
    secret_word = excluded.secret_word,
    normalized_word = excluded.normalized_word,
    revealed_positions = '{}',
    updated_at = v_now;

  update public.sk_room_players
     set has_guessed = false,
         guessed_at = null,
         guess_rank = null,
         round_score = 0
   where room_id = p_room_id;

  update public.sk_rooms
     set status = 'drawing',
         current_round = p_round_no,
         current_turn_index = p_turn_index,
         current_artist_id = p_artist_id,
         used_words = v_used,
         word_category = v_word_row.category,
         word_length = char_length(regexp_replace(v_word_row.word, '\s+', '', 'g')),
         masked_hint = v_hint,
         revealed_word = null,
         turn_started_at = v_now,
         turn_ends_at = v_now + make_interval(secs => v_room.draw_time_sec),
         reveal_ends_at = null,
         event_seq = event_seq + 1,
         last_activity_at = v_now,
         expires_at = greatest(expires_at, v_now + interval '4 hours')
   where id = p_room_id;

  insert into public.sk_guesses (room_id, round_no, turn_index, user_id, author_name, kind, message)
  select
    p_room_id,
    p_round_no,
    p_turn_index,
    p_artist_id,
    'Round ' || p_round_no,
    'system',
    coalesce(rp.display_name, 'Artist') || ' is drawing now!'
  from public.sk_room_players rp
  where rp.room_id = p_room_id and rp.user_id = p_artist_id
  limit 1;
end;
$$;

revoke all on function public.sk_begin_turn_internal(uuid, integer, uuid, integer) from public, anon, authenticated;

-- Internal: finalize match idempotently & credit shared CAMPUS game_statistics + lb_award
create or replace function public.sk_finalize_match_internal(p_room_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room        public.sk_rooms%rowtype;
  v_now         timestamptz := now();
  v_top_score   integer := 0;
  v_rank        integer := 0;
  v_rec         record;
  v_xp          integer;
  v_won         boolean;
  v_next_xp     integer;
  v_next_lvl    integer;
  v_played_cnt  integer;
  v_wins_cnt    integer;
  v_any_scored  boolean := false;
begin
  select * into v_room from public.sk_rooms where id = p_room_id for update;
  if not found then return; end if;

  delete from public.sk_room_secrets where room_id = p_room_id;

  if not v_room.xp_awarded then
    select coalesce(max(score), 0) into v_top_score
      from public.sk_room_players
     where room_id = p_room_id;

    -- Require at least one scored word so instant-abort/zero-effort lobbies cannot farm XP
    v_any_scored := (v_top_score > 0);

    for v_rec in
      select *
        from public.sk_room_players
       where room_id = p_room_id
       order by score desc, joined_at asc
    loop
      v_rank := v_rank + 1;
      v_won := (v_top_score > 0 and v_rec.score = v_top_score and v_rank = 1);

      if v_any_scored then
        v_xp := least(
          150,
          30
          + case
              when v_top_score <= 0 then 0
              when v_rank = 1 then 45
              when v_rank = 2 then 25
              when v_rank = 3 then 15
              else 0
            end
          + greatest(0, least(75, floor(v_rec.score / 25.0)::integer))
        );
      else
        v_xp := 0;
      end if;

      update public.sk_room_players
         set xp_earned = v_xp
       where id = v_rec.id;

      if v_xp > 0 then
        insert into public.game_statistics (user_id)
        values (v_rec.user_id)
        on conflict (user_id) do nothing;

        update public.game_statistics
           set games_played = games_played + 1,
               games_won    = games_won + (case when v_won then 1 else 0 end),
               xp           = xp + v_xp,
               season_xp    = season_xp + v_xp,
               updated_at   = v_now
         where user_id = v_rec.user_id
         returning xp, games_played, games_won
         into v_next_xp, v_played_cnt, v_wins_cnt;

        v_next_lvl := public.sk_level_from_xp(v_next_xp);
        update public.game_statistics
           set level = v_next_lvl
         where user_id = v_rec.user_id and level <> v_next_lvl;

        insert into public.game_user_achievements (user_id, achievement_key)
        values (v_rec.user_id, 'first_deploy') on conflict do nothing;

        if v_played_cnt >= 10 then
          insert into public.game_user_achievements (user_id, achievement_key)
          values (v_rec.user_id, 'campus_veteran') on conflict do nothing;
        end if;

        if v_wins_cnt >= 3 then
          insert into public.game_user_achievements (user_id, achievement_key)
          values (v_rec.user_id, 'win_streak_3') on conflict do nothing;
        end if;

        if public.account_can_write(v_rec.user_id) then
          perform public.lb_award(
            v_rec.user_id,
            'game_match_played',
            'skribbl_match',
            p_room_id,
            'main',
            'sk_played:' || v_rec.user_id || ':' || p_room_id || ':m' || v_room.match_no::text
          );
          if v_won then
            perform public.lb_award(
              v_rec.user_id,
              'game_match_won',
              'skribbl_match',
              p_room_id,
              'main',
              'sk_won:' || v_rec.user_id || ':' || p_room_id || ':m' || v_room.match_no::text
            );
          end if;
        end if;
      end if;
    end loop;
  end if;

  update public.sk_rooms
     set status = 'finished',
         reveal_ends_at = null,
         xp_awarded = true,
         event_seq = event_seq + 1,
         last_activity_at = v_now,
         expires_at = greatest(expires_at, v_now + interval '2 hours')
   where id = p_room_id;

  insert into public.sk_guesses (room_id, round_no, turn_index, user_id, author_name, kind, message)
  values (
    p_room_id,
    coalesce(v_room.current_round, 1),
    coalesce(v_room.current_turn_index, 0),
    null,
    'Match Complete',
    'system',
    'Final scores & CAMPUS XP awarded!'
  );
end;
$$;

revoke all on function public.sk_finalize_match_internal(uuid) from public, anon, authenticated;

-- Internal: reveal answer cleanly at end of drawing phase
create or replace function public.sk_enter_reveal_internal(
  p_room_id uuid,
  p_reason  text default 'time_up'
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room   public.sk_rooms%rowtype;
  v_secret public.sk_room_secrets%rowtype;
  v_now    timestamptz := now();
  v_word   text;
begin
  select * into v_room from public.sk_rooms where id = p_room_id for update;
  if not found or v_room.status <> 'drawing' then return; end if;

  select * into v_secret from public.sk_room_secrets where room_id = p_room_id;
  v_word := coalesce(v_secret.secret_word, '');

  update public.sk_rooms
     set status = 'round_reveal',
         revealed_word = nullif(v_word, ''),
         masked_hint = upper(coalesce(nullif(v_word, ''), v_room.masked_hint)),
         reveal_ends_at = v_now + interval '5 seconds',
         event_seq = event_seq + 1,
         last_activity_at = v_now
   where id = p_room_id;

  insert into public.sk_guesses (room_id, round_no, turn_index, user_id, author_name, kind, message)
  values (
    p_room_id,
    v_room.current_round,
    v_room.current_turn_index,
    null,
    'Answer Reveal',
    'system',
    case
      when p_reason = 'all_guessed' then 'Everyone guessed "' || upper(v_word) || '"!'
      when p_reason = 'artist_left' then 'Artist disconnected — the word was "' || upper(v_word) || '".'
      when p_reason = 'not_enough_players' then 'Waiting players left — the word was "' || upper(v_word) || '".'
      else 'Time is up! The word was "' || upper(v_word) || '".'
    end
  );
end;
$$;

revoke all on function public.sk_enter_reveal_internal(uuid, text) from public, anon, authenticated;

-- Internal: advance to next connected artist or finish match
create or replace function public.sk_advance_turn_internal(p_room_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room         public.sk_rooms%rowtype;
  v_next_turn    integer;
  v_order_len    integer;
  v_cand_uid     uuid;
  v_active_cnt   integer;
  v_round_no     integer;
begin
  select * into v_room from public.sk_rooms where id = p_room_id for update;
  if not found or v_room.status not in ('round_reveal', 'drawing') then return; end if;

  select count(*)::integer into v_active_cnt
    from public.sk_room_players
   where room_id = p_room_id
     and is_active = true
     and connection_state <> 'disconnected';

  if v_active_cnt < 2 then
    perform public.sk_finalize_match_internal(p_room_id);
    return;
  end if;

  v_order_len := coalesce(jsonb_array_length(v_room.artist_order), 0);
  if v_order_len = 0 then
    perform public.sk_finalize_match_internal(p_room_id);
    return;
  end if;

  v_next_turn := v_room.current_turn_index + 1;
  while v_next_turn < v_room.total_turns loop
    v_cand_uid := (v_room.artist_order ->> (v_next_turn % v_order_len))::uuid;
    if exists (
      select 1 from public.sk_room_players rp
       where rp.room_id = p_room_id
         and rp.user_id = v_cand_uid
         and rp.is_active = true
         and rp.connection_state <> 'disconnected'
    ) then
      v_round_no := (v_next_turn / v_order_len) + 1;
      perform public.sk_begin_turn_internal(p_room_id, v_next_turn, v_cand_uid, v_round_no);
      return;
    end if;
    v_next_turn := v_next_turn + 1;
  end loop;

  perform public.sk_finalize_match_internal(p_room_id);
end;
$$;

revoke all on function public.sk_advance_turn_internal(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 5. Snapshot Assembler (strictly excludes secret_word!)
-- ---------------------------------------------------------------------

create or replace function public.sk_room_snapshot_json(p_room_id uuid, p_viewer uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_room           public.sk_rooms%rowtype;
  v_players        jsonb;
  v_guesses        jsonb;
  v_host_hb        timestamptz;
  v_host_state     text;
  v_can_claim_host boolean := false;
begin
  select * into v_room from public.sk_rooms where id = p_room_id;
  if not found then
    return jsonb_build_object('error', 'Room not found.');
  end if;

  if not public.sk_is_room_member(p_room_id, p_viewer) then
    return jsonb_build_object('error', 'Join this room to view Skribbl Campus.');
  end if;

  select p.last_heartbeat_at, p.connection_state
    into v_host_hb, v_host_state
    from public.sk_room_players p
   where p.room_id = p_room_id and p.user_id = v_room.host_id and p.is_active = true;

  v_can_claim_host := (
    v_room.host_id <> p_viewer
    and (v_host_hb is null or v_host_state = 'disconnected' or v_host_hb < now() - interval '25 seconds')
  );

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', rp.id,
    'userId', rp.user_id,
    'displayName', rp.display_name,
    'username', rp.username,
    'avatarUrl', rp.avatar_url,
    'seatIndex', rp.seat_index,
    'isHost', rp.user_id = v_room.host_id,
    'isReady', rp.is_ready,
    'score', rp.score,
    'roundScore', rp.round_score,
    'hasGuessed', rp.has_guessed,
    'guessRank', rp.guess_rank,
    'xpEarned', rp.xp_earned,
    'isActive', rp.is_active,
    'connectionState', rp.connection_state,
    'lastHeartbeatAt', rp.last_heartbeat_at
  ) order by rp.seat_index asc, rp.joined_at asc), '[]'::jsonb)
  into v_players
  from public.sk_room_players rp
  where rp.room_id = p_room_id and rp.is_active = true;

  select coalesce(jsonb_agg(item order by created_at asc), '[]'::jsonb)
  into v_guesses
  from (
    select
      jsonb_build_object(
        'id', g.id,
        'roundNo', g.round_no,
        'turnIndex', g.turn_index,
        'userId', g.user_id,
        'authorName', g.author_name,
        'kind', g.kind,
        'message', g.message,
        'pointsAwarded', g.points_awarded,
        'createdAt', g.created_at
      ) as item,
      g.created_at
    from public.sk_guesses g
    where g.room_id = p_room_id
    order by g.created_at desc
    limit 60
  ) sub;

  return jsonb_build_object(
    'id', v_room.id,
    'code', v_room.code,
    'hostId', v_room.host_id,
    'visibility', v_room.visibility,
    'status', v_room.status,
    'maxPlayers', v_room.max_players,
    'roundCount', v_room.round_count,
    'drawTimeSec', v_room.draw_time_sec,
    'difficulty', v_room.difficulty,
    'currentRound', v_room.current_round,
    'currentTurnIndex', v_room.current_turn_index,
    'totalTurns', v_room.total_turns,
    'currentArtistId', v_room.current_artist_id,
    'wordCategory', v_room.word_category,
    'wordLength', v_room.word_length,
    'maskedHint', v_room.masked_hint,
    'revealedWord', case when v_room.status in ('round_reveal', 'finished') then v_room.revealed_word else null end,
    'turnStartedAt', v_room.turn_started_at,
    'turnEndsAt', v_room.turn_ends_at,
    'revealEndsAt', v_room.reveal_ends_at,
    'xpAwarded', v_room.xp_awarded,
    'canClaimHost', v_can_claim_host,
    'eventSeq', v_room.event_seq,
    'serverNow', now(),
    'players', v_players,
    'guesses', v_guesses
  );
end;
$$;

revoke all on function public.sk_room_snapshot_json(uuid, uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 6. Public Client RPCs (Auth & Member Gated)
-- ---------------------------------------------------------------------

create or replace function public.sk_create_room(
  p_visibility    text default 'private',
  p_round_count   integer default 3,
  p_draw_time_sec integer default 75,
  p_difficulty    text default 'mixed'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user    uuid := auth.uid();
  v_prof    public.profiles%rowtype;
  v_vis     text := case when p_visibility in ('public', 'friends', 'private') then p_visibility else 'private' end;
  v_rounds  integer := greatest(1, least(8, coalesce(p_round_count, 3)));
  v_time    integer := case when p_draw_time_sec in (45, 60, 75, 90, 120) then p_draw_time_sec else 75 end;
  v_diff    text := case when p_difficulty in ('easy', 'medium', 'hard', 'mixed') then p_difficulty else 'mixed' end;
  v_code    text;
  v_room_id uuid;
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in to host Skribbl Campus.');
  end if;
  if not public.account_can_write(v_user) then
    return jsonb_build_object('error', 'Your account cannot create game rooms right now.');
  end if;
  if not public.sk_rate_limit_check_and_hit(v_user, 'create_room', 8, 60, 30) then
    return jsonb_build_object('error', 'Too many rooms created quickly — wait a few seconds.');
  end if;

  select * into v_prof from public.profiles where id = v_user;
  if not found then
    return jsonb_build_object('error', 'Profile not ready yet.');
  end if;

  -- Clean up any earlier active room seat left by this player
  update public.sk_room_players
     set is_active = false, connection_state = 'disconnected'
   where user_id = v_user and is_active = true;

  v_code := public.sk_generate_room_code();

  insert into public.sk_rooms (code, host_id, visibility, round_count, draw_time_sec, difficulty)
  values (v_code, v_user, v_vis, v_rounds, v_time, v_diff)
  returning id into v_room_id;

  insert into public.sk_room_players (
    room_id, user_id, display_name, username, avatar_url, seat_index, is_ready
  ) values (
    v_room_id,
    v_user,
    coalesce(nullif(btrim(v_prof.display_name), ''), v_prof.username, 'Player'),
    v_prof.username,
    v_prof.avatar_url,
    1,
    true
  );

  return public.sk_room_snapshot_json(v_room_id, v_user);
end;
$$;

revoke all on function public.sk_create_room(text, integer, integer, text) from public, anon;
grant execute on function public.sk_create_room(text, integer, integer, text) to authenticated;

create or replace function public.sk_join_room(
  p_code    text default null,
  p_room_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user          uuid := auth.uid();
  v_prof          public.profiles%rowtype;
  v_room          public.sk_rooms%rowtype;
  v_clean         text := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  v_joined_by_code boolean := false;
  v_active        integer;
  v_max_seat      integer;
  v_existing      public.sk_room_players%rowtype;
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in to join Skribbl Campus.');
  end if;
  if not public.account_can_write(v_user) then
    return jsonb_build_object('error', 'Your account cannot join rooms right now.');
  end if;
  if not public.sk_rate_limit_check_and_hit(v_user, 'join_room', 20, 60, 15) then
    return jsonb_build_object('error', 'Too many join attempts — wait a moment.');
  end if;

  if p_room_id is not null then
    select * into v_room from public.sk_rooms where id = p_room_id for update;
    if found and char_length(v_clean) >= 6 and v_room.code = v_clean then
      v_joined_by_code := true;
    end if;
  elsif char_length(v_clean) >= 6 then
    select * into v_room from public.sk_rooms where code = v_clean for update;
    v_joined_by_code := true;
  else
    return jsonb_build_object('error', 'Enter a valid 7-character Skribbl room code.');
  end if;

  if not found or v_room.status = 'expired' or v_room.expires_at <= now() then
    return jsonb_build_object('error', 'Skribbl room not found or expired.');
  end if;

  -- Block isolation against any active participant
  if exists (
    select 1
      from public.sk_room_players rp
      join public.user_blocks b
        on (b.blocker_id = v_user and b.blocked_id = rp.user_id)
        or (b.blocker_id = rp.user_id and b.blocked_id = v_user)
     where rp.room_id = v_room.id and rp.is_active = true
  ) then
    return jsonb_build_object('error', 'Cannot join this room due to privacy blocks.');
  end if;

  select * into v_existing
    from public.sk_room_players
   where room_id = v_room.id and user_id = v_user;

  if v_existing.id is not null and v_existing.is_kicked then
    return jsonb_build_object('error', 'You were removed from this room by the host.');
  end if;

  -- Strictly enforce visibility unless authenticated caller knew the secret room code
  if not v_joined_by_code and (v_existing.id is null or not v_existing.is_active) then
    if v_room.visibility = 'private' then
      if not exists (
        select 1 from public.sk_room_invites i
         where i.room_id = v_room.id and i.invitee_id = v_user and i.status = 'pending' and i.expires_at > now()
      ) then
        return jsonb_build_object('error', 'Private rooms require an invite or room code.');
      end if;
    elsif v_room.visibility = 'friends' then
      if not (
        exists (select 1 from public.follows f1 where f1.follower_id = v_user and f1.followed_id = v_room.host_id)
        and exists (select 1 from public.follows f2 where f2.follower_id = v_room.host_id and f2.followed_id = v_user)
      ) then
        return jsonb_build_object('error', 'Friends-only room requires mutual friendship with host.');
      end if;
    end if;
  end if;

  select * into v_prof from public.profiles where id = v_user;

  if v_existing.id is not null and v_existing.is_active then
    update public.sk_room_players
       set connection_state = 'online', last_heartbeat_at = now()
     where id = v_existing.id;
    return public.sk_room_snapshot_json(v_room.id, v_user);
  end if;

  if v_room.status = 'finished' then
    return jsonb_build_object('error', 'This match has already finished.');
  end if;

  select count(*)::integer, coalesce(max(seat_index), 0)
    into v_active, v_max_seat
    from public.sk_room_players
   where room_id = v_room.id and is_active = true;

  if v_active >= v_room.max_players then
    return jsonb_build_object('error', 'This room is full.');
  end if;

  -- Leave previous active room cleanly
  update public.sk_room_players
     set is_active = false, connection_state = 'disconnected'
   where user_id = v_user and is_active = true and room_id <> v_room.id;

  if v_existing.id is not null then
    update public.sk_room_players
       set is_active = true,
           display_name = coalesce(nullif(btrim(v_prof.display_name), ''), v_prof.username, 'Player'),
           username = v_prof.username,
           avatar_url = v_prof.avatar_url,
           is_ready = (v_room.status <> 'lobby'),
           connection_state = 'online',
           last_heartbeat_at = now()
     where id = v_existing.id;
  else
    insert into public.sk_room_players (
      room_id, user_id, display_name, username, avatar_url, seat_index, is_ready
    ) values (
      v_room.id,
      v_user,
      coalesce(nullif(btrim(v_prof.display_name), ''), v_prof.username, 'Player'),
      v_prof.username,
      v_prof.avatar_url,
      v_max_seat + 1,
      (v_room.status <> 'lobby')
    );
  end if;

  update public.sk_room_invites
     set status = 'accepted'
   where room_id = v_room.id and invitee_id = v_user and status = 'pending';

  update public.sk_rooms
     set event_seq = event_seq + 1,
         last_activity_at = now(),
         expires_at = greatest(expires_at, now() + interval '4 hours')
   where id = v_room.id;

  return public.sk_room_snapshot_json(v_room.id, v_user);
end;
$$;

revoke all on function public.sk_join_room(text, uuid) from public, anon;
grant execute on function public.sk_join_room(text, uuid) to authenticated;

create or replace function public.sk_find_public_room()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user    uuid := auth.uid();
  v_room_id uuid;
  v_joined  jsonb;
  v_attempt integer := 0;
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in to matchmake.');
  end if;
  if not public.account_can_write(v_user) then
    return jsonb_build_object('error', 'Your account cannot matchmake right now.');
  end if;
  if not public.sk_rate_limit_check_and_hit(v_user, 'find_public', 12, 60, 15) then
    return jsonb_build_object('error', 'Matchmaking too fast — wait a moment.');
  end if;

  while v_attempt < 3 loop
    v_attempt := v_attempt + 1;
    v_room_id := null;

    select r.id into v_room_id
      from public.sk_rooms r
     where r.visibility = 'public'
       and r.status in ('lobby', 'drawing')
       and r.expires_at > now()
       and r.last_activity_at > now() - interval '15 minutes'
       and not exists (
         select 1
           from public.sk_room_players rp
          where rp.room_id = r.id and rp.user_id = v_user and rp.is_kicked = true
       )
       and not exists (
         select 1
           from public.sk_room_players rp
           join public.user_blocks b
             on (b.blocker_id = v_user and b.blocked_id = rp.user_id)
             or (b.blocker_id = rp.user_id and b.blocked_id = v_user)
          where rp.room_id = r.id and rp.is_active = true
       )
       and (
         select count(*) from public.sk_room_players rp
          where rp.room_id = r.id and rp.is_active = true
       ) < r.max_players
     order by
       case when r.status = 'lobby' then 0 else 1 end asc,
       (select count(*) from public.sk_room_players rp where rp.room_id = r.id and rp.is_active = true) desc,
       r.created_at asc
     limit 1
     for update of r skip locked;

    exit when v_room_id is null;
    v_joined := public.sk_join_room(null, v_room_id);
    if coalesce(v_joined ->> 'error', '') = '' then
      return v_joined;
    end if;
  end loop;

  return public.sk_create_room('public', 3, 75, 'mixed');
end;
$$;

revoke all on function public.sk_find_public_room() from public, anon;
grant execute on function public.sk_find_public_room() to authenticated;

create or replace function public.sk_get_room_snapshot(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in.');
  end if;
  return public.sk_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.sk_get_room_snapshot(uuid) from public, anon;
grant execute on function public.sk_get_room_snapshot(uuid) to authenticated;

create or replace function public.sk_list_public_lobbies()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in.');
  end if;

  return (
    select jsonb_build_object(
      'ok', true,
      'lobbies', coalesce(jsonb_agg(jsonb_build_object(
        'roomId', r.id,
        'hostUserId', r.host_id,
        'hostDisplayName', coalesce(nullif(btrim(hp.display_name), ''), hp.username, 'Player'),
        'hostAvatarUrl', hp.avatar_url,
        'status', r.status,
        'roundCount', r.round_count,
        'drawTimeSec', r.draw_time_sec,
        'difficulty', r.difficulty,
        'playerCount', (
          select count(*)::integer from public.sk_room_players rp
           where rp.room_id = r.id and rp.is_active = true
        ),
        'maxPlayers', r.max_players
      ) order by r.last_activity_at desc), '[]'::jsonb)
    )
    from public.sk_rooms r
    join public.profiles hp on hp.id = r.host_id
    where r.visibility = 'public'
      and r.status in ('lobby', 'drawing', 'round_reveal')
      and r.expires_at > now()
      and r.last_activity_at > now() - interval '20 minutes'
      and not exists (
        select 1
          from public.sk_room_players rp
         where rp.room_id = r.id and rp.user_id = v_user and rp.is_kicked = true
      )
      and not exists (
        select 1
          from public.sk_room_players rp
          join public.user_blocks b
            on (b.blocker_id = v_user and b.blocked_id = rp.user_id)
            or (b.blocker_id = rp.user_id and b.blocked_id = v_user)
         where rp.room_id = r.id and rp.is_active = true
      )
      and (
        select count(*) from public.sk_room_players rp
         where rp.room_id = r.id and rp.is_active = true
      ) between 1 and (r.max_players - 1)
    limit 16
  );
end;
$$;

revoke all on function public.sk_list_public_lobbies() from public, anon;
grant execute on function public.sk_list_public_lobbies() to authenticated;

create or replace function public.sk_list_friend_lobbies()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in.');
  end if;

  return (
    select jsonb_build_object(
      'ok', true,
      'lobbies', coalesce(jsonb_agg(jsonb_build_object(
        'roomId', r.id,
        'hostUserId', r.host_id,
        'hostDisplayName', coalesce(nullif(btrim(hp.display_name), ''), hp.username, 'Player'),
        'hostAvatarUrl', hp.avatar_url,
        'status', r.status,
        'roundCount', r.round_count,
        'drawTimeSec', r.draw_time_sec,
        'difficulty', r.difficulty,
        'playerCount', (
          select count(*)::integer from public.sk_room_players rp
           where rp.room_id = r.id and rp.is_active = true
        ),
        'maxPlayers', r.max_players
      ) order by r.last_activity_at desc), '[]'::jsonb)
    )
    from public.sk_rooms r
    join public.profiles hp on hp.id = r.host_id
    join public.follows f1 on f1.follower_id = v_user and f1.followed_id = r.host_id
    join public.follows f2 on f2.follower_id = r.host_id and f2.followed_id = v_user
    where r.visibility in ('friends', 'public')
      and r.status in ('lobby', 'drawing', 'round_reveal')
      and r.expires_at > now()
      and not exists (
        select 1
          from public.sk_room_players rp
         where rp.room_id = r.id and rp.user_id = v_user and rp.is_kicked = true
      )
      and not exists (
        select 1
          from public.sk_room_players rp
          join public.user_blocks b
            on (b.blocker_id = v_user and b.blocked_id = rp.user_id)
            or (b.blocker_id = rp.user_id and b.blocked_id = v_user)
         where rp.room_id = r.id and rp.is_active = true
      )
      and (
        select count(*) from public.sk_room_players rp
         where rp.room_id = r.id and rp.is_active = true
      ) < r.max_players
    limit 20
  );
end;
$$;

revoke all on function public.sk_list_friend_lobbies() from public, anon;
grant execute on function public.sk_list_friend_lobbies() to authenticated;

create or replace function public.sk_list_invitable_friends(p_room_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
begin
  if v_user is null or not public.sk_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'Not authorized.');
  end if;

  return (
    select jsonb_build_object(
      'ok', true,
      'friends', coalesce(jsonb_agg(jsonb_build_object(
        'userId', p.id,
        'displayName', coalesce(nullif(btrim(p.display_name), ''), p.username, 'Player'),
        'username', p.username,
        'avatarUrl', p.avatar_url,
        'alreadyInvited', exists (
          select 1 from public.sk_room_invites i
           where i.room_id = p_room_id and i.invitee_id = p.id and i.status = 'pending' and i.expires_at > now()
        ),
        'inRoom', exists (
          select 1 from public.sk_room_players rp
           where rp.room_id = p_room_id and rp.user_id = p.id and rp.is_active = true
        )
      ) order by coalesce(nullif(btrim(p.display_name), ''), p.username, '') asc), '[]'::jsonb)
    )
    from public.follows f1
    join public.follows f2 on f2.follower_id = f1.followed_id and f2.followed_id = v_user
    join public.profiles p on p.id = f1.followed_id
    where f1.follower_id = v_user
      and not exists (
        select 1 from public.user_blocks b
         where (b.blocker_id = v_user and b.blocked_id = p.id)
            or (b.blocker_id = p.id and b.blocked_id = v_user)
      )
  );
end;
$$;

revoke all on function public.sk_list_invitable_friends(uuid) from public, anon;
grant execute on function public.sk_list_invitable_friends(uuid) to authenticated;

create or replace function public.sk_invite_friends(p_room_id uuid, p_friend_ids uuid[])
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user    uuid := auth.uid();
  v_is_host boolean := false;
  v_fid     uuid;
  v_sent    integer := 0;
begin
  if v_user is null or not public.sk_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'Join the room before sending invites.');
  end if;
  if not public.sk_rate_limit_check_and_hit(v_user, 'invite_friends', 15, 60, 20) then
    return jsonb_build_object('error', 'Sending invites too fast — wait a moment.');
  end if;

  select (host_id = v_user) into v_is_host from public.sk_rooms where id = p_room_id;

  foreach v_fid in array coalesce(p_friend_ids, '{}'::uuid[]) loop
    continue when v_fid is null or v_fid = v_user;
    if exists (
      select 1 from public.user_blocks b
       where (b.blocker_id = v_user and b.blocked_id = v_fid)
          or (b.blocker_id = v_fid and b.blocked_id = v_user)
    ) then
      continue;
    end if;
    if not v_is_host and exists (
      select 1 from public.sk_room_players rp
       where rp.room_id = p_room_id and rp.user_id = v_fid and rp.is_kicked = true
    ) then
      continue;
    end if;
    if v_is_host then
      update public.sk_room_players set is_kicked = false
       where room_id = p_room_id and user_id = v_fid and is_kicked = true;
    end if;
    insert into public.sk_room_invites (room_id, inviter_id, invitee_id, status, expires_at)
    values (p_room_id, v_user, v_fid, 'pending', now() + interval '4 hours')
    on conflict (room_id, invitee_id) do update set
      inviter_id = excluded.inviter_id,
      status = 'pending',
      expires_at = excluded.expires_at;
    v_sent := v_sent + 1;
    exit when v_sent >= 12;
  end loop;

  return jsonb_build_object('ok', true, 'sent', v_sent);
end;
$$;

revoke all on function public.sk_invite_friends(uuid, uuid[]) from public, anon;
grant execute on function public.sk_invite_friends(uuid, uuid[]) to authenticated;

create or replace function public.sk_list_my_invites()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in.');
  end if;
  return (
    select jsonb_build_object(
      'ok', true,
      'invites', coalesce(jsonb_agg(jsonb_build_object(
        'inviteId', i.id,
        'roomId', r.id,
        'inviterName', coalesce(nullif(btrim(ip.display_name), ''), ip.username, 'Player'),
        'inviterAvatarUrl', ip.avatar_url,
        'difficulty', r.difficulty,
        'roundCount', r.round_count,
        'playerCount', (select count(*)::integer from public.sk_room_players rp where rp.room_id = r.id and rp.is_active = true),
        'maxPlayers', r.max_players
      ) order by i.created_at desc), '[]'::jsonb)
    )
    from public.sk_room_invites i
    join public.sk_rooms r on r.id = i.room_id
    join public.profiles ip on ip.id = i.inviter_id
    where i.invitee_id = v_user
      and i.status = 'pending'
      and i.expires_at > now()
      and r.status in ('lobby', 'drawing', 'round_reveal')
      and r.expires_at > now()
  );
end;
$$;

revoke all on function public.sk_list_my_invites() from public, anon;
grant execute on function public.sk_list_my_invites() to authenticated;

create or replace function public.sk_respond_invite(p_invite_id uuid, p_accept boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_inv  public.sk_room_invites%rowtype;
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in.');
  end if;
  select * into v_inv from public.sk_room_invites where id = p_invite_id and invitee_id = v_user for update;
  if not found or v_inv.status <> 'pending' then
    return jsonb_build_object('error', 'Invite unavailable or expired.');
  end if;
  if not p_accept then
    update public.sk_room_invites set status = 'declined' where id = p_invite_id;
    return jsonb_build_object('ok', true);
  end if;
  return public.sk_join_room(null, v_inv.room_id);
end;
$$;

revoke all on function public.sk_respond_invite(uuid, boolean) from public, anon;
grant execute on function public.sk_respond_invite(uuid, boolean) to authenticated;

create or replace function public.sk_set_ready(p_room_id uuid, p_ready boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
begin
  if v_user is null or not public.sk_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'Join room first.');
  end if;
  update public.sk_room_players
     set is_ready = coalesce(p_ready, true),
         connection_state = 'online',
         last_heartbeat_at = now()
   where room_id = p_room_id and user_id = v_user and is_active = true;

  update public.sk_rooms
     set event_seq = event_seq + 1, last_activity_at = now()
   where id = p_room_id;

  return public.sk_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.sk_set_ready(uuid, boolean) from public, anon;
grant execute on function public.sk_set_ready(uuid, boolean) to authenticated;

create or replace function public.sk_update_settings(
  p_room_id       uuid,
  p_round_count   integer,
  p_draw_time_sec integer,
  p_difficulty    text,
  p_visibility    text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_room public.sk_rooms%rowtype;
begin
  select * into v_room from public.sk_rooms where id = p_room_id for update;
  if not found or v_room.host_id <> v_user then
    return jsonb_build_object('error', 'Only the host can adjust room settings.');
  end if;
  if v_room.status <> 'lobby' then
    return jsonb_build_object('error', 'Settings can only be edited in the lobby.');
  end if;

  update public.sk_rooms
     set round_count = greatest(1, least(8, coalesce(p_round_count, round_count))),
         draw_time_sec = case when p_draw_time_sec in (45, 60, 75, 90, 120) then p_draw_time_sec else draw_time_sec end,
         difficulty = case when p_difficulty in ('easy', 'medium', 'hard', 'mixed') then p_difficulty else difficulty end,
         visibility = case when p_visibility in ('public', 'friends', 'private') then p_visibility else visibility end,
         event_seq = event_seq + 1,
         last_activity_at = now()
   where id = p_room_id;

  return public.sk_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.sk_update_settings(uuid, integer, integer, text, text) from public, anon;
grant execute on function public.sk_update_settings(uuid, integer, integer, text, text) to authenticated;

create or replace function public.sk_start_match(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user       uuid := auth.uid();
  v_room       public.sk_rooms%rowtype;
  v_active_cnt integer;
  v_not_ready  integer;
  v_order      jsonb;
  v_first_uid  uuid;
begin
  select * into v_room from public.sk_rooms where id = p_room_id for update;
  if not found or v_room.host_id <> v_user then
    return jsonb_build_object('error', 'Only the room host can start the match.');
  end if;
  if v_room.status <> 'lobby' then
    return jsonb_build_object('error', 'Match already started.');
  end if;

  select count(*)::integer into v_active_cnt
    from public.sk_room_players
   where room_id = p_room_id and is_active = true;

  if v_active_cnt < 2 then
    return jsonb_build_object('error', 'Need at least 2 players to start Skribbl Campus.');
  end if;

  select count(*)::integer into v_not_ready
    from public.sk_room_players
   where room_id = p_room_id
     and is_active = true
     and user_id <> v_room.host_id
     and is_ready = false;

  if v_not_ready > 0 then
    return jsonb_build_object('error', 'Waiting for all players to tap Ready.');
  end if;

  -- Server builds CSPRNG-shuffled artist rotation
  select jsonb_agg(sub.user_id) into v_order
    from (
      select user_id
        from public.sk_room_players
       where room_id = p_room_id and is_active = true
       order by pg_catalog.gen_random_uuid()
    ) sub;

  v_first_uid := (v_order ->> 0)::uuid;

  update public.sk_room_players
     set score = 0, round_score = 0, has_guessed = false, guessed_at = null, guess_rank = null, xp_earned = 0
   where room_id = p_room_id;

  delete from public.sk_guesses where room_id = p_room_id;

  update public.sk_rooms
     set artist_order = v_order,
         total_turns = jsonb_array_length(v_order) * v_room.round_count,
         used_words = '[]'::jsonb,
         xp_awarded = false
   where id = p_room_id;

  perform public.sk_begin_turn_internal(p_room_id, 0, v_first_uid, 1);

  return public.sk_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.sk_start_match(uuid) from public, anon;
grant execute on function public.sk_start_match(uuid) to authenticated;

-- STRICTLY ARTIST-ONLY SECRET WORD RPC
create or replace function public.sk_get_my_secret_word(p_room_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user   uuid := auth.uid();
  v_room   public.sk_rooms%rowtype;
  v_secret public.sk_room_secrets%rowtype;
begin
  if v_user is null or not public.sk_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('secretWord', null);
  end if;

  select * into v_room from public.sk_rooms where id = p_room_id;
  if not found or v_room.status <> 'drawing' or v_room.current_artist_id <> v_user then
    return jsonb_build_object('secretWord', null);
  end if;

  select * into v_secret from public.sk_room_secrets where room_id = p_room_id;
  if not found then
    return jsonb_build_object('secretWord', null);
  end if;

  return jsonb_build_object(
    'secretWord', v_secret.secret_word,
    'roundNo', v_secret.round_no,
    'turnIndex', v_secret.turn_index
  );
end;
$$;

revoke all on function public.sk_get_my_secret_word(uuid) from public, anon;
grant execute on function public.sk_get_my_secret_word(uuid) to authenticated;

-- SERVER-AUTHORITATIVE GUESS SUBMISSION & SCORING
create or replace function public.sk_submit_guess(p_room_id uuid, p_guess text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user          uuid := auth.uid();
  v_room          public.sk_rooms%rowtype;
  v_player        public.sk_room_players%rowtype;
  v_secret        public.sk_room_secrets%rowtype;
  v_clean_msg     text := left(regexp_replace(btrim(coalesce(p_guess, '')), '[\x00-\x1F\x7F]+', '', 'g'), 80);
  v_norm_guess    text;
  v_guessed_cnt   integer;
  v_rank          integer;
  v_remaining_s   double precision;
  v_ratio         double precision;
  v_points        integer;
  v_artist_bonus  integer;
  v_open_guessers integer;
  v_now           timestamptz := now();
begin
  if v_user is null or not public.sk_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'You are not active in this room.');
  end if;
  if char_length(v_clean_msg) = 0 then
    return jsonb_build_object('error', 'Type a guess first.');
  end if;
  if not public.sk_rate_limit_check_and_hit(v_user, 'guess', 12, 10, 8) then
    return jsonb_build_object('error', 'Slow down a moment before guessing again.');
  end if;

  select * into v_room from public.sk_rooms where id = p_room_id for update;
  if not found or v_room.status <> 'drawing' then
    return jsonb_build_object('error', 'Round is not accepting guesses right now.');
  end if;
  if v_room.current_artist_id = v_user then
    return jsonb_build_object('error', 'You are drawing — you cannot guess your own word.');
  end if;

  select * into v_player
    from public.sk_room_players
   where room_id = p_room_id and user_id = v_user and is_active = true
   for update;

  if not found then
    return jsonb_build_object('error', 'Player record missing.');
  end if;
  if v_player.has_guessed then
    return jsonb_build_object('error', 'You already guessed this round!');
  end if;

  select * into v_secret from public.sk_room_secrets where room_id = p_room_id;
  if not found then
    return jsonb_build_object('error', 'Round state unavailable.');
  end if;

  v_norm_guess := public.sk_normalize_guess(v_clean_msg);
  if char_length(v_norm_guess) = 0 then
    return jsonb_build_object('error', 'Type letters or numbers to guess.');
  end if;

  -- Exact server match
  if v_norm_guess = v_secret.normalized_word then
    select count(*)::integer into v_guessed_cnt
      from public.sk_room_players
     where room_id = p_room_id and is_active = true and has_guessed = true;

    v_rank := v_guessed_cnt + 1;
    v_remaining_s := greatest(0.0, extract(epoch from (v_room.turn_ends_at - v_now)));
    v_ratio := least(1.0, greatest(0.0, v_remaining_s / greatest(1.0, v_room.draw_time_sec::double precision)));

    v_points := 100
      + round(220.0 * v_ratio)::integer
      + case v_rank when 1 then 60 when 2 then 30 when 3 then 15 else 0 end;

    v_artist_bonus := case when v_guessed_cnt = 0 then 45 else 25 end;

    update public.sk_room_players
       set has_guessed = true,
           guessed_at = v_now,
           guess_rank = v_rank,
           round_score = v_points,
           score = score + v_points,
           connection_state = 'online',
           last_heartbeat_at = v_now
     where id = v_player.id;

    update public.sk_room_players
       set round_score = round_score + v_artist_bonus,
           score = score + v_artist_bonus
     where room_id = p_room_id and user_id = v_room.current_artist_id;

    -- Never store secret word inside the correct-guess notification message!
    insert into public.sk_guesses (room_id, round_no, turn_index, user_id, author_name, kind, message, points_awarded)
    values (
      p_room_id,
      v_room.current_round,
      v_room.current_turn_index,
      v_user,
      v_player.display_name,
      'correct',
      v_player.display_name || ' guessed the word! (+' || v_points || ' pts)',
      v_points
    );

    -- Check if all online/reconnecting non-artist guessers have finished
    select count(*)::integer into v_open_guessers
      from public.sk_room_players
     where room_id = p_room_id
       and is_active = true
       and connection_state <> 'disconnected'
       and user_id <> v_room.current_artist_id
       and has_guessed = false;

    if v_open_guessers = 0 then
      perform public.sk_enter_reveal_internal(p_room_id, 'all_guessed');
    else
      update public.sk_rooms
         set event_seq = event_seq + 1, last_activity_at = v_now
       where id = p_room_id;
    end if;

    return jsonb_build_object(
      'ok', true,
      'outcome', 'correct',
      'pointsAwarded', v_points,
      'rank', v_rank,
      'snapshot', public.sk_room_snapshot_json(p_room_id, v_user)
    );
  end if;

  -- Close guess detection (private feedback ONLY, never leaks near-miss to rivals!)
  if char_length(v_secret.normalized_word) >= 4
     and public.sk_edit_distance_le1(v_norm_guess, v_secret.normalized_word) then
    update public.sk_room_players
       set connection_state = 'online', last_heartbeat_at = v_now
     where id = v_player.id;
    return jsonb_build_object(
      'ok', true,
      'outcome', 'close',
      'hint', 'So close! Check your spelling.'
    );
  end if;

  -- Normal public guess
  insert into public.sk_guesses (room_id, round_no, turn_index, user_id, author_name, kind, message)
  values (
    p_room_id,
    v_room.current_round,
    v_room.current_turn_index,
    v_user,
    v_player.display_name,
    'guess',
    v_clean_msg
  );

  update public.sk_room_players
     set connection_state = 'online', last_heartbeat_at = v_now
   where id = v_player.id;

  update public.sk_rooms
     set event_seq = event_seq + 1, last_activity_at = v_now
   where id = p_room_id;

  return jsonb_build_object(
    'ok', true,
    'outcome', 'miss',
    'snapshot', public.sk_room_snapshot_json(p_room_id, v_user)
  );
end;
$$;

revoke all on function public.sk_submit_guess(uuid, text) from public, anon;
grant execute on function public.sk_submit_guess(uuid, text) to authenticated;

-- Server authoritative state ticker: disconnect detection, progressive hints, turn & match advancement
create or replace function public.sk_tick_room(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user          uuid := auth.uid();
  v_room          public.sk_rooms%rowtype;
  v_secret        public.sk_room_secrets%rowtype;
  v_now           timestamptz := now();
  v_rem_sec       double precision;
  v_target_hints  integer := 0;
  v_cur_hints     integer;
  v_word_len      integer;
  v_cand_pos      integer;
  v_artist_alive  boolean;
  v_next_host     uuid;
begin
  if v_user is null or not public.sk_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'Join room first.');
  end if;

  select * into v_room from public.sk_rooms where id = p_room_id for update;
  if not found then
    return jsonb_build_object('error', 'Room not found.');
  end if;

  -- Update caller heartbeat cleanly
  update public.sk_room_players
     set last_heartbeat_at = v_now,
         connection_state = 'online'
   where room_id = p_room_id and user_id = v_user and is_active = true;

  -- Mark stale peers accurately without removing score history
  update public.sk_room_players
     set connection_state = case
       when last_heartbeat_at < v_now - interval '55 seconds' then 'disconnected'
       when last_heartbeat_at < v_now - interval '25 seconds' then 'reconnecting'
       else 'online'
     end
   where room_id = p_room_id and is_active = true and user_id <> v_user;

  -- Automatic host failover if host is disconnected > 55s
  if exists (
    select 1 from public.sk_room_players
     where room_id = p_room_id and user_id = v_room.host_id
       and (is_active = false or connection_state = 'disconnected')
  ) or not exists (
    select 1 from public.sk_room_players
     where room_id = p_room_id and user_id = v_room.host_id and is_active = true
  ) then
    select user_id into v_next_host
      from public.sk_room_players
     where room_id = p_room_id and is_active = true and connection_state <> 'disconnected'
     order by joined_at asc
     limit 1;
    if v_next_host is not null and v_next_host <> v_room.host_id then
      update public.sk_rooms
         set host_id = v_next_host, event_seq = event_seq + 1
       where id = p_room_id
       returning * into v_room;
    end if;
  end if;

  if v_room.status = 'drawing' then
    select exists (
      select 1 from public.sk_room_players
       where room_id = p_room_id
         and user_id = v_room.current_artist_id
         and is_active = true
         and connection_state <> 'disconnected'
    ) into v_artist_alive;

    if not v_artist_alive then
      perform public.sk_enter_reveal_internal(p_room_id, 'artist_left');
      return public.sk_room_snapshot_json(p_room_id, v_user);
    end if;

    -- End turn cleanly instead of waiting if every non-artist guesser disconnected
    if not exists (
      select 1 from public.sk_room_players
       where room_id = p_room_id
         and is_active = true
         and connection_state <> 'disconnected'
         and user_id <> v_room.current_artist_id
    ) then
      perform public.sk_enter_reveal_internal(p_room_id, 'not_enough_players');
      return public.sk_room_snapshot_json(p_room_id, v_user);
    end if;

    if v_room.turn_ends_at is not null and v_now >= v_room.turn_ends_at then
      perform public.sk_enter_reveal_internal(p_room_id, 'time_up');
      return public.sk_room_snapshot_json(p_room_id, v_user);
    end if;

    -- Progressive server letter hints at 50% and 25% remaining draw time
    v_rem_sec := extract(epoch from (v_room.turn_ends_at - v_now));
    if v_rem_sec <= v_room.draw_time_sec * 0.25 and v_room.word_length >= 5 then
      v_target_hints := 2;
    elsif v_rem_sec <= v_room.draw_time_sec * 0.50 and v_room.word_length >= 3 then
      v_target_hints := 1;
    end if;

    if v_target_hints > 0 then
      select * into v_secret from public.sk_room_secrets where room_id = p_room_id for update;
      v_cur_hints := coalesce(array_length(v_secret.revealed_positions, 1), 0);
      if found and v_cur_hints < v_target_hints then
        v_word_len := char_length(v_secret.secret_word);
        while coalesce(array_length(v_secret.revealed_positions, 1), 0) < v_target_hints loop
          select pos into v_cand_pos
            from generate_series(1, v_word_len) as pos
           where substr(v_secret.secret_word, pos, 1) <> ' '
             and not (pos = any(v_secret.revealed_positions))
           order by md5(p_room_id::text || ':' || v_room.current_turn_index::text || ':' || pos::text)
           limit 1;
          exit when v_cand_pos is null;
          v_secret.revealed_positions := array_append(v_secret.revealed_positions, v_cand_pos);
        end loop;

        update public.sk_room_secrets
           set revealed_positions = v_secret.revealed_positions, updated_at = v_now
         where room_id = p_room_id;

        update public.sk_rooms
           set masked_hint = public.sk_build_masked_hint(v_secret.secret_word, v_secret.revealed_positions),
               event_seq = event_seq + 1
         where id = p_room_id;
      end if;
    end if;
  elsif v_room.status = 'round_reveal' then
    if v_room.reveal_ends_at is not null and v_now >= v_room.reveal_ends_at then
      perform public.sk_advance_turn_internal(p_room_id);
    end if;
  end if;

  return public.sk_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.sk_tick_room(uuid) from public, anon;
grant execute on function public.sk_tick_room(uuid) to authenticated;

create or replace function public.sk_claim_host(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user    uuid := auth.uid();
  v_room    public.sk_rooms%rowtype;
  v_host_hb timestamptz;
begin
  if v_user is null or not public.sk_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'Not authorized.');
  end if;
  select * into v_room from public.sk_rooms where id = p_room_id for update;
  if not found or v_room.host_id = v_user then
    return public.sk_room_snapshot_json(p_room_id, v_user);
  end if;

  select last_heartbeat_at into v_host_hb
    from public.sk_room_players
   where room_id = p_room_id and user_id = v_room.host_id and is_active = true;

  if v_host_hb is null or v_host_hb < now() - interval '25 seconds' then
    update public.sk_rooms
       set host_id = v_user, event_seq = event_seq + 1, last_activity_at = now()
     where id = p_room_id;
  end if;

  return public.sk_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.sk_claim_host(uuid) from public, anon;
grant execute on function public.sk_claim_host(uuid) to authenticated;

create or replace function public.sk_rematch_room(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_room public.sk_rooms%rowtype;
begin
  select * into v_room from public.sk_rooms where id = p_room_id for update;
  if not found or v_room.host_id <> v_user then
    return jsonb_build_object('error', 'Only the host can start a rematch.');
  end if;
  if v_room.status <> 'finished' then
    return jsonb_build_object('error', 'Rematch opens once the match finishes.');
  end if;

  delete from public.sk_room_secrets where room_id = p_room_id;
  delete from public.sk_guesses where room_id = p_room_id;

  update public.sk_room_players
     set score = 0,
         round_score = 0,
         has_guessed = false,
         guessed_at = null,
         guess_rank = null,
         xp_earned = 0,
         is_ready = (user_id = v_user)
   where room_id = p_room_id and is_active = true;

  update public.sk_rooms
     set status = 'lobby',
         match_no = match_no + 1,
         current_round = 0,
         current_turn_index = 0,
         total_turns = 0,
         current_artist_id = null,
         artist_order = '[]'::jsonb,
         used_words = '[]'::jsonb,
         word_category = null,
         word_length = 0,
         masked_hint = '',
         revealed_word = null,
         turn_started_at = null,
         turn_ends_at = null,
         reveal_ends_at = null,
         xp_awarded = false,
         event_seq = event_seq + 1,
         last_activity_at = now(),
         expires_at = greatest(expires_at, now() + interval '4 hours')
   where id = p_room_id;

  return public.sk_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.sk_rematch_room(uuid) from public, anon;
grant execute on function public.sk_rematch_room(uuid) to authenticated;

create or replace function public.sk_leave_or_kick(
  p_room_id        uuid,
  p_target_user_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user      uuid := auth.uid();
  v_target    uuid := coalesce(p_target_user_id, auth.uid());
  v_room      public.sk_rooms%rowtype;
  v_next_host uuid;
  v_rem       integer;
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in.');
  end if;
  select * into v_room from public.sk_rooms where id = p_room_id for update;
  if not found then
    return jsonb_build_object('ok', true);
  end if;
  if v_target <> v_user and v_room.host_id <> v_user then
    return jsonb_build_object('error', 'Only host can remove other players.');
  end if;

  update public.sk_room_players
     set is_active = false,
         is_kicked = is_kicked or (v_target <> v_user),
         connection_state = 'disconnected'
   where room_id = p_room_id and user_id = v_target;

  select count(*)::integer into v_rem
    from public.sk_room_players
   where room_id = p_room_id and is_active = true;

  if v_rem = 0 then
    delete from public.sk_room_secrets where room_id = p_room_id;
    update public.sk_rooms
       set status = 'expired', event_seq = event_seq + 1, last_activity_at = now()
     where id = p_room_id;
    return jsonb_build_object('ok', true, 'left', true);
  end if;

  if v_room.host_id = v_target then
    select user_id into v_next_host
      from public.sk_room_players
     where room_id = p_room_id and is_active = true
     order by seat_index asc, joined_at asc
     limit 1;
    update public.sk_rooms set host_id = v_next_host where id = p_room_id;
  end if;

  if v_room.status = 'drawing' and v_room.current_artist_id = v_target then
    perform public.sk_enter_reveal_internal(p_room_id, 'artist_left');
  elsif v_room.status in ('drawing', 'round_reveal') and v_rem < 2 then
    perform public.sk_finalize_match_internal(p_room_id);
  else
    update public.sk_rooms set event_seq = event_seq + 1, last_activity_at = now() where id = p_room_id;
  end if;

  if v_target = v_user then
    return jsonb_build_object('ok', true, 'left', true);
  end if;
  return public.sk_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.sk_leave_or_kick(uuid, uuid) from public, anon;
grant execute on function public.sk_leave_or_kick(uuid, uuid) to authenticated;

-- Expiry cleanup job
create or replace function public.sk_cleanup_expired_rooms()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cnt integer := 0;
begin
  with expired as (
    update public.sk_rooms
       set status = 'expired'
     where status <> 'expired'
       and expires_at <= now()
       and last_activity_at < now() - interval '30 minutes'
     returning id
  )
  select count(*)::integer into v_cnt from expired;

  delete from public.sk_room_secrets s
   where not exists (
     select 1 from public.sk_rooms r
      where r.id = s.room_id and r.status = 'drawing'
   );

  return v_cnt;
end;
$$;

revoke all on function public.sk_cleanup_expired_rooms() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'sk_cleanup_sweep';
    perform cron.schedule(
      'sk_cleanup_sweep',
      '*/15 * * * *',
      $cron$select public.sk_cleanup_expired_rooms()$cron$
    );
  end if;
exception
  when others then
    null;
end $$;

-- ---------------------------------------------------------------------
-- 7. Realtime Publication + REPLICA IDENTITY FULL
-- ---------------------------------------------------------------------
alter table public.sk_rooms        replica identity full;
alter table public.sk_room_players replica identity full;
alter table public.sk_room_invites replica identity full;
alter table public.sk_guesses      replica identity full;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'sk_rooms') then
      alter publication supabase_realtime add table public.sk_rooms;
    end if;
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'sk_room_players') then
      alter publication supabase_realtime add table public.sk_room_players;
    end if;
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'sk_room_invites') then
      alter publication supabase_realtime add table public.sk_room_invites;
    end if;
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'sk_guesses') then
      alter publication supabase_realtime add table public.sk_guesses;
    end if;
  end if;
end $$;
