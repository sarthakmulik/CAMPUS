import { useEffect, useState } from 'react'
import { ExternalLink, Globe, QrCode, ShieldCheck, Sparkles, X } from 'lucide-react'
import { CTA_LABELS, adMediaUrl } from '../../lib/ads'
import {
  BRAND_CATEGORIES,
  CAMPAIGN_OBJECTIVES,
  recordBrandQrScan,
  resolveBrandLogoUrl,
  resolveBrandQr,
  type ResolvedQrLanding,
} from '../../lib/brandMarketing'
import { buildBrandQrUrl } from '../../lib/qrCode'
import { safeHttpUrl } from '../../lib/safeUrl'
import AdMediaPlayer from './AdMediaPlayer'
import QrCodeCard from './QrCodeCard'
import { useSwipeSheet } from './useSwipeSheet'

export function BrandLandingModal({
  slug,
  campaignId,
  source = 'qr',
  onClose,
  flash,
}: {
  slug: string
  campaignId?: string | null
  source?: 'qr' | 'share_link' | 'profile_card'
  onClose: () => void
  flash?: (msg: string) => void
}) {
  const [data, setData] = useState<ResolvedQrLanding | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [showQr, setShowQr] = useState(false)
  const { sheetRef, sheetStyle, dismiss, handleProps } = useSwipeSheet(onClose)

  useEffect(() => {
    let active = true
    setLoading(true)
    setError(null)
    resolveBrandQr(slug)
      .then(res => {
        if (!active) return
        if (!res) {
          setError('This Brand ID or campaign pass was not found or is currently unavailable.')
        } else {
          setData(res)
          void recordBrandQrScan({
            slug,
            campaignId: campaignId ?? res.matched_campaign_id ?? null,
            source,
          })
        }
      })
      .catch(err => {
        if (active) setError(err instanceof Error ? err.message : 'Could not load Brand landing.')
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => { active = false }
  }, [slug, campaignId, source])

  const brand = data?.brand ?? null
  const campaigns = data?.campaigns ?? []
  const focusedId = campaignId || data?.matched_campaign_id || null
  const sortedCampaigns = [...campaigns].sort((a, b) =>
    a.id === focusedId ? -1 : b.id === focusedId ? 1 : 0,
  )
  const logo = resolveBrandLogoUrl(brand)

  return (
    <div className="modal-backdrop ad-sheet-backdrop" role="dialog" aria-modal="true" aria-label="Brand showcase" onClick={dismiss}>
      <div
        ref={sheetRef}
        className="modal-card ad-sheet-card brand-landing-modal"
        style={sheetStyle}
        onClick={e => e.stopPropagation()}
      >
        <div className="ad-sheet-grab" {...handleProps}>
          <span className="ad-sheet-pill" aria-hidden="true"/>
          <div className="modal-head">
            <div>
              <p className="ad-eyebrow">CAMPUS Brand Showcase</p>
              <h3>{brand?.name || 'Sponsored Showcase'}</h3>
            </div>
            <button type="button" className="icon-button" onClick={dismiss} aria-label="Close brand showcase">
              <X size={18}/>
            </button>
          </div>
        </div>

        {loading && <p className="ads-state" role="status">Loading brand showcase…</p>}
        {error && <p className="ad-error" role="alert">{error}</p>}

        {!loading && !error && data && (
          <div className="brand-landing-body">
            {brand && (
              <div className="brand-landing-hero">
                {logo ? (
                  <img className="brand-landing-logo" src={logo} alt={brand.name}/>
                ) : (
                  <span className="brand-landing-logo fallback">{brand.name.slice(0, 2).toUpperCase()}</span>
                )}
                <div className="brand-landing-info">
                  <div className="brand-landing-name">
                    <h4>{brand.name}</h4>
                    {brand.verified && (
                      <span className="brand-verified-badge"><ShieldCheck size={13}/> Verified Brand</span>
                    )}
                  </div>
                  <p className="brand-landing-handle">
                    @{brand.handle} · {BRAND_CATEGORIES[brand.category]?.label || brand.category}
                  </p>
                  {brand.tagline && <p className="brand-landing-tagline">{brand.tagline}</p>}
                  {brand.bio && <p className="brand-landing-bio">{brand.bio}</p>}

                  <div className="brand-landing-links">
                    {(() => {
                      const safeSite = safeHttpUrl(brand.website_url)
                      return safeSite ? (
                        <a
                          className="ad-action"
                          href={safeSite}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <Globe size={13}/> Website <ExternalLink size={12}/>
                        </a>
                      ) : null
                    })()}
                    {(() => {
                      const ig = (brand.instagram_handle || '').replace(/^@+/, '').replace(/[^a-zA-Z0-9._]/g, '')
                      return ig ? (
                        <a
                          className="ad-action"
                          href={`https://instagram.com/${encodeURIComponent(ig)}`}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          @{ig}
                        </a>
                      ) : null
                    })()}
                    <button type="button" className="ad-action" onClick={() => setShowQr(v => !v)}>
                      <QrCode size={13}/> {showQr ? 'Hide QR' : 'Share QR'}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {showQr && brand && (
              <QrCodeCard
                title={brand.name}
                subtitle={brand.tagline}
                handle={brand.handle}
                verified={brand.verified}
                url={buildBrandQrUrl(brand.qr_slug, focusedId)}
                scanCount={brand.qr_scans_count}
                logoUrl={logo}
                compact
                flash={flash}
              />
            )}

            <div className="brand-landing-offers">
              <h5><Sparkles size={14}/> Active Offers &amp; Campaigns ({sortedCampaigns.length})</h5>
              {sortedCampaigns.length === 0 ? (
                <p className="ads-state" style={{ margin: 0 }}>
                  No currently active student offers under this Brand ID.
                </p>
              ) : (
                <div className="brand-offers-list">
                  {sortedCampaigns.map(c => {
                    const media = adMediaUrl(c.creative_path)
                    const thumb = adMediaUrl(c.creative_thumb_path)
                    const isFocused = c.id === focusedId
                    return (
                      <article key={c.id} className={`brand-offer-card${isFocused ? ' focused' : ''}`}>
                        {media && (
                          <AdMediaPlayer
                            kind={c.creative_kind}
                            src={media}
                            thumbSrc={thumb}
                            alt={c.headline}
                            className="brand-offer-media"
                            width={900}
                            autoPlay={false}
                          />
                        )}
                        <div className="brand-offer-copy">
                          <span className="ads-status st-active">
                            {CAMPAIGN_OBJECTIVES[c.objective]?.label || 'Sponsored'}
                          </span>
                          <b>{c.headline}</b>
                          <p>{c.description}</p>
                          {c.creative_slides && c.creative_slides.length > 1 && (
                            <div className="ad-carousel-preview" style={{ width: '100%', marginTop: 4 }}>
                              {c.creative_slides.map(s => (
                                <div key={s.id} className="ad-carousel-slide">
                                  <AdMediaPlayer
                                    kind={s.kind}
                                    src={adMediaUrl(s.media_url) || s.media_url}
                                    thumbSrc={s.thumb_url ? (adMediaUrl(s.thumb_url) || s.thumb_url) : null}
                                    className=""
                                    width={480}
                                  />
                                  {s.headline && <small>{s.headline}</small>}
                                </div>
                              ))}
                            </div>
                          )}
                          {c.collection_items && c.collection_items.length > 0 && (
                            <div className="ad-collection-rail" style={{ width: '100%' }}>
                              {c.collection_items.map(item => {
                                const itemUrl = safeHttpUrl(item.destination_url || c.destination_url)
                                return (
                                  <a
                                    key={item.id}
                                    className="ad-collection-card"
                                    href={itemUrl || '#'}
                                    target={itemUrl ? '_blank' : undefined}
                                    rel={itemUrl ? 'noopener noreferrer' : undefined}
                                    onClick={e => { if (!itemUrl) e.preventDefault() }}
                                  >
                                    <div className="ad-collection-thumb">
                                      <AdMediaPlayer kind="image" src={adMediaUrl(item.image_url) || item.image_url} alt={item.title} className="" width={480}/>
                                      {item.badge && <span className="ad-collection-badge">{item.badge}</span>}
                                    </div>
                                    <b>{item.title}</b>
                                    {item.price && <span>{item.price}</span>}
                                  </a>
                                )
                              })}
                            </div>
                          )}
                          {(() => {
                            const safeDest = safeHttpUrl(c.destination_url)
                            return safeDest ? (
                              <a
                                className="ad-cta"
                                href={safeDest}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                {CTA_LABELS[c.cta]} <ExternalLink size={13} style={{ marginLeft: 6 }}/>
                              </a>
                            ) : null
                          })()}
                        </div>
                      </article>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export default BrandLandingModal
