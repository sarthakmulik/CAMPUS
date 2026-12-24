/**
 * Shared pure validation, URL parsing, origin/tenant pinning, and policy evaluation
 * helpers for CAMPUS Marketplace media (Pass 6 / migration 0123).
 *
 * Security invariants:
 * - Origins and ImageKit tenants MUST be pinned explicitly; unconfigured or
 *   mismatched hosts fail closed (never accepting arbitrary `*.supabase.co`
 *   projects or external ImageKit tenants).
 * - Rejects query strings, fragments, userinfo (`@`), percent-encoded sequences (`%`),
 *   backslashes, `..` traversal, whitespace, `/campus/restricted/`, Backblaze B2
 *   hosts, and non-image extensions.
 * - `evaluateCanViewMediaObject` mirrors `0123` `can_view_media_object` without
 *   querying `storage.objects` internally (preventing N-01 RLS recursion).
 */

export const MARKETPLACE_MAX_IMAGES = 8
export const MARKETPLACE_MAX_IMAGE_BYTES = 5 * 1024 * 1024

export const MARKETPLACE_ALLOWED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
])

const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
export const UUID_STRICT_RE = new RegExp(`^${UUID_PATTERN}$`, 'i')
const SAFE_IMAGE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}\.(jpe?g|png|webp|gif)$/i
const SUPABASE_MEDIA_PATH_RE = new RegExp(
  `^/storage/v1/object/(?:public|authenticated)/media/(${UUID_PATTERN})/((?:marketplace/)?[^/]+)$`,
  'i',
)
const IMAGEKIT_RELATIVE_PUBLIC_PATH_RE = new RegExp(
  `^/campus/public/(posts|marketplace)/(${UUID_PATTERN})/([^/]+)$`,
  'i',
)
const B2_HOST_RE = /(^|\.)backblazeb2\.com$/i
const SUPABASE_PROJECT_HOST_RE = /^[a-z0-9-]+\.supabase\.co$/i

export type MarketplaceStorageProvider = 'supabase' | 'imagekit'

export type MarketplaceMediaOriginConfig = {
  supabaseOrigin?: string | null
  imagekitUrlEndpoint?: string | null
  allowLocalhost?: boolean
}

export type ParsedMarketplaceMediaRef = {
  provider: MarketplaceStorageProvider
  objectKey: string
  ownerId: string
  canonicalUrl: string
}

export function normalizeSupabaseOrigin(rawOrigin: string | null | undefined): string | null {
  if (typeof rawOrigin !== 'string') return null
  const trimmed = rawOrigin.trim().replace(/\/+$/, '')
  if (!trimmed || trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('@') || trimmed.includes('%')) {
    return null
  }
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname.toLowerCase()
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null
    if (parsed.pathname && parsed.pathname !== '/') return null
    if (parsed.protocol === 'https:' && SUPABASE_PROJECT_HOST_RE.test(host) && !parsed.port) {
      return `https://${host}`
    }
    if (parsed.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1')) {
      return parsed.origin.toLowerCase()
    }
    return null
  } catch {
    return null
  }
}

export function normalizeImageKitEndpoint(rawEndpoint: string | null | undefined): string | null {
  if (typeof rawEndpoint !== 'string') return null
  const trimmed = rawEndpoint.trim().replace(/\/+$/, '')
  if (!trimmed || trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('@') || trimmed.includes('%')) {
    return null
  }
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname.toLowerCase()
    if (parsed.protocol !== 'https:' || host !== 'ik.imagekit.io' || parsed.port) return null
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null
    const cleanPath = parsed.pathname.replace(/\/+$/, '')
    if (!cleanPath || cleanPath === '/' || cleanPath.includes('..')) return null
    const segments = cleanPath.split('/').filter(Boolean)
    if (segments.length === 0 || segments.some(seg => !/^[A-Za-z0-9._-]+$/.test(seg))) return null
    return `https://ik.imagekit.io/${segments.join('/')}`
  } catch {
    return null
  }
}

export function getDefaultMarketplaceMediaOriginConfig(): MarketplaceMediaOriginConfig {
  try {
    const env = (import.meta as { env?: Record<string, string | undefined> }).env ?? {}
    return {
      supabaseOrigin: normalizeSupabaseOrigin(env.VITE_SUPABASE_URL),
      imagekitUrlEndpoint: normalizeImageKitEndpoint(env.VITE_IMAGEKIT_URL_ENDPOINT),
      allowLocalhost: false,
    }
  } catch {
    return { supabaseOrigin: null, imagekitUrlEndpoint: null, allowLocalhost: false }
  }
}

