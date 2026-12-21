import { supabase } from './supabase'
import {
  chatAttachmentUrls,
  fetchChatPins,
  fetchChatThreadPage,
  friendlyMessage,
  getCacheScope,
  writeChatPins,
} from './db'
import * as clientCache from './cache'
import { prefetchPublicImages } from './mediaCache'
import { prefetchSignedMedia } from './signedMedia'

/**
 * Typed data access for Communities (migration 0016).
 *
 * Communities live in the evolved legacy `clubs` table; membership in
 * `club_members`; posts reuse `posts.community_id`; events reuse the legacy
 * `events`/`event_rsvps` tables; chat reuses the existing conversations
 * (kind = 'club'); resources live in the private `resources` storage bucket.
 * Every mutation with authority behind it goes through a security-definer RPC,
 * and every error surfaces raw here — the UI never pretends a write succeeded.
 */

export type CommunityScope = 'global' | 'college' | 'group' | 'department'
export type CommunityPrivacy = 'public' | 'private' | 'hidden'

export const COMMUNITY_CATEGORIES = [
  'Academics',
  'Technology',
  'Projects',
  'Careers and Placements',
  'Clubs and Societies',
  'Campus Life',
  'Gaming',
  'Arts and Creativity',
  'Sports and Fitness',
  'Lifestyle',
  'Other',
] as const

export const MAX_RESOURCE_BYTES = 25 * 1024 * 1024

/** Must mirror the community_resources_filetype_check in 0016. */
const ALLOWED_RESOURCE_EXTENSIONS = [
  'pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'csv', 'txt', 'md', 'zip',
  'png', 'jpg', 'jpeg', 'gif', 'ipynb',
]

/** Explicitly reject active/executable MIME types even when renamed. */
const BLOCKED_RESOURCE_MIME_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'application/x-msdownload',
  'application/x-msdos-program',
  'application/x-sh',
  'image/svg+xml',
])

/** Build the canonical #c/<slug> link expected by App.tsx and nativeNavigation.ts. */
export function buildCommunityShareUrl(
  slug: string,
  origin: string,
  pathname = '/',
): string {
  const cleanOrigin = origin.replace(/\/+$/, '')
  const cleanPath = pathname.startsWith('/') ? pathname : `/${pathname}`
  const cleanSlug = encodeURIComponent(slug.trim().toLowerCase())
  return `${cleanOrigin}${cleanPath}#c/${cleanSlug}`
}

export interface CommunitySummary {
  id: string
  slug: string
  name: string
  description: string
  logo_url: string | null
  cover_image_url: string | null
  category: string
  privacy: CommunityPrivacy
  scope: CommunityScope
  college_id: string | null
  college_name: string | null
  college_short_name: string | null
  member_count: number
  recent_post_at: string | null
  my_status: string | null
  my_role: string | null
  created_at: string
  created_by: string | null
  creator_name: string | null
}

export interface CommunityDetail {
  id: string
  slug: string
  name: string
  description: string
  logo_url: string | null
  cover_image_url: string | null
  category: string
  privacy: CommunityPrivacy
  scope: CommunityScope
  rules: string
  college_id: string | null
  college_name: string | null
  college_short_name: string | null
  member_count: number
  post_count: number
  event_count: number
  creator_id: string | null
  creator_name: string | null
  creator_username: string | null
  my_status: string | null
  my_role: string | null
  archived: boolean
  created_at: string
}

export interface CommunityMemberRow {
  user_id: string
  username: string | null
  display_name: string | null
  avatar_url: string | null
  is_verified: boolean | null
  role: string
  status: string
  joined_at: string
}

export interface JoinRequestRow {
  user_id: string
  username: string | null
  display_name: string | null
  avatar_url: string | null
  requested_at: string
}

export interface InviteSummary {
  invite_id: string
  club_id: string
  club_name: string
  club_slug: string | null
  club_privacy: string
  invited_by: string | null
  invited_by_username: string | null
  created_at: string
}

export interface CommunityFeedRow {
  id: string
  body: string
  kind: string
  media_urls: string[] | null
  is_anonymous: boolean
  created_at: string
  edited_at: string | null
  author_id: string | null
  author_display_name: string | null
  author_username: string | null
  author_avatar_url: string | null
  author_is_verified: boolean | null
  college_id: string | null
  college_short_name: string | null
  like_count: number | string | null
  comment_count: number | string | null
  liked_by_me: boolean
  is_pinned: boolean
}

export interface ResourceRow {
  id: string
  title: string
  description: string
  link_url: string
  file_name: string | null
  mime_type: string | null
  file_size: number | null
  storage_path: string | null
  created_at: string
  uploader_id: string
  uploader_name: string | null
  uploader_username: string | null
  mine: boolean
}

export interface CommunityEventRow {
  id: string
  title: string
  description: string
  venue: string | null
  cover_url: string | null
  registration_url: string | null
  starts_at: string
  ends_at: string | null
  capacity: number | null
  going_count: number
  interested_count: number
  my_status: string | null
  is_organizer: boolean
  created_by: string | null
  creator_name: string | null
  past: boolean
  cancelled: boolean
}

const COMMUNITY_DETAIL_INDEX = 'campus.community.threads.v1'
const COMMUNITY_DETAIL_KEEP = 30
const COMMUNITY_FEED_MAX_ROWS = 30

type CommunityIndexEntry = { id: string; t: number }

export function communitiesListKey(params: ListCommunitiesParams = {}): string {
  return `communities:${JSON.stringify({
    q: params.query ?? '',
    scope: params.scope ?? 'any',
    category: params.category ?? 'any',
    college: params.collegeId ?? null,
    membership: params.membership ?? 'any',
    sort: params.sort ?? 'popular',
    limit: params.limit ?? 24,
    offset: params.offset ?? 0,
  })}`
}

function communitySliceKey(slice: 'detail' | 'feed' | 'chatId' | 'resources' | 'events' | 'members', clubId: string): string {
  return `community:${slice}:${clubId}`
}

function touchCommunityIndex(clubId: string): void {
  if (!clubId || typeof localStorage === 'undefined') return
  try {
    const raw = localStorage.getItem(COMMUNITY_DETAIL_INDEX)
    const list = raw ? (JSON.parse(raw) as CommunityIndexEntry[]) : []
    const next = [{ id: clubId, t: Date.now() }, ...list.filter(entry => entry.id !== clubId)]
    for (const stale of next.slice(COMMUNITY_DETAIL_KEEP)) {
      void dropCommunityCache(stale.id)
    }
    localStorage.setItem(COMMUNITY_DETAIL_INDEX, JSON.stringify(next.slice(0, COMMUNITY_DETAIL_KEEP)))
  } catch { /* best-effort quota hygiene */ }
}

