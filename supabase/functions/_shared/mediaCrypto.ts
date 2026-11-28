/**
 * Pure WebCrypto helpers for Phase 2 hybrid media storage:
 *  - ImageKit Upload API v2 JWT signing (HS256 + kid=publicKey)
 *  - ImageKit Signed Delivery URL generation (HMAC-SHA1 ik-t + ik-s)
 *  - Backblaze B2 S3-compatible AWS Signature Version 4 query presigner (PUT/GET)
 *
 * Uses only Web Standard crypto.subtle / TextEncoder / URL so every helper runs
 * identically in Supabase Edge Runtime (Deno) and Node.js 22 unit tests.
 */

const enc = new TextEncoder()

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

function toBase64Url(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? enc.encode(input) : input
  let bin = ''
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i])
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

async function hmacSha256Raw(keyData: Uint8Array | string, msg: string): Promise<ArrayBuffer> {
  const rawKey = typeof keyData === 'string' ? enc.encode(keyData) : keyData
  const key = await crypto.subtle.importKey(
    'raw',
    rawKey,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return crypto.subtle.sign('HMAC', key, enc.encode(msg))
}

async function hmacSha1Hex(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(msg))
  return toHex(sig)
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

function encodeS3Path(bucket: string, key: string): string {
  const cleanBucket = encodeRfc3986(bucket)
  const segments = key.split('/').filter(Boolean).map(encodeRfc3986)
  return `/${cleanBucket}/${segments.join('/')}`
}

export type ImageKitUploadTokenParams = {
  privateKey: string
  publicKey: string
  fileName: string
  folder: string
  isPrivateFile: boolean
  useUniqueFileName?: boolean
  ttlSeconds?: number
  nowSeconds?: number
}

/**
 * ImageKit Upload API v2 JWT token (HS256, header kid=publicKey).
 * Because ImageKit v2 verifies payload claims against the multipart form body,
 * `folder`, `fileName`, `isPrivateFile`, and `useUniqueFileName` are cryptographically locked.
 * ImageKit requires `exp - iat <= 3600` seconds.
 */
export async function signImageKitUploadJwt(params: ImageKitUploadTokenParams): Promise<{
  token: string
  iat: number
  exp: number
  payload: Record<string, unknown>
}> {
  const iat = params.nowSeconds ?? Math.floor(Date.now() / 1000)
  const ttl = Math.max(30, Math.min(3600, Math.floor(params.ttlSeconds ?? 300)))
  const exp = iat + ttl

  const header = {
    alg: 'HS256',
    typ: 'JWT',
    kid: params.publicKey,
  }
  const payload = {
    fileName: params.fileName,
    folder: params.folder,
    isPrivateFile: String(params.isPrivateFile),
    useUniqueFileName: String(params.useUniqueFileName ?? false),
    iat,
    exp,
  }

  const signingInput = `${toBase64Url(JSON.stringify(header))}.${toBase64Url(JSON.stringify(payload))}`
  const sigBuf = await hmacSha256Raw(params.privateKey, signingInput)
  const token = `${signingInput}.${toBase64Url(new Uint8Array(sigBuf))}`
  return { token, iat, exp, payload }
}

/**
 * ImageKit signed delivery URL (HMAC-SHA1 lowercase hex):
 * String-to-sign = relativePath (without leading '/', including transforms if any) + String(expiryTimestamp)
 */
export async function signImageKitDeliveryUrl(params: {
  urlEndpoint: string
  relativePath: string
  privateKey: string
  ttlSeconds?: number
  nowSeconds?: number
}): Promise<{ url: string; expiresAt: number; expiresIn: number }> {
  const base = params.urlEndpoint.replace(/\/+$/, '') + '/'
  const rel = params.relativePath.replace(/^\/+/, '')
  const ttl = Math.max(30, Math.min(3600, Math.floor(params.ttlSeconds ?? 900)))
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000)
  const expiresAt = now + ttl

  const stringToSign = `${rel}${expiresAt}`
  const sig = await hmacSha1Hex(params.privateKey, stringToSign)
  const full = `${base}${rel}`
  const sep = full.includes('?') ? '&' : '?'
  return {
    url: `${full}${sep}ik-t=${expiresAt}&ik-s=${sig}`,
    expiresAt,
    expiresIn: ttl,
  }
}

