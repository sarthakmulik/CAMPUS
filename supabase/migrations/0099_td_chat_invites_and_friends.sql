/* =====================================================================
   CAMPUS Truth or Dare — Phase 3E Direct Chat Invites & Friend Picker
   Migration 0099_td_chat_invites_and_friends.sql
   ---------------------------------------------------------------------
   1. Expands `chat_messages_shared_kind_check` to allow `'td_invite'`.
   2. Adds `public.td_list_invitable_friends(p_room_id)` returning mutual
      follows and accepted DM contacts eligible to join the room.
   3. Upgrades `public.td_invite_friends(p_room_id, p_invitee_ids)` to:
      - Support both mutual friends and accepted DM contacts cleanly.
      - Deliver each invite directly as a live-resolved `'td_invite'` card
        inside the 1:1 DM conversation (`public.chat_messages`), opening an
        accepted DM for mutual friends if one does not exist yet.
   4. Updates `public.td_get_invite_detail(p_invite_id)` so the sender can
      also inspect their own sent invite card cleanly (`isSender`).
   5. Adds `td_rooms_sync_invites_on_status_change` trigger so starting,
      ending, closing, or expiring a room immediately updates pending /
      accepted invites to `'expired'` and triggers Realtime updates.
   6. Updates `chat_all`, `chat_page`, `list_conversations`, `search_all_chats`,
      `send_chat_message`, and `forward_chat_message` to resolve `'td_invite'`
      live (marked expired automatically when room closes, ends, or starts).
   ===================================================================== */

-- 1. Expand chat_messages shared_kind check constraint cleanly
alter table public.chat_messages
  drop constraint if exists chat_messages_shared_kind_check;

alter table public.chat_messages
  add constraint chat_messages_shared_kind_check
  check (
    shared_kind is null
    or shared_kind in ('reel', 'post', 'profile', 'listing', 'event', 'td_invite')
  );

-- 2. Trigger: automatically expire invites when room starts, completes, or closes
create or replace function public.td_sync_invites_on_room_status()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status in ('completed', 'cancelled') and old.status is distinct from new.status then
    update public.td_room_invites
       set status = 'expired'
     where room_id = new.id
       and status in ('pending', 'accepted');
  elsif new.status = 'playing' and old.status in ('lobby', 'setup') then
    update public.td_room_invites
       set status = 'expired'
     where room_id = new.id
       and status = 'pending';
  end if;
  return new;
end;
$$;

drop trigger if exists td_rooms_sync_invites_trig on public.td_rooms;
create trigger td_rooms_sync_invites_trig
  after update of status on public.td_rooms
  for each row execute function public.td_sync_invites_on_room_status();

