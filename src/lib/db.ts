import { supabase } from './supabase'
import { compressImage } from './media'
import { createPresenceCoordinator, type PresenceChannelLike } from './onlinePresence'
import { onAppPause, onAppResume } from '../platform/lifecycle'
import { publicWebOrigin } from '../platform/platform'
import * as clientCache from './cache'
import { cachedMediaUrl, warmMedia } from './mediaCache'
import { clearSignedMediaSession, isRestrictedExternalMediaUrl, signExternalMediaUrl } from './signedMedia'
import { computeCompatibleForYouScore } from './algorithm/ranker'
import {
  normalizeNickname,
  normalizeThemeId,
  normalizeWallpaperId,
  type ChatThemeId,
  type ChatWallpaperId,
} from './chatCustomPrefs'
import {
  isHybridMediaEnabled,
  normalizeMediaMime,
  uploadAvatarMedia,
  uploadChatMedia,
  uploadPostMedia,
  type StorageProvider,
} from '../services/mediaUploadService'

/**
 * Cache namespace for per-user rows. AuthProvider sets this as soon as a
 * session is known, before any read; sign-out resets it to 'anon' and clears
 * the previous user's entries so a shared phone can never show them again.
 */
let cacheScope = 'anon'

export function setCacheScope(userId: string | null): void {
  cacheScope = userId ?? 'anon'
}

export function getCacheScope(): string {
  return cacheScope
}

/**
 * Typed data access for CAMPUS.
 *
 * Every function here works against the Supabase project configured in `.env`
 * and degrades gracefully: when a table or function from
 * `supabase/migrations/0001_explore_first_onboarding.sql` has not been applied
 * yet, the capability flags in `probeCaps()` are false and callers fall back to
 * the parts of the schema that already exist. Errors are always surfaced to the
 * UI — nothing here pretends that a write succeeded.
 */

export type College = {
  id: string
  name: string
  short_name: string
  city: string
  verified: boolean
  /** 0057: present when the caller selects the column */
  locality?: string | null
  institution_type?: string | null
  /** 0057 hierarchy: derived group of this institution (for profile display) */
  group_name?: string | null
}

/** One ranked row of the 0057 directory search (search_institutions RPC). */
export type InstitutionHit = {
  id: string
  campus_id: string | null
  name: string
  short_name: string
  institution_type: string | null
  locality: string | null
  campus_name: string | null
  campus_locality: string | null
  group_name: string | null
  verified: boolean
  rank: number
}

export type InstitutionDept = { id: string; name: string; abbreviation: string | null }
export type InstitutionProgram = { id: string; name: string; level: string }
export type InstitutionCampus = {
  id: string
  name: string
  locality: string
  city: string
  address: string | null
  is_primary: boolean
}


export type Topic = { id: string; name: string; post_count: number }
export type Club = { id: string; name: string; description: string }

export type Profile = {
  id: string
  username: string | null
  display_name: string
  first_name: string | null
  last_name: string | null
  bio: string
  avatar_url: string | null
  college_id: string | null
  course: string | null
  department: string | null
  year_of_study: number | null
  /** 0010: verification lives here — only admins can flip it (trigger + RPC) */
  is_verified: boolean
  is_private: boolean
  role: string
  /** 0043: 'active' | 'suspended' — present when the caller selects it */
  account_status?: string
  onboarding_step: number | null
  onboarding_completed_at: string | null
  /** 0009: last time the username changed — null until the first change */
  username_changed_at: string | null
  /** 0057: structured academic identity — present when the caller selects them */
  department_id?: string | null
  campus_id?: string | null
  academic_program_id?: string | null
  semester?: number | null
  college_declared_at?: string | null
  /** 0106: one-time academic schedule lock & progression anchor */
  academic_declared_at?: string | null
  academic_anchor_year?: number | null
  academic_anchor_semester?: number | null
  /**
   * 0057: the same academic identity RESOLVED to names, read through the
   * profile's own foreign keys. Present on a 0057 database; null when the
   * directory tables are missing or the member has no college yet. Never
   * persisted — a stale value is dropped by patchProfile.
   */
  academic?: ProfileAcademic | null
}

/** Resolved institution / campus / department / program names for display. */
export type ProfileAcademic = {
  collegeName: string | null
  collegeShortName: string | null
  officialName: string | null
  collegeLocality: string | null
  institutionType: string | null
  groupName: string | null
  campusName: string | null
  campusLocality: string | null
  departmentName: string | null
  programName: string | null
  programLevel: string | null
}

export type Caps = {
  loaded: boolean
  /** profiles.first_name / department / onboarding_step / onboarding_completed_at exist */
  profileExtras: boolean
  /** public.college_suggestions exists */
  suggestions: boolean
  /** public.profile_interests exists */
  interests: boolean
  /** public.user_blocks exists */
  blocks: boolean
  /** public.username_available() exists */
  usernameRpc: boolean
  /** public.reports is readable (always true once schema.sql is applied) */
  reports: boolean
  /** storage bucket 'avatars' exists and accepts uploads */
  avatars: boolean
  /** 0026: public.list_saved_items + saved_resources exist (Saved page) */
  savedItems: boolean
  /** 0027: public.list_leaderboard exists (Leaderboard page) */
  leaderboard: boolean
  /** 0057: profiles.department_id / campus_id / academic_program_id / semester exist */
  institutionFields: boolean
  /** 0057: public.search_institutions() exists (structured Pune directory) */
  institutionSearch: boolean
  /** 0057: departments / academic_programs / campuses / institution_groups readable */
  institutionTables: boolean
  /** 0060: public.list_institution_campuses() exists (campus step in the wizard) */
  campusStep: boolean
  /** 0059: public.list_group_posts / list_group_peers exist (group discovery) */
  groupDiscovery: boolean
  /** 0106: profiles.academic_declared_at + lock trigger exist */
  academicLock: boolean
}

export const EMPTY_CAPS: Caps = {
  loaded: false,
  profileExtras: false,
  suggestions: false,
  interests: false,
  blocks: false,
  usernameRpc: false,
  reports: false,
  avatars: false,
  savedItems: false,
  leaderboard: false,
  institutionFields: false,
  institutionSearch: false,
  institutionTables: false,
  campusStep: false,
  groupDiscovery: false,
  academicLock: false,
}

export const PROFILE_BASE_COLUMNS =
  'id, username, display_name, bio, avatar_url, college_id, course, year_of_study, is_private'
export const PROFILE_EXTRA_COLUMNS =
  'first_name, last_name, department, role, onboarding_step, onboarding_completed_at, username_changed_at, is_verified'

const USERNAME_RE = /^[a-z0-9_]{3,20}$/

/** Lowercase, strip a leading @, turn spaces into underscores, drop anything else. */
export function normalizeUsername(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
}

/** Returns a human message when the username is not acceptable, else null. */
export function usernameError(value: string): string | null {
  if (value.length < 3) return 'Usernames are at least 3 characters.'
  if (value.length > 20) return 'Usernames are at most 20 characters.'
  if (!USERNAME_RE.test(value)) return 'Use only letters, numbers and underscores.'
  if (/^(admin|campus|root|support|official|system)$/i.test(value)) return 'That username is reserved.'
  return null
}

export function isValidUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

/** Turn Supabase/Postgres errors into sentences a student can act on. */
export function friendlyMessage(error: unknown): string {
  const anyError = error as { message?: string; code?: string; details?: string; hint?: string } | null
  const raw = String(anyError?.message ?? error ?? 'Something went wrong.')
  const detailText = `${anyError?.code ?? ''} ${raw} ${anyError?.details ?? ''} ${anyError?.hint ?? ''}`
  if (anyError?.code === '23505' || /23505|unique constraint|duplicate key/i.test(raw)) {
    if (/clubs_active_name_scope_uniq/i.test(detailText)) {
      return 'A community with that name already exists in this scope.'
    }
    if (/clubs_slug_unique/i.test(detailText)) {
      return 'That URL slug is already taken — try another.'
    }
    return 'That username was just taken by someone else. Please choose another.'
  }
  if (/permission denied|row-level security/i.test(raw)) {
    // keep the raw message — it names the exact table/policy that refused,
    // which is what honest diagnosis of RLS failures needs
    return raw
  }
  if (/DatabaseInvalidObjectDefinition|42P17|schema is invalid or incompatible|infinite recursion/i.test(raw)) {
    return 'Private file signing is waiting on a pending database security update (migration 0123 / 42P17). Apply migration 0123 in Supabase SQL Editor to restore document links.'
  }
  if (/PGRST203|could not choose the best candidate function/i.test(raw)) {
    return 'A database function has duplicate versions (PGRST203) — apply the latest migration or reload the API schema.'
  }
  // 0060-0064: the client is newer than the deployed database. PGRST205 is a
  // missing table/view, PGRST202 a missing function, PGRST204 a missing column
  // - for every flow added by these migrations they all mean the same thing:
  // the SQL editor has not been given the migrations yet. Naming the chain is
  // the difference between a 20-second fix and guessing which file to apply.
  if (anyError?.code === 'PGRST205'
    || anyError?.code === 'PGRST202'
    || anyError?.code === 'PGRST204'
    || /could not find the (table|function|column)/i.test(raw)) {
    return 'This version of CAMPUS needs the database migrated: apply every file in supabase/migrations from 0060_institution_campus_step.sql through 0064_communities_group_department_scope.sql in the Supabase SQL editor, in numeric order, then reload.'
  }
  if (/does not exist|schema cache|PGRST20|PGRST3/i.test(raw)) {
    return 'A required database piece is missing. Apply supabase/migrations/0001_explore_first_onboarding.sql and 0002_real_feed.sql in the Supabase SQL editor.'
  }
  if (/invalid login credentials/i.test(raw)) return 'That email and password combination did not match.'
  if (/email not confirmed/i.test(raw)) return 'Confirm your email address first — check your inbox for the CAMPUS link.'
  if (/rate limit|too many/i.test(raw)) return 'Too many attempts. Wait a moment and try again.'
  if (/failed to fetch|networkerror|load failed/i.test(raw)) return 'Could not reach CAMPUS. Check your internet connection and try again.'
  return raw
}

const isMissingRelation = (error: { code?: string; message?: string } | null) =>
  !!error && (error.code === 'PGRST205' || /Could not find the table|schema cache/i.test(error.message ?? ''))

const isMissingColumn = (error: { code?: string; message?: string } | null) =>
  !!error && (error.code === 'PGRST204' || /does not exist/i.test(error.message ?? ''))

const isMissingFunction = (error: { code?: string; message?: string } | null) =>
  !!error && (error.code === 'PGRST202' || /Could not find the function|does not exist/i.test(error.message ?? ''))

/* -------------------------------------------------------------------------- */
/* Capability probe                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Schema capabilities change only when a migration is applied, but the probe is
 * a dozen round trips. Cache the answer on the device so a cold start never
 * waits for it: the cached flags paint immediately and a background refresh
 * keeps the next launch honest.
 */
const CAPS_KEY = 'campus.caps.v1'
const CAPS_FRESH_MS = 30 * 60_000
const CAPS_MAX_AGE_MS = 30 * 24 * 60 * 60_000

type Stamped<T> = { v: T; t: number }

function readStamped<T>(key: string): Stamped<T> | null {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Stamped<T>
    return parsed && parsed.v != null && typeof parsed.t === 'number' ? parsed : null
  } catch {
    return null
  }
}

function writeStamped<T>(key: string, value: T): void {
  try { localStorage.setItem(key, JSON.stringify({ v: value, t: Date.now() })) } catch { /* quota */ }
}

export function peekCachedCaps(): Caps | null {
  const hit = readStamped<Caps>(CAPS_KEY)
  if (!hit || Date.now() - hit.t > CAPS_MAX_AGE_MS) return null
  return hit.v
}

let capsTask: Promise<Caps> | null = null

/** Background refresh: one in flight, always writes the durable copy. */
function refreshCaps(): Promise<Caps> {
  if (capsTask) return capsTask
  capsTask = probeCapsRemote()
    .then(caps => { writeStamped(CAPS_KEY, caps); return caps })
    .finally(() => { capsTask = null })
  return capsTask
}

export async function probeCaps(): Promise<Caps> {
  const hit = readStamped<Caps>(CAPS_KEY)
  if (hit && Date.now() - hit.t <= CAPS_MAX_AGE_MS) {
    if (Date.now() - hit.t > CAPS_FRESH_MS) void refreshCaps().catch(() => undefined)
    return hit.v
  }
  return refreshCaps()
}

async function probeCapsRemote(): Promise<Caps> {
  const caps: Caps = { ...EMPTY_CAPS }
  const client = supabase
  if (!client) return caps

  const hasColumn = async (table: string, column: string) => {
    const { error } = await client.from(table).select(column).limit(0)
    return !error
  }
  const hasRelation = async (table: string) => {
    const { error } = await client.from(table).select('*').limit(0)
    if (!error) return true
    return !isMissingRelation(error) && !/PGRST2/.test(error.code ?? '')
  }

  const [profileExtras, suggestions, interests, blocks, reports, institutionFields, departmentsTable, programsTable, campusesTable, academicLock] = await Promise.all([
    hasColumn('profiles', 'onboarding_step'),
    hasRelation('college_suggestions'),
    hasRelation('profile_interests'),
    hasRelation('user_blocks'),
    hasRelation('reports'),
    hasColumn('profiles', 'department_id'),
    hasRelation('departments'),
    hasRelation('academic_programs'),
    hasRelation('campuses'),
    hasColumn('profiles', 'academic_declared_at'),
  ])
  const institutionTables = departmentsTable && programsTable && campusesTable

  // 0057: the structured institution directory search
  const { error: searchProbeError } = await client.rpc('search_institutions', { p_query: '', p_limit: 1 })
  const institutionSearch = !searchProbeError || !isMissingFunction(searchProbeError)

  // 0060: the campus step read (absent on a database where only 0057-0059 landed)
  const { error: campusProbeError } = await client.rpc('list_institution_campuses', {
    p_college: '00000000-0000-0000-0000-000000000000',
  })
  const campusStep = !campusProbeError || !isMissingFunction(campusProbeError)

  // 0059: the group discovery RPCs (both empty-safe for visitors, so the
  // probe is valid pre-login; anon callers get empty sets, never errors)
  const { error: groupProbeError } = await client.rpc('list_group_posts', { p_limit: 1, p_offset: 0 })
  const groupDiscovery = !groupProbeError || !isMissingFunction(groupProbeError)

  const { error: rpcError } = await client.rpc('username_available', { p_username: 'campus_probe_user' })
  const usernameRpc = !rpcError || !isMissingFunction(rpcError)

  // 0026: the Saved page read path exists only after the migration is applied
  const { error: savedError } = await client.rpc('list_saved_items', {
    p_kind: 'all', p_query: null, p_before: null, p_limit: 1, p_after_id: null,
  })
  const savedItems = !savedError || !isMissingFunction(savedError)

  // 0027: the Leaderboard read path exists only after the migration is applied
  const { error: lbError } = await client.rpc('list_leaderboard', {
    p_category: 'overall', p_period: 'week', p_limit: 1, p_offset: 0,
  })
  const leaderboard = !lbError || !isMissingFunction(lbError)

  // Storage: ask the bucket list; the avatars bucket is created by migration 0001.
  let avatars = false
  try {
    const { data, error } = await client.storage.listBuckets()
    if (!error && Array.isArray(data)) avatars = data.some(bucket => bucket.id === 'avatars')
  } catch {
    avatars = false
  }

  return { loaded: true, profileExtras, suggestions, interests, blocks, usernameRpc, reports, avatars, savedItems, leaderboard, institutionFields, institutionSearch, institutionTables, campusStep, groupDiscovery, academicLock }
}

/* -------------------------------------------------------------------------- */
/* Public directory data (readable by everyone)                                */
/* -------------------------------------------------------------------------- */

/**
 * The flat directory list used for DISPLAY fallbacks and pickers.
 *
 * 0057 rule: a `pending_review` institution is never a selectable, publicly
 * listed college, so it is excluded here (search_institutions() already
 * enforces the same rule server-side). The signed-in member's OWN college is
 * resolved through their profile embed instead, so excluding unverified rows
 * can never blank out a member who was attached to one before it was verified.
 * Staff moderation uses `loadDirectoryForStaff()`.
 */
/** The public directory changes rarely; six hours fresh is safe, then SWR. */
const DIRECTORY_TTL = 6 * 60 * 60_000
const DIRECTORY_MAX_AGE = 30 * 24 * 60 * 60_000

export async function loadColleges(): Promise<College[]> {
  return clientCache.cached('dir:colleges', () => loadCollegeRows(false), {
    ttlMs: DIRECTORY_TTL,
    maxAgeMs: DIRECTORY_MAX_AGE,
  })
}

/** Staff view: every directory row, including pending_review (0057/0061). */
export async function loadDirectoryForStaff(): Promise<College[]> {
  return loadCollegeRows(true)
}

async function loadCollegeRows(includePending: boolean): Promise<College[]> {
  if (!supabase) return []
  // 0057: the group embed shows the full tree on profiles (derived, never
  // duplicated onto profiles themselves). Older schemas fall back cleanly.
  const full = await supabase
    .from('colleges')
    .select('id, name, short_name, city, verified, locality, institution_type, verification_status, institution_groups(name)')
    .order('name')
    .limit(500)
  if (!full.error) {
    const rows = ((full.data ?? []) as Array<Record<string, unknown>>)
      // pending_review stays out of the public directory; rows that predate
      // 0057 carry no status and keep their legacy `verified` meaning.
      .filter(row => includePending
        || row.verification_status == null
        || row.verification_status === 'verified')
    return rows.map(row => {
      const group = row.institution_groups as { name: string } | null
      return {
        id: row.id as string,
        name: row.name as string,
        short_name: row.short_name as string,
        city: row.city as string,
        verified: Boolean(row.verified),
        locality: (row.locality as string | null) ?? null,
        institution_type: (row.institution_type as string | null) ?? null,
        group_name: group?.name ?? null,
      }
    })
  }
  if (!isMissingColumn(full.error) && !isMissingFunction(full.error)) {
    throw new Error(friendlyMessage(full.error))
  }
  // Pre-0057 fallback: the flat legacy columns only.
  const { data, error } = await supabase
    .from('colleges')
    .select('id, name, short_name, city, verified')
    .eq('verified', true)
    .order('name')
    .limit(500)
  if (error) throw new Error(friendlyMessage(error))
  return (data ?? []) as College[]
}

/**
 * The signup college search: ranked, index-backed, alias/abbreviation/group/
 * locality aware (0057). Only VERIFIED institutions come back for members and
 * visitors; staff additionally see pending_review rows. Falls back to an
 * in-memory filter over loadColleges when 0057 is not applied yet, so the
 * wizard never hard-fails on an older schema.
 */
export async function searchInstitutions(
  query: string,
  caps: Caps,
  limit = 25,
): Promise<InstitutionHit[]> {
  if (!supabase) return []
  if (caps.institutionSearch) {
    const { data, error } = await supabase.rpc('search_institutions', {
      p_query: query,
      p_limit: limit,
    })
    if (error) throw new Error(friendlyMessage(error))
    return ((data ?? []) as Record<string, unknown>[]).map(row => ({
      id: row.id as string,
      campus_id: (row.campus_id as string | null) ?? null,
      name: (row.name as string) ?? '',
      short_name: (row.short_name as string) ?? '',
      institution_type: (row.institution_type as string | null) ?? null,
      locality: ((row.campus_locality ?? row.locality) as string | null) ?? null,
      campus_name: (row.campus_name as string | null) ?? null,
      campus_locality: (row.campus_locality as string | null) ?? null,
      group_name: (row.group_name as string | null) ?? null,
      verified: Boolean(row.verified),
      rank: Number(row.rank ?? 0),
    }))
  }
  // Pre-0057 fallback: the flat legacy list, filtered the old way.
  const term = query.trim().toLowerCase()
  const rows = await loadColleges()
  const base = !term ? rows.slice(0, limit) : rows
    .filter(college => `${college.name} ${college.short_name} ${college.city}`.toLowerCase().includes(term))
    .slice(0, limit)
  return base.map(college => ({
    id: college.id,
    campus_id: null,
    name: college.name,
    short_name: college.short_name,
    institution_type: college.institution_type ?? null,
    locality: college.locality ?? null,
    campus_name: null,
    campus_locality: null,
    group_name: null,
    verified: college.verified,
    rank: 0,
  }))
}

/** Institution-specific department list (0057); empty when none are seeded. */
export async function listDepartments(collegeId: string): Promise<InstitutionDept[]> {
  if (!supabase) return []
  const { data, error } = await supabase.rpc('list_departments', { p_college: collegeId })
  if (error) {
    // Pre-0057 schema: the caller falls back to the legacy free-text list.
    if (isMissingFunction(error)) return []
    throw new Error(friendlyMessage(error))
  }
  return ((data ?? []) as Record<string, unknown>[]).map(row => ({
    id: row.id as string,
    name: (row.name as string) ?? '',
    abbreviation: (row.abbreviation as string | null) ?? null,
  }))
}

/** Institution-specific program/course list (0057); empty when none are seeded. */
export async function listPrograms(collegeId: string): Promise<InstitutionProgram[]> {
  if (!supabase) return []
  const { data, error } = await supabase.rpc('list_programs', { p_college: collegeId })
  if (error) {
    if (isMissingFunction(error)) return []
    throw new Error(friendlyMessage(error))
  }
  return ((data ?? []) as Record<string, unknown>[]).map(row => ({
    id: row.id as string,
    name: (row.name as string) ?? '',
    level: (row.level as string) ?? 'undergraduate',
  }))
}

/**
 * Verified campuses of one institution (0060). Empty means the caller falls
 * back to the institution's primary campus from the search hit — the wizard
 * only ASKS for a campus when this returns more than one.
 */
export async function listInstitutionCampuses(collegeId: string): Promise<InstitutionCampus[]> {
  if (!supabase) return []
  const { data, error } = await supabase.rpc('list_institution_campuses', { p_college: collegeId })
  if (error) {
    if (isMissingFunction(error)) return []
    throw new Error(friendlyMessage(error))
  }
  return ((data ?? []) as Record<string, unknown>[]).map(row => ({
    id: row.id as string,
    name: (row.name as string) ?? '',
    locality: (row.locality as string) ?? '',
    city: (row.city as string) ?? 'Pune',
    address: (row.address as string | null) ?? null,
    is_primary: Boolean(row.is_primary),
  }))
}

export async function loadTopics(): Promise<Topic[]> {
  return clientCache.cached('dir:topics', async () => {
    if (!supabase) return []
    const { data, error } = await supabase
      .from('topics')
      .select('id, name, post_count')
      .order('post_count', { ascending: false })
      .limit(40)
    if (error) throw new Error(friendlyMessage(error))
    return (data ?? []) as Topic[]
  }, { ttlMs: DIRECTORY_TTL, maxAgeMs: DIRECTORY_MAX_AGE })
}

export async function loadClubs(): Promise<Club[]> {
  return clientCache.cached('dir:clubs', async () => {
    if (!supabase) return []
    const { data, error } = await supabase.from('clubs').select('id, name, description').order('name').limit(60)
    if (error) {
      if (isMissingRelation(error)) return []
      throw new Error(friendlyMessage(error))
    }
    return (data ?? []) as Club[]
  }, { ttlMs: DIRECTORY_TTL, maxAgeMs: DIRECTORY_MAX_AGE })
}

/* -------------------------------------------------------------------------- */
/* Profiles                                                                    */
/* -------------------------------------------------------------------------- */

const selectProfileWithLock = () =>
  `${PROFILE_BASE_COLUMNS}, ${PROFILE_EXTRA_COLUMNS}, college_declared_at, department_id, campus_id, academic_program_id, semester, academic_declared_at, academic_anchor_year, academic_anchor_semester`

const selectProfile = () =>
  `${PROFILE_BASE_COLUMNS}, ${PROFILE_EXTRA_COLUMNS}, department_id, campus_id, academic_program_id, semester`

export async function fetchProfile(userId: string): Promise<Profile | null> {
  if (!supabase) return null
  const first = await supabase.from('profiles').select(selectProfileWithLock()).eq('id', userId).maybeSingle()
  let data: unknown = first.data
  let error = first.error

  // Pre-0106 database: fall back cleanly to 0057 columns without dropping department_id/semester.
  if (error && isMissingColumn(error)) {
    const retry057 = await supabase.from('profiles').select(selectProfile()).eq('id', userId).maybeSingle()
    data = retry057.data
    error = retry057.error
  }

  // Migration 0001 not applied yet: retry with the columns that exist today.
  if (error && isMissingColumn(error)) {
    const retry = await supabase.from('profiles').select(`${PROFILE_BASE_COLUMNS}, ${PROFILE_EXTRA_COLUMNS}`).eq('id', userId).maybeSingle()
    data = retry.data
    error = retry.error
    // Migration 0057 not applied yet: drop the institution fields only.
    if (error && isMissingColumn(error)) {
      const retryBase = await supabase.from('profiles').select(PROFILE_BASE_COLUMNS).eq('id', userId).maybeSingle()
      data = retryBase.data
      error = retryBase.error
    }
  }
  if (error) throw new Error(friendlyMessage(error))
  const profile = (data as Profile | null) ?? null
  return profile ? { ...profile, academic: await resolveAcademic(profile) } : null
}

/**
 * Resolve a profile's academic identity to names in ONE read through the
 * profile's own foreign keys (0057). Any failure degrades to nulls: the caller
 * then falls back to the flat `course` / `department` text and the directory
 * list, which is exactly the pre-0057 behaviour. Nothing is invented.
 */
async function resolveAcademic(profile: Profile): Promise<ProfileAcademic | null> {
  if (!supabase || !profile.college_id) return null
  const { data, error } = await supabase
    .from('profiles')
    .select('colleges(name, official_name, short_name, locality, institution_type, institution_groups(name)),'
      + ' departments(name), academic_programs(name, level), campuses(name, locality)')
    .eq('id', profile.id)
    .maybeSingle()
  if (error || !data) return null

  const row = data as unknown as Record<string, unknown>
  const one = (value: unknown): Record<string, unknown> | null => {
    const item = Array.isArray(value) ? value[0] : value
    return item && typeof item === 'object' ? item as Record<string, unknown> : null
  }
  const college = one(row.colleges)
  const group = one(college?.institution_groups)
  const department = one(row.departments)
  const program = one(row.academic_programs)
  const campus = one(row.campuses)
  if (!college) return null

  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value : null)
  return {
    collegeName: text(college.name),
    collegeShortName: text(college.short_name),
    officialName: text(college.official_name),
    collegeLocality: text(college.locality),
    institutionType: text(college.institution_type),
    groupName: text(group?.name),
    campusName: text(campus?.name),
    campusLocality: text(campus?.locality),
    departmentName: text(department?.name) ?? text(profile.department),
    programName: text(program?.name) ?? text(profile.course),
    programLevel: text(program?.level),
  }
}

/**
 * The signed-in member's own profile is the one row every cold start needs
 * before it can paint the shell (name, avatar, college, role). Keep a stamped
 * copy on the device: AuthProvider renders it instantly, then revalidates.
 */
const PROFILE_PREFIX = 'campus.profile.v1.'
const PROFILE_MAX_AGE = 30 * 24 * 60 * 60_000

export function readCachedProfile(userId: string): Profile | null {
  if (!userId) return null
  const hit = readStamped<Profile>(PROFILE_PREFIX + userId)
  if (!hit || Date.now() - hit.t > PROFILE_MAX_AGE) return null
  return hit.v
}

