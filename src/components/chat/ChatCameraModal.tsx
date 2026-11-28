import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Camera,
  Check,
  Eye,
  EyeOff,
  Flashlight,
  RefreshCw,
  Send,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import { useOverlayBackGuard } from '../../lib/navHistory'
import { tapHaptic } from '../../platform/haptics'

type Props = {
  open: boolean
  mode?: 'chat' | 'post'
  peerName: string
  busy?: boolean
  onClose: () => void
  onSendMedia: (file: File, caption: string, viewOnce: boolean) => Promise<void> | void
  onAttachMedia?: (file: File, viewOnce: boolean) => void
}

type CapturedMedia = {
  file: File
  url: string
  kind: 'image' | 'video'
  durationSec?: number
}

const MAX_VIDEO_SECONDS = 30
const HOLD_THRESHOLD_MS = 220
const MAX_ZOOM = 4
const ZOOM_CHIPS = [1, 1.5, 2, 3] as const

/** Compute centered 9:16 source rectangle inside (vw, vh) with optional digital zoom. */
function computeCrop9x16(vw: number, vh: number, digitalZoom: number) {
  const targetRatio = 9 / 16
  const srcRatio = vw / vh
  let baseW: number
  let baseH: number
  if (srcRatio > targetRatio) {
    baseH = vh
    baseW = vh * targetRatio
  } else {
    baseW = vw
    baseH = vw / targetRatio
  }
  const safeZoom = Math.max(1, digitalZoom)
  const cw = baseW / safeZoom
  const ch = baseH / safeZoom
  const sx = (vw - cw) / 2
  const sy = (vh - ch) / 2
  return { sx, sy, cw, ch, baseW, baseH }
}

/**
 * Instagram-style vertical 9:16 chat camera:
 * - Native 9:16 vertical stage & output for BOTH photos and videos (zero 4:3 jump).
 * - Tap shutter for crisp 9:16 JPEG photo; hold shutter (>= 220ms) for vertical
 *   9:16 video with mic audio.
 * - While holding shutter, slide finger up/down to smoothly zoom in & out.
 * - Also supports pinch-to-zoom, zoom preset chips, double-tap flip, torch, and
 *   View-Once toggle for both photos & videos.
 */
