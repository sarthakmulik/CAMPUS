import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useOverlayBackGuard } from '../lib/navHistory'
import {
  ArrowLeft, BadgeCheck, Ban, Bell, BellOff, Camera, Check, ChevronDown, ChevronLeft, ChevronUp, ChevronsDown,
  CornerUpLeft, Download, Eye, EyeOff, FileText, Flag, Heart, Lock, LogOut,
  MessageCircle, Mic, MoreHorizontal, Palette, Paperclip, Pause, Pencil, Pin, Play, Plus, Search, Send,
  Square, Trash2, UserRound, Users, Video, X,
} from 'lucide-react'
import { Keyboard } from '@capacitor/keyboard'
import * as db from '../lib/db'
import type {
  AllChatsSearchHit, ChatAttachment, ChatMessage, ChatSummary,
  ConversationMember,
} from '../lib/db'
import { initialsFor, relativeTime } from '../lib/db'
import {
  decodeVoiceMeta, pauseAllVoices, pauseOtherVoices, unlinkVoiceAudio, voiceDurationLabel,
} from '../lib/voiceAudio'
import { useEscapeKey, useMenuDismiss } from '../lib/menuDismiss'
import { onAppPause, onAppResume } from '../platform/lifecycle'
import { isNativeApp } from '../platform/platform'
import { openAppPermissionSettings } from '../platform/appUpdater'
import { hasNativeCamera, openNativeCamera } from '../platform/nativeCamera'
import { setSecureScreen } from '../platform/secureScreen'
import { hapticCue, tapHaptic } from '../platform/haptics'
import ReportDialog from './ReportDialog'
import AvatarImage from './AvatarImage'
import ChatSharedCard from './chat/ChatSharedCard'
import ChatInfoSheet from './chat/ChatInfoSheet'
import ChatCameraModal from './chat/ChatCameraModal'
import {
  normalizeNickname,
  normalizeThemeId,
  normalizeWallpaperId,
  resolvePresetWallpaperUrl,
  type ChatThemeId,
  type ChatWallpaperId,
} from '../lib/chatCustomPrefs'
import { subscribeChatTdInviteUpdates } from '../features/truth-or-dare/api/tdRealtime'
import { useOptionalCall } from '../features/calling/CallContext'
import { fetchActiveCallForConversation } from '../features/calling/api/callApi'
import type { CallSnapshot } from '../features/calling/types'
import {
  buildHighlightedExcerpt,
  computeContextMenuPosition,
  mergeUnifiedPeopleAndGroups,
  type RectBox,
  type UnifiedSearchEntity,
} from '../lib/chatSearch'

type Identity = { id: string; name: string; username: string; initials: string }

type Props = {
  identity: Identity | null
  configured: boolean
  /** When set, the page boots straight into that conversation (opened from a post's ⋯ menu).
   *  `{ seq }` re-fires even for the same id — device Back/Forward restores. */
  autoOpen?: { id: string; seq: number } | null
  onAutoOpened?: () => void
  /** A message prefill for the opened conversation (e.g. Contact Seller) —
   *  the buyer reviews it and hits send themselves; nothing is auto-sent. */
  initialDraft?: string | null
  onDraftConsumed?: () => void
  /** Shared-content cards navigate to profiles through the app shell. */
  onOpenProfile?: (profileId: string) => void
  /** Report the thread-screen state to the shell (drives nav visibility). */
  onMobileThreadChange?: (threadId: string | null) => void
  /** Device Back reached the inbox entry: close any open thread + overlays. */
  closeThreadRequest?: number
  /** In-app back arrow: let the shell pop the thread's history entry. */
  requestThreadBack?: () => boolean
  /** Notifies app shell when inbox search/group input needs scroll chrome kept visible. */
  onInboxChromeLockChange?: (locked: boolean) => void
}

const REACTIONS = ['👍', '❤️', '😂', '🎉', '🙏', '🔥', '👀', '💯'] as const

/** honest cap for one voice note — the recorder stops itself here */
const MAX_VOICE_SECONDS = 120

type ListFilter = 'all' | 'unread' | 'groups' | 'archived'

type VoicePreview = { url: string; blob: Blob; seconds: number; mime: string }
type ConfirmKind =
  | { kind: 'unsend'; messageId: string }
  | { kind: 'clear'; conversationId?: string }
  | { kind: 'leave' }
  | { kind: 'block'; userId: string }

/**
 * Chats — 1:1 direct messages and group chats (never club channels — they
 * live in Communities). Instagram-style: one list, one composer, replies,
 * reactions, media, shared CAMPUS content, read receipts, typing, search,
 * and per-user inbox preferences (0023).
 */
