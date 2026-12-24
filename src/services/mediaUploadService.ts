/**
 * Hybrid Media Upload Service (`mediaUploadService.ts`).
 *
 * Orchestrates client-side media preparation (compression + poster thumbnail),
 * provider-specific upload authentication via CAMPUS Edge Functions, and direct
 * client-to-CDN uploads with real progress reporting and cancellation.
 *
 * Safe integration boundary:
 *   Reads `VITE_HYBRID_MEDIA_ENABLED` ('true' to route new uploads to
 *   ImageKit + single private Backblaze B2 bucket). When unset or false (the default
 *   until real ImageKit + B2 configuration is verified), new uploads continue
 *   targeting existing Supabase Storage buckets (`media` / `avatars`).
 */
import { compressImage, compressVideo, captureVideoThumbnail, probeVideo } from '../lib/media'
import { supabase, supabaseUrl, supabaseAnonKey } from '../lib/supabase'

export type StorageProvider = 'supabase' | 'imagekit' | 'b2'
export type MediaAudience = 'public' | 'college'
export type ImagePurpose = 'post' | 'avatar' | 'thumbnail' | 'chat' | 'marketplace'
export type UploadStage = 'validating' | 'compressing' | 'thumbnail' | 'uploading' | 'done'

export class UploadAbortError extends Error {
  constructor(message = 'Upload cancelled.') {
    super(message)
    this.name = 'AbortError'
  }
}

export interface UploadMediaResult {
  url: string
  thumbnailUrl: string | null
  storageProvider: StorageProvider
  isPrivate: boolean
}

export interface ImageKitAuthResponse {
  ok: true
  apiVersion: 'v2'
  uploadEndpoint: string
  token: string
  expire: number
  expiresIn: number
  publicKey: string
  urlEndpoint: string
  folder: string
  fileName: string
  isPrivateFile: boolean
  useUniqueFileName: boolean
  audience: MediaAudience
  canonicalUrl: string
}

export interface B2UploadAuthResponse {
  ok: true
  uploadUrl: string
  method: 'PUT'
  requiredHeaders: Record<string, string>
  objectKey: string
  bucket: string
  audience: MediaAudience
  isPrivate: boolean
  mediaUrl: string
  expiresIn: number
  expiresAt: number
  maxBytes: number
}

export interface MediaUploadTransport {
  invokeFunction<TResponse>(
    name: 'get-imagekit-auth' | 'get-b2-upload-url',
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<TResponse>
  uploadImageKit(
    endpoint: string,
    formData: FormData,
    opts?: { signal?: AbortSignal; onProgress?: (percent: number) => void },
  ): Promise<{ url?: string; fileId?: string }>
  uploadB2(
    uploadUrl: string,
    file: File,
    headers: Record<string, string>,
    opts?: { signal?: AbortSignal; onProgress?: (percent: number) => void },
  ): Promise<void>
  uploadLegacySupabase(
    bucket: 'media' | 'avatars',
    userId: string,
    file: File,
    opts?: { signal?: AbortSignal; onProgress?: (percent: number) => void; objectPath?: string },
  ): Promise<string>
}

export interface MediaUploadOptions {
  audience?: MediaAudience
  signal?: AbortSignal
  onProgress?: (percent: number) => void
  onStage?: (stage: UploadStage) => void
  /** Override compressed image long-edge in pixels. Defaults: 1080 (post), 512 (avatar), 720 (thumbnail). */
  maxEdge?: number
  /** Override compressed image quality 0..1. Defaults: 0.80 (post/thumbnail), 0.85 (avatar). */
  quality?: number
  /** Skip client video compression (e.g., already 720p H.264 from native CampusCamera). */
  skipVideoCompress?: boolean
  /** Override feature flag cleanly for tests or gradual rollout. */
  hybridEnabled?: boolean
  /** Server-allocated Supabase object path (e.g., `<uid>/marketplace/<uuid>.ext`). */
  objectPath?: string
  /** Injectable transport & media hooks for unit/integration testing. */
  transport?: MediaUploadTransport
  compressImageFn?: typeof compressImage
  compressVideoFn?: typeof compressVideo
  captureThumbnailFn?: typeof captureVideoThumbnail
}

const IMAGE_MIME_ALLOWED = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const VIDEO_MIME_ALLOWED = new Set(['video/mp4', 'video/webm', 'video/quicktime'])
const CHAT_B2_MIME_ALLOWED = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'audio/webm',
  'audio/mp4',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'application/pdf',
  'text/plain',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
])
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_AVATAR_BYTES = 5 * 1024 * 1024
const MAX_VIDEO_BYTES = 50 * 1024 * 1024
const MAX_CHAT_BYTES = 25 * 1024 * 1024

const MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
}

export function normalizeMediaMime(mime: string | undefined | null): string {
  const lower = (mime ?? '').trim().toLowerCase().split(';')[0].trim()
  return MIME_ALIASES[lower] ?? lower
}

/**
 * Global safe integration boundary:
 * Returns true ONLY when `VITE_HYBRID_MEDIA_ENABLED` is explicitly `'true'`.
 * Keeps production traffic on Supabase Storage until live ImageKit + B2 are verified.
 */
export function isHybridMediaEnabled(): boolean {
  try {
    const env = (import.meta as { env?: Record<string, string | undefined> }).env
    return env?.VITE_HYBRID_MEDIA_ENABLED === 'true'
  } catch {
    return false
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new UploadAbortError()
}

function normalizeErrorFromStatus(status: number, bodyText: string, fallback: string): Error {
  if (bodyText) {
    try {
      const parsed = JSON.parse(bodyText) as { error?: string; message?: string }
      const msg = parsed.message || parsed.error
      if (msg) {
        if (msg === 'unauthorized') return new Error('Please sign in again to upload media.')
        if (msg === 'file_too_large') return new Error('That file exceeds the maximum allowed upload size.')
        if (msg === 'unsupported_mime_type') return new Error('Unsupported file format.')
        return new Error(msg)
      }
    } catch { /* ignore JSON parse errors */ }
  }
  return new Error(`${fallback} (${status}).`)
}

function createDefaultTransport(): MediaUploadTransport {
  return {
    async invokeFunction<TResponse>(
      name: 'get-imagekit-auth' | 'get-b2-upload-url',
      body: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<TResponse> {
      throwIfAborted(signal)
      if (!supabase || !supabaseUrl || !supabaseAnonKey) {
        throw new Error('Media upload service is not configured.')
      }
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession()
      const token = sessionData?.session?.access_token
      if (sessionError || !token) {
        throw new Error('Please sign in again to upload media.')
      }
      const endpoint = `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/${name}`
      let response: Response
      try {
        response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            apikey: supabaseAnonKey,
          },
          body: JSON.stringify(body),
          signal,
        })
      } catch (err) {
        if (signal?.aborted || (err as Error)?.name === 'AbortError') {
          throw new UploadAbortError()
        }
        throw new Error('Network error while preparing upload — check your connection.')
      }
      const text = await response.text().catch(() => '')
      if (!response.ok) {
        throw normalizeErrorFromStatus(response.status, text, 'Could not authorize upload')
      }
      try {
        return JSON.parse(text) as TResponse
      } catch {
        throw new Error('Received invalid authorization response from upload service.')
      }
    },

    uploadImageKit(
      endpoint: string,
      formData: FormData,
      opts?: { signal?: AbortSignal; onProgress?: (percent: number) => void },
    ): Promise<{ url?: string; fileId?: string }> {
      return sendXhrRequest<{ url?: string; fileId?: string }>({
        method: 'POST',
        url: endpoint,
        body: formData,
        signal: opts?.signal,
        onProgress: opts?.onProgress,
        parseJsonResponse: true,
        errorLabel: 'Image upload failed',
      })
    },

    async uploadB2(
      uploadUrl: string,
      file: File,
      headers: Record<string, string>,
      opts?: { signal?: AbortSignal; onProgress?: (percent: number) => void },
    ): Promise<void> {
      await sendXhrRequest<void>({
        method: 'PUT',
        url: uploadUrl,
        body: file,
        headers,
        signal: opts?.signal,
        onProgress: opts?.onProgress,
        parseJsonResponse: false,
        errorLabel: 'Video upload failed',
      })
    },

    async uploadLegacySupabase(
      bucket: 'media' | 'avatars',
      userId: string,
      file: File,
      opts?: { signal?: AbortSignal; onProgress?: (percent: number) => void; objectPath?: string },
    ): Promise<string> {
      throwIfAborted(opts?.signal)
      if (!supabase) throw new Error('Storage client unavailable.')
      opts?.onProgress?.(10)
      const extFromName = file.name.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '') ?? ''
      const mimeSub = normalizeMediaMime(file.type).split('/')[1] ?? 'bin'
      const safeExt = extFromName || (mimeSub === 'jpeg' ? 'jpg' : mimeSub === 'quicktime' ? 'mov' : mimeSub)

      let path: string
      let upsert = bucket === 'avatars'
      if (opts?.objectPath) {
        const clean = opts.objectPath.trim().replace(/^\/+/, '')
        if (!clean.startsWith(`${userId}/`) || clean.includes('..') || clean.includes('\\')) {
          throw new Error('Invalid storage upload path.')
        }
        path = clean
        upsert = false
      } else {
        path = bucket === 'avatars'
          ? `${userId}/avatar-${Date.now()}.${safeExt}`
          : `${userId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${safeExt}`
      }

      const { error } = await supabase.storage.from(bucket).upload(path, file, {
        cacheControl: bucket === 'avatars' ? '3600' : '31536000',
        contentType: normalizeMediaMime(file.type) || undefined,
        upsert,
      })
      throwIfAborted(opts?.signal)
      if (error) throw new Error(error.message || 'Storage upload failed.')
      opts?.onProgress?.(100)
      return supabase.storage.from(bucket).getPublicUrl(path).data.publicUrl
    },
  }
}