/** Drop every cached slice for a club (used on leave, ban, or LRU eviction). */
export async function dropCommunityCache(clubId: string): Promise<void> {
  if (!clubId) return
  const scope = getCacheScope()
  await Promise.all([
    clientCache.drop(communitySliceKey('detail', clubId), scope),
    clientCache.drop(communitySliceKey('feed', clubId), scope),
    clientCache.drop(communitySliceKey('chatId', clubId), scope),
    clientCache.drop(communitySliceKey('resources', clubId), scope),
    clientCache.drop(communitySliceKey('events', clubId), scope),
    clientCache.drop(communitySliceKey('members', clubId), scope),
  ])
  if (typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(COMMUNITY_DETAIL_INDEX)
      if (raw) {
        const filtered = (JSON.parse(raw) as CommunityIndexEntry[]).filter(entry => entry.id !== clubId)
        localStorage.setItem(COMMUNITY_DETAIL_INDEX, JSON.stringify(filtered))
      }
    } catch { /* ignore */ }
  }
}

export function peekCommunitiesList(params: ListCommunitiesParams = {}): CommunitySummary[] | null {
  return clientCache.peek<CommunitySummary[]>(communitiesListKey(params), getCacheScope())?.value ?? null
}

export async function readCommunitiesList(params: ListCommunitiesParams = {}): Promise<CommunitySummary[]> {
  const hit = await clientCache.get<CommunitySummary[]>(communitiesListKey(params), getCacheScope())
  return hit?.value ?? []
}

export function subscribeCommunitiesList(
  params: ListCommunitiesParams,
  cb: (rows: CommunitySummary[]) => void,
): () => void {
  return clientCache.subscribe<CommunitySummary[]>(communitiesListKey(params), cb, getCacheScope())
}

export function peekMyInvites(): InviteSummary[] | null {
  return clientCache.peek<InviteSummary[]>('communities:invites', getCacheScope())?.value ?? null
}

export async function readMyInvites(): Promise<InviteSummary[]> {
  const hit = await clientCache.get<InviteSummary[]>('communities:invites', getCacheScope())
  return hit?.value ?? []
}

export function peekCommunityDetail(clubId: string): CommunityDetail | null {
  if (!clubId) return null
  return clientCache.peek<CommunityDetail>(communitySliceKey('detail', clubId), getCacheScope())?.value ?? null
}

export async function readCommunityDetail(clubId: string): Promise<CommunityDetail | null> {
  if (!clubId) return null
  const hit = await clientCache.get<CommunityDetail>(communitySliceKey('detail', clubId), getCacheScope())
  return hit?.value ?? null
}

export function writeCommunityDetail(clubId: string, detail: CommunityDetail): void {
  if (!clubId) return
  void clientCache.set(communitySliceKey('detail', clubId), detail, getCacheScope())
  touchCommunityIndex(clubId)
}

export function peekCommunityFeed(clubId: string): CommunityFeedRow[] | null {
  if (!clubId) return null
  return clientCache.peek<CommunityFeedRow[]>(communitySliceKey('feed', clubId), getCacheScope())?.value ?? null
}

export async function readCommunityFeed(clubId: string): Promise<CommunityFeedRow[]> {
  if (!clubId) return []
  const hit = await clientCache.get<CommunityFeedRow[]>(communitySliceKey('feed', clubId), getCacheScope())
  return hit?.value ?? []
}

export function writeCommunityFeed(clubId: string, rows: CommunityFeedRow[]): void {
  if (!clubId) return
  void clientCache.set(communitySliceKey('feed', clubId), rows.slice(0, COMMUNITY_FEED_MAX_ROWS), getCacheScope())
  touchCommunityIndex(clubId)
}

export function peekCommunityChatId(clubId: string): string | null {
  if (!clubId) return null
  return clientCache.peek<string>(communitySliceKey('chatId', clubId), getCacheScope())?.value ?? null
}

export async function readCommunityChatId(clubId: string): Promise<string | null> {
  if (!clubId) return null
  const hit = await clientCache.get<string>(communitySliceKey('chatId', clubId), getCacheScope())
  return hit?.value ?? null
}

export function writeCommunityChatId(clubId: string, conversationId: string): void {
  if (!clubId || !conversationId) return
  void clientCache.set(communitySliceKey('chatId', clubId), conversationId, getCacheScope())
  touchCommunityIndex(clubId)
}

export function peekCommunityResources(clubId: string): ResourceRow[] | null {
  if (!clubId) return null
  return clientCache.peek<ResourceRow[]>(communitySliceKey('resources', clubId), getCacheScope())?.value ?? null
}

export async function readCommunityResources(clubId: string): Promise<ResourceRow[]> {
  if (!clubId) return []
  const hit = await clientCache.get<ResourceRow[]>(communitySliceKey('resources', clubId), getCacheScope())
  return hit?.value ?? []
}

export function writeCommunityResources(clubId: string, rows: ResourceRow[]): void {
  if (!clubId) return
  void clientCache.set(communitySliceKey('resources', clubId), rows, getCacheScope())
  touchCommunityIndex(clubId)
}

export function peekCommunityEvents(clubId: string): CommunityEventRow[] | null {
  if (!clubId) return null
  return clientCache.peek<CommunityEventRow[]>(communitySliceKey('events', clubId), getCacheScope())?.value ?? null
}

export async function readCommunityEvents(clubId: string): Promise<CommunityEventRow[]> {
  if (!clubId) return []
  const hit = await clientCache.get<CommunityEventRow[]>(communitySliceKey('events', clubId), getCacheScope())
  return hit?.value ?? []
}

export function writeCommunityEvents(clubId: string, rows: CommunityEventRow[]): void {
  if (!clubId) return
  void clientCache.set(communitySliceKey('events', clubId), rows, getCacheScope())
  touchCommunityIndex(clubId)
}

export function peekCommunityMembers(clubId: string): CommunityMemberRow[] | null {
  if (!clubId) return null
  return clientCache.peek<CommunityMemberRow[]>(communitySliceKey('members', clubId), getCacheScope())?.value ?? null
}

export async function readCommunityMembers(clubId: string): Promise<CommunityMemberRow[]> {
  if (!clubId) return []
  const hit = await clientCache.get<CommunityMemberRow[]>(communitySliceKey('members', clubId), getCacheScope())
  return hit?.value ?? []
}

export function writeCommunityMembers(clubId: string, rows: CommunityMemberRow[]): void {
  if (!clubId) return
  void clientCache.set(communitySliceKey('members', clubId), rows, getCacheScope())
  touchCommunityIndex(clubId)
}

export interface ListCommunitiesParams {
  query?: string
  scope?: 'any' | CommunityScope
  category?: string
  collegeId?: string | null
  membership?: 'any' | 'member'
  sort?: 'popular' | 'new' | 'relevant'
  limit?: number
  offset?: number
}

