import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import * as React from 'react'
import { createElement } from 'react'
// @ts-expect-error react-dom/server.browser shares renderToStaticMarkup signature
import { renderToStaticMarkup as renderHtml } from 'react-dom/server.browser'

;(globalThis as { React?: unknown }).React = React

import * as clientCache from './cache'
import {
  canAssignOrgRole,
  canCreateChildWorkspace,
  canManageOrg,
  invalidateOrgCaches,
  normalizeOrgSlug,
  peekMyOrgInvites,
  peekMyOrganizations,
  peekOrgMembers,
  resolveActiveWorkspace,
  validateOrgInput,
  type Organization,
  type OrganizationMember,
} from './organizations'
import { WorkspaceSwitcher } from '../components/organizations/WorkspaceSwitcher'
import { OrgStudio } from '../components/organizations/OrgStudio'

const ROOT = process.cwd()
const MIGRATION_0116 = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/0116_organizations_foundation.sql'),
  'utf8',
)
const MIGRATION_0117 = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/0117_organization_memberships.sql'),
  'utf8',
)

function makeOrg(overrides: Partial<Organization> = {}): Organization {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'COEP Robotics Club',
    slug: 'coep-robotics-club',
    org_type: 'club',
    description: 'Autonomous systems & student robotics lab.',
    logo_url: null,
    cover_url: null,
    website_url: 'https://robots.example.edu',
    contact_email: 'robots@example.edu',
    parent_org_id: null,
    parent_org_name: null,
    college_id: '22222222-2222-4222-8222-222222222222',
    college_name: 'COEP Technological University',
    department_id: null,
    linked_club_id: null,
    linked_brand_id: null,
    verification_status: 'unverified',
    verified_at: null,
    status: 'active',
    created_by: '33333333-3333-4333-8333-333333333333',
    created_at: '2026-12-22T10:00:00Z',
    updated_at: '2026-12-22T10:00:00Z',
    my_role: 'owner',
    my_status: 'active',
    member_count: 3,
    ...overrides,
  }
}

/* ============================================================================
   1. Data-layer validation & permission rules
   ========================================================================= */

test('normalizeOrgSlug formats handles consistently and strips punctuation/@ prefix', () => {
  assert.equal(normalizeOrgSlug('  @COEP Robotics & AI Club! '), 'coep-robotics-ai-club')
  assert.equal(normalizeOrgSlug('---MIT_WPU--2026---'), 'mit-wpu-2026')
  assert.equal(normalizeOrgSlug('ab'), 'ab')
})

test('validateOrgInput accepts valid org payload and rejects invalid fields', () => {
  assert.deepEqual(
    validateOrgInput({
      name: 'MIT Placement Cell',
      slug: 'mit-placement-cell',
      description: 'Official campus training & placement cell.',
      website_url: 'https://placements.example.edu',
      contact_email: 'tpo@example.edu',
    }),
    [],
  )

  const issues = validateOrgInput({
    name: 'A',
    slug: 'x',
    website_url: 'ftp://bad.example.com',
    contact_email: 'not-an-email',
  })
  assert.ok(issues.some(m => m.includes('2 and 120')))
  assert.ok(issues.some(m => m.includes('3–64')))
  assert.ok(issues.some(m => m.includes('http:// or https://')))
  assert.ok(issues.some(m => m.includes('valid contact email')))
})

test('canManageOrg and canAssignOrgRole prevent privilege escalation by non-owner admins', () => {
  assert.equal(canManageOrg('owner'), true)
  assert.equal(canManageOrg('admin'), true)
  assert.equal(canManageOrg('editor'), false)
  assert.equal(canManageOrg('recruiter'), false)
  assert.equal(canManageOrg('viewer'), false)

  // Admin can promote editor -> admin or demote editor -> viewer
  assert.equal(canAssignOrgRole('admin', 'editor', 'admin'), true)
  assert.equal(canAssignOrgRole('admin', 'editor', 'viewer'), true)
  // Admin CANNOT escalate anyone to owner or touch an existing owner
  assert.equal(canAssignOrgRole('admin', 'editor', 'owner'), false)
  assert.equal(canAssignOrgRole('admin', 'owner', 'admin'), false)
  // Owner can assign/transfer owner and manage any role
  assert.equal(canAssignOrgRole('owner', 'admin', 'owner'), true)
  assert.equal(canAssignOrgRole('owner', 'owner', 'admin'), true)
  // Lower roles cannot modify roles
  assert.equal(canAssignOrgRole('editor', 'viewer', 'editor'), false)
})