export default function Chats({
  identity, configured, autoOpen, onAutoOpened, initialDraft, onDraftConsumed, onOpenProfile,
  onMobileThreadChange, closeThreadRequest, requestThreadBack, onInboxChromeLockChange,
}: Props) {
  const [conversations, setConversations] = useState<ChatSummary[]>(() => db.peekChatInbox() ?? [])
  const conversationsRef = useRef<ChatSummary[]>([])
  conversationsRef.current = conversations
  const [loadingList, setLoadingList] = useState(() => !(db.peekChatInbox()?.length))
  const [showColdListLoading, setShowColdListLoading] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const openIdRef = useRef<string | null>(null)
  openIdRef.current = openId
  /** Bumped on every open/close so a slow response can never paint the wrong chat. */
  const openSeqRef = useRef(0)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [loadingThread, setLoadingThread] = useState(false)
  const [threadError, setThreadError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [peerName, setPeerName] = useState('')
  const [mobileThread, setMobileThread] = useState(false)
  const [peek, setPeek] = useState<ChatSummary | null>(null)

  /* inbox: filters + unified global search + long-press/contextual menus */
  const [filter, setFilter] = useState<ListFilter>('all')
  const [listMenuState, setListMenuState] = useState<{
    conversationId: string
    anchorRect: RectBox
  } | null>(null)
  const [listMenuPos, setListMenuPos] = useState<{
    left: number
    top: number
    originY: 'top' | 'bottom'
  } | null>(null)
  const [pressingRowId, setPressingRowId] = useState<string | null>(null)
  const [globalQuery, setGlobalQuery] = useState('')
  const [searchFocused, setSearchFocused] = useState(false)
  const [globalPeopleHits, setGlobalPeopleHits] = useState<UnifiedSearchEntity[] | null>(null)
  const [globalHits, setGlobalHits] = useState<AllChatsSearchHit[] | null>(null)
  const [globalHasMore, setGlobalHasMore] = useState(false)
  const [globalLoadingMore, setGlobalLoadingMore] = useState(false)
  const [globalSearching, setGlobalSearching] = useState(false)
  const [globalError, setGlobalError] = useState<string | null>(null)
  const searchSeqRef = useRef(0)
  const threadServerLoadedRef = useRef<string | null>(null)
  const rowLongPressRef = useRef<{
    timer: number | null
    id: string | null
    x: number
    y: number
    moved: boolean
    triggered: boolean
  }>({ timer: null, id: null, x: 0, y: 0, moved: false, triggered: false })
  const suppressRowClickIdRef = useRef<string | null>(null)
  const suppressRowClickTimerRef = useRef<number | null>(null)

  /* group creation panel */
  const [groupPanel, setGroupPanel] = useState(false)
  const [groupTitle, setGroupTitle] = useState('')
  const [groupHandle, setGroupHandle] = useState('')
  const [groupMembers, setGroupMembers] = useState<{ id: string; name: string }[]>([])
  const [groupBusy, setGroupBusy] = useState(false)
  const [groupError, setGroupError] = useState<string | null>(null)

  /* message actions + v2 features (portaled above contain/overflow layers) */
  const [msgMenuState, setMsgMenuState] = useState<{
    messageId: string
    mode: 'actions' | 'picker'
    anchorRect: RectBox
    mine: boolean
  } | null>(null)
  const [msgMenuPos, setMsgMenuPos] = useState<{
    left: number
    top: number
    originY: 'top' | 'bottom'
  } | null>(null)
  const actionsFor = msgMenuState?.mode === 'actions' ? msgMenuState.messageId : null
  const pickerFor = msgMenuState?.mode === 'picker' ? msgMenuState.messageId : null
  const [threadNotice, setThreadNotice] = useState<string | null>(null)
  const threadNoticeTimerRef = useRef<number | null>(null)
  const [editing, setEditing] = useState<{ id: string; original: string } | null>(null)
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null)
  const [highlightId, setHighlightId] = useState<string | null>(null)

  /* attachments + voice */
  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>([])
  const [uploadingName, setUploadingName] = useState<string | null>(null)
  const [recording, setRecording] = useState(false)
  const [voiceLocked, setVoiceLocked] = useState(false)
  const [voiceDrag, setVoiceDrag] = useState<{ dx: number; dy: number }>({ dx: 0, dy: 0 })
  const [voiceSeconds, setVoiceSeconds] = useState(0)
  const [voiceError, setVoiceError] = useState<string | null>(null)
  const [voicePermDenied, setVoicePermDenied] = useState(false)
  /** a finished recording waiting for the user's send / discard decision */
  const [voicePreview, setVoicePreview] = useState<VoicePreview | null>(null)
  const [voiceBusy, setVoiceBusy] = useState(false)

  /* forward dialog */
  const [forwardFor, setForwardFor] = useState<ChatMessage | null>(null)
  const [forwardBusy, setForwardBusy] = useState(false)
  const [attachMenuOpen, setAttachMenuOpen] = useState(false)
  const [reportTarget, setReportTarget] = useState<{ label: string; reportedUserId: string; excerpt: string } | null>(null)
  const [listNotice, setListNotice] = useState<string | null>(null)
  /** confirmation ask: unsend a message / clear this chat for me / leave the group */
  const [confirmAsk, setConfirmAsk] = useState<ConfirmKind | null>(null)
  /* camera capture & full-screen media lightbox */
  const [cameraOpen, setCameraOpen] = useState(false)
  const [lightbox, setLightbox] = useState<{
    url: string
    name: string
    mime?: string
    senderName?: string
    createdAt?: string
    viewOnce?: boolean
    messageId?: string
    path?: string
  } | null>(null)
  const [lightboxZoomed, setLightboxZoomed] = useState(false)
  const [viewOnceReceipts, setViewOnceReceipts] = useState<Record<string, string>>({})

  const closeLightbox = useCallback(() => {
    setLightbox(prev => {
      if (prev?.viewOnce && prev.messageId && prev.path) {
        void db.closeViewOnceAttachment(prev.messageId, prev.path)
      }
      return null
    })
    setLightboxZoomed(false)
    setSecureScreen(false)
  }, [])

  // Enforce Android FLAG_SECURE + background lock + PrintScreen guard for View-Once media
  useEffect(() => {
    if (!lightbox?.viewOnce) {
      setSecureScreen(false)
      return
    }
    setSecureScreen(true)
    const onVisibility = () => {
      if (document.hidden) closeLightbox()
    }
    const onKey = (e: KeyboardEvent) => {
      const snipShortcut =
        e.key === 'PrintScreen' ||
        ((e.ctrlKey || e.metaKey) && e.shiftKey && ['s', 'S', '3', '4', '5'].includes(e.key))
      if (snipShortcut) {
        e.preventDefault()
        closeLightbox()
        setThreadError('Screenshots are blocked for view-once media.')
      }
    }
    const offPause = onAppPause(() => closeLightbox())
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKey)
    return () => {
      offPause()
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKey)
      setSecureScreen(false)
      if (lightbox.viewOnce && lightbox.messageId && lightbox.path) {
        void db.closeViewOnceAttachment(lightbox.messageId, lightbox.path)
      }
    }
  }, [lightbox, closeLightbox])
  /* conversation customization (DB-backed) + keyboard + scroll + drag/drop */
  const [appearanceBusy, setAppearanceBusy] = useState(false)
  const [wallpaperUrlMap, setWallpaperUrlMap] = useState<Record<string, string>>({})
  const [kbOpen, setKbOpen] = useState(false)
  const [scrolledUp, setScrolledUp] = useState(false)
  const [unreadBelow, setUnreadBelow] = useState(0)
  const [dragOver, setDragOver] = useState(false)
  const [heartFlashId, setHeartFlashId] = useState<string | null>(null)

  /* in-conversation search */
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState<ChatMessage[] | null>(null)
  const [searchActiveIdx, setSearchActiveIdx] = useState(0)
  const [searchBusy, setSearchBusy] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)

  /* conversation details (avatar/name tap) + quick 3-dot menu */
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [threadMenuAnchor, setThreadMenuAnchor] = useState<RectBox | null>(null)
  const [threadMenuPos, setThreadMenuPos] = useState<{
    left: number
    top: number
    originY: 'top' | 'bottom'
  } | null>(null)

  /* history: each modal/sheet becomes one device-Back step so an open
     overlay is always closed first (policies §D) */
  useOverlayBackGuard(!!lightbox, () => setLightbox(null))
  useOverlayBackGuard(!!confirmAsk, () => setConfirmAsk(null))
  useOverlayBackGuard(!!reportTarget, () => setReportTarget(null))
  useOverlayBackGuard(!!forwardFor, () => setForwardFor(null))
  useOverlayBackGuard(detailsOpen, () => setDetailsOpen(false))
  useOverlayBackGuard(!!threadMenuAnchor, () => setThreadMenuAnchor(null))
  useOverlayBackGuard(!!listMenuState, () => setListMenuState(null))
  useOverlayBackGuard(!!msgMenuState, () => setMsgMenuState(null))
  const [members, setMembers] = useState<ConversationMember[]>([])
  const [membersLoading, setMembersLoading] = useState(false)
  const [detailsError, setDetailsError] = useState<string | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const [addHandle, setAddHandle] = useState('')
  const [addBusy, setAddBusy] = useState(false)
  const [onlineIds, setOnlineIds] = useState<string[]>([])

  /* typing */
  const [typingMembers, setTypingMembers] = useState<db.TypingMember[]>([])
  const typingPeer = typingMembers.length > 0

  /* pagination */
  const [hasOlder, setHasOlder] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)

  const seenIds = useRef<Set<string>>(new Set())
  const messagesRef = useRef<ChatMessage[]>([])
  messagesRef.current = messages
  /** Tracks realtime/local message changes while a server page fetch is in flight. */
  const realtimeTouchedRef = useRef<Map<string, ChatMessage>>(new Map())
  /** The inbox cache paints once per mount — later refreshes keep the live list. */
  const inboxPaintedRef = useRef(false)
  /** True once a real inbox has landed; only then may an empty list be cached. */
  const listHydratedRef = useRef(false)
  /** The thread whose cache or server rows have landed — gates write-through. */
  const threadHydratedRef = useRef<string | null>(null)
  const sendingRef = useRef(false)
  const threadPaneRef = useRef<HTMLDivElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)
  const initialPinThreadRef = useRef<string | null>(null)
  const programmaticScrollUntilRef = useRef(0)
  const listBottomRef = useRef<HTMLDivElement | null>(null)
  const photoInputRef = useRef<HTMLInputElement | null>(null)
  const docInputRef = useRef<HTMLInputElement | null>(null)
  const composerInputRef = useRef<HTMLInputElement | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const voiceChunksRef = useRef<Blob[]>([])
  const voiceTimerRef = useRef<number | null>(null)
  /** the live microphone stream — stopped explicitly at every voice reset */
  const micStreamRef = useRef<MediaStream | null>(null)
  /** transient windows announce themselves for the scroll-dismiss listener */
  const attachMenuRootRef = useRef<HTMLDivElement | null>(null)
  const listPaneRef = useRef<HTMLDivElement | null>(null)
  const stickyChromeRef = useRef<HTMLDivElement | null>(null)
  const inboxScrollRef = useRef<HTMLDivElement | null>(null)
  const chatListScrollRef = useRef<HTMLDivElement | null>(null)
  const listFiltersRef = useRef<HTMLDivElement | null>(null)
  const listMenuRef = useRef<HTMLDivElement | null>(null)
  const listMenuOpenedAtRef = useRef(0)
  const msgMenuRef = useRef<HTMLDivElement | null>(null)
  const msgMenuOpenedAtRef = useRef(0)
  const threadHeadRef = useRef<HTMLDivElement | null>(null)
  const threadMenuRef = useRef<HTMLDivElement | null>(null)
  const threadMenuOpenedAtRef = useRef(0)
  const threadSearchInputRef = useRef<HTMLInputElement | null>(null)
  const composeBarRef = useRef<HTMLDivElement | null>(null)
  const lastVvHeightRef = useRef(typeof window !== 'undefined' ? (window.visualViewport?.height ?? window.innerHeight) : 844)
  const voiceSecondsRef = useRef(0)
  const voicePreviewRef = useRef<VoicePreview | null>(null)
  const voiceBusyRef = useRef(false)
  const voiceHoldSessionRef = useRef<{
    active: boolean
    pointerId: number | null
    startX: number
    startY: number
    startAt: number
    locked: boolean
    cancelled: boolean
    cancelHapticFired: boolean
  }>({
    active: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    startAt: 0,
    locked: false,
    cancelled: false,
    cancelHapticFired: false,
  })
  const lastPingRef = useRef(0)
  const typingIdleTimerRef = useRef<number | null>(null)
  const typingCtlRef = useRef<{
    ping: (name?: string) => Promise<void>
    stop: () => Promise<void>
    clearUser: (userId: string) => void
    unsubscribe: () => void
  } | null>(null)
  const prevTypingLenRef = useRef(0)
  /** throttled mark-read timer for the open thread's realtime burst */
  const readMarkTimerRef = useRef<number | null>(null)

  useEffect(() => {
    if (!loadingList || conversations.length > 0) {
      setShowColdListLoading(false)
      return
    }
    const timer = window.setTimeout(() => setShowColdListLoading(true), 200)
    return () => window.clearTimeout(timer)
  }, [loadingList, conversations.length])

  const loadConversations = useCallback(async () => {
    setListError(null)
    let serverDone = false
    // 1. Paint the device copy before the network answers — a revisit to Chats
    //    must never show an empty inbox (or a spinner) first.
    let painted = conversationsRef.current.length > 0
    if (!inboxPaintedRef.current) {
      inboxPaintedRef.current = true
      const warm = db.peekChatInbox()
      if (warm && warm.length) {
        setConversations(warm)
        setLoadingList(false)
        painted = true
      } else {
        void db.readChatInbox().then(stored => {
          if (serverDone || !stored.length) return
          setConversations(stored)
          setLoadingList(false)
        })
      }
    }
    if (!painted) setLoadingList(true)
    // 2. The server is always authoritative and always followed.
    try {
      const rows = await db.fetchConversations()
      serverDone = true
      setConversations(rows)
      listHydratedRef.current = true
    } catch (error) {
      serverDone = true
      // A painted inbox stays usable; only an empty one reports the failure.
      if (!painted) setListError(db.friendlyMessage(error))
    } finally {
      setLoadingList(false)
    }
  }, [])

  /* heavy-traffic guard: realtime events (open-thread edits, peer inserts,
     throtted activity pings) used to each fire a FULL inbox refetch
     immediately — an active chat re-pulled the whole list many times a
     second. Every burst now coalesces into one scheduled refresh, and a
     refresh is single-flight (never two in the air at once). User actions
     (opening a chat, changing prefs, answering a request) still get the
     immediate loader. */
  const mountedRef = useRef(true)
  const refreshInFlightRef = useRef(false)
  const refreshQueuedRef = useRef(false)
  const lastRefreshAtRef = useRef(0)
  const scheduledRefreshRef = useRef<number | null>(null)
  const REFRESH_MIN_GAP_MS = 1500

  const runConversationsRefresh = useCallback(async () => {
    if (!mountedRef.current) return
    if (refreshInFlightRef.current) { refreshQueuedRef.current = true; return }
    refreshInFlightRef.current = true
    try {
      const rows = await db.fetchConversations()
      if (!mountedRef.current) return
      setConversations(rows)
      listHydratedRef.current = true
    } catch { /* the list keeps its previous honest state */ }
    finally {
      refreshInFlightRef.current = false
      lastRefreshAtRef.current = Date.now()
      if (mountedRef.current && refreshQueuedRef.current) {
        refreshQueuedRef.current = false
        scheduledRefreshRef.current = window.setTimeout(() => {
          scheduledRefreshRef.current = null
          void runConversationsRefresh()
        }, REFRESH_MIN_GAP_MS)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /* coalesce bursts: one timer only; the first call schedules inside the
     min gap, later calls are no-ops until the refresh completes */
  const scheduleRefresh = useCallback(() => {
    if (!mountedRef.current || scheduledRefreshRef.current) return
    scheduledRefreshRef.current = window.setTimeout(() => {
      scheduledRefreshRef.current = null
      void runConversationsRefresh()
    }, Math.max(0, REFRESH_MIN_GAP_MS - (Date.now() - lastRefreshAtRef.current)))
  }, [runConversationsRefresh])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (scheduledRefreshRef.current) {
        window.clearTimeout(scheduledRefreshRef.current)
        scheduledRefreshRef.current = null
      }
      if (suppressRowClickTimerRef.current) {
        window.clearTimeout(suppressRowClickTimerRef.current)
        suppressRowClickTimerRef.current = null
      }
      if (threadNoticeTimerRef.current) {
        window.clearTimeout(threadNoticeTimerRef.current)
        threadNoticeTimerRef.current = null
      }
    }
  }, [])

  /* account switch: nothing held by the previous member may stay on screen */
  useEffect(() => {
    inboxPaintedRef.current = false
    listHydratedRef.current = false
    threadHydratedRef.current = null
    realtimeTouchedRef.current.clear()
    setConversations([])
    setMessages([])
    setOpenId(null)
    setPeek(null)
    setPeerName('')
    setLoadingThread(false)
    setThreadError(null)
    setListMenuState(null)
    setThreadMenuAnchor(null)
    setMsgMenuState(null)
    setSearchOpen(false)
    setSearchResults(null)
    setSearchActiveIdx(0)
    setSearchQuery('')
    setThreadNotice(null)
  }, [identity?.id])

  useEffect(() => {
    if (!configured || !identity) return
    void loadConversations()
  }, [configured, identity?.id, loadConversations])

  /* write-through: persist immediately on unmount/change without losing edits
     if the user switches tabs within 400 ms. */
  useEffect(() => {
    if (!identity || !listHydratedRef.current) return
    const timer = window.setTimeout(() => db.writeChatInbox(conversations), 250)
    return () => {
      window.clearTimeout(timer)
      if (listHydratedRef.current) db.writeChatInbox(conversationsRef.current)
    }
  }, [conversations, identity?.id])

  /* same for the open thread: flush on unmount or thread switch too. */
  useEffect(() => {
    if (!openId || threadHydratedRef.current !== openId) return
    const activeId = openId
    const timer = window.setTimeout(() => db.writeChatThread(activeId, messagesRef.current), 250)
    return () => {
      window.clearTimeout(timer)
      if (threadHydratedRef.current === activeId && messagesRef.current.length > 0) {
        db.writeChatThread(activeId, messagesRef.current)
      }
    }
  }, [messages, openId])

  /* presence: "Online now" — live only, nothing is stored */
  useEffect(() => {
    if (!configured || !identity) return
    const unsubscribe = db.subscribeOnlinePresence(identity.id, ids => setOnlineIds(ids))
    return () => unsubscribe()
  }, [configured, identity?.id])

  const openConversation = useCallback(async (conversationId: string) => {
    const switching = conversationId !== openIdRef.current
    const seq = ++openSeqRef.current
    const isCurrent = () => openSeqRef.current === seq
    setOpenId(conversationId)
    setMobileThread(true)
    setThreadError(null)
    setSearchOpen(false)
    setSearchResults(null)
    setSearchActiveIdx(0)
    setSearchQuery('')
    setGlobalHits(null)
    setGlobalPeopleHits(null)
    setGlobalQuery('')
    setGlobalHasMore(false)
    setListMenuState(null)
    setThreadMenuAnchor(null)
    setPendingAttachments([])
    setReplyTo(null)
    setEditing(null)
    setMsgMenuState(null)
    setDetailsOpen(false)
    setAttachMenuOpen(false)
    setConfirmAsk(null)
    setCameraOpen(false)
    setLightbox(null)
    setScrolledUp(false)
    setUnreadBelow(0)
    stickToBottomRef.current = !pendingJumpRef.current
    initialPinThreadRef.current = !pendingJumpRef.current ? conversationId : null
    seenIds.current = new Set()
    realtimeTouchedRef.current.clear()
    const summary0 = conversationsRef.current.find(c => c.id === conversationId) ?? null
    if (switching) {
      // A different chat starts empty; re-opening the same one keeps live rows.
      setMessages([])
      threadHydratedRef.current = null
      // leaving the thread must not leave a live mic or orphaned previews behind
      voiceTeardownRef.current()
    }
    if (summary0) {
      setPeerName(summary0.peerName)
      setPeek(summary0)
    }
    setLoadingThread(true)

    const cutoff = summary0?.clearedAt ?? null
    const inThread = (m: ChatMessage) => !cutoff || m.createdAt > cutoff
    let serverDone = false

    // 1. Cached rows paint immediately — a revisit is never a blank thread.
    //    Cached rows only fill gaps; anything realtime already delivered wins.
    let painted = false
    const paintCached = (rows: ChatMessage[]) => {
      if (serverDone || !isCurrent()) return
      const visible = rows.filter(inThread)
      if (!visible.length) return
      visible.forEach(row => seenIds.current.add(row.id))
      threadHydratedRef.current = conversationId
      setMessages(list => fillThreadRows(list, visible))
      painted = true
      setLoadingThread(false)
    }
    const warm = db.peekChatThread(conversationId)
    if (warm) paintCached(warm)
    else void db.readChatThread(conversationId).then(paintCached)

    // 2. The network always follows. Server rows reconcile the latest window
    //    (so deleted/cleared messages never linger), while realtime rows that
    //    arrived during the fetch and older paged history are preserved.
    try {
      const rows = (await db.fetchChatThreadPage(conversationId)).filter(inThread)
      serverDone = true
      if (!isCurrent() || openIdRef.current !== conversationId) return
      const touched = new Map(realtimeTouchedRef.current)
      realtimeTouchedRef.current.clear()
      let nextSnapshot: ChatMessage[] = rows
      setMessages(list => {
        nextSnapshot = db.reconcileChatThreadRows(list, rows, {
          pageSize: 40,
          clearedAt: cutoff,
          realtimeTouched: touched,
        })
        seenIds.current = new Set(nextSnapshot.map(r => r.id))
        return nextSnapshot
      })
      db.writeChatThread(conversationId, nextSnapshot)
      threadHydratedRef.current = conversationId
      threadServerLoadedRef.current = conversationId
      setHasOlder(rows.length >= 40 && (!cutoff || rows[0].createdAt > cutoff))
      const summary = summary0
      if (summary) {
        setPeerName(summary.peerName)
        setPeek(summary)
      } else {
        // opened straight from a post menu before the list finished loading —
        // pull the list to resolve the peer's name
        void db.fetchConversations()
          .then(list => {
            if (!mountedRef.current) return
            setConversations(list)
            if (openIdRef.current !== conversationId) return
            const found = list.find(c => c.id === conversationId)
            if (found) { setPeerName(found.peerName); setPeek(found) }
          })
          .catch(() => {})
      }
      void db.markConversationRead(conversationId, identity?.id)
      setConversations(list => list.map(c => c.id === conversationId ? { ...c, unread: 0 } : c))
      void db.fetchViewOnceReceipts(conversationId).then(r => {
        if (openIdRef.current === conversationId) setViewOnceReceipts(r)
      }).catch(() => undefined)
    } catch (error) {
      serverDone = true
      if (!isCurrent() || openIdRef.current !== conversationId) return
      // A painted thread stays on screen; only a blank one reports the failure.
      if (!painted) setThreadError(db.friendlyMessage(error))
    } finally {
      if (isCurrent() && openIdRef.current === conversationId) setLoadingThread(false)
    }
  }, [identity?.id])

  /** Silent reconcile for the currently open thread (on resume, online, or reconnect). */
  const syncOpenThread = useCallback(async (conversationId: string) => {
    if (!conversationId || openIdRef.current !== conversationId) return
    const cutoff = conversationsRef.current.find(c => c.id === conversationId)?.clearedAt ?? null
    const touched = new Map(realtimeTouchedRef.current)
    try {
      const rows = (await db.fetchChatMessages(conversationId)).filter(m => !cutoff || m.createdAt > cutoff)
      if (openIdRef.current !== conversationId) return
      let nextSnapshot: ChatMessage[] = rows
      setMessages(list => {
        nextSnapshot = db.reconcileChatThreadRows(list, rows, {
          pageSize: 40,
          clearedAt: cutoff,
          realtimeTouched: touched,
        })
        seenIds.current = new Set(nextSnapshot.map(r => r.id))
        return nextSnapshot
      })
      db.writeChatThread(conversationId, nextSnapshot)
      threadHydratedRef.current = conversationId
      void db.fetchViewOnceReceipts(conversationId).then(r => {
        if (openIdRef.current === conversationId) setViewOnceReceipts(r)
      }).catch(() => undefined)
    } catch { /* the thread keeps its last honest state */ }
  }, [])

  // a chat opened from a post's ⋯ menu, a seller tap or device Back/Forward
  // lands here with the conversation id ({ seq } re-fires the same id)
  useEffect(() => {
    if (!autoOpen) return
    void openConversation(autoOpen.id).then(() => onAutoOpened?.())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoOpen])

  /* history: a popped entry just declared the inbox thread-free. Close the
     thread and its overlays without navigating anywhere. */
  const handledCloseSeq = useRef(0)
  useEffect(() => {
    if (closeThreadRequest == null || closeThreadRequest === handledCloseSeq.current) return
    handledCloseSeq.current = closeThreadRequest
    voiceTeardownRef.current()
    setOpenId(null)
    setMobileThread(false)
    setListMenuState(null)
    setThreadMenuAnchor(null)
    setMsgMenuState(null)
    setSearchOpen(false)
    setSearchResults(null)
    setSearchActiveIdx(0)
    setSearchQuery('')
    setAttachMenuOpen(false)
    setGlobalHits(null)
    setGlobalPeopleHits(null)
    setGlobalQuery('')
    setConfirmAsk(null)
    setReportTarget(null)
    setForwardFor(null)
    setDetailsOpen(false)
    setCameraOpen(false)
    setLightbox(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closeThreadRequest])

  /* report the thread screen to the shell — it hides the global bottom
     navigation while a conversation occupies the whole screen */
  useEffect(() => {
    onMobileThreadChange?.(mobileThread && openId ? openId : null)
  }, [mobileThread, openId, identity, onMobileThreadChange])

  /* realtime: new messages in the open thread arrive live; edits/unsends/
     reactions/attachments replace the row in place. Bare payloads carry
     only table columns — persona and quote/previews stay from the held row. */
  useEffect(() => {
    if (!openId) return
    const mergeIncoming = (existing: db.ChatMessage, incoming: db.ChatMessage): db.ChatMessage => ({
      ...existing,
      body: incoming.body,
      createdAt: incoming.createdAt,
      editedAt: incoming.editedAt,
      deletedAt: incoming.deletedAt,
      deletedBy: incoming.deletedBy,
      parentMessageId: incoming.parentMessageId ?? existing.parentMessageId,
      parentAuthorName: incoming.parentAuthorName ?? existing.parentAuthorName,
      parentExcerpt: incoming.parentExcerpt ?? existing.parentExcerpt,
      attachments: incoming.attachments,
      reactions: incoming.reactions,
      pinnedAt: incoming.pinnedAt,
      replyCount: incoming.replyCount || existing.replyCount,
      isSystem: incoming.isSystem || existing.isSystem,
      sharedKind: existing.sharedKind ?? incoming.sharedKind,
      sharedId: incoming.sharedId ?? existing.sharedId,
      sharedTitle: existing.sharedTitle ?? incoming.sharedTitle,
      sharedSubtitle: existing.sharedSubtitle ?? incoming.sharedSubtitle,
      sharedAuthor: existing.sharedAuthor ?? incoming.sharedAuthor,
      sharedImage: existing.sharedImage ?? incoming.sharedImage,
      sharedSlug: existing.sharedSlug ?? incoming.sharedSlug,
      sharedAvailable: existing.sharedAvailable,
      senderUsername: incoming.senderUsername ?? existing.senderUsername,
      senderName: incoming.senderName && incoming.senderName !== 'Student' ? incoming.senderName : existing.senderName,
      senderAvatarUrl: incoming.senderAvatarUrl ?? existing.senderAvatarUrl,
    })
    let subscribedOnce = false
    const unsubscribe = db.subscribeChatMessages(openId, (message, type) => {
      if (type === 'update') {
        setMessages(list => list.map(item => {
          if (item.id !== message.id) return item
          const merged = mergeIncoming(item, message)
          realtimeTouchedRef.current.set(message.id, merged)
          return merged
        }))
        scheduleRefresh()
        return
      }
      if (seenIds.current.has(message.id)) return
      seenIds.current.add(message.id)
      realtimeTouchedRef.current.set(message.id, message)
      setMessages(list => {
        const index = list.findIndex(item => item.id === message.id)
        if (index !== -1) {
          const copy = [...list]
          copy[index] = mergeIncoming(copy[index], message)
          realtimeTouchedRef.current.set(message.id, copy[index])
          return copy
        }
        return [...list, message]
      })
      setHasOlder(current => current || false)
      if (message.sharedKind === 'td_invite') {
        void syncOpenThread(openId)
      }
      if (message.senderId && message.senderId !== identity?.id) {
        typingCtlRef.current?.clearUser(message.senderId)
      }
      if (message.senderId !== identity?.id) {
        // badge zeroes immediately for the visible thread; the server-side
        // last_read_at catches up within ≤2 s (burst-throttled)
        setConversations(list => list.map(c => c.id === openId ? { ...c, unread: 0 } : c))
        if (!readMarkTimerRef.current) {
          readMarkTimerRef.current = window.setTimeout(() => {
            readMarkTimerRef.current = null
            void db.markConversationRead(openId, identity?.id).catch(() => {})
          }, 2000)
        }
        scheduleRefresh()
      }
    }, status => {
      if (status === 'SUBSCRIBED') {
        if (subscribedOnce) void syncOpenThread(openId)
        subscribedOnce = true
      }
    })
    const unsubscribeAppearance = db.subscribeConversationAppearance(openId, next => {
      setConversations(list => list.map(c => c.id === openId ? { ...c, ...next } : c))
      setPeek(prev => prev && prev.id === openId ? { ...prev, ...next } : prev)
    })
    return () => {
      // leading flush so the unread badge zeroes for a quickly-closed chat
      if (readMarkTimerRef.current) {
        window.clearTimeout(readMarkTimerRef.current)
        readMarkTimerRef.current = null
        void db.markConversationRead(openId, identity?.id).catch(() => {})
      }
      unsubscribe()
      unsubscribeAppearance()
      scheduleRefresh()
    }
  }, [openId, identity?.id, scheduleRefresh, syncOpenThread])

  const hasLiveTdInviteInThread = messages.some(
    m => m.sharedKind === 'td_invite' && m.sharedAvailable,
  )

  /* Live expiration: flip open Truth or Dare chat invite cards to Expired when
     the host closes the room, starts the match, or ends the game. */
  useEffect(() => {
    if (!openId || !identity?.id || !hasLiveTdInviteInThread) return
    return subscribeChatTdInviteUpdates(identity.id, () => {
      void syncOpenThread(openId)
    })
  }, [openId, identity?.id, hasLiveTdInviteInThread, syncOpenThread])

  const stopTyping = useCallback(() => {
    if (typingIdleTimerRef.current) {
      window.clearTimeout(typingIdleTimerRef.current)
      typingIdleTimerRef.current = null
    }
    lastPingRef.current = 0
    void typingCtlRef.current?.stop()
  }, [])

  /* typing indicators: one broadcast channel while a thread is open */
  useEffect(() => {
    if (!openId || !identity) return
    const myId = identity.id
    const ctl = db.subscribeTyping(openId, myId, members => setTypingMembers(members))
    typingCtlRef.current = ctl
    const onHidden = () => {
      if (document.hidden) {
        stopTyping()
        pauseAllVoices()
      }
    }
    const offPause = onAppPause(() => {
      stopTyping()
      pauseAllVoices()
    })
    document.addEventListener('visibilitychange', onHidden)
    return () => {
      document.removeEventListener('visibilitychange', onHidden)
      offPause()
      if (typingIdleTimerRef.current) {
        window.clearTimeout(typingIdleTimerRef.current)
        typingIdleTimerRef.current = null
      }
      lastPingRef.current = 0
      void ctl.stop()
      ctl.unsubscribe()
      typingCtlRef.current = null
      setTypingMembers([])
    }
  }, [openId, identity?.id, stopTyping])

  const pingTyping = (nextDraft?: string) => {
    if (nextDraft !== undefined && !nextDraft.trim()) {
      stopTyping()
      return
    }
    if (typingIdleTimerRef.current) {
      window.clearTimeout(typingIdleTimerRef.current)
    }
    typingIdleTimerRef.current = window.setTimeout(() => {
      typingIdleTimerRef.current = null
      lastPingRef.current = 0
      void typingCtlRef.current?.stop()
    }, 2600)
    const now = Date.now()
    if (now - lastPingRef.current < 1400) return
    lastPingRef.current = now
    void typingCtlRef.current?.ping(identity?.name)
  }

  /* the chats list stays live: every burst of inserts/edits coalesces into
     one scheduled refetch (never one HTTP round-trip per message) */
  useEffect(() => {
    if (!identity) return
    let subscribedOnce = false
    const unsubscribe = db.subscribeChatActivity(() => scheduleRefresh(), status => {
      if (status === 'SUBSCRIBED') {
        if (subscribedOnce) scheduleRefresh()
        subscribedOnce = true
      }
    })
    return () => {
      unsubscribe()
      if (scheduledRefreshRef.current) {
        window.clearTimeout(scheduledRefreshRef.current)
        scheduledRefreshRef.current = null
      }
      if (suppressRowClickTimerRef.current) {
        window.clearTimeout(suppressRowClickTimerRef.current)
        suppressRowClickTimerRef.current = null
      }
      if (threadNoticeTimerRef.current) {
        window.clearTimeout(threadNoticeTimerRef.current)
        threadNoticeTimerRef.current = null
      }
    }
  }, [identity?.id, scheduleRefresh])

  /* foreground resume + network restore: events missed while the socket was
     dead in the background never arrive via realtime — re-read the inbox and
     reconcile the open thread's latest page (server rows are authoritative). */
  useEffect(() => {
    if (!identity) return
    const resync = () => {
      scheduleRefresh()
      const id = openIdRef.current
      if (id) void syncOpenThread(id)
    }
    const offResume = onAppResume(resync)
    window.addEventListener('online', resync)
    window.addEventListener('campus:chat-updated', resync)
    return () => {
      offResume()
      window.removeEventListener('online', resync)
      window.removeEventListener('campus:chat-updated', resync)
    }
  }, [identity?.id, scheduleRefresh, syncOpenThread])

  const snapScrollToBottom = useCallback((behavior: 'auto' | 'smooth' = 'auto') => {
    const box = scrollRef.current
    if (!box) return
    programmaticScrollUntilRef.current = Date.now() + 240
    if (behavior === 'smooth') {
      box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' })
    } else {
      box.scrollTop = box.scrollHeight
    }
    stickToBottomRef.current = true
    setScrolledUp(prev => (prev ? false : prev))
    setUnreadBelow(prev => (prev ? 0 : prev))
  }, [])

  /* keep the newest message in view — WITHOUT destroying the reader's
     position when older history is prepended (Load earlier / reply jump):
     handles cold 0->N thread loads, cached->server reconciliation, live tails,
     and composer / attachment / reply bar height changes. */
  const lastThreadIdRef = useRef<string | null>(null)
  const threadLayoutRef = useRef({ height: 0, firstId: null as string | null, lastId: null as string | null })
  useLayoutEffect(() => {
    const box = scrollRef.current
    if (!box) return
    const firstId = messages[0]?.id ?? null
    const lastId = messages[messages.length - 1]?.id ?? null
    const sameThread = lastThreadIdRef.current === openId
    const prev = threadLayoutRef.current
    const hydratedFromEmpty = sameThread && prev.firstId === null && messages.length > 0
    const prepended = sameThread && prev.firstId !== null && firstId !== prev.firstId
    const tailGrew = sameThread && prev.lastId !== null && lastId !== prev.lastId
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 160
    const shouldPinInitial = Boolean(openId && initialPinThreadRef.current === openId && stickToBottomRef.current)
    const typingAppeared = sameThread && prevTypingLenRef.current === 0 && typingMembers.length > 0
    if (!highlightId && !pendingJumpRef.current) {
      if (!sameThread || hydratedFromEmpty || (shouldPinInitial && !prepended)) {
        snapScrollToBottom('auto')
      } else if (tailGrew && (stickToBottomRef.current || nearBottom)) {
        snapScrollToBottom('auto')
      } else if (typingAppeared && (stickToBottomRef.current || nearBottom)) {
        snapScrollToBottom('smooth')
      } else if (tailGrew && !nearBottom) {
        setUnreadBelow(n => n + 1)
      } else if (prepended && !nearBottom) {
        box.scrollTop += box.scrollHeight - prev.height // older page loaded: anchor the viewport
      }
      // otherwise (edits / reactions / paging at the top): keep the position
    }
    prevTypingLenRef.current = typingMembers.length
    lastThreadIdRef.current = openId
    threadLayoutRef.current = { height: box.scrollHeight, firstId, lastId }
  }, [messages, typingMembers.length, openId, highlightId, loadingThread, snapScrollToBottom])

  /* Android hardware/software keyboard & visualViewport tracking: removes
     redundant bottom nav inset padding while IME is open and keeps the active
     timeline anchored to the newest bubble. */
  useEffect(() => {
    const snapNearBottom = () => {
      const box = scrollRef.current
      if (!box) return
      if (stickToBottomRef.current || box.scrollHeight - box.scrollTop - box.clientHeight < 260) {
        window.requestAnimationFrame(() => snapScrollToBottom('auto'))
      }
    }
    const cleanups: Array<() => void> = []
    if (isNativeApp) {
      const handles: Array<{ remove: () => Promise<void> }> = []
      void Promise.all([
        Keyboard.addListener('keyboardWillShow', () => { setKbOpen(true); snapNearBottom() }),
        Keyboard.addListener('keyboardDidShow', () => { setKbOpen(true); snapNearBottom() }),
        Keyboard.addListener('keyboardWillHide', () => setKbOpen(false)),
        Keyboard.addListener('keyboardDidHide', () => setKbOpen(false)),
      ]).then(list => handles.push(...list)).catch(() => undefined)
      cleanups.push(() => { handles.forEach(h => void h.remove()) })
    } else if (typeof window !== 'undefined' && window.visualViewport) {
      const vv = window.visualViewport
      const onVv = () => {
        const shrunk = window.innerHeight - vv.height > 140
        setKbOpen(shrunk)
        if (shrunk) snapNearBottom()
      }
      vv.addEventListener('resize', onVv)
      cleanups.push(() => vv.removeEventListener('resize', onVv))
    }
    return () => cleanups.forEach(fn => fn())
  }, [])

  /* jump + highlight (search hits, reply quotes, forward targets) */
  const pendingJumpRef = useRef<string | null>(null)

  const jumpToMessage = useCallback(async (messageId: string) => {
    const targetConv = openIdRef.current
    if (!targetConv) return
    stickToBottomRef.current = false
    initialPinThreadRef.current = null
    setHighlightId(null)
    // Ensure the target message is loaded — page backwards cleanly through history if older
    if (!messagesRef.current.some(m => m.id === messageId)) {
      const cutoff = conversationsRef.current.find(c => c.id === targetConv)?.clearedAt ?? null
      let oldest = messagesRef.current[0]
      let attempts = 0
      while (oldest && attempts < 25) {
        attempts += 1
        let older = await db.fetchChatMessages(targetConv, oldest.createdAt, 100).catch(() => [])
        if (openIdRef.current !== targetConv) return
        if (cutoff) older = older.filter(m => m.createdAt > cutoff)
        if (!older.length) break
        oldest = older[0]
        setMessages(list => {
          const known = new Set(list.map(m => m.id))
          const fresh = older.filter(m => !known.has(m.id))
          fresh.forEach(m => seenIds.current.add(m.id))
          return [...fresh, ...list]
        })
        if (older.some(m => m.id === messageId)) {
          setHasOlder(older.length >= 100)
          break
        }
        if (older.length < 100) {
          setHasOlder(false)
          break
        }
      }
    }
    if (openIdRef.current !== targetConv) return
    // Wait one frame so newly prepended BubbleRow mounts before smooth-scrolling into view
    window.requestAnimationFrame(() => {
      if (openIdRef.current !== targetConv) return
      setHighlightId(messageId)
      window.setTimeout(() => setHighlightId(current => current === messageId ? null : current), 2600)
    })
  }, [])

  /* a search hit that opened a NEW conversation jumps once server history is hydrated */
  useEffect(() => {
    const target = pendingJumpRef.current
    if (!target || !openId || loadingThread || threadServerLoadedRef.current !== openId) return
    pendingJumpRef.current = null
    void jumpToMessage(target)
  }, [openId, loadingThread, messages.length, jumpToMessage])

  /* unified global chat search: People & Groups (Priority 1) + Global Messages (Priority 2) */
  useEffect(() => {
    const raw = globalQuery.trim()
    const seq = ++searchSeqRef.current
    if (!raw) {
      setGlobalPeopleHits(null)
      setGlobalHits(null)
      setGlobalHasMore(false)
      setGlobalSearching(false)
      setGlobalError(null)
      return
    }

    // Fast instant local match for People & Groups so UI responds immediately
    const instantLocal = mergeUnifiedPeopleAndGroups(raw, conversationsRef.current, [])
    setGlobalPeopleHits(instantLocal)

    if (raw.length < 2) {
      setGlobalHits(null)
      setGlobalHasMore(false)
      setGlobalSearching(false)
      setGlobalError(null)
      return
    }

    setGlobalSearching(true)
    setGlobalError(null)
    const timer = window.setTimeout(() => {
      void Promise.all([
        db.searchMembers(raw, 15).catch(() => []),
        db.searchAllChats(raw, 25, 0),
      ])
        .then(([membersRows, msgRows]) => {
          if (searchSeqRef.current !== seq) return
          setGlobalPeopleHits(mergeUnifiedPeopleAndGroups(raw, conversationsRef.current, membersRows))
          setGlobalHits(msgRows)
          setGlobalHasMore(msgRows.length >= 25)
        })
        .catch(error => {
          if (searchSeqRef.current !== seq) return
          setGlobalError(db.friendlyMessage(error))
          setGlobalHits([])
          setGlobalHasMore(false)
        })
        .finally(() => {
          if (searchSeqRef.current === seq) setGlobalSearching(false)
        })
    }, 240)
    return () => window.clearTimeout(timer)
  }, [globalQuery])

  const loadMoreGlobalMessages = useCallback(async () => {
    const raw = globalQuery.trim()
    if (!raw || raw.length < 2 || globalLoadingMore || !globalHits) return
    const seq = searchSeqRef.current
    setGlobalLoadingMore(true)
    try {
      const nextRows = await db.searchAllChats(raw, 25, globalHits.length)
      if (searchSeqRef.current !== seq) return
      setGlobalHits(cur => {
        if (!cur) return nextRows
        const seen = new Set(cur.map(h => h.messageId))
        return [...cur, ...nextRows.filter(h => !seen.has(h.messageId))]
      })
      setGlobalHasMore(nextRows.length >= 25)
    } catch (error) {
      if (searchSeqRef.current === seq) setGlobalError(db.friendlyMessage(error))
    } finally {
      if (searchSeqRef.current === seq) setGlobalLoadingMore(false)
    }
  }, [globalQuery, globalLoadingMore, globalHits])

  const openUnifiedEntity = useCallback(async (hit: UnifiedSearchEntity) => {
    setGlobalQuery('')
    setGlobalPeopleHits(null)
    setGlobalHits(null)
    setGlobalHasMore(false)
    if (hit.entityType === 'group') {
      void openConversation(hit.existingConversation.id)
      return
    }
    if (hit.existingConversation) {
      void openConversation(hit.existingConversation.id)
      return
    }
    try {
      const convId = await db.openDm(hit.id)
      void loadConversations()
      void openConversation(convId)
    } catch (error) {
      setListError(db.friendlyMessage(error))
    }
  }, [openConversation, loadConversations])

  /* in-conversation search */
  const runThreadSearch = useCallback(async (overrideQuery?: string) => {
    if (!openId) return
    const q = (overrideQuery ?? searchQuery).trim()
    if (!q) {
      setSearchResults(null)
      setSearchActiveIdx(0)
      setSearchError(null)
      return
    }
    setSearchBusy(true)
    setSearchError(null)
    try {
      const hashtag = q.startsWith('#') ? q : ''
      const text = hashtag ? '' : q
      const rows = await db.searchChatMessages(openId, text, hashtag, null)
      setSearchResults(rows)
      setSearchActiveIdx(0)
    } catch (error) {
      setSearchError(db.friendlyMessage(error))
      setSearchResults(null)
    } finally {
      setSearchBusy(false)
    }
  }, [openId, searchQuery])

  useEffect(() => {
    if (!searchOpen || !openId) return
    const q = searchQuery.trim()
    if (!q) {
      setSearchResults(null)
      setSearchActiveIdx(0)
      setSearchError(null)
      return
    }
    if (q.length < 2) return
    const timer = window.setTimeout(() => {
      void runThreadSearch(q)
    }, 220)
    return () => window.clearTimeout(timer)
  }, [searchOpen, searchQuery, openId, runThreadSearch])

  const stepSearchMatch = useCallback((delta: -1 | 1) => {
    if (!searchResults || searchResults.length === 0) return
    tapHaptic(8)
    const nextIdx = (searchActiveIdx + delta + searchResults.length) % searchResults.length
    setSearchActiveIdx(nextIdx)
    const target = searchResults[nextIdx]
    if (target) void jumpToMessage(target.id)
  }, [searchResults, searchActiveIdx, jumpToMessage])

  const applyPrefs = useCallback(async (conversationId: string, action: db.ConversationPrefAction | 'mark_read') => {
    setListError(null)
    try {
      if (action === 'mark_read') {
        await db.markConversationRead(conversationId, identity?.id)
        setConversations(list => list.map(c => c.id === conversationId ? { ...c, unread: 0 } : c))
        return
      }
      await db.setConversationPrefs(conversationId, action)
      await loadConversations()
    } catch (error) {
      setListError(db.friendlyMessage(error))
    }
  }, [loadConversations, identity?.id])

  const loadOlder = useCallback(async () => {
    if (!openId || loadingOlder) return
    const oldest = messages[0]
    if (!oldest) return
    stickToBottomRef.current = false
    initialPinThreadRef.current = null
    setLoadingOlder(true)
    try {
      const cutoff = conversations.find(c => c.id === openId)?.clearedAt ?? null
      let older = await db.fetchChatMessages(openId, oldest.createdAt, 40)
      if (cutoff) {
        // "clear chat" hides my history at/before the cutoff — never page past it
        older = older.filter(m => m.createdAt > cutoff)
      }
      if (older.length) {
        older.forEach(m => seenIds.current.add(m.id))
        setMessages(list => [...older.filter(m => !list.some(l => l.id === m.id)), ...list])
        setHasOlder(older.length >= 40 && (!cutoff || older[older.length - 1].createdAt > cutoff))
      } else {
        setHasOlder(false)
      }
    } catch (error) {
      setThreadError(db.friendlyMessage(error))
    } finally {
      setLoadingOlder(false)
    }
  }, [openId, messages, loadingOlder, conversations])

  /* Instagram flows: send / edit / unsend */
  const saveEdit = useCallback(async () => {
    const body = draft.trim()
    if (!editing || !body || sending || !openId) return
    setSending(true)
    setThreadError(null)
    try {
      await db.editChatMessage(editing.id, body, openId)
      const at = new Date().toISOString()
      setMessages(list => list.map(item => {
        if (item.id !== editing.id) return item
        const next = { ...item, body, editedAt: at }
        realtimeTouchedRef.current.set(item.id, next)
        return next
      }))
      setEditing(null)
      setDraft('')
      scheduleRefresh()
    } catch (error) {
      setThreadError(db.friendlyMessage(error))
    } finally {
      setSending(false)
    }
  }, [draft, editing, sending, openId, scheduleRefresh])

  const unsendMessage = useCallback(async (messageId: string) => {
    setThreadError(null)
    try {
      await db.unsendChatMessage(messageId, openId ?? undefined)
      const at = new Date().toISOString()
      setMessages(list => list.map(item => {
        if (item.id !== messageId) return item
        const next = { ...item, body: '', deletedAt: at, attachments: [], reactions: {}, pinnedAt: null }
        realtimeTouchedRef.current.set(item.id, next)
        return next
      }))
      scheduleRefresh()
    } catch (error) {
      setThreadError(db.friendlyMessage(error))
    }
  }, [openId, scheduleRefresh])

  /* incoming chat requests */
  const respondRequest = useCallback(async (action: 'accept' | 'decline') => {
    if (!openId) return
    setThreadError(null)
    try {
      await db.respondChatRequest(openId, action)
      const rows = await db.fetchConversations()
      setConversations(rows)
      setPeek(rows.find(c => c.id === openId) ?? null)
    } catch (error) {
      setThreadError(db.friendlyMessage(error))
    }
  }, [openId])

  // state of the open thread (request handling)
  const active = openId ? conversations.find(c => c.id === openId) ?? peek : null
  const openSummary = active
  const openStatus: 'pending' | 'accepted' | 'declined' | 'unknown' = openSummary?.status ?? 'unknown'
  const openMine = openSummary?.iRequested ?? false
  /* the request banner lives INSIDE the glass composer overlay (never a flex
     sibling after .chat-scroll — the M5 overlay composer would paint over it
     and the Accept/Decline buttons would be unreachable, the exact bug this
     round fixes). The class lets CSS widen the timeline's bottom clearance. */
  const requestBannerOpen =
    (openStatus === 'pending' || openStatus === 'declined') && openSummary?.kind === 'dm'
  const myPendingUsed =
    openStatus === 'pending'
    && openMine
    && messages.some(message => message.senderId === identity?.id)

  /* Keep timeline bottom clearance locked to the real rendered composer height
     (reply bar, attachments, voice recorder, safe area inset) and keep pinned
     threads anchored to the newest bubble whenever heights settle. */
  useLayoutEffect(() => {
    if (!openId) return
    const pane = threadPaneRef.current
    const compose = composeBarRef.current
    const box = scrollRef.current
    const syncComposeHeight = () => {
      if (pane && compose) {
        pane.style.setProperty('--chat-compose-h', `${compose.offsetHeight}px`)
      }
      if (stickToBottomRef.current && !highlightId && !pendingJumpRef.current) {
        window.requestAnimationFrame(() => {
          if (stickToBottomRef.current && !highlightId && !pendingJumpRef.current) {
            snapScrollToBottom('auto')
          }
        })
      }
    }
    syncComposeHeight()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(syncComposeHeight)
    if (compose) ro.observe(compose)
    if (box) ro.observe(box)
    return () => ro.disconnect()
  }, [openId, replyTo, editing, pendingAttachments.length, recording, voicePreview, requestBannerOpen, highlightId, snapScrollToBottom])
  const sendBlocked =
    openStatus === 'unknown'
    || openStatus === 'declined'
    || (openStatus === 'pending' && !openMine)
    || myPendingUsed

  // Contact Seller prefills a contextual draft — never auto-sent
  useEffect(() => {
    if (initialDraft && !sendBlocked && !draft && pendingAttachments.length === 0) {
      setDraft(initialDraft)
      onDraftConsumed?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sendBlocked, initialDraft, draft])

  const uploadingRef = useRef<File | null>(null)

  const handleFiles = useCallback(async (files: FileList | File[], kind: 'media' | 'docs') => {
    const targetConv = openId
    if (!targetConv) return
    setThreadError(null)
    for (const file of Array.from(files)) {
      if (openIdRef.current !== targetConv) break
      if (pendingAttachments.length >= 4) { setThreadError('A message can carry at most 4 attachments.'); break }
      uploadingRef.current = file
      setUploadingName(file.name)
      try {
        const attachment = await db.uploadChatAttachment(targetConv, file)
        if (openIdRef.current !== targetConv) break
        setPendingAttachments(list => [...list, attachment])
      } catch (error) {
        if (openIdRef.current === targetConv) setThreadError(db.friendlyMessage(error))
      } finally {
        setUploadingName(null)
        uploadingRef.current = null
      }
    }
    void kind
  }, [openId, pendingAttachments.length])

  /** Direct camera capture -> upload & send immediately (+ optional caption & view-once). */
  const sendCapturedPhoto = useCallback(async (file: File, caption: string, viewOnce: boolean) => {
    const targetConv = openId
    if (!targetConv || !identity) return
    if (openStatus === 'unknown' || openStatus === 'declined' || (openStatus === 'pending' && !openMine) || myPendingUsed) {
      throw new Error('This conversation is closed for sending right now.')
    }
    setThreadError(null)
    setUploadingName(file.name)
    sendingRef.current = true
    setSending(true)
    try {
      const attachment = await db.uploadChatAttachment(targetConv, file, { viewOnce })
      if (openIdRef.current !== targetConv) return
      const sent = await db.sendChatMessage(targetConv, caption.trim(), identity.id, {
        parentId: replyTo?.id ?? null,
        attachments: [attachment],
      })
      if (openIdRef.current !== targetConv) return
      const withName = { ...sent, senderName: identity?.name ?? 'You' }
      realtimeTouchedRef.current.set(sent.id, withName)
      if (!seenIds.current.has(sent.id)) {
        seenIds.current.add(sent.id)
        setMessages(list => [...list, withName])
      }
      setReplyTo(null)
      setConversations(list => list.map(c => c.id === targetConv
        ? { ...c, lastPreview: lastPreviewFor(sent), lastSenderId: identity.id, lastAt: sent.createdAt, lastSeen: false }
        : c))
    } catch (error) {
      setThreadError(db.friendlyMessage(error))
      throw error
    } finally {
      setUploadingName(null)
      sendingRef.current = false
      setSending(false)
    }
  }, [openId, identity, openStatus, openMine, myPendingUsed, replyTo])

  const attachCapturedPhoto = useCallback(async (file: File, viewOnce: boolean) => {
    if (!openId) return
    setThreadError(null)
    if (pendingAttachments.length >= 4) { setThreadError('A message can carry at most 4 attachments.'); return }
    setUploadingName(file.name)
    try {
      const attachment = await db.uploadChatAttachment(openId, file, { viewOnce })
      setPendingAttachments(list => [...list, attachment])
    } catch (error) {
      setThreadError(db.friendlyMessage(error))
      throw error
    } finally {
      setUploadingName(null)
    }
  }, [openId, pendingAttachments.length])

  const openCameraForChat = useCallback(async () => {
    setAttachMenuOpen(false)
    if (hasNativeCamera()) {
      try {
        const cap = await openNativeCamera(peerName || 'Chat')
        if (!cap) return
        if (cap.attachOnly) {
          await attachCapturedPhoto(cap.file, cap.viewOnce)
        } else {
          await sendCapturedPhoto(cap.file, cap.caption, cap.viewOnce)
        }
        return
      } catch (err) {
        setThreadError(db.friendlyMessage(err))
        return
      }
    }
    setCameraOpen(true)
  }, [peerName, attachCapturedPhoto, sendCapturedPhoto])

  /* --------------------------------------------------------------- */
  /* voice note lifecycle: mic → recording → preview → upload/send     */
  /* every path (cancel, discard, switch, unmount) releases the mic    */
  /* --------------------------------------------------------------- */

  const stopMicStream = useCallback(() => {
    micStreamRef.current?.getTracks().forEach(track => track.stop())
    micStreamRef.current = null
  }, [])

  const clearVoiceTimer = useCallback(() => {
    if (voiceTimerRef.current) { window.clearInterval(voiceTimerRef.current); voiceTimerRef.current = null }
  }, [])

  /** tear down a recording without keeping anything (discard / cancel) */
  const discardRecording = useCallback(() => {
    const recorder = recorderRef.current
    recorderRef.current = null
    voiceChunksRef.current = []
    clearVoiceTimer()
    stopMicStream()
    if (recorder && recorder.state !== 'inactive') { recorder.onstop = null; recorder.stop() }
    voiceHoldSessionRef.current.active = false
    voiceHoldSessionRef.current.locked = false
    voiceHoldSessionRef.current.cancelled = true
    setRecording(false)
    setVoiceLocked(false)
    setVoiceDrag({ dx: 0, dy: 0 })
    setVoiceSeconds(0)
    voiceSecondsRef.current = 0
  }, [clearVoiceTimer, stopMicStream])

  /** drop the preview player (blob URL revoked) */
  const discardPreview = useCallback(() => {
    setVoicePreview(current => {
      if (current) URL.revokeObjectURL(current.url)
      return null
    })
    voicePreviewRef.current = null
  }, [])

  const uploadAndSendVoiceClip = useCallback(async (
    blob: Blob,
    seconds: number,
    mime: string,
    preserveOnError: boolean,
  ) => {
    const open = openId
    const identity0 = identity
    if (!open || voiceBusyRef.current || sendingRef.current || !identity0) return false
    if (openStatus === 'unknown' || openStatus === 'declined' || (openStatus === 'pending' && !openMine)) return false
    if (seconds < 1 || blob.size < 1024) {
      setVoiceError('Hold the mic button for at least 1 second to record.')
      return false
    }
    voiceBusyRef.current = true
    setVoiceBusy(true)
    setVoiceError(null)
    try {
      const base = mime.includes('mp4') ? 'm4a' : mime.includes('ogg') ? 'ogg' : 'webm'
      const file = new File(
        [blob],
        `voice-note-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${base}`,
        { type: mime },
      )
      const attachment = await db.uploadChatAttachment(open, file)
      if (!mountedRef.current || openIdRef.current !== open) return false
      const sent = await db.sendChatMessage(open, '', identity0.id, {
        parentId: replyTo?.id ?? null,
        attachments: [attachment],
      })
      if (!mountedRef.current) return false
      const withName = { ...sent, senderName: identity0?.name ?? 'You' }
      realtimeTouchedRef.current.set(sent.id, withName)
      if (openIdRef.current === open && !seenIds.current.has(sent.id)) {
        seenIds.current.add(sent.id)
        setMessages(list => [...list, withName])
      }
      setReplyTo(null)
      setConversations(list => list.map(c => c.id === open
        ? { ...c, lastPreview: `Sent a ${mime.startsWith('audio/mp4') ? 'voice message' : 'voice note'}`, lastSenderId: identity0.id, lastAt: sent.createdAt, lastSeen: false }
        : c))
      discardPreview()
      return true
    } catch (error) {
      if (preserveOnError && !voicePreviewRef.current) {
        const preview = { url: URL.createObjectURL(blob), blob, seconds, mime }
        voicePreviewRef.current = preview
        setVoicePreview(preview)
      }
      setVoiceError(db.friendlyMessage(error))
      return false
    } finally {
      voiceBusyRef.current = false
      setVoiceBusy(false)
    }
  }, [openId, identity, openStatus, openMine, replyTo?.id, discardPreview])

  const startRecording = useCallback(async (fromHoldGesture = false) => {
    setVoiceError(null)
    setVoicePermDenied(false)
    if (recording || voicePreview || voiceBusy || !identity) return
    if (!(navigator.mediaDevices && window.MediaRecorder)) {
      setVoiceError('This device browser cannot record audio.')
      return
    }
    const reqStartedAt = Date.now()
    try {
      let stream: MediaStream
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        })
      } catch (constraintErr) {
        const name = (constraintErr as DOMException)?.name
        if (name === 'OverconstrainedError' || name === 'NotReadableError') {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true })
        } else {
          throw constraintErr
        }
      }
      if (!mountedRef.current || openIdRef.current === null) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      if (fromHoldGesture && voiceHoldSessionRef.current.cancelled) {
        stream.getTracks().forEach(track => track.stop())
        if (Date.now() - reqStartedAt > 650) {
          setVoiceError(null)
          setThreadNotice('Microphone enabled — hold the mic button to record.')
          if (threadNoticeTimerRef.current) window.clearTimeout(threadNoticeTimerRef.current)
          threadNoticeTimerRef.current = window.setTimeout(() => {
            threadNoticeTimerRef.current = null
            setThreadNotice(null)
          }, 2200)
        }
        return
      }
      micStreamRef.current = stream
      // pick the first codec this browser actually supports (Safari ships mp4/aac,
      // Chrome + Firefox ship webm/opus); never assume one works everywhere
      const Ctor = window.MediaRecorder
      const mime = Ctor.isTypeSupported
        ? (['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'] as const).find(guess => Ctor.isTypeSupported(guess))
        : undefined
      const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined)
      voiceChunksRef.current = []
      recorder.ondataavailable = event => {
        if (event.data && event.data.size > 0) voiceChunksRef.current.push(event.data)
      }
      recorderRef.current = recorder
      recorder.start(250)
      if (recorder.state === 'inactive') {
        throw new Error('The recorder refused to start — try again.')
      }
      setRecording(true)
      setVoiceLocked(!fromHoldGesture || voiceHoldSessionRef.current.locked)
      voiceSecondsRef.current = 0
      setVoiceSeconds(0)
      clearVoiceTimer()
      voiceTimerRef.current = window.setInterval(() => {
        voiceSecondsRef.current += 1
        setVoiceSeconds(voiceSecondsRef.current)
      }, 1000)
    } catch (error) {
      stopMicStream()
      voiceHoldSessionRef.current.active = false
      voiceHoldSessionRef.current.locked = false
      setRecording(false)
      setVoiceLocked(false)
      setVoiceDrag({ dx: 0, dy: 0 })
      const code = (error as DOMException)?.name
      const denied = code === 'NotAllowedError' || code === 'PermissionDeniedError' || code === 'SecurityError'
      setVoicePermDenied(denied)
      setVoiceError(
        code === 'NotFoundError'
          ? 'No microphone was found — plug one in to record.'
          : denied
            ? 'Microphone access is turned off for CAMPUS.'
            : 'Could not start microphone — close any other recorder and try again.',
      )
    }
  }, [identity, recording, voicePreview, voiceBusy, clearVoiceTimer, stopMicStream])

  /** stop recording -> either send directly (release-to-send) or open scrubbable preview */
  const stopRecording = useCallback((autoSend = false) => {
    const recorder = recorderRef.current
    if (!recorder || recorder.state === 'inactive') {
      // Wait for getUserMedia in flight -> mark cancelled if accidental short release
      if (voiceHoldSessionRef.current.active) {
        voiceHoldSessionRef.current.cancelled = true
      }
      discardRecording()
      return
    }
    const seconds = voiceSecondsRef.current
    recorder.onstop = () => {
      recorder.onstop = null
      const type = recorder.mimeType ?? 'audio/webm'
      const blob = new Blob(voiceChunksRef.current, { type })
      voiceChunksRef.current = []
      recorderRef.current = null
      clearVoiceTimer()
      stopMicStream()
      voiceHoldSessionRef.current.active = false
      voiceHoldSessionRef.current.locked = false
      setRecording(false)
      setVoiceLocked(false)
      setVoiceDrag({ dx: 0, dy: 0 })
      setVoiceSeconds(0)
      voiceSecondsRef.current = 0
      if (blob.size < 1024) {
        setVoiceError('Hold the mic button and speak for a moment to record.')
        return
      }
      const cleanMime = type.split(';')[0]
      if (autoSend) {
        void uploadAndSendVoiceClip(blob, Math.max(1, seconds), cleanMime, true)
        return
      }
      const preview = { url: URL.createObjectURL(blob), blob, seconds: Math.max(1, seconds), mime: cleanMime }
      voicePreviewRef.current = preview
      setVoicePreview(preview)
    }
    recorder.stop()
  }, [clearVoiceTimer, discardRecording, stopMicStream, uploadAndSendVoiceClip])

  /** recording hits the honest cap — stop into preview, never truncate silently */
  useEffect(() => {
    if (recording && voiceSeconds >= MAX_VOICE_SECONDS) stopRecording(false)
  }, [recording, voiceSeconds, stopRecording])

  const sendVoicePreview = useCallback(async () => {
    const preview = voicePreviewRef.current
    if (!preview) return
    await uploadAndSendVoiceClip(preview.blob, preview.seconds, preview.mime, false)
  }, [uploadAndSendVoiceClip])

  const handleMicPointerDown = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button > 0 || sendBlocked || uploadingName !== null || recording || voicePreview || voiceBusy) return
    event.preventDefault()
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* ignore */ }
    tapHaptic(12)
    voiceHoldSessionRef.current = {
      active: true,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startAt: Date.now(),
      locked: false,
      cancelled: false,
      cancelHapticFired: false,
    }
    setVoiceDrag({ dx: 0, dy: 0 })
    setVoiceLocked(false)
    void startRecording(true)
  }, [sendBlocked, uploadingName, recording, voicePreview, voiceBusy, startRecording])

  const handleMicPointerMove = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
    const s = voiceHoldSessionRef.current
    if (!s.active || s.locked || s.cancelled || s.pointerId !== event.pointerId) return
    const rawDx = event.clientX - s.startX
    const rawDy = event.clientY - s.startY
    const dx = Math.min(0, Math.max(-132, rawDx))
    const dy = Math.min(0, Math.max(-92, rawDy))

    const horizontal = Math.abs(dx) > Math.abs(dy) * 1.15
    const nextDx = horizontal ? dx : 0
    const nextDy = !horizontal && dy < -10 ? dy : 0

    if (nextDy <= -60) {
      s.locked = true
      setVoiceLocked(true)
      setVoiceDrag({ dx: 0, dy: 0 })
      hapticCue('lock')
      return
    }
    if (nextDx <= -84) {
      if (!s.cancelHapticFired) {
        s.cancelHapticFired = true
        hapticCue('cancel')
      }
      s.cancelled = true
      s.active = false
      discardRecording()
      return
    }
    setVoiceDrag({ dx: nextDx, dy: nextDy })
  }, [discardRecording])

  const finishMicPointer = useCallback((event: React.PointerEvent<HTMLButtonElement>, cancelledByOs: boolean) => {
    const s = voiceHoldSessionRef.current
    if (!s.active || s.pointerId !== event.pointerId) return
    s.active = false
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch { /* ignore */ }

    if (s.cancelled || cancelledByOs) {
      discardRecording()
      return
    }
    if (s.locked) {
      setVoiceDrag({ dx: 0, dy: 0 })
      return
    }
    const elapsed = Date.now() - s.startAt
    if (elapsed < 420) {
      s.cancelled = true
      discardRecording()
      setVoiceError('Hold the mic to record · release to send · slide up to lock.')
      return
    }
    hapticCue('confirm')
    stopRecording(true)
  }, [discardRecording, stopRecording])

  /* switch conversations / unmount: release the microphone and drop previews */
  const voiceTeardownRef = useRef<() => void>(() => {})
  voiceTeardownRef.current = () => {
    discardRecording()
    discardPreview()
    setVoiceBusy(false)
    voiceBusyRef.current = false
  }
  useEffect(() => () => voiceTeardownRef.current(), [openId])

  const showThreadNotice = useCallback((notice: string) => {
    setThreadNotice(notice)
    if (threadNoticeTimerRef.current) window.clearTimeout(threadNoticeTimerRef.current)
    threadNoticeTimerRef.current = window.setTimeout(() => {
      threadNoticeTimerRef.current = null
      setThreadNotice(null)
    }, 1900)
  }, [])

  const focusComposerSoon = useCallback(() => {
    window.requestAnimationFrame(() => {
      composerInputRef.current?.focus()
    })
  }, [])

  /* inline attach menu uses useMenuDismiss; portaled context menus own their
     viewport backdrops + Escape key without competing document pointerdown listeners */
  useMenuDismiss(
    attachMenuOpen,
    () => setAttachMenuOpen(false),
    () => [attachMenuRootRef.current],
  )
  useEscapeKey(
    Boolean(listMenuState || msgMenuState || threadMenuAnchor),
    () => {
      setListMenuState(null)
      setMsgMenuState(null)
      setThreadMenuAnchor(null)
    },
  )

  useLayoutEffect(() => {
    if (!threadMenuAnchor) {
      setThreadMenuPos(null)
      return
    }
    const vw = typeof window !== 'undefined' ? window.innerWidth : 390
    const vh = typeof window !== 'undefined'
      ? (window.visualViewport?.height ?? window.innerHeight)
      : 844
    const headBottom = threadHeadRef.current?.getBoundingClientRect().bottom ?? 58
    const measured = threadMenuRef.current?.getBoundingClientRect()
    const menuWidth = measured?.width && measured.width > 0 ? measured.width : 224
    const menuHeight = measured?.height && measured.height > 0 ? measured.height : 300
    const next = computeContextMenuPosition({
      anchor: threadMenuAnchor,
      menuWidth,
      menuHeight,
      viewportWidth: vw,
      viewportHeight: vh,
      topSafeBoundary: Math.max(headBottom + 4, 58),
      bottomSafeBoundary: kbOpen ? 10 : 18,
      preferRight: true,
      preferAbove: false,
    })
    setThreadMenuPos(cur =>
      cur && cur.left === next.left && cur.top === next.top && cur.originY === next.originY
        ? cur
        : next,
    )
  }, [threadMenuAnchor, kbOpen])

  /* Dynamic viewport positioning for the conversation contextual menu — guarantees
     the popup never slips under headers, search bar, filters, keyboard, or bottom nav */
  useLayoutEffect(() => {
    if (!listMenuState) {
      setListMenuPos(null)
      return
    }
    const vw = typeof window !== 'undefined' ? window.innerWidth : 390
    const vh = typeof window !== 'undefined'
      ? (window.visualViewport?.height ?? window.innerHeight)
      : 844
    const filtersRect = listFiltersRef.current?.getBoundingClientRect()
    const stickyRect = stickyChromeRef.current?.getBoundingClientRect()
    const shell = listPaneRef.current?.closest('.app-shell')
    const filtersTucked = Boolean(shell?.classList.contains('chats-filters-away') || shell?.classList.contains('chrome-away'))
    const filtersBottom = filtersRect && !filtersTucked && filtersRect.bottom > 0 ? filtersRect.bottom : 0
    const stickyBottom = stickyRect && stickyRect.bottom > 0 ? stickyRect.bottom : 0
    const isNarrow = vw <= 650
    const mobileHeaderRect = isNarrow ? document.querySelector('.mobile-header')?.getBoundingClientRect() : null
    const mobileHeaderBottom = mobileHeaderRect && mobileHeaderRect.bottom > 0 ? mobileHeaderRect.bottom : 0
    const desktopFloor = isNarrow ? 14 : 64
    const safeTopBoundary = Math.max(filtersBottom + 6, stickyBottom + 6, mobileHeaderBottom + 6, desktopFloor)
    const bottomNavVisible = isNarrow && !kbOpen && !mobileThread
    const navRect = bottomNavVisible
      ? document.querySelector('.mobile-bottom-nav')?.getBoundingClientRect()
      : null
    const safeBottomBoundary = kbOpen
      ? 10
      : bottomNavVisible
        ? Math.max(88, navRect && navRect.top > 0 && navRect.top < vh ? Math.ceil(vh - navRect.top + 10) : 88)
        : 14
    const measured = listMenuRef.current?.getBoundingClientRect()
    const menuWidth = measured?.width && measured.width > 0 ? measured.width : 216
    const menuHeight = measured?.height && measured.height > 0 ? measured.height : 280
    const next = computeContextMenuPosition({
      anchor: listMenuState.anchorRect,
      menuWidth,
      menuHeight,
      viewportWidth: vw,
      viewportHeight: vh,
      topSafeBoundary: safeTopBoundary,
      bottomSafeBoundary: safeBottomBoundary,
      preferRight: true,
      preferAbove: false,
    })
    setListMenuPos(cur =>
      cur && cur.left === next.left && cur.top === next.top && cur.originY === next.originY
        ? cur
        : next,
    )
  }, [listMenuState, kbOpen, mobileThread])

  /* Dynamic viewport positioning for the portaled message context menu / reaction picker */
  useLayoutEffect(() => {
    if (!msgMenuState) {
      setMsgMenuPos(null)
      return
    }
    const vw = typeof window !== 'undefined' ? window.innerWidth : 390
    const vh = typeof window !== 'undefined'
      ? (window.visualViewport?.height ?? window.innerHeight)
      : 844
    const headBottom = threadHeadRef.current?.getBoundingClientRect().bottom ?? 58
    const composeRect = composeBarRef.current?.getBoundingClientRect()
    const safeTopBoundary = Math.max(headBottom + 6, 58)
    const safeBottomBoundary = composeRect && composeRect.top > safeTopBoundary
      ? Math.max(12, Math.ceil(vh - composeRect.top + 8))
      : kbOpen ? 10 : 16
    const measured = msgMenuRef.current?.getBoundingClientRect()
    const fallbackWidth = msgMenuState.mode === 'picker' ? 284 : 186
    const fallbackHeight = msgMenuState.mode === 'picker' ? 52 : 240
    const menuWidth = measured?.width && measured.width > 0 ? measured.width : fallbackWidth
    const menuHeight = measured?.height && measured.height > 0 ? measured.height : fallbackHeight
    const next = computeContextMenuPosition({
      anchor: msgMenuState.anchorRect,
      menuWidth,
      menuHeight,
      viewportWidth: vw,
      viewportHeight: vh,
      topSafeBoundary: safeTopBoundary,
      bottomSafeBoundary: safeBottomBoundary,
      preferRight: msgMenuState.mine,
      preferAbove: true,
    })
    setMsgMenuPos(cur =>
      cur && cur.left === next.left && cur.top === next.top && cur.originY === next.originY
        ? cur
        : next,
    )
  }, [msgMenuState, kbOpen, searchOpen, editing, replyTo])

  const openListContextMenu = useCallback((
    conversationId: string,
    anchorEl: HTMLElement | null,
    mode: 'open' | 'toggle' = 'open',
  ) => {
    if (!anchorEl) return
    const rect = anchorEl.getBoundingClientRect()
    setAttachMenuOpen(false)
    setMsgMenuState(null)
    setListMenuState(cur => {
      if (mode === 'toggle' && cur?.conversationId === conversationId) return null
      listMenuOpenedAtRef.current = Date.now()
      return {
        conversationId,
        anchorRect: {
          top: rect.top,
          bottom: rect.bottom,
          left: rect.left,
          right: rect.right,
        },
      }
    })
  }, [])

  const openMsgContextMenu = useCallback((
    messageId: string,
    anchorEl: HTMLElement | null,
    mine: boolean,
    mode: 'open' | 'toggle' = 'open',
  ) => {
    if (!anchorEl) return
    const rect = anchorEl.getBoundingClientRect()
    setAttachMenuOpen(false)
    setListMenuState(null)
    setMsgMenuState(cur => {
      if (mode === 'toggle' && cur?.messageId === messageId && cur.mode === 'actions') return null
      msgMenuOpenedAtRef.current = Date.now()
      return {
        messageId,
        mode: 'actions',
        mine,
        anchorRect: {
          top: rect.top,
          bottom: rect.bottom,
          left: rect.left,
          right: rect.right,
        },
      }
    })
  }, [])

  const openMsgPicker = useCallback((messageId: string) => {
    msgMenuOpenedAtRef.current = Date.now()
    setAttachMenuOpen(false)
    setListMenuState(null)
    setMsgMenuState(cur => {
      if (cur && cur.messageId === messageId) {
        return cur.mode === 'picker' ? null : { ...cur, mode: 'picker' }
      }
      return null
    })
  }, [])

  const startRowLongPress = useCallback((conversationId: string, event: React.TouchEvent<HTMLButtonElement>) => {
    if (event.touches.length > 1) return
    const touch = event.touches[0]
    const targetEl = event.currentTarget
    if (!touch) return
    suppressRowClickIdRef.current = null
    if (suppressRowClickTimerRef.current) {
      window.clearTimeout(suppressRowClickTimerRef.current)
      suppressRowClickTimerRef.current = null
    }
    if (rowLongPressRef.current.timer) {
      window.clearTimeout(rowLongPressRef.current.timer)
    }
    setPressingRowId(conversationId)
    rowLongPressRef.current = {
      timer: window.setTimeout(() => {
        if (rowLongPressRef.current.id === conversationId && !rowLongPressRef.current.moved) {
          rowLongPressRef.current.triggered = true
          suppressRowClickIdRef.current = conversationId
          if (suppressRowClickTimerRef.current) window.clearTimeout(suppressRowClickTimerRef.current)
          suppressRowClickTimerRef.current = window.setTimeout(() => {
            suppressRowClickIdRef.current = null
            suppressRowClickTimerRef.current = null
          }, 900)
          tapHaptic(14)
          setPressingRowId(null)
          openListContextMenu(conversationId, targetEl, 'open')
        }
      }, 430),
      id: conversationId,
      x: touch.clientX,
      y: touch.clientY,
      moved: false,
      triggered: false,
    }
  }, [openListContextMenu])

  const moveRowLongPress = useCallback((event: React.TouchEvent<HTMLButtonElement>) => {
    const state = rowLongPressRef.current
    if (!state.timer || state.moved) return
    const touch = event.touches[0]
    if (!touch) return
    if (Math.hypot(touch.clientX - state.x, touch.clientY - state.y) > 10) {
      state.moved = true
      window.clearTimeout(state.timer)
      state.timer = null
      setPressingRowId(null)
    }
  }, [])

  const cancelRowLongPress = useCallback(() => {
    if (rowLongPressRef.current.timer) {
      window.clearTimeout(rowLongPressRef.current.timer)
      rowLongPressRef.current.timer = null
    }
    if (rowLongPressRef.current.triggered && rowLongPressRef.current.id) {
      suppressRowClickIdRef.current = rowLongPressRef.current.id
      if (suppressRowClickTimerRef.current) window.clearTimeout(suppressRowClickTimerRef.current)
      suppressRowClickTimerRef.current = window.setTimeout(() => {
        suppressRowClickIdRef.current = null
        suppressRowClickTimerRef.current = null
      }, 500)
    }
    rowLongPressRef.current.id = null
    rowLongPressRef.current.triggered = false
    setPressingRowId(null)
  }, [])

  useEffect(() => () => cancelRowLongPress(), [cancelRowLongPress])

  /* actual scrolling dismisses transient menus and cancels pending long-presses,
     while ignoring WebView layout-jitter scroll events right at open time */
  useEffect(() => {
    if (!attachMenuOpen && !listMenuState && !msgMenuState) return
    const onScroll = (event: Event) => {
      cancelRowLongPress()
      const target = event.target
      const mainScroller = chatListScrollRef.current?.closest('.main-column') ?? null
      const isChatScroller =
        target === inboxScrollRef.current
        || target === chatListScrollRef.current
        || target === mainScroller
        || target === scrollRef.current
        || target === document
      if (!isChatScroller) return
      const openedAt = Math.max(listMenuOpenedAtRef.current, msgMenuOpenedAtRef.current)
      if (Date.now() - openedAt < 240) return
      setAttachMenuOpen(false)
      setListMenuState(null)
      setMsgMenuState(null)
    }
    const onViewportChange = () => {
      const nextH = window.visualViewport?.height ?? window.innerHeight
      const delta = Math.abs(nextH - lastVvHeightRef.current)
      lastVvHeightRef.current = nextH
      const openedAt = Math.max(listMenuOpenedAtRef.current, msgMenuOpenedAtRef.current)
      if (Date.now() - openedAt < 240 || delta < 24) return
      setAttachMenuOpen(false)
      setListMenuState(null)
      setMsgMenuState(null)
    }
    document.addEventListener('scroll', onScroll, { capture: true, passive: true })
    window.addEventListener('resize', onViewportChange)
    window.visualViewport?.addEventListener('resize', onViewportChange)
    return () => {
      document.removeEventListener('scroll', onScroll, { capture: true } as EventListenerOptions)
      window.removeEventListener('resize', onViewportChange)
      window.visualViewport?.removeEventListener('resize', onViewportChange)
    }
  }, [attachMenuOpen, listMenuState, msgMenuState, cancelRowLongPress])

  /* Escape closes the topmost modal overlay (transient menus have their own) */
  useEffect(() => {
    if (!confirmAsk && !reportTarget && !forwardFor && !detailsOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      if (confirmAsk) setConfirmAsk(null)
      else if (reportTarget) setReportTarget(null)
      else if (forwardFor) setForwardFor(null)
      else if (detailsOpen) setDetailsOpen(false)
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [confirmAsk, reportTarget, forwardFor, detailsOpen])

  /* content sharing happens FROM the content (Reels, feed, detail pages)
     through the app-level share sheet — the composer never browses content */
  const send = useCallback(async () => {
    if (!openId || sendingRef.current || !identity) return
    stopTyping()
    if (editing) { void saveEdit(); return }
    if (openStatus === 'unknown' || openStatus === 'declined' || (openStatus === 'pending' && !openMine) || myPendingUsed) return
    const note = draft.trim()
    if (!note && pendingAttachments.length === 0) return
    // synchronous guard: a rapid second tap in the same tick must not
    // queue a second identical message while the first one is in flight
    sendingRef.current = true
    setSending(true)
    setThreadError(null)
    try {
      const sent = await db.sendChatMessage(openId, note, identity.id, {
        parentId: replyTo?.id ?? null,
        attachments: pendingAttachments.length ? pendingAttachments : undefined,
      })
      const withName = { ...sent, senderName: identity?.name ?? 'You' }
      realtimeTouchedRef.current.set(sent.id, withName)
      if (!seenIds.current.has(sent.id)) {
        seenIds.current.add(sent.id)
        setMessages(list => [...list, withName])
      }
      setDraft('')
      setPendingAttachments([])
      setReplyTo(null)
      setConversations(list => list.map(c => c.id === openId
        ? { ...c, lastPreview: lastPreviewFor(sent), lastSenderId: identity.id, lastAt: sent.createdAt, lastSeen: false }
        : c))
    } catch (error) {
      setThreadError(db.friendlyMessage(error))
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }, [draft, openId, openStatus, openMine, myPendingUsed, editing, saveEdit, identity, replyTo, pendingAttachments, stopTyping])

  const react = useCallback(async (message: ChatMessage, emoji: string) => {
    try {
      const nextReactions = await db.toggleChatReaction(message.id, emoji, openId ?? undefined)
      setMessages(list => list.map(item => {
        if (item.id !== message.id) return item
        const next = { ...item, reactions: nextReactions }
        realtimeTouchedRef.current.set(item.id, next)
        return next
      }))
    } catch (error) {
      setThreadError(db.friendlyMessage(error))
    }
  }, [openId])

  const forwardTo = useCallback(async (message: ChatMessage, targets: string[], note = '') => {
    if (!targets.length) return
    if (message.attachments.some(a => a.viewOnce || a.view_once)) {
      setForwardFor(null)
      setThreadError('View-once media cannot be forwarded.')
      return
    }
    setForwardBusy(true)
    const cleanNote = note.trim()
    const names = new Map(targets.map(id => [id, conversations.find(c => c.id === id)?.peerName ?? 'a chat']))
    const errors: string[] = []
    for (const targetId of targets) {
      try {
        if (message.attachments.length > 0) {
          const copied = await db.copyChatAttachments(message.attachments, targetId)
          await db.forwardChatMessage(message.id, targetId, copied)
        } else {
          await db.forwardChatMessage(message.id, targetId)
        }
        if (cleanNote && identity) {
          await db.sendChatMessage(targetId, cleanNote, identity.id)
        }
      } catch (error) {
        errors.push(`${names.get(targetId)}: ${db.friendlyMessage(error)}`)
      }
    }
    setForwardBusy(false)
    if (errors.length) {
      setThreadError(`Not forwarded — ${errors.join(' · ')}`)
    } else {
      setForwardFor(null)
      setListNotice(`Forwarded to ${targets.length} ${targets.length === 1 ? 'chat' : 'chats'}.`)
    }
  }, [conversations, identity])

  /* group management */
  const addGroupMember = useCallback(async () => {
    if (!identity) return
    const raw = db.normalizeUsername(groupHandle)
    if (!raw) return
    setGroupError(null)
    try {
      const id = await db.findProfileIdByUsername(raw)
      if (!id) { setGroupError(`No member found as @${raw}.`); return }
      if (groupMembers.some(member => member.id === id)) { setGroupError(`@${raw} is already in the group.`); return }
      if (id === identity.id) { setGroupError('You are the group creator — you join automatically.'); return }
      const profile = await db.fetchProfile(id)
      setGroupMembers(list => [...list, {
        id,
        name: (profile?.display_name?.trim()) || (profile?.username ? `@${profile.username}` : `@${raw}`),
      }])
      setGroupHandle('')
    } catch (error) {
      setGroupError(db.friendlyMessage(error))
    }
  }, [groupHandle, groupMembers, identity])

  const createGroup = useCallback(async () => {
    const title = groupTitle.trim()
    if (!title) { setGroupError('Name your group first.'); return }
    setGroupBusy(true)
    setGroupError(null)
    try {
      const conversationId = await db.createGroup(title, groupMembers.map(member => member.id))
      setGroupPanel(false)
      setGroupTitle('')
      setGroupHandle('')
      setGroupMembers([])
      await loadConversations()
      void openConversation(conversationId)
    } catch (error) {
      setGroupError(db.friendlyMessage(error))
    } finally {
      setGroupBusy(false)
    }
  }, [groupTitle, groupMembers, loadConversations, openConversation])

  const loadMembers = useCallback(async (conversationId: string) => {
    setMembersLoading(true)
    setDetailsError(null)
    try {
      setMembers(await db.fetchConversationMembers(conversationId))
    } catch (error) {
      setDetailsError(db.friendlyMessage(error))
    } finally {
      setMembersLoading(false)
    }
  }, [])

  const addMemberToOpenGroup = useCallback(async () => {
    if (!openId) return
    const raw = db.normalizeUsername(addHandle)
    if (!raw) return
    setAddBusy(true)
    setDetailsError(null)
    try {
      const id = await db.findProfileIdByUsername(raw)
      if (!id) { setDetailsError(`No member found as @${raw}.`); return }
      const added = await db.addGroupMembers(openId, [id])
      if (!added) { setDetailsError(`@${raw} is already in this group.`) }
      setAddHandle('')
      await loadMembers(openId)
      void loadConversations()
    } catch (error) {
      setDetailsError(db.friendlyMessage(error))
    } finally {
      setAddBusy(false)
    }
  }, [openId, addHandle, loadMembers, loadConversations])

  const removeMemberFromOpenGroup = useCallback(async (userId: string) => {
    if (!openId) return
    setDetailsError(null)
    try {
      await db.removeGroupMember(openId, userId)
      await loadMembers(openId)
    } catch (error) {
      setDetailsError(db.friendlyMessage(error))
    }
  }, [openId, loadMembers])

  const leaveOpenGroup = useCallback(async () => {
    if (!openId) return
    setDetailsError(null)
    try {
      await db.leaveGroup(openId)
      threadHydratedRef.current = null
      seenIds.current.clear()
      realtimeTouchedRef.current.clear()
      setMessages([])
      setDetailsOpen(false)
      setOpenId(null)
      setMobileThread(false)
      await loadConversations()
    } catch (error) {
      setDetailsError(db.friendlyMessage(error))
    }
  }, [openId, loadConversations])

  const renameOpenGroup = useCallback(async () => {
    if (!openId || !renameValue.trim()) return
    setDetailsError(null)
    try {
      const title = await db.renameGroup(openId, renameValue.trim())
      setRenaming(false)
      if (title) { setPeerName(title); void loadConversations() }
    } catch (error) {
      setDetailsError(db.friendlyMessage(error))
    }
  }, [openId, renameValue, loadConversations])

  const patchConversationState = useCallback((conversationId: string, patch: Partial<ChatSummary>) => {
    setConversations(list => list.map(c => c.id === conversationId ? { ...c, ...patch } : c))
    setPeek(prev => prev && prev.id === conversationId ? { ...prev, ...patch } : prev)
  }, [])

  const applySharedAppearance = useCallback(async (options: {
    theme?: ChatThemeId
    wallpaper?: ChatWallpaperId
    file?: File
    reset?: boolean
  }) => {
    if (!openId) return
    setDetailsError(null)
    setAppearanceBusy(true)
    try {
      let wallpaperPath: string | null = null
      if (options.wallpaper === 'custom' && options.file) {
        const uploaded = await db.uploadChatAttachment(openId, options.file)
        wallpaperPath = uploaded.path
        const signedMap = await db.chatAttachmentUrls([uploaded.path]).catch(
          (): Record<string, string> => ({}),
        )
        if (signedMap[uploaded.path]) {
          setWallpaperUrlMap(prev => ({ ...prev, ...signedMap }))
        }
      }
      const next = await db.setConversationAppearance(openId, {
        theme: options.theme,
        wallpaper: options.wallpaper,
        wallpaperPath,
        reset: options.reset,
      })
      patchConversationState(openId, {
        chatTheme: next.chatTheme,
        chatWallpaper: next.chatWallpaper,
        chatWallpaperPath: next.chatWallpaperPath,
      })
      if (next.systemMessageId) {
        await syncOpenThread(openId)
      }
    } catch (error) {
      setDetailsError(db.friendlyMessage(error))
    } finally {
      setAppearanceBusy(false)
    }
  }, [openId, patchConversationState, syncOpenThread])

  const savePeerNickname = useCallback(async (nextNick: string) => {
    if (!openId) return
    setDetailsError(null)
    try {
      const saved = await db.setConversationNickname(openId, nextNick)
      patchConversationState(openId, { peerNickname: saved })
      showThreadNotice(saved ? 'Nickname saved to your account' : 'Nickname cleared')
    } catch (error) {
      const msg = db.friendlyMessage(error)
      setDetailsError(msg)
      throw new Error(msg)
    }
  }, [openId, patchConversationState, showThreadNotice])

  const callCtx = useOptionalCall()
  const startCallRef = useRef<(() => void) | null>(null)

  /* shared-card navigation: real deep links already exist in the app shell */
  const openSharedCard = useCallback((message: ChatMessage) => {
    if (!message.sharedKind || !message.sharedId) return
    if (message.sharedKind === 'call_log') {
      startCallRef.current?.()
      return
    }
    if (message.sharedKind === 'profile') {
      if (onOpenProfile) onOpenProfile(message.sharedId)
      return
    }
    const hash = message.sharedKind === 'td_invite' && message.sharedAvailable
      ? `#game/td-invite/${message.sharedId}`
      : message.sharedKind === 'listing' && message.sharedSlug ? `#m/${message.sharedSlug}`
      : message.sharedKind === 'event' && message.sharedSlug ? `#e/${message.sharedSlug}`
      : message.sharedKind === 'reel' || message.sharedKind === 'post' ? `#p/${message.sharedId}`
      : null
    if (hash) {
      if (window.location.hash === hash) {
        window.dispatchEvent(new HashChangeEvent('hashchange'))
      } else {
        window.location.hash = hash
      }
    }
  }, [onOpenProfile])

  /* ---- inbox filters + search -------------------------------------------- */

  const visibleConversations = conversations.filter(c => {
    if (filter === 'archived') return c.archived
    if (c.archived) return false
    if (filter === 'unread') return c.unread > 0
    if (filter === 'groups') return c.kind === 'group'
    return true
  })

  const searchActive = globalQuery.trim().length > 0
  const inboxChromeLocked = Boolean(!mobileThread && (searchActive || searchFocused || groupPanel || listMenuState))

  useEffect(() => {
    onInboxChromeLockChange?.(inboxChromeLocked)
    return () => onInboxChromeLockChange?.(false)
  }, [inboxChromeLocked, onInboxChromeLockChange])

  const totalUnread = conversations.reduce((sum, c) => sum + (c.archived ? 0 : c.unread), 0)

  useLayoutEffect(() => {
    const pane = listPaneRef.current
    const filtersEl = listFiltersRef.current
    if (!pane || !filtersEl || searchActive || groupPanel) return
    const syncHeight = () => {
      const h = filtersEl.offsetHeight
      if (h > 0) pane.style.setProperty('--chats-filters-h', `${h}px`)
    }
    syncHeight()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(syncHeight)
    ro.observe(filtersEl)
    return () => ro.disconnect()
  }, [searchActive, groupPanel, totalUnread])

  useEffect(() => {
    if (typeof window === 'undefined' || mobileThread) return
    const scroller = inboxScrollRef.current
    window.dispatchEvent(new CustomEvent('campus:chrome-reset'))
    if (!scroller) return
    let rafId: number | null = null
    const pushScroll = () => {
      rafId = null
      window.dispatchEvent(new CustomEvent('campus:chrome-scroll', {
        detail: {
          scrollTop: scroller.scrollTop,
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
        },
      }))
    }
    const onInboxScroll = () => {
      cancelRowLongPress()
      if (rafId !== null) return
      rafId = window.requestAnimationFrame(pushScroll)
    }
    scroller.addEventListener('scroll', onInboxScroll, { passive: true })
    return () => {
      scroller.removeEventListener('scroll', onInboxScroll)
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      window.dispatchEvent(new CustomEvent('campus:chrome-reset'))
    }
  }, [mobileThread, searchActive, groupPanel, cancelRowLongPress])

  const selectInboxFilter = useCallback((nextFilter: ListFilter) => {
    if (nextFilter !== filter) tapHaptic(8)
    setFilter(nextFilter)
    const inboxScroller = inboxScrollRef.current
    if (inboxScroller && inboxScroller.scrollTop > 0) {
      inboxScroller.scrollTo({ top: 0, behavior: 'smooth' })
    }
    const scroller = listPaneRef.current?.closest('.main-column')
    if (scroller && scroller.scrollTop > 0) {
      scroller.scrollTo({ top: 0, behavior: 'smooth' })
    }
    window.dispatchEvent(new CustomEvent('campus:chrome-reset'))
  }, [filter])
  const menuConversation = listMenuState
    ? conversations.find(c => c.id === listMenuState.conversationId) ?? null
    : null

  /* receipts on my own newest message */
  const lastMineMessage = [...messages].reverse().find(m => m.senderId === identity?.id && !m.deletedAt)

  const isGroup = active?.kind === 'group'
  const [liveThreadCall, setLiveThreadCall] = useState<CallSnapshot | null>(null)
  useEffect(() => {
    if (!configured || !openId || !isGroup || openStatus !== 'accepted') {
      setLiveThreadCall(null)
      return
    }
    let cancelled = false
    void fetchActiveCallForConversation(openId).then(snap => {
      if (!cancelled) setLiveThreadCall(snap)
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [callCtx?.state.activeCall?.id, callCtx?.state.phase, configured, isGroup, openId, openStatus])

  const triggerVideoCall = useCallback(() => {
    if (!openId || !callCtx || openStatus !== 'accepted') return
    tapHaptic(10)
    void callCtx.startOrJoinCall({
      conversationId: openId,
      conversationKind: isGroup ? 'group' : 'dm',
      cameraEnabled: true,
      notify: msg => setThreadError(msg),
    })
  }, [callCtx, isGroup, openId, openStatus])
  startCallRef.current = triggerVideoCall
  useEffect(() => {
    if (detailsOpen && openId && isGroup) void loadMembers(openId)
  }, [detailsOpen, openId, isGroup, loadMembers])
  const myMembershipRole = members.find(m => m.id === identity?.id)?.role ?? null
  const isGroupAdmin = Boolean(isGroup && (myMembershipRole === 'admin'))
  const activeTheme: ChatThemeId = normalizeThemeId(active?.chatTheme)
  const activeWallpaper: ChatWallpaperId = normalizeWallpaperId(active?.chatWallpaper)
  const activeWallpaperPath = activeWallpaper === 'custom' ? (active?.chatWallpaperPath ?? null) : null
  const activeCustomWallpaperUrl = activeWallpaperPath ? (wallpaperUrlMap[activeWallpaperPath] ?? null) : null
  const activeWallpaperUrl = activeWallpaper === 'custom'
    ? activeCustomWallpaperUrl
    : resolvePresetWallpaperUrl(activeWallpaper)
  const activeNickname = !isGroup ? normalizeNickname(active?.peerNickname) : ''
  const displayPeerName = activeNickname || peerName
  useEffect(() => {
    if (!openId || activeWallpaper !== 'custom' || !activeWallpaperPath || wallpaperUrlMap[activeWallpaperPath]) return
    let alive = true
    void db.chatAttachmentUrls([activeWallpaperPath]).then(map => {
      if (alive && map[activeWallpaperPath]) {
        setWallpaperUrlMap(prev => ({ ...prev, ...map }))
      }
    }).catch(() => undefined)
    return () => { alive = false }
  }, [openId, activeWallpaper, activeWallpaperPath, wallpaperUrlMap])
  const peerOnline = Boolean(
    active?.kind === 'dm' && active.peerId && onlineIds.includes(active.peerId)
  )

  /* ---- empty / gated states ---------------------------------------------- */

  if (!configured) {
    return <section className="section-page"><div className="section-hero-icon"><MessageCircle size={27}/></div><span className="eyebrow">CAMPUS / CHATS</span><h2>Your conversations</h2><p>CAMPUS is not connected to its database yet, so chats are unavailable right now.</p></section>
  }

  if (!identity) {
    return <section className="section-page"><div className="section-hero-icon"><MessageCircle size={27}/></div><span className="eyebrow">CAMPUS / CHATS</span><h2>Your conversations</h2><p>Chats open once your member profile is loaded.</p></section>
  }

  const myId = identity.id

  /* ---- render ------------------------------------------------------------- */

  const unreadCount = conversations.filter(c => !c.archived && c.unread > 0).length
  const filterPills = (
    <div className="chats-filters" ref={listFiltersRef} role="tablist" aria-label="Conversation filters">
      {([
        ['all', `All${totalUnread ? ` (${unreadCount})` : ''}`],
        ['unread', 'Unread'],
        ['groups', 'Groups'],
        ['archived', 'Archived'],
      ] as [ListFilter, string][]).map(([key, label]) => (
        <button key={key} className={`chats-filter-chip ${filter === key ? 'active' : ''}`} onClick={() => selectInboxFilter(key)}>{label}</button>
      ))}
    </div>
  )

  return (
    <section className={`chats-page${kbOpen ? ' kb-open' : ''}`}>
      <div ref={listPaneRef} className={`chats-list-pane ${mobileThread ? 'thread-open' : ''}`}>
        <div className="chats-sticky-chrome" ref={stickyChromeRef}>
          <div className="chats-list-head">
            <h1>Chats</h1>
            <button className="new-group-button" onClick={() => { setGroupPanel(v => !v); setGroupError(null) }}>
              <Users size={15}/><span>New group</span>
            </button>
          </div>

          <div className="chats-global-search-wrap">
            <div className="chats-global-search">
              <Search size={15}/>
              <input
                aria-label="Search people or messages"
                placeholder="Search people or messages..."
                value={globalQuery}
                maxLength={60}
                onFocus={() => setSearchFocused(true)}
                onBlur={() => setSearchFocused(false)}
                onChange={event => setGlobalQuery(event.target.value)}
              />
              {globalQuery && (
                <button
                  className="icon-button chats-search-clear"
                  aria-label="Clear search"
                  onClick={() => setGlobalQuery('')}
                >
                  <X size={14}/>
                </button>
              )}
            </div>
          </div>

          {!searchActive && !groupPanel && filterPills}
        </div>

        {searchActive && (
          <div className="chats-global-results" role="region" aria-label="Search results">
            <div className="chats-search-section-label">People &amp; Groups</div>
            {globalPeopleHits && globalPeopleHits.length > 0 ? (
              globalPeopleHits.map(hit => (
                <button
                  key={`${hit.entityType}:${hit.id}`}
                  type="button"
                  className="chats-global-hit is-entity"
                  onClick={() => void openUnifiedEntity(hit)}
                >
                  {hit.entityType === 'person' ? (
                    <span className="chat-row-avatar-wrap small">
                      <span className="avatar small">
                        <AvatarImage src={hit.avatarUrl} fallback={initialsFor(hit.displayName, hit.username ?? '')} />
                      </span>
                      {onlineIds.includes(hit.id) && <span className="chat-row-online-dot small" aria-label="Online"/>}
                    </span>
                  ) : (
                    <span className="avatar small group">{initialsFor(hit.displayName, '')}</span>
                  )}
                  <span className="chats-global-hit-copy">
                    <b>
                      {hit.displayName}
                      {hit.entityType === 'person' && hit.isVerified && (
                        <BadgeCheck size={12} className="verified-tick" aria-label="Verified"/>
                      )}
                    </b>
                    <small>
                      {hit.entityType === 'person'
                        ? [
                            hit.username ? `@${hit.username}` : null,
                            hit.collegeShort,
                            hit.existingConversation ? 'Open chat' : 'New chat',
                          ].filter(Boolean).join(' · ')
                        : `Group · ${hit.memberCount} members`}
                    </small>
                  </span>
                </button>
              ))
            ) : (
              <div className="chats-search-empty-inline">
                {globalSearching && globalQuery.trim().length >= 2
                  ? 'Searching people & groups…'
                  : 'No matching people or groups.'}
              </div>
            )}

            <div className="chats-search-section-label">Messages</div>
            {globalQuery.trim().length < 2 ? (
              <div className="chats-search-empty-inline">
                Type 2 or more characters to search messages across your chats.
              </div>
            ) : globalSearching && (!globalHits || globalHits.length === 0) ? (
              <div className="chats-hint"><span className="mini-spinner"/>Searching messages…</div>
            ) : globalError ? (
              <div className="chats-hint error">{globalError}</div>
            ) : globalHits && globalHits.length > 0 ? (
              <>
                {globalHits.map(hit => (
                  <button
                    key={hit.messageId}
                    type="button"
                    className="chats-global-hit is-message"
                    onClick={() => {
                      pendingJumpRef.current = hit.messageId
                      setGlobalQuery('')
                      setGlobalPeopleHits(null)
                      setGlobalHits(null)
                      setGlobalHasMore(false)
                      void openConversation(hit.conversationId)
                    }}
                  >
                    <span className="avatar small">
                      <AvatarImage
                        src={hit.senderAvatarUrl ?? (hit.kind === 'dm' ? conversations.find(c => c.id === hit.conversationId)?.peerAvatar : null)}
                        fallback={initialsFor(hit.senderName, '')}
                      />
                    </span>
                    <span className="chats-global-hit-copy">
                      <b>{hit.conversationTitle}</b>
                      <small className="chats-hit-subline">
                        <span>{hit.senderName}</span>
                        {' · '}
                        <span>{hit.kind === 'group' ? 'Group' : 'Personal chat'}</span>
                      </small>
                      <small className="chats-hit-excerpt">
                        “{buildHighlightedExcerpt(hit.body, globalQuery, 96).map((seg, i) =>
                          seg.match
                            ? <mark key={i} className="chats-hl">{seg.text}</mark>
                            : <span key={i}>{seg.text}</span>,
                        )}”
                      </small>
                    </span>
                    <small>{relativeTime(hit.createdAt)}</small>
                  </button>
                ))}
                {globalHasMore && (
                  <button
                    type="button"
                    className="chats-load-more-hits"
                    disabled={globalLoadingMore}
                    onClick={() => void loadMoreGlobalMessages()}
                  >
                    {globalLoadingMore ? 'Loading more…' : 'Load more messages'}
                  </button>
                )}
              </>
            ) : (
              <div className="chats-search-empty-inline">
                {(!globalPeopleHits || globalPeopleHits.length === 0)
                  ? `No results found for “${globalQuery.trim()}”.`
                  : 'No matching messages.'}
              </div>
            )}
          </div>
        )}

        {groupPanel && (
          <div className="group-creator">
            <input
              className="group-name"
              placeholder="Group name (e.g. Section A study group)"
              value={groupTitle}
              maxLength={60}
              onChange={event => setGroupTitle(event.target.value)}
            />
            <div className="group-add-row">
              <input
                placeholder="Add classmates by @username"
                value={groupHandle}
                onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void addGroupMember() } }}
                onChange={event => setGroupHandle(event.target.value)}
              />
              <button className="text-button" onClick={() => void addGroupMember()}>Add</button>
            </div>
            {groupMembers.length > 0 && (
              <div className="group-chips">
                {groupMembers.map(member => (
                  <span key={member.id} className="group-chip">
                    {member.name}
                    <button aria-label={`Remove ${member.name}`} onClick={() => setGroupMembers(list => list.filter(m => m.id !== member.id))}><X size={12}/></button>
                  </span>
                ))}
              </div>
            )}
            {groupError && <div className="chats-hint error">{groupError}</div>}
            <div className="group-actions">
              <button className="text-button" onClick={() => { setGroupPanel(false); setGroupError(null); setGroupMembers([]) }}>Cancel</button>
              <button className="group-create-button" disabled={groupBusy || !groupTitle.trim()} onClick={() => void createGroup()}>
                {groupBusy ? <span className="mini-spinner"/> : 'Create group'}
              </button>
            </div>
          </div>
        )}

        {!searchActive && (
          <div ref={inboxScrollRef} className={groupPanel ? 'chats-inbox-body is-group-open' : 'chats-inbox-body'}>
            {groupPanel && filterPills}

            {listNotice && (
              <div className="chats-hint ok" role="status">
                {listNotice}
                <button className="link-button" onClick={() => setListNotice(null)}>OK</button>
              </div>
            )}

            {loadingList && conversations.length === 0 && showColdListLoading && <div className="chats-hint"><span className="mini-spinner"/>Loading conversations…</div>}
            {!loadingList && listError && (
              <div className="chats-hint error">{listError} <button className="link-button" onClick={() => void loadConversations()}>Retry</button></div>
            )}
            {!loadingList && !listError && visibleConversations.length === 0 && !groupPanel && (
              <div className="chats-empty">
                <MessageCircle size={34}/>
                <b>{filter === 'archived' ? 'No archived chats' : filter === 'unread' ? 'Nothing unread' : filter === 'groups' ? 'No group chats yet' : 'No conversations yet'}</b>
                <p>Use the search bar above to find classmates, open the ⋯ menu on a post to message its author, or tap New group.</p>
              </div>
            )}

            <div className="chats-list" ref={chatListScrollRef} onScroll={cancelRowLongPress}>
              {visibleConversations.map(conversation => {
                const rowDisplayName = (conversation.kind === 'dm' && conversation.peerNickname)
                  ? conversation.peerNickname
                  : conversation.peerName
                const isRowOnline = Boolean(
                  conversation.kind === 'dm' &&
                  conversation.status !== 'declined' &&
                  conversation.peerId &&
                  onlineIds.includes(conversation.peerId),
                )
                const isMenuTarget = listMenuState?.conversationId === conversation.id
                const isPressing = pressingRowId === conversation.id
                return (
                  <div
                    key={conversation.id}
                    className={`chat-row-wrap ${openId === conversation.id ? 'active' : ''} ${isPressing ? 'is-pressing' : ''} ${isMenuTarget ? 'is-menu-open' : ''}`}
                  >
                    <button
                      type="button"
                      className={`chat-row ${openId === conversation.id ? 'active' : ''}`}
                      onTouchStart={event => startRowLongPress(conversation.id, event)}
                      onTouchMove={moveRowLongPress}
                      onTouchEnd={cancelRowLongPress}
                      onTouchCancel={cancelRowLongPress}
                      onContextMenu={event => {
                        event.preventDefault()
                        cancelRowLongPress()
                        openListContextMenu(conversation.id, event.currentTarget, 'open')
                      }}
                      onClick={() => {
                        if (suppressRowClickIdRef.current === conversation.id) {
                          suppressRowClickIdRef.current = null
                          if (suppressRowClickTimerRef.current) {
                            window.clearTimeout(suppressRowClickTimerRef.current)
                            suppressRowClickTimerRef.current = null
                          }
                          return
                        }
                        void openConversation(conversation.id)
                      }}
                      onAuxClick={event => {
                        if (event.button === 1) {
                          event.preventDefault()
                          openListContextMenu(conversation.id, event.currentTarget, 'open')
                        }
                      }}
                    >
                      <span className="chat-row-avatar-wrap">
                        <span className={`avatar ${conversation.kind === 'group' ? 'group' : ''}`}>
                          <AvatarImage src={conversation.peerAvatar} fallback={initialsFor(conversation.peerName, conversation.peerUsername)} />
                        </span>
                        {isRowOnline && <span className="chat-row-online-dot" aria-label="Online"/>}
                      </span>
                      <span className="chat-row-copy">
                        <b>
                          <span className="chat-row-title">{rowDisplayName}</span>
                          {conversation.kind === 'dm' && conversation.peerUsername && (
                            <span className="chat-row-handle">@{conversation.peerUsername}</span>
                          )}
                          {conversation.kind === 'group' && (
                            <span className="chat-row-handle">{conversation.memberCount} members</span>
                          )}
                          {conversation.pinned && <Pin size={11} aria-label="Pinned" className="dm-row-flag"/>}
                          {conversation.muted && <BellOff size={11} aria-label="Muted" className="dm-row-muted"/>}
                        </b>
                        <small>
                          {conversation.id === openId && typingPeer
                            ? <span className="chat-row-typing">typing…</span>
                            : previewFor(conversation, myId)}
                        </small>
                      </span>
                      <span className="chat-row-meta">
                        <span className="chat-row-time-row">
                          {conversation.status === 'pending' && (
                            <i className="request-tag">{conversation.iRequested ? 'Sent' : 'Request'}</i>
                          )}
                          {conversation.status === 'declined' && (
                            <i className="request-tag declined-tag">Declined</i>
                          )}
                          <small>{conversation.lastAt ? relativeTime(conversation.lastAt) : ''}</small>
                        </span>
                        {conversation.unread > 0 && <i className="unread-pill">{conversation.unread}</i>}
                      </span>
                    </button>
                    {!isNativeApp && (
                      <button
                        type="button"
                        className="chat-row-menu"
                        aria-label={`Options for ${conversation.peerName}`}
                        onClick={event => {
                          event.stopPropagation()
                          const rowBtn = event.currentTarget.previousElementSibling as HTMLElement | null
                          openListContextMenu(conversation.id, rowBtn ?? event.currentTarget, 'toggle')
                        }}
                      >
                        <MoreHorizontal size={15}/>
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>

      <div
        ref={threadPaneRef}
        data-chat-theme={openId ? activeTheme : 'default'}
        data-wallpaper-tone={activeWallpaperUrl ? 'dark' : 'none'}
        className={`chat-thread-pane ${mobileThread ? 'open' : ''} ${requestBannerOpen ? 'request-open' : ''}${dragOver ? ' drag-over' : ''}`}
        onDragOver={event => {
          if (!openId || sendBlocked) return
          if (event.dataTransfer?.types?.includes('Files')) {
            event.preventDefault()
            if (!dragOver) setDragOver(true)
          }
        }}
        onDragLeave={() => { if (dragOver) setDragOver(false) }}
        onDrop={event => {
          if (!openId || sendBlocked) return
          if (event.dataTransfer?.files?.length) {
            event.preventDefault()
            setDragOver(false)
            void handleFiles(event.dataTransfer.files, 'media')
          }
        }}
      >
        {!openId ? (
          <div className="chat-thread-empty">
            <MessageCircle size={34}/>
            <b>Pick a conversation</b>
            <p>Your 1:1 and group chats appear here.</p>
          </div>
        ) : (
          <>
            <div className="chat-thread-bg" aria-hidden="true">
              {activeWallpaperUrl && (
                <img
                  className="chat-thread-bg-img"
                  src={activeWallpaperUrl}
                  alt=""
                  decoding="async"
                />
              )}
              <div className="chat-thread-bg-scrim" />
            </div>
            <div className="chat-thread-head" ref={threadHeadRef}>
              <button
                className="icon-button chat-back"
                aria-label="Back to chats"
                onClick={() => {
                  // prefer popping the thread's own history entry so device
                  // Back and the header arrow are one system
                  if (requestThreadBack?.()) return
                  voiceTeardownRef.current()
                  setOpenId(null)
                  setMobileThread(false)
                }}
              ><ArrowLeft size={19}/></button>
              {(() => {
                const peerContent = (
                  <>
                    <span className="chat-row-avatar-wrap small">
                      <span className="avatar small">
                        <AvatarImage src={openSummary?.peerAvatar} fallback={initialsFor(displayPeerName, active?.peerUsername ?? '')} />
                      </span>
                      {peerOnline && <span className="chat-row-online-dot small" aria-label="Online"/>}
                    </span>
                    <div className="chat-thread-head-copy">
                      <b>{displayPeerName}</b>
                      <span className="chat-sub">
                        {isGroup
                          ? `group${active && active.memberCount > 0 ? ` · ${active.memberCount}` : ''}${
                              typingMembers.length === 1
                                ? ` · ${typingMembers[0].name.split(/\s+/)[0]} typing…`
                                : typingMembers.length > 1
                                  ? ` · ${typingMembers.length} typing…`
                                  : ''
                            }`
                          : typingPeer
                            ? <><i className={`dm-online-dot${peerOnline ? '' : ' typing-only'}`} aria-hidden="true"/>typing…</>
                            : peerOnline
                              ? <><i className="dm-online-dot" aria-hidden="true"/>Online</>
                              : 'direct message'}
                      </span>
                    </div>
                  </>
                )
                return (
                  <button
                    type="button"
                    className="chat-thread-peer-btn"
                    aria-label={isGroup ? `View ${displayPeerName} group info` : `View ${displayPeerName} chat details`}
                    onClick={() => setDetailsOpen(true)}
                  >
                    {peerContent}
                  </button>
                )
              })()}
              {openStatus === 'accepted' && callCtx && (
                <button
                  type="button"
                  className={`icon-button chat-call-trigger${(callCtx.state.activeCall?.conversation_id === openId || liveThreadCall) ? ' is-live' : ''}`}
                  aria-label={isGroup ? 'Start or join group video call' : `Video call ${displayPeerName}`}
                  onClick={triggerVideoCall}
                >
                  <Video size={17} />
                  {(callCtx.state.activeCall?.conversation_id === openId || liveThreadCall) && (
                    <span className="chat-call-live-dot" aria-hidden="true" />
                  )}
                </button>
              )}
              <button
                className="icon-button"
                aria-label={searchOpen ? 'Close search' : 'Search this chat'}
                aria-pressed={searchOpen}
                onClick={() => {
                  tapHaptic(8)
                  setThreadMenuAnchor(null)
                  setSearchOpen(v => !v)
                  setSearchResults(null)
                  setSearchActiveIdx(0)
                  setSearchQuery('')
                  setSearchError(null)
                }}
              ><Search size={16}/></button>
              <button
                className="icon-button"
                aria-label="Conversation options"
                aria-haspopup="menu"
                aria-expanded={Boolean(threadMenuAnchor)}
                onClick={event => {
                  tapHaptic(8)
                  const rect = event.currentTarget.getBoundingClientRect()
                  threadMenuOpenedAtRef.current = Date.now()
                  setThreadMenuAnchor(cur => cur ? null : {
                    top: rect.top,
                    bottom: rect.bottom,
                    left: rect.left,
                    right: rect.right,
                  })
                }}
              ><MoreHorizontal size={17}/></button>
            </div>

            {searchOpen && (
              <div className="chat-search-bar" role="search" aria-label="Search messages in conversation">
                <div className="chat-search-field">
                  <Search size={15} className="chat-search-leading" aria-hidden="true"/>
                  <input
                    ref={threadSearchInputRef}
                    placeholder="Search in conversation…"
                    value={searchQuery}
                    maxLength={60}
                    onChange={event => setSearchQuery(event.target.value)}
                    onKeyDown={event => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        if (searchResults && searchResults.length > 0 && !searchBusy) {
                          stepSearchMatch(event.shiftKey ? -1 : 1)
                        } else {
                          void runThreadSearch()
                        }
                      } else if (event.key === 'Escape') {
                        event.preventDefault()
                        setSearchOpen(false)
                        setSearchResults(null)
                        setSearchQuery('')
                        setSearchError(null)
                      }
                    }}
                    autoFocus
                  />
                  {searchBusy ? (
                    <span className="mini-spinner chat-search-spin" aria-label="Searching"/>
                  ) : searchQuery.length > 0 && (
                    <button
                      type="button"
                      className="chat-search-clear-inline"
                      aria-label="Clear search text"
                      onClick={() => {
                        setSearchQuery('')
                        setSearchResults(null)
                        setSearchActiveIdx(0)
                        setSearchError(null)
                        threadSearchInputRef.current?.focus()
                      }}
                    >
                      <X size={13}/>
                    </button>
                  )}
                </div>
                {searchResults && searchResults.length > 0 && (
                  <div className="chat-search-stepper">
                    <span className="chat-search-count" aria-live="polite">
                      {searchActiveIdx + 1}/{searchResults.length}
                    </span>
                    <button
                      type="button"
                      className="chat-search-nav"
                      aria-label="Previous matching message"
                      onClick={() => stepSearchMatch(-1)}
                    ><ChevronUp size={15}/></button>
                    <button
                      type="button"
                      className="chat-search-nav"
                      aria-label="Next matching message"
                      onClick={() => stepSearchMatch(1)}
                    ><ChevronDown size={15}/></button>
                  </div>
                )}
                <button
                  type="button"
                  className="chat-search-close"
                  aria-label="Close in-chat search"
                  onClick={() => {
                    tapHaptic(6)
                    setSearchOpen(false)
                    setSearchResults(null)
                    setSearchActiveIdx(0)
                    setSearchQuery('')
                    setSearchError(null)
                  }}
                >
                  <X size={15}/>
                </button>
              </div>
            )}

            {searchOpen && (searchResults !== null || searchError) && (
              <div className="chat-search-results">
                {searchError && <div className="chats-hint error">{searchError}</div>}
                {searchResults?.length === 0 && !searchBusy && (
                  <div className="chats-hint">No matching messages in this chat.</div>
                )}
                {searchResults?.map((hit, idx) => {
                  const rawSnippet = hit.body || (hit.sharedKind === 'td_invite' ? 'Sent a Truth or Dare invite' : `Sent ${hit.sharedKind ?? 'an attachment'}`)
                  const segments = buildHighlightedExcerpt(rawSnippet, searchQuery)
                  return (
                    <button
                      key={hit.id}
                      type="button"
                      className={`chat-search-hit${idx === searchActiveIdx ? ' active' : ''}`}
                      onClick={() => {
                        setSearchActiveIdx(idx)
                        void jumpToMessage(hit.id)
                        setSearchResults(null)
                      }}
                    >
                      <span className="avatar small">
                        <AvatarImage
                          src={hit.senderAvatarUrl ?? (!isGroup ? openSummary?.peerAvatar : null)}
                          fallback={initialsFor(hit.senderName, '')}
                        />
                      </span>
                      <span className="chat-search-hit-copy">
                        <b>{hit.senderName}</b>
                        <small>
                          {segments.map((seg, si) =>
                            seg.match ? <mark key={si}>{seg.text}</mark> : <span key={si}>{seg.text}</span>
                          )}
                        </small>
                      </span>
                      <small className="chat-search-hit-time">{relativeTime(hit.createdAt)}</small>
                    </button>
                  )
                })}
              </div>
            )}

            {isGroup && openStatus === 'accepted' && liveThreadCall && callCtx?.state.activeCall?.id !== liveThreadCall.call.id && (
              <div className="chat-ongoing-call-banner" role="region" aria-label="Ongoing group call">
                <div className="chat-ongoing-call-copy">
                  <span className="chat-ongoing-call-pulse" aria-hidden="true" />
                  <div>
                    <b>Group video call in progress</b>
                    <small>
                      {liveThreadCall.participants.filter(p => p.invitation_status === 'accepted' && !p.left_at).length} active · Tap to join
                    </small>
                  </div>
                </div>
                <button type="button" className="chat-ongoing-call-join" onClick={triggerVideoCall}>
                  Join
                </button>
              </div>
            )}

            <div
              className="chat-scroll"
              ref={scrollRef}
              onTouchStart={() => {
                // Physical touch in the scroller allows user to scroll away from initial-open bottom pin
                initialPinThreadRef.current = null
              }}
              onWheel={() => {
                initialPinThreadRef.current = null
              }}
              onLoadCapture={() => {
                if (stickToBottomRef.current && !highlightId && !pendingJumpRef.current) {
                  snapScrollToBottom('auto')
                }
              }}
              onLoadedMetadataCapture={() => {
                if (stickToBottomRef.current && !highlightId && !pendingJumpRef.current) {
                  snapScrollToBottom('auto')
                }
              }}
              onScroll={() => {
                const box = scrollRef.current
                if (!box) return
                const away = box.scrollHeight - box.scrollTop - box.clientHeight > 140
                if (Date.now() > programmaticScrollUntilRef.current) {
                  stickToBottomRef.current = !away
                  if (away) initialPinThreadRef.current = null
                }
                setScrolledUp(away)
                if (!away) setUnreadBelow(0)
              }}
            >
              {hasOlder && !loadingThread && (
                <button className="chat-load-older" onClick={() => void loadOlder()} disabled={loadingOlder}>
                  {loadingOlder ? <span className="mini-spinner"/> : <ChevronsDown size={14}/>} Load earlier messages
                </button>
              )}
              {loadingThread && <div className="chats-hint"><span className="mini-spinner"/>Loading messages…</div>}
              {threadError && <div className="chats-hint error">{threadError}</div>}
              {!loadingThread && !threadError && messages.length === 0 && (
                <div className="chat-day-start">
                  <span>{isGroup ? `This is the start of ${peerName}. Keep it kind.` : `This is the beginning of your chat with ${peerName}. Keep it kind.`}</span>
                </div>
              )}
              {messages.map(message => {
                const mine = message.senderId === myId
                return (
                  <BubbleRow
                    key={message.id}
                    message={message}
                    mine={mine}
                    system={message.isSystem}
                    isGroup={Boolean(isGroup)}
                    highlightId={highlightId}
                    heartFlash={heartFlashId === message.id}
                    myId={myId}
                    peerName={peerName}
                    peerAvatar={!isGroup ? openSummary?.peerAvatar ?? null : null}
                    actionsFor={actionsFor}
                    pickerFor={pickerFor}
                    onOpenContextMenu={(id, anchorEl, isMine, mode) => openMsgContextMenu(id, anchorEl, isMine, mode)}
                    onReply={(m) => { setEditing(null); setReplyTo(m); setMsgMenuState(null); focusComposerSoon() }}
                    onReact={react}
                    onDoubleTapHeart={m => {
                      tapHaptic(8)
                      setHeartFlashId(m.id)
                      window.setTimeout(() => setHeartFlashId(cur => (cur === m.id ? null : cur)), 650)
                      void react(m, '❤️')
                    }}
                    onOpenImage={info => {
                      setLightboxZoomed(false)
                      setLightbox({ url: info.url, name: info.name, senderName: message.senderName, createdAt: message.createdAt })
                    }}
                    viewOnceReceipts={viewOnceReceipts}
                    onOpenViewOnce={async (msg, att) => {
                      try {
                        const url = await db.openViewOnceAttachment(msg.id, att.path)
                        const key = `${msg.id}:${att.path}`
                        setViewOnceReceipts(cur => ({ ...cur, [key]: new Date().toISOString() }))
                        setLightboxZoomed(false)
                        setLightbox({
                          url,
                          name: att.name,
                          mime: att.mime,
                          senderName: msg.senderName,
                          createdAt: msg.createdAt,
                          viewOnce: true,
                          messageId: msg.id,
                          path: att.path,
                        })
                      } catch (err) {
                        setThreadError(db.friendlyMessage(err))
                        if (openId) {
                          void db.fetchViewOnceReceipts(openId).then(setViewOnceReceipts).catch(() => undefined)
                        }
                      }
                    }}
                    onOpen={m => void jumpToMessage(m.id)}
                    onOpenShared={openSharedCard}
                  />
                )
              })}
              {typingMembers.length > 0 && (
                <div
                  className="chat-bubble-row theirs chat-typing-row"
                  role="status"
                  aria-live="polite"
                  aria-label={
                    isGroup
                      ? typingMembers.length === 1
                        ? `${typingMembers[0].name} is typing`
                        : `${typingMembers.length} people are typing`
                      : `${displayPeerName} is typing`
                  }
                >
                  <span className="avatar small">
                    <AvatarImage
                      src={!isGroup ? openSummary?.peerAvatar : null}
                      fallback={initialsFor(
                        isGroup ? typingMembers[0].name : displayPeerName,
                        active?.peerUsername ?? '',
                      )}
                    />
                  </span>
                  <div className="chat-msg-stack">
                    {isGroup && (
                      <small className="chat-sender">
                        {typingMembers.length === 1
                          ? typingMembers[0].name
                          : `${typingMembers[0].name.split(/\s+/)[0]} & ${typingMembers.length - 1} more`}
                      </small>
                    )}
                    <div className="chat-bubble theirs chat-typing-bubble">
                      <span className="chat-typing-dots" aria-hidden="true">
                        <i /><i /><i />
                      </span>
                    </div>
                  </div>
                </div>
              )}
              {messageReceiptSlot(lastMineMessage, identity)}
            </div>

            {dragOver && (
              <div className="chat-drop-veil" aria-hidden="true">
                <Camera size={28} />
                <b>Drop photos, videos or files to attach</b>
              </div>
            )}

            {scrolledUp && (
              <button
                type="button"
                className="chat-scroll-latest"
                aria-label="Scroll to latest messages"
                onClick={() => snapScrollToBottom('smooth')}
              >
                <ChevronsDown size={15} />
                {unreadBelow > 0 && <span>{unreadBelow} new</span>}
              </button>
            )}

            <div className="chat-compose" ref={composeBarRef}>
              {threadNotice && (
                <div className="chat-thread-toast" role="status">{threadNotice}</div>
              )}
              {requestBannerOpen && (
                <div className={`chat-request-banner ${openStatus === 'declined' ? 'declined' : ''}`}>
                  {openStatus === 'declined' ? (
                    <span>{openMine ? 'Your chat request was not accepted — sending is closed.' : 'You declined this chat request.'}</span>
                  ) : openMine ? (
                    <span>Chat request sent — {peerName} needs to accept before the chat opens.</span>
                  ) : (
                    <>
                      <span>{peerName} wants to chat with you.</span>
                      <button className="chat-request-accept" onClick={() => void respondRequest('accept')}>Accept</button>
                      <button className="chat-request-decline" onClick={() => void respondRequest('decline')}>Decline</button>
                    </>
                  )}
                </div>
              )}
              {(editing || replyTo) && (
                <div className="chat-compose-context">
                  {editing ? (
                    <div className="chat-edit-context">
                      <span className="chat-reply-line" aria-hidden="true"/>
                      <span className="chat-reply-copy">
                        <b>Editing message</b>
                        <small>{editing.original}</small>
                      </span>
                    </div>
                  ) : replyTo ? (
                    <button type="button" className="chat-reply-context" onClick={() => void jumpToMessage(replyTo.id)}>
                      <span className="chat-reply-line" aria-hidden="true"/>
                      <span className="chat-reply-copy">
                        <b>Replying to {replyTo.senderId === myId ? 'yourself' : replyTo.senderName}</b>
                        <small>{composeQuote(replyTo)}</small>
                      </span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="chat-compose-cancel"
                    aria-label="Cancel"
                    onClick={() => { if (editing) setEditing(null); else setReplyTo(null); if (editing) setDraft('') }}
                  ><X size={14}/></button>
                </div>
              )}

              {pendingAttachments.length > 0 && (
                <div className="chat-attach-strip" aria-label="Attachments to send">
                  {pendingAttachments.map(att => (
                    <span key={att.path} className={`chat-attach-chip ${att.mime.startsWith('image/') ? 'image' : att.mime.startsWith('audio/') ? 'audio' : att.mime.startsWith('video/') ? 'video' : 'file'}`}>
                      {att.viewOnce ? <EyeOff size={12}/>
                        : att.mime.startsWith('image/') ? <span className="ch-icon" aria-hidden="true">🖼️</span>
                        : att.mime.startsWith('video/') ? <Play size={12}/>
                        : att.mime.startsWith('audio/') ? <Mic size={12}/>
                        : <FileText size={12}/>}
                      <small>{att.viewOnce ? `1× ${att.name}` : att.name}</small>
                      <button onClick={() => setPendingAttachments(list => list.filter(a => a.path !== att.path))} aria-label={`Remove ${att.name}`}><X size={12}/></button>
                    </span>
                  ))}
                </div>
              )}

              <div className="chat-toolbar-row">
                <div className={`chat-toolbar-tools${recording ? ' is-hidden' : ''}`}>
                  <button
                    type="button"
                    className="chat-cam-trigger"
                    aria-label="Take a photo with camera"
                    title="Camera"
                    disabled={sendBlocked || uploadingName !== null}
                    onClick={() => { void openCameraForChat() }}
                  >
                    <Camera size={17} />
                  </button>
                  <div className="chat-attach-menu-root" ref={attachMenuRootRef}>
                    <button
                      className="icon-button chat-tool"
                      aria-label="Attach"
                      aria-expanded={attachMenuOpen}
                      onClick={() => setAttachMenuOpen(v => !v)}
                    ><Paperclip size={17}/></button>
                    {attachMenuOpen && (
                      <div className="chat-msg-menu dm-attach-menu">
                        <button onClick={() => { void openCameraForChat() }}>
                          <Camera size={13}/> Camera
                        </button>
                        <button onClick={() => { setAttachMenuOpen(false); photoInputRef.current?.click() }}>
                          <Plus size={13}/> Photo / video
                        </button>
                        <button onClick={() => { setAttachMenuOpen(false); docInputRef.current?.click() }}>
                          <FileText size={13}/> Document
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {recording && voiceLocked ? (
                  <>
                    <div className="chat-voice-rec locked" role="status" aria-live="polite">
                      <i className="chat-rec-dot" aria-hidden="true"/>
                      <span className="chat-rec-timer">{(Math.floor(voiceSeconds / 60))}:{String(voiceSeconds % 60).padStart(2, '0')}</span>
                      <span className="chat-rec-eq" aria-hidden="true">
                        <i/><i/><i/><i/><i/>
                      </span>
                      {voiceSeconds >= MAX_VOICE_SECONDS && <small>2 min</small>}
                      <span className="flex-spacer"/>
                      <button
                        type="button"
                        className="icon-button chat-tool danger"
                        aria-label="Discard recording"
                        onClick={() => { tapHaptic(10); discardRecording() }}
                      ><Trash2 size={15}/></button>
                      <button
                        type="button"
                        className="icon-button chat-tool chat-voice-pause"
                        aria-label="Pause and preview voice message"
                        onClick={() => { tapHaptic(8); stopRecording(false) }}
                      ><Square size={14}/></button>
                    </div>
                    <button
                      type="button"
                      className="chat-send voice"
                      aria-label="Send voice message"
                      onClick={() => { tapHaptic(10); stopRecording(true) }}
                    ><Send size={17}/></button>
                  </>
                ) : recording ? (
                  <div className="chat-voice-hold-bar" role="status" aria-live="polite">
                    <i className="chat-rec-dot" aria-hidden="true"/>
                    <span className="chat-rec-timer">{(Math.floor(voiceSeconds / 60))}:{String(voiceSeconds % 60).padStart(2, '0')}</span>
                    <span
                      className={`chat-voice-slide-cancel${voiceDrag.dx <= -56 ? ' armed' : ''}`}
                      style={{
                        transform: `translateX(${Math.round(voiceDrag.dx * 0.45)}px)`,
                        opacity: Math.max(0.25, 1 + voiceDrag.dx / 92),
                      }}
                    >
                      <ChevronLeft size={14} aria-hidden="true"/>
                      <span>Slide to cancel</span>
                    </span>
                  </div>
                ) : voicePreview ? (
                  <VoicePreviewPanel
                    preview={voicePreview}
                    busy={voiceBusy}
                    onSend={() => void sendVoicePreview()}
                    onDiscard={discardPreview}
                  />
                ) : (
                  <input
                    ref={composerInputRef}
                    value={draft}
                    onChange={event => {
                      const val = event.target.value
                      setDraft(val)
                      pingTyping(val)
                    }}
                    onBlur={() => stopTyping()}
                    onPaste={event => {
                      const items = event.clipboardData?.items
                      if (!items || sendBlocked) return
                      const files: File[] = []
                      for (const item of Array.from(items)) {
                        if (item.kind === 'file') {
                          const f = item.getAsFile()
                          if (f) files.push(f)
                        }
                      }
                      if (files.length > 0) {
                        event.preventDefault()
                        void handleFiles(files, 'media')
                      }
                    }}
                    onKeyDown={event => {
                      if (event.key === 'Escape' && (editing || replyTo)) { setEditing(null); setReplyTo(null); setDraft(''); return }
                      if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void send() }
                    }}
                    placeholder={editing
                      ? 'Rewrite your message…'
                      : sendBlocked
                        ? (myPendingUsed
                          ? `Request sent — waiting for ${displayPeerName} to accept`
                          : (openStatus === 'unknown' ? 'Loading conversation…' : 'Accept the chat request to reply'))
                        : `Message ${displayPeerName}…`}
                    maxLength={2000}
                    disabled={sendBlocked && !editing}
                  />
                )}
                {!(recording && voiceLocked) && !voicePreview && (
                  (draft.trim() || editing || pendingAttachments.length > 0) && !recording ? (
                    <button
                      className="chat-send"
                      aria-label={editing ? 'Save edited message' : sending || voiceBusy ? 'Sending' : 'Send message'}
                      disabled={
                        sending
                        || voiceBusy
                        || sendBlocked && !editing
                        || (!draft.trim() && pendingAttachments.length === 0)
                      }
                      onClick={() => void send()}
                    >
                      {sending || voiceBusy ? <span className="mini-spinner"/> : <Send size={17}/>}
                    </button>
                  ) : (
                    <div className="chat-mic-wrap">
                      {recording && !voiceLocked && (
                        <div
                          className={`chat-voice-lock-pill${voiceDrag.dy <= -40 ? ' armed' : ''}`}
                          aria-hidden="true"
                          style={{
                            transform: `translateY(${Math.round(voiceDrag.dy * 0.55)}px)`,
                          }}
                        >
                          <Lock size={14}/>
                          <ChevronUp size={12}/>
                        </div>
                      )}
                      <button
                        key="voice-mic-hold"
                        type="button"
                        className={`chat-send voice mic${recording ? ' holding' : ''}`}
                        aria-label={recording ? 'Recording voice message — release to send, slide left to cancel, slide up to lock' : 'Hold to record a voice message'}
                        disabled={sendBlocked || uploadingName !== null}
                        style={recording ? {
                          transform: `translate(${Math.round(voiceDrag.dx)}px, ${Math.round(voiceDrag.dy)}px) scale(1.18)`,
                        } : undefined}
                        onPointerDown={handleMicPointerDown}
                        onPointerMove={handleMicPointerMove}
                        onPointerUp={event => finishMicPointer(event, false)}
                        onPointerCancel={event => finishMicPointer(event, true)}
                        onContextMenu={event => event.preventDefault()}
                        onKeyDown={event => {
                          if ((event.key === 'Enter' || event.key === ' ') && !recording) {
                            event.preventDefault()
                            void startRecording(false)
                          }
                        }}
                      ><Mic size={17}/></button>
                    </div>
                  )
                )}
              </div>
              {(voiceError || uploadingName) && (
                <div className="chats-hint error" role="status">
                  <span>{voiceError ?? `Uploading ${uploadingName}…`}</span>
                  {voiceError && voicePermDenied && isNativeApp && (
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => openAppPermissionSettings()}
                    >
                      App settings
                    </button>
                  )}
                  {voiceError && (
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => { setVoiceError(null); setVoicePermDenied(false) }}
                    >
                      Dismiss
                    </button>
                  )}
                </div>
              )}
            </div>
            {threadError && <button className="chat-clear-error" onClick={() => setThreadError(null)} aria-label="Dismiss error"><X size={14}/></button>}

            <input
              ref={photoInputRef}
              type="file"
              accept="image/*,video/*"
              multiple
              hidden
              onChange={event => { void handleFiles(event.target.files ?? [], 'media'); event.target.value = '' }}
            />
            <input
              ref={docInputRef}
              type="file"
              accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt"
              multiple
              hidden
              onChange={event => { void handleFiles(event.target.files ?? [], 'docs'); event.target.value = '' }}
            />

            <ChatInfoSheet
              open={detailsOpen}
              conversationId={openId}
              summary={openSummary}
              peerName={peerName}
              nickname={activeNickname}
              theme={activeTheme}
              wallpaper={activeWallpaper}
              customWallpaperUrl={activeCustomWallpaperUrl}
              appearanceBusy={appearanceBusy}
              peerOnline={peerOnline}
              myId={myId}
              messages={messages}
              hasOlder={hasOlder}
              loadingOlder={loadingOlder}
              isGroup={Boolean(isGroup)}
              isGroupAdmin={isGroupAdmin}
              members={members}
              membersLoading={membersLoading}
              detailsError={detailsError}
              renaming={renaming}
              renameValue={renameValue}
              addHandle={addHandle}
              addBusy={addBusy}
              onClose={() => setDetailsOpen(false)}
              onOpenProfile={onOpenProfile}
              onOpenSearch={() => setSearchOpen(true)}
              onApplyPref={action => void applyPrefs(openId, action)}
              onSelectTheme={nextTheme => applySharedAppearance({ theme: nextTheme })}
              onSelectWallpaper={(nextWallpaper, file) => applySharedAppearance({ wallpaper: nextWallpaper, file })}
              onResetAppearance={() => applySharedAppearance({ reset: true })}
              onSaveNickname={nextNick => savePeerNickname(nextNick)}
              onStartGroupRename={() => {
                if (isGroupAdmin) { setRenaming(true); setRenameValue(peerName) }
                else setDetailsError('Only the group admin can rename the group.')
              }}
              onCancelGroupRename={() => setRenaming(false)}
              onRenameValueChange={setRenameValue}
              onSaveGroupRename={() => void renameOpenGroup()}
              onAddHandleChange={setAddHandle}
              onAddGroupMember={() => void addMemberToOpenGroup()}
              onRemoveGroupMember={uid => void removeMemberFromOpenGroup(uid)}
              onRetryMembers={() => void loadMembers(openId)}
              onLoadOlder={() => void loadOlder()}
              onJumpToMessage={id => void jumpToMessage(id)}
              onOpenSharedCard={openSharedCard}
              onOpenMedia={info => {
                setLightboxZoomed(false)
                setLightbox(info)
              }}
              onBlockPeer={openSummary?.peerId ? () => setConfirmAsk({ kind: 'block', userId: openSummary.peerId! }) : undefined}
              onReportPeer={openSummary?.peerId ? () => {
                setDetailsOpen(false)
                setReportTarget({
                  label: displayPeerName,
                  reportedUserId: openSummary.peerId!,
                  excerpt: `Direct message with @${openSummary.peerUsername || displayPeerName}`,
                })
              } : undefined}
              onClearChat={() => setConfirmAsk({ kind: 'clear' })}
              onLeaveGroup={() => setConfirmAsk({ kind: 'leave' })}
            />
          </>
        )}
      </div>

      {/* forward dialog */}
      {forwardFor && (
        <ForwardDialog
          message={forwardFor}
          conversations={conversations.filter(c => c.status === 'accepted' && c.id !== openId && !c.archived)}
          busy={forwardBusy}
          onClose={() => setForwardFor(null)}
          onSend={(targets, note) => void forwardTo(forwardFor, targets, note)}
        />
      )}

      {/* report a message (its author) through the platform report flow */}
      {reportTarget && (
        <ReportDialog
          target={{ label: reportTarget.label, reportedUserId: reportTarget.reportedUserId, excerpt: reportTarget.excerpt }}
          onClose={() => setReportTarget(null)}
          onSubmitted={message => { setReportTarget(null); setThreadError(null); setListNotice(message) }}
        />
      )}

      {/* destructive actions always confirm — never a stray background tap */}
      {confirmAsk && (
        <ConfirmDialog
          ask={confirmAsk}
          peerName={
            confirmAsk.kind === 'clear' && confirmAsk.conversationId
              ? (conversations.find(c => c.id === confirmAsk.conversationId)?.peerName ?? peerName)
              : peerName
          }
          onClose={() => setConfirmAsk(null)}
          onConfirm={async () => {
            const ask = confirmAsk
            setConfirmAsk(null)
            if (ask.kind === 'unsend') {
              setMsgMenuState(null)
              await unsendMessage(ask.messageId)
            } else if (ask.kind === 'clear') {
              const targetId = ask.conversationId ?? openId
              if (!targetId) return
              if (targetId === openId) setDetailsOpen(false)
              await applyPrefs(targetId, 'clear')
              if (targetId === openId) {
                threadHydratedRef.current = null
                seenIds.current.clear()
                realtimeTouchedRef.current.clear()
                setMessages([])
                voiceTeardownRef.current()
                setOpenId(null)
                setMobileThread(false)
              }
            } else if (ask.kind === 'block') {
              setDetailsOpen(false)
              await db.blockUser(myId, ask.userId)
              setListNotice(`${displayPeerName} has been blocked.`)
              setOpenId(null)
              setMobileThread(false)
              await loadConversations()
            } else {
              await leaveOpenGroup()
            }
          }}
        />
      )}

      {/* Instagram-style 9:16 camera sheet for direct photo & video capture */}
      <ChatCameraModal
        open={cameraOpen}
        peerName={peerName || 'chat'}
        busy={sending || uploadingName !== null}
        onClose={() => setCameraOpen(false)}
        onSendMedia={sendCapturedPhoto}
        onAttachMedia={attachCapturedPhoto}
      />

      {/* Full-screen in-app photo/video viewer (View-Once protected with FLAG_SECURE) */}
      {lightbox && (
        <div
          className={`chat-lightbox${lightbox.viewOnce ? ' secure' : ''}`}
          role="dialog"
          aria-modal="true"
          aria-label="Media preview"
          onContextMenu={lightbox.viewOnce ? e => e.preventDefault() : undefined}
          onDragStart={lightbox.viewOnce ? e => e.preventDefault() : undefined}
          onClick={event => { if (event.target === event.currentTarget) closeLightbox() }}
        >
          <div className="chat-lightbox-head">
            <div className="chat-lightbox-meta">
              {lightbox.senderName && <b>{lightbox.senderName}</b>}
              {lightbox.createdAt && <small>{relativeTime(lightbox.createdAt)}</small>}
            </div>
            <div className="chat-lightbox-actions">
              {lightbox.viewOnce ? (
                <span className="chat-lightbox-once-pill"><EyeOff size={13} /> 1× View once</span>
              ) : (
                <a
                  className="chat-lightbox-btn"
                  href={lightbox.url}
                  download={lightbox.name || 'media'}
                  aria-label="Download media"
                  title="Download"
                >
                  <Download size={18} />
                </a>
              )}
              <button
                type="button"
                className="chat-lightbox-btn"
                aria-label="Close preview"
                onClick={closeLightbox}
              >
                <X size={20} />
              </button>
            </div>
          </div>
          <div className="chat-lightbox-body" onClick={event => { if (event.target === event.currentTarget) closeLightbox() }}>
            {lightbox.mime?.startsWith('video/') ? (
              <video
                src={lightbox.url}
                className="chat-lightbox-video"
                controls={!lightbox.viewOnce}
                autoPlay
                loop={Boolean(lightbox.viewOnce)}
                playsInline
                disablePictureInPicture={Boolean(lightbox.viewOnce)}
                controlsList={lightbox.viewOnce ? 'nodownload noplaybackrate' : undefined}
                onContextMenu={lightbox.viewOnce ? e => e.preventDefault() : undefined}
                onEnded={() => {
                  if (lightbox.viewOnce) closeLightbox()
                }}
              />
            ) : (
              <img
                src={lightbox.url}
                alt={lightbox.name}
                draggable={!lightbox.viewOnce}
                className={lightboxZoomed && !lightbox.viewOnce ? 'zoomed' : ''}
                onContextMenu={lightbox.viewOnce ? e => e.preventDefault() : undefined}
                onClick={() => {
                  if (!lightbox.viewOnce) setLightboxZoomed(z => !z)
                }}
              />
            )}
            {lightbox.viewOnce && (
              <p className="chat-lightbox-security-note">
                Screenshots, screen recording, and forwarding are blocked.
              </p>
            )}
          </div>
        </div>
      )}

      {/* Portal-anchored contextual menu for conversation rows (viewport-safe on Android & desktop) */}
      {listMenuState && menuConversation && typeof document !== 'undefined' && createPortal(
        <div
          className="chat-list-context-backdrop"
          onMouseDown={event => {
            if (event.target === event.currentTarget && Date.now() - listMenuOpenedAtRef.current > 350) {
              setListMenuState(null)
            }
          }}
          onTouchStart={event => {
            if (event.target === event.currentTarget && Date.now() - listMenuOpenedAtRef.current > 220) {
              event.preventDefault()
              setListMenuState(null)
            }
          }}
          onContextMenu={event => {
            event.preventDefault()
            event.stopPropagation()
          }}
        >
          <div
            ref={listMenuRef}
            className={`chat-list-context-menu origin-${listMenuPos?.originY ?? 'top'}`}
            role="menu"
            aria-label={`Actions for ${menuConversation.peerName}`}
            style={{
              left: `${listMenuPos?.left ?? 16}px`,
              top: `${listMenuPos?.top ?? 80}px`,
              opacity: listMenuPos ? 1 : 0,
              pointerEvents: listMenuPos ? 'auto' : 'none',
            }}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setListMenuState(null)
                void openConversation(menuConversation.id)
              }}
            >
              <MessageCircle size={15}/> <span>Open conversation</span>
            </button>
            {menuConversation.unread > 0 ? (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setListMenuState(null)
                  void applyPrefs(menuConversation.id, 'mark_read')
                }}
              >
                <Check size={15}/> <span>Mark as read</span>
              </button>
            ) : menuConversation.status === 'accepted' ? (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setListMenuState(null)
                  void applyPrefs(menuConversation.id, 'mark_unread')
                }}
              >
                <MessageCircle size={15}/> <span>Mark as unread</span>
              </button>
            ) : null}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setListMenuState(null)
                void applyPrefs(menuConversation.id, menuConversation.pinned ? 'unpin' : 'pin')
              }}
            >
              <Pin size={15}/> <span>{menuConversation.pinned ? 'Unpin conversation' : 'Pin conversation'}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setListMenuState(null)
                void applyPrefs(menuConversation.id, menuConversation.muted ? 'unmute' : 'mute')
              }}
            >
              {menuConversation.muted ? <Bell size={15}/> : <BellOff size={15}/>}
              <span>{menuConversation.muted ? 'Unmute conversation' : 'Mute conversation'}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setListMenuState(null)
                void applyPrefs(menuConversation.id, menuConversation.archived ? 'unarchive' : 'archive')
              }}
            >
              <Download size={15}/> <span>{menuConversation.archived ? 'Unarchive' : 'Archive conversation'}</span>
            </button>
            {menuConversation.kind === 'dm' && menuConversation.peerId && onOpenProfile && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const pid = menuConversation.peerId!
                  setListMenuState(null)
                  onOpenProfile(pid)
                }}
              >
                <UserRound size={15}/> <span>View profile</span>
              </button>
            )}
            {menuConversation.kind === 'group' && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const cid = menuConversation.id
                  setListMenuState(null)
                  void openConversation(cid).then(() => setDetailsOpen(true))
                }}
              >
                <Users size={15}/> <span>View group info</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="danger"
              onClick={() => {
                const cid = menuConversation.id
                setListMenuState(null)
                setConfirmAsk({ kind: 'clear', conversationId: cid })
              }}
            >
              <Trash2 size={15}/> <span>Delete conversation</span>
            </button>
          </div>
        </div>,
        document.body,
      )}

      {threadMenuAnchor && active && typeof document !== 'undefined' && createPortal(
        <div
          className="chat-list-context-backdrop"
          onMouseDown={event => {
            if (event.target === event.currentTarget) setThreadMenuAnchor(null)
          }}
          onTouchStart={event => {
            if (event.target === event.currentTarget && Date.now() - threadMenuOpenedAtRef.current > 220) {
              event.preventDefault()
              setThreadMenuAnchor(null)
            }
          }}
          onContextMenu={event => {
            event.preventDefault()
            event.stopPropagation()
          }}
        >
          <div
            ref={threadMenuRef}
            className={`chat-list-context-menu origin-${threadMenuPos?.originY ?? 'top'}`}
            role="menu"
            aria-label={`Conversation options for ${displayPeerName}`}
            style={{
              left: `${threadMenuPos?.left ?? 16}px`,
              top: `${threadMenuPos?.top ?? 64}px`,
              opacity: threadMenuPos ? 1 : 0,
              pointerEvents: threadMenuPos ? 'auto' : 'none',
            }}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setThreadMenuAnchor(null)
                setSearchOpen(true)
                window.setTimeout(() => threadSearchInputRef.current?.focus(), 60)
              }}
            >
              <Search size={15}/> <span>Search in chat</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setThreadMenuAnchor(null)
                setDetailsOpen(true)
              }}
            >
              <Palette size={15}/> <span>Theme &amp; details</span>
            </button>
            {active.kind === 'dm' && active.peerId && onOpenProfile && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const pid = active.peerId!
                  setThreadMenuAnchor(null)
                  onOpenProfile(pid)
                }}
              >
                <UserRound size={15}/> <span>View profile</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const cid = active.id
                const isPinned = active.pinned
                setThreadMenuAnchor(null)
                void applyPrefs(cid, isPinned ? 'unpin' : 'pin')
              }}
            >
              <Pin size={15}/> <span>{active.pinned ? 'Unpin chat' : 'Pin chat'}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const cid = active.id
                const isMuted = active.muted
                setThreadMenuAnchor(null)
                void applyPrefs(cid, isMuted ? 'unmute' : 'mute')
              }}
            >
              {active.muted ? <Bell size={15}/> : <BellOff size={15}/>}
              <span>{active.muted ? 'Unmute notifications' : 'Mute notifications'}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const cid = active.id
                const isArchived = active.archived
                setThreadMenuAnchor(null)
                void applyPrefs(cid, isArchived ? 'unarchive' : 'archive')
              }}
            >
              <Download size={15}/> <span>{active.archived ? 'Unarchive chat' : 'Archive chat'}</span>
            </button>
            {active.kind === 'dm' && active.peerId && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const pid = active.peerId!
                    setThreadMenuAnchor(null)
                    setReportTarget({
                      label: `chat with ${displayPeerName}`,
                      reportedUserId: pid,
                      excerpt: active.lastPreview ?? '',
                    })
                  }}
                >
                  <Flag size={15}/> <span>Report conversation</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="danger"
                  onClick={() => {
                    const pid = active.peerId!
                    setThreadMenuAnchor(null)
                    setConfirmAsk({ kind: 'block', userId: pid })
                  }}
                >
                  <Ban size={15}/> <span>Block {displayPeerName}</span>
                </button>
              </>
            )}
            {active.kind === 'group' && (
              <button
                type="button"
                role="menuitem"
                className="danger"
                onClick={() => {
                  setThreadMenuAnchor(null)
                  setConfirmAsk({ kind: 'leave' })
                }}
              >
                <LogOut size={15}/> <span>Leave group</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="danger"
              onClick={() => {
                setThreadMenuAnchor(null)
                setConfirmAsk({ kind: 'clear' })
              }}
            >
              <Trash2 size={15}/> <span>Clear chat</span>
            </button>
          </div>
        </div>,
        document.body,
      )}

      {/* Portal-anchored contextual menu & reaction picker for individual messages
          (escapes contain:layout, transforms, and scroll containers on Android) */}
      {msgMenuState && (() => {
        const targetMsg = messages.find(m => m.id === msgMenuState.messageId)
        if (!targetMsg || targetMsg.deletedAt || typeof document === 'undefined') return null
        const mine = targetMsg.senderId === myId
        const hasText = Boolean(targetMsg.body?.trim())
        const hasViewOnce = targetMsg.attachments.some(a => a.viewOnce || a.view_once)
        const canForward = !hasViewOnce && (hasText || targetMsg.attachments.length > 0 || Boolean(targetMsg.sharedKind))
        const createdMs = Date.parse(targetMsg.createdAt)
        const withinEditWindow = Number.isNaN(createdMs) || (Date.now() - createdMs) <= 24 * 60 * 60 * 1000
        const canEdit = mine && hasText && !targetMsg.sharedKind && withinEditWindow
        return createPortal(
          <div
            className="chat-msg-context-backdrop"
            onMouseDown={event => {
              if (event.target === event.currentTarget && Date.now() - msgMenuOpenedAtRef.current > 350) {
                setMsgMenuState(null)
              }
            }}
            onTouchStart={event => {
              if (event.target === event.currentTarget && Date.now() - msgMenuOpenedAtRef.current > 220) {
                event.preventDefault()
                setMsgMenuState(null)
              }
            }}
            onContextMenu={event => {
              event.preventDefault()
              event.stopPropagation()
            }}
          >
            {msgMenuState.mode === 'actions' ? (
              <div
                ref={msgMenuRef}
                className={`chat-msg-menu anchored portal origin-${msgMenuPos?.originY ?? 'bottom'} ${mine ? 'mine' : 'theirs'}`}
                role="menu"
                aria-label="Message actions"
                style={{
                  left: `${msgMenuPos?.left ?? 16}px`,
                  top: `${msgMenuPos?.top ?? 120}px`,
                  opacity: msgMenuPos ? 1 : 0,
                  pointerEvents: msgMenuPos ? 'auto' : 'none',
                }}
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMsgMenuState(null)
                    setEditing(null)
                    setReplyTo(targetMsg)
                    focusComposerSoon()
                  }}
                >
                  <MessageCircle size={14}/> <span>Reply</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => openMsgPicker(targetMsg.id)}
                >
                  <span aria-hidden="true">🙂</span> <span>React</span>
                </button>
                {canForward && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMsgMenuState(null)
                      setForwardFor(targetMsg)
                    }}
                  >
                    <Send size={14}/> <span>Forward</span>
                  </button>
                )}
                {hasText && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const body = targetMsg.body
                      setMsgMenuState(null)
                      void db.copyToClipboard(body).then(failure => {
                        if (failure) setThreadError(failure)
                        else {
                          setThreadError(null)
                          showThreadNotice('Copied to clipboard')
                        }
                      })
                    }}
                  >
                    <FileText size={14}/> <span>Copy text</span>
                  </button>
                )}
                {canEdit && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMsgMenuState(null)
                      setReplyTo(null)
                      setEditing({ id: targetMsg.id, original: targetMsg.body })
                      setDraft(targetMsg.body)
                      focusComposerSoon()
                    }}
                  >
                    <Pencil size={14}/> <span>Edit</span>
                  </button>
                )}
                {!mine && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMsgMenuState(null)
                      setReportTarget({
                        label: `this message from ${targetMsg.senderName}`,
                        reportedUserId: targetMsg.senderId ?? '',
                        excerpt: targetMsg.body.slice(0, 200),
                      })
                    }}
                  >
                    <FlagGlyph/> <span>Report</span>
                  </button>
                )}
                {mine && (
                  <button
                    type="button"
                    role="menuitem"
                    className="danger"
                    onClick={() => {
                      setMsgMenuState(null)
                      setConfirmAsk({ kind: 'unsend', messageId: targetMsg.id })
                    }}
                  >
                    <Trash2 size={14}/> <span>Unsend</span>
                  </button>
                )}
              </div>
            ) : (
              <div
                ref={msgMenuRef}
                className={`chat-msg-menu dm-reaction-picker anchored portal origin-${msgMenuPos?.originY ?? 'bottom'} ${mine ? 'mine' : 'theirs'}`}
                role="menu"
                aria-label="React to message"
                style={{
                  left: `${msgMenuPos?.left ?? 16}px`,
                  top: `${msgMenuPos?.top ?? 120}px`,
                  opacity: msgMenuPos ? 1 : 0,
                  pointerEvents: msgMenuPos ? 'auto' : 'none',
                }}
              >
                {REACTIONS.map(emoji => (
                  <button
                    key={emoji}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMsgMenuState(null)
                      void react(targetMsg, emoji)
                    }}
                  >
                    {emoji}
                  </button>
                ))}
              </div>
            )}
          </div>,
          document.body,
        )
      })()}
    </section>
  )
}

