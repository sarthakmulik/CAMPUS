import { supabase } from './supabase'
import * as clientCache from './cache'
import { friendlyMessage, getCacheScope } from './db'

/* ============================================================================
   CAMPUS Organizations & Workspaces — Pass 1 Data Layer
   Matches migrations 0116_organizations_foundation.sql &
   0117_organization_memberships.sql. All mutations run via SECURITY DEFINER RPCs.
   ========================================================================= */

export const ORG_TYPES = [
  'institution',
  'club',
  'committee',
  'placement_cell',
  'company',
  'startup',
  'organizer',
  'recruiter',
  'brand',
] as const

export type OrgType = (typeof ORG_TYPES)[number]

export const CHILD_ORG_TYPES = ['club', 'committee', 'placement_cell'] as const
export type ChildOrgType = (typeof CHILD_ORG_TYPES)[number]

export const ORG_VERIFICATION_STATUSES = [
  'unverified',
  'pending',
  'verified',
  'rejected',
  'suspended',
] as const

export type OrgVerificationStatus = (typeof ORG_VERIFICATION_STATUSES)[number]

export type OrgStatus = 'active' | 'archived' | 'suspended'

export const ORG_MEMBER_ROLES = [
  'owner',
  'admin',
  'event_manager',
  'recruiter',
  'reviewer',
  'interviewer',
  'editor',
  'viewer',
] as const

export type OrgMemberRole = (typeof ORG_MEMBER_ROLES)[number]
export type OrgInviteRole = Exclude<OrgMemberRole, 'owner'>
export type OrgMemberStatus = 'active' | 'invited' | 'suspended' | 'revoked'
export type OrgInviteStatus = 'pending' | 'accepted' | 'declined' | 'revoked' | 'expired'

export const ORG_TYPE_LABELS: Record<OrgType, string> = {
  institution: 'College / Institution',
  club: 'Club / Society',
  committee: 'Committee',
  placement_cell: 'Placement Cell',
  company: 'Company',
  startup: 'Startup',
  organizer: 'Event Organizer',
  recruiter: 'Recruitment Agency',
  brand: 'Brand Partner',
}

export const ORG_ROLE_LABELS: Record<OrgMemberRole, string> = {
  owner: 'Owner',
  admin: 'Admin',
  event_manager: 'Event Manager',
  recruiter: 'Recruiter',
  reviewer: 'Application Reviewer',
  interviewer: 'Interviewer',
  editor: 'Editor',
  viewer: 'Viewer',
}

export const ORG_VERIFICATION_LABELS: Record<OrgVerificationStatus, string> = {
  unverified: 'Unverified',
  pending: 'Pending Review',
  verified: 'Verified',
  rejected: 'Changes Requested',
  suspended: 'Suspended',
}

export const ORG_VERIFICATION_REQUEST_STATUSES = [
  'draft',
  'pending',
  'under_review',
  'additional_information_required',
  'approved',
  'rejected',
  'withdrawn',
] as const

export type OrgVerificationRequestStatus = (typeof ORG_VERIFICATION_REQUEST_STATUSES)[number]

export const ORG_VERIFICATION_REQUEST_LABELS: Record<OrgVerificationRequestStatus, string> = {
  draft: 'Draft Saved',
  pending: 'Pending Review',
  under_review: 'Under Review',
  additional_information_required: 'More Info Required',
  approved: 'Approved',
  rejected: 'Rejected',
  withdrawn: 'Withdrawn',
}

export const ORG_VERIFICATION_BUCKET = 'org-verification-docs'
export const MAX_ORG_VERIFICATION_DOC_BYTES = 10 * 1024 * 1024
export const ORG_VERIFICATION_ALLOWED_MIMES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
] as const

export type OrgVerificationDocRef = {
  path: string
  name: string
  mime_type: string
  size_bytes: number
  doc_type: string
  uploaded_at: string
}

export type OrgVerificationRequest = {
  id: string
  organization_id: string
  submitted_by: string
  submitted_by_name?: string | null
  submitted_by_username?: string | null
  legal_name: string
  organization_type: OrgType
  official_website: string | null
  official_email: string | null
  contact_person_name: string
  contact_person_role: string
  contact_email: string
  contact_phone: string | null
  registration_number: string | null
  description: string
  document_references: OrgVerificationDocRef[]
  status: OrgVerificationRequestStatus
  reviewed_by: string | null
  reviewed_by_name?: string | null
  reviewed_by_username?: string | null
  reviewed_at: string | null
  review_notes: string | null
  rejection_reason: string | null
  submitted_at: string | null
  created_at: string
  updated_at: string
}

export type OrgVerificationHistoryEntry = {
  id: string
  organization_id: string
  request_id: string | null
  actor_id: string | null
  actor_name?: string | null
  actor_username?: string | null
  actor_kind: 'org_member' | 'staff' | 'system'
  action:
    | 'draft_saved'
    | 'submitted'
    | 'resubmitted'
    | 'withdrawn'
    | 'marked_under_review'
    | 'info_requested'
    | 'approved'
    | 'rejected'
    | 'org_suspended'
  previous_request_status: string | null
  new_request_status: string | null
  previous_org_status: string | null
  new_org_status: string | null
  notes: string | null
  created_at: string
}

