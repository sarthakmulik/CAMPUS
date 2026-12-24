/**
 * Bounded streaming request readers, strict multipart/form-data parser, bounded
 * JSON parser, and upstream fetch timeout guards for Edge Functions (Pass 8 / P7-04).
 *
 * Security invariants:
 * - Never calls `req.formData()` or `req.json()` directly on untrusted inputs
 *   (eliminating unbounded runtime memory buffering).
 * - Enforces byte caps BEFORE parsing multipart boundaries or JSON strings.
 * - Rejects malformed Content-Length, oversized streams, malformed boundaries,
 *   unexpected or duplicate multipart fields, oversized text fields, prototype
 *   pollution keys, and hung client/upstream streams via AbortController deadlines.
 */

export const DEFAULT_MAX_JSON_BODY_BYTES = 16 * 1024
export const DEFAULT_MAX_JSON_DEPTH = 16
export const DEFAULT_MAX_MULTIPART_FILE_BYTES = 5 * 1024 * 1024
export const DEFAULT_MAX_MULTIPART_BODY_BYTES = DEFAULT_MAX_MULTIPART_FILE_BYTES + 32 * 1024
export const DEFAULT_MAX_MULTIPART_PARTS = 4
export const DEFAULT_MAX_MULTIPART_HEADER_BYTES = 4 * 1024
export const DEFAULT_MAX_MULTIPART_TEXT_FIELD_BYTES = 128
export const DEFAULT_MAX_MULTIPART_FILENAME_LENGTH = 255
export const DEFAULT_REQUEST_READ_DEADLINE_MS = 10_000
export const DEFAULT_UPSTREAM_FETCH_TIMEOUT_MS = 10_000
export const DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES = 1024 * 1024

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export class UpstreamTimeoutError extends Error {
  constructor(message = 'Upstream request timed out.') {
    super(message)
    this.name = 'UpstreamTimeoutError'
  }
}

export class UpstreamPayloadTooLargeError extends Error {
  constructor(message = 'Upstream response exceeded size limit.') {
    super(message)
    this.name = 'UpstreamPayloadTooLargeError'
  }
}

export type BoundedReadResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; status: 400 | 408 | 413; error: string }

export type BoundedJsonResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; status: 400 | 408 | 413; error: string }

export type ParsedMultipartFile = {
  fieldName: string
  fileName: string | null
  contentType: string | null
  bytes: Uint8Array
}

export type BoundedMultipartResult =
  | {
      ok: true
      fields: Record<string, string>
      files: Record<string, ParsedMultipartFile>
    }
  | { ok: false; status: 400 | 408 | 413; error: string }

/**
 * Reads up to `maxBytes` from a ReadableStream with hard byte cap and deadline.
 * Cancels the stream immediately when the cap or deadline is exceeded.
 */
export async function readCappedStreamBytes(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  deadlineMs = DEFAULT_REQUEST_READ_DEADLINE_MS,
): Promise<{ tooLarge: boolean; timedOut: boolean; readFailed: boolean; bytes: Uint8Array }> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let timedOut = false
  let timeoutId: ReturnType<typeof setTimeout> | undefined

  if (deadlineMs > 0) {
    timeoutId = setTimeout(() => {
      timedOut = true
      void reader.cancel().catch(() => undefined)
    }, deadlineMs)
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (timedOut) {
        return { tooLarge: false, timedOut: true, readFailed: false, bytes: new Uint8Array(0) }
      }
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return { tooLarge: true, timedOut: false, readFailed: false, bytes: new Uint8Array(0) }
      }
      chunks.push(value)
    }
  } catch {
    if (timedOut) {
      return { tooLarge: false, timedOut: true, readFailed: false, bytes: new Uint8Array(0) }
    }
    return { tooLarge: false, timedOut: false, readFailed: true, bytes: new Uint8Array(0) }
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId)
    try {
      reader.releaseLock()
    } catch {
      /* ignore */
    }
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { tooLarge: false, timedOut: false, readFailed: false, bytes: out }
}

/**
 * Validates Content-Length (when present) and stream-reads a bounded HTTP body.
 */
