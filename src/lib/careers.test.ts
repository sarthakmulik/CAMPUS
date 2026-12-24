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
  buildApplicationsCsv,
  buildResumePath,
  inferResumeMimeType,
  invalidateCareersCaches,
  isSafeHttpUrl,
  MAX_RESUME_BYTES,
  sanitizeResumeFilename,
  validateApplicationInput,
  validateOpportunityInput,
  validateResumeFile,
} from './careers'
import {
  ORG_MEMBER_ROLES,
  ORG_ROLE_LABELS,
  canManageOrgCareers,
  canPublishOrgCareers,
  canReviewOrgApplications,
  type Organization,
} from './organizations'
import { viewCoreKey } from './navHistory'
import Opportunities from '../components/Opportunities'
import { OrgCareersPanel } from '../components/organizations/OrgCareersPanel'

const ROOT = process.cwd()
const MIGRATION_0120 = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/0120_campus_careers_system.sql'),
  'utf8',
)
const ONBOARDING_SRC = fs.readFileSync(
  path.join(ROOT, 'src/components/OnboardingWizard.tsx'),
  'utf8',
)
const APP_SRC = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf8')
const NOTIF_SRC = fs.readFileSync(path.join(ROOT, 'src/components/NotificationCenter.tsx'), 'utf8')
const ORG_STUDIO_SRC = fs.readFileSync(
  path.join(ROOT, 'src/components/organizations/OrgStudio.tsx'),
  'utf8',
)

function makeOrg(overrides: Partial<Organization> = {}): Organization {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Pune Tech Lab',
    slug: 'pune-tech-lab',
    org_type: 'company',
    description: 'Engineering research & student internship partner.',
    logo_url: null,
    cover_url: null,
    website_url: 'https://punetech.example.com',
    contact_email: 'hiring@punetech.example.com',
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
    member_count: 4,
    ...overrides,
  }
}

test('Safe HTTP URL validation blocks javascript:, data:, and malformed links', () => {
  assert.equal(isSafeHttpUrl('https://careers.example.com/internships/12'), true)
  assert.equal(isSafeHttpUrl('http://portal.college.edu/apply'), true)
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false)
  assert.equal(isSafeHttpUrl('data:text/html,<script>alert(1)</script>'), false)
  assert.equal(isSafeHttpUrl('ftp://files.example.com/job'), false)
  assert.equal(isSafeHttpUrl('   '), false)
})

test('Opportunity validation enforces lengths, external portal URL, salary bounds, college scope, and verified lock', () => {
  const valid = validateOpportunityInput(
    {
      organization_id: '11111111-1111-4111-8111-111111111111',
      title: 'Backend Engineering Intern',
      summary: 'Work on distributed PostgreSQL & Edge APIs.',
      description: 'Join our core platform team for a 12-week paid summer internship.',
      opportunity_type: 'internship',
      work_mode: 'hybrid',
      experience_level: 'student',
      apply_mode: 'campus',
      audience: 'public',
      publish: true,
    },
    { canPublishVerified: true, hasLinkedCollege: false },
  )
  assert.deepEqual(valid, [])

  const badExternal = validateOpportunityInput({
    organization_id: '11111111-1111-4111-8111-111111111111',
    title: 'Backend Intern',
    description: 'Summer internship building APIs and telemetry.',
    opportunity_type: 'internship',
    work_mode: 'remote',
    experience_level: 'student',
    apply_mode: 'external',
    application_url: 'javascript:evil()',
    audience: 'public',
  })
  assert.ok(badExternal.some(e => e.includes('External apply mode')))

  const unverifiedPublish = validateOpportunityInput(
    {
      organization_id: '11111111-1111-4111-8111-111111111111',
      title: 'Product Design Intern',
      description: 'Assist product designers with component systems.',
      opportunity_type: 'internship',
      work_mode: 'remote',
      experience_level: 'student',
      apply_mode: 'campus',
      audience: 'public',
      publish: true,
    },
    { canPublishVerified: false },
  )
  assert.ok(unverifiedPublish.some(e => e.includes('verified organizations')))

  const badCompAndScope = validateOpportunityInput(
    {
      organization_id: '11111111-1111-4111-8111-111111111111',
      title: 'ML Engineer',
      description: 'Full-time applied machine learning position.',
      opportunity_type: 'full_time',
      work_mode: 'onsite',
      experience_level: 'entry',
      apply_mode: 'campus',
      audience: 'college',
      compensation_min: 80000,
      compensation_max: 40000,
    },
    { hasLinkedCollege: false },
  )
  assert.ok(badCompAndScope.some(e => e.includes('Maximum compensation')))
  assert.ok(badCompAndScope.some(e => e.includes('linked college')))
})

