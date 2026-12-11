/**
 * CAMPUS Brand Marketing System (`brandMarketing.ts`).
 *
 * Implements the Meta Business Suite / Ads Manager domain layer on top of
 * CAMPUS's existing `ads.ts` and Postgres `ad_brands` / `ad_campaigns` /
 * `ad_exits` / `ad_qr_events` schema (migration 0103).
 */

import { supabase } from './supabase'
import { friendlyMessage } from './db'
import type {
  AdAnalytics,
  AdCollegeHit,
  AdCollectionItem,
  AdCollegeChip,
  AdCreativeSlide,
  AdFormat,
  CampaignStatus,
  CtaKey,
} from './ads'
import { adMediaUrl } from './ads'
import { optimizeAdImageUrl, uploadBrandLogoOptimized } from './adMediaUpload'

/* ================================================================== TAXONOMY */

export interface AdFormatMeta {
  key: AdFormat
  label: string
  tagline: string
  aspectHint: string
  storageLabel: string
  defaultPlacements: AdPlacement[]
}

export const AD_FORMATS: Record<AdFormat, AdFormatMeta> = {
  image: {
    key: 'image',
    label: 'Image Ad',
    tagline: 'Single crisp photo with headline & action button.',
    aspectHint: '4:5, 1:1 or 16:9 image',
    storageLabel: 'Fast HD image',
    defaultPlacements: ['feed', 'discover'],
  },
  video: {
    key: 'video',
    label: 'Video Ad',
    tagline: 'Short promotional video with auto-generated poster frame.',
    aspectHint: 'MP4 / WebM up to 60s',
    storageLabel: 'Smooth HD streaming',
    defaultPlacements: ['feed', 'discover'],
  },
  carousel: {
    key: 'carousel',
    label: 'Carousel Ad',
    tagline: '2–6 swipeable image or video cards with unique links.',
    aspectHint: 'Mixed images & clips',
    storageLabel: '2–6 swipeable cards',
    defaultPlacements: ['feed', 'discover'],
  },
  slideshow: {
    key: 'slideshow',
    label: 'Slideshow Ad',
    tagline: 'Lightweight animated promotional video built from 2–6 photos.',
    aspectHint: '2–6 photos -> motion video',
    storageLabel: 'Auto-animated motion ad',
    defaultPlacements: ['feed', 'discover', 'reels'],
  },
  collection: {
    key: 'collection',
    label: 'Collection Ad',
    tagline: 'Hero showcase + scrollable product catalogue cards & prices.',
    aspectHint: 'Cover media + 2–8 products',
    storageLabel: 'Shoppable product rail',
    defaultPlacements: ['feed', 'discover'],
  },
  story: {
    key: 'story',
    label: 'Story Ad',
    tagline: 'Full-screen 9:16 vertical ad with interactive story viewer.',
    aspectHint: '9:16 vertical image or video',
    storageLabel: 'Full-screen 9:16 story',
    defaultPlacements: ['feed', 'discover', 'reels'],
  },
  reels: {
    key: 'reels',
    label: 'Reels Ad',
    tagline: 'Full-attention vertical short video placed inside Campus Reels.',
    aspectHint: '9:16 vertical video <= 30s',
    storageLabel: '9:16 vertical Reels slot',
    defaultPlacements: ['reels', 'feed'],
  },
}

export type BrandCategory =
  | 'cafe_food'
  | 'events_fests'
  | 'student_clubs'
  | 'edtech_courses'
  | 'fashion_merch'
  | 'tech_apps'
  | 'local_services'
  | 'other'

export const BRAND_CATEGORIES: Record<BrandCategory, { label: string; hint: string }> = {
  cafe_food: { label: 'Café & Food', hint: 'Hangouts, cloud kitchens, student meal deals' },
  events_fests: { label: 'Events & Fests', hint: 'College fests, concerts, hackathons, workshops' },
  student_clubs: { label: 'Student Clubs', hint: 'Societies, cultural cells, sports & coding clubs' },
  edtech_courses: { label: 'EdTech & Prep', hint: 'Cohorts, bootcamps, exam prep & stationery' },
  fashion_merch: { label: 'Merch & Apparel', hint: 'Hoodies, drops, thrift, campus streetwear' },
  tech_apps: { label: 'Tech & Apps', hint: 'Student SaaS, developer tools, AI startups' },
  local_services: { label: 'Campus Services', hint: 'PGs, laundromat, print shops, bike rentals' },
  other: { label: 'Other Brand', hint: 'Local businesses & campus creators' },
}

