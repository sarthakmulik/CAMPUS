import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Building2, Check, ChevronRight, EyeOff, Globe, Globe2, GraduationCap, Lock,
  Network, Plus, Search, Users, X, Loader2, RefreshCw, Sparkles, Clock, UserPlus,
} from 'lucide-react'
import * as db from '../lib/db'
import * as cm from '../lib/communities'
import { popSubviewEntry, useOverlayBackGuard } from '../lib/navHistory'
import { useEscapeKey } from '../lib/menuDismiss'
import { useBodyScrollLock } from '../lib/scrollLock'
import CommunityDetail from './CommunityDetail'
import { initialsFor, friendlyMessage } from '../lib/db'
import { useSignedMediaUrl } from '../lib/signedMedia'

type Identity = { id: string; name: string; username: string; initials: string }

type Props = {
  identity: Identity | null
  configured: boolean
  colleges: db.College[]
  myCollegeId: string | null
  requireAuth: (reason: string, returnTo?: string) => boolean
  notify: (message: string) => void
  onOpenMention: (profileId: string) => void
  openCommunityId: string | null
  setOpenCommunityId: (id: string | null) => void
  /** tab history plumbing for device Back (see navHistory policy) */
  onCommunityTabChange?: (tab: string) => void
  restoreCommunityTab?: string | null
}

const SCOPE_FILTERS = ['Discover', 'My Communities', 'My College'] as const
type ScopeFilter = typeof SCOPE_FILTERS[number]

const SORT_MODES = [
  { value: 'popular', label: 'Popular' },
  { value: 'new', label: 'New' },
] as const
type SortMode = typeof SORT_MODES[number]['value']

const PAGE_SIZE = 24

function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
}

function memberSinceLabel(iso: string): string {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return ''
  const months = Math.max(0, Math.round((Date.now() - then) / (1000 * 60 * 60 * 24 * 30.4)))
  if (months < 1) return 'new community'
  if (months === 1) return '1 month old'
  if (months < 12) return `${months} months old`
  return `${Math.round(months / 12)} year${months >= 24 ? 's' : ''} old`
}

