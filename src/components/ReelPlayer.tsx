import { useEffect, useId, useRef, useState } from 'react'
import { Pause, Play, Volume2, VolumeX } from 'lucide-react'
import type { MediaDimSource } from '../lib/mediaAspect'
import { canonicalMediaKey } from '../lib/mediaAspect'
import {
  getPreferredVideoMuted,
  type PreloadTier,
  registerManagedVideo,
  setPreferredVideoMuted,
  subscribeVideoMuted,
  toggleUserPlayback,
} from '../lib/videoPlaybackManager'

/**
 * CAMPUS reel player: replaces the bare <video controls> with an in-brand
 * player — Instagram-style viewport-managed autoplay (muted by default),
 * tap-to-pause/resume override, thin scrubber, shared sound toggle, and
 * time readout over a gradient bar.
 */
export default function ReelPlayer({
  src,
  poster,
  aspectRatio,
  preloadMode = 'metadata',
  playbackKey,
  allowAutoplay = true,
  loop = true,
  className = '',
  objectFit = 'contain',
  onOpenFullReel,
  onDimensions,
  onMediaError,
}: {
  src: string
  poster?: string | null
  aspectRatio?: number
  preloadMode?: 'none' | 'metadata' | 'auto'
  playbackKey?: string
  allowAutoplay?: boolean
  loop?: boolean
  className?: string
  objectFit?: 'contain' | 'cover'
  onOpenFullReel?: () => void
  onDimensions?: (width: number, height: number, sourceKind: MediaDimSource) => void
  onMediaError?: () => void
}) {
  const playerRef = useRef<HTMLDivElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const scrubbingRef = useRef(false)
  const instanceId = useId()
  const stableMediaKey = playbackKey ?? (canonicalMediaKey(src) || src)
  const registrationId = `feed:${stableMediaKey}:${instanceId}`

  const [playing, setPlaying] = useState(false)
  const [playDesired, setPlayDesired] = useState(false)
  const [autoplayBlocked, setAutoplayBlocked] = useState(false)
  const [buffering, setBuffering] = useState(false)
  const [showBuffering, setShowBuffering] = useState(false)
  const [muted, setMuted] = useState(() => getPreferredVideoMuted())
  const [current, setCurrent] = useState(0)
  const [duration, setDuration] = useState(0)
  const [frameReady, setFrameReady] = useState(false)
  const [posterReady, setPosterReady] = useState(false)
  const [promotedPreload, setPromotedPreload] = useState(false)
  const [managedPreload, setManagedPreload] = useState<PreloadTier | null>(null)

  const onDimensionsRef = useRef(onDimensions)
  onDimensionsRef.current = onDimensions

  useEffect(() => {
    setFrameReady(false)
    setPlaying(false)
    setPlayDesired(false)
    setAutoplayBlocked(false)
    setBuffering(false)
    setShowBuffering(false)
    setPromotedPreload(false)
  }, [src])

  useEffect(() => {
    const waitingNow = buffering && (playDesired || playing)
    if (!waitingNow) {
      setShowBuffering(false)
      return
    }
    const timer = window.setTimeout(() => setShowBuffering(true), 280)
    return () => window.clearTimeout(timer)
  }, [buffering, playDesired, playing])

  useEffect(() => {
    setPosterReady(false)
  }, [poster])

  // Sync shared session mute state across Feed videos consistently.
  useEffect(() => {
    const syncMute = (nextMuted: boolean) => {
      setMuted(nextMuted)
      if (videoRef.current) videoRef.current.muted = nextMuted
    }
    syncMute(getPreferredVideoMuted())
    return subscribeVideoMuted(syncMute)
  }, [])

  // Register this video with the centralized single-active-video playback coordinator.
  useEffect(() => {
    if (!src) return
    return registerManagedVideo({
      id: registrationId,
      mediaKey: stableMediaKey,
      surface: 'feed',
      allowAutoplay,
      getVideo: () => videoRef.current,
      getContainer: () => playerRef.current,
      onPlayStateChange: isPlaying => {
        setPlaying(isPlaying)
        setPlayDesired(isPlaying)
        if (isPlaying) {
          setAutoplayBlocked(false)
          if ((videoRef.current?.readyState ?? 0) < 3) setBuffering(true)
        } else {
          setBuffering(false)
        }
      },
      onAutoplayBlocked: () => {
        setPlaying(false)
        setPlayDesired(false)
        setAutoplayBlocked(true)
        setBuffering(false)
      },
      onPromotePreload: () => setPromotedPreload(true),
      onPreloadModeChange: tier => setManagedPreload(tier),
    })
  }, [registrationId, stableMediaKey, src, allowAutoplay])

  const effectivePreload: PreloadTier = promotedPreload ? 'auto' : (managedPreload ?? preloadMode)

  // Kick browser range buffering when an idle unstarted video upgrades to metadata/auto.
  useEffect(() => {
    const video = videoRef.current
    if (!video || !src || effectivePreload === 'none') return
    video.preload = effectivePreload
    if (video.readyState === 0 && video.networkState !== 2) {
      try { video.load() } catch { /* ignore unsupported preload kicks */ }
    }
  }, [src, effectivePreload])

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    const onTime = () => setCurrent(video.currentTime)
    const onMeta = () => {
      setDuration(Number.isFinite(video.duration) ? video.duration : 0)
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        onDimensionsRef.current?.(video.videoWidth, video.videoHeight, 'video')
      }
    }
    const onFrame = () => {
      setFrameReady(true)
      setBuffering(false)
    }
    const onWaiting = () => {
      if (!video.paused) setBuffering(true)
    }
    const onPlayingNow = () => {
      setPlaying(true)
      setPlayDesired(true)
      setAutoplayBlocked(false)
      setFrameReady(true)
      setBuffering(false)
    }
    const onEnd = () => {
      setPlaying(false)
      setPlayDesired(false)
      setBuffering(false)
    }
    const onPlay = () => {
      setPlaying(true)
      setPlayDesired(true)
      setAutoplayBlocked(false)
    }
    const onPause = () => {
      setPlaying(false)
      setPlayDesired(false)
      setBuffering(false)
    }
    video.addEventListener('timeupdate', onTime)
    video.addEventListener('loadedmetadata', onMeta)
    video.addEventListener('loadeddata', onFrame)
    video.addEventListener('canplay', onFrame)
    video.addEventListener('canplaythrough', onFrame)
    video.addEventListener('waiting', onWaiting)
    video.addEventListener('stalled', onWaiting)
    video.addEventListener('playing', onPlayingNow)
    video.addEventListener('ended', onEnd)
    video.addEventListener('play', onPlay)
    video.addEventListener('pause', onPause)
    if (video.readyState >= 1 && video.videoWidth > 0 && video.videoHeight > 0) {
      onDimensionsRef.current?.(video.videoWidth, video.videoHeight, 'video')
    }
    if (video.readyState >= 2) {
      setFrameReady(true)
      setBuffering(false)
    }
    return () => {
      video.removeEventListener('timeupdate', onTime)
      video.removeEventListener('loadedmetadata', onMeta)
      video.removeEventListener('loadeddata', onFrame)
      video.removeEventListener('canplay', onFrame)
      video.removeEventListener('canplaythrough', onFrame)
      video.removeEventListener('waiting', onWaiting)
      video.removeEventListener('stalled', onWaiting)
      video.removeEventListener('playing', onPlayingNow)
      video.removeEventListener('ended', onEnd)
      video.removeEventListener('play', onPlay)
      video.removeEventListener('pause', onPause)
    }
  }, [src])

  const togglePlay = () => {
    toggleUserPlayback(registrationId)
  }

  const handleSurfaceActivate = () => {
    if (onOpenFullReel) {
      onOpenFullReel()
    } else {
      togglePlay()
    }
  }

  const toggleMute = (event: React.MouseEvent) => {
    event.stopPropagation()
    const video = videoRef.current
    const nextMuted = !(video ? video.muted : muted)
    if (video) video.muted = nextMuted
    setMuted(nextMuted)
    setPreferredVideoMuted(nextMuted)
  }

  const seekToClientX = (el: HTMLDivElement, clientX: number) => {
    const video = videoRef.current
    if (!video || !duration) return
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    const nextTime = ratio * duration
    video.currentTime = nextTime
    setCurrent(nextTime)
  }

  const seek = (event: React.MouseEvent<HTMLDivElement>) => {
    event.stopPropagation()
    seekToClientX(event.currentTarget, event.clientX)
  }

  const onProgressPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.stopPropagation()
    scrubbingRef.current = true
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* ignore unsupported */ }
    seekToClientX(event.currentTarget, event.clientX)
  }

  const onProgressPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return
    event.stopPropagation()
    seekToClientX(event.currentTarget, event.clientX)
  }

  const onProgressPointerEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return
    event.stopPropagation()
    scrubbingRef.current = false
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch { /* ignore */ }
  }

  const fmt = (seconds: number) => {
    const m = Math.floor(seconds / 60)
    const s = Math.floor(seconds - m * 60)
    return `${m}:${s.toString().padStart(2, '0')}`
  }

  const pct = duration ? Math.min(100, (current / duration) * 100) : 0

  return (
    <div
      ref={playerRef}
      className={className ? `reel-player ${className}` : 'reel-player'}
      style={aspectRatio ? { aspectRatio: String(aspectRatio) } : undefined}
      onClick={handleSurfaceActivate}
      role="button"
      aria-label={onOpenFullReel ? 'Open in Reels' : (playing ? 'Pause video' : 'Play video')}
      tabIndex={0}
      onKeyDown={event => { if (event.key === ' ' || event.key === 'Enter') { event.preventDefault(); handleSurfaceActivate() } }}
    >
      {poster && (
        <img
          className={`reel-player-poster${posterReady ? ' loaded' : ''}${frameReady && playing ? ' hidden' : ''}`}
          style={{ objectFit }}
          src={poster}
          alt=""
          aria-hidden="true"
          decoding="async"
          onLoad={event => {
            setPosterReady(true)
            const img = event.currentTarget
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              onDimensionsRef.current?.(img.naturalWidth, img.naturalHeight, 'poster')
            }
          }}
        />
      )}
      <video
        ref={videoRef}
        className={`reel-video${frameReady ? ' ready' : ''}`}
        style={{ objectFit }}
        src={src}
        poster={poster || undefined}
        preload={effectivePreload}
        loop={loop}
        playsInline
        muted={muted}
        onError={() => onMediaError?.()}
      />
      {(!playing && (!playDesired || autoplayBlocked)) && (
        <span className="reel-big-play" aria-hidden="true"><Play size={22} fill="currentColor" strokeWidth={1.75} /></span>
      )}
      {((playDesired || playing) && buffering) && (
        <span className="reel-buffer-bar" aria-hidden="true"/>
      )}
      {((playDesired || playing) && showBuffering) && (
        <span className="reel-buffering-pill" aria-label="Buffering video"><span className="reels-spinner small" aria-hidden="true"/></span>
      )}
      <div className="reel-bar" onClick={event => event.stopPropagation()}>
        <button type="button" className="reel-bar-button" onClick={togglePlay} aria-label={playing ? 'Pause' : 'Play'}>
          {playing ? <Pause size={16} /> : <Play size={16} />}
        </button>
        <div
          className="reel-progress"
          onClick={seek}
          onPointerDown={onProgressPointerDown}
          onPointerMove={onProgressPointerMove}
          onPointerUp={onProgressPointerEnd}
          onPointerCancel={onProgressPointerEnd}
          role="slider"
          aria-label="Seek"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(current)}
        >
          <span className="reel-track"><i style={{ width: `${pct}%` }} /></span>
        </div>
        <span className="reel-time">{fmt(current)} / {fmt(duration)}</span>
        <button type="button" className="reel-bar-button" onClick={toggleMute} aria-label={muted ? 'Unmute' : 'Mute'}>
          {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
        </button>
      </div>
    </div>
  )
}
