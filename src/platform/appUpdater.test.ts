import test from 'node:test'
import assert from 'node:assert/strict'
import {
  decideAndroidUpdateAction,
  isTrustedApkDownloadUrl,
  parseAndroidUpdateManifest,
  selectFreshestManifest,
  type InstalledAndroidVersion,
} from './appUpdater'

const VALID_SHA = 'faba6031e53b057351846f676001b78edf180b8bb2529895a350da03b87885c2'
const OTA_SHA = '1111111111111111111111111111111111111111111111111111111111111111'
const BASE_INSTALLED: InstalledAndroidVersion = {
  versionCode: 37,
  versionName: '1.0.36',
  packageName: 'com.campus.app',
  canRequestPackageInstalls: true,
  sdkInt: 34,
  runningOtaBundleCode: 0,
  stagedOtaBundleCode: 0,
  quarantinedOtaBundleCode: 0,
}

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
    isTrustedApkDownloadUrl('https://release-assets.githubusercontent.com/some-asset/campus-web-bundle.zip'),
    true,
  )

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

test('parseAndroidUpdateManifest validates APK + optional OTA bundle metadata safely', () => {
  const valid = parseAndroidUpdateManifest({
    versionCode: 37,
    versionName: '1.0.36',
    minSupportedVersionCode: 33,
    apkUrl: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/CAMPUS.apk',
    sha256: VALID_SHA.toUpperCase(),
    sizeBytes: 10283022,
    ota: {
      bundleCode: 38,
      bundleVersion: '1.0.36-ota.1',
      minNativeVersionCode: 37,
      url: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/campus-web-bundle.zip',
      sha256: OTA_SHA,
      sizeBytes: 1840000,
    },
    notes: ['1', '2', '3', '4', '5', '6', '7'],
  })
  assert.ok(valid)
  assert.equal(valid.versionCode, 37)
  assert.equal(valid.sha256, VALID_SHA)
  assert.equal(valid.notes.length, 6)
  assert.ok(valid.ota)
  assert.equal(valid.ota.bundleCode, 38)
  assert.equal(valid.ota.bundleVersion, '1.0.36-ota.1')
  assert.equal(valid.ota.minNativeVersionCode, 37)

  // Invalid OTA URL is stripped without breaking APK validation
  const badOta = parseAndroidUpdateManifest({
    versionCode: 37,
    versionName: '1.0.36',
    apkUrl: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/CAMPUS.apk',
    sha256: VALID_SHA,
    ota: {
      bundleCode: 38,
      bundleVersion: '1.0.36-ota.1',
      minNativeVersionCode: 37,
      url: 'https://evil.host/bundle.zip',
      sha256: OTA_SHA,
    },
  })
  assert.ok(badOta)
  assert.equal(badOta.ota, undefined)
})

test('decideAndroidUpdateAction routes silent OTA, staged OTA, quarantined rollback, and native APK cleanly', () => {
  const otaManifest = parseAndroidUpdateManifest({
    versionCode: 37,
    versionName: '1.0.36',
    apkUrl: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/CAMPUS.apk',
    sha256: VALID_SHA,
    ota: {
      bundleCode: 38,
      bundleVersion: '1.0.36-ota.1',
      minNativeVersionCode: 37,
      url: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/campus-web-bundle.zip',
      sha256: OTA_SHA,
    },
  })!

  // 1. Compatible silent OTA triggers background update without APK modal
  const d1 = decideAndroidUpdateAction(BASE_INSTALLED, otaManifest)
  assert.equal(d1.kind, 'ota')

  // 2. Once staged, waits cleanly as ota_ready instead of re-downloading
  const d2 = decideAndroidUpdateAction({ ...BASE_INSTALLED, stagedOtaBundleCode: 38, stagedOtaBundleVersion: '1.0.36-ota.1' }, otaManifest)
  assert.equal(d2.kind, 'ota_ready')

  // 3. Running that OTA bundle puts device up to date
  const d3 = decideAndroidUpdateAction({ ...BASE_INSTALLED, runningOtaBundleCode: 38, stagedOtaBundleCode: 38 }, otaManifest)
  assert.equal(d3.kind, 'none')

  // 4. Quarantined bundle is skipped safely
  const d4 = decideAndroidUpdateAction({ ...BASE_INSTALLED, quarantinedOtaBundleCode: 38 }, otaManifest)
  assert.equal(d4.kind, 'none')

  // 5. Future release raising minNativeVersionCode above installed native APK routes to Layer A APK installer
  const nativeUpgradeManifest = parseAndroidUpdateManifest({
    versionCode: 40,
    versionName: '1.1.0',
    minSupportedVersionCode: 39,
    apkUrl: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/CAMPUS.apk',
    sha256: VALID_SHA,
    ota: {
      bundleCode: 40,
      bundleVersion: '1.1.0',
      minNativeVersionCode: 40,
      url: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/campus-web-bundle.zip',
      sha256: OTA_SHA,
    },
  })!
  const d5 = decideAndroidUpdateAction(BASE_INSTALLED, nativeUpgradeManifest)
  assert.deepEqual(d5, { kind: 'apk', mandatory: true })
})

