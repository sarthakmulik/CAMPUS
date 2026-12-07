import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'

import { createGetImageKitAuthHandler } from '../functions/get-imagekit-auth/handler.ts'
import { createGetB2UploadUrlHandler } from '../functions/get-b2-upload-url/handler.ts'
import { createGetMediaUrlHandler, defaultPostLookup } from '../functions/get-media-url/handler.ts'
import { presignB2Url, signImageKitDeliveryUrl, signImageKitUploadJwt } from '../functions/_shared/mediaCrypto.ts'
import { RateLimiter, verifySupabaseCaller } from '../functions/_shared/mediaSecurity.ts'

const USER_A = '11111111-1111-4111-8111-111111111111'
const USER_B = '22222222-2222-4222-8222-222222222222'
const POST_COLLEGE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const POST_OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const BASE_ENV: Record<string, string> = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_ANON_KEY: 'anon-test-key',
  IMAGEKIT_PRIVATE_KEY: 'private_secret_do_not_leak',
  IMAGEKIT_PUBLIC_KEY: 'public_test_key_123',
  IMAGEKIT_URL_ENDPOINT: 'https://ik.imagekit.io/campustest',
  B2_ENDPOINT: 's3.us-west-004.backblazeb2.com',
  B2_REGION: 'us-west-004',
  B2_KEY_ID: '004testkeyid',
  B2_APPLICATION_KEY: 'b2_secret_app_key_do_not_leak',
  B2_PRIVATE_BUCKET_NAME: 'campus-reels-private',
}

const makeEnv = (overrides: Record<string, string | undefined> = {}) => {
  const merged: Record<string, string | undefined> = { ...BASE_ENV, ...overrides }
  return (key: string) => merged[key]
}

const makeVerifier = (userId: string | null) => async () =>
  userId ? { id: userId, jwt: `jwt-${userId}`, apikey: 'anon-test-key' } : null

function decodeJwtParts(token: string) {
  const [h, p, s] = token.split('.')
  const b64 = (v: string) => Buffer.from(v.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
  return {
    header: JSON.parse(b64(h)) as Record<string, unknown>,
    payload: JSON.parse(b64(p)) as Record<string, unknown>,
    signingInput: `${h}.${p}`,
    signatureB64Url: s,
  }
}

function assertNoSecretsLeaked(rawText: string) {
  assert.equal(rawText.includes(BASE_ENV.IMAGEKIT_PRIVATE_KEY), false, 'IMAGEKIT_PRIVATE_KEY leaked!')
  assert.equal(rawText.includes(BASE_ENV.B2_APPLICATION_KEY), false, 'B2_APPLICATION_KEY leaked!')
  assert.equal(rawText.includes(BASE_ENV.B2_KEY_ID), false, 'B2_KEY_ID should not appear in auth/public response metadata unless inside SigV4 credential query!')
}

// ---------------------------------------------------------------------------
// 1. Auth verification & HTTP method guards
// ---------------------------------------------------------------------------

test('verifySupabaseCaller rejects missing, malformed, and anon/invalid tokens', async () => {
  const origFetch = globalThis.fetch
  try {
    globalThis.fetch = (async () => new Response('{"error":"invalid jwt"}', { status: 401 })) as typeof fetch
    const env = makeEnv()

    assert.equal(await verifySupabaseCaller(new Request('https://x', { method: 'POST' }), env), null)
    assert.equal(
      await verifySupabaseCaller(new Request('https://x', {
        method: 'POST',
        headers: { Authorization: 'Basic abc' },
      }), env),
      null,
    )
    assert.equal(
      await verifySupabaseCaller(new Request('https://x', {
        method: 'POST',
        headers: { Authorization: 'Bearer fake-anon-jwt' },
      }), env),
      null,
    )
  } finally {
    globalThis.fetch = origFetch
  }
})

test('all three endpoints reject unauthenticated requests with 401 and handle OPTIONS/GET properly', async () => {
  const env = makeEnv()
  const verifyAuth = makeVerifier(null)
  const h1 = createGetImageKitAuthHandler({ env, verifyAuth })
  const h2 = createGetB2UploadUrlHandler({ env, verifyAuth })
  const h3 = createGetMediaUrlHandler({ env, verifyAuth })

  for (const h of [h1, h2, h3]) {
    const opt = await h(new Request('https://edge.local', { method: 'OPTIONS' }))
    assert.equal(opt.status, 200)

    const getRes = await h(new Request('https://edge.local', { method: 'GET' }))
    assert.equal(getRes.status, 405)

    const unauth = await h(new Request('https://edge.local', {
      method: 'POST',
      body: JSON.stringify({}),
    }))
    assert.equal(unauth.status, 401)
    assert.equal(unauth.headers.get('cache-control'), 'no-store, private, max-age=0')
  }
})

// ---------------------------------------------------------------------------
// 2. get-imagekit-auth: Upload API v2 cryptographic binding & validation
// ---------------------------------------------------------------------------

test('get-imagekit-auth enforces MIME, size, avatar audience, and missing secrets', async () => {
  const env = makeEnv()
  const handler = createGetImageKitAuthHandler({ env, verifyAuth: makeVerifier(USER_A) })

  const badJson = await handler(new Request('https://edge.local', { method: 'POST', body: 'not-json' }))
  assert.equal(badJson.status, 400)

  const badMime = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ contentType: 'image/svg+xml', fileSize: 2048 }),
  }))
  assert.equal(badMime.status, 415)

  const scriptMime = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ contentType: 'text/html', fileSize: 1024 }),
  }))
  assert.equal(scriptMime.status, 415)

  const zeroSize = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ contentType: 'image/webp', fileSize: 0 }),
  }))
  assert.equal(zeroSize.status, 400)

  const tooBig = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ contentType: 'image/jpeg', fileSize: 20 * 1024 * 1024 }),
  }))
  assert.equal(tooBig.status, 413)

  const avatarCollege = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ purpose: 'avatar', audience: 'college', contentType: 'image/webp', fileSize: 100_000 }),
  }))
  assert.equal(avatarCollege.status, 400)

  const missingSecretHandler = createGetImageKitAuthHandler({
    env: makeEnv({ IMAGEKIT_PRIVATE_KEY: '' }),
    verifyAuth: makeVerifier(USER_A),
  })
  const misconf = await missingSecretHandler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ contentType: 'image/webp', fileSize: 1024 }),
  }))
  assert.equal(misconf.status, 500)
  const misconfText = await misconf.text()
  assert.equal(misconfText.includes('IMAGEKIT_PRIVATE_KEY'), false)
})