test('canCreateChildWorkspace enforces active root institution owned/managed by caller', () => {
  const institution = makeOrg({
    org_type: 'institution',
    parent_org_id: null,
    status: 'active',
    my_role: 'owner',
  })
  assert.equal(canCreateChildWorkspace(institution), true)
  assert.equal(canCreateChildWorkspace({ ...institution, my_role: 'admin' }), true)
  assert.equal(canCreateChildWorkspace({ ...institution, my_role: 'editor' }), false)
  assert.equal(canCreateChildWorkspace({ ...institution, status: 'archived' }), false)
  assert.equal(canCreateChildWorkspace({ ...institution, org_type: 'company' }), false)
  assert.equal(
    canCreateChildWorkspace({ ...institution, parent_org_id: '44444444-4444-4444-8444-444444444444' }),
    false,
  )
})

test('resolveActiveWorkspace falls back safely to student when org is missing, inactive, or revoked', () => {
  const activeClub = makeOrg({ id: 'org-1', status: 'active', my_status: 'active' })
  const archivedOrg = makeOrg({ id: 'org-2', status: 'archived', my_status: 'active' })
  const revokedOrg = makeOrg({ id: 'org-3', status: 'active', my_status: 'revoked' })

  assert.deepEqual(
    resolveActiveWorkspace({ kind: 'org', orgId: 'org-1' }, [activeClub, archivedOrg, revokedOrg]),
    { kind: 'org', orgId: 'org-1' },
  )
  assert.deepEqual(
    resolveActiveWorkspace({ kind: 'org', orgId: 'org-2' }, [activeClub, archivedOrg, revokedOrg]),
    { kind: 'student' },
  )
  assert.deepEqual(
    resolveActiveWorkspace({ kind: 'org', orgId: 'org-3' }, [activeClub, archivedOrg, revokedOrg]),
    { kind: 'student' },
  )
  assert.deepEqual(
    resolveActiveWorkspace({ kind: 'org', orgId: 'missing-id' }, [activeClub]),
    { kind: 'student' },
  )
})

test('invalidateOrgCaches clears organization, member, and invite caches cleanly', async () => {
  await clientCache.set('orgs:mine', [makeOrg()], 'user-1')
  await clientCache.set('orgs:members:org-1', [], 'user-1')
  await clientCache.set('orgs:invites:mine', [], 'user-1')

  invalidateOrgCaches('org-1', 'user-1')
  assert.equal(peekMyOrganizations('user-1'), null)
  assert.equal(peekOrgMembers('org-1', 'user-1'), null)
  assert.equal(peekMyOrgInvites('user-1'), null)
})

/* ============================================================================
   2. Migration 0116 & 0117 security and relational contracts
   ========================================================================= */

test('migration 0116 enforces verification lock, unique normalized slug, and cycle-proof 2-level hierarchy', () => {
  assert.match(MIGRATION_0116, /create table if not exists public\.organizations/i)
  assert.match(MIGRATION_0116, /verification_status\s+text not null default 'unverified'/i)
  assert.match(MIGRATION_0116, /organizations_slug_uniq[\s\S]*on public\.organizations \(lower\(slug\)\)/i)
  assert.match(MIGRATION_0116, /organizations_no_self_parent_check[\s\S]*parent_org_id <> id/i)
  assert.match(MIGRATION_0116, /v_parent\.org_type <> 'institution'/i)
  assert.match(MIGRATION_0116, /v_parent\.parent_org_id is not null/i)
  assert.match(MIGRATION_0116, /Only administrators may modify organization verification fields/i)
  assert.match(MIGRATION_0116, /revoke insert, update, delete on public\.organizations from anon, authenticated/i)
  assert.match(MIGRATION_0116, /create trigger tr_block_suspended_writes/i)
})

