/**
 * Server-side real raster image verification (Pass 8 / P7-03).
 *
 * Replaces header-only magic-byte sniffing with:
 *   1. Strict pre-decode byte ceiling (`<= 5 MiB`).
 *   2. Rejection of markup/script leads (`<svg`, `<?xml`, `<!doctype`, `<html`, `<script`).
 *   3. Strict container structure + zero-trailing-polyglot validation + pre-decode
 *      dimensional/pixel/frame budget checks (`<= 4096` px axis, `<= 16.77 MP`,
 *      `<= 60` GIF frames, `<= 32M` total GIF pixels).
 *   4. Mandatory real raster decoding (`@cf-wasm/photon` for PNG/JPEG/WebP,
 *      `modern-gif` for GIF) — failing closed with `decoder_unavailable` if no
 *      raster decoder is wired (never falling back to header-only approval).
 */

export const MARKETPLACE_MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_IMAGE_DIMENSION = 4096
export const MAX_IMAGE_PIXELS = 4096 * 4096 // 16,777,216
export const MAX_GIF_FRAMES = 60
export const MAX_GIF_TOTAL_PIXELS = 32_000_000

export class DecoderUnavailableError extends Error {
  constructor(message = 'Raster image decoder is unavailable.') {
    super(message)
    this.name = 'DecoderUnavailableError'
  }
}

export type RasterFormat = 'png' | 'jpeg' | 'webp' | 'gif'

export type RasterDecodeOutput = {
  width: number
  height: number
  frameCount?: number
  totalPixels?: number
  canonicalBytes?: Uint8Array
}

export type RasterDecodeFn = (
  bytes: Uint8Array,
  format: RasterFormat,
) => Promise<RasterDecodeOutput> | RasterDecodeOutput

export type ImageLimits = {
  maxBytes?: number
  maxDimension?: number
  maxPixels?: number
  maxGifFrames?: number
  maxGifTotalPixels?: number
  decodeRaster?: RasterDecodeFn
}

export type VerifiedImageFormat = {
  mime: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif'
  ext: 'jpg' | 'png' | 'webp' | 'gif'
  width: number
  height: number
  byteLength: number
  frameCount: number
  canonicalBytes?: Uint8Array
  hasUntrustedMetadata?: boolean
}

export type ImageValidationErrorCode =
  | 'empty_file'
  | 'file_too_large'
  | 'disallowed_markup'
  | 'invalid_image_content'
  | 'extension_mismatch'
  | 'image_dimensions_too_large'
  | 'gif_too_complex'
  | 'decoder_unavailable'

export type ImageValidationResult =
  | { ok: true; image: VerifiedImageFormat }
  | { ok: false; error: ImageValidationErrorCode; detail: string }

const DISALLOWED_MARKUP_SNIFFS = ['<svg', '<?xml', '<!doctype', '<html', '<script']

const EXT_TO_MIME: Record<string, VerifiedImageFormat['mime']> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
}

let defaultRasterDecoder: RasterDecodeFn | null = null

export function setDefaultRasterDecoder(decoder: RasterDecodeFn | null): void {
  defaultRasterDecoder = decoder
}

function readAscii(bytes: Uint8Array, start: number, length: number): string {
  let out = ''
  const end = Math.min(bytes.length, start + length)
  for (let i = start; i < end; i++) {
    out += String.fromCharCode(bytes[i])
  }
  return out
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1]
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8)
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) >>> 0) |
    (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) |
    bytes[offset + 3]
  ) >>> 0
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset] |
    (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) |
    ((bytes[offset + 3] << 24) >>> 0)
  ) >>> 0
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array, start: number, length: number): number {
  let c = 0xffffffff
  const end = start + length
  for (let i = start; i < end; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function hasDisallowedLeadingMarkup(bytes: Uint8Array): boolean {
  let pos = 0
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    pos = 3
  }
  while (pos < bytes.length && pos < 512) {
    const ch = bytes[pos]
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
      pos += 1
      continue
    }
    break
  }
  const head = readAscii(bytes, pos, 64).toLowerCase()
  return DISALLOWED_MARKUP_SNIFFS.some(sig => head.startsWith(sig))
}

function isDimensionBudgetError(
  width: number,
  height: number,
  maxDim: number,
  maxPixels: number,
): boolean {
  return width < 1 || height < 1 || width > maxDim || height > maxDim || width * height > maxPixels
}

type ContainerProbe =
  | {
      kind: 'match'
      format: RasterFormat
      mime: VerifiedImageFormat['mime']
      ext: VerifiedImageFormat['ext']
      width: number
      height: number
      hasUntrustedMetadata: boolean
    }
  | { kind: 'budget_error'; error: 'image_dimensions_too_large' | 'gif_too_complex'; detail: string }
  | { kind: 'no_match' }

