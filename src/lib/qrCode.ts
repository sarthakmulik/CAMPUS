/**
 * Pure TypeScript ISO/IEC 18004 QR Code generator (Byte mode, EC Level M, Versions 1–10).
 * Zero external network calls or third-party dependencies — works 100% offline on Android & web.
 */

export interface QrMatrix {
  version: number
  size: number
  modules: Uint8Array // 1 = dark, 0 = light (row-major size * size)
}

type EcBlockSpec = {
  version: number
  size: number
  totalCodewords: number
  ecPerBlock: number
  g1Blocks: number
  g1Data: number
  g2Blocks: number
  g2Data: number
  remainderBits: number
  alignments: number[]
}

// ISO/IEC 18004 EC Level M specifications for Versions 1..10
const VERSION_SPECS: EcBlockSpec[] = [
  { version: 1,  size: 21, totalCodewords: 26,  ecPerBlock: 10, g1Blocks: 1, g1Data: 16, g2Blocks: 0, g2Data: 0,  remainderBits: 0, alignments: [] },
  { version: 2,  size: 25, totalCodewords: 44,  ecPerBlock: 16, g1Blocks: 1, g1Data: 28, g2Blocks: 0, g2Data: 0,  remainderBits: 7, alignments: [6, 18] },
  { version: 3,  size: 29, totalCodewords: 70,  ecPerBlock: 26, g1Blocks: 1, g1Data: 44, g2Blocks: 0, g2Data: 0,  remainderBits: 7, alignments: [6, 22] },
  { version: 4,  size: 33, totalCodewords: 100, ecPerBlock: 18, g1Blocks: 2, g1Data: 32, g2Blocks: 0, g2Data: 0,  remainderBits: 7, alignments: [6, 26] },
  { version: 5,  size: 37, totalCodewords: 134, ecPerBlock: 24, g1Blocks: 2, g1Data: 43, g2Blocks: 0, g2Data: 0,  remainderBits: 7, alignments: [6, 30] },
  { version: 6,  size: 41, totalCodewords: 172, ecPerBlock: 16, g1Blocks: 4, g1Data: 27, g2Blocks: 0, g2Data: 0,  remainderBits: 7, alignments: [6, 34] },
  { version: 7,  size: 45, totalCodewords: 196, ecPerBlock: 18, g1Blocks: 4, g1Data: 31, g2Blocks: 0, g2Data: 0,  remainderBits: 0, alignments: [6, 22, 38] },
  { version: 8,  size: 49, totalCodewords: 242, ecPerBlock: 22, g1Blocks: 2, g1Data: 38, g2Blocks: 2, g2Data: 39, remainderBits: 0, alignments: [6, 24, 42] },
  { version: 9,  size: 53, totalCodewords: 292, ecPerBlock: 22, g1Blocks: 3, g1Data: 36, g2Blocks: 2, g2Data: 37, remainderBits: 0, alignments: [6, 26, 46] },
  { version: 10, size: 57, totalCodewords: 346, ecPerBlock: 26, g1Blocks: 4, g1Data: 43, g2Blocks: 1, g2Data: 44, remainderBits: 0, alignments: [6, 28, 50] },
]

// GF(256) log/exp tables with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function rsGeneratorPoly(ecCount: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < ecCount; i++) {
    const next = new Uint8Array(poly.length + 1)
    const factor = GF_EXP[i]
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], factor)
    }
    poly = next
  }
  return poly
}

function rsComputeEc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount)
  const res = new Uint8Array(data.length + ecCount)
  res.set(data)
  for (let i = 0; i < data.length; i++) {
    const coef = res[i]
    if (coef === 0) continue
    for (let j = 0; j < gen.length; j++) {
      res[i + j] ^= gfMul(gen[j], coef)
    }
  }
  return res.slice(data.length)
}

function pushBits(buf: number[], value: number, len: number) {
  for (let i = len - 1; i >= 0; i--) {
    buf.push((value >>> i) & 1)
  }
}