test('get-imagekit-auth cryptographically binds isPrivateFile and folder in HS256 Upload API v2 JWT and ignores client spoofing', async () => {
  const fixedNow = 1_795_000_000_000
  const env = makeEnv()
  const handler = createGetImageKitAuthHandler({
    env,
    verifyAuth: makeVerifier(USER_A),
    nowMs: () => fixedNow,
    randomUuid: () => 'aaaaaaaa-0000-4000-8000-000000000001',
  })

  // Malicious client tries to inject folder, isPrivateFile: false, and someone else's userId
  const res = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({
      purpose: 'post',
      audience: 'college',
      contentType: 'image/webp',
      fileSize: 450_000,
      userId: USER_B,
      folder: '/campus/public/hacked',
      isPrivateFile: false,
    }),
  }))
  assert.equal(res.status, 200)
  const raw = await res.text()
  assert.equal(raw.includes(BASE_ENV.IMAGEKIT_PRIVATE_KEY), false)
  assertNoSecretsLeaked(raw)

  const data = JSON.parse(raw) as Record<string, unknown>
  assert.equal(data.apiVersion, 'v2')
  assert.equal(data.isPrivateFile, true)
  assert.equal(data.folder, `/campus/restricted/posts/${USER_A}`)
  assert.equal(data.fileName, 'post-aaaaaaaa-0000-4000-8000-000000000001.webp')
  assert.equal(data.canonicalUrl, `https://ik.imagekit.io/campustest/campus/restricted/posts/${USER_A}/post-aaaaaaaa-0000-4000-8000-000000000001.webp`)

  // Verify HS256 JWT signature & claims independently
  const { header, payload, signingInput, signatureB64Url } = decodeJwtParts(String(data.token))
  assert.equal(header.alg, 'HS256')
  assert.equal(header.kid, BASE_ENV.IMAGEKIT_PUBLIC_KEY)
  assert.equal(payload.isPrivateFile, 'true')
  assert.equal(payload.folder, `/campus/restricted/posts/${USER_A}`)
  assert.equal(payload.useUniqueFileName, 'false')
  assert.equal(payload.iat, 1_795_000_000)
  assert.equal(payload.exp, 1_795_000_300)

  const expectedSig = createHmac('sha256', BASE_ENV.IMAGEKIT_PRIVATE_KEY)
    .update(signingInput)
    .digest('base64url')
  assert.equal(signatureB64Url, expectedSig)

  // Also test public image upload token
  const pubRes = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({
      purpose: 'avatar',
      audience: 'public',
      contentType: 'image/jpeg',
      fileSize: 80_000,
    }),
  }))
  assert.equal(pubRes.status, 200)
  const pub = JSON.parse(await pubRes.text()) as Record<string, unknown>
  assert.equal(pub.isPrivateFile, false)
  assert.equal(pub.folder, `/campus/public/avatars/${USER_A}`)
})

// ---------------------------------------------------------------------------
// 3. get-b2-upload-url: MIME, size, safe keys, bucket isolation, SigV4 PUT
// ---------------------------------------------------------------------------

