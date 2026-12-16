import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  Check, Clock, Crown, Eraser, LogOut, Pen, Send, Sparkles, Trash2, Undo2, Volume2, VolumeX, WifiOff,
} from 'lucide-react'
import AvatarImage from '../../../components/AvatarImage'
import { gameHaptic } from '../../../platform/haptics'
import { onAppPause, onAppResume } from '../../../platform/lifecycle'
import type { SkBrushTool, SkDrawBroadcastPacket, SkRoomSnapshot } from '../types'
import {
  SK_BRUSH_WIDTHS,
  SK_PALETTE,
  computeSkClockOffsetMs,
  computeSkRemainingMs,
} from '../utils/skDrawProtocol'
import SkribblCanvas, { type SkribblCanvasHandle } from './SkribblCanvas'
import {
  playSkCorrectGuessSfx,
  playSkRoundCompleteSfx,
  playSkRoundCountdownSfx,
  playSkTimerWarningSfx,
} from '../audio/skSoundEngine'

type Props = {
  snapshot: SkRoomSnapshot
  currentUserId: string
  secretWord: string | null
  onlineUserIds: Set<string>
  reducedMotion: boolean
  muted: boolean
  realtimeStatus: string
  canvasHandleRef: React.MutableRefObject<SkribblCanvasHandle | null>
  onToggleMute: () => void
  onEmitDrawPacket: (packet: SkDrawBroadcastPacket) => void
  onSubmitGuess: (guess: string) => Promise<{ outcome?: 'correct' | 'close' | 'miss'; hint?: string } | null>
  onTriggerTick: () => Promise<void>
  onClaimHost: () => Promise<void>
  onLeaveRoom: () => Promise<void>
}

