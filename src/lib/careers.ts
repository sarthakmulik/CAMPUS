import { supabase } from './supabase'
import { friendlyMessage, getCacheScope } from './db'
import * as clientCache from './cache'
import type { OrgType, OrgVerificationStatus } from './organizations'

/**
 * Typed client data layer for CAMPUS Careers (migration 0120).
 *
 * Evolves `public.opportunities` in place and pairs with organization
 * memberships, verification locks, `opportunity_applications`, private
 * `opportunity_application_notes`, immutable `opportunity_application_history`,
 * and private `career-resumes` storage.
 */

export const RESUME_BUCKET = 'career-resumes'
export const MAX_RESUME_BYTES = 10 * 1024 * 1024

export const ALLOWED_RESUME_MIME_TYPES = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
] as const

export const ALLOWED_RESUME_EXTENSIONS = ['.pdf', '.doc', '.docx'] as const

export const OPPORTUNITY_TYPES = [
  'internship',
  'full_time',
  'part_time',
  'freelance',
  'apprenticeship',
  'graduate_program',
  'other',
] as const

export type OpportunityType = (typeof OPPORTUNITY_TYPES)[number]

export const OPPORTUNITY_TYPE_LABELS: Record<OpportunityType, string> = {
  internship: 'Internship',
  full_time: 'Full-Time',
  part_time: 'Part-Time',
  freelance: 'Freelance / Project',
  apprenticeship: 'Apprenticeship',
  graduate_program: 'Graduate Program',
  other: 'Other',
}

export const WORK_MODES = ['onsite', 'remote', 'hybrid'] as const
export type WorkMode = (typeof WORK_MODES)[number]

export const WORK_MODE_LABELS: Record<WorkMode, string> = {
  onsite: 'On-site',
  remote: 'Remote',
  hybrid: 'Hybrid',
}

export const EXPERIENCE_LEVELS = [
  'student',
  'entry',
  'associate',
  'mid',
  'senior',
  'any',
] as const

export type ExperienceLevel = (typeof EXPERIENCE_LEVELS)[number]

export const EXPERIENCE_LEVEL_LABELS: Record<ExperienceLevel, string> = {
  student: 'Student / Campus',
  entry: 'Entry Level / Fresher',
  associate: 'Associate (1–2 yrs)',
  mid: 'Mid-Level',
  senior: 'Senior',
  any: 'Open to All',
}

export const APPLY_MODES = ['campus', 'external'] as const
export type ApplyMode = (typeof APPLY_MODES)[number]

export const OPPORTUNITY_AUDIENCES = ['public', 'college', 'group', 'campus'] as const
export type OpportunityAudience = (typeof OPPORTUNITY_AUDIENCES)[number]

export const OPPORTUNITY_AUDIENCE_LABELS: Record<OpportunityAudience, string> = {
  public: 'Public (All Students)',
  college: 'College Only',
  group: 'Institution Group',
  campus: 'Same Campus',
}

export const PUBLICATION_STATUSES = [
  'draft',
  'published',
  'paused',
  'closed',
  'archived',
] as const

export type PublicationStatus = (typeof PUBLICATION_STATUSES)[number]

export const PUBLICATION_STATUS_LABELS: Record<PublicationStatus, string> = {
  draft: 'Draft',
  published: 'Published',
  paused: 'Paused',
  closed: 'Closed',
  archived: 'Archived',
}

export const APPLICATION_STATUSES = [
  'submitted',
  'applied',
  'under_review',
  'screening',
  'assessment',
  'shortlisted',
  'interview',
  'final_interview',
  'selected',
  'offer_extended',
  'offer_accepted',
  'rejected',
  'withdrawn',
] as const

export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number]
export type ReviewableApplicationStatus = Exclude<ApplicationStatus, 'withdrawn'>

export const REVIEWABLE_APPLICATION_STATUSES: ReviewableApplicationStatus[] = [
  'submitted',
  'applied',
  'under_review',
  'screening',
  'assessment',
  'shortlisted',
  'interview',
  'final_interview',
  'selected',
  'offer_extended',
  'offer_accepted',
  'rejected',
]

export const PIPELINE_CONFIG_STAGES: ApplicationStatus[] = [
  'applied',
  'screening',
  'assessment',
  'shortlisted',
  'interview',
  'final_interview',
  'selected',
  'offer_extended',
  'offer_accepted',
  'rejected',
  'withdrawn',
]

export const APPLICATION_STATUS_LABELS: Record<ApplicationStatus, string> = {
  submitted: 'Submitted',
  applied: 'Applied',
  under_review: 'Under Review',
  screening: 'Screening',
  assessment: 'Assessment',
  shortlisted: 'Shortlisted',
  interview: 'Interview',
  final_interview: 'Final Interview',
  selected: 'Selected',
  offer_extended: 'Offer Extended',
  offer_accepted: 'Offer Accepted',
  rejected: 'Not Selected',
  withdrawn: 'Withdrawn',
}

export const INTERVIEW_MODES = ['online', 'in_person'] as const
export type InterviewMode = (typeof INTERVIEW_MODES)[number]

export const INTERVIEW_STATUSES = ['scheduled', 'rescheduled', 'completed', 'cancelled'] as const
export type InterviewStatus = (typeof INTERVIEW_STATUSES)[number]

export const INTERVIEW_OUTCOMES = ['pending', 'pass', 'hold', 'fail'] as const
export type InterviewOutcome = (typeof INTERVIEW_OUTCOMES)[number]

export const INTERVIEW_RECOMMENDATIONS = [
  'strong_yes',
  'yes',
  'mixed',
  'no',
  'strong_no',
] as const
export type InterviewRecommendation = (typeof INTERVIEW_RECOMMENDATIONS)[number]

export const INTERVIEW_RECOMMENDATION_LABELS: Record<InterviewRecommendation, string> = {
  strong_yes: 'Strong Hire',
  yes: 'Hire / Advance',
  mixed: 'Mixed / Hold',
  no: 'No Hire',
  strong_no: 'Strong No',
}

export const ASSESSMENT_TYPES = [
  'coding',
  'case_study',
  'design',
  'aptitude',
  'portfolio_review',
  'other',
] as const
export type AssessmentType = (typeof ASSESSMENT_TYPES)[number]

export const ASSESSMENT_TYPE_LABELS: Record<AssessmentType, string> = {
  coding: 'Coding Challenge',
  case_study: 'Case Study',
  design: 'Design Task',
  aptitude: 'Aptitude Test',
  portfolio_review: 'Portfolio Review',
  other: 'Other',
}

export const ASSESSMENT_REVIEW_RESULTS = ['pending', 'passed', 'hold', 'failed'] as const
export type AssessmentReviewResult = (typeof ASSESSMENT_REVIEW_RESULTS)[number]

export const NOTE_TYPES = ['general', 'evaluation', 'screening', 'team_activity'] as const
export type NoteType = (typeof NOTE_TYPES)[number]

export const MESSAGE_KINDS = [
  'message',
  'interview_update',
  'assessment_reminder',
  'offer_update',
] as const
export type MessageKind = (typeof MESSAGE_KINDS)[number]

export const PLACEMENT_DRIVE_TYPES = [
  'campus_placement',
  'internship_drive',
  'pool_campus',
  'pre_placement',
] as const
export type PlacementDriveType = (typeof PLACEMENT_DRIVE_TYPES)[number]

export const PLACEMENT_DRIVE_TYPE_LABELS: Record<PlacementDriveType, string> = {
  campus_placement: 'Campus Placement Drive',
  internship_drive: 'Internship Drive',
  pool_campus: 'Pool Campus Drive',
  pre_placement: 'Pre-Placement Offer',
}