export function normalizeMarketplaceMime(mime: string | null | undefined): string {
  const clean = (mime ?? '').trim().toLowerCase().split(';')[0]
  if (clean === 'image/jpg') return 'image/jpeg'
  return clean
}

export function validateMarketplaceImageFile(
  file: { name: string; type: string; size: number },
): string | null {
  const normalizedMime = normalizeMarketplaceMime(file.type)
  if (!MARKETPLACE_ALLOWED_IMAGE_MIMES.has(normalizedMime)) {
    return `"${file.name}" must be a JPEG, PNG, WebP, or GIF image.`
  }
  const ext = file.name.includes('.') ? file.name.split('.').pop()?.trim().toLowerCase() ?? '' : ''
  if (ext && !/^(jpe?g|png|webp|gif)$/.test(ext)) {
    return `"${file.name}" has an unsupported file extension.`
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return `"${file.name}" appears to be empty.`
  }
  if (file.size > MARKETPLACE_MAX_IMAGE_BYTES) {
    return `"${file.name}" is over 5 MB — please use a smaller image.`
  }
  return null
}

function hasUnsafePathTokens(value: string): boolean {
  const lower = value.toLowerCase()
  return (
    value.includes('?') ||
    value.includes('#') ||
    value.includes('@') ||
    value.includes('%') ||
    value.includes('\\') ||
    value.includes('..') ||
    lower.includes('/campus/restricted/') ||
    /\s/.test(value)
  )
}

export function parseMarketplaceMediaUrl(
  rawUrl: string,
  originConfig: MarketplaceMediaOriginConfig = getDefaultMarketplaceMediaOriginConfig(),
): ParsedMarketplaceMediaRef | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > 512) return null
  if (hasUnsafePathTokens(trimmed)) return null

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null

  const host = parsed.hostname.toLowerCase()
  if (B2_HOST_RE.test(host)) return null

  const originLower = parsed.origin.toLowerCase()
  const isLocalHost = parsed.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1')
  const pinnedSupabaseOrigin = normalizeSupabaseOrigin(originConfig.supabaseOrigin)

  // 1. Pinned Supabase `media` bucket origin check (fails closed if unconfigured or mismatched)
  if (pinnedSupabaseOrigin) {
    const pinnedIsLocal = pinnedSupabaseOrigin.startsWith('http://localhost') ||
      pinnedSupabaseOrigin.startsWith('http://127.0.0.1')
    const originMatches = originLower === pinnedSupabaseOrigin &&
      (!isLocalHost || pinnedIsLocal || Boolean(originConfig.allowLocalhost))

    if (originMatches) {
      if (parsed.protocol === 'https:' && parsed.port) return null
      const match = parsed.pathname.match(SUPABASE_MEDIA_PATH_RE)
      if (!match) return null
      const ownerId = match[1].toLowerCase()
      const relativeKey = match[2]
      const fileName = relativeKey.split('/').pop() ?? ''
      if (!SAFE_IMAGE_FILENAME_RE.test(fileName) || relativeKey.includes('..')) return null
      return {
        provider: 'supabase',
        objectKey: `${ownerId}/${relativeKey}`,
        ownerId,
        canonicalUrl: `${pinnedSupabaseOrigin}/storage/v1/object/public/media/${ownerId}/${relativeKey}`,
      }
    }
  }

  // 2. Pinned ImageKit public folder check ONLY (fails closed unless configured endpoint matches)
  const pinnedIkEndpoint = normalizeImageKitEndpoint(originConfig.imagekitUrlEndpoint)
  if (pinnedIkEndpoint && parsed.protocol === 'https:' && !parsed.port && host === 'ik.imagekit.io') {
    const ikPrefix = new URL(pinnedIkEndpoint).pathname.replace(/\/+$/, '')
    if (!parsed.pathname.startsWith(`${ikPrefix}/`)) return null
    const relPath = parsed.pathname.slice(ikPrefix.length)
    const match = relPath.match(IMAGEKIT_RELATIVE_PUBLIC_PATH_RE)
    if (!match) return null
    const folderKind = match[1].toLowerCase() === 'marketplace' ? 'marketplace' : 'posts'
    const ownerId = match[2].toLowerCase()
    const fileName = match[3]
    if (!SAFE_IMAGE_FILENAME_RE.test(fileName) || fileName.includes('..')) return null
    const objectKey = `/campus/public/${folderKind}/${ownerId}/${fileName}`
    return {
      provider: 'imagekit',
      objectKey,
      ownerId,
      canonicalUrl: `${pinnedIkEndpoint}${objectKey}`,
    }
  }

  return null
}