function sendXhrRequest<T>(params: {
  method: 'POST' | 'PUT'
  url: string
  body: FormData | File
  headers?: Record<string, string>
  signal?: AbortSignal
  onProgress?: (percent: number) => void
  parseJsonResponse: boolean
  errorLabel: string
}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (params.signal?.aborted) {
      reject(new UploadAbortError())
      return
    }

    const xhr = new XMLHttpRequest()
    let settled = false

    const cleanup = (): void => {
      if (params.signal) params.signal.removeEventListener('abort', onAbortSignal)
    }

    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }

    const onAbortSignal = (): void => {
      if (xhr.readyState !== 0 && xhr.readyState !== 4) {
        xhr.abort()
      }
      fail(new UploadAbortError())
    }

    if (params.signal) {
      params.signal.addEventListener('abort', onAbortSignal, { once: true })
    }

    xhr.open(params.method, params.url, true)
    if (params.headers) {
      for (const [k, v] of Object.entries(params.headers)) {
        xhr.setRequestHeader(k, v)
      }
    }

    xhr.upload.onprogress = evt => {
      if (!evt.lengthComputable || evt.total <= 0) return
      const pct = Math.min(99, Math.max(1, Math.round((evt.loaded / evt.total) * 100)))
      params.onProgress?.(pct)
    }

    xhr.onload = () => {
      if (settled) return
      settled = true
      cleanup()
      if (xhr.status >= 200 && xhr.status < 300) {
        params.onProgress?.(100)
        if (!params.parseJsonResponse) {
          resolve(undefined as T)
          return
        }
        try {
          resolve((xhr.responseText ? JSON.parse(xhr.responseText) : {}) as T)
        } catch {
          reject(new Error(`${params.errorLabel}: invalid JSON response.`))
        }
        return
      }
      reject(normalizeErrorFromStatus(xhr.status, xhr.responseText || '', params.errorLabel))
    }

    xhr.onerror = () => fail(new Error(`${params.errorLabel} — check your connection and retry.`))
    xhr.onabort = () => fail(new UploadAbortError())
    xhr.send(params.body)
  })
}