export const PLACEMENT_OUTCOME_STATUSES = [
  'selected',
  'offer_extended',
  'offer_accepted',
  'declined',
  'joined',
] as const
export type PlacementOutcomeStatus = (typeof PLACEMENT_OUTCOME_STATUSES)[number]

export type CareerDiscoveryScope = 'all' | 'internships' | 'college' | 'remote' | 'featured'
export type CareerSort = 'newest' | 'relevance' | 'deadline'

export interface OpportunitySummary {
  id: string
  slug: string
  title: string
  summary: string | null
  opportunity_type: OpportunityType
  work_mode: WorkMode
  location: string | null
  experience_level: ExperienceLevel
  compensation_text: string | null
  compensation_min: number | null
  compensation_max: number | null
  openings_count: number | null
  skills: string[]
  apply_mode: ApplyMode
  application_url: string | null
  audience: OpportunityAudience
  publication_status: PublicationStatus
  deadline: string | null
  featured: boolean
  allow_resubmission: boolean
  created_at: string
  published_at: string | null
  college_id: string | null
  college_name: string | null
  college_short_name: string | null
  organization_id: string | null
  organization_name: string
  organization_slug: string | null
  organization_logo_url: string | null
  organization_verification_status: OrgVerificationStatus | null
  organization_type: OrgType | null
  saved: boolean
  my_application_status: ApplicationStatus | null
  applications_count: number
}

export interface OpportunityDetailRecord {
  id: string
  slug: string
  title: string
  summary: string | null
  description: string | null
  responsibilities: string
  qualifications: string
  skills: string[]
  opportunity_type: OpportunityType
  work_mode: WorkMode
  location: string | null
  experience_level: ExperienceLevel
  compensation_text: string | null
  compensation_min: number | null
  compensation_max: number | null
  openings_count: number | null
  eligibility_notes: string | null
  apply_mode: ApplyMode
  application_url: string | null
  audience: OpportunityAudience
  publication_status: PublicationStatus
  deadline: string | null
  featured: boolean
  allow_resubmission: boolean
  external_clicks_count: number
  created_at: string
  published_at: string | null
  updated_at: string | null
  college_id: string | null
  college_name: string | null
  college_short_name: string | null
  organization_id: string | null
  organization: string
  org_name: string | null
  org_slug: string | null
  org_logo_url: string | null
  org_website_url: string | null
  org_verification_status: OrgVerificationStatus | null
  org_status: string | null
  org_type: OrgType | null
  saved: boolean
  applications_count: number
  can_manage: boolean
  pipeline_stages?: ApplicationStatus[] | null
  placement_drive_id?: string | null
}

export interface OpportunityApplicationRecord {
  id: string
  opportunity_id: string
  status: ApplicationStatus
  cover_letter: string
  resume_path: string | null
  resume_filename: string | null
  resume_mime_type?: string | null
  resume_size_bytes?: number | null
  portfolio_url: string | null
  github_url: string | null
  linkedin_url: string | null
  interview_at: string | null
  interview_notes: string | null
  status_reason: string | null
  submitted_at: string
  updated_at: string
  assigned_recruiter_id?: string | null
  placement_drive_id?: string | null
  placement_consent_granted?: boolean
  offer_extended_at?: string | null
  offer_accepted_at?: string | null
  candidate_profile_snapshot?: CandidateProfileSnapshot | null
}

export interface OpportunityDetailPayload {
  opportunity: OpportunityDetailRecord
  my_application: OpportunityApplicationRecord | null
}

export interface MyApplicationRow {
  application_id: string
  opportunity_id: string
  opportunity_slug: string
  opportunity_title: string
  opportunity_type: OpportunityType
  work_mode: WorkMode
  organization_id: string | null
  organization_name: string
  organization_logo: string | null
  org_verified: boolean
  status: ApplicationStatus
  resume_filename: string | null
  interview_at: string | null
  interview_notes: string | null
  status_reason: string | null
  submitted_at: string
  updated_at: string
  allow_resubmission: boolean
}

export interface OrgOpportunityRow {
  id: string
  slug: string
  title: string
  summary: string | null
  opportunity_type: OpportunityType
  work_mode: WorkMode
  location: string | null
  experience_level: ExperienceLevel
  compensation_text: string | null
  apply_mode: ApplyMode
  audience: OpportunityAudience
  publication_status: PublicationStatus
  deadline: string | null
  published_at: string | null
  created_at: string
  total_apps: number
  new_apps: number
  shortlisted_apps: number
  interview_apps: number
  selected_apps: number
  can_manage: boolean
  can_review: boolean
}

export interface OrgApplicationSummary {
  application_id: string
  opportunity_id: string
  opportunity_title: string
  applicant_id: string
  applicant_name: string | null
  applicant_username: string | null
  applicant_avatar: string | null
  college_name: string | null
  course: string | null
  graduation_year: number | null
  status: ApplicationStatus
  resume_path: string | null
  resume_filename: string | null
  interview_at: string | null
  submitted_at: string
  notes_count: number
}

export interface OrgApplicationNote {
  id: string
  author_id: string
  author_name: string | null
  author_username: string | null
  note_type?: NoteType
  note: string
  created_at: string
}

export interface ApplicationHistoryItem {
  id: string
  actor_id?: string | null
  actor_username?: string | null
  actor_kind: 'applicant' | 'reviewer' | 'system'
  action:
    | 'submitted'
    | 'resubmitted'
    | 'withdrawn'
    | 'status_changed'
    | 'interview_scheduled'
    | 'interview_updated'
    | 'interview_feedback'
    | 'assessment_assigned'
    | 'assessment_submitted'
    | 'assessment_reviewed'
    | 'assigned'
    | 'offer_accepted'
    | 'placement_recorded'
    | 'communication'
    | 'note_added'
  previous_status: ApplicationStatus | null
  new_status: ApplicationStatus | null
  details: string | null
  created_at: string
}

export interface ApplicationAssignment {
  id: string
  user_id: string
  assignment_role: 'recruiter' | 'reviewer'
  full_name: string | null
  username: string | null
  avatar_url: string | null
  created_at: string
}

export interface InterviewPanelist {
  user_id: string
  full_name: string | null
  username: string | null
}

export interface OpportunityInterview {
  id: string
  application_id: string
  opportunity_id: string
  organization_id: string
  round_number: number
  round_name: string
  scheduled_at: string
  duration_minutes: number
  timezone_name: string
  interview_mode: InterviewMode
  meeting_url: string | null
  venue: string | null
  candidate_instructions: string
  status: InterviewStatus
  outcome: InterviewOutcome
  panelists?: InterviewPanelist[]
  created_at: string
}

export interface AssessmentSubmissionSummary {
  id: string
  assessment_id: string
  application_id: string
  assessment_title: string
  assessment_type: AssessmentType
  external_url: string | null
  deadline: string | null
  submission_status: 'pending' | 'in_progress' | 'submitted' | 'reviewed'
  candidate_notes: string
  submission_url: string | null
  submitted_at: string | null
  score_label: string | null
  review_result: AssessmentReviewResult
  reviewer_feedback: string | null
  release_feedback: boolean
}

export interface ApplicationMessage {
  id: string
  application_id?: string
  sender_id: string
  sender_role: 'applicant' | 'recruitment_team'
  sender_label: string
  message_kind: MessageKind
  body: string
  created_at: string
}

export interface CandidateProject {
  title: string
  summary: string
  url?: string
  tech?: string
}

export interface CandidateExperience {
  role: string
  company: string
  duration: string
  summary?: string
}

export interface CandidateEducationSnapshot {
  college?: string | null
  program?: string | null
  department?: string | null
  graduation_year?: number | null
  semester?: number | null
}