export type BrandVerificationStatus = 'unverified' | 'pending' | 'verified' | 'suspended'

export type CampaignObjective = 'awareness' | 'traffic' | 'event' | 'offer' | 'engagement'

export const CAMPAIGN_OBJECTIVES: Record<CampaignObjective, { label: string; summary: string; defaultCta: CtaKey }> = {
  awareness: {
    label: 'Brand Awareness',
    summary: 'Introduce your brand or club across targeted campuses.',
    defaultCta: 'learn_more',
  },
  traffic: {
    label: 'Website Traffic',
    summary: 'Drive clicks straight to your landing page or portfolio.',
    defaultCta: 'visit_website',
  },
  event: {
    label: 'Event Registrations',
    summary: 'Promote fests, hackathons, orientations & workshops.',
    defaultCta: 'register_now',
  },
  offer: {
    label: 'Student Offer / Deal',
    summary: 'Highlight campus discounts with a scannable QR pass.',
    defaultCta: 'view_offer',
  },
  engagement: {
    label: 'Local Directions & Visits',
    summary: 'Bring nearby students to your store, café, or stall.',
    defaultCta: 'get_directions',
  },
}

export type AdPlacement = 'feed' | 'discover' | 'reels'

export const AD_PLACEMENTS: Record<AdPlacement, { label: string; desc: string }> = {
  feed: { label: 'Home Feed', desc: 'Native sponsored card interleaved in student campus feeds' },
  discover: { label: 'Discover Spotlight', desc: 'Featured card when browsing across campus picks' },
  reels: { label: 'Reels / Video Slot', desc: 'Full-attention vertical/media placement between campus reels' },
}

export type AdExitClass =
  | 'irrelevant'
  | 'seen_too_often'
  | 'hide_brand'
  | 'misleading'
  | 'inappropriate'

export interface AdExitClassMeta {
  key: AdExitClass
  title: string
  subtitle: string
  durationLabel: string
  severity: 'preference' | 'frequency' | 'brand_mute' | 'policy'
  requiresNote?: boolean
}

export const AD_EXIT_CLASSES: AdExitClassMeta[] = [
  {
    key: 'irrelevant',
    title: 'Not relevant to me',
    subtitle: 'Hide this ad and calibrate future placements away from this offer.',
    durationLabel: 'Hidden for 30 days',
    severity: 'preference',
  },
  {
    key: 'seen_too_often',
    title: 'Already saw this / too often',
    subtitle: 'Pause repeating this campaign card in your feed.',
    durationLabel: 'Hidden for 30 days',
    severity: 'frequency',
  },
  {
    key: 'hide_brand',
    title: 'Mute all ads from this brand',
    subtitle: 'Suppress every campaign launched by this Brand ID.',
    durationLabel: 'Brand muted for 90 days',
    severity: 'brand_mute',
  },
  {
    key: 'misleading',
    title: 'Misleading or broken offer',
    subtitle: 'Broken link, misleading pricing, or inaccurate student discount.',
    durationLabel: 'Removed + flagged (180 days)',
    severity: 'policy',
    requiresNote: true,
  },
  {
    key: 'inappropriate',
    title: 'Inappropriate or unsafe content',
    subtitle: 'Report policy violations directly to the CAMPUS moderation queue.',
    durationLabel: 'Removed + reported (180 days)',
    severity: 'policy',
    requiresNote: true,
  },
]

export const EXIT_CLASS_LABELS: Record<AdExitClass, string> = {
  irrelevant: 'Not relevant',
  seen_too_often: 'Seen too often',
  hide_brand: 'Brand muted',
  misleading: 'Misleading offer',
  inappropriate: 'Inappropriate',
}

export const EXTENDED_STATUS_LABELS: Record<CampaignStatus, string> = {
  draft: 'Draft',
  pending_review: 'In Review',
  scheduled: 'Scheduled',
  active: 'Active',
  paused: 'Paused',
  rejected: 'Needs Changes',
  completed: 'Completed',
  archived: 'Archived',
}

/* ===================================================================== TYPES */

