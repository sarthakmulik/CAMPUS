/* =====================================================================
   0097_truth_or_dare_core.sql — CAMPUS Truth or Dare Online Core
   ---------------------------------------------------------------------
   Implements an isolated `td_` multiplayer architecture for Truth or Dare:
   - Strictly additive schema: zero alterations to existing CAMPUS tables
     (only one non-destructive conditional row in public.game_catalog).
   - Security hardened per Phase 3A review:
     * Non-members cannot SELECT td_rooms, td_rounds, or td_custom_prompts.
     * Friend discovery & invites use scoped SECURITY DEFINER RPCs
       (zero room codes, prompts, or round history exposed pre-join).
     * Authoritative CSPRNG bottle spin + server-enforced spin duration
       (now() >= spin_started_at + spin_duration_ms).
     * Canonical lock hierarchy across every RPC:
       1. td_rate_limits -> 2. td_rooms -> 3. td_room_players
       -> 4. td_room_invites -> 5. td_custom_prompts -> 6. td_rounds -> 7. td_reports
     * supabase default-privilege defense (0066): explicit REVOKE ALL
       FROM PUBLIC, anon on every td_* table and function.
   ===================================================================== */

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------
-- 1. Core Tables (td_ Namespace)
-- ---------------------------------------------------------------------

create table if not exists public.td_categories (
  id         text primary key,
  title      text not null,
  subtitle   text not null,
  emoji      text not null,
  accent     text not null,
  sort_order integer not null,
  is_active  boolean not null default true
);

create table if not exists public.td_prompts (
  id          text primary key,
  category_id text not null references public.td_categories(id),
  prompt_type text not null check (prompt_type in ('truth', 'dare')),
  difficulty  text not null check (difficulty in ('easy', 'medium', 'hard')),
  prompt_text text not null check (char_length(btrim(prompt_text)) between 6 and 280),
  is_active   boolean not null default true,
  created_at  timestamptz not null default now()
);

create index if not exists td_prompts_pool_idx
  on public.td_prompts (category_id, prompt_type, difficulty)
  where is_active = true;

create table if not exists public.td_rooms (
  id                       uuid primary key default gen_random_uuid(),
  code                     text not null check (char_length(code) = 7),
  host_id                  uuid not null references public.profiles(id) on delete cascade,
  visibility               text not null default 'private' check (visibility in ('private', 'friends')),
  status                   text not null default 'lobby' check (status in ('lobby', 'setup', 'playing', 'completed', 'cancelled')),
  difficulty               text not null default 'medium' check (difficulty in ('easy', 'medium', 'hard')),
  selected_category_ids    text[] not null default array['funny_casual', 'friends_friendship'],
  allow_custom_prompts     boolean not null default true,
  max_players              integer not null default 12 check (max_players between 2 and 12),
  turn_timeout_sec         integer not null default 90 check (turn_timeout_sec between 30 and 300),
  current_spinner_id       uuid references public.profiles(id) on delete set null,
  last_selected_player_id  uuid references public.profiles(id) on delete set null,
  selected_player_id       uuid references public.profiles(id) on delete set null,
  bottle_angle_deg         double precision not null default 0,
  spin_started_at          timestamptz,
  spin_duration_ms         integer not null default 3600 check (spin_duration_ms between 2000 and 8000),
  phase_deadline_at        timestamptz,
  current_round_no         integer not null default 1,
  round_phase              text not null default 'idle' check (round_phase in ('idle', 'spinning', 'active_challenge', 'round_complete')),
  event_seq                bigint not null default 0,
  last_activity_at         timestamptz not null default now(),
  created_at               timestamptz not null default now(),
  expires_at               timestamptz not null default (now() + interval '4 hours')
);

create unique index if not exists td_rooms_active_code_uq
  on public.td_rooms (code)
  where status in ('lobby', 'setup', 'playing');

create index if not exists td_rooms_cleanup_idx
  on public.td_rooms (expires_at, last_activity_at)
  where status in ('lobby', 'setup', 'playing');

create index if not exists td_rooms_host_status_idx
  on public.td_rooms (host_id, status, created_at desc);

create table if not exists public.td_room_players (
  id                uuid primary key default gen_random_uuid(),
  room_id           uuid not null references public.td_rooms(id) on delete cascade,
  user_id           uuid not null references public.profiles(id) on delete cascade,
  seat_index        integer not null check (seat_index >= 0),
  is_ready          boolean not null default false,
  is_active         boolean not null default true,
  was_kicked        boolean not null default false,
  last_heartbeat_at timestamptz not null default now(),
  truths_done       integer not null default 0,
  dares_done        integer not null default 0,
  skips_used        integer not null default 0,
  joined_at         timestamptz not null default now(),
  unique (room_id, user_id)
);

create index if not exists td_room_players_active_idx
  on public.td_room_players (room_id, is_active, seat_index, joined_at);

create index if not exists td_room_players_user_idx
  on public.td_room_players (user_id, is_active, joined_at desc);

create table if not exists public.td_room_invites (
  id         uuid primary key default gen_random_uuid(),
  room_id    uuid not null references public.td_rooms(id) on delete cascade,
  inviter_id uuid not null references public.profiles(id) on delete cascade,
  invitee_id uuid not null references public.profiles(id) on delete cascade,
  status     text not null default 'pending' check (status in ('pending', 'accepted', 'declined', 'expired', 'revoked')),
  expires_at timestamptz not null default (now() + interval '4 hours'),
  created_at timestamptz not null default now(),
  unique (room_id, invitee_id)
);

create index if not exists td_room_invites_invitee_idx
  on public.td_room_invites (invitee_id, status, expires_at desc);

create table if not exists public.td_custom_prompts (
  id          uuid primary key default gen_random_uuid(),
  room_id     uuid not null references public.td_rooms(id) on delete cascade,
  author_id   uuid not null references public.profiles(id) on delete cascade,
  category_id text not null references public.td_categories(id),
  prompt_type text not null check (prompt_type in ('truth', 'dare')),
  difficulty  text not null check (difficulty in ('easy', 'medium', 'hard')),
  prompt_text text not null check (char_length(btrim(prompt_text)) between 6 and 220),
  status      text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  reviewed_by uuid references public.profiles(id) on delete set null,
  used_count  integer not null default 0,
  created_at  timestamptz not null default now()
);

create index if not exists td_custom_prompts_room_status_idx
  on public.td_custom_prompts (room_id, status, created_at desc);

create table if not exists public.td_rounds (
  id                   uuid primary key default gen_random_uuid(),
  room_id              uuid not null references public.td_rooms(id) on delete cascade,
  round_no             integer not null,
  spinner_user_id      uuid not null references public.profiles(id) on delete cascade,
  selected_user_id     uuid not null references public.profiles(id) on delete cascade,
  eligible_user_ids    uuid[] not null,
  target_angle_deg     double precision not null,
  chosen_type          text check (chosen_type in ('truth', 'dare')),
  prompt_id            text references public.td_prompts(id) on delete set null,
  custom_prompt_id     uuid references public.td_custom_prompts(id) on delete set null,
  prompt_text_snapshot text,
  category_id          text,
  difficulty           text check (difficulty in ('easy', 'medium', 'hard')),
  outcome              text not null default 'pending' check (outcome in ('pending', 'completed', 'skipped', 'timeout_skipped', 'cancelled')),
  started_at           timestamptz not null default now(),
  completed_at         timestamptz,
  unique (room_id, round_no)
);

create index if not exists td_rounds_room_round_idx
  on public.td_rounds (room_id, round_no desc);

create table if not exists public.td_reports (
  id               uuid primary key default gen_random_uuid(),
  room_id          uuid not null references public.td_rooms(id) on delete cascade,
  reporter_id      uuid not null references public.profiles(id) on delete cascade,
  report_type      text not null check (report_type in ('custom_prompt', 'player_behavior', 'room_behavior')),
  custom_prompt_id uuid references public.td_custom_prompts(id) on delete cascade,
  reported_user_id uuid references public.profiles(id) on delete cascade,
  reason           text not null check (char_length(btrim(reason)) between 3 and 300),
  created_at       timestamptz not null default now(),
  constraint td_reports_target_check check (
    (
      report_type = 'custom_prompt'
      and custom_prompt_id is not null
      and reported_user_id is null
    ) or (
      report_type = 'player_behavior'
      and reported_user_id is not null
      and custom_prompt_id is null
      and reported_user_id <> reporter_id
    ) or (
      report_type = 'room_behavior'
      and custom_prompt_id is null
      and reported_user_id is null
    )
  )
);

create unique index if not exists td_reports_uq_custom_prompt
  on public.td_reports (reporter_id, custom_prompt_id)
  where report_type = 'custom_prompt';

create unique index if not exists td_reports_uq_player_behavior
  on public.td_reports (reporter_id, room_id, reported_user_id)
  where report_type = 'player_behavior';

create unique index if not exists td_reports_uq_room_behavior
  on public.td_reports (reporter_id, room_id)
  where report_type = 'room_behavior';

create table if not exists public.td_rate_limits (
  user_id           uuid not null references public.profiles(id) on delete cascade,
  action_key        text not null,
  window_started_at timestamptz not null default now(),
  attempt_count     integer not null default 0,
  locked_until      timestamptz,
  primary key (user_id, action_key)
);

-- ---------------------------------------------------------------------
-- 2. Table Privileges & Non-Recursive RLS Helpers
-- ---------------------------------------------------------------------

alter table public.td_categories     enable row level security;
alter table public.td_prompts        enable row level security;
alter table public.td_rooms          enable row level security;
alter table public.td_room_players   enable row level security;
alter table public.td_room_invites   enable row level security;
alter table public.td_custom_prompts enable row level security;
alter table public.td_rounds         enable row level security;
alter table public.td_reports        enable row level security;
alter table public.td_rate_limits    enable row level security;

revoke all on table
  public.td_categories,
  public.td_prompts,
  public.td_rooms,
  public.td_room_players,
  public.td_room_invites,
  public.td_custom_prompts,
  public.td_rounds,
  public.td_reports,
  public.td_rate_limits
from public, anon, authenticated;

grant select on table
  public.td_categories,
  public.td_prompts,
  public.td_rooms,
  public.td_room_players,
  public.td_room_invites,
  public.td_custom_prompts,
  public.td_rounds
to authenticated;

create or replace function public.td_is_room_member(p_room uuid, p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.td_room_players p
     where p.room_id = p_room
       and p.user_id = p_user
       and p.is_active = true
  );
$$;

revoke all on function public.td_is_room_member(uuid, uuid) from public, anon;
grant execute on function public.td_is_room_member(uuid, uuid) to authenticated;

create or replace function public.td_is_room_host(p_room uuid, p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.td_rooms r
     where r.id = p_room
       and r.host_id = p_user
  );
$$;

revoke all on function public.td_is_room_host(uuid, uuid) from public, anon;
grant execute on function public.td_is_room_host(uuid, uuid) to authenticated;

-- Read-only RLS policies (direct writes denied across all td_* tables)
drop policy if exists td_categories_read on public.td_categories;
create policy td_categories_read on public.td_categories
  for select to authenticated
  using (is_active = true);

drop policy if exists td_prompts_read on public.td_prompts;
create policy td_prompts_read on public.td_prompts
  for select to authenticated
  using (is_active = true);

drop policy if exists td_rooms_read on public.td_rooms;
create policy td_rooms_read on public.td_rooms
  for select to authenticated
  using (public.td_is_room_member(id, auth.uid()));

drop policy if exists td_room_players_read on public.td_room_players;
create policy td_room_players_read on public.td_room_players
  for select to authenticated
  using (public.td_is_room_member(room_id, auth.uid()));

drop policy if exists td_rounds_read on public.td_rounds;
create policy td_rounds_read on public.td_rounds
  for select to authenticated
  using (public.td_is_room_member(room_id, auth.uid()));

drop policy if exists td_custom_prompts_read on public.td_custom_prompts;
create policy td_custom_prompts_read on public.td_custom_prompts
  for select to authenticated
  using (
    public.td_is_room_member(room_id, auth.uid())
    and (
      status = 'approved'
      or author_id = auth.uid()
      or public.td_is_room_host(room_id, auth.uid())
    )
  );

drop policy if exists td_room_invites_read on public.td_room_invites;
create policy td_room_invites_read on public.td_room_invites
  for select to authenticated
  using (
    invitee_id = auth.uid()
    or inviter_id = auth.uid()
    or public.td_is_room_host(room_id, auth.uid())
  );

-- ---------------------------------------------------------------------
-- 3. Seed Data (Exact Parity with Phase 1 defaultPrompts.ts & Catalog)
-- ---------------------------------------------------------------------

insert into public.td_categories (id, title, subtitle, emoji, accent, sort_order, is_active) values
  ('funny_casual', 'Funny & Casual', 'Light-hearted laughs & icebreakers', '😄', '#f59e0b', 1, true),
  ('friends_friendship', 'Friends & Friendship', 'Inside jokes & squad loyalty', '🤝', '#fb923c', 2, true),
  ('crush_romance', 'Crush & Romance', 'Campus crushes & tea', '💘', '#ec4899', 3, true),
  ('college_edition', 'College Edition', 'Hostel, lectures & fest chaos', '🎓', '#38bdf8', 4, true),
  ('bold_spicy', 'Bold & Spicy', 'High-stakes dares & fearless truths', '🔥', '#ef4444', 5, true)
on conflict (id) do nothing;

