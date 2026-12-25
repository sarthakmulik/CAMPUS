import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useOverlayBackGuard } from '../../lib/navHistory'
import {
  resolveInstalledAndroidVersion,
  type InstalledAndroidVersion,
} from '../../platform/appUpdater'
import {
  buildTourEligibilityContext,
  evaluateWhatsNewAutoTrigger,
  markReleaseCompleted,
  markReleaseInProgress,
  markReleasePostponed,
  markReleaseSkipped,
  resolveActiveRuntimeIdentity,
  WHATS_NEW_SESSION_DISMISS_KEY,
} from '../../lib/whatsNew'
import {
  getEligibleHighlights,
  getEligibleTourSteps,
  getLatestWhatsNewRelease,
  type WhatsNewRelease,
} from '../../lib/whatsNewReleases'
import { FeatureTour } from './FeatureTour'
import { WhatsNewHistory } from './WhatsNewHistory'
import { WhatsNewWelcome } from './WhatsNewWelcome'

type ManagerStage =
  | { kind: 'idle' }
  | { kind: 'welcome'; release: WhatsNewRelease }
  | { kind: 'tour'; release: WhatsNewRelease; initialStepIndex: number; resumed: boolean; manual: boolean }
  | { kind: 'history' }

export interface WhatsNewManagerProps {
  ready: boolean
  isBlockedUi: boolean
  isAuthenticated: boolean
  configured: boolean
  userId?: string | null
  userCreatedAt?: string | null
  onNavigateModule: (navTarget: string) => void
  onTourActiveChange?: (active: boolean) => void
  onManualOpenCloseSettings?: () => void
}

function readSessionDismissed(): boolean {
  try {
    return typeof window !== 'undefined' && window.sessionStorage?.getItem(WHATS_NEW_SESSION_DISMISS_KEY) === '1'
  } catch {
    return false
  }
}

function writeSessionDismissed(): void {
  try {
    if (typeof window !== 'undefined') {
      window.sessionStorage?.setItem(WHATS_NEW_SESSION_DISMISS_KEY, '1')
    }
  } catch {
    /* ignore storage limits */
  }
}

