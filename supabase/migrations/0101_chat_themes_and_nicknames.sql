-- Migration 0101: Synced conversation themes/wallpapers, Instagram-style
-- system notices, and database-persisted DM nicknames across devices.

/* ------------------------------------------------------------------ */
/* 1. Columns on public.conversations and public.conversation_members */
/* ------------------------------------------------------------------ */

alter table public.conversations
  add column if not exists chat_theme text not null default 'default',
  add column if not exists chat_wallpaper text not null default 'none',
  add column if not exists chat_wallpaper_path text;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'conversations_chat_theme_check'
  ) then
    alter table public.conversations
      add constraint conversations_chat_theme_check
      check (chat_theme in ('default', 'berry', 'sunset', 'ocean', 'sage', 'amber'));
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'conversations_chat_wallpaper_check'
  ) then
    alter table public.conversations
      add constraint conversations_chat_wallpaper_check
      check (chat_wallpaper in ('none', 'cybergrid', 'aurora', 'liquid', 'doodles', 'tokyo', 'eclipse', 'custom'));
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'conversations_chat_wallpaper_path_check'
  ) then
    alter table public.conversations
      add constraint conversations_chat_wallpaper_path_check
      check (chat_wallpaper_path is null or char_length(chat_wallpaper_path) <= 512);
  end if;
end $$;

alter table public.conversation_members
  add column if not exists peer_nickname text;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'conversation_members_peer_nickname_check'
  ) then
    alter table public.conversation_members
      add constraint conversation_members_peer_nickname_check
      check (peer_nickname is null or char_length(btrim(peer_nickname)) <= 36);
  end if;
end $$;

/* Publish public.conversations updates so open threads sync theme & wallpaper live */
alter table public.conversations replica identity full;
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'conversations'
    ) then
      alter publication supabase_realtime add table public.conversations;
    end if;
  end if;
end $$;

/* ------------------------------------------------------------------ */
/* 2. Extend list_conversations() with shared theme + per-user nick   */
/* ------------------------------------------------------------------ */

drop function if exists public.list_conversations();
create or replace function public.list_conversations()
returns table (
  conversation_id uuid,
  kind text,
  title text,
  peer_id uuid,
  peer_username text,
  display_name text,
  avatar_url text,
  member_count int,
  last_preview text,
  last_sender_id uuid,
  last_at timestamptz,
  last_edited_at timestamptz,
  last_seen boolean,
  unread_count bigint,
  status text,
  i_requested boolean,
  pinned boolean,
  muted boolean,
  archived boolean,
  cleared_at timestamptz,
  chat_theme text,
  chat_wallpaper text,
  chat_wallpaper_path text,
  peer_nickname text
)
language sql stable security definer set search_path = public as $$
  select
    c.id,
    c.kind,
    c.title,
    case when c.kind = 'dm' then peer.user_id end,
    case when c.kind = 'dm' then pr.username end,
    case
      when c.kind = 'dm' then coalesce(pr.display_name, pr.username, 'Student')
      else c.title
    end,
    case when c.kind = 'dm' then pr.avatar_url end,
    (select count(*) from public.conversation_members cm where cm.conversation_id = c.id),
    case
      when lm.id is null then null
      when lm.deleted_at is not null then 'Message unsent'
      when lm.is_system then lm.body
      when coalesce(jsonb_array_length(coalesce(lm.attachments, '[]'::jsonb)), 0) > 0 and lm.body is null then
        case
          when coalesce((lm.attachments -> 0 ->> 'mime'), '') like 'image/%' then 'Sent a photo'
          when coalesce((lm.attachments -> 0 ->> 'mime'), '') like 'video/%' then 'Sent a video'
          when coalesce((lm.attachments -> 0 ->> 'mime'), '') like 'audio/%' then 'Sent a voice message'
          else 'Sent a file'
        end
      when lm.shared_kind = 'reel' then 'Sent a reel'
      when lm.shared_kind = 'post' then 'Sent a post'
      when lm.shared_kind = 'profile' then 'Sent a profile'
      when lm.shared_kind = 'listing' then 'Sent a listing'
      when lm.shared_kind = 'event' then 'Sent an event'
      when lm.shared_kind = 'td_invite' then 'Sent a Truth or Dare invite'
      else lm.body
    end,
    lm.sender_id,
    lm.created_at,
    lm.edited_at,
    (lm.id is not null and lm.sender_id = auth.uid()
      and peer_m.last_read_at >= lm.created_at),
    (
      select count(*) from public.chat_messages mm
      where mm.conversation_id = c.id
        and mm.sender_id is distinct from auth.uid()
        and mm.deleted_at is null
        and mm.created_at > m.last_read_at
        and mm.created_at > coalesce(m.cleared_at, '-infinity')
    ),
    c.status,
    c.kind = 'dm' and c.status <> 'accepted' and c.created_by = auth.uid(),
    m.pinned_at is not null,
    m.muted,
    m.archived_at is not null,
    m.cleared_at,
    coalesce(c.chat_theme, 'default'),
    coalesce(c.chat_wallpaper, 'none'),
    c.chat_wallpaper_path,
    case when c.kind = 'dm' then nullif(btrim(m.peer_nickname), '') else null end
  from public.conversations c
  join public.conversation_members m
    on m.conversation_id = c.id and m.user_id = auth.uid()
  left join lateral (
    select pm.user_id from public.conversation_members pm
    where pm.conversation_id = c.id and pm.user_id <> auth.uid()
    limit 1
  ) peer on c.kind = 'dm'
  left join public.conversation_members peer_m
    on c.kind = 'dm' and peer_m.conversation_id = c.id and peer_m.user_id = peer.user_id
  left join public.profiles pr on pr.id = peer.user_id
  left join lateral (
    select msg.*
    from public.chat_messages msg
    where msg.conversation_id = c.id
      and (m.cleared_at is null or msg.created_at > m.cleared_at)
    order by msg.created_at desc
    limit 1
  ) lm on true
  where c.kind in ('dm', 'group')
    and (m.cleared_at is null or lm.id is not null)
    and (
      c.status = 'accepted'
      or (c.kind = 'dm' and c.status = 'pending')
      or (c.kind = 'dm' and c.status = 'declined' and c.created_by = auth.uid())
    )
  order by
    m.pinned_at desc nulls last,
    (c.created_by <> auth.uid() and c.status = 'pending') desc,
    c.last_message_at desc nulls last, c.created_at desc