export default function Communities({
  identity, configured, colleges, myCollegeId, requireAuth, notify,
  onOpenMention, openCommunityId, setOpenCommunityId, onCommunityTabChange, restoreCommunityTab,
}: Props) {
  const [scope, setScope] = useState<ScopeFilter>('Discover')
  const [sortMode, setSortMode] = useState<SortMode>('popular')
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [category, setCategory] = useState('All')
  const [rows, setRows] = useState<cm.CommunitySummary[]>(() => cm.peekCommunitiesList({
    query: '',
    scope: 'any',
    category: 'any',
    collegeId: undefined,
    membership: 'any',
    sort: 'popular',
    limit: PAGE_SIZE,
    offset: 0,
  }) ?? [])
  const [invites, setInvites] = useState<cm.InviteSummary[]>(() => cm.peekMyInvites() ?? [])
  const [inviteBusy, setInviteBusy] = useState<string | null>(null)
  const [loading, setLoading] = useState(() => !cm.peekCommunitiesList({
    query: '',
    scope: 'any',
    category: 'any',
    collegeId: undefined,
    membership: 'any',
    sort: 'popular',
    limit: PAGE_SIZE,
    offset: 0,
  }))
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [page, setPage] = useState(0)
  const [createdOpen, setCreatedOpen] = useState(false)
  const [categoryOverflow, setCategoryOverflow] = useState({ left: false, right: false })
  const debounceRef = useRef<number | null>(null)
  const requestIdRef = useRef(0)
  const categoryRowRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (debounceRef.current) window.clearTimeout(debounceRef.current)
    debounceRef.current = window.setTimeout(() => {
      setDebouncedQuery(query)
    }, 350)
    return () => {
      if (debounceRef.current) window.clearTimeout(debounceRef.current)
    }
  }, [query])

  const updateCategoryOverflow = useCallback(() => {
    const row = categoryRowRef.current
    if (!row) return
    const maxScroll = row.scrollWidth - row.clientWidth
    const left = row.scrollLeft > 2
    const right = maxScroll - row.scrollLeft > 2
    setCategoryOverflow(current => current.left === left && current.right === right ? current : { left, right })
  }, [])

  useEffect(() => {
    updateCategoryOverflow()
    window.addEventListener('resize', updateCategoryOverflow)
    return () => window.removeEventListener('resize', updateCategoryOverflow)
  }, [updateCategoryOverflow])

  const paramsFor = useCallback((activeScope: ScopeFilter, activeQuery: string, activePage: number): cm.ListCommunitiesParams => {
    const base: cm.ListCommunitiesParams = {
      query: activeQuery.trim(),
      category: category === 'All' ? 'any' : category,
      sort: sortMode,
      limit: PAGE_SIZE,
      offset: activePage * PAGE_SIZE,
    }
    if (activeScope === 'My Communities') return { ...base, membership: 'member' as const }
    if (activeScope === 'My College') return { ...base, scope: 'college' as const, collegeId: myCollegeId }
    return base
  }, [category, myCollegeId, sortMode])

  const load = useCallback(async (activeScope: ScopeFilter, activePage: number, mode: 'replace' | 'append') => {
    if (!configured) {
      setLoading(false)
      setLoadingMore(false)
      return
    }
    const requestId = ++requestIdRef.current
    const params = paramsFor(activeScope, debouncedQuery, activePage)
    let painted = false
    let serverDone = false
    if (mode === 'replace' && activePage === 0) {
      const hot = cm.peekCommunitiesList(params)
      if (hot) {
        setRows(hot)
        cm.warmCommunityLogos(hot)
        setLoading(false)
        painted = true
      } else {
        setLoading(true)
        void cm.readCommunitiesList(params).then(stored => {
          if (requestId !== requestIdRef.current || serverDone || !stored.length) return
          setRows(stored)
          cm.warmCommunityLogos(stored)
          setLoading(false)
          painted = true
        })
      }
    } else if (mode === 'replace') {
      setLoading(true)
    } else {
      setLoadingMore(true)
    }
    setError(null)
    try {
      const data = await cm.listCommunities(params)
      serverDone = true
      if (requestId !== requestIdRef.current) return
      setRows(prev => mode === 'append' ? [...prev, ...data] : data)
      if (mode === 'replace') cm.warmCommunityLogos(data)
      setPage(activePage)
    } catch (err) {
      if (requestId !== requestIdRef.current) return
      if (!painted) setError(friendlyMessage(err))
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false)
        setLoadingMore(false)
      }
    }
  }, [configured, paramsFor, debouncedQuery])

  useEffect(() => {
    void load(scope, 0, 'replace')
    if (!configured) return
    const params = paramsFor(scope, debouncedQuery, 0)
    return cm.subscribeCommunitiesList(params, fresh => {
      setRows(fresh)
      cm.warmCommunityLogos(fresh)
    })
  }, [load, scope, configured, paramsFor, debouncedQuery])

  /** Pending invitations for me — refreshed alongside the discovery grid and
   *  after any respond; answers go through respond_invite (definer RPC). */
  const loadInvites = useCallback(async () => {
    if (!configured || !identity) { setInvites([]); return }
    const warmInvites = cm.peekMyInvites()
    if (warmInvites) setInvites(warmInvites)
    else {
      void cm.readMyInvites().then(stored => { if (stored.length) setInvites(stored) })
    }
    try {
      setInvites(await cm.fetchMyInvites())
    } catch {
      if (!warmInvites) setInvites([]) // invitations stay invisible on failure — honest empty strip
    }
  }, [configured, identity])

  useEffect(() => {
    void loadInvites()
  }, [loadInvites])

  const respondToInvite = async (invite: cm.InviteSummary, accept: boolean) => {
    setInviteBusy(invite.invite_id)
    try {
      const result = await cm.respondInvite(invite.invite_id, accept)
      notify(result === 'accepted'
        ? `Welcome to ${invite.club_name}!`
        : `Invitation to ${invite.club_name} declined.`)
      setInvites(current => current.filter(i => i.invite_id !== invite.invite_id))
      refresh()
    } catch (err) {
      setError(friendlyMessage(err))
      void loadInvites()
    } finally {
      setInviteBusy(null)
    }
  }

  const refresh = useCallback(() => {
    setPage(0)
    void load(scope, 0, 'replace')
  }, [load, scope])

  const clearSearch = useCallback(() => {
    if (debounceRef.current) window.clearTimeout(debounceRef.current)
    setQuery('')
    setDebouncedQuery('')
    setPage(0)
  }, [])

  const selectScope = (next: ScopeFilter) => {
    if (next === scope) return
    setScope(next)
    setPage(0)
  }

  const selectSort = (next: SortMode) => {
    if (next === sortMode) return
    setSortMode(next)
    setPage(0)
  }

  const selectCategory = (next: string) => {
    if (next === category) return
    setCategory(next)
    setPage(0)
  }

  const loadMore = () => {
    if (loading || loadingMore) return
    void load(scope, page + 1, 'append')
  }

  const openCommunity = (id: string) => {
    const allowed = requireAuth('Sign in to open community pages.', 'Communities')
    if (!allowed) return
    setOpenCommunityId(id)
  }

  const joinRow = async (row: cm.CommunitySummary) => {
    if (!identity) {
      requireAuth('Sign in to join communities.', 'Communities')
      return
    }
    try {
      const result = await cm.joinCommunity(row.id)
      if (result === 'requested') notify(`Request sent to ${row.name} — a moderator will review it.`)
      else notify(`Welcome to ${row.name}!`)
      refresh()
    } catch (err) {
      setError(friendlyMessage(err))
    }
  }

  const cancelRequest = async (row: cm.CommunitySummary) => {
    try {
      await cm.cancelJoinRequest(row.id)
      notify('Request cancelled.')
      refresh()
    } catch (err) {
      setError(friendlyMessage(err))
    }
  }

  if (openCommunityId) {
    return (
      <CommunityDetail
        communityId={openCommunityId}
        identity={identity}
        configured={configured}
        requireAuth={requireAuth}
        notify={notify}
        onOpenMention={onOpenMention}
        onTabChange={tab => onCommunityTabChange?.(tab)}
        restoreTab={restoreCommunityTab}
        onBack={() => {
          // pop the detail's own history entry, then refresh the list beneath
          if (!popSubviewEntry()) setOpenCommunityId(null)
          refresh()
        }}
      />
    )
  }

  const activeQuery = debouncedQuery.trim()
  const activeCategory = category !== 'All' ? category : ''
  const emptyCopy: { icon: typeof Users; title: string; body: string } = (() => {
    if (scope === 'My College' && !myCollegeId) {
      return { icon: Building2, title: 'Pick your college first', body: 'Add your college on your profile to see communities from your campus.' }
    }
    if (scope === 'My Communities' && !identity) {
      return { icon: Users, title: 'Sign in to see your communities', body: 'Sign in to start or join communities.' }
    }
    const scopeLabel = scope === 'My Communities' ? ' in your communities' : scope === 'My College' ? ' at your college' : ''
    if (activeQuery) {
      const where = activeCategory ? ` in ${activeCategory}` : ''
      return {
        icon: Search,
        title: `No communities match “${activeQuery}”`,
        body: `Nothing found${where}${scopeLabel}. Try another search or clear it to see more.`,
      }
    }
    if (activeCategory) {
      if (scope === 'My Communities') {
        return {
          icon: Search,
          title: `No ${activeCategory} communities joined yet`,
          body: `You haven't joined any ${activeCategory} communities. Try another category or explore Discover.`,
        }
      }
      if (scope === 'My College') {
        return {
          icon: Search,
          title: `No ${activeCategory} communities at your college`,
          body: 'Try another category to see what’s active on your campus.',
        }
      }
      return {
        icon: Search,
        title: `No communities in ${activeCategory} yet`,
        body: 'Try another category or clear it to see all communities.',
      }
    }
    if (scope === 'My Communities') {
      return identity
        ? { icon: Users, title: 'No communities yet', body: 'Join a community from Discover to find your people.' }
        : { icon: Users, title: 'Sign in to see your communities', body: 'Sign in to start or join communities.' }
    }
    if (scope === 'My College') {
      return { icon: Building2, title: 'No communities at your college yet', body: 'Start one for your campus or explore communities in Discover.' }
    }
    return { icon: Search, title: 'No communities found', body: 'Try another search or filter — or start the first one.' }
  })()
  const emptyActionLabel = activeQuery && activeCategory
    ? 'Clear search and category'
    : activeQuery
      ? 'Clear search'
      : activeCategory
        ? 'Clear category'
        : ''
  const clearEmptyFilters = () => {
    if (activeQuery) clearSearch()
    if (activeCategory) {
      setCategory('All')
      setPage(0)
    }
  }

  return (
    <div className="communities-page">
      <header className="communities-head" data-tour="communities-head">
        <div>
          <h1 className="page-title">Communities</h1>
          <p className="page-subtitle">Spaces for your interests, branches, batches and dorm life — global or on your campus.</p>
        </div>
        <button
          type="button"
          className="primary-button communities-create-button"
          onClick={() => { if (!requireAuth('Sign in to create a community.', 'Communities')) return; setCreatedOpen(true) }}
        >
          <Plus size={17}/> Create community
        </button>
      </header>

      {invites.length > 0 && (
        <section className="invite-strip" aria-label="Community invitations">
          {invites.map(invite => (
            <div key={invite.invite_id} className="invite-strip-row">
              <span className="invite-icon" aria-hidden="true"><UserPlus size={15}/></span>
              <span className="invite-copy">
                <span className="invite-copy-main"><b>{invite.club_name}</b> invited you</span>
                {(invite.invited_by_username || invite.club_privacy === 'hidden') && (
                  <span className="invite-sub">
                    {invite.invited_by_username ? `by @${invite.invited_by_username}` : ''}
                    {invite.invited_by_username && invite.club_privacy === 'hidden' ? ' · ' : ''}
                    {invite.club_privacy === 'hidden' ? 'Hidden until you accept' : ''}
                  </span>
                )}
              </span>
              <span className="invite-actions">
                <button
                  type="button"
                  className="primary-button invite-accept"
                  disabled={inviteBusy === invite.invite_id}
                  onClick={() => void respondToInvite(invite, true)}
                >Join</button>
                <button
                  type="button"
                  className="secondary-button invite-decline"
                  disabled={inviteBusy === invite.invite_id}
                  onClick={() => void respondToInvite(invite, false)}
                >Decline</button>
              </span>
            </div>
          ))}
        </section>
      )}

      <div className="community-controls">
        <div className="community-scope" role="group" aria-label="Community discovery scope">
          {SCOPE_FILTERS.map(item => (
            <button
              key={item}
              type="button"
              aria-pressed={item === scope}
              onClick={() => selectScope(item)}
            >{item}</button>
          ))}
        </div>

        <div className="community-searchbar">
          <Search size={17}/>
          <input
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder="Search communities"
            aria-label="Search communities"
          />
          {query && (
            <button type="button" className="icon-button" onClick={clearSearch} aria-label="Clear search">
              <X size={16}/>
            </button>
          )}
        </div>

        <div className="community-sort" role="group" aria-label="Sort communities">
          {SORT_MODES.map(item => (
            <button
              key={item.value}
              type="button"
              aria-pressed={item.value === sortMode}
              onClick={() => selectSort(item.value)}
            >{item.label}</button>
          ))}
        </div>
      </div>

      <div className={`community-category-shell${categoryOverflow.left ? ' can-left' : ''}${categoryOverflow.right ? ' can-right' : ''}`}>
        <div
          className="community-category-row"
          ref={categoryRowRef}
          onScroll={updateCategoryOverflow}
          data-no-page-swipe="true"
          role="group"
          aria-label="Filter communities by category"
        >
          {['All', ...cm.COMMUNITY_CATEGORIES].map(item => (
            <button
              key={item}
              type="button"
              className={`community-chip${item === category ? ' on' : ''}`}
              aria-pressed={item === category}
              onClick={() => selectCategory(item)}
            >{item}</button>
          ))}
        </div>
        <span className="community-category-fade" aria-hidden="true"><ChevronRight size={14}/></span>
      </div>

      {error && (
        <div className="community-error" role="alert">
          <p>{error}</p>
          <button type="button" onClick={refresh}><RefreshCw size={15}/> Try again</button>
        </div>
      )}

      {loading && (
        <div className="community-grid" aria-label="Loading communities">
          {Array.from({ length: 6 }).map((_, index) => (
            <div key={index} className="community-card skeleton-card" aria-hidden="true">
              <div className="community-card-banner">
                <span className="community-card-fallback skeleton-block"/>
              </div>
              <div className="community-card-body">
                <div className="community-card-head">
                  <span className="avatar community-avatar skeleton-block"/>
                  <div className="community-card-ident skeleton-lines">
                    <span className="skeleton-block w60"/>
                    <span className="skeleton-block w40"/>
                  </div>
                </div>
                <div className="skeleton-lines skeleton-card-desc">
                  <span className="skeleton-block w90"/>
                  <span className="skeleton-block w70"/>
                </div>
                <div className="community-card-actions">
                  <span className="skeleton-block skeleton-button"/>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {!loading && !error && rows.length === 0 && (
        <div className="empty-state">
          <emptyCopy.icon size={30}/>
          <b>{emptyCopy.title}</b>
          <span>{emptyCopy.body}</span>
          {emptyActionLabel && (
            <button type="button" className="secondary-button empty-state-action" onClick={clearEmptyFilters}>
              {emptyActionLabel}
            </button>
          )}
        </div>
      )}

      {!loading && rows.length > 0 && (
        <>
          <div className="community-grid">
            {rows.map(row => (
              <CommunityCard
                key={row.id}
                row={row}
                onOpen={() => openCommunity(row.id)}
                onJoin={() => void joinRow(row)}
                onCancel={() => void cancelRequest(row)}
              />
            ))}
          </div>
          {rows.length >= (page + 1) * PAGE_SIZE && (
            <div className="community-more">
              <button type="button" onClick={loadMore} disabled={loadingMore}>
                {loadingMore ? <Loader2 size={16} className="spin"/> : null}
                {loadingMore ? 'Loading…' : 'Load more communities'}
              </button>
            </div>
          )}
        </>
      )}

      {createdOpen && (
        <CreateCommunityModal
          identity={identity}
          colleges={colleges}
          myCollegeId={myCollegeId}
          onClose={() => setCreatedOpen(false)}
          onCreated={(id, name) => {
            setCreatedOpen(false)
            notify(`${name} is live — you are its first owner.`)
            setOpenCommunityId(id)
          }}
        />
      )}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Cards                                                                       */
/* -------------------------------------------------------------------------- */

function CommunityCard({ row, onOpen, onJoin, onCancel }: {
  row: cm.CommunitySummary
  onOpen: () => void
  onJoin: () => void
  onCancel: () => void
}) {
  const member = row.my_status === 'active'
  const pending = row.my_status === 'pending'
  const banned = row.my_status === 'banned'
  const canOpen = !banned && (member || row.privacy !== 'hidden')
  const initials = initialsFor(row.name, row.slug)
  // presentation-resolved sources (0051): the media bucket is private
  const coverMedia = useSignedMediaUrl(row.cover_image_url)
  const logoMedia = useSignedMediaUrl(row.logo_url)
  const description = row.description?.trim()

  return (
    <article
      className={`community-card${canOpen ? ' is-openable' : ''}`}
      onClick={canOpen ? event => {
        if ((event.target as HTMLElement).closest('button, a, input, select, textarea')) return
        onOpen()
      } : undefined}
    >
      <div className="community-card-banner">
        {coverMedia.ready && coverMedia.url
          ? <img src={coverMedia.url} alt="" loading="lazy"/>
          : <span className={`community-card-fallback ${bannerTone(row.slug)}`} aria-hidden="true"/>}
      </div>
      <div className="community-card-body">
        <div className="community-card-head">
          <span className="avatar community-avatar">
            {logoMedia.ready && logoMedia.url
              ? <img src={logoMedia.url} alt="" loading="lazy"/>
              : initials}
          </span>
          <div className="community-card-ident">
            <div className="community-card-title-row">
              {canOpen ? (
                <button
                  type="button"
                  className="community-card-title"
                  onClick={onOpen}
                  aria-label={`Open ${row.name}`}
                >{row.name}</button>
              ) : (
                <span className="community-card-title">{row.name}</span>
              )}
              {member && <span className="community-joined-chip"><Check size={11}/> Member</span>}
              {pending && <span className="community-pending-chip"><Clock size={11}/> Requested</span>}
              {banned && <span className="community-banned-chip">Removed</span>}
            </div>
            <div className="community-card-sub">
              <span className="community-card-scope">
                {row.scope === 'college'
                  ? <><Building2 size={11}/>{row.college_short_name ?? row.college_name ?? 'College'}</>
                  : row.scope === 'group'
                    ? <><Network size={11}/>Institution group</>
                    : row.scope === 'department'
                      ? <><GraduationCap size={11}/>Department</>
                      : <><Globe2 size={11}/>Global</>}
              </span>
              {row.privacy === 'private' && (
                <span className="community-card-privacy private"><Lock size={10}/> Private</span>
              )}
              {row.privacy === 'hidden' && (
                <span className="community-card-privacy hidden"><EyeOff size={10}/> Hidden</span>
              )}
            </div>
          </div>
        </div>

        <p className={`community-card-desc${description ? '' : ' is-empty'}`}>
          {description || 'No description yet.'}
        </p>

        <div className="community-card-meta">
          {row.category && <span className="community-card-category">{row.category}</span>}
          <span className="community-card-members">
            <Users size={12}/> {row.member_count} member{row.member_count === 1 ? '' : 's'}
          </span>
          <span className="community-card-age">{memberSinceLabel(row.created_at)}</span>
        </div>

        <div className="community-card-actions">
          {member && (
            <span className="community-card-open-cue" aria-hidden="true">
              Open community <ChevronRight size={14}/>
            </span>
          )}
          {pending && (
            <button type="button" className="ghost-action" onClick={onCancel}>
              Cancel request
            </button>
          )}
          {!member && !pending && !banned && row.privacy === 'public' && (
            <button type="button" className="primary-button" onClick={onJoin}>Join</button>
          )}
          {!member && !pending && !banned && row.privacy === 'private' && (
            <button type="button" className="primary-button" onClick={onJoin}>
              <UserPlus size={13}/> Request
            </button>
          )}
          {!member && !pending && !banned && row.privacy === 'hidden' && (
            <span className="community-card-note">Invite only — ask a member</span>
          )}
          {banned && (
            <span className="community-card-note">Moderators removed you from this community.</span>
          )}
        </div>
      </div>
    </article>
  )
}

function bannerTone(seed: string): string {
  let hash = 0
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) % 997
  return `tone-${hash % 3}`
}

/* -------------------------------------------------------------------------- */
/* Create-flow wizard                                                          */
/* -------------------------------------------------------------------------- */

const WIZARD_STEPS = ['Basics', 'Scope', 'Privacy', 'Rules & review'] as const

function CreateCommunityModal({ identity, colleges, myCollegeId, onClose, onCreated }: {
  identity: Identity | null
  colleges: db.College[]
  myCollegeId: string | null
  onClose: () => void
  onCreated: (id: string, name: string) => void
}) {
  const [step, setStep] = useState(0)
  const [name, setName] = useState('')
  const [slug, setSlug] = useState('')
  const [slugTouched, setSlugTouched] = useState(false)
  const [description, setDescription] = useState('')
  const [category, setCategory] = useState<typeof cm.COMMUNITY_CATEGORIES[number]>('Other')
  const [scope, setScope] = useState<cm.CommunityScope | null>(null)
  const [collegeId, setCollegeId] = useState<string>(myCollegeId ?? '')
  const [myDepartment, setMyDepartment] = useState<{ id: string; name: string } | null>(null)
  const [privacy, setPrivacy] = useState<cm.CommunityPrivacy | null>(null)
  const [rules, setRules] = useState('')
  const [logoUrl, setLogoUrl] = useState<string | null>(null)
  const [coverUrl, setCoverUrl] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [logoBusy, setLogoBusy] = useState(false)
  const [coverBusy, setCoverBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const logoInputRef = useRef<HTMLInputElement>(null)
  const coverInputRef = useRef<HTMLInputElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const [discardOpen, setDiscardOpen] = useState(false)

  // The sheet owns its own scroll; lock the page behind it while mounted
  // (same convention as the create-event / create-listing wizards).
  useBodyScrollLock()

  const effectiveSlug = slugTouched ? slugify(slug) : slugify(name)

  // Anything the student would lose if the sheet closed right now. The step
  // number alone is not a draft — only entered values or uploaded art count.
  const hasDraft = name.trim() !== '' || slug.trim() !== '' || description.trim() !== '' ||
    rules.trim() !== '' || category !== 'Other' || scope !== null || privacy !== null ||
    (Boolean(myCollegeId) && collegeId !== myCollegeId) ||
    Boolean(logoUrl) || Boolean(coverUrl) || logoBusy || coverBusy

  /** Runs for ×, backdrop, Escape and Android Back. Returns false when the
   *  sheet stays mounted (Busy lock / confirmation) so navHistory keeps the
   *  overlay's Back guard in place. */
  const requestClose = (): boolean => {
    if (busy) return false
    if (discardOpen) { setDiscardOpen(false); return false }
    if (hasDraft) { setDiscardOpen(true); return false }
    onClose()
    return true
  }

  useOverlayBackGuard(true, requestClose)
  useEscapeKey(true, requestClose)

  const showError = (message: string) => {
    setError(message)
    if (bodyRef.current) bodyRef.current.scrollTop = 0
  }

  // keep the wizard body at its top when moving between steps or when an
  // error (rendered at the top of the scroll body) appears
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0
  }, [step])

  useEffect(() => {
    if (error && bodyRef.current) bodyRef.current.scrollTop = 0
  }, [error])

  // 0064: the department scope is anchored on the caller's OWN department —
  // the server re-derives it and refuses anyone who is not in one.
  useEffect(() => {
    if (!identity) return
    let live = true
    void (async () => {
      try {
        const profile = await db.fetchProfile(identity.id)
        if (!live || !profile) return
        const id = profile.department_id ?? null
        const label = profile.academic?.departmentName ?? null
        if (id && label) setMyDepartment({ id, name: label })
      } catch {
        /* scope choice degrades to the other three options */
      }
    })()
    return () => { live = false }
  }, [identity])

  const localError = (): string | null => {
    const trimmedName = name.trim()
    if (trimmedName.length < 3 || trimmedName.length > 60) return 'Community name must be 3-60 characters.'
    if (effectiveSlug.length < 3) return 'The URL slug needs at least 3 characters.'
    if (scope === 'college') {
      if (!collegeId) return 'Pick the college this community belongs to.'
      if (myCollegeId && collegeId !== myCollegeId) return 'College communities belong to your own declared college.'
    }
    if (scope === 'department' && !myDepartment) {
      return 'Add your department on your profile first — department communities belong to a declared department.'
    }
    return null
  }

  const next = () => {
    const problem = step === 0 ? null : localError()
    if (step > 0 && problem) { showError(problem); return }
    // a step's required choice must exist before you can leave that step —
    // otherwise the gap only surfaces at submit, after the review said "Global"
    if (step === 0 && !name.trim()) { showError('Give the community a name.'); return }
    if (step === 1 && !scope) { showError('Choose the community scope.'); return }
    if (step === 2 && !privacy) { showError('Choose the community privacy.'); return }
    setError(null)
    setStep(current => Math.min(current + 1, WIZARD_STEPS.length - 1))
  }

  const pickLogo = async (file: File | undefined) => {
    if (!file || !identity) return
    const problem = db.validateAvatarFile(file)
    if (problem) { setError(problem); return }
    setLogoBusy(true)
    setError(null)
    try {
      const url = await db.uploadAvatar(identity.id, file)
      setLogoUrl(url)
    } catch (err) {
      setError(friendlyMessage(err))
    } finally {
      setLogoBusy(false)
    }
  }

  const pickCover = async (file: File | undefined) => {
    if (!file || !identity) return
    const problem = db.validateAvatarFile(file)
    if (problem) { setError(problem); return }
    setCoverBusy(true)
    setError(null)
    try {
      const url = await db.uploadMedia(identity.id, file, { audience: 'public', maxEdge: 1600 })
      setCoverUrl(url)
    } catch (err) {
      setError(friendlyMessage(err))
    } finally {
      setCoverBusy(false)
    }
  }

  const submit = async () => {
    if (!identity) return
    const problem = localError()
    if (problem) { showError(problem); return }
    if (!scope) { showError('Choose the community scope.'); return }
    if (!privacy) { showError('Choose the community privacy.'); return }
    setBusy(true)
    setError(null)
    try {
      const id = await cm.createCommunity({
        name: name.trim(),
        slug: effectiveSlug,
        description: description.trim(),
        category,
        scope,
        collegeId: scope === 'college' || scope === 'group' || scope === 'department' ? collegeId : null,
        departmentId: scope === 'department' ? (myDepartment?.id ?? null) : null,
        privacy,
        rules: rules.trim(),
        logoUrl,
        coverUrl,
      })
      onCreated(id, name.trim())
    } catch (err) {
      setError(friendlyMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="overlay community-create-overlay"
      role="presentation"
      onMouseDown={event => { if (event.target === event.currentTarget) requestClose() }}
    >
      <section
        className="community-create-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Create a community"
      >
        <header className="community-create-head">
          <div className="community-create-head-row">
            <div>
              <h2>Create a community</h2>
              <p className="community-create-sub" aria-live="polite">
                Step {step + 1} of {WIZARD_STEPS.length} · {WIZARD_STEPS[step]}
              </p>
            </div>
            <button
              type="button"
              className="icon-button"
              onClick={requestClose}
              disabled={busy}
              aria-label="Close create community"
            >
              <X size={18}/>
            </button>
          </div>
          <div className="wizard-track community-create-track" aria-hidden>
            {WIZARD_STEPS.map((label, index) => (
              <span key={label} className={index <= step ? 'on' : ''}/>
            ))}
          </div>
        </header>

        <div className="community-create-body" ref={bodyRef}>
          {error && <div className="form-error" role="alert">{error}</div>}

          {step === 0 && (
            <>
            <div className="community-create-images">
              <button className="community-avatar-picker" onClick={() => logoInputRef.current?.click()} disabled={logoBusy}>
                {logoBusy ? <Loader2 size={16} className="spin"/> : logoUrl ? <img src={logoUrl} alt=""/> : <Plus size={18}/>}
                <span>{logoUrl ? 'Change' : 'Avatar'}</span>
              </button>
              <button className="community-cover-picker" onClick={() => coverInputRef.current?.click()} disabled={coverBusy}>
                {coverBusy ? <Loader2 size={16} className="spin"/> : coverUrl ? <img src={coverUrl} alt=""/> : <><Plus size={18}/> <span>Cover image</span></>}
              </button>
              <input ref={logoInputRef} type="file" accept="image/*" hidden onChange={event => void pickLogo(event.target.files?.[0])}/>
              <input ref={coverInputRef} type="file" accept="image/*" hidden onChange={event => void pickCover(event.target.files?.[0])}/>
            </div>

            <label>
              Name
              <input value={name} onChange={event => { setName(event.target.value); setSlugTouched(false) }} maxLength={60} placeholder="e.g. Robotics & Makers"/>
            </label>
            <label>
              URL slug
              <span className="slug-preview">campus.app/communities/{effectiveSlug || '…'}</span>
              <input
                value={slug}
                onChange={event => { setSlug(event.target.value); setSlugTouched(true) }}
                placeholder="robotics-makers"
              />
            </label>
            <label>
              Description
              <textarea
                value={description}
                onChange={event => setDescription(event.target.value)}
                maxLength={500}
                rows={3}
                placeholder="What is this community about?"
              />
            </label>
            <div className="community-category-picker" role="group" aria-label="Category">
              {cm.COMMUNITY_CATEGORIES.map(item => (
                <button key={item} className={`community-chip${item === category ? ' on' : ''}`} aria-pressed={item === category} onClick={() => setCategory(item)}>{item}</button>
              ))}
            </div>
            </>
          )}

        {step === 1 && (
          <>
            <button className={`scope-choice${scope === 'global' ? ' on' : ''}`} aria-pressed={scope === 'global'} onClick={() => setScope('global')}>
              <Globe2 size={22}/>
              <div>
                <b>Global community</b>
                <p>Open to students of every college. Great for interests that go beyond one campus — hackathons, gaming, photography, careers.</p>
              </div>
            </button>
            <button className={`scope-choice${scope === 'college' ? ' on' : ''}`} aria-pressed={scope === 'college'} onClick={() => setScope('college')} disabled={!myCollegeId}>
              <Building2 size={22}/>
              <div>
                <b>College community</b>
                <p>{myCollegeId
                  ? 'Belongs to your declared college. Classmates of that college join; other colleges cannot.'
                  : 'Add your college on your profile first — college communities belong to a declared college.'}</p>
            {colleges.length > 0 && myCollegeId && (
                  <select value={collegeId} onChange={event => setCollegeId(event.target.value)} aria-label="College">
                    {colleges.map(college => (
                      <option key={college.id} value={college.id} disabled={college.id !== myCollegeId}>
                        {college.name}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </button>
            <button className={`scope-choice${scope === 'group' ? ' on' : ''}`} aria-pressed={scope === 'group'} onClick={() => setScope('group')} disabled={!myCollegeId}>
              <Network size={22}/>
              <div>
                <b>Institution group community</b>
                <p>{myCollegeId
                  ? 'Every verified college of your institution group joins. Reaches further than one campus, tighter than global.'
                  : 'Add your college on your profile first — group communities follow your college\'s institution group.'}</p>
              </div>
            </button>
            <button className={`scope-choice${scope === 'department' ? ' on' : ''}`} aria-pressed={scope === 'department'} onClick={() => setScope('department')} disabled={!myDepartment}>
              <GraduationCap size={22}/>
              <div>
                <b>Department community</b>
                <p>{myDepartment
                  ? `Belongs to ${myDepartment.name} on your declared college. Classmates of that department join; nobody else.`
                  : 'Add your department on your profile first — department communities belong to a declared department.'}</p>
              </div>
            </button>
            </>
          )}

        {step === 2 && (
          <>
            <button className={`privacy-choice${privacy === 'public' ? ' on' : ''}`} aria-pressed={privacy === 'public'} onClick={() => setPrivacy('public')}>
              <Globe size={20}/>
              <div><b>Public</b><p>Anyone can find it and read its feed; membership is open (college communities still check your declared college).</p></div>
            </button>
            <button className={`privacy-choice${privacy === 'private' ? ' on' : ''}`} aria-pressed={privacy === 'private'} onClick={() => setPrivacy('private')}>
              <Lock size={20}/>
              <div><b>Private</b><p>Anyone may find it, but joining needs a moderator's approval — or an invitation.</p></div>
            </button>
            <button className={`privacy-choice${privacy === 'hidden' ? ' on' : ''}`} aria-pressed={privacy === 'hidden'} onClick={() => setPrivacy('hidden')}>
              <EyeOff size={20}/>
              <div><b>Hidden</b><p>Invisible outside the community. Only members — and people holding a link — can reach it; joining is by invitation only.</p></div>
            </button>
            </>
          )}

        {step === 3 && (
          <>
            <label>
              Community rules <span className="optional-mark">(optional)</span>
              <textarea
                value={rules}
                onChange={event => setRules(event.target.value)}
                maxLength={2000}
                rows={4}
                placeholder="One rule per line — they appear on the community's About tab."
              />
            </label>
            <dl className="community-review">
              <div><dt>Name</dt><dd>{name.trim()}</dd></div>
              <div><dt>Slug</dt><dd>/communities/{effectiveSlug}</dd></div>
              <div><dt>Category</dt><dd>{category}</dd></div>
              <div><dt>Scope</dt><dd>{scope === 'college' ? `College — ${colleges.find(c => c.id === collegeId)?.name ?? 'your college'}`
              : scope === 'group' ? `Institution group — ${colleges.find(c => c.id === collegeId)?.name ?? 'your college'}`
              : scope === 'department' ? `Department — ${myDepartment?.name ?? 'your department'}`
              : scope === 'global' ? 'Global' : 'Not chosen yet'}</dd></div>
              <div><dt>Privacy</dt><dd className="capitalize">{privacy ?? 'Not chosen yet'}</dd></div>
            </dl>
            </>
          )}
        </div>

        <footer className={`community-create-foot${discardOpen ? ' confirming' : ''}`}>
          {discardOpen ? (
            <>
              <span className="community-discard-copy" role="status">Discard this draft?</span>
              <span className="wizard-flex"/>
              <button
                type="button"
                className="secondary-button"
                onClick={() => setDiscardOpen(false)}
                disabled={busy}
              >
                Keep editing
              </button>
              <button
                type="button"
                className="danger-button"
                onClick={onClose}
                disabled={busy}
              >
                Discard
              </button>
            </>
          ) : (
            <>
              {step > 0
                ? (
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => { setStep(step - 1); setError(null) }}
                    disabled={busy}
                  >
                    Back
                  </button>
                )
                : (
                  <button type="button" className="secondary-button" onClick={requestClose} disabled={busy}>
                    Cancel
                  </button>
                )}
              <span className="wizard-flex"/>
              {step < WIZARD_STEPS.length - 1
                ? (
                  <button type="button" className="primary-button" onClick={next} disabled={busy}>
                    Continue <ChevronRight size={15}/>
                  </button>
                )
                : (
                  <button
                    type="button"
                    className="primary-button"
                    onClick={() => void submit()}
                    disabled={busy || logoBusy || coverBusy}
                  >
                    {busy ? <><Loader2 size={16} className="spin"/> Creating…</> : <><Sparkles size={16}/> Create community</>}
                  </button>
                )}
            </>
          )}
        </footer>
      </section>
    </div>
  )
}
