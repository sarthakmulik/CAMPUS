-- 0079_drop_duplicate_rpc_overloads.sql
-- Removes legacy shorter-arity overloads in public schema that cause PostgREST
-- PGRST203 ("Could not choose the best candidate function") when newer
-- versions of those RPCs add defaulted trailing parameters.
--
-- Specifically resolves confirmed live PGRST203 collisions on:
--   - public.list_public_posts(int, int) vs (int, int, uuid)
--   - public.create_club(9 args) vs (11 args)
--   - public.request_college_suggestion(text, text) vs (5 args)
-- Plus guards send_chat_message and create_poll against stray overloads.

do $$
declare
  v_fn text;
  v_keep_oid oid;
  v_drop record;
begin
  foreach v_fn in array array[
    'list_public_posts',
    'create_club',
    'request_college_suggestion',
    'send_chat_message',
    'create_poll',
    'list_public_reels',
    'list_group_posts',
    'list_leaderboard',
    'list_notifications',
    'create_event',
    'update_event',
    'search_institutions'
  ] loop
    select p.oid into v_keep_oid
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname = v_fn
    order by p.pronargs desc, p.oid desc
    limit 1;

    if v_keep_oid is null then
      continue;
    end if;

    for v_drop in
      select p.oid, p.oid::regprocedure::text as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname = v_fn
        and p.oid <> v_keep_oid
    loop
      execute format('drop function if exists %s', v_drop.sig);
    end loop;
  end loop;
end $$;

notify pgrst, 'reload schema';