export async function readBoundedRequestBody(
  req: Request,
  maxBytes: number,
  deadlineMs = DEFAULT_REQUEST_READ_DEADLINE_MS,
): Promise<BoundedReadResult> {
  const clHeader = req.headers.get('content-length')
  if (clHeader !== null) {
    const trimmed = clHeader.trim()
    if (!/^\d+$/.test(trimmed)) {
      return { ok: false, status: 400, error: 'invalid_content_length' }
    }
    const declared = Number(trimmed)
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      return { ok: false, status: 413, error: 'payload_too_large' }
    }
  }

  if (!req.body) {
    return { ok: true, bytes: new Uint8Array(0) }
  }

  const readRes = await readCappedStreamBytes(req.body, maxBytes, deadlineMs)
  if (readRes.timedOut) {
    return { ok: false, status: 408, error: 'request_timeout' }
  }
  if (readRes.tooLarge) {
    return { ok: false, status: 413, error: 'payload_too_large' }
  }
  if (readRes.readFailed) {
    return { ok: false, status: 400, error: 'body_read_failed' }
  }
  return { ok: true, bytes: readRes.bytes }
}

/**
 * Fails CLOSED if `__proto__`, `constructor`, or `prototype` exists at any depth
 * OR if nesting exceeds `maxDepth` (eliminating P8-08 depth bypass).
 */
export function hasDangerousKeys(root: unknown, maxDepth = DEFAULT_MAX_JSON_DEPTH): boolean {
  const stack: Array<{ val: unknown; depth: number }> = [{ val: root, depth: 0 }]
  while (stack.length > 0) {
    const { val, depth } = stack.pop()!
    if (val === null || typeof val !== 'object') continue
    if (depth >= maxDepth) return true
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        stack.push({ val: val[i], depth: depth + 1 })
      }
      continue
    }
    const record = val as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (UNSAFE_OBJECT_KEYS.has(key)) return true
      stack.push({ val: record[key], depth: depth + 1 })
    }
  }
  return false
}

/**
 * Parses JSON strictly after capping raw UTF-8 body bytes (`<= 16 KiB` default).
 */
export async function parseBoundedJson(
  req: Request,
  options: { maxBytes?: number; deadlineMs?: number } = {},
): Promise<BoundedJsonResult> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_JSON_BODY_BYTES
  const deadlineMs = options.deadlineMs ?? DEFAULT_REQUEST_READ_DEADLINE_MS

  const bodyRes = await readBoundedRequestBody(req, maxBytes, deadlineMs)
  if (!bodyRes.ok) return bodyRes
  if (bodyRes.bytes.byteLength === 0) {
    return { ok: false, status: 400, error: 'bad_json' }
  }

  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bodyRes.bytes)
  } catch {
    return { ok: false, status: 400, error: 'bad_json' }
  }

  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, status: 400, error: 'bad_json' }
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, status: 400, error: 'bad_json' }
  }
  if (hasDangerousKeys(raw)) {
    return { ok: false, status: 400, error: 'bad_json' }
  }

  return { ok: true, data: raw as Record<string, unknown> }
}

function indexOfSubarray(haystack: Uint8Array, needle: Uint8Array, fromIndex: number): number {
  if (needle.length === 0 || fromIndex < 0 || fromIndex + needle.length > haystack.length) {
    return -1
  }
  const first = needle[0]
  const limit = haystack.length - needle.length
  outer: for (let i = fromIndex; i <= limit; i++) {
    if (haystack[i] !== first) continue
    for (let j = 1; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer
    }
    return i
  }
  return -1
}

function extractMultipartBoundary(contentTypeHeader: string): string | null {
  const segments = contentTypeHeader.split(';').map(s => s.trim()).filter(Boolean)
  if (segments.length === 0 || segments[0].toLowerCase() !== 'multipart/form-data') {
    return null
  }
  let boundary: string | null = null
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i]
    const eq = seg.indexOf('=')
    if (eq <= 0) continue
    const key = seg.slice(0, eq).trim().toLowerCase()
    if (key !== 'boundary') continue
    if (boundary !== null) return null // Duplicate boundary parameter
    let val = seg.slice(eq + 1).trim()
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1)
    }
    // RFC 2046 restricts boundaries to 1..70 printable characters without whitespace/quotes
    if (!val || val.length > 70 || /[\r\n"\\]/.test(val)) {
      return null
    }
    boundary = val
  }
  return boundary
}

