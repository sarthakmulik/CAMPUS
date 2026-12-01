import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import {
  ArrowLeft, ArrowRight, BarChart3, Check, CheckCircle2, ChevronDown, Clock, CloudOff, Copy, Flag, Flame,
  HeartHandshake, MessageSquareHeart, RotateCcw, Settings, Share2, Sparkles, Trophy, Users, X,
} from 'lucide-react'
import * as db from '../lib/db'
import type {
  PulseDailyView, PulseStatementCard, PulseQuizSummary, PulseInsight,
  PulseMilestoneRow, PulseAttemptRow, PulseEngagement, PulseQuizDistItem,
} from '../lib/db'
import {
  PULSE_REACTIONS, MILESTONES, MILESTONE_KEYS, TOPICS, TOPIC_KEYS, TOPIC_THEMES,
  type MilestoneKey, type TopicKey,
} from '../lib/pulse/config'
import {
  formatInsight, rankQuizzes, partitionQuizzes, quizDurationLabel, quizScore, nextInterestScore,
  NEUTRAL_PROFILE, type InterestProfile,
} from '../lib/pulse/engine'
import { enqueueOutboxAction, isLikelyNetworkError, readOutbox } from '../lib/offlineOutbox'
import {
  clearQuizDraft, mergeAttemptsWithOutbox, readPulseSnapshot, readQuizDraft,
  savePulseSnapshot, saveQuizDraft,
} from '../lib/pulse/localState'
import { syncExplicitTopicsToScope } from '../lib/algorithm/userModel'
import ReportDialog from './ReportDialog'

type Identity = { id: string; name: string; username: string; initials: string }

type Props = {
  identity: Identity | null
  configured: boolean
  isMember: boolean
  requireAuth: (reason: string, returnTo?: string) => boolean
  notify: (message: string) => void
  /** Opens the existing composer with pre-filled share text (voluntary). */
  onSharePost?: (body: string) => boolean
  /** Navigates directly to the campus Leaderboard tab. */
  onOpenLeaderboard?: () => void
}

/* ------------------------------------------------------------------ */
/* Small visual helpers                                                */
/* ------------------------------------------------------------------ */

const DEFAULT_THEME = { grad: 'linear-gradient(120deg,#6654f5,#9b7bff)', ring: '#6654f5' }
/** Visual identity for a category — deterministic, never user-specific. */
function topicTheme(category: string): { grad: string; ring: string } {
  return (TOPIC_THEMES as Record<string, { grad: string; ring: string }>)[category] ?? DEFAULT_THEME
}
function topicMeta(category: string): { label: string; emoji: string } {
  return (TOPICS as Record<string, { label: string; emoji: string }>)[category]
    ?? { label: category, emoji: '🧩' }
}

type TopicFxKind = 'rise' | 'burst' | 'steam' | 'twinkle' | 'zoom' | 'confetti' | 'circuit' | 'rocket'

const TOPIC_CELEBRATION_FX: Record<string, { kind: TopicFxKind; glyphs: string[]; accent: string }> = {
  campus_life:      { kind: 'rise',     glyphs: ['🎓', '✨', '🌟', '🏛️', '⭐', '🎓'], accent: 'Academic glow' },
  exams:            { kind: 'burst',    glyphs: ['📚', '💯', '⚡', '✨', '📝', '🏆'], accent: 'Brainpower burst' },
  food:             { kind: 'steam',    glyphs: ['🍜', '☕', '🍕', '✨', '🔥', '😋'], accent: 'Warm aroma' },
  hostel:           { kind: 'twinkle',  glyphs: ['🌙', '✨', '🛋️', '🎧', '⭐', '💫'], accent: 'Late-night chill' },
  commute:          { kind: 'zoom',     glyphs: ['🚌', '💨', '🎧', '🛣️', '⚡', '✨'], accent: 'Express lane' },
  fests:            { kind: 'confetti', glyphs: ['🎉', '🪩', '✨', '🎊', '🎶', '🎆'], accent: 'Stage spotlight' },
  technology:       { kind: 'circuit',  glyphs: ['💻', '⚡', '🤖', '🔌', '✨', '💠'], accent: 'System unlocked' },
  placements:       { kind: 'rise',     glyphs: ['🧭', '💼', '✨', '🌟', '📈', '🏆'], accent: 'Career compass' },
  sports:           { kind: 'burst',    glyphs: ['🏏', '🏆', '⚡', '🔥', '💨', '✨'], accent: 'Match point' },
  entertainment:    { kind: 'twinkle',  glyphs: ['🎬', '🍿', '🌟', '🎵', '✨', '🎭'], accent: 'Marquee lights' },
  entrepreneurship: { kind: 'rocket',   glyphs: ['🚀', '🔥', '💡', '✨', '📈', '🌟'], accent: 'Launch ignition' },
}

const CELEBRATION_SLOTS = [
  { tx: '-112px', ty: '-44px', rot: '-18deg', delay: '0ms',   dur: '1.15s' },
  { tx: '108px',  ty: '-48px', rot: '20deg',  delay: '70ms',  dur: '1.2s' },
  { tx: '-86px',  ty: '-82px', rot: '-26deg', delay: '110ms', dur: '1.3s' },
  { tx: '88px',   ty: '-84px', rot: '24deg',  delay: '150ms', dur: '1.25s' },
  { tx: '-128px', ty: '14px',  rot: '-12deg', delay: '190ms', dur: '1.22s' },
  { tx: '126px',  ty: '16px',  rot: '14deg',  delay: '220ms', dur: '1.28s' },
]

/** Topic-matched celebratory visual layer behind the quiz result hero. */
function QuizTopicCelebration({ category, playKey }: { category: string; playKey: string }) {
  const fx = TOPIC_CELEBRATION_FX[category] ?? {
    kind: 'burst' as TopicFxKind,
    glyphs: ['✨', '🌟', '🎉', '⭐', '⚡', '🏆'],
    accent: 'Unlocked',
  }
  return (
    <div key={playKey} className={`pulse-topic-fx fx-${fx.kind}`} aria-hidden="true">
      <span className="pulse-topic-fx-backdrop" />
      <span className="pulse-topic-fx-ring" />
      {CELEBRATION_SLOTS.map((slot, i) => (
        <span
          key={i}
          className="pulse-topic-particle"
          style={{
            '--tx': slot.tx,
            '--ty': slot.ty,
            '--rot': slot.rot,
            '--delay': slot.delay,
            '--dur': slot.dur,
          } as CSSProperties}
        >
          {fx.glyphs[i % fx.glyphs.length]}
        </span>
      ))}
    </div>
  )
}

const prefersReducedMotion = (): boolean =>
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false

/** Animated number count-up (skipped entirely under reduced motion). */
function useCountUp(target: number, ms = 650): number {
  const [value, setValue] = useState(prefersReducedMotion() ? target : 0)
  useEffect(() => {
    if (prefersReducedMotion()) { setValue(target); return }
    if (!Number.isFinite(target)) { setValue(0); return }
    let raf = 0
    const t0 = performance.now()
    const from = 0
    const tick = (t: number) => {
      const p = Math.min(1, (t - t0) / ms)
      const eased = 1 - (1 - p) * (1 - p)   // ease-out
      setValue(Math.round(from + (target - from) * eased))
      if (p < 1) raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [target, ms])
  return value
}

/** SVG progress ring — the privacy-threshold indicator for the daily card. */
function ThresholdRing({ progress, size = 34 }: { progress: number; size?: number }) {
  const stroke = 3.5
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const p = Math.max(0, Math.min(1, progress))
  return (
    <svg className="pulse-ring" width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={`Privacy threshold ${Math.round(p * 100)}% reached`}>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--line, #e6e4f7)" strokeWidth={stroke} />
      <circle
        cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--brand, #6654f5)" strokeWidth={stroke}
        strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - p)}
        transform={`rotate(-90 ${size / 2} ${size / 2})`} className="pulse-ring-fill"
      />
    </svg>
  )
}

/* ------------------------------------------------------------------ */
/* Results — only once the server has unlocked them (threshold pass)   */
/* ------------------------------------------------------------------ */

function PulseResultRow({ index, label, emoji, n, total, mine }: {
  index: number; label: string; emoji: string; n: number; max: number; total: number; mine: boolean
}) {
  const shown = useCountUp(n)
  const pct = total > 0 ? Math.round((shown * 100) / total) : 0
  return (
    <div
      role="listitem"
      className={`pulse-feed-poll-row ${mine ? 'mine' : ''}`}
      style={{ '--i': index, '--pct': `${pct}%` } as CSSProperties}
    >
      <span className="pulse-feed-poll-fill" aria-hidden="true" />
      <span className="pulse-feed-poll-label">
        <span aria-hidden="true">{emoji}</span>
        <span>{label}</span>
        {mine && <Check size={14} className="pulse-feed-poll-check" aria-hidden="true" />}
        {mine && <span className="sr-only"> — your choice</span>}
      </span>
      <span className="pulse-feed-poll-pct">{pct}%</span>
    </div>
  )
}