/* small helpers at module scope ------------------------------------------------- */

/** Cached rows only fill gaps — a row realtime already delivered is newer. */
function fillThreadRows(base: ChatMessage[], rows: ChatMessage[]): ChatMessage[] {
  const known = new Set(base.map(item => item.id))
  const missing = rows.filter(item => !known.has(item.id))
  if (!missing.length) return base
  return [...base, ...missing].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

/** message type → human labeler used by the list preview */
function lastPreviewFor(message: ChatMessage): string {
  if (message.deletedAt) return 'Message unsent'
  if (message.isSystem) return message.body
  if (message.sharedKind) {
    return message.sharedKind === 'td_invite'
      ? 'Sent a Truth or Dare invite'
      : message.sharedKind === 'call_log'
        ? (message.body?.trim() || 'Video call')
        : `Sent a ${message.sharedKind}`
  }
  const att0 = message.attachments[0]
  const mime = att0?.mime ?? ''
  if (message.attachments.length > 0 && !message.body) {
    if (att0?.viewOnce || att0?.view_once) return 'Sent a view-once photo'
    if (mime.startsWith('image/')) return 'Sent a photo'
    if (mime.startsWith('video/')) return 'Sent a video'
    if (mime.startsWith('audio/')) return 'Sent a voice message'
    return 'Sent a file'
  }
  return message.body
}

function previewFor(conversation: ChatSummary, myId: string): string {
  const open = conversation.lastPreview?.trim()
  if (!open) return conversation.kind === 'group' ? 'No messages yet — get the group going' : 'Say hi — no messages yet'
  if (conversation.lastSenderId === myId) return `You: ${open}`
  return open
}

/** one bubble row with hover + long-press menus */
function BubbleRow({
  message,
  mine,
  system,
  isGroup,
  highlightId,
  heartFlash,
  myId,
  peerName,
  peerAvatar,
  actionsFor,
  pickerFor,
  onOpenContextMenu,
  onReply,
  onReact,
  onDoubleTapHeart,
  onOpenImage,
  viewOnceReceipts,
  onOpenViewOnce,
  onOpen,
  onOpenShared,
}: {
  message: ChatMessage
  mine: boolean
  system: boolean
  isGroup: boolean
  highlightId: string | null
  heartFlash?: boolean
  myId: string
  peerName: string
  peerAvatar?: string | null
  actionsFor: string | null
  pickerFor: string | null
  onOpenContextMenu: (id: string, anchorEl: HTMLElement | null, mine: boolean, mode?: 'open' | 'toggle') => void
  onReply: (message: ChatMessage) => void
  onReact: (message: ChatMessage, emoji: string) => Promise<void>
  onDoubleTapHeart?: (message: ChatMessage) => void
  onOpenImage?: (info: { url: string; name: string }) => void
  viewOnceReceipts?: Record<string, string>
  onOpenViewOnce?: (message: ChatMessage, attachment: ChatAttachment) => Promise<void>
  onOpen: (message: ChatMessage) => void
  onOpenShared: (message: ChatMessage) => void
}) {
  const rowRef = useRef<HTMLDivElement | null>(null)
  const stackRef = useRef<HTMLDivElement | null>(null)
  const bubbleRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const longPress = useRef<{
    timer: number | null
    moved: boolean
    triggered: boolean
    armed: boolean
    x: number
    y: number
  }>({
    timer: null, moved: false, triggered: false, armed: false, x: 0, y: 0,
  })
  const suppressTapRef = useRef(false)
  const suppressTapTimer = useRef<number | null>(null)
  const lastTapMs = useRef(0)

  /* this row scrolls itself into view when a search hit / quote targets it */
  useEffect(() => {
    if (highlightId === message.id) {
      rowRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }
  }, [highlightId, message.id])

  useEffect(() => () => {
    if (longPress.current.timer) {
      window.clearTimeout(longPress.current.timer)
      longPress.current.timer = null
    }
    if (suppressTapTimer.current) {
      window.clearTimeout(suppressTapTimer.current)
      suppressTapTimer.current = null
    }
  }, [])

  const rowMenuOpen = actionsFor === message.id || pickerFor === message.id

  const [pressing, setPressing] = useState(false)
  const [swipeDx, setSwipeDx] = useState(0)
  const swipeDxRef = useRef(0)
  const [openingOnce, setOpeningOnce] = useState<string | null>(null)

  const markSuppressTap = () => {
    suppressTapRef.current = true
    if (suppressTapTimer.current) window.clearTimeout(suppressTapTimer.current)
    suppressTapTimer.current = window.setTimeout(() => {
      suppressTapRef.current = false
      suppressTapTimer.current = null
    }, 520)
  }

  const startLongPress = (event: React.TouchEvent) => {
    if (system || message.deletedAt) return
    if (event.touches.length > 1) {
      if (longPress.current.timer) {
        window.clearTimeout(longPress.current.timer)
        longPress.current.timer = null
      }
      setPressing(false)
      return
    }
    const touch = event.touches[0]
    if (!touch) return
    if (longPress.current.timer) {
      window.clearTimeout(longPress.current.timer)
      longPress.current.timer = null
    }
    suppressTapRef.current = false
    setPressing(true)
    longPress.current = {
      timer: null,
      moved: false,
      triggered: false,
      armed: false,
      x: touch.clientX,
      y: touch.clientY,
    }
    longPress.current.timer = window.setTimeout(() => {
      if (!longPress.current.moved) {
        longPress.current.triggered = true
        longPress.current.timer = null
        lastTapMs.current = 0
        setPressing(false)
        markSuppressTap()
        tapHaptic(14)
        onOpenContextMenu(
          message.id,
          bubbleRef.current ?? stackRef.current ?? rowRef.current,
          mine,
          'open',
        )
      }
    }, 420)
  }

  const cancelLongPress = (allowSwipeReply = true) => {
    setPressing(false)
    if (longPress.current.timer) {
      window.clearTimeout(longPress.current.timer)
      longPress.current.timer = null
    }
    if (longPress.current.triggered) {
      // Refresh suppression at finger-lift so holding >1s still swallows the synthetic click.
      markSuppressTap()
      lastTapMs.current = 0
      longPress.current.triggered = false
    }
    const finalDx = swipeDxRef.current
    if (finalDx !== 0) {
      swipeDxRef.current = 0
      setSwipeDx(0)
    }
    if (allowSwipeReply && !system && !message.deletedAt && finalDx >= 42) {
      lastTapMs.current = 0
      onReply(message)
    }
  }

  const onTouchMove = (event: React.TouchEvent) => {
    const touch = event.touches[0]
    if (!touch) return
    const dx = touch.clientX - longPress.current.x
    const dy = touch.clientY - longPress.current.y
    if (Math.hypot(dx, dy) > 10) {
      setPressing(false)
      if (longPress.current.timer) {
        window.clearTimeout(longPress.current.timer)
        longPress.current.timer = null
      }
      longPress.current.moved = true
    }
    // 1:1 swipe-right reply gesture with smooth rubber-band resistance past 44px
    if (!system && !message.deletedAt && !longPress.current.triggered && dx > 10 && Math.abs(dx) > Math.abs(dy) * 1.35) {
      const raw = dx - 10
      const damped = raw <= 44 ? raw : 44 + (raw - 44) * 0.35
      const clamped = Math.min(72, Math.round(damped * 10) / 10)
      if (clamped >= 42 && !longPress.current.armed) {
        longPress.current.armed = true
        tapHaptic(8)
      } else if (clamped < 40) {
        longPress.current.armed = false
      }
      swipeDxRef.current = clamped
      setSwipeDx(clamped)
    }
  }

  if (system) {
    return (
      <div className="chat-system-row" ref={rowRef}>
        <span>{message.body}</span>
        <small>{relativeTime(message.createdAt)}</small>
      </div>
    )
  }

  const unsent = Boolean(message.deletedAt)
  const hasMenu = !unsent
  const viewOnceAttachments = message.attachments.filter(a => a.viewOnce || a.view_once)

  const quote = message.parentAuthorName ? { author: message.parentAuthorName, excerpt: message.parentExcerpt ?? '' } : null
  const reactionRows = Object.entries(message.reactions ?? {}).filter(([, ids]) => ids.length > 0)

  const receiveVoice = message.attachments.filter(a => a.mime.startsWith('audio/'))
  const images = message.attachments.filter(a => !(a.viewOnce || a.view_once) && a.mime.startsWith('image/'))
  const videos = message.attachments.filter(a => !(a.viewOnce || a.view_once) && a.mime.startsWith('video/'))
  const files = message.attachments.filter(a => !(a.viewOnce || a.view_once) && !a.mime.startsWith('image/') && !a.mime.startsWith('video/') && !a.mime.startsWith('audio/'))

  return (
    <div
      ref={rowRef}
      className={`chat-bubble-row ${mine ? 'mine' : 'theirs'} ${highlightId === message.id ? 'highlighted' : ''}${swipeDx > 0 ? ' swiping-reply' : ''}${pressing ? ' pressing' : ''}${rowMenuOpen ? ' is-menu-open' : ''}`}
      style={swipeDx > 0 ? { transform: `translate3d(${swipeDx}px, 0, 0)` } : undefined}
      onTouchStart={startLongPress}
      onTouchMove={onTouchMove}
      onTouchEnd={() => cancelLongPress(true)}
      onTouchCancel={() => cancelLongPress(false)}
      onContextMenu={event => {
        if (unsent) return
        event.preventDefault()
        if (longPress.current.timer) {
          window.clearTimeout(longPress.current.timer)
          longPress.current.timer = null
        }
        setPressing(false)
        if (longPress.current.triggered || rowMenuOpen) return
        onOpenContextMenu(
          message.id,
          bubbleRef.current ?? stackRef.current ?? rowRef.current,
          mine,
          'open',
        )
      }}
    >
      {swipeDx > 6 && (
        <span
          className={`chat-swipe-reply-badge${swipeDx >= 42 ? ' armed' : ''}`}
          style={{
            opacity: Math.min(1, swipeDx / 36),
            transform: `translateY(-50%) scale(${Math.min(1, 0.55 + (swipeDx / 44) * 0.45)})`,
          }}
          aria-hidden="true"
        >
          <CornerUpLeft size={13} />
        </span>
      )}
      {!mine && (
        <span className="avatar small">
          <AvatarImage
            src={message.senderAvatarUrl ?? (!isGroup ? peerAvatar : null)}
            fallback={initialsFor(message.senderName, '')}
          />
        </span>
      )}

      {mine && hasMenu && (
        <button
          ref={triggerRef}
          className="chat-msg-actions"
          aria-label="Message options"
          aria-expanded={actionsFor === message.id}
          onClick={event => onOpenContextMenu(message.id, event.currentTarget, mine, 'toggle')}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>
        </button>
      )}

      <div
        className="chat-msg-stack"
        ref={stackRef}
        onClickCapture={event => {
          if (suppressTapRef.current) {
            event.preventDefault()
            event.stopPropagation()
          }
        }}
      >
        {isGroup && !mine && <small className="chat-sender">{message.senderName}</small>}

        {quote && (
          <button className="chat-quote" onClick={() => onOpen(message)}>
            <b>{quote.author === 'Message unsent' ? 'Unsent message' : quote.author}</b>
            <small>{quote.excerpt}</small>
          </button>
        )}

        {unsent ? (
          <div className={`chat-bubble unsent ${mine ? 'mine' : 'theirs'}`}>
            <p>{mine ? 'You unsent a message' : `${isGroup ? message.senderName : peerName} unsent a message`}</p>
          </div>
        ) : (
          <div
            ref={bubbleRef}
            className={`chat-bubble media-bubble ${mine ? 'mine' : 'theirs'}${heartFlash ? ' heart-pop' : ''}`}
            onDoubleClick={() => onDoubleTapHeart?.(message)}
            onTouchEnd={e => {
              if (
                longPress.current.moved
                || longPress.current.triggered
                || suppressTapRef.current
                || rowMenuOpen
              ) return
              // Ignore double-tap checks inside image/video/audio interactive children
              const target = e.target as HTMLElement | null
              if (target?.closest('button, a, video, audio')) return
              const now = Date.now()
              if (now - lastTapMs.current < 290) {
                lastTapMs.current = 0
                onDoubleTapHeart?.(message)
              } else {
                lastTapMs.current = now
              }
            }}
          >
            {heartFlash && (
              <span className="chat-double-heart" aria-hidden="true">
                <Heart size={28} fill="currentColor" />
              </span>
            )}
            {message.sharedKind ? (
              <ChatSharedCard
                message={message}
                onOpen={onOpenShared}
              />
            ) : null}

            {viewOnceAttachments.map(att => {
              const receipt = viewOnceReceipts?.[`${message.id}:${att.path}`]
              const opened = Boolean(receipt)
              const isVideo = att.mime.startsWith('video/')
              if (mine) {
                return (
                  <div key={att.path} className={`chat-view-once-pill${opened ? ' opened' : ''}`}>
                    {opened ? <Eye size={15}/> : <EyeOff size={15}/>}
                    <div>
                      <b>{isVideo ? '1× Video' : '1× Photo'}</b>
                      <small>{opened ? 'Opened' : 'Sent · View once'}</small>
                    </div>
                  </div>
                )
              }
              return (
                <button
                  key={att.path}
                  type="button"
                  className={`chat-view-once-pill${opened ? ' opened' : ''}`}
                  disabled={opened || openingOnce === att.path}
                  onClick={() => {
                    if (opened || !onOpenViewOnce) return
                    setOpeningOnce(att.path)
                    void onOpenViewOnce(message, att).finally(() => setOpeningOnce(null))
                  }}
                >
                  {opened ? <Eye size={15}/> : <EyeOff size={15}/>}
                  <div>
                    <b>{opened ? 'Opened' : (openingOnce === att.path ? 'Opening…' : (isVideo ? 'View video (1×)' : 'View photo (1×)'))}</b>
                    <small>{opened ? (isVideo ? 'View-once video expired' : 'View-once photo expired') : 'Tap to open securely'}</small>
                  </div>
                </button>
              )
            })}

            {images.length > 0 && (
              <div className={`chat-att-grid count-${Math.min(images.length, 4)}`}>
                {images.map(att => <ChatImageCell key={att.path} attachment={att} onOpen={onOpenImage} />)}
              </div>
            )}

            {videos.map(att => <ChatVideoCell key={att.path} attachment={att} />)}

            {receiveVoice.map(att => <VoiceBubble key={att.path} attachment={att} />)}

            {files.map(att => <ChatFileRow key={att.path} attachment={att} />)}

            {message.body?.trim() && message.sharedKind !== 'call_log' && <p>{message.body}</p>}
            <small>{relativeTime(message.createdAt)}{message.editedAt ? ' · edited' : ''}</small>
          </div>
        )}

        {reactionRows.length > 0 && (
          <div className="chat-reaction-row">
            {reactionRows.map(([emoji, ids]) => (
              <button
                key={emoji}
                className={ids.includes(myId) ? 'mine' : ''}
                onClick={() => void onReact(message, emoji)}
                title={ids.includes(myId) ? 'Remove your reaction' : 'React too'}
              >
                <span>{emoji}</span><i>{ids.length}</i>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* peers' messages get the menu too — previously only reachable by
          long-press with no trigger at all on desktop */}
      {!mine && hasMenu && (
        <button
          ref={triggerRef}
          className="chat-msg-actions"
          aria-label="Message options"
          aria-expanded={actionsFor === message.id}
          onClick={event => onOpenContextMenu(message.id, event.currentTarget, mine, 'toggle')}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>
        </button>
      )}
    </div>
  )
}

function FlagGlyph() {
  return <span aria-hidden="true">⚑</span>
}

/** confirmation for destructive actions: unsend / clear chat for me / leave */
function ConfirmDialog({
  ask,
  peerName,
  onClose,
  onConfirm,
}: {
  ask: ConfirmKind
  peerName: string
  onClose: () => void
  onConfirm: () => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const copy = ask.kind === 'unsend'
    ? {
        title: 'Unsend this message?',
        body: 'Everyone here will see “Message unsent” in its place. Reactions, replies and quotes stay put.',
        confirm: 'Unsend',
      }
    : ask.kind === 'clear'
      ? {
          title: 'Clear this chat for me?',
          body: 'Your copy of the history disappears from this chat. Nobody else is affected, and this cannot be undone.',
          confirm: 'Clear',
        }
      : ask.kind === 'block'
        ? {
            title: `Block ${peerName || 'this person'}?`,
            body: 'They will no longer be able to message you or interact with your posts. You can unblock anytime in Safety Centre.',
            confirm: 'Block',
          }
      : {
          title: `Leave ${peerName || 'this chat'}?`,
          body: 'You stop receiving messages from this conversation. This cannot be undone.',
          confirm: 'Leave',
        }
  return (
    <div
      className="overlay"
      onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}
    >
      <section className="dm-details-modal confirm-modal" role="alertdialog" aria-modal="true" aria-label={copy.title}>
        <h2>{copy.title}</h2>
        <p className="confirm-body">{copy.body}</p>
        <div className="confirm-actions">
          <button className="secondary-button" onClick={onClose} disabled={busy}>Keep</button>
          <button
            className="secondary-button danger"
            disabled={busy}
            onClick={() => { setBusy(true); void onConfirm().catch(() => setBusy(false)) }}
          >{busy ? <span className="mini-spinner"/> : copy.confirm}</button>
        </div>
      </section>
    </div>
  )
}

/** images: signed URL once per row, click opens the full-size in-app lightbox */
function ChatImageCell({
  attachment,
  onOpen,
}: {
  attachment: ChatAttachment
  onOpen?: (info: { url: string; name: string }) => void
}) {
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const retriedRef = useRef(false)

  useEffect(() => {
    let alive = true
    retriedRef.current = false
    setFailed(false)
    db.chatAttachmentUrls([attachment.path]).then(map => {
      if (!alive) return
      const url = map[attachment.path]
      if (url) setSrc(url)
      else setFailed(true)
    })
    return () => { alive = false }
  }, [attachment.path])

  const handleImgError = () => {
    if (retriedRef.current) { setFailed(true); return }
    retriedRef.current = true
    void db.refreshChatAttachmentUrl(attachment.path).then(fresh => {
      if (fresh) setSrc(fresh)
      else setFailed(true)
    })
  }

  if (failed) return <span className="chat-att-cell missing" aria-label="Image unavailable">No preview</span>
  if (!src) return <span className="chat-att-cell loading"><span className="mini-spinner"/></span>
  if (onOpen) {
    return (
      <button
        type="button"
        className="chat-att-cell image"
        aria-label={`View ${attachment.name || 'photo'}`}
        onClick={() => onOpen({ url: src, name: attachment.name })}
      >
        <img src={src} alt={attachment.name} onError={handleImgError} />
      </button>
    )
  }
  return (
    <a className="chat-att-cell image" href={src} target="_blank" rel="noreferrer">
      <img src={src} alt={attachment.name} onError={handleImgError} />
    </a>
  )
}

/** preview of a finished recording, living in the composer: play/pause,
 *  seekable waveform, real duration even without a header, Send uploads +
 *  sends in one step, Discard releases everything */
function VoicePreviewPanel({
  preview,
  busy,
  onSend,
  onDiscard,
}: {
  preview: VoicePreview
  busy: boolean
  onSend: () => void
  onDiscard: () => void
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const [playing, setPlaying] = useState(false)
  const [fraction, setFraction] = useState(0)
  const [duration, setDuration] = useState<number>(preview.seconds)
  const [wave, setWave] = useState<number[] | null>(null)

  useEffect(() => {
    let alive = true
    decodeVoiceMeta(preview.blob).then(meta => {
      if (!alive || !meta) return
      setDuration(meta.duration)
      setWave(meta.wave)
    })
    return () => {
      alive = false
      const audio = audioRef.current
      if (audio) {
        audio.pause()
        audio.src = ''
        unlinkVoiceAudio(audio)
      }
    }
  }, [preview])

  const seek = (fraction0: number) => {
    const audio = audioRef.current
    if (!audio) return
    audio.currentTime = Math.min(0.99 * duration, Math.max(0, fraction0) * duration)
    setFraction(fraction0)
  }

  return (
    <div className="chat-voice-preview" aria-label="Voice note preview">
      <button
        className="chat-voice-btn"
        aria-label={playing ? 'Pause preview' : 'Play preview'}
        disabled={busy}
        onClick={() => {
          const audio = audioRef.current
          if (!audio) return
          if (playing) audio.pause()
          else {
            pauseOtherVoices(audio)
            void audio.play()
          }
        }}
      >
        {playing ? <Square size={15}/> : <Play size={15}/>}
      </button>
      <button
        className="chat-voice-bar"
        aria-label="Seek inside the recording"
        onClick={event => {
          const rect = event.currentTarget.getBoundingClientRect()
          seek(Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)))
        }}
      >
        {wave
          ? wave.map((peak, index) => (
            <i key={index} className={index / wave.length <= fraction ? 'on' : ''} style={{ height: `${18 + peak * 82}%` }}/>
          ))
          : <span className="chat-voice-track"><i style={{ width: `${Math.round(fraction * 100)}%` }}/></span>}
      </button>
      <small>{voiceDurationLabel(duration)}</small>
      <span className="flex-spacer"/>
      <button
        className="icon-button chat-tool danger"
        aria-label="Discard voice note"
        disabled={busy}
        onClick={onDiscard}
      ><Trash2 size={15}/></button>
      <button
        className="chat-send"
        aria-label={busy ? 'Sending voice note' : 'Send voice note'}
        disabled={busy}
        onClick={onSend}
      >{busy ? <span className="mini-spinner"/> : <Send size={16}/>}</button>
      <audio
        ref={audioRef}
        src={preview.url}
        onPlay={event => {
          const audio = event.currentTarget
          pauseOtherVoices(audio)
          setPlaying(true)
          if (Number.isFinite(audio.duration) && audio.duration > 0) setDuration(audio.duration)
        }}
        onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setFraction(0) }}
        onTimeUpdate={event => {
          const audio = event.currentTarget
          if (audio.duration && Number.isFinite(audio.duration)) {
            setFraction(audio.currentTime / audio.duration)
            setDuration(audio.duration)
          }
        }}
      />
    </div>
  )
}

/** a voice bubble: play/pause, seekable progress, honest duration even for
 *  MediaRecorder webm files (their duration header is missing), retry on
 *  failure, and it never plays over another voice note */
function VoiceBubble({ attachment }: { attachment: ChatAttachment }) {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [fraction, setFraction] = useState(0)
  const [duration, setDuration] = useState<number | null>(null)
  const [wave, setWave] = useState<number[] | null>(null)
  const [rate, setRate] = useState<1 | 1.5 | 2>(1)

  const cycleRate = () => {
    const next: 1 | 1.5 | 2 = rate === 1 ? 1.5 : rate === 1.5 ? 2 : 1
    setRate(next)
    if (audioRef.current) audioRef.current.playbackRate = next
  }

  useEffect(() => {
    let alive = true
    setSrc(null)
    db.chatAttachmentUrls([attachment.path]).then(map => {
      if (!alive) return
      const url = map[attachment.path]
      if (url) setSrc(url)
      else setFailed(true)
    })
    return () => { alive = false }
  }, [attachment.path, attempt])

  /* leaving the thread (or unmounting any bubble) releases the player */
  useEffect(() => () => {
    const audio = audioRef.current
    if (audio) {
      audio.pause()
      audio.src = ''
    }
    if (audio) unlinkVoiceAudio(audio)
  }, [])

  /* decode stored audio once for crisp waveform bars + WebM duration fallback */
  const ensureDuration = useCallback(async () => {
    if (wave != null || !src) return
    const meta = await decodeVoiceMeta(src)
    if (!meta) return
    setDuration(prev => prev ?? meta.duration)
    setWave(meta.wave)
  }, [wave, src])

  if (failed) {
    return (
      <div className="chat-voice failed">
        Voice note unavailable.
        <button className="link-button" onClick={() => { setFailed(false); setAttempt(n => n + 1) }}>Retry</button>
      </div>
    )
  }
  if (!src) return <div className="chat-voice"><span className="mini-spinner"/></div>

  const seek = (fraction0: number) => {
    const audio = audioRef.current
    if (!audio) return
    const total = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : duration
    if (total && Number.isFinite(total)) {
      audio.currentTime = Math.min(0.98 * total, Math.max(0, fraction0) * total)
      setFraction(fraction0)
    }
  }

  return (
    <div className="chat-voice">
      <button
        className="chat-voice-btn"
        aria-label={playing ? 'Pause voice message' : 'Play voice message'}
        onClick={() => {
          const audio = audioRef.current
          if (!audio) return
          if (playing) audio.pause()
          else {
            pauseOtherVoices(audio)
            void audio.play()
          }
        }}
      >
        {playing ? <Square size={15}/> : <Play size={15}/>}
      </button>
      <button
        className="chat-voice-bar"
        aria-label="Seek inside the voice message"
        onClick={event => {
          const rect = event.currentTarget.getBoundingClientRect()
          seek(Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)))
        }}
      >
        {wave
          ? wave.map((peak, index) => (
            <i key={index} className={index / wave.length <= fraction ? 'on' : ''} style={{ height: `${18 + peak * 82}%` }}/>
          ))
          : <span className="chat-voice-track"><i style={{ width: `${Math.round(fraction * 100)}%` }}/></span>}
      </button>
      <small>{voiceDurationLabel(duration ?? undefined)}</small>
      <button
        type="button"
        className="chat-voice-speed"
        aria-label={`Playback speed ${rate}x`}
        onClick={cycleRate}
      >
        {rate}×
      </button>
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        onPlay={event => {
          const audio = event.currentTarget
          audio.playbackRate = rate
          pauseOtherVoices(audio)
          setPlaying(true)
          void ensureDuration()
        }}
        onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setFraction(0) }}
        onTimeUpdate={event => {
          const audio = event.currentTarget
          if (audio.duration && Number.isFinite(audio.duration)) {
            setFraction(audio.currentTime / audio.duration)
          }
        }}
        onLoadedMetadata={event => {
          const value = event.currentTarget.duration
          if (Number.isFinite(value) && value > 0) setDuration(value)
          else void ensureDuration()
        }}
        onError={() => setFailed(true)}
      />
    </div>
  )
}