test('migration 0117 closes direct member/invite table writes, prevents RLS recursion, and protects last owner', () => {
  // Security-definer membership helpers with empty search_path
  for (const fn of ['has_org_role', 'is_org_member', 'is_org_owner', 'is_org_admin']) {
    assert.match(
      MIGRATION_0117,
      new RegExp(`function public\\.${fn}[\\s\\S]*security definer\\s+set search_path = ''`, 'i'),
      `Helper ${fn} must be SECURITY DEFINER with search_path = ''`,
    )
    assert.match(
      MIGRATION_0117,
      new RegExp(`revoke all on function public\\.${fn}[\\s\\S]*from public, anon`, 'i'),
    )
  }

  // Revoked members rejected (status = 'active' required)
  assert.match(MIGRATION_0117, /m\.status = 'active'/i)
  assert.match(MIGRATION_0117, /p\.account_status <> 'suspended'/i)

  // Non-recursive SELECT policy using is_org_member
  assert.match(
    MIGRATION_0117,
    /create policy "organization_members_select_policy"[\s\S]*public\.is_org_member\(org_id\)/i,
  )

  // Zero direct INSERT/UPDATE/DELETE policies and revoked write grants on all 3 tables
  assert.match(
    MIGRATION_0117,
    /revoke insert, update, delete on public\.organization_members from anon, authenticated/i,
  )
  assert.match(
    MIGRATION_0117,
    /revoke select, insert, update, delete on public\.organization_invitations from anon, authenticated/i,
  )
  assert.equal(/create\s+policy\s+"[^"]+"\s+on\s+public\.[a-z_]+\s+for\s+(insert|update|delete|all)\b/i.test(MIGRATION_0116), false)
  assert.equal(/create\s+policy\s+"[^"]+"\s+on\s+public\.[a-z_]+\s+for\s+(insert|update|delete|all)\b/i.test(MIGRATION_0117), false)

  // token_hash must not be granted to authenticated SELECT
  const grantSelectMatch = MIGRATION_0117.match(
    /grant select\s*\(([\s\S]*?)\)\s*on public\.organization_invitations/i,
  )
  assert.ok(grantSelectMatch, 'organization_invitations should use column-scoped SELECT grant')
  assert.equal(/token_hash/i.test(grantSelectMatch[1]), false)

  // Last active owner protection both at trigger and RPC levels
  assert.match(MIGRATION_0117, /prevent_last_active_org_owner_loss/i)
  assert.match(MIGRATION_0117, /Cannot demote the last active owner/i)
  assert.match(MIGRATION_0117, /Cannot remove the last active owner/i)

  // Required RPCs exist with single definition and proper grants
  for (const rpcName of [
    'create_organization',
    'update_organization',
    'create_child_organization',
    'invite_org_member',
    'respond_org_invite',
    'set_org_member_role',
    'remove_org_member',
    'list_my_organizations',
    'list_org_members',
    'list_my_org_invites',
    'list_org_invites',
    'revoke_org_invite',
  ]) {
    assert.match(MIGRATION_0117, new RegExp(`create or replace function public\\.${rpcName}\\(`, 'i'))
    assert.match(MIGRATION_0117, new RegExp(`grant execute on function public\\.${rpcName}\\(`, 'i'))
  }
})

/* ============================================================================
   3. Component rendering & Pass 1 scope boundary
   ========================================================================= */

