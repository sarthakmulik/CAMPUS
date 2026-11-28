-- ============================================================================
-- Migration 0077: View-Once Camera Photos + Android Chat Notification Actions
--
-- 1. Preserves `view_once: true` on media attachments inside send_chat_message.
-- 2. Adds server-tracked single-view receipts (chat_view_once_receipts) +
--    open_view_once_attachment() & fetch_view_once_receipts() RPCs so a
--    view-once snap cannot be re-opened after closing or reloading.
-- 3. Adds `message_id`, `sender_name`, and view-once preview copy into
--    notification_push_payload() so Android notifications can show inline
--    [Reply], [❤️ Like], and [Mark read] buttons cleanly.
-- ============================================================================

-- 1. Track single-view openings per message/path/viewer ---------------------
create table if not exists public.chat_view_once_receipts (
  message_id uuid not null references public.chat_messages(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  path       text not null,
  opened_at  timestamptz not null default now(),
  primary key (message_id, user_id, path)
);

create index if not exists idx_chat_view_once_receipts_msg
  on public.chat_view_once_receipts (message_id);

alter table public.chat_view_once_receipts enable row level security;
revoke all on public.chat_view_once_receipts from anon, authenticated;

-- 2. Update send_chat_message to preserve `view_once` on image/video media ---
create or replace function public.send_chat_message(
  p_conversation uuid,
  p_body text,
  p_parent_id uuid default null,
  p_attachments jsonb default '[]'::jsonb,
  p_shared_kind text default null,
  p_shared_id uuid default null
)
returns setof public.chat_message_shape
language plpgsql security definer set search_path = public as $$
declare
  v_me uuid := auth.uid();
  v_body text;
  v_club uuid;
  v_kind text;
  v_status text;
  v_created_by uuid;
  v_member boolean;
  v_attachments jsonb := '[]'::jsonb;
  v_att jsonb;
  v_view_once boolean;
  v_parent record;
  v_parent_id uuid;
  v_id uuid;
  v_recent int;
  v_tags text[];
  v_mentioned uuid;
  v_college uuid;
begin
  if v_me is null then
    raise exception 'Sign in to send messages.';
  end if;

  select con.club_id, con.kind, con.status, con.created_by, exists (
    select 1 from public.conversation_members m
    where m.conversation_id = con.id and m.user_id = v_me
  ) into v_club, v_kind, v_status, v_created_by, v_member
  from public.conversations con
  where con.id = p_conversation;

  if not found or not v_member then
    raise exception 'You are not part of this conversation.';
  end if;

  if v_status is distinct from 'accepted' then
    if v_kind = 'dm' and v_status = 'pending' then
      if v_created_by <> v_me
        or exists (
          select 1 from public.chat_messages m
          where m.conversation_id = p_conversation and m.sender_id = v_me
        ) then
        raise exception 'Chat request sent — % needs to accept before you can send more.', coalesce(
          (select coalesce(prx.display_name, prx.username, 'your classmate')
             from public.conversation_members mm
             join public.profiles prx on prx.id = mm.user_id
             where mm.conversation_id = p_conversation and mm.user_id <> v_me
             limit 1), 'your classmate');
      end if;
    elsif v_kind = 'dm' and v_status = 'declined' then
      raise exception 'This chat request was declined — sending is closed.';
    else
      raise exception 'This conversation is not open yet.';
    end if;
  end if;

  select count(*) into v_recent
  from public.chat_messages
  where conversation_id = p_conversation
    and sender_id = v_me
    and created_at > now() - interval '30 seconds';
  if v_recent >= 8 then
    raise exception 'Sending too fast — wait a few seconds.';
  end if;

  if p_attachments is not null and jsonb_typeof(p_attachments) = 'array' then
    if jsonb_array_length(p_attachments) > 4 then
      raise exception 'A message can carry at most 4 attachments.';
    end if;
    for v_att in select * from jsonb_array_elements(p_attachments) loop
      if not (v_att ? 'path' and v_att ? 'name') then
        raise exception 'That attachment is incomplete — try uploading it again.';
      end if;
      if (v_att->>'path') !~ ('^' || p_conversation::text || '/.+') then
        raise exception 'That attachment does not belong to this conversation.';
      end if;
      if (v_att->>'mime') not in (
        'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf',
        'text/plain', 'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.ms-powerpoint',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'video/mp4', 'video/webm', 'video/quicktime',
        'audio/webm', 'audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/wav'
      ) then
        raise exception 'That file type is not supported.';
      end if;
      if coalesce((v_att->>'size')::numeric, 0) <= 0
        or coalesce((v_att->>'size')::numeric, 0) > 26214400 then
        raise exception 'Attachments can be at most 25 MB.';
      end if;
      if char_length(coalesce(v_att->>'name', '')) = 0
        or char_length(v_att->>'name') > 180 then
        raise exception 'That file name is invalid.';
      end if;
      v_view_once := coalesce((v_att->>'view_once')::boolean, false)
        and (left(v_att->>'mime', 6) = 'image/' or left(v_att->>'mime', 6) = 'video/');

      v_attachments := v_attachments || jsonb_strip_nulls(jsonb_build_object(
        'path', v_att->>'path',
        'name', left(v_att->>'name', 180),
        'mime', v_att->>'mime',
        'size', (v_att->>'size')::numeric,
        'view_once', case when v_view_once then true else null end
      ));
    end loop;
  end if;

  if p_shared_kind is not null then
    if p_shared_kind not in ('reel', 'post', 'profile', 'listing', 'event')
      or p_shared_id is null then
      raise exception 'That content cannot be shared.';
    end if;
    if jsonb_array_length(v_attachments) > 0 then
      raise exception 'A shared card cannot carry file attachments too.';
    end if;
    if p_parent_id is not null then
      raise exception 'A shared card cannot be a reply at the same time.';
    end if;

    select coalesce(cpr.college_id, null) into v_college
    from public.profiles cpr where cpr.id = v_me;

    if p_shared_kind in ('reel', 'post') then
      if not exists (
        select 1 from public.posts sp
        where sp.id = p_shared_id and sp.is_published = true
      ) then
        raise exception 'That content is not available.';
      end if;
    elsif p_shared_kind = 'profile' then
      if not exists (
        select 1 from public.profiles pp where pp.id = p_shared_id
      ) then
        raise exception 'That profile is not available.';
      end if;
    elsif p_shared_kind = 'listing' then
      if not exists (
        select 1 from public.marketplace_listings ml
        where ml.id = p_shared_id and ml.status = 'active'
          and ml.moderation_status = 'clean'
          and (ml.owner_id = v_me
            or ml.audience = 'global'
            or (ml.college_id is not null and ml.college_id = v_college))
      ) then
        raise exception 'That listing is not available to share.';
      end if;
    elsif p_shared_kind = 'event' then
      if not exists (
        select 1 from public.events ev
        where ev.id = p_shared_id and coalesce(ev.published, true)
          and (ev.created_by = v_me
            or ev.audience = 'public'
            or (ev.audience = 'college' and ev.college_id is not null and ev.college_id = v_college)
            or (ev.audience = 'community' and ev.club_id is not null
              and public.is_club_active_member(ev.club_id, v_me)))
      ) then
        raise exception 'That event is not available to share.';
      end if;
    end if;
  end if;

  v_body := nullif(trim(coalesce(p_body, '')), '');
  if v_body is null and jsonb_array_length(v_attachments) = 0 and p_shared_kind is null then
    raise exception 'Write something first.';
  end if;
  if v_body is not null and char_length(v_body) > 2000 then
    raise exception 'Messages can be at most 2000 characters.';
  end if;

  if p_parent_id is not null then
    select pm.id, pm.parent_message_id into v_parent
    from public.chat_messages pm
    where pm.id = p_parent_id
      and pm.conversation_id = p_conversation
      and pm.deleted_at is null;
    if v_parent is null then
      raise exception 'That message can no longer be replied to.';
    end if;
    if v_parent.parent_message_id is not null then
      p_parent_id := v_parent.parent_message_id;
    else
      p_parent_id := v_parent.id;
    end if;
    v_parent_id := p_parent_id;
  end if;

  insert into public.chat_messages (conversation_id, sender_id, body, parent_message_id, attachments, shared_kind, shared_id)
  values (p_conversation, v_me, v_body, v_parent_id, v_attachments, p_shared_kind, p_shared_id)
  returning id into v_id;

  if v_club is not null and v_body is not null then
    select coalesce(array_agg(distinct rm[1]), '{}') into v_tags
    from regexp_matches(' ' || v_body, '(?:^|[^a-zA-Z0-9_.@-])@([a-z0-9_]{3,20})', 'g') rm;
    if array_length(v_tags, 1) > 10 then
      select array_agg(t) into v_tags
      from (select distinct t from unnest(v_tags) t order by t limit 10) s;
    end if;
    for i in 1 .. coalesce(array_length(v_tags, 1), 0) loop
      select pr.id into v_mentioned
      from public.profiles pr
      where lower(pr.username) = v_tags[i];
      if v_mentioned is not null and v_mentioned <> v_me
        and public.is_club_active_member(v_club, v_mentioned) then
        perform public.notify_member(v_mentioned, v_me, 'chat_mention', 'club_chat', v_id);
      end if;
    end loop;
  end if;

  return query
  select m.* from public.chat_all(p_conversation) m where m.id = v_id;
end $$;

-- 3. Open / claim a single view on a view-once attachment -------------------
create or replace function public.open_view_once_attachment(
  p_message_id uuid,
  p_path text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_msg public.chat_messages%rowtype;
  v_existing timestamptz;
  v_now timestamptz := now();
begin
  if v_me is null then
    raise exception 'Authentication required';
  end if;

  select * into v_msg
  from public.chat_messages
  where id = p_message_id and deleted_at is null;

  if not found or not public.is_conversation_member(v_msg.conversation_id) then
    raise exception 'You do not have access to this attachment.';
  end if;

  if not exists (
    select 1
    from jsonb_array_elements(coalesce(v_msg.attachments, '[]'::jsonb)) as a
    where a->>'path' = p_path
      and coalesce((a->>'view_once')::boolean, false) = true
  ) then
    raise exception 'View-once attachment not found.';
  end if;

  if v_msg.sender_id = v_me then
    raise exception 'You sent this view-once photo — only recipients can open it.';
  end if;

  select opened_at into v_existing
  from public.chat_view_once_receipts
  where message_id = p_message_id
    and user_id = v_me
    and path = p_path;

  if found then
    raise exception 'This view-once photo was already opened.';
  end if;

  insert into public.chat_view_once_receipts (message_id, user_id, path, opened_at)
  values (p_message_id, v_me, p_path, v_now);

  return jsonb_build_object('ok', true, 'opened_at', v_now);
end;
$$;

revoke all on function public.open_view_once_attachment(uuid, text) from anon;
grant execute on function public.open_view_once_attachment(uuid, text) to authenticated;

-- 4. Fetch view-once receipt status for a conversation ----------------------
create or replace function public.fetch_view_once_receipts(
  p_conversation uuid
)
returns table (
  message_id uuid,
  path text,
  opened_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select r.message_id, r.path, max(r.opened_at) as opened_at
  from public.chat_view_once_receipts r
  join public.chat_messages m on m.id = r.message_id
  where m.conversation_id = p_conversation
    and public.is_conversation_member(p_conversation)
    and (r.user_id = auth.uid() or m.sender_id = auth.uid())
  group by r.message_id, r.path;
$$;

revoke all on function public.fetch_view_once_receipts(uuid) from anon;
grant execute on function public.fetch_view_once_receipts(uuid) to authenticated;

-- 5. Update notification_push_payload to pass message_id & sender_name ------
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

  if p_row.metadata ? 'push_title' or p_row.metadata ? 'push_body' then
    v_title := coalesce(nullif(p_row.metadata ->> 'push_title', ''), 'CAMPUS');
    v_body  := coalesce(nullif(p_row.metadata ->> 'push_body',  ''), 'Open CAMPUS to see what is new');
    v_url   := coalesce(p_row.metadata ->> 'push_url', '');
    v_tag   := coalesce(
      nullif(p_row.metadata ->> 'push_tag', ''),
      p_row.type || ':' || coalesce(p_row.entity_id::text, ''));
    return jsonb_build_object(
      'title',   v_title,
      'body',    v_body,
      'url',     v_url,
      'tag',     v_tag,
      'category', v_cat,
      'nid',     p_row.id,
      'entity_id', p_row.entity_id,
      'post_id', p_row.metadata ->> 'post_id',
      'comment_id', p_row.metadata ->> 'comment_id',
      'created_at', to_jsonb(p_row.created_at));
  end if;

  if p_row.type = 'chat_message' then
    v_title := coalesce(v_actor.display_name, 'Someone');
    if v_prefs.message_preview then
      select b.id as msg_id, b.body, b.attachments, b.shared_kind into v_msg
        from public.chat_messages b
       where b.conversation_id = p_row.entity_id
         and b.deleted_at is null
       order by b.created_at desc limit 1;
      v_preview := null;
      if found then
        if coalesce(btrim(v_msg.body), '') <> '' then
          v_preview := left(btrim(v_msg.body), 100);
        elsif v_msg.shared_kind is not null then
          v_preview := 'shared a post with you';
        elsif v_msg.attachments is not null
          and jsonb_array_length(v_msg.attachments) > 0 then
          if coalesce((v_msg.attachments -> 0 ->> 'view_once')::boolean, false) then
            v_preview := '📷 Sent a view-once photo';
          else
            v_preview := 'sent an attachment';
          end if;
        end if;
      end if;
      v_body := coalesce(v_preview, 'New message — open to read');
    else
      select b.id as msg_id into v_msg
        from public.chat_messages b
       where b.conversation_id = p_row.entity_id
         and b.deleted_at is null
       order by b.created_at desc limit 1;
      v_body := 'New message — open to read';
    end if;
    v_url := '#chat/' || coalesce(p_row.entity_id::text, '');
    v_tag := 'chat:' || coalesce(p_row.entity_id::text, '');
    return jsonb_build_object(
      'title', v_title,
      'body', v_body,
      'url', v_url,
      'tag', v_tag,
      'category', v_cat,
      'nid', p_row.id,
      'entity_id', p_row.entity_id,
      'message_id', v_msg.msg_id,
      'sender_name', coalesce(v_actor.display_name, 'Someone'),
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
        when 'club_role_changed'  then 'Your role in '             || coalesce(v_name, 'the community') || ' changed'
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