export async function listCommunities(params: ListCommunitiesParams = {}): Promise<CommunitySummary[]> {
  // Browsing lists change slowly and carry per-viewer membership flags, so the
  // cache is short-lived and scoped to the signed-in account.
  const key = communitiesListKey(params)
  return clientCache.cached(key, async () => {
    if (!supabase) throw new Error('CAMPUS is not connected.')
    const { data, error } = await supabase.rpc('list_clubs', {
      p_query: params.query ?? '',
      p_scope: params.scope ?? 'any',
      p_category: params.category ?? 'any',
      p_college_id: params.collegeId ?? null,
      p_membership: params.membership ?? 'any',
      p_sort: params.sort ?? 'popular',
      p_limit: params.limit ?? 24,
      p_offset: params.offset ?? 0,
    })
    if (error) throw new Error(friendlyMessage(error))
    return (data ?? []) as CommunitySummary[]
  }, { ttlMs: 3 * 60_000, maxAgeMs: 24 * 60 * 60_000, scope: getCacheScope() })
}

/** null when the community does not exist / is hidden from this viewer.
 *  `club_detail` is a table-returning RPC, so PostgREST hands us an ARRAY of
 *  rows — unwrap it; an empty array means "no row visible to this viewer". */
export async function communityDetail(clubId: string): Promise<CommunityDetail | null> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('club_detail', { p_club: clubId })
  if (error) throw new Error(friendlyMessage(error))
  const rows = (Array.isArray(data) ? data : [data]) as CommunityDetail[]
  const row = rows[0] ?? null
  if (!row || row.my_status === 'banned' || (row.privacy === 'hidden' && row.my_status !== 'active')) {
    void dropCommunityCache(clubId)
  } else {
    writeCommunityDetail(clubId, row)
  }
  return row
}

/** Share links use #c/<slug>: resolve the slug to a community id.
 *  Hidden communities stay invisible to whoever does not belong. */
export async function communityIdFromSlug(slug: string): Promise<string | null> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('club_id_by_slug', { p_slug: slug })
  if (error) {
    if (/does not exist/i.test(String((error as { message?: string }).message ?? ''))) return null
    throw new Error(friendlyMessage(error))
  }
  return (data as string | null) ?? null
}

export interface CreateCommunityInput {
  name: string
  slug?: string
  description?: string
  category: string
  scope: CommunityScope
  collegeId: string | null
  /** 0064: required for scope 'department' — the creator's own department */
  departmentId?: string | null
  privacy: CommunityPrivacy
  rules?: string
  logoUrl?: string | null
  coverUrl?: string | null
}

export async function createCommunity(input: CreateCommunityInput): Promise<string> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('create_club', {
    p_name: input.name,
    p_slug: input.slug ?? '',
    p_description: input.description ?? '',
    p_category: input.category,
    p_college_id: input.scope === 'college' || input.scope === 'group' || input.scope === 'department'
      ? input.collegeId
      : null,
    p_privacy: input.privacy,
    p_rules: input.rules ?? '',
    p_logo_url: input.logoUrl ?? null,
    p_cover_url: input.coverUrl ?? null,
    // 0064: the server re-derives and validates this from the caller's own
    // declared college/department; it is never trusted as free text.
    p_scope: input.scope,
    p_department_id: input.scope === 'department' ? (input.departmentId ?? null) : null,
  })
  if (error) throw new Error(friendlyMessage(error))
  return data as string
}

export interface UpdateCommunityInput {
  clubId: string
  name?: string
  description?: string
  category?: string
  privacy?: CommunityPrivacy
  rules?: string
  logoUrl?: string
  coverUrl?: string
  clearLogo?: boolean
  clearCover?: boolean
}

export interface UpdateClubRpcParams {
  p_club: string
  p_name: string | null
  p_description: string | null
  p_category: string | null
  p_privacy: CommunityPrivacy | null
  p_rules: string | null
  p_logo_url: string | null
  p_cover_url: string | null
  p_clear_logo: boolean
  p_clear_cover: boolean
}

/**
 * Build unambiguous update_club RPC parameters:
 * - Omitted optional fields stay null (unchanged server-side).
 * - Conflicting clear + replacement arguments throw immediately.
 */
export function buildUpdateClubRpcParams(input: UpdateCommunityInput): UpdateClubRpcParams {
  const clearLogo = Boolean(input.clearLogo)
  const clearCover = Boolean(input.clearCover)
  if (clearLogo && input.logoUrl !== undefined) {
    throw new Error('Cannot both clear and set the community icon.')
  }
  if (clearCover && input.coverUrl !== undefined) {
    throw new Error('Cannot both clear and set the community cover.')
  }
  if (input.logoUrl !== undefined && !input.logoUrl.trim()) {
    throw new Error('Use clearLogo to remove the community icon.')
  }
  if (input.coverUrl !== undefined && !input.coverUrl.trim()) {
    throw new Error('Use clearCover to remove the community cover.')
  }
  return {
    p_club: input.clubId,
    p_name: input.name !== undefined ? input.name : null,
    p_description: input.description !== undefined ? input.description : null,
    p_category: input.category !== undefined ? input.category : null,
    p_privacy: input.privacy !== undefined ? input.privacy : null,
    p_rules: input.rules !== undefined ? input.rules : null,
    p_logo_url: input.logoUrl !== undefined ? input.logoUrl.trim() : null,
    p_cover_url: input.coverUrl !== undefined ? input.coverUrl.trim() : null,
    p_clear_logo: clearLogo,
    p_clear_cover: clearCover,
  }
}

export type CommunityMutationEvent = {
  clubId: string
  name?: string
  description?: string
}

const communityMutationListeners = new Set<(event: CommunityMutationEvent) => void>()

export function onCommunityMutated(listener: (event: CommunityMutationEvent) => void): () => void {
  communityMutationListeners.add(listener)
  return () => { communityMutationListeners.delete(listener) }
}

export function emitCommunityMutated(event: CommunityMutationEvent): void {
  for (const listener of [...communityMutationListeners]) {
    try { listener(event) } catch { /* listeners must never break caller writes */ }
  }
}

export function patchClubDirectoryRow<T extends { id: string; name: string; description: string | null }>(
  rows: T[],
  change: CommunityMutationEvent,
): T[] {
  let changed = false
  const next = rows.map(row => {
    if (row.id !== change.clubId) return row
    const nextName = change.name ?? row.name
    const nextDesc = change.description !== undefined ? change.description : row.description
    if (nextName === row.name && nextDesc === row.description) return row
    changed = true
    return { ...row, name: nextName, description: nextDesc }
  })
  return changed ? next : rows
}

export async function updateCommunity(input: UpdateCommunityInput): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const params = buildUpdateClubRpcParams(input)
  const { error } = await supabase.rpc('update_club', params)
  if (error) throw new Error(friendlyMessage(error))
  void clientCache.invalidatePrefix('communities:', getCacheScope())
  void clientCache.invalidatePrefix('events:', getCacheScope())
  void clientCache.drop(communitySliceKey('detail', input.clubId), getCacheScope())
  await clientCache.drop('dir:clubs')
  emitCommunityMutated({
    clubId: input.clubId,
    name: params.p_name !== null ? params.p_name.trim() : undefined,
    description: params.p_description !== null ? params.p_description.trim() : undefined,
  })
}