$$;

revoke all on function public.list_conversations() from public, anon;
grant execute on function public.list_conversations() to authenticated;

/* ------------------------------------------------------------------ */
/* 3. Synced appearance RPC + Instagram-style system chat notice      */
/* ------------------------------------------------------------------ */

create or replace function public.set_conversation_appearance(
  p_conversation uuid,
  p_theme text default null,
  p_wallpaper text default null,
  p_wallpaper_path text default null,
  p_reset boolean default false
)
returns table (
  chat_theme text,
  chat_wallpaper text,
  chat_wallpaper_path text,
  system_message_id uuid
)
language plpgsql security definer set search_path = public as $$
declare
  v_me uuid := auth.uid();
  v_kind text;
  v_status text;
  v_old_theme text;
  v_old_wallpaper text;
  v_old_path text;
  v_next_theme text;
  v_next_wallpaper text;
  v_next_path text;
  v_theme_changed boolean;
  v_wall_changed boolean;
  v_actor text;
  v_theme_label text;
  v_wall_label text;
  v_sys_body text;
  v_sys_id uuid;
begin
  if v_me is null then
    raise exception 'Sign in first.';
  end if;
  if not public.is_conversation_member(p_conversation) then
    raise exception 'You are not part of this conversation.';
  end if;

  select con.kind, con.status, coalesce(con.chat_theme, 'default'), coalesce(con.chat_wallpaper, 'none'), con.chat_wallpaper_path
  into v_kind, v_status, v_old_theme, v_old_wallpaper, v_old_path
  from public.conversations con
  where con.id = p_conversation
  for update;

  if v_kind is null or v_kind not in ('dm', 'group') then
    raise exception 'Conversation not found.';
  end if;
  if v_status <> 'accepted' then
    raise exception 'Accept this conversation before customizing its theme.';
  end if;

  if coalesce(p_reset, false) then
    v_next_theme := 'default';
    v_next_wallpaper := 'none';
    v_next_path := null;
  else
    v_next_theme := coalesce(nullif(btrim(p_theme), ''), v_old_theme);
    v_next_wallpaper := coalesce(nullif(btrim(p_wallpaper), ''), v_old_wallpaper);

    if v_next_theme not in ('default', 'berry', 'sunset', 'ocean', 'sage', 'amber') then
      raise exception 'Unsupported chat theme.';
    end if;
    if v_next_wallpaper not in ('none', 'cybergrid', 'aurora', 'liquid', 'doodles', 'tokyo', 'eclipse', 'custom') then
      raise exception 'Unsupported chat wallpaper.';
    end if;

    if v_next_wallpaper = 'custom' then
      v_next_path := coalesce(nullif(btrim(p_wallpaper_path), ''), v_old_path);
      if v_next_path is null or char_length(v_next_path) > 512 or v_next_path ~ '\s' then
        raise exception 'A custom wallpaper image is required.';
      end if;
      if not (
        (v_next_path like p_conversation::text || '/%' and v_next_path !~ '\.\.')
        or v_next_path ~ '^https://[A-Za-z0-9.-]+/.+'
        or v_next_path ~ '^b2://[A-Za-z0-9._/-]+'
      ) then
        raise exception 'Invalid wallpaper path.';
      end if;
    else
      v_next_path := null;
    end if;
  end if;

  v_theme_changed := v_next_theme is distinct from v_old_theme;
  v_wall_changed := (v_next_wallpaper is distinct from v_old_wallpaper)
    or (v_next_path is distinct from v_old_path);

  if not v_theme_changed and not v_wall_changed then
    return query select v_old_theme, v_old_wallpaper, v_old_path, null::uuid;
    return;
  end if;

  update public.conversations
  set
    chat_theme = v_next_theme,
    chat_wallpaper = v_next_wallpaper,
    chat_wallpaper_path = v_next_path
  where id = p_conversation;

  select coalesce(nullif(btrim(pr.display_name), ''), nullif(btrim(pr.username), ''), 'Someone')
  into v_actor
  from public.profiles pr
  where pr.id = v_me;
  v_actor := coalesce(v_actor, 'Someone');

  v_theme_label := case v_next_theme
    when 'berry' then 'Berry'
    when 'sunset' then 'Sunset'
    when 'ocean' then 'Ocean'
    when 'sage' then 'Sage'
    when 'amber' then 'Noir'
    else 'Default'
  end;

  v_wall_label := case v_next_wallpaper
    when 'cybergrid' then 'Neon Cyber'
    when 'aurora' then 'Cosmic Aurora'
    when 'liquid' then 'Chrome Wave'
    when 'doodles' then 'Midnight Pop'
    when 'tokyo' then 'Tokyo Rain'
    when 'eclipse' then 'Solar Eclipse'
    when 'custom' then 'a custom photo'
    else 'Gradient tint'
  end;

  if coalesce(p_reset, false) then
    v_sys_body := v_actor || ' reset the chat theme to Default';
  elsif v_theme_changed and v_wall_changed then
    if v_next_wallpaper = 'none' then
      v_sys_body := v_actor || ' changed the chat theme to ' || v_theme_label;
    else
      v_sys_body := v_actor || ' changed the chat theme to ' || v_theme_label || ' with ' || v_wall_label;
    end if;
  elsif v_theme_changed then
    v_sys_body := v_actor || ' changed the chat theme to ' || v_theme_label;
  else
    if v_next_wallpaper = 'none' then
      v_sys_body := v_actor || ' removed the chat wallpaper';
    elsif v_next_wallpaper = 'custom' then
      v_sys_body := v_actor || ' set a custom chat wallpaper';
    else
      v_sys_body := v_actor || ' changed the chat wallpaper to ' || v_wall_label;
    end if;
  end if;

  insert into public.chat_messages (conversation_id, sender_id, is_system, body)
  values (p_conversation, v_me, true, v_sys_body)
  returning id into v_sys_id;

  return query select v_next_theme, v_next_wallpaper, v_next_path, v_sys_id;
