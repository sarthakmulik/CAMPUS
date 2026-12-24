/**
 * Phase 3 Local Integration Tests — Mocked Providers & Signed Media Boundary.
 *
 * Tests `src/services/mediaUploadService.ts` and `src/lib/signedMedia.ts`
 * strictly against mocked Edge Functions, ImageKit multipart, Backblaze B2
 * presigned PUT, and legacy Supabase Storage — NO live cloud calls.
 *
 * Run via:
 *   npx esbuild supabase/tests/phase3_hybrid_media.test.ts --bundle --platform=node --format=esm --outfile=phase3.test.bundle.mjs
 *   node --test phase3.test.bundle.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  isHybridMediaEnabled,
  uploadAvatarMedia,
  uploadChatMedia,
  uploadImageMedia,
  uploadPostMedia,
  uploadVideoMedia,
  type B2UploadAuthResponse,
  type ImageKitAuthResponse,
  type MediaUploadTransport,
} from '../../src/services/mediaUploadService.ts'
import {
  clearSignedMediaSession,
  isPrivateB2VideoUrl,
  isRestrictedExternalMediaUrl,
  peekSignedMediaUrl,
  refreshSignedMedia,
  requiresSignedMedia,
  resolveSignedMediaList,
  setExternalMediaSignerForTest,
  setSignedMediaClockForTest,
  signExternalMediaUrl,
} from '../../src/lib/signedMedia.ts'

const UID = '11111111-1111-4111-8111-111111111111'
const IK_ENDPOINT = 'https://ik.imagekit.io/campus_test'
const B2_ENDPOINT = 'https://s3.us-west-004.backblazeb2.com'

function makeFile(name: string, type: string, sizeBytes: number): File {
  const bytes = new Uint8Array(Math.min(sizeBytes, 1024))
  // Construct a Blob/File reporting exact size via content if small, or override size cleanly for threshold checks
  if (sizeBytes <= 1024 * 1024) {
    return new File([new Uint8Array(sizeBytes)], name, { type })
  }
  const f = new File([bytes], name, { type })
  Object.defineProperty(f, 'size', { value: sizeBytes })
  return f
}

function createMockTransport() {
  const calls: Array<{ kind: string; detail: Record<string, unknown> }> = []
  let failThumbnailAuth = false

  const transport: MediaUploadTransport = {
    async invokeFunction<T>(name, body, signal): Promise<T> {
      if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
      calls.push({ kind: `fn:${name}`, detail: body })

      if (name === 'get-imagekit-auth') {
        const purpose = String(body.purpose ?? 'post')
        const audience = purpose === 'chat' ? 'college' : (body.audience === 'college' ? 'college' : 'public')
        if (purpose === 'thumbnail' && failThumbnailAuth) {
          throw new Error('simulated_thumb_failure')
        }
        const convId = String(body.conversationId ?? '')
        const folder = purpose === 'chat'
          ? `/campus/restricted/chat/${convId}`
          : audience === 'college'
            ? `/campus/restricted/${purpose === 'thumbnail' ? 'thumbs' : 'posts'}/${UID}`
            : `/campus/public/${purpose === 'avatar' ? 'avatars' : purpose === 'thumbnail' ? 'thumbs' : 'posts'}/${UID}`
        const fileName = purpose === 'chat' ? `${UID}-chat.webp` : `${purpose}-item.webp`
        const resp: ImageKitAuthResponse = {
          ok: true,
          apiVersion: 'v2',
          uploadEndpoint: 'https://upload.imagekit.io/api/v2/files/upload',
          token: 'mock.jwt.token',
          expire: 1999999999,
          expiresIn: 300,
          publicKey: 'public_test_key',
          urlEndpoint: IK_ENDPOINT,
          folder,
          fileName,
          isPrivateFile: audience === 'college',
          useUniqueFileName: false,
          audience,
          canonicalUrl: `${IK_ENDPOINT}${folder}/${fileName}`,
        }
        return resp as unknown as T
      }

      if (name === 'get-b2-upload-url') {
        const purpose = String(body.purpose ?? 'post')
        const convId = String(body.conversationId ?? '')
        const audience = purpose === 'chat' ? 'college' : (body.audience === 'college' ? 'college' : 'public')
        const bucket = 'campus-reels-private'
        const objectKey = purpose === 'chat'
          ? `chat/${convId}/${UID}-mock-file.mp4`
          : `posts/${audience}/${UID}/mock-reel.mp4`
        const resp: B2UploadAuthResponse = {
          ok: true,
          uploadUrl: `${B2_ENDPOINT}/${bucket}/${objectKey}?X-Amz-Signature=mock`,
          method: 'PUT',
          requiredHeaders: { 'Content-Type': String(body.contentType ?? 'video/mp4') },
          objectKey,
          bucket,
          audience,
          isPrivate: true,
          mediaUrl: `${B2_ENDPOINT}/${bucket}/${objectKey}`,
          expiresIn: 300,
          expiresAt: Math.floor(Date.now() / 1000) + 300,
          maxBytes: purpose === 'chat' ? 25 * 1024 * 1024 : 50 * 1024 * 1024,
        }
        return resp as unknown as T
      }

      throw new Error(`Unexpected function ${name}`)
    },

    async uploadImageKit(endpoint, formData, opts) {
      if (opts?.signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
      opts?.onProgress?.(45)
      opts?.onProgress?.(100)
      const folder = String(formData.get('folder') ?? '')
      const fileName = String(formData.get('fileName') ?? '')
      const isPrivateFile = String(formData.get('isPrivateFile') ?? '')
      const useUniqueFileName = String(formData.get('useUniqueFileName') ?? '')
      const hasPublicKey = formData.has('publicKey')
      const token = String(formData.get('token') ?? '')
      calls.push({
        kind: 'ik:upload',
        detail: { endpoint, folder, fileName, isPrivateFile, useUniqueFileName, hasPublicKey, token },
      })
      return { url: `${IK_ENDPOINT}${folder}/${fileName}`, fileId: 'ik_file_123' }
    },

    async uploadB2(uploadUrl, file, headers, opts) {
      if (opts?.signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
      opts?.onProgress?.(25)
      opts?.onProgress?.(100)
      calls.push({
        kind: 'b2:put',
        detail: { uploadUrl, size: file.size, headers },
      })
    },

    async uploadLegacySupabase(bucket, userId, file, opts) {
      if (opts?.signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
      opts?.onProgress?.(100)
      calls.push({
        kind: 'supabase:upload',
        detail: { bucket, userId, name: file.name, type: file.type },
      })
      return `https://example.supabase.co/storage/v1/object/public/${bucket}/${userId}/${file.name}`
    },
  }

  return {
    transport,
    calls,
    setFailThumbnailAuth: (v: boolean) => { failThumbnailAuth = v },
  }
}

test('default integration boundary keeps production uploads on Supabase unless VITE_HYBRID_MEDIA_ENABLED=true', async () => {
  assert.equal(isHybridMediaEnabled(), false)
  const mock = createMockTransport()
  const img = makeFile('photo.webp', 'image/webp', 250_000)

  const res = await uploadPostMedia(UID, img, {
    audience: 'college',
    transport: mock.transport,
    compressImageFn: async f => f,
  })

  assert.equal(res.storageProvider, 'supabase')
  assert.equal(res.isPrivate, false)
  assert.ok(res.url.includes('/storage/v1/object/public/media/'))
  assert.equal(mock.calls.filter(c => c.kind.startsWith('fn:')).length, 0)
  assert.equal(mock.calls.some(c => c.kind === 'supabase:upload'), true)
})

test('hybrid public image post compresses at <=1080px and sends exact ImageKit Upload API v2 fields', async () => {
  const mock = createMockTransport()
  const input = makeFile('campus.png', 'image/png', 800_000)
  let capturedCompressOpts: { maxEdge?: number; quality?: number } | undefined
  const progressValues: number[] = []
  const stages: string[] = []

  const res = await uploadImageMedia(UID, input, {
    hybridEnabled: true,
    audience: 'public',
    transport: mock.transport,
    onProgress: p => progressValues.push(p),
    onStage: s => stages.push(s),
    compressImageFn: async (_f, opts) => {
      capturedCompressOpts = opts
      return makeFile('campus.webp', 'image/webp', 190_000)
    },
  })

  assert.deepEqual(capturedCompressOpts, { maxEdge: 1080, quality: 0.80 })
  assert.equal(res.storageProvider, 'imagekit')
  assert.equal(res.isPrivate, false)
  assert.equal(res.url, `${IK_ENDPOINT}/campus/public/posts/${UID}/post-item.webp`)
  assert.deepEqual(progressValues, [45, 100])
  assert.deepEqual(stages, ['validating', 'compressing', 'uploading', 'done'])

  const ikUpload = mock.calls.find(c => c.kind === 'ik:upload')!
  assert.equal(ikUpload.detail.isPrivateFile, 'false')
  assert.equal(ikUpload.detail.useUniqueFileName, 'false')
  assert.equal(ikUpload.detail.hasPublicKey, false)
  assert.equal(ikUpload.detail.token, 'mock.jwt.token')
})

test('hybrid college-restricted image binds isPrivateFile=true and /campus/restricted/ path', async () => {
  const mock = createMockTransport()
  const input = makeFile('notes.jpg', 'image/jpeg', 220_000)

  const res = await uploadPostMedia(UID, input, {
    hybridEnabled: true,
    audience: 'college',
    transport: mock.transport,
    compressImageFn: async f => f,
  })

  assert.equal(res.storageProvider, 'imagekit')
  assert.equal(res.isPrivate, true)
  assert.ok(res.url.includes(`/campus/restricted/posts/${UID}/`))
  const ikUpload = mock.calls.find(c => c.kind === 'ik:upload')!
  assert.equal(ikUpload.detail.isPrivateFile, 'true')
})

test('avatar upload forces public audience, 512px maxEdge, and enforces 5 MB limit', async () => {
  const mock = createMockTransport()
  let usedMaxEdge = 0
  const okAvatar = await uploadAvatarMedia(UID, makeFile('me.jpg', 'image/jpeg', 300_000), {
    hybridEnabled: true,
    transport: mock.transport,
    compressImageFn: async (f, opts) => {
      usedMaxEdge = opts?.maxEdge ?? 0
      return f
    },
  })
  assert.equal(usedMaxEdge, 512)
  assert.equal(okAvatar.isPrivate, false)
  assert.equal(okAvatar.storageProvider, 'imagekit')

  const tooBig = makeFile('huge.png', 'image/png', 6 * 1024 * 1024)
  await assert.rejects(
    uploadAvatarMedia(UID, tooBig, {
      hybridEnabled: true,
      transport: mock.transport,
      compressImageFn: async f => f,
    }),
    /too large/i,
  )
})

test('hybrid college reel uploads video to private B2 bucket and poster thumbnail to restricted ImageKit', async () => {
  const mock = createMockTransport()
  const progress: number[] = []
  const reel = makeFile('reel.mp4', 'video/mp4', 4_500_000)

  const res = await uploadVideoMedia(UID, reel, {
    hybridEnabled: true,
    audience: 'college',
    skipVideoCompress: true,
    transport: mock.transport,
    onProgress: p => progress.push(p),
    compressImageFn: async f => f,
    captureThumbnailFn: async () => makeFile('thumb.webp', 'image/webp', 40_000),
  })

  assert.equal(res.storageProvider, 'b2')
  assert.equal(res.isPrivate, true)
  assert.ok(res.url.includes(`/campus-reels-private/posts/college/${UID}/`))
  assert.ok(res.thumbnailUrl?.includes(`/campus/restricted/thumbs/${UID}/`))
  assert.equal(progress[progress.length - 1], 100)

  const b2Put = mock.calls.find(c => c.kind === 'b2:put')!
  assert.deepEqual(b2Put.detail.headers, { 'Content-Type': 'video/mp4' })
})

test('public hybrid video uploads to single private B2 bucket cleanly and tolerates thumbnail failure', async () => {
  const mock = createMockTransport()
  mock.setFailThumbnailAuth(true)
  const reel = makeFile('clip.mp4', 'video/mp4', 2_000_000)

  const res = await uploadVideoMedia(UID, reel, {
    hybridEnabled: true,
    audience: 'public',
    skipVideoCompress: true,
    transport: mock.transport,
    compressImageFn: async f => f,
    captureThumbnailFn: async () => makeFile('thumb.webp', 'image/webp', 30_000),
  })

  assert.equal(res.storageProvider, 'b2')
  assert.equal(res.isPrivate, true)
  assert.equal(res.thumbnailUrl, null)
  assert.ok(res.url.includes('/campus-reels-private/posts/public/'))
})

test('cancellation aborts cleanly with AbortError and validation rejects bad MIME / oversized video before network', async () => {
  const mock = createMockTransport()
  const ctrl = new AbortController()
  ctrl.abort()

  await assert.rejects(
    uploadImageMedia(UID, makeFile('a.jpg', 'image/jpeg', 100_000), {
      hybridEnabled: true,
      signal: ctrl.signal,
      transport: mock.transport,
      compressImageFn: async f => f,
    }),
    (err: Error) => err.name === 'AbortError',
  )

  await assert.rejects(
    uploadImageMedia(UID, makeFile('bad.svg', 'image/svg+xml', 1000), {
      hybridEnabled: true,
      transport: mock.transport,
      compressImageFn: async f => f,
    }),
    /JPEG, PNG, WebP, or GIF/i,
  )

  await assert.rejects(
    uploadVideoMedia(UID, makeFile('huge.mp4', 'video/mp4', 60 * 1024 * 1024), {
      hybridEnabled: true,
      skipVideoCompress: true,
      transport: mock.transport,
    }),
    /exceeds 50 MB/i,
  )

  assert.equal(mock.calls.length, 0)
})

test('signedMedia signs BOTH public and college private B2 videos via get-media-url and handles expiry refresh cleanly', async () => {
  clearSignedMediaSession()
  let now = 1_766_000_000_000
  setSignedMediaClockForTest(() => now)
  const signedRequests: string[] = []
  let generation = 1
  let revokePublic = false

  setExternalMediaSignerForTest(async src => {
    signedRequests.push(src)
    if (src.includes('denied') || (revokePublic && src.includes('open.mp4'))) return null
    return { url: `${src}?signed=${generation}&exp=900`, expiresIn: 900 }
  })

  try {
    const publicIk = `${IK_ENDPOINT}/campus/public/posts/${UID}/open.webp`
    const publicB2InPrivateBucket = `${B2_ENDPOINT}/campus-reels-private/posts/public/${UID}/open.mp4`
    const restrictedIk = `${IK_ENDPOINT}/campus/restricted/posts/${UID}/secret.webp`
    const restrictedThumb = `${IK_ENDPOINT}/campus/restricted/thumbs/${UID}/secret-thumb.webp`
    const restrictedB2 = `${B2_ENDPOINT}/campus-reels-private/posts/college/${UID}/secret.mp4`
    const deniedRestricted = `${IK_ENDPOINT}/campus/restricted/posts/${UID}/denied.webp`

    // Public ImageKit passes straight through; single-bucket B2 videos (both public and college) MUST be signed!
    assert.equal(isRestrictedExternalMediaUrl(publicIk), false)
    assert.equal(requiresSignedMedia(publicIk), false)
    assert.equal(isPrivateB2VideoUrl(publicB2InPrivateBucket), true)
    assert.equal(requiresSignedMedia(publicB2InPrivateBucket), true)

    assert.equal(isRestrictedExternalMediaUrl(restrictedIk), true)
    assert.equal(isRestrictedExternalMediaUrl(restrictedThumb), true)
    assert.equal(isRestrictedExternalMediaUrl(restrictedB2), true)

    const mixed = await resolveSignedMediaList([publicIk, publicB2InPrivateBucket, restrictedIk, restrictedThumb, restrictedB2])
    assert.equal(mixed.ready, true)
    assert.equal(mixed.blocked, false)
    assert.equal(mixed.urls[0], publicIk)
    assert.equal(mixed.urls[1], `${publicB2InPrivateBucket}?signed=1&exp=900`)
    assert.equal(mixed.urls[2], `${restrictedIk}?signed=1&exp=900`)
    assert.equal(mixed.urls[3], `${restrictedThumb}?signed=1&exp=900`)
    assert.equal(mixed.urls[4], `${restrictedB2}?signed=1&exp=900`)
    assert.deepEqual(signedRequests, [publicB2InPrivateBucket, restrictedIk, restrictedThumb, restrictedB2])

    // Second lookup within TTL hits in-memory store without re-signing
    await resolveSignedMediaList([restrictedIk])
    assert.equal(signedRequests.length, 4)

    // refreshSignedMedia rotates expired/errored signed B2 URL on demand
    generation = 2
    const refreshed = await refreshSignedMedia(publicB2InPrivateBucket)
    assert.equal(refreshed, `${publicB2InPrivateBucket}?signed=2&exp=900`)
    assert.equal(signedRequests.length, 5)

    // If post was deleted/revoked before refresh, refreshSignedMedia fails closed with null & blocks URL
    revokePublic = true
    const afterDelete = await refreshSignedMedia(publicB2InPrivateBucket)
    assert.equal(afterDelete, null)
    // Within the 60s QA-002 failed-signing cooldown, immediate resolve returns blocked without another HTTP retry storm
    const afterDeleteList = await resolveSignedMediaList([publicB2InPrivateBucket])
    assert.equal(afterDeleteList.blocked, true)
    assert.equal(afterDeleteList.urls[0], '')
    assert.equal(signedRequests.length, 6)

    // Once the 60s cooldown expires, retrying re-authorizes cleanly against backend state
    now += 61_000
    await resolveSignedMediaList([publicB2InPrivateBucket])
    assert.equal(signedRequests.length, 7)

    // Session clear purges memory cache immediately so next resolve re-authorizes
    clearSignedMediaSession()
    await resolveSignedMediaList([restrictedIk])
    assert.equal(signedRequests.length, 8)

    // Denied college media returns blocked=true and blanks out url (never exposes unsigned URL)
    const denied = await resolveSignedMediaList([deniedRestricted])
    assert.equal(denied.ready, true)
    assert.equal(denied.blocked, true)
    assert.equal(denied.urls[0], '')
  } finally {
    setSignedMediaClockForTest(undefined)
    setExternalMediaSignerForTest(undefined)
    clearSignedMediaSession()
  }
})

test('uploadChatMedia routes images to private ImageKit, videos/voice/docs to private B2, and signs external chat paths', async () => {
  const CONV_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const MSG_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const mock = createMockTransport()
  const noopCompress = async (f: File) => f

  // 1. Chat photo -> ImageKit private chat folder
  const imgRes = await uploadChatMedia(CONV_ID, makeFile('snap.jpg', 'image/jpeg', 4096), {
    transport: mock.transport,
    compressImageFn: noopCompress,
  })
  assert.equal(imgRes.storageProvider, 'imagekit')
  assert.equal(imgRes.path, `${IK_ENDPOINT}/campus/restricted/chat/${CONV_ID}/${UID}-chat.webp`)
  assert.equal(isRestrictedExternalMediaUrl(imgRes.path), true)

  // 2. Chat video -> Backblaze B2 private chat folder
  const vidRes = await uploadChatMedia(CONV_ID, makeFile('clip.mp4', 'video/mp4', 8192), {
    transport: mock.transport,
  })
  assert.equal(vidRes.storageProvider, 'b2')
  assert.equal(vidRes.path, `${B2_ENDPOINT}/campus-reels-private/chat/${CONV_ID}/${UID}-mock-file.mp4`)
  assert.equal(isRestrictedExternalMediaUrl(vidRes.path), true)
  assert.equal(isPrivateB2VideoUrl(vidRes.path), true)

  // 3. Chat voice note (`audio/webm;codecs=opus`) -> normalized `audio/webm` on B2
  const voiceRes = await uploadChatMedia(CONV_ID, makeFile('note.webm', 'audio/webm;codecs=opus', 4096), {
    transport: mock.transport,
  })
  assert.equal(voiceRes.storageProvider, 'b2')
  assert.equal(voiceRes.mime, 'audio/webm')

  // 4. Chat PDF doc -> B2 private folder
  const docRes = await uploadChatMedia(CONV_ID, makeFile('notes.pdf', 'application/pdf', 4096), {
    transport: mock.transport,
  })
  assert.equal(docRes.storageProvider, 'b2')
  assert.equal(docRes.mime, 'application/pdf')

  // 5. Rejects >25 MB chat video or unsupported type before hitting Edge Functions
  const beforeRejects = mock.calls.length
  await assert.rejects(
    uploadChatMedia(CONV_ID, makeFile('huge.mp4', 'video/mp4', 26 * 1024 * 1024), { transport: mock.transport }),
    /at most 25 MB/i,
  )
  await assert.rejects(
    uploadChatMedia(CONV_ID, makeFile('page.html', 'text/html', 128), { transport: mock.transport }),
    /not supported/i,
  )
  assert.equal(mock.calls.length, beforeRejects)

  // 6. signExternalMediaUrl forwards chatMessageId + ttlSeconds for View-Once URL resolution
  let seenOpts: unknown = null
  setExternalMediaSignerForTest(async (src, opts) => {
    seenOpts = opts
    return { url: `${src}?vo=1`, expiresIn: 120 }
  })
  try {
    const signed = await signExternalMediaUrl(vidRes.path, { chatMessageId: MSG_ID, ttlSeconds: 120 })
    assert.equal(signed?.url, `${vidRes.path}?vo=1`)
    assert.deepEqual(seenOpts, { chatMessageId: MSG_ID, ttlSeconds: 120 })
  } finally {
    setExternalMediaSignerForTest(undefined)
  }
})

test('Pass 7 / executable P6-09 concurrency check: clearSignedMediaSession discards in-flight signing results across account switches', async () => {
  clearSignedMediaSession()
  const staleB2 = `${B2_ENDPOINT}/campus-reels-private/posts/college/${UID}/stale-inflight.mp4`
  let releaseInFlight!: (val: { url: string; expiresIn: number } | null) => void
  let callIndex = 0

  setExternalMediaSignerForTest(source => {
    callIndex += 1
    if (callIndex === 1) {
      return new Promise(resolve => { releaseInFlight = resolve })
    }
    return Promise.resolve({ url: `${source}?fresh=2`, expiresIn: 900 })
  })

  try {
    // 1. User A starts signing request (remains in flight)
    const inflightPromise = resolveSignedMediaList([staleB2])
    await new Promise(r => setTimeout(r, 10))
    assert.equal(callIndex, 1)

    // 2. Session switches / clears while User A's signer is still in flight
    clearSignedMediaSession()

    // 3. Stale User A signer resolves AFTER clearSignedMediaSession()
    releaseInFlight({ url: `${staleB2}?userA_secret=1`, expiresIn: 900 })
    await inflightPromise

    // 4. Stale User A URL MUST NOT enter the new session's store
    assert.equal(peekSignedMediaUrl(staleB2), null)

    // 5. Fresh request after clear authorizes under the new session cleanly
    const fresh = await resolveSignedMediaList([staleB2])
    assert.equal(fresh.urls[0], `${staleB2}?fresh=2`)
    assert.equal(peekSignedMediaUrl(staleB2), `${staleB2}?fresh=2`)
  } finally {
    setExternalMediaSignerForTest(undefined)
    clearSignedMediaSession()
  }
})