export type OrgVerificationMessage = {
  id: string
  organization_id: string
  request_id: string
  sender_id: string
  sender_kind: 'org_member' | 'staff'
  sender_name?: string | null
  sender_username?: string | null
  message: string
  created_at: string
}

export type OrgVerificationStatusPayload = {
  organization_id: string
  verification_status: OrgVerificationStatus
  verified_at: string | null
  lifecycle_status: OrgStatus
  latest_request: OrgVerificationRequest | null
  history: OrgVerificationHistoryEntry[]
  messages?: OrgVerificationMessage[]
}

export type OrgVerificationFormInput = {
  organization_id: string
  legal_name: string
  organization_type?: OrgType | null
  official_website?: string | null
  official_email?: string | null
  contact_person_name: string
  contact_person_role: string
  contact_email: string
  contact_phone?: string | null
  registration_number?: string | null
  description: string
  document_references: OrgVerificationDocRef[]
}

export type StaffOrgVerificationRow = {
  request_id: string | null
  organization_id: string
  org_name: string
  org_slug: string
  org_type: OrgType
  org_status: OrgStatus
  org_verification_status: OrgVerificationStatus
  college_name: string | null
  legal_name: string
  request_status: OrgVerificationRequestStatus
  submitted_by: string | null
  submitter_name: string | null
  submitter_username: string | null
  reviewed_by: string | null
  reviewer_name: string | null
  reviewer_username: string | null
  submitted_at: string | null
  reviewed_at: string | null
  rejection_reason: string | null
  review_notes: string | null
  doc_count: number
  created_at: string
}

export type StaffOrgVerificationDetails = {
  request: OrgVerificationRequest & {
    org_name: string
    org_slug: string
    workspace_org_type: OrgType
    org_status: OrgStatus
    org_verification_status: OrgVerificationStatus
    org_verified_at: string | null
    org_verified_by: string | null
    org_website_url: string | null
    org_contact_email: string | null
    org_created_by: string
    org_created_at: string
    college_name: string | null
    parent_org_name: string | null
    submitter_name: string | null
    submitter_username: string | null
    reviewer_name: string | null
    reviewer_username: string | null
  }
  history: OrgVerificationHistoryEntry[]
  messages?: OrgVerificationMessage[]
}

export type Organization = {
  id: string
  name: string
  slug: string
  org_type: OrgType
  description: string
  logo_url: string | null
  cover_url: string | null
  website_url: string | null
  contact_email: string | null
  parent_org_id: string | null
  parent_org_name?: string | null
  college_id: string | null
  college_name?: string | null
  department_id: string | null
  linked_club_id: string | null
  linked_brand_id: string | null
  verification_status: OrgVerificationStatus
  verified_at: string | null
  status: OrgStatus
  created_by: string
  created_at: string
  updated_at: string
  my_role?: OrgMemberRole
  my_status?: OrgMemberStatus
  member_count?: number
}

export type OrganizationMember = {
  id: string
  org_id: string
  user_id: string
  role: OrgMemberRole
  status: OrgMemberStatus
  joined_at: string | null
  created_at: string
  full_name: string | null
  username: string | null
  avatar_url: string | null
}

export type OrganizationInvitation = {
  id: string
  org_id: string
  invited_user_id: string | null
  invited_email: string | null
  target_name?: string | null
  target_username?: string | null
  role: OrgInviteRole
  status: OrgInviteStatus
  invited_by: string
  expires_at: string
  created_at: string
}

export type MyOrgInvite = {
  id: string
  org_id: string
  org_name: string
  org_slug: string
  org_type: OrgType
  role: OrgInviteRole
  status: OrgInviteStatus
  invited_by: string
  inviter_name: string | null
  inviter_username: string | null
  expires_at: string
  created_at: string
}

export type ActiveWorkspace =
  | { kind: 'student' }
  | { kind: 'org'; orgId: string }

export type CreateOrganizationInput = {
  name: string
  slug?: string | null
  org_type: OrgType
  description?: string
  website_url?: string | null
  contact_email?: string | null
  college_id?: string | null
  department_id?: string | null
  linked_club_id?: string | null
  linked_brand_id?: string | null
}

export type CreateChildOrganizationInput = {
  parent_org_id: string
  name: string
  slug?: string | null
  org_type: ChildOrgType
  description?: string
  website_url?: string | null
  contact_email?: string | null
  department_id?: string | null
  linked_club_id?: string | null
}

export type UpdateOrganizationInput = {
  org_id: string
  name?: string | null
  description?: string | null
  website_url?: string | null
  contact_email?: string | null
  logo_url?: string | null
  cover_url?: string | null
  clear_logo?: boolean
  clear_cover?: boolean
}