/** files: name + size + open/download through a short-lived signed URL */
function ChatFileRow({ attachment }: { attachment: ChatAttachment }) {
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let alive = true
    db.chatAttachmentUrls([attachment.path]).then(map => {
      if (!alive) return
      const url = map[attachment.path]
      if (url) setSrc(url)
      else setFailed(true)
    })
    return () => { alive = false }
  }, [attachment.path])

  return (
    <span className="chat-att-file">
      <FileText size={15}/>
      <span className="chat-att-file-copy">
        <b>{attachment.name}</b>
        <small>{attachment.size > 1024 * 1024 ? `${(attachment.size / (1024 * 1024)).toFixed(1)} MB` : `${Math.round(attachment.size / 1024)} KB`}</small>
      </span>
      {src && <a href={src} target="_blank" rel="noreferrer" aria-label={`Open ${attachment.name}`}><Download size={15}/></a>}
      {failed && <small className="chat-voice failed">Unavailable</small>}
    </span>
  )
}

/** videos: signed URL per attachment, automatic expiry refresh, honest failure state */
function ChatVideoCell({ attachment }: { attachment: ChatAttachment }) {
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const retriedRef = useRef(false)

  useEffect(() => {
    let alive = true
    retriedRef.current = false
    setFailed(false)
    db.chatAttachmentUrls([attachment.path]).then(map => {
      if (!alive) return
      const url = map[attachment.path]
      if (url) setSrc(url)
      else setFailed(true)
    })
    return () => { alive = false }
  }, [attachment.path])

  if (failed) return <span className="chat-att-video missing">Video unavailable</span>
  if (!src) return <span className="chat-att-video loading"><span className="mini-spinner"/></span>
  return (
    <video
      src={src}
      controls
      preload="metadata"
      playsInline
      className="chat-att-video"
      onError={() => {
        if (retriedRef.current) { setFailed(true); return }
        retriedRef.current = true
        void db.refreshChatAttachmentUrl(attachment.path).then(fresh => {
          if (fresh) setSrc(fresh)
          else setFailed(true)
        })
      }}
    />
  )
}

