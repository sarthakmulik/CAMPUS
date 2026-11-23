-- =============================================================================
-- 0074 — PULSE NOTIFICATIONS 2.2: auto-approval defaults, trending, recap,
--        comeback nudges, early-campus fallback, delivery observability
--
-- Design rules (learned from 0073's regressions):
--   * PURELY ADDITIVE where possible. The two push functions that must change
--     (notification_push_payload, notification_category) are rebuilt from the
--     EXACT 0073b/live bodies with additions only — no branch removed.
--   * pulse_notify_quiz / pulse_nudge_idle keep their existing semantics and
--     gain branches; their gates, dedupe and caps are untouched.
--   * Every new notification type maps to the existing 'pulse' preference
--     category, so users keep one switch (in-app + push) and quiet hours.
--   * No client can forge recipients: all targeting is server-side; the new
--     RPCs are service-role/internal or pulse.admin gated.
--
-- What this migration adds:
--   1. profiles.last_seen_at + pulse_touch_presence() (real "hasn't visited")
--   2. config keys (auto-approval ON, caps, trending window, recap)
--   3. notification_category: new pulse types → 'pulse'
--   4. notification_push_payload: generic push_title/push_body/push_url branch
--   5. pulse_notify_quiz v2: cohort first, campus-wide fallback when the
--      cohort is smaller than pulse.notify.minCohort (early-campus support)
--   6. pulse_nudge_idle v2: Android devices count as reachable; last_seen_at
--   7. pulse_notify_trending(): "campus is buzzing" re-engagement
--   8. pulse_notify_recap(): weekly personal recap
--   9. pulse_admin_notify_stats() + pulse_admin_test_push() (StaffConsole)
--  10. pulse_admin_config_set(): whitelist gains the new numeric keys
--
-- Rollback: drop the new functions/column, restore notification_category and
-- notification_push_payload from 0073b. Data written by the new types stays.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. REAL PRESENCE — last_seen_at is the only honest "hasn't visited" signal
-- ---------------------------------------------------------------------------
alter table public.profiles
  add column if not exists last_seen_at timestamptz;

create index if not exists profiles_last_seen_idx
  on public.profiles (last_seen_at desc nulls last);

-- Throttled heartbeat: the client calls this on boot and on visibility, and
-- the write only happens when the stored value is older than five minutes.
create or replace function public.pulse_touch_presence()
returns json
language plpgsql volatile security definer set search_path = ''
as $$
declare v_uid uuid := auth.uid();
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'reason', 'signed-out');
  end if;
  update public.profiles p
     set last_seen_at = now()
   where p.id = v_uid
     and (p.last_seen_at is null
          or p.last_seen_at < now() - interval '5 minutes');
  return jsonb_build_object('ok', true);
end $$;

revoke all on function public.pulse_touch_presence() from public, anon;
grant execute on function public.pulse_touch_presence() to authenticated;

-- ---------------------------------------------------------------------------
-- 1b. IN-APP BELL FIX — production drift: the live create_notification was an
--     older body that stored inapp_visible = false for every row (so pushes
--     arrived but the bell stayed empty), and it was executable by any signed-in
--     user. Re-assert the 0033 body (prefs-aware visibility), restore the column
--     default, and close the RPC to clients. Only definer code calls it.
-- ---------------------------------------------------------------------------
alter table public.notifications
  alter column inapp_visible set default true;

create or replace function public.create_notification(
  p_recipient uuid,
  p_actor uuid,
  p_type text,
  p_entity_type text,
  p_entity_id uuid,
  p_metadata jsonb default '{}'::jsonb
)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_cat text;
  v_id uuid;
  v_inapp boolean;
begin
  if p_recipient is null or p_recipient = p_actor then
    return null; -- never notify yourself
  end if;
  if p_actor is not null and (
    exists (select 1 from public.user_blocks b
            where b.blocker_id = p_recipient and b.blocked_id = p_actor)
    or exists (select 1 from public.user_mutes m
            where m.blocker_id = p_recipient and m.blocked_id = p_actor)
  ) then
    return null; -- blocked or muted actors never reach the bell
  end if;

  v_cat := public.notification_category(p_type);
  v_inapp := case when v_cat = 'account' then true
                  else public.notif_inapp_allowed(p_recipient, v_cat) end;

  -- neither surface wanted: drop the event entirely
  if not v_inapp and not public.notif_push_allowed(p_recipient, v_cat) then
    return null;
  end if;
  -- NOTE: inapp_visible means "show in the bell". The 0033 body stored the
  -- inverse here, which hid every notification ever created from the bell.

  if not exists (select 1 from public.profiles pr where pr.id = p_recipient) then
    return null; -- orphaned recipient, e.g. mid-transaction rollback fallout
  end if;

  insert into public.notifications
    (recipient_id, actor_id, type, entity_type, entity_id, metadata, inapp_visible)
  values
    (p_recipient, p_actor, p_type, p_entity_type, p_entity_id,
     coalesce(p_metadata, '{}'::jsonb), v_inapp)
  on conflict (recipient_id, type, coalesce(entity_id::text, ''), actor_id)
    where read_at is null
      and type in ('post_like', 'post_repost', 'post_comment', 'post_reply',
                   'comment_like', 'post_mention', 'follow')
  do update set created_at = now(), metadata = excluded.metadata,
                inapp_visible = excluded.inapp_visible
  returning id into v_id;

  return v_id;
