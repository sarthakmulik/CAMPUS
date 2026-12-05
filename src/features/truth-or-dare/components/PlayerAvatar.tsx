import type { CSSProperties } from 'react'
import { Crown } from 'lucide-react'
import type { TdPlayer } from '../types'

type Props = {
  player: TdPlayer
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl'
  isSpinner?: boolean
  isSelected?: boolean
  isPreviousSelected?: boolean
  dimmed?: boolean
}

export default function PlayerAvatar({
  player,
  size = 'md',
  isSpinner = false,
  isSelected = false,
  isPreviousSelected = false,
  dimmed = false,
}: Props) {
  const style = { '--td-avatar-color': player.color } as CSSProperties
  return (
    <div
      className={[
        'td-avatar',
        `td-avatar-${size}`,
        isSpinner ? 'is-spinner' : '',
        isSelected ? 'is-selected' : '',
        isPreviousSelected ? 'is-prev-selected' : '',
        dimmed ? 'is-dimmed' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={style}
    >
      {isSpinner && (
        <span className="td-spinner-crown" aria-label="Current spinner" title="Current spinner">
          <Crown size={11} />
        </span>
      )}
      {player.avatarUrl ? (
        <img src={player.avatarUrl} alt={player.name} className="td-avatar-img" />
      ) : (
        <span className="td-avatar-initials" aria-hidden="true">
          {player.initials}
        </span>
      )}
    </div>
  )
}
