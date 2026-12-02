/**
 * Cross-platform Compulsory GPS, Website Geolocation & Native Sensor Bridge for CAMPUS.
 *
 * Key invariants:
 * - On native Android, `CampusGpsBridge` (Play Services FusedLocationProviderClient + direct
 *   `LocationManager.GPS_PROVIDER` + `GnssStatus.Callback`) is the single coordinated acquisition
 *   engine — we never run Capacitor `Geolocation.watchPosition` in parallel with it.
 * - Android 12+ Precise vs Approximate permission is inspected directly from the OS bridge so
 *   choosing "Approximate" is caught explicitly as `coarse_only` rather than treated as GPS.
 * - On Web browsers (`navigator.geolocation`), secure context (HTTPS), permission state, explicit
 *   error codes, and fix staleness (`ageMs`) are tracked honestly without masking coarse Wi-Fi/IP
 *   estimates as hardware satellite locks.
 */
import { Capacitor } from '@capacitor/core'
import { Geolocation } from '@capacitor/geolocation'
import type { LocationQuality } from './locationContract'
import { createGpsKalmanFilter, stepGpsKalmanFilter } from './telemetryEngine'

export type GpsProviderTag = 'gps' | 'fused' | 'network' | 'web'

export type GpsSourceKind = 'GNSS_GPS' | 'FUSED' | 'NETWORK' | 'BROWSER' | 'PDR_ESTIMATED'

export type GpsFix = {
  lat: number
  lng: number
  accuracyM: number
  headingDeg: number | null
  speedMps: number | null
  timestamp: number
  provider?: GpsProviderTag
  source?: GpsSourceKind
  quality?: LocationQuality
  altitudeM?: number | null
  verticalAccuracyM?: number | null
  speedAccuracyMps?: number | null
  bearingAccuracyDeg?: number | null
  usedSatellites?: number | null
  totalSatellites?: number | null
  avgCn0DbHz?: number | null
  hasL5?: boolean | null
  isMock?: boolean
  isEstimated?: boolean
  coarseOnly?: boolean
  elapsedRealtimeMs?: number | null
  ageMs?: number | null
  receivedAt?: number
}

export type GpsPermissionState = 'granted' | 'prompt' | 'denied' | 'coarse_only'

export type NativeLocationEnvironment = {
  supported: boolean
  fineGranted: boolean
  coarseGranted: boolean
  precisionLevel: 'precise' | 'approximate' | 'none'
  locationEnabled: boolean
  gpsProviderEnabled: boolean
  networkProviderEnabled: boolean
  playServicesAvailable: boolean
  foregroundServiceRunning: boolean
  usedSatellites: number
  totalSatellites: number
  avgCn0DbHz: number
  hasL5: boolean
}

export type CompulsoryGpsCheck = {
  ok: boolean
  state: GpsPermissionState
  reason?: string
  fix?: GpsFix
  locationServicesDisabled?: boolean
  nativeEnv?: NativeLocationEnvironment | null
}

type CampusGpsBridgeApi = {
  isSupported?: () => boolean
  getPermissionStatusJson?: () => string
  requestLocationPermissions?: () => void
  openAppSettings?: () => void
  openLocationSettings?: () => void
  requestSingleHighAccuracyFix?: () => void
  startMatchForegroundService?: (label: string) => void
  stopMatchForegroundService?: () => void
  start?: () => void
  stop?: () => void
}

type NativeCoords = {
  latitude: number
  longitude: number
  accuracy?: number | null
  altitude?: number | null
  altitudeAccuracy?: number | null
  heading?: number | null
  trueHeading?: number | null
  magneticHeading?: number | null
  speed?: number | null
}

type RawNativeEventDetail = Partial<GpsFix> & {
  source?: GpsSourceKind
  speedAccuracyMps?: number | null
  bearingAccuracyDeg?: number | null
  hasL5?: boolean | null
  isMock?: boolean
  coarseOnly?: boolean
  elapsedRealtimeMs?: number | null
  ageMs?: number | null
  receivedAt?: number
}

const MAX_ACCEPTABLE_AGE_MS = 20_000
const WARMUP_MS_MAX = 3_600

