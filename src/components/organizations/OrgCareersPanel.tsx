import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  Archive,
  BarChart3,
  BriefcaseBusiness,
  CalendarClock,
  Check,
  ClipboardList,
  Download,
  ExternalLink,
  FileText,
  GraduationCap,
  Info,
  Kanban,
  List as ListIcon,
  Loader2,
  Lock,
  MessageSquare,
  MessageSquarePlus,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Send,
  SlidersHorizontal,
  Sparkles,
  Square,
  UserPlus,
  Users,
  X,
} from 'lucide-react'
import type { College } from '../../lib/db'
import { friendlyMessage } from '../../lib/db'
import {
  APPLY_MODES,
  APPLICATION_STATUS_LABELS,
  ASSESSMENT_REVIEW_RESULTS,
  ASSESSMENT_TYPES,
  ASSESSMENT_TYPE_LABELS,
  EXPERIENCE_LEVELS,
  EXPERIENCE_LEVEL_LABELS,
  INTERVIEW_MODES,
  INTERVIEW_STATUSES,
  MESSAGE_KINDS,
  NOTE_TYPES,
  OPPORTUNITY_AUDIENCES,
  OPPORTUNITY_AUDIENCE_LABELS,
  OPPORTUNITY_TYPES,
  OPPORTUNITY_TYPE_LABELS,
  PIPELINE_CONFIG_STAGES,
  PUBLICATION_STATUS_LABELS,
  REVIEWABLE_APPLICATION_STATUSES,
  WORK_MODES,
  WORK_MODE_LABELS,
  addApplicationPrivateNote,
  assignApplicationMember,
  assignAssessmentToApplication,
  buildApplicationsCsv,
  configureOpportunityPipeline,
  createOpportunityAssessment,
  fetchOpportunityDetail,
  fetchOrgApplicationDetails,
  fetchOrgApplications,
  fetchOrgAssessments,
  fetchOrgOpportunities,
  getSignedResumeUrl,
  isLegalStageTransition,
  isSafeHttpUrl,
  reviewAssessmentSubmission,
  scheduleOpportunityInterview,
  sendApplicationMessage,
  setOpportunityStatus,
  updateApplicationStatus,
  updateOpportunityInterview,
  upsertOrgOpportunity,
  type ApplicationStatus,
  type ApplyMode,
  type AssessmentReviewResult,
  type AssessmentType,
  type ExperienceLevel,
  type InterviewMode,
  type InterviewStatus,
  type MessageKind,
  type NoteType,
  type OpportunityAssessmentRecord,
  type OpportunityAudience,
  type OpportunityType,
  type OrgApplicationDetail,
  type OrgApplicationSummary,
  type OrgOpportunityRow,
  type PublicationStatus,
  type ReviewableApplicationStatus,
  type WorkMode,
} from '../../lib/careers'
import {
  ORG_ROLE_LABELS,
  canAccessOrgInterviews,
  canAccessPlacementWorkspace,
  canManageOrgCareers,
  canPublishOrgCareers,
  canReviewOrgApplications,
  fetchOrgMembers,
  type Organization,
  type OrganizationMember,
} from '../../lib/organizations'
import { OrgAnalyticsPanel } from './OrgAnalyticsPanel'
import { OrgInterviewsPanel } from './OrgInterviewsPanel'
import { OrgPlacementPanel } from './OrgPlacementPanel'
import { PaymentCheckoutSheet } from './PaymentCheckoutSheet'
import {
  fetchOrgOpportunityPromotions,
  formatMinorInr,
  isPaymentsEnabled,
  requestOpportunityPromotion,
  type OpportunityPromotionRecord,
  type PaymentOrderRecord,
  type PromotionPlacementType,
} from '../../lib/monetization'

export type OrgCareersPanelProps = {
  organization: Organization
  colleges: College[]
  notify: (message: string) => void
}

type SubView = 'postings' | 'pipeline' | 'interviews' | 'analytics' | 'placement'
type JobFilterStatus = PublicationStatus | 'all'
type PipelineFilterStatus = ApplicationStatus | 'all'

type JobDraft = {
  opportunityId: string | null
  title: string
  summary: string
  description: string
  responsibilities: string
  qualifications: string
  skillsInput: string
  opportunityType: OpportunityType
  workMode: WorkMode
  location: string
  experienceLevel: ExperienceLevel
  compensationText: string
  compensationMin: string
  compensationMax: string
  openingsCount: string
  eligibilityNotes: string
  applyMode: ApplyMode
  applicationUrl: string
  audience: OpportunityAudience
  collegeId: string
  deadlineLocal: string
  allowResubmission: boolean
}

function emptyDraft(org: Organization): JobDraft {
  return {
    opportunityId: null,
    title: '',
    summary: '',
    description: '',
    responsibilities: '',
    qualifications: '',
    skillsInput: '',
    opportunityType: 'internship',
    workMode: 'onsite',
    location: '',
    experienceLevel: 'student',
    compensationText: '',
    compensationMin: '',
    compensationMax: '',
    openingsCount: '',
    eligibilityNotes: '',
    applyMode: 'campus',
    applicationUrl: '',
    audience: org.college_id ? 'college' : 'public',
    collegeId: org.college_id ?? '',
    deadlineLocal: '',
    allowResubmission: false,
  }
}

