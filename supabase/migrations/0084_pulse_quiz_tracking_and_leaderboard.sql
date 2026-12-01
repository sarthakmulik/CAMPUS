/* =====================================================================
   0084_pulse_quiz_tracking_and_leaderboard.sql
   ---------------------------------------------------------------------
   1. Wires Campus Pulse participation (quiz completions, daily Pulse
      votes, statement reactions) directly into the trusted leaderboard
      ledger (`leaderboard_weights` + `leaderboard_point_events`) using
      deterministic `dedup_key`s so retaking a quiz or toggling a
      reaction can never farm duplicate points.
   2. Upgrades `pulse_quiz_submit()` and adds `pulse_quiz_stats()` to
      return privacy-gated campus result distributions (`minSample` = 10)
      alongside server-verified `pointsAwarded` and `firstAttempt`.
   3. Adds `pulse_my_engagement()` so the Pulse & Quiz UI surfaces live
      completion counts, active daily streak, and Pulse leaderboard XP.
   4. Extends `list_my_achievements()` with Pulse & Quiz milestones and
      safely backfills historical quiz completions into the ledger.
   ===================================================================== */

-- ---------------------------------------------------------------------
-- 1. Leaderboard weights for Campus Pulse activities
-- ---------------------------------------------------------------------
insert into public.leaderboard_weights (activity_type, label, points, daily_cap) values
  ('pulse_quiz_complete',   'Complete a Campus Personality quiz',  8,  5),
  ('pulse_daily_vote',      'Answer Today''s Pulse question',      4,  1),
  ('pulse_statement_react', 'React in Am I the Only One?',         1, 10)
on conflict (activity_type) do nothing;

-- ---------------------------------------------------------------------
-- 2. Ledger triggers (idempotent dedup_key per user + item)
-- ---------------------------------------------------------------------
create or replace function public.lb_pulse_attempts_changed()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if TG_OP = 'INSERT' then
    if public.account_can_write(NEW.user_id) then
      -- Keyed by (user_id, quiz_id) without version so retakes or minor
      -- quiz edits never award duplicate points for the same quiz.
      perform public.lb_award(
        NEW.user_id,
        'pulse_quiz_complete',
        'pulse_quiz',
        NEW.quiz_id,
        'main',
        'pulse_quiz:' || NEW.user_id || ':' || NEW.quiz_id
      );
    end if;
  end if;
  return null;
end $$;

create or replace function public.lb_pulse_responses_changed()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if TG_OP = 'INSERT' then
    if public.account_can_write(NEW.user_id) then
      perform public.lb_award(
        NEW.user_id,
        'pulse_daily_vote',
        'pulse_response',
        NEW.instance_id,
        'main',
        'pulse_daily:' || NEW.user_id || ':' || NEW.instance_id
      );
    end if;
  end if;
  return null;
end $$;

create or replace function public.lb_pulse_reactions_changed()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if TG_OP = 'INSERT' then
    if public.account_can_write(NEW.user_id) then
      perform public.lb_award(
        NEW.user_id,
        'pulse_statement_react',
        'pulse_statement',
        NEW.statement_id,
        'main',
        'pulse_stmt:' || NEW.user_id || ':' || NEW.statement_id
      );
    end if;
    return null;
  end if;

  -- Clearing a reaction reverses the +1 cleanly; re-reacting keeps the
  -- original dedup_key blocked so delete-and-readd cannot farm points.
  perform public.lb_reverse('pulse_stmt:' || OLD.user_id || ':' || OLD.statement_id);
  return null;
end $$;

revoke all on function public.lb_pulse_attempts_changed() from public, anon, authenticated;
revoke all on function public.lb_pulse_responses_changed() from public, anon, authenticated;
revoke all on function public.lb_pulse_reactions_changed() from public, anon, authenticated;

drop trigger if exists lb_pulse_attempts_after on public.pulse_attempts;
create trigger lb_pulse_attempts_after
  after insert on public.pulse_attempts
  for each row execute function public.lb_pulse_attempts_changed();