export type InviteOrgMemberInput = {
  org_id: string
  role: OrgInviteRole
  target_user_id?: string | null
  target_username?: string | null
  invited_email?: string | null
}

/* ================================================================== HELPERS */

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/
const HTTP_URL_RE = /^https?:\/\/[^\s]+$/i
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/

export function normalizeOrgSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

export function validateOrgInput(input: {
  name: string
  slug?: string | null
  description?: string | null
  website_url?: string | null
  contact_email?: string | null
}): string[] {
  const errors: string[] = []
  const name = input.name.trim()
  if (name.length < 2 || name.length > 120) {
    errors.push('Organization name must be between 2 and 120 characters.')
  }

  const slugSource = (input.slug ?? '').trim() ? input.slug! : name
  const slug = normalizeOrgSlug(slugSource)
  if (!SLUG_RE.test(slug)) {
    errors.push('Handle/slug must be 3–64 lowercase letters, numbers, or hyphens.')
  }

  if ((input.description ?? '').trim().length > 2000) {
    errors.push('Description must be 2000 characters or fewer.')
  }

  const website = (input.website_url ?? '').trim()
  if (website && !HTTP_URL_RE.test(website)) {
    errors.push('Website URL must start with http:// or https://.')
  }

  const email = (input.contact_email ?? '').trim()
  if (email && !EMAIL_RE.test(email)) {
    errors.push('Enter a valid contact email address.')
  }

  return errors
}

export function validateVerificationDocFile(file: {
  name?: string
  type?: string
  size?: number
}): string | null {
  const name = (file.name ?? '').trim()
  if (!name) return 'Select a valid document file.'
  const mime = (file.type ?? '').trim().toLowerCase()
  if (
    !ORG_VERIFICATION_ALLOWED_MIMES.includes(
      mime as (typeof ORG_VERIFICATION_ALLOWED_MIMES)[number],
    )
  ) {
    return 'Verification documents must be PDF, JPEG, PNG, or WebP files.'
  }
  const size = Number(file.size ?? 0)
  if (!Number.isFinite(size) || size <= 0) {
    return 'Selected file is empty.'
  }
  if (size > MAX_ORG_VERIFICATION_DOC_BYTES) {
    return 'Each verification document must be 10 MB or smaller.'
  }
  return null
}

export function validateOrgVerificationInput(
  input: Omit<OrgVerificationFormInput, 'organization_id'>,
  mode: 'draft' | 'submit',
): string[] {
  const errors: string[] = []
  const legalName = input.legal_name.trim()
  if (legalName.length < 2 || legalName.length > 160) {
    errors.push('Legal organization name must be between 2 and 160 characters.')
  }

  const website = (input.official_website ?? '').trim()
  if (website && !HTTP_URL_RE.test(website)) {
    errors.push('Official website must start with http:// or https://.')
  }

  const officialEmail = (input.official_email ?? '').trim()
  if (officialEmail && !EMAIL_RE.test(officialEmail)) {
    errors.push('Enter a valid official organization email.')
  }

  const contactName = input.contact_person_name.trim()
  const contactRole = input.contact_person_role.trim()
  const contactEmail = input.contact_email.trim()
  const phone = (input.contact_phone ?? '').trim()
  const regNo = (input.registration_number ?? '').trim()
  const desc = input.description.trim()

  if (contactEmail && !EMAIL_RE.test(contactEmail)) {
    errors.push('Enter a valid primary contact email.')
  }
  if (phone && (phone.length < 7 || phone.length > 24)) {
    errors.push('Contact phone must be between 7 and 24 characters.')
  }
  if (regNo.length > 100) {
    errors.push('Registration number must be 100 characters or fewer.')
  }
  if (desc.length > 3000) {
    errors.push('Verification summary must be 3000 characters or fewer.')
  }

  if (mode === 'submit') {
    if (contactName.length < 2 || contactName.length > 120) {
      errors.push('Primary contact full name is required (2–120 characters).')
    }
    if (contactRole.length < 2 || contactRole.length > 80) {
      errors.push('Primary contact role or title is required (2–80 characters).')
    }
    if (!contactEmail || !EMAIL_RE.test(contactEmail)) {
      errors.push('Primary contact email is required before submitting.')
    }
    if (desc.length < 10) {
      errors.push('Provide at least 10 characters explaining your organization for reviewers.')
    }
    if (!Array.isArray(input.document_references) || input.document_references.length < 1) {
      errors.push('Upload at least one supporting verification document before submitting.')
    }
  }

  if (Array.isArray(input.document_references) && input.document_references.length > 8) {
    errors.push('Attach up to 8 verification documents maximum.')
  }

  return errors
}

export function canManageOrg(role?: OrgMemberRole | null): boolean {
  return role === 'owner' || role === 'admin'
}

export function canManageOrgEvents(role?: OrgMemberRole | null): boolean {
  return role === 'owner' || role === 'admin' || role === 'event_manager'
}

