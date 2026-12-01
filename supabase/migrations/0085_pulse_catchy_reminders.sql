/* =====================================================================
   0085_pulse_catchy_reminders.sql
   ---------------------------------------------------------------------
   Upgrades Campus Pulse push & in-app reminders:
   - Topic-flavored, curiosity-driven hooks + live Leaderboard XP cues
     instead of generic boilerplate copy.
   - Smart `pulse_nudge_idle()`: targets each user's highest-interest
     UNATTEMPTED quiz (never nudging about a quiz they already finished),
     or Today's Pulse if all quizzes are done and today's question isn't.
   - Weekly recap (`pulse_notify_recap()`) surfaces actual Leaderboard pts
     earned on Pulse this week alongside quiz & reaction counts.
   ===================================================================== */

create or replace function public.pulse_topic_hook(p_topic text)
returns jsonb
language sql
immutable
security definer
set search_path = ''
as $$
  select case coalesce(p_topic, '')
    when 'campus_life'      then jsonb_build_object('emoji', '🎓', 'label', 'Campus life',         'hook', '🎓 Which campus legend are you really?')
    when 'exams'            then jsonb_build_object('emoji', '📚', 'label', 'Exams & study',       'hook', '📚 Exam survival check just dropped')
    when 'food'             then jsonb_build_object('emoji', '🍜', 'label', 'Food & mess',         'hook', '🍜 Mess & chai verdict — what''s your vibe?')
    when 'hostel'           then jsonb_build_object('emoji', '🌙', 'label', 'Hostel life',         'hook', '🌙 2 AM hostel vibe check is live')
    when 'commute'          then jsonb_build_object('emoji', '🚌', 'label', 'Commute',             'hook', '🚌 Campus commute survival quiz landed')
    when 'fests'            then jsonb_build_object('emoji', '🎉', 'label', 'Fests & events',      'hook', '🎉 Fest energy check: headliner or backstage?')
    when 'technology'       then jsonb_build_object('emoji', '💻', 'label', 'Technology',          'hook', '💻 Your campus tech archetype is live')
    when 'placements'       then jsonb_build_object('emoji', '🧭', 'label', 'Placements & career', 'hook', '🧭 Placement mindset check just dropped')
    when 'sports'           then jsonb_build_object('emoji', '🏏', 'label', 'Sports & fitness',    'hook', '🏏 Match-day energy quiz is live')
    when 'entertainment'    then jsonb_build_object('emoji', '🎬', 'label', 'Entertainment',       'hook', '🎬 Weekend binge & meme vibe check!')
    when 'entrepreneurship' then jsonb_build_object('emoji', '🚀', 'label', 'Startups & ideas',    'hook', '🚀 Founder energy check — tap to unlock')
    else                         jsonb_build_object('emoji', '⚡', 'label', initcap(replace(coalesce(p_topic, 'Campus Pulse'), '_', ' ')), 'hook', '⚡ Fresh quiz on CAMPUS Pulse!')
  end;
$$;

revoke all on function public.pulse_topic_hook(text) from public, anon, authenticated;

create or replace function public.pulse_quiz_notify_meta(
  p_item uuid,
  p_topic text,
  p_title text,
  p_pts int,
  p_fallback boolean default false
)
returns jsonb
language plpgsql
immutable
security definer
set search_path = ''
as $$
declare
  v_meta jsonb := public.pulse_topic_hook(p_topic);
  v_copy text  := left(regexp_replace(coalesce(p_title, ''), '\s+', ' ', 'g'), 100);
  v_pts_note text := case when coalesce(p_pts, 0) > 0
    then ' · +' || p_pts::text || ' Leaderboard pts'
    else ' · 1-min archetype' end;