function probePngContainer(bytes: Uint8Array, maxDim: number, maxPixels: number): ContainerProbe {
  if (bytes.length < 33) return { kind: 'no_match' }
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  for (let i = 0; i < sig.length; i++) {
    if (bytes[i] !== sig[i]) return { kind: 'no_match' }
  }
  const ihdrLen = readUint32BE(bytes, 8)
  if (ihdrLen !== 13 || readAscii(bytes, 12, 4) !== 'IHDR') return { kind: 'no_match' }
  const width = readUint32BE(bytes, 16)
  const height = readUint32BE(bytes, 20)
  if (isDimensionBudgetError(width, height, maxDim, maxPixels)) {
    return { kind: 'budget_error', error: 'image_dimensions_too_large', detail: 'Image dimensions exceed permitted bounds.' }
  }

  let pos = 8
  let sawIdat = false
  let sawIend = false
  let hasUntrustedMetadata = false
  while (pos + 12 <= bytes.length) {
    const chunkLen = readUint32BE(bytes, pos)
    if (chunkLen > 0x7fffffff || pos + 12 + chunkLen > bytes.length) {
      return { kind: 'no_match' }
    }
    const chunkType = readAscii(bytes, pos + 4, 4)
    const expectedCrc = readUint32BE(bytes, pos + 8 + chunkLen)
    const actualCrc = crc32(bytes, pos + 4, 4 + chunkLen)
    if (expectedCrc !== actualCrc) {
      return { kind: 'no_match' }
    }
    if (chunkType === 'tEXt' || chunkType === 'zTXt' || chunkType === 'iTXt' || chunkType === 'eXIf') {
      hasUntrustedMetadata = true
    }
    if (chunkType === 'IDAT') sawIdat = true
    pos += 12 + chunkLen
    if (chunkType === 'IEND') {
      if (chunkLen !== 0) return { kind: 'no_match' }
      sawIend = true
      break
    }
  }
  // Reject truncated PNGs, missing IDAT, or any trailing bytes after IEND (polyglot smuggling)
  if (!sawIdat || !sawIend || pos !== bytes.length) {
    return { kind: 'no_match' }
  }
  return { kind: 'match', format: 'png', mime: 'image/png', ext: 'png', width, height, hasUntrustedMetadata }
}

function skipGifSubBlocks(bytes: Uint8Array, pos: number): number {
  let cursor = pos
  while (cursor < bytes.length) {
    const blockSize = bytes[cursor]
    cursor += 1
    if (blockSize === 0) return cursor
    cursor += blockSize
    if (cursor > bytes.length) return -1
  }
  return -1
}

function isAllowedGifLoopAppExt(bytes: Uint8Array, pos: number, subEnd: number): boolean {
  if (subEnd - pos !== 17) return false
  if (bytes[pos] !== 11) return false
  const appId = readAscii(bytes, pos + 1, 11)
  if (appId !== 'NETSCAPE2.0' && appId !== 'ANIMEXTS1.0') return false
  return bytes[pos + 12] === 3 && bytes[pos + 13] === 1 && bytes[pos + 16] === 0
}

/**
 * Losslessly strips Comment (`0x21 0xFE`), PlainText (`0x21 0x01`), and
 * non-animation-loop Application Extensions (`0x21 0xFF`) from a valid GIF
 * container so untrusted SVG/HTML/XMP metadata never survives (`F10-01`).
 */
export function sanitizeGifMetadataBytes(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 14) return null
  const header = readAscii(bytes, 0, 6)
  if (header !== 'GIF87a' && header !== 'GIF89a') return null
  const packed = bytes[10]
  let pos = 13
  if ((packed & 0x80) !== 0) {
    pos += 3 * (1 << ((packed & 0x07) + 1))
    if (pos >= bytes.length) return null
  }
  const kept: Uint8Array[] = [bytes.subarray(0, pos)]
  let total = pos
  let sawTrailer = false

  while (pos < bytes.length) {
    const start = pos
    const intro = bytes[pos++]
    if (intro === 0x3b) {
      kept.push(bytes.subarray(start, pos))
      total += 1
      sawTrailer = true
      break
    }
    if (intro === 0x21) {
      if (pos >= bytes.length) return null
      const label = bytes[pos++]
      const subEnd = skipGifSubBlocks(bytes, pos)
      if (subEnd === -1) return null
      if (label === 0xf9 || (label === 0xff && isAllowedGifLoopAppExt(bytes, pos, subEnd))) {
        const slice = bytes.subarray(start, subEnd)
        kept.push(slice)
        total += slice.byteLength
      }
      pos = subEnd
      continue
    }
    if (intro === 0x2c) {
      if (pos + 9 > bytes.length) return null
      const imgPacked = bytes[pos + 8]
      pos += 9
      if ((imgPacked & 0x80) !== 0) {
        pos += 3 * (1 << ((imgPacked & 0x07) + 1))
        if (pos >= bytes.length) return null
      }
      if (pos >= bytes.length) return null
      pos += 1
      const subEnd = skipGifSubBlocks(bytes, pos)
      if (subEnd === -1) return null
      const slice = bytes.subarray(start, subEnd)
      kept.push(slice)
      total += slice.byteLength
      pos = subEnd
      continue
    }
    return null
  }

  if (!sawTrailer || pos !== bytes.length) return null
  const out = new Uint8Array(total)
  let off = 0
  for (const s of kept) {
    out.set(s, off)
    off += s.byteLength
  }
  return out
}