export const MIN_COMMUNITY_NAME_CHARS = 3
export const MAX_COMMUNITY_NAME_CHARS = 60
export const MAX_COMMUNITY_DESCRIPTION_CHARS = 500
export const MAX_COMMUNITY_RULES_CHARS = 2000
export const MAX_COMMUNITY_ICON_BYTES = 5 * 1024 * 1024
export const MAX_COMMUNITY_COVER_BYTES = 10 * 1024 * 1024
export const MAX_COMMUNITY_IMAGE_BYTES = MAX_COMMUNITY_COVER_BYTES
export const ALLOWED_COMMUNITY_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/pjpeg',
  'image/png',
  'image/webp',
  'image/gif',
])

export function isCommunityOwnerRole(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin'
}

export function canOpenCommunityEditor(
  detail: Pick<CommunityDetail, 'archived' | 'my_status' | 'my_role'> | null | undefined,
): boolean {
  if (!detail || detail.archived || detail.my_status !== 'active') return false
  return ['owner', 'admin', 'moderator'].includes(detail.my_role ?? '')
}

export function parseCommunityRules(raw: string): string[] {
  if (!raw) return []
  return raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
}

export function serializeCommunityRules(rules: string[]): string {
  return rules
    .map(rule => rule.replace(/[\r\n]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
}

export function moveCommunityRule(rules: string[], index: number, delta: -1 | 1): string[] {
  const nextIndex = index + delta
  if (index < 0 || index >= rules.length || nextIndex < 0 || nextIndex >= rules.length) {
    return rules
  }
  const copy = [...rules]
  const [moved] = copy.splice(index, 1)
  copy.splice(nextIndex, 0, moved)
  return copy
}

export function validateCommunityImageFile(file: File, kind: 'icon' | 'cover' = 'cover'): string | null {
  const mime = (file.type || '').trim().toLowerCase().split(';')[0].trim()
  if (!ALLOWED_COMMUNITY_IMAGE_MIMES.has(mime)) {
    return 'Only JPEG, PNG, WebP, or GIF images are supported.'
  }
  if (file.size <= 0) return 'That image file looks empty.'
  const maxBytes = kind === 'icon' ? MAX_COMMUNITY_ICON_BYTES : MAX_COMMUNITY_COVER_BYTES
  if (file.size > maxBytes) {
    return kind === 'icon'
      ? 'Please choose a community icon under 5 MB.'
      : 'Please choose a cover image under 10 MB.'
  }
  return null
}

/** Extract bucket + object path only for legacy Supabase Storage uploads
 *  so best-effort cleanup on failed multi-uploads never touches CDN/foreign URLs. */
export function extractSupabaseStorageTarget(url: string): { bucket: 'avatars' | 'media'; path: string } | null {
  const match = /\/storage\/v1\/object\/(?:public|authenticated)\/(avatars|media)\/([^?\s#]+)$/i.exec(url)
  if (!match) return null
  const bucket = match[1].toLowerCase() as 'avatars' | 'media'
  return { bucket, path: decodeURIComponent(match[2]) }
}

export interface CommunityEditDraft {
  name: string
  category: string
  description: string
  privacy: CommunityPrivacy
  rules: string[]
  iconFile: File | null
  coverFile: File | null
  removeIcon: boolean
  removeCover: boolean
}

export interface CommunityEditCoordinatorDeps {
  uploadIcon: (userId: string, file: File) => Promise<string>
  uploadCover: (userId: string, file: File) => Promise<string>
  updateCommunityRpc: (input: UpdateCommunityInput) => Promise<void>
  cleanupUploadedUrl?: (url: string) => Promise<void>
}

/** Orchestrates image uploads (only on Save), partial-failure cleanup of newly
 *  uploaded storage objects, and minimal role-respecting update_club payloads. */
export function createCommunityEditCoordinator(deps: CommunityEditCoordinatorDeps) {
  async function saveCommunityEdits(params: {
    userId: string
    detail: Pick<CommunityDetail, 'id' | 'name' | 'description' | 'category' | 'privacy' | 'rules' | 'logo_url' | 'cover_image_url' | 'archived' | 'my_status' | 'my_role'>
    draft: CommunityEditDraft
  }): Promise<{ saved: boolean }> {
    const { userId, detail, draft } = params
    if (!canOpenCommunityEditor(detail)) {
      throw new Error('Only active owners and moderators can customize an active community.')
    }
    const isOwner = isCommunityOwnerRole(detail.my_role)

    const trimmedDesc = draft.description.trim()
    if (trimmedDesc.length > MAX_COMMUNITY_DESCRIPTION_CHARS) {
      throw new Error(`Description must be ${MAX_COMMUNITY_DESCRIPTION_CHARS} characters or fewer.`)
    }
    const serializedRules = serializeCommunityRules(draft.rules)
    if (serializedRules.length > MAX_COMMUNITY_RULES_CHARS) {
      throw new Error(`Community rules must be ${MAX_COMMUNITY_RULES_CHARS} characters or fewer in total.`)
    }

    const input: UpdateCommunityInput = { clubId: detail.id }
    if (trimmedDesc !== detail.description.trim()) input.description = trimmedDesc
    if (serializedRules !== serializeCommunityRules(parseCommunityRules(detail.rules))) {
      input.rules = serializedRules
    }

    const newlyUploadedUrls: string[] = []
    try {
      if (isOwner) {
        const trimmedName = draft.name.trim()
        if (trimmedName.length < MIN_COMMUNITY_NAME_CHARS || trimmedName.length > MAX_COMMUNITY_NAME_CHARS) {
          throw new Error(`Community name must be ${MIN_COMMUNITY_NAME_CHARS}–${MAX_COMMUNITY_NAME_CHARS} characters.`)
        }
        if (!COMMUNITY_CATEGORIES.includes(draft.category as typeof COMMUNITY_CATEGORIES[number])) {
          throw new Error('Pick a category from the list.')
        }
        if (!['public', 'private', 'hidden'].includes(draft.privacy)) {
          throw new Error('Choose public, private, or hidden.')
        }
        if (draft.iconFile) {
          const problem = validateCommunityImageFile(draft.iconFile, 'icon')
          if (problem) throw new Error(problem)
        }
        if (draft.coverFile) {
          const problem = validateCommunityImageFile(draft.coverFile, 'cover')
          if (problem) throw new Error(problem)
        }

        if (trimmedName !== detail.name.trim()) input.name = trimmedName
        if (draft.category !== detail.category) input.category = draft.category
        if (draft.privacy !== detail.privacy) input.privacy = draft.privacy

        if (draft.iconFile) {
          const uploadedLogoUrl = await deps.uploadIcon(userId, draft.iconFile)
          newlyUploadedUrls.push(uploadedLogoUrl)
          input.logoUrl = uploadedLogoUrl
        } else if (draft.removeIcon && detail.logo_url) {
          input.clearLogo = true
        }

        if (draft.coverFile) {
          const uploadedCoverUrl = await deps.uploadCover(userId, draft.coverFile)
          newlyUploadedUrls.push(uploadedCoverUrl)
          input.coverUrl = uploadedCoverUrl
        } else if (draft.removeCover && detail.cover_image_url) {
          input.clearCover = true
        }
      }

      const hasChanges = Object.keys(input).length > 1
      if (!hasChanges) {
        return { saved: false }
      }

      await deps.updateCommunityRpc(input)
      return { saved: true }
    } catch (err) {
      if (deps.cleanupUploadedUrl && newlyUploadedUrls.length > 0) {
        for (const url of newlyUploadedUrls) {
          await deps.cleanupUploadedUrl(url).catch(() => undefined)
        }
      }
      throw err
    }
  }

  return { saveCommunityEdits }
}

/** 'joined' for open communities, 'requested' when a moderator must approve. */
export async function joinCommunity(clubId: string): Promise<'joined' | 'requested'> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('join_club', { p_club: clubId })
  if (error) throw new Error(friendlyMessage(error))
  // Every cached browse list carries a membership flag — drop them all so the
  // next visit shows the new state instead of a stale Join button. Await the
  // durable-store scrub so the immediate refresh cannot read the old row back.
  await Promise.all([
    clientCache.invalidatePrefix('communities:', getCacheScope()),
    clientCache.invalidatePrefix('events:', getCacheScope()),
  ])
  return (data as string) === 'requested' ? 'requested' : 'joined'
}

export async function leaveCommunity(clubId: string): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('leave_club', { p_club: clubId })
  if (error) throw new Error(friendlyMessage(error))
  await Promise.all([
    clientCache.invalidatePrefix('communities:', getCacheScope()),
    clientCache.invalidatePrefix('events:', getCacheScope()),
    dropCommunityCache(clubId),
  ])
}

export async function cancelJoinRequest(clubId: string): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('cancel_join_request', { p_club: clubId })
  if (error) throw new Error(friendlyMessage(error))
  await Promise.all([
    clientCache.invalidatePrefix('communities:', getCacheScope()),
    clientCache.invalidatePrefix('events:', getCacheScope()),
  ])
}

export type OnboardingClubMembershipStatus = 'active' | 'pending'

export interface OnboardingClubMembership {
  status: OnboardingClubMembershipStatus
  role: string | null
}

/**
 * Uncached RPC-backed lookup of the signed-in user's active and pending
 * community memberships via list_clubs(p_membership := 'any').
 */
export async function fetchMyCommunityMemberships(): Promise<Record<string, OnboardingClubMembership>> {
  if (!supabase) return {}
  const pageSize = 60
  const maxPages = 5
  const result: Record<string, OnboardingClubMembership> = {}

  for (let page = 0; page < maxPages; page += 1) {
    const { data, error } = await supabase.rpc('list_clubs', {
      p_query: '',
      p_scope: 'any',
      p_category: 'any',
      p_college_id: null,
      p_membership: 'any',
      p_sort: 'new',
      p_limit: pageSize,
      p_offset: page * pageSize,
    })
    if (error) throw new Error(friendlyMessage(error))
    const rows = (data ?? []) as Pick<CommunitySummary, 'id' | 'my_status' | 'my_role'>[]
    for (const row of rows) {
      if (row.my_status === 'active' || row.my_status === 'pending') {
        result[row.id] = {
          status: row.my_status,
          role: row.my_role ?? null,
        }
      }
    }
    if (rows.length < pageSize) break
  }

  return result
}

export interface OnboardingMembershipControllerDeps {
  joinCommunity: (clubId: string) => Promise<'joined' | 'requested'>
  leaveCommunity: (clubId: string) => Promise<void>
  cancelJoinRequest: (clubId: string) => Promise<void>
}

export type OnboardingToggleResult =
  | { skipped: true }
  | { skipped: false; action: 'joined'; next: OnboardingClubMembership }
  | { skipped: false; action: 'requested'; next: OnboardingClubMembership }
  | { skipped: false; action: 'left' | 'cancelled'; next: null }

/**
 * Coordinates onboarding membership toggles through SECURITY DEFINER RPCs
 * with per-club in-flight deduplication and strict server-backed transitions.
 */
export function createOnboardingMembershipController(deps: OnboardingMembershipControllerDeps) {
  const inFlight = new Set<string>()

  function isInFlight(clubId: string): boolean {
    return inFlight.has(clubId)
  }

  async function toggleMembership(
    clubId: string,
    current: OnboardingClubMembership | null | undefined,
  ): Promise<OnboardingToggleResult> {
    if (inFlight.has(clubId)) return { skipped: true }
    inFlight.add(clubId)
    try {
      if (!current) {
        const outcome = await deps.joinCommunity(clubId)
        if (outcome === 'requested') {
          return {
            skipped: false,
            action: 'requested',
            next: { status: 'pending', role: 'member' },
          }
        }
        return {
          skipped: false,
          action: 'joined',
          next: { status: 'active', role: 'member' },
        }
      }

      if (current.status === 'pending') {
        await deps.cancelJoinRequest(clubId)
        return { skipped: false, action: 'cancelled', next: null }
      }

      await deps.leaveCommunity(clubId)
      return { skipped: false, action: 'left', next: null }
    } finally {
      inFlight.delete(clubId)
    }
  }

  return { isInFlight, toggleMembership }
}

export async function respondJoinRequest(clubId: string, userId: string, accept: boolean): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('respond_join_request', {
    p_club: clubId,
    p_user: userId,
    p_action: accept ? 'accept' : 'reject',
  })
  if (error) throw new Error(friendlyMessage(error))
  void clientCache.invalidatePrefix('communities:', getCacheScope())
}