function parseContentDisposition(lineValue: string): { name: string; fileName: string | null } | null {
  const parts = lineValue.split(';').map(p => p.trim()).filter(Boolean)
  if (parts.length === 0 || parts[0].toLowerCase() !== 'form-data') {
    return null
  }
  let name: string | null = null
  let fileName: string | null = null

  for (let i = 1; i < parts.length; i++) {
    const eq = parts[i].indexOf('=')
    if (eq <= 0) return null
    const param = parts[i].slice(0, eq).trim().toLowerCase()
    let rawVal = parts[i].slice(eq + 1).trim()
    if (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) {
      rawVal = rawVal.slice(1, -1)
    }
    if (param === 'name') {
      if (name !== null || !rawVal || /[\r\n\0]/.test(rawVal)) return null
      name = rawVal
    } else if (param === 'filename') {
      if (
        fileName !== null ||
        rawVal.length > DEFAULT_MAX_MULTIPART_FILENAME_LENGTH ||
        /[\r\n\0]/.test(rawVal)
      ) {
        return null
      }
      fileName = rawVal
    }
  }

  if (!name) return null
  return { name, fileName }
}

/**
 * Strictly parses a bounded `multipart/form-data` request without calling
 * `req.formData()`. Caps total body bytes BEFORE parsing, bounds header/part/text
 * sizes, rejects malformed boundaries, duplicate fields, and unexpected fields.
 */
