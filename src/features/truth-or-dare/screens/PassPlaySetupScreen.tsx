import { useRef, useState, type FormEvent } from 'react'
import { ArrowLeft, Check, Pencil, Plus, Trash2, Users } from 'lucide-react'
import PlayerAvatar from '../components/PlayerAvatar'
import { TD_MAX_PLAYERS, TD_MIN_PLAYERS, type TdPlayer } from '../types'

type Props = {
  players: TdPlayer[]
  onBack: () => void
  onAddPlayer: (name: string) => void
  onRemovePlayer: (playerId: string) => void
  onRenamePlayer: (playerId: string, name: string) => void
  onProceed: () => void
  onNotify: (msg: string) => void
}

export default function PassPlaySetupScreen({
  players,
  onBack,
  onAddPlayer,
  onRemovePlayer,
  onRenamePlayer,
  onProceed,
  onNotify,
}: Props) {
  const [addingOpen, setAddingOpen] = useState(players.length < TD_MIN_PLAYERS)
  const [newName, setNewName] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editValue, setEditValue] = useState('')
  const addInputRef = useRef<HTMLInputElement | null>(null)

  const canAddMore = players.length < TD_MAX_PLAYERS
  const canStart = players.length >= TD_MIN_PLAYERS

  const handleAddSubmit = (e: FormEvent) => {
    e.preventDefault()
    const clean = newName.trim()
    if (!clean) {
      onNotify('Enter a player name first.')
      return
    }
    if (!canAddMore) {
      onNotify(`Maximum ${TD_MAX_PLAYERS} players supported.`)
      return
    }
    onAddPlayer(clean)
    setNewName('')
    if (players.length + 1 >= TD_MAX_PLAYERS) {
      setAddingOpen(false)
    }
  }

  const startRename = (player: TdPlayer) => {
    setEditingId(player.id)
    setEditValue(player.name)
  }

  const commitRenameById = (playerId: string) => {
    const clean = editValue.trim()
    if (clean) onRenamePlayer(playerId, clean)
    setEditingId(null)
  }

  const commitRename = (e: FormEvent, playerId: string) => {
    e.preventDefault()
    commitRenameById(playerId)
  }

  return (
    <section className="td-screen td-setup-screen" aria-label="Add Players">
      <header className="td-topbar">
        <button type="button" className="td-icon-btn" onClick={onBack} aria-label="Back to Game Home">
          <ArrowLeft size={18} />
        </button>
        <h2 className="td-topbar-title">Add Players</h2>
        <span className="td-count-pill">
          <Users size={13} /> {players.length}/{TD_MAX_PLAYERS}
        </span>
      </header>

      {addingOpen && canAddMore && (
        <form className="td-add-player-bar" onSubmit={handleAddSubmit}>
          <input
            ref={addInputRef}
            type="text"
            maxLength={24}
            placeholder="Type friend's name..."
            value={newName}
            onChange={e => setNewName(e.target.value)}
            onFocus={e =>
              window.setTimeout(
                () => e.currentTarget.scrollIntoView({ block: 'nearest', behavior: 'smooth' }),
                120,
              )
            }
            autoFocus
          />
          <button type="submit" className="td-gold-btn td-btn-sm">
            <Plus size={15} /> Add
          </button>
        </form>
      )}

      <div className="td-player-grid" role="list" aria-label="Seated players">
        {players.map(player => {
          const isEditing = editingId === player.id
          return (
            <div key={player.id} className="td-player-slot" role="listitem">
              <div className="td-player-avatar-wrap">
                <PlayerAvatar player={player} size="lg" isSpinner={player.isHost} />
                {!player.isHost && (
                  <button
                    type="button"
                    className="td-slot-remove"
                    onClick={() => onRemovePlayer(player.id)}
                    aria-label={`Remove ${player.name}`}
                    title={`Remove ${player.name}`}
                  >
                    <Trash2 size={11} />
                  </button>
                )}
              </div>

              {isEditing ? (
                <form className="td-inline-rename" onSubmit={e => commitRename(e, player.id)}>
                  <input
                    type="text"
                    maxLength={24}
                    value={editValue}
                    onChange={e => setEditValue(e.target.value)}
                    onBlur={() => commitRenameById(player.id)}
                    autoFocus
                  />
                  <button
                    type="submit"
                    onMouseDown={e => e.preventDefault()}
                    aria-label="Save name"
                  >
                    <Check size={12} />
                  </button>
                </form>
              ) : (
                <button
                  type="button"
                  className="td-slot-label"
                  onClick={() => startRename(player)}
                  title="Tap to rename"
                >
                  <span>{player.name}</span>
                  <Pencil size={10} className="td-slot-pencil" aria-hidden="true" />
                </button>
              )}
              {player.isHost && <small className="td-host-tag">Host</small>}
            </div>
          )
        })}

        {canAddMore && (
          <button
            type="button"
            className="td-player-slot td-add-slot"
            onClick={() => {
              setAddingOpen(true)
              window.setTimeout(() => addInputRef.current?.focus(), 0)
            }}
          >
            <span className="td-add-circle">
              <Plus size={22} />
            </span>
            <span className="td-slot-label">Add Player</span>
          </button>
        )}
      </div>

      <footer className="td-footer-cta">
        <p className="td-footer-hint">
          {TD_MIN_PLAYERS}–{TD_MAX_PLAYERS} Players · Tap any name to edit
        </p>
        <button
          type="button"
          className="td-gold-btn td-btn-lg"
          disabled={!canStart}
          onClick={() => {
            if (!canStart) {
              onNotify(`Add at least ${TD_MIN_PLAYERS} players to start!`)
              return
            }
            onProceed()
          }}
        >
          {canStart ? 'Choose Categories' : `Need ${TD_MIN_PLAYERS - players.length} More Player`}
        </button>
      </footer>
    </section>
  )
}