-- 3. Eligible Friends Picker (Mutual friends + accepted 1:1 DM partners)
create or replace function public.td_list_invitable_friends(p_room_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_rows jsonb;
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in first.');
  end if;
  if not public.td_is_room_member(p_room_id, v_user) then
    return jsonb_build_object('error', 'Only room members can invite friends.');
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'userId', q.id,
        'displayName', coalesce(nullif(btrim(q.display_name), ''), q.username, 'Student'),
        'username', q.username,
        'avatarUrl', q.avatar_url,
        'alreadyInvited', q.already_invited,
        'isMutual', q.is_mutual
      )
      order by q.already_invited asc, coalesce(nullif(btrim(q.display_name), ''), q.username, 'Student') asc
    ),
    '[]'::jsonb
  )
  into v_rows
  from (
    select distinct on (pr.id)
      pr.id,
      pr.display_name,
      pr.username,
      pr.avatar_url,
      exists (
        select 1
          from public.follows f1
          join public.follows f2
            on f2.follower_id = f1.followed_id and f2.followed_id = f1.follower_id
         where f1.follower_id = v_user and f1.followed_id = pr.id
      ) as is_mutual,
      exists (
        select 1
          from public.td_room_invites i
         where i.room_id = p_room_id
           and i.invitee_id = pr.id
           and i.status = 'pending'
           and i.expires_at > now()
      ) as already_invited
    from public.profiles pr
    where pr.id <> v_user
      and coalesce(pr.account_status, 'active') = 'active'
      and not public.td_is_room_member(p_room_id, pr.id)
      and not exists (
        select 1 from public.user_blocks b
         where (b.blocker_id = v_user and b.blocked_id = pr.id)
            or (b.blocker_id = pr.id and b.blocked_id = v_user)
      )
      and (
        -- Mutual follow on CAMPUS
        (
          exists (select 1 from public.follows f1 where f1.follower_id = v_user and f1.followed_id = pr.id)
          and exists (select 1 from public.follows f2 where f2.follower_id = pr.id and f2.followed_id = v_user)
        )
        -- Or existing accepted 1:1 DM partner
        or exists (
          select 1
            from public.conversation_members cm1
            join public.conversation_members cm2
              on cm2.conversation_id = cm1.conversation_id and cm2.user_id = pr.id
            join public.conversations c
              on c.id = cm1.conversation_id and c.kind = 'dm' and c.status = 'accepted'
           where cm1.user_id = v_user
        )
      )
  ) q;

  return jsonb_build_object('ok', true, 'friends', coalesce(v_rows, '[]'::jsonb));
end;
$$;

revoke all on function public.td_list_invitable_friends(uuid) from public, anon;
grant execute on function public.td_list_invitable_friends(uuid) to authenticated;

