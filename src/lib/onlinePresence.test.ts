import assert from 'node:assert/strict'
import test from 'node:test'
import { createPresenceCoordinator, type PresenceChannelLike } from './onlinePresence'

function makeHarness(initial = { online: true, visible: true }) {
  const env: { online: boolean; visible: boolean; failTrack?: boolean } = { ...initial }
  let channelsCreated = 0
  let channelsRemoved = 0
  let lifecycleCleaned = 0
  let handlers: {
    onResume: () => void
    onPause: () => void
    onVisibilityOrOnline: () => void
  } | null = null

  const channels: Array<{
    userId: string
    state: string
    tracks: number
    untracks: number
    presence: Record<string, unknown>
    emitSync: (ids: string[]) => void
    emitStatus: (s: string) => void
  }> = []

  const coordinator = createPresenceCoordinator({
    createChannel(userId) {
      channelsCreated += 1
      let syncCb: () => void = () => {}
      let statusCb: (s: string) => void = () => {}
      const ch = {
        userId,
        state: 'joined',
        tracks: 0,
        untracks: 0,
        presence: {} as Record<string, unknown>,
        on(_ev: 'presence', _f: { event: 'sync' }, cb: () => void) {
          syncCb = cb
          return api
        },
        subscribe(cb: (s: string) => void) {
          statusCb = cb
          return api
        },
        presenceState() {
          return ch.presence
        },
        track() {
          ch.tracks += 1
        },
        untrack() {
          ch.untracks += 1
        },
        emitSync(ids: string[]) {
          ch.presence = Object.fromEntries(ids.map(id => [id, [{}]]))
          syncCb()
        },
        emitStatus(s: string) {
          statusCb(s)
        },
      }
      const api: PresenceChannelLike = ch
      channels.push(ch)
      return api
    },
    removeChannel() {
      channelsRemoved += 1
    },
    attachLifecycle(h) {
      handlers = h
      return () => {
        lifecycleCleaned += 1
        handlers = null
      }
    },
    isDeviceOnline: () => env.online,
    isDocumentVisible: () => env.visible,
  })

  return {
    env,
    coordinator,
    channels,
    getHandlers: () => handlers!,
    counts: () => ({ channelsCreated, channelsRemoved, lifecycleCleaned }),
  }
}

test('App-wide online presence stays active across screens and leaves Chats unmount harmless', () => {
  const h = makeHarness()
  const stopApp = h.coordinator.startOnlinePresence('user-me')
  assert.equal(h.counts().channelsCreated, 1)

  const ch = h.channels[0]
  ch.emitStatus('SUBSCRIBED')
  assert.equal(ch.tracks, 1)

  ch.emitSync(['user-me', 'user-peer'])

  // User navigates to Chats: immediate snapshot delivered without rebuilding channel
  const seenInChats: string[][] = []
  const unsubChats = h.coordinator.subscribeOnlinePresence('user-me', ids => seenInChats.push(ids))
  assert.equal(h.counts().channelsCreated, 1)
  assert.deepEqual(seenInChats[0], ['user-me', 'user-peer'])

  // User leaves Chats back to Discover/Reels: channel must STAY alive and NOT untrack
  unsubChats()
  assert.equal(ch.untracks, 0)
  assert.equal(h.counts().channelsRemoved, 0)

  // Sign out cleanly tears down
  stopApp()
  assert.equal(ch.untracks, 1)
  assert.equal(h.counts().channelsRemoved, 1)
  assert.equal(h.counts().lifecycleCleaned, 1)
})