export async function inviteToCommunity(clubId: string, userId: string): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('invite_member', { p_club: clubId, p_user: userId })
  if (error) throw new Error(friendlyMessage(error))
  void clientCache.invalidatePrefix('communities:', getCacheScope())
}

/** The invitations waiting for me — the only sanctioned read of
 *  community_invitations (the table itself carries no SELECT policy by
 *  design; everything flows through these definer RPCs). */
export async function fetchMyInvites(): Promise<InviteSummary[]> {
  if (!supabase) return []
  const { data, error } = await supabase.rpc('list_my_club_invites')
  if (error) throw new Error(friendlyMessage(error))
  const rows = (data ?? []) as InviteSummary[]
  void clientCache.set('communities:invites', rows, getCacheScope())
  return rows
}

export async function respondInvite(inviteId: string, accept: boolean): Promise<'accepted' | 'declined'> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('respond_invite', { p_invite: inviteId, p_accept: accept })
  if (error) throw new Error(friendlyMessage(error))
  // Accepting grants membership, which changes browse-card status; await the
  // scrub so the discovery refresh never reads a stale pre-invite list.
  await Promise.all([
    clientCache.invalidatePrefix('communities:', getCacheScope()),
    clientCache.invalidatePrefix('events:', getCacheScope()),
  ])
  return (data as string) === 'accepted' ? 'accepted' : 'declined'
}

