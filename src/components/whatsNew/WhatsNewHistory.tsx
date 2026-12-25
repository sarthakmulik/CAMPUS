import { useEffect } from 'react'
import { ArrowLeft, CheckCircle2, Play, Sparkles, X } from 'lucide-react'
import {
  getEligibleHighlights,
  getEligibleTourSteps,
  WHATS_NEW_RELEASES,
  type TourEligibilityContext,
  type WhatsNewRelease,
} from '../../lib/whatsNewReleases'
import { readWhatsNewState } from '../../lib/whatsNew'

export interface WhatsNewHistoryProps {
  userId?: string | null
  eligibility: TourEligibilityContext
  versionBadge?: string
  onStartTour: (release: WhatsNewRelease) => void
  onClose: () => void
}

export function WhatsNewHistory({
  userId,
  eligibility,
  versionBadge,
  onStartTour,
  onClose,
}: WhatsNewHistoryProps) {
  const persisted = readWhatsNewState(userId)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div
      className="wn-history-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="wn-history-title"
    >
      <div className="wn-history-sheet">
        <header className="wn-history-head">
          <button
            type="button"
            className="icon-button"
            aria-label="Back to Settings"
            onClick={onClose}
          >
            <ArrowLeft size={19} />
          </button>
          <div>
            <h1 id="wn-history-title">What&apos;s New in CAMPUS</h1>
            <small>{versionBadge ? `Active version: ${versionBadge}` : 'Release announcements & tours'}</small>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="Close What's New"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>

        <div className="wn-history-body">
          {WHATS_NEW_RELEASES.map(release => {
            const record = persisted.releases[release.releaseId]
            const highlights = getEligibleHighlights(release, eligibility)
            const steps = getEligibleTourSteps(release, eligibility)
            const statusLabel =
              record?.status === 'completed'
                ? 'Tour completed'
                : record?.status === 'skipped'
                  ? 'Tour skipped'
                  : record?.status === 'postponed'
                    ? 'Postponed'
                    : 'Ready to explore'

            return (
              <article key={release.releaseId} className="wn-history-card">
                <div className="wn-history-card-top">
                  <span className="wn-history-badge">
                    <Sparkles size={13} />
                    <span>{release.versionLabel}</span>
                  </span>
                  <span className={`wn-history-status status-${record?.status ?? 'unseen'}`}>
                    {record?.status === 'completed' && <CheckCircle2 size={12} />}
                    <span>{statusLabel}</span>
                  </span>
                </div>

                <h2>{release.headline}</h2>
                <p className="wn-history-sub">{release.subtitle}</p>

                <ul className="wn-history-features">
                  {highlights.map(item => (
                    <li key={item.id}>
                      <b>{item.title}</b>
                      <span>{item.summary}</span>
                    </li>
                  ))}
                </ul>

                {steps.length > 0 && (
                  <button
                    type="button"
                    className="wn-history-replay"
                    onClick={() => onStartTour(release)}
                  >
                    <Play size={14} />
                    <span>{record?.status === 'completed' ? 'Replay Interactive Tour' : 'Start Interactive Tour'}</span>
                  </button>
                )}
              </article>
            )
          })}
        </div>
      </div>
    </div>
  )
}
