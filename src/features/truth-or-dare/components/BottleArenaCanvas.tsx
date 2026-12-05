import { useEffect, useMemo, useRef, useState } from 'react'
import { playBottleTick, playBottleWhoosh } from '../audio/tdSoundEngine'
import { gameHaptic } from '../../../platform/haptics'
import type { TdPlayer, TdSpinPlan } from '../types'
import { easeOutQuart, normalizeAngleDeg, seatCoordinates } from '../utils/bottleGeometry'
import PlayerAvatar from './PlayerAvatar'

type Props = {
  players: TdPlayer[]
  currentSpinnerId: string | null
  lastSelectedPlayerId: string | null
  disconnectedPlayerIds?: Set<string>
  restingAngleDeg: number
  pendingSpin: TdSpinPlan | null
  canTapBottle?: boolean
  onBottleTap?: () => void
  onSpinComplete: () => void
}

/**
 * Circular wooden party table surrounded by 2-12 seated players with an interactive,
 * physically eased emerald glass bottle whose neck aligns strictly to 0 deg clockwise.
 */
export default function BottleArenaCanvas({
  players,
  currentSpinnerId,
  lastSelectedPlayerId,
  disconnectedPlayerIds,
  restingAngleDeg,
  pendingSpin,
  canTapBottle = true,
  onBottleTap,
  onSpinComplete,
}: Props) {
  const [displayAngle, setDisplayAngle] = useState<number>(restingAngleDeg)
  const [sweptSeatIdx, setSweptSeatIdx] = useState<number | null>(null)
  const completedCallbackRef = useRef(onSpinComplete)
  completedCallbackRef.current = onSpinComplete

  // Slightly widen orbital ring at 9-12 players so circular avatars stay crisp & separate
  const radiusPct = players.length >= 10 ? 40.5 : players.length >= 7 ? 39 : 37.5
  const seats = useMemo(() => seatCoordinates(players.length, radiusPct), [players.length, radiusPct])

  useEffect(() => {
    if (!pendingSpin) {
      setDisplayAngle(restingAngleDeg)
      setSweptSeatIdx(null)
      return
    }

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)

    const fromAngle = restingAngleDeg
    const toAngle = pendingSpin.targetAngleDeg
    const startProgress = Math.max(0, Math.min(0.95, pendingSpin.initialProgress ?? 0))
    const animTargetAngle = prefersReducedMotion
      ? fromAngle + normalizeAngleDeg(toAngle - fromAngle)
      : toAngle
    const remainingDuration = prefersReducedMotion
      ? 220
      : Math.max(250, pendingSpin.durationMs * (1 - startProgress))
    const startPerf = performance.now()
    let rafId = 0
    let lastSectorTick = -1
    let finished = false

    playBottleWhoosh()
    gameHaptic('tap')

    const tick = (now: number) => {
      const elapsed = now - startPerf
      const localProgress = Math.min(1, elapsed / remainingDuration)
      const overallProgress = prefersReducedMotion
        ? localProgress
        : startProgress + (1 - startProgress) * localProgress
      const eased = easeOutQuart(overallProgress)
      const current = fromAngle + (animTargetAngle - fromAngle) * eased
      setDisplayAngle(current)

      // Compute sector nearest bottle neck for subtle tick SFX + rim highlight
      if (!prefersReducedMotion) {
        const sectorSpan = 360 / Math.max(2, players.length)
        const normalized = normalizeAngleDeg(current + sectorSpan / 2)
        const seatIdx = Math.floor(normalized / sectorSpan) % Math.max(1, players.length)
        if (seatIdx !== lastSectorTick && overallProgress < 0.96) {
          lastSectorTick = seatIdx
          setSweptSeatIdx(seatIdx)
          playBottleTick(1.15 - overallProgress * 0.4)
        }
      }

      if (localProgress < 1) {
        rafId = window.requestAnimationFrame(tick)
      } else if (!finished) {
        finished = true
        setDisplayAngle(toAngle)
        setSweptSeatIdx(pendingSpin.targetSeatIndex)
        gameHaptic('capture')
        completedCallbackRef.current()
      }
    }

    rafId = window.requestAnimationFrame(tick)
    return () => {
      window.cancelAnimationFrame(rafId)
    }
  }, [pendingSpin, restingAngleDeg, players.length])

  const isSpinning = Boolean(pendingSpin)
  const seatSize = players.length >= 10 ? 'xs' : players.length >= 7 ? 'sm' : 'md'

  return (
    <div className="td-arena-stage" data-seats={players.length >= 9 ? 'dense' : 'normal'}>
      <div className="td-table-outer" role="region" aria-label="Spinning bottle table">
        <div className="td-table-wood">
          <div className="td-table-ring" />
          <div className="td-table-center-glow" />

          {players.map((player, idx) => {
            const pos = seats[idx]
            const isSpinner = player.id === currentSpinnerId
            const isPrevSelected =
              players.length >= 3 && !isSpinner && player.id === lastSelectedPlayerId
            const isDisconnected = Boolean(disconnectedPlayerIds?.has(player.id))
            const isSwept = isSpinning && sweptSeatIdx === idx
            return (
              <div
                key={player.id}
                className={[
                  'td-seat-node',
                  isSpinner ? 'is-spinner-seat' : '',
                  isSwept ? 'is-swept-seat' : '',
                  isDisconnected ? 'is-offline-seat' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                style={{ left: `${pos.xPct}%`, top: `${pos.yPct}%` }}
              >
                <PlayerAvatar
                  player={player}
                  size={seatSize}
                  isSpinner={isSpinner}
                  isPreviousSelected={isPrevSelected}
                  dimmed={isPrevSelected || isDisconnected}
                />
                <span className="td-seat-name">
                  {player.name}
                  {isDisconnected ? ' ·' : ''}
                </span>
              </div>
            )
          })}

          <button
            type="button"
            className={`td-bottle-wrap ${isSpinning ? 'is-spinning' : canTapBottle ? 'is-ready' : 'is-locked'}`}
            onClick={() => {
              if (!isSpinning && canTapBottle) onBottleTap?.()
            }}
            disabled={isSpinning || !canTapBottle}
            aria-label={
              isSpinning
                ? 'Bottle spinning'
                : canTapBottle
                  ? 'Tap bottle to spin'
                  : 'Waiting for current spinner'
            }
            style={{ transform: `translate(-50%, -50%) rotate(${displayAngle}deg)` }}
          >
            {/* Neck points strictly straight UP (0 deg) so angleDeg = seatAngleDeg aligns 1:1 */}
            <svg
              className="td-bottle-svg"
              viewBox="0 0 120 280"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
              aria-hidden="true"
            >
              <defs>
                <linearGradient id="tdBottleGlass" x1="25" y1="20" x2="96" y2="260" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#6ee7b7" />
                  <stop offset="28%" stopColor="#10b981" />
                  <stop offset="68%" stopColor="#047857" />
                  <stop offset="100%" stopColor="#022c22" />
                </linearGradient>
                <linearGradient id="tdBottleRim" x1="45" y1="6" x2="75" y2="28" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#d1fae5" />
                  <stop offset="50%" stopColor="#34d399" />
                  <stop offset="100%" stopColor="#065f46" />
                </linearGradient>
                <linearGradient id="tdBottleHighlight" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="rgba(255,255,255,0.68)" />
                  <stop offset="100%" stopColor="rgba(255,255,255,0.04)" />
                </linearGradient>
                <linearGradient id="tdLabelGold" x1="34" y1="145" x2="86" y2="205" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#fde68a" />
                  <stop offset="50%" stopColor="#f59e0b" />
                  <stop offset="100%" stopColor="#b45309" />
                </linearGradient>
              </defs>

              {/* Soft contact shadow on wood */}
              <ellipse cx="62" cy="160" rx="34" ry="112" fill="rgba(0,0,0,0.34)" />

              {/* Main emerald bottle body & tapered neck (neck top at y=10) */}
              <path
                d="M50 14 C50 10 70 10 70 14 L71 30 C72 44 74 68 77 82 C82 100 94 114 95 138 L95 236 C95 256 82 266 60 266 C38 266 25 256 25 236 L25 138 C26 114 38 100 43 82 C46 68 48 44 49 30 Z"
                fill="url(#tdBottleGlass)"
                stroke="rgba(167, 243, 208, 0.55)"
                strokeWidth="2"
              />

              {/* Gold-foiled pointer lip at tip so direction is unmistakable */}
              <rect x="47" y="10" width="26" height="11" rx="5.5" fill="url(#tdBottleRim)" stroke="#fde68a" strokeWidth="1.3" />
              <ellipse cx="60" cy="13" rx="8" ry="2.5" fill="#022c22" opacity="0.85" />

              {/* Specular glass reflection streak */}
              <path
                d="M36 142 C37 118 46 105 51 82 L53 34 C54 34 57 34 57 34 L55 83 C51 106 43 120 43 142 L43 234 C43 242 46 247 49 250 C41 247 36 240 36 232 Z"
                fill="url(#tdBottleHighlight)"
              />

              {/* Subtle crest badge on belly */}
              <rect x="35" y="150" width="50" height="58" rx="10" fill="rgba(18, 8, 14, 0.58)" stroke="url(#tdLabelGold)" strokeWidth="1.6" />
              <text x="60" y="176" textAnchor="middle" fill="#fde68a" fontSize="11" fontWeight="800" letterSpacing="1">
                T/D
              </text>
              <text x="60" y="193" textAnchor="middle" fill="#f59e0b" fontSize="7.5" fontWeight="700" letterSpacing="1.4">
                CAMPUS
              </text>
            </svg>
          </button>
        </div>
      </div>
    </div>
  )
}