export async function setMemberRole(clubId: string, userId: string, role: 'member' | 'moderator'): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('set_member_role', { p_club: clubId, p_user: userId, p_role: role })
  if (error) throw new Error(friendlyMessage(error))
  void clientCache.drop(communitySliceKey('members', clubId), getCacheScope())
}

/** Ban keeps a row so the person cannot re-request membership themselves. */
export async function removeMember(clubId: string, userId: string, ban: boolean): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('remove_member', { p_club: clubId, p_user: userId, p_ban: ban })
  if (error) throw new Error(friendlyMessage(error))
  void clientCache.drop(communitySliceKey('members', clubId), getCacheScope())
  void clientCache.drop(communitySliceKey('detail', clubId), getCacheScope())
}

export async function transferOwnership(clubId: string, userId: string): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('transfer_ownership', { p_club: clubId, p_user: userId })
  if (error) throw new Error(friendlyMessage(error))
  void clientCache.drop(communitySliceKey('members', clubId), getCacheScope())
  void clientCache.drop(communitySliceKey('detail', clubId), getCacheScope())
}

export async function archiveCommunity(clubId: string, archive: boolean): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('archive_club', { p_club: clubId, p_archive: archive })
  if (error) throw new Error(friendlyMessage(error))
  void clientCache.drop(communitySliceKey('detail', clubId), getCacheScope())
  void clientCache.invalidatePrefix('communities:', getCacheScope())
}

export async function setPostPin(clubId: string, postId: string, pinned: boolean): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('set_club_post_pin', { p_club: clubId, p_post: postId, p_pinned: pinned })
  if (error) throw new Error(friendlyMessage(error))
  void clientCache.drop(communitySliceKey('feed', clubId), getCacheScope())
}

export interface CommunityFeedParams {
  clubId: string
  limit?: number
  offset?: number
}

export async function fetchCommunityFeed(params: CommunityFeedParams): Promise<CommunityFeedRow[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_club_posts', {
    p_club: params.clubId,
    p_limit: params.limit ?? 20,
    p_offset: params.offset ?? 0,
  })
  if (error) throw new Error(friendlyMessage(error))
  const rows = (data ?? []) as CommunityFeedRow[]
  if ((params.offset ?? 0) === 0) writeCommunityFeed(params.clubId, rows)
  return rows
}

export async function fetchCommunityMembers(
  clubId: string,
  query = '',
  limit = 60,
  offset = 0,
): Promise<CommunityMemberRow[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_club_members', {
    p_club: clubId,
    p_query: query,
    p_limit: limit,
    p_offset: offset,
  })
  if (error) throw new Error(friendlyMessage(error))
  const rows = (data ?? []) as CommunityMemberRow[]
  if (!query.trim() && offset === 0) writeCommunityMembers(clubId, rows)
  return rows
}

export async function fetchJoinRequests(clubId: string): Promise<JoinRequestRow[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_join_requests', { p_club: clubId })
  if (error) throw new Error(friendlyMessage(error))
  return (data ?? []) as JoinRequestRow[]
}

/** Existing chats infrastructure: kind = 'club' conversations never surface
 *  in the personal Chats list; they open through the community detail page. */
export async function openCommunityChat(clubId: string): Promise<string> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('open_club_chat', { p_club: clubId })
  if (error) {
    if (/not a member|banned|denied|permission|forbidden/i.test(String((error as { message?: string }).message ?? ''))) {
      void clientCache.drop(communitySliceKey('chatId', clubId), getCacheScope())
    }
    throw new Error(friendlyMessage(error))
  }
  const convId = data as string
  if (convId) writeCommunityChatId(clubId, convId)
  return convId
}

/** Warm branding images (icons + covers) for visible community cards onto device disk cache. */
export function warmCommunityLogos(rows: Array<Pick<CommunitySummary, 'logo_url' | 'cover_image_url'>>, limit = 8): void {
  if (typeof window === 'undefined' || !rows.length) return
  const sources: string[] = []
  for (const row of rows.slice(0, limit)) {
    if (row.logo_url) sources.push(row.logo_url)
    if (row.cover_image_url) sources.push(row.cover_image_url)
  }
  if (!sources.length) return
  prefetchPublicImages(sources, 12)
  prefetchSignedMedia(sources, 12)
}

/** Best-effort warm of a single community's chat ID, recent messages, pins, and recent media. */
export async function warmCommunityChat(clubId: string): Promise<void> {
  if (!clubId || !supabase) return
  try {
    const convId = peekCommunityChatId(clubId)
      ?? (await readCommunityChatId(clubId))
      ?? (await openCommunityChat(clubId))
    if (!convId) return
    const [rows, pins] = await Promise.all([
      fetchChatThreadPage(convId).catch(() => []),
      fetchChatPins(convId).catch(() => null),
    ])
    if (pins) writeChatPins(convId, pins)
    const recentPaths: string[] = []
    for (let i = rows.length - 1; i >= 0 && recentPaths.length < 6; i -= 1) {
      const m = rows[i]
      if (m.deletedAt) continue
      for (const att of m.attachments) {
        if (att.path && (att.mime.startsWith('image/') || att.mime.startsWith('audio/'))) {
          recentPaths.push(att.path)
        }
      }
    }
    if (recentPaths.length > 0) {
      void chatAttachmentUrls(recentPaths).catch(() => undefined)
    }
  } catch { /* warmup never surfaces errors */ }
}

/**
 * Off-boot warmer called once after sign-in (alongside normal Chats warmup in App.tsx)
 * so Android cold starts paint Communities lists, joined community feeds, and
 * community chats synchronously from memory / IndexedDB.
 */
export async function warmCommunitiesForMember(myCollegeId: string | null): Promise<void> {
  if (!supabase) return
  try {
    const jobs: Array<Promise<unknown>> = [
      listCommunities({ membership: 'member', sort: 'popular', limit: 24, offset: 0 })
        .then(async joined => {
          warmCommunityLogos(joined, 6)
          const sorted = [...joined]
            .filter(c => c.my_status === 'active')
            .sort((a, b) => (b.recent_post_at ?? b.created_at).localeCompare(a.recent_post_at ?? a.created_at))
            .slice(0, 3)
          await Promise.all(sorted.map(async club => {
            await Promise.all([
              communityDetail(club.id).catch(() => null),
              fetchCommunityFeed({ clubId: club.id, limit: 20 })
                .then(posts => {
                  const mediaSources = posts.slice(0, 4).flatMap(p => p.media_urls ?? []).slice(0, 6)
                  if (mediaSources.length > 0) prefetchSignedMedia(mediaSources, 6)
                })
                .catch(() => []),
              warmCommunityChat(club.id),
            ])
          }))
        }),
      listCommunities({ sort: 'popular', limit: 24, offset: 0 }).then(rows => warmCommunityLogos(rows, 6)),
      fetchMyInvites(),
    ]
    if (myCollegeId) {
      jobs.push(listCommunities({ scope: 'college', collegeId: myCollegeId, sort: 'popular', limit: 24, offset: 0 }))
    }
    await Promise.allSettled(jobs)
  } catch { /* warmup is strictly best-effort */ }
}