export function canPublishOrgEvents(
  org: Pick<Organization, 'status' | 'verification_status' | 'my_role'> | null | undefined,
): boolean {
  if (!org) return false
  return (
    org.status === 'active' &&
    org.verification_status === 'verified' &&
    canManageOrgEvents(org.my_role)
  )
}

export function canManageOrgCareers(role?: OrgMemberRole | null): boolean {
  return role === 'owner' || role === 'admin' || role === 'recruiter'
}

export function canPublishOrgCareers(
  org: Pick<Organization, 'status' | 'verification_status' | 'my_role'> | null | undefined,
): boolean {
  if (!org) return false
  return (
    org.status === 'active' &&
    org.verification_status === 'verified' &&
    canManageOrgCareers(org.my_role)
  )
}

export function canReviewOrgApplications(role?: OrgMemberRole | null): boolean {
  return role === 'owner' || role === 'admin' || role === 'recruiter' || role === 'reviewer'
}

export function canAccessOrgInterviews(role?: OrgMemberRole | null): boolean {
  return (
    role === 'owner'
    || role === 'admin'
    || role === 'recruiter'
    || role === 'reviewer'
    || role === 'interviewer'
  )
}

export function canAccessPlacementWorkspace(
  org: Pick<Organization, 'org_type' | 'college_id' | 'status' | 'verification_status' | 'my_role'> | null | undefined,
): boolean {
  if (!org) return false
  return (
    org.org_type === 'placement_cell'
    && Boolean(org.college_id)
    && org.status === 'active'
    && org.verification_status === 'verified'
    && canReviewOrgApplications(org.my_role)
  )
}

export function canAssignOrgRole(
  callerRole: OrgMemberRole | null | undefined,
  targetCurrentRole: OrgMemberRole | null | undefined,
  nextRole: OrgMemberRole,
): boolean {
  if (!callerRole) return false
  if (callerRole === 'owner') return true
  if (callerRole !== 'admin') return false
  if (targetCurrentRole === 'owner' || nextRole === 'owner') return false
  return true
}

export function canCreateChildWorkspace(
  org: Pick<Organization, 'org_type' | 'parent_org_id' | 'status' | 'my_role'> | null | undefined,
): boolean {
  if (!org) return false
  return (
    org.org_type === 'institution' &&
    !org.parent_org_id &&
    org.status === 'active' &&
    canManageOrg(org.my_role)
  )
}

/* ============================================================= WORKSPACE KEY */

const WORKSPACE_STORAGE_PREFIX = 'campus.workspace'
const workspaceListeners = new Set<() => void>()

function workspaceStorageKey(userId?: string | null): string {
  const scope = userId ?? getCacheScope()
  return scope ? `${WORKSPACE_STORAGE_PREFIX}:${scope}` : WORKSPACE_STORAGE_PREFIX
}

export function readActiveWorkspace(userId?: string | null): ActiveWorkspace {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return { kind: 'student' }
    const raw = window.localStorage.getItem(workspaceStorageKey(userId))
    if (!raw) return { kind: 'student' }
    const parsed = JSON.parse(raw) as Partial<ActiveWorkspace>
    if (parsed.kind === 'org' && typeof parsed.orgId === 'string' && parsed.orgId.trim()) {
      return { kind: 'org', orgId: parsed.orgId }
    }
  } catch {
    /* ignore malformed localStorage */
  }
  return { kind: 'student' }
}

export function writeActiveWorkspace(workspace: ActiveWorkspace, userId?: string | null): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(workspaceStorageKey(userId), JSON.stringify(workspace))
    }
  } catch {
    /* storage blocked */
  }
  for (const listener of workspaceListeners) listener()
}

export function subscribeActiveWorkspace(listener: () => void): () => void {
  workspaceListeners.add(listener)
  return () => {
    workspaceListeners.delete(listener)
  }
}

export function resolveActiveWorkspace(
  workspace: ActiveWorkspace,
  orgs: Organization[],
): ActiveWorkspace {
  if (workspace.kind === 'org') {
    const match = orgs.find(
      o => o.id === workspace.orgId && o.status === 'active' && o.my_status !== 'revoked',
    )
    if (match) return workspace
  }
  return { kind: 'student' }
}

/* =================================================================== CACHE */

const MY_ORGS_TTL_MS = 60_000
const ORG_MEMBERS_TTL_MS = 45_000
const MY_INVITES_TTL_MS = 30_000

const orgListKey = 'orgs:mine'
const orgMembersKey = (orgId: string) => `orgs:members:${orgId}`
const myOrgInvitesKey = 'orgs:invites:mine'

export function invalidateOrgCaches(orgId?: string | null, scopeOverride?: string): void {
  const scope = scopeOverride ?? (getCacheScope() || 'public')
  void clientCache.invalidatePrefix('orgs:mine', scope)
  void clientCache.invalidatePrefix('orgs:invites:', scope)
  if (orgId) {
    void clientCache.invalidatePrefix(`orgs:members:${orgId}`, scope)
    void clientCache.invalidatePrefix(`orgs:verif:${orgId}`, scope)
    void clientCache.invalidatePrefix(`orgs:events:${orgId}`, scope)
    void clientCache.invalidatePrefix(`orgs:careers:${orgId}`, scope)
  } else {
    void clientCache.invalidatePrefix('orgs:members:', scope)
    void clientCache.invalidatePrefix('orgs:verif:', scope)
    void clientCache.invalidatePrefix('orgs:events:', scope)
    void clientCache.invalidatePrefix('orgs:careers:', scope)
  }
}

