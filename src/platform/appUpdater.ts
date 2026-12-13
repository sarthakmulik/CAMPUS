import { Capacitor, registerPlugin } from '@capacitor/core'
import { App as CapApp } from '@capacitor/app'
import { isNativeApp } from './platform'

export type AndroidOtaBundle = {
  bundleCode: number
  bundleVersion: string
  minNativeVersionCode: number
  url: string
  sha256: string
  sizeBytes?: number
}

export type AndroidUpdateManifest = {
  versionCode: number
  versionName: string
  minSupportedVersionCode?: number
  apkUrl: string
  sha256: string
  sizeBytes?: number
  publishedAt?: string
  notes: string[]
  ota?: AndroidOtaBundle
}

export type InstalledAndroidVersion = {
  versionCode: number
  versionName: string
  packageName: string
  canRequestPackageInstalls: boolean
  sdkInt: number
  deviceModel?: string
  androidRelease?: string
  runningOtaBundleCode?: number
  runningOtaBundleVersion?: string
  stagedOtaBundleCode?: number
  stagedOtaBundleVersion?: string
  quarantinedOtaBundleCode?: number
  hasNativeInstaller?: boolean
}

export type UpdateDownloadStatus =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'needs_permission'
  | 'installing'
  | 'cancelled'
  | 'error'

export type UpdateProgressEvent = {
  status: UpdateDownloadStatus
  downloaded: number
  total: number
  error?: string | null
}

export type OtaEvent = {
  status: 'ready' | 'skipped' | 'error'
  bundleCode: number
  bundleVersion?: string
  error?: string | null
}

type CampusUpdateBridgeApi = {
  getAppVersionInfo?: () => string
  canInstallPackages?: () => boolean
  confirmOtaBootHealthy?: () => void
  reloadIntoLatestBundle?: () => void
  checkRemoteManifest?: (urlsJson: string, requestId: string) => void
  downloadAndInstall?: (apkUrl: string, expectedSha256: string, targetVersionCode: number) => void
  downloadAndApplyOta?: (otaUrl: string, expectedSha256: string, targetBundleCode: number, targetBundleVersion: string) => void
  cancelDownload?: () => void
  openInstallPermissionSettings?: () => void
  openAppPermissionSettings?: () => void
  openNotificationSettings?: () => void
}

type CampusUpdaterPluginApi = {
  getAppVersionInfo: () => Promise<Record<string, unknown>>
  checkRemoteManifest: (opts: { urlsJson: string; requestId: string }) => Promise<void>
  downloadAndInstall: (opts: { apkUrl: string; expectedSha256: string; targetVersionCode: number }) => Promise<void>
  downloadAndApplyOta: (opts: { otaUrl: string; expectedSha256: string; targetBundleCode: number; targetBundleVersion: string }) => Promise<void>
  confirmOtaBootHealthy: () => Promise<void>
  reloadIntoLatestBundle: () => Promise<void>
  cancelDownload: () => Promise<void>
  openInstallPermissionSettings: () => Promise<void>
  openAppPermissionSettings: () => Promise<void>
  openNotificationSettings: () => Promise<void>
}

const CampusUpdaterPlugin = registerPlugin<CampusUpdaterPluginApi>('CampusUpdater')

const RELEASE_MANIFEST_URL = 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/android-version.json'
const RAW_MANIFEST_URL = 'https://raw.githubusercontent.com/sarthakmulik/CAMPUS/main/public/android-version.json'
const JSDELIVR_MANIFEST_URL = 'https://cdn.jsdelivr.net/gh/sarthakmulik/CAMPUS@main/public/android-version.json'
const FASTLY_JSDELIVR_MANIFEST_URL = 'https://fastly.jsdelivr.net/gh/sarthakmulik/CAMPUS@main/public/android-version.json'

