-- 0124: Organization Verification Notifications, Query Thread & Stage Transparency
--
-- Additive migration on top of 0118_organization_verification.sql & 0123_qa002_storage_signing_and_ats_rls_fix.sql:
--   1. Adds `public.organization_verification_messages` for two-way applicant <-> staff clarification threads.
--   2. Adds `public.notify_org_verification_event()` & `public.notify_org_verification_staff()` routing through
--      `public.create_notification()` so every stage transition (submitted/processing, under review, changes requested,
--      approved, rejected, suspended, and two-way query messages) creates both an in-app Notification Center item
--      AND an FCM / Web Push queue entry with `#org-verif/<org_id>` or `#staff-verif/<req_id>` deep links.
--   3. Upgrades `list_notifications()` cleanly to populate `slug` & `title` for `entity_type = 'organization'`.
--   4. Preserves all 0118 RPC signatures, validation, anti-self-review checks, GUC locks, and immutable history.

begin;

-- ---------------------------------------------------------------------------
-- 1. Two-way Verification Query & Clarification Messages (RPC-only writes)
-- ---------------------------------------------------------------------------
create table if not exists public.organization_verification_messages (
  id              uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  request_id      uuid not null references public.organization_verification_requests(id) on delete cascade,
  sender_id       uuid not null references public.profiles(id) on delete cascade,
  sender_kind     text not null check (sender_kind in ('org_member', 'staff')),
  message         text not null check (char_length(btrim(message)) between 1 and 2000),
  created_at      timestamptz not null default now()
);

create index if not exists idx_org_verif_msgs_req_created
  on public.organization_verification_messages (request_id, created_at asc);

create index if not exists idx_org_verif_msgs_org_created
  on public.organization_verification_messages (organization_id, created_at desc);

alter table public.organization_verification_messages enable row level security;

revoke all on public.organization_verification_messages from public;
revoke insert, update, delete on public.organization_verification_messages from anon, authenticated;
grant select on public.organization_verification_messages to authenticated;

drop policy if exists "org_verif_messages_select_policy" on public.organization_verification_messages;
create policy "org_verif_messages_select_policy"
  on public.organization_verification_messages
  for select
  to authenticated
  using (
    public.can_review_org_verification()
    or public.is_org_admin(organization_id)
  );

drop trigger if exists tr_block_suspended_writes on public.organization_verification_messages;
create trigger tr_block_suspended_writes
  before insert or update or delete on public.organization_verification_messages
  for each row execute function public.assert_caller_not_suspended();

