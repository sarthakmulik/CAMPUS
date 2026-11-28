import { useState } from 'react'
import { CheckCircle2, Lock, ShieldCheck, Sparkles, X } from 'lucide-react'
import { useOverlayBackGuard } from '../lib/navHistory'
import * as telemetry from '../lib/telemetry'

type Props = {
  open: boolean
  scope: string
  onDone: (state: telemetry.DataConsentState) => void
  onClose: () => void
}

/**
 * Explicit transparency & consent modal explaining:
 *   1. On-device / feed personalization
 *   2. Opt-in anonymized model training data collection
 *   3. Exact categories collected vs. strictly excluded (private DMs,
 *      anonymous confession authors, credentials/PII)
 */
export default function ConsentModal({ open, scope, onDone, onClose }: Props) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const choose = async (personalizationEnabled: boolean, trainingConsent: boolean) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const saved = await telemetry.saveConsentState(personalizationEnabled, trainingConsent, scope)
      onDone(saved)
    } catch {
      // Fall back cleanly even if offline so the user isn't trapped by the prompt.
      const saved = telemetry.saveLocalConsentFallback(personalizationEnabled, trainingConsent, scope)
      onDone(saved)
    } finally {
      setBusy(false)
    }
  }

  // Pressing Android hardware Back defaults safely to On-Device Only (no training upload)
  useOverlayBackGuard(open, () => {
    if (!busy) {
      void choose(true, false)
      onClose()
    }
  })

  if (!open) return null

  return (
    <div className="consent-backdrop" role="dialog" aria-modal="true" aria-labelledby="consent-title">
      <div className="consent-card">
        <div className="consent-head">
          <div className="consent-badge" aria-hidden="true">
            <Sparkles size={20} />
          </div>
          <div style={{ flex: 1 }}>
            <h3 id="consent-title">Help tune your CAMPUS feed &amp; AI ranking</h3>
            <p>
              Choose how your activity is used. Model training data is optional and stays off unless you opt in.
            </p>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="Close without training upload"
            disabled={busy}
            onClick={() => void choose(true, false)}
          >
            <X size={18} />
          </button>
        </div>

        <div className="consent-section">
          <div className="consent-section-title good">
            <CheckCircle2 size={14} /> What training data helps us improve
          </div>
          <ul className="consent-list">
            <li>Public post &amp; reel interactions: likes, saves, comments, shares, poll votes, and hides.</li>
            <li>Watch &amp; reading signals: time spent viewing a post or reel, fast skips, and topic clicks.</li>
            <li>Context signals: coarse content topics, post format, surface (e.g. For You / Reels), and platform (Android / Web), linked only to a one-way anonymous hash.</li>
          </ul>
        </div>

        <div className="consent-section">
          <div className="consent-section-title shield">
            <ShieldCheck size={14} /> Strictly never collected for model training
          </div>
          <ul className="consent-list">
            <li><strong>Private DMs &amp; chat messages</strong> are never read or exported to training sets.</li>
            <li><strong>Anonymous confession authors</strong> are never linked to your account or posts.</li>
            <li><strong>Personal details</strong> like emails, phone numbers, passwords, or device IDs are never included.</li>
          </ul>
        </div>

        {error && <div className="settings-message">{error}</div>}

        <div className="consent-actions">
          <button
            type="button"
            className="consent-btn primary"
            disabled={busy}
            onClick={() => void choose(true, true)}
          >
            <span>Allow Personalization &amp; Training Data</span>
            <small>Tailored For You &amp; Reels + anonymized signals help train better campus models</small>
          </button>

          <button
            type="button"
            className="consent-btn"
            disabled={busy}
            onClick={() => void choose(true, false)}
          >
            <span>On-Device Personalization Only</span>
            <small>Adapts your feed locally on this phone without uploading training signals</small>
          </button>

          <button
            type="button"
            className="consent-btn quiet"
            disabled={busy}
            onClick={() => void choose(false, false)}
          >
            <span>No Tracking — Standard Campus Feed</span>
            <small>Ranks purely by freshness, campus relevance, and general discussion</small>
          </button>
        </div>

        <p className="consent-foot">
          <Lock size={11} style={{ verticalAlign: '-1px', marginRight: 4 }} />
          You can turn training off or delete all collected signals anytime in <strong>Settings → Data</strong>.
        </p>
      </div>
    </div>
  )
}
