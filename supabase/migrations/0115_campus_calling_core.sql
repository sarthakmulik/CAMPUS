-- 0115: CAMPUS Real-Time Voice & Video Calling — Phase 1 Core Schema, RLS & Atomic State Machine
--
-- Reuses existing infrastructure without duplication:
--   - Identity / auth: public.profiles & auth.uid()
--   - Conversations / roles: public.conversations & public.conversation_members
--   - Block enforcement: public.user_blocks (bidirectional checks in SECURITY DEFINER RPCs)
--   - Device tokens: extends public.device_tokens (0054) with device_id & permission metadata
--   - Call history timeline hook: expands chat_messages_shared_kind_check for 'call_log'
--
-- Security model:
--   - Zero direct client INSERT/UPDATE/DELETE policies on campus_calls,
--     campus_call_participants, or campus_call_events.
--   - Every transition runs inside SECURITY DEFINER RPCs with fixed search_path = public,
--     advisory/row locks (FOR UPDATE), monotonic state_version, idempotency keys,
--     and immutable terminal-state protection.

begin;

-- ---------------------------------------------------------------------------
-- 1. Extend public.device_tokens (0054) for call-capable device metadata
-- ---------------------------------------------------------------------------
alter table public.device_tokens
  add column if not exists device_id text,
  add column if not exists notification_permission_status text not null default 'granted',
  add column if not exists app_version_code integer,
  add column if not exists supports_calls boolean not null default true,
  add column if not exists last_active_at timestamptz not null default now();

alter table public.device_tokens
  drop constraint if exists device_tokens_permission_status_check;
alter table public.device_tokens
  add constraint device_tokens_permission_status_check
  check (notification_permission_status in ('granted', 'denied', 'prompt', 'unknown'));

create unique index if not exists device_tokens_device_id_uniq
  on public.device_tokens (device_id)
  where device_id is not null;