export function assertMarketplaceImagesForOwner(
  images: readonly string[],
  ownerId: string,
  originConfig: MarketplaceMediaOriginConfig = getDefaultMarketplaceMediaOriginConfig(),
  audience?: 'college' | 'global',
): ParsedMarketplaceMediaRef[] {
  if (!Array.isArray(images)) {
    throw new Error('Listing images must be provided as a list.')
  }
  if (images.length > MARKETPLACE_MAX_IMAGES) {
    throw new Error('A listing can hold at most 8 images.')
  }
  const normalizedOwner = ownerId.trim().toLowerCase()
  if (!UUID_STRICT_RE.test(normalizedOwner)) {
    throw new Error('Sign in before attaching listing images.')
  }
  return images.map(raw => {
    const ref = parseMarketplaceMediaUrl(raw, originConfig)
    if (!ref) {
      throw new Error('Listing images must be uploaded through CAMPUS.')
    }
    if (ref.ownerId !== normalizedOwner) {
      throw new Error('Listing images must belong to your own uploads.')
    }
    if (audience === 'college' && ref.provider === 'imagekit') {
      throw new Error('College-only listings must use private CAMPUS storage images.')
    }
    return ref
  })
}

/* -------------------------------------------------------------------------- */
/* Executable security model mirroring migration 0123 & 0119 media auth logic */
/* -------------------------------------------------------------------------- */

export type SimStorageObject = {
  bucketId: 'media' | 'career-resumes' | string
  name: string
  ownerId: string
  mimeType?: string | null
  byteSize?: number | null
}

export type SimMarketplaceAsset = {
  id: string
  ownerId: string
  storageProvider: MarketplaceStorageProvider
  objectKey: string
  canonicalUrl: string
  verifiedMime?: string
  verifiedBytes?: number
  verificationMethod?: string
  externalFileId?: string | null
  verifiedObjectEtag?: string | null
}

export type SimMarketplaceAssetLink = {
  assetId: string
  listingId: string
}

export type SimMarketplaceListing = {
  id: string
  ownerId: string
  status: 'draft' | 'active' | 'reserved' | 'sold' | 'archived'
  moderationStatus: 'clean' | 'removed'
  audience: 'college' | 'global'
  collegeId: string | null
  images: string[]
}

export type SimPost = {
  id: string
  authorId: string
  isPublished: boolean
  audience: 'public' | 'college' | 'followers'
  collegeId: string | null
  communityId: string | null
  mediaUrls: string[]
  thumbnailUrl: string | null
}

export type SimPostGateRow = {
  postId: string
  name: string
}

export type SimClub = {
  id: string
  privacy: 'public' | 'private' | 'hidden'
  archivedAt: string | null
  logoUrl: string | null
  coverImageUrl: string | null
}

export type SimEvent = {
  id: string
  coverUrl: string | null
  visibleToAllAuthenticated?: boolean
}

export type SimCareerResumeContext = {
  objectName: string
  storageObjectExists: boolean
  applicationId: string | null
  applicantId: string | null
  applicationStatus: 'submitted' | 'shortlisted' | 'withdrawn' | 'hired' | 'rejected'
  canAccessApplication: boolean
  canAccessInterview: boolean
  placementConsentGranted: boolean
  canPlacementCellView: boolean
}

export type SimMediaState = {
  profiles: Record<string, { collegeId: string | null; hidden?: boolean }>
  storageObjects: SimStorageObject[]
  postMediaGate: SimPostGateRow[]
  posts: SimPost[]
  clubs: SimClub[]
  clubActiveMembers: Array<{ clubId: string; userId: string }>
  clubBannedUsers: Array<{ clubId: string; userId: string }>
  events: SimEvent[]
  marketplaceAssets: SimMarketplaceAsset[]
  marketplaceAssetLinks: SimMarketplaceAssetLink[]
  marketplaceListings: SimMarketplaceListing[]
  blockedPairs?: Array<{ a: string; b: string }>
  mutedPairs?: Array<{ muter: string; muted: string }>
}