export function peekMyOrganizations(scopeOverride?: string): Organization[] | null {
  const scope = scopeOverride ?? (getCacheScope() || 'public')
  return clientCache.peek<Organization[]>(orgListKey, scope)?.value ?? null
}

export function peekOrgMembers(orgId: string, scopeOverride?: string): OrganizationMember[] | null {
  const scope = scopeOverride ?? (getCacheScope() || 'public')
  return clientCache.peek<OrganizationMember[]>(orgMembersKey(orgId), scope)?.value ?? null
}

export function peekMyOrgInvites(scopeOverride?: string): MyOrgInvite[] | null {
  const scope = scopeOverride ?? (getCacheScope() || 'public')
  return clientCache.peek<MyOrgInvite[]>(myOrgInvitesKey, scope)?.value ?? null
}

export function subscribeMyOrganizations(
  listener: (orgs: Organization[]) => void,
  scopeOverride?: string,
): () => void {
  const scope = scopeOverride ?? (getCacheScope() || 'public')
  return clientCache.subscribe<Organization[]>(orgListKey, listener, scope)
}

export function invalidateOrgVerificationCache(orgId: string, scopeOverride?: string): void {
  if (!orgId) return
  const scope = scopeOverride ?? (getCacheScope() || 'public')
  void clientCache.invalidatePrefix(`orgs:verif:${orgId}`, scope)
}

/* ===================================================================== RPC */

async function callRpc<T>(fn: string, params: Record<string, unknown>, fallback: string): Promise<T> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const { data, error } = await supabase.rpc(fn, params)
  if (error) {
    throw new Error(friendlyMessage(error) || fallback)
  }
  return data as T
}

export async function fetchMyOrganizations(force = false): Promise<Organization[]> {
  if (!supabase) return []
  const scope = getCacheScope() || 'public'
  const load = async () => {
    const rows = await callRpc<Organization[]>(
      'list_my_organizations',
      {},
      'Could not load your organizations.',
    )
    return Array.isArray(rows) ? rows : []
  }
  if (force) {
    const rows = await load()
    void clientCache.set(orgListKey, rows, scope)
    return rows
  }
  return clientCache.cached<Organization[]>(orgListKey, load, {
    scope,
    ttlMs: MY_ORGS_TTL_MS,
  })
}

export async function fetchOrgMembers(orgId: string, force = false): Promise<OrganizationMember[]> {
  if (!supabase || !orgId) return []
  const scope = getCacheScope() || 'public'
  const key = orgMembersKey(orgId)
  const load = async () => {
    const rows = await callRpc<OrganizationMember[]>(
      'list_org_members',
      { p_org_id: orgId },
      'Could not load organization members.',
    )
    return Array.isArray(rows) ? rows : []
  }
  if (force) {
    const rows = await load()
    void clientCache.set(key, rows, scope)
    return rows
  }
  return clientCache.cached<OrganizationMember[]>(key, load, {
    scope,
    ttlMs: ORG_MEMBERS_TTL_MS,
  })
}

export async function fetchMyOrgInvites(force = false): Promise<MyOrgInvite[]> {
  if (!supabase) return []
  const scope = getCacheScope() || 'public'
  const load = async () => {
    const rows = await callRpc<MyOrgInvite[]>(
      'list_my_org_invites',
      {},
      'Could not load organization invitations.',
    )
    return Array.isArray(rows) ? rows : []
  }
  if (force) {
    const rows = await load()
    void clientCache.set(myOrgInvitesKey, rows, scope)
    return rows
  }
  return clientCache.cached<MyOrgInvite[]>(myOrgInvitesKey, load, {
    scope,
    ttlMs: MY_INVITES_TTL_MS,
  })
}

export async function fetchOrgInvites(orgId: string): Promise<OrganizationInvitation[]> {
  if (!supabase || !orgId) return []
  const rows = await callRpc<OrganizationInvitation[]>(
    'list_org_invites',
    { p_org_id: orgId },
    'Could not load outgoing invitations.',
  )
  return Array.isArray(rows) ? rows : []
}

export async function createOrganization(input: CreateOrganizationInput): Promise<Organization> {
  const created = await callRpc<Organization>(
    'create_organization',
    {
      p_name: input.name.trim(),
      p_slug: input.slug?.trim() ? normalizeOrgSlug(input.slug) : null,
      p_org_type: input.org_type,
      p_description: (input.description ?? '').trim(),
      p_website_url: input.website_url?.trim() || null,
      p_contact_email: input.contact_email?.trim() || null,
      p_college_id: input.college_id ?? null,
      p_department_id: input.department_id ?? null,
      p_linked_club_id: input.linked_club_id ?? null,
      p_linked_brand_id: input.linked_brand_id ?? null,
    },
    'Could not create organization.',
  )
  invalidateOrgCaches(created?.id)
  return created
}