test('get-b2-upload-url validates MIME, file size, traversal filenames, and audience bucket isolation', async () => {
  const fixedNow = 1_795_000_000_000
  const env = makeEnv()
  const handler = createGetB2UploadUrlHandler({
    env,
    verifyAuth: makeVerifier(USER_A),
    nowMs: () => fixedNow,
    randomUuid: () => 'bbbbbbbb-0000-4000-8000-000000000002',
  })

  const badMime = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ fileName: 'clip.jpg', contentType: 'image/jpeg', fileSize: 1000 }),
  }))
  assert.equal(badMime.status, 415)

  const htmlUpload = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ fileName: 'xss.html', contentType: 'text/html', fileSize: 100 }),
  }))
  assert.equal(htmlUpload.status, 415)

  const oversize = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ fileName: 'huge.mp4', contentType: 'video/mp4', fileSize: 55 * 1024 * 1024 }),
  }))
  assert.equal(oversize.status, 413)

  // College video uploads to single private bucket (`isPrivate: true`), sanitizing client spoofs
  const collegeRes = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({
      fileName: '../../etc/passwd/../../../hijack.mp4',
      contentType: 'video/mp4',
      fileSize: 12_000_000,
      audience: 'college',
      userId: USER_B,
      objectKey: 'posts/public/hijacked.mp4',
    }),
  }))
  assert.equal(collegeRes.status, 200)
  const collegeRaw = await collegeRes.text()
  assert.equal(collegeRaw.includes(BASE_ENV.B2_APPLICATION_KEY), false)
  const college = JSON.parse(collegeRaw) as Record<string, unknown>

  assert.equal(college.bucket, 'campus-reels-private')
  assert.equal(college.isPrivate, true)
  assert.equal(college.objectKey, `posts/college/${USER_A}/bbbbbbbb-0000-4000-8000-000000000002.mp4`)
  assert.equal(college.expiresIn, 300)
  assert.equal(college.mediaUrl, `https://s3.us-west-004.backblazeb2.com/campus-reels-private/posts/college/${USER_A}/bbbbbbbb-0000-4000-8000-000000000002.mp4`)

  const putUrl = new URL(String(college.uploadUrl))
  assert.equal(putUrl.origin, 'https://s3.us-west-004.backblazeb2.com')
  assert.equal(putUrl.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256')
  assert.equal(putUrl.searchParams.get('X-Amz-Expires'), '300')
  assert.equal(putUrl.searchParams.get('X-Amz-SignedHeaders'), 'content-type;host')
  assert.match(putUrl.searchParams.get('X-Amz-Signature') ?? '', /^[0-9a-f]{64}$/)

  // Public video ALSO lands in the single private bucket with `posts/public/...` organizational prefix and `isPrivate: true`
  const pubRes = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({
      fileName: 'reel.mp4',
      contentType: 'video/mp4',
      fileSize: 8_000_000,
      audience: 'public',
    }),
  }))
  assert.equal(pubRes.status, 200)
  const pub = JSON.parse(await pubRes.text()) as Record<string, unknown>
  assert.equal(pub.bucket, 'campus-reels-private')
  assert.equal(pub.isPrivate, true)
  assert.equal(pub.objectKey, `posts/public/${USER_A}/bbbbbbbb-0000-4000-8000-000000000002.mp4`)
  assert.equal(pub.mediaUrl, `https://s3.us-west-004.backblazeb2.com/campus-reels-private/posts/public/${USER_A}/bbbbbbbb-0000-4000-8000-000000000002.mp4`)

  // Even if legacy B2_PUBLIC_* vars are set in an environment, single-bucket architecture ignores them
  const ignoredLegacyHandler = createGetB2UploadUrlHandler({
    env: makeEnv({ B2_PUBLIC_BUCKET_NAME: 'ignored-public-bucket', B2_PUBLIC_CDN_URL: 'https://ignored.cdn.test' }),
    verifyAuth: makeVerifier(USER_A),
    randomUuid: () => 'bbbbbbbb-0000-4000-8000-000000000003',
  })
  const ignoredRes = await ignoredLegacyHandler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ fileName: 'reel.mp4', contentType: 'video/mp4', fileSize: 1024, audience: 'public' }),
  }))
  assert.equal(ignoredRes.status, 200)
  const ignored = JSON.parse(await ignoredRes.text()) as Record<string, unknown>
  assert.equal(ignored.bucket, 'campus-reels-private')
  assert.equal(ignored.isPrivate, true)
  assert.equal(ignored.mediaUrl, `https://s3.us-west-004.backblazeb2.com/campus-reels-private/posts/public/${USER_A}/bbbbbbbb-0000-4000-8000-000000000003.mp4`)
})

// ---------------------------------------------------------------------------
// 4. get-media-url: Authorization, college mismatch, thumbnail parity, crypto signing
// ---------------------------------------------------------------------------

test('signImageKitDeliveryUrl matches exact ImageKit HMAC-SHA1 specification', async () => {
  const signed = await signImageKitDeliveryUrl({
    urlEndpoint: 'https://ik.imagekit.io/campustest/',
    relativePath: `/campus/restricted/thumbs/${USER_A}/thumb-1.webp`,
    privateKey: BASE_ENV.IMAGEKIT_PRIVATE_KEY,
    ttlSeconds: 900,
    nowSeconds: 1_795_000_000,
  })
  assert.equal(signed.expiresAt, 1_795_000_900)
  const expectedSig = createHmac('sha1', BASE_ENV.IMAGEKIT_PRIVATE_KEY)
    .update(`campus/restricted/thumbs/${USER_A}/thumb-1.webp1795000900`)
    .digest('hex')
  assert.equal(
    signed.url,
    `https://ik.imagekit.io/campustest/campus/restricted/thumbs/${USER_A}/thumb-1.webp?ik-t=1795000900&ik-s=${expectedSig}`,
  )
})