function probeGifContainer(
  bytes: Uint8Array,
  maxDim: number,
  maxPixels: number,
  maxFrames: number,
  maxGifPixels: number,
): ContainerProbe {
  if (bytes.length < 14) return { kind: 'no_match' }
  const header = readAscii(bytes, 0, 6)
  if (header !== 'GIF87a' && header !== 'GIF89a') return { kind: 'no_match' }

  const lsdWidth = readUint16LE(bytes, 6)
  const lsdHeight = readUint16LE(bytes, 8)
  if (isDimensionBudgetError(lsdWidth, lsdHeight, maxDim, maxPixels)) {
    return { kind: 'budget_error', error: 'image_dimensions_too_large', detail: 'Image dimensions exceed permitted bounds.' }
  }

  const packed = bytes[10]
  let pos = 13
  if ((packed & 0x80) !== 0) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1))
    pos += gctSize
    if (pos >= bytes.length) return { kind: 'no_match' }
  }

  let frameCount = 0
  let totalPixels = 0
  let sawTrailer = false
  let hasUntrustedMetadata = false

  while (pos < bytes.length) {
    const intro = bytes[pos]
    pos += 1
    if (intro === 0x3b) {
      sawTrailer = true
      break
    }
    if (intro === 0x21) {
      // Extension block: label byte + sub-blocks
      if (pos >= bytes.length) return { kind: 'no_match' }
      const label = bytes[pos]
      pos += 1
      const subEnd = skipGifSubBlocks(bytes, pos)
      if (subEnd === -1) return { kind: 'no_match' }
      if (!(label === 0xf9 || (label === 0xff && isAllowedGifLoopAppExt(bytes, pos, subEnd)))) {
        hasUntrustedMetadata = true
      }
      pos = subEnd
      continue
    }
    if (intro === 0x2c) {
      if (pos + 9 > bytes.length) return { kind: 'no_match' }
      const fw = readUint16LE(bytes, pos + 4)
      const fh = readUint16LE(bytes, pos + 6)
      if (isDimensionBudgetError(fw, fh, maxDim, maxPixels)) {
        return { kind: 'budget_error', error: 'image_dimensions_too_large', detail: 'GIF frame dimensions exceed permitted bounds.' }
      }
      frameCount += 1
      totalPixels += fw * fh
      if (frameCount > maxFrames || totalPixels > maxGifPixels) {
        return { kind: 'budget_error', error: 'gif_too_complex', detail: 'Animated GIF exceeds frame or total pixel budget.' }
      }
      const imgPacked = bytes[pos + 8]
      pos += 9
      if ((imgPacked & 0x80) !== 0) {
        const lctSize = 3 * (1 << ((imgPacked & 0x07) + 1))
        pos += lctSize
        if (pos >= bytes.length) return { kind: 'no_match' }
      }
      // LZW Minimum Code Size + sub-blocks
      if (pos >= bytes.length) return { kind: 'no_match' }
      pos += 1
      pos = skipGifSubBlocks(bytes, pos)
      if (pos === -1) return { kind: 'no_match' }
      continue
    }
    return { kind: 'no_match' }
  }

  // Must end cleanly right on `;` trailer with at least one image frame
  if (!sawTrailer || pos !== bytes.length || frameCount < 1) {
    return { kind: 'no_match' }
  }

  return { kind: 'match', format: 'gif', mime: 'image/gif', ext: 'gif', width: lsdWidth, height: lsdHeight, hasUntrustedMetadata }
}