end $$;

revoke all on function public.create_notification(uuid, uuid, text, text, uuid, jsonb)
  from public, anon, authenticated;
grant execute on function public.create_notification(uuid, uuid, text, text, uuid, jsonb)
  to service_role;

-- ---------------------------------------------------------------------------
-- 1c. PREFS DEFAULTS — 0073 added pulse_inapp/pulse_push to the table, but the
--     fallback row in notif_prefs_of() was never extended (23 values for a
--     25-column type). Any member without a prefs row therefore made EVERY
--     notification insert fail, not just Pulse ones. Fix the row and give every
--     existing profile a real prefs row (so defaults come from the table).
-- ---------------------------------------------------------------------------
insert into public.notification_prefs (user_id)
select p.id from public.profiles p
on conflict (user_id) do nothing;

create or replace function public.notif_prefs_of(p_user uuid)
returns public.notification_prefs
language plpgsql stable security definer set search_path = public as $$
declare
  v_row public.notification_prefs;
begin
  if p_user is null then
    return null;
  end if;
  select * into v_row from public.notification_prefs where user_id = p_user;
  if not found then
    -- column order mirrors public.notification_prefs; pulse_* stay last
    v_row := row(
      p_user, true, false, true, true, true, true, true, true,
      true, true, true, true, true, true, true, false,
      true, false, '22:30', '07:30', null, now(), true, true
    )::public.notification_prefs;
  end if;
  return v_row;
end $$;

-- Surface the rows the bug hid. The correct rule is exactly what the fixed
-- function writes: visible unless the recipient has that category's in-app
-- switch off. Rows hidden by a deliberate opt-out stay hidden.
update public.notifications n
   set inapp_visible = true
 where not n.inapp_visible
   and public.notif_inapp_allowed(n.recipient_id, public.notification_category(n.type));

-- One-time proxy backfill so re-engagement works for members who used the app
-- before this build existed. Recent activity = recently seen (they are skipped);
-- dormant members get their real last-activity time and can be re-engaged.
update public.profiles p
   set last_seen_at = a.last_active
  from (
    select user_id, max(created_at) as last_active
      from (
        select user_id, created_at from public.pulse_events
        union all
        select user_id, created_at from public.pulse_responses
        union all
        select user_id, created_at from public.pulse_reactions
        union all
        select user_id, created_at from public.pulse_attempts
      ) x
     group by user_id
  ) a
 where a.user_id = p.id
   and p.last_seen_at is null;

-- ---------------------------------------------------------------------------
-- 2. CONFIG — auto-approval ON, delivery caps, trending + recap windows
--    Existing values are never overwritten (on conflict do nothing).
-- ---------------------------------------------------------------------------
insert into public.pulse_config (key, value) values
  ('pulse.ai.autoPublish',            to_jsonb(1)),
  ('pulse.notify.minCohort',          to_jsonb(3)),
  ('pulse.notify.broadcastWhenSmall', to_jsonb(1)),
  ('pulse.notify.pulseWeeklyCap',     to_jsonb(4)),
  ('pulse.notify.quizDailyCap',       to_jsonb(2)),
  ('pulse.trending.windowHours',      to_jsonb(24)),
  ('pulse.trending.idleHours',        to_jsonb(24)),
  ('pulse.trending.minSignals',       to_jsonb(5)),
  ('pulse.trending.postMinEngagement', to_jsonb(5)),
  ('pulse.trending.cap',              to_jsonb(200)),
  ('pulse.reengage.idleDays',         to_jsonb(3)),
  ('pulse.reengage.cap',              to_jsonb(200)),
  ('pulse.recap.enabled',             to_jsonb(1)),
  ('pulse.recap.cap',                 to_jsonb(300))
on conflict (key) do nothing;

-- ---------------------------------------------------------------------------
-- 3. CATEGORY — every Pulse type is user-controllable through one switch
--    (exact 0073 body + the new types; no other mapping changed)
-- ---------------------------------------------------------------------------
create or replace function public.notification_category(p_type text)
returns text
language sql immutable as $$
  select case
    when p_type in ('post_like', 'post_repost', 'comment_like') then 'like'
    when p_type in ('post_comment', 'post_reply')                  then 'comment'
    when p_type = 'follow'                                         then 'follow'
    when p_type in ('post_mention', 'chat_mention')                then 'mention'
    when p_type = 'chat_message'                                   then 'message'
    when p_type in ('chat_reply', 'club_join_accepted', 'club_join_rejected',
                    'club_invitation', 'club_role_changed', 'club_banned',
                    'club_removed', 'club_ownership')              then 'community'
    when p_type in ('event_updated', 'event_cancelled', 'event_registered',
                    'event_promoted')                              then 'event'
    when p_type in ('listing_removed', 'listing_restored')         then 'marketplace'
    when p_type in ('pulse_quiz', 'pulse_nudge', 'pulse_trending',
                    'pulse_trending_post', 'pulse_recap')     then 'pulse'
    else 'account'
  end
$$;

