/**
 * Cross-platform Compulsory GPS & Native Satellite Sensor Bridge for CAMPUS Games.
 * - Direct hardware Android LocationManager (`CampusGpsBridge`) streams pure L1/L5 satellites
 *   at 500ms + GnssStatus satellite count & SNR (`cn0DbHz`), avoiding 500m cell-tower locks!
 * - Multi-fix precision warm-up (`getCurrentGpsFix`) waits up to 2.2s when initial fix is coarse (>28m)
 *   so lobby zones and initial pins lock directly onto true satellite coordinates.
 */
import { Capacitor } from '@capacitor/core'
import { Geolocation } from '@capacitor/geolocation'
import { createGpsKalmanFilter, stepGpsKalmanFilter } from './telemetryEngine'

export type GpsProviderTag = 'gps' | 'fused' | 'network' | 'web'

export type GpsFix = {
  lat: number
  lng: number
  accuracyM: number
  headingDeg: number | null
  speedMps: number | null
  timestamp: number
  provider?: GpsProviderTag
  altitudeM?: number | null
  verticalAccuracyM?: number | null
  usedSatellites?: number | null
  totalSatellites?: number | null
  avgCn0DbHz?: number | null
}

export type GpsPermissionState = 'granted' | 'prompt' | 'denied' | 'coarse_only'

export type CompulsoryGpsCheck = {
  ok: boolean
  state: GpsPermissionState
  reason?: string
  fix?: GpsFix
}

type CampusGpsBridgeApi = {
  isSupported?: () => boolean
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

function resolveHeading(coords: NativeCoords): number | null {
  const candidates = [coords.trueHeading, coords.magneticHeading, coords.heading]
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return val
    }
  }
  return null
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

async function singleGpsProbe(timeoutMs: number): Promise<GpsFix> {
  if (Capacitor.isNativePlatform()) {
    const pos = await Geolocation.getCurrentPosition({
      enableHighAccuracy: true,
      timeout: timeoutMs,
      maximumAge: 0,
    })
    const c = pos.coords as NativeCoords
    const acc = c.accuracy ?? 25
    return {
      lat: c.latitude,
      lng: c.longitude,
      accuracyM: acc,
      altitudeM: c.altitude ?? null,
      verticalAccuracyM: c.altitudeAccuracy ?? null,
      headingDeg: resolveHeading(c),
      speedMps: c.speed ?? null,
      provider: acc <= 20 ? 'fused' : 'network',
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
          altitudeM: pos.coords.altitude ?? null,
          verticalAccuracyM: pos.coords.altitudeAccuracy ?? null,
          headingDeg:
            pos.coords.heading !== null && Number.isFinite(pos.coords.heading)
              ? pos.coords.heading
              : null,
          speedMps: pos.coords.speed ?? null,
          provider: 'web',
          timestamp: pos.timestamp || Date.now(),
        }),
      err => reject(new Error(err.message || 'Location permission denied.')),
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 0 },
    )
  })
}

/**
 * Acquires the sharpest possible GPS coordinate:
 * If first fix is coarse (> 28m, e.g. cached cell/Wi-Fi), briefly warms up real satellite
 * hardware (up to ~2.4s) to pick the lowest-error satellite lock cleanly.
 */
export async function getCurrentGpsFix(timeoutMs = 10000): Promise<GpsFix> {
  const first = await singleGpsProbe(timeoutMs)
  if (first.accuracyM <= 22) return first

  return await new Promise<GpsFix>(resolve => {
    let best = first
    const deadline = window.setTimeout(() => {
      stop()
      resolve(best)
    }, Math.min(2600, Math.max(1200, Math.round(timeoutMs * 0.3))))

    const stop = watchGpsPosition(
      fix => {
        if (fix.accuracyM < best.accuracyM || (fix.provider === 'gps' && best.provider !== 'gps')) {
          best = fix
        }
        if (best.provider === 'gps' && best.accuracyM <= 15) {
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
): () => void {
  let active = true
  let nativeWatchId: string | null = null
  let webWatchId: number | null = null
  let nativeBridgeRunning = false
  const kalman = createGpsKalmanFilter()

  const ingest = (raw: GpsFix) => {
    if (!active) return
    const step = stepGpsKalmanFilter(kalman.state, raw)
    kalman.state = step.state
    if (!step.emitted) return
    onFix(step.fix)
  }

  if (Capacitor.isNativePlatform()) {
    const gpsBridge = (window as unknown as { CampusGpsBridge?: CampusGpsBridgeApi }).CampusGpsBridge
    const onNativeGpsEvent = (ev: Event) => {
      const d = (ev as CustomEvent<Partial<GpsFix>>).detail
      if (!d || typeof d.lat !== 'number' || typeof d.lng !== 'number') return
      ingest({
        lat: d.lat,
        lng: d.lng,
        accuracyM: typeof d.accuracyM === 'number' ? d.accuracyM : 25,
        altitudeM: typeof d.altitudeM === 'number' ? d.altitudeM : null,
        verticalAccuracyM: typeof d.verticalAccuracyM === 'number' ? d.verticalAccuracyM : null,
        speedMps: typeof d.speedMps === 'number' ? d.speedMps : null,
        headingDeg: typeof d.headingDeg === 'number' ? d.headingDeg : null,
        provider: d.provider === 'gps' || d.provider === 'fused' || d.provider === 'network' ? d.provider : 'gps',
        usedSatellites: typeof d.usedSatellites === 'number' ? d.usedSatellites : null,
        totalSatellites: typeof d.totalSatellites === 'number' ? d.totalSatellites : null,
        avgCn0DbHz: typeof d.avgCn0DbHz === 'number' ? d.avgCn0DbHz : null,
        timestamp: typeof d.timestamp === 'number' ? d.timestamp : Date.now(),
      })
    }

    if (gpsBridge?.start && gpsBridge.isSupported?.()) {
      nativeBridgeRunning = true
      window.addEventListener('campus:native-gps', onNativeGpsEvent)
      try {
        gpsBridge.start()
      } catch {
        nativeBridgeRunning = false
      }
    }

    // Run Capacitor FusedLocationProvider alongside direct GNSS as cold-start backup;
    // stepGpsKalmanFilter automatically prioritizes direct hardware "gps" once satellites lock!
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
          if (!nativeBridgeRunning) {
            onError(err.message || 'GPS signal lost — keep device Location ON.')
          }
          return
        }
        if (!pos) return
        const c = pos.coords as NativeCoords
        const acc = c.accuracy ?? 25
        ingest({
          lat: c.latitude,
          lng: c.longitude,
          accuracyM: acc,
          altitudeM: c.altitude ?? null,
          verticalAccuracyM: c.altitudeAccuracy ?? null,
          headingDeg: resolveHeading(c),
          speedMps: c.speed ?? null,
          provider: acc <= 18 ? 'fused' : 'network',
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
        if (active && !nativeBridgeRunning) {
          onError(err instanceof Error ? err.message : 'GPS watch failed.')
        }
      })

    return () => {
      active = false
      if (nativeBridgeRunning) {
        window.removeEventListener('campus:native-gps', onNativeGpsEvent)
        try { gpsBridge?.stop?.() } catch { /* ignore */ }
      }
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
          altitudeM: pos.coords.altitude ?? null,
          verticalAccuracyM: pos.coords.altitudeAccuracy ?? null,
          headingDeg: pos.coords.heading ?? null,
          speedMps: pos.coords.speed ?? null,
          provider: 'web',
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