test('Native Android updater bridge (Layer A + Layer B OTA rollback) and UI wiring are intact', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')

  const manifestXml = fs.readFileSync(
    path.resolve(process.cwd(), 'android/app/src/main/AndroidManifest.xml'),
    'utf8',
  )
  assert.match(manifestXml, /android\.permission\.RECORD_AUDIO/)
  assert.match(manifestXml, /android\.permission\.MODIFY_AUDIO_SETTINGS/)
  assert.match(manifestXml, /android\.permission\.REQUEST_INSTALL_PACKAGES/)

  const bridgeJava = fs.readFileSync(
    path.resolve(process.cwd(), 'android/app/src/main/java/com/campus/app/CampusUpdateBridge.java'),
    'utf8',
  )
  assert.match(bridgeJava, /prepareOtaBeforeBoot/)
  assert.match(bridgeJava, /downloadAndApplyOta/)
  assert.match(bridgeJava, /confirmOtaBootHealthy/)
  assert.match(bridgeJava, /openAppPermissionSettings/)
  assert.match(bridgeJava, /openNotificationSettings/)
  assert.match(bridgeJava, /manifestExecutor/)
  assert.match(bridgeJava, /cdn\.jsdelivr\.net/)
  assert.match(bridgeJava, /CAP_SERVER_PATH/)
  assert.match(bridgeJava, /MessageDigest\.getInstance\("SHA-256"\)/)
  assert.match(bridgeJava, /constantTimeHexEquals/)
  assert.match(bridgeJava, /getCanonicalPath\(\)/)

  const mainActivity = fs.readFileSync(
    path.resolve(process.cwd(), 'android/app/src/main/java/com/campus/app/MainActivity.java'),
    'utf8',
  )
  assert.match(mainActivity, /CampusUpdateBridge\.prepareOtaBeforeBoot\(this\)/)
  assert.match(mainActivity, /registerPlugin\(CampusUpdaterPlugin\.class\)/)
  assert.match(mainActivity, /ensureNativeBridgesAttached/)
  assert.match(mainActivity, /CampusUpdateBridge\.attach\(this,\s*web\)/)

  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8')
  assert.match(appSrc, /confirmAndroidOtaBootHealthy/)
  assert.match(appSrc, /checkForAndroidUpdate/)
  assert.match(appSrc, /<UpdateModal/)

  const settingsSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/ProfileSettings.tsx'),
    'utf8',
  )
  assert.match(settingsSrc, /Check for updates/)
  assert.match(settingsSrc, /resolveInstalledAndroidVersion/)
  assert.match(settingsSrc, /reloadAndroidIntoLatestBundle/)
})

test('selectFreshestManifest picks highest versionCode and freshest ota bundleCode on ties', () => {
  const older = parseAndroidUpdateManifest({
    versionCode: 39,
    versionName: '1.0.38',
    apkUrl: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/CAMPUS.apk',
    sha256: VALID_SHA,
    ota: {
      bundleCode: 39,
      bundleVersion: '1.0.38',
      minNativeVersionCode: 39,
      url: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/campus-web-bundle.zip',
      sha256: OTA_SHA,
    },
  })
  const newerBase = parseAndroidUpdateManifest({
    versionCode: 41,
    versionName: '1.0.40',
    apkUrl: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/CAMPUS.apk',
    sha256: VALID_SHA,
    ota: {
      bundleCode: 41,
      bundleVersion: '1.0.40',
      minNativeVersionCode: 41,
      url: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/campus-web-bundle.zip',
      sha256: OTA_SHA,
    },
  })
  const newerOta = parseAndroidUpdateManifest({
    versionCode: 41,
    versionName: '1.0.40',
    apkUrl: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/CAMPUS.apk',
    sha256: VALID_SHA,
    ota: {
      bundleCode: 42,
      bundleVersion: '1.0.40-ota.1',
      minNativeVersionCode: 41,
      url: 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/campus-web-bundle.zip',
      sha256: OTA_SHA,
    },
  })

  assert.equal(selectFreshestManifest([null, undefined]), null)
  assert.equal(selectFreshestManifest([older, null, newerBase])?.versionCode, 41)
  assert.equal(selectFreshestManifest([older, newerBase, newerOta])?.ota?.bundleCode, 42)
})