export interface CandidateProfileSnapshot {
  headline?: string
  skills?: string[]
  education?: CandidateEducationSnapshot | null
  projects?: CandidateProject[]
  experience?: CandidateExperience[]
}

export interface CandidateCareerProfileRecord {
  user_id: string
  headline: string
  skills: string[]
  projects: CandidateProject[]
  experience: CandidateExperience[]
  default_portfolio_url: string | null
  default_github_url: string | null
  default_linkedin_url: string | null
  default_resume_path: string | null
  default_resume_filename: string | null
  default_resume_mime_type: string | null
  default_resume_size_bytes: number | null
  share_education: boolean
  share_department: boolean
  share_graduation_year: boolean
  share_projects: boolean
  share_experience: boolean
  share_links: boolean
  allow_recruiter_discovery: boolean
}

export interface CandidateCareerProfilePayload {
  profile: CandidateCareerProfileRecord | null
  education: CandidateEducationSnapshot
}

export interface MyStudentInterviewRow {
  interview_id: string
  application_id: string
  opportunity_id: string
  opportunity_slug: string
  opportunity_title: string
  organization_name: string
  round_number: number
  round_name: string
  scheduled_at: string
  duration_minutes: number
  timezone_name: string
  interview_mode: InterviewMode
  meeting_url: string | null
  venue: string | null
  candidate_instructions: string
  status: InterviewStatus
}

export interface AssignedInterviewRow {
  interview_id: string
  application_id: string
  opportunity_id: string
  opportunity_title: string
  applicant_id: string
  applicant_name: string | null
  applicant_username: string | null
  resume_path: string | null
  resume_filename: string | null
  round_number: number
  round_name: string
  scheduled_at: string
  duration_minutes: number
  timezone_name: string
  interview_mode: InterviewMode
  meeting_url: string | null
  venue: string | null
  status: InterviewStatus
  outcome: InterviewOutcome
  my_recommendation: InterviewRecommendation | null
  my_feedback_summary: string | null
}

export interface OpportunityAssessmentRecord {
  id: string
  opportunity_id: string
  organization_id: string
  title: string
  description: string
  instructions: string
  assessment_type: AssessmentType
  external_url: string | null
  deadline: string | null
  is_required: boolean
  created_at: string
}

export interface StudentAssessmentRow {
  submission_id: string
  assessment_id: string
  application_id: string
  opportunity_id: string
  opportunity_title: string
  title: string
  description: string
  instructions: string
  assessment_type: AssessmentType
  external_url: string | null
  deadline: string | null
  submission_status: 'pending' | 'in_progress' | 'submitted' | 'reviewed'
  candidate_notes: string
  submission_url: string | null
  submitted_at: string | null
  score_label: string | null
  review_result: AssessmentReviewResult
  reviewer_feedback: string | null
}

export interface PlacementDriveRow {
  id: string
  organization_id: string
  college_id: string
  title: string
  description: string
  academic_year: string
  drive_type: PlacementDriveType
  status: 'draft' | 'active' | 'completed' | 'cancelled'
  starts_at: string | null
  ends_at: string | null
  linked_opportunities: number
  consented_applications: number
  offers_accepted: number
}

export interface PlacementConsentedAppRow {
  application_id: string
  drive_id: string | null
  opportunity_id: string
  opportunity_title: string
  company_name: string
  applicant_id: string
  applicant_name: string | null
  applicant_username: string | null
  department_name: string | null
  program_name: string | null
  graduation_year: number | null
  status: ApplicationStatus
  submitted_at: string
  outcome_status: PlacementOutcomeStatus | null
}

export interface OrgRecruitmentAnalytics {
  window_days: number
  total_opportunities: number
  active_opportunities: number
  total_applications: number
  active_applications: number
  withdrawn_count: number
  shortlisting_rate_pct: number
  interview_conversion_pct: number
  offer_rate_pct: number
  offer_acceptance_count: number
  rejected_count: number
  avg_days_to_hire: number | null
  by_stage: { status: ApplicationStatus; count: number }[]
  opportunity_breakdown: {
    opportunity_id: string
    title: string
    status: PublicationStatus
    applications: number
    shortlisted: number
    offers: number
  }[]
}

export interface PlacementCellAnalytics {
  college_id: string
  total_drives: number
  active_drives: number
  total_consented_applications: number
  in_interview_count: number
  offers_count: number
  placed_students_count: number
  by_department: { department: string; applications: number; offers: number }[]
}

export interface OrgApplicationDetail {
  application: OpportunityApplicationRecord & {
    opportunity_title: string
    organization_id: string
    opportunity_type: OpportunityType
    pipeline_stages?: ApplicationStatus[]
    applicant_id: string
    applicant_name: string | null
    applicant_username: string | null
    applicant_avatar: string | null
    applicant_bio: string | null
    applicant_course: string | null
    applicant_department: string | null
    applicant_graduation_year: number | null
    applicant_college_name: string | null
  }
  notes: OrgApplicationNote[]
  history: ApplicationHistoryItem[]
  assignments?: ApplicationAssignment[]
  interviews?: OpportunityInterview[]
  assessments?: AssessmentSubmissionSummary[]
  messages?: ApplicationMessage[]
}

export interface OpportunityFilterParams {
  query?: string
  type?: OpportunityType | 'all'
  workMode?: WorkMode | 'all'
  experience?: ExperienceLevel | 'all'
  scope?: CareerDiscoveryScope
  sort?: CareerSort
  savedOnly?: boolean
  limit?: number
  offset?: number
}

export interface UpsertOpportunityInput {
  organization_id: string
  opportunity_id?: string | null
  title: string
  summary?: string | null
  description: string
  responsibilities?: string
  qualifications?: string
  skills?: string[]
  opportunity_type: OpportunityType
  work_mode: WorkMode
  location?: string | null
  experience_level: ExperienceLevel
  compensation_text?: string | null
  compensation_min?: number | null
  compensation_max?: number | null
  openings_count?: number | null
  eligibility_notes?: string | null
  apply_mode: ApplyMode
  application_url?: string | null
  audience: OpportunityAudience
  college_id?: string | null
  deadline?: string | null
  allow_resubmission?: boolean
  publish?: boolean
}

export interface ApplyOpportunityInput {
  opportunity_id: string
  cover_letter: string
  resume_path?: string | null
  resume_filename?: string | null
  resume_mime_type?: string | null
  resume_size_bytes?: number | null
  portfolio_url?: string | null
  github_url?: string | null
  linkedin_url?: string | null
  placement_consent_granted?: boolean
}

