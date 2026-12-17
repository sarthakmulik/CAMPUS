import { Clock, PhoneMissed, PhoneOff, Play, Sparkles, Video } from 'lucide-react'
import type { ChatMessage } from '../../lib/db'

/**
 * A shared-content message: renders a REFERENCE to existing CAMPUS content
 * (reel / post / profile / listing / event / td_invite / call_log) that the
 * message row carries as {kind, id}. Nothing is duplicated — the card shows the
 * live, server-resolved preview and hands navigation/callback back to the caller.
 */
const KIND_WORD: Record<string, string> = {
  reel: 'reel',
  post: 'post',
  profile: 'profile',
  listing: 'listing',
  event: 'event',
  td_invite: 'Truth or Dare invite',
  call_log: 'video call',
}

export default function ChatSharedCard({
  message,
  onOpen,
}: {
  message: ChatMessage
  onOpen?: (message: ChatMessage) => void
}) {
  const kind = message.sharedKind
  if (!kind) return null

  if (kind === 'call_log') {
    const label = message.body?.trim() || message.sharedTitle?.trim() || 'Video call'
    const lower = label.toLowerCase()
    const isMissed = lower.includes('missed')
    const isDeclinedOrCancelled = lower.includes('declined') || lower.includes('cancelled') || lower.includes('unavailable') || lower.includes('busy')
    return (
      <button
        type="button"
        className={`dm-share-card dm-call-log-card${isMissed ? ' is-missed' : isDeclinedOrCancelled ? ' is-declined' : ''}`}
        onClick={() => onOpen?.(message)}
        aria-label={`${label}. Tap to call back`}
      >
        <span className="dm-call-log-icon" aria-hidden="true">
          {isMissed ? <PhoneMissed size={17} /> : isDeclinedOrCancelled ? <PhoneOff size={17} /> : <Video size={17} />}
        </span>
        <span className="dm-share-copy">
          <b>{label}</b>
          <small className="dm-share-sub">Tap to call back</small>
        </span>
      </button>
    )
  }

  if (!message.sharedAvailable) {
    if (kind === 'td_invite') {
      return (
        <div className="dm-share-card unavailable td_invite" role="note">
          <div className="dm-share-td-head">
            <Clock size={14} aria-hidden="true" />
            <b>{message.sharedTitle ?? 'Truth or Dare Invite Expired'}</b>
          </div>
          <small>{message.sharedSubtitle ?? 'This room has closed or the game has ended.'}</small>
        </div>
      )
    }
    return (
      <div className="dm-share-card unavailable" role="note">
        <b>This {KIND_WORD[kind] ?? 'item'} is no longer available</b>
        <small>It may have been deleted, unpublished or is restricted.</small>
      </div>
    )
  }

  if (kind === 'td_invite') {
    return (
      <button
        type="button"
        className="dm-share-card td_invite"
        onClick={() => onOpen?.(message)}
        aria-label={`Open Truth or Dare invite${message.sharedSubtitle ? `: ${message.sharedSubtitle}` : ''}`}
      >
        <span className="dm-share-media dm-share-td-emblem" aria-hidden="true">
          <Sparkles size={20} />
        </span>
        <span className="dm-share-copy">
          <b>{message.sharedTitle ?? 'Truth or Dare Invite'}</b>
          <small className="dm-share-sub">
            {message.sharedSubtitle ?? 'Tap to preview and join the circle'}
          </small>
        </span>
      </button>
    )
  }

  const isVideoCard = kind === 'reel'
  return (
    <button
      type="button"
      className={`dm-share-card ${kind}`}
      onClick={() => onOpen?.(message)}
      aria-label={`Open the shared ${KIND_WORD[kind]}${message.sharedTitle ? `: ${message.sharedTitle}` : ''}`}
    >
      {message.sharedImage ? (
        <span className="dm-share-media">
          {isVideoCard ? (
            <>
              <video src={message.sharedImage} muted playsInline preload="metadata" tabIndex={-1} />
              <i className="dm-share-play" aria-hidden="true"><Play size={14}/></i>
            </>
          ) : (
            <img src={message.sharedImage} alt="" loading="lazy" />
          )}
        </span>
      ) : kind === 'profile' ? (
        <span className="dm-share-avatar">{(message.sharedTitle ?? 'S').slice(0, 2)}</span>
      ) : (
        <span className="dm-share-media dm-share-fallback" aria-hidden="true">{KIND_WORD[kind][0].toUpperCase()}</span>
      )}
      <span className="dm-share-copy">
        <b>{message.sharedTitle ?? `Shared ${KIND_WORD[kind]}`}</b>
        <small className="dm-share-sub">
          {(kind === 'reel' || kind === 'post')
            ? (message.sharedAuthor ? `by ${message.sharedAuthor}` : message.sharedSubtitle ?? KIND_WORD[kind])
            : message.sharedSubtitle ?? KIND_WORD[kind]}
        </small>
      </span>
    </button>
  )
}
