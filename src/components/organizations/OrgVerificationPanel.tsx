import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  BadgeCheck,
  Clock,
  ExternalLink,
  FileText,
  HelpCircle,
  History,
  Info,
  MessageSquareMore,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react'
import {
  ORG_TYPE_LABELS,
  ORG_TYPES,
  ORG_VERIFICATION_LABELS,
  ORG_VERIFICATION_REQUEST_LABELS,
  canManageOrg,
  deleteOrgVerificationDoc,
  fetchOrgVerificationStatus,
  getSignedOrgVerificationDocUrl,
  peekOrgVerificationStatus,
  sendOrgVerificationMessage,
  submitOrgVerification,
  updateOrgVerificationDraft,
  uploadOrgVerificationDoc,
  validateOrgVerificationInput,
  validateVerificationDocFile,
  withdrawOrgVerification,
  type OrgType,
  type OrgVerificationDocRef,
  type OrgVerificationStatus,
  type OrgVerificationStatusPayload,
  type Organization,
} from '../../lib/organizations'

const DOC_TYPES = [
  { value: 'registration_certificate', label: 'Registration / Incorporation Certificate' },
  { value: 'official_letterhead', label: 'Official Authorization Letter' },
  { value: 'institutional_id', label: 'College / Faculty Endorsement' },
  { value: 'supporting_document', label: 'Other Supporting Document' },
] as const

const ACTION_LABELS: Record<string, string> = {
  draft_saved: 'Saved verification draft',
  submitted: 'Submitted verification request',
  resubmitted: 'Resubmitted updated request',
  withdrawn: 'Withdrew verification request',
  marked_under_review: 'Reviewer started evaluation',
  info_requested: 'Reviewer requested more information',
  approved: 'Organization verified',
  rejected: 'Verification rejected',
  org_suspended: 'Verified status suspended',
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleString(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    })
  } catch {
    return iso
  }
}

export type OrgVerificationPanelProps = {
  organization: Organization
  currentUserId: string | null
  onRefreshOrganizations: () => Promise<void>
  flash: (msg: string) => void
}

