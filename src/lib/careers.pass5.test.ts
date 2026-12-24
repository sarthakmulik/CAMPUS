import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import * as React from 'react'
import { createElement } from 'react'
// @ts-expect-error react-dom/server.browser shares renderToStaticMarkup signature
import { renderToStaticMarkup as renderHtml } from 'react-dom/server.browser'

;(globalThis as { React?: unknown }).React = React

import { isLegalStageTransition } from './careers'
import {
  ORG_MEMBER_ROLES,
  ORG_ROLE_LABELS,
  canAccessOrgInterviews,
  canAccessPlacementWorkspace,
  canManageOrgCareers,
  canPublishOrgCareers,
  canReviewOrgApplications,
  type Organization,
} from './organizations'
import Opportunities from '../components/Opportunities'
import { OrgCareersPanel } from '../components/organizations/OrgCareersPanel'
import { OrgAnalyticsPanel } from '../components/organizations/OrgAnalyticsPanel'
import { OrgInterviewsPanel } from '../components/organizations/OrgInterviewsPanel'
import { OrgPlacementPanel } from '../components/organizations/OrgPlacementPanel'

const ROOT = process.cwd()
const MIGRATION_0121 = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/0121_advanced_recruitment_ats.sql'),
  'utf8',
)
const NOTIF_SRC = fs.readFileSync(path.join(ROOT, 'src/components/NotificationCenter.tsx'), 'utf8')
const STUDIO_SRC = fs.readFileSync(path.join(ROOT, 'src/components/organizations/OrgStudio.tsx'), 'utf8')

function makeOrg(overrides: Partial<Organization> = {}): Organization {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'COEP Training & Placement Cell',
    slug: 'coep-tpc',
    org_type: 'placement_cell',
    description: 'Official institution placement cell.',
    logo_url: null,
    cover_url: null,
    website_url: 'https://coep.example.edu/tpc',
    contact_email: 'tpc@coep.example.edu',
    parent_org_id: null,
    parent_org_name: null,
    college_id: '22222222-2222-4222-8222-222222222222',
    college_name: 'COEP Technological University',
    department_id: null,
    linked_club_id: null,
    linked_brand_id: null,
    verification_status: 'verified',
    verified_at: '2026-12-22T12:00:00Z',
    status: 'active',
    created_by: '33333333-3333-4333-8333-333333333333',
    created_at: '2026-12-22T10:00:00Z',
    updated_at: '2026-12-22T10:00:00Z',
    my_role: 'recruiter',
    my_status: 'active',
    member_count: 5,
    ...overrides,
  }
}

test('Pass 5 role matrix separates interviewer, assigned reviewer, hiring manager, and placement cell permissions', () => {
  assert.ok(ORG_MEMBER_ROLES.includes('interviewer'))
  assert.equal(ORG_ROLE_LABELS.interviewer, 'Interviewer')

  // Interviewer: interviews + feedback ONLY, never pipeline management or full applicant list
  assert.equal(canAccessOrgInterviews('interviewer'), true)
  assert.equal(canReviewOrgApplications('interviewer'), false)
  assert.equal(canManageOrgCareers('interviewer'), false)
  assert.equal(canPublishOrgCareers(makeOrg({ my_role: 'interviewer', verification_status: 'verified' })), false)

  // Placement cell workspace: strictly verified + active + placement_cell + linked college + hiring role
  assert.equal(canAccessPlacementWorkspace(makeOrg({ org_type: 'placement_cell', verification_status: 'verified', my_role: 'recruiter' })), true)
  assert.equal(canAccessPlacementWorkspace(makeOrg({ org_type: 'placement_cell', verification_status: 'unverified', my_role: 'owner' })), false)
  assert.equal(canAccessPlacementWorkspace(makeOrg({ org_type: 'placement_cell', college_id: null, verification_status: 'verified', my_role: 'owner' })), false)
  assert.equal(canAccessPlacementWorkspace(makeOrg({ org_type: 'company', verification_status: 'verified', my_role: 'owner' })), false)
  assert.equal(canAccessPlacementWorkspace(makeOrg({ org_type: 'placement_cell', verification_status: 'verified', my_role: 'interviewer' })), false)
  assert.equal(canAccessPlacementWorkspace(makeOrg({ org_type: 'placement_cell', status: 'suspended', verification_status: 'verified', my_role: 'owner' })), false)
})

