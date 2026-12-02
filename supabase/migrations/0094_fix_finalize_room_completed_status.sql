-- ============================================================================
-- CAMPUS GAMES — Migration 0094: Fix `game_finalize_match` setting
-- `game_rooms.status = 'completed'` (instead of invalid `'ended'`).
-- ============================================================================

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
    status = case when p_winner_side = 'cancelled' then 'cancelled' else 'completed' end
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
