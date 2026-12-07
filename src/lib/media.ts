/**
 * Browser-native video pipeline for reels: probe duration, trim a window and
 * re-encode it (compression) via canvas + MediaRecorder — no external
 * dependencies or ffmpeg bundle. Audio is preserved through the WebAudio
 * graph; when the browser refuses, the clip is silently video-only.
 */

const REEL_MAX_SECONDS = 30

export type VideoProbe = {
  duration: number
  width: number
  height: number
}

/** Load a video file's metadata (duration + dimensions). Throws when undecodable. */
export async function probeVideo(file: File): Promise<VideoProbe> {
  const video = document.createElement('video')
  const url = URL.createObjectURL(file)
  try {
    video.preload = 'metadata'
    video.muted = true
    video.src = url
    await once(video, 'loadedmetadata', 15_000)
    if (!Number.isFinite(video.duration) || video.duration <= 0) {
      throw new Error('CAMPUS could not read that video. MP4 and WebM work best.')
    }
    return { duration: video.duration, width: video.videoWidth, height: video.videoHeight }
  } finally {
    URL.revokeObjectURL(url)
    video.removeAttribute('src')
  }
}

function once(element: HTMLVideoElement | MediaRecorder, event: string, timeoutMs?: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = timeoutMs ? window.setTimeout(() => {
      cleanup()
      reject(new Error('Video processing timed out. Try a shorter clip.'))
    }, timeoutMs) : undefined
    const onEvent = () => { cleanup(); resolve() }
    const onError = () => { cleanup(); reject(new Error('CAMPUS could not process that video.')) }
    const cleanup = () => {
      element.removeEventListener(event, onEvent)
      element.removeEventListener('error', onError)
      if (timer) window.clearTimeout(timer)
    }
    element.addEventListener(event as never, onEvent as never, { once: true })
    element.addEventListener('error' as never, onError as never, { once: true })
  })
}

function pickRecorderMime(): string {
  const candidates = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ]
  for (const mime of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime)) return mime
  }
  return ''
}

export type VideoProgress = { phase: 'encoding'; percent: number } | { phase: 'uploading' }

export type CompressOptions = {
  file: File
  /** Start of the selected window, seconds. */
  start: number
  /** Length of the window, seconds — capped at 30. */
  keepSeconds: number
  /** Target for the short edge (portrait width or landscape height), pixels. Default 720. */
  maxEdge?: number
  /** Maximum cap for the long edge, pixels. Default 1280. */
  maxLongEdge?: number
  onProgress?: (progress: VideoProgress) => void
}

/**
 * Compute crisp output dimensions keeping aspect ratio exact without
 * crushing portrait (9:16) videos to 404px wide.
 */
export function computeTargetVideoDims(
  srcWidth: number,
  srcHeight: number,
  maxShortEdge = 720,
  maxLongEdge = 1280,
): { width: number; height: number } {
  const safeW = Math.max(2, srcWidth || maxShortEdge)
  const safeH = Math.max(2, srcHeight || maxLongEdge)
  const shortSide = Math.min(safeW, safeH)
  const longSide = Math.max(safeW, safeH)
  const scale = Math.min(1, maxShortEdge / shortSide, maxLongEdge / longSide)
  return {
    width: Math.max(2, Math.floor((safeW * scale) / 2) * 2),
    height: Math.max(2, Math.floor((safeH * scale) / 2) * 2),
  }
}

/**
 * Trim + compress: re-encodes the selected window at crisp 720p HD resolution
 * with balanced mobile streaming bitrate. Returns a File ready for upload.
 */
