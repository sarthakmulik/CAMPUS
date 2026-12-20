import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as React from 'react'
import { createElement } from 'react'
// @ts-expect-error react-dom/server.browser shares renderToStaticMarkup signature
import { renderToStaticMarkup } from 'react-dom/server.browser'

;(globalThis as { React?: unknown }).React = React

import { ConnectionQuality, ConnectionState, RoomEvent, Track } from 'livekit-client'
import ChatSharedCard from '../../components/chat/ChatSharedCard.tsx'
import ActiveCallView from './components/ActiveCallView.tsx'
import IncomingCallView from './components/IncomingCallView.tsx'
import MinimizedCallDock from './components/MinimizedCallDock.tsx'
import type { CallContextValue } from './CallContext.tsx'
import type { ChatMessage } from '../../lib/db.ts'
import { subscribeCallSession, subscribeIncomingCalls, shouldApplyCallSnapshot } from './api/callRealtime.ts'
import { LiveKitWebEngine } from './engine/LiveKitWebEngine.ts'
import {
  createInitialCallState,
  derivePhaseFromSnapshot,
  mergeCallSnapshotIntoState,
  shouldFetchMediaToken,
} from './state/callStateReducer.ts'
import type { CallSnapshot, CampusCallRecord } from './types.ts'

const USER_A = '11111111-1111-4111-8111-111111111111'
const USER_B = '22222222-2222-4222-8222-222222222222'
const CALL_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CALL_2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const CONV_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function makeSnapshot(overrides: {
  call?: Partial<CampusCallRecord>
  participants?: Array<{
    user_id: string
    device_id?: string | null
    invitation_status?: string
    participant_role?: string
    left_at?: string | null
  }>
} = {}): CallSnapshot {
  const now = new Date().toISOString()
  const call: CampusCallRecord = {
    id: CALL_1,
    conversation_id: CONV_1,
    call_type: 'direct',
    initiator_id: USER_A,
    room_name: 'cmp_call_test',
    status: 'initiated',
    state_version: 1,
    max_participants: 2,
    policy: { allow_member_start: true, allow_member_join: true },
    created_at: now,
    ringing_started_at: null,
    accepted_at: null,
    connected_at: null,
    ended_at: null,
    expires_at: new Date(Date.now() + 45_000).toISOString(),
    ended_by: null,
    end_reason: null,
    metadata: {},
    ...overrides.call,
  }
  const parts = (overrides.participants ?? [
    { user_id: USER_A, device_id: 'dev-a', invitation_status: 'accepted', participant_role: 'caller' },
    { user_id: USER_B, device_id: null, invitation_status: 'invited', participant_role: 'callee' },
  ]).map((p, idx) => ({
    id: `part-${idx}`,
    call_id: call.id,
    user_id: p.user_id,
    device_id: p.device_id ?? null,
    participant_identity: `u_${p.user_id}`,
    participant_role: (p.participant_role ?? 'member') as 'caller' | 'callee' | 'host' | 'moderator' | 'member',
    invitation_status: (p.invitation_status ?? 'invited') as 'invited' | 'ringing' | 'accepted' | 'declined' | 'missed' | 'cancelled' | 'left' | 'removed' | 'busy',
    media_connection_status: 'disconnected' as const,
    joined_at: null,
    left_at: p.left_at ?? null,
    is_muted: false,
    is_camera_enabled: true,
    last_seen_at: null,
    created_at: now,
    updated_at: now,
  }))
  return { call, participants: parts }
}

// ---------------------------------------------------------------------------
// 1. State Reducer & Token Eligibility Guards
// ---------------------------------------------------------------------------