test('Pass 8 / P7-06 migration 0123 binds residual 0120 org careers & application review p_user helpers strictly to auth.uid()', () => {
  const mig0123 = fs.readFileSync(
    path.join(ROOT, 'supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql'),
    'utf8',
  )
  assert.match(mig0123, /create or replace function public\.can_manage_org_careers\(\s*p_org_id uuid,\s*p_user\s+uuid default auth\.uid\(\)\s*\)/i)
  assert.match(mig0123, /create or replace function public\.can_review_org_applications\(\s*p_org_id uuid,\s*p_user\s+uuid default auth\.uid\(\)\s*\)/i)
  assert.match(mig0123, /grant execute on function public\.can_manage_org_careers\(uuid, uuid\) to authenticated;/i)
  assert.match(mig0123, /grant execute on function public\.can_review_org_applications\(uuid, uuid\) to authenticated;/i)
})

test('Legal stage transition guard enforces hierarchy, custom stages, withdrawn locks, and offer protections', () => {
  // Recruiter advancing candidate through configured pipeline
  assert.equal(
    isLegalStageTransition({
      fromStatus: 'applied',
      toStatus: 'screening',
      actorRole: 'recruiter',
      allowedStages: ['applied', 'screening', 'shortlisted', 'interview', 'rejected', 'withdrawn'],
    }).ok,
    true,
  )

  // Stage outside custom pipeline blocked
  const disabledStage = isLegalStageTransition({
    fromStatus: 'screening',
    toStatus: 'assessment',
    actorRole: 'recruiter',
    allowedStages: ['applied', 'screening', 'shortlisted', 'interview', 'rejected', 'withdrawn'],
  })
  assert.equal(disabledStage.ok, false)

  // Reviewer blocked from finalizing offers
  assert.equal(
    isLegalStageTransition({
      fromStatus: 'interview',
      toStatus: 'offer_extended',
      actorRole: 'reviewer',
    }).ok,
    false,
  )

  // Interviewer blocked from updating candidate stage
  assert.equal(
    isLegalStageTransition({
      fromStatus: 'interview',
      toStatus: 'shortlisted',
      actorRole: 'interviewer',
    }).ok,
    false,
  )

  // Reopening rejected candidate requires recruiter+ and a reason
  assert.equal(
    isLegalStageTransition({
      fromStatus: 'rejected',
      toStatus: 'screening',
      actorRole: 'recruiter',
      reason: '',
    }).ok,
    false,
  )
  assert.equal(
    isLegalStageTransition({
      fromStatus: 'rejected',
      toStatus: 'screening',
      actorRole: 'recruiter',
      reason: 'Candidate submitted updated portfolio projects',
    }).ok,
    true,
  )

  // Withdrawn locked
  assert.equal(
    isLegalStageTransition({
      fromStatus: 'withdrawn',
      toStatus: 'shortlisted',
      actorRole: 'owner',
    }).ok,
    false,
  )

  // Offer accepted protected against non-admin change
  assert.equal(
    isLegalStageTransition({
      fromStatus: 'offer_accepted',
      toStatus: 'rejected',
      actorRole: 'recruiter',
      reason: 'test',
    }).ok,
    false,
  )
  assert.equal(
    isLegalStageTransition({
      fromStatus: 'offer_accepted',
      toStatus: 'rejected',
      actorRole: 'owner',
      reason: 'Administrative retraction',
    }).ok,
    true,
  )
})