export function isLegalStageTransition(params: {
  fromStatus: ApplicationStatus
  toStatus: ReviewableApplicationStatus
  actorRole: string | null | undefined
  reason?: string | null
  allowedStages?: ApplicationStatus[] | null
}): { ok: boolean; reason?: string } {
  const { fromStatus, toStatus, actorRole, reason, allowedStages } = params
  if (!actorRole || !['owner', 'admin', 'recruiter', 'reviewer'].includes(actorRole)) {
    return { ok: false, reason: 'Only owners, admins, recruiters, or assigned reviewers can change stage.' }
  }
  if (fromStatus === 'withdrawn') {
    return { ok: false, reason: 'Withdrawn applications cannot be moved by recruiters.' }
  }
  if (actorRole === 'reviewer' && ['selected', 'offer_extended', 'offer_accepted'].includes(toStatus)) {
    return { ok: false, reason: 'Reviewers cannot finalize selections or extend offers.' }
  }
  if (fromStatus === 'offer_accepted' && toStatus !== fromStatus && !['owner', 'admin'].includes(actorRole)) {
    return { ok: false, reason: 'Accepted offers can only be amended by an owner or admin.' }
  }
  if (fromStatus === 'rejected' && toStatus !== 'rejected') {
    if (!['owner', 'admin', 'recruiter'].includes(actorRole) || !(reason ?? '').trim()) {
      return { ok: false, reason: 'Reopening a rejected application requires a recruiter/admin and a reason.' }
    }
  }
  if (
    fromStatus !== toStatus
    && ['offer_extended', 'offer_accepted'].includes(toStatus)
    && !['owner', 'admin'].includes(actorRole)
    && !['shortlisted', 'interview', 'final_interview', 'selected', 'offer_extended'].includes(fromStatus)
  ) {
    return { ok: false, reason: 'Candidate must complete screening or selection before an offer.' }
  }
  if (
    allowedStages?.length
    && !['submitted', 'under_review', 'applied', 'rejected'].includes(toStatus)
    && !allowedStages.includes(toStatus)
  ) {
    return { ok: false, reason: `${APPLICATION_STATUS_LABELS[toStatus]} is disabled in this opportunity pipeline.` }
  }
  return { ok: true }
}

/* ============================================================ VALIDATION */

const SAFE_HTTP_URL_RE = /^https?:\/\/[^\s]+$/i

export function isSafeHttpUrl(url: string | null | undefined): boolean {
  const trimmed = (url ?? '').trim()
  if (!trimmed) return false
  if (!SAFE_HTTP_URL_RE.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export function sanitizeResumeFilename(filename: string): string {
  const cleaned = filename
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
  return cleaned ? cleaned.slice(0, 96) : 'resume.pdf'
}

export function buildResumePath(
  applicantUserId: string,
  opportunityId: string,
  filename: string,
  timestamp = Date.now(),
): string {
  const safeName = sanitizeResumeFilename(filename)
  return `${applicantUserId}/${opportunityId}/${timestamp}-${safeName}`
}

export function inferResumeMimeType(file: { name: string; type?: string | null }): string {
  const rawType = (file.type ?? '').trim().toLowerCase()
  if (rawType && (ALLOWED_RESUME_MIME_TYPES as readonly string[]).includes(rawType)) {
    return rawType
  }
  const lower = file.name.trim().toLowerCase()
  if (lower.endsWith('.pdf')) return 'application/pdf'
  if (lower.endsWith('.docx')) {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  }
  if (lower.endsWith('.doc')) return 'application/msword'
  return rawType
}

export function validateResumeFile(
  file: { name: string; type?: string | null; size: number } | null | undefined,
): string | null {
  if (!file) return 'Choose a resume file to upload.'
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return 'Selected file is empty.'
  }
  if (file.size > MAX_RESUME_BYTES) {
    return 'Resume must be 10 MB or smaller.'
  }
  const lower = file.name.trim().toLowerCase()
  const hasAllowedExt = ALLOWED_RESUME_EXTENSIONS.some(ext => lower.endsWith(ext))
  if (!hasAllowedExt) {
    return 'Only PDF, DOC, and DOCX resume files are supported.'
  }
  const rawType = (file.type ?? '').trim().toLowerCase()
  if (
    rawType
    && rawType !== 'application/octet-stream'
    && !(ALLOWED_RESUME_MIME_TYPES as readonly string[]).includes(rawType)
  ) {
    return 'Unsupported resume MIME type. Upload a PDF, DOC, or DOCX file.'
  }
  return null
}

export function validateOpportunityInput(
  input: UpsertOpportunityInput,
  options?: { canPublishVerified?: boolean; hasLinkedCollege?: boolean },
): string[] {
  const errors: string[] = []
  const title = input.title.trim()
  const summary = (input.summary ?? '').trim()
  const desc = input.description.trim()
  const resp = (input.responsibilities ?? '').trim()
  const qual = (input.qualifications ?? '').trim()
  const extUrl = (input.application_url ?? '').trim()

  if (title.length < 3 || title.length > 140) {
    errors.push('Role title must be between 3 and 140 characters.')
  }
  if (summary.length > 300) {
    errors.push('Short summary must be 300 characters or fewer.')
  }
  if (desc.length < 10 || desc.length > 6000) {
    errors.push('Description must be between 10 and 6000 characters.')
  }
  if (resp.length > 4000) {
    errors.push('Responsibilities must be 4000 characters or fewer.')
  }
  if (qual.length > 4000) {
    errors.push('Qualifications must be 4000 characters or fewer.')
  }

  if (!OPPORTUNITY_TYPES.includes(input.opportunity_type)) {
    errors.push('Select a valid opportunity type.')
  }
  if (!WORK_MODES.includes(input.work_mode)) {
    errors.push('Select a valid work mode.')
  }
  if (!EXPERIENCE_LEVELS.includes(input.experience_level)) {
    errors.push('Select a valid experience level.')
  }
  if (!APPLY_MODES.includes(input.apply_mode)) {
    errors.push('Select either CAMPUS Apply or External Link.')
  }
  if (input.apply_mode === 'external') {
    if (!isSafeHttpUrl(extUrl)) {
      errors.push('External apply mode requires a valid http:// or https:// portal URL.')
    }
  } else if (extUrl && !isSafeHttpUrl(extUrl)) {
    errors.push('Application URL must start with http:// or https://.')
  }

  if (!OPPORTUNITY_AUDIENCES.includes(input.audience)) {
    errors.push('Select a valid audience scope.')
  }
  if (
    input.audience !== 'public'
    && !options?.hasLinkedCollege
    && !input.college_id
  ) {
    errors.push('College-scoped opportunities require a linked college.')
  }

  if (
    input.openings_count !== null
    && input.openings_count !== undefined
    && (!Number.isInteger(input.openings_count) || input.openings_count < 1)
  ) {
    errors.push('Openings count must be at least 1.')
  }
  if (
    input.compensation_min !== null
    && input.compensation_min !== undefined
    && input.compensation_min < 0
  ) {
    errors.push('Minimum compensation cannot be negative.')
  }
  if (
    input.compensation_max !== null
    && input.compensation_max !== undefined
    && input.compensation_max < 0
  ) {
    errors.push('Maximum compensation cannot be negative.')
  }
  if (
    input.compensation_min !== null
    && input.compensation_min !== undefined
    && input.compensation_max !== null
    && input.compensation_max !== undefined
    && input.compensation_max < input.compensation_min
  ) {
    errors.push('Maximum compensation must be greater than or equal to minimum compensation.')
  }

  if (input.publish && options?.canPublishVerified === false) {
    errors.push('Only verified organizations can publish live listings. Save as draft until verified.')
  }

  return errors
}

export function validateApplicationInput(input: ApplyOpportunityInput): string[] {
  const errors: string[] = []
  const cover = input.cover_letter.trim()
  const portfolio = (input.portfolio_url ?? '').trim()
  const github = (input.github_url ?? '').trim()
  const linkedin = (input.linkedin_url ?? '').trim()

  if (cover.length > 4000) {
    errors.push('Cover note must be 4000 characters or fewer.')
  }
  if (portfolio && !isSafeHttpUrl(portfolio)) {
    errors.push('Portfolio URL must start with http:// or https://.')
  }
  if (github && !isSafeHttpUrl(github)) {
    errors.push('GitHub URL must start with http:// or https://.')
  }
  if (linkedin && !isSafeHttpUrl(linkedin)) {
    errors.push('LinkedIn URL must start with http:// or https://.')
  }
  if (!input.resume_path && cover.length < 15 && !portfolio && !github && !linkedin) {
    errors.push('Attach a resume or include a short introduction / profile link.')
  }
  if (input.resume_path) {
    const extCheck = validateResumeFile({
      name: input.resume_filename || input.resume_path,
      type: input.resume_mime_type ?? undefined,
      size: input.resume_size_bytes ?? 1,
    })
    if (extCheck) errors.push(extCheck)
  }

  return errors
}

function escapeCsvCell(value: string | number | null | undefined): string {
  const raw = value === null || value === undefined ? '' : String(value)
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw
  return `"${safe.replace(/"/g, '""')}"`
}

/**
 * Generates an RFC-4180 CSV export of authorized candidate pipeline summaries
 * for reviewers/recruiters. Never includes internal reviewer notes or signed tokens.
 */
export function buildApplicationsCsv(rows: OrgApplicationSummary[]): string {
  const header = [
    'Candidate',
    'Username',
    'Role',
    'College',
    'Course',
    'Graduation Year',
    'Status',
    'Resume File',
    'Submitted At',
    'Interview At',
  ]
  const lines = [header.map(escapeCsvCell).join(',')]
  for (const row of rows) {
    lines.push([
      row.applicant_name || 'Student',
      row.applicant_username ? `@${row.applicant_username}` : '',
      row.opportunity_title,
      row.college_name || '',
      row.course || '',
      row.graduation_year ?? '',
      APPLICATION_STATUS_LABELS[row.status] ?? row.status,
      row.resume_filename || '',
      row.submitted_at,
      row.interview_at || '',
    ].map(escapeCsvCell).join(','))
  }
  return lines.join('\r\n')
}

/* ================================================================= CACHE */

const LIST_TTL_MS = 45_000
const MY_APPS_TTL_MS = 30_000
const ORG_JOBS_TTL_MS = 30_000

const myAppsKey = 'careers:my-apps'
const orgJobsKey = (orgId: string, status: string) => `orgs:careers:${orgId}:jobs:${status}`

export function invalidateCareersCaches(orgId?: string | null, scopeOverride?: string): void {
  const scope = scopeOverride ?? (getCacheScope() || 'public')
  void clientCache.invalidatePrefix('careers:', scope)
  if (orgId) {
    void clientCache.invalidatePrefix(`orgs:careers:${orgId}`, scope)
  } else {
    void clientCache.invalidatePrefix('orgs:careers:', scope)
  }
}

export function peekMyApplications(scopeOverride?: string): MyApplicationRow[] | null {
  const scope = scopeOverride ?? (getCacheScope() || 'public')
  return clientCache.peek<MyApplicationRow[]>(myAppsKey, scope)?.value ?? null
}

/* =============================================================== STORAGE */

export async function uploadCareerResume(
  applicantUserId: string,
  opportunityId: string,
  file: File,
): Promise<{
  path: string
  filename: string
  mimeType: string
  sizeBytes: number
}> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const validationError = validateResumeFile(file)
  if (validationError) throw new Error(validationError)

  const mimeType = inferResumeMimeType(file)
  const path = buildResumePath(applicantUserId, opportunityId, file.name)
  const { error } = await supabase.storage
    .from(RESUME_BUCKET)
    .upload(path, file, {
      upsert: false,
      contentType: mimeType || 'application/pdf',
    })
  if (error) {
    throw new Error(friendlyMessage(error) || 'Could not upload resume.')
  }
  return {
    path,
    filename: file.name.trim().slice(0, 120) || 'resume.pdf',
    mimeType,
    sizeBytes: file.size,
  }
}

