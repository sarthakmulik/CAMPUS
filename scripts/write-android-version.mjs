import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const gradlePath = path.join(ROOT, 'android', 'app', 'build.gradle')
const apkPath = path.join(ROOT, 'CAMPUS.apk')
const otaZipPath = path.join(ROOT, 'campus-web-bundle.zip')
const outPath = path.join(ROOT, 'public', 'android-version.json')

const gradleSrc = fs.readFileSync(gradlePath, 'utf8')
const codeMatch = gradleSrc.match(/versionCode\s+(\d+)/)
const nameMatch = gradleSrc.match(/versionName\s+["']([^"']+)["']/)
if (!codeMatch || !nameMatch) {
  throw new Error('Could not parse versionCode / versionName from android/app/build.gradle')
}
if (!fs.existsSync(apkPath)) {
  throw new Error(`APK not found at ${apkPath} — build release APK and copy it to CAMPUS.apk first.`)
}

const args = process.argv.slice(2)
const flags = Object.fromEntries(
  args
    .filter(a => a.startsWith('--') && a.includes('='))
    .map(a => {
      const idx = a.indexOf('=')
      return [a.slice(2, idx), a.slice(idx + 1)]
    }),
)
const notesArgs = args.filter(a => !a.startsWith('--')).filter(Boolean)

const versionCode = Number(codeMatch[1])
const versionName = nameMatch[1].trim()
const apkBuf = fs.readFileSync(apkPath)
const sha256 = crypto.createHash('sha256').update(apkBuf).digest('hex')

const defaultNotes = [
  'Silent background OTA web updates so new features & fixes arrive automatically.',
  'In-app Android self-updater with SHA-256 verification and 2-strike rollback safety.',
  '120Hz Android display mode, pinned Chats searchbar, and compact expired poll verdicts.',
]

let ota
if (fs.existsSync(otaZipPath)) {
  const otaBuf = fs.readFileSync(otaZipPath)
  const otaSha = crypto.createHash('sha256').update(otaBuf).digest('hex')
  const bundleCode = Number(flags['bundle-code'] ?? versionCode)
  const bundleVersion = (flags['bundle-version'] ?? versionName).trim()
  const minNativeVersionCode = Number(flags['min-native'] ?? 38)
  ota = {
    bundleCode,
    bundleVersion,
    minNativeVersionCode,
    url: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/campus-web-bundle.zip',
    sha256: otaSha,
    sizeBytes: otaBuf.length,
  }
}

const manifest = {
  versionCode,
  versionName,
  minSupportedVersionCode: 33,
  apkUrl: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/CAMPUS.apk',
  sha256,
  sizeBytes: apkBuf.length,
  ...(ota ? { ota } : {}),
  publishedAt: new Date().toISOString(),
  notes: notesArgs.length > 0 ? notesArgs : defaultNotes,
}

fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
console.log(
  `Wrote ${outPath} -> v${versionName} (code ${versionCode}), apk=${apkBuf.length} bytes`
    + (ota ? `, ota=${ota.bundleVersion} (code ${ota.bundleCode}, ${ota.sizeBytes} bytes)` : ''),
)
