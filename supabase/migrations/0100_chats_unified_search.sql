/* =====================================================================
   CAMPUS Chats — Unified Global Search Hardening & Ranking
   Migration 0100_chats_unified_search.sql
   ---------------------------------------------------------------------
   1. Upgrades `public.search_members(p_query, p_limit)`:
      - Strips optional leading '@' so '@test123' matches seamlessly.
      - Escapes LIKE wildcards ('\', '%', '_') so special characters and
        underscores match literally.
      - Filters out blocked user pairs (`public.user_blocks`).
      - Ranks exact username -> exact display name -> username prefix ->
        display name prefix -> partial match.
   2. Upgrades `public.search_all_chats(p_query, p_limit, p_offset)`:
      - Keeps strict conversation membership and `cleared_at` cutoffs.
      - Escapes LIKE wildcards cleanly so spaces & special characters
        work accurately without unintended wildcard matches.
      - Adds safe bounded `p_offset` pagination for "Load more" results.
   ===================================================================== */

drop function if exists public.search_members(text, integer);
create or replace function public.search_members(
  p_query text,
  p_limit integer default 15
)
returns table (
  id uuid,
  username text,
  display_name text,
  avatar_url text,
  college_short_name text,
  is_private boolean,
  is_verified boolean,
  college_id uuid
)
language sql
stable
security definer
set search_path = ''
as $$
  with params as (
    select
      btrim(coalesce(p_query, '')) as raw_q,
      ltrim(btrim(coalesce(p_query, '')), '@') as clean_q,
      replace(replace(replace(ltrim(btrim(coalesce(p_query, '')), '@'), '\', '\\'), '%', '\%'), '_', '\_') as esc_q,
      auth.uid() as me
  )
  select
    pr.id,
    pr.username,
    pr.display_name,
    pr.avatar_url,
    c.short_name as college_short_name,
    pr.is_private,
    pr.is_verified,
    pr.college_id
  from params p
  join public.profiles pr on true
  left join public.colleges c on c.id = pr.college_id
  where p.clean_q <> ''
    and (pr.account_status is null or pr.account_status = 'active')
    and pr.id <> coalesce(p.me, '00000000-0000-0000-0000-000000000000'::uuid)
    and (
      p.me is null
      or not exists (
        select 1
          from public.user_blocks b
         where (b.blocker_id = p.me and b.blocked_id = pr.id)
            or (b.blocker_id = pr.id and b.blocked_id = p.me)
      )
    )
    and (
      coalesce(pr.display_name, '') ilike '%' || p.esc_q || '%' escape '\'
      or coalesce(pr.username, '') ilike '%' || p.esc_q || '%' escape '\'
      or coalesce(pr.first_name, '') ilike '%' || p.esc_q || '%' escape '\'
      or coalesce(pr.last_name, '') ilike '%' || p.esc_q || '%' escape '\'
    )
  order by
    case
      when lower(coalesce(pr.username, '')) = lower(p.clean_q) then 0
      when lower(coalesce(pr.display_name, '')) = lower(p.clean_q) then 1
      when lower(coalesce(pr.username, '')) like lower(p.esc_q) || '%' escape '\' then 2
      when lower(coalesce(pr.display_name, '')) like lower(p.esc_q) || '%' escape '\' then 3
      when lower(coalesce(pr.first_name, '') || ' ' || coalesce(pr.last_name, '')) like lower(p.esc_q) || '%' escape '\' then 4
      else 5
    end asc,
    pr.display_name asc nulls last,
    pr.id asc
  limit least(greatest(coalesce(p_limit, 15), 1), 25);
$$;

revoke all on function public.search_members(text, integer) from public;
grant execute on function public.search_members(text, integer) to anon, authenticated;

drop function if exists public.search_all_chats(text, integer);
drop function if exists public.search_all_chats(text, integer, integer);
create or replace function public.search_all_chats(
  p_query text,
  p_limit integer default 30,
  p_offset integer default 0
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
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_raw text := nullif(btrim(coalesce(p_query, '')), '');
  v_esc text;
  v_q text;
  v_limit int;
  v_offset int;
begin
  if v_me is null then
    raise exception 'Sign in to search chats.';
  end if;
  if v_raw is null then
    raise exception 'Type something to search.';
  end if;
  v_esc := replace(replace(replace(left(v_raw, 60), '\', '\\'), '%', '\%'), '_', '\_');
  v_q := '%' || v_esc || '%';
  v_limit := greatest(least(coalesce(p_limit, 30), 50), 1);
  v_offset := greatest(coalesce(p_offset, 0), 0);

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
    on my.conversation_id = msg.conversation_id and my.user_id = v_me
  left join lateral (
    select prx.* from public.conversation_members pm
    join public.profiles prx on prx.id = pm.user_id
    where pm.conversation_id = con.id and pm.user_id <> v_me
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
      (msg.body is not null and msg.body ilike v_q escape '\')
      or (msg.attachments is not null and msg.attachments::text ilike v_q escape '\')
      or (sp.id is not null and coalesce(sp.body, '') ilike v_q escape '\')
      or (pf.id is not null and coalesce(nullif(pf.display_name, ''), pf.username, '') ilike v_q escape '\')
      or (ml.id is not null and coalesce(ml.title, '') ilike v_q escape '\')
      or (ev.id is not null and coalesce(ev.title, '') ilike v_q escape '\')
      or (msg.shared_kind = 'td_invite' and 'truth or dare invite' ilike v_q escape '\')
    )
  order by msg.created_at desc, msg.id desc
  limit v_limit
  offset v_offset;
end $$;

revoke all on function public.search_all_chats(text, integer, integer) from public, anon;
grant execute on function public.search_all_chats(text, integer, integer) to authenticated;