export async function deleteCareerResume(path: string): Promise<void> {
  if (!supabase || !path) return
  await supabase.storage.from(RESUME_BUCKET).remove([path]).catch(() => undefined)
}

export async function getSignedResumeUrl(
  path: string,
  expiresInSec = 180,
): Promise<string> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  if (!path.trim()) throw new Error('Resume file is unavailable.')
  const { data, error } = await supabase.storage
    .from(RESUME_BUCKET)
    .createSignedUrl(path, expiresInSec)
  if (error || !data?.signedUrl) {
    throw new Error(friendlyMessage(error) || 'Could not authorize resume access.')
  }
  return data.signedUrl
}

/* =================================================================== RPC */

async function callRpc<T>(fn: string, params: Record<string, unknown>, fallback: string): Promise<T> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc(fn, params)
  if (error) {
    throw new Error(friendlyMessage(error) || fallback)
  }
  return data as T
}

export async function fetchOpportunities(
  params: OpportunityFilterParams = {},
  force = false,
): Promise<OpportunitySummary[]> {
  if (!supabase) return []
  const scope = getCacheScope() || 'public'
  const rpcParams = {
    p_query: params.query?.trim() || null,
    p_type: params.type && params.type !== 'all' ? params.type : null,
    p_work_mode: params.workMode && params.workMode !== 'all' ? params.workMode : null,
    p_experience: params.experience && params.experience !== 'all' ? params.experience : null,
    p_scope: params.scope ?? 'all',
    p_sort: params.sort ?? 'newest',
    p_saved_only: Boolean(params.savedOnly),
    p_limit: params.limit ?? 24,
    p_offset: params.offset ?? 0,
  }
  const cacheKey = `careers:list:${JSON.stringify(rpcParams)}`
  const load = async () => {
    const rows = await callRpc<OpportunitySummary[]>(
      'list_opportunities',
      rpcParams,
      'Could not load campus opportunities.',
    )
    return Array.isArray(rows) ? rows : []
  }
  if (force || (params.offset ?? 0) > 0) {
    const rows = await load()
    if ((params.offset ?? 0) === 0) void clientCache.set(cacheKey, rows, scope)
    return rows
  }
  return clientCache.cached<OpportunitySummary[]>(cacheKey, load, {
    scope,
    ttlMs: LIST_TTL_MS,
  })
}

export async function fetchOpportunityDetail(
  slugOrId: string,
): Promise<OpportunityDetailPayload | null> {
  if (!supabase || !slugOrId.trim()) return null
  const data = await callRpc<OpportunityDetailPayload | null>(
    'get_opportunity_detail',
    { p_slug_or_id: slugOrId.trim() },
    'Could not load opportunity details.',
  )
  return data ?? null
}

export async function fetchMyApplicationHistory(
  applicationId: string,
): Promise<ApplicationHistoryItem[]> {
  if (!supabase || !applicationId) return []
  const { data, error } = await supabase
    .from('opportunity_application_history')
    .select('id, actor_kind, action, previous_status, new_status, details, created_at')
    .eq('application_id', applicationId)
    .order('created_at', { ascending: false })
  if (error) return []
  return (Array.isArray(data) ? data : []) as ApplicationHistoryItem[]
}

export async function toggleSavedOpportunity(
  opportunityId: string,
  saved: boolean,
): Promise<boolean> {
  const next = await callRpc<boolean>(
    'toggle_saved_opportunity',
    { p_opportunity_id: opportunityId, p_saved: saved },
    'Could not update saved opportunity.',
  )
  invalidateCareersCaches()
  return Boolean(next)
}

export async function recordOpportunityExternalClick(opportunityId: string): Promise<void> {
  if (!supabase || !opportunityId) return
  await supabase
    .rpc('record_opportunity_external_click', { p_opportunity_id: opportunityId })
    .then(() => undefined, () => undefined)
}

