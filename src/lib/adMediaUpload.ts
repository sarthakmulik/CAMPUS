/**
 * Unified Hybrid Ad Media Pipeline (`adMediaUpload.ts`).
 *
 * Strictly routes every ad media asset to its optimal storage + compression layer:
 *   * Ad Images, Brand Logos, Thumbnails, Carousel Photos, Slideshow Frames,
 *     Collection Products, Story Photos -> Client-side WebP/JPEG compression +
 *     ImageKit CDN (`uploadImageMedia` / `uploadAvatarMedia`) with fast CDN transforms.
 *   * Video Ads, Reels Ads, Video Stories, Video Carousels, Rendered Slideshow
 *     Videos -> Client-side compression + poster frame extraction (`ImageKit`) +
 *     private Backblaze B2 (`uploadVideoMedia`), signed per-request via `get-media-url`.
 *
 * Falls back cleanly to legacy Supabase Storage (`ad-media`) ONLY when
 * `VITE_HYBRID_MEDIA_ENABLED` is explicitly off, while ALWAYS applying compression.
 */

import { supabase } from './supabase'
import { compressImage, captureVideoThumbnail, compressVideo, probeVideo } from './media'
import { uploadAdCreative, adMediaUrl } from './ads'
import {
  isHybridMediaEnabled,
  uploadAvatarMedia,
  uploadImageMedia,
  uploadVideoMedia,
  type UploadStage,
} from '../services/mediaUploadService'

export type AdMediaProvider = 'imagekit' | 'b2' | 'hybrid' | 'supabase'

export interface AdUploadOutcome {
  kind: 'image' | 'video'
  mime: string
  pathOrUrl: string
  thumbPathOrUrl: string | null
  sizeBytes: number
  durationSeconds: number | null
  provider: AdMediaProvider
}

async function resolveCurrentUserId(): Promise<string> {
  if (!supabase) throw new Error('Supabase is not configured.')
  const { data } = await supabase.auth.getUser()
  const uid = data?.user?.id
  if (!uid) throw new Error('Sign in required to upload advertising media.')
  return uid
}

/**
 * Append ImageKit on-the-fly CDN compression + WebP/AVIF negotiation (`f-auto`)
 * to public ImageKit URLs for ultra-fast mobile/desktop loading.
 * Never mutates signed B2 URLs, blob/data URLs, or restricted signed ImageKit URLs.
 */
export function optimizeAdImageUrl(rawUrl: string | null | undefined, width = 1080, quality = 80): string | null {
  if (!rawUrl) return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null

  if (!/^https?:\/\//i.test(trimmed)) {
    return adMediaUrl(trimmed)
  }

  try {
    const parsed = new URL(trimmed)
    const isPublicIk =
      parsed.hostname.endsWith('imagekit.io') &&
      !parsed.pathname.includes('/campus/restricted/')
    if (!isPublicIk) return trimmed
    if (parsed.searchParams.has('tr') || parsed.pathname.includes('/tr:')) return trimmed
    const w = Math.max(120, Math.min(1600, Math.round(width)))
    const q = Math.max(40, Math.min(95, Math.round(quality)))
    parsed.searchParams.set('tr', `w-${w},q-${q},f-auto`)
    return parsed.toString()
  } catch {
    return trimmed
  }
}