-- ---------------------------------------------------------------------------
-- 2. Trusted Notification Fanout Helpers (Account Category -> Always Delivered)
-- ---------------------------------------------------------------------------
create or replace function public.notify_org_verification_event(
  p_org_id       uuid,
  p_request_id   uuid,
  p_submitted_by uuid,
  p_actor_id     uuid,
  p_type         text,
  p_title        text,
  p_detail       text,
  p_extra_meta   jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org        record;
  v_recipient  uuid;
  v_meta       jsonb;
  v_push_url   text;
begin
  select id, name, slug, created_by
  into v_org
  from public.organizations
  where id = p_org_id;

  if not found then
    return;
  end if;

  v_push_url := '#org-verif/' || v_org.id::text;
  v_meta := coalesce(p_extra_meta, '{}'::jsonb) || jsonb_build_object(
    'organization_id', v_org.id,
    'org_name', v_org.name,
    'org_slug', v_org.slug,
    'request_id', p_request_id,
    'title', p_title,
    'detail', coalesce(nullif(btrim(coalesce(p_detail, '')), ''), 'Open Org Studio -> Verification for full details.'),
    'push_title', p_title,
    'push_body', left(coalesce(nullif(btrim(coalesce(p_detail, '')), ''), 'Open Org Studio to inspect your verification update.'), 180),
    'push_url', v_push_url,
    'push_tag', 'org_verif:' || v_org.id::text
  );

  for v_recipient in (
    select distinct r_id
    from (
      select p_submitted_by as r_id
      union all
      select v_org.created_by as r_id
      union all
      select m.user_id as r_id
      from public.organization_members m
      where m.org_id = p_org_id
        and m.status = 'active'
        and m.role in ('owner', 'admin')
    ) all_recips
    where r_id is not null
      and (p_actor_id is null or r_id <> p_actor_id)
  ) loop
    -- System/account actor (null) ensures user_blocks/user_mutes never drop official verification decisions
    perform public.create_notification(
      v_recipient,
      null,
      p_type,
      'organization',
      v_org.id,
      v_meta
    );
  end loop;
end;
$$;

revoke all on function public.notify_org_verification_event(uuid, uuid, uuid, uuid, text, text, text, jsonb)
  from public, anon, authenticated;

create or replace function public.notify_org_verification_staff(
  p_org_id     uuid,
  p_request_id uuid,
  p_actor_id   uuid,
  p_type       text,
  p_title      text,
  p_detail     text,
  p_extra_meta jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org       record;
  v_staff_id  uuid;
  v_meta      jsonb;
  v_push_url  text;
begin
  select id, name, slug
  into v_org
  from public.organizations
  where id = p_org_id;

  if not found then
    return;
  end if;

  v_push_url := case
    when p_request_id is not null then '#staff-verif/' || p_request_id::text
    else '#staff-verif'
  end;
  v_meta := coalesce(p_extra_meta, '{}'::jsonb) || jsonb_build_object(
    'organization_id', v_org.id,
    'org_name', v_org.name,
    'org_slug', v_org.slug,
    'request_id', p_request_id,
    'title', p_title,
    'detail', coalesce(nullif(btrim(coalesce(p_detail, '')), ''), 'Open Staff Console -> Organization Verification to review.'),
    'push_title', p_title,
    'push_body', left(coalesce(nullif(btrim(coalesce(p_detail, '')), ''), 'Open Staff Console to inspect this verification item.'), 180),
    'push_url', v_push_url,
    'push_tag', 'staff_verif:' || coalesce(p_request_id::text, v_org.id::text)
  );

  for v_staff_id in (
    select distinct sa.user_id
    from public.staff_accounts sa
    join public.profiles pr on pr.id = sa.user_id
    where sa.is_active = true
      and coalesce(pr.account_status, 'active') <> 'suspended'
      and sa.user_id <> coalesce(p_actor_id, '00000000-0000-0000-0000-000000000000'::uuid)
      and (
        sa.tier = 'super_admin'
        or 'org.verify' = any(sa.scopes)
        or 'colleges.manage' = any(sa.scopes)
        or 'moderation.act' = any(sa.scopes)
      )
      and not exists (
        select 1
        from public.organization_members m
        where m.org_id = p_org_id
          and m.user_id = sa.user_id
          and m.status = 'active'
      )
  ) loop
    perform public.create_notification(
      v_staff_id,
      null,
      p_type,
      'organization',
      p_org_id,
      v_meta
    );
  end loop;
end;
$$;

revoke all on function public.notify_org_verification_staff(uuid, uuid, uuid, text, text, text, jsonb)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Resolve entity_type = 'organization' cleanly in list_notifications()
-- ---------------------------------------------------------------------------
create or replace function public.list_notifications(
  p_filter text default 'all',
  p_limit int default 30,
  p_offset int default 0
)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null then
    return '[]'::jsonb;
  end if;
  return coalesce(
    jsonb_agg(x.r order by x.created_at desc),
    '[]'::jsonb
  )
  from (
    select jsonb_build_object(
        'id',          n.id,
        'type',        n.type,
        'entity_type', n.entity_type,
        'entity_id',   n.entity_id,
        'metadata',    n.metadata,
        'read_at',     n.read_at,
        'created_at',  n.created_at,
        'slug',        case n.entity_type
                         when 'club'         then (select c.slug from public.clubs c                 where c.id = n.entity_id)
                         when 'event'        then (select e.slug from public.events e               where e.id = n.entity_id)
                         when 'listing'      then (select l.slug from public.marketplace_listings l where l.id = n.entity_id)
                         when 'organization' then (select o.slug from public.organizations o        where o.id = n.entity_id)
                         else null
                       end,
        'title',       case n.entity_type
                         when 'club'         then (select c.name  from public.clubs c                 where c.id = n.entity_id)
                         when 'event'        then (select e.title from public.events e                where e.id = n.entity_id)
                         when 'listing'      then (select l.title from public.marketplace_listings l where l.id = n.entity_id)
                         when 'organization' then (select o.name  from public.organizations o        where o.id = n.entity_id)
                         else null
                       end,
        'actor',       case when pr.id is null then null else
          jsonb_build_object(
            'id', pr.id,
            'username', pr.username,
            'name', pr.display_name,
            'avatar', pr.avatar_url
          ) end
      ) as r,
      n.created_at
    from public.notifications n
    left join public.profiles pr on pr.id = n.actor_id
    where n.recipient_id = v_me
      and n.inapp_visible
      and case p_filter
            when 'unread'    then n.read_at is null
            when 'mention'   then n.type in ('post_mention', 'chat_mention')
            when 'message'   then n.type = 'chat_message'
            when 'community' then n.type in (
              'club_join_accepted', 'club_join_rejected', 'club_invitation',
              'club_role_changed', 'club_banned', 'club_removed',
              'club_ownership', 'chat_reply', 'chat_mention')
            when 'follow'    then n.type = 'follow'
            when 'event'     then n.type in (
              'event_updated', 'event_cancelled', 'event_registered', 'event_promoted')
            when 'like'      then n.type in ('post_like', 'post_repost', 'comment_like')
            when 'comment'   then n.type in ('post_comment', 'post_reply')
            else true
          end
    limit least(greatest(coalesce(p_limit, 30), 1), 50)
    offset greatest(coalesce(p_offset, 0), 0)
  ) x;
end $$;

revoke all on function public.list_notifications(text, int, int) from public, anon;
grant execute on function public.list_notifications(text, int, int) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Upgrade 0118 Verification Status / Details Read RPCs with Q&A Messages
-- ---------------------------------------------------------------------------
create or replace function public.get_org_verification_status(p_organization_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_org public.organizations%rowtype;
  v_latest jsonb;
  v_latest_id uuid;
  v_history jsonb;
  v_messages jsonb;
begin
  if v_uid is null then
    raise exception 'Sign in to view verification status.' using errcode = '42501';
  end if;

  select *
  into v_org
  from public.organizations o
  where o.id = p_organization_id;

  if not found then
    raise exception 'Organization not found.' using errcode = 'P0002';
  end if;

  if not (public.is_org_admin(p_organization_id) or public.can_review_org_verification()) then
    raise exception 'Only organization owners, admins, or CAMPUS reviewers can inspect verification records.'
      using errcode = '42501';
  end if;

  select to_jsonb(r_sub), (r_sub.id)
  into v_latest, v_latest_id
  from (
    select
      r.id,
      r.organization_id,
      r.submitted_by,
      sp.display_name as submitted_by_name,
      sp.username as submitted_by_username,
      r.legal_name,
      r.organization_type,
      r.official_website,
      r.official_email,
      r.contact_person_name,
      r.contact_person_role,
      r.contact_email,
      r.contact_phone,
      r.registration_number,
      r.description,
      r.document_references,
      r.status,
      r.reviewed_by,
      rp.display_name as reviewed_by_name,
      rp.username as reviewed_by_username,
      r.reviewed_at,
      r.review_notes,
      r.rejection_reason,
      r.submitted_at,
      r.created_at,
      r.updated_at
    from public.organization_verification_requests r
    left join public.profiles sp on sp.id = r.submitted_by
    left join public.profiles rp on rp.id = r.reviewed_by
    where r.organization_id = p_organization_id
    order by
      case when r.status in ('pending', 'under_review', 'additional_information_required', 'draft') then 0 else 1 end,
      r.created_at desc
    limit 1
  ) r_sub;

  select coalesce(jsonb_agg(to_jsonb(h_sub)), '[]'::jsonb)
  into v_history
  from (
    select
      h.id,
      h.organization_id,
      h.request_id,
      h.actor_id,
      ap.display_name as actor_name,
      ap.username as actor_username,
      h.actor_kind,
      h.action,
      h.previous_request_status,
      h.new_request_status,
      h.previous_org_status,
      h.new_org_status,
      h.notes,
      h.created_at
    from public.organization_verification_history h
    left join public.profiles ap on ap.id = h.actor_id
    where h.organization_id = p_organization_id
    order by h.created_at desc
    limit 40
  ) h_sub;

  if v_latest_id is not null then
    select coalesce(jsonb_agg(to_jsonb(m_sub)), '[]'::jsonb)
    into v_messages
    from (
      select
        m.id,
        m.organization_id,
        m.request_id,
        m.sender_id,
        m.sender_kind,
        sp.display_name as sender_name,
        sp.username as sender_username,
        m.message,
        m.created_at
      from public.organization_verification_messages m
      left join public.profiles sp on sp.id = m.sender_id
      where m.request_id = v_latest_id
      order by m.created_at asc
      limit 100
    ) m_sub;
  else
    v_messages := '[]'::jsonb;
  end if;

  return jsonb_build_object(
    'organization_id', v_org.id,
    'verification_status', v_org.verification_status,
    'verified_at', v_org.verified_at,
    'lifecycle_status', v_org.status,
    'latest_request', v_latest,
    'history', v_history,
    'messages', v_messages
  );
end;
$$;

create or replace function public.get_org_verification_review_details(p_request_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_req record;
  v_history jsonb;
  v_messages jsonb;
begin
  if auth.uid() is null or not public.can_review_org_verification() then
    raise exception 'Organization verification review permissions required.'
      using errcode = '42501';
  end if;

  select
    r.*,
    o.name as org_name,
    o.slug as org_slug,
    o.org_type as workspace_org_type,
    o.status as org_status,
    o.verification_status as org_verification_status,
    o.verified_at as org_verified_at,
    o.verified_by as org_verified_by,
    o.website_url as org_website_url,
    o.contact_email as org_contact_email,
    o.created_by as org_created_by,
    o.created_at as org_created_at,
    c.name as college_name,
    po.name as parent_org_name,
    sp.display_name as submitter_name,
    sp.username as submitter_username,
    rp.display_name as reviewer_name,
    rp.username as reviewer_username
  into v_req
  from public.organization_verification_requests r
  join public.organizations o on o.id = r.organization_id
  left join public.colleges c on c.id = o.college_id
  left join public.organizations po on po.id = o.parent_org_id
  left join public.profiles sp on sp.id = r.submitted_by
  left join public.profiles rp on rp.id = r.reviewed_by
  where r.id = p_request_id;

  if not found then
    raise exception 'Verification request not found.' using errcode = 'P0002';
  end if;

  select coalesce(jsonb_agg(to_jsonb(h_sub)), '[]'::jsonb)
  into v_history
  from (
    select
      h.id,
      h.organization_id,
      h.request_id,
      h.actor_id,
      ap.display_name as actor_name,
      ap.username as actor_username,
      h.actor_kind,
      h.action,
      h.previous_request_status,
      h.new_request_status,
      h.previous_org_status,
      h.new_org_status,
      h.notes,
      h.created_at
    from public.organization_verification_history h
    left join public.profiles ap on ap.id = h.actor_id
    where h.organization_id = v_req.organization_id
    order by h.created_at desc
    limit 60
  ) h_sub;

  select coalesce(jsonb_agg(to_jsonb(m_sub)), '[]'::jsonb)
  into v_messages
  from (
    select
      m.id,
      m.organization_id,
      m.request_id,
      m.sender_id,
      m.sender_kind,
      sp.display_name as sender_name,
      sp.username as sender_username,
      m.message,
      m.created_at
    from public.organization_verification_messages m
    left join public.profiles sp on sp.id = m.sender_id
    where m.request_id = v_req.id
    order by m.created_at asc
    limit 100
  ) m_sub;

  return jsonb_build_object(
    'request', to_jsonb(v_req),
    'history', v_history,
    'messages', v_messages
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. Wire Notifications into Submit & All Staff Verification Decision RPCs
-- ---------------------------------------------------------------------------
create or replace function public.submit_org_verification(
  p_organization_id     uuid,
  p_legal_name          text,
  p_organization_type   text default null,
  p_official_website    text default null,
  p_official_email      text default null,
  p_contact_person_name text default '',
  p_contact_person_role text default '',
  p_contact_email       text default '',
  p_contact_phone       text default null,
  p_registration_number text default null,
  p_description         text default '',
  p_document_references jsonb default '[]'::jsonb
)
returns public.organization_verification_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_org public.organizations%rowtype;
  v_req public.organization_verification_requests%rowtype;
  v_prev_req_status text := null;
  v_prev_org_status text;
  v_legal_name text := btrim(coalesce(p_legal_name, ''));
  v_org_type text;
  v_website text := nullif(btrim(coalesce(p_official_website, '')), '');
  v_official_email text := nullif(lower(btrim(coalesce(p_official_email, ''))), '');
  v_contact_name text := btrim(coalesce(p_contact_person_name, ''));
  v_contact_role text := btrim(coalesce(p_contact_person_role, ''));
  v_contact_email text := lower(btrim(coalesce(p_contact_email, '')));
  v_phone text := nullif(btrim(coalesce(p_contact_phone, '')), '');
  v_reg text := nullif(btrim(coalesce(p_registration_number, '')), '');
  v_desc text := btrim(coalesce(p_description, ''));
  v_docs jsonb;
  v_is_resubmit boolean := false;
begin
  if v_uid is null then
    raise exception 'Sign in to submit an organization verification request.' using errcode = '42501';
  end if;

  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  select *
  into v_org
  from public.organizations o
  where o.id = p_organization_id
  for update;

  if not found then
    raise exception 'Organization not found.' using errcode = 'P0002';
  end if;

  if not public.is_org_admin(p_organization_id) then
    raise exception 'Only organization owners or admins can submit verification requests.'
      using errcode = '42501';
  end if;

  if v_org.status <> 'active' then
    raise exception 'Inactive or archived organizations cannot request verification.'
      using errcode = '22023';
  end if;

  if v_org.verification_status = 'verified' then
    raise exception 'This organization is already verified.' using errcode = '22023';
  end if;

  if v_org.verification_status = 'suspended' then
    raise exception 'Verification for suspended organizations must be handled by CAMPUS staff.'
      using errcode = '42501';
  end if;

  if char_length(v_legal_name) not between 2 and 160 then
    raise exception 'Legal organization name must be 2–160 characters.' using errcode = '22023';
  end if;

  v_org_type := lower(coalesce(nullif(btrim(p_organization_type), ''), v_org.org_type));
  if v_org_type not in (
    'institution', 'club', 'committee', 'placement_cell',
    'company', 'startup', 'organizer', 'recruiter', 'brand'
  ) then
    raise exception 'Unsupported organization type.' using errcode = '22023';
  end if;

  if v_website is not null and v_website !~* '^https?://[^\s]+$' then
    raise exception 'Official website must start with http:// or https://.' using errcode = '22023';
  end if;

  if v_official_email is not null and v_official_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Enter a valid official email address.' using errcode = '22023';
  end if;

  if char_length(v_contact_name) not between 2 and 120 then
    raise exception 'Enter the primary contact person''s full name.' using errcode = '22023';
  end if;

  if char_length(v_contact_role) not between 2 and 80 then
    raise exception 'Enter the contact person''s role or title.' using errcode = '22023';
  end if;

  if v_contact_email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Enter a valid contact email address.' using errcode = '22023';
  end if;

  if v_phone is not null and char_length(v_phone) not between 7 and 24 then
    raise exception 'Contact phone must be 7–24 characters.' using errcode = '22023';
  end if;

  if v_reg is not null and char_length(v_reg) > 100 then
    raise exception 'Registration number must be 100 characters or fewer.' using errcode = '22023';
  end if;

  if char_length(v_desc) not between 10 and 3000 then
    raise exception 'Provide an organization summary (10–3000 characters).' using errcode = '22023';
  end if;

  v_docs := public.validate_org_doc_references(p_organization_id, p_document_references);
  if jsonb_array_length(v_docs) < 1 then
    raise exception 'Upload at least one supporting verification document before submitting.'
      using errcode = '22023';
  end if;

  v_prev_org_status := v_org.verification_status;
  v_is_resubmit := (v_prev_org_status = 'rejected')
    or exists (
      select 1 from public.organization_verification_requests r_old
      where r_old.organization_id = p_organization_id
        and r_old.status in ('rejected', 'additional_information_required')
    );

  select *
  into v_req
  from public.organization_verification_requests r
  where r.organization_id = p_organization_id
    and r.status in ('draft', 'pending', 'under_review', 'additional_information_required')
  for update;

  if found then
    if v_req.status in ('pending', 'under_review') then
      raise exception 'A verification request is already pending review for this organization.'
        using errcode = '23505';
    end if;

    v_prev_req_status := v_req.status;
    update public.organization_verification_requests
    set submitted_by = v_uid,
        legal_name = v_legal_name,
        organization_type = v_org_type,
        official_website = v_website,
        official_email = v_official_email,
        contact_person_name = v_contact_name,
        contact_person_role = v_contact_role,
        contact_email = v_contact_email,
        contact_phone = v_phone,
        registration_number = v_reg,
        description = v_desc,
        document_references = v_docs,
        status = 'pending',
        rejection_reason = null,
        submitted_at = now()
    where id = v_req.id
    returning * into v_req;
  else
    insert into public.organization_verification_requests (
      organization_id, submitted_by, legal_name, organization_type,
      official_website, official_email, contact_person_name, contact_person_role,
      contact_email, contact_phone, registration_number, description,
      document_references, status, submitted_at
    )
    values (
      p_organization_id, v_uid, v_legal_name, v_org_type,
      v_website, v_official_email, v_contact_name, v_contact_role,
      v_contact_email, v_phone, v_reg, v_desc,
      v_docs, 'pending', now()
    )
    returning * into v_req;
  end if;

  perform set_config('app.trusted_org_verification', 'member_submit', true);
  update public.organizations
  set verification_status = 'pending',
      verified_at = null,
      verified_by = null
  where id = p_organization_id;

  insert into public.organization_verification_history (
    organization_id, request_id, actor_id, actor_kind, action,
    previous_request_status, new_request_status, previous_org_status, new_org_status, notes
  )
  values (
    p_organization_id,
    v_req.id,
    v_uid,
    'org_member',
    case when v_is_resubmit then 'resubmitted' else 'submitted' end,
    v_prev_req_status,
    'pending',
    v_prev_org_status,
    'pending',
    null
  );

  perform public.notify_org_verification_event(
    p_organization_id,
    v_req.id,
    v_uid,
    null,
    'org_verification_submitted',
    case
      when v_is_resubmit then 'Updated verification sent for ' || v_org.name
      else 'Verification submitted for ' || v_org.name
    end,
    case
      when v_is_resubmit then 'Your updated details and documents are now queued for review. We will notify you at each step.'
      else 'Your verification request is processing in the CAMPUS review queue. We will notify you as reviewers inspect it.'
    end,
    jsonb_build_object('resubmitted', v_is_resubmit)
  );

  perform public.notify_org_verification_staff(
    p_organization_id,
    v_req.id,
    v_uid,
    'org_verification_staff_queue',
    case
      when v_is_resubmit then 'Resubmitted verification: ' || v_org.name
      else 'New verification request: ' || v_org.name
    end,
    v_org.name || ' (@' || v_org.slug || ') submitted verification details for staff review.',
    jsonb_build_object('resubmitted', v_is_resubmit)
  );

  return v_req;
end;
$$;

create or replace function public.mark_org_verification_under_review(
  p_request_id uuid,
  p_notes      text default null
)
returns public.organization_verification_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_req public.organization_verification_requests%rowtype;
  v_org public.organizations%rowtype;
  v_prev_req_status text;
  v_notes text := nullif(btrim(coalesce(p_notes, '')), '');
begin
  if v_uid is null or not public.can_review_org_verification() then
    raise exception 'Organization verification review permissions required.'
      using errcode = '42501';
  end if;

  select * into v_req
  from public.organization_verification_requests r
  where r.id = p_request_id
  for update;

  if not found then
    raise exception 'Verification request not found.' using errcode = 'P0002';
  end if;

  select * into v_org
  from public.organizations o
  where o.id = v_req.organization_id
  for update;

  if v_req.submitted_by = v_uid
     or v_org.created_by = v_uid
     or public.is_org_member(v_org.id) then
    raise exception 'Staff members cannot review or approve their own organization.'
      using errcode = '42501';
  end if;

  if v_req.status not in ('pending', 'additional_information_required') then
    raise exception 'Only pending requests can be marked under review.' using errcode = '22023';
  end if;

  v_prev_req_status := v_req.status;

  update public.organization_verification_requests
  set status = 'under_review',
      reviewed_by = v_uid,
      reviewed_at = now(),
      review_notes = coalesce(v_notes, review_notes)
  where id = p_request_id
  returning * into v_req;

  insert into public.organization_verification_history (
    organization_id, request_id, actor_id, actor_kind, action,
    previous_request_status, new_request_status, previous_org_status, new_org_status, notes
  )
  values (
    v_org.id, v_req.id, v_uid, 'staff', 'marked_under_review',
    v_prev_req_status, 'under_review', v_org.verification_status, v_org.verification_status, v_notes
  );

  perform public.log_staff_action(
    'org.verify.under_review',
    'organization',
    v_org.id,
    jsonb_build_object('request_id', v_req.id, 'notes', v_notes)
  );

  perform public.notify_org_verification_event(
    v_org.id,
    v_req.id,
    v_req.submitted_by,
    v_uid,
    'org_verification_under_review',
    v_org.name || ' verification is under review',
    coalesce(v_notes, 'A CAMPUS reviewer is actively inspecting your submitted details and supporting documents.'),
    jsonb_build_object('notes', v_notes)
  );

  return v_req;
end;
$$;

create or replace function public.request_org_verification_information(
  p_request_id uuid,
  p_notes      text
)
returns public.organization_verification_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_req public.organization_verification_requests%rowtype;
  v_org public.organizations%rowtype;
  v_prev_req_status text;
  v_notes text := btrim(coalesce(p_notes, ''));
begin
  if v_uid is null or not public.can_review_org_verification() then
    raise exception 'Organization verification review permissions required.'
      using errcode = '42501';
  end if;

  if char_length(v_notes) < 5 then
    raise exception 'Specify what additional information is needed (at least 5 characters).'
      using errcode = '22023';
  end if;

  select * into v_req
  from public.organization_verification_requests r
  where r.id = p_request_id
  for update;

  if not found then
    raise exception 'Verification request not found.' using errcode = 'P0002';
  end if;

  select * into v_org
  from public.organizations o
  where o.id = v_req.organization_id
  for update;

  if v_req.submitted_by = v_uid
     or v_org.created_by = v_uid
     or public.is_org_member(v_org.id) then
    raise exception 'Staff members cannot review their own organization.'
      using errcode = '42501';
  end if;

  if v_req.status not in ('pending', 'under_review', 'additional_information_required') then
    raise exception 'Additional information can only be requested on pending or under-review submissions.'
      using errcode = '22023';
  end if;

  v_prev_req_status := v_req.status;

  update public.organization_verification_requests
  set status = 'additional_information_required',
      reviewed_by = v_uid,
      reviewed_at = now(),
      review_notes = v_notes
  where id = p_request_id
  returning * into v_req;

  insert into public.organization_verification_history (
    organization_id, request_id, actor_id, actor_kind, action,
    previous_request_status, new_request_status, previous_org_status, new_org_status, notes
  )
  values (
    v_org.id, v_req.id, v_uid, 'staff', 'info_requested',
    v_prev_req_status, 'additional_information_required',
    v_org.verification_status, v_org.verification_status, v_notes
  );

  perform public.log_staff_action(
    'org.verify.info_requested',
    'organization',
    v_org.id,
    jsonb_build_object('request_id', v_req.id, 'notes', v_notes)
  );

  perform public.notify_org_verification_event(
    v_org.id,
    v_req.id,
    v_req.submitted_by,
    v_uid,
    'org_verification_info_requested',
    'Changes requested for ' || v_org.name,
    v_notes,
    jsonb_build_object('notes', v_notes)
  );

  return v_req;
end;
$$;

create or replace function public.approve_org_verification(
  p_request_id uuid,
  p_notes      text default null
)
returns public.organization_verification_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_req public.organization_verification_requests%rowtype;
  v_org public.organizations%rowtype;
  v_prev_req_status text;
  v_prev_org_status text;
  v_notes text := nullif(btrim(coalesce(p_notes, '')), '');
begin
  if v_uid is null or not public.can_review_org_verification() then
    raise exception 'Organization verification review permissions required.'
      using errcode = '42501';
  end if;

  select * into v_req
  from public.organization_verification_requests r
  where r.id = p_request_id
  for update;

  if not found then
    raise exception 'Verification request not found.' using errcode = 'P0002';
  end if;

  select * into v_org
  from public.organizations o
  where o.id = v_req.organization_id
  for update;

  if v_req.submitted_by = v_uid
     or v_org.created_by = v_uid
     or public.is_org_member(v_org.id) then
    raise exception 'Self-approval is not permitted: staff cannot approve their own organization.'
      using errcode = '42501';
  end if;

  if v_org.status <> 'active' then
    raise exception 'Cannot verify an inactive or archived organization.'
      using errcode = '22023';
  end if;

  if v_req.status not in ('pending', 'under_review', 'additional_information_required') then
    raise exception 'This request is not awaiting review.' using errcode = '22023';
  end if;

  v_prev_req_status := v_req.status;
  v_prev_org_status := v_org.verification_status;

  update public.organization_verification_requests
  set status = 'approved',
      reviewed_by = v_uid,
      reviewed_at = now(),
      review_notes = v_notes,
      rejection_reason = null
  where id = p_request_id
  returning * into v_req;

  update public.organizations
  set verification_status = 'verified',
      verified_at = now(),
      verified_by = v_uid
  where id = v_org.id;

  insert into public.organization_verification_history (
    organization_id, request_id, actor_id, actor_kind, action,
    previous_request_status, new_request_status, previous_org_status, new_org_status, notes
  )
  values (
    v_org.id, v_req.id, v_uid, 'staff', 'approved',
    v_prev_req_status, 'approved', v_prev_org_status, 'verified', v_notes
  );

  perform public.log_staff_action(
    'org.verify.approved',
    'organization',
    v_org.id,
    jsonb_build_object('request_id', v_req.id, 'notes', v_notes)
  );

  perform public.notify_org_verification_event(
    v_org.id,
    v_req.id,
    v_req.submitted_by,
    v_uid,
    'org_verification_approved',
    v_org.name || ' is now verified!',
    coalesce(v_notes, 'Approved! Your official verification badge and verified publishing capabilities are now active.'),
    jsonb_build_object('notes', v_notes)
  );

  return v_req;
end;
$$;

create or replace function public.reject_org_verification(
  p_request_id uuid,
  p_reason     text,
  p_notes      text default null
)
returns public.organization_verification_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_req public.organization_verification_requests%rowtype;
  v_org public.organizations%rowtype;
  v_prev_req_status text;
  v_prev_org_status text;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_notes text := nullif(btrim(coalesce(p_notes, '')), '');
  v_detail text;
begin
  if v_uid is null or not public.can_review_org_verification() then
    raise exception 'Organization verification review permissions required.'
      using errcode = '42501';
  end if;

  if char_length(v_reason) < 5 then
    raise exception 'A rejection reason of at least 5 characters is required.'
      using errcode = '22023';
  end if;

  select * into v_req
  from public.organization_verification_requests r
  where r.id = p_request_id
  for update;

  if not found then
    raise exception 'Verification request not found.' using errcode = 'P0002';
  end if;

  select * into v_org
  from public.organizations o
  where o.id = v_req.organization_id
  for update;

  if v_req.submitted_by = v_uid
     or v_org.created_by = v_uid
     or public.is_org_member(v_org.id) then
    raise exception 'Staff members cannot review their own organization.'
      using errcode = '42501';
  end if;

  if v_req.status not in ('pending', 'under_review', 'additional_information_required') then
    raise exception 'This request is not awaiting review.' using errcode = '22023';
  end if;

  v_prev_req_status := v_req.status;
  v_prev_org_status := v_org.verification_status;

  update public.organization_verification_requests
  set status = 'rejected',
      reviewed_by = v_uid,
      reviewed_at = now(),
      rejection_reason = v_reason,
      review_notes = coalesce(v_notes, review_notes)
  where id = p_request_id
  returning * into v_req;

  update public.organizations
  set verification_status = 'rejected',
      verified_at = null,
      verified_by = null
  where id = v_org.id;

  insert into public.organization_verification_history (
    organization_id, request_id, actor_id, actor_kind, action,
    previous_request_status, new_request_status, previous_org_status, new_org_status, notes
  )
  values (
    v_org.id, v_req.id, v_uid, 'staff', 'rejected',
    v_prev_req_status, 'rejected', v_prev_org_status, 'rejected', v_reason
  );

  perform public.log_staff_action(
    'org.verify.rejected',
    'organization',
    v_org.id,
    jsonb_build_object('request_id', v_req.id, 'reason', v_reason, 'notes', v_notes)
  );

  v_detail := v_reason || coalesce(' — ' || v_notes, '') || '. Update your details or documents in Org Studio to resubmit.';

  perform public.notify_org_verification_event(
    v_org.id,
    v_req.id,
    v_req.submitted_by,
    v_uid,
    'org_verification_rejected',
    'Verification declined for ' || v_org.name,
    v_detail,
    jsonb_build_object('reason', v_reason, 'notes', v_notes)
  );

  return v_req;
end;
$$;

create or replace function public.suspend_verified_organization(
  p_organization_id uuid,
  p_reason          text
)
returns public.organizations
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_org public.organizations%rowtype;
  v_prev_org_status text;
  v_latest_req_id uuid;
  v_latest_submitter uuid;
  v_reason text := btrim(coalesce(p_reason, ''));
begin
  if v_uid is null or not public.can_review_org_verification() then
    raise exception 'Organization verification review permissions required.'
      using errcode = '42501';
  end if;

  if char_length(v_reason) < 5 then
    raise exception 'Provide a suspension reason of at least 5 characters.'
      using errcode = '22023';
  end if;

  select * into v_org
  from public.organizations o
  where o.id = p_organization_id
  for update;

  if not found then
    raise exception 'Organization not found.' using errcode = 'P0002';
  end if;

  if v_org.created_by = v_uid or public.is_org_member(v_org.id) then
    raise exception 'Staff members cannot suspend their own organization through self-review.'
      using errcode = '42501';
  end if;

  if v_org.verification_status = 'suspended' then
    raise exception 'This organization''s verified status is already suspended.'
      using errcode = '22023';
  end if;

  v_prev_org_status := v_org.verification_status;

  update public.organizations
  set verification_status = 'suspended',
      verified_at = null,
      verified_by = null
  where id = p_organization_id
  returning * into v_org;

  select r.id, r.submitted_by
  into v_latest_req_id, v_latest_submitter
  from public.organization_verification_requests r
  where r.organization_id = p_organization_id
  order by r.created_at desc
  limit 1;

  insert into public.organization_verification_history (
    organization_id, request_id, actor_id, actor_kind, action,
    previous_request_status, new_request_status, previous_org_status, new_org_status, notes
  )
  values (
    v_org.id, v_latest_req_id, v_uid, 'staff', 'org_suspended',
    null, null, v_prev_org_status, 'suspended', v_reason
  );

  perform public.log_staff_action(
    'org.verify.suspended',
    'organization',
    v_org.id,
    jsonb_build_object('previous_status', v_prev_org_status, 'reason', v_reason)
  );

  perform public.notify_org_verification_event(
    v_org.id,
    v_latest_req_id,
    v_latest_submitter,
    v_uid,
    'org_verification_suspended',
    'Verification suspended for ' || v_org.name,
    v_reason,
    jsonb_build_object('reason', v_reason)
  );

  return v_org;
end;
$$;

-- ---------------------------------------------------------------------------
-- 6. New RPC: send_org_verification_message (Two-Way Admin <-> Org Queries)
-- ---------------------------------------------------------------------------
create or replace function public.send_org_verification_message(
  p_request_id uuid,
  p_message    text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_req public.organization_verification_requests%rowtype;
  v_org public.organizations%rowtype;
  v_msg public.organization_verification_messages%rowtype;
  v_profile record;
  v_body text := btrim(coalesce(p_message, ''));
  v_is_org_admin boolean := false;
  v_is_reviewer boolean := false;
  v_sender_kind text;
begin
  if v_uid is null then
    raise exception 'Sign in to send a verification message.' using errcode = '42501';
  end if;

  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  if char_length(v_body) < 2 or char_length(v_body) > 2000 then
    raise exception 'Enter a clear message between 2 and 2000 characters.' using errcode = '22023';
  end if;

  select * into v_req
  from public.organization_verification_requests r
  where r.id = p_request_id
  for update;

  if not found then
    raise exception 'Verification request not found.' using errcode = 'P0002';
  end if;

  select * into v_org
  from public.organizations o
  where o.id = v_req.organization_id;

  if not found or v_org.status <> 'active' then
    raise exception 'Messages are only available for active organizations.' using errcode = '22023';
  end if;

  if v_req.status in ('draft', 'withdrawn') then
    raise exception 'Submit this verification request before sending reviewer messages.' using errcode = '22023';
  end if;

  v_is_org_admin := public.is_org_admin(v_req.organization_id);
  v_is_reviewer := public.can_review_org_verification();

  if v_is_org_admin then
    v_sender_kind := 'org_member';
  elsif v_is_reviewer then
    if v_req.submitted_by = v_uid or v_org.created_by = v_uid or public.is_org_member(v_org.id) then
      raise exception 'Staff members cannot send reviewer replies to their own organization.'
        using errcode = '42501';
    end if;
    v_sender_kind := 'staff';
  else
    raise exception 'Only organization admins or verification reviewers can post in this thread.'
      using errcode = '42501';
  end if;

  insert into public.organization_verification_messages (
    organization_id, request_id, sender_id, sender_kind, message
  )
  values (
    v_req.organization_id, v_req.id, v_uid, v_sender_kind, v_body
  )
  returning * into v_msg;

  select p.display_name, p.username
  into v_profile
  from public.profiles p
  where p.id = v_uid;

  if v_sender_kind = 'staff' then
    perform public.log_staff_action(
      'org.verify.message',
      'organization',
      v_org.id,
      jsonb_build_object('request_id', v_req.id, 'message', left(v_body, 200))
    );

    perform public.notify_org_verification_event(
      v_org.id,
      v_req.id,
      v_req.submitted_by,
      v_uid,
      'org_verification_message',
      'Reviewer message for ' || v_org.name,
      v_body,
      jsonb_build_object('message_id', v_msg.id)
    );
  else
    perform public.notify_org_verification_staff(
      v_org.id,
      v_req.id,
      v_uid,
      'org_verification_user_query',
      'Query from ' || v_org.name,
      v_body,
      jsonb_build_object('message_id', v_msg.id)
    );
  end if;

  return jsonb_build_object(
    'id', v_msg.id,
    'organization_id', v_msg.organization_id,
    'request_id', v_msg.request_id,
    'sender_id', v_msg.sender_id,
    'sender_kind', v_msg.sender_kind,
    'sender_name', v_profile.display_name,
    'sender_username', v_profile.username,
    'message', v_msg.message,
    'created_at', v_msg.created_at
  );
end;
$$;

revoke all on function public.send_org_verification_message(uuid, text) from public, anon;
grant execute on function public.send_org_verification_message(uuid, text) to authenticated;

commit;
