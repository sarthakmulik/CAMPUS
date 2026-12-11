import { useEffect, useRef, useState } from 'react'
import { useSignedMediaUrl, refreshSignedMedia } from '../../lib/signedMedia'
import { optimizeAdImageUrl } from '../../lib/adMediaUpload'
import { canonicalMediaKey } from '../../lib/mediaAspect'
import ReelPlayer from '../ReelPlayer'

export function AdMediaPlayer({
  kind,
  src,
  thumbSrc,
  alt = '',
  className = 'post-media ad-media',
  width = 1080,
  controls = true,
  autoPlay,
  loop = false,
  muted = true,
  objectFit = 'contain',
  onClick,
}: {
  kind: 'image' | 'video'
  src: string | null | undefined
  thumbSrc?: string | null
  alt?: string
  className?: string
  width?: number
  controls?: boolean
  autoPlay?: boolean
  loop?: boolean
  muted?: boolean
  objectFit?: 'contain' | 'cover'
  onClick?: () => void
}) {
  const signedMedia = useSignedMediaUrl(src || null)
  const signedThumb = useSignedMediaUrl(thumbSrc || null)
  const [retried, setRetried] = useState(false)
  const [aspectRatio, setAspectRatio] = useState<number | undefined>(undefined)
  const rawVideoRef = useRef<HTMLVideoElement | null>(null)

  const resolvedUrl = signedMedia.url || (src && /^https?:|^blob:|^data:/i.test(src) ? src : null)
  const resolvedThumb = signedThumb.url || (thumbSrc && /^https?:|^blob:|^data:/i.test(thumbSrc) ? thumbSrc : null)

  useEffect(() => {
    setRetried(false)
    setAspectRatio(undefined)
  }, [src])

  // Keep DOM `.muted` & play/pause synchronized for borderless Reels/Story/thumbnail videos.
  useEffect(() => {
    const v = rawVideoRef.current
    if (!v) return
    v.muted = muted
  }, [muted, resolvedUrl])

  useEffect(() => {
    const v = rawVideoRef.current
    if (!v || kind !== 'video' || controls) return
    if (autoPlay) {
      void v.play().catch(() => { /* wait for user gesture if browser blocks unmuted autoplay */ })
    } else if (!v.paused) {
      v.pause()
    }
  }, [autoPlay, kind, controls, resolvedUrl])

  if (!resolvedUrl) return null

  if (kind === 'image') {
    const fastSrc = optimizeAdImageUrl(resolvedUrl, width, 80) ?? resolvedUrl
    return (
      <img
        className={className}
        src={fastSrc}
        alt={alt}
        loading="lazy"
        onClick={onClick}
      />
    )
  }

  const fastPoster = resolvedThumb ? (optimizeAdImageUrl(resolvedThumb, 720, 78) ?? resolvedThumb) : undefined

  if (controls) {
    return (
      <ReelPlayer
        src={resolvedUrl}
        poster={fastPoster}
        aspectRatio={aspectRatio}
        playbackKey={canonicalMediaKey(src || resolvedUrl) || resolvedUrl}
        allowAutoplay={autoPlay ?? true}
        loop={loop || true}
        className={className}
        objectFit={objectFit}
        onDimensions={(w, h) => {
          if (w > 0 && h > 0) setAspectRatio(Math.max(0.56, Math.min(2.2, w / h)))
        }}
        onMediaError={() => {
          if (!retried && src) {
            setRetried(true)
            void refreshSignedMedia(src)
          }
        }}
      />
    )
  }

  return (
    <video
      ref={rawVideoRef}
      className={className}
      src={resolvedUrl}
      poster={fastPoster}
      autoPlay={Boolean(autoPlay)}
      loop={loop}
      muted={muted}
      playsInline
      preload="metadata"
      onClick={onClick}
      onError={() => {
        if (!retried && src) {
          setRetried(true)
          void refreshSignedMedia(src)
        }
      }}
    />
  )
}

export default AdMediaPlayer
