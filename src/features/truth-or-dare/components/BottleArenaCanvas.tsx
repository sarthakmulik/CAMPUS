import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { playBottleTick, playBottleWhoosh } from '../audio/tdSoundEngine'
import { gameHaptic } from '../../../platform/haptics'
import { onAppPause, onAppResume } from '../../../platform/lifecycle'
import type { TdPlayer, TdSpinPlan } from '../types'
import { seatCoordinates } from '../utils/bottleGeometry'
import { startBottleSpinDriver } from '../utils/bottleSpinDriver'
import PlayerAvatar from './PlayerAvatar'

function applyBottleTransform(el: HTMLButtonElement | null, angleDeg: number): void {
  if (!el) return
  el.style.transform = `translate3d(-50%, -50%, 0) rotate(${angleDeg}deg)`
}

function isReducedMotionPreferred(): boolean {
  if (typeof window === 'undefined') return false
  const mediaReduced = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)
  const appReduced =
    typeof document !== 'undefined' && document.documentElement.classList.contains('campus-reduce-motion')
  return mediaReduced || appReduced
}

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
  const [sweptSeatIdx, setSweptSeatIdx] = useState<number | null>(null)
  const bottleWrapRef = useRef<HTMLButtonElement | null>(null)
  const currentAngleRef = useRef<number>(restingAngleDeg)
  const spinStopRef = useRef<(() => void) | null>(null)
  const completedCallbackRef = useRef(onSpinComplete)
  completedCallbackRef.current = onSpinComplete
  const svgPrefix = useId().replace(/:/g, '')
  const glassGradId = `${svgPrefix}-glass`
  const rimGradId = `${svgPrefix}-rim`
  const highlightGradId = `${svgPrefix}-highlight`
  const goldGradId = `${svgPrefix}-gold`

  // Slightly widen orbital ring at 9-12 players so circular avatars stay crisp & separate
  const radiusPct = players.length >= 10 ? 40.5 : players.length >= 7 ? 39 : 37.5
  const seats = useMemo(() => seatCoordinates(players.length, radiusPct), [players.length, radiusPct])

  const assignBottleRef = useCallback(
    (el: HTMLButtonElement | null) => {
      bottleWrapRef.current = el
      if (el && !pendingSpin) {
        currentAngleRef.current = restingAngleDeg
        applyBottleTransform(el, restingAngleDeg)
      }
    },
    [pendingSpin, restingAngleDeg],
  )

  useEffect(() => {
    spinStopRef.current?.()
    spinStopRef.current = null

    if (!pendingSpin) {
      currentAngleRef.current = restingAngleDeg
      applyBottleTransform(bottleWrapRef.current, restingAngleDeg)
      setSweptSeatIdx(null)
      return
    }

    const prefersReducedMotion = isReducedMotionPreferred()
    playBottleWhoosh()
    gameHaptic('tap')

    const stopSpin = startBottleSpinDriver({
      fromAngle: restingAngleDeg,
      spin: pendingSpin,
      playerCount: players.length,
      prefersReducedMotion,
      subscribePause: onAppPause,
      subscribeResume: onAppResume,
      onFrameAngle: angleDeg => {
        currentAngleRef.current = angleDeg
        applyBottleTransform(bottleWrapRef.current, angleDeg)
      },
      onSectorCross: (seatIdx, overallProgress) => {
        setSweptSeatIdx(seatIdx)
        playBottleTick(1.15 - overallProgress * 0.4)
      },
      onComplete: (_finalAngleDeg, targetSeatIndex) => {
        setSweptSeatIdx(targetSeatIndex)
        gameHaptic('capture')
        completedCallbackRef.current()
      },
    })
    spinStopRef.current = stopSpin

    return () => {
      stopSpin()
      if (spinStopRef.current === stopSpin) {
        spinStopRef.current = null
      }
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
            ref={assignBottleRef}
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
                <linearGradient id={glassGradId} x1="25" y1="20" x2="96" y2="260" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#6ee7b7" />
                  <stop offset="28%" stopColor="#10b981" />
                  <stop offset="68%" stopColor="#047857" />
                  <stop offset="100%" stopColor="#022c22" />
                </linearGradient>
                <linearGradient id={rimGradId} x1="45" y1="6" x2="75" y2="28" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stopColor="#d1fae5" />
                  <stop offset="50%" stopColor="#34d399" />
                  <stop offset="100%" stopColor="#065f46" />
                </linearGradient>
                <linearGradient id={highlightGradId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="rgba(255,255,255,0.68)" />
                  <stop offset="100%" stopColor="rgba(255,255,255,0.04)" />
                </linearGradient>
                <linearGradient id={goldGradId} x1="34" y1="145" x2="86" y2="205" gradientUnits="userSpaceOnUse">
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
                fill={`url(#${glassGradId})`}
                stroke="rgba(167, 243, 208, 0.55)"
                strokeWidth="2"
              />

              {/* Gold-foiled pointer lip at tip so direction is unmistakable */}
              <rect x="47" y="10" width="26" height="11" rx="5.5" fill={`url(#${rimGradId})`} stroke="#fde68a" strokeWidth="1.3" />
              <ellipse cx="60" cy="13" rx="8" ry="2.5" fill="#022c22" opacity="0.85" />

              {/* Specular glass reflection streak */}
              <path
                d="M36 142 C37 118 46 105 51 82 L53 34 C54 34 57 34 57 34 L55 83 C51 106 43 120 43 142 L43 234 C43 242 46 247 49 250 C41 247 36 240 36 232 Z"
                fill={`url(#${highlightGradId})`}
              />

              {/* Subtle crest badge on belly */}
              <rect x="35" y="150" width="50" height="58" rx="10" fill="rgba(18, 8, 14, 0.58)" stroke={`url(#${goldGradId})`} strokeWidth="1.6" />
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