function getNativeBridge(): CampusGpsBridgeApi | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { CampusGpsBridge?: CampusGpsBridgeApi }).CampusGpsBridge
}

function resolveHeading(coords: NativeCoords): number | null {
  const candidates = [coords.trueHeading, coords.magneticHeading, coords.heading]
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return val
    }
  }
  return null
}

function isValidCoordinatePair(lat: unknown, lng: unknown): lat is number {
  if (typeof lat !== 'number' || typeof lng !== 'number') return false
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return false
  if (Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001) return false
  return true
}

function inferSourceFromProvider(provider: GpsProviderTag, accuracyM: number, coarseOnly?: boolean): GpsSourceKind {
  if (coarseOnly) return 'NETWORK'
  if (provider === 'gps') return 'GNSS_GPS'
  if (provider === 'network') return 'NETWORK'
  if (provider === 'web') return 'BROWSER'
  return accuracyM > 120 ? 'NETWORK' : 'FUSED'
}

function formatGeolocationError(err: unknown): string {
  if (!err || typeof err !== 'object') {
    return 'Unable to read location from your browser.'
  }
  const geoErr = err as { code?: number; message?: string }
  if (geoErr.code === 1) {
    return 'Browser location permission was denied. Allow location access in your browser site settings.'
  }
  if (geoErr.code === 2) {
    return 'Device position is currently unavailable. Check OS Location Services and sky visibility.'
  }
  if (geoErr.code === 3) {
    return 'Location request timed out while waiting for a fresh coordinate.'
  }
  return geoErr.message || 'Location tracking error.'
}

export function isWebGeolocationSupported(): boolean {
  return typeof navigator !== 'undefined' && Boolean(navigator.geolocation)
}

export function isWebSecureContext(): boolean {
  if (typeof window === 'undefined') return true
  return window.isSecureContext !== false
}

export function getNativeLocationEnvironment(): NativeLocationEnvironment | null {
  if (!Capacitor.isNativePlatform()) return null
  const bridge = getNativeBridge()
  if (!bridge?.getPermissionStatusJson) return null
  try {
    const raw = bridge.getPermissionStatusJson()
    if (!raw) return null
    return JSON.parse(raw) as NativeLocationEnvironment
  } catch {
    return null
  }
}

export function openAndroidAppLocationSettings(): boolean {
  const bridge = getNativeBridge()
  if (!bridge?.openAppSettings) return false
  try {
    bridge.openAppSettings()
    return true
  } catch {
    return false
  }
}

export function openAndroidLocationSourceSettings(): boolean {
  const bridge = getNativeBridge()
  if (!bridge?.openLocationSettings) return false
  try {
    bridge.openLocationSettings()
    return true
  } catch {
    return false
  }
}

export function startMatchLocationForegroundService(label: string): void {
  if (!Capacitor.isNativePlatform()) return
  try {
    getNativeBridge()?.startMatchForegroundService?.(label)
  } catch {
    // Best-effort service start
  }
}

export function stopMatchLocationForegroundService(): void {
  if (!Capacitor.isNativePlatform()) return
  try {
    getNativeBridge()?.stopMatchForegroundService?.()
  } catch {
    // Best-effort service stop
  }
}

export async function checkGpsPermission(): Promise<GpsPermissionState> {
  try {
    if (Capacitor.isNativePlatform()) {
      const nativeEnv = getNativeLocationEnvironment()
      if (nativeEnv) {
        if (nativeEnv.precisionLevel === 'precise' || nativeEnv.fineGranted) return 'granted'
        if (nativeEnv.precisionLevel === 'approximate' || nativeEnv.coarseGranted) return 'coarse_only'
      }
      const status = await Geolocation.checkPermissions()
      if (status.location === 'granted') return 'granted'
      if (status.coarseLocation === 'granted') return 'coarse_only'
      if (status.location === 'denied') return 'denied'
      return 'prompt'
    }
    if (!isWebSecureContext() || !isWebGeolocationSupported()) {
      return 'denied'
    }
    if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
      const res = await navigator.permissions.query({ name: 'geolocation' })
      if (res.state === 'granted' || res.state === 'denied') return res.state
    }
  } catch {
    // Fall back safely to prompt
  }
  return 'prompt'
}

