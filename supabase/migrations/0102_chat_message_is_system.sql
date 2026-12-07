-- Migration 0102: Include `is_system` in `public.chat_message_shape`,
-- `public.chat_all`, and `public.chat_page` so system notices (theme changes,
-- group renames, member events) always render as centered system pills after reload.

do $$
begin
  if not exists (
    select 1
    from pg_attribute a
    join pg_type ty on ty.oid = a.atttypid
    join pg_namespace n on n.oid = ty.typnamespace
    where ty.typname = 'chat_message_shape'
      and n.nspname = 'public'
      and a.attname = 'is_system'
      and a.attnum > 0
  ) then
    alter type public.chat_message_shape add attribute is_system boolean cascade;
  end if;
end $$;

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
    ) else 0 end,
    coalesce(msg.is_system, false)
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
    ) else 0 end,
    coalesce(msg.is_system, false)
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