export function writeCachedProfile(userId: string, profile: Profile | null): void {
  if (!userId || !profile) return
  writeStamped(PROFILE_PREFIX + userId, profile)
}

export function clearCachedProfile(userId: string): void {
  try { localStorage.removeItem(PROFILE_PREFIX + userId) } catch { /* ignore */ }
}

/** Sign-out: the next account on this phone must never see these rows. */
export async function clearUserCaches(userId: string): Promise<void> {
  clearCachedProfile(userId)
  attachmentUrlCache.clear()
  personaCache.clear()
  clearSignedMediaSession()
  try { localStorage.removeItem(CHAT_THREAD_INDEX) } catch { /* ignore */ }
  await Promise.all([
    clientCache.clearScope(userId),
    import('./mediaCache').then(m => m.clearMediaCache()).catch(() => undefined),
    import('./algorithm/userModel').then(m => m.clearUserModel(userId)).catch(() => undefined),
    import('./telemetry').then(m => m.clearTelemetryScope(userId)).catch(() => undefined),
  ])
}

/* -------------------------------------------------------------------------- */
/* Profile view cache                                                         */
/* -------------------------------------------------------------------------- */

/**
 * A profile screen needs two reads (the row and its counters) before it can
 * paint. Keeping the pair together means a revisit — including a switch back
 * from Chats or the feed — renders instantly and revalidates behind the UI.
 *
 * Scoped to the viewer, not 'public': a member profile is hidden from visitors
 * by RLS, and a shared phone must not hand one account's cached profile to the
 * next. Duplicating a row per account is cheap; leaking one is not.
 */
export type ProfileView = { profile: Profile; stats: ProfileStats }

const PROFILE_VIEW_MAX_AGE = 7 * 24 * 60 * 60_000

function profileViewKey(id: string): string {
  return `profile:view:${id}`
}

function profilePostsKey(id: string, kind: 'post' | 'reel', limit: number): string {
  return `profile:posts:${id}:${kind}:${limit}`
}

function profileFollowKey(id: string): string {
  return `profile:follow:${id}`
}

/** Synchronous (same session) — the first frame of a revisited profile. */
export function peekProfileView(id: string): ProfileView | null {
  if (!id) return null
  return clientCache.peek<ProfileView>(profileViewKey(id), cacheScope)?.value ?? null
}

/** Durable copy — survives an app restart. */
export async function readProfileView(id: string): Promise<ProfileView | null> {
  if (!id) return null
  const hit = await clientCache.get<ProfileView>(profileViewKey(id), cacheScope)
  if (!hit || Date.now() - hit.savedAt > PROFILE_VIEW_MAX_AGE) return null
  return hit.value
}

/** Network truth for the screen, written through to the device copy. */
export async function fetchProfileView(id: string): Promise<ProfileView> {
  const [profile, stats] = await Promise.all([fetchProfile(id), fetchProfileStats(id)])
  if (!profile) throw new Error('That member could not be found.')
  const view = { profile, stats }
  void clientCache.set(profileViewKey(id), view, cacheScope)
  return view
}

/** Keep cached profile header/stats aligned after local edits or follow flips. */
export function patchCachedProfileView(
  id: string,
  mutate: (view: ProfileView) => ProfileView,
): void {
  if (!id) return
  const key = profileViewKey(id)
  const hot = clientCache.peek<ProfileView>(key, cacheScope)
  if (hot) {
    void clientCache.set(key, mutate(hot.value), cacheScope)
    return
  }
  void clientCache.get<ProfileView>(key, cacheScope).then(hit => {
    if (hit) void clientCache.set(key, mutate(hit.value), cacheScope)
  })
}

export function peekProfilePosts(id: string, kind: 'post' | 'reel', limit = 24): CampusPost[] | null {
  if (!id) return null
  return clientCache.peek<CampusPost[]>(profilePostsKey(id, kind, limit), cacheScope)?.value ?? null
}

export async function readProfilePosts(id: string, kind: 'post' | 'reel', limit = 24): Promise<CampusPost[] | null> {
  if (!id) return null
  const hit = await clientCache.get<CampusPost[]>(profilePostsKey(id, kind, limit), cacheScope)
  if (!hit || Date.now() - hit.savedAt > PROFILE_VIEW_MAX_AGE) return null
  return hit.value
}

export async function fetchProfilePosts(id: string, kind: 'post' | 'reel', limit = 24): Promise<CampusPost[]> {
  const rows = await fetchMemberPosts(id, kind, limit)
  void clientCache.set(profilePostsKey(id, kind, limit), rows, cacheScope)
  return rows
}

export function peekProfileFollow(followedId: string): boolean | null {
  if (!followedId) return null
  const hit = clientCache.peek<boolean>(profileFollowKey(followedId), cacheScope)
  return hit ? hit.value : null
}

export async function readProfileFollow(followedId: string): Promise<boolean | null> {
  if (!followedId) return null
  const hit = await clientCache.get<boolean>(profileFollowKey(followedId), cacheScope)
  if (!hit || Date.now() - hit.savedAt > PROFILE_VIEW_MAX_AGE) return null
  return hit.value
}

export async function fetchProfileFollow(followerId: string, followedId: string): Promise<boolean> {
  const value = await isFollowing(followerId, followedId)
  void clientCache.set(profileFollowKey(followedId), value, cacheScope)
  return value
}

/**
 * Post writes are patched into the cached feed instead of dropping it: one
 * deleted or edited row must not cost the next cold start its whole page.
 */
async function patchCachedFeed(mutate: (posts: CampusPost[]) => CampusPost[]): Promise<void> {
  const key = feedKey(50)
  const hit = await clientCache.get<CampusPost[]>(key, cacheScope)
  if (!hit) return
  await clientCache.set(key, mutate(hit.value), cacheScope)
}

/** A published post is prepended, so the next open already contains it. */
export function prependCachedPost(post: CampusPost): void {
  void patchCachedFeed(list => (list.some(item => item.id === post.id) ? list : [post, ...list]))
}

/** A deleted post must never be painted from cache again — memory or disk. */
export function removeCachedPost(postId: string): void {
  void patchCachedFeed(list => list.filter(item => item.id !== postId))
}

/** Patch one row inside the cached feed after a like/unlike or an edit. */
export function patchCachedPost(postId: string, patch: Partial<CampusPost>): void {
  void patchCachedFeed(list => list.map(item => (item.id === postId ? { ...item, ...patch } : item)))
}

/**
 * A write that changes a collection's membership (or a row we cannot patch
 * from here) drops the affected caches so the next read refetches.
 */
export function invalidatePostCaches(): void {
  void clientCache.invalidatePrefix('feed:', cacheScope)
  invalidateProfilePostCaches()
}

/** Profile grids are small and cheap to refetch; drop them after any write. */
export function invalidateProfilePostCaches(): void {
  void clientCache.invalidatePrefix('profile:posts:', cacheScope)
}

/**
 * Make sure a profile row exists for the signed in user. The signup trigger in
 * schema.sql normally creates it; this is the safety net for accounts created
 * before that trigger existed. It never creates a duplicate row.
 */
export async function ensureProfile(user: { id: string; email?: string }): Promise<Profile | null> {
  const existing = await fetchProfile(user.id)
  if (existing) {
    writeCachedProfile(user.id, existing)
    return existing
  }
  if (!supabase) return null

  const display = (user.email ?? 'Campus Student').split('@')[0]
  const { error } = await supabase.from('profiles').insert({ id: user.id, display_name: display })
  if (error && !/duplicate key|23505/i.test(error.message ?? '')) throw new Error(friendlyMessage(error))
  const created = await fetchProfile(user.id)
  writeCachedProfile(user.id, created)
  return created
}

export type ProfilePatch = Partial<{
  first_name: string
  last_name: string
  display_name: string
  username: string
  bio: string
  avatar_url: string | null
  college_id: string | null
  college_declared_at: string | null
  course: string | null
  department: string | null
  /** 0057: institution-specific department (kept in sync with `department`) */
  department_id: string | null
  /** 0057: physical campus override for multi-campus institutions */
  campus_id: string | null
  /** 0057: structured program reference */
  academic_program_id: string | null
  /** 0057: semester 1-10 where the program needs it */
  semester: number | null
  year_of_study: number | null
  academic_declared_at: string | null
  academic_anchor_year: number | null
  academic_anchor_semester: number | null
  is_private: boolean
  onboarding_step: number
  onboarding_completed_at: string | null
  /** 0080: provider backing `avatar_url` ('supabase' | 'imagekit'). */
  storage_provider: 'supabase' | 'imagekit'
}>

/**
 * Persist profile changes. Columns from migration 0001 are dropped from the
 * payload (and reported through `degraded`) when the migration has not been
 * applied, so onboarding still works on the baseline schema.
 */
export async function saveProfile(
  userId: string,
  patch: ProfilePatch,
  caps: Caps,
): Promise<{ degraded: boolean }> {
  if (!supabase) throw new Error('CAMPUS is not connected. Add VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to .env.')
  const extraKeys = ['first_name', 'last_name', 'department', 'onboarding_step', 'onboarding_completed_at', 'college_declared_at']
  const instKeys = ['department_id', 'campus_id', 'academic_program_id', 'semester']
  const lockKeys = ['academic_declared_at', 'academic_anchor_year', 'academic_anchor_semester']
  const payload: Record<string, unknown> = {}
  let degraded = false

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    if (extraKeys.includes(key) && !caps.profileExtras) {
      degraded = true
      continue
    }
    if (instKeys.includes(key) && !caps.institutionFields) {
      degraded = true
      continue
    }
    if (lockKeys.includes(key) && !caps.academicLock) {
      degraded = true
      continue
    }
    payload[key] = value
  }
  if (Object.keys(payload).length === 0) return { degraded: true }

  // `.select('id')` makes a silently filtered update (RLS mismatch, missing
  // row) visible: zero returned rows means nothing was written, and we say so
  // instead of pretending the change was saved.
  let { data, error } = await supabase.from('profiles').update(payload).eq('id', userId).select('id')
  // Pre-0080 databases do not yet have profiles.storage_provider — retry cleanly without it.
  if (error && 'storage_provider' in payload && ((error as { code?: string }).code === '42703' || (error as { code?: string }).code === 'PGRST204' || /storage_provider/i.test(String(error.message ?? '')))) {
    const fallbackPayload = { ...payload }
    delete fallbackPayload.storage_provider
    if (Object.keys(fallbackPayload).length === 0) return { degraded: true }
    const retry = await supabase.from('profiles').update(fallbackPayload).eq('id', userId).select('id')
    data = retry.data
    error = retry.error
    if (!retry.error) {
      delete payload.storage_provider
      degraded = true
    }
  }
  if (error) throw new Error(friendlyMessage(error))
  if (!data || data.length === 0) {
    throw new Error('Your session could not save that change to your profile. Sign in again and retry.')
  }
  // Keep the instant-paint copy honest: merge the accepted columns into the
  // device copy so the next cold start does not flash the old name or avatar.
  const cached = readCachedProfile(userId)
  if (cached) writeCachedProfile(userId, { ...cached, ...payload } as unknown as Profile)
  const academicDirty = 'college_id' in payload || 'campus_id' in payload
    || 'department_id' in payload || 'academic_program_id' in payload
    || 'course' in payload || 'department' in payload
  patchCachedProfileView(userId, view => ({
    ...view,
    profile: {
      ...view.profile,
      ...payload,
      ...(academicDirty ? { academic: null } : {}),
    } as Profile,
  }))
  return { degraded }
}

export type UsernameCheck = 'idle' | 'checking' | 'available' | 'taken' | 'invalid'

/**
 * Username availability. Uses the security-definer RPC when migration 0001 is
 * applied and falls back to an equality lookup otherwise. Both paths return a
 * single boolean and never expose emails or other account data.
 */
export async function checkUsername(
  raw: string,
  caps: Caps,
  currentUsername?: string | null,
): Promise<{ state: UsernameCheck; message?: string }> {
  const value = normalizeUsername(raw)
  if (usernameError(value)) return { state: 'invalid', message: usernameError(value) ?? undefined }
  if (!supabase) return { state: 'taken', message: 'Connect Supabase to check availability.' }

  // Re-editing your own username must not read as "taken" (the RPC excludes
  // the caller in migration 0001; this covers pre-migration databases too).
  const current = currentUsername ? normalizeUsername(currentUsername) : ''
  if (current && value === current) {
    return { state: 'available', message: 'That is your current username.' }
  }

  if (caps.usernameRpc) {
    const { data, error } = await supabase.rpc('username_available', { p_username: value })
    if (error) return { state: 'idle', message: friendlyMessage(error) }
    return data === true ? { state: 'available' } : { state: 'taken' }
  }

  const { data, error } = await supabase.from('profiles').select('username').eq('username', value).limit(1)
  if (error) return { state: 'idle', message: friendlyMessage(error) }
  return (data ?? []).length === 0 ? { state: 'available' } : { state: 'taken' }
}

/* -------------------------------------------------------------------------- */
/* Interests                                                                   */
/* -------------------------------------------------------------------------- */

export async function loadInterests(userId: string): Promise<string[]> {
  if (!supabase) return []
  const { data, error } = await supabase.from('profile_interests').select('topic_id').eq('user_id', userId)
  if (error) return [] // table not migrated yet, or nothing saved
  return (data ?? []).map(row => (row as { topic_id: string }).topic_id)
}

export async function saveInterests(userId: string, topicIds: string[], caps: Caps): Promise<boolean> {
  if (!supabase || !caps.interests) return false
  const del = await supabase.from('profile_interests').delete().eq('user_id', userId)
  if (del.error) throw new Error(friendlyMessage(del.error))
  if (topicIds.length > 0) {
    const ins = await supabase.from('profile_interests').insert(topicIds.map(topic_id => ({ user_id: userId, topic_id })))
    if (ins.error) throw new Error(friendlyMessage(ins.error))
  }
  return true
}

/* -------------------------------------------------------------------------- */
/* Staff console data loaders (0043)                                          */
/* -------------------------------------------------------------------------- */
/* staff_accounts is staff-RLS protected: members simply see nothing and these */
/* throw honest errors rendered as "staff only" states in the console.        */

export type StaffAccountRow = {
  user_id: string
  username: string | null
  display_name: string | null
  avatar_url: string | null
  tier: string
  scopes: string[]
  title: string | null
  is_active: boolean
  account_status: string
  provisioned_at: string
  revoked_at: string | null
}

export type StaffAuditRow = {
  id: string
  created_at: string
  action: string
  actor_name: string | null
  actor_username: string | null
  target_id: string | null
  metadata: Record<string, unknown> | null
}

export async function loadStaffRoster(): Promise<StaffAccountRow[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase
    .from('staff_accounts')
    .select('user_id, tier, scopes, title, is_active, provisioned_at, revoked_at, profile:profiles!staff_accounts_user_id_fkey(username, display_name, avatar_url, account_status)')
    .order('is_active', { ascending: false })
    .order('tier')
    .limit(100)
  if (error) throw new Error(friendlyMessage(error))
  return ((data ?? []) as Array<Record<string, unknown>>).map(row => ({
    user_id: row.user_id as string,
    username: ((row.profile as Record<string, unknown>)?.username as string) ?? null,
    display_name: ((row.profile as Record<string, unknown>)?.display_name as string) ?? null,
    avatar_url: ((row.profile as Record<string, unknown>)?.avatar_url as string) ?? null,
    tier: row.tier as string,
    scopes: (row.scopes as string[]) ?? [],
    title: (row.title as string) ?? null,
    is_active: Boolean(row.is_active),
    account_status: (((row.profile as Record<string, unknown>)?.account_status as string) ?? 'active'),
    provisioned_at: row.provisioned_at as string,
    revoked_at: (row.revoked_at as string) ?? null,
  }))
}

export async function loadStaffAudit(limit = 80): Promise<StaffAuditRow[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase
    .from('staff_audit_log')
    .select('id, created_at, action, actor_id, target_id, metadata')
    .order('created_at', { ascending: false })
    .limit(limit)
  if (error) throw new Error(friendlyMessage(error))
  const rows = ((data ?? []) as Array<Record<string, unknown>>)
  const actorIds = [...new Set(rows.map(r => r.actor_id).filter(Boolean))] as string[]
  const nameMap = new Map<string, { name: string | null; username: string | null }>()
  if (actorIds.length) {
    const people = await supabase
      .from('profiles')
      .select('id, username, display_name')
      .in('id', actorIds)
    for (const p of ((people.data ?? []) as Array<Record<string, unknown>>)) {
      nameMap.set(p.id as string, {
        name: (p.display_name as string) ?? null,
        username: (p.username as string) ?? null,
      })
    }
  }
  return rows.map(row => {
    const actor = nameMap.get(row.actor_id as string)
    return {
      id: row.id as string,
      created_at: row.created_at as string,
      action: row.action as string,
      actor_name: actor?.name ?? null,
      actor_username: actor?.username ?? null,
      target_id: (row.target_id as string) ?? null,
      metadata: (row.metadata as Record<string, unknown>) ?? null,
    }
  })
}

/** Trusted staff RPC passthrough — errors surface verbatim (they are the UX). */
export async function staffRpc(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  // Dynamic RPC names arrive from the console; tiers + ops are enforced inside
  // the database functions themselves.
  const { data, error } = await supabase.rpc(name, args)
  if (error) throw new Error(friendlyMessage(error))
  return data
}

/** Console People search: thin directory lookup (member-visible profiles). */
export async function findStaffTargets(query: string): Promise<Profile[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const q = query.trim().replace(/^@/, '')
  if (q.length < 2) return []
  const { data, error } = await supabase
    .from('profiles')
    .select(`${PROFILE_BASE_COLUMNS}, role, account_status`)
    .or(`username.ilike.%${q}%,display_name.ilike.%${q}%`)
    .order('username')
    .limit(6)
  if (error) throw new Error(friendlyMessage(error))
  return (data ?? []) as Profile[]
}

/* Moderation Center (0044)                                                    */
/* -------------------------------------------------------------------------- */
/* The reports table is member-RLS'd (read own only), so the staff queue lives  */
/* behind the 0044 security-definer RPCs — errors surface verbatim.             */

export type ModerationReportRow = {
  report_id: string
  status: string
  reason: string
  details: string | null
  created_at: string
  subject_kind: 'post' | 'person' | 'post+person'
  reporter_username: string | null
  reporter_name: string | null
  post_id: string | null
  post_excerpt: string | null
  post_author_id: string | null
  post_author_username: string | null
  post_is_published: boolean | null
  post_created_at: string | null
  /** 'public' | 'college' — 0053: the scope the reviewed content lives in */
  post_audience: string | null
  post_community_id: string | null
  post_community_name: string | null
  post_has_media: boolean | null
  reported_user_id: string | null
  reported_username: string | null
  reported_name: string | null
  reported_role: string | null
  reported_account_status: string | null
  reviewed_by_username: string | null
  reviewed_at: string | null
}

export function loadStaffReports(status: string, limit = 60): Promise<ModerationReportRow[]> {
  return staffRpc('staff_list_reports', { p_status: status, p_limit: limit }) as Promise<ModerationReportRow[]>
}

export function loadStaffReportCounts(): Promise<{ open: number; reviewing: number; resolved: number; dismissed: number }> {
  return staffRpc('staff_report_counts') as Promise<{ open: number; reviewing: number; resolved: number; dismissed: number }>
}

/**
 * Full content of any reported post — hidden or live, any scope (0053).
 * The member RPCs all refuse hidden/unscoped rows; reviewers still need to see
 * exactly what a report is about. Server-side this debits an
 * 'moderation.view_content' audit row per call, so expansion is on-demand only.
 */
export type StaffPostContent = {
  post_id: string
  kind: string
  body: string
  media_urls: string[]
  is_published: boolean
  is_anonymous: boolean
  audience: string
  created_at: string
  edited_at: string | null
  author_id: string | null
  author_username: string | null
  author_name: string | null
  author_role: string | null
  community_id: string | null
  community_name: string | null
  community_privacy: string | null
}

export function fetchStaffPostContent(postId: string): Promise<StaffPostContent> {
  return staffRpc('staff_fetch_post', { p_post_id: postId }) as Promise<StaffPostContent>
}

/* College suggestions                                                         */
/* -------------------------------------------------------------------------- */

export async function submitCollegeSuggestion(
  name: string,
  city: string,
  caps: Caps,
  details?: { locality?: string; website?: string; type?: string },
): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  if (!caps.suggestions) {
    // Table missing: keep the request honest instead of faking success.
    throw new Error('College suggestions are not enabled yet. Apply supabase/migrations/0001_explore_first_onboarding.sql first.')
  }
  const { error } = await supabase.rpc('request_college_suggestion', {
    p_name: name,
    p_city: city,
    p_locality: details?.locality ?? null,
    p_website: details?.website ?? null,
    p_type: details?.type ?? null,
  })
  if (error) throw new Error(friendlyMessage(error))
}

/* -------------------------------------------------------------------------- */
/* Staff: institution directory + college-request review (0061)                */
/* -------------------------------------------------------------------------- */

export type DirectoryStats = {
  collegesTotal: number
  verified: number
  pendingReview: number
  groups: number
  campuses: number
  departments: number
  programs: number
  pendingRequests: number
}

/** Exact directory counts (0061). Null when the RPC is not applied yet. */
export async function fetchDirectoryStats(): Promise<DirectoryStats | null> {
  if (!supabase) return null
  const { data, error } = await supabase.rpc('institution_directory_stats')
  if (error || !Array.isArray(data) || data.length === 0) return null
  const row = data[0] as Record<string, unknown>
  const num = (value: unknown) => Number(value ?? 0)
  return {
    collegesTotal: num(row.colleges_total),
    verified: num(row.verified),
    pendingReview: num(row.pending_review),
    groups: num(row.groups),
    campuses: num(row.campuses),
    departments: num(row.departments),
    programs: num(row.programs),
    pendingRequests: num(row.pending_requests),
  }
}

export type CollegeRequest = {
  id: string
  name: string
  city: string | null
  locality: string | null
  website: string | null
  institutionType: string | null
  status: string
  statusNote: string | null
  createdAt: string | null
  requesterName: string | null
  requesterHandle: string | null
  /** the directory row this request already produced, when there is one */
  collegeId: string | null
  collegeShortName: string | null
}

/** Pending (or decided) student college requests — staff only (0061). */
export async function listCollegeRequests(status = 'pending', limit = 50): Promise<CollegeRequest[]> {
  if (!supabase) return []
  const { data, error } = await supabase.rpc('list_college_suggestions', {
    p_status: status,
    p_limit: limit,
  })
  if (error) throw new Error(friendlyMessage(error))
  return ((data ?? []) as Record<string, unknown>[]).map(row => ({
    id: row.id as string,
    name: (row.name as string) ?? '',
    city: (row.city as string | null) ?? null,
    locality: (row.locality as string | null) ?? null,
    website: (row.official_website as string | null) ?? null,
    institutionType: (row.institution_type as string | null) ?? null,
    status: (row.status as string) ?? 'pending',
    statusNote: (row.status_note as string | null) ?? null,
    createdAt: (row.created_at as string | null) ?? null,
    requesterName: (row.requester_name as string | null) ?? null,
    requesterHandle: (row.requester_handle as string | null) ?? null,
    collegeId: (row.college_id as string | null) ?? null,
    collegeShortName: (row.college_short_name as string | null) ?? null,
  }))
}

/**
 * Approve (adds the institution as pending_review) / approve and publish /
 * reject a student request. The RPC reuses an existing directory row instead
 * of creating a duplicate, and refuses non-staff callers.
 */
export async function reviewCollegeRequest(
  id: string,
  decision: 'approved' | 'rejected',
  options?: { publish?: boolean; note?: string },
): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('review_college_suggestion', {
    p_id: id,
    p_decision: decision,
    p_publish: options?.publish ?? false,
    p_note: options?.note ?? null,
  })
  if (error) throw new Error(friendlyMessage(error))
}

/** Full directory read for staff moderation (includes pending_review rows). */
export async function fetchDirectoryForStaff(limit = 200): Promise<Array<{
  id: string
  name: string
  officialName: string | null
  shortName: string
  city: string
  locality: string | null
  institutionType: string | null
  groupName: string | null
  verificationStatus: string | null
}>> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from('colleges')
    .select('id, name, official_name, short_name, city, locality, institution_type, verification_status, institution_groups(name)')
    .order('name')
    .limit(limit)
  if (error) throw new Error(friendlyMessage(error))
  return ((data ?? []) as Array<Record<string, unknown>>).map(row => {
    const group = row.institution_groups as { name: string } | null
    return {
      id: row.id as string,
      name: row.name as string,
      officialName: (row.official_name as string | null) ?? null,
      shortName: row.short_name as string,
      city: row.city as string,
      locality: (row.locality as string | null) ?? null,
      institutionType: (row.institution_type as string | null) ?? null,
      groupName: group?.name ?? null,
      verificationStatus: (row.verification_status as string | null) ?? null,
    }
  })
}

/* -------------------------------------------------------------------------- */
/* Reporting and blocking                                                      */
/* -------------------------------------------------------------------------- */

export type ReportInput = { reason: string; postId?: string | null; reportedUserId?: string | null; details?: string }

export async function submitReport(input: ReportInput): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('submit_report', {
    p_reason: input.reason,
    p_post_id: isValidUuid(input.postId ?? '') ? input.postId : null,
    p_reported_user_id: isValidUuid(input.reportedUserId ?? '') ? input.reportedUserId : null,
    p_details: input.details ?? null,
  })
  if (error) throw new Error(friendlyMessage(error))
}

export type ReportRow = { id: string; reason: string; status: string; created_at: string }

export async function loadMyReports(): Promise<ReportRow[]> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from('reports')
    .select('id, reason, status, created_at')
    .order('created_at', { ascending: false })
    .limit(20)
  if (error) return []
  return (data ?? []) as ReportRow[]
}

export type BlockedRow = { blocked_id: string; created_at: string; display_name: string | null; username: string | null; avatar_url: string | null }

/** Resolve a public handle to a profile id (null when it cannot be read). */
export async function findProfileIdByUsername(username: string): Promise<string | null> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.from('profiles').select('id').eq('username', username).maybeSingle()
  if (error) throw new Error(friendlyMessage(error))
  return (data as { id: string } | null)?.id ?? null
}

export type RelationRow = { id: string; username: string | null; display_name: string | null; avatar_url: string | null }

/** Remove a block or mute relation of the signed-in member. */
export async function unsetUserRelation(
  table: 'user_blocks' | 'user_mutes',
  blockerId: string,
  targetId: string,
): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase
    .from(table)
    .delete()
    .eq('blocker_id', blockerId)
    .eq('blocked_id', targetId)
  if (error) throw new Error(friendlyMessage(error))
}

/** Block or mute someone. Re-adding an existing relation is not an error. */export async function setUserRelation(
  table: 'user_blocks' | 'user_mutes',
  blockerId: string,
  targetId: string,
): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.from(table).insert({ blocker_id: blockerId, blocked_id: targetId })
  if (error && !/duplicate key|23505/i.test(error.message ?? '')) throw new Error(friendlyMessage(error))
}

