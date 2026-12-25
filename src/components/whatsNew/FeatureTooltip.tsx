import { Info, Sparkles } from 'lucide-react'
import type { WhatsNewTourStep } from '../../lib/whatsNewReleases'
import type { SpotlightRect } from './SpotlightOverlay'
import { TourProgress } from './TourProgress'

export interface FeatureTooltipProps {
  step: WhatsNewTourStep
  currentIndex: number
  totalSteps: number
  targetRect: SpotlightRect | null
  resumed?: boolean
  onBack: () => void
  onNext: () => void
  onSkip: () => void
}

export function computeTooltipPlacement(opts: {
  targetRect: SpotlightRect | null
  viewportWidth: number
  viewportHeight: number
  safeTopInset?: number
  safeBottomInset?: number
}): {
  mode: 'anchored' | 'centered'
  top?: number
  bottom?: number
  left: number
  width: number
  arrowSide: 'top' | 'bottom' | 'none'
  arrowOffset: number
} {
  const { targetRect, viewportWidth, viewportHeight } = opts
  const safeTop = opts.safeTopInset ?? (viewportWidth <= 650 ? 60 : 18)
  const safeBottom = opts.safeBottomInset ?? (viewportWidth <= 650 ? 74 : 20)
  const margin = viewportWidth <= 420 ? 12 : 16
  const width = Math.min(390, Math.max(248, viewportWidth - margin * 2))

  if (!targetRect || viewportHeight < 430) {
    return {
      mode: 'centered',
      left: Math.round((viewportWidth - width) / 2),
      width,
      arrowSide: 'none',
      arrowOffset: Math.round(width / 2),
    }
  }

  const estimatedCardHeight = 235
  const spaceBelow = viewportHeight - safeBottom - (targetRect.top + targetRect.height)
  const spaceAbove = targetRect.top - safeTop

  const targetCenterX = targetRect.left + targetRect.width / 2
  const rawLeft = targetCenterX - width / 2
  const left = Math.round(Math.max(margin, Math.min(viewportWidth - width - margin, rawLeft)))
  const arrowOffset = Math.round(Math.max(24, Math.min(width - 24, targetCenterX - left)))

  if (spaceBelow >= estimatedCardHeight || spaceBelow >= spaceAbove) {
    const top = Math.min(
      viewportHeight - safeBottom - estimatedCardHeight,
      Math.max(safeTop + 10, targetRect.top + targetRect.height + 14),
    )
    if (top < targetRect.top + targetRect.height + 4 && spaceAbove < estimatedCardHeight) {
      return { mode: 'centered', left, width, arrowSide: 'none', arrowOffset }
    }
    return {
      mode: 'anchored',
      top: Math.round(top),
      left,
      width,
      arrowSide: 'top',
      arrowOffset,
    }
  }

  const bottom = Math.max(safeBottom + 12, viewportHeight - targetRect.top + 14)
  return {
    mode: 'anchored',
    bottom: Math.round(bottom),
    left,
    width,
    arrowSide: 'bottom',
    arrowOffset,
  }
}

function readCssPxVar(name: string): number {
  if (typeof window === 'undefined' || typeof document === 'undefined') return 0
  try {
    const raw = window.getComputedStyle(document.documentElement).getPropertyValue(name)
    const parsed = parseFloat(raw)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  } catch {
    return 0
  }
}

export function FeatureTooltip({
  step,
  currentIndex,
  totalSteps,
  targetRect,
  resumed = false,
  onBack,
  onNext,
  onSkip,
}: FeatureTooltipProps) {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 390
  const vh = typeof window !== 'undefined' ? window.innerHeight : 844
  const nativeTop = readCssPxVar('--safe-inset-top')
  const nativeBottom = readCssPxVar('--safe-inset-bottom')

  const layout = computeTooltipPlacement({
    targetRect,
    viewportWidth: vw,
    viewportHeight: vh,
    safeTopInset: (vw <= 650 ? 60 : 18) + nativeTop,
    safeBottomInset: (vw <= 650 ? 74 : 20) + nativeBottom,
  })

  const style: React.CSSProperties = {
    width: `${layout.width}px`,
    left: `${layout.left}px`,
    ...(layout.mode === 'anchored'
      ? layout.top !== undefined
        ? { top: `${layout.top}px` }
        : { bottom: `${layout.bottom}px` }
      : {}),
  }

  return (
    <div
      className={`wn-tooltip${layout.mode === 'centered' ? ' is-centered' : ''}`}
      style={style}
      role="dialog"
      aria-modal="true"
      aria-labelledby="wn-step-title"
    >
      {layout.arrowSide !== 'none' && (
        <span
          className={`wn-tooltip-arrow arrow-${layout.arrowSide}`}
          style={{ left: `${layout.arrowOffset}px` }}
          aria-hidden="true"
        />
      )}

      <div className="wn-tooltip-badge-row">
        <span className="wn-tooltip-module">
          <Sparkles size={13} />
          <span>{step.navTarget}</span>
        </span>
        {resumed && currentIndex > 0 && (
          <span className="wn-resumed-pill">Resumed</span>
        )}
      </div>

      <h2 id="wn-step-title" className="wn-tooltip-title">
        {step.title}
      </h2>
      <p className="wn-tooltip-desc">{step.description}</p>

      {step.honestNote && (
        <div className="wn-tooltip-note" role="note">
          <Info size={14} />
          <span>{step.honestNote}</span>
        </div>
      )}

      <TourProgress
        currentIndex={currentIndex}
        totalSteps={totalSteps}
        canGoBack={currentIndex > 0}
        isLastStep={currentIndex >= totalSteps - 1}
        onBack={onBack}
        onNext={onNext}
        onSkip={onSkip}
      />
    </div>
  )
}
