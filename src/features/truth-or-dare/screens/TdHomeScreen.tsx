import {
  ArrowLeft,
  HelpCircle,
  KeyRound,
  Play,
  RotateCcw,
  Sparkles,
  Users,
  Volume2,
  VolumeX,
  Wifi,
  X,
} from 'lucide-react'
import { TD_MAX_PLAYERS, TD_MIN_PLAYERS } from '../types'

type Props = {
  hasSavedSession: boolean
  savedRoundNo: number
  savedPlayerCount: number
  hasSavedOnlineRoom?: boolean
  onlineEnabled?: boolean
  pendingInviteCount?: number
  sfxMuted: boolean
  howToOpen: boolean
  onOpenHowTo: () => void
  onCloseHowTo: () => void
  onToggleMute: () => void
  onBackToHub: () => void
  onStartPassPlay: () => void
  onResumeSaved: () => void
  onDiscardSaved: () => void
  onResumeOnline?: () => void
  onOpenCreateOnline?: () => void
  onOpenJoinOnline?: () => void
  onNotify: (msg: string) => void
}

export default function TdHomeScreen({
  hasSavedSession,
  savedRoundNo,
  savedPlayerCount,
  hasSavedOnlineRoom = false,
  onlineEnabled = false,
  pendingInviteCount = 0,
  sfxMuted,
  howToOpen,
  onOpenHowTo,
  onCloseHowTo,
  onToggleMute,
  onBackToHub,
  onStartPassPlay,
  onResumeSaved,
  onDiscardSaved,
  onResumeOnline,
  onOpenCreateOnline,
  onOpenJoinOnline,
  onNotify,
}: Props) {

  return (
    <section className="td-screen td-home-screen" aria-label="Truth or Dare Home">
      <header className="td-topbar">
        <button type="button" className="td-icon-pill" onClick={onBackToHub} aria-label="Back to CAMPUS Games">
          <ArrowLeft size={16} />
          <span>CAMPUS</span>
        </button>

        <div className="td-topbar-actions">
          <button
            type="button"
            className="td-icon-btn"
            onClick={onToggleMute}
            aria-label={sfxMuted ? 'Unmute game sounds' : 'Mute game sounds'}
            title={sfxMuted ? 'Unmute sounds' : 'Mute sounds'}
          >
            {sfxMuted ? <VolumeX size={17} /> : <Volume2 size={17} />}
          </button>
          <button
            type="button"
            className="td-icon-btn"
            onClick={onOpenHowTo}
            aria-label="How to Play"
            title="How to Play"
          >
            <HelpCircle size={17} />
          </button>
        </div>
      </header>

      {hasSavedOnlineRoom && onlineEnabled && onResumeOnline && (
        <div className="td-resume-banner" role="region" aria-label="Rejoin online room">
          <div className="td-resume-copy">
            <span className="td-eyebrow">LIVE ONLINE ROOM</span>
            <strong>Active multiplayer session</strong>
          </div>
          <button type="button" className="td-gold-btn td-btn-sm" onClick={onResumeOnline}>
            <Play size={14} /> Rejoin
          </button>
        </div>
      )}

      {hasSavedSession && (
        <div className="td-resume-banner" role="region" aria-label="Resume saved game">
          <div className="td-resume-copy">
            <span className="td-eyebrow">IN-PROGRESS GAME</span>
            <strong>
              Round #{savedRoundNo} · {savedPlayerCount} players
            </strong>
          </div>
          <div className="td-resume-actions">
            <button
              type="button"
              className="td-ghost-xs"
              onClick={onDiscardSaved}
              title="Discard saved match"
              aria-label="Discard saved match"
            >
              <RotateCcw size={14} />
            </button>
            <button type="button" className="td-gold-btn td-btn-sm" onClick={onResumeSaved}>
              <Play size={14} /> Resume
            </button>
          </div>
        </div>
      )}

      <div className="td-home-hero">
        <div className="td-hero-glow" aria-hidden="true" />
        <div className="td-hero-emblem" aria-hidden="true">
          <svg className="td-hero-bottle-svg" viewBox="0 0 120 260" fill="none">
            <defs>
              <linearGradient id="tdHomeBottleGrad" x1="28" y1="16" x2="92" y2="244" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#6ee7b7" />
                <stop offset="38%" stopColor="#10b981" />
                <stop offset="100%" stopColor="#064e3b" />
              </linearGradient>
            </defs>
            <path
              d="M51 12 C51 8 69 8 69 12 L71 32 C72 52 75 74 79 90 C84 106 94 120 94 142 L94 226 C94 244 82 252 60 252 C38 252 26 244 26 226 L26 142 C26 120 36 106 41 90 C45 74 48 52 49 32 Z"
              fill="url(#tdHomeBottleGrad)"
              stroke="#a7f3d0"
              strokeWidth="2"
            />
            <rect x="47" y="8" width="26" height="10" rx="5" fill="#fde68a" />
            <path
              d="M38 144 C39 124 46 110 51 88 L52 40 L56 40 L54 90 C50 112 43 126 43 145 L43 224 Z"
              fill="rgba(255,255,255,0.45)"
            />
          </svg>
        </div>

        <span className="td-badge-gold">
          <Sparkles size={12} /> {TD_MIN_PLAYERS}–{TD_MAX_PLAYERS} PLAYERS · PARTY ARENA
        </span>

        <h1 className="td-home-title">
          <span className="td-title-truth">Truth</span>
          <span className="td-title-or">or</span>
          <span className="td-title-dare">Dare</span>
        </h1>
        <p className="td-home-sub">Spin. Choose. Play!</p>
      </div>

      <div className="td-home-ctas">
        <button type="button" className="td-gold-btn td-btn-lg" onClick={onStartPassPlay}>
          <Users size={19} />
          <span>Pass &amp; Play</span>
        </button>

        <button
          type="button"
          className="td-glass-btn"
          onClick={() => {
            if (onlineEnabled && onOpenCreateOnline) {
              onOpenCreateOnline()
            } else {
              onNotify('Online Multiplayer rooms require internet connection.')
            }
          }}
        >
          <Wifi size={18} />
          <span>Create Online Room</span>
          {!onlineEnabled && <small className="td-soon-chip">Offline</small>}
        </button>

        <button
          type="button"
          className="td-glass-btn"
          onClick={() => {
            if (onlineEnabled && onOpenJoinOnline) {
              onOpenJoinOnline()
            } else {
              onNotify('Online Room joining requires internet connection.')
            }
          }}
        >
          <KeyRound size={18} />
          <span>Join Room</span>
          {onlineEnabled && pendingInviteCount > 0 ? (
            <small className="td-soon-chip td-invite-chip">{pendingInviteCount} invite(s)</small>
          ) : !onlineEnabled ? (
            <small className="td-soon-chip">Offline</small>
          ) : null}
        </button>

        <button type="button" className="td-text-link" onClick={onOpenHowTo}>
          <HelpCircle size={15} />
          <span>How to Play</span>
        </button>
      </div>

      {howToOpen && (
        <div
          className="td-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="td-howto-title"
          onClick={onCloseHowTo}
        >
          <div className="td-sheet-card" onClick={e => e.stopPropagation()}>
            <div className="td-sheet-head">
              <h2 id="td-howto-title">How to Play</h2>
              <button
                type="button"
                className="td-icon-btn"
                onClick={onCloseHowTo}
                aria-label="Close rules"
              >
                <X size={18} />
              </button>
            </div>
            <ol className="td-rules-list">
              <li>
                <b>Seat 2–12 Players:</b> Add everyone around the circle in Pass &amp; Play setup.
              </li>
              <li>
                <b>Pick Categories &amp; Difficulty:</b> Choose one or more packs plus Easy, Medium, or Hard.
              </li>
              <li>
                <b>Spin the Emerald Bottle:</b> The current spinner taps Spin or flicks the bottle.
              </li>
              <li>
                <b>No Immediate Repeats:</b> Whoever gets picked chooses <b>Truth</b> or <b>Dare</b>, then becomes the next spinner — and with 3+ players cannot be spun twice in a row.
              </li>
              <li>
                <b>Custom Questions:</b> Any player can submit prompts during play; the Host approves them before they enter the deck.
              </li>
            </ol>
            <button type="button" className="td-gold-btn td-btn-lg" onClick={onCloseHowTo}>
              Got It!
            </button>
          </div>
        </div>
      )}
    </section>
  )
}