drop trigger if exists lb_pulse_responses_after on public.pulse_responses;
create trigger lb_pulse_responses_after
  after insert on public.pulse_responses
  for each row execute function public.lb_pulse_responses_changed();

drop trigger if exists lb_pulse_reactions_after on public.pulse_reactions;
create trigger lb_pulse_reactions_after
  after insert or delete on public.pulse_reactions
  for each row execute function public.lb_pulse_reactions_changed();

-- Backfill genuine past quiz completions at their original timestamps,
-- respecting the configured points and daily cap of 5 per UTC day.
with first_completions as (
  select distinct on (a.user_id, a.quiz_id)
    a.user_id,
    a.quiz_id,
    a.created_at
  from public.pulse_attempts a
  order by a.user_id, a.quiz_id, a.created_at asc
),
capped as (
  select
    fc.*,
    row_number() over (
      partition by fc.user_id, (fc.created_at at time zone 'utc')::date
      order by fc.created_at asc, fc.quiz_id asc
    ) as day_rn
  from first_completions fc
),
cfg as (
  select w.points, w.daily_cap, w.enabled
  from public.leaderboard_weights w
  where w.activity_type = 'pulse_quiz_complete'
)
insert into public.leaderboard_point_events
  (user_id, activity_type, context, source_type, source_id, points, created_at, dedup_key)
select
  c.user_id,
  'pulse_quiz_complete',
  'main',
  'pulse_quiz',
  c.quiz_id,
  cfg.points,
  c.created_at,
  'pulse_quiz:' || c.user_id || ':' || c.quiz_id
from capped c
cross join cfg
where cfg.enabled
  and cfg.points > 0
  and (cfg.daily_cap <= 0 or c.day_rn <= cfg.daily_cap)
on conflict (dedup_key) do nothing;