begin
  return jsonb_build_object(
    'title', coalesce(nullif(v_copy, ''), 'New Campus Personality quiz'),
    'detail', '1-min drop' || case when coalesce(p_pts, 0) > 0 then ' · +' || p_pts::text || ' Leaderboard pts' else '' end,
    'push_title', v_meta ->> 'hook',
    'push_body', coalesce(nullif(v_copy, ''), 'See which campus archetype matches you') || v_pts_note,
    'push_url', '#pulse',
    'push_tag', 'pulse_quiz:' || coalesce(p_item::text, ''),
    'topic', p_topic,
    'points', coalesce(p_pts, 0)
  ) || case when p_fallback then jsonb_build_object('fallback', true) else '{}'::jsonb end;
end $$;

revoke all on function public.pulse_quiz_notify_meta(uuid, text, text, int, boolean) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 1. QUIZ DROP (auto + early-campus broadcast fallback)
-- ---------------------------------------------------------------------
create or replace function public.pulse_notify_quiz(p_item uuid)
returns json
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_item record;
  v_topic text;
  v_min numeric;
  v_cap int;
  v_count int := 0;
  v_min_cohort int;
  v_broadcast int;
  v_daily int;
  v_remaining int;
  v_pts int := 0;
  v_meta jsonb;
  v_meta_fb jsonb;
  r record;
begin
  select * into v_item from public.pulse_items i
   where i.id = p_item and i.kind = 'quiz' and i.status = 'approved';
  if v_item.id is null then
    return jsonb_build_object('ok', false, 'reason', 'item-not-approved-quiz');
  end if;

  if exists (select 1 from public.notifications n
              where n.type = 'pulse_quiz' and n.entity_id = p_item
                and n.created_at > now() - interval '3 days') then
    return jsonb_build_object('ok', true, 'queued', 0, 'reason', 'recently-notified');
  end if;

  if public.pulse_cfg('pulse.notify.auto', 1) = 0 then
    return jsonb_build_object('ok', true, 'queued', 0, 'reason', 'notify-disabled');
  end if;

  v_topic := public.pulse_topic_resolve(v_item.category);
  if v_topic is null then
    return jsonb_build_object('ok', true, 'queued', 0, 'reason', 'no-topic');
  end if;

  select coalesce(max(w.points) filter (where w.activity_type = 'pulse_quiz_complete' and w.enabled), 0)::int
    into v_pts
    from public.leaderboard_weights w;

  v_min := public.pulse_cfg('pulse.notify.cohortMinScore', 0.65);
  v_cap := public.pulse_cfg('pulse.notify.cohortCap', 300)::int;
  v_min_cohort := public.pulse_cfg('pulse.notify.minCohort', 3)::int;
  v_broadcast := public.pulse_cfg('pulse.notify.broadcastWhenSmall', 1)::int;
  v_daily := public.pulse_cfg('pulse.notify.quizDailyCap', 2)::int;

  v_meta    := public.pulse_quiz_notify_meta(p_item, v_topic, v_item.body, v_pts, false);
  v_meta_fb := public.pulse_quiz_notify_meta(p_item, v_topic, v_item.body, v_pts, true);

  for r in (
    select u.user_id
      from public.pulse_user_interests u
      left join public.pulse_user_prefs p on p.user_id = u.user_id
     where u.topic = v_topic
       and u.score >= v_min
       and coalesce(p.personalization, true)
       and not exists (select 1 from public.pulse_attempts a where a.user_id = u.user_id and a.quiz_id = p_item)
       and (select count(*) from public.notifications n
             where n.recipient_id = u.user_id
               and n.type = 'pulse_quiz'
               and n.created_at > now() - interval '24 hours') < v_daily
     order by u.score desc
     limit v_cap
  ) loop
    if not exists (select 1 from public.notifications n
                    where n.recipient_id = r.user_id
                      and n.type = 'pulse_quiz'
                      and n.entity_id = p_item) then
      perform public.create_notification(
        r.user_id, null, 'pulse_quiz', 'pulse_item', p_item, v_meta);
      v_count := v_count + 1;
    end if;
  end loop;

  if v_broadcast = 1 and v_count < v_min_cohort then
    v_remaining := greatest(v_cap - v_count, 0);
    for r in (
      select p.id
        from public.profiles p
       where coalesce(p.account_status, 'active') = 'active'
         and coalesce((select pr.personalization from public.pulse_user_prefs pr
                        where pr.user_id = p.id), true)
         and (exists (select 1 from public.push_subscriptions s where s.user_id = p.id)
              or exists (select 1 from public.device_tokens d where d.user_id = p.id))
         and not exists (select 1 from public.pulse_attempts a where a.user_id = p.id and a.quiz_id = p_item)
         and (select count(*) from public.notifications n
               where n.recipient_id = p.id
                 and n.type = 'pulse_quiz'
                 and n.created_at > now() - interval '24 hours') < v_daily
         and not exists (select 1 from public.notifications n
                          where n.recipient_id = p.id
                            and n.type = 'pulse_quiz'
                            and n.entity_id = p_item)
       order by p.created_at desc
       limit v_remaining
    ) loop
      perform public.create_notification(
        r.id, null, 'pulse_quiz', 'pulse_item', p_item, v_meta_fb);
      v_count := v_count + 1;
    end loop;
  end if;

  perform public.pulse_log_job('pulse.notify', p_item::text, true,
    jsonb_build_object('topic', v_topic, 'queued', v_count,
                       'cohortMin', v_min, 'minCohort', v_min_cohort));
  return jsonb_build_object('ok', true, 'queued', v_count, 'topic', v_topic);