test('callStateReducer derives lifecycle phases, ignores colliding secondary calls, and guards media token eligibility', () => {
  const incomingSnap = makeSnapshot({ call: { status: 'ringing' } })
  assert.equal(derivePhaseFromSnapshot(incomingSnap, USER_B, 'disconnected'), 'incoming_ringing')
  assert.equal(derivePhaseFromSnapshot(incomingSnap, USER_A, 'disconnected'), 'outgoing_ringing')

  // Callee invited -> not eligible for LiveKit token until accepted
  assert.equal(shouldFetchMediaToken(incomingSnap, USER_B, 'dev-b1'), false)
  // Caller accepted on dev-a -> eligible on dev-a, blocked on dev-a2
  assert.equal(shouldFetchMediaToken(incomingSnap, USER_A, 'dev-a'), true)
  assert.equal(shouldFetchMediaToken(incomingSnap, USER_A, 'dev-a2'), false)

  // Secondary incoming call snapshot ignored while USER_A is actively connecting CALL_1
  let state = createInitialCallState('dev-a')
  state = mergeCallSnapshotIntoState(state, incomingSnap, USER_A)
  assert.equal(state.phase, 'outgoing_ringing')

  const otherSnap = makeSnapshot({
    call: { id: CALL_2, status: 'ringing', initiator_id: USER_B },
    participants: [
      { user_id: USER_B, invitation_status: 'accepted' },
      { user_id: USER_A, invitation_status: 'invited' },
    ],
  })
  const mergedDuringActive = mergeCallSnapshotIntoState(state, otherSnap, USER_A)
  assert.equal(mergedDuringActive.activeCall?.id, CALL_1)

  // Terminal status updates end state cleanly
  const removedSnap = makeSnapshot({
    call: { status: 'connected', call_type: 'group' },
    participants: [
      { user_id: USER_A, invitation_status: 'accepted' },
      { user_id: USER_B, invitation_status: 'removed', left_at: new Date().toISOString() },
    ],
  })
  const bState = mergeCallSnapshotIntoState(createInitialCallState('dev-b'), removedSnap, USER_B)
  assert.equal(bState.phase, 'ended')
  assert.equal(bState.endedSummary, 'Removed from call')
})

// ---------------------------------------------------------------------------
// 2. Realtime Session & App-Root Incoming Subscription Tests
// ---------------------------------------------------------------------------

function createMockSupabaseRealtime() {
  const removedChannels: unknown[] = []
  const channels: Array<{
    name: string
    pgHandlers: Array<{ table: string; cb: (payload: unknown) => void }>
    subCb?: (status: string) => void
  }> = []

  const client = {
    channel(name: string) {
      const ch = {
        name,
        pgHandlers: [] as Array<{ table: string; cb: (payload: unknown) => void }>,
        subCb: undefined as ((status: string) => void) | undefined,
        on(_kind: string, filter: { table: string }, cb: (payload: unknown) => void) {
          this.pgHandlers.push({ table: filter.table, cb })
          return this
        },
        subscribe(cb: (status: string) => void) {
          this.subCb = cb
          channels.push(this)
          cb('SUBSCRIBED')
          return this
        },
      }
      return ch
    },
    removeChannel(ch: unknown) {
      removedChannels.push(ch)
      return Promise.resolve('ok')
    },
  }
  return { client: client as unknown as NonNullable<typeof import('../../lib/supabase.ts').supabase>, channels, removedChannels }
}

test('subscribeCallSession rejects stale state_version, syncs on resume, and cleans up channels', async () => {
  const mock = createMockSupabaseRealtime()
  let resumeCb = null as (() => void) | null
  const receivedVersions: number[] = []
  let serverVersion = 2

  const sub = subscribeCallSession({
    callId: CALL_1,
    initialVersion: 1,
    realtimeClient: mock.client,
    fetchSnapshotFn: async () => makeSnapshot({ call: { state_version: serverVersion, status: serverVersion >= 4 ? 'ended' : 'accepted' } }),
    subscribeResumeFn: (cb) => {
      resumeCb = cb
      return () => { resumeCb = null }
    },
    subscribePauseFn: () => () => {},
    onSnapshot: (snap) => {
      receivedVersions.push(snap.call.state_version)
    },
  })

  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(receivedVersions, [2])

  // Monotonicity guard drops lower version
  assert.equal(shouldApplyCallSnapshot(CALL_1, 3, makeSnapshot({ call: { state_version: 2 } })), false)
  assert.equal(shouldApplyCallSnapshot(CALL_1, 3, makeSnapshot({ call: { state_version: 3, status: 'ended' } })), true)

  // Resume reconciles latest version after background wake
  serverVersion = 4
  resumeCb?.()
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(receivedVersions, [2, 4])

  sub.dispose()
  assert.equal(mock.removedChannels.length, 1)
})