function PulseResults({ daily }: { daily: PulseDailyView }) {
  const counts = daily.results
  const totalRaw = Object.values(counts ?? {}).reduce((a, b) => a + Number(b), 0)
  const total = useCountUp(totalRaw)
  const thresholdP = Math.max(0, Math.min(1, daily.responsesTotal / Math.max(1, daily.minSample)))

  if (daily.myVote === null) return null   // option index 0 is valid — must not be treated as "no vote"

  if (!counts) {
    const mine = daily.options[daily.myVote]
    return (
      <div className="pulse-results locked" role="status">
        <div className="pulse-voted-chip">
          <ThresholdRing progress={thresholdP} />
          <span className="pulse-voted-choice">
            <span className="pulse-voted-emoji" aria-hidden="true">{mine?.emoji}</span>
            <span>You answered: <b>{mine?.label}</b></span>
          </span>
        </div>
        <div className="pulse-threshold-note">
          <HeartHandshake size={15} />
          <span>
            {daily.responsesTotal < daily.minSample
              ? `Results unlock when ${daily.minSample} of your campus have answered — no one sees them before that. Yours is in.`
              : 'Yours is in. More responses are needed before we can show the results.'}
          </span>
        </div>
        <div className="pulse-threshold-track" aria-hidden="true">
          <span style={{ width: `${thresholdP * 100}%` }} />
        </div>
        <p className="pulse-quiet pulse-threshold-meta">{daily.responsesTotal} of {daily.minSample} responses</p>
      </div>
    )
  }

  const max = Math.max(1, ...Object.values(counts).map(Number))
  return (
    <div className="pulse-results" role="list" aria-label="Results so far">
      <div className="pulse-results-meta">
        <span>{total} response{total === 1 ? '' : 's'}</span>
        {totalRaw >= daily.minSample && <span className="pulse-results-ok"><Check size={13}/> results unlocked</span>}
      </div>
      {daily.options.map((opt, i) => {
        const n = Number(counts[String(i)] ?? 0)
        return (
          <PulseResultRow key={i} index={i} label={opt.label} emoji={opt.emoji} n={n} max={max} total={totalRaw} mine={daily.myVote === i} />
        )
      })}
    </div>
  )
}

