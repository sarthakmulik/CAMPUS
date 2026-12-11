import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const gradlePath = path.join(ROOT, 'android', 'app', 'build.gradle')
const apkPath = path.join(ROOT, 'CAMPUS.apk')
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

const versionCode = Number(codeMatch[1])
const versionName = nameMatch[1].trim()
const apkBuf = fs.readFileSync(apkPath)
const sha256 = crypto.createHash('sha256').update(apkBuf).digest('hex')

const notesArgs = process.argv.slice(2).filter(Boolean)
const defaultNotes = [
  'In-app Android self-updater with SHA-256 verification and progress indicator',
  '120Hz Android display mode unlock and smoother scroll physics',
  'My College editorial feed redesign, collapsed expired poll verdicts, and pinned Chats searchbar',
]

const manifest = {
  versionCode,
  versionName,
  minSupportedVersionCode: 33,
  apkUrl: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/CAMPUS.apk',
  sha256,
  sizeBytes: apkBuf.length,
  publishedAt: new Date().toISOString(),
  notes: notesArgs.length > 0 ? notesArgs : defaultNotes,
}

fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
console.log(`Wrote ${outPath} -> v${versionName} (code ${versionCode}), ${apkBuf.length} bytes, sha256=${sha256}`)
