import type { ReactNode } from 'react'

export function ImposterCountdownRing({
  remainingMs,
  totalSec,
}: {
  remainingMs: number
  totalSec: number
}) {
  const safeTotalMs = Math.max(1000, totalSec * 1000)
  const fraction = Math.max(0, Math.min(1, remainingMs / safeTotalMs))
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000))
  const radius = 19
  const circumference = 2 * Math.PI * radius
  const dashOffset = circumference * (1 - fraction)
  const tone = seconds <= 7 && seconds > 0 ? 'urgent' : seconds <= 12 && seconds > 0 ? 'warn' : 'calm'

  return (
    <div
      className={`imp-timer-dial ${tone}`}
      role="timer"
      aria-live="polite"
      aria-label={`${seconds} seconds remaining`}
    >
      <svg viewBox="0 0 46 46" className="imp-timer-svg" aria-hidden="true">
        <circle cx="23" cy="23" r={radius} className="imp-timer-track" />
        <circle
          cx="23"
          cy="23"
          r={radius}
          className="imp-timer-progress"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
        />
      </svg>
      <span className="imp-timer-digits">{seconds}</span>
    </div>
  )
}

export function ImposterCountdownFuse({
  remainingMs,
  totalSec,
}: {
  remainingMs: number
  totalSec: number
}) {
  const safeTotalMs = Math.max(1000, totalSec * 1000)
  const pct = Math.max(0, Math.min(100, (remainingMs / safeTotalMs) * 100))
  const seconds = Math.max(0, Math.ceil(remainingMs / 1000))
  const tone = seconds <= 7 && seconds > 0 ? 'urgent' : seconds <= 12 && seconds > 0 ? 'warn' : 'calm'

  return (
    <div className={`imp-fuse-track ${tone}`} aria-hidden="true">
      <div className="imp-fuse-fill" style={{ width: `${pct}%` }} />
    </div>
  )
}

export function ImposterStatusTag({
  tone,
  children,
}: {
  tone: 'indigo' | 'teal' | 'crimson' | 'amber' | 'slate'
  children: ReactNode
}) {
  return <span className={`imp-status-tag ${tone}`}>{children}</span>
}