export async function createChildOrganization(
  input: CreateChildOrganizationInput,
): Promise<Organization> {
  const created = await callRpc<Organization>(
    'create_child_organization',
    {
      p_parent_org_id: input.parent_org_id,
      p_name: input.name.trim(),
      p_slug: input.slug?.trim() ? normalizeOrgSlug(input.slug) : null,
      p_org_type: input.org_type,
      p_description: (input.description ?? '').trim(),
      p_website_url: input.website_url?.trim() || null,
      p_contact_email: input.contact_email?.trim() || null,
      p_department_id: input.department_id ?? null,
      p_linked_club_id: input.linked_club_id ?? null,
    },
    'Could not create child organization.',
  )
  invalidateOrgCaches(created?.id)
  return created
}

export async function updateOrganization(input: UpdateOrganizationInput): Promise<Organization> {
  if (input.clear_logo && input.logo_url) {
    throw new Error('Cannot both clear and set an organization logo.')
  }
  if (input.clear_cover && input.cover_url) {
    throw new Error('Cannot both clear and set an organization cover image.')
  }
  const updated = await callRpc<Organization>(
    'update_organization',
    {
      p_org_id: input.org_id,
      p_name: input.name !== undefined ? input.name : null,
      p_description: input.description !== undefined ? input.description : null,
      p_website_url: input.website_url !== undefined ? input.website_url : null,
      p_contact_email: input.contact_email !== undefined ? input.contact_email : null,
      p_logo_url: input.logo_url !== undefined ? input.logo_url : null,
      p_cover_url: input.cover_url !== undefined ? input.cover_url : null,
      p_clear_logo: Boolean(input.clear_logo),
      p_clear_cover: Boolean(input.clear_cover),
    },
    'Could not update organization details.',
  )
  invalidateOrgCaches(input.org_id)
  return updated
}

export async function inviteOrgMember(
  input: InviteOrgMemberInput,
): Promise<OrganizationInvitation> {
  const rows = await callRpc<OrganizationInvitation[] | OrganizationInvitation>(
    'invite_org_member',
    {
      p_org_id: input.org_id,
      p_role: input.role,
      p_target_user_id: input.target_user_id ?? null,
      p_target_username: input.target_username?.trim() || null,
      p_invited_email: input.invited_email?.trim() || null,
    },
    'Could not send organization invitation.',
  )
  invalidateOrgCaches(input.org_id)
  return Array.isArray(rows) ? rows[0] : rows
}

export async function respondOrgInvite(
  invitationId: string,
  accept: boolean,
): Promise<OrganizationInvitation> {
  const rows = await callRpc<OrganizationInvitation[] | OrganizationInvitation>(
    'respond_org_invite',
    {
      p_invitation_id: invitationId,
      p_accept: accept,
    },
    accept ? 'Could not accept invitation.' : 'Could not decline invitation.',
  )
  const invite = Array.isArray(rows) ? rows[0] : rows
  invalidateOrgCaches(invite?.org_id ?? null)
  return invite
}

export async function revokeOrgInvite(
  invitationId: string,
  orgId?: string | null,
): Promise<boolean> {
  const ok = await callRpc<boolean>(
    'revoke_org_invite',
    { p_invitation_id: invitationId },
    'Could not revoke invitation.',
  )
  invalidateOrgCaches(orgId ?? null)
  return Boolean(ok)
}

export async function setOrgMemberRole(
  orgId: string,
  targetUserId: string,
  newRole: OrgMemberRole,
): Promise<OrganizationMember> {
  const updated = await callRpc<OrganizationMember>(
    'set_org_member_role',
    {
      p_org_id: orgId,
      p_target_user_id: targetUserId,
      p_new_role: newRole,
    },
    'Could not update member role.',
  )
  invalidateOrgCaches(orgId)
  return updated
}

export async function removeOrgMember(orgId: string, targetUserId: string): Promise<boolean> {
  const ok = await callRpc<boolean>(
    'remove_org_member',
    {
      p_org_id: orgId,
      p_target_user_id: targetUserId,
    },
    'Could not remove organization member.',
  )
  invalidateOrgCaches(orgId)
  return Boolean(ok)
}

/* ================================================= VERIFICATION STORAGE & RPC */

const verifStatusKey = (orgId: string) => `orgs:verif:${orgId}`

export function peekOrgVerificationStatus(
  orgId: string,
  scopeOverride?: string,
): OrgVerificationStatusPayload | null {
  const scope = scopeOverride ?? (getCacheScope() || 'public')
  return clientCache.peek<OrgVerificationStatusPayload>(verifStatusKey(orgId), scope)?.value ?? null
}

function sanitizeDocFilename(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  return cleaned || 'verification-doc'
}