export async function compressVideo(options: CompressOptions): Promise<File> {
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('Your browser cannot compress video. Try Chrome, Edge or Firefox.')
  }
  const mimeType = pickRecorderMime()
  if (!mimeType) throw new Error('Your browser cannot encode video. Try Chrome or Edge.')

  const { file, start, keepSeconds: rawKeep, maxEdge = 720, maxLongEdge = 1280, onProgress } = options
  const keepSeconds = Math.min(rawKeep, REEL_MAX_SECONDS)

  const video = document.createElement('video')
  const url = URL.createObjectURL(file)
  video.src = url
  video.playsInline = true
  video.muted = false
  video.volume = 1

  let audioContext: AudioContext | null = null
  let recorder: MediaRecorder | null = null

  try {
    await once(video, 'loadedmetadata', 20_000)
    const targetDims = computeTargetVideoDims(video.videoWidth || maxEdge, video.videoHeight || maxLongEdge, maxEdge, maxLongEdge)
    const canvas = document.createElement('canvas')
    canvas.width = targetDims.width
    canvas.height = targetDims.height
    const context = canvas.getContext('2d', { alpha: false })
    if (!context) throw new Error('CAMPUS could not encode that video.')
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'high'

    const canvasStream = canvas.captureStream(30)
    const tracks: MediaStreamTrack[] = [...canvasStream.getVideoTracks()]

    // Keep the original audio without playing it out loud.
    try {
      audioContext = new AudioContext()
      const source = audioContext.createMediaElementSource(video)
      const destination = audioContext.createMediaStreamDestination()
      source.connect(destination)
      tracks.push(...destination.stream.getAudioTracks())
    } catch {
      audioContext = null // video-only fallback; compression still works
    }

    const shortOut = Math.min(canvas.width, canvas.height)
    const targetBps = Math.max(950_000, Math.round(1_750_000 * (shortOut / 720)))
    const stream = new MediaStream(tracks)
    recorder = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: targetBps,
      audioBitsPerSecond: 96_000,
    })
    const chunks: Blob[] = []
    recorder.ondataavailable = event => {
      if (event.data && event.data.size > 0) chunks.push(event.data)
    }
    const stopped = once(recorder, 'stop')

    video.currentTime = start
    await once(video, 'seeked', 15_000)

    recorder.start(250)
    await video.play()

    const target = start + keepSeconds
    await new Promise<void>((resolve, reject) => {
      const finish = () => resolve()
      const draw = () => {
        if (video.currentTime >= target || video.ended) {
          finish()
          return
        }
        context.drawImage(video, 0, 0, canvas.width, canvas.height)
        onProgress?.({ phase: 'encoding', percent: Math.min(99, Math.round(((video.currentTime - start) / keepSeconds) * 100)) })
        requestAnimationFrame(draw)
      }
      requestAnimationFrame(draw)
      video.onended = finish
      video.onerror = () => reject(new Error('CAMPUS could not process that video.'))
    })

    video.pause()
    onProgress?.({ phase: 'encoding', percent: 100 })
    recorder.requestData()
    recorder.stop()
    await stopped

    const type = mimeType.split(';')[0]
    const blob = new Blob(chunks, { type })
    if (!blob.size) throw new Error('CAMPUS could not encode that video. Try a different file.')
    const extension = type === 'video/mp4' ? 'mp4' : 'webm'
    return new File([blob], `reel-${Date.now()}.${extension}`, { type })
  } finally {
    video.pause()
    if (audioContext) void audioContext.close().catch(() => undefined)
    URL.revokeObjectURL(url)
    video.removeAttribute('src')
    recorder = null
  }
}

/* -------------------------------------------------------------------------- */
/* Image compression: resize + WebP re-encode via canvas, no dependencies.    */
/* -------------------------------------------------------------------------- */

export type ImageCompressOptions = {
  /** Long-edge cap in pixels. Default 1600 (feed/listing/cover size). */
  maxEdge?: number
  /** Image quality 0..1. Default 0.82. */
  quality?: number
}

const IMAGE_KEEP_BYTES = 300 * 1024 // already-small files at target size pass through

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality: number): Promise<Blob | null> {
  return new Promise<Blob | null>(resolve => canvas.toBlob(resolve, mime, quality))
}

/**
 * Encode a canvas as WebP when supported, falling back to JPEG on browsers /
 * WebViews where WebP canvas encoding is unavailable.
 */
async function encodeCanvasBestEffort(
  canvas: HTMLCanvasElement,
  quality: number,
  options?: { allowJpegFallback?: boolean },
): Promise<{ blob: Blob; mime: 'image/webp' | 'image/jpeg'; ext: 'webp' | 'jpg' } | null> {
  const webp = await canvasToBlob(canvas, 'image/webp', quality)
  if (webp && webp.type === 'image/webp' && webp.size > 0) {
    return { blob: webp, mime: 'image/webp', ext: 'webp' }
  }
  if (options?.allowJpegFallback === false) return null
  const jpeg = await canvasToBlob(canvas, 'image/jpeg', quality)
  if (jpeg && jpeg.type === 'image/jpeg' && jpeg.size > 0) {
    return { blob: jpeg, mime: 'image/jpeg', ext: 'jpg' }
  }
  return null
}

async function decodeImage(file: File): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  try {
    // imageOrientation honors EXIF so rotated phone photos land upright
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
    return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() }
  } catch {
    const url = URL.createObjectURL(file)
    const img = new Image()
    try {
      img.src = url
      await img.decode()
      return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) }
    } catch (err) {
      URL.revokeObjectURL(url)
      throw err
    }
  }
}

