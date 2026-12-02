/**
 * Hybrid Inertial Pedestrian Dead-Reckoning (PDR) + 60Hz Magnetometer Heading Fusion.
 *
 * Bridges the physical 1s gap between 1Hz GNSS satellite fixes:
 *  - On Android APK: consumes zero-permission `CampusMotionBridge` (RotationVector + LinearAccel)
 *  - On Mobile/Desktop Web: consumes `deviceorientationabsolute` / `deviceorientation` + `devicemotion`
 *  - Advances local cursor instantaneously by calibrated walking stride (`~0.72m`) along fused
 *    compass heading, bounded within max drift (`<= 5.5m`), and snaps cleanly whenever a fresh
 *    1Hz Kalman-filtered GNSS fix arrives.
 */
import { projectPointMeters } from './geo'
import type { GpsFix } from './geolocation'

export type ImuReading = {
  headingDeg: number | null
  stepCount: number
  step: boolean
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

const DEFAULT_STRIDE_M = 0.72
const MAX_UNCORRECTED_STEPS = 7 // Cap max PDR projection to ~5m until next GNSS satellite fix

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

type CampusMotionBridgeApi = {
  isSupported?: () => boolean
  start?: () => void
  stop?: () => void
}

/** Subscribes to native Android IMU sensors or Web DeviceOrientation/Motion with auto cleanup. */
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

  // Browser Web fallback: DeviceOrientation (compass heading) + DeviceMotion (step peak impulse)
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