insert into public.td_prompts (id, category_id, prompt_type, difficulty, prompt_text) values
  ('sys_funny_casual_truth_1', 'funny_casual', 'truth', 'easy', 'What is the weirdest Google search still sitting in your recent history?'),
  ('sys_funny_casual_truth_2', 'funny_casual', 'truth', 'easy', 'What is a food combination you secretly love that other people judge?'),
  ('sys_funny_casual_truth_3', 'funny_casual', 'truth', 'easy', 'Have you ever waved back at someone who was definitely waving at a person behind you?'),
  ('sys_funny_casual_truth_4', 'funny_casual', 'truth', 'medium', 'What is the funniest lie you told to get out of plans?'),
  ('sys_funny_casual_truth_5', 'funny_casual', 'truth', 'medium', 'Which song on your playlist would embarrass you if it blasted at full volume right now?'),
  ('sys_funny_casual_truth_6', 'funny_casual', 'truth', 'hard', 'Read out loud the last voice note transcript or search query on your phone.'),
  ('sys_funny_casual_dare_7', 'funny_casual', 'dare', 'easy', 'Do a dramatic 10-second slow-motion walk across the room as if you are in a movie trailer.'),
  ('sys_funny_casual_dare_8', 'funny_casual', 'dare', 'easy', 'Talk in a movie-trailer announcer voice until your next turn starts.'),
  ('sys_funny_casual_dare_9', 'funny_casual', 'dare', 'easy', 'Hold a completely straight face for 20 seconds while everyone tries to make you laugh.'),
  ('sys_funny_casual_dare_10', 'funny_casual', 'dare', 'medium', 'Act out your favorite meme or reel without speaking while the group guesses it.'),
  ('sys_funny_casual_dare_11', 'funny_casual', 'dare', 'medium', 'Balance a spoon, pen, or bottle cap on your nose or forehead for 15 seconds.'),
  ('sys_funny_casual_dare_12', 'funny_casual', 'dare', 'hard', 'Let the person sitting opposite pick an emoji and you must improvise a 15-second commercial for it.'),
  ('sys_friends_friendship_truth_13', 'friends_friendship', 'truth', 'easy', 'Who in this circle would survive longest on a deserted island, and why?'),
  ('sys_friends_friendship_truth_14', 'friends_friendship', 'truth', 'easy', 'What was your very first impression of the person who spun the bottle?'),
  ('sys_friends_friendship_truth_15', 'friends_friendship', 'truth', 'easy', 'Which friend here takes the longest to reply to simple group texts?'),
  ('sys_friends_friendship_truth_16', 'friends_friendship', 'truth', 'medium', 'If you had to swap phones with one player here for a day, who would you trust most?'),
  ('sys_friends_friendship_truth_17', 'friends_friendship', 'truth', 'medium', 'What is a genuinely nice thing someone in this room did for you that you never thanked them enough for?'),
  ('sys_friends_friendship_truth_18', 'friends_friendship', 'truth', 'hard', 'Who here would be the worst roommate, and what habit gives them away?'),
  ('sys_friends_friendship_dare_19', 'friends_friendship', 'dare', 'easy', 'Give the player to your left a sincere 10-second hype speech like a sports coach.'),
  ('sys_friends_friendship_dare_20', 'friends_friendship', 'dare', 'easy', 'Do a custom secret handshake with the spinner on the spot.'),
  ('sys_friends_friendship_dare_21', 'friends_friendship', 'dare', 'medium', 'Do your best impression of another player at the table until everyone identifies who it is.'),
  ('sys_friends_friendship_dare_22', 'friends_friendship', 'dare', 'medium', 'Let the spinner write a 1-word nickname on your hand or status quote for the rest of the game.'),
  ('sys_friends_friendship_dare_23', 'friends_friendship', 'dare', 'hard', 'Show the group the funniest selfie in your camera roll from the past 30 days.'),
  ('sys_crush_romance_truth_24', 'crush_romance', 'truth', 'easy', 'What is an instant green flag that catches your attention right away?'),
  ('sys_crush_romance_truth_25', 'crush_romance', 'truth', 'easy', 'What is your biggest crush story from school or college?'),
  ('sys_crush_romance_truth_26', 'crush_romance', 'truth', 'easy', 'Would you ever make the first move or wait for a clear hint?'),
  ('sys_crush_romance_truth_27', 'crush_romance', 'truth', 'medium', 'What is the smoothest — or most awkward — pickup line you have ever heard or used?'),
  ('sys_crush_romance_truth_28', 'crush_romance', 'truth', 'medium', 'Have you ever re-read someone’s old chat messages just to smile?'),
  ('sys_crush_romance_truth_29', 'crush_romance', 'truth', 'hard', 'Describe your current crush (or dream type) in 3 adjectives without naming anyone.'),
  ('sys_crush_romance_dare_30', 'crush_romance', 'dare', 'easy', 'Deliver your cheesiest Bollywood or rom-com dialogue with full eye contact to a random object.'),
  ('sys_crush_romance_dare_31', 'crush_romance', 'dare', 'easy', 'Give a heartfelt compliment to the player sitting directly across from you.'),
  ('sys_crush_romance_dare_32', 'crush_romance', 'dare', 'medium', 'Sing two lines of your favorite romantic track dramatically to the bottle.'),
  ('sys_crush_romance_dare_33', 'crush_romance', 'dare', 'medium', 'Write the initials of a celebrity or campus crush on a scrap or say them backwards.'),
  ('sys_crush_romance_dare_34', 'crush_romance', 'dare', 'hard', 'Compose and read aloud a 3-sentence ultra-dramatic confession text (without actually sending it).'),
  ('sys_college_edition_truth_35', 'college_edition', 'truth', 'easy', 'What is your most creative excuse for missing an 8 AM lecture?'),
  ('sys_college_edition_truth_36', 'college_edition', 'truth', 'easy', 'Where is your favorite secret spot on campus to chill or cram?'),
  ('sys_college_edition_truth_37', 'college_edition', 'truth', 'easy', 'Have you ever nodded seriously in class when you understood 0% of the slide?'),
  ('sys_college_edition_truth_38', 'college_edition', 'truth', 'medium', 'What is the wildest hostel, canteen, or college fest story you witnessed?'),
  ('sys_college_edition_truth_39', 'college_edition', 'truth', 'medium', 'How close have you ever cut an assignment submission before the deadline?'),
  ('sys_college_edition_truth_40', 'college_edition', 'truth', 'hard', 'Confess the funniest rule you broke on campus without getting caught.'),
  ('sys_college_edition_dare_41', 'college_edition', 'dare', 'easy', 'Do a 15-second victory chant as if your college just won the annual fest trophy.'),
  ('sys_college_edition_dare_42', 'college_edition', 'dare', 'easy', 'Give a 20-second TED Talk explaining why attendance percentages should be optional.'),
  ('sys_college_edition_dare_43', 'college_edition', 'dare', 'medium', 'Do 10 clean push-ups or squats right now while counting out loud like a drill sergeant.'),
  ('sys_college_edition_dare_44', 'college_edition', 'dare', 'medium', 'Act out cramming for finals at 3 AM in complete panic using only silent gestures.'),
  ('sys_college_edition_dare_45', 'college_edition', 'dare', 'hard', 'Improvise a 20-second viva answer on a completely ridiculous topic chosen by the group.'),
  ('sys_bold_spicy_truth_46', 'bold_spicy', 'truth', 'easy', 'What is an unpopular opinion you will genuinely defend no matter who disagrees?'),
  ('sys_bold_spicy_truth_47', 'bold_spicy', 'truth', 'easy', 'What is the bravest spontaneous decision you made this year?'),
  ('sys_bold_spicy_truth_48', 'bold_spicy', 'truth', 'medium', 'Have you ever ghosted someone and later bumped into them in person?'),
  ('sys_bold_spicy_truth_49', 'bold_spicy', 'truth', 'medium', 'What secret talent or guilty pleasure nobody in this circle knows about?'),
  ('sys_bold_spicy_truth_50', 'bold_spicy', 'truth', 'hard', 'If you had to answer honestly: what is one risk you regret NOT taking?'),
  ('sys_bold_spicy_truth_51', 'bold_spicy', 'truth', 'hard', 'Which player here has the biggest poker face when hiding something?'),
  ('sys_bold_spicy_dare_52', 'bold_spicy', 'dare', 'easy', 'Trade seats or swap one visible accessory (ring/watch/cap) with the spinner for two rounds.'),
  ('sys_bold_spicy_dare_53', 'bold_spicy', 'dare', 'medium', 'Let the table decide your next selfie pose and hold it for a group laugh.'),
  ('sys_bold_spicy_dare_54', 'bold_spicy', 'dare', 'medium', 'Hold a 25-second wall sit or plank while reciting the alphabet backwards as far as you can.'),
  ('sys_bold_spicy_dare_55', 'bold_spicy', 'dare', 'hard', 'Speak only in questions for the next two full rounds — slip up and you owe a mini-dare!'),
  ('sys_bold_spicy_dare_56', 'bold_spicy', 'dare', 'hard', 'Let the spinner craft a hilarious but harmless 5-word bio phrase you must recite dramatically.')
on conflict (id) do nothing;

-- Non-destructive staged catalog entry: Pass & Play stays live while onlineEnabled
-- remains false until Phase 3D frontend ships.
insert into public.game_catalog (
  key, title, tagline, description, category,
  min_players, max_players, supports_gps, supports_3d, status, sort_order, config
) values (
  'truth_or_dare',
  'Truth or Dare',
  'Spin the emerald bottle, pick your challenge, pass the turn around the circle.',
  '2–12 player social party game with curated campus decks, custom questions, and zero GPS required.',
  'party',
  2, 12, false, false, 'live', 2,
  jsonb_build_object(
    'mode', 'pass_play',
    'onlineEnabled', false,
    'seededBy0097', true
  )
)
on conflict (key) do nothing;

-- ---------------------------------------------------------------------
-- 4. Internal Helpers (Revoked from PUBLIC, anon, authenticated)
-- ---------------------------------------------------------------------

create or replace function public.td_csprng_u32()
returns bigint
language sql
volatile
security definer
set search_path = ''
as $$
  -- Use first 4 random bytes from PostgreSQL core CSPRNG UUIDv4 (bytes 0..3 precede version nibble)
  with raw as (
    select decode(replace(pg_catalog.gen_random_uuid()::text, '-', ''), 'hex') as b
  )
  select
    (pg_catalog.get_byte(b, 0)::bigint << 24)
    + (pg_catalog.get_byte(b, 1)::bigint << 16)
    + (pg_catalog.get_byte(b, 2)::bigint << 8)
    + pg_catalog.get_byte(b, 3)::bigint
  from raw;
$$;

revoke all on function public.td_csprng_u32() from public, anon, authenticated;

create or replace function public.td_generate_room_code()
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_chars text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; -- 32 unambiguous chars
  v_code  text;
  v_tries integer := 0;
  v_r     bigint;
begin
  loop
    v_code := '';
    for i in 1..7 loop
      v_r := public.td_csprng_u32();
      v_code := v_code || substr(v_chars, 1 + (v_r % 32)::int, 1);
    end loop;
    exit when not exists (
      select 1 from public.td_rooms r
       where r.code = v_code
         and r.status in ('lobby', 'setup', 'playing')
    );
    v_tries := v_tries + 1;
    if v_tries > 24 then
      raise exception 'Could not allocate a unique Truth or Dare room code.';
    end if;
  end loop;
  return v_code;
end;
$$;

revoke all on function public.td_generate_room_code() from public, anon, authenticated;

