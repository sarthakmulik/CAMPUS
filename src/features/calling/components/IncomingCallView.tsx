import { Phone, PhoneOff, Video, Users } from 'lucide-react'
import AvatarImage from '../../../components/AvatarImage'
import { initialsFor } from '../../../lib/db'
import type { CallSnapshot } from '../types'

export default function IncomingCallView({
  snapshot,
  onAcceptVideo,
  onAcceptAudio,
  onDecline,
  onMinimize,
}: {
  snapshot: CallSnapshot
  onAcceptVideo: () => void
  onAcceptAudio: () => void
  onDecline: () => void
  onMinimize: () => void
}) {
  const { call, participants, conversationTitle } = snapshot
  const caller = participants.find((p) => p.user_id === call.initiator_id)
  const callerName = caller?.profile?.full_name || caller?.profile?.username || 'Campus Student'
  const isGroup = call.call_type === 'group'
  const headline = isGroup && conversationTitle ? conversationTitle : callerName
  const subline = isGroup
    ? `${callerName} invited you to a group video call`
    : 'Incoming CAMPUS video call'
  const initials = initialsFor(headline, caller?.profile?.username)

  return (
    <div className="campus-call-stage campus-call-incoming" role="dialog" aria-modal="true" aria-label={`Incoming call from ${headline}`}>
      <div className="campus-call-bg-glow" aria-hidden="true" />

      <div className="campus-call-top-bar">
        <span className="campus-call-pill-tag">
          {isGroup ? <Users size={13} /> : <Video size={13} />}
          <span>{isGroup ? 'Group Video Call' : 'CAMPUS Video'}</span>
        </span>
        <button
          type="button"
          className="campus-call-ghost-btn"
          onClick={onMinimize}
        >
          Hide
        </button>
      </div>

      <div className="campus-call-incoming-center">
        <div className="campus-call-ring-halo" aria-hidden="true">
          <span />
          <span />
        </div>
        <div className="campus-call-incoming-avatar">
          <AvatarImage src={caller?.profile?.avatar_url} fallback={initials} />
        </div>
        <h2 className="campus-call-incoming-title">{headline}</h2>
        <p className="campus-call-incoming-sub">{subline}</p>
      </div>

      <div className="campus-call-incoming-actions">
        <div className="campus-call-action-col">
          <button
            type="button"
            className="campus-call-round-btn is-decline"
            aria-label="Decline call"
            onClick={onDecline}
          >
            <PhoneOff size={24} />
          </button>
          <span>Decline</span>
        </div>

        <div className="campus-call-action-col">
          <button
            type="button"
            className="campus-call-round-btn is-secondary"
            aria-label="Answer with audio only"
            onClick={onAcceptAudio}
          >
            <Phone size={22} />
          </button>
          <span>Audio</span>
        </div>

        <div className="campus-call-action-col">
          <button
            type="button"
            className="campus-call-round-btn is-accept"
            aria-label="Accept video call"
            onClick={onAcceptVideo}
          >
            <Video size={24} />
          </button>
          <span>Accept</span>
        </div>
      </div>
    </div>
  )
}
