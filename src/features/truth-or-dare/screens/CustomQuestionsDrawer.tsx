import { useState, type FormEvent } from 'react'
import { Check, Flag, PlusCircle, ShieldCheck, X, Zap } from 'lucide-react'
import { TD_CATEGORIES, TD_CATEGORY_MAP } from '../data/defaultPrompts'
import type { TdCategoryId, TdChoice, TdCustomPrompt, TdDifficulty, TdPlayer } from '../types'

type Props = {
  players: TdPlayer[]
  defaultCategoryIds: TdCategoryId[]
  defaultDifficulty: TdDifficulty
  customPrompts: TdCustomPrompt[]
  isOnlineMode?: boolean
  canModerate?: boolean
  currentUserId?: string
  onSubmitPrompt: (input: {
    categoryId: TdCategoryId
    type: TdChoice
    difficulty: TdDifficulty
    text: string
    submittedByPlayerId: string
    autoApproveForHost?: boolean
  }) => { error: string | null } | Promise<{ error: string | null }>
  onReviewPrompt: (promptId: string, decision: 'approved' | 'rejected') => void | Promise<void>
  onReportPrompt?: (promptId: string, promptText: string) => void
  onClose: () => void
  onNotify: (msg: string) => void
}

export default function CustomQuestionsDrawer({
  players,
  defaultCategoryIds,
  defaultDifficulty,
  customPrompts,
  isOnlineMode = false,
  canModerate = true,
  currentUserId,
  onSubmitPrompt,
  onReviewPrompt,
  onReportPrompt,
  onClose,
  onNotify,
}: Props) {
  const pending = customPrompts.filter(c => c.status === 'pending')
  const [tab, setTab] = useState<'submit' | 'review'>(
    canModerate && pending.length > 0 ? 'review' : 'submit',
  )
  const [choice, setChoice] = useState<TdChoice>('truth')
  const [text, setText] = useState('')
  const [categoryId, setCategoryId] = useState<TdCategoryId>(
    defaultCategoryIds[0] ?? 'funny_casual',
  )
  const [difficulty, setDifficulty] = useState<TdDifficulty>(defaultDifficulty)
  const [authorId, setAuthorId] = useState<string>(
    currentUserId ?? players.find(p => !p.isHost)?.id ?? players[0]?.id ?? 'tdp_host',
  )
  const [submitting, setSubmitting] = useState(false)

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (submitting) return
    setSubmitting(true)
    try {
      const effectiveAuthorId = isOnlineMode ? (currentUserId ?? authorId) : authorId
      const author = players.find(p => p.id === effectiveAuthorId)
      const res = await onSubmitPrompt({
        categoryId,
        type: choice,
        difficulty,
        text,
        submittedByPlayerId: effectiveAuthorId,
        // In Pass & Play, host submissions can enter directly, while other players wait for Host approval!
        autoApproveForHost: Boolean(author?.isHost),
      })
      if (res.error) {
        onNotify(res.error)
        return
      }
      setText('')
      if (author?.isHost) {
        onNotify('Custom question added to your active deck!')
      } else {
        onNotify('Submitted! Waiting for Host approval in Queue.')
        setTab('review')
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="td-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="td-custom-drawer-title"
      onClick={onClose}
    >
      <div className="td-sheet-card td-custom-sheet" onClick={e => e.stopPropagation()}>
        <div className="td-sheet-head">
          <h2 id="td-custom-drawer-title">Add Custom Question</h2>
          <button type="button" className="td-icon-btn" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <div className="td-drawer-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'submit'}
            className={`td-drawer-tab ${tab === 'submit' ? 'is-active' : ''}`}
            onClick={() => setTab('submit')}
          >
            <PlusCircle size={14} /> New Question
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'review'}
            className={`td-drawer-tab ${tab === 'review' ? 'is-active' : ''}`}
            onClick={() => setTab('review')}
          >
            <ShieldCheck size={14} /> Host Queue ({pending.length} pending)
          </button>
        </div>

        {tab === 'submit' ? (
          <form className="td-custom-form" onSubmit={handleSubmit}>
            <div className="td-segmented" role="group" aria-label="Question type">
              <button
                type="button"
                className={`td-seg-btn ${choice === 'truth' ? 'is-active' : ''}`}
                onClick={() => setChoice('truth')}
              >
                <span aria-hidden="true">💋</span> Truth
              </button>
              <button
                type="button"
                className={`td-seg-btn ${choice === 'dare' ? 'is-active' : ''}`}
                onClick={() => setChoice('dare')}
              >
                <Zap size={14} aria-hidden="true" /> Dare
              </button>
            </div>

            <label className="td-field">
              <span>Your Question</span>
              <textarea
                rows={3}
                maxLength={220}
                placeholder="Enter your question..."
                value={text}
                onChange={e => setText(e.target.value)}
                onFocus={e =>
                  window.setTimeout(
                    () => e.currentTarget.scrollIntoView({ block: 'nearest', behavior: 'smooth' }),
                    120,
                  )
                }
              />
            </label>

            <div className={isOnlineMode ? undefined : 'td-field-row'}>
              {!isOnlineMode && (
                <label className="td-field">
                  <span>Submitted By</span>
                  <select value={authorId} onChange={e => setAuthorId(e.target.value)}>
                    {players.map(p => (
                      <option key={p.id} value={p.id}>
                        {p.name} {p.isHost ? '(Host)' : ''}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <label className="td-field">
                <span>Select Difficulty</span>
                <select
                  value={difficulty}
                  onChange={e => setDifficulty(e.target.value as TdDifficulty)}
                >
                  <option value="easy">Easy</option>
                  <option value="medium">Medium</option>
                  <option value="hard">Hard</option>
                </select>
              </label>
            </div>

            <label className="td-field">
              <span>Select Category</span>
              <select
                value={categoryId}
                onChange={e => setCategoryId(e.target.value as TdCategoryId)}
              >
                {TD_CATEGORIES.map(cat => (
                  <option key={cat.id} value={cat.id}>
                    {cat.title}
                  </option>
                ))}
              </select>
            </label>

            <p className="td-approval-note">
              Questions submitted by non-host players require Host approval before entering gameplay.
            </p>

            <button type="submit" className="td-gold-btn td-btn-lg" disabled={submitting}>
              {submitting ? 'Submitting...' : 'Submit'}
            </button>
          </form>
        ) : (
          <div className="td-review-list">
            {customPrompts.length === 0 ? (
              <p className="td-empty-note">
                No custom questions submitted yet. Any player can submit one from the New Question tab!
              </p>
            ) : (
              customPrompts.map(item => (
                <article key={item.id} className={`td-review-item is-${item.status}`}>
                  <div className="td-review-top">
                    <span className={`td-type-tag is-${item.type}`}>
                      {item.type.toUpperCase()}
                    </span>
                    <small>
                      {TD_CATEGORY_MAP[item.categoryId]?.title ?? item.categoryId} · {item.difficulty} · by {item.submittedByName}
                    </small>
                  </div>
                  <p className="td-review-text">{item.text}</p>
                  <div className="td-review-actions">
                    <span className={`td-status-badge is-${item.status}`}>
                      {item.status === 'pending'
                        ? 'Needs Host Approval'
                        : item.status === 'approved'
                          ? 'Approved & Active'
                          : 'Rejected'}
                    </span>
                    <div className="td-review-btns">
                      {canModerate && item.status !== 'approved' && (
                        <button
                          type="button"
                          className="td-approve-btn"
                          onClick={() => void onReviewPrompt(item.id, 'approved')}
                        >
                          <Check size={13} /> Approve
                        </button>
                      )}
                      {canModerate && item.status !== 'rejected' && (
                        <button
                          type="button"
                          className="td-reject-btn"
                          onClick={() => void onReviewPrompt(item.id, 'rejected')}
                        >
                          <X size={13} /> Reject
                        </button>
                      )}
                      {onReportPrompt &&
                        item.status === 'approved' &&
                        item.submittedByPlayerId !== currentUserId && (
                          <button
                            type="button"
                            className="td-ghost-xs"
                            onClick={() => onReportPrompt(item.id, item.text)}
                            aria-label="Report question"
                          >
                            <Flag size={12} /> Report
                          </button>
                        )}
                    </div>
                  </div>
                </article>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  )
}