create or replace function public.td_rate_limit_check_and_hit(
  p_user       uuid,
  p_action_key text,
  p_window_sec integer,
  p_max_hits   integer,
  p_lock_sec   integer default 0
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_row public.td_rate_limits%rowtype;
  v_now timestamptz := now();
  v_new_count integer;
begin
  insert into public.td_rate_limits (user_id, action_key, window_started_at, attempt_count, locked_until)
  values (p_user, p_action_key, v_now, 0, null)
  on conflict (user_id, action_key) do nothing;

  select * into v_row
    from public.td_rate_limits
   where user_id = p_user and action_key = p_action_key
   for update;

  if v_row.locked_until is not null and v_row.locked_until > v_now then
    return jsonb_build_object('allowed', false, 'lockedUntil', v_row.locked_until);
  end if;

  if v_row.window_started_at < v_now - pg_catalog.make_interval(secs => p_window_sec) then
    v_new_count := 1;
    update public.td_rate_limits
       set window_started_at = v_now,
           attempt_count = v_new_count,
           locked_until = null
     where user_id = p_user and action_key = p_action_key;
    return jsonb_build_object('allowed', true, 'count', v_new_count);
  end if;

  v_new_count := v_row.attempt_count + 1;
  if v_new_count > p_max_hits then
    update public.td_rate_limits
       set attempt_count = v_new_count,
           locked_until = case
             when p_lock_sec > 0 then v_now + pg_catalog.make_interval(secs => p_lock_sec)
             else v_row.locked_until
           end
     where user_id = p_user and action_key = p_action_key;
    return jsonb_build_object('allowed', false, 'count', v_new_count);
  end if;

  update public.td_rate_limits
     set attempt_count = v_new_count
   where user_id = p_user and action_key = p_action_key;

  return jsonb_build_object('allowed', true, 'count', v_new_count);
end;
$$;

revoke all on function public.td_rate_limit_check_and_hit(uuid, text, integer, integer, integer) from public, anon, authenticated;

create or replace function public.td_pick_next_clockwise_player(
  p_room_id     uuid,
  p_anchor_user uuid
)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_anchor_seat integer;
  v_next        uuid;
begin
  select seat_index into v_anchor_seat
    from public.td_room_players
   where room_id = p_room_id and user_id = p_anchor_user
   limit 1;

  if v_anchor_seat is null then
    select user_id into v_next
      from public.td_room_players
     where room_id = p_room_id and is_active = true
     order by seat_index asc, joined_at asc
     limit 1;
    return v_next;
  end if;

  select user_id into v_next
    from public.td_room_players
   where room_id = p_room_id
     and is_active = true
     and user_id <> p_anchor_user
     and seat_index > v_anchor_seat
   order by seat_index asc, joined_at asc
   limit 1;

  if v_next is null then
    select user_id into v_next
      from public.td_room_players
     where room_id = p_room_id
       and is_active = true
       and user_id <> p_anchor_user
     order by seat_index asc, joined_at asc
     limit 1;
  end if;

  return v_next;
end;
$$;

revoke all on function public.td_pick_next_clockwise_player(uuid, uuid) from public, anon, authenticated;

create or replace function public.td_room_snapshot_json(p_room_id uuid, p_viewer uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_room           public.td_rooms%rowtype;
  v_players        jsonb;
  v_current_round  jsonb;
  v_custom_prompts jsonb;
  v_round_history  jsonb;
  v_host_hb        timestamptz;
  v_can_claim_host boolean := false;
  v_timeout_passed boolean := false;
begin
  select * into v_room from public.td_rooms where id = p_room_id;
  if not found then
    return jsonb_build_object('error', 'Room not found.');
  end if;

  if not public.td_is_room_member(p_room_id, p_viewer) then
    return jsonb_build_object('error', 'Join this room to view live state.');
  end if;

  select p.last_heartbeat_at into v_host_hb
    from public.td_room_players p
   where p.room_id = p_room_id and p.user_id = v_room.host_id and p.is_active = true;

  if v_host_hb is null or v_host_hb < now() - interval '60 seconds' then
    v_can_claim_host := true;
  end if;

  if v_room.phase_deadline_at is not null and now() > v_room.phase_deadline_at then
    v_timeout_passed := true;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'userId', rp.user_id,
    'seatIndex', rp.seat_index,
    'displayName', coalesce(nullif(btrim(pr.display_name), ''), pr.username, 'Player'),
    'username', pr.username,
    'avatarUrl', pr.avatar_url,
    'isHost', (rp.user_id = v_room.host_id),
    'isReady', (rp.user_id = v_room.host_id or rp.is_ready),
    'isConnected', (rp.last_heartbeat_at >= now() - interval '45 seconds'),
    'lastHeartbeatAt', rp.last_heartbeat_at,
    'truthsDone', rp.truths_done,
    'daresDone', rp.dares_done,
    'skipsUsed', rp.skips_used,
    'joinedAt', rp.joined_at
  ) order by rp.seat_index asc, rp.joined_at asc), '[]'::jsonb)
  into v_players
  from public.td_room_players rp
  join public.profiles pr on pr.id = rp.user_id
  where rp.room_id = p_room_id and rp.is_active = true;

  select jsonb_build_object(
    'id', rd.id,
    'roundNo', rd.round_no,
    'spinnerUserId', rd.spinner_user_id,
    'selectedUserId', rd.selected_user_id,
    'targetAngleDeg', rd.target_angle_deg,
    'chosenType', rd.chosen_type,
    'promptId', rd.prompt_id,
    'customPromptId', rd.custom_prompt_id,
    'promptText', rd.prompt_text_snapshot,
    'categoryId', rd.category_id,
    'difficulty', rd.difficulty,
    'outcome', rd.outcome,
    'startedAt', rd.started_at,
    'completedAt', rd.completed_at
  )
  into v_current_round
  from public.td_rounds rd
  where rd.room_id = p_room_id and rd.round_no = v_room.current_round_no
  limit 1;

  -- Strictly role-scoped custom prompt visibility (pending hidden from non-host peers)
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', cp.id,
    'categoryId', cp.category_id,
    'type', cp.prompt_type,
    'difficulty', cp.difficulty,
    'text', cp.prompt_text,
    'status', cp.status,
    'authorId', cp.author_id,
    'submittedByName', coalesce(nullif(btrim(pr.display_name), ''), pr.username, 'Player'),
    'createdAt', cp.created_at
  ) order by cp.created_at desc), '[]'::jsonb)
  into v_custom_prompts
  from public.td_custom_prompts cp
  join public.profiles pr on pr.id = cp.author_id
  where cp.room_id = p_room_id
    and (
      cp.status = 'approved'
      or cp.author_id = p_viewer
      or v_room.host_id = p_viewer
    );

  select coalesce(jsonb_agg(sub.obj order by sub.rno desc), '[]'::jsonb)
  into v_round_history
  from (
    select
      rd.round_no as rno,
      jsonb_build_object(
        'roundNo', rd.round_no,
        'spinnerUserId', rd.spinner_user_id,
        'selectedUserId', rd.selected_user_id,
        'selectedName', coalesce(nullif(btrim(sel.display_name), ''), sel.username, 'Player'),
        'chosenType', rd.chosen_type,
        'promptText', rd.prompt_text_snapshot,
        'categoryId', rd.category_id,
        'difficulty', rd.difficulty,
        'isCustom', (rd.custom_prompt_id is not null),
        'outcome', rd.outcome,
        'completedAt', rd.completed_at
      ) as obj
    from public.td_rounds rd
    join public.profiles sel on sel.id = rd.selected_user_id
    where rd.room_id = p_room_id and rd.outcome <> 'pending'
    order by rd.round_no desc
    limit 30
  ) sub;

  return jsonb_build_object(
    'id', v_room.id,
    'code', v_room.code,
    'hostId', v_room.host_id,
    'visibility', v_room.visibility,
    'status', v_room.status,
    'difficulty', v_room.difficulty,
    'selectedCategoryIds', v_room.selected_category_ids,
    'allowCustomPrompts', v_room.allow_custom_prompts,
    'maxPlayers', v_room.max_players,
    'turnTimeoutSec', v_room.turn_timeout_sec,
    'currentSpinnerId', v_room.current_spinner_id,
    'lastSelectedPlayerId', v_room.last_selected_player_id,
    'selectedPlayerId', v_room.selected_player_id,
    'bottleAngleDeg', v_room.bottle_angle_deg,
    'spinStartedAt', v_room.spin_started_at,
    'spinDurationMs', v_room.spin_duration_ms,
    'phaseDeadlineAt', v_room.phase_deadline_at,
    'currentRoundNo', v_room.current_round_no,
    'roundPhase', v_room.round_phase,
    'eventSeq', v_room.event_seq,
    'canClaimHost', v_can_claim_host,
    'turnTimeoutElapsed', v_timeout_passed,
    'serverNow', now(),
    'expiresAt', v_room.expires_at,
    'players', v_players,
    'currentRound', v_current_round,
    'customPrompts', v_custom_prompts,
    'roundHistory', v_round_history
  );
end;
$$;

revoke all on function public.td_room_snapshot_json(uuid, uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 5. Lobby, Discovery & Invite RPCs
-- ---------------------------------------------------------------------

create or replace function public.td_create_room(
  p_visibility  text default 'private',
  p_max_players integer default 12,
  p_difficulty  text default 'medium'
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user     uuid := auth.uid();
  v_vis      text := case when p_visibility in ('private', 'friends') then p_visibility else 'private' end;
  v_diff     text := case when p_difficulty in ('easy', 'medium', 'hard') then p_difficulty else 'medium' end;
  v_max      integer := least(greatest(coalesce(p_max_players, 12), 2), 12);
  v_rl       jsonb;
  v_code     text;
  v_room_id  uuid;
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in to create an online room.');
  end if;
  if not public.account_can_write(v_user) then
    return jsonb_build_object('error', 'Your account cannot create game rooms right now.');
  end if;

  -- Lock order 1 -> 2 -> 3
  v_rl := public.td_rate_limit_check_and_hit(v_user, 'td_create_room', 600, 5, 120);
  if coalesce((v_rl ->> 'allowed')::boolean, false) = false then
    return jsonb_build_object('error', 'Creating rooms too quickly. Wait a couple of minutes.');
  end if;

  -- Cleanly close any stale open lobby still hosted by this caller
  update public.td_rooms
     set status = 'cancelled',
         event_seq = event_seq + 1
   where host_id = v_user
     and status in ('lobby', 'setup');

  v_code := public.td_generate_room_code();

  insert into public.td_rooms (
    code, host_id, visibility, status, difficulty, max_players,
    current_spinner_id, event_seq, last_activity_at, expires_at
  ) values (
    v_code, v_user, v_vis, 'lobby', v_diff, v_max,
    v_user, 1, now(), now() + interval '4 hours'
  )
  returning id into v_room_id;

  insert into public.td_room_players (
    room_id, user_id, seat_index, is_ready, is_active, last_heartbeat_at
  ) values (
    v_room_id, v_user, 0, true, true, now()
  );

  return jsonb_build_object(
    'ok', true,
    'room', public.td_room_snapshot_json(v_room_id, v_user)
  );
end;
$$;

revoke all on function public.td_create_room(text, integer, text) from public, anon;
grant execute on function public.td_create_room(text, integer, text) to authenticated;

create or replace function public.td_join_room(
  p_code    text default null,
  p_room_id uuid default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user        uuid := auth.uid();
  v_clean_code  text := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  v_room_id     uuid;
  v_room        public.td_rooms%rowtype;
  v_existing    public.td_room_players%rowtype;
  v_rl_check    public.td_rate_limits%rowtype;
  v_rl          jsonb;
  v_active_cnt  integer;
  v_next_seat   integer;
  v_invited     boolean := false;
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in to join a room.');
  end if;
  if not public.account_can_write(v_user) then
    return jsonb_build_object('error', 'Your account cannot join multiplayer rooms right now.');
  end if;

  -- Check existing brute-force lockout upfront (Level 1 read)
  select * into v_rl_check
    from public.td_rate_limits
   where user_id = v_user and action_key = 'td_join_miss';
  if found and v_rl_check.locked_until is not null and v_rl_check.locked_until > now() then
    return jsonb_build_object('error', 'Too many invalid room code attempts. Try again in a few minutes.');
  end if;

  if v_clean_code <> '' then
    if char_length(v_clean_code) <> 7 then
      v_rl := public.td_rate_limit_check_and_hit(v_user, 'td_join_miss', 300, 8, 300);
      return jsonb_build_object('error', 'Enter a valid 7-character room code.');
    end if;
    select id into v_room_id
      from public.td_rooms
     where code = v_clean_code
       and status in ('lobby', 'setup', 'playing')
     limit 1;
    if v_room_id is null then
      v_rl := public.td_rate_limit_check_and_hit(v_user, 'td_join_miss', 300, 8, 300);
      return jsonb_build_object('error', 'Room code not found or no longer active.');
    end if;
  elsif p_room_id is not null then
    v_room_id := p_room_id;
  else
    return jsonb_build_object('error', 'Provide a 7-character room code.');
  end if;

  -- Canonical Lock Hierarchy: 2 (td_rooms) -> 3 (td_room_players) -> 4 (td_room_invites)
  select * into v_room
    from public.td_rooms
   where id = v_room_id
   for update;

  if not found or v_room.status in ('completed', 'cancelled') then
    return jsonb_build_object('error', 'This room has ended or was cancelled.');
  end if;

  if v_room.expires_at <= now() then
    update public.td_rooms
       set status = case when current_round_no > 1 then 'completed' else 'cancelled' end,
           event_seq = event_seq + 1
     where id = v_room.id;
    return jsonb_build_object('error', 'This room has expired.');
  end if;

  -- Existing seat check (idempotent reconnect path)
  select * into v_existing
    from public.td_room_players
   where room_id = v_room.id and user_id = v_user
   for update;

  if found then
    if v_existing.was_kicked then
      return jsonb_build_object('error', 'You cannot rejoin a room you were removed from.');
    end if;
    if v_existing.is_active then
      update public.td_room_players
         set last_heartbeat_at = now()
       where id = v_existing.id;
      return jsonb_build_object(
        'ok', true,
        'alreadyMember', true,
        'room', public.td_room_snapshot_json(v_room.id, v_user)
      );
    end if;
    if v_room.status <> 'lobby' then
      return jsonb_build_object('error', 'This match is already in progress.');
    end if;
  end if;

  -- If joining by UUID (friend lobby without code), verify mutual friendship or pending invite
  if v_clean_code = '' then
    v_invited := exists (
      select 1 from public.td_room_invites i
       where i.room_id = v_room.id and i.invitee_id = v_user
         and i.status = 'pending' and i.expires_at > now()
    );
    if not v_invited then
      if v_room.visibility <> 'friends' or not exists (
        select 1
          from public.follows f1
          join public.follows f2
            on f2.follower_id = f1.followed_id and f2.followed_id = f1.follower_id
         where f1.follower_id = v_user and f1.followed_id = v_room.host_id
      ) then
        return jsonb_build_object('error', 'Private rooms require a room code or invitation.');
      end if;
    end if;
  end if;

  if v_room.status <> 'lobby' then
    return jsonb_build_object('error', 'This game has already started.');
  end if;

  -- Bidirectional user_blocks isolation across all active seated players
  if exists (
    select 1
      from public.td_room_players rp
      join public.user_blocks b
        on (b.blocker_id = v_user and b.blocked_id = rp.user_id)
        or (b.blocker_id = rp.user_id and b.blocked_id = v_user)
     where rp.room_id = v_room.id and rp.is_active = true
  ) then
    return jsonb_build_object('error', 'Unable to join this room due to a block preference.');
  end if;

  select count(*)::integer, coalesce(max(seat_index), -1) + 1
    into v_active_cnt, v_next_seat
    from public.td_room_players
   where room_id = v_room.id and is_active = true;

  if v_active_cnt >= v_room.max_players then
    return jsonb_build_object('error', 'This room is currently full.');
  end if;

  if v_existing.id is not null then
    update public.td_room_players
       set is_active = true,
           is_ready = false,
           seat_index = v_next_seat,
           last_heartbeat_at = now()
     where id = v_existing.id;
  else
    insert into public.td_room_players (
      room_id, user_id, seat_index, is_ready, is_active, last_heartbeat_at
    ) values (
      v_room.id, v_user, v_next_seat, false, true, now()
    )
    on conflict (room_id, user_id) do nothing;
  end if;

  -- Consume any matching pending invite for this user
  update public.td_room_invites
     set status = 'accepted'
   where room_id = v_room.id and invitee_id = v_user and status = 'pending';

  update public.td_rooms
     set last_activity_at = now(),
         expires_at = greatest(expires_at, now() + interval '4 hours'),
         event_seq = event_seq + 1
   where id = v_room.id;

  return jsonb_build_object(
    'ok', true,
    'room', public.td_room_snapshot_json(v_room.id, v_user)
  );
end;
$$;

revoke all on function public.td_join_room(text, uuid) from public, anon;
grant execute on function public.td_join_room(text, uuid) to authenticated;

create or replace function public.td_get_room_snapshot(p_room_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_room public.td_rooms%rowtype;
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in.');
  end if;
  if not public.td_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'You are not an active member of this room.');
  end if;

  select * into v_room from public.td_rooms where id = p_room_id;
  if not found then
    return jsonb_build_object('error', 'Room not found.');
  end if;

  -- Lazy safe closure only if expired AND abandoned beyond grace criteria
  if v_room.status in ('lobby', 'setup', 'playing')
     and v_room.expires_at <= now()
     and v_room.last_activity_at <= now() - interval '2 hours'
     and not exists (
       select 1 from public.td_room_players rp
        where rp.room_id = v_room.id
          and rp.is_active = true
          and rp.last_heartbeat_at > now() - interval '15 minutes'
     ) then
    update public.td_rooms
       set status = case when current_round_no > 1 then 'completed' else 'cancelled' end,
           event_seq = event_seq + 1
     where id = v_room.id;
  end if;

  return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(p_room_id, v_user));
end;
$$;

revoke all on function public.td_get_room_snapshot(uuid) from public, anon;
grant execute on function public.td_get_room_snapshot(uuid) to authenticated;

-- Restricted friend discovery RPC: zero codes, zero history, zero prompts
create or replace function public.td_list_friend_lobbies()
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
        'playerCount', (
          select count(*)::integer from public.td_room_players rp
           where rp.room_id = r.id and rp.is_active = true
        ),
        'maxPlayers', r.max_players,
        'difficulty', r.difficulty,
        'allowCustomPrompts', r.allow_custom_prompts,
        'createdAt', r.created_at
      ) order by r.created_at desc), '[]'::jsonb)
    )
    from public.td_rooms r
    join public.profiles hp on hp.id = r.host_id
    join public.follows f1 on f1.follower_id = v_user and f1.followed_id = r.host_id
    join public.follows f2 on f2.follower_id = r.host_id and f2.followed_id = v_user
    where r.status = 'lobby'
      and r.visibility = 'friends'
      and r.expires_at > now()
      and not exists (
        select 1
          from public.td_room_players rp
          join public.user_blocks b
            on (b.blocker_id = v_user and b.blocked_id = rp.user_id)
            or (b.blocker_id = rp.user_id and b.blocked_id = v_user)
         where rp.room_id = r.id and rp.is_active = true
      )
      and (
        select count(*) from public.td_room_players rp
         where rp.room_id = r.id and rp.is_active = true
      ) < r.max_players
    limit 20
  );