export function WhatsNewManager({
  ready,
  isBlockedUi,
  isAuthenticated,
  configured,
  userId,
  userCreatedAt,
  onNavigateModule,
  onTourActiveChange,
  onManualOpenCloseSettings,
}: WhatsNewManagerProps) {
  const [androidVersion, setAndroidVersion] = useState<InstalledAndroidVersion | null>(null)
  const [runtimeResolved, setRuntimeResolved] = useState(false)
  const [stage, setStage] = useState<ManagerStage>({ kind: 'idle' })
  const evaluatedScopeRef = useRef<string | null>(null)

  useEffect(() => {
    let alive = true
    void resolveInstalledAndroidVersion()
      .then(info => {
        if (!alive) return
        setAndroidVersion(info)
        setRuntimeResolved(true)
      })
      .catch(() => {
        if (!alive) return
        setRuntimeResolved(true)
      })
    return () => { alive = false }
  }, [])

  const runtime = useMemo(
    () => resolveActiveRuntimeIdentity({ androidVersion }),
    [androidVersion],
  )

  const eligibility = useMemo(
    () => buildTourEligibilityContext({ isAuthenticated, configured }),
    [isAuthenticated, configured],
  )

  useEffect(() => {
    onTourActiveChange?.(stage.kind === 'tour')
  }, [stage.kind, onTourActiveChange])

  // Yield immediately if a higher-priority modal (APK update, consent, auth, active match) opens after boot
  useEffect(() => {
    if (isBlockedUi && stage.kind === 'welcome') {
      setStage({ kind: 'idle' })
      evaluatedScopeRef.current = null
    }
  }, [isBlockedUi, stage.kind])

  // Auto-evaluate release eligibility once per active scope/runtime when shell is ready & unobstructed
  useEffect(() => {
    if (!ready || !runtimeResolved || isBlockedUi || stage.kind !== 'idle') return
    const evalKey = `${userId || 'guest'}:${runtime.runtimeBundleKey}`
    if (evaluatedScopeRef.current === evalKey) return
    evaluatedScopeRef.current = evalKey

    const decision = evaluateWhatsNewAutoTrigger({
      runtime,
      userId,
      userCreatedAt,
      isBlockedUi,
      sessionDismissed: readSessionDismissed(),
    })

    if (decision.kind === 'welcome') {
      const release = decision.release
      const highlights = getEligibleHighlights(release, eligibility)
      if (highlights.length === 0) {
        markReleaseCompleted({ releaseId: release.releaseId, runtime, userId })
        return
      }
      setStage({ kind: 'welcome', release })
    } else if (decision.kind === 'resume_tour') {
      const steps = getEligibleTourSteps(decision.release, eligibility)
      if (steps.length === 0) {
        markReleaseCompleted({ releaseId: decision.release.releaseId, runtime, userId })
        return
      }
      const matchedIdx = decision.stepId
        ? steps.findIndex(s => s.id === decision.stepId)
        : -1
      const resumeIdx = matchedIdx >= 0
        ? matchedIdx
        : Math.min(Math.max(0, decision.stepIndex), steps.length - 1)
      setStage({
        kind: 'tour',
        release: decision.release,
        initialStepIndex: resumeIdx,
        resumed: true,
        manual: false,
      })
    }
  }, [ready, runtimeResolved, isBlockedUi, stage.kind, runtime, userId, userCreatedAt, eligibility])

  // Settings -> What's New manual opener
  useEffect(() => {
    const onOpenHistory = () => {
      setStage({ kind: 'history' })
    }
    window.addEventListener('campus:open-whats-new', onOpenHistory)
    return () => window.removeEventListener('campus:open-whats-new', onOpenHistory)
  }, [])

  const handleMaybeLater = useCallback(() => {
    writeSessionDismissed()
    if (stage.kind === 'welcome') {
      markReleasePostponed({
        releaseId: stage.release.releaseId,
        runtime,
        userId,
      })
    }
    setStage({ kind: 'idle' })
  }, [stage, runtime, userId])

  const handleExploreFromWelcome = useCallback(() => {
    if (stage.kind !== 'welcome') return
    const release = stage.release
    const steps = getEligibleTourSteps(release, eligibility)
    if (steps.length === 0) {
      markReleaseCompleted({ releaseId: release.releaseId, runtime, userId })
      setStage({ kind: 'idle' })
      return
    }
    markReleaseInProgress({
      releaseId: release.releaseId,
      runtime,
      stepId: steps[0].id,
      stepIndex: 0,
      userId,
    })
    setStage({
      kind: 'tour',
      release,
      initialStepIndex: 0,
      resumed: false,
      manual: false,
    })
  }, [stage, eligibility, runtime, userId])

  const handleTourStepChange = useCallback(
    (stepId: string, stepIndex: number) => {
      if (stage.kind !== 'tour' || stage.manual) return
      markReleaseInProgress({
        releaseId: stage.release.releaseId,
        runtime,
        stepId,
        stepIndex,
        userId,
      })
    },
    [stage, runtime, userId],
  )

  const handleTourComplete = useCallback(() => {
    if (stage.kind !== 'tour') return
    if (!stage.manual) {
      markReleaseCompleted({
        releaseId: stage.release.releaseId,
        runtime,
        userId,
      })
    }
    setStage({ kind: 'idle' })
    onNavigateModule('Home')
  }, [stage, runtime, userId, onNavigateModule])

  const handleTourSkip = useCallback(() => {
    if (stage.kind !== 'tour') return
    if (!stage.manual) {
      markReleaseSkipped({
        releaseId: stage.release.releaseId,
        runtime,
        userId,
      })
    }
    setStage({ kind: 'idle' })
    onNavigateModule('Home')
  }, [stage, runtime, userId, onNavigateModule])

  const handleStartManualTour = useCallback(
    (release: WhatsNewRelease) => {
      onManualOpenCloseSettings?.()
      const steps = getEligibleTourSteps(release, eligibility)
      if (steps.length === 0) {
        setStage({ kind: 'welcome', release })
        return
      }
      setStage({
        kind: 'tour',
        release,
        initialStepIndex: 0,
        resumed: false,
        manual: true,
      })
    },
    [eligibility, onManualOpenCloseSettings],
  )

  const handleCloseHistory = useCallback(() => {
    setStage({ kind: 'idle' })
  }, [])

  // Android / browser hardware Back button integration
  useOverlayBackGuard(stage.kind === 'welcome', handleMaybeLater)
  useOverlayBackGuard(stage.kind === 'tour', handleTourSkip)
  useOverlayBackGuard(stage.kind === 'history', handleCloseHistory)

  if (stage.kind === 'idle') return null

  const versionBadge = runtime.effectiveVersionLabel
    ? `v${runtime.effectiveVersionLabel.replace(/^v/i, '')}`
    : getLatestWhatsNewRelease().versionLabel

  if (stage.kind === 'welcome') {
    const highlights = getEligibleHighlights(stage.release, eligibility)
    const steps = getEligibleTourSteps(stage.release, eligibility)
    return (
      <WhatsNewWelcome
        release={stage.release}
        highlights={highlights}
        versionBadge={versionBadge}
        hasTourSteps={steps.length > 0}
        onExplore={handleExploreFromWelcome}
        onMaybeLater={handleMaybeLater}
      />
    )
  }

  if (stage.kind === 'tour') {
    const steps = getEligibleTourSteps(stage.release, eligibility)
    return (
      <FeatureTour
        steps={steps}
        initialStepIndex={stage.initialStepIndex}
        resumed={stage.resumed}
        onNavigateModule={onNavigateModule}
        onStepChange={handleTourStepChange}
        onComplete={handleTourComplete}
        onSkip={handleTourSkip}
      />
    )
  }

  return (
    <WhatsNewHistory
      userId={userId}
      eligibility={eligibility}
      versionBadge={versionBadge}
      onStartTour={handleStartManualTour}
      onClose={handleCloseHistory}
    />
  )
}
