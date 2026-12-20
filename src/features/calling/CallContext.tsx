import React, {
  Suspense,
  createContext,
  lazy,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { isNativeApp, nativePlatform } from '../../platform/platform'
import {
  type NativeAudioRoute,
  confirmNativePendingCallHandled,
  dismissIncomingNativeNotification,
  ensureNativeCallPermissions,
  getAvailableNativeAudioRoutes,
  hasNativeCallingBridge,
  setNativeAudioRoute,
  setNativeLockScreenWake,
  setNativePipEnabled,
  startNativeCallService,
  stopNativeCallService,
  subscribeNativeAudioRouteChanges,
  subscribeNativeCallActions,
  subscribeNativePipModeChanges,
  updateNativeCallNotification,
} from '../../platform/nativeCalling'
import { readAppPreferences, subscribeAppPreferences } from '../../lib/appPreferences'
import {
  fetchCallSnapshot,
  requestLiveKitToken,
  rpcAcceptCall,
  rpcCancelCall,
  rpcDeclineCall,
  rpcEndCall,
  rpcInitiateCall,
  rpcJoinGroupCall,
  rpcLeaveCall,
  rpcMarkRinging,
  rpcRemoveCallParticipant,
  rpcSyncParticipantState,
  sendCallSignal,
  submitCallTelemetry,
} from './api/callApi'
import { subscribeCallSession, subscribeIncomingCalls } from './api/callRealtime'
import type { LiveKitWebEngine } from './engine/LiveKitWebEngine'
import {
  createInitialCallState,
  mergeCallSnapshotIntoState,
  shouldFetchMediaToken,
} from './state/callStateReducer'
import {
  type CallSessionState,
  type CallSnapshot,
  createEmptyMediaSnapshot,
  isTerminalCallStatus,
} from './types'

const LazyCallOverlayHost = lazy(() => import('./components/CallOverlayHost'))

export type StartCallOptions = {
  conversationId: string
  conversationKind: 'dm' | 'group'
  cameraEnabled?: boolean
  notify?: (message: string) => void
}

export type CallContextValue = {
  state: CallSessionState
  audioRoute: NativeAudioRoute
  canSwitchAudioRoute: boolean
  isInPip: boolean
  startOrJoinCall: (opts: StartCallOptions) => Promise<void>
  acceptIncomingCall: (callId?: string, opts?: { cameraEnabled?: boolean }) => Promise<void>
  declineIncomingCall: (callId?: string) => Promise<void>
  hangupCall: () => Promise<void>
  endCallForEveryone: () => Promise<void>
  removeParticipant: (targetUserId: string) => Promise<void>
  toggleMute: () => Promise<void>
  toggleCamera: () => Promise<void>
  flipCamera: () => Promise<void>
  cycleAudioRoute: () => Promise<void>
  unlockAudio: () => Promise<void>
  minimizeCall: () => void
  expandCall: () => void
  dismissEndedState: () => void
}

const CallContext = createContext<CallContextValue | null>(null)

export function useCall(): CallContextValue {
  const ctx = useContext(CallContext)
  if (!ctx) throw new Error('useCall must be used inside CallProvider')
  return ctx
}

export function useOptionalCall(): CallContextValue | null {
  return useContext(CallContext)
}

type CallProviderProps = {
  userId: string | null
  userName?: string | null
  userAvatarUrl?: string | null
  configured: boolean
  isMember: boolean
  notify?: (msg: string) => void
  children: React.ReactNode
}

export function CallProvider({
  userId,
  userName,
  userAvatarUrl,
  configured,
  isMember,
  notify,
  children,
}: CallProviderProps) {
  const [state, setState] = useState<CallSessionState>(() => createInitialCallState())
  const [audioRoute, setAudioRoute] = useState<NativeAudioRoute>('speaker')
  const [isInPip, setIsInPip] = useState(false)
  const stateRef = useRef(state)
  stateRef.current = state

  const engineRef = useRef<LiveKitWebEngine | null>(null)
  const enginePromiseRef = useRef<Promise<LiveKitWebEngine> | null>(null)
  const engineUnsubRef = useRef<(() => void) | null>(null)
  const connectingCallIdRef = useRef<string | null>(null)
  const connectedRoomCallIdRef = useRef<string | null>(null)
  const acceptingCallIdRef = useRef<string | null>(null)
  const verifiedPermCallIdRef = useRef<string | null>(null)
  const endDismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const markedRingingRef = useRef<Set<string>>(new Set())

  const clearEndDismissTimer = useCallback(() => {
    if (endDismissTimerRef.current) {
      clearTimeout(endDismissTimerRef.current)
      endDismissTimerRef.current = null
    }
  }, [])

  const resetToIdle = useCallback(() => {
    clearEndDismissTimer()
    connectingCallIdRef.current = null
    connectedRoomCallIdRef.current = null
    setState((prev) => ({
      ...createInitialCallState(prev.localDeviceId),
    }))
  }, [clearEndDismissTimer])

  const teardownMediaAndTelemetry = useCallback(async (callId: string | null, reason: string) => {
    const engine = engineRef.current
    const reconnectCount = engine?.getReconnectCount() ?? 0
    connectingCallIdRef.current = null
    connectedRoomCallIdRef.current = null
    if (engine) {
      await engine.disconnect()
    }
    if (callId) {
      void dismissIncomingNativeNotification(callId)
    }
    void stopNativeCallService()
    setAudioRoute('speaker')
    if (callId && userId) {
      void submitCallTelemetry({
        callId,
        userId,
        deviceId: stateRef.current.localDeviceId,
        platform: isNativeApp ? nativePlatform : 'web',
        reconnectCount,
        disconnectReason: reason,
      }).catch(() => undefined)
    }
  }, [userId])

  // Dynamically load LiveKitWebEngine only when a call actually starts/connects
  const ensureEngine = useCallback(async (): Promise<LiveKitWebEngine> => {
    if (engineRef.current) return engineRef.current
    if (enginePromiseRef.current) return enginePromiseRef.current

    const load = (async () => {
      const { LiveKitWebEngine: EngineCtor } = await import('./engine/LiveKitWebEngine')
      if (engineRef.current) return engineRef.current
      const engine = new EngineCtor({
        onDisconnected: () => {
          connectedRoomCallIdRef.current = null
        },
      })
      engineRef.current = engine
      engineUnsubRef.current = engine.subscribe((media) => {
        setState((prev) => {
          const nextPhase =
            media.connectionState === 'connected' && prev.activeCall && !isTerminalCallStatus(prev.activeCall.status)
              ? 'connected'
              : media.connectionState === 'reconnecting' && prev.activeCall && !isTerminalCallStatus(prev.activeCall.status)
                ? 'reconnecting'
                : prev.phase
          const nextConnectedSince =
            nextPhase === 'connected' ? (prev.connectedSinceMs ?? Date.now()) : prev.connectedSinceMs
          return {
            ...prev,
            phase: nextPhase,
            connectedSinceMs: nextConnectedSince,
            media,
          }
        })
      })
      return engine
    })().finally(() => {
      enginePromiseRef.current = null
    })

    enginePromiseRef.current = load
    return load
  }, [])

  useEffect(() => {
    return () => {
      engineUnsubRef.current?.()
      engineUnsubRef.current = null
      if (engineRef.current) {
        void engineRef.current.disconnect()
        engineRef.current = null
      }
    }
  }, [])

  const connectMediaForSnapshot = useCallback(async (snapshot: CallSnapshot, cameraEnabled?: boolean) => {
    if (!userId) return
    const callId = snapshot.call.id
    const devId = stateRef.current.localDeviceId
    if (!shouldFetchMediaToken(snapshot, userId, devId)) return
    if (connectedRoomCallIdRef.current === callId || connectingCallIdRef.current === callId) return

    connectingCallIdRef.current = callId
    try {
      let desiredCamera = cameraEnabled
      if (hasNativeCallingBridge() && verifiedPermCallIdRef.current !== callId) {
        const perms = await ensureNativeCallPermissions()
        if (!perms.microphone) {
          throw new Error('Microphone permission is required for CAMPUS calling.')
        }
        if (desiredCamera && !perms.camera) {
          desiredCamera = false
          notify?.('Camera permission denied — continuing with voice only.')
        }
        verifiedPermCallIdRef.current = callId
      }

      const [engine, tok] = await Promise.all([
        ensureEngine(),
        requestLiveKitToken({ callId, deviceId: devId }),
      ])
      // Guard against hangup/termination while fetching LiveKit token
      const cur = stateRef.current.activeCall
      if (!cur || cur.id !== callId || isTerminalCallStatus(cur.status)) {
        connectingCallIdRef.current = null
        return
      }
      const myPart = snapshot.participants.find((p) => p.user_id === userId)
      const wantCam = desiredCamera ?? (myPart?.is_camera_enabled ?? true)
      const wantMic = !(myPart?.is_muted ?? false)
      void startNativeCallService({
        callId,
        label: snapshot.conversationTitle || 'CAMPUS video call active',
        audioRoute: wantCam ? 'speaker' : 'earpiece',
        isMuted: !wantMic,
        isVideo: wantCam,
      })
      void setNativeLockScreenWake(true)
      await engine.connect(tok.url, tok.token, {
        cameraEnabled: wantCam,
        micEnabled: wantMic,
      })
      connectedRoomCallIdRef.current = callId
      connectingCallIdRef.current = null
      void confirmNativePendingCallHandled(callId)
      void rpcSyncParticipantState({ callId, mediaStatus: 'connected' }).catch(() => undefined)
    } catch (err) {
      connectingCallIdRef.current = null
      const msg = err instanceof Error ? err.message : 'Unable to connect call audio/video'
      setState((prev) => ({ ...prev, errorMessage: msg }))
      notify?.(msg)
    }
  }, [notify, userId])

  const applyAuthoritativeSnapshot = useCallback((snapshot: CallSnapshot) => {
    if (!userId) return
    clearEndDismissTimer()

    setState((prev) => mergeCallSnapshotIntoState(prev, snapshot, userId))

    if (isTerminalCallStatus(snapshot.call.status)) {
      void teardownMediaAndTelemetry(snapshot.call.id, snapshot.call.end_reason ?? snapshot.call.status)
      endDismissTimerRef.current = setTimeout(() => {
        resetToIdle()
      }, 2200)
      return
    }

    const myPart = snapshot.participants.find((p) => p.user_id === userId)
    if (myPart?.invitation_status === 'invited' && !markedRingingRef.current.has(snapshot.call.id)) {
      markedRingingRef.current.add(snapshot.call.id)
      void rpcMarkRinging({
        callId: snapshot.call.id,
        deviceId: stateRef.current.localDeviceId,
      }).catch(() => undefined)
    }

    if (shouldFetchMediaToken(snapshot, userId, stateRef.current.localDeviceId)) {
      void connectMediaForSnapshot(snapshot)
    }
  }, [clearEndDismissTimer, connectMediaForSnapshot, resetToIdle, teardownMediaAndTelemetry, userId])

  // Global app-root incoming call listener (works on every tab)
  useEffect(() => {
    if (!configured || !isMember || !userId) {
      void teardownMediaAndTelemetry(stateRef.current.activeCall?.id ?? null, 'signed_out')
      resetToIdle()
      return
    }

    const transport = subscribeIncomingCalls({
      userId,
      onIncomingOrActiveCall: (snapshot) => {
        applyAuthoritativeSnapshot(snapshot)
      },
      onCallNoLongerPending: (callId) => {
        if (stateRef.current.activeCall?.id === callId) {
          void fetchCallSnapshot(callId).then((snap) => {
            if (snap) applyAuthoritativeSnapshot(snap)
            else resetToIdle()
          })
        }
      },
    })

    return () => {
      transport.dispose()
    }
  }, [applyAuthoritativeSnapshot, configured, isMember, resetToIdle, teardownMediaAndTelemetry, userId])

  // Active call session Realtime listener + resume sync
  const activeCallId = state.activeCall?.id ?? null
  useEffect(() => {
    if (!configured || !userId || !activeCallId) return
    const transport = subscribeCallSession({
      callId: activeCallId,
      initialVersion: stateRef.current.activeCall?.state_version ?? 0,
      onSnapshot: (snap) => {
        applyAuthoritativeSnapshot(snap)
      },
    })
    return () => {
      transport.dispose()
    }
  }, [activeCallId, applyAuthoritativeSnapshot, configured, userId])

  const startOrJoinCall = useCallback(async (opts: StartCallOptions) => {
    if (!userId) {
      notify?.('Sign in to start a call.')
      return
    }
    clearEndDismissTimer()
    const devId = stateRef.current.localDeviceId
    const cameraEnabled = opts.cameraEnabled ?? true
    const reqId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

    setState((prev) => ({
      ...prev,
      phase: 'starting',
      uiMode: 'fullscreen',
      errorMessage: null,
      endedSummary: null,
      media: { ...createEmptyMediaSnapshot(), localVideoEnabled: cameraEnabled },
    }))

    try {
      let callId: string
      let isNewCreation = false

      if (opts.conversationKind === 'group') {
        const res = await rpcJoinGroupCall({
          conversationId: opts.conversationId,
          deviceId: devId,
          cameraEnabled,
          clientEventId: reqId,
        })
        if (res.outcome === 'room_full') {
          throw new Error('This group call has reached maximum capacity.')
        }
        if (res.outcome === 'accepted_on_other_device') {
          throw new Error('You already joined this call on another device.')
        }
        if (!res.call?.id) {
          throw new Error('Unable to start group call right now.')
        }
        callId = res.call.id
        isNewCreation = res.outcome === 'created'
      } else {
        const res = await rpcInitiateCall({
          conversationId: opts.conversationId,
          deviceId: devId,
          cameraEnabled,
          clientRequestId: reqId,
        })
        if (res.outcome === 'busy') {
          const snap = await fetchCallSnapshot(res.call.id)
          if (snap) applyAuthoritativeSnapshot(snap)
          ;(opts.notify ?? notify)?.('Classmate is currently on another call.')
          return
        }
        if (res.outcome === 'glare_incoming_exists') {
          // Simultaneous initiation: deterministically accept the peer's incoming call
          const acc = await rpcAcceptCall({
            callId: res.call.id,
            deviceId: devId,
            cameraEnabled,
            clientEventId: `glare_${reqId}`,
          })
          if (!acc.accepted) {
            throw new Error('Could not connect simultaneous call attempt.')
          }
          void sendCallSignal({ action: 'accepted_elsewhere', callId: res.call.id, deviceId: devId })
          callId = res.call.id
        } else {
          callId = res.call.id
          isNewCreation = res.outcome === 'created'
        }
      }

      const snap = await fetchCallSnapshot(callId)
      if (!snap) throw new Error('Unable to load newly created call.')
      applyAuthoritativeSnapshot(snap)

      if (isNewCreation) {
        void sendCallSignal({ action: 'ring', callId, deviceId: devId })
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to start call.'
      resetToIdle()
      setState((prev) => ({ ...prev, errorMessage: msg }))
      ;(opts.notify ?? notify)?.(msg)
    }
  }, [applyAuthoritativeSnapshot, clearEndDismissTimer, notify, resetToIdle, userId])

  const acceptIncomingCall = useCallback(async (callId?: string, opts?: { cameraEnabled?: boolean }) => {
    const targetId = callId ?? stateRef.current.incomingCall?.call.id ?? stateRef.current.activeCall?.id
    if (!targetId || !userId) return
    if (acceptingCallIdRef.current === targetId || connectedRoomCallIdRef.current === targetId) return
    acceptingCallIdRef.current = targetId
    const devId = stateRef.current.localDeviceId
    const prefs = readAppPreferences()
    let cameraEnabled = opts?.cameraEnabled ?? prefs.callDefaultCamera
    void dismissIncomingNativeNotification(targetId)

    // Instant visual feedback while permissions + RPC complete
    setState((prev) => (prev.activeCall?.id === targetId
      ? { ...prev, phase: 'connecting_media', uiMode: 'fullscreen', errorMessage: null }
      : { ...prev, uiMode: 'fullscreen', errorMessage: null }))

    try {
      if (hasNativeCallingBridge() && verifiedPermCallIdRef.current !== targetId) {
        const perms = await ensureNativeCallPermissions()
        if (!perms.microphone) {
          notify?.('Microphone permission is required to answer calls.')
          void confirmNativePendingCallHandled(targetId)
          return
        }
        if (cameraEnabled && !perms.camera) {
          cameraEnabled = false
          notify?.('Camera permission denied — answering with audio only.')
        }
        verifiedPermCallIdRef.current = targetId
      }

      const res = await rpcAcceptCall({
        callId: targetId,
        deviceId: devId,
        cameraEnabled,
      })
      if (!res.accepted) {
        const reasonMsg =
          res.reason === 'accepted_on_other_device'
            ? 'Answered on another device.'
            : res.reason === 'room_full'
              ? 'Group call is full.'
              : 'Call is no longer available.'
        notify?.(reasonMsg)
        void confirmNativePendingCallHandled(targetId)
        const snap = await fetchCallSnapshot(targetId)
        if (snap) applyAuthoritativeSnapshot(snap)
        else resetToIdle()
        return
      }

      void sendCallSignal({ action: 'accepted_elsewhere', callId: targetId, deviceId: devId })
      const snap = await fetchCallSnapshot(targetId)
      if (snap) {
        applyAuthoritativeSnapshot(snap)
      } else {
        void confirmNativePendingCallHandled(targetId)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to accept call.'
      notify?.(msg)
      void confirmNativePendingCallHandled(targetId)
      resetToIdle()
    } finally {
      if (acceptingCallIdRef.current === targetId) {
        acceptingCallIdRef.current = null
      }
    }
  }, [applyAuthoritativeSnapshot, notify, resetToIdle, userId])

  const declineIncomingCall = useCallback(async (callId?: string) => {
    const targetId = callId ?? stateRef.current.incomingCall?.call.id ?? stateRef.current.activeCall?.id
    if (!targetId || !userId) return
    void dismissIncomingNativeNotification(targetId)
    const devId = stateRef.current.localDeviceId
    try {
      await rpcDeclineCall({ callId: targetId, reason: 'declined' })
      void sendCallSignal({ action: 'end_ring', callId: targetId, deviceId: devId })
      const snap = await fetchCallSnapshot(targetId)
      if (snap && isTerminalCallStatus(snap.call.status)) {
        applyAuthoritativeSnapshot(snap)
      } else {
        resetToIdle()
      }
    } catch {
      resetToIdle()
    }
  }, [applyAuthoritativeSnapshot, resetToIdle, userId])

  const hangupCall = useCallback(async () => {
    const call = stateRef.current.activeCall
    if (!call || !userId) {
      resetToIdle()
      return
    }
    const devId = stateRef.current.localDeviceId
    await teardownMediaAndTelemetry(call.id, 'user_hangup')

    try {
      if (call.initiator_id === userId && (call.status === 'initiated' || call.status === 'ringing')) {
        await rpcCancelCall({ callId: call.id })
      } else {
        await rpcLeaveCall({ callId: call.id })
      }
      void sendCallSignal({ action: 'end_ring', callId: call.id, deviceId: devId })
      const snap = await fetchCallSnapshot(call.id)
      if (snap) {
        applyAuthoritativeSnapshot(snap)
      } else {
        resetToIdle()
      }
    } catch {
      resetToIdle()
    }
  }, [applyAuthoritativeSnapshot, resetToIdle, teardownMediaAndTelemetry, userId])

  const endCallForEveryone = useCallback(async () => {
    const call = stateRef.current.activeCall
    if (!call || !userId) return
    const devId = stateRef.current.localDeviceId
    await teardownMediaAndTelemetry(call.id, 'ended_by_host')
    try {
      await rpcEndCall({ callId: call.id, reason: 'ended_by_host' })
      void sendCallSignal({ action: 'end_ring', callId: call.id, deviceId: devId })
      const snap = await fetchCallSnapshot(call.id)
      if (snap) applyAuthoritativeSnapshot(snap)
      else resetToIdle()
    } catch (err) {
      notify?.(err instanceof Error ? err.message : 'Only host or moderator can end for everyone.')
    }
  }, [applyAuthoritativeSnapshot, notify, resetToIdle, teardownMediaAndTelemetry, userId])

  const removeParticipant = useCallback(async (targetUserId: string) => {
    const call = stateRef.current.activeCall
    if (!call) return
    try {
      await rpcRemoveCallParticipant({ callId: call.id, targetUserId })
      const snap = await fetchCallSnapshot(call.id)
      if (snap) applyAuthoritativeSnapshot(snap)
    } catch (err) {
      notify?.(err instanceof Error ? err.message : 'Could not remove participant.')
    }
  }, [applyAuthoritativeSnapshot, notify])

  const toggleMute = useCallback(async () => {
    const engine = engineRef.current
    const call = stateRef.current.activeCall
    if (!engine || !call) return
    const nextEnabled = await engine.setMicEnabled(!stateRef.current.media.localAudioEnabled)
    void rpcSyncParticipantState({ callId: call.id, isMuted: !nextEnabled }).catch(() => undefined)
  }, [])

  const toggleCamera = useCallback(async () => {
    const engine = engineRef.current
    const call = stateRef.current.activeCall
    if (!engine || !call) return
    const nextEnabled = await engine.setCameraEnabled(!stateRef.current.media.localVideoEnabled)
    void rpcSyncParticipantState({ callId: call.id, isCameraEnabled: nextEnabled }).catch(() => undefined)
  }, [])

  const flipCamera = useCallback(async () => {
    await engineRef.current?.flipCamera()
  }, [])

  const cycleAudioRoute = useCallback(async () => {
    if (!hasNativeCallingBridge()) return
    const { routes } = await getAvailableNativeAudioRoutes()
    const order: NativeAudioRoute[] = routes.length > 0 ? routes : ['speaker', 'earpiece']
    const idx = order.indexOf(audioRoute)
    const next = order[(idx + 1) % order.length]
    const applied = await setNativeAudioRoute(next)
    setAudioRoute(applied)
  }, [audioRoute])

  const unlockAudio = useCallback(async () => {
    await engineRef.current?.unlockAudio()
  }, [])

  const minimizeCall = useCallback(() => {
    setState((prev) => (prev.activeCall ? { ...prev, uiMode: 'minimized' } : prev))
  }, [])

  const expandCall = useCallback(() => {
    setState((prev) => (prev.activeCall ? { ...prev, uiMode: 'fullscreen' } : prev))
  }, [])

  const dismissEndedState = useCallback(() => {
    resetToIdle()
  }, [resetToIdle])

  // Wire native Android lock-screen / notification intents (Answer, Decline, Hangup, Open)
  const acceptRef = useRef(acceptIncomingCall)
  acceptRef.current = acceptIncomingCall
  const declineRef = useRef(declineIncomingCall)
  declineRef.current = declineIncomingCall
  const hangupRef = useRef(hangupCall)
  hangupRef.current = hangupCall
  const applySnapRef = useRef(applyAuthoritativeSnapshot)
  applySnapRef.current = applyAuthoritativeSnapshot

  const toggleMuteRef = useRef(toggleMute)
  toggleMuteRef.current = toggleMute

  useEffect(() => {
    if (!configured || !isMember || !userId) return
    return subscribeNativeCallActions((evt) => {
      if (evt.action === 'accept') {
        void acceptRef.current(evt.callId)
      } else if (evt.action === 'decline') {
        void confirmNativePendingCallHandled(evt.callId)
        void declineRef.current(evt.callId)
      } else if (evt.action === 'hangup') {
        void confirmNativePendingCallHandled(evt.callId)
        void hangupRef.current()
      } else if (evt.action === 'toggle_mute') {
        void toggleMuteRef.current()
      } else if (evt.action === 'incoming' || evt.action === 'open' || evt.action === 'ended') {
        if (evt.action === 'ended') {
          void confirmNativePendingCallHandled(evt.callId)
        }
        void fetchCallSnapshot(evt.callId).then((snap) => {
          if (snap) applySnapRef.current(snap)
        })
        if (evt.action === 'open') {
          setState((prev) => (prev.activeCall ? { ...prev, uiMode: 'fullscreen' } : prev))
        }
      }
    })
  }, [configured, isMember, userId])

  // Sync native audioRouteChanged, PiP mode, and ongoing-call notification state
  useEffect(() => {
    const unsubRoute = subscribeNativeAudioRouteChanges((route) => {
      setAudioRoute(route)
    })
    const unsubPip = subscribeNativePipModeChanges((inPip) => {
      setIsInPip(inPip)
    })
    const applyPrefs = (p: ReturnType<typeof readAppPreferences>) => {
      void setNativePipEnabled(p.callAutoPip)
    }
    applyPrefs(readAppPreferences())
    const unsubPrefs = subscribeAppPreferences(applyPrefs)
    return () => {
      unsubRoute()
      unsubPip()
      unsubPrefs()
    }
  }, [])

  useEffect(() => {
    const call = state.activeCall
    if (!call || state.phase === 'idle' || state.phase === 'ended' || state.phase === 'incoming_ringing') return
    void updateNativeCallNotification({
      callId: call.id,
      label: state.conversationTitle || (call.call_type === 'group' ? 'Group Call' : 'CAMPUS Call'),
      audioRoute,
      isMuted: !state.media.localAudioEnabled,
      isVideo: state.media.localVideoEnabled,
    })
  }, [audioRoute, state.activeCall, state.conversationTitle, state.media.localAudioEnabled, state.media.localVideoEnabled, state.phase])

  const value = useMemo<CallContextValue>(() => ({
    state,
    audioRoute,
    canSwitchAudioRoute: hasNativeCallingBridge(),
    isInPip,
    startOrJoinCall,
    acceptIncomingCall,
    declineIncomingCall,
    hangupCall,
    endCallForEveryone,
    removeParticipant,
    toggleMute,
    toggleCamera,
    flipCamera,
    cycleAudioRoute,
    unlockAudio,
    minimizeCall,
    expandCall,
    dismissEndedState,
  }), [
    acceptIncomingCall,
    audioRoute,
    cycleAudioRoute,
    declineIncomingCall,
    dismissEndedState,
    endCallForEveryone,
    expandCall,
    flipCamera,
    hangupCall,
    isInPip,
    minimizeCall,
    removeParticipant,
    startOrJoinCall,
    state,
    toggleCamera,
    toggleMute,
    unlockAudio,
  ])

  return (
    <CallContext.Provider value={value}>
      {children}
      {userId && state.activeCall && state.phase !== 'idle' && (
        <Suspense fallback={null}>
          <LazyCallOverlayHost
            callCtx={value}
            myUserId={userId}
            myName={userName || 'You'}
            myAvatarUrl={userAvatarUrl}
          />
        </Suspense>
      )}
    </CallContext.Provider>
  )
}
