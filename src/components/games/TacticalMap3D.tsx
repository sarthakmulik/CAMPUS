import { useEffect, useMemo, useRef, useState } from 'react'
import * as maplibregl from 'maplibre-gl'
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url'
import 'maplibre-gl/dist/maplibre-gl.css'

if (maplibreWorkerUrl && typeof window !== 'undefined') {
  maplibregl.setWorkerUrl(maplibreWorkerUrl)
}
import { Box, Compass, Crosshair, Layers, LocateFixed } from 'lucide-react'
import { buildZoneOverlayGeoJson, circleRingCoords } from '../../lib/games/geo'
import { getCurrentGpsFix } from '../../lib/games/geolocation'

export type MapPlayerMarker = {
  id: string
  label: string
  lat: number
  lng: number
  kind: 'self' | 'hunter' | 'runner' | 'teammate' | 'target'
  headingDeg?: number | null
  subtitle?: string
}

export type MapObjectiveMarker = {
  id: string
  label: string
  lat: number
  lng: number
  completed?: boolean
  points?: number
}

export type MapClueMarker = {
  id: string
  label: string
  lat: number
  lng: number
  radiusM?: number
}

export type MapExclusionZone = {
  lat: number
  lng: number
  radiusM: number
  label?: string
}

export type MapDiagnosticPin = {
  id: string
  label: string
  kind: 'raw_gnss' | 'raw_fused' | 'raw_network' | 'raw_browser' | 'filtered' | 'pdr'
  lat: number
  lng: number
  accuracyM: number
  color: string
}

type Props = {
  centerLat: number
  centerLng: number
  boundaryRadiusM: number
  safeRadiusM?: number
  height?: number | string
  interactive?: boolean
  editableCenter?: boolean
  followSelf?: boolean
  selfFix?: { lat: number; lng: number; headingDeg?: number | null; accuracyM?: number; isEstimated?: boolean; coarseOnly?: boolean } | null
  showDiagnosticsOverlay?: boolean
  diagnosticPins?: MapDiagnosticPin[]
  radarSweepKey?: number
  markers?: MapPlayerMarker[]
  objectives?: MapObjectiveMarker[]
  clues?: MapClueMarker[]
  exclusions?: MapExclusionZone[]
  targetCoord?: { lat: number; lng: number } | null
  onCenterChange?: (lat: number, lng: number) => void
  onGpsLocated?: (lat: number, lng: number) => void
  onMapError?: (msg: string) => void
}

const OPENFREEMAP_LIBERTY_STYLE = 'https://tiles.openfreemap.org/styles/liberty'

const OSM_RASTER_FALLBACK_STYLE: maplibregl.StyleSpecification = {
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      attribution: '&copy; OpenStreetMap contributors',
    },
  },
  layers: [
    {
      id: 'osm-tiles',
      type: 'raster',
      source: 'osm',
      minzoom: 0,
      maxzoom: 19,
    },
  ],
}

const ZONE_SOURCE = 'campus-games-zones'
const EXCLUSION_SOURCE = 'campus-games-exclusions'
const CLUE_RING_SOURCE = 'campus-games-clue-rings'
const GUIDE_LINE_SOURCE = 'campus-games-guide-line'
const SELF_ACCURACY_SOURCE = 'campus-games-self-accuracy'
const DIAGNOSTIC_RING_SOURCE = 'campus-games-diagnostic-rings'

