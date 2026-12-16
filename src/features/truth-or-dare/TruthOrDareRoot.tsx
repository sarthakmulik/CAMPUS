import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAuth } from '../../lib/auth'
import { onAppPause, onAppResume } from '../../platform/lifecycle'
import { setGameBackGuard } from '../../platform/nativeNavigation'
import { gameHaptic } from '../../platform/haptics'
import {
  clearPendingTdLaunch,
  scrubTdLaunchHash,
} from './api/tdLaunchStorage'
import {
  clearOnlineTdRoomRef,
  formatTdRpcError,
  isTransientRpcError,
  readOnlineTdRoomRef,
  saveOnlineTdRoomRef,
  tdAdvanceTurn,
  tdChooseChallenge,
  tdClaimHost,
  tdCreateRoom,
  tdEndGame,
  tdGetInviteDetail,
  tdGetRoomSnapshot,
  tdHostSkipStalledTurn,
  tdInviteFriends,
  tdJoinRoom,
  tdLeaveOrKick,
  tdListMyInvites,
  tdReportContent,
  tdResolveChallenge,
  tdRespondInvite,
  tdReviewCustomPrompt,
  tdSetReady,
  tdSpinBottle,
  tdStartMatch,
  tdSubmitCustomPrompt,
  tdTransferHost,
  tdUpdateSetup,
} from './api/tdApi'
import {
  computeDisconnectedPlayerIds,
  onlineCustomPromptsToTd,
  onlinePlayersToTdPlayers,
  onlineRoundToActivePrompt,
  onlineSnapshotToSummaryState,
} from './api/tdOnlineAdapters'
import {
  computeClockOffsetMs,
  computeRemainingDeadlineMs,
  computeRemainingSpinMs,
  shouldAcceptSnapshot,
  type TdInvitePreview,
  type TdLaunchIntent,
  type TdReportType,
  type TdRoomSnapshot,
} from './api/tdOnlineTypes'
import { broadcastTdSyncPulse, subscribeTdInvites, subscribeTdRoom } from './api/tdRealtime'
import {
  isTdSfxMuted,
  playChoiceSting,
  playRevealFanfare,
  playRoundCompleteSfx,
  setTdSfxMuted,
} from './audio/tdSoundEngine'
import BottleArenaScreen from './screens/BottleArenaScreen'
import { CategorySetupScreen, FirstSpinnerSelectScreen } from './screens/CategorySetupScreen'
import ChallengeModal from './screens/ChallengeModal'
import CustomQuestionsDrawer from './screens/CustomQuestionsDrawer'
import GameSummaryScreen from './screens/GameSummaryScreen'
import OnlineLobbyScreen from './screens/OnlineLobbyScreen'
import {
  InviteLaunchSheet,
  OnlineCreateRoomModal,
  OnlineJoinRoomModal,
  TdReportModal,
} from './screens/OnlineModals'
import PassPlaySetupScreen from './screens/PassPlaySetupScreen'
import PlayerRevealModal from './screens/PlayerRevealModal'
import RoundCompleteOverlay from './screens/RoundCompleteOverlay'
import TdHomeScreen from './screens/TdHomeScreen'
import {
  addPassPlayPlayer,
  advanceToNextSpinner,
  chooseTruthOrDare,
  completeBottleSpin,
  createInitialTdState,
  endCurrentGame,
  removePassPlayPlayer,
  renamePassPlayPlayer,
  replayWithSamePlayers,
  resolveCurrentChallenge,
  reviewCustomPrompt,
  setDifficultyLevel,
  setFirstSpinner,
  startBottleSpin,
  submitCustomPrompt,
  toggleCategorySelection,
} from './state/gameMachine'
import { clearTdSession, readSavedTdSession, saveTdSession } from './state/storage'
import type { TdChoice, TdGameState, TdSpinPlan } from './types'
import './truthOrDare.css'

type Props = {
  hostIdentity?: {
    id: string
    name: string
    username: string
    initials: string
  } | null
  onlineEnabled?: boolean
  pendingLaunch?: TdLaunchIntent | null
  onConsumeLaunch?: () => void
  notify: (msg: string) => void
  onSharePost?: (body: string) => boolean
  onExitToHub: () => void
}

type InviteSheetState = {
  inviteId: string
  attemptId: string
  preview: TdInvitePreview | null
  loading: boolean
  error: string | null
}

type ReportTargetState = {
  reportType: TdReportType
  targetLabel: string
  customPromptId?: string | null
  reportedUserId?: string | null
}