create or replace function public.upsert_call_device_status(
  p_device_id text,
  p_platform text,
  p_token text default null,
  p_permission_status text default 'unknown',
  p_app_version_code integer default null,
  p_user_agent text default null,
  p_supports_calls boolean default true
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_clean_device text := nullif(btrim(coalesce(p_device_id, '')), '');
  v_clean_token text := nullif(btrim(coalesce(p_token, '')), '');
  v_perm text := lower(btrim(coalesce(p_permission_status, 'unknown')));
  v_id uuid;
begin
  if v_me is null then
    raise exception 'Sign in to register a calling device.' using errcode = '42501';
  end if;
  if coalesce(p_platform, '') not in ('android', 'ios') then
    raise exception 'Unsupported native calling platform.' using errcode = '22023';
  end if;
  if v_perm not in ('granted', 'denied', 'prompt', 'unknown') then
    v_perm := 'unknown';
  end if;
  if v_clean_device is null and v_clean_token is null then
    raise exception 'A device id or push token is required.' using errcode = '22023';
  end if;

  if v_clean_token is not null then
    delete from public.device_tokens
    where token = v_clean_token
      and user_id <> v_me;

    if v_clean_device is not null then
      delete from public.device_tokens
      where device_id = v_clean_device
        and token <> v_clean_token;
    end if;

    insert into public.device_tokens (
      user_id, token, platform, user_agent, device_id,
      notification_permission_status, app_version_code, supports_calls, last_active_at, updated_at
    )
    values (
      v_me, v_clean_token, p_platform, p_user_agent, v_clean_device,
      v_perm, p_app_version_code, coalesce(p_supports_calls, true), now(), now()
    )
    on conflict (token) do update
      set user_id = excluded.user_id,
          platform = excluded.platform,
          user_agent = coalesce(excluded.user_agent, public.device_tokens.user_agent),
          device_id = coalesce(excluded.device_id, public.device_tokens.device_id),
          notification_permission_status = excluded.notification_permission_status,
          app_version_code = coalesce(excluded.app_version_code, public.device_tokens.app_version_code),
          supports_calls = excluded.supports_calls,
          last_active_at = now(),
          updated_at = now()
    returning id into v_id;
  else
    update public.device_tokens
    set notification_permission_status = v_perm,
        app_version_code = coalesce(p_app_version_code, app_version_code),
        user_agent = coalesce(p_user_agent, user_agent),
        supports_calls = coalesce(p_supports_calls, supports_calls),
        last_active_at = now(),
        updated_at = now()
    where device_id = v_clean_device
      and user_id = v_me
    returning id into v_id;
  end if;

  return v_id;
end;
$$;

revoke all on function public.upsert_call_device_status(text, text, text, text, integer, text, boolean) from public, anon;
grant execute on function public.upsert_call_device_status(text, text, text, text, integer, text, boolean) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. Extend chat_messages shared_kind constraint for future call_log entries
-- ---------------------------------------------------------------------------
alter table public.chat_messages
  drop constraint if exists chat_messages_shared_kind_check;

alter table public.chat_messages
  add constraint chat_messages_shared_kind_check
  check (
    shared_kind is null
    or shared_kind in ('reel', 'post', 'profile', 'listing', 'event', 'td_invite', 'call_log')
  );

-- ---------------------------------------------------------------------------
-- 3. Core Calling Tables
-- ---------------------------------------------------------------------------
create table if not exists public.campus_calls (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  call_type text not null check (call_type in ('direct', 'group')),
  initiator_id uuid not null references public.profiles(id) on delete cascade,
  room_name text not null unique,
  status text not null check (
    status in (
      'initiated',
      'ringing',
      'accepted',
      'connecting_media',
      'connected',
      'reconnecting',
      'ended',
      'declined',
      'cancelled',
      'no_answer',
      'busy',
      'failed',
      'expired',
      'unavailable'
    )
  ),
  state_version integer not null default 1 check (state_version >= 1),
  max_participants integer not null default 6 check (max_participants between 2 and 32),
  policy jsonb not null default '{"allow_member_start":true,"allow_member_join":true,"allow_member_invite":true,"host_can_remove":true}'::jsonb,
  created_at timestamptz not null default now(),
  ringing_started_at timestamptz,
  accepted_at timestamptz,
  connected_at timestamptz,
  ended_at timestamptz,
  expires_at timestamptz not null default (now() + interval '45 seconds'),
  ended_by uuid references public.profiles(id) on delete set null,
  end_reason text,
  metadata jsonb not null default '{}'::jsonb
);

create unique index if not exists campus_calls_one_active_per_conv_uniq
  on public.campus_calls (conversation_id)
  where status in ('initiated', 'ringing', 'accepted', 'connecting_media', 'connected', 'reconnecting');

create index if not exists campus_calls_conv_created_idx
  on public.campus_calls (conversation_id, created_at desc);

create index if not exists campus_calls_active_expires_idx
  on public.campus_calls (expires_at)
  where status in ('initiated', 'ringing', 'accepted', 'connecting_media', 'connected', 'reconnecting');

create table if not exists public.campus_call_participants (
  id uuid primary key default gen_random_uuid(),
  call_id uuid not null references public.campus_calls(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  device_id text,
  participant_identity text not null unique,
  participant_role text not null default 'member'
    check (participant_role in ('caller', 'callee', 'host', 'moderator', 'member')),
  invitation_status text not null default 'invited'
    check (invitation_status in ('invited', 'ringing', 'accepted', 'declined', 'missed', 'cancelled', 'left', 'removed', 'busy')),
  media_connection_status text not null default 'disconnected'
    check (media_connection_status in ('disconnected', 'connecting', 'connected', 'reconnecting', 'failed')),
  joined_at timestamptz,
  left_at timestamptz,
  is_muted boolean not null default false,
  is_camera_enabled boolean not null default true,
  last_seen_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (call_id, user_id)
);

create index if not exists campus_call_participants_user_active_idx
  on public.campus_call_participants (user_id, call_id)
  where invitation_status in ('invited', 'ringing', 'accepted')
    and left_at is null;

create index if not exists campus_call_participants_call_idx
  on public.campus_call_participants (call_id, invitation_status);

create table if not exists public.campus_call_events (
  id uuid primary key default gen_random_uuid(),
  call_id uuid not null references public.campus_calls(id) on delete cascade,
  event_id text not null,
  actor_id uuid references public.profiles(id) on delete set null,
  event_type text not null,
  event_version integer not null check (event_version >= 1),
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (call_id, event_id)
);

create index if not exists campus_call_events_call_idx
  on public.campus_call_events (call_id, event_version asc);

create table if not exists public.campus_call_telemetry (
  id uuid primary key default gen_random_uuid(),
  call_id uuid not null references public.campus_calls(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  device_id text,
  platform text check (platform in ('web', 'android', 'ios')),
  setup_ms integer,
  ring_ms integer,
  connect_ms integer,
  reconnect_attempts integer not null default 0,
  reconnect_ms integer,
  avg_bitrate_kbps integer,
  packet_loss_pct numeric(5, 2),
  rtt_ms integer,
  jitter_ms integer,
  video_profile text check (video_profile in ('audio_only', 'low', 'balanced', 'high')),
  network_type text,
  end_category text,
  error_code text,
  created_at timestamptz not null default now()
);

create index if not exists campus_call_telemetry_call_idx
  on public.campus_call_telemetry (call_id, created_at desc);

-- ---------------------------------------------------------------------------
-- 4. RLS & Access Helpers
-- ---------------------------------------------------------------------------
create or replace function public.campus_call_is_terminal(p_status text)
returns boolean
language sql
immutable
as $$
  select p_status in ('ended', 'declined', 'cancelled', 'no_answer', 'busy', 'failed', 'expired', 'unavailable')
$$;

create or replace function public.campus_users_blocked(p_a uuid, p_b uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.user_blocks b
    where (b.blocker_id = p_a and b.blocked_id = p_b)
       or (b.blocker_id = p_b and b.blocked_id = p_a)
  )
$$;

revoke all on function public.campus_users_blocked(uuid, uuid) from public, anon;
grant execute on function public.campus_users_blocked(uuid, uuid) to authenticated, service_role;

create or replace function public.can_view_campus_call(p_call_id uuid, p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select p_user is not null and (
    exists (
      select 1
      from public.campus_call_participants cp
      where cp.call_id = p_call_id
        and cp.user_id = p_user
    )
    or exists (
      select 1
      from public.campus_calls cc
      join public.conversation_members cm
        on cm.conversation_id = cc.conversation_id
       and cm.user_id = p_user
      where cc.id = p_call_id
        and cc.call_type = 'group'
        and not public.campus_users_blocked(p_user, cc.initiator_id)
    )
  )
$$;

revoke all on function public.can_view_campus_call(uuid, uuid) from public, anon;
grant execute on function public.can_view_campus_call(uuid, uuid) to authenticated, service_role;

create or replace function public.campus_user_in_active_call(p_user uuid, p_exclude_call_id uuid default null)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select cp.call_id
  from public.campus_call_participants cp
  join public.campus_calls cc on cc.id = cp.call_id
  where cp.user_id = p_user
    and (p_exclude_call_id is null or cc.id <> p_exclude_call_id)
    and cc.status in ('initiated', 'ringing', 'accepted', 'connecting_media', 'connected', 'reconnecting')
    and cp.invitation_status in ('invited', 'ringing', 'accepted')
    and cp.left_at is null
  order by cc.created_at desc
  limit 1
$$;

revoke all on function public.campus_user_in_active_call(uuid, uuid) from public, anon;
grant execute on function public.campus_user_in_active_call(uuid, uuid) to authenticated, service_role;

alter table public.campus_calls enable row level security;
alter table public.campus_call_participants enable row level security;
alter table public.campus_call_events enable row level security;
alter table public.campus_call_telemetry enable row level security;

drop policy if exists "call participants read calls" on public.campus_calls;
create policy "call participants read calls" on public.campus_calls
  for select to authenticated
  using (public.can_view_campus_call(id, auth.uid()));

drop policy if exists "call viewers read participants" on public.campus_call_participants;
create policy "call viewers read participants" on public.campus_call_participants
  for select to authenticated
  using (public.can_view_campus_call(call_id, auth.uid()));

drop policy if exists "users read own call telemetry" on public.campus_call_telemetry;
create policy "users read own call telemetry" on public.campus_call_telemetry
  for select to authenticated
  using (user_id = auth.uid());

drop policy if exists "users insert own call telemetry" on public.campus_call_telemetry;
create policy "users insert own call telemetry" on public.campus_call_telemetry
  for insert to authenticated
  with check (
    user_id = auth.uid()
    and exists (
      select 1
      from public.campus_call_participants cp
      where cp.call_id = campus_call_telemetry.call_id
        and cp.user_id = auth.uid()
    )
  );

-- Zero direct client SELECT/writes on campus_call_events (audit/idempotency ledger)
revoke all on public.campus_calls from anon, public;
revoke all on public.campus_call_participants from anon, public;
revoke all on public.campus_call_events from anon, public, authenticated;
revoke all on public.campus_call_telemetry from anon, public;

grant select on public.campus_calls to authenticated;
grant select on public.campus_call_participants to authenticated;
grant select, insert on public.campus_call_telemetry to authenticated;

-- ---------------------------------------------------------------------------
-- 5. Atomic State-Machine RPCs
-- ---------------------------------------------------------------------------

-- Internal helper: expire stale non-terminal calls on demand inside locked flows
create or replace function public.campus_expire_call_if_due(p_call_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_call public.campus_calls;
  v_next_status text;
begin
  select * into v_call
  from public.campus_calls
  where id = p_call_id
  for update;

  if v_call.id is null or public.campus_call_is_terminal(v_call.status) then
    return false;
  end if;

  if v_call.status in ('initiated', 'ringing') and v_call.expires_at <= now() then
    v_next_status := case when v_call.ringing_started_at is not null then 'no_answer' else 'expired' end;
  elsif v_call.status in ('accepted', 'connecting_media') and v_call.expires_at <= now() then
    v_next_status := 'failed';
  else
    return false;
  end if;

  update public.campus_calls
  set status = v_next_status,
      ended_at = now(),
      end_reason = v_next_status,
      state_version = state_version + 1
  where id = v_call.id;

  update public.campus_call_participants
  set invitation_status = case
        when invitation_status in ('invited', 'ringing') then 'missed'
        else invitation_status
      end,
      media_connection_status = 'disconnected',
      left_at = coalesce(left_at, now()),
      updated_at = now()
  where call_id = v_call.id
    and left_at is null;

  insert into public.campus_call_events (call_id, event_id, actor_id, event_type, event_version, payload)
  values (
    v_call.id,
    'sys_expire:' || v_call.id::text || ':' || (v_call.state_version + 1)::text,
    null,
    v_next_status,
    v_call.state_version + 1,
    jsonb_build_object('previous_status', v_call.status)
  )
  on conflict (call_id, event_id) do nothing;

  return true;
end;
$$;

revoke all on function public.campus_expire_call_if_due(uuid) from public, anon, authenticated;

-- Initiate 1:1 or group call atomically with deterministic glare/collision handling
create or replace function public.rpc_initiate_call(
  p_conversation_id uuid,
  p_device_id text default null,
  p_camera_enabled boolean default true,
  p_client_request_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_req_key text := nullif(btrim(coalesce(p_client_request_id, '')), '');
  v_device text := nullif(btrim(coalesce(p_device_id, '')), '');
  v_conv public.conversations;
  v_my_role text;
  v_peer uuid;
  v_peer_status text;
  v_my_status text;
  v_existing public.campus_calls;
  v_conflict_call uuid;
  v_new_call_id uuid := gen_random_uuid();
  v_room_name text;
  v_call_type text;
  v_busy_call_id uuid;
  v_rec jsonb;
begin
  if v_me is null then
    raise exception 'Sign in to place a call.' using errcode = '42501';
  end if;
  if p_conversation_id is null then
    raise exception 'Conversation id is required.' using errcode = '22004';
  end if;

  -- Idempotent retry check on caller request id
  if v_req_key is not null then
    select cc.* into v_existing
    from public.campus_call_events ce
    join public.campus_calls cc on cc.id = ce.call_id
    where ce.event_id = 'init:' || v_req_key
      and ce.actor_id = v_me
    limit 1;
    if v_existing.id is not null then
      return jsonb_build_object(
        'outcome', 'idempotent_replay',
        'call', to_jsonb(v_existing)
      );
    end if;
  end if;

  -- Serialize all initiation/glare checks for this conversation
  perform pg_advisory_xact_lock(hashtext('campus_call_conv_' || p_conversation_id::text));

  select * into v_conv
  from public.conversations
  where id = p_conversation_id;

  if v_conv.id is null or v_conv.kind not in ('dm', 'group') then
    raise exception 'Calling is only supported in direct messages and group chats.' using errcode = '22023';
  end if;
  if v_conv.status <> 'accepted' then
    raise exception 'Accept this conversation before starting a call.' using errcode = '42501';
  end if;

  select cm.role into v_my_role
  from public.conversation_members cm
  where cm.conversation_id = p_conversation_id
    and cm.user_id = v_me;

  if v_my_role is null then
    raise exception 'You are not a member of this conversation.' using errcode = '42501';
  end if;

  select coalesce(account_status, 'active') into v_my_status
  from public.profiles where id = v_me;
  if v_my_status <> 'active' then
    raise exception 'Your account cannot place calls right now.' using errcode = '42501';
  end if;

  v_call_type := case when v_conv.kind = 'dm' then 'direct' else 'group' end;

  if v_call_type = 'direct' then
    select cm.user_id into v_peer
    from public.conversation_members cm
    where cm.conversation_id = p_conversation_id
      and cm.user_id <> v_me
    limit 1;

    if v_peer is null then
      raise exception 'Direct message peer not found.' using errcode = '22023';
    end if;

    -- Lock both participants in canonical UUID order to eliminate cross-DM glare deadlocks
    perform pg_advisory_xact_lock(
      hashtext('campus_call_user_' || least(v_me, v_peer)::text),
      hashtext('campus_call_user_' || greatest(v_me, v_peer)::text)
    );

    if public.campus_users_blocked(v_me, v_peer) then
      raise exception 'This classmate is unavailable for calls.' using errcode = '42501';
    end if;

    select coalesce(account_status, 'active') into v_peer_status
    from public.profiles where id = v_peer;
    if v_peer_status <> 'active' then
      raise exception 'This classmate is unavailable for calls.' using errcode = '42501';
    end if;
  else
    perform pg_advisory_xact_lock(hashtext('campus_call_user_' || v_me::text));
  end if;

  -- Check if an active call already exists for this conversation
  select * into v_existing
  from public.campus_calls cc
  where cc.conversation_id = p_conversation_id
    and cc.status in ('initiated', 'ringing', 'accepted', 'connecting_media', 'connected', 'reconnecting')
  for update;

  if v_existing.id is not null then
    -- Expire immediately if stale past expires_at
    if public.campus_expire_call_if_due(v_existing.id) then
      v_existing := null;
    else
      if v_existing.initiator_id = v_me then
        return jsonb_build_object(
          'outcome', 'already_active_caller',
          'call', to_jsonb(v_existing)
        );
      end if;
      -- Deterministic simultaneous-initiation glare resolution:
      -- return existing call so client seamlessly joins/accepts instead of creating duplicate room
      return jsonb_build_object(
        'outcome', case when v_call_type = 'direct' then 'glare_incoming_exists' else 'existing_group_call' end,
        'call', to_jsonb(v_existing)
      );
    end if;
  end if;

  -- Caller cannot start a second incompatible call while already active elsewhere
  v_conflict_call := public.campus_user_in_active_call(v_me, null);
  if v_conflict_call is not null then
    perform public.campus_expire_call_if_due(v_conflict_call);
    v_conflict_call := public.campus_user_in_active_call(v_me, null);
    if v_conflict_call is not null then
      raise exception 'Finish your current call before starting a new one.' using errcode = '40900';
    end if;
  end if;

  -- For 1:1 DM, check whether callee is busy on another active call
  if v_call_type = 'direct' then
    v_conflict_call := public.campus_user_in_active_call(v_peer, null);
    if v_conflict_call is not null then
      perform public.campus_expire_call_if_due(v_conflict_call);
      v_conflict_call := public.campus_user_in_active_call(v_peer, null);
    end if;
    if v_conflict_call is not null then
      v_busy_call_id := gen_random_uuid();
      v_room_name := 'cmp_busy_' || replace(v_busy_call_id::text, '-', '');
      insert into public.campus_calls (
        id, conversation_id, call_type, initiator_id, room_name,
        status, state_version, max_participants, ended_at, expires_at, end_reason
      ) values (
        v_busy_call_id, p_conversation_id, 'direct', v_me, v_room_name,
        'busy', 1, 2, now(), now(), 'callee_busy'
      ) returning to_jsonb(campus_calls.*) into v_rec;

      insert into public.campus_call_participants (call_id, user_id, device_id, participant_identity, participant_role, invitation_status, left_at)
      values
        (v_busy_call_id, v_me, v_device, 'p_' || replace(gen_random_uuid()::text, '-', ''), 'caller', 'accepted', now()),
        (v_busy_call_id, v_peer, null, 'p_' || replace(gen_random_uuid()::text, '-', ''), 'callee', 'busy', now());

      if v_req_key is not null then
        insert into public.campus_call_events (call_id, event_id, actor_id, event_type, event_version, payload)
        values (v_busy_call_id, 'init:' || v_req_key, v_me, 'busy', 1, jsonb_build_object('conflict_call_id', v_conflict_call))
        on conflict (call_id, event_id) do nothing;
      end if;

      return jsonb_build_object('outcome', 'busy', 'call', v_rec);
    end if;
  end if;

  -- Create authoritative active call
  v_room_name := 'cmp_call_' || replace(v_new_call_id::text, '-', '');
  insert into public.campus_calls (
    id, conversation_id, call_type, initiator_id, room_name,
    status, state_version, max_participants, expires_at, metadata
  )
  values (
    v_new_call_id,
    p_conversation_id,
    v_call_type,
    v_me,
    v_room_name,
    'initiated',
    1,
    case when v_call_type = 'direct' then 2 else 6 end,
    now() + interval '45 seconds',
    jsonb_build_object('initial_camera', coalesce(p_camera_enabled, true))
  )
  returning to_jsonb(campus_calls.*) into v_rec;

  -- Seed caller participant
  insert into public.campus_call_participants (
    call_id, user_id, device_id, participant_identity, participant_role,
    invitation_status, is_camera_enabled, joined_at
  )
  values (
    v_new_call_id,
    v_me,
    v_device,
    'u_' || substr(replace(v_me::text, '-', ''), 1, 16) || '_' || substr(replace(v_new_call_id::text, '-', ''), 1, 8),
    case when v_call_type = 'direct' then 'caller' else 'host' end,
    'accepted',
    coalesce(p_camera_enabled, true),
    now()
  );

  -- Seed callee / eligible group members (excluding blocked accounts)
  if v_call_type = 'direct' then
    insert into public.campus_call_participants (
      call_id, user_id, participant_identity, participant_role, invitation_status
    )
    values (
      v_new_call_id,
      v_peer,
      'u_' || substr(replace(v_peer::text, '-', ''), 1, 16) || '_' || substr(replace(v_new_call_id::text, '-', ''), 1, 8),
      'callee',
      'invited'
    );
  else
    insert into public.campus_call_participants (
      call_id, user_id, participant_identity, participant_role, invitation_status
    )
    select
      v_new_call_id,
      cm.user_id,
      'u_' || substr(replace(cm.user_id::text, '-', ''), 1, 16) || '_' || substr(replace(v_new_call_id::text, '-', ''), 1, 8),
      case when cm.role in ('admin', 'moderator') then 'moderator' else 'member' end,
      'invited'
    from public.conversation_members cm
    join public.profiles p on p.id = cm.user_id
    where cm.conversation_id = p_conversation_id
      and cm.user_id <> v_me
      and coalesce(p.account_status, 'active') = 'active'
      and not public.campus_users_blocked(v_me, cm.user_id)
    on conflict (call_id, user_id) do nothing;
  end if;

  insert into public.campus_call_events (call_id, event_id, actor_id, event_type, event_version, payload)
  values (
    v_new_call_id,
    coalesce('init:' || v_req_key, 'init:' || v_new_call_id::text),
    v_me,
    'initiated',
    1,
    jsonb_build_object('call_type', v_call_type, 'device_id', v_device)
  )
  on conflict (call_id, event_id) do nothing;

  return jsonb_build_object('outcome', 'created', 'call', v_rec);
end;
$$;

revoke all on function public.rpc_initiate_call(uuid, text, boolean, text) from public, anon;
grant execute on function public.rpc_initiate_call(uuid, text, boolean, text) to authenticated, service_role;

-- Mark call ringing when dispatched or receiver device acks
create or replace function public.rpc_mark_ringing(
  p_call_id uuid,
  p_device_id text default null,
  p_client_event_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_call public.campus_calls;
  v_part public.campus_call_participants;
begin
  if v_me is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;

  select * into v_call from public.campus_calls where id = p_call_id for update;
  if v_call.id is null then
    raise exception 'Call not found.' using errcode = '22023';
  end if;

  if public.campus_expire_call_if_due(p_call_id) then
    select * into v_call from public.campus_calls where id = p_call_id;
    return jsonb_build_object('updated', false, 'call', to_jsonb(v_call));
  end if;

  select * into v_part
  from public.campus_call_participants
  where call_id = p_call_id and user_id = v_me
  for update;

  if v_part.id is null then
    raise exception 'Not authorized for this call.' using errcode = '42501';
  end if;

  if public.campus_call_is_terminal(v_call.status) then
    return jsonb_build_object('updated', false, 'call', to_jsonb(v_call));
  end if;

  if v_part.invitation_status = 'invited' then
    update public.campus_call_participants
    set invitation_status = 'ringing',
        device_id = coalesce(device_id, nullif(btrim(coalesce(p_device_id, '')), '')),
        last_seen_at = now(),
        updated_at = now()
    where id = v_part.id;
  end if;

  if v_call.status = 'initiated' then
    update public.campus_calls
    set status = 'ringing',
        ringing_started_at = coalesce(ringing_started_at, now()),
        state_version = state_version + 1
    where id = p_call_id
    returning * into v_call;

    insert into public.campus_call_events (call_id, event_id, actor_id, event_type, event_version, payload)
    values (
      p_call_id,
      coalesce(nullif(btrim(coalesce(p_client_event_id, '')), ''), 'ring:' || v_me::text || ':' || v_call.state_version::text),
      v_me,
      'ringing',
      v_call.state_version,
      jsonb_build_object('device_id', p_device_id)
    )
    on conflict (call_id, event_id) do nothing;
  end if;

  return jsonb_build_object('updated', true, 'call', to_jsonb(v_call));
end;
$$;

revoke all on function public.rpc_mark_ringing(uuid, text, text) from public, anon;
grant execute on function public.rpc_mark_ringing(uuid, text, text) to authenticated, service_role;

-- Atomically accept an active call invitation (guards expiry, blocks, multi-device race & capacity)
create or replace function public.rpc_accept_call(
  p_call_id uuid,
  p_device_id text default null,
  p_camera_enabled boolean default true,
  p_client_event_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_device text := nullif(btrim(coalesce(p_device_id, '')), '');
  v_call public.campus_calls;
  v_part public.campus_call_participants;
  v_other_call uuid;
  v_active_count integer;
begin
  if v_me is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;

  select * into v_call from public.campus_calls where id = p_call_id for update;
  if v_call.id is null then
    raise exception 'Call not found.' using errcode = '22023';
  end if;

  if public.campus_expire_call_if_due(p_call_id) or public.campus_call_is_terminal(v_call.status) then
    select * into v_call from public.campus_calls where id = p_call_id;
    return jsonb_build_object('accepted', false, 'reason', v_call.status, 'call', to_jsonb(v_call));
  end if;

  if public.campus_users_blocked(v_me, v_call.initiator_id) then
    return jsonb_build_object('accepted', false, 'reason', 'unavailable', 'call', to_jsonb(v_call));
  end if;

  select * into v_part
  from public.campus_call_participants
  where call_id = p_call_id and user_id = v_me
  for update;

  if v_part.id is null then
    -- Eligible group member joining late via active call banner
    if v_call.call_type = 'group'
       and coalesce((v_call.policy ->> 'allow_member_join')::boolean, true)
       and exists (
         select 1 from public.conversation_members cm
         where cm.conversation_id = v_call.conversation_id and cm.user_id = v_me
       ) then
      insert into public.campus_call_participants (
        call_id, user_id, device_id, participant_identity, participant_role, invitation_status, is_camera_enabled
      )
      values (
        p_call_id,
        v_me,
        v_device,
        'u_' || substr(replace(v_me::text, '-', ''), 1, 16) || '_' || substr(replace(p_call_id::text, '-', ''), 1, 8),
        'member',
        'invited',
        coalesce(p_camera_enabled, true)
      )
      returning * into v_part;
    else
      raise exception 'Not invited to this call.' using errcode = '42501';
    end if;
  end if;

  if v_part.invitation_status = 'removed' then
    raise exception 'You were removed from this call.' using errcode = '42501';
  end if;

  -- Multi-device lock: if already accepted on another device of the same user, refuse split-brain accept
  if v_part.invitation_status = 'accepted' and v_part.left_at is null then
    if v_part.device_id is not null and v_device is not null and v_part.device_id <> v_device then
      return jsonb_build_object(
        'accepted', false,
        'reason', 'accepted_on_other_device',
        'call', to_jsonb(v_call),
        'participant', to_jsonb(v_part)
      );
    end if;
    return jsonb_build_object(
      'accepted', true,
      'idempotent', true,
      'call', to_jsonb(v_call),
      'participant', to_jsonb(v_part)
    );
  end if;

  v_other_call := public.campus_user_in_active_call(v_me, p_call_id);
  if v_other_call is not null then
    perform public.campus_expire_call_if_due(v_other_call);
    v_other_call := public.campus_user_in_active_call(v_me, p_call_id);
    if v_other_call is not null then
      return jsonb_build_object('accepted', false, 'reason', 'busy_in_other_call', 'call', to_jsonb(v_call));
    end if;
  end if;

  if v_call.call_type = 'group' then
    select count(*) into v_active_count
    from public.campus_call_participants cp
    where cp.call_id = p_call_id
      and cp.user_id <> v_me
      and cp.invitation_status = 'accepted'
      and cp.left_at is null;
    if v_active_count >= v_call.max_participants then
      return jsonb_build_object('accepted', false, 'reason', 'room_full', 'call', to_jsonb(v_call));
    end if;
  end if;

  update public.campus_call_participants
  set invitation_status = 'accepted',
      device_id = coalesce(v_device, device_id),
      is_camera_enabled = coalesce(p_camera_enabled, is_camera_enabled),
      left_at = null,
      last_seen_at = now(),
      updated_at = now()
  where id = v_part.id
  returning * into v_part;

  if v_call.status in ('initiated', 'ringing') then
    update public.campus_calls
    set status = 'accepted',
        accepted_at = coalesce(accepted_at, now()),
        expires_at = greatest(expires_at, now() + interval '45 seconds'),
        state_version = state_version + 1
    where id = p_call_id
    returning * into v_call;
  else
    update public.campus_calls
    set state_version = state_version + 1
    where id = p_call_id
    returning * into v_call;
  end if;

  insert into public.campus_call_events (call_id, event_id, actor_id, event_type, event_version, payload)
  values (
    p_call_id,
    coalesce(nullif(btrim(coalesce(p_client_event_id, '')), ''), 'accept:' || v_me::text || ':' || v_call.state_version::text),
    v_me,
    'accepted',
    v_call.state_version,
    jsonb_build_object('device_id', v_device, 'camera_enabled', coalesce(p_camera_enabled, true))
  )
  on conflict (call_id, event_id) do nothing;

  return jsonb_build_object(
    'accepted', true,
    'call', to_jsonb(v_call),
    'participant', to_jsonb(v_part)
  );
end;
$$;

revoke all on function public.rpc_accept_call(uuid, text, boolean, text) from public, anon;
grant execute on function public.rpc_accept_call(uuid, text, boolean, text) to authenticated, service_role;

-- Decline incoming invitation cleanly
create or replace function public.rpc_decline_call(
  p_call_id uuid,
  p_reason text default 'declined',
  p_client_event_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_call public.campus_calls;
  v_part public.campus_call_participants;
begin
  if v_me is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;

  select * into v_call from public.campus_calls where id = p_call_id for update;
  if v_call.id is null then
    raise exception 'Call not found.' using errcode = '22023';
  end if;

  if public.campus_expire_call_if_due(p_call_id) or public.campus_call_is_terminal(v_call.status) then
    select * into v_call from public.campus_calls where id = p_call_id;
    return jsonb_build_object('declined', false, 'call', to_jsonb(v_call));
  end if;

  select * into v_part
  from public.campus_call_participants
  where call_id = p_call_id and user_id = v_me
  for update;

  if v_part.id is null then
    raise exception 'Not authorized to decline this call.' using errcode = '42501';
  end if;

  if v_part.invitation_status in ('accepted', 'removed', 'left') then
    return jsonb_build_object(
      'declined', false,
      'reason', case when v_part.invitation_status = 'accepted' then 'already_accepted' else v_part.invitation_status end,
      'call', to_jsonb(v_call)
    );
  end if;

  update public.campus_call_participants
  set invitation_status = 'declined',
      media_connection_status = 'disconnected',
      left_at = coalesce(left_at, now()),
      updated_at = now()
  where id = v_part.id;

  if v_call.call_type = 'direct' and v_call.status in ('initiated', 'ringing') then
    update public.campus_calls
    set status = 'declined',
        ended_at = now(),
        ended_by = v_me,
        end_reason = coalesce(nullif(btrim(coalesce(p_reason, '')), ''), 'declined'),
        state_version = state_version + 1
    where id = p_call_id
    returning * into v_call;
  else
    update public.campus_calls
    set state_version = state_version + 1
    where id = p_call_id
    returning * into v_call;
  end if;

  insert into public.campus_call_events (call_id, event_id, actor_id, event_type, event_version, payload)
  values (
    p_call_id,
    coalesce(nullif(btrim(coalesce(p_client_event_id, '')), ''), 'decline:' || v_me::text || ':' || v_call.state_version::text),
    v_me,
    'declined',
    v_call.state_version,
    jsonb_build_object('reason', p_reason)
  )
  on conflict (call_id, event_id) do nothing;

  return jsonb_build_object('declined', true, 'call', to_jsonb(v_call));
end;
$$;

revoke all on function public.rpc_decline_call(uuid, text, text) from public, anon;
grant execute on function public.rpc_decline_call(uuid, text, text) to authenticated, service_role;

-- Caller cancels an unanswered outgoing call
create or replace function public.rpc_cancel_call(
  p_call_id uuid,
  p_client_event_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_call public.campus_calls;
begin
  if v_me is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;

  select * into v_call from public.campus_calls where id = p_call_id for update;
  if v_call.id is null then
    raise exception 'Call not found.' using errcode = '22023';
  end if;
  if v_call.initiator_id <> v_me then
    raise exception 'Only the caller can cancel an outgoing call.' using errcode = '42501';
  end if;

  if public.campus_expire_call_if_due(p_call_id) or public.campus_call_is_terminal(v_call.status) then
    select * into v_call from public.campus_calls where id = p_call_id;
    return jsonb_build_object('cancelled', false, 'call', to_jsonb(v_call));
  end if;

  if v_call.status not in ('initiated', 'ringing') then
    return jsonb_build_object('cancelled', false, 'reason', 'already_accepted', 'call', to_jsonb(v_call));
  end if;

  update public.campus_calls
  set status = 'cancelled',
      ended_at = now(),
      ended_by = v_me,
      end_reason = 'caller_cancelled',
      state_version = state_version + 1
  where id = p_call_id
  returning * into v_call;

  update public.campus_call_participants
  set invitation_status = case when invitation_status in ('invited', 'ringing') then 'cancelled' else invitation_status end,
      media_connection_status = 'disconnected',
      left_at = coalesce(left_at, now()),
      updated_at = now()
  where call_id = p_call_id
    and left_at is null;

  insert into public.campus_call_events (call_id, event_id, actor_id, event_type, event_version, payload)
  values (
    p_call_id,
    coalesce(nullif(btrim(coalesce(p_client_event_id, '')), ''), 'cancel:' || v_call.state_version::text),
    v_me,
    'cancelled',
    v_call.state_version,
    '{}'::jsonb
  )
  on conflict (call_id, event_id) do nothing;

  return jsonb_build_object('cancelled', true, 'call', to_jsonb(v_call));
end;
$$;

revoke all on function public.rpc_cancel_call(uuid, text) from public, anon;
grant execute on function public.rpc_cancel_call(uuid, text) to authenticated, service_role;

-- Join or start active group call atomically without duplicate rooms
create or replace function public.rpc_join_group_call(
  p_conversation_id uuid,
  p_device_id text default null,
  p_camera_enabled boolean default true,
  p_client_event_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_existing public.campus_calls;
  v_acc jsonb;
begin
  if v_me is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtext('campus_call_conv_' || p_conversation_id::text));

  select * into v_existing
  from public.campus_calls cc
  where cc.conversation_id = p_conversation_id
    and cc.call_type = 'group'
    and cc.status in ('initiated', 'ringing', 'accepted', 'connecting_media', 'connected', 'reconnecting')
  for update;

  if v_existing.id is not null and not public.campus_expire_call_if_due(v_existing.id) then
    v_acc := public.rpc_accept_call(v_existing.id, p_device_id, p_camera_enabled, p_client_event_id);
    return jsonb_build_object(
      'outcome', case when coalesce((v_acc ->> 'accepted')::boolean, false) then 'joined_existing' else coalesce(v_acc ->> 'reason', 'denied') end,
      'call', v_acc -> 'call',
      'participant', v_acc -> 'participant'
    );
  end if;

  return public.rpc_initiate_call(p_conversation_id, p_device_id, p_camera_enabled, p_client_event_id);
end;
$$;

revoke all on function public.rpc_join_group_call(uuid, text, boolean, text) from public, anon;
grant execute on function public.rpc_join_group_call(uuid, text, boolean, text) to authenticated, service_role;

-- Participant leaves active call (ends DM call or promotes host / closes empty group call)
create or replace function public.rpc_leave_call(
  p_call_id uuid,
  p_client_event_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_call public.campus_calls;
  v_part public.campus_call_participants;
  v_next_host uuid;
  v_remaining integer;
begin
  if v_me is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;

  select * into v_call from public.campus_calls where id = p_call_id for update;
  if v_call.id is null then
    raise exception 'Call not found.' using errcode = '22023';
  end if;

  select * into v_part
  from public.campus_call_participants
  where call_id = p_call_id and user_id = v_me
  for update;

  if v_part.id is null then
    raise exception 'Not a participant in this call.' using errcode = '42501';
  end if;

  if v_part.left_at is null or v_part.invitation_status <> 'left' then
    update public.campus_call_participants
    set invitation_status = case when invitation_status = 'removed' then 'removed' else 'left' end,
        media_connection_status = 'disconnected',
        left_at = coalesce(left_at, now()),
        updated_at = now()
    where id = v_part.id;
  end if;

  if not public.campus_call_is_terminal(v_call.status) then
    if v_call.call_type = 'direct' then
      update public.campus_calls
      set status = 'ended',
          ended_at = now(),
          ended_by = v_me,
          end_reason = 'participant_left',
          state_version = state_version + 1
      where id = p_call_id
      returning * into v_call;

      update public.campus_call_participants
      set media_connection_status = 'disconnected',
          left_at = coalesce(left_at, now()),
          updated_at = now()
      where call_id = p_call_id and left_at is null;
    else
      select count(*) into v_remaining
      from public.campus_call_participants
      where call_id = p_call_id
        and left_at is null
        and invitation_status in ('accepted', 'invited', 'ringing');

      if v_remaining = 0 then
        update public.campus_calls
        set status = 'ended',
            ended_at = now(),
            ended_by = v_me,
            end_reason = 'all_left',
            state_version = state_version + 1
        where id = p_call_id
        returning * into v_call;
      else
        if v_part.participant_role = 'host' then
          select user_id into v_next_host
          from public.campus_call_participants
          where call_id = p_call_id
            and left_at is null
            and invitation_status = 'accepted'
          order by (participant_role = 'moderator') desc, joined_at asc nulls last, created_at asc
          limit 1;

          if v_next_host is not null then
            update public.campus_call_participants
            set participant_role = 'host', updated_at = now()
            where call_id = p_call_id and user_id = v_next_host;
          end if;
        end if;

        update public.campus_calls
        set state_version = state_version + 1
        where id = p_call_id
        returning * into v_call;
      end if;
    end if;

    insert into public.campus_call_events (call_id, event_id, actor_id, event_type, event_version, payload)
    values (
      p_call_id,
      coalesce(nullif(btrim(coalesce(p_client_event_id, '')), ''), 'leave:' || v_me::text || ':' || v_call.state_version::text),
      v_me,
      'left',
      v_call.state_version,
      jsonb_build_object('new_host_id', v_next_host)
    )
    on conflict (call_id, event_id) do nothing;
  end if;

  return jsonb_build_object('left', true, 'call', to_jsonb(v_call));
end;
$$;

revoke all on function public.rpc_leave_call(uuid, text) from public, anon;
grant execute on function public.rpc_leave_call(uuid, text) to authenticated, service_role;

-- End call explicitly (DM participant or Group host/admin/moderator)
create or replace function public.rpc_end_call(
  p_call_id uuid,
  p_reason text default 'ended',
  p_client_event_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_call public.campus_calls;
  v_part public.campus_call_participants;
  v_conv_role text;
begin
  if v_me is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;

  select * into v_call from public.campus_calls where id = p_call_id for update;
  if v_call.id is null then
    raise exception 'Call not found.' using errcode = '22023';
  end if;

  select * into v_part
  from public.campus_call_participants
  where call_id = p_call_id and user_id = v_me;

  select cm.role into v_conv_role
  from public.conversation_members cm
  where cm.conversation_id = v_call.conversation_id and cm.user_id = v_me;

  if v_part.id is null and coalesce(v_conv_role, '') not in ('admin', 'moderator') then
    raise exception 'Not authorized to end this call.' using errcode = '42501';
  end if;

  if v_call.call_type = 'group'
     and coalesce(v_part.participant_role, '') <> 'host'
     and coalesce(v_conv_role, '') not in ('admin', 'moderator') then
    raise exception 'Only the call host or a group moderator can end this call for everyone.' using errcode = '42501';
  end if;

  if public.campus_call_is_terminal(v_call.status) then
    return jsonb_build_object('ended', false, 'idempotent', true, 'call', to_jsonb(v_call));
  end if;

  update public.campus_calls
  set status = 'ended',
      ended_at = now(),
      ended_by = v_me,
      end_reason = coalesce(nullif(btrim(coalesce(p_reason, '')), ''), 'ended'),
      state_version = state_version + 1
  where id = p_call_id
  returning * into v_call;

  update public.campus_call_participants
  set media_connection_status = 'disconnected',
      left_at = coalesce(left_at, now()),
      updated_at = now()
  where call_id = p_call_id and left_at is null;

  insert into public.campus_call_events (call_id, event_id, actor_id, event_type, event_version, payload)
  values (
    p_call_id,
    coalesce(nullif(btrim(coalesce(p_client_event_id, '')), ''), 'end:' || v_call.state_version::text),
    v_me,
    'ended',
    v_call.state_version,
    jsonb_build_object('reason', p_reason)
  )
  on conflict (call_id, event_id) do nothing;

  return jsonb_build_object('ended', true, 'call', to_jsonb(v_call));
end;
$$;

revoke all on function public.rpc_end_call(uuid, text, text) from public, anon;
grant execute on function public.rpc_end_call(uuid, text, text) to authenticated, service_role;

-- Remove a participant from a group call (host or group admin/moderator only)
create or replace function public.rpc_remove_call_participant(
  p_call_id uuid,
  p_target_user_id uuid,
  p_client_event_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_call public.campus_calls;
  v_actor_part public.campus_call_participants;
  v_target_part public.campus_call_participants;
  v_conv_role text;
begin
  if v_me is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;

  select * into v_call from public.campus_calls where id = p_call_id for update;
  if v_call.id is null or v_call.call_type <> 'group' then
    raise exception 'Participant removal applies only to group calls.' using errcode = '22023';
  end if;
  if public.campus_call_is_terminal(v_call.status) then
    return jsonb_build_object('removed', false, 'reason', v_call.status);
  end if;

  select * into v_actor_part from public.campus_call_participants where call_id = p_call_id and user_id = v_me;
  select cm.role into v_conv_role from public.conversation_members cm where cm.conversation_id = v_call.conversation_id and cm.user_id = v_me;

  if coalesce(v_actor_part.participant_role, '') <> 'host' and coalesce(v_conv_role, '') not in ('admin', 'moderator') then
    raise exception 'Only hosts or group moderators can remove participants.' using errcode = '42501';
  end if;

  select * into v_target_part from public.campus_call_participants where call_id = p_call_id and user_id = p_target_user_id for update;
  if v_target_part.id is null then
    raise exception 'Target user is not in this call.' using errcode = '22023';
  end if;
  if v_target_part.participant_role = 'host' and coalesce(v_conv_role, '') <> 'admin' then
    raise exception 'The host cannot be removed this way.' using errcode = '42501';
  end if;

  update public.campus_call_participants
  set invitation_status = 'removed',
      media_connection_status = 'disconnected',
      left_at = coalesce(left_at, now()),
      updated_at = now()
  where id = v_target_part.id
  returning * into v_target_part;

  update public.campus_calls
  set state_version = state_version + 1
  where id = p_call_id
  returning * into v_call;

  insert into public.campus_call_events (call_id, event_id, actor_id, event_type, event_version, payload)
  values (
    p_call_id,
    coalesce(nullif(btrim(coalesce(p_client_event_id, '')), ''), 'remove:' || p_target_user_id::text || ':' || v_call.state_version::text),
    v_me,
    'participant_removed',
    v_call.state_version,
    jsonb_build_object('target_user_id', p_target_user_id, 'participant_identity', v_target_part.participant_identity)
  )
  on conflict (call_id, event_id) do nothing;

  return jsonb_build_object('removed', true, 'call', to_jsonb(v_call), 'participant', to_jsonb(v_target_part));
end;
$$;

revoke all on function public.rpc_remove_call_participant(uuid, uuid, text) from public, anon;
grant execute on function public.rpc_remove_call_participant(uuid, uuid, text) to authenticated, service_role;

-- Participant updates own mute/camera state & connecting_media heartbeat
create or replace function public.rpc_sync_participant_state(
  p_call_id uuid,
  p_is_muted boolean default null,
  p_is_camera_enabled boolean default null,
  p_media_status text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_call public.campus_calls;
  v_part public.campus_call_participants;
begin
  if v_me is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;

  select * into v_call from public.campus_calls where id = p_call_id for update;
  if v_call.id is null or public.campus_call_is_terminal(v_call.status) then
    return jsonb_build_object('updated', false);
  end if;

  select * into v_part
  from public.campus_call_participants
  where call_id = p_call_id and user_id = v_me and invitation_status = 'accepted' and left_at is null
  for update;

  if v_part.id is null then
    raise exception 'You are not an active participant in this call.' using errcode = '42501';
  end if;

  if p_media_status is not null and p_media_status not in ('connecting', 'connected', 'reconnecting', 'disconnected', 'failed') then
    raise exception 'Invalid media connection status.' using errcode = '22023';
  end if;

  update public.campus_call_participants
  set is_muted = coalesce(p_is_muted, is_muted),
      is_camera_enabled = coalesce(p_is_camera_enabled, is_camera_enabled),
      media_connection_status = coalesce(p_media_status, media_connection_status),
      joined_at = case when p_media_status = 'connected' then coalesce(joined_at, now()) else joined_at end,
      last_seen_at = now(),
      updated_at = now()
  where id = v_part.id
  returning * into v_part;

  if p_media_status = 'connecting' and v_call.status = 'accepted' then
    update public.campus_calls
    set status = 'connecting_media', state_version = state_version + 1
    where id = p_call_id
    returning * into v_call;
  elsif p_media_status = 'reconnecting' and v_call.status = 'connected' then
    update public.campus_calls
    set status = 'reconnecting', state_version = state_version + 1
    where id = p_call_id
    returning * into v_call;
  end if;

  return jsonb_build_object('updated', true, 'call', to_jsonb(v_call), 'participant', to_jsonb(v_part));
end;
$$;

revoke all on function public.rpc_sync_participant_state(uuid, boolean, boolean, text) from public, anon;
grant execute on function public.rpc_sync_participant_state(uuid, boolean, boolean, text) to authenticated, service_role;

-- Service-role only: authoritative LiveKit webhook reconciliation (never trusts client)
create or replace function public.rpc_reconcile_livekit_webhook(
  p_event_id text,
  p_event_type text,
  p_room_name text,
  p_participant_identity text default null,
  p_payload jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_call public.campus_calls;
  v_part public.campus_call_participants;
  v_connected_cnt integer;
begin
  select * into v_call
  from public.campus_calls
  where room_name = p_room_name
  for update;

  if v_call.id is null then
    return jsonb_build_object('applied', false, 'reason', 'unknown_room');
  end if;

  -- Deduplicate repeated webhooks strictly
  insert into public.campus_call_events (call_id, event_id, actor_id, event_type, event_version, payload)
  values (
    v_call.id,
    'lk:' || p_event_id,
    null,
    'lk_' || p_event_type,
    v_call.state_version,
    coalesce(p_payload, '{}'::jsonb)
  )
  on conflict (call_id, event_id) do nothing;

  if not found then
    return jsonb_build_object('applied', false, 'reason', 'duplicate_webhook');
  end if;

  if public.campus_call_is_terminal(v_call.status) then
    return jsonb_build_object('applied', false, 'reason', 'already_terminal');
  end if;

  if p_event_type = 'participant_joined' and p_participant_identity is not null then
    update public.campus_call_participants
    set media_connection_status = 'connected',
        joined_at = coalesce(joined_at, now()),
        left_at = null,
        last_seen_at = now(),
        updated_at = now()
    where call_id = v_call.id and participant_identity = p_participant_identity
    returning * into v_part;

    if v_part.id is not null and v_call.status in ('accepted', 'connecting_media', 'reconnecting') then
      update public.campus_calls
      set status = 'connected',
          connected_at = coalesce(connected_at, now()),
          expires_at = now() + interval '12 hours',
          state_version = state_version + 1
      where id = v_call.id
      returning * into v_call;
    end if;
  elsif p_event_type in ('participant_left', 'participant_connection_aborted') and p_participant_identity is not null then
    update public.campus_call_participants
    set media_connection_status = case when p_event_type = 'participant_connection_aborted' then 'failed' else 'disconnected' end,
        left_at = coalesce(left_at, now()),
        invitation_status = case when invitation_status = 'accepted' then 'left' else invitation_status end,
        updated_at = now()
    where call_id = v_call.id and participant_identity = p_participant_identity;

    select count(*) into v_connected_cnt
    from public.campus_call_participants
    where call_id = v_call.id
      and left_at is null
      and (media_connection_status = 'connected' or invitation_status in ('invited', 'ringing'));

    if v_connected_cnt = 0 and v_call.connected_at is not null then
      update public.campus_calls
      set status = 'ended',
          ended_at = now(),
          end_reason = 'room_empty',
          state_version = state_version + 1
      where id = v_call.id;
    end if;
  elsif p_event_type = 'room_finished' then
    update public.campus_calls
    set status = 'ended',
        ended_at = now(),
        end_reason = 'room_finished',
        state_version = state_version + 1
    where id = v_call.id;

    update public.campus_call_participants
    set media_connection_status = 'disconnected',
        left_at = coalesce(left_at, now()),
        updated_at = now()
    where call_id = v_call.id and left_at is null;
  end if;

  return jsonb_build_object('applied', true, 'call_id', v_call.id, 'state_version', v_call.state_version);
end;
$$;

revoke all on function public.rpc_reconcile_livekit_webhook(text, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.rpc_reconcile_livekit_webhook(text, text, text, text, jsonb) to service_role;

-- Global sweep for expired unanswered calls & orphaned sessions (scheduled + safe)
create or replace function public.rpc_expire_stale_calls()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row record;
  v_count integer := 0;
begin
  for v_row in
    select id
    from public.campus_calls
    where status in ('initiated', 'ringing', 'accepted', 'connecting_media')
      and expires_at <= now()
    order by expires_at asc
    limit 100
  loop
    if public.campus_expire_call_if_due(v_row.id) then
      v_count := v_count + 1;
    end if;
  end loop;
  return v_count;
end;
$$;

revoke all on function public.rpc_expire_stale_calls() from public, anon, authenticated;
grant execute on function public.rpc_expire_stale_calls() to service_role;

-- ---------------------------------------------------------------------------
-- 6. Realtime Publication & Scheduled Expiry Cleanup
-- ---------------------------------------------------------------------------
alter table public.campus_calls replica identity full;
alter table public.campus_call_participants replica identity full;

do $$
begin
  alter publication supabase_realtime add table public.campus_calls;
exception
  when duplicate_object then null;
end $$;

do $$
begin
  alter publication supabase_realtime add table public.campus_call_participants;
exception
  when duplicate_object then null;
end $$;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule(
      'campus-calls-expire-sweep',
      '* * * * *',
      'select public.rpc_expire_stale_calls();'
    );
  end if;
exception
  when others then null;
end $$;

commit;