function toLocalDateTimeInput(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

export function OrgCareersPanel({
  organization,
  colleges,
  notify,
}: OrgCareersPanelProps) {
  const canManage = canManageOrgCareers(organization.my_role)
  const canPublish = canPublishOrgCareers(organization)
  const canReview = canReviewOrgApplications(organization.my_role)
  const canInterview = canAccessOrgInterviews(organization.my_role)
  const canPlacement = canAccessPlacementWorkspace(organization)
  const hasAnyAccess = canManage || canReview || canInterview
  const isSuspended = organization.verification_status === 'suspended'

  const [subView, setSubView] = useState<SubView>(() =>
    canManage || canReview ? 'postings' : 'interviews',
  )
  const [jobFilter, setJobFilter] = useState<JobFilterStatus>('all')
  const [jobs, setJobs] = useState<OrgOpportunityRow[]>([])
  const [jobsLoading, setJobsLoading] = useState(false)
  const [jobsError, setJobsError] = useState<string | null>(null)
  const [busyJobId, setBusyJobId] = useState<string | null>(null)
  const [orgMembers, setOrgMembers] = useState<OrganizationMember[]>([])

  // Editor state
  const [editorOpen, setEditorOpen] = useState(false)
  const [editorLoading, setEditorLoading] = useState(false)
  const [draft, setDraft] = useState<JobDraft>(() => emptyDraft(organization))
  const [savingJob, setSavingJob] = useState(false)

  // Pipeline stages & assessments manager per job
  const [configJobId, setConfigJobId] = useState<string | null>(null)
  const [configStages, setConfigStages] = useState<ApplicationStatus[]>(PIPELINE_CONFIG_STAGES)
  const [savingStages, setSavingStages] = useState(false)
  const [jobAssessments, setJobAssessments] = useState<OpportunityAssessmentRecord[]>([])
  const [assessTitle, setAssessTitle] = useState('')
  const [assessType, setAssessType] = useState<AssessmentType>('case_study')
  const [assessUrl, setAssessUrl] = useState('')
  const [assessInstructions, setAssessInstructions] = useState('')
  const [savingAssess, setSavingAssess] = useState(false)

  // Pipeline state
  const [pipelineView, setPipelineView] = useState<'list' | 'kanban'>('list')
  const [pipelineJobId, setPipelineJobId] = useState<string>('all')
  const [pipelineStatus, setPipelineStatus] = useState<PipelineFilterStatus>('all')
  const [pipelineSearch, setPipelineSearch] = useState('')
  const [applications, setApplications] = useState<OrgApplicationSummary[]>([])
  const [appsLoading, setAppsLoading] = useState(false)
  const [appsError, setAppsError] = useState<string | null>(null)

  // Dossier state
  const [selectedAppId, setSelectedAppId] = useState<string | null>(null)
  const [dossier, setDossier] = useState<OrgApplicationDetail | null>(null)
  const [dossierLoading, setDossierLoading] = useState(false)
  const [dossierError, setDossierError] = useState<string | null>(null)
  const [nextStatus, setNextStatus] = useState<ReviewableApplicationStatus>('screening')
  const [statusReason, setStatusReason] = useState('')
  const [updatingStatus, setUpdatingStatus] = useState(false)

  // Assignments
  const [assignUserId, setAssignUserId] = useState('')
  const [assignRole, setAssignRole] = useState<'recruiter' | 'reviewer'>('reviewer')
  const [assigning, setAssigning] = useState(false)

  // Interview scheduler inside dossier
  const [ivRoundNum, setIvRoundNum] = useState(1)
  const [ivRoundName, setIvRoundName] = useState('Technical Interview')
  const [ivScheduledLocal, setIvScheduledLocal] = useState('')
  const [ivDuration, setIvDuration] = useState(45)
  const [ivMode, setIvMode] = useState<InterviewMode>('online')
  const [ivMeetingUrl, setIvMeetingUrl] = useState('')
  const [ivVenue, setIvVenue] = useState('')
  const [ivInstructions, setIvInstructions] = useState('')
  const [ivPanelistIds, setIvPanelistIds] = useState<string[]>([])
  const [schedulingIv, setSchedulingIv] = useState(false)

  // Assessments assign/review in dossier
  const [dossierAssessments, setDossierAssessments] = useState<OpportunityAssessmentRecord[]>([])
  const [selectedAssignAssessId, setSelectedAssignAssessId] = useState('')
  const [reviewSubId, setReviewSubId] = useState<string | null>(null)
  const [reviewResult, setReviewResult] = useState<AssessmentReviewResult>('passed')
  const [reviewScoreLabel, setReviewScoreLabel] = useState('')
  const [reviewFeedbackText, setReviewFeedbackText] = useState('')
  const [releaseFeedback, setReleaseFeedback] = useState(false)

  // Candidate communication in dossier
  const [msgKind, setMsgKind] = useState<MessageKind>('message')
  const [msgBody, setMsgBody] = useState('')
  const [sendingMsg, setSendingMsg] = useState(false)

  // Private internal notes
  const [noteType, setNoteType] = useState<NoteType>('general')
  const [privateNote, setPrivateNote] = useState('')
  const [addingNote, setAddingNote] = useState(false)
  const [openingResume, setOpeningResume] = useState(false)

  // Promoted jobs state (Pass 6)
  const [promotions, setPromotions] = useState<OpportunityPromotionRecord[]>([])
  const [promoteJobId, setPromoteJobId] = useState<string | null>(null)
  const [promotePlacement, setPromotePlacement] = useState<PromotionPlacementType>('featured')
  const [promoteDuration, setPromoteDuration] = useState<7 | 14 | 30>(7)
  const [promoting, setPromoting] = useState(false)
  const [promoCheckoutOrder, setPromoCheckoutOrder] = useState<PaymentOrderRecord | null>(null)

  const loadJobs = useCallback(async (force = false) => {
    if (!canManage && !canReview) return
    setJobsLoading(true)
    setJobsError(null)
    try {
      const data = await fetchOrgOpportunities(organization.id, jobFilter, force)
      setJobs(data)
      if (canManage) {
        const prom = await fetchOrgOpportunityPromotions(organization.id)
        setPromotions(prom)
      }
    } catch (err) {
      setJobsError(friendlyMessage(err))
    } finally {
      setJobsLoading(false)
    }
  }, [canManage, canReview, organization.id, jobFilter])

  const loadMembers = useCallback(async () => {
    if (!canManage) return
    const list = await fetchOrgMembers(organization.id).catch(() => [])
    setOrgMembers(list.filter(m => m.status === 'active'))
  }, [canManage, organization.id])

  const loadApplications = useCallback(async () => {
    if (!canReview) return
    setAppsLoading(true)
    setAppsError(null)
    try {
      const data = await fetchOrgApplications({
        orgId: organization.id,
        opportunityId: pipelineJobId === 'all' ? null : pipelineJobId,
        status: pipelineStatus,
        search: pipelineSearch,
      })
      setApplications(data)
    } catch (err) {
      setAppsError(friendlyMessage(err))
    } finally {
      setAppsLoading(false)
    }
  }, [canReview, organization.id, pipelineJobId, pipelineStatus, pipelineSearch])

  useEffect(() => {
    setEditorOpen(false)
    setSelectedAppId(null)
    setDossier(null)
    setConfigJobId(null)
    setDraft(emptyDraft(organization))
    setSubView(canManage || canReview ? 'postings' : 'interviews')
  }, [organization.id, canManage, canReview])

  useEffect(() => {
    if (canManage || canReview) void loadJobs(false)
    if (canManage) void loadMembers()
  }, [canManage, canReview, loadJobs, loadMembers])

  useEffect(() => {
    if (subView === 'pipeline' && canReview) {
      void loadApplications()
    }
  }, [subView, canReview, loadApplications])

  const openJobConfig = async (jobId: string) => {
    if (configJobId === jobId) {
      setConfigJobId(null)
      return
    }
    setConfigJobId(jobId)
    try {
      const [detailPayload, assmts] = await Promise.all([
        fetchOpportunityDetail(jobId),
        fetchOrgAssessments(jobId),
      ])
      setConfigStages(
        detailPayload?.opportunity.pipeline_stages?.length
          ? detailPayload.opportunity.pipeline_stages
          : PIPELINE_CONFIG_STAGES,
      )
      setJobAssessments(assmts)
    } catch (err) {
      notify(friendlyMessage(err))
    }
  }

  const openDossier = async (applicationId: string) => {
    setSelectedAppId(applicationId)
    setDossierLoading(true)
    setDossierError(null)
    try {
      const data = await fetchOrgApplicationDetails(applicationId)
      setDossier(data)
      const cur = data.application.status === 'withdrawn' ? 'screening' : data.application.status
      setNextStatus(cur)
      setStatusReason(data.application.status_reason ?? '')
      setPrivateNote('')
      setIvRoundNum((data.interviews?.length ?? 0) + 1)
      const assmts = await fetchOrgAssessments(data.application.opportunity_id)
      setDossierAssessments(assmts)
      setSelectedAssignAssessId(assmts[0]?.id ?? '')
    } catch (err) {
      setDossierError(friendlyMessage(err))
      setDossier(null)
    } finally {
      setDossierLoading(false)
    }
  }

  const startCreate = () => {
    setDraft(emptyDraft(organization))
    setEditorOpen(true)
  }

  const startEdit = async (jobId: string) => {
    setEditorOpen(true)
    setEditorLoading(true)
    try {
      const payload = await fetchOpportunityDetail(jobId)
      if (!payload?.opportunity) {
        notify('Could not load opportunity details.')
        setEditorOpen(false)
        return
      }
      const o = payload.opportunity
      setDraft({
        opportunityId: o.id,
        title: o.title ?? '',
        summary: o.summary ?? '',
        description: o.description ?? '',
        responsibilities: o.responsibilities ?? '',
        qualifications: o.qualifications ?? '',
        skillsInput: Array.isArray(o.skills) ? o.skills.join(', ') : '',
        opportunityType: o.opportunity_type ?? 'internship',
        workMode: o.work_mode ?? 'onsite',
        location: o.location ?? '',
        experienceLevel: o.experience_level ?? 'entry',
        compensationText: o.compensation_text ?? '',
        compensationMin: o.compensation_min != null ? String(o.compensation_min) : '',
        compensationMax: o.compensation_max != null ? String(o.compensation_max) : '',
        openingsCount: o.openings_count != null ? String(o.openings_count) : '',
        eligibilityNotes: o.eligibility_notes ?? '',
        applyMode: o.apply_mode ?? 'campus',
        applicationUrl: o.application_url ?? '',
        audience: o.audience ?? 'public',
        collegeId: o.college_id ?? organization.college_id ?? '',
        deadlineLocal: toLocalDateTimeInput(o.deadline),
        allowResubmission: Boolean(o.allow_resubmission),
      })
    } catch (err) {
      notify(friendlyMessage(err))
      setEditorOpen(false)
    } finally {
      setEditorLoading(false)
    }
  }

  const handleSaveJob = async (publish: boolean) => {
    if (!canManage) return
    setSavingJob(true)
    try {
      const parsedMin = draft.compensationMin.trim() ? Number(draft.compensationMin.trim()) : null
      const parsedMax = draft.compensationMax.trim() ? Number(draft.compensationMax.trim()) : null
      const parsedOpenings = draft.openingsCount.trim() ? Number(draft.openingsCount.trim()) : null

      await upsertOrgOpportunity(
        {
          organization_id: organization.id,
          opportunity_id: draft.opportunityId,
          title: draft.title,
          summary: draft.summary || null,
          description: draft.description,
          responsibilities: draft.responsibilities,
          qualifications: draft.qualifications,
          skills: draft.skillsInput.split(',').map(s => s.trim()).filter(Boolean),
          opportunity_type: draft.opportunityType,
          work_mode: draft.workMode,
          location: draft.location || null,
          experience_level: draft.experienceLevel,
          compensation_text: draft.compensationText || null,
          compensation_min: parsedMin !== null && Number.isFinite(parsedMin) ? parsedMin : null,
          compensation_max: parsedMax !== null && Number.isFinite(parsedMax) ? parsedMax : null,
          openings_count: parsedOpenings !== null && Number.isFinite(parsedOpenings) ? parsedOpenings : null,
          eligibility_notes: draft.eligibilityNotes || null,
          apply_mode: draft.applyMode,
          application_url: draft.applicationUrl || null,
          audience: draft.audience,
          college_id:
            draft.audience === 'public'
              ? null
              : organization.college_id || draft.collegeId || null,
          deadline: draft.deadlineLocal ? new Date(draft.deadlineLocal).toISOString() : null,
          allow_resubmission: draft.allowResubmission,
          publish,
        },
        { canPublishVerified: canPublish, hasLinkedCollege: Boolean(organization.college_id) },
      )
      notify(publish ? 'Opportunity published.' : 'Draft saved.')
      setEditorOpen(false)
      await loadJobs(true)
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setSavingJob(false)
    }
  }

  const handleSaveStages = async (jobId: string) => {
    setSavingStages(true)
    try {
      await configureOpportunityPipeline({
        opportunityId: jobId,
        orgId: organization.id,
        stages: configStages,
      })
      notify('Pipeline stages saved.')
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setSavingStages(false)
    }
  }

  const handleCreateJobAssessment = async (e: FormEvent, jobId: string) => {
    e.preventDefault()
    setSavingAssess(true)
    try {
      await createOpportunityAssessment({
        opportunityId: jobId,
        orgId: organization.id,
        title: assessTitle,
        assessmentType: assessType,
        externalUrl: assessUrl || null,
        instructions: assessInstructions,
      })
      notify('Assessment added to role.')
      setAssessTitle('')
      setAssessUrl('')
      setAssessInstructions('')
      const list = await fetchOrgAssessments(jobId)
      setJobAssessments(list)
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setSavingAssess(false)
    }
  }

  const handleStatusChange = async (jobId: string, next: PublicationStatus) => {
    setBusyJobId(jobId)
    try {
      await setOpportunityStatus(jobId, organization.id, next)
      notify(`Opportunity updated to ${PUBLICATION_STATUS_LABELS[next]}.`)
      await loadJobs(true)
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setBusyJobId(null)
    }
  }

  const handleUpdateCandidateStatus = async (e: FormEvent) => {
    e.preventDefault()
    if (!dossier) return
    const check = isLegalStageTransition({
      fromStatus: dossier.application.status,
      toStatus: nextStatus,
      actorRole: organization.my_role,
      reason: statusReason,
      allowedStages: dossier.application.pipeline_stages,
    })
    if (!check.ok) {
      notify(check.reason || 'Invalid transition.')
      return
    }
    setUpdatingStatus(true)
    try {
      await updateApplicationStatus({
        applicationId: dossier.application.id,
        orgId: organization.id,
        status: nextStatus,
        reason: statusReason || null,
      })
      notify(`Candidate moved to ${APPLICATION_STATUS_LABELS[nextStatus]}.`)
      await openDossier(dossier.application.id)
      await loadApplications()
      void loadJobs(true)
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setUpdatingStatus(false)
    }
  }

  const handleAssignMember = async (e: FormEvent) => {
    e.preventDefault()
    if (!dossier || !assignUserId) return
    setAssigning(true)
    try {
      await assignApplicationMember({
        applicationId: dossier.application.id,
        orgId: organization.id,
        targetUserId: assignUserId,
        assignmentRole: assignRole,
      })
      notify('Hiring team assignment updated.')
      await openDossier(dossier.application.id)
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setAssigning(false)
    }
  }

  const handleRemoveAssignment = async (userId: string, role: 'recruiter' | 'reviewer') => {
    if (!dossier) return
    try {
      await assignApplicationMember({
        applicationId: dossier.application.id,
        orgId: organization.id,
        targetUserId: userId,
        assignmentRole: role,
        remove: true,
      })
      await openDossier(dossier.application.id)
    } catch (err) {
      notify(friendlyMessage(err))
    }
  }

  const handleScheduleInterview = async (e: FormEvent) => {
    e.preventDefault()
    if (!dossier || !ivScheduledLocal) return
    setSchedulingIv(true)
    try {
      await scheduleOpportunityInterview({
        applicationId: dossier.application.id,
        orgId: organization.id,
        roundNumber: ivRoundNum,
        roundName: ivRoundName,
        scheduledAt: new Date(ivScheduledLocal).toISOString(),
        durationMinutes: ivDuration,
        interviewMode: ivMode,
        meetingUrl: ivMode === 'online' ? ivMeetingUrl || null : null,
        venue: ivMode === 'in_person' ? ivVenue || null : null,
        candidateInstructions: ivInstructions,
        panelistIds: ivPanelistIds,
      })
      notify('Interview round scheduled and notifications sent.')
      setIvMeetingUrl('')
      setIvVenue('')
      setIvInstructions('')
      setIvPanelistIds([])
      await openDossier(dossier.application.id)
      await loadApplications()
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setSchedulingIv(false)
    }
  }

  const handleUpdateInterviewStatus = async (ivId: string, status: InterviewStatus) => {
    if (!dossier) return
    try {
      await updateOpportunityInterview({ interviewId: ivId, orgId: organization.id, status })
      notify(`Interview marked ${status}.`)
      await openDossier(dossier.application.id)
    } catch (err) {
      notify(friendlyMessage(err))
    }
  }

  const handleAssignAssessment = async () => {
    if (!dossier || !selectedAssignAssessId) return
    try {
      await assignAssessmentToApplication({
        assessmentId: selectedAssignAssessId,
        applicationId: dossier.application.id,
        orgId: organization.id,
      })
      notify('Assessment assigned to candidate.')
      await openDossier(dossier.application.id)
    } catch (err) {
      notify(friendlyMessage(err))
    }
  }

  const handleReviewAssessment = async (e: FormEvent, submissionId: string) => {
    e.preventDefault()
    if (!dossier) return
    try {
      await reviewAssessmentSubmission({
        submissionId,
        orgId: organization.id,
        reviewResult,
        scoreLabel: reviewScoreLabel || null,
        reviewerFeedback: reviewFeedbackText || null,
        releaseFeedback,
      })
      notify('Assessment review saved.')
      setReviewSubId(null)
      await openDossier(dossier.application.id)
    } catch (err) {
      notify(friendlyMessage(err))
    }
  }

  const handleSendCandidateMessage = async (e: FormEvent) => {
    e.preventDefault()
    if (!dossier || !msgBody.trim()) return
    setSendingMsg(true)
    try {
      await sendApplicationMessage({
        applicationId: dossier.application.id,
        orgId: organization.id,
        body: msgBody,
        messageKind: msgKind,
      })
      setMsgBody('')
      notify('Message sent to candidate.')
      await openDossier(dossier.application.id)
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setSendingMsg(false)
    }
  }

  const handleAddPrivateNote = async (e: FormEvent) => {
    e.preventDefault()
    if (!dossier || !privateNote.trim()) return
    setAddingNote(true)
    try {
      await addApplicationPrivateNote({
        applicationId: dossier.application.id,
        orgId: organization.id,
        note: privateNote,
        noteType,
      })
      setPrivateNote('')
      notify('Internal note saved.')
      await openDossier(dossier.application.id)
      await loadApplications()
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setAddingNote(false)
    }
  }

  const handleOpenResume = async (resumePath: string) => {
    setOpeningResume(true)
    try {
      const signed = await getSignedResumeUrl(resumePath, 180)
      window.open(signed, '_blank', 'noopener,noreferrer')
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setOpeningResume(false)
    }
  }

  const handleExportCsv = () => {
    if (applications.length === 0) return
    const csv = buildApplicationsCsv(applications)
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${organization.slug || 'campus'}-applications.csv`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
    notify('Candidate CSV downloaded.')
  }

  const totalOpenApps = useMemo(
    () => jobs.reduce((acc, row) => acc + (row.total_apps ?? 0), 0),
    [jobs],
  )

  const kanbanBuckets = useMemo(() => {
    const groups = new Map<ApplicationStatus, OrgApplicationSummary[]>()
    for (const app of applications) {
      const arr = groups.get(app.status) ?? []
      arr.push(app)
      groups.set(app.status, arr)
    }
    return [...groups.entries()]
  }, [applications])

  if (!hasAnyAccess) {
    return (
      <div className="org-card org-empty">
        <Lock size={24} />
        <p>
          Hiring & ATS tools are restricted to organization owners, admins, recruiters, assigned
          reviewers, and assigned interviewers.
        </p>
      </div>
    )
  }

  return (
    <div className="org-panel-stack">
      <div className="org-card">
        <div className="org-section-head">
          <div>
            <h3>Hiring & Recruitment ATS ({organization.name})</h3>
            <p className="org-muted">
              {canManage
                ? 'Full recruitment control: pipelines, interviews, assessments, collaboration, and analytics.'
                : canReview
                  ? 'Assigned Reviewer workspace — inspect candidates assigned to you and submit private feedback.'
                  : 'Interviewer workspace — view assigned interviews and record private hiring feedback.'}
            </p>
          </div>
          <div className="org-btn-row">
            {canManage && !isSuspended && (
              <button type="button" className="org-btn-primary" onClick={startCreate}>
                <Plus size={14} /> Post Opportunity
              </button>
            )}
            {(canManage || canReview) && (
              <button
                type="button"
                className="org-btn-secondary"
                onClick={() => (subView === 'pipeline' ? void loadApplications() : void loadJobs(true))}
                disabled={jobsLoading || appsLoading}
              >
                <RefreshCw size={14} className={jobsLoading || appsLoading ? 'spin' : ''} /> Refresh
              </button>
            )}
          </div>
        </div>

        {isSuspended && (
          <div className="org-info-banner" role="status">
            <Info size={16} />
            <span>This organization is suspended. New hiring posts and edits are disabled.</span>
          </div>
        )}

        {!isSuspended && organization.verification_status !== 'verified' && (
          <div className="org-info-banner" role="status">
            <Info size={16} />
            <span>
              Complete organization verification before publishing live roles. You can prepare
              drafts below until approval.
            </span>
          </div>
        )}

        <div className="org-subtabs">
          {(canManage || canReview) && (
            <button
              type="button"
              className={`org-tab ${subView === 'postings' ? 'active' : ''}`}
              onClick={() => setSubView('postings')}
            >
              <BriefcaseBusiness size={14} /> Postings ({jobs.length})
            </button>
          )}
          {canReview && (
            <button
              type="button"
              className={`org-tab ${subView === 'pipeline' ? 'active' : ''}`}
              onClick={() => setSubView('pipeline')}
            >
              <Users size={14} /> Applicant Pipeline ({totalOpenApps})
            </button>
          )}
          {canInterview && (
            <button
              type="button"
              className={`org-tab ${subView === 'interviews' ? 'active' : ''}`}
              onClick={() => setSubView('interviews')}
            >
              <CalendarClock size={14} /> My Interviews
            </button>
          )}
          {canManage && (
            <button
              type="button"
              className={`org-tab ${subView === 'analytics' ? 'active' : ''}`}
              onClick={() => setSubView('analytics')}
            >
              <BarChart3 size={14} /> Analytics
            </button>
          )}
          {canPlacement && (
            <button
              type="button"
              className={`org-tab ${subView === 'placement' ? 'active' : ''}`}
              onClick={() => setSubView('placement')}
            >
              <GraduationCap size={14} /> Placement Cell
            </button>
          )}
        </div>
      </div>

      {/* --------------------------------------------------- JOB EDITOR FORM */}
      {editorOpen && canManage && (
        <div className="org-card careers-editor-card">
          <div className="org-section-head">
            <h3>{draft.opportunityId ? 'Edit Opportunity' : 'New Opportunity Posting'}</h3>
            <button
              type="button"
              className="org-btn-secondary"
              onClick={() => setEditorOpen(false)}
              disabled={savingJob}
            >
              <X size={14} /> Close
            </button>
          </div>

          {editorLoading ? (
            <div className="org-empty">
              <Loader2 size={18} className="spin" /> Loading posting...
            </div>
          ) : (
            <form
              className="careers-editor-form"
              onSubmit={e => {
                e.preventDefault()
                void handleSaveJob(false)
              }}
            >
              <div className="org-form-grid">
                <label className="careers-field">
                  <span>Role Title *</span>
                  <input
                    type="text"
                    required
                    maxLength={140}
                    value={draft.title}
                    onChange={e => setDraft(d => ({ ...d, title: e.target.value }))}
                    placeholder="e.g., Frontend Engineering Intern"
                  />
                </label>

                <label className="careers-field">
                  <span>Opportunity Type</span>
                  <select
                    value={draft.opportunityType}
                    onChange={e =>
                      setDraft(d => ({ ...d, opportunityType: e.target.value as OpportunityType }))
                    }
                  >
                    {OPPORTUNITY_TYPES.map(t => (
                      <option key={t} value={t}>{OPPORTUNITY_TYPE_LABELS[t]}</option>
                    ))}
                  </select>
                </label>

                <label className="careers-field">
                  <span>Work Mode</span>
                  <select
                    value={draft.workMode}
                    onChange={e => setDraft(d => ({ ...d, workMode: e.target.value as WorkMode }))}
                  >
                    {WORK_MODES.map(m => (
                      <option key={m} value={m}>{WORK_MODE_LABELS[m]}</option>
                    ))}
                  </select>
                </label>

                <label className="careers-field">
                  <span>Experience Level</span>
                  <select
                    value={draft.experienceLevel}
                    onChange={e =>
                      setDraft(d => ({ ...d, experienceLevel: e.target.value as ExperienceLevel }))
                    }
                  >
                    {EXPERIENCE_LEVELS.map(lvl => (
                      <option key={lvl} value={lvl}>{EXPERIENCE_LEVEL_LABELS[lvl]}</option>
                    ))}
                  </select>
                </label>

                <label className="careers-field">
                  <span>Location</span>
                  <input
                    type="text"
                    maxLength={120}
                    value={draft.location}
                    onChange={e => setDraft(d => ({ ...d, location: e.target.value }))}
                  />
                </label>

                <label className="careers-field">
                  <span>Compensation / Stipend Label</span>
                  <input
                    type="text"
                    maxLength={100}
                    value={draft.compensationText}
                    onChange={e => setDraft(d => ({ ...d, compensationText: e.target.value }))}
                  />
                </label>

                <label className="careers-field">
                  <span>Openings Count</span>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    value={draft.openingsCount}
                    onChange={e => setDraft(d => ({ ...d, openingsCount: e.target.value }))}
                  />
                </label>

                <label className="careers-field">
                  <span>Application Deadline</span>
                  <input
                    type="datetime-local"
                    value={draft.deadlineLocal}
                    onChange={e => setDraft(d => ({ ...d, deadlineLocal: e.target.value }))}
                  />
                </label>

                <label className="careers-field">
                  <span>Audience Visibility</span>
                  <select
                    value={draft.audience}
                    onChange={e =>
                      setDraft(d => ({ ...d, audience: e.target.value as OpportunityAudience }))
                    }
                  >
                    {OPPORTUNITY_AUDIENCES.map(a => (
                      <option key={a} value={a}>{OPPORTUNITY_AUDIENCE_LABELS[a]}</option>
                    ))}
                  </select>
                </label>

                {draft.audience !== 'public' && !organization.college_id && (
                  <label className="careers-field">
                    <span>Target College *</span>
                    <select
                      value={draft.collegeId}
                      onChange={e => setDraft(d => ({ ...d, collegeId: e.target.value }))}
                    >
                      <option value="">Select college</option>
                      {colleges.map(c => (
                        <option key={c.id} value={c.id}>{c.name}</option>
                      ))}
                    </select>
                  </label>
                )}

                <label className="careers-field">
                  <span>Application Flow</span>
                  <select
                    value={draft.applyMode}
                    onChange={e =>
                      setDraft(d => ({ ...d, applyMode: e.target.value as ApplyMode }))
                    }
                  >
                    {APPLY_MODES.map(m => (
                      <option key={m} value={m}>
                        {m === 'campus' ? 'CAMPUS Apply (In-app ATS)' : 'External Portal URL'}
                      </option>
                    ))}
                  </select>
                </label>

                {draft.applyMode === 'external' && (
                  <label className="careers-field">
                    <span>External Application URL *</span>
                    <input
                      type="url"
                      required
                      value={draft.applicationUrl}
                      onChange={e => setDraft(d => ({ ...d, applicationUrl: e.target.value }))}
                      placeholder="https://..."
                    />
                  </label>
                )}
              </div>

              <label className="careers-field">
                <span>Short Summary</span>
                <input
                  type="text"
                  maxLength={300}
                  value={draft.summary}
                  onChange={e => setDraft(d => ({ ...d, summary: e.target.value }))}
                />
              </label>

              <label className="careers-field">
                <span>Role Description *</span>
                <textarea
                  rows={4}
                  required
                  maxLength={6000}
                  value={draft.description}
                  onChange={e => setDraft(d => ({ ...d, description: e.target.value }))}
                />
              </label>

              <div className="org-form-grid">
                <label className="careers-field">
                  <span>Responsibilities</span>
                  <textarea
                    rows={3}
                    maxLength={4000}
                    value={draft.responsibilities}
                    onChange={e => setDraft(d => ({ ...d, responsibilities: e.target.value }))}
                  />
                </label>
                <label className="careers-field">
                  <span>Qualifications</span>
                  <textarea
                    rows={3}
                    maxLength={4000}
                    value={draft.qualifications}
                    onChange={e => setDraft(d => ({ ...d, qualifications: e.target.value }))}
                  />
                </label>
              </div>

              <div className="org-form-grid">
                <label className="careers-field">
                  <span>Skills (comma-separated)</span>
                  <input
                    type="text"
                    value={draft.skillsInput}
                    onChange={e => setDraft(d => ({ ...d, skillsInput: e.target.value }))}
                  />
                </label>
                <label className="careers-field">
                  <span>Eligibility Notes (optional)</span>
                  <input
                    type="text"
                    maxLength={1000}
                    value={draft.eligibilityNotes}
                    onChange={e => setDraft(d => ({ ...d, eligibilityNotes: e.target.value }))}
                  />
                </label>
              </div>

              <label className="careers-checkbox">
                <input
                  type="checkbox"
                  checked={draft.allowResubmission}
                  onChange={e => setDraft(d => ({ ...d, allowResubmission: e.target.checked }))}
                />
                <span>Allow candidates to re-apply after withdrawing</span>
              </label>

              <div className="org-btn-row">
                <button type="submit" className="org-btn-secondary" disabled={savingJob}>
                  Save Draft
                </button>
                <button
                  type="button"
                  className="org-btn-primary"
                  disabled={savingJob || !canPublish}
                  onClick={() => void handleSaveJob(true)}
                >
                  <Check size={14} /> {canPublish ? 'Save & Publish' : 'Publish Locked (Unverified)'}
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {/* ------------------------------------------------------ POSTINGS TAB */}
      {subView === 'postings' && (canManage || canReview) && (
        <div className="org-panel-stack">
          <div className="org-card careers-filter-strip">
            {(['all', 'published', 'draft', 'paused', 'closed', 'archived'] as JobFilterStatus[]).map(st => (
              <button
                key={st}
                type="button"
                className={`org-tab ${jobFilter === st ? 'active' : ''}`}
                onClick={() => setJobFilter(st)}
              >
                {st === 'all' ? 'All' : PUBLICATION_STATUS_LABELS[st]}
              </button>
            ))}
          </div>

          {jobsLoading ? (
            <div className="org-empty">
              <Loader2 size={18} className="spin" /> Loading hiring postings...
            </div>
          ) : jobsError ? (
            <div className="org-error" role="alert">
              <span>{jobsError}</span>
            </div>
          ) : jobs.length === 0 ? (
            <div className="org-card org-empty">
              <BriefcaseBusiness size={26} />
              <p>No opportunity postings match this filter.</p>
            </div>
          ) : (
            jobs.map(job => (
              <article key={job.id} className="org-card careers-org-job-card">
                <div className="careers-org-job-top">
                  <div>
                    <div className="careers-org-name-row">
                      <strong>{job.title}</strong>
                      <span className="careers-pill">
                        {PUBLICATION_STATUS_LABELS[job.publication_status]}
                      </span>
                      <span className="careers-pill careers-pill--brand">
                        {OPPORTUNITY_TYPE_LABELS[job.opportunity_type] ?? job.opportunity_type}
                      </span>
                      <span className="careers-pill">
                        {WORK_MODE_LABELS[job.work_mode] ?? job.work_mode}
                      </span>
                    </div>
                    <p className="org-muted">
                      {OPPORTUNITY_AUDIENCE_LABELS[job.audience]}
                      {job.location ? ` • ${job.location}` : ''}
                      {job.compensation_text ? ` • ${job.compensation_text}` : ''}
                      {job.deadline ? ` • Deadline ${formatDate(job.deadline)}` : ''}
                    </p>
                  </div>

                  {canReview && (
                    <div className="careers-metrics-strip">
                      <span><strong>{job.total_apps}</strong> Total</span>
                      <span><strong>{job.new_apps}</strong> New</span>
                      <span><strong>{job.shortlisted_apps}</strong> Shortlisted</span>
                      <span><strong>{job.interview_apps}</strong> Interview</span>
                      <span><strong>{job.selected_apps}</strong> Selected</span>
                    </div>
                  )}
                </div>

                <div className="org-btn-row">
                  {canReview && (
                    <button
                      type="button"
                      className="org-btn-secondary"
                      onClick={() => {
                        setPipelineJobId(job.id)
                        setSubView('pipeline')
                      }}
                    >
                      <Users size={14} /> Review Applicants ({job.total_apps})
                    </button>
                  )}

                  {canManage && !isSuspended && (
                    <>
                      <button
                        type="button"
                        className="org-btn-secondary"
                        onClick={() => void openJobConfig(job.id)}
                      >
                        <SlidersHorizontal size={14} /> Pipeline & Assessments
                      </button>

                      <button
                        type="button"
                        className="org-btn-secondary"
                        disabled={busyJobId === job.id}
                        onClick={() => void startEdit(job.id)}
                      >
                        <Pencil size={14} /> Edit
                      </button>

                      {job.publication_status !== 'published' && job.publication_status !== 'archived' && (
                        <button
                          type="button"
                          className="org-btn-primary"
                          disabled={busyJobId === job.id || !canPublish}
                          onClick={() => void handleStatusChange(job.id, 'published')}
                        >
                          <Play size={14} /> Publish
                        </button>
                      )}

                      {isPaymentsEnabled() && job.publication_status === 'published' && canPublish && (
                        <button
                          type="button"
                          className="org-btn-secondary"
                          onClick={() => setPromoteJobId(cur => (cur === job.id ? null : job.id))}
                        >
                          <Sparkles size={14} /> Promote
                        </button>
                      )}

                      {job.publication_status === 'published' && (
                        <button
                          type="button"
                          className="org-btn-secondary"
                          disabled={busyJobId === job.id}
                          onClick={() => void handleStatusChange(job.id, 'paused')}
                        >
                          <Pause size={14} /> Pause
                        </button>
                      )}

                      {(job.publication_status === 'published' || job.publication_status === 'paused') && (
                        <button
                          type="button"
                          className="org-btn-secondary"
                          disabled={busyJobId === job.id}
                          onClick={() => void handleStatusChange(job.id, 'closed')}
                        >
                          <Square size={14} /> Close
                        </button>
                      )}

                      {job.publication_status !== 'archived' && (
                        <button
                          type="button"
                          className="org-btn-danger"
                          disabled={busyJobId === job.id}
                          onClick={() => void handleStatusChange(job.id, 'archived')}
                        >
                          <Archive size={14} /> Archive
                        </button>
                      )}
                    </>
                  )}
                </div>

                {configJobId === job.id && canManage && (
                  <div className="careers-config-drawer">
                    <div className="careers-subcard">
                      <h4>Configure Allowed Pipeline Stages</h4>
                      <div className="careers-consent-grid">
                        {PIPELINE_CONFIG_STAGES.map(st => {
                          const locked = st === 'applied' || st === 'rejected' || st === 'withdrawn'
                          const checked = configStages.includes(st)
                          return (
                            <label key={st} className="careers-checkbox">
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={locked}
                                onChange={e =>
                                  setConfigStages(prev =>
                                    e.target.checked
                                      ? [...prev, st]
                                      : prev.filter(x => x !== st),
                                  )
                                }
                              />
                              <span>{APPLICATION_STATUS_LABELS[st]}</span>
                            </label>
                          )
                        })}
                      </div>
                      <button
                        type="button"
                        className="org-btn-primary"
                        disabled={savingStages}
                        onClick={() => void handleSaveStages(job.id)}
                      >
                        {savingStages ? 'Saving...' : 'Save Stages'}
                      </button>
                    </div>

                    <form className="careers-subcard" onSubmit={e => void handleCreateJobAssessment(e, job.id)}>
                      <h4><ClipboardList size={14} /> Screening Assessments ({jobAssessments.length})</h4>
                      {jobAssessments.map(a => (
                        <div key={a.id} className="careers-note-item">
                          <strong>{a.title}</strong> ({ASSESSMENT_TYPE_LABELS[a.assessment_type]})
                        </div>
                      ))}
                      <div className="org-form-grid">
                        <input
                          type="text"
                          required
                          placeholder="Assessment title"
                          value={assessTitle}
                          onChange={e => setAssessTitle(e.target.value)}
                        />
                        <select
                          value={assessType}
                          onChange={e => setAssessType(e.target.value as AssessmentType)}
                        >
                          {ASSESSMENT_TYPES.map(t => (
                            <option key={t} value={t}>{ASSESSMENT_TYPE_LABELS[t]}</option>
                          ))}
                        </select>
                        <input
                          type="url"
                          placeholder="External test link (optional)"
                          value={assessUrl}
                          onChange={e => setAssessUrl(e.target.value)}
                        />
                      </div>
                      <input
                        type="text"
                        placeholder="Instructions for candidates"
                        value={assessInstructions}
                        onChange={e => setAssessInstructions(e.target.value)}
                      />
                      <button type="submit" className="org-btn-secondary" disabled={savingAssess}>
                        <Plus size={14} /> Add Assessment
                      </button>
                    </form>
                  </div>
                )}
              </article>
            ))
          )}
        </div>
      )}

      {/* -------------------------------------------------- PIPELINE & ATS TAB */}
      {subView === 'pipeline' && canReview && (
        <div className="careers-ats-layout">
          <div className="org-card careers-ats-controls">
            <div className="careers-filters-row">
              <div className="careers-search-wrap">
                <Search size={15} />
                <input
                  type="search"
                  value={pipelineSearch}
                  onChange={e => setPipelineSearch(e.target.value)}
                  placeholder="Search candidate name, @handle, or role..."
                  aria-label="Search candidates"
                />
              </div>

              <select
                aria-label="Filter pipeline by posting"
                value={pipelineJobId}
                onChange={e => setPipelineJobId(e.target.value)}
              >
                <option value="all">All Roles</option>
                {jobs.map(j => (
                  <option key={j.id} value={j.id}>{j.title}</option>
                ))}
              </select>

              <select
                aria-label="Filter pipeline by status"
                value={pipelineStatus}
                onChange={e => setPipelineStatus(e.target.value as PipelineFilterStatus)}
              >
                <option value="all">All Stages</option>
                {REVIEWABLE_APPLICATION_STATUSES.map(st => (
                  <option key={st} value={st}>{APPLICATION_STATUS_LABELS[st]}</option>
                ))}
              </select>

              <button
                type="button"
                className="org-btn-secondary"
                onClick={() => setPipelineView(v => (v === 'list' ? 'kanban' : 'list'))}
              >
                {pipelineView === 'list' ? <Kanban size={14} /> : <ListIcon size={14} />}
                <span>{pipelineView === 'list' ? 'Board View' : 'List View'}</span>
              </button>

              <button
                type="button"
                className="org-btn-secondary"
                disabled={applications.length === 0}
                onClick={handleExportCsv}
              >
                <Download size={14} /> CSV
              </button>
            </div>
          </div>

          {pipelineView === 'kanban' && !selectedAppId && (
            <div className="careers-kanban-board" data-no-page-swipe="true">
              {kanbanBuckets.length === 0 ? (
                <div className="org-card org-empty">
                  <p>No active applications match these filters.</p>
                </div>
              ) : (
                kanbanBuckets.map(([stage, items]) => (
                  <div key={stage} className="org-card careers-kanban-col">
                    <div className="careers-kanban-head">
                      <strong>{APPLICATION_STATUS_LABELS[stage]}</strong>
                      <span className="careers-pill">{items.length}</span>
                    </div>
                    <div className="careers-kanban-items">
                      {items.map(app => (
                        <button
                          key={app.application_id}
                          type="button"
                          className="careers-kanban-card"
                          onClick={() => void openDossier(app.application_id)}
                        >
                          <strong>{app.applicant_name || `@${app.applicant_username}`}</strong>
                          <small>{app.opportunity_title}</small>
                          <small>{formatDate(app.submitted_at)}</small>
                        </button>
                      ))}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {(pipelineView === 'list' || selectedAppId) && (
            <div className="careers-ats-split">
              <div className="careers-ats-list">
                {appsLoading ? (
                  <div className="org-empty">
                    <Loader2 size={18} className="spin" /> Loading candidates...
                  </div>
                ) : appsError ? (
                  <div className="org-error" role="alert">
                    <span>{appsError}</span>
                  </div>
                ) : applications.length === 0 ? (
                  <div className="org-card org-empty">
                    <Users size={24} />
                    <p>No active applications match these filters.</p>
                  </div>
                ) : (
                  applications.map(app => (
                    <button
                      key={app.application_id}
                      type="button"
                      className={`org-card careers-candidate-row ${selectedAppId === app.application_id ? 'active' : ''}`}
                      onClick={() => void openDossier(app.application_id)}
                    >
                      <div className="careers-org-name-row">
                        <strong>{app.applicant_name || app.applicant_username || 'Student Applicant'}</strong>
                        <span className="careers-pill">
                          {APPLICATION_STATUS_LABELS[app.status]}
                        </span>
                      </div>
                      <small className="org-muted">
                        {app.applicant_username ? `@${app.applicant_username}` : ''} • {app.opportunity_title}
                      </small>
                      <small className="org-muted">
                        {[app.college_name, app.course, app.graduation_year ? `Class of ${app.graduation_year}` : null]
                          .filter(Boolean)
                          .join(' • ') || 'Campus Profile'}
                      </small>
                      <div className="careers-candidate-meta">
                        <span>Applied {formatDate(app.submitted_at)}</span>
                        {app.resume_filename && <span>• Resume</span>}
                        {app.notes_count > 0 && <span>• {app.notes_count} note(s)</span>}
                      </div>
                    </button>
                  ))
                )}
              </div>

              {selectedAppId && (
                <div className="org-card careers-dossier">
                  {dossierLoading ? (
                    <div className="org-empty">
                      <Loader2 size={18} className="spin" /> Loading candidate dossier...
                    </div>
                  ) : dossierError ? (
                    <div className="org-error" role="alert">
                      <span>{dossierError}</span>
                    </div>
                  ) : dossier && (
                    <div className="careers-dossier-body">
                      <div className="org-section-head">
                        <div>
                          <h3>
                            {dossier.application.applicant_name || dossier.application.applicant_username}
                          </h3>
                          <p className="org-muted">
                            Applying for <strong>{dossier.application.opportunity_title}</strong>
                            {dossier.application.applicant_username
                              ? ` • @${dossier.application.applicant_username}`
                              : ''}
                          </p>
                        </div>
                        <button
                          type="button"
                          className="org-btn-secondary"
                          onClick={() => setSelectedAppId(null)}
                        >
                          <X size={14} /> Close
                        </button>
                      </div>

                      <p className="org-muted">
                        {[
                          dossier.application.applicant_college_name,
                          dossier.application.applicant_department,
                          dossier.application.applicant_course,
                          dossier.application.applicant_graduation_year
                            ? `Class of ${dossier.application.applicant_graduation_year}`
                            : null,
                        ]
                          .filter(Boolean)
                          .join(' • ')}
                      </p>

                      {dossier.application.candidate_profile_snapshot?.headline && (
                        <p className="careers-detail-summary">
                          {dossier.application.candidate_profile_snapshot.headline}
                        </p>
                      )}

                      {Boolean(dossier.application.candidate_profile_snapshot?.skills?.length) && (
                        <div className="careers-skill-tags">
                          {dossier.application.candidate_profile_snapshot!.skills!.map(sk => (
                            <span key={sk} className="careers-skill-chip">{sk}</span>
                          ))}
                        </div>
                      )}

                      <div className="org-btn-row">
                        {dossier.application.resume_path && (
                          <button
                            type="button"
                            className="org-btn-secondary"
                            disabled={openingResume}
                            onClick={() => void handleOpenResume(dossier.application.resume_path!)}
                          >
                            <FileText size={14} />
                            {openingResume
                              ? 'Opening Resume...'
                              : `Resume (${dossier.application.resume_filename || 'file'})`}
                          </button>
                        )}
                        {isSafeHttpUrl(dossier.application.portfolio_url) && (
                          <a href={dossier.application.portfolio_url!} target="_blank" rel="noopener noreferrer" className="org-btn-secondary">
                            Portfolio <ExternalLink size={13} />
                          </a>
                        )}
                        {isSafeHttpUrl(dossier.application.github_url) && (
                          <a href={dossier.application.github_url!} target="_blank" rel="noopener noreferrer" className="org-btn-secondary">
                            GitHub <ExternalLink size={13} />
                          </a>
                        )}
                        {isSafeHttpUrl(dossier.application.linkedin_url) && (
                          <a href={dossier.application.linkedin_url!} target="_blank" rel="noopener noreferrer" className="org-btn-secondary">
                            LinkedIn <ExternalLink size={13} />
                          </a>
                        )}
                      </div>

                      {dossier.application.cover_letter && (
                        <div className="careers-detail-section">
                          <h4>Cover Note</h4>
                          <p className="careers-prose">{dossier.application.cover_letter}</p>
                        </div>
                      )}

                      {/* Shared Projects / Experience */}
                      {Boolean(dossier.application.candidate_profile_snapshot?.projects?.length) && (
                        <div className="careers-subcard">
                          <h4>Shared Projects</h4>
                          {dossier.application.candidate_profile_snapshot!.projects!.map((pr, idx) => (
                            <div key={idx} className="careers-note-item">
                              <strong>{pr.title}</strong> {pr.tech && <small>({pr.tech})</small>}
                              <p>{pr.summary}</p>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Team Assignment (Recruiter & Reviewer) */}
                      {canManage && (
                        <form className="careers-subcard" onSubmit={handleAssignMember}>
                          <h4><UserPlus size={14} /> Assigned Hiring Team</h4>
                          {dossier.assignments && dossier.assignments.length > 0 && (
                            <div className="careers-pill-row">
                              {dossier.assignments.map(a => (
                                <span key={a.id} className="careers-pill">
                                  {a.full_name || `@${a.username}`} ({a.assignment_role})
                                  <button
                                    type="button"
                                    className="careers-clear-file"
                                    aria-label="Remove assignment"
                                    onClick={() => void handleRemoveAssignment(a.user_id, a.assignment_role)}
                                  >
                                    <X size={11} />
                                  </button>
                                </span>
                              ))}
                            </div>
                          )}
                          <div className="careers-filters-row">
                            <select
                              value={assignUserId}
                              onChange={e => setAssignUserId(e.target.value)}
                            >
                              <option value="">Select team member...</option>
                              {orgMembers
                                .filter(m => ['owner', 'admin', 'recruiter', 'reviewer'].includes(m.role))
                                .map(m => (
                                  <option key={m.user_id} value={m.user_id}>
                                    {m.full_name || `@${m.username}`} ({ORG_ROLE_LABELS[m.role]})
                                  </option>
                                ))}
                            </select>
                            <select
                              value={assignRole}
                              onChange={e => setAssignRole(e.target.value as 'recruiter' | 'reviewer')}
                            >
                              <option value="reviewer">Reviewer</option>
                              <option value="recruiter">Owner / Recruiter</option>
                            </select>
                            <button type="submit" className="org-btn-secondary" disabled={assigning || !assignUserId}>
                              Assign
                            </button>
                          </div>
                        </form>
                      )}

                      {/* Validated Pipeline Stage Update */}
                      <form className="careers-dossier-form" onSubmit={handleUpdateCandidateStatus}>
                        <h4>Recruitment Stage</h4>
                        <div className="org-form-grid">
                          <label className="careers-field">
                            <span>Next Stage</span>
                            <select
                              value={nextStatus}
                              onChange={e =>
                                setNextStatus(e.target.value as ReviewableApplicationStatus)
                              }
                            >
                              {REVIEWABLE_APPLICATION_STATUSES.map(st => (
                                <option key={st} value={st}>{APPLICATION_STATUS_LABELS[st]}</option>
                              ))}
                            </select>
                          </label>
                          <label className="careers-field">
                            <span>Applicant-Visible Reason / Note</span>
                            <input
                              type="text"
                              maxLength={500}
                              value={statusReason}
                              onChange={e => setStatusReason(e.target.value)}
                              placeholder="Optional update shown to applicant"
                            />
                          </label>
                        </div>
                        <button type="submit" className="org-btn-primary" disabled={updatingStatus}>
                          {updatingStatus ? 'Updating...' : 'Update Pipeline Stage'}
                        </button>
                      </form>

                      {/* Interview Management */}
                      <div className="careers-subcard">
                        <h4><CalendarClock size={14} /> Interviews ({dossier.interviews?.length ?? 0})</h4>
                        {dossier.interviews?.map(iv => (
                          <div key={iv.id} className="careers-note-item">
                            <div className="careers-note-meta">
                              <strong>Round {iv.round_number}: {iv.round_name} ({iv.status})</strong>
                              <small>{formatDate(iv.scheduled_at)} • {iv.interview_mode}</small>
                            </div>
                            <div className="org-btn-row">
                              {canManage && iv.status !== 'completed' && (
                                <button
                                  type="button"
                                  className="org-btn-secondary"
                                  onClick={() => void handleUpdateInterviewStatus(iv.id, 'completed')}
                                >
                                  Complete
                                </button>
                              )}
                              {canManage && iv.status !== 'cancelled' && (
                                <button
                                  type="button"
                                  className="org-btn-danger"
                                  onClick={() => void handleUpdateInterviewStatus(iv.id, 'cancelled')}
                                >
                                  Cancel
                                </button>
                              )}
                            </div>
                          </div>
                        ))}

                        {canManage && (
                          <form className="careers-editor-form" onSubmit={handleScheduleInterview}>
                            <div className="org-form-grid">
                              <input
                                type="number"
                                min={1}
                                value={ivRoundNum}
                                onChange={e => setIvRoundNum(Number(e.target.value))}
                                placeholder="Round #"
                              />
                              <input
                                type="text"
                                required
                                value={ivRoundName}
                                onChange={e => setIvRoundName(e.target.value)}
                                placeholder="Round title"
                              />
                              <input
                                type="datetime-local"
                                required
                                value={ivScheduledLocal}
                                onChange={e => setIvScheduledLocal(e.target.value)}
                              />
                              <select
                                value={ivMode}
                                onChange={e => setIvMode(e.target.value as InterviewMode)}
                              >
                                {INTERVIEW_MODES.map(m => (
                                  <option key={m} value={m}>{m === 'online' ? 'Online' : 'In Person'}</option>
                                ))}
                              </select>
                            </div>
                            {ivMode === 'online' ? (
                              <input
                                type="url"
                                value={ivMeetingUrl}
                                onChange={e => setIvMeetingUrl(e.target.value)}
                                placeholder="Meeting URL (https://...)"
                              />
                            ) : (
                              <input
                                type="text"
                                value={ivVenue}
                                onChange={e => setIvVenue(e.target.value)}
                                placeholder="Interview room / venue"
                              />
                            )}
                            <input
                              type="text"
                              value={ivInstructions}
                              onChange={e => setIvInstructions(e.target.value)}
                              placeholder="Candidate preparation instructions"
                            />
                            {orgMembers.length > 0 && (
                              <div className="careers-consent-grid">
                                {orgMembers
                                  .filter(m => ['owner', 'admin', 'recruiter', 'reviewer', 'interviewer'].includes(m.role))
                                  .map(m => (
                                    <label key={m.user_id} className="careers-checkbox">
                                      <input
                                        type="checkbox"
                                        checked={ivPanelistIds.includes(m.user_id)}
                                        onChange={e =>
                                          setIvPanelistIds(prev =>
                                            e.target.checked
                                              ? [...prev, m.user_id]
                                              : prev.filter(id => id !== m.user_id),
                                          )
                                        }
                                      />
                                      <span>{m.full_name || `@${m.username}`}</span>
                                    </label>
                                  ))}
                              </div>
                            )}
                            <button type="submit" className="org-btn-secondary" disabled={schedulingIv}>
                              <Plus size={14} /> Schedule Interview Round
                            </button>
                          </form>
                        )}
                      </div>

                      {/* Assessments & Reviews */}
                      <div className="careers-subcard">
                        <h4><ClipboardList size={14} /> Assessments ({dossier.assessments?.length ?? 0})</h4>
                        {dossierAssessments.length > 0 && (
                          <div className="careers-filters-row">
                            <select
                              value={selectedAssignAssessId}
                              onChange={e => setSelectedAssignAssessId(e.target.value)}
                            >
                              {dossierAssessments.map(a => (
                                <option key={a.id} value={a.id}>{a.title}</option>
                              ))}
                            </select>
                            <button type="button" className="org-btn-secondary" onClick={() => void handleAssignAssessment()}>
                              Assign Assessment
                            </button>
                          </div>
                        )}
                        {dossier.assessments?.map(sub => (
                          <div key={sub.id} className="careers-note-item">
                            <div className="careers-note-meta">
                              <strong>{sub.assessment_title} ({sub.submission_status})</strong>
                              <small>Result: {sub.review_result}</small>
                            </div>
                            {sub.submission_url && isSafeHttpUrl(sub.submission_url) && (
                              <a href={sub.submission_url} target="_blank" rel="noopener noreferrer" className="careers-inline-link">
                                Open Submission <ExternalLink size={12} />
                              </a>
                            )}
                            {sub.candidate_notes && <p>{sub.candidate_notes}</p>}
                            {reviewSubId === sub.id ? (
                              <form className="careers-editor-form" onSubmit={e => void handleReviewAssessment(e, sub.id)}>
                                <select value={reviewResult} onChange={e => setReviewResult(e.target.value as AssessmentReviewResult)}>
                                  {ASSESSMENT_REVIEW_RESULTS.map(r => (
                                    <option key={r} value={r}>{r}</option>
                                  ))}
                                </select>
                                <input type="text" placeholder="Score label (e.g. 90/100)" value={reviewScoreLabel} onChange={e => setReviewScoreLabel(e.target.value)} />
                                <input type="text" placeholder="Evaluation notes" value={reviewFeedbackText} onChange={e => setReviewFeedbackText(e.target.value)} />
                                <label className="careers-checkbox">
                                  <input type="checkbox" checked={releaseFeedback} onChange={e => setReleaseFeedback(e.target.checked)} />
                                  <span>Share feedback with candidate</span>
                                </label>
                                <button type="submit" className="org-btn-primary">Save Assessment Review</button>
                              </form>
                            ) : (
                              <button type="button" className="org-btn-secondary" onClick={() => setReviewSubId(sub.id)}>
                                Grade / Review
                              </button>
                            )}
                          </div>
                        ))}
                      </div>

                      {/* Candidate Communication */}
                      <div className="careers-subcard">
                        <h4><MessageSquare size={14} /> Candidate Messages</h4>
                        <div className="careers-msg-thread">
                          {(!dossier.messages || dossier.messages.length === 0) ? (
                            <p className="org-muted">No messages exchanged yet.</p>
                          ) : (
                            dossier.messages.map(m => (
                              <div key={m.id} className={`careers-msg-bubble ${m.sender_role}`}>
                                <div className="careers-note-meta">
                                  <strong>{m.sender_label}</strong>
                                  <small>{formatDate(m.created_at)}</small>
                                </div>
                                <p>{m.body}</p>
                              </div>
                            ))
                          )}
                        </div>
                        <form className="careers-editor-form" onSubmit={handleSendCandidateMessage}>
                          <select value={msgKind} onChange={e => setMsgKind(e.target.value as MessageKind)}>
                            {MESSAGE_KINDS.map(k => (
                              <option key={k} value={k}>{k.replace('_', ' ')}</option>
                            ))}
                          </select>
                          <div className="careers-msg-compose">
                            <input
                              type="text"
                              maxLength={2000}
                              value={msgBody}
                              onChange={e => setMsgBody(e.target.value)}
                              placeholder="Send message as Hiring Team (keeps personal contact private)..."
                            />
                            <button type="submit" className="org-btn-primary" disabled={sendingMsg || !msgBody.trim()}>
                              <Send size={14} />
                            </button>
                          </div>
                        </form>
                      </div>

                      {/* Private Internal Reviewer Notes */}
                      <form className="careers-private-notes" onSubmit={handleAddPrivateNote}>
                        <div className="careers-private-header">
                          <Lock size={14} />
                          <strong>Internal Team Notes (Private — Never Shown to Applicants)</strong>
                        </div>
                        <div className="careers-notes-feed">
                          {dossier.notes.length === 0 ? (
                            <p className="org-muted">No internal notes yet.</p>
                          ) : (
                            dossier.notes.map(note => (
                              <div key={note.id} className="careers-note-item">
                                <div className="careers-note-meta">
                                  <strong>
                                    {note.author_name || note.author_username || 'Reviewer'}
                                    {note.note_type ? ` • ${note.note_type}` : ''}
                                  </strong>
                                  <small>{formatDate(note.created_at)}</small>
                                </div>
                                <p>{note.note}</p>
                              </div>
                            ))
                          )}
                        </div>
                        <select value={noteType} onChange={e => setNoteType(e.target.value as NoteType)}>
                          {NOTE_TYPES.map(nt => (
                            <option key={nt} value={nt}>{nt.replace('_', ' ')}</option>
                          ))}
                        </select>
                        <div className="careers-note-composer">
                          <textarea
                            rows={2}
                            maxLength={2000}
                            value={privateNote}
                            onChange={e => setPrivateNote(e.target.value)}
                            placeholder="Write an internal evaluation note for your hiring team..."
                          />
                          <button
                            type="submit"
                            className="org-btn-secondary"
                            disabled={addingNote || !privateNote.trim()}
                          >
                            <MessageSquarePlus size={14} /> Add Internal Note
                          </button>
                        </div>
                      </form>

                      {dossier.history.length > 0 && (
                        <div className="careers-timeline">
                          <h4>Immutable Audit History</h4>
                          <ul>
                            {dossier.history.map(item => (
                              <li key={item.id}>
                                <strong>
                                  {item.new_status
                                    ? APPLICATION_STATUS_LABELS[item.new_status]
                                    : item.action.replace('_', ' ')}
                                </strong>
                                <span>
                                  {item.actor_username ? `@${item.actor_username} • ` : ''}
                                  {formatDate(item.created_at)}
                                </span>
                                {item.details && <small>{item.details}</small>}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* -------------------------------------------------- MY INTERVIEWS TAB */}
      {subView === 'interviews' && canInterview && (
        <OrgInterviewsPanel orgId={organization.id} orgName={organization.name} notify={notify} />
      )}

      {/* -------------------------------------------------- ANALYTICS TAB */}
      {subView === 'analytics' && canManage && (
        <OrgAnalyticsPanel orgId={organization.id} orgName={organization.name} />
      )}

      {/* -------------------------------------------------- PLACEMENT CELL TAB */}
      {subView === 'placement' && canPlacement && (
        <OrgPlacementPanel organization={organization} notify={notify} />
      )}

      {isPaymentsEnabled() && promoteJobId && canManage && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Promote Opportunity">
          <form
            className="org-card careers-checkout-modal careers-editor-form"
            onSubmit={e => {
              e.preventDefault()
              setPromoting(true)
              void requestOpportunityPromotion({
                opportunityId: promoteJobId,
                placementType: promotePlacement,
                durationDays: promoteDuration,
              })
                .then(res => {
                  setPromoteJobId(null)
                  setPromoCheckoutOrder(res.order)
                  void loadJobs(true)
                })
                .catch(err => notify(friendlyMessage(err)))
                .finally(() => setPromoting(false))
            }}
          >
            <div className="org-section-head">
              <h4><Sparkles size={15} /> Promote Verified Listing</h4>
              <button type="button" className="org-btn-secondary" onClick={() => setPromoteJobId(null)}>
                <X size={14} /> Close
              </button>
            </div>
            <p className="org-muted">
              Promoted placements require verified payment and brief moderation approval before appearing with a clear Sponsored label.
            </p>
            <div className="org-form-grid">
              <label className="careers-field">
                <span>Placement Tier</span>
                <select value={promotePlacement} onChange={e => setPromotePlacement(e.target.value as PromotionPlacementType)}>
                  <option value="featured">Featured (1x base)</option>
                  <option value="priority">Priority Search (2x base)</option>
                  <option value="sponsored">Sponsored Banner (3x base)</option>
                </select>
              </label>
              <label className="careers-field">
                <span>Duration</span>
                <select value={promoteDuration} onChange={e => setPromoteDuration(Number(e.target.value) as 7 | 14 | 30)}>
                  <option value={7}>7 Days</option>
                  <option value={14}>14 Days</option>
                  <option value={30}>30 Days</option>
                </select>
              </label>
            </div>
            {promotions.filter(p => p.opportunity_id === promoteJobId).length > 0 && (
              <div className="careers-subcard">
                <h4>Existing Promotions</h4>
                {promotions
                  .filter(p => p.opportunity_id === promoteJobId)
                  .map(p => (
                    <div key={p.id} className="careers-dept-row">
                      <span>{p.placement_type} ({p.duration_days}d) • {formatMinorInr(p.amount_minor)}</span>
                      <strong>{p.status} · {p.impressions_count} views</strong>
                    </div>
                  ))}
              </div>
            )}
            <button type="submit" className="org-btn-primary careers-full-btn" disabled={promoting}>
              {promoting ? 'Creating Promotion Order...' : 'Proceed to Checkout'}
            </button>
          </form>
        </div>
      )}

      {isPaymentsEnabled() && (
        <PaymentCheckoutSheet
          order={promoCheckoutOrder}
          title="Promoted Listing Checkout"
          onClose={() => setPromoCheckoutOrder(null)}
          onVerified={() => {
            setPromoCheckoutOrder(null)
            void loadJobs(true)
          }}
          notify={notify}
        />
      )}
    </div>
  )
}