export async function applyToOpportunity(
  input: ApplyOpportunityInput,
): Promise<OpportunityApplicationRecord> {
  const errs = validateApplicationInput(input)
  if (errs.length > 0) throw new Error(errs[0]!)
  const record = await callRpc<OpportunityApplicationRecord>(
    'apply_to_opportunity',
    {
      p_opportunity_id: input.opportunity_id,
      p_cover_letter: input.cover_letter.trim(),
      p_resume_path: input.resume_path ?? null,
      p_resume_filename: input.resume_filename ?? null,
      p_resume_mime_type: input.resume_mime_type ?? null,
      p_resume_size: input.resume_size_bytes ?? null,
      p_portfolio_url: input.portfolio_url?.trim() || null,
      p_github_url: input.github_url?.trim() || null,
      p_linkedin_url: input.linkedin_url?.trim() || null,
      p_placement_consent_granted: Boolean(input.placement_consent_granted),
    },
    'Could not submit your application.',
  )
  invalidateCareersCaches()
  return record
}

export async function withdrawApplication(
  applicationId: string,
): Promise<OpportunityApplicationRecord> {
  const record = await callRpc<OpportunityApplicationRecord>(
    'withdraw_opportunity_application',
    { p_application_id: applicationId },
    'Could not withdraw application.',
  )
  invalidateCareersCaches()
  return record
}

export async function fetchMyApplications(force = false): Promise<MyApplicationRow[]> {
  if (!supabase) return []
  const scope = getCacheScope() || 'public'
  const load = async () => {
    const rows = await callRpc<MyApplicationRow[]>(
      'list_my_applications',
      {},
      'Could not load your applications.',
    )
    return Array.isArray(rows) ? rows : []
  }
  if (force) {
    const rows = await load()
    void clientCache.set(myAppsKey, rows, scope)
    return rows
  }
  return clientCache.cached<MyApplicationRow[]>(myAppsKey, load, {
    scope,
    ttlMs: MY_APPS_TTL_MS,
  })
}

export async function fetchOrgOpportunities(
  orgId: string,
  status: PublicationStatus | 'all' = 'all',
  force = false,
): Promise<OrgOpportunityRow[]> {
  if (!supabase || !orgId) return []
  const scope = getCacheScope() || 'public'
  const key = orgJobsKey(orgId, status)
  const load = async () => {
    const rows = await callRpc<OrgOpportunityRow[]>(
      'list_org_opportunities',
      { p_org_id: orgId, p_status: status },
      'Could not load organization opportunities.',
    )
    return Array.isArray(rows) ? rows : []
  }
  if (force) {
    const rows = await load()
    void clientCache.set(key, rows, scope)
    return rows
  }
  return clientCache.cached<OrgOpportunityRow[]>(key, load, {
    scope,
    ttlMs: ORG_JOBS_TTL_MS,
  })
}

export async function upsertOrgOpportunity(
  input: UpsertOpportunityInput,
  options?: { canPublishVerified?: boolean; hasLinkedCollege?: boolean },
): Promise<OpportunityDetailRecord> {
  const errs = validateOpportunityInput(input, options)
  if (errs.length > 0) throw new Error(errs[0]!)
  const record = await callRpc<OpportunityDetailRecord>(
    'upsert_org_opportunity',
    {
      p_organization_id: input.organization_id,
      p_opportunity_id: input.opportunity_id ?? null,
      p_title: input.title.trim(),
      p_summary: input.summary?.trim() || null,
      p_description: input.description.trim(),
      p_responsibilities: input.responsibilities?.trim() ?? '',
      p_qualifications: input.qualifications?.trim() ?? '',
      p_skills: input.skills?.map(s => s.trim()).filter(Boolean) ?? [],
      p_opportunity_type: input.opportunity_type,
      p_work_mode: input.work_mode,
      p_location: input.location?.trim() || null,
      p_experience_level: input.experience_level,
      p_compensation_text: input.compensation_text?.trim() || null,
      p_compensation_min: input.compensation_min ?? null,
      p_compensation_max: input.compensation_max ?? null,
      p_openings_count: input.openings_count ?? null,
      p_eligibility_notes: input.eligibility_notes?.trim() || null,
      p_apply_mode: input.apply_mode,
      p_application_url: input.application_url?.trim() || null,
      p_audience: input.audience,
      p_college_id: input.college_id ?? null,
      p_deadline: input.deadline || null,
      p_allow_resubmission: Boolean(input.allow_resubmission),
      p_publish: Boolean(input.publish),
    },
    'Could not save opportunity.',
  )
  invalidateCareersCaches(input.organization_id)
  return record
}

export async function setOpportunityStatus(
  opportunityId: string,
  orgId: string,
  nextStatus: PublicationStatus,
): Promise<OpportunityDetailRecord> {
  const record = await callRpc<OpportunityDetailRecord>(
    'set_opportunity_status',
    { p_opportunity_id: opportunityId, p_next_status: nextStatus },
    'Could not update opportunity status.',
  )
  invalidateCareersCaches(orgId)
  return record
}

export async function fetchOrgApplications(params: {
  orgId: string
  opportunityId?: string | null
  status?: ApplicationStatus | 'all'
  search?: string
}): Promise<OrgApplicationSummary[]> {
  if (!supabase || !params.orgId) return []
  const rows = await callRpc<OrgApplicationSummary[]>(
    'list_org_applications',
    {
      p_org_id: params.orgId,
      p_opportunity_id: params.opportunityId ?? null,
      p_status: params.status ?? 'all',
      p_search: params.search?.trim() || null,
    },
    'Could not load candidate applications.',
  )
  return Array.isArray(rows) ? rows : []
}

export async function fetchOrgApplicationDetails(
  applicationId: string,
): Promise<OrgApplicationDetail> {
  const detail = await callRpc<OrgApplicationDetail>(
    'get_org_application_details',
    { p_application_id: applicationId },
    'Could not load candidate dossier.',
  )
  return detail
}

export async function updateApplicationStatus(params: {
  applicationId: string
  orgId: string
  status: ReviewableApplicationStatus
  reason?: string | null
  interviewAt?: string | null
  interviewNotes?: string | null
}): Promise<OpportunityApplicationRecord> {
  const updated = await callRpc<OpportunityApplicationRecord>(
    'update_application_status',
    {
      p_application_id: params.applicationId,
      p_new_status: params.status,
      p_reason: params.reason?.trim() || null,
      p_interview_at: params.interviewAt || null,
      p_interview_notes: params.interviewNotes?.trim() || null,
    },
    'Could not update application status.',
  )
  invalidateCareersCaches(params.orgId)
  return updated
}

export async function addApplicationPrivateNote(params: {
  applicationId: string
  orgId: string
  note: string
  noteType?: NoteType
}): Promise<OrgApplicationNote> {
  const trimmed = params.note.trim()
  if (!trimmed || trimmed.length > 2000) {
    throw new Error('Note must be between 1 and 2000 characters.')
  }
  const created = await callRpc<OrgApplicationNote>(
    'add_application_private_note',
    {
      p_application_id: params.applicationId,
      p_note: trimmed,
      p_note_type: params.noteType ?? 'general',
    },
    'Could not save internal note.',
  )
  return created
}

export async function configureOpportunityPipeline(params: {
  opportunityId: string
  orgId: string
  stages: ApplicationStatus[]
}): Promise<OpportunityDetailRecord> {
  const updated = await callRpc<OpportunityDetailRecord>(
    'configure_opportunity_pipeline',
    { p_opportunity_id: params.opportunityId, p_pipeline_stages: params.stages },
    'Could not update pipeline stages.',
  )
  invalidateCareersCaches(params.orgId)
  return updated
}

export async function linkOpportunityPlacementDrive(params: {
  opportunityId: string
  orgId: string
  driveId: string | null
}): Promise<OpportunityDetailRecord> {
  const updated = await callRpc<OpportunityDetailRecord>(
    'link_opportunity_placement_drive',
    { p_opportunity_id: params.opportunityId, p_drive_id: params.driveId },
    'Could not link placement drive.',
  )
  invalidateCareersCaches(params.orgId)
  return updated
}