/* -------------------------------------------------------------------------- */
/* Resources                                                                   */
/* -------------------------------------------------------------------------- */

export function resourceExtension(file: File): string {
  const name = file.name.toLowerCase()
  const dot = name.lastIndexOf('.')
  return dot === -1 ? '' : name.slice(dot + 1)
}

/** Client-side pre-check of the same rules the storage RLS + table checks
 *  enforce — a nicer error before bytes ever leave the browser. */
export function resourceUploadProblem(file: File): string | null {
  if (file.size <= 0) return 'That file looks empty.'
  if (file.size > MAX_RESOURCE_BYTES) return 'Files can be at most 25 MB.'
  const normalizedMime = file.type.split(';')[0].trim().toLowerCase()
  if (normalizedMime && BLOCKED_RESOURCE_MIME_TYPES.has(normalizedMime)) {
    return 'That file type is not allowed for security reasons.'
  }
  const ext = resourceExtension(file)
  if (!ALLOWED_RESOURCE_EXTENSIONS.includes(ext)) {
    return `.${ext || '(none)'} files are not supported here.`
  }
  return null
}

/** Uploads the bytes into the member-gated resources bucket, under
 *  <club>/<uploader>/ so storage RLS carries the authority. Returns the path
 *  that addCommunityResource() then registers as metadata. */
export async function uploadResourceFile(clubId: string, uploaderId: string, file: File): Promise<{ path: string; name: string; size: number; mime: string }> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const problem = resourceUploadProblem(file)
  if (problem) throw new Error(problem)
  const safeName = file.name.replace(/[^\w.-]+/g, '_').slice(-120) || 'file'
  const path = `${clubId}/${uploaderId}/${Date.now()}-${safeName}`
  const { error } = await supabase.storage
    .from('resources')
    .upload(path, file, { cacheControl: '3600', upsert: false })
  if (error) throw new Error(friendlyMessage(error))
  return { path, name: file.name, size: file.size, mime: file.type || 'application/octet-stream' }
}

export interface AddResourceInput {
  clubId: string
  title: string
  description?: string
  linkUrl?: string
  upload?: { path: string; name: string; size: number; mime: string } | null
}

export async function addCommunityResource(input: AddResourceInput): Promise<string> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('add_club_resource', {
    p_club: input.clubId,
    p_title: input.title,
    p_description: input.description ?? '',
    p_link_url: input.linkUrl ?? '',
    p_storage_path: input.upload?.path ?? null,
    p_file_name: input.upload?.name ?? null,
    p_mime_type: input.upload?.mime ?? null,
    p_file_size: input.upload?.size ?? null,
  })
  if (error) throw new Error(friendlyMessage(error))
  return data as string
}

export interface PendingResourceCleanup {
  clubId: string | null
  storagePath: string
  failedAt: string
}

export interface DeleteResourceResult {
  deleted: true
  storageCleanupPending: boolean
  storagePath: string | null
}

const PENDING_CLEANUP_KEY = 'campus.community.pending_resource_cleanups'
const memoryPendingCleanups: PendingResourceCleanup[] = []

function readStoredCleanups(): PendingResourceCleanup[] {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(PENDING_CLEANUP_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as unknown
        if (Array.isArray(parsed)) {
          return parsed.filter(
            (item): item is PendingResourceCleanup =>
              Boolean(item && typeof item === 'object' && typeof (item as PendingResourceCleanup).storagePath === 'string'),
          )
        }
      }
    }
  } catch {
    /* ignore storage errors */
  }
  return [...memoryPendingCleanups]
}

function writeStoredCleanups(items: PendingResourceCleanup[]): void {
  const bounded = items.slice(-50)
  memoryPendingCleanups.length = 0
  memoryPendingCleanups.push(...bounded)
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      if (bounded.length === 0) window.localStorage.removeItem(PENDING_CLEANUP_KEY)
      else window.localStorage.setItem(PENDING_CLEANUP_KEY, JSON.stringify(bounded))
    }
  } catch {
    /* ignore storage errors */
  }
}

export function getPendingResourceCleanups(): PendingResourceCleanup[] {
  return readStoredCleanups()
}

export function recordPendingResourceCleanup(clubId: string | null, storagePath: string): void {
  if (!storagePath) return
  const existing = readStoredCleanups().filter(item => item.storagePath !== storagePath)
  existing.push({ clubId, storagePath, failedAt: new Date().toISOString() })
  writeStoredCleanups(existing)
}

export function clearPendingResourceCleanup(storagePath: string): void {
  const next = readStoredCleanups().filter(item => item.storagePath !== storagePath)
  writeStoredCleanups(next)
}

export interface ResourceLifecycleDeps {
  uploadFile: (clubId: string, uploaderId: string, file: File) => Promise<{ path: string; name: string; size: number; mime: string }>
  addMetadata: (input: AddResourceInput) => Promise<string>
  deleteMetadataRpc: (resourceId: string, clubId: string | null) => Promise<string | null>
  removeStorageObject: (path: string) => Promise<{ error: unknown | null }>
  recordOrphan: (clubId: string | null, path: string) => void
  onRollbackWarn?: (message: string, details: Record<string, unknown>) => void
}

/** Failure-safe upload (with rollback) and deletion (DB RPC first, storage after). */
export function createResourceLifecycleHandlers(deps: ResourceLifecycleDeps) {
  async function shareFileResource(input: {
    clubId: string
    uploaderId: string
    title: string
    description?: string
    file: File
  }): Promise<string> {
    const trimmedTitle = input.title.trim()
    if (!trimmedTitle) throw new Error('Give the resource a title.')
    const problem = resourceUploadProblem(input.file)
    if (problem) throw new Error(problem)

    const upload = await deps.uploadFile(input.clubId, input.uploaderId, input.file)
    try {
      return await deps.addMetadata({
        clubId: input.clubId,
        title: trimmedTitle,
        description: input.description ?? '',
        linkUrl: '',
        upload,
      })
    } catch (metadataError) {
      let rollbackErr: unknown = null
      try {
        const res = await deps.removeStorageObject(upload.path)
        if (res?.error) rollbackErr = res.error
      } catch (err) {
        rollbackErr = err
      }
      if (rollbackErr) {
        deps.recordOrphan(input.clubId, upload.path)
        deps.onRollbackWarn?.('[communities] Failed to roll back orphaned resource upload.', {
          clubId: input.clubId,
          storagePath: upload.path,
          error: rollbackErr,
        })
      }
      throw metadataError
    }
  }

  async function deleteResource(row: Pick<ResourceRow, 'id' | 'storage_path'>, clubId?: string): Promise<DeleteResourceResult> {
    if (!row.id) throw new Error('Missing resource id.')
    if (clubId && row.storage_path && !row.storage_path.startsWith(`${clubId}/`)) {
      throw new Error('That resource does not belong to this community.')
    }

    const deletedPath = await deps.deleteMetadataRpc(row.id, clubId ?? null)
    const storagePath = deletedPath ?? row.storage_path ?? null
    if (!storagePath) {
      return { deleted: true, storageCleanupPending: false, storagePath: null }
    }
    if (clubId && !storagePath.startsWith(`${clubId}/`)) {
      deps.recordOrphan(clubId, storagePath)
      return { deleted: true, storageCleanupPending: true, storagePath }
    }

    try {
      const { error: storageError } = await deps.removeStorageObject(storagePath)
      if (storageError) {
        deps.recordOrphan(clubId ?? null, storagePath)
        deps.onRollbackWarn?.('[communities] Resource metadata removed, storage cleanup deferred.', {
          clubId: clubId ?? null,
          storagePath,
          error: storageError,
        })
        return { deleted: true, storageCleanupPending: true, storagePath }
      }
      return { deleted: true, storageCleanupPending: false, storagePath }
    } catch (err) {
      deps.recordOrphan(clubId ?? null, storagePath)
      deps.onRollbackWarn?.('[communities] Resource metadata removed, storage cleanup deferred.', {
        clubId: clubId ?? null,
        storagePath,
        error: err,
      })
      return { deleted: true, storageCleanupPending: true, storagePath }
    }
  }

  return { shareFileResource, deleteResource }
}