function endsLabel(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `ends ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
}

/* ------------------------------------------------------------------ */
/* Personalization settings sheet                                      */
/* ------------------------------------------------------------------ */

type ChipState = 'select' | 'avoid' | 'neutral'

function SettingsSheet({ profile, busy, onClose, onCycleTopic, onTogglePersonalization, onReset }: {
  profile: InterestProfile | null
  busy: boolean
  onClose: () => void
  onCycleTopic: (topic: TopicKey) => void
  onTogglePersonalization: (on: boolean) => void
  onReset: () => void
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  const chipState = (topic: TopicKey): ChipState => {
    if (!profile?.personalization || !profile.explicit[topic]) return 'neutral'
    return (profile.interests[topic] ?? 0.5) >= 0.5 ? 'select' : 'avoid'
  }
  return (
    <div className="pulse-sheet-backdrop" onClick={onClose}>
      <div className="pulse-sheet" role="dialog" aria-modal="true" aria-label="Your Pulse interests" onClick={e => e.stopPropagation()}>
        <div className="pulse-sheet-head">
          <h2><Sparkles size={16} /> Your interests</h2>
          <button className="pulse-sheet-close" onClick={onClose} aria-label="Close settings"><X size={18} /></button>
        </div>
        <p className="pulse-sheet-lede">
          Tap a topic to tell Pulse what you enjoy. This only shapes the order quizzes appear in —
          every feature stays available either way. Your interests are private: only you can see them.
        </p>
        <label className="pulse-sheet-toggle">
          <span>
            <b>Personalized recommendations</b>
            <small>Ranks quizzes by your interests. Turn off to keep everything in neutral order.</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            checked={profile?.personalization ?? true}
            disabled={busy}
            onChange={e => onTogglePersonalization(e.target.checked)}
          />
        </label>
        <div className="pulse-topic-grid" role="group" aria-label="Topics">
          {TOPIC_KEYS.map(t => {
            const state = chipState(t)
            const meta = TOPICS[t]
            return (
              <button
                key={t}
                className={`pulse-topic-chip ${state}`}
                disabled={busy || profile?.personalization === false}
                aria-pressed={state !== 'neutral'}
                title={state === 'select' ? 'Enjoying — tap for “not for me”, again to clear'
                  : state === 'avoid' ? 'Not for me — tap to clear' : 'Tap if you enjoy this topic'}
                onClick={() => onCycleTopic(t)}
              >
                <span aria-hidden="true">{meta.emoji}</span> {meta.label}
                {state === 'select' && <span className="pulse-topic-state" aria-hidden="true">✓</span>}
                {state === 'avoid' && <span className="pulse-topic-state" aria-hidden="true">✕</span>}
              </button>
            )
          })}
        </div>
        {profile?.personalization === false && (
          <p className="pulse-quiet">Personalization is off — your topic choices are paused and nothing new is learned.</p>
        )}
        <div className="pulse-sheet-foot">
          <button className="pulse-danger-link" disabled={busy} onClick={onReset}>
            Reset my interest profile
          </button>
          <p className="pulse-quiet">Resetting clears what Pulse has learned. Your votes, quiz results and milestones stay.</p>
        </div>
      </div>
    </div>
  )
}

/**
 * Campus Pulse (nav label "Campus Pulse"): the daily check-in, the finite
 * "Am I the Only One?" deck, deterministic personality quizzes, threshold-
 * guarded insights and server-verified milestones. The server RPCs own every
 * number this page shows; the client never aggregates itself, and visitors
 * get the join state instead of partial features.
 *
 * 2.0 additions ride ON TOP of that model: presentation-order ranking only
 * (rankQuizzes), a private interest profile touched through server RPCs, and
 * fire-and-forget whitelisted analytics. No authoritative number ever moved
 * to the client.
 */
type OutcomeState = {
  quiz: PulseQuizSummary
  resultKey: number
  label: string
  emoji: string
  blurb: string
  pointsAwarded?: number
  firstAttempt?: boolean
  isSavedReview?: boolean
  offlineQueued?: boolean
  sampleSize?: number
  minSample?: number
  distribution?: PulseQuizDistItem[] | null
  playKey: string
}

type PulseFeedTab = 'feed' | 'quizzes' | 'polls' | 'takes' | 'stats'

export default function Pulse({ identity, configured, isMember, requireAuth, notify, onSharePost, onOpenLeaderboard }: Props) {
  const [feedTab, setFeedTab] = useState<PulseFeedTab>('feed')
  const [daily, setDaily] = useState<PulseDailyView | null>(null)
  const [dailyEmpty, setDailyEmpty] = useState(false)
  const [statements, setStatements] = useState<PulseStatementCard[]>([])
  const [sectionErrors, setSectionErrors] = useState<{ deck?: string; quizzes?: string; insights?: string }>({})
  const [quizzes, setQuizzes] = useState<PulseQuizSummary[]>([])
  const [attempts, setAttempts] = useState<PulseAttemptRow[]>([])
  const [insights, setInsights] = useState<PulseInsight[]>([])
  const [milestones, setMilestones] = useState<PulseMilestoneRow[]>([])
  const [engagement, setEngagement] = useState<PulseEngagement | null>(null)
  const [profile, setProfile] = useState<InterestProfile | null>(null)
  const [activeQuiz, setActiveQuiz] = useState<{ quiz: PulseQuizSummary; answers: (number | null)[]; step: number } | null>(null)
  const [outcome, setOutcome] = useState<OutcomeState | null>(null)
  const [pickingOption, setPickingOption] = useState<number | null>(null)
  const [quizSubmitError, setQuizSubmitError] = useState<string | null>(null)
  const [completedOpen, setCompletedOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [reportTarget, setReportTarget] = useState<{ statementId: string; text: string } | null>(null)
  const [copied, setCopied] = useState(false)
  const [justVoted, setJustVoted] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [feedbackGiven, setFeedbackGiven] = useState<string | null>(null)
  /* deck state */
  const [deckPos, setDeckPos] = useState<number | null>(null)
  const [flying, setFlying] = useState<{ id: string; dir: 'left' | 'right' | 'tap' } | null>(null)
  const [drag, setDrag] = useState<{ id: string; dx: number } | null>(null)
  const flight = useRef(0)
  const dragStart = useRef<{ id: string; x: number } | null>(null)
  const viewed = useRef<Set<string>>(new Set())
  const pickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const shareTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const answeringLockRef = useRef(false)
  const submittingQuizRef = useRef<string | null>(null)
  const sessionAttemptsRef = useRef<PulseAttemptRow[]>([])

  useEffect(() => () => {
    if (pickTimerRef.current) clearTimeout(pickTimerRef.current)
    if (shareTimerRef.current) clearTimeout(shareTimerRef.current)
  }, [])

  // opening a quiz or landing on its result must bring that card into view —
  // the Personality section sits below the statement deck (≈1.3k px of scroll
  // on a 390×780 phone frame), so a tile tap otherwise has no visible effect.
  const quizCardRef = useRef<HTMLDivElement | null>(null)
  const resultCardRef = useRef<HTMLDivElement | null>(null)
  const activeQuizId = activeQuiz?.quiz.id ?? null
  useEffect(() => {
    const el = outcome ? resultCardRef.current : quizCardRef.current
    if ((activeQuizId || outcome) && el) {
      el.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' })
    }
  }, [activeQuizId, outcome])

  // Paint instantly from per-user offline snapshot while network refreshes, and reset on account switch
  useEffect(() => {
    sessionAttemptsRef.current = []
    answeringLockRef.current = false
    submittingQuizRef.current = null
    setActiveQuiz(null)
    setOutcome(null)
    if (!identity?.id) return
    let cancelled = false
    void Promise.all([readPulseSnapshot(identity.id), readOutbox(identity.id)]).then(([snap, outbox]) => {
      if (cancelled || !snap) return
      setDaily(prev => prev ?? snap.daily)
      setDailyEmpty(prev => prev || snap.dailyEmpty)
      setStatements(prev => (prev.length ? prev : snap.statements))
      setQuizzes(prev => (prev.length ? prev : snap.quizzes))
      setAttempts(prev => mergeAttemptsWithOutbox(prev.length ? prev : snap.attempts, outbox, sessionAttemptsRef.current))
      setInsights(prev => (prev.length ? prev : snap.insights))
      setMilestones(prev => (prev.length ? prev : snap.milestones))
      setEngagement(prev => prev ?? snap.engagement)
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [identity?.id])

  // Persist active quiz answers locally on every step so mobile backgrounding / network drops never lose work
  useEffect(() => {
    if (!identity?.id || !activeQuiz) return
    saveQuizDraft(identity.id, {
      quizId: activeQuiz.quiz.id,
      version: activeQuiz.quiz.version,
      answers: activeQuiz.answers,
      step: activeQuiz.step,
      updatedAt: Date.now(),
    })
  }, [identity?.id, activeQuiz])

  /* ---------------------------------------------------------------- */
  /* Loading — the interest profile rides the same allSettled flight   */
  /* ---------------------------------------------------------------- */
  const load = useCallback(async () => {
    if (!configured || !isMember || !identity) { setLoading(false); return }
    const ticket = ++flight.current
    setError(null)
    const [dailyRes, deckRes, quizRes, insightRes, milestoneRes, attemptRes, profileRes, engagementRes, outboxItems] = await Promise.all([
      Promise.allSettled([
        db.pulseEnsureDaily(),
        db.pulseStatements(),
        db.pulseQuizList(),
        db.pulseInsights(),
        db.pulseMilestonesMine(),
        db.pulseMyAttempts(),
        db.pulseProfileGet(),
        db.pulseMyEngagement(),
      ]),
      readOutbox(identity.id),
    ]).then(([settled, outbox]) => [...settled, outbox] as const)
    if (ticket !== flight.current) return   // a reload raced this response — discard
    const reasonOf = (r: PromiseSettledResult<unknown>): string =>
      r.status === 'rejected' ? (
        r.reason instanceof Error ? r.reason.message : String(r.reason)
      ) : ''

    const cached = await readPulseSnapshot(identity.id)
    if (ticket !== flight.current) return

    const nextDaily = dailyRes.status === 'fulfilled' ? (dailyRes.value.daily ?? null) : (cached?.daily ?? null)
    const nextDailyEmpty = dailyRes.status === 'fulfilled' ? dailyRes.value.state === 'empty' : (cached?.dailyEmpty ?? false)
    const nextStatements = deckRes.status === 'fulfilled' ? (deckRes.value.statements ?? []) : (cached?.statements ?? [])
    const nextQuizzes = quizRes.status === 'fulfilled' ? (quizRes.value.quizzes ?? []) : (cached?.quizzes ?? [])
    const serverAttempts = attemptRes.status === 'fulfilled' ? attemptRes.value : (cached?.attempts ?? [])
    const mergedAttempts = mergeAttemptsWithOutbox(serverAttempts, outboxItems, sessionAttemptsRef.current)
    const nextInsights = insightRes.status === 'fulfilled' ? (insightRes.value.insights ?? []) : (cached?.insights ?? [])
    const nextMilestones = milestoneRes.status === 'fulfilled' ? milestoneRes.value : (cached?.milestones ?? [])
    const nextEngagement = (engagementRes.status === 'fulfilled' && !('error' in engagementRes.value))
      ? engagementRes.value
      : (cached?.engagement ?? null)

    const fail = dailyRes.status === 'rejected' && !cached ? reasonOf(dailyRes) : null
    if (fail) setError(fail)
    setDaily(nextDaily)
    setDailyEmpty(nextDailyEmpty)
    setStatements(nextStatements)
    setQuizzes(nextQuizzes)
    setAttempts(mergedAttempts)
    setInsights(nextInsights)
    setMilestones(nextMilestones)
    setEngagement(nextEngagement)

    // Clear session-pending flags once the server confirms them
    const confirmedServerIds = new Set(serverAttempts.map(a => a.quizId))
    sessionAttemptsRef.current = sessionAttemptsRef.current.filter(a => !confirmedServerIds.has(a.quizId))

    if (profileRes.status === 'fulfilled') {
      const p = profileRes.value
      const interests: Record<string, number> = {}
      const explicit: Record<string, boolean> = {}
      for (const row of p.interests) { interests[row.topic] = Number(row.score); explicit[row.topic] = row.explicit }
      setProfile({ personalization: p.personalization, interests, explicit })
      if (identity?.id && p.personalization) {
        syncExplicitTopicsToScope(identity.id, interests as Partial<Record<TopicKey, number>>)
      }
    }
    setSectionErrors({
      deck: deckRes.status === 'rejected' && nextStatements.length === 0 ? reasonOf(deckRes) : undefined,
      quizzes: quizRes.status === 'rejected' && nextQuizzes.length === 0 ? reasonOf(quizRes) : undefined,
      insights: insightRes.status === 'rejected' && nextInsights.length === 0 ? reasonOf(insightRes) : undefined,
    })
    savePulseSnapshot(identity.id, {
      daily: nextDaily,
      dailyEmpty: nextDailyEmpty,
      statements: nextStatements,
      quizzes: nextQuizzes,
      attempts: mergedAttempts,
      insights: nextInsights,
      milestones: nextMilestones,
      engagement: nextEngagement,
    })
    setLoading(false)
  }, [configured, isMember, identity])

  useEffect(() => { void load() }, [load])

  // Reconcile immediately when offline queued quiz/vote/reactions replay on reconnect
  useEffect(() => {
    if (!identity?.id) return
    const onSynced = () => {
      setOutcome(cur => (cur?.offlineQueued ? { ...cur, offlineQueued: false } : cur))
      void load()
    }
    window.addEventListener('campus:outbox-synced', onSynced)
    return () => window.removeEventListener('campus:outbox-synced', onSynced)
  }, [identity?.id, load])

  /* one honest 'pulse_question_viewed' per instance per visit */
  useEffect(() => {
    if (daily && !viewed.current.has(daily.instanceId)) {
      viewed.current.add(daily.instanceId)
      db.pulseEventLog('pulse_question_viewed', 'pulse_question', daily.instanceId, { category: daily.category })
    }
  }, [daily])

  const awarded = useMemo(() => new Set(milestones.map(m => m.key)), [milestones])
  // Latest attempt keyed by quizId (version-agnostic so editing a quiz never
  // forces everyone who already completed it to see it as brand-new).
  const myAttemptsByQuizId = useMemo(() => {
    const map = new Map<string, PulseAttemptRow>()
    const sorted = [...attempts].sort((a, b) => (a.at < b.at ? 1 : -1))
    for (const a of sorted) {
      if (!map.has(a.quizId)) map.set(a.quizId, a)
    }
    return map
  }, [attempts])

  /* ---------------------------------------------------------------- */
  /* 2.0 ranking — presentation order ONLY (never authoritative)       */
  /* ---------------------------------------------------------------- */
  const ranked = useMemo(() => {
    if (quizzes.length === 0) return []
    const lastAttempt = [...attempts].sort((a, b) => (a.at < b.at ? 1 : -1))[0] ?? null
    const lastCategory = lastAttempt ? quizzes.find(q => q.id === lastAttempt.quizId)?.category ?? null : null
    return rankQuizzes({
      scopeKey: identity?.id ?? 'platform',
      date: new Date().toISOString().slice(0, 10),
      quizzes: quizzes.map(q => ({
        id: q.id,
        title: q.title,
        category: q.category,
        questionCount: q.questions.length,
        attemptCount: attempts.filter(a => a.quizId === q.id).length,
        lastAttemptDate: attempts.filter(a => a.quizId === q.id).sort((a, b) => (a.at < b.at ? 1 : -1))[0]?.at.slice(0, 10) ?? null,
      })),
      profile: profile ?? NEUTRAL_PROFILE,
      lastCompletedCategory: lastCategory,
    })
  }, [quizzes, attempts, profile, identity])
  const { pending: pendingQuizzes, completed: completedQuizzes } = useMemo(
    () => partitionQuizzes(ranked),
    [ranked],
  )
  const quizById = useMemo(() => new Map(quizzes.map(q => [q.id, q])), [quizzes])

  /* ---- vote / skip (double-tap safe: server keeps the FIRST vote) ---- */
  const vote = async (optionIndex: number) => {
    if (!daily || pending || daily.myVote !== null) return
    setPending(true)
    setDaily({ ...daily, myVote: optionIndex })   // instant feedback, server corrects below
    setJustVoted(true)
    setTimeout(() => setJustVoted(false), 1600)
    try {
      navigator.vibrate?.(8)
    } catch { /* haptics are best-effort only */ }
    try {
      const res = await db.pulseVote(daily.instanceId, optionIndex)
      if (res.error) throw new Error(res.error)
      if (res.daily) setDaily(res.daily)
      db.pulseEventLog('pulse_question_answered', 'pulse_question', daily.instanceId, { category: daily.category })
      void load()   // milestones may have newly landed
    } catch (voteError) {
      if (identity?.id && isLikelyNetworkError(voteError)) {
        await enqueueOutboxAction({
          key: `pulse_vote:${identity.id}:${daily.instanceId}`,
          kind: 'pulse_vote',
          userId: identity.id,
          instanceId: daily.instanceId,
          optionIndex,
          queuedAt: Date.now(),
        })
        notify('Saved offline — your vote syncs automatically when back online.')
      } else {
        setDaily(v => (v && v.instanceId === daily.instanceId ? { ...v, myVote: null } : v))   // roll back
        notify(db.friendlyMessage(voteError))
      }
    } finally {
      setPending(false)
    }
  }

  const skipDaily = async () => {
    if (!daily || pending) return
    setPending(true)
    try {
      await db.pulseSkip(daily.instanceId)
      db.pulseEventLog('pulse_question_skipped', 'pulse_question', daily.instanceId, { category: daily.category })
      notify('Skipped for today — no streak lost.')
    } catch (skipError) {
      notify(db.friendlyMessage(skipError))
    } finally {
      setPending(false)
    }
  }

  /* ---- statement reactions (changeable, one per user per statement) ---- */
  const react = async (card: PulseStatementCard, idx: number) => {
    const next = card.my === idx ? null : idx   // tap own reaction again to clear
    setStatements(list => list.map(c => c.id === card.id ? {
      ...c, my: next, counts: next === null ? c.counts.map((n, i) => (i === card.my ? Math.max(0, n - 1) : n)) : c.counts.map((n, i) => (i === card.my ? Math.max(0, n - 1) : i === idx ? n + 1 : n)),
    } : c))
    try {
      const res = await db.pulseReact(card.id, next)
      if (res.error) throw new Error(res.error)
      setStatements(list => list.map(c => c.id === card.id
        ? { ...c, my: res.my ?? null, counts: (res.counts ?? c.counts).map(Number) }
        : c))
      if (next !== null) void load()   // Campus Voice milestone may have landed
    } catch (reactError) {
      if (identity?.id && isLikelyNetworkError(reactError)) {
        await enqueueOutboxAction({
          key: `pulse_react:${identity.id}:${card.id}`,
          kind: 'pulse_react',
          userId: identity.id,
          statementId: card.id,
          reaction: next,
          queuedAt: Date.now(),
        })
        notify('Reaction saved offline — syncs automatically on reconnect.')
      } else {
        setStatements(list => list.map(c => c.id === card.id ? { ...c, my: card.my, counts: card.counts } : c))
        notify(db.friendlyMessage(reactError))
      }
    }
  }

  /* ---- swipe deck helpers ------------------------------------------ */
  /* After a reaction the card flies out and the deck advances. A card the
   * user later un-reacts from the recap list is already behind deckPos, so
   * it lives on in the recap (where it can be re-reacted) rather than
   * re-entering the deck — the deck stays a forward-only daily ritual. */
  const advanceDeck = (cardId: string, dir: 'left' | 'right' | 'tap') => {
    if (prefersReducedMotion()) { setDeckPos(p => (p ?? 0) + 1); return }
    setFlying({ id: cardId, dir })
    setTimeout(() => {
      setDeckPos(p => (p ?? 0) + 1)
      setFlying(null)
      setDrag(null)
    }, 240)
  }
  const deckReact = (card: PulseStatementCard, idx: number, dir: 'left' | 'right' | 'tap') => {
    void react(card, idx)
    advanceDeck(card.id, dir)
  }
  const onCardPointerDown = (e: ReactPointerEvent<HTMLElement>, card: PulseStatementCard) => {
    if (flying || card.my !== null) return
    dragStart.current = { id: card.id, x: e.clientX }
    ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
  }
  const onCardPointerMove = (e: ReactPointerEvent<HTMLElement>, card: PulseStatementCard) => {
    const d = dragStart.current
    if (!d || d.id !== card.id || flying) return
    setDrag({ id: card.id, dx: e.clientX - d.x })
  }
  const onCardPointerUp = (e: ReactPointerEvent<HTMLElement>, card: PulseStatementCard) => {
    const d = dragStart.current
    dragStart.current = null
    if (!d || d.id !== card.id || flying) return
    const dx = drag?.id === card.id ? drag.dx : 0
    setDrag(null)
    if (dx > 72) deckReact(card, 0, 'right')        // Same
    else if (dx < -72) deckReact(card, 2, 'left')   // Not me
    // small drags just spring back
  }

  // start the deck at the first not-yet-reacted statement (returns resume
  // cleanly across reloads without ever rewinding past taken cards)
  useEffect(() => {
    if (deckPos === null && statements.length > 0) {
      const first = statements.findIndex(s => s.my === null)
      setDeckPos(first === -1 ? statements.length : first)
    }
  }, [statements, deckPos])

  /* ---- quiz flow (offline-safe, race-guarded, zero manual "Done" click) ---- */
  const startQuiz = async (quiz: PulseQuizSummary, opts?: { fresh?: boolean }) => {
    if (!requireAuth('complete a Campus Personality quiz')) return
    if (pickTimerRef.current) clearTimeout(pickTimerRef.current)
    answeringLockRef.current = false
    db.pulseEventLog('quiz_opened', 'quiz', quiz.id, { category: quiz.category })
    setPickingOption(null)
    setQuizSubmitError(null)
    setOutcome(null)

    if (!opts?.fresh && identity?.id) {
      const draft = await readQuizDraft(identity.id, quiz.id, quiz.version)
      if (draft && draft.answers.length === quiz.questions.length) {
        const clampedStep = Math.max(0, Math.min(draft.step, quiz.questions.length - 1))
        setActiveQuiz({ quiz, answers: draft.answers, step: clampedStep })
        if (clampedStep > 0) notify(`Resumed from question ${clampedStep + 1}`)
        return
      }
    } else if (opts?.fresh && identity?.id) {
      clearQuizDraft(identity.id)
    }
    setActiveQuiz({ quiz, answers: quiz.questions.map(() => null), step: 0 })
  }

  const viewCompletedResult = async (quiz: PulseQuizSummary, attempt: PulseAttemptRow) => {
    const matched = quiz.results.find(r => r.resultKey === attempt.resultKey) ?? quiz.results[0]
    if (!matched) { void startQuiz(quiz); return }
    const outbox = identity?.id ? await readOutbox(identity.id) : []
    const isPendingSync = outbox.some(a => a.kind === 'pulse_quiz' && a.quizId === quiz.id)
    setActiveQuiz(null)
    setQuizSubmitError(null)
    setFeedbackGiven(null)
    setOutcome({
      quiz,
      resultKey: matched.resultKey,
      label: matched.label,
      emoji: matched.emoji,
      blurb: matched.blurb,
      isSavedReview: !isPendingSync,
      offlineQueued: isPendingSync,
      playKey: `review-${quiz.id}-${Date.now()}`,
    })
    try {
      const stats = await db.pulseQuizStats(quiz.id)
      if (!stats.error) {
        setOutcome(cur => (cur && cur.quiz.id === quiz.id
          ? { ...cur, sampleSize: stats.sampleSize, minSample: stats.minSample, distribution: stats.distribution }
          : cur))
      }
    } catch { /* saved result still renders cleanly without distribution */ }
  }

  const stepBackQuiz = () => {
    if (!activeQuiz || busy || answeringLockRef.current || activeQuiz.step === 0) return
    if (pickTimerRef.current) clearTimeout(pickTimerRef.current)
    setPickingOption(null)
    setQuizSubmitError(null)
    setActiveQuiz({ ...activeQuiz, step: activeQuiz.step - 1 })
  }

  const answerQuestion = (optionIndex: number) => {
    if (!activeQuiz || busy || pickingOption !== null || answeringLockRef.current) return
    answeringLockRef.current = true
    try { navigator.vibrate?.(8) } catch { /* best effort */ }
    setQuizSubmitError(null)
    const quizSnap = activeQuiz.quiz
    const stepSnap = activeQuiz.step
    const answers = activeQuiz.answers.slice()
    answers[stepSnap] = optionIndex
    const isLast = stepSnap >= quizSnap.questions.length - 1
    const advance = () => {
      answeringLockRef.current = false
      setPickingOption(null)
      if (!isLast) {
        setActiveQuiz(cur => (cur && cur.quiz.id === quizSnap.id ? { ...cur, answers, step: stepSnap + 1 } : cur))
        return
      }
      setActiveQuiz(cur => (cur && cur.quiz.id === quizSnap.id ? { ...cur, answers } : cur))
      void finishQuiz(quizSnap, answers)
    }
    if (prefersReducedMotion()) {
      advance()
      return
    }
    setPickingOption(optionIndex)
    pickTimerRef.current = setTimeout(advance, 150)
  }

  const recordCompletedAttempt = (quiz: PulseQuizSummary, resultKey: number) => {
    const row: PulseAttemptRow = {
      quizId: quiz.id,
      version: quiz.version,
      resultKey,
      at: new Date().toISOString(),
    }
    sessionAttemptsRef.current = mergeAttemptsWithOutbox(sessionAttemptsRef.current, [], [row])
    setAttempts(prev => mergeAttemptsWithOutbox(prev, [], [row]))
  }

  const finishQuiz = async (quiz: PulseQuizSummary, answers: (number | null)[]) => {
    if (answers.some(a => a === null) || !identity) return
    const submitKey = `${quiz.id}:${quiz.version}`
    if (submittingQuizRef.current === submitKey) return
    submittingQuizRef.current = submitKey
    setBusy(true)
    setQuizSubmitError(null)
    clearQuizDraft(identity.id)

    const numericAnswers = answers as number[]
    const localKey = quizScore(quiz.questions, numericAnswers, quiz.results.length)
    const fallbackMatched = localKey !== null ? quiz.results.find(r => r.resultKey === localKey) : undefined

    const completeOffline = async () => {
      if (localKey === null || !fallbackMatched) return false
      await enqueueOutboxAction({
        key: `pulse_quiz:${identity.id}:${quiz.id}`,
        kind: 'pulse_quiz',
        userId: identity.id,
        quizId: quiz.id,
        version: quiz.version,
        answers: numericAnswers,
        resultKey: localKey,
        queuedAt: Date.now(),
      })
      recordCompletedAttempt(quiz, localKey)
      setOutcome({
        quiz,
        resultKey: localKey,
        label: fallbackMatched.label,
        emoji: fallbackMatched.emoji,
        blurb: fallbackMatched.blurb,
        offlineQueued: true,
        playKey: `offline-${quiz.id}-${Date.now()}`,
      })
      setFeedbackGiven(null)
      setActiveQuiz(null)
      notify('Quiz finished & saved locally — will sync as soon as internet connects.')
      return true
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      try {
        if (await completeOffline()) return
      } finally {
        submittingQuizRef.current = null
        setBusy(false)
      }
    }

    try {
      const res = await db.pulseQuizSubmit(quiz.id, quiz.version, numericAnswers)
      if (res.error || res.label === undefined) throw new Error(res.error ?? 'The quiz could not be scored.')
      const finalKey = res.resultKey ?? 0
      recordCompletedAttempt(quiz, finalKey)
      setOutcome({
        quiz,
        resultKey: finalKey,
        label: res.label,
        emoji: res.emoji ?? '🙂',
        blurb: res.blurb ?? '',
        pointsAwarded: res.pointsAwarded ?? 0,
        firstAttempt: res.firstAttempt,
        offlineQueued: false,
        sampleSize: res.sampleSize,
        minSample: res.minSample,
        distribution: res.distribution,
        playKey: `done-${quiz.id}-${Date.now()}`,
      })
      setFeedbackGiven(null)
      setActiveQuiz(null)
      db.pulseEventLog('quiz_completed', 'quiz', quiz.id, { resultKey: finalKey, category: quiz.category })
      void load()
    } catch (quizError) {
      if (isLikelyNetworkError(quizError) && await completeOffline()) return
      // Non-network rejection (e.g. account lock / quiz expired): keep answers & show Retry
      const msg = db.friendlyMessage(quizError)
      setQuizSubmitError(msg)
      notify(msg)
    } finally {
      submittingQuizRef.current = null
      setBusy(false)
    }
  }

  const shareResult = (text: string) => {
    db.pulseEventLog('quiz_shared', 'quiz', outcome?.quiz.id ?? null, { category: outcome?.quiz.category })
    if (onSharePost && onSharePost(text)) { notify('Take it into the composer to post.'); return }
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true)
      if (shareTimerRef.current) clearTimeout(shareTimerRef.current)
      shareTimerRef.current = setTimeout(() => setCopied(false), 1800)
      notify('Result copied — paste it anywhere on CAMPUS.')
    }, () => notify('Could not copy the result.'))
  }

  /* result-screen feedback — gentle implicit signals (like/dislike), never
   * an explicit interest claim; the server rate-limits and stays bounded */
  const sendResultFeedback = async (value: 'like' | 'dislike') => {
    if (!outcome || feedbackGiven) return
    setFeedbackGiven(outcome.quiz.id)
    try {
      const res = await db.pulseInterestSignal(outcome.quiz.category, value)
      if (res.error) throw new Error(res.error)
      db.pulseEventLog('quiz_feedback_submitted', 'quiz', outcome.quiz.id, { topic: outcome.quiz.category, value })
      notify('Noted — more quizzes like this one are coming your way.')
    } catch (feedbackError) {
      setFeedbackGiven(null)
      notify(db.friendlyMessage(feedbackError))
    }
  }

  /* ---- settings sheet actions (server-authoritative, optimistic UI) ---- */
  const refreshProfile = useCallback(async () => {
    try {
      const p = await db.pulseProfileGet()
      const interests: Record<string, number> = {}
      const explicit: Record<string, boolean> = {}
      for (const row of p.interests) { interests[row.topic] = Number(row.score); explicit[row.topic] = row.explicit }
      setProfile({ personalization: p.personalization, interests, explicit })
    } catch { /* the sheet still shows the last known state */ }
  }, [])

  const cycleTopic = async (topic: TopicKey) => {
    const current: ChipState = profile?.explicit[topic]
      ? ((profile.interests[topic] ?? 0.5) >= 0.5 ? 'select' : 'avoid')
      : 'neutral'
    const next: ChipState = current === 'select' ? 'avoid' : current === 'avoid' ? 'neutral' : 'select'
    // optimistic mirror (bounded, same rules the server applies)
    setProfile(p => {
      if (!p) return p
      const interests = { ...p.interests }
      const explicit = { ...p.explicit }
      const nextScore = next === 'neutral' ? undefined : nextInterestScore(interests[topic] ?? null, next)
      if (nextScore === undefined) { delete interests[topic]; explicit[topic] = false }
      else { interests[topic] = nextScore; explicit[topic] = true }
      if (identity?.id) {
        syncExplicitTopicsToScope(identity.id, { [topic]: nextScore ?? 0.2 } as Partial<Record<TopicKey, number>>)
      }
      return { ...p, interests, explicit }
    })
    try {
      const res = await db.pulseInterestSignal(topic, next)
      if (res.error) throw new Error(res.error)
      db.pulseEventLog('topic_interest_updated', 'topic', null, { topic, signal: next })
      if (!res.ignored) notify(next === 'select' ? `${TOPICS[topic].label}: you'll see more of this`
        : next === 'avoid' ? `${TOPICS[topic].label}: we'll ease off this`
        : `${TOPICS[topic].label}: back to neutral`)
    } catch (topicError) {
      notify(db.friendlyMessage(topicError))
      void refreshProfile()
    }
  }

  const togglePersonalization = async (on: boolean) => {
    setProfile(p => (p ? { ...p, personalization: on } : p))
    try {
      await db.pulsePrefsSet(on)
      db.pulseEventLog('topic_interest_updated', 'pref', null, { personalization: on })
      notify(on ? 'Personalization is on.' : 'Personalization is off — every feature stays, the order is just neutral.')
    } catch (prefError) {
      notify(db.friendlyMessage(prefError))
      void refreshProfile()
    }
  }

  const resetProfile = async () => {
    try {
      await db.pulseProfileReset()
      setProfile(p => (p ? { ...p, interests: {}, explicit: {} } : p))
      db.pulseEventLog('topic_interest_updated', 'reset', null)
      notify('Your interest profile was cleared.')
    } catch (resetError) {
      notify(db.friendlyMessage(resetError))
    }
  }

  /* ---- gate: not connected / signed out ---- */
  if (!configured) {
    return (
      <div className="pulse-page">
        <div className="pulse-empty-card">
          <Sparkles size={22} />
          <h2>Campus Pulse</h2>
          <p>CAMPUS is not connected right now, so today's Pulse can't load. Try again once you're back online.</p>
        </div>
      </div>
    )
  }
  if (!isMember) {
    return (
      <div className="pulse-page">
        <div className="pulse-empty-card">
          <Sparkles size={22} />
          <h2>Campus Pulse</h2>
          <p>One question a day, relatable statements, personality quizzes and real campus insights. Join CAMPUS to take part.</p>
          <button className="primary-button" onClick={() => requireAuth('answer today\'s Pulse', 'Campus Pulse')}>Join CAMPUS</button>
        </div>
      </div>
    )
  }

  /* deck rendering pieces */
  const deckRemaining = deckPos === null ? statements.length : Math.max(0, statements.length - deckPos)
  const topCard = deckPos !== null ? statements[deckPos] : undefined
  const nextCard = deckPos !== null ? statements[deckPos + 1] : undefined
  const reactedCards = statements.filter(s => s.my !== null)
  const topTransform: CSSProperties | undefined = (() => {
    if (flying && topCard && flying.id === topCard.id) return undefined   // CSS animation class drives it
    if (drag && topCard && drag.id === topCard.id) {
      return { transform: `translateX(${drag.dx}px) rotate(${drag.dx * 0.02}deg)`, transition: 'none' }
    }
    return undefined
  })()

  const dailyFeedCard = loading ? (
    <div className="pulse-card pulse-skel-card" aria-hidden="true">
      <span className="pulse-skel" style={{ width: '48%', height: 18 }} />
      <span className="pulse-skel" style={{ width: '82%', height: 22 }} />
      <span className="pulse-skel" style={{ width: '100%', height: 46 }} />
      <span className="pulse-skel" style={{ width: '100%', height: 46 }} />
    </div>
  ) : error && !daily ? (
    <div className="pulse-card pulse-empty-card small">
      <p>Campus Pulse could not load today's question.</p>
      <p className="pulse-err">{error}</p>
      <button className="secondary-button" onClick={() => void load()}>Try again</button>
    </div>
  ) : dailyEmpty && !daily ? (
    <div className="pulse-card pulse-empty-card small">
      <p>No poll is scheduled right now — check back tomorrow.</p>
    </div>
  ) : daily ? (
    <article className={`pulse-card pulse-feed-card pulse-daily ${daily.status === 'closed' ? 'closed' : ''} ${justVoted ? 'confirmed' : ''}`}>
      <div className="pulse-social-meta">
        <span className="pulse-social-avatar" aria-hidden="true">⚡</span>
        <div className="pulse-social-who">
          <b>Campus Pulse</b>
          <span>{endsLabel(daily.endsAt)} · {topicMeta(daily.category).label}</span>
        </div>
        {engagement && engagement.dailyPointsReward > 0 && daily.myVote === null && daily.status !== 'closed' && (
          <span className="pulse-feed-xp">+{engagement.dailyPointsReward} pts</span>
        )}
      </div>
      <h3 className="pulse-question pulse-feed-question">{daily.question}</h3>
      {daily.myVote === null && daily.status !== 'closed' ? (
        <>
          <div className="pulse-options">
            {daily.options.map((opt, i) => (
              <button
                key={i}
                className="pulse-option pulse-feed-option"
                style={{ '--i': i } as CSSProperties}
                disabled={pending || busy}
                onClick={() => void vote(i)}
              >
                <span className="pulse-option-emoji" aria-hidden="true">{opt.emoji}</span>
                <span>{opt.label}</span>
              </button>
            ))}
          </div>
          <div className="pulse-feed-foot">
            <span className="pulse-feed-foot-meta">
              <Users size={13} aria-hidden="true" />
              {daily.responsesTotal} vote{daily.responsesTotal === 1 ? '' : 's'}
              {daily.responsesTotal < daily.minSample ? ` · unlocks at ${daily.minSample}` : ''}
            </span>
            <button className="pulse-skip-inline" disabled={pending} onClick={() => void skipDaily()}>
              Skip today
            </button>
          </div>
        </>
      ) : (
        <>
          <PulseResults daily={daily} />
          <div className="pulse-feed-foot">
            <span className="pulse-feed-foot-meta">
              <Users size={13} aria-hidden="true" />
              {daily.responsesTotal} vote{daily.responsesTotal === 1 ? '' : 's'} · {endsLabel(daily.endsAt)}
            </span>
            {daily.myVote !== null ? (
              <span className="pulse-feed-voted-pill"><Check size={12} aria-hidden="true" /> Voted</span>
            ) : (
              <span className="pulse-quiet">Closed</span>
            )}
          </div>
        </>
      )}
    </article>
  ) : null

  const swipeDeckCard = loading ? (
    <span className="pulse-skel" style={{ width: '100%', height: 112 }} />
  ) : sectionErrors.deck ? (
    <div className="pulse-card pulse-empty-card small">
      <p>Hot takes could not load right now.</p>
      <p className="pulse-quiet">{sectionErrors.deck}</p>
    </div>
  ) : statements.length === 0 ? (
    <div className="pulse-card pulse-empty-card small"><p>New relatable hot takes drop tomorrow.</p></div>
  ) : deckRemaining > 0 && topCard ? (
    <div className="pulse-deck2" aria-label={`Hot takes deck — ${deckRemaining} of ${statements.length} left today`}>
      {nextCard && (
        <article key={nextCard.id} className="pulse-card pulse-feed-card pulse-statement pulse-deck-under" aria-hidden="true">
          <p className="pulse-statement-text">“{nextCard.text}”</p>
        </article>
      )}
      <article
        key={topCard.id}
        className={[
          'pulse-card', 'pulse-feed-card', 'pulse-statement', 'pulse-deck-top',
          flying?.id === topCard.id ? `fly-${flying.dir}` : '',
          drag?.id === topCard.id ? 'dragging' : '',
        ].filter(Boolean).join(' ')}
        style={topTransform}
        onPointerDown={e => onCardPointerDown(e, topCard)}
        onPointerMove={e => onCardPointerMove(e, topCard)}
        onPointerUp={e => onCardPointerUp(e, topCard)}
        onPointerCancel={e => onCardPointerUp(e, topCard)}
      >
        <div className="pulse-social-meta">
          <span className="pulse-social-avatar subtle" aria-hidden="true">💬</span>
          <div className="pulse-social-who">
            <b>Am I the Only One?</b>
            <span>Anonymous · {deckRemaining} of {statements.length} left</span>
          </div>
          <button
            className="pulse-report"
            onClick={() => setReportTarget({ statementId: topCard.id, text: topCard.text })}
            aria-label="Report this statement"
          >
            <Flag size={15} />
          </button>
        </div>
        <p className="pulse-statement-text">“{topCard.text}”</p>
        <div className="pulse-reactions">
          {PULSE_REACTIONS.map((r, i) => (
            <button
              key={i}
              className={`pulse-reaction big ${topCard.my === i ? 'mine' : ''}`}
              onClick={() => deckReact(topCard, i, i === 0 ? 'right' : i === 2 ? 'left' : 'tap')}
              aria-pressed={topCard.my === i}
            >
              <span aria-hidden="true">{r.emoji}</span>
              <span className="pulse-reaction-count">{topCard.counts[i] ?? 0}</span>
              <span className="sr-only">{r.label}</span>
            </button>
          ))}
        </div>
        <div className="pulse-feed-foot">
          <span className="pulse-feed-foot-meta">Swipe → same · ← not me</span>
          {reactedCards.length > 0 && feedTab === 'feed' && (
            <button type="button" className="pulse-skip-inline" onClick={() => setFeedTab('takes')}>
              Your takes ({reactedCards.length}) →
            </button>
          )}
        </div>
      </article>
    </div>
  ) : (
    <div className="pulse-card pulse-empty-card small pulse-deck-done">
      <p><b>You’ve seen today’s hot takes!</b></p>
      <p className="pulse-quiet">Fresh relatable statements drop tomorrow.</p>
    </div>
  )

  const renderQuizSocialCard = (rq: (typeof pendingQuizzes)[number]) => {
    const quiz = quizById.get(rq.id)
    if (!quiz) return null
    const theme = topicTheme(quiz.category)
    const meta = topicMeta(quiz.category)
    const reward = engagement?.quizPointsReward ?? 0
    return (
      <article
        key={quiz.id}
        className="pulse-card pulse-feed-card pulse-quiz-feedcard"
        style={{ '--pt-ring': theme.ring } as CSSProperties}
      >
        <div className="pulse-social-meta">
          <span className="pulse-social-avatar" style={{ background: theme.grad, color: '#fff' }} aria-hidden="true">
            {meta.emoji}
          </span>
          <div className="pulse-social-who">
            <b>Campus Quiz · {meta.label}</b>
            <span>{quiz.questions.length} quick picks · {quizDurationLabel(quiz.questions.length)}</span>
          </div>
          {reward > 0 && <span className="pulse-feed-xp">+{reward} pts</span>}
        </div>
        <h3 className="pulse-question pulse-feed-question">{quiz.title}</h3>
        <div className="pulse-feed-foot">
          <span className="pulse-feed-foot-meta">
            {rq.pickedForYou ? '✦ Picked for you' : 'Reveal your campus archetype'}
          </span>
          <button
            type="button"
            className="pulse-feed-cta"
            style={{ background: theme.grad }}
            onClick={() => void startQuiz(quiz)}
          >
            Play quiz <ArrowRight size={13} aria-hidden="true" />
          </button>
        </div>
      </article>
    )
  }

  const outcomeCard = outcome ? (() => {
    const theme = topicTheme(outcome.quiz.category)
    const meta = topicMeta(outcome.quiz.category)
    const dist = outcome.distribution
    const myDistRow = dist?.find(d => d.resultKey === outcome.resultKey)
    return (
      <div className={`pulse-card pulse-quiz-result ${prefersReducedMotion() ? 'reduced' : ''}`} ref={resultCardRef} style={{ '--pt-ring': theme.ring } as CSSProperties}>
        <div className="pulse-result-hero" style={{ background: theme.grad }}>
          {!prefersReducedMotion() && (
            <QuizTopicCelebration category={outcome.quiz.category} playKey={outcome.playKey} />
          )}
          <span className="pulse-result-topic-badge">{meta.emoji} {meta.label}</span>
          <span className="pulse-result-emoji" aria-hidden="true">{outcome.emoji}</span>
          <p className="pulse-result-label">{outcome.label}</p>
          {outcome.offlineQueued ? (
            <span className="pulse-xp-toast subtle"><CloudOff size={12} aria-hidden="true" /> Saved offline · Syncs on reconnect</span>
          ) : typeof outcome.pointsAwarded === 'number' && outcome.pointsAwarded > 0 ? (
            <span className="pulse-xp-toast">+{outcome.pointsAwarded} Leaderboard pts earned · Auto-saved</span>
          ) : outcome.isSavedReview ? (
            <span className="pulse-xp-toast subtle"><CheckCircle2 size={12} aria-hidden="true" /> Saved result</span>
          ) : outcome.firstAttempt === false ? (
            <span className="pulse-xp-toast subtle"><CheckCircle2 size={12} aria-hidden="true" /> Auto-saved · Pts already claimed</span>
          ) : (
            <span className="pulse-xp-toast subtle"><CheckCircle2 size={12} aria-hidden="true" /> Auto-saved to Completed</span>
          )}
        </div>
        <p className="pulse-result-blurb">{outcome.blurb}</p>
        <p className="pulse-result-owner">
          {identity ? `${identity.name} · ` : ''}{outcome.quiz.title}
        </p>
        {dist && dist.length > 0 ? (
          <div className="pulse-result-dist" aria-label="How your campus compares">
            <div className="pulse-dist-head">
              <span>How your campus answered ({outcome.sampleSize ?? 0} students)</span>
              {myDistRow && <b>{myDistRow.share}% got {outcome.label}</b>}
            </div>
            {dist.map(d => {
              const mine = d.resultKey === outcome.resultKey
              return (
                <div key={d.resultKey} className={`pulse-dist-row ${mine ? 'mine' : ''}`}>
                  <span className="pulse-dist-label">{d.emoji} {d.label}</span>
                  <span className="pulse-dist-track" aria-hidden="true">
                    <span className="pulse-dist-fill" style={{ width: `${Math.max(4, Math.min(100, d.share))}%` }} />
                  </span>
                  <span className="pulse-dist-pct">{d.share}%</span>
                </div>
              )
            })}
          </div>
        ) : typeof outcome.sampleSize === 'number' && typeof outcome.minSample === 'number' && outcome.sampleSize < outcome.minSample ? (
          <p className="pulse-quiet pulse-dist-pending">
            Campus breakdown unlocks at {outcome.minSample} responses ({outcome.sampleSize}/{outcome.minSample} so far).
          </p>
        ) : null}
        <div className="pulse-actions">
          <button className="primary-button pulse-result-share" onClick={() => shareResult(`${outcome.emoji} ${outcome.label} — ${outcome.quiz.title}. Find your campus legend in CAMPUS Pulse.`)}>
            {onSharePost ? <><Share2 size={15}/> Share archetype</> : <><Copy size={14}/> {copied ? 'Copied' : 'Copy result'}</>}
          </button>
          {onOpenLeaderboard && (
            <button className="secondary-button" onClick={onOpenLeaderboard}>
              <Trophy size={14} /> Leaderboard
            </button>
          )}
          <button className="pulse-skip" onClick={() => void startQuiz(outcome.quiz, { fresh: true })}>
            <RotateCcw size={13} /> Retake
          </button>
        </div>
        {feedbackGiven !== outcome.quiz.id ? (
          <div className="pulse-feedback" role="group" aria-label="Was this quiz interesting?">
            <span className="pulse-quiet">More like this?</span>
            <button className="pulse-feedback-btn" onClick={() => void sendResultFeedback('like')} aria-label="More like this">👍</button>
            <button className="pulse-feedback-btn" onClick={() => void sendResultFeedback('dislike')} aria-label="Less like this">👎</button>
          </div>
        ) : (
          <p className="pulse-quiet pulse-feedback-noted">Noted — thanks for steering your recommendations.</p>
        )}
        <p className="pulse-quiz-fineprint">Saved automatically — no Done tap needed.</p>
      </div>
    )
  })() : null

  const insightsListView = loading ? (
    <span className="pulse-skel" style={{ width: '100%', height: 88 }} />
  ) : sectionErrors.insights ? (
    <div className="pulse-card pulse-empty-card small">
      <p>Insights could not load right now.</p>
      <p className="pulse-quiet">{sectionErrors.insights}</p>
    </div>
  ) : insights.length === 0 ? (
    <div className="pulse-card pulse-empty-card small">
      <p>No insights yet this week.</p>
      <p className="pulse-quiet">Insights appear once enough of your campus takes part — nothing is estimated or invented.</p>
    </div>
  ) : (
    <div className="pulse-insights">
      {insights.map((ins, i) => {
        const view = formatInsight(ins as unknown as Record<string, unknown>)
        if (!view) return null
        const sampleP = view.min > 0 ? Math.max(0, Math.min(1, view.sample / view.min)) : 1
        return (
          <article key={`${ins.key}:${i}`} className="pulse-card pulse-feed-card pulse-insight" style={{ '--i': i } as CSSProperties}>
            <span className="pulse-insight-icon" aria-hidden="true">{view.icon}</span>
            <div className="pulse-insight-main">
              <p className="pulse-insight-title">{view.title}</p>
              <p className="pulse-insight-body">{view.body}</p>
              <div className="pulse-insight-sample" aria-hidden="true">
                <span style={{ width: `${sampleP * 100}%` }} />
              </div>
              <p className="pulse-quiet pulse-insight-samplenote">
                based on {view.sample} students{view.sample >= view.min ? '' : ` · ${view.min} needed`}
              </p>
              {view.explain && (
                <details
                  className="pulse-insight-explain"
                  onToggle={e => { if ((e.target as HTMLDetailsElement).open) db.pulseEventLog('insight_opened', 'insight', null, { key: ins.key }) }}
                >
                  <summary>How this was calculated</summary>
                  <p>{view.explain}</p>
                  <p className="pulse-quiet">{view.sample} students took part{view.sample >= view.min ? ' — above the minimum sample of ' + view.min : '.'}</p>
                </details>
              )}
            </div>
          </article>
        )
      })}
    </div>
  )

  return (
    <div className="pulse-page">
      {/* Crisp Editorial Social Header */}
      <header className="pulse-feed-banner">
        <div className="pulse-feed-banner-copy">
          <h1 className="pulse-feed-h1">Campus Pulse</h1>
          <p className="pulse-feed-sub">Share your opinion. See what campus thinks!</p>
        </div>
        <div className="pulse-feed-banner-actions">
          <div className="pulse-banner-art" aria-hidden="true">
            <span /><span /><span />
          </div>
          <button
            className="pulse-gear"
            onClick={() => setSettingsOpen(true)}
            aria-label="Your interests and personalization settings"
            title="Topics & Preferences"
          >
            <Settings size={18} />
          </button>
        </div>
      </header>

      {/* Clean single-row pill navigation (keeps feed uncluttered, everything 1 tap away) */}
      {!activeQuiz && (
        <nav className="pulse-filter-bar" data-no-page-swipe="true" aria-label="Campus Pulse sections">
          <button
            type="button"
            className={`pulse-filter-pill ${feedTab === 'feed' ? 'on' : ''}`}
            onClick={() => setFeedTab('feed')}
          >
            <Flame size={14} aria-hidden="true" /> For You
          </button>
          <button
            type="button"
            className={`pulse-filter-pill ${feedTab === 'quizzes' ? 'on' : ''}`}
            onClick={() => setFeedTab('quizzes')}
          >
            <Sparkles size={14} aria-hidden="true" /> Quizzes
            {pendingQuizzes.length > 0 && <span className="pulse-filter-badge">{pendingQuizzes.length}</span>}
          </button>
          <button
            type="button"
            className={`pulse-filter-pill ${feedTab === 'polls' ? 'on' : ''}`}
            onClick={() => setFeedTab('polls')}
          >
            <Clock size={14} aria-hidden="true" /> Daily Poll
          </button>
          <button
            type="button"
            className={`pulse-filter-pill ${feedTab === 'takes' ? 'on' : ''}`}
            onClick={() => setFeedTab('takes')}
          >
            <MessageSquareHeart size={14} aria-hidden="true" /> Hot Takes
            {deckRemaining > 0 && <span className="pulse-filter-badge subtle">{deckRemaining}</span>}
          </button>
          <button
            type="button"
            className={`pulse-filter-pill ${feedTab === 'stats' ? 'on' : ''}`}
            onClick={() => setFeedTab('stats')}
          >
            <Trophy size={14} aria-hidden="true" />
            {engagement && (engagement.dailyStreak > 0 || engagement.pulsePointsWeek > 0)
              ? `${engagement.dailyStreak}d · ${engagement.pulsePointsWeek} pts`
              : 'Progress'}
          </button>
        </nav>
      )}

      {/* ---------------- Distraction-free Quiz Stage ---------------- */}
      {activeQuiz ? (
        (() => {
          const theme = topicTheme(activeQuiz.quiz.category)
          const meta = topicMeta(activeQuiz.quiz.category)
          const curStep = activeQuiz.step
          const totalSteps = activeQuiz.quiz.questions.length
          const selectedPrior = activeQuiz.answers[curStep]
          const alreadyTaken = myAttemptsByQuizId.has(activeQuiz.quiz.id)
          const quizReward = engagement?.quizPointsReward ?? 0
          return (
            <section className="pulse-section" aria-label="Quiz in progress">
              <div className="pulse-card pulse-quiz" ref={quizCardRef} style={{ '--pt-ring': theme.ring, '--pt-grad': theme.grad } as CSSProperties}>
                <div className="pulse-quiz-topbar">
                  {curStep > 0 ? (
                    <button type="button" className="pulse-quiz-back" onClick={stepBackQuiz} disabled={busy}>
                      <ArrowLeft size={14} /> Back
                    </button>
                  ) : (
                    <span className="pulse-quiz-catpill">{meta.emoji} {meta.label}</span>
                  )}
                  <span className="pulse-quiz-step">Question {curStep + 1} of {totalSteps}</span>
                  {!alreadyTaken && quizReward > 0 && (
                    <span className="pulse-quiz-xp-tag">+{quizReward} pts</span>
                  )}
                </div>
                <div
                  className="pulse-quiz-segments"
                  role="progressbar"
                  aria-valuemin={1}
                  aria-valuemax={totalSteps}
                  aria-valuenow={curStep + 1}
                  aria-label={`Question ${curStep + 1} of ${totalSteps}`}
                >
                  {activeQuiz.quiz.questions.map((q, idx) => (
                    <span
                      key={q.id}
                      className={`pulse-quiz-seg ${idx < curStep ? 'done' : idx === curStep ? 'cur' : ''}`}
                    />
                  ))}
                </div>
                <div className="pulse-quiz-stepwrap" key={curStep}>
                  <h3 className="pulse-question">{activeQuiz.quiz.questions[curStep].prompt}</h3>
                  <div className="pulse-options">
                    {activeQuiz.quiz.questions[curStep].options.map((opt, i) => {
                      const isPicked = pickingOption === i || selectedPrior === i
                      const letter = String.fromCharCode(65 + i)
                      return (
                        <button
                          key={i}
                          className={`pulse-option ${isPicked ? 'picked' : ''}`}
                          style={{ '--i': i } as CSSProperties}
                          disabled={busy || pickingOption !== null}
                          onClick={() => answerQuestion(i)}
                        >
                          <span className="pulse-option-key" aria-hidden="true">{letter}</span>
                          <span className="pulse-option-text">{opt.text}</span>
                          {isPicked && <Check size={16} className="pulse-option-check" aria-hidden="true" />}
                        </button>
                      )
                    })}
                  </div>
                </div>
                {quizSubmitError && (
                  <div className="pulse-quiz-retry" role="alert">
                    <span>{quizSubmitError} — your answers are saved.</span>
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={busy}
                      onClick={() => void finishQuiz(activeQuiz.quiz, activeQuiz.answers)}
                    >
                      {busy ? 'Retrying…' : 'Retry submit'}
                    </button>
                  </div>
                )}
                <button className="pulse-skip" onClick={() => { setQuizSubmitError(null); setActiveQuiz(null) }}>
                  Pause for now — progress stays saved here
                </button>
              </div>
            </section>
          )
        })()
      ) : feedTab === 'feed' ? (
        /* ---------------- Unified Social Feed ---------------- */
        <div className="pulse-feed-stream">
          {outcomeCard}
          {dailyFeedCard}
          {pendingQuizzes.slice(0, outcome ? 2 : 3).map(rq => renderQuizSocialCard(rq))}
          {pendingQuizzes.length > (outcome ? 2 : 3) && (
            <button type="button" className="pulse-feed-more" onClick={() => setFeedTab('quizzes')}>
              See all {pendingQuizzes.length} open quizzes <ArrowRight size={14} aria-hidden="true" />
            </button>
          )}
          {swipeDeckCard}
          {insights.length > 0 && (() => {
            const topInsight = formatInsight(insights[0] as unknown as Record<string, unknown>)
            if (!topInsight) return null
            return (
              <article className="pulse-card pulse-feed-card pulse-insight">
                <span className="pulse-insight-icon" aria-hidden="true">{topInsight.icon}</span>
                <div className="pulse-insight-main">
                  <p className="pulse-insight-title">{topInsight.title}</p>
                  <p className="pulse-insight-body">{topInsight.body}</p>
                  <button type="button" className="pulse-skip-inline" onClick={() => setFeedTab('stats')}>
                    See milestones & all campus insights →
                  </button>
                </div>
              </article>
            )
          })()}
        </div>
      ) : feedTab === 'quizzes' ? (
        /* ---------------- Quizzes Tab ---------------- */
        <section className="pulse-section" aria-label="Campus Personality">
          {outcomeCard}
          {loading ? (
            <div className="pulse-deck">{[0, 1].map(i => <span key={i} className="pulse-skel" style={{ width: '100%', height: 84 }} />)}</div>
          ) : sectionErrors.quizzes ? (
            <div className="pulse-card pulse-empty-card small">
              <p>Quizzes could not load right now.</p>
              <p className="pulse-quiet">{sectionErrors.quizzes}</p>
            </div>
          ) : quizzes.length === 0 ? (
            <div className="pulse-card pulse-empty-card small"><p>No quizzes yet — the first one is being authored.</p></div>
          ) : (
            <>
              {outcome && pendingQuizzes.length > 0 && (
                <p className="pulse-upnext-label">Up next · {pendingQuizzes.length} more to explore</p>
              )}
              {pendingQuizzes.length > 0 ? (
                <div className="pulse-quiz-grid">
                  {pendingQuizzes.map(rq => {
                    const quiz = quizById.get(rq.id)
                    if (!quiz) return null
                    const theme = topicTheme(quiz.category)
                    const meta = topicMeta(quiz.category)
                    const reward = engagement?.quizPointsReward ?? 0
                    return (
                      <button
                        key={quiz.id}
                        className="pulse-quiz-tile2"
                        style={{ '--pt-ring': theme.ring } as CSSProperties}
                        onClick={() => void startQuiz(quiz)}
                      >
                        <span className="pulse-quiz-cover" style={{ background: theme.grad }}>
                          <span className="pulse-quiz-cover-emoji" aria-hidden="true">{meta.emoji}</span>
                          {rq.pickedForYou && <span className="pulse-quiz-picked">✦ Picked for you</span>}
                          {reward > 0 && <span className="pulse-quiz-pts">+{reward} pts</span>}
                        </span>
                        <span className="pulse-quiz-title">{quiz.title}</span>
                        <span className="pulse-quiz-meta">
                          {meta.label} · {quiz.questions.length} Qs · {quizDurationLabel(quiz.questions.length)}
                        </span>
                      </button>
                    )
                  })}
                </div>
              ) : !outcome ? (
                <div className="pulse-card pulse-quiz-caughtup">
                  <span className="pulse-caughtup-icon" aria-hidden="true">🏆</span>
                  <div>
                    <b>You’ve completed all {completedQuizzes.length} campus {completedQuizzes.length === 1 ? 'quiz' : 'quizzes'}!</b>
                    <p>New quizzes drop automatically — come back soon or check your campus rank.</p>
                  </div>
                  {onOpenLeaderboard && (
                    <button type="button" className="secondary-button" onClick={onOpenLeaderboard}>
                      See Leaderboard
                    </button>
                  )}
                </div>
              ) : null}

              {completedQuizzes.length > 0 && (
                <div className="pulse-completed-shelf">
                  <button
                    type="button"
                    className="pulse-completed-toggle"
                    aria-expanded={completedOpen}
                    onClick={() => setCompletedOpen(o => !o)}
                  >
                    <span><CheckCircle2 size={14} aria-hidden="true" /> Completed quizzes ({completedQuizzes.length})</span>
                    <ChevronDown size={15} className={completedOpen ? 'open' : ''} aria-hidden="true" />
                  </button>
                  {completedOpen && (
                    <div className="pulse-completed-list">
                      {completedQuizzes.map(rq => {
                        const quiz = quizById.get(rq.id)
                        if (!quiz) return null
                        const attempt = myAttemptsByQuizId.get(quiz.id)
                        const earned = attempt ? quiz.results.find(r => r.resultKey === attempt.resultKey) : undefined
                        const theme = topicTheme(quiz.category)
                        const meta = topicMeta(quiz.category)
                        return (
                          <button
                            key={quiz.id}
                            type="button"
                            className="pulse-completed-row"
                            style={{ '--pt-ring': theme.ring } as CSSProperties}
                            onClick={() => attempt ? void viewCompletedResult(quiz, attempt) : void startQuiz(quiz)}
                          >
                            <span className="pulse-completed-badge" style={{ background: theme.grad }} aria-hidden="true">
                              {earned?.emoji ?? meta.emoji}
                            </span>
                            <span className="pulse-completed-info">
                              <b>{quiz.title}</b>
                              <small>{earned ? `${earned.label} · ${meta.label}` : meta.label}</small>
                            </span>
                            <span className="pulse-completed-cta">View result</span>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      ) : feedTab === 'polls' ? (
        /* ---------------- Daily Poll Tab ---------------- */
        <section className="pulse-section" aria-label="Daily Poll">
          {dailyFeedCard}
          <h2 className="pulse-kicker"><BarChart3 size={15}/> Campus Insights</h2>
          {insightsListView}
        </section>
      ) : feedTab === 'takes' ? (
        /* ---------------- Hot Takes Tab ---------------- */
        <section className="pulse-section" aria-label="Am I the Only One?">
          {swipeDeckCard}
          {reactedCards.length > 0 && (
            <div className="pulse-recap">
              <p className="pulse-recap-title">Your takes today</p>
              {reactedCards.map(card => (
                <article key={card.id} className="pulse-card pulse-statement compact">
                  <p className="pulse-statement-text">“{card.text}”</p>
                  <div className="pulse-reactions">
                    {PULSE_REACTIONS.map((r, i) => (
                      <button
                        key={i}
                        className={`pulse-reaction ${card.my === i ? 'mine' : ''}`}
                        onClick={() => void react(card, i)}
                        aria-pressed={card.my === i}
                        title={r.label}
                      >
                        <span aria-hidden="true">{r.emoji}</span>
                        <span className="pulse-reaction-count">{card.counts[i] ?? 0}</span>
                        <span className="sr-only">{r.label}</span>
                      </button>
                    ))}
                    <button
                      className="pulse-report"
                      onClick={() => setReportTarget({ statementId: card.id, text: card.text })}
                      aria-label="Report this statement"
                    >
                      <Flag size={15} />
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      ) : (
        /* ---------------- Progress, Milestones & Insights Tab ---------------- */
        <section className="pulse-section" aria-label="Your Pulse Progress & Insights">
          {engagement && (
            <div className="pulse-card pulse-feed-card">
              <div className="pulse-engage-bar" style={{ marginTop: 0 }}>
                <span className="pulse-engage-pill">
                  <Flame size={13} aria-hidden="true" /> <b>{engagement.dailyStreak}d</b> streak
                </span>
                <span className="pulse-engage-pill">
                  <CheckCircle2 size={13} aria-hidden="true" /> <b>{engagement.quizzesCompleted}/{engagement.totalQuizzes}</b> quizzes
                </span>
                {onOpenLeaderboard ? (
                  <button type="button" className="pulse-engage-pill pulse-engage-link" onClick={onOpenLeaderboard}>
                    <Trophy size={13} aria-hidden="true" /> <b>{engagement.pulsePointsWeek} pts</b> this week · Leaderboard →
                  </button>
                ) : (
                  <span className="pulse-engage-pill">
                    <Trophy size={13} aria-hidden="true" /> <b>{engagement.pulsePointsWeek} pts</b> this week
                  </span>
                )}
              </div>
              <div className="pulse-hero-badges" aria-label="Your milestones" style={{ marginTop: 10 }}>
                {MILESTONE_KEYS.map(key => {
                  const earned = awarded.has(key)
                  const meta = MILESTONES[key]
                  return (
                    <span key={key} className={`pulse-chip ${earned ? 'earned' : ''}`} title={meta.hint}>
                      <span aria-hidden="true">{meta.emoji}</span> {meta.label}
                    </span>
                  )
                })}
              </div>
              <p className="pulse-hero-note" style={{ marginTop: 6 }}>Milestones are optional keepsakes — skipping a day never costs you anything.</p>
            </div>
          )}
          {completedQuizzes.length > 0 && (
            <div className="pulse-completed-shelf" style={{ marginTop: 0 }}>
              <div className="pulse-completed-list" style={{ borderTop: 'none' }}>
                {completedQuizzes.map(rq => {
                  const quiz = quizById.get(rq.id)
                  if (!quiz) return null
                  const attempt = myAttemptsByQuizId.get(quiz.id)
                  const earned = attempt ? quiz.results.find(r => r.resultKey === attempt.resultKey) : undefined
                  const theme = topicTheme(quiz.category)
                  const meta = topicMeta(quiz.category)
                  return (
                    <button
                      key={quiz.id}
                      type="button"
                      className="pulse-completed-row"
                      style={{ '--pt-ring': theme.ring } as CSSProperties}
                      onClick={() => {
                        setFeedTab('quizzes')
                        if (attempt) void viewCompletedResult(quiz, attempt)
                        else void startQuiz(quiz)
                      }}
                    >
                      <span className="pulse-completed-badge" style={{ background: theme.grad }} aria-hidden="true">
                        {earned?.emoji ?? meta.emoji}
                      </span>
                      <span className="pulse-completed-info">
                        <b>{quiz.title}</b>
                        <small>{earned ? `${earned.label} · ${meta.label}` : meta.label}</small>
                      </span>
                      <span className="pulse-completed-cta">View result</span>
                    </button>
                  )
                })}
              </div>
            </div>
          )}
          <h2 className="pulse-kicker"><BarChart3 size={15}/> Campus Insights</h2>
          {insightsListView}
        </section>
      )}

      {settingsOpen && (
        <SettingsSheet
          profile={profile}
          busy={pending || busy}
          onClose={() => setSettingsOpen(false)}
          onCycleTopic={t => void cycleTopic(t)}
          onTogglePersonalization={on => void togglePersonalization(on)}
          onReset={() => void resetProfile()}
        />
      )}

      {reportTarget && (
        <ReportDialog
          target={{ label: 'this statement', statementId: reportTarget.statementId, excerpt: reportTarget.text }}
          onClose={() => setReportTarget(null)}
          onSubmitted={message => { setReportTarget(null); notify(message) }}
        />
      )}
    </div>
  )
}