export async function uploadOrgVerificationDoc(
  orgId: string,
  uploaderId: string,
  file: File,
  docType = 'supporting_document',
): Promise<OrgVerificationDocRef> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  if (!orgId || !uploaderId) throw new Error('Sign in to upload verification documents.')
  const issue = validateVerificationDocFile(file)
  if (issue) throw new Error(issue)

  const path = `${orgId}/${uploaderId}/${Date.now()}-${sanitizeDocFilename(file.name)}`
  const { error } = await supabase.storage
    .from(ORG_VERIFICATION_BUCKET)
    .upload(path, file, {
      contentType: file.type,
      upsert: false,
      cacheControl: '0',
    })
  if (error) {
    throw new Error(friendlyMessage(error) || 'Could not upload verification document.')
  }
  return {
    path,
    name: file.name.trim().slice(0, 180) || 'document',
    mime_type: file.type.toLowerCase(),
    size_bytes: file.size,
    doc_type: docType.trim() || 'supporting_document',
    uploaded_at: new Date().toISOString(),
  }
}

export async function deleteOrgVerificationDoc(path: string): Promise<void> {
  if (!supabase || !path) return
  const { error } = await supabase.storage
    .from(ORG_VERIFICATION_BUCKET)
    .remove([path])
  if (error) {
    throw new Error(friendlyMessage(error) || 'Could not delete verification document.')
  }
}

export async function getSignedOrgVerificationDocUrl(
  docPath: string,
  expiresInSeconds = 180,
): Promise<string> {
  if (!supabase) throw new Error('CAMPUS is not connected.')
  const cleaned = docPath.trim()
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f-]{36}\/[^\s?#]+$/i.test(
      cleaned,
    ) ||
    cleaned.includes('..')
  ) {
    throw new Error('Invalid verification document path.')
  }
  const ttl = Math.max(30, Math.min(300, Math.floor(expiresInSeconds)))
  const { data, error } = await supabase.storage
    .from(ORG_VERIFICATION_BUCKET)
    .createSignedUrl(cleaned, ttl)
  if (error || !data?.signedUrl) {
    throw new Error(friendlyMessage(error) || 'Could not generate temporary document link.')
  }
  return data.signedUrl
}

export async function fetchOrgVerificationStatus(
  orgId: string,
  force = false,
): Promise<OrgVerificationStatusPayload | null> {
  if (!supabase || !orgId) return null
  const scope = getCacheScope() || 'public'
  const key = verifStatusKey(orgId)
  const load = async () =>
    callRpc<OrgVerificationStatusPayload>(
      'get_org_verification_status',
      { p_organization_id: orgId },
      'Could not load organization verification status.',
    )
  if (force) {
    const res = await load()
    void clientCache.set(key, res, scope)
    return res
  }
  return clientCache.cached<OrgVerificationStatusPayload>(key, load, {
    scope,
    ttlMs: 30_000,
  })
}

export async function updateOrgVerificationDraft(
  input: OrgVerificationFormInput,
): Promise<OrgVerificationRequest> {
  const res = await callRpc<OrgVerificationRequest>(
    'update_org_verification_draft',
    {
      p_organization_id: input.organization_id,
      p_legal_name: input.legal_name.trim(),
      p_organization_type: input.organization_type ?? null,
      p_official_website: input.official_website?.trim() || null,
      p_official_email: input.official_email?.trim() || null,
      p_contact_person_name: input.contact_person_name.trim(),
      p_contact_person_role: input.contact_person_role.trim(),
      p_contact_email: input.contact_email.trim(),
      p_contact_phone: input.contact_phone?.trim() || null,
      p_registration_number: input.registration_number?.trim() || null,
      p_description: input.description.trim(),
      p_document_references: input.document_references ?? [],
    },
    'Could not save verification draft.',
  )
  void clientCache.invalidatePrefix(`orgs:verif:${input.organization_id}`, getCacheScope() || 'public')
  invalidateOrgCaches(input.organization_id)
  return res
}

export async function submitOrgVerification(
  input: OrgVerificationFormInput,
): Promise<OrgVerificationRequest> {
  const res = await callRpc<OrgVerificationRequest>(
    'submit_org_verification',
    {
      p_organization_id: input.organization_id,
      p_legal_name: input.legal_name.trim(),
      p_organization_type: input.organization_type ?? null,
      p_official_website: input.official_website?.trim() || null,
      p_official_email: input.official_email?.trim() || null,
      p_contact_person_name: input.contact_person_name.trim(),
      p_contact_person_role: input.contact_person_role.trim(),
      p_contact_email: input.contact_email.trim(),
      p_contact_phone: input.contact_phone?.trim() || null,
      p_registration_number: input.registration_number?.trim() || null,
      p_description: input.description.trim(),
      p_document_references: input.document_references ?? [],
    },
    'Could not submit verification request.',
  )
  void clientCache.invalidatePrefix(`orgs:verif:${input.organization_id}`, getCacheScope() || 'public')
  invalidateOrgCaches(input.organization_id)
  return res
}

