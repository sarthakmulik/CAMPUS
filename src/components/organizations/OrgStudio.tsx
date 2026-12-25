import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  BriefcaseBusiness,
  Building2,
  CalendarDays,
  CheckCircle2,
  CreditCard,
  FolderTree,
  Globe,
  LogOut,
  Mail,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react'
import { OrgVerificationPanel } from './OrgVerificationPanel'
import { OrgEventsPanel } from './OrgEventsPanel'
import { OrgCareersPanel } from './OrgCareersPanel'
import { OrgBillingPanel } from './OrgBillingPanel'
import type { College } from '../../lib/db'
import {
  CHILD_ORG_TYPES,
  ORG_MEMBER_ROLES,
  ORG_ROLE_LABELS,
  ORG_TYPE_LABELS,
  ORG_TYPES,
  ORG_VERIFICATION_LABELS,
  canAssignOrgRole,
  canCreateChildWorkspace,
  canManageOrg,
  createChildOrganization,
  createOrganization,
  fetchMyOrgInvites,
  fetchOrgInvites,
  fetchOrgMembers,
  inviteOrgMember,
  normalizeOrgSlug,
  peekOrgMembers,
  removeOrgMember,
  respondOrgInvite,
  revokeOrgInvite,
  setOrgMemberRole,
  updateOrganization,
  validateOrgInput,
  type ActiveWorkspace,
  type ChildOrgType,
  type MyOrgInvite,
  type OrgInviteRole,
  type OrgMemberRole,
  type OrgType,
  type Organization,
  type OrganizationInvitation,
  type OrganizationMember,
} from '../../lib/organizations'

type StudioTab = 'overview' | 'details' | 'team' | 'events' | 'careers' | 'billing' | 'verification'
type CreateMode =
  | null
  | { kind: 'root' }
  | { kind: 'child'; parent: Organization }

export type OrgStudioProps = {
  isMember: boolean
  currentUserId: string | null
  myCollegeId: string | null
  colleges: College[]
  organizations: Organization[]
  invites: MyOrgInvite[]
  activeWorkspace: ActiveWorkspace
  loading: boolean
  loadError: string | null
  initialCreateMode?: 'root' | null
  onConsumeInitialCreate?: () => void
  initialStudioTarget?: { orgId?: string | null; tab?: StudioTab } | null
  onConsumeStudioTarget?: () => void
  onSelectWorkspace: (next: ActiveWorkspace) => void
  onRefresh: () => Promise<void>
  onSignIn: () => void
  flash: (msg: string) => void
}

function orgInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return 'OR'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase()
}