function zoomForRadius(radiusM: number): number {
  if (radiusM <= 250) return 16.4
  if (radiusM <= 550) return 15.4
  if (radiusM <= 1100) return 14.3
  if (radiusM <= 2200) return 13.2
  return 12.2
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export default function TacticalMap3D({
  centerLat,
  centerLng,
  boundaryRadiusM,
  safeRadiusM,
  height = 290,
  interactive = true,
  editableCenter = false,
  followSelf = false,
  selfFix,
  showDiagnosticsOverlay = false,
  diagnosticPins = [],
  radarSweepKey = 0,
  markers = [],
  objectives = [],
  clues = [],
  exclusions = [],
  targetCoord = null,
  onCenterChange,
  onGpsLocated,
  onMapError,
}: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const mapRef = useRef<maplibregl.Map | null>(null)
  const markerRegistryRef = useRef<
    Map<string, { marker: maplibregl.Marker; el: HTMLElement; sig: string; lat: number; lng: number; headingDeg: number | null }>
  >(new Map())
  const userInteractingUntilRef = useRef<number>(0)
  const lastCameraEaseMsRef = useRef<number>(0)
  const centerMarkerRef = useRef<maplibregl.Marker | null>(null)
  const switchedFallbackRef = useRef(false)
  const styleReadyRef = useRef(false)
  const onCenterChangeRef = useRef(onCenterChange)
  onCenterChangeRef.current = onCenterChange
  const onMapErrorRef = useRef(onMapError)
  onMapErrorRef.current = onMapError

  const [is3d, setIs3d] = useState(true)
  const [webglError, setWebglError] = useState<string | null>(null)
  const [locating, setLocating] = useState(false)

  const zoneGeoJson = useMemo(
    () =>
      buildZoneOverlayGeoJson({
        centerLat,
        centerLng,
        boundaryRadiusM,
        safeRadiusM,
      }),
    [centerLat, centerLng, boundaryRadiusM, safeRadiusM],
  )

  const exclusionGeoJson = useMemo(
    () => ({
      type: 'FeatureCollection' as const,
      features: exclusions.map((z, idx) => ({
        type: 'Feature' as const,
        properties: { label: z.label ?? `Restricted ${idx + 1}` },
        geometry: {
          type: 'Polygon' as const,
          coordinates: [circleRingCoords(z.lat, z.lng, z.radiusM, 40)],
        },
      })),
    }),
    [exclusions],
  )

  const clueRingGeoJson = useMemo(
    () => ({
      type: 'FeatureCollection' as const,
      features: clues
        .filter(c => (c.radiusM ?? 0) > 10)
        .map(c => ({
          type: 'Feature' as const,
          properties: { label: c.label },
          geometry: {
            type: 'Polygon' as const,
            coordinates: [circleRingCoords(c.lat, c.lng, c.radiusM ?? 45, 36)],
          },
        })),
    }),
    [clues],
  )

  const guideGeoJson = useMemo(() => {
    const startLat = selfFix?.lat
    const startLng = selfFix?.lng
    if (
      startLat === undefined ||
      startLng === undefined ||
      !targetCoord ||
      !Number.isFinite(targetCoord.lat) ||
      !Number.isFinite(targetCoord.lng)
    ) {
      return { type: 'FeatureCollection' as const, features: [] }
    }
    return {
      type: 'FeatureCollection' as const,
      features: [
        {
          type: 'Feature' as const,
          properties: {},
          geometry: {
            type: 'LineString' as const,
            coordinates: [
              [startLng, startLat],
              [targetCoord.lng, targetCoord.lat],
            ],
          },
        },
      ],
    }
  }, [selfFix?.lat, selfFix?.lng, targetCoord])

  const selfAccRadiusQ =
    selfFix && typeof selfFix.accuracyM === 'number' && Number.isFinite(selfFix.accuracyM)
      ? Math.round(Math.max(2, Math.min(2500, selfFix.accuracyM)))
      : null
  const selfAccLatQ = selfFix && Number.isFinite(selfFix.lat) ? Math.round(selfFix.lat * 200_000) / 200_000 : null
  const selfAccLngQ = selfFix && Number.isFinite(selfFix.lng) ? Math.round(selfFix.lng * 200_000) / 200_000 : null
  const selfCoarseFlag = Boolean(selfFix?.coarseOnly)

  const selfAccuracyGeoJson = useMemo(() => {
    if (selfAccLatQ === null || selfAccLngQ === null || selfAccRadiusQ === null) {
      return { type: 'FeatureCollection' as const, features: [] }
    }
    const tone = selfAccRadiusQ > 75 || selfCoarseFlag ? 'poor' : selfAccRadiusQ > 22 ? 'warn' : 'good'
    return {
      type: 'FeatureCollection' as const,
      features: [
        {
          type: 'Feature' as const,
          properties: { tone },
          geometry: {
            type: 'Polygon' as const,
            coordinates: [circleRingCoords(selfAccLatQ, selfAccLngQ, selfAccRadiusQ, 32)],
          },
        },
      ],
    }
  }, [selfAccLatQ, selfAccLngQ, selfAccRadiusQ, selfCoarseFlag])

  const diagnosticRingGeoJson = useMemo(() => {
    if (!showDiagnosticsOverlay || diagnosticPins.length === 0) {
      return { type: 'FeatureCollection' as const, features: [] }
    }
    return {
      type: 'FeatureCollection' as const,
      features: diagnosticPins
        .filter(p => Number.isFinite(p.lat) && Number.isFinite(p.lng))
        .map(p => ({
          type: 'Feature' as const,
          properties: { color: p.color, label: p.label },
          geometry: {
            type: 'Polygon' as const,
            coordinates: [circleRingCoords(p.lat, p.lng, Math.max(2, Math.min(2500, p.accuracyM)), 32)],
          },
        })),
    }
  }, [showDiagnosticsOverlay, diagnosticPins])

  const syncVectorLayers = (map: maplibregl.Map) => {
    const ensureGeoJsonSource = (id: string, data: GeoJSON.GeoJSON) => {
      const existing = map.getSource(id) as maplibregl.GeoJSONSource | undefined
      if (existing) {
        existing.setData(data)
      } else {
        map.addSource(id, { type: 'geojson', data })
      }
    }

    ensureGeoJsonSource(ZONE_SOURCE, zoneGeoJson)
    if (!map.getLayer('cg-veil-fill')) {
      map.addLayer({
        id: 'cg-veil-fill',
        type: 'fill',
        source: ZONE_SOURCE,
        filter: ['==', ['get', 'kind'], 'out_of_bounds_veil'],
        paint: { 'fill-color': '#0f172a', 'fill-opacity': 0.34 },
      })
    }
    if (!map.getLayer('cg-safe-fill')) {
      map.addLayer({
        id: 'cg-safe-fill',
        type: 'fill',
        source: ZONE_SOURCE,
        filter: ['==', ['get', 'kind'], 'safe_zone'],
        paint: { 'fill-color': '#10b981', 'fill-opacity': 0.08 },
      })
    }
    if (!map.getLayer('cg-safe-line')) {
      map.addLayer({
        id: 'cg-safe-line',
        type: 'line',
        source: ZONE_SOURCE,
        filter: ['==', ['get', 'kind'], 'safe_zone'],
        paint: { 'line-color': '#10b981', 'line-width': 2.5 },
      })
    }
    if (!map.getLayer('cg-boundary-line')) {
      map.addLayer({
        id: 'cg-boundary-line',
        type: 'line',
        source: ZONE_SOURCE,
        filter: ['==', ['get', 'kind'], 'boundary'],
        paint: {
          'line-color': '#ef4444',
          'line-width': 2,
          'line-dasharray': [3, 2],
        },
      })
    }

    ensureGeoJsonSource(EXCLUSION_SOURCE, exclusionGeoJson)
    if (!map.getLayer('cg-exclusion-fill')) {
      map.addLayer({
        id: 'cg-exclusion-fill',
        type: 'fill',
        source: EXCLUSION_SOURCE,
        paint: { 'fill-color': '#ef4444', 'fill-opacity': 0.25 },
      })
    }
    if (!map.getLayer('cg-exclusion-line')) {
      map.addLayer({
        id: 'cg-exclusion-line',
        type: 'line',
        source: EXCLUSION_SOURCE,
        paint: { 'line-color': '#dc2626', 'line-width': 1.8 },
      })
    }

    ensureGeoJsonSource(CLUE_RING_SOURCE, clueRingGeoJson)
    if (!map.getLayer('cg-clue-fill')) {
      map.addLayer({
        id: 'cg-clue-fill',
        type: 'fill',
        source: CLUE_RING_SOURCE,
        paint: { 'fill-color': '#f59e0b', 'fill-opacity': 0.16 },
      })
    }
    if (!map.getLayer('cg-clue-line')) {
      map.addLayer({
        id: 'cg-clue-line',
        type: 'line',
        source: CLUE_RING_SOURCE,
        paint: { 'line-color': '#f59e0b', 'line-width': 1.6, 'line-dasharray': [2, 2] },
      })
    }

    ensureGeoJsonSource(GUIDE_LINE_SOURCE, guideGeoJson)
    if (!map.getLayer('cg-guide-line')) {
      map.addLayer({
        id: 'cg-guide-line',
        type: 'line',
        source: GUIDE_LINE_SOURCE,
        paint: {
          'line-color': '#6654f5',
          'line-width': 3.5,
          'line-dasharray': [2, 1.5],
        },
      })
    }

    ensureGeoJsonSource(SELF_ACCURACY_SOURCE, selfAccuracyGeoJson)
    if (!map.getLayer('cg-self-acc-fill')) {
      map.addLayer({
        id: 'cg-self-acc-fill',
        type: 'fill',
        source: SELF_ACCURACY_SOURCE,
        paint: {
          'fill-color': [
            'match',
            ['get', 'tone'],
            'poor', '#ef4444',
            'warn', '#f59e0b',
            '#38bdf8',
          ],
          'fill-opacity': 0.14,
        },
      })
    }
    if (!map.getLayer('cg-self-acc-line')) {
      map.addLayer({
        id: 'cg-self-acc-line',
        type: 'line',
        source: SELF_ACCURACY_SOURCE,
        paint: {
          'line-color': [
            'match',
            ['get', 'tone'],
            'poor', '#ef4444',
            'warn', '#f59e0b',
            '#38bdf8',
          ],
          'line-width': 1.5,
          'line-dasharray': [2, 2],
        },
      })
    }

    ensureGeoJsonSource(DIAGNOSTIC_RING_SOURCE, diagnosticRingGeoJson)
    if (!map.getLayer('cg-diag-ring-line')) {
      map.addLayer({
        id: 'cg-diag-ring-line',
        type: 'line',
        source: DIAGNOSTIC_RING_SOURCE,
        paint: {
          'line-color': ['get', 'color'],
          'line-width': 1.4,
          'line-dasharray': [1.5, 1.5],
        },
      })
    }
  }

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    let map: maplibregl.Map | null = null
    styleReadyRef.current = false
    switchedFallbackRef.current = false

    try {
      map = new maplibregl.Map({
        container: el,
        style: OPENFREEMAP_LIBERTY_STYLE,
        center: [centerLng, centerLat],
        zoom: zoomForRadius(boundaryRadiusM),
        pitch: is3d ? 50 : 0,
        bearing: 0,
        interactive,
        attributionControl: false,
      })
      mapRef.current = map
    } catch (err) {
      const msg = err instanceof Error ? err.message : '3D WebGL map unavailable on this device.'
      setWebglError(msg)
      onMapError?.(msg)
      return
    }

    map.on('style.load', () => {
      styleReadyRef.current = true
      if (map) syncVectorLayers(map)
    })

    map.on('error', (e: unknown) => {
      const errObj = (e as { error?: { status?: number; message?: string } })?.error
      const status = errObj?.status
      const message = errObj?.message ?? ''
      if (message.toLowerCase().includes('worker')) {
        setWebglError('Map engine worker blocked — reload or switch connection.')
        return
      }
      if (!switchedFallbackRef.current && !styleReadyRef.current && (!status || status >= 400)) {
        switchedFallbackRef.current = true
        map?.setStyle(OSM_RASTER_FALLBACK_STYLE, { diff: false })
      }
    })

    map.on('click', (ev: maplibregl.MapMouseEvent) => {
      if (!editableCenter || !onCenterChangeRef.current) return
      onCenterChangeRef.current(
        Number(ev.lngLat.lat.toFixed(6)),
        Number(ev.lngLat.lng.toFixed(6)),
      )
    })

    const pauseFollow = () => {
      userInteractingUntilRef.current = Date.now() + 5500
    }
    map.on('dragstart', pauseFollow)
    map.on('zoomstart', pauseFollow)
    map.on('pitchstart', pauseFollow)

    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            map?.resize()
          })
        : null
    ro?.observe(el)

    return () => {
      ro?.disconnect()
      markerRegistryRef.current.forEach(entry => entry.marker.remove())
      markerRegistryRef.current.clear()
      centerMarkerRef.current?.remove()
      centerMarkerRef.current = null
      map?.remove()
      mapRef.current = null
    }
    // Mount map instance once per container lifecycle
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Update individual GeoJSON sources independently (never re-upload all 6 sources on a single-layer tick)
  const updateSingleSource = (id: string, data: GeoJSON.GeoJSON) => {
    const map = mapRef.current
    if (!map || !styleReadyRef.current || !map.isStyleLoaded()) return
    const existing = map.getSource(id) as maplibregl.GeoJSONSource | undefined
    if (existing) existing.setData(data)
    else syncVectorLayers(map)
  }

  useEffect(() => { updateSingleSource(ZONE_SOURCE, zoneGeoJson) }, [zoneGeoJson])
  useEffect(() => { updateSingleSource(EXCLUSION_SOURCE, exclusionGeoJson) }, [exclusionGeoJson])
  useEffect(() => { updateSingleSource(CLUE_RING_SOURCE, clueRingGeoJson) }, [clueRingGeoJson])
  useEffect(() => { updateSingleSource(GUIDE_LINE_SOURCE, guideGeoJson) }, [guideGeoJson])
  useEffect(() => { updateSingleSource(SELF_ACCURACY_SOURCE, selfAccuracyGeoJson) }, [selfAccuracyGeoJson])
  useEffect(() => { updateSingleSource(DIAGNOSTIC_RING_SOURCE, diagnosticRingGeoJson) }, [diagnosticRingGeoJson])

  // Sync pitch on 3D/2D toggle
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    map.easeTo({ pitch: is3d ? 50 : 0, duration: 350 })
  }, [is3d])

  // Keep camera framed cleanly when position moves (respecting manual pan gestures & animation cooldown)
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const now = Date.now()
    if (followSelf && selfFix && now > userInteractingUntilRef.current) {
      if (now - lastCameraEaseMsRef.current < 480) return
      const cur = map.getCenter()
      const distLat = Math.abs(cur.lat - selfFix.lat)
      const distLng = Math.abs(cur.lng - selfFix.lng)
      if (distLat > 0.000018 || distLng > 0.000018) {
        lastCameraEaseMsRef.current = now
        map.easeTo({
          center: [selfFix.lng, selfFix.lat],
          duration: 380,
        })
      }
      return
    }
    if (editableCenter) {
      const cur = map.getCenter()
      if (Math.abs(cur.lat - centerLat) > 1e-5 || Math.abs(cur.lng - centerLng) > 1e-5) {
        map.easeTo({
          center: [centerLng, centerLat],
          zoom: zoomForRadius(boundaryRadiusM),
          duration: 380,
        })
      }
    }
  }, [centerLat, centerLng, boundaryRadiusM, editableCenter, followSelf, selfFix?.lat, selfFix?.lng])

  // Draggable Center Pin when editableCenter is enabled
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    if (editableCenter) {
      if (!centerMarkerRef.current) {
        const pin = document.createElement('div')
        pin.className = 'games-map-pin-center'
        pin.innerHTML = '<span>ZONE</span>'
        const mk = new maplibregl.Marker({ element: pin, draggable: true })
          .setLngLat([centerLng, centerLat])
          .addTo(map)
        mk.on('dragend', () => {
          const ll = mk.getLngLat()
          onCenterChangeRef.current?.(Number(ll.lat.toFixed(6)), Number(ll.lng.toFixed(6)))
        })
        centerMarkerRef.current = mk
      } else {
        centerMarkerRef.current.setLngLat([centerLng, centerLat])
      }
    } else if (centerMarkerRef.current) {
      centerMarkerRef.current.remove()
      centerMarkerRef.current = null
    }
  }, [editableCenter, centerLat, centerLng])

  // Sync persistent live player, self, objective, and clue markers smoothly in place
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const registry = markerRegistryRef.current
    const seen = new Set<string>()

    const upsert = (
      id: string,
      lat: number,
      lng: number,
      className: string,
      html: string,
      sig: string,
      title?: string,
    ) => {
      seen.add(id)
      const existing = registry.get(id)
      if (existing) {
        if (Math.abs(existing.lat - lat) > 1e-7 || Math.abs(existing.lng - lng) > 1e-7) {
          existing.marker.setLngLat([lng, lat])
          existing.lat = lat
          existing.lng = lng
        }
        if (existing.sig !== sig) {
          existing.el.className = className
          existing.el.innerHTML = html
          if (title) existing.el.title = title
          existing.sig = sig
        }
        return
      }
      const el = document.createElement('div')
      el.className = className
      el.innerHTML = html
      if (title) el.title = title
      const marker = new maplibregl.Marker({ element: el }).setLngLat([lng, lat]).addTo(map)
      registry.set(id, { marker, el, sig, lat, lng, headingDeg: null })
    }

    if (selfFix) {
      const heading =
        selfFix.headingDeg !== null && selfFix.headingDeg !== undefined && Number.isFinite(selfFix.headingDeg)
          ? Math.round(selfFix.headingDeg)
          : null
      const html =
        '<i class="games-map-self-cone"></i>' +
        '<i class="games-map-self-pulse"></i>' +
        (radarSweepKey > 0 ? '<i class="games-map-self-sonar"></i>' : '') +
        '<i class="games-map-self-core"></i>'
      upsert(
        '__self__',
        selfFix.lat,
        selfFix.lng,
        'games-map-pin-self',
        html,
        `self:${radarSweepKey}`,
        `You (±${Math.round(selfFix.accuracyM ?? 10)}m)`,
      )
      const selfEntry = registry.get('__self__')
      const coneEl = selfEntry?.el.querySelector('.games-map-self-cone') as HTMLElement | null
      if (coneEl && selfEntry) {
        if (heading !== null) {
          const relativeDeg = Math.round(heading - map.getBearing())
          if (selfEntry.headingDeg === null || Math.abs(selfEntry.headingDeg - relativeDeg) >= 2) {
            selfEntry.headingDeg = relativeDeg
            coneEl.style.opacity = '1'
            coneEl.style.transform = `rotate(${relativeDeg}deg)`
          }
        } else if (selfEntry.headingDeg !== null) {
          selfEntry.headingDeg = null
          coneEl.style.opacity = '0'
        }
      }
    }

    for (const pm of markers) {
      upsert(
        `p:${pm.id}`,
        pm.lat,
        pm.lng,
        `games-map-pin games-map-pin-${pm.kind}`,
        `<span class="games-map-pin-dot"></span><span class="games-map-pin-label">${escapeHtml(pm.label)}</span>`,
        `${pm.kind}:${pm.label}`,
      )
    }

    for (const obj of objectives) {
      upsert(
        `o:${obj.id}`,
        obj.lat,
        obj.lng,
        `games-map-pin games-map-pin-objective ${obj.completed ? 'done' : ''}`,
        `<span class="games-map-pin-dot"></span><span class="games-map-pin-label">${escapeHtml(obj.label)}</span>`,
        `${obj.completed ? '1' : '0'}:${obj.label}`,
      )
    }

    for (const clue of clues) {
      upsert(
        `c:${clue.id}`,
        clue.lat,
        clue.lng,
        'games-map-pin games-map-pin-clue',
        `<span class="games-map-pin-dot"></span><span class="games-map-pin-label">${escapeHtml(clue.label)}</span>`,
        `clue:${clue.label}`,
      )
    }

    if (showDiagnosticsOverlay) {
      for (const dp of diagnosticPins) {
        if (!Number.isFinite(dp.lat) || !Number.isFinite(dp.lng)) continue
        upsert(
          `diag:${dp.id}`,
          dp.lat,
          dp.lng,
          'games-map-pin games-map-pin-diag',
          `<span class="games-map-pin-dot" style="background:${escapeHtml(dp.color)}"></span><span class="games-map-pin-label">${escapeHtml(dp.label)} (±${Math.round(dp.accuracyM)}m)</span>`,
          `diag:${dp.id}:${dp.label}:${Math.round(dp.accuracyM)}`,
          `${dp.label} ${dp.lat.toFixed(6)}, ${dp.lng.toFixed(6)}`,
        )
      }
    }

    for (const [id, entry] of registry.entries()) {
      if (!seen.has(id)) {
        entry.marker.remove()
        registry.delete(id)
      }
    }
  }, [markers, objectives, clues, selfFix, radarSweepKey, showDiagnosticsOverlay, diagnosticPins])

  const recenterOnArena = () => {
    userInteractingUntilRef.current = 0
    const targetLat = followSelf && selfFix ? selfFix.lat : centerLat
    const targetLng = followSelf && selfFix ? selfFix.lng : centerLng
    mapRef.current?.flyTo({
      center: [targetLng, targetLat],
      zoom: zoomForRadius(boundaryRadiusM),
      pitch: is3d ? 50 : 0,
      duration: 500,
    })
  }

  const snapToDeviceGps = async () => {
    userInteractingUntilRef.current = 0
    setLocating(true)
    try {
      const fix = await getCurrentGpsFix(9000)
      mapRef.current?.flyTo({
        center: [fix.lng, fix.lat],
        zoom: zoomForRadius(boundaryRadiusM),
        duration: 550,
      })
      if (editableCenter) {
        onCenterChange?.(Number(fix.lat.toFixed(6)), Number(fix.lng.toFixed(6)))
      }
      onGpsLocated?.(fix.lat, fix.lng)
    } catch (err) {
      onMapErrorRef.current?.(err instanceof Error ? err.message : 'Unable to lock GPS.')
    } finally {
      setLocating(false)
    }
  }

  if (webglError) {
    return (
      <div className="games-map-fallback" style={{ minHeight: height }}>
        <Compass size={22} />
        <b>Tactical Radar Fallback</b>
        <small>
          Center: {centerLat.toFixed(4)}, {centerLng.toFixed(4)} · Radius: {boundaryRadiusM}m
        </small>
        {selfFix && (
          <small>Your GPS: {selfFix.lat.toFixed(5)}, {selfFix.lng.toFixed(5)}</small>
        )}
      </div>
    )
  }

  return (
    <div
      className="games-map-wrap"
      data-no-page-swipe="true"
      style={{ height: typeof height === 'number' ? `${height}px` : height }}
    >
      <div ref={containerRef} className="games-map-canvas" />

      <div className="games-map-hud-controls">
        <button
          type="button"
          className={`games-map-btn ${is3d ? 'on' : ''}`}
          title={is3d ? 'Switch to 2D Top-Down' : 'Switch to 3D Buildings'}
          onClick={() => setIs3d(v => !v)}
        >
          {is3d ? <Box size={14} /> : <Layers size={14} />}
          <span>{is3d ? '3D' : '2D'}</span>
        </button>

        <button
          type="button"
          className="games-map-btn"
          title="Recenter on Play Zone"
          onClick={recenterOnArena}
        >
          <Crosshair size={14} />
        </button>

        <button
          type="button"
          className="games-map-btn"
          title="Snap to My GPS"
          disabled={locating}
          onClick={() => void snapToDeviceGps()}
        >
          <LocateFixed size={14} />
        </button>
      </div>

      {editableCenter && (
        <div className="games-map-tip">
          Tap map or drag <b>ZONE</b> pin to place your play boundary anywhere
        </div>
      )}
    </div>
  )
}
