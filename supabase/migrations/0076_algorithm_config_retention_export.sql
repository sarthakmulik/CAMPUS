-- ============================================================================
-- Migration 0076: Remote Algorithm Weight Tuning, 180-Day Signal Retention,
--                 and User Account Data Export (GDPR / Play Store Compliance)
-- ============================================================================

-- 1. Remote algorithm weight config ------------------------------------------
create table if not exists public.algorithm_config (
  id                 text primary key default 'default' check (id = 'default'),
  recency_weight     double precision not null default 1.0 check (recency_weight between 0.1 and 5.0),
  engagement_weight  double precision not null default 1.0 check (engagement_weight between 0.1 and 5.0),
  social_weight      double precision not null default 1.0 check (social_weight between 0.1 and 5.0),
  topic_weight       double precision not null default 1.0 check (topic_weight between 0.0 and 5.0),
  format_weight      double precision not null default 1.0 check (format_weight between 0.0 and 5.0),
  campus_weight      double precision not null default 1.0 check (campus_weight between 0.0 and 5.0),
  exploration_weight double precision not null default 1.0 check (exploration_weight between 0.0 and 3.0),
  fatigue_weight     double precision not null default 1.0 check (fatigue_weight between 0.0 and 4.0),
  retention_days     integer not null default 180 check (retention_days between 7 and 365),
  updated_at         timestamptz not null default now(),
  updated_by         uuid references auth.users(id) on delete set null
);

insert into public.algorithm_config (id)
values ('default')
on conflict (id) do nothing;

alter table public.algorithm_config enable row level security;

drop policy if exists "algorithm_config_read_all" on public.algorithm_config;
create policy "algorithm_config_read_all"
  on public.algorithm_config
  for select
  using (true);

revoke insert, update, delete on public.algorithm_config from anon, authenticated;
grant select on public.algorithm_config to anon, authenticated;

-- 2. Public/Client RPC: Get active ranking multipliers -----------------------
create or replace function public.get_algorithm_config()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'recency_weight', recency_weight,
    'engagement_weight', engagement_weight,
    'social_weight', social_weight,
    'topic_weight', topic_weight,
    'format_weight', format_weight,
    'campus_weight', campus_weight,
    'exploration_weight', exploration_weight,
    'fatigue_weight', fatigue_weight,
    'retention_days', retention_days,
    'updated_at', updated_at
  )
  from public.algorithm_config
  where id = 'default'
  limit 1;
$$;

revoke all on function public.get_algorithm_config() from anon;
grant execute on function public.get_algorithm_config() to anon, authenticated;

-- 3. Staff/Admin RPC: Update ranking multipliers -----------------------------
create or replace function public.admin_set_algorithm_config(p_weights jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cur public.algorithm_config%rowtype;
  v_clamp_f constant double precision := 5.0;
begin
  if not public.is_admin() then
    raise exception 'Admin access required';
  end if;

  select * into v_cur from public.algorithm_config where id = 'default';

  update public.algorithm_config
  set
    recency_weight = greatest(0.1, least(v_clamp_f, coalesce(nullif(p_weights->>'recency_weight', '')::double precision, v_cur.recency_weight))),
    engagement_weight = greatest(0.1, least(v_clamp_f, coalesce(nullif(p_weights->>'engagement_weight', '')::double precision, v_cur.engagement_weight))),
    social_weight = greatest(0.1, least(v_clamp_f, coalesce(nullif(p_weights->>'social_weight', '')::double precision, v_cur.social_weight))),
    topic_weight = greatest(0.0, least(v_clamp_f, coalesce(nullif(p_weights->>'topic_weight', '')::double precision, v_cur.topic_weight))),
    format_weight = greatest(0.0, least(v_clamp_f, coalesce(nullif(p_weights->>'format_weight', '')::double precision, v_cur.format_weight))),
    campus_weight = greatest(0.0, least(v_clamp_f, coalesce(nullif(p_weights->>'campus_weight', '')::double precision, v_cur.campus_weight))),
    exploration_weight = greatest(0.0, least(3.0, coalesce(nullif(p_weights->>'exploration_weight', '')::double precision, v_cur.exploration_weight))),
    fatigue_weight = greatest(0.0, least(4.0, coalesce(nullif(p_weights->>'fatigue_weight', '')::double precision, v_cur.fatigue_weight))),
    retention_days = greatest(7, least(365, coalesce(nullif(p_weights->>'retention_days', '')::integer, v_cur.retention_days))),
    updated_at = now(),
    updated_by = auth.uid()
  where id = 'default';

  return public.get_algorithm_config();
end;
$$;

revoke all on function public.admin_set_algorithm_config(jsonb) from anon;
grant execute on function public.admin_set_algorithm_config(jsonb) to authenticated;

-- 4. Training signal retention pruning (180d default) ------------------------
create or replace function public.prune_old_training_signals(p_retention_days integer default null)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_days integer;
  v_deleted integer := 0;
begin
  -- Allow pg_cron/service role (auth.uid() is null) OR admins
  if auth.uid() is not null and not public.is_admin() then
    raise exception 'Admin access required';
  end if;

  select coalesce(p_retention_days, retention_days, 180) into v_days
  from public.algorithm_config
  where id = 'default';

  v_days := greatest(7, least(365, coalesce(v_days, 180)));

  delete from public.model_training_signals
  where created_at < now() - make_interval(days => v_days);
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

revoke all on function public.prune_old_training_signals(integer) from anon;
grant execute on function public.prune_old_training_signals(integer) to authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule(
      'campus-prune-training-signals',
      '30 3 * * *',
      'select public.prune_old_training_signals(null);'
    );
  end if;
exception
  when others then null;
end;
$$;

-- 5. User data portability export RPC ----------------------------------------
create or replace function public.export_my_account_data()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  return jsonb_build_object(
    'exported_at', now(),
    'profile', (
      select to_jsonb(p.*)
      from public.profiles p
      where p.id = v_uid
    ),
    'posts', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', ps.id,
        'body', ps.body,
        'kind', ps.kind,
        'is_anonymous', ps.is_anonymous,
        'created_at', ps.created_at
      ) order by ps.created_at desc)
      from public.posts ps
      where ps.author_id = v_uid
    ), '[]'::jsonb),
    'comments', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', pc.id,
        'post_id', pc.post_id,
        'body', pc.body,
        'created_at', pc.created_at
      ) order by pc.created_at desc)
      from public.post_comments pc
      where pc.author_id = v_uid
    ), '[]'::jsonb),
    'bookmarks', coalesce((
      select jsonb_agg(jsonb_build_object(
        'post_id', pb.post_id,
        'created_at', pb.created_at
      ) order by pb.created_at desc)
      from public.post_bookmarks pb
      where pb.user_id = v_uid
    ), '[]'::jsonb),
    'following_count', (select count(*)::integer from public.follows where follower_id = v_uid),
    'followers_count', (select count(*)::integer from public.follows where following_id = v_uid),
    'reports', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', r.id,
        'reason', r.reason,
        'status', r.status,
        'created_at', r.created_at
      ) order by r.created_at desc)
      from public.reports r
      where r.reporter_id = v_uid
    ), '[]'::jsonb),
    'data_consent', public.get_data_consent()
  );
end;
$$;

revoke all on function public.export_my_account_data() from anon;
grant execute on function public.export_my_account_data() to authenticated;