const defaultResourceHandlers = createResourceLifecycleHandlers({
  uploadFile: uploadResourceFile,
  addMetadata: addCommunityResource,
  deleteMetadataRpc: async (resourceId, clubId) => {
    if (!supabase) throw new Error('CAMPUS is not connected.')
    const { data, error } = await supabase.rpc('delete_club_resource', {
      p_resource: resourceId,
      p_club: clubId,
    })
    if (error) throw new Error(friendlyMessage(error))
    return (data as string | null) ?? null
  },
  removeStorageObject: async (path: string) => {
    if (!supabase) return { error: new Error('CAMPUS is not connected.') }
    const { error } = await supabase.storage.from('resources').remove([path])
    return { error: error ?? null }
  },
  recordOrphan: recordPendingResourceCleanup,
  onRollbackWarn: (message, details) => console.warn(message, details),
})

export async function shareCommunityFileResource(input: {
  clubId: string
  uploaderId: string
  title: string
  description?: string
  file: File
}): Promise<string> {
  return defaultResourceHandlers.shareFileResource(input)
}

export async function retryPendingResourceCleanups(): Promise<number> {
  if (!supabase) return 0
  const pending = readStoredCleanups()
  let cleaned = 0
  for (const item of pending) {
    try {
      const { error } = await supabase.storage.from('resources').remove([item.storagePath])
      if (!error) {
        clearPendingResourceCleanup(item.storagePath)
        cleaned += 1
      }
    } catch {
      /* keep queued for future retry */
    }
  }
  return cleaned
}

/** Short-lived signed URL for a private resource file (one hour). */
export async function resourceDownloadUrl(path: string): Promise<string> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.storage.from('resources').createSignedUrl(path, 3600)
  if (error) throw new Error(friendlyMessage(error))
  if (!data?.signedUrl) throw new Error('Could not open the file — try again.')
  return data.signedUrl
}

export async function deleteCommunityResource(row: ResourceRow, clubId?: string): Promise<DeleteResourceResult> {
  return defaultResourceHandlers.deleteResource(row, clubId)
}

export async function fetchCommunityResources(clubId: string): Promise<ResourceRow[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_club_resources', { p_club: clubId })
  if (error) throw new Error(friendlyMessage(error))
  const rows = (data ?? []) as ResourceRow[]
  writeCommunityResources(clubId, rows)
  return rows
}

/* -------------------------------------------------------------------------- */
/* Events                                                                      */
/* -------------------------------------------------------------------------- */

export interface SaveEventInput {
  clubId: string
  eventId?: string | null
  title: string
  description?: string
  venue?: string
  startAt: string
  endAt?: string | null
  coverUrl?: string | null
  registrationUrl?: string
  capacity?: number | null
}

export async function saveCommunityEvent(input: SaveEventInput): Promise<string> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('save_club_event', {
    p_club: input.clubId,
    p_event: input.eventId ?? null,
    p_title: input.title,
    p_description: input.description ?? '',
    p_venue: input.venue ?? '',
    p_start_at: input.startAt,
    p_end_at: input.endAt ?? null,
    p_cover_url: input.coverUrl ?? null,
    p_registration_url: input.registrationUrl ?? '',
    p_capacity: input.capacity ?? null,
  })
  if (error) throw new Error(friendlyMessage(error))
  return data as string
}

export async function deleteCommunityEvent(eventId: string): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('delete_club_event', { p_event: eventId })
  if (error) throw new Error(friendlyMessage(error))
}

export async function fetchCommunityEvents(clubId: string): Promise<CommunityEventRow[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_club_events', { p_club: clubId })
  if (error) throw new Error(friendlyMessage(error))
  const rows = (data ?? []) as CommunityEventRow[]
  writeCommunityEvents(clubId, rows)
  return rows
}

/** 'going' | 'interested' | 'not_going' — the RPC answers with the stored state. */
export async function rsvpEvent(eventId: string, status: 'going' | 'interested' | 'not_going'): Promise<string> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('rsvp_event', { p_event: eventId, p_status: status })
  if (error) throw new Error(friendlyMessage(error))
  // Event cards embed the viewer's RSVP — refresh them on the next visit.
  void clientCache.invalidatePrefix('events:', getCacheScope())
  void clientCache.invalidatePrefix('communities:', getCacheScope())
  return data as string
}

/* -------------------------------------------------------------------------- */
/* Reports + live activity                                                     */
/* -------------------------------------------------------------------------- */

export async function reportCommunity(clubId: string, reason: string, details = ''): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('report_club', { p_club: clubId, p_reason: reason, p_details: details })
  if (error) throw new Error(friendlyMessage(error))
}

export interface CommunityReportRow {
  id: string
  reason: string
  details: string | null
  status: string
  created_at: string
}

export async function fetchCommunityReports(clubId: string): Promise<CommunityReportRow[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_club_reports', { p_club: clubId })
  if (error) throw new Error(friendlyMessage(error))
  return (data ?? []) as CommunityReportRow[]
}

/**
 * Community-level live feed: any post INSERT/UPDATE/DELETE inside this
 * community pings the callback so the feed refreshes without navigation.
 * Realtime is already gated by RLS — only rows you may read arrive.
 */
export function subscribeCommunityPosts(
  clubId: string,
  onChange: () => void,
): () => void {
  if (!supabase) return () => {}
  const client = supabase
  const channel = client
    .channel(`community:${clubId}`)
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'posts', filter: `community_id=eq.${clubId}` },
      () => onChange(),
    )
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'posts', filter: `community_id=eq.${clubId}` },
      () => onChange(),
    )
    .on(
      'postgres_changes',
      { event: 'DELETE', schema: 'public', table: 'posts', filter: `community_id=eq.${clubId}` },
      () => onChange(),
    )
    .subscribe()
  return () => {
    void client.removeChannel(channel)
  }
}
