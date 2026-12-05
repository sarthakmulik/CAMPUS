import { ArrowLeft, Check, Shuffle, Sparkles } from 'lucide-react'
import PlayerAvatar from '../components/PlayerAvatar'
import { TD_CATEGORIES } from '../data/defaultPrompts'
import type { TdCategoryId, TdDifficulty, TdPlayer } from '../types'

type CategoryProps = {
  selectedCategoryIds: TdCategoryId[]
  difficulty: TdDifficulty
  onBack: () => void
  onToggleCategory: (id: TdCategoryId) => void
  onSelectDifficulty: (diff: TdDifficulty) => void
  onNextToSpinner: () => void
}

const DIFFICULTIES: { id: TdDifficulty; label: string }[] = [
  { id: 'easy', label: 'Easy' },
  { id: 'medium', label: 'Medium' },
  { id: 'hard', label: 'Hard' },
]

export function CategorySetupScreen({
  selectedCategoryIds,
  difficulty,
  onBack,
  onToggleCategory,
  onSelectDifficulty,
  onNextToSpinner,
}: CategoryProps) {
  return (
    <section className="td-screen td-category-screen" aria-label="Choose Categories">
      <header className="td-topbar">
        <button type="button" className="td-icon-btn" onClick={onBack} aria-label="Back to Add Players">
          <ArrowLeft size={18} />
        </button>
        <h2 className="td-topbar-title">Choose Categories</h2>
        <span className="td-count-pill">{selectedCategoryIds.length} active</span>
      </header>

      <p className="td-screen-subtitle">Select one or more decks for this game</p>

      <div className="td-category-list" role="group" aria-label="Challenge categories">
        {TD_CATEGORIES.map(cat => {
          const active = selectedCategoryIds.includes(cat.id)
          return (
            <button
              key={cat.id}
              type="button"
              className={`td-category-card ${active ? 'is-active' : ''}`}
              onClick={() => onToggleCategory(cat.id)}
              aria-pressed={active}
            >
              <span className="td-category-icon" style={{ backgroundColor: `${cat.accent}24`, borderColor: `${cat.accent}66` }}>
                {cat.emoji}
              </span>
              <div className="td-category-copy">
                <b>{cat.title}</b>
                <small>{cat.subtitle}</small>
              </div>
              <span className={`td-check-circle ${active ? 'is-checked' : ''}`} aria-hidden="true">
                {active && <Check size={14} strokeWidth={3} />}
              </span>
            </button>
          )
        })}
      </div>

      <div className="td-difficulty-box">
        <span className="td-section-label">Difficulty Level</span>
        <div className="td-segmented" role="radiogroup" aria-label="Difficulty level">
          {DIFFICULTIES.map(d => {
            const on = difficulty === d.id
            return (
              <button
                key={d.id}
                type="button"
                role="radio"
                aria-checked={on}
                className={`td-seg-btn ${on ? 'is-active' : ''}`}
                onClick={() => onSelectDifficulty(d.id)}
              >
                {d.label}
              </button>
            )
          })}
        </div>
      </div>

      <footer className="td-footer-cta">
        <button type="button" className="td-gold-btn td-btn-lg" onClick={onNextToSpinner}>
          Pick First Spinner
        </button>
      </footer>
    </section>
  )
}

type FirstSpinnerProps = {
  players: TdPlayer[]
  currentSpinnerId: string | null
  onBack: () => void
  onSelectSpinner: (id: string) => void
  onLaunchArena: (id: string | 'random') => void
}

export function FirstSpinnerSelectScreen({
  players,
  currentSpinnerId,
  onBack,
  onSelectSpinner,
  onLaunchArena,
}: FirstSpinnerProps) {
  const chosen = players.find(p => p.id === currentSpinnerId) ?? players[0]
  return (
    <section className="td-screen td-first-spinner-screen" aria-label="Select First Spinner">
      <header className="td-topbar">
        <button type="button" className="td-icon-btn" onClick={onBack} aria-label="Back to Categories">
          <ArrowLeft size={18} />
        </button>
        <h2 className="td-topbar-title">First Spinner</h2>
        <span className="td-count-pill">
          <Sparkles size={12} /> Round 1
        </span>
      </header>

      <div className="td-first-spinner-body">
        <p className="td-screen-subtitle">
          Tap who spins the bottle first, or let fate pick randomly.
        </p>

        <div className="td-spinner-pick-grid" role="list">
          {players.map(player => {
            const isSelected = player.id === chosen?.id
            return (
              <button
                key={player.id}
                type="button"
                className={`td-spinner-pick-card ${isSelected ? 'is-picked' : ''}`}
                onClick={() => onSelectSpinner(player.id)}
              >
                <PlayerAvatar player={player} size="lg" isSpinner={isSelected} />
                <b>{player.name}</b>
                <small>{player.isHost ? 'Host' : 'Player'}</small>
              </button>
            )
          })}
        </div>
      </div>

      <footer className="td-footer-cta">
        <button
          type="button"
          className="td-glass-btn"
          onClick={() => onLaunchArena('random')}
        >
          <Shuffle size={17} />
          <span>Pick Random &amp; Start</span>
        </button>
        <button
          type="button"
          className="td-gold-btn td-btn-lg"
          onClick={() => onLaunchArena(chosen?.id ?? 'random')}
        >
          Start with {chosen?.name ?? 'Player'}
        </button>
      </footer>
    </section>
  )
}
