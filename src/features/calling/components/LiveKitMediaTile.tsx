import { useEffect, useRef } from 'react'
import { MicOff, Signal } from 'lucide-react'
import AvatarImage from '../../../components/AvatarImage'

type AttachableTrack = {
  attach: (element?: HTMLMediaElement) => HTMLMediaElement
  detach: (element?: HTMLMediaElement) => HTMLMediaElement[]
}

function isAttachableTrack(v: unknown): v is AttachableTrack {
  return Boolean(
    v &&
      typeof v === 'object' &&
      typeof (v as AttachableTrack).attach === 'function' &&
      typeof (v as AttachableTrack).detach === 'function',
  )
}

export function RemoteAudioRenderer({ track }: { track: unknown | null }) {
  const audioRef = useRef<HTMLAudioElement | null>(null)

  useEffect(() => {
    const el = audioRef.current
    if (!el || !isAttachableTrack(track)) return
    track.attach(el)
    void el.play().catch(() => undefined)
    return () => {
      try {
        track.detach(el)
      } catch {
        // Ignore teardown mismatch
      }
    }
  }, [track])

  return <audio ref={audioRef} autoPlay playsInline className="campus-call-hidden-audio" />
}

export function LiveKitMediaTile({
  name,
  avatarUrl,
  initials,
  videoTrack,
  audioTrack,
  muted,
  cameraOff,
  isSpeaking,
  quality,
  mirror,
  compact,
  className = '',
  subtitle,
  onClick,
}: {
  name: string
  avatarUrl?: string | null
  initials: string
  videoTrack: unknown | null
  audioTrack?: unknown | null
  muted?: boolean
  cameraOff?: boolean
  isSpeaking?: boolean
  quality?: 'unknown' | 'poor' | 'good' | 'excellent'
  mirror?: boolean
  compact?: boolean
  className?: string
  subtitle?: string | null
  onClick?: () => void
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const hasVideo = Boolean(videoTrack) && !cameraOff

  useEffect(() => {
    const el = videoRef.current
    if (!el || !hasVideo || !isAttachableTrack(videoTrack)) return
    videoTrack.attach(el)
    void el.play().catch(() => undefined)
    return () => {
      try {
        videoTrack.detach(el)
      } catch {
        // Ignore detach errors after room disconnect
      }
    }
  }, [hasVideo, videoTrack])

  return (
    <div
      className={`campus-call-tile${isSpeaking ? ' is-speaking' : ''}${compact ? ' is-compact' : ''}${onClick ? ' is-clickable' : ''} ${className}`}
      onClick={onClick}
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={onClick ? (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onClick()
        }
      } : undefined}
    >
      {audioTrack ? <RemoteAudioRenderer track={audioTrack} /> : null}

      {hasVideo ? (
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          className={`campus-call-video${mirror ? ' is-mirrored' : ''}`}
        />
      ) : (
        <div className="campus-call-tile-fallback">
          <div className={`campus-call-avatar-ring${isSpeaking ? ' is-speaking' : ''}`}>
            <AvatarImage src={avatarUrl} fallback={initials} />
          </div>
          {!compact && <span className="campus-call-fallback-name">{name}</span>}
          {!compact && subtitle && <span className="campus-call-fallback-sub">{subtitle}</span>}
        </div>
      )}

      {!compact && (
        <div className="campus-call-tile-meta">
          <span className="campus-call-tile-label">{name}</span>
          <span className="campus-call-tile-badges">
            {muted && (
              <span className="campus-call-badge-muted" aria-label="Muted">
                <MicOff size={12} />
              </span>
            )}
            {quality === 'poor' && (
              <span className="campus-call-badge-poor" title="Weak connection">
                <Signal size={12} />
              </span>
            )}
          </span>
        </div>
      )}
    </div>
  )
}