export function OrgVerificationPanel({
  organization,
  currentUserId,
  onRefreshOrganizations,
  flash,
}: OrgVerificationPanelProps) {
  const canManage = canManageOrg(organization.my_role)

  const [payload, setPayload] = useState<OrgVerificationStatusPayload | null>(() =>
    canManage ? peekOrgVerificationStatus(organization.id) : null,
  )
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [legalName, setLegalName] = useState(organization.name)
  const [orgType, setOrgType] = useState<OrgType>(organization.org_type)
  const [officialWebsite, setOfficialWebsite] = useState(organization.website_url ?? '')
  const [officialEmail, setOfficialEmail] = useState(organization.contact_email ?? '')
  const [contactName, setContactName] = useState('')
  const [contactRole, setContactRole] = useState('')
  const [contactEmail, setContactEmail] = useState(organization.contact_email ?? '')
  const [contactPhone, setContactPhone] = useState('')
  const [regNumber, setRegNumber] = useState('')
  const [description, setDescription] = useState(organization.description ?? '')
  const [docs, setDocs] = useState<OrgVerificationDocRef[]>([])
  const [docType, setDocType] = useState<string>('registration_certificate')

  const [uploading, setUploading] = useState(false)
  const [busyAction, setBusyAction] = useState<'draft' | 'submit' | 'withdraw' | null>(null)
  const [confirmSubmit, setConfirmSubmit] = useState(false)
  const [confirmWithdraw, setConfirmWithdraw] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [openingDocPath, setOpeningDocPath] = useState<string | null>(null)
  const [queryDraft, setQueryDraft] = useState('')
  const [sendingQuery, setSendingQuery] = useState(false)
  const lastSyncedOrgRef = useRef('')
  const lastFormStampRef = useRef('')
  const onRefreshRef = useRef(onRefreshOrganizations)
  onRefreshRef.current = onRefreshOrganizations

  const syncFormFromPayload = useCallback(
    (next: OrgVerificationStatusPayload | null, forceFormSync = false) => {
      const req = next?.latest_request
      const nextStamp = `${organization.id}:${next?.verification_status ?? ''}:${req?.id ?? ''}:${req?.status ?? ''}:${req?.updated_at ?? ''}`
      if (!forceFormSync && lastFormStampRef.current === nextStamp) {
        return
      }
      lastFormStampRef.current = nextStamp
      if (req) {
        setLegalName(req.legal_name || organization.name)
        setOrgType(req.organization_type || organization.org_type)
        setOfficialWebsite(req.official_website ?? organization.website_url ?? '')
        setOfficialEmail(req.official_email ?? organization.contact_email ?? '')
        setContactName(req.contact_person_name ?? '')
        setContactRole(req.contact_person_role ?? '')
        setContactEmail(req.contact_email || organization.contact_email || '')
        setContactPhone(req.contact_phone ?? '')
        setRegNumber(req.registration_number ?? '')
        setDescription(req.description ?? organization.description ?? '')
        setDocs(Array.isArray(req.document_references) ? req.document_references : [])
      } else {
        setLegalName(organization.name)
        setOrgType(organization.org_type)
        setOfficialWebsite(organization.website_url ?? '')
        setOfficialEmail(organization.contact_email ?? '')
        setContactName('')
        setContactRole('')
        setContactEmail(organization.contact_email ?? '')
        setContactPhone('')
        setRegNumber('')
        setDescription(organization.description ?? '')
        setDocs([])
      }
      setConfirmSubmit(false)
      setConfirmWithdraw(false)
      setFormError(null)
    },
    [organization],
  )

  const loadStatus = useCallback(
    async (manualRefresh = false) => {
      if (!canManage) return
      const cached = peekOrgVerificationStatus(organization.id)
      if (cached && !manualRefresh) {
        setPayload(cached)
        syncFormFromPayload(cached, false)
      }
      setLoading(!cached || manualRefresh)
      setLoadError(null)
      try {
        // Always bypass SWR cache so admin approvals, info requests, and replies appear immediately
        const res = await fetchOrgVerificationStatus(organization.id, true)
        setPayload(res)
        syncFormFromPayload(res, manualRefresh)
        if (
          res &&
          (res.verification_status !== organization.verification_status ||
            (res.verified_at ?? null) !== (organization.verified_at ?? null))
        ) {
          const syncKey = `${organization.id}:${res.verification_status}:${res.verified_at ?? ''}`
          if (lastSyncedOrgRef.current !== syncKey) {
            lastSyncedOrgRef.current = syncKey
            void onRefreshRef.current()
          }
        }
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : 'Could not load verification status.')
      } finally {
        setLoading(false)
      }
    },
    [canManage, organization.id, organization.verification_status, organization.verified_at, syncFormFromPayload],
  )

  useEffect(() => {
    void loadStatus(false)
  }, [loadStatus])

  useEffect(() => {
    if (!canManage || typeof window === 'undefined') return
    const handleResume = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void loadStatus(false)
      }
    }
    window.addEventListener('focus', handleResume)
    document.addEventListener('visibilitychange', handleResume)
    return () => {
      window.removeEventListener('focus', handleResume)
      document.removeEventListener('visibilitychange', handleResume)
    }
  }, [canManage, loadStatus])

  if (!canManage) {
    return (
      <div style={{ marginTop: 14 }} className="org-stack">
        <div className="org-verif-info-box">
          <ShieldCheck size={16} />
          <div>
            <b>Status: {ORG_VERIFICATION_LABELS[organization.verification_status]}</b>
            <p className="org-muted">
              Only organization owners and admins can submit or inspect verification documents.
              Organization verification confirms authentic entities on CAMPUS and stays separate
              from student accounts and platform staff permissions.
            </p>
          </div>
        </div>
      </div>
    )
  }

  const latestReq = payload?.latest_request ?? null
  const reqStatus = latestReq?.status ?? null
  const verifStatus: OrgVerificationStatus =
    payload?.verification_status === 'verified' || reqStatus === 'approved'
      ? 'verified'
      : payload?.verification_status ?? organization.verification_status
  const history = payload?.history ?? []

  const isLockedInReview = reqStatus === 'pending' || reqStatus === 'under_review'
  const isVerified = verifStatus === 'verified'
  const isSuspended = verifStatus === 'suspended'
  const canEditForm =
    organization.status === 'active' &&
    !isVerified &&
    !isSuspended &&
    !isLockedInReview

  const canWithdraw =
    reqStatus === 'draft' ||
    reqStatus === 'pending' ||
    reqStatus === 'additional_information_required'

  const handleUploadFile = async (file: File | null) => {
    if (!file) return
    if (!currentUserId) {
      setFormError('Sign in to upload verification documents.')
      return
    }
    const issue = validateVerificationDocFile(file)
    if (issue) {
      setFormError(issue)
      return
    }
    if (docs.length >= 8) {
      setFormError('You can attach up to 8 supporting documents.')
      return
    }
    setUploading(true)
    setFormError(null)
    try {
      const ref = await uploadOrgVerificationDoc(organization.id, currentUserId, file, docType)
      setDocs(prev => [...prev, ref])
      flash(`Uploaded "${ref.name}". Save draft or submit to include it.`)
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Document upload failed.')
    } finally {
      setUploading(false)
    }
  }

  const handleRemoveDoc = async (doc: OrgVerificationDocRef) => {
    if (!canEditForm) return
    setFormError(null)
    const isSubmittedDoc =
      reqStatus === 'additional_information_required' &&
      Boolean(latestReq?.document_references?.some(d => d.path === doc.path))
    try {
      if (!isSubmittedDoc) {
        await deleteOrgVerificationDoc(doc.path)
      }
      setDocs(prev => prev.filter(d => d.path !== doc.path))
      flash(`Removed "${doc.name}" from this draft.`)
    } catch {
      // Even if storage lock preserves evidence file, detaching it from next submission works cleanly
      setDocs(prev => prev.filter(d => d.path !== doc.path))
    }
  }

  const handleOpenDoc = async (docPath: string) => {
    setOpeningDocPath(docPath)
    try {
      const url = await getSignedOrgVerificationDocUrl(docPath, 180)
      window.open(url, '_blank', 'noopener,noreferrer')
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Could not open document link.')
    } finally {
      setOpeningDocPath(null)
    }
  }

  const handleSendQuery = async () => {
    if (!latestReq?.id) return
    const cleaned = queryDraft.trim()
    if (cleaned.length < 2) {
      flash('Enter a question or clarification (at least 2 characters).')
      return
    }
    setSendingQuery(true)
    try {
      await sendOrgVerificationMessage(latestReq.id, cleaned, organization.id)
      setQueryDraft('')
      await loadStatus(true)
      flash('Message sent to CAMPUS verification reviewers.')
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Could not send clarification message.')
    } finally {
      setSendingQuery(false)
    }
  }

  const buildPayload = () => ({
    organization_id: organization.id,
    legal_name: legalName,
    organization_type: orgType,
    official_website: officialWebsite || null,
    official_email: officialEmail || null,
    contact_person_name: contactName,
    contact_person_role: contactRole,
    contact_email: contactEmail,
    contact_phone: contactPhone || null,
    registration_number: regNumber || null,
    description,
    document_references: docs,
  })

  const handleSaveDraft = async () => {
    const formPayload = buildPayload()
    const issues = validateOrgVerificationInput(formPayload, 'draft')
    if (issues.length > 0) {
      setFormError(issues[0])
      return
    }
    setBusyAction('draft')
    setFormError(null)
    try {
      await updateOrgVerificationDraft(formPayload)
      await loadStatus(true)
      flash('Verification draft saved.')
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not save verification draft.')
    } finally {
      setBusyAction(null)
    }
  }

  const handleSubmitVerification = async () => {
    const formPayload = buildPayload()
    const issues = validateOrgVerificationInput(formPayload, 'submit')
    if (issues.length > 0) {
      setFormError(issues[0])
      setConfirmSubmit(false)
      return
    }
    if (!confirmSubmit) {
      setFormError(null)
      setConfirmSubmit(true)
      return
    }
    setBusyAction('submit')
    setFormError(null)
    try {
      await submitOrgVerification(formPayload)
      setConfirmSubmit(false)
      await Promise.all([loadStatus(true), onRefreshOrganizations()])
      flash('Verification request submitted for CAMPUS staff review.')
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not submit verification request.')
    } finally {
      setBusyAction(null)
    }
  }

  const handleWithdraw = async () => {
    if (!confirmWithdraw) {
      setConfirmWithdraw(true)
      return
    }
    setBusyAction('withdraw')
    setFormError(null)
    try {
      await withdrawOrgVerification(organization.id)
      setConfirmWithdraw(false)
      await Promise.all([loadStatus(true), onRefreshOrganizations()])
      flash('Verification request withdrawn.')
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not withdraw verification request.')
    } finally {
      setBusyAction(null)
    }
  }

  const stepIndex =
    isVerified || verifStatus === 'rejected' || reqStatus === 'rejected'
      ? 4
      : reqStatus === 'under_review' || reqStatus === 'additional_information_required'
        ? 3
        : reqStatus === 'pending' || verifStatus === 'pending'
          ? 2
          : 0

  const stageGuide: { label: string; summary: string; nextAction: string } = (() => {
    if (isVerified) {
      return {
        label: 'Level 4 — Verified & Active',
        summary: 'Your organization is officially verified on CAMPUS and displays the verified badge.',
        nextAction: 'You can now publish official campus events and manage recruitment seamlessly.',
      }
    }
    if (isSuspended) {
      return {
        label: 'Verification Suspended',
        summary: 'Verified privileges are paused while CAMPUS staff review a policy or compliance flag.',
        nextAction: 'Check the history notes below or contact CAMPUS reviewers via the clarification box.',
      }
    }
    if (reqStatus === 'additional_information_required') {
      return {
        label: 'Level 3 — Changes Requested by Reviewer',
        summary: 'A reviewer inspected your request and asked for updated details or supporting proof.',
        nextAction: 'Read the orange reviewer note below, update fields or attach new files, then tap Resubmit.',
      }
    }
    if (reqStatus === 'under_review') {
      return {
        label: 'Level 3 — Under Active Reviewer Inspection',
        summary: 'A CAMPUS reviewer is actively verifying your organization identity and documents.',
        nextAction: 'No action needed right now — you will receive a notification once decided or if info is needed.',
      }
    }
    if (reqStatus === 'pending' || verifStatus === 'pending') {
      return {
        label: 'Level 2 — Processing in Review Queue',
        summary: 'Your application and documents are safely queued for an available CAMPUS reviewer.',
        nextAction: 'Hold tight! You will get an alert when it moves to Under Review, Approved, or Needs Changes.',
      }
    }
    if (verifStatus === 'rejected' || reqStatus === 'rejected') {
      return {
        label: 'Level 4 — Declined (Corrections Allowed)',
        summary: 'The previous submission could not be verified based on the details or proof provided.',
        nextAction: 'Address the exact rejection reason shown below, ask any question in Clarification Thread, and resubmit.',
      }
    }
    return {
      label: 'Level 1 — Prepare Application & Proof',
      summary: 'Complete your official organization details, primary contact, and at least one supporting document.',
      nextAction: 'Upload your registration letter, college endorsement, or letterhead and tap Submit for Verification.',
    }
  })()

  return (
    <div style={{ marginTop: 14 }} className="org-stack">
      <div className="org-verif-info-box">
        <Info size={16} style={{ flexShrink: 0, marginTop: 2 }} />
        <div>
          <b>What CAMPUS Organization Verification does</b>
          <p className="org-muted">
            Verification confirms that an organization workspace officially represents a real
            college, club, placement cell, company, or organizer. It never modifies student signup
            and never grants CAMPUS staff console permissions.
          </p>
        </div>
      </div>

      {loadError && (
        <div className="org-error-banner" role="alert">
          <span>{loadError}</span>
        </div>
      )}

      {loading && !payload && <p className="org-muted">Loading verification records…</p>}

      {isVerified && (
        <div className="org-verif-banner verified">
          <BadgeCheck size={18} />
          <div>
            <b>Verified Organization</b>
            <p className="org-muted">
              Verified on {formatShortDate(payload?.verified_at ?? organization.verified_at ?? latestReq?.reviewed_at)}.
              {latestReq?.review_notes ? ` Decision note: ${latestReq.review_notes}.` : ''}{' '}
              Supporting documents remain private in encrypted storage and accessible only to
              organization owners/admins and authorized reviewers.
            </p>
          </div>
        </div>
      )}

      {isSuspended && (
        <div className="org-verif-banner danger">
          <ShieldAlert size={18} />
          <div>
            <b>Verification Suspended</b>
            <p className="org-muted">
              This organization&apos;s verified status was suspended by CAMPUS staff. Review the
              audit timeline below or contact CAMPUS administration.
            </p>
          </div>
        </div>
      )}

      {reqStatus === 'additional_information_required' && latestReq && (
        <div className="org-verif-banner warn">
          <AlertTriangle size={18} />
          <div>
            <b>Additional Information Requested</b>
            <p className="org-muted">
              {latestReq.review_notes || 'Please update your details and supporting documents below.'}
            </p>
          </div>
        </div>
      )}

      {verifStatus === 'rejected' && latestReq?.status === 'rejected' && (
        <div className="org-verif-banner danger">
          <AlertTriangle size={18} />
          <div>
            <b>Verification Request Rejected — Corrections Allowed</b>
            <p className="org-muted">
              Reason: {latestReq.rejection_reason || 'Details could not be verified.'}
              {latestReq.review_notes ? ` (${latestReq.review_notes})` : ''}
            </p>
            <p className="org-muted">
              Update the fields or supporting files below and resubmit. Previous decisions remain in
              the audit trail.
            </p>
          </div>
        </div>
      )}

      {!isSuspended && (isVerified || (reqStatus && reqStatus !== 'draft' && reqStatus !== 'withdrawn')) && (
        <div className="org-verif-stepper" aria-label="Verification review progress">
          {[
            'Details',
            'Submitted',
            'In Review',
            isVerified
              ? 'Decision · Approved'
              : verifStatus === 'rejected' || reqStatus === 'rejected'
                ? 'Decision · Declined'
                : 'Decision',
          ].map((label, idx) => (
            <div
              key={label}
              className={`org-verif-step${stepIndex >= idx + 1 ? ' done' : ''}${
                stepIndex === idx + 1 ? ' current' : ''
              }`}
            >
              <span>{idx + 1}</span>
              <small>{label}</small>
            </div>
          ))}
        </div>
      )}

      <div className="org-verif-info-box">
        <Info size={16} style={{ flexShrink: 0, marginTop: 2 }} />
        <div style={{ flex: 1 }}>
          <b>{stageGuide.label}</b>
          <p className="org-muted" style={{ marginTop: 3 }}>
            {stageGuide.summary} <b>Next step:</b> {stageGuide.nextAction}
          </p>
        </div>
        <button
          type="button"
          className="org-btn-secondary"
          disabled={loading}
          onClick={() => void Promise.all([loadStatus(true), onRefreshOrganizations()])}
        >
          <RefreshCw size={13} /> {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      {isLockedInReview && latestReq && (
        <div className="org-verif-info-box">
          <Clock size={16} />
          <div style={{ flex: 1 }}>
            <b>
              Current Request: {ORG_VERIFICATION_REQUEST_LABELS[latestReq.status]}
            </b>
            <p className="org-muted">
              Submitted {formatShortDate(latestReq.submitted_at || latestReq.created_at)} for{' '}
              <b>{latestReq.legal_name}</b>. Editing is paused while CAMPUS reviewers evaluate your
              documents.
            </p>
          </div>
          {canWithdraw && (
            <div className="org-btn-row">
              {confirmWithdraw ? (
                <>
                  <button
                    type="button"
                    className="org-btn-danger"
                    disabled={busyAction === 'withdraw'}
                    onClick={() => void handleWithdraw()}
                  >
                    {busyAction === 'withdraw' ? 'Withdrawing…' : 'Confirm Withdraw'}
                  </button>
                  <button
                    type="button"
                    className="org-btn-secondary"
                    onClick={() => setConfirmWithdraw(false)}
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="org-btn-secondary"
                  onClick={() => setConfirmWithdraw(true)}
                >
                  Withdraw Request
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <div className="org-form">
        {formError && (
          <div className="org-error-banner" role="alert">
            <span>{formError}</span>
          </div>
        )}

        <div className="org-section-label">1. Official Organization Identity</div>
        <div className="org-form-grid">
          <div className="org-field">
            <label htmlFor="verif-legal-name">Official / Registered Legal Name</label>
            <input
              id="verif-legal-name"
              disabled={!canEditForm || busyAction !== null}
              value={legalName}
              onChange={e => setLegalName(e.target.value)}
              placeholder="e.g. COEP Technological University Robotics Society"
            />
          </div>
          <div className="org-field">
            <label htmlFor="verif-org-type">Organization Category</label>
            <select
              id="verif-org-type"
              disabled={!canEditForm || busyAction !== null}
              value={orgType}
              onChange={e => setOrgType(e.target.value as OrgType)}
            >
              {ORG_TYPES.map(t => (
                <option key={t} value={t}>
                  {ORG_TYPE_LABELS[t]}
                </option>
              ))}
            </select>
          </div>
          <div className="org-field">
            <label htmlFor="verif-reg-no">Registration / Affiliation Number (optional)</label>
            <input
              id="verif-reg-no"
              disabled={!canEditForm || busyAction !== null}
              value={regNumber}
              onChange={e => setRegNumber(e.target.value)}
              placeholder="CIN / Trust / AISHE / Society ID"
            />
          </div>
          <div className="org-field">
            <label htmlFor="verif-website">Official Website</label>
            <input
              id="verif-website"
              type="url"
              disabled={!canEditForm || busyAction !== null}
              value={officialWebsite}
              onChange={e => setOfficialWebsite(e.target.value)}
              placeholder="https://organization.edu"
            />
          </div>
          <div className="org-field">
            <label htmlFor="verif-official-email">Official Organization Domain Email (optional)</label>
            <input
              id="verif-official-email"
              type="email"
              disabled={!canEditForm || busyAction !== null}
              value={officialEmail}
              onChange={e => setOfficialEmail(e.target.value)}
              placeholder="office@organization.edu"
            />
          </div>
        </div>

        <div className="org-field">
          <label htmlFor="verif-desc">Verification Statement &amp; Activity Summary</label>
          <textarea
            id="verif-desc"
            rows={3}
            disabled={!canEditForm || busyAction !== null}
            value={description}
            onChange={e => setDescription(e.target.value)}
            placeholder="Describe your organization, campus affiliation, and purpose on CAMPUS."
          />
        </div>

        <div className="org-section-label">2. Authorized Contact Person</div>
        <div className="org-form-grid">
          <div className="org-field">
            <label htmlFor="verif-contact-name">Contact Person Full Name</label>
            <input
              id="verif-contact-name"
              disabled={!canEditForm || busyAction !== null}
              value={contactName}
              onChange={e => setContactName(e.target.value)}
              placeholder="Full legal name"
            />
          </div>
          <div className="org-field">
            <label htmlFor="verif-contact-role">Role / Designation</label>
            <input
              id="verif-contact-role"
              disabled={!canEditForm || busyAction !== null}
              value={contactRole}
              onChange={e => setContactRole(e.target.value)}
              placeholder="e.g. Faculty Advisor, Placement Officer, Founder"
            />
          </div>
          <div className="org-field">
            <label htmlFor="verif-contact-email">Direct Contact Email</label>
            <input
              id="verif-contact-email"
              type="email"
              disabled={!canEditForm || busyAction !== null}
              value={contactEmail}
              onChange={e => setContactEmail(e.target.value)}
              placeholder="contact@organization.edu"
            />
          </div>
          <div className="org-field">
            <label htmlFor="verif-contact-phone">Direct Phone (optional)</label>
            <input
              id="verif-contact-phone"
              disabled={!canEditForm || busyAction !== null}
              value={contactPhone}
              onChange={e => setContactPhone(e.target.value)}
              placeholder="+91 98XXXXXXXX"
            />
          </div>
        </div>

        <div className="org-section-label">3. Supporting Verification Documents (Private)</div>
        <p className="org-muted" style={{ marginTop: -6 }}>
          Stored in a private bucket accessible only to your organization&apos;s admins and CAMPUS
          reviewers via expiring signed links (PDF, PNG, JPEG, or WebP, max 10 MB each).
        </p>

        {canEditForm && (
          <div className="org-form-grid" style={{ alignItems: 'end' }}>
            <div className="org-field">
              <label htmlFor="verif-doc-type">Document Type</label>
              <select
                id="verif-doc-type"
                value={docType}
                onChange={e => setDocType(e.target.value)}
                disabled={uploading || busyAction !== null}
              >
                {DOC_TYPES.map(dt => (
                  <option key={dt.value} value={dt.value}>
                    {dt.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="org-field">
              <label htmlFor="verif-doc-upload">Upload Document ({docs.length}/8)</label>
              <label className="org-btn-secondary" style={{ justifyContent: 'center' }}>
                <Upload size={14} />
                <span>{uploading ? 'Uploading…' : 'Choose PDF or Image'}</span>
                <input
                  id="verif-doc-upload"
                  type="file"
                  accept="application/pdf,image/jpeg,image/png,image/webp"
                  disabled={uploading || busyAction !== null || docs.length >= 8}
                  style={{ display: 'none' }}
                  onChange={e => {
                    const f = e.target.files?.[0] ?? null
                    e.target.value = ''
                    void handleUploadFile(f)
                  }}
                />
              </label>
            </div>
          </div>
        )}

        {docs.length === 0 ? (
          <p className="org-muted">No verification documents uploaded yet.</p>
        ) : (
          <div className="org-list">
            {docs.map(doc => (
              <div className="org-list-row" key={doc.path}>
                <div className="org-list-user">
                  <span className="ws-avatar">
                    <FileText size={15} />
                  </span>
                  <div className="org-list-user-copy">
                    <b>{doc.name}</b>
                    <small>
                      {doc.doc_type.replace(/_/g, ' ')} · {formatBytes(doc.size_bytes)}
                    </small>
                  </div>
                </div>
                <div className="org-btn-row">
                  <button
                    type="button"
                    className="org-btn-secondary"
                    disabled={openingDocPath === doc.path}
                    onClick={() => void handleOpenDoc(doc.path)}
                  >
                    <ExternalLink size={13} />
                    <span>{openingDocPath === doc.path ? 'Opening…' : 'View'}</span>
                  </button>
                  {canEditForm && (
                    <button
                      type="button"
                      className="org-btn-danger"
                      onClick={() => void handleRemoveDoc(doc)}
                      title="Remove document"
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {canEditForm && (
          <div className="org-stack" style={{ marginTop: 6 }}>
            {confirmSubmit && (
              <div className="org-verif-banner warn">
                <ShieldCheck size={17} />
                <div style={{ flex: 1 }}>
                  <b>Confirm Submission</b>
                  <p className="org-muted">
                    Confirm that all legal details and uploaded documents accurately represent{' '}
                    <b>{organization.name}</b>. Editing locks while staff review your request.
                  </p>
                </div>
              </div>
            )}
            <div className="org-btn-row">
              <button
                type="button"
                className="org-btn-secondary"
                disabled={busyAction !== null || uploading}
                onClick={() => void handleSaveDraft()}
              >
                {busyAction === 'draft' ? 'Saving Draft…' : 'Save Draft'}
              </button>
              <button
                type="button"
                className="org-btn-primary"
                disabled={busyAction !== null || uploading}
                onClick={() => void handleSubmitVerification()}
              >
                {busyAction === 'submit'
                  ? 'Submitting…'
                  : confirmSubmit
                    ? 'Confirm & Submit Verification'
                    : verifStatus === 'rejected' || reqStatus === 'additional_information_required'
                      ? 'Resubmit for Verification'
                      : 'Submit for Verification'}
              </button>
              {confirmSubmit && (
                <button
                  type="button"
                  className="org-btn-secondary"
                  disabled={busyAction !== null}
                  onClick={() => setConfirmSubmit(false)}
                >
                  Cancel
                </button>
              )}
              {reqStatus === 'additional_information_required' && canWithdraw && (
                <button
                  type="button"
                  className="org-btn-secondary"
                  disabled={busyAction !== null}
                  onClick={() => void handleWithdraw()}
                >
                  {confirmWithdraw ? 'Confirm Withdraw' : 'Withdraw Request'}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {latestReq?.id && (
        <div style={{ marginTop: 8 }}>
          <div className="org-section-label">
            <MessageSquareMore size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
            Questions &amp; Reviewer Clarification ({payload?.messages?.length ?? 0})
          </div>
          <p className="org-muted" style={{ marginTop: 2 }}>
            Need help with document requirements or explaining an update? Message CAMPUS reviewers directly here.
          </p>
          <div className="org-list" style={{ marginTop: 6 }}>
            {(!payload?.messages || payload.messages.length === 0) ? (
              <p className="org-muted">No messages yet. Ask a question anytime and get notified when staff reply.</p>
            ) : (
              payload.messages.map(msg => (
                <div className="org-list-row" key={msg.id}>
                  <div className="org-list-user-copy">
                    <b>
                      {msg.sender_kind === 'staff' ? 'CAMPUS Reviewer' : msg.sender_name || 'Your Team'}{' '}
                      {msg.sender_username ? `(@${msg.sender_username})` : ''}
                    </b>
                    <small>{formatShortDate(msg.created_at)}</small>
                    <p style={{ margin: '4px 0 0', fontSize: 13.5, lineHeight: 1.45 }}>{msg.message}</p>
                  </div>
                </div>
              ))
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <input
              type="text"
              maxLength={2000}
              disabled={sendingQuery || busyAction !== null}
              value={queryDraft}
              onChange={e => setQueryDraft(e.target.value)}
              placeholder="Ask a question about documents, stage status, or feedback…"
              style={{ flex: 1 }}
            />
            <button
              type="button"
              className="org-btn-primary"
              disabled={sendingQuery || busyAction !== null || queryDraft.trim().length < 2}
              onClick={() => void handleSendQuery()}
            >
              <Send size={13} /> {sendingQuery ? 'Sending…' : 'Send Query'}
            </button>
          </div>
        </div>
      )}

      <div style={{ marginTop: 8 }}>
        <div className="org-section-label">
          <HelpCircle size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
          Verification Guide &amp; Common Questions
        </div>
        <div className="org-stack" style={{ marginTop: 6, gap: 6 }}>
          <details className="org-verif-info-box">
            <summary style={{ cursor: 'pointer', fontWeight: 700, fontSize: 13 }}>
              What documents are accepted?
            </summary>
            <p className="org-muted" style={{ marginTop: 6 }}>
              Upload PDF, JPEG, PNG, or WebP files (up to 10 MB): student club/committee faculty advisor letters,
              official college recognition PDFs, company registration/CIN/GST certificates, or letterhead authorization.
            </p>
          </details>
          <details className="org-verif-info-box">
            <summary style={{ cursor: 'pointer', fontWeight: 700, fontSize: 13 }}>
              What notifications will I receive?
            </summary>
            <p className="org-muted" style={{ marginTop: 6 }}>
              You receive instant in-app and Android notifications when your submission starts processing, moves
              Under Review, when reviewers request specific changes, when approved or declined, and on every reviewer reply.
            </p>
          </details>
        </div>
      </div>

      <div style={{ marginTop: 8 }}>
        <div className="org-section-label">
          <History size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
          Verification History ({history.length})
        </div>
        {history.length === 0 ? (
          <p className="org-muted">No verification activity recorded yet.</p>
        ) : (
          <div className="org-list">
            {history.map(item => (
              <div className="org-list-row" key={item.id}>
                <div className="org-list-user-copy">
                  <b>{ACTION_LABELS[item.action] ?? item.action}</b>
                  <small>
                    {item.actor_name || (item.actor_username ? `@${item.actor_username}` : item.actor_kind)}
                    {' · '}
                    {formatShortDate(item.created_at)}
                    {item.new_org_status && item.previous_org_status !== item.new_org_status
                      ? ` · Status: ${item.previous_org_status ?? '—'} → ${item.new_org_status}`
                      : ''}
                  </small>
                  {item.notes && <small style={{ color: 'var(--ink)' }}>Note: {item.notes}</small>}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

export default OrgVerificationPanel
