import { useCallback, useEffect, useState } from 'react'
import { CheckCircle2, Sparkles } from 'lucide-react'
import { readAppPreferences } from '../../lib/appPreferences'
import type { WhatsNewTourStep } from '../../lib/whatsNewReleases'
import { FeatureTooltip } from './FeatureTooltip'
import { SpotlightOverlay, type SpotlightRect } from './SpotlightOverlay'

export interface FeatureTourProps {
  steps: WhatsNewTourStep[]
  initialStepIndex?: number
  resumed?: boolean
  onNavigateModule: (navTarget: string) => void
  onStepChange?: (stepId: string, stepIndex: number) => void
  onComplete: () => void
  onSkip: () => void
}

function prefersCalmMotion(): boolean {
  if (typeof window === 'undefined') return true
  if (readAppPreferences().reduceMotion) return true
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

function findTargetElement(step: WhatsNewTourStep): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const primary = document.querySelector<HTMLElement>(step.targetSelector)
  if (primary) {
    const r = primary.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) return primary
  }
  if (step.fallbackSelector) {
    const fallback = document.querySelector<HTMLElement>(step.fallbackSelector)
    if (fallback) {
      const r = fallback.getBoundingClientRect()
      if (r.width > 0 && r.height > 0) return fallback
    }
  }
  return null
}

function readRect(el: HTMLElement): SpotlightRect | null {
  const r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return null
  return {
    top: r.top,
    left: r.left,
    width: r.width,
    height: r.height,
  }
}

export function FeatureTour({
  steps,
  initialStepIndex = 0,
  resumed = false,
  onNavigateModule,
  onStepChange,
  onComplete,
  onSkip,
}: FeatureTourProps) {
  const safeInitial = Math.min(Math.max(0, initialStepIndex), Math.max(0, steps.length - 1))
  const [stepIndex, setStepIndex] = useState(safeInitial)
  const [celebrating, setCelebrating] = useState(false)
  const [targetRect, setTargetRect] = useState<SpotlightRect | null>(null)

  const currentStep = steps[stepIndex] ?? null

  useEffect(() => {
    if (steps.length === 0) {
      onComplete()
    }
  }, [steps.length, onComplete])

  const measureAndTrack = useCallback((el: HTMLElement | null) => {
    if (!el) {
      setTargetRect(null)
      return
    }
    const r = el.getBoundingClientRect()
    const vh = window.innerHeight || 844
    const needsScroll = r.top < 70 || r.bottom > vh - 110
    if (needsScroll) {
      el.scrollIntoView({
        behavior: prefersCalmMotion() ? 'auto' : 'smooth',
        block: 'center',
        inline: 'nearest',
      })
    }
    setTargetRect(readRect(el))
  }, [])

  useEffect(() => {
    if (!currentStep || celebrating) return
    onNavigateModule(currentStep.navTarget)
    onStepChange?.(currentStep.id, stepIndex)

    let cancelled = false
    let activeEl: HTMLElement | null = null
    let resizeObs: ResizeObserver | null = null
    let domObs: MutationObserver | null = null
    let settleTimer: number | null = null
    let deadlineTimer: number | null = null

    const attachObservers = (el: HTMLElement) => {
      activeEl = el
      measureAndTrack(el)
      window.clearTimeout(settleTimer ?? undefined)
      settleTimer = window.setTimeout(() => {
        if (!cancelled && activeEl) setTargetRect(readRect(activeEl))
      }, 280)
      if (typeof ResizeObserver !== 'undefined') {
        resizeObs = new ResizeObserver(() => {
          if (!cancelled && activeEl) setTargetRect(readRect(activeEl))
        })
        resizeObs.observe(el)
      }
    }

    const tryAttach = () => {
      if (cancelled) return false
      const found = findTargetElement(currentStep)
      if (found) {
        domObs?.disconnect()
        attachObservers(found)
        return true
      }
      return false
    }

    if (!tryAttach()) {
      setTargetRect(null)
      if (typeof MutationObserver !== 'undefined') {
        domObs = new MutationObserver(() => {
          tryAttach()
        })
        domObs.observe(document.body, { childList: true, subtree: true })
      }
      deadlineTimer = window.setTimeout(() => {
        domObs?.disconnect()
      }, 1800)
    }

    const onViewportChange = () => {
      if (!cancelled && activeEl) setTargetRect(readRect(activeEl))
    }

    window.addEventListener('resize', onViewportChange)
    window.addEventListener('scroll', onViewportChange, true)

    return () => {
      cancelled = true
      window.clearTimeout(settleTimer ?? undefined)
      window.clearTimeout(deadlineTimer ?? undefined)
      resizeObs?.disconnect()
      domObs?.disconnect()
      window.removeEventListener('resize', onViewportChange)
      window.removeEventListener('scroll', onViewportChange, true)
    }
  }, [currentStep, stepIndex, celebrating, onNavigateModule, onStepChange, measureAndTrack])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        if (celebrating) onComplete()
        else onSkip()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [celebrating, onComplete, onSkip])

  if (!currentStep) return null

  if (celebrating) {
    return (
      <div className="wn-celebrate-backdrop" role="dialog" aria-modal="true" aria-labelledby="wn-celebrate-title">
        <div className="wn-celebrate-card">
          <div className="wn-celebrate-icon" aria-hidden="true">
            <CheckCircle2 size={34} />
            <Sparkles size={16} className="wn-celebrate-spark" />
          </div>
          <h2 id="wn-celebrate-title">You&apos;re ready to explore</h2>
          <p>
            You can revisit this tour anytime under <b>Profile → Settings → What&apos;s New</b>.
          </p>
          <button type="button" className="wn-primary-cta" onClick={onComplete}>
            Start Using CAMPUS
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="wn-tour-root">
      <SpotlightOverlay targetRect={targetRect} />
      <FeatureTooltip
        step={currentStep}
        currentIndex={stepIndex}
        totalSteps={steps.length}
        targetRect={targetRect}
        resumed={resumed}
        onBack={() => setStepIndex(i => Math.max(0, i - 1))}
        onNext={() => {
          if (stepIndex >= steps.length - 1) {
            setCelebrating(true)
          } else {
            setStepIndex(i => Math.min(steps.length - 1, i + 1))
          }
        }}
        onSkip={onSkip}
      />
    </div>
  )
}
