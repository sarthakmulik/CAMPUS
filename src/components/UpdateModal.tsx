import { useEffect, useState } from 'react'
import { CheckCircle2, Download, ExternalLink, RefreshCw, ShieldAlert, ShieldCheck, X } from 'lucide-react'
import {
  cancelAndroidUpdate,
  openInstallPermissionSettings,
  snoozeAndroidUpdate,
  startAndroidUpdate,
  subscribeAndroidUpdateProgress,
  type AndroidUpdateManifest,
  type InstalledAndroidVersion,
  type UpdateProgressEvent,
} from '../platform/appUpdater'
import { tapHaptic } from '../platform/haptics'
import { attachSheetDismiss } from '../lib/sheetDismiss'

type Props = {
  installed: InstalledAndroidVersion
  manifest: AndroidUpdateManifest
  mandatory: boolean
  onDismiss: () => void
}

function fmtMb(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return ''
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export default function UpdateModal({ installed, manifest, mandatory, onDismiss }: Props) {
  const [progress, setProgress] = useState<UpdateProgressEvent>({
    status: 'idle',
    downloaded: 0,
    total: manifest.sizeBytes ?? 0,
    error: null,
  })
  const [sheetEl, setSheetEl] = useState<HTMLElement | null>(null)

  useEffect(() => {
    return subscribeAndroidUpdateProgress(next => {
      setProgress(next)
    })
  }, [])

  useEffect(() => {
    if (!sheetEl || mandatory || progress.status === 'downloading' || progress.status === 'verifying') return
    return attachSheetDismiss(sheetEl, () => {
      snoozeAndroidUpdate(manifest.versionCode)
      onDismiss()
    })
  }, [sheetEl, mandatory, progress.status, manifest.versionCode, onDismiss])

  const totalBytes = progress.total > 0 ? progress.total : (manifest.sizeBytes ?? 0)
  const pct = totalBytes > 0 ? Math.min(100, Math.round((progress.downloaded / totalBytes) * 100)) : 0
  const busy = progress.status === 'downloading' || progress.status === 'verifying' || progress.status === 'installing'

  const startDownload = () => {
    tapHaptic(10)
    if (!startAndroidUpdate(manifest)) {
      setProgress({
        status: 'error',
        downloaded: 0,
        total: totalBytes,
        error: 'Native updater unavailable on this build.',
      })
    }
  }

  const dismissLater = () => {
    if (mandatory || busy) return
    snoozeAndroidUpdate(manifest.versionCode)
    onDismiss()
  }

  return (
    <div
      className="overlay update-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="campus-update-title"
      onMouseDown={e => {
        if (e.target === e.currentTarget && !mandatory && !busy) dismissLater()
      }}
    >
      <section className="bottom-sheet update-sheet" ref={setSheetEl}>
        <div className="sheet-handle" aria-hidden="true"/>
        <div className="sheet-heading">
          <div className="update-head-copy">
            <span className="eyebrow">CAMPUS ANDROID UPDATE</span>
            <h2 id="campus-update-title">
              Version {manifest.versionName} is ready
            </h2>
          </div>
          {!mandatory && !busy && (
            <button className="icon-button" aria-label="Remind me later" onClick={dismissLater}>
              <X size={20}/>
            </button>
          )}
        </div>

        <div className="update-version-row">
          <span className="update-pill current">Installed v{installed.versionName || installed.versionCode}</span>
          <span className="update-arrow" aria-hidden="true">→</span>
          <span className="update-pill next">v{manifest.versionName}</span>
          {fmtMb(manifest.sizeBytes) && <span className="update-size">{fmtMb(manifest.sizeBytes)}</span>}
          <span className="update-verified-chip"><ShieldCheck size={12}/> SHA-256 verified</span>
        </div>

        {manifest.notes.length > 0 && (
          <div className="update-notes-box">
            <b>What's new</b>
            <ul className="update-notes">
              {manifest.notes.map((line, i) => <li key={i}>{line}</li>)}
            </ul>
          </div>
        )}

        {(progress.status === 'downloading' || progress.status === 'verifying' || progress.status === 'installing') && (
          <div className="update-progress-wrap" aria-live="polite">
            <div className="update-progress-track">
              <div
                className={`update-progress-fill${progress.status !== 'downloading' ? ' indeterminate' : ''}`}
                style={{ width: progress.status === 'downloading' ? `${pct}%` : '100%' }}
              />
            </div>
            <div className="update-progress-meta">
              <span>
                {progress.status === 'verifying'
                  ? 'Verifying APK integrity (SHA-256)…'
                  : progress.status === 'installing'
                    ? 'Opening Android installer…'
                    : `Downloading update… ${pct}%`}
              </span>
              {progress.status === 'downloading' && totalBytes > 0 && (
                <span>{fmtMb(progress.downloaded)} / {fmtMb(totalBytes)}</span>
              )}
            </div>
          </div>
        )}

        {progress.status === 'needs_permission' && (
          <div className="update-alert warn" role="status">
            <ShieldAlert size={16}/>
            <span>
              Enable <b>Allow from this source</b> for CAMPUS in Android Settings — the update will install automatically when you come back.
            </span>
          </div>
        )}

        {progress.status === 'error' && (
          <div className="update-alert err" role="alert">
            <ShieldAlert size={16}/>
            <span>{progress.error || 'Could not install update automatically.'}</span>
          </div>
        )}

        <div className="update-actions">
          {progress.status === 'downloading' ? (
            <button
              type="button"
              className="secondary-button"
              onClick={() => { cancelAndroidUpdate(); setProgress({ status: 'idle', downloaded: 0, total: totalBytes, error: null }) }}
            >
              Cancel download
            </button>
          ) : progress.status === 'needs_permission' ? (
            <>
              <button type="button" className="primary-button" onClick={() => openInstallPermissionSettings()}>
                <CheckCircle2 size={16}/> Open permission settings
              </button>
              <a
                className="secondary-button update-browser-link"
                href={manifest.apkUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <ExternalLink size={15}/> Download in browser
              </a>
            </>
          ) : (
            <>
              <button type="button" className="primary-button" disabled={busy} onClick={startDownload}>
                {progress.status === 'error'
                  ? <><RefreshCw size={16}/> Retry update</>
                  : <><Download size={16}/> {busy ? 'Preparing…' : 'Update now'}</>}
              </button>
              {progress.status === 'error' && (
                <a
                  className="secondary-button update-browser-link"
                  href={manifest.apkUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ExternalLink size={15}/> Browser fallback
                </a>
              )}
              {!mandatory && !busy && (
                <button type="button" className="secondary-button" onClick={dismissLater}>
                  Later
                </button>
              )}
            </>
          )}
        </div>
      </section>
    </div>
  )
}
