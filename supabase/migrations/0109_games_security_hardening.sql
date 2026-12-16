-- ============================================================================
-- CAMPUS GAMES — PHASE 2.5 SECURITY & PRODUCTION HARDENING
-- Non-destructive RPC & Realtime hardening for Skribbl Campus (0107) and
-- Imposter: Campus Edition (0108). Safe to re-run idempotently.
--
-- Fixes addressed:
--   1. Prevent room-membership user enumeration via sk_is_room_member / imp_is_room_member.
--   2. Enforce server phase/turn deadlines inside sk_submit_guess, imp_submit_clue,
--      and imp_submit_final_guess under FOR UPDATE locking.
--   3. Guard against NULL auth.uid() SQL three-valued logic (<> v_user) in host/turn RPCs.
--   4. Ensure Realtime tables exist in supabase_realtime publication idempotently.
-- ============================================================================

-- 1. Lock down membership helper RPCs so callers can ONLY query their own auth.uid()
create or replace function public.sk_is_room_member(p_room uuid, p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select auth.uid() is not null
     and (p_user is null or p_user = auth.uid())
     and exists (
       select 1 from public.sk_room_players p
        where p.room_id = p_room
          and p.user_id = auth.uid()
          and p.is_active = true
     );
$$;

revoke all on function public.sk_is_room_member(uuid, uuid) from public, anon;
grant execute on function public.sk_is_room_member(uuid, uuid) to authenticated;

create or replace function public.imp_is_room_member(p_room uuid, p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select auth.uid() is not null
     and (p_user is null or p_user = auth.uid())
     and exists (
       select 1 from public.imp_room_players p
        where p.room_id = p_room
          and p.user_id = auth.uid()
          and p.is_active = true
     );
$$;

revoke all on function public.imp_is_room_member(uuid, uuid) from public, anon;
grant execute on function public.imp_is_room_member(uuid, uuid) to authenticated;

-- 2. Harden Skribbl guess deadline & null-safe host guards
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
  if v_room.turn_ends_at is null or v_now >= v_room.turn_ends_at then
    return jsonb_build_object('error', 'Turn time expired — guesses are closed.');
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
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in.');
  end if;
  select * into v_room from public.sk_rooms where id = p_room_id for update;
  if not found or v_room.host_id is distinct from v_user then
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
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in.');
  end if;
  select * into v_room from public.sk_rooms where id = p_room_id for update;
  if not found or v_room.host_id is distinct from v_user then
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
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in.');
  end if;
  select * into v_room from public.sk_rooms where id = p_room_id for update;
  if not found or v_room.host_id is distinct from v_user then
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

-- 3. Harden Imposter clue/final-guess deadline checks & null-safe host guards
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
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in.');
  end if;
  select * into v_room from public.imp_rooms where id = p_room_id for update;
  if not found or v_room.host_id is distinct from v_user then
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
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in.');
  end if;
  select * into v_room from public.imp_rooms where id = p_room_id for update;
  if not found or v_room.host_id is distinct from v_user then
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
  v_now       timestamptz := now();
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
  if v_room.phase_ends_at is null or v_now >= v_room.phase_ends_at then
    return jsonb_build_object('error', 'Clue deadline has passed.');
  end if;
  if v_room.current_clue_user_id is distinct from v_user then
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

  if v_role = 'crew' and v_secret.normalized_word is not null
     and public.imp_normalize_text(v_clean) = v_secret.normalized_word then
    return jsonb_build_object('error', 'Do not use the exact secret word as your clue!');
  end if;

  insert into public.imp_clues (room_id, match_no, round_no, turn_index, user_id, author_name, clue_text)
  values (p_room_id, v_room.match_no, v_room.current_round, v_room.current_clue_index, v_user, v_player.display_name, v_clean);

  update public.imp_room_players
     set last_heartbeat_at = v_now, connection_state = 'online'
   where id = v_player.id;

  perform public.imp_advance_clue_turn_internal(p_room_id);

  return public.imp_room_snapshot_json(p_room_id, v_user);
end;
$$;

revoke all on function public.imp_submit_clue(uuid, text) from public, anon;
grant execute on function public.imp_submit_clue(uuid, text) to authenticated;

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
  v_now    timestamptz := now();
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
  if v_room.phase_ends_at is null or v_now >= v_room.phase_ends_at then
    return jsonb_build_object('error', 'Final guess deadline has passed.');
  end if;
  if v_room.final_guess_user_id is distinct from v_user then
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
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in.');
  end if;
  select * into v_room from public.imp_rooms where id = p_room_id for update;
  if not found or v_room.host_id is distinct from v_user then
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

-- 4. Idempotently ensure Realtime publication includes all active room tables
do $$
declare
  t text;
begin
  foreach t in array array[
    'sk_rooms',
    'sk_room_players',
    'sk_guesses',
    'imp_rooms',
    'imp_room_players',
    'imp_clues',
    'imp_messages'
  ] loop
    begin
      execute format('alter publication supabase_realtime add table public.%I', t);
    exception
      when duplicate_object then null;
      when undefined_object then null;
    end;
  end loop;
end;
$$;
