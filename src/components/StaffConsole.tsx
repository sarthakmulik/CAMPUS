import { useCallback, useEffect, useState } from 'react'
import { useAuth } from '../lib/auth'
import { supabase } from '../lib/supabase'
import {
  ShieldCheck, LayoutDashboard, Users, Building2, Megaphone, ScrollText,
  Ban, RotateCcw, Crown, Search, UserCog, AlertCircle, Clock,
  Flag, AlertTriangle, EyeOff, Eye, Check, X, Sparkles, SlidersHorizontal,
  FileSearch, Image as ImageIcon, Download, Trash2, RefreshCw, ChevronRight,
  Activity, BellRing, Cpu, Layers, BadgeCheck, CreditCard,
} from 'lucide-react'
import { AdsAdmin } from './AdsAdmin'
import { StaffOrgVerificationTab } from './organizations/StaffOrgVerificationTab'
import { StaffFinanceTab } from './organizations/StaffFinanceTab'
import { listOrgVerificationRequests } from '../lib/organizations'
import AvatarImage from './AvatarImage'
import { useSignedMedia } from '../lib/signedMedia'
import * as telemetry from '../lib/telemetry'
import { DEFAULT_ALGORITHM_WEIGHTS } from '../lib/algorithm/ranker'
import {
  StaffAccountRow, StaffAuditRow, Profile, ModerationReportRow,
  loadStaffRoster, loadStaffAudit, findStaffTargets, staffRpc, friendlyMessage,
  loadStaffReports, loadStaffReportCounts, fetchStaffPostContent, StaffPostContent,
  DirectoryStats, CollegeRequest, fetchDirectoryStats, listCollegeRequests, reviewCollegeRequest,
  pulseAdminAiGet, pulseAdminAiSet, pulseAdminEventsStats, pulseAdminMaintenance,
  pulseAdminPushQuiz, pulseGenerateQuiz,
  pulseAdminNotifyStats, pulseAdminTestPush,
  type PulseAdminAiSettings, type PulseAdminEventsStats as PulseEventsStats,
  type PulseNotifyStats,
} from '../lib/db'

/**
 * Staff Console — platform back-office for CAMPUS admins & owners.
 * Organizes operations into clear tabs, concise KPI tiles, and clean controls.
 */

const TABS = [
  { key: 'dashboard', label: 'Overview', icon: LayoutDashboard },
  { key: 'moderation', label: 'Moderation', icon: Flag },
  { key: 'people', label: 'People', icon: Users },
  { key: 'colleges', label: 'Colleges', icon: Building2 },
  { key: 'org_verification', label: 'Organization Verification', icon: BadgeCheck },
  { key: 'finance', label: 'Finance & Billing', icon: CreditCard },
  { key: 'pulse', label: 'Pulse Studio', icon: Sparkles },
  { key: 'algorithm', label: 'Algorithm & AI', icon: SlidersHorizontal },
  { key: 'advertising', label: 'Advertising', icon: Megaphone },
  { key: 'staff', label: 'Team & Audit', icon: ScrollText },
] as const

type TabKey = typeof TABS[number]['key']

function errText(err: unknown, fallback = 'The request failed.'): string {
  if (err instanceof Error && err.message) return err.message
  if (err && typeof err === 'object' && 'message' in err) {
    const msg = friendlyMessage(err)
    if (msg) return msg
  }
  return fallback
}

function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime()
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  return `${days}d ago`
}

function initialsFor(name: string | null, fallback: string): string {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean)
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase()
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return fallback.slice(0, 2).toUpperCase() || 'CM'
}

type StaffOps = {
  ads: boolean
  suspend: boolean
  provision: boolean
  warn: boolean
  act: boolean
  pulse: boolean
  orgVerify: boolean
  finance: boolean
}

export function StaffConsole({
  flash,
  initialRoute = null,
  onConsumeRoute,
}: {
  flash: (message: string) => void
  initialRoute?: { tab?: TabKey; verifRequestId?: string | null } | null
  onConsumeRoute?: () => void
}) {
  const [tab, setTab] = useState<TabKey>(initialRoute?.tab ?? 'dashboard')
  const [pendingVerifRequestId, setPendingVerifRequestId] = useState<string | null>(
    initialRoute?.verifRequestId ?? null,
  )

  useEffect(() => {
    if (!initialRoute) return
    if (initialRoute.tab) setTab(initialRoute.tab)
    if (initialRoute.verifRequestId !== undefined) {
      setPendingVerifRequestId(initialRoute.verifRequestId)
    }
    onConsumeRoute?.()
  }, [initialRoute, onConsumeRoute])
  const [roster, setRoster] = useState<StaffAccountRow[] | null>(null)
  const [audit, setAudit] = useState<StaffAuditRow[] | null>(null)
  const [ops, setOps] = useState<StaffOps | null>(null)
  const [openReportsCount, setOpenReportsCount] = useState<number>(0)
  const [pendingOrgVerifCount, setPendingOrgVerifCount] = useState<number>(0)
  const [loadingShell, setLoadingShell] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [refreshTick, setRefreshTick] = useState(0)

  const auth = useAuth()
  const isSuper = auth.profile?.role === 'super_admin'

  useEffect(() => {
    let cancelled = false
    const run = async () => {
      setLoadingShell(true)
      setError(null)
      try {
        const [rosterRows, auditRows, adsOp, suspendOp, provisionOp, warnOp, actOp, pulseOp, orgVerifyOp, financeOp, reportCounts] = await Promise.all([
          loadStaffRoster(),
          loadStaffAudit(80),
          staffRpc('has_op', { p_op: 'ads.view' }),
          staffRpc('has_op', { p_op: 'moderation.suspend' }),
          staffRpc('has_op', { p_op: 'staff.provision' }),
          staffRpc('has_op', { p_op: 'moderation.warn' }),
          staffRpc('has_op', { p_op: 'moderation.act' }),
          staffRpc('has_op', { p_op: 'pulse.admin' }),
          staffRpc('can_review_org_verification', {}).catch(() => false),
          staffRpc('can_access_staff_finance', { p_op: 'finance.read' }).catch(() => false),
          loadStaffReportCounts().catch(() => null),
        ])
        if (cancelled) return
        const canVerifyOrgs = orgVerifyOp === true
        setRoster(rosterRows)
        setAudit(auditRows)
        setOps({
          ads: adsOp === true,
          suspend: suspendOp === true,
          provision: provisionOp === true,
          warn: warnOp === true,
          act: actOp === true,
          pulse: pulseOp === true,
          orgVerify: canVerifyOrgs,
          finance: financeOp === true,
        })
        if (reportCounts && typeof reportCounts.open === 'number') {
          setOpenReportsCount(reportCounts.open)
        }
        if (canVerifyOrgs) {
          void listOrgVerificationRequests('pending', '', 50)
            .then(list => { if (!cancelled) setPendingOrgVerifCount(list.length) })
            .catch(() => {})
        } else {
          setPendingOrgVerifCount(0)
        }
      } catch (err) {
        if (cancelled) return
        setError(errText(err, 'Staff console data failed to load.'))
        setRoster([])
        setAudit([])
      } finally {
        if (!cancelled) setLoadingShell(false)
      }
    }
    void run()
    return () => { cancelled = true }
  }, [refreshTick])

  const activeStaffCount = roster?.filter(r => r.is_active).length ?? 0

  return (
    <section className="staff-wrap">
      <header className="staff-hero">
        <span className="staff-hero-seal"><ShieldCheck size={20}/></span>
        <div className="staff-hero-copy">
          <div className="staff-hero-title">
            <b>Staff Console</b>
            <span className="staff-role-badge">
              {isSuper && <Crown size={11}/>}
              {isSuper ? 'Owner' : 'Admin'}
            </span>
          </div>
          <small>CAMPUS HQ · {activeStaffCount} active team · audited workspace</small>
        </div>
        <button
          className="staff-ghost"
          onClick={() => setRefreshTick(t => t + 1)}
          disabled={busy || loadingShell}
        >
          <RefreshCw size={14} className={loadingShell ? 'staff-spin' : undefined}/>
          <span>Refresh</span>
        </button>
      </header>

      <nav className="staff-tabs" role="tablist" aria-label="Staff console sections">
        {TABS.map(({ key, label, icon: Icon }) => (
          <button
            key={key}
            role="tab"
            aria-selected={tab === key}
            className={`staff-tab ${tab === key ? 'selected' : ''}`}
            onClick={() => setTab(key)}
          >
            <Icon size={15}/>
            <span>{label}</span>
            {key === 'moderation' && openReportsCount > 0 && (
              <span className="staff-tab-badge">{openReportsCount}</span>
            )}
            {key === 'org_verification' && pendingOrgVerifCount > 0 && (
              <span className="staff-tab-badge">{pendingOrgVerifCount}</span>
            )}
          </button>
        ))}
      </nav>

      {error && (
        <div className="staff-error" role="alert">
          <AlertCircle size={16}/>
          <span>{error}</span>
        </div>
      )}

      {tab === 'dashboard' && (
        <DashboardTab
          roster={roster}
          audit={audit}
          openReportsCount={openReportsCount}
          onNavigate={setTab}
        />
      )}
      {tab === 'people' && (
        <PeopleTab ops={ops} busy={busy} setBusy={setBusy} flash={flash} bump={() => setRefreshTick(t => t + 1)}/>
      )}
      {tab === 'moderation' && (
        <ModerationTab ops={ops} busy={busy} setBusy={setBusy} flash={flash} bump={() => setRefreshTick(t => t + 1)}/>
      )}
      {tab === 'advertising' && (ops?.ads
        ? <div className="staff-embed"><AdsAdmin flash={flash}/></div>
        : <div className="staff-empty">Your staff scopes do not include the advertising namespace.</div>)}
      {tab === 'pulse' && (ops?.pulse
        ? <PulseAdminTab busy={busy} setBusy={setBusy} flash={flash} bump={() => setRefreshTick(t => t + 1)}/>
        : <div className="staff-empty">Your staff scopes do not include the pulse namespace.</div>)}
      {tab === 'algorithm' && (
        <AlgorithmAdminTab busy={busy} setBusy={setBusy} flash={flash}/>
      )}
      {tab === 'colleges' && <CollegesTab flash={flash}/>}
      {tab === 'org_verification' && (ops?.orgVerify
        ? <StaffOrgVerificationTab
            busy={busy}
            setBusy={setBusy}
            flash={flash}
            bump={() => setRefreshTick(t => t + 1)}
            initialRequestId={pendingVerifRequestId}
            onConsumeInitialRequest={() => setPendingVerifRequestId(null)}
          />
        : <div className="staff-empty">Your staff scopes do not include organization verification review.</div>)}
      {tab === 'finance' && (ops?.finance
        ? <StaffFinanceTab
            flash={flash}
            bump={() => setRefreshTick(t => t + 1)}
          />
        : <div className="staff-empty">Your staff scopes do not include financial administration.</div>)}
      {tab === 'staff' && (
        <>
          {(ops?.provision || ops) && (
            <StaffTab
              isSuper={isSuper}
              roster={roster}
              busy={busy}
              setBusy={setBusy}
              flash={flash}
              bump={() => setRefreshTick(t => t + 1)}
            />
          )}
          {audit && ops?.provision && <AuditPanel audit={audit}/>}
        </>
      )}
    </section>
  )
}