-- 4. Update td_invite_friends to deliver direct DM chat card + notification
create or replace function public.td_invite_friends(p_room_id uuid, p_invitee_ids uuid[])
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user        uuid := auth.uid();
  v_room        public.td_rooms%rowtype;
  v_actor_name  text;
  v_invitee     uuid;
  v_inv_id      uuid;
  v_is_mutual   boolean;
  v_has_dm      boolean;
  v_conv_id     uuid;
  v_conv_status text;
  v_sent        integer := 0;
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

    -- Must be active profile & free of mutual blocks
    if not exists (
      select 1 from public.profiles pr
       where pr.id = v_invitee and coalesce(pr.account_status, 'active') = 'active'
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

    v_is_mutual := exists (
      select 1
        from public.follows f1
        join public.follows f2
          on f2.follower_id = f1.followed_id and f2.followed_id = f1.follower_id
       where f1.follower_id = v_user and f1.followed_id = v_invitee
    );

    select c.id, c.status
      into v_conv_id, v_conv_status
      from public.conversation_members m1
      join public.conversation_members m2
        on m2.conversation_id = m1.conversation_id and m2.user_id = v_invitee
      join public.conversations c
        on c.id = m1.conversation_id and c.kind = 'dm'
     where m1.user_id = v_user
     order by (c.status = 'accepted') desc, c.created_at asc
     limit 1;

    v_has_dm := (v_conv_id is not null and v_conv_status = 'accepted');

    if not v_is_mutual and not v_has_dm then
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

    -- Ensure a 1:1 DM conversation exists when mutual follows haven't chatted yet
    if v_conv_id is null then
      insert into public.conversations (kind, created_by, status)
      values ('dm', v_user, 'accepted')
      returning id into v_conv_id;

      insert into public.conversation_members (conversation_id, user_id)
      values (v_conv_id, v_user), (v_conv_id, v_invitee)
      on conflict do nothing;

      v_conv_status := 'accepted';
    elsif v_is_mutual and v_conv_status = 'pending' then
      update public.conversations set status = 'accepted' where id = v_conv_id;
      v_conv_status := 'accepted';
    end if;

    -- Deliver directly into the DM chat as a live-resolved td_invite card
    if v_conv_id is not null and v_conv_status = 'accepted' then
      update public.conversation_members
         set archived_at = null
       where conversation_id = v_conv_id
         and user_id in (v_user, v_invitee)
         and archived_at is not null;

      insert into public.chat_messages (conversation_id, sender_id, body, shared_kind, shared_id)
      values (v_conv_id, v_user, null, 'td_invite', v_inv_id);
    end if;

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

-- 5. Allow inviter + invitee to inspect invite card cleanly without confusing errors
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
  v_sender   boolean := false;
begin
  if v_user is null then
    return jsonb_build_object('error', 'Please sign in to view this invitation.');
  end if;

  select * into v_inv from public.td_room_invites where id = p_invite_id;
  if not found then
    return jsonb_build_object('error', 'Invitation not found.');
  end if;

  v_sender := (v_inv.inviter_id = v_user);
  if not v_sender and v_inv.invitee_id <> v_user then
    return jsonb_build_object('error', 'This invitation belongs to another CAMPUS account.');
  end if;

  select * into v_room from public.td_rooms where id = v_inv.room_id;
  select * into v_inviter from public.profiles where id = v_inv.inviter_id;

  select count(*)::integer into v_cnt
    from public.td_room_players
   where room_id = v_inv.room_id and is_active = true;

  if v_sender then
    v_can_join := false;
    if v_room.id is null or v_room.status = 'cancelled' then
      v_reason := 'You closed this room.';
    elsif v_room.status = 'completed' then
      v_reason := 'This game has ended.';
    elsif v_inv.status = 'expired' or v_inv.expires_at <= now() or v_room.expires_at <= now() then
      v_reason := 'This invitation has expired.';
    elsif v_room.status = 'playing' then
      v_reason := 'This match is already underway.';
    else
      v_reason := 'You sent this invite to your friend.';
    end if;
  elsif v_inv.status = 'revoked' then
    v_can_join := false; v_reason := 'This invitation was cancelled by the host.';
  elsif v_inv.status = 'declined' then
    v_can_join := false; v_reason := 'You declined this invitation.';
  elsif v_room.id is null or v_room.status = 'cancelled' then
    v_can_join := false; v_reason := 'This room was closed.';
  elsif v_room.status = 'completed' then
    v_can_join := false; v_reason := 'This game has ended.';
  elsif v_inv.status = 'expired' or v_inv.expires_at <= now() or v_room.expires_at <= now() then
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
      'unavailableReason', v_reason,
      'isSender', v_sender
    )
  );
end;
$$;

revoke all on function public.td_get_invite_detail(uuid) from public, anon;
grant execute on function public.td_get_invite_detail(uuid) to authenticated;

