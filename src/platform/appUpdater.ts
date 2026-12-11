import { isNativeApp } from './platform'

export type AndroidUpdateManifest = {
  versionCode: number
  versionName: string
  minSupportedVersionCode?: number
  apkUrl: string
  sha256: string
  sizeBytes?: number
  publishedAt?: string
  notes: string[]
}

export type InstalledAndroidVersion = {
  versionCode: number
  versionName: string
  packageName: string
  canRequestPackageInstalls: boolean
  sdkInt: number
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

type CampusUpdateBridgeApi = {
  getAppVersionInfo?: () => string
  canInstallPackages?: () => boolean
  checkRemoteManifest?: (urlsJson: string, requestId: string) => void
  downloadAndInstall?: (apkUrl: string, expectedSha256: string, targetVersionCode: number) => void
  cancelDownload?: () => void
  openInstallPermissionSettings?: () => void
}

const RELEASE_MANIFEST_URL = 'https://github.com/sarthakmulik/CAMPUS/releases/latest/download/android-version.json'
const RAW_MANIFEST_URL = 'https://raw.githubusercontent.com/sarthakmulik/CAMPUS/main/public/android-version.json'

const CHECK_COOLDOWN_MS = 4 * 60 * 60 * 1000
const SNOOZE_COOLDOWN_MS = 24 * 60 * 60 * 1000
const KEY_LAST_CHECK = 'campus-android-update-last-check'
const KEY_SNOOZE = 'campus-android-update-snooze'

function getBridge(): CampusUpdateBridgeApi | null {
  if (typeof window === 'undefined') return null
  const b = (window as unknown as { CampusUpdateBridge?: CampusUpdateBridgeApi }).CampusUpdateBridge
  return b && typeof b.getAppVersionInfo === 'function' ? b : null
}

export function isAndroidUpdaterSupported(): boolean {
  return Boolean(isNativeApp && getBridge())
}

export function getInstalledAndroidVersion(): InstalledAndroidVersion | null {
  const bridge = getBridge()
  if (!bridge?.getAppVersionInfo) return null
  try {
    const parsed = JSON.parse(bridge.getAppVersionInfo()) as Partial<InstalledAndroidVersion>
    if (typeof parsed.versionCode !== 'number' || parsed.versionCode <= 0) return null
    return {
      versionCode: parsed.versionCode,
      versionName: typeof parsed.versionName === 'string' ? parsed.versionName : '',
      packageName: typeof parsed.packageName === 'string' ? parsed.packageName : 'com.campus.app',
      canRequestPackageInstalls: Boolean(parsed.canRequestPackageInstalls),
      sdkInt: typeof parsed.sdkInt === 'number' ? parsed.sdkInt : 0,
    }
  } catch {
    return null
  }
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
  }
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
  if (!bridge?.checkRemoteManifest) return null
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
    const timer = window.setTimeout(() => done(null), 12000)
    window.addEventListener('campus:app-update', onEvent)
    try {
      bridge.checkRemoteManifest!(JSON.stringify(urls), requestId)
    } catch {
      done(null)
    }
  })
}

async function fetchManifestViaWeb(): Promise<AndroidUpdateManifest | null> {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer = window.setTimeout(() => ctrl?.abort(), 6000)
  try {
    const res = await fetch(`${RAW_MANIFEST_URL}?t=${Math.floor(Date.now() / 60000)}`, {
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

export type UpdateCheckOutcome =
  | { available: false; reason: 'unsupported' | 'throttled' | 'up_to_date' | 'snoozed' | 'unavailable'; installed?: InstalledAndroidVersion }
  | { available: true; mandatory: boolean; installed: InstalledAndroidVersion; manifest: AndroidUpdateManifest }

export async function checkForAndroidUpdate(options?: { force?: boolean }): Promise<UpdateCheckOutcome> {
  const force = Boolean(options?.force)
  const installed = getInstalledAndroidVersion()
  if (!isNativeApp || !installed) {
    return { available: false, reason: 'unsupported' }
  }
  if (shouldSkipAutomaticCheck(force)) {
    return { available: false, reason: 'throttled', installed }
  }

  const urls = [RELEASE_MANIFEST_URL, RAW_MANIFEST_URL]
  let manifest = await fetchManifestViaNative(urls)
  if (!manifest) {
    manifest = await fetchManifestViaWeb()
  }
  if (!manifest) {
    return { available: false, reason: 'unavailable', installed }
  }

  markCheckedNow()

  if (manifest.versionCode <= installed.versionCode) {
    return { available: false, reason: 'up_to_date', installed }
  }

  const mandatory = Boolean(
    manifest.minSupportedVersionCode && installed.versionCode < manifest.minSupportedVersionCode,
  )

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
  if (!bridge?.downloadAndInstall) return false
  bridge.downloadAndInstall(manifest.apkUrl, manifest.sha256, manifest.versionCode)
  return true
}

export function cancelAndroidUpdate(): void {
  getBridge()?.cancelDownload?.()
}

export function openInstallPermissionSettings(): void {
  getBridge()?.openInstallPermissionSettings?.()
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