test('Migration 0121 enforces strict ATS RLS, private feedback, assessment grading gate, consent-scoped placement, and exclusions', () => {
  // No duplicate ATS or application table
  assert.equal(/\bcreate table[^;]*\bpublic\.(jobs|applications_v2|ats_candidates)\b/i.test(MIGRATION_0121), false)

  // Assigned reviewer & panelist isolation with active membership checks
  assert.match(MIGRATION_0121, /create or replace function public\.can_access_application\(/i)
  assert.match(MIGRATION_0121, /create or replace function public\.can_access_interview\(/i)
  assert.match(MIGRATION_0121, /m\.role = 'reviewer'[\s\S]*opportunity_application_assignments/i)
  assert.match(MIGRATION_0121, /m\.role = 'interviewer'[\s\S]*iv\.status <> 'cancelled'[\s\S]*opportunity_interview_panelists/i)
  assert.match(MIGRATION_0121, /m\.status = 'active'/i)

  // Interview feedback never exposed to students and isolated by author/hiring managers
  assert.match(MIGRATION_0121, /create policy "opp_interview_feedback_select_private"/i)
  assert.match(MIGRATION_0121, /author_id = auth\.uid\(\)/i)

  // Assessment feedback gated behind explicit release_feedback boolean
  assert.match(MIGRATION_0121, /case when sub\.release_feedback then sub\.reviewer_feedback else null end/i)

  // Candidate career profile private owner-only RLS + granular sharing flags
  assert.match(MIGRATION_0121, /create policy "cand_career_profile_owner_select"/i)
  assert.match(MIGRATION_0121, /v_cand\.share_projects/i)
  assert.match(MIGRATION_0121, /v_cand\.share_experience/i)

  // Placement cell strict college + verification + explicit consent gate
  assert.match(MIGRATION_0121, /create or replace function public\.can_placement_cell_view_application\(/i)
  assert.match(MIGRATION_0121, /a\.placement_consent_granted = true/i)
  assert.match(MIGRATION_0121, /stud\.college_id = org\.college_id/i)
  assert.match(MIGRATION_0121, /org\.org_type = 'placement_cell'/i)
  assert.match(MIGRATION_0121, /org\.verification_status = 'verified'/i)

  // Career resumes storage allows <uid>/profile/ default resume and respects role/consent boundaries
  assert.match(MIGRATION_0121, /\(storage\.foldername\(storage\.objects\.name\)\)\[2\] = 'profile'/i)

  // Notifications & Communication keep recruiter contact private & cover Pass 5 types
  assert.match(MIGRATION_0121, /' Hiring Team'/i)
  assert.match(NOTIF_SRC, /opportunity_interview_scheduled/)
  assert.match(NOTIF_SRC, /opportunity_assessment_assigned/)
  assert.match(NOTIF_SRC, /opportunity_message_received/)
  assert.match( STUDIO_SRC, /'interviewer'/)

  // Pass 5 strict exclusions: no paid employer billing, job boosts, AI ranking, or automated video interviews
  assert.equal(
    /stripe|razorpay|subscription_tier|paid_boost|promoted_job|ai_rank|auto_video_interview/i.test(MIGRATION_0121),
    false,
  )
})

test('Pass 5 ATS and Student views render safely under SSR across recruiter, interviewer, placement cell, and viewer roles', () => {
  const recruiterHtml = renderHtml(
    createElement(OrgCareersPanel, {
      organization: makeOrg({ name: 'Acme Robotics', org_type: 'company', my_role: 'recruiter' }),
      colleges: [],
      notify: () => undefined,
    }),
  )
  assert.match(recruiterHtml, /Analytics/)
  assert.match(recruiterHtml, /My Interviews/)
  assert.equal(/Placement Cell/.test(recruiterHtml), false)

  const placementHtml = renderHtml(
    createElement(OrgCareersPanel, {
      organization: makeOrg({ org_type: 'placement_cell', verification_status: 'verified', my_role: 'owner' }),
      colleges: [],
      notify: () => undefined,
    }),
  )
  assert.match(placementHtml, /Placement Cell/)

  const interviewerHtml = renderHtml(
    createElement(OrgCareersPanel, {
      organization: makeOrg({ org_type: 'company', my_role: 'interviewer' }),
      colleges: [],
      notify: () => undefined,
    }),
  )
  assert.match(interviewerHtml, /Interviewer workspace/)
  assert.equal(/Post Opportunity/.test(interviewerHtml), false)

  const analyticsLoadingHtml = renderHtml(
    createElement(OrgAnalyticsPanel, { orgId: '1', orgName: 'Acme' }),
  )
  assert.match(analyticsLoadingHtml, /Computing recruitment analytics/)

  const interviewsLoadingHtml = renderHtml(
    createElement(OrgInterviewsPanel, { orgId: '1', orgName: 'Acme', notify: () => undefined }),
  )
  assert.match(interviewsLoadingHtml, /Loading assigned interviews/)

  const placementLoadingHtml = renderHtml(
    createElement(OrgPlacementPanel, { organization: makeOrg(), notify: () => undefined }),
  )
  assert.match(placementLoadingHtml, /Loading Placement Cell workspace/)

  const studentHtml = renderHtml(
    createElement(Opportunities, {
      identity: { id: 'u1', name: 'Aarav', username: 'aarav', initials: 'A' },
      configured: false,
      myCollegeId: 'c1',
      requireAuth: () => true,
      notify: () => undefined,
      openOpportunityKey: null,
      setOpenOpportunityKey: () => undefined,
    }),
  )
  assert.match(studentHtml, /Career Profile/)
})
