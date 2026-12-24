import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  Award,
  BarChart3,
  Building2,
  CheckCircle2,
  GraduationCap,
  Loader2,
  Plus,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react'
import { friendlyMessage } from '../../lib/db'
import {
  APPLICATION_STATUS_LABELS,
  PLACEMENT_DRIVE_TYPES,
  PLACEMENT_DRIVE_TYPE_LABELS,
  PLACEMENT_OUTCOME_STATUSES,
  fetchPlacementCellAnalytics,
  fetchPlacementConsentedApps,
  fetchPlacementDrives,
  recordPlacementOutcome,
  upsertPlacementDrive,
  type PlacementCellAnalytics,
  type PlacementConsentedAppRow,
  type PlacementDriveRow,
  type PlacementDriveType,
  type PlacementOutcomeStatus,
} from '../../lib/careers'
import { canManageOrgCareers, type Organization } from '../../lib/organizations'

export type OrgPlacementPanelProps = {
  organization: Organization
  notify: (message: string) => void
}

export function OrgPlacementPanel({ organization, notify }: OrgPlacementPanelProps) {
  const canManage = canManageOrgCareers(organization.my_role)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [drives, setDrives] = useState<PlacementDriveRow[]>([])
  const [selectedDriveId, setSelectedDriveId] = useState<string>('all')
  const [consentedApps, setConsentedApps] = useState<PlacementConsentedAppRow[]>([])
  const [analytics, setAnalytics] = useState<PlacementCellAnalytics | null>(null)

  // Drive composer state
  const [driveOpen, setDriveOpen] = useState(false)
  const [driveTitle, setDriveTitle] = useState('')
  const [driveDesc, setDriveDesc] = useState('')
  const [driveYear, setDriveYear] = useState('2026-27')
  const [driveType, setDriveType] = useState<PlacementDriveType>('campus_placement')
  const [savingDrive, setSavingDrive] = useState(false)

  // Outcome recording state
  const [outcomeAppId, setOutcomeAppId] = useState<string | null>(null)
  const [outcomeStatus, setOutcomeStatus] = useState<PlacementOutcomeStatus>('offer_accepted')
  const [outcomeComp, setOutcomeComp] = useState('')
  const [savingOutcome, setSavingOutcome] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const driveFilter = selectedDriveId === 'all' ? null : selectedDriveId
      const [drvs, apps, stats] = await Promise.all([
        fetchPlacementDrives(organization.id),
        fetchPlacementConsentedApps(organization.id, driveFilter),
        fetchPlacementCellAnalytics(organization.id, driveFilter),
      ])
      setDrives(drvs)
      setConsentedApps(apps)
      setAnalytics(stats)
    } catch (err) {
      setError(friendlyMessage(err))
    } finally {
      setLoading(false)
    }
  }, [organization.id, selectedDriveId])

  useEffect(() => {
    void load()
  }, [load])

  const handleSaveDrive = async (e: FormEvent) => {
    e.preventDefault()
    setSavingDrive(true)
    try {
      await upsertPlacementDrive({
        orgId: organization.id,
        title: driveTitle,
        description: driveDesc,
        academicYear: driveYear,
        driveType,
        status: 'active',
      })
      notify('Placement drive created.')
      setDriveTitle('')
      setDriveDesc('')
      setDriveOpen(false)
      await load()
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setSavingDrive(false)
    }
  }

  const handleSaveOutcome = async (e: FormEvent, appId: string) => {
    e.preventDefault()
    setSavingOutcome(true)
    try {
      await recordPlacementOutcome({
        orgId: organization.id,
        applicationId: appId,
        outcomeStatus,
        compensationText: outcomeComp || null,
      })
      notify('Placement outcome recorded.')
      setOutcomeAppId(null)
      setOutcomeComp('')
      await load()
    } catch (err) {
      notify(friendlyMessage(err))
    } finally {
      setSavingOutcome(false)
    }
  }

  if (loading) {
    return (
      <div className="org-empty">
        <Loader2 size={18} className="spin" /> Loading Placement Cell workspace...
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
            <h3><GraduationCap size={16} /> College Placement Cell Coordination</h3>
            <p className="org-muted">
              Verified institution scope ({organization.college_name || 'Linked College'}).
              Only consented drive applications and direct placement-cell postings appear here.
            </p>
          </div>
          <div className="org-btn-row">
            {canManage && (
              <button
                type="button"
                className="org-btn-primary"
                onClick={() => setDriveOpen(v => !v)}
              >
                <Plus size={14} /> New Placement Drive
              </button>
            )}
            <button type="button" className="org-btn-secondary" onClick={() => void load()}>
              <RefreshCw size={14} /> Refresh
            </button>
          </div>
        </div>

        {analytics && (
          <div className="careers-kpi-grid">
            <div className="org-meta-tile">
              <small>Active Drives</small>
              <b>{analytics.active_drives} / {analytics.total_drives}</b>
            </div>
            <div className="org-meta-tile">
              <small>Consented Applications</small>
              <b>{analytics.total_consented_applications}</b>
            </div>
            <div className="org-meta-tile">
              <small>Offers Tracked</small>
              <b>{analytics.offers_count}</b>
            </div>
            <div className="org-meta-tile">
              <small>Students Placed</small>
              <b>{analytics.placed_students_count}</b>
            </div>
          </div>
        )}
      </div>

      {driveOpen && canManage && (
        <form className="org-card careers-editor-form" onSubmit={handleSaveDrive}>
          <h4>Create Campus Placement Drive</h4>
          <div className="org-form-grid">
            <label className="careers-field">
              <span>Drive Title *</span>
              <input
                type="text"
                required
                minLength={3}
                maxLength={140}
                value={driveTitle}
                onChange={e => setDriveTitle(e.target.value)}
                placeholder="e.g., 2027 Summer Internship & Campus Drive"
              />
            </label>
            <label className="careers-field">
              <span>Academic Year</span>
              <input
                type="text"
                value={driveYear}
                onChange={e => setDriveYear(e.target.value)}
                placeholder="2026-27"
              />
            </label>
            <label className="careers-field">
              <span>Drive Type</span>
              <select
                value={driveType}
                onChange={e => setDriveType(e.target.value as PlacementDriveType)}
              >
                {PLACEMENT_DRIVE_TYPES.map(t => (
                  <option key={t} value={t}>{PLACEMENT_DRIVE_TYPE_LABELS[t]}</option>
                ))}
              </select>
            </label>
          </div>
          <label className="careers-field">
            <span>Eligibility & Coordination Notes</span>
            <textarea
              rows={3}
              value={driveDesc}
              onChange={e => setDriveDesc(e.target.value)}
              placeholder="Participating departments, CGPA/semester notes, and timeline..."
            />
          </label>
          <div className="org-btn-row">
            <button type="submit" className="org-btn-primary" disabled={savingDrive}>
              {savingDrive ? 'Saving...' : 'Launch Drive'}
            </button>
            <button type="button" className="org-btn-secondary" onClick={() => setDriveOpen(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* Drives list */}
      <div className="org-card careers-editor-form">
        <div className="org-section-head">
          <h4><Building2 size={15} /> Placement Drives ({drives.length})</h4>
          <select
            aria-label="Filter by placement drive"
            value={selectedDriveId}
            onChange={e => setSelectedDriveId(e.target.value)}
          >
            <option value="all">All Drives</option>
            {drives.map(d => (
              <option key={d.id} value={d.id}>{d.title}</option>
            ))}
          </select>
        </div>
        {drives.length === 0 ? (
          <p className="org-muted">No placement drives created yet.</p>
        ) : (
          <div className="careers-drives-grid">
            {drives.map(d => (
              <div key={d.id} className="org-meta-tile careers-drive-tile">
                <div className="careers-org-name-row">
                  <strong>{d.title}</strong>
                  <span className="careers-pill">{d.status}</span>
                </div>
                <small className="org-muted">
                  {PLACEMENT_DRIVE_TYPE_LABELS[d.drive_type]} • {d.academic_year}
                </small>
                <div className="careers-metrics-strip">
                  <span><strong>{d.linked_opportunities}</strong> Roles</span>
                  <span><strong>{d.consented_applications}</strong> Consented Apps</span>
                  <span><strong>{d.offers_accepted}</strong> Placed</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Aggregate department breakdown */}
      {analytics && analytics.by_department.length > 0 && (
        <div className="org-card careers-editor-form">
          <h4><BarChart3 size={15} /> Department-Level Aggregate Outcomes</h4>
          <div className="careers-dept-bars">
            {analytics.by_department.map(row => (
              <div key={row.department} className="careers-dept-row">
                <span>{row.department}</span>
                <span>{row.applications} apps • {row.offers} offers</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Consented student progress & outcomes */}
      <div className="org-card careers-editor-form">
        <div className="org-section-head">
          <h4><ShieldCheck size={15} /> Scoped Student Progress ({consentedApps.length})</h4>
        </div>
        {consentedApps.length === 0 ? (
          <p className="org-muted">
            No consented student applications in this drive scope yet.
          </p>
        ) : (
          <div className="org-list">
            {consentedApps.map(app => (
              <div key={app.application_id} className="org-list-row careers-placement-app">
                <div className="careers-app-main">
                  <div className="careers-org-name-row">
                    <strong>{app.applicant_name || `@${app.applicant_username}`}</strong>
                    <span className="careers-pill">{APPLICATION_STATUS_LABELS[app.status]}</span>
                    {app.outcome_status && (
                      <span className="careers-pill careers-pill--success">
                        <Award size={12} /> {app.outcome_status.replace('_', ' ')}
                      </span>
                    )}
                  </div>
                  <small className="org-muted">
                    {app.opportunity_title} • {app.company_name}
                    {app.department_name ? ` • ${app.department_name}` : ''}
                    {app.graduation_year ? ` • Class of ${app.graduation_year}` : ''}
                  </small>
                </div>

                {outcomeAppId === app.application_id ? (
                  <form className="careers-inline-outcome" onSubmit={e => void handleSaveOutcome(e, app.application_id)}>
                    <select
                      value={outcomeStatus}
                      onChange={e => setOutcomeStatus(e.target.value as PlacementOutcomeStatus)}
                    >
                      {PLACEMENT_OUTCOME_STATUSES.map(st => (
                        <option key={st} value={st}>{st.replace('_', ' ')}</option>
                      ))}
                    </select>
                    <input
                      type="text"
                      placeholder="Package / stipend (optional)"
                      value={outcomeComp}
                      onChange={e => setOutcomeComp(e.target.value)}
                    />
                    <button type="submit" className="org-btn-primary" disabled={savingOutcome}>
                      <CheckCircle2 size={13} /> Save
                    </button>
                    <button type="button" className="org-btn-secondary" onClick={() => setOutcomeAppId(null)}>
                      Cancel
                    </button>
                  </form>
                ) : (
                  <button
                    type="button"
                    className="org-btn-secondary"
                    onClick={() => {
                      setOutcomeAppId(app.application_id)
                      setOutcomeStatus(app.outcome_status ?? 'offer_accepted')
                    }}
                  >
                    Record Outcome
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
