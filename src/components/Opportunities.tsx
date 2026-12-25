import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import {
  ArrowLeft,
  BadgeCheck,
  Bookmark,
  BookmarkCheck,
  BriefcaseBusiness,
  Building2,
  CalendarClock,
  CheckCircle2,
  Clock3,
  ExternalLink,
  FileText,
  Globe,
  Loader2,
  MapPin,
  MessageSquare,
  RefreshCw,
  Search,
  Send,
  Share2,
  Sparkles,
  Upload,
  X,
} from 'lucide-react'
import * as db from '../lib/db'
import { popSubviewEntry } from '../lib/navHistory'
import { CandidateCareerProfilePanel } from './CandidateCareerProfilePanel'
import {
  fetchActiveOpportunityPromotions,
  type ActiveOpportunityPromotionBadge,
} from '../lib/monetization'
import {
  APPLICATION_STATUS_LABELS,
  ASSESSMENT_TYPE_LABELS,
  EXPERIENCE_LEVELS,
  EXPERIENCE_LEVEL_LABELS,
  OPPORTUNITY_AUDIENCE_LABELS,
  OPPORTUNITY_TYPES,
  OPPORTUNITY_TYPE_LABELS,
  WORK_MODES,
  WORK_MODE_LABELS,
  applyToOpportunity,
  deleteCareerResume,
  fetchApplicationMessages,
  fetchMyApplicationHistory,
  fetchMyApplications,
  fetchMyStudentAssessments,
  fetchMyStudentInterviews,
  fetchOpportunities,
  fetchOpportunityDetail,
  isSafeHttpUrl,
  recordOpportunityExternalClick,
  respondToJobOffer,
  sendApplicationMessage,
  submitCandidateAssessment,
  toggleSavedOpportunity,
  uploadCareerResume,
  validateApplicationInput,
  validateResumeFile,
  withdrawApplication,
  type ApplicationHistoryItem,
  type ApplicationMessage,
  type ApplicationStatus,
  type CareerDiscoveryScope,
  type CareerSort,
  type ExperienceLevel,
  type MyApplicationRow,
  type MyStudentInterviewRow,
  type OpportunityDetailPayload,
  type OpportunitySummary,
  type OpportunityType,
  type StudentAssessmentRow,
  type WorkMode,
} from '../lib/careers'

type Identity = { id: string; name: string; username: string; initials: string }

export type OpportunitiesProps = {
  identity: Identity | null
  configured: boolean
  myCollegeId: string | null
  requireAuth: (reason: string, returnTo?: string) => boolean
  notify: (message: string) => void
  openOpportunityKey: string | null
  setOpenOpportunityKey: (slugOrId: string | null) => void
}

type DiscoveryTab = 'explore' | 'internships' | 'college' | 'remote' | 'saved' | 'applications' | 'profile'

const DISCOVERY_TABS: { key: DiscoveryTab; label: string }[] = [
  { key: 'explore', label: 'Explore' },
  { key: 'internships', label: 'Internships' },
  { key: 'college', label: 'My College' },
  { key: 'remote', label: 'Remote' },
  { key: 'saved', label: 'Saved' },
  { key: 'applications', label: 'My Applications' },
  { key: 'profile', label: 'Career Profile' },
]

function formatShortDate(iso: string | null | undefined): string | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return null
  return new Date(ms).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
}

function formatDateTime(iso: string | null | undefined): string | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return null
  return new Date(ms).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

function appStatusTone(status: ApplicationStatus): string {
  switch (status) {
    case 'selected':
    case 'offer_accepted':
      return 'careers-pill--success'
    case 'interview':
    case 'final_interview':
    case 'shortlisted':
    case 'offer_extended':
      return 'careers-pill--brand'
    case 'rejected':
    case 'withdrawn':
      return 'careers-pill--muted'
    default:
      return 'careers-pill--info'
  }
}

