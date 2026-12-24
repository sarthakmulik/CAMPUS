import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import * as React from 'react'
import { createElement } from 'react'
// @ts-expect-error react-dom/server.browser shares renderToStaticMarkup signature
import { renderToStaticMarkup as renderHtml } from 'react-dom/server.browser'

;(globalThis as { React?: unknown }).React = React

import {
  canManageOrgEvents,
  canPublishOrgEvents,
  ORG_ROLE_LABELS,
  type Organization,
} from './organizations'
import { registrationState } from '../components/Events'
import { OrgEventsPanel } from '../components/organizations/OrgEventsPanel'
import type { EventSummary } from './events'

const ROOT = process.cwd()
const MIGRATION_0116 = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/0116_organizations_foundation.sql'),
  'utf8',
)
const MIGRATION_0119 = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/0119_hybrid_events_and_orgs.sql'),
  'utf8',
)

function makeOrg(overrides: Partial<Organization> = {}): Organization {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'COEP Technological University',
    slug: 'coep-tech',
    org_type: 'institution',
    description: 'Official campus institute workspace.',
    logo_url: null,
    cover_url: null,
    website_url: 'https://coep.example.edu',
    contact_email: 'events@coep.example.edu',
    parent_org_id: null,
    parent_org_name: null,
    college_id: '22222222-2222-4222-8222-222222222222',
    college_name: 'COEP',
    department_id: null,
    linked_club_id: null,
    linked_brand_id: null,
    verification_status: 'verified',
    verified_at: '2026-12-22T12:00:00Z',
    status: 'active',
    created_by: '33333333-3333-4333-8333-333333333333',
    created_at: '2026-12-22T10:00:00Z',
    updated_at: '2026-12-22T10:00:00Z',
    my_role: 'event_manager',
    my_status: 'active',
    member_count: 5,
    ...overrides,
  }
}

function makeEventSummary(overrides: Partial<EventSummary> = {}): EventSummary {
  return {
    id: 'ev-1',
    slug: 'annual-tech-symposium-123456',
    title: 'Annual Tech Symposium',
    summary: 'Open keynote and engineering showcase.',
    category: 'Technical Events',
    tags: ['engineering'],
    cover_url: null,
    format: 'offline',
    venue: 'Main Auditorium',
    venue_address: null,
    city: 'Pune',
    map_url: null,
    starts_at: '2027-02-15T10:00:00Z',
    ends_at: '2027-02-15T17:00:00Z',
    timezone_name: 'Asia/Kolkata',
    audience: 'public',
    reg_eligibility: 'everyone',
    reg_type: 'registration',
    reg_opens_at: null,
    reg_deadline: '2027-02-14T23:59:00Z',
    registration_url: null,
    capacity: 200,
    seats_taken: 42,
    going_count: 0,
    interested_count: 0,
    featured: true,
    published: true,
    cancelled_at: null,
    created_at: '2026-12-22T11:00:00Z',
    updated_at: null,
    college_id: '22222222-2222-4222-8222-222222222222',
    college_name: 'COEP',
    college_short_name: 'COEP',
    club_id: null,
    club_name: null,
    club_slug: null,
    organizer_id: '33333333-3333-4333-8333-333333333333',
    organizer_name: 'Dr. Kulkarni',
    organizer_username: 'kulkarni',
    my_status: null,
    saved: false,
    can_manage: false,
    event_source: 'organization',
    publication_status: 'published',
    organization_id: '11111111-1111-4111-8111-111111111111',
    organization_name: 'COEP Technological University',
    organization_slug: 'coep-tech',
    organization_logo_url: null,
    organization_verification_status: 'verified',
    organization_type: 'institution',
    ...overrides,
  }
}

/* ============================================================================
   1. Publishing permissions & role guards
   ========================================================================= */