export async function requestGpsPermission(): Promise<GpsPermissionState> {
  if (Capacitor.isNativePlatform()) {
    try {
      const status = await Geolocation.requestPermissions({ permissions: ['location'] })
      const nativeEnv = getNativeLocationEnvironment()
      if (nativeEnv) {
        if (nativeEnv.fineGranted) return 'granted'
        if (nativeEnv.coarseGranted) return 'coarse_only'
      }
      if (status.location === 'granted') return 'granted'
      if (status.coarseLocation === 'granted') return 'coarse_only'
      return 'denied'
    } catch {
      getNativeBridge()?.requestLocationPermissions?.()
      return await checkGpsPermission()
    }
  }
  if (!isWebSecureContext()) {
    return 'denied'
  }
  try {
    await getCurrentGpsFix(9000)
    return 'granted'
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : ''
    if (msg.includes('denied') || msg.includes('permission')) return 'denied'
    return await checkGpsPermission()
  }
}

export async function verifyCompulsoryGps(): Promise<CompulsoryGpsCheck> {
  if (!Capacitor.isNativePlatform()) {
    if (!isWebSecureContext()) {
      return {
        ok: false,
        state: 'denied',
        reason: 'Browser GPS requires HTTPS (or localhost). Open CAMPUS over HTTPS to play.',
      }
    }
    if (!isWebGeolocationSupported()) {
      return {
        ok: false,
        state: 'denied',
        reason: 'This browser does not support Geolocation.',
      }
    }
  }

  let state = await checkGpsPermission()
  if (state === 'prompt') {
    state = await requestGpsPermission()
  }
  const nativeEnv = getNativeLocationEnvironment()

  if (state === 'coarse_only') {
    return {
      ok: false,
      state: 'coarse_only',
      nativeEnv,
      reason:
        'Precise location permission (not Android Approximate) is mandatory for accurate capture and radar positioning.',
    }
  }
  if (state === 'denied') {
    return {
      ok: false,
      state: 'denied',
      nativeEnv,
      reason: Capacitor.isNativePlatform()
        ? 'Location permission is blocked. Allow Precise Location for CAMPUS in Android App Settings.'
        : 'Browser location access is blocked. Allow Location in your browser site settings and retry.',
    }
  }
  if (nativeEnv && !nativeEnv.locationEnabled) {
    return {
      ok: false,
      state: 'prompt',
      locationServicesDisabled: true,
      nativeEnv,
      reason: 'Device Location Services (GPS) are turned OFF. Enable Location in phone settings.',
    }
  }

  try {
    const fix = await getCurrentGpsFix(9500)
    return { ok: true, state: 'granted', fix, nativeEnv }
  } catch (err) {
    return {
      ok: false,
      state: 'prompt',
      nativeEnv,
      reason:
        err instanceof Error && err.message
          ? `Could not lock location yet: ${err.message}`
          : 'Turn on device GPS / Location Services to acquire your position.',
    }
  }
}

