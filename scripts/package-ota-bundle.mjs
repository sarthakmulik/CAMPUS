import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const ROOT = process.cwd()
const DIST_DIR = path.join(ROOT, 'dist')
const OUT_ZIP = path.join(ROOT, 'campus-web-bundle.zip')

if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
  throw new Error(`Missing ${path.join(DIST_DIR, 'index.html')} — run "npm run build" first.`)
}

const EXCLUDE_PREFIXES = ['design/', 'android-version.json', '_headers', 'mobile-harness.html']

function walkFiles(dir, prefix = '') {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  const out = []
  for (const e of entries) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name
    if (EXCLUDE_PREFIXES.some(p => rel === p || rel.startsWith(p))) continue
    const full = path.join(dir, e.name)
    if (e.isDirectory()) {
      out.push(...walkFiles(full, rel))
    } else if (e.isFile() && !e.name.endsWith('.map')) {
      out.push({ rel, full })
    }
  }
  return out
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[i] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function buildZipBuffer(fileEntries) {
  const localChunks = []
  const centralChunks = []
  let offset = 0

  for (const { rel, full } of fileEntries) {
    const nameBuf = Buffer.from(rel.replace(/\\/g, '/'), 'utf8')
    const raw = fs.readFileSync(full)
    const compressed = zlib.deflateRawSync(raw, { level: 9 })
    const useStore = compressed.length >= raw.length
    const payload = useStore ? raw : compressed
    const method = useStore ? 0 : 8
    const crc = crc32(raw)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4) // version needed
    localHeader.writeUInt16LE(0x0800, 6) // UTF-8 flag
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(0x5421, 12)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(payload.length, 18)
    localHeader.writeUInt32LE(raw.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localChunks.push(localHeader, nameBuf, payload)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x5421, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)

    centralChunks.push(central, nameBuf)
    offset += localHeader.length + nameBuf.length + payload.length
  }

  const centralSize = centralChunks.reduce((sum, b) => sum + b.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(fileEntries.length, 8)
  eocd.writeUInt16LE(fileEntries.length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localChunks, ...centralChunks, eocd])
}

const files = walkFiles(DIST_DIR)
const zipBuf = buildZipBuffer(files)
fs.writeFileSync(OUT_ZIP, zipBuf)
const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex')
console.log(`Wrote ${OUT_ZIP} (${files.length} files, ${zipBuf.length} bytes, sha256=${sha256})`)