end $$;

-- ---------------------------------------------------------------------
-- 2. MANUAL ADMIN QUIZ PUSH
-- ---------------------------------------------------------------------
create or replace function public.pulse_admin_push_quiz(p_item uuid, p_scope text default 'cohort')
returns json
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_item record;
  v_topic text;
  v_min numeric;
  v_cap int;
  v_count int := 0;
  v_pts int := 0;
  v_meta jsonb;
  r record;
begin
  if not public.has_op('pulse.admin') then
    raise exception 'Only campus admins can push Pulse quizzes.';
  end if;
  if p_scope not in ('cohort', 'all') then
    raise exception 'Push scope must be "cohort" or "all".';
  end if;
  select * into v_item from public.pulse_items i
   where i.id = p_item and i.kind = 'quiz' and i.status = 'approved';
  if v_item.id is null then
    raise exception 'That quiz is not approved — approve it first.';
  end if;

  if exists (select 1 from public.notifications n
              where n.type = 'pulse_quiz' and n.entity_id = p_item
                and n.created_at > now() - interval '3 days') then
    return jsonb_build_object('ok', true, 'queued', 0, 'reason', 'recently-notified');
  end if;

  select coalesce(max(w.points) filter (where w.activity_type = 'pulse_quiz_complete' and w.enabled), 0)::int
    into v_pts
    from public.leaderboard_weights w;

  v_meta := public.pulse_quiz_notify_meta(p_item, coalesce(public.pulse_topic_resolve(v_item.category), v_item.category), v_item.body, v_pts, false);

  if p_scope = 'all' then
    for r in (
      select p.id from public.profiles p
       where p.id <> auth.uid()
         and not exists (select 1 from public.pulse_attempts a where a.user_id = p.id and a.quiz_id = p_item)
       order by p.created_at desc
       limit 1000
    ) loop
      if not exists (select 1 from public.notifications n
                      where n.recipient_id = r.id
                        and n.type = 'pulse_quiz'
                        and n.entity_id = p_item) then
        perform public.create_notification(
          r.id, null, 'pulse_quiz', 'pulse_item', p_item, v_meta);
        v_count := v_count + 1;
      end if;
    end loop;
  else
    v_topic := public.pulse_topic_resolve(v_item.category);
    if v_topic is null then
      return jsonb_build_object('ok', true, 'queued', 0, 'reason', 'no-topic');
    end if;
    v_min := public.pulse_cfg('pulse.notify.cohortMinScore', 0.65);
    v_cap := public.pulse_cfg('pulse.notify.cohortCap', 300)::int;
    for r in (
      select u.user_id
        from public.pulse_user_interests u
        left join public.pulse_user_prefs p on p.user_id = u.user_id
       where u.topic = v_topic
         and u.score >= v_min
         and coalesce(p.personalization, true)
         and not exists (select 1 from public.pulse_attempts a where a.user_id = u.user_id and a.quiz_id = p_item)
       order by u.score desc
       limit v_cap
    ) loop
      if not exists (select 1 from public.notifications n
                      where n.recipient_id = r.user_id
                        and n.type = 'pulse_quiz'
                        and n.entity_id = p_item) then
        perform public.create_notification(
          r.user_id, null, 'pulse_quiz', 'pulse_item', p_item, v_meta);
        v_count := v_count + 1;
      end if;
    end loop;
  end if;

  perform public.log_staff_action('pulse.push_quiz', p_item, null,
    jsonb_build_object('scope', p_scope, 'queued', v_count));
  perform public.pulse_log_job('pulse.push', p_item::text, true,
    jsonb_build_object('scope', p_scope, 'queued', v_count));
  return jsonb_build_object('ok', true, 'queued', v_count, 'scope', p_scope);