-- 6. Rebuild chat_all & chat_page to resolve live 'td_invite' status/expiration
drop function if exists public.chat_all(uuid);
create or replace function public.chat_all(p_conversation uuid)
returns setof public.chat_message_shape
language sql stable security definer set search_path = public as $$
  select
    msg.id,
    msg.conversation_id,
    msg.sender_id,
    pr.username,
    coalesce(pr.display_name, 'Student'),
    pr.avatar_url,
    msg.body,
    msg.created_at,
    msg.edited_at,
    msg.deleted_at,
    msg.deleted_by,
    msg.parent_message_id,
    case
      when msg.parent_message_id is null then null
      when par.deleted_at is not null then 'Message unsent'
      else coalesce(par_pr.display_name, par_pr.username, 'Student')
    end,
    case
      when msg.parent_message_id is null or par.deleted_at is not null then null
      else coalesce(nullif(left(par.body, 96), ''), '(attachment)')
    end,
    case when msg.deleted_at is not null then '[]'::jsonb else msg.attachments end,
    case when msg.deleted_at is not null then '{}'::jsonb else msg.reactions end,
    case when msg.deleted_at is not null then null else msg.pinned_at end,
    case when msg.deleted_at is not null then 0 else (
      select count(*) from public.chat_messages r
      where r.parent_message_id = msg.id and r.deleted_at is null
    ) end,
    /* ---- shared-content preview (resolved live for the reader) ------ */
    msg.shared_kind,
    case when msg.deleted_at is not null then null else msg.shared_id end,
    case msg.shared_kind
      when 'reel'      then coalesce(nullif(left(sp.body, 80), ''), 'Reel')
      when 'post'      then coalesce(nullif(left(sp.body, 80), ''), 'Post')
      when 'profile'   then coalesce(pf.display_name, 'Student')
      when 'listing'   then ml.title
      when 'event'     then ev.title
      when 'td_invite' then
        case
          when tdi.id is not null
            and tdr.id is not null
            and tdr.status = 'lobby'
            and tdr.expires_at > now()
            and tdi.expires_at > now()
            and tdi.status = 'pending'
          then 'Truth or Dare Invite'
          when tdr.status = 'playing' then 'Truth or Dare · Match Started'
          else 'Truth or Dare Invite Expired'
        end
      else null
    end,
    /* accent line under the title */
    case msg.shared_kind
      when 'reel'      then coalesce(pf.display_name, pf.username, 'Anonymous')
      when 'post'      then coalesce(pf.display_name, pf.username, 'Anonymous')
      when 'profile'   then '@' || coalesce(pf.username, 'student')
      when 'listing'   then ml.category
      when 'event'     then coalesce(ev.venue, to_char(ev.starts_at, 'DD Mon YYYY'))
      when 'td_invite' then
        case
          when tdi.id is not null
            and tdr.id is not null
            and tdr.status = 'lobby'
            and tdr.expires_at > now()
            and tdi.expires_at > now()
            and tdi.status = 'pending'
          then (
            select count(*)::text from public.td_room_players tdp
             where tdp.room_id = tdr.id and tdp.is_active = true
          ) || '/' || tdr.max_players::text || ' players · ' || initcap(tdr.difficulty)
          when tdr.status = 'completed' then 'Game ended'
          when tdr.status = 'cancelled' then 'This room was closed'
          when tdr.status = 'playing'   then 'This match has already started'
          when tdi.status = 'declined'  then 'Invitation declined'
          when tdi.status = 'revoked'   then 'Cancelled by host'
          else 'This invite has expired'
        end
      else null
    end,
    /* original creator attribution */
    case msg.shared_kind
      when 'reel'      then case when sp.is_anonymous then null else pf.display_name end
      when 'post'      then case when sp.is_anonymous then null else pf.display_name end
      when 'listing'   then coalesce(ml_pr.display_name, ml_pr.username)
      when 'event'     then coalesce(ev_pr.display_name, ev_pr.username)
      when 'td_invite' then coalesce(tdi_pr.display_name, tdi_pr.username)
      else null
    end,
    case msg.shared_kind
      when 'reel'    then sp.media_urls[1]
      when 'post'    then sp.media_urls[1]
      when 'profile' then pf.avatar_url
      when 'listing' then ml.images[1]
      when 'event'   then ev.cover_url
      else null
    end,
    case msg.shared_kind
      when 'listing'   then ml.slug
      when 'event'     then ev.slug
      when 'td_invite' then tdr.id::text
      else null
    end,
    /* is the referenced content still available for THIS reader? */
    case msg.shared_kind
      when 'reel'      then sp.is_published
      when 'post'      then sp.is_published
      when 'profile'   then coalesce(not pf.is_private or pf.id = auth.uid(), false)
      when 'listing'   then ml.status = 'active' and ml.moderation_status = 'clean'
      when 'event'     then coalesce(ev.published, true)
      when 'td_invite' then (
        tdi.id is not null
        and tdr.id is not null
        and tdr.status = 'lobby'
        and tdr.expires_at > now()
        and tdi.expires_at > now()
        and tdi.status = 'pending'
      )
      else false
    end,
    /* ---- read receipts ---- */
    case when msg.sender_id is not null then (
      select max(m2.last_read_at) from public.conversation_members m2
      where m2.conversation_id = msg.conversation_id
        and m2.user_id <> msg.sender_id
    ) end,
    case when msg.sender_id is not null then (
      select count(*) from public.conversation_members m2
      where m2.conversation_id = msg.conversation_id
        and m2.user_id <> msg.sender_id
        and m2.last_read_at >= msg.created_at
    ) else 0 end
  from public.chat_messages msg
  left join public.profiles pr on pr.id = msg.sender_id
  left join public.chat_messages par on par.id = msg.parent_message_id
  left join public.profiles par_pr on par_pr.id = par.sender_id
  left join public.posts sp
    on msg.shared_kind in ('reel', 'post') and sp.id = msg.shared_id
  left join public.profiles pf on pf.id = case
    when msg.shared_kind in ('reel', 'post') then sp.author_id
    when msg.shared_kind = 'profile' then msg.shared_id
  end
  left join public.marketplace_listings ml
    on msg.shared_kind = 'listing' and ml.id = msg.shared_id
  left join public.profiles ml_pr on ml_pr.id = ml.owner_id
  left join public.events ev
    on msg.shared_kind = 'event' and ev.id = msg.shared_id
  left join public.profiles ev_pr on ev_pr.id = ev.created_by
  left join public.td_room_invites tdi
    on msg.shared_kind = 'td_invite' and tdi.id = msg.shared_id
  left join public.td_rooms tdr
    on tdr.id = tdi.room_id
  left join public.profiles tdi_pr
    on tdi_pr.id = tdi.inviter_id
  where msg.conversation_id = p_conversation
    and auth.uid() in (
      select user_id from public.conversation_members
      where conversation_id = p_conversation
    )
  order by msg.created_at desc, msg.id desc