export default function SkribblArena({
  snapshot,
  currentUserId,
  secretWord,
  onlineUserIds,
  reducedMotion,
  muted,
  realtimeStatus,
  canvasHandleRef,
  onToggleMute,
  onEmitDrawPacket,
  onSubmitGuess,
  onTriggerTick,
  onClaimHost,
  onLeaveRoom,
}: Props) {
  const isArtist = snapshot.status === 'drawing' && snapshot.currentArtistId === currentUserId
  const me = snapshot.players.find(p => p.userId === currentUserId) ?? null
  const activeArtist =
    snapshot.players.find(p => p.userId === snapshot.currentArtistId) ?? null

  const [tool, setTool] = useState<SkBrushTool>('pen')
  const [color, setColor] = useState<string>(SK_PALETTE[0])
  const [brushWidth, setBrushWidth] = useState<number>(SK_BRUSH_WIDTHS[1])
  const [strokeCount, setStrokeCount] = useState(0)
  const [confirmClear, setConfirmClear] = useState(false)
  const [guessText, setGuessText] = useState('')
  const [sendingGuess, setSendingGuess] = useState(false)
  const [closeFeedback, setCloseFeedback] = useState<string | null>(null)
  const [confirmLeave, setConfirmLeave] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const feedScrollRef = useRef<HTMLDivElement | null>(null)
  const lastTurnPlayedRef = useRef<number>(-1)
  const lastRevealTurnRef = useRef<number>(-1)
  const lastWarnSecRef = useRef<number>(-1)
  const wasGuessedRef = useRef<boolean>(false)
  const lastDeadlineTickRef = useRef<{ key: string; atMs: number }>({ key: '', atMs: 0 })
  const onTickRef = useRef(onTriggerTick)
  onTickRef.current = onTriggerTick

  const clockOffsetMs = useMemo(
    () => computeSkClockOffsetMs(snapshot.serverNow, Date.now()),
    [snapshot.serverNow],
  )

  // Pause-aware 250ms countdown clock
  useEffect(() => {
    setNowMs(Date.now())
    let id: number | null = window.setInterval(() => setNowMs(Date.now()), 250)
    const unsubPause = onAppPause(() => {
      if (id !== null) {
        window.clearInterval(id)
        id = null
      }
    })
    const unsubResume = onAppResume(() => {
      setNowMs(Date.now())
      if (id === null) {
        id = window.setInterval(() => setNowMs(Date.now()), 250)
      }
    })
    return () => {
      unsubPause()
      unsubResume()
      if (id !== null) window.clearInterval(id)
    }
  }, [])

  const targetIso = snapshot.status === 'round_reveal' ? snapshot.revealEndsAt : snapshot.turnEndsAt
  const remainingMs = computeSkRemainingMs(targetIso, clockOffsetMs, nowMs)
  const remainingSec = Math.ceil(remainingMs / 1000)

  // Clear local UI state on turn change & trigger countdown chime
  useEffect(() => {
    if (snapshot.status === 'drawing' && lastTurnPlayedRef.current !== snapshot.currentTurnIndex) {
      lastTurnPlayedRef.current = snapshot.currentTurnIndex
      setConfirmClear(false)
      setCloseFeedback(null)
      lastWarnSecRef.current = -1
      wasGuessedRef.current = false
      playSkRoundCountdownSfx()
    }
  }, [snapshot.status, snapshot.currentTurnIndex])

  // Audio cue when local player solves
  useEffect(() => {
    const solved = Boolean(me?.hasGuessed)
    if (solved && !wasGuessedRef.current) {
      wasGuessedRef.current = true
      playSkCorrectGuessSfx(me?.guessRank ?? 1)
      gameHaptic('capture')
    } else if (!solved) {
      wasGuessedRef.current = false
    }
  }, [me?.hasGuessed, me?.guessRank])

  // Audio cue when answer is revealed
  useEffect(() => {
    if (snapshot.status === 'round_reveal' && lastRevealTurnRef.current !== snapshot.currentTurnIndex) {
      lastRevealTurnRef.current = snapshot.currentTurnIndex
      const anyoneSolved = snapshot.players.some(p => p.hasGuessed)
      playSkRoundCompleteSfx(anyoneSolved)
    }
  }, [snapshot.status, snapshot.currentTurnIndex, snapshot.players])

  // Urgent last-5s tick audio + server deadline nudge
  useEffect(() => {
    if (snapshot.status === 'drawing' && remainingSec > 0 && remainingSec <= 5 && lastWarnSecRef.current !== remainingSec) {
      lastWarnSecRef.current = remainingSec
      playSkTimerWarningSfx()
    }
    const deadlineKey = `${snapshot.status}:${snapshot.currentTurnIndex}:${targetIso ?? ''}`
    if (targetIso && remainingMs === 0) {
      const last = lastDeadlineTickRef.current
      if (last.key !== deadlineKey || nowMs - last.atMs >= 1200) {
        lastDeadlineTickRef.current = { key: deadlineKey, atMs: nowMs }
        void onTickRef.current()
      }
    }
  }, [snapshot.status, snapshot.currentTurnIndex, targetIso, remainingMs, remainingSec])

  // Keep newest guess visible automatically
  useEffect(() => {
    const el = feedScrollRef.current
    if (el) {
      el.scrollTop = el.scrollHeight
    }
  }, [snapshot.guesses.length])

  const rankedPlayers = useMemo(
    () => [...snapshot.players].filter(p => p.isActive).sort((a, b) => b.score - a.score || a.seatIndex - b.seatIndex),
    [snapshot.players],
  )

  const handleGuessSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const clean = guessText.trim()
    if (!clean || sendingGuess || isArtist || me?.hasGuessed || snapshot.status !== 'drawing') return
    setSendingGuess(true)
    setCloseFeedback(null)
    try {
      const res = await onSubmitGuess(clean)
      setGuessText('')
      if (res?.outcome === 'close') {
        setCloseFeedback(res.hint ?? 'So close!')
        gameHaptic('tap')
      }
    } finally {
      setSendingGuess(false)
    }
  }

  return (
    <div className="sk-arena-shell">
      {/* Top Status Strip: Round, Word/Hint, Timer, Mute, Leave */}
      <header className="games-card sk-arena-header">
        <div className="sk-round-meta">
          <span className="sk-round-chip">
            Round {Math.max(1, snapshot.currentRound)}/{snapshot.roundCount}
          </span>
          {realtimeStatus !== 'subscribed' && (
            <span className="sk-sync-warn" title="Syncing connection">
              <WifiOff size={12} /> Syncing
            </span>
          )}
        </div>

        <div className={`sk-word-banner ${isArtist ? 'artist' : snapshot.status === 'round_reveal' ? 'reveal' : 'guesser'}`}>
          {snapshot.status === 'round_reveal' ? (
            <>
              <small>THE WORD WAS</small>
              <strong>{(snapshot.revealedWord ?? snapshot.maskedHint).toUpperCase()}</strong>
            </>
          ) : isArtist ? (
            <>
              <small>YOUR SECRET WORD · {snapshot.wordCategory ?? 'draw'}</small>
              <strong>{secretWord ? secretWord.toUpperCase() : 'LOADING…'}</strong>
            </>
          ) : (
            <>
              <small>{activeArtist ? `${activeArtist.displayName} is drawing` : 'Guess the sketch'} · {snapshot.wordCategory ?? 'word'} ({snapshot.wordLength})</small>
              <strong className="sk-masked-word">{snapshot.maskedHint}</strong>
            </>
          )}
        </div>

        <div className="sk-header-controls">
          <div className={`sk-timer-pill ${snapshot.status === 'drawing' && remainingSec <= 10 ? 'urgent' : ''}`}>
            <Clock size={13} />
            <span>{remainingSec}s</span>
          </div>
          <button
            type="button"
            className="sk-icon-btn"
            aria-label={muted ? 'Unmute game sounds' : 'Mute game sounds'}
            onClick={onToggleMute}
          >
            {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
          </button>
          {!confirmLeave ? (
            <button
              type="button"
              className="sk-icon-btn"
              aria-label="Leave room"
              onClick={() => setConfirmLeave(true)}
            >
              <LogOut size={16} />
            </button>
          ) : (
            <button
              type="button"
              className="sk-tool-btn danger"
              onClick={() => void onLeaveRoom()}
            >
              Leave?
            </button>
          )}
        </div>
      </header>

      {snapshot.canClaimHost && (
        <div className="sk-host-claim-bar">
          <span>Host appears disconnected.</span>
          <button type="button" className="games-cta-primary games-xs-btn" onClick={() => void onClaimHost()}>
            Claim Host
          </button>
        </div>
      )}

      {/* Main Responsive 3-Column (Desktop) / Stacked (Mobile) Workspace */}
      <div className="sk-arena-grid">
        {/* Player Leaderboard Strip / Sidebar */}
        <aside className="games-card sk-players-panel" aria-label="Players scoreboard">
          <ul className="sk-arena-players">
            {rankedPlayers.map((p, idx) => {
              const isTurnArtist = p.userId === snapshot.currentArtistId
              const isOnline = onlineUserIds.has(p.userId) || p.connectionState === 'online'
              return (
                <li
                  key={p.id}
                  className={`sk-player-pill ${isTurnArtist ? 'is-artist' : ''} ${p.hasGuessed ? 'has-guessed' : ''} ${p.userId === currentUserId ? 'is-me' : ''}`}
                >
                  <span className="sk-player-rank">#{idx + 1}</span>
                  <AvatarImage
                    src={p.avatarUrl}
                    alt={p.displayName}
                    className="sk-avatar sk-avatar-sm"
                    fallback={
                      <span className="sk-avatar-fallback sk-avatar-sm">
                        {p.displayName.slice(0, 2).toUpperCase()}
                      </span>
                    }
                  />
                  <div className="sk-player-copy">
                    <b>
                      {p.displayName}
                      {p.isHost && <Crown size={10} className="sk-inline-crown" />}
                    </b>
                    <small>
                      {p.score} pts
                      {p.roundScore > 0 ? ` (+${p.roundScore})` : ''}
                      {!isOnline ? ' · reconnecting' : ''}
                    </small>
                  </div>
                  <span className="sk-player-badge">
                    {isTurnArtist ? (
                      <Pen size={12} aria-label="Drawing" />
                    ) : p.hasGuessed ? (
                      <Check size={13} aria-label="Guessed" />
                    ) : null}
                  </span>
                </li>
              )
            })}
          </ul>
        </aside>

        {/* Central PixiJS Drawing Stage + Reveal Overlay + Artist Dock */}
        <main className="sk-stage-column">
          <div className="sk-canvas-stage-box">
            <SkribblCanvas
              ref={canvasHandleRef}
              turnIndex={snapshot.currentTurnIndex}
              turnKey={`${snapshot.currentRound}:${snapshot.currentTurnIndex}:${snapshot.turnStartedAt ?? ''}`}
              userId={currentUserId}
              canDraw={isArtist}
              tool={tool}
              color={color}
              brushWidth={brushWidth}
              reducedMotion={reducedMotion}
              onEmitDrawPacket={onEmitDrawPacket}
              onStrokeCountChange={setStrokeCount}
            />

            {snapshot.status === 'round_reveal' && (
              <div className="sk-reveal-overlay" role="status">
                <span className="sk-reveal-tag">
                  <Sparkles size={13} /> ROUND REVEAL
                </span>
                <h3>{(snapshot.revealedWord ?? 'Answer').toUpperCase()}</h3>
                <div className="sk-reveal-scores">
                  {rankedPlayers
                    .filter(p => p.roundScore > 0)
                    .slice(0, 4)
                    .map(p => (
                      <span key={p.id} className="sk-reveal-chip">
                        {p.displayName} +{p.roundScore}
                      </span>
                    ))}
                </div>
                <small>Next artist starts in {remainingSec}s…</small>
              </div>
            )}
          </div>

          {isArtist && (
            <section className="games-card sk-toolbar" aria-label="Drawing tools">
              <div className="sk-palette-row" role="group" aria-label="Color palette">
                {SK_PALETTE.map(c => (
                  <button
                    key={c}
                    type="button"
                    aria-label={`Color ${c}`}
                    className={`sk-swatch ${tool === 'pen' && color === c ? 'on' : ''}`}
                    style={{ backgroundColor: c }}
                    onClick={() => {
                      setTool('pen')
                      setColor(c)
                    }}
                  />
                ))}
              </div>

              <div className="sk-tools-row">
                <div className="sk-sizes-row">
                  {SK_BRUSH_WIDTHS.map(w => (
                    <button
                      key={w}
                      type="button"
                      aria-label={`Brush size ${w}`}
                      className={`sk-size-btn ${brushWidth === w ? 'on' : ''}`}
                      onClick={() => setBrushWidth(w)}
                    >
                      <span style={{ width: Math.max(6, Math.min(20, w * 0.8)), height: Math.max(6, Math.min(20, w * 0.8)) }} />
                    </button>
                  ))}
                </div>

                <div className="sk-tool-actions">
                  <button
                    type="button"
                    className={`sk-tool-btn ${tool === 'pen' ? 'on' : ''}`}
                    onClick={() => setTool('pen')}
                    title="Pen"
                  >
                    <Pen size={15} />
                  </button>
                  <button
                    type="button"
                    className={`sk-tool-btn ${tool === 'eraser' ? 'on' : ''}`}
                    onClick={() => setTool('eraser')}
                    title="Eraser"
                  >
                    <Eraser size={15} />
                  </button>
                  <button
                    type="button"
                    className="sk-tool-btn"
                    disabled={strokeCount === 0}
                    onClick={() => canvasHandleRef.current?.undoLocal()}
                    title="Undo"
                  >
                    <Undo2 size={15} />
                  </button>
                  {!confirmClear ? (
                    <button
                      type="button"
                      className="sk-tool-btn"
                      disabled={strokeCount === 0}
                      onClick={() => setConfirmClear(true)}
                      title="Clear canvas"
                    >
                      <Trash2 size={15} />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="sk-tool-btn danger"
                      onClick={() => {
                        canvasHandleRef.current?.clearLocal()
                        setConfirmClear(false)
                      }}
                    >
                      Clear?
                    </button>
                  )}
                </div>
              </div>
            </section>
          )}
        </main>

        {/* Live Guess & Chat Panel */}
        <section className="games-card sk-chat-panel" aria-label="Guesses and chat">
          <div className="sk-chat-feed" ref={feedScrollRef}>
            {snapshot.guesses.map(entry => (
              <div key={entry.id} className={`sk-chat-msg kind-${entry.kind}`}>
                {entry.kind === 'system' ? (
                  <span>{entry.message}</span>
                ) : entry.kind === 'correct' ? (
                  <span><strong>✓</strong> {entry.message}</span>
                ) : (
                  <span><b>{entry.authorName}:</b> {entry.message}</span>
                )}
              </div>
            ))}
          </div>

          {closeFeedback && (
            <div className="sk-close-toast" role="status">{closeFeedback}</div>
          )}

          {!isArtist && (
            <form className="sk-guess-form" onSubmit={e => void handleGuessSubmit(e)}>
              <input
                type="text"
                maxLength={80}
                autoComplete="off"
                autoCorrect="off"
                placeholder={
                  me?.hasGuessed
                    ? 'You solved this word ✓'
                    : snapshot.status === 'drawing'
                      ? 'Type your guess…'
                      : 'Wait for next round…'
                }
                disabled={Boolean(me?.hasGuessed) || snapshot.status !== 'drawing' || sendingGuess}
                value={guessText}
                onFocus={e => e.currentTarget.scrollIntoView({ block: 'nearest', behavior: 'smooth' })}
                onChange={e => setGuessText(e.target.value)}
              />
              <button
                type="submit"
                className="games-cta-primary sk-send-btn"
                aria-label="Submit guess"
                disabled={
                  !guessText.trim() ||
                  Boolean(me?.hasGuessed) ||
                  snapshot.status !== 'drawing' ||
                  sendingGuess
                }
              >
                <Send size={15} />
              </button>
            </form>
          )}
        </section>
      </div>
    </div>
  )
}