/** Accounts the signed-in member has blocked or muted (RLS limits rows to their own). */
export async function loadUserRelation(
  table: 'user_blocks' | 'user_mutes',
  blockerId: string,
): Promise<RelationRow[]> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from(table)
    .select('blocked_id, profiles:blocked_id ( username, display_name, avatar_url )')
    .eq('blocker_id', blockerId)
    .order('created_at', { ascending: false })
  if (error) return []
  const rows = (data ?? []) as unknown as {
    blocked_id: string
    profiles: { username: string; display_name: string; avatar_url?: string | null } | { username: string; display_name: string; avatar_url?: string | null }[] | null
  }[]
  return rows.map(row => {
    const target = Array.isArray(row.profiles) ? row.profiles[0] : row.profiles
    return {
      id: row.blocked_id,
      username: target?.username ?? null,
      display_name: target?.display_name ?? null,
      avatar_url: target?.avatar_url ?? null,
    }
  })
}

export async function loadBlocked(userId: string): Promise<BlockedRow[]> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from('user_blocks')
    .select('blocked_id, created_at, profiles:blocked_id ( display_name, username, avatar_url )')
    .eq('blocker_id', userId)
    .order('created_at', { ascending: false })
  if (error) return []
  const rows = (data ?? []) as unknown as { blocked_id: string; created_at: string; profiles: { display_name: string; username: string; avatar_url?: string | null } | { display_name: string; username: string; avatar_url?: string | null }[] | null }[]
  return rows.map(row => {
    const profile = Array.isArray(row.profiles) ? row.profiles[0] : row.profiles
    return {
      blocked_id: row.blocked_id,
      created_at: row.created_at,
      display_name: profile?.display_name ?? null,
      username: profile?.username ?? null,
      avatar_url: profile?.avatar_url ?? null,
    }
  })
}

export async function blockUser(userId: string, targetId: string): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.from('user_blocks').insert({ blocker_id: userId, blocked_id: targetId })
  if (error && !/duplicate key|23505/i.test(error.message ?? '')) throw new Error(friendlyMessage(error))
  dropProfileViews(userId, targetId)
  void clientCache.drop(profileFollowKey(targetId), cacheScope)
  void clientCache.drop(`profile:relation:${targetId}`, cacheScope)
  void clientCache.drop(chatInboxKey(), cacheScope)
  invalidatePostCaches()
}

export async function unblockUser(userId: string, targetId: string): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.from('user_blocks').delete().eq('blocker_id', userId).eq('blocked_id', targetId)
  if (error) throw new Error(friendlyMessage(error))
  dropProfileViews(userId, targetId)
  void clientCache.drop(profileFollowKey(targetId), cacheScope)
  void clientCache.drop(`profile:relation:${targetId}`, cacheScope)
  void clientCache.drop(chatInboxKey(), cacheScope)
  invalidatePostCaches()
}

export async function setPrivateProfile(userId: string, value: boolean): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.from('profiles').update({ is_private: value }).eq('id', userId)
  if (error) throw new Error(friendlyMessage(error))
  const cached = readCachedProfile(userId)
  if (cached) writeCachedProfile(userId, { ...cached, is_private: value })
  patchCachedProfileView(userId, view => ({
    ...view,
    profile: { ...view.profile, is_private: value },
  }))
}

/** Change the signed-in member's auth password (Supabase auth session). */
export async function changePassword(newPassword: string): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.auth.updateUser({ password: newPassword })
  if (error) throw new Error(friendlyMessage(error))
}

/** The email behind the current session — shown read-only in Account. */
export async function currentEmail(): Promise<string | null> {
  if (!supabase) return null
  const { data } = await supabase.auth.getUser()
  return data.user?.email ?? null
}

/** The signed-in member's auth uid — push-action deep links (like/reply from
 *  a notification) resolve their targets under it, RLS verified like any
 *  other write. Null when signed out. */
export async function currentAuthUserId(): Promise<string | null> {
  if (!supabase) return null
  const { data } = await supabase.auth.getUser()
  return data.user?.id ?? null
}

/* -------------------------------------------------------------------------- */
/* Avatars                                                                     */
/* -------------------------------------------------------------------------- */

export const MAX_AVATAR_BYTES = 2 * 1024 * 1024

/** Validate a picked image before it is uploaded. Returns an error message or null. */
export function validateAvatarFile(file: File): string | null {
  if (!file.type.startsWith('image/')) return 'Choose an image file (JPG, PNG or WebP).'
  if (file.size > MAX_AVATAR_BYTES) return 'That image is over 2 MB. Please pick a smaller one.'
  return null
}

export async function uploadAvatar(userId: string, file: File): Promise<string> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  if (isHybridMediaEnabled()) {
    const res = await uploadAvatarMedia(userId, file)
    return res.url
  }
  const payload = await compressImage(file, { maxEdge: 512, quality: 0.85 })
  const extension = (payload.name.split('.').pop() ?? 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg'
  const path = `${userId}/avatar-${Date.now()}.${extension}`
  const { error } = await supabase.storage.from('avatars').upload(path, payload, { cacheControl: '3600', upsert: false })
  if (error) throw new Error(friendlyMessage(error))
  const { data } = supabase.storage.from('avatars').getPublicUrl(path)
  return data.publicUrl
}

/* -------------------------------------------------------------------------- */
/* Feed                                                                        */
/* -------------------------------------------------------------------------- */

import type { CampusPost, PostKind } from '../types'
export type { CampusPost }

type FeedRow = {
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
  author_is_verified?: boolean | null
  college_id: string | null
  college_short_name: string | null
  like_count: number | string | null
  comment_count: number | string | null
  liked_by_me: boolean
  audience?: string | null
  thumbnail_url?: string | null
  storage_provider?: string | null
}

/** Feed-relative time, also reused for the "edited · 2 hours ago" marker. */
export function relativeTime(iso: string): string {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return ''
  const minutes = Math.round((Date.now() - then) / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return hours === 1 ? '1 hour ago' : `${hours} hours ago`
  if (hours < 48) return 'yesterday'
  const days = Math.round(hours / 24)
  if (days < 7) return `${days} days ago`
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export function initialsFor(name?: string | null, username?: string | null): string {
  const source = (name ?? '').trim() || (username ?? '').trim()
  return (
    source
      .split(/\s+/)
      .filter(Boolean)
      .map(part => part[0])
      .slice(0, 2)
      .join('')
      .toUpperCase() || 'C'
  )
}

/** Map one list_public_posts() row to the UI's CampusPost shape. */
export function mapFeedRow(row: FeedRow): CampusPost {
  const anonymous = Boolean(row.is_anonymous)
  const name = anonymous ? 'Anonymous' : row.author_display_name ?? 'Student'
  const username = anonymous ? '' : row.author_username ?? ''
  const kind: PostKind = row.kind === 'confession' || row.kind === 'poll' || row.kind === 'reel' ? row.kind : 'post'
  return {
    id: row.id,
    author: name,
    handle: username ? `@${username}` : '',
    // Poster's college resolved by the feed RPC itself (real college_id, not a
    // name match) — My College filters on this canonical identifier.
    collegeId: row.college_id ?? null,
    createdAt: row.created_at,
    initials: anonymous ? '' : initialsFor(name, username),
    authorAvatar: anonymous ? null : (row.author_avatar_url ?? null),
    college: row.college_short_name ?? '',
    time: relativeTime(row.created_at),
    body: row.body ?? '',
    likes: Number(row.like_count ?? 0),
    comments: Number(row.comment_count ?? 0),
    reposts: 0,
    kind,
    media: row.media_urls ?? [],
    authorId: row.author_id,
    editedAt: row.edited_at,
    authorVerified: Boolean(row.author_is_verified),
    trending: Number(row.like_count ?? 0) >= 30,
    anonymous,
    liked: Boolean(row.liked_by_me),
    saved: false,
    reposted: false,
    // No tag for named posts — the college already shows in the author line;
    // a college badge only appears on anonymous posts (where the line hides it).
    tag: anonymous ? row.college_short_name ?? '' : '',
    audience: row.audience === 'college' ? 'college' : 'public',
    thumbnailUrl: row.thumbnail_url ?? null,
    storageProvider: row.storage_provider === 'imagekit' || row.storage_provider === 'b2' ? row.storage_provider : 'supabase',
  }
}

/**
 * Load the public feed through the list_public_posts() RPC (migration 0002).
 * Throws on any failure so the caller can decide how to degrade honestly.
 *
 * The mapped page is written to the device cache before returning, so the next
 * cold start can paint it immediately (see readCachedFeed/peekCachedFeed).
 */
export async function fetchFeed(limit = 50): Promise<CampusPost[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_public_posts', {
    p_limit: Math.min(Math.max(limit, 1), 50),
    p_offset: 0,
  })
  if (error) throw new Error(friendlyMessage(error))
  const rows = (data ?? []) as FeedRow[]
  const posts = rows.map(row => mapFeedRow(row))
  void clientCache.set(feedKey(limit), posts, cacheScope)
  return posts
}

function feedKey(limit: number): string {
  return `feed:public:${limit}`
}

/** Synchronous memory read (same session) — the fastest possible first paint. */
export function peekCachedFeed(limit = 50): CampusPost[] | null {
  return clientCache.peek<CampusPost[]>(feedKey(limit), cacheScope)?.value ?? null
}

/** Durable read — survives an app restart. Empty array when nothing is cached. */
export async function readCachedFeed(limit = 50): Promise<CampusPost[]> {
  const hit = await clientCache.get<CampusPost[]>(feedKey(limit), cacheScope)
  return hit?.value ?? []
}

/** Called after a background refresh writes a newer page. */
export function subscribeFeed(cb: (posts: CampusPost[]) => void, limit = 50): () => void {
  return clientCache.subscribe<CampusPost[]>(feedKey(limit), cb, cacheScope)
}

export type FeedCursor = { createdAt: string; id: string }

const cursorEnvEnabled = (() => {
  try {
    return (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_CURSOR_PAGINATION_ENABLED === 'true'
  } catch {
    return false
  }
})()

let postsCursorRpcAvailable: boolean = cursorEnvEnabled
let reelsCursorRpcAvailable: boolean = cursorEnvEnabled

function isMissingRpcError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false
  return err.code === 'PGRST202' || /Could not find the function/i.test(err.message ?? '')
}

/**
 * Fetch the next page into the cache without touching the UI. Used on idle so
 * "load more" (and the Discovery page) has data ready before the tap.
 */
export async function prefetchFeedPage(offset: number, limit = 20): Promise<void> {
  try {
    await fetchFeedPage(offset, limit)
  } catch {
    /* prefetch is best-effort */
  }
}

/**
 * Server-side page of the public feed. Uses keyset cursor pagination
 * (`list_public_posts_cursor`) when enabled & deployed, falling back cleanly
 * to offset pagination (`list_public_posts`) otherwise.
 */
export async function fetchFeedPage(offset = 0, limit = 20, cursor?: FeedCursor | null): Promise<CampusPost[]> {
  const page = Math.max(offset, 0)
  const size = Math.min(Math.max(limit, 1), 50)
  const cacheKey = cursor ? `feed:cur:${cursor.createdAt}:${cursor.id}:${size}` : `feed:page:${page}:${size}`
  return clientCache.cached(cacheKey, async () => {
    if (!supabase) throw new Error('CAMPUS is not connected.')
    if (postsCursorRpcAvailable && (cursor || page === 0)) {
      const { data, error } = await supabase.rpc('list_public_posts_cursor', {
        p_limit: size,
        p_before_created_at: cursor?.createdAt ?? null,
        p_before_id: cursor?.id ?? null,
      })
      if (!error) {
        const rows = (data ?? []) as FeedRow[]
        return rows.map(row => mapFeedRow(row))
      }
      if (!isMissingRpcError(error)) throw new Error(friendlyMessage(error))
      postsCursorRpcAvailable = false
    }
    const { data, error } = await supabase.rpc('list_public_posts', {
      p_limit: size,
      p_offset: page,
    })
    if (error) throw new Error(friendlyMessage(error))
    const rows = (data ?? []) as FeedRow[]
    return rows.map(row => mapFeedRow(row))
  }, { ttlMs: 2 * 60_000, maxAgeMs: 24 * 60 * 60_000, scope: cacheScope })
}

/**
 * The 0059 group feed: public posts from OTHER colleges of the caller's
 * institution group (same row shape as list_public_posts, so mapFeedRow
 * works unchanged). Visibility stays with posts RLS + post_visible_to —
 * this RPC adds no audience of its own. Throws when 0059 is not applied;
 * callers gate on caps.groupDiscovery.
 */
export async function fetchGroupPosts(offset = 0, limit = 20): Promise<CampusPost[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_group_posts', {
    p_limit: Math.min(Math.max(limit, 1), 50),
    p_offset: Math.max(offset, 0),
  })
  if (error) throw new Error(friendlyMessage(error))
  const rows = (data ?? []) as FeedRow[]
  return rows.map(row => mapFeedRow(row))
}

/** One public member of the caller's institution group (0059). */
export type GroupPeer = {
  id: string
  username: string
  name: string
  avatarUrl: string | null
  course: string | null
  year: number | null
  isVerified: boolean
  collegeId: string | null
  collegeShort: string | null
  groupName: string | null
}

/**
 * Students from OTHER colleges of the caller's group: public profiles only,
 * blocks honoured both directions, self and own college excluded (0059).
 */
export async function fetchGroupPeers(limit = 24, offset = 0): Promise<GroupPeer[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_group_peers', {
    p_limit: Math.min(Math.max(limit, 1), 50),
    p_offset: Math.max(offset, 0),
  })
  if (error) throw new Error(friendlyMessage(error))
  return ((data ?? []) as Record<string, unknown>[])
    .map(row => {
      const username = (row.username as string | null) ?? ''
      const displayName = ((row.display_name as string | null) ?? '').trim()
      return {
        id: row.id as string,
        username,
        name: displayName || (username ? `@${username}` : 'Student'),
        avatarUrl: (row.avatar_url as string | null) ?? null,
        course: (row.course as string | null) ?? null,
        year: (row.year_of_study as number | null) ?? null,
        isVerified: Boolean(row.is_verified),
        collegeId: (row.college_id as string | null) ?? null,
        collegeShort: (row.college_short_name as string | null) ?? null,
        groupName: (row.group_name as string | null) ?? null,
      }
    })
    .filter(s => s.username)
}

/** The caller college's institution group (0057) — null when none is set. */
export async function fetchMyInstitutionGroup(
  collegeId: string,
): Promise<{ id: string; name: string } | null> {
  if (!supabase || !collegeId) return null
  const { data, error } = await supabase
    .from('colleges')
    .select('id, institution_group_id, institution_groups(name)')
    .eq('id', collegeId)
    .maybeSingle()
  if (error) throw new Error(friendlyMessage(error))
  const row = data as { institution_group_id: string | null; institution_groups: { name: string } | null } | null
  if (!row?.institution_group_id) return null
  return {
    id: row.institution_group_id,
    name: row.institution_groups?.name ?? 'your institution group',
  }
}

/** One public, non-staff profile of My College's People section. */
export type CollegeStudent = {
  id: string
  username: string
  name: string
  avatarUrl: string | null
  course: string | null
  year: number | null
  isVerified: boolean
}

/**
 * Same-college students for My College: real, public, non-staff profiles only
 * (is_private=false + role='member' + the student's own canonical college_id)
 * ordered by name — no fabrication, no locked accounts, no staff, no private
 * profile fields. Offset pages for "show more".
 */
export async function fetchCollegeStudents(
  collegeId: string,
  excludeUserId: string | null,
  limit = 24,
  offset = 0,
): Promise<CollegeStudent[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase
    .from('profiles')
    .select('id, username, display_name, avatar_url, course, year_of_study, is_verified')
    .eq('is_private', false)
    .eq('role', 'member')
    .eq('college_id', collegeId)
    .neq('id', excludeUserId ?? '')
    .order('display_name', { ascending: true })
    .range(offset, offset + Math.min(Math.max(limit, 1), 50) - 1)
  if (error) throw new Error(friendlyMessage(error))
  return ((data ?? []) as Array<{ id: string; username: string | null; display_name: string | null; avatar_url: string | null; course: string | null; year_of_study: number | null; is_verified: boolean | null }>)
    .map(row => ({
      id: row.id,
      username: row.username ?? '',
      name: (row.display_name ?? '').trim() || (row.username ? `@${row.username}` : 'Student'),
      avatarUrl: row.avatar_url ?? null,
      course: row.course ?? null,
      year: row.year_of_study ?? null,
      isVerified: Boolean(row.is_verified),
    }))
    .filter(s => s.username)
}

/**
 * Real trending tags: rank #hashtags harvested from the bodies of the most
 * recent public posts (all kinds — captions count). Returns [tag, count]
 * pairs without the leading '#', most used first.
 */
export async function fetchTrendingTags(limit = 8): Promise<[string, number][]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase
    .from('posts')
    .select('body')
    .order('created_at', { ascending: false })
    .limit(200)
  if (error) throw new Error(friendlyMessage(error))
  const counts = new Map<string, number>()
  for (const row of (data ?? []) as { body: string | null }[]) {
    const matches = row.body?.match(/#([\p{L}\p{N}_]{2,30})/gu) ?? []
    for (const raw of matches) {
      const tag = raw.slice(1).toLowerCase()
      counts.set(tag, (counts.get(tag) ?? 0) + 1)
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
}

export type FollowSuggestion = { id: string; username: string; name: string; avatarUrl: string | null }

/**
 * Multi-signal For You compatibility helper (delegates to the ranking engine).
 */
export function forYouScore(post: CampusPost, viewerFollowed: boolean, sameCollege: boolean): number {
  return computeCompatibleForYouScore(post, viewerFollowed, sameCollege)
}

/** Resolve a @username to a profile id for mention links (cached per session). */
const mentionIdCache = new Map<string, Promise<string | null>>()

export function fetchProfileIdByUsername(username: string): Promise<string | null> {
  const key = username.toLowerCase()
  let cached = mentionIdCache.get(key)
  if (!cached) {
    cached = (async () => {
      if (!supabase) return null
      const { data, error } = await supabase
        .from('profiles')
        .select('id')
        .eq('username', key)
        .maybeSingle()
      if (error || !data) return null
      return (data as { id: string }).id
    })().catch(() => null)
    mentionIdCache.set(key, cached)
  }
  return cached
}

/* -------------------------------------------------------------------------- */
/* Chats (1:1 direct messages)                                                 */
/* -------------------------------------------------------------------------- */

export type ChatSummary = {
  id: string
  kind: 'dm' | 'group'
  status: 'pending' | 'accepted' | 'declined'
  iRequested: boolean
  title: string | null
  peerId: string | null
  peerName: string
  peerUsername: string
  peerAvatar: string | null
  memberCount: number
  /** server-side preview: text, "Sent a photo", "Sent a reel"… (0023) */
  lastPreview: string | null
  lastSenderId: string | null
  lastAt: string | null
  /** the other side has read MY newest message (dm) */
  lastSeen: boolean
  unread: number
  /** per-USER inbox preferences (0023) */
  pinned: boolean
  muted: boolean
  archived: boolean
  /** "clear chat" cutoff — messages at/before this are hidden from MY view (0024) */
  clearedAt: string | null
  /** synced conversation bubble theme & wallpaper across participants (0101) */
  chatTheme?: ChatThemeId
  chatWallpaper?: ChatWallpaperId
  chatWallpaperPath?: string | null
  /** per-user DM nickname stored in Postgres across devices (0101) */
  peerNickname?: string | null
}

export type ChatAttachment = {
  path: string
  name: string
  mime: string
  size: number
  viewOnce?: boolean
  view_once?: boolean
}

/** The kind of CAMPUS content a message can REFERENCE (never duplicate). */
export type ChatSharedKind = 'reel' | 'post' | 'profile' | 'listing' | 'event' | 'td_invite' | 'call_log'

export type ChatMessage = {
  id: string
  conversationId: string
  senderId: string | null
  senderName: string
  senderUsername: string | null
  senderAvatarUrl: string | null
  /** empty for an unsent message — render the tombstone instead */
  body: string
  createdAt: string
  editedAt: string | null
  /** set when the sender unsent the message (Instagram-style tombstone) */
  deletedAt: string | null
  /** a moderator removal when set and different from senderId */
  deletedBy: string | null
  /** replies bind to their thread root (one flat level) */
  parentMessageId: string | null
  parentAuthorName: string | null
  parentExcerpt: string | null
  attachments: ChatAttachment[]
  reactions: Record<string, string[]>
  pinnedAt: string | null
  replyCount: number
  /** an honest group event line ("X added Y"), not a member's own message */
  isSystem: boolean
  /** referenced CAMPUS content (0023) */
  sharedKind: ChatSharedKind | null
  sharedId: string | null
  sharedTitle: string | null
  sharedSubtitle: string | null
  sharedAuthor: string | null
  sharedImage: string | null
  /** #m/<slug> / #e/<slug> deep links use this */
  sharedSlug: string | null
  /** false → the referenced content is gone/restricted for THIS reader */
  sharedAvailable: boolean
  /** read receipts (0023): the others' newest read + how many read this */
  seenAt: string | null
  seenCount: number
}

type ChatMessageRow = {
  id: string
  conversation_id: string
  sender_id: string | null
  sender_username: string | null
  sender_display_name: string | null
  sender_avatar_url?: string | null
  body: string | null
  created_at: string
  edited_at: string | null
  deleted_at: string | null
  deleted_by?: string | null
  parent_message_id?: string | null
  parent_author_name?: string | null
  parent_excerpt?: string | null
  attachments?: ChatAttachment[] | null
  reactions?: Record<string, string[]> | null
  pinned_at?: string | null
  reply_count?: number | null
  is_system?: boolean | null
  shared_kind?: string | null
  shared_id?: string | null
  shared_title?: string | null
  shared_subtitle?: string | null
  shared_author?: string | null
  shared_image?: string | null
  shared_slug?: string | null
  shared_available?: boolean | null
  seen_at?: string | null
  seen_count?: number | null
}

export function mapChatMessage(row: ChatMessageRow): ChatMessage {
  const name = row.sender_display_name?.trim() || 'Student'
  const unsent = Boolean(row.deleted_at)
  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    senderName: name,
    senderUsername: row.sender_username ?? null,
    senderAvatarUrl: row.sender_avatar_url ?? null,
    body: unsent ? '' : (row.body as string),
    createdAt: row.created_at,
    editedAt: row.edited_at,
    deletedAt: row.deleted_at,
    deletedBy: row.deleted_by ?? null,
    parentMessageId: row.parent_message_id ?? null,
    parentAuthorName: row.parent_author_name ?? null,
    parentExcerpt: row.parent_excerpt ?? null,
    attachments: unsent
      ? []
      : ((row.attachments ?? []) as ChatAttachment[]).map(a => ({
          ...a,
          viewOnce: Boolean(a.viewOnce || a.view_once),
        })),
    reactions: unsent ? {} : (row.reactions ?? {}),
    pinnedAt: row.pinned_at ?? null,
    replyCount: Number(row.reply_count ?? 0),
    isSystem: Boolean(row.is_system),
    sharedKind: unsent ? null : ((row.shared_kind as ChatSharedKind | null) ?? null),
    sharedId: unsent ? null : (row.shared_id ?? null),
    sharedTitle: row.shared_title ?? null,
    sharedSubtitle: row.shared_subtitle ?? null,
    sharedAuthor: row.shared_author ?? null,
    sharedImage: row.shared_image ?? null,
    sharedSlug: row.shared_slug ?? null,
    sharedAvailable: row.shared_available !== false,
    seenAt: row.seen_at ?? null,
    seenCount: Number(row.seen_count ?? 0),
  }
}

function mapConversationRow(row: Record<string, unknown>): ChatSummary {
  const kind = row.kind === 'group' ? 'group' : 'dm'
  const username = ((row.peer_username as string) ?? '')
  const displayName = ((row.display_name as string) ?? '').trim()
  const status = row.status === 'pending' ? 'pending'
    : row.status === 'declined' ? 'declined' : 'accepted'
  return {
    id: row.conversation_id as string,
    kind,
    status,
    iRequested: kind !== 'group' && status !== 'accepted' && Boolean(row.i_requested),
    title: (row.title as string) ?? null,
    peerId: kind === 'dm' ? ((row.peer_id as string) ?? null) : null,
    peerName: displayName || (username ? `@${username}` : 'Classmate'),
    peerUsername: kind === 'dm' ? username : '',
    peerAvatar: kind === 'dm' ? ((row.avatar_url as string | null) ?? null) : null,
    memberCount: Number(row.member_count ?? 0),
    lastPreview: (row.last_preview as string) ?? null,
    lastSenderId: (row.last_sender_id as string) ?? null,
    lastAt: (row.last_at as string) ?? null,
    lastSeen: Boolean(row.last_seen),
    unread: Number(row.unread_count ?? 0),
    pinned: Boolean(row.pinned),
    muted: Boolean(row.muted),
    archived: Boolean(row.archived),
    clearedAt: ((row.cleared_at as string | null) ?? null),
    chatTheme: normalizeThemeId(row.chat_theme),
    chatWallpaper: normalizeWallpaperId(row.chat_wallpaper),
    chatWallpaperPath: ((row.chat_wallpaper_path as string | null) ?? null),
    peerNickname: kind === 'dm' ? (normalizeNickname(row.peer_nickname) || null) : null,
  }
}

/**
 * Open (or reuse) the 1:1 conversation between the signed-in member and
 * another member. Returns the conversation id; creates the pair atomically
 * server-side via the open_dm() RPC (migration 0006).
 */
export async function openDm(otherUserId: string): Promise<string> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('open_dm', { p_other: otherUserId })
  if (error) throw new Error(friendlyMessage(error))
  if (!data) throw new Error('The chat could not be opened.')
  return data as string
}

/**
 * The Chats list: 1:1 conversations and group chats, newest activity first.
 * Club conversations are never returned here (kind filter server-side).
 */
export async function fetchConversations(): Promise<ChatSummary[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_conversations')
  if (error) throw new Error(friendlyMessage(error))
  const rows = ((data ?? []) as Record<string, unknown>[]).map(mapConversationRow)
  void clientCache.set(chatInboxKey(), rows, cacheScope)
  return rows
}

/**
 * Create a group chat: the caller becomes admin, listed classmates join as
 * members. Returns the conversation id.
 */
export async function createGroup(title: string, memberIds: string[]): Promise<string> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('create_group', {
    p_title: title,
    p_members: memberIds,
  })
  if (error) throw new Error(friendlyMessage(error))
  if (!data) throw new Error('The group could not be created.')
  return data as string
}

/**
 * The classmate receiving a chat request accepts or declines it. Only the
 * recipient may respond, and only once.
 */
export async function respondChatRequest(
  conversationId: string,
  action: 'accept' | 'decline',
): Promise<'accepted' | 'declined'> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('respond_dm', {
    p_conversation: conversationId,
    p_action: action,
  })
  if (error) throw new Error(friendlyMessage(error))
  return (data as 'accepted' | 'declined') ?? (action === 'accept' ? 'accepted' : 'declined')
}

/* ------------------------------------------------------------------ */
/* Follows                                                             */
/* ------------------------------------------------------------------ */

export async function followUser(followerId: string, followedId: string): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  // follower_id must be sent explicitly — the RLS policy checks it against
  // auth.uid(), and a NULL follower would fail that check
  const { error } = await supabase.from('follows').insert({ follower_id: followerId, followed_id: followedId })
  if (error) throw new Error(friendlyMessage(error))
  void clientCache.set(profileFollowKey(followedId), true, cacheScope)
  void clientCache.drop(`profile:relation:${followedId}`, cacheScope)
  patchCachedProfileView(followedId, view => ({
    ...view,
    stats: { ...view.stats, followerCount: view.stats.followerCount + 1 },
  }))
  patchCachedProfileView(followerId, view => ({
    ...view,
    stats: { ...view.stats, followingCount: view.stats.followingCount + 1 },
  }))
}

