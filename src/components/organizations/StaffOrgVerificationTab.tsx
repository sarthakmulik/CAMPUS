import { useCallback, useEffect, useState } from 'react'
import {
  AlertCircle,
  BadgeCheck,
  Ban,
  Building2,
  Check,
  Clock,
  ExternalLink,
  FileText,
  History,
  MessageSquareMore,
  Search,
  Send,
  ShieldAlert,
  X,
} from 'lucide-react'
import {
  ORG_TYPE_LABELS,
  ORG_VERIFICATION_LABELS,
  ORG_VERIFICATION_REQUEST_LABELS,
  approveOrgVerification,
  getOrgVerificationReviewDetails,
  getSignedOrgVerificationDocUrl,
  listOrgVerificationRequests,
  markOrgVerificationUnderReview,
  rejectOrgVerification,
  requestOrgVerificationInformation,
  sendOrgVerificationMessage,
  suspendVerifiedOrganization,
  type StaffOrgVerificationDetails,
  type StaffOrgVerificationRow,
} from '../../lib/organizations'

type FilterStatus =
  | 'pending'
  | 'under_review'
  | 'additional_information_required'
  | 'approved'
  | 'rejected'
  | 'suspended'
  | 'all'

const FILTERS: { key: FilterStatus; label: string }[] = [
  { key: 'pending', label: 'Pending' },
  { key: 'under_review', label: 'Under Review' },
  { key: 'additional_information_required', label: 'Info Requested' },
  { key: 'approved', label: 'Approved' },
  { key: 'rejected', label: 'Rejected' },
  { key: 'suspended', label: 'Suspended' },
  { key: 'all', label: 'All' },
]