$$;

revoke all on function public.chat_all(uuid) from public, anon;
grant execute on function public.chat_all(uuid) to authenticated;

create or replace function public.chat_page(
  p_conversation uuid,
  p_before timestamptz default null,
  p_limit int default 40
)
returns setof public.chat_message_shape
language sql stable security definer set search_path = public as $$
  select
    msg.id,
    msg.conversation_id,
    msg.sender_id,
    pr.username,
    coalesce(pr.display_name, 'Student'),
    pr.avatar_url,
    msg.body,
    msg.created_at,
    msg.edited_at,
    msg.deleted_at,
    msg.deleted_by,
    msg.parent_message_id,
    case
      when msg.parent_message_id is null then null
      when par.deleted_at is not null then 'Message unsent'
      else coalesce(par_pr.display_name, par_pr.username, 'Student')
    end,
    case
      when msg.parent_message_id is null or par.deleted_at is not null then null
      else coalesce(nullif(left(par.body, 96), ''), '(attachment)')
    end,
    case when msg.deleted_at is not null then '[]'::jsonb else msg.attachments end,
    case when msg.deleted_at is not null then '{}'::jsonb else msg.reactions end,
    case when msg.deleted_at is not null then null else msg.pinned_at end,
    case when msg.deleted_at is not null then 0 else (
      select count(*) from public.chat_messages r
      where r.parent_message_id = msg.id and r.deleted_at is null
    ) end,
    msg.shared_kind,
    case when msg.deleted_at is not null then null else msg.shared_id end,
    case msg.shared_kind
      when 'reel'      then coalesce(nullif(left(sp.body, 80), ''), 'Reel')
      when 'post'      then coalesce(nullif(left(sp.body, 80), ''), 'Post')
      when 'profile'   then coalesce(pf.display_name, 'Student')
      when 'listing'   then ml.title
      when 'event'     then ev.title
      when 'td_invite' then
        case
          when tdi.id is not null
            and tdr.id is not null
            and tdr.status = 'lobby'
            and tdr.expires_at > now()
            and tdi.expires_at > now()
            and tdi.status = 'pending'
          then 'Truth or Dare Invite'
          when tdr.status = 'playing' then 'Truth or Dare · Match Started'
          else 'Truth or Dare Invite Expired'
        end
      else null
    end,
    case msg.shared_kind
      when 'reel'      then coalesce(pf.display_name, pf.username, 'Anonymous')
      when 'post'      then coalesce(pf.display_name, pf.username, 'Anonymous')
      when 'profile'   then '@' || coalesce(pf.username, 'student')
      when 'listing'   then ml.category
      when 'event'     then coalesce(ev.venue, to_char(ev.starts_at, 'DD Mon YYYY'))
      when 'td_invite' then
        case
          when tdi.id is not null
            and tdr.id is not null
            and tdr.status = 'lobby'
            and tdr.expires_at > now()
            and tdi.expires_at > now()
            and tdi.status = 'pending'
          then (
            select count(*)::text from public.td_room_players tdp
             where tdp.room_id = tdr.id and tdp.is_active = true
          ) || '/' || tdr.max_players::text || ' players · ' || initcap(tdr.difficulty)
          when tdr.status = 'completed' then 'Game ended'
          when tdr.status = 'cancelled' then 'This room was closed'
          when tdr.status = 'playing'   then 'This match has already started'
          when tdi.status = 'declined'  then 'Invitation declined'
          when tdi.status = 'revoked'   then 'Cancelled by host'
          else 'This invite has expired'
        end
      else null
    end,
    case msg.shared_kind
      when 'reel'      then case when sp.is_anonymous then null else pf.display_name end
      when 'post'      then case when sp.is_anonymous then null else pf.display_name end
      when 'listing'   then coalesce(ml_pr.display_name, ml_pr.username)
      when 'event'     then coalesce(ev_pr.display_name, ev_pr.username)
      when 'td_invite' then coalesce(tdi_pr.display_name, tdi_pr.username)
      else null
    end,
    case msg.shared_kind
      when 'reel'    then sp.media_urls[1]
      when 'post'    then sp.media_urls[1]
      when 'profile' then pf.avatar_url
      when 'listing' then ml.images[1]
      when 'event'   then ev.cover_url
      else null
    end,
    case msg.shared_kind
      when 'listing'   then ml.slug
      when 'event'     then ev.slug
      when 'td_invite' then tdr.id::text
      else null
    end,
    case msg.shared_kind
      when 'reel'      then sp.is_published
      when 'post'      then sp.is_published
      when 'profile'   then coalesce(not pf.is_private or pf.id = auth.uid(), false)
      when 'listing'   then ml.status = 'active' and ml.moderation_status = 'clean'
      when 'event'     then coalesce(ev.published, true)
      when 'td_invite' then (
        tdi.id is not null
        and tdr.id is not null
        and tdr.status = 'lobby'
        and tdr.expires_at > now()
        and tdi.expires_at > now()
        and tdi.status = 'pending'
      )
      else false
    end,
    case when msg.sender_id is not null then (
      select max(m2.last_read_at) from public.conversation_members m2
      where m2.conversation_id = msg.conversation_id
        and m2.user_id <> msg.sender_id
    ) end,
    case when msg.sender_id is not null then (
      select count(*) from public.conversation_members m2
      where m2.conversation_id = msg.conversation_id
        and m2.user_id <> msg.sender_id
        and m2.last_read_at >= msg.created_at
    ) else 0 end
  from public.chat_messages msg
  left join public.profiles pr on pr.id = msg.sender_id
  left join public.chat_messages par on par.id = msg.parent_message_id
  left join public.profiles par_pr on par_pr.id = par.sender_id
  left join public.posts sp
    on msg.shared_kind in ('reel', 'post') and sp.id = msg.shared_id
  left join public.profiles pf on pf.id = case
    when msg.shared_kind in ('reel', 'post') then sp.author_id
    when msg.shared_kind = 'profile' then msg.shared_id
  end
  left join public.marketplace_listings ml
    on msg.shared_kind = 'listing' and ml.id = msg.shared_id
  left join public.profiles ml_pr on ml_pr.id = ml.owner_id
  left join public.events ev
    on msg.shared_kind = 'event' and ev.id = msg.shared_id
  left join public.profiles ev_pr on ev_pr.id = ev.created_by
  left join public.td_room_invites tdi
    on msg.shared_kind = 'td_invite' and tdi.id = msg.shared_id
  left join public.td_rooms tdr
    on tdr.id = tdi.room_id
  left join public.profiles tdi_pr
    on tdi_pr.id = tdi.inviter_id
  where msg.conversation_id = p_conversation
    and auth.uid() in (
      select user_id from public.conversation_members
      where conversation_id = p_conversation
    )
    and msg.created_at > coalesce(
      (select cm.cleared_at from public.conversation_members cm
       where cm.conversation_id = p_conversation
         and cm.user_id = auth.uid()),
      '-infinity'::timestamptz)
    and msg.id in (
      select c2.id
      from public.chat_messages c2
      where c2.conversation_id = p_conversation
        and (p_before is null or c2.created_at < p_before)
        and c2.created_at > coalesce(
          (select cm.cleared_at from public.conversation_members cm
           where cm.conversation_id = p_conversation
             and cm.user_id = auth.uid()),
          '-infinity'::timestamptz)
      order by c2.created_at desc, c2.id desc
      limit greatest(least(coalesce(p_limit, 40), 100), 1)
    )
  order by msg.created_at desc, msg.id desc