export interface AdBrand {
  id: string
  owner_id: string
  handle: string
  name: string
  tagline: string | null
  category: BrandCategory
  bio: string | null
  website_url: string | null
  instagram_handle: string | null
  contact_email: string | null
  contact_phone: string | null
  logo_path: string | null
  logo_url: string | null
  qr_slug: string
  verification_status: BrandVerificationStatus
  verification_note: string | null
  qr_scans_count: number
  created_at: string
  updated_at: string
}

export interface UpsertBrandInput {
  id?: string | null
  handle: string
  name: string
  tagline?: string | null
  category: BrandCategory
  bio?: string | null
  website_url?: string | null
  instagram_handle?: string | null
  contact_email?: string | null
  contact_phone?: string | null
  logo_path?: string | null
  logo_url?: string | null
  requestVerification?: boolean
}

export interface MyCampaignRow {
  id: string
  brand_id: string | null
  brand_handle: string | null
  brand_name: string
  brand_verified: boolean
  name: string
  advertiser_name: string
  advertiser_logo_url: string | null
  headline: string
  description: string
  cta: CtaKey
  destination_url: string
  objective: CampaignObjective
  ad_format?: AdFormat
  media_provider?: 'supabase' | 'imagekit' | 'b2' | 'hybrid'
  creative_slides?: AdCreativeSlide[]
  collection_items?: AdCollectionItem[]
  placements: AdPlacement[]
  qr_enabled: boolean
  qr_slug: string | null
  status: CampaignStatus
  review_status_note: string | null
  creative_kind: 'image' | 'video' | null
  creative_mime: string | null
  creative_path: string | null
  creative_thumb_path: string | null
  creative_duration_seconds: number | null
  start_at: string
  end_at: string
  budget: number | null
  impressions_count: number
  clicks_count: number
  exits_count: number
  qr_scans_count: number
  colleges: AdCollegeChip[]
  created_at: string
  updated_at: string
}

export interface CreateBrandCampaignInput {
  brand_id: string
  name: string
  headline: string
  description: string
  cta: CtaKey
  destination_url: string
  start_at: string
  end_at: string
  objective: CampaignObjective
  ad_format?: AdFormat
  placements: AdPlacement[]
  qr_enabled?: boolean
  budget?: number | null
}

export interface ResolvedQrLanding {
  brand: {
    id: string
    handle: string
    name: string
    tagline: string | null
    category: BrandCategory
    bio: string | null
    website_url: string | null
    instagram_handle: string | null
    logo_path: string | null
    logo_url: string | null
    qr_slug: string
    verified: boolean
    verification_status: BrandVerificationStatus
    qr_scans_count: number
  } | null
  campaigns: Array<{
    id: string
    name: string
    headline: string
    description: string
    cta: CtaKey
    destination_url: string
    objective: CampaignObjective
    ad_format?: AdFormat
    media_provider?: string
    creative_kind: 'image' | 'video'
    creative_path: string
    creative_thumb_path: string | null
    creative_slides?: AdCreativeSlide[]
    collection_items?: AdCollectionItem[]
    qr_slug: string | null
    end_at: string
  }>
  matched_campaign_id: string | null
}

export interface ReviewQueueCampaign {
  id: string
  name: string
  advertiser_name: string
  brand_id: string | null
  brand_handle: string | null
  brand_verified: boolean
  headline: string
  description: string
  cta: CtaKey
  destination_url: string
  objective: CampaignObjective
  ad_format?: AdFormat
  media_provider?: string
  creative_slides?: AdCreativeSlide[]
  collection_items?: AdCollectionItem[]
  placements: AdPlacement[]
  status: CampaignStatus
  creative_kind: 'image' | 'video'
  creative_path: string
  creative_thumb_path: string | null
  start_at: string
  end_at: string
  owner_name: string
  colleges: AdCollegeChip[]
  created_at: string
}

export interface ReviewQueueBrand {
  id: string
  handle: string
  name: string
  tagline: string | null
  category: BrandCategory
  website_url: string | null
  instagram_handle: string | null
  contact_email: string | null
  logo_path: string | null
  logo_url: string | null
  qr_slug: string
  verification_status: BrandVerificationStatus
  verification_note: string | null
  qr_scans_count: number
  owner_name: string
  created_at: string
}

