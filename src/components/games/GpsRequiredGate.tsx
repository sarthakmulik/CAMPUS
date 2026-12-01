import { useState } from 'react'
import { LocateFixed, MapPin, RefreshCw, ShieldAlert } from 'lucide-react'
import {
  verifyCompulsoryGps,
  type CompulsoryGpsCheck,
  type GpsPermissionState,
} from '../../lib/games/geolocation'

type Props = {
  state: GpsPermissionState
  reason?: string
  title?: string
  compact?: boolean
  onGranted: (res: CompulsoryGpsCheck) => void
  onCancel?: () => void
}

export default function GpsRequiredGate({
  state,
  reason,
  title = 'Precise GPS Required to Play',
  compact = false,
  onGranted,
  onCancel,
}: Props) {
  const [busy, setBusy] = useState(false)
  const [inlineMsg, setInlineMsg] = useState<string | null>(reason ?? null)

  const handleEnable = async () => {
    setBusy(true)
    setInlineMsg(null)
    try {
      const res = await verifyCompulsoryGps()
      if (res.ok) {
        onGranted(res)
      } else {
        setInlineMsg(
          res.reason ??
            'Precise location permission is mandatory to join or host Real-World Manhunt.',
        )
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      className={`games-card games-gps-gate ${compact ? 'compact' : ''}`}
      role="alertdialog"
      aria-label={title}
    >
      <div className="games-gps-gate-icon" aria-hidden="true">
        {state === 'denied' || state === 'coarse_only' ? (
          <ShieldAlert size={22} />
        ) : (
          <MapPin size={22} />
        )}
      </div>
      <div className="games-gps-gate-copy">
        <b>{title}</b>
        <p>
          {inlineMsg ||
            'Real-World Manhunt tracks live movement boundaries, turn directions, and server-verified captures. Precise GPS must be active to participate.'}
        </p>
        {state === 'coarse_only' && (
          <small>
            On Android: switch Location from <b>Approximate</b> to <b>Precise</b>.
          </small>
        )}
        {state === 'denied' && (
          <small>
            If the OS prompt does not appear, open Phone Settings &gt; Apps &gt; CAMPUS &gt; Permissions &gt; Location &gt; Allow while using the app (Precise).
          </small>
        )}
      </div>
      <div className="games-gps-gate-actions">
        <button
          type="button"
          className="games-cta-primary games-small-btn"
          disabled={busy}
          onClick={() => void handleEnable()}
        >
          {busy ? <RefreshCw size={14} /> : <LocateFixed size={14} />}
          {busy ? 'Checking GPS…' : 'Enable Precise GPS'}
        </button>
        {onCancel && (
          <button
            type="button"
            className="games-cta-secondary games-small-btn"
            disabled={busy}
            onClick={onCancel}
          >
            Back
          </button>
        )}
      </div>
    </section>
  )
}
