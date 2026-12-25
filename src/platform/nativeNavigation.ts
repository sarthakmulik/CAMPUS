import { App as CapacitorApp } from '@capacitor/app'
import * as navHistory from '../lib/navHistory'
import {
  currentAuthUserId, markConversationRead, sendChatMessage, toggleChatReaction, toggleCommentLike,
} from '../lib/db'
import { isNativeApp, publicWebOrigin } from './platform'

/**
 * Native navigation bridge — installed once from the app shell.
 *
 * Back: the web shell already owns a device-back policy (navHistory.ts:
 * every depth change pushes a snapshot entry, overlays register closers,
 * the boot entry is depth 0). The Android hardware back simply pops that
 * stack; at the root a second press within 2s exits, so a stray press
 * never closes the app unexpectedly.
 *
 * Deep links: campus://<kind>/<id> maps onto the SAME hash routes the web
 * app resolves (#p/ #u/ #chat/ #e/ #c/ #m/). The hash handlers fetch through
 * Supabase under RLS — a link identifier is never treated as authorization.
 */
let installed = false
let lastBackPress = 0
let activeGameBackGuard: (() => boolean) | null = null

/** Allows active multiplayer game screens to intercept hardware Back safely. */
export function setGameBackGuard(guard: (() => boolean) | null): void {
  activeGameBackGuard = guard
}

export function initNativeNavigation(
  onExitHint: (message: string) => void,
  onRootBack?: () => boolean,
): void {
  if (!isNativeApp || installed) return
  installed = true

  void CapacitorApp.addListener('backButton', () => {
    if (activeGameBackGuard?.()) return
    const beforeOverlay = navHistory.decodeState(window.history.state)
    if (navHistory.closeTopOverlay()) {
      if (beforeOverlay?.overlay && beforeOverlay.d > 0) window.history.back()
      return
    }
    const entry = navHistory.decodeState(window.history.state)
    if (entry && entry.d > 0) {
      window.history.back()
      return
    }
    if (onRootBack?.()) return
    const now = Date.now()
    if (now - lastBackPress < 2000) {
      void CapacitorApp.exitApp()
      return
    }
    lastBackPress = now
    onExitHint('Press back again to exit CAMPUS')
  })

  const openDeepLink = (raw: string | undefined) => {
    if (!raw) return
    let url: URL | null = null
    try {
      url = new URL(raw)
    } catch {
      /* not a parseable URL — routing below still tries the hash */
    }
    const hash = deepLinkHash(raw)
    if (hash) {
      if (window.location.hash === hash) {
        window.dispatchEvent(new HashChangeEvent('hashchange'))
      } else {
        window.location.hash = hash
      }
    }
    if (url && url.protocol === 'campus:') runPushAction(url)
  }

  void CapacitorApp.addListener('appUrlOpen', ({ url }) => openDeepLink(url))
  // Cold start: Android delivers the launching intent here, not via appUrlOpen.
  void CapacitorApp.getLaunchUrl().then(launch => openDeepLink(launch?.url)).catch(() => {})
}

const UUID_LIKE = /^[0-9a-f-]{32,36}$/i

/** Like/Reply/inline-send actions ride the campus:// query string (built by
 *  the native notification service). They run under the signed-in session
 *  like every other write — RLS verifies the target. A failed action never
 *  blocks navigation: the user still lands on the notification's target. */
function runPushAction(url: URL): void {
  const send = url.searchParams.get('send') ?? url.searchParams.get('reply')
  const like = url.searchParams.get('like')
  const likeMsg = url.searchParams.get('like_msg')
  const markRead = url.searchParams.get('read') === '1'
  const chatId = url.hostname.toLowerCase() === 'chat' ? url.pathname.replace(/^\//, '') : ''
  if (!send && !like && !likeMsg && !markRead) return
  void (async () => {
    try {
      // Cold launch may race session restore — wait briefly for auth token
      let me = await currentAuthUserId()
      for (let i = 0; i < 6 && !me; i++) {
        await new Promise(resolve => setTimeout(resolve, 600))
        me = await currentAuthUserId()
      }
      if (!me) return

      if (send && chatId && UUID_LIKE.test(chatId)) {
        await sendChatMessage(chatId, send.slice(0, 2000), me)
        window.dispatchEvent(new CustomEvent('campus:chat-updated', { detail: { chatId } }))
      } else if (likeMsg && UUID_LIKE.test(likeMsg)) {
        await toggleChatReaction(likeMsg, '❤️', chatId && UUID_LIKE.test(chatId) ? chatId : undefined)
        if (chatId) {
          await markConversationRead(chatId, me).catch(() => undefined)
          window.dispatchEvent(new CustomEvent('campus:chat-updated', { detail: { chatId } }))
        }
      } else if (markRead && chatId && UUID_LIKE.test(chatId)) {
        await markConversationRead(chatId, me)
        window.dispatchEvent(new CustomEvent('campus:chat-updated', { detail: { chatId } }))
      } else if (like && UUID_LIKE.test(like)) {
        await toggleCommentLike(like, me, true)
      }
    } catch {
      /* best-effort: the deep link still routed */
    }
  })()
}

const ID_PATTERNS: Record<string, RegExp> = {
  post: /^[0-9a-f-]{8}-[0-9a-f-]{4}-[0-9a-f-]{4}-[0-9a-f-]{4}-[0-9a-f-]{12}$/i,
  chat: /^[0-9a-f-]{32,36}$/i,
  profile: /^[a-z0-9_]{2,32}$/i,
  event: /^[a-z0-9-]+$/i,
  community: /^[a-z0-9-]+$/i,
  listing: /^[a-z0-9-]+$/i,
  game: /^(?:td\/[a-z0-9]{7}|td-invite\/[0-9a-f-]{32,36}|[a-z0-9-]{4,36})$/i,
  'org-verif': /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  'staff-verif': /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/i,
}

const HASH_PREFIX: Record<string, string> = {
  post: '#p/',
  chat: '#chat/',
  profile: '#u/',
  event: '#e/',
  community: '#c/',
  listing: '#m/',
  game: '#game/',
  'org-verif': '#org-verif/',
  'staff-verif': '#staff-verif/',
}

function deepLinkHash(raw: string): string | null {
  try {
    const url = new URL(raw)
    if (url.protocol === 'campus:') {
      const kind = url.hostname.toLowerCase()
      // the Pulse / Games / Staff Verification hubs are valid without a resource identifier
      if (kind === 'pulse') return '#pulse'
      if (kind === 'games') return '#games'
      if (kind === 'staff-verif' && !url.pathname.replace(/^\/|\/$/g, '')) return '#staff-verif'
      const id = url.pathname.replace(/^\//, '').replace(/\/+$/, '')
      const pattern = ID_PATTERNS[kind]
      if (!pattern || !pattern.test(id)) return null
      return `${HASH_PREFIX[kind]}${id}`
    }
    // HTTPS app/universal links onto the public deployment carry the same
    // hash routes — pass the fragment through untouched.
    if (url.protocol === 'https:' && url.origin === publicWebOrigin() && url.hash) {
      return url.hash
    }
    return null
  } catch {
    return null
  }
}