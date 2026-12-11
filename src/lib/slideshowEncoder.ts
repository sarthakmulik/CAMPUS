/**
 * Client-side Slideshow Video Generator (`slideshowEncoder.ts`).
 *
 * Renders 2–6 photos into an animated Ken-Burns / crossfade WebM video clip
 * on an offscreen HTML5 Canvas (`MediaRecorder` + `captureStream`), ready to
 * upload to Backblaze B2 with compressed ImageKit poster/frames.
 */

export type SlideshowTransition = 'fade' | 'zoom' | 'slide'

export interface SlideshowBuildOptions {
  files: File[]
  secondsPerSlide?: number
  transition?: SlideshowTransition
  width?: number
  height?: number
  onProgress?: (pct: number) => void
}

export interface SlideshowBuildResult {
  videoFile: File
  durationSeconds: number
}

function loadImgFromFile(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      resolve(img)
    }
    img.onerror = err => {
      URL.revokeObjectURL(url)
      reject(err)
    }
    img.src = url
  })
}

function drawCoverImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  cw: number,
  ch: number,
  scale = 1,
  offsetX = 0,
) {
  const iw = img.naturalWidth || img.width || cw
  const ih = img.naturalHeight || img.height || ch
  const baseScale = Math.max(cw / iw, ch / ih) * scale
  const dw = iw * baseScale
  const dh = ih * baseScale
  const dx = (cw - dw) / 2 + offsetX
  const dy = (ch - dh) / 2
  ctx.drawImage(img, dx, dy, dw, dh)
}

export function canEncodeSlideshowVideo(): boolean {
  if (typeof document === 'undefined' || typeof MediaRecorder === 'undefined') return false
  const canvas = document.createElement('canvas')
  return typeof (canvas as HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream }).captureStream === 'function'
}

export async function renderSlideshowToVideo(opts: SlideshowBuildOptions): Promise<SlideshowBuildResult | null> {
  const {
    files,
    secondsPerSlide = 2.2,
    transition = 'fade',
    width = 720,
    height = 720,
    onProgress,
  } = opts

  if (!canEncodeSlideshowVideo() || files.length < 2) return null

  const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find(t =>
    MediaRecorder.isTypeSupported(t),
  )
  if (!mime) return null

  const images = await Promise.all(files.slice(0, 6).map(loadImgFromFile))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  const fps = 24
  const stream = (canvas as HTMLCanvasElement & { captureStream: (f?: number) => MediaStream }).captureStream(fps)
  const recorder = new MediaRecorder(stream, {
    mimeType: mime,
    videoBitsPerSecond: 1_100_000, // lean ~1.1 Mbps compressed WebM
  })

  const chunks: BlobPart[] = []
  recorder.ondataavailable = ev => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data)
  }

  const totalSec = images.length * secondsPerSlide
  const totalFrames = Math.max(fps, Math.round(totalSec * fps))
  const frameIntervalMs = Math.round(1000 / fps)
  const framesPerSlide = Math.max(12, Math.round(secondsPerSlide * fps))
  const transitionFrames = Math.min(10, Math.floor(framesPerSlide / 3))

  const donePromise = new Promise<File | null>(resolve => {
    recorder.onstop = () => {
      if (!chunks.length) return resolve(null)
      const blob = new Blob(chunks, { type: 'video/webm' })
      resolve(new File([blob], `slideshow-${Date.now()}.webm`, { type: 'video/webm' }))
    }
    recorder.onerror = () => resolve(null)
  })

  recorder.start(250)

  for (let f = 0; f < totalFrames; f++) {
    const slideIdx = Math.min(images.length - 1, Math.floor(f / framesPerSlide))
    const nextIdx = (slideIdx + 1) % images.length
    const localFrame = f % framesPerSlide
    const slidePct = localFrame / framesPerSlide

    ctx.fillStyle = '#0f172a'
    ctx.fillRect(0, 0, width, height)

    const zoomScale = transition === 'zoom' ? 1 + slidePct * 0.08 : 1.02 + slidePct * 0.03
    ctx.save()
    drawCoverImage(ctx, images[slideIdx], width, height, zoomScale, 0)
    ctx.restore()

    // Smooth crossfade or horizontal wipe into next image near end of slide
    const fadeStart = framesPerSlide - transitionFrames
    if (localFrame >= fadeStart && slideIdx < images.length - 1) {
      const alpha = Math.min(1, (localFrame - fadeStart) / transitionFrames)
      ctx.save()
      if (transition === 'slide') {
        const shift = (1 - alpha) * width
        drawCoverImage(ctx, images[nextIdx], width, height, 1.02, shift)
      } else {
        ctx.globalAlpha = alpha
        drawCoverImage(ctx, images[nextIdx], width, height, 1.02, 0)
      }
      ctx.restore()
    }

    onProgress?.(Math.round(((f + 1) / totalFrames) * 100))
    await new Promise(r => setTimeout(r, frameIntervalMs))
  }

  if (recorder.state !== 'inactive') {
    recorder.stop()
  }
  const videoFile = await donePromise
  stream.getTracks().forEach(t => t.stop())

  if (!videoFile || videoFile.size <= 0) return null
  return {
    videoFile,
    durationSeconds: Number(totalSec.toFixed(1)),
  }
}