const CHECK_COOLDOWN_MS = 15 * 60 * 1000
const SNOOZE_COOLDOWN_MS = 24 * 60 * 60 * 1000
const KEY_LAST_CHECK = 'campus-android-update-last-check'
const KEY_BOOT_CHECKED = 'campus-android-boot-checked'
const KEY_SNOOZE = 'campus-android-update-snooze'

function getBridge(): CampusUpdateBridgeApi | null {
  if (typeof window === 'undefined') return null
  const b = (window as unknown as { CampusUpdateBridge?: CampusUpdateBridgeApi }).CampusUpdateBridge
  return b && typeof b.getAppVersionInfo === 'function' ? b : null
}

function hasCapacitorUpdaterPlugin(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('CampusUpdater')
  } catch {
    return false
  }
}

export function isAndroidUpdaterSupported(): boolean {
  return Boolean(isNativeApp && (getBridge() || hasCapacitorUpdaterPlugin() || Capacitor.getPlatform() === 'android'))
}

export function confirmAndroidOtaBootHealthy(): void {
  try {
    const bridge = getBridge()
    if (bridge?.confirmOtaBootHealthy) {
      bridge.confirmOtaBootHealthy()
    } else if (hasCapacitorUpdaterPlugin()) {
      void CampusUpdaterPlugin.confirmOtaBootHealthy()
    }
  } catch {
    /* ignore */
  }
}

export function reloadAndroidIntoLatestBundle(): boolean {
  const bridge = getBridge()
  if (bridge?.reloadIntoLatestBundle) {
    bridge.reloadIntoLatestBundle()
    return true
  }
  if (hasCapacitorUpdaterPlugin()) {
    void CampusUpdaterPlugin.reloadIntoLatestBundle()
    return true
  }
  return false
}

function normalizeVersionPayload(parsed: Partial<Record<string, unknown>>, hasNativeInstaller: boolean): InstalledAndroidVersion | null {
  const versionCode = Number(parsed.versionCode ?? 0)
  if (!Number.isFinite(versionCode) || versionCode <= 0) return null
  return {
    versionCode,
    versionName: typeof parsed.versionName === 'string' ? parsed.versionName : '',
    packageName: typeof parsed.packageName === 'string' ? parsed.packageName : 'com.campus.app',
    canRequestPackageInstalls: Boolean(parsed.canRequestPackageInstalls),
    sdkInt: typeof parsed.sdkInt === 'number' ? parsed.sdkInt : 0,
    deviceModel: typeof parsed.deviceModel === 'string' && parsed.deviceModel.trim() ? parsed.deviceModel.trim() : undefined,
    androidRelease: typeof parsed.androidRelease === 'string' && parsed.androidRelease.trim() ? parsed.androidRelease.trim() : undefined,
    runningOtaBundleCode: Number(parsed.runningOtaBundleCode ?? 0) || 0,
    runningOtaBundleVersion: typeof parsed.runningOtaBundleVersion === 'string' ? parsed.runningOtaBundleVersion : '',
    stagedOtaBundleCode: Number(parsed.stagedOtaBundleCode ?? 0) || 0,
    stagedOtaBundleVersion: typeof parsed.stagedOtaBundleVersion === 'string' ? parsed.stagedOtaBundleVersion : '',
    quarantinedOtaBundleCode: Number(parsed.quarantinedOtaBundleCode ?? 0) || 0,
    hasNativeInstaller,
  }
}

export function getInstalledAndroidVersion(): InstalledAndroidVersion | null {
  const bridge = getBridge()
  if (!bridge?.getAppVersionInfo) return null
  try {
    const parsed = JSON.parse(bridge.getAppVersionInfo()) as Partial<Record<string, unknown>>
    return normalizeVersionPayload(parsed, true)
  } catch {
    return null
  }
}

/**
 * Resolves installed version across 3 tiers so race conditions never hide updates:
 * 1) Synchronous window.CampusUpdateBridge
 * 2) Capacitor @CapacitorPlugin CampusUpdater (injected pre-loadUrl)
 * 3) @capacitor/app App.getInfo() fallback (versionCode + versionName)
 */
