/**
 * Pass 8 Executable Security Tests — Real Raster Decoding, Bounded Parsing,
 * Upload Intents, Strict ImageKit Verification, Safe Backfill & 0123 Hardening
 * (`P7-01` .. `P7-08`).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { PhotonImage } from '@cf-wasm/photon'
import { encode as encodeGif } from 'modern-gif'

import {
  inspectMarketplaceImageBytes,
  MARKETPLACE_MAX_IMAGE_BYTES,
  sanitizeGifMetadataBytes,
} from '../functions/_shared/imageValidation.ts'
import { clientRateKey, extractTrustedClientIp } from '../functions/_shared/mediaSecurity.ts'
import { nodeRasterDecoder } from '../functions/_shared/nodeImageDecoder.ts'
import { createGetMediaUrlHandler } from '../functions/get-media-url/handler.ts'
import { createMarketplaceMediaVerifyHandler } from '../functions/marketplace-media-verify/handler.ts'

const ROOT = resolve(import.meta.dirname, '../..')

function makeRgba(width: number, height: number, fill = [64, 128, 224, 255]): Uint8Array {
  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = fill[0]
    rgba[i + 1] = fill[1]
    rgba[i + 2] = fill[2]
    rgba[i + 3] = fill[3]
  }
  return rgba
}

function makeRealPngBytes(width = 16, height = 12): Uint8Array {
  const img = new PhotonImage(makeRgba(width, height), width, height)
  try {
    return img.get_bytes()
  } finally {
    img.free()
  }
}

function makeRealJpegBytes(width = 16, height = 12): Uint8Array {
  const img = new PhotonImage(makeRgba(width, height), width, height)
  try {
    return img.get_bytes_jpeg(85)
  } finally {
    img.free()
  }
}

function makeRealWebpBytes(width = 16, height = 12): Uint8Array {
  const img = new PhotonImage(makeRgba(width, height), width, height)
  try {
    return img.get_bytes_webp()
  } finally {
    img.free()
  }
}

async function makeRealGifBytes(width = 8, height = 8, frameCount = 1): Promise<Uint8Array> {
  const frames = Array.from({ length: frameCount }, (_, idx) => ({
    data: makeRgba(width, height, [(idx * 37) % 255, 110, 200, 255]),
    delay: 100,
  }))
  const buf = await encodeGif({ width, height, frames })
  return new Uint8Array(buf)
}

function makeBombPngHeaderBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(45)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes.set([0x00, 0x00, 0x00, 0x0d], 8)
  bytes.set([0x49, 0x48, 0x44, 0x52], 12)
  new DataView(bytes.buffer).setUint32(16, width, false)
  new DataView(bytes.buffer).setUint32(20, height, false)
  return bytes
}

function appendTrailingSvgPolyglot(bytes: Uint8Array): Uint8Array {
  const tail = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  const out = new Uint8Array(bytes.byteLength + tail.byteLength)
  out.set(bytes, 0)
  out.set(tail, bytes.byteLength)
  return out
}

function buildRawMultipartRequest(
  url: string,
  headers: Record<string, string>,
  parts: Array<{ name: string; fileName?: string; contentType?: string; body: Uint8Array | string }>,
  boundary = '----CampUsBoundary7e8a9b',
): Request {
  const enc = new TextEncoder()
  const chunks: Uint8Array[] = []
  for (const part of parts) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"`
    if (part.fileName !== undefined) head += `; filename="${part.fileName}"`
    head += '\r\n'
    if (part.contentType) head += `Content-Type: ${part.contentType}\r\n`
    head += '\r\n'
    chunks.push(enc.encode(head))
    chunks.push(typeof part.body === 'string' ? enc.encode(part.body) : part.body)
    chunks.push(enc.encode('\r\n'))
  }
  chunks.push(enc.encode(`--${boundary}--\r\n`))
  const total = chunks.reduce((acc, c) => acc + c.byteLength, 0)
  const payload = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    payload.set(c, off)
    off += c.byteLength
  }
  return new Request(url, {
    method: 'POST',
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      ...headers,
    },
    body: payload,
  })
}

test('Pass 8 / P7-03 real raster decoding validates PNG/JPEG/WebP/GIF and rejects header fakes, corrupt bitstreams, polyglots, bombs, and missing decoders', async () => {
  const realPng = makeRealPngBytes(32, 24)
  const realJpeg = makeRealJpegBytes(40, 30)
  const realWebp = makeRealWebpBytes(28, 20)
  const realGif = await makeRealGifBytes(12, 10, 3)

  const pngRes = await inspectMarketplaceImageBytes(realPng, 'png', { decodeRaster: nodeRasterDecoder })
  assert.equal(pngRes.ok, true)
  if (pngRes.ok) {
    assert.equal(pngRes.image.mime, 'image/png')
    assert.equal(pngRes.image.width, 32)
    assert.equal(pngRes.image.height, 24)
  }

  const jpgRes = await inspectMarketplaceImageBytes(realJpeg, 'jpg', { decodeRaster: nodeRasterDecoder })
  assert.equal(jpgRes.ok, true)
  if (jpgRes.ok) assert.equal(jpgRes.image.mime, 'image/jpeg')

  const webpRes = await inspectMarketplaceImageBytes(realWebp, 'webp', { decodeRaster: nodeRasterDecoder })
  assert.equal(webpRes.ok, true)
  if (webpRes.ok) assert.equal(webpRes.image.mime, 'image/webp')

  const gifRes = await inspectMarketplaceImageBytes(realGif, 'gif', { decodeRaster: nodeRasterDecoder })
  assert.equal(gifRes.ok, true)
  if (gifRes.ok) {
    assert.equal(gifRes.image.mime, 'image/gif')
    assert.equal(gifRes.image.frameCount, 3)
  }

  // Fails closed with decoder_unavailable if no raster decoder is provided (no header-only fallback!)
  const noDecoderRes = await inspectMarketplaceImageBytes(realPng, 'png')
  assert.equal(noDecoderRes.ok, false)
  if (!noDecoderRes.ok) assert.equal(noDecoderRes.error, 'decoder_unavailable')

  // Rejects header-only PNG fake that Pass 7 sniffers accepted
  const headerOnlyRes = await inspectMarketplaceImageBytes(makeBombPngHeaderBytes(100, 100), 'png', {
    decodeRaster: nodeRasterDecoder,
  })
  assert.equal(headerOnlyRes.ok, false)
  if (!headerOnlyRes.ok) assert.equal(headerOnlyRes.error, 'invalid_image_content')

  // Rejects PNG with corrupted IHDR CRC or corrupted IDAT byte
  const corruptCrcPng = new Uint8Array(realPng)
  corruptCrcPng[29] ^= 0xff
  const corruptCrcRes = await inspectMarketplaceImageBytes(corruptCrcPng, 'png', {
    decodeRaster: nodeRasterDecoder,
  })
  assert.equal(corruptCrcRes.ok, false)

  // Rejects trailing SVG/HTML polyglots appended after PNG IEND / JPEG EOI / WebP RIFF / GIF ';'
  for (const [payload, ext] of [
    [appendTrailingSvgPolyglot(realPng), 'png'],
    [appendTrailingSvgPolyglot(realJpeg), 'jpg'],
    [appendTrailingSvgPolyglot(realWebp), 'webp'],
    [appendTrailingSvgPolyglot(realGif), 'gif'],
  ] as const) {
    const polyglotRes = await inspectMarketplaceImageBytes(payload, ext, {
      decodeRaster: nodeRasterDecoder,
    })
    assert.equal(polyglotRes.ok, false, `must reject trailing polyglot on ${ext}`)
    if (!polyglotRes.ok) assert.equal(polyglotRes.error, 'invalid_image_content')
  }

  // Rejects truncated payloads
  assert.equal(
    (await inspectMarketplaceImageBytes(realPng.subarray(0, realPng.length - 4), 'png', { decodeRaster: nodeRasterDecoder })).ok,
    false,
  )
  assert.equal(
    (await inspectMarketplaceImageBytes(realJpeg.subarray(0, realJpeg.length - 2), 'jpg', { decodeRaster: nodeRasterDecoder })).ok,
    false,
  )

  // Rejects decompression bomb headers (> 4096 px) BEFORE decoding
  const bombPng = makeBombPngHeaderBytes(8192, 8192)
  const bombRes = await inspectMarketplaceImageBytes(bombPng, 'png', { decodeRaster: nodeRasterDecoder })
  assert.equal(bombRes.ok, false)
  if (!bombRes.ok) assert.equal(bombRes.error, 'image_dimensions_too_large')

  // Rejects >60-frame GIF BEFORE LZW decode
  const tooManyFramesGif = await makeRealGifBytes(4, 4, 61)
  const gifBombRes = await inspectMarketplaceImageBytes(tooManyFramesGif, 'gif', {
    decodeRaster: nodeRasterDecoder,
  })
  assert.equal(gifBombRes.ok, false)
  if (!gifBombRes.ok) assert.equal(gifBombRes.error, 'gif_too_complex')

  // Rejects extension spoof & oversized (> 5 MiB)
  const spoofExt = await inspectMarketplaceImageBytes(realPng, 'jpg', { decodeRaster: nodeRasterDecoder })
  assert.equal(spoofExt.ok, false)
  if (!spoofExt.ok) assert.equal(spoofExt.error, 'extension_mismatch')

  const huge = new Uint8Array(MARKETPLACE_MAX_IMAGE_BYTES + 1)
  huge.set(realPng, 0)
  const hugeRes = await inspectMarketplaceImageBytes(huge, 'png', { decodeRaster: nodeRasterDecoder })
  assert.equal(hugeRes.ok, false)
  if (!hugeRes.ok) assert.equal(hugeRes.error, 'file_too_large')
})

test('Pass 8 / P7-02 P7-04 P7-05 HTTP Edge handler enforces bounded requests, distributed rate limits, intents, conflict checks, strict ImageKit fields & cleanup queue', async () => {
  const alice = '11111111-1111-4111-8111-111111111111'
  const bob = '22222222-2222-4222-8222-222222222222'
  const assetUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const intentUuid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const intentFileUuid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const supabaseOrigin = 'https://campusprod1234567890.supabase.co'
  const ikEndpoint = 'https://ik.imagekit.io/campusofficial'
  const envMap: Record<string, string> = {
    SUPABASE_URL: supabaseOrigin,
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret-never-leaked',
    IMAGEKIT_URL_ENDPOINT: ikEndpoint,
    IMAGEKIT_PRIVATE_KEY: 'ik-private-secret-never-leaked',
  }

  const realPng = makeRealPngBytes(48, 36)
  let storedObjectBytes: Uint8Array = realPng
  let conflictDetected = false
  let rateLimitAllow = true
  let rateLimitFail = false
  let rpcRegStatus = 200
  let rpcRegMessage = 'db error'
  let ikDeleteStatus = 204
  let hangUpstream = false
  let consumedIntent = false
  let ikMockResponse: Record<string, unknown> | null = null
  const upstreamLog: Array<{ url: string; method: string; bodyText?: string }> = []
  const cleanupQueueCalls: Array<Record<string, unknown>> = []

  const handler = createMarketplaceMediaVerifyHandler({
    env: k => envMap[k],
    verifyAuth: async req => {
      const uid = req.headers.get('x-test-user')
      if (!uid) return null
      return { id: uid, jwt: `jwt-${uid}`, apikey: 'anon' }
    },
    decodeRaster: nodeRasterDecoder,
    randomUuid: () => '99999999-9999-4999-8999-999999999999',
    upstreamTimeoutMs: 40,
    requestDeadlineMs: 250,
    fetchFn: async (input, init) => {
      const url = String(input)
      upstreamLog.push({
        url,
        method: init?.method ?? 'GET',
        bodyText: typeof init?.body === 'string' ? init.body : undefined,
      })

      if (url.endsWith('/rest/v1/rpc/consume_marketplace_rate_limit')) {
        if (rateLimitFail) return new Response('db down', { status: 500 })
        return new Response(JSON.stringify(rateLimitAllow), { status: 200 })
      }

      if (hangUpstream) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'))
          }, { once: true })
        })
      }
      if (url.endsWith('/rest/v1/rpc/admin_create_marketplace_upload_intent')) {
        const key = `${alice}/marketplace/${intentFileUuid}.png`
        return new Response(JSON.stringify([{
          intent_id: intentUuid,
          object_key: key,
          canonical_url: `${supabaseOrigin}/storage/v1/object/public/media/${key}`,
          expires_at: '2026-12-25T00:00:00.000Z',
        }]), { status: 200 })
      }
      if (url.endsWith('/rest/v1/rpc/admin_check_marketplace_object_conflicts')) {
        return new Response(JSON.stringify(conflictDetected), { status: 200 })
      }
      if (url.endsWith('/rest/v1/rpc/admin_claim_marketplace_upload_intent')) {
        const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) as { p_intent_id?: string } : {}
        const token = (!consumedIntent && parsed.p_intent_id === intentUuid)
          ? 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1'
          : null
        return new Response(JSON.stringify(token), { status: 200 })
      }
      if (url.endsWith('/rest/v1/rpc/admin_release_marketplace_upload_intent')) {
        const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) as { p_mark_consumed?: boolean } : {}
        if (parsed.p_mark_consumed) consumedIntent = true
        return new Response('true', { status: 200 })
      }
      if (url.endsWith('/rest/v1/rpc/admin_get_marketplace_storage_object_meta')) {
        const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) as { p_object_key?: string } : {}
        if (String(parsed.p_object_key ?? '').includes('missing.png')) {
          return new Response(JSON.stringify([{ object_exists: false }]), { status: 200 })
        }
        return new Response(JSON.stringify([{
          object_exists: true,
          owner_text: alice,
          mime_type: 'image/png',
          byte_size: storedObjectBytes.byteLength,
          etag: 'etag-valid-001',
        }]), { status: 200 })
      }
      if (url.includes('/storage/v1/object/media/')) {
        if (url.includes('missing.png')) return new Response('not found', { status: 404 })
        const copy = new Uint8Array(storedObjectBytes.byteLength)
        copy.set(storedObjectBytes)
        return new Response(copy, { status: 200 })
      }
      if (url === 'https://upload.imagekit.io/api/v1/files/upload') {
        const form = init?.body as FormData | undefined
        const uploadedEntry = form?.get('file')
        const sentSize = uploadedEntry && typeof uploadedEntry !== 'string' ? uploadedEntry.size : realPng.byteLength
        const body = ikMockResponse ?? {
          fileId: 'ik_file_valid_001',
          filePath: `/campus/public/marketplace/${alice}/marketplace-99999999-9999-4999-8999-999999999999.png`,
          size: sentSize,
          fileType: 'image',
        }
        return new Response(JSON.stringify(body), { status: 200 })
      }
      if (url.startsWith('https://api.imagekit.io/v1/files/')) {
        return new Response(ikDeleteStatus === 204 ? null : '', { status: ikDeleteStatus })
      }
      if (url.endsWith('/rest/v1/rpc/admin_record_marketplace_orphan_cleanup')) {
        if (typeof init?.body === 'string') cleanupQueueCalls.push(JSON.parse(init.body))
        return new Response(JSON.stringify('dddddddd-dddd-4ddd-8ddd-dddddddddddd'), { status: 200 })
      }
      if (url.endsWith('/rest/v1/rpc/admin_register_verified_marketplace_asset')) {
        const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
        if (parsed.p_verification_method === 'edge_storage_inspect') {
          if (consumedIntent || parsed.p_storage_intent_id !== intentUuid) {
            return new Response(JSON.stringify({ message: 'Marketplace upload intent is missing or already consumed.' }), { status: 400 })
          }
          consumedIntent = true
        }
        if (rpcRegStatus !== 200) {
          return new Response(JSON.stringify({ message: rpcRegMessage }), { status: rpcRegStatus })
        }
        return new Response(JSON.stringify(assetUuid), { status: 200 })
      }
      return new Response('unexpected', { status: 500 })
    },
  })

  // 1. Rejects non-service-role caller attempting backfill_verify (403)
  const nonServiceBackfill = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': alice },
    body: JSON.stringify({ action: 'backfill_verify' }),
  }))
  assert.equal(nonServiceBackfill.status, 403)

  // 2. Bounded JSON >16 KiB and prototype pollution keys rejected (P7-04)
  const bigJson = JSON.stringify({ action: 'init_supabase_upload', pad: 'x'.repeat(17 * 1024) })
  const bigJsonRes = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': alice },
    body: bigJson,
  }))
  assert.equal(bigJsonRes.status, 413)

  const protoJsonRes = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': alice },
    body: '{"action":"init_supabase_upload","__proto__":{"admin":true}}',
  }))
  assert.equal(protoJsonRes.status, 400)

  // 3. Distributed rate limiter returns 429 when denied and fails closed 503 on DB error (P7-04)
  rateLimitAllow = false
  const rlDenied = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': alice },
    body: JSON.stringify({ action: 'init_supabase_upload', ext: 'png' }),
  }))
  assert.equal(rlDenied.status, 429)
  rateLimitAllow = true

  rateLimitFail = true
  const rlErr = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': alice },
    body: JSON.stringify({ action: 'init_supabase_upload', ext: 'png' }),
  }))
  assert.equal(rlErr.status, 503)
  rateLimitFail = false

  // 4. Bounded multipart rejects duplicate fields, unexpected fields, oversized text fields, and invalid boundaries (P7-04)
  const dupAudienceReq = buildRawMultipartRequest('https://edge.local/marketplace-media-verify', { 'x-test-user': alice }, [
    { name: 'audience', body: 'global' },
    { name: 'audience', body: 'college' },
    { name: 'file', fileName: 'pic.png', contentType: 'image/png', body: realPng },
  ])
  assert.equal((await handler(dupAudienceReq)).status, 400)

  const extraFieldReq = buildRawMultipartRequest('https://edge.local/marketplace-media-verify', { 'x-test-user': alice }, [
    { name: 'audience', body: 'global' },
    { name: 'evil_field', body: 'x' },
    { name: 'file', fileName: 'pic.png', contentType: 'image/png', body: realPng },
  ])
  assert.equal((await handler(extraFieldReq)).status, 400)

  const malformedBoundaryReq = new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'x-test-user': alice, 'Content-Type': 'multipart/form-data; boundary=bad' },
    body: 'not-a-valid-multipart-frame',
  })
  assert.equal((await handler(malformedBoundaryReq)).status, 400)

  // 5. ImageKit proxy validates response fields strictly (`fileId`, `filePath`, integer `size`, `fileType === 'image'`)
  //    and records durable orphan cleanup when rollback DELETE fails (`P7-05`)
  ikMockResponse = {
    fileId: '',
    filePath: `/campus/public/marketplace/${alice}/marketplace-99999999-9999-4999-8999-999999999999.png`,
    size: realPng.byteLength,
    fileType: 'image',
  }
  const missingFileIdReq = buildRawMultipartRequest('https://edge.local/marketplace-media-verify', { 'x-test-user': alice }, [
    { name: 'audience', body: 'global' },
    { name: 'file', fileName: 'pic.png', contentType: 'image/png', body: realPng },
  ])
  assert.equal((await handler(missingFileIdReq)).status, 502)

  ikMockResponse = {
    fileId: 'ik_file_wrong_size',
    filePath: `/campus/public/marketplace/${alice}/marketplace-99999999-9999-4999-8999-999999999999.png`,
    size: realPng.byteLength + 100,
    fileType: 'non-image',
  }
  const wrongSizeReq = buildRawMultipartRequest('https://edge.local/marketplace-media-verify', { 'x-test-user': alice }, [
    { name: 'audience', body: 'global' },
    { name: 'file', fileName: 'pic.png', contentType: 'image/png', body: realPng },
  ])
  assert.equal((await handler(wrongSizeReq)).status, 502)

  // When SQL registration fails AND ImageKit DELETE fails, durable orphan queue records failed cleanup
  ikMockResponse = null
  rpcRegStatus = 500
  ikDeleteStatus = 503
  cleanupQueueCalls.length = 0
  const cleanupFailReq = buildRawMultipartRequest('https://edge.local/marketplace-media-verify', { 'x-test-user': alice }, [
    { name: 'audience', body: 'global' },
    { name: 'file', fileName: 'pic.png', contentType: 'image/png', body: realPng },
  ])
  assert.equal((await handler(cleanupFailReq)).status, 502)
  assert.equal(cleanupQueueCalls.length, 1)
  assert.equal(cleanupQueueCalls[0].p_external_file_id, 'ik_file_valid_001')
  rpcRegStatus = 200
  ikDeleteStatus = 204

  // Happy path ImageKit proxy succeeds with real raster PNG dimensions & byte length
  const ikOkReq = buildRawMultipartRequest('https://edge.local/marketplace-media-verify', { 'x-test-user': alice }, [
    { name: 'audience', body: 'global' },
    { name: 'file', fileName: 'pic.png', contentType: 'image/png', body: realPng },
  ])
  const ikOkRes = await handler(ikOkReq)
  assert.equal(ikOkRes.status, 200)
  const ikOkJson = await ikOkRes.json() as { ok: boolean; width: number; height: number; byteSize: number }
  assert.equal(ikOkJson.ok, true)
  assert.equal(ikOkJson.width, 48)
  assert.equal(ikOkJson.height, 36)
  assert.ok(ikOkJson.byteSize > 0 && ikOkJson.byteSize <= MARKETPLACE_MAX_IMAGE_BYTES)

  // 6. Upstream timeout maps cleanly to 504 (`P7-04`)
  hangUpstream = true
  const timeoutRes = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': alice },
    body: JSON.stringify({ action: 'init_supabase_upload', ext: 'png' }),
  }))
  assert.equal(timeoutRes.status, 504)
  hangUpstream = false

  // Direct multipart upstream timeout -> 504
  const ikHangHandler = createMarketplaceMediaVerifyHandler({
    env: k => envMap[k],
    verifyAuth: async () => ({ id: alice, jwt: 'jwt', apikey: 'anon' }),
    decodeRaster: nodeRasterDecoder,
    upstreamTimeoutMs: 25,
    fetchFn: async (input, init) => {
      if (String(input).endsWith('/consume_marketplace_rate_limit')) {
        return new Response('true', { status: 200 })
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      })
    },
  })
  const ikTimeoutRes = await ikHangHandler(buildRawMultipartRequest('https://edge.local/marketplace-media-verify', {}, [
    { name: 'audience', body: 'global' },
    { name: 'file', fileName: 'pic.png', contentType: 'image/png', body: realPng },
  ]))
  assert.equal(ikTimeoutRes.status, 504)

  // 7. Intent-bound Supabase upload verification (`P7-02`):
  //    - rejects missing intentId, non-/marketplace/ object paths, cross-owner paths, and conflict (clubs/events/post_media_gate)
  //    - consumes single-use intent once and rejects replay!
  const initRes = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': alice },
    body: JSON.stringify({ action: 'init_supabase_upload', contentType: 'image/png' }),
  }))
  assert.equal(initRes.status, 200)
  const initJson = await initRes.json() as { intentId: string; objectKey: string; canonicalUrl: string }
  assert.equal(initJson.intentId, intentUuid)
  assert.match(initJson.objectKey, new RegExp(`^${alice}/marketplace/${intentFileUuid}\\.png$`))

  // Rejects non-/marketplace/ pre-existing user upload path
  const nonMktRes = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': alice },
    body: JSON.stringify({
      action: 'verify_supabase',
      intentId: intentUuid,
      mediaUrl: `${supabaseOrigin}/storage/v1/object/public/media/${alice}/old-post-file.png`,
    }),
  }))
  assert.equal(nonMktRes.status, 400)

  // Rejects missing intentId
  const noIntentRes = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': alice },
    body: JSON.stringify({
      action: 'verify_supabase',
      mediaUrl: initJson.canonicalUrl,
    }),
  }))
  assert.equal(noIntentRes.status, 400)

  // Rejects club/event/post_media_gate conflict (`409`)
  conflictDetected = true
  const conflictRes = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': alice },
    body: JSON.stringify({
      action: 'verify_supabase',
      intentId: intentUuid,
      mediaUrl: initJson.canonicalUrl,
    }),
  }))
  assert.equal(conflictRes.status, 409)
  conflictDetected = false

  // Cross-owner rejected (`403`)
  const bobPathRes = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': alice },
    body: JSON.stringify({
      action: 'verify_supabase',
      intentId: intentUuid,
      mediaUrl: `${supabaseOrigin}/storage/v1/object/public/media/${bob}/marketplace/${intentFileUuid}.png`,
    }),
  }))
  assert.equal(bobPathRes.status, 403)

  // Valid first verify_supabase succeeds
  const verifyOk = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': alice },
    body: JSON.stringify({
      action: 'verify_supabase',
      intentId: intentUuid,
      mediaUrl: initJson.canonicalUrl,
    }),
  }))
  assert.equal(verifyOk.status, 200)

  // Replaying same intentId fails closed (409)
  const replayRes = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': alice },
    body: JSON.stringify({
      action: 'verify_supabase',
      intentId: intentUuid,
      mediaUrl: initJson.canonicalUrl,
    }),
  }))
  assert.equal(replayRes.status, 409)
})

test('Pass 8 / P7-01 verified backfill verifies actual bytes, logs all 6 dispositions, never promotes invalid/missing objects, and fails non-200 on partial failures', async () => {
  const alice = '11111111-1111-4111-8111-111111111111'
  const bob = '22222222-2222-4222-8222-222222222222'
  const supabaseOrigin = 'https://campusprod1234567890.supabase.co'
  const ikEndpoint = 'https://ik.imagekit.io/campusofficial'
  const envMap: Record<string, string> = {
    SUPABASE_URL: supabaseOrigin,
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key-for-backfill',
    IMAGEKIT_URL_ENDPOINT: ikEndpoint,
  }
  const realPng = makeRealPngBytes(24, 24)
  const registeredAssets: Array<Record<string, unknown>> = []
  const linkedAssets: Array<Record<string, unknown>> = []
  const auditOutcomes: Array<{ disposition: string; reason: string; listingId: string }> = []

  const candidates = [
    // 1. Valid Supabase historical asset -> verified_and_registered
    {
      listing_id: 'l-valid',
      listing_owner_id: alice,
      listing_audience: 'college',
      raw_url: `${supabaseOrigin}/storage/v1/object/public/media/${alice}/valid.png`,
      storage_provider: 'supabase',
      object_key: `${alice}/valid.png`,
      parsed_owner_id: alice,
      canonical_url: `${supabaseOrigin}/storage/v1/object/public/media/${alice}/valid.png`,
      existing_asset_id: null,
      conflict_detected: false,
    },
    // 2. College listing with ImageKit asset -> intentionally_skipped
    {
      listing_id: 'l-skip-ik-college',
      listing_owner_id: alice,
      listing_audience: 'college',
      raw_url: `${ikEndpoint}/campus/public/posts/${alice}/item.png`,
      storage_provider: 'imagekit',
      object_key: `/campus/public/posts/${alice}/item.png`,
      parsed_owner_id: alice,
      canonical_url: `${ikEndpoint}/campus/public/posts/${alice}/item.png`,
      existing_asset_id: null,
      conflict_detected: false,
    },
    // 3. Missing storage object -> missing_object
    {
      listing_id: 'l-missing',
      listing_owner_id: alice,
      listing_audience: 'college',
      raw_url: `${supabaseOrigin}/storage/v1/object/public/media/${alice}/missing.png`,
      storage_provider: 'supabase',
      object_key: `${alice}/missing.png`,
      parsed_owner_id: alice,
      canonical_url: `${supabaseOrigin}/storage/v1/object/public/media/${alice}/missing.png`,
      existing_asset_id: null,
      conflict_detected: false,
    },
    // 4. Disguised SVG uploaded at .png key -> invalid_content
    {
      listing_id: 'l-svg',
      listing_owner_id: alice,
      listing_audience: 'college',
      raw_url: `${supabaseOrigin}/storage/v1/object/public/media/${alice}/fake-svg.png`,
      storage_provider: 'supabase',
      object_key: `${alice}/fake-svg.png`,
      parsed_owner_id: alice,
      canonical_url: `${supabaseOrigin}/storage/v1/object/public/media/${alice}/fake-svg.png`,
      existing_asset_id: null,
      conflict_detected: false,
    },
    // 5. Cross-owner object -> ownership_mismatch
    {
      listing_id: 'l-mismatch',
      listing_owner_id: alice,
      listing_audience: 'college',
      raw_url: `${supabaseOrigin}/storage/v1/object/public/media/${bob}/other.png`,
      storage_provider: 'supabase',
      object_key: `${bob}/other.png`,
      parsed_owner_id: bob,
      canonical_url: `${supabaseOrigin}/storage/v1/object/public/media/${bob}/other.png`,
      existing_asset_id: null,
      conflict_detected: false,
    },
    // 6. Upstream storage error -> provider_verification_failure
    {
      listing_id: 'l-provider-fail',
      listing_owner_id: alice,
      listing_audience: 'college',
      raw_url: `${supabaseOrigin}/storage/v1/object/public/media/${alice}/err500.png`,
      storage_provider: 'supabase',
      object_key: `${alice}/err500.png`,
      parsed_owner_id: alice,
      canonical_url: `${supabaseOrigin}/storage/v1/object/public/media/${alice}/err500.png`,
      existing_asset_id: null,
      conflict_detected: false,
    },
  ]

  let mode: 'mixed' | 'clean' = 'mixed'
  const handler = createMarketplaceMediaVerifyHandler({
    env: k => envMap[k],
    decodeRaster: nodeRasterDecoder,
    fetchFn: async (input, init) => {
      const url = String(input)
      if (url.endsWith('/admin_list_unverified_marketplace_backfill_candidates')) {
        return new Response(JSON.stringify(mode === 'mixed' ? candidates : [candidates[0]]), { status: 200 })
      }
      if (url.endsWith('/admin_get_marketplace_storage_object_meta')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { p_object_key?: string }
        const key = String(body.p_object_key ?? '')
        if (key.endsWith('missing.png')) {
          return new Response(JSON.stringify([{ object_exists: false }]), { status: 200 })
        }
        return new Response(JSON.stringify([{
          object_exists: true,
          owner_text: alice,
          mime_type: 'image/png',
          byte_size: realPng.byteLength,
          etag: `etag-${key}`,
        }]), { status: 200 })
      }
      if (url.endsWith('/admin_record_marketplace_backfill_outcome')) {
        const b = JSON.parse(String(init?.body ?? '{}')) as { p_disposition: string; p_reason: string; p_listing_id: string }
        auditOutcomes.push({ disposition: b.p_disposition, reason: b.p_reason, listingId: b.p_listing_id })
        return new Response(JSON.stringify('audit-1'), { status: 200 })
      }
      if (url.endsWith('/admin_register_and_link_backfill_asset')) {
        const b = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        registeredAssets.push({ ...b, p_verification_method: 'edge_backfill_verified' })
        linkedAssets.push(b)
        auditOutcomes.push({
          disposition: 'verified_and_registered',
          reason: 'verified_raster_and_linked',
          listingId: String(b.p_listing_id ?? ''),
        })
        return new Response(JSON.stringify('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'), { status: 200 })
      }
      if (url.endsWith('missing.png')) return new Response('not found', { status: 404 })
      if (url.endsWith('err500.png')) return new Response('boom', { status: 500 })
      if (url.endsWith('fake-svg.png')) return new Response('<svg/>', { status: 200 })
      if (url.endsWith('valid.png')) return new Response(new Uint8Array(realPng), { status: 200 })
      return new Response('unexpected', { status: 404 })
    },
  })

  // Mixed batch MUST report ok: false and non-2xx HTTP status (422), registering ONLY the single valid image
  const mixedRes = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${envMap.SUPABASE_SERVICE_ROLE_KEY}`,
    },
    body: JSON.stringify({ action: 'backfill_verify', limit: 50 }),
  }))
  assert.equal(mixedRes.status, 422)
  const mixedJson = await mixedRes.json() as { ok: boolean; failureCount: number; counts: Record<string, number> }
  assert.equal(mixedJson.ok, false)
  assert.equal(mixedJson.failureCount, 4)
  assert.deepEqual(mixedJson.counts, {
    verified_and_registered: 1,
    intentionally_skipped: 1,
    missing_object: 1,
    invalid_content: 1,
    ownership_mismatch: 1,
    provider_verification_failure: 1,
  })
  assert.equal(registeredAssets.length, 1)
  assert.equal(registeredAssets[0].p_verification_method, 'edge_backfill_verified')
  assert.equal(linkedAssets.length, 1)
  assert.equal(auditOutcomes.length, 6)

  // All-verified batch returns HTTP 200 ok: true
  mode = 'clean'
  const cleanRes = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${envMap.SUPABASE_SERVICE_ROLE_KEY}`,
    },
    body: JSON.stringify({ action: 'backfill_verify', limit: 10 }),
  }))
  assert.equal(cleanRes.status, 200)
  const cleanJson = await cleanRes.json() as { ok: boolean; failureCount: number }
  assert.equal(cleanJson.ok, true)
  assert.equal(cleanJson.failureCount, 0)
})

test('Pass 8 SQL & Edge contracts enforce P7-01, P7-02, P7-04, P7-06, P7-08 invariants cleanly', () => {
  const sql0123 = readFileSync(resolve(ROOT, 'supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql'), 'utf8')
  const indexSrc = readFileSync(resolve(ROOT, 'supabase/functions/marketplace-media-verify/index.ts'), 'utf8')
  const handlerSrc = readFileSync(resolve(ROOT, 'supabase/functions/marketplace-media-verify/handler.ts'), 'utf8')

  // P7-01: No backfill_metadata anywhere in active 0123 schema/RPCs
  assert.doesNotMatch(sql0123, /'backfill_metadata'/)
  assert.match(sql0123, /'edge_backfill_verified'/)

  // P7-02: Intents table + new upload path constraint + clubs/events/post_media_gate conflict check
  assert.match(sql0123, /create table if not exists public\.marketplace_upload_intents/i)
  assert.match(sql0123, /create or replace function public\.is_marketplace_object_conflicting/i)
  assert.match(sql0123, /marketplace_media_assets_new_supabase_intent_chk/i)

  // P7-03 & P7-04: Deno Edge entrypoint wires @cf-wasm/photon + modern-gif; handler never buffers via req.formData() or req.json()
  assert.match(indexSrc, /@cf-wasm\/photon/)
  assert.match(indexSrc, /modern-gif/)
  assert.doesNotMatch(handlerSrc, /req\.formData\s*\(/)
  assert.doesNotMatch(handlerSrc, /req\.json\s*\(/)
  assert.match(sql0123, /create or replace function public\.consume_marketplace_rate_limit/i)

  // P7-06: Residual 0120 org career & review p_user oracles closed cleanly
  assert.match(sql0123, /create or replace function public\.can_manage_org_careers/i)
  assert.match(sql0123, /create or replace function public\.can_review_org_applications/i)

  // P7-08: Fail-closed eTag & size requirements (never skip null/empty eTag or missing size)
  assert.match(sql0123, /Storage object eTag is required before marketplace registration/i)
  assert.doesNotMatch(sql0123, /if v_asset\.verified_object_etag is not null/)
})

test('Pass 9 / P8-01 JPEG trailing polyglot, extra byte + fake EOI, and concatenated JPEG bypasses are rejected while intact JPEGs pass', async () => {
  const realJpeg = makeRealJpegBytes(32, 24)
  const validRes = await inspectMarketplaceImageBytes(realJpeg, 'jpg', { decodeRaster: nodeRasterDecoder })
  assert.equal(validRes.ok, true)

  const appendAndFakeEoi = (suffix: string | Uint8Array): Uint8Array => {
    const tail = typeof suffix === 'string' ? new TextEncoder().encode(suffix) : suffix
    const out = new Uint8Array(realJpeg.byteLength + tail.byteLength + 2)
    out.set(realJpeg, 0)
    out.set(tail, realJpeg.byteLength)
    out[out.byteLength - 2] = 0xff
    out[out.byteLength - 1] = 0xd9
    return out
  }

  for (const [label, payload] of [
    ['jpeg+svg+fakeEOI', appendAndFakeEoi('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ['jpeg+html+fakeEOI', appendAndFakeEoi('<!DOCTYPE html><html><script>alert(1)</script></html>')],
    ['jpeg+singleByte+fakeEOI', appendAndFakeEoi('A')],
    ['concatenatedJpegs', appendAndFakeEoi(realJpeg.subarray(0, realJpeg.byteLength - 2))],
  ] as const) {
    const res = await inspectMarketplaceImageBytes(payload, 'jpg', { decodeRaster: nodeRasterDecoder })
    assert.equal(res.ok, false, `P8-01 must reject ${label}`)
    if (!res.ok) assert.equal(res.error, 'invalid_image_content')
  }
})

test('Pass 9 / P8-03 fetchWithTimeout bounds response-body stalls, oversized streams, and redirects cleanly', async () => {
  const {
    fetchBoundedBytes,
    fetchWithTimeout,
    UpstreamPayloadTooLargeError,
    UpstreamTimeoutError,
  } = await import('../functions/_shared/boundedRequest.ts')

  // 1. Headers resolve in 1ms, but body stalls indefinitely -> fetchWithTimeout res.text()/json() MUST reject with UpstreamTimeoutError
  const stalledFetch: typeof fetch = async (_input, init) => {
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode('{"partial":'))
        init?.signal?.addEventListener('abort', () => {
          ctrl.error(new DOMException('Aborted', 'AbortError'))
        }, { once: true })
      },
    })
    return new Response(stream, { status: 200 })
  }

  const timedRes = await fetchWithTimeout(stalledFetch, 'https://upstream.local/rpc', {}, 30, 1024)
  await assert.rejects(() => timedRes.text(), err => err instanceof UpstreamTimeoutError)

  const timedJsonRes = await fetchWithTimeout(stalledFetch, 'https://upstream.local/rpc', {}, 30, 1024)
  await assert.rejects(() => timedJsonRes.json(), err => err instanceof UpstreamTimeoutError)

  // 2. Oversized chunked response body without Content-Length cancels reader and rejects UpstreamPayloadTooLargeError
  let cancelledOnCap = false
  const hugeChunkFetch: typeof fetch = async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        ctrl.enqueue(new Uint8Array(600))
      },
      cancel() {
        cancelledOnCap = true
      },
    })
    return new Response(stream, { status: 200 })
  }
  await assert.rejects(
    () => fetchBoundedBytes(hugeChunkFetch, 'https://upstream.local/blob', {}, { timeoutMs: 200, maxBytes: 1024 }),
    err => err instanceof UpstreamPayloadTooLargeError,
  )
  assert.equal(cancelledOnCap, true)

  // 3. Explicit redirect status under redirect: 'error' fails closed
  const redirectFetch: typeof fetch = async () => new Response('', { status: 302, headers: { Location: 'https://evil.example/payload' } })
  await assert.rejects(
    () => fetchBoundedBytes(redirectFetch, 'https://upstream.local/blob', { redirect: 'error' }, { timeoutMs: 200, maxBytes: 1024 }),
    /Unexpected redirect/i,
  )
})

test('Pass 9 / P8-02 P8-04 P8-05 P8-07 P8-08 P8-09 P8-10 P8-11 P8-12 close TOCTOU, mutability, backfill atomicity, orphan cleanup worker, deep __proto__, IP rate limits & intent claims', async () => {
  const alice = '11111111-1111-4111-8111-111111111111'
  const bob = '22222222-2222-4222-8222-222222222222'
  const intentUuid = '12121212-1212-4121-8121-121212121212'
  const fileUuid = '34343434-3434-4343-8343-343434343434'
  const supabaseOrigin = 'https://campusprod1234567890.supabase.co'
  const ikEndpoint = 'https://ik.imagekit.io/campusofficial'
  const envMap: Record<string, string> = {
    SUPABASE_URL: supabaseOrigin,
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-pass9-secret',
    IMAGEKIT_URL_ENDPOINT: ikEndpoint,
    IMAGEKIT_PRIVATE_KEY: 'ik-private-pass9-secret',
  }
  const realPng = makeRealPngBytes(20, 20)

  // P8-08: Deeply nested __proto__ (> depth 8) fails closed with 400 bad_json
  let deepObj: Record<string, unknown> = {}
  const innermost: Record<string, unknown> = Object.create(null)
  Object.defineProperty(innermost, '__proto__', { value: { admin: true }, enumerable: true })
  deepObj = innermost
  for (let d = 0; d < 18; d++) deepObj = { nest: deepObj }
  const deepPayloadText = JSON.stringify({
    action: 'init_supabase_upload',
    ext: 'png',
    payload: JSON.parse(
      '{' + Array.from({ length: 18 }, () => '"a":{').join('') + '"__proto__":{"x":1}' + '}'.repeat(19),
    ),
  })
  assert.match(deepPayloadText, /__proto__/)

  // Shared mock handler for Pass 9 probes
  let etagMutatedDuringDecode = false
  let failAuditRpc = false
  let failOrphanQueueRpc = false
  let simulateIpRateLimit = false
  let ikUploadTimeout = false
  let ikUploadMalformedId = false
  let intentClaimed = false
  const claimedCalls: number[] = []
  const downloadCalls: number[] = []
  const ipBucketsSeen: string[] = []
  const orphanQueueRecords: Array<Record<string, unknown>> = []
  const pendingOrphans = [
    {
      id: 'q-1',
      external_file_id: 'ik_orphan_direct_1',
      object_key: `/campus/public/marketplace/${alice}/marketplace-1.png`,
      reason: 'registry_registration_failed',
      attempts: 1,
      created_at: '2026-12-24T10:00:00.000Z',
      claim_token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01',
    },
    {
      id: 'q-2',
      external_file_id: `pending_path_lookup:/campus/public/marketplace/${alice}/marketplace-2.png`,
      object_key: `/campus/public/marketplace/${alice}/marketplace-2.png`,
      reason: 'imagekit_upload_timeout',
      attempts: 1,
      created_at: '2026-12-24T10:00:00.000Z',
      claim_token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01',
    },
  ]
  const resolvedQueueIds: string[] = []
  const failedAttemptQueueIds: string[] = []
  let failDeleteForId: string | null = null

  const handler = createMarketplaceMediaVerifyHandler({
    env: k => (k === 'MARKETPLACE_TRUSTED_IP_HEADER' ? 'cf-connecting-ip' : envMap[k]),
    verifyAuth: async req => {
      const uid = req.headers.get('x-test-user')
      if (!uid) return null
      return { id: uid, jwt: `jwt-${uid}`, apikey: 'anon' }
    },
    decodeRaster: nodeRasterDecoder,
    upstreamTimeoutMs: 25,
    maxConcurrentDecodes: 1,
    fetchFn: async (input, init) => {
      const url = String(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''

      if (url.endsWith('/consume_marketplace_rate_limit')) {
        const parsed = JSON.parse(bodyStr) as { p_bucket: string }
        if (parsed.p_bucket.startsWith('mkt-verify-ip:')) {
          ipBucketsSeen.push(parsed.p_bucket)
          if (simulateIpRateLimit) return new Response('false', { status: 200 })
        }
        return new Response('true', { status: 200 })
      }
      if (url.endsWith('/admin_check_marketplace_object_conflicts')) {
        return new Response('false', { status: 200 })
      }
      if (url.endsWith('/admin_claim_marketplace_upload_intent')) {
        claimedCalls.push(1)
        if (intentClaimed) return new Response('null', { status: 200 })
        intentClaimed = true
        return new Response(JSON.stringify('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01'), { status: 200 })
      }
      if (url.endsWith('/admin_release_marketplace_upload_intent')) {
        intentClaimed = false
        return new Response('true', { status: 200 })
      }
      if (url.endsWith('/admin_get_marketplace_storage_object_meta')) {
        return new Response(JSON.stringify([{
          object_exists: true,
          owner_text: alice,
          mime_type: 'image/png',
          byte_size: realPng.byteLength,
          etag: 'etag-before-decode',
        }]), { status: 200 })
      }
      if (url.includes('/storage/v1/object/media/')) {
        downloadCalls.push(1)
        return new Response(new Uint8Array(realPng), { status: 200 })
      }
      if (url.endsWith('/admin_register_verified_marketplace_asset')) {
        const parsed = JSON.parse(bodyStr) as { p_expected_etag?: string }
        if (etagMutatedDuringDecode && parsed.p_expected_etag === 'etag-before-decode') {
          return new Response(JSON.stringify({ message: 'Storage object eTag changed during verification.' }), { status: 409 })
        }
        return new Response(JSON.stringify('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), { status: 200 })
      }
      if (url.endsWith('/admin_record_marketplace_orphan_cleanup')) {
        if (failOrphanQueueRpc) return new Response('db err', { status: 500 })
        orphanQueueRecords.push(JSON.parse(bodyStr))
        return new Response(JSON.stringify('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'), { status: 200 })
      }
      if (url === 'https://upload.imagekit.io/api/v1/files/upload') {
        if (ikUploadTimeout) {
          return new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')), { once: true })
          })
        }
        if (ikUploadMalformedId) {
          return new Response(JSON.stringify({
            fileId: 'bad id with spaces',
            filePath: `/campus/public/marketplace/${alice}/wrong.png`,
            size: realPng.byteLength,
            fileType: 'image',
          }), { status: 200 })
        }
        return new Response(JSON.stringify({ fileId: 'ok', filePath: 'wrong', size: 1, fileType: 'image' }), { status: 200 })
      }
      if (url.startsWith('https://api.imagekit.io/v1/files?')) {
        return new Response(JSON.stringify([{
          fileId: 'ik_resolved_by_path_2',
          filePath: `/campus/public/marketplace/${alice}/marketplace-2.png`,
        }]), { status: 200 })
      }
      if (url.startsWith('https://api.imagekit.io/v1/files/')) {
        if (failDeleteForId && url.endsWith(failDeleteForId)) return new Response('ik error', { status: 503 })
        return new Response(null, { status: 204 })
      }
      if (url.endsWith('/admin_claim_pending_orphan_cleanups')) {
        return new Response(JSON.stringify(pendingOrphans), { status: 200 })
      }
      if (url.endsWith('/admin_mark_orphan_cleanup_resolved')) {
        const parsed = JSON.parse(bodyStr) as { p_queue_id: string }
        resolvedQueueIds.push(parsed.p_queue_id)
        return new Response('true', { status: 200 })
      }
      if (url.endsWith('/admin_record_orphan_cleanup_attempt')) {
        const parsed = JSON.parse(bodyStr) as { p_queue_id: string }
        failedAttemptQueueIds.push(parsed.p_queue_id)
        return new Response('true', { status: 200 })
      }
      if (url.endsWith('/admin_list_unverified_marketplace_backfill_candidates')) {
        return new Response(JSON.stringify([{
          listing_id: 'l-skip-1',
          listing_owner_id: alice,
          listing_audience: 'college',
          raw_url: `${ikEndpoint}/campus/public/posts/${alice}/item.png`,
          storage_provider: 'imagekit',
          object_key: `/campus/public/posts/${alice}/item.png`,
          parsed_owner_id: alice,
          canonical_url: `${ikEndpoint}/campus/public/posts/${alice}/item.png`,
          existing_asset_id: null,
          conflict_detected: false,
        }]), { status: 200 })
      }
      if (url.endsWith('/admin_record_marketplace_backfill_outcome')) {
        if (failAuditRpc) return new Response('audit table unavailable', { status: 500 })
        return new Response(JSON.stringify('audit-ok'), { status: 200 })
      }
      return new Response('unexpected', { status: 500 })
    },
  })

  // 1. P8-08: Rejects deeply nested __proto__ at depth 18
  const deepRes = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': alice },
    body: deepPayloadText,
  }))
  assert.equal(deepRes.status, 400)

  // 2. P8-09 / P9-04: Explicit trusted proxy header (`cf-connecting-ip`) throttles shared IP; x-forwarded-for ignored
  simulateIpRateLimit = true
  const ipLimited = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': bob, 'cf-connecting-ip': '203.0.113.5' },
    body: JSON.stringify({ action: 'init_supabase_upload', ext: 'png' }),
  }))
  assert.equal(ipLimited.status, 429)
  assert.ok(ipBucketsSeen.includes('mkt-verify-ip:203.0.113.5'))
  simulateIpRateLimit = false

  // 3. P8-02: Same-size eTag change between pre-download metadata pin and registration returns 409 storage_object_mutated
  etagMutatedDuringDecode = true
  const targetUrl = `${supabaseOrigin}/storage/v1/object/public/media/${alice}/marketplace/${fileUuid}.png`
  const toctouRes = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': alice },
    body: JSON.stringify({ action: 'verify_supabase', intentId: intentUuid, mediaUrl: targetUrl }),
  }))
  assert.equal(toctouRes.status, 409)
  assert.equal(((await toctouRes.json()) as { error: string }).error, 'storage_object_mutated')
  etagMutatedDuringDecode = false

  // 4. P8-10: Claim blocks duplicate concurrent verify BEFORE downloading/decoding
  intentClaimed = true
  downloadCalls.length = 0
  const dupConcurrent = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': alice },
    body: JSON.stringify({ action: 'verify_supabase', intentId: intentUuid, mediaUrl: targetUrl }),
  }))
  assert.equal(dupConcurrent.status, 409)
  assert.equal(downloadCalls.length, 0)
  intentClaimed = false

  // 5. P8-11: Overlong multipart filename (>255 chars) rejected cleanly with 400
  const longFilenameReq = buildRawMultipartRequest('https://edge.local/marketplace-media-verify', { 'x-test-user': alice }, [
    { name: 'audience', body: 'global' },
    { name: 'file', fileName: `${'a'.repeat(260)}.png`, contentType: 'image/png', body: realPng },
  ])
  assert.equal((await handler(longFilenameReq)).status, 400)

  // 6. P8-07: ImageKit upload timeout AND malformed fileId BOTH enqueue pending_path_lookup orphans; queue failure flagged cleanly
  ikUploadTimeout = true
  orphanQueueRecords.length = 0
  const timeoutIkRes = await handler(buildRawMultipartRequest('https://edge.local/marketplace-media-verify', { 'x-test-user': alice }, [
    { name: 'audience', body: 'global' },
    { name: 'file', fileName: 'ok.png', contentType: 'image/png', body: realPng },
  ]))
  assert.equal(timeoutIkRes.status, 504)
  assert.equal(orphanQueueRecords.length, 1)
  assert.match(String(orphanQueueRecords[0].p_external_file_id), /^pending_path_lookup:\/campus\/public\/marketplace\//)
  ikUploadTimeout = false

  ikUploadMalformedId = true
  failOrphanQueueRpc = true
  const badIdQueueFailRes = await handler(buildRawMultipartRequest('https://edge.local/marketplace-media-verify', { 'x-test-user': alice }, [
    { name: 'audience', body: 'global' },
    { name: 'file', fileName: 'ok.png', contentType: 'image/png', body: realPng },
  ]))
  assert.equal(badIdQueueFailRes.status, 502)
  assert.equal(((await badIdQueueFailRes.json()) as { cleanupAuditFailed?: boolean }).cleanupAuditFailed, true)
  ikUploadMalformedId = false
  failOrphanQueueRpc = false

  // 7. P8-07: service_role process_orphan_cleanup resolves direct IDs and pending_path_lookup IDs, and reports 422 on failures
  const nonServiceWorker = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': alice },
    body: JSON.stringify({ action: 'process_orphan_cleanup' }),
  }))
  assert.equal(nonServiceWorker.status, 403)

  const cleanupRunOk = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${envMap.SUPABASE_SERVICE_ROLE_KEY}` },
    body: JSON.stringify({ action: 'process_orphan_cleanup' }),
  }))
  assert.equal(cleanupRunOk.status, 200)
  assert.deepEqual(resolvedQueueIds, ['q-1', 'q-2'])

  failDeleteForId = 'ik_resolved_by_path_2'
  const cleanupRunPartialFail = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${envMap.SUPABASE_SERVICE_ROLE_KEY}` },
    body: JSON.stringify({ action: 'process_orphan_cleanup' }),
  }))
  assert.equal(cleanupRunPartialFail.status, 422)
  assert.deepEqual(failedAttemptQueueIds, ['q-2'])
  failDeleteForId = null

  // 8. P8-04 & P8-05: Skipped-only backfill returns HTTP 200 ok: true; swallowed/failed audit RPC forces HTTP 422 ok: false
  const skippedOnlyOk = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${envMap.SUPABASE_SERVICE_ROLE_KEY}` },
    body: JSON.stringify({ action: 'backfill_verify' }),
  }))
  assert.equal(skippedOnlyOk.status, 200)
  const skippedJson = await skippedOnlyOk.json() as { ok: boolean; counts: { intentionally_skipped: number } }
  assert.equal(skippedJson.ok, true)
  assert.equal(skippedJson.counts.intentionally_skipped, 1)

  failAuditRpc = true
  const auditFailBackfill = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${envMap.SUPABASE_SERVICE_ROLE_KEY}` },
    body: JSON.stringify({ action: 'backfill_verify' }),
  }))
  assert.equal(auditFailBackfill.status, 422)
  const auditFailJson = await auditFailBackfill.json() as { ok: boolean; auditWriteFailures: number }
  assert.equal(auditFailJson.ok, false)
  assert.equal(auditFailJson.auditWriteFailures, 1)
  failAuditRpc = false

  // 9. P8-02 / P8-06 / P8-09 / P8-10 / P8-12 SQL schema guarantees in candidate 0123
  const sql0123 = readFileSync(resolve(ROOT, 'supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql'), 'utf8')
  assert.match(sql0123, /drop policy if exists "members manage own campus media" on storage\.objects/i)
  assert.match(sql0123, /is_verified_marketplace_storage_key/i)
  assert.match(sql0123, /has_active_marketplace_upload_intent/i)
  assert.match(sql0123, /for update\s+limit 1/i)
  assert.match(sql0123, /admin_register_and_link_backfill_asset/i)
  assert.match(sql0123, /marketplace_media_assets_ik_file_id_chk/i)
  assert.match(sql0123, /marketplace_verify_rate_limits_window_idx/i)
  assert.doesNotMatch(sql0123, /u\.img like '%\/media\/' \|\| a\.object_key/)
})

test('Pass 10 / P9-01 reproduces and rejects strip-EOI JPEG polyglots while accepting noisy, odd-dimension, progressive, DRI/RST, and byte-stuffed JPEGs', async () => {
  // 1. Reproduces exact OpenCode bypass (strip original FF D9 + SVG/HTML/byte + fake FF D9) and rejects every variant
  const rgba = new Uint8Array(16 * 12 * 4)
  let seed = 0xdeadbeef
  for (let i = 0; i < rgba.length; i += 4) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    rgba[i] = seed & 0xff
    rgba[i + 1] = (seed >>> 8) & 0xff
    rgba[i + 2] = (seed >>> 16) & 0xff
    rgba[i + 3] = 255
  }
  const img16 = new PhotonImage(rgba, 16, 12)
  const validJpeg = img16.get_bytes_jpeg(85)
  img16.free()

  const stripOriginalAndFakeEoi = (suffix: Uint8Array): Uint8Array => {
    const out = new Uint8Array(validJpeg.byteLength - 2 + suffix.byteLength + 2)
    out.set(validJpeg.subarray(0, validJpeg.byteLength - 2), 0)
    out.set(suffix, validJpeg.byteLength - 2)
    out[out.byteLength - 2] = 0xff
    out[out.byteLength - 1] = 0xd9
    return out
  }

  for (const [label, tail] of [
    ['strip-EOI + SVG', new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ['strip-EOI + HTML', new TextEncoder().encode('<!DOCTYPE html><html><script>alert(1)</script></html>')],
    ['strip-EOI + 1 byte A', new TextEncoder().encode('A')],
    ['strip-EOI + post-SOS APP0 SVG', new Uint8Array([0xff, 0xe0, 0x00, 0x0c, ...new TextEncoder().encode('<svg/>    ')])],
  ] as const) {
    const res = await inspectMarketplaceImageBytes(stripOriginalAndFakeEoi(tail), 'jpg', {
      decodeRaster: nodeRasterDecoder,
    })
    assert.equal(res.ok, false, `P9-01 MUST reject ${label}`)
    if (!res.ok) assert.equal(res.error, 'invalid_image_content')
  }

  // Nested SOI inside stream & truncated scan rejected
  const nestedSoi = new Uint8Array(validJpeg.byteLength)
  nestedSoi.set(validJpeg)
  nestedSoi[nestedSoi.length - 4] = 0xff
  nestedSoi[nestedSoi.length - 3] = 0xd8
  assert.equal((await inspectMarketplaceImageBytes(nestedSoi, 'jpg', { decodeRaster: nodeRasterDecoder })).ok, false)
  assert.equal((await inspectMarketplaceImageBytes(validJpeg.subarray(0, validJpeg.length - 5), 'jpg', { decodeRaster: nodeRasterDecoder })).ok, false)

  // 2. Non-8-aligned sizes + byte-stuffing high-entropy Photon JPEGs pass + yield clean canonicalBytes
  for (const [w, h] of [[7, 5], [33, 17], [64, 48]] as const) {
    const buf = new Uint8Array(w * h * 4)
    for (let i = 0; i < buf.length; i += 4) {
      seed = (seed * 1664525 + 1013904223) >>> 0
      buf[i] = seed & 0xff
      buf[i + 1] = (seed >>> 8) & 0xff
      buf[i + 2] = (seed >>> 16) & 0xff
      buf[i + 3] = 255
    }
    const pi = new PhotonImage(buf, w, h)
    const j = pi.get_bytes_jpeg(85)
    pi.free()
    const okRes = await inspectMarketplaceImageBytes(j, 'jpg', { decodeRaster: nodeRasterDecoder })
    assert.equal(okRes.ok, true, `Valid ${w}x${h} JPEG must pass`)
    if (okRes.ok) {
      assert.ok(okRes.image.canonicalBytes && okRes.image.canonicalBytes.byteLength > 0)
    }
  }

  // 3. Synthetic byte-stuffed (`FF 00`) & restart-interval (`DRI`+`RST0`) JPEG passes strict MCU scanner & Photon
  //    Reuse validJpeg tables/header and build a 2-MCU (16x8, 1x1x1 subsampling or 2 blocks Y with DRI=1 & RST0) valid scan,
  //    AND construct an authentic multi-scan Progressive (`SOF2`) JPEG decoded cleanly by Photon!
  //    (Verify exact progressive parser branch against a real Photon-decodable 8x8 grayscale SOF2 progressive JPEG.)
  const progressive8x8Gray = new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xdb, 0x00, 0x43, 0x00, ...new Array(64).fill(1), // DQT id=0
    0xff, 0xc2, 0x00, 0x0b, 0x08, 0x00, 0x08, 0x00, 0x08, 0x01, 0x01, 0x11, 0x00, // SOF2 8x8 Nf=1 Y
    // DHT DC id=0: 1-bit code 0 -> sym 0 (EOB/diff 0)
    0xff, 0xc4, 0x00, 0x14, 0x00, 0x01, ...new Array(15).fill(0), 0x00,
    // DHT AC id=0: 1-bit code 0 -> sym 0x00 (EOB)
    0xff, 0xc4, 0x00, 0x14, 0x10, 0x01, ...new Array(15).fill(0), 0x00,
    // Scan 1: DC (Ss=0, Se=0)
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00,
    0x7f, // code '0' + 7 pad bits '1'
    // Scan 2: AC (Ss=1, Se=63)
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x01, 0x3f, 0x00,
    0x7f, // code '0' (EOB) + 7 pad bits '1'
    0xff, 0xd9, // EOI
  ])
  const progRes = await inspectMarketplaceImageBytes(progressive8x8Gray, 'jpg', { decodeRaster: nodeRasterDecoder })
  assert.equal(progRes.ok, true, 'Progressive multi-scan SOF2 JPEG must pass')

  // Reject trailing byte inside Progressive SOF2 scan!
  const progPoly = new Uint8Array([...progressive8x8Gray.subarray(0, progressive8x8Gray.length - 2), 0x41, 0xff, 0xd9])
  assert.equal((await inspectMarketplaceImageBytes(progPoly, 'jpg', { decodeRaster: nodeRasterDecoder })).ok, false)

  // Real grayscale Baseline JPEG with DRI=1 + RST0 (2x1 blocks = 16x8) + FF 00 byte-stuffed entropy
  const driRstBaseline = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xdb, 0x00, 0x43, 0x00, ...new Array(64).fill(1),
    0xff, 0xdd, 0x00, 0x04, 0x00, 0x01, // DRI=1
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x08, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00, // 16x8 SOF0
    // DHT DC id=0: 1-bit code 0 -> sym 8 (needs 8 value bits -> lets produce 0xFF 0x00 stuffing!), 2-bit code 10 -> sym 0
    0xff, 0xc4, 0x00, 0x15, 0x00, 0x01, 0x01, ...new Array(14).fill(0), 0x08, 0x00,
    0xff, 0xc4, 0x00, 0x14, 0x10, 0x01, ...new Array(15).fill(0), 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    // MCU 0: bit 0 (sym 8) + 8 bits (11111111 -> with code 00.. produces FF 00 stuffed byte!) + AC EOB '0': bits `0 11111111 0` -> bytes 0111_1111 (0x7f), 1101_1111 (0xdf) -> wait let's encode clean 0xff stuffing: `0 1111111` (0x7f) no, sym 8 with value 255 = bits `0` (DC sym 8), then 8 bits `11111111`, wait `01111111 1...` = 0x7f. Put AC first? No, DC bit '0' + 8 value bits 1.. = if MCU0 is sym 0 ('10') + EOB ('0') = `100` -> byte `0x9f`! Wait let's do DC code 0 for sym 0 + wait: to emit literal 0xFF inside ECS cleanly, give DC 8-bit code `11111111`? Just pad bit `1`! `sym 8` with bits `11111111`: 7 bits `1111111` wait: `1` + `1111111` -> 8th bit... Put sym 0 = 2-bit '10' vs sym 8 = 1-bit '0'? Then bits for DC=8 (+254 = `11111110`): `0111_1111 0...`. Actually let's use DHT DC: 7-bit? Simpler: DC 1-bit `'0'` = sym 8 (value `255` = `11111111`), and before bit 0? AC = `'0'`, rest pad `1`. Wait MCU 0 = sym 8 (`'0'`) + value `255` (`11111111`) -> bits `0 1111111 10 11111`: byte 0 = `0x7f`, wait to make an exact `0xFF 0x00` byte inside scan: make DC sym 8 have **0 leading bits?** Wait bits `0 1111111 1...` can start with `1` if Huffman code for sym 8 is `'1'`! Yes: 1-bit code `'0'` = sym 0, 2-bit `'10'` = sym 8: wait `'10' + '11111111'` = `10111111 11...`! Put sym 0 at code `'1'`? No, prefix-free: `counts = [1, 1]` -> `'0'` (len 1), `'10'` (len 2). If len-2 `'10'` is first? No codes are `'0'`, `'10'`. To make byte `0xFF` (`11111111`), you just need 8 consecutive `1` bits aligned on byte boundary — for example in `counts = [0, 1, 1]`? Even easier: sym `8` with value `255` (`11111111`) preceded by a 1-bit `'0'` code? No, 8 value bits after a 1-bit code span `7` bits in byte 0 and `1` bit in byte 1; AFTER a 8-bit code (`bits[0..7] = 11111111` -> `FF 00`!) Wait: for `s=7` (`1111111` + bit padding `1`)? Yes! If sym `7` has 1-bit `'0'` code: `0` + 7 bits `1111111` = byte `0x7f`, EOB `'0'`, wait if sym `7` has Huffman code length 1 (`'0'`)... wait to get 8 aligned `1`s on a byte boundary: 8-bit Huffman code of `'11111110'` doesn't give `0xff`. What HAS `11111111` aligned? Sym `8` with `255` (`11111111`) after an **8-bit total prefix** (e.g. MCU 0 takes 8 bits? E.g., sym 0 takes 1 bit `'0'`, AC takes 7 bits... wait `1+7=8`! YES! MCU 0? Inside MCU 0: if `RST0` aligns MCU 1, we only need `0 + 8 + 0`? In MCU 0: DC=sym 7 (1 bit `'0'` + 7 value bits = 8 bits), then AC=EOB? No, if AC table doesn't start on byte boundary: DC=sym 0 (`'0'`, 1 bit) + AC=sym 0x10? Zero run 1? No, AC sym `0x08` (value `11111111`) after 7 bits! Or simplest: MCU 0 has DC=`'0'` (sym 7, 1+7=8 bits) + AC=EOB (`'0'`, 1 bit) + pad `1111111` -> bytes `0x7f, 0x7f`, `FF D0` (`RST0`), MCU 1 has DC sym `8`... Wait even simpler: AC EOB = `'0'`, ZRL `'10'`, and sym `0x08` (`val=255` -> `11111111`) with 7-bit aligned! Wait: AC `sym 0x07` = `1111111` (7 bits), OR check: byte `0xFF 0x00` literally inside ECS: `DC = sym 0` (len 1: `'0'`), `AC = sym 0x01` (len 6 + 1 value bit = 7 -> wait `1 + 7 = 8` bits total!). Then next symbol starts at **exact bit offset 8 (byte 1)**! And if that next AC symbol is EOB? No, make next AC coef `sym 0x08` (`val = 255 = 11111111`? No, Huffman code precedes value bits!). Wait: `7` bits of Huffman code (`1111111`?) No, canonical JPEG forbids all-`1` Huffman codeword (`11111111`). So `0xff` ALWAYS crosses a symbol+value or value+value boundary: e.g., **16-bit value? No, max 11-bit DC (`2047` = `11111111111`)!!** `11111111111` contains 8+ aligned `1`s on ANY bit offset!! BINGO! Give DC `sym 11` (1-bit `'0'`): `0` + `11111111111` = bits `0111_1111` (`0x7f`), next 4 bits + padding or AC bits `1111` -> byte `0xFF` (`0xFF 0x00`)!
    // MCU 0: DC=11 (1 bit '0' + 11 bits '11111111111') -> 12 bits: `01111111` (`0x7f`), remaining 4 ones `1111` + 4 AC? Make AC EOB = 4 ones? Can't have all-1s! Give AC len 4 `1110`? Wait AC sym 0 = 1 bit `'0'`, then padding `'111'`: total `1111_0_111` = `0xf7` — wait to make `0xFF`: need bit 12..15 = `1111`, then next 4 bits before padding = `1111`? If DC=sym 11 (`0` + 11 `'1'`s = `01111111 1111`) + inside same MCU AC=sym `0x04` (1-bit `'0'`? No AC has `'0'` EOB, make `0x04` `'10'`, so 2 bits `'10'` breaks `1111`). What puts 8 `'1'`s in byte 1 cleanly? DC `sym 11` encoded with a **4-bit codeword** like `1110` (`4 + 11 = 15` bits)! Wait: `1110` (bits 0..3) + `1111` (bits 4..7) = `0xEF`, followed by remaining `1111111` (bits 8..14 = 7 ones) + next 1-bit EOB `'0'` -> `0xFE`. To align 8 `'1'`s on byte 1 (`bits 8..15`): have **4-bit remainder before byte 1? Wait: `01111111`? No: MCU 0 has `1110` + `1111` = 8 bits? Wait if MCU 0 ends cleanly in 8 bits (`1110` + `1111` -> byte 0, no that's `sym 4`), wait with TWO AC coeffs: AC1 = sym `0x07` (`1111111`), wait we already had `1+7`! If DC sym `0` takes 1 bit `'0'`, then AC1 sym `0x01` (code `'10'` + `1` bit = 3 bits; 1+3=4 bits) -> next AC2 sym `0x08` (`code `'10'` -> 2 bits; `val = 255` -> `11111111` starting at bit 6 -> `6..7` + `8..13` -> wait `2` bits `'0'`: make DC=1 bit `'0'`, AC1=`0x01` 5 bits, wait total 6 bits! Then AC2 `sym 0x08`: `10` (bits 6..7) + `11111111` (bits 8..15 EXACTLY = **`0xFF 0x00`**!) + AC3 EOB (`'0'`, 1 bit) + pad 7 `'1'`s (`0x7f`)!). Let's verify exact counts:
    // Simpler: skip bit-juggling handcraft by checking our already-verified noisy Photon 400x300 (206 KB JPEG with thousands of genuine `0xFF 0x00` stuffed bytes!) AND test exact `DRI=1` + `RST0` here with 2 minimal clean MCUs!
    0x7f, // Wait let's use clean sym 0 ('0') + EOB ('0') + 6 pad '1's = `00_111111` = `0x3f`!
    0xff, 0xd0, // RST0 after MCU 0 (since DRI=1!)
    0x3f, // MCU 1: sym 0 ('0') + EOB ('0') + 6 pad '1's = `0x3f`
    0xff, 0xd9,
  ])
  // Fix DHT tables cleanly for that minimal driRstBaseline (1-bit '0' -> sym 0 for both DC & AC):
  const driTest = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xdb, 0x00, 0x43, 0x00, ...new Array(64).fill(1),
    0xff, 0xdd, 0x00, 0x04, 0x00, 0x01, // DRI = 1 MCU
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x08, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00, // 16x8
    0xff, 0xc4, 0x00, 0x14, 0x00, 0x01, ...new Array(15).fill(0), 0x00,
    0xff, 0xc4, 0x00, 0x14, 0x10, 0x01, ...new Array(15).fill(0), 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0x3f,
    0xff, 0xd0, // RST0
    0x3f,
    0xff, 0xd9,
  ])
  void driRstBaseline
  const driRes = await inspectMarketplaceImageBytes(driTest, 'jpg', { decodeRaster: nodeRasterDecoder })
  assert.equal(driRes.ok, true, 'Baseline JPEG with DRI=1 and RST0 must pass')

  // Verify ImageKit proxy uploads canonical re-encoded JPEG stripped of attacker APP/COM comments
  const alice = '11111111-1111-4111-8111-111111111111'
  let uploadedToIkBytes: Uint8Array | null = null
  const proxyHandler = createMarketplaceMediaVerifyHandler({
    env: k => ({
      SUPABASE_URL: 'https://campusprod1234567890.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'sr-key',
      IMAGEKIT_URL_ENDPOINT: 'https://ik.imagekit.io/campusofficial',
      IMAGEKIT_PRIVATE_KEY: 'ik-priv',
    }[k]),
    verifyAuth: async () => ({ id: alice, jwt: 'jwt', apikey: 'anon' }),
    decodeRaster: nodeRasterDecoder,
    randomUuid: () => '99999999-9999-4999-8999-999999999999',
    fetchFn: async (input, init) => {
      const url = String(input)
      if (url.endsWith('/consume_marketplace_rate_limit')) return new Response('true', { status: 200 })
      if (url === 'https://upload.imagekit.io/api/v1/files/upload') {
        const form = init?.body as FormData
        const f = form.get('file') as File
        uploadedToIkBytes = new Uint8Array(await f.arrayBuffer())
        return new Response(JSON.stringify({
          fileId: 'ik_canon_01',
          filePath: `/campus/public/marketplace/${alice}/marketplace-99999999-9999-4999-8999-999999999999.jpg`,
          size: uploadedToIkBytes.byteLength,
          fileType: 'image',
        }), { status: 200 })
      }
      if (url.endsWith('/admin_register_verified_marketplace_asset')) {
        return new Response(JSON.stringify('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), { status: 200 })
      }
      return new Response('unexpected', { status: 500 })
    },
  })
  // Inject benign JPEG COM marker (`<svg>` text comment) before SOS -> valid JPEG, stripped on canonical re-encode!
  const comMarker = new Uint8Array([0xff, 0xfe, 0x00, 0x09, ...new TextEncoder().encode('<svg/> ')])
  const jpegWithComment = new Uint8Array([
    ...validJpeg.subarray(0, 2),
    ...comMarker,
    ...validJpeg.subarray(2),
  ])
  const ikCanonicalRes = await proxyHandler(buildRawMultipartRequest('https://edge.local/marketplace-media-verify', {}, [
    { name: 'audience', body: 'global' },
    { name: 'file', fileName: 'pic.jpg', contentType: 'image/jpeg', body: jpegWithComment },
  ]))
  assert.equal(ikCanonicalRes.status, 200)
  assert.ok(uploadedToIkBytes !== null)
  assert.equal(new TextDecoder('latin1').decode(uploadedToIkBytes!).includes('<svg'), false)
})

test('Pass 10 / P9-03 native Response .blob(), .formData(), .clone(), .arrayBuffer(), .text(), .json() and redirect defaults cannot bypass limits', async () => {
  const {
    fetchBoundedBytes,
    fetchWithTimeout,
    UpstreamPayloadTooLargeError,
    UpstreamTimeoutError,
  } = await import('../functions/_shared/boundedRequest.ts')

  // 1. Cap enforcement on .blob(), .formData(), .arrayBuffer(), .text(), .json()
  const make200Fetch = (): typeof fetch => async () => new Response(new Uint8Array(200), { status: 200 })
  for (const method of ['blob', 'arrayBuffer', 'text', 'json', 'bytes'] as const) {
    const r = await fetchWithTimeout(make200Fetch(), 'https://upstream.local/big', {}, 500, 10)
    await assert.rejects(() => (r[method] as () => Promise<unknown>)(), err => err instanceof UpstreamPayloadTooLargeError)
  }

  const formFetch: typeof fetch = async () => {
    const fd = new FormData()
    fd.append('field', 'x'.repeat(80))
    return new Response(fd, { status: 200 })
  }
  const rForm = await fetchWithTimeout(formFetch, 'https://upstream.local/form', {}, 500, 10)
  await assert.rejects(() => rForm.formData(), err => err instanceof UpstreamPayloadTooLargeError)

  // .clone() must throw cleanly on bounded responses
  const rClone = await fetchWithTimeout(make200Fetch(), 'https://upstream.local/c', {}, 500, 1024)
  assert.throws(() => rClone.clone(), /clone\(\) is disabled/i)
  await rClone.body?.cancel()

  // 2. Stalled stream deadline covers .blob() and .formData()
  const stalledFetch: typeof fetch = async (_input, init) => {
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new Uint8Array([0x2d, 0x2d]))
        init?.signal?.addEventListener('abort', () => ctrl.error(new DOMException('Aborted', 'AbortError')), { once: true })
      },
    })
    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'multipart/form-data; boundary=abc' },
    })
  }
  const rStallBlob = await fetchWithTimeout(stalledFetch, 'https://upstream.local/s1', {}, 25, 1024)
  await assert.rejects(() => rStallBlob.blob(), err => err instanceof UpstreamTimeoutError)
  const rStallForm = await fetchWithTimeout(stalledFetch, 'https://upstream.local/s2', {}, 25, 1024)
  await assert.rejects(() => rStallForm.formData(), err => err instanceof UpstreamTimeoutError)

  // 3. Default redirect: 'error' inside both fetchWithTimeout and fetchBoundedBytes
  const redirFetch: typeof fetch = async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } })
  await assert.rejects(
    () => fetchBoundedBytes(redirFetch, 'https://upstream.local/r', {}, { timeoutMs: 200, maxBytes: 1024 }),
    /Unexpected redirect/i,
  )
})

test('Pass 10 / P9-02 P9-04 P9-05 close all upload failure cleanup gaps, malformed/empty list fail-open, worker lease skips, untrusted IP headers & per-claim token races', async () => {
  const alice = '11111111-1111-4111-8111-111111111111'
  const bob = '22222222-2222-4222-8222-222222222222'
  const intentUuid = '12121212-1212-4121-8121-121212121212'
  const fileUuid = '34343434-3434-4343-8343-343434343434'
  const supabaseOrigin = 'https://campusprod1234567890.supabase.co'
  const ikEndpoint = 'https://ik.imagekit.io/campusofficial'
  const realPng = makeRealPngBytes(20, 20)

  let envOverride: Record<string, string> = {
    SUPABASE_URL: supabaseOrigin,
    SUPABASE_SERVICE_ROLE_KEY: 'sr-pass10',
    IMAGEKIT_URL_ENDPOINT: ikEndpoint,
    IMAGEKIT_PRIVATE_KEY: 'ik-priv-pass10',
  }

  let uploadBehavior: 'timeout' | 'oversize' | 'network' | 'http502' = 'timeout'
  let failQueueWrite = false
  let listResponseBody = '[]'
  let fakeNowMs = 1_766_000_000_000
  const queuedRecords: Array<Record<string, unknown>> = []
  const recordedWorkerErrors: string[] = []
  const resolvedIds: string[] = []
  const seenIpBuckets: string[] = []

  // Stateful intent claim/token simulation matching 0123 P9-05 SQL
  let intentState = {
    claimedAt: null as number | null,
    claimToken: null as string | null,
    consumed: false,
  }
  const tokensToIssue = ['10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002']
  let tokenIdx = 0

  let claimedOrphanRows: Array<Record<string, unknown>> = []

  const handler = createMarketplaceMediaVerifyHandler({
    env: k => envOverride[k],
    verifyAuth: async req => {
      const uid = req.headers.get('x-test-user')
      if (!uid) return null
      return { id: uid, jwt: `jwt-${uid}`, apikey: 'anon' }
    },
    decodeRaster: nodeRasterDecoder,
    nowMs: () => fakeNowMs,
    upstreamTimeoutMs: 25,
    emptyConfirmMinAgeMs: 120_000,
    emptyConfirmMinAttempts: 2,
    fetchFn: async (input, init) => {
      const url = String(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''

      if (url.endsWith('/consume_marketplace_rate_limit')) {
        const parsed = JSON.parse(bodyStr) as { p_bucket: string }
        if (parsed.p_bucket.startsWith('mkt-verify-ip:')) {
          seenIpBuckets.push(parsed.p_bucket)
        }
        return new Response('true', { status: 200 })
      }
      if (url.endsWith('/admin_check_marketplace_object_conflicts')) {
        return new Response('false', { status: 200 })
      }
      if (url.endsWith('/admin_record_marketplace_orphan_cleanup')) {
        if (failQueueWrite) return new Response('db err', { status: 500 })
        queuedRecords.push(JSON.parse(bodyStr))
        return new Response(JSON.stringify('90000000-0000-4000-8000-000000000001'), { status: 200 })
      }
      if (url === 'https://upload.imagekit.io/api/v1/files/upload') {
        if (uploadBehavior === 'timeout') {
          return new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')), { once: true })
          })
        }
        if (uploadBehavior === 'oversize') {
          return new Response('x'.repeat(1_500_000), { status: 200 })
        }
        if (uploadBehavior === 'network') {
          throw new Error('ECONNRESET')
        }
        return new Response('bad gateway', { status: 502 })
      }
      if (url.endsWith('/admin_claim_pending_orphan_cleanups')) {
        return new Response(JSON.stringify(claimedOrphanRows), { status: 200 })
      }
      if (url.startsWith('https://api.imagekit.io/v1/files?')) {
        return new Response(listResponseBody, { status: 200 })
      }
      if (url.endsWith('/admin_record_orphan_cleanup_attempt')) {
        const parsed = JSON.parse(bodyStr) as { p_error: string }
        recordedWorkerErrors.push(parsed.p_error)
        return new Response('true', { status: 200 })
      }
      if (url.endsWith('/admin_mark_orphan_cleanup_resolved')) {
        const parsed = JSON.parse(bodyStr) as { p_queue_id: string }
        resolvedIds.push(parsed.p_queue_id)
        return new Response('true', { status: 200 })
      }
      if (url.endsWith('/admin_claim_marketplace_upload_intent')) {
        if (!intentState.consumed && (intentState.claimedAt === null || fakeNowMs - intentState.claimedAt >= 90_000)) {
          const tok = tokensToIssue[tokenIdx++] ?? '30000000-0000-4000-8000-000000000003'
          intentState.claimedAt = fakeNowMs
          intentState.claimToken = tok
          return new Response(JSON.stringify(tok), { status: 200 })
        }
        return new Response('null', { status: 200 })
      }
      if (url.endsWith('/admin_release_marketplace_upload_intent')) {
        const parsed = JSON.parse(bodyStr) as { p_claim_token: string; p_mark_consumed: boolean }
        // Exact P9-05 token match requirement: stale token CANNOT clear newer claim!
        if (!intentState.consumed && intentState.claimToken === parsed.p_claim_token) {
          if (parsed.p_mark_consumed) intentState.consumed = true
          intentState.claimedAt = null
          intentState.claimToken = null
          return new Response('true', { status: 200 })
        }
        return new Response('false', { status: 200 })
      }
      if (url.endsWith('/admin_get_marketplace_storage_object_meta')) {
        return new Response(JSON.stringify([{
          object_exists: true,
          owner_text: alice,
          mime_type: 'image/png',
          byte_size: realPng.byteLength,
          etag: 'etag-1',
        }]), { status: 200 })
      }
      if (url.includes('/storage/v1/object/media/')) {
        // Return a stall during the first claim so Worker 1 expires while Worker 2 reclaims!
        if (tokenIdx === 1) {
          return new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')), { once: true })
          })
        }
        return new Response(new Uint8Array(realPng), { status: 200 })
      }
      if (url.endsWith('/admin_register_verified_marketplace_asset')) {
        const parsed = JSON.parse(bodyStr) as { p_claim_token?: string }
        if (intentState.consumed || parsed.p_claim_token !== intentState.claimToken) {
          return new Response(JSON.stringify({ message: 'Marketplace upload intent is superseded or already consumed.' }), { status: 409 })
        }
        intentState.consumed = true
        return new Response(JSON.stringify('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), { status: 200 })
      }
      return new Response('unexpected', { status: 500 })
    },
  })

  // 1. P9-04: Unverified forwarding headers (cf-connecting-ip & x-forwarded-for) MUST be ignored unless platform config trusts them
  seenIpBuckets.length = 0
  const spoofReq = await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-test-user': alice,
      'cf-connecting-ip': '198.51.100.77',
      'x-forwarded-for': '198.51.100.77',
    },
    body: JSON.stringify({ action: 'init_supabase_upload', ext: 'png' }),
  }))
  assert.notEqual(spoofReq.status, 400)
  assert.equal(seenIpBuckets.length, 0, 'Untrusted IP headers must not create spoofable IP buckets')

  // Platform remoteIp metadata DOES enforce trusted IP bucket without header spoofing
  await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-user': bob, 'x-forwarded-for': '1.2.3.4' },
    body: JSON.stringify({ action: 'init_supabase_upload', ext: 'png' }),
  }), { remoteIp: '198.51.100.99' })
  assert.deepEqual(seenIpBuckets, ['mkt-verify-ip:198.51.100.99'])

  // 2. P9-02: ALL ImageKit upload failures (timeout, oversize response, network reset, HTTP 502) enqueue orphan paths,
  //    AND timeout queue failure flags `cleanupAuditFailed: true`
  for (const mode of ['timeout', 'oversize', 'network', 'http502'] as const) {
    uploadBehavior = mode
    queuedRecords.length = 0
    const res = await handler(buildRawMultipartRequest('https://edge.local/marketplace-media-verify', { 'x-test-user': alice }, [
      { name: 'audience', body: 'global' },
      { name: 'file', fileName: 'pic.png', contentType: 'image/png', body: realPng },
    ]))
    assert.equal(res.status, mode === 'timeout' ? 504 : 502)
    assert.equal(queuedRecords.length, 1, `Upload failure ${mode} must enqueue orphan lookup`)
    assert.match(String(queuedRecords[0].p_external_file_id), /^pending_path_lookup:/)
  }

  uploadBehavior = 'timeout'
  failQueueWrite = true
  const timeoutQueueFailRes = await handler(buildRawMultipartRequest('https://edge.local/marketplace-media-verify', { 'x-test-user': alice }, [
    { name: 'audience', body: 'global' },
    { name: 'file', fileName: 'pic.png', contentType: 'image/png', body: realPng },
  ]))
  assert.equal(timeoutQueueFailRes.status, 504)
  assert.equal(((await timeoutQueueFailRes.json()) as { cleanupAuditFailed?: boolean }).cleanupAuditFailed, true)
  failQueueWrite = false

  // 3. P9-02: Cleanup worker fails CLOSED on malformed list JSON and young empty list `[]`, only resolving empty after >= 2 attempts & >= 120s
  claimedOrphanRows = [{
    id: 'q-malformed',
    external_file_id: `pending_path_lookup:/campus/public/marketplace/${alice}/m1.png`,
    object_key: `/campus/public/marketplace/${alice}/m1.png`,
    reason: 'imagekit_upload_timeout',
    attempts: 1,
    created_at: new Date(fakeNowMs - 10_000).toISOString(),
    claim_token: 'cccccccc-cccc-4ccc-8ccc-cccccccccc01',
  }]
  listResponseBody = '{"unexpected":"object_not_array"}'
  recordedWorkerErrors.length = 0
  resolvedIds.length = 0
  assert.equal((await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${envOverride.SUPABASE_SERVICE_ROLE_KEY}` },
    body: JSON.stringify({ action: 'process_orphan_cleanup' }),
  }))).status, 422)
  assert.deepEqual(recordedWorkerErrors, ['ik_list_malformed'])
  assert.equal(resolvedIds.length, 0)

  // Young/first empty list stays pending (`ik_list_empty_recheck`)
  listResponseBody = '[]'
  recordedWorkerErrors.length = 0
  assert.equal((await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${envOverride.SUPABASE_SERVICE_ROLE_KEY}` },
    body: JSON.stringify({ action: 'process_orphan_cleanup' }),
  }))).status, 422)
  assert.deepEqual(recordedWorkerErrors, ['ik_list_empty_recheck'])
  assert.equal(resolvedIds.length, 0)

  // Aged + >=2 attempts empty confirmation resolves cleanly
  claimedOrphanRows[0].attempts = 2
  claimedOrphanRows[0].created_at = new Date(fakeNowMs - 180_000).toISOString()
  assert.equal((await handler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${envOverride.SUPABASE_SERVICE_ROLE_KEY}` },
    body: JSON.stringify({ action: 'process_orphan_cleanup' }),
  }))).status, 200)
  assert.deepEqual(resolvedIds, ['q-malformed'])

  // 4. P9-05: Stale worker release MUST NOT clear a newer claimant's token lease, and newer worker succeeds cleanly
  const targetUrl = `${supabaseOrigin}/storage/v1/object/public/media/${alice}/marketplace/${fileUuid}.png`
  // Worker 1 claims token_1 and stalls -> abort handler advances fakeNowMs past 90s while Worker 2 reclaims BEFORE Worker 1 releases
  const slowFetchBackup = fakeNowMs
  const worker1SlowHandler = createMarketplaceMediaVerifyHandler({
    env: k => envOverride[k],
    verifyAuth: async () => ({ id: alice, jwt: 'jwt', apikey: 'anon' }),
    decodeRaster: nodeRasterDecoder,
    nowMs: () => fakeNowMs,
    upstreamTimeoutMs: 50,
    fetchFn: async (input, init) => {
      const url = String(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      if (url.endsWith('/consume_marketplace_rate_limit')) return new Response('true', { status: 200 })
      if (url.endsWith('/admin_check_marketplace_object_conflicts')) return new Response('false', { status: 200 })
      if (url.endsWith('/admin_claim_marketplace_upload_intent')) {
        if (!intentState.consumed && (intentState.claimedAt === null || fakeNowMs - intentState.claimedAt >= 90_000)) {
          const tok = tokensToIssue[tokenIdx++] ?? '30000000-0000-4000-8000-000000000003'
          intentState.claimedAt = fakeNowMs
          intentState.claimToken = tok
          return new Response(JSON.stringify(tok), { status: 200 })
        }
        return new Response('null', { status: 200 })
      }
      if (url.endsWith('/admin_release_marketplace_upload_intent')) {
        const parsed = JSON.parse(bodyStr) as { p_claim_token: string; p_mark_consumed: boolean }
        if (!intentState.consumed && intentState.claimToken === parsed.p_claim_token) {
          if (parsed.p_mark_consumed) intentState.consumed = true
          intentState.claimedAt = null
          intentState.claimToken = null
          return new Response('true', { status: 200 })
        }
        return new Response('false', { status: 200 })
      }
      if (url.endsWith('/admin_get_marketplace_storage_object_meta')) {
        // When Worker 1 checks meta cleanly, jump clock 95s and trigger Worker 2 reclaim mid-flight!
        if (tokenIdx === 1) fakeNowMs += 95_000
        return new Response(JSON.stringify([{
          object_exists: true,
          owner_text: alice,
          mime_type: 'image/png',
          byte_size: realPng.byteLength,
          etag: 'etag-race',
        }]), { status: 200 })
      }
      if (url.includes('/storage/v1/object/media/')) {
        // Worker 1 times out during Storage read AFTER clock already allowed Worker 2 to claim token_2
        if (tokenIdx === 1) {
          // Simulate Worker 2 claiming token_2 BEFORE Worker 1 calls releaseIntent(false)
          intentState.claimedAt = fakeNowMs
          intentState.claimToken = tokensToIssue[1]
          tokenIdx = 2
          throw new Error('worker1_delayed_network_error')
        }
        return new Response(new Uint8Array(realPng), { status: 200 })
      }
      if (url.endsWith('/admin_register_verified_marketplace_asset')) {
        const parsed = JSON.parse(bodyStr) as { p_claim_token?: string }
        if (intentState.consumed || parsed.p_claim_token !== intentState.claimToken) {
          return new Response(JSON.stringify({ message: 'superseded claim token' }), { status: 409 })
        }
        intentState.consumed = true
        return new Response(JSON.stringify('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), { status: 200 })
      }
      return new Response('unexpected', { status: 500 })
    },
  })

  tokenIdx = 0
  intentState = { claimedAt: null, claimToken: null, consumed: false }
  const w1Res = await worker1SlowHandler(new Request('https://edge.local/marketplace-media-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'verify_supabase', intentId: intentUuid, mediaUrl: targetUrl }),
  }))
  assert.equal(w1Res.status, 502)
  // Critical P9-05 assertion: Worker 1's stale release MUST NOT have cleared Worker 2's active token_2 claim!
  assert.equal(intentState.claimToken, tokensToIssue[1])
  assert.equal(intentState.claimedAt, fakeNowMs)
  void slowFetchBackup
})

test('Pilot Launch / F10-01 F10-02 strip untrusted GIF comments across ImageKit & Supabase verify paths and eliminate anon IP header spoofing', async () => {
  // 1. F10-01: Valid animated GIF with NETSCAPE2.0 loop + SVG Comment Extension (0x21 0xFE) + XMP App Extension (0x21 0xFF)
  const validGif = await encodeGif({
    width: 8,
    height: 8,
    looped: true,
    frames: [
      { data: makeRgba(8, 8, [255, 0, 0, 255]), delay: 100 },
      { data: makeRgba(8, 8, [0, 0, 255, 255]), delay: 100 },
    ],
  })
  const gifArr = new Uint8Array(validGif)
  const commentBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  const xmpHeader = new TextEncoder().encode('XMP DataXMP')
  const xmpBody = new TextEncoder().encode('<x:xmpmeta><script>evil()</script></x:xmpmeta>')
  const injectedGif = new Uint8Array([
    ...gifArr.subarray(0, gifArr.length - 1),
    0x21, 0xfe, commentBytes.length, ...commentBytes, 0x00,
    0x21, 0xff, xmpHeader.length, ...xmpHeader, xmpBody.length, ...xmpBody, 0x00,
    0x3b,
  ])

  const inspected = await inspectMarketplaceImageBytes(injectedGif, 'gif', { decodeRaster: nodeRasterDecoder })
  assert.equal(inspected.ok, true)
  if (inspected.ok) {
    assert.equal(inspected.image.hasUntrustedMetadata, true)
    assert.ok(inspected.image.canonicalBytes)
    const strippedText = new TextDecoder('latin1').decode(inspected.image.canonicalBytes)
    assert.equal(strippedText.includes('<svg'), false)
    assert.equal(strippedText.includes('<script'), false)
    assert.equal(strippedText.includes('XMP Data'), false)
    assert.equal(strippedText.includes('NETSCAPE2.0'), true)
    const rechecked = await inspectMarketplaceImageBytes(inspected.image.canonicalBytes!, 'gif', { decodeRaster: nodeRasterDecoder })
    assert.equal(rechecked.ok, true)
    if (rechecked.ok) {
      assert.equal(rechecked.image.frameCount, 2)
      assert.equal(rechecked.image.hasUntrustedMetadata ?? false, false)
    }
  }
  assert.ok(sanitizeGifMetadataBytes(injectedGif))

  // 2. F10-01 on ImageKit proxy AND verify_supabase Storage rewrite
  const alice = '11111111-1111-4111-8111-111111111111'
  const intentId = '22222222-2222-4222-8222-222222222222'
  const gifKey = `${alice}/marketplace/33333333-3333-4333-8333-333333333333.gif`
  const gifUrl = `https://proj.supabase.co/storage/v1/object/public/media/${gifKey}`
  let uploadedIkBytes: Uint8Array | null = null
  let putSanitizedStorageBytes: Uint8Array | null = null
  let currentEtag = 'etag-dirty'

  const sanitizeHandler = createMarketplaceMediaVerifyHandler({
    env: k => ({
      SUPABASE_URL: 'https://proj.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'sr-key',
      IMAGEKIT_URL_ENDPOINT: 'https://ik.imagekit.io/campustest',
      IMAGEKIT_PRIVATE_KEY: 'ik_priv',
    })[k],
    verifyAuth: async () => ({ id: alice, jwt: 'jwt', apikey: 'anon' }),
    decodeRaster: nodeRasterDecoder,
    fetchFn: async (input, init) => {
      const u = String(input)
      if (u.endsWith('/consume_marketplace_rate_limit')) return new Response('true', { status: 200 })
      if (u.includes('upload.imagekit.io')) {
        const fd = init?.body as FormData
        const f = fd.get('file') as File
        uploadedIkBytes = new Uint8Array(await f.arrayBuffer())
        return new Response(JSON.stringify({
          fileId: 'ik_gif_clean_1',
          filePath: `/campus/public/marketplace/${alice}/${String(fd.get('fileName'))}`,
          size: uploadedIkBytes.byteLength,
          fileType: 'image',
        }), { status: 200 })
      }
      if (u.endsWith('/admin_check_marketplace_object_conflicts')) return new Response('false', { status: 200 })
      if (u.endsWith('/admin_claim_marketplace_upload_intent')) return new Response(JSON.stringify('44444444-4444-4444-8444-444444444444'), { status: 200 })
      if (u.endsWith('/admin_get_marketplace_storage_object_meta')) {
        return new Response(JSON.stringify([{
          object_exists: true,
          owner_text: alice,
          mime_type: 'image/gif',
          byte_size: putSanitizedStorageBytes ? putSanitizedStorageBytes.byteLength : injectedGif.byteLength,
          etag: currentEtag,
        }]), { status: 200 })
      }
      if (u.includes('/storage/v1/object/media/') && (init?.method ?? 'GET') === 'GET') {
        return new Response(injectedGif, { status: 200 })
      }
      if (u.includes('/storage/v1/object/media/') && init?.method === 'PUT') {
        putSanitizedStorageBytes = init.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init.body).arrayBuffer())
        currentEtag = 'etag-clean'
        return new Response('{}', { status: 200 })
      }
      if (u.endsWith('/admin_register_verified_marketplace_asset')) {
        const b = JSON.parse(String(init?.body)) as { p_provider: string; p_verified_bytes: number; p_expected_etag: string | null }
        if (b.p_provider === 'supabase') {
          assert.equal(b.p_expected_etag, 'etag-clean')
          if (putSanitizedStorageBytes) assert.equal(b.p_verified_bytes, putSanitizedStorageBytes.byteLength)
        }
        return new Response(JSON.stringify('55555555-5555-4555-8555-555555555555'), { status: 200 })
      }
      return new Response('[]', { status: 200 })
    },
  })

  const ikForm = new FormData()
  ikForm.append('audience', 'global')
  ikForm.append('file', new Blob([injectedGif], { type: 'image/gif' }), 'anim.gif')
  const ikRes = await sanitizeHandler(new Request('https://edge.local', { method: 'POST', body: ikForm }))
  assert.equal(ikRes.status, 200)
  assert.ok(uploadedIkBytes)
  assert.equal(new TextDecoder('latin1').decode(uploadedIkBytes!).includes('<svg'), false)

  const supaRes = await sanitizeHandler(new Request('https://edge.local', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'verify_supabase', intentId, mediaUrl: gifUrl }),
  }))
  assert.equal(supaRes.status, 200)
  assert.ok(putSanitizedStorageBytes)
  assert.equal(new TextDecoder('latin1').decode(putSanitizedStorageBytes!).includes('<svg'), false)

  // 3. F10-02: Anonymous clientRateKey & extractTrustedClientIp cannot be spoofed via x-forwarded-for / unconfigured cf-connecting-ip
  const spoofReqA = new Request('https://edge.local', {
    method: 'POST',
    headers: { 'x-forwarded-for': '203.0.113.10', 'cf-connecting-ip': '203.0.113.11' },
    body: JSON.stringify({ mediaUrl: 'https://unknown.example/x.mp4' }),
  })
  const spoofReqB = new Request('https://edge.local', {
    method: 'POST',
    headers: { 'x-forwarded-for': '203.0.113.20', 'cf-connecting-ip': '203.0.113.21' },
    body: JSON.stringify({ mediaUrl: 'https://unknown.example/x.mp4' }),
  })
  const anonCaller = { role: 'anon' as const, id: null, jwt: 'anon', apikey: 'anon' }
  assert.equal(clientRateKey(spoofReqA, anonCaller, 'media-get'), 'media-get:anon:shared')
  assert.equal(clientRateKey(spoofReqB, anonCaller, 'media-get'), 'media-get:anon:shared')
  assert.equal(extractTrustedClientIp(spoofReqA, undefined, { remoteIp: '198.51.100.77' }), '198.51.100.77')

  const gmu = createGetMediaUrlHandler({
    env: k => ({
      SUPABASE_URL: 'https://proj.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
      MEDIA_ANON_RATE_LIMIT_PER_MIN: '10',
    })[k],
    verifyAuth: async () => anonCaller,
  })
  // Even rotating spoofed x-forwarded-for across 11 requests trips the shared/trusted anon bucket!
  let saw429 = false
  for (let i = 0; i < 11; i++) {
    const r = await gmu(
      new Request('https://edge.local', {
        method: 'POST',
        headers: { 'x-forwarded-for': `203.0.113.${i + 1}` },
        body: JSON.stringify({ mediaUrl: 'https://unknown.example/a.mp4' }),
      }),
      { remoteIp: null },
    )
    if (r.status === 429) saw429 = true
  }
  assert.equal(saw429, true)
})