test('get-media-url authorizes same-college & owners, denies college mismatches/unpublished with uniform 404, prevents postId spoofing and open signing', async () => {
  const env = makeEnv()
  const restrictedImg = `https://ik.imagekit.io/campustest/campus/restricted/posts/${USER_A}/post-1.webp`
  const restrictedThumb = `https://ik.imagekit.io/campustest/campus/restricted/thumbs/${USER_A}/thumb-1.webp`
  const restrictedVideo = `https://s3.us-west-004.backblazeb2.com/campus-reels-private/posts/college/${USER_A}/reel-1.mp4`
  const publicImg = `https://ik.imagekit.io/campustest/campus/public/posts/${USER_A}/public-1.webp`

  // Simulated caller-scoped RLS: only USER_A and same-college callers see POST_COLLEGE.
  const lookupForUser = (allowedUsers: Set<string>) =>
    async ({ caller, canonicalUrl, postId }: { caller: { id: string }; canonicalUrl: string; postId: string | null }) => {
      if (!allowedUsers.has(caller.id)) return null
      if (postId && postId !== POST_COLLEGE) return null
      if (canonicalUrl === restrictedImg) return { id: POST_COLLEGE, media_urls: [restrictedImg] }
      if (canonicalUrl === restrictedVideo || canonicalUrl === restrictedThumb) {
        return { id: POST_COLLEGE, media_urls: [restrictedVideo], thumbnail_url: restrictedThumb }
      }
      return null
    }

  const sameCollegeUser = USER_B
  const outsiderUser = '33333333-3333-4333-8333-333333333333'
  const authorizedSet = new Set([USER_A, sameCollegeUser])

  // 1) Same-college user reads restricted photo, video, and thumbnail cleanly
  const sameCollegeHandler = createGetMediaUrlHandler({
    env,
    verifyAuth: makeVerifier(sameCollegeUser),
    lookupPost: lookupForUser(authorizedSet),
    nowMs: () => 1_795_000_000_000,
  })

  const imgRes = await sameCollegeHandler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ mediaUrl: restrictedImg, postId: POST_COLLEGE, transform: { width: 720, quality: 80 } }),
  }))
  assert.equal(imgRes.status, 200)
  assert.equal(imgRes.headers.get('cache-control'), 'no-store, private, max-age=0')
  assert.equal(imgRes.headers.get('vary'), 'Origin, Authorization')
  const imgData = JSON.parse(await imgRes.text()) as { provider: string; url: string; expiresIn: number }
  assert.equal(imgData.provider, 'imagekit')
  assert.equal(imgData.expiresIn, 900)
  assert.match(imgData.url, /\/tr:w-720,q-80\/campus\/restricted\/posts\/.*\?ik-t=1795000900&ik-s=[0-9a-f]{40}$/)

  const thumbRes = await sameCollegeHandler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ mediaUrl: restrictedThumb, postId: POST_COLLEGE }),
  }))
  assert.equal(thumbRes.status, 200)

  const vidRes = await sameCollegeHandler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ mediaUrl: restrictedVideo, postId: POST_COLLEGE }),
  }))
  assert.equal(vidRes.status, 200)
  const vidData = JSON.parse(await vidRes.text()) as { provider: string; url: string; expiresIn: number }
  assert.equal(vidData.provider, 'b2')
  const signedVidUrl = new URL(vidData.url)
  assert.equal(signedVidUrl.searchParams.get('X-Amz-Expires'), '900')
  assert.equal(signedVidUrl.searchParams.get('X-Amz-SignedHeaders'), 'host')

  // 2) College mismatch / outsider gets UNIFORM 404 on image, thumbnail, AND video
  const outsiderHandler = createGetMediaUrlHandler({
    env,
    verifyAuth: makeVerifier(outsiderUser),
    lookupPost: lookupForUser(authorizedSet),
  })
  const outsiderBodies: string[] = []
  for (const url of [restrictedImg, restrictedThumb, restrictedVideo, `${restrictedImg}-nonexistent.webp`]) {
    const deny = await outsiderHandler(new Request('https://edge.local', {
      method: 'POST',
      body: JSON.stringify({ mediaUrl: url }),
    }))
    assert.equal(deny.status, 404)
    outsiderBodies.push(await deny.text())
  }
  // Identical response body for restricted-college asset vs truly non-existent asset => zero existence leak
  assert.deepEqual(new Set(outsiderBodies).size, 1)

  // 3) postId spoofing blocked (outsider tries passing their own public POST_OTHER with victim's restricted URL)
  const spoofAttempt = await outsiderHandler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ mediaUrl: restrictedVideo, postId: POST_OTHER }),
  }))
  assert.equal(spoofAttempt.status, 404)

  // 4) ImageKit draft preview works without postId for owner, whereas B2 ALWAYS requires an active DB row
  //    (prevents deleted/unpublished B2 videos from obtaining fresh signed URLs even by the author).
  const ownerDraftHandler = createGetMediaUrlHandler({
    env,
    verifyAuth: makeVerifier(USER_A),
    lookupPost: async () => null,
  })
  const ownerImgDraft = await ownerDraftHandler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ mediaUrl: restrictedImg }),
  }))
  assert.equal(ownerImgDraft.status, 200)

  const deletedOrDraftB2 = await ownerDraftHandler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ mediaUrl: restrictedVideo }),
  }))
  assert.equal(deletedOrDraftB2.status, 404)

  const outsiderDraft = await outsiderHandler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ mediaUrl: restrictedImg }),
  }))
  assert.equal(outsiderDraft.status, 404)

  // 5) Refuse open signing, arbitrary B2 object keys, path traversal, and unknown third-party hosts
  const openSignRefuse = await ownerDraftHandler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ mediaUrl: publicImg }),
  }))
  assert.equal(openSignRefuse.status, 404)

  const arbitraryB2Refuse = await sameCollegeHandler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ mediaUrl: 'https://s3.us-west-004.backblazeb2.com/campus-reels-private/backups/db.sql' }),
  }))
  assert.equal(arbitraryB2Refuse.status, 404)

  const wrongBucketRefuse = await sameCollegeHandler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ mediaUrl: `https://s3.us-west-004.backblazeb2.com/wrong-bucket/posts/public/${USER_A}/clip.mp4` }),
  }))
  assert.equal(wrongBucketRefuse.status, 404)

  const traversalRefuse = await ownerDraftHandler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ mediaUrl: `https://ik.imagekit.io/campustest/campus/restricted/posts/${USER_A}/../secret.webp` }),
  }))
  assert.equal(traversalRefuse.status, 400)

  const thirdPartyRefuse = await ownerDraftHandler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ mediaUrl: 'https://evil.example.com/secret.mp4' }),
  }))
  assert.equal(thirdPartyRefuse.status, 404)
})

