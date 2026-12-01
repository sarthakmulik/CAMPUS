/**
 * Cross-platform GPS helper for CAMPUS Games.
 * Uses @capacitor/geolocation on native Android/iOS for reliable high-accuracy
 * permission prompts & background-resilient watch updates, and falls back to
 * navigator.geolocation in Web browsers.
 */
import { Capacitor } from '@capacitor/core'
import { Geolocation } from '@capacitor/geolocation'

export type GpsFix = {
  lat: number
  lng: number
  accuracyM: number
  headingDeg: number | null
  speedMps: number | null
  timestamp: number
}

export type GpsPermissionState = 'granted' | 'prompt' | 'denied'

export async function checkGpsPermission(): Promise<GpsPermissionState> {
  try {
    if (Capacitor.isNativePlatform()) {
      const status = await Geolocation.checkPermissions()
      if (status.location === 'granted' || status.coarseLocation === 'granted') {
        return 'granted'
      }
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
    if (status.location === 'granted' || status.coarseLocation === 'granted') {
      return 'granted'
    }
    return 'denied'
  }
  // Browsers trigger the native permission prompt on first read.
  try {
    await getCurrentGpsFix(9000)
    return 'granted'
  } catch {
    return 'denied'
  }
}

export async function getCurrentGpsFix(timeoutMs = 10000): Promise<GpsFix> {
  if (Capacitor.isNativePlatform()) {
    const pos = await Geolocation.getCurrentPosition({
      enableHighAccuracy: true,
      timeout: timeoutMs,
      maximumAge: 2000,
    })
    return {
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
      accuracyM: pos.coords.accuracy ?? 25,
      headingDeg: pos.coords.heading ?? null,
      speedMps: pos.coords.speed ?? null,
      timestamp: pos.timestamp || Date.now(),
    }
  }
  if (typeof navigator === 'undefined' || !navigator.geolocation) {
    throw new Error('GPS location is not supported on this device.')
  }
  return await new Promise<GpsFix>((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      pos =>
        resolve({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracyM: pos.coords.accuracy ?? 25,
          headingDeg: pos.coords.heading ?? null,
          speedMps: pos.coords.speed ?? null,
          timestamp: pos.timestamp || Date.now(),
        }),
      err => reject(new Error(err.message || 'Location permission denied.')),
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 2000 },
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

  if (Capacitor.isNativePlatform()) {
    void Geolocation.watchPosition(
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 1500 },
      (pos, err) => {
        if (!active) return
        if (err) {
          onError(err.message || 'GPS signal lost.')
          return
        }
        if (!pos) return
        onFix({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracyM: pos.coords.accuracy ?? 25,
          headingDeg: pos.coords.heading ?? null,
          speedMps: pos.coords.speed ?? null,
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
        if (!active) return
        onFix({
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
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 1500 },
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