export function ChatCameraModal({
  open,
  mode = 'chat',
  peerName,
  busy = false,
  onClose,
  onSendMedia,
  onAttachMedia,
}: Props) {
  useOverlayBackGuard(open, onClose)

  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const audioStreamRef = useRef<MediaStream | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const recCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const recRafRef = useRef<number | null>(null)
  const recChunksRef = useRef<Blob[]>([])
  const recTimerRef = useRef<number | null>(null)
  const recStartMsRef = useRef(0)
  const lastTapTimeRef = useRef(0)

  // Shutter hold + slide-zoom state refs
  const holdTimerRef = useRef<number | null>(null)
  const pointerStateRef = useRef<{
    active: boolean
    pointerId: number
    startY: number
    baseZoom: number
    recordingStarted: boolean
  }>({
    active: false,
    pointerId: -1,
    startY: 0,
    baseZoom: 1,
    recordingStarted: false,
  })

  // Pinch zoom state
  const pinchStateRef = useRef<{
    startDist: number
    startZoom: number
  } | null>(null)
  const activeTouchesRef = useRef<Map<number, { x: number; y: number }>>(new Map())

  const [facing, setFacing] = useState<'environment' | 'user'>('environment')
  const [torchOn, setTorchOn] = useState(false)
  const [torchSupported, setTorchSupported] = useState(false)
  const [hwZoomRange, setHwZoomRange] = useState<{ min: number; max: number } | null>(null)
  const [zoom, setZoom] = useState(1)
  const zoomRef = useRef(1)
  zoomRef.current = zoom

  const [starting, setStarting] = useState(false)
  const [camError, setCamError] = useState<string | null>(null)
  const [captured, setCaptured] = useState<CapturedMedia | null>(null)
  const [caption, setCaption] = useState('')
  const [viewOnce, setViewOnce] = useState(false)
  const [flashBlink, setFlashBlink] = useState(false)
  const [recording, setRecording] = useState(false)
  const recordingRef = useRef(false)
  recordingRef.current = recording
  const [recMs, setRecMs] = useState(0)
  const [reviewMuted, setReviewMuted] = useState(false)

  // Digital zoom applied on preview/canvas when camera lacks hardware zoom
  const digitalZoom = hwZoomRange ? 1 : zoom
  const digitalZoomRef = useRef(1)
  digitalZoomRef.current = digitalZoom

  const facingRef = useRef(facing)
  facingRef.current = facing

  const stopRecordingResources = useCallback(() => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current)
      holdTimerRef.current = null
    }
    if (recTimerRef.current !== null) {
      window.clearInterval(recTimerRef.current)
      recTimerRef.current = null
    }
    if (recRafRef.current !== null) {
      cancelAnimationFrame(recRafRef.current)
      recRafRef.current = null
    }
    if (audioStreamRef.current) {
      for (const t of audioStreamRef.current.getTracks()) {
        try { t.stop() } catch { /* ignore */ }
      }
      audioStreamRef.current = null
    }
  }, [])

  const stopStream = useCallback(() => {
    stopRecordingResources()
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      try { recorderRef.current.stop() } catch { /* ignore */ }
    }
    recorderRef.current = null
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try { track.stop() } catch { /* ignore */ }
      }
      streamRef.current = null
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null
    }
    setRecording(false)
    setRecMs(0)
    setTorchOn(false)
    setTorchSupported(false)
  }, [stopRecordingResources])

  const applyZoomValue = useCallback(async (nextZoom: number) => {
    const clamped = Math.min(MAX_ZOOM, Math.max(1, Number(nextZoom.toFixed(2))))
    setZoom(clamped)
    zoomRef.current = clamped
    const track = streamRef.current?.getVideoTracks()[0]
    if (track && hwZoomRange) {
      const hwTarget = Math.min(hwZoomRange.max, Math.max(hwZoomRange.min, clamped))
      try {
        await track.applyConstraints({
          advanced: [{ zoom: hwTarget } as MediaTrackConstraintSet],
        })
      } catch {
        // Digital crop still applies cleanly if driver rejects constraint
      }
    }
  }, [hwZoomRange])

  const startCamera = useCallback(async (mode: 'environment' | 'user') => {
    stopStream()
    if (!navigator.mediaDevices?.getUserMedia) {
      setCamError('Camera is not available on this device or browser.')
      return
    }
    setStarting(true)
    setCamError(null)
    setZoom(1)
    zoomRef.current = 1
    setHwZoomRange(null)

    try {
      // Use natural wide-FOV sensor framing first so mobile browsers avoid zoomed video crop
      const constraintChain: MediaStreamConstraints[] = [
        {
          video: {
            facingMode: { ideal: mode },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
          audio: false,
        },
        {
          video: { facingMode: { ideal: mode } },
          audio: false,
        },
      ]

      let stream: MediaStream | null = null
      let lastErr: unknown = null
      for (const c of constraintChain) {
        try {
          stream = await navigator.mediaDevices.getUserMedia(c)
          break
        } catch (err) {
          lastErr = err
        }
      }
      if (!stream) throw lastErr ?? new Error('Unable to open camera')

      streamRef.current = stream
      const track = stream.getVideoTracks()[0]
      if (track && typeof track.getCapabilities === 'function') {
        const caps = track.getCapabilities() as MediaTrackCapabilities & {
          torch?: boolean
          zoom?: { min?: number; max?: number }
        }
        setTorchSupported(Boolean(caps.torch && mode === 'environment'))
        if (caps.zoom && typeof caps.zoom.max === 'number' && caps.zoom.max > 1.1) {
          setHwZoomRange({
            min: Math.max(1, caps.zoom.min ?? 1),
            max: Math.min(MAX_ZOOM, caps.zoom.max),
          })
        }
      }

      if (videoRef.current) {
        videoRef.current.srcObject = stream
        await videoRef.current.play().catch(() => {})
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : ''
      if (/denied|notallowed/i.test(msg)) {
        setCamError('Camera permission is blocked. Enable Camera in Android App Settings or use Gallery.')
      } else if (/notfound|overconstrained/i.test(msg)) {
        setCamError('No usable camera was found on this device.')
      } else {
        setCamError('Could not start the camera right now.')
      }
    } finally {
      setStarting(false)
    }
  }, [stopStream])

  useEffect(() => {
    if (!open) {
      stopStream()
      setCaptured(prev => {
        if (prev) URL.revokeObjectURL(prev.url)
        return null
      })
      setCaption('')
      setViewOnce(false)
      setCamError(null)
      return
    }
    if (!captured) {
      void startCamera(facing)
    }
    return () => { stopStream() }
  }, [open, facing, captured, startCamera, stopStream])

  // Keyboard shortcuts
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  async function toggleTorch() {
    const track = streamRef.current?.getVideoTracks()[0]
    if (!track || !torchSupported) return
    const next = !torchOn
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      })
      setTorchOn(next)
      tapHaptic(10)
    } catch {
      setTorchSupported(false)
    }
  }

  function snapPhoto() {
    const video = videoRef.current
    if (!video || !video.videoWidth || !video.videoHeight) return
    tapHaptic(20)
    setFlashBlink(true)
    window.setTimeout(() => setFlashBlink(false), 180)

    const vw = video.videoWidth
    const vh = video.videoHeight
    const { sx, sy, cw, ch, baseW, baseH } = computeCrop9x16(vw, vh, digitalZoomRef.current)

    // Native vertical 9:16 output (up to 1080x1920) — zero 4:3 snapping!
    const scale = Math.min(1, 1080 / baseW, 1920 / baseH)
    const outW = Math.max(540, Math.round((baseW * scale) / 2) * 2)
    const outH = Math.round(outW * (16 / 9))

    const canvas = document.createElement('canvas')
    canvas.width = outW
    canvas.height = outH
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    ctx.save()
    if (facingRef.current === 'user') {
      ctx.translate(outW, 0)
      ctx.scale(-1, 1)
    }
    ctx.drawImage(video, sx, sy, cw, ch, 0, 0, outW, outH)
    ctx.restore()

    canvas.toBlob(blob => {
      if (!blob) return
      const file = new File([blob], `campus-snap-${Date.now()}.jpg`, { type: 'image/jpeg' })
      const url = URL.createObjectURL(file)
      stopStream()
      setCaptured({ file, url, kind: 'image' })
    }, 'image/jpeg', 0.92)
  }

  async function beginVideoRecording() {
    const video = videoRef.current
    if (!video || !video.videoWidth || !video.videoHeight || recordingRef.current) return
    if (typeof MediaRecorder === 'undefined') {
      setCamError('Video recording is not supported on this browser.')
      return
    }

    tapHaptic(25)
    setRecording(true)
    recordingRef.current = true
    setRecMs(0)
    recStartMsRef.current = Date.now()
    recChunksRef.current = []

    // Capture audio stream on demand (gracefully record silent 9:16 video if mic denied)
    let audioTracks: MediaStreamTrack[] = []
    try {
      const aStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: false,
      })
      if (!recordingRef.current) {
        aStream.getTracks().forEach(t => t.stop())
        return
      }
      audioStreamRef.current = aStream
      audioTracks = aStream.getAudioTracks()
    } catch {
      audioTracks = []
    }

    // Offscreen 9:16 HD canvas (720x1280) so output video ALWAYS matches the 9:16
    // stage + slide-zoom + front mirror pixel-for-pixel!
    const canvas = recCanvasRef.current ?? document.createElement('canvas')
    canvas.width = 720
    canvas.height = 1280
    recCanvasRef.current = canvas
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      stopRecordingResources()
      setRecording(false)
      return
    }

    const drawFrame = () => {
      if (!recordingRef.current) return
      const v = videoRef.current
      if (v && v.videoWidth && v.videoHeight) {
        const { sx, sy, cw, ch } = computeCrop9x16(
          v.videoWidth,
          v.videoHeight,
          digitalZoomRef.current,
        )
        ctx.save()
        if (facingRef.current === 'user') {
          ctx.translate(720, 0)
          ctx.scale(-1, 1)
        }
        ctx.drawImage(v, sx, sy, cw, ch, 0, 0, 720, 1280)
        ctx.restore()
      }
      recRafRef.current = requestAnimationFrame(drawFrame)
    }
    drawFrame()

    const canvasStream = canvas.captureStream(30)
    const combined = new MediaStream([
      ...canvasStream.getVideoTracks(),
      ...audioTracks,
    ])

    const candidates = [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
      'video/mp4',
    ]
    const chosen = candidates.find(t => MediaRecorder.isTypeSupported(t)) ?? ''

    try {
      const mr = chosen
        ? new MediaRecorder(combined, { mimeType: chosen, videoBitsPerSecond: 2_800_000 })
        : new MediaRecorder(combined)
      recorderRef.current = mr

      mr.ondataavailable = ev => {
        if (ev.data && ev.data.size > 0) {
          recChunksRef.current.push(ev.data)
        }
      }

      mr.onstop = () => {
        const durationSec = Math.max(1, Math.round((Date.now() - recStartMsRef.current) / 1000))
        const rawMime = mr.mimeType || chosen || 'video/webm'
        // Strip ";codecs=..." so DB mime allowlist ('video/webm' / 'video/mp4') matches cleanly
        const cleanMime = rawMime.toLowerCase().includes('mp4') ? 'video/mp4' : 'video/webm'
        const ext = cleanMime === 'video/mp4' ? 'mp4' : 'webm'
        const blob = new Blob(recChunksRef.current, { type: cleanMime })
        recChunksRef.current = []
        stopRecordingResources()
        setRecording(false)
        setRecMs(0)
        if (blob.size > 0) {
          const file = new File([blob], `campus-reel-${Date.now()}.${ext}`, { type: cleanMime })
          const url = URL.createObjectURL(file)
          stopStream()
          setCaptured({ file, url, kind: 'video', durationSec })
        }
      }

      mr.start(250)
      recTimerRef.current = window.setInterval(() => {
        const elapsed = Date.now() - recStartMsRef.current
        setRecMs(elapsed)
        if (elapsed >= MAX_VIDEO_SECONDS * 1000) {
          finishVideoRecording()
        }
      }, 60)
    } catch {
      stopRecordingResources()
      setRecording(false)
      setCamError('Could not start video recording on this device.')
    }
  }

  function finishVideoRecording() {
    if (!recordingRef.current) return
    recordingRef.current = false
    tapHaptic(12)
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      try { recorderRef.current.stop() } catch { /* ignore */ }
    }
  }

  // Unified Instagram Shutter handlers (tap = photo, hold = video, drag up/down = zoom)
  function onShutterPointerDown(e: React.PointerEvent<HTMLButtonElement>) {
    if (starting || camError || busy) return
    e.preventDefault()
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch { /* ignore */ }
    if (holdTimerRef.current !== null) window.clearTimeout(holdTimerRef.current)

    pointerStateRef.current = {
      active: true,
      pointerId: e.pointerId,
      startY: e.clientY,
      baseZoom: zoomRef.current,
      recordingStarted: false,
    }

    holdTimerRef.current = window.setTimeout(() => {
      if (!pointerStateRef.current.active) return
      pointerStateRef.current.recordingStarted = true
      void beginVideoRecording()
    }, HOLD_THRESHOLD_MS)
  }

  function onShutterPointerMove(e: React.PointerEvent<HTMLButtonElement>) {
    const st = pointerStateRef.current
    if (!st.active || st.pointerId !== e.pointerId) return
    if (!st.recordingStarted) return
    // Slide finger up -> dy > 0 -> zoom increases smoothly (every 180px = +2.5x)
    const dy = st.startY - e.clientY
    const target = st.baseZoom + (dy / 160) * (MAX_ZOOM - 1)
    void applyZoomValue(target)
  }

  function endShutterGesture(e: React.PointerEvent<HTMLButtonElement>, cancelled = false) {
    const st = pointerStateRef.current
    if (!st.active || st.pointerId !== e.pointerId) return
    st.active = false
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current)
      holdTimerRef.current = null
    }
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId)
      }
    } catch { /* ignore */ }

    if (st.recordingStarted) {
      finishVideoRecording()
    } else if (!cancelled) {
      snapPhoto()
    }
  }

  // Pinch-to-zoom & double-tap flip on viewfinder stage
  function onStagePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    activeTouchesRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (activeTouchesRef.current.size === 2) {
      const pts = [...activeTouchesRef.current.values()]
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)
      pinchStateRef.current = { startDist: Math.max(10, dist), startZoom: zoomRef.current }
    }
  }

  function onStagePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!activeTouchesRef.current.has(e.pointerId)) return
    activeTouchesRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (activeTouchesRef.current.size === 2 && pinchStateRef.current) {
      const pts = [...activeTouchesRef.current.values()]
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)
      const factor = dist / pinchStateRef.current.startDist
      void applyZoomValue(pinchStateRef.current.startZoom * factor)
    }
  }

  function onStagePointerUp(e: React.PointerEvent<HTMLDivElement>) {
    const wasSingle = activeTouchesRef.current.size === 1 && !pinchStateRef.current && !recordingRef.current
    activeTouchesRef.current.delete(e.pointerId)
    if (activeTouchesRef.current.size < 2) {
      pinchStateRef.current = null
    }
    if (wasSingle && e.target === e.currentTarget) {
      const now = Date.now()
      if (now - lastTapTimeRef.current < 280) {
        lastTapTimeRef.current = 0
        setFacing(f => (f === 'environment' ? 'user' : 'environment'))
        tapHaptic(12)
      } else {
        lastTapTimeRef.current = now
      }
    }
  }

  function retake() {
    if (captured) URL.revokeObjectURL(captured.url)
    setCaptured(null)
    setCaption('')
  }

  async function submitSend() {
    if (!captured || busy) return
    await onSendMedia(captured.file, caption.trim(), viewOnce)
    URL.revokeObjectURL(captured.url)
    setCaptured(null)
    setCaption('')
    setViewOnce(false)
    onClose()
  }

  function submitAttach() {
    if (!captured || !onAttachMedia || busy) return
    onAttachMedia(captured.file, viewOnce)
    URL.revokeObjectURL(captured.url)
    setCaptured(null)
    setCaption('')
    setViewOnce(false)
    onClose()
  }

  const recProgress = useMemo(() => Math.min(1, recMs / (MAX_VIDEO_SECONDS * 1000)), [recMs])
  const recSecLabel = useMemo(() => {
    const secs = Math.floor(recMs / 1000)
    const mm = String(Math.floor(secs / 60)).padStart(2, '0')
    const ss = String(secs % 60).padStart(2, '0')
    return `${mm}:${ss}`
  }, [recMs])

  if (!open) return null

  const ringCircumference = 2 * Math.PI * 36
  const videoTransform = `scale(${facing === 'user' ? -digitalZoom : digitalZoom}, ${digitalZoom})`

  return (
    <div className="chat-cam-overlay" role="dialog" aria-modal="true" aria-label="Camera">
      <div className="chat-cam-top">
        <button
          type="button"
          className="chat-cam-icon"
          onClick={captured ? retake : onClose}
          aria-label={captured ? 'Retake' : 'Close camera'}
        >
          <X size={22} />
        </button>

        {recording ? (
          <div className="chat-cam-rec-pill" role="status">
            <span className="chat-cam-rec-dot" />
            <span>{recSecLabel}</span>
            <small>/ 00:{MAX_VIDEO_SECONDS}</small>
          </div>
        ) : (
          <div className="chat-cam-title">
            <span>{captured ? (mode === 'post' ? 'Preview' : 'Send to') : '9:16 Camera'}</span>
            <b>{peerName || (mode === 'post' ? 'Post / Reel' : 'Chat')}</b>
          </div>
        )}

        <div className="chat-cam-top-right">
          {!captured && zoom > 1.05 && (
            <span className="chat-cam-zoom-pill">{zoom.toFixed(1)}×</span>
          )}
          {!captured && torchSupported && (
            <button
              type="button"
              className={`chat-cam-icon ${torchOn ? 'active' : ''}`}
              onClick={() => void toggleTorch()}
              aria-label="Toggle flash"
            >
              <Flashlight size={19} />
            </button>
          )}
          {captured && captured.kind === 'video' && (
            <button
              type="button"
              className="chat-cam-icon"
              onClick={() => setReviewMuted(m => !m)}
              aria-label={reviewMuted ? 'Unmute preview' : 'Mute preview'}
            >
              {reviewMuted ? <VolumeX size={19} /> : <Volume2 size={19} />}
            </button>
          )}
          {!captured && !recording && (
            <button
              type="button"
              className="chat-cam-icon"
              onClick={() => {
                setFacing(f => (f === 'environment' ? 'user' : 'environment'))
                tapHaptic(10)
              }}
              aria-label="Flip camera"
            >
              <RefreshCw size={19} />
            </button>
          )}
        </div>
      </div>

      <div className="chat-cam-viewport">
        <div
          className="chat-cam-stage"
          onPointerDown={captured ? undefined : onStagePointerDown}
          onPointerMove={captured ? undefined : onStagePointerMove}
          onPointerUp={captured ? undefined : onStagePointerUp}
          onPointerCancel={captured ? undefined : onStagePointerUp}
        >
          {captured ? (
            captured.kind === 'video' ? (
              <video
                src={captured.url}
                className="chat-cam-preview"
                autoPlay
                loop
                playsInline
                muted={reviewMuted}
              />
            ) : (
              <img src={captured.url} alt="Captured 9:16 snap" className="chat-cam-preview" />
            )
          ) : camError ? (
            <div className="chat-cam-error">
              <Camera size={38} />
              <p>{camError}</p>
              <button type="button" className="primary-button" onClick={() => void startCamera(facing)}>
                Try again
              </button>
            </div>
          ) : (
            <>
              <video
                ref={videoRef}
                className="chat-cam-video"
                style={{ transform: videoTransform }}
                autoPlay
                playsInline
                muted
              />
              {starting && (
                <div className="chat-cam-loading">
                  <span className="mini-spinner" /> Starting 9:16 camera…
                </div>
              )}
              {flashBlink && <div className="chat-cam-flash" />}
              {!starting && !recording && (
                <div className="chat-cam-zoom-bar" onPointerDown={e => e.stopPropagation()}>
                  {ZOOM_CHIPS.map(z => (
                    <button
                      key={z}
                      type="button"
                      className={`chat-cam-zoom-chip ${Math.abs(zoom - z) < 0.2 ? 'active' : ''}`}
                      onClick={() => {
                        void applyZoomValue(z)
                        tapHaptic(8)
                      }}
                    >
                      {z}×
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {captured ? (
        <div className="chat-cam-review">
          {mode !== 'post' && (
            <>
              <div className="chat-cam-privacy-row">
                <button
                  type="button"
                  className={`chat-cam-once-toggle ${!viewOnce ? 'active' : ''}`}
                  onClick={() => {
                    setViewOnce(false)
                    tapHaptic(8)
                  }}
                >
                  <Eye size={14} /> Keep in chat
                </button>
                <button
                  type="button"
                  className={`chat-cam-once-toggle once ${viewOnce ? 'active' : ''}`}
                  onClick={() => {
                    setViewOnce(true)
                    tapHaptic(14)
                  }}
                >
                  <EyeOff size={14} /> 1× View once
                </button>
              </div>
              {viewOnce && (
                <p className="chat-cam-once-note">
                  Recipient can open this {captured.kind === 'video' ? 'video' : 'photo'} once — screenshots, screen recording, and forwarding are blocked.
                </p>
              )}
            </>
          )}
          <div className="chat-cam-sendbar">
            <input
              type="text"
              value={caption}
              maxLength={400}
              placeholder={mode === 'post' ? 'Write a caption… (optional)' : viewOnce ? 'Add a one-time caption (optional)…' : 'Add a caption…'}
              onChange={e => setCaption(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void submitSend()
                }
              }}
            />
            {onAttachMedia && (
              <button
                type="button"
                className="chat-cam-attach"
                onClick={submitAttach}
                disabled={busy}
                title="Add to message draft"
              >
                <Check size={17} />
              </button>
            )}
            <button
              type="button"
              className="chat-cam-send"
              onClick={() => void submitSend()}
              disabled={busy}
              aria-label={mode === 'post' ? `Use ${captured.kind}` : `Send ${captured.kind}`}
            >
              {busy ? <span className="mini-spinner" /> : <><Send size={16} /> {mode === 'post' ? 'Use' : 'Send'}</>}
            </button>
          </div>
        </div>
      ) : (
        <div className="chat-cam-footer">
          <div className="chat-cam-controls">
            <div className="chat-cam-spacer" />
            <button
              type="button"
              className={`chat-cam-shutter ${recording ? 'recording' : ''}`}
              onPointerDown={onShutterPointerDown}
              onPointerMove={onShutterPointerMove}
              onPointerUp={e => endShutterGesture(e, false)}
              onPointerCancel={e => endShutterGesture(e, true)}
              disabled={starting || Boolean(camError)}
              aria-label="Tap for photo, hold to record video"
            >
              {recording && (
                <svg className="chat-cam-shutter-ring" viewBox="0 0 80 80" aria-hidden="true">
                  <circle cx="40" cy="40" r="36" className="track" />
                  <circle
                    cx="40"
                    cy="40"
                    r="36"
                    className="fill"
                    strokeDasharray={ringCircumference}
                    strokeDashoffset={ringCircumference * (1 - recProgress)}
                  />
                </svg>
              )}
              <span className="chat-cam-shutter-core" />
            </button>
            <button
              type="button"
              className="chat-cam-flip-btn"
              onClick={() => {
                if (!recording) {
                  setFacing(f => (f === 'environment' ? 'user' : 'environment'))
                  tapHaptic(10)
                }
              }}
              disabled={recording}
              aria-label="Switch camera"
            >
              <RefreshCw size={20} />
            </button>
          </div>
          <p className="chat-cam-hint">
            {recording
              ? 'Slide finger up or down to zoom · Release to preview'
              : 'Tap for 9:16 photo · Hold for video (slide up to zoom)'}
          </p>
        </div>
      )}
    </div>
  )
}

export default ChatCameraModal