test('defaultPostLookup degrades gracefully if migration 0081 / 0080 is not yet applied', async () => {
  const origFetch = globalThis.fetch
  const calls: string[] = []
  const restrictedVideo = `https://s3.us-west-004.backblazeb2.com/campus-reels-private/posts/college/${USER_A}/reel-1.mp4`
  try {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      if (url.includes('/rpc/authorize_media_access')) {
        return new Response(JSON.stringify({ code: 'PGRST202', message: 'Could not find the function' }), { status: 404 })
      }
      if (url.includes('thumbnail_url')) {
        return new Response(JSON.stringify({ code: '42703', message: 'column posts.thumbnail_url does not exist' }), { status: 400 })
      }
      return new Response(JSON.stringify([{ id: POST_COLLEGE, media_urls: [restrictedVideo] }]), { status: 200 })
    }) as typeof fetch

    const row = await defaultPostLookup({
      caller: { role: 'authenticated', id: USER_A, jwt: 'jwt', apikey: 'anon' },
      env: makeEnv(),
      canonicalUrl: restrictedVideo,
      postId: POST_COLLEGE,
    })
    assert.equal(calls.length, 3)
    assert.equal(row?.id, POST_COLLEGE)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('rate limiting enforces 429 on bursts and upload JWT stays within 3600s ImageKit ceiling', async () => {
  const env = makeEnv({ IMAGEKIT_RATE_LIMIT_PER_MIN: '5' })
  const limiter = new RateLimiter()
  const handler = createGetImageKitAuthHandler({
    env,
    verifyAuth: makeVerifier(USER_A),
    rateLimiter: limiter,
    nowMs: () => 1_795_000_000_000,
  })
  for (let i = 0; i < 5; i++) {
    const ok = await handler(new Request('https://edge.local', {
      method: 'POST',
      body: JSON.stringify({ contentType: 'image/webp', fileSize: 1024 }),
    }))
    assert.equal(ok.status, 200)
  }
  const throttled = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ contentType: 'image/webp', fileSize: 1024 }),
  }))
  assert.equal(throttled.status, 429)

  // Verify TTL cap in signImageKitUploadJwt never exceeds 3600s
  const capped = await signImageKitUploadJwt({
    privateKey: BASE_ENV.IMAGEKIT_PRIVATE_KEY,
    publicKey: BASE_ENV.IMAGEKIT_PUBLIC_KEY,
    fileName: 'a.webp',
    folder: `/campus/public/posts/${USER_A}`,
    isPrivateFile: false,
    ttlSeconds: 99_999,
    nowSeconds: 1_795_000_000,
  })
  assert.equal(capped.exp - capped.iat, 3600)
})

test('presignB2Url computes exact AWS SigV4 signature and enforces PUT Content-Type & expiry timestamps', async () => {
  const fixedNowMs = Date.UTC(2026, 10, 28, 16, 0, 0) // 20261128T160000Z
  const signed = await presignB2Url({
    method: 'PUT',
    endpoint: BASE_ENV.B2_ENDPOINT,
    region: BASE_ENV.B2_REGION,
    accessKeyId: BASE_ENV.B2_KEY_ID,
    secretAccessKey: BASE_ENV.B2_APPLICATION_KEY,
    bucket: BASE_ENV.B2_PRIVATE_BUCKET_NAME,
    objectKey: `posts/college/${USER_A}/clip-1.mp4`,
    expiresInSeconds: 300,
    contentType: 'video/mp4',
    nowMs: fixedNowMs,
  })

  const u = new URL(signed.url)
  assert.equal(u.searchParams.get('X-Amz-Date'), '20261128T160000Z')
  assert.equal(u.searchParams.get('X-Amz-Expires'), '300')
  assert.equal(signed.expiresAt, Math.floor(fixedNowMs / 1000) + 300)

  // Independently verify AWS SigV4 canonical signature calculation
  const scope = `20261128/${BASE_ENV.B2_REGION}/s3/aws4_request`
  const sortedParams = [...u.searchParams.entries()]
    .filter(([k]) => k !== 'X-Amz-Signature')
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&')
  const canonicalRequest = [
    'PUT',
    `/${BASE_ENV.B2_PRIVATE_BUCKET_NAME}/posts/college/${USER_A}/clip-1.mp4`,
    sortedParams,
    `content-type:video/mp4\nhost:${BASE_ENV.B2_ENDPOINT}\n`,
    'content-type;host',
    'UNSIGNED-PAYLOAD',
  ].join('\n')
  const canonHash = createHmac('sha256', '') // only need sha256 hash below
  void canonHash
  const { createHash } = await import('node:crypto')
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    '20261128T160000Z',
    scope,
    createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n')
  const kDate = createHmac('sha256', `AWS4${BASE_ENV.B2_APPLICATION_KEY}`).update('20261128').digest()
  const kRegion = createHmac('sha256', kDate).update(BASE_ENV.B2_REGION).digest()
  const kService = createHmac('sha256', kRegion).update('s3').digest()
  const kSigning = createHmac('sha256', kService).update('aws4_request').digest()
  const expectedSig = createHmac('sha256', kSigning).update(stringToSign).digest('hex')
  assert.equal(u.searchParams.get('X-Amz-Signature'), expectedSig)
})