function composeQuote(message: ChatMessage): string {
  if (message.deletedAt) return 'Unsent message'
  if (message.sharedKind) {
    return message.sharedTitle ?? (message.sharedKind === 'td_invite' ? 'Truth or Dare Invite' : `Sent a ${message.sharedKind}`)
  }
  const attachment = message.attachments[0]
  if (attachment) {
    const caption = message.body.trim().slice(0, 60)
    const label = (attachment.viewOnce || attachment.view_once)
      ? (attachment.mime.startsWith('video/') ? '🔒 1× View-once video' : '🔒 1× View-once photo')
      : attachment.mime.startsWith('image/')
        ? '📷 Photo'
        : attachment.mime.startsWith('video/')
          ? '🎬 Video'
          : attachment.mime.startsWith('audio/')
            ? '🎙️ Voice message'
            : `📎 ${attachment.name}`
    return caption ? `${label} · ${caption}` : label
  }
  return message.body.slice(0, 90)
}

/** the receipt line: Sent / Seen on my own newest message */
function messageReceiptSlot(message: ChatMessage | undefined, identity: Identity) {
  if (!message || message.senderId !== identity.id || message.deletedAt) return null
  const dmSeen = message.seenCount > 0
  return (
    <div className="chat-receipt" role="status">
      <small>{dmSeen ? 'Seen' : 'Sent'}</small>
    </div>
  )
}