-- ---------------------------------------------------------------------
-- 3. Privacy-guarded quiz outcome distribution helper & RPC
-- ---------------------------------------------------------------------
create or replace function public.pulse_quiz_distribution_json(v_quiz uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_min   int := public.pulse_cfg('pulse.minSample', 10)::int;
  v_total int := 0;
  v_dist  jsonb := null;
begin
  with latest_per_user as (
    select distinct on (a.user_id) a.user_id, a.result_key
      from public.pulse_attempts a
     where a.quiz_id = v_quiz
     order by a.user_id, a.created_at desc
  ),
  counts as (
    select l.result_key, count(*)::int as n
      from latest_per_user l
     group by l.result_key
  )
  select coalesce(sum(c.n), 0)::int into v_total from counts c;

  if v_total >= v_min then
    with latest_per_user as (
      select distinct on (a.user_id) a.user_id, a.result_key
        from public.pulse_attempts a
       where a.quiz_id = v_quiz
       order by a.user_id, a.created_at desc
    ),
    counts as (
      select l.result_key, count(*)::int as n
        from latest_per_user l
       group by l.result_key
    )
    select coalesce(jsonb_agg(jsonb_build_object(
      'resultKey', r.result_key,
      'label', r.label,
      'emoji', r.emoji,
      'count', coalesce(c.n, 0),
      'share', round(coalesce(c.n, 0) * 100.0 / v_total, 1)
    ) order by r.result_key), '[]'::jsonb)
    into v_dist
    from public.pulse_quiz_results r
    left join counts c on c.result_key = r.result_key
    where r.quiz_id = v_quiz;
  end if;

  return jsonb_build_object(
    'sampleSize', v_total,
    'minSample', v_min,
    'distribution', v_dist
  );
end $$;

revoke all on function public.pulse_quiz_distribution_json(uuid) from public, anon, authenticated;

create or replace function public.pulse_quiz_stats(v_quiz uuid)
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    return jsonb_build_object('error', 'signin');
  end if;
  if not exists (
    select 1 from public.pulse_items q
     where q.id = v_quiz and q.kind = 'quiz' and q.status = 'approved'
  ) then
    return jsonb_build_object('error', 'That quiz is not available.');
  end if;
  return public.pulse_quiz_distribution_json(v_quiz)::json;
end $$;

-- ---------------------------------------------------------------------
-- 4. Upgrade pulse_quiz_submit() with firstAttempt + pointsAwarded + stats
-- ---------------------------------------------------------------------
create or replace function public.pulse_quiz_submit(v_quiz uuid, p_version smallint, p_answers smallint[])
returns json
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user  uuid := auth.uid();
  v_quizrow record;
  v_qsum  smallint;
  v_scores smallint[];
  v_key   smallint := 0;
  v_pos   smallint;
  v_trait smallint;
  v_answer smallint;
  v_result record;
  v_first_attempt boolean;
  v_award_key text;
  v_had_award boolean;
  v_points_awarded int := 0;
  v_stats jsonb;
begin
  if v_user is null then return jsonb_build_object('error', 'signin'); end if;
  if not public.account_can_write(v_user) then
    return jsonb_build_object('error', 'Your account cannot post right now.');
  end if;

  select * into v_quizrow from public.pulse_items
   where id = v_quiz and kind = 'quiz' and status = 'approved';
  if not found then return jsonb_build_object('error', 'That quiz is not available.'); end if;
  if v_quizrow.version <> p_version then
    return jsonb_build_object('error', 'That quiz version is out of date — open it again.');
  end if;

  select count(*)::smallint into v_qsum from public.pulse_quiz_questions where quiz_id = v_quiz;
  if coalesce(array_length(p_answers, 1), 0) <> v_qsum then
    return jsonb_build_object('error', 'The quiz was not fully answered.');
  end if;

  -- deterministic scoring: sum trait indices, ties resolve to the LOWEST key
  v_scores := array_fill(0, array[coalesce((
      select count(*)::smallint from public.pulse_quiz_results where quiz_id = v_quiz), 0)]);
  for v_pos in 1..v_qsum loop
    v_answer := coalesce(p_answers[v_pos], -1);
    if v_answer < 0 then return jsonb_build_object('error', 'The quiz was not fully answered.'); end if;
    select (qq.options -> v_answer ->> 'trait')::smallint into v_trait
      from public.pulse_quiz_questions qq
     where qq.quiz_id = v_quiz and qq.position = v_pos;
    if v_trait is null or v_trait >= array_length(v_scores, 1) or v_trait < 0 then
      return jsonb_build_object('error', 'One of the answers was not valid.');
    end if;
    v_scores[v_trait + 1] := v_scores[v_trait + 1] + 1;
  end loop;

  for v_pos in 1..array_length(v_scores, 1) loop
    if v_scores[v_pos] > v_scores[v_key + 1] then v_key := v_pos - 1; end if;
  end loop;

  select * into v_result from public.pulse_quiz_results
   where quiz_id = v_quiz and result_key = v_key;
  if not found then return jsonb_build_object('error', 'The quiz result table is incomplete.'); end if;

  v_first_attempt := not exists (
    select 1 from public.pulse_attempts a where a.user_id = v_user and a.quiz_id = v_quiz
  );
  v_award_key := 'pulse_quiz:' || v_user::text || ':' || v_quiz::text;
  v_had_award := exists (
    select 1 from public.leaderboard_point_events e where e.dedup_key = v_award_key
  );

  insert into public.pulse_attempts (quiz_id, version, user_id, answers, result_key)
  values (v_quiz, p_version, v_user, to_jsonb(p_answers), v_key)
  on conflict (user_id, quiz_id, version) do update
    set answers = excluded.answers, result_key = excluded.result_key, created_at = now();

  if not v_had_award then
    select coalesce(e.points, 0) into v_points_awarded
      from public.leaderboard_point_events e
     where e.dedup_key = v_award_key and e.points > 0
     limit 1;
    v_points_awarded := coalesce(v_points_awarded, 0);
  end if;

  -- Challenge Participant milestone (server-verified from the stored attempt)
  insert into public.pulse_milestones (user_id, milestone_key)
  values (v_user, 'challenge_participant') on conflict do nothing;

  v_stats := public.pulse_quiz_distribution_json(v_quiz);

  return jsonb_build_object(
    'resultKey', v_key,
    'label', v_result.label,
    'emoji', v_result.emoji,
    'blurb', v_result.blurb,
    'firstAttempt', v_first_attempt,
    'pointsAwarded', v_points_awarded,
    'sampleSize', v_stats -> 'sampleSize',
    'minSample', v_stats -> 'minSample',
    'distribution', v_stats -> 'distribution'
  );
end $$;

-- ---------------------------------------------------------------------
-- 5. User Pulse & Quiz engagement summary for HUD & streaks
-- ---------------------------------------------------------------------
create or replace function public.pulse_my_attempts()
returns json
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
             'quizId', a.quiz_id,
             'version', a.version,
             'resultKey', a.result_key,
             'at', a.created_at)
             order by a.created_at desc), '[]'::jsonb)
    from public.pulse_attempts a
   where a.user_id = auth.uid();
