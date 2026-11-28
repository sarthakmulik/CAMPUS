-- 0078_unbreakable_view_once_security.sql
-- Locks down View-Once photos and videos at RPC and Storage RLS layers:
--  1) chat_view_once_receipts tracks a short active viewing window (`expires_at`).
--  2) Storage object reads/signed URLs for view-once media require an active,
--     unexpired recipient receipt — senders, forwarders, other members, and
--     post-close readers are denied at storage RLS level.
--  3) close_view_once_attachment immediately expires the viewing window when the
--     viewer closes, navigates away, or the app enters background.
--  4) forward_chat_message rejects any source message containing view_once media.
--  5) send_chat_message rejects attachment path reuse across messages.

-- 1. Add short-lived active window column to receipts ------------------------
alter table public.chat_view_once_receipts
  add column if not exists expires_at timestamptz not null default (now() + interval '120 seconds');

-- Any historical receipts already opened before this migration must not stay
-- readable if still sitting around.
update public.chat_view_once_receipts
set expires_at = opened_at
where expires_at > now() + interval '120 seconds'
   or opened_at < now() - interval '120 seconds';

-- 2. Storage read helper for chat-media objects ------------------------------
create or replace function public.can_read_chat_media_object(
  p_path text
)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_conv uuid;
  v_vo_msg_id uuid;
begin
  if v_me is null or p_path is null then
    return false;
  end if;

  begin
    v_conv := nullif(split_part(p_path, '/', 1), '')::uuid;
  exception when invalid_text_representation then
    return false;
  end;

  if v_conv is null or not public.is_conversation_member(v_conv) then
    return false;
  end if;

  -- Check if this object path is attached as view_once in any non-deleted message
  select cm.id into v_vo_msg_id
  from public.chat_messages cm,
    jsonb_array_elements(coalesce(cm.attachments, '[]'::jsonb)) as a
  where cm.conversation_id = v_conv
    and a->>'path' = p_path
    and coalesce((a->>'view_once')::boolean, false) = true
  order by cm.created_at desc
  limit 1;

  if v_vo_msg_id is null then
    -- Normal (non-view-once) attachment: conversation members may read unless message unsent.
    if exists (
      select 1
      from public.chat_messages cm,
        jsonb_array_elements(coalesce(cm.attachments, '[]'::jsonb)) as a
      where cm.conversation_id = v_conv
        and cm.deleted_at is not null
        and a->>'path' = p_path
    ) then
      return false;
    end if;
    return true;
  end if;

  -- View-once media: strictly require an active recipient receipt window.
  -- Senders never get a receipt row, and expired/closed receipts deny reads.
  return exists (
    select 1
    from public.chat_view_once_receipts r
    join public.chat_messages m on m.id = r.message_id
    where r.message_id = v_vo_msg_id
      and m.deleted_at is null
      and m.sender_id <> v_me
      and r.path = p_path
      and r.user_id = v_me
      and r.expires_at > now()
  );
end;
$$;

revoke all on function public.can_read_chat_media_object(text) from anon;
grant execute on function public.can_read_chat_media_object(text) to authenticated;

drop policy if exists "chat media members read" on storage.objects;
create policy "chat media members read"
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'chat-media'
    and public.can_read_chat_media_object(name)
  );

-- 3. Harden send_chat_message against attachment path cloning ----------------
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
      -- Never allow re-referencing an existing attachment path from another message
      if exists (
        select 1
        from public.chat_messages existing_msg,
          jsonb_array_elements(coalesce(existing_msg.attachments, '[]'::jsonb)) as prev_att
        where prev_att->>'path' = (v_att->>'path')
      ) then
        raise exception 'That attachment path cannot be reused.';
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

-- 4. Block forwarding of any message carrying View-Once media ----------------
create or replace function public.forward_chat_message(
  p_message uuid,
  p_target uuid,
  p_attachments jsonb default null
)
returns setof public.chat_message_shape
language plpgsql security definer set search_path = public as $$
declare
  v_me uuid := auth.uid();
  v_src record;
  v_status text;
  v_created_by uuid;
  v_kind text;
  v_member boolean;
  v_att jsonb := '[]'::jsonb;
  v_att_item jsonb;
  v_id uuid;