export async function resolveInstalledAndroidVersion(): Promise<InstalledAndroidVersion | null> {
  const sync = getInstalledAndroidVersion()
  if (sync) return sync
  if (!isNativeApp) return null

  if (hasCapacitorUpdaterPlugin()) {
    try {
      const data = await CampusUpdaterPlugin.getAppVersionInfo()
      const normalized = normalizeVersionPayload(data, true)
      if (normalized) return normalized
    } catch {
      /* fall through to App.getInfo */
    }
  }

  try {
    const info = await CapApp.getInfo()
    const buildNum = Number(info.build)
    if (Number.isFinite(buildNum) && buildNum > 0) {
      return {
        versionCode: buildNum,
        versionName: info.version || '',
        packageName: info.id || 'com.campus.app',
        canRequestPackageInstalls: false,
        sdkInt: 0,
        hasNativeInstaller: false,
      }
    }
  } catch {
    /* ignore */
  }
  return null
}

export function isTrustedApkDownloadUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl)
    if (u.protocol !== 'https:') return false
    const host = u.hostname.toLowerCase()
    if (host === 'github.com' && u.pathname.startsWith('/sarthakmulik/CAMPUS/releases/')) return true
    if (host === 'objects.githubusercontent.com' || host === 'release-assets.githubusercontent.com') return true
    return false
  } catch {
    return false
  }
}

function parseOtaBlock(raw: unknown): AndroidOtaBundle | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const bundleCode = Number(o.bundleCode)
  const bundleVersion = typeof o.bundleVersion === 'string' ? o.bundleVersion.trim() : ''
  const minNativeVersionCode = Number(o.minNativeVersionCode ?? 1)
  const url = typeof o.url === 'string' ? o.url.trim() : ''
  const sha256 = typeof o.sha256 === 'string' ? o.sha256.trim().toLowerCase() : ''
  const sizeRaw = o.sizeBytes !== undefined ? Number(o.sizeBytes) : undefined

  if (!Number.isInteger(bundleCode) || bundleCode <= 0) return undefined
  if (!bundleVersion || bundleVersion.length > 48) return undefined
  if (!Number.isInteger(minNativeVersionCode) || minNativeVersionCode <= 0) return undefined
  if (!isTrustedApkDownloadUrl(url)) return undefined
  if (!/^[0-9a-f]{64}$/.test(sha256)) return undefined

  return {
    bundleCode,
    bundleVersion,
    minNativeVersionCode,
    url,
    sha256,
    sizeBytes: sizeRaw !== undefined && Number.isFinite(sizeRaw) && sizeRaw > 0 ? sizeRaw : undefined,
  }
}

export function parseAndroidUpdateManifest(raw: unknown): AndroidUpdateManifest | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const versionCode = Number(r.versionCode)
  const versionName = typeof r.versionName === 'string' ? r.versionName.trim() : ''
  const apkUrl = typeof r.apkUrl === 'string' ? r.apkUrl.trim() : ''
  const sha256 = typeof r.sha256 === 'string' ? r.sha256.trim().toLowerCase() : ''

  if (!Number.isInteger(versionCode) || versionCode <= 0) return null
  if (!versionName || versionName.length > 32) return null
  if (!isTrustedApkDownloadUrl(apkUrl)) return null
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null

  const minRaw = r.minSupportedVersionCode !== undefined ? Number(r.minSupportedVersionCode) : undefined
  const minSupportedVersionCode = minRaw !== undefined && Number.isInteger(minRaw) && minRaw > 0
    ? minRaw
    : undefined

  const sizeRaw = r.sizeBytes !== undefined ? Number(r.sizeBytes) : undefined
  const sizeBytes = sizeRaw !== undefined && Number.isFinite(sizeRaw) && sizeRaw > 0
    ? sizeRaw
    : undefined

  const notes = Array.isArray(r.notes)
    ? r.notes
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .map(x => x.trim().slice(0, 140))
        .slice(0, 6)
    : []

  return {
    versionCode,
    versionName,
    minSupportedVersionCode,
    apkUrl,
    sha256,
    sizeBytes,
    publishedAt: typeof r.publishedAt === 'string' ? r.publishedAt : undefined,
    notes,
    ota: parseOtaBlock(r.ota),
  }
}