export async function unfollowUser(followedId: string): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.from('follows').delete().eq('followed_id', followedId)
  if (error) throw new Error(friendlyMessage(error))
  void clientCache.set(profileFollowKey(followedId), false, cacheScope)
  void clientCache.drop(`profile:relation:${followedId}`, cacheScope)
  patchCachedProfileView(followedId, view => ({
    ...view,
    stats: { ...view.stats, followerCount: Math.max(0, view.stats.followerCount - 1) },
  }))
  patchCachedProfileView(cacheScope, view => ({
    ...view,
    stats: { ...view.stats, followingCount: Math.max(0, view.stats.followingCount - 1) },
  }))
}

/** Follower/following counters live in the profile bundle — drop the copies. */
function dropProfileViews(...ids: string[]): void {
  for (const id of ids) {
    if (id) void clientCache.drop(profileViewKey(id), cacheScope)
  }
}

/** The people the signed-in member follows (handles list, for feed filters). */
export async function fetchFollowing(followerId: string): Promise<string[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase
    .from('follows')
    .select('followed_id')
    .eq('follower_id', followerId)
  if (error) throw new Error(friendlyMessage(error))
  return (data ?? []).map(row => (row as { followed_id: string }).followed_id)
}

/**
 * Followed HANDLES (@username) for the feed's follow mirrors — the handle
 * form Home's Following tab and My College's students tab filter by. Two
 * batched requests at boot time only (follows, then the usernames of those
 * ids); never per-row.
 */
export async function fetchFollowingHandles(followerId: string): Promise<string[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase
    .from('follows')
    .select('followed_id')
    .eq('follower_id', followerId)
  if (error) throw new Error(friendlyMessage(error))
  const ids = Array.from(new Set((data ?? []).map(row => (row as { followed_id: string }).followed_id)))
  if (ids.length === 0) return []
  const { data: prof, error: profErr } = await supabase
    .from('profiles')
    .select('id, username')
    .in('id', ids)
    .not('username', 'is', null)
  if (profErr) throw new Error(friendlyMessage(profErr))
  return (prof ?? [])
    .filter(row => row.username)
    .map(row => `@${(row as { username: string }).username}`)
}

/** True when the signed-in member follows the given profile. */
export async function isFollowing(followerId: string, followedId: string): Promise<boolean> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase
    .from('follows')
    .select('followed_id')
    .eq('follower_id', followerId)
    .eq('followed_id', followedId)
    .maybeSingle()
  if (error) throw new Error(friendlyMessage(error))
  return Boolean(data)
}

export type ProfileStats = { postCount: number; reelCount: number; followerCount: number; followingCount: number }

export async function fetchProfileStats(profileId: string): Promise<ProfileStats> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('profile_stats', { p_profile: profileId })
  if (error) throw new Error(friendlyMessage(error))
  const row = (data ?? [{}]) as Record<string, unknown>[]
  const first = row[0] ?? {}
  return {
    postCount: Number(first.post_count ?? 0),
    reelCount: Number(first.reel_count ?? 0),
    followerCount: Number(first.follower_count ?? 0),
    followingCount: Number(first.following_count ?? 0),
  }
}

// list_member_posts/list_followers share row shapes with list_public_posts/search_members
export async function fetchMemberPosts(profileId: string, kind: 'post' | 'reel', limit = 24): Promise<CampusPost[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_member_posts', {
    p_profile: profileId,
    p_kind: kind,
    p_limit: limit,
  })
  if (error) throw new Error(friendlyMessage(error))
  return ((data ?? []) as FeedRow[]).map(mapFeedRow)
}

export async function fetchFollowersList(profileId: string, followers: boolean, limit = 50) {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_followers', {
    p_profile: profileId,
    p_followers: followers,
  })
  if (error) throw new Error(friendlyMessage(error))
  return ((data ?? []) as MemberRow[]).slice(0, limit).map<PersonResult>(row => ({
    id: row.id,
    username: row.username,
    displayName: row.display_name?.trim() || (row.username ? `@${row.username}` : 'Student'),
    avatarUrl: row.avatar_url,
    collegeShort: null,
    isPrivate: Boolean(row.is_private),
    isVerified: Boolean(row.is_verified),
  }))
}

/**
 * Message history for one conversation, newest last; pass `beforeIso` to
 * page further back in time. Errors if the caller is not a member.
 */
export async function fetchChatMessages(
  conversationId: string,
  beforeIso?: string | null,
  limit = 40,
): Promise<ChatMessage[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_chat_messages', {
    p_conversation: conversationId,
    p_before: beforeIso ?? null,
    p_limit: limit,
  })
  if (error) throw new Error(friendlyMessage(error))
  return ((data ?? []) as ChatMessageRow[])
    .map(mapChatMessage)
    .reverse() // chronological order in the thread
}

/* -------------------------------------------------------------------------- */
/* Chat caches                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Chats are the one place where a cache can do real damage: a stale inbox or a
 * thread that hides a new message is worse than a spinner. So the rule here is
 * different from the rest of the app:
 *
 *   cached rows PAINT first, the network ALWAYS follows, and realtime stays
 *   authoritative. The cache is a head start, never a source of truth.
 *
 * Both caches are scoped to the signed-in account and cleared on sign-out.
 */
const CHAT_THREAD_MAX_ROWS = 80
const CHAT_THREAD_KEEP = 40
const CHAT_THREAD_INDEX = 'campus.chat.threads.v1'

function chatInboxKey(): string {
  return 'chat:inbox'
}

function chatThreadKey(id: string): string {
  return `chat:thread:${id}`
}

function chatPinsKey(id: string): string {
  return `chat:pins:${id}`
}

/** Synchronous pins read — avoids banner pop-in when reopening a community chat. */
export function peekChatPins(conversationId: string): ChatMessage[] | null {
  if (!conversationId) return null
  return clientCache.peek<ChatMessage[]>(chatPinsKey(conversationId), cacheScope)?.value ?? null
}

export async function readChatPins(conversationId: string): Promise<ChatMessage[]> {
  if (!conversationId) return []
  const hit = await clientCache.get<ChatMessage[]>(chatPinsKey(conversationId), cacheScope)
  return hit?.value ?? []
}

export function writeChatPins(conversationId: string, rows: ChatMessage[]): void {
  if (!conversationId) return
  void clientCache.set(chatPinsKey(conversationId), rows, cacheScope)
}

/** Synchronous inbox read — the first frame of a revisited Chats tab. */
export function peekChatInbox(): ChatSummary[] | null {
  return clientCache.peek<ChatSummary[]>(chatInboxKey(), cacheScope)?.value ?? null
}

export async function readChatInbox(): Promise<ChatSummary[]> {
  const hit = await clientCache.get<ChatSummary[]>(chatInboxKey(), cacheScope)
  return hit?.value ?? []
}

/**
 * Mirror the live list (which realtime and the component already keep correct)
 * so switching tabs never shows an empty inbox again.
 */
export function writeChatInbox(rows: ChatSummary[]): void {
  void clientCache.set(chatInboxKey(), rows, cacheScope)
}

export function peekChatThread(conversationId: string): ChatMessage[] | null {
  if (!conversationId) return null
  return clientCache.peek<ChatMessage[]>(chatThreadKey(conversationId), cacheScope)?.value ?? null
}

export async function readChatThread(conversationId: string): Promise<ChatMessage[]> {
  if (!conversationId) return []
  const hit = await clientCache.get<ChatMessage[]>(chatThreadKey(conversationId), cacheScope)
  return hit?.value ?? []
}

/** Keep the newest rows only, and retire the oldest threads on the device. */
export function writeChatThread(conversationId: string, rows: ChatMessage[]): void {
  if (!conversationId) return
  void clientCache.set(chatThreadKey(conversationId), rows.slice(-CHAT_THREAD_MAX_ROWS), cacheScope)
  touchThreadIndex(conversationId)
}

type ThreadIndexEntry = { id: string; t: number }

function touchThreadIndex(conversationId: string): void {
  try {
    const raw = localStorage.getItem(CHAT_THREAD_INDEX)
    const list = raw ? (JSON.parse(raw) as ThreadIndexEntry[]) : []
    const next = [{ id: conversationId, t: Date.now() }, ...list.filter(entry => entry.id !== conversationId)]
    for (const stale of next.slice(CHAT_THREAD_KEEP)) {
      void clientCache.drop(chatThreadKey(stale.id), cacheScope)
    }
    localStorage.setItem(CHAT_THREAD_INDEX, JSON.stringify(next.slice(0, CHAT_THREAD_KEEP)))
  } catch {
    /* best effort: a full quota just means no pruning */
  }
}

/**
 * Merge a fresh server page with any older paged messages already on screen and
 * any realtime/local mutations that arrived while the fetch was in flight.
 *
 * Crucially:
 * - Messages inside the fetched latest window that are absent from `serverPage`
 *   (and were not touched by realtime during the fetch) are DROPPED so deleted
 *   or cleared messages never resurrect from cache.
 * - Messages strictly older than `serverPage[0]` (from "Load earlier") are kept
 *   when `serverPage.length >= pageSize`, subject to `clearedAt`.
 */
export function reconcileChatThreadRows(
  existing: ChatMessage[],
  serverPage: ChatMessage[],
  options: {
    pageSize?: number
    clearedAt?: string | null
    realtimeTouched?: Map<string, ChatMessage>
  } = {},
): ChatMessage[] {
  const pageSize = options.pageSize ?? 40
  const cutoff = options.clearedAt ?? null
  const touched = options.realtimeTouched
  const inWindow = (m: ChatMessage) => !cutoff || m.createdAt > cutoff
  const serverVisible = serverPage.filter(inWindow)
  const existingMap = new Map(existing.map(item => [item.id, item]))
  const map = new Map<string, ChatMessage>()

  if (serverPage.length >= pageSize && serverPage[0]) {
    const floor = serverPage[0].createdAt
    for (const item of existing) {
      if (inWindow(item) && item.createdAt < floor) map.set(item.id, item)
    }
  }

  for (const row of serverVisible) {
    const held = existingMap.get(row.id)
    const merged = held ? { ...held, ...row } : row
    const rt = touched?.get(row.id)
    if (rt) {
      const rtDeleted = Boolean(rt.deletedAt) && !row.deletedAt
      const rtNewerEdit = (rt.editedAt ?? '') > (row.editedAt ?? '')
      map.set(row.id, {
        ...merged,
        ...(rtDeleted ? { body: '', deletedAt: rt.deletedAt, deletedBy: rt.deletedBy, attachments: [], reactions: {}, pinnedAt: null } : {}),
        ...(rtNewerEdit ? { body: rt.body, editedAt: rt.editedAt } : {}),
      })
    } else {
      map.set(row.id, merged)
    }
  }

  if (touched) {
    for (const [id, rt] of touched) {
      if (!map.has(id) && inWindow(rt)) {
        const held = existingMap.get(id)
        map.set(id, held ? { ...held, ...rt } : rt)
      }
    }
  }

  return [...map.values()].sort((a, b) =>
    a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt.localeCompare(b.createdAt),
  )
}

/** First page of a conversation, written through so the next open is instant. */
export async function fetchChatThreadPage(conversationId: string): Promise<ChatMessage[]> {
  const rows = await fetchChatMessages(conversationId)
  const cached = peekChatThread(conversationId) ?? await readChatThread(conversationId)
  const next = cached.length ? reconcileChatThreadRows(cached, rows) : rows
  writeChatThread(conversationId, next)
  return rows
}

/** Update a cached thread in memory or IDB (only if a cached thread exists). */
async function patchCachedThread(
  conversationId: string,
  mutate: (rows: ChatMessage[]) => ChatMessage[],
): Promise<void> {
  if (!conversationId) return
  const hot = clientCache.peek<ChatMessage[]>(chatThreadKey(conversationId), cacheScope)
  if (hot) {
    writeChatThread(conversationId, mutate(hot.value))
    return
  }
  const hit = await clientCache.get<ChatMessage[]>(chatThreadKey(conversationId), cacheScope)
  if (hit) writeChatThread(conversationId, mutate(hit.value))
}

/** Update the cached inbox if present (keeps Chats list warm from outside). */
async function patchCachedChatInbox(mutate: (rows: ChatSummary[]) => ChatSummary[]): Promise<void> {
  const hot = clientCache.peek<ChatSummary[]>(chatInboxKey(), cacheScope)
  if (hot) {
    writeChatInbox(mutate(hot.value))
    return
  }
  const hit = await clientCache.get<ChatSummary[]>(chatInboxKey(), cacheScope)
  if (hit) writeChatInbox(mutate(hit.value))
}

/** A just-sent or forwarded message joins the cached thread immediately. */
function mergeIntoCachedThread(conversationId: string, message: ChatMessage): void {
  void patchCachedThread(conversationId, list => {
    const exists = list.some(item => item.id === message.id)
    return exists
      ? list.map(item => (item.id === message.id ? { ...item, ...message } : item))
      : [...list, message]
  })
}

/** A cleared conversation must not be repainted from its cached copy. */
export function dropChatThreadCache(conversationId: string): void {
  if (!conversationId) return
  void clientCache.drop(chatThreadKey(conversationId), cacheScope)
  void clientCache.drop(chatPinsKey(conversationId), cacheScope)
  try {
    const raw = localStorage.getItem(CHAT_THREAD_INDEX)
    if (!raw) return
    const list = (JSON.parse(raw) as ThreadIndexEntry[]).filter(entry => entry.id !== conversationId)
    localStorage.setItem(CHAT_THREAD_INDEX, JSON.stringify(list))
  } catch { /* ignore */ }
}

/**
 * Send one message through the trusted send_chat_message RPC: validates
 * membership, body length, burst limit (8/30s), attachment metadata, reply
 * integrity (same conversation, not a tombstone) and runs the mention +
 * reply notification fan-out. senderId stays in the signature for callers
 * that already have it; the server always re-derives the sender as auth.uid().
 */
export async function sendChatMessage(
  conversationId: string,
  body: string,
  senderId: string, // eslint-disable-line @typescript-eslint/no-unused-vars — kept for call-site compatibility
  options: {
    parentId?: string | null
    attachments?: ChatAttachment[]
    sharedKind?: ChatSharedKind | null
    sharedId?: string | null
  } = {},
): Promise<ChatMessage> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('send_chat_message', {
    p_conversation: conversationId,
    p_body: body,
    p_parent_id: options.parentId ?? null,
    p_attachments: options.attachments?.length
      ? options.attachments.map(a => ({
          path: a.path,
          name: a.name,
          mime: a.mime,
          size: a.size,
          ...(a.viewOnce || a.view_once ? { view_once: true } : {}),
        }))
      : null,
    p_shared_kind: options.sharedKind ?? null,
    p_shared_id: options.sharedId ?? null,
  })
  if (error) throw new Error(friendlyMessage(error))
  const rows = (data ?? []) as unknown as ChatMessageRow[]
  const row = rows[0]
  if (!row) throw new Error('The message did not come back — reload the chat.')
  const message = mapChatMessage(row)
  // If this thread has a cached copy (sent from a share sheet or another
  // screen), keep it current. The open thread is still driven by realtime.
  mergeIntoCachedThread(conversationId, message)
  const preview = message.sharedKind
    ? (message.sharedKind === 'td_invite'
        ? 'Sent a Truth or Dare invite'
        : message.sharedKind === 'call_log'
          ? (message.body?.trim() || 'Video call')
          : `Sent a ${message.sharedKind}`)
    : message.attachments.length > 0 && !message.body
      ? ((message.attachments[0].viewOnce || message.attachments[0].view_once)
        ? 'Sent a view-once photo'
        : message.attachments[0].mime.startsWith('image/') ? 'Sent a photo'
        : message.attachments[0].mime.startsWith('video/') ? 'Sent a video'
        : message.attachments[0].mime.startsWith('audio/') ? 'Sent a voice message'
        : `Sent ${message.attachments[0].name}`)
      : message.body
  void patchCachedChatInbox(list => list.map(c => c.id === conversationId
    ? { ...c, lastPreview: preview, lastSenderId: message.senderId, lastAt: message.createdAt, lastSeen: false }
    : c))
  return message
}

/** Edit one of your own sent messages (server rule: sender only, within 24h). */
export async function editChatMessage(messageId: string, body: string, conversationId?: string): Promise<string | null> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('edit_chat_message', { p_message: messageId, p_body: body })
  if (error) throw new Error(friendlyMessage(error))
  const editedAt = (data as string | null) ?? new Date().toISOString()
  if (conversationId) {
    void patchCachedThread(conversationId, list =>
      list.map(item => (item.id === messageId ? { ...item, body, editedAt } : item)),
    )
  }
  return (data as string | null) ?? null
}

/** Unsend one of your own messages — the text leaves the DB, a tombstone stays. */
export async function unsendChatMessage(messageId: string, conversationId?: string): Promise<string | null> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('unsend_chat_message', { p_message: messageId })
  if (error) throw new Error(friendlyMessage(error))
  const deletedAt = (data as string | null) ?? new Date().toISOString()
  if (conversationId) {
    void patchCachedThread(conversationId, list =>
      list.map(item => (item.id === messageId
        ? { ...item, body: '', deletedAt, attachments: [], reactions: {}, pinnedAt: null }
        : item)),
    )
  }
  return (data as string | null) ?? null
}

/** Count the signed-in member's unread notifications (topbar bell badge). */
export async function fetchUnreadNotificationCount(): Promise<number> {
  if (!supabase) return 0
  const { count, error } = await supabase
    .from('notifications')
    .select('id', { count: 'exact', head: true })
    .is('read_at', null)
    .eq('inapp_visible', true)
  if (error) throw new Error(friendlyMessage(error))
  return count ?? 0
}

/** Raw client access for components composing a few own-scoped reads
    (notification follow-suggestions). Never used for anything needing
    server validation — those always go through definer RPCs. */
export function getSupabaseClient() {
  return supabase
}

/** Mark a conversation read by the caller (drives unread badges). */
export async function markConversationRead(conversationId: string, userId?: string): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  let query = supabase
    .from('conversation_members')
    .update({ last_read_at: new Date().toISOString() })
    .eq('conversation_id', conversationId)
  if (userId) query = query.eq('user_id', userId)
  const { error } = await query
  if (error) throw new Error(friendlyMessage(error))
}

/* ------------------------------------------------------------------ */
/* Chat 2.0: threads, reactions, pins, search, mention targets         */
/* ------------------------------------------------------------------ */

/** One thread: the root message + every reply bound to it, oldest first. */
export async function fetchChatThread(messageId: string): Promise<ChatMessage[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_chat_thread', { p_message: messageId })
  if (error) throw new Error(friendlyMessage(error))
  return ((data ?? []) as unknown as ChatMessageRow[]).map(mapChatMessage)
}

/** Search THIS conversation's history (text, author name, or #hashtag). */
export async function searchChatMessages(
  conversationId: string,
  query: string,
  hashtag: string,
  beforeIso?: string | null,
): Promise<ChatMessage[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('search_chat', {
    p_conversation: conversationId,
    p_query: query,
    p_hashtag: hashtag,
    p_before: beforeIso ?? null,
  })
  if (error) throw new Error(friendlyMessage(error))
  return ((data ?? []) as unknown as ChatMessageRow[]).map(mapChatMessage)
}

/** Newest pinned messages of a conversation (drives the pinned banner). */
export async function fetchChatPins(conversationId: string): Promise<ChatMessage[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_chat_pins', { p_conversation: conversationId })
  if (error) throw new Error(friendlyMessage(error))
  return ((data ?? []) as unknown as ChatMessageRow[]).map(mapChatMessage)
}

/** Toggle one emoji on one message; returns the message's new reaction map. */
export async function toggleChatReaction(
  messageId: string,
  emoji: string,
  conversationId?: string,
): Promise<Record<string, string[]>> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('toggle_chat_reaction', { p_message: messageId, p_emoji: emoji })
  if (error) throw new Error(friendlyMessage(error))
  const nextReactions = ((data ?? {}) as Record<string, string[]>) ?? {}
  if (conversationId) {
    void patchCachedThread(conversationId, list =>
      list.map(item => (item.id === messageId ? { ...item, reactions: nextReactions } : item)),
    )
  }
  return nextReactions
}

/** Sender self-removal or community-moderator removal (same tombstone path). */
export async function removeChatMessage(messageId: string, conversationId?: string): Promise<string | null> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('moderate_delete_chat_message', { p_message: messageId })
  if (error) throw new Error(friendlyMessage(error))
  const deletedAt = (data as string | null) ?? new Date().toISOString()
  if (conversationId) {
    void patchCachedThread(conversationId, list =>
      list.map(item => (item.id === messageId
        ? { ...item, body: '', deletedAt, attachments: [], reactions: {}, pinnedAt: null }
        : item)),
    )
  }
  return (data as string | null) ?? null
}

/** Moderators pin / unpin a message; returns the new pinned_at (or null). */
export async function setChatMessagePin(
  messageId: string,
  pinned: boolean,
  conversationId?: string,
): Promise<string | null> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('set_chat_message_pin', { p_message: messageId, p_pinned: pinned })
  if (error) throw new Error(friendlyMessage(error))
  const pinnedAt = (data as string | null) ?? null
  if (conversationId) {
    void patchCachedThread(conversationId, list =>
      list.map(item => (item.id === messageId ? { ...item, pinnedAt } : item)),
    )
  }
  return pinnedAt
}

export type MentionTarget = { id: string; username: string; displayName: string; avatarUrl: string | null }

/** Members of THIS conversation for @-autocomplete (never beyond it). */
export async function fetchMentionTargets(conversationId: string, query: string): Promise<MentionTarget[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_chat_mention_targets', {
    p_conversation: conversationId,
    p_query: query,
  })
  if (error) throw new Error(friendlyMessage(error))
  return ((data ?? []) as Array<Record<string, unknown>>).map(row => ({
    id: row.id as string,
    username: (row.username as string) ?? '',
    displayName: ((row.display_name as string) ?? '').trim() || (row.username as string) || 'Student',
    avatarUrl: (row.avatar_url as string | null) ?? null,
  }))
}

const CHAT_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024
const CHAT_ATTACHMENT_MIMES = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf',
  'text/plain', 'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  // ordinary video attachments and voice notes (0023); reels are referenced, never re-encoded
  'video/mp4', 'video/webm', 'video/quicktime',
  'audio/webm', 'audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/wav',
])

/** Upload one chat attachment to the PRIVATE chat-media bucket, inside this
 *  conversation's own folder. Throws with honest reasons before any upload. */
export async function uploadChatAttachment(
  conversationId: string,
  file: File,
  options: { viewOnce?: boolean } = {},
): Promise<ChatAttachment> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const baseMime = normalizeMediaMime(file.type)
  if (!CHAT_ATTACHMENT_MIMES.has(baseMime)) throw new Error('That file type is not supported.')
  if (file.size <= 0) throw new Error('That file is empty.')
  if (file.size > CHAT_ATTACHMENT_MAX_BYTES) throw new Error('Attachments can be at most 25 MB.')

  if (isHybridMediaEnabled()) {
    const uploaded = await uploadChatMedia(conversationId, file)
    return {
      path: uploaded.path,
      name: file.name.slice(0, 180),
      mime: uploaded.mime,
      size: uploaded.size,
      ...(options.viewOnce ? { viewOnce: true } : {}),
    }
  }

  // photos are resized + WebP-encoded before upload; GIFs keep their animation
  // and every other attachment type passes through byte-for-byte
  const payload = baseMime === 'image/jpeg' || baseMime === 'image/png' || baseMime === 'image/webp'
    ? await compressImage(file, { maxEdge: 1600 })
    : file
  // keep the extension, sanitize the rest of the name into the stored path
  // (the human-visible name travels inside the message)
  const dot = payload.name.lastIndexOf('.')
  const ext = dot > 0 ? payload.name.slice(dot).toLowerCase().slice(0, 12) : ''
  const random = crypto.getRandomValues(new Uint32Array(1))[0].toString(36)
  const path = `${conversationId}/${Date.now()}-${random}${ext}`
  const { error } = await supabase.storage.from('chat-media').upload(path, payload, { cacheControl: '3600' })
  if (error) throw new Error(friendlyMessage(error))
  return {
    path,
    name: file.name.slice(0, 180),
    mime: normalizeMediaMime(payload.type) || baseMime,
    size: payload.size,
    ...(options.viewOnce ? { viewOnce: true } : {}),
  }
}

/** Open a single-view attachment cleanly (records receipt server-side first,
 *  mints a 120s ephemeral URL, and skips local blob/URL caches). */
export async function openViewOnceAttachment(messageId: string, path: string): Promise<string> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error: rpcErr } = await supabase.rpc('open_view_once_attachment', {
    p_message_id: messageId,
    p_path: path,
  })
  if (rpcErr) throw new Error(friendlyMessage(rpcErr))
  if (isRestrictedExternalMediaUrl(path)) {
    const signed = await signExternalMediaUrl(path, { chatMessageId: messageId, ttlSeconds: 120 })
    if (!signed?.url) throw new Error('Could not open this view-once media.')
    return signed.url
  }
  const { data, error } = await supabase.storage.from('chat-media').createSignedUrl(path, 120)
  if (error || !data?.signedUrl) throw new Error('Could not open this view-once media.')
  return data.signedUrl
}

/** Immediately expire the short viewing window when the recipient closes the View-Once viewer. */
export async function closeViewOnceAttachment(messageId: string, path: string): Promise<void> {
  if (!supabase) return
  attachmentUrlCache.delete(path)
  try {
    await supabase.rpc('close_view_once_attachment', {
      p_message_id: messageId,
      p_path: path,
    })
  } catch {
    // Non-fatal: the 120s server expiry still guarantees rapid lockout
  }
}

export async function fetchViewOnceReceipts(conversationId: string): Promise<Record<string, string>> {
  if (!supabase) return {}
  const { data, error } = await supabase.rpc('fetch_view_once_receipts', {
    p_conversation: conversationId,
  })
  if (error || !Array.isArray(data)) return {}
  const map: Record<string, string> = {}
  for (const row of data as Array<{ message_id: string; path: string; opened_at: string }>) {
    map[`${row.message_id}:${row.path}`] = row.opened_at
  }
  return map
}

/** Short-lived signed URLs for private chat attachments (1 hour).
 *  Session-cached: repeated renders of the same bubble never re-hit
 *  storage (heavy chats would otherwise mint one signed URL per render
 *  cycle per attachment). */
const attachmentUrlCache = new Map<string, { url: string; exp: number }>()
const ATTACHMENT_URL_TTL_MS = 45 * 60 * 1000 // re-mint before the 60 min expiry

function isCacheableChatAttachment(path: string): boolean {
  return /\.(jpe?g|png|webp|gif|webm|m4a|mp3|ogg|wav)(\?|$)/i.test(path)
}