export type SimCaller = {
  userId: string | null
  moderationRead?: boolean
  isActiveStaff?: boolean
}

function postVisibleTo(
  state: SimMediaState,
  caller: SimCaller,
  post: SimPost,
): boolean {
  if (post.audience === 'public') return true
  if (!caller.userId) return false
  if (post.authorId === caller.userId) return true
  if (post.audience === 'college') {
    const callerCollege = state.profiles[caller.userId]?.collegeId ?? null
    return callerCollege !== null && callerCollege === post.collegeId
  }
  return false
}

/**
 * Mirrors `0123` `public.can_view_media_object(p_name)` directly.
 * Deliberately does NOT query `state.storageObjects` inside itself so it models
 * the N-01 non-recursive RLS boundary cleanly.
 */
export function evaluateCanViewMediaObject(
  state: SimMediaState,
  caller: SimCaller,
  objectName: string,
): boolean {
  if (!objectName) return false

  // 1. post_media_gate branch (0119 preserved)
  for (const gate of state.postMediaGate) {
    if (gate.name !== objectName) continue
    const post = state.posts.find(p => p.id === gate.postId)
    if (!post || !post.isPublished) continue
    if (caller.moderationRead) return true
    if (!postVisibleTo(state, caller, post)) continue
    if (!post.communityId) return true
    const club = state.clubs.find(c => c.id === post.communityId)
    if (!club) continue
    const isBanned = Boolean(
      caller.userId &&
      state.clubBannedUsers.some(b => b.clubId === club.id && b.userId === caller.userId),
    )
    if (isBanned) continue
    if (
      club.privacy === 'public' ||
      (caller.userId !== null &&
        state.clubActiveMembers.some(m => m.clubId === club.id && m.userId === caller.userId))
    ) {
      return true
    }
  }

  // 2. clubs branding branch (0119 preserved)
  for (const club of state.clubs) {
    const isBanned = Boolean(
      caller.userId &&
      state.clubBannedUsers.some(b => b.clubId === club.id && b.userId === caller.userId),
    )
    if (isBanned) continue
    const matchesLogo = extractMediaObjectPath(club.logoUrl) === objectName
    const matchesCover = extractMediaObjectPath(club.coverImageUrl) === objectName
    if (!matchesLogo && !matchesCover) continue
    if (
      caller.moderationRead ||
      (club.archivedAt === null && club.privacy !== 'hidden') ||
      (caller.userId !== null &&
        state.clubActiveMembers.some(m => m.clubId === club.id && m.userId === caller.userId))
    ) {
      return true
    }
  }

  // 3. events branch (0119 preserved)
  for (const ev of state.events) {
    if (extractMediaObjectPath(ev.coverUrl) === objectName) {
      if (caller.moderationRead || ev.visibleToAllAuthenticated) return true
    }
  }

  // 4. Trusted server-managed Marketplace assets (0123 Pass 7 — NEVER reads raw l.images)
  if (!caller.userId) return false
  for (const asset of state.marketplaceAssets) {
    if (asset.storageProvider !== 'supabase') continue
    if (asset.objectKey !== objectName) continue
    const prefix = asset.objectKey.split('/')[0]
    if (prefix !== asset.ownerId) continue
    if (asset.verifiedMime && !MARKETPLACE_ALLOWED_IMAGE_MIMES.has(asset.verifiedMime)) continue
    if (asset.verifiedBytes !== undefined && (asset.verifiedBytes <= 0 || asset.verifiedBytes > MARKETPLACE_MAX_IMAGE_BYTES)) continue
    if (asset.verifiedObjectEtag === '') continue
    if (asset.verificationMethod && asset.verificationMethod !== 'edge_storage_inspect' && asset.verificationMethod !== 'edge_backfill_verified') {
      continue
    }
    if (state.postMediaGate.some(g => g.name === asset.objectKey)) continue
    if (state.clubs.some(c => extractMediaObjectPath(c.logoUrl) === asset.objectKey || extractMediaObjectPath(c.coverImageUrl) === asset.objectKey)) continue
    if (state.events.some(ev => extractMediaObjectPath(ev.coverUrl) === asset.objectKey)) continue
    if (caller.moderationRead || asset.ownerId === caller.userId) return true

    const callerCollege = state.profiles[caller.userId]?.collegeId ?? null
    for (const link of state.marketplaceAssetLinks) {
      if (link.assetId !== asset.id) continue
      const listing = state.marketplaceListings.find(l => l.id === link.listingId)
      if (!listing) continue
      if (listing.ownerId !== asset.ownerId) continue
      if (listing.status !== 'active' || listing.moderationStatus !== 'clean') continue
      if (listing.audience === 'global') return true
      if (
        listing.audience === 'college' &&
        listing.collegeId !== null &&
        callerCollege !== null &&
        listing.collegeId === callerCollege
      ) {
        return true
      }
    }
  }

  return false
}