function probeWebpContainer(bytes: Uint8Array, maxDim: number, maxPixels: number): ContainerProbe {
  if (bytes.length < 26) return { kind: 'no_match' }
  if (readAscii(bytes, 0, 4) !== 'RIFF' || readAscii(bytes, 8, 4) !== 'WEBP') return { kind: 'no_match' }

  const riffSize = readUint32LE(bytes, 4)
  // Exact RIFF size validation eliminates trailing polyglot payloads
  if (riffSize < 12 || riffSize + 8 !== bytes.length) return { kind: 'no_match' }

  const chunk = readAscii(bytes, 12, 4)
  let width = 0
  let height = 0

  if (chunk === 'VP8X') {
    if (bytes.length < 30) return { kind: 'no_match' }
    width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16))
    height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16))
  } else if (chunk === 'VP8L') {
    if (bytes.length < 25 || bytes[20] !== 0x2f) return { kind: 'no_match' }
    const bits = readUint32LE(bytes, 21)
    width = 1 + (bits & 0x3fff)
    height = 1 + ((bits >> 14) & 0x3fff)
  } else if (chunk === 'VP8 ') {
    if (bytes.length < 30) return { kind: 'no_match' }
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return { kind: 'no_match' }
    width = readUint16LE(bytes, 26) & 0x3fff
    height = readUint16LE(bytes, 28) & 0x3fff
  } else {
    return { kind: 'no_match' }
  }

  if (isDimensionBudgetError(width, height, maxDim, maxPixels)) {
    return { kind: 'budget_error', error: 'image_dimensions_too_large', detail: 'Image dimensions exceed permitted bounds.' }
  }

  // Walk RIFF subchunks to ensure intact framing up to exact EOF
  let pos = 12
  let hasUntrustedMetadata = false
  while (pos + 8 <= bytes.length) {
    const fourCc = readAscii(bytes, pos, 4)
    if (fourCc === 'EXIF' || fourCc === 'XMP ') {
      hasUntrustedMetadata = true
    }
    const chunkLen = readUint32LE(bytes, pos + 4)
    const padded = chunkLen + (chunkLen & 1)
    if (chunkLen > bytes.length || pos + 8 + padded > bytes.length) {
      return { kind: 'no_match' }
    }
    pos += 8 + padded
  }
  if (pos !== bytes.length) {
    return { kind: 'no_match' }
  }

  return { kind: 'match', format: 'webp', mime: 'image/webp', ext: 'webp', width, height, hasUntrustedMetadata }
}

type JpegHuffTable = {
  minCode: Int32Array
  maxCode: Int32Array
  valPtr: Int32Array
  huffVal: Uint8Array
}

type JpegComp = {
  id: number
  h: number
  v: number
}

function buildJpegHuffTable(counts: Uint8Array, vals: Uint8Array): JpegHuffTable {
  const minCode = new Int32Array(17)
  const maxCode = new Int32Array(17).fill(-1)
  const valPtr = new Int32Array(17)
  let p = 0
  let code = 0
  for (let len = 1; len <= 16; len++) {
    const c = counts[len - 1]
    if (c === 0) {
      maxCode[len] = -1
    } else {
      valPtr[len] = p
      minCode[len] = code
      p += c
      code += c
      maxCode[len] = code - 1
    }
    code <<= 1
  }
  return { minCode, maxCode, valPtr, huffVal: vals }
}

/**
 * Exact ITU-T T.81 (baseline SOF0, sequential SOF1, progressive SOF2) structural
 * and Huffman entropy-stream validator. Tracks MCU bit consumption so extra bytes
 * or trailing `<svg>`/HTML inserted even when the original EOI was stripped and a
 * fake `FF D9` appended are rejected deterministically (`P9-01`).
 */
