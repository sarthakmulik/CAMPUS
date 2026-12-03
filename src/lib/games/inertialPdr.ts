/**
 * Hybrid Inertial Pedestrian Dead-Reckoning (PDR) + Multi-Sensor Environment Fusion.
 *
 * Bridges the physical gap between GNSS satellite fixes and detects indoor buildings / floors:
 *  - On Android APK: consumes zero-permission `CampusMotionBridge` (RotationVector + LinearAccel
 *    + Barometer Pressure Altitude + Ambient Light + Proximity)
 *  - On Web: consumes `deviceorientationabsolute` / `deviceorientation` + `devicemotion`
 *  - `classifyPlayerEnvironment`: uses live satellites, C/N0 SNR, barometric floor delta, light,
 *    and accuracy to tell if a player is outdoors, inside a building, or on a coarse Wi-Fi est.
 */
import { projectPointMeters } from './geo'
import type { GpsFix, GpsProviderTag } from './geolocation'
import { classifyLocationQuality, resolveLocationSource } from './locationContract'

export type ImuReading = {
  headingDeg: number | null
  stepCount: number
  step: boolean
  baroAltitudeM?: number | null
  elevationDeltaM?: number | null
  lightLux?: number | null
  inPocket?: boolean
  ts: number
}

export type InertialCursorState = {
  baseGps: GpsFix
  lat: number
  lng: number
  headingDeg: number | null
  stepsSinceGps: number
  lastStepTs: number
}

export type PlayerEnvironment = {
  mode: 'outdoor_clear' | 'urban_cover' | 'indoor_building' | 'coarse_wifi'
  label: string
  floorDelta: number
  isPoorSignal: boolean
}

const DEFAULT_STRIDE_M = 0.72
const MAX_UNCORRECTED_STEPS = 7

export function classifyPlayerEnvironment(input: {
  accuracyM: number
  provider?: GpsProviderTag
  source?: GpsFix['source']
  usedSatellites?: number | null
  avgCn0DbHz?: number | null
  elevationDeltaM?: number | null
  lightLux?: number | null
  inPocket?: boolean
  isEstimated?: boolean
  isMock?: boolean
  coarseOnly?: boolean
  ageMs?: number | null
}): PlayerEnvironment {
  const elev = input.elevationDeltaM ?? 0
  const floorDelta = Math.abs(elev) >= 2.8 ? Math.round(elev / 3.2) : 0
  const floorTag = floorDelta !== 0 ? ` · ${floorDelta > 0 ? '+' : ''}${floorDelta} flr` : ''

  if (input.isMock) {
    return {
      mode: 'coarse_wifi',
      label: 'Mock Location Blocked',
      floorDelta,
      isPoorSignal: true,
    }
  }

  if (input.coarseOnly) {
    return {
      mode: 'coarse_wifi',
      label: `Approximate Mode (±${Math.round(input.accuracyM)}m)`,
      floorDelta,
      isPoorSignal: true,
    }
  }

  if (typeof input.ageMs === 'number' && input.ageMs > 20_000) {
    return {
      mode: 'coarse_wifi',
      label: `Stale Fix · ±${Math.round(input.accuracyM)}m`,
      floorDelta,
      isPoorSignal: true,
    }
  }

  if (input.provider === 'network' || input.source === 'NETWORK' || input.accuracyM > 90) {
    const srcTag = input.source === 'BROWSER' ? 'Browser Est' : 'Network Est'
    return {
      mode: 'coarse_wifi',
      label: `${srcTag} ±${Math.round(input.accuracyM)}m${floorTag}`,
      floorDelta,
      isPoorSignal: true,
    }
  }

  if (input.isEstimated || input.source === 'PDR_ESTIMATED') {
    return {
      mode: 'indoor_building',
      label: `PDR Est ±${Math.round(input.accuracyM)}m${floorTag}`,
      floorDelta,
      isPoorSignal: input.accuracyM > 28,
    }
  }

  if (input.source === 'BROWSER' || input.provider === 'web') {
    return {
      mode: input.accuracyM > 75 ? 'coarse_wifi' : 'urban_cover',
      label:
        input.accuracyM > 75
          ? `Browser Est ±${Math.round(input.accuracyM)}m${floorTag}`
          : `Browser ±${Math.round(input.accuracyM)}m · No GNSS Sats${floorTag}`,
      floorDelta,
      isPoorSignal: input.accuracyM > 35,
    }
  }

  const weakSats = input.usedSatellites !== null && input.usedSatellites !== undefined && input.usedSatellites < 4
  const weakSnr = input.avgCn0DbHz !== null && input.avgCn0DbHz !== undefined && input.avgCn0DbHz > 0 && input.avgCn0DbHz < 19
  const dimIndoors =
    input.lightLux !== null &&
    input.lightLux !== undefined &&
    !input.inPocket &&
    input.lightLux < 350

  if (weakSats || (weakSnr && dimIndoors) || (floorDelta !== 0 && input.accuracyM > 14)) {
    const satInfo = input.usedSatellites ? ` · ${input.usedSatellites} sats` : ''
    return {
      mode: 'indoor_building',
      label: `Indoors ±${Math.round(input.accuracyM)}m${floorTag}${satInfo}`,
      floorDelta,
      isPoorSignal: true,
    }
  }

  if ((input.usedSatellites ?? 0) >= 6 && input.accuracyM <= 14) {
    return {
      mode: 'outdoor_clear',
      label: `±${Math.round(input.accuracyM)}m · ${input.usedSatellites} sats${floorTag}`,
      floorDelta,
      isPoorSignal: false,
    }
  }

  return {
    mode: 'urban_cover',
    label: `±${Math.round(input.accuracyM)}m${input.usedSatellites ? ` · ${input.usedSatellites} sats` : ''}${floorTag}`,
    floorDelta,
    isPoorSignal: input.accuracyM > 28,
  }
}