test('subscribeIncomingCalls receives pending call snapshots at app root and clears declined ones', async () => {
  const mock = createMockSupabaseRealtime()
  const incoming: string[] = []
  const cleared: string[] = []

  const sub = subscribeIncomingCalls({
    userId: USER_B,
    realtimeClient: mock.client,
    fetchLatestActiveFn: async () => makeSnapshot({ call: { id: CALL_1, status: 'initiated' } }),
    fetchSnapshotFn: async () => makeSnapshot({ call: { id: CALL_2, status: 'ringing' } }),
    subscribeResumeFn: () => () => {},
    onIncomingOrActiveCall: (s) => incoming.push(s.call.id),
    onCallNoLongerPending: (id) => cleared.push(id),
  })

  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(incoming, [CALL_1])

  // Simulate decline via participant row change
  mock.channels[0].pgHandlers[0].cb({ new: { call_id: CALL_1, invitation_status: 'declined', left_at: new Date().toISOString() } })
  assert.deepEqual(cleared, [CALL_1])

  sub.dispose()
  assert.equal(mock.removedChannels.length, 1)
})

// ---------------------------------------------------------------------------
// 3. LiveKitWebEngine Graceful Hardware Fallback & Track Teardown
// ---------------------------------------------------------------------------

test('LiveKitWebEngine survives camera denial with audio intact, flips camera, and stops all local tracks on disconnect', async () => {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  let trackStopped = 0
  let restartedFacingMode: string | null = null
  let disconnectedCalls = 0
  let micEnabled = false
  let camEnabled = false

  const fakeLocalVideoTrack = {
    stop: () => { trackStopped += 1 },
    restartTrack: async (opts: { facingMode?: string }) => {
      restartedFacingMode = opts.facingMode ?? null
    },
  }
  const fakeLocalAudioTrack = {
    stop: () => { trackStopped += 1 },
  }

  const fakeRoom = {
    state: ConnectionState.Connected,
    canPlaybackAudio: true,
    activeSpeakers: [],
    remoteParticipants: new Map(),
    localParticipant: {
      connectionQuality: ConnectionQuality.Good,
      get isMicrophoneEnabled() { return micEnabled },
      get isCameraEnabled() { return camEnabled },
      trackPublications: new Map([
        ['cam', { track: fakeLocalVideoTrack, isMuted: false }],
        ['mic', { track: fakeLocalAudioTrack, isMuted: false }],
      ]),
      getTrackPublication(src: Track.Source) {
        if (src === Track.Source.Camera && camEnabled) return { track: fakeLocalVideoTrack, isMuted: false }
        return undefined
      },
      async setMicrophoneEnabled(v: boolean) {
        micEnabled = v
      },
      async setCameraEnabled(v: boolean) {
        if (v && !camEnabled) {
          throw new Error('Camera permission denied')
        }
        camEnabled = v
      },
    },
    on(evt: string, fn: (...args: unknown[]) => void) {
      if (!listeners.has(evt)) listeners.set(evt, new Set())
      listeners.get(evt)!.add(fn)
      return this
    },
    async connect() {
      this.state = ConnectionState.Connected
    },
    async startAudio() {
      this.canPlaybackAudio = true
    },
    async disconnect() {
      disconnectedCalls += 1
      this.state = ConnectionState.Disconnected
    },
  }

  // First connect: camera throws permission error -> voice still stays active
  const engine = new LiveKitWebEngine({
    createRoom: () => fakeRoom as unknown as import('livekit-client').Room,
  })
  await engine.connect('wss://test.livekit.cloud', 'tok', { cameraEnabled: true, micEnabled: true })
  const snap1 = engine.getSnapshot()
  assert.equal(snap1.connectionState, 'connected')
  assert.equal(snap1.localAudioEnabled, true)
  assert.equal(snap1.localVideoEnabled, false)
  assert.equal(snap1.videoError, 'Camera permission denied')

  // Allow camera now & flip camera
  fakeRoom.localParticipant.setCameraEnabled = async (v: boolean) => { camEnabled = v }
  assert.equal(await engine.setCameraEnabled(true), true)
  assert.equal(await engine.flipCamera(), 'environment')
  assert.equal(restartedFacingMode, 'environment')
  assert.equal(engine.getSnapshot().localVideoTrack, fakeLocalVideoTrack)

  // Reconnecting counter increments cleanly
  listeners.get(RoomEvent.Reconnecting)?.forEach((fn) => fn())
  assert.equal(engine.getReconnectCount(), 1)

  // Disconnect stops ALL local tracks & clears state cleanly
  await engine.disconnect()
  assert.equal(disconnectedCalls, 1)
  assert.equal(trackStopped >= 2, true)
  assert.equal(engine.getSnapshot().connectionState, 'disconnected')
})