function formatAmzDate(unixMs: number): { amzDate: string; dateStamp: string } {
  const d = new Date(unixMs)
  const yyyy = d.getUTCFullYear().toString()
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mi = String(d.getUTCMinutes()).padStart(2, '0')
  const ss = String(d.getUTCSeconds()).padStart(2, '0')
  const dateStamp = `${yyyy}${mm}${dd}`
  return { dateStamp, amzDate: `${dateStamp}T${hh}${mi}${ss}Z` }
}

async function deriveSigningKey(secretKey: string, dateStamp: string, region: string): Promise<ArrayBuffer> {
  const kDate = await hmacSha256Raw(`AWS4${secretKey}`, dateStamp)
  const kRegion = await hmacSha256Raw(new Uint8Array(kDate), region)
  const kService = await hmacSha256Raw(new Uint8Array(kRegion), 's3')
  return hmacSha256Raw(new Uint8Array(kService), 'aws4_request')
}

export type PresignB2Params = {
  method: 'PUT' | 'GET'
  endpoint: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  bucket: string
  objectKey: string
  expiresInSeconds: number
  contentType?: string
  nowMs?: number
}

/**
 * S3-compatible AWS Signature Version 4 query-string presigner for Backblaze B2.
 * Uses path-style URLs (`https://<endpoint>/<bucket>/<key>`). For PUTs, binds
 * `content-type` into X-Amz-SignedHeaders so B2 rejects mismatched MIME uploads.
 */
export async function presignB2Url(params: PresignB2Params): Promise<{
  url: string
  expiresIn: number
  expiresAt: number
}> {
  const rawEndpoint = params.endpoint.trim().replace(/\/+$/, '')
  const normalizedEndpoint = rawEndpoint.startsWith('http://') || rawEndpoint.startsWith('https://')
    ? rawEndpoint
    : `https://${rawEndpoint}`
  const endpointUrl = new URL(normalizedEndpoint)
  const host = endpointUrl.host

  const ttl = Math.max(30, Math.min(3600, Math.floor(params.expiresInSeconds)))
  const nowMs = params.nowMs ?? Date.now()
  const { amzDate, dateStamp } = formatAmzDate(nowMs)
  const credentialScope = `${dateStamp}/${params.region}/s3/aws4_request`
  const canonicalUri = encodeS3Path(params.bucket, params.objectKey)

  const signedHeaderNames = params.method === 'PUT' && params.contentType
    ? 'content-type;host'
    : 'host'
  const canonicalHeaders = params.method === 'PUT' && params.contentType
    ? `content-type:${params.contentType.trim()}\nhost:${host}\n`
    : `host:${host}\n`

  const queryParams: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${params.accessKeyId}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(ttl)],
    ['X-Amz-SignedHeaders', signedHeaderNames],
  ]
  queryParams.sort((a, b) => a[0].localeCompare(b[0]))
  const canonicalQuery = queryParams
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&')

  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaderNames,
    'UNSIGNED-PAYLOAD',
  ].join('\n')

  const canonicalHash = toHex(await crypto.subtle.digest('SHA-256', enc.encode(canonicalRequest)))
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    canonicalHash,
  ].join('\n')

  const signingKey = await deriveSigningKey(params.secretAccessKey, dateStamp, params.region)
  const signature = toHex(await hmacSha256Raw(new Uint8Array(signingKey), stringToSign))

  return {
    url: `${endpointUrl.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`,
    expiresIn: ttl,
    expiresAt: Math.floor(nowMs / 1000) + ttl,
  }
}