end;
$$;

revoke all on function public.td_list_friend_lobbies() from public, anon;
grant execute on function public.td_list_friend_lobbies() to authenticated;

create or replace function public.td_list_my_invites()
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
        'inviteId', inv.id,
        'roomId', r.id,
        'inviterId', inv.inviter_id,
        'inviterDisplayName', coalesce(nullif(btrim(ip.display_name), ''), ip.username, 'Friend'),
        'inviterAvatarUrl', ip.avatar_url,
        'playerCount', (
          select count(*)::integer from public.td_room_players rp
           where rp.room_id = r.id and rp.is_active = true
        ),
        'maxPlayers', r.max_players,
        'difficulty', r.difficulty,
        'expiresAt', least(inv.expires_at, r.expires_at),
        'createdAt', inv.created_at
      ) order by inv.created_at desc), '[]'::jsonb)
    )
    from public.td_room_invites inv
    join public.td_rooms r on r.id = inv.room_id
    join public.profiles ip on ip.id = inv.inviter_id
    where inv.invitee_id = v_user
      and inv.status = 'pending'
      and inv.expires_at > now()
      and r.status = 'lobby'
      and r.expires_at > now()
      and not exists (
        select 1 from public.user_blocks b
         where (b.blocker_id = v_user and b.blocked_id = inv.inviter_id)
            or (b.blocker_id = inv.inviter_id and b.blocked_id = v_user)
      )
  );
end;
$$;

revoke all on function public.td_list_my_invites() from public, anon;
grant execute on function public.td_list_my_invites() to authenticated;

create or replace function public.td_get_invite_detail(p_invite_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user     uuid := auth.uid();
  v_inv      public.td_room_invites%rowtype;
  v_room     public.td_rooms%rowtype;
  v_inviter  public.profiles%rowtype;
  v_cnt      integer;
  v_can_join boolean := true;
  v_reason   text := null;
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in to view this invitation.');
  end if;

  select * into v_inv from public.td_room_invites where id = p_invite_id;
  if not found then
    return jsonb_build_object('error', 'Invitation not found.');
  end if;

  if v_inv.invitee_id <> v_user then
    return jsonb_build_object('error', 'This invitation belongs to another CAMPUS account.');
  end if;

  select * into v_room from public.td_rooms where id = v_inv.room_id;
  select * into v_inviter from public.profiles where id = v_inv.inviter_id;

  select count(*)::integer into v_cnt
    from public.td_room_players
   where room_id = v_inv.room_id and is_active = true;

  if v_inv.status = 'revoked' then
    v_can_join := false; v_reason := 'This invitation was cancelled by the host.';
  elsif v_inv.status = 'declined' then
    v_can_join := false; v_reason := 'You declined this invitation.';
  elsif v_inv.status = 'expired' or v_inv.expires_at <= now() or v_room.id is null or v_room.expires_at <= now() then
    v_can_join := false; v_reason := 'This invitation has expired.';
  elsif v_room.status <> 'lobby' then
    if v_inv.status = 'accepted' and public.td_is_room_member(v_room.id, v_user) and v_room.status in ('setup', 'playing') then
      v_can_join := true;
    else
      v_can_join := false; v_reason := 'This game has already started or ended.';
    end if;
  elsif v_cnt >= v_room.max_players then
    v_can_join := false; v_reason := 'This room is currently full.';
  elsif exists (
    select 1
      from public.td_room_players rp
      join public.user_blocks b
        on (b.blocker_id = v_user and b.blocked_id = rp.user_id)
        or (b.blocker_id = rp.user_id and b.blocked_id = v_user)
     where rp.room_id = v_room.id and rp.is_active = true
  ) then
    v_can_join := false; v_reason := 'Unable to join due to a block preference.';
  end if;

  return jsonb_build_object(
    'ok', true,
    'invite', jsonb_build_object(
      'inviteId', v_inv.id,
      'roomId', v_inv.room_id,
      'status', v_inv.status,
      'inviterId', v_inv.inviter_id,
      'inviterDisplayName', coalesce(nullif(btrim(v_inviter.display_name), ''), v_inviter.username, 'Friend'),
      'inviterAvatarUrl', v_inviter.avatar_url,
      'playerCount', v_cnt,
      'maxPlayers', coalesce(v_room.max_players, 12),
      'difficulty', coalesce(v_room.difficulty, 'medium'),
      'canJoin', v_can_join,
      'unavailableReason', v_reason
    )
  );
end;
$$;

revoke all on function public.td_get_invite_detail(uuid) from public, anon;
grant execute on function public.td_get_invite_detail(uuid) to authenticated;

create or replace function public.td_respond_invite(p_invite_id uuid, p_accept boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user       uuid := auth.uid();
  v_room_id    uuid;
  v_room       public.td_rooms%rowtype;
  v_inv        public.td_room_invites%rowtype;
  v_player     public.td_room_players%rowtype;
  v_active_cnt integer;
  v_next_seat  integer;
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in to respond to invitations.');
  end if;
  if p_accept and not public.account_can_write(v_user) then
    return jsonb_build_object('error', 'Your account cannot join rooms right now.');
  end if;

  -- Unlocked lookup to enforce Canonical Lock Order: 2 (td_rooms) -> 3 (td_room_players) -> 4 (td_room_invites)
  select room_id into v_room_id from public.td_room_invites where id = p_invite_id;
  if v_room_id is null then
    return jsonb_build_object('error', 'Invitation not found.');
  end if;

  select * into v_room from public.td_rooms where id = v_room_id for update;
  select * into v_inv from public.td_room_invites where id = p_invite_id for update;

  if not found then
    return jsonb_build_object('error', 'Invitation not found.');
  end if;
  if v_inv.invitee_id <> v_user then
    return jsonb_build_object('error', 'This invitation belongs to another CAMPUS account.');
  end if;

  if not p_accept then
    if v_inv.status = 'pending' then
      update public.td_room_invites set status = 'declined' where id = v_inv.id;
    end if;
    return jsonb_build_object('ok', true, 'declined', true);
  end if;

  if v_inv.status = 'revoked' then
    return jsonb_build_object('error', 'This invitation was cancelled by the host.');
  end if;
  if v_inv.status = 'declined' then
    return jsonb_build_object('error', 'You previously declined this invitation.');
  end if;

  -- Idempotent retry if invite already accepted and caller is still active
  select * into v_player
    from public.td_room_players
   where room_id = v_room.id and user_id = v_user
   for update;

  if v_inv.status = 'accepted' then
    if v_player.id is not null and v_player.is_active and v_room.status in ('lobby', 'setup', 'playing') then
      update public.td_room_players set last_heartbeat_at = now() where id = v_player.id;
      return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(v_room.id, v_user));
    end if;
    return jsonb_build_object('error', 'This invitation has already been used.');
  end if;

  if v_inv.status = 'expired' or v_inv.expires_at <= now() or v_room.id is null or v_room.expires_at <= now() then
    update public.td_room_invites set status = 'expired' where id = v_inv.id;
    return jsonb_build_object('error', 'This invitation has expired.');
  end if;

  if v_room.status <> 'lobby' then
    if v_room.status in ('completed', 'cancelled') then
      update public.td_room_invites set status = 'expired' where id = v_inv.id;
    end if;
    return jsonb_build_object('error', 'This game has already started or ended.');
  end if;

  if v_player.id is not null and v_player.was_kicked then
    return jsonb_build_object('error', 'You cannot rejoin a room you were removed from.');
  end if;

  -- Bidirectional block check against all active room players
  if exists (
    select 1
      from public.td_room_players rp
      join public.user_blocks b
        on (b.blocker_id = v_user and b.blocked_id = rp.user_id)
        or (b.blocker_id = rp.user_id and b.blocked_id = v_user)
     where rp.room_id = v_room.id and rp.is_active = true
  ) then
    return jsonb_build_object('error', 'Unable to join this room due to a block preference.');
  end if;

  select count(*)::integer, coalesce(max(seat_index), -1) + 1
    into v_active_cnt, v_next_seat
    from public.td_room_players
   where room_id = v_room.id and is_active = true;

  if v_active_cnt >= v_room.max_players then
    -- Keep v_inv.status = 'pending' so retry succeeds if a seat opens
    return jsonb_build_object('error', 'This room is currently full.');
  end if;

  if v_player.id is not null then
    update public.td_room_players
       set is_active = true,
           is_ready = false,
           seat_index = v_next_seat,
           last_heartbeat_at = now()
     where id = v_player.id;
  else
    insert into public.td_room_players (
      room_id, user_id, seat_index, is_ready, is_active, last_heartbeat_at
    ) values (
      v_room.id, v_user, v_next_seat, false, true, now()
    )
    on conflict (room_id, user_id) do nothing;
  end if;

  update public.td_room_invites set status = 'accepted' where id = v_inv.id;

  update public.td_rooms
     set last_activity_at = now(),
         expires_at = greatest(expires_at, now() + interval '4 hours'),
         event_seq = event_seq + 1
   where id = v_room.id;

  return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(v_room.id, v_user));
end;
$$;

revoke all on function public.td_respond_invite(uuid, boolean) from public, anon;
grant execute on function public.td_respond_invite(uuid, boolean) to authenticated;