function normalizeNativeBridgeFix(d: RawNativeEventDetail): GpsFix | null {
  if (typeof d.lat !== 'number' || typeof d.lng !== 'number' || !isValidCoordinatePair(d.lat, d.lng)) return null
  const acc = typeof d.accuracyM === 'number' && Number.isFinite(d.accuracyM) ? d.accuracyM : 35
  const provider: GpsProviderTag =
    d.provider === 'gps' || d.provider === 'fused' || d.provider === 'network' ? d.provider : 'fused'
  const coarseOnly = Boolean(d.coarseOnly)
  const source: GpsSourceKind =
    d.source && ['GNSS_GPS', 'FUSED', 'NETWORK', 'BROWSER', 'PDR_ESTIMATED'].includes(d.source)
      ? d.source
      : inferSourceFromProvider(provider, acc, coarseOnly)
  const deviceTs = typeof d.timestamp === 'number' && Number.isFinite(d.timestamp) ? d.timestamp : Date.now()
  const receivedAt = typeof d.receivedAt === 'number' && Number.isFinite(d.receivedAt) ? d.receivedAt : Date.now()
  const ageMs =
    typeof d.ageMs === 'number' && Number.isFinite(d.ageMs)
      ? Math.max(0, d.ageMs)
      : Math.max(0, receivedAt - deviceTs)

  return {
    lat: d.lat,
    lng: d.lng,
    accuracyM: acc,
    altitudeM: typeof d.altitudeM === 'number' && Number.isFinite(d.altitudeM) ? d.altitudeM : null,
    verticalAccuracyM:
      typeof d.verticalAccuracyM === 'number' && Number.isFinite(d.verticalAccuracyM) ? d.verticalAccuracyM : null,
    speedMps: typeof d.speedMps === 'number' && Number.isFinite(d.speedMps) ? d.speedMps : null,
    speedAccuracyMps:
      typeof d.speedAccuracyMps === 'number' && Number.isFinite(d.speedAccuracyMps) ? d.speedAccuracyMps : null,
    headingDeg: typeof d.headingDeg === 'number' && Number.isFinite(d.headingDeg) ? d.headingDeg : null,
    bearingAccuracyDeg:
      typeof d.bearingAccuracyDeg === 'number' && Number.isFinite(d.bearingAccuracyDeg) ? d.bearingAccuracyDeg : null,
    provider,
    source,
    usedSatellites: typeof d.usedSatellites === 'number' ? d.usedSatellites : null,
    totalSatellites: typeof d.totalSatellites === 'number' ? d.totalSatellites : null,
    avgCn0DbHz: typeof d.avgCn0DbHz === 'number' ? d.avgCn0DbHz : null,
    hasL5: typeof d.hasL5 === 'boolean' ? d.hasL5 : null,
    isMock: Boolean(d.isMock),
    isEstimated: false,
    coarseOnly,
    timestamp: deviceTs,
    elapsedRealtimeMs: typeof d.elapsedRealtimeMs === 'number' ? d.elapsedRealtimeMs : null,
    ageMs,
    receivedAt,
  }
}

function normalizeWebPosition(pos: GeolocationPosition): GpsFix {
  const receivedAt = Date.now()
  const ts = typeof pos.timestamp === 'number' && Number.isFinite(pos.timestamp) ? pos.timestamp : receivedAt
  const acc =
    typeof pos.coords.accuracy === 'number' && Number.isFinite(pos.coords.accuracy)
      ? pos.coords.accuracy
      : 150
  return {
    lat: pos.coords.latitude,
    lng: pos.coords.longitude,
    accuracyM: acc,
    altitudeM: pos.coords.altitude ?? null,
    verticalAccuracyM: pos.coords.altitudeAccuracy ?? null,
    headingDeg:
      pos.coords.heading !== null && Number.isFinite(pos.coords.heading) && pos.coords.heading >= 0
        ? pos.coords.heading
        : null,
    speedMps: pos.coords.speed ?? null,
    provider: 'web',
    source: 'BROWSER',
    isMock: false,
    isEstimated: false,
    timestamp: ts,
    ageMs: Math.max(0, receivedAt - ts),
    receivedAt,
  }
}

function isConfirmedHighQualityFix(fix: GpsFix): boolean {
  if (fix.isMock || fix.coarseOnly) return false
  if ((fix.ageMs ?? 0) > 8_000) return false
  if (fix.provider === 'gps') {
    return (fix.usedSatellites ?? 0) >= 4 && fix.accuracyM <= 18
  }
  if (fix.provider === 'fused') {
    return fix.accuracyM <= 12 && (fix.usedSatellites ?? 0) >= 4
  }
  if (fix.provider === 'web') {
    return fix.accuracyM <= 20
  }
  return false
}

function rankProbeCandidate(candidate: GpsFix, currentBest: GpsFix): boolean {
  const candStale = (candidate.ageMs ?? 0) > MAX_ACCEPTABLE_AGE_MS
  const bestStale = (currentBest.ageMs ?? 0) > MAX_ACCEPTABLE_AGE_MS
  if (!candStale && bestStale) return true
  if (candStale && !bestStale) return false

  if (candidate.provider === 'gps' && currentBest.provider !== 'gps') {
    if (candidate.accuracyM <= Math.max(40, currentBest.accuracyM * 1.4)) return true
  }
  if (candidate.provider !== 'network' && currentBest.provider === 'network') {
    return true
  }
  return candidate.accuracyM < currentBest.accuracyM
}