/** forwarding: pick chats, files are copied conversation-side by the data layer */
function ForwardDialog({
  message,
  conversations,
  busy,
  onClose,
  onSend,
}: {
  message: ChatMessage
  conversations: ChatSummary[]
  busy: boolean
  onClose: () => void
  onSend: (targetIds: string[], note: string) => void
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [note, setNote] = useState('')

  return (
    <div className="overlay" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
      <section className="dm-details-modal" role="dialog" aria-modal="true" aria-label="Forward message">
        <button className="modal-close icon-button" onClick={onClose} aria-label="Close"><X size={20}/></button>
        <h2>Forward message</h2>
        <div className="dm-details-head">
          <span className="chat-bubble forwarded-preview">{message.body ? message.body.slice(0, 120) : message.sharedTitle ?? (message.attachments[0]?.name ?? 'An attachment')}</span>
        </div>

        <div className="dm-member-list">
          {conversations.length === 0 && (
            <div className="chats-hint">No other chats to forward to — accept a chat request or create a group first.</div>
          )}
          {conversations.map(conversation => (
            <button
              key={conversation.id}
              className={`dm-member-row clickable ${selected.has(conversation.id) ? 'checked' : ''}`}
              onClick={() => setSelected(current => {
                const next = new Set(current)
                if (next.has(conversation.id)) next.delete(conversation.id)
                else next.add(conversation.id)
                return next
              })}
            >
              <span className={`avatar ${conversation.kind === 'group' ? 'group' : ''}`}>
                <AvatarImage src={conversation.peerAvatar} fallback={initialsFor(conversation.peerName, conversation.peerUsername)} />
              </span>
              <span className="dm-member-copy">
                <b>{conversation.peerName}</b>
                <small>{conversation.lastPreview?.slice(0, 40) ?? (conversation.kind === 'group' ? 'Group' : 'Direct message')}</small>
              </span>
              <span className="share-recipient-tick" aria-hidden="true"><Check size={14}/></span>
            </button>
          ))}
        </div>

        {selected.size > 0 && (
          <label className="share-note">
            Optional note
            <input
              value={note}
              maxLength={2000}
              placeholder="Add your own words (optional)…"
              onChange={event => setNote(event.target.value)}
            />
          </label>
        )}

        <div className="wizard-actions inline">
          <button className="secondary-button" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="primary-button" disabled={busy || selected.size === 0} onClick={() => onSend([...selected], note)}>
            {busy ? <span className="mini-spinner"/> : selected.size === 0 ? 'Choose chats' : `Forward to ${selected.size}`}
          </button>
        </div>
        {selected.size > 0 && message.attachments.length > 0 && (
          <small className="dm-forward-hint">Files are copied into each receiving chat’s own private folder — originals stay untouched.</small>
        )}
      </section>
    </div>
  )
}