export async function respondToJobOffer(params: {
  applicationId: string
  accept: boolean
  note?: string | null
}): Promise<OpportunityApplicationRecord> {
  const updated = await callRpc<OpportunityApplicationRecord>(
    'respond_to_job_offer',
    { p_application_id: params.applicationId, p_accept: params.accept, p_note: params.note?.trim() || null },
    'Could not submit offer response.',
  )
  invalidateCareersCaches()
  return updated
}

export async function assignApplicationMember(params: {
  applicationId: string
  orgId: string
  targetUserId: string
  assignmentRole: 'recruiter' | 'reviewer'
  remove?: boolean
}): Promise<boolean> {
  const ok = await callRpc<boolean>(
    'assign_application_member',
    {
      p_application_id: params.applicationId,
      p_target_user_id: params.targetUserId,
      p_assignment_role: params.assignmentRole,
      p_remove: Boolean(params.remove),
    },
    'Could not update team assignment.',
  )
  invalidateCareersCaches(params.orgId)
  return Boolean(ok)
}

export async function scheduleOpportunityInterview(params: {
  applicationId: string
  orgId: string
  roundNumber: number
  roundName: string
  scheduledAt: string
  durationMinutes?: number
  timezoneName?: string
  interviewMode: InterviewMode
  meetingUrl?: string | null
  venue?: string | null
  candidateInstructions?: string
  panelistIds?: string[]
}): Promise<OpportunityInterview> {
  if (params.interviewMode === 'online' && params.meetingUrl?.trim() && !isSafeHttpUrl(params.meetingUrl)) {
    throw new Error('Meeting URL must start with http:// or https://.')
  }
  const created = await callRpc<OpportunityInterview>(
    'schedule_opportunity_interview',
    {
      p_application_id: params.applicationId,
      p_round_number: params.roundNumber,
      p_round_name: params.roundName.trim(),
      p_scheduled_at: params.scheduledAt,
      p_duration_minutes: params.durationMinutes ?? 45,
      p_timezone_name: params.timezoneName || 'Asia/Kolkata',
      p_interview_mode: params.interviewMode,
      p_meeting_url: params.meetingUrl?.trim() || null,
      p_venue: params.venue?.trim() || null,
      p_candidate_instructions: params.candidateInstructions?.trim() ?? '',
      p_panelist_ids: params.panelistIds ?? [],
    },
    'Could not schedule interview.',
  )
  invalidateCareersCaches(params.orgId)
  return created
}

export async function updateOpportunityInterview(params: {
  interviewId: string
  orgId: string
  status?: InterviewStatus
  outcome?: InterviewOutcome
  scheduledAt?: string | null
  meetingUrl?: string | null
  venue?: string | null
  candidateInstructions?: string | null
}): Promise<OpportunityInterview> {
  if (params.meetingUrl?.trim() && !isSafeHttpUrl(params.meetingUrl)) {
    throw new Error('Meeting URL must start with http:// or https://.')
  }
  const updated = await callRpc<OpportunityInterview>(
    'update_opportunity_interview',
    {
      p_interview_id: params.interviewId,
      p_status: params.status ?? null,
      p_outcome: params.outcome ?? null,
      p_scheduled_at: params.scheduledAt ?? null,
      p_meeting_url: params.meetingUrl?.trim() || null,
      p_venue: params.venue?.trim() || null,
      p_candidate_instructions: params.candidateInstructions ?? null,
    },
    'Could not update interview.',
  )
  invalidateCareersCaches(params.orgId)
  return updated
}

export async function submitInterviewFeedback(params: {
  interviewId: string
  orgId: string
  recommendation: InterviewRecommendation
  summary: string
  strengths?: string
  concerns?: string
}): Promise<unknown> {
  const created = await callRpc(
    'submit_interview_feedback',
    {
      p_interview_id: params.interviewId,
      p_recommendation: params.recommendation,
      p_summary: params.summary.trim(),
      p_strengths: params.strengths?.trim() ?? '',
      p_concerns: params.concerns?.trim() ?? '',
    },
    'Could not submit interview feedback.',
  )
  invalidateCareersCaches(params.orgId)
  return created
}

export async function fetchMyStudentInterviews(): Promise<MyStudentInterviewRow[]> {
  if (!supabase) return []
  const rows = await callRpc<MyStudentInterviewRow[]>(
    'list_my_student_interviews',
    {},
    'Could not load your interviews.',
  )
  return Array.isArray(rows) ? rows : []
}

export async function fetchMyAssignedInterviews(orgId: string): Promise<AssignedInterviewRow[]> {
  if (!supabase || !orgId) return []
  const rows = await callRpc<AssignedInterviewRow[]>(
    'list_my_assigned_interviews',
    { p_org_id: orgId },
    'Could not load assigned interviews.',
  )
  return Array.isArray(rows) ? rows : []
}

export async function fetchOrgAssessments(opportunityId: string): Promise<OpportunityAssessmentRecord[]> {
  if (!supabase || !opportunityId) return []
  const { data, error } = await supabase
    .from('opportunity_assessments')
    .select('*')
    .eq('opportunity_id', opportunityId)
    .order('created_at', { ascending: false })
  if (error) return []
  return (Array.isArray(data) ? data : []) as OpportunityAssessmentRecord[]
}

export async function createOpportunityAssessment(params: {
  opportunityId: string
  orgId: string
  title: string
  description?: string
  instructions?: string
  assessmentType: AssessmentType
  externalUrl?: string | null
  deadline?: string | null
  isRequired?: boolean
}): Promise<OpportunityAssessmentRecord> {
  if (params.externalUrl?.trim() && !isSafeHttpUrl(params.externalUrl)) {
    throw new Error('Assessment link must start with http:// or https://.')
  }
  const created = await callRpc<OpportunityAssessmentRecord>(
    'create_opportunity_assessment',
    {
      p_opportunity_id: params.opportunityId,
      p_title: params.title.trim(),
      p_description: params.description?.trim() ?? '',
      p_instructions: params.instructions?.trim() ?? '',
      p_assessment_type: params.assessmentType,
      p_external_url: params.externalUrl?.trim() || null,
      p_deadline: params.deadline || null,
      p_is_required: params.isRequired ?? true,
    },
    'Could not create assessment.',
  )
  invalidateCareersCaches(params.orgId)
  return created
}

export async function assignAssessmentToApplication(params: {
  assessmentId: string
  applicationId: string
  orgId: string
}): Promise<unknown> {
  const res = await callRpc(
    'assign_assessment_to_application',
    { p_assessment_id: params.assessmentId, p_application_id: params.applicationId },
    'Could not assign assessment.',
  )
  invalidateCareersCaches(params.orgId)
  return res
}

export async function submitCandidateAssessment(params: {
  submissionId: string
  candidateNotes: string
  submissionUrl?: string | null
}): Promise<unknown> {
  if (params.submissionUrl?.trim() && !isSafeHttpUrl(params.submissionUrl)) {
    throw new Error('Submission URL must start with http:// or https://.')
  }
  const res = await callRpc(
    'submit_candidate_assessment',
    {
      p_submission_id: params.submissionId,
      p_candidate_notes: params.candidateNotes.trim(),
      p_submission_url: params.submissionUrl?.trim() || null,
    },
    'Could not submit assessment.',
  )
  invalidateCareersCaches()
  return res
}

export async function reviewAssessmentSubmission(params: {
  submissionId: string
  orgId: string
  reviewResult: AssessmentReviewResult
  scoreLabel?: string | null
  reviewerFeedback?: string | null
  releaseFeedback?: boolean
}): Promise<unknown> {
  const res = await callRpc(
    'review_assessment_submission',
    {
      p_submission_id: params.submissionId,
      p_review_result: params.reviewResult,
      p_score_label: params.scoreLabel?.trim() || null,
      p_reviewer_feedback: params.reviewerFeedback?.trim() || null,
      p_release_feedback: Boolean(params.releaseFeedback),
    },
    'Could not review assessment.',
  )
  invalidateCareersCaches(params.orgId)
  return res
}