// ---------------------------------------------------------------------------
// 4. App Root & Device Sync Integration Contracts
// ---------------------------------------------------------------------------

test('App.tsx mounts CallProvider at root and nativePush.ts syncs device_id for calling', () => {
  const appSrc = readFileSync(resolve(process.cwd(), 'src/App.tsx'), 'utf8')
  const pushSrc = readFileSync(resolve(process.cwd(), 'src/platform/nativePush.ts'), 'utf8')
  const callCtxSrc = readFileSync(resolve(process.cwd(), 'src/features/calling/CallContext.tsx'), 'utf8')
  const chatsSrc = readFileSync(resolve(process.cwd(), 'src/components/Chats.tsx'), 'utf8')
  const mainSrc = readFileSync(resolve(process.cwd(), 'src/main.tsx'), 'utf8')

  assert.ok(appSrc.includes("from './features/calling/CallContext'"))
  assert.ok(appSrc.includes('<CallProvider'))
  assert.ok(pushSrc.includes('upsertCallDeviceStatus'))
  assert.ok(pushSrc.includes('getOrCreateCallingDeviceId'))
  // Phase 4 lazy-loading keeps livekit-client out of initial root chunk
  assert.ok(callCtxSrc.includes("import('./engine/LiveKitWebEngine')"))
  assert.ok(callCtxSrc.includes("lazy(() => import('./components/CallOverlayHost'))"))
  assert.ok(chatsSrc.includes('chat-call-trigger'))
  assert.ok(chatsSrc.includes('chat-ongoing-call-banner'))
  assert.ok(chatsSrc.includes("message.sharedKind !== 'call_log'"))
  assert.ok(mainSrc.includes("import './styles.calling.css'"))
})

test('ChatSharedCard renders call_log timeline variants cleanly even when sharedAvailable is false', () => {
  const baseMsg: ChatMessage = {
    id: 'msg-1',
    conversationId: CONV_1,
    senderId: USER_A,
    senderName: 'Alice',
    senderUsername: 'alice',
    senderAvatarUrl: null,
    body: 'Video call · 02:14',
    createdAt: new Date().toISOString(),
    editedAt: null,
    deletedAt: null,
    deletedBy: null,
    pinnedAt: null,
    parentMessageId: null,
    parentAuthorName: null,
    parentExcerpt: null,
    attachments: [],
    reactions: {},
    replyCount: 0,
    isSystem: false,
    sharedKind: 'call_log',
    sharedId: CALL_1,
    sharedTitle: null,
    sharedSubtitle: null,
    sharedImage: null,
    sharedAuthor: null,
    sharedSlug: null,
    sharedAvailable: false,
    seenAt: null,
    seenCount: 0,
  }

  const completedHtml = renderToStaticMarkup(createElement(ChatSharedCard, { message: baseMsg }))
  assert.ok(completedHtml.includes('Video call · 02:14'))
  assert.ok(completedHtml.includes('Tap to call back'))
  assert.equal(completedHtml.includes('no longer available'), false)

  const missedHtml = renderToStaticMarkup(
    createElement(ChatSharedCard, { message: { ...baseMsg, body: 'Missed video call' } }),
  )
  assert.ok(missedHtml.includes('dm-call-log-card is-missed'))
  assert.ok(missedHtml.includes('Missed video call'))
})