export function isExternalMediaUrl(value: string | null | undefined): boolean {
  return Boolean(value && /^https?:\/\//i.test(value.trim()))
}

export function isB2MediaUrl(value: string | null | undefined): boolean {
  if (!value) return false
  return /^https?:\/\/[^/]*backblazeb2\.com\//i.test(value) || /\/posts\/(?:public|college)\//i.test(value)
}

/**
 * Compress & upload an advertising image (feed hero, carousel card, slideshow frame,
 * collection product card, or vertical story image) to ImageKit.
 */
export async function uploadAdImageAsset(opts: {
  campaignId: string
  file: File
  maxEdge?: number
  quality?: number
  onProgress?: (pct: number) => void
  onStage?: (stage: UploadStage) => void
  signal?: AbortSignal
}): Promise<AdUploadOutcome> {
  const { campaignId, file, maxEdge = 1080, quality = 0.8, onProgress, onStage, signal } = opts

  onStage?.('compressing')
  const compressed = await compressImage(file, { maxEdge, quality }).catch(() => file)

  if (isHybridMediaEnabled()) {
    const uid = await resolveCurrentUserId()
    const res = await uploadImageMedia(uid, compressed, {
      purpose: 'post',
      audience: 'public',
      maxEdge,
      quality,
      onProgress,
      onStage,
      signal,
    })
    return {
      kind: 'image',
      mime: compressed.type || file.type || 'image/webp',
      pathOrUrl: res.url,
      thumbPathOrUrl: null,
      sizeBytes: compressed.size,
      durationSeconds: null,
      provider: 'imagekit',
    }
  }

  onStage?.('uploading')
  const ext = compressed.type.includes('webp') ? 'webp' : compressed.type.includes('png') ? 'png' : 'jpg'
  const path = `campaigns/${campaignId}/img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`
  const handle = uploadAdCreative({ path, file: compressed, onProgress })
  if (signal) signal.addEventListener('abort', () => handle.cancel(), { once: true })
  await handle.promise
  onStage?.('done')
  return {
    kind: 'image',
    mime: compressed.type || 'image/webp',
    pathOrUrl: path,
    thumbPathOrUrl: null,
    sizeBytes: compressed.size,
    durationSeconds: null,
    provider: 'supabase',
  }
}

/**
 * Compress & upload a Brand ID logo avatar to ImageKit (`purpose: 'avatar'`, <= 512px WebP).
 */
export async function uploadBrandLogoOptimized(opts: {
  brandId: string
  file: File
  onProgress?: (pct: number) => void
  signal?: AbortSignal
}): Promise<{ path: string; publicUrl: string; provider: AdMediaProvider }> {
  const { brandId, file, onProgress, signal } = opts
  const compressed = await compressImage(file, { maxEdge: 512, quality: 0.85 }).catch(() => file)

  if (isHybridMediaEnabled()) {
    const uid = await resolveCurrentUserId()
    const res = await uploadAvatarMedia(uid, compressed, {
      maxEdge: 512,
      quality: 0.85,
      onProgress,
      signal,
    })
    return {
      path: res.url,
      publicUrl: optimizeAdImageUrl(res.url, 512, 85) ?? res.url,
      provider: 'imagekit',
    }
  }

  const cleanExt = compressed.type.includes('webp') ? 'webp' : 'png'
  const path = `brands/${brandId}/logo-${Date.now()}.${cleanExt}`
  const handle = uploadAdCreative({ path, file: compressed, onProgress })
  if (signal) signal.addEventListener('abort', () => handle.cancel(), { once: true })
  await handle.promise
  return {
    path,
    publicUrl: adMediaUrl(path) ?? '',
    provider: 'supabase',
  }
}

/**
 * Compress & upload an advertising Video, Reel, Story Video, or Slideshow Video
 * directly to Backblaze B2 (video) + ImageKit (poster thumbnail).
 */
export async function uploadAdVideoAsset(opts: {
  campaignId: string
  file: File
  durationSeconds?: number | null
  maxSeconds?: number
  skipCompress?: boolean
  onProgress?: (pct: number) => void
  onStage?: (stage: UploadStage) => void
  signal?: AbortSignal
}): Promise<AdUploadOutcome> {
  const {
    campaignId,
    file,
    durationSeconds,
    maxSeconds = 60,
    skipCompress = false,
    onProgress,
    onStage,
    signal,
  } = opts

  let dur = durationSeconds ?? null
  if (dur == null) {
    const probed = await probeVideo(file).catch(() => null)
    dur = probed?.duration ?? 15
  }

  if (isHybridMediaEnabled()) {
    const uid = await resolveCurrentUserId()
    // Ensure compression <= maxSeconds
    let sourceFile = file
    if (!skipCompress) {
      onStage?.('compressing')
      try {
        const compressed = await compressVideo({
          file,
          start: 0,
          keepSeconds: Math.min(Math.max(dur || 15, 0.5), maxSeconds),
        })
        if (compressed && compressed.size > 0 && compressed.size <= file.size) {
          sourceFile = compressed
        }
      } catch {
        sourceFile = file
      }
    }

    const res = await uploadVideoMedia(uid, sourceFile, {
      audience: 'public',
      skipVideoCompress: true, // already compressed cleanly with exact duration cap above
      onProgress,
      onStage,
      signal,
    })

    return {
      kind: 'video',
      mime: sourceFile.type || file.type || 'video/mp4',
      pathOrUrl: res.url,
      thumbPathOrUrl: res.thumbnailUrl,
      sizeBytes: sourceFile.size,
      durationSeconds: Math.min(dur || 15, maxSeconds),
      provider: 'b2',
    }
  }

  // Fallback legacy Storage path with client compression + poster thumbnail
  onStage?.('compressing')
  let prepared = file
  if (!skipCompress) {
    try {
      const compressed = await compressVideo({
        file,
        start: 0,
        keepSeconds: Math.min(Math.max(dur || 15, 0.5), maxSeconds),
      })
      if (compressed && compressed.size > 0 && compressed.size <= file.size) {
        prepared = compressed
      }
    } catch {
      prepared = file
    }
  }

  onStage?.('thumbnail')
  let thumbPath: string | null = null
  const thumbFile = await captureVideoThumbnail(prepared, { maxWidth: 720, quality: 0.8 }).catch(() => null)
  if (thumbFile) {
    const tPath = `campaigns/${campaignId}/thumb-${Date.now()}.webp`
    const tUpload = uploadAdCreative({ path: tPath, file: thumbFile })
    await tUpload.promise.then(() => { thumbPath = tPath }).catch(() => { thumbPath = null })
  }

  onStage?.('uploading')
  const ext = prepared.type.includes('webm') ? 'webm' : 'mp4'
  const path = `campaigns/${campaignId}/vid-${Date.now()}.${ext}`
  const handle = uploadAdCreative({ path, file: prepared, onProgress })
  if (signal) signal.addEventListener('abort', () => handle.cancel(), { once: true })
  await handle.promise
  onStage?.('done')

  return {
    kind: 'video',
    mime: prepared.type || 'video/mp4',
    pathOrUrl: path,
    thumbPathOrUrl: thumbPath,
    sizeBytes: prepared.size,
    durationSeconds: Math.min(dur || 15, maxSeconds),
    provider: 'supabase',
  }
}