/**
 * Shrink an image for upload: cap the long edge and re-encode as WebP
 * (falling back to JPEG when WebP encoding is unsupported). GIF/SVG pass
 * through untouched. Already-small files and any decode/encode failure return
 * the original — compression is best-effort and must never block an upload.
 */
export async function compressImage(file: File, options: ImageCompressOptions = {}): Promise<File> {
  const { maxEdge = 1600, quality = 0.82 } = options
  if (!file.type.startsWith('image/') || file.type === 'image/gif' || file.type === 'image/svg+xml') return file
  let decoded: Awaited<ReturnType<typeof decodeImage>> | null = null
  try {
    decoded = await decodeImage(file)
    const { source, width, height } = decoded
    if (!width || !height) return file
    const needsResize = Math.max(width, height) > maxEdge
    if (!needsResize && file.size <= IMAGE_KEEP_BYTES) return file
    const scale = Math.min(1, maxEdge / Math.max(width, height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    const context = canvas.getContext('2d', { alpha: true })
    if (!context) return file
    context.drawImage(source, 0, 0, canvas.width, canvas.height)
    const encoded = await encodeCanvasBestEffort(canvas, quality, {
      allowJpegFallback: file.type !== 'image/png' || needsResize || file.size > IMAGE_KEEP_BYTES * 2,
    })
    if (!encoded) return file
    // Keep resized output if dimensions were reduced or if byte size actually shrank
    if (!needsResize && encoded.blob.size >= file.size) return file
    const base = file.name.replace(/\.[^.]+$/, '') || 'image'
    return new File([encoded.blob], `${base}.${encoded.ext}`, {
      type: encoded.mime,
      lastModified: Date.now(),
    })
  } catch {
    return file
  } finally {
    decoded?.close()
  }
}

/**
 * Capture a poster frame from a local video file (client-side, canvas-based).
 * Returns null quietly — callers fall back to no explicit thumbnail.
 */
export async function captureVideoThumbnail(
  file: File,
  options: { maxWidth?: number; quality?: number } = {},
): Promise<File | null> {
  const { maxWidth = 720, quality = 0.82 } = options
  try {
    const video = document.createElement('video')
    const url = URL.createObjectURL(file)
    try {
      video.preload = 'auto'
      video.muted = true
      video.playsInline = true
      video.src = url
      video.load()
      await once(video, 'loadeddata', 15_000)

      const seekTo = async (sec: number) => {
        if (sec <= 0 && video.currentTime <= 0.05) return
        await Promise.race([
          once(video, 'seeked', 4_000),
          new Promise<void>(resolve => {
            video.currentTime = sec
            window.setTimeout(resolve, 1_800)
          }),
        ]).catch(() => undefined)
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      }

      const targetTime = Number.isFinite(video.duration) && video.duration > 0.35
        ? Math.min(Math.max(video.duration * 0.12, 0.25), 3)
        : 0
      if (targetTime > 0) await seekTo(targetTime)

      const w = video.videoWidth || maxWidth
      const h = video.videoHeight || Math.round(maxWidth * (16 / 9))
      const scale = Math.min(1, maxWidth / Math.max(w, 1))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(w * scale))
      canvas.height = Math.max(1, Math.round(h * scale))
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)

      // Guard against mid-clip black fade/unready WebView decoder frames by retrying t=0
      if (targetTime > 0) {
        try {
          const pts: Array<[number, number]> = [
            [Math.floor(canvas.width * 0.5), Math.floor(canvas.height * 0.5)],
            [Math.floor(canvas.width * 0.25), Math.floor(canvas.height * 0.25)],
            [Math.floor(canvas.width * 0.75), Math.floor(canvas.height * 0.75)],
          ]
          const allDark = pts.every(([px, py]) => {
            const d = ctx.getImageData(px, py, 1, 1).data
            return d[0] + d[1] + d[2] < 12 || d[3] === 0
          })
          if (allDark) {
            await seekTo(0)
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
          }
        } catch { /* ignore readback errors */ }
      }

      const encoded = await encodeCanvasBestEffort(canvas, quality)
      if (!encoded) return null
      return new File([encoded.blob], `thumb.${encoded.ext}`, { type: encoded.mime, lastModified: Date.now() })
    } finally {
      URL.revokeObjectURL(url)
      video.removeAttribute('src')
    }
  } catch {
    return null
  }
}

export function formatClipTime(seconds: number): string {
  const clamped = Math.max(0, seconds)
  const m = Math.floor(clamped / 60)
  const s = clamped - m * 60
  return m > 0 ? `${m}m ${s.toFixed(1)}s` : `${s.toFixed(1)}s`
}

export const REEL_WINDOW_SECONDS = REEL_MAX_SECONDS