export type UpdateActionDecision =
  | { kind: 'none' }
  | { kind: 'ota'; ota: AndroidOtaBundle }
  | { kind: 'ota_ready'; bundleCode: number; bundleVersion: string }
  | { kind: 'apk'; mandatory: boolean }

/**
 * Pure update router deciding between:
 * 1) Layer B silent OTA bundle download (when native APK compatibility satisfies minNativeVersionCode),
 * 2) Already-staged OTA bundle waiting for restart/next open,
 * 3) Layer A full APK installer modal (for native Java / Manifest / plugin changes),
 * 4) No update needed.
 */
export function decideAndroidUpdateAction(
  installed: InstalledAndroidVersion,
  manifest: AndroidUpdateManifest,
): UpdateActionDecision {
  const runningCode = Math.max(installed.versionCode, installed.runningOtaBundleCode ?? 0)
  const stagedCode = installed.stagedOtaBundleCode ?? 0
  const effectiveCode = Math.max(runningCode, stagedCode)
  const ota = manifest.ota

  const otaCompatibleWithNative = Boolean(
    ota
    && installed.versionCode >= ota.minNativeVersionCode
    && ota.bundleCode >= manifest.versionCode,
  )

  if (ota && otaCompatibleWithNative) {
    if (stagedCode >= ota.bundleCode && stagedCode > runningCode) {
      return {
        kind: 'ota_ready',
        bundleCode: stagedCode,
        bundleVersion: installed.stagedOtaBundleVersion || ota.bundleVersion,
      }
    }
    if (ota.bundleCode > effectiveCode && ota.bundleCode !== (installed.quarantinedOtaBundleCode ?? 0)) {
      return { kind: 'ota', ota }
    }
    if (stagedCode > runningCode) {
      return {
        kind: 'ota_ready',
        bundleCode: stagedCode,
        bundleVersion: installed.stagedOtaBundleVersion || ota.bundleVersion,
      }
    }
    return { kind: 'none' }
  }

  if (manifest.versionCode > installed.versionCode) {
    const mandatory = Boolean(
      manifest.minSupportedVersionCode && installed.versionCode < manifest.minSupportedVersionCode,
    )
    return { kind: 'apk', mandatory }
  }

  if (stagedCode > runningCode) {
    return {
      kind: 'ota_ready',
      bundleCode: stagedCode,
      bundleVersion: installed.stagedOtaBundleVersion || '',
    }
  }

  return { kind: 'none' }
}

function readSnoozedVersion(): { versionCode: number; at: number } | null {
  try {
    const raw = window.localStorage.getItem(KEY_SNOOZE)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { versionCode?: unknown; at?: unknown }
    const versionCode = Number(parsed.versionCode)
    const at = Number(parsed.at)
    if (!Number.isFinite(versionCode) || !Number.isFinite(at)) return null
    return { versionCode, at }
  } catch {
    return null
  }
}

export function snoozeAndroidUpdate(versionCode: number): void {
  try {
    window.localStorage.setItem(KEY_SNOOZE, JSON.stringify({ versionCode, at: Date.now() }))
  } catch {
    /* ignore storage limits */
  }
}

function shouldSkipAutomaticCheck(force: boolean): boolean {
  if (force) return false
  try {
    if (typeof window.sessionStorage !== 'undefined' && !window.sessionStorage.getItem(KEY_BOOT_CHECKED)) {
      window.sessionStorage.setItem(KEY_BOOT_CHECKED, '1')
      return false
    }
    const last = Number(window.localStorage.getItem(KEY_LAST_CHECK))
    return Number.isFinite(last) && last > 0 && Date.now() - last < CHECK_COOLDOWN_MS
  } catch {
    return false
  }
}