test('Resume validation and storage path builder restrict files to PDF/DOC/DOCX <= 10 MB in applicant user folder', () => {
  assert.equal(
    validateResumeFile({ name: 'Arjun_Resume.pdf', type: 'application/pdf', size: 420_000 }),
    null,
  )
  assert.equal(
    validateResumeFile({
      name: 'CV.docx',
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: 250_000,
    }),
    null,
  )
  assert.ok(validateResumeFile({ name: 'empty.pdf', type: 'application/pdf', size: 0 }))
  assert.ok(
    validateResumeFile({
      name: 'huge.pdf',
      type: 'application/pdf',
      size: MAX_RESUME_BYTES + 1,
    }),
  )
  assert.ok(validateResumeFile({ name: 'payload.exe', type: 'application/x-msdownload', size: 1024 }))
  assert.ok(validateResumeFile({ name: 'diagram.svg', type: 'image/svg+xml', size: 1024 }))

  assert.equal(inferResumeMimeType({ name: 'cv.pdf', type: '' }), 'application/pdf')
  assert.equal(
    inferResumeMimeType({ name: 'cv.DOCX', type: 'application/octet-stream' }),
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  )

  const pathOut = buildResumePath('user-123', 'opp-456', '../../My Resume (Final)!.pdf', 1700000000)
  assert.equal(pathOut, 'user-123/opp-456/1700000000-My-Resume-Final-.pdf')
  assert.equal(sanitizeResumeFilename('!!!'), 'resume.pdf')
})

test('Application input validation blocks empty submissions and unsafe profile URLs', () => {
  const emptyErrs = validateApplicationInput({
    opportunity_id: 'opp-1',
    cover_letter: 'Hi',
  })
  assert.ok(emptyErrs.length > 0)

  const badLinks = validateApplicationInput({
    opportunity_id: 'opp-1',
    cover_letter: 'Interested in the backend engineering internship role for summer 2027.',
    github_url: 'javascript:alert(1)',
    linkedin_url: 'ftp://linkedin.com/in/test',
  })
  assert.ok(badLinks.some(e => e.includes('GitHub URL')))
  assert.ok(badLinks.some(e => e.includes('LinkedIn URL')))

  const valid = validateApplicationInput({
    opportunity_id: 'opp-1',
    cover_letter: 'Built a real-time PostgreSQL queue processor during my third-year lab.',
    github_url: 'https://github.com/studentdev',
  })
  assert.deepEqual(valid, [])
})

test('Organization role matrix enforces strict hiring, publishing, and reviewer boundaries', () => {
  assert.ok(ORG_MEMBER_ROLES.includes('recruiter'))
  assert.ok(ORG_MEMBER_ROLES.includes('reviewer'))
  assert.equal(ORG_ROLE_LABELS.reviewer, 'Application Reviewer')

  // owner, admin, recruiter can manage jobs & review applications
  for (const role of ['owner', 'admin', 'recruiter'] as const) {
    assert.equal(canManageOrgCareers(role), true)
    assert.equal(canReviewOrgApplications(role), true)
    assert.equal(canPublishOrgCareers(makeOrg({ my_role: role, verification_status: 'verified' })), true)
    assert.equal(canPublishOrgCareers(makeOrg({ my_role: role, verification_status: 'unverified' })), false)
    assert.equal(canPublishOrgCareers(makeOrg({ my_role: role, verification_status: 'suspended' })), false)
    assert.equal(canPublishOrgCareers(makeOrg({ my_role: role, status: 'archived' })), false)
  }

  // reviewer can review applications only, never manage/publish job postings
  assert.equal(canReviewOrgApplications('reviewer'), true)
  assert.equal(canManageOrgCareers('reviewer'), false)
  assert.equal(canPublishOrgCareers(makeOrg({ my_role: 'reviewer', verification_status: 'verified' })), false)

  // event_manager, editor, viewer have zero hiring or ATS access
  for (const role of ['event_manager', 'editor', 'viewer', null] as const) {
    assert.equal(canManageOrgCareers(role), false)
    assert.equal(canReviewOrgApplications(role), false)
    assert.equal(canPublishOrgCareers(makeOrg({ my_role: role ?? undefined, verification_status: 'verified' })), false)
  }
})

test('CSV export neutralizes spreadsheet formula injection and excludes private notes', () => {
  const csv = buildApplicationsCsv([
    {
      application_id: 'app-1',
      opportunity_id: 'opp-1',
      opportunity_title: 'Systems Intern',
      applicant_id: 'user-1',
      applicant_name: '=CMD("calc")',
      applicant_username: 'student1',
      applicant_avatar: null,
      college_name: 'COEP',
      course: 'B.Tech',
      graduation_year: 2027,
      status: 'shortlisted',
      resume_path: 'user-1/opp-1/cv.pdf',
      resume_filename: '+resume.pdf',
      interview_at: null,
      submitted_at: '2026-12-23T00:00:00Z',
      notes_count: 3,
    },
  ])
  assert.ok(csv.includes('"\'=CMD(""calc"")"'))
  assert.ok(csv.includes('"\'+resume.pdf"'))
  assert.equal(csv.includes('notes_count'), false)
})