$$;

revoke all on function public.chat_page(uuid, timestamptz, int) from public, anon;
grant execute on function public.chat_page(uuid, timestamptz, int) to authenticated;

-- 7. Update list_conversations preview label for td_invite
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
  cleared_at timestamptz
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
    m.cleared_at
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
      status = 'accepted'
      or (c.kind = 'dm' and status = 'pending')
      or (c.kind = 'dm' and status = 'declined' and c.created_by = auth.uid())
    )
  order by
    m.pinned_at desc nulls last,
    (c.created_by <> auth.uid() and status = 'pending') desc,
    c.last_message_at desc nulls last, c.created_at desc
$$;

revoke all on function public.list_conversations() from public, anon;
grant execute on function public.list_conversations() to authenticated;

-- 8. Update search_all_chats for td_invite
drop function if exists public.search_all_chats(text, int);
create or replace function public.search_all_chats(
  p_query text,
  p_limit int default 30
)
returns table (
  message_id uuid,
  conversation_id uuid,
  kind text,
  conversation_title text,
  sender_id uuid,
  sender_name text,
  body text,
  created_at timestamptz
)
language plpgsql stable security definer set search_path = public as $$
declare
  v_q text := nullif(btrim(coalesce(p_query, '')), '');
  v_limit int;
begin
  if v_q is null then
    raise exception 'Type something to search.';
  end if;
  v_q := '%' || left(v_q, 60) || '%';
  v_limit := greatest(least(coalesce(p_limit, 30), 50), 1);

  return query
  select
    msg.id,
    msg.conversation_id,
    con.kind,
    case when con.kind = 'dm' then coalesce(dp.display_name, dp.username, 'Student') else con.title end,
    msg.sender_id,
    coalesce(sp_pr.display_name, sp_pr.username, 'Student'),
    coalesce(
      msg.body,
      case msg.shared_kind
        when 'reel'      then 'Reel: '    || coalesce(nullif(left(sp.body, 80), ''), 'shared reel')
        when 'post'      then 'Post: '    || coalesce(nullif(left(sp.body, 80), ''), 'shared post')
        when 'profile'   then 'Profile: ' || coalesce(pf.display_name, pf.username, 'Student')
        when 'listing'   then 'Listing: ' || coalesce(ml.title, 'shared listing')
        when 'event'     then 'Event: '   || coalesce(ev.title, 'shared event')
        when 'td_invite' then 'Truth or Dare Invite'
        else case
          when coalesce(jsonb_array_length(coalesce(msg.attachments, '[]'::jsonb)), 0) > 0
          then 'Attachment: ' || coalesce(msg.attachments -> 0 ->> 'name', 'file')
          else null
        end
      end,
      ''
    ),
    msg.created_at
  from public.chat_messages msg
  join public.conversations con on con.id = msg.conversation_id
  join public.conversation_members my
    on my.conversation_id = msg.conversation_id and my.user_id = auth.uid()
  left join lateral (
    select prx.* from public.conversation_members pm
    join public.profiles prx on prx.id = pm.user_id
    where pm.conversation_id = con.id and pm.user_id <> auth.uid()
    limit 1
  ) dp on con.kind = 'dm'
  left join public.profiles sp_pr on sp_pr.id = msg.sender_id
  left join public.posts sp
    on msg.shared_kind in ('reel', 'post') and sp.id = msg.shared_id
  left join public.profiles pf on msg.shared_kind in ('reel', 'post', 'profile') and pf.id = msg.shared_id
  left join public.marketplace_listings ml on msg.shared_kind = 'listing' and ml.id = msg.shared_id
  left join public.events ev on msg.shared_kind = 'event' and ev.id = msg.shared_id
  where msg.deleted_at is null
    and con.kind in ('dm', 'group', 'club')
    and (my.cleared_at is null or msg.created_at > my.cleared_at)
    and (
      (msg.body is not null and msg.body ilike v_q)
      or (msg.attachments is not null and msg.attachments::text ilike v_q)
      or (sp.id is not null and coalesce(sp.body, '') ilike v_q)
      or (pf.id is not null and coalesce(nullif(pf.display_name, ''), pf.username, '') ilike v_q)
      or (ml.id is not null and coalesce(ml.title, '') ilike v_q)
      or (ev.id is not null and coalesce(ev.title, '') ilike v_q)
      or (msg.shared_kind = 'td_invite' and 'truth or dare invite' ilike v_q)
    )
  order by msg.created_at desc, msg.id desc
  limit v_limit;