-- ---------------------------------------------------------------------------
-- 4. PAYLOAD — 0073b body verbatim + ONE generic branch at the top.
--    New (and future) notification types carry their own push copy in
--    metadata: push_title / push_body / push_url / push_tag. Nothing else
--    about the existing per-type payloads changes.
-- ---------------------------------------------------------------------------
create or replace function public.notification_push_payload(p_row public.notifications)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_actor     record;
  v_prefs     public.notification_prefs;
  v_cat       text;
  v_title     text;
  v_body      text;
  v_url       text := '';
  v_tag       text;
  v_post      uuid;
  v_msg       record;
  v_preview   text;
begin
  v_prefs := public.notif_prefs_of(p_row.recipient_id);
  v_cat   := public.notification_category(p_row.type);
  select username, display_name into v_actor
  from public.profiles where id = p_row.actor_id;
  v_post := coalesce(p_row.metadata ->> 'post_id', p_row.entity_id::text);

  -- generic metadata-driven push (0074): the server decides the copy, the
  -- client never composes it. Existing branches below are untouched.
  if p_row.metadata ? 'push_title' then
    return jsonb_build_object(
      'title',   coalesce(p_row.metadata ->> 'push_title', 'CAMPUS'),
      'body',    coalesce(p_row.metadata ->> 'push_body', ''),
      'url',     coalesce(p_row.metadata ->> 'push_url', ''),
      'tag',     coalesce(p_row.metadata ->> 'push_tag',
                          p_row.type || ':' || coalesce(p_row.entity_id::text, '')),
      'category', v_cat,
      'nid',     p_row.id,
      'entity_id', p_row.entity_id,
      'post_id', p_row.metadata ->> 'post_id',
      'comment_id', p_row.metadata ->> 'comment_id',
      'created_at', to_jsonb(p_row.created_at));
  end if;

  if p_row.type = 'chat_message' then
    v_title := coalesce(v_actor.display_name, 'Someone') || ' sent a message';
    if v_prefs.message_preview then
      select b.body, b.attachments, b.shared_kind into v_msg
        from public.chat_messages b
       where b.conversation_id = p_row.entity_id
         and b.deleted_at is null
       order by b.created_at desc limit 1;
      v_preview := null;
      if found then
        if coalesce(btrim(v_msg.body), '') <> '' then
          v_preview := left(btrim(v_msg.body), 80);
        elsif v_msg.shared_kind is not null then
          v_preview := 'shared a post with you';
        elsif v_msg.attachments is not null
          and jsonb_array_length(v_msg.attachments) > 0 then
          v_preview := 'sent an attachment';
        end if;
      end if;
      if v_preview is null then
        v_body := 'New message — open to read';
      else
        v_body := v_preview;
      end if;
    else
      v_body := 'New message — open to read';
    end if;
    v_url := '#chat/' || coalesce(p_row.entity_id::text, '');
    v_tag := 'chat:' || coalesce(p_row.entity_id::text, '');
    return jsonb_build_object('title', v_title, 'body', v_body,
                              'url', v_url, 'tag', v_tag,
                              'category', v_cat, 'nid', p_row.id,
                              'entity_id', p_row.entity_id,
                              'created_at', to_jsonb(p_row.created_at));

  elsif p_row.type = 'pulse_quiz' then
    v_title := 'New quiz on CAMPUS Pulse';
    v_body  := coalesce(nullif(p_row.metadata ->> 'title', ''), 'A fresh quiz just landed — see how you score');
    v_tag   := 'pulse_quiz:' || coalesce(p_row.entity_id::text, '');
    return jsonb_build_object('title', v_title, 'body', v_body,
                              'url', v_url, 'tag', v_tag,
                              'category', v_cat, 'nid', p_row.id,
                              'entity_id', p_row.entity_id,
                              'created_at', to_jsonb(p_row.created_at));

  elsif p_row.type = 'pulse_nudge' then
    v_title := 'Campus Pulse';
    v_body  := coalesce(nullif(p_row.metadata ->> 'title', ''), 'A fresh quiz is waiting — no streak, no pressure');
    v_tag   := 'pulse_nudge:' || coalesce(p_row.entity_id::text, '');
    return jsonb_build_object('title', v_title, 'body', v_body,
                              'url', v_url, 'tag', v_tag,
                              'category', v_cat, 'nid', p_row.id,
                              'entity_id', p_row.entity_id,
                              'created_at', to_jsonb(p_row.created_at));

  elsif p_row.type = 'follow' then
    v_title := 'New follower';
    v_body  := coalesce(v_actor.display_name, 'Someone') || ' started following you';
    v_url   := case when v_actor.username is null then ''
                    else '#u/' || v_actor.username end;

  elsif p_row.type = 'post_like' then
    v_title := 'New like';
    v_body  := coalesce(v_actor.display_name, 'Someone') || ' liked your ' ||
               coalesce(p_row.metadata ->> 'kind', 'post');
    v_url   := '#p/' || coalesce(v_post, '');
  elsif p_row.type = 'post_repost' then
    v_title := 'New repost';
    v_body  := coalesce(v_actor.display_name, 'Someone') || ' reposted your ' ||
               coalesce(p_row.metadata ->> 'kind', 'post');
    v_url   := '#p/' || coalesce(v_post, '');
  elsif p_row.type = 'comment_like' then
    v_title := 'New like';
    v_body  := coalesce(v_actor.display_name, 'Someone') || ' liked your comment';
    v_url   := '#p/' || coalesce(v_post, '');

  elsif p_row.type = 'post_comment' then
    v_title := 'New comment';
    v_body  := coalesce(v_actor.display_name, 'Someone') || ' commented on your ' ||
               coalesce(p_row.metadata ->> 'kind', 'post');
    v_url   := '#p/' || coalesce(v_post, '');
  elsif p_row.type = 'post_reply' then
    v_title := 'New reply';
    v_body  := coalesce(v_actor.display_name, 'Someone') || ' replied to your comment';
    v_url   := '#p/' || coalesce(v_post, '');

  elsif p_row.type = 'post_mention' then
    v_title := 'Mention';
    v_body  := coalesce(v_actor.display_name, 'Someone') || ' mentioned you in a ' ||
               coalesce(p_row.metadata ->> 'kind', 'post');
    v_url   := '#p/' || coalesce(v_post, '');
  elsif p_row.type = 'chat_mention' then
    v_title := 'Mention';
    v_body  := coalesce(v_actor.display_name, 'Someone') || ' mentioned you in a community chat';
    v_url   := '#chat/' || coalesce(p_row.entity_id::text, '');
  elsif p_row.type = 'chat_reply' then
    v_title := 'Reply';
    v_body  := coalesce(v_actor.display_name, 'Someone') || ' replied to your message in a community chat';
    v_url   := '#chat/' || coalesce(p_row.entity_id::text, '');

  -- administrative/community/event/marketplace/system
  else
    v_title := case p_row.type
      when 'club_join_accepted' then 'Join request accepted'
      when 'club_join_rejected' then 'Join request declined'
      when 'club_invitation'    then 'Community invitation'
      when 'club_role_changed'  then 'Community role updated'
      when 'club_banned'        then 'Removed from a community'
      when 'club_removed'       then 'Removed from a community'
      when 'club_ownership'     then 'Community ownership transferred'
      when 'event_updated'      then 'Event update'
      when 'event_cancelled'    then 'Event cancelled'
      when 'event_registered'   then 'RSVP confirmed'
      when 'event_promoted'     then 'Promoted to event host'
      when 'listing_removed'    then 'Listing removed'
      when 'listing_restored'   then 'Listing restored'
      else 'CAMPUS notification'
    end;
    -- entity display names, resolved only for the recipient's own rows
    declare
      v_name text;
    begin
      if p_row.entity_type = 'club' then
        select c.name into v_name from public.clubs c where c.id = p_row.entity_id;
      elsif p_row.entity_type = 'event' then
        select e.title into v_name from public.events e where e.id = p_row.entity_id;
      elsif p_row.entity_type = 'listing' then
        select l.title into v_name from public.marketplace_listings l where l.id = p_row.entity_id;
      end if;
      v_body := case p_row.type
        when 'club_join_accepted' then 'Your request to join '     || coalesce(v_name, 'the community') || ' was accepted'
        when 'club_join_rejected' then 'Your request to join '     || coalesce(v_name, 'the community') || ' was declined'
        when 'club_invitation'    then coalesce(v_actor.display_name, 'Someone') || ' invited you to join ' || coalesce(v_name, 'a community')
        when 'club_role_changed'  then 'Your role in '             || coalesce(v_name, 'a community') || ' changed'
        when 'club_banned'        then 'You have been removed from ' || coalesce(v_name, 'a community')
        when 'club_removed'       then 'You have been removed from ' || coalesce(v_name, 'a community')
        when 'club_ownership'     then coalesce(v_name, 'A community') || ' changed ownership'
        when 'event_updated'      then coalesce(v_actor.display_name, 'Someone') || ' updated ' || coalesce(v_name, 'an event')
        when 'event_cancelled'    then coalesce(v_actor.display_name, 'Someone') || ' cancelled ' || coalesce(v_name, 'an event')
        when 'event_registered'   then 'Your spot for '            || coalesce(v_name, 'the event') || ' is confirmed'
        when 'event_promoted'     then 'You are now a host of '    || coalesce(v_name, 'an event')
        when 'listing_removed'    then 'Your listing '             || coalesce(v_name, '') || ' was removed'
        when 'listing_restored'   then 'Your listing '             || coalesce(v_name, '') || ' is live again'
        else 'Open CAMPUS to see the details'
      end;
      if p_row.entity_type = 'club' then
        select '#c/' || c.slug into v_url
          from public.clubs c where c.id = p_row.entity_id;
      elsif p_row.entity_type = 'event' then
        select '#e/' || e.slug into v_url
          from public.events e where e.id = p_row.entity_id;
      elsif p_row.entity_type = 'listing' then
        select '#m/' || l.slug into v_url
          from public.marketplace_listings l where l.id = p_row.entity_id;
      else
        v_url := '';
      end if;
    end;
  end if;

  v_tag := p_row.type || ':' || coalesce(
    p_row.metadata ->> 'comment_id',
    p_row.metadata ->> 'post_id',
    p_row.entity_id::text,
    '');
  return jsonb_build_object('title', v_title, 'body', v_body,
                            'url', coalesce(v_url, ''), 'tag', v_tag,
                            'category', v_cat, 'nid', p_row.id,
                            'entity_id', p_row.entity_id,
                            'post_id', v_post,
                            'comment_id', p_row.metadata ->> 'comment_id',
                            'created_at', to_jsonb(p_row.created_at));
