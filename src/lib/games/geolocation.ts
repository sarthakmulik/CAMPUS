/**
 * Cross-platform Compulsory GPS helper for CAMPUS Games.
 * - Requires Precise location (`ACCESS_FINE_LOCATION` on Android/iOS, high accuracy on Web).
 * - Verifies BOTH OS permission AND active hardware location services before allowing play.
 * - Applies Uber-style outlier noise filtering & speed/heading derivation inside watch streams.
 */
import { Capacitor } from '@capacitor/core'
import { Geolocation } from '@capacitor/geolocation'
import { createGpsKalmanFilter, stepGpsKalmanFilter } from './telemetryEngine'

export type GpsFix = {
  lat: number
  lng: number
  accuracyM: number
  headingDeg: number | null
  speedMps: number | null
  timestamp: number
}

export type GpsPermissionState = 'granted' | 'prompt' | 'denied' | 'coarse_only'

export type CompulsoryGpsCheck = {
  ok: boolean
  state: GpsPermissionState
  reason?: string
  fix?: GpsFix
}

export async function checkGpsPermission(): Promise<GpsPermissionState> {
  try {
    if (Capacitor.isNativePlatform()) {
      const status = await Geolocation.checkPermissions()
      if (status.location === 'granted') return 'granted'
      if (status.coarseLocation === 'granted') return 'coarse_only'
      if (status.location === 'denied') return 'denied'
      return 'prompt'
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
    const status = await Geolocation.requestPermissions({ permissions: ['location'] })
    if (status.location === 'granted') return 'granted'
    if (status.coarseLocation === 'granted') return 'coarse_only'
    return 'denied'
  }
  try {
    await getCurrentGpsFix(9000)
    return 'granted'
  } catch {
    return 'denied'
  }
}

/**
 * Mandatory pre-play verification for Android APK and Web:
 * Never permits entry unless Precise location permission is granted AND hardware GPS locks.
 */
export async function verifyCompulsoryGps(): Promise<CompulsoryGpsCheck> {
  let state = await checkGpsPermission()
  if (state === 'prompt') {
    state = await requestGpsPermission()
  }
  if (state === 'coarse_only') {
    return {
      ok: false,
      state: 'coarse_only',
      reason: 'Precise GPS location (not Approximate) is mandatory to play Manhunt.',
    }
  }
  if (state === 'denied') {
    return {
      ok: false,
      state: 'denied',
      reason: 'Location permission is blocked. Enable Precise Location for CAMPUS in device settings.',
    }
  }
  try {
    const fix = await getCurrentGpsFix(9500)
    return { ok: true, state: 'granted', fix }
  } catch (err) {
    return {
      ok: false,
      state: 'prompt',
      reason:
        err instanceof Error && err.message
          ? `Turn on device GPS / Location Services (${err.message})`
          : 'Turn on device GPS / Location Services to acquire your position.',
    }
  }
}

type NativeCoords = {
  latitude: number
  longitude: number
  accuracy?: number | null
  heading?: number | null
  trueHeading?: number | null
  magneticHeading?: number | null
  speed?: number | null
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

export async function getCurrentGpsFix(timeoutMs = 10000): Promise<GpsFix> {
  if (Capacitor.isNativePlatform()) {
    const pos = await Geolocation.getCurrentPosition({
      enableHighAccuracy: true,
      timeout: timeoutMs,
      maximumAge: 0,
    })
    const c = pos.coords as NativeCoords
    return {
      lat: c.latitude,
      lng: c.longitude,
      accuracyM: c.accuracy ?? 25,
      headingDeg: resolveHeading(c),
      speedMps: c.speed ?? null,
      timestamp: pos.timestamp || Date.now(),
    }
  }
  if (typeof navigator === 'undefined' || !navigator.geolocation) {
    throw new Error('GPS location is not supported on this browser.')
  }
  return await new Promise<GpsFix>((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      pos =>
        resolve({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracyM: pos.coords.accuracy ?? 25,
          headingDeg:
            pos.coords.heading !== null && Number.isFinite(pos.coords.heading)
              ? pos.coords.heading
              : null,
          speedMps: pos.coords.speed ?? null,
          timestamp: pos.timestamp || Date.now(),
        }),
      err => reject(new Error(err.message || 'Location permission denied.')),
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 0 },
    )
  })
}

export function watchGpsPosition(
  onFix: (fix: GpsFix) => void,
  onError: (message: string) => void,
): () => void {
  let active = true
  let nativeWatchId: string | null = null
  let webWatchId: number | null = null
  const kalman = createGpsKalmanFilter()

  const ingest = (raw: GpsFix) => {
    if (!active) return
    const step = stepGpsKalmanFilter(kalman.state, raw)
    kalman.state = step.state
    if (!step.emitted) return
    onFix(step.fix)
  }

  if (Capacitor.isNativePlatform()) {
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
        ingest({
          lat: c.latitude,
          lng: c.longitude,
          accuracyM: c.accuracy ?? 25,
          headingDeg: resolveHeading(c),
          speedMps: c.speed ?? null,
          timestamp: pos.timestamp || Date.now(),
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
        if (active) onError(err instanceof Error ? err.message : 'GPS watch failed.')
      })

    return () => {
      active = false
      if (nativeWatchId) void Geolocation.clearWatch({ id: nativeWatchId })
    }
  }

  if (typeof navigator !== 'undefined' && navigator.geolocation) {
    webWatchId = navigator.geolocation.watchPosition(
      pos => {
        ingest({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracyM: pos.coords.accuracy ?? 25,
          headingDeg: pos.coords.heading ?? null,
          speedMps: pos.coords.speed ?? null,
          timestamp: pos.timestamp || Date.now(),
        })
      },
      err => {
        if (active) onError(err.message || 'GPS tracking interrupted.')
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 },
    )
  } else {
    onError('GPS location is unavailable on this browser.')
  }

  return () => {
    active = false
    if (webWatchId !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
      navigator.geolocation.clearWatch(webWatchId)
    }
  }
}