export function applyGpsAnchorToCursor(
  prev: InertialCursorState | null,
  gps: GpsFix,
): InertialCursorState {
  const fusedHeading =
    gps.headingDeg !== null && Number.isFinite(gps.headingDeg)
      ? gps.headingDeg
      : (prev?.headingDeg ?? null)

  return {
    baseGps: gps,
    lat: gps.lat,
    lng: gps.lng,
    headingDeg: fusedHeading,
    stepsSinceGps: 0,
    lastStepTs: prev?.lastStepTs ?? 0,
  }
}

export function stepInertialCursor(
  prev: InertialCursorState | null,
  reading: ImuReading,
): InertialCursorState | null {
  if (!prev) return null
  const heading =
    reading.headingDeg !== null && Number.isFinite(reading.headingDeg)
      ? reading.headingDeg
      : prev.headingDeg

  if (!reading.step || heading === null || prev.stepsSinceGps >= MAX_UNCORRECTED_STEPS) {
    if (heading === prev.headingDeg) return prev
    return { ...prev, headingDeg: heading }
  }

  const [nextLng, nextLat] = projectPointMeters(prev.lat, prev.lng, heading, DEFAULT_STRIDE_M)
  return {
    ...prev,
    lat: nextLat,
    lng: nextLng,
    headingDeg: heading,
    stepsSinceGps: prev.stepsSinceGps + 1,
    lastStepTs: reading.ts,
  }
}

/** Converts an inertial PDR cursor into an explicitly separated PDR_ESTIMATED fix.
 *  Never impersonates raw GNSS or preserves an unrealistically tight radius over steps. */
export function toPdrEstimatedFix(cursor: InertialCursorState, nowMs = Date.now()): GpsFix {
  const estimatedAccuracyM = Math.round(cursor.baseGps.accuracyM + cursor.stepsSinceGps * 1.8)
  const ageMs = Math.max(0, nowMs - cursor.baseGps.timestamp)
  return {
    ...cursor.baseGps,
    lat: cursor.lat,
    lng: cursor.lng,
    accuracyM: estimatedAccuracyM,
    headingDeg: cursor.headingDeg,
    source: 'PDR_ESTIMATED',
    provider: resolveLocationSource(cursor.baseGps) === 'BROWSER' ? 'web' : cursor.baseGps.provider,
    isEstimated: true,
    timestamp: cursor.lastStepTs || nowMs,
    ageMs,
    receivedAt: nowMs,
    quality: classifyLocationQuality({
      latitude: cursor.lat,
      longitude: cursor.lng,
      accuracyMeters: estimatedAccuracyM,
      source: 'PDR_ESTIMATED',
      ageMs,
      satellitesUsed: cursor.baseGps.usedSatellites,
      isEstimated: true,
    }),
  }
}