export default function TruthOrDareRoot({
  hostIdentity,
  onlineEnabled = false,
  pendingLaunch = null,
  onConsumeLaunch,
  notify,
  onSharePost,
  onExitToHub,
}: Props) {
  const { user, profile } = useAuth()
  const currentUserId = hostIdentity?.id ?? user?.id ?? ''
  const hostInfo = {
    name: hostIdentity?.name || profile?.display_name || 'You',
    avatarUrl: profile?.avatar_url ?? null,
  }

  const [savedBackup, setSavedBackup] = useState<TdGameState | null>(() => {
    const existing = readSavedTdSession()
    return existing && existing.screen !== 'home' ? existing : null
  })

  const [state, setState] = useState<TdGameState>(() => {
    const existing = readSavedTdSession()
    if (existing && existing.screen !== 'home') {
      return existing
    }
    return createInitialTdState(hostInfo)
  })

  const [sfxMuted, setSfxMuted] = useState<boolean>(() => isTdSfxMuted())
  const [howToOpen, setHowToOpen] = useState(false)
  const [customDrawerOpen, setCustomDrawerOpen] = useState(false)
  const [leavePromptOpen, setLeavePromptOpen] = useState(false)

  // Online Multiplayer State
  const [onlineSnapshot, setOnlineSnapshot] = useState<TdRoomSnapshot | null>(null)
  const [onlineUserIds, setOnlineUserIds] = useState<Set<string>>(() => new Set())
  const [clockOffsetMs, setClockOffsetMs] = useState(0)
  const [onlineBusy, setOnlineBusy] = useState(false)
  const [hasSavedOnlineRoom, setHasSavedOnlineRoom] = useState<boolean>(() =>
    Boolean(currentUserId && readOnlineTdRoomRef(currentUserId)),
  )
  const [pendingInviteCount, setPendingInviteCount] = useState(0)
  const [createModalOpen, setCreateModalOpen] = useState(false)
  const [joinModalOpen, setJoinModalOpen] = useState(false)
  const [prefillJoinCode, setPrefillJoinCode] = useState('')
  const [leaveOnlinePromptOpen, setLeaveOnlinePromptOpen] = useState(false)
  const [inviteSheet, setInviteSheet] = useState<InviteSheetState | null>(null)
  const [reportTarget, setReportTarget] = useState<ReportTargetState | null>(null)
  const [activeOnlineSpin, setActiveOnlineSpin] = useState<{ spinKey: string; plan: TdSpinPlan } | null>(null)
  const [settledSpinKey, setSettledSpinKey] = useState<string | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())

  const rootRef = useRef<HTMLDivElement | null>(null)
  const prevOnlinePhaseRef = useRef<string | null>(null)
  const processedAttemptIdsRef = useRef<Set<string>>(new Set())
  const inFlightAttemptIdRef = useRef<string | null>(null)

  const applyOnlineSnapshot = useCallback(
    (snap: TdRoomSnapshot, pulsePeers = false) => {
      setClockOffsetMs(computeClockOffsetMs(snap.serverNow))
      setOnlineSnapshot(prev => {
        if (prev && !shouldAcceptSnapshot(prev.eventSeq, snap)) {
          return prev
        }
        return snap
      })

      if (snap.status === 'completed' || snap.status === 'cancelled') {
        clearOnlineTdRoomRef()
        setHasSavedOnlineRoom(false)
      } else if (currentUserId) {
        saveOnlineTdRoomRef(currentUserId, snap.id)
        setHasSavedOnlineRoom(true)
      }

      const prevPhaseKey = prevOnlinePhaseRef.current
      const nextPhaseKey = `${snap.id}:${snap.currentRoundNo}:${snap.roundPhase}`
      if (prevPhaseKey !== nextPhaseKey) {
        if (snap.roundPhase === 'active_challenge' && snap.currentRound?.chosenType) {
          playChoiceSting(snap.currentRound.chosenType)
        } else if (snap.roundPhase === 'round_complete') {
          playRoundCompleteSfx(snap.currentRound?.outcome !== 'completed')
        }
        prevOnlinePhaseRef.current = nextPhaseKey
      }

      if (pulsePeers) {
        broadcastTdSyncPulse(snap.id, snap.eventSeq)
      }
    },
    [currentUserId],
  )

  // Keep saved online room flag synced with user identity
  useEffect(() => {
    setHasSavedOnlineRoom(Boolean(currentUserId && readOnlineTdRoomRef(currentUserId)))
  }, [currentUserId])

  // Reset active screen scroll position cleanly between step transitions
  useEffect(() => {
    rootRef.current?.querySelector('.td-screen')?.scrollTo({ top: 0 })
  }, [state.screen, onlineSnapshot?.status, onlineSnapshot?.roundPhase])

  // Keep local Pass & Play progress persisted when in active setup/match/summary screens
  useEffect(() => {
    saveTdSession(state)
  }, [state])

  // Recover gracefully if Pass & Play pointers are ever inconsistent
  useEffect(() => {
    const selMissing =
      (state.screen === 'player_reveal' ||
        state.screen === 'challenge' ||
        state.screen === 'round_complete') &&
      !state.players.some(p => p.id === state.selectedPlayerId)
    const promptMissing = state.screen === 'challenge' && !state.activePrompt
    const outcomeMissing = state.screen === 'round_complete' && !state.lastOutcome
    if (selMissing || promptMissing || outcomeMissing) {
      setState(s => ({
        ...s,
        screen: 'arena',
        pendingSpin: null,
        selectedPlayerId: null,
        activePrompt: null,
        activeChoice: null,
        lastOutcome: null,
      }))
    }
  }, [state.screen, state.players, state.selectedPlayerId, state.activePrompt, state.lastOutcome])

  // Keep host display name & avatar synced if auth profile finished loading
  useEffect(() => {
    setState(cur => {
      const host = cur.players.find(p => p.isHost)
      if (!host) return cur
      const nextUrl = profile?.avatar_url ?? host.avatarUrl
      if (nextUrl === host.avatarUrl) return cur
      return {
        ...cur,
        players: cur.players.map(p => (p.isHost ? { ...p, avatarUrl: nextUrl } : p)),
      }
    })
  }, [profile?.avatar_url])

  // Subscribe to Realtime invites count while on Home
  useEffect(() => {
    if (!onlineEnabled || !currentUserId || onlineSnapshot) return
    let active = true
    const refreshInvites = () => {
      void tdListMyInvites()
        .then(list => {
          if (active) setPendingInviteCount(list.length)
        })
        .catch(() => undefined)
    }
    refreshInvites()
    const unsub = subscribeTdInvites(currentUserId, refreshInvites)
    return () => {
      active = false
      unsub()
    }
  }, [onlineEnabled, currentUserId, onlineSnapshot])

  // Attach authoritative Realtime + Presence + Heartbeat controller for active online room
  const onlineRoomId =
    onlineSnapshot && onlineSnapshot.status !== 'completed' && onlineSnapshot.status !== 'cancelled'
      ? onlineSnapshot.id
      : null

  useEffect(() => {
    if (!onlineRoomId || !currentUserId) return
    const unsub = subscribeTdRoom({
      roomId: onlineRoomId,
      userId: currentUserId,
      initialEventSeq: onlineSnapshot?.eventSeq ?? null,
      onSnapshot: snap => applyOnlineSnapshot(snap, false),
      onPresenceChange: setOnlineUserIds,
      onMembershipLost: reason => {
        clearOnlineTdRoomRef()
        setHasSavedOnlineRoom(false)
        setOnlineSnapshot(null)
        setOnlineUserIds(new Set())
        setCustomDrawerOpen(false)
        setLeaveOnlinePromptOpen(false)
        notify(reason || 'You are no longer in this room.')
      },
    })
    return () => unsub()
    // Re-subscribe only when room ID or signed-in user changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onlineRoomId, currentUserId])

  // Synchronize online bottle spin plan per `(roomId, roundNo)` so mid-spin reconnects stay smooth
  const currentOnlineSpinKey =
    onlineSnapshot?.status === 'playing' &&
    onlineSnapshot.roundPhase === 'spinning' &&
    onlineSnapshot.currentRound
      ? `${onlineSnapshot.id}:${onlineSnapshot.currentRound.roundNo}`
      : null

  useEffect(() => {
    if (!currentOnlineSpinKey || !onlineSnapshot?.currentRound) {
      setActiveOnlineSpin(null)
      if (!currentOnlineSpinKey) setSettledSpinKey(null)
      return
    }
    if (settledSpinKey === currentOnlineSpinKey) {
      setActiveOnlineSpin(null)
      return
    }
    if (activeOnlineSpin?.spinKey === currentOnlineSpinKey) return

    const remainingMs = computeRemainingSpinMs(
      onlineSnapshot.spinStartedAt,
      onlineSnapshot.spinDurationMs,
      clockOffsetMs,
    )
    if (remainingMs <= 180) {
      setSettledSpinKey(currentOnlineSpinKey)
      setActiveOnlineSpin(null)
      return
    }

    const round = onlineSnapshot.currentRound
    const targetPlayer = onlineSnapshot.players.find(p => p.userId === round.selectedUserId)
    const elapsedProgress = Math.max(
      0,
      Math.min(0.92, (onlineSnapshot.spinDurationMs - remainingMs) / Math.max(1, onlineSnapshot.spinDurationMs)),
    )
    setActiveOnlineSpin({
      spinKey: currentOnlineSpinKey,
      plan: {
        targetPlayerId: round.selectedUserId,
        targetSeatIndex: targetPlayer?.seatIndex ?? 0,
        targetAngleDeg: round.targetAngleDeg,
        durationMs: onlineSnapshot.spinDurationMs,
        startedAt: Date.now(),
        initialProgress: elapsedProgress,
      },
    })
  }, [
    currentOnlineSpinKey,
    settledSpinKey,
    activeOnlineSpin?.spinKey,
    onlineSnapshot?.spinStartedAt,
    onlineSnapshot?.spinDurationMs,
    onlineSnapshot?.currentRound,
    onlineSnapshot?.players,
    clockOffsetMs,
  ])

  // Lightweight 250ms ticker during active online matches for spin-settling gate & timeout UI
  useEffect(() => {
    if (!onlineSnapshot || onlineSnapshot.status !== 'playing') return
    setNowTick(Date.now())
    let id: number | null = window.setInterval(() => setNowTick(Date.now()), 250)
    const unsubPause = onAppPause(() => {
      if (id !== null) {
        window.clearInterval(id)
        id = null
      }
    })
    const unsubResume = onAppResume(() => {
      setNowTick(Date.now())
      if (id === null) {
        id = window.setInterval(() => setNowTick(Date.now()), 250)
      }
    })
    return () => {
      unsubPause()
      unsubResume()
      if (id !== null) window.clearInterval(id)
    }
  }, [onlineSnapshot?.id, onlineSnapshot?.status])

  const loadInvitePreview = useCallback(
    async (inviteId: string, attemptId: string) => {
      setInviteSheet({ inviteId, attemptId, preview: null, loading: true, error: null })
      try {
        const preview = await tdGetInviteDetail(inviteId)
        setInviteSheet(cur =>
          cur && cur.attemptId === attemptId ? { ...cur, preview, loading: false } : cur,
        )
      } catch (err) {
        const msg = formatTdRpcError(err)
        const transient = isTransientRpcError(err)
        setInviteSheet(cur =>
          cur && cur.attemptId === attemptId ? { ...cur, loading: false, error: msg } : cur,
        )
        if (!transient) {
          clearPendingTdLaunch()
          scrubTdLaunchHash()
          onConsumeLaunch?.()
        }
      }
    },
    [onConsumeLaunch],
  )

  // Process pending deep-link room code or invitation launch safely without duplicates
  useEffect(() => {
    if (!pendingLaunch || !onlineEnabled || !currentUserId) return
    if (
      processedAttemptIdsRef.current.has(pendingLaunch.attemptId) ||
      inFlightAttemptIdRef.current === pendingLaunch.attemptId
    ) {
      return
    }

    inFlightAttemptIdRef.current = pendingLaunch.attemptId

    if (pendingLaunch.kind === 'invite') {
      processedAttemptIdsRef.current.add(pendingLaunch.attemptId)
      inFlightAttemptIdRef.current = null
      void loadInvitePreview(pendingLaunch.inviteId, pendingLaunch.attemptId)
      return
    }

    // Room-code deep link launch
    let active = true
    setOnlineBusy(true)
    void tdJoinRoom({ code: pendingLaunch.code })
      .then(({ room, alreadyMember }) => {
        processedAttemptIdsRef.current.add(pendingLaunch.attemptId)
        clearPendingTdLaunch()
        scrubTdLaunchHash()
        onConsumeLaunch?.()
        if (!active) return
        setJoinModalOpen(false)
        applyOnlineSnapshot(room, true)
        notify(alreadyMember ? `Reconnected to room ${room.code}` : `Joined room ${room.code}!`)
      })
      .catch(err => {
        processedAttemptIdsRef.current.add(pendingLaunch.attemptId)
        const transient = isTransientRpcError(err)
        if (!transient) {
          clearPendingTdLaunch()
          scrubTdLaunchHash()
          onConsumeLaunch?.()
        }
        if (!active) return
        if (transient) {
          setPrefillJoinCode(pendingLaunch.code)
          setJoinModalOpen(true)
          notify('Connection issue joining room — tap Join Room to retry.')
        } else {
          notify(formatTdRpcError(err))
        }
      })
      .finally(() => {
        inFlightAttemptIdRef.current = null
        if (active) setOnlineBusy(false)
      })

    return () => {
      active = false
    }
  }, [
    pendingLaunch,
    onlineEnabled,
    currentUserId,
    applyOnlineSnapshot,
    loadInvitePreview,
    notify,
    onConsumeLaunch,
  ])

  const handleToggleMute = useCallback(() => {
    setSfxMuted(prev => setTdSfxMuted(!prev))
  }, [])

  const isActivePassPlayMatchScreen =
    !onlineSnapshot &&
    (state.screen === 'arena' ||
      state.screen === 'player_reveal' ||
      state.screen === 'challenge' ||
      state.screen === 'round_complete')

  // Android / Capacitor hardware Back integration via CAMPUS nativeNavigation bridge
  useEffect(() => {
    setGameBackGuard(() => {
      if (howToOpen) {
        setHowToOpen(false)
        return true
      }
      if (reportTarget) {
        setReportTarget(null)
        return true
      }
      if (customDrawerOpen) {
        setCustomDrawerOpen(false)
        return true
      }
      if (inviteSheet) {
        clearPendingTdLaunch()
        scrubTdLaunchHash()
        onConsumeLaunch?.()
        setInviteSheet(null)
        return true
      }
      if (createModalOpen) {
        setCreateModalOpen(false)
        return true
      }
      if (joinModalOpen) {
        clearPendingTdLaunch()
        scrubTdLaunchHash()
        onConsumeLaunch?.()
        setJoinModalOpen(false)
        return true
      }
      if (leaveOnlinePromptOpen) {
        setLeaveOnlinePromptOpen(false)
        return true
      }
      if (leavePromptOpen) {
        setLeavePromptOpen(false)
        return true
      }
      if (onlineSnapshot) {
        if (onlineSnapshot.status === 'completed' || onlineSnapshot.status === 'cancelled') {
          clearOnlineTdRoomRef()
          setHasSavedOnlineRoom(false)
          setOnlineSnapshot(null)
          return true
        }
        if (activeOnlineSpin) return true
        setLeaveOnlinePromptOpen(true)
        return true
      }
      if (state.pendingSpin) {
        return true
      }
      if (isActivePassPlayMatchScreen) {
        setLeavePromptOpen(true)
        return true
      }
      if (state.screen === 'first_spinner_select') {
        setState(s => ({ ...s, screen: 'category_setup', updatedAt: Date.now() }))
        return true
      }
      if (state.screen === 'category_setup') {
        setState(s => ({ ...s, screen: 'pass_play_setup', updatedAt: Date.now() }))
        return true
      }
      if (state.screen === 'pass_play_setup' || state.screen === 'summary') {
        setState(s => ({ ...s, screen: 'home', updatedAt: Date.now() }))
        return true
      }
      onExitToHub()
      return true
    })
    return () => setGameBackGuard(null)
  }, [
    howToOpen,
    reportTarget,
    customDrawerOpen,
    inviteSheet,
    createModalOpen,
    joinModalOpen,
    leaveOnlinePromptOpen,
    leavePromptOpen,
    onlineSnapshot,
    activeOnlineSpin,
    state.screen,
    state.pendingSpin,
    isActivePassPlayMatchScreen,
    onConsumeLaunch,
    onExitToHub,
  ])

  // Pass & Play handlers
  const handleStartFreshPassPlay = () => {
    const fresh = createInitialTdState(hostInfo)
    setSavedBackup(null)
    setState({ ...fresh, screen: 'pass_play_setup' })
  }

  const handleResumeSaved = () => {
    const target = savedBackup ?? readSavedTdSession()
    if (!target) return
    setSavedBackup(null)
    setState(target)
  }

  const handleDiscardSaved = () => {
    clearTdSession()
    setSavedBackup(null)
    setState(createInitialTdState(hostInfo))
    notify('Saved game cleared.')
  }

  const handleSpin = useCallback(() => {
    setState(s => startBottleSpin(s))
  }, [])

  const handleSpinComplete = useCallback(() => {
    playRevealFanfare()
    setState(s => completeBottleSpin(s))
  }, [])

  const handleChooseTruthOrDare = useCallback((choice: TdChoice) => {
    gameHaptic('ability')
    playChoiceSting(choice)
    setState(s => chooseTruthOrDare(s, choice))
  }, [])

  const handleResolveChallenge = useCallback((outcome: 'completed' | 'skipped') => {
    gameHaptic(outcome === 'skipped' ? 'tap' : 'capture')
    playRoundCompleteSfx(outcome === 'skipped')
    setState(s => resolveCurrentChallenge(s, outcome))
  }, [])

  const handleContinueNextRound = useCallback(() => {
    gameHaptic('tap')
    setState(s => advanceToNextSpinner(s))
  }, [])

  const handleEndGame = useCallback(() => {
    setLeavePromptOpen(false)
    setState(s => endCurrentGame(s))
  }, [])

  const handlePauseToHome = useCallback(() => {
    setLeavePromptOpen(false)
    const snapshot = { ...state, pendingSpin: null, updatedAt: Date.now() }
    saveTdSession(snapshot)
    setSavedBackup(snapshot)
    setState({ ...snapshot, screen: 'home' })
  }, [state])

  // Online RPC helper wrapper
  const runOnlineAction = useCallback(
    async (action: () => Promise<void>) => {
      if (onlineBusy) return
      setOnlineBusy(true)
      try {
        await action()
      } catch (err) {
        notify(formatTdRpcError(err))
      } finally {
        setOnlineBusy(false)
      }
    },
    [onlineBusy, notify],
  )

  const handleResumeOnlineRoom = () => {
    if (!onlineEnabled || !currentUserId) return
    const saved = readOnlineTdRoomRef(currentUserId)
    if (!saved) {
      setHasSavedOnlineRoom(false)
      return
    }
    void runOnlineAction(async () => {
      try {
        const room = await tdGetRoomSnapshot(saved.roomId)
        if (room.status === 'completed' || room.status === 'cancelled') {
          clearOnlineTdRoomRef()
          setHasSavedOnlineRoom(false)
          notify('Your previous online room has ended.')
          return
        }
        applyOnlineSnapshot(room, false)
      } catch (err) {
        const msg = formatTdRpcError(err)
        if (/not an active member|not found|kicked|removed/i.test(msg)) {
          clearOnlineTdRoomRef()
          setHasSavedOnlineRoom(false)
        }
        throw err
      }
    })
  }

  const handleLeaveOnlineRoom = () => {
    if (!onlineSnapshot) return
    const targetRoomId = onlineSnapshot.id
    setLeaveOnlinePromptOpen(false)
    void runOnlineAction(async () => {
      await tdLeaveOrKick(targetRoomId, null)
      clearOnlineTdRoomRef()
      setHasSavedOnlineRoom(false)
      setOnlineSnapshot(null)
      setOnlineUserIds(new Set())
      setCustomDrawerOpen(false)
      notify('Left online room.')
    })
  }

  // Render Online Multiplayer view when `onlineSnapshot` is active
  if (onlineSnapshot) {
    const isOnlineHost = onlineSnapshot.hostId === currentUserId
    const tdPlayers = onlinePlayersToTdPlayers(onlineSnapshot.players)
    const tdCustomPrompts = onlineCustomPromptsToTd(onlineSnapshot.customPrompts)
    const disconnectedIds = computeDisconnectedPlayerIds(
      onlineSnapshot.players,
      onlineUserIds,
      onlineSnapshot.serverNow,
    )
    const onlinePendingCustom = tdCustomPrompts.filter(c => c.status === 'pending').length
    const onlineApprovedCustom = tdCustomPrompts.filter(c => c.status === 'approved').length

    const turnRemainingMs = onlineSnapshot.phaseDeadlineAt
      ? computeRemainingDeadlineMs(onlineSnapshot.phaseDeadlineAt, clockOffsetMs, nowTick)
      : 0
    const turnRemainingSec = onlineSnapshot.phaseDeadlineAt
      ? Math.ceil(turnRemainingMs / 1000)
      : null
    const turnTimeoutElapsed = Boolean(
      onlineSnapshot.turnTimeoutElapsed ||
        (onlineSnapshot.phaseDeadlineAt && turnRemainingMs === 0),
    )

    const isInLobby = onlineSnapshot.status === 'lobby' || onlineSnapshot.status === 'setup'
    const isCompleted = onlineSnapshot.status === 'completed'
    const isCancelled = onlineSnapshot.status === 'cancelled'
    const curRound = onlineSnapshot.currentRound
    const currentSpinner =
      tdPlayers.find(p => p.id === onlineSnapshot.currentSpinnerId) ?? tdPlayers[0]
    const selectedPlayer =
      tdPlayers.find(p => p.id === (curRound?.selectedUserId ?? onlineSnapshot.selectedPlayerId)) ?? null

    const showRevealOverlay =
      onlineSnapshot.status === 'playing' &&
      onlineSnapshot.roundPhase === 'spinning' &&
      !activeOnlineSpin &&
      settledSpinKey === currentOnlineSpinKey &&
      Boolean(selectedPlayer)

    const settlingRemainingMs = showRevealOverlay
      ? computeRemainingSpinMs(
          onlineSnapshot.spinStartedAt,
          onlineSnapshot.spinDurationMs,
          clockOffsetMs,
          nowTick,
        )
      : 0

    const activePrompt = onlineRoundToActivePrompt(curRound, onlineSnapshot.customPrompts)

    const showChallengeOverlay =
      onlineSnapshot.status === 'playing' &&
      onlineSnapshot.roundPhase === 'active_challenge' &&
      Boolean(selectedPlayer) &&
      Boolean(activePrompt)

    const showRoundCompleteOverlay =
      onlineSnapshot.status === 'playing' &&
      onlineSnapshot.roundPhase === 'round_complete' &&
      Boolean(currentSpinner) &&
      Boolean(curRound)

    const showArenaScreen =
      onlineSnapshot.status === 'playing' &&
      !showRevealOverlay &&
      !showChallengeOverlay &&
      !showRoundCompleteOverlay

    return (
      <div className="td-root" ref={rootRef} data-no-page-swipe="true">
        {isInLobby && (
          <OnlineLobbyScreen
            snapshot={onlineSnapshot}
            currentUserId={currentUserId}
            onlineUserIds={onlineUserIds}
            busy={onlineBusy}
            pendingCustomCount={onlinePendingCustom}
            onLeave={() => setLeaveOnlinePromptOpen(true)}
            onToggleReady={nextReady => {
              void runOnlineAction(async () => {
                const updated = await tdSetReady(onlineSnapshot.id, nextReady)
                applyOnlineSnapshot(updated, true)
              })
            }}
            onUpdateSetup={setupInput => {
              void runOnlineAction(async () => {
                const updated = await tdUpdateSetup({
                  roomId: onlineSnapshot.id,
                  ...setupInput,
                })
                applyOnlineSnapshot(updated, true)
                notify('Room setup saved.')
              })
            }}
            onStartMatch={firstSpinnerUserId => {
              void runOnlineAction(async () => {
                const updated = await tdStartMatch(onlineSnapshot.id, firstSpinnerUserId)
                applyOnlineSnapshot(updated, true)
              })
            }}
            onKickPlayer={targetUserId => {
              void runOnlineAction(async () => {
                const res = await tdLeaveOrKick(onlineSnapshot.id, targetUserId)
                if (res.room) applyOnlineSnapshot(res.room, true)
                notify('Player removed from lobby.')
              })
            }}
            onTransferHost={targetUserId => {
              void runOnlineAction(async () => {
                const updated = await tdTransferHost(onlineSnapshot.id, targetUserId)
                applyOnlineSnapshot(updated, true)
                notify('Host privileges transferred.')
              })
            }}
            onClaimHost={() => {
              void runOnlineAction(async () => {
                const updated = await tdClaimHost(onlineSnapshot.id)
                applyOnlineSnapshot(updated, true)
                notify('You are now the room Host.')
              })
            }}
            onInviteFriends={async inviteeIds => {
              const sent = await tdInviteFriends(onlineSnapshot.id, inviteeIds)
              notify(
                sent > 0
                  ? `Sent ${sent} invite(s) directly to Chats!`
                  : 'Invite could not be sent — make sure you follow each other or share an active DM.',
              )
            }}
            onOpenCustomDrawer={() => setCustomDrawerOpen(true)}
            onNotify={notify}
          />
        )}

        {showArenaScreen && (
          <BottleArenaScreen
            players={tdPlayers}
            currentSpinnerId={onlineSnapshot.currentSpinnerId}
            lastSelectedPlayerId={onlineSnapshot.lastSelectedPlayerId}
            disconnectedPlayerIds={disconnectedIds}
            roundNo={onlineSnapshot.currentRoundNo}
            bottleAngleDeg={onlineSnapshot.bottleAngleDeg}
            pendingSpin={activeOnlineSpin?.plan ?? null}
            pendingCustomCount={onlinePendingCustom}
            approvedCustomCount={onlineApprovedCustom}
            sfxMuted={sfxMuted}
            canSpin={onlineSnapshot.currentSpinnerId === currentUserId && onlineSnapshot.roundPhase === 'idle' && !onlineBusy}
            canEndGame={isOnlineHost}
            canClaimHost={onlineSnapshot.canClaimHost}
            turnTimeoutElapsed={turnTimeoutElapsed}
            turnRemainingSec={turnRemainingSec}
            isHost={isOnlineHost}
            waitingLabel={
              onlineSnapshot.currentSpinnerId === currentUserId
                ? undefined
                : `Waiting for ${currentSpinner?.name ?? 'spinner'} to spin...`
            }
            onToggleMute={handleToggleMute}
            onSpin={() => {
              void runOnlineAction(async () => {
                const updated = await tdSpinBottle(onlineSnapshot.id, onlineSnapshot.eventSeq)
                applyOnlineSnapshot(updated, true)
              })
            }}
            onSpinComplete={() => {
              if (!currentOnlineSpinKey) return
              playRevealFanfare()
              setSettledSpinKey(currentOnlineSpinKey)
              setActiveOnlineSpin(null)
            }}
            onOpenCustomDrawer={() => setCustomDrawerOpen(true)}
            onRequestBack={() => {
              if (!activeOnlineSpin) setLeaveOnlinePromptOpen(true)
            }}
            onEndGame={() => {
              void runOnlineAction(async () => {
                const ended = await tdEndGame(onlineSnapshot.id)
                applyOnlineSnapshot(ended, true)
              })
            }}
            onClaimHost={() => {
              void runOnlineAction(async () => {
                const updated = await tdClaimHost(onlineSnapshot.id)
                applyOnlineSnapshot(updated, true)
                notify('You are now the room Host.')
              })
            }}
            onSkipStalledTurn={() => {
              void runOnlineAction(async () => {
                const updated = await tdHostSkipStalledTurn(
                  onlineSnapshot.id,
                  onlineSnapshot.eventSeq,
                )
                applyOnlineSnapshot(updated, true)
                notify('Skipped inactive turn.')
              })
            }}
            onOpenReport={() => {
              const targetPlayer = onlineSnapshot.players.find(
                p => p.userId !== currentUserId && p.userId === onlineSnapshot.currentSpinnerId,
              )
              setReportTarget(
                targetPlayer
                  ? {
                      reportType: 'player_behavior',
                      targetLabel: `Player: ${targetPlayer.displayName}`,
                      reportedUserId: targetPlayer.userId,
                    }
                  : {
                      reportType: 'room_behavior',
                      targetLabel: `Room ${onlineSnapshot.code}`,
                    },
              )
            }}
          />
        )}

        {showRevealOverlay && selectedPlayer && (
          <PlayerRevealModal
            selectedPlayer={selectedPlayer}
            spinnerName={currentSpinner?.name ?? 'Spinner'}
            canChoose={selectedPlayer.id === currentUserId && !onlineBusy}
            settlingRemainingMs={settlingRemainingMs}
            isHost={isOnlineHost}
            turnTimeoutElapsed={turnTimeoutElapsed}
            turnRemainingSec={turnRemainingSec}
            onSkipStalledTurn={() => {
              void runOnlineAction(async () => {
                const updated = await tdHostSkipStalledTurn(
                  onlineSnapshot.id,
                  onlineSnapshot.eventSeq,
                )
                applyOnlineSnapshot(updated, true)
                notify('Skipped stalled turn.')
              })
            }}
            onChoose={choice => {
              void runOnlineAction(async () => {
                gameHaptic('ability')
                const updated = await tdChooseChallenge(
                  onlineSnapshot.id,
                  choice,
                  onlineSnapshot.currentRoundNo,
                )
                applyOnlineSnapshot(updated, true)
              })
            }}
          />
        )}

        {showChallengeOverlay && selectedPlayer && activePrompt && (
          <ChallengeModal
            selectedPlayer={selectedPlayer}
            prompt={activePrompt}
            canResolve={selectedPlayer.id === currentUserId && !onlineBusy}
            isHost={isOnlineHost}
            turnTimeoutElapsed={turnTimeoutElapsed}
            turnRemainingSec={turnRemainingSec}
            onSkipStalledTurn={() => {
              void runOnlineAction(async () => {
                const updated = await tdResolveChallenge(
                  onlineSnapshot.id,
                  'timeout_skipped',
                  onlineSnapshot.currentRoundNo,
                )
                applyOnlineSnapshot(updated, true)
                notify('Turn timed out & skipped.')
              })
            }}
            onReportPrompt={
              curRound?.customPromptId
                ? () =>
                    setReportTarget({
                      reportType: 'custom_prompt',
                      targetLabel: activePrompt.text.slice(0, 70),
                      customPromptId: curRound.customPromptId,
                    })
                : undefined
            }
            onComplete={() => {
              void runOnlineAction(async () => {
                gameHaptic('capture')
                const updated = await tdResolveChallenge(
                  onlineSnapshot.id,
                  'completed',
                  onlineSnapshot.currentRoundNo,
                )
                applyOnlineSnapshot(updated, true)
              })
            }}
            onSkip={() => {
              void runOnlineAction(async () => {
                gameHaptic('tap')
                const updated = await tdResolveChallenge(
                  onlineSnapshot.id,
                  'skipped',
                  onlineSnapshot.currentRoundNo,
                )
                applyOnlineSnapshot(updated, true)
              })
            }}
          />
        )}

        {showRoundCompleteOverlay && curRound && currentSpinner && (
          <RoundCompleteOverlay
            outcome={
              curRound.outcome === 'pending' ? 'completed' : curRound.outcome
            }
            nextSpinner={currentSpinner}
            roundNo={onlineSnapshot.currentRoundNo}
            canContinue={(onlineSnapshot.currentSpinnerId === currentUserId || isOnlineHost) && !onlineBusy}
            canEndGame={isOnlineHost && !onlineBusy}
            onContinue={() => {
              void runOnlineAction(async () => {
                const updated = await tdAdvanceTurn(
                  onlineSnapshot.id,
                  onlineSnapshot.currentRoundNo,
                )
                applyOnlineSnapshot(updated, true)
              })
            }}
            onEndGame={() => {
              void runOnlineAction(async () => {
                const ended = await tdEndGame(onlineSnapshot.id)
                applyOnlineSnapshot(ended, true)
              })
            }}
          />
        )}

        {isCompleted && (
          <GameSummaryScreen
            state={onlineSnapshotToSummaryState(onlineSnapshot)}
            modeLabel={`Online Room · ${onlineSnapshot.code}`}
            playAgainLabel="Create New Online Room"
            onPlayAgain={() => {
              clearOnlineTdRoomRef()
              setHasSavedOnlineRoom(false)
              setOnlineSnapshot(null)
              setCreateModalOpen(true)
            }}
            onBackHome={() => {
              clearOnlineTdRoomRef()
              setHasSavedOnlineRoom(false)
              setOnlineSnapshot(null)
            }}
            onSharePost={onSharePost}
            onNotify={notify}
          />
        )}

        {isCancelled && (
          <section className="td-screen td-summary-screen" aria-label="Room Closed">
            <div className="td-complete-center">
              <h2 className="td-complete-title">Room Closed</h2>
              <p className="td-complete-sub">
                Not enough players remained to continue this online match.
              </p>
              <button
                type="button"
                className="td-gold-btn td-btn-lg"
                onClick={() => {
                  clearOnlineTdRoomRef()
                  setHasSavedOnlineRoom(false)
                  setOnlineSnapshot(null)
                }}
              >
                Back to Game Home
              </button>
            </div>
          </section>
        )}

        {customDrawerOpen && (
          <CustomQuestionsDrawer
            players={tdPlayers}
            defaultCategoryIds={onlineSnapshot.selectedCategoryIds}
            defaultDifficulty={onlineSnapshot.difficulty}
            customPrompts={tdCustomPrompts}
            isOnlineMode
            canModerate={isOnlineHost}
            currentUserId={currentUserId}
            onSubmitPrompt={async input => {
              try {
                const updated = await tdSubmitCustomPrompt({
                  roomId: onlineSnapshot.id,
                  categoryId: input.categoryId,
                  type: input.type,
                  difficulty: input.difficulty,
                  text: input.text,
                })
                applyOnlineSnapshot(updated, true)
                return { error: null }
              } catch (err) {
                return { error: formatTdRpcError(err) }
              }
            }}
            onReviewPrompt={async (promptId, decision) => {
              await runOnlineAction(async () => {
                const updated = await tdReviewCustomPrompt(
                  onlineSnapshot.id,
                  promptId,
                  decision,
                )
                applyOnlineSnapshot(updated, true)
                notify(decision === 'approved' ? 'Question approved!' : 'Question rejected.')
              })
            }}
            onReportPrompt={(promptId, promptText) => {
              setReportTarget({
                reportType: 'custom_prompt',
                targetLabel: promptText.slice(0, 70),
                customPromptId: promptId,
              })
            }}
            onClose={() => setCustomDrawerOpen(false)}
            onNotify={notify}
          />
        )}

        {reportTarget && (
          <TdReportModal
            targetLabel={reportTarget.targetLabel}
            reportType={reportTarget.reportType}
            busy={onlineBusy}
            onSubmit={reason => {
              void runOnlineAction(async () => {
                const res = await tdReportContent({
                  roomId: onlineSnapshot.id,
                  reportType: reportTarget.reportType,
                  reason,
                  customPromptId: reportTarget.customPromptId,
                  reportedUserId: reportTarget.reportedUserId,
                })
                setReportTarget(null)
                notify(res.alreadyReported ? 'Already reported earlier.' : 'Report submitted to moderators.')
              })
            }}
            onClose={() => setReportTarget(null)}
          />
        )}

        {leaveOnlinePromptOpen && (
          <div
            className="td-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-labelledby="td-leave-online-title"
            onClick={() => setLeaveOnlinePromptOpen(false)}
          >
            <div className="td-sheet-card td-leave-sheet" onClick={e => e.stopPropagation()}>
              <h2 id="td-leave-online-title">Leave Online Room?</h2>
              <p className="td-screen-subtitle">
                {isOnlineHost
                  ? 'Leaving transfers Host automatically or closes an empty lobby.'
                  : 'You can rejoin anytime before the room closes using the code.'}
              </p>
              <div className="td-footer-cta">
                <button
                  type="button"
                  className="td-gold-btn td-btn-lg"
                  onClick={() => setLeaveOnlinePromptOpen(false)}
                >
                  Stay in Room
                </button>
                <button
                  type="button"
                  className="td-glass-btn td-danger-btn"
                  disabled={onlineBusy}
                  onClick={handleLeaveOnlineRoom}
                >
                  Leave Room
                </button>
                {isOnlineHost && onlineSnapshot.status === 'playing' && (
                  <button
                    type="button"
                    className="td-glass-btn"
                    disabled={onlineBusy}
                    onClick={() => {
                      setLeaveOnlinePromptOpen(false)
                      void runOnlineAction(async () => {
                        const ended = await tdEndGame(onlineSnapshot.id)
                        applyOnlineSnapshot(ended, true)
                      })
                    }}
                  >
                    End Match for Everyone
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    )
  }

  // Pass & Play + Online Home Modals
  const selectedPlayer =
    state.players.find(p => p.id === state.selectedPlayerId) ?? null
  const currentSpinner =
    state.players.find(p => p.id === state.currentSpinnerId) ?? state.players[0]
  const pendingCustomCount = state.customPrompts.filter(c => c.status === 'pending').length
  const approvedCustomCount = state.customPrompts.filter(c => c.status === 'approved').length

  return (
    <div className="td-root" ref={rootRef} data-no-page-swipe="true">
      {state.screen === 'home' && (
        <TdHomeScreen
          hasSavedSession={Boolean(savedBackup)}
          savedRoundNo={savedBackup?.roundNo ?? 1}
          savedPlayerCount={savedBackup?.players.length ?? 0}
          hasSavedOnlineRoom={hasSavedOnlineRoom}
          onlineEnabled={onlineEnabled && Boolean(currentUserId)}
          pendingInviteCount={pendingInviteCount}
          sfxMuted={sfxMuted}
          howToOpen={howToOpen}
          onOpenHowTo={() => setHowToOpen(true)}
          onCloseHowTo={() => setHowToOpen(false)}
          onToggleMute={handleToggleMute}
          onBackToHub={onExitToHub}
          onStartPassPlay={handleStartFreshPassPlay}
          onResumeSaved={handleResumeSaved}
          onDiscardSaved={handleDiscardSaved}
          onResumeOnline={handleResumeOnlineRoom}
          onOpenCreateOnline={() => {
            if (!onlineEnabled || !currentUserId) {
              notify('Online multiplayer requires signing in while online — try Pass & Play!')
              return
            }
            setCreateModalOpen(true)
          }}
          onOpenJoinOnline={() => {
            if (!onlineEnabled || !currentUserId) {
              notify('Online multiplayer requires signing in while online — try Pass & Play!')
              return
            }
            setPrefillJoinCode('')
            setJoinModalOpen(true)
          }}
          onNotify={notify}
        />
      )}

      {state.screen === 'pass_play_setup' && (
        <PassPlaySetupScreen
          players={state.players}
          onBack={() => setState(s => ({ ...s, screen: 'home', updatedAt: Date.now() }))}
          onAddPlayer={name => setState(s => addPassPlayPlayer(s, name))}
          onRemovePlayer={id => setState(s => removePassPlayPlayer(s, id))}
          onRenamePlayer={(id, next) => setState(s => renamePassPlayPlayer(s, id, next))}
          onProceed={() => setState(s => ({ ...s, screen: 'category_setup', updatedAt: Date.now() }))}
          onNotify={notify}
        />
      )}

      {state.screen === 'category_setup' && (
        <CategorySetupScreen
          selectedCategoryIds={state.selectedCategoryIds}
          difficulty={state.difficulty}
          onBack={() => setState(s => ({ ...s, screen: 'pass_play_setup', updatedAt: Date.now() }))}
          onToggleCategory={id => setState(s => toggleCategorySelection(s, id))}
          onSelectDifficulty={diff => setState(s => setDifficultyLevel(s, diff))}
          onNextToSpinner={() =>
            setState(s => ({ ...s, screen: 'first_spinner_select', updatedAt: Date.now() }))
          }
        />
      )}

      {state.screen === 'first_spinner_select' && (
        <FirstSpinnerSelectScreen
          players={state.players}
          currentSpinnerId={state.currentSpinnerId}
          onBack={() => setState(s => ({ ...s, screen: 'category_setup', updatedAt: Date.now() }))}
          onSelectSpinner={id =>
            setState(s => ({ ...s, currentSpinnerId: id, updatedAt: Date.now() }))
          }
          onLaunchArena={id => setState(s => setFirstSpinner(s, id))}
        />
      )}

      {state.screen === 'arena' && (
        <BottleArenaScreen
          players={state.players}
          currentSpinnerId={state.currentSpinnerId}
          lastSelectedPlayerId={state.lastSelectedPlayerId}
          roundNo={state.roundNo}
          bottleAngleDeg={state.bottleAngleDeg}
          pendingSpin={state.pendingSpin}
          pendingCustomCount={pendingCustomCount}
          approvedCustomCount={approvedCustomCount}
          sfxMuted={sfxMuted}
          onToggleMute={handleToggleMute}
          onSpin={handleSpin}
          onSpinComplete={handleSpinComplete}
          onOpenCustomDrawer={() => setCustomDrawerOpen(true)}
          onRequestBack={() => {
            if (!state.pendingSpin) setLeavePromptOpen(true)
          }}
          onEndGame={handleEndGame}
        />
      )}

      {state.screen === 'player_reveal' && selectedPlayer && (
        <PlayerRevealModal
          selectedPlayer={selectedPlayer}
          spinnerName={currentSpinner?.name ?? 'Spinner'}
          onChoose={handleChooseTruthOrDare}
        />
      )}

      {state.screen === 'challenge' && selectedPlayer && state.activePrompt && (
        <ChallengeModal
          selectedPlayer={selectedPlayer}
          prompt={state.activePrompt}
          onComplete={() => handleResolveChallenge('completed')}
          onSkip={() => handleResolveChallenge('skipped')}
        />
      )}

      {state.screen === 'round_complete' && selectedPlayer && state.lastOutcome && (
        <RoundCompleteOverlay
          outcome={state.lastOutcome}
          nextSpinner={selectedPlayer}
          roundNo={state.roundNo}
          onContinue={handleContinueNextRound}
          onEndGame={handleEndGame}
        />
      )}

      {state.screen === 'summary' && (
        <GameSummaryScreen
          state={state}
          onPlayAgain={() => setState(s => replayWithSamePlayers(s))}
          onBackHome={() => {
            clearTdSession()
            setSavedBackup(null)
            setState(createInitialTdState(hostInfo))
          }}
          onSharePost={onSharePost}
          onNotify={notify}
        />
      )}

      {customDrawerOpen && (
        <CustomQuestionsDrawer
          players={state.players}
          defaultCategoryIds={state.selectedCategoryIds}
          defaultDifficulty={state.difficulty}
          customPrompts={state.customPrompts}
          onSubmitPrompt={input => {
            const res = submitCustomPrompt(state, input)
            if (res.error) return { error: res.error }
            setState(res.state)
            return { error: null }
          }}
          onReviewPrompt={(promptId, decision) => {
            setState(s => reviewCustomPrompt(s, promptId, decision))
            notify(decision === 'approved' ? 'Question approved!' : 'Question rejected.')
          }}
          onClose={() => setCustomDrawerOpen(false)}
          onNotify={notify}
        />
      )}

      {leavePromptOpen && (
        <div
          className="td-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="td-leave-title"
          onClick={() => setLeavePromptOpen(false)}
        >
          <div className="td-sheet-card td-leave-sheet" onClick={e => e.stopPropagation()}>
            <h2 id="td-leave-title">Pause or End Game?</h2>
            <p className="td-screen-subtitle">
              Your Pass &amp; Play progress is auto-saved on this device.
            </p>
            <div className="td-footer-cta">
              <button
                type="button"
                className="td-gold-btn td-btn-lg"
                onClick={() => setLeavePromptOpen(false)}
              >
                Resume Match
              </button>
              <button type="button" className="td-glass-btn" onClick={handlePauseToHome}>
                Save &amp; Return to Home
              </button>
              <button
                type="button"
                className="td-glass-btn td-danger-btn"
                onClick={handleEndGame}
              >
                End Game &amp; View Summary
              </button>
            </div>
          </div>
        </div>
      )}

      {createModalOpen && (
        <OnlineCreateRoomModal
          busy={onlineBusy}
          onCreate={opts => {
            void runOnlineAction(async () => {
              const room = await tdCreateRoom(opts)
              setCreateModalOpen(false)
              applyOnlineSnapshot(room, true)
            })
          }}
          onClose={() => setCreateModalOpen(false)}
        />
      )}

      {joinModalOpen && (
        <OnlineJoinRoomModal
          busy={onlineBusy}
          initialCode={prefillJoinCode}
          onJoinCode={code => {
            void runOnlineAction(async () => {
              const { room, alreadyMember } = await tdJoinRoom({ code })
              clearPendingTdLaunch()
              scrubTdLaunchHash()
              onConsumeLaunch?.()
              setJoinModalOpen(false)
              applyOnlineSnapshot(room, true)
              notify(alreadyMember ? `Reconnected to ${room.code}` : `Joined room ${room.code}!`)
            })
          }}
          onJoinRoomId={roomId => {
            void runOnlineAction(async () => {
              const { room } = await tdJoinRoom({ roomId })
              setJoinModalOpen(false)
              applyOnlineSnapshot(room, true)
              notify(`Joined room ${room.code}!`)
            })
          }}
          onRespondInvite={(inviteId, accept) => {
            void runOnlineAction(async () => {
              const res = await tdRespondInvite(inviteId, accept)
              setPendingInviteCount(c => Math.max(0, c - 1))
              if (accept && res.room) {
                setJoinModalOpen(false)
                applyOnlineSnapshot(res.room, true)
                notify(`Joined ${res.room.code}!`)
              }
            })
          }}
          onClose={() => {
            clearPendingTdLaunch()
            scrubTdLaunchHash()
            onConsumeLaunch?.()
            setJoinModalOpen(false)
          }}
        />
      )}

      {inviteSheet && (
        <InviteLaunchSheet
          preview={inviteSheet.preview}
          loading={inviteSheet.loading}
          error={inviteSheet.error}
          busy={onlineBusy}
          onAccept={() => {
            void runOnlineAction(async () => {
              const res = await tdRespondInvite(inviteSheet.inviteId, true)
              clearPendingTdLaunch()
              scrubTdLaunchHash()
              onConsumeLaunch?.()
              setInviteSheet(null)
              if (res.room) {
                applyOnlineSnapshot(res.room, true)
                notify(`Joined ${res.room.code}!`)
              }
            })
          }}
          onDecline={() => {
            void runOnlineAction(async () => {
              await tdRespondInvite(inviteSheet.inviteId, false)
              clearPendingTdLaunch()
              scrubTdLaunchHash()
              onConsumeLaunch?.()
              setInviteSheet(null)
              notify('Invitation declined.')
            })
          }}
          onRetry={() => void loadInvitePreview(inviteSheet.inviteId, inviteSheet.attemptId)}
          onDismiss={() => {
            clearPendingTdLaunch()
            scrubTdLaunchHash()
            onConsumeLaunch?.()
            setInviteSheet(null)
          }}
        />
      )}
    </div>
  )
}
