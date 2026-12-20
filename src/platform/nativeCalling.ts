import { Capacitor, type PluginListenerHandle, registerPlugin } from '@capacitor/core'
import { isNativeApp } from './platform'

export type NativeAudioRoute = 'speaker' | 'earpiece' | 'bluetooth'

export type NativeCallActionEvent = {
  action: 'incoming' | 'accept' | 'decline' | 'hangup' | 'open' | 'ended' | 'toggle_mute'
  callId: string
}

export type NativeCallPermissionsResult = {
  microphone: boolean
  camera: boolean
  notifications: boolean
  fullScreenIntent: boolean
}

export type NativeCallNotificationStatus = NativeCallPermissionsResult & {
  incomingChannelImportance: number
  sdkInt: number
}

interface CampusCallPluginInterface {
  startForegroundService(options: {
    callId: string
    label?: string
    audioRoute?: NativeAudioRoute
    isMuted?: boolean
    isVideo?: boolean
  }): Promise<void>
  updateOngoingNotification(options: {
    callId: string
    label?: string
    audioRoute?: NativeAudioRoute
    isMuted?: boolean
    isVideo?: boolean
  }): Promise<void>
  setPipEnabled(options: { enabled: boolean }): Promise<void>
  stopForegroundService(): Promise<void>
  dismissIncomingNotification(options: { callId: string }): Promise<void>
  setLockScreenWake(options: { enabled: boolean }): Promise<void>
  setAudioRoute(options: { route: NativeAudioRoute }): Promise<{ route: NativeAudioRoute }>
  getAvailableAudioRoutes(): Promise<{ current: NativeAudioRoute; routes: NativeAudioRoute[] }>
  ensureCallPermissions(): Promise<NativeCallPermissionsResult>
  getCallNotificationStatus(): Promise<NativeCallNotificationStatus>
  openFullScreenIntentSettings(): Promise<void>
  openNotificationSettings(): Promise<void>
  consumePendingCallAction(): Promise<{ action?: NativeCallActionEvent['action']; callId?: string }>
  confirmPendingCallHandled(options: { callId?: string }): Promise<void>
  addListener(
    eventName: 'callAction',
    listenerFunc: (event: NativeCallActionEvent) => void,
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: 'audioRouteChanged',
    listenerFunc: (event: { route: NativeAudioRoute }) => void,
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: 'pipModeChanged',
    listenerFunc: (event: { inPip: boolean }) => void,
  ): Promise<PluginListenerHandle>
}

const CampusCall = registerPlugin<CampusCallPluginInterface>('CampusCall')

export function hasNativeCallingBridge(): boolean {
  return (
    isNativeApp &&
    Capacitor.getPlatform() === 'android' &&
    Capacitor.isPluginAvailable('CampusCall')
  )
}

export async function ensureNativeCallPermissions(): Promise<NativeCallPermissionsResult> {
  if (!hasNativeCallingBridge()) {
    return { microphone: true, camera: true, notifications: true, fullScreenIntent: true }
  }
  return CampusCall.ensureCallPermissions().catch(() => ({
    microphone: false,
    camera: false,
    notifications: false,
    fullScreenIntent: true,
  }))
}

export async function startNativeCallService(opts: {
  callId: string
  label?: string
  audioRoute?: NativeAudioRoute
  isMuted?: boolean
  isVideo?: boolean
}): Promise<void> {
  if (!hasNativeCallingBridge()) return
  await CampusCall.startForegroundService(opts).catch(() => undefined)
}

export async function updateNativeCallNotification(opts: {
  callId: string
  label?: string
  audioRoute?: NativeAudioRoute
  isMuted?: boolean
  isVideo?: boolean
}): Promise<void> {
  if (!hasNativeCallingBridge()) return
  await CampusCall.updateOngoingNotification(opts).catch(() => undefined)
}

export async function setNativePipEnabled(enabled: boolean): Promise<void> {
  if (!hasNativeCallingBridge()) return
  await CampusCall.setPipEnabled({ enabled }).catch(() => undefined)
}

export async function confirmNativePendingCallHandled(callId?: string): Promise<void> {
  if (!hasNativeCallingBridge()) return
  await CampusCall.confirmPendingCallHandled({ callId }).catch(() => undefined)
}