export interface ReviewQueuePayload {
  campaigns: ReviewQueueCampaign[]
  brands: ReviewQueueBrand[]
}

/* ================================================================ VALIDATORS */

export function normalizeBrandHandle(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 32)
}

export function validateBrandInput(input: {
  handle: string
  name: string
  website_url?: string
  contact_email?: string
}): string[] {
  const issues: string[] = []
  const name = input.name.trim()
  if (name.length < 2 || name.length > 80) {
    issues.push('Brand display name must be 2–80 characters.')
  }
  const handle = input.handle.trim().toLowerCase().replace(/^@+/, '')
  if (!/^[a-z0-9][a-z0-9_-]{1,30}[a-z0-9]$/.test(handle)) {
    issues.push('Brand handle must be 3–32 characters (lowercase letters, numbers, _ or -).')
  }
  const web = (input.website_url || '').trim()
  if (web && !/^https?:\/\/[^\s]+$/i.test(web)) {
    issues.push('Website URL must begin with http:// or https://.')
  }
  const email = (input.contact_email || '').trim()
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    issues.push('Enter a valid business email address.')
  }
  return issues
}

/* ===================================================================== CLIENT */

function getClient() {
  if (!supabase) throw new Error('Supabase is not configured in this build.')
  return supabase
}

async function rpc<T>(fn: string, args: Record<string, unknown>, fallback: string): Promise<T> {
  const client = getClient()
  const { data, error } = await client.rpc(fn, args)
  if (error) {
    throw new Error(friendlyMessage(error) || fallback)
  }
  return data as T
}

export function resolveBrandLogoUrl(brand: { logo_path?: string | null; logo_url?: string | null } | null | undefined): string | null {
  if (!brand) return null
  const raw = brand.logo_url || brand.logo_path || null
  if (!raw) return null
  return optimizeAdImageUrl(raw, 512, 85) ?? adMediaUrl(raw)
}

/* ================================================================== BRANDS */

export async function listMyBrands(): Promise<AdBrand[]> {
  const rows = await rpc<AdBrand[]>('list_my_brands', {}, 'Could not load your Brand IDs.')
  return Array.isArray(rows) ? rows : []
}

export async function upsertMyBrand(input: UpsertBrandInput): Promise<AdBrand> {
  return rpc<AdBrand>('upsert_my_brand', {
    p_id: input.id ?? null,
    p_handle: input.handle.trim(),
    p_name: input.name.trim(),
    p_tagline: input.tagline?.trim() || null,
    p_category: input.category,
    p_bio: input.bio?.trim() || null,
    p_website_url: input.website_url?.trim() || null,
    p_instagram_handle: input.instagram_handle?.trim() || null,
    p_contact_email: input.contact_email?.trim() || null,
    p_contact_phone: input.contact_phone?.trim() || null,
    p_logo_path: input.logo_path ?? null,
    p_logo_url: input.logo_url?.trim() || null,
    p_request_verification: Boolean(input.requestVerification),
  }, 'Could not save your Brand ID.')
}

export function uploadBrandLogo(brandId: string, file: File, onProgress?: (pct: number) => void) {
  const controller = new AbortController()
  const promise = uploadBrandLogoOptimized({
    brandId,
    file,
    onProgress,
    signal: controller.signal,
  }).then(res => ({
    path: res.provider === 'supabase' ? res.path : null,
    publicUrl: res.publicUrl,
  }))
  return {
    path: `brands/${brandId}/logo`,
    cancel: () => controller.abort(),
    promise,
  }
}

/* ========================================================== SELF-SERVE ADS */

export async function listMyCampaigns(): Promise<MyCampaignRow[]> {
  const rows = await rpc<MyCampaignRow[]>('list_my_campaigns', {}, 'Could not load your campaigns.')
  return Array.isArray(rows) ? rows : []
}

export async function createBrandCampaign(input: CreateBrandCampaignInput): Promise<string> {
  const args: Record<string, unknown> = {
    p_brand_id: input.brand_id,
    p_name: input.name,
    p_headline: input.headline,
    p_description: input.description,
    p_cta: input.cta,
    p_destination_url: input.destination_url,
    p_start_at: input.start_at,
    p_end_at: input.end_at,
    p_objective: input.objective,
    p_placements: input.placements,
    p_qr_enabled: input.qr_enabled ?? true,
    p_budget: input.budget ?? null,
  }
  if (input.ad_format) args.p_ad_format = input.ad_format
  return rpc<string>('create_brand_campaign', args, 'Could not create campaign.')
}