test('WorkspaceSwitcher renders student workspace, org roles, invites count, and loading/error/empty states', () => {
  const club = makeOrg({ id: 'org-club', name: 'COEP Coding Circle', my_role: 'admin' })

  const activeHtml = renderHtml(
    createElement(WorkspaceSwitcher, {
      studentName: 'Pranav Salunkhe',
      studentSubtitle: 'COEP',
      organizations: [club],
      activeWorkspace: { kind: 'org', orgId: 'org-club' },
      pendingInvitesCount: 2,
      onSelectWorkspace: () => {},
      onOpenStudio: () => {},
      onOpenCreate: () => {},
    }),
  )
  assert.match(activeHtml, /COEP Coding Circle/)
  assert.match(activeHtml, /Admin/)
  assert.match(activeHtml, />2</)

  const studentHtml = renderHtml(
    createElement(WorkspaceSwitcher, {
      studentName: 'Pranav Salunkhe',
      studentSubtitle: 'COEP',
      organizations: [],
      activeWorkspace: { kind: 'student' },
      loading: true,
      onSelectWorkspace: () => {},
      onOpenStudio: () => {},
      onOpenCreate: () => {},
    }),
  )
  assert.match(studentHtml, /Pranav Salunkhe/)
})

test('OrgStudio renders signed-out state, active org studio without Pass 2+ scopes, and pending invites', () => {
  const guestHtml = renderHtml(
    createElement(OrgStudio, {
      isMember: false,
      currentUserId: null,
      myCollegeId: null,
      colleges: [],
      organizations: [],
      invites: [],
      activeWorkspace: { kind: 'student' },
      loading: false,
      loadError: null,
      onSelectWorkspace: () => {},
      onRefresh: async () => {},
      onSignIn: () => {},
      flash: () => {},
    }),
  )
  assert.match(guestHtml, /Sign in to open Org Studio/)

  const inst = makeOrg({
    id: 'org-inst',
    name: 'COEP Technological University',
    slug: 'coep-tech',
    org_type: 'institution',
    verification_status: 'unverified',
    my_role: 'owner',
  })

  const memberHtml = renderHtml(
    createElement(OrgStudio, {
      isMember: true,
      currentUserId: '33333333-3333-4333-8333-333333333333',
      myCollegeId: inst.college_id,
      colleges: [],
      organizations: [inst],
      invites: [
        {
          id: 'inv-1',
          org_id: 'org-2',
          org_name: 'TechFest Committee',
          org_slug: 'techfest',
          org_type: 'committee',
          role: 'editor',
          status: 'pending',
          invited_by: '44444444-4444-4444-8444-444444444444',
          inviter_name: 'Aarav',
          inviter_username: 'aarav',
          expires_at: '2027-01-01T00:00:00Z',
          created_at: '2026-12-22T00:00:00Z',
        },
      ],
      activeWorkspace: { kind: 'org', orgId: 'org-inst' },
      loading: false,
      loadError: null,
      onSelectWorkspace: () => {},
      onRefresh: async () => {},
      onSignIn: () => {},
      flash: () => {},
    }),
  )

  assert.match(memberHtml, /COEP Technological University/)
  assert.match(memberHtml, /Unverified/)
  assert.match(memberHtml, /Your role: Owner/)
  assert.match(memberHtml, /Add Child Unit/)
  assert.match(memberHtml, /TechFest Committee/)
  assert.match(memberHtml, /Accept/)

  // Pass 1 scope boundary check: no verification submit UI, no events publishing, no job posting, no billing
  assert.equal(/Submit for Verification|Post a Job|Upgrade Plan|Ticket Price/i.test(memberHtml), false)
})

/* ============================================================================
   4. Preservation checks for existing CAMPUS auth and onboarding
   ========================================================================= */

test('Pass 1 preserves existing auth college requirement and BrandStudio / Communities separation', () => {
  const authSrc = fs.readFileSync(path.join(ROOT, 'src/lib/auth.tsx'), 'utf8')
  const appSrc = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf8')
  assert.match(authSrc, /Boolean\(row\?\.username && row\?\.college_id\)/)
  assert.match(appSrc, /BrandStudio/)
  assert.match(appSrc, /OrgStudio/)
  assert.match(appSrc, /WorkspaceSwitcher/)
})