function chooseSpec(byteLen: number): EcBlockSpec {
  for (const spec of VERSION_SPECS) {
    const totalDataCodewords = spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data
    const charCountBits = spec.version <= 9 ? 8 : 16
    const overheadBits = 4 + charCountBits
    if (overheadBits + byteLen * 8 <= totalDataCodewords * 8) {
      return spec
    }
  }
  throw new Error('QR payload exceeds supported Version 10 capacity (213 bytes).')
}

function encodeDataCodewords(bytes: Uint8Array, spec: EcBlockSpec): Uint8Array {
  const totalData = spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data
  const maxBits = totalData * 8
  const bits: number[] = []

  // Mode indicator 0100 (Byte)
  pushBits(bits, 0b0100, 4)
  // Character count indicator (8 bits for V1..9, 16 bits for V10)
  pushBits(bits, bytes.length, spec.version <= 9 ? 8 : 16)
  for (let i = 0; i < bytes.length; i++) {
    pushBits(bits, bytes[i], 8)
  }
  // Terminator (up to 4 zero bits)
  const termLen = Math.min(4, maxBits - bits.length)
  for (let i = 0; i < termLen; i++) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const codewords = new Uint8Array(totalData)
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0
    for (let b = 0; b < 8; b++) val = (val << 1) | bits[i + b]
    codewords[i / 8] = val
  }

  let padIdx = bits.length / 8
  let toggle = true
  while (padIdx < totalData) {
    codewords[padIdx++] = toggle ? 0xec : 0x11
    toggle = !toggle
  }
  return codewords
}

function buildFinalBitStream(data: Uint8Array, spec: EcBlockSpec): number[] {
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0

  for (let i = 0; i < spec.g1Blocks; i++) {
    const block = data.slice(offset, offset + spec.g1Data)
    offset += spec.g1Data
    dataBlocks.push(block)
    ecBlocks.push(rsComputeEc(block, spec.ecPerBlock))
  }
  for (let i = 0; i < spec.g2Blocks; i++) {
    const block = data.slice(offset, offset + spec.g2Data)
    offset += spec.g2Data
    dataBlocks.push(block)
    ecBlocks.push(rsComputeEc(block, spec.ecPerBlock))
  }

  const maxDataLen = Math.max(spec.g1Data, spec.g2Data)
  const finalBytes: number[] = []
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) finalBytes.push(block[i])
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      finalBytes.push(ec[i])
    }
  }

  const bits: number[] = []
  for (const byte of finalBytes) pushBits(bits, byte, 8)
  for (let i = 0; i < spec.remainderBits; i++) bits.push(0)
  return bits
}

function formatBitsLevelM(mask: number): number {
  const data = (0b00 << 3) | mask // Level M = 00
  let rem = data << 10
  const gen = 0x537
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= gen << (i - 10)
  }
  return ((data << 10) | rem) ^ 0x5412
}

function versionBits(version: number): number {
  let rem = version << 12
  const gen = 0x1f25
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= gen << (i - 12)
  }
  return (version << 12) | rem
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0
    case 1: return r % 2 === 0
    case 2: return c % 3 === 0
    case 3: return (r + c) % 3 === 0
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  }
}

