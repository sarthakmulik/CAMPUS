import { PushNotifications } from '@capacitor/push-notifications'
import { saveDeviceToken, removeDeviceToken } from '../lib/db'
import { upsertCallDeviceStatus } from '../features/calling/api/callApi'
import { getOrCreateCallingDeviceId } from '../features/calling/types'
import { getNativeDeviceSummary } from './appUpdater'
import { isNativeApp, nativePlatform } from './platform'
import {
  readPushPromptState,
  recordPushPromptDismissal,
  resetPushPromptSchedule,
  shouldAutoReconcilePush,
  shouldShowNativePushPrompt,
  writePushPromptState,
  type NativePermissionState,
} from './nativePushSchedule'

/**
 * Native push — FCM for Android, plain APNs for iOS (the Capacitor 8 iOS
 * plugin emits the raw APNs device token; no Firebase on iOS).
 *
 * Sync & prompt behavior:
 *  - OS permission prompt is only fired from an explicit user tap in either
 *    the onboarding sheet (`PushPromptModal`) or Notification Settings.
 *  - If Android OS `POST_NOTIFICATIONS` permission is already granted (e.g.
 *    carried over across an APK update or granted in System Settings) and
 *    the user did not explicitly pause push inside CAMPUS, `reconcileNativePush()`
 *    auto-enables push, registers the FCM token, and links the device model.
 *  - Declines use an Instagram-style escalating cooldown in
 *    `nativePushSchedule.ts` (never spamming on every launch).
 *  - Tokens are bound to the signed-in user server-side; logout removes
 *    this device's row, so account switching can never inherit it.
 */

export type NativePushStatus = 'granted' | 'denied' | 'unsupported' | 'no-key' | 'error'

const ACTIVE_FLAG = 'campus-native-push-active'
const PAUSED_FLAG = 'campus-native-push-paused'
const TOKEN_KEY = 'campus-native-push-token'
const CHANNEL_ID = 'campus_default'
const STATE_EVENT = 'campus:native-push-changed'

let listenersReadyPromise: Promise<void> | null = null
let inFlightRegistration: Promise<string> | null = null
let pendingRegistration: ((token: string) => void) | null = null
let pendingFailure: (() => void) | null = null

function readFlag(key: string): string | null {
  try { return window.localStorage.getItem(key) } catch { return null }
}
function writeFlag(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, value)
  } catch { /* private mode */ }
}

function notifyStateChange(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(STATE_EVENT))
}

export function subscribeNativePushState(cb: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener(STATE_EVENT, cb)
  return () => window.removeEventListener(STATE_EVENT, cb)
}

export function nativePushActive(): boolean {
  return readFlag(ACTIVE_FLAG) === '1'
}

export function nativePushPaused(): boolean {
  return readFlag(PAUSED_FLAG) === '1'
}

/** This device's last registered token (own-row management in the settings sheet). */
export function currentNativeToken(): string | null {
  return readFlag(TOKEN_KEY)
}

export async function nativePushPermission(): Promise<'granted' | 'denied' | 'prompt'> {
  const result = await PushNotifications.checkPermissions()
  // Android adds 'prompt-with-rationale' — from the user's side it is a prompt
  return result.receive === 'granted' ? 'granted' : result.receive === 'denied' ? 'denied' : 'prompt'
}

function syncCallingDevice(token: string) {
  return upsertCallDeviceStatus({
    deviceId: getOrCreateCallingDeviceId(),
    platform: nativePlatform === 'ios' ? 'ios' : 'android',
    token,
    permissionStatus: 'granted',
    userAgent: getNativeDeviceSummary(),
    supportsCalls: true,
  }).catch(() => undefined)
}

/** Install once: token delivery, tap routing, Android channel. */
export function initNativePush(): void {
  if (!isNativeApp || listenersReadyPromise) return

  if (nativePlatform === 'android') {
    void PushNotifications.createChannel({
      id: CHANNEL_ID,
      name: 'CAMPUS notifications',
      description: 'Messages, mentions and campus activity you enabled',
      importance: 4,
      vibration: true,
      sound: 'default',
    }).catch(() => {})
  }

  listenersReadyPromise = Promise.all([
    PushNotifications.addListener('registration', ({ value: token }) => {
      writeFlag(TOKEN_KEY, token)
      if (nativePushActive() && !nativePushPaused()) {
        void saveDeviceToken(
          token,
          nativePlatform === 'ios' ? 'ios' : 'android',
          getNativeDeviceSummary(),
        )
          .then(() => syncCallingDevice(token))
          .then(() => notifyStateChange())
          .catch(() => {})
      }
      pendingRegistration?.(token)
      pendingRegistration = null
      pendingFailure = null
    }),
    PushNotifications.addListener('registrationError', () => {
      pendingFailure?.()
      pendingRegistration = null
      pendingFailure = null
    }),
    // Tap → the same hash routes every other entry point uses. The payload's
    // url is built server-side for the recipient only ('#c/slug', '#e/slug'…);
    // the hash handlers verify access through Supabase like any navigation.
    PushNotifications.addListener('pushNotificationActionPerformed', action => {
      const url = (action.notification.data as { url?: string } | undefined)?.url
      if (typeof url === 'string' && url.startsWith('#')) {
        if (window.location.hash === url) {
          window.dispatchEvent(new HashChangeEvent('hashchange'))
        } else {
          window.location.hash = url
        }
      }
    }),
  ]).then(() => undefined).catch(() => {
    listenersReadyPromise = null
  })
}

/** Android's plugin hard-crashes (uncatchable IllegalStateException) when a
 *  FirebaseMessaging-backed method is called without google-services.json;
 *  the build-time flag (vite.config.ts) is the only safe signal. iOS uses
 *  plain APNs — no Firebase, no crash path, always safe to call. */