end $$;

revoke all on function public.search_all_chats(text, int) from public, anon;
grant execute on function public.search_all_chats(text, int) to authenticated;

-- 9. Update send_chat_message & forward_chat_message preserving all 0082 guards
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
      if public.extract_chat_media_conv_id(v_att->>'path') is distinct from p_conversation then
        raise exception 'That attachment does not belong to this conversation.';
      end if;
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
    if p_shared_kind not in ('reel', 'post', 'profile', 'listing', 'event', 'td_invite')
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
    elsif p_shared_kind = 'td_invite' then
      if not exists (
        select 1
          from public.td_room_invites i
          join public.td_rooms r on r.id = i.room_id
         where i.id = p_shared_id
           and i.inviter_id = v_me
           and i.status = 'pending'
           and i.expires_at > now()
           and r.status = 'lobby'
           and r.expires_at > now()
      ) then
        raise exception 'That Truth or Dare invite is no longer active.';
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

revoke all on function public.send_chat_message(uuid, text, uuid, jsonb, text, uuid) from public, anon;
grant execute on function public.send_chat_message(uuid, text, uuid, jsonb, text, uuid) to authenticated;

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

  if v_src.shared_kind = 'td_invite' then
    raise exception 'Personal game invites cannot be forwarded — invite friends directly from the lobby instead.';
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
      if public.extract_chat_media_conv_id(v_att_item->>'path') is distinct from p_target then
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

revoke all on function public.forward_chat_message(uuid, uuid, jsonb) from public, anon;
grant execute on function public.forward_chat_message(uuid, uuid, jsonb) to authenticated;
