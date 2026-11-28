import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Camera, Check, Eye, EyeOff, Grid3x3, Image as ImageIcon, RefreshCw, RotateCcw, Send, Sparkles, X,
} from 'lucide-react'
import { useOverlayBackGuard } from '../../lib/navHistory'
import { tapHaptic } from '../../platform/haptics'

type Props = {
  open: boolean
  peerName: string
  busy: boolean
  onClose: () => void
  /** Directly upload and send the captured photo (+ optional caption & view-once flag). */
  onSendPhoto: (file: File, caption: string, viewOnce: boolean) => Promise<void>
  /** Attach the captured photo into pending composer attachments without sending yet. */
  onAttachPhoto: (file: File, viewOnce: boolean) => Promise<void>
}

/**
 * Instagram-style in-app camera capture modal for Chats (Android + Desktop).
 * Uses `navigator.mediaDevices.getUserMedia` with front/rear camera flip,
 * rule-of-thirds grid, soft screen fill flash, capture preview + caption,
 * and automatic native `<input capture="environment">` fallback when camera
 * permissions are unavailable.
 */
export default function ChatCameraModal({
  open,
  peerName,
  busy,
  onClose,
  onSendPhoto,
  onAttachPhoto,
}: Props) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const fallbackInputRef = useRef<HTMLInputElement | null>(null)
  const galleryInputRef = useRef<HTMLInputElement | null>(null)

  const [facing, setFacing] = useState<'environment' | 'user'>('environment')
  const [grid, setGrid] = useState(false)
  const [flashFill, setFlashFill] = useState(false)
  const [shutterFlash, setShutterFlash] = useState(false)
  const [camError, setCamError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const [captured, setCaptured] = useState<{ file: File; url: string } | null>(null)
  const [caption, setCaption] = useState('')
  const [viewOnce, setViewOnce] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  const stopStream = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(t => t.stop())
      streamRef.current = null
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null
    }
    setReady(false)
  }, [])

  const clearCaptured = useCallback(() => {
    setCaptured(prev => {
      if (prev) URL.revokeObjectURL(prev.url)
      return null
    })
    setCaption('')
    setViewOnce(false)
  }, [])

  const handleClose = useCallback(() => {
    if (submitting || busy) return
    stopStream()
    clearCaptured()
    onClose()
  }, [submitting, busy, stopStream, clearCaptured, onClose])

  useOverlayBackGuard(open, handleClose)

  useEffect(() => {
    if (!open) {
      stopStream()
      clearCaptured()
      return
    }
    if (captured) {
      stopStream()
      return
    }
    let cancelled = false
    setCamError(null)
    setReady(false)

    const boot = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setCamError('Live camera preview is not supported here — use Take photo or Gallery below.')
        return
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: facing },
            width: { ideal: 1440 },
            height: { ideal: 1920 },
          },
          audio: false,
        })
        if (cancelled) {
          stream.getTracks().forEach(t => t.stop())
          return
        }
        streamRef.current = stream
        const video = videoRef.current
        if (video) {
          video.srcObject = stream
          await video.play().catch(() => undefined)
          if (!cancelled) setReady(true)
        }
      } catch (err) {
        if (cancelled) return
        const name = (err as DOMException)?.name ?? ''
        setCamError(
          name === 'NotAllowedError' || name === 'PermissionDeniedError'
            ? 'Camera permission denied. Allow camera access in settings or tap System Camera below.'
            : name === 'NotFoundError'
              ? 'No camera detected on this device — pick a photo from Gallery instead.'
              : 'Could not open live viewfinder — tap System Camera or Gallery below.',
        )
      }
    }

    void boot()
    return () => {
      cancelled = true
      stopStream()
    }
  }, [open, facing, captured, stopStream, clearCaptured])

  const captureFrame = () => {
    const video = videoRef.current
    if (!video || !ready || video.videoWidth <= 0) return
    tapHaptic(12)
    setShutterFlash(true)
    window.setTimeout(() => setShutterFlash(false), 160)

    const canvas = document.createElement('canvas')
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    if (facing === 'user') {
      // Un-mirror front selfie so captured output matches natural perspective
      ctx.translate(canvas.width, 0)
      ctx.scale(-1, 1)
    }
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
    canvas.toBlob(
      blob => {
        if (!blob) return
        const file = new File([blob], `camera-${Date.now()}.jpg`, { type: 'image/jpeg' })
        const url = URL.createObjectURL(blob)
        stopStream()
        setCaptured({ file, url })
      },
      'image/jpeg',
      0.92,
    )
  }

  const acceptPickedFile = (files: FileList | null) => {
    const file = files?.[0]
    if (!file) return
    const url = URL.createObjectURL(file)
    stopStream()
    setCaptured({ file, url })
  }

  const handleSend = async () => {
    if (!captured || submitting || busy) return
    setSubmitting(true)
    tapHaptic(10)
    try {
      await onSendPhoto(captured.file, caption, viewOnce)
      clearCaptured()
      onClose()
    } catch {
      // Errors surface via caller's threadError banner; keep captured preview so user can retry
    } finally {
      setSubmitting(false)
    }
  }

  const handleAttach = async () => {
    if (!captured || submitting || busy) return
    setSubmitting(true)
    tapHaptic(8)
    try {
      await onAttachPhoto(captured.file, viewOnce)
      clearCaptured()
      onClose()
    } catch {
      /* keep preview on failure */
    } finally {
      setSubmitting(false)
    }
  }

  if (!open) return null

  return (
    <div
      className={`chat-cam-overlay${flashFill ? ' fill-flash' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="Chat camera"
    >
      <div className="chat-cam-top">
        <button
          type="button"
          className="chat-cam-icon"
          aria-label="Close camera"
          disabled={submitting}
          onClick={handleClose}
        >
          <X size={21} />
        </button>

        {!captured ? (
          <div className="chat-cam-top-actions">
            <button
              type="button"
              className={`chat-cam-icon${flashFill ? ' on' : ''}`}
              aria-label="Toggle screen light"
              onClick={() => setFlashFill(v => !v)}
            >
              <Sparkles size={18} />
            </button>
            <button
              type="button"
              className={`chat-cam-icon${grid ? ' on' : ''}`}
              aria-label="Toggle grid"
              onClick={() => setGrid(v => !v)}
            >
              <Grid3x3 size={18} />
            </button>
          </div>
        ) : (
          <span className="chat-cam-peer">Send to {peerName}</span>
        )}
      </div>

      <div className="chat-cam-stage">
        {!captured ? (
          <>
            <video
              ref={videoRef}
              className={`chat-cam-video${facing === 'user' ? ' mirrored' : ''}`}
              playsInline
              muted
              autoPlay
            />
            {grid && (
              <div className="chat-cam-grid" aria-hidden="true">
                <span /><span /><span /><span />
              </div>
            )}
            {shutterFlash && <div className="chat-cam-flash" aria-hidden="true" />}
            {camError && (
              <div className="chat-cam-fallback">
                <Camera size={32} />
                <p>{camError}</p>
                <div className="chat-cam-fallback-btns">
                  <button
                    type="button"
                    className="primary-button"
                    onClick={() => fallbackInputRef.current?.click()}
                  >
                    <Camera size={16} /> System Camera
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => galleryInputRef.current?.click()}
                  >
                    <ImageIcon size={16} /> Pick from Gallery
                  </button>
                </div>
              </div>
            )}
          </>
        ) : (
          <img className="chat-cam-preview" src={captured.url} alt="Captured preview" />
        )}
      </div>

      {!captured ? (
        <div className="chat-cam-controls">
          <button
            type="button"
            className="chat-cam-side"
            aria-label="Pick from gallery"
            onClick={() => galleryInputRef.current?.click()}
          >
            <ImageIcon size={21} />
          </button>

          <button
            type="button"
            className="chat-cam-shutter"
            aria-label="Take photo"
            disabled={!ready}
            onClick={captureFrame}
          >
            <span />
          </button>

          <button
            type="button"
            className="chat-cam-side"
            aria-label="Switch camera"
            onClick={() => setFacing(f => (f === 'environment' ? 'user' : 'environment'))}
          >
            <RefreshCw size={20} />
          </button>
        </div>
      ) : (
        <>
          <div className="chat-cam-once-bar">
            <button
              type="button"
              className={`chat-cam-once-pill${viewOnce ? ' active' : ''}`}
              aria-pressed={viewOnce}
              disabled={submitting}
              onClick={() => { tapHaptic(6); setViewOnce(v => !v) }}
            >
              {viewOnce ? <EyeOff size={15} /> : <Eye size={15} />}
              <span>{viewOnce ? '1× View once (disappears after opening)' : 'Keep in chat'}</span>
            </button>
          </div>
          <div className="chat-cam-review">
            <button
              type="button"
              className="chat-cam-side"
              aria-label="Retake photo"
              disabled={submitting}
              onClick={clearCaptured}
            >
              <RotateCcw size={19} />
            </button>
            <input
              className="chat-cam-caption"
              placeholder={viewOnce ? 'Add a caption (view-once)…' : 'Add a caption…'}
              maxLength={400}
              value={caption}
              disabled={submitting}
              onChange={e => setCaption(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void handleSend() } }}
            />
            <button
              type="button"
              className="chat-cam-attach"
              aria-label="Attach to draft"
              title="Attach to draft"
              disabled={submitting || busy}
              onClick={() => void handleAttach()}
            >
              <Check size={18} />
            </button>
            <button
              type="button"
              className="chat-cam-send"
              aria-label="Send photo"
              disabled={submitting || busy}
              onClick={() => void handleSend()}
            >
              {submitting ? <span className="mini-spinner" /> : <Send size={18} />}
            </button>
          </div>
        </>
      )}

      <input
        ref={fallbackInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        onChange={e => { acceptPickedFile(e.target.files); e.target.value = '' }}
      />
      <input
        ref={galleryInputRef}
        type="file"
        accept="image/*"
        hidden
        onChange={e => { acceptPickedFile(e.target.files); e.target.value = '' }}
      />
    </div>
  )
}