test('event publishing role model grants access to owner/admin/event_manager and blocks others', () => {
  assert.equal(ORG_ROLE_LABELS.event_manager, 'Event Manager')
  assert.equal(canManageOrgEvents('owner'), true)
  assert.equal(canManageOrgEvents('admin'), true)
  assert.equal(canManageOrgEvents('event_manager'), true)
  assert.equal(canManageOrgEvents('editor'), false)
  assert.equal(canManageOrgEvents('recruiter'), false)
  assert.equal(canManageOrgEvents('viewer'), false)
  assert.equal(canManageOrgEvents(null), false)

  const verifiedOrg = makeOrg({ verification_status: 'verified', status: 'active', my_role: 'event_manager' })
  assert.equal(canPublishOrgEvents(verifiedOrg), true)
  assert.equal(canPublishOrgEvents({ ...verifiedOrg, verification_status: 'unverified' }), false)
  assert.equal(canPublishOrgEvents({ ...verifiedOrg, verification_status: 'pending' }), false)
  assert.equal(canPublishOrgEvents({ ...verifiedOrg, verification_status: 'rejected' }), false)
  assert.equal(canPublishOrgEvents({ ...verifiedOrg, verification_status: 'suspended' }), false)
  assert.equal(canPublishOrgEvents({ ...verifiedOrg, status: 'archived' }), false)
  assert.equal(canPublishOrgEvents({ ...verifiedOrg, my_role: 'editor' }), false)
})

test('registrationState computes open, full, cancelled, draft, and registered states accurately', () => {
  assert.equal(registrationState(makeEventSummary()).key, 'open')
  assert.equal(registrationState(makeEventSummary({ capacity: 10, seats_taken: 10 })).key, 'full')
  assert.equal(registrationState(makeEventSummary({ my_status: 'registered' })).key, 'registered')
  assert.equal(registrationState(makeEventSummary({ cancelled_at: '2026-12-23T00:00:00Z' })).key, 'cancelled')
  assert.equal(registrationState(makeEventSummary({ published: false })).key, 'draft')
})

/* ============================================================================
   2. Migration 0119 schema, source integrity, concurrency & parity audit
   ========================================================================= */

test('Pass 2 organization rejected constraint consistency is verified in 0116', () => {
  assert.match(
    MIGRATION_0116,
    /verification_status[\s\S]{0,60}check\s*\(verification_status in \('unverified', 'pending', 'verified', 'rejected', 'suspended'\)\)/i,
  )
})

test('migration 0119 enforces authoritative event_source, verified org gate, and role model', () => {
  assert.match(MIGRATION_0119, /'event_manager'/)
  assert.match(MIGRATION_0119, /add column if not exists organization_id uuid/i)
  assert.match(MIGRATION_0119, /add column if not exists event_source text/i)
  assert.match(MIGRATION_0119, /add column if not exists publication_status text/i)
  assert.match(MIGRATION_0119, /add column if not exists published_by uuid/i)

  // Authoritative trigger derives event_source and rejects unverified org publishes
  assert.match(MIGRATION_0119, /enforce_event_source_integrity/i)
  assert.match(MIGRATION_0119, /new\.event_source := 'organization'/i)
  assert.match(MIGRATION_0119, /new\.event_source := 'club'/i)
  assert.match(MIGRATION_0119, /new\.event_source := 'student'/i)
  assert.match(MIGRATION_0119, /Only verified, active organizations can publish official events/i)
  assert.match(MIGRATION_0119, /Suspended organizations cannot create or publish events/i)

  // Cross-org and ordinary member guards inside can_manage_event / can_manage_org_events
  assert.match(MIGRATION_0119, /public\.can_manage_org_events\(e\.organization_id, p_user\)/i)
  assert.match(MIGRATION_0119, /m\.role in \('owner', 'admin', 'event_manager'\)/i)
  assert.match(MIGRATION_0119, /tr_block_suspended_writes on public\.events/i)
  assert.match(MIGRATION_0119, /tr_block_suspended_writes on public\.event_rsvps/i)
})

