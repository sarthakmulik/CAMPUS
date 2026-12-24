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
  ORG_VERIFICATION_ALLOWED_MIMES,
  ORG_VERIFICATION_BUCKET,
  getSignedOrgVerificationDocUrl,
  validateOrgVerificationInput,
  validateVerificationDocFile,
  type Organization,
} from './organizations'
import { OrgVerificationPanel } from '../components/organizations/OrgVerificationPanel'
import { StaffOrgVerificationTab } from '../components/organizations/StaffOrgVerificationTab'

const ROOT = process.cwd()
const MIGRATION_0116 = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/0116_organizations_foundation.sql'),
  'utf8',
)
const MIGRATION_0117 = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/0117_organization_memberships.sql'),
  'utf8',
)
const MIGRATION_0118 = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/0118_organization_verification.sql'),
  'utf8',
)

function makeOrg(overrides: Partial<Organization> = {}): Organization {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    name: 'COEP Robotics Club',
    slug: 'coep-robotics-club',
    org_type: 'club',
    description: 'Student autonomous systems lab.',
    logo_url: null,
    cover_url: null,
    website_url: 'https://robotics.example.edu',
    contact_email: 'robotics@example.edu',
    parent_org_id: null,
    parent_org_name: null,
    college_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    college_name: 'COEP Technological University',
    department_id: null,
    linked_club_id: null,
    linked_brand_id: null,
    verification_status: 'unverified',
    verified_at: null,
    status: 'active',
    created_by: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    created_at: '2026-12-22T10:00:00Z',
    updated_at: '2026-12-22T10:00:00Z',
    my_role: 'owner',
    my_status: 'active',
    member_count: 4,
    ...overrides,
  }
}

/* ============================================================================
   1. Client document & form validation rules
   ========================================================================= */

test('validateVerificationDocFile allows PDF/JPEG/PNG/WebP <= 10MB and blocks unsafe/oversized files', () => {
  assert.equal(ORG_VERIFICATION_BUCKET, 'org-verification-docs')
  assert.deepEqual([...ORG_VERIFICATION_ALLOWED_MIMES], [
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/webp',
  ])

  assert.equal(
    validateVerificationDocFile({ name: 'reg.pdf', type: 'application/pdf', size: 1024 * 500 }),
    null,
  )
  assert.equal(
    validateVerificationDocFile({ name: 'letter.png', type: 'image/png', size: 2048 }),
    null,
  )

  assert.ok(validateVerificationDocFile({ name: 'bad.svg', type: 'image/svg+xml', size: 512 }))
  assert.ok(validateVerificationDocFile({ name: 'empty.pdf', type: 'application/pdf', size: 0 }))
  assert.ok(
    validateVerificationDocFile({
      name: 'huge.pdf',
      type: 'application/pdf',
      size: 11 * 1024 * 1024,
    }),
  )
})

test('validateOrgVerificationInput enforces lighter draft rules vs strict submission requirements', () => {
  const draftOk = validateOrgVerificationInput(
    {
      legal_name: 'COEP Robotics Club',
      organization_type: 'club',
      official_website: 'https://robotics.example.edu',
      official_email: '',
      contact_person_name: '',
      contact_person_role: '',
      contact_email: '',
      contact_phone: '',
      registration_number: '',
      description: '',
      document_references: [],
    },
    'draft',
  )
  assert.deepEqual(draftOk, [])

  const submitIssues = validateOrgVerificationInput(
    {
      legal_name: 'COEP Robotics Club',
      organization_type: 'club',
      official_website: 'https://robotics.example.edu',
      official_email: '',
      contact_person_name: '',
      contact_person_role: '',
      contact_email: '',
      contact_phone: '',
      registration_number: '',
      description: 'Short',
      document_references: [],
    },
    'submit',
  )
  assert.ok(submitIssues.some(e => e.includes('contact full name')))
  assert.ok(submitIssues.some(e => e.includes('role or title')))
  assert.ok(submitIssues.some(e => e.includes('Primary contact email')))
  assert.ok(submitIssues.some(e => e.includes('at least one supporting verification document')))
})

