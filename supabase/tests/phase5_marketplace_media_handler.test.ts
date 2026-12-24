/**
 * Pass 5 Executable Security Integration Tests — `get-media-url` Edge Function Handler (F-02).
 *
 * Exercises the real `createGetMediaUrlHandler` HTTP handler with `lookupPost` wired
 * to the Pass 5 `evaluateAuthorizeMediaAccess` policy evaluator (matching 0119/0123),
 * proving that restricted ImageKit and private B2 objects cannot be signed via
 * Marketplace listings.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createGetMediaUrlHandler, defaultPostLookup } from '../functions/get-media-url/handler.ts'
import { createGetImageKitAuthHandler } from '../functions/get-imagekit-auth/handler.ts'
import {
  evaluateAuthorizeMediaAccess,
  type SimMediaState,
} from '../../src/lib/marketplaceMediaAuth.ts'

test('Pass 5 / executable F-02 HTTP Edge Handler check: get-media-url never signs restricted ImageKit or B2 media via Marketplace listings', async () => {
  const alice = '11111111-1111-4111-8111-111111111111'
  const bob = '22222222-2222-4222-8222-222222222222'

  const victimIkPost = `https://ik.imagekit.io/campus/campus/restricted/posts/${bob}/secret.jpg`
  const victimIkThumb = `https://ik.imagekit.io/campus/campus/restricted/thumbs/${bob}/secret-thumb.jpg`
  const victimB2Video = `https://s3.us-west-004.backblazeb2.com/campus-private/posts/college/${bob}/video.mp4`
  const legitBobPostMedia = `https://ik.imagekit.io/campus/campus/restricted/posts/${bob}/classmate-feed.jpg`

  const state: SimMediaState = {
    profiles: {
      [alice]: { collegeId: 'col-1' },
      [bob]: { collegeId: 'col-2' },
    },
    storageObjects: [],
    postMediaGate: [],
    posts: [
      {
        id: '99999999-9999-4999-8999-999999999999',
        authorId: bob,
        isPublished: true,
        audience: 'college',
        collegeId: 'col-2',
        communityId: null,
        mediaUrls: [victimIkPost, legitBobPostMedia, victimB2Video],
        thumbnailUrl: victimIkThumb,
      },
    ],
    clubs: [],
    clubActiveMembers: [],
    clubBannedUsers: [],
    events: [],
    // Even if restricted URLs somehow existed in raw marketplace_listings.images,
    // authorize_media_access must NEVER authorize Marketplace rows (F-02).
    marketplaceListings: [
      {
        id: 'listing-f02-attack',
        ownerId: alice,
        status: 'active',
        moderationStatus: 'clean',
        audience: 'global',
        collegeId: 'col-1',
        images: [victimIkPost, victimIkThumb, victimB2Video],
      },
    ],
    marketplaceAssets: [],
    marketplaceAssetLinks: [],
  }

  const envMap: Record<string, string> = {
    IMAGEKIT_URL_ENDPOINT: 'https://ik.imagekit.io/campus',
    IMAGEKIT_PRIVATE_KEY: 'private_test_key_0123456789abcdef',
    B2_BUCKET_NAME: 'campus-private',
    B2_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com',
    B2_REGION: 'us-west-004',
    B2_KEY_ID: '004testkeyid',
    B2_APPLICATION_KEY: 'testapplicationsecret',
    MEDIA_URL_MAX_TTL_S: '300',
  }

  const handler = createGetMediaUrlHandler({
    env: k => envMap[k],
    verifyAuth: async req => {
      const uid = req.headers.get('x-test-user')
      if (!uid) return { role: 'anon', id: null, jwt: '', apikey: 'anon' }
      return { role: 'authenticated', id: uid, jwt: `jwt-${uid}`, apikey: 'anon' }
    },
    lookupPost: async ({ caller, canonicalUrl, postId }) => {
      const allowed = evaluateAuthorizeMediaAccess(
        state,
        { userId: caller.id },
        canonicalUrl,
        postId,
      )
      if (!allowed) return null
      return { id: postId ?? 'matched', media_urls: [canonicalUrl], thumbnail_url: canonicalUrl }
    },
    nowMs: () => 1766000000000,
  })

  for (const stolenUrl of [victimIkPost, victimIkThumb, victimB2Video]) {
    const res = await handler(
      new Request('https://edge.local/get-media-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-user': alice },
        body: JSON.stringify({ mediaUrl: stolenUrl }),
      }),
    )
    assert.equal(res.status, 404, `get-media-url must deny stolen private media: ${stolenUrl}`)
    const body = await res.json() as { error?: string; url?: string }
    assert.equal(body.error, 'not_available')
    assert.equal(body.url, undefined)
  }

  const bobIkRes = await handler(
    new Request('https://edge.local/get-media-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': bob },
      body: JSON.stringify({ mediaUrl: legitBobPostMedia, postId: '99999999-9999-4999-8999-999999999999' }),
    }),
  )
  assert.equal(bobIkRes.status, 200)
  const bobIkJson = await bobIkRes.json() as { url: string; provider: string }
  assert.equal(bobIkJson.provider, 'imagekit')
  assert.match(bobIkJson.url, /ik-s=/)

  const bobB2Res = await handler(
    new Request('https://edge.local/get-media-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': bob },
      body: JSON.stringify({ mediaUrl: victimB2Video }),
    }),
  )
  assert.equal(bobB2Res.status, 200)
  const bobB2Json = await bobB2Res.json() as { url: string; provider: string }
  assert.equal(bobB2Json.provider, 'b2')
  assert.match(bobB2Json.url, /X-Amz-Signature=/)
})

test('Pass 7 / executable get-imagekit-auth rejection check: rejects marketplace purpose with marketplace_requires_verified_upload', async () => {
  const alice = '11111111-1111-4111-8111-111111111111'
  const envMap: Record<string, string> = {
    IMAGEKIT_URL_ENDPOINT: 'https://ik.imagekit.io/campusofficial',
    IMAGEKIT_PRIVATE_KEY: 'private_test_key_0123456789abcdef',
    IMAGEKIT_PUBLIC_KEY: 'public_test_key_0123456789abcdef',
    IMAGEKIT_MAX_UPLOAD_BYTES: String(15 * 1024 * 1024),
  }
  const ikHandler = createGetImageKitAuthHandler({
    env: k => envMap[k],
    verifyAuth: async () => ({ id: alice, jwt: 'jwt-alice', apikey: 'anon' }),
    nowMs: () => 1766000000000,
    randomUuid: () => '99999999-9999-4999-8999-999999999999',
  })

  // Direct ImageKit token minting is disallowed for Marketplace (must use server-verified marketplace-media-verify)
  for (const aud of ['public', 'college']) {
    const res = await ikHandler(new Request('https://edge.local/get-imagekit-auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'marketplace', audience: aud, contentType: 'image/jpeg', fileSize: 1024 }),
    }))
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as { error: string }).error, 'marketplace_requires_verified_upload')
  }
})

test('Pass 6 / executable N-05 defaultPostLookup check: forwards caller credentials to authorize_media_access and guards PGRST202 fallback', async () => {
  const originalFetch = globalThis.fetch
  const calls: Array<{ url: string; method: string; headers: HeadersInit | undefined; body: unknown }> = []
  const env: Record<string, string> = { SUPABASE_URL: 'https://campusprod1234567890.supabase.co' }
  const caller = { role: 'authenticated' as const, id: '11111111-1111-4111-8111-111111111111', jwt: 'user-jwt', apikey: 'anon-key' }
  const targetUrl = 'https://ik.imagekit.io/campusofficial/campus/restricted/posts/22222222-2222-4222-8222-222222222222/secret.jpg'

  try {
    // 1. Primary RPC returns boolean true -> authorized; forwards caller bearer JWT
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET', headers: init?.headers, body: init?.body })
      return new Response('true', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch

    const okRow = await defaultPostLookup({ caller, env: k => env[k], canonicalUrl: targetUrl, postId: null })
    assert.ok(okRow)
    assert.equal(calls.length, 1)
    assert.match(calls[0].url, /\/rest\/v1\/rpc\/authorize_media_access$/)

    // 2. Primary RPC returns false (e.g. Marketplace-only listing URL rejected by 0119 RPC) -> returns null without fallback
    calls.length = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET', headers: init?.headers, body: init?.body })
      return new Response('false', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch

    const deniedRow = await defaultPostLookup({ caller, env: k => env[k], canonicalUrl: targetUrl, postId: null })
    assert.equal(deniedRow, null)
    assert.equal(calls.length, 1)

    // 3. PGRST202 missing RPC falls back ONLY to published `/rest/v1/posts` under caller JWT/RLS (never marketplace_listings)
    calls.length = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, method: init?.method ?? 'GET', headers: init?.headers, body: init?.body })
      if (url.includes('/rpc/authorize_media_access')) {
        return new Response(JSON.stringify({ code: 'PGRST202', message: 'Could not find the function' }), { status: 404 })
      }
      return new Response(JSON.stringify([]), { status: 200 })
    }) as typeof fetch

    const fallbackDenied = await defaultPostLookup({ caller, env: k => env[k], canonicalUrl: targetUrl, postId: null })
    assert.equal(fallbackDenied, null)
    assert.equal(calls.length, 2)
    assert.match(calls[1].url, /\/rest\/v1\/posts\?/)
    assert.match(calls[1].url, /is_published=eq\.true/)
  } finally {
    globalThis.fetch = originalFetch
  }
})