end $$;

grant execute on function public.notification_push_payload(public.notifications) to service_role;

-- ---------------------------------------------------------------------------
-- 5. QUIZ NOTIFY v2 — cohort first, campus-wide fallback for a young campus
--    (0073 body + fallback; dedupe, gates and job logging unchanged)
-- ---------------------------------------------------------------------------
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
  v_copy text;
  r record;
begin
  select * into v_item from public.pulse_items i
   where i.id = p_item and i.kind = 'quiz' and i.status = 'approved';
  if v_item.id is null then
    return jsonb_build_object('ok', false, 'reason', 'item-not-approved-quiz');
  end if;

  -- dedupe: re-saving an approved row must never re-blast the campus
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

  v_min := public.pulse_cfg('pulse.notify.cohortMinScore', 0.65);
  v_cap := public.pulse_cfg('pulse.notify.cohortCap', 300)::int;
  v_min_cohort := public.pulse_cfg('pulse.notify.minCohort', 3)::int;
  v_broadcast := public.pulse_cfg('pulse.notify.broadcastWhenSmall', 1)::int;
  v_daily := public.pulse_cfg('pulse.notify.quizDailyCap', 2)::int;
  v_copy := left(regexp_replace(v_item.body, '\s+', ' ', 'g'), 110);

  -- the interest cohort: students whose learned profile says this topic is a
  -- strong interest; personalization respected (absent row = default on)
  for r in (
    select u.user_id
      from public.pulse_user_interests u
      left join public.pulse_user_prefs p on p.user_id = u.user_id
     where u.topic = v_topic
       and u.score >= v_min
       and coalesce(p.personalization, true)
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
        r.user_id, null, 'pulse_quiz', 'pulse_item', p_item,
        jsonb_build_object(
          'title', left(v_item.body, 120),
          'push_title', 'New quiz on CAMPUS Pulse',
          'push_body', v_copy || ' — see how you score',
          'push_url', '#pulse',
          'push_tag', 'pulse_quiz:' || p_item::text,
          'topic', v_topic));
      v_count := v_count + 1;
    end if;
  end loop;

  -- EARLY-CAMPUS FALLBACK: an empty/nascent cohort would mean the quiz is
  -- published but nobody ever hears about it. When the cohort is below the
  -- configured minimum, reach every opted-in member with a registered device
  -- (still respecting prefs, quiet hours and the 3-day per-item dedupe).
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
        r.id, null, 'pulse_quiz', 'pulse_item', p_item,
        jsonb_build_object(
          'title', left(v_item.body, 120),
          'push_title', 'New quiz on CAMPUS Pulse',
          'push_body', v_copy || ' — see how you score',
          'push_url', '#pulse',
          'push_tag', 'pulse_quiz:' || p_item::text,
          'topic', v_topic,
          'fallback', true));
      v_count := v_count + 1;
    end loop;
  end if;

  perform public.pulse_log_job('pulse.notify', p_item::text, true,
    jsonb_build_object('topic', v_topic, 'queued', v_count,
                       'cohortMin', v_min, 'minCohort', v_min_cohort));
  return jsonb_build_object('ok', true, 'queued', v_count, 'topic', v_topic);