/**
 * Simulates the outer `storage.objects` SELECT evaluation on bucket `'media'`
 * (`0051`: owner read OR `public.can_view_media_object(name)`), ensuring missing/deleted
 * storage objects never return rows.
 */
export function evaluateStorageMediaRead(
  state: SimMediaState,
  caller: SimCaller,
  objectName: string,
): boolean {
  const so = state.storageObjects.find(
    row => row.bucketId === 'media' && row.name === objectName,
  )
  if (!so) return false
  if (caller.userId && so.ownerId === caller.userId) return true
  return evaluateCanViewMediaObject(state, caller, objectName)
}

function extractMediaObjectPath(url: string | null): string | null {
  if (!url) return null
  const stripped = url.replace(/^.*\/storage\/v1\/object\/(?:public|authenticated)\/media\//, '')
  return stripped !== url ? stripped : null
}

export function evaluateAuthorizeMediaAccess(
  state: SimMediaState,
  caller: SimCaller,
  canonicalUrl: string,
  postId: string | null,
): boolean {
  if (!canonicalUrl) return false
  for (const post of state.posts) {
    if (!post.isPublished) continue
    if (postId !== null && post.id !== postId) continue
    const hasMedia = post.mediaUrls.includes(canonicalUrl) || post.thumbnailUrl === canonicalUrl
    if (!hasMedia) continue
    if (!postVisibleTo(state, caller, post)) continue
    const authorHidden = state.profiles[post.authorId]?.hidden ?? false
    if (authorHidden && !caller.isActiveStaff) continue
    if (post.communityId) {
      const club = state.clubs.find(c => c.id === post.communityId)
      if (!club) continue
      const isBanned = Boolean(
        caller.userId &&
        state.clubBannedUsers.some(b => b.clubId === club.id && b.userId === caller.userId),
      )
      if (isBanned) continue
      if (
        club.privacy !== 'public' &&
        !(caller.userId && state.clubActiveMembers.some(m => m.clubId === club.id && m.userId === caller.userId))
      ) {
        continue
      }
    }
    if (caller.userId && post.authorId !== caller.userId && !caller.isActiveStaff) {
      const blocked = state.blockedPairs?.some(
        p => (p.a === caller.userId && p.b === post.authorId) || (p.a === post.authorId && p.b === caller.userId),
      )
      const muted = state.mutedPairs?.some(
        m => m.muter === caller.userId && m.muted === post.authorId,
      )
      if (blocked || muted) continue
    }
    return true
  }

  if (postId === null) {
    for (const ev of state.events) {
      if (ev.coverUrl === canonicalUrl && (caller.moderationRead || ev.visibleToAllAuthenticated)) {
        return true
      }
    }
  }

  return false
}

export function evaluateCanViewCareerResumeObject(
  caller: SimCaller,
  ctx: SimCareerResumeContext,
): boolean {
  if (!caller.userId || !ctx.storageObjectExists) return false
  const folder = ctx.objectName.split('/')[0]?.toLowerCase() ?? ''
  if (folder && folder === caller.userId.toLowerCase()) return true
  if (!ctx.applicationId) return false
  if (ctx.applicantId === caller.userId) return true
  if (ctx.applicationStatus === 'withdrawn') return false
  if (ctx.canAccessApplication) return true
  if (ctx.canAccessInterview) return true
  if (ctx.placementConsentGranted && ctx.canPlacementCellView) return true
  return false
}