function probeJpegContainer(bytes: Uint8Array, maxDim: number, maxPixels: number): ContainerProbe {
  if (bytes.length < 18 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    return { kind: 'no_match' }
  }

  let pos = 2
  let width = 0
  let height = 0
  let isProgressive = false
  let sawSof = false
  let sawSos = false
  let sawEoi = false
  let hasUntrustedMetadata = false
  let restartInterval = 0
  const comps: JpegComp[] = []
  let maxH = 1
  let maxV = 1
  const dcTables: Array<JpegHuffTable | undefined> = []
  const acTables: Array<JpegHuffTable | undefined> = []
  let nonzeroBitsets: Uint8Array[] | null = null
  let compBlockStrides: number[] = []
  let totalCompsExpected = 0
  const seenCompIdsInNonProg = new Set<number>()

  while (pos < bytes.length) {
    if (bytes[pos] !== 0xff) return { kind: 'no_match' }
    while (pos < bytes.length && bytes[pos] === 0xff) pos += 1
    if (pos >= bytes.length) return { kind: 'no_match' }

    const marker = bytes[pos]
    pos += 1

    if (marker === 0x00 || marker === 0xd8) {
      return { kind: 'no_match' }
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue
    }
    if (marker === 0xd9) {
      sawEoi = true
      break
    }

    // Disallow post-SOS metadata injection (`APPn` / `COM` after entropy scan)
    if (sawSos && ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe)) {
      return { kind: 'no_match' }
    }
    if (!sawSos && ((marker >= 0xe1 && marker <= 0xef) || marker === 0xfe)) {
      hasUntrustedMetadata = true
    }

    if (pos + 2 > bytes.length) return { kind: 'no_match' }
    const segLen = readUint16BE(bytes, pos)
    const segEnd = pos + segLen
    if (segLen < 2 || segEnd > bytes.length) return { kind: 'no_match' }
    const payloadStart = pos + 2

    if (marker === 0xdb) {
      pos = segEnd
      continue
    }

    if (marker === 0xdd) {
      if (segLen !== 4) return { kind: 'no_match' }
      restartInterval = readUint16BE(bytes, payloadStart)
      pos = segEnd
      continue
    }

    if (marker === 0xc4) {
      let p = payloadStart
      while (p < segEnd) {
        if (p + 17 > segEnd) return { kind: 'no_match' }
        const tcTh = bytes[p++]
        const tc = tcTh >> 4
        const th = tcTh & 0x0f
        if (tc > 1 || th > 3) return { kind: 'no_match' }
        const counts = bytes.subarray(p, p + 16)
        p += 16
        let totalSyms = 0
        for (let i = 0; i < 16; i++) totalSyms += counts[i]
        if (totalSyms > 256 || p + totalSyms > segEnd) return { kind: 'no_match' }
        const vals = bytes.subarray(p, p + totalSyms)
        p += totalSyms
        const table = buildJpegHuffTable(counts, vals)
        if (tc === 0) dcTables[th] = table
        else acTables[th] = table
      }
      if (p !== segEnd) return { kind: 'no_match' }
      pos = segEnd
      continue
    }

    const isSof = marker === 0xc0 || marker === 0xc1 || marker === 0xc2
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (!isSof || sawSof || segLen < 8 || pos + 8 > bytes.length) {
        return { kind: 'no_match' }
      }
      const precision = bytes[payloadStart]
      if (precision !== 8) return { kind: 'no_match' }
      height = readUint16BE(bytes, payloadStart + 1)
      width = readUint16BE(bytes, payloadStart + 3)
      if (isDimensionBudgetError(width, height, maxDim, maxPixels)) {
        return { kind: 'budget_error', error: 'image_dimensions_too_large', detail: 'Image dimensions exceed permitted bounds.' }
      }
      const nf = bytes[payloadStart + 5]
      if (nf < 1 || nf > 4 || segLen !== 8 + 3 * nf) return { kind: 'no_match' }
      isProgressive = marker === 0xc2
      maxH = 1
      maxV = 1
      comps.length = 0
      for (let i = 0; i < nf; i++) {
        const base = payloadStart + 6 + i * 3
        const id = bytes[base]
        const hv = bytes[base + 1]
        const h = hv >> 4
        const v = hv & 0x0f
        if (h < 1 || h > 4 || v < 1 || v > 4) return { kind: 'no_match' }
        if (h > maxH) maxH = h
        if (v > maxV) maxV = v
        comps.push({ id, h, v })
      }
      totalCompsExpected = nf
      if (isProgressive) {
        const mcusW = Math.ceil(width / (8 * maxH))
        const mcusH = Math.ceil(height / (8 * maxV))
        nonzeroBitsets = []
        compBlockStrides = []
        for (let i = 0; i < nf; i++) {
          const bStride = mcusW * comps[i].h
          const bRows = mcusH * comps[i].v
          compBlockStrides.push(bStride)
          nonzeroBitsets.push(new Uint8Array(Math.ceil((bStride * bRows * 64) / 8)))
        }
      }
      sawSof = true
      pos = segEnd
      continue
    }

    if (marker === 0xda) {
      if (!sawSof || segLen < 6 || payloadStart >= segEnd) return { kind: 'no_match' }
      const ns = bytes[payloadStart]
      if (ns < 1 || ns > 4 || segLen !== 6 + 2 * ns) return { kind: 'no_match' }

      const scanComps: Array<{ compIdx: number; td: number; ta: number }> = []
      for (let i = 0; i < ns; i++) {
        const cid = bytes[payloadStart + 1 + i * 2]
        const tdta = bytes[payloadStart + 2 + i * 2]
        const td = tdta >> 4
        const ta = tdta & 0x0f
        const compIdx = comps.findIndex(c => c.id === cid)
        if (compIdx === -1 || td > 3 || ta > 3) return { kind: 'no_match' }
        if (!isProgressive) seenCompIdsInNonProg.add(compIdx)
        scanComps.push({ compIdx, td, ta })
      }

      const ss = bytes[payloadStart + 1 + ns * 2]
      const se = bytes[payloadStart + 2 + ns * 2]
      const ahAl = bytes[payloadStart + 3 + ns * 2]
      const ah = ahAl >> 4
      const al = ahAl & 0x0f

      if (!isProgressive) {
        if (ss !== 0 || se !== 63 || ah !== 0 || al !== 0) return { kind: 'no_match' }
        for (const sc of scanComps) {
          if (!dcTables[sc.td] || !acTables[sc.ta]) return { kind: 'no_match' }
        }
      } else {
        if (ss > se || se > 63 || ah > 13 || al > 13) return { kind: 'no_match' }
        if (ss === 0) {
          if (se !== 0) return { kind: 'no_match' }
          if (ah === 0) {
            for (const sc of scanComps) {
              if (!dcTables[sc.td]) return { kind: 'no_match' }
            }
          }
        } else {
          if (ns !== 1) return { kind: 'no_match' }
          if (!acTables[scanComps[0].ta]) return { kind: 'no_match' }
        }
      }

      sawSos = true
      pos = segEnd

      let bitBuf = 0
      let bitCount = 0
      let scanAborted = false

      const nextEntropyByte = (): number => {
        if (pos >= bytes.length) {
          scanAborted = true
          return -1
        }
        const b = bytes[pos++]
        if (b !== 0xff) return b
        if (pos >= bytes.length) {
          scanAborted = true
          return -1
        }
        if (bytes[pos] === 0x00) {
          pos += 1
          return 0xff
        }
        scanAborted = true
        return -1
      }

      const readBits = (n: number): number => {
        if (n === 0) return 0
        while (bitCount < n) {
          const nb = nextEntropyByte()
          if (nb < 0) return -1
          bitBuf = (bitBuf << 8) | nb
          bitCount += 8
        }
        bitCount -= n
        const val = (bitBuf >>> bitCount) & ((1 << n) - 1)
        bitBuf &= (1 << bitCount) - 1
        return val
      }

      const decodeHuff = (tbl: JpegHuffTable): number => {
        let code = 0
        for (let len = 1; len <= 16; len++) {
          const bit = readBits(1)
          if (bit < 0) return -1
          code = (code << 1) | bit
          if (code <= tbl.maxCode[len]) {
            const idx = tbl.valPtr[len] + (code - tbl.minCode[len])
            if (idx < 0 || idx >= tbl.huffVal.length) {
              scanAborted = true
              return -1
            }
            return tbl.huffVal[idx]
          }
        }
        scanAborted = true
        return -1
      }

      const consumeRestartIfDue = (mcuCount: number, rstNum: number): boolean => {
        if (restartInterval <= 0 || mcuCount === 0 || mcuCount % restartInterval !== 0) {
          return true
        }
        bitCount = 0
        bitBuf = 0
        while (pos < bytes.length - 1 && bytes[pos] === 0xff && bytes[pos + 1] === 0xff) {
          pos += 1
        }
        if (pos + 2 > bytes.length || bytes[pos] !== 0xff || bytes[pos + 1] !== 0xd0 + (rstNum % 8)) {
          return false
        }
        pos += 2
        return true
      }

      const setNz = (bitset: Uint8Array, idx: number): void => {
        bitset[idx >>> 3] |= 1 << (idx & 7)
      }
      const getNz = (bitset: Uint8Array, idx: number): boolean => {
        return (bitset[idx >>> 3] & (1 << (idx & 7))) !== 0
      }

      const interleaved = ns > 1
      const mcusW = Math.ceil(width / (8 * maxH))
      const mcusH = Math.ceil(height / (8 * maxV))
      const singleComp = comps[scanComps[0].compIdx]
      const blocksW = interleaved
        ? mcusW
        : Math.ceil((width * singleComp.h) / (8 * maxH))
      const blocksH = interleaved
        ? mcusH
        : Math.ceil((height * singleComp.v) / (8 * maxV))
      const totalMcus = blocksW * blocksH

      let rstCounter = 0
      let eobRun = 0

      if (!isProgressive) {
        for (let mcu = 0; mcu < totalMcus; mcu++) {
          if (!consumeRestartIfDue(mcu, rstCounter)) return { kind: 'no_match' }
          if (restartInterval > 0 && mcu > 0 && mcu % restartInterval === 0) rstCounter += 1

          for (const sc of scanComps) {
            const c = comps[sc.compIdx]
            const rep = interleaved ? c.h * c.v : 1
            const dcTbl = dcTables[sc.td]!
            const acTbl = acTables[sc.ta]!
            for (let b = 0; b < rep; b++) {
              const sDc = decodeHuff(dcTbl)
              if (sDc < 0 || sDc > 11) return { kind: 'no_match' }
              if (readBits(sDc) < 0) return { kind: 'no_match' }

              let k = 1
              while (k < 64) {
                const sym = decodeHuff(acTbl)
                if (sym < 0) return { kind: 'no_match' }
                const r = sym >> 4
                const s = sym & 0x0f
                if (s === 0) {
                  if (r === 15) {
                    k += 16
                    continue
                  }
                  break
                }
                k += r
                if (k >= 64) return { kind: 'no_match' }
                if (readBits(s) < 0) return { kind: 'no_match' }
                k += 1
              }
              if (k > 64) return { kind: 'no_match' }
            }
          }
          if (scanAborted) return { kind: 'no_match' }
        }
      } else if (ss === 0) {
        for (let mcu = 0; mcu < totalMcus; mcu++) {
          if (!consumeRestartIfDue(mcu, rstCounter)) return { kind: 'no_match' }
          if (restartInterval > 0 && mcu > 0 && mcu % restartInterval === 0) rstCounter += 1

          const mcuX = interleaved ? mcu % mcusW : 0
          const mcuY = interleaved ? Math.floor(mcu / mcusW) : 0
          for (const sc of scanComps) {
            const c = comps[sc.compIdx]
            const nz = nonzeroBitsets![sc.compIdx]
            const stride = compBlockStrides[sc.compIdx]
            const dcTbl = ah === 0 ? dcTables[sc.td]! : null
            const vSteps = interleaved ? c.v : 1
            const hSteps = interleaved ? c.h : 1
            for (let vy = 0; vy < vSteps; vy++) {
              for (let hx = 0; hx < hSteps; hx++) {
                const bx = interleaved ? mcuX * c.h + hx : mcu % blocksW
                const by = interleaved ? mcuY * c.v + vy : Math.floor(mcu / blocksW)
                const blockOffset = (by * stride + bx) * 64
                if (ah === 0) {
                  const sDc = decodeHuff(dcTbl!)
                  if (sDc < 0 || sDc > 11) return { kind: 'no_match' }
                  const v = readBits(sDc)
                  if (v < 0) return { kind: 'no_match' }
                  if (v !== 0) setNz(nz, blockOffset)
                } else {
                  if (readBits(1) < 0) return { kind: 'no_match' }
                }
              }
            }
          }
          if (scanAborted) return { kind: 'no_match' }
        }
      } else {
        const sc = scanComps[0]
        const acTbl = acTables[sc.ta]!
        const nz = nonzeroBitsets![sc.compIdx]
        const stride = compBlockStrides[sc.compIdx]

        for (let mcu = 0; mcu < totalMcus; mcu++) {
          if (!consumeRestartIfDue(mcu, rstCounter)) return { kind: 'no_match' }
          if (restartInterval > 0 && mcu > 0 && mcu % restartInterval === 0) {
            rstCounter += 1
            eobRun = 0
          }
          const bx = mcu % blocksW
          const by = Math.floor(mcu / blocksW)
          const blockOffset = (by * stride + bx) * 64

          if (ah === 0) {
            if (eobRun > 0) {
              eobRun -= 1
              continue
            }
            let k = ss
            while (k <= se) {
              const sym = decodeHuff(acTbl)
              if (sym < 0) return { kind: 'no_match' }
              const r = sym >> 4
              const s = sym & 0x0f
              if (s === 0) {
                if (r === 15) {
                  k += 16
                  if (k > se + 1) return { kind: 'no_match' }
                  continue
                }
                const extra = readBits(r)
                if (extra < 0) return { kind: 'no_match' }
                eobRun = (1 << r) + extra - 1
                break
              }
              k += r
              if (k > se) return { kind: 'no_match' }
              const v = readBits(s)
              if (v < 0) return { kind: 'no_match' }
              if (v !== 0) setNz(nz, blockOffset + k)
              k += 1
            }
          } else {
            let k = ss
            if (eobRun === 0) {
              while (k <= se) {
                const sym = decodeHuff(acTbl)
                if (sym < 0) return { kind: 'no_match' }
                let r = sym >> 4
                const s = sym & 0x0f
                let pendingSignBit = 0
                if (s === 1) {
                  pendingSignBit = 1
                  if (readBits(1) < 0) return { kind: 'no_match' }
                } else if (s === 0) {
                  if (r !== 15) {
                    const extra = readBits(r)
                    if (extra < 0) return { kind: 'no_match' }
                    eobRun = (1 << r) + extra
                    break
                  }
                } else {
                  return { kind: 'no_match' }
                }

                while (k <= se) {
                  if (getNz(nz, blockOffset + k)) {
                    if (readBits(1) < 0) return { kind: 'no_match' }
                  } else {
                    if (r === 0) {
                      if (pendingSignBit === 1) {
                        setNz(nz, blockOffset + k)
                      }
                      k += 1
                      break
                    }
                    r -= 1
                  }
                  k += 1
                }
                if (scanAborted) return { kind: 'no_match' }
              }
            }
            if (eobRun > 0) {
              while (k <= se) {
                if (getNz(nz, blockOffset + k)) {
                  if (readBits(1) < 0) return { kind: 'no_match' }
                }
                k += 1
              }
              eobRun -= 1
            }
          }
          if (scanAborted) return { kind: 'no_match' }
        }
      }
      continue
    }

    pos = segEnd
  }

  if (!sawSof || !sawSos || !sawEoi || pos !== bytes.length) {
    return { kind: 'no_match' }
  }
  if (!isProgressive && seenCompIdsInNonProg.size < totalCompsExpected) {
    return { kind: 'no_match' }
  }
  return { kind: 'match', format: 'jpeg', mime: 'image/jpeg', ext: 'jpg', width, height, hasUntrustedMetadata }
}