export function subscribeNativeAudioRouteChanges(
  handler: (route: NativeAudioRoute) => void,
): () => void {
  if (!hasNativeCallingBridge()) return () => {}
  let active = true
  let handle: PluginListenerHandle | null = null
  void CampusCall.addListener('audioRouteChanged', (evt) => {
    if (active && evt?.route) handler(evt.route)
  })
    .then((h) => {
      if (!active) void h.remove().catch(() => undefined)
      else handle = h
    })
    .catch(() => undefined)
  return () => {
    active = false
    if (handle) {
      const target = handle
      handle = null
      void target.remove().catch(() => undefined)
    }
  }
}

export function subscribeNativePipModeChanges(
  handler: (inPip: boolean) => void,
): () => void {
  if (!hasNativeCallingBridge()) return () => {}
  let active = true
  let handle: PluginListenerHandle | null = null
  void CampusCall.addListener('pipModeChanged', (evt) => {
    if (active && typeof evt?.inPip === 'boolean') handler(evt.inPip)
  })
    .then((h) => {
      if (!active) void h.remove().catch(() => undefined)
      else handle = h
    })
    .catch(() => undefined)
  return () => {
    active = false
    if (handle) {
      const target = handle
      handle = null
      void target.remove().catch(() => undefined)
    }
  }
}

export async function stopNativeCallService(): Promise<void> {
  if (!hasNativeCallingBridge()) return
  await CampusCall.stopForegroundService().catch(() => undefined)
}

export async function dismissIncomingNativeNotification(callId: string): Promise<void> {
  if (!hasNativeCallingBridge() || !callId) return
  await CampusCall.dismissIncomingNotification({ callId }).catch(() => undefined)
}

export async function setNativeLockScreenWake(enabled: boolean): Promise<void> {
  if (!hasNativeCallingBridge()) return
  await CampusCall.setLockScreenWake({ enabled }).catch(() => undefined)
}

export async function setNativeAudioRoute(route: NativeAudioRoute): Promise<NativeAudioRoute> {
  if (!hasNativeCallingBridge()) return route
  const res = await CampusCall.setAudioRoute({ route }).catch(() => ({ route }))
  return res.route ?? route
}

export async function getAvailableNativeAudioRoutes(): Promise<{
  current: NativeAudioRoute
  routes: NativeAudioRoute[]
}> {
  if (!hasNativeCallingBridge()) {
    return { current: 'speaker', routes: ['speaker'] }
  }
  return CampusCall.getAvailableAudioRoutes().catch(() => ({
    current: 'speaker' as const,
    routes: ['speaker', 'earpiece'] as NativeAudioRoute[],
  }))
}

export async function getNativeCallNotificationStatus(): Promise<NativeCallNotificationStatus | null> {
  if (!hasNativeCallingBridge()) return null
  return CampusCall.getCallNotificationStatus().catch(() => null)
}

export async function openFullScreenIntentSettings(): Promise<void> {
  if (!hasNativeCallingBridge()) return
  await CampusCall.openFullScreenIntentSettings().catch(() => undefined)
}

export async function openNativeNotificationSettings(): Promise<void> {
  if (!hasNativeCallingBridge()) return
  await CampusCall.openNotificationSettings().catch(() => undefined)
}

export function subscribeNativeCallActions(
  handler: (event: NativeCallActionEvent) => void,
): () => void {
  if (!hasNativeCallingBridge()) return () => {}

  let active = true
  let handle: PluginListenerHandle | null = null

  void CampusCall.consumePendingCallAction()
    .then((pending) => {
      if (active && pending?.action && pending?.callId) {
        handler({ action: pending.action, callId: pending.callId })
      }
    })
    .catch(() => undefined)

  void CampusCall.addListener('callAction', (evt) => {
    if (active && evt?.action && evt?.callId) {
      handler(evt)
    }
  })
    .then((h) => {
      if (!active) void h.remove().catch(() => undefined)
      else handle = h
    })
    .catch(() => undefined)

  return () => {
    active = false
    if (handle) {
      const target = handle
      handle = null
      void target.remove().catch(() => undefined)
    }
  }
}
