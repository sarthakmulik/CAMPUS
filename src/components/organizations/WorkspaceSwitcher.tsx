import { useEffect, useRef, useState } from 'react'
import { Building2, Check, ChevronDown, Plus, RefreshCw, Sparkles, UserRound } from 'lucide-react'
import {
  ORG_ROLE_LABELS,
  ORG_TYPE_LABELS,
  type ActiveWorkspace,
  type Organization,
} from '../../lib/organizations'

export type WorkspaceSwitcherProps = {
  studentName: string
  studentSubtitle?: string
  studentAvatarUrl?: string | null
  organizations: Organization[]
  activeWorkspace: ActiveWorkspace
  loading?: boolean
  error?: string | null
  pendingInvitesCount?: number
  onSelectWorkspace: (next: ActiveWorkspace) => void
  onOpenStudio: () => void
  onOpenCreate: () => void
  onRetry?: () => void
}

function orgInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return 'OR'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase()
}

export function WorkspaceSwitcher({
  studentName,
  studentSubtitle = 'Personal campus account',
  studentAvatarUrl,
  organizations,
  activeWorkspace,
  loading = false,
  error = null,
  pendingInvitesCount = 0,
  onSelectWorkspace,
  onOpenStudio,
  onOpenCreate,
  onRetry,
}: WorkspaceSwitcherProps) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)

  const activeOrg =
    activeWorkspace.kind === 'org'
      ? organizations.find(o => o.id === activeWorkspace.orgId) ?? null
      : null

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open])

  const triggerTitle = activeOrg ? activeOrg.name : studentName || 'Student workspace'
  const triggerSub = activeOrg
    ? `${ORG_ROLE_LABELS[activeOrg.my_role ?? 'viewer']} · ${ORG_TYPE_LABELS[activeOrg.org_type]}`
    : studentSubtitle

  return (
    <div className="ws-switcher" ref={rootRef}>
      <button
        type="button"
        className="ws-trigger"
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen(v => !v)}
        title={`Switch workspace (${triggerTitle})`}
      >
        <span className="ws-avatar">
          {activeOrg ? (
            activeOrg.logo_url ? (
              <img src={activeOrg.logo_url} alt={activeOrg.name} />
            ) : (
              orgInitials(activeOrg.name)
            )
          ) : studentAvatarUrl ? (
            <img src={studentAvatarUrl} alt={studentName} />
          ) : (
            <UserRound size={15} />
          )}
        </span>
        <span className="ws-trigger-copy">
          <b>{triggerTitle}</b>
          <small>{triggerSub}</small>
        </span>
        {pendingInvitesCount > 0 && (
          <i className="ws-invite-dot" title={`${pendingInvitesCount} pending invitation(s)`}>
            {pendingInvitesCount > 9 ? '9+' : pendingInvitesCount}
          </i>
        )}
        <ChevronDown size={15} className={`ws-caret${open ? ' open' : ''}`} />
      </button>

      {open && (
        <div className="ws-menu" role="menu" aria-label="Workspace switcher">
          <div className="ws-menu-section">Personal</div>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={!activeOrg}
            className={`ws-option${!activeOrg ? ' active' : ''}`}
            onClick={() => {
              onSelectWorkspace({ kind: 'student' })
              setOpen(false)
            }}
          >
            <span className="ws-avatar">
              {studentAvatarUrl ? (
                <img src={studentAvatarUrl} alt={studentName} />
              ) : (
                <UserRound size={14} />
              )}
            </span>
            <span className="ws-option-copy">
              <b>{studentName || 'Student'}</b>
              <small>Personal profile</small>
            </span>
            {!activeOrg && <Check size={14} />}
          </button>

          <div className="ws-menu-section">Organizations</div>
          {loading && organizations.length === 0 ? (
            <div className="ws-menu-state" role="status">
              <span>Loading workspaces…</span>
            </div>
          ) : error ? (
            <div className="ws-menu-state" role="alert">
              <span>{error}</span>
              {onRetry && (
                <button type="button" className="ws-role-chip" onClick={onRetry}>
                  <RefreshCw size={11} /> Retry
                </button>
              )}
            </div>
          ) : organizations.length === 0 ? (
            <div className="ws-menu-state">
              <span>No organizations yet</span>
            </div>
          ) : (
            organizations.map(org => {
              const selected = activeOrg?.id === org.id
              return (
                <button
                  key={org.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  className={`ws-option${selected ? ' active' : ''}`}
                  onClick={() => {
                    onSelectWorkspace({ kind: 'org', orgId: org.id })
                    setOpen(false)
                  }}
                >
                  <span className="ws-avatar">
                    {org.logo_url ? (
                      <img src={org.logo_url} alt={org.name} />
                    ) : (
                      orgInitials(org.name)
                    )}
                  </span>
                  <span className="ws-option-copy">
                    <b>{org.name}</b>
                    <small>{ORG_TYPE_LABELS[org.org_type]}</small>
                  </span>
                  <span className="ws-role-chip">
                    {ORG_ROLE_LABELS[org.my_role ?? 'viewer']}
                  </span>
                </button>
              )
            })
          )}

          <div className="ws-menu-footer">
            <button
              type="button"
              className="ws-action-btn"
              onClick={() => {
                setOpen(false)
                onOpenStudio()
              }}
            >
              <Building2 size={14} />
              <span>Open Org Studio</span>
              {pendingInvitesCount > 0 && (
                <i className="ws-invite-dot">{pendingInvitesCount}</i>
              )}
            </button>
            <button
              type="button"
              className="ws-action-btn"
              onClick={() => {
                setOpen(false)
                onOpenCreate()
              }}
            >
              <Plus size={14} />
              <span>Create Organization</span>
              <Sparkles size={12} style={{ marginLeft: 'auto', opacity: 0.7 }} />
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

export default WorkspaceSwitcher
