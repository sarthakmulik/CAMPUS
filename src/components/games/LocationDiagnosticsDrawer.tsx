import { useMemo, useState } from 'react'
import { Capacitor } from '@capacitor/core'
import { Check, Copy, Eye, Layers, RefreshCw, Satellite, X } from 'lucide-react'
import {
  getNativeLocationEnvironment,
  isWebSecureContext,
  type GpsFix,
  type GpsPermissionState,
} from '../../lib/games/geolocation'
import { classifyLocationQuality, resolveLocationSource } from '../../lib/games/locationContract'
import { formatHonestAccuracyLabel, type SourceDivergenceReport } from '../../lib/games/qualityEngine'
import { haversineMeters } from '../../lib/games/registry'
import type { ImuReading } from '../../lib/games/inertialPdr'

export type SyncTelemetryStats = {
  lastSeq: number
  lastSentAt: number | null
  lastAckAt: number | null
  lastLatencyMs: number | null
  lastWarning: string | null
  lastError: string | null
  uploadedCount: number
}

type Props = {
  open: boolean
  onClose: () => void
  permissionState: GpsPermissionState
  gpsError: string | null
  realtimeStatus: string
  isOnline: boolean
  queuedFixesCount: number
  rawLatest: GpsFix | null
  rawBySource: Partial<Record<string, GpsFix>>
  filteredFix: GpsFix | null
  pdrFix: GpsFix | null
  divergence?: SourceDivergenceReport | null
  serverSelfCoord: { lat: number | null; lng: number | null; accuracyM: number | null; source?: string | null; quality?: string | null; updatedAt: string | null } | null
  imuMeta: Pick<ImuReading, 'elevationDeltaM' | 'lightLux' | 'inPocket'>
  syncTelemetry: SyncTelemetryStats
  showMapOverlay: boolean
  onToggleMapOverlay: () => void
  onTriggerReaudit: () => void
}

function fmtCoord(v: number | null | undefined): string {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(6) : '—'
}

function fmtAge(ts: number | null | undefined, explicitAgeMs?: number | null): string {
  if (typeof explicitAgeMs === 'number' && Number.isFinite(explicitAgeMs)) {
    return `${(explicitAgeMs / 1000).toFixed(1)}s`
  }
  if (!ts) return '—'
  return `${Math.max(0, (Date.now() - ts) / 1000).toFixed(1)}s`
}