export function OrgStudio({
  isMember,
  currentUserId,
  myCollegeId,
  colleges,
  organizations,
  invites,
  activeWorkspace,
  loading,
  loadError,
  initialCreateMode = null,
  onConsumeInitialCreate,
  initialStudioTarget = null,
  onConsumeStudioTarget,
  onSelectWorkspace,
  onRefresh,
  onSignIn,
  flash,
}: OrgStudioProps) {
  const [selectedOrgId, setSelectedOrgId] = useState<string | null>(() =>
    initialStudioTarget?.orgId || (activeWorkspace.kind === 'org' ? activeWorkspace.orgId : organizations[0]?.id ?? null),
  )
  const [tab, setTab] = useState<StudioTab>(initialStudioTarget?.tab ?? 'overview')
  const [createMode, setCreateMode] = useState<CreateMode>(
    initialCreateMode === 'root' ? { kind: 'root' } : null,
  )

  // Keep selectedOrgId synchronized cleanly when activeWorkspace or org list changes
  useEffect(() => {
    if (activeWorkspace.kind === 'org' && organizations.some(o => o.id === activeWorkspace.orgId)) {
      setSelectedOrgId(activeWorkspace.orgId)
      return
    }
    if (selectedOrgId && organizations.some(o => o.id === selectedOrgId)) return
    setSelectedOrgId(organizations[0]?.id ?? null)
  }, [activeWorkspace, organizations, selectedOrgId])

  useEffect(() => {
    if (initialCreateMode === 'root') {
      setCreateMode({ kind: 'root' })
      onConsumeInitialCreate?.()
    }
  }, [initialCreateMode, onConsumeInitialCreate])

  useEffect(() => {
    if (!initialStudioTarget) return
    if (initialStudioTarget.orgId && organizations.some(o => o.id === initialStudioTarget.orgId)) {
      setSelectedOrgId(initialStudioTarget.orgId)
    }
    if (initialStudioTarget.tab) {
      setTab(initialStudioTarget.tab)
    }
    onConsumeStudioTarget?.()
  }, [initialStudioTarget, organizations, onConsumeStudioTarget])

  const selectedOrg = useMemo(
    () => organizations.find(o => o.id === selectedOrgId) ?? organizations[0] ?? null,
    [organizations, selectedOrgId],
  )

  // Create form state
  const [createName, setCreateName] = useState('')
  const [createSlug, setCreateSlug] = useState('')
  const [slugTouched, setSlugTouched] = useState(false)
  const [createType, setCreateType] = useState<OrgType>('club')
  const [createCollegeId, setCreateCollegeId] = useState<string>(myCollegeId ?? '')
  const [createDesc, setCreateDesc] = useState('')
  const [createWebsite, setCreateWebsite] = useState('')
  const [createEmail, setCreateEmail] = useState('')
  const [createBusy, setCreateBusy] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)

  const openCreateForm = (mode: CreateMode) => {
    setCreateMode(mode)
    setCreateName('')
    setCreateSlug('')
    setSlugTouched(false)
    setCreateType(mode?.kind === 'child' ? 'club' : 'club')
    setCreateCollegeId(mode?.kind === 'child' ? mode.parent.college_id ?? '' : myCollegeId ?? '')
    setCreateDesc('')
    setCreateWebsite('')
    setCreateEmail('')
    setCreateError(null)
  }

  // Edit details state
  const [editName, setEditName] = useState('')
  const [editDesc, setEditDesc] = useState('')
  const [editWebsite, setEditWebsite] = useState('')
  const [editEmail, setEditEmail] = useState('')
  const [editLogoUrl, setEditLogoUrl] = useState('')
  const [editCoverUrl, setEditCoverUrl] = useState('')
  const [clearLogo, setClearLogo] = useState(false)
  const [clearCover, setClearCover] = useState(false)
  const [saveBusy, setSaveBusy] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  useEffect(() => {
    if (!selectedOrg) return
    setEditName(selectedOrg.name)
    setEditDesc(selectedOrg.description ?? '')
    setEditWebsite(selectedOrg.website_url ?? '')
    setEditEmail(selectedOrg.contact_email ?? '')
    setEditLogoUrl(selectedOrg.logo_url ?? '')
    setEditCoverUrl(selectedOrg.cover_url ?? '')
    setClearLogo(false)
    setClearCover(false)
    setSaveError(null)
  }, [selectedOrg])

  // Members & outgoing invites
  const [members, setMembers] = useState<OrganizationMember[]>(() =>
    selectedOrg ? peekOrgMembers(selectedOrg.id) ?? [] : [],
  )
  const [outgoingInvites, setOutgoingInvites] = useState<OrganizationInvitation[]>([])
  const [membersLoading, setMembersLoading] = useState(false)
  const [membersError, setMembersError] = useState<string | null>(null)

  // Invite form state
  const [inviteTarget, setInviteTarget] = useState('')
  const [inviteRole, setInviteRole] = useState<OrgInviteRole>('editor')
  const [inviteBusy, setInviteBusy] = useState(false)
  const [inviteError, setInviteError] = useState<string | null>(null)
  const [busyActionId, setBusyActionId] = useState<string | null>(null)

  const loadRoster = useCallback(
    async (org: Organization | null, force = false) => {
      if (!isMember || !org) {
        setMembers([])
        setOutgoingInvites([])
        return
      }
      const cached = peekOrgMembers(org.id)
      if (cached && !force) setMembers(cached)
      setMembersLoading(!cached || force)
      setMembersError(null)
      try {
        const [memberRows, inviteRows] = await Promise.all([
          fetchOrgMembers(org.id, force),
          canManageOrg(org.my_role) ? fetchOrgInvites(org.id) : Promise.resolve([]),
        ])
        setMembers(memberRows)
        setOutgoingInvites(inviteRows)
      } catch (err) {
        setMembersError(err instanceof Error ? err.message : 'Could not load members.')
      } finally {
        setMembersLoading(false)
      }
    },
    [isMember],
  )

  useEffect(() => {
    void loadRoster(selectedOrg, false)
  }, [selectedOrg, loadRoster])

  const handleCreateSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!createMode) return
    const effectiveSlug = slugTouched ? createSlug : normalizeOrgSlug(createName)
    const issues = validateOrgInput({
      name: createName,
      slug: effectiveSlug,
      description: createDesc,
      website_url: createWebsite,
      contact_email: createEmail,
    })
    if (issues.length > 0) {
      setCreateError(issues[0])
      return
    }
    setCreateBusy(true)
    setCreateError(null)
    try {
      const created =
        createMode.kind === 'child'
          ? await createChildOrganization({
              parent_org_id: createMode.parent.id,
              name: createName,
              slug: effectiveSlug,
              org_type: (CHILD_ORG_TYPES.includes(createType as ChildOrgType)
                ? createType
                : 'club') as ChildOrgType,
              description: createDesc,
              website_url: createWebsite || null,
              contact_email: createEmail || null,
            })
          : await createOrganization({
              name: createName,
              slug: effectiveSlug,
              org_type: createType,
              description: createDesc,
              website_url: createWebsite || null,
              contact_email: createEmail || null,
              college_id: createCollegeId || null,
            })
      await onRefresh()
      setCreateMode(null)
      setSelectedOrgId(created.id)
      onSelectWorkspace({ kind: 'org', orgId: created.id })
      setTab('overview')
      flash(`Created workspace "${created.name}".`)
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : 'Could not create organization.')
    } finally {
      setCreateBusy(false)
    }
  }

  const handleSaveDetails = async (e: FormEvent) => {
    e.preventDefault()
    if (!selectedOrg) return
    const issues = validateOrgInput({
      name: editName,
      slug: selectedOrg.slug,
      description: editDesc,
      website_url: editWebsite,
      contact_email: editEmail,
    })
    if (issues.length > 0) {
      setSaveError(issues[0])
      return
    }
    setSaveBusy(true)
    setSaveError(null)
    try {
      await updateOrganization({
        org_id: selectedOrg.id,
        name: editName.trim(),
        description: editDesc.trim(),
        website_url: editWebsite.trim(),
        contact_email: editEmail.trim(),
        logo_url: clearLogo ? null : editLogoUrl.trim(),
        cover_url: clearCover ? null : editCoverUrl.trim(),
        clear_logo: clearLogo,
        clear_cover: clearCover,
      })
      await onRefresh()
      flash('Organization profile saved.')
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Could not save details.')
    } finally {
      setSaveBusy(false)
    }
  }

  const handleInviteSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!selectedOrg) return
    const raw = inviteTarget.trim()
    if (!raw) {
      setInviteError('Enter a CAMPUS @username or email address.')
      return
    }
    const looksLikeEmail = raw.includes('@') && raw.includes('.') && !raw.startsWith('@')
    setInviteBusy(true)
    setInviteError(null)
    try {
      await inviteOrgMember({
        org_id: selectedOrg.id,
        role: inviteRole,
        target_username: looksLikeEmail ? null : raw,
        invited_email: looksLikeEmail ? raw : null,
      })
      setInviteTarget('')
      await loadRoster(selectedOrg, true)
      flash('Invitation sent.')
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : 'Could not send invitation.')
    } finally {
      setInviteBusy(false)
    }
  }

  const handleRespondInvite = async (invite: MyOrgInvite, accept: boolean) => {
    setBusyActionId(invite.id)
    try {
      await respondOrgInvite(invite.id, accept)
      await Promise.all([onRefresh(), fetchMyOrgInvites(true)])
      if (accept) {
        setSelectedOrgId(invite.org_id)
        onSelectWorkspace({ kind: 'org', orgId: invite.org_id })
        flash(`Joined ${invite.org_name} as ${ORG_ROLE_LABELS[invite.role]}.`)
      } else {
        flash('Invitation declined.')
      }
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Could not update invitation.')
    } finally {
      setBusyActionId(null)
    }
  }

  const handleRoleChange = async (member: OrganizationMember, nextRole: OrgMemberRole) => {
    if (!selectedOrg || member.role === nextRole) return
    setBusyActionId(member.user_id)
    try {
      await setOrgMemberRole(selectedOrg.id, member.user_id, nextRole)
      await Promise.all([loadRoster(selectedOrg, true), onRefresh()])
      flash(`Updated role to ${ORG_ROLE_LABELS[nextRole]}.`)
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Could not update role.')
    } finally {
      setBusyActionId(null)
    }
  }

  const handleRemoveMember = async (member: OrganizationMember) => {
    if (!selectedOrg) return
    const isSelf = member.user_id === currentUserId
    setBusyActionId(member.user_id)
    try {
      await removeOrgMember(selectedOrg.id, member.user_id)
      await Promise.all([onRefresh(), loadRoster(selectedOrg, true)])
      if (isSelf && activeWorkspace.kind === 'org' && activeWorkspace.orgId === selectedOrg.id) {
        onSelectWorkspace({ kind: 'student' })
      }
      flash(isSelf ? `Left ${selectedOrg.name}.` : 'Member removed.')
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Could not remove member.')
    } finally {
      setBusyActionId(null)
    }
  }

  const handleRevokeInvite = async (invitationId: string) => {
    if (!selectedOrg) return
    setBusyActionId(invitationId)
    try {
      await revokeOrgInvite(invitationId, selectedOrg.id)
      await loadRoster(selectedOrg, true)
      flash('Invitation revoked.')
    } catch (err) {
      flash(err instanceof Error ? err.message : 'Could not revoke invitation.')
    } finally {
      setBusyActionId(null)
    }
  }

  if (!isMember) {
    return (
      <section className="org-studio">
        <div className="org-hero-card">
          <div>
            <p className="org-eyebrow">CAMPUS Organizations</p>
            <h2>Create & manage official organization workspaces</h2>
            <p className="org-muted">
              Sign in with your CAMPUS account to set up a college, club, committee, placement
              cell, company, or organizer workspace and invite your team.
            </p>
          </div>
          <button type="button" className="org-btn-primary" onClick={onSignIn}>
            Sign in to open Org Studio
          </button>
        </div>
      </section>
    )
  }

  return (
    <section className="org-studio">
      <div className="org-hero-card" data-tour="org-studio-hero">
        <div>
          <p className="org-eyebrow">Workspaces & Teams</p>
          <h2>Organization Studio</h2>
          <p className="org-muted">
            Switch between your personal student identity and the organizations you represent.
          </p>
        </div>
        <div className="org-btn-row">
          {activeWorkspace.kind === 'org' && (
            <button
              type="button"
              className="org-btn-secondary"
              onClick={() => onSelectWorkspace({ kind: 'student' })}
            >
              Switch to Student
            </button>
          )}
          <button
            type="button"
            className="org-btn-primary"
            onClick={() => openCreateForm({ kind: 'root' })}
          >
            <Plus size={15} /> Create Organization
          </button>
        </div>
      </div>

      {loadError && (
        <div className="org-error-banner" role="alert">
          <span>{loadError}</span>
          <button type="button" className="org-btn-secondary" onClick={() => void onRefresh()}>
            <RefreshCw size={13} /> Retry
          </button>
        </div>
      )}

      {invites.length > 0 && (
        <div className="org-card">
          <h3>Pending Invitations ({invites.length})</h3>
          <div className="org-list">
            {invites.map(inv => (
              <div className="org-list-row" key={inv.id}>
                <div className="org-list-user-copy">
                  <b>{inv.org_name}</b>
                  <small>
                    @{inv.org_slug} · Role: {ORG_ROLE_LABELS[inv.role]} · Invited by{' '}
                    {inv.inviter_name || `@${inv.inviter_username || 'member'}`}
                  </small>
                </div>
                <div className="org-btn-row">
                  <button
                    type="button"
                    className="org-btn-primary"
                    disabled={busyActionId === inv.id}
                    onClick={() => void handleRespondInvite(inv, true)}
                  >
                    Accept
                  </button>
                  <button
                    type="button"
                    className="org-btn-secondary"
                    disabled={busyActionId === inv.id}
                    onClick={() => void handleRespondInvite(inv, false)}
                  >
                    Decline
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {createMode && (
        <form className="org-card org-form" onSubmit={e => void handleCreateSubmit(e)}>
          <div className="org-hero-card" style={{ border: 0, padding: 0 }}>
            <div>
              <p className="org-eyebrow">
                {createMode.kind === 'child'
                  ? `Child of ${createMode.parent.name}`
                  : 'New Organization Workspace'}
              </p>
              <h3>
                {createMode.kind === 'child'
                  ? 'Create Club, Committee or Placement Cell'
                  : 'Create Organization'}
              </h3>
            </div>
            <button
              type="button"
              className="org-btn-secondary"
              onClick={() => setCreateMode(null)}
            >
              Cancel
            </button>
          </div>

          {createError && (
            <div className="org-error-banner" role="alert">
              <span>{createError}</span>
            </div>
          )}

          <div className="org-form-grid">
            <div className="org-field">
              <label htmlFor="org-create-name">Organization name</label>
              <input
                id="org-create-name"
                required
                value={createName}
                onChange={e => {
                  const val = e.target.value
                  setCreateName(val)
                  if (!slugTouched) setCreateSlug(normalizeOrgSlug(val))
                }}
                placeholder="e.g. COEP Robotics Club"
              />
            </div>

            <div className="org-field">
              <label htmlFor="org-create-slug">Workspace handle (slug)</label>
              <input
                id="org-create-slug"
                value={createSlug}
                onChange={e => {
                  setSlugTouched(true)
                  setCreateSlug(normalizeOrgSlug(e.target.value))
                }}
                placeholder="coep-robotics-club"
              />
              <small>Lowercase letters, numbers, and hyphens (min 3 characters).</small>
            </div>

            <div className="org-field">
              <label htmlFor="org-create-type">Organization type</label>
              <select
                id="org-create-type"
                value={createType}
                onChange={e => setCreateType(e.target.value as OrgType)}
              >
                {(createMode.kind === 'child' ? CHILD_ORG_TYPES : ORG_TYPES).map(t => (
                  <option key={t} value={t}>
                    {ORG_TYPE_LABELS[t]}
                  </option>
                ))}
              </select>
            </div>

            {createMode.kind === 'root' && (
              <div className="org-field">
                <label htmlFor="org-create-college">Linked college (optional)</label>
                <select
                  id="org-create-college"
                  value={createCollegeId}
                  onChange={e => setCreateCollegeId(e.target.value)}
                >
                  <option value="">Independent / No college link</option>
                  {colleges.map(c => (
                    <option key={c.id} value={c.id}>
                      {c.short_name ? `${c.short_name} — ${c.name}` : c.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="org-field">
              <label htmlFor="org-create-website">Website URL (optional)</label>
              <input
                id="org-create-website"
                type="url"
                value={createWebsite}
                onChange={e => setCreateWebsite(e.target.value)}
                placeholder="https://example.org"
              />
            </div>

            <div className="org-field">
              <label htmlFor="org-create-email">Contact email (optional)</label>
              <input
                id="org-create-email"
                type="email"
                value={createEmail}
                onChange={e => setCreateEmail(e.target.value)}
                placeholder="team@example.org"
              />
            </div>
          </div>

          <div className="org-field">
            <label htmlFor="org-create-desc">About</label>
            <textarea
              id="org-create-desc"
              rows={3}
              value={createDesc}
              onChange={e => setCreateDesc(e.target.value)}
              placeholder="Briefly describe what your organization does on CAMPUS."
            />
          </div>

          <div className="org-btn-row">
            <button type="submit" className="org-btn-primary" disabled={createBusy}>
              {createBusy ? 'Creating…' : 'Create Workspace'}
            </button>
          </div>
        </form>
      )}

      {loading && organizations.length === 0 ? (
        <div className="org-card" role="status">
          <p className="org-muted">Loading your organizations…</p>
        </div>
      ) : organizations.length === 0 ? (
        <div className="org-card">
          <h3>No organization workspaces yet</h3>
          <p className="org-muted">
            Create a college, club, committee, placement cell, company, startup, or organizer
            workspace to collaborate with your team. Organizations start unverified in Pass 1.
          </p>
        </div>
      ) : (
        <>
          <div className="org-org-strip" data-no-page-swipe="true">
            {organizations.map(org => (
              <button
                key={org.id}
                type="button"
                className={`org-pill-btn${selectedOrg?.id === org.id ? ' active' : ''}`}
                onClick={() => setSelectedOrgId(org.id)}
              >
                <Building2 size={14} />
                <span>{org.name}</span>
              </button>
            ))}
          </div>

          {selectedOrg && (
            <div className="org-card">
              {selectedOrg.cover_url && (
                <img
                  src={selectedOrg.cover_url}
                  alt={`${selectedOrg.name} cover`}
                  className="org-cover-preview"
                />
              )}

              <div className="org-hero-card" style={{ border: 0, padding: 0 }}>
                <div className="org-list-user">
                  <span className="ws-avatar" style={{ width: 46, height: 46, fontSize: 15 }}>
                    {selectedOrg.logo_url ? (
                      <img src={selectedOrg.logo_url} alt={selectedOrg.name} />
                    ) : (
                      orgInitials(selectedOrg.name)
                    )}
                  </span>
                  <div>
                    <h3>{selectedOrg.name}</h3>
                    <p className="org-muted">
                      @{selectedOrg.slug} · {ORG_TYPE_LABELS[selectedOrg.org_type]}
                      {selectedOrg.parent_org_name ? ` · Under ${selectedOrg.parent_org_name}` : ''}
                    </p>
                    <div className="org-badges">
                      <span
                        className={`org-badge${
                          selectedOrg.verification_status === 'verified' ? ' verified' : ''
                        }`}
                      >
                        <ShieldCheck size={12} />
                        {ORG_VERIFICATION_LABELS[selectedOrg.verification_status]}
                      </span>
                      <span className="org-badge role">
                        Your role: {ORG_ROLE_LABELS[selectedOrg.my_role ?? 'viewer']}
                      </span>
                      {typeof selectedOrg.member_count === 'number' && (
                        <span className="org-badge">
                          <Users size={12} /> {selectedOrg.member_count} active
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="org-btn-row">
                  {activeWorkspace.kind === 'org' && activeWorkspace.orgId === selectedOrg.id ? (
                    <span className="org-badge verified">
                      <CheckCircle2 size={12} /> Active Workspace
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="org-btn-primary"
                      onClick={() =>
                        onSelectWorkspace({ kind: 'org', orgId: selectedOrg.id })
                      }
                    >
                      Use This Workspace
                    </button>
                  )}
                  {canCreateChildWorkspace(selectedOrg) && (
                    <button
                      type="button"
                      className="org-btn-secondary"
                      onClick={() => openCreateForm({ kind: 'child', parent: selectedOrg })}
                    >
                      <FolderTree size={14} /> Add Child Unit
                    </button>
                  )}
                </div>
              </div>

              <div className="org-tabs" role="tablist" style={{ marginTop: 14 }}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'overview'}
                  className={`org-tab${tab === 'overview' ? ' active' : ''}`}
                  onClick={() => setTab('overview')}
                >
                  Overview
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'details'}
                  className={`org-tab${tab === 'details' ? ' active' : ''}`}
                  onClick={() => setTab('details')}
                >
                  <Pencil size={13} style={{ marginRight: 5 }} />
                  Profile
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'team'}
                  className={`org-tab${tab === 'team' ? ' active' : ''}`}
                  onClick={() => setTab('team')}
                >
                  <Users size={13} style={{ marginRight: 5 }} />
                  Members ({members.filter(m => m.status === 'active').length || selectedOrg.member_count || 1})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'events'}
                  className={`org-tab${tab === 'events' ? ' active' : ''}`}
                  onClick={() => setTab('events')}
                >
                  <CalendarDays size={13} style={{ marginRight: 5 }} />
                  Events
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'careers'}
                  className={`org-tab${tab === 'careers' ? ' active' : ''}`}
                  onClick={() => setTab('careers')}
                >
                  <BriefcaseBusiness size={13} style={{ marginRight: 5 }} />
                  Careers
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'billing'}
                  className={`org-tab${tab === 'billing' ? ' active' : ''}`}
                  onClick={() => setTab('billing')}
                >
                  <CreditCard size={13} style={{ marginRight: 5 }} />
                  Billing & Plans
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'verification'}
                  className={`org-tab${tab === 'verification' ? ' active' : ''}`}
                  onClick={() => setTab('verification')}
                >
                  <ShieldCheck size={13} style={{ marginRight: 5 }} />
                  Verification
                </button>
              </div>

              {tab === 'events' && (
                <OrgEventsPanel
                  organization={selectedOrg}
                  currentUserId={currentUserId}
                  myCollegeId={myCollegeId}
                  colleges={colleges}
                  flash={flash}
                />
              )}

              {tab === 'careers' && (
                <OrgCareersPanel
                  organization={selectedOrg}
                  colleges={colleges}
                  notify={flash}
                />
              )}

              {tab === 'billing' && (
                <OrgBillingPanel
                  organization={selectedOrg}
                  notify={flash}
                />
              )}

              {tab === 'verification' && (
                <OrgVerificationPanel
                  organization={selectedOrg}
                  currentUserId={currentUserId}
                  onRefreshOrganizations={onRefresh}
                  flash={flash}
                />
              )}

              {tab === 'overview' && (
                <div style={{ marginTop: 14 }}>
                  <p className="org-muted">
                    {selectedOrg.description || 'No description added yet.'}
                  </p>
                  <div className="org-meta-grid">
                    <div className="org-meta-tile">
                      <small>College Link</small>
                      <b>{selectedOrg.college_name || 'Independent / None'}</b>
                    </div>
                    <div className="org-meta-tile">
                      <small>Website</small>
                      <b>
                        {selectedOrg.website_url ? (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                            <Globe size={13} /> {selectedOrg.website_url}
                          </span>
                        ) : (
                          'Not set'
                        )}
                      </b>
                    </div>
                    <div className="org-meta-tile">
                      <small>Contact Email</small>
                      <b>
                        {selectedOrg.contact_email ? (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                            <Mail size={13} /> {selectedOrg.contact_email}
                          </span>
                        ) : (
                          'Not set'
                        )}
                      </b>
                    </div>
                  </div>
                </div>
              )}

              {tab === 'details' && (
                <form className="org-form" style={{ marginTop: 14 }} onSubmit={e => void handleSaveDetails(e)}>
                  {!canManageOrg(selectedOrg.my_role) && (
                    <p className="org-muted">
                      Only organization owners and admins can edit profile details.
                    </p>
                  )}
                  {saveError && (
                    <div className="org-error-banner" role="alert">
                      <span>{saveError}</span>
                    </div>
                  )}
                  <div className="org-form-grid">
                    <div className="org-field">
                      <label htmlFor="org-edit-name">Organization name</label>
                      <input
                        id="org-edit-name"
                        disabled={!canManageOrg(selectedOrg.my_role) || saveBusy}
                        value={editName}
                        onChange={e => setEditName(e.target.value)}
                      />
                    </div>
                    <div className="org-field">
                      <label htmlFor="org-edit-website">Website URL</label>
                      <input
                        id="org-edit-website"
                        disabled={!canManageOrg(selectedOrg.my_role) || saveBusy}
                        value={editWebsite}
                        onChange={e => setEditWebsite(e.target.value)}
                        placeholder="https://..."
                      />
                    </div>
                    <div className="org-field">
                      <label htmlFor="org-edit-email">Contact email</label>
                      <input
                        id="org-edit-email"
                        disabled={!canManageOrg(selectedOrg.my_role) || saveBusy}
                        value={editEmail}
                        onChange={e => setEditEmail(e.target.value)}
                        placeholder="team@example.org"
                      />
                    </div>
                    <div className="org-field">
                      <label htmlFor="org-edit-logo">Logo URL</label>
                      <input
                        id="org-edit-logo"
                        disabled={!canManageOrg(selectedOrg.my_role) || saveBusy || clearLogo}
                        value={editLogoUrl}
                        onChange={e => setEditLogoUrl(e.target.value)}
                        placeholder="https://..."
                      />
                      {canManageOrg(selectedOrg.my_role) && selectedOrg.logo_url && (
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 500 }}>
                          <input
                            type="checkbox"
                            style={{ width: 'auto' }}
                            checked={clearLogo}
                            onChange={e => setClearLogo(e.target.checked)}
                          />
                          Remove current logo
                        </label>
                      )}
                    </div>
                    <div className="org-field">
                      <label htmlFor="org-edit-cover">Cover image URL</label>
                      <input
                        id="org-edit-cover"
                        disabled={!canManageOrg(selectedOrg.my_role) || saveBusy || clearCover}
                        value={editCoverUrl}
                        onChange={e => setEditCoverUrl(e.target.value)}
                        placeholder="https://..."
                      />
                      {canManageOrg(selectedOrg.my_role) && selectedOrg.cover_url && (
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 500 }}>
                          <input
                            type="checkbox"
                            style={{ width: 'auto' }}
                            checked={clearCover}
                            onChange={e => setClearCover(e.target.checked)}
                          />
                          Remove current cover
                        </label>
                      )}
                    </div>
                  </div>
                  <div className="org-field">
                    <label htmlFor="org-edit-desc">Description</label>
                    <textarea
                      id="org-edit-desc"
                      rows={3}
                      disabled={!canManageOrg(selectedOrg.my_role) || saveBusy}
                      value={editDesc}
                      onChange={e => setEditDesc(e.target.value)}
                    />
                  </div>
                  {canManageOrg(selectedOrg.my_role) && (
                    <div className="org-btn-row">
                      <button type="submit" className="org-btn-primary" disabled={saveBusy}>
                        {saveBusy ? 'Saving…' : 'Save Organization Profile'}
                      </button>
                    </div>
                  )}
                </form>
              )}

              {tab === 'team' && (
                <div style={{ marginTop: 14 }}>
                  {canManageOrg(selectedOrg.my_role) && (
                    <form
                      className="org-form"
                      style={{ marginBottom: 14 }}
                      onSubmit={e => void handleInviteSubmit(e)}
                    >
                      {inviteError && (
                        <div className="org-error-banner" role="alert">
                          <span>{inviteError}</span>
                        </div>
                      )}
                      <div className="org-form-grid">
                        <div className="org-field">
                          <label htmlFor="org-invite-target">Invite member (@username or email)</label>
                          <input
                            id="org-invite-target"
                            value={inviteTarget}
                            onChange={e => setInviteTarget(e.target.value)}
                            placeholder="@username or member@example.com"
                            disabled={inviteBusy}
                          />
                        </div>
                        <div className="org-field">
                          <label htmlFor="org-invite-role">Role</label>
                          <select
                            id="org-invite-role"
                            value={inviteRole}
                            onChange={e => setInviteRole(e.target.value as OrgInviteRole)}
                            disabled={inviteBusy}
                          >
                            {(['admin', 'event_manager', 'recruiter', 'reviewer', 'interviewer', 'editor', 'viewer'] as OrgInviteRole[]).map(r => (
                              <option key={r} value={r}>
                                {ORG_ROLE_LABELS[r]}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                      <div className="org-btn-row">
                        <button type="submit" className="org-btn-primary" disabled={inviteBusy}>
                          <UserPlus size={14} /> {inviteBusy ? 'Inviting…' : 'Send Invite'}
                        </button>
                      </div>
                    </form>
                  )}

                  {membersError && (
                    <div className="org-error-banner" role="alert">
                      <span>{membersError}</span>
                    </div>
                  )}

                  {membersLoading && members.length === 0 ? (
                    <p className="org-muted">Loading team roster…</p>
                  ) : (
                    <div className="org-list">
                      {members.map(member => {
                        const isSelf = member.user_id === currentUserId
                        const canChangeRole =
                          canManageOrg(selectedOrg.my_role) &&
                          member.status === 'active' &&
                          canAssignOrgRole(selectedOrg.my_role, member.role, member.role)
                        const canRemove =
                          (isSelf ||
                            (canManageOrg(selectedOrg.my_role) &&
                              (selectedOrg.my_role === 'owner' || member.role !== 'owner'))) &&
                          member.status !== 'revoked'

                        return (
                          <div className="org-list-row" key={member.id}>
                            <div className="org-list-user">
                              <span className="ws-avatar">
                                {member.avatar_url ? (
                                  <img
                                    src={member.avatar_url}
                                    alt={member.full_name || member.username || 'Member'}
                                  />
                                ) : (
                                  orgInitials(member.full_name || member.username || 'MB')
                                )}
                              </span>
                              <div className="org-list-user-copy">
                                <b>
                                  {member.full_name || `@${member.username || 'member'}`}
                                  {isSelf ? ' (You)' : ''}
                                </b>
                                <small>
                                  @{member.username || 'user'} · {ORG_ROLE_LABELS[member.role]} ·{' '}
                                  {member.status}
                                </small>
                              </div>
                            </div>

                            <div className="org-btn-row">
                              {canChangeRole ? (
                                <select
                                  aria-label={`Role for ${member.full_name || member.username}`}
                                  value={member.role}
                                  disabled={busyActionId === member.user_id}
                                  onChange={e =>
                                    void handleRoleChange(member, e.target.value as OrgMemberRole)
                                  }
                                  style={{
                                    borderRadius: 8,
                                    border: '1px solid var(--line-strong)',
                                    padding: '6px 8px',
                                    background: 'var(--surface)',
                                    color: 'var(--ink)',
                                  }}
                                >
                                  {ORG_MEMBER_ROLES.filter(r =>
                                    canAssignOrgRole(selectedOrg.my_role, member.role, r),
                                  ).map(r => (
                                    <option key={r} value={r}>
                                      {ORG_ROLE_LABELS[r]}
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <span className="org-badge">{ORG_ROLE_LABELS[member.role]}</span>
                              )}

                              {canRemove && (
                                <button
                                  type="button"
                                  className="org-btn-danger"
                                  disabled={busyActionId === member.user_id}
                                  onClick={() => void handleRemoveMember(member)}
                                  title={isSelf ? 'Leave organization' : 'Remove member'}
                                >
                                  {isSelf ? <LogOut size={13} /> : <Trash2 size={13} />}
                                  <span>{isSelf ? 'Leave' : 'Remove'}</span>
                                </button>
                              )}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}

                  {outgoingInvites.length > 0 && canManageOrg(selectedOrg.my_role) && (
                    <div style={{ marginTop: 14 }}>
                      <h4 style={{ margin: '0 0 8px', fontSize: 13 }}>
                        Pending Outgoing Invites ({outgoingInvites.length})
                      </h4>
                      <div className="org-list">
                        {outgoingInvites.map(inv => (
                          <div className="org-list-row" key={inv.id}>
                            <div className="org-list-user-copy">
                              <b>
                                {inv.target_name ||
                                  (inv.target_username ? `@${inv.target_username}` : inv.invited_email)}
                              </b>
                              <small>Role: {ORG_ROLE_LABELS[inv.role]} · Pending acceptance</small>
                            </div>
                            <button
                              type="button"
                              className="org-btn-secondary"
                              disabled={busyActionId === inv.id}
                              onClick={() => void handleRevokeInvite(inv.id)}
                            >
                              Revoke
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </section>
  )
}

export default OrgStudio
