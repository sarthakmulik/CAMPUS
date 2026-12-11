import { useCallback, useEffect, useState } from 'react'
import { Check, CheckCircle2, Clock, ExternalLink, ShieldAlert, ShieldCheck, XCircle } from 'lucide-react'
import { CTA_LABELS, adMediaUrl } from '../../lib/ads'
import { safeHttpUrl } from '../../lib/safeUrl'
import {
  AD_FORMATS,
  AD_PLACEMENTS,
  BRAND_CATEGORIES,
  CAMPAIGN_OBJECTIVES,
  fetchReviewQueueAdmin,
  resolveBrandLogoUrl,
  reviewCampaignAdmin,
  verifyBrandAdmin,
  type ReviewQueueBrand,
  type ReviewQueueCampaign,
  type ReviewQueuePayload,
} from '../../lib/brandMarketing'
import AdMediaPlayer from './AdMediaPlayer'

export function ReviewQueuePanel({
  flash,
  onReviewed,
}: {
  flash: (msg: string) => void
  onReviewed?: () => void
}) {
  const [data, setData] = useState<ReviewQueuePayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [rejectTarget, setRejectTarget] = useState<ReviewQueueCampaign | null>(null)
  const [rejectNote, setRejectNote] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const payload = await fetchReviewQueueAdmin()
      setData(payload)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load review queue.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const handleCampaignDecision = async (c: ReviewQueueCampaign, decision: 'approve' | 'reject', note?: string) => {
    setBusyId(c.id)
    try {
      const next = await reviewCampaignAdmin(c.id, decision, note)
      flash(decision === 'approve' ? `Approved "${c.name}" (${next}).` : `Returned "${c.name}" to advertiser.`)
      setRejectTarget(null)
      setRejectNote('')
      await load()
      onReviewed?.()
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Review action failed.')
    } finally {
      setBusyId(null)
    }
  }

  const handleBrandStatus = async (b: ReviewQueueBrand, status: 'verified' | 'unverified' | 'suspended') => {
    setBusyId(b.id)
    try {
      await verifyBrandAdmin(b.id, status)
      flash(`Brand @${b.handle} marked ${status}.`)
      await load()
      onReviewed?.()
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Could not update brand status.')
    } finally {
      setBusyId(null)
    }
  }

  if (loading && !data) return <p className="ads-state" role="status">Loading review &amp; brand verification queue…</p>
  if (error) {
    return (
      <p className="ad-error" role="alert">
        {error}
        <button type="button" className="ad-action" onClick={() => void load()}>Retry</button>
      </p>
    )
  }

  const campaigns = data?.campaigns ?? []
  const brands = data?.brands ?? []

  return (
    <div className="ads-review-wrap">
      <div className="ads-section-head">
        <h3><Clock size={16}/> Campaigns Pending Review ({campaigns.length})</h3>
      </div>

      {campaigns.length === 0 ? (
        <p className="ads-state">No self-serve campaigns are waiting in the moderation queue right now.</p>
      ) : (
        <ul className="ads-campaign-cards">
          {campaigns.map(c => {
            const thumb = adMediaUrl(c.creative_thumb_path ?? c.creative_path)
            return (
              <li key={c.id} className="ads-campaign-card">
                <div className="ads-campaign-top">
                  <div className="ads-creative-thumb">
                    {thumb
                      ? <AdMediaPlayer
                          kind={c.creative_kind === 'video' && !c.creative_thumb_path ? 'video' : 'image'}
                          src={thumb}
                          alt=""
                          className=""
                          width={240}
                          controls={false}
                        />
                      : <span className="ads-creative-empty">No media</span>}
                  </div>
                  <div className="ads-campaign-id">
                    <span className="ads-status st-pending_review">In Review</span>
                    <b>{c.name}</b>
                    <span className="ads-advertiser">
                      {c.advertiser_name}
                      {c.brand_handle ? ` (@${c.brand_handle})` : ''}
                      {c.brand_verified ? ' ✓ Verified' : ''}
                      {' · '}{(c.ad_format && AD_FORMATS[c.ad_format]?.label) || 'Image Ad'}
                      {' · Submitted by '}{c.owner_name}
                    </span>
                  </div>
                </div>

                <div className="brand-review-copy">
                  <p><b>Headline:</b> {c.headline}</p>
                  <p>{c.description}</p>
                  <p className="ad-fineprint">
                    {CAMPAIGN_OBJECTIVES[c.objective]?.label || c.objective} · {CTA_LABELS[c.cta]} →{' '}
                    {(() => {
                      const safeDest = safeHttpUrl(c.destination_url)
                      return safeDest ? (
                        <a href={safeDest} target="_blank" rel="noopener noreferrer">
                          {safeDest} <ExternalLink size={11}/>
                        </a>
                      ) : (
                        <span>Invalid or non-HTTP link blocked</span>
                      )
                    })()}
                  </p>
                  <p className="ad-fineprint">
                    Placements: {c.placements.map(p => AD_PLACEMENTS[p]?.label || p).join(', ')} · Window:{' '}
                    {new Date(c.start_at).toLocaleDateString()} → {new Date(c.end_at).toLocaleDateString()}
                  </p>
                </div>

                <div className="college-chips">
                  {c.colleges.map(col => (
                    <span key={col.id} className="college-chip static">{col.short_name || col.name}</span>
                  ))}
                </div>

                <div className="ads-campaign-actions">
                  <button
                    type="button"
                    className="ad-primary"
                    style={{ padding: '8px 15px', fontSize: '12px' }}
                    disabled={busyId === c.id}
                    onClick={() => void handleCampaignDecision(c, 'approve')}
                  >
                    <Check size={14}/> {busyId === c.id ? 'Approving…' : 'Approve & Publish'}
                  </button>
                  <button
                    type="button"
                    className="ad-secondary"
                    style={{ padding: '8px 15px', fontSize: '12px' }}
                    disabled={busyId === c.id}
                    onClick={() => { setRejectTarget(c); setRejectNote('') }}
                  >
                    <XCircle size={14}/> Reject with feedback
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      )}

      <div className="ads-section-head" style={{ marginTop: 8 }}>
        <h3><ShieldCheck size={16}/> Brand IDs Directory &amp; Verification ({brands.length})</h3>
      </div>

      {brands.length === 0 ? (
        <p className="ads-state">No Brand IDs registered yet.</p>
      ) : (
        <ul className="ads-campaign-cards">
          {brands.map(b => {
            const logo = resolveBrandLogoUrl(b)
            return (
              <li key={b.id} className="ads-campaign-card">
                <div className="ads-campaign-top">
                  <div className="ads-creative-thumb">
                    {logo ? <img src={logo} alt={b.name}/> : <span className="ads-creative-empty">{b.name.slice(0, 2).toUpperCase()}</span>}
                  </div>
                  <div className="ads-campaign-id">
                    <span className={`ads-status st-${b.verification_status === 'verified' ? 'active' : b.verification_status === 'pending' ? 'pending_review' : b.verification_status === 'suspended' ? 'rejected' : 'draft'}`}>
                      {b.verification_status}
                    </span>
                    <b>{b.name} (@{b.handle})</b>
                    <span className="ads-advertiser">
                      {BRAND_CATEGORIES[b.category]?.label || b.category} · Owner: {b.owner_name} · QR Scans: {b.qr_scans_count}
                    </span>
                  </div>
                </div>
                {b.tagline && <p className="ad-fineprint" style={{ margin: 0 }}>{b.tagline}</p>}
                {(b.website_url || b.contact_email || b.instagram_handle) && (
                  <p className="ad-fineprint" style={{ margin: 0 }}>
                    {b.website_url ? `${b.website_url} · ` : ''}
                    {b.instagram_handle ? `@${b.instagram_handle} · ` : ''}
                    {b.contact_email || ''}
                  </p>
                )}
                <div className="ads-campaign-actions">
                  {b.verification_status !== 'verified' && (
                    <button
                      type="button"
                      className="ad-action"
                      disabled={busyId === b.id}
                      onClick={() => void handleBrandStatus(b, 'verified')}
                    >
                      <CheckCircle2 size={13}/> Verify Brand
                    </button>
                  )}
                  {b.verification_status === 'verified' && (
                    <button
                      type="button"
                      className="ad-action"
                      disabled={busyId === b.id}
                      onClick={() => void handleBrandStatus(b, 'unverified')}
                    >
                      Unverify
                    </button>
                  )}
                  {b.verification_status !== 'suspended' && (
                    <button
                      type="button"
                      className="ad-action"
                      disabled={busyId === b.id}
                      onClick={() => void handleBrandStatus(b, 'suspended')}
                    >
                      <ShieldAlert size={13}/> Suspend
                    </button>
                  )}
                  {b.verification_status === 'suspended' && (
                    <button
                      type="button"
                      className="ad-action"
                      disabled={busyId === b.id}
                      onClick={() => void handleBrandStatus(b, 'unverified')}
                    >
                      Reinstate
                    </button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}

      {rejectTarget && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Reject campaign reason">
          <div className="modal-card brand-insights-modal">
            <div className="modal-head">
              <h3>Return “{rejectTarget.name}” with Feedback</h3>
            </div>
            <label className="ad-field" style={{ padding: '0 4px' }}>
              <span>What does the advertiser need to fix? *</span>
              <textarea
                rows={3}
                value={rejectNote}
                onChange={e => setRejectNote(e.target.value)}
                placeholder="e.g. Destination URL is broken / misleading pricing claim — update copy and resubmit."
              />
            </label>
            <div className="ads-campaign-actions" style={{ marginTop: 12 }}>
              <button
                type="button"
                className="ad-primary"
                disabled={!rejectNote.trim() || busyId === rejectTarget.id}
                onClick={() => void handleCampaignDecision(rejectTarget, 'reject', rejectNote)}
              >
                Confirm rejection
              </button>
              <button type="button" className="ad-secondary" onClick={() => setRejectTarget(null)}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default ReviewQueuePanel