create or replace function public.td_revoke_invite(p_invite_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user    uuid := auth.uid();
  v_room_id uuid;
  v_room    public.td_rooms%rowtype;
begin
  if v_user is null then return jsonb_build_object('error', 'Please sign in.'); end if;

  select room_id into v_room_id from public.td_room_invites where id = p_invite_id;
  if v_room_id is null then return jsonb_build_object('ok', true); end if;

  -- Canonical Lock Hierarchy: 2 (td_rooms) -> 4 (td_room_invites)
  select * into v_room from public.td_rooms where id = v_room_id for update;
  if not found or v_room.host_id <> v_user then
    return jsonb_build_object('error', 'Only the room host can revoke invitations.');
  end if;

  update public.td_room_invites
     set status = 'revoked'
   where id = p_invite_id and status = 'pending';

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.td_revoke_invite(uuid) from public, anon;
grant execute on function public.td_revoke_invite(uuid) to authenticated;

create or replace function public.td_invite_friends(p_room_id uuid, p_invitee_ids uuid[])
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user       uuid := auth.uid();
  v_room       public.td_rooms%rowtype;
  v_actor_name text;
  v_invitee    uuid;
  v_inv_id     uuid;
  v_sent       integer := 0;
begin
  if v_user is null then return jsonb_build_object('error', 'Please sign in.'); end if;
  if not public.account_can_write(v_user) then
    return jsonb_build_object('error', 'Your account cannot send invites right now.');
  end if;
  if coalesce(array_length(p_invitee_ids, 1), 0) = 0 then
    return jsonb_build_object('ok', true, 'sent', 0);
  end if;

  select * into v_room from public.td_rooms where id = p_room_id for update;
  if not found or v_room.status <> 'lobby' or v_room.expires_at <= now() then
    return jsonb_build_object('error', 'This lobby is no longer accepting invitations.');
  end if;
  if not public.td_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'Only room members can invite friends.');
  end if;

  select coalesce(nullif(btrim(display_name), ''), username, 'A friend')
    into v_actor_name
    from public.profiles where id = v_user;

  -- Sorted invitee order prevents multi-invite deadlocks (<= 10 per call)
  for v_invitee in
    select distinct t.uid
      from unnest(p_invitee_ids) as t(uid)
     order by t.uid asc
     limit 10
  loop
    if v_invitee = v_user then continue; end if;

    -- Must be mutual friends and free of blocks
    if not exists (
      select 1
        from public.follows f1
        join public.follows f2
          on f2.follower_id = f1.followed_id and f2.followed_id = f1.follower_id
       where f1.follower_id = v_user and f1.followed_id = v_invitee
    ) then
      continue;
    end if;

    if exists (
      select 1 from public.user_blocks b
       where (b.blocker_id = v_user and b.blocked_id = v_invitee)
          or (b.blocker_id = v_invitee and b.blocked_id = v_user)
    ) then
      continue;
    end if;

    if public.td_is_room_member(p_room_id, v_invitee) then continue; end if;

    insert into public.td_room_invites (room_id, inviter_id, invitee_id, status, expires_at)
    values (p_room_id, v_user, v_invitee, 'pending', least(v_room.expires_at, now() + interval '4 hours'))
    on conflict (room_id, invitee_id) do update
      set status = 'pending',
          inviter_id = excluded.inviter_id,
          expires_at = excluded.expires_at,
          created_at = now()
    returning id into v_inv_id;

    perform public.create_notification(
      v_invitee,
      v_user,
      'game_invite',
      'td_room',
      p_room_id,
      jsonb_build_object(
        'inviteId', v_inv_id,
        'roomId', p_room_id,
        'title', v_actor_name || ' invited you to Truth or Dare',
        'detail', 'Tap to preview and join the party circle',
        'push_title', '🍾 Truth or Dare invite from ' || v_actor_name,
        'push_body', 'Tap to join the circle!',
        'push_url', '#game/td-invite/' || v_inv_id::text,
        'push_tag', 'td_invite:' || p_room_id::text
      )
    );

    v_sent := v_sent + 1;
  end loop;

  return jsonb_build_object('ok', true, 'sent', v_sent);
end;
$$;

revoke all on function public.td_invite_friends(uuid, uuid[]) from public, anon;
grant execute on function public.td_invite_friends(uuid, uuid[]) to authenticated;

-- ---------------------------------------------------------------------
-- 6. Lobby Setup, Host Management & Heartbeat RPCs
-- ---------------------------------------------------------------------

create or replace function public.td_touch_heartbeat(p_room_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
begin
  if v_user is null then return jsonb_build_object('ok', false); end if;

  update public.td_room_players
     set last_heartbeat_at = now()
   where room_id = p_room_id
     and user_id = v_user
     and is_active = true
     and last_heartbeat_at < now() - interval '15 seconds';

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.td_touch_heartbeat(uuid) from public, anon;
grant execute on function public.td_touch_heartbeat(uuid) to authenticated;

create or replace function public.td_set_ready(p_room_id uuid, p_is_ready boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_room public.td_rooms%rowtype;
begin
  if v_user is null then return jsonb_build_object('error', 'Please sign in.'); end if;

  select * into v_room from public.td_rooms where id = p_room_id for update;
  if not found or v_room.status <> 'lobby' then
    return jsonb_build_object('error', 'Readiness can only be toggled inside the lobby.');
  end if;
  if not public.td_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'You are no longer in this room.');
  end if;

  update public.td_room_players
     set is_ready = case when v_user = v_room.host_id then true else coalesce(p_is_ready, false) end,
         last_heartbeat_at = now()
   where room_id = p_room_id and user_id = v_user and is_active = true;

  update public.td_rooms
     set last_activity_at = now(),
         event_seq = event_seq + 1
   where id = p_room_id;

  return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(p_room_id, v_user));
end;
$$;

revoke all on function public.td_set_ready(uuid, boolean) from public, anon;
grant execute on function public.td_set_ready(uuid, boolean) to authenticated;

create or replace function public.td_update_setup(
  p_room_id          uuid,
  p_category_ids     text[],
  p_difficulty       text,
  p_allow_custom     boolean default true,
  p_turn_timeout_sec integer default 90
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user     uuid := auth.uid();
  v_room     public.td_rooms%rowtype;
  v_valid    text[];
  v_timeout  integer := least(greatest(coalesce(p_turn_timeout_sec, 90), 30), 300);
begin
  if v_user is null then return jsonb_build_object('error', 'Please sign in.'); end if;

  select * into v_room from public.td_rooms where id = p_room_id for update;
  if not found or v_room.host_id <> v_user then
    return jsonb_build_object('error', 'Only the host can update game setup.');
  end if;
  if v_room.status not in ('lobby', 'setup') then
    return jsonb_build_object('error', 'Setup is locked once rounds begin.');
  end if;
  if p_difficulty not in ('easy', 'medium', 'hard') then
    return jsonb_build_object('error', 'Invalid difficulty selection.');
  end if;

  select array_agg(id order by sort_order asc)
    into v_valid
    from public.td_categories
   where is_active = true and id = any(coalesce(p_category_ids, array[]::text[]));

  if coalesce(array_length(v_valid, 1), 0) = 0 then
    return jsonb_build_object('error', 'Select at least one valid category.');
  end if;

  update public.td_room_players
     set last_heartbeat_at = now()
   where room_id = p_room_id and user_id = v_user and is_active = true;

  update public.td_rooms
     set selected_category_ids = v_valid,
         difficulty = p_difficulty,
         allow_custom_prompts = coalesce(p_allow_custom, true),
         turn_timeout_sec = v_timeout,
         last_activity_at = now(),
         expires_at = greatest(expires_at, now() + interval '4 hours'),
         event_seq = event_seq + 1
   where id = p_room_id;

  return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(p_room_id, v_user));
end;
$$;

revoke all on function public.td_update_setup(uuid, text[], text, boolean, integer) from public, anon;
grant execute on function public.td_update_setup(uuid, text[], text, boolean, integer) to authenticated;

create or replace function public.td_start_match(
  p_room_id               uuid,
  p_first_spinner_user_id uuid default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user       uuid := auth.uid();
  v_room       public.td_rooms%rowtype;
  v_active_ids uuid[];
  v_unready    integer;
  v_spinner    uuid;
begin
  if v_user is null then return jsonb_build_object('error', 'Please sign in.'); end if;

  select * into v_room from public.td_rooms where id = p_room_id for update;
  if not found or v_room.host_id <> v_user then
    return jsonb_build_object('error', 'Only the room host can start the game.');
  end if;
  if v_room.status not in ('lobby', 'setup') then
    return jsonb_build_object('error', 'Game has already started.');
  end if;

  select array_agg(user_id order by seat_index asc, joined_at asc),
         count(*) filter (where user_id <> v_room.host_id and is_ready = false)
    into v_active_ids, v_unready
    from public.td_room_players
   where room_id = p_room_id and is_active = true;

  if coalesce(array_length(v_active_ids, 1), 0) < 2 then
    return jsonb_build_object('error', 'At least 2 active players are required to start.');
  end if;
  if v_unready > 0 then
    return jsonb_build_object('error', 'All players must mark Ready before starting.');
  end if;

  if p_first_spinner_user_id is not null and p_first_spinner_user_id = any(v_active_ids) then
    v_spinner := p_first_spinner_user_id;
  else
    v_spinner := v_active_ids[1 + (public.td_csprng_u32() % array_length(v_active_ids, 1))::int];
  end if;

  update public.td_room_players
     set last_heartbeat_at = now()
   where room_id = p_room_id and user_id = v_user and is_active = true;

  update public.td_rooms
     set status = 'playing',
         round_phase = 'idle',
         current_round_no = 1,
         current_spinner_id = v_spinner,
         last_selected_player_id = null,
         selected_player_id = null,
         spin_started_at = null,
         phase_deadline_at = now() + pg_catalog.make_interval(secs => v_room.turn_timeout_sec),
         last_activity_at = now(),
         expires_at = least(created_at + interval '24 hours', now() + interval '4 hours'),
         event_seq = event_seq + 1
   where id = p_room_id;

  return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(p_room_id, v_user));
end;
$$;