export async function withdrawOrgVerification(orgId: string): Promise<OrgVerificationRequest> {
  const res = await callRpc<OrgVerificationRequest>(
    'withdraw_org_verification',
    { p_organization_id: orgId },
    'Could not withdraw verification request.',
  )
  void clientCache.invalidatePrefix(`orgs:verif:${orgId}`, getCacheScope() || 'public')
  invalidateOrgCaches(orgId)
  return res
}

export async function sendOrgVerificationMessage(
  requestId: string,
  message: string,
  organizationId?: string | null,
): Promise<OrgVerificationMessage> {
  const res = await callRpc<OrgVerificationMessage>(
    'send_org_verification_message',
    {
      p_request_id: requestId,
      p_message: message.trim(),
    },
    'Could not send clarification message.',
  )
  const oid = organizationId || res?.organization_id
  if (oid) {
    void clientCache.invalidatePrefix(`orgs:verif:${oid}`, getCacheScope() || 'public')
  }
  return res
}

/* ------------------------------------------- Staff Verification Console RPC */

export async function listOrgVerificationRequests(
  status = 'pending',
  search = '',
  limit = 50,
): Promise<StaffOrgVerificationRow[]> {
  const rows = await callRpc<StaffOrgVerificationRow[]>(
    'list_org_verification_requests',
    {
      p_status: status,
      p_search: search.trim() || null,
      p_limit: limit,
    },
    'Could not load organization verification queue.',
  )
  return Array.isArray(rows) ? rows : []
}

export async function getOrgVerificationReviewDetails(
  requestId: string,
): Promise<StaffOrgVerificationDetails> {
  return callRpc<StaffOrgVerificationDetails>(
    'get_org_verification_review_details',
    { p_request_id: requestId },
    'Could not load verification review details.',
  )
}

export async function markOrgVerificationUnderReview(
  requestId: string,
  notes?: string | null,
): Promise<OrgVerificationRequest> {
  return callRpc<OrgVerificationRequest>(
    'mark_org_verification_under_review',
    {
      p_request_id: requestId,
      p_notes: notes?.trim() || null,
    },
    'Could not mark request under review.',
  )
}

export async function requestOrgVerificationInformation(
  requestId: string,
  notes: string,
): Promise<OrgVerificationRequest> {
  return callRpc<OrgVerificationRequest>(
    'request_org_verification_information',
    {
      p_request_id: requestId,
      p_notes: notes.trim(),
    },
    'Could not request additional information.',
  )
}

export async function approveOrgVerification(
  requestId: string,
  notes?: string | null,
): Promise<OrgVerificationRequest> {
  return callRpc<OrgVerificationRequest>(
    'approve_org_verification',
    {
      p_request_id: requestId,
      p_notes: notes?.trim() || null,
    },
    'Could not approve verification request.',
  )
}

export async function rejectOrgVerification(
  requestId: string,
  reason: string,
  notes?: string | null,
): Promise<OrgVerificationRequest> {
  return callRpc<OrgVerificationRequest>(
    'reject_org_verification',
    {
      p_request_id: requestId,
      p_reason: reason.trim(),
      p_notes: notes?.trim() || null,
    },
    'Could not reject verification request.',
  )
}

export type OrgEventRow = {
  id: string
  slug: string
  title: string
  summary: string | null
  category: string
  cover_url: string | null
  format: 'offline' | 'online' | 'hybrid'
  venue: string | null
  city: string | null
  starts_at: string
  ends_at: string | null
  timezone_name: string
  audience: string
  reg_eligibility: string
  reg_type: 'rsvp' | 'registration'
  reg_deadline: string | null
  capacity: number | null
  published: boolean
  publication_status: 'draft' | 'pending' | 'published' | 'cancelled' | 'archived'
  cancelled_at: string | null
  created_at: string
  seats_taken: number
  waitlisted_count: number
  going_count: number
  interested_count: number
  attended_count: number
  can_manage: boolean
}

export async function fetchOrgEvents(
  orgId: string,
  status: 'all' | 'published' | 'draft' | 'cancelled' = 'all',
  force = false,
): Promise<OrgEventRow[]> {
  if (!supabase || !orgId) return []
  const scope = getCacheScope() || 'public'
  const key = `orgs:events:${orgId}:${status}`
  const load = async () => {
    const rows = await callRpc<OrgEventRow[]>(
      'list_org_events',
      { p_org_id: orgId, p_status: status },
      'Could not load organization events.',
    )
    return Array.isArray(rows) ? rows : []
  }
  if (force) {
    const rows = await load()
    void clientCache.set(key, rows, scope)
    return rows
  }
  return clientCache.cached<OrgEventRow[]>(key, load, {
    scope,
    ttlMs: 30_000,
  })
}

export async function suspendVerifiedOrganization(
  organizationId: string,
  reason: string,
): Promise<Organization> {
  return callRpc<Organization>(
    'suspend_verified_organization',
    {
      p_organization_id: organizationId,
      p_reason: reason.trim(),
    },
    'Could not suspend verified organization.',
  )
}