export default function Opportunities({
  identity,
  configured,
  myCollegeId,
  requireAuth,
  notify,
  openOpportunityKey,
  setOpenOpportunityKey,
}: OpportunitiesProps) {
  const [tab, setTab] = useState<DiscoveryTab>('explore')
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [typeFilter, setTypeFilter] = useState<OpportunityType | 'all'>('all')
  const [modeFilter, setModeFilter] = useState<WorkMode | 'all'>('all')
  const [expFilter, setExpFilter] = useState<ExperienceLevel | 'all'>('all')
  const [sort, setSort] = useState<CareerSort>('newest')

  const [rows, setRows] = useState<OpportunitySummary[]>([])
  const [promoBadges, setPromoBadges] = useState<Record<string, ActiveOpportunityPromotionBadge>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [savingBookmarkId, setSavingBookmarkId] = useState<string | null>(null)

  const [myApps, setMyApps] = useState<MyApplicationRow[]>([])
  const [myInterviews, setMyInterviews] = useState<MyStudentInterviewRow[]>([])
  const [myAssessments, setMyAssessments] = useState<StudentAssessmentRow[]>([])
  const [appsLoading, setAppsLoading] = useState(false)
  const [appsError, setAppsError] = useState<string | null>(null)
  const [confirmWithdrawId, setConfirmWithdrawId] = useState<string | null>(null)
  const [withdrawingId, setWithdrawingId] = useState<string | null>(null)
  const [respondingOfferId, setRespondingOfferId] = useState<string | null>(null)
  const [activeAssessSubId, setActiveAssessSubId] = useState<string | null>(null)
  const [assessNotes, setAssessNotes] = useState('')
  const [assessUrl, setAssessUrl] = useState('')
  const [submittingAssess, setSubmittingAssess] = useState(false)

  // Detail state
  const [detail, setDetail] = useState<OpportunityDetailPayload | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [detailHistory, setDetailHistory] = useState<ApplicationHistoryItem[]>([])
  const [detailMessages, setDetailMessages] = useState<ApplicationMessage[]>([])
  const [detailInterviews, setDetailInterviews] = useState<MyStudentInterviewRow[]>([])
  const [detailAssessments, setDetailAssessments] = useState<StudentAssessmentRow[]>([])
  const [msgDraft, setMsgDraft] = useState('')
  const [sendingMsg, setSendingMsg] = useState(false)

  // Apply form state
  const [coverLetter, setCoverLetter] = useState('')
  const [portfolioUrl, setPortfolioUrl] = useState('')
  const [githubUrl, setGithubUrl] = useState('')
  const [linkedinUrl, setLinkedinUrl] = useState('')
  const [resumeFile, setResumeFile] = useState<File | null>(null)
  const [placementConsent, setPlacementConsent] = useState(false)
  const [submittingApp, setSubmittingApp] = useState(false)
  const [applyError, setApplyError] = useState<string | null>(null)
  const [confirmDetailWithdraw, setConfirmDetailWithdraw] = useState(false)

  const requestSeq = useRef(0)

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedQuery(query.trim()), 260)
    return () => window.clearTimeout(t)
  }, [query])

  const loadDiscovery = useCallback(async (force = false) => {
    if (!configured) {
      setLoading(false)
      return
    }
    const seq = ++requestSeq.current
    setLoading(true)
    setError(null)
    const scope: CareerDiscoveryScope =
      tab === 'internships'
        ? 'internships'
        : tab === 'college'
          ? 'college'
          : tab === 'remote'
            ? 'remote'
            : 'all'
    try {
      const [list, promos] = await Promise.all([
        fetchOpportunities(
          {
            query: debouncedQuery || undefined,
            type: tab === 'internships' ? 'internship' : typeFilter,
            workMode: tab === 'remote' ? 'remote' : modeFilter,
            experience: expFilter,
            scope,
            sort,
            savedOnly: tab === 'saved',
            limit: 36,
          },
          force,
        ),
        fetchActiveOpportunityPromotions(),
      ])
      if (requestSeq.current !== seq) return
      setRows(list)
      const map: Record<string, ActiveOpportunityPromotionBadge> = {}
      for (const p of promos) map[p.opportunity_id] = p
      setPromoBadges(map)
    } catch (err) {
      if (requestSeq.current !== seq) return
      setError(db.friendlyMessage(err))
    } finally {
      if (requestSeq.current === seq) setLoading(false)
    }
  }, [configured, tab, debouncedQuery, typeFilter, modeFilter, expFilter, sort])

  const loadMyApps = useCallback(async (force = false) => {
    if (!configured || !identity?.id) {
      setMyApps([])
      setMyInterviews([])
      setMyAssessments([])
      setAppsLoading(false)
      return
    }
    setAppsLoading(true)
    setAppsError(null)
    try {
      const [data, ints, assess] = await Promise.all([
        fetchMyApplications(force),
        fetchMyStudentInterviews(),
        fetchMyStudentAssessments(),
      ])
      setMyApps(data)
      setMyInterviews(ints)
      setMyAssessments(assess)
    } catch (err) {
      setAppsError(db.friendlyMessage(err))
    } finally {
      setAppsLoading(false)
    }
  }, [configured, identity?.id])

  useEffect(() => {
    if (openOpportunityKey) return
    if (tab === 'applications') {
      void loadMyApps(false)
    } else if (tab !== 'profile') {
      void loadDiscovery(false)
    }
  }, [tab, openOpportunityKey, loadDiscovery, loadMyApps])

  const loadDetail = useCallback(async (slugOrId: string) => {
    if (!configured) return
    setDetailLoading(true)
    setDetailError(null)
    setConfirmDetailWithdraw(false)
    setApplyError(null)
    setPlacementConsent(false)
    try {
      const res = await fetchOpportunityDetail(slugOrId)
      if (!res) {
        setDetail(null)
        setDetailError('This opportunity is unavailable or no longer visible to your account.')
        return
      }
      setDetail(res)
      if (res.my_application?.id) {
        const [hist, msgs, ints, assess] = await Promise.all([
          fetchMyApplicationHistory(res.my_application.id),
          fetchApplicationMessages(res.my_application.id),
          fetchMyStudentInterviews(),
          fetchMyStudentAssessments(res.my_application.id),
        ])
        setDetailHistory(hist)
        setDetailMessages(msgs)
        setDetailInterviews(ints.filter(i => i.application_id === res.my_application!.id))
        setDetailAssessments(assess)
      } else {
        setDetailHistory([])
        setDetailMessages([])
        setDetailInterviews([])
        setDetailAssessments([])
      }
    } catch (err) {
      setDetailError(db.friendlyMessage(err))
    } finally {
      setDetailLoading(false)
    }
  }, [configured])

  useEffect(() => {
    if (!openOpportunityKey) {
      setDetail(null)
      setDetailHistory([])
      setDetailError(null)
      return
    }
    void loadDetail(openOpportunityKey)
  }, [openOpportunityKey, loadDetail])

  const handleToggleSave = async (oppId: string, currentSaved: boolean) => {
    if (!requireAuth('save opportunities')) return
    setSavingBookmarkId(oppId)
    try {
      const nextSaved = await toggleSavedOpportunity(oppId, !currentSaved)
      setRows(prev =>
        prev
          .map(r => (r.id === oppId ? { ...r, saved: nextSaved } : r))
          .filter(r => (tab === 'saved' ? r.saved : true)),
      )
      setDetail(prev =>
        prev && prev.opportunity.id === oppId
          ? { ...prev, opportunity: { ...prev.opportunity, saved: nextSaved } }
          : prev,
      )
      notify(nextSaved ? 'Saved to bookmarked opportunities.' : 'Removed from saved.')
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      setSavingBookmarkId(null)
    }
  }

  const handleShareOpportunity = async (slug: string, title: string) => {
    const url = `${window.location.origin}${window.location.pathname}#o/${slug}`
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url)
        notify('Opportunity link copied.')
        return
      }
      if (navigator.share) {
        await navigator.share({ title, url })
      }
    } catch {
      notify('Could not copy link.')
    }
  }

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null
    if (!file) {
      setResumeFile(null)
      return
    }
    const err = validateResumeFile(file)
    if (err) {
      setApplyError(err)
      e.target.value = ''
      setResumeFile(null)
      return
    }
    setApplyError(null)
    setResumeFile(file)
  }

  const handleApplySubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!detail?.opportunity) return
    if (!requireAuth('apply for this opportunity')) return
    if (!identity?.id) return

    const opp = detail.opportunity
    setApplyError(null)
    setSubmittingApp(true)
    let uploaded: { path: string; filename: string; mimeType: string; sizeBytes: number } | null = null

    try {
      if (resumeFile) {
        uploaded = await uploadCareerResume(identity.id, opp.id, resumeFile)
      }

      const payload = {
        opportunity_id: opp.id,
        cover_letter: coverLetter,
        resume_path: uploaded?.path ?? null,
        resume_filename: uploaded?.filename ?? null,
        resume_mime_type: uploaded?.mimeType ?? null,
        resume_size_bytes: uploaded?.sizeBytes ?? null,
        portfolio_url: portfolioUrl.trim() || null,
        github_url: githubUrl.trim() || null,
        linkedin_url: linkedinUrl.trim() || null,
        placement_consent_granted: placementConsent,
      }
      const errs = validateApplicationInput(payload)
      if (errs.length > 0) {
        if (uploaded) await deleteCareerResume(uploaded.path)
        setApplyError(errs[0]!)
        return
      }

      await applyToOpportunity(payload)
      notify('Application submitted.')
      setCoverLetter('')
      setPortfolioUrl('')
      setGithubUrl('')
      setLinkedinUrl('')
      setResumeFile(null)
      setPlacementConsent(false)
      await loadDetail(opp.slug || opp.id)
      void loadMyApps(true)
    } catch (err) {
      if (uploaded) await deleteCareerResume(uploaded.path)
      setApplyError(db.friendlyMessage(err))
    } finally {
      setSubmittingApp(false)
    }
  }

  const handleOfferResponse = async (applicationId: string, accept: boolean) => {
    setRespondingOfferId(applicationId)
    try {
      await respondToJobOffer({ applicationId, accept })
      notify(accept ? 'Offer accepted!' : 'Offer declined.')
      if (openOpportunityKey) await loadDetail(openOpportunityKey)
      await loadMyApps(true)
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      setRespondingOfferId(null)
    }
  }

  const handleSubmitAssessment = async (e: FormEvent, submissionId: string) => {
    e.preventDefault()
    setSubmittingAssess(true)
    try {
      await submitCandidateAssessment({
        submissionId,
        candidateNotes: assessNotes,
        submissionUrl: assessUrl || null,
      })
      notify('Assessment submitted.')
      setActiveAssessSubId(null)
      setAssessNotes('')
      setAssessUrl('')
      if (openOpportunityKey) await loadDetail(openOpportunityKey)
      await loadMyApps(true)
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      setSubmittingAssess(false)
    }
  }

  const handleSendDetailMessage = async (e: FormEvent) => {
    e.preventDefault()
    if (!detail?.my_application?.id || !msgDraft.trim()) return
    setSendingMsg(true)
    try {
      await sendApplicationMessage({
        applicationId: detail.my_application.id,
        body: msgDraft,
      })
      setMsgDraft('')
      const msgs = await fetchApplicationMessages(detail.my_application.id)
      setDetailMessages(msgs)
      notify('Message sent to the hiring team.')
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      setSendingMsg(false)
    }
  }

  const handleWithdraw = async (applicationId: string, inDetail: boolean) => {
    if (!requireAuth('withdraw this application')) return
    setWithdrawingId(applicationId)
    try {
      await withdrawApplication(applicationId)
      notify('Application withdrawn.')
      setConfirmWithdrawId(null)
      setConfirmDetailWithdraw(false)
      if (inDetail && openOpportunityKey) {
        await loadDetail(openOpportunityKey)
      }
      await loadMyApps(true)
    } catch (err) {
      notify(db.friendlyMessage(err))
    } finally {
      setWithdrawingId(null)
    }
  }

  const featuredRows = useMemo(
    () =>
      tab === 'explore' && !debouncedQuery && typeFilter === 'all' && modeFilter === 'all' && expFilter === 'all'
        ? rows.filter(r => r.featured).slice(0, 4)
        : [],
    [tab, debouncedQuery, typeFilter, modeFilter, expFilter, rows],
  )

  /* --------------------------------------------------------- DETAIL VIEW */
  if (openOpportunityKey) {
    const opp = detail?.opportunity ?? null
    const myApp = detail?.my_application ?? null
    const deadlinePassed = Boolean(opp?.deadline && Date.parse(opp.deadline) < Date.now())
    const orgVerified = opp?.org_verification_status === 'verified'
    const canApplyForm = Boolean(
      opp
      && opp.apply_mode === 'campus'
      && opp.publication_status === 'published'
      && !deadlinePassed
      && (!myApp || (myApp.status === 'withdrawn' && opp.allow_resubmission)),
    )

    return (
      <section className="careers-page" aria-label="Opportunity details">
        <div className="careers-detail-topbar">
          <button
            type="button"
            className="org-btn-secondary"
            onClick={() => { if (!popSubviewEntry()) setOpenOpportunityKey(null) }}
          >
            <ArrowLeft size={16} /> Back to Careers
          </button>
          {opp && (
            <div className="careers-detail-actions">
              <button
                type="button"
                className="org-btn-secondary"
                disabled={savingBookmarkId === opp.id}
                onClick={() => void handleToggleSave(opp.id, opp.saved)}
                aria-label={opp.saved ? 'Remove bookmark' : 'Save opportunity'}
              >
                {opp.saved ? <BookmarkCheck size={16} /> : <Bookmark size={16} />}
                <span>{opp.saved ? 'Saved' : 'Save'}</span>
              </button>
              <button
                type="button"
                className="org-btn-secondary"
                onClick={() => void handleShareOpportunity(opp.slug, opp.title)}
                aria-label="Share opportunity link"
              >
                <Share2 size={16} />
                <span>Share</span>
              </button>
            </div>
          )}
        </div>

        {detailLoading && (
          <div className="org-empty">
            <Loader2 size={20} className="spin" /> Loading opportunity details...
          </div>
        )}

        {!detailLoading && detailError && (
          <div className="org-error" role="alert">
            <span>{detailError}</span>
          </div>
        )}

        {!detailLoading && !detailError && opp && (
          <div className="careers-detail-grid">
            <article className="org-card careers-detail-main">
              <div className="careers-org-header">
                <div className="careers-org-avatar">
                  {opp.org_logo_url ? (
                    <img src={opp.org_logo_url} alt={opp.org_name ?? opp.organization} />
                  ) : (
                    <Building2 size={22} />
                  )}
                </div>
                <div className="careers-org-meta">
                  <div className="careers-org-name-row">
                    <span>{opp.org_name || opp.organization}</span>
                    {orgVerified && (
                      <span className="careers-verified-badge" title="Verified Organization">
                        <BadgeCheck size={15} /> Verified
                      </span>
                    )}
                  </div>
                  <div className="careers-submeta">
                    <span>{OPPORTUNITY_AUDIENCE_LABELS[opp.audience]}</span>
                    {opp.college_name && <span>• {opp.college_short_name || opp.college_name}</span>}
                    {opp.org_website_url && isSafeHttpUrl(opp.org_website_url) && (
                      <a
                        href={opp.org_website_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="careers-inline-link"
                      >
                        Website <ExternalLink size={12} />
                      </a>
                    )}
                  </div>
                </div>
              </div>

              <h1 className="careers-detail-title">{opp.title}</h1>
              {opp.summary && <p className="careers-detail-summary">{opp.summary}</p>}

              <div className="careers-pill-row">
                <span className="careers-pill careers-pill--brand">
                  {OPPORTUNITY_TYPE_LABELS[opp.opportunity_type] ?? opp.opportunity_type}
                </span>
                <span className="careers-pill">
                  {WORK_MODE_LABELS[opp.work_mode] ?? opp.work_mode}
                </span>
                <span className="careers-pill">
                  {EXPERIENCE_LEVEL_LABELS[opp.experience_level] ?? opp.experience_level}
                </span>
                {opp.location && (
                  <span className="careers-pill">
                    <MapPin size={12} /> {opp.location}
                  </span>
                )}
                {opp.compensation_text && (
                  <span className="careers-pill careers-pill--success">{opp.compensation_text}</span>
                )}
                {opp.openings_count && (
                  <span className="careers-pill">{opp.openings_count} openings</span>
                )}
                {opp.publication_status !== 'published' && (
                  <span className="careers-pill careers-pill--muted">
                    {opp.publication_status.toUpperCase()}
                  </span>
                )}
              </div>

              {opp.deadline && (
                <div className="careers-meta-strip">
                  <Clock3 size={15} />
                  <span>
                    Application deadline: <strong>{formatShortDate(opp.deadline)}</strong>
                    {deadlinePassed ? ' (Closed)' : ''}
                  </span>
                </div>
              )}

              {opp.skills?.length > 0 && (
                <div className="careers-detail-section">
                  <h3>Skills & Topics</h3>
                  <div className="careers-skill-tags">
                    {opp.skills.map(skill => (
                      <span key={skill} className="careers-skill-chip">{skill}</span>
                    ))}
                  </div>
                </div>
              )}

              {opp.description && (
                <div className="careers-detail-section">
                  <h3>Role Overview</h3>
                  <p className="careers-prose">{opp.description}</p>
                </div>
              )}

              {opp.responsibilities && (
                <div className="careers-detail-section">
                  <h3>Responsibilities</h3>
                  <p className="careers-prose">{opp.responsibilities}</p>
                </div>
              )}

              {opp.qualifications && (
                <div className="careers-detail-section">
                  <h3>Qualifications</h3>
                  <p className="careers-prose">{opp.qualifications}</p>
                </div>
              )}

              {opp.eligibility_notes && (
                <div className="careers-detail-section">
                  <h3>Eligibility Notes</h3>
                  <p className="careers-prose">{opp.eligibility_notes}</p>
                </div>
              )}
            </article>

            <aside className="careers-detail-rail">
              <div className="org-card careers-apply-card">
                <h3>Application</h3>

                {myApp && (
                  <div className="careers-my-status-box">
                    <div className="careers-status-head">
                      <span className={`careers-pill ${appStatusTone(myApp.status)}`}>
                        {APPLICATION_STATUS_LABELS[myApp.status]}
                      </span>
                      <small>Submitted {formatShortDate(myApp.submitted_at)}</small>
                    </div>

                    {myApp.resume_filename && (
                      <p className="careers-resume-tag">
                        <FileText size={14} /> {myApp.resume_filename}
                      </p>
                    )}

                    {myApp.interview_at && (
                      <div className="careers-interview-callout">
                        <CalendarClock size={16} />
                        <div>
                          <strong>Interview: {formatDateTime(myApp.interview_at)}</strong>
                          {myApp.interview_notes && <p>{myApp.interview_notes}</p>}
                        </div>
                      </div>
                    )}

                    {myApp.status_reason && (
                      <p className="org-muted">Update note: {myApp.status_reason}</p>
                    )}

                    {myApp.status !== 'withdrawn' && (
                      <div className="careers-withdraw-row">
                        {confirmDetailWithdraw ? (
                          <div className="org-btn-row">
                            <button
                              type="button"
                              className="org-btn-danger"
                              disabled={withdrawingId === myApp.id}
                              onClick={() => void handleWithdraw(myApp.id, true)}
                            >
                              {withdrawingId === myApp.id ? 'Withdrawing...' : 'Confirm Withdraw'}
                            </button>
                            <button
                              type="button"
                              className="org-btn-secondary"
                              onClick={() => setConfirmDetailWithdraw(false)}
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="org-btn-secondary"
                            onClick={() => setConfirmDetailWithdraw(true)}
                          >
                            Withdraw application
                          </button>
                        )}
                      </div>
                    )}

                    {myApp.status === 'withdrawn' && !opp.allow_resubmission && (
                      <p className="org-muted">
                        Application withdrawn. Resubmission is disabled for this role.
                      </p>
                    )}

                    {(myApp.status === 'offer_extended' || myApp.status === 'selected') && (
                      <div className="careers-offer-box">
                        <strong>Offer Extended</strong>
                        <p className="org-muted">Respond cleanly below to accept or decline this offer.</p>
                        <div className="org-btn-row">
                          <button
                            type="button"
                            className="org-btn-primary"
                            disabled={respondingOfferId === myApp.id}
                            onClick={() => void handleOfferResponse(myApp.id, true)}
                          >
                            Accept Offer
                          </button>
                          <button
                            type="button"
                            className="org-btn-danger"
                            disabled={respondingOfferId === myApp.id}
                            onClick={() => void handleOfferResponse(myApp.id, false)}
                          >
                            Decline
                          </button>
                        </div>
                      </div>
                    )}

                    {detailInterviews.length > 0 && (
                      <div className="careers-subcard">
                        <h4>Scheduled Interviews</h4>
                        {detailInterviews.map(iv => (
                          <div key={iv.interview_id} className="careers-interview-callout">
                            <CalendarClock size={15} />
                            <div>
                              <strong>Round {iv.round_number}: {iv.round_name} ({iv.status})</strong>
                              <p>{formatDateTime(iv.scheduled_at)} • {iv.interview_mode === 'online' ? 'Online' : 'In Person'}</p>
                              {iv.meeting_url && isSafeHttpUrl(iv.meeting_url) && (
                                <a href={iv.meeting_url} target="_blank" rel="noopener noreferrer" className="careers-inline-link">
                                  Join Meeting <ExternalLink size={12} />
                                </a>
                              )}
                              {iv.venue && <p>Venue: {iv.venue}</p>}
                              {iv.candidate_instructions && <p>{iv.candidate_instructions}</p>}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {detailAssessments.length > 0 && (
                      <div className="careers-subcard">
                        <h4>Assessments & Tasks</h4>
                        {detailAssessments.map(asmt => (
                          <div key={asmt.submission_id} className="careers-assess-card">
                            <div className="careers-org-name-row">
                              <strong>{asmt.title}</strong>
                              <span className="careers-pill">{asmt.submission_status}</span>
                            </div>
                            <small className="org-muted">
                              {ASSESSMENT_TYPE_LABELS[asmt.assessment_type] ?? asmt.assessment_type}
                              {asmt.deadline ? ` • Due ${formatDateTime(asmt.deadline)}` : ''}
                            </small>
                            {asmt.instructions && <p className="org-muted">{asmt.instructions}</p>}
                            {asmt.external_url && isSafeHttpUrl(asmt.external_url) && (
                              <a href={asmt.external_url} target="_blank" rel="noopener noreferrer" className="careers-inline-link">
                                Open Assessment <ExternalLink size={12} />
                              </a>
                            )}
                            {asmt.reviewer_feedback && (
                              <p className="org-muted">Feedback: {asmt.reviewer_feedback}</p>
                            )}
                            {asmt.submission_status === 'pending' && (
                              activeAssessSubId === asmt.submission_id ? (
                                <form className="careers-editor-form" onSubmit={e => void handleSubmitAssessment(e, asmt.submission_id)}>
                                  <input
                                    type="url"
                                    placeholder="Submission URL (GitHub / Figma / Drive)"
                                    value={assessUrl}
                                    onChange={e => setAssessUrl(e.target.value)}
                                  />
                                  <textarea
                                    rows={2}
                                    placeholder="Notes for reviewer..."
                                    value={assessNotes}
                                    onChange={e => setAssessNotes(e.target.value)}
                                  />
                                  <div className="org-btn-row">
                                    <button type="submit" className="org-btn-primary" disabled={submittingAssess}>
                                      {submittingAssess ? 'Submitting...' : 'Submit Assessment'}
                                    </button>
                                    <button type="button" className="org-btn-secondary" onClick={() => setActiveAssessSubId(null)}>
                                      Cancel
                                    </button>
                                  </div>
                                </form>
                              ) : (
                                <button
                                  type="button"
                                  className="org-btn-secondary"
                                  onClick={() => setActiveAssessSubId(asmt.submission_id)}
                                >
                                  Submit Task
                                </button>
                              )
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="careers-subcard">
                      <h4><MessageSquare size={14} /> Application Messages</h4>
                      <div className="careers-msg-thread">
                        {detailMessages.length === 0 ? (
                          <p className="org-muted">No messages yet. Ask questions or coordinate schedules here.</p>
                        ) : (
                          detailMessages.map(m => (
                            <div key={m.id} className={`careers-msg-bubble ${m.sender_role}`}>
                              <div className="careers-note-meta">
                                <strong>{m.sender_label}</strong>
                                <small>{formatDateTime(m.created_at)}</small>
                              </div>
                              <p>{m.body}</p>
                            </div>
                          ))
                        )}
                      </div>
                      <form className="careers-msg-compose" onSubmit={handleSendDetailMessage}>
                        <input
                          type="text"
                          maxLength={2000}
                          value={msgDraft}
                          onChange={e => setMsgDraft(e.target.value)}
                          placeholder="Reply to the hiring team..."
                          disabled={sendingMsg}
                        />
                        <button type="submit" className="org-btn-primary" disabled={sendingMsg || !msgDraft.trim()}>
                          <Send size={14} />
                        </button>
                      </form>
                    </div>

                    {detailHistory.length > 0 && (
                      <div className="careers-timeline">
                        <h4>Application Timeline</h4>
                        <ul>
                          {detailHistory.map(item => (
                            <li key={item.id}>
                              <strong>
                                {item.new_status
                                  ? APPLICATION_STATUS_LABELS[item.new_status]
                                  : item.action.replace('_', ' ')}
                              </strong>
                              <span>{formatDateTime(item.created_at)}</span>
                              {item.details && <small>{item.details}</small>}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}

                {opp.apply_mode === 'external' && (
                  <div className="careers-external-box">
                    <p className="org-muted">
                      This organization accepts applications through its external career portal.
                    </p>
                    {opp.publication_status !== 'published' || deadlinePassed ? (
                      <p className="org-muted">Applications for this role are currently closed.</p>
                    ) : opp.application_url && isSafeHttpUrl(opp.application_url) ? (
                      <a
                        href={opp.application_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="org-btn-primary careers-full-btn"
                        onClick={() => void recordOpportunityExternalClick(opp.id)}
                      >
                        <Globe size={15} /> Apply on External Portal <ExternalLink size={14} />
                      </a>
                    ) : (
                      <p className="org-muted">External application link unavailable.</p>
                    )}
                  </div>
                )}

                {opp.apply_mode === 'campus' && !canApplyForm && !myApp && (
                  <p className="org-muted">
                    {opp.publication_status === 'paused'
                      ? 'Applications are temporarily paused by the organization.'
                      : 'Applications are closed for this posting.'}
                  </p>
                )}

                {canApplyForm && (
                  <form className="careers-apply-form" onSubmit={handleApplySubmit}>
                    {!identity?.id && (
                      <div className="careers-guest-note">
                        <p className="org-muted">Sign in with your CAMPUS student account to submit your application.</p>
                        <button
                          type="button"
                          className="org-btn-primary careers-full-btn"
                          onClick={() => requireAuth('apply for this opportunity')}
                        >
                          Sign in to Apply
                        </button>
                      </div>
                    )}

                    {identity?.id && (
                      <>
                        {applyError && (
                          <div className="org-error" role="alert">
                            <span>{applyError}</span>
                          </div>
                        )}

                        <label className="careers-field">
                          <span>Resume / CV (PDF, DOC, DOCX — max 10 MB)</span>
                          <div className="careers-file-picker">
                            <input
                              type="file"
                              accept=".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                              onChange={handleFileChange}
                              disabled={submittingApp}
                            />
                            <Upload size={15} />
                            <span>{resumeFile ? resumeFile.name : 'Choose resume file'}</span>
                            {resumeFile && (
                              <button
                                type="button"
                                className="careers-clear-file"
                                aria-label="Remove selected resume"
                                onClick={e => {
                                  e.preventDefault()
                                  setResumeFile(null)
                                }}
                              >
                                <X size={14} />
                              </button>
                            )}
                          </div>
                        </label>

                        <label className="careers-field">
                          <span>Cover Note / Why You Fit</span>
                          <textarea
                            rows={4}
                            maxLength={4000}
                            value={coverLetter}
                            onChange={e => setCoverLetter(e.target.value)}
                            placeholder="Share relevant projects, coursework, internships, or availability..."
                            disabled={submittingApp}
                          />
                        </label>

                        <label className="careers-field">
                          <span>Portfolio URL (optional)</span>
                          <input
                            type="url"
                            value={portfolioUrl}
                            onChange={e => setPortfolioUrl(e.target.value)}
                            placeholder="https://..."
                            disabled={submittingApp}
                          />
                        </label>

                        <label className="careers-field">
                          <span>GitHub URL (optional)</span>
                          <input
                            type="url"
                            value={githubUrl}
                            onChange={e => setGithubUrl(e.target.value)}
                            placeholder="https://github.com/..."
                            disabled={submittingApp}
                          />
                        </label>

                        <label className="careers-field">
                          <span>LinkedIn URL (optional)</span>
                          <input
                            type="url"
                            value={linkedinUrl}
                            onChange={e => setLinkedinUrl(e.target.value)}
                            placeholder="https://linkedin.com/in/..."
                            disabled={submittingApp}
                          />
                        </label>

                        {opp.org_type === 'placement_cell' && (
                          <p className="org-muted">
                            Placement Cell posting: your verified campus Placement Cell will view this application to coordinate placement outcomes.
                          </p>
                        )}

                        {opp.placement_drive_id && opp.org_type !== 'placement_cell' && (
                          <label className="careers-checkbox">
                            <input
                              type="checkbox"
                              checked={placementConsent}
                              onChange={e => setPlacementConsent(e.target.checked)}
                              disabled={submittingApp}
                            />
                            <span>
                              Share my application & offer status with my campus Placement Cell for placement drive coordination
                            </span>
                          </label>
                        )}

                        <button
                          type="submit"
                          className="org-btn-primary careers-full-btn"
                          disabled={submittingApp}
                        >
                          {submittingApp ? (
                            <>
                              <Loader2 size={15} className="spin" /> Submitting...
                            </>
                          ) : (
                            <>
                              <CheckCircle2 size={15} />
                              {myApp?.status === 'withdrawn' ? 'Resubmit Application' : 'Submit Application'}
                            </>
                          )}
                        </button>
                      </>
                    )}
                  </form>
                )}
              </div>
            </aside>
          </div>
        )}
      </section>
    )
  }

  /* ------------------------------------------------------ DISCOVERY VIEW */
  return (
    <section className="careers-page" aria-label="CAMPUS Careers">
      <header className="org-card org-hero-card" data-tour="careers-overview">
        <div>
          <p className="org-eyebrow">CAMPUS Careers</p>
          <h2>Jobs, Internships & Campus Hiring</h2>
          <p className="org-muted">
            Verified employers, placement cells, and startups hiring across CAMPUS.
          </p>
        </div>
        <div className="org-btn-row">
          <button
            type="button"
            className="org-btn-secondary"
            onClick={() => (tab === 'applications' ? void loadMyApps(true) : void loadDiscovery(true))}
            disabled={loading || appsLoading}
          >
            <RefreshCw size={14} className={loading || appsLoading ? 'spin' : ''} />
            <span>Refresh</span>
          </button>
        </div>
      </header>

      <div className="org-tabs careers-tabs" role="tablist" aria-label="Careers sections">
        {DISCOVERY_TABS.map(item => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            className={`org-tab ${tab === item.key ? 'active' : ''}`}
            onClick={() => {
              if ((item.key === 'saved' || item.key === 'applications' || item.key === 'profile') && !identity?.id) {
                requireAuth('access saved roles, applications, and career profile')
                return
              }
              setTab(item.key)
            }}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === 'profile' ? (
        identity?.id ? (
          <CandidateCareerProfilePanel userId={identity.id} notify={notify} />
        ) : (
          <div className="org-card org-empty">
            <p>Sign in to manage your optional recruitment profile and privacy controls.</p>
          </div>
        )
      ) : tab === 'applications' ? (
        <div className="careers-apps-list">
          {myInterviews.length > 0 && (
            <div className="org-card careers-subcard">
              <h3>Upcoming & Scheduled Interviews ({myInterviews.length})</h3>
              {myInterviews.map(iv => (
                <div key={iv.interview_id} className="careers-interview-callout">
                  <CalendarClock size={15} />
                  <div>
                    <strong>{iv.opportunity_title} • Round {iv.round_number}: {iv.round_name}</strong>
                    <p>{iv.organization_name} • {formatDateTime(iv.scheduled_at)} ({iv.status})</p>
                  </div>
                </div>
              ))}
            </div>
          )}
          {myAssessments.length > 0 && (
            <div className="org-card careers-subcard">
              <h3>Assigned Assessments ({myAssessments.length})</h3>
              {myAssessments.map(asmt => (
                <div key={asmt.submission_id} className="careers-assess-card">
                  <div className="careers-org-name-row">
                    <strong>{asmt.title} ({asmt.opportunity_title})</strong>
                    <span className="careers-pill">{asmt.submission_status}</span>
                  </div>
                  <small className="org-muted">
                    {ASSESSMENT_TYPE_LABELS[asmt.assessment_type] ?? asmt.assessment_type}
                    {asmt.deadline ? ` • Due ${formatDateTime(asmt.deadline)}` : ''}
                  </small>
                </div>
              ))}
            </div>
          )}
          {!identity?.id ? (
            <div className="org-card org-empty">
              <BriefcaseBusiness size={28} />
              <p>Sign in to track your applications and interview updates.</p>
              <button
                type="button"
                className="org-btn-primary"
                onClick={() => requireAuth('view your applications')}
              >
                Sign in
              </button>
            </div>
          ) : appsLoading ? (
            <div className="org-empty">
              <Loader2 size={18} className="spin" /> Loading your applications...
            </div>
          ) : appsError ? (
            <div className="org-error" role="alert">
              <span>{appsError}</span>
            </div>
          ) : myApps.length === 0 ? (
            <div className="org-card org-empty">
              <BriefcaseBusiness size={28} />
              <p>No applications submitted yet. Explore open roles to get started.</p>
              <button type="button" className="org-btn-primary" onClick={() => setTab('explore')}>
                Browse Opportunities
              </button>
            </div>
          ) : (
            myApps.map(app => (
              <article key={app.application_id} className="org-card careers-app-row">
                <div className="careers-app-main">
                  <div className="careers-org-name-row">
                    <strong>{app.opportunity_title}</strong>
                    <span className={`careers-pill ${appStatusTone(app.status)}`}>
                      {APPLICATION_STATUS_LABELS[app.status]}
                    </span>
                  </div>
                  <div className="careers-submeta">
                    <span>{app.organization_name}</span>
                    {app.org_verified && (
                      <span className="careers-verified-badge">
                        <BadgeCheck size={14} /> Verified
                      </span>
                    )}
                    <span>• {OPPORTUNITY_TYPE_LABELS[app.opportunity_type] ?? app.opportunity_type}</span>
                    <span>• {WORK_MODE_LABELS[app.work_mode] ?? app.work_mode}</span>
                    <span>• Applied {formatShortDate(app.submitted_at)}</span>
                  </div>
                  {app.resume_filename && (
                    <p className="careers-resume-tag">
                      <FileText size={13} /> {app.resume_filename}
                    </p>
                  )}
                  {app.interview_at && (
                    <div className="careers-interview-callout">
                      <CalendarClock size={15} />
                      <div>
                        <strong>Interview: {formatDateTime(app.interview_at)}</strong>
                        {app.interview_notes && <p>{app.interview_notes}</p>}
                      </div>
                    </div>
                  )}
                  {app.status_reason && (
                    <p className="org-muted">Reviewer update: {app.status_reason}</p>
                  )}
                </div>

                <div className="org-btn-row">
                  <button
                    type="button"
                    className="org-btn-secondary"
                    onClick={() => setOpenOpportunityKey(app.opportunity_slug || app.opportunity_id)}
                  >
                    Open Role
                  </button>
                  {app.status !== 'withdrawn' && (
                    confirmWithdrawId === app.application_id ? (
                      <>
                        <button
                          type="button"
                          className="org-btn-danger"
                          disabled={withdrawingId === app.application_id}
                          onClick={() => void handleWithdraw(app.application_id, false)}
                        >
                          Confirm Withdraw
                        </button>
                        <button
                          type="button"
                          className="org-btn-secondary"
                          onClick={() => setConfirmWithdrawId(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="org-btn-secondary"
                        onClick={() => setConfirmWithdrawId(app.application_id)}
                      >
                        Withdraw
                      </button>
                    )
                  )}
                </div>
              </article>
            ))
          )}
        </div>
      ) : (
        <>
          <div className="org-card careers-toolbar">
            <div className="careers-search-wrap">
              <Search size={16} />
              <input
                type="search"
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="Search roles, companies, skills, or location..."
                aria-label="Search opportunities"
              />
              {query && (
                <button
                  type="button"
                  className="careers-clear-search"
                  aria-label="Clear search"
                  onClick={() => setQuery('')}
                >
                  <X size={14} />
                </button>
              )}
            </div>

            <div className="careers-filters-row">
              {tab !== 'internships' && (
                <select
                  aria-label="Filter by opportunity type"
                  value={typeFilter}
                  onChange={e => setTypeFilter(e.target.value as OpportunityType | 'all')}
                >
                  <option value="all">All Types</option>
                  {OPPORTUNITY_TYPES.map(t => (
                    <option key={t} value={t}>{OPPORTUNITY_TYPE_LABELS[t]}</option>
                  ))}
                </select>
              )}

              {tab !== 'remote' && (
                <select
                  aria-label="Filter by work mode"
                  value={modeFilter}
                  onChange={e => setModeFilter(e.target.value as WorkMode | 'all')}
                >
                  <option value="all">Any Mode</option>
                  {WORK_MODES.map(m => (
                    <option key={m} value={m}>{WORK_MODE_LABELS[m]}</option>
                  ))}
                </select>
              )}

              <select
                aria-label="Filter by experience level"
                value={expFilter}
                onChange={e => setExpFilter(e.target.value as ExperienceLevel | 'all')}
              >
                <option value="all">All Levels</option>
                {EXPERIENCE_LEVELS.map(lvl => (
                  <option key={lvl} value={lvl}>{EXPERIENCE_LEVEL_LABELS[lvl]}</option>
                ))}
              </select>

              <select
                aria-label="Sort opportunities"
                value={sort}
                onChange={e => setSort(e.target.value as CareerSort)}
              >
                <option value="newest">Newest</option>
                <option value="relevance">Relevant to College</option>
                <option value="deadline">Closing Soon</option>
              </select>
            </div>
          </div>

          {tab === 'college' && !myCollegeId && (
            <div className="org-card org-empty">
              <p>Sign in with a verified student college profile to view campus-only roles.</p>
            </div>
          )}

          {featuredRows.length > 0 && (
            <div className="careers-featured-block">
              <h3 className="careers-section-heading">
                <Sparkles size={15} /> Featured Campus Opportunities
              </h3>
              <div className="careers-featured-grid">
                {featuredRows.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    className="org-card careers-featured-card"
                    onClick={() => setOpenOpportunityKey(item.slug || item.id)}
                  >
                    <div className="careers-org-name-row">
                      <span>{item.organization_name}</span>
                      {item.organization_verification_status === 'verified' && (
                        <BadgeCheck size={14} className="careers-verified-icon" />
                      )}
                    </div>
                    <strong>{item.title}</strong>
                    <small>
                      {OPPORTUNITY_TYPE_LABELS[item.opportunity_type] ?? item.opportunity_type} •{' '}
                      {WORK_MODE_LABELS[item.work_mode] ?? item.work_mode}
                    </small>
                  </button>
                ))}
              </div>
            </div>
          )}

          {loading ? (
            <div className="org-empty">
              <Loader2 size={18} className="spin" /> Loading opportunities...
            </div>
          ) : error ? (
            <div className="org-error" role="alert">
              <span>{error}</span>
            </div>
          ) : rows.length === 0 ? (
            <div className="org-card org-empty">
              <BriefcaseBusiness size={28} />
              <p>
                {tab === 'saved'
                  ? 'You have no saved opportunities yet.'
                  : 'No matching opportunities found. Try clearing a filter.'}
              </p>
            </div>
          ) : (
            <div className="careers-list-grid">
              {rows.map(item => {
                const isVerified = item.organization_verification_status === 'verified'
                const promo = promoBadges[item.id]
                return (
                  <article key={item.id} className="org-card careers-card">
                    <div className="careers-card-top">
                      <button
                        type="button"
                        className="careers-card-mainbtn"
                        onClick={() => setOpenOpportunityKey(item.slug || item.id)}
                      >
                        <div className="careers-org-avatar careers-org-avatar--sm">
                          {item.organization_logo_url ? (
                            <img src={item.organization_logo_url} alt={item.organization_name} />
                          ) : (
                            <Building2 size={18} />
                          )}
                        </div>
                        <div className="careers-card-heading">
                          <div className="careers-org-name-row">
                            <span>{item.organization_name}</span>
                            {isVerified && (
                              <span className="careers-verified-badge">
                                <BadgeCheck size={13} /> Verified
                              </span>
                            )}
                            {promo && (
                              <span className="careers-pill careers-pill--brand" title="Promoted Listing">
                                Sponsored · {promo.placement_type}
                              </span>
                            )}
                          </div>
                          <h3>{item.title}</h3>
                        </div>
                      </button>

                      <button
                        type="button"
                        className={`careers-save-btn ${item.saved ? 'saved' : ''}`}
                        aria-label={item.saved ? `Unsave ${item.title}` : `Save ${item.title}`}
                        disabled={savingBookmarkId === item.id}
                        onClick={() => void handleToggleSave(item.id, item.saved)}
                      >
                        {item.saved ? <BookmarkCheck size={16} /> : <Bookmark size={16} />}
                      </button>
                    </div>

                    {item.summary && <p className="careers-card-summary">{item.summary}</p>}

                    <div className="careers-pill-row">
                      <span className="careers-pill careers-pill--brand">
                        {OPPORTUNITY_TYPE_LABELS[item.opportunity_type] ?? item.opportunity_type}
                      </span>
                      <span className="careers-pill">
                        {WORK_MODE_LABELS[item.work_mode] ?? item.work_mode}
                      </span>
                      {item.location && (
                        <span className="careers-pill">
                          <MapPin size={11} /> {item.location}
                        </span>
                      )}
                      {item.compensation_text && (
                        <span className="careers-pill careers-pill--success">
                          {item.compensation_text}
                        </span>
                      )}
                      <span className="careers-pill">
                        {item.apply_mode === 'external' ? 'External Portal' : 'CAMPUS Apply'}
                      </span>
                      {item.audience !== 'public' && (
                        <span className="careers-pill">
                          {OPPORTUNITY_AUDIENCE_LABELS[item.audience]}
                        </span>
                      )}
                      {item.my_application_status && (
                        <span className={`careers-pill ${appStatusTone(item.my_application_status)}`}>
                          {APPLICATION_STATUS_LABELS[item.my_application_status]}
                        </span>
                      )}
                    </div>

                    {item.skills?.length > 0 && (
                      <div className="careers-skill-tags">
                        {item.skills.slice(0, 5).map(skill => (
                          <span key={skill} className="careers-skill-chip">{skill}</span>
                        ))}
                      </div>
                    )}

                    <div className="careers-card-footer">
                      <span className="org-muted">
                        {item.deadline ? `Apply by ${formatShortDate(item.deadline)}` : 'Rolling applications'}
                      </span>
                      <button
                        type="button"
                        className="org-btn-secondary"
                        onClick={() => setOpenOpportunityKey(item.slug || item.id)}
                      >
                        View Role
                      </button>
                    </div>
                  </article>
                )
              })}
            </div>
          )}
        </>
      )}
    </section>
  )
}