async function singleGpsProbe(timeoutMs: number): Promise<GpsFix> {
  if (Capacitor.isNativePlatform()) {
    const bridge = getNativeBridge()
    if (bridge?.isSupported?.() && bridge.requestSingleHighAccuracyFix) {
      return await new Promise<GpsFix>((resolve, reject) => {
        let settled = false
        let bestSoFar: GpsFix | null = null
        let stopWatch: (() => void) | null = null

        const finish = (fix: GpsFix | null, errMsg?: string) => {
          if (settled) return
          settled = true
          window.clearTimeout(timer)
          stopWatch?.()
          if (fix) resolve(fix)
          else reject(new Error(errMsg || 'Timed out waiting for Android location fix.'))
        }

        const timer = window.setTimeout(() => {
          if (bestSoFar) {
            finish(bestSoFar)
            return
          }
          // Last-resort Capacitor fallback if native bridge did not emit before deadline
          void Geolocation.getCurrentPosition({
            enableHighAccuracy: true,
            timeout: Math.min(3500, timeoutMs),
            maximumAge: 0,
          })
            .then(pos => {
              const c = pos.coords as NativeCoords
              const acc = c.accuracy ?? 45
              finish({
                lat: c.latitude,
                lng: c.longitude,
                accuracyM: acc,
                altitudeM: c.altitude ?? null,
                verticalAccuracyM: c.altitudeAccuracy ?? null,
                headingDeg: resolveHeading(c),
                speedMps: c.speed ?? null,
                provider: acc <= 40 ? 'fused' : 'network',
                source: acc <= 40 ? 'FUSED' : 'NETWORK',
                timestamp: pos.timestamp || Date.now(),
                receivedAt: Date.now(),
                ageMs: pos.timestamp ? Math.max(0, Date.now() - pos.timestamp) : 0,
              })
            })
            .catch(e => finish(null, formatGeolocationError(e)))
        }, timeoutMs)

        stopWatch = watchGpsPosition(
          fix => {
            if (!bestSoFar || rankProbeCandidate(fix, bestSoFar)) {
              bestSoFar = fix
            }
            if (isConfirmedHighQualityFix(fix)) {
              finish(fix)
            }
          },
          msg => {
            if (!bestSoFar) finish(null, msg)
          },
        )
        try {
          bridge.requestSingleHighAccuracyFix?.()
        } catch {
          // watchGpsPosition listener remains active
        }
      })
    }

    const pos = await Geolocation.getCurrentPosition({
      enableHighAccuracy: true,
      timeout: timeoutMs,
      maximumAge: 0,
    })
    const c = pos.coords as NativeCoords
    const acc = c.accuracy ?? 35
    const ts = pos.timestamp || Date.now()
    return {
      lat: c.latitude,
      lng: c.longitude,
      accuracyM: acc,
      altitudeM: c.altitude ?? null,
      verticalAccuracyM: c.altitudeAccuracy ?? null,
      headingDeg: resolveHeading(c),
      speedMps: c.speed ?? null,
      provider: acc <= 35 ? 'fused' : 'network',
      source: acc <= 35 ? 'FUSED' : 'NETWORK',
      timestamp: ts,
      receivedAt: Date.now(),
      ageMs: Math.max(0, Date.now() - ts),
    }
  }

  if (!isWebSecureContext()) {
    throw new Error('Location requires an HTTPS connection.')
  }
  if (!isWebGeolocationSupported()) {
    throw new Error('GPS location is not supported on this browser.')
  }
  return await new Promise<GpsFix>((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      pos => resolve(normalizeWebPosition(pos)),
      err => reject(new Error(formatGeolocationError(err))),
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 0 },
    )
  })
}

/**
 * Acquires the most trustworthy available coordinate without locking onto stale
 * cached fixes or falsely returning early on unverified Wi-Fi/router BSSID claims.
 */
export async function getCurrentGpsFix(timeoutMs = 10000): Promise<GpsFix> {
  const first = await singleGpsProbe(timeoutMs)
  if (isConfirmedHighQualityFix(first)) return first

  return await new Promise<GpsFix>(resolve => {
    let best = first
    const warmupMs = Math.min(WARMUP_MS_MAX, Math.max(1500, Math.round(timeoutMs * 0.36)))
    const deadline = window.setTimeout(() => {
      stop()
      resolve(best)
    }, warmupMs)

    const stop = watchGpsPosition(
      fix => {
        if (rankProbeCandidate(fix, best)) {
          best = fix
        }
        if (isConfirmedHighQualityFix(best)) {
          window.clearTimeout(deadline)
          stop()
          resolve(best)
        }
      },
      () => undefined,
    )
  })
}