test('get-media-url denies unpublished restricted posts even if author passes postId', async () => {
  const origFetch = globalThis.fetch
  const restrictedVideo = `https://s3.us-west-004.backblazeb2.com/campus-reels-private/posts/college/${USER_A}/hidden.mp4`
  try {
    // Simulate authorize_media_access returning false (deleted/unpublished/blocked/cross-college)
    globalThis.fetch = (async () => new Response('false', { status: 200 })) as typeof fetch
    const handler = createGetMediaUrlHandler({
      env: makeEnv(),
      verifyAuth: makeVerifier(USER_A),
    })
    const res = await handler(new Request('https://edge.local', {
      method: 'POST',
      body: JSON.stringify({ mediaUrl: restrictedVideo, postId: POST_COLLEGE }),
    }))
    assert.equal(res.status, 404)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('get-media-url single private B2 bucket allows anon for genuinely public DB posts and blocks anon from college/ImageKit/spoofs', async () => {
  const origFetch = globalThis.fetch
  const publicVideoInPrivateBucket = `https://s3.us-west-004.backblazeb2.com/campus-reels-private/posts/public/${USER_A}/open-reel.mp4`
  const collegeVideo = `https://s3.us-west-004.backblazeb2.com/campus-reels-private/posts/college/${USER_A}/campus-reel.mp4`
  const restrictedIk = `https://ik.imagekit.io/campustest/campus/restricted/posts/${USER_A}/secret.webp`

  try {
    // Default verifier uses verifyMediaViewer (real auth/anon verification)
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/auth/v1/user')) {
        return new Response('unauthorized', { status: 401 })
      }
      if (url.includes('/rpc/authorize_media_access')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { p_canonical_url?: string }
        const allowed = body.p_canonical_url === publicVideoInPrivateBucket
        return new Response(JSON.stringify(allowed), { status: 200 })
      }
      return new Response('[]', { status: 200 })
    }) as typeof fetch

    const handler = createGetMediaUrlHandler({
      env: makeEnv(),
      nowMs: () => 1_795_000_000_000,
    })

    // 1) Missing apikey + missing token -> 401
    const noAuth = await handler(new Request('https://edge.local', {
      method: 'POST',
      body: JSON.stringify({ mediaUrl: publicVideoInPrivateBucket }),
    }))
    assert.equal(noAuth.status, 401)

    // 2) Tampered non-anon bearer token NEVER downgrades to anon -> 401
    const badJwt = await handler(new Request('https://edge.local', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tampered.jwt.token',
        apikey: BASE_ENV.SUPABASE_ANON_KEY,
      },
      body: JSON.stringify({ mediaUrl: publicVideoInPrivateBucket }),
    }))
    assert.equal(badJwt.status, 401)

    // 3) Verified anon visitor requesting genuinely public post in private bucket -> 200 presigned B2 GET URL
    const anonPublic = await handler(new Request('https://edge.local', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${BASE_ENV.SUPABASE_ANON_KEY}`,
        apikey: BASE_ENV.SUPABASE_ANON_KEY,
      },
      body: JSON.stringify({ mediaUrl: publicVideoInPrivateBucket, postId: POST_OTHER }),
    }))
    assert.equal(anonPublic.status, 200)
    const anonData = JSON.parse(await anonPublic.text()) as { provider: string; url: string; expiresIn: number }
    assert.equal(anonData.provider, 'b2')
    const signedUrl = new URL(anonData.url)
    assert.equal(signedUrl.pathname, `/campus-reels-private/posts/public/${USER_A}/open-reel.mp4`)
    assert.ok(signedUrl.searchParams.get('X-Amz-Signature'))

    // 4) Verified anon visitor requesting college-only video -> 404
    const anonCollege = await handler(new Request('https://edge.local', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${BASE_ENV.SUPABASE_ANON_KEY}`,
        apikey: BASE_ENV.SUPABASE_ANON_KEY,
      },
      body: JSON.stringify({ mediaUrl: collegeVideo, postId: POST_COLLEGE }),
    }))
    assert.equal(anonCollege.status, 404)

    // 5) Verified anon visitor requesting restricted ImageKit asset -> 404 (anon never allowed)
    const anonIk = await handler(new Request('https://edge.local', {
      method: 'POST',
      headers: {
        apikey: BASE_ENV.SUPABASE_ANON_KEY,
      },
      body: JSON.stringify({ mediaUrl: restrictedIk }),
    }))
    assert.equal(anonIk.status, 404)
  } finally {
    globalThis.fetch = origFetch
  }
})

// ---------------------------------------------------------------------------
// 3. Chat hybrid media auth & signing (ImageKit images + B2 videos/audio/docs)
// ---------------------------------------------------------------------------