function registrationSafe(): boolean {
  return nativePlatform === 'ios' || __CAMPUS_PUSH_ANDROID__
}

function registerOnce(timeoutMs = 15000): Promise<string> {
  if (inFlightRegistration) return inFlightRegistration
  const run = (async () => {
    // Never call register() on an unconfigured Android build — the native
    // exception kills the process before any JS rejection or event fires.
    if (!registrationSafe()) {
      throw new Error('not configured')
    }
    if (listenersReadyPromise) await listenersReadyPromise
    return new Promise<string>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pendingRegistration = null
        pendingFailure = null
        reject(new Error('registration timed out'))
      }, timeoutMs)
      pendingRegistration = token => { window.clearTimeout(timer); resolve(token) }
      // registrationError on a CONFIGURED build is a provider failure (network,
      // bad key) — report 'error', not 'no-key', so the UI wording stays honest
      pendingFailure = () => { window.clearTimeout(timer); reject(new Error('registration failed')) }
      PushNotifications.register().catch(() => {
        window.clearTimeout(timer)
        pendingRegistration = null
        pendingFailure = null
        reject(new Error('registration failed'))
      })
    })
  })().finally(() => {
    inFlightRegistration = null
  })
  inFlightRegistration = run
  return run
}

/** Subscribe this device (user gesture only). Same status vocabulary as webPush. */
export async function enableNativePush(): Promise<NativePushStatus> {
  if (!isNativeApp) return 'unsupported'
  initNativePush()
  writeFlag(PAUSED_FLAG, null)
  let registeredToken: string | null = null
  try {
    let permission = await nativePushPermission()
    if (permission === 'prompt') permission = await nativePushPermissionRequest()
    if (permission !== 'granted') return 'denied'
    registeredToken = await registerOnce()
    await saveDeviceToken(
      registeredToken,
      nativePlatform === 'ios' ? 'ios' : 'android',
      getNativeDeviceSummary(),
    )
    void syncCallingDevice(registeredToken)
    writeFlag(ACTIVE_FLAG, '1')
    resetPushPromptSchedule()
    notifyStateChange()
    return 'granted'
  } catch (error) {
    if (registeredToken) writeFlag(TOKEN_KEY, null)
    return error instanceof Error && error.message === 'not configured' ? 'no-key' : 'error'
  }
}

async function nativePushPermissionRequest(): Promise<'granted' | 'denied' | 'prompt'> {
  const result = await PushNotifications.requestPermissions()
  return result.receive === 'granted' ? 'granted' : result.receive === 'denied' ? 'denied' : 'prompt'
}

/** Unregister this device end-to-end (provider + server row + flags). */
export async function disableNativePush(): Promise<void> {
  const token = readFlag(TOKEN_KEY)
  try {
    if (token) await removeDeviceToken(token)
  } catch { /* best-effort: the server row is cleaned when delivery next fails */ }
  try {
    // unregister() touches FirebaseMessaging on Android — same crash without config
    if (registrationSafe()) await PushNotifications.unregister()
  } catch { /* not registered */ }
  writeFlag(ACTIVE_FLAG, null)
  writeFlag(PAUSED_FLAG, '1')
  writeFlag(TOKEN_KEY, null)
  notifyStateChange()
}

/**
 * Startup & resume self-heal:
 * Whenever Android/iOS OS permission is already granted and the user didn't
 * explicitly turn push off inside CAMPUS (`PAUSED_FLAG`), automatically activate
 * push, fetch the FCM token, and link the device model to Supabase.
 * Returns true if this device is active and linked after running.
 */
export async function reconcileNativePush(): Promise<boolean> {
  if (!isNativeApp) return false
  initNativePush()
  try {
    const osPermission = await nativePushPermission()
    if (!shouldAutoReconcilePush({ isNative: isNativeApp, osPermission, userPaused: nativePushPaused() })) {
      return false
    }
    const token = await registerOnce()
    await saveDeviceToken(
      token,
      nativePlatform === 'ios' ? 'ios' : 'android',
      getNativeDeviceSummary(),
    )
    void syncCallingDevice(token)
    writeFlag(ACTIVE_FLAG, '1')
    resetPushPromptSchedule()
    notifyStateChange()
    return true
  } catch {
    return false
  }
}

export async function checkNativePushPromptEligibility(
  blockingModalOpen: boolean,
): Promise<{ eligible: boolean; osPermission: NativePermissionState }> {
  if (!isNativeApp) return { eligible: false, osPermission: 'denied' }
  const osPermission = await nativePushPermission().catch(() => 'prompt' as const)
  const eligible = shouldShowNativePushPrompt({
    isNative: isNativeApp,
    isSignedIn: true,
    userPaused: nativePushPaused(),
    osPermission,
    blockingModalOpen,
    state: readPushPromptState(),
    nowMs: Date.now(),
  })
  return { eligible, osPermission }
}

export function snoozeNativePushPrompt(muteForever = false): void {
  const next = recordPushPromptDismissal(readPushPromptState(), Date.now(), muteForever)
  writePushPromptState(next)
}

/** Logout cleanup — called BEFORE the session ends so the RPC is still
 *  authenticated. The next account can never inherit this device. */
export async function cleanupNativePushOnLogout(): Promise<void> {
  if (!isNativeApp) return
  const token = readFlag(TOKEN_KEY)
  if (token) {
    try { await removeDeviceToken(token) } catch { /* best-effort */ }
  }
  writeFlag(ACTIVE_FLAG, null)
  writeFlag(TOKEN_KEY, null)
  notifyStateChange()
}