export async function fetchMyStudentAssessments(
  applicationId?: string | null,
): Promise<StudentAssessmentRow[]> {
  if (!supabase) return []
  const rows = await callRpc<StudentAssessmentRow[]>(
    'list_my_student_assessments',
    { p_application_id: applicationId ?? null },
    'Could not load your assessments.',
  )
  return Array.isArray(rows) ? rows : []
}

export async function fetchMyCandidateCareerProfile(): Promise<CandidateCareerProfilePayload | null> {
  if (!supabase) return null
  const data = await callRpc<CandidateCareerProfilePayload | null>(
    'get_my_candidate_career_profile',
    {},
    'Could not load candidate profile.',
  )
  return data ?? null
}

export async function uploadDefaultProfileResume(userId: string, file: File) {
  return uploadCareerResume(userId, 'profile', file)
}

export async function upsertCandidateCareerProfile(params: {
  headline: string
  skills: string[]
  projects: CandidateProject[]
  experience: CandidateExperience[]
  defaultPortfolioUrl?: string | null
  defaultGithubUrl?: string | null
  defaultLinkedinUrl?: string | null
  defaultResumePath?: string | null
  defaultResumeFilename?: string | null
  defaultResumeMimeType?: string | null
  defaultResumeSizeBytes?: number | null
  shareEducation: boolean
  shareDepartment: boolean
  shareGraduationYear: boolean
  shareProjects: boolean
  shareExperience: boolean
  shareLinks: boolean
  allowRecruiterDiscovery: boolean
}): Promise<CandidateCareerProfileRecord> {
  for (const [label, url] of [
    ['Portfolio URL', params.defaultPortfolioUrl],
    ['GitHub URL', params.defaultGithubUrl],
    ['LinkedIn URL', params.defaultLinkedinUrl],
  ] as const) {
    if (url?.trim() && !isSafeHttpUrl(url)) {
      throw new Error(`${label} must start with http:// or https://.`)
    }
  }
  return callRpc<CandidateCareerProfileRecord>(
    'upsert_candidate_career_profile',
    {
      p_headline: params.headline.trim(),
      p_skills: params.skills.map(s => s.trim()).filter(Boolean),
      p_projects: params.projects,
      p_experience: params.experience,
      p_default_portfolio_url: params.defaultPortfolioUrl?.trim() || null,
      p_default_github_url: params.defaultGithubUrl?.trim() || null,
      p_default_linkedin_url: params.defaultLinkedinUrl?.trim() || null,
      p_default_resume_path: params.defaultResumePath ?? null,
      p_default_resume_filename: params.defaultResumeFilename ?? null,
      p_default_resume_mime_type: params.defaultResumeMimeType ?? null,
      p_default_resume_size_bytes: params.defaultResumeSizeBytes ?? null,
      p_share_education: params.shareEducation,
      p_share_department: params.shareDepartment,
      p_share_graduation_year: params.shareGraduationYear,
      p_share_projects: params.shareProjects,
      p_share_experience: params.shareExperience,
      p_share_links: params.shareLinks,
      p_allow_recruiter_discovery: params.allowRecruiterDiscovery,
    },
    'Could not save candidate career profile.',
  )
}

export async function sendApplicationMessage(params: {
  applicationId: string
  orgId?: string | null
  body: string
  messageKind?: MessageKind
}): Promise<ApplicationMessage> {
  const msg = await callRpc<ApplicationMessage>(
    'send_application_message',
    {
      p_application_id: params.applicationId,
      p_body: params.body.trim(),
      p_message_kind: params.messageKind ?? 'message',
    },
    'Could not send message.',
  )
  invalidateCareersCaches(params.orgId)
  return msg
}

export async function fetchApplicationMessages(applicationId: string): Promise<ApplicationMessage[]> {
  if (!supabase || !applicationId) return []
  const rows = await callRpc<ApplicationMessage[]>(
    'list_application_messages',
    { p_application_id: applicationId },
    'Could not load recruitment messages.',
  )
  return Array.isArray(rows) ? rows : []
}

export async function fetchPlacementDrives(orgId: string): Promise<PlacementDriveRow[]> {
  if (!supabase || !orgId) return []
  const rows = await callRpc<PlacementDriveRow[]>(
    'list_placement_drives',
    { p_org_id: orgId },
    'Could not load placement drives.',
  )
  return Array.isArray(rows) ? rows : []
}

export async function upsertPlacementDrive(params: {
  orgId: string
  driveId?: string | null
  title: string
  description?: string
  academicYear?: string
  driveType: PlacementDriveType
  targetDepartmentIds?: string[]
  targetProgramIds?: string[]
  targetGraduationYears?: number[]
  startsAt?: string | null
  endsAt?: string | null
  status?: 'draft' | 'active' | 'completed' | 'cancelled'
}): Promise<PlacementDriveRow> {
  const row = await callRpc<PlacementDriveRow>(
    'upsert_placement_drive',
    {
      p_org_id: params.orgId,
      p_drive_id: params.driveId ?? null,
      p_title: params.title.trim(),
      p_description: params.description?.trim() ?? '',
      p_academic_year: params.academicYear?.trim() || '2026-27',
      p_drive_type: params.driveType,
      p_target_department_ids: params.targetDepartmentIds ?? [],
      p_target_program_ids: params.targetProgramIds ?? [],
      p_target_graduation_years: params.targetGraduationYears ?? [],
      p_starts_at: params.startsAt ?? null,
      p_ends_at: params.endsAt ?? null,
      p_status: params.status ?? 'active',
    },
    'Could not save placement drive.',
  )
  invalidateCareersCaches(params.orgId)
  return row
}

export async function fetchPlacementConsentedApps(
  orgId: string,
  driveId?: string | null,
): Promise<PlacementConsentedAppRow[]> {
  if (!supabase || !orgId) return []
  const rows = await callRpc<PlacementConsentedAppRow[]>(
    'list_placement_consented_applications',
    { p_org_id: orgId, p_drive_id: driveId ?? null },
    'Could not load consented applications.',
  )
  return Array.isArray(rows) ? rows : []
}

export async function recordPlacementOutcome(params: {
  orgId: string
  applicationId: string
  outcomeStatus: PlacementOutcomeStatus
  compensationText?: string | null
}): Promise<unknown> {
  const res = await callRpc(
    'record_placement_outcome',
    {
      p_org_id: params.orgId,
      p_application_id: params.applicationId,
      p_outcome_status: params.outcomeStatus,
      p_compensation_text: params.compensationText?.trim() || null,
    },
    'Could not record placement outcome.',
  )
  invalidateCareersCaches(params.orgId)
  return res
}

export async function fetchOrgRecruitmentAnalytics(
  orgId: string,
  days = 90,
): Promise<OrgRecruitmentAnalytics> {
  return callRpc<OrgRecruitmentAnalytics>(
    'get_org_recruitment_analytics',
    { p_org_id: orgId, p_days: days },
    'Could not load recruitment analytics.',
  )
}

export async function fetchPlacementCellAnalytics(
  orgId: string,
  driveId?: string | null,
): Promise<PlacementCellAnalytics> {
  return callRpc<PlacementCellAnalytics>(
    'get_placement_cell_analytics',
    { p_org_id: orgId, p_drive_id: driveId ?? null },
    'Could not load placement cell analytics.',
  )
}