test('getSignedOrgVerificationDocUrl rejects path traversal and cross-folder malformed paths', async () => {
  await assert.rejects(
    () => getSignedOrgVerificationDocUrl('../other-bucket/secret.pdf'),
    /Invalid verification document path|not connected/i,
  )
  await assert.rejects(
    () => getSignedOrgVerificationDocUrl('not-a-uuid/user/doc.pdf'),
    /Invalid verification document path|not connected/i,
  )
})

/* ============================================================================
   2. Migration 0118 SQL workflow, privacy, storage, and security audit
   ========================================================================= */

test('migration 0118 keeps Pass 1 history untouched and provisions private storage bucket & RLS', () => {
  // Pass 1 SQL files remain intact
  assert.match(MIGRATION_0116, /create table if not exists public\.organizations/i)
  assert.match(MIGRATION_0117, /create table if not exists public\.organization_members/i)

  // Dedicated private storage bucket (never public; max 10MB; restricted MIME types)
  assert.match(
    MIGRATION_0118,
    /insert into storage\.buckets[\s\S]*'org-verification-docs'[\s\S]*false,\s*10485760/i,
  )
  assert.equal(
    /create\s+policy\s+"[^"]+"\s+on\s+storage\.objects\s+for\s+[a-z]+\s+to\s+(public|anon)\b/i.test(
      MIGRATION_0118,
    ),
    false,
  )

  // Cross-org isolation in storage RLS & validator
  assert.match(MIGRATION_0118, /create policy "org_verif_docs_insert_admin"/i)
  assert.match(MIGRATION_0118, /create policy "org_verif_docs_select_authorized"/i)
  assert.match(MIGRATION_0118, /create policy "org_verif_docs_delete_draft_only"/i)
  assert.match(MIGRATION_0118, /not starts_with\(v_path, v_prefix\)/i)
  assert.equal(/create policy[\s\S]*on storage\.objects\s+for update/i.test(MIGRATION_0118), false)
})

test('migration 0118 implements full workflow, immutable history, anti-self-approval, and staff scope gates', () => {
  // Lifecycle & status checks
  for (const status of [
    'draft',
    'pending',
    'under_review',
    'additional_information_required',
    'approved',
    'rejected',
    'withdrawn',
  ]) {
    assert.match(MIGRATION_0118, new RegExp(`'${status}'`))
  }

  // Staff gate checks role + active staff scope
  assert.match(
    MIGRATION_0118,
    /function public\.can_review_org_verification\(\)[\s\S]*public\.is_admin\(\)[\s\S]*has_op\('org\.verify'\)[\s\S]*has_op\('colleges\.manage'\)[\s\S]*has_op\('moderation\.act'\)/i,
  )

  // Every review/moderation RPC enforces anti-self-review + staff gate + staff_audit_log
  for (const fn of [
    'mark_org_verification_under_review',
    'request_org_verification_information',
    'approve_org_verification',
    'reject_org_verification',
    'suspend_verified_organization',
  ]) {
    assert.match(
      MIGRATION_0118,
      new RegExp(`function public\\.${fn}[\\s\\S]*can_review_org_verification\\(\\)`, 'i'),
    )
    assert.match(
      MIGRATION_0118,
      new RegExp(`function public\\.${fn}[\\s\\S]*public\\.is_org_member\\(`, 'i'),
    )
    assert.match(
      MIGRATION_0118,
      new RegExp(`function public\\.${fn}[\\s\\S]*perform public\\.log_staff_action\\(`, 'i'),
    )
  }

  // Reject and suspend enforce mandatory reason length >= 5
  assert.match(MIGRATION_0118, /A rejection reason of at least 5 characters is required/i)
  assert.match(MIGRATION_0118, /Provide a suspension reason of at least 5 characters/i)
  assert.match(MIGRATION_0118, /Specify what additional information is needed/i)

  // Append-only audit table & zero direct write RLS policies
  assert.match(MIGRATION_0118, /prevent_org_verification_history_mutation/i)
  assert.match(
    MIGRATION_0118,
    /revoke insert, update, delete on public\.organization_verification_requests from anon, authenticated/i,
  )
  assert.match(
    MIGRATION_0118,
    /revoke insert, update, delete on public\.organization_verification_history from anon, authenticated/i,
  )
  assert.equal(
    /create\s+policy\s+"[^"]+"\s+on\s+public\.organization_verification_(requests|history)\s+for\s+(insert|update|delete|all)\b/i.test(
      MIGRATION_0118,
    ),
    false,
  )

  // Organization integrity trigger preserves approval lock against member GUC tampering
  assert.match(MIGRATION_0118, /v_trusted_verif = 'member_submit'[\s\S]*new\.verified_at is null/i)
  assert.match(MIGRATION_0118, /tr_block_suspended_writes[\s\S]*organization_verification_requests/i)
})