export async function chatAttachmentUrls(paths: string[]): Promise<Record<string, string>> {
  if (!supabase || paths.length === 0) return {}
  const now = Date.now()
  const out: Record<string, string> = {}
  const missing: string[] = []
  for (const path of paths) {
    const hit = attachmentUrlCache.get(path)
    if (hit && hit.exp > now) out[path] = hit.url
    else missing.push(path)
  }
  if (missing.length > 0) {
    const entries = await Promise.all(missing.map(async path => {
      if (isRestrictedExternalMediaUrl(path)) {
        const signed = await signExternalMediaUrl(path)
        const ttlMs = signed?.url
          ? Math.min(ATTACHMENT_URL_TTL_MS, Math.max(60_000, ((signed.expiresIn ?? 900) - 60) * 1000))
          : 0
        return [path, signed?.url ?? null, ttlMs] as const
      }
      const { data, error } = await supabase!.storage.from('chat-media').createSignedUrl(path, 3600)
      return [path, error ? null : (data?.signedUrl ?? null), ATTACHMENT_URL_TTL_MS] as const
    }))
    for (const [path, url, ttlMs] of entries) {
      if (url) {
        attachmentUrlCache.set(path, { url, exp: now + ttlMs })
        out[path] = url
      }
    }
    // keep the cache bounded: drop expired entries once it grows past 500
    if (attachmentUrlCache.size > 500) {
      for (const [path, entry] of attachmentUrlCache) {
        if (entry.exp <= now) attachmentUrlCache.delete(path)
      }
    }
  }
  // Signed URL acts as authorization; once authorized, serve or warm bytes on
  // disk so chat photos and voice notes stay instant across APK restarts.
  const cacheable = Object.entries(out).filter(([path]) => isCacheableChatAttachment(path))
  if (cacheable.length > 0) {
    await Promise.all(cacheable.map(async ([path, signedUrl]) => {
      const key = `chat:${path}`
      const local = await cachedMediaUrl(key)
      if (local) out[path] = local
      else void warmMedia(key, signedUrl, { allowAudio: true })
    }))
  }
  return out
}

export async function refreshChatAttachmentUrl(path: string): Promise<string | null> {
  attachmentUrlCache.delete(path)
  const map = await chatAttachmentUrls([path])
  return map[path] ?? null
}

/**
 * Live message stream for one conversation via Supabase Realtime: INSERT for
 * new messages AND UPDATE for edits / unsends / reactions / pins, so an open
 * thread stays up-to-the-second without any refetch. Returns an unsubscribe
 * function; callers dedupe inserts by message id and replace rows on update.
 */
/* sender persona cache shared by every chat subscription (module scope) */
const personaCache = new Map<string, { username: string; name: string; avatar: string | null }>()

export function subscribeChatMessages(
  conversationId: string,
  onChange: (message: ChatMessage, type: 'insert' | 'update') => void,
  onStatus?: (status: string) => void,
): () => void {
  if (!supabase) return () => {}
  const client = supabase
  /* Realtime postgres_changes payloads on chat_messages carry table
     columns only — sender persona (username / display name / avatar) and
     the derived reply-quote fields never travel on the wire. Quoted
     reply fields are preserved client-side by the panel's merge; the
     persona is hydrated here once per sender (small, cached): the bare
     row is delivered FIRST so the bubble appears instantly, then the
     name lands a moment later. The cache is module-scope + shared
     across re-subscribes (navigating between chats used to rebuild it
     and re-query every sender's profile). */
  // profiles that returned nothing this session are not re-queried
  const personaMisses = new Set<string>()
  const applyPersona = (bare: ChatMessage, persona: { username: string; name: string; avatar: string | null }) => {
    onChange({
      ...bare,
      senderUsername: persona.username || null,
      senderName: persona.name,
      senderAvatarUrl: persona.avatar,
    }, 'update')
  }
  const hydratePersona = (bare: ChatMessage, senderId: string | null | undefined) => {
    if (!senderId || !bare.id || personaMisses.has(senderId)) return
    const cached = personaCache.get(senderId)
    if (cached) { applyPersona(bare, cached); return }
    void (async () => {
      const { data, error } = await client
        .from('profiles')
        .select('username, display_name, avatar_url')
        .eq('id', senderId)
        .single()
      if (error || !data) { personaMisses.add(senderId); return }
      const entry = {
        username: (data.username as string) ?? '',
        name: ((data.display_name as string) || (data.username as string) || 'Student').trim(),
        avatar: (data.avatar_url as string) ?? null,
      }
      personaCache.set(senderId, entry)
      applyPersona(bare, entry)
    })()
  }

  const handle = (row: Record<string, unknown>, type: 'insert' | 'update') => {
    if (!row?.id) return
    const bare = mapChatMessage({
      id: row.id as string,
      conversation_id: (row.conversation_id as string) ?? conversationId,
      sender_id: (row.sender_id as string | null) ?? null,
      sender_username: null,
      sender_display_name: null,
      sender_avatar_url: null,
      body: (row.body as string | null) ?? '',
      created_at: (row.created_at as string) ?? new Date().toISOString(),
      edited_at: (row.edited_at as string | null) ?? null,
      deleted_at: (row.deleted_at as string | null) ?? null,
      deleted_by: (row.deleted_by as string | null) ?? null,
      parent_message_id: (row.parent_message_id as string | null) ?? null,
      parent_author_name: null,
      parent_excerpt: null,
      attachments: (row.attachments as ChatAttachment[] | null) ?? [],
      reactions: (row.reactions as Record<string, string[]> | null) ?? {},
      pinned_at: (row.pinned_at as string | null) ?? null,
      reply_count: null,
      is_system: (row.is_system as boolean | null) ?? false,
      shared_kind: (row.shared_kind as string | null) ?? null,
      shared_id: (row.shared_id as string | null) ?? null,
      // shared previews and receipts are resolved by the chat_all readers;
      // bare realtime rows carry none — the panel merge keeps the held row's
      shared_title: null,
      shared_subtitle: null,
      shared_author: null,
      shared_image: null,
      shared_slug: null,
      shared_available: null,
      seen_at: null,
      seen_count: null,
    })
    onChange(bare, type)
    // the bare row shows instantly; the persona lands a moment later
    hydratePersona(bare, (row.sender_id as string) ?? null)
  }
  const channel = client
    .channel(`chat:${conversationId}`)
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'chat_messages', filter: `conversation_id=eq.${conversationId}` },
      payload => handle(payload.new as Record<string, unknown>, 'insert'),
    )
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'chat_messages', filter: `conversation_id=eq.${conversationId}` },
      payload => handle(payload.new as Record<string, unknown>, 'update'),
    )
    .subscribe(status => { onStatus?.(status) })
  return () => {
    void client.removeChannel(channel)
  }
}

/**
 * Chats-level live feed: every insert / edit / unsend across your
 * conversations pings the callback, so the Chats list reorders, updates
 * previews and unread badges without any navigation or polling. The server
 * already applies RLS to deliver only rows you may read.
 */
export function subscribeChatActivity(
  onChange: (conversationId: string) => void,
  onStatus?: (status: string) => void,
): () => void {
  if (!supabase) return () => {}
  const client = supabase
  const channel = client
    .channel('chats-activity')
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'chat_messages' },
      payload => {
        const row = payload.new as Record<string, unknown>
        onChange((row?.conversation_id as string) ?? '')
      },
    )
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'chat_messages' },
      payload => {
        const row = payload.new as Record<string, unknown>
        onChange((row?.conversation_id as string) ?? '')
      },
    )
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'conversations' },
      payload => {
        const row = payload.new as Record<string, unknown>
        onChange((row?.id as string) ?? '')
      },
    )
    .subscribe(status => { onStatus?.(status) })
  return () => {
    void client.removeChannel(channel)
  }
}

/**
 * Live appearance sync for an open conversation: fires immediately whenever
 * either participant changes the shared theme or wallpaper.
 */
export function subscribeConversationAppearance(
  conversationId: string,
  onChange: (appearance: {
    chatTheme: ChatThemeId
    chatWallpaper: ChatWallpaperId
    chatWallpaperPath: string | null
  }) => void,
): () => void {
  if (!supabase || !conversationId) return () => {}
  const client = supabase
  const channel = client
    .channel(`chat-appearance:${conversationId}`)
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'conversations', filter: `id=eq.${conversationId}` },
      payload => {
        const row = payload.new as Record<string, unknown> | null
        if (!row) return
        onChange({
          chatTheme: normalizeThemeId(row.chat_theme),
          chatWallpaper: normalizeWallpaperId(row.chat_wallpaper),
          chatWallpaperPath: (row.chat_wallpaper_path as string | null) ?? null,
        })
      },
    )
    .subscribe()
  return () => {
    void client.removeChannel(channel)
  }
}

/* -------------------------------------------------------------------------- */
/* Presence: who is online RIGHT NOW (app-wide singleton; nothing persisted)  */
/* -------------------------------------------------------------------------- */

const appPresence = createPresenceCoordinator({
  createChannel: userId => {
    if (!supabase) return null
    return supabase.channel('campus-online', {
      config: { presence: { key: userId } },
    }) as unknown as PresenceChannelLike
  },
  removeChannel: channel => {
    if (!supabase) return
    void supabase.removeChannel(channel as unknown as ReturnType<NonNullable<typeof supabase>['channel']>)
  },
  attachLifecycle: ({ onResume, onPause, onVisibilityOrOnline, onNetworkChange }) => {
    const offResume = onAppResume(onResume)
    const offPause = onAppPause(onPause)
    const handleOnline = () => (onNetworkChange ? onNetworkChange(true) : onVisibilityOrOnline())
    const handleOffline = () => (onNetworkChange ? onNetworkChange(false) : onPause())
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline)
      window.addEventListener('offline', handleOffline)
      window.addEventListener('pagehide', onPause)
      window.addEventListener('beforeunload', onPause)
      window.addEventListener('pageshow', onVisibilityOrOnline)
    }
    return () => {
      offResume()
      offPause()
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline)
        window.removeEventListener('offline', handleOffline)
        window.removeEventListener('pagehide', onPause)
        window.removeEventListener('beforeunload', onPause)
        window.removeEventListener('pageshow', onVisibilityOrOnline)
      }
    }
  },
  isDeviceOnline: () => typeof navigator === 'undefined' || navigator.onLine !== false,
  isDocumentVisible: () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
})

/** Keep the signed-in member marked online across ALL screens while the app is foregrounded. */
export function startOnlinePresence(myUserId: string): () => void {
  return appPresence.startOnlinePresence(myUserId)
}

/**
 * Subscribe to the shared online-members list. Delivers the latest known IDs
 * immediately so Chats never flickers offline before the next Realtime sync,
 * and leaves the app-wide channel alive when Chats unmounts.
 */
export function subscribeOnlinePresence(
  myUserId: string,
  onChange: (onlineUserIds: string[]) => void,
): () => void {
  return appPresence.subscribeOnlinePresence(myUserId, onChange)
}

/* -------------------------------------------------------------------------- */
/* Chats 2.0 (0023): shared content, prefs, groups, forwarding, search         */
/* -------------------------------------------------------------------------- */

/** One per-user inbox preference action; the other side is never affected. */
export type ConversationPrefAction =
  | 'pin' | 'unpin' | 'mute' | 'unmute'
  | 'archive' | 'unarchive' | 'mark_unread' | 'clear'

export async function setConversationPrefs(
  conversationId: string,
  action: ConversationPrefAction,
): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('set_conversation_prefs', {
    p_conversation: conversationId,
    p_action: action,
  })
  if (error) throw new Error(friendlyMessage(error))
  if (action === 'clear') {
    dropChatThreadCache(conversationId)
    const now = new Date().toISOString()
    void patchCachedChatInbox(list => list.map(c => c.id === conversationId
      ? { ...c, clearedAt: now, lastPreview: null, unread: 0 }
      : c))
  } else {
    void patchCachedChatInbox(list => list.map(c => {
      if (c.id !== conversationId) return c
      if (action === 'pin') return { ...c, pinned: true }
      if (action === 'unpin') return { ...c, pinned: false }
      if (action === 'mute') return { ...c, muted: true }
      if (action === 'unmute') return { ...c, muted: false }
      if (action === 'archive') return { ...c, archived: true }
      if (action === 'unarchive') return { ...c, archived: false }
      if (action === 'mark_unread') return { ...c, unread: Math.max(1, c.unread) }
      return c
    }))
  }
}

export type ConversationMember = {
  id: string
  username: string
  displayName: string
  avatarUrl: string | null
  role: 'member' | 'admin' | 'moderator'
  joinedAt: string
}

export async function fetchConversationMembers(conversationId: string): Promise<ConversationMember[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('get_conversation_members', { p_conversation: conversationId })
  if (error) throw new Error(friendlyMessage(error))
  return ((data ?? []) as Array<Record<string, unknown>>).map(row => ({
    id: row.user_id as string,
    username: (row.username as string) ?? '',
    displayName: ((row.display_name as string) ?? '').trim() || (row.username as string) || 'Student',
    avatarUrl: (row.avatar_url as string | null) ?? null,
    role: (row.role as ConversationMember['role']) ?? 'member',
    joinedAt: (row.joined_at as string) ?? '',
  }))
}

export async function addGroupMembers(conversationId: string, userIds: string[]): Promise<number> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('add_group_members', {
    p_conversation: conversationId,
    p_user_ids: userIds,
  })
  if (error) throw new Error(friendlyMessage(error))
  return Number(data ?? 0)
}

export async function removeGroupMember(conversationId: string, userId: string): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('remove_group_member', {
    p_conversation: conversationId,
    p_user_id: userId,
  })
  if (error) throw new Error(friendlyMessage(error))
}

export async function leaveGroup(conversationId: string): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('leave_group', { p_conversation: conversationId })
  if (error) throw new Error(friendlyMessage(error))
  dropChatThreadCache(conversationId)
  void patchCachedChatInbox(list => list.filter(c => c.id !== conversationId))
}

export async function renameGroup(conversationId: string, title: string): Promise<string | null> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('rename_group', {
    p_conversation: conversationId,
    p_title: title,
  })
  if (error) throw new Error(friendlyMessage(error))
  const nextTitle = (data as string | null) ?? null
  if (nextTitle) {
    void patchCachedChatInbox(list => list.map(c => c.id === conversationId
      ? { ...c, title: nextTitle, peerName: nextTitle }
      : c))
  }
  return nextTitle
}

export type ConversationAppearanceResult = {
  chatTheme: ChatThemeId
  chatWallpaper: ChatWallpaperId
  chatWallpaperPath: string | null
  systemMessageId: string | null
}

/**
 * Update shared conversation theme and/or wallpaper for ALL participants,
 * persisting to Postgres and inserting an Instagram-style system notice.
 */
export async function setConversationAppearance(
  conversationId: string,
  options: {
    theme?: ChatThemeId
    wallpaper?: ChatWallpaperId
    wallpaperPath?: string | null
    reset?: boolean
  },
): Promise<ConversationAppearanceResult> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('set_conversation_appearance', {
    p_conversation: conversationId,
    p_theme: options.theme ?? null,
    p_wallpaper: options.wallpaper ?? null,
    p_wallpaper_path: options.wallpaperPath ?? null,
    p_reset: Boolean(options.reset),
  })
  if (error) throw new Error(friendlyMessage(error))
  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null
  const result: ConversationAppearanceResult = {
    chatTheme: normalizeThemeId(row?.chat_theme ?? options.theme),
    chatWallpaper: normalizeWallpaperId(row?.chat_wallpaper ?? options.wallpaper),
    chatWallpaperPath: (row?.chat_wallpaper_path as string | null) ?? (options.wallpaper === 'custom' ? (options.wallpaperPath ?? null) : null),
    systemMessageId: (row?.system_message_id as string | null) ?? null,
  }
  void patchCachedChatInbox(list => list.map(c => c.id === conversationId
    ? {
        ...c,
        chatTheme: result.chatTheme,
        chatWallpaper: result.chatWallpaper,
        chatWallpaperPath: result.chatWallpaperPath,
      }
    : c))
  return result
}

/**
 * Save (or clear with blank string) this member's DM nickname for a
 * conversation in Postgres so it persists across every login and device.
 */
export async function setConversationNickname(
  conversationId: string,
  nickname: string,
): Promise<string | null> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const clean = normalizeNickname(nickname)
  const { data, error } = await supabase.rpc('set_conversation_nickname', {
    p_conversation: conversationId,
    p_nickname: clean || null,
  })
  if (error) throw new Error(friendlyMessage(error))
  const saved = normalizeNickname(data) || null
  void patchCachedChatInbox(list => list.map(c => c.id === conversationId
    ? { ...c, peerNickname: saved }
    : c))
  return saved
}

/**
 * Send one CAMPUS content reference into a chat: the message row carries
 * kind + id only — the reel/post/profile/listing/event record stays the
 * single source of truth and the preview resolves at read time.
 */
export async function shareContentToChat(
  conversationId: string,
  shared: { kind: ChatSharedKind; id: string },
  note: string,
): Promise<ChatMessage> {
  return sendChatMessage(conversationId, note.trim(), '', {
    sharedKind: shared.kind,
    sharedId: shared.id,
  })
}

/** One search hit across all of the caller's conversations (0023). */
export type AllChatsSearchHit = {
  messageId: string
  conversationId: string
  kind: 'dm' | 'group' | 'club'
  conversationTitle: string
  senderId: string | null
  senderName: string
  senderAvatarUrl: string | null
  body: string
  createdAt: string
}

export async function searchAllChats(query: string, limit = 30, offset = 0): Promise<AllChatsSearchHit[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const trimmed = query.trim()
  if (!trimmed) return []
  const { data, error } = await supabase.rpc('search_all_chats', {
    p_query: trimmed,
    p_limit: limit,
    p_offset: offset,
  })
  if (error) throw new Error(friendlyMessage(error))
  return ((data ?? []) as Array<Record<string, unknown>>).map(row => ({
    messageId: row.message_id as string,
    conversationId: row.conversation_id as string,
    kind: (row.kind as AllChatsSearchHit['kind']) ?? 'dm',
    conversationTitle: ((row.conversation_title as string) ?? 'Conversation'),
    senderId: (row.sender_id as string | null) ?? null,
    senderName: ((row.sender_name as string) ?? 'Student'),
    senderAvatarUrl: ((row.sender_avatar_url ?? row.avatar_url) as string | null) ?? null,
    body: ((row.body as string) ?? ''),
    createdAt: ((row.created_at as string) ?? ''),
  }))
}

/**
 * Forward one of my messages into another of my conversations. Media
 * attachments are FIRST copied into the target conversation's own folder
 * (with my own session — the receiver would otherwise need rights on the
 * source chat), then the RPC writes the copied metadata. Returns the new
 * message.
 */
export async function forwardChatMessage(
  messageId: string,
  targetConversationId: string,
  attachments?: ChatAttachment[],
): Promise<ChatMessage> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('forward_chat_message', {
    p_message: messageId,
    p_target: targetConversationId,
    p_attachments: attachments?.length ? attachments : null,
  })
  if (error) throw new Error(friendlyMessage(error))
  const rows = (data ?? []) as unknown as ChatMessageRow[]
  const row = rows[0]
  if (!row) throw new Error('The message did not come back — reload the chat.')
  const message = mapChatMessage(row)
  mergeIntoCachedThread(targetConversationId, message)
  return message
}

/** Copy ONE chat attachment into another conversation's folder, file by file. */
async function copyChatAttachment(
  attachment: ChatAttachment,
  targetConversationId: string,
): Promise<ChatAttachment> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  if (attachment.viewOnce || attachment.view_once) throw new Error('View-once media cannot be copied or forwarded.')
  if (!attachment.path || !attachment.path.includes('/')) throw new Error('That file cannot be copied.')

  const isExternal = isRestrictedExternalMediaUrl(attachment.path)
  if (isExternal || isHybridMediaEnabled()) {
    let sourceUrl: string | null = null
    if (isExternal) {
      const signed = await signExternalMediaUrl(attachment.path)
      sourceUrl = signed?.url ?? null
    } else {
      const { data: urlData, error: urlError } = await supabase.storage
        .from('chat-media')
        .createSignedUrl(attachment.path, 300)
      if (!urlError && urlData?.signedUrl) sourceUrl = urlData.signedUrl
    }
    if (!sourceUrl) throw new Error('That file could not be copied.')
    const response = await fetch(sourceUrl)
    if (!response.ok) throw new Error('That file could not be copied.')
    const blob = await response.blob()
    const mime = normalizeMediaMime(attachment.mime) || normalizeMediaMime(blob.type) || 'application/octet-stream'
    const copyFile = new File([blob], attachment.name, { type: mime })
    return uploadChatAttachment(targetConversationId, copyFile)
  }

  const dot = attachment.name.lastIndexOf('.')
  const ext = dot > -1 ? attachment.name.slice(dot).toLowerCase() : '.' + (attachment.path.split('.')[1] ?? 'bin').slice(0, 8)
  const random = crypto.getRandomValues(new Uint32Array(1))[0].toString(36)
  const newPath = `${targetConversationId}/${Date.now()}-${random}${ext}`
  // path A: server-side copy — no double download when the bucket allows it
  try {
    const { error } = await supabase.storage.from('chat-media').copy(attachment.path, newPath)
    if (!error) {
      return { path: newPath, name: attachment.name, mime: attachment.mime, size: attachment.size }
    }
  } catch {
    // fall through to the download path
  }
  // path B: download through a short-lived signed URL, re-upload with my
  // own session into the target conversation's folder
  const { data: urlData, error: urlError } = await supabase.storage
    .from('chat-media')
    .createSignedUrl(attachment.path, 300)
  if (urlError || !urlData?.signedUrl) throw new Error('That file could not be copied.')
  const response = await fetch(urlData.signedUrl)
  if (!response.ok) throw new Error('That file could not be copied.')
  const blob = await response.blob()
  const { error } = await supabase.storage
    .from('chat-media')
    .upload(newPath, blob, { cacheControl: '3600' })
  if (error) throw new Error(friendlyMessage(error))
  return { path: newPath, name: attachment.name, mime: attachment.mime, size: attachment.size }
}

export async function copyChatAttachments(
  attachments: ChatAttachment[],
  targetConversationId: string,
): Promise<ChatAttachment[]> {
  if (attachments.some(a => a.viewOnce || a.view_once)) {
    throw new Error('View-once media cannot be copied or forwarded.')
  }
  const copied: ChatAttachment[] = []
  for (const attachment of attachments.slice(0, 4)) {
    copied.push(await copyChatAttachment(attachment, targetConversationId))
  }
  return copied
}

/**
 * Typing indicators: ONE realtime BROADCAST channel per open conversation.
 * Nothing is ever written to the database, and any interruption just lets
 * the indicator expire (no stale "typing…" survives 3.5 seconds).
 * Returns a `ping()` for the sender + an unsubscribe.
 */
export type TypingPing = {
  userId: string
  name?: string
  typing?: boolean
  at: number
}

export type TypingMember = {
  userId: string
  name: string
}

export function subscribeTyping(
  conversationId: string,
  myUserId: string,
  onTypingChange: (typers: TypingMember[]) => void,
): {
  ping: (name?: string) => Promise<void>
  stop: () => Promise<void>
  clearUser: (userId: string) => void
  unsubscribe: () => void
} {
  if (!supabase) {
    return {
      ping: async () => {},
      stop: async () => {},
      clearUser: () => {},
      unsubscribe: () => {},
    }
  }
  const client = supabase
  const typing = new Map<string, { at: number; name: string }>()
  let lastEmittedSig = ''
  let subscribed = false
  let pendingPingName: string | null = null
  let unsubscribed = false

  const emit = () => {
    const now = Date.now()
    for (const [userId, info] of [...typing]) {
      if (now - info.at > 3800) typing.delete(userId)
    }
    const entries: TypingMember[] = [...typing.entries()]
      .filter(([userId]) => userId !== myUserId)
      .map(([userId, info]) => ({ userId, name: info.name }))
    const sig = entries.map(e => `${e.userId}:${e.name}`).join(',')
    if (sig === lastEmittedSig) return
    lastEmittedSig = sig
    onTypingChange(entries)
  }

  const sendPayload = async (isTyping: boolean, name?: string) => {
    if (unsubscribed) return
    try {
      await channel.send({
        type: 'broadcast',
        event: 'typing',
        payload: {
          userId: myUserId,
          ...(name ? { name } : {}),
          typing: isTyping,
          at: Date.now(),
        } satisfies TypingPing,
      })
    } catch {
      /* transient broadcast failures recover on next keystroke */
    }
  }

  const channel = client.channel(`typing:${conversationId}`)
    .on('broadcast', { event: 'typing' }, payload => {
      const ping = (payload.payload ?? {}) as TypingPing
      if (!ping?.userId || ping.userId === myUserId) return
      if (ping.typing === false) {
        typing.delete(ping.userId)
      } else {
        const cleanName = typeof ping.name === 'string' && ping.name.trim()
          ? ping.name.trim().slice(0, 32)
          : 'Someone'
        typing.set(ping.userId, { at: Date.now(), name: cleanName })
      }
      emit()
    })
    .subscribe(status => {
      if (unsubscribed) return
      if (status === 'SUBSCRIBED') {
        subscribed = true
        if (pendingPingName !== null) {
          const queued = pendingPingName
          pendingPingName = null
          void sendPayload(true, queued || undefined)
        }
      } else if (status === 'CLOSED' || status === 'TIMED_OUT' || status === 'CHANNEL_ERROR') {
        subscribed = false
      }
    })
  const sweeper = window.setInterval(emit, 900)

  return {
    ping: async (name?: string) => {
      if (!subscribed) {
        pendingPingName = name ?? ''
        return
      }
      await sendPayload(true, name)
    },
    stop: async () => {
      pendingPingName = null
      if (!subscribed) return
      await sendPayload(false)
    },
    clearUser: (userId: string) => {
      if (userId && typing.delete(userId)) emit()
    },
    unsubscribe: () => {
      unsubscribed = true
      pendingPingName = null
      window.clearInterval(sweeper)
      void client.removeChannel(channel)
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Search                                                                      */
/* -------------------------------------------------------------------------- */

export type PersonResult = {
  id: string
  username: string | null
  displayName: string
  avatarUrl: string | null
  collegeShort: string | null
  /** canonical colleges.id of the search hit — in-college scoping key. Only
   *  present once 0045 is applied; older payloads keep it undefined and the
   *  consumer falls back to the short name. */
  collegeId?: string | null
  isPrivate: boolean
  isVerified: boolean
}

type MemberRow = {
  id: string
  username: string | null
  display_name: string | null
  avatar_url: string | null
  college_short_name: string | null
  college_id?: string | null
  is_private: boolean
  is_verified?: boolean | null
}

/** Find members by display name or @username (self excluded server-side). */
export async function searchMembers(query: string, limit = 10): Promise<PersonResult[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const trimmed = query.trim()
  if (!trimmed) return []
  const { data, error } = await supabase.rpc('search_members', { p_query: trimmed, p_limit: limit })
  if (error) throw new Error(friendlyMessage(error))
  return ((data ?? []) as MemberRow[]).map(row => ({
    id: row.id,
    username: row.username,
    displayName: row.display_name?.trim() || (row.username ? `@${row.username}` : 'Student'),
    avatarUrl: row.avatar_url,
    collegeShort: row.college_short_name,
    collegeId: row.college_id ?? null,
    isPrivate: Boolean(row.is_private),
    isVerified: Boolean(row.is_verified),
  }))
}

/** Verify (or unverify) a member's profile — admin-only; server re-checks. */
export async function setProfileVerified(targetId: string, verified: boolean): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('set_profile_verified', {
    p_user: targetId,
    p_verified: verified,
  })
  if (error) throw new Error(friendlyMessage(error))
  patchCachedProfileView(targetId, view => ({
    ...view,
    profile: { ...view.profile, is_verified: verified },
  }))
}

/** Find published posts whose body matches; authors stay hidden if anonymous. */
export async function searchPosts(query: string, limit = 10): Promise<CampusPost[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const trimmed = query.trim()
  if (!trimmed) return []
  const { data, error } = await supabase.rpc('search_posts', { p_query: trimmed, p_limit: limit })
  if (error) throw new Error(friendlyMessage(error))
  return ((data ?? []) as FeedRow[]).map(mapFeedRow)
}

/**
 * Load one post (or reel) by id for shared deep links (#p/<id>). Anonymous
 * or missing posts return null — the caller decides the message. Requires
 * migration 0012_share_links.sql.
 */
export async function fetchPostById(postId: string): Promise<CampusPost | null> {
  if (!supabase) return null
  const { data, error } = await supabase.rpc('get_public_post', { p_post: postId })
  if (error) throw new Error(friendlyMessage(error))
  const rows = (data ?? []) as FeedRow[]
  return rows.length ? mapFeedRow(rows[0]) : null
}

/** Shareable link for a post or reel — a hash the app reads on boot. */
export function postLink(postId: string): string {
  if (typeof window === 'undefined') return `/#p/${postId}`
  return `${publicWebOrigin()}${window.location.pathname}#p/${postId}`
}

/** Copy text to the clipboard with Android WebView fallback; returns an error message or null. */
export async function copyToClipboard(text: string): Promise<string | null> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return null
    } catch {
      /* fall through to legacy textarea copy for Android WebView / restricted contexts */
    }
  }
  if (typeof document !== 'undefined') {
    let textarea: HTMLTextAreaElement | null = null
    try {
      textarea = document.createElement('textarea')
      textarea.value = text
      textarea.setAttribute('readonly', '')
      textarea.style.position = 'fixed'
      textarea.style.left = '-9999px'
      textarea.style.top = '0'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.focus()
      textarea.select()
      textarea.setSelectionRange(0, text.length)
      const ok = document.execCommand('copy')
      document.body.removeChild(textarea)
      textarea = null
      if (ok) return null
    } catch {
      if (textarea?.parentNode) textarea.parentNode.removeChild(textarea)
    }
  }
  return 'Could not copy to clipboard.'
}