export async function prepareImageFile(
  file: File,
  purpose: ImagePurpose,
  options: MediaUploadOptions,
): Promise<File> {
  const mime = normalizeMediaMime(file.type)
  if (!IMAGE_MIME_ALLOWED.has(mime)) {
    throw new Error('Only JPEG, PNG, WebP, or GIF images are supported.')
  }
  options.onStage?.('compressing')
  const compress = options.compressImageFn ?? compressImage
  const defaultMaxEdge = purpose === 'avatar' ? 512 : purpose === 'thumbnail' ? 720 : purpose === 'chat' ? 1600 : 1080
  const defaultQuality = purpose === 'avatar' ? 0.85 : purpose === 'chat' ? 0.82 : 0.80
  const prepared = await compress(file, {
    maxEdge: options.maxEdge ?? defaultMaxEdge,
    quality: options.quality ?? defaultQuality,
  })
  throwIfAborted(options.signal)

  const maxBytes = purpose === 'avatar'
    ? MAX_AVATAR_BYTES
    : purpose === 'marketplace'
      ? 5 * 1024 * 1024
      : MAX_IMAGE_BYTES
  if (prepared.size <= 0) throw new Error('Selected image file is empty.')
  if (prepared.size > maxBytes) {
    throw new Error(`Image is too large (max ${Math.round(maxBytes / (1024 * 1024))} MB).`)
  }
  const finalMime = normalizeMediaMime(prepared.type)
  if (!IMAGE_MIME_ALLOWED.has(finalMime)) {
    throw new Error('Only JPEG, PNG, WebP, or GIF images are supported.')
  }
  return prepared
}

function buildImageKitFormData(file: File, auth: ImageKitAuthResponse): FormData {
  const form = new FormData()
  // Order/claims match ImageKit Upload API v2 JWT payload check strictly
  // (`publicKey` is bound in JWT `kid` header, not duplicated in FormData).
  form.append('file', file, auth.fileName)
  form.append('fileName', auth.fileName)
  form.append('folder', auth.folder)
  form.append('isPrivateFile', String(auth.isPrivateFile))
  form.append('useUniqueFileName', String(auth.useUniqueFileName))
  form.append('token', auth.token)
  return form
}

/**
 * Upload a compressed image for posts, covers, listings, or thumbnails.
 * Uses ImageKit when hybrid media is enabled; falls back safely to Supabase
 * `media` bucket otherwise.
 */
export async function uploadImageMedia(
  userId: string,
  file: File,
  options: MediaUploadOptions & { purpose?: ImagePurpose } = {},
): Promise<UploadMediaResult> {
  throwIfAborted(options.signal)
  options.onStage?.('validating')
  const purpose: ImagePurpose = options.purpose ?? 'post'
  const audience: MediaAudience = purpose === 'avatar' ? 'public' : (options.audience ?? 'public')
  const transport = options.transport ?? createDefaultTransport()
  const useHybrid = options.hybridEnabled ?? isHybridMediaEnabled()

  const prepared = await prepareImageFile(file, purpose, options)
  throwIfAborted(options.signal)

  if (!useHybrid) {
    options.onStage?.('uploading')
    const url = await transport.uploadLegacySupabase(
      purpose === 'avatar' ? 'avatars' : 'media',
      userId,
      prepared,
      { signal: options.signal, onProgress: options.onProgress, objectPath: options.objectPath },
    )
    options.onStage?.('done')
    return { url, thumbnailUrl: null, storageProvider: 'supabase', isPrivate: false }
  }

  if (purpose === 'marketplace') {
    throw new Error('Marketplace hybrid images must be uploaded via server verification.')
  }

  options.onStage?.('uploading')
  const contentType = normalizeMediaMime(prepared.type)
  const auth = await transport.invokeFunction<ImageKitAuthResponse>(
    'get-imagekit-auth',
    {
      purpose,
      audience,
      contentType,
      fileSize: prepared.size,
      fileName: prepared.name,
    },
    options.signal,
  )
  throwIfAborted(options.signal)

  const formData = buildImageKitFormData(prepared, auth)
  const uploadRes = await transport.uploadImageKit(auth.uploadEndpoint, formData, {
    signal: options.signal,
    onProgress: options.onProgress,
  })
  options.onStage?.('done')

  return {
    url: auth.canonicalUrl || uploadRes.url || '',
    thumbnailUrl: null,
    storageProvider: 'imagekit',
    isPrivate: auth.isPrivateFile,
  }
}

/**
 * Upload a user avatar (always `public` audience).
 */
export async function uploadAvatarMedia(
  userId: string,
  file: File,
  options: Omit<MediaUploadOptions, 'audience'> = {},
): Promise<UploadMediaResult> {
  return uploadImageMedia(userId, file, {
    ...options,
    purpose: 'avatar',
    audience: 'public',
  })
}

/**
 * Upload a video / reel alongside a best-effort client-captured poster thumbnail.
 * Uses Backblaze B2 (video) + ImageKit (thumbnail) when hybrid media is enabled;
 * falls back safely to Supabase `media` bucket otherwise.
 */