revoke all on function public.td_start_match(uuid, uuid) from public, anon;
grant execute on function public.td_start_match(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------
-- 7. Gameplay Turn Lifecycle RPCs (Authoritative Bottle Spin & Turns)
-- ---------------------------------------------------------------------

create or replace function public.td_spin_bottle(
  p_room_id            uuid,
  p_expected_event_seq bigint
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user          uuid := auth.uid();
  v_room          public.td_rooms%rowtype;
  v_active_ids    uuid[];
  v_eligible_ids  uuid[];
  v_active_cnt    integer;
  v_eligible_cnt  integer;
  v_target_user   uuid;
  v_target_seat   integer;
  v_extra_spins   integer;
  v_base_deg      double precision;
  v_jitter_deg    double precision;
  v_current_mod   double precision;
  v_target_mod    double precision;
  v_forward_delta double precision;
  v_final_deg     double precision;
begin
  if v_user is null then return jsonb_build_object('error', 'Please sign in.'); end if;

  select * into v_room from public.td_rooms where id = p_room_id for update;
  if not found or v_room.status <> 'playing' then
    return jsonb_build_object('error', 'This match is not active.');
  end if;
  if v_room.event_seq <> p_expected_event_seq then
    return jsonb_build_object(
      'error', 'Room state changed — refreshing.',
      'staleSeq', true,
      'room', public.td_room_snapshot_json(p_room_id, v_user)
    );
  end if;
  if v_room.round_phase <> 'idle' then
    return jsonb_build_object('error', 'Wait for the current round to finish.');
  end if;
  if v_user <> v_room.current_spinner_id then
    if not (v_user = v_room.host_id and v_room.phase_deadline_at is not null and now() > v_room.phase_deadline_at) then
      return jsonb_build_object('error', 'Only the current spinner can spin the bottle.');
    end if;
  end if;

  select array_agg(user_id order by seat_index asc, joined_at asc)
    into v_active_ids
    from public.td_room_players
   where room_id = p_room_id and is_active = true;

  v_active_cnt := coalesce(array_length(v_active_ids, 1), 0);
  if v_active_cnt < 2 then
    return jsonb_build_object('error', 'Need at least 2 active players.');
  end if;

  -- Exact 2-player vs 3-12 player eligibility parity with Phase 1
  if v_active_cnt >= 3 and v_room.last_selected_player_id is not null then
    select array_agg(u order by ord)
      into v_eligible_ids
      from unnest(v_active_ids) with ordinality as t(u, ord)
     where u <> v_room.current_spinner_id
       and u <> v_room.last_selected_player_id;
  end if;

  if coalesce(array_length(v_eligible_ids, 1), 0) = 0 then
    select array_agg(u order by ord)
      into v_eligible_ids
      from unnest(v_active_ids) with ordinality as t(u, ord)
     where u <> v_room.current_spinner_id;
  end if;

  v_eligible_cnt := coalesce(array_length(v_eligible_ids, 1), 0);
  if v_eligible_cnt = 0 then
    return jsonb_build_object('error', 'No eligible players available to select.');
  end if;

  v_target_user := v_eligible_ids[1 + (public.td_csprng_u32() % v_eligible_cnt)::int];

  select (ord - 1)::integer
    into v_target_seat
    from unnest(v_active_ids) with ordinality as t(u, ord)
   where u = v_target_user
   limit 1;

  v_extra_spins := 5 + (public.td_csprng_u32() % 3)::int;
  v_base_deg := (v_target_seat::double precision / v_active_cnt::double precision) * 360.0;
  v_jitter_deg := (((public.td_csprng_u32() % 1000)::double precision / 999.0) * 2.0 - 1.0)
                  * least(7.0, (360.0 / v_active_cnt::double precision) * 0.22);

  v_current_mod := mod((mod(v_room.bottle_angle_deg::numeric, 360) + 360)::numeric, 360)::double precision;
  v_target_mod  := mod((mod((v_base_deg + v_jitter_deg)::numeric, 360) + 360)::numeric, 360)::double precision;
  v_forward_delta := mod(((v_target_mod - v_current_mod + 360.0)::numeric), 360)::double precision;
  if v_forward_delta < 15.0 then
    v_forward_delta := v_forward_delta + 360.0;
  end if;

  v_final_deg := round((v_room.bottle_angle_deg + (v_extra_spins * 360.0) + v_forward_delta)::numeric, 2)::double precision;

  update public.td_room_players
     set last_heartbeat_at = now()
   where room_id = p_room_id and user_id = v_user and is_active = true;

  insert into public.td_rounds (
    room_id, round_no, spinner_user_id, selected_user_id, eligible_user_ids, target_angle_deg, outcome
  ) values (
    p_room_id, v_room.current_round_no, v_room.current_spinner_id, v_target_user, v_eligible_ids, v_final_deg, 'pending'
  )
  on conflict (room_id, round_no) do nothing;

  update public.td_rooms
     set round_phase = 'spinning',
         selected_player_id = v_target_user,
         bottle_angle_deg = v_final_deg,
         spin_started_at = now(),
         phase_deadline_at = now()
           + pg_catalog.make_interval(secs => (v_room.spin_duration_ms::double precision / 1000.0))
           + pg_catalog.make_interval(secs => v_room.turn_timeout_sec),
         last_activity_at = now(),
         expires_at = least(created_at + interval '24 hours', now() + interval '4 hours'),
         event_seq = event_seq + 1
   where id = p_room_id;

  return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(p_room_id, v_user));
end;
$$;

revoke all on function public.td_spin_bottle(uuid, bigint) from public, anon;
grant execute on function public.td_spin_bottle(uuid, bigint) to authenticated;

create or replace function public.td_choose_challenge(
  p_room_id           uuid,
  p_choice            text,
  p_expected_round_no integer
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user            uuid := auth.uid();
  v_room            public.td_rooms%rowtype;
  v_custom_id       uuid := null;
  v_sys_id          text := null;
  v_prompt_text     text := null;
  v_prompt_cat      text := null;
  v_prompt_diff     text := null;
begin
  if v_user is null then return jsonb_build_object('error', 'Please sign in.'); end if;
  if p_choice not in ('truth', 'dare') then
    return jsonb_build_object('error', 'Choose Truth or Dare.');
  end if;

  select * into v_room from public.td_rooms where id = p_room_id for update;
  if not found or v_room.status <> 'playing' then
    return jsonb_build_object('error', 'This match is not active.');
  end if;
  if v_room.current_round_no <> p_expected_round_no or v_room.round_phase <> 'spinning' then
    return jsonb_build_object(
      'error', 'Round state changed — refreshing.',
      'room', public.td_room_snapshot_json(p_room_id, v_user)
    );
  end if;

  if v_user <> v_room.selected_player_id then
    if not (v_user = v_room.host_id and v_room.phase_deadline_at is not null and now() > v_room.phase_deadline_at) then
      return jsonb_build_object('error', 'Only the selected player can choose Truth or Dare.');
    end if;
  end if;

  -- Strictly enforce full server spin duration (zero early selection bypass)
  if v_room.spin_started_at is null
     or now() < v_room.spin_started_at + (v_room.spin_duration_ms * interval '1 millisecond') then
    return jsonb_build_object('error', 'Wait for the emerald bottle to finish spinning.');
  end if;

  -- Priority 1: Approved unused custom prompt in selected categories
  select cp.id, cp.prompt_text, cp.category_id, cp.difficulty
    into v_custom_id, v_prompt_text, v_prompt_cat, v_prompt_diff
    from public.td_custom_prompts cp
   where cp.room_id = p_room_id
     and cp.status = 'approved'
     and cp.prompt_type = p_choice
     and cp.category_id = any(v_room.selected_category_ids)
     and cp.used_count = 0
   order by public.td_csprng_u32()
   limit 1
   for update;

  if v_custom_id is not null then
    update public.td_custom_prompts set used_count = used_count + 1 where id = v_custom_id;
  else
    -- Priority 2: Unused built-in prompt matching categories + difficulty
    select tp.id, tp.prompt_text, tp.category_id, tp.difficulty
      into v_sys_id, v_prompt_text, v_prompt_cat, v_prompt_diff
      from public.td_prompts tp
     where tp.is_active = true
       and tp.prompt_type = p_choice
       and tp.category_id = any(v_room.selected_category_ids)
       and tp.difficulty = v_room.difficulty
       and not exists (
         select 1 from public.td_rounds r
          where r.room_id = p_room_id and r.prompt_id = tp.id
       )
     order by public.td_csprng_u32()
     limit 1;

    -- Priority 3: Unused built-in prompt in selected categories (any difficulty)
    if v_sys_id is null then
      select tp.id, tp.prompt_text, tp.category_id, tp.difficulty
        into v_sys_id, v_prompt_text, v_prompt_cat, v_prompt_diff
        from public.td_prompts tp
       where tp.is_active = true
         and tp.prompt_type = p_choice
         and tp.category_id = any(v_room.selected_category_ids)
         and not exists (
           select 1 from public.td_rounds r
            where r.room_id = p_room_id and r.prompt_id = tp.id
         )
       order by public.td_csprng_u32()
       limit 1;
    end if;

    -- Priority 4: Graceful recycle matching choice & categories
    if v_sys_id is null then
      select tp.id, tp.prompt_text, tp.category_id, tp.difficulty
        into v_sys_id, v_prompt_text, v_prompt_cat, v_prompt_diff
        from public.td_prompts tp
       where tp.is_active = true
         and tp.prompt_type = p_choice
         and tp.category_id = any(v_room.selected_category_ids)
       order by public.td_csprng_u32()
       limit 1;
    end if;
  end if;

  if v_prompt_text is null then
    select tp.id, tp.prompt_text, tp.category_id, tp.difficulty
      into v_sys_id, v_prompt_text, v_prompt_cat, v_prompt_diff
      from public.td_prompts tp
     where tp.is_active = true and tp.prompt_type = p_choice
     order by public.td_csprng_u32()
     limit 1;
  end if;

  update public.td_room_players
     set last_heartbeat_at = now()
   where room_id = p_room_id and user_id = v_user and is_active = true;

  update public.td_rounds
     set chosen_type = p_choice,
         prompt_id = v_sys_id,
         custom_prompt_id = v_custom_id,
         prompt_text_snapshot = v_prompt_text,
         category_id = v_prompt_cat,
         difficulty = v_prompt_diff
   where room_id = p_room_id and round_no = v_room.current_round_no;

  update public.td_rooms
     set round_phase = 'active_challenge',
         phase_deadline_at = now() + pg_catalog.make_interval(secs => v_room.turn_timeout_sec),
         last_activity_at = now(),
         expires_at = least(created_at + interval '24 hours', now() + interval '4 hours'),
         event_seq = event_seq + 1
   where id = p_room_id;

  return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(p_room_id, v_user));
end;
$$;

revoke all on function public.td_choose_challenge(uuid, text, integer) from public, anon;
grant execute on function public.td_choose_challenge(uuid, text, integer) to authenticated;

create or replace function public.td_resolve_challenge(
  p_room_id           uuid,
  p_outcome           text,
  p_expected_round_no integer
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user   uuid := auth.uid();
  v_room   public.td_rooms%rowtype;
  v_round  public.td_rounds%rowtype;
begin
  if v_user is null then return jsonb_build_object('error', 'Please sign in.'); end if;
  if p_outcome not in ('completed', 'skipped', 'timeout_skipped') then
    return jsonb_build_object('error', 'Invalid challenge outcome.');
  end if;

  select * into v_room from public.td_rooms where id = p_room_id for update;
  if not found or v_room.status <> 'playing' then
    return jsonb_build_object('error', 'This match is not active.');
  end if;
  if v_room.current_round_no <> p_expected_round_no or v_room.round_phase <> 'active_challenge' then
    return jsonb_build_object(
      'error', 'Round state changed — refreshing.',
      'room', public.td_room_snapshot_json(p_room_id, v_user)
    );
  end if;
  if v_user <> v_room.selected_player_id and v_user <> v_room.host_id then
    return jsonb_build_object('error', 'Only the selected player or host can resolve this challenge.');
  end if;

  select * into v_round
    from public.td_rounds
   where room_id = p_room_id and round_no = v_room.current_round_no
   for update;

  if v_round.id is null or v_round.outcome <> 'pending' then
    return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(p_room_id, v_user));
  end if;

  update public.td_room_players
     set truths_done = truths_done + case when p_outcome = 'completed' and v_round.chosen_type = 'truth' then 1 else 0 end,
         dares_done  = dares_done  + case when p_outcome = 'completed' and v_round.chosen_type = 'dare'  then 1 else 0 end,
         skips_used  = skips_used  + case when p_outcome in ('skipped', 'timeout_skipped') then 1 else 0 end
   where room_id = p_room_id and user_id = v_round.selected_user_id;

  update public.td_room_players
     set last_heartbeat_at = now()
   where room_id = p_room_id and user_id = v_user and is_active = true;

  update public.td_rounds
     set outcome = p_outcome,
         completed_at = now()
   where id = v_round.id;

  update public.td_rooms
     set round_phase = 'round_complete',
         phase_deadline_at = now() + pg_catalog.make_interval(secs => v_room.turn_timeout_sec),
         last_activity_at = now(),
         expires_at = least(created_at + interval '24 hours', now() + interval '4 hours'),
         event_seq = event_seq + 1
   where id = p_room_id;

  return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(p_room_id, v_user));
end;
$$;

revoke all on function public.td_resolve_challenge(uuid, text, integer) from public, anon;
grant execute on function public.td_resolve_challenge(uuid, text, integer) to authenticated;

create or replace function public.td_advance_turn(
  p_room_id           uuid,
  p_expected_round_no integer
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user         uuid := auth.uid();
  v_room         public.td_rooms%rowtype;
  v_next_spinner uuid;
begin
  if v_user is null then return jsonb_build_object('error', 'Please sign in.'); end if;

  select * into v_room from public.td_rooms where id = p_room_id for update;
  if not found or v_room.status <> 'playing' then
    return jsonb_build_object('error', 'This match is not active.');
  end if;
  if v_room.current_round_no <> p_expected_round_no or v_room.round_phase <> 'round_complete' then
    return jsonb_build_object(
      'error', 'Round state changed — refreshing.',
      'room', public.td_room_snapshot_json(p_room_id, v_user)
    );
  end if;
  if v_user <> v_room.selected_player_id and v_user <> v_room.host_id then
    return jsonb_build_object('error', 'Only the selected player or host can start the next turn.');
  end if;

  if public.td_is_room_member(p_room_id, v_room.selected_player_id) then
    v_next_spinner := v_room.selected_player_id;
  else
    v_next_spinner := public.td_pick_next_clockwise_player(p_room_id, v_room.current_spinner_id);
  end if;

  update public.td_room_players
     set last_heartbeat_at = now()
   where room_id = p_room_id and user_id = v_user and is_active = true;

  update public.td_rooms
     set current_spinner_id = v_next_spinner,
         last_selected_player_id = v_room.selected_player_id,
         selected_player_id = null,
         spin_started_at = null,
         current_round_no = v_room.current_round_no + 1,
         round_phase = 'idle',
         phase_deadline_at = now() + pg_catalog.make_interval(secs => v_room.turn_timeout_sec),
         last_activity_at = now(),
         expires_at = least(created_at + interval '24 hours', now() + interval '4 hours'),
         event_seq = event_seq + 1
   where id = p_room_id;

  return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(p_room_id, v_user));
end;
$$;

revoke all on function public.td_advance_turn(uuid, integer) from public, anon;
grant execute on function public.td_advance_turn(uuid, integer) to authenticated;