/**
 * Real follow suggestions: actual member profiles, same college first.
 * Excludes the signed-in user. Private profiles are skipped — there is no
 * follow-request flow yet, so suggesting a locked account would mislead.
 */
export async function fetchFollowSuggestions(
  excludeUserId: string,
  collegeId?: string | null,
  limit = 3,
): Promise<FollowSuggestion[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const client = supabase
  type Row = { id: string; username: string | null; display_name: string | null; avatar_url: string | null }
  const load = async (sameCollege: boolean): Promise<Row[]> => {
    let query = client
      .from('profiles')
      .select('id, username, display_name, avatar_url')
      .eq('is_private', false)
      .eq('role', 'member') // 0043: staff never appear as follow suggestions
      .not('username', 'is', null)
      .neq('id', excludeUserId)
      .limit(24)
    if (sameCollege && collegeId) query = query.eq('college_id', collegeId)
    const { data, error } = await query
    if (error) throw new Error(friendlyMessage(error))
    return (data ?? []) as Row[]
  }

  // same-college classmates first, then anyone public to fill the panel
  let rows = await load(true)
  if (rows.length < limit) {
    const seen = new Set(rows.map(row => row.username))
    rows = [...rows, ...(await load(false)).filter(row => !seen.has(row.username))]
  }
  // shuffle so the panel varies between loads but still shows real members
  return rows
    .map(row => ({ row, k: Math.random() }))
    .sort((a, b) => a.k - b.k)
    .slice(0, limit)
    .map(({ row }) => ({
      id: row.id,
      username: row.username ?? '',
      name: row.display_name?.trim() || `@${row.username ?? 'student'}`,
      // the member's photo when they uploaded one — every surface that shows a
      // suggestion falls back to initials itself, never to a broken image
      avatarUrl: row.avatar_url ?? null,
    }))
    .filter(s => s.username)
}

function reelsKey(limit: number, offset = 0): string {
  return `reels:public:${limit}:${offset}`
}

/**
 * Load one page of Reel posts for the Discover page. Uses keyset cursor pagination
 * (`list_public_reels_cursor`) when enabled & deployed, falling back cleanly
 * to `list_public_reels`. Page 0 is persisted so opening Discover paints immediately.
 */
export async function fetchReels(limit = 8, offset = 0, cursor?: FeedCursor | null): Promise<CampusPost[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const clampedLimit = Math.min(Math.max(limit, 1), 50)
  const clampedOffset = Math.max(offset, 0)

  let rows: FeedRow[] | null = null
  if (reelsCursorRpcAvailable && (cursor || clampedOffset === 0)) {
    const { data, error } = await supabase.rpc('list_public_reels_cursor', {
      p_limit: clampedLimit,
      p_before_created_at: cursor?.createdAt ?? null,
      p_before_id: cursor?.id ?? null,
    })
    if (!error) {
      rows = (data ?? []) as FeedRow[]
    } else if (!isMissingRpcError(error)) {
      throw new Error(friendlyMessage(error))
    } else {
      reelsCursorRpcAvailable = false
    }
  }

  if (rows === null) {
    const { data, error } = await supabase.rpc('list_public_reels', {
      p_limit: clampedLimit,
      p_offset: clampedOffset,
    })
    if (error) throw new Error(friendlyMessage(error))
    rows = (data ?? []) as FeedRow[]
  }

  const posts = rows.map(row => mapFeedRow(row))
  if (clampedOffset === 0 && !cursor) {
    void clientCache.set(reelsKey(clampedLimit, 0), posts, cacheScope)
  }
  return posts
}

/** Synchronous memory read of page-0 Reels for zero-spinner tab switching. */
export function peekCachedReels(limit = 8): CampusPost[] | null {
  return clientCache.peek<CampusPost[]>(reelsKey(limit, 0), cacheScope)?.value ?? null
}

/** Durable disk read of page-0 Reels — survives cold app restart. */
export async function readCachedReels(limit = 8): Promise<CampusPost[]> {
  const hit = await clientCache.get<CampusPost[]>(reelsKey(limit, 0), cacheScope)
  return hit?.value ?? []
}

/** Best-effort idle warmup of page-0 Reels metadata for instant Discover open. */
export async function prefetchReelsPage(limit = 8): Promise<CampusPost[]> {
  try {
    return await fetchReels(limit, 0)
  } catch {
    return peekCachedReels(limit) ?? []
  }
}

export type CreatePostInput = {
  userId: string
  body: string
  kind: PostKind
  isAnonymous: boolean
  collegeId: string | null
  collegeShort: string
  authorName: string
  authorUsername: string
  authorAvatar?: string | null
  mediaUrls?: string[] | null
  /** 0016: when set, the post belongs to a community (RLS checks membership) */
  communityId?: string | null
  /**
   * Client-generated id for exactly-once publishing: a retry of the same
   * draft (double tap, timeout recovery, app reload mid-outage) reuses the
   * SAME id, so the database PK rejects the duplicate and the existing row
   * is returned instead of a second post.
   */
  postId?: string
  /** 0049 who can see the post: 'college' = only the author's own college
   *  (plus staff); 'public' = everyone. Server-side RLS/RPCs enforce it —
   *  the client merely declares intent. */
  audience?: 'public' | 'college'
  /** 0080 poster image URL (primarily for hybrid B2/Supabase videos). */
  thumbnailUrl?: string | null
  /** 0080 media backend backing `mediaUrls`. */
  storageProvider?: StorageProvider
}

/** A valid UUIDv4 usable as posts.id, even when crypto.randomUUID is absent. */
export function newPostId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch { /* fall through to the manual generator */ }
  const hex = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('')
  return `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`
}

/** Best-effort storage cleanup for uploads that never reached a post. Never throws. */
export async function removeUploadedFiles(publicUrls: string[]): Promise<void> {
  if (!supabase || publicUrls.length === 0) return
  const parsed = publicUrls
    .map(url => /\/storage\/v1\/object\/public\/([^/]+)\/(.+)$/.exec(url))
    .filter(Boolean)
    .map(m => ({ bucket: (m as RegExpExecArray)[1], path: decodeURIComponent((m as RegExpExecArray)[2]) }))
  const byBucket = new Map<string, string[]>()
  for (const { bucket, path } of parsed) byBucket.set(bucket, [...(byBucket.get(bucket) ?? []), path])
  for (const [bucket, paths] of byBucket) {
    try {
      await supabase.storage.from(bucket).remove(paths)
    } catch { /* orphaned file, harmless — never block a publish over cleanup */ }
  }
}

/**
 * Insert a post and return it in the feed shape. Confessions stay attributed
 * in the database (RLS requires a real author) but list_public_posts() hides
 * the author fields for is_anonymous rows, so the feed still shows "Anonymous".
 *
 * The RETURNING select must NOT request author_id: anonymous authorship is
 * enforced at the table layer (0046 revokes direct SELECT on posts.author_id).
 * For the freshly created row the author is always the caller, so the return
 * value substitutes input.userId instead (nulled for anonymous posts).
 */
export async function createPost(input: CreatePostInput): Promise<CampusPost> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const baseColumns = {
    // exactly-once publishing: the id comes from the caller (persisted with
    // the draft), so a retried attempt cannot create a second post
    id: input.postId ?? newPostId(),
    author_id: input.userId,
    college_id: input.collegeId,
    body: input.body,
    kind: input.kind,
    is_anonymous: input.isAnonymous,
    is_published: true,
    media_urls: input.mediaUrls ?? [],
    ...(input.communityId ? { community_id: input.communityId } : {}),
  }
  // 0049 & 0080: server-side visibility + hybrid storage columns.
  // Pre-0080 databases don't have storage_provider/thumbnail_url yet, and
  // pre-0049 databases don't have audience yet — strip missing columns cleanly
  // rather than blocking publishing.
  let audienceEnforced = false
  let data: unknown = null
  let pubError: { code?: string; message?: unknown } | null = null
  const postError = (error: { code?: string; message?: unknown }): Error =>
    (error as { code?: string }).code === 'PGRST116'
      ? new Error('CAMPUS could not publish that post. Check your connection and try again — your draft is kept.')
      : new Error(friendlyMessage(error))
  const isMissingColError = (err: { code?: string; message?: unknown } | null, pattern: RegExp): boolean => {
    if (!err) return false
    return err.code === '42703'
      || err.code === 'PGRST204'
      || pattern.test(String(err.message ?? ''))
      || (err.code === '42501' && /permission denied/i.test(String(err.message ?? '')))
  }

  const withHybridCols = {
    ...(input.thumbnailUrl ? { thumbnail_url: input.thumbnailUrl } : {}),
    ...(input.storageProvider ? { storage_provider: input.storageProvider } : {}),
  }
  const hybridSelect = 'id, college_id, body, kind, media_urls, is_anonymous, is_published, created_at, audience, thumbnail_url, storage_provider'
  const audienceSelect = 'id, college_id, body, kind, media_urls, is_anonymous, is_published, created_at, audience'
  const legacySelect = 'id, college_id, body, kind, media_urls, is_anonymous, is_published, created_at'

  {
    const attempt = await supabase
      .from('posts')
      .insert({
        ...baseColumns,
        ...(input.audience === 'college' ? { audience: 'college' } : {}),
        ...withHybridCols,
      })
      .select(hybridSelect)
      .single()
    data = attempt.data
    pubError = attempt.error ? (attempt.error as { code?: string; message?: unknown }) : null
    if (!pubError) audienceEnforced = input.audience === 'college'
  }
  if (pubError && isMissingColError(pubError, /thumbnail_url|storage_provider/i)) {
    const retry0049 = await supabase
      .from('posts')
      .insert({
        ...baseColumns,
        ...(input.audience === 'college' ? { audience: 'college' } : {}),
      })
      .select(audienceSelect)
      .single()
    data = retry0049.data
    pubError = retry0049.error ? (retry0049.error as { code?: string; message?: unknown }) : null
    if (!pubError) audienceEnforced = input.audience === 'college'
  }
  if (pubError && isMissingColError(pubError, /audience/i)) {
    audienceEnforced = false
    const retryLegacy = await supabase
      .from('posts')
      .insert(baseColumns)
      .select(legacySelect)
      .single()
    data = retryLegacy.data
    pubError = retryLegacy.error ? (retryLegacy.error as { code?: string; message?: unknown }) : null
  }
  let row = data as unknown as {
    id: string
    body: string
    kind: string
    is_anonymous: boolean
    media_urls: string[] | null
    created_at: string
    edited_at: string | null
    thumbnail_url?: string | null
    storage_provider?: string | null
  } | null
  if (pubError) {
    // Duplicate key = a previous attempt of THIS draft already published the
    // post (timeout recovery, double tap, reload mid-outage). Reuse that row.
    const dup = pubError.code === '23505' && input.postId
    if (!dup) {
      // PGRST116 here = the insert was filtered out (RLS check failed) —
      // nothing was published; say that instead of a generic postgrest line
      throw postError(pubError)
    }
    let reuse = await supabase
      .from('posts')
      .select(hybridSelect)
      .eq('id', input.postId!)
      .maybeSingle()
    if (reuse.error && isMissingColError(reuse.error as { code?: string; message?: unknown }, /thumbnail_url|storage_provider/i)) {
      reuse = await supabase
        .from('posts')
        .select(audienceSelect)
        .eq('id', input.postId!)
        .maybeSingle()
    }
    if (reuse.error && isMissingColError(reuse.error as { code?: string; message?: unknown }, /audience/i)) {
      reuse = await supabase
        .from('posts')
        .select(legacySelect)
        .eq('id', input.postId!)
        .maybeSingle()
    }
    if (!reuse.error && reuse.data) row = reuse.data as unknown as typeof row
    else throw new Error(friendlyMessage(pubError))
  }
  // An RLS-violating insert succeeds with zero returned rows — that is a
  // silent failure, never pretend it posted (draft must stay editable).
  if (!row) throw new Error('CAMPUS could not publish that post. Check your connection and try again — your draft is kept.')
  const name = input.isAnonymous ? 'Anonymous' : input.authorName || 'Student'
  const username = input.isAnonymous ? '' : input.authorUsername
  const kind: PostKind = row.kind === 'confession' || row.kind === 'poll' || row.kind === 'reel' ? row.kind : 'post'
  const created: CampusPost = {
    id: row.id,
    author: name,
    handle: username ? `@${username}` : '',
    initials: input.isAnonymous ? '' : initialsFor(name, username),
    authorAvatar: input.isAnonymous ? null : (input.authorAvatar ?? null),
    college: input.isAnonymous ? '' : input.collegeShort,
    time: 'just now',
    body: row.body ?? '',
    likes: 0,
    comments: 0,
    reposts: 0,
    audience: audienceEnforced ? 'college' : 'public',
    kind,
    media: row.media_urls ?? [],
    thumbnailUrl: row.thumbnail_url ?? input.thumbnailUrl ?? null,
    storageProvider: row.storage_provider === 'imagekit' || row.storage_provider === 'b2'
      ? row.storage_provider
      : (input.storageProvider ?? 'supabase'),
    authorId: input.isAnonymous ? null : input.userId,
    editedAt: null,
    trending: false,
    anonymous: input.isAnonymous,
    liked: false,
    saved: false,
    reposted: false,
    tag: input.isAnonymous ? input.collegeShort : '',
  }
  // A public post joins the cached feed immediately; a college-only one stays
  // out of it, because that cache is the public feed's page.
  if (!audienceEnforced) prependCachedPost(created)
  return created
}

/* -------------------------------------------------------------------------- */
/* Polls (migration 0028)                                                      */
/* -------------------------------------------------------------------------- */

import type { PollState } from '../types'

type PollStateRow = {
  post_id: string
  multiple_choice: boolean
  closes_at: string | null
  is_open: boolean
  total_votes: number | string
  options: { id: string; label: string; position: number; votes: number | string; mine: boolean }[]
}

function mapPollRow(row: PollStateRow, fallbackId?: string): PollState {
  return {
    postId: row?.post_id ?? fallbackId ?? '',
    multipleChoice: Boolean(row?.multiple_choice),
    closesAt: row?.closes_at ?? null,
    isOpen: Boolean(row?.is_open),
    totalVotes: Number(row?.total_votes ?? 0),
    options: (row?.options ?? []).map(option => ({
      id: String(option.id),
      label: String(option.label ?? ''),
      position: Number(option.position ?? 0),
      votes: Number(option.votes ?? 0),
      mine: Boolean(option.mine),
    })),
  }
}

/** PGRST202/“Could not find the function” means migration 0028 has not been
 *  applied — say exactly that instead of a generic failure. */
function pollBackedMessage(error: unknown): string {
  const raw = String((error as { message?: string } | null)?.message ?? '')
  if (/Could not find the function|schema cache|PGRST202|PGRST20[45]/i.test(raw)) {
    return 'Polls are not enabled on the server yet. Apply supabase/migrations/0028_polls.sql in the Supabase SQL editor.'
  }
  return friendlyMessage(error)
}

/**
 * Authoritative snapshot for a batch of posts (one call per feed page).
 * `{ id: state }`; posts outside the batch simply stay absent. A returned
 * state is NEVER fabricated client-side — totals always come from the DB.
 */
export async function fetchPollStates(postIds: string[]): Promise<Record<string, PollState>> {
  if (!supabase || postIds.length === 0) return {}
  const { data, error } = await supabase.rpc('poll_states', { p_ids: postIds })
  if (error) throw new Error(pollBackedMessage(error))
  const out: Record<string, PollState> = {}
  for (const row of (data ?? []) as PollStateRow[]) out[row.post_id] = mapPollRow(row)
  return out
}

/**
 * Replace the caller's selections on one poll and return the fresh state.
 * The client sends only option ids — everything else is re-validated by the
 * RPC (expiry, option ownership, single-choice restriction).
 */
export async function castPollVote(postId: string, optionIds: string[]): Promise<PollState> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('cast_poll_vote', {
    p_post_id: postId,
    p_option_ids: optionIds,
  })
  if (error) throw new Error(pollBackedMessage(error))
  const rows = (data ?? []) as PollStateRow[]
  if (!rows.length) throw new Error('Your vote could not be recorded — try again.')
  return mapPollRow(rows[0], postId)
}

export type CreatePollInput = CreatePostInput & {
  options: string[]
  multipleChoice: boolean
  closeDays: number
}

/**
 * Publish a poll (post + options + settings in one server transaction).
 * Returns the post in feed shape; the poll block itself stays undefined
 * until the caller hydrates its real state — nothing is invented here.
 */
export async function createPoll(input: CreatePollInput): Promise<CampusPost> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  // 0049: create_poll gained the trailing p_audience arg. Pre-0049 servers
  // reject the unknown named arg (42883) — retry once the old signature.
  const attempt = await supabase.rpc('create_poll', {
    p_body: input.body,
    p_options: input.options,
    p_multiple_choice: input.multipleChoice,
    p_close_days: input.closeDays,
    // the RPC falls back to 'public' when the caller has no college
    ...(input.audience === 'college' ? { p_audience: 'college' } : {}),
  })
  let { data, error } = attempt
  if (error && (/p_audience/i.test(String((error as { message?: unknown }).message)) || (error as { code?: string }).code === '42883')) {
    const legacy = await supabase.rpc('create_poll', {
      p_body: input.body,
      p_options: input.options,
      p_multiple_choice: input.multipleChoice,
      p_close_days: input.closeDays,
    })
    data = legacy.data
    error = legacy.error
  }
  if (error) throw new Error(pollBackedMessage(error))
  const row = ((data ?? []) as { id: string; created_at: string }[])[0]
  if (!row?.id) throw new Error('The poll server did not return a post id — try again.')
  const name = input.authorName || 'Student'
  const username = input.authorUsername
  const created: CampusPost = {
    id: row.id,
    author: name,
    handle: username ? `@${username}` : '',
    initials: initialsFor(name, username),
    college: input.collegeShort,
    time: 'just now',
    body: input.body.trim(),
    likes: 0,
    comments: 0,
    reposts: 0,
    kind: 'poll',
    media: [],
    authorId: input.userId,
    editedAt: null,
    trending: false,
    anonymous: false,
    liked: false,
    saved: false,
    reposted: false,
    tag: '',
    poll: undefined,
    audience: input.audience === 'college' ? 'college' : 'public',
  }
  if (created.audience !== 'college') prependCachedPost(created)
  return created
}

/** hydrate + merge a poll map into posts; failed lookups mark `poll: null` */
export async function pollStatesFor(posts: CampusPost[]): Promise<Record<string, PollState | null>> {
  const ids = Array.from(new Set(posts.filter(p => p.kind === 'poll').map(p => p.id)))
  if (!ids.length) return {}
  try {
    return await fetchPollStates(ids)
  } catch {
    const failed: Record<string, PollState | null> = {}
    for (const id of ids) failed[id] = null
    return failed
  }
}

/* -------------------------------------------------------------------------- */
/* Confessions page (migration 0028)                                           */
/* -------------------------------------------------------------------------- */

export type ConfessionSort = 'latest' | 'trending'

/**
 * One page of the dedicated confessions feed. Returns only eligible
 * confession posts; the RPC keeps author fields NULL for anonymous rows,
 * so real identities can never cross this boundary.
 */
export async function fetchConfessions(options: {
  sort: ConfessionSort
  collegeId?: string | null
  limit?: number
  offset?: number
}): Promise<{ posts: CampusPost[]; total: number }> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 50)
  const offset = Math.max(options.offset ?? 0, 0)
  const { data, error } = await supabase.rpc('list_confessions', {
    p_sort: options.sort,
    p_college_id: options.collegeId ?? null,
    p_limit: limit,
    p_offset: offset,
  })
  if (error) {
    const raw = String((error as { message?: string } | null)?.message ?? '')
    if (/Could not find the function|schema cache|PGRST202|PGRST20[45]/i.test(raw)) {
      throw new Error('The confessions feed is not enabled on the server yet. Apply supabase/migrations/0028_polls.sql in the Supabase SQL editor.')
    }
    throw new Error(friendlyMessage(error))
  }
  type ConfessionRow = FeedRow & { total_count: number | string }
  const rows = (data ?? []) as ConfessionRow[]
  const total = rows.length ? Number(rows[0].total_count ?? 0) : 0
  return { posts: rows.map(row => mapFeedRow(row)), total }
}

/**
 * Like / unlike a post. post_likes uses a composite key (user_id, post_id), so
 * the like side is an upsert — a re-press can never create a duplicate.
 */
export async function toggleLike(postId: string, userId: string, liked: boolean): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  if (liked) {
    const { error } = await supabase.from('post_likes').upsert({ user_id: userId, post_id: postId })
    if (error) throw new Error(friendlyMessage(error))
  } else {
    const { error } = await supabase.from('post_likes').delete().eq('user_id', userId).eq('post_id', postId)
    if (error) throw new Error(friendlyMessage(error))
  }
  // The server accepted the change; mirror it into the cached feed so the next
  // cold start does not show the old heart.
  patchCachedPost(postId, { liked })
}

/* -------------------------------------------------------------------------- */
/* Post media (images + reels)                                                 */
/* -------------------------------------------------------------------------- */
export const MAX_MEDIA_BYTES = 25 * 1024 * 1024

/* -------------------------------------------------------------------------- */
/* Comments (migration 0005)                                                   */
/* -------------------------------------------------------------------------- */

export type CampusComment = {
  id: string
  parentId: string | null
  pinnedAt: string | null
  body: string
  time: string
  editedAt: string | null
  authorId: string
  author: string
  handle: string
  initials: string
  authorAvatar: string | null
  authorVerified: boolean
  likes: number
  likedByMe: boolean
}

type CommentRow = {
  id: string
  post_id: string
  parent_id: string | null
  body: string
  created_at: string
  edited_at: string | null
  pinned_at: string | null
  author_id: string
  author_display_name: string | null
  author_username: string | null
  author_avatar_url: string | null
  author_is_verified?: boolean | null
  like_count?: number | string | null
  liked_by_me?: boolean | null
}

function mapComment(row: CommentRow): CampusComment {
  const name = row.author_display_name || 'Student'
  const username = row.author_username
  return {
    id: row.id,
    parentId: row.parent_id,
    pinnedAt: row.pinned_at,
    body: row.body,
    time: relativeTime(row.created_at),
    editedAt: row.edited_at,
    authorId: row.author_id,
    author: name,
    handle: username ? `@${username}` : '',
    initials: initialsFor(name, username ?? ''),
    authorAvatar: row.author_avatar_url ?? null,
    authorVerified: Boolean(row.author_is_verified),
    likes: Number(row.like_count ?? 0),
    likedByMe: Boolean(row.liked_by_me),
  }
}

/** Load one post's comment thread, oldest first, via list_post_comments(). */
export async function fetchComments(postId: string): Promise<CampusComment[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_post_comments', { p_post_id: postId })
  if (error) throw new Error(friendlyMessage(error))
  const rows = (data ?? []) as CommentRow[]
  return rows.map(row => mapComment(row))
}

/**
 * Add a comment (or a one-level reply when `parentId` is given) as the
 * signed-in member and return the fresh row. Authorship is enforced by RLS
 * (author_id = auth.uid()); reply depth by the 0011 trigger.
 */
export async function addComment(
  postId: string,
  userId: string,
  body: string,
  authorName: string,
  authorUsername: string,
  parentId?: string | null,
  authorAvatar?: string | null,
): Promise<CampusComment> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase
    .from('post_comments')
    .insert({ post_id: postId, author_id: userId, body, parent_id: parentId ?? null })
    .select('id, post_id, body, created_at, edited_at, author_id')
    .single()
  if (error) throw new Error(friendlyMessage(error))
  if (!data) throw new Error('CAMPUS could not post that comment. Please sign in and try again.')
  const row = data as unknown as {
    id: string
    body: string
    created_at: string
    edited_at: string | null
    author_id: string | null
  }
  return {
    id: row.id,
    parentId: parentId ?? null,
    pinnedAt: null,
    body: row.body,
    time: relativeTime(row.created_at),
    editedAt: row.edited_at,
    authorId: row.author_id ?? userId,
    author: authorName || 'Student',
    handle: authorUsername ? `@${authorUsername}` : '',
    initials: initialsFor(authorName || 'Student', authorUsername),
    authorAvatar: authorAvatar ?? null,
    authorVerified: false,
    likes: 0,
    likedByMe: false,
  }
}

/** Toggle your like on a comment. The count on screen follows the database. */
export async function toggleCommentLike(commentId: string, userId: string, liked: boolean): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  if (liked) {
    const { error } = await supabase.from('comment_likes').insert({ comment_id: commentId, user_id: userId })
    if (error && !/duplicate key|23505/i.test(error.message ?? '')) throw new Error(friendlyMessage(error))
  } else {
    const { error } = await supabase
      .from('comment_likes')
      .delete()
      .eq('comment_id', commentId)
      .eq('user_id', userId)
    if (error) throw new Error(friendlyMessage(error))
  }
}

/** Pin (or unpin) one comment to the top of the thread — post author or admin. */
export async function setCommentPinned(commentId: string, pinned: boolean): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('set_comment_pinned', { p_comment: commentId, p_pinned: pinned })
  if (error) throw new Error(friendlyMessage(error))
}

/** Edit your own comment; stamps edited_at like posts do. */
export async function updateComment(commentId: string, body: string): Promise<string | null> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase
    .from('post_comments')
    .update({ body, edited_at: new Date().toISOString() })
    .eq('id', commentId)
    .select('id, edited_at')
    .single()
  if (error) throw new Error(friendlyMessage(error))
  if (!data) throw new Error('CAMPUS could not save that edit. You can only edit your own comments.')
  return data.edited_at ?? null
}