end $$;

revoke all on function public.pulse_notify_quiz(uuid) from public, anon, authenticated;
grant execute on function public.pulse_notify_quiz(uuid) to service_role;

-- ---------------------------------------------------------------------------
-- 6. IDLE NUDGE v2 — Android devices count, last_seen_at is honoured,
--    push copy is explicit (0073 body + those three changes only)
-- ---------------------------------------------------------------------------
create or replace function public.pulse_nudge_idle()
returns json
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_idle int;
  v_cap int;
  v_quiz record;
  v_count int := 0;
  v_copy text;
  r record;
begin
  -- the edge function's service client (cron) or a pulse admin may run this
  if auth.uid() is not null then
    if not public.has_op('pulse.admin') then
      raise exception 'Only campus admins can run Pulse nudges.';
    end if;
  elsif coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Pulse nudges run through the server pipeline only.';
  end if;

  v_idle := public.pulse_cfg('pulse.nudge.idleDays', 7)::int;
  v_cap  := public.pulse_cfg('pulse.nudge.cap', 100)::int;

  select id, body into v_quiz
    from public.pulse_items
   where kind = 'quiz' and status = 'approved'
   order by random()
   limit 1;
  if v_quiz.id is null then
    return jsonb_build_object('ok', true, 'notified', 0, 'reason', 'no-quiz');
  end if;
  v_copy := left(regexp_replace(v_quiz.body, '\s+', ' ', 'g'), 110);

  for r in (
    select p.id
      from public.profiles p
     where (exists (select 1 from public.push_subscriptions s where s.user_id = p.id)
            or exists (select 1 from public.device_tokens d where d.user_id = p.id))
       and (p.last_seen_at is null
            or p.last_seen_at < now() - (v_idle || ' days')::interval)
       and not exists (                                                                       -- genuinely idle
             select 1 from public.pulse_events e
              where e.user_id = p.id and e.created_at > now() - (v_idle || ' days')::interval)
       and not exists (
             select 1 from public.pulse_responses v
              where v.user_id = p.id and v.created_at > now() - (v_idle || ' days')::interval)
       and not exists (
             select 1 from public.pulse_reactions c
              where c.user_id = p.id and c.created_at > now() - (v_idle || ' days')::interval)
       and not exists (
             select 1 from public.pulse_attempts a
              where a.user_id = p.id and a.created_at > now() - (v_idle || ' days')::interval)
       and not exists (                                                                       -- at most one nudge a week
             select 1 from public.notifications n
              where n.recipient_id = p.id and n.type = 'pulse_nudge'
                and n.created_at > now() - interval '7 days')
       and not exists (                                                                       -- never stack on a fresh quiz ping
             select 1 from public.notifications n
              where n.recipient_id = p.id and n.type = 'pulse_quiz'
                and n.created_at > now() - interval '2 days')
     order by p.created_at desc
     limit v_cap
  ) loop
    perform public.create_notification(
      r.id, null, 'pulse_nudge', 'pulse_item', v_quiz.id,
      jsonb_build_object(
        'title', left(v_quiz.body, 120),
        'push_title', 'Campus Pulse',
        'push_body', v_copy || ' — no streak, no pressure',
        'push_url', '#pulse',
        'push_tag', 'pulse_nudge:' || v_quiz.id::text));
    v_count := v_count + 1;
  end loop;

  perform public.pulse_log_job('pulse.nudge', now()::date::text, true,
    jsonb_build_object('notified', v_count, 'idleDays', v_idle));
  return jsonb_build_object('ok', true, 'notified', v_count);