export async function parseBoundedMultipart(
  req: Request,
  options: {
    maxTotalBytes?: number
    maxFileBytes?: number
    maxParts?: number
    maxHeaderBytes?: number
    maxTextFieldBytes?: number
    allowedFields?: readonly string[]
    fileFields?: readonly string[]
    deadlineMs?: number
  } = {},
): Promise<BoundedMultipartResult> {
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_MULTIPART_BODY_BYTES
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_MULTIPART_FILE_BYTES
  const maxParts = options.maxParts ?? DEFAULT_MAX_MULTIPART_PARTS
  const maxHeaderBytes = options.maxHeaderBytes ?? DEFAULT_MAX_MULTIPART_HEADER_BYTES
  const maxTextFieldBytes = options.maxTextFieldBytes ?? DEFAULT_MAX_MULTIPART_TEXT_FIELD_BYTES
  const allowedSet = options.allowedFields ? new Set(options.allowedFields) : null
  const fileFieldSet = new Set(options.fileFields ?? ['file'])
  const deadlineMs = options.deadlineMs ?? DEFAULT_REQUEST_READ_DEADLINE_MS

  const ct = req.headers.get('content-type') ?? ''
  const boundary = extractMultipartBoundary(ct)
  if (!boundary) {
    return { ok: false, status: 400, error: 'invalid_multipart' }
  }

  const bodyRes = await readBoundedRequestBody(req, maxTotalBytes, deadlineMs)
  if (!bodyRes.ok) return bodyRes

  const buf = bodyRes.bytes
  const encoder = new TextEncoder()
  const decoder = new TextDecoder('utf-8', { fatal: true })

  const dashBoundary = encoder.encode(`--${boundary}`)
  const nextDelimiter = encoder.encode(`\r\n--${boundary}`)
  const headerBreak = new Uint8Array([0x0d, 0x0a, 0x0d, 0x0a]) // \r\n\r\n

  // Require the first boundary at byte 0 (or after a single leading \r\n)
  let cursor = 0
  if (buf.byteLength >= 2 && buf[0] === 0x0d && buf[1] === 0x0a) {
    cursor = 2
  }
  if (cursor + dashBoundary.length + 2 > buf.byteLength) {
    return { ok: false, status: 400, error: 'invalid_multipart' }
  }
  for (let i = 0; i < dashBoundary.length; i++) {
    if (buf[cursor + i] !== dashBoundary[i]) {
      return { ok: false, status: 400, error: 'invalid_multipart' }
    }
  }
  cursor += dashBoundary.length

  // Empty multipart with immediate closing delimiter `--boundary--`
  if (buf[cursor] === 0x2d && buf[cursor + 1] === 0x2d) {
    return { ok: false, status: 400, error: 'missing_file' }
  }
  if (buf[cursor] !== 0x0d || buf[cursor + 1] !== 0x0a) {
    return { ok: false, status: 400, error: 'invalid_multipart' }
  }
  cursor += 2

  const fields: Record<string, string> = Object.create(null) as Record<string, string>
  const files: Record<string, ParsedMultipartFile> = Object.create(null) as Record<string, ParsedMultipartFile>
  let partCount = 0

  while (true) {
    partCount += 1
    if (partCount > maxParts) {
      return { ok: false, status: 400, error: 'too_many_multipart_parts' }
    }

    const headerEnd = indexOfSubarray(buf, headerBreak, cursor)
    if (headerEnd === -1 || headerEnd - cursor > maxHeaderBytes) {
      return { ok: false, status: 400, error: 'invalid_multipart' }
    }

    let headerText: string
    try {
      headerText = decoder.decode(buf.subarray(cursor, headerEnd))
    } catch {
      return { ok: false, status: 400, error: 'invalid_multipart' }
    }

    const headerLines = headerText.split('\r\n')
    let disposition: { name: string; fileName: string | null } | null = null
    let partContentType: string | null = null
    for (const line of headerLines) {
      const colon = line.indexOf(':')
      if (colon <= 0) {
        return { ok: false, status: 400, error: 'invalid_multipart' }
      }
      const hName = line.slice(0, colon).trim().toLowerCase()
      const hVal = line.slice(colon + 1).trim()
      if (hName === 'content-disposition') {
        if (disposition !== null) return { ok: false, status: 400, error: 'invalid_multipart' }
        disposition = parseContentDisposition(hVal)
      } else if (hName === 'content-type') {
        if (partContentType !== null) return { ok: false, status: 400, error: 'invalid_multipart' }
        partContentType = hVal
      }
    }

    if (!disposition) {
      return { ok: false, status: 400, error: 'invalid_multipart' }
    }

    const fieldName = disposition.name
    if (UNSAFE_OBJECT_KEYS.has(fieldName)) {
      return { ok: false, status: 400, error: 'unexpected_field' }
    }
    if (allowedSet && !allowedSet.has(fieldName)) {
      return { ok: false, status: 400, error: 'unexpected_field' }
    }
    if (Object.hasOwn(fields, fieldName) || Object.hasOwn(files, fieldName)) {
      return { ok: false, status: 400, error: 'duplicate_field' }
    }

    const partDataStart = headerEnd + headerBreak.length
    const delimIdx = indexOfSubarray(buf, nextDelimiter, partDataStart)
    if (delimIdx === -1) {
      return { ok: false, status: 400, error: 'invalid_multipart' }
    }

    const partBytes = buf.subarray(partDataStart, delimIdx)
    const isFile = fileFieldSet.has(fieldName) || disposition.fileName !== null
    if (isFile) {
      if (!fileFieldSet.has(fieldName)) {
        return { ok: false, status: 400, error: 'unexpected_field' }
      }
      if (partBytes.byteLength > maxFileBytes) {
        return { ok: false, status: 413, error: 'file_too_large' }
      }
      // Subarray view shares the bounded multipart buffer without duplicating 5 MiB (`P8-11`)
      files[fieldName] = {
        fieldName,
        fileName: disposition.fileName,
        contentType: partContentType,
        bytes: partBytes,
      }
    } else {
      if (partBytes.byteLength > maxTextFieldBytes) {
        return { ok: false, status: 400, error: 'field_too_large' }
      }
      try {
        fields[fieldName] = decoder.decode(partBytes)
      } catch {
        return { ok: false, status: 400, error: 'invalid_multipart' }
      }
    }

    const afterBoundary = delimIdx + nextDelimiter.length
    if (afterBoundary + 2 > buf.byteLength) {
      return { ok: false, status: 400, error: 'invalid_multipart' }
    }

    if (buf[afterBoundary] === 0x2d && buf[afterBoundary + 1] === 0x2d) {
      // Closing `--boundary--`, optional trailing CRLF only
      let epiloguePos = afterBoundary + 2
      while (epiloguePos < buf.byteLength && (buf[epiloguePos] === 0x0d || buf[epiloguePos] === 0x0a)) {
        epiloguePos += 1
      }
      if (epiloguePos !== buf.byteLength) {
        return { ok: false, status: 400, error: 'invalid_multipart' }
      }
      break
    }

    if (buf[afterBoundary] !== 0x0d || buf[afterBoundary + 1] !== 0x0a) {
      return { ok: false, status: 400, error: 'invalid_multipart' }
    }
    cursor = afterBoundary + 2
  }

  return { ok: true, fields, files }
}

