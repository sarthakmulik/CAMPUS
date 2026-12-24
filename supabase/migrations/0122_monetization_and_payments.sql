-- 0122: CAMPUS Pass 6 — Shared Monetization, Subscriptions, Paid Events & Ticketing,
-- Promoted Careers Listings, Paid Ad Campaigns, Immutable Ledger, Refunds & Admin Finance
--
-- Design & security principles:
--   1. Additive only: evolves organizations, events, opportunities, ad_brands/ad_campaigns.
--   2. Integer minor currency units (paise for INR) everywhere — zero float arithmetic.
--   3. Immutable financial_ledger_entries trigger (no updates/deletes; refunds insert reversals).
--   4. Atomic database locking (FOR UPDATE) on event ticket reservation to prevent overselling.
--   5. Verified-payment gate: orders/tickets/promotions/subscriptions activate ONLY after
--      trusted server-side verification / webhook reconciliation (`service_role` only RPCs).
--   6. Preserves all free CAMPUS features (free orgs, free events + waitlist, student discovery).

begin;

-- ---------------------------------------------------------------------------
-- 1. Staff Finance Scope Helper
-- ---------------------------------------------------------------------------
create or replace function public.can_access_staff_finance(p_op text default 'finance.read')
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select auth.uid() is not null
    and public.is_admin()
    and (
      public.has_op(p_op)
      or public.has_op('finance.*')
      or (p_op = 'finance.read' and public.has_op('ads.view'))
    );
$$;

revoke all on function public.can_access_staff_finance(text) from public, anon;
grant execute on function public.can_access_staff_finance(text) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. Commission Rules & Central Subscription Plans
-- ---------------------------------------------------------------------------
create table if not exists public.monetization_commission_rules (
  stream_key          text primary key
    check (stream_key in ('subscription', 'job_promotion', 'event_ticket', 'ad_campaign')),
  display_name        text not null,
  commission_bps      integer not null default 500 check (commission_bps between 0 and 5000),
  provider_fee_bps    integer not null default 200 check (provider_fee_bps between 0 and 1500),
  fixed_fee_minor     bigint not null default 0 check (fixed_fee_minor >= 0),
  base_unit_price_minor bigint not null default 0 check (base_unit_price_minor >= 0),
  currency            text not null default 'INR' check (currency in ('INR')),
  updated_by          uuid references public.profiles(id) on delete set null,
  updated_at          timestamptz not null default now()
);

insert into public.monetization_commission_rules (
  stream_key, display_name, commission_bps, provider_fee_bps, fixed_fee_minor, base_unit_price_minor, currency
)
values
  ('subscription',  'Organization Subscription',   0,    200, 0, 0,      'INR'),
  ('job_promotion', 'Promoted Careers Listing',    1000, 200, 0, 49900,  'INR'),
  ('event_ticket',  'Paid Event Ticketing',        500,  200, 0, 0,      'INR'),
  ('ad_campaign',   'Brand & Employer Campaigns',  1000, 200, 0, 99900,  'INR')
on conflict (stream_key) do nothing;

alter table public.monetization_commission_rules enable row level security;
revoke all on public.monetization_commission_rules from public;
revoke insert, update, delete on public.monetization_commission_rules from anon, authenticated;
grant select on public.monetization_commission_rules to authenticated;

drop policy if exists "commission_rules_select_authenticated" on public.monetization_commission_rules;
create policy "commission_rules_select_authenticated"
  on public.monetization_commission_rules
  for select
  to authenticated
  using (true);

create table if not exists public.subscription_plans (
  id                  text primary key
    check (id in ('free', 'starter_org', 'growth_employer', 'campus_pro')),
  name                text not null,
  tagline             text not null default '',
  monthly_price_minor bigint not null default 0 check (monthly_price_minor >= 0),
  annual_price_minor  bigint not null default 0 check (annual_price_minor >= 0),
  currency            text not null default 'INR' check (currency in ('INR')),
  max_active_jobs     integer not null default 5 check (max_active_jobs >= 1),
  max_active_events   integer not null default 5 check (max_active_events >= 1),
  max_team_members    integer not null default 10 check (max_team_members >= 1),
  promo_discount_bps  integer not null default 0 check (promo_discount_bps between 0 and 5000),
  priority_support    boolean not null default false,
  features            jsonb not null default '[]'::jsonb,
  is_active           boolean not null default true,
  sort_order          integer not null default 0,
  updated_at          timestamptz not null default now()
);

insert into public.subscription_plans (
  id, name, tagline, monthly_price_minor, annual_price_minor,
  max_active_jobs, max_active_events, max_team_members, promo_discount_bps, priority_support, features, sort_order
)
values
  ('free', 'Campus Free', 'Essential workspace for campus clubs, student orgs & getting started.', 0, 0, 5, 5, 10, 0, false,
    '["Up to 5 active job/internship postings", "Up to 5 active official events", "Up to 10 workspace collaborators", "Standard CAMPUS discovery"]'::jsonb, 1),
  ('starter_org', 'Starter Organization', 'Built for growing clubs, fests, and early-stage campus recruiters.', 99900, 999000, 20, 25, 25, 500, false,
    '["Up to 20 active jobs", "Up to 25 active events + ticketing", "Up to 25 team members", "5% discount on job promotions"]'::jsonb, 2),
  ('growth_employer', 'Growth Employer', 'Complete ATS collaboration, multi-round hiring & analytics.', 299900, 2999000, 100, 75, 75, 1500, true,
    '["Up to 100 active jobs", "Up to 75 events", "Up to 75 recruiters & interviewers", "15% promotion discount + priority review"]'::jsonb, 3),
  ('campus_pro', 'Campus Partner Pro', 'Institution-scale hiring, placement drives, and brand campaigns.', 599900, 5999000, 500, 250, 250, 2500, true,
    '["Up to 500 active jobs", "Up to 250 events", "Up to 250 team members", "25% promotion discount + dedicated billing support"]'::jsonb, 4)
on conflict (id) do nothing;

alter table public.subscription_plans enable row level security;
revoke all on public.subscription_plans from public;
revoke insert, update, delete on public.subscription_plans from anon, authenticated;
grant select on public.subscription_plans to anon, authenticated;

drop policy if exists "subscription_plans_public_read" on public.subscription_plans;
create policy "subscription_plans_public_read"
  on public.subscription_plans
  for select
  to anon, authenticated
  using (is_active = true or public.can_access_staff_finance('finance.read'));