export async function setMyCampaignTargets(campaignId: string, collegeIds: string[]): Promise<void> {
  await rpc<void>('set_my_campaign_targets', {
    p_campaign: campaignId,
    p_colleges: collegeIds,
  }, 'Could not save college targeting.')
}

function isMissingRpcError(err: { code?: string; message?: string } | null | undefined, fn: string): boolean {
  if (!err) return false
  const msg = (err.message || '').toLowerCase()
  return (
    err.code === 'PGRST202'
    || err.code === '42883'
    || msg.includes(`function public.${fn}`)
    || (msg.includes('could not find the function') && msg.includes(fn))
  )
}

/**
 * Privacy-safe campus search for self-serve Brand ID owners.
 * Calls `search_colleges_for_brand_targeting` (verified colleges only, zero profile
 * headcount exposure). Falls back strictly to reading verified rows from `public.colleges`
 * if migration 0105 has not been executed yet — never calls the admin directory RPC.
 */
export async function searchCollegesForBrandTargeting(
  q: string,
  limit = 24,
  offset = 0,
): Promise<AdCollegeHit[]> {
  const client = getClient()
  const trimmed = q.trim()
  const safeLimit = Math.max(1, Math.min(limit, 25))
  const safeOffset = Math.max(0, offset)

  const { data, error } = await client.rpc('search_colleges_for_brand_targeting', {
    p_q: trimmed || null,
    p_limit: safeLimit,
    p_offset: safeOffset,
  })

  if (!error) {
    const rows = Array.isArray(data) ? (data as AdCollegeHit[]) : []
    return rows.map(row => ({ ...row, member_count: null }))
  }

  if (!isMissingRpcError(error, 'search_colleges_for_brand_targeting')) {
    throw new Error(friendlyMessage(error) || 'Could not search campuses.')
  }

  // Fallback only when migration 0105 is pending: read verified `public.colleges` rows
  // with zero `profiles` joins or counts, filtered client-side to avoid PostgREST filter syntax issues.
  const { data: sessionData } = await client.auth.getSession()
  if (!sessionData?.session?.user) {
    throw new Error('Sign in required to search target campuses.')
  }

  const full = await client
    .from('colleges')
    .select('id, name, short_name, city, state, verified, verification_status, locality')
    .order('name')
    .limit(400)

  let rawRows: Array<Record<string, unknown>> = []
  if (!full.error) {
    rawRows = (full.data ?? []) as Array<Record<string, unknown>>
  } else {
    const basic = await client
      .from('colleges')
      .select('id, name, short_name, city, verified')
      .eq('verified', true)
      .order('name')
      .limit(400)
    if (basic.error) {
      throw new Error(friendlyMessage(basic.error) || 'Could not search campuses.')
    }
    rawRows = (basic.data ?? []) as Array<Record<string, unknown>>
  }

  const term = trimmed.toLowerCase()
  const verifiedRows = rawRows
    .filter(row => {
      const vs = row.verification_status as string | null | undefined
      if (vs === 'rejected') return false
      return vs === 'verified' || Boolean(row.verified)
    })
    .filter(row => {
      if (!term) return true
      const hay = [
        row.name,
        row.short_name,
        row.city,
        row.state,
        row.locality,
      ]
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
        .join(' ')
        .toLowerCase()
      return hay.includes(term)
    })

  return verifiedRows.slice(safeOffset, safeOffset + safeLimit).map(row => ({
    id: String(row.id),
    name: String(row.name ?? ''),
    short_name: (row.short_name as string | null) ?? null,
    city: (row.city as string | null) ?? null,
    state: (row.state as string | null) ?? null,
    verified: true,
    member_count: null,
  }))
}