/** Delete your own comment. RLS makes it a no-op for anyone else's. */
export async function deleteComment(commentId: string): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase
    .from('post_comments')
    .delete()
    .eq('id', commentId)
    .select('id')
  if (error) throw new Error(friendlyMessage(error))
  if (!data || data.length === 0) {
    throw new Error('CAMPUS could not delete that comment. You can only delete your own comments.')
  }
}

/** Validate a picked image or video for a post/reel. Returns an error message or null. */
export function validateMediaFile(file: File, kind: 'image' | 'video'): string | null {
  if (kind === 'image' && !file.type.startsWith('image/')) return 'Attach an image file (JPG, PNG or WebP).'
  if (kind === 'video' && !file.type.startsWith('video/')) return 'Attach a video file (MP4 or WebM) to post a reel.'
  if (file.size > MAX_MEDIA_BYTES) return 'That file is over 25 MB. Please pick a smaller one.'
  return null
}

/**
 * Upload a post image or reel video to the 'media' bucket (migration 0002)
 * and return its public URL. Images are resized + WebP-encoded first (best
 * effort — the original uploads when compression cannot help); videos pass
 * through untouched (reels arrive pre-compressed from the composer).
 */
export async function uploadMedia(
  userId: string,
  file: File,
  options: {
    maxEdge?: number
    audience?: 'public' | 'college'
    signal?: AbortSignal
    onProgress?: (percent: number) => void
  } = {},
): Promise<string> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  if (isHybridMediaEnabled()) {
    const res = await uploadPostMedia(userId, file, {
      audience: options.audience ?? 'public',
      maxEdge: options.maxEdge,
      signal: options.signal,
      onProgress: options.onProgress,
      skipVideoCompress: true,
    })
    return res.url
  }
  const payload = file.type.startsWith('image/')
    ? await compressImage(file, { maxEdge: options.maxEdge ?? 1600 })
    : file
  const extension = (payload.name.split('.').pop() ?? 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg'
  const path = `${userId}/${Date.now()}.${extension}`
  const { error } = await supabase.storage.from('media').upload(path, payload, { cacheControl: '3600', upsert: false })
  if (error) throw new Error(friendlyMessage(error))
  const { data } = supabase.storage.from('media').getPublicUrl(path)
  return data.publicUrl
}

/* -------------------------------------------------------------------------- */
/* Post CRUD (edit + delete own posts)                                         */
/* -------------------------------------------------------------------------- */

/**
 * Save an edited post body and stamp edited_at (migration 0003). Confessions
 * cannot be edited (RLS blocks it — anonymity must not be reversible), which
 * surfaces as an honest error here.
 */
export async function updatePost(
  postId: string,
  body: string,
  options: { stampEdited?: boolean } = {},
): Promise<string | null> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const patch: Record<string, unknown> = { body }
  if (options.stampEdited !== false) patch.edited_at = new Date().toISOString()
  const { data, error } = await supabase
    .from('posts')
    .update(patch)
    .eq('id', postId)
    .select('id, edited_at')
    .single()
  if (error) throw new Error(friendlyMessage(error))
  if (!data) throw new Error('CAMPUS could not save your edit. You can only edit your own posts.')
  // Edited bodies must not survive in a cached page or profile grid.
  patchCachedPost(postId, { body, editedAt: data.edited_at ?? null })
  invalidateProfilePostCaches()
  return data.edited_at ?? null
}

/**
 * Delete the author's own post. Likes and comments are cleaned up by the
 * database trigger from migration 0003.
 */
export async function deletePost(postId: string): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase
    .from('posts')
    .delete()
    .eq('id', postId)
    .select('id')
  if (error) throw new Error(friendlyMessage(error))
  if (!data || data.length === 0) {
    throw new Error('CAMPUS could not delete that post. You can only delete your own posts.')
  }
  // Gone from the server means gone from the device too: a deleted post must
  // never be painted from cache, on this launch or the next one.
  removeCachedPost(postId)
  invalidateProfilePostCaches()
}

/* -------------------------------------------------------------------------- */
/* Leaderboard (migration 0027)                                                */
/* -------------------------------------------------------------------------- */

export type LeaderboardCategory = 'overall' | 'college' | 'group' | 'campus' | 'community' | 'creators' | 'events'
export type LeaderboardPeriod = 'week' | 'month' | 'all'

export type LeaderboardEntry = {
  userId: string
  displayName: string
  username: string | null
  avatarUrl: string | null
  isVerified: boolean
  collegeShortName: string | null
  points: number
  /** rank() over score — ties share the same rank */
  competitionRank: number
  /** stable display order (score desc, last earned asc, user id asc) */
  position: number
  lastEarnedAt: string | null
  /** position in the closed previous period (week/month only) */
  previousPosition: number | null
  /** negative = moved up, positive = moved down, 0 = same, null = new */
  movement: number | null
}

export type MyLeaderboardStanding = {
  status: 'ok' | 'no_college' | 'signed_out'
  points: number
  competitionRank: number | null
  position: number | null
  totalRanked: number
}

export type LeaderboardAchievement = {
  key: string
  label: string
  description: string
  earned: boolean
  progress: number
  target: number
}

export type LeaderboardRule = {
  activityType: string
  label: string
  points: number
  dailyCap: number
  enabled: boolean
}

type RawLeaderboardRow = {
  user_id: string
  display_name: string
  username: string | null
  avatar_url: string | null
  is_verified: boolean
  college_short_name: string | null
  points: number | string | null
  competition_rank: number | string | null
  display_position: number | string | null
  last_earned_at: string | null
  previous_position: number | string | null
  movement: number | null
}

function toInt(value: unknown): number {
  if (value === null || value === undefined || value === '') return 0
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value), 10)
  return Number.isFinite(parsed) ? parsed : 0
}

function toIntOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value), 10)
  return Number.isFinite(parsed) ? parsed : null
}

/** One ranked page of a category/period board. The list is a real server
 *  aggregation (security-definer SQL in migration 0027) — the browser never
 *  computes scores. Anonymous visitors get the public boards; the college
 *  board resolves the caller's own college server-side. */
export async function fetchLeaderboard(
  category: LeaderboardCategory,
  period: LeaderboardPeriod,
  offset = 0,
  limit = 50,
): Promise<LeaderboardEntry[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_leaderboard', {
    p_category: category, p_period: period, p_limit: limit, p_offset: offset,
  })
  if (error) throw new Error(friendlyMessage(error))
  return (data ?? []).map((row: RawLeaderboardRow) => ({
    userId: row.user_id,
    displayName: row.display_name,
    username: row.username,
    avatarUrl: row.avatar_url,
    isVerified: row.is_verified,
    collegeShortName: row.college_short_name,
    points: toInt(row.points ?? 0),
    competitionRank: toInt(row.competition_rank ?? 0),
    position: toInt(row.display_position ?? 0),
    lastEarnedAt: row.last_earned_at,
    previousPosition: toIntOrNull(row.previous_position),
    movement: row.movement === null ? null : toInt(row.movement),
  }))
}

/** The signed-in member's own standing in a category/period. Distinguishes
 *  honestly between "ranked", "not ranked yet", and "no college selected". */
export async function fetchMyStanding(
  category: LeaderboardCategory,
  period: LeaderboardPeriod,
): Promise<MyLeaderboardStanding> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('leaderboard_me', {
    p_category: category, p_period: period,
  })
  if (error) throw new Error(friendlyMessage(error))
  const row = (data ?? [])[0]
  if (!row) return { status: 'ok', points: 0, competitionRank: null, position: null, totalRanked: 0 }
  return {
    status: (row.status as MyLeaderboardStanding['status']) ?? 'ok',
    points: toInt(row.points ?? 0),
    competitionRank: toIntOrNull(row.competition_rank),
    position: toIntOrNull(row.display_position),
    totalRanked: toInt(row.total_ranked ?? 0),
  }
}

/** Milestones for the signed-in member; computed server-side from real
 *  ledger history on every call, so they cannot be forged or re-granted. */
export async function fetchMyAchievements(): Promise<LeaderboardAchievement[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('list_my_achievements')
  if (error) throw new Error(friendlyMessage(error))
  return (data ?? []).map((row: Record<string, unknown>) => ({
    key: String(row.key ?? ''),
    label: String(row.label ?? ''),
    description: String(row.description ?? ''),
    earned: Boolean(row.earned),
    progress: toInt(row.progress ?? 0),
    target: toInt(row.target ?? 0),
  }))
}

/** The live scoring weights (from leaderboard_weights) for the "How points
 *  work" disclosure, so the stated rules always match what is enforced. */
export async function fetchLeaderboardRules(): Promise<LeaderboardRule[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('leaderboard_rules')
  if (error) throw new Error(friendlyMessage(error))
  return (data ?? []).map((row: Record<string, unknown>) => ({
    activityType: String(row.activity_type ?? ''),
    label: String(row.label ?? ''),
    points: toInt(row.points ?? 0),
    dailyCap: toInt(row.daily_cap ?? 0),
    enabled: Boolean(row.enabled),
  }))
}

/* ============================================================================ */
/* Notifications: center data, preferences, web-push subscriptions (0029)        */
/* ============================================================================ */

export type NotificationActor = {
  id: string
  username: string | null
  name: string | null
  avatar: string | null
}

export type NotificationItem = {
  id: string
  type: string
  entityType: string | null
  entityId: string | null
  metadata: Record<string, unknown>
  readAt: string | null
  createdAt: string
  slug: string | null
  title: string | null
  actor: NotificationActor | null
}

export type NotificationFilter =
  | 'all' | 'unread' | 'mention' | 'message' | 'community' | 'follow' | 'event'

/**
 * One paged, filtered read of the signed-in member's own notifications
 * via the definer RPC (recipient-scoped server-side; the client never
 * sees anybody else's rows even transiently).
 */
export async function fetchNotifications(
  filter: NotificationFilter = 'all',
  limit = 30,
  offset = 0,
): Promise<NotificationItem[]> {
  if (!supabase) return []
  const { data, error } = await supabase.rpc('list_notifications', {
    p_filter: filter,
    p_limit: Math.min(Math.max(limit, 1), 50),
    p_offset: Math.max(offset, 0),
  })
  if (error) throw new Error(friendlyMessage(error))
  const rawList: unknown[] = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as Record<string, unknown>).notifications)
      ? ((data as Record<string, unknown>).notifications as unknown[])
      : []
  const out: NotificationItem[] = []
  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const row = entry as Record<string, unknown>
    const id = typeof row.id === 'string' ? row.id : String(row.id ?? '')
    if (!id) continue
    const rawActor = row.actor
    const actorObj = rawActor && typeof rawActor === 'object' && !Array.isArray(rawActor)
      ? (rawActor as Record<string, unknown>)
      : null
    const rawMeta = row.metadata
    const metadata = rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)
      ? (rawMeta as Record<string, unknown>)
      : {}
    out.push({
      id,
      type: String(row.type ?? ''),
      entityType: typeof row.entity_type === 'string' ? row.entity_type : null,
      entityId: typeof row.entity_id === 'string' ? row.entity_id : null,
      metadata,
      readAt: typeof row.read_at === 'string' ? row.read_at : null,
      createdAt: String(row.created_at ?? ''),
      slug: typeof row.slug === 'string' ? row.slug : null,
      title: typeof row.title === 'string' ? row.title : null,
      actor: actorObj
        ? {
            id: String(actorObj.id ?? ''),
            username: typeof actorObj.username === 'string' ? actorObj.username : null,
            name: typeof actorObj.name === 'string' ? actorObj.name : null,
            avatar: typeof actorObj.avatar === 'string' ? actorObj.avatar : null,
          }
        : null,
    })
  }
  return out
}

/** Mark specific rows read (recipient-scoped updates, enforced by RLS). */
export async function markNotificationsRead(ids: string[]): Promise<void> {
  if (!supabase || ids.length === 0) return
  const { error } = await supabase
    .from('notifications')
    .update({ read_at: new Date().toISOString() })
    .in('id', ids)
    .is('read_at', null)
  if (error) throw new Error(friendlyMessage(error))
}

/** Mark every unread row read (optionally scoped to one filter). */
export async function markAllNotificationsRead(
  filter: NotificationFilter = 'all',
): Promise<void> {
  if (!supabase) return
  let query = supabase
    .from('notifications')
    .update({ read_at: new Date().toISOString() })
    .is('read_at', null)
  if (filter === 'mention') query = query.in('type', ['post_mention', 'chat_mention'])
  else if (filter === 'message') query = query.eq('type', 'chat_message')
  else if (filter === 'community')
    query = query.in('type', [
      'club_join_accepted', 'club_join_rejected', 'club_invitation',
      'club_role_changed', 'club_banned', 'club_removed',
      'club_ownership', 'chat_reply', 'chat_mention',
    ])
  else if (filter === 'follow') query = query.eq('type', 'follow')
  else if (filter === 'event')
    query = query.in('type', ['event_updated', 'event_cancelled', 'event_registered', 'event_promoted'])
  const { error } = await query
  if (error) throw new Error(friendlyMessage(error))
}

/* Realtime: a targeted channel on MY notification rows only. INSERT=+1
   when unread, UPDATE (a read side-effect) settles the badge. The DB
   stays the source of truth; these events only move the UI. */
export function subscribeNotifications(
  myUserId: string,
  onChange: (event: 'insert' | 'update' | 'subscribed') => void,
): () => void {
  if (!supabase) return () => {}
  const client = supabase
  const channel = client
    .channel(`notifications:${myUserId.slice(0, 8)}`)
    .on(
      'postgres_changes',
      {
        event: 'INSERT',
        schema: 'public',
        table: 'notifications',
        filter: `recipient_id=eq.${myUserId}`,
      },
      () => onChange('insert'),
    )
    .on(
      'postgres_changes',
      {
        event: 'UPDATE',
        schema: 'public',
        table: 'notifications',
        filter: `recipient_id=eq.${myUserId}`,
      },
      () => onChange('update'),
    )
    .subscribe(status => {
      if (status === 'SUBSCRIBED') onChange('subscribed')
    })
  return () => {
    void client.removeChannel(channel)
  }
}

/* -------------------------------------------------------------------------- */
/* Preferences                                                                */
/* -------------------------------------------------------------------------- */

export type NotificationPrefs = {
  likeInapp: boolean
  likePush: boolean
  commentInapp: boolean
  commentPush: boolean
  followInapp: boolean
  followPush: boolean
  mentionInapp: boolean
  mentionPush: boolean
  messageInapp: boolean
  messagePush: boolean
  communityInapp: boolean
  communityPush: boolean
  eventInapp: boolean
  eventPush: boolean
  marketplaceInapp: boolean
  marketplacePush: boolean
  pulseInapp: boolean
  pulsePush: boolean
  messagePreview: boolean
  quietEnabled: boolean
  quietStart: string
  quietEnd: string
  timezone: string | null
}

type NotifPrefsRow = {
  user_id?: string
  like_inapp?: boolean | null
  like_push?: boolean | null
  comment_inapp?: boolean | null
  comment_push?: boolean | null
  follow_inapp?: boolean | null
  follow_push?: boolean | null
  mention_inapp?: boolean | null
  mention_push?: boolean | null
  message_inapp?: boolean | null
  message_push?: boolean | null
  community_inapp?: boolean | null
  community_push?: boolean | null
  event_inapp?: boolean | null
  event_push?: boolean | null
  marketplace_inapp?: boolean | null
  marketplace_push?: boolean | null
  pulse_inapp?: boolean | null
  pulse_push?: boolean | null
  message_preview?: boolean | null
  quiet_enabled?: boolean | null
  quiet_start?: string | null
  quiet_end?: string | null
  timezone?: string | null
}

function mapNotificationPrefs(row: NotifPrefsRow): NotificationPrefs {
  return {
    likeInapp: Boolean(row.like_inapp ?? true),
    likePush: Boolean(row.like_push ?? false),
    commentInapp: Boolean(row.comment_inapp ?? true),
    commentPush: Boolean(row.comment_push ?? true),
    followInapp: Boolean(row.follow_inapp ?? true),
    followPush: Boolean(row.follow_push ?? true),
    mentionInapp: Boolean(row.mention_inapp ?? true),
    mentionPush: Boolean(row.mention_push ?? true),
    messageInapp: Boolean(row.message_inapp ?? true),
    messagePush: Boolean(row.message_push ?? true),
    communityInapp: Boolean(row.community_inapp ?? true),
    communityPush: Boolean(row.community_push ?? true),
    eventInapp: Boolean(row.event_inapp ?? true),
    eventPush: Boolean(row.event_push ?? true),
    marketplaceInapp: Boolean(row.marketplace_inapp ?? true),
    marketplacePush: Boolean(row.marketplace_push ?? false),
    pulseInapp: Boolean(row.pulse_inapp ?? true),
    pulsePush: Boolean(row.pulse_push ?? true),
    messagePreview: Boolean(row.message_preview ?? true),
    quietEnabled: Boolean(row.quiet_enabled ?? false),
    quietStart: String(row.quiet_start ?? '22:30'),
    quietEnd: String(row.quiet_end ?? '07:30'),
    timezone: (row.timezone as string | null) ?? null,
  }
}

/** Read (creating the row on first use) the member's notification prefs. */
export async function fetchNotificationPrefs(): Promise<NotificationPrefs> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('ensure_notification_prefs')
  if (error) throw new Error(friendlyMessage(error))
  return mapNotificationPrefs((data ?? {}) as NotifPrefsRow)
}

/** Persist a partial update; the RPC validates + downcasts every key.
    `null` is allowed for the timezone field (clears it). */
export async function saveNotificationPrefs(
  update: Partial<Record<string, boolean | string | null>>,
): Promise<NotificationPrefs> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const payload: Record<string, boolean | string | null> = {}
  for (const [key, value] of Object.entries(update)) {
    if (value !== undefined) payload[key] = value
  }
  const { data, error } = await supabase.rpc('update_notification_prefs', {
    p_update: payload,
  })
  if (error) throw new Error(friendlyMessage(error))
  return mapNotificationPrefs((data ?? {}) as NotifPrefsRow)
}

/* -------------------------------------------------------------------------- */
/* Web-push subscriptions (VAPID)                                             */
/* -------------------------------------------------------------------------- */

export type PushSubscriptionRecord = {
  id: string
  endpoint: string
  createdAt: string
}

export async function savePushSubscription(sub: {
  endpoint: string
  p256dh: string
  auth: string
  userAgent?: string | null
}): Promise<string> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('save_push_subscription', {
    p_endpoint: sub.endpoint,
    p_p256dh: sub.p256dh,
    p_auth: sub.auth,
    p_user_agent: sub.userAgent ?? null,
  })
  if (error) throw new Error(friendlyMessage(error))
  return String(data ?? '')
}

export async function removePushSubscription(endpoint: string): Promise<void> {
  if (!supabase) return
  const { error } = await supabase.rpc('remove_push_subscription', {
    p_endpoint: endpoint,
  })
  if (error) throw new Error(friendlyMessage(error))
}

/* Native push device tokens (FCM/APNs via Capacitor — migration 0054) */

export type DeviceTokenRecord = {
  id: string
  token: string
  platform: string
  deviceLabel?: string | null
  createdAt: string
}

export function formatDeviceTokenLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  // Ignore generic WebView UA strings; keep clean native device summaries like "Samsung SM-S918B · Android 14 · v1.0.39"
  if (trimmed.startsWith('Mozilla/')) return null
  return trimmed
}

export async function saveDeviceToken(token: string, platform: 'android' | 'ios', deviceLabel?: string | null): Promise<string> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const metadata = (deviceLabel?.trim() || window.navigator.userAgent).slice(0, 180)
  const { data, error } = await supabase.rpc('save_device_token', {
    p_token: token,
    p_platform: platform,
    p_user_agent: metadata,
  })
  if (error) throw new Error(friendlyMessage(error))
  return String(data ?? '')
}

export async function removeDeviceToken(token: string): Promise<void> {
  if (!supabase) return
  const { error } = await supabase.rpc('remove_device_token', { p_token: token })
  if (error) throw new Error(friendlyMessage(error))
}

export async function fetchDeviceTokens(): Promise<DeviceTokenRecord[]> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from('device_tokens')
    .select('id, token, platform, user_agent, created_at')
    .order('created_at', { ascending: false })
  if (error) throw new Error(friendlyMessage(error))
  return ((data ?? []) as Record<string, unknown>[]).map(row => ({
    id: String(row.id ?? ''),
    token: String(row.token ?? ''),
    platform: String(row.platform ?? ''),
    deviceLabel: formatDeviceTokenLabel(row.user_agent),
    createdAt: String(row.created_at ?? ''),
  }))
}

export async function fetchPushSubscriptions(): Promise<PushSubscriptionRecord[]> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from('push_subscriptions')
    .select('id, endpoint, created_at')
    .order('created_at', { ascending: false })
  if (error) throw new Error(friendlyMessage(error))
  return ((data ?? []) as Record<string, unknown>[]).map(row => ({
    id: String(row.id ?? ''),
    endpoint: String(row.endpoint ?? ''),
    createdAt: String(row.created_at ?? ''),
  }))
}

/* -------------------------------------------------------------------------- */
/* CAMPUS PULSE                                                                */
/* All access rides the server-authoritative RPCs from migration 0048. The     */
/* client never touches pulse tables directly — selection, thresholds and      */
/* aggregates are computed in SQL, so a tampered client learns nothing extra.  */
/* -------------------------------------------------------------------------- */

export type PulseDailyView = {
  instanceId: string
  question: string
  category: string
  options: { emoji: string; label: string }[]
  endsAt: string
  status: string
  myVote: number | null
  responsesTotal: number
  skipsTotal: number
  minSample: number
  /** per-option counts — null until responsesTotal reaches minSample */
  results: Record<string, number> | null
}

export type PulseEnsureResult = {
  state?: 'empty' | 'closed' | 'ok'
  error?: string
  instanceId?: string
  daily?: PulseDailyView | null
}

export type PulseVoteResult = {
  error?: string
  state?: string
  vote?: { just: boolean; already: boolean }
  daily?: PulseDailyView | null
}

export type PulseStatementCard = {
  id: string
  text: string
  slot: number
  /** the user's own reaction (0/1/2) or null when none */
  my: number | null
  counts: number[]
}

export type PulseQuizSummary = {
  id: string
  title: string
  version: number
  category: string
  questions: { id: string; prompt: string; options: { text: string; trait: number }[] }[]
  results: { resultKey: number; label: string; emoji: string; blurb: string }[]
}

export type PulseQuizDistItem = {
  resultKey: number
  label: string
  emoji: string
  count: number
  share: number
}

export type PulseQuizStats = {
  error?: string
  sampleSize: number
  minSample: number
  distribution: PulseQuizDistItem[] | null
}

export type PulseQuizResult = {
  error?: string
  resultKey?: number
  label?: string
  emoji?: string
  blurb?: string
  firstAttempt?: boolean
  pointsAwarded?: number
  sampleSize?: number
  minSample?: number
  distribution?: PulseQuizDistItem[] | null
}

export type PulseEngagement = {
  quizzesCompleted: number
  totalQuizzes: number
  dailyVotes: number
  statementReacts: number
  dailyStreak: number
  pulsePointsWeek: number
  pulsePointsAll: number
  quizPointsReward: number
  dailyPointsReward: number
  reactPointsReward: number
}

export type PulseInsight = {
  key: string
  sample: number
  min: number
  period?: string
  explain?: string
  [k: string]: unknown   // remaining fields are key-specific; formatInsight whitelists them
}

async function pulseRpc<T>(fn: string, params: Record<string, unknown> | undefined): Promise<T> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc(fn, params)
  if (error) throw new Error(friendlyMessage(error))
  return (data ?? null) as T
}

/** Materialize-or-return today's daily question for the caller's campus. */
export function pulseEnsureDaily(): Promise<PulseEnsureResult> {
  return pulseRpc('pulse_ensure_daily', { p_date: null })
}

/** Vote once per day. Duplicate taps keep the FIRST vote (server rule). */
export function pulseVote(instanceId: string, optionIndex: number): Promise<PulseVoteResult> {
  return pulseRpc('pulse_vote', { v_instance: instanceId, p_option: optionIndex })
}

export function pulseSkip(instanceId: string): Promise<{ ok: boolean; error?: string }> {
  return pulseRpc('pulse_skip', { v_instance: instanceId })
}

/** The finite daily statement deck (Am I the Only One?). */
export function pulseStatements(): Promise<{ error?: string; statements: PulseStatementCard[] }> {
  return pulseRpc('pulse_statements', { p_date: null })
}

/** Set or clear (null) the user's statement reaction; returns fresh counts. */
export function pulseReact(statementId: string, reaction: number | null): Promise<
  { error?: string; counts?: number[]; my?: number | null }
> {
  return pulseRpc('pulse_react', { v_statement: statementId, p_reaction: reaction })
}

export function pulseQuizList(): Promise<{ error?: string; quizzes: PulseQuizSummary[] }> {
  return pulseRpc<PulseQuizSummary[] | { error: string }>('pulse_quiz_list', undefined).then(data => {
    if (data && !Array.isArray(data)) return { error: String((data as { error: string }).error ?? ''), quizzes: [] }
    return { quizzes: (data as PulseQuizSummary[]) ?? [] }
  })
}

/** Server re-scores before persisting; the client's count is never trusted. */
export function pulseQuizSubmit(quizId: string, version: number, answers: number[]): Promise<PulseQuizResult> {
  return pulseRpc('pulse_quiz_submit', { v_quiz: quizId, p_version: version, p_answers: answers })
}

/** Privacy-guarded outcome distribution for one quiz (unlocked above minSample). */
export function pulseQuizStats(quizId: string): Promise<PulseQuizStats> {
  return pulseRpc('pulse_quiz_stats', { v_quiz: quizId })
}

/** Caller's Pulse + quiz participation & leaderboard point counters. */
export function pulseMyEngagement(): Promise<PulseEngagement> {
  return pulseRpc('pulse_my_engagement', undefined)
}

export type PulseInsightsResult = { error?: string; state?: string; insights: PulseInsight[] }

export function pulseInsights(): Promise<PulseInsightsResult> {
  return pulseRpc('pulse_insights', { p_college: null })
}

export type PulseMilestoneRow = { key: string; at: string }

export function pulseMilestonesMine(): Promise<PulseMilestoneRow[]> {
  return pulseRpc('pulse_milestones_mine', undefined).then(rows => (rows as PulseMilestoneRow[]) ?? [])
}

export type PulseAttemptRow = { quizId: string; version: number; resultKey: number; at: string }

export function pulseMyAttempts(): Promise<PulseAttemptRow[]> {
  return pulseRpc('pulse_my_attempts', undefined).then(rows => (rows as PulseAttemptRow[]) ?? [])
}

/** Report a Pulse statement into the same moderation queue as every other report. */
export async function pulseReportStatement(input: { statementId: string; reason: string; details?: string }): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { error } = await supabase.rpc('pulse_report_statement', {
    p_statement: input.statementId,
    p_reason: input.reason,
    p_details: input.details ?? null,
  })
  if (error) throw new Error(friendlyMessage(error))
}

/* -------------------------------------------------------------------------- */
/* CAMPUS PULSE 2.0 — personalization + analytics (0072). Same rule as above:  */
/* every interest/feedback/event row is server-only; the member touches their  */
/* own profile exclusively through these RPCs.                                 */
/* -------------------------------------------------------------------------- */

export type PulseInterestRow = { topic: string; score: number; explicit: boolean; touchedAt: string }

export type PulseProfile = {
  personalization: boolean
  interests: PulseInterestRow[]
}

