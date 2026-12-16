/* =====================================================================
   0108_imposter_campus_core.sql — CAMPUS GAMES Phase 2: Imposter: Campus Edition
   ---------------------------------------------------------------------
   Production-quality, server-authoritative 4-10 player social deduction:
     1. Registers `imposter` in `public.game_catalog` (4-10 players, non-GPS).
     2. Curated college & general `public.imp_word_bank` across 8 categories.
     3. Isolated `public.imp_room_secrets`, `public.imp_secret_roles`, and
        `public.imp_votes` with ZERO direct client SELECT policies:
          - Crew receive the secret word strictly via `imp_get_my_secret()`.
          - Imposters NEVER receive the secret word until `'results'`.
          - Vote targets remain hidden until `'vote_reveal'` tally.
     4. Deterministic server state machine:
          lobby -> role_reveal -> clue_round -> discussion -> voting
          -> vote_reveal -> [final_guess | next clue_round | results].
        Deterministic tie policy: ties & zero-vote rounds eliminate no one.
     5. Quick Match auto-ready & auto-start on >=4 players, host failover,
        player disconnect handling, kick isolation, rate limits, and
        idempotent XP/leaderboard credit via shared `public.game_statistics`
        and `public.lb_award`.
   ===================================================================== */

-- ---------------------------------------------------------------------
-- 0. Register Imposter: Campus Edition in shared game_catalog
-- ---------------------------------------------------------------------
insert into public.game_catalog (
  key, title, tagline, description, category,
  min_players, max_players, supports_gps, supports_3d, status, sort_order, config
) values (
  'imposter',
  'Imposter: Campus',
  'Give clues. Catch the bluffer. Survive the vote.',
  '4-10 player social deduction game with Classic, Campus Chaos, and Quick Match modes, turn-based clues, live discussion, secret voting, and shared CAMPUS XP.',
  'party',
  4,
  10,
  false,
  false,
  'live',
  3,
  jsonb_build_object(
    'onlineEnabled', true,
    'supportsModes', jsonb_build_array('classic', 'campus_chaos', 'quick_match'),
    'seededBy0108', true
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

create table if not exists public.imp_word_bank (
  id              serial primary key,
  word            text not null unique,
  normalized_word text not null,
  category        text not null check (category in (
    'campus_locations',
    'college_food',
    'subjects',
    'student_activities',
    'events',
    'objects',
    'technology',
    'general_knowledge'
  )),
  is_campus       boolean not null default true,
  is_active       boolean not null default true
);

create index if not exists imp_word_bank_cat_idx
  on public.imp_word_bank (category, is_campus, is_active);

create table if not exists public.imp_rooms (
  id                     uuid primary key default gen_random_uuid(),
  code                   text not null unique,
  host_id                uuid not null references public.profiles(id) on delete cascade,
  visibility             text not null default 'private' check (visibility in ('public', 'friends', 'private')),
  mode                   text not null default 'classic' check (mode in ('classic', 'campus_chaos', 'quick_match')),
  status                 text not null default 'lobby' check (status in (
    'lobby', 'role_reveal', 'clue_round', 'discussion', 'voting', 'vote_reveal', 'final_guess', 'results', 'expired'
  )),
  min_players            integer not null default 4 check (min_players = 4),
  max_players            integer not null default 10 check (max_players between 4 and 10),
  imposter_count_setting integer not null default 0 check (imposter_count_setting between 0 and 2),
  effective_imposters    integer not null default 1 check (effective_imposters between 1 and 2),
  reveal_category        boolean not null default true,
  final_guess_enabled    boolean not null default true,
  clue_time_sec          integer not null default 35 check (clue_time_sec in (25, 35, 45)),
  discussion_time_sec    integer not null default 45 check (discussion_time_sec in (30, 45, 60, 90)),
  vote_time_sec          integer not null default 30 check (vote_time_sec in (20, 30, 45)),
  current_round          integer not null default 0,
  clue_order             jsonb not null default '[]'::jsonb,
  current_clue_index     integer not null default 0,
  current_clue_user_id   uuid references public.profiles(id) on delete set null,
  word_category          text,
  used_words             jsonb not null default '[]'::jsonb,
  eliminated_user_id     uuid references public.profiles(id) on delete set null,
  eliminated_role        text,
  vote_outcome           text check (vote_outcome in ('eliminated', 'tie_skip', 'no_votes') or vote_outcome is null),
  vote_tally             jsonb not null default '[]'::jsonb,
  final_guess_user_id    uuid references public.profiles(id) on delete set null,
  final_guess_text       text,
  revealed_word          text,
  winner_side            text check (winner_side in ('crew', 'imposters', 'aborted') or winner_side is null),
  win_reason             text,
  phase_started_at       timestamptz,
  phase_ends_at          timestamptz,
  xp_awarded             boolean not null default false,
  match_no               integer not null default 1,
  event_seq              bigint not null default 1,
  last_activity_at       timestamptz not null default now(),
  expires_at             timestamptz not null default (now() + interval '4 hours'),
  created_at             timestamptz not null default now()
);

create index if not exists imp_rooms_public_lobby_idx
  on public.imp_rooms (visibility, mode, status, expires_at desc);

create table if not exists public.imp_room_secrets (
  room_id         uuid primary key references public.imp_rooms(id) on delete cascade,
  match_no        integer not null default 1,
  secret_word     text not null,
  normalized_word text not null,
  word_category   text not null,
  updated_at      timestamptz not null default now()
);

create table if not exists public.imp_secret_roles (
  room_id          uuid not null references public.imp_rooms(id) on delete cascade,
  user_id          uuid not null references public.profiles(id) on delete cascade,
  role             text not null check (role in ('crew', 'imposter')),
  is_eliminated    boolean not null default false,
  final_guess_used boolean not null default false,
  primary key (room_id, user_id)
);

create table if not exists public.imp_room_players (
  id                uuid primary key default gen_random_uuid(),
  room_id           uuid not null references public.imp_rooms(id) on delete cascade,
  user_id           uuid not null references public.profiles(id) on delete cascade,
  display_name      text not null,
  username          text,
  avatar_url        text,
  seat_index        integer not null,
  is_ready          boolean not null default false,
  is_eliminated     boolean not null default false,
  revealed_role     text check (revealed_role in ('crew', 'imposter') or revealed_role is null),
  xp_earned         integer not null default 0,
  is_active         boolean not null default true,
  is_kicked         boolean not null default false,
  connection_state  text not null default 'online' check (connection_state in ('online', 'reconnecting', 'disconnected')),
  last_heartbeat_at timestamptz not null default now(),
  joined_at         timestamptz not null default now(),
  unique (room_id, user_id)
);

create index if not exists imp_room_players_room_idx
  on public.imp_room_players (room_id, is_active, seat_index);

create index if not exists imp_room_players_user_idx
  on public.imp_room_players (user_id, is_active);

create table if not exists public.imp_room_invites (
  id         uuid primary key default gen_random_uuid(),
  room_id    uuid not null references public.imp_rooms(id) on delete cascade,
  inviter_id uuid not null references public.profiles(id) on delete cascade,
  invitee_id uuid not null references public.profiles(id) on delete cascade,
  status     text not null default 'pending' check (status in ('pending', 'accepted', 'declined', 'expired', 'revoked')),
  expires_at timestamptz not null default (now() + interval '4 hours'),
  created_at timestamptz not null default now(),
  unique (room_id, invitee_id)
);

create index if not exists imp_room_invites_invitee_idx
  on public.imp_room_invites (invitee_id, status, expires_at desc);

create table if not exists public.imp_clues (
  id          uuid primary key default gen_random_uuid(),
  room_id     uuid not null references public.imp_rooms(id) on delete cascade,
  match_no    integer not null,
  round_no    integer not null,
  turn_index  integer not null,
  user_id     uuid not null references public.profiles(id) on delete cascade,
  author_name text not null,
  clue_text   text not null,
  created_at  timestamptz not null default now(),
  unique (room_id, match_no, round_no, user_id)
);

create index if not exists imp_clues_room_round_idx
  on public.imp_clues (room_id, match_no, round_no, turn_index);

create table if not exists public.imp_messages (
  id          uuid primary key default gen_random_uuid(),
  room_id     uuid not null references public.imp_rooms(id) on delete cascade,
  match_no    integer not null default 1,
  round_no    integer not null default 0,
  user_id     uuid references public.profiles(id) on delete set null,
  author_name text not null default 'System',
  kind        text not null check (kind in ('chat', 'system')),
  message     text not null,
  created_at  timestamptz not null default now()
);

create index if not exists imp_messages_room_idx
  on public.imp_messages (room_id, created_at desc);

create table if not exists public.imp_votes (
  id         uuid primary key default gen_random_uuid(),
  room_id    uuid not null references public.imp_rooms(id) on delete cascade,
  match_no   integer not null,
  round_no   integer not null,
  voter_id   uuid not null references public.profiles(id) on delete cascade,
  target_id  uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (room_id, match_no, round_no, voter_id)
);

create table if not exists public.imp_rate_limits (
  user_id           uuid not null references public.profiles(id) on delete cascade,
  action_key        text not null,
  window_started_at timestamptz not null default now(),
  attempt_count     integer not null default 0,
  locked_until      timestamptz,
  primary key (user_id, action_key)
);

-- ---------------------------------------------------------------------
-- 2. RLS & Default-Privilege Lockdowns
-- ---------------------------------------------------------------------

alter table public.imp_word_bank    enable row level security;
alter table public.imp_rooms        enable row level security;
alter table public.imp_room_secrets enable row level security;
alter table public.imp_secret_roles enable row level security;
alter table public.imp_room_players enable row level security;
alter table public.imp_room_invites enable row level security;
alter table public.imp_clues        enable row level security;
alter table public.imp_messages     enable row level security;
alter table public.imp_votes        enable row level security;
alter table public.imp_rate_limits  enable row level security;

revoke all on table
  public.imp_word_bank,
  public.imp_rooms,
  public.imp_room_secrets,
  public.imp_secret_roles,
  public.imp_room_players,
  public.imp_room_invites,
  public.imp_clues,
  public.imp_messages,
  public.imp_votes,
  public.imp_rate_limits
from public, anon, authenticated;

-- Zero client SELECT on secret words, secret roles, individual votes, word bank, and rate limits.
grant select on table
  public.imp_rooms,
  public.imp_room_players,
  public.imp_room_invites,
  public.imp_clues,
  public.imp_messages
to authenticated;

create or replace function public.imp_is_room_member(p_room uuid, p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.imp_room_players p
     where p.room_id = p_room
       and p.user_id = p_user
       and p.is_active = true
  );
$$;

revoke all on function public.imp_is_room_member(uuid, uuid) from public, anon;
grant execute on function public.imp_is_room_member(uuid, uuid) to authenticated;

drop policy if exists imp_rooms_member_select on public.imp_rooms;
create policy imp_rooms_member_select on public.imp_rooms
  for select to authenticated
  using (public.imp_is_room_member(id));

drop policy if exists imp_room_players_member_select on public.imp_room_players;
create policy imp_room_players_member_select on public.imp_room_players
  for select to authenticated
  using (public.imp_is_room_member(room_id));

drop policy if exists imp_clues_member_select on public.imp_clues;
create policy imp_clues_member_select on public.imp_clues
  for select to authenticated
  using (public.imp_is_room_member(room_id));

drop policy if exists imp_messages_member_select on public.imp_messages;
create policy imp_messages_member_select on public.imp_messages
  for select to authenticated
  using (public.imp_is_room_member(room_id));

drop policy if exists imp_room_invites_participant_select on public.imp_room_invites;
create policy imp_room_invites_participant_select on public.imp_room_invites
  for select to authenticated
  using (inviter_id = auth.uid() or invitee_id = auth.uid());

-- ---------------------------------------------------------------------
-- 3. Seed Curated College + General Word Bank (8 Categories)
-- ---------------------------------------------------------------------

insert into public.imp_word_bank (word, normalized_word, category, is_campus) values
  -- campus_locations
  ('Central Library', 'centrallibrary', 'campus_locations', true),
  ('Main Canteen', 'maincanteen', 'campus_locations', true),
  ('Hostel Corridor', 'hostelcorridor', 'campus_locations', true),
  ('Auditorium', 'auditorium', 'campus_locations', true),
  ('Chemistry Lab', 'chemistrylab', 'campus_locations', true),
  ('Sports Quadrangle', 'sportsquadrangle', 'campus_locations', true),
  ('Admin Block', 'adminblock', 'campus_locations', true),
  ('Placement Cell', 'placementcell', 'campus_locations', true),
  ('Exam Hall', 'examhall', 'campus_locations', true),
  ('Parking Lot', 'parkinglot', 'campus_locations', true),
  ('Photocopy Shop', 'photocopyshop', 'campus_locations', true),
  ('Campus Gate', 'campusgate', 'campus_locations', true),
  ('Rooftop Terrace', 'rooftopterrace', 'campus_locations', true),
  ('Seminar Room', 'seminarroom', 'campus_locations', true),
  -- college_food
  ('Samosa', 'samosa', 'college_food', true),
  ('Cutting Chai', 'cuttingchai', 'college_food', true),
  ('Midnight Maggi', 'midnightmaggi', 'college_food', true),
  ('Masala Dosa', 'masaladosa', 'college_food', true),
  ('Pani Puri', 'panipuri', 'college_food', true),
  ('Iced Coffee', 'icedcoffee', 'college_food', true),
  ('Filter Coffee', 'filtercoffee', 'college_food', true),
  ('Hyderabadi Biryani', 'hyderabadibiryani', 'college_food', true),
  ('Vada Pav', 'vadapav', 'college_food', true),
  ('Chole Bhature', 'cholebhature', 'college_food', true),
  ('Grilled Sandwich', 'grilledsandwich', 'college_food', true),
  ('Aloo Paratha', 'alooparatha', 'college_food', true),
  ('Steamed Momos', 'steamedmomos', 'college_food', true),
  ('Rajma Chawal', 'rajmachawal', 'college_food', true),
  -- subjects
  ('Calculus', 'calculus', 'subjects', true),
  ('Data Structures', 'datastructures', 'subjects', true),
  ('Quantum Physics', 'quantumphysics', 'subjects', true),
  ('Economics', 'economics', 'subjects', true),
  ('Psychology', 'psychology', 'subjects', true),
  ('Organic Chemistry', 'organicchemistry', 'subjects', true),
  ('Architecture', 'architecture', 'subjects', true),
  ('Philosophy', 'philosophy', 'subjects', true),
  ('Statistics', 'statistics', 'subjects', true),
  ('Digital Logic', 'digitallogic', 'subjects', true),
  ('Thermodynamics', 'thermodynamics', 'subjects', true),
  ('Artificial Intelligence', 'artificialintelligence', 'subjects', true),
  ('Journalism', 'journalism', 'subjects', true),
  -- student_activities
  ('All Nighter', 'allnighter', 'student_activities', true),
  ('Proxy Attendance', 'proxyattendance', 'student_activities', true),
  ('Hackathon', 'hackathon', 'student_activities', true),
  ('Flash Mob', 'flashmob', 'student_activities', true),
  ('Fest Rehearsal', 'festrehearsal', 'student_activities', true),
  ('Last Minute Assignment', 'lastminuteassignment', 'student_activities', true),
  ('Group Project', 'groupproject', 'student_activities', true),
  ('Hostel Cricket', 'hostelcricket', 'student_activities', true),
  ('Backbench Nap', 'backbenchnap', 'student_activities', true),
  ('Jam Session', 'jamsession', 'student_activities', true),
  ('Debate Practice', 'debatepractice', 'student_activities', true),
  ('Internship Hunt', 'internshiphunt', 'student_activities', true),
  -- events
  ('Freshers Party', 'freshersparty', 'events', true),
  ('Cultural Fest', 'culturalfest', 'events', true),
  ('Convocation', 'convocation', 'events', true),
  ('Sports Day', 'sportsday', 'events', true),
  ('Farewell Night', 'farewellnight', 'events', true),
  ('Tech Symposium', 'techsymposium', 'events', true),
  ('Orientation Week', 'orientationweek', 'events', true),
  ('Alumni Meet', 'alumnimeet', 'events', true),
  ('Open Mic Night', 'openmicnight', 'events', true),
  ('Quiz Finale', 'quizfinale', 'events', true),
  -- objects
  ('Backpack', 'backpack', 'objects', false),
  ('Whiteboard Marker', 'whiteboardmarker', 'objects', true),
  ('ID Lanyard', 'idlanyard', 'objects', true),
  ('Highlighter', 'highlighter', 'objects', false),
  ('Scientific Calculator', 'scientificcalculator', 'objects', true),
  ('Bicycle', 'bicycle', 'objects', false),
  ('Umbrella', 'umbrella', 'objects', false),
  ('Power Bank', 'powerbank', 'objects', false),
  ('Spiral Notebook', 'spiralnotebook', 'objects', false),
  ('Water Bottle', 'waterbottle', 'objects', false),
  ('Sunglasses', 'sunglasses', 'objects', false),
  ('Desk Lamp', 'desklamp', 'objects', false),
  -- technology
  ('WiFi Router', 'wifirouter', 'technology', false),
  ('Bluetooth Earbuds', 'bluetoothearbuds', 'technology', false),
  ('QR Code', 'qrcode', 'technology', false),
  ('Cloud Drive', 'clouddrive', 'technology', false),
  ('Smartwatch', 'smartwatch', 'technology', false),
  ('Camera Drone', 'cameradrone', 'technology', false),
  ('Algorithm', 'algorithm', 'technology', false),
  ('Mechanical Keyboard', 'mechanicalkeyboard', 'technology', false),
  ('Podcast Mic', 'podcastmic', 'technology', false),
  ('Touchscreen', 'touchscreen', 'technology', false),
  -- general_knowledge
  ('Solar Eclipse', 'solareclipse', 'general_knowledge', false),
  ('Eiffel Tower', 'eiffeltower', 'general_knowledge', false),
  ('Gravity', 'gravity', 'general_knowledge', false),
  ('Magnetic Compass', 'magneticcompass', 'general_knowledge', false),
  ('Active Volcano', 'activevolcano', 'general_knowledge', false),
  ('Lighthouse', 'lighthouse', 'general_knowledge', false),
  ('Constellation', 'constellation', 'general_knowledge', false),
  ('Submarine', 'submarine', 'general_knowledge', false),
  ('Telescope', 'telescope', 'general_knowledge', false),
  ('Aurora Borealis', 'auroraborealis', 'general_knowledge', false)
on conflict (word) do nothing;

-- ---------------------------------------------------------------------
-- 4. Internal Helpers & Security Utilities
-- ---------------------------------------------------------------------

create or replace function public.imp_normalize_text(p_text text)
returns text
language sql
immutable
as $$
  select regexp_replace(lower(btrim(coalesce(p_text, ''))), '[^a-z0-9]+', '', 'g');
$$;

create or replace function public.imp_csprng_u32()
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

revoke all on function public.imp_csprng_u32() from public, anon, authenticated;

create or replace function public.imp_generate_room_code()
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_chars constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_r     bigint;
  v_code  text := '';
  v_idx   integer;
  v_try   integer := 0;
begin
  loop
    v_try := v_try + 1;
    v_code := '';
    for i in 1..7 loop
      v_r := public.imp_csprng_u32();
      v_idx := (v_r % 32)::integer + 1;
      v_code := v_code || substr(v_chars, v_idx, 1);
    end loop;
    exit when not exists (select 1 from public.imp_rooms where code = v_code) or v_try > 16;
  end loop;
  return v_code;
end;
$$;

revoke all on function public.imp_generate_room_code() from public, anon, authenticated;

create or replace function public.imp_safe_imposter_count(
  p_player_count integer,
  p_setting      integer
)
returns integer
language sql
immutable
as $$
  select case
    when p_player_count <= 6 then 1
    when p_setting = 1 then 1
    when p_setting = 2 then 2
    else 2
  end;
$$;

create or replace function public.imp_level_from_xp(p_xp integer)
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

create or replace function public.imp_rate_limit_check_and_hit(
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
  v_row public.imp_rate_limits%rowtype;
  v_now timestamptz := now();
begin
  select * into v_row
    from public.imp_rate_limits
   where user_id = p_user_id and action_key = p_action
   for update;

  if not found then
    insert into public.imp_rate_limits (user_id, action_key, window_started_at, attempt_count)
    values (p_user_id, p_action, v_now, 1);
    return true;
  end if;

  if v_row.locked_until is not null and v_row.locked_until > v_now then
    return false;
  end if;

  if v_row.window_started_at + make_interval(secs => p_window_s) <= v_now then
    update public.imp_rate_limits
       set window_started_at = v_now, attempt_count = 1, locked_until = null
     where user_id = p_user_id and action_key = p_action;
    return true;
  end if;

  if v_row.attempt_count >= p_max_hits then
    update public.imp_rate_limits
       set attempt_count = v_row.attempt_count + 1,
           locked_until = v_now + make_interval(secs => p_lock_s)
     where user_id = p_user_id and action_key = p_action;
    return false;
  end if;

  update public.imp_rate_limits
     set attempt_count = v_row.attempt_count + 1
   where user_id = p_user_id and action_key = p_action;
  return true;
end;
$$;

revoke all on function public.imp_rate_limit_check_and_hit(uuid, text, integer, integer, integer) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 5. Internal State Machine Helpers
-- ---------------------------------------------------------------------

create or replace function public.imp_finalize_match_internal(
  p_room_id     uuid,
  p_winner_side text,
  p_win_reason  text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room       public.imp_rooms%rowtype;
  v_secret     public.imp_room_secrets%rowtype;
  v_now        timestamptz := now();
  v_rec        record;
  v_won        boolean;
  v_xp         integer;
  v_next_xp    integer;
  v_next_lvl   integer;
  v_played_cnt integer;
  v_wins_cnt   integer;
  v_eligible   boolean;
begin
  select * into v_room from public.imp_rooms where id = p_room_id for update;
  if not found then return; end if;

  select * into v_secret from public.imp_room_secrets where room_id = p_room_id;

  -- Reveal all roles cleanly once match ends
  update public.imp_room_players rp
     set revealed_role = sr.role
    from public.imp_secret_roles sr
   where rp.room_id = p_room_id
     and sr.room_id = p_room_id
     and sr.user_id = rp.user_id;

  -- Require meaningful gameplay (at least 1 clue or non-aborted win) before granting XP
  v_eligible := (p_winner_side in ('crew', 'imposters'))
    and exists (
      select 1 from public.imp_clues c
       where c.room_id = p_room_id and c.match_no = v_room.match_no
    );

  if not v_room.xp_awarded then
    for v_rec in
      select rp.id as player_row_id, rp.user_id, rp.is_eliminated, sr.role
        from public.imp_room_players rp
        join public.imp_secret_roles sr
          on sr.room_id = rp.room_id and sr.user_id = rp.user_id
       where rp.room_id = p_room_id
    loop
      v_won := (p_winner_side = 'crew' and v_rec.role = 'crew')
            or (p_winner_side = 'imposters' and v_rec.role = 'imposter');

      if v_eligible then
        v_xp := least(
          150,
          35
          + case when v_won then 55 else 0 end
          + case when not v_rec.is_eliminated then 20 else 0 end
          + case when v_won and v_rec.role = 'imposter' then 20 else 0 end
        );
      else
        v_xp := 0;
      end if;

      update public.imp_room_players
         set xp_earned = v_xp
       where id = v_rec.player_row_id;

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

        v_next_lvl := public.imp_level_from_xp(v_next_xp);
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
            'imposter_match',
            p_room_id,
            'main',
            'imp_played:' || v_rec.user_id || ':' || p_room_id || ':m' || v_room.match_no::text
          );
          if v_won then
            perform public.lb_award(
              v_rec.user_id,
              'game_match_won',
              'imposter_match',
              p_room_id,
              'main',
              'imp_won:' || v_rec.user_id || ':' || p_room_id || ':m' || v_room.match_no::text
            );
          end if;
        end if;
      end if;
    end loop;
  end if;

  delete from public.imp_room_secrets where room_id = p_room_id;

  update public.imp_rooms
     set status = 'results',
         revealed_word = coalesce(v_secret.secret_word, revealed_word),
         winner_side = p_winner_side,
         win_reason = p_win_reason,
         phase_started_at = v_now,
         phase_ends_at = null,
         xp_awarded = true,
         event_seq = event_seq + 1,
         last_activity_at = v_now,
         expires_at = greatest(expires_at, v_now + interval '2 hours')
   where id = p_room_id;

  insert into public.imp_messages (room_id, match_no, round_no, user_id, author_name, kind, message)
  values (
    p_room_id,
    v_room.match_no,
    v_room.current_round,
    null,
    'Match Over',
    'system',
    case
      when p_winner_side = 'crew' then 'Crewmates win! Secret word was "' || upper(coalesce(v_secret.secret_word, '')) || '".'
      when p_winner_side = 'imposters' then 'Imposters win! Secret word was "' || upper(coalesce(v_secret.secret_word, '')) || '".'
      else 'Match ended early due to insufficient players.'
    end
  );
end;
$$;

revoke all on function public.imp_finalize_match_internal(uuid, text, text) from public, anon, authenticated;

create or replace function public.imp_begin_clue_round_internal(
  p_room_id  uuid,
  p_round_no integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room       public.imp_rooms%rowtype;
  v_order      jsonb;
  v_first_uid  uuid;
  v_now        timestamptz := now();
begin
  select * into v_room from public.imp_rooms where id = p_room_id for update;
  if not found then return; end if;

  select jsonb_agg(sub.user_id) into v_order
    from (
      select user_id
        from public.imp_room_players
       where room_id = p_room_id
         and is_active = true
         and is_eliminated = false
         and connection_state <> 'disconnected'
       order by ((seat_index + p_round_no) % 20) asc, joined_at asc
    ) sub;

  if v_order is null or jsonb_array_length(v_order) < 3 then
    perform public.imp_finalize_match_internal(p_room_id, 'aborted', 'Not enough connected players to continue.');
    return;
  end if;

  v_first_uid := (v_order ->> 0)::uuid;

  update public.imp_rooms
     set status = 'clue_round',
         current_round = p_round_no,
         clue_order = v_order,
         current_clue_index = 0,
         current_clue_user_id = v_first_uid,
         eliminated_user_id = null,
         eliminated_role = null,
         vote_outcome = null,
         vote_tally = '[]'::jsonb,
         phase_started_at = v_now,
         phase_ends_at = v_now + make_interval(secs => v_room.clue_time_sec),
         event_seq = event_seq + 1,
         last_activity_at = v_now
   where id = p_room_id;

  insert into public.imp_messages (room_id, match_no, round_no, user_id, author_name, kind, message)
  values (
    p_room_id,
    v_room.match_no,
    p_round_no,
    null,
    'Round ' || p_round_no,
    'system',
    'Clue Round ' || p_round_no || ' started — each alive player submits one short clue.'
  );
end;
$$;

revoke all on function public.imp_begin_clue_round_internal(uuid, integer) from public, anon, authenticated;

create or replace function public.imp_advance_clue_turn_internal(p_room_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room     public.imp_rooms%rowtype;
  v_len      integer;
  v_next_idx integer;
  v_cand_uid uuid;
  v_now      timestamptz := now();
begin
  select * into v_room from public.imp_rooms where id = p_room_id for update;
  if not found or v_room.status <> 'clue_round' then return; end if;

  v_len := coalesce(jsonb_array_length(v_room.clue_order), 0);
  v_next_idx := v_room.current_clue_index + 1;

  while v_next_idx < v_len loop
    v_cand_uid := (v_room.clue_order ->> v_next_idx)::uuid;
    if exists (
      select 1 from public.imp_room_players rp
       where rp.room_id = p_room_id
         and rp.user_id = v_cand_uid
         and rp.is_active = true
         and rp.is_eliminated = false
         and rp.connection_state <> 'disconnected'
    ) and not exists (
      select 1 from public.imp_clues c
       where c.room_id = p_room_id
         and c.match_no = v_room.match_no
         and c.round_no = v_room.current_round
         and c.user_id = v_cand_uid
    ) then
      update public.imp_rooms
         set current_clue_index = v_next_idx,
             current_clue_user_id = v_cand_uid,
             phase_started_at = v_now,
             phase_ends_at = v_now + make_interval(secs => v_room.clue_time_sec),
             event_seq = event_seq + 1,
             last_activity_at = v_now
       where id = p_room_id;
      return;
    end if;
    v_next_idx := v_next_idx + 1;
  end loop;

  -- All alive players finished clues -> transition to Discussion
  update public.imp_rooms
     set status = 'discussion',
         current_clue_user_id = null,
         phase_started_at = v_now,
         phase_ends_at = v_now + make_interval(secs => v_room.discussion_time_sec),
         event_seq = event_seq + 1,
         last_activity_at = v_now
   where id = p_room_id;

  insert into public.imp_messages (room_id, match_no, round_no, user_id, author_name, kind, message)
  values (
    p_room_id,
    v_room.match_no,
    v_room.current_round,
    null,
    'Discussion',
    'system',
    'All clues are in! Discuss who sounds suspicious.'
  );
end;
$$;

revoke all on function public.imp_advance_clue_turn_internal(uuid) from public, anon, authenticated;

create or replace function public.imp_check_win_condition_internal(p_room_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room        public.imp_rooms%rowtype;
  v_alive_imp   integer := 0;
  v_alive_crew  integer := 0;
begin
  select * into v_room from public.imp_rooms where id = p_room_id;
  if not found then return null; end if;

  select
    count(*) filter (where sr.role = 'imposter')::integer,
    count(*) filter (where sr.role = 'crew')::integer
  into v_alive_imp, v_alive_crew
  from public.imp_room_players rp
  join public.imp_secret_roles sr
    on sr.room_id = rp.room_id and sr.user_id = rp.user_id
  where rp.room_id = p_room_id
    and rp.is_active = true
    and rp.is_eliminated = false
    and rp.connection_state <> 'disconnected';

  if v_alive_imp = 0 then
    return 'crew';
  end if;
  if v_alive_imp >= v_alive_crew then
    return 'imposters';
  end if;
  return null;
end;
$$;

revoke all on function public.imp_check_win_condition_internal(uuid) from public, anon, authenticated;

create or replace function public.imp_resolve_votes_internal(p_room_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room       public.imp_rooms%rowtype;
  v_now        timestamptz := now();
  v_total_votes integer := 0;
  v_top_votes   integer := 0;
  v_top_cnt     integer := 0;
  v_top_user    uuid := null;
  v_top_role    text := null;
  v_tally       jsonb := '[]'::jsonb;
  v_outcome     text := 'no_votes';
begin
  select * into v_room from public.imp_rooms where id = p_room_id for update;
  if not found or v_room.status <> 'voting' then return; end if;

  select count(*)::integer into v_total_votes
    from public.imp_votes v
    join public.imp_room_players target
      on target.room_id = p_room_id
     and target.user_id = v.target_id
     and target.is_active = true
     and target.is_eliminated = false
   where v.room_id = p_room_id
     and v.match_no = v_room.match_no
     and v.round_no = v_room.current_round;

  select coalesce(jsonb_agg(jsonb_build_object(
    'targetUserId', agg.target_id,
    'targetName', agg.display_name,
    'votes', agg.cnt
  ) order by agg.cnt desc, agg.display_name asc), '[]'::jsonb)
  into v_tally
  from (
    select v.target_id, target.display_name, count(*)::integer as cnt
      from public.imp_votes v
      join public.imp_room_players target
        on target.room_id = p_room_id
       and target.user_id = v.target_id
       and target.is_active = true
       and target.is_eliminated = false
     where v.room_id = p_room_id
       and v.match_no = v_room.match_no
       and v.round_no = v_room.current_round
     group by v.target_id, target.display_name
  ) agg;

  if v_total_votes > 0 then
    select max(cnt) into v_top_votes
      from (
        select count(*)::integer as cnt
          from public.imp_votes v
          join public.imp_room_players target
            on target.room_id = p_room_id
           and target.user_id = v.target_id
           and target.is_active = true
           and target.is_eliminated = false
         where v.room_id = p_room_id
           and v.match_no = v_room.match_no
           and v.round_no = v_room.current_round
         group by v.target_id
      ) counts;

    select count(*)::integer into v_top_cnt
      from (
        select v.target_id, count(*)::integer as cnt
          from public.imp_votes v
          join public.imp_room_players target
            on target.room_id = p_room_id
           and target.user_id = v.target_id
           and target.is_active = true
           and target.is_eliminated = false
         where v.room_id = p_room_id
           and v.match_no = v_room.match_no
           and v.round_no = v_room.current_round
         group by v.target_id
      ) counts
     where counts.cnt = v_top_votes;

    -- Deterministic Tie Policy: strictly eliminate ONLY if unique highest vote count
    if v_top_cnt > 1 then
      v_outcome := 'tie_skip';
    else
      v_outcome := 'eliminated';
      select counts.target_id into v_top_user
        from (
          select v.target_id, count(*)::integer as cnt
            from public.imp_votes v
            join public.imp_room_players target
              on target.room_id = p_room_id
             and target.user_id = v.target_id
             and target.is_active = true
             and target.is_eliminated = false
           where v.room_id = p_room_id
             and v.match_no = v_room.match_no
             and v.round_no = v_room.current_round
           group by v.target_id
        ) counts
       where counts.cnt = v_top_votes
       limit 1;

      select role into v_top_role
        from public.imp_secret_roles
       where room_id = p_room_id and user_id = v_top_user;

      update public.imp_secret_roles
         set is_eliminated = true
       where room_id = p_room_id and user_id = v_top_user;

      update public.imp_room_players
         set is_eliminated = true,
             revealed_role = v_top_role
       where room_id = p_room_id and user_id = v_top_user;
    end if;
  end if;

  update public.imp_rooms
     set status = 'vote_reveal',
         eliminated_user_id = v_top_user,
         eliminated_role = v_top_role,
         vote_outcome = v_outcome,
         vote_tally = v_tally,
         phase_started_at = v_now,
         phase_ends_at = v_now + interval '6 seconds',
         event_seq = event_seq + 1,
         last_activity_at = v_now
   where id = p_room_id;

  insert into public.imp_messages (room_id, match_no, round_no, user_id, author_name, kind, message)
  values (
    p_room_id,
    v_room.match_no,
    v_room.current_round,
    v_top_user,
    'Vote Verdict',
    'system',
    case
      when v_outcome = 'tie_skip' then 'Vote tied — no player was eliminated this round!'
      when v_outcome = 'no_votes' then 'No valid votes were cast — no one was eliminated.'
      else coalesce((select display_name from public.imp_room_players where room_id = p_room_id and user_id = v_top_user limit 1), 'Player')
           || ' was voted out! Role: ' || upper(coalesce(v_top_role, 'unknown')) || '.'
    end
  );
end;
$$;

revoke all on function public.imp_resolve_votes_internal(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 6. Snapshot Assembler (strictly excludes secret word & alive secret roles!)
-- ---------------------------------------------------------------------

create or replace function public.imp_room_snapshot_json(p_room_id uuid, p_viewer uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_room           public.imp_rooms%rowtype;
  v_players        jsonb;
  v_clues          jsonb;
  v_messages       jsonb;
  v_host_hb        timestamptz;
  v_host_state     text;
  v_can_claim_host boolean := false;
begin
  select * into v_room from public.imp_rooms where id = p_room_id;
  if not found then
    return jsonb_build_object('error', 'Room not found.');
  end if;

  if not public.imp_is_room_member(p_room_id, p_viewer) then
    return jsonb_build_object('error', 'Join this room to view Imposter: Campus.');
  end if;

  select p.last_heartbeat_at, p.connection_state
    into v_host_hb, v_host_state
    from public.imp_room_players p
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
    'isEliminated', rp.is_eliminated,
    -- NEVER leak living players' roles before elimination or results
    'revealedRole', case
      when v_room.status = 'results' or rp.is_eliminated then rp.revealed_role
      else null
    end,
    'hasSubmittedClue', exists (
      select 1 from public.imp_clues c
       where c.room_id = p_room_id
         and c.match_no = v_room.match_no
         and c.round_no = v_room.current_round
         and c.user_id = rp.user_id
    ),
    'hasVoted', exists (
      select 1 from public.imp_votes v
       where v.room_id = p_room_id
         and v.match_no = v_room.match_no
         and v.round_no = v_room.current_round
         and v.voter_id = rp.user_id
    ),
    'xpEarned', rp.xp_earned,
    'isActive', rp.is_active,
    'connectionState', rp.connection_state,
    'lastHeartbeatAt', rp.last_heartbeat_at
  ) order by rp.seat_index asc, rp.joined_at asc), '[]'::jsonb)
  into v_players
  from public.imp_room_players rp
  where rp.room_id = p_room_id and rp.is_active = true;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id,
    'roundNo', c.round_no,
    'turnIndex', c.turn_index,
    'userId', c.user_id,
    'authorName', c.author_name,
    'clueText', c.clue_text,
    'createdAt', c.created_at
  ) order by c.round_no asc, c.turn_index asc, c.created_at asc), '[]'::jsonb)
  into v_clues
  from public.imp_clues c
  where c.room_id = p_room_id and c.match_no = v_room.match_no;

  select coalesce(jsonb_agg(item order by created_at asc), '[]'::jsonb)
  into v_messages
  from (
    select
      jsonb_build_object(
        'id', m.id,
        'roundNo', m.round_no,
        'userId', m.user_id,
        'authorName', m.author_name,
        'kind', m.kind,
        'message', m.message,
        'createdAt', m.created_at
      ) as item,
      m.created_at
    from public.imp_messages m
    where m.room_id = p_room_id and m.match_no = v_room.match_no
    order by m.created_at desc
    limit 80
  ) sub;

  return jsonb_build_object(
    'id', v_room.id,
    'code', v_room.code,
    'hostId', v_room.host_id,
    'visibility', v_room.visibility,
    'mode', v_room.mode,
    'status', v_room.status,
    'minPlayers', v_room.min_players,
    'maxPlayers', v_room.max_players,
    'imposterCountSetting', v_room.imposter_count_setting,
    'effectiveImposters', v_room.effective_imposters,
    'revealCategory', v_room.reveal_category,
    'finalGuessEnabled', v_room.final_guess_enabled,
    'clueTimeSec', v_room.clue_time_sec,
    'discussionTimeSec', v_room.discussion_time_sec,
    'voteTimeSec', v_room.vote_time_sec,
    'currentRound', v_room.current_round,
    'currentClueIndex', v_room.current_clue_index,
    'currentClueUserId', v_room.current_clue_user_id,
    'wordCategory', case when v_room.reveal_category or v_room.status = 'results' then v_room.word_category else null end,
    'eliminatedUserId', v_room.eliminated_user_id,
    'eliminatedRole', v_room.eliminated_role,
    'voteOutcome', v_room.vote_outcome,
    'voteTally', case when v_room.status in ('vote_reveal', 'final_guess', 'results') then v_room.vote_tally else '[]'::jsonb end,
    'finalGuessUserId', v_room.final_guess_user_id,
    'finalGuessText', v_room.final_guess_text,
    'revealedWord', case when v_room.status = 'results' then v_room.revealed_word else null end,
    'winnerSide', v_room.winner_side,
    'winReason', v_room.win_reason,
    'phaseStartedAt', v_room.phase_started_at,
    'phaseEndsAt', v_room.phase_ends_at,
    'xpAwarded', v_room.xp_awarded,
    'canClaimHost', v_can_claim_host,
    'matchNo', v_room.match_no,
    'eventSeq', v_room.event_seq,
    'serverNow', now(),
    'players', v_players,
    'clues', v_clues,
    'messages', v_messages
  );
end;
$$;

revoke all on function public.imp_room_snapshot_json(uuid, uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 7. Start Match & Role Assignment (Authoritative CSPRNG)
-- ---------------------------------------------------------------------

create or replace function public.imp_start_match_internal(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room        public.imp_rooms%rowtype;
  v_active_cnt  integer;
  v_imp_cnt     integer;
  v_word_row    public.imp_word_bank%rowtype;
  v_used        jsonb;
  v_rec         record;
  v_idx         integer := 0;
  v_now         timestamptz := now();
begin
  select * into v_room from public.imp_rooms where id = p_room_id for update;
  if not found or v_room.status <> 'lobby' then
    return jsonb_build_object('error', 'Room is not in lobby.');
  end if;

  select count(*)::integer into v_active_cnt
    from public.imp_room_players
   where room_id = p_room_id and is_active = true;

  if v_active_cnt < 4 then
    return jsonb_build_object('error', 'Need 4 to 10 players to start Imposter.');
  end if;

  v_imp_cnt := public.imp_safe_imposter_count(v_active_cnt, v_room.imposter_count_setting);

  select * into v_word_row
    from public.imp_word_bank w
   where w.is_active = true
     and (v_room.mode <> 'campus_chaos' or w.is_campus = true)
     and not (coalesce(v_room.used_words, '[]'::jsonb) ? lower(w.word))
   order by pg_catalog.gen_random_uuid()
   limit 1;

  if not found then
    select * into v_word_row
      from public.imp_word_bank w
     where w.is_active = true
       and (v_room.mode <> 'campus_chaos' or w.is_campus = true)
     order by pg_catalog.gen_random_uuid()
     limit 1;
    v_used := jsonb_build_array(lower(v_word_row.word));
  else
    v_used := coalesce(v_room.used_words, '[]'::jsonb) || jsonb_build_array(lower(v_word_row.word));
  end if;

  insert into public.imp_room_secrets (room_id, match_no, secret_word, normalized_word, word_category, updated_at)
  values (p_room_id, v_room.match_no, lower(v_word_row.word), v_word_row.normalized_word, v_word_row.category, v_now)
  on conflict (room_id) do update set
    match_no = excluded.match_no,
    secret_word = excluded.secret_word,
    normalized_word = excluded.normalized_word,
    word_category = excluded.word_category,
    updated_at = v_now;

  delete from public.imp_secret_roles where room_id = p_room_id;

  -- CSPRNG shuffle of active players to assign exact v_imp_cnt Imposters
  for v_rec in
    select user_id
      from public.imp_room_players
     where room_id = p_room_id and is_active = true
     order by pg_catalog.gen_random_uuid()
  loop
    v_idx := v_idx + 1;
    insert into public.imp_secret_roles (room_id, user_id, role, is_eliminated, final_guess_used)
    values (p_room_id, v_rec.user_id, case when v_idx <= v_imp_cnt then 'imposter' else 'crew' end, false, false);
  end loop;

  update public.imp_room_players
     set is_eliminated = false,
         revealed_role = null,
         xp_earned = 0
   where room_id = p_room_id;

  update public.imp_rooms
     set status = 'role_reveal',
         effective_imposters = v_imp_cnt,
         current_round = 1,
         word_category = v_word_row.category,
         used_words = v_used,
         eliminated_user_id = null,
         eliminated_role = null,
         vote_outcome = null,
         vote_tally = '[]'::jsonb,
         final_guess_user_id = null,
         final_guess_text = null,
         revealed_word = null,
         winner_side = null,
         win_reason = null,
         xp_awarded = false,
         phase_started_at = v_now,
         phase_ends_at = v_now + interval '7 seconds',
         event_seq = event_seq + 1,
         last_activity_at = v_now,
         expires_at = greatest(expires_at, v_now + interval '4 hours')
   where id = p_room_id;

  insert into public.imp_messages (room_id, match_no, round_no, user_id, author_name, kind, message)
  values (
    p_room_id,
    v_room.match_no,
    1,
    null,
    'Briefing',
    'system',
    'Roles assigned! ' || v_imp_cnt || ' Imposter' || (case when v_imp_cnt > 1 then 's among' else ' among' end) || ' ' || v_active_cnt || ' players.'
  );

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.imp_start_match_internal(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 8. Public Authenticated RPCs
-- ---------------------------------------------------------------------

create or replace function public.imp_create_room(
  p_visibility             text default 'private',
  p_mode                   text default 'classic',
  p_imposter_count_setting integer default 0,
  p_reveal_category        boolean default true,
  p_final_guess_enabled    boolean default true,
  p_clue_time_sec          integer default 35,
  p_discussion_time_sec    integer default 45,
  p_vote_time_sec          integer default 30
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
  v_mode    text := case when p_mode in ('classic', 'campus_chaos', 'quick_match') then p_mode else 'classic' end;
  v_imp_set integer := greatest(0, least(2, coalesce(p_imposter_count_setting, 0)));
  v_clue_s  integer := case when p_clue_time_sec in (25, 35, 45) then p_clue_time_sec else 35 end;
  v_disc_s  integer := case when p_discussion_time_sec in (30, 45, 60, 90) then p_discussion_time_sec else 45 end;
  v_vote_s  integer := case when p_vote_time_sec in (20, 30, 45) then p_vote_time_sec else 30 end;
  v_code    text;
  v_room_id uuid;
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in to host Imposter: Campus.');
  end if;
  if not public.account_can_write(v_user) then
    return jsonb_build_object('error', 'Your account cannot create game rooms right now.');
  end if;
  if not public.imp_rate_limit_check_and_hit(v_user, 'create_room', 8, 60, 30) then
    return jsonb_build_object('error', 'Too many rooms created quickly — wait a moment.');
  end if;

  select * into v_prof from public.profiles where id = v_user;
  if not found then
    return jsonb_build_object('error', 'Profile not ready yet.');
  end if;

  if v_mode = 'quick_match' then
    v_vis := 'public';
  end if;

  update public.imp_room_players
     set is_active = false, connection_state = 'disconnected'
   where user_id = v_user and is_active = true;

  v_code := public.imp_generate_room_code();

  insert into public.imp_rooms (
    code, host_id, visibility, mode, imposter_count_setting, reveal_category,
    final_guess_enabled, clue_time_sec, discussion_time_sec, vote_time_sec
  ) values (
    v_code, v_user, v_vis, v_mode, v_imp_set, coalesce(p_reveal_category, true),
    coalesce(p_final_guess_enabled, true), v_clue_s, v_disc_s, v_vote_s
  ) returning id into v_room_id;

  insert into public.imp_room_players (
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

  return public.imp_room_snapshot_json(v_room_id, v_user);
end;
$$;

revoke all on function public.imp_create_room(text, text, integer, boolean, boolean, integer, integer, integer) from public, anon;
grant execute on function public.imp_create_room(text, text, integer, boolean, boolean, integer, integer, integer) to authenticated;

create or replace function public.imp_join_room(
  p_code    text default null,
  p_room_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user           uuid := auth.uid();
  v_prof           public.profiles%rowtype;
  v_room           public.imp_rooms%rowtype;
  v_clean          text := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  v_joined_by_code boolean := false;
  v_active         integer;
  v_max_seat       integer;
  v_existing       public.imp_room_players%rowtype;
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in to join Imposter: Campus.');
  end if;
  if not public.account_can_write(v_user) then
    return jsonb_build_object('error', 'Your account cannot join rooms right now.');
  end if;
  if not public.imp_rate_limit_check_and_hit(v_user, 'join_room', 20, 60, 15) then
    return jsonb_build_object('error', 'Too many join attempts — wait a moment.');
  end if;

  if p_room_id is not null then
    select * into v_room from public.imp_rooms where id = p_room_id for update;
    if found and char_length(v_clean) >= 6 and v_room.code = v_clean then
      v_joined_by_code := true;
    end if;
  elsif char_length(v_clean) >= 6 then
    select * into v_room from public.imp_rooms where code = v_clean for update;
    v_joined_by_code := true;
  else
    return jsonb_build_object('error', 'Enter a valid 7-character Imposter room code.');
  end if;

  if not found or v_room.status = 'expired' or v_room.expires_at <= now() then
    return jsonb_build_object('error', 'Room not found or expired.');
  end if;

  if exists (
    select 1
      from public.imp_room_players rp
      join public.user_blocks b
        on (b.blocker_id = v_user and b.blocked_id = rp.user_id)
        or (b.blocker_id = rp.user_id and b.blocked_id = v_user)
     where rp.room_id = v_room.id and rp.is_active = true
  ) then
    return jsonb_build_object('error', 'Cannot join this room due to privacy blocks.');
  end if;

  select * into v_existing
    from public.imp_room_players
   where room_id = v_room.id and user_id = v_user;

  if v_existing.id is not null and v_existing.is_kicked then
    return jsonb_build_object('error', 'You were removed from this room by the host.');
  end if;

  if not v_joined_by_code and (v_existing.id is null or not v_existing.is_active) then
    if v_room.visibility = 'private' then
      if not exists (
        select 1 from public.imp_room_invites i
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
    update public.imp_room_players
       set connection_state = 'online', last_heartbeat_at = now()
     where id = v_existing.id;
    return public.imp_room_snapshot_json(v_room.id, v_user);
  end if;

  if v_room.status <> 'lobby' then
    return jsonb_build_object('error', 'Match already in progress — wait for the next lobby.');
  end if;

  select count(*)::integer, coalesce(max(seat_index), 0)
    into v_active, v_max_seat
    from public.imp_room_players
   where room_id = v_room.id and is_active = true;

  if v_active >= v_room.max_players then
    return jsonb_build_object('error', 'Room is full (10/10 players).');
  end if;

  update public.imp_room_players
     set is_active = false, connection_state = 'disconnected'
   where user_id = v_user and is_active = true and room_id <> v_room.id;

  if v_existing.id is not null then
    update public.imp_room_players
       set is_active = true,
           display_name = coalesce(nullif(btrim(v_prof.display_name), ''), v_prof.username, 'Player'),
           username = v_prof.username,
           avatar_url = v_prof.avatar_url,
           is_ready = (v_room.mode = 'quick_match'),
           is_eliminated = false,
           revealed_role = null,
           connection_state = 'online',
           last_heartbeat_at = now()
     where id = v_existing.id;
  else
    insert into public.imp_room_players (
      room_id, user_id, display_name, username, avatar_url, seat_index, is_ready
    ) values (
      v_room.id,
      v_user,
      coalesce(nullif(btrim(v_prof.display_name), ''), v_prof.username, 'Player'),
      v_prof.username,
      v_prof.avatar_url,
      v_max_seat + 1,
      (v_room.mode = 'quick_match')
    );
  end if;

  update public.imp_room_invites
     set status = 'accepted'
   where room_id = v_room.id and invitee_id = v_user and status = 'pending';

  update public.imp_rooms
     set event_seq = event_seq + 1,
         last_activity_at = now(),
         expires_at = greatest(expires_at, now() + interval '4 hours')
   where id = v_room.id;

  -- Quick Match auto-starts as soon as minimum 4 players join
  if v_room.mode = 'quick_match' and (v_active + 1) >= 4 then
    perform public.imp_start_match_internal(v_room.id);
  end if;

  return public.imp_room_snapshot_json(v_room.id, v_user);
end;
$$;

revoke all on function public.imp_join_room(text, uuid) from public, anon;
grant execute on function public.imp_join_room(text, uuid) to authenticated;

create or replace function public.imp_find_quick_match(p_mode text default 'quick_match')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user    uuid := auth.uid();
  v_mode    text := case when p_mode in ('classic', 'campus_chaos', 'quick_match') then p_mode else 'quick_match' end;
  v_room_id uuid;
  v_joined  jsonb;
  v_try     integer := 0;
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in to matchmake.');
  end if;
  if not public.account_can_write(v_user) then
    return jsonb_build_object('error', 'Your account cannot matchmake right now.');
  end if;
  if not public.imp_rate_limit_check_and_hit(v_user, 'find_public', 12, 60, 15) then
    return jsonb_build_object('error', 'Matchmaking too fast — wait a moment.');
  end if;

  while v_try < 3 loop
    v_try := v_try + 1;
    v_room_id := null;

    select r.id into v_room_id
      from public.imp_rooms r
     where r.visibility = 'public'
       and r.status = 'lobby'
       and (v_mode <> 'quick_match' or r.mode = 'quick_match')
       and r.expires_at > now()
       and r.last_activity_at > now() - interval '15 minutes'
       and not exists (
         select 1 from public.imp_room_players rp
          where rp.room_id = r.id and rp.user_id = v_user and rp.is_kicked = true
       )
       and not exists (
         select 1
           from public.imp_room_players rp
           join public.user_blocks b
             on (b.blocker_id = v_user and b.blocked_id = rp.user_id)
             or (b.blocker_id = rp.user_id and b.blocked_id = v_user)
          where rp.room_id = r.id and rp.is_active = true
       )
       and (
         select count(*) from public.imp_room_players rp
          where rp.room_id = r.id and rp.is_active = true
       ) < r.max_players
     order by
       (select count(*) from public.imp_room_players rp where rp.room_id = r.id and rp.is_active = true) desc,
       r.created_at asc
     limit 1
     for update of r skip locked;

    exit when v_room_id is null;
    v_joined := public.imp_join_room(null, v_room_id);
    if coalesce(v_joined ->> 'error', '') = '' then
      return v_joined;
    end if;
  end loop;

  return public.imp_create_room('public', v_mode, 0, true, true, 35, 45, 30);
end;
$$;

revoke all on function public.imp_find_quick_match(text) from public, anon;
grant execute on function public.imp_find_quick_match(text) to authenticated;

create or replace function public.imp_get_room_snapshot(p_room_id uuid)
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
  return public.imp_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.imp_get_room_snapshot(uuid) from public, anon;
grant execute on function public.imp_get_room_snapshot(uuid) to authenticated;

-- Strictly isolated per-player secret role & word accessor
create or replace function public.imp_get_my_secret(p_room_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user       uuid := auth.uid();
  v_room       public.imp_rooms%rowtype;
  v_role       public.imp_secret_roles%rowtype;
  v_secret     public.imp_room_secrets%rowtype;
  v_teammates  jsonb := '[]'::jsonb;
begin
  if v_user is null or not public.imp_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('myRole', null, 'secretWord', null);
  end if;

  select * into v_room from public.imp_rooms where id = p_room_id;
  if not found or v_room.status = 'lobby' then
    return jsonb_build_object('myRole', null, 'secretWord', null);
  end if;

  select * into v_role
    from public.imp_secret_roles
   where room_id = p_room_id and user_id = v_user;
  if not found then
    return jsonb_build_object('myRole', null, 'secretWord', null);
  end if;

  select * into v_secret from public.imp_room_secrets where room_id = p_room_id;

  if v_role.role = 'imposter' then
    select coalesce(jsonb_agg(jsonb_build_object(
      'userId', sr.user_id,
      'displayName', rp.display_name
    )), '[]'::jsonb)
    into v_teammates
    from public.imp_secret_roles sr
    join public.imp_room_players rp
      on rp.room_id = p_room_id and rp.user_id = sr.user_id and rp.is_active = true
    where sr.room_id = p_room_id
      and sr.role = 'imposter'
      and sr.user_id <> v_user;

    -- CRITICAL: Imposter NEVER receives secretWord before results!
    return jsonb_build_object(
      'matchNo', v_room.match_no,
      'myRole', 'imposter',
      'secretWord', case when v_room.status = 'results' then v_room.revealed_word else null end,
      'wordCategory', case when v_room.reveal_category or v_room.status = 'results' then v_room.word_category else null end,
      'teammates', v_teammates
    );
  end if;

  return jsonb_build_object(
    'matchNo', v_room.match_no,
    'myRole', 'crew',
    'secretWord', coalesce(v_secret.secret_word, v_room.revealed_word),
    'wordCategory', coalesce(v_secret.word_category, v_room.word_category),
    'teammates', '[]'::jsonb
  );
end;
$$;

revoke all on function public.imp_get_my_secret(uuid) from public, anon;
grant execute on function public.imp_get_my_secret(uuid) to authenticated;

create or replace function public.imp_list_public_lobbies()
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
        'mode', r.mode,
        'playerCount', (
          select count(*)::integer from public.imp_room_players rp
           where rp.room_id = r.id and rp.is_active = true
        ),
        'maxPlayers', r.max_players
      ) order by r.last_activity_at desc), '[]'::jsonb)
    )
    from public.imp_rooms r
    join public.profiles hp on hp.id = r.host_id
    where r.visibility = 'public'
      and r.status = 'lobby'
      and r.expires_at > now()
      and r.last_activity_at > now() - interval '20 minutes'
      and not exists (
        select 1 from public.imp_room_players rp
         where rp.room_id = r.id and rp.user_id = v_user and rp.is_kicked = true
      )
      and not exists (
        select 1
          from public.imp_room_players rp
          join public.user_blocks b
            on (b.blocker_id = v_user and b.blocked_id = rp.user_id)
            or (b.blocker_id = rp.user_id and b.blocked_id = v_user)
         where rp.room_id = r.id and rp.is_active = true
      )
      and (
        select count(*) from public.imp_room_players rp
         where rp.room_id = r.id and rp.is_active = true
      ) between 1 and (r.max_players - 1)
    limit 16
  );
end;
$$;

revoke all on function public.imp_list_public_lobbies() from public, anon;
grant execute on function public.imp_list_public_lobbies() to authenticated;

create or replace function public.imp_list_invitable_friends(p_room_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
begin
  if v_user is null or not public.imp_is_room_member(p_room_id, v_user) then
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
          select 1 from public.imp_room_invites i
           where i.room_id = p_room_id and i.invitee_id = p.id and i.status = 'pending' and i.expires_at > now()
        ),
        'inRoom', exists (
          select 1 from public.imp_room_players rp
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

revoke all on function public.imp_list_invitable_friends(uuid) from public, anon;
grant execute on function public.imp_list_invitable_friends(uuid) to authenticated;

create or replace function public.imp_invite_friends(p_room_id uuid, p_friend_ids uuid[])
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
  if v_user is null or not public.imp_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'Join the room before sending invites.');
  end if;
  if not public.imp_rate_limit_check_and_hit(v_user, 'invite_friends', 15, 60, 20) then
    return jsonb_build_object('error', 'Sending invites too fast — wait a moment.');
  end if;

  select (host_id = v_user) into v_is_host from public.imp_rooms where id = p_room_id;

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
      select 1 from public.imp_room_players rp
       where rp.room_id = p_room_id and rp.user_id = v_fid and rp.is_kicked = true
    ) then
      continue;
    end if;
    if v_is_host then
      update public.imp_room_players set is_kicked = false
       where room_id = p_room_id and user_id = v_fid and is_kicked = true;
    end if;
    insert into public.imp_room_invites (room_id, inviter_id, invitee_id, status, expires_at)
    values (p_room_id, v_user, v_fid, 'pending', now() + interval '4 hours')
    on conflict (room_id, invitee_id) do update set
      inviter_id = excluded.inviter_id,
      status = 'pending',
      expires_at = excluded.expires_at;
    v_sent := v_sent + 1;
    exit when v_sent >= 10;
  end loop;

  return jsonb_build_object('ok', true, 'sent', v_sent);
end;
$$;

revoke all on function public.imp_invite_friends(uuid, uuid[]) from public, anon;
grant execute on function public.imp_invite_friends(uuid, uuid[]) to authenticated;

create or replace function public.imp_list_my_invites()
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
        'mode', r.mode,
        'playerCount', (select count(*)::integer from public.imp_room_players rp where rp.room_id = r.id and rp.is_active = true),
        'maxPlayers', r.max_players
      ) order by i.created_at desc), '[]'::jsonb)
    )
    from public.imp_room_invites i
    join public.imp_rooms r on r.id = i.room_id
    join public.profiles ip on ip.id = i.inviter_id
    where i.invitee_id = v_user
      and i.status = 'pending'
      and i.expires_at > now()
      and r.status = 'lobby'
      and r.expires_at > now()
  );
