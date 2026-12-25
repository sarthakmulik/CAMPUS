import {
  ArrowRight,
  Bell,
  BriefcaseBusiness,
  Building2,
  CalendarDays,
  CircleDollarSign,
  Sparkles,
  Users,
  X,
} from 'lucide-react'
import { useEffect, type CSSProperties } from 'react'
import type {
  WhatsNewHighlight,
  WhatsNewIconKey,
  WhatsNewRelease,
} from '../../lib/whatsNewReleases'

function FeatureIcon({ icon }: { icon: WhatsNewIconKey }) {
  switch (icon) {
    case 'marketplace':
      return <CircleDollarSign size={18} />
    case 'workspaces':
      return <Building2 size={18} />
    case 'events':
      return <CalendarDays size={18} />
    case 'careers':
      return <BriefcaseBusiness size={18} />
    case 'notifications':
      return <Bell size={18} />
    case 'communities':
    default:
      return <Users size={18} />
  }
}

export interface WhatsNewWelcomeProps {
  release: WhatsNewRelease
  highlights: WhatsNewHighlight[]
  versionBadge?: string
  hasTourSteps: boolean
  onExplore: () => void
  onMaybeLater: () => void
}

export function WhatsNewWelcome({
  release,
  highlights,
  versionBadge,
  hasTourSteps,
  onExplore,
  onMaybeLater,
}: WhatsNewWelcomeProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onMaybeLater()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onMaybeLater])

  return (
    <div
      className="wn-welcome-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="wn-welcome-title"
    >
      <div className="wn-welcome-aura" aria-hidden="true" />
      <div className="wn-welcome-sheet">
        <div className="wn-welcome-topbar">
          <div className="wn-brand-pill">
            <span className="wn-brand-dot" aria-hidden="true">C</span>
            <span>{release.badge}</span>
            <span className="wn-version-tag">{versionBadge || release.versionLabel}</span>
          </div>
          <button
            type="button"
            className="wn-close-btn"
            aria-label="Maybe Later"
            onClick={onMaybeLater}
          >
            <X size={18} />
          </button>
        </div>

        <div className="wn-welcome-scroll">
          <header className="wn-hero">
            <div className="wn-hero-emblem" aria-hidden="true">
              <Sparkles size={26} />
            </div>
            <p className="wn-eyebrow">{release.publishedLabel}</p>
            <h1 id="wn-welcome-title" className="wn-headline">
              {release.headline}
            </h1>
            <p className="wn-subtitle">{release.subtitle}</p>
          </header>

          <ul className="wn-highlight-grid" aria-label="Included updates">
            {highlights.map((item, idx) => (
              <li
                key={item.id}
                className={`wn-highlight-card accent-${item.accent}`}
                style={{ '--wn-i': idx } as CSSProperties}
              >
                <span className="wn-highlight-icon" aria-hidden="true">
                  <FeatureIcon icon={item.icon} />
                </span>
                <div className="wn-highlight-copy">
                  <div className="wn-highlight-head">
                    <b>{item.title}</b>
                    {item.badge && <span className="wn-highlight-badge">{item.badge}</span>}
                  </div>
                  <p>{item.summary}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>

        <footer className="wn-welcome-actions">
          <button
            type="button"
            className="wn-primary-cta"
            onClick={onExplore}
          >
            <span>{hasTourSteps ? release.primaryCta : 'Got It'}</span>
            <ArrowRight size={17} />
          </button>
          <button
            type="button"
            className="wn-secondary-cta"
            onClick={onMaybeLater}
          >
            {release.secondaryCta}
          </button>
        </footer>
      </div>
    </div>
  )
}