test('get-imagekit-auth & get-b2-upload-url validate conversation membership and lock chat files private', async () => {
  const CONV_OK = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const CONV_OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const env = makeEnv()

  const verifyConversation = async (caller: { id: string }, _env: unknown, convId: string) =>
    caller.id === USER_A && convId === CONV_OK

  const ikHandler = createGetImageKitAuthHandler({
    env,
    verifyAuth: makeVerifier(USER_A),
    verifyConversation,
    randomUuid: () => '99999999-9999-4999-8999-999999999999',
  })

  const b2Handler = createGetB2UploadUrlHandler({
    env,
    verifyAuth: makeVerifier(USER_A),
    verifyConversation,
    randomUuid: () => '88888888-8888-4888-8888-888888888888',
  })

  // Missing/bad conversationId -> 400
  const ikNoConv = await ikHandler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ purpose: 'chat', contentType: 'image/webp', fileSize: 2048 }),
  }))
  assert.equal(ikNoConv.status, 400)

  // Non-member conversation -> 403
  const ikForbidden = await ikHandler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ purpose: 'chat', conversationId: CONV_OTHER, contentType: 'image/webp', fileSize: 2048 }),
  }))
  assert.equal(ikForbidden.status, 403)

  // Valid member chat photo: ALWAYS forced isPrivateFile=true & `/campus/restricted/chat/<conv>` even if client passes audience='public'
  const ikOk = await ikHandler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({
      purpose: 'chat',
      audience: 'public',
      conversationId: CONV_OK,
      contentType: 'image/webp',
      fileSize: 4096,
      fileName: 'photo.webp',
    }),
  }))
  assert.equal(ikOk.status, 200)
  const ikBody = JSON.parse(await ikOk.text()) as {
    folder: string
    fileName: string
    isPrivateFile: boolean
    audience: string
    canonicalUrl: string
    token: string
  }
  assert.equal(ikBody.isPrivateFile, true)
  assert.equal(ikBody.audience, 'college')
  assert.equal(ikBody.folder, `/campus/restricted/chat/${CONV_OK}`)
  assert.equal(ikBody.fileName, `${USER_A}-99999999-9999-4999-8999-999999999999.webp`)
  assert.equal(ikBody.canonicalUrl, `${BASE_ENV.IMAGEKIT_URL_ENDPOINT}/campus/restricted/chat/${CONV_OK}/${ikBody.fileName}`)
  const jwt = decodeJwtParts(ikBody.token)
  assert.equal(jwt.payload.isPrivateFile, 'true')
  assert.equal(jwt.payload.folder, `/campus/restricted/chat/${CONV_OK}`)

  // B2 chat: rejects non-member (403), rejects HTML/SVG (415), enforces 25 MB chat cap (413), accepts video + voice audio (with ;codecs)
  const b2Forbidden = await b2Handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({
      purpose: 'chat',
      conversationId: CONV_OTHER,
      fileName: 'clip.mp4',
      contentType: 'video/mp4',
      fileSize: 4096,
    }),
  }))
  assert.equal(b2Forbidden.status, 403)

  const b2BadMime = await b2Handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({
      purpose: 'chat',
      conversationId: CONV_OK,
      fileName: 'xss.html',
      contentType: 'text/html',
      fileSize: 512,
    }),
  }))
  assert.equal(b2BadMime.status, 415)

  const b2TooBig = await b2Handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({
      purpose: 'chat',
      conversationId: CONV_OK,
      fileName: 'huge.mp4',
      contentType: 'video/mp4',
      fileSize: 30 * 1024 * 1024,
    }),
  }))
  assert.equal(b2TooBig.status, 413)

  const b2VideoOk = await b2Handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({
      purpose: 'chat',
      conversationId: CONV_OK,
      fileName: 'clip.mp4',
      contentType: 'video/mp4',
      fileSize: 1024 * 1024,
    }),
  }))
  assert.equal(b2VideoOk.status, 200)
  const b2VideoBody = JSON.parse(await b2VideoOk.text()) as { objectKey: string; isPrivate: boolean; mediaUrl: string }
  assert.equal(b2VideoBody.isPrivate, true)
  assert.equal(b2VideoBody.objectKey, `chat/${CONV_OK}/${USER_A}-88888888-8888-4888-8888-888888888888.mp4`)

  const b2VoiceOk = await b2Handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({
      purpose: 'chat',
      conversationId: CONV_OK,
      fileName: 'voice.webm',
      contentType: 'audio/webm;codecs=opus',
      fileSize: 8192,
    }),
  }))
  assert.equal(b2VoiceOk.status, 200)
  const b2VoiceBody = JSON.parse(await b2VoiceOk.text()) as { requiredHeaders: Record<string, string>; objectKey: string }
  assert.equal(b2VoiceBody.requiredHeaders['Content-Type'], 'audio/webm')
  assert.equal(b2VoiceBody.objectKey.endsWith('.webm'), true)
})

test('get-media-url enforces chat member auth, view-once 120s TTL cap, and blocks anon/non-members', async () => {
  const CONV_OK = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const MSG_VO = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const chatIkUrl = `${BASE_ENV.IMAGEKIT_URL_ENDPOINT}/campus/restricted/chat/${CONV_OK}/${USER_A}-1234.webp`
  const chatB2Url = `https://s3.us-west-004.backblazeb2.com/campus-reels-private/chat/${CONV_OK}/${USER_A}-5678.mp4`

  const handler = createGetMediaUrlHandler({
    env: makeEnv(),
    verifyAuth: makeVerifier(USER_B),
    lookupChatMedia: async ({ caller, canonicalUrl, messageId }) => {
      if (caller.id !== USER_B) return { allowed: false, viewOnce: false }
      if (canonicalUrl === chatB2Url && messageId === MSG_VO) {
        return { allowed: true, viewOnce: true }
      }
      if (canonicalUrl === chatIkUrl && !messageId) {
        return { allowed: true, viewOnce: false }
      }
      return { allowed: false, viewOnce: false }
    },
    nowMs: () => 1_795_000_000_000,
  })

  // Authorized member for normal chat ImageKit photo -> 200 signed ImageKit URL (900s default)
  const imgRes = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ mediaUrl: chatIkUrl }),
  }))
  assert.equal(imgRes.status, 200)
  const imgData = JSON.parse(await imgRes.text()) as { provider: string; url: string; expiresIn: number; viewOnce: boolean }
  assert.equal(imgData.provider, 'imagekit')
  assert.equal(imgData.expiresIn, 900)
  assert.equal(imgData.viewOnce, false)
  assert.ok(imgData.url.includes('ik-s='))

  // View-once chat B2 video: even if caller asks for ttlSeconds=900, server strictly caps to <=120s!
  const voRes = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ mediaUrl: chatB2Url, chatMessageId: MSG_VO, ttlSeconds: 900 }),
  }))
  assert.equal(voRes.status, 200)
  const voData = JSON.parse(await voRes.text()) as { provider: string; url: string; expiresIn: number; viewOnce: boolean }
  assert.equal(voData.provider, 'b2')
  assert.equal(voData.expiresIn, 120)
  assert.equal(voData.viewOnce, true)
  assert.ok(new URL(voData.url).searchParams.get('X-Amz-Signature'))

  // Unauthorized / missing receipt -> uniform 404
  const denied = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ mediaUrl: chatB2Url }),
  }))
  assert.equal(denied.status, 404)

  // Anonymous visitor can NEVER access any chat ImageKit or chat B2 URL -> 404
  const anonHandler = createGetMediaUrlHandler({
    env: makeEnv(),
    verifyAuth: async () => ({ role: 'anon', id: null, jwt: BASE_ENV.SUPABASE_ANON_KEY, apikey: BASE_ENV.SUPABASE_ANON_KEY }),
    lookupChatMedia: async () => ({ allowed: true, viewOnce: false }),
  })
  assert.equal((await anonHandler(new Request('https://edge.local', { method: 'POST', body: JSON.stringify({ mediaUrl: chatIkUrl }) }))).status, 404)
  assert.equal((await anonHandler(new Request('https://edge.local', { method: 'POST', body: JSON.stringify({ mediaUrl: chatB2Url }) }))).status, 404)
})