begin
  if v_me is null then
    raise exception 'Sign in first.';
  end if;

  select msg.* into v_src
  from public.chat_messages msg
  join public.conversation_members cm on cm.conversation_id = msg.conversation_id
  where msg.id = p_message and cm.user_id = v_me and cm.conversation_id <> p_target;
  if v_src is null then
    raise exception 'That message is not yours to forward.';
  end if;
  if v_src.deleted_at is not null or v_src.is_system then
    raise exception 'That message cannot be forwarded.';
  end if;

  if exists (
    select 1
    from jsonb_array_elements(coalesce(v_src.attachments, '[]'::jsonb)) as a
    where coalesce((a->>'view_once')::boolean, false) = true
  ) then
    raise exception 'View-once media cannot be forwarded.';
  end if;

  select con.status, con.created_by, con.kind, exists (
    select 1 from public.conversation_members m
    where m.conversation_id = con.id and m.user_id = v_me
  ) into v_status, v_created_by, v_kind, v_member
  from public.conversations con where con.id = p_target;
  if not found or not v_member then
    raise exception 'You are not part of that conversation.';
  end if;
  if v_status is distinct from 'accepted' then
    if not (v_kind = 'dm' and v_status = 'pending' and v_created_by = v_me
      and not exists (
        select 1 from public.chat_messages m
        where m.conversation_id = p_target and m.sender_id = v_me
      )) then
      raise exception 'That conversation is not open for new messages.';
    end if;
  end if;

  if v_src.attachments is not null and jsonb_array_length(v_src.attachments) > 0 then
    if p_attachments is null or jsonb_typeof(p_attachments) <> 'array'
      or jsonb_array_length(p_attachments) = 0 then
      raise exception 'Copy the files into this conversation before forwarding.';
    end if;
    if jsonb_array_length(p_attachments) > 4 then
      raise exception 'A message can carry at most 4 attachments.';
    end if;
    for v_att_item in select * from jsonb_array_elements(p_attachments) loop
      if not (v_att_item ? 'path' and v_att_item ? 'name') then
        raise exception 'That attachment is incomplete.';
      end if;
      if (v_att_item->>'path') !~ ('^' || p_target::text || '/.+') then
        raise exception 'That attachment does not belong to this conversation.';
      end if;
      if exists (
        select 1
        from public.chat_messages existing_msg,
          jsonb_array_elements(coalesce(existing_msg.attachments, '[]'::jsonb)) as prev_att
        where prev_att->>'path' = (v_att_item->>'path')
      ) then
        raise exception 'That attachment path cannot be reused.';
      end if;
      if coalesce((v_att_item->>'size')::numeric, 0) <= 0
        or coalesce((v_att_item->>'size')::numeric, 0) > 26214400 then
        raise exception 'Attachments can be at most 25 MB.';
      end if;
      v_att := v_att || jsonb_build_object(
        'path', v_att_item->>'path',
        'name', left(v_att_item->>'name', 180),
        'mime', v_att_item->>'mime',
        'size', (v_att_item->>'size')::numeric
      );
    end loop;
  end if;

  if v_src.shared_kind is not null then
    if v_src.shared_kind in ('reel', 'post') then
      if not exists (select 1 from public.posts sp
        where sp.id = v_src.shared_id and sp.is_published = true) then
        raise exception 'That content is not available anymore.';
      end if;
    elsif v_src.shared_kind = 'profile' then
      if not exists (select 1 from public.profiles pp where pp.id = v_src.shared_id) then
        raise exception 'That profile is not available anymore.';
      end if;
    elsif v_src.shared_kind = 'listing' then
      if not exists (select 1 from public.marketplace_listings ml
        where ml.id = v_src.shared_id and ml.status = 'active'
          and ml.moderation_status = 'clean') then
        raise exception 'That listing is not available anymore.';
      end if;
    elsif v_src.shared_kind = 'event' then
      if not exists (select 1 from public.events ev
        where ev.id = v_src.shared_id and coalesce(ev.published, true)) then
        raise exception 'That event is not available anymore.';
      end if;
    end if;
  end if;

  insert into public.chat_messages (conversation_id, sender_id, body, attachments, shared_kind, shared_id)
  values (p_target, v_me, v_src.body, v_att, v_src.shared_kind, v_src.shared_id)
  returning id into v_id;

  return query
  select m.* from public.chat_all(p_target) m where m.id = v_id;
end $$;

-- 5. Update open_view_once_attachment & add close_view_once_attachment ------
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
  v_exp timestamptz := v_now + interval '120 seconds';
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
    raise exception 'View-once media not found.';
  end if;

  if v_msg.sender_id = v_me then
    raise exception 'You sent this view-once media — only recipients can open it.';
  end if;

  select opened_at into v_existing
  from public.chat_view_once_receipts
  where message_id = p_message_id
    and user_id = v_me
    and path = p_path;

  if found then
    raise exception 'This view-once media was already opened.';
  end if;

  insert into public.chat_view_once_receipts (message_id, user_id, path, opened_at, expires_at)
  values (p_message_id, v_me, p_path, v_now, v_exp);

  return jsonb_build_object('ok', true, 'opened_at', v_now, 'expires_at', v_exp);
end;
$$;

revoke all on function public.open_view_once_attachment(uuid, text) from anon;
grant execute on function public.open_view_once_attachment(uuid, text) to authenticated;

create or replace function public.close_view_once_attachment(
  p_message_id uuid,
  p_path text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null then
    return;
  end if;

  update public.chat_view_once_receipts
  set expires_at = least(expires_at, now() - interval '1 second')
  where message_id = p_message_id
    and user_id = v_me
    and path = p_path;
end;
$$;

revoke all on function public.close_view_once_attachment(uuid, text) from anon;
grant execute on function public.close_view_once_attachment(uuid, text) to authenticated;