export function pulseProfileGet(): Promise<PulseProfile> {
  return pulseRpc('pulse_profile_get', undefined).then(r => {
    const p = r as Partial<PulseProfile>
    return { personalization: p.personalization !== false, interests: (p.interests ?? []) as PulseInterestRow[] }
  })
}

export function pulseInterestSignal(topic: string, signal: 'select' | 'avoid' | 'neutral' | 'like' | 'dislike'): Promise<{ ok: boolean; ignored?: boolean; error?: string }> {
  return pulseRpc('pulse_interest_signal', { p_topic: topic, p_signal: signal, p_target_kind: null, p_target_id: null })
}

export function pulsePrefsSet(personalization: boolean): Promise<{ ok: boolean; personalization: boolean }> {
  return pulseRpc('pulse_prefs_set', { p_personalization: personalization })
}

export function pulseProfileReset(): Promise<{ ok: boolean }> {
  return pulseRpc('pulse_profile_reset', undefined)
}

/** Fire-and-forget analytics (whitelisted keys, rate-limited server-side). */
export function pulseEventLog(
  key: string,
  targetKind?: string | null,
  targetId?: string | null,
  meta?: Record<string, unknown>,
): void {
  if (!supabase) return
  void supabase.rpc('pulse_event_log', {
    p_key: key, p_target_kind: targetKind ?? null, p_target_id: targetId ?? null,
    p_meta: meta ?? null,
  }).then(() => undefined, () => undefined)   // never surfaces to the UI
}

/* ---- staff console (has_op('pulse.admin') enforced server-side) ---------- */

export type PulseAdminAiSettings = { enabled: boolean; model: string; dailyBudget: number; maxRetries: number }

export function pulseAdminAiGet(): Promise<PulseAdminAiSettings> {
  return pulseRpc('pulse_admin_ai_get', undefined) as Promise<PulseAdminAiSettings>
}

export function pulseAdminAiSet(input: { enabled: boolean; model: string; dailyBudget: number; maxRetries: number }): Promise<{ ok: boolean }> {
  return pulseRpc('pulse_admin_ai_set', {
    p_enabled: input.enabled, p_model: input.model,
    p_daily_budget: input.dailyBudget, p_max_retries: input.maxRetries,
  })
}

export type PulseAdminEventsStats = {
  events7: { key: string; n: number }[]
  topicSignals7: { topic: string; positive: number; negative: number }[]
  profilesLearned: number
  personalizationOn: number
}

export function pulseAdminEventsStats(): Promise<PulseAdminEventsStats> {
  return pulseRpc('pulse_admin_events_stats', undefined) as Promise<PulseAdminEventsStats>
}

export function pulseAdminMaintenance(): Promise<{ ok: boolean; eventsPruned: number }> {
  return pulseRpc('pulse_admin_maintenance', undefined) as Promise<{ ok: boolean; eventsPruned: number }>
}

/** Admin manual push: blast an approved quiz to its interest cohort
    (scope='cohort') or to every member (scope='all'). Per-item 3-day
    cooldown is enforced server-side; double-clicks are harmless. */
export function pulseAdminPushQuiz(itemId: string, scope: 'cohort' | 'all'): Promise<{ ok: boolean; queued: number; reason?: string }> {
  return pulseRpc('pulse_admin_push_quiz', { p_item: itemId, p_scope: scope }) as Promise<{ ok: boolean; queued: number; reason?: string }>
}

/** 2.2 presence heartbeat — the server stores at most one write per 5 min,
    so calling it on boot and on every visibility change is cheap. */
export function pulseTouchPresence(): Promise<{ ok: boolean }> {
  return pulseRpc('pulse_touch_presence', undefined) as Promise<{ ok: boolean }>
}

export type PulseNotifyStats = {
  today: number
  week: number
  byType: Record<string, number>
  queue: { pending: number; delivered: number; failed: number }
  devices: { android: number; ios: number }
  browsers: number
}

/** 2.2 delivery observability for the StaffConsole (pulse.admin only). */
export function pulseAdminNotifyStats(): Promise<PulseNotifyStats> {
  return pulseRpc('pulse_admin_notify_stats', undefined) as Promise<PulseNotifyStats>
}

/** 2.2 admin test send — goes through the exact production path
    (prefs, quiet hours, queue, FCM) to the caller's own devices. */
export function pulseAdminTestPush(kind: 'quiz' | 'trending' | 'recap' | 'nudge'): Promise<{ ok: boolean; notification: string | null; kind: string }> {
  return pulseRpc('pulse_admin_test_push', { p_kind: kind }) as Promise<{ ok: boolean; notification: string | null; kind: string }>
}

/** Invoke the AI generation edge function (admin-only; needs deployment). */
export async function pulseGenerateQuiz(topic?: string): Promise<{ ok?: boolean; itemId?: string; title?: string; status?: string; cron?: boolean; error?: string }> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.functions.invoke('pulse-generate', { body: topic ? { topic } : {} })
  if (error) {
    // functions.invoke throws FunctionHttpError-like objects with a context
    const msg = (error as unknown as { context?: unknown })
    const detail = typeof msg === 'object' ? '' : ''
    throw new Error(detail || `AI generation is unavailable (${error.message}). Deploy the pulse-generate function and set OPENROUTER_API_KEY.`)
  }
  return (data ?? {}) as { ok?: boolean; itemId?: string; title?: string; error?: string }
}

/* -------------------------------------------------------------------------- */
/* CAMPUS GAMES — Phase 1 Foundation RPCs (migration 0086)                    */
/* -------------------------------------------------------------------------- */

import type {
  CreateRoomInput,
  GameAbilityKey,
  GameArena,
  GameInvitableFriend,
  GameLeaderboardScope,
  GameMatchState,
  GameRoomDetail,
  GamesHomeSummary,
  GamesLeaderboardEntry,
  UpdateRoomPatch,
} from './games/types'

/**
 * Honest error formatter for CAMPUS Games RPCs — translates network / rate-limit
 * issues cleanly without ever mis-blaming unrelated 0001 feed migrations.
 */
function gamesErrorMessage(error: unknown): string {
  const anyError = error as { message?: string } | null
  const raw = String(anyError?.message ?? error ?? 'Something went wrong.')
  if (/failed to fetch|networkerror|load failed/i.test(raw)) {
    return 'Network unreachable — retrying cleanly once signal stabilizes.'
  }
  if (/rate limit|too many/i.test(raw)) return 'Too many requests — wait a moment.'
  if (/jwt|not authenticated|signin/i.test(raw)) return 'Please sign in again to continue playing.'
  return raw
}

type RealtimeBroadcastChannel = ReturnType<NonNullable<typeof supabase>['channel']>
type RealtimeChannelLike = {
  subscribe: (cb: (status: string) => void) => unknown
  send: (payload: { type: 'broadcast'; event: string; payload: Record<string, unknown> }) => Promise<unknown> | unknown
}
type RealtimeClientLike<TChannel extends RealtimeChannelLike = RealtimeChannelLike> = {
  channel: (name: string, opts?: { config?: { broadcast?: { self?: boolean } } }) => TChannel
  removeChannel: (channel: TChannel) => Promise<unknown> | unknown
}

const activeRoomChannels = new Map<string, RealtimeBroadcastChannel>()
const activeMatchChannels = new Map<string, RealtimeBroadcastChannel>()
const inFlightPulseCleanups = new Map<string, () => void>()

export type EphemeralPulseOptions<TChannel extends RealtimeChannelLike> = {
  client: RealtimeClientLike<TChannel> | null | undefined
  channelName: string
  event: string
  entityId: string
  activeChannels?: Map<string, TChannel>
  inFlightCleanups?: Map<string, () => void>
  timeoutMs?: number
  lingerMs?: number
}

/**
 * Shared transient broadcast helper with single-flight coalescing, hard timeout,
 * error/timeout channel removal, and post-settlement callback blocking.
 */
export function dispatchEphemeralRealtimePulse<TChannel extends RealtimeChannelLike>({
  client,
  channelName,
  event,
  entityId,
  activeChannels,
  inFlightCleanups = inFlightPulseCleanups,
  timeoutMs = 3500,
  lingerMs = 400,
}: EphemeralPulseOptions<TChannel>): () => void {
  if (!client || !entityId || !channelName) return () => {}

  const existing = activeChannels?.get(entityId)
  if (existing) {
    try {
      void Promise.resolve(
        existing.send({ type: 'broadcast', event, payload: { ts: Date.now() } }),
      ).catch(() => {})
    } catch {
      // ignore synchronous send failure on closing channel
    }
    return () => {}
  }

  const pendingCleanup = inFlightCleanups.get(channelName)
  if (pendingCleanup) {
    // Prevent duplicate transient channel creation for the same topic while in flight.
    return pendingCleanup
  }

  let disposed = false
  let removed = false
  let sendStarted = false
  let hardTimer: ReturnType<typeof setTimeout> | null = null
  let lingerTimer: ReturnType<typeof setTimeout> | null = null
  let channel: TChannel | null = null

  const cleanup = () => {
    disposed = true
    try {
      if (hardTimer) {
        clearTimeout(hardTimer)
        hardTimer = null
      }
      if (lingerTimer) {
        clearTimeout(lingerTimer)
        lingerTimer = null
      }
      if (inFlightCleanups.get(channelName) === cleanup) {
        inFlightCleanups.delete(channelName)
      }
    } finally {
      if (!removed && channel) {
        removed = true
        try {
          void Promise.resolve(client.removeChannel(channel)).catch(() => {})
        } catch {
          // ignore synchronous removeChannel errors
        }
      }
    }
  }

  inFlightCleanups.set(channelName, cleanup)
  hardTimer = setTimeout(cleanup, timeoutMs)

  try {
    channel = client.channel(channelName, { config: { broadcast: { self: false } } })
    channel.subscribe(status => {
      if (disposed) return
      if (status === 'SUBSCRIBED') {
        if (sendStarted) return
        sendStarted = true
        if (hardTimer) {
          clearTimeout(hardTimer)
          hardTimer = null
        }
        try {
          void Promise.resolve(
            channel!.send({ type: 'broadcast', event, payload: { ts: Date.now() } }),
          )
            .catch(() => {})
            .finally(() => {
              if (disposed || removed) return
              lingerTimer = setTimeout(cleanup, lingerMs)
            })
        } catch {
          cleanup()
        }
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        cleanup()
      }
    })
  } catch {
    cleanup()
  }

  return cleanup
}

function broadcastRoomPulse(roomId: string): void {
  if (!supabase || !roomId) return
  dispatchEphemeralRealtimePulse({
    client: supabase as unknown as RealtimeClientLike<RealtimeBroadcastChannel>,
    channelName: `game-room:${roomId}`,
    event: 'room_sync',
    entityId: roomId,
    activeChannels: activeRoomChannels,
  })
}

function broadcastMatchPulse(matchId: string): void {
  if (!supabase || !matchId) return
  dispatchEphemeralRealtimePulse({
    client: supabase as unknown as RealtimeClientLike<RealtimeBroadcastChannel>,
    channelName: `game-match:${matchId}`,
    event: 'match_sync',
    entityId: matchId,
    activeChannels: activeMatchChannels,
  })
}

export async function fetchGamesHome(): Promise<GamesHomeSummary> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('games_home_summary')
  if (error) throw new Error(gamesErrorMessage(error))
  return (data ?? {
    stats: {
      gamesPlayed: 0,
      gamesWon: 0,
      hunterWins: 0,
      runnerWins: 0,
      totalCaptures: 0,
      totalEscapes: 0,
      objectivesCompleted: 0,
      totalSurvivalSec: 0,
      xp: 0,
      level: 1,
      seasonXp: 0,
    },
    catalog: [],
    arenas: [],
    achievements: [],
    friendsCount: 0,
    activeRooms: [],
    friendsPlaying: [],
    recentMatches: [],
  }) as GamesHomeSummary
}

export async function fetchGamesLeaderboard(
  scope: GameLeaderboardScope = 'global',
  limit = 25,
): Promise<GamesLeaderboardEntry[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('games_leaderboard', {
    p_scope: scope,
    p_limit: limit,
  })
  if (error) throw new Error(gamesErrorMessage(error))
  const rows = (data ?? []) as Record<string, unknown>[]
  return rows.map(r => ({
    userId: String(r.user_id ?? ''),
    displayName: String(r.display_name ?? 'Campus Player'),
    username: (r.username as string | null) ?? null,
    avatarUrl: (r.avatar_url as string | null) ?? null,
    collegeShortName: (r.college_short_name as string | null) ?? null,
    xp: Number(r.xp ?? 0),
    seasonXp: Number(r.season_xp ?? 0),
    level: Number(r.level ?? 1),
    gamesPlayed: Number(r.games_played ?? 0),
    gamesWon: Number(r.games_won ?? 0),
    totalCaptures: Number(r.total_captures ?? 0),
    totalEscapes: Number(r.total_escapes ?? 0),
    rankPosition: Number(r.rank_position ?? 0),
  }))
}

/* -------------------------------------------------------------------------- */
/* CAMPUS GAMES — Phase 2 Multiplayer Rooms, Lobbies & Invites (0087)         */
/* -------------------------------------------------------------------------- */

function unwrapGameRoomResponse(data: unknown, fallbackMsg: string): GameRoomDetail {
  const payload = (data ?? {}) as { ok?: boolean; error?: string; room?: GameRoomDetail }
  if (payload.error) throw new Error(payload.error)
  if (!payload.room) throw new Error(fallbackMsg)
  return payload.room
}

export async function createGameRoom(input: CreateRoomInput): Promise<GameRoomDetail> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('game_create_room', { p_params: input })
  if (error) throw new Error(gamesErrorMessage(error))
  return unwrapGameRoomResponse(data, 'Could not create game room.')
}

export async function joinGameRoom(params: { code?: string; roomId?: string }): Promise<GameRoomDetail> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('game_join_room', {
    p_code: params.code?.trim().toUpperCase() || null,
    p_room_id: params.roomId || null,
  })
  if (error) throw new Error(gamesErrorMessage(error))
  const room = unwrapGameRoomResponse(data, 'Could not join game room.')
  broadcastRoomPulse(room.id)
  return room
}

export async function fetchGameRoomDetail(roomId: string): Promise<GameRoomDetail> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('game_room_detail', { p_room_id: roomId })
  if (error) throw new Error(gamesErrorMessage(error))
  return unwrapGameRoomResponse(data, 'Room unavailable.')
}

export async function setGameRoomReady(
  roomId: string,
  ready: boolean,
  safetyAccepted = true,
): Promise<GameRoomDetail> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('game_set_ready', {
    p_room_id: roomId,
    p_ready: ready,
    p_safety_accepted: safetyAccepted,
  })
  if (error) throw new Error(gamesErrorMessage(error))
  const room = unwrapGameRoomResponse(data, 'Could not update ready state.')
  broadcastRoomPulse(roomId)
  return room
}

export async function updateGameRoomSettings(
  roomId: string,
  patch: UpdateRoomPatch,
): Promise<GameRoomDetail> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('game_update_room', {
    p_room_id: roomId,
    p_patch: patch,
  })
  if (error) throw new Error(gamesErrorMessage(error))
  const room = unwrapGameRoomResponse(data, 'Could not update room settings.')
  broadcastRoomPulse(roomId)
  return room
}

export async function leaveOrKickGameRoom(
  roomId: string,
  targetUserId?: string,
): Promise<{ roomClosed: boolean; room: GameRoomDetail | null }> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('game_leave_or_kick', {
    p_room_id: roomId,
    p_target_user: targetUserId ?? null,
  })
  if (error) throw new Error(gamesErrorMessage(error))
  const payload = (data ?? {}) as {
    ok?: boolean
    error?: string
    roomClosed?: boolean
    room?: GameRoomDetail | null
  }
  if (payload.error) throw new Error(payload.error)
  broadcastRoomPulse(roomId)
  return {
    roomClosed: Boolean(payload.roomClosed),
    room: payload.room ?? null,
  }
}

export async function listInvitableFriends(roomId: string): Promise<GameInvitableFriend[]> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('game_list_invitable_friends', {
    p_room_id: roomId,
  })
  if (error) throw new Error(gamesErrorMessage(error))
  if (data && !Array.isArray(data) && typeof data === 'object' && 'error' in (data as Record<string, unknown>)) {
    throw new Error(String((data as { error: string }).error))
  }
  return (Array.isArray(data) ? data : []) as GameInvitableFriend[]
}

export async function inviteFriendToGame(roomId: string, inviteeId: string): Promise<void> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('game_invite_friend', {
    p_room_id: roomId,
    p_invitee_id: inviteeId,
  })
  if (error) throw new Error(gamesErrorMessage(error))
  const payload = (data ?? {}) as { ok?: boolean; error?: string }
  if (payload.error) throw new Error(payload.error)
  broadcastRoomPulse(roomId)
}

export async function respondGameInvite(
  inviteId: string,
  accept: boolean,
): Promise<{ declined: boolean; room: GameRoomDetail | null }> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('game_respond_invite', {
    p_invite_id: inviteId,
    p_accept: accept,
  })
  if (error) throw new Error(gamesErrorMessage(error))
  const payload = (data ?? {}) as {
    ok?: boolean
    error?: string
    declined?: boolean
    room?: GameRoomDetail | null
  }
  if (payload.error) throw new Error(payload.error)
  if (payload.room?.id) broadcastRoomPulse(payload.room.id)
  return {
    declined: Boolean(payload.declined),
    room: payload.room ?? null,
  }
}

export async function saveCustomGameArena(params: {
  name: string
  locality?: string
  city?: string
  centerLat: number
  centerLng: number
  radiusM: number
  safetyNotes?: string
}): Promise<GameArena> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('game_save_arena', {
    p_name: params.name,
    p_locality: params.locality ?? '',
    p_city: params.city ?? '',
    p_center_lat: params.centerLat,
    p_center_lng: params.centerLng,
    p_radius_m: params.radiusM,
    p_safety_notes: params.safetyNotes ?? '',
  })
  if (error) throw new Error(gamesErrorMessage(error))
  const payload = (data ?? {}) as { ok?: boolean; error?: string; arena?: GameArena }
  if (payload.error) throw new Error(payload.error)
  if (!payload.arena) throw new Error('Could not save play zone.')
  return payload.arena
}

/** Realtime lobby watcher: DB WAL changes + instant low-latency Broadcast channel. */
export function subscribeGameRoom(
  roomId: string,
  onChange: () => void,
  onStatus?: (status: string) => void,
): () => void {
  if (!supabase || !roomId) return () => {}
  const client = supabase
  const topic = `game-room:${roomId}`
  inFlightPulseCleanups.get(topic)?.()

  let disposed = false
  const safeOnChange = () => {
    if (!disposed) onChange()
  }
  const safeOnStatus = (status: string) => {
    if (!disposed) onStatus?.(status)
  }

  const channel = client
    .channel(topic, { config: { broadcast: { self: false } } })
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'game_rooms', filter: `id=eq.${roomId}` },
      safeOnChange,
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'game_room_members', filter: `room_id=eq.${roomId}` },
      safeOnChange,
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'game_room_invites', filter: `room_id=eq.${roomId}` },
      safeOnChange,
    )
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'game_matches', filter: `room_id=eq.${roomId}` },
      safeOnChange,
    )
    .on('broadcast', { event: 'room_sync' }, safeOnChange)
    .subscribe(safeOnStatus)
  activeRoomChannels.set(roomId, channel)
  return () => {
    if (disposed) return
    disposed = true
    if (activeRoomChannels.get(roomId) === channel) {
      activeRoomChannels.delete(roomId)
    }
    void Promise.resolve(client.removeChannel(channel)).catch(() => {})
  }
}

/** Realtime watcher for incoming friend invites AND open public/friend rooms on Games Home. */
export function subscribeGameInvites(userId: string, onChange: () => void): () => void {
  if (!supabase || !userId) return () => {}
  const client = supabase
  let disposed = false
  const safeOnChange = () => {
    if (!disposed) onChange()
  }
  const channel = client
    .channel(`game-invites:${userId}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'game_room_invites', filter: `invitee_id=eq.${userId}` },
      safeOnChange,
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'game_rooms' },
      safeOnChange,
    )
    .subscribe()
  return () => {
    if (disposed) return
    disposed = true
    void Promise.resolve(client.removeChannel(channel)).catch(() => {})
  }
}

/* -------------------------------------------------------------------------- */
/* CAMPUS GAMES — Phase 4 & 5: Manhunt Live Match, GPS & Abilities (0088/89)  */
/* -------------------------------------------------------------------------- */

function unwrapMatchResponse(
  data: unknown,
  fallback: string,
): {
  match: GameMatchState
  cooldowns?: Record<string, string>
  message?: string
  warning?: string
  cooldownUntil?: string
  insideSafeZone?: boolean
  distanceToCenterM?: number
} {
  const payload = (data ?? {}) as {
    ok?: boolean
    error?: string
    match?: GameMatchState
    cooldowns?: Record<string, string>
    message?: string
    warning?: string
    cooldownUntil?: string
    insideSafeZone?: boolean
    distanceToCenterM?: number
  }
  if (payload.error) throw new Error(payload.error)
  if (!payload.match) throw new Error(fallback)
  return {
    match: payload.match,
    cooldowns: payload.cooldowns,
    message: payload.message,
    warning: payload.warning,
    cooldownUntil: payload.cooldownUntil,
    insideSafeZone: payload.insideSafeZone,
    distanceToCenterM: payload.distanceToCenterM,
  }
}

export async function startGameMatch(roomId: string): Promise<GameMatchState> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('game_start_match', { p_room_id: roomId })
  if (error) throw new Error(gamesErrorMessage(error))
  const match = unwrapMatchResponse(data, 'Could not start match.').match
  broadcastRoomPulse(roomId)
  return match
}

export async function fetchGameMatchState(matchId: string): Promise<{
  match: GameMatchState
  cooldowns: Record<string, string>
}> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('game_match_state', { p_match_id: matchId })
  if (error) throw new Error(gamesErrorMessage(error))
  const res = unwrapMatchResponse(data, 'Match data unavailable.')
  return { match: res.match, cooldowns: res.cooldowns ?? {} }
}

const lastPositionBroadcastAt = new Map<string, number>()

export async function updateMatchGps(
  matchId: string,
  fix: {
    lat: number
    lng: number
    accuracyM: number
    headingDeg: number | null
    speedMps: number | null
    timestamp?: number
    source?: string
    provider?: string
    quality?: string
    altitudeM?: number | null
    usedSatellites?: number | null
    avgCn0DbHz?: number | null
    isMock?: boolean
    isEstimated?: boolean
    seq?: number
  },
) {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const basePayload = {
    p_match_id: matchId,
    p_lat: fix.lat,
    p_lng: fix.lng,
    p_accuracy_m: fix.accuracyM,
    p_heading_deg: fix.headingDeg,
    p_speed_mps: fix.speedMps,
    p_client_ts: fix.timestamp ? new Date(fix.timestamp).toISOString() : new Date().toISOString(),
  }
  let { data, error } = await supabase.rpc('game_update_gps', {
    ...basePayload,
    p_source: fix.source ?? 'FUSED',
    p_provider: fix.provider ?? null,
    p_quality: fix.quality ?? 'FAIR',
    p_altitude_m: fix.altitudeM ?? null,
    p_satellites_used: fix.usedSatellites ?? null,
    p_cn0_avg: fix.avgCn0DbHz ?? null,
    p_seq: fix.seq ?? 0,
    p_is_mock: Boolean(fix.isMock),
    p_is_estimated: Boolean(fix.isEstimated),
  })
  // Graceful fallback if remote Supabase is briefly still on migration 0092 before 0096 is applied
  if (error?.code === 'PGRST202') {
    const legacy = await supabase.rpc('game_update_gps', basePayload)
    data = legacy.data
    error = legacy.error
  }
  if (error) throw new Error(gamesErrorMessage(error))
  const res = unwrapMatchResponse(data, 'GPS sync failed.')
  const rawMeta = (data ?? {}) as { staleIgnored?: boolean }
  if (!rawMeta.staleIgnored && !res.warning) {
    const now = Date.now()
    const prevBroadcast = lastPositionBroadcastAt.get(matchId) ?? 0
    if (now - prevBroadcast >= 2000) {
      lastPositionBroadcastAt.set(matchId, now)
      broadcastMatchPulse(matchId)
    }
  }
  return res
}

export async function attemptMatchCapture(matchId: string, targetUserId: string): Promise<GameMatchState> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('game_attempt_capture', {
    p_match_id: matchId,
    p_target_user: targetUserId,
  })
  if (error) throw new Error(gamesErrorMessage(error))
  const match = unwrapMatchResponse(data, 'Capture failed.').match
  broadcastMatchPulse(matchId)
  return match
}

export async function useMatchAbility(
  matchId: string,
  abilityKey: GameAbilityKey,
  targetUserId?: string,
) {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('game_use_ability', {
    p_match_id: matchId,
    p_ability_key: abilityKey,
    p_target_user: targetUserId ?? null,
  })
  if (error) throw new Error(gamesErrorMessage(error))
  const res = unwrapMatchResponse(data, 'Could not activate ability.')
  broadcastMatchPulse(matchId)
  return res
}

export async function completeMatchObjective(matchId: string, objectiveId: string) {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('game_complete_objective', {
    p_match_id: matchId,
    p_objective_id: objectiveId,
  })
  if (error) throw new Error(gamesErrorMessage(error))
  const res = unwrapMatchResponse(data, 'Could not complete objective.')
  broadcastMatchPulse(matchId)
  return res
}

export async function emergencyExitMatch(matchId: string): Promise<GameMatchState> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('game_emergency_exit', { p_match_id: matchId })
  if (error) throw new Error(gamesErrorMessage(error))
  const match = unwrapMatchResponse(data, 'Could not exit match.').match
  broadcastMatchPulse(matchId)
  return match
}

export async function cancelMatchAsHost(matchId: string): Promise<GameMatchState> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc('game_cancel_match', { p_match_id: matchId })
  if (error) throw new Error(gamesErrorMessage(error))
  const match = unwrapMatchResponse(data, 'Could not cancel match.').match
  broadcastMatchPulse(matchId)
  return match
}

/** Realtime watcher for match phase, players, objectives, events, clues & instant broadcast. */
export function subscribeGameMatch(
  matchId: string,
  onChange: () => void,
  onStatus?: (status: string) => void,
): () => void {
  if (!supabase || !matchId) return () => {}
  const client = supabase
  const topic = `game-match:${matchId}`
  inFlightPulseCleanups.get(topic)?.()

  let disposed = false
  const safeOnChange = () => {
    if (!disposed) onChange()
  }
  const safeOnStatus = (status: string) => {
    if (!disposed) onStatus?.(status)
  }

  const channel = client
    .channel(topic, { config: { broadcast: { self: false } } })
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'game_matches', filter: `id=eq.${matchId}` },
      safeOnChange,
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'game_match_players', filter: `match_id=eq.${matchId}` },
      safeOnChange,
    )
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'game_match_events', filter: `match_id=eq.${matchId}` },
      safeOnChange,
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'game_match_objectives', filter: `match_id=eq.${matchId}` },
      safeOnChange,
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'game_clue_pings', filter: `match_id=eq.${matchId}` },
      safeOnChange,
    )
    .on('broadcast', { event: 'match_sync' }, safeOnChange)
    .subscribe(safeOnStatus)
  activeMatchChannels.set(matchId, channel)
  return () => {
    if (disposed) return
    disposed = true
    if (activeMatchChannels.get(matchId) === channel) {
      activeMatchChannels.delete(matchId)
    }
    void Promise.resolve(client.removeChannel(channel)).catch(() => {})
  }
}