function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—'
  try {
    return new Date(iso).toLocaleString(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    })
  } catch {
    return iso
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function StaffOrgVerificationTab({
  busy,
  setBusy,
  flash,
  bump,
  initialRequestId = null,
  onConsumeInitialRequest,
}: {
  busy: boolean
  setBusy: (b: boolean) => void
  flash: (msg: string) => void
  bump: () => void
  initialRequestId?: string | null
  onConsumeInitialRequest?: () => void
}) {
  const [filter, setFilter] = useState<FilterStatus>('pending')
  const [search, setSearch] = useState('')
  const [rows, setRows] = useState<StaffOrgVerificationRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null)
  const [details, setDetails] = useState<StaffOrgVerificationDetails | null>(null)
  const [detailsLoading, setDetailsLoading] = useState(false)
  const [detailsError, setDetailsError] = useState<string | null>(null)

  const [notesInput, setNotesInput] = useState('')
  const [reasonInput, setReasonInput] = useState('')
  const [replyDraft, setReplyDraft] = useState('')
  const [sendingReply, setSendingReply] = useState(false)
  const [confirmAction, setConfirmAction] = useState<
    null | 'approve' | 'reject' | 'suspend'
  >(null)
  const [openingDoc, setOpeningDoc] = useState<string | null>(null)

  const loadQueue = useCallback(async () => {
    setError(null)
    try {
      const list = await listOrgVerificationRequests(filter, search, 60)
      setRows(list)
    } catch (err) {
      setRows([])
      setError(err instanceof Error ? err.message : 'Could not load verification queue.')
    }
  }, [filter, search])

  useEffect(() => {
    void loadQueue()
  }, [loadQueue])

  const openDetails = useCallback(async (requestId: string | null) => {
    if (!requestId) {
      setSelectedRequestId(null)
      setDetails(null)
      return
    }
    setSelectedRequestId(requestId)
    setDetailsLoading(true)
    setDetailsError(null)
    setConfirmAction(null)
    setNotesInput('')
    setReasonInput('')
    setReplyDraft('')
    try {
      const res = await getOrgVerificationReviewDetails(requestId)
      setDetails(res)
    } catch (err) {
      setDetails(null)
      setDetailsError(err instanceof Error ? err.message : 'Could not load request details.')
    } finally {
      setDetailsLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!initialRequestId) return
    setFilter('all')
    void openDetails(initialRequestId)
    onConsumeInitialRequest?.()
  }, [initialRequestId, openDetails, onConsumeInitialRequest])

  const handleSendReply = async () => {
    if (!details) return
    const cleaned = replyDraft.trim()
    if (cleaned.length < 2) {
      flash('Enter a reply or clarification message (at least 2 characters).')
      return
    }
    setSendingReply(true)
    try {
      await sendOrgVerificationMessage(details.request.id, cleaned, details.request.organization_id)
      setReplyDraft('')
      flash(`Reply sent and ${details.request.org_name} notified.`)
      await openDetails(details.request.id)
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Could not send message.')
    } finally {
      setSendingReply(false)
    }
  }

  const refreshAfterAction = async (requestId: string | null) => {
    await loadQueue()
    if (requestId) await openDetails(requestId)
    bump()
  }

  const handleOpenDoc = async (path: string) => {
    setOpeningDoc(path)
    try {
      const url = await getSignedOrgVerificationDocUrl(path, 180)
      window.open(url, '_blank', 'noopener,noreferrer')
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Could not open supporting document.')
    } finally {
      setOpeningDoc(null)
    }
  }

  const handleUnderReview = async () => {
    if (!details) return
    setBusy(true)
    try {
      await markOrgVerificationUnderReview(details.request.id, notesInput || null)
      flash(`Marked "${details.request.org_name}" under review.`)
      await refreshAfterAction(details.request.id)
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Action failed.')
    } finally {
      setBusy(false)
    }
  }

  const handleRequestInfo = async () => {
    if (!details) return
    if (notesInput.trim().length < 5) {
      flash('Enter instructions describing what additional information is required.')
      return
    }
    setBusy(true)
    try {
      await requestOrgVerificationInformation(details.request.id, notesInput)
      flash(`Requested more details from "${details.request.org_name}".`)
      await refreshAfterAction(details.request.id)
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Action failed.')
    } finally {
      setBusy(false)
    }
  }

  const handleApprove = async () => {
    if (!details) return
    if (confirmAction !== 'approve') {
      setConfirmAction('approve')
      return
    }
    setBusy(true)
    try {
      await approveOrgVerification(details.request.id, notesInput || null)
      setConfirmAction(null)
      flash(`Approved and verified "${details.request.org_name}".`)
      await refreshAfterAction(details.request.id)
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Approval failed.')
    } finally {
      setBusy(false)
    }
  }

  const handleReject = async () => {
    if (!details) return
    if (reasonInput.trim().length < 5) {
      flash('Provide a clear rejection reason (at least 5 characters).')
      return
    }
    if (confirmAction !== 'reject') {
      setConfirmAction('reject')
      return
    }
    setBusy(true)
    try {
      await rejectOrgVerification(details.request.id, reasonInput, notesInput || null)
      setConfirmAction(null)
      flash(`Rejected verification for "${details.request.org_name}".`)
      await refreshAfterAction(details.request.id)
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Rejection failed.')
    } finally {
      setBusy(false)
    }
  }

  const handleSuspend = async () => {
    if (!details) return
    if (reasonInput.trim().length < 5) {
      flash('Provide a suspension reason (at least 5 characters).')
      return
    }
    if (confirmAction !== 'suspend') {
      setConfirmAction('suspend')
      return
    }
    setBusy(true)
    try {
      await suspendVerifiedOrganization(details.request.organization_id, reasonInput)
      setConfirmAction(null)
      flash(`Suspended verification for "${details.request.org_name}".`)
      await refreshAfterAction(details.request.id)
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Suspension failed.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="staff-stack">
      <section className="staff-panel">
        <div className="staff-panel-head">
          <div className="staff-panel-title">
            <small>Organization Verification Queue</small>
            <p>
              Review submitted legal details and private documents before granting official
              organization verification badges.
            </p>
          </div>
          <div className="staff-filterrow" role="tablist" aria-label="Verification status filter">
            {FILTERS.map(f => (
              <button
                key={f.key}
                type="button"
                role="tab"
                aria-selected={filter === f.key}
                className={`staff-chip clickable${filter === f.key ? ' selected' : ''}`}
                onClick={() => setFilter(f.key)}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        <div className="staff-searchbar">
          <Search size={16} />
          <input
            value={search}
            placeholder="Search by organization name, legal name, or @slug…"
            onChange={e => setSearch(e.target.value)}
          />
        </div>

        {error && (
          <div className="staff-error" role="alert">
            <AlertCircle size={16} />
            <span>{error}</span>
          </div>
        )}

        {rows === null ? (
          <p className="staff-muted">Loading verification queue…</p>
        ) : rows.length === 0 ? (
          <div className="staff-empty">
            No {filter === 'all' ? '' : `${filter.replace(/_/g, ' ')} `}verification requests.
          </div>
        ) : (
          <div className="staff-people-list">
            {rows.map(row => (
              <div key={row.request_id ?? row.organization_id} className="staff-person">
                <div className="staff-person-main">
                  <span className="avatar small">
                    <Building2 size={14} />
                  </span>
                  <div className="staff-person-copy">
                    <b>
                      {row.org_name} <small>(@{row.org_slug})</small>
                    </b>
                    <small>
                      {ORG_TYPE_LABELS[row.org_type]} · Legal: {row.legal_name} ·{' '}
                      {row.doc_count} doc{row.doc_count === 1 ? '' : 's'}
                    </small>
                    <small>
                      Request:{' '}
                      {ORG_VERIFICATION_REQUEST_LABELS[row.request_status] ?? row.request_status} ·
                      Workspace: {ORG_VERIFICATION_LABELS[row.org_verification_status]} ·{' '}
                      {row.submitter_username ? `@${row.submitter_username}` : 'member'} ·{' '}
                      {formatDate(row.submitted_at || row.created_at)}
                    </small>
                  </div>
                </div>
                <div className="staff-person-actions">
                  {row.request_id && (
                    <button
                      type="button"
                      className="staff-btn neutral"
                      onClick={() => void openDetails(row.request_id)}
                    >
                      {selectedRequestId === row.request_id ? 'Viewing' : 'Inspect'}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {selectedRequestId && (
        <section className="staff-panel">
          <div className="staff-panel-head">
            <div className="staff-panel-title">
              <small>Verification Review Details</small>
              <p>Complete organization submission, private documents, decision controls, and audit trail.</p>
            </div>
            <button
              type="button"
              className="staff-ghost"
              onClick={() => {
                setSelectedRequestId(null)
                setDetails(null)
              }}
            >
              <X size={14} /> Close
            </button>
          </div>

          {detailsLoading && <p className="staff-muted">Loading complete verification profile…</p>}
          {detailsError && (
            <div className="staff-error" role="alert">
              <AlertCircle size={16} />
              <span>{detailsError}</span>
            </div>
          )}

          {details && (
            <div className="staff-stack">
              <div className="org-meta-grid">
                <div className="org-meta-tile">
                  <small>Organization</small>
                  <b>
                    {details.request.org_name} (@{details.request.org_slug})
                  </b>
                </div>
                <div className="org-meta-tile">
                  <small>Legal Name &amp; Type</small>
                  <b>
                    {details.request.legal_name} · {ORG_TYPE_LABELS[details.request.organization_type]}
                  </b>
                </div>
                <div className="org-meta-tile">
                  <small>Verification / Lifecycle</small>
                  <b>
                    {ORG_VERIFICATION_LABELS[details.request.org_verification_status]} ·{' '}
                    {details.request.org_status}
                  </b>
                </div>
                <div className="org-meta-tile">
                  <small>Primary Contact</small>
                  <b>
                    {details.request.contact_person_name} ({details.request.contact_person_role}) ·{' '}
                    {details.request.contact_email}
                    {details.request.contact_phone ? ` · ${details.request.contact_phone}` : ''}
                  </b>
                </div>
                <div className="org-meta-tile">
                  <small>Official Links &amp; Reg ID</small>
                  <b>
                    {details.request.official_website || 'No website'} ·{' '}
                    {details.request.official_email || 'No domain email'}
                    {details.request.registration_number
                      ? ` · Reg: ${details.request.registration_number}`
                      : ''}
                  </b>
                </div>
                <div className="org-meta-tile">
                  <small>Submitted By</small>
                  <b>
                    {details.request.submitter_name || 'Member'}{' '}
                    {details.request.submitter_username
                      ? `(@${details.request.submitter_username})`
                      : ''}
                  </b>
                </div>
              </div>

              <div>
                <small style={{ fontWeight: 700, color: 'var(--muted)' }}>STATEMENT</small>
                <p style={{ margin: '4px 0 0', fontSize: 13.5, lineHeight: 1.5 }}>
                  {details.request.description || '—'}
                </p>
              </div>

              <div>
                <small style={{ fontWeight: 700, color: 'var(--muted)' }}>
                  SUPPORTING DOCUMENTS ({details.request.document_references?.length ?? 0})
                </small>
                <div className="org-list">
                  {(details.request.document_references ?? []).map(doc => (
                    <div className="org-list-row" key={doc.path}>
                      <div className="org-list-user">
                        <span className="ws-avatar">
                          <FileText size={14} />
                        </span>
                        <div className="org-list-user-copy">
                          <b>{doc.name}</b>
                          <small>
                            {doc.doc_type.replace(/_/g, ' ')} · {doc.mime_type} ·{' '}
                            {formatBytes(doc.size_bytes)}
                          </small>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="staff-btn neutral"
                        disabled={openingDoc === doc.path}
                        onClick={() => void handleOpenDoc(doc.path)}
                      >
                        <ExternalLink size={13} />{' '}
                        {openingDoc === doc.path ? 'Signing…' : 'View Private Doc'}
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              <div className="org-form-grid">
                <div className="org-field">
                  <label htmlFor="staff-verif-notes">
                    Reviewer Notes / Info Request Instructions
                  </label>
                  <textarea
                    id="staff-verif-notes"
                    rows={2}
                    disabled={busy}
                    value={notesInput}
                    onChange={e => setNotesInput(e.target.value)}
                    placeholder="Internal review note or instructions for the organization…"
                  />
                </div>
                <div className="org-field">
                  <label htmlFor="staff-verif-reason">
                    Mandatory Reason (Required for Reject or Suspend)
                  </label>
                  <textarea
                    id="staff-verif-reason"
                    rows={2}
                    disabled={busy}
                    value={reasonInput}
                    onChange={e => setReasonInput(e.target.value)}
                    placeholder="Explain clearly why the request is rejected or suspended…"
                  />
                </div>
              </div>

              {confirmAction && (
                <div className="org-verif-banner warn">
                  <ShieldAlert size={16} />
                  <div style={{ flex: 1 }}>
                    <b>
                      Confirm{' '}
                      {confirmAction === 'approve'
                        ? 'Verification Approval'
                        : confirmAction === 'reject'
                          ? 'Verification Rejection'
                          : 'Organization Verification Suspension'}
                    </b>
                    <p className="org-muted">
                      This administrative decision updates{' '}
                      <b>{details.request.org_name}</b> and writes an immutable entry to both
                      verification history and staff audit logs.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="staff-ghost"
                    onClick={() => setConfirmAction(null)}
                  >
                    Cancel
                  </button>
                </div>
              )}

              <div className="staff-person-actions" style={{ flexWrap: 'wrap' }}>
                {(details.request.status === 'pending' ||
                  details.request.status === 'additional_information_required') && (
                  <button
                    type="button"
                    className="staff-btn neutral"
                    disabled={busy}
                    onClick={() => void handleUnderReview()}
                  >
                    <Clock size={13} /> Mark Under Review
                  </button>
                )}

                {(details.request.status === 'pending' ||
                  details.request.status === 'under_review') && (
                  <button
                    type="button"
                    className="staff-btn neutral"
                    disabled={busy}
                    onClick={() => void handleRequestInfo()}
                  >
                    <MessageSquareMore size={13} /> Request Info
                  </button>
                )}

                {(details.request.status === 'pending' ||
                  details.request.status === 'under_review' ||
                  details.request.status === 'additional_information_required') && (
                  <>
                    <button
                      type="button"
                      className="staff-btn primary"
                      disabled={busy}
                      onClick={() => void handleApprove()}
                    >
                      <Check size={13} />{' '}
                      {confirmAction === 'approve' ? 'Confirm Approve' : 'Approve'}
                    </button>
                    <button
                      type="button"
                      className="staff-btn danger"
                      disabled={busy}
                      onClick={() => void handleReject()}
                    >
                      <X size={13} />{' '}
                      {confirmAction === 'reject' ? 'Confirm Reject' : 'Reject'}
                    </button>
                  </>
                )}

                {details.request.org_verification_status !== 'suspended' && (
                  <button
                    type="button"
                    className="staff-btn danger"
                    disabled={busy}
                    onClick={() => void handleSuspend()}
                  >
                    <Ban size={13} />{' '}
                    {confirmAction === 'suspend'
                      ? 'Confirm Suspend Verification'
                      : 'Suspend Verified Status'}
                  </button>
                )}
              </div>

              <div>
                <small style={{ fontWeight: 700, color: 'var(--muted)' }}>
                  <MessageSquareMore size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                  APPLICANT CLARIFICATION &amp; QUERIES ({details.messages?.length ?? 0})
                </small>
                <div className="org-list" style={{ marginTop: 8 }}>
                  {(!details.messages || details.messages.length === 0) ? (
                    <p className="org-muted">
                      No messages yet — reply to answer applicant questions or request specific clarifications (sends an instant notification).
                    </p>
                  ) : (
                    details.messages.map(msg => (
                      <div key={msg.id} className="org-list-row">
                        <div className="org-list-user-copy">
                          <b>
                            {msg.sender_kind === 'staff' ? 'CAMPUS Reviewer' : 'Organization Applicant'}{' '}
                            {msg.sender_username ? `(@${msg.sender_username})` : msg.sender_name ? `(${msg.sender_name})` : ''}
                          </b>
                          <small>{formatDate(msg.created_at)}</small>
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
                    disabled={busy || sendingReply}
                    value={replyDraft}
                    onChange={e => setReplyDraft(e.target.value)}
                    placeholder="Send a reply or ask the applicant for clarification…"
                    style={{ flex: 1 }}
                  />
                  <button
                    type="button"
                    className="staff-btn primary"
                    disabled={busy || sendingReply || replyDraft.trim().length < 2}
                    onClick={() => void handleSendReply()}
                  >
                    <Send size={13} /> {sendingReply ? 'Sending…' : 'Send & Notify'}
                  </button>
                </div>
              </div>

              <div>
                <small style={{ fontWeight: 700, color: 'var(--muted)' }}>
                  <History size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                  AUDIT &amp; REVIEW HISTORY ({details.history.length})
                </small>
                <ul className="staff-mini-audit" style={{ marginTop: 8 }}>
                  {details.history.map(h => (
                    <li key={h.id}>
                      <span className="staff-audit-badge">{h.action}</span>
                      <div className="staff-audit-copy">
                        <div className="staff-audit-meta">
                          <b>{h.actor_username ? `@${h.actor_username}` : h.actor_kind}</b>
                          <span>· {formatDate(h.created_at)}</span>
                          {h.previous_org_status !== h.new_org_status && h.new_org_status && (
                            <span>
                              · {h.previous_org_status ?? '—'} → {h.new_org_status}
                            </span>
                          )}
                        </div>
                        {h.notes && <span className="staff-audit-note">{h.notes}</span>}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  )
}

export default StaffOrgVerificationTab