function buildFunctionGrid(spec: EcBlockSpec) {
  const n = spec.size
  const isFunc = new Uint8Array(n * n)
  const mods = new Uint8Array(n * n)
  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= n || c < 0 || c >= n) return
    isFunc[r * n + c] = 1
    mods[r * n + c] = dark ? 1 : 0
  }

  const placeFinder = (top: number, left: number) => {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const r = top + dy
        const c = left + dx
        if (r < 0 || r >= n || c < 0 || c >= n) continue
        const inBox = dy >= 0 && dy <= 6 && dx >= 0 && dx <= 6
        const dark =
          inBox && (
            dy === 0 || dy === 6 || dx === 0 || dx === 6 ||
            (dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4)
          )
        setFunc(r, c, dark)
      }
    }
  }

  placeFinder(0, 0)
  placeFinder(0, n - 7)
  placeFinder(n - 7, 0)

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0)
    setFunc(i, 6, i % 2 === 0)
  }

  // Dark module
  setFunc(n - 8, 8, true)

  // Alignment patterns
  const pos = spec.alignments
  for (let i = 0; i < pos.length; i++) {
    for (let j = 0; j < pos.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === pos.length - 1) || (i === pos.length - 1 && j === 0)) {
        continue
      }
      const cy = pos[i]
      const cx = pos[j]
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const dist = Math.max(Math.abs(dy), Math.abs(dx))
          setFunc(cy + dy, cx + dx, dist === 2 || dist === 0)
        }
      }
    }
  }

  // Reserve format info strips (never clobbering the dark module at (n - 8, 8))
  for (let i = 0; i <= 8; i++) {
    if (!isFunc[8 * n + i]) setFunc(8, i, false)
    if (!isFunc[i * n + 8]) setFunc(i, 8, false)
  }
  for (let i = n - 8; i < n; i++) {
    if (!isFunc[8 * n + i]) setFunc(8, i, false)
  }
  for (let i = n - 7; i < n; i++) {
    if (!isFunc[i * n + 8]) setFunc(i, 8, false)
  }

  // Version info blocks (versions >= 7)
  if (spec.version >= 7) {
    const vBits = versionBits(spec.version)
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) === 1
      const a = Math.floor(i / 3)
      const b = n - 11 + (i % 3)
      setFunc(a, b, bit)
      setFunc(b, a, bit)
    }
  }

  return { isFunc, mods }
}

function drawFormatInfo(mods: Uint8Array, n: number, mask: number) {
  const fmt = formatBitsLevelM(mask)
  for (let i = 0; i <= 5; i++) mods[8 * n + i] = (fmt >>> i) & 1
  mods[8 * n + 7] = (fmt >>> 6) & 1
  mods[8 * n + 8] = (fmt >>> 7) & 1
  mods[7 * n + 8] = (fmt >>> 8) & 1
  for (let i = 9; i < 15; i++) mods[(14 - i) * n + 8] = (fmt >>> i) & 1

  for (let i = 0; i < 7; i++) mods[(n - 1 - i) * n + 8] = (fmt >>> i) & 1
  for (let i = 7; i < 15; i++) mods[8 * n + (n - 15 + i)] = (fmt >>> i) & 1
}

function penaltyScore(mods: Uint8Array, n: number): number {
  let score = 0

  // Rule 1: 5+ consecutive modules in row/col
  for (let r = 0; r < n; r++) {
    let runColor = mods[r * n]
    let runLen = 1
    for (let c = 1; c < n; c++) {
      const m = mods[r * n + c]
      if (m === runColor) {
        runLen++
        if (runLen === 5) score += 3
        else if (runLen > 5) score += 1
      } else {
        runColor = m
        runLen = 1
      }
    }
  }
  for (let c = 0; c < n; c++) {
    let runColor = mods[c]
    let runLen = 1
    for (let r = 1; r < n; r++) {
      const m = mods[r * n + c]
      if (m === runColor) {
        runLen++
        if (runLen === 5) score += 3
        else if (runLen > 5) score += 1
      } else {
        runColor = m
        runLen = 1
      }
    }
  }

  // Rule 2: 2x2 uniform blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const a = mods[r * n + c]
      if (a === mods[r * n + c + 1] && a === mods[(r + 1) * n + c] && a === mods[(r + 1) * n + c + 1]) {
        score += 3
      }
    }
  }

  // Rule 3: 1:1:3:1:1 patterns (1011101 with 4 lights on one side)
  const matchesFinderLike = (line: Uint8Array, start: number) =>
    line[start] === 1 && line[start + 1] === 0 && line[start + 2] === 1 &&
    line[start + 3] === 1 && line[start + 4] === 1 && line[start + 5] === 0 && line[start + 6] === 1
  const line = new Uint8Array(n)
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) line[c] = mods[r * n + c]
    for (let c = 0; c <= n - 11; c++) {
      if (
        (matchesFinderLike(line, c) && line[c + 7] === 0 && line[c + 8] === 0 && line[c + 9] === 0 && line[c + 10] === 0) ||
        (line[c] === 0 && line[c + 1] === 0 && line[c + 2] === 0 && line[c + 3] === 0 && matchesFinderLike(line, c + 4))
      ) score += 40
    }
  }
  for (let c = 0; c < n; c++) {
    for (let r = 0; r < n; r++) line[r] = mods[r * n + c]
    for (let r = 0; r <= n - 11; r++) {
      if (
        (matchesFinderLike(line, r) && line[r + 7] === 0 && line[r + 8] === 0 && line[r + 9] === 0 && line[r + 10] === 0) ||
        (line[r] === 0 && line[r + 1] === 0 && line[r + 2] === 0 && line[r + 3] === 0 && matchesFinderLike(line, r + 4))
      ) score += 40
    }
  }

  // Rule 4: dark ratio deviation from 50%
  let dark = 0
  for (let i = 0; i < mods.length; i++) if (mods[i]) dark++
  const pct = (dark * 100) / (n * n)
  const k = Math.floor(Math.abs(pct - 50) / 5)
  score += k * 10

  return score
}