/**
 * Executes `fetchFn` with a single AbortController deadline spanning BOTH
 * response headers AND full response-body consumption, plus a byte cap (`P8-03`).
 * Any body read via `.body`, `.text()`, `.json()`, or `.arrayBuffer()` cancels the
 * upstream reader and rejects with `UpstreamTimeoutError` or `UpstreamPayloadTooLargeError`
 * if limits are exceeded.
 */
export async function fetchWithTimeout(
  fetchFn: typeof fetch,
  input: string | URL | Request,
  init: RequestInit = {},
  timeoutMs = DEFAULT_UPSTREAM_FETCH_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES,
): Promise<Response> {
  const controller = new AbortController()
  let timedOut = false
  let tooLarge = false
  let settled = false
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null

  const parentSignal = init.signal
  const onParentAbort = (): void => {
    controller.abort(parentSignal?.reason)
  }

  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason)
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
  }

  const cleanup = (): void => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    if (parentSignal) {
      parentSignal.removeEventListener('abort', onParentAbort)
    }
  }

  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new UpstreamTimeoutError())
    if (activeReader) {
      void activeReader.cancel(new UpstreamTimeoutError()).catch(() => undefined)
    }
  }, timeoutMs)

  const redirectMode: RequestRedirect = init.redirect ?? 'error'
  const readBoundedBody = async (rawRes: Response): Promise<Uint8Array> => {
    try {
      if (rawRes.status >= 300 && rawRes.status < 400 && redirectMode === 'error') {
        throw new Error(`Unexpected redirect (${rawRes.status}).`)
      }
      const clHeader = rawRes.headers.get('content-length')
      if (clHeader && /^\d+$/.test(clHeader) && Number(clHeader) > maxResponseBytes) {
        tooLarge = true
        controller.abort(new UpstreamPayloadTooLargeError())
        if (rawRes.body) await rawRes.body.cancel().catch(() => undefined)
        throw new UpstreamPayloadTooLargeError()
      }
      if (!rawRes.body) return new Uint8Array(0)

      const reader = rawRes.body.getReader()
      activeReader = reader
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (timedOut || controller.signal.aborted) {
            throw timedOut ? new UpstreamTimeoutError() : (controller.signal.reason ?? new UpstreamTimeoutError())
          }
          if (done) break
          if (!value || value.byteLength === 0) continue
          total += value.byteLength
          if (total > maxResponseBytes) {
            tooLarge = true
            await reader.cancel().catch(() => undefined)
            controller.abort(new UpstreamPayloadTooLargeError())
            throw new UpstreamPayloadTooLargeError()
          }
          chunks.push(value)
        }
      } catch (err) {
        if (timedOut) throw new UpstreamTimeoutError()
        if (tooLarge) throw new UpstreamPayloadTooLargeError()
        throw err
      } finally {
        activeReader = null
        try {
          reader.releaseLock()
        } catch {
          /* ignore */
        }
      }

      const out = new Uint8Array(total)
      let offset = 0
      for (const c of chunks) {
        out.set(c, offset)
        offset += c.byteLength
      }
      return out
    } finally {
      cleanup()
    }
  }

  let rawRes: Response
  try {
    rawRes = await fetchFn(input, { ...init, redirect: redirectMode, signal: controller.signal })
  } catch (err) {
    cleanup()
    if (timedOut) throw new UpstreamTimeoutError()
    throw err
  }

  if (rawRes.status >= 300 && rawRes.status < 400 && redirectMode === 'error') {
    await rawRes.body?.cancel().catch(() => undefined)
    cleanup()
    throw new Error(`Unexpected redirect (${rawRes.status}).`)
  }

  if (rawRes.status === 204 || rawRes.status === 304 || !rawRes.body) {
    cleanup()
    return rawRes
  }

  let boundedStream: ReadableStream<Uint8Array> | null = null
  const getBoundedStream = (): ReadableStream<Uint8Array> => {
    if (boundedStream) return boundedStream
    const sourceReader = rawRes.body!.getReader()
    activeReader = sourceReader
    let total = 0
    const onAbortInStream = (): void => {
      void sourceReader.cancel(timedOut ? new UpstreamTimeoutError() : controller.signal.reason).catch(() => undefined)
    }
    controller.signal.addEventListener('abort', onAbortInStream, { once: true })

    boundedStream = new ReadableStream<Uint8Array>({
      async pull(streamCtrl) {
        if (timedOut) {
          streamCtrl.error(new UpstreamTimeoutError())
          cleanup()
          return
        }
        try {
          const { done, value } = await sourceReader.read()
          if (timedOut) {
            await sourceReader.cancel().catch(() => undefined)
            streamCtrl.error(new UpstreamTimeoutError())
            cleanup()
            return
          }
          if (done) {
            streamCtrl.close()
            cleanup()
            return
          }
          if (value && value.byteLength > 0) {
            total += value.byteLength
            if (total > maxResponseBytes) {
              tooLarge = true
              await sourceReader.cancel().catch(() => undefined)
              controller.abort(new UpstreamPayloadTooLargeError())
              streamCtrl.error(new UpstreamPayloadTooLargeError())
              cleanup()
              return
            }
            streamCtrl.enqueue(value)
          }
        } catch (err) {
          streamCtrl.error(timedOut ? new UpstreamTimeoutError() : err)
          cleanup()
        }
      },
      async cancel(reason) {
        try {
          await sourceReader.cancel(reason)
        } finally {
          controller.signal.removeEventListener('abort', onAbortInStream)
          activeReader = null
          cleanup()
        }
      },
    })
    return boundedStream
  }

  const proxy = new Proxy(rawRes, {
    get(target, prop, receiver) {
      if (prop === 'body') {
        return getBoundedStream()
      }
      if (prop === 'arrayBuffer') {
        return async () => {
          const bytes = await readBoundedBody(target)
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
        }
      }
      if (prop === 'bytes') {
        return () => readBoundedBody(target)
      }
      if (prop === 'text') {
        return async () => new TextDecoder().decode(await readBoundedBody(target))
      }
      if (prop === 'json') {
        return async () => JSON.parse(new TextDecoder().decode(await readBoundedBody(target)))
      }
      if (prop === 'blob') {
        return async () => {
          const bytes = await readBoundedBody(target)
          const ct = target.headers.get('content-type') || ''
          return new Blob([bytes as Uint8Array<ArrayBuffer>], { type: ct })
        }
      }
      if (prop === 'formData') {
        return async () => {
          const bytes = await readBoundedBody(target)
          const boundedRes = new Response(bytes as Uint8Array<ArrayBuffer>, {
            status: target.status,
            statusText: target.statusText,
            headers: target.headers,
          })
          return boundedRes.formData()
        }
      }
      if (prop === 'clone') {
        return () => {
          throw new TypeError('Response.clone() is disabled on bounded upstream responses.')
        }
      }
      const val = Reflect.get(target, prop, target)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })
  return proxy
}

/**
 * Fetches an upstream resource with full deadline + byte cap across both
 * headers and full body read, returning buffered bytes cleanly (`P8-03`).
 */
export async function fetchBoundedBytes(
  fetchFn: typeof fetch,
  input: string | URL | Request,
  init: RequestInit = {},
  options: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<{ response: Response; bytes: Uint8Array }> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES
  const timeoutMs = options.timeoutMs ?? DEFAULT_UPSTREAM_FETCH_TIMEOUT_MS
  const res = await fetchWithTimeout(
    fetchFn,
    input,
    { ...init, redirect: init.redirect ?? 'error' },
    timeoutMs,
    maxBytes,
  )
  const bytes = await res.bytes()
  return { response: res, bytes }
}