type CampusMotionBridgeApi = {
  isSupported?: () => boolean
  start?: () => void
  stop?: () => void
}

/** Subscribes to native Android IMU + environmental sensors or Web fallback with clean cleanup. */
export function watchInertialSensors(onReading: (reading: ImuReading) => void): () => void {
  if (typeof window === 'undefined') return () => undefined

  let active = true
  let lastHeading: number | null = null
  let stepCount = 0
  let lastStepMs = 0
  let smoothMag = 0

  const nativeBridge = (window as unknown as { CampusMotionBridge?: CampusMotionBridgeApi }).CampusMotionBridge
  if (nativeBridge?.start && nativeBridge?.stop && nativeBridge.isSupported?.()) {
    const onNativeImu = (ev: Event) => {
      if (!active) return
      const d = (ev as CustomEvent<Partial<ImuReading>>).detail
      if (!d) return
      onReading({
        headingDeg: typeof d.headingDeg === 'number' && Number.isFinite(d.headingDeg) ? d.headingDeg : lastHeading,
        stepCount: typeof d.stepCount === 'number' ? d.stepCount : stepCount,
        step: Boolean(d.step),
        baroAltitudeM: typeof d.baroAltitudeM === 'number' ? d.baroAltitudeM : null,
        elevationDeltaM: typeof d.elevationDeltaM === 'number' ? d.elevationDeltaM : null,
        lightLux: typeof d.lightLux === 'number' ? d.lightLux : null,
        inPocket: Boolean(d.inPocket),
        ts: typeof d.ts === 'number' ? d.ts : Date.now(),
      })
      if (typeof d.headingDeg === 'number' && Number.isFinite(d.headingDeg)) {
        lastHeading = d.headingDeg
      }
    }
    window.addEventListener('campus:imu', onNativeImu)
    try {
      nativeBridge.start()
    } catch {
      // Ignore native start edge errors cleanly
    }
    return () => {
      active = false
      window.removeEventListener('campus:imu', onNativeImu)
      try {
        nativeBridge.stop?.()
      } catch {
        /* ignore */
      }
    }
  }

  let lastEmitMs = 0
  const onOrientation = (ev: DeviceOrientationEvent) => {
    if (!active) return
    const webkitHeading = (ev as DeviceOrientationEvent & { webkitCompassHeading?: number }).webkitCompassHeading
    let deg: number | null = null
    if (typeof webkitHeading === 'number' && Number.isFinite(webkitHeading)) {
      deg = Math.round(webkitHeading)
    } else if (typeof ev.alpha === 'number' && Number.isFinite(ev.alpha)) {
      deg = Math.round((360 - ev.alpha) % 360)
    }
    if (deg === null) return
    lastHeading = deg
    const now = Date.now()
    if (now - lastEmitMs >= 90) {
      lastEmitMs = now
      onReading({ headingDeg: deg, stepCount, step: false, ts: now })
    }
  }

  const onMotion = (ev: DeviceMotionEvent) => {
    if (!active) return
    const a = ev.acceleration
    if (!a || a.x === null || a.y === null || a.z === null) return
    const mag = Math.sqrt(a.x * a.x + a.y * a.y + a.z * a.z)
    smoothMag = 0.72 * smoothMag + 0.28 * mag
    const now = Date.now()
    if (smoothMag > 2.25 && now - lastStepMs >= 360) {
      lastStepMs = now
      stepCount += 1
      onReading({ headingDeg: lastHeading, stepCount, step: true, ts: now })
    }
  }

  const orientEventName = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation'
  window.addEventListener(orientEventName, onOrientation as EventListener, { passive: true })
  window.addEventListener('devicemotion', onMotion, { passive: true })

  return () => {
    active = false
    window.removeEventListener(orientEventName, onOrientation as EventListener)
    window.removeEventListener('devicemotion', onMotion)
  }
}