test('Background pause untracks promptly and foreground resume re-tracks or rebuilds dead channel', () => {
  const h = makeHarness()
  const stopApp = h.coordinator.startOnlinePresence('user-me')
  const ch = h.channels[0]
  ch.emitStatus('SUBSCRIBED')
  assert.equal(ch.tracks, 1)

  // User switches app -> immediately untracks
  h.env.visible = false
  h.getHandlers().onPause()
  assert.equal(ch.untracks, 1)

  // User returns while socket still alive -> re-tracks cleanly
  h.env.visible = true
  h.getHandlers().onResume()
  assert.equal(ch.tracks, 2)

  // User pauses, Android closes WebSocket, then user resumes -> recreates channel cleanly
  h.env.visible = false
  h.getHandlers().onPause()
  ch.state = 'closed'
  ch.emitStatus('CLOSED')
  h.env.visible = true
  h.getHandlers().onResume()
  assert.equal(h.counts().channelsCreated, 2)
  h.channels[1].emitStatus('SUBSCRIBED')
  assert.equal(h.channels[1].tracks, 1)

  stopApp()
})

test('Transient disconnects heal via exponential backoff while offline/online preserves foreground state', () => {
  const timers: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = []
  let nextId = 1
  const h = makeHarness()

  const coordinator = createPresenceCoordinator({
    createChannel(userId) {
      let syncCb: () => void = () => {}
      let statusCb: (s: string) => void = () => {}
      const ch = {
        userId,
        state: 'joined',
        tracks: 0,
        untracks: 0,
        presence: {} as Record<string, unknown>,
        on(_ev: 'presence', _f: { event: 'sync' }, cb: () => void) {
          syncCb = cb
          return api
        },
        subscribe(cb: (s: string) => void) {
          statusCb = cb
          return api
        },
        presenceState() {
          return ch.presence
        },
        track() {
          ch.tracks += 1
          return h.env.failTrack ? Promise.reject(new Error('socket dead')) : Promise.resolve('ok')
        },
        untrack() {
          ch.untracks += 1
        },
        emitSync(ids: string[]) {
          ch.presence = Object.fromEntries(ids.map(id => [id, [{}]]))
          syncCb()
        },
        emitStatus(s: string) {
          statusCb(s)
        },
      }
      const api: PresenceChannelLike = ch
      h.channels.push(ch)
      return api
    },
    removeChannel() {},
    attachLifecycle(handlers) {
      // Attach directly into harness getter via side channel
      ;(h as { _handlers?: typeof handlers })._handlers = handlers
      return () => {}
    },
    isDeviceOnline: () => h.env.online,
    isDocumentVisible: () => h.env.visible,
    setTimer(fn, ms) {
      const t = { id: nextId++, fn, ms, cleared: false }
      timers.push(t)
      return t
    },
    clearTimer(handle) {
      if (handle && typeof handle === 'object') (handle as { cleared: boolean }).cleared = true
    },
    heartbeatMs: 0,
  }) as ReturnType<typeof createPresenceCoordinator> & { failTrack?: boolean }

  const stop = coordinator.startOnlinePresence('u-1')
  h.channels[0].emitStatus('SUBSCRIBED')
  assert.equal(h.channels[0].tracks, 1)

  // Drop channel with TIMED_OUT while still foregrounded -> schedules reconnect
  h.channels[0].emitStatus('TIMED_OUT')
  const pendingRetry = timers.find(t => !t.cleared && t.ms === 1500)
  assert.ok(pendingRetry, 'expected reconnect backoff timer')
  pendingRetry.fn()
  assert.equal(h.channels.length, 2)
  h.channels[1].emitStatus('SUBSCRIBED')
  assert.equal(h.channels[1].tracks, 1)

  // Brief network offline/online keeps appForeground intact and re-tracks on restore
  const lc = (h as unknown as { _handlers: { onNetworkChange: (b: boolean) => void } })._handlers
  h.env.online = false
  lc.onNetworkChange(false)
  assert.equal(h.channels[1].untracks, 1)
  h.env.online = true
  lc.onNetworkChange(true)
  assert.equal(h.channels[1].tracks, 2)

  // Rejecting track() schedules automatic recovery
  ;(h.env as { failTrack?: boolean }).failTrack = true
  stop()
})