$$;

create or replace function public.pulse_my_engagement()
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_quizzes_completed int := 0;
  v_total_quizzes int := 0;
  v_daily_votes int := 0;
  v_statement_reacts int := 0;
  v_pts_week int := 0;
  v_pts_all int := 0;
  v_quiz_reward int := 0;
  v_daily_reward int := 0;
  v_react_reward int := 0;
  v_dates date[];
  v_day date := public.pulse_campus_day();
  v_streak int := 0;
  v_week_start timestamptz := date_trunc('week', now() at time zone 'utc')::timestamptz;
begin
  if v_user is null then
    return jsonb_build_object('error', 'signin');
  end if;

  select count(distinct a.quiz_id)::int into v_quizzes_completed
    from public.pulse_attempts a
    join public.pulse_items q on q.id = a.quiz_id
   where a.user_id = v_user and q.kind = 'quiz' and q.status = 'approved';

  select count(*)::int into v_total_quizzes
    from public.pulse_items q
   where q.kind = 'quiz' and q.status = 'approved';

  select count(*)::int into v_daily_votes
    from public.pulse_responses r where r.user_id = v_user;

  select count(*)::int into v_statement_reacts
    from public.pulse_reactions r where r.user_id = v_user;

  select
    coalesce(sum(e.points) filter (where e.created_at >= v_week_start), 0)::int,
    coalesce(sum(e.points), 0)::int
  into v_pts_week, v_pts_all
  from public.leaderboard_point_events e
  where e.user_id = v_user
    and e.activity_type in ('pulse_quiz_complete', 'pulse_daily_vote', 'pulse_statement_react');

  select coalesce(max(points) filter (where activity_type = 'pulse_quiz_complete' and enabled), 0)::int,
         coalesce(max(points) filter (where activity_type = 'pulse_daily_vote' and enabled), 0)::int,
         coalesce(max(points) filter (where activity_type = 'pulse_statement_react' and enabled), 0)::int
    into v_quiz_reward, v_daily_reward, v_react_reward
    from public.leaderboard_weights;

  select coalesce(array_agg(distinct d.active_day), '{}') into v_dates
    from (
      select i.publish_date as active_day
        from public.pulse_responses r
        join public.pulse_instances i on i.id = r.instance_id
       where r.user_id = v_user
      union
      select (a.created_at at time zone 'Asia/Kolkata')::date as active_day
        from public.pulse_attempts a
       where a.user_id = v_user
    ) d;

  -- Active streak can start today or continue from yesterday if user hasn't played yet today
  if v_day = any(v_dates) then
    while (v_day - v_streak) = any(v_dates) loop
      v_streak := v_streak + 1;
    end loop;
  elsif (v_day - 1) = any(v_dates) then
    while (v_day - 1 - v_streak) = any(v_dates) loop
      v_streak := v_streak + 1;
    end loop;
  end if;

  return jsonb_build_object(
    'quizzesCompleted', v_quizzes_completed,
    'totalQuizzes', v_total_quizzes,
    'dailyVotes', v_daily_votes,
    'statementReacts', v_statement_reacts,
    'dailyStreak', v_streak,
    'pulsePointsWeek', v_pts_week,
    'pulsePointsAll', v_pts_all,
    'quizPointsReward', v_quiz_reward,
    'dailyPointsReward', v_daily_reward,
    'reactPointsReward', v_react_reward
  );