export function watchGpsPosition(
  onFix: (fix: GpsFix) => void,
  onError: (message: string) => void,
  onRawFix?: (rawFix: GpsFix) => void,
): () => void {
  let active = true
  let nativeWatchId: string | null = null
  let webWatchId: number | null = null
  const kalman = createGpsKalmanFilter()

  const ingest = (raw: GpsFix) => {
    if (!active) return
    onRawFix?.(raw)
    const step = stepGpsKalmanFilter(kalman.state, raw)
    kalman.state = step.state
    if (!step.emitted) return
    onFix(step.fix)
  }

  if (Capacitor.isNativePlatform()) {
    const gpsBridge = getNativeBridge()
    const onNativeGpsEvent = (ev: Event) => {
      const normalized = normalizeNativeBridgeFix((ev as CustomEvent<RawNativeEventDetail>).detail ?? {})
      if (normalized) ingest(normalized)
    }

    if (gpsBridge?.start && gpsBridge.isSupported?.()) {
      // Single coordinated Android stream (`CampusGpsBridge`): Play Services Fused +
      // direct `GPS_PROVIDER` + `GnssStatus`. Do NOT run Capacitor watchPosition alongside it.
      window.addEventListener('campus:native-gps', onNativeGpsEvent)
      try {
        gpsBridge.start()
      } catch {
        window.removeEventListener('campus:native-gps', onNativeGpsEvent)
      }
      return () => {
        active = false
        window.removeEventListener('campus:native-gps', onNativeGpsEvent)
        try {
          gpsBridge.stop?.()
        } catch {
          // Ignore teardown errors
        }
      }
    }

    // Non-Android / fallback native runtime (e.g. iOS Capacitor)
    void Geolocation.watchPosition(
      {
        enableHighAccuracy: true,
        timeout: 10000,
        maximumAge: 0,
        interval: 1000,
        minimumUpdateInterval: 500,
        enableLocationFallback: true,
      },
      (pos, err) => {
        if (!active) return
        if (err) {
          onError(err.message || 'GPS signal lost — keep device Location ON.')
          return
        }
        if (!pos) return
        const c = pos.coords as NativeCoords
        const acc = c.accuracy ?? 35
        const ts = pos.timestamp || Date.now()
        ingest({
          lat: c.latitude,
          lng: c.longitude,
          accuracyM: acc,
          altitudeM: c.altitude ?? null,
          verticalAccuracyM: c.altitudeAccuracy ?? null,
          headingDeg: resolveHeading(c),
          speedMps: c.speed ?? null,
          provider: acc <= 35 ? 'fused' : 'network',
          source: acc <= 35 ? 'FUSED' : 'NETWORK',
          timestamp: ts,
          receivedAt: Date.now(),
          ageMs: Math.max(0, Date.now() - ts),
        })
      },
    )
      .then(id => {
        if (!active) {
          void Geolocation.clearWatch({ id })
        } else {
          nativeWatchId = id
        }
      })
      .catch(err => {
        if (active) {
          onError(err instanceof Error ? err.message : 'GPS watch failed.')
        }
      })

    return () => {
      active = false
      if (nativeWatchId) void Geolocation.clearWatch({ id: nativeWatchId })
    }
  }

  if (!isWebSecureContext()) {
    onError('Browser location requires an HTTPS connection.')
    return () => {
      active = false
    }
  }

  if (isWebGeolocationSupported()) {
    webWatchId = navigator.geolocation.watchPosition(
      pos => {
        ingest(normalizeWebPosition(pos))
      },
      err => {
        if (active) onError(formatGeolocationError(err))
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 },
    )
  } else {
    onError('GPS location is unavailable on this browser.')
  }

  return () => {
    active = false
    if (webWatchId !== null && isWebGeolocationSupported()) {
      navigator.geolocation.clearWatch(webWatchId)
    }
  }
}