export async function attachMyCampaignCreative(opts: {
  campaignId: string
  kind: 'image' | 'video'
  mime: string
  path: string
  sizeBytes: number
  durationSeconds?: number | null
  thumbPath?: string | null
  adFormat?: AdFormat
  mediaProvider?: 'supabase' | 'imagekit' | 'b2' | 'hybrid'
  creativeSlides?: AdCreativeSlide[]
  collectionItems?: AdCollectionItem[]
}): Promise<void> {
  const args: Record<string, unknown> = {
    p_campaign: opts.campaignId,
    p_kind: opts.kind,
    p_mime: opts.mime,
    p_path: opts.path,
    p_size_bytes: opts.sizeBytes,
    p_duration_seconds: opts.durationSeconds ?? null,
    p_thumb_path: opts.thumbPath ?? null,
  }
  if (opts.adFormat) args.p_ad_format = opts.adFormat
  if (opts.mediaProvider) args.p_media_provider = opts.mediaProvider
  if (opts.creativeSlides) args.p_creative_slides = opts.creativeSlides
  if (opts.collectionItems) args.p_collection_items = opts.collectionItems
  await rpc<void>('attach_my_campaign_creative', args, 'Could not attach creative.')
}

export async function updateMyCampaign(campaignId: string, patch: Record<string, unknown>): Promise<void> {
  await rpc<void>('update_my_campaign', {
    p_campaign: campaignId,
    p_patch: patch,
  }, 'Could not update campaign.')
}

export async function submitMyCampaignForReview(campaignId: string): Promise<void> {
  await rpc<void>('submit_my_campaign_for_review', {
    p_campaign: campaignId,
  }, 'Could not submit campaign for review.')
}

export async function setMyCampaignPause(campaignId: string, action: 'pause' | 'archive'): Promise<void> {
  await rpc<void>('set_my_campaign_pause', {
    p_campaign: campaignId,
    p_action: action,
  }, `Could not ${action} campaign.`)
}

export async function getMyCampaignAnalytics(campaignId: string): Promise<AdAnalytics> {
  return rpc<AdAnalytics>('get_my_campaign_analytics', {
    p_campaign: campaignId,
  }, 'Could not load campaign analytics.')
}

/* ======================================================== EXITS & QR ROUTES */

export async function recordAdExit(opts: {
  campaignId: string
  displayId?: string | null
  exitClass: AdExitClass
  placement?: AdPlacement
  note?: string | null
}): Promise<{ ok: boolean; exit_class: AdExitClass; hide_days: number }> {
  return rpc<{ ok: boolean; exit_class: AdExitClass; hide_days: number }>('record_ad_exit', {
    p_campaign: opts.campaignId,
    p_display: opts.displayId ?? null,
    p_exit_class: opts.exitClass,
    p_placement: opts.placement ?? 'feed',
    p_note: opts.note?.trim() || null,
  }, 'Could not save ad preference.')
}

export async function resolveBrandQr(slug: string): Promise<ResolvedQrLanding | null> {
  return rpc<ResolvedQrLanding | null>('resolve_brand_qr', {
    p_slug: slug.trim(),
  }, 'Could not load brand profile.')
}

export async function recordBrandQrScan(opts: {
  slug: string
  campaignId?: string | null
  source?: 'qr' | 'share_link' | 'profile_card'
}): Promise<boolean> {
  try {
    return await rpc<boolean>('record_brand_qr_scan', {
      p_slug: opts.slug.trim(),
      p_campaign: opts.campaignId ?? null,
      p_source: opts.source ?? 'qr',
    }, 'Could not log QR scan.')
  } catch {
    return false
  }
}

/* ============================================================ ADMIN REVIEW */

export async function fetchReviewQueueAdmin(): Promise<ReviewQueuePayload> {
  return rpc<ReviewQueuePayload>('list_review_queue_admin', {}, 'Could not load review queue.')
}

export async function reviewCampaignAdmin(
  campaignId: string,
  decision: 'approve' | 'reject',
  note?: string | null,
): Promise<CampaignStatus> {
  return rpc<CampaignStatus>('review_sponsored_campaign_admin', {
    p_campaign: campaignId,
    p_decision: decision,
    p_note: note?.trim() || null,
  }, 'Could not review campaign.')
}

export async function verifyBrandAdmin(
  brandId: string,
  status: 'verified' | 'unverified' | 'suspended',
  note?: string | null,
): Promise<void> {
  await rpc<void>('verify_brand_admin', {
    p_brand: brandId,
    p_status: status,
    p_note: note?.trim() || null,
  }, 'Could not update brand verification status.')
}
