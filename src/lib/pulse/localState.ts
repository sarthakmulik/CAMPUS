/**
 * Per-user local Pulse draft, snapshot & race-free attempt reconciliation.
 *
 * All reads/writes are strictly scoped to the signed-in userId via clientCache
 * so switching accounts never leaks state, and offline/slow-network quiz
 * completions reconcile deterministically with server attempts once online.
 */
import * as clientCache from '../cache'
import type { OutboxAction } from '../offlineOutbox'
import type {
  PulseAttemptRow, PulseDailyView, PulseEngagement,
  PulseInsight, PulseMilestoneRow, PulseQuizSummary, PulseStatementCard,
} from '../db'

export type QuizDraft = {
  quizId: string
  version: number
  answers: (number | null)[]
  step: number
  updatedAt: number
}

export type PulseSnapshot = {
  daily: PulseDailyView | null
  dailyEmpty: boolean
  statements: PulseStatementCard[]
  quizzes: PulseQuizSummary[]
  attempts: PulseAttemptRow[]
  insights: PulseInsight[]
  milestones: PulseMilestoneRow[]
  engagement: PulseEngagement | null
}

const DRAFT_KEY = 'pulse:quiz_draft:v1'
const SNAPSHOT_KEY = 'pulse:snapshot:v1'
const DRAFT_MAX_AGE_MS = 3 * 24 * 60 * 60_000
const SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60_000

export function saveQuizDraft(userId: string | undefined, draft: QuizDraft): void {
  if (!userId) return
  void clientCache.set(DRAFT_KEY, draft, userId)
}

export async function readQuizDraft(
  userId: string | undefined,
  quizId: string,
  version: number,
): Promise<QuizDraft | null> {
  if (!userId) return null
  const hit = await clientCache.get<QuizDraft>(DRAFT_KEY, userId)
  if (!hit || Date.now() - hit.savedAt > DRAFT_MAX_AGE_MS) return null
  const d = hit.value
  if (!d || d.quizId !== quizId || d.version !== version || !Array.isArray(d.answers)) return null
  return d
}

export function clearQuizDraft(userId: string | undefined): void {
  if (!userId) return
  void clientCache.drop(DRAFT_KEY, userId)
}

export function savePulseSnapshot(userId: string | undefined, snap: PulseSnapshot): void {
  if (!userId) return
  void clientCache.set(SNAPSHOT_KEY, snap, userId)
}

export async function readPulseSnapshot(userId: string | undefined): Promise<PulseSnapshot | null> {
  if (!userId) return null
  const hit = await clientCache.get<PulseSnapshot>(SNAPSHOT_KEY, userId)
  if (!hit || Date.now() - hit.savedAt > SNAPSHOT_MAX_AGE_MS) return null
  return hit.value ?? null
}

/**
 * Merges server-confirmed attempts, queued offline quiz submissions, and
 * in-memory confirmed attempts from this session, keeping the newest attempt
 * per quizId so stale parallel fetches never flip a completed quiz back to pending.
 */
export function mergeAttemptsWithOutbox(
  serverAttempts: PulseAttemptRow[],
  outbox: OutboxAction[],
  sessionAttempts: PulseAttemptRow[] = [],
): PulseAttemptRow[] {
  const byQuiz = new Map<string, PulseAttemptRow>()
  const put = (row: PulseAttemptRow) => {
    const prev = byQuiz.get(row.quizId)
    if (!prev || row.at >= prev.at) byQuiz.set(row.quizId, row)
  }
  for (const row of serverAttempts) put(row)
  for (const row of sessionAttempts) put(row)
  for (const act of outbox) {
    if (act.kind !== 'pulse_quiz') continue
    put({
      quizId: act.quizId,
      version: act.version,
      resultKey: act.resultKey,
      at: new Date(act.queuedAt).toISOString(),
    })
  }
  return Array.from(byQuiz.values()).sort((a, b) => (a.at < b.at ? 1 : -1))
}