end $$;

revoke all on function public.pulse_nudge_idle() from public, anon, authenticated;
grant execute on function public.pulse_nudge_idle() to service_role;

-- ---------------------------------------------------------------------------
-- 7. TRENDING — "campus is buzzing" for members who have not visited
--    Signals: topic feedback + quiz responses in the window. Targeting is
--    server-side only; users get at most one trending ping per 3 days and
--    never more than the weekly Pulse cap.
-- ---------------------------------------------------------------------------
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
  v_topic text;
  v_signals int;
  v_item uuid;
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

    -- a concrete approved quiz in that topic gives the notification a real
    -- destination; absent one, the app still lands on the Pulse tab
    select i.id into v_item
      from public.pulse_items i
     where i.kind = 'quiz' and i.status = 'approved'
       and public.pulse_topic_resolve(i.category) = v_row.topic
     order by random()
     limit 1;

    perform public.create_notification(
      v_row.id, null, 'pulse_trending', 'pulse_item', v_item,
      jsonb_build_object(
        'title', 'Trending in ' || initcap(replace(v_row.topic, '_', ' ')),
        'push_title', 'Trending on campus: ' || initcap(replace(v_row.topic, '_', ' ')),
        'push_body', coalesce(v_signals, 0)::text || ' reactions today — see what''s buzzing',
        'push_url', '#pulse',
        'push_tag', 'pulse_trending:' || v_row.topic,
        'topic', v_row.topic));
    v_count := v_count + 1;
  end loop;

  perform public.pulse_log_job('pulse.trending',
    now()::date::text || ':' || extract(hour from now())::text, true,
    jsonb_build_object('notified', v_count, 'topics', v_topics));
  return jsonb_build_object('ok', true, 'notified', v_count);
end $$;

revoke all on function public.pulse_notify_trending() from public, anon, authenticated;
grant execute on function public.pulse_notify_trending() to service_role;