export async function uploadVideoMedia(
  userId: string,
  file: File,
  options: MediaUploadOptions = {},
): Promise<UploadMediaResult> {
  throwIfAborted(options.signal)
  options.onStage?.('validating')
  const audience: MediaAudience = options.audience ?? 'public'
  const transport = options.transport ?? createDefaultTransport()
  const useHybrid = options.hybridEnabled ?? isHybridMediaEnabled()

  const rawMime = normalizeMediaMime(file.type)
  if (!VIDEO_MIME_ALLOWED.has(rawMime)) {
    throw new Error('Only MP4, WebM, or MOV videos are supported.')
  }

  let prepared = file
  if (!options.skipVideoCompress) {
    options.onStage?.('compressing')
    try {
      const compressVid = options.compressVideoFn ?? compressVideo
      const probed = await probeVideo(file).catch(() => ({ duration: 30, width: 720, height: 1280 }))
      const keepSeconds = Math.min(Math.max(probed.duration || 30, 0.3), 30)
      const encoded = await compressVid({ file, start: 0, keepSeconds })
      if (encoded && encoded.size > 0 && encoded.size <= file.size) {
        prepared = encoded
      }
    } catch {
      // Best-effort: keep original video if browser encoder fails.
      prepared = file
    }
    throwIfAborted(options.signal)
  }

  const mime = normalizeMediaMime(prepared.type)
  if (!VIDEO_MIME_ALLOWED.has(mime)) {
    throw new Error('Only MP4, WebM, or MOV videos are supported.')
  }
  if (prepared.size <= 0) throw new Error('Selected video file is empty.')
  if (prepared.size > MAX_VIDEO_BYTES) {
    throw new Error(`Video exceeds ${Math.round(MAX_VIDEO_BYTES / (1024 * 1024))} MB limit.`)
  }

  options.onStage?.('thumbnail')
  let thumbFile: File | null = null
  try {
    const capture = options.captureThumbnailFn ?? captureVideoThumbnail
    thumbFile = await capture(prepared, { maxWidth: 720, quality: 0.80 })
  } catch {
    thumbFile = null
  }
  throwIfAborted(options.signal)

  if (!useHybrid) {
    options.onStage?.('uploading')
    // Legacy Supabase boundary: keep video on Supabase `media` and also best-effort upload poster if available.
    const url = await transport.uploadLegacySupabase('media', userId, prepared, {
      signal: options.signal,
      onProgress: pct => options.onProgress?.(Math.round(pct * (thumbFile ? 0.9 : 1))),
    })
    let thumbnailUrl: string | null = null
    if (thumbFile && !options.signal?.aborted) {
      try {
        thumbnailUrl = await transport.uploadLegacySupabase('media', userId, thumbFile, {
          signal: options.signal,
        })
      } catch {
        thumbnailUrl = null
      }
    }
    options.onProgress?.(100)
    options.onStage?.('done')
    return { url, thumbnailUrl, storageProvider: 'supabase', isPrivate: false }
  }

  options.onStage?.('uploading')
  const b2Auth = await transport.invokeFunction<B2UploadAuthResponse>(
    'get-b2-upload-url',
    {
      fileName: prepared.name || `reel-${Date.now()}.mp4`,
      contentType: mime,
      fileSize: prepared.size,
      audience,
    },
    options.signal,
  )
  throwIfAborted(options.signal)

  await transport.uploadB2(b2Auth.uploadUrl, prepared, b2Auth.requiredHeaders, {
    signal: options.signal,
    onProgress: pct => options.onProgress?.(thumbFile ? Math.round(pct * 0.88) : pct),
  })
  throwIfAborted(options.signal)

  let thumbnailUrl: string | null = null
  if (thumbFile) {
    try {
      const thumbRes = await uploadImageMedia(userId, thumbFile, {
        ...options,
        purpose: 'thumbnail',
        audience,
        maxEdge: 720,
        quality: 0.80,
        onStage: undefined,
        onProgress: pct => options.onProgress?.(88 + Math.round(pct * 0.12)),
      })
      thumbnailUrl = thumbRes.url || null
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err
      // Thumbnail failure is non-fatal so the uploaded video still publishes cleanly.
      thumbnailUrl = null
    }
  }

  options.onProgress?.(100)
  options.onStage?.('done')

  return {
    url: b2Auth.mediaUrl,
    thumbnailUrl,
    storageProvider: 'b2',
    isPrivate: b2Auth.isPrivate,
  }
}