export default function LocationDiagnosticsDrawer({
  open,
  onClose,
  permissionState,
  gpsError,
  realtimeStatus,
  isOnline,
  queuedFixesCount,
  rawLatest,
  rawBySource,
  filteredFix,
  pdrFix,
  divergence = null,
  serverSelfCoord,
  imuMeta,
  syncTelemetry,
  showMapOverlay,
  onToggleMapOverlay,
  onTriggerReaudit,
}: Props) {
  const [copied, setCopied] = useState(false)

  const nativeEnv = useMemo(() => (open ? getNativeLocationEnvironment() : null), [open])

  const diagnosticSnapshot = useMemo(() => {
    const activeSample = filteredFix ?? rawLatest
    const activeSource = activeSample ? resolveLocationSource(activeSample) : null
    const activeQuality = activeSample
      ? classifyLocationQuality({
          latitude: activeSample.lat,
          longitude: activeSample.lng,
          accuracyMeters: activeSample.accuracyM,
          source: activeSource ?? 'FUSED',
          ageMs: activeSample.ageMs ?? Math.max(0, Date.now() - activeSample.timestamp),
          satellitesUsed: activeSample.usedSatellites,
          isMock: activeSample.isMock,
          isEstimated: activeSample.isEstimated,
          coarseOnly: activeSample.coarseOnly,
        })
      : 'UNAVAILABLE'

    const sources = Object.entries(rawBySource)
      .filter((entry): entry is [string, GpsFix] => Boolean(entry[1]))
      .map(([key, fix]) => {
        const deltaVsFilteredM =
          filteredFix && Number.isFinite(fix.lat) && Number.isFinite(fix.lng)
            ? Math.round(haversineMeters(filteredFix.lat, filteredFix.lng, fix.lat, fix.lng))
            : null
        return {
          key,
          source: resolveLocationSource(fix),
          provider: fix.provider ?? '—',
          lat: fix.lat,
          lng: fix.lng,
          accuracyM: Math.round(fix.accuracyM),
          age: fmtAge(fix.timestamp, fix.ageMs),
          deltaVsFilteredM,
          isMock: Boolean(fix.isMock),
          usedSatellites: fix.usedSatellites ?? null,
        }
      })

    const serverDeltaM =
      filteredFix &&
      serverSelfCoord &&
      typeof serverSelfCoord.lat === 'number' &&
      typeof serverSelfCoord.lng === 'number'
        ? Math.round(
            haversineMeters(filteredFix.lat, filteredFix.lng, serverSelfCoord.lat, serverSelfCoord.lng),
          )
        : null

    return { activeSample, activeSource, activeQuality, sources, serverDeltaM }
  }, [filteredFix, rawLatest, rawBySource, serverSelfCoord])

  if (!open) return null

  const { activeSample, activeSource, activeQuality, sources, serverDeltaM } = diagnosticSnapshot

  const handleCopyRedacted = async () => {
    const redacted = {
      capturedAtIso: new Date().toISOString(),
      platform: Capacitor.isNativePlatform() ? Capacitor.getPlatform() : 'web',
      secureContext: isWebSecureContext(),
      permissionState,
      nativeEnv,
      activeQuality,
      activeSource,
      filtered: filteredFix
        ? {
            lat: Number(filteredFix.lat.toFixed(6)),
            lng: Number(filteredFix.lng.toFixed(6)),
            accuracyM: Math.round(filteredFix.accuracyM),
            source: resolveLocationSource(filteredFix),
            usedSatellites: filteredFix.usedSatellites ?? null,
            avgCn0DbHz: filteredFix.avgCn0DbHz ?? null,
            hasL5: filteredFix.hasL5 ?? null,
          }
        : null,
      pdr: pdrFix
        ? {
            lat: Number(pdrFix.lat.toFixed(6)),
            lng: Number(pdrFix.lng.toFixed(6)),
            accuracyM: Math.round(pdrFix.accuracyM),
            isEstimated: true,
          }
        : null,
      rawSources: sources,
      divergence,
      serverDeltaM,
      realtimeStatus,
      isOnline,
      queuedFixesCount,
      syncTelemetry,
      gpsError,
      imuMeta,
    }
    try {
      await navigator.clipboard.writeText(JSON.stringify(redacted, null, 2))
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      // Clipboard fallback ignored cleanly
    }
  }

  return (
    <div className="games-fs-drawer-backdrop" onClick={onClose}>
      <section
        className="games-fs-drawer games-diag-drawer"
        aria-label="Developer Location Diagnostics"
        onClick={e => e.stopPropagation()}
      >
        <header className="games-fs-drawer-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Satellite size={15} />
            <b>Location Diagnostics</b>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="games-fs-util-pill"
              onClick={onTriggerReaudit}
              title="Trigger immediate single high-accuracy fix"
            >
              <RefreshCw size={12} /> Probe
            </button>
            <button
              type="button"
              className={`games-fs-util-pill ${showMapOverlay ? 'on' : ''}`}
              onClick={onToggleMapOverlay}
              title="Toggle raw/filtered/PDR markers on the live map"
            >
              <Layers size={12} /> Map Pins
            </button>
            <button
              type="button"
              className="games-fs-icon-btn"
              onClick={onClose}
              aria-label="Close diagnostics"
            >
              <X size={15} />
            </button>
          </div>
        </header>

        <div className="games-diag-body">
          <div className="games-diag-summary-bar">
            <span className={`games-diag-badge ${activeQuality.toLowerCase()}`}>
              {activeQuality}
            </span>
            <span className="games-diag-honest-label">
              {activeSample
                ? formatHonestAccuracyLabel({
                    accuracyMeters: activeSample.accuracyM,
                    source: activeSource ?? 'FUSED',
                    quality: activeQuality,
                    satellitesUsed: activeSample.usedSatellites ?? null,
                    isEstimated: Boolean(activeSample.isEstimated),
                    isMock: Boolean(activeSample.isMock),
                    coarseOnly: Boolean(activeSample.coarseOnly),
                  })
                : 'No fix acquired yet'}
            </span>
          </div>

          <div className="games-diag-grid">
            <div className="games-diag-kv">
              <span>Platform</span>
              <b>{Capacitor.isNativePlatform() ? `Native (${Capacitor.getPlatform()})` : `Web (${isWebSecureContext() ? 'HTTPS' : 'HTTP!'})`}</b>
            </div>
            <div className="games-diag-kv">
              <span>Permission</span>
              <b>{nativeEnv ? `${permissionState} (${nativeEnv.precisionLevel})` : permissionState}</b>
            </div>
            <div className="games-diag-kv">
              <span>OS Location / Play Svc</span>
              <b>
                {nativeEnv
                  ? `${nativeEnv.locationEnabled ? 'ON' : 'OFF'} · Play ${nativeEnv.playServicesAvailable ? 'OK' : 'N/A'}`
                  : isWebSecureContext()
                    ? 'Browser API'
                    : 'Insecure Origin'}
              </b>
            </div>
            <div className="games-diag-kv">
              <span>GNSS Sats / SNR / L5</span>
              <b>
                {(nativeEnv?.usedSatellites ?? activeSample?.usedSatellites ?? 0)}/
                {(nativeEnv?.totalSatellites ?? activeSample?.totalSatellites ?? 0)} ·{' '}
                {nativeEnv?.avgCn0DbHz ?? activeSample?.avgCn0DbHz ?? '—'} dB-Hz
                {(nativeEnv?.hasL5 ?? activeSample?.hasL5) ? ' · L5' : ''}
              </b>
            </div>
            <div className="games-diag-kv">
              <span>Filtered Pos</span>
              <b>{fmtCoord(filteredFix?.lat)}, {fmtCoord(filteredFix?.lng)} (±{filteredFix ? Math.round(filteredFix.accuracyM) : '—'}m)</b>
            </div>
            <div className="games-diag-kv">
              <span>PDR Estimate (Isolated)</span>
              <b>
                {pdrFix
                  ? `${fmtCoord(pdrFix.lat)}, ${fmtCoord(pdrFix.lng)} (±${Math.round(pdrFix.accuracyM)}m)`
                  : 'Inactive (GPS lock current)'}
              </b>
            </div>
            <div className="games-diag-kv">
              <span>Server Synced Pos</span>
              <b>
                {serverSelfCoord?.lat !== null && serverSelfCoord?.lng !== null && serverSelfCoord
                  ? `${fmtCoord(serverSelfCoord.lat)}, ${fmtCoord(serverSelfCoord.lng)} (Δ${serverDeltaM ?? 0}m)`
                  : 'Waiting first upload'}
              </b>
            </div>
            <div className="games-diag-kv">
              <span>Realtime & Sync Queue</span>
              <b>
                {isOnline ? 'Online' : 'OFFLINE'} · {realtimeStatus} · seq #{syncTelemetry.lastSeq}
                {syncTelemetry.lastLatencyMs !== null ? ` · ${syncTelemetry.lastLatencyMs}ms` : ''}
                {queuedFixesCount > 0 ? ` · ${queuedFixesCount} queued` : ''}
              </b>
            </div>
          </div>

          {sources.length > 0 && (
            <div className="games-diag-sources">
              <div className="games-diag-subhead">
                <Eye size={12} /> Raw Source Streams ({sources.length})
              </div>
              {sources.map(s => (
                <div key={s.key} className="games-diag-source-row">
                  <span>
                    <b>{s.source}</b> <small>({s.provider}{s.isMock ? ' MOCK' : ''})</small>
                  </span>
                  <span>
                    {s.lat.toFixed(5)}, {s.lng.toFixed(5)} · ±{s.accuracyM}m · {s.age}
                    {s.deltaVsFilteredM !== null ? ` · Δ${s.deltaVsFilteredM}m` : ''}
                  </span>
                </div>
              ))}
            </div>
          )}

          {(divergence?.hasConflict || gpsError || syncTelemetry.lastWarning || syncTelemetry.lastError) && (
            <div className="games-diag-alert">
              {divergence?.hasConflict && divergence.message ? `${divergence.message} ` : ''}
              {gpsError || syncTelemetry.lastError || syncTelemetry.lastWarning || ''}
            </div>
          )}

          <div className="games-diag-footer">
            <button
              type="button"
              className="games-cta-secondary games-small-btn"
              onClick={() => void handleCopyRedacted()}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
              {copied ? 'Copied Redacted JSON' : 'Copy Redacted Log JSON'}
            </button>
          </div>
        </div>
      </section>
    </div>
  )
}
