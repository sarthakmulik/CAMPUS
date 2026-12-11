import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Maximize2,
  MoreHorizontal,
  QrCode,
  ShieldCheck,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import type { SponsoredAd } from '../lib/ads'
import { CTA_LABELS, adMediaUrl, recordAdClick, recordAdImpression } from '../lib/ads'
import { type AdPlacement } from '../lib/brandMarketing'
import { getPreferredVideoMuted, setPreferredVideoMuted, subscribeVideoMuted } from '../lib/videoPlaybackManager'
import { safeHttpUrl } from '../lib/safeUrl'
import AdExitSheet from './ads/AdExitSheet'
import AdMediaPlayer from './ads/AdMediaPlayer'

/**
 * Sponsored feed / discover card. Renders across all 7 Meta-style ad formats
 * (`image`, `video`, `carousel`, `slideshow`, `collection`, `story`, `reels`),
 * transparently signed for Backblaze B2 videos and CDN-optimized via ImageKit.
 */
export function SponsoredCard({
  ad,
  placement = 'feed',
  onHide,
  onMuteBrand,
  onOpenBrand,
  flash,
}: {
  ad: SponsoredAd
  placement?: AdPlacement
  onHide?: () => void
  onMuteBrand?: (brandId: string) => void
  onOpenBrand?: (slug: string, campaignId?: string | null) => void
  flash?: (message: string) => void
}) {
  const [hidden, setHidden] = useState(false)
  const [controlsOpen, setControlsOpen] = useState(false)
  const [storyOpen, setStoryOpen] = useState(false)
  const [carouselIdx, setCarouselIdx] = useState(0)
  const [slideshowIdx, setSlideshowIdx] = useState(0)
  const [muted, setMuted] = useState(() => getPreferredVideoMuted())

  useEffect(() => subscribeVideoMuted(setMuted), [])

  useEffect(() => {
    if (!storyOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setStoryOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [storyOpen])

  const cardRef = useRef<HTMLElement | null>(null)
  const displayId = useMemo(
    () => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random()}`),
    [],
  )
  const impressionRef = useRef(false)
  const visibilityRef = useRef(false)
  const dwellTimerRef = useRef<number | null>(null)

  const format = ad.ad_format || (ad.creative_kind === 'video' ? 'video' : 'image')
  const slides = ad.creative_slides ?? []
  const collection = ad.collection_items ?? []

  // Auto-cycle slideshow image frames cleanly when in kinetic image mode
  useEffect(() => {
    if (format !== 'slideshow' || ad.creative_kind === 'video' || slides.length < 2) return
    const timer = window.setInterval(() => {
      setSlideshowIdx(idx => (idx + 1) % slides.length)
    }, 2600)
    return () => window.clearInterval(timer)
  }, [format, ad.creative_kind, slides.length])

  useEffect(() => {
    const node = cardRef.current
    if (!node || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(entries => {
      const entry = entries[0]
      if (!entry) return
      const visible = entry.isIntersecting && entry.intersectionRatio >= 0.5
      if (visible && !visibilityRef.current) {
        visibilityRef.current = true
        if (!impressionRef.current) {
          dwellTimerRef.current = window.setTimeout(() => {
            if (visibilityRef.current && !impressionRef.current) {
              impressionRef.current = true
              void recordAdImpression(ad.id, displayId)
            }
          }, 1000)
        }
      } else if (!visible && visibilityRef.current) {
        visibilityRef.current = false
        if (dwellTimerRef.current !== null) {
          window.clearTimeout(dwellTimerRef.current)
          dwellTimerRef.current = null
        }
      }
    }, { threshold: [0, 0.5, 1] })
    observer.observe(node)
    return () => {
      observer.disconnect()
      if (dwellTimerRef.current !== null) window.clearTimeout(dwellTimerRef.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (hidden) return null

  const initials = ad.advertiser_name.trim().split(/\s+/).filter(Boolean).map(p => p[0]).slice(0, 2).join('').toUpperCase() || 'SP'
  const onCta = () => { void recordAdClick(ad.id, displayId) }
  const brandSlug = ad.brand_qr_slug || ad.brand_handle || ad.campaign_qr_slug || null
  const safeMainDest = safeHttpUrl(ad.destination_url)

  const renderPrimaryMedia = () => {
    if (format === 'carousel' && slides.length > 0) {
      const safeIdx = Math.min(carouselIdx, slides.length - 1)
      const slide = slides[safeIdx]
      const slideUrl = adMediaUrl(slide.media_url) || slide.media_url
      const slideThumb = slide.thumb_url ? (adMediaUrl(slide.thumb_url) || slide.thumb_url) : null
      const slideDest = safeHttpUrl(slide.destination_url || ad.destination_url)
      return (
        <div className="ad-carousel-stage">
          <div className="ad-carousel-viewport">
            <AdMediaPlayer
              kind={slide.kind}
              src={slideUrl}
              thumbSrc={slideThumb}
              alt={slide.headline || ad.headline}
              className="post-media ad-media"
              width={900}
              muted={muted}
            />
            {slides.length > 1 && (
              <>
                <span className="ad-carousel-counter">{safeIdx + 1} / {slides.length}</span>
                <button
                  type="button"
                  className="ad-carousel-nav prev"
                  aria-label="Previous carousel card"
                  onClick={() => setCarouselIdx(i => (i - 1 + slides.length) % slides.length)}
                >
                  <ChevronLeft size={18}/>
                </button>
                <button
                  type="button"
                  className="ad-carousel-nav next"
                  aria-label="Next carousel card"
                  onClick={() => setCarouselIdx(i => (i + 1) % slides.length)}
                >
                  <ChevronRight size={18}/>
                </button>
              </>
            )}
          </div>
          {(slide.headline || slideDest) && (
            <div className="ad-carousel-caption">
              <b>{slide.headline || ad.headline}</b>
              {slideDest && (
                <a href={slideDest} target="_blank" rel="noopener noreferrer sponsored" onClick={onCta}>
                  Open <ExternalLink size={12}/>
                </a>
              )}
            </div>
          )}
        </div>
      )
    }

    if (format === 'slideshow' && ad.creative_kind !== 'video' && slides.length >= 2) {
      const activeSlide = slides[slideshowIdx % slides.length]
      const slideUrl = adMediaUrl(activeSlide.media_url) || activeSlide.media_url
      return (
        <div className="ad-slideshow-frame">
          <AdMediaPlayer
            kind="image"
            src={slideUrl}
            alt={`${ad.advertiser_name} — ${activeSlide.headline || ad.headline}`}
            className="post-media ad-media ad-slideshow-img"
            width={1080}
          />
          <div className="ad-slideshow-dots" aria-hidden="true">
            {slides.map((s, idx) => (
              <span key={s.id} className={idx === slideshowIdx % slides.length ? 'on' : ''}/>
            ))}
          </div>
        </div>
      )
    }

    if (format === 'story' || format === 'reels') {
      return (
        <div className={`ad-vertical-stage fmt-${format}`}>
          {format === 'story' && (
            <div className="ad-story-bars" aria-hidden="true">
              <span className="on"/>
            </div>
          )}
          <AdMediaPlayer
            kind={ad.creative_kind}
            src={ad.creative_url}
            thumbSrc={ad.creative_thumb_url}
            alt={`${ad.advertiser_name} — ${ad.headline}`}
            className="ad-vertical-media"
            width={900}
            controls={false}
            autoPlay={ad.creative_kind === 'video'}
            loop
            muted={muted}
          />
          <div className="ad-vertical-overlay">
            {ad.creative_kind === 'video' && (
              <button
                type="button"
                className="ad-vertical-pill-btn"
                onClick={() => {
                  const next = !muted
                  setMuted(next)
                  setPreferredVideoMuted(next)
                }}
                aria-label={muted ? 'Unmute video ad' : 'Mute video ad'}
              >
                {muted ? <VolumeX size={15}/> : <Volume2 size={15}/>}
                <span>{muted ? 'Sound off' : 'Sound on'}</span>
              </button>
            )}
            {format === 'story' && (
              <button
                type="button"
                className="ad-vertical-pill-btn"
                onClick={() => setStoryOpen(true)}
              >
                <Maximize2 size={14}/> Full-screen Story
              </button>
            )}
          </div>
        </div>
      )
    }

    if (!ad.creative_url) return null
    return (
      <AdMediaPlayer
        kind={ad.creative_kind}
        src={ad.creative_url}
        thumbSrc={ad.creative_thumb_url}
        alt={`${ad.advertiser_name} — ${ad.headline}`}
        className="post-media ad-media"
        width={1080}
        controls={ad.creative_kind === 'video'}
        autoPlay={format === 'slideshow' && ad.creative_kind === 'video'}
        loop={format === 'slideshow'}
        muted={muted}
      />
    )
  }

  return (
    <>
      <article className={`post-card ad-card pl-${placement} fmt-${format}`} ref={cardRef} data-ad-id={ad.id}>
        <div className="post-head">
          <button
            type="button"
            className="post-author-link ad-author-btn"
            onClick={() => {
              if (brandSlug && onOpenBrand) onOpenBrand(brandSlug, ad.id)
              else setControlsOpen(true)
            }}
          >
            <span className="avatar post-avatar">
              {ad.advertiser_logo_url
                ? <img src={ad.advertiser_logo_url} alt="" loading="lazy"/>
                : <span className="ad-initials">{initials}</span>}
            </span>
            <span className="post-id">
              <span className="post-namerow">
                <b>{ad.brand_name || ad.advertiser_name}</b>
                {ad.brand_verified && (
                  <span className="brand-verified-inline" title="Verified CAMPUS Brand">
                    <ShieldCheck size={14} aria-hidden="true"/>
                  </span>
                )}
              </span>
              <span className="post-idline ad-sponsored-line">
                <span className="ad-sponsored-label">Sponsored</span>
              </span>
            </span>
          </button>
          <div className="ad-head-controls">
            {brandSlug && (
              <button
                type="button"
                className="icon-button ad-qr-trigger"
                aria-label="Open brand QR pass and details"
                onClick={() => {
                  if (onOpenBrand) onOpenBrand(brandSlug, ad.id)
                  else setControlsOpen(true)
                }}
              >
                <QrCode size={17}/>
              </button>
            )}
            <button
              type="button"
              className="icon-button more-button"
              aria-label="Ad controls, why am I seeing this ad, or hide ad"
              onClick={() => setControlsOpen(true)}
            >
              <MoreHorizontal size={18}/>
            </button>
          </div>
        </div>
        <div className="post-content ad-ig-content">
          {renderPrimaryMedia()}

          {safeMainDest && format !== 'story' && format !== 'reels' && (
            <a
              className="ad-ig-cta-bar"
              href={safeMainDest}
              target="_blank"
              rel="noopener noreferrer sponsored"
              onClick={onCta}
            >
              <span>{CTA_LABELS[ad.cta] ?? 'Learn more'}</span>
              <ChevronRight size={17} aria-hidden="true"/>
            </a>
          )}

          {format === 'collection' && collection.length > 0 && (
            <div className="ad-collection-rail" aria-label="Product catalogue">
              {collection.map(prod => {
                const pUrl = safeHttpUrl(prod.destination_url || ad.destination_url)
                const imgSrc = adMediaUrl(prod.image_url) || prod.image_url
                return (
                  <a
                    key={prod.id}
                    className="ad-collection-card"
                    href={pUrl || '#'}
                    target={pUrl ? '_blank' : undefined}
                    rel={pUrl ? 'noopener noreferrer sponsored' : undefined}
                    onClick={e => {
                      if (!pUrl) {
                        e.preventDefault()
                        return
                      }
                      onCta()
                    }}
                  >
                    <div className="ad-collection-thumb">
                      <AdMediaPlayer kind="image" src={imgSrc} alt={prod.title} className="" width={480}/>
                      {prod.badge && <span className="ad-collection-badge">{prod.badge}</span>}
                    </div>
                    <b>{prod.title}</b>
                    {prod.price && <span>{prod.price}</span>}
                  </a>
                )
              })}
            </div>
          )}

          <div className="ad-ig-caption">
            <p className="ad-ig-headline">
              <b>{ad.brand_name || ad.advertiser_name}</b> {ad.headline}
            </p>
            {ad.description && <p className="ad-ig-desc">{ad.description}</p>}
          </div>

          <div className="ad-ig-meta">
            <span>{ad.target_college_name ? `Targeted to ${ad.target_college_name}` : 'Campus sponsored'}</span>
            <span aria-hidden="true">·</span>
            <button type="button" className="ad-why-trigger" onClick={() => setControlsOpen(true)}>
              Why this ad?
            </button>
            {safeMainDest && (format === 'story' || format === 'reels') && (
              <>
                <span aria-hidden="true">·</span>
                <a
                  className="ad-ig-inline-link"
                  href={safeMainDest}
                  target="_blank"
                  rel="noopener noreferrer sponsored"
                  onClick={onCta}
                >
                  {CTA_LABELS[ad.cta] ?? 'Learn more'} <ExternalLink size={12} aria-hidden="true"/>
                </a>
              </>
            )}
          </div>
        </div>
      </article>

      {storyOpen && (
        <div
          className="ad-story-fullscreen"
          role="dialog"
          aria-modal="true"
          aria-label="Full-screen Story Ad"
          onClick={() => setStoryOpen(false)}
        >
          <div className="ad-story-shell" onClick={e => e.stopPropagation()}>
            <div className="ad-story-bars"><span className="on"/></div>
            <div className="ad-story-top">
              <div className="ad-story-brand">
                <span className="avatar post-avatar">
                  {ad.advertiser_logo_url ? <img src={ad.advertiser_logo_url} alt=""/> : <span className="ad-initials">{initials}</span>}
                </span>
                <div>
                  <b>{ad.brand_name || ad.advertiser_name}</b>
                  <small>Sponsored Story</small>
                </div>
              </div>
              <button type="button" className="icon-button" style={{ color: '#fff' }} onClick={() => setStoryOpen(false)} aria-label="Close story">
                <X size={22}/>
              </button>
            </div>
            <div className="ad-story-media-wrap">
              <AdMediaPlayer
                kind={ad.creative_kind}
                src={ad.creative_url}
                thumbSrc={ad.creative_thumb_url}
                className="ad-story-media"
                width={1080}
                autoPlay
                loop
                muted={false}
                controls={false}
              />
            </div>
            <div className="ad-story-footer">
              <b>{ad.headline}</b>
              <p>{ad.description}</p>
              {safeMainDest && (
                <a className="ad-primary" href={safeMainDest} target="_blank" rel="noopener noreferrer sponsored" onClick={onCta}>
                  {CTA_LABELS[ad.cta] ?? 'Learn more'} <ExternalLink size={14}/>
                </a>
              )}
            </div>
          </div>
        </div>
      )}

      {controlsOpen && (
        <AdExitSheet
          ad={ad}
          displayId={displayId}
          placement={placement}
          onClose={() => setControlsOpen(false)}
          onExited={(exitClass, brandId) => {
            setControlsOpen(false)
            setHidden(true)
            onHide?.()
            if (exitClass === 'hide_brand' && brandId) onMuteBrand?.(brandId)
          }}
          onOpenBrand={onOpenBrand}
          flash={flash}
        />
      )}
    </>
  )
}

export default SponsoredCard
