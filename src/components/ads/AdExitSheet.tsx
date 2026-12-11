import { useState } from 'react'
import { Building2, Info, QrCode, ShieldCheck, Sparkles, X } from 'lucide-react'
import type { SponsoredAd } from '../../lib/ads'
import {
  AD_EXIT_CLASSES,
  CAMPAIGN_OBJECTIVES,
  recordAdExit,
  type AdExitClass,
  type AdPlacement,
} from '../../lib/brandMarketing'
import { buildBrandQrUrl } from '../../lib/qrCode'
import QrCodeCard from './QrCodeCard'
import { useSwipeSheet } from './useSwipeSheet'

export function AdExitSheet({
  ad,
  displayId,
  placement = 'feed',
  onClose,
  onExited,
  onOpenBrand,
  flash,
}: {
  ad: SponsoredAd
  displayId: string
  placement?: AdPlacement
  onClose: () => void
  onExited: (exitClass: AdExitClass, brandId?: string | null) => void
  onOpenBrand?: (slug: string, campaignId?: string | null) => void
  flash?: (msg: string) => void
}) {
  const [selectedClass, setSelectedClass] = useState<AdExitClass | null>(null)
  const [note, setNote] = useState('')
  const [showQr, setShowQr] = useState(false)
  const [busy, setBusy] = useState(false)

  const { sheetRef, sheetStyle, dismiss, handleProps } = useSwipeSheet(onClose)

  const qrSlug = ad.campaign_qr_slug || ad.brand_qr_slug || ad.brand_handle || null
  const qrUrl = qrSlug ? buildBrandQrUrl(qrSlug, ad.id) : null
  const activeMeta = AD_EXIT_CLASSES.find(c => c.key === selectedClass) ?? null

  const submitExit = async (cls: AdExitClass, reasonNote?: string) => {
    setBusy(true)
    try {
      const res = await recordAdExit({
        campaignId: ad.id,
        displayId,
        exitClass: cls,
        placement,
        note: reasonNote,
      })
      if (cls === 'hide_brand') {
        flash?.(`Muted all ads from ${ad.brand_name || ad.advertiser_name} for ${res.hide_days || 90} days.`)
      } else if (cls === 'misleading' || cls === 'inappropriate') {
        flash?.('Thank you — this ad has been hidden and flagged for CAMPUS review.')
      } else {
        flash?.('Preference saved — you won’t see this ad again.')
      }
      onExited(cls, ad.brand_id)
    } catch {
      flash?.('Ad hidden for this session.')
      onExited(cls, ad.brand_id)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop ad-sheet-backdrop" role="dialog" aria-modal="true" aria-label="Ad controls and feedback" onClick={dismiss}>
      <div
        ref={sheetRef}
        className="modal-card ad-sheet-card ad-exit-sheet"
        style={sheetStyle}
        onClick={e => e.stopPropagation()}
      >
        <div className="ad-sheet-grab" {...handleProps}>
          <span className="ad-sheet-pill" aria-hidden="true"/>
          <div className="modal-head">
            <div>
              <p className="ad-eyebrow">Sponsored Controls</p>
              <h3>Why you’re seeing this ad</h3>
            </div>
            <button type="button" className="icon-button" onClick={dismiss} aria-label="Close ad controls">
              <X size={18}/>
            </button>
          </div>
        </div>

        <div className="ad-why-box">
          <p className="ad-why-row">
            <Building2 size={15} aria-hidden="true"/>
            <span>
              Paid promotion by <b>{ad.brand_name || ad.advertiser_name}</b>
              {ad.brand_handle ? ` (@${ad.brand_handle})` : ''}
              {ad.brand_verified && (
                <> · <ShieldCheck size={13} style={{ color: 'var(--brand)', verticalAlign: 'text-bottom' }}/> Verified</>
              )}
            </span>
          </p>
          <p className="ad-why-row">
            <Info size={15} aria-hidden="true"/>
            <span>
              {ad.target_college_name
                ? `Delivered to students affiliated with ${ad.target_college_name}.`
                : 'Delivered strictly via college campus targeting.'}
              {ad.objective && CAMPAIGN_OBJECTIVES[ad.objective]
                ? ` Objective: ${CAMPAIGN_OBJECTIVES[ad.objective].label}.`
                : ''}
            </span>
          </p>
          <p className="ad-why-row">
            <Sparkles size={15} aria-hidden="true"/>
            <span>Zero third-party ad trackers or external profile sales on CAMPUS.</span>
          </p>
        </div>

        {(qrSlug || ad.brand_handle) && (
          <div className="ad-exit-quick">
            {onOpenBrand && (ad.brand_qr_slug || ad.brand_handle || qrSlug) && (
              <button
                type="button"
                className="ad-action"
                onClick={() => {
                  onClose()
                  onOpenBrand(ad.brand_qr_slug || ad.brand_handle || qrSlug!, ad.id)
                }}
              >
                <Building2 size={14}/> View Brand Page
              </button>
            )}
            {qrUrl && (
              <button type="button" className="ad-action" onClick={() => setShowQr(v => !v)}>
                <QrCode size={14}/> {showQr ? 'Hide QR Pass' : 'Save / Share QR'}
              </button>
            )}
          </div>
        )}

        {showQr && qrUrl && (
          <div style={{ marginBottom: 12 }}>
            <QrCodeCard
              title={ad.headline}
              subtitle={ad.brand_name || ad.advertiser_name}
              handle={ad.brand_handle}
              verified={ad.brand_verified}
              url={qrUrl}
              logoUrl={ad.advertiser_logo_url}
              badgeLabel="Ad QR Pass"
              compact
              flash={flash}
            />
          </div>
        )}

        <div className="ad-exit-section">
          <h4>Hide or report this ad</h4>
          <p className="ad-fineprint" style={{ marginTop: 2, marginBottom: 8 }}>
            Choose an exit reason so CAMPUS stops showing irrelevant or unwanted campaigns.
          </p>

          <div className="ad-exit-options" role="radiogroup" aria-label="Ad exit classes">
            {AD_EXIT_CLASSES.map(item => {
              const isSelected = selectedClass === item.key
              return (
                <button
                  key={item.key}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  disabled={busy}
                  className={`ad-exit-option${isSelected ? ' on' : ''} sev-${item.severity}`}
                  onClick={() => {
                    if (item.requiresNote) {
                      setSelectedClass(item.key)
                    } else {
                      void submitExit(item.key)
                    }
                  }}
                >
                  <div>
                    <b>{item.title}</b>
                    <small>{item.subtitle}</small>
                  </div>
                  <span>{item.durationLabel}</span>
                </button>
              )
            })}
          </div>

          {activeMeta?.requiresNote && (
            <div className="ad-exit-note-box">
              <label className="ad-field">
                <span>Tell reviewers what happened (optional)</span>
                <textarea
                  rows={2}
                  maxLength={240}
                  value={note}
                  placeholder="Describe the misleading claim or policy issue…"
                  onChange={e => setNote(e.target.value)}
                />
              </label>
              <div className="ads-campaign-actions" style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="ad-primary"
                  style={{ padding: '9px 16px', fontSize: '12px' }}
                  disabled={busy}
                  onClick={() => void submitExit(activeMeta.key, note)}
                >
                  {busy ? 'Submitting…' : 'Hide & Submit Report'}
                </button>
                <button
                  type="button"
                  className="ad-secondary"
                  style={{ padding: '9px 14px', fontSize: '12px' }}
                  disabled={busy}
                  onClick={() => setSelectedClass(null)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export default AdExitSheet