/**
 * Re-exported byte-capped stream reader (legacy name kept for callers).
 */
export async function readCappedBytes(
  stream: ReadableStream<Uint8Array>,
  maxBytes = MARKETPLACE_MAX_IMAGE_BYTES,
): Promise<{ tooLarge: boolean; bytes: Uint8Array }> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return { tooLarge: true, bytes: new Uint8Array(0) }
      }
      chunks.push(value)
    }
  } finally {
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
  return { tooLarge: false, bytes: out }
}

/**
 * Inspects image bytes via strict container/dimension/pixel budgets followed by
 * full raster pixel decoding (`@cf-wasm/photon` / `modern-gif`). Fails closed
 * if no decoder is registered or supplied.
 */
export async function inspectMarketplaceImageBytes(
  bytes: Uint8Array,
  expectedExtension?: string | null,
  maxBytesOrLimits: number | ImageLimits = MARKETPLACE_MAX_IMAGE_BYTES,
): Promise<ImageValidationResult> {
  const limits: ImageLimits = typeof maxBytesOrLimits === 'number'
    ? { maxBytes: maxBytesOrLimits }
    : maxBytesOrLimits

  const maxBytes = limits.maxBytes ?? MARKETPLACE_MAX_IMAGE_BYTES
  const maxDim = limits.maxDimension ?? MAX_IMAGE_DIMENSION
  const maxPixels = limits.maxPixels ?? MAX_IMAGE_PIXELS
  const maxGifFrames = limits.maxGifFrames ?? MAX_GIF_FRAMES
  const maxGifPixels = limits.maxGifTotalPixels ?? MAX_GIF_TOTAL_PIXELS
  const decodeRaster = limits.decodeRaster ?? defaultRasterDecoder

  if (!bytes || bytes.byteLength <= 0) {
    return { ok: false, error: 'empty_file', detail: 'Image payload is empty.' }
  }
  if (bytes.byteLength > maxBytes) {
    return { ok: false, error: 'file_too_large', detail: 'Image exceeds 5 MB limit.' }
  }
  if (hasDisallowedLeadingMarkup(bytes)) {
    return { ok: false, error: 'disallowed_markup', detail: 'SVG/HTML/XML payloads are rejected.' }
  }

  const probes = [
    probePngContainer(bytes, maxDim, maxPixels),
    probeGifContainer(bytes, maxDim, maxPixels, maxGifFrames, maxGifPixels),
    probeWebpContainer(bytes, maxDim, maxPixels),
    probeJpegContainer(bytes, maxDim, maxPixels),
  ]

  let matched: Extract<ContainerProbe, { kind: 'match' }> | null = null
  for (const p of probes) {
    if (p.kind === 'budget_error') {
      return { ok: false, error: p.error, detail: p.detail }
    }
    if (p.kind === 'match') {
      matched = p
      break
    }
  }

  if (!matched) {
    return {
      ok: false,
      error: 'invalid_image_content',
      detail: 'Bytes do not form a valid intact JPEG, PNG, WebP, or GIF image.',
    }
  }

  if (expectedExtension) {
    const cleanExt = expectedExtension.trim().toLowerCase().replace(/^\./, '')
    const expectedMime = EXT_TO_MIME[cleanExt]
    if (!expectedMime || expectedMime !== matched.mime) {
      return { ok: false, error: 'extension_mismatch', detail: 'Image content format does not match file extension.' }
    }
  }

  if (!decodeRaster) {
    return {
      ok: false,
      error: 'decoder_unavailable',
      detail: 'Raster image decoder is unavailable.',
    }
  }

  let decoded: RasterDecodeOutput
  try {
    decoded = await decodeRaster(bytes, matched.format)
  } catch (err) {
    if (err instanceof DecoderUnavailableError) {
      return {
        ok: false,
        error: 'decoder_unavailable',
        detail: 'Raster image decoder is unavailable.',
      }
    }
    return {
      ok: false,
      error: 'invalid_image_content',
      detail: 'Image bitstream failed raster decoding.',
    }
  }

  if (
    !decoded ||
    !Number.isInteger(decoded.width) ||
    !Number.isInteger(decoded.height) ||
    isDimensionBudgetError(decoded.width, decoded.height, maxDim, maxPixels) ||
    decoded.width !== matched.width ||
    decoded.height !== matched.height
  ) {
    return {
      ok: false,
      error: 'invalid_image_content',
      detail: 'Decoded raster dimensions failed verification.',
    }
  }

  const frameCount = decoded.frameCount ?? 1
  const totalPixels = decoded.totalPixels ?? (decoded.width * decoded.height)
  if (matched.format === 'gif') {
    if (frameCount < 1 || frameCount > maxGifFrames || totalPixels > maxGifPixels) {
      return {
        ok: false,
        error: 'gif_too_complex',
        detail: 'Animated GIF exceeds frame or total pixel budget.',
      }
    }
  }

  return {
    ok: true,
    image: {
      mime: matched.mime,
      ext: matched.ext,
      width: decoded.width,
      height: decoded.height,
      byteLength: bytes.byteLength,
      frameCount,
      ...(decoded.canonicalBytes ? { canonicalBytes: decoded.canonicalBytes } : {}),
      ...(matched.hasUntrustedMetadata ? { hasUntrustedMetadata: true } : {}),
    },
  }
}