function markCheckedNow(): void {
  try {
    window.localStorage.setItem(KEY_LAST_CHECK, String(Date.now()))
  } catch {
    /* ignore storage limits */
  }
}

async function fetchManifestViaNative(urls: string[]): Promise<AndroidUpdateManifest | null> {
  const bridge = getBridge()
  const usePlugin = !bridge?.checkRemoteManifest && hasCapacitorUpdaterPlugin()
  if (!bridge?.checkRemoteManifest && !usePlugin) return null

  const requestId = `upd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  return await new Promise<AndroidUpdateManifest | null>(resolve => {
    let settled = false
    const done = (res: AndroidUpdateManifest | null) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      window.removeEventListener('campus:app-update', onEvent)
      resolve(res)
    }
    const onEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<Record<string, unknown>>).detail
      if (!detail || detail.type !== 'manifest' || detail.requestId !== requestId) return
      if (detail.ok && detail.manifest) {
        done(parseAndroidUpdateManifest(detail.manifest))
      } else {
        done(null)
      }
    }
    const timer = window.setTimeout(() => done(null), 15000)
    window.addEventListener('campus:app-update', onEvent)
    try {
      const urlsJson = JSON.stringify(urls)
      if (bridge?.checkRemoteManifest) {
        bridge.checkRemoteManifest(urlsJson, requestId)
      } else {
        void CampusUpdaterPlugin.checkRemoteManifest({ urlsJson, requestId }).catch(() => done(null))
      }
    } catch {
      done(null)
    }
  })
}

export function selectFreshestManifest(
  manifests: Array<AndroidUpdateManifest | null | undefined>,
): AndroidUpdateManifest | null {
  let best: AndroidUpdateManifest | null = null
  for (const item of manifests) {
    if (!item) continue
    if (!best) {
      best = item
      continue
    }
    const itemOta = item.ota?.bundleCode ?? 0
    const bestOta = best.ota?.bundleCode ?? 0
    if (item.versionCode > best.versionCode || (item.versionCode === best.versionCode && itemOta > bestOta)) {
      best = item
    }
  }
  return best
}

async function fetchWebJson(url: string): Promise<AndroidUpdateManifest | null> {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer = window.setTimeout(() => ctrl?.abort(), 8000)
  try {
    const res = await fetch(url, {
      cache: 'no-store',
      signal: ctrl?.signal,
    })
    if (!res.ok) return null
    const json: unknown = await res.json()
    return parseAndroidUpdateManifest(json)
  } catch {
    return null
  } finally {
    window.clearTimeout(timer)
  }
}

async function fetchManifestViaWeb(): Promise<AndroidUpdateManifest | null> {
  const cacheBust = Math.floor(Date.now() / 60000)
  const results = await Promise.all([
    fetchWebJson(`${RAW_MANIFEST_URL}?t=${cacheBust}`),
    fetchWebJson(`${JSDELIVR_MANIFEST_URL}?t=${cacheBust}`),
    fetchWebJson(`${FASTLY_JSDELIVR_MANIFEST_URL}?t=${cacheBust}`),
  ])
  return selectFreshestManifest(results)
}

/** Fetches the latest manifest directly across GitHub Releases, GitHub Raw, and jsDelivr mirrors. */
export async function fetchLatestReleaseManifest(): Promise<AndroidUpdateManifest | null> {
  const native = await fetchManifestViaNative([
    RELEASE_MANIFEST_URL,
    RAW_MANIFEST_URL,
    JSDELIVR_MANIFEST_URL,
    FASTLY_JSDELIVR_MANIFEST_URL,
  ])
  if (native) return native
  return await fetchManifestViaWeb()
}

async function triggerSilentOta(ota: AndroidOtaBundle, awaitCompletion: boolean): Promise<'ready' | 'updating' | 'error'> {
  const bridge = getBridge()
  const usePlugin = !bridge?.downloadAndApplyOta && hasCapacitorUpdaterPlugin()
  if (!bridge?.downloadAndApplyOta && !usePlugin) return 'error'

  if (!awaitCompletion) {
    if (bridge?.downloadAndApplyOta) {
      bridge.downloadAndApplyOta(ota.url, ota.sha256, ota.bundleCode, ota.bundleVersion)
    } else {
      void CampusUpdaterPlugin.downloadAndApplyOta({
        otaUrl: ota.url,
        expectedSha256: ota.sha256,
        targetBundleCode: ota.bundleCode,
        targetBundleVersion: ota.bundleVersion,
      })
    }
    return 'updating'
  }

  return await new Promise<'ready' | 'updating' | 'error'>(resolve => {
    let settled = false
    const done = (res: 'ready' | 'updating' | 'error') => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      window.removeEventListener('campus:app-update', onEvent)
      resolve(res)
    }
    const onEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<Record<string, unknown>>).detail
      if (!detail || detail.type !== 'ota') return
      if (Number(detail.bundleCode ?? 0) !== ota.bundleCode) return
      if (detail.status === 'ready') done('ready')
      else if (detail.status === 'error') done('error')
      else done('updating')
    }
    const timer = window.setTimeout(() => done('updating'), 25000)
    window.addEventListener('campus:app-update', onEvent)
    try {
      if (bridge?.downloadAndApplyOta) {
        bridge.downloadAndApplyOta(ota.url, ota.sha256, ota.bundleCode, ota.bundleVersion)
      } else {
        void CampusUpdaterPlugin.downloadAndApplyOta({
          otaUrl: ota.url,
          expectedSha256: ota.sha256,
          targetBundleCode: ota.bundleCode,
          targetBundleVersion: ota.bundleVersion,
        }).catch(() => done('error'))
      }
    } catch {
      done('error')
    }
  })
}

export type UpdateCheckOutcome =
  | {
      available: false
      reason: 'unsupported' | 'throttled' | 'up_to_date' | 'snoozed' | 'unavailable' | 'ota_updating' | 'ota_ready' | 'ota_failed'
      installed?: InstalledAndroidVersion
      otaVersion?: string
    }
  | { available: true; mandatory: boolean; installed: InstalledAndroidVersion; manifest: AndroidUpdateManifest }

export async function checkForAndroidUpdate(options?: { force?: boolean }): Promise<UpdateCheckOutcome> {
  const force = Boolean(options?.force)
  const installed = await resolveInstalledAndroidVersion()
  if (!isNativeApp || !installed) {
    return { available: false, reason: 'unsupported' }
  }
  if (shouldSkipAutomaticCheck(force)) {
    return { available: false, reason: 'throttled', installed }
  }

  const manifest = await fetchLatestReleaseManifest()
  if (!manifest) {
    return { available: false, reason: 'unavailable', installed }
  }

  markCheckedNow()

  const decision = decideAndroidUpdateAction(installed, manifest)

  if (decision.kind === 'ota') {
    const otaOutcome = await triggerSilentOta(decision.ota, force)
    if (otaOutcome === 'ready') {
      return {
        available: false,
        reason: 'ota_ready',
        installed,
        otaVersion: decision.ota.bundleVersion,
      }
    }
    if (otaOutcome === 'updating') {
      return {
        available: false,
        reason: 'ota_updating',
        installed,
        otaVersion: decision.ota.bundleVersion,
      }
    }
    if (manifest.versionCode <= installed.versionCode) {
      return { available: false, reason: 'ota_failed', installed }
    }
  }

  if (decision.kind === 'ota_ready') {
    return {
      available: false,
      reason: 'ota_ready',
      installed,
      otaVersion: decision.bundleVersion,
    }
  }

  if (decision.kind === 'none') {
    return { available: false, reason: 'up_to_date', installed }
  }

  const mandatory = decision.kind === 'apk'
    ? decision.mandatory
    : Boolean(manifest.minSupportedVersionCode && installed.versionCode < manifest.minSupportedVersionCode)

  if (!force && !mandatory) {
    const snooze = readSnoozedVersion()
    if (snooze && snooze.versionCode >= manifest.versionCode && Date.now() - snooze.at < SNOOZE_COOLDOWN_MS) {
      return { available: false, reason: 'snoozed', installed }
    }
  }

  return { available: true, mandatory, installed, manifest }
}

export function startAndroidUpdate(manifest: AndroidUpdateManifest): boolean {
  const bridge = getBridge()
  if (bridge?.downloadAndInstall) {
    bridge.downloadAndInstall(manifest.apkUrl, manifest.sha256, manifest.versionCode)
    return true
  }
  if (hasCapacitorUpdaterPlugin()) {
    void CampusUpdaterPlugin.downloadAndInstall({
      apkUrl: manifest.apkUrl,
      expectedSha256: manifest.sha256,
      targetVersionCode: manifest.versionCode,
    })
    return true
  }
  return false
}

export function cancelAndroidUpdate(): void {
  const bridge = getBridge()
  if (bridge?.cancelDownload) {
    bridge.cancelDownload()
  } else if (hasCapacitorUpdaterPlugin()) {
    void CampusUpdaterPlugin.cancelDownload()
  }
}

export function openInstallPermissionSettings(): void {
  const bridge = getBridge()
  if (bridge?.openInstallPermissionSettings) {
    bridge.openInstallPermissionSettings()
  } else if (hasCapacitorUpdaterPlugin()) {
    void CampusUpdaterPlugin.openInstallPermissionSettings()
  }
}

export function openAppPermissionSettings(): void {
  const bridge = getBridge()
  if (bridge?.openAppPermissionSettings) {
    bridge.openAppPermissionSettings()
  } else if (hasCapacitorUpdaterPlugin()) {
    void CampusUpdaterPlugin.openAppPermissionSettings()
  }
}

export function openNotificationSettings(): void {
  const bridge = getBridge()
  if (bridge?.openNotificationSettings) {
    bridge.openNotificationSettings()
  } else if (hasCapacitorUpdaterPlugin()) {
    void CampusUpdaterPlugin.openNotificationSettings()
  } else {
    openAppPermissionSettings()
  }
}

export function getNativeDeviceSummary(): string | null {
  const info = getInstalledAndroidVersion()
  if (!info) return null
  const model = info.deviceModel?.trim()
  const os = info.androidRelease?.trim()
  const appVer = info.versionName?.trim()
  const parts: string[] = []
  if (model) parts.push(model)
  if (os) parts.push(`Android ${os}`)
  if (appVer) parts.push(`v${appVer}`)
  return parts.length > 0 ? parts.join(' · ') : null
}

export function subscribeAndroidUpdateProgress(cb: (ev: UpdateProgressEvent) => void): () => void {
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<Record<string, unknown>>).detail
    if (!detail || detail.type !== 'state') return
    const status = typeof detail.status === 'string' ? (detail.status as UpdateDownloadStatus) : 'idle'
    cb({
      status,
      downloaded: Number(detail.downloaded ?? 0),
      total: Number(detail.total ?? 0),
      error: typeof detail.error === 'string' ? detail.error : null,
    })
  }
  window.addEventListener('campus:app-update', handler)
  return () => window.removeEventListener('campus:app-update', handler)
}

export function subscribeAndroidOtaEvents(cb: (ev: OtaEvent) => void): () => void {
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<Record<string, unknown>>).detail
    if (!detail || detail.type !== 'ota') return
    const status = detail.status === 'ready' || detail.status === 'skipped' ? detail.status : 'error'
    cb({
      status,
      bundleCode: Number(detail.bundleCode ?? 0),
      bundleVersion: typeof detail.bundleVersion === 'string' ? detail.bundleVersion : undefined,
      error: typeof detail.error === 'string' ? detail.error : null,
    })
  }
  window.addEventListener('campus:app-update', handler)
  return () => window.removeEventListener('campus:app-update', handler)
}