test('get-media-url supports parallel batch signing with single auth, per-item authorization, and batch bounds', async () => {
  const b2Allowed = `https://s3.us-west-004.backblazeb2.com/campus-reels-private/posts/public/${USER_A}/clip.mp4`
  const b2Denied = `https://s3.us-west-004.backblazeb2.com/campus-reels-private/posts/college/${USER_B}/hidden.mp4`
  const ikAllowed = `${BASE_ENV.IMAGEKIT_URL_ENDPOINT}/campus/restricted/thumbs/${USER_A}/poster.webp`
  let authCalls = 0

  const handler = createGetMediaUrlHandler({
    env: makeEnv(),
    verifyAuth: async () => {
      authCalls += 1
      return { id: USER_A, jwt: 'jwt-a', apikey: 'anon-test-key' }
    },
    lookupPost: async ({ canonicalUrl }) => (
      canonicalUrl === b2Denied ? null : { id: POST_COLLEGE, media_urls: [canonicalUrl] }
    ),
    nowMs: () => 1_795_000_000_000,
  })

  // Empty or oversized batch is rejected with 400
  const emptyRes = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ items: [] }),
  }))
  assert.equal(emptyRes.status, 400)
  const overRes = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({ items: Array.from({ length: 13 }, () => ({ mediaUrl: b2Allowed })) }),
  }))
  assert.equal(overRes.status, 400)

  // Mixed batch: verifies auth ONCE while failing only the unauthorized item cleanly
  authCalls = 0
  const batchRes = await handler(new Request('https://edge.local', {
    method: 'POST',
    body: JSON.stringify({
      items: [
        { mediaUrl: b2Allowed, postId: POST_COLLEGE },
        { mediaUrl: b2Denied, postId: POST_OTHER },
        { mediaUrl: ikAllowed, postId: POST_COLLEGE },
      ],
    }),
  }))
  assert.equal(batchRes.status, 200)
  assert.equal(authCalls, 1)

  const bodyText = await batchRes.text()
  assert.equal(bodyText.includes(BASE_ENV.IMAGEKIT_PRIVATE_KEY), false)
  assert.equal(bodyText.includes(BASE_ENV.B2_APPLICATION_KEY), false)
  const parsed = JSON.parse(bodyText) as {
    ok: boolean
    results: Array<{ mediaUrl: string; ok: boolean; provider?: string; url?: string; error?: string }>
  }
  assert.equal(parsed.ok, true)
  assert.equal(parsed.results.length, 3)
  assert.equal(parsed.results[0].ok, true)
  assert.equal(parsed.results[0].provider, 'b2')
  assert.ok(parsed.results[0].url?.includes('X-Amz-Signature='))
  assert.equal(parsed.results[1].ok, false)
  assert.equal(parsed.results[1].error, 'not_available')
  assert.equal(parsed.results[1].url, undefined)
  assert.equal(parsed.results[2].ok, true)
  assert.equal(parsed.results[2].provider, 'imagekit')
  assert.ok(parsed.results[2].url?.includes('ik-s='))
})

test('verifySupabaseCaller validates HS256 JWTs locally without calling /auth/v1/user and blocks bad tokens', async () => {
  const secret = 'super-secret-hs256-jwt-test-key-32-chars'
  const signHs256 = (payload: Record<string, unknown>) => {
    const enc = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url')
    const head = enc({ alg: 'HS256', typ: 'JWT' })
    const body = enc(payload)
    const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url')
    return `${head}.${body}.${sig}`
  }

  let fetchCalls = 0
  const origFetch = globalThis.fetch
  try {
    globalThis.fetch = (async () => {
      fetchCalls += 1
      return new Response('{}', { status: 401 })
    }) as typeof fetch

    const env = makeEnv({ SUPABASE_JWT_SECRET: secret })
    const now = Math.floor(Date.now() / 1000)

    const validJwt = signHs256({ sub: USER_A, role: 'authenticated', exp: now + 300 })
    const caller = await verifySupabaseCaller(new Request('https://x', {
      method: 'POST',
      headers: { Authorization: `Bearer ${validJwt}`, apikey: 'anon-test-key' },
    }), env)
    assert.deepEqual(caller, { id: USER_A, jwt: validJwt, apikey: 'anon-test-key' })
    assert.equal(fetchCalls, 0)

    // Expired token -> rejected locally without HTTP
    const expiredJwt = signHs256({ sub: USER_A, role: 'authenticated', exp: now - 60 })
    assert.equal(await verifySupabaseCaller(new Request('https://x', {
      method: 'POST',
      headers: { Authorization: `Bearer ${expiredJwt}`, apikey: 'anon-test-key' },
    }), env), null)
    assert.equal(fetchCalls, 0)

    // Wrong role (e.g. service_role / anon) -> rejected strictly
    const wrongRoleJwt = signHs256({ sub: USER_A, role: 'service_role', exp: now + 300 })
    assert.equal(await verifySupabaseCaller(new Request('https://x', {
      method: 'POST',
      headers: { Authorization: `Bearer ${wrongRoleJwt}`, apikey: 'anon-test-key' },
    }), env), null)
    assert.equal(fetchCalls, 0)
  } finally {
    globalThis.fetch = origFetch
  }
})
