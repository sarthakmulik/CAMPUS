import type { TdSpinPlan } from '../types'
import { easeOutQuart, normalizeAngleDeg } from './bottleGeometry'

export type BottleSpinDriverOptions = {
  fromAngle: number
  spin: Pick<TdSpinPlan, 'targetAngleDeg' | 'durationMs' | 'initialProgress' | 'targetSeatIndex'>
  playerCount: number
  prefersReducedMotion: boolean
  onFrameAngle: (angleDeg: number) => void
  onSectorCross?: (seatIndex: number, overallProgress: number) => void
  onComplete: (finalAngleDeg: number, targetSeatIndex: number) => void
  now?: () => number
  requestFrame?: (cb: (timestamp: number) => void) => number
  cancelFrame?: (id: number) => void
  subscribePause?: (cb: () => void) => () => void
  subscribeResume?: (cb: () => void) => () => void
}

/**
 * Pure requestAnimationFrame spin driver shared by BottleArenaCanvas and tests.
 * Keeps frame updates free of React state, supports pause/resume elapsed
 * compensation, avoids duplicate RAF scheduling, and guarantees cancellation.
 */
export function startBottleSpinDriver(opts: BottleSpinDriverOptions): () => void {
  const getNow = opts.now ?? (() => performance.now())
  const reqFrame = opts.requestFrame ?? (cb => window.requestAnimationFrame(cb))
  const canFrame = opts.cancelFrame ?? (id => window.cancelAnimationFrame(id))
  const subPause = opts.subscribePause ?? (() => () => {})
  const subResume = opts.subscribeResume ?? (() => () => {})

  const { fromAngle, spin, playerCount, prefersReducedMotion } = opts
  const toAngle = spin.targetAngleDeg
  const startProgress = Math.max(0, Math.min(0.95, spin.initialProgress ?? 0))
  const animTargetAngle = prefersReducedMotion
    ? fromAngle + normalizeAngleDeg(toAngle - fromAngle)
    : toAngle
  const remainingDuration = prefersReducedMotion
    ? 220
    : Math.max(250, spin.durationMs * (1 - startProgress))
  const startPerf = getNow()

  let rafId = 0
  let lastSectorTick = -1
  let finished = false
  let disposed = false
  let paused = false
  let pausedAt = 0
  let pausedOffsetMs = 0

  const cancelPendingFrame = () => {
    if (rafId !== 0) {
      canFrame(rafId)
      rafId = 0
    }
  }

  const scheduleNextFrame = () => {
    if (disposed || paused || finished || rafId !== 0) return
    rafId = reqFrame(tick)
  }

  const tick = (frameNow: number) => {
    rafId = 0
    if (disposed || paused || finished) return

    const elapsed = Math.max(0, frameNow - startPerf - pausedOffsetMs)
    const localProgress = Math.min(1, elapsed / remainingDuration)
    const overallProgress = prefersReducedMotion
      ? localProgress
      : startProgress + (1 - startProgress) * localProgress
    const eased = easeOutQuart(overallProgress)
    const current = fromAngle + (animTargetAngle - fromAngle) * eased
    opts.onFrameAngle(current)

    if (!prefersReducedMotion && opts.onSectorCross) {
      const seats = Math.max(2, playerCount)
      const sectorSpan = 360 / seats
      const normalized = normalizeAngleDeg(current + sectorSpan / 2)
      const seatIdx = Math.floor(normalized / sectorSpan) % Math.max(1, playerCount)
      if (seatIdx !== lastSectorTick && overallProgress < 0.96) {
        lastSectorTick = seatIdx
        opts.onSectorCross(seatIdx, overallProgress)
      }
    }

    if (localProgress < 1) {
      scheduleNextFrame()
    } else if (!finished) {
      finished = true
      cancelPendingFrame()
      opts.onFrameAngle(toAngle)
      opts.onComplete(toAngle, spin.targetSeatIndex)
    }
  }

  const unsubPause = subPause(() => {
    if (disposed || paused || finished) return
    paused = true
    pausedAt = getNow()
    cancelPendingFrame()
  })

  const unsubResume = subResume(() => {
    if (disposed || !paused || finished) return
    pausedOffsetMs += Math.max(0, getNow() - pausedAt)
    paused = false
    scheduleNextFrame()
  })

  scheduleNextFrame()

  return () => {
    disposed = true
    unsubPause()
    unsubResume()
    cancelPendingFrame()
  }
}