test('migration 0119 fixes 0062 parity, registration capacity locks, cover media auth, and club slug compatibility', () => {
  // 0062 group/campus parity in shared helper + detail + reports + list_saved_items
  assert.match(MIGRATION_0119, /function public\.is_event_visible_to/i)
  assert.match(MIGRATION_0119, /shares_institution_group\(e\.college_id, p\.college_id\)/i)
  assert.match(MIGRATION_0119, /colleges_share_campus\(e\.college_id, p\.college_id\)/i)
  assert.match(MIGRATION_0119, /create or replace function public\.report_event[\s\S]*is_event_visible_to/i)
  assert.match(MIGRATION_0119, /create or replace function public\.list_saved_items[\s\S]*is_event_visible_to/i)

  // Concurrency FOR UPDATE row locks in registration & cancellation
  assert.match(
    MIGRATION_0119,
    /function public\.register_event[\s\S]*from public\.events e[\s\S]*for update of e/i,
  )
  assert.match(
    MIGRATION_0119,
    /function public\.cancel_registration[\s\S]*from public\.events where id = p_event for update/i,
  )
  assert.match(
    MIGRATION_0119,
    /Registrations are closed because this organization is not currently verified and active/i,
  )

  // Media cover validation & signed media authorization extension
  assert.match(MIGRATION_0119, /function public\.is_valid_event_cover_url/i)
  assert.match(MIGRATION_0119, /create or replace function public\.can_view_media_object[\s\S]*from public\.events e/i)
  assert.match(MIGRATION_0119, /create or replace function public\.authorize_media_access[\s\S]*from public\.events e/i)

  // save_club_event preserves 10-arg signature and populates slug + club source
  assert.match(
    MIGRATION_0119,
    /create or replace function public\.save_club_event\(\s*p_club\s+uuid,\s*p_event\s+uuid/i,
  )
  assert.match(MIGRATION_0119, /'club', 'published'/)
})

/* ============================================================================
   3. UI rendering & scope boundary checks
   ========================================================================= */

test('OrgEventsPanel renders event manager controls and locks publishing for unverified/suspended orgs', () => {
  const unverifiedHtml = renderHtml(
    createElement(OrgEventsPanel, {
      organization: makeOrg({ verification_status: 'unverified', my_role: 'event_manager' }),
      currentUserId: 'user-1',
      myCollegeId: '22222222-2222-4222-8222-222222222222',
      colleges: [],
      flash: () => {},
    }),
  )
  assert.match(unverifiedHtml, /Official Organization Events/)
  assert.match(unverifiedHtml, /Verification Required Before Publishing/)
  assert.match(unverifiedHtml, /Create Official Event/)

  const viewerHtml = renderHtml(
    createElement(OrgEventsPanel, {
      organization: makeOrg({ my_role: 'viewer' }),
      currentUserId: 'user-2',
      myCollegeId: null,
      colleges: [],
      flash: () => {},
    }),
  )
  assert.match(viewerHtml, /Only owners, admins, and event managers/)
  assert.equal(/Create Official Event/.test(viewerHtml), false)

  const suspendedHtml = renderHtml(
    createElement(OrgEventsPanel, {
      organization: makeOrg({ verification_status: 'suspended', my_role: 'owner' }),
      currentUserId: 'user-3',
      myCollegeId: null,
      colleges: [],
      flash: () => {},
    }),
  )
  assert.match(suspendedHtml, /Publishing Locked \(Organization Suspended\)/)
})

test('Pass 3 integrates hybrid events into Events/EventDetail/CreateEventWizard without billing or Careers', () => {
  const eventsSrc = fs.readFileSync(path.join(ROOT, 'src/components/Events.tsx'), 'utf8')
  const detailSrc = fs.readFileSync(path.join(ROOT, 'src/components/EventDetail.tsx'), 'utf8')
  const wizardSrc = fs.readFileSync(path.join(ROOT, 'src/components/CreateEventWizard.tsx'), 'utf8')
  const orgPanelSrc = fs.readFileSync(
    path.join(ROOT, 'src/components/organizations/OrgEventsPanel.tsx'),
    'utf8',
  )

  assert.match(eventsSrc, /Official orgs/)
  assert.match(eventsSrc, /organization_verification_status === 'verified'/)
  assert.match(detailSrc, /Verified Official/)
  assert.match(wizardSrc, /defaultOrganizationId/)
  assert.equal(/Stripe|Razorpay|Ticket Price|Commission|Post Job/i.test(orgPanelSrc), false)
  assert.equal(/Stripe|Razorpay|Checkout/i.test(MIGRATION_0119), false)
})