end $$;

revoke all on function public.set_conversation_appearance(uuid, text, text, text, boolean) from public, anon;
grant execute on function public.set_conversation_appearance(uuid, text, text, text, boolean) to authenticated;

/* ------------------------------------------------------------------ */
/* 4. Per-user DM nickname persisted in DB across all user devices     */
/* ------------------------------------------------------------------ */

create or replace function public.set_conversation_nickname(
  p_conversation uuid,
  p_nickname text
)
returns text
language plpgsql security definer set search_path = public as $$
declare
  v_me uuid := auth.uid();
  v_kind text;
  v_nick text;
begin
  if v_me is null then
    raise exception 'Sign in first.';
  end if;
  if not public.is_conversation_member(p_conversation) then
    raise exception 'You are not part of this conversation.';
  end if;

  select con.kind into v_kind
  from public.conversations con
  where con.id = p_conversation;

  if v_kind <> 'dm' then
    raise exception 'Nicknames are only available in direct messages.';
  end if;

  v_nick := nullif(btrim(coalesce(p_nickname, '')), '');
  if v_nick is not null and char_length(v_nick) > 36 then
    raise exception 'Nicknames can be at most 36 characters.';
  end if;

  update public.conversation_members
  set peer_nickname = v_nick
  where conversation_id = p_conversation
    and user_id = v_me;

  return v_nick;
end $$;

revoke all on function public.set_conversation_nickname(uuid, text) from public, anon;
grant execute on function public.set_conversation_nickname(uuid, text) to authenticated;