end $$;

-- ---------------------------------------------------------------------
-- 3. SMART IDLE NUDGE (only unattempted quizzes OR missed Today's Pulse)
-- ---------------------------------------------------------------------
create or replace function public.pulse_nudge_idle()
returns json
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_idle int;
  v_cap int;
  v_quiz_pts int := 0;
  v_daily_pts int := 0;
  v_count int := 0;
  v_pick record;
  v_pending int := 0;
  v_today_daily record;
  v_voted_today boolean;
  v_copy text;
  v_title text;
  v_body text;
  v_day date := public.pulse_campus_day();
  r record;
begin
  if auth.uid() is not null then
    if not public.has_op('pulse.admin') then
      raise exception 'Only campus admins can run Pulse nudges.';
    end if;
  elsif coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Pulse nudges run through the server pipeline only.';
  end if;

  v_idle := public.pulse_cfg('pulse.nudge.idleDays', 7)::int;
  v_cap  := public.pulse_cfg('pulse.nudge.cap', 100)::int;

  select
    coalesce(max(w.points) filter (where w.activity_type = 'pulse_quiz_complete' and w.enabled), 0)::int,
    coalesce(max(w.points) filter (where w.activity_type = 'pulse_daily_vote' and w.enabled), 0)::int
  into v_quiz_pts, v_daily_pts
  from public.leaderboard_weights w;

  for r in (
    select p.id, p.college_id
      from public.profiles p
     where coalesce(p.account_status, 'active') = 'active'
       and (exists (select 1 from public.push_subscriptions s where s.user_id = p.id)
            or exists (select 1 from public.device_tokens d where d.user_id = p.id))
       and (p.last_seen_at is null
            or p.last_seen_at < now() - (v_idle || ' days')::interval)
       and not exists (select 1 from public.pulse_events e
                        where e.user_id = p.id and e.created_at > now() - (v_idle || ' days')::interval)
       and not exists (select 1 from public.pulse_responses v
                        where v.user_id = p.id and v.created_at > now() - (v_idle || ' days')::interval)
       and not exists (select 1 from public.pulse_reactions c
                        where c.user_id = p.id and c.created_at > now() - (v_idle || ' days')::interval)
       and not exists (select 1 from public.pulse_attempts a
                        where a.user_id = p.id and a.created_at > now() - (v_idle || ' days')::interval)
       and not exists (select 1 from public.notifications n
                        where n.recipient_id = p.id and n.type = 'pulse_nudge'
                          and n.created_at > now() - interval '7 days')
       and not exists (select 1 from public.notifications n
                        where n.recipient_id = p.id and n.type = 'pulse_quiz'
                          and n.created_at > now() - interval '2 days')
     order by p.created_at desc
     limit v_cap
  ) loop
    -- Count & select the caller's best UNATTEMPTED approved quiz
    select count(*)::int into v_pending
      from public.pulse_items q
     where q.kind = 'quiz' and q.status = 'approved'
       and not exists (select 1 from public.pulse_attempts a where a.user_id = r.id and a.quiz_id = q.id);

    if v_pending > 0 then
      select q.id, q.body, q.category into v_pick
        from public.pulse_items q
        left join public.pulse_user_interests u
          on u.user_id = r.id and u.topic = public.pulse_topic_resolve(q.category)
       where q.kind = 'quiz' and q.status = 'approved'
         and not exists (select 1 from public.pulse_attempts a where a.user_id = r.id and a.quiz_id = q.id)
       order by coalesce(u.score, 0.5) desc, q.created_at desc
       limit 1;

      v_copy := left(regexp_replace(v_pick.body, '\s+', ' ', 'g'), 100);
      v_title := case
        when v_pending >= 3 and v_quiz_pts > 0 then '🔥 ' || v_pending::text || ' quizzes waiting — grab +' || v_quiz_pts::text || ' pts each'
        when v_quiz_pts > 0 then '⚡ 1-min quiz waiting — grab +' || v_quiz_pts::text || ' Leaderboard pts'
        else '⚡ A fresh Campus Personality quiz is waiting'
      end;
      v_body := v_copy || ' · Tap to reveal your campus archetype';

      perform public.create_notification(
        r.id, null, 'pulse_nudge', 'pulse_item', v_pick.id,
        jsonb_build_object(
          'title', v_copy,
          'detail', case when v_quiz_pts > 0 then '+' || v_quiz_pts::text || ' Leaderboard pts waiting · ' || v_pending::text || ' left' else 'See your campus archetype' end,
          'push_title', v_title,
          'push_body', v_body,
          'push_url', '#pulse',
          'push_tag', 'pulse_nudge:' || v_pick.id::text));
      v_count := v_count + 1;
    else
      -- All quizzes finished: gently surface Today's Pulse if unvoted
      select i.id, t.body into v_today_daily
        from public.pulse_instances i
        join public.pulse_items t on t.id = i.content_id
       where i.publish_date = v_day
         and i.college_id is not distinct from r.college_id
       limit 1;

      if v_today_daily.id is not null then
        v_voted_today := exists (
          select 1 from public.pulse_responses resp
           where resp.instance_id = v_today_daily.id and resp.user_id = r.id
        );
        if not v_voted_today then
          v_copy := left(regexp_replace(v_today_daily.body, '\s+', ' ', 'g'), 100);
          perform public.create_notification(
            r.id, null, 'pulse_nudge', 'pulse_item', v_today_daily.id,
            jsonb_build_object(
              'title', v_copy,
              'detail', case when v_daily_pts > 0 then 'Today''s Pulse · +' || v_daily_pts::text || ' Leaderboard pts' else 'Today''s Pulse question' end,
              'push_title', '⚡ Today''s Pulse closes soon' || case when v_daily_pts > 0 then ' (+' || v_daily_pts::text || ' pts)' else '' end,
              'push_body', v_copy || ' · Vote in 1 tap',
              'push_url', '#pulse',
              'push_tag', 'pulse_daily:' || v_today_daily.id::text));
          v_count := v_count + 1;
        end if;
      end if;
    end if;
  end loop;

  perform public.pulse_log_job('pulse.nudge', now()::date::text, true,
    jsonb_build_object('notified', v_count, 'idleDays', v_idle));
  return jsonb_build_object('ok', true, 'notified', v_count);
end $$;

-- ---------------------------------------------------------------------
-- 4. TRENDING TOPIC REMINDER
-- ---------------------------------------------------------------------
create or replace function public.pulse_notify_trending()
returns json
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_hours int;
  v_idle int;
  v_min int;
  v_cap int;
  v_weekly int;
  v_topics jsonb;
  v_count int := 0;
  v_signals int;
  v_item uuid;
  v_hook jsonb;
  v_row record;
begin
  if auth.uid() is not null then
    if not public.has_op('pulse.admin') then
      raise exception 'Only campus admins can run Pulse trending notifications.';
    end if;
  elsif coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Pulse trending runs through the server pipeline only.';
  end if;

  v_hours  := public.pulse_cfg('pulse.trending.windowHours', 24)::int;
  v_idle   := public.pulse_cfg('pulse.trending.idleHours', 24)::int;
  v_min    := public.pulse_cfg('pulse.trending.minSignals', 5)::int;
  v_cap    := public.pulse_cfg('pulse.trending.cap', 200)::int;
  v_weekly := public.pulse_cfg('pulse.notify.pulseWeeklyCap', 4)::int;

  with signals as (
    select f.topic, count(*)::int as n
      from public.pulse_topic_feedback f
     where f.created_at > now() - make_interval(hours => v_hours)
     group by f.topic
    union all
    select public.pulse_topic_resolve(i.category) as topic, count(*)::int
      from public.pulse_responses resp
      join public.pulse_instances ins on ins.id = resp.instance_id
      join public.pulse_items i on i.id = ins.content_id
     where resp.created_at > now() - make_interval(hours => v_hours)
       and public.pulse_topic_resolve(i.category) is not null
     group by 1
  ), agg as (
    select topic, sum(n)::int as signals
      from signals
     where topic is not null
     group by topic
    having sum(n) >= v_min
  )
  select jsonb_agg(jsonb_build_object('topic', topic, 'signals', signals)
                   order by signals desc)
    into v_topics
    from (select * from agg order by signals desc limit 5) x;

  if v_topics is null then
    return jsonb_build_object('ok', true, 'notified', 0, 'reason', 'no-trend');
  end if;

  for v_row in (
    select p.id,
           coalesce((
             select u.topic
               from public.pulse_user_interests u
              where u.user_id = p.id
                and u.score >= 0.5
                and u.topic in (select value ->> 'topic' from jsonb_array_elements(v_topics))
              order by u.score desc
              limit 1
           ), v_topics -> 0 ->> 'topic') as topic
      from public.profiles p
     where coalesce(p.account_status, 'active') = 'active'
       and ((p.last_seen_at is not null
             and p.last_seen_at < now() - make_interval(hours => v_idle))
            or (p.last_seen_at is null
                and p.created_at < now() - interval '1 day'))
       and coalesce((select pr.personalization from public.pulse_user_prefs pr
                      where pr.user_id = p.id), true)
       and (exists (select 1 from public.push_subscriptions s where s.user_id = p.id)
            or exists (select 1 from public.device_tokens d where d.user_id = p.id))
       and not exists (select 1 from public.notifications n
                        where n.recipient_id = p.id
                          and n.type in ('pulse_trending', 'pulse_trending_post')
                          and n.created_at > now() - interval '3 days')
       and (select count(*) from public.notifications n
             where n.recipient_id = p.id
               and n.type in ('pulse_quiz', 'pulse_nudge', 'pulse_trending',
                              'pulse_trending_post', 'pulse_recap')
               and n.created_at > now() - interval '7 days') < v_weekly
     order by p.last_seen_at asc nulls first
     limit v_cap
  ) loop
    select (value ->> 'signals')::int
      into v_signals
      from jsonb_array_elements(v_topics)
     where value ->> 'topic' = v_row.topic
     limit 1;

    -- Prefer an unattempted approved quiz in that topic
    select i.id into v_item
      from public.pulse_items i
     where i.kind = 'quiz' and i.status = 'approved'
       and public.pulse_topic_resolve(i.category) = v_row.topic
       and not exists (select 1 from public.pulse_attempts a where a.user_id = v_row.id and a.quiz_id = i.id)
     order by random()
     limit 1;

    v_hook := public.pulse_topic_hook(v_row.topic);

    perform public.create_notification(
      v_row.id, null, 'pulse_trending', 'pulse_item', v_item,
      jsonb_build_object(
        'title', (v_hook ->> 'emoji') || ' ' || (v_hook ->> 'label') || ' is buzzing on campus',
        'detail', coalesce(v_signals, 0)::text || ' classmates weighed in today — drop your take',
        'push_title', (v_hook ->> 'emoji') || ' ' || (v_hook ->> 'label') || ' is blowing up on campus',
        'push_body', coalesce(v_signals, 0)::text || ' classmates weighed in today — see how campus feels',
        'push_url', '#pulse',
        'push_tag', 'pulse_trending:' || v_row.topic,
        'topic', v_row.topic));
    v_count := v_count + 1;
  end loop;

  perform public.pulse_log_job('pulse.trending',
    now()::date::text || ':' || extract(hour from now())::text, true,
    jsonb_build_object('notified', v_count, 'topics', v_topics));
  return jsonb_build_object('ok', true, 'notified', v_count, 'topics', v_topics);
end $$;

-- ---------------------------------------------------------------------
-- 5. WEEKLY RECAP (with live Leaderboard pts)
-- ---------------------------------------------------------------------
create or replace function public.pulse_notify_recap()
returns json
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_cap int;
  v_weekly int;
  v_count int := 0;
  v_row record;
begin
  if auth.uid() is not null then
    if not public.has_op('pulse.admin') then
      raise exception 'Only campus admins can run Pulse recaps.';
    end if;
  elsif coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Pulse recaps run through the server pipeline only.';
  end if;

  if public.pulse_cfg('pulse.recap.enabled', 1) = 0 then
    return jsonb_build_object('ok', true, 'notified', 0, 'reason', 'disabled');
  end if;

  v_cap    := public.pulse_cfg('pulse.recap.cap', 300)::int;
  v_weekly := public.pulse_cfg('pulse.notify.pulseWeeklyCap', 4)::int;

  for v_row in (
    with activity as (
      select p.id,
             (select count(*) from public.pulse_attempts a
               where a.user_id = p.id
                 and a.created_at > now() - interval '7 days')::int as quizzes,
             (select count(*) from public.pulse_reactions c
               where c.user_id = p.id
                 and c.created_at > now() - interval '7 days')::int as reactions,
             (select coalesce(sum(e.points), 0)::int
                from public.leaderboard_point_events e
               where e.user_id = p.id
                 and e.activity_type in ('pulse_quiz_complete', 'pulse_daily_vote', 'pulse_statement_react')
                 and e.created_at > now() - interval '7 days') as pts,
             (select u.topic from public.pulse_user_interests u
               where u.user_id = p.id
               order by u.score desc
               limit 1) as top_topic
        from public.profiles p
       where coalesce(p.account_status, 'active') = 'active'
         and (exists (select 1 from public.push_subscriptions s where s.user_id = p.id)
              or exists (select 1 from public.device_tokens d where d.user_id = p.id))
    )
    select * from activity
     where quizzes + reactions > 0
       and not exists (select 1 from public.notifications n
                        where n.recipient_id = activity.id
                          and n.type = 'pulse_recap'
                          and n.created_at > now() - interval '6 days')
       and (select count(*) from public.notifications n
             where n.recipient_id = activity.id
               and n.type in ('pulse_quiz', 'pulse_nudge', 'pulse_trending',
                              'pulse_trending_post', 'pulse_recap')
               and n.created_at > now() - interval '7 days') < v_weekly
     order by quizzes + reactions desc
     limit v_cap
  ) loop
    perform public.create_notification(
      v_row.id, null, 'pulse_recap', 'pulse_recap', null,
      jsonb_build_object(
        'title', case when v_row.pts > 0
          then '🏆 Your Pulse week: +' || v_row.pts::text || ' Leaderboard pts'
          else 'Your week on Campus Pulse' end,
        'detail', v_row.quizzes::text || ' quiz' || case when v_row.quizzes = 1 then '' else 'zes' end
                  || ' · ' || v_row.reactions::text || ' reaction' || case when v_row.reactions = 1 then '' else 's' end
                  || coalesce(' · Top vibe: ' || (public.pulse_topic_hook(v_row.top_topic) ->> 'label'), ''),
        'push_title', case when v_row.pts > 0
          then '🏆 Your Pulse week: +' || v_row.pts::text || ' Leaderboard pts'
          else '✨ Your week on Campus Pulse' end,
        'push_body', v_row.quizzes::text || ' quiz' || case when v_row.quizzes = 1 then '' else 'zes' end
                     || ' · ' || v_row.reactions::text || ' reaction' || case when v_row.reactions = 1 then '' else 's' end
                     || coalesce(' · Top vibe: ' || (public.pulse_topic_hook(v_row.top_topic) ->> 'label'), '')
                     || ' — check your rank',
        'push_url', '#pulse',
        'push_tag', 'pulse_recap:' || to_char(now(), 'IYYY-IW'),
        'quizzes', v_row.quizzes,
        'reactions', v_row.reactions,
        'points', v_row.pts,
        'topic', v_row.top_topic));
    v_count := v_count + 1;
  end loop;

  perform public.pulse_log_job('pulse.recap', to_char(now(), 'IYYY-IW'), true,
    jsonb_build_object('notified', v_count));
  return jsonb_build_object('ok', true, 'notified', v_count);
end $$;

-- ---------------------------------------------------------------------
-- 6. ADMIN TEST PUSH PREVIEW (uses exact live copy style)
-- ---------------------------------------------------------------------
create or replace function public.pulse_admin_test_push(p_kind text default 'quiz')
returns json
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_type text;
  v_title text;
  v_body text;
  v_detail text;
  v_item uuid;
  v_id uuid;
begin
  if not public.has_op('pulse.admin') then
    raise exception 'Only campus admins can send test notifications.';
  end if;
  if p_kind not in ('quiz', 'trending', 'recap', 'nudge') then
    raise exception 'Unknown test kind.';
  end if;

  v_type := case p_kind
    when 'quiz' then 'pulse_quiz'
    when 'trending' then 'pulse_trending'
    when 'recap' then 'pulse_recap'
    else 'pulse_nudge' end;

  if p_kind = 'quiz' then
    select id into v_item from public.pulse_items
     where kind = 'quiz' and status = 'approved' order by random() limit 1;
  end if;

  v_title := case p_kind
    when 'quiz'     then '💻 Your campus tech archetype is live'
    when 'trending' then '💻 Technology is blowing up on campus'
    when 'recap'    then '🏆 Your Pulse week: +24 Leaderboard pts'
    else                 '🔥 2 quizzes waiting — grab +8 pts each' end;
  v_body := case p_kind
    when 'quiz'     then 'Test quiz alert · +8 Leaderboard pts · 1 min'
    when 'trending' then '12 classmates weighed in today — see how campus feels (test)'
    when 'recap'    then '3 quizzes · 12 reactions · Top vibe: Technology — check your rank (test)'
    else                 'See which campus legend you match · Tap to reveal (test)' end;
  v_detail := v_body;

  v_id := public.create_notification(
    v_uid, null, v_type,
    case when p_kind = 'quiz' then 'pulse_item' else 'pulse_test' end,
    v_item,
    jsonb_build_object(
      'title', v_title,
      'detail', v_detail,
      'push_title', v_title,
      'push_body', v_body,
      'push_url', '#pulse',
      'push_tag', 'pulse_test:' || p_kind || ':' || to_char(now(), 'YYYYMMDDHH24MISS'),
      'test', true));
  return jsonb_build_object('ok', v_id is not null, 'notification', v_id, 'kind', p_kind);
end $$;