-- ---------------------------------------------------------------------------
-- 7b. TRENDING CONVERSATION — one genuinely busy public post, sent only to
--     members who have not opened the app recently. Public audience only, so
--     the recipient is always allowed to see the destination. Runs before the
--     topic job; the two share a single 3-day per-user cooldown.
-- ---------------------------------------------------------------------------
create or replace function public.pulse_notify_trending_posts()
returns json
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_hours int;
  v_idle int;
  v_min int;
  v_cap int;
  v_weekly int;
  v_post record;
  v_count int := 0;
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
  v_min    := public.pulse_cfg('pulse.trending.postMinEngagement', 5)::int;
  v_cap    := public.pulse_cfg('pulse.trending.cap', 200)::int;
  v_weekly := public.pulse_cfg('pulse.notify.pulseWeeklyCap', 4)::int;

  -- the busiest public, published post in the window; likes + replies count
  select p.id,
         p.author_id,
         left(regexp_replace(p.body, '\s+', ' ', 'g'), 90) as preview,
         ((select count(*) from public.post_likes l
            where l.post_id = p.id
              and l.created_at > now() - make_interval(hours => v_hours))
        + (select count(*) from public.post_comments c
            where c.post_id = p.id
              and c.created_at > now() - make_interval(hours => v_hours)))::int as score
    into v_post
    from public.posts p
   where p.audience = 'public'
     and p.is_published
   order by score desc, p.created_at desc
   limit 1;

  if v_post.id is null or coalesce(v_post.score, 0) < v_min then
    return jsonb_build_object('ok', true, 'notified', 0, 'reason', 'no-hot-post');
  end if;

  for v_row in (
    select p.id
      from public.profiles p
     where coalesce(p.account_status, 'active') = 'active'
       and p.id <> v_post.author_id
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
    perform public.create_notification(
      v_row.id, v_post.author_id, 'pulse_trending_post', 'post', v_post.id,
      jsonb_build_object(
        'title', 'Hot on campus',
        'push_title', 'Hot on campus right now',
        'push_body', case when coalesce(v_post.score, 0) = 1
                          then '1 reaction or reply today — join the conversation'
                          else coalesce(v_post.score, 0)::text || ' reactions and replies today — join the conversation'
                     end,
        'push_url', '#p/' || v_post.id::text,
        'push_tag', 'pulse_trending_post:' || v_post.id::text,
        'post_id', v_post.id,
        'preview', v_post.preview));
    v_count := v_count + 1;
  end loop;

  perform public.pulse_log_job('pulse.trending_post',
    now()::date::text || ':' || extract(hour from now())::text, true,
    jsonb_build_object('notified', v_count, 'post', v_post.id, 'score', v_post.score));
  return jsonb_build_object('ok', true, 'notified', v_count);
end $$;

revoke all on function public.pulse_notify_trending_posts() from public, anon, authenticated;
grant execute on function public.pulse_notify_trending_posts() to service_role;

-- ---------------------------------------------------------------------------
-- 8. WEEKLY RECAP — a personal, honest summary (no streaks, no guilt)
-- ---------------------------------------------------------------------------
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
        'title', 'Your week on Pulse',
        'push_title', 'Your week on Pulse',
        'push_body', v_row.quizzes::text || ' quiz' || case when v_row.quizzes = 1 then '' else 'zes' end
                     || ' · ' || v_row.reactions::text || ' reaction' || case when v_row.reactions = 1 then '' else 's' end
                     || coalesce(' · top topic: ' || initcap(replace(v_row.top_topic, '_', ' ')), ''),
        'push_url', '#pulse',
        'push_tag', 'pulse_recap:' || to_char(now(), 'IYYY-IW'),
        'quizzes', v_row.quizzes,
        'reactions', v_row.reactions,
        'topic', v_row.top_topic));
    v_count := v_count + 1;
  end loop;

  perform public.pulse_log_job('pulse.recap', to_char(now(), 'IYYY-IW'), true,
    jsonb_build_object('notified', v_count));
  return jsonb_build_object('ok', true, 'notified', v_count);
end $$;

revoke all on function public.pulse_notify_recap() from public, anon, authenticated;
grant execute on function public.pulse_notify_recap() to service_role;

-- ---------------------------------------------------------------------------
-- 9. ADMIN OBSERVABILITY + TEST SEND (StaffConsole)
-- ---------------------------------------------------------------------------
create or replace function public.pulse_admin_notify_stats()
returns json
language plpgsql stable security definer set search_path = ''
as $$
declare v jsonb;
begin
  if not public.has_op('pulse.admin') then
    raise exception 'Only campus admins can read notification stats.';
  end if;
  select jsonb_build_object(
    'today', (select count(*) from public.notifications
               where type like 'pulse%' and created_at >= date_trunc('day', now())),
    'week',  (select count(*) from public.notifications
               where type like 'pulse%' and created_at > now() - interval '7 days'),
    'byType', (select coalesce(jsonb_object_agg(t.type, t.c), '{}'::jsonb)
                 from (select type, count(*)::int as c
                         from public.notifications
                        where type like 'pulse%'
                          and created_at > now() - interval '7 days'
                        group by type) t),
    'queue', (select jsonb_build_object(
                 'pending',   count(*) filter (where status = 'pending'),
                 'delivered', count(*) filter (where status = 'delivered'),
                 'failed',    count(*) filter (where status = 'failed'))
                from public.push_queue
               where created_at > now() - interval '7 days'),
    'devices', (select jsonb_build_object(
                  'android', count(*) filter (where platform = 'android'),
                  'ios',     count(*) filter (where platform = 'ios'))
                 from public.device_tokens),
    'browsers', (select count(*) from public.push_subscriptions)
  ) into v;
  return v;
end $$;

revoke all on function public.pulse_admin_notify_stats() from public, anon;
grant execute on function public.pulse_admin_notify_stats() to authenticated;

create or replace function public.pulse_admin_test_push(p_kind text default 'quiz')
returns json
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_type text;
  v_title text;
  v_body text;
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
    when 'quiz'     then 'New quiz on CAMPUS Pulse'
    when 'trending' then 'Trending on campus: Technology'
    when 'recap'    then 'Your week on Pulse'
    else                 'Campus Pulse' end;
  v_body := case p_kind
    when 'quiz'     then 'Test quiz alert — this is how a new quiz reaches your phone.'
    when 'trending' then '12 reactions today — see what''s buzzing. (test)'
    when 'recap'    then '3 quizzes · 12 reactions · top topic: Technology (test)'
    else                 'A fresh quiz is waiting — no streak, no pressure. (test)' end;

  v_id := public.create_notification(
    v_uid, null, v_type,
    case when p_kind = 'quiz' then 'pulse_item' else 'pulse_test' end,
    v_item,
    jsonb_build_object(
      'title', v_title,
      'push_title', v_title,
      'push_body', v_body,
      'push_url', '#pulse',
      'push_tag', 'pulse_test:' || p_kind || ':' || to_char(now(), 'YYYYMMDDHH24MISS'),
      'test', true));
  return jsonb_build_object('ok', v_id is not null, 'notification', v_id, 'kind', p_kind);