export function generateQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text)
  const spec = chooseSpec(bytes.length)
  const data = encodeDataCodewords(bytes, spec)
  const bits = buildFinalBitStream(data, spec)
  const { isFunc, mods: baseMods } = buildFunctionGrid(spec)
  const n = spec.size

  // Place raw data bits using zig-zag upward/downward column pairs
  const rawMods = baseMods.slice()
  let bitIdx = 0
  let upward = true
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5 // skip timing column
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx
        const idx = r * n + c
        if (!isFunc[idx]) {
          rawMods[idx] = bitIdx < bits.length ? bits[bitIdx++] : 0
        }
      }
    }
    upward = !upward
  }

  // Pick optimal mask 0..7
  let bestMask = 0
  let bestScore = Infinity
  let bestMods = rawMods

  for (let mask = 0; mask < 8; mask++) {
    const candidate = rawMods.slice()
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        const idx = r * n + c
        if (!isFunc[idx] && maskBit(mask, r, c)) {
          candidate[idx] ^= 1
        }
      }
    }
    drawFormatInfo(candidate, n, mask)
    const s = penaltyScore(candidate, n)
    if (s < bestScore) {
      bestScore = s
      bestMask = mask
      bestMods = candidate
    }
  }

  void bestMask
  return { version: spec.version, size: n, modules: bestMods }
}

/** Build a compact SVG string for direct download / vector crispness. */
export function qrMatrixToSvg(matrix: QrMatrix, quietZone = 4, fg = '#111827', bg = '#ffffff'): string {
  const total = matrix.size + quietZone * 2
  const parts: string[] = []
  for (let r = 0; r < matrix.size; r++) {
    for (let c = 0; c < matrix.size; c++) {
      if (matrix.modules[r * matrix.size + c]) {
        parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`)
      }
    }
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">`,
    `<rect width="${total}" height="${total}" fill="${bg}"/>`,
    `<path d="${parts.join('')}" fill="${fg}"/>`,
    '</svg>',
  ].join('')
}

export function buildBrandQrUrl(slug: string, campaignId?: string | null): string {
  const cleanSlug = slug.trim().toLowerCase()
  const origin =
    typeof window !== 'undefined' && window.location.origin && /^https?:/i.test(window.location.origin)
      ? window.location.origin
      : 'https://campus.social'
  const query = campaignId ? `?c=${encodeURIComponent(campaignId)}&src=qr` : '?src=qr'
  return `${origin}/#brand/${encodeURIComponent(cleanSlug)}${query}`
}
