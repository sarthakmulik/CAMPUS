import { useEffect, useRef, useState } from 'react'
import { Maximize2, Mic, MicOff, Phone, PhoneOff } from 'lucide-react'
import AvatarImage from '../../../components/AvatarImage'
import { initialsFor } from '../../../lib/db'
import type { CallContextValue } from '../CallContext'

function formatMiniTimer(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(s / 60)
  const rem = s % 60
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`
}

export default function MinimizedCallDock({
  callCtx,
  myUserId,
}: {
  callCtx: CallContextValue
  myUserId: string
}) {
  const { state, acceptIncomingCall, declineIncomingCall, hangupCall, toggleMute, expandCall } = callCtx
  const [tick, setTick] = useState(() => Date.now())
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number; moved: boolean } | null>(null)

  useEffect(() => {
    if (state.phase !== 'connected' || !state.connectedSinceMs) return
    const timer = window.setInterval(() => setTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [state.connectedSinceMs, state.phase])

  const call = state.activeCall
  if (!call) return null

  const peers = state.participants.filter((p) => p.user_id !== myUserId)
  const primaryPeer = peers[0]?.profile
  const title = call.call_type === 'group'
    ? (state.conversationTitle || 'Group Call')
    : (primaryPeer?.full_name || primaryPeer?.username || 'Campus Call')

  const subtitle = state.phase === 'incoming_ringing'
    ? 'Incoming video call'
    : state.phase === 'connected' && state.connectedSinceMs
      ? formatMiniTimer(tick - state.connectedSinceMs)
      : state.phase === 'reconnecting'
        ? 'Reconnecting…'
        : state.phase === 'outgoing_ringing'
          ? 'Ringing…'
          : state.phase === 'ended'
            ? (state.endedSummary || 'Ended')
            : 'Connecting…'

  const dotClass = state.phase === 'connected'
    ? ' is-connected'
    : state.phase === 'reconnecting'
      ? ' is-reconnecting'
      : ''

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button')) return
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: offset.x,
      origY: offset.y,
      moved: false,
    }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current
    if (!d) return
    const dx = e.clientX - d.startX
    const dy = e.clientY - d.startY
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) d.moved = true
    const maxX = Math.max(0, window.innerWidth / 2 - 90)
    const nextX = Math.max(-maxX, Math.min(maxX, d.origX + dx))
    const nextY = Math.max(-window.innerHeight + 180, Math.min(60, d.origY + dy))
    setOffset({ x: nextX, y: nextY })
  }

  const handlePointerUp = () => {
    dragRef.current = null
  }

  return (
    <div
      className="campus-call-mini-dock"
      role="region"
      aria-label="Ongoing call controls"
      style={offset.x !== 0 || offset.y !== 0 ? { transform: `translate3d(${offset.x}px, ${offset.y}px, 0)` } : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
    >
      <button type="button" className="campus-call-mini-info" onClick={expandCall}>
        <span className="campus-call-mini-avatar">
          <AvatarImage src={primaryPeer?.avatar_url} fallback={initialsFor(title)} />
          <i className={`campus-call-mini-dot${dotClass}`} aria-hidden="true" />
        </span>
        <span className="campus-call-mini-copy">
          <b>{title}</b>
          <small>{subtitle}</small>
        </span>
        <Maximize2 size={14} className="campus-call-mini-expand" aria-hidden="true" />
      </button>

      {state.phase === 'incoming_ringing' ? (
        <div className="campus-call-mini-actions">
          <button
            type="button"
            className="campus-call-mini-btn is-decline"
            aria-label="Decline call"
            onClick={() => void declineIncomingCall()}
          >
            <PhoneOff size={15} />
          </button>
          <button
            type="button"
            className="campus-call-mini-btn is-accept"
            aria-label="Accept call"
            onClick={() => void acceptIncomingCall()}
          >
            <Phone size={15} />
          </button>
        </div>
      ) : (
        <div className="campus-call-mini-actions">
          <button
            type="button"
            className={`campus-call-mini-btn${!state.media.localAudioEnabled ? ' is-muted' : ''}`}
            aria-label={state.media.localAudioEnabled ? 'Mute' : 'Unmute'}
            onClick={() => void toggleMute()}
          >
            {state.media.localAudioEnabled ? <Mic size={15} /> : <MicOff size={15} />}
          </button>
          <button
            type="button"
            className="campus-call-mini-btn is-decline"
            aria-label="Hang up"
            onClick={() => void hangupCall()}
          >
            <PhoneOff size={15} />
          </button>
        </div>
      )}
    </div>
  )
}