test('IncomingCallView, ActiveCallView, and MinimizedCallDock render cleanly for DM & Group sessions', () => {
  const incomingSnap = makeSnapshot({
    call: { status: 'ringing', call_type: 'group' },
    participants: [
      { user_id: USER_A, invitation_status: 'accepted', participant_role: 'host' },
      { user_id: USER_B, invitation_status: 'ringing', participant_role: 'member' },
    ],
  })
  incomingSnap.conversationTitle = 'Hackathon Squad'

  const incomingHtml = renderToStaticMarkup(
    createElement(IncomingCallView, {
      snapshot: incomingSnap,
      onAcceptVideo: () => {},
      onAcceptAudio: () => {},
      onDecline: () => {},
      onMinimize: () => {},
    }),
  )
  assert.ok(incomingHtml.includes('Hackathon Squad'))
  assert.ok(incomingHtml.includes('Decline call'))
  assert.ok(incomingHtml.includes('Accept video call'))

  const baseState = mergeCallSnapshotIntoState(createInitialCallState('dev-a'), incomingSnap, USER_A)
  baseState.phase = 'connected'
  baseState.connectedSinceMs = Date.now() - 45_000

  const noopCtx: CallContextValue = {
    state: baseState,
    audioRoute: 'speaker',
    canSwitchAudioRoute: false,
    isInPip: false,
    startOrJoinCall: async () => {},
    acceptIncomingCall: async () => {},
    declineIncomingCall: async () => {},
    hangupCall: async () => {},
    endCallForEveryone: async () => {},
    removeParticipant: async () => {},
    toggleMute: async () => {},
    toggleCamera: async () => {},
    flipCamera: async () => {},
    cycleAudioRoute: async () => {},
    unlockAudio: async () => {},
    minimizeCall: () => {},
    expandCall: () => {},
    dismissEndedState: () => {},
  }

  const activeHtml = renderToStaticMarkup(
    createElement(ActiveCallView, {
      callCtx: noopCtx,
      myUserId: USER_A,
      myName: 'Alice',
    }),
  )
  assert.ok(activeHtml.includes('Hackathon Squad'))
  assert.ok(activeHtml.includes('Mute microphone'))
  assert.ok(activeHtml.includes('End call'))

  const miniHtml = renderToStaticMarkup(
    createElement(MinimizedCallDock, { callCtx: noopCtx, myUserId: USER_A }),
  )
  assert.ok(miniHtml.includes('campus-call-mini-dock'))
  assert.ok(miniHtml.includes('Hackathon Squad'))
})

test('Android manifest, MainActivity, CampusMessagingService, and nativeCalling bridge are consistently wired', () => {
  const manifest = readFileSync(resolve(process.cwd(), 'android/app/src/main/AndroidManifest.xml'), 'utf8')
  const mainActivity = readFileSync(resolve(process.cwd(), 'android/app/src/main/java/com/campus/app/MainActivity.java'), 'utf8')
  const messaging = readFileSync(resolve(process.cwd(), 'android/app/src/main/java/com/campus/app/CampusMessagingService.java'), 'utf8')
  const nativeBridge = readFileSync(resolve(process.cwd(), 'src/platform/nativeCalling.ts'), 'utf8')

  const ringManager = readFileSync(resolve(process.cwd(), 'android/app/src/main/java/com/campus/app/CampusCallRingManager.java'), 'utf8')
  const incomingAct = readFileSync(resolve(process.cwd(), 'android/app/src/main/java/com/campus/app/IncomingCallActivity.java'), 'utf8')

  assert.ok(manifest.includes('CampusCallForegroundService'))
  assert.ok(manifest.includes('foregroundServiceType="camera|microphone"'))
  assert.ok(manifest.includes('CampusCallActionReceiver'))
  assert.ok(manifest.includes('IncomingCallActivity'))
  assert.ok(manifest.includes('android:showWhenLocked="true"'))
  assert.ok(manifest.includes('android:turnScreenOn="true"'))
  assert.ok(manifest.includes('android.permission.USE_FULL_SCREEN_INTENT'))
  assert.ok(manifest.includes('android.permission.FOREGROUND_SERVICE_CAMERA'))
  assert.ok(manifest.includes('android.permission.FOREGROUND_SERVICE_MICROPHONE'))
  assert.ok(mainActivity.includes('registerPlugin(CampusCallPlugin.class)'))
  assert.ok(messaging.includes('CampusCallRingManager.showIncomingCallNotification'))
  assert.ok(messaging.includes('CampusCallRingManager.markCallTerminalAndStop'))
  assert.ok(ringManager.includes('NotificationCompat.CallStyle'))
  assert.ok(ringManager.includes('buildAcceptActivityIntent'))
  assert.ok(ringManager.includes('PendingIntent.getActivity'))
  assert.ok(incomingAct.includes('setShowWhenLocked(true)'))
  assert.ok(incomingAct.includes('setTurnScreenOn(true)'))
  assert.ok(manifest.includes('android:supportsPictureInPicture="true"'))
  assert.ok(mainActivity.includes('ACTION_USER_PRESENT'))
  assert.ok(mainActivity.includes('onUserLeaveHint'))
  assert.ok(mainActivity.includes('onPictureInPictureModeChanged'))
  assert.ok(nativeBridge.includes("registerPlugin<CampusCallPluginInterface>('CampusCall')"))
  assert.ok(nativeBridge.includes("Capacitor.isPluginAvailable('CampusCall')"))
})