end $$;

revoke all on function public.pulse_admin_test_push(text) from public, anon;
grant execute on function public.pulse_admin_test_push(text) to authenticated;

-- ---------------------------------------------------------------------------
-- 9b. MANUAL PUSH — same 0073 behaviour (admin-only, 3-day per-item cooldown,
--     cohort/all scopes) with the 2.2 push copy and a one-tap Pulse deep link.
-- ---------------------------------------------------------------------------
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
  v_copy text;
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

  -- per-item cooldown so a double-click can never spam the campus
  if exists (select 1 from public.notifications n
              where n.type = 'pulse_quiz' and n.entity_id = p_item
                and n.created_at > now() - interval '3 days') then
    return jsonb_build_object('ok', true, 'queued', 0, 'reason', 'recently-notified');
  end if;

  v_copy := left(regexp_replace(v_item.body, '\s+', ' ', 'g'), 110);

  if p_scope = 'all' then
    for r in (
      select p.id from public.profiles p
       where p.id <> auth.uid()
       order by p.created_at desc
       limit 1000
    ) loop
      if not exists (select 1 from public.notifications n
                      where n.recipient_id = r.id
                        and n.type = 'pulse_quiz'
                        and n.entity_id = p_item) then
        perform public.create_notification(
          r.id, null, 'pulse_quiz', 'pulse_item', p_item,
          jsonb_build_object(
            'title', left(v_item.body, 120),
            'push_title', 'New quiz on CAMPUS Pulse',
            'push_body', v_copy || ' — see how you score',
            'push_url', '#pulse',
            'push_tag', 'pulse_quiz:' || p_item::text,
            'topic', v_item.category));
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
       order by u.score desc
       limit v_cap
    ) loop
      if not exists (select 1 from public.notifications n
                      where n.recipient_id = r.user_id
                        and n.type = 'pulse_quiz'
                        and n.entity_id = p_item) then
        perform public.create_notification(
          r.user_id, null, 'pulse_quiz', 'pulse_item', p_item,
          jsonb_build_object(
            'title', left(v_item.body, 120),
            'push_title', 'New quiz on CAMPUS Pulse',
            'push_body', v_copy || ' — see how you score',
            'push_url', '#pulse',
            'push_tag', 'pulse_quiz:' || p_item::text,
            'topic', v_topic));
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

revoke all on function public.pulse_admin_push_quiz(uuid, text) from public, anon;
grant execute on function public.pulse_admin_push_quiz(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 10. CONFIG WHITELIST — 0073 list + the 0074 numeric keys
-- ---------------------------------------------------------------------------
create or replace function public.pulse_admin_config_set(p_key text, p_value numeric)
returns json
language plpgsql volatile security definer set search_path = ''
as $$
declare v_actor uuid := auth.uid();
begin
  if not public.has_op('pulse.admin') then
    raise exception 'Only campus admins can adjust Pulse configuration.';
  end if;
  if p_key not in ('pulse.weight.relevance','pulse.weight.quality','pulse.weight.freshness',
                   'pulse.weight.engagement','pulse.weight.diversity','pulse.minSample',
                   'pulse.trendMinLiftPts','pulse.freshnessDays','pulse.engagementPriorStrength',
                   'pulse.engagementBaseline','pulse.statementDeck',
                   'pulse.recommend.interest','pulse.recommend.quality','pulse.recommend.freshness',
                   'pulse.recommend.diversity','pulse.recommend.satisfaction','pulse.recommend.campus',
                   'pulse.recommend.exploration',
                   'pulse.ai.enabled','pulse.ai.dailyBudget','pulse.ai.maxRetries','pulse.ai.autoPublish',
                   'pulse.notify.auto','pulse.notify.cohortMinScore','pulse.notify.cohortCap',
                   'pulse.notify.minCohort','pulse.notify.broadcastWhenSmall',
                   'pulse.notify.pulseWeeklyCap','pulse.notify.quizDailyCap',
                   'pulse.nudge.idleDays','pulse.nudge.cap',
                   'pulse.trending.windowHours','pulse.trending.idleHours',
                   'pulse.trending.minSignals','pulse.trending.postMinEngagement',
                   'pulse.trending.cap',
                   'pulse.reengage.idleDays','pulse.reengage.cap',
                   'pulse.recap.enabled','pulse.recap.cap') then
    raise exception 'That configuration key is not adjustable.';
  end if;
  update public.pulse_config
     set value = to_jsonb(p_value), updated_at = now(), updated_by = v_actor
   where key = p_key;
  if not found then raise exception 'Unknown configuration key.'; end if;
  perform public.log_staff_action('pulse.config', null, null,
    jsonb_build_object('key', p_key, 'value', p_value));
  return jsonb_build_object('ok', true);
end $$;

-- =============================================================================
-- END 0074
-- =============================================================================
