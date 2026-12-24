import { useCallback, useEffect, useState } from 'react'
import { BarChart3, Loader2, RefreshCw } from 'lucide-react'
import { friendlyMessage } from '../../lib/db'
import {
  APPLICATION_STATUS_LABELS,
  fetchOrgRecruitmentAnalytics,
  type OrgRecruitmentAnalytics,
} from '../../lib/careers'

export type OrgAnalyticsPanelProps = {
  orgId: string
  orgName: string
}

export function OrgAnalyticsPanel({ orgId, orgName }: OrgAnalyticsPanelProps) {
  const [days, setDays] = useState(90)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [data, setData] = useState<OrgRecruitmentAnalytics | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetchOrgRecruitmentAnalytics(orgId, days)
      setData(res)
    } catch (err) {
      setError(friendlyMessage(err))
    } finally {
      setLoading(false)
    }
  }, [orgId, days])

  useEffect(() => {
    void load()
  }, [load])

  if (loading) {
    return (
      <div className="org-empty">
        <Loader2 size={18} className="spin" /> Computing recruitment analytics...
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

  if (!data) return null

  return (
    <div className="org-panel-stack">
      <div className="org-card">
        <div className="org-section-head">
          <div>
            <h3><BarChart3 size={16} /> Recruitment Analytics ({orgName})</h3>
            <p className="org-muted">
              Aggregated hiring metrics across the last {data.window_days} days. Individual candidate records are excluded.
            </p>
          </div>
          <div className="org-btn-row">
            <select
              aria-label="Analytics time window"
              value={days}
              onChange={e => setDays(Number(e.target.value))}
            >
              <option value={30}>Last 30 days</option>
              <option value={90}>Last 90 days</option>
              <option value={180}>Last 180 days</option>
              <option value={365}>Last 365 days</option>
            </select>
            <button type="button" className="org-btn-secondary" onClick={() => void load()}>
              <RefreshCw size={14} /> Refresh
            </button>
          </div>
        </div>

        <div className="careers-kpi-grid">
          <div className="org-meta-tile">
            <small>Total Applications</small>
            <b>{data.active_applications}</b>
            <small className="org-muted">{data.withdrawn_count} withdrawn</small>
          </div>
          <div className="org-meta-tile">
            <small>Shortlisting Rate</small>
            <b>{data.shortlisting_rate_pct}%</b>
          </div>
          <div className="org-meta-tile">
            <small>Interview Conversion</small>
            <b>{data.interview_conversion_pct}%</b>
          </div>
          <div className="org-meta-tile">
            <small>Offer Rate & Accepted</small>
            <b>{data.offer_rate_pct}% ({data.offer_acceptance_count})</b>
          </div>
          <div className="org-meta-tile">
            <small>Avg Days to Offer</small>
            <b>{data.avg_days_to_hire != null ? `${data.avg_days_to_hire}d` : '—'}</b>
          </div>
          <div className="org-meta-tile">
            <small>Live Roles</small>
            <b>{data.active_opportunities} / {data.total_opportunities}</b>
          </div>
        </div>
      </div>

      <div className="org-card careers-editor-form">
        <h4>Applications by Stage</h4>
        {data.by_stage.length === 0 ? (
          <p className="org-muted">No applications recorded in this window.</p>
        ) : (
          <div className="careers-dept-bars">
            {data.by_stage.map(item => (
              <div key={item.status} className="careers-dept-row">
                <span>{APPLICATION_STATUS_LABELS[item.status] ?? item.status}</span>
                <strong>{item.count}</strong>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="org-card careers-editor-form">
        <h4>Role Performance Breakdown</h4>
        {data.opportunity_breakdown.length === 0 ? (
          <p className="org-muted">No roles posted yet.</p>
        ) : (
          <div className="org-list">
            {data.opportunity_breakdown.map(op => (
              <div key={op.opportunity_id} className="org-list-row">
                <div>
                  <strong>{op.title}</strong>
                  <small className="org-muted"> • {op.status}</small>
                </div>
                <div className="careers-metrics-strip">
                  <span><strong>{op.applications}</strong> Apps</span>
                  <span><strong>{op.shortlisted}</strong> Shortlisted</span>
                  <span><strong>{op.offers}</strong> Offers</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