/* ============================================================================
   3. OrgStudio & StaffConsole verification UI contracts
   ========================================================================= */

test('OrgVerificationPanel hides forms/docs from ordinary members and exposes verification workflow to owners', () => {
  const viewerHtml = renderHtml(
    createElement(OrgVerificationPanel, {
      organization: makeOrg({ my_role: 'viewer' }),
      currentUserId: 'user-viewer',
      onRefreshOrganizations: async () => {},
      flash: () => {},
    }),
  )
  assert.match(viewerHtml, /Only organization owners and admins can submit/i)
  assert.equal(/Upload Document/i.test(viewerHtml), false)

  const ownerHtml = renderHtml(
    createElement(OrgVerificationPanel, {
      organization: makeOrg({ my_role: 'owner' }),
      currentUserId: 'user-owner',
      onRefreshOrganizations: async () => {},
      flash: () => {},
    }),
  )
  assert.match(ownerHtml, /Official Organization Identity/)
  assert.match(ownerHtml, /Authorized Contact Person/)
  assert.match(ownerHtml, /Supporting Verification Documents/)
  assert.match(ownerHtml, /Save Draft/)
  assert.match(ownerHtml, /Submit for Verification/)

  const verifiedHtml = renderHtml(
    createElement(OrgVerificationPanel, {
      organization: makeOrg({ my_role: 'owner', verification_status: 'verified', verified_at: '2026-12-22T12:00:00Z' }),
      currentUserId: 'user-owner',
      onRefreshOrganizations: async () => {},
      flash: () => {},
    }),
  )
  assert.match(verifiedHtml, /Verified Organization/)
})

test('StaffOrgVerificationTab renders filters, search, and integrates cleanly into StaffConsole', () => {
  const tabHtml = renderHtml(
    createElement(StaffOrgVerificationTab, {
      busy: false,
      setBusy: () => {},
      flash: () => {},
      bump: () => {},
    }),
  )
  for (const label of ['Pending', 'Under Review', 'Info Requested', 'Approved', 'Rejected', 'Suspended', 'All']) {
    assert.match(tabHtml, new RegExp(label))
  }
  assert.match(tabHtml, /Organization Verification Queue/)

  const staffSrc = fs.readFileSync(path.join(ROOT, 'src/components/StaffConsole.tsx'), 'utf8')
  assert.match(staffSrc, /Organization Verification/)
  assert.match(staffSrc, /can_review_org_verification/)
  assert.match(staffSrc, /StaffOrgVerificationTab/)
})

/* ============================================================================
   4. Pass 2 scope boundaries & regression preservation
   ========================================================================= */

test('Pass 2 preserves student onboarding, staff separation, and excludes Pass 3+ Careers/Events/Billing', () => {
  const authSrc = fs.readFileSync(path.join(ROOT, 'src/lib/auth.tsx'), 'utf8')
  const onboardingSrc = fs.readFileSync(path.join(ROOT, 'src/components/OnboardingWizard.tsx'), 'utf8')
  const verifPanelSrc = fs.readFileSync(
    path.join(ROOT, 'src/components/organizations/OrgVerificationPanel.tsx'),
    'utf8',
  )

  assert.match(authSrc, /Boolean\(row\?\.username && row\?\.college_id\)/)
  assert.match(onboardingSrc, /OnboardingWizard/)
  // No billing, job ATS, or event publishing crept into Pass 2 verification
  assert.equal(/Post Job|Publish Official Event|Stripe|Razorpay|Billing Plan/i.test(verifPanelSrc), false)
  assert.equal(/staff_accounts[\s\S]*insert into public\.staff_accounts/i.test(MIGRATION_0118), false)
})