create or replace function public.td_host_skip_stalled_turn(
  p_room_id            uuid,
  p_expected_event_seq bigint
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user         uuid := auth.uid();
  v_room         public.td_rooms%rowtype;
  v_next_spinner uuid;
begin
  if v_user is null then return jsonb_build_object('error', 'Please sign in.'); end if;

  select * into v_room from public.td_rooms where id = p_room_id for update;
  if not found or v_room.host_id <> v_user then
    return jsonb_build_object('error', 'Only the host can skip a timed-out turn.');
  end if;
  if v_room.status <> 'playing' then
    return jsonb_build_object('error', 'Match is not playing.');
  end if;
  if v_room.event_seq <> p_expected_event_seq then
    return jsonb_build_object('error', 'Room updated — refreshing.', 'room', public.td_room_snapshot_json(p_room_id, v_user));
  end if;
  if v_room.phase_deadline_at is null or now() <= v_room.phase_deadline_at then
    return jsonb_build_object('error', 'Wait until the turn timeout finishes before skipping.');
  end if;

  if v_room.round_phase in ('spinning', 'active_challenge') then
    update public.td_room_players
       set skips_used = skips_used + 1
     where room_id = p_room_id and user_id = v_room.selected_player_id;

    update public.td_rounds
       set outcome = 'timeout_skipped',
           completed_at = now()
     where room_id = p_room_id and round_no = v_room.current_round_no and outcome = 'pending';

    v_next_spinner := public.td_pick_next_clockwise_player(
      p_room_id,
      coalesce(v_room.selected_player_id, v_room.current_spinner_id)
    );

    update public.td_rooms
       set current_spinner_id = v_next_spinner,
           last_selected_player_id = v_room.selected_player_id,
           selected_player_id = null,
           spin_started_at = null,
           current_round_no = v_room.current_round_no + 1,
           round_phase = 'idle',
           phase_deadline_at = now() + pg_catalog.make_interval(secs => v_room.turn_timeout_sec),
           last_activity_at = now(),
           event_seq = event_seq + 1
     where id = p_room_id;
  elsif v_room.round_phase = 'round_complete' then
    v_next_spinner := case
      when public.td_is_room_member(p_room_id, v_room.selected_player_id) then v_room.selected_player_id
      else public.td_pick_next_clockwise_player(p_room_id, v_room.current_spinner_id)
    end;
    update public.td_rooms
       set current_spinner_id = v_next_spinner,
           last_selected_player_id = v_room.selected_player_id,
           selected_player_id = null,
           spin_started_at = null,
           current_round_no = v_room.current_round_no + 1,
           round_phase = 'idle',
           phase_deadline_at = now() + pg_catalog.make_interval(secs => v_room.turn_timeout_sec),
           last_activity_at = now(),
           event_seq = event_seq + 1
     where id = p_room_id;
  else
    -- Stalled in idle spinner selection -> advance clockwise
    v_next_spinner := public.td_pick_next_clockwise_player(p_room_id, v_room.current_spinner_id);
    update public.td_rooms
       set current_spinner_id = v_next_spinner,
           phase_deadline_at = now() + pg_catalog.make_interval(secs => v_room.turn_timeout_sec),
           last_activity_at = now(),
           event_seq = event_seq + 1
     where id = p_room_id;
  end if;

  update public.td_room_players
     set last_heartbeat_at = now()
   where room_id = p_room_id and user_id = v_user and is_active = true;

  return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(p_room_id, v_user));
end;
$$;

revoke all on function public.td_host_skip_stalled_turn(uuid, bigint) from public, anon;
grant execute on function public.td_host_skip_stalled_turn(uuid, bigint) to authenticated;

-- ---------------------------------------------------------------------
-- 8. Host Transfer, Grace Claim & Leave/Kick Lifecycle RPCs
-- ---------------------------------------------------------------------

create or replace function public.td_transfer_host(p_room_id uuid, p_new_host_user_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_room public.td_rooms%rowtype;
begin
  if v_user is null then return jsonb_build_object('error', 'Please sign in.'); end if;

  select * into v_room from public.td_rooms where id = p_room_id for update;
  if not found or v_room.host_id <> v_user then
    return jsonb_build_object('error', 'Only the host can transfer ownership.');
  end if;
  if not public.td_is_room_member(p_room_id, p_new_host_user_id) then
    return jsonb_build_object('error', 'Target player is not active in this room.');
  end if;

  update public.td_rooms
     set host_id = p_new_host_user_id,
         last_activity_at = now(),
         event_seq = event_seq + 1
   where id = p_room_id;

  update public.td_room_players
     set is_ready = true
   where room_id = p_room_id and user_id = p_new_host_user_id;

  return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(p_room_id, v_user));
end;
$$;

revoke all on function public.td_transfer_host(uuid, uuid) from public, anon;
grant execute on function public.td_transfer_host(uuid, uuid) to authenticated;

create or replace function public.td_claim_host(p_room_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user     uuid := auth.uid();
  v_room     public.td_rooms%rowtype;
  v_host_hb  timestamptz;
  v_winner   uuid;
begin
  if v_user is null then return jsonb_build_object('error', 'Please sign in.'); end if;

  select * into v_room from public.td_rooms where id = p_room_id for update;
  if not found or v_room.status in ('completed', 'cancelled') then
    return jsonb_build_object('error', 'This room is closed.');
  end if;
  if not public.td_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'Only active members can claim host.');
  end if;

  if v_room.host_id = v_user then
    update public.td_room_players set last_heartbeat_at = now() where room_id = p_room_id and user_id = v_user;
    return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(p_room_id, v_user));
  end if;

  select p.last_heartbeat_at into v_host_hb
    from public.td_room_players p
   where p.room_id = p_room_id and p.user_id = v_room.host_id and p.is_active = true
   for update;

  if v_host_hb is not null and v_host_hb >= now() - interval '60 seconds' then
    return jsonb_build_object('error', 'Host is still active or within the 60s reconnect window.');
  end if;

  -- Mark caller active now first, then pick earliest online member deterministically
  update public.td_room_players
     set last_heartbeat_at = now()
   where room_id = p_room_id and user_id = v_user and is_active = true;

  select rp.user_id into v_winner
    from public.td_room_players rp
   where rp.room_id = p_room_id
     and rp.is_active = true
     and rp.user_id <> v_room.host_id
     and rp.last_heartbeat_at >= now() - interval '45 seconds'
   order by rp.joined_at asc, rp.seat_index asc
   limit 1;

  if v_winner is null then v_winner := v_user; end if;

  update public.td_rooms
     set host_id = v_winner,
         last_activity_at = now(),
         event_seq = event_seq + 1
   where id = p_room_id;

  update public.td_room_players
     set is_ready = true
   where room_id = p_room_id and user_id = v_winner;

  return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(p_room_id, v_user));
end;
$$;

revoke all on function public.td_claim_host(uuid) from public, anon;
grant execute on function public.td_claim_host(uuid) to authenticated;

create or replace function public.td_leave_or_kick(
  p_room_id        uuid,
  p_target_user_id uuid default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user         uuid := auth.uid();
  v_room         public.td_rooms%rowtype;
  v_victim       uuid := coalesce(p_target_user_id, v_user);
  v_remaining    integer;
  v_next_host    uuid;
  v_next_spinner uuid;
begin
  if v_user is null then return jsonb_build_object('error', 'Please sign in.'); end if;

  -- Canonical lock order: 2 (td_rooms) -> 3 (td_room_players) -> 4 (td_room_invites) -> 6 (td_rounds)
  select * into v_room from public.td_rooms where id = p_room_id for update;
  if not found then return jsonb_build_object('ok', true); end if;

  if v_victim <> v_user and v_room.host_id <> v_user then
    return jsonb_build_object('error', 'Only the host can remove other players.');
  end if;

  if v_room.status = 'lobby' and v_victim <> v_user then
    update public.td_room_players
       set is_active = false, was_kicked = true, is_ready = false
     where room_id = p_room_id and user_id = v_victim;
  else
    update public.td_room_players
       set is_active = false,
           was_kicked = (v_victim <> v_user),
           is_ready = false
     where room_id = p_room_id and user_id = v_victim;
  end if;

  if v_victim <> v_user then
    update public.td_room_invites
       set status = 'revoked'
     where room_id = p_room_id and invitee_id = v_victim and status = 'pending';
  end if;

  select count(*)::integer into v_remaining
    from public.td_room_players
   where room_id = p_room_id and is_active = true;

  if v_remaining = 0 or (v_room.status in ('setup', 'playing') and v_remaining < 2) then
    update public.td_rounds
       set outcome = 'cancelled', completed_at = now()
     where room_id = p_room_id and round_no = v_room.current_round_no and outcome = 'pending';

    update public.td_rooms
       set status = case when v_room.current_round_no > 1 then 'completed' else 'cancelled' end,
           round_phase = 'idle',
           event_seq = event_seq + 1
     where id = p_room_id;

    update public.td_room_invites
       set status = 'expired'
     where room_id = p_room_id and status = 'pending';

    return jsonb_build_object('ok', true, 'roomClosed', true);
  end if;

  -- Compact lobby seat indices cleanly when still in lobby
  if v_room.status = 'lobby' then
    with reordered as (
      select id, (row_number() over (order by seat_index asc, joined_at asc) - 1)::integer as new_seat
        from public.td_room_players
       where room_id = p_room_id and is_active = true
    )
    update public.td_room_players rp
       set seat_index = reordered.new_seat
      from reordered
     where rp.id = reordered.id;
  end if;

  -- Host migration if leaving player was host
  if v_victim = v_room.host_id then
    select user_id into v_next_host
      from public.td_room_players
     where room_id = p_room_id and is_active = true
     order by joined_at asc, seat_index asc
     limit 1;

    update public.td_rooms set host_id = v_next_host where id = p_room_id;
    update public.td_room_players set is_ready = true where room_id = p_room_id and user_id = v_next_host;
  end if;

  -- Safe mid-turn pointer healing when departing player is spinner or target
  if v_room.status = 'playing' then
    if v_room.round_phase = 'idle' and v_victim = v_room.current_spinner_id then
      v_next_spinner := public.td_pick_next_clockwise_player(p_room_id, v_victim);
      update public.td_rooms
         set current_spinner_id = v_next_spinner,
             phase_deadline_at = now() + pg_catalog.make_interval(secs => v_room.turn_timeout_sec)
       where id = p_room_id;

    elsif v_room.round_phase = 'spinning' and v_victim = v_room.selected_player_id then
      update public.td_rounds
         set outcome = 'cancelled', completed_at = now()
       where room_id = p_room_id and round_no = v_room.current_round_no and outcome = 'pending';
      v_next_spinner := coalesce(
        case when public.td_is_room_member(p_room_id, v_room.current_spinner_id) then v_room.current_spinner_id else null end,
        public.td_pick_next_clockwise_player(p_room_id, v_victim)
      );
      update public.td_rooms
         set current_spinner_id = v_next_spinner,
             selected_player_id = null,
             spin_started_at = null,
             current_round_no = v_room.current_round_no + 1,
             round_phase = 'idle',
             phase_deadline_at = now() + pg_catalog.make_interval(secs => v_room.turn_timeout_sec)
       where id = p_room_id;

    elsif v_room.round_phase = 'active_challenge' and v_victim = v_room.selected_player_id then
      update public.td_rounds
         set outcome = 'skipped', completed_at = now()
       where room_id = p_room_id and round_no = v_room.current_round_no and outcome = 'pending';
      v_next_spinner := public.td_pick_next_clockwise_player(p_room_id, v_victim);
      update public.td_rooms
         set current_spinner_id = v_next_spinner,
             last_selected_player_id = null,
             selected_player_id = null,
             spin_started_at = null,
             current_round_no = v_room.current_round_no + 1,
             round_phase = 'idle',
             phase_deadline_at = now() + pg_catalog.make_interval(secs => v_room.turn_timeout_sec)
       where id = p_room_id;

    elsif v_room.round_phase = 'round_complete' and v_victim = v_room.selected_player_id then
      v_next_spinner := public.td_pick_next_clockwise_player(p_room_id, v_victim);
      update public.td_rooms
         set current_spinner_id = v_next_spinner,
             last_selected_player_id = null,
             selected_player_id = null,
             spin_started_at = null,
             current_round_no = v_room.current_round_no + 1,
             round_phase = 'idle',
             phase_deadline_at = now() + pg_catalog.make_interval(secs => v_room.turn_timeout_sec)
       where id = p_room_id;
    end if;
  end if;

  update public.td_rooms
     set last_activity_at = now(),
         event_seq = event_seq + 1
   where id = p_room_id;

  if v_victim = v_user then
    return jsonb_build_object('ok', true, 'left', true);
  end if;
  return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(p_room_id, v_user));
end;
$$;

revoke all on function public.td_leave_or_kick(uuid, uuid) from public, anon;
grant execute on function public.td_leave_or_kick(uuid, uuid) to authenticated;

create or replace function public.td_end_game(p_room_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_room public.td_rooms%rowtype;
begin
  if v_user is null then return jsonb_build_object('error', 'Please sign in.'); end if;

  select * into v_room from public.td_rooms where id = p_room_id for update;
  if not found or v_room.host_id <> v_user then
    return jsonb_build_object('error', 'Only the room host can end the game.');
  end if;

  update public.td_rounds
     set outcome = 'cancelled', completed_at = now()
   where room_id = p_room_id and round_no = v_room.current_round_no and outcome = 'pending';

  update public.td_rooms
     set status = 'completed',
         round_phase = 'idle',
         expires_at = greatest(expires_at, now() + interval '24 hours'),
         last_activity_at = now(),
         event_seq = event_seq + 1
   where id = p_room_id;

  update public.td_room_invites
     set status = 'expired'
   where room_id = p_room_id and status = 'pending';

  return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(p_room_id, v_user));
end;
$$;

revoke all on function public.td_end_game(uuid) from public, anon;
grant execute on function public.td_end_game(uuid) to authenticated;

-- ---------------------------------------------------------------------
-- 9. Custom Prompts & Abuse Reporting RPCs
-- ---------------------------------------------------------------------

