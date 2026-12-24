import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  CalendarClock,
  CheckCircle2,
  ExternalLink,
  FileText,
  Loader2,
  Lock,
  RefreshCw,
} from 'lucide-react'
import { friendlyMessage } from '../../lib/db'
import {
  INTERVIEW_RECOMMENDATIONS,
  INTERVIEW_RECOMMENDATION_LABELS,
  fetchMyAssignedInterviews,
  getSignedResumeUrl,
  isSafeHttpUrl,
  submitInterviewFeedback,
  type AssignedInterviewRow,
  type InterviewRecommendation,
} from '../../lib/careers'

export type OrgInterviewsPanelProps = {
  orgId: string
  orgName: string
  notify: (message: string) => void
}

function formatDateTime(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  return new Date(ms).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

export function OrgInterviewsPanel({ orgId, orgName, notify }: OrgInterviewsPanelProps) {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [interviews, setInterviews] = useState<AssignedInterviewRow[]>([])

  const [activeId, setActiveId] = useState<string | null>(null)
  const [rec, setRec] = useState<InterviewRecommendation>('yes')
  const [strengths, setStrengths] = useState('')
  const [concerns, setConcerns] = useState('')
  const [summary, setSummary] = useState('')
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const rows = await fetchMyAssignedInterviews(orgId)
      setInterviews(rows)
    } catch (err) {
      setError(friendlyMessage(err))
    } finally {
      setLoading(false)
    }
  }, [orgId])

  useEffect(() => {
    void load()
  }, [load])

  const openFeedback = (row: AssignedInterviewRow) => {
    setActiveId(row.interview_id)
    setRec(row.my_recommendation ?? 'yes')
    setStrengths('')
    setConcerns('')
    setSummary(row.my_feedback_summary ?? '')
  }

  const handleOpenResume = async (path: string) => {
    try {
      const signed = await getSignedResumeUrl(path, 180)
      window.open(signed, '_blank', 'noopener,noreferrer')
    } catch (err) {
      notify(friendlyMessage(err))
    }
  }

  const handleSubmit = async (e: FormEvent, interviewId: string) => {
    e.preventDefault()
    setSaving(true)
    try {
      await submitInterviewFeedback({
        interviewId,
        orgId,
        recommendation: rec,
        strengths,
        concerns,
        summary,
      })
      notify('Private interview feedback saved.')
      setActiveId(null)
      await load()
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return (
      <div className="org-empty">
        <Loader2 size={18} className="spin" /> Loading assigned interviews...
      </div>
    )
  }

  if (error) {
    return (
      <div className="org-error" role="alert">
        <span>{error}</span>
      </div>
    )
  }

  return (
    <div className="org-panel-stack">
      <div className="org-card">
        <div className="org-section-head">
          <div>
            <h3><CalendarClock size={16} /> Assigned Interviews ({orgName})</h3>
            <p className="org-muted">
              Only interviews assigned to your account are shown. Feedback remains strictly internal
              and is never visible to candidates.
            </p>
          </div>
          <button type="button" className="org-btn-secondary" onClick={() => void load()}>
            <RefreshCw size={14} /> Refresh
          </button>
        </div>
      </div>

      {interviews.length === 0 ? (
        <div className="org-card org-empty">
          <CalendarClock size={26} />
          <p>No active interviews assigned to you yet.</p>
        </div>
      ) : (
        interviews.map(iv => (
          <article key={iv.interview_id} className="org-card careers-org-job-card">
            <div className="careers-org-job-top">
              <div>
                <div className="careers-org-name-row">
                  <strong>{iv.applicant_name || `@${iv.applicant_username}`}</strong>
                  <span className="careers-pill">Round {iv.round_number}: {iv.round_name}</span>
                  <span className="careers-pill careers-pill--brand">{iv.status}</span>
                </div>
                <p className="org-muted">
                  {iv.opportunity_title} • {formatDateTime(iv.scheduled_at)} ({iv.duration_minutes} min, {iv.timezone_name})
                </p>
                <p className="org-muted">
                  Mode: {iv.interview_mode === 'online' ? 'Online' : 'In Person'}
                  {iv.venue ? ` • Venue: ${iv.venue}` : ''}
                </p>
              </div>
              <div className="org-btn-row">
                {iv.meeting_url && isSafeHttpUrl(iv.meeting_url) && (
                  <a
                    href={iv.meeting_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="org-btn-secondary"
                  >
                    Meeting Link <ExternalLink size={13} />
                  </a>
                )}
                {iv.resume_path && (
                  <button
                    type="button"
                    className="org-btn-secondary"
                    onClick={() => void handleOpenResume(iv.resume_path!)}
                  >
                    <FileText size={14} /> Resume ({iv.resume_filename || 'view'})
                  </button>
                )}
                <button
                  type="button"
                  className="org-btn-primary"
                  onClick={() => openFeedback(iv)}
                >
                  {iv.my_recommendation ? 'Edit My Feedback' : 'Submit Feedback'}
                </button>
              </div>
            </div>

            {iv.my_recommendation && activeId !== iv.interview_id && (
              <p className="careers-resume-tag">
                <CheckCircle2 size={14} /> My Recommendation:{' '}
                <strong>{INTERVIEW_RECOMMENDATION_LABELS[iv.my_recommendation]}</strong>
              </p>
            )}

            {activeId === iv.interview_id && (
              <form className="careers-private-notes" onSubmit={e => void handleSubmit(e, iv.interview_id)}>
                <div className="careers-private-header">
                  <Lock size={14} />
                  <strong>Private Interview Evaluation (Never Visible to Candidates)</strong>
                </div>

                <label className="careers-field">
                  <span>Recommendation</span>
                  <select
                    value={rec}
                    onChange={e => setRec(e.target.value as InterviewRecommendation)}
                  >
                    {INTERVIEW_RECOMMENDATIONS.map(r => (
                      <option key={r} value={r}>{INTERVIEW_RECOMMENDATION_LABELS[r]}</option>
                    ))}
                  </select>
                </label>

                <div className="org-form-grid">
                  <label className="careers-field">
                    <span>Strengths</span>
                    <textarea rows={2} value={strengths} onChange={e => setStrengths(e.target.value)} />
                  </label>
                  <label className="careers-field">
                    <span>Concerns / Follow-ups</span>
                    <textarea rows={2} value={concerns} onChange={e => setConcerns(e.target.value)} />
                  </label>
                </div>

                <label className="careers-field">
                  <span>Evaluation Summary *</span>
                  <textarea
                    rows={3}
                    required
                    minLength={2}
                    maxLength={3000}
                    value={summary}
                    onChange={e => setSummary(e.target.value)}
                    placeholder="Structured hiring rubric observations..."
                  />
                </label>

                <div className="org-btn-row">
                  <button type="submit" className="org-btn-primary" disabled={saving}>
                    {saving ? 'Saving...' : 'Save Private Feedback'}
                  </button>
                  <button type="button" className="org-btn-secondary" onClick={() => setActiveId(null)}>
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </article>
        ))
      )}
    </div>
  )
}