/**
 * Upload a chat attachment through hybrid storage:
 *   - Chat images (JPEG/PNG/WebP/GIF) -> private ImageKit (`/campus/restricted/chat/<convId>/...`)
 *   - Chat videos, voice notes & files -> private Backblaze B2 (`chat/<convId>/...`)
 * Zero new chat bytes are written to Supabase Storage when hybrid mode is active.
 */
export async function uploadChatMedia(
  conversationId: string,
  file: File,
  options: MediaUploadOptions = {},
): Promise<{ path: string; mime: string; size: number; storageProvider: StorageProvider }> {
  throwIfAborted(options.signal)
  options.onStage?.('validating')
  const rawMime = normalizeMediaMime(file.type)
  if (!rawMime) throw new Error('That file type is not supported.')
  if (file.size <= 0) throw new Error('That file is empty.')
  if (file.size > MAX_CHAT_BYTES) throw new Error('Attachments can be at most 25 MB.')

  const transport = options.transport ?? createDefaultTransport()

  if (IMAGE_MIME_ALLOWED.has(rawMime)) {
    const prepared = await prepareImageFile(file, 'chat', {
      ...options,
      maxEdge: options.maxEdge ?? 1600,
      quality: options.quality ?? 0.82,
    })
    throwIfAborted(options.signal)
    if (prepared.size <= 0) throw new Error('That file is empty.')
    if (prepared.size > MAX_CHAT_BYTES) throw new Error('Attachments can be at most 25 MB.')

    options.onStage?.('uploading')
    const contentType = normalizeMediaMime(prepared.type)
    const auth = await transport.invokeFunction<ImageKitAuthResponse>(
      'get-imagekit-auth',
      {
        purpose: 'chat',
        audience: 'college',
        conversationId,
        contentType,
        fileSize: prepared.size,
        fileName: prepared.name,
      },
      options.signal,
    )
    throwIfAborted(options.signal)

    const formData = buildImageKitFormData(prepared, auth)
    const uploadRes = await transport.uploadImageKit(auth.uploadEndpoint, formData, {
      signal: options.signal,
      onProgress: options.onProgress,
    })
    options.onProgress?.(100)
    options.onStage?.('done')
    return {
      path: auth.canonicalUrl || uploadRes.url || '',
      mime: contentType,
      size: prepared.size,
      storageProvider: 'imagekit',
    }
  }

  if (!CHAT_B2_MIME_ALLOWED.has(rawMime)) {
    throw new Error('That file type is not supported.')
  }

  options.onStage?.('uploading')
  const payload = file.type === rawMime
    ? file
    : new File([file], file.name, { type: rawMime, lastModified: file.lastModified || Date.now() })

  const b2Auth = await transport.invokeFunction<B2UploadAuthResponse>(
    'get-b2-upload-url',
    {
      purpose: 'chat',
      conversationId,
      fileName: payload.name || 'attachment',
      contentType: rawMime,
      fileSize: payload.size,
    },
    options.signal,
  )
  throwIfAborted(options.signal)

  await transport.uploadB2(b2Auth.uploadUrl, payload, b2Auth.requiredHeaders, {
    signal: options.signal,
    onProgress: options.onProgress,
  })
  options.onProgress?.(100)
  options.onStage?.('done')

  return {
    path: b2Auth.mediaUrl,
    mime: rawMime,
    size: payload.size,
    storageProvider: 'b2',
  }
}

/**
 * Convenience router dispatching a validated image or video File through the
 * active upload strategy.
 */
export async function uploadPostMedia(
  userId: string,
  file: File,
  options: MediaUploadOptions = {},
): Promise<UploadMediaResult> {
  const mime = normalizeMediaMime(file.type)
  if (mime.startsWith('video/')) {
    return uploadVideoMedia(userId, file, options)
  }
  return uploadImageMedia(userId, file, { ...options, purpose: 'post' })
}

export { MAX_IMAGE_BYTES, MAX_AVATAR_BYTES, MAX_VIDEO_BYTES }