create or replace function public.td_submit_custom_prompt(
  p_room_id     uuid,
  p_category_id text,
  p_type        text,
  p_difficulty  text,
  p_text        text
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user   uuid := auth.uid();
  v_rl     jsonb;
  v_room   public.td_rooms%rowtype;
  v_clean  text := left(regexp_replace(btrim(coalesce(p_text, '')), '\s+', ' ', 'g'), 220);
  v_cnt    integer;
  v_status text;
begin
  if v_user is null then return jsonb_build_object('error', 'Please sign in.'); end if;
  if not public.account_can_write(v_user) then
    return jsonb_build_object('error', 'Your account cannot submit custom prompts right now.');
  end if;
  if char_length(v_clean) < 6 then
    return jsonb_build_object('error', 'Question must be at least 6 characters long.');
  end if;
  if p_type not in ('truth', 'dare') then
    return jsonb_build_object('error', 'Invalid prompt type.');
  end if;
  if p_difficulty not in ('easy', 'medium', 'hard') then
    return jsonb_build_object('error', 'Invalid difficulty.');
  end if;
  if not exists (select 1 from public.td_categories c where c.id = p_category_id and c.is_active = true) then
    return jsonb_build_object('error', 'Invalid category.');
  end if;

  -- Lock order 1 -> 2 -> 3 -> 5
  v_rl := public.td_rate_limit_check_and_hit(v_user, 'td_submit_prompt', 60, 5, 60);
  if coalesce((v_rl ->> 'allowed')::boolean, false) = false then
    return jsonb_build_object('error', 'Submitting too quickly. Wait a minute before sending more.');
  end if;

  select * into v_room from public.td_rooms where id = p_room_id for update;
  if not found or v_room.status in ('completed', 'cancelled') then
    return jsonb_build_object('error', 'Room is closed.');
  end if;
  if not v_room.allow_custom_prompts then
    return jsonb_build_object('error', 'Custom questions are disabled by the host.');
  end if;
  if not public.td_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'Only room members can submit questions.');
  end if;

  select count(*)::integer into v_cnt
    from public.td_custom_prompts
   where room_id = p_room_id and author_id = v_user;
  if v_cnt >= 15 then
    return jsonb_build_object('error', 'Limit of 15 custom questions per player reached.');
  end if;

  v_status := case when v_user = v_room.host_id then 'approved' else 'pending' end;

  insert into public.td_custom_prompts (
    room_id, author_id, category_id, prompt_type, difficulty, prompt_text, status,
    reviewed_by
  ) values (
    p_room_id, v_user, p_category_id, p_type, p_difficulty, v_clean, v_status,
    case when v_status = 'approved' then v_user else null end
  );

  update public.td_room_players
     set last_heartbeat_at = now()
   where room_id = p_room_id and user_id = v_user and is_active = true;

  update public.td_rooms
     set last_activity_at = now(),
         event_seq = event_seq + 1
   where id = p_room_id;

  return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(p_room_id, v_user));
end;
$$;

revoke all on function public.td_submit_custom_prompt(uuid, text, text, text, text) from public, anon;
grant execute on function public.td_submit_custom_prompt(uuid, text, text, text, text) to authenticated;

create or replace function public.td_review_custom_prompt(
  p_room_id   uuid,
  p_prompt_id uuid,
  p_decision  text
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_room public.td_rooms%rowtype;
begin
  if v_user is null then return jsonb_build_object('error', 'Please sign in.'); end if;
  if p_decision not in ('approved', 'rejected') then
    return jsonb_build_object('error', 'Decision must be approved or rejected.');
  end if;

  select * into v_room from public.td_rooms where id = p_room_id for update;
  if not found or v_room.host_id <> v_user then
    return jsonb_build_object('error', 'Only the host can moderate custom questions.');
  end if;

  update public.td_custom_prompts
     set status = p_decision,
         reviewed_by = v_user
   where id = p_prompt_id and room_id = p_room_id;

  update public.td_room_players
     set last_heartbeat_at = now()
   where room_id = p_room_id and user_id = v_user and is_active = true;

  update public.td_rooms
     set last_activity_at = now(),
         event_seq = event_seq + 1
   where id = p_room_id;

  return jsonb_build_object('ok', true, 'room', public.td_room_snapshot_json(p_room_id, v_user));
end;
$$;

revoke all on function public.td_review_custom_prompt(uuid, uuid, text) from public, anon;
grant execute on function public.td_review_custom_prompt(uuid, uuid, text) to authenticated;

create or replace function public.td_report_content(
  p_room_id          uuid,
  p_report_type      text,
  p_reason           text,
  p_custom_prompt_id uuid default null,
  p_reported_user_id uuid default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user        uuid := auth.uid();
  v_rl          jsonb;
  v_room        public.td_rooms%rowtype;
  v_clean       text := left(btrim(coalesce(p_reason, '')), 300);
  v_inserted_id uuid := null;
  v_report_cnt  integer := 0;
begin
  if v_user is null then return jsonb_build_object('error', 'Please sign in.'); end if;
  if not public.account_can_write(v_user) then
    return jsonb_build_object('error', 'Your account cannot submit reports right now.');
  end if;
  if p_report_type not in ('custom_prompt', 'player_behavior', 'room_behavior') then
    return jsonb_build_object('error', 'Invalid report type.');
  end if;
  if char_length(v_clean) < 3 then
    return jsonb_build_object('error', 'Provide a brief reason for your report.');
  end if;

  -- Lock order 1 -> 2 -> 3 -> 5 -> 7
  v_rl := public.td_rate_limit_check_and_hit(v_user, 'td_report', 600, 8, 120);
  if coalesce((v_rl ->> 'allowed')::boolean, false) = false then
    return jsonb_build_object('error', 'Report limit reached. Try again later.');
  end if;

  select * into v_room from public.td_rooms where id = p_room_id for update;
  if not found then
    return jsonb_build_object('error', 'Room not found.');
  end if;

  -- Reporter must belong to this room's player roster
  if not exists (
    select 1 from public.td_room_players rp
     where rp.room_id = p_room_id and rp.user_id = v_user
  ) then
    return jsonb_build_object('error', 'Only participants in this room can file a report.');
  end if;

  if p_report_type = 'custom_prompt' then
    if p_custom_prompt_id is null or p_reported_user_id is not null then
      return jsonb_build_object('error', 'Invalid custom prompt report parameters.');
    end if;
    if not exists (
      select 1 from public.td_custom_prompts cp
       where cp.id = p_custom_prompt_id and cp.room_id = p_room_id and cp.author_id <> v_user
    ) then
      return jsonb_build_object('error', 'Prompt not found in this room.');
    end if;

    insert into public.td_reports (room_id, reporter_id, report_type, custom_prompt_id, reported_user_id, reason)
    values (p_room_id, v_user, 'custom_prompt', p_custom_prompt_id, null, v_clean)
    on conflict (reporter_id, custom_prompt_id) where report_type = 'custom_prompt' do nothing
    returning id into v_inserted_id;

    if v_inserted_id is not null then
      select count(*)::integer into v_report_cnt
        from public.td_reports r
       where r.report_type = 'custom_prompt' and r.custom_prompt_id = p_custom_prompt_id;

      if v_report_cnt >= 2 then
        update public.td_custom_prompts
           set status = 'rejected'
         where id = p_custom_prompt_id and status <> 'rejected';
        update public.td_rooms set event_seq = event_seq + 1 where id = p_room_id;
      end if;
    end if;

  elsif p_report_type = 'player_behavior' then
    if p_reported_user_id is null or p_custom_prompt_id is not null or p_reported_user_id = v_user then
      return jsonb_build_object('error', 'Invalid player report target.');
    end if;
    if not exists (
      select 1 from public.td_room_players rp
       where rp.room_id = p_room_id and rp.user_id = p_reported_user_id
    ) then
      return jsonb_build_object('error', 'Target player was not seated in this room.');
    end if;

    insert into public.td_reports (room_id, reporter_id, report_type, custom_prompt_id, reported_user_id, reason)
    values (p_room_id, v_user, 'player_behavior', null, p_reported_user_id, v_clean)
    on conflict (reporter_id, room_id, reported_user_id) where report_type = 'player_behavior' do nothing
    returning id into v_inserted_id;

  else -- room_behavior
    if p_custom_prompt_id is not null or p_reported_user_id is not null then
      return jsonb_build_object('error', 'Room reports cannot specify prompt or user targets.');
    end if;

    insert into public.td_reports (room_id, reporter_id, report_type, custom_prompt_id, reported_user_id, reason)
    values (p_room_id, v_user, 'room_behavior', null, null, v_clean)
    on conflict (reporter_id, room_id) where report_type = 'room_behavior' do nothing
    returning id into v_inserted_id;
  end if;

  if v_inserted_id is null then
    return jsonb_build_object('ok', true, 'alreadyReported', true);
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.td_report_content(uuid, text, text, uuid, uuid) from public, anon;
grant execute on function public.td_report_content(uuid, text, text, uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------
-- 10. Active-Safe Expiry Sweep & pg_cron Scheduling
-- ---------------------------------------------------------------------

create or replace function public.td_cleanup_expired_rooms()
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_room   public.td_rooms%rowtype;
  v_closed integer := 0;
begin
  -- Level 1 purge runs first in its own statement before locking any Level 2 room rows
  delete from public.td_rate_limits
   where window_started_at < now() - interval '1 hour'
     and (locked_until is null or locked_until < now());

  -- Deterministic id ASC order + SKIP LOCKED ensures zero blocking or deadlocks
  for v_room in
    select *
      from public.td_rooms
     where status in ('lobby', 'setup', 'playing')
       and expires_at <= now()
       and last_activity_at <= now() - interval '2 hours'
     order by id asc
     for update skip locked
  loop
    -- Never interrupt a match while any seated player still has an active heartbeat (< 15m)
    if exists (
      select 1 from public.td_room_players rp
       where rp.room_id = v_room.id
         and rp.is_active = true
         and rp.last_heartbeat_at > now() - interval '15 minutes'
    ) then
      continue;
    end if;

    update public.td_rooms
       set status = case when v_room.current_round_no > 1 then 'completed' else 'cancelled' end,
           round_phase = 'idle',
           event_seq = event_seq + 1
     where id = v_room.id;

    update public.td_room_invites
       set status = 'expired'
     where room_id = v_room.id and status = 'pending';

    v_closed := v_closed + 1;
  end loop;

  return v_closed;
end;
$$;

revoke all on function public.td_cleanup_expired_rooms() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid)
       from cron.job
      where jobname = 'td_cleanup_sweep';

    perform cron.schedule(
      'td_cleanup_sweep',
      '*/15 * * * *',
      $cron$select public.td_cleanup_expired_rooms()$cron$
    );
  end if;
exception
  when others then
    null; -- Safe fallback if pg_cron privilege differs cleanly in local test sandboxes
end $$;

-- ---------------------------------------------------------------------
-- 11. Realtime Publication + REPLICA IDENTITY FULL
-- ---------------------------------------------------------------------

alter table public.td_rooms          replica identity full;
alter table public.td_room_players   replica identity full;
alter table public.td_custom_prompts replica identity full;
alter table public.td_rounds         replica identity full;
alter table public.td_room_invites   replica identity full;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'td_rooms') then
      alter publication supabase_realtime add table public.td_rooms;
    end if;
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'td_room_players') then
      alter publication supabase_realtime add table public.td_room_players;
    end if;
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'td_custom_prompts') then
      alter publication supabase_realtime add table public.td_custom_prompts;
    end if;
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'td_rounds') then
      alter publication supabase_realtime add table public.td_rounds;
    end if;
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'td_room_invites') then
      alter publication supabase_realtime add table public.td_room_invites;
    end if;
  end if;
end $$;

/* =====================================================================
   NON-CASCADING ROLLBACK RUNBOOK (Emergency Use Only)
   ---------------------------------------------------------------------
   do $$
   begin
     if exists (select 1 from pg_extension where extname = 'pg_cron') then
       perform cron.unschedule(jobid) from cron.job where jobname = 'td_cleanup_sweep';
     end if;
   end $$;

   alter publication supabase_realtime drop table if exists
     public.td_rooms, public.td_room_players, public.td_custom_prompts,
     public.td_rounds, public.td_room_invites;

   drop function if exists
     public.td_cleanup_expired_rooms(),
     public.td_report_content(uuid, text, text, uuid, uuid),
     public.td_review_custom_prompt(uuid, uuid, text),
     public.td_submit_custom_prompt(uuid, text, text, text, text),
     public.td_end_game(uuid),
     public.td_leave_or_kick(uuid, uuid),
     public.td_claim_host(uuid),
     public.td_transfer_host(uuid, uuid),
     public.td_host_skip_stalled_turn(uuid, bigint),
     public.td_advance_turn(uuid, integer),
     public.td_resolve_challenge(uuid, text, integer),
     public.td_choose_challenge(uuid, text, integer),
     public.td_spin_bottle(uuid, bigint),
     public.td_start_match(uuid, uuid),
     public.td_update_setup(uuid, text[], text, boolean, integer),
     public.td_set_ready(uuid, boolean),
     public.td_touch_heartbeat(uuid),
     public.td_invite_friends(uuid, uuid[]),
     public.td_revoke_invite(uuid),
     public.td_respond_invite(uuid, boolean),
     public.td_get_invite_detail(uuid),
     public.td_list_my_invites(),
     public.td_list_friend_lobbies(),
     public.td_get_room_snapshot(uuid),
     public.td_join_room(text, uuid),
     public.td_create_room(text, integer, text),
     public.td_room_snapshot_json(uuid, uuid),
     public.td_pick_next_clockwise_player(uuid, uuid),
     public.td_rate_limit_check_and_hit(uuid, text, integer, integer, integer),
     public.td_generate_room_code(),
     public.td_csprng_u32(),
     public.td_is_room_host(uuid, uuid),
     public.td_is_room_member(uuid, uuid);

   drop table if exists
     public.td_reports,
     public.td_rate_limits,
     public.td_rounds,
     public.td_custom_prompts,
     public.td_room_invites,
     public.td_room_players,
     public.td_rooms,
     public.td_prompts,
     public.td_categories;

   delete from public.game_catalog
    where key = 'truth_or_dare'
      and coalesce((config ->> 'seededBy0097')::boolean, false) = true;
   ===================================================================== */
