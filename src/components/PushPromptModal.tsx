import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Bell, ExternalLink, Flame, Loader2, MessageCircle, ShieldAlert, Smartphone, X } from 'lucide-react'
import { attachSheetDismiss } from '../lib/sheetDismiss'
import { tapHaptic } from '../platform/haptics'
import { openNotificationSettings } from '../platform/appUpdater'
import { enableNativePush } from '../platform/nativePush'
import type { NativePermissionState } from '../platform/nativePushSchedule'

type Props = {
  open: boolean
  initialOsPermission: NativePermissionState
  onEnabled: () => void
  onDismiss: (muteForever: boolean) => void
}

export default function PushPromptModal({ open, initialOsPermission, onEnabled, onDismiss }: Props) {
  const [osPerm, setOsPerm] = useState<NativePermissionState>(initialOsPermission)
  const [busy, setBusy] = useState(false)
  const [errMsg, setErrMsg] = useState<string | null>(null)
  const [sheetEl, setSheetEl] = useState<HTMLElement | null>(null)

  useEffect(() => {
    setOsPerm(initialOsPermission)
    setErrMsg(null)
  }, [initialOsPermission, open])

  useEffect(() => {
    if (!open || !sheetEl || busy) return
    return attachSheetDismiss(sheetEl, () => {
      onDismiss(false)
    })
  }, [open, sheetEl, busy, onDismiss])

  if (!open) return null

  const handleEnable = async () => {
    if (busy) return
    tapHaptic(10)
    setBusy(true)
    setErrMsg(null)
    const status = await enableNativePush()
    setBusy(false)
    if (status === 'granted') {
      tapHaptic(16)
      onEnabled()
      return
    }
    if (status === 'denied') {
      setOsPerm('denied')
      return
    }
    if (status === 'no-key') {
      setErrMsg('Push delivery is not configured in this build yet.')
      return
    }
    setErrMsg('Could not finish activating push right now. You can try again anytime.')
  }

  const isBlocked = osPerm === 'denied'

  return createPortal(
    <div
      className="overlay push-prompt-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="campus-push-prompt-title"
      onMouseDown={e => {
        if (e.target === e.currentTarget && !busy) onDismiss(false)
      }}
    >
      <section className="bottom-sheet push-prompt-sheet" ref={setSheetEl}>
        <div className="sheet-handle" aria-hidden="true" />
        <div className="sheet-heading">
          <div className="push-prompt-head">
            <span className="push-prompt-icon-badge" aria-hidden="true">
              <Bell size={20} />
            </span>
            <div>
              <span className="eyebrow">CAMPUS NOTIFICATIONS</span>
              <h2 id="campus-push-prompt-title">
                {isBlocked ? 'Turn on alerts in Android Settings' : 'Never miss a campus moment'}
              </h2>
            </div>
          </div>
          {!busy && (
            <button
              type="button"
              className="icon-button"
              aria-label="Not now"
              onClick={() => onDismiss(false)}
            >
              <X size={20} />
            </button>
          )}
        </div>

        <p className="push-prompt-subtitle">
          {isBlocked
            ? 'Android currently has notifications off for CAMPUS. Allow them once and this device links automatically when you come back.'
            : 'Enable notifications once so CAMPUS can reach you immediately and keep this device synced automatically.'}
        </p>

        <ul className="push-prompt-benefits">
          <li>
            <span className="push-benefit-ic"><MessageCircle size={16} /></span>
            <span><b>Direct messages & replies</b> as soon as classmates reach out</span>
          </li>
          <li>
            <span className="push-benefit-ic"><Flame size={16} /></span>
            <span><b>Mentions, clubs & campus Buzz</b> without refreshing the app</span>
          </li>
          <li>
            <span className="push-benefit-ic"><Smartphone size={16} /></span>
            <span><b>Important app updates & device sync</b> handled automatically</span>
          </li>
        </ul>

        {errMsg && (
          <div className="update-alert err" role="alert">
            <ShieldAlert size={16} />
            <span>{errMsg}</span>
          </div>
        )}

        <div className="push-prompt-actions">
          {isBlocked ? (
            <button
              type="button"
              className="primary-button push-prompt-primary"
              onClick={() => {
                tapHaptic(10)
                openNotificationSettings()
              }}
            >
              <ExternalLink size={16} /> Open Notification Settings
            </button>
          ) : (
            <button
              type="button"
              className="primary-button push-prompt-primary"
              disabled={busy}
              onClick={() => void handleEnable()}
            >
              {busy ? <Loader2 size={16} className="spin" /> : <Bell size={16} />}
              {busy ? 'Enabling notifications…' : 'Allow notifications'}
            </button>
          )}

          <button
            type="button"
            className="secondary-button push-prompt-later"
            disabled={busy}
            onClick={() => {
              tapHaptic(6)
              onDismiss(false)
            }}
          >
            Not now
          </button>

          <button
            type="button"
            className="push-prompt-mute"
            disabled={busy}
            onClick={() => onDismiss(true)}
          >
            Don&apos;t ask again
          </button>
        </div>
      </section>
    </div>,
    document.body,
  )
}