-- ---------------------------------------------------------------------------
-- 3. Payment Orders, Transactions, Webhook Log & Immutable Ledger
-- ---------------------------------------------------------------------------
create table if not exists public.payment_orders (
  id                  uuid primary key default gen_random_uuid(),
  order_number        text not null unique,
  payer_user_id       uuid not null references public.profiles(id) on delete restrict,
  organization_id     uuid references public.organizations(id) on delete set null,
  order_kind          text not null
    check (order_kind in ('subscription', 'job_promotion', 'event_ticket', 'ad_campaign')),
  target_id           uuid not null,
  provider            text not null default 'razorpay'
    check (provider in ('razorpay', 'unconfigured')),
  provider_order_id   text,
  provider_payment_id text,
  amount_minor        bigint not null check (amount_minor >= 0),
  currency            text not null default 'INR' check (currency in ('INR')),
  status              text not null default 'created'
    check (status in (
      'created', 'pending', 'authorized', 'captured',
      'failed', 'expired', 'cancelled', 'refunded', 'partially_refunded'
    )),
  idempotency_key     text unique,
  failure_reason      text,
  expires_at          timestamptz not null default (now() + interval '20 minutes'),
  paid_at             timestamptz,
  metadata            jsonb not null default '{}'::jsonb,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create index if not exists payment_orders_payer_idx
  on public.payment_orders (payer_user_id, created_at desc);
create index if not exists payment_orders_org_idx
  on public.payment_orders (organization_id, status, created_at desc)
  where organization_id is not null;
create unique index if not exists payment_orders_provider_order_uniq
  on public.payment_orders (provider, provider_order_id)
  where provider_order_id is not null;

drop trigger if exists payment_orders_touch on public.payment_orders;
create trigger payment_orders_touch
  before update on public.payment_orders
  for each row execute function public.touch_updated_at();

alter table public.payment_orders enable row level security;
revoke all on public.payment_orders from public;
revoke insert, update, delete on public.payment_orders from anon, authenticated;
grant select on public.payment_orders to authenticated;

drop policy if exists "payment_orders_select_authorized" on public.payment_orders;
create policy "payment_orders_select_authorized"
  on public.payment_orders
  for select
  to authenticated
  using (
    payer_user_id = auth.uid()
    or (organization_id is not null and public.is_org_admin(organization_id))
    or public.can_access_staff_finance('finance.read')
  );

create table if not exists public.payment_transactions (
  id                  uuid primary key default gen_random_uuid(),
  payment_order_id    uuid not null references public.payment_orders(id) on delete cascade,
  provider            text not null,
  provider_event_id   text,
  provider_payment_id text,
  event_type          text not null,
  status              text not null,
  amount_minor        bigint not null default 0 check (amount_minor >= 0),
  currency            text not null default 'INR',
  signature_verified  boolean not null default false,
  payload             jsonb not null default '{}'::jsonb,
  created_at          timestamptz not null default now()
);

create index if not exists payment_transactions_order_idx
  on public.payment_transactions (payment_order_id, created_at desc);

alter table public.payment_transactions enable row level security;
revoke all on public.payment_transactions from public;
revoke insert, update, delete on public.payment_transactions from anon, authenticated;
grant select on public.payment_transactions to authenticated;

drop policy if exists "payment_transactions_select_authorized" on public.payment_transactions;
create policy "payment_transactions_select_authorized"
  on public.payment_transactions
  for select
  to authenticated
  using (
    public.can_access_staff_finance('finance.read')
    or exists (
      select 1 from public.payment_orders o
      where o.id = payment_transactions.payment_order_id
        and (
          o.payer_user_id = auth.uid()
          or (o.organization_id is not null and public.is_org_admin(o.organization_id))
        )
    )
  );

create table if not exists public.payment_webhook_events (
  id                uuid primary key default gen_random_uuid(),
  provider          text not null,
  event_id          text not null,
  event_type        text not null,
  provider_order_id text,
  processing_status text not null default 'received'
    check (processing_status in ('received', 'processed', 'ignored_duplicate', 'ignored_out_of_order', 'failed')),
  attempts          integer not null default 1,
  last_error        text,
  payload           jsonb not null default '{}'::jsonb,
  received_at       timestamptz not null default now(),
  processed_at      timestamptz,
  constraint payment_webhook_provider_event_uniq unique (provider, event_id)
);

alter table public.payment_webhook_events enable row level security;
revoke all on public.payment_webhook_events from public, anon, authenticated;

-- Immutable double-entry-style Financial Ledger (ZERO updates or deletes!)
create table if not exists public.financial_ledger_entries (
  id                      uuid primary key default gen_random_uuid(),
  parent_entry_id         uuid references public.financial_ledger_entries(id) on delete restrict,
  payment_order_id        uuid references public.payment_orders(id) on delete restrict,
  organization_id         uuid references public.organizations(id) on delete set null,
  stream_key              text not null
    check (stream_key in ('subscription', 'job_promotion', 'event_ticket', 'ad_campaign')),
  entry_kind              text not null
    check (entry_kind in ('charge', 'refund_reversal', 'dispute_hold', 'dispute_release', 'settlement_payout')),
  gross_amount_minor      bigint not null,
  provider_fee_minor      bigint not null default 0,
  platform_commission_minor bigint not null default 0,
  org_payable_minor       bigint not null default 0,
  refund_amount_minor     bigint not null default 0,
  net_settlement_minor    bigint not null default 0,
  currency                text not null default 'INR' check (currency in ('INR')),
  transaction_ref         text not null,
  settlement_status       text not null default 'pending'
    check (settlement_status in ('pending', 'eligible', 'settled', 'reversed', 'disputed')),
  settled_at              timestamptz,
  notes                   text,
  created_at              timestamptz not null default now()
);

create index if not exists financial_ledger_org_idx
  on public.financial_ledger_entries (organization_id, created_at desc);
create index if not exists financial_ledger_order_idx
  on public.financial_ledger_entries (payment_order_id, created_at desc);

create or replace function public.prevent_financial_ledger_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  raise exception 'Financial ledger entries are immutable. Insert a reversal or settlement entry instead.'
    using errcode = '42501';
end;
$$;

drop trigger if exists financial_ledger_immutable on public.financial_ledger_entries;
create trigger financial_ledger_immutable
  before update or delete on public.financial_ledger_entries
  for each row execute function public.prevent_financial_ledger_mutation();

alter table public.financial_ledger_entries enable row level security;
revoke all on public.financial_ledger_entries from public;
revoke insert, update, delete on public.financial_ledger_entries from anon, authenticated;
grant select on public.financial_ledger_entries to authenticated;

drop policy if exists "financial_ledger_select_authorized" on public.financial_ledger_entries;
create policy "financial_ledger_select_authorized"
  on public.financial_ledger_entries
  for select
  to authenticated
  using (
    public.can_access_staff_finance('finance.read')
    or (organization_id is not null and public.is_org_admin(organization_id))
  );

-- ---------------------------------------------------------------------------
-- 4. Organization Subscriptions & Billing Invoices
-- ---------------------------------------------------------------------------
create table if not exists public.organization_subscriptions (
  id                   uuid primary key default gen_random_uuid(),
  organization_id      uuid not null unique references public.organizations(id) on delete cascade,
  plan_id              text not null default 'free' references public.subscription_plans(id),
  billing_cycle        text not null default 'monthly' check (billing_cycle in ('monthly', 'annual')),
  status               text not null default 'active'
    check (status in ('trialing', 'active', 'past_due', 'cancelled', 'expired')),
  current_period_start timestamptz not null default now(),
  current_period_end   timestamptz,
  grace_until          timestamptz,
  cancel_at_period_end boolean not null default false,
  latest_order_id      uuid references public.payment_orders(id) on delete set null,
  created_by           uuid references public.profiles(id) on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

drop trigger if exists organization_subscriptions_touch on public.organization_subscriptions;
create trigger organization_subscriptions_touch
  before update on public.organization_subscriptions
  for each row execute function public.touch_updated_at();

alter table public.organization_subscriptions enable row level security;
revoke all on public.organization_subscriptions from public;
revoke insert, update, delete on public.organization_subscriptions from anon, authenticated;
grant select on public.organization_subscriptions to authenticated;

drop policy if exists "org_subscriptions_select_authorized" on public.organization_subscriptions;
create policy "org_subscriptions_select_authorized"
  on public.organization_subscriptions
  for select
  to authenticated
  using (
    public.is_org_member(organization_id)
    or public.can_access_staff_finance('finance.read')
  );

create table if not exists public.billing_invoices (
  id               uuid primary key default gen_random_uuid(),
  invoice_number   text not null unique,
  organization_id  uuid references public.organizations(id) on delete set null,
  payer_user_id    uuid not null references public.profiles(id) on delete restrict,
  payment_order_id uuid not null unique references public.payment_orders(id) on delete cascade,
  stream_key       text not null,
  line_summary     text not null,
  subtotal_minor   bigint not null check (subtotal_minor >= 0),
  commission_minor bigint not null default 0 check (commission_minor >= 0),
  total_minor      bigint not null check (total_minor >= 0),
  currency         text not null default 'INR' check (currency in ('INR')),
  status           text not null default 'issued'
    check (status in ('issued', 'paid', 'void', 'refunded')),
  issued_at        timestamptz not null default now(),
  paid_at          timestamptz
);

create index if not exists billing_invoices_org_idx
  on public.billing_invoices (organization_id, issued_at desc);

alter table public.billing_invoices enable row level security;
revoke all on public.billing_invoices from public;
revoke insert, update, delete on public.billing_invoices from anon, authenticated;
grant select on public.billing_invoices to authenticated;

drop policy if exists "billing_invoices_select_authorized" on public.billing_invoices;
create policy "billing_invoices_select_authorized"
  on public.billing_invoices
  for select
  to authenticated
  using (
    payer_user_id = auth.uid()
    or (organization_id is not null and public.is_org_admin(organization_id))
    or public.can_access_staff_finance('finance.read')
  );

-- ---------------------------------------------------------------------------
-- 5. Promoted Careers Listings
-- ---------------------------------------------------------------------------
create table if not exists public.opportunity_promotions (
  id                uuid primary key default gen_random_uuid(),
  opportunity_id    uuid not null references public.opportunities(id) on delete cascade,
  organization_id   uuid not null references public.organizations(id) on delete cascade,
  placement_type    text not null default 'featured'
    check (placement_type in ('featured', 'sponsored', 'priority')),
  duration_days     integer not null check (duration_days in (7, 14, 30)),
  amount_minor      bigint not null check (amount_minor > 0),
  currency          text not null default 'INR' check (currency in ('INR')),
  status            text not null default 'pending_payment'
    check (status in ('pending_payment', 'pending_review', 'active', 'rejected', 'expired', 'cancelled')),
  payment_order_id  uuid references public.payment_orders(id) on delete set null,
  starts_at         timestamptz,
  ends_at           timestamptz,
  impressions_count bigint not null default 0,
  clicks_count      bigint not null default 0,
  review_note       text,
  reviewed_by       uuid references public.profiles(id) on delete set null,
  reviewed_at       timestamptz,
  requested_by      uuid not null references public.profiles(id) on delete restrict,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create index if not exists opportunity_promotions_active_idx
  on public.opportunity_promotions (status, starts_at, ends_at)
  where status = 'active';
create index if not exists opportunity_promotions_org_idx
  on public.opportunity_promotions (organization_id, created_at desc);

drop trigger if exists opportunity_promotions_touch on public.opportunity_promotions;
create trigger opportunity_promotions_touch
  before update on public.opportunity_promotions
  for each row execute function public.touch_updated_at();

alter table public.opportunity_promotions enable row level security;
revoke all on public.opportunity_promotions from public;
revoke insert, update, delete on public.opportunity_promotions from anon, authenticated;
grant select on public.opportunity_promotions to anon, authenticated;

drop policy if exists "opportunity_promotions_select_scoped" on public.opportunity_promotions;
create policy "opportunity_promotions_select_scoped"
  on public.opportunity_promotions
  for select
  to anon, authenticated
  using (
    (status = 'active' and starts_at <= now() and ends_at > now())
    or public.is_org_admin(organization_id)
    or public.can_access_staff_finance('finance.read')
  );

-- ---------------------------------------------------------------------------
-- 6. Paid Events & Atomic Ticketing System
-- ---------------------------------------------------------------------------
alter table public.events
  add column if not exists is_paid_event     boolean not null default false,
  add column if not exists ticketing_currency text not null default 'INR';

create table if not exists public.event_ticket_types (
  id                uuid primary key default gen_random_uuid(),
  event_id          uuid not null references public.events(id) on delete cascade,
  organization_id   uuid references public.organizations(id) on delete set null,
  name              text not null check (char_length(btrim(name)) between 2 and 80),
  description       text not null default '',
  price_minor       bigint not null default 0 check (price_minor >= 0),
  currency          text not null default 'INR' check (currency in ('INR')),
  quantity_total    integer check (quantity_total is null or quantity_total >= 1),
  quantity_reserved integer not null default 0 check (quantity_reserved >= 0),
  quantity_sold     integer not null default 0 check (quantity_sold >= 0),
  max_per_user      integer not null default 2 check (max_per_user between 1 and 20),
  sale_starts_at    timestamptz,
  sale_ends_at      timestamptz,
  is_active         boolean not null default true,
  sort_order        integer not null default 0,
  created_by        uuid references public.profiles(id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create index if not exists event_ticket_types_event_idx
  on public.event_ticket_types (event_id, is_active, sort_order);

drop trigger if exists event_ticket_types_touch on public.event_ticket_types;
create trigger event_ticket_types_touch
  before update on public.event_ticket_types
  for each row execute function public.touch_updated_at();

alter table public.event_ticket_types enable row level security;
revoke all on public.event_ticket_types from public;
revoke insert, update, delete on public.event_ticket_types from anon, authenticated;
grant select on public.event_ticket_types to anon, authenticated;

drop policy if exists "event_ticket_types_select_visible" on public.event_ticket_types;
create policy "event_ticket_types_select_visible"
  on public.event_ticket_types
  for select
  to anon, authenticated
  using (
    exists (
      select 1 from public.events e
      where e.id = event_ticket_types.event_id
        and (e.published = true or e.created_by = auth.uid() or (e.organization_id is not null and public.can_manage_org_events(e.organization_id, auth.uid())))
    )
  );

create table if not exists public.event_ticket_orders (
  id               uuid primary key default gen_random_uuid(),
  event_id         uuid not null references public.events(id) on delete cascade,
  ticket_type_id   uuid not null references public.event_ticket_types(id) on delete restrict,
  organization_id  uuid references public.organizations(id) on delete set null,
  buyer_user_id    uuid not null references public.profiles(id) on delete restrict,
  quantity         integer not null check (quantity between 1 and 20),
  unit_price_minor bigint not null check (unit_price_minor >= 0),
  total_minor      bigint not null check (total_minor >= 0),
  currency         text not null default 'INR',
  status           text not null default 'reserved'
    check (status in ('reserved', 'paid', 'expired', 'cancelled', 'refunded')),
  payment_order_id uuid references public.payment_orders(id) on delete set null,
  reserved_until   timestamptz not null default (now() + interval '15 minutes'),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create index if not exists event_ticket_orders_buyer_idx
  on public.event_ticket_orders (buyer_user_id, created_at desc);
create index if not exists event_ticket_orders_reserved_idx
  on public.event_ticket_orders (status, reserved_until)
  where status = 'reserved';

drop trigger if exists event_ticket_orders_touch on public.event_ticket_orders;
create trigger event_ticket_orders_touch
  before update on public.event_ticket_orders
  for each row execute function public.touch_updated_at();

alter table public.event_ticket_orders enable row level security;
revoke all on public.event_ticket_orders from public;
revoke insert, update, delete on public.event_ticket_orders from anon, authenticated;
grant select on public.event_ticket_orders to authenticated;

drop policy if exists "event_ticket_orders_select_authorized" on public.event_ticket_orders;
create policy "event_ticket_orders_select_authorized"
  on public.event_ticket_orders
  for select
  to authenticated
  using (
    buyer_user_id = auth.uid()
    or (organization_id is not null and public.can_manage_org_events(organization_id, auth.uid()))
    or public.can_access_staff_finance('finance.read')
  );

create table if not exists public.event_tickets (
  id              uuid primary key default gen_random_uuid(),
  ticket_code     text not null unique,
  qr_token        text not null unique,
  order_id        uuid not null references public.event_ticket_orders(id) on delete cascade,
  event_id        uuid not null references public.events(id) on delete cascade,
  ticket_type_id  uuid not null references public.event_ticket_types(id) on delete restrict,
  organization_id uuid references public.organizations(id) on delete set null,
  holder_user_id  uuid not null references public.profiles(id) on delete restrict,
  status          text not null default 'valid'
    check (status in ('valid', 'checked_in', 'cancelled', 'refunded')),
  checked_in_at   timestamptz,
  checked_in_by   uuid references public.profiles(id) on delete set null,
  issued_at       timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create index if not exists event_tickets_holder_idx
  on public.event_tickets (holder_user_id, event_id, issued_at desc);
create index if not exists event_tickets_event_idx
  on public.event_tickets (event_id, status);

drop trigger if exists event_tickets_touch on public.event_tickets;
create trigger event_tickets_touch
  before update on public.event_tickets
  for each row execute function public.touch_updated_at();

alter table public.event_tickets enable row level security;
revoke all on public.event_tickets from public;
revoke insert, update, delete on public.event_tickets from anon, authenticated;
grant select on public.event_tickets to authenticated;

drop policy if exists "event_tickets_select_authorized" on public.event_tickets;
create policy "event_tickets_select_authorized"
  on public.event_tickets
  for select
  to authenticated
  using (
    holder_user_id = auth.uid()
    or (organization_id is not null and public.can_manage_org_events(organization_id, auth.uid()))
    or exists (
      select 1 from public.events e
      where e.id = event_tickets.event_id and e.created_by = auth.uid()
    )
    or public.can_access_staff_finance('finance.read')
  );

-- ---------------------------------------------------------------------------
-- 7. Ad Campaigns Billing Extension (Evolving public.ad_campaigns safely)
-- ---------------------------------------------------------------------------
alter table public.ad_campaigns
  add column if not exists organization_id  uuid references public.organizations(id) on delete set null,
  add column if not exists billing_mode     text not null default 'admin_managed'
    check (billing_mode in ('admin_managed', 'paid_campaign')),
  add column if not exists payment_status   text not null default 'not_required'
    check (payment_status in ('not_required', 'pending_payment', 'paid', 'refunded')),
  add column if not exists budget_minor     bigint check (budget_minor is null or budget_minor >= 0),
  add column if not exists spent_minor      bigint not null default 0 check (spent_minor >= 0),
  add column if not exists currency         text not null default 'INR',
  add column if not exists payment_order_id uuid references public.payment_orders(id) on delete set null;

create index if not exists ad_campaigns_org_idx
  on public.ad_campaigns (organization_id, status)
  where organization_id is not null;

-- ---------------------------------------------------------------------------
-- 8. Refunds & Disputes
-- ---------------------------------------------------------------------------
create table if not exists public.payment_refunds (
  id                 uuid primary key default gen_random_uuid(),
  payment_order_id   uuid not null references public.payment_orders(id) on delete restrict,
  organization_id    uuid references public.organizations(id) on delete set null,
  requested_by       uuid not null references public.profiles(id) on delete restrict,
  reviewed_by        uuid references public.profiles(id) on delete set null,
  refund_type        text not null default 'full' check (refund_type in ('full', 'partial')),
  amount_minor       bigint not null check (amount_minor > 0),
  currency           text not null default 'INR',
  reason             text not null check (char_length(btrim(reason)) between 3 and 500),
  status             text not null default 'requested'
    check (status in ('requested', 'approved', 'processing', 'processed', 'failed', 'rejected')),
  provider_refund_id text,
  failure_reason     text,
  retry_count        integer not null default 0,
  reviewed_at        timestamptz,
  processed_at       timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

create index if not exists payment_refunds_status_idx
  on public.payment_refunds (status, created_at desc);
create index if not exists payment_refunds_order_idx
  on public.payment_refunds (payment_order_id, created_at desc);

drop trigger if exists payment_refunds_touch on public.payment_refunds;
create trigger payment_refunds_touch
  before update on public.payment_refunds
  for each row execute function public.touch_updated_at();

alter table public.payment_refunds enable row level security;
revoke all on public.payment_refunds from public;
revoke insert, update, delete on public.payment_refunds from anon, authenticated;
grant select on public.payment_refunds to authenticated;

drop policy if exists "payment_refunds_select_authorized" on public.payment_refunds;
create policy "payment_refunds_select_authorized"
  on public.payment_refunds
  for select
  to authenticated
  using (
    requested_by = auth.uid()
    or (organization_id is not null and public.is_org_admin(organization_id))
    or public.can_access_staff_finance('finance.read')
  );

create table if not exists public.payment_disputes (
  id                  uuid primary key default gen_random_uuid(),
  payment_order_id    uuid not null references public.payment_orders(id) on delete restrict,
  organization_id     uuid references public.organizations(id) on delete set null,
  provider_dispute_id text not null unique,
  reason              text not null default '',
  amount_minor        bigint not null check (amount_minor > 0),
  currency            text not null default 'INR',
  status              text not null default 'open'
    check (status in ('open', 'under_review', 'won', 'lost', 'closed')),
  evidence_due_at     timestamptz,
  resolved_at         timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

alter table public.payment_disputes enable row level security;
revoke all on public.payment_disputes from public;
revoke insert, update, delete on public.payment_disputes from anon, authenticated;
grant select on public.payment_disputes to authenticated;

drop policy if exists "payment_disputes_select_authorized" on public.payment_disputes;
create policy "payment_disputes_select_authorized"
  on public.payment_disputes
  for select
  to authenticated
  using (
    (organization_id is not null and public.is_org_admin(organization_id))
    or public.can_access_staff_finance('finance.read')
  );

-- ---------------------------------------------------------------------------
-- 9. Helper: Entitlements & Expired Reservation Release
-- ---------------------------------------------------------------------------
create or replace function public.get_org_subscription_entitlements(p_org_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_sub public.organization_subscriptions%rowtype;
  v_plan public.subscription_plans%rowtype;
  v_eff_plan_id text := 'free';
  v_active_jobs integer := 0;
  v_active_events integer := 0;
  v_team_members integer := 0;
begin
  if v_uid is null or (not public.is_org_member(p_org_id) and not public.can_access_staff_finance('finance.read')) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;

  select * into v_sub from public.organization_subscriptions where organization_id = p_org_id;
  if found and v_sub.status in ('trialing', 'active', 'past_due') then
    if v_sub.current_period_end is null or v_sub.current_period_end > now()
       or (v_sub.grace_until is not null and v_sub.grace_until > now()) then
      v_eff_plan_id := v_sub.plan_id;
    end if;
  end if;

  select * into v_plan from public.subscription_plans where id = v_eff_plan_id;

  select count(*)::int into v_active_jobs
  from public.opportunities o
  where o.organization_id = p_org_id and o.publication_status in ('published', 'paused');

  select count(*)::int into v_active_events
  from public.events e
  where e.organization_id = p_org_id and e.published = true and e.cancelled_at is null;

  select count(*)::int into v_team_members
  from public.organization_members m
  where m.org_id = p_org_id and m.status = 'active';

  return jsonb_build_object(
    'organization_id', p_org_id,
    'effective_plan', to_jsonb(v_plan),
    'subscription', to_jsonb(v_sub),
    'usage', jsonb_build_object(
      'active_jobs', v_active_jobs,
      'active_events', v_active_events,
      'team_members', v_team_members
    )
  );
end;
$$;

create or replace function public.release_expired_ticket_reservations(p_event_id uuid default null)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rel record;
  v_count integer := 0;
begin
  for v_rel in
    select o.id, o.ticket_type_id, o.quantity, o.payment_order_id
    from public.event_ticket_orders o
    where o.status = 'reserved'
      and o.reserved_until < now()
      and (p_event_id is null or o.event_id = p_event_id)
    for update of o skip locked
  loop
    update public.event_ticket_orders set status = 'expired' where id = v_rel.id;
    update public.event_ticket_types
    set quantity_reserved = greatest(0, quantity_reserved - v_rel.quantity)
    where id = v_rel.ticket_type_id;
    if v_rel.payment_order_id is not null then
      update public.payment_orders
      set status = 'expired'
      where id = v_rel.payment_order_id and status in ('created', 'pending');
    end if;
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

-- Internal ledger / activation helper invoked ONLY by service_finalize / webhook
create or replace function public._record_order_settlement(
  p_order_id            uuid,
  p_provider_payment_id text,
  p_transaction_ref     text,
  p_actor_uid           uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ord public.payment_orders%rowtype;
  v_rule public.monetization_commission_rules%rowtype;
  v_comm bigint;
  v_prov_fee bigint;
  v_org_payable bigint;
  v_inv_num text;
  v_line text;
  v_sub public.organization_subscriptions%rowtype;
  v_tord public.event_ticket_orders%rowtype;
  v_promo public.opportunity_promotions%rowtype;
  v_camp public.ad_campaigns%rowtype;
  i integer;
  v_code text;
  v_token text;
begin
  select * into v_ord from public.payment_orders where id = p_order_id for update;
  if not found then
    return jsonb_build_object('applied', false, 'reason', 'order_not_found');
  end if;

  -- Strict idempotency guard: if already captured, never duplicate tickets or ledger charges
  if v_ord.status in ('captured', 'refunded', 'partially_refunded') then
    return jsonb_build_object('applied', false, 'reason', 'already_finalized', 'order_id', v_ord.id);
  end if;

  update public.payment_orders
  set status = 'captured',
      provider_payment_id = coalesce(p_provider_payment_id, provider_payment_id),
      paid_at = coalesce(paid_at, now())
  where id = v_ord.id
  returning * into v_ord;

  select * into v_rule from public.monetization_commission_rules where stream_key = v_ord.order_kind;
  v_comm := ((v_ord.amount_minor * coalesce(v_rule.commission_bps, 0)) + 5000) / 10000;
  v_prov_fee := ((v_ord.amount_minor * coalesce(v_rule.provider_fee_bps, 200)) + 5000) / 10000 + coalesce(v_rule.fixed_fee_minor, 0);
  if v_prov_fee + v_comm > v_ord.amount_minor then
    v_prov_fee := greatest(0, v_ord.amount_minor - v_comm);
  end if;
  v_org_payable := case
    when v_ord.order_kind = 'event_ticket' then greatest(0, v_ord.amount_minor - v_comm - v_prov_fee)
    else 0
  end;

  insert into public.financial_ledger_entries (
    payment_order_id, organization_id, stream_key, entry_kind,
    gross_amount_minor, provider_fee_minor, platform_commission_minor, org_payable_minor,
    net_settlement_minor, currency, transaction_ref, settlement_status
  )
  values (
    v_ord.id, v_ord.organization_id, v_ord.order_kind, 'charge',
    v_ord.amount_minor, v_prov_fee, v_comm, v_org_payable,
    v_org_payable, v_ord.currency, coalesce(p_transaction_ref, v_ord.order_number),
    case when v_ord.order_kind = 'event_ticket' then 'eligible' else 'pending' end
  );

  v_line := coalesce(v_ord.metadata->>'line_summary', initcap(replace(v_ord.order_kind, '_', ' ')));
  v_inv_num := 'INV-' || to_char(now(), 'YYYYMM') || '-' || upper(substr(replace(v_ord.id::text, '-', ''), 1, 8));
  insert into public.billing_invoices (
    invoice_number, organization_id, payer_user_id, payment_order_id,
    stream_key, line_summary, subtotal_minor, commission_minor, total_minor,
    currency, status, paid_at
  )
  values (
    v_inv_num, v_ord.organization_id, v_ord.payer_user_id, v_ord.id,
    v_ord.order_kind, v_line, v_ord.amount_minor, v_comm, v_ord.amount_minor,
    v_ord.currency, 'paid', now()
  )
  on conflict (payment_order_id) do update set status = 'paid', paid_at = coalesce(public.billing_invoices.paid_at, now());

  -- Downstream domain activation
  if v_ord.order_kind = 'subscription' and v_ord.organization_id is not null then
    insert into public.organization_subscriptions (
      organization_id, plan_id, billing_cycle, status, current_period_start, current_period_end,
      grace_until, cancel_at_period_end, latest_order_id, created_by
    )
    values (
      v_ord.organization_id,
      coalesce(v_ord.metadata->>'plan_id', 'starter_org'),
      coalesce(v_ord.metadata->>'billing_cycle', 'monthly'),
      'active',
      now(),
      now() + case when coalesce(v_ord.metadata->>'billing_cycle', 'monthly') = 'annual' then interval '365 days' else interval '30 days' end,
      now() + interval '7 days' + case when coalesce(v_ord.metadata->>'billing_cycle', 'monthly') = 'annual' then interval '365 days' else interval '30 days' end,
      false,
      v_ord.id,
      v_ord.payer_user_id
    )
    on conflict (organization_id) do update
      set plan_id = excluded.plan_id,
          billing_cycle = excluded.billing_cycle,
          status = 'active',
          current_period_start = now(),
          current_period_end = excluded.current_period_end,
          grace_until = excluded.grace_until,
          cancel_at_period_end = false,
          latest_order_id = excluded.latest_order_id
    returning * into v_sub;

  elsif v_ord.order_kind = 'job_promotion' then
    update public.opportunity_promotions
    set status = 'pending_review'
    where id = v_ord.target_id and status = 'pending_payment'
    returning * into v_promo;

  elsif v_ord.order_kind = 'event_ticket' then
    select * into v_tord from public.event_ticket_orders where id = v_ord.target_id for update;
    if found and v_tord.status = 'reserved' then
      update public.event_ticket_orders set status = 'paid' where id = v_tord.id;
      update public.event_ticket_types
      set quantity_reserved = greatest(0, quantity_reserved - v_tord.quantity),
          quantity_sold = quantity_sold + v_tord.quantity
      where id = v_tord.ticket_type_id;

      for i in 1..v_tord.quantity loop
        v_code := 'TKT-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10));
        v_token := encode(extensions.gen_random_bytes(16), 'hex');
        insert into public.event_tickets (
          ticket_code, qr_token, order_id, event_id, ticket_type_id, organization_id, holder_user_id, status
        )
        values (
          v_code, v_token, v_tord.id, v_tord.event_id, v_tord.ticket_type_id, v_tord.organization_id, v_tord.buyer_user_id, 'valid'
        );
      end loop;

      insert into public.event_rsvps (event_id, user_id, status)
      values (v_tord.event_id, v_tord.buyer_user_id, 'registered')
      on conflict (event_id, user_id) do update
        set status = 'registered', created_at = now();
    end if;

  elsif v_ord.order_kind = 'ad_campaign' then
    update public.ad_campaigns
    set payment_status = 'paid',
        status = case when status = 'draft' then 'pending_review' else status end
    where id = v_ord.target_id
    returning * into v_camp;
  end if;

  return jsonb_build_object('applied', true, 'order_id', v_ord.id, 'invoice_number', v_inv_num);
end;
$$;

revoke all on function public._record_order_settlement(uuid, text, text, uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 10. Public/Authenticated Purchase Intent RPCs (Server-Computed Prices Only!)
-- ---------------------------------------------------------------------------
create or replace function public.start_subscription_order(
  p_org_id        uuid,
  p_plan_id       text,
  p_billing_cycle text default 'monthly'
)
returns public.payment_orders
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_plan public.subscription_plans%rowtype;
  v_org public.organizations%rowtype;
  v_cycle text := lower(btrim(coalesce(p_billing_cycle, 'monthly')));
  v_amount bigint;
  v_ord public.payment_orders%rowtype;
  v_num text;
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;
  if not public.is_org_admin(p_org_id) then
    raise exception 'Only organization owners or admins can manage billing.' using errcode = '42501';
  end if;
  if v_cycle not in ('monthly', 'annual') then
    raise exception 'Billing cycle must be monthly or annual.' using errcode = '22023';
  end if;

  select * into v_org from public.organizations where id = p_org_id;
  if not found or v_org.status <> 'active' then
    raise exception 'Organization workspace is not active.' using errcode = '22023';
  end if;

  select * into v_plan from public.subscription_plans where id = p_plan_id and is_active = true;
  if not found then
    raise exception 'Subscription plan not found.' using errcode = 'P0002';
  end if;

  if v_plan.id = 'free' then
    insert into public.organization_subscriptions (
      organization_id, plan_id, billing_cycle, status, current_period_start, current_period_end, cancel_at_period_end, created_by
    )
    values (p_org_id, 'free', 'monthly', 'active', now(), null, false, v_uid)
    on conflict (organization_id) do update
      set plan_id = 'free', status = 'active', cancel_at_period_end = false, current_period_end = null;

    -- Zero-amount synthetic order record not needed for free plan return
    insert into public.payment_orders (
      order_number, payer_user_id, organization_id, order_kind, target_id, provider,
      amount_minor, currency, status, paid_at, metadata
    )
    values (
      'ORD-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10)),
      v_uid, p_org_id, 'subscription', p_org_id, 'razorpay', 0, 'INR', 'captured', now(),
      jsonb_build_object('plan_id', 'free', 'billing_cycle', 'monthly', 'line_summary', 'Campus Free Plan')
    )
    returning * into v_ord;
    return v_ord;
  end if;

  v_amount := case when v_cycle = 'annual' then v_plan.annual_price_minor else v_plan.monthly_price_minor end;
  v_num := 'ORD-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));

  insert into public.payment_orders (
    order_number, payer_user_id, organization_id, order_kind, target_id,
    amount_minor, currency, status, metadata
  )
  values (
    v_num, v_uid, p_org_id, 'subscription', p_org_id, v_amount, v_plan.currency, 'created',
    jsonb_build_object(
      'plan_id', v_plan.id,
      'plan_name', v_plan.name,
      'billing_cycle', v_cycle,
      'line_summary', v_plan.name || ' (' || initcap(v_cycle) || ' Plan)'
    )
  )
  returning * into v_ord;

  return v_ord;
end;
$$;

create or replace function public.cancel_org_subscription(p_org_id uuid)
returns public.organization_subscriptions
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_sub public.organization_subscriptions%rowtype;
begin
  if v_uid is null or not public.is_org_admin(p_org_id) then
    raise exception 'Only organization owners or admins can cancel billing.' using errcode = '42501';
  end if;
  update public.organization_subscriptions
  set cancel_at_period_end = true,
      status = case when plan_id = 'free' then 'cancelled' else status end
  where organization_id = p_org_id
  returning * into v_sub;
  return v_sub;
end;
$$;

create or replace function public.request_opportunity_promotion(
  p_opportunity_id uuid,
  p_placement_type text default 'featured',
  p_duration_days  integer default 7
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_opp public.opportunities%rowtype;
  v_org public.organizations%rowtype;
  v_rule public.monetization_commission_rules%rowtype;
  v_sub public.organization_subscriptions%rowtype;
  v_plan public.subscription_plans%rowtype;
  v_type text := lower(btrim(coalesce(p_placement_type, 'featured')));
  v_days integer := coalesce(p_duration_days, 7);
  v_mult integer;
  v_base bigint;
  v_discount_bps integer := 0;
  v_amount bigint;
  v_promo public.opportunity_promotions%rowtype;
  v_ord public.payment_orders%rowtype;
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;
  if v_type not in ('featured', 'sponsored', 'priority') then
    raise exception 'Placement type must be featured, sponsored, or priority.' using errcode = '22023';
  end if;
  if v_days not in (7, 14, 30) then
    raise exception 'Promotion duration must be 7, 14, or 30 days.' using errcode = '22023';
  end if;

  select * into v_opp from public.opportunities where id = p_opportunity_id;
  if not found or v_opp.organization_id is null then
    raise exception 'Organization opportunity not found.' using errcode = 'P0002';
  end if;
  if not public.can_manage_org_careers(v_opp.organization_id, v_uid) then
    raise exception 'Only owners, admins, or recruiters can promote opportunities.' using errcode = '42501';
  end if;

  select * into v_org from public.organizations where id = v_opp.organization_id;
  if v_org.status <> 'active' or v_org.verification_status <> 'verified' then
    raise exception 'Only verified, active organizations can promote opportunities.' using errcode = '42501';
  end if;
  if v_opp.publication_status <> 'published' then
    raise exception 'Only live published opportunities can be promoted.' using errcode = '22023';
  end if;
  if v_opp.deadline is not null and v_opp.deadline < now() then
    raise exception 'Cannot promote an expired opportunity.' using errcode = '22023';
  end if;

  select * into v_rule from public.monetization_commission_rules where stream_key = 'job_promotion';
  v_base := greatest(10000, coalesce(v_rule.base_unit_price_minor, 49900));
  v_mult := case when v_type = 'priority' then 2 when v_type = 'sponsored' then 3 else 1 end;
  v_amount := v_base * v_mult * (case when v_days = 7 then 1 when v_days = 14 then 2 else 3 end);

  select * into v_sub from public.organization_subscriptions where organization_id = v_org.id and status = 'active';
  if found then
    select * into v_plan from public.subscription_plans where id = v_sub.plan_id;
    v_discount_bps := coalesce(v_plan.promo_discount_bps, 0);
  end if;
  if v_discount_bps > 0 then
    v_amount := v_amount - ((v_amount * v_discount_bps) / 10000);
  end if;

  insert into public.opportunity_promotions (
    opportunity_id, organization_id, placement_type, duration_days, amount_minor, currency, status, requested_by
  )
  values (
    v_opp.id, v_org.id, v_type, v_days, v_amount, 'INR', 'pending_payment', v_uid
  )
  returning * into v_promo;

  insert into public.payment_orders (
    order_number, payer_user_id, organization_id, order_kind, target_id,
    amount_minor, currency, status, metadata
  )
  values (
    'ORD-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8)),
    v_uid, v_org.id, 'job_promotion', v_promo.id, v_amount, 'INR', 'created',
    jsonb_build_object(
      'opportunity_id', v_opp.id,
      'opportunity_title', v_opp.title,
      'placement_type', v_type,
      'duration_days', v_days,
      'line_summary', initcap(v_type) || ' Job Promotion (' || v_days || 'd) — ' || v_opp.title
    )
  )
  returning * into v_ord;

  update public.opportunity_promotions set payment_order_id = v_ord.id where id = v_promo.id;

  return jsonb_build_object('promotion', to_jsonb(v_promo), 'order', to_jsonb(v_ord));
end;
$$;

create or replace function public.list_active_opportunity_promotions()
returns table (
  opportunity_id  uuid,
  placement_type  text,
  starts_at       timestamptz,
  ends_at         timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select pr.opportunity_id, pr.placement_type, pr.starts_at, pr.ends_at
  from public.opportunity_promotions pr
  join public.opportunities o on o.id = pr.opportunity_id
  join public.organizations org on org.id = pr.organization_id
  where pr.status = 'active'
    and pr.starts_at <= now()
    and pr.ends_at > now()
    and o.publication_status = 'published'
    and org.status = 'active'
    and org.verification_status = 'verified';
$$;

create or replace function public.upsert_event_ticket_type(
  p_event_id       uuid,
  p_ticket_type_id uuid default null,
  p_name           text default 'General Admission',
  p_description    text default '',
  p_price_minor    bigint default 0,
  p_quantity_total integer default null,
  p_max_per_user   integer default 2,
  p_sale_starts_at timestamptz default null,
  p_sale_ends_at   timestamptz default null,
  p_is_active      boolean default true
)
returns public.event_ticket_types
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_ev public.events%rowtype;
  v_row public.event_ticket_types%rowtype;
  v_is_paid boolean;
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;

  select * into v_ev from public.events where id = p_event_id for update;
  if not found then
    raise exception 'Event not found.' using errcode = 'P0002';
  end if;
  if v_ev.cancelled_at is not null then
    raise exception 'Cancelled events cannot configure tickets.' using errcode = '22023';
  end if;
  if v_ev.organization_id is not null then
    if not public.can_manage_org_events(v_ev.organization_id, v_uid) then
      raise exception 'Only authorized event managers can configure tickets.' using errcode = '42501';
    end if;
  elsif v_ev.created_by <> v_uid then
    raise exception 'Only the event organizer can configure tickets.' using errcode = '42501';
  end if;

  if char_length(btrim(coalesce(p_name, ''))) not between 2 and 80 then
    raise exception 'Ticket tier name must be between 2 and 80 characters.' using errcode = '22023';
  end if;
  if char_length(coalesce(p_description, '')) > 500 then
    raise exception 'Ticket tier description must be 500 characters or fewer.' using errcode = '22023';
  end if;
  if p_price_minor < 0 or p_price_minor > 50000000 then
    raise exception 'Ticket price is out of supported range.' using errcode = '22023';
  end if;
  if p_sale_starts_at is not null and p_sale_ends_at is not null and p_sale_ends_at <= p_sale_starts_at then
    raise exception 'Ticket sale end time must be after sale start time.' using errcode = '22023';
  end if;

  if p_ticket_type_id is not null then
    select * into v_row
    from public.event_ticket_types
    where id = p_ticket_type_id and event_id = p_event_id
    for update;
    if not found then
      raise exception 'Ticket tier not found.' using errcode = 'P0002';
    end if;
    if p_quantity_total is not null and p_quantity_total < (v_row.quantity_sold + v_row.quantity_reserved) then
      raise exception 'Capacity cannot be reduced below already sold and reserved tickets.' using errcode = '22023';
    end if;
    update public.event_ticket_types
    set name = btrim(p_name),
        description = btrim(coalesce(p_description, '')),
        price_minor = p_price_minor,
        quantity_total = p_quantity_total,
        max_per_user = least(20, greatest(1, coalesce(p_max_per_user, 2))),
        sale_starts_at = p_sale_starts_at,
        sale_ends_at = p_sale_ends_at,
        is_active = coalesce(p_is_active, true)
    where id = p_ticket_type_id and event_id = p_event_id
    returning * into v_row;
    if not found then
      raise exception 'Ticket tier not found.' using errcode = 'P0002';
    end if;
  else
    insert into public.event_ticket_types (
      event_id, organization_id, name, description, price_minor, quantity_total,
      max_per_user, sale_starts_at, sale_ends_at, is_active, created_by
    )
    values (
      p_event_id, v_ev.organization_id, btrim(p_name), btrim(coalesce(p_description, '')),
      p_price_minor, p_quantity_total, least(20, greatest(1, coalesce(p_max_per_user, 2))),
      p_sale_starts_at, p_sale_ends_at, coalesce(p_is_active, true), v_uid
    )
    returning * into v_row;
  end if;

  select exists (
    select 1 from public.event_ticket_types tt
    where tt.event_id = p_event_id and tt.is_active = true and tt.price_minor > 0
  ) into v_is_paid;

  update public.events set is_paid_event = v_is_paid where id = p_event_id;
  return v_row;
end;
$$;

-- Preserve 0119 register_event signature & free behavior; reject direct unpaid bypass on paid events!
create or replace function public.register_event(
  p_event  uuid,
  p_status text default 'registered'
)
returns text
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_ev record;
  v_current text;
  v_my_college uuid;
  v_seats integer;
begin
  if v_uid is null then
    raise exception 'Sign in to join events.';
  end if;
  if not public.account_can_write(v_uid) then
    raise exception 'Your account cannot perform this action while suspended.' using errcode = '42501';
  end if;

  select e.id, e.published, e.cancelled_at, e.reg_type, e.reg_eligibility, e.club_id,
         e.college_id, e.organization_id, e.reg_opens_at, e.reg_deadline,
         e.starts_at, e.capacity, e.waitlist, e.created_by, e.is_paid_event,
         o.status as org_status, o.verification_status as org_verif
    into v_ev
  from public.events e
  left join public.organizations o on o.id = e.organization_id
  where e.id = p_event
  for update of e;

  if v_ev.id is null then
    raise exception 'That event does not exist.';
  end if;
  if not (p_status = any (array['registered', 'going', 'interested', 'not_going'])) then
    raise exception 'Unknown registration request.';
  end if;
  if v_ev.cancelled_at is not null then
    raise exception 'This event was cancelled.';
  end if;
  if not v_ev.published then
    raise exception 'This event is not open yet.';
  end if;
  if v_ev.is_paid_event and p_status = 'registered' then
    raise exception 'This is a paid ticketed event. Purchase a verified ticket to register.'
      using errcode = '42501';
  end if;
  if v_ev.organization_id is not null
     and (v_ev.org_status <> 'active' or v_ev.org_verif <> 'verified') then
    raise exception 'Registrations are closed because this organization is not currently verified and active.';
  end if;

  select college_id into v_my_college from public.profiles where id = v_uid;

  select r.status into v_current
  from public.event_rsvps r
  where r.event_id = p_event and r.user_id = v_uid
  for update;

  if v_current = 'registered' and p_status = 'registered' then
    raise exception 'You are already registered for this event.';
  end if;
  if v_current = 'waitlisted' and p_status = 'registered' then
    raise exception 'You are already on the waitlist for this event.';
  end if;

  if p_status = 'not_going' then
    if v_ev.reg_type = 'registration' then
      raise exception 'Cancel your registration instead of un-RSVPing.';
    end if;
    if v_current is null then
      raise exception 'You have not responded to this event yet.';
    end if;
    insert into public.event_rsvps (event_id, user_id, status)
    values (p_event, v_uid, p_status)
    on conflict (event_id, user_id) do update set status = excluded.status;
    return p_status;
  end if;

  if v_ev.reg_eligibility = 'college'
     and (v_ev.college_id is null or v_ev.college_id is distinct from v_my_college) then
    raise exception 'Registration is limited to students of the host college.';
  end if;
  if v_ev.reg_eligibility = 'community'
     and (v_ev.club_id is null or not public.is_club_active_member(v_ev.club_id, v_uid)) then
    raise exception 'Registration is limited to members of the hosting community.';
  end if;

  if p_status = 'registered' then
    if v_ev.reg_type <> 'registration' then
      raise exception 'This event uses RSVP controls instead of registration.';
    end if;
    if v_ev.reg_opens_at is not null and v_ev.reg_opens_at > now() then
      raise exception 'Registration opens soon.';
    end if;
    if v_ev.reg_deadline is not null and v_ev.reg_deadline < now() then
      raise exception 'Registration is closed — the deadline has passed.';
    end if;
    if v_ev.starts_at < now() then
      raise exception 'Registration is closed — the event already started.';
    end if;

    if v_ev.capacity is not null then
      select count(*) into v_seats
      from public.event_rsvps r
      where r.event_id = p_event and r.status = 'registered'
        and r.user_id <> v_uid;
      if v_seats >= v_ev.capacity then
        if not coalesce(v_ev.waitlist, true) then
          raise exception 'The event is full (% of % seats taken).', v_seats, v_ev.capacity;
        end if;
        insert into public.event_rsvps (event_id, user_id, status)
        values (p_event, v_uid, 'waitlisted')
        on conflict (event_id, user_id) do update
          set status = 'waitlisted', created_at = now();
        return 'waitlisted';
      end if;
    end if;

    insert into public.event_rsvps (event_id, user_id, status)
    values (p_event, v_uid, 'registered')
    on conflict (event_id, user_id) do update
      set status = 'registered', created_at = now();
    perform public.notify_member(v_ev.created_by, v_uid, 'event_registered', 'event', p_event);
    return 'registered';
  end if;

  if v_ev.reg_type = 'registration' then
    raise exception 'This event requires registration instead of RSVP.';
  end if;
  if p_status = 'going' and v_ev.capacity is not null then
    select count(*) into v_seats
    from public.event_rsvps r
    where r.event_id = p_event and r.status = 'going'
      and r.user_id <> v_uid;
    if v_seats >= v_ev.capacity then
      raise exception 'The event is full (% of % seats taken).', v_seats, v_ev.capacity;
    end if;
  end if;

  insert into public.event_rsvps (event_id, user_id, status)
  values (p_event, v_uid, p_status)
  on conflict (event_id, user_id) do update
    set status = excluded.status, created_at = now();
  return p_status;
end;
$$;

-- Atomic Event Ticket Reservation (releases expired holds first; prevents overselling via FOR UPDATE)
create or replace function public.reserve_event_ticket_order(
  p_ticket_type_id uuid,
  p_quantity       integer default 1
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_tt public.event_ticket_types%rowtype;
  v_ev public.events%rowtype;
  v_org public.organizations%rowtype;
  v_my_college uuid;
  v_event_seats integer := 0;
  v_qty integer := coalesce(p_quantity, 1);
  v_existing_owned integer := 0;
  v_total_minor bigint;
  v_tord public.event_ticket_orders%rowtype;
  v_ord public.payment_orders%rowtype;
  v_free_code text;
  v_free_token text;
  i integer;
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;
  if v_qty < 1 or v_qty > 20 then
    raise exception 'Select between 1 and 20 tickets.' using errcode = '22023';
  end if;

  select * into v_tt from public.event_ticket_types where id = p_ticket_type_id for update;
  if not found or not v_tt.is_active then
    raise exception 'Ticket tier is unavailable.' using errcode = 'P0002';
  end if;

  perform public.release_expired_ticket_reservations(v_tt.event_id);
  select * into v_tt from public.event_ticket_types where id = p_ticket_type_id for update;
  select * into v_ev from public.events where id = v_tt.event_id for update;

  if not v_ev.published or v_ev.cancelled_at is not null then
    raise exception 'This event is not open for ticket sales.' using errcode = '22023';
  end if;
  if not public.is_event_visible_to(v_ev.id, v_uid) then
    raise exception 'This event is not accessible to your account.' using errcode = '42501';
  end if;
  if v_ev.organization_id is not null then
    select * into v_org from public.organizations where id = v_ev.organization_id;
    if not found or v_org.status <> 'active' or v_org.verification_status <> 'verified' then
      raise exception 'Ticket sales are closed because the host organization is not verified and active.' using errcode = '42501';
    end if;
  end if;

  select p.college_id into v_my_college from public.profiles p where p.id = v_uid;
  if v_ev.reg_eligibility = 'college'
     and (v_ev.college_id is null or v_ev.college_id is distinct from v_my_college) then
    raise exception 'Tickets are limited to students of the host college.' using errcode = '42501';
  end if;
  if v_ev.reg_eligibility = 'community'
     and (v_ev.club_id is null or not public.is_club_active_member(v_ev.club_id, v_uid)) then
    raise exception 'Tickets are limited to members of the hosting community.' using errcode = '42501';
  end if;
  if v_ev.reg_opens_at is not null and v_ev.reg_opens_at > now() then
    raise exception 'Ticket registration has not opened yet.' using errcode = '22023';
  end if;
  if v_ev.reg_deadline is not null and v_ev.reg_deadline < now() then
    raise exception 'Ticket registration deadline has passed.' using errcode = '22023';
  end if;
  if coalesce(v_ev.ends_at, v_ev.starts_at) < now() then
    raise exception 'This event has already ended.' using errcode = '22023';
  end if;
  if v_tt.sale_starts_at is not null and v_tt.sale_starts_at > now() then
    raise exception 'Ticket sales for this tier have not opened yet.' using errcode = '22023';
  end if;
  if v_tt.sale_ends_at is not null and v_tt.sale_ends_at < now() then
    raise exception 'Ticket sales for this tier have closed.' using errcode = '22023';
  end if;

  if v_ev.capacity is not null then
    select coalesce(sum(tt.quantity_sold + tt.quantity_reserved), 0)::int
    into v_event_seats
    from public.event_ticket_types tt
    where tt.event_id = v_ev.id;
    if v_event_seats + v_qty > v_ev.capacity then
      raise exception 'Not enough remaining event capacity.' using errcode = '22023';
    end if;
  end if;

  select coalesce(sum(o.quantity), 0)::int
  into v_existing_owned
  from public.event_ticket_orders o
  where o.ticket_type_id = v_tt.id
    and o.buyer_user_id = v_uid
    and (o.status = 'paid' or (o.status = 'reserved' and o.reserved_until > now()));

  if v_existing_owned + v_qty > v_tt.max_per_user then
    raise exception 'Purchase exceeds the limit of % ticket(s) per user for this tier.', v_tt.max_per_user
      using errcode = '22023';
  end if;

  if v_tt.quantity_total is not null
     and (v_tt.quantity_sold + v_tt.quantity_reserved + v_qty > v_tt.quantity_total) then
    raise exception 'Not enough remaining tickets available.' using errcode = '22023';
  end if;

  v_total_minor := v_tt.price_minor * v_qty;

  insert into public.event_ticket_orders (
    event_id, ticket_type_id, organization_id, buyer_user_id, quantity,
    unit_price_minor, total_minor, currency, status, reserved_until
  )
  values (
    v_ev.id, v_tt.id, v_ev.organization_id, v_uid, v_qty,
    v_tt.price_minor, v_total_minor, v_tt.currency,
    case when v_total_minor = 0 then 'paid' else 'reserved' end,
    now() + interval '15 minutes'
  )
  returning * into v_tord;

  if v_total_minor = 0 then
    update public.event_ticket_types
    set quantity_sold = quantity_sold + v_qty
    where id = v_tt.id;

    for i in 1..v_qty loop
      v_free_code := 'TKT-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10));
      v_free_token := encode(extensions.gen_random_bytes(16), 'hex');
      insert into public.event_tickets (
        ticket_code, qr_token, order_id, event_id, ticket_type_id, organization_id, holder_user_id, status
      )
      values (
        v_free_code, v_free_token, v_tord.id, v_ev.id, v_tt.id, v_ev.organization_id, v_uid, 'valid'
      );
    end loop;

    insert into public.event_rsvps (event_id, user_id, status)
    values (v_ev.id, v_uid, 'registered')
    on conflict (event_id, user_id) do update set status = 'registered', created_at = now();

    return jsonb_build_object('ticket_order', to_jsonb(v_tord), 'order', null, 'free_issued', true);
  end if;

  update public.event_ticket_types
  set quantity_reserved = quantity_reserved + v_qty
  where id = v_tt.id;

  insert into public.payment_orders (
    order_number, payer_user_id, organization_id, order_kind, target_id,
    amount_minor, currency, status, expires_at, metadata
  )
  values (
    'ORD-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8)),
    v_uid, v_ev.organization_id, 'event_ticket', v_tord.id,
    v_total_minor, v_tt.currency, 'created', v_tord.reserved_until,
    jsonb_build_object(
      'event_id', v_ev.id,
      'event_title', v_ev.title,
      'ticket_type', v_tt.name,
      'quantity', v_qty,
      'line_summary', v_ev.title || ' — ' || v_tt.name || ' x' || v_qty
    )
  )
  returning * into v_ord;

  update public.event_ticket_orders set payment_order_id = v_ord.id where id = v_tord.id;
  return jsonb_build_object('ticket_order', to_jsonb(v_tord), 'order', to_jsonb(v_ord), 'free_issued', false);
end;
$$;

create or replace function public.check_in_event_ticket(
  p_event_id           uuid,
  p_ticket_code_or_qr  text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_key text := btrim(coalesce(p_ticket_code_or_qr, ''));
  v_ev public.events%rowtype;
  v_tkt public.event_tickets%rowtype;
  v_holder record;
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;
  select * into v_ev from public.events where id = p_event_id;
  if not found then
    raise exception 'Event not found.' using errcode = 'P0002';
  end if;

  if v_ev.organization_id is not null then
    if not public.can_manage_org_events(v_ev.organization_id, v_uid) then
      raise exception 'Only authorized event managers can validate check-in tickets.' using errcode = '42501';
    end if;
  elsif v_ev.created_by <> v_uid then
    raise exception 'Only the event organizer can validate check-in tickets.' using errcode = '42501';
  end if;

  select * into v_tkt
  from public.event_tickets t
  where t.event_id = p_event_id
    and (upper(t.ticket_code) = upper(v_key) or t.qr_token = v_key)
  for update;

  if not found then
    raise exception 'Ticket code or QR token is invalid for this event.' using errcode = 'P0002';
  end if;
  if v_tkt.status in ('cancelled', 'refunded') then
    raise exception 'This ticket was cancelled or refunded and cannot be checked in.' using errcode = '22023';
  end if;
  if v_tkt.status = 'checked_in' or v_tkt.checked_in_at is not null then
    raise exception 'Ticket already checked in at %.', to_char(v_tkt.checked_in_at, 'YYYY-MM-DD HH24:MI')
      using errcode = '23505';
  end if;

  update public.event_tickets
  set status = 'checked_in',
      checked_in_at = now(),
      checked_in_by = v_uid
  where id = v_tkt.id
  returning * into v_tkt;

  update public.event_rsvps
  set attendance_status = 'attended'
  where event_id = p_event_id and user_id = v_tkt.holder_user_id;

  select display_name as full_name, username into v_holder from public.profiles where id = v_tkt.holder_user_id;

  return jsonb_build_object(
    'checked_in', true,
    'ticket', to_jsonb(v_tkt),
    'holder_name', v_holder.full_name,
    'holder_username', v_holder.username
  );
end;
$$;

create or replace function public.list_my_event_tickets()
returns table (
  id             uuid,
  ticket_code    text,
  qr_token       text,
  order_id       uuid,
  event_id       uuid,
  event_slug     text,
  event_title    text,
  starts_at      timestamptz,
  venue          text,
  tier_name      text,
  price_minor    bigint,
  status         text,
  checked_in_at  timestamptz,
  issued_at      timestamptz,
  payment_order_id uuid
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    t.id, t.ticket_code, t.qr_token, t.order_id, t.event_id,
    e.slug as event_slug, e.title as event_title, e.starts_at, e.venue,
    tt.name as tier_name, o.unit_price_minor as price_minor,
    t.status, t.checked_in_at, t.issued_at, o.payment_order_id
  from public.event_tickets t
  join public.events e on e.id = t.event_id
  join public.event_ticket_types tt on tt.id = t.ticket_type_id
  join public.event_ticket_orders o on o.id = t.order_id
  where t.holder_user_id = auth.uid()
  order by t.issued_at desc;
$$;

-- ---------------------------------------------------------------------------
-- 11. Paid Ad Campaign Checkout Intent
-- ---------------------------------------------------------------------------
create or replace function public.start_paid_campaign_order(
  p_campaign_id  uuid,
  p_org_id       uuid,
  p_budget_minor bigint
)
returns public.payment_orders
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_camp public.ad_campaigns%rowtype;
  v_ord public.payment_orders%rowtype;
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;
  if not public.is_org_admin(p_org_id) then
    raise exception 'Only organization owners or admins can fund campaigns.' using errcode = '42501';
  end if;
  if p_budget_minor < 10000 or p_budget_minor > 500000000 then
    raise exception 'Campaign budget must be between ₹100 and ₹50,00,000.' using errcode = '22023';
  end if;

  select * into v_camp from public.ad_campaigns where id = p_campaign_id for update;
  if not found or (v_camp.owner_profile_id <> v_uid and v_camp.organization_id is distinct from p_org_id) then
    raise exception 'Campaign not found for this organization.' using errcode = 'P0002';
  end if;

  update public.ad_campaigns
  set organization_id = p_org_id,
      billing_mode = 'paid_campaign',
      payment_status = 'pending_payment',
      budget_minor = p_budget_minor,
      budget = round((p_budget_minor::numeric / 100.0), 2)
  where id = p_campaign_id;

  insert into public.payment_orders (
    order_number, payer_user_id, organization_id, order_kind, target_id,
    amount_minor, currency, status, metadata
  )
  values (
    'ORD-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8)),
    v_uid, p_org_id, 'ad_campaign', p_campaign_id, p_budget_minor, 'INR', 'created',
    jsonb_build_object(
      'campaign_id', p_campaign_id,
      'campaign_name', v_camp.name,
      'line_summary', 'Sponsored Campaign Budget — ' || v_camp.name
    )
  )
  returning * into v_ord;

  update public.ad_campaigns set payment_order_id = v_ord.id where id = p_campaign_id;
  return v_ord;
end;
$$;

-- ---------------------------------------------------------------------------
-- 12. Refunds Request & Staff Execution / Commission Admin RPCs
-- ---------------------------------------------------------------------------
create or replace function public.request_payment_refund(
  p_payment_order_id uuid,
  p_amount_minor     bigint default null,
  p_reason           text default ''
)
returns public.payment_refunds
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_ord public.payment_orders%rowtype;
  v_already_refunded bigint := 0;
  v_req_amount bigint;
  v_clean_reason text := btrim(coalesce(p_reason, ''));
  v_ref public.payment_refunds%rowtype;
begin
  if v_uid is null or not public.account_can_write(v_uid) then
    raise exception 'Unauthorized.' using errcode = '42501';
  end if;
  if char_length(v_clean_reason) not between 3 and 500 then
    raise exception 'Provide a refund reason (3–500 characters).' using errcode = '22023';
  end if;

  select * into v_ord from public.payment_orders where id = p_payment_order_id for update;
  if not found then
    raise exception 'Payment order not found.' using errcode = 'P0002';
  end if;

  -- Strictly disallow cross-organization refund requests
  if v_ord.payer_user_id <> v_uid
     and not (v_ord.organization_id is not null and public.is_org_admin(v_ord.organization_id))
     and not public.can_access_staff_finance('finance.refund') then
    raise exception 'Unauthorized to request a refund for this payment.' using errcode = '42501';
  end if;

  if v_ord.status not in ('captured', 'partially_refunded') then
    raise exception 'Only captured payments can be refunded.' using errcode = '22023';
  end if;

  select coalesce(sum(r.amount_minor), 0)::bigint
  into v_already_refunded
  from public.payment_refunds r
  where r.payment_order_id = p_payment_order_id and r.status in ('requested', 'approved', 'processing', 'processed');

  v_req_amount := coalesce(p_amount_minor, v_ord.amount_minor - v_already_refunded);
  if v_req_amount <= 0 or v_already_refunded + v_req_amount > v_ord.amount_minor then
    raise exception 'Refund amount exceeds remaining refundable balance.' using errcode = '22023';
  end if;

  insert into public.payment_refunds (
    payment_order_id, organization_id, requested_by, refund_type, amount_minor, currency, reason, status
  )
  values (
    v_ord.id, v_ord.organization_id, v_uid,
    case when v_req_amount < v_ord.amount_minor then 'partial' else 'full' end,
    v_req_amount, v_ord.currency, v_clean_reason, 'requested'
  )
  returning * into v_ref;

  return v_ref;
end;
$$;

-- Staff Admin Controls (gated by can_access_staff_finance + audited!)
create or replace function public.staff_review_opportunity_promotion(
  p_promotion_id uuid,
  p_approve      boolean,
  p_note         text default null
)
returns public.opportunity_promotions
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_promo public.opportunity_promotions%rowtype;
begin
  if not public.can_access_staff_finance('finance.manage') then
    raise exception 'Staff finance.manage scope required.' using errcode = '42501';
  end if;

  select * into v_promo from public.opportunity_promotions where id = p_promotion_id for update;
  if not found or v_promo.status not in ('pending_review', 'active') then
    raise exception 'Promotion record not found or awaiting payment.' using errcode = 'P0002';
  end if;

  update public.opportunity_promotions
  set status = case when p_approve then 'active' else 'rejected' end,
      starts_at = case when p_approve then coalesce(starts_at, now()) else starts_at end,
      ends_at = case when p_approve then coalesce(ends_at, now() + make_interval(days => v_promo.duration_days)) else ends_at end,
      review_note = nullif(btrim(coalesce(p_note, '')), ''),
      reviewed_by = v_uid,
      reviewed_at = now()
  where id = p_promotion_id
  returning * into v_promo;

  perform public.log_staff_action(
    case when p_approve then 'promotion.approved' else 'promotion.rejected' end,
    'opportunity_promotion', p_promotion_id,
    jsonb_build_object('note', p_note, 'opportunity_id', v_promo.opportunity_id)
  );
  return v_promo;
end;
$$;

create or replace function public.staff_update_commission_rule(
  p_stream_key            text,
  p_commission_bps        integer,
  p_provider_fee_bps      integer,
  p_fixed_fee_minor       bigint,
  p_base_unit_price_minor bigint
)
returns public.monetization_commission_rules
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_row public.monetization_commission_rules%rowtype;
begin
  if not public.can_access_staff_finance('finance.config') then
    raise exception 'Staff finance.config scope required.' using errcode = '42501';
  end if;
  update public.monetization_commission_rules
  set commission_bps = p_commission_bps,
      provider_fee_bps = p_provider_fee_bps,
      fixed_fee_minor = p_fixed_fee_minor,
      base_unit_price_minor = p_base_unit_price_minor,
      updated_by = v_uid,
      updated_at = now()
  where stream_key = p_stream_key
  returning * into v_row;
  if not found then
    raise exception 'Commission stream not found.' using errcode = 'P0002';
  end if;
  perform public.log_staff_action(
    'finance.commission_updated', 'commission_rule', null,
    jsonb_build_object('stream_key', p_stream_key, 'commission_bps', p_commission_bps)
  );
  return v_row;
end;
$$;

create or replace function public.staff_finance_overview()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_orders jsonb;
  v_refunds jsonb;
  v_promos jsonb;
  v_subs jsonb;
begin
  if not public.can_access_staff_finance('finance.read') then
    raise exception 'Staff finance scope required.' using errcode = '42501';
  end if;

  select coalesce(jsonb_agg(to_jsonb(o)), '[]'::jsonb) into v_orders
  from (select * from public.payment_orders order by created_at desc limit 40) o;

  select coalesce(jsonb_agg(to_jsonb(r)), '[]'::jsonb) into v_refunds
  from (select * from public.payment_refunds order by created_at desc limit 40) r;

  select coalesce(jsonb_agg(to_jsonb(p)), '[]'::jsonb) into v_promos
  from (
    select pr.*, op.title as opportunity_title, org.name as organization_name
    from public.opportunity_promotions pr
    join public.opportunities op on op.id = pr.opportunity_id
    join public.organizations org on org.id = pr.organization_id
    order by pr.created_at desc limit 40
  ) p;

  select coalesce(jsonb_agg(to_jsonb(s)), '[]'::jsonb) into v_subs
  from (
    select sub.*, org.name as organization_name
    from public.organization_subscriptions sub
    join public.organizations org on org.id = sub.organization_id
    order by sub.updated_at desc limit 40
  ) s;

  return jsonb_build_object(
    'orders', v_orders,
    'refunds', v_refunds,
    'promotions', v_promos,
    'subscriptions', v_subs
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 13. Service-Role Payment Provider Reconciliation RPCs (Zero client execute!)
-- ---------------------------------------------------------------------------
create or replace function public.service_attach_provider_order(
  p_order_id          uuid,
  p_provider          text,
  p_provider_order_id text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.payment_orders
  set provider = p_provider,
      provider_order_id = p_provider_order_id,
      status = case when status = 'created' then 'pending' else status end
  where id = p_order_id and status in ('created', 'pending');

  insert into public.payment_transactions (
    payment_order_id, provider, event_type, status, amount_minor, currency
  )
  select o.id, p_provider, 'provider_order_attached', o.status, o.amount_minor, o.currency
  from public.payment_orders o where o.id = p_order_id;
end;
$$;

create or replace function public.service_verify_checkout_payment(
  p_order_id            uuid,
  p_provider            text,
  p_provider_order_id   text,
  p_provider_payment_id text,
  p_amount_minor        bigint,
  p_payload             jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ord public.payment_orders%rowtype;
begin
  select * into v_ord from public.payment_orders where id = p_order_id for update;
  if not found then
    return jsonb_build_object('applied', false, 'reason', 'order_not_found');
  end if;
  if v_ord.provider_order_id is distinct from p_provider_order_id then
    return jsonb_build_object('applied', false, 'reason', 'provider_order_mismatch');
  end if;
  if p_amount_minor <> v_ord.amount_minor then
    return jsonb_build_object('applied', false, 'reason', 'amount_mismatch');
  end if;

  insert into public.payment_transactions (
    payment_order_id, provider, provider_event_id, provider_payment_id,
    event_type, status, amount_minor, currency, signature_verified, payload
  )
  values (
    v_ord.id, p_provider, p_provider_payment_id, p_provider_payment_id,
    'checkout_verified', v_ord.status, p_amount_minor, v_ord.currency, true, coalesce(p_payload, '{}'::jsonb)
  );

  return public._record_order_settlement(v_ord.id, p_provider_payment_id, p_provider_payment_id, null);
end;
$$;

create or replace function public.staff_reject_payment_refund(
  p_refund_id uuid,
  p_reason    text
)
returns public.payment_refunds
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_ref public.payment_refunds%rowtype;
begin
  if not public.can_access_staff_finance('finance.refund') then
    raise exception 'Staff finance.refund scope required.' using errcode = '42501';
  end if;
  update public.payment_refunds
  set status = 'rejected',
      failure_reason = left(btrim(coalesce(p_reason, 'Rejected by finance team')), 400),
      reviewed_by = v_uid,
      reviewed_at = now()
  where id = p_refund_id and status in ('requested', 'failed')
  returning * into v_ref;
  if not found then
    raise exception 'Refund request not found or already finalized.' using errcode = 'P0002';
  end if;
  perform public.log_staff_action('finance.refund_rejected', 'payment_refund', p_refund_id, jsonb_build_object('reason', p_reason));
  return v_ref;
end;
$$;

create or replace function public.service_claim_refund_processing(
  p_refund_id    uuid,
  p_reviewer_uid uuid default null
)
returns public.payment_refunds
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ref public.payment_refunds%rowtype;
begin
  select * into v_ref from public.payment_refunds where id = p_refund_id for update;
  if not found then
    raise exception 'Refund record not found.' using errcode = 'P0002';
  end if;
  if v_ref.status not in ('requested', 'approved', 'failed') then
    raise exception 'Refund cannot be claimed in state %.', v_ref.status using errcode = '23505';
  end if;
  update public.payment_refunds
  set status = 'processing',
      reviewed_by = coalesce(p_reviewer_uid, reviewed_by),
      reviewed_at = coalesce(reviewed_at, now())
  where id = p_refund_id
  returning * into v_ref;
  return v_ref;
end;
$$;

create or replace function public.service_process_payment_webhook(
  p_provider            text,
  p_event_id            text,
  p_event_type          text,
  p_provider_order_id   text,
  p_provider_payment_id text,
  p_amount_minor        bigint default null,
  p_signature_verified  boolean default false,
  p_payload             jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ord public.payment_orders%rowtype;
  v_existing_ev public.payment_webhook_events%rowtype;
  v_res jsonb;
  v_ref public.payment_refunds%rowtype;
  v_disp public.payment_disputes%rowtype;
  v_parent_ledger public.financial_ledger_entries%rowtype;
  v_prov_ref_id text;
  v_prov_disp_id text;
  v_disp_reason text;
  v_disp_amount bigint;
  v_disp_due timestamptz;
begin
  select * into v_existing_ev
  from public.payment_webhook_events
  where provider = p_provider and event_id = p_event_id;
  if found and v_existing_ev.processing_status = 'processed' then
    return jsonb_build_object('applied', false, 'reason', 'duplicate_webhook_event');
  end if;

  insert into public.payment_webhook_events (
    provider, event_id, event_type, provider_order_id, processing_status, payload
  )
  values (
    p_provider, p_event_id, p_event_type, p_provider_order_id, 'received', coalesce(p_payload, '{}'::jsonb)
  )
  on conflict (provider, event_id) do update
    set attempts = public.payment_webhook_events.attempts + 1;

  if not p_signature_verified then
    update public.payment_webhook_events
    set processing_status = 'failed', last_error = 'Invalid webhook signature'
    where provider = p_provider and event_id = p_event_id;
    return jsonb_build_object('applied', false, 'reason', 'invalid_signature');
  end if;

  if nullif(btrim(coalesce(p_provider_order_id, '')), '') is not null then
    select * into v_ord
    from public.payment_orders
    where provider = p_provider and provider_order_id = p_provider_order_id
    for update;
  end if;
  if not found and nullif(btrim(coalesce(p_provider_payment_id, '')), '') is not null then
    select * into v_ord
    from public.payment_orders
    where provider = p_provider and provider_payment_id = p_provider_payment_id
    for update;
  end if;

  if not found then
    update public.payment_webhook_events
    set processing_status = 'failed', last_error = 'Matching payment order not found'
    where provider = p_provider and event_id = p_event_id;
    return jsonb_build_object('applied', false, 'reason', 'order_not_found');
  end if;

  insert into public.payment_transactions (
    payment_order_id, provider, provider_event_id, provider_payment_id,
    event_type, status, amount_minor, currency, signature_verified, payload
  )
  values (
    v_ord.id, p_provider, p_event_id, p_provider_payment_id,
    p_event_type, v_ord.status, coalesce(p_amount_minor, v_ord.amount_minor), v_ord.currency, p_signature_verified, coalesce(p_payload, '{}'::jsonb)
  );

  if p_event_type in ('payment.captured', 'order.paid') then
    if coalesce(p_amount_minor, v_ord.amount_minor) <> v_ord.amount_minor then
      update public.payment_webhook_events
      set processing_status = 'failed', last_error = 'Captured amount mismatch'
      where provider = p_provider and event_id = p_event_id;
      return jsonb_build_object('applied', false, 'reason', 'amount_mismatch');
    end if;
    v_res := public._record_order_settlement(v_ord.id, p_provider_payment_id, p_event_id, null);
    update public.payment_webhook_events
    set processing_status = case when coalesce((v_res->>'applied')::boolean, false) then 'processed' else 'ignored_duplicate' end,
        processed_at = now()
    where provider = p_provider and event_id = p_event_id;
    return v_res;

  elsif p_event_type = 'payment.failed' then
    -- Out-of-order guard: NEVER downgrade an already captured or refunded order
    if v_ord.status in ('captured', 'refunded', 'partially_refunded') then
      update public.payment_webhook_events
      set processing_status = 'ignored_out_of_order', processed_at = now()
      where provider = p_provider and event_id = p_event_id;
      return jsonb_build_object('applied', false, 'reason', 'out_of_order_failure_ignored');
    end if;
    update public.payment_orders set status = 'failed' where id = v_ord.id;
    if v_ord.order_kind = 'event_ticket' then
      perform public.release_expired_ticket_reservations(null);
    end if;
    update public.payment_webhook_events set processing_status = 'processed', processed_at = now()
    where provider = p_provider and event_id = p_event_id;
    return jsonb_build_object('applied', true, 'status', 'failed');

  elsif p_event_type in ('refund.processed', 'refund.failed') then
    v_prov_ref_id := nullif(btrim(coalesce(p_payload->'payload'->'refund'->'entity'->>'id', '')), '');
    select * into v_ref
    from public.payment_refunds r
    where r.payment_order_id = v_ord.id
      and (
        (v_prov_ref_id is not null and r.provider_refund_id = v_prov_ref_id)
        or r.status in ('processing', 'requested', 'approved')
      )
    order by r.created_at desc
    limit 1
    for update;

    if found and v_ref.status <> 'processed' then
      perform public.service_finalize_refund(
        v_ref.id,
        coalesce(v_prov_ref_id, v_ref.provider_refund_id),
        p_event_type = 'refund.processed',
        case when p_event_type = 'refund.failed' then 'Provider webhook reported refund failure' else null end,
        null
      );
    end if;
    update public.payment_webhook_events set processing_status = 'processed', processed_at = now()
    where provider = p_provider and event_id = p_event_id;
    return jsonb_build_object('applied', true, 'event_type', p_event_type);

  elsif p_event_type in ('payment.dispute.created', 'payment.dispute.won', 'payment.dispute.lost', 'payment.dispute.closed') then
    v_prov_disp_id := nullif(btrim(coalesce(p_payload->'payload'->'dispute'->'entity'->>'id', '')), '');
    v_disp_reason := left(coalesce(p_payload->'payload'->'dispute'->'entity'->>'reason_code', 'provider_dispute'), 200);
    v_disp_amount := greatest(1, coalesce(
      nullif(p_payload->'payload'->'dispute'->'entity'->>'amount', '')::bigint,
      p_amount_minor,
      v_ord.amount_minor
    ));
    v_disp_due := case
      when (p_payload->'payload'->'dispute'->'entity'->>'respond_by') ~ '^\d+$'
        then to_timestamp((p_payload->'payload'->'dispute'->'entity'->>'respond_by')::bigint)
      else null
    end;

    if v_prov_disp_id is not null then
      insert into public.payment_disputes (
        payment_order_id, organization_id, provider_dispute_id, reason, amount_minor, currency, status, evidence_due_at, resolved_at
      )
      values (
        v_ord.id,
        v_ord.organization_id,
        v_prov_disp_id,
        v_disp_reason,
        v_disp_amount,
        v_ord.currency,
        case
          when p_event_type = 'payment.dispute.won' then 'won'
          when p_event_type = 'payment.dispute.lost' then 'lost'
          when p_event_type = 'payment.dispute.closed' then 'closed'
          else 'open'
        end,
        v_disp_due,
        case when p_event_type in ('payment.dispute.won', 'payment.dispute.lost', 'payment.dispute.closed') then now() else null end
      )
      on conflict (provider_dispute_id) do update
        set status = excluded.status,
            resolved_at = coalesce(excluded.resolved_at, public.payment_disputes.resolved_at),
            updated_at = now()
      returning * into v_disp;

      select * into v_parent_ledger
      from public.financial_ledger_entries
      where payment_order_id = v_ord.id and entry_kind = 'charge'
      order by created_at asc limit 1;

      if p_event_type = 'payment.dispute.created' then
        insert into public.financial_ledger_entries (
          parent_entry_id, payment_order_id, organization_id, stream_key, entry_kind,
          gross_amount_minor, org_payable_minor, net_settlement_minor, currency, transaction_ref, settlement_status, notes
        )
        values (
          v_parent_ledger.id, v_ord.id, v_ord.organization_id, v_ord.order_kind, 'dispute_hold',
          -v_disp_amount, -v_disp_amount, -v_disp_amount, v_ord.currency, v_prov_disp_id, 'disputed', v_disp_reason
        );
      elsif p_event_type = 'payment.dispute.won' then
        insert into public.financial_ledger_entries (
          parent_entry_id, payment_order_id, organization_id, stream_key, entry_kind,
          gross_amount_minor, org_payable_minor, net_settlement_minor, currency, transaction_ref, settlement_status, notes
        )
        values (
          v_parent_ledger.id, v_ord.id, v_ord.organization_id, v_ord.order_kind, 'dispute_release',
          v_disp_amount, v_disp_amount, v_disp_amount, v_ord.currency, v_prov_disp_id, 'eligible', 'Dispute won'
        );
      end if;
    end if;

    update public.payment_webhook_events set processing_status = 'processed', processed_at = now()
    where provider = p_provider and event_id = p_event_id;
    return jsonb_build_object('applied', true, 'event_type', p_event_type, 'dispute_id', v_prov_disp_id);
  end if;

  update public.payment_webhook_events set processing_status = 'processed', processed_at = now()
  where provider = p_provider and event_id = p_event_id;
  return jsonb_build_object('applied', true, 'event_type', p_event_type);
end;
$$;

create or replace function public.service_finalize_refund(
  p_refund_id          uuid,
  p_provider_refund_id text,
  p_success            boolean,
  p_failure_reason     text default null,
  p_reviewer_uid       uuid default null
)
returns public.payment_refunds
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ref public.payment_refunds%rowtype;
  v_ord public.payment_orders%rowtype;
  v_parent_ledger public.financial_ledger_entries%rowtype;
  v_total_refunded bigint;
begin
  select * into v_ref from public.payment_refunds where id = p_refund_id for update;
  if not found then
    raise exception 'Refund record not found.' using errcode = 'P0002';
  end if;

  if not p_success then
    update public.payment_refunds
    set status = 'failed',
        failure_reason = left(coalesce(p_failure_reason, 'Provider refund failed'), 400),
        retry_count = retry_count + 1,
        reviewed_by = coalesce(p_reviewer_uid, reviewed_by),
        reviewed_at = coalesce(reviewed_at, now())
    where id = p_refund_id
    returning * into v_ref;
    return v_ref;
  end if;

  update public.payment_refunds
  set status = 'processed',
      provider_refund_id = p_provider_refund_id,
      failure_reason = null,
      reviewed_by = coalesce(p_reviewer_uid, reviewed_by),
      reviewed_at = coalesce(reviewed_at, now()),
      processed_at = now()
  where id = p_refund_id
  returning * into v_ref;

  select * into v_ord from public.payment_orders where id = v_ref.payment_order_id for update;
  select coalesce(sum(amount_minor), 0)::bigint into v_total_refunded
  from public.payment_refunds
  where payment_order_id = v_ord.id and status = 'processed';

  update public.payment_orders
  set status = case when v_total_refunded >= v_ord.amount_minor then 'refunded' else 'partially_refunded' end
  where id = v_ord.id;

  -- Immutable reversal ledger entry
  select * into v_parent_ledger
  from public.financial_ledger_entries
  where payment_order_id = v_ord.id and entry_kind = 'charge'
  order by created_at asc limit 1;

  insert into public.financial_ledger_entries (
    parent_entry_id, payment_order_id, organization_id, stream_key, entry_kind,
    gross_amount_minor, provider_fee_minor, platform_commission_minor, org_payable_minor,
    refund_amount_minor, net_settlement_minor, currency, transaction_ref, settlement_status
  )
  values (
    v_parent_ledger.id, v_ord.id, v_ord.organization_id, v_ord.order_kind, 'refund_reversal',
    -v_ref.amount_minor, 0, 0, 0, v_ref.amount_minor, -v_ref.amount_minor,
    v_ord.currency, coalesce(p_provider_refund_id, 'REF-' || v_ref.id::text), 'reversed'
  );

  if v_ord.order_kind = 'event_ticket' and v_total_refunded >= v_ord.amount_minor then
    update public.event_ticket_orders set status = 'refunded' where id = v_ord.target_id;
    update public.event_tickets set status = 'refunded' where order_id = v_ord.target_id;
  elsif v_ord.order_kind = 'job_promotion' then
    update public.opportunity_promotions set status = 'cancelled' where id = v_ord.target_id;
  elsif v_ord.order_kind = 'ad_campaign' then
    update public.ad_campaigns set payment_status = 'refunded', status = 'paused' where id = v_ord.target_id;
  end if;

  return v_ref;
end;
$$;

-- ---------------------------------------------------------------------------
-- 14. Explicit Grants & Revokes
-- ---------------------------------------------------------------------------
revoke all on function public.get_org_subscription_entitlements(uuid) from public, anon;
revoke all on function public.release_expired_ticket_reservations(uuid) from public, anon;
revoke all on function public.start_subscription_order(uuid, text, text) from public, anon;
revoke all on function public.cancel_org_subscription(uuid) from public, anon;
revoke all on function public.request_opportunity_promotion(uuid, text, integer) from public, anon;
revoke all on function public.list_active_opportunity_promotions() from public;
revoke all on function public.upsert_event_ticket_type(uuid, uuid, text, text, bigint, integer, integer, timestamptz, timestamptz, boolean) from public, anon;
revoke all on function public.reserve_event_ticket_order(uuid, integer) from public, anon;
revoke all on function public.check_in_event_ticket(uuid, text) from public, anon;
revoke all on function public.list_my_event_tickets() from public, anon;
revoke all on function public.start_paid_campaign_order(uuid, uuid, bigint) from public, anon;
revoke all on function public.request_payment_refund(uuid, bigint, text) from public, anon;
revoke all on function public.staff_review_opportunity_promotion(uuid, boolean, text) from public, anon;
revoke all on function public.staff_update_commission_rule(text, integer, integer, bigint, bigint) from public, anon;
revoke all on function public.staff_finance_overview() from public, anon;
revoke all on function public.staff_reject_payment_refund(uuid, text) from public, anon;

revoke all on function public.service_attach_provider_order(uuid, text, text) from public, anon, authenticated;
revoke all on function public.service_verify_checkout_payment(uuid, text, text, text, bigint, jsonb) from public, anon, authenticated;
revoke all on function public.service_claim_refund_processing(uuid, uuid) from public, anon, authenticated;
revoke all on function public.service_process_payment_webhook(text, text, text, text, text, bigint, boolean, jsonb) from public, anon, authenticated;
revoke all on function public.service_finalize_refund(uuid, text, boolean, text, uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 13b. Server-side Subscription Plan Entitlement Enforcement Triggers
-- ---------------------------------------------------------------------------
create or replace function public.enforce_org_subscription_entitlements()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
  v_plan_id text := 'free';
  v_sub public.organization_subscriptions%rowtype;
  v_plan public.subscription_plans%rowtype;
  v_count integer;
begin
  -- Platform administrators / service-role seeding bypass quota guard safely
  if auth.uid() is null or public.is_admin() then
    return new;
  end if;

  if tg_table_name = 'opportunities' then
    if new.organization_id is null or new.publication_status not in ('published', 'paused') then
      return new;
    end if;
    if tg_op = 'UPDATE' and old.publication_status in ('published', 'paused') and new.organization_id = old.organization_id then
      return new;
    end if;
    v_org_id := new.organization_id;
  elsif tg_table_name = 'events' then
    if new.organization_id is null or not new.published or new.cancelled_at is not null then
      return new;
    end if;
    if tg_op = 'UPDATE' and old.published and old.cancelled_at is null and new.organization_id = old.organization_id then
      return new;
    end if;
    v_org_id := new.organization_id;
  elsif tg_table_name = 'organization_members' then
    if new.status <> 'active' then
      return new;
    end if;
    if tg_op = 'UPDATE' and old.status = 'active' and new.org_id = old.org_id then
      return new;
    end if;
    v_org_id := new.org_id;
  else
    return new;
  end if;

  select * into v_sub from public.organization_subscriptions where organization_id = v_org_id;
  if found and v_sub.status in ('trialing', 'active', 'past_due') then
    if v_sub.current_period_end is null or v_sub.current_period_end > now()
       or (v_sub.grace_until is not null and v_sub.grace_until > now()) then
      v_plan_id := v_sub.plan_id;
    end if;
  end if;

  select * into v_plan from public.subscription_plans where id = v_plan_id;
  if not found then
    return new;
  end if;

  if tg_table_name = 'opportunities' then
    select count(*)::int into v_count
    from public.opportunities o
    where o.organization_id = v_org_id
      and o.id <> new.id
      and o.publication_status in ('published', 'paused');
    if v_count >= v_plan.max_active_jobs then
      raise exception 'Active job posting limit (% on %) reached. Upgrade your plan in Org Billing to publish more.', v_plan.max_active_jobs, v_plan.name
        using errcode = '42501';
    end if;
  elsif tg_table_name = 'events' then
    select count(*)::int into v_count
    from public.events e
    where e.organization_id = v_org_id
      and e.id <> new.id
      and e.published = true
      and e.cancelled_at is null;
    if v_count >= v_plan.max_active_events then
      raise exception 'Active official event limit (% on %) reached. Upgrade your plan in Org Billing to publish more.', v_plan.max_active_events, v_plan.name
        using errcode = '42501';
    end if;
  elsif tg_table_name = 'organization_members' then
    select count(*)::int into v_count
    from public.organization_members m
    where m.org_id = v_org_id
      and m.id <> new.id
      and m.status = 'active';
    if v_count >= v_plan.max_team_members then
      raise exception 'Team member limit (% on %) reached. Upgrade your plan in Org Billing to add more collaborators.', v_plan.max_team_members, v_plan.name
        using errcode = '42501';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_opportunities_plan_entitlements on public.opportunities;
create trigger trg_opportunities_plan_entitlements
  before insert or update on public.opportunities
  for each row execute function public.enforce_org_subscription_entitlements();

drop trigger if exists trg_events_plan_entitlements on public.events;
create trigger trg_events_plan_entitlements
  before insert or update on public.events
  for each row execute function public.enforce_org_subscription_entitlements();

drop trigger if exists trg_org_members_plan_entitlements on public.organization_members;
create trigger trg_org_members_plan_entitlements
  before insert or update on public.organization_members
  for each row execute function public.enforce_org_subscription_entitlements();

grant execute on function public.get_org_subscription_entitlements(uuid) to authenticated;
grant execute on function public.release_expired_ticket_reservations(uuid) to authenticated, service_role;
grant execute on function public.start_subscription_order(uuid, text, text) to authenticated;
grant execute on function public.cancel_org_subscription(uuid) to authenticated;
grant execute on function public.request_opportunity_promotion(uuid, text, integer) to authenticated;
grant execute on function public.list_active_opportunity_promotions() to anon, authenticated;
grant execute on function public.upsert_event_ticket_type(uuid, uuid, text, text, bigint, integer, integer, timestamptz, timestamptz, boolean) to authenticated;
grant execute on function public.reserve_event_ticket_order(uuid, integer) to authenticated;
grant execute on function public.check_in_event_ticket(uuid, text) to authenticated;
grant execute on function public.list_my_event_tickets() to authenticated;
grant execute on function public.start_paid_campaign_order(uuid, uuid, bigint) to authenticated;
grant execute on function public.request_payment_refund(uuid, bigint, text) to authenticated;
grant execute on function public.staff_review_opportunity_promotion(uuid, boolean, text) to authenticated;
grant execute on function public.staff_update_commission_rule(text, integer, integer, bigint, bigint) to authenticated;
grant execute on function public.staff_finance_overview() to authenticated;
grant execute on function public.staff_reject_payment_refund(uuid, text) to authenticated;

grant execute on function public.service_attach_provider_order(uuid, text, text) to service_role;
grant execute on function public.service_verify_checkout_payment(uuid, text, text, text, bigint, jsonb) to service_role;
grant execute on function public.service_claim_refund_processing(uuid, uuid) to service_role;
grant execute on function public.service_process_payment_webhook(text, text, text, text, text, bigint, boolean, jsonb) to service_role;
grant execute on function public.service_finalize_refund(uuid, text, boolean, text, uuid) to service_role;

commit;
