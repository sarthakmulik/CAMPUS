import test from 'node:test'
import assert from 'node:assert/strict'
import { isTrustedApkDownloadUrl, parseAndroidUpdateManifest } from './appUpdater'

const VALID_SHA = 'faba6031e53b057351846f676001b78edf180b8bb2529895a350da03b87885c2'

test('isTrustedApkDownloadUrl strictly enforces HTTPS GitHub Releases / CDN origins', () => {
  assert.equal(
    isTrustedApkDownloadUrl('https://github.com/sarthakmulik/CAMPUS/releases/latest/download/CAMPUS.apk'),
    true,
  )
  assert.equal(
    isTrustedApkDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset-123/CAMPUS.apk'),
    true,
  )
  assert.equal(
    isTrustedApkDownloadUrl('https://release-assets.githubusercontent.com/some-asset/CAMPUS.apk'),
    true,
  )

  // Reject non-HTTPS, forks/other repos, and arbitrary hosts
  assert.equal(
    isTrustedApkDownloadUrl('http://github.com/sarthakmulik/CAMPUS/releases/latest/download/CAMPUS.apk'),
    false,
  )
  assert.equal(
    isTrustedApkDownloadUrl('https://github.com/someone-else/CAMPUS/releases/latest/download/CAMPUS.apk'),
    false,
  )
  assert.equal(isTrustedApkDownloadUrl('https://evil.example.com/CAMPUS.apk'), false)
})

test('parseAndroidUpdateManifest validates schema, SHA-256 format, and caps notes', () => {
  const valid = parseAndroidUpdateManifest({
    versionCode: 36,
    versionName: '1.0.35',
    minSupportedVersionCode: 33,
    apkUrl: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/CAMPUS.apk',
    sha256: VALID_SHA.toUpperCase(),
    sizeBytes: 10283022,
    notes: ['1', '2', '3', '4', '5', '6', '7'],
  })
  assert.ok(valid)
  assert.equal(valid.versionCode, 36)
  assert.equal(valid.versionName, '1.0.35')
  assert.equal(valid.minSupportedVersionCode, 33)
  assert.equal(valid.sha256, VALID_SHA)
  assert.equal(valid.notes.length, 6)

  // Reject invalid checksum / untrusted URL / invalid versionCode
  assert.equal(
    parseAndroidUpdateManifest({
      versionCode: 36,
      versionName: '1.0.35',
      apkUrl: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/CAMPUS.apk',
      sha256: 'not-a-valid-sha',
    }),
    null,
  )
  assert.equal(
    parseAndroidUpdateManifest({
      versionCode: -1,
      versionName: '1.0.35',
      apkUrl: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/CAMPUS.apk',
      sha256: VALID_SHA,
    }),
    null,
  )
  assert.equal(
    parseAndroidUpdateManifest({
      versionCode: 36,
      versionName: '1.0.35',
      apkUrl: 'https://untrusted.host/app.apk',
      sha256: VALID_SHA,
    }),
    null,
  )
})

test('Native Android updater bridge, manifest permission, and UI wiring are intact', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')

  const manifestXml = fs.readFileSync(
    path.resolve(process.cwd(), 'android/app/src/main/AndroidManifest.xml'),
    'utf8',
  )
  assert.match(manifestXml, /android\.permission\.REQUEST_INSTALL_PACKAGES/)
  assert.match(manifestXml, /FileProvider/)

  const bridgeJava = fs.readFileSync(
    path.resolve(process.cwd(), 'android/app/src/main/java/com/campus/app/CampusUpdateBridge.java'),
    'utf8',
  )
  assert.match(bridgeJava, /MessageDigest\.getInstance\("SHA-256"\)/)
  assert.match(bridgeJava, /constantTimeHexEquals/)
  assert.match(bridgeJava, /setInstanceFollowRedirects\(false\)/)
  assert.match(bridgeJava, /ACTION_MANAGE_UNKNOWN_APP_SOURCES/)

  const mainActivity = fs.readFileSync(
    path.resolve(process.cwd(), 'android/app/src/main/java/com/campus/app/MainActivity.java'),
    'utf8',
  )
  assert.match(mainActivity, /addJavascriptInterface\(updateBridge,\s*"CampusUpdateBridge"\)/)
  assert.match(mainActivity, /updateBridge\.onResume\(\)/)
  assert.match(mainActivity, /updateBridge\.shutdown\(\)/)

  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8')
  assert.match(appSrc, /checkForAndroidUpdate/)
  assert.match(appSrc, /<UpdateModal/)

  const settingsSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/ProfileSettings.tsx'),
    'utf8',
  )
  assert.match(settingsSrc, /App updates/)
  assert.match(settingsSrc, /checkForAndroidUpdate\(\{\s*force:\s*true\s*\}\)/)
})