/* ---- Overview Dashboard -------------------------------------------------- */

function DashboardTab({
  roster,
  audit,
  openReportsCount,
  onNavigate,
}: {
  roster: StaffAccountRow[] | null
  audit: StaffAuditRow[] | null
  openReportsCount: number
  onNavigate: (tab: TabKey) => void
}) {
  const [suspended, setSuspended] = useState<number | null>(null)
  const [totalReports, setTotalReports] = useState<number | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        if (!supabase) return
        const [{ count: sCount, error: sErr }, { count: rCount, error: rErr }] = await Promise.all([
          supabase.from('profiles').select('id', { count: 'exact', head: true }).eq('account_status', 'suspended'),
          supabase.from('reports').select('id', { count: 'exact', head: true }),
        ])
        if (cancelled) return
        setSuspended(sErr ? -1 : (sCount ?? 0))
        setTotalReports(rErr ? -1 : (rCount ?? 0))
      } catch {
        if (!cancelled) { setSuspended(-1); setTotalReports(-1) }
      }
    })()
    return () => { cancelled = true }
  }, [])

  const activeStaff = roster?.filter(r => r.is_active).length ?? null
  const recent = audit?.slice(0, 6) ?? []

  return (
    <div className="staff-stack">
      <div className="staff-kpi-grid">
        <div className="staff-kpi">
          <div className="staff-kpi-top"><small>Open Reports</small><Flag size={15}/></div>
          <b>{openReportsCount}</b>
          <p>{totalReports !== null && totalReports >= 0 ? `${totalReports} total on file` : 'Moderation queue'}</p>
        </div>
        <div className="staff-kpi">
          <div className="staff-kpi-top"><small>Active Staff</small><ShieldCheck size={15}/></div>
          <b>{activeStaff ?? '—'}</b>
          <p>Provisioned operators</p>
        </div>
        <div className="staff-kpi">
          <div className="staff-kpi-top"><small>Suspended</small><Ban size={15}/></div>
          <b>{suspended === null ? '—' : suspended < 0 ? 'n/a' : suspended}</b>
          <p>Write-blocked members</p>
        </div>
      </div>

      <section className="staff-panel">
        <div className="staff-panel-head">
          <div className="staff-panel-title">
            <small>Quick Jump</small>
            <p>Jump straight into active queues and platform controls.</p>
          </div>
        </div>
        <div className="staff-quick-grid">
          <button type="button" className="staff-quick-card" onClick={() => onNavigate('moderation')}>
            <span className="staff-quick-icon"><Flag size={16}/></span>
            <span className="staff-quick-copy">
              <b>Moderation Queue</b>
              <small>{openReportsCount} open report{openReportsCount === 1 ? '' : 's'}</small>
            </span>
            <ChevronRight size={16} className="staff-quick-arrow"/>
          </button>
          <button type="button" className="staff-quick-card" onClick={() => onNavigate('colleges')}>
            <span className="staff-quick-icon"><Building2 size={16}/></span>
            <span className="staff-quick-copy">
              <b>Colleges Directory</b>
              <small>Review institution requests</small>
            </span>
            <ChevronRight size={16} className="staff-quick-arrow"/>
          </button>
          <button type="button" className="staff-quick-card" onClick={() => onNavigate('pulse')}>
            <span className="staff-quick-icon"><Sparkles size={16}/></span>
            <span className="staff-quick-copy">
              <b>Pulse Studio</b>
              <small>Content library, AI quizzes &amp; push</small>
            </span>
            <ChevronRight size={16} className="staff-quick-arrow"/>
          </button>
          <button type="button" className="staff-quick-card" onClick={() => onNavigate('algorithm')}>
            <span className="staff-quick-icon"><SlidersHorizontal size={16}/></span>
            <span className="staff-quick-copy">
              <b>Algorithm &amp; AI</b>
              <small>Live ranking weights &amp; dataset</small>
            </span>
            <ChevronRight size={16} className="staff-quick-arrow"/>
          </button>
        </div>
      </section>

      <section className="staff-panel">
        <div className="staff-panel-head">
          <div className="staff-panel-title">
            <small>Recent Staff Activity</small>
            <p>Latest immutable actions recorded by database RPCs.</p>
          </div>
          <button type="button" className="staff-ghost" onClick={() => onNavigate('staff')}>
            View full log
          </button>
        </div>
        {recent.length === 0 ? (
          <p className="staff-muted">No staff actions recorded yet.</p>
        ) : (
          <ul className="staff-mini-audit">
            {recent.map(row => (
              <li key={row.id}>
                <span className="staff-audit-badge">{row.action}</span>
                <div className="staff-audit-copy">
                  <div className="staff-audit-meta">
                    <b>{row.actor_username ? `@${row.actor_username}` : 'system'}</b>
                    <span>· {timeAgo(row.created_at)}</span>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

/* ---- People -------------------------------------------------------------- */

function PeopleTab({ ops, busy, setBusy, flash, bump }: {
  ops: { ads: boolean; suspend: boolean; provision: boolean } | null
  busy: boolean
  setBusy: (b: boolean) => void
  flash: (message: string) => void
  bump: () => void
}) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<Profile[] | null>(null)
  const [reason, setReason] = useState('')
  const [target, setTarget] = useState<Profile | null>(null)

  const search = async () => {
    setResults(null)
    try {
      setResults(await findStaffTargets(query))
    } catch (err) {
      flash(errText(err, 'Lookup failed.'))
    }
  }

  const act = async (row: Profile, action: 'suspend' | 'unsuspend') => {
    if (!ops?.suspend) { flash('Your scopes do not include moderation.suspend.'); return }
    setBusy(true)
    try {
      await staffRpc(action === 'suspend' ? 'member_suspend' : 'member_unsuspend',
        action === 'suspend' ? { p_user: row.id, p_reason: reason } : { p_user: row.id })
      flash(`@${row.username ?? 'profile'} ${action === 'suspend' ? 'suspended' : 'restored'} — audited.`)
      setReason('')
      setTarget(null)
      bump()
    } catch (err) {
      flash(errText(err, 'The action was rejected.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="staff-stack">
      <section className="staff-panel">
        <div className="staff-panel-title">
          <small>Member Lookup</small>
          <p>Search any CAMPUS account by username or display name to review status or suspend writes.</p>
        </div>
        <div className="staff-searchbar">
          <Search size={16}/>
          <input
            value={query}
            placeholder="Find a person by username or name…"
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') void search() }}
          />
          <button className="staff-btn primary" onClick={() => void search()} disabled={busy}>Search</button>
        </div>
        <label className="staff-reason">
          <span>Suspension note (optional, recorded in audit log)</span>
          <input value={reason} onChange={e => setReason(e.target.value)} placeholder="e.g. repeated guideline breaches"/>
        </label>
      </section>

      {results !== null && (results.length === 0
        ? <div className="staff-empty">No matching profiles found.</div>
        : (
          <div className="staff-people-list">
            {results.map(row => (
              <div key={row.id} className="staff-person">
                <div className="staff-person-main">
                  <span className="avatar small">
                    <AvatarImage src={row.avatar_url} fallback={initialsFor(row.display_name, '@' + (row.username ?? 'cm'))} />
                  </span>
                  <div className="staff-person-copy">
                    <b>{row.display_name?.trim() || (row.username ? `@${row.username}` : 'CAMPUS member')}</b>
                    <small>
                      {row.username ? `@${row.username}` : 'no username'} · {row.role}
                      {row.account_status === 'suspended' ? ' · SUSPENDED' : ''}
                    </small>
                  </div>
                </div>
                {row.role === 'member' && (row.account_status === 'suspended'
                  ? <button className="staff-btn" disabled={busy} onClick={() => void act(row, 'unsuspend')}>
                      <RotateCcw size={14}/> Unsuspend
                    </button>
                  : <button className="staff-btn danger" disabled={busy} onClick={() => setTarget(row)}>
                      <Ban size={14}/> Suspend
                    </button>)}
              </div>
            ))}
          </div>
        ))}

      {target && (
        <div className="staff-confirm">
          <b>Suspend @{target.username}?</b>
          <p>Writes (posts, comments, follows, chats, listings) become database-blocked immediately. Reversible anytime.</p>
          <div className="staff-confirm-actions">
            <button className="staff-btn danger" disabled={busy} onClick={() => void act(target, 'suspend')}>Confirm suspend</button>
            <button className="staff-btn neutral" onClick={() => setTarget(null)}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  )
}

/* ---- Moderation ---------------------------------------------------------- */

const REPORT_FILTERS = [
  { key: 'open', label: 'Open' },
  { key: 'reviewing', label: 'Reviewing' },
  { key: 'resolved', label: 'Resolved' },
  { key: 'dismissed', label: 'Dismissed' },
  { key: 'all', label: 'All' },
] as const

const SUBJECT_LABEL: Record<string, string> = {
  'post': 'POST',
  'person': 'PERSON',
  'post+person': 'POST + PERSON',
}

function StaffPostInspector({ postId }: { postId: string }) {
  const [state, setState] = useState<
    { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready'; post: StaffPostContent }
  >({ kind: 'loading' })

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const post = await fetchStaffPostContent(postId)
        if (!cancelled) setState({ kind: 'ready', post })
      } catch (err) {
        if (!cancelled) setState({ kind: 'error', message: errText(err) })
      }
    })()
    return () => { cancelled = true }
  }, [postId])

  if (state.kind === 'loading') return <p className="staff-muted">Fetching full content…</p>
  if (state.kind === 'error') return <p className="staff-inspect-err"><AlertCircle size={14}/>{state.message}</p>

  const post = state.post
  return (
    <div className="staff-inspect">
      <code>{post.body}</code>
      <StaffPostMedia urls={post.media_urls}/>
      <small>
        {post.is_anonymous
          ? 'anonymous post — author identity hidden by design'
          : `by ${post.author_name?.trim() || '@' + (post.author_username ?? '?')}${post.author_username ? ` (@${post.author_username})` : ''}`}
        {' · '}{post.is_published ? 'live' : 'hidden'}
        {post.edited_at ? ' · edited' : ''}
        {' · '}{timeAgo(post.created_at)}
      </small>
    </div>
  )
}

function StaffPostMedia({ urls }: { urls: string[] }) {
  const signed = useSignedMedia(urls.length ? urls : null)
  if (!urls.length) return null
  return (
    <div className="staff-mod-media">
      {signed.urls.map((u, i) => <img key={i} src={u} alt="" loading="lazy"/>)}
      {signed.blocked ? <small className="staff-mod-media-note">media unavailable right now</small> : null}
    </div>
  )
}

function ModerationTab({ ops, busy, setBusy, flash, bump }: {
  ops: StaffOps | null
  busy: boolean
  setBusy: (b: boolean) => void
  flash: (message: string) => void
  bump: () => void
}) {
  const [filter, setFilter] = useState<(typeof REPORT_FILTERS)[number]['key']>('open')
  const [counts, setCounts] = useState<Record<string, number> | null>(null)
  const [rows, setRows] = useState<ModerationReportRow[] | null>(null)
  const [rowsError, setRowsError] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [tick, setTick] = useState(0)
  const [target, setTarget] = useState<
    { kind: 'warn' | 'suspend'; row: ModerationReportRow } | null
  >(null)
  const [warnNote, setWarnNote] = useState('')
  const [inspectId, setInspectId] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      setRows(null)
      setRowsError(null)
      try {
        const result = await Promise.allSettled([
          loadStaffReportCounts(),
          loadStaffReports(filter),
        ])
        if (cancelled) return
        const c = result[0].status === 'fulfilled' ? result[0].value : null
        if (result[0].status === 'rejected') setRowsError(errText(result[0].reason))
        else setCounts(c as Record<string, number>)
        const r = result[1].status === 'fulfilled' ? result[1].value : null
        if (result[1].status === 'rejected') setRowsError(errText(result[1].reason))
        else setRows(r as ModerationReportRow[])
      } catch {
        if (!cancelled) { setRows([]); setCounts(null) }
      }
    })()
    return () => { cancelled = true }
  }, [filter, tick])

  const personOf = (row: ModerationReportRow) => row.reported_user_id ?? row.post_author_id

  const review = async (row: ModerationReportRow, status: string) => {
    if (!ops?.act) { flash('Your scopes do not include moderation.act.'); return }
    setBusy(true)
    try {
      await staffRpc('staff_report_review', {
        p_report: row.report_id, p_status: status, p_note: note || null,
      })
      flash(`Report filed as ${status} — audited.`)
      setNote('')
      setTick(t => t + 1)
      bump()
    } catch (err) {
      flash(errText(err))
    } finally {
      setBusy(false)
    }
  }

  const moderatePost = async (row: ModerationReportRow, unpublish: boolean) => {
    if (!ops?.act) { flash('Your scopes do not include moderation.act.'); return }
    setBusy(true)
    try {
      const state = await staffRpc('staff_moderate_post', {
        p_post: row.post_id, p_unpublish: unpublish, p_note: note || null,
      })
      flash(`Post is now ${String(state)} — audited.`)
      setNote('')
      setTick(t => t + 1)
      bump()
    } catch (err) {
      flash(errText(err))
    } finally {
      setBusy(false)
    }
  }

  const confirmWarn = async () => {
    if (!target || target.kind !== 'warn') return
    if (!warnNote.trim()) { flash('A warning needs a note — tell the member why.'); return }
    setBusy(true)
    try {
      await staffRpc('staff_warn_user', { p_user: personOf(target.row), p_note: warnNote.trim() })
      flash(`Warning delivered to @${target.row.reported_username ?? target.row.post_author_username ?? 'member'} — audited.`)
      setWarnNote('')
      setTarget(null)
      setTick(t => t + 1)
      bump()
    } catch (err) {
      flash(errText(err))
    } finally {
      setBusy(false)
    }
  }

  const confirmSuspend = async () => {
    if (!target || target.kind !== 'suspend') return
    setBusy(true)
    try {
      await staffRpc('member_suspend', { p_user: personOf(target.row), p_reason: note || null })
      flash('Member suspended — their writes are now database-blocked.')
      setNote('')
      setTarget(null)
      setTick(t => t + 1)
      bump()
    } catch (err) {
      flash(errText(err))
    } finally {
      setBusy(false)
    }
  }

  const open = filter === 'open' || filter === 'reviewing'

  return (
    <div className="staff-stack">
      <section className="staff-panel">
        <div className="staff-filterrow" role="tablist">
          {REPORT_FILTERS.map(f => (
            <button key={f.key} className={`staff-chip clickable ${filter === f.key ? 'selected' : ''}`}
              onClick={() => { setFilter(f.key); setInspectId(null) }}>
              {f.label}{counts?.[f.key] !== undefined ? ` · ${counts[f.key]}` : ''}
            </button>
          ))}
        </div>
        <label className="staff-reason">
          <span>Reviewer note (optional, recorded in the audit log)</span>
          <input value={note} onChange={e => setNote(e.target.value)} placeholder="context for the next reviewer…"/>
        </label>
      </section>

      {rowsError && <div className="staff-error"><AlertCircle size={16}/><span>{rowsError}</span></div>}

      {rows === null ? <p className="staff-muted">Loading queue…</p>
        : rows.length === 0
          ? <div className="staff-empty">Nothing in the {filter} queue right now.</div>
          : (
            <div className="staff-mod-list">
              {rows.map(row => {
                const personId = personOf(row)
                return (
                  <div key={row.report_id} className="staff-mod-card">
                    <div className="staff-mod-head">
                      <span className={`staff-subject ${row.subject_kind === 'person' ? 'soft' : ''}`}>{SUBJECT_LABEL[row.subject_kind]}</span>
                      <span className={`staff-status-pill s-${row.status}`}>{row.status}</span>
                      <small>{row.reporter_username ? `@${row.reporter_username}` : 'reporter gone'} · {timeAgo(row.created_at)}</small>
                    </div>
                    <b className="staff-mod-reason">{row.reason}</b>
                    {row.details ? <p className="staff-mod-details">“{row.details}”</p> : null}
                    {row.post_id && (
                      <div className="staff-mod-post">
                        <code>{row.post_excerpt}</code>
                        <small>
                          by {row.post_author_username ? `@${row.post_author_username}` : 'author hidden'}
                          {' · '}{row.post_is_published ? 'live' : 'hidden'} · {timeAgo(row.post_created_at ?? row.created_at)}
                        </small>
                        <div className="staff-mod-scope">
                          {row.post_community_name && <span className="staff-scope-pill community">{row.post_community_name}</span>}
                          {!row.post_community_name && (row.post_audience === 'college'
                            ? <span className="staff-scope-pill college">My College</span>
                            : <span className="staff-scope-pill">Everyone</span>)}
                          {row.post_has_media && <span className="staff-scope-pill media"><ImageIcon size={11}/> media</span>}
                          <button
                            type="button"
                            className="staff-scope-toggle"
                            onClick={() => setInspectId(inspectId === row.post_id ? null : row.post_id)}
                          >
                            <FileSearch size={12}/>{inspectId === row.post_id ? 'Hide content' : 'Inspect full post'}
                          </button>
                        </div>
                        {inspectId === row.post_id && <StaffPostInspector postId={row.post_id}/>}
                      </div>
                    )}
                    {row.reported_user_id && (
                      <small className="staff-mod-person">
                        {row.reported_name?.trim() || '@' + row.reported_username}
                        {row.reported_username ? ` (@${row.reported_username})` : ''}
                        {' · '}{row.reported_role}
                        {row.reported_account_status === 'suspended' ? ' · SUSPENDED' : ''}
                      </small>
                    )}
                    {row.reviewed_at && (
                      <small className="staff-mod-reviewed">
                        reviewed {timeAgo(row.reviewed_at)}{row.reviewed_by_username ? ` by @${row.reviewed_by_username}` : ''}
                      </small>
                    )}
                    <div className="staff-mod-actions">
                      {open ? (
                        <>
                          {ops?.act && (
                            <>
                              <button className="staff-btn neutral" disabled={busy} onClick={() => void review(row, 'dismissed')}>
                                <X size={14}/> Dismiss
                              </button>
                              <button className="staff-btn" disabled={busy} onClick={() => void review(row, 'resolved')}>
                                <Check size={14}/> Resolve
                              </button>
                              <button className="staff-btn warning" disabled={busy} onClick={() => { setTarget({ kind: 'warn', row }); setWarnNote(note) }}>
                                <AlertTriangle size={14}/> Warn
                              </button>
                            </>
                          )}
                          {ops?.suspend && personId && (
                            <button className="staff-btn danger" disabled={busy} onClick={() => setTarget({ kind: 'suspend', row })}>
                              <Ban size={14}/> Suspend
                            </button>
                          )}
                          {ops?.act && row.post_id && (
                            row.post_is_published
                              ? <button className="staff-btn warning" disabled={busy} onClick={() => void moderatePost(row, true)}>
                                  <EyeOff size={14}/> Hide post
                                </button>
                              : <button className="staff-btn" disabled={busy} onClick={() => void moderatePost(row, false)}>
                                  <Eye size={14}/> Restore post
                                </button>
                          )}
                        </>
                      ) : (
                        ops?.act && (
                          <button className="staff-btn neutral" disabled={busy} onClick={() => void review(row, 'open')}>
                            <RotateCcw size={14}/> Re-open
                          </button>
                        )
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}

      {target?.kind === 'warn' && (
        <div className="staff-confirm">
          <b>Warn @{target.row.reported_username ?? target.row.post_author_username}?</b>
          <p>Sends a private staff warning notification with your note.</p>
          <label className="staff-warn-note">
            <span>Warning note (required)</span>
            <input value={warnNote} onChange={e => setWarnNote(e.target.value)} placeholder="what the member must change…"/>
          </label>
          <div className="staff-confirm-actions">
            <button className="staff-btn warning" disabled={busy} onClick={() => void confirmWarn()}>Send warning</button>
            <button className="staff-btn neutral" onClick={() => setTarget(null)}>Cancel</button>
          </div>
        </div>
      )}

      {target?.kind === 'suspend' && (
        <div className="staff-confirm">
          <b>Suspend @{target.row.reported_username ?? target.row.post_author_username}?</b>
          <p>Writes become database-blocked immediately. Reversible from the People tab.</p>
          <div className="staff-confirm-actions">
            <button className="staff-btn danger" disabled={busy} onClick={() => void confirmSuspend()}>Confirm suspend</button>
            <button className="staff-btn neutral" onClick={() => setTarget(null)}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  )
}

/* ---- Colleges ------------------------------------------------------------ */

function CollegesTab({ flash }: { flash: (message: string) => void }) {
  const [stats, setStats] = useState<DirectoryStats | null>(null)
  const [requests, setRequests] = useState<CollegeRequest[] | null>(null)
  const [requestError, setRequestError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [filter, setFilter] = useState<'pending' | 'approved' | 'rejected'>('pending')
  const [tick, setTick] = useState(0)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try { const row = await fetchDirectoryStats(); if (!cancelled) setStats(row) }
      catch { if (!cancelled) setStats(null) }
      try {
        const rows = await listCollegeRequests(filter, 50)
        if (!cancelled) { setRequests(rows); setRequestError(null) }
      } catch (error) {
        if (!cancelled) { setRequests([]); setRequestError(errText(error)) }
      }
    })()
    return () => { cancelled = true }
  }, [filter, tick])

  async function decide(request: CollegeRequest, publish: boolean) {
    setBusyId(request.id)
    setRequestError(null)
    try {
      await reviewCollegeRequest(request.id, 'approved', { publish })
      flash(publish
        ? `${request.name} added to the directory and published.`
        : `${request.name} added as pending review.`)
      setTick(value => value + 1)
    } catch (error) {
      setRequestError(errText(error))
    } finally {
      setBusyId(null)
    }
  }

  async function reject(request: CollegeRequest) {
    setBusyId(request.id)
    setRequestError(null)
    try {
      await reviewCollegeRequest(request.id, 'rejected')
      flash(`${request.name} request rejected.`)
      setTick(value => value + 1)
    } catch (error) {
      setRequestError(errText(error))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="staff-stack">
      <div className="staff-kpi-grid">
        <div className="staff-kpi">
          <div className="staff-kpi-top"><small>Institutions</small><Building2 size={15}/></div>
          <b>{stats ? stats.collegesTotal : '—'}</b>
          <p>{stats ? `${stats.verified} publicly listed` : 'Loading directory…'}</p>
        </div>
        <div className="staff-kpi">
          <div className="staff-kpi-top"><small>Pending Review</small><Clock size={15}/></div>
          <b>{stats ? stats.pendingReview : '—'}</b>
          <p>Draft colleges awaiting verification</p>
        </div>
        <div className="staff-kpi">
          <div className="staff-kpi-top"><small>Hierarchy</small><Layers size={15}/></div>
          <b>{stats ? stats.programs : '—'}</b>
          <p>{stats ? `${stats.campuses} campuses · ${stats.departments} depts` : 'Programs catalog'}</p>
        </div>
      </div>

      <section className="staff-panel">
        <div className="staff-panel-head">
          <div className="staff-panel-title">
            <small>Student College Requests</small>
            <p>Approve adds as pending review; Approve &amp; Publish makes the institution live immediately.</p>
          </div>
          <div className="staff-filterrow" role="tablist" aria-label="Request status">
            {(['pending', 'approved', 'rejected'] as const).map(value => (
              <button
                key={value}
                role="tab"
                aria-selected={filter === value}
                className={`staff-chip clickable ${filter === value ? 'selected' : ''}`}
                onClick={() => setFilter(value)}
              >
                {value[0].toUpperCase() + value.slice(1)}
              </button>
            ))}
          </div>
        </div>

        {requestError && <div className="staff-error" role="alert"><AlertCircle size={16}/><span>{requestError}</span></div>}
        {requests === null && <p className="staff-muted">Loading…</p>}
        {requests?.length === 0 && <div className="staff-empty">No {filter} college requests right now.</div>}
        {requests && requests.length > 0 && (
          <div className="staff-people-list">
            {requests.map(request => (
              <div key={request.id} className="staff-person">
                <div className="staff-person-main">
                  <span className="avatar small"><Building2 size={14}/></span>
                  <div className="staff-person-copy">
                    <b>{request.name}</b>
                    <small>
                      {[request.locality, request.city, request.institutionType?.replace('_', ' '),
                        request.collegeShortName ? `listed as ${request.collegeShortName}` : null]
                        .filter(Boolean).join(' · ') || 'No location given'}
                    </small>
                    <small>
                      {request.requesterName
                        ? `${request.requesterName}${request.requesterHandle ? ` (@${request.requesterHandle})` : ''}`
                        : 'Unknown member'}
                      {request.createdAt ? ` · ${timeAgo(request.createdAt)}` : ''}
                      {request.website ? ` · ${request.website}` : ''}
                    </small>
                    {request.statusNote && <small>Note: {request.statusNote}</small>}
                  </div>
                </div>
                {filter === 'pending' && (
                  <div className="staff-person-actions">
                    <button className="staff-btn primary" disabled={busyId === request.id} onClick={() => void decide(request, true)}>
                      Approve &amp; publish
                    </button>
                    <button className="staff-btn neutral" disabled={busyId === request.id} onClick={() => void decide(request, false)}>
                      Save draft
                    </button>
                    <button className="staff-btn danger" disabled={busyId === request.id} onClick={() => void reject(request)}>
                      Reject
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

/* ---- Team & Audit -------------------------------------------------------- */

function StaffTab({ isSuper, roster, busy, setBusy, flash, bump }: {
  isSuper: boolean
  roster: StaffAccountRow[] | null
  busy: boolean
  setBusy: (b: boolean) => void
  flash: (message: string) => void
  bump: () => void
}) {
  const [query, setQuery] = useState('')
  const [matches, setMatches] = useState<Profile[]>([])
  const [tier, setTier] = useState<'admin' | 'super_admin'>('admin')
  const [title, setTitle] = useState('')
  const [scopesText, setScopesText] = useState('')
  const [editing, setEditing] = useState<string | null>(null)

  useEffect(() => {
    void (async () => {
      try { setMatches(await findStaffTargets(query)) }
      catch { setMatches([]) }
    })()
  }, [query])

  const provision = async (row: Profile) => {
    setBusy(true)
    try {
      await staffRpc('staff_provision', { p_user: row.id, p_tier: tier, p_title: title || null })
      flash(`@${row.username ?? 'profile'} provisioned as ${tier} — audited.`)
      setQuery('')
      setMatches([])
      bump()
    } catch (err) {
      flash(errText(err, 'Provisioning was rejected.'))
    } finally {
      setBusy(false)
    }
  }

  const saveScopes = async (row: StaffAccountRow) => {
    setBusy(true)
    try {
      const list = scopesText.split(',').map(s => s.trim()).filter(Boolean)
      await staffRpc('staff_scopes_set', { p_user: row.user_id, p_scopes: list })
      flash(`Scopes updated for @${row.username ?? 'profile'} — audited.`)
      setEditing(null)
      bump()
    } catch (err) {
      flash(errText(err, 'Scope change was rejected.'))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (row: StaffAccountRow) => {
    setBusy(true)
    try {
      await staffRpc('staff_remove', { p_user: row.user_id })
      flash(`@${row.username ?? 'profile'} revoked back to member — audited.`)
      bump()
    } catch (err) {
      flash(errText(err, 'Revoke was rejected.'))
    } finally {
      setBusy(false)
    }
  }

  const candidateMembers = matches.filter(m => m.role === 'member')

  return (
    <div className="staff-stack">
      {!isSuper && (
        <div className="staff-note">Only the Owner tier provisions staff or edits scopes — you have read-only access.</div>
      )}

      {isSuper && (
        <section className="staff-panel">
          <div className="staff-panel-title">
            <small>Add Staff Member</small>
            <p>Search any existing CAMPUS member to grant admin or owner privileges.</p>
          </div>
          <div className="staff-searchbar">
            <Search size={16}/>
            <input
              value={query}
              placeholder="Search member by username or name…"
              onChange={e => setQuery(e.target.value)}
            />
          </div>
          {candidateMembers.length > 0 && (
            <>
              <div className="staff-provision-form">
                <label><span>Role Tier</span>
                  <select value={tier} onChange={e => setTier(e.target.value as 'admin' | 'super_admin')}>
                    <option value="admin">admin</option>
                    <option value="super_admin">super_admin</option>
                  </select>
                </label>
                <label><span>Title</span>
                  <input value={title} onChange={e => setTitle(e.target.value)} placeholder="Platform moderator"/>
                </label>
                <p className="staff-muted">Scopes default by tier — refine individual permissions on the roster below after adding.</p>
              </div>
              <div className="staff-people-list">
                {candidateMembers.map(m => (
                  <div key={m.id} className="staff-person">
                    <div className="staff-person-main">
                      <span className="avatar small">
                        <AvatarImage src={m.avatar_url} fallback={initialsFor(m.display_name, '@' + (m.username ?? 'cm'))} />
                      </span>
                      <div className="staff-person-copy">
                        <b>{m.display_name?.trim() || (m.username ? `@${m.username}` : 'CAMPUS member')}</b>
                        <small>{m.username ? `@${m.username}` : 'no username'}</small>
                      </div>
                    </div>
                    <button className="staff-btn primary" disabled={busy} onClick={() => void provision(m)}>
                      <UserCog size={14}/> Provision
                    </button>
                  </div>
                ))}
              </div>
            </>
          )}
        </section>
      )}

      <section className="staff-panel">
        <div className="staff-panel-title">
          <small>Team Roster</small>
          <p>Active and revoked operator accounts and their permission scopes.</p>
        </div>
        {roster === null ? <p className="staff-muted">Loading roster…</p>
          : roster.length === 0 ? <div className="staff-empty">No staff rows visible.</div>
          : (
            <div className="staff-roster">
              {roster.map(row => {
                const editMode = editing === row.user_id && isSuper && row.tier !== 'super_admin' && row.is_active
                return (
                  <div key={row.user_id} className={`staff-person ${row.is_active ? '' : 'revoked'}`}>
                    <div className="staff-person-main">
                      <span className="avatar small">
                        <AvatarImage src={row.avatar_url} fallback={initialsFor(row.display_name, '@' + (row.username ?? 'cm'))} />
                      </span>
                      <div className="staff-person-copy">
                        <b>{row.display_name?.trim() || (row.username ? `@${row.username}` : 'CAMPUS member')}</b>
                        <small>
                          {row.tier === 'super_admin' && <Crown size={11}/>}
                          {' '}{row.tier} · {row.username ? `@${row.username}` : 'no username'}
                          {row.is_active ? '' : ` · revoked ${row.revoked_at ? timeAgo(row.revoked_at) : ''}`}
                          {row.account_status === 'suspended' ? ' · SUSPENDED' : ''}
                        </small>
                        <div className="staff-scopes">
                          {(row.tier === 'super_admin' ? ['*'] : row.scopes).map(s => (
                            <span key={s} className="staff-chip">{s}</span>
                          ))}
                        </div>
                      </div>
                    </div>
                    {row.is_active && isSuper && (
                      editMode ? (
                        <div className="staff-person-actions">
                          <input value={scopesText} onChange={e => setScopesText(e.target.value)}
                            placeholder="comma-separated scopes"/>
                          <button className="staff-btn primary" disabled={busy} onClick={() => void saveScopes(row)}>Save</button>
                          <button className="staff-btn neutral" disabled={busy} onClick={() => { setEditing(null); setScopesText('') }}>Cancel</button>
                        </div>
                      ) : (
                        <div className="staff-person-actions">
                          <button className="staff-btn neutral" disabled={busy} onClick={() => { setEditing(row.user_id); setScopesText(row.scopes.join(', ')) }}>Scopes</button>
                          <button className="staff-btn danger" disabled={busy} onClick={() => void remove(row)}>Revoke</button>
                        </div>
                      )
                    )}
                  </div>
                )
              })}
            </div>
          )}
      </section>
    </div>
  )
}

function AuditPanel({ audit }: { audit: StaffAuditRow[] }) {
  return (
    <div className="staff-stack">
      <section className="staff-panel">
        <div className="staff-panel-title">
          <small>Audit Trail · Latest {audit.length}</small>
          <p>Read-only operational history written exclusively by trusted server RPCs.</p>
        </div>
        {audit.length === 0 ? (
          <div className="staff-empty">No mutations recorded yet.</div>
        ) : (
          <ul className="staff-mini-audit">
            {audit.map(row => (
              <li key={row.id}>
                <span className="staff-audit-badge">{row.action}</span>
                <div className="staff-audit-copy">
                  <div className="staff-audit-meta">
                    <b>{row.actor_username ? `@${row.actor_username}` : 'system'}</b>
                    <span>· {timeAgo(row.created_at)}</span>
                    {row.target_id ? <code>{row.target_id.slice(0, 8)}…</code> : null}
                    {row.metadata?.reason ? <span className="staff-audit-note">{String(row.metadata.reason)}</span> : null}
                    {row.metadata?.tier ? <span className="staff-audit-note">tier: {String(row.metadata.tier)}</span> : null}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="staff-muted staff-clock"><Clock size={12}/> Tamper-evident history enforced by Postgres triggers.</p>
      </section>
    </div>
  )
}

/* ---- Pulse Studio (organized sub-views) ---------------------------------- */

type PulseAdminItem = {
  id: string; kind: string; category: string; body: string
  version: number; status: string; evergreen: boolean
  validUntil: string | null; createdAt: string
}
type PulseAdminJob = {
  jobKey: string; idemKey: string; ok: boolean
  detail: Record<string, unknown>; ranAt: string
}
type PulseConfigMap = Record<string, unknown>

const PULSE_STATUSES = ['draft', 'approved', 'paused', 'rejected'] as const
const PULSE_SUBTABS = [
  { key: 'library', label: 'Content Library', icon: Layers },
  { key: 'ai', label: 'AI Studio', icon: Sparkles },
  { key: 'delivery', label: 'Analytics & Push', icon: BellRing },
  { key: 'config', label: 'Engine Config', icon: SlidersHorizontal },
  { key: 'jobs', label: 'Job Logs', icon: Activity },
] as const

type PulseSubTab = typeof PULSE_SUBTABS[number]['key']

const PULSE_CONFIG_KEYS = [
  'pulse.weight.relevance', 'pulse.weight.quality', 'pulse.weight.freshness',
  'pulse.weight.engagement', 'pulse.weight.diversity', 'pulse.minSample',
  'pulse.trendMinLiftPts', 'pulse.freshnessDays',
  'pulse.engagementPriorStrength', 'pulse.engagementBaseline', 'pulse.statementDeck',
  'pulse.recommend.interest', 'pulse.recommend.quality', 'pulse.recommend.freshness',
  'pulse.recommend.diversity', 'pulse.recommend.satisfaction', 'pulse.recommend.campus',
  'pulse.recommend.exploration',
  'pulse.ai.dailyBudget', 'pulse.ai.maxRetries',
  'pulse.notify.cohortMinScore', 'pulse.notify.cohortCap',
  'pulse.nudge.idleDays', 'pulse.nudge.cap',
  'pulse.notify.minCohort', 'pulse.notify.pulseWeeklyCap',
  'pulse.notify.quizDailyCap',
  'pulse.trending.windowHours', 'pulse.trending.idleHours',
  'pulse.trending.minSignals', 'pulse.trending.cap',
  'pulse.trending.postMinEngagement',
  'pulse.reengage.idleDays', 'pulse.reengage.cap',
  'pulse.recap.cap',
] as const

const PULSE_AI_TOPICS = [
  ['campus_life', '🎓 Campus life'], ['exams', '📚 Exams & study'], ['food', '🍜 Food & mess'],
  ['hostel', '🛏️ Hostel life'], ['commute', '🚌 Commute'], ['fests', '🎉 Fests & events'],
  ['technology', '💻 Technology'], ['placements', '🧭 Placements & career'],
  ['sports', '🏏 Sports & fitness'], ['entertainment', '🎬 Entertainment'],
  ['entrepreneurship', '🚀 Startups & ideas'],
] as const

function PulseAdminTab({ busy, setBusy, flash, bump }: {
  busy: boolean; setBusy: (b: boolean) => void; flash: (message: string) => void; bump: () => void
}) {
  const [subTab, setSubTab] = useState<PulseSubTab>('library')
  const [overview, setOverview] = useState<Record<string, unknown> | null>(null)
  const [items, setItems] = useState<PulseAdminItem[] | null>(null)
  const [statusFilter, setStatusFilter] = useState('')
  const [config, setConfig] = useState<PulseConfigMap | null>(null)
  const [configDraft, setConfigDraft] = useState<Record<string, string>>({})
  const [jobs, setJobs] = useState<PulseAdminJob[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ai, setAi] = useState<PulseAdminAiSettings | null>(null)
  const [aiDraft, setAiDraft] = useState<{ model: string; dailyBudget: string; maxRetries: string }>({ model: '', dailyBudget: '12', maxRetries: '2' })
  const [events, setEvents] = useState<PulseEventsStats | null>(null)
  const [genTopic, setGenTopic] = useState<string>('')
  const [notifyStats, setNotifyStats] = useState<PulseNotifyStats | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      setError(null)
      try {
        const [o, i, c, j, a, e, ns] = await Promise.all([
          staffRpc('pulse_admin_overview'),
          staffRpc('pulse_admin_list', { p_status: statusFilter }),
          staffRpc('pulse_admin_config_get'),
          staffRpc('pulse_admin_jobs'),
          pulseAdminAiGet().catch(() => null),
          pulseAdminEventsStats().catch(() => null),
          pulseAdminNotifyStats().catch(() => null),
        ])
        if (cancelled) return
        setOverview(o as Record<string, unknown>)
        setItems(i as PulseAdminItem[])
        const cfg = (c ?? {}) as PulseConfigMap
        setConfig(cfg)
        const drafts: Record<string, string> = {}
        for (const key of PULSE_CONFIG_KEYS) {
          const value = cfg[key]
          if (typeof value === 'number') drafts[key] = String(value)
          else if (typeof value === 'string') drafts[key] = value
        }
        setConfigDraft(drafts)
        setJobs(j as PulseAdminJob[])
        if (a) {
          setAi(a)
          setAiDraft({ model: a.model, dailyBudget: String(a.dailyBudget), maxRetries: String(a.maxRetries) })
        }
        setEvents(e)
        setNotifyStats(ns)
      } catch (err) {
        if (!cancelled) setError(errText(err, 'Pulse admin data failed to load.'))
      }
    })()
    return () => { cancelled = true }
  }, [statusFilter])

  const setStatus = async (item: PulseAdminItem, status: string) => {
    if (busy) return
    setBusy(true)
    try {
      await staffRpc('pulse_admin_set_status', { v_item: item.id, p_status: status, p_reason: null })
      flash(`Pulse ${item.kind} set to ${status}.`)
      bump()
      const i = await staffRpc('pulse_admin_list', { p_status: statusFilter })
      setItems(i as PulseAdminItem[])
    } catch (err) {
      flash(errText(err, 'Status change failed.'))
    } finally {
      setBusy(false)
    }
  }

  const saveConfig = async (key: string) => {
    if (busy) return
    const raw = configDraft[key] ?? ''
    const value = Number(raw)
    if (raw === '' || !Number.isFinite(value)) {
      flash('Configuration values must be numbers.')
      return
    }
    setBusy(true)
    try {
      await staffRpc('pulse_admin_config_set', { p_key: key, p_value: value })
      flash(`${key} saved live.`)
      bump()
    } catch (err) {
      flash(errText(err, 'Configuration save failed.'))
    } finally {
      setBusy(false)
    }
  }

  const saveAi = async () => {
    if (busy || !ai) return
    const model = aiDraft.model.trim()
    const dailyBudget = Number(aiDraft.dailyBudget)
    const maxRetries = Number(aiDraft.maxRetries)
    if (model.length < 3) { flash('Enter an OpenRouter model name, e.g. "openai/gpt-4o-mini".'); return }
    if (!Number.isInteger(dailyBudget) || dailyBudget < 0 || dailyBudget > 500) { flash('Daily budget must be 0–500.'); return }
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) { flash('Max retries must be 0–5.'); return }
    setBusy(true)
    try {
      await pulseAdminAiSet({ enabled: ai.enabled, model, dailyBudget, maxRetries })
      setAi({ ...ai, model, dailyBudget, maxRetries })
      flash(`AI settings saved — using "${model}".`)
    } catch (err) {
      flash(errText(err, 'AI settings save failed.'))
    } finally {
      setBusy(false)
    }
  }

  const generateAi = async () => {
    if (busy) return
    setBusy(true)
    try {
      const res = await pulseGenerateQuiz(genTopic || undefined)
      if (res.error) flash(`Generation refused: ${res.error}`)
      else if (res.ok && res.status === 'approved') flash(`Quiz "${res.title}" published and cohorts notified.`)
      else if (res.ok) flash(`Draft quiz "${res.title}" created — review in Content Library.`)
      else flash('Generation returned nothing usable — check Job Logs.')
      bump()
    } catch (err) {
      flash(errText(err, 'AI generation is unavailable.'))
    } finally {
      setBusy(false)
    }
  }

  const setFlag = async (key: string, value: boolean) => {
    if (busy) return
    setBusy(true)
    try {
      await staffRpc('pulse_admin_config_set', { p_key: key, p_value: value ? 1 : 0 })
      setConfig(d => ({ ...(d ?? {}), [key]: value ? 1 : 0 }))
      flash(`${key} ${value ? 'ON' : 'OFF'}.`)
      bump()
    } catch (err) {
      flash(errText(err, 'Toggle failed.'))
    } finally {
      setBusy(false)
    }
  }

  const pushQuiz = async (item: PulseAdminItem, scope: 'cohort' | 'all') => {
    if (busy) return
    setBusy(true)
    try {
      const res = await pulseAdminPushQuiz(item.id, scope)
      flash(res.reason === 'recently-notified'
        ? 'Already pushed in the last 3 days — cooldown active.'
        : `Pushed to ${res.queued} student(s) (${scope === 'all' ? 'whole campus' : 'interest cohort'}).`)
      bump()
    } catch (err) {
      flash(errText(err, 'Push failed.'))
    } finally {
      setBusy(false)
    }
  }

  const runMaintenance = async () => {
    if (busy) return
    setBusy(true)
    try {
      const res = await pulseAdminMaintenance()
      flash(`Maintenance done — ${res.eventsPruned} old event(s) pruned.`)
    } catch (err) {
      flash(errText(err, 'Maintenance failed.'))
    } finally {
      setBusy(false)
    }
  }

  const sendTest = async (kind: 'quiz' | 'trending' | 'recap' | 'nudge') => {
    if (busy) return
    setBusy(true)
    try {
      const res = await pulseAdminTestPush(kind)
      flash(res.ok
        ? `Test ${kind} push queued to your device(s).`
        : 'Test notification did not queue — check your Pulse notification preferences.')
      void pulseAdminNotifyStats().then(setNotifyStats).catch(() => undefined)
      bump()
    } catch (err) {
      flash(errText(err, 'Test send failed.'))
    } finally {
      setBusy(false)
    }
  }

  if (error && overview === null && items === null) {
    return <div className="staff-stack"><div className="staff-error"><AlertCircle size={16}/><span>{error}</span></div></div>
  }

  const byStatus = (overview?.itemsByStatus ?? {}) as Record<string, number>
  const statusSummary = Object.entries(byStatus)
    .filter(([, count]) => typeof count === 'number' && count > 0)
    .map(([k, count]) => `${count} ${k}`)
    .join(' · ') || 'No items yet'
  const num = (key: string) => (typeof overview?.[key] === 'number' ? overview[key] as number : '—')

  return (
    <div className="staff-stack">
      <div className="staff-kpi-grid">
        <div className="staff-kpi">
          <div className="staff-kpi-top"><small>Votes · 7 Days</small><Sparkles size={15}/></div>
          <b>{num('votes7')}</b>
          <p>{num('votesToday')} votes today · {num('skipsToday')} skips</p>
        </div>
        <div className="staff-kpi">
          <div className="staff-kpi-top"><small>Quiz Attempts</small><Activity size={15}/></div>
          <b>{num('attempts7')}</b>
          <p>{num('reactions7')} statement reactions (7d)</p>
        </div>
        <div className="staff-kpi">
          <div className="staff-kpi-top"><small>Library</small><Layers size={15}/></div>
          <b>{Number.isFinite(byStatus['approved']) ? byStatus['approved'] : '—'} live</b>
          <p>{statusSummary}</p>
        </div>
      </div>

      <div className="staff-subtabs" role="tablist" aria-label="Pulse Studio sections">
        {PULSE_SUBTABS.map(({ key, label, icon: Icon }) => (
          <button
            key={key}
            role="tab"
            aria-selected={subTab === key}
            className={`staff-subtab ${subTab === key ? 'selected' : ''}`}
            onClick={() => setSubTab(key)}
          >
            <Icon size={14}/><span>{label}</span>
          </button>
        ))}
      </div>

      {subTab === 'library' && (
        <section className="staff-panel">
          <div className="staff-panel-head">
            <div className="staff-panel-title">
              <small>Content Library</small>
              <p>Review quizzes and statements, toggle status, or manually notify cohorts.</p>
            </div>
            <div className="staff-filterrow" role="tablist" aria-label="Filter by status">
              {['', ...PULSE_STATUSES].map(s => (
                <button key={s || 'all'} className={`staff-chip clickable ${statusFilter === s ? 'selected' : ''}`}
                  onClick={() => setStatusFilter(s)}>{s === '' ? 'All' : s}</button>
              ))}
            </div>
          </div>

          {items === null
            ? <p className="staff-muted">Loading library…</p>
            : items.length === 0
              ? <div className="staff-empty">No items in this status filter.</div>
              : (
                <ul className="staff-mini-audit">
                  {items.map(item => (
                    <li key={item.id}>
                      <span className={`staff-audit-badge ${item.status}`} title={item.id}>{item.kind} · {item.status}</span>
                      <div className="staff-audit-copy">
                        <b>{item.body.length > 96 ? item.body.slice(0, 96) + '…' : item.body}</b>
                        <div className="staff-audit-meta">
                          <span>{item.category} · v{item.version}{item.evergreen ? ' · evergreen' : ''}</span>
                        </div>
                      </div>
                      <div className="pulse-item-controls">
                        <span className="staff-status-select">
                          {PULSE_STATUSES.map(s => (
                            <button
                              key={s}
                              disabled={busy || s === item.status}
                              className={s === item.status ? 'selected' : ''}
                              onClick={() => void setStatus(item, s)}
                            >
                              {s}
                            </button>
                          ))}
                        </span>
                        {item.kind === 'quiz' && item.status === 'approved' && (
                          <>
                            <button className="staff-btn" disabled={busy} onClick={() => void pushQuiz(item, 'cohort')}>
                              <BellRing size={13}/> Cohort
                            </button>
                            <button className="staff-btn neutral" disabled={busy} onClick={() => void pushQuiz(item, 'all')}>
                              All
                            </button>
                          </>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
        </section>
      )}

      {subTab === 'ai' && (
        <section className="staff-panel">
          <div className="staff-panel-head">
            <div className="staff-panel-title">
              <small>AI Quiz Generator · OpenRouter</small>
              <p>Server-side generation with deterministic validation. API secrets stay strictly on Supabase.</p>
            </div>
            {ai && (
              <button
                className={`staff-btn ${ai.enabled ? 'danger' : 'primary'}`}
                disabled={busy}
                onClick={() => void (async () => {
                  try {
                    await pulseAdminAiSet({ enabled: !ai.enabled, model: ai.model || 'openai/gpt-4o-mini', dailyBudget: ai.dailyBudget, maxRetries: ai.maxRetries })
                    setAi({ ...ai, enabled: !ai.enabled })
                    flash(`AI generation ${!ai.enabled ? 'enabled' : 'disabled'}.`)
                  } catch (err) { flash(errText(err, 'Toggle failed.')) }
                })()}
              >
                {ai.enabled ? 'Disable AI' : 'Enable AI'}
              </button>
            )}
          </div>

          {ai === null ? (
            <p className="staff-muted">AI settings unavailable right now.</p>
          ) : (
            <>
              <div className="pulse-ai-fields">
                <label className="pulse-ai-field">
                  <span>OpenRouter Model</span>
                  <input
                    placeholder="openai/gpt-4o-mini"
                    value={aiDraft.model}
                    onChange={e => setAiDraft(d => ({ ...d, model: e.target.value }))}
                  />
                </label>
                <label className="pulse-ai-field">
                  <span>Daily Budget</span>
                  <input
                    inputMode="numeric"
                    value={aiDraft.dailyBudget}
                    onChange={e => setAiDraft(d => ({ ...d, dailyBudget: e.target.value }))}
                  />
                </label>
                <label className="pulse-ai-field">
                  <span>Max Retries</span>
                  <input
                    inputMode="numeric"
                    value={aiDraft.maxRetries}
                    onChange={e => setAiDraft(d => ({ ...d, maxRetries: e.target.value }))}
                  />
                </label>
              </div>

              <div className="pulse-autonomy-list">
                <label className="pulse-autonomy-toggle">
                  <input
                    type="checkbox"
                    checked={config?.['pulse.ai.autoPublish'] === 1}
                    disabled={busy}
                    onChange={e => void setFlag('pulse.ai.autoPublish', e.target.checked)}
                  />
                  <span>Auto-publish validated AI quizzes directly without draft review</span>
                </label>
                <label className="pulse-autonomy-toggle">
                  <input
                    type="checkbox"
                    checked={config?.['pulse.notify.auto'] !== 0}
                    disabled={busy}
                    onChange={e => void setFlag('pulse.notify.auto', e.target.checked)}
                  />
                  <span>Notify matching interest cohorts when a quiz goes live</span>
                </label>
              </div>

              <div className="pulse-ai-row">
                <button className="staff-btn neutral" disabled={busy} onClick={() => void saveAi()}>
                  Save AI Settings
                </button>
                <select
                  aria-label="Topic for generated quiz"
                  value={genTopic}
                  onChange={e => setGenTopic(e.target.value)}
                  style={{ padding: '8px 10px', borderRadius: 10, border: '1px solid var(--line)', background: 'var(--soft)', color: 'var(--ink)' }}
                >
                  <option value="">Auto-pick topic by demand</option>
                  {PULSE_AI_TOPICS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                </select>
                <button className="staff-btn primary" disabled={busy} onClick={() => void generateAi()}>
                  <Sparkles size={14}/> Generate AI Quiz Now
                </button>
              </div>
            </>
          )}
        </section>
      )}

      {subTab === 'delivery' && (
        <>
          <section className="staff-panel">
            <div className="staff-panel-head">
              <div className="staff-panel-title">
                <small>Personalization &amp; Events · 7 Days</small>
                <p>Cohort interest learning and interaction breakdowns.</p>
              </div>
              <button className="staff-ghost" disabled={busy} onClick={() => void runMaintenance()}>
                <Trash2 size={14}/> Prune &gt;90d Events
              </button>
            </div>
            {events === null ? (
              <p className="staff-muted">Analytics unavailable right now.</p>
            ) : (
              <>
                <div className="staff-kpi-grid">
                  <div className="staff-kpi">
                    <div className="staff-kpi-top"><small>Profiles Learned</small><Cpu size={15}/></div>
                    <b>{events.profilesLearned}</b>
                    <p>Updated this week</p>
                  </div>
                  <div className="staff-kpi">
                    <div className="staff-kpi-top"><small>Opted In</small><Users size={15}/></div>
                    <b>{events.personalizationOn}</b>
                    <p>Personalized Pulse users</p>
                  </div>
                </div>
                <div className="staff-breakdown-group">
                  <small>Events (7d)</small>
                  <div className="staff-stat-chips">
                    {events.events7.length === 0
                      ? <span className="staff-muted">No events logged yet.</span>
                      : events.events7.map(ev => (
                          <span key={ev.key} className="staff-chip neutral">{ev.key} · {ev.n}</span>
                        ))}
                  </div>
                </div>
                <div className="staff-breakdown-group">
                  <small>Topic Signals (7d)</small>
                  <div className="staff-stat-chips">
                    {events.topicSignals7.length === 0
                      ? <span className="staff-muted">No topic signals yet.</span>
                      : events.topicSignals7.map(t => (
                          <span key={t.topic} className="staff-chip neutral">{t.topic}: {t.positive}↑ {t.negative}↓</span>
                        ))}
                  </div>
                </div>
              </>
            )}
          </section>

          <section className="staff-panel">
            <div className="staff-panel-title">
              <small>Push Delivery Observability</small>
              <p>Live notification queue health and registered device counts.</p>
            </div>
            {notifyStats === null ? (
              <p className="staff-muted">Delivery metrics unavailable.</p>
            ) : (
              <>
                <div className="staff-kpi-grid">
                  <div className="staff-kpi">
                    <div className="staff-kpi-top"><small>Sent (7d)</small><BellRing size={15}/></div>
                    <b>{notifyStats.week}</b>
                    <p>{notifyStats.today} created today</p>
                  </div>
                  <div className="staff-kpi">
                    <div className="staff-kpi-top"><small>Push Queue</small><Activity size={15}/></div>
                    <b>{notifyStats.queue.delivered}</b>
                    <p>{notifyStats.queue.pending} pending · {notifyStats.queue.failed} failed</p>
                  </div>
                  <div className="staff-kpi">
                    <div className="staff-kpi-top"><small>Devices</small><ShieldCheck size={15}/></div>
                    <b>{notifyStats.devices.android + notifyStats.devices.ios + notifyStats.browsers}</b>
                    <p>{notifyStats.devices.android} Android · {notifyStats.devices.ios} iOS · {notifyStats.browsers} Web</p>
                  </div>
                </div>

                <label className="pulse-autonomy-toggle">
                  <input
                    type="checkbox"
                    checked={config?.['pulse.recap.enabled'] !== 0}
                    disabled={busy}
                    onChange={e => void setFlag('pulse.recap.enabled', e.target.checked)}
                  />
                  <span>Enable weekly personal recap notifications</span>
                </label>

                <div className="pulse-ai-row">
                  <span className="staff-muted">Send test to your device:</span>
                  <button className="staff-ghost" disabled={busy} onClick={() => void sendTest('quiz')}>Quiz</button>
                  <button className="staff-ghost" disabled={busy} onClick={() => void sendTest('trending')}>Trending</button>
                  <button className="staff-ghost" disabled={busy} onClick={() => void sendTest('recap')}>Recap</button>
                  <button className="staff-ghost" disabled={busy} onClick={() => void sendTest('nudge')}>Nudge</button>
                </div>
              </>
            )}
          </section>
        </>
      )}

      {subTab === 'config' && (
        <section className="staff-panel">
          <div className="staff-panel-title">
            <small>Engine Thresholds &amp; Weights</small>
            <p>Each key updates live in Postgres on save.</p>
          </div>
          {config === null ? (
            <p className="staff-muted">Loading configuration…</p>
          ) : (
            <div className="pulse-config-grid">
              {PULSE_CONFIG_KEYS.map(key => (
                <div key={key} className="pulse-config-row">
                  <span className="pulse-config-key">{key}</span>
                  <span className="pulse-config-controls">
                    <input
                      inputMode="decimal"
                      aria-label={key}
                      value={configDraft[key] ?? ''}
                      onChange={e => setConfigDraft(d => ({ ...d, [key]: e.target.value }))}
                      onKeyDown={e => { if (e.key === 'Enter') void saveConfig(key) }}
                    />
                    <button className="staff-ghost" disabled={busy} onClick={() => void saveConfig(key)}>Save</button>
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {subTab === 'jobs' && (
        <section className="staff-panel">
          <div className="staff-panel-title">
            <small>Scheduled Job Runs</small>
            <p>Idempotent daily &amp; AI cron executions.</p>
          </div>
          {jobs === null ? (
            <p className="staff-muted">Loading job runs…</p>
          ) : jobs.length === 0 ? (
            <div className="staff-empty">No Pulse jobs logged yet.</div>
          ) : (
            <ul className="staff-mini-audit">
              {jobs.slice(0, 20).map((job, i) => (
                <li key={`${job.jobKey}:${job.idemKey}:${i}`}>
                  <span className={`staff-audit-badge ${job.ok ? 'approved' : 'rejected'}`}>{job.ok ? 'ok' : 'fail'}</span>
                  <div className="staff-audit-copy">
                    <b>{job.jobKey}</b>
                    <div className="staff-audit-meta">
                      <span>{job.idemKey} · {timeAgo(job.ranAt)}</span>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  )
}

/* ---- Algorithm & AI Engine Studio ---------------------------------------- */

const WEIGHT_FIELDS: Array<{ key: keyof telemetry.RemoteAlgorithmConfig; label: string; hint: string; min: number; max: number; step: number }> = [
  { key: 'recency_weight', label: 'Recency Impulse', hint: 'Boosts newer posts in the For You timeline', min: 0.1, max: 5, step: 0.1 },
  { key: 'engagement_weight', label: 'Engagement Quality', hint: 'Comments, reposts, saves, and meaningful reactions', min: 0.1, max: 5, step: 0.1 },
  { key: 'social_weight', label: 'Creator Affinity', hint: 'Followed accounts & frequently interacted authors', min: 0.1, max: 5, step: 0.1 },
  { key: 'topic_weight', label: 'Topic Match', hint: 'Matches user interests & campus hashtags', min: 0, max: 5, step: 0.1 },
  { key: 'format_weight', label: 'Format Preference', hint: 'Learns preference for reels, polls, images, or text', min: 0, max: 5, step: 0.1 },
  { key: 'campus_weight', label: 'Campus Affinity', hint: 'Elevates same-college posts in discovery', min: 0, max: 5, step: 0.1 },
  { key: 'exploration_weight', label: 'Novelty & Exploration', hint: 'Surfaces fresh creators outside filter bubbles', min: 0, max: 3, step: 0.1 },
  { key: 'fatigue_weight', label: 'Creator Diversity Penalty', hint: 'Prevents single-author runs in consecutive slots', min: 0, max: 4, step: 0.1 },
]

function AlgorithmAdminTab({ busy, setBusy, flash }: {
  busy: boolean; setBusy: (b: boolean) => void; flash: (message: string) => void
}) {
  const [stats, setStats] = useState<telemetry.TrainingDatasetStats | null>(null)
  const [weights, setWeights] = useState<telemetry.RemoteAlgorithmConfig>({
    ...DEFAULT_ALGORITHM_WEIGHTS,
    retention_days: 180,
  })
  const [error, setError] = useState<string | null>(null)

  const loadAll = useCallback(async () => {
    setError(null)
    try {
      const [s, cfg] = await Promise.all([
        telemetry.adminTrainingDatasetStats(),
        telemetry.loadAlgorithmConfig(),
      ])
      setStats(s)
      setWeights(cfg)
    } catch (err) {
      setError(errText(err, 'Algorithm metrics failed to load.'))
    }
  }, [])

  useEffect(() => { void loadAll() }, [loadAll])

  const saveWeights = async () => {
    if (busy) return
    setBusy(true)
    try {
      const saved = await telemetry.adminSetAlgorithmConfig(weights)
      setWeights(saved)
      flash('Algorithm ranking weights updated live.')
    } catch (err) {
      flash(errText(err, 'Could not update weights.'))
    } finally {
      setBusy(false)
    }
  }

  const resetWeights = () => {
    setWeights({ ...DEFAULT_ALGORITHM_WEIGHTS, retention_days: 180 })
  }

  const exportJsonl = async () => {
    if (busy) return
    setBusy(true)
    try {
      const rows = await telemetry.adminExportTrainingSignals(5000)
      if (rows.length === 0) {
        flash('No consented training signals collected yet.')
        return
      }
      const jsonl = rows.map(row => JSON.stringify(row)).join('\n')
      const blob = new Blob([jsonl], { type: 'application/x-ndjson' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `campus-training-signals-${new Date().toISOString().slice(0, 10)}.jsonl`
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 4000)
      flash(`Exported ${rows.length} anonymized training signal${rows.length === 1 ? '' : 's'} (.jsonl).`)
    } catch (err) {
      flash(errText(err, 'Export failed.'))
    } finally {
      setBusy(false)
    }
  }

  const pruneOld = async () => {
    if (busy) return
    setBusy(true)
    try {
      const removed = await telemetry.adminPruneTrainingSignals(weights.retention_days)
      flash(`Pruned ${removed} expired signal${removed === 1 ? '' : 's'} older than ${weights.retention_days} days.`)
      await loadAll()
    } catch (err) {
      flash(errText(err, 'Prune failed.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="staff-stack">
      {error && (
        <div className="staff-error" role="alert"><AlertCircle size={16}/><span>{error}</span></div>
      )}

      <div className="staff-kpi-grid">
        <div className="staff-kpi">
          <div className="staff-kpi-top"><small>Training Opt-In</small><ShieldCheck size={15}/></div>
          <b>{stats ? stats.consented_users : '—'}</b>
          <p>Consented accounts</p>
        </div>
        <div className="staff-kpi">
          <div className="staff-kpi-top"><small>Personalized Feeds</small><Sparkles size={15}/></div>
          <b>{stats ? stats.personalization_enabled_users : '—'}</b>
          <p>On-device taste ranking active</p>
        </div>
        <div className="staff-kpi">
          <div className="staff-kpi-top"><small>Signals Collected</small><Cpu size={15}/></div>
          <b>{stats ? stats.total_signals.toLocaleString() : '—'}</b>
          <p>{stats ? `${stats.signals_last_24h} in last 24h` : 'Anonymized SHA-256 hash'}</p>
        </div>
      </div>

      <section className="staff-panel">
        <div className="staff-panel-head">
          <div className="staff-panel-title">
            <small>Training Dataset Breakdown</small>
            <p>De-identified signals collected from explicitly consented users.</p>
          </div>
          <div className="staff-action-footer">
            <button className="staff-btn neutral" disabled={busy} onClick={() => void exportJsonl()}>
              <Download size={14}/> Export JSONL
            </button>
            <button className="staff-btn warning" disabled={busy} onClick={() => void pruneOld()}>
              <Trash2 size={14}/> Prune &gt;{weights.retention_days}d
            </button>
          </div>
        </div>

        {stats ? (
          <>
            <div className="staff-breakdown-group">
              <small>By Signal Type</small>
              <div className="staff-stat-chips">
                {Object.entries(stats.by_signal).length === 0
                  ? <span className="staff-muted">None collected yet</span>
                  : Object.entries(stats.by_signal).map(([k, v]) => (
                      <span key={k} className="staff-chip neutral">{k} · {v.toLocaleString()}</span>
                    ))}
              </div>
            </div>
            <div className="staff-breakdown-group">
              <small>By Surface</small>
              <div className="staff-stat-chips">
                {Object.entries(stats.by_surface).length === 0
                  ? <span className="staff-muted">None collected yet</span>
                  : Object.entries(stats.by_surface).map(([k, v]) => (
                      <span key={k} className="staff-chip neutral">{k} · {v.toLocaleString()}</span>
                    ))}
              </div>
            </div>
          </>
        ) : (
          <p className="staff-muted">Loading telemetry metrics…</p>
        )}
      </section>

      <section className="staff-panel">
        <div className="staff-panel-head">
          <div className="staff-panel-title">
            <small>Live Ranking Engine Weights</small>
            <p>Tune ranking multipliers globally across Web and Android without shipping an update.</p>
          </div>
          <button className="staff-ghost" disabled={busy} onClick={resetWeights}>
            Reset Defaults (1.0)
          </button>
        </div>

        <div className="staff-weights-grid">
          {WEIGHT_FIELDS.map(field => {
            const val = Number(weights[field.key] ?? 1)
            return (
              <div key={field.key} className="staff-weight-card">
                <div className="staff-weight-head">
                  <label htmlFor={`w-${field.key}`}>{field.label}</label>
                  <input
                    id={`w-${field.key}`}
                    className="staff-weight-num"
                    type="number"
                    min={field.min}
                    max={field.max}
                    step={field.step}
                    value={val}
                    disabled={busy}
                    onChange={e => setWeights(w => ({ ...w, [field.key]: parseFloat(e.target.value) || 0 }))}
                  />
                </div>
                <input
                  className="staff-weight-slider"
                  type="range"
                  aria-label={`${field.label} slider`}
                  min={field.min}
                  max={field.max}
                  step={field.step}
                  value={Math.min(field.max, Math.max(field.min, val))}
                  disabled={busy}
                  onChange={e => setWeights(w => ({ ...w, [field.key]: parseFloat(e.target.value) }))}
                />
                <p className="staff-weight-hint">{field.hint}</p>
              </div>
            )
          })}

          <div className="staff-weight-card">
            <div className="staff-weight-head">
              <label htmlFor="w-retention">Signal Retention (days)</label>
              <input
                id="w-retention"
                className="staff-weight-num"
                type="number"
                min={7}
                max={365}
                step={1}
                value={weights.retention_days}
                disabled={busy}
                onChange={e => setWeights(w => ({ ...w, retention_days: Math.max(7, Math.min(365, parseInt(e.target.value, 10) || 180)) }))}
              />
            </div>
            <input
              className="staff-weight-slider"
              type="range"
              aria-label="Retention window slider"
              min={7}
              max={365}
              step={1}
              value={weights.retention_days}
              disabled={busy}
              onChange={e => setWeights(w => ({ ...w, retention_days: parseInt(e.target.value, 10) || 180 }))}
            />
            <p className="staff-weight-hint">Training signals older than this are auto-pruned daily.</p>
          </div>
        </div>

        <div className="staff-action-footer">
          <button className="staff-btn primary" disabled={busy} onClick={() => void saveWeights()}>
            <Check size={14}/> Save Live Weights
          </button>
        </div>
      </section>
    </div>
  )
}