end;
$$;

revoke all on function public.imp_list_my_invites() from public, anon;
grant execute on function public.imp_list_my_invites() to authenticated;

create or replace function public.imp_respond_invite(p_invite_id uuid, p_accept boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_inv  public.imp_room_invites%rowtype;
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in.');
  end if;
  select * into v_inv from public.imp_room_invites where id = p_invite_id and invitee_id = v_user for update;
  if not found or v_inv.status <> 'pending' then
    return jsonb_build_object('error', 'Invite unavailable or expired.');
  end if;
  if not p_accept then
    update public.imp_room_invites set status = 'declined' where id = p_invite_id;
    return jsonb_build_object('ok', true);
  end if;
  return public.imp_join_room(null, v_inv.room_id);
end;
$$;

revoke all on function public.imp_respond_invite(uuid, boolean) from public, anon;
grant execute on function public.imp_respond_invite(uuid, boolean) to authenticated;

create or replace function public.imp_set_ready(p_room_id uuid, p_ready boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
begin
  if v_user is null or not public.imp_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'Join room first.');
  end if;
  update public.imp_room_players
     set is_ready = coalesce(p_ready, true),
         connection_state = 'online',
         last_heartbeat_at = now()
   where room_id = p_room_id and user_id = v_user and is_active = true;

  update public.imp_rooms
     set event_seq = event_seq + 1, last_activity_at = now()
   where id = p_room_id;

  return public.imp_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.imp_set_ready(uuid, boolean) from public, anon;
grant execute on function public.imp_set_ready(uuid, boolean) to authenticated;

create or replace function public.imp_update_settings(
  p_room_id                uuid,
  p_mode                   text,
  p_visibility             text,
  p_imposter_count_setting integer,
  p_reveal_category        boolean,
  p_final_guess_enabled    boolean,
  p_clue_time_sec          integer,
  p_discussion_time_sec    integer,
  p_vote_time_sec          integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_room public.imp_rooms%rowtype;
begin
  select * into v_room from public.imp_rooms where id = p_room_id for update;
  if not found or v_room.host_id <> v_user then
    return jsonb_build_object('error', 'Only the host can change lobby settings.');
  end if;
  if v_room.status <> 'lobby' then
    return jsonb_build_object('error', 'Settings can only be edited in lobby.');
  end if;

  update public.imp_rooms
     set mode = case when p_mode in ('classic', 'campus_chaos', 'quick_match') then p_mode else mode end,
         visibility = case when p_visibility in ('public', 'friends', 'private') then p_visibility else visibility end,
         imposter_count_setting = greatest(0, least(2, coalesce(p_imposter_count_setting, imposter_count_setting))),
         reveal_category = coalesce(p_reveal_category, reveal_category),
         final_guess_enabled = coalesce(p_final_guess_enabled, final_guess_enabled),
         clue_time_sec = case when p_clue_time_sec in (25, 35, 45) then p_clue_time_sec else clue_time_sec end,
         discussion_time_sec = case when p_discussion_time_sec in (30, 45, 60, 90) then p_discussion_time_sec else discussion_time_sec end,
         vote_time_sec = case when p_vote_time_sec in (20, 30, 45) then p_vote_time_sec else vote_time_sec end,
         event_seq = event_seq + 1,
         last_activity_at = now()
   where id = p_room_id;

  return public.imp_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.imp_update_settings(uuid, text, text, integer, boolean, boolean, integer, integer, integer) from public, anon;
grant execute on function public.imp_update_settings(uuid, text, text, integer, boolean, boolean, integer, integer, integer) to authenticated;

create or replace function public.imp_start_match(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user       uuid := auth.uid();
  v_room       public.imp_rooms%rowtype;
  v_not_ready  integer;
  v_res        jsonb;
begin
  select * into v_room from public.imp_rooms where id = p_room_id for update;
  if not found or v_room.host_id <> v_user then
    return jsonb_build_object('error', 'Only the room host can start the match.');
  end if;

  select count(*)::integer into v_not_ready
    from public.imp_room_players
   where room_id = p_room_id
     and is_active = true
     and user_id <> v_room.host_id
     and is_ready = false;

  if v_not_ready > 0 then
    return jsonb_build_object('error', 'Waiting for all players to tap Ready.');
  end if;

  v_res := public.imp_start_match_internal(p_room_id);
  if coalesce(v_res ->> 'error', '') <> '' then
    return v_res;
  end if;

  return public.imp_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.imp_start_match(uuid) from public, anon;
grant execute on function public.imp_start_match(uuid) to authenticated;

create or replace function public.imp_submit_clue(p_room_id uuid, p_clue text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user      uuid := auth.uid();
  v_room      public.imp_rooms%rowtype;
  v_player    public.imp_room_players%rowtype;
  v_secret    public.imp_room_secrets%rowtype;
  v_role      text;
  v_clean     text := left(regexp_replace(btrim(coalesce(p_clue, '')), '[\x00-\x1F\x7F]+', '', 'g'), 48);
begin
  if v_user is null or not public.imp_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'You are not in this room.');
  end if;
  if char_length(v_clean) = 0 then
    return jsonb_build_object('error', 'Enter a short clue first.');
  end if;
  if not public.imp_rate_limit_check_and_hit(v_user, 'clue', 10, 20, 10) then
    return jsonb_build_object('error', 'Clue rate limit reached — wait a moment.');
  end if;

  select * into v_room from public.imp_rooms where id = p_room_id for update;
  if not found or v_room.status <> 'clue_round' then
    return jsonb_build_object('error', 'Not in clue phase.');
  end if;
  if v_room.current_clue_user_id <> v_user then
    return jsonb_build_object('error', 'Wait for your clue turn.');
  end if;

  select * into v_player
    from public.imp_room_players
   where room_id = p_room_id and user_id = v_user and is_active = true and is_eliminated = false;
  if not found then
    return jsonb_build_object('error', 'Eliminated players cannot submit clues.');
  end if;

  if exists (
    select 1 from public.imp_clues
     where room_id = p_room_id and match_no = v_room.match_no and round_no = v_room.current_round and user_id = v_user
  ) then
    return jsonb_build_object('error', 'You already submitted a clue this round.');
  end if;

  select role into v_role from public.imp_secret_roles where room_id = p_room_id and user_id = v_user;
  select * into v_secret from public.imp_room_secrets where room_id = p_room_id;

  -- Prevent accidental literal secret word paste by Crewmates without revealing it to Imposters
  if v_role = 'crew' and v_secret.normalized_word is not null
     and public.imp_normalize_text(v_clean) = v_secret.normalized_word then
    return jsonb_build_object('error', 'Do not use the exact secret word as your clue!');
  end if;

  insert into public.imp_clues (room_id, match_no, round_no, turn_index, user_id, author_name, clue_text)
  values (p_room_id, v_room.match_no, v_room.current_round, v_room.current_clue_index, v_user, v_player.display_name, v_clean);

  update public.imp_room_players
     set last_heartbeat_at = now(), connection_state = 'online'
   where id = v_player.id;

  perform public.imp_advance_clue_turn_internal(p_room_id);

  return public.imp_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.imp_submit_clue(uuid, text) from public, anon;
grant execute on function public.imp_submit_clue(uuid, text) to authenticated;

create or replace function public.imp_send_chat(p_room_id uuid, p_message text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user   uuid := auth.uid();
  v_room   public.imp_rooms%rowtype;
  v_player public.imp_room_players%rowtype;
  v_clean  text := left(regexp_replace(btrim(coalesce(p_message, '')), '[\x00-\x1F\x7F]+', '', 'g'), 160);
begin
  if v_user is null or not public.imp_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'Join room first.');
  end if;
  if char_length(v_clean) = 0 then
    return jsonb_build_object('error', 'Enter a message first.');
  end if;
  if not public.imp_rate_limit_check_and_hit(v_user, 'chat', 15, 15, 8) then
    return jsonb_build_object('error', 'Slow down a moment before chatting again.');
  end if;

  select * into v_room from public.imp_rooms where id = p_room_id for update;
  if not found or v_room.status not in ('discussion', 'voting') then
    return jsonb_build_object('error', 'Discussion chat opens after clues finish.');
  end if;

  select * into v_player
    from public.imp_room_players
   where room_id = p_room_id and user_id = v_user and is_active = true and is_eliminated = false;
  if not found then
    return jsonb_build_object('error', 'Eliminated players watch quietly until the match ends.');
  end if;

  insert into public.imp_messages (room_id, match_no, round_no, user_id, author_name, kind, message)
  values (p_room_id, v_room.match_no, v_room.current_round, v_user, v_player.display_name, 'chat', v_clean);

  update public.imp_rooms
     set event_seq = event_seq + 1, last_activity_at = now()
   where id = p_room_id;

  return public.imp_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.imp_send_chat(uuid, text) from public, anon;
grant execute on function public.imp_send_chat(uuid, text) to authenticated;

create or replace function public.imp_submit_vote(p_room_id uuid, p_target_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user            uuid := auth.uid();
  v_room            public.imp_rooms%rowtype;
  v_voter           public.imp_room_players%rowtype;
  v_target          public.imp_room_players%rowtype;
  v_alive_voters    integer := 0;
  v_cast_cnt        integer := 0;
  v_now             timestamptz := now();
begin
  if v_user is null or not public.imp_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'You are not active in this room.');
  end if;
  if p_target_user_id is null or p_target_user_id = v_user then
    return jsonb_build_object('error', 'You cannot vote for yourself.');
  end if;
  if not public.imp_rate_limit_check_and_hit(v_user, 'vote', 12, 20, 8) then
    return jsonb_build_object('error', 'Voting rate limit reached.');
  end if;

  select * into v_room from public.imp_rooms where id = p_room_id for update;
  if not found or v_room.status <> 'voting' then
    return jsonb_build_object('error', 'Voting is closed.');
  end if;
  if v_room.phase_ends_at is null or v_now >= v_room.phase_ends_at then
    return jsonb_build_object('error', 'Voting deadline has passed.');
  end if;

  select * into v_voter
    from public.imp_room_players
   where room_id = p_room_id and user_id = v_user and is_active = true and is_eliminated = false;
  if not found then
    return jsonb_build_object('error', 'Only living players may vote.');
  end if;

  select * into v_target
    from public.imp_room_players
   where room_id = p_room_id
     and user_id = p_target_user_id
     and is_active = true
     and is_eliminated = false
     and connection_state <> 'disconnected';
  if not found then
    return jsonb_build_object('error', 'Cannot vote for disconnected or eliminated players.');
  end if;

  insert into public.imp_votes (room_id, match_no, round_no, voter_id, target_id, updated_at)
  values (p_room_id, v_room.match_no, v_room.current_round, v_user, p_target_user_id, v_now)
  on conflict (room_id, match_no, round_no, voter_id) do update set
    target_id = excluded.target_id,
    updated_at = v_now;

  update public.imp_room_players
     set last_heartbeat_at = v_now, connection_state = 'online'
   where id = v_voter.id;

  select count(*)::integer into v_alive_voters
    from public.imp_room_players
   where room_id = p_room_id
     and is_active = true
     and is_eliminated = false
     and connection_state <> 'disconnected';

  select count(*)::integer into v_cast_cnt
    from public.imp_votes v
    join public.imp_room_players rp
      on rp.room_id = p_room_id and rp.user_id = v.voter_id and rp.is_active = true and rp.is_eliminated = false
   where v.room_id = p_room_id
     and v.match_no = v_room.match_no
     and v.round_no = v_room.current_round;

  if v_cast_cnt >= v_alive_voters then
    perform public.imp_resolve_votes_internal(p_room_id);
  else
    update public.imp_rooms
       set event_seq = event_seq + 1, last_activity_at = v_now
     where id = p_room_id;
  end if;

  return public.imp_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.imp_submit_vote(uuid, uuid) from public, anon;
grant execute on function public.imp_submit_vote(uuid, uuid) to authenticated;

-- Last-Imposter final guess mechanic (strictly server validated)
create or replace function public.imp_submit_final_guess(p_room_id uuid, p_word_guess text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user   uuid := auth.uid();
  v_room   public.imp_rooms%rowtype;
  v_secret public.imp_room_secrets%rowtype;
  v_role   public.imp_secret_roles%rowtype;
  v_clean  text := left(regexp_replace(btrim(coalesce(p_word_guess, '')), '[\x00-\x1F\x7F]+', '', 'g'), 64);
  v_norm   text;
begin
  if v_user is null or not public.imp_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'Join room first.');
  end if;
  if not public.imp_rate_limit_check_and_hit(v_user, 'final_guess', 3, 30, 30) then
    return jsonb_build_object('error', 'Final guess rate limit reached.');
  end if;

  select * into v_room from public.imp_rooms where id = p_room_id for update;
  if not found or v_room.status <> 'final_guess' then
    return jsonb_build_object('error', 'Final guess window is closed.');
  end if;
  if v_room.final_guess_user_id <> v_user then
    return jsonb_build_object('error', 'Only the caught last Imposter can submit the final guess.');
  end if;

  select * into v_role from public.imp_secret_roles where room_id = p_room_id and user_id = v_user for update;
  if not found or v_role.role <> 'imposter' or v_role.final_guess_used then
    return jsonb_build_object('error', 'Final guess already used.');
  end if;

  update public.imp_secret_roles set final_guess_used = true where room_id = p_room_id and user_id = v_user;
  update public.imp_rooms set final_guess_text = v_clean where id = p_room_id;

  select * into v_secret from public.imp_room_secrets where room_id = p_room_id;
  v_norm := public.imp_normalize_text(v_clean);

  if v_secret.normalized_word is not null and v_norm = v_secret.normalized_word then
    perform public.imp_finalize_match_internal(p_room_id, 'imposters', 'Last Imposter guessed "' || upper(v_secret.secret_word) || '" cleanly!');
  else
    perform public.imp_finalize_match_internal(p_room_id, 'crew', 'Last Imposter missed the secret word.');
  end if;

  return public.imp_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.imp_submit_final_guess(uuid, text) from public, anon;
grant execute on function public.imp_submit_final_guess(uuid, text) to authenticated;

-- Authoritative State Ticker: heartbeats, disconnect failover, clue/discussion/vote/reveal advancement
create or replace function public.imp_tick_room(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user        uuid := auth.uid();
  v_room        public.imp_rooms%rowtype;
  v_now         timestamptz := now();
  v_next_host   uuid;
  v_win         text;
  v_active_cnt  integer;
begin
  if v_user is null or not public.imp_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'Join room first.');
  end if;

  select * into v_room from public.imp_rooms where id = p_room_id for update;
  if not found then
    return jsonb_build_object('error', 'Room not found.');
  end if;

  update public.imp_room_players
     set last_heartbeat_at = v_now, connection_state = 'online'
   where room_id = p_room_id and user_id = v_user and is_active = true;

  update public.imp_room_players
     set connection_state = case
       when last_heartbeat_at < v_now - interval '55 seconds' then 'disconnected'
       when last_heartbeat_at < v_now - interval '25 seconds' then 'reconnecting'
       else 'online'
     end
   where room_id = p_room_id and is_active = true and user_id <> v_user;

  -- Host failover when host leaves or goes >55s offline
  if exists (
    select 1 from public.imp_room_players
     where room_id = p_room_id and user_id = v_room.host_id
       and (is_active = false or connection_state = 'disconnected')
  ) or not exists (
    select 1 from public.imp_room_players
     where room_id = p_room_id and user_id = v_room.host_id and is_active = true
  ) then
    select user_id into v_next_host
      from public.imp_room_players
     where room_id = p_room_id and is_active = true and connection_state <> 'disconnected'
     order by seat_index asc, joined_at asc
     limit 1;
    if v_next_host is not null and v_next_host <> v_room.host_id then
      update public.imp_rooms
         set host_id = v_next_host, event_seq = event_seq + 1
       where id = p_room_id
       returning * into v_room;
    end if;
  end if;

  -- Active match disconnect parity checks
  if v_room.status in ('role_reveal', 'clue_round', 'discussion', 'voting') then
    select count(*)::integer into v_active_cnt
      from public.imp_room_players
     where room_id = p_room_id and is_active = true and connection_state <> 'disconnected';
    if v_active_cnt < 3 then
      perform public.imp_finalize_match_internal(p_room_id, 'aborted', 'Match ended because players disconnected.');
      return public.imp_room_snapshot_json(p_room_id, v_user);
    end if;

    v_win := public.imp_check_win_condition_internal(p_room_id);
    if v_win is not null then
      perform public.imp_finalize_match_internal(
        p_room_id,
        v_win,
        case when v_win = 'crew' then 'All Imposters left or disconnected.' else 'Imposters reached voting parity.' end
      );
      return public.imp_room_snapshot_json(p_room_id, v_user);
    end if;
  end if;

  if v_room.status = 'role_reveal' and v_room.phase_ends_at is not null and v_now >= v_room.phase_ends_at then
    perform public.imp_begin_clue_round_internal(p_room_id, 1);

  elsif v_room.status = 'clue_round' then
    if not exists (
      select 1 from public.imp_room_players
       where room_id = p_room_id
         and user_id = v_room.current_clue_user_id
         and is_active = true
         and is_eliminated = false
         and connection_state <> 'disconnected'
    ) or (v_room.phase_ends_at is not null and v_now >= v_room.phase_ends_at) then
      perform public.imp_advance_clue_turn_internal(p_room_id);
    end if;

  elsif v_room.status = 'discussion' and v_room.phase_ends_at is not null and v_now >= v_room.phase_ends_at then
    update public.imp_rooms
       set status = 'voting',
           phase_started_at = v_now,
           phase_ends_at = v_now + make_interval(secs => v_room.vote_time_sec),
           event_seq = event_seq + 1,
           last_activity_at = v_now
     where id = p_room_id;

  elsif v_room.status = 'voting' and v_room.phase_ends_at is not null and v_now >= v_room.phase_ends_at then
    perform public.imp_resolve_votes_internal(p_room_id);

  elsif v_room.status = 'vote_reveal' and v_room.phase_ends_at is not null and v_now >= v_room.phase_ends_at then
    v_win := public.imp_check_win_condition_internal(p_room_id);
    if v_win = 'crew' then
      -- Last Imposter was eliminated -> optional final guess chance if enabled
      if v_room.final_guess_enabled
         and v_room.vote_outcome = 'eliminated'
         and v_room.eliminated_role = 'imposter'
         and v_room.eliminated_user_id is not null
         and exists (
           select 1 from public.imp_room_players
            where room_id = p_room_id and user_id = v_room.eliminated_user_id
              and is_active = true and connection_state <> 'disconnected'
         ) then
        update public.imp_rooms
           set status = 'final_guess',
               final_guess_user_id = v_room.eliminated_user_id,
               phase_started_at = v_now,
               phase_ends_at = v_now + interval '20 seconds',
               event_seq = event_seq + 1,
               last_activity_at = v_now
         where id = p_room_id;
      else
        perform public.imp_finalize_match_internal(p_room_id, 'crew', 'All Imposters were discovered!');
      end if;
    elsif v_win = 'imposters' then
      perform public.imp_finalize_match_internal(p_room_id, 'imposters', 'Imposters reached voting parity!');
    elsif v_room.current_round >= 6 then
      perform public.imp_finalize_match_internal(p_room_id, 'imposters', 'Imposters survived all 6 clue rounds!');
    else
      perform public.imp_begin_clue_round_internal(p_room_id, v_room.current_round + 1);
    end if;

  elsif v_room.status = 'final_guess' and v_room.phase_ends_at is not null and v_now >= v_room.phase_ends_at then
    perform public.imp_finalize_match_internal(p_room_id, 'crew', 'Last Imposter ran out of time on the final guess!');
  end if;

  return public.imp_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.imp_tick_room(uuid) from public, anon;
grant execute on function public.imp_tick_room(uuid) to authenticated;

create or replace function public.imp_claim_host(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user    uuid := auth.uid();
  v_room    public.imp_rooms%rowtype;
  v_host_hb timestamptz;
begin
  if v_user is null or not public.imp_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'Not authorized.');
  end if;
  select * into v_room from public.imp_rooms where id = p_room_id for update;
  if not found or v_room.host_id = v_user then
    return public.imp_room_snapshot_json(p_room_id, v_user);
  end if;

  select last_heartbeat_at into v_host_hb
    from public.imp_room_players
   where room_id = p_room_id and user_id = v_room.host_id and is_active = true;

  if v_host_hb is null or v_host_hb < now() - interval '25 seconds' then
    update public.imp_rooms
       set host_id = v_user, event_seq = event_seq + 1, last_activity_at = now()
     where id = p_room_id;
  end if;

  return public.imp_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.imp_claim_host(uuid) from public, anon;
grant execute on function public.imp_claim_host(uuid) to authenticated;

create or replace function public.imp_rematch_room(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_room public.imp_rooms%rowtype;
begin
  select * into v_room from public.imp_rooms where id = p_room_id for update;
  if not found or v_room.host_id <> v_user then
    return jsonb_build_object('error', 'Only the host can start a rematch.');
  end if;
  if v_room.status <> 'results' then
    return jsonb_build_object('error', 'Rematch unlocks after results.');
  end if;

  delete from public.imp_room_secrets where room_id = p_room_id;
  delete from public.imp_secret_roles where room_id = p_room_id;

  update public.imp_room_players
     set is_eliminated = false,
         revealed_role = null,
         xp_earned = 0,
         is_ready = (user_id = v_user or v_room.mode = 'quick_match')
   where room_id = p_room_id and is_active = true;

  update public.imp_rooms
     set status = 'lobby',
         match_no = match_no + 1,
         current_round = 0,
         clue_order = '[]'::jsonb,
         current_clue_index = 0,
         current_clue_user_id = null,
         eliminated_user_id = null,
         eliminated_role = null,
         vote_outcome = null,
         vote_tally = '[]'::jsonb,
         final_guess_user_id = null,
         final_guess_text = null,
         revealed_word = null,
         winner_side = null,
         win_reason = null,
         phase_started_at = null,
         phase_ends_at = null,
         xp_awarded = false,
         event_seq = event_seq + 1,
         last_activity_at = now(),
         expires_at = greatest(expires_at, now() + interval '4 hours')
   where id = p_room_id;

  return public.imp_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.imp_rematch_room(uuid) from public, anon;
grant execute on function public.imp_rematch_room(uuid) to authenticated;

create or replace function public.imp_leave_or_kick(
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
  v_room      public.imp_rooms%rowtype;
  v_next_host uuid;
  v_rem       integer;
  v_win       text;
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in.');
  end if;
  select * into v_room from public.imp_rooms where id = p_room_id for update;
  if not found then
    return jsonb_build_object('ok', true, 'left', true);
  end if;
  if v_target <> v_user and v_room.host_id <> v_user then
    return jsonb_build_object('error', 'Only host can remove other players.');
  end if;

  update public.imp_room_players
     set is_active = false,
         is_kicked = is_kicked or (v_target <> v_user),
         connection_state = 'disconnected'
   where room_id = p_room_id and user_id = v_target;

  select count(*)::integer into v_rem
    from public.imp_room_players
   where room_id = p_room_id and is_active = true;

  if v_rem = 0 then
    delete from public.imp_room_secrets where room_id = p_room_id;
    delete from public.imp_secret_roles where room_id = p_room_id;
    update public.imp_rooms set status = 'expired', event_seq = event_seq + 1 where id = p_room_id;
    return jsonb_build_object('ok', true, 'left', true);
  end if;

  if v_room.host_id = v_target then
    select user_id into v_next_host
      from public.imp_room_players
     where room_id = p_room_id and is_active = true
     order by seat_index asc, joined_at asc
     limit 1;
    update public.imp_rooms set host_id = v_next_host where id = p_room_id;
  end if;

  if v_room.status in ('role_reveal', 'clue_round', 'discussion', 'voting', 'vote_reveal', 'final_guess') then
    if v_rem < 3 then
      perform public.imp_finalize_match_internal(p_room_id, 'aborted', 'Player left leaving fewer than 3 active players.');
    else
      v_win := public.imp_check_win_condition_internal(p_room_id);
      if v_win is not null then
        perform public.imp_finalize_match_internal(p_room_id, v_win, 'Player departure triggered win condition.');
      elsif v_room.status = 'clue_round' and v_room.current_clue_user_id = v_target then
        perform public.imp_advance_clue_turn_internal(p_room_id);
      elsif v_room.status = 'final_guess' and v_room.final_guess_user_id = v_target then
        perform public.imp_finalize_match_internal(p_room_id, 'crew', 'Caught Imposter left during final guess.');
      else
        update public.imp_rooms set event_seq = event_seq + 1, last_activity_at = now() where id = p_room_id;
      end if;
    end if;
  else
    update public.imp_rooms set event_seq = event_seq + 1, last_activity_at = now() where id = p_room_id;
  end if;

  if v_target = v_user then
    return jsonb_build_object('ok', true, 'left', true);
  end if;
  return public.imp_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.imp_leave_or_kick(uuid, uuid) from public, anon;
grant execute on function public.imp_leave_or_kick(uuid, uuid) to authenticated;

create or replace function public.imp_cleanup_expired_rooms()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cnt integer := 0;
begin
  with expired as (
    update public.imp_rooms
       set status = 'expired'
     where status <> 'expired'
       and expires_at <= now()
       and last_activity_at < now() - interval '30 minutes'
     returning id
  )
  select count(*)::integer into v_cnt from expired;

  delete from public.imp_room_secrets s
   where not exists (
     select 1 from public.imp_rooms r
      where r.id = s.room_id and r.status in ('role_reveal', 'clue_round', 'discussion', 'voting', 'vote_reveal', 'final_guess')
   );

  return v_cnt;
end;
$$;

revoke all on function public.imp_cleanup_expired_rooms() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'imp_cleanup_sweep';
    perform cron.schedule(
      'imp_cleanup_sweep',
      '*/15 * * * *',
      $cron$select public.imp_cleanup_expired_rooms()$cron$
    );
  end if;
exception
  when others then
    null;
end $$;

-- ---------------------------------------------------------------------
-- 9. Realtime Publication + REPLICA IDENTITY FULL
-- ---------------------------------------------------------------------

alter table public.imp_rooms        replica identity full;
alter table public.imp_room_players replica identity full;
alter table public.imp_room_invites replica identity full;
alter table public.imp_clues        replica identity full;
alter table public.imp_messages     replica identity full;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'imp_rooms') then
      alter publication supabase_realtime add table public.imp_rooms;
    end if;
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'imp_room_players') then
      alter publication supabase_realtime add table public.imp_room_players;
    end if;
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'imp_room_invites') then
      alter publication supabase_realtime add table public.imp_room_invites;
    end if;
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'imp_clues') then
      alter publication supabase_realtime add table public.imp_clues;
    end if;
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'imp_messages') then
      alter publication supabase_realtime add table public.imp_messages;
    end if;
  end if;
end $$;