end $$;

-- ---------------------------------------------------------------------
-- 6. Achievements update (keep existing 6 + add Quiz & Pulse achievements)
-- ---------------------------------------------------------------------
create or replace function public.list_my_achievements()
returns table (
  key text,
  label text,
  description text,
  earned boolean,
  progress integer,
  target integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_authored bigint;
  v_engagement bigint;
  v_community bigint;
  v_creations bigint;
  v_events bigint;
  v_days bigint;
  v_quizzes bigint;
  v_daily_pulse bigint;
begin
  if v_me is null then
    raise exception 'Sign in to see your achievements.';
  end if;

  select
    count(*) filter (where activity_type in ('post_publish','reel_publish','community_post_publish','comment_authored','resource_publish','event_publish')),
    count(*) filter (where activity_type in ('reaction_received','comment_received','comment_reaction_received','bookmark_received')),
    count(*) filter (where context = 'community' and activity_type in ('community_post_publish','comment_authored','resource_publish')),
    count(*) filter (where activity_type in ('post_publish','reel_publish','community_post_publish')),
    count(*) filter (where activity_type = 'event_publish'),
    count(distinct (created_at at time zone 'utc')::date),
    count(*) filter (where activity_type = 'pulse_quiz_complete'),
    count(*) filter (where activity_type = 'pulse_daily_vote')
  into v_authored, v_engagement, v_community, v_creations, v_events, v_days, v_quizzes, v_daily_pulse
  from public.leaderboard_point_events e
  where e.user_id = v_me and e.points > 0;

  return query
  select * from (values
    ('first_contribution', 'First Contribution',
      'Your first eligible contribution on CAMPUS.',
      v_authored >= 1, least(v_authored::int, 1), 1),
    ('helpful_contributor', 'Helpful Contributor',
      'Receive 10 reactions, comments or bookmarks from other students.',
      v_engagement >= 10, least(v_engagement::int, 10), 10),
    ('community_builder', 'Community Builder',
      'Contribute inside communities 3 times — posts, comments or resources.',
      v_community >= 3, least(v_community::int, 3), 3),
    ('rising_creator', 'Rising Creator',
      'Publish 5 posts or reels and receive 25 engagement ones from others.',
      v_creations >= 5 and v_engagement >= 25,
      least(least(v_creations::int, 5) + least(v_engagement::int, 25), 10), 10),
    ('event_organizer', 'Event Organizer',
      'Publish your first event on the Events page.',
      v_events >= 1, least(v_events::int, 1), 1),
    ('consistent_contributor', 'Consistent Contributor',
      'Contribute on 3 different days.',
      v_days >= 3, least(v_days::int, 3), 3),
    ('quiz_explorer', 'Personality Explorer',
      'Complete 3 Campus Personality quizzes.',
      v_quizzes >= 3, least(v_quizzes::int, 3), 3),
    ('pulse_regular', 'Daily Pulse Regular',
      'Answer Today''s Pulse question 3 times.',
      v_daily_pulse >= 3, least(v_daily_pulse::int, 3), 3)
  ) as t(key, label, description, earned, progress, target);
end $$;

grant execute on function public.pulse_quiz_stats(uuid)     to authenticated;
grant execute on function public.pulse_my_engagement()      to authenticated;
grant execute on function public.pulse_my_attempts()        to authenticated;
grant execute on function public.pulse_quiz_submit(uuid, smallint, smallint[]) to authenticated;
grant execute on function public.list_my_achievements()     to authenticated;