test('navHistory viewCoreKey distinguishes opportunity detail screen state cleanly', () => {
  assert.notEqual(
    viewCoreKey({ nav: 'Opportunities', opportunity: null }),
    viewCoreKey({ nav: 'Opportunities', opportunity: 'backend-intern-coep' }),
  )
})

test('invalidateCareersCaches clears scoped career and org career caches', async () => {
  await clientCache.set('careers:list:all', ['job1'], 'user-a')
  await clientCache.set('orgs:careers:org-1:jobs:all', ['job1'], 'user-a')
  invalidateCareersCaches('org-1', 'user-a')
  assert.equal(clientCache.peek('careers:list:all', 'user-a'), null)
  assert.equal(clientCache.peek('orgs:careers:org-1:jobs:all', 'user-a'), null)
})

test('Migration 0120 hardens opportunities RLS, private resume storage, private notes, immutable history, and excludes paid billing/AI ranking', () => {
  // Evolves opportunities in place (does not create a duplicate jobs table)
  assert.match(MIGRATION_0120, /alter table public\.opportunities/i)
  assert.equal(/\bcreate table[^;]*\bpublic\.jobs\b/i.test(MIGRATION_0120), false)

  // Drops permissive using (true) select policy and blocks direct writes
  assert.match(MIGRATION_0120, /drop policy if exists "opportunities readable" on public\.opportunities/i)
  assert.match(MIGRATION_0120, /revoke insert, update, delete on public\.opportunities from anon, authenticated/i)
  assert.match(MIGRATION_0120, /revoke insert, update, delete on public\.opportunity_applications from anon, authenticated/i)
  assert.match(MIGRATION_0120, /revoke insert, update, delete on public\.opportunity_application_notes from anon, authenticated/i)
  assert.match(MIGRATION_0120, /revoke insert, update, delete on public\.opportunity_application_history from anon, authenticated/i)

  // Verified org publish gate in trigger and RPC
  assert.match(MIGRATION_0120, /Only verified, active organizations can publish opportunities/i)
  assert.match(MIGRATION_0120, /Only verified organizations can publish live opportunities/i)

  // Private notes strictly scoped to reviewers and excluded from applicant history view
  assert.match(MIGRATION_0120, /create policy "opp_app_notes_select_reviewers"[\s\S]*can_review_org_applications/i)
  assert.match(MIGRATION_0120, /action <> 'note_added'/i)

  // Append-only immutable history trigger
  assert.match(MIGRATION_0120, /Application history is append-only/i)

  // Private resume bucket (public = false) & MIME limit & withdrawn check
  assert.match(MIGRATION_0120, /'career-resumes'[\s\S]*false[\s\S]*10485760/i)
  assert.match(MIGRATION_0120, /a\.status <> 'withdrawn'/i)

  // Exclusions: no paid employer plans, job promotions billing, or AI candidate scoring/ranking
  assert.equal(/stripe|razorpay|subscription_plan|promoted_job|ai_rank|candidate_score/i.test(MIGRATION_0120), false)
  // Student onboarding college_id requirement preserved
  assert.match(ONBOARDING_SRC, /college/i)
  // Opportunities wired into App shell & Notifications & OrgStudio
  assert.match(APP_SRC, /import\('\.\/components\/Opportunities'\)/)
  assert.match(APP_SRC, /#o\//)
  assert.match(NOTIF_SRC, /opportunity_application_received/)
  assert.match(NOTIF_SRC, /opportunity_status_updated/)
  assert.match(ORG_STUDIO_SRC, /OrgCareersPanel/)
})

test('Opportunities discovery UI and OrgCareersPanel render cleanly for SSR without crashes', () => {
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
  assert.match(studentHtml, /CAMPUS Careers/)
  assert.match(studentHtml, /My Applications/)
  assert.match(studentHtml, /Internships/)

  const unverifiedRecruiterHtml = renderHtml(
    createElement(OrgCareersPanel, {
      organization: makeOrg({ verification_status: 'unverified', my_role: 'recruiter' }),
      colleges: [],
      notify: () => undefined,
    }),
  )
  assert.match(unverifiedRecruiterHtml, /Complete organization verification before publishing live roles/)
  assert.match(unverifiedRecruiterHtml, /Applicant Pipeline/)

  const blockedEventMgrHtml = renderHtml(
    createElement(OrgCareersPanel, {
      organization: makeOrg({ verification_status: 'verified', my_role: 'event_manager' }),
      colleges: [],
      notify: () => undefined,
    }),
  )
  assert.match(blockedEventMgrHtml, /Hiring &amp; ATS tools are restricted/)
})
