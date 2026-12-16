import { useCallback, useEffect, useRef, useState } from 'react'
import {
  BadgeCheck, Bookmark, Building2, Camera, Clapperboard, EllipsisVertical,
  GraduationCap, Grid3X3, Layers, Link2, Loader2, Lock, MessageCircle, Play,
  Search, Share2, UserPlus, UserRound, X,
} from 'lucide-react'
import * as db from '../lib/db'
import {
  fetchCachedRelation, fetchMutualList, peekCachedRelation, readCachedRelation,
  relationshipExplanation, type MutualPerson, type SocialRelation,
} from '../lib/socialGraph'
import { tapHaptic } from '../platform/haptics'
import { publicWebOrigin } from '../platform/platform'
import { shareLink } from '../platform/share'
import { onAppResume } from '../platform/lifecycle'
import type { CampusPost, Caps, College, PersonResult, Profile as DbProfile, ProfileStats } from '../lib/db'
import { friendlyMessage, initialsFor } from '../lib/db'
import { useSignedMedia, useSignedMediaUrl } from '../lib/signedMedia'
import ProfileSettings from './ProfileSettings'
import AvatarImage from './AvatarImage'
import RichText from './RichText'
import { resolveAcademicProgress } from '../lib/academicCalendar'

type Props = {
  /** null → the signed-in member's own profile */
  profileId: string | null
  myUserId: string
  colleges: College[]
  isMember: boolean
  caps: Caps
  patchProfile: (patch: db.ProfilePatch) => Promise<string | null>
  reloadProfile: () => void
  ownProfile: DbProfile | null
  onMessagePerson: (id: string) => void
  onToggleFollow: (id: string, current: boolean) => Promise<boolean>
  onOpenMention: (profileId: string) => void
  onOpenHashtag: (query: string) => void
  onSignOut: () => void
  /** tap a grid tile → App's existing comments/detail sheet for that post */
  onOpenPost?: (post: CampusPost) => void
  /** empty-state CTA → App's existing global composer ('post' | 'reel') */
  onCreatePost?: (kind: 'post' | 'reel') => void
  onOpenConsent?: () => void
  onOpenBookmarks?: () => void
}

export default function Profile({ profileId, myUserId, colleges, isMember, caps, patchProfile, reloadProfile, ownProfile, onMessagePerson, onToggleFollow, onOpenMention, onOpenHashtag, onSignOut, onOpenPost, onCreatePost, onOpenConsent, onOpenBookmarks }: Props) {
  // The signed-in member's row is already in memory (AuthProvider), so your own
  // profile paints on the very first frame instead of waiting for a round trip.
  const seeded = !profileId || profileId === myUserId ? ownProfile : null
  const [profile, setProfile] = useState<DbProfile | null>(seeded)
  const [stats, setStats] = useState<ProfileStats | null>(null)
  const [followTab, setFollowTab] = useState<'post' | 'reel'>('post')
  const [posts, setPosts] = useState<CampusPost[]>([])
  const [postsLoading, setPostsLoading] = useState(true)
  const [loading, setLoading] = useState(!seeded)
  /** The profile id currently painted — a switch to a cold profile may show a skeleton. */
  const paintedRef = useRef<string | null>(seeded ? (profileId ?? myUserId) : null)
  /** Guards against a slow response for the previous member landing on this one. */
  const loadSeqRef = useRef(0)
  const postsSeqRef = useRef(0)
  const [error, setError] = useState<string | null>(null)
  const [following, setFollowing] = useState(false)
  const [followBusy, setFollowBusy] = useState(false)
  const [memberList, setMemberList] = useState<{ mode: 'followers' | 'following' | 'mutuals' | null; rows: PersonResult[] }>({ mode: null, rows: [] })
  const [listLoading, setListLoading] = useState(false)
  /** the caller's real relation to this member (0065); null = nothing to say */
  const [relation, setRelation] = useState<SocialRelation | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsInitialView, setSettingsInitialView] = useState<'menu' | 'account'>('menu')
  const [avatarLightboxOpen, setAvatarLightboxOpen] = useState(false)
  const [memberQuery, setMemberQuery] = useState('')
  const [verifyNote, setVerifyNote] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const noteTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => { if (noteTimer.current) window.clearTimeout(noteTimer.current) }, [])

  // Keep top/bottom chrome synced whenever switching between Profile and Settings
  // or between Posts/Reels grids or another member's profile.
  useEffect(() => {
    if (typeof window === 'undefined') return
    window.dispatchEvent(new CustomEvent('campus:chrome-reset'))
  }, [settingsOpen, followTab, profileId])

  const isSelf = !profileId || profileId === myUserId

  // signed-out visitors get an honest gate instead of uuid errors from
  // queries that would run with an empty user id
  const viewingId = profileId ?? myUserId
  const canQuery = Boolean(viewingId)

  const load = useCallback(async () => {
    if (!canQuery) return
    // member profiles are hidden from signed-out visitors by RLS — invite them
    // in instead of pretending the member does not exist
    if (!isMember && profileId) {
      setError('Sign in to view member profiles — CAMPUS hides profiles from visitors.')
      setLoading(false)
      return
    }
    const id = viewingId
    const seq = ++loadSeqRef.current
    setError(null)
    let serverDone = false

    // 1. Paint what this device already knows. A revisit is instant; a cold
    //    profile keeps the skeleton until the first response arrives.
    const warm = db.peekProfileView(id)
    if (warm) {
      setProfile(warm.profile)
      setStats(warm.stats)
      paintedRef.current = id
      setLoading(false)
    } else if (paintedRef.current !== id) {
      setProfile(null)
      setStats(null)
      setLoading(true)
    }
    if (!warm) {
      void db.readProfileView(id).then(stored => {
        if (serverDone || seq !== loadSeqRef.current || !stored) return
        setProfile(stored.profile)
        setStats(stored.stats)
        paintedRef.current = id
        setLoading(false)
      })
    }

    // 2. The network always follows and stays authoritative.
    try {
      const view = await db.fetchProfileView(id)
      serverDone = true
      if (seq !== loadSeqRef.current) return
      setProfile(view.profile)
      setStats(view.stats)
      paintedRef.current = id
    } catch (e) {
      serverDone = true
      if (seq !== loadSeqRef.current) return
      // A painted cache stays on screen; only a blank screen gets the error.
      if (paintedRef.current !== id) setError(friendlyMessage(e))
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }, [profileId, myUserId, isMember, canQuery, viewingId])

  useEffect(() => { void load() }, [load])

  // Keep own profile header synced immediately when edited in settings or
  // refreshed by AuthProvider.
  useEffect(() => {
    if (!isSelf || !ownProfile) return
    setProfile(current => current ? { ...current, ...ownProfile } : ownProfile)
    paintedRef.current = ownProfile.id
    setLoading(false)
  }, [isSelf, ownProfile])

  // the viewer follows this member?
  useEffect(() => {
    if (isSelf || !isMember || !myUserId || !profileId) { setFollowing(false); return }
    let cancelled = false
    let serverDone = false
    const warm = db.peekProfileFollow(profileId)
    if (warm !== null) setFollowing(warm)
    else {
      setFollowing(false)
      void db.readProfileFollow(profileId).then(stored => {
        if (!cancelled && !serverDone && stored !== null) setFollowing(stored)
      })
    }
    void db.fetchProfileFollow(myUserId, profileId)
      .then(value => { serverDone = true; if (!cancelled) setFollowing(value) })
      .catch(() => { serverDone = true })
    return () => { cancelled = true }
  }, [profileId, myUserId, isMember, isSelf])

  // the full relation — one server call, and it also carries the mutual count
  // the header shows. A failure leaves the header without chips, never a guess.
  useEffect(() => {
    if (!isMember || !profileId || isSelf) { setRelation(null); return }
    let cancelled = false
    let serverDone = false
    const warm = peekCachedRelation(profileId)
    if (warm !== undefined) setRelation(warm)
    else {
      setRelation(null)
      void readCachedRelation(profileId).then(stored => {
        if (!cancelled && !serverDone && stored !== undefined) setRelation(stored)
      })
    }
    void fetchCachedRelation(profileId)
      .then(row => { serverDone = true; if (!cancelled) setRelation(row) })
      .catch(() => { serverDone = true /* no relation is an honest state, not an error */ })
    return () => { cancelled = true }
  }, [profileId, isMember, isSelf])

  // uploads for the active tab (self always sees their own)
  const loadPosts = useCallback(() => {
    if (!profile) return
    const locked = !isSelf && Boolean(profile.is_private) && !following
    if (locked) { setPosts([]); setPostsLoading(false); return }
    const id = profile.id
    const seq = ++postsSeqRef.current
    let serverDone = false
    // Grid first from the device, then the server — same rule as the header.
    const warm = db.peekProfilePosts(id, followTab, 24)
    let painted = Boolean(warm)
    if (warm) {
      setPosts(warm)
      setPostsLoading(false)
    } else {
      setPosts([])
      setPostsLoading(true)
    }
    const paint = (rows: CampusPost[]) => {
      if (seq !== postsSeqRef.current) return
      setPosts(rows)
      setPostsLoading(false)
    }
    if (!warm) {
      void db.readProfilePosts(id, followTab, 24).then(rows => {
        if (!serverDone && rows) { painted = true; paint(rows) }
      })
    }
    void db.fetchProfilePosts(id, followTab, 24)
      .then(rows => { serverDone = true; paint(rows) })
      .catch(e => {
        serverDone = true
        if (seq !== postsSeqRef.current) return
        // Cached tiles stay usable; only an empty grid reports the failure.
        if (!painted) setError(friendlyMessage(e))
        setPostsLoading(false)
      })
  }, [profile, isSelf, following, followTab])

  useEffect(() => {
    loadPosts()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile?.id, followTab, following])

  // Revalidate silently when returning to the Android app on a profile screen.
  useEffect(() => {
    if (!canQuery) return
    return onAppResume(() => {
      void load()
      loadPosts()
      if (!isSelf && isMember && myUserId && profileId) {
        void db.fetchProfileFollow(myUserId, profileId).then(setFollowing).catch(() => {})
        void fetchCachedRelation(profileId).then(setRelation).catch(() => {})
      }
    })
  }, [canQuery, load, loadPosts, isSelf, isMember, myUserId, profileId])

  const listReqRef = useRef(0)

  async function openMemberList(mode: 'followers' | 'following' | 'mutuals') {
    if (!stats || !profile) return
    const req = ++listReqRef.current
    const targetProfileId = profile.id
    setMemberQuery('')
    setMemberList({ mode, rows: [] })
    if (mode === 'followers' && stats.followerCount === 0) return
    if (mode === 'following' && stats.followingCount === 0) return
    setListLoading(true)
    try {
      // mutuals come from the graph service, paginated on the server; the rest
      // keep using the existing follower list RPC
      const rows: PersonResult[] = mode === 'mutuals'
        ? (await fetchMutualList(targetProfileId, 50)).map((person: MutualPerson) => ({
          id: person.id,
          username: person.username,
          displayName: person.displayName,
          avatarUrl: person.avatarUrl,
          collegeShort: null,
          collegeId: null,
          isPrivate: false,
          isVerified: false,
        }))
        : await db.fetchFollowersList(targetProfileId, mode === 'followers', 50)
      if (req !== listReqRef.current) return
      setMemberList({ mode, rows })
    } catch (e) {
      if (req !== listReqRef.current) return
      setError(friendlyMessage(e))
      setMemberList({ mode: null, rows: [] })
    } finally {
      if (req === listReqRef.current) setListLoading(false)
    }
  }

  async function toggleFollow() {
    if (!profile || !isMember || followBusy) return
    setFollowBusy(true)
    try {
      const ok = await onToggleFollow(profile.id, following)
      if (ok) {
        setFollowing(value => !value)
        // keep the session-visible follower count honest without a refetch:
        // the mirror the row holds is updated inside the same toggle
        setStats(s => s ? { ...s, followerCount: s.followerCount + (following ? -1 : 1) } : s)
      }
    } finally {
      setFollowBusy(false)
    }
  }

  // admins hand out the verified tick; the server re-checks the role
  const isAdminViewer = ownProfile?.role === 'admin'
  const [verifyBusy, setVerifyBusy] = useState(false)

  async function toggleVerified() {
    if (!profile || !isAdminViewer) return
    setVerifyBusy(true)
    setVerifyNote(null)
    try {
      await db.setProfileVerified(profile.id, !profile.is_verified)
      await load()
    } catch (error) {
      setVerifyNote(friendlyMessage(error))
    } finally {
      setVerifyBusy(false)
    }
  }

  /** copy the #u/<username> deep link this app resolves in App.tsx:940 */
  async function copyProfileLink() {
    if (!profile) return
    const base = `${publicWebOrigin()}${window.location.pathname}`
    const link = profile.username ? `${base}#u/${profile.username}` : base
    try {
      await navigator.clipboard.writeText(link)
      showNote(profile.username ? 'Profile link copied.' : 'The home link was copied — this member has no username yet.')
    } catch {
      showNote(profile.username ? `Could not copy — the link is ${link}` : 'Could not copy a profile link.')
    }
  }

  async function shareProfile() {
    if (!profile) return
    tapHaptic(4)
    const base = `${publicWebOrigin()}${window.location.pathname}`
    const link = profile.username ? `${base}#u/${profile.username}` : base
    const label = profile.display_name?.trim() || (profile.username ? `@${profile.username}` : 'CAMPUS member')
    const outcome = await shareLink({
      title: `${label} on CAMPUS`,
      text: profile.username ? `Check out @${profile.username} on CAMPUS` : `Connect with ${label} on CAMPUS`,
      url: link,
    })
    if (outcome === 'copied') {
      showNote(profile.username ? 'Profile link copied to clipboard.' : 'CAMPUS link copied.')
    } else if (outcome === 'failed') {
      showNote(`Could not share — link: ${link}`)
    }
  }

  function showNote(message: string) {
    setNote(message)
    if (noteTimer.current) window.clearTimeout(noteTimer.current)
    noteTimer.current = window.setTimeout(() => setNote(null), 2700)
  }

  if (!canQuery) {
    return <section className="profile-page"><div className="section-hero-icon"><UserRound size={27}/></div><span className="eyebrow">CAMPUS / PROFILE</span><h2>Profiles</h2><p>Your profile appears once your member profile is loaded — join CAMPUS to post, follow and chat.</p></section>
  }
  if (loading) {
    return <section className="profile-page" aria-busy="true"><ProfileSkeleton/></section>
  }
  if (error || !profile) {
    return <section className="profile-page"><div className="search-error">{error || 'Profile not available.'}</div></section>
  }

  if (settingsOpen && isSelf) {
    return (
      <ProfileSettings
        profile={profile}
        colleges={colleges}
        userId={myUserId}
        caps={caps}
        initialView={settingsInitialView}
        patchProfile={patchProfile}
        reloadProfile={reloadProfile}
        onOpenConsent={onOpenConsent}
        onOpenBookmarks={() => { setSettingsOpen(false); onOpenBookmarks?.() }}
        onSignOut={onSignOut}
        onClose={() => { setSettingsOpen(false); setSettingsInitialView('menu'); void load() }}
      />
    )
  }

  const locked = !isSelf && Boolean(profile.is_private) && !following
  // 0057: the academic identity comes from the profile's own foreign keys
  // (group -> institution -> campus -> program -> department). The flat
  // directory list is only a fallback for databases without 0057.
  const academicInfo = profile.academic ?? null
  const collegeRow = colleges.find(c => c.id === profile.college_id)
  const college = academicInfo?.collegeShortName ?? collegeRow?.short_name
  const institutionName = academicInfo?.officialName ?? academicInfo?.collegeName ?? collegeRow?.name ?? college ?? null
  const locality = academicInfo?.campusLocality ?? academicInfo?.collegeLocality ?? collegeRow?.locality ?? null
  const campusName = academicInfo?.campusName ?? null

  const display = profile.display_name?.trim() || (profile.username ? `@${profile.username}` : 'CAMPUS member')

  // Academic line from the structured fields first, legacy free text second,
  // with Indian semester/year automatically progressed on Jan 1 / Jul 1 IST.
  const academicProgress = resolveAcademicProgress(profile)
  const displayYear = academicProgress.hasSchedule
    ? (academicProgress.effectiveYear === 6 ? 'Postgraduate' : `Year ${academicProgress.effectiveYear}`)
    : profile.year_of_study === 6
      ? 'Postgraduate'
      : profile.year_of_study
        ? `Year ${profile.year_of_study}`
        : null
  const displaySem = academicProgress.hasSchedule
    ? (academicProgress.isCompleted
        ? `Sem ${academicProgress.effectiveSemester} · Pass-out`
        : `Sem ${academicProgress.effectiveSemester}`)
    : profile.semester
      ? `Sem ${profile.semester}`
      : null

  const academicProgram = academicInfo?.programName ?? profile.course ?? null
  const academicDepartment = academicInfo?.departmentName ?? profile.department ?? null
  const academicPills = [academicProgram, academicDepartment, displayYear, displaySem].filter(Boolean) as string[]
  const locationLabel = [campusName, locality, academicInfo?.groupName].filter(Boolean).join(' · ')
  const hasAcademicCard = Boolean(institutionName || locationLabel || academicPills.length > 0)
  const hasUsername = Boolean(profile.username)

  const kindLabel = (post: CampusPost) => post.kind === 'confession' ? 'Confession'
    : post.kind === 'poll' ? 'Poll'
    : post.kind === 'reel' ? 'Reel' : 'Post'

  const filteredMembers = memberQuery.trim()
    ? memberList.rows.filter(person => {
        const q = memberQuery.trim().toLowerCase()
        return person.displayName.toLowerCase().includes(q)
          || (person.username ?? '').toLowerCase().includes(q)
          || (person.collegeShort ?? '').toLowerCase().includes(q)
      })
    : memberList.rows

  return (
    <section className="profile-page">
      <div className="profile-head">
        <div className="profile-hero">
          <button
            type="button"
            className="profile-avatar-btn"
            onClick={() => { tapHaptic(4); setAvatarLightboxOpen(true) }}
            aria-label={`View ${display}'s profile photo`}
          >
            <span className="avatar profile-avatar">
              <AvatarImage
                src={profile.avatar_url}
                fallback={initialsFor(display, profile.username ?? '')}
                alt={`${display}'s profile photo`}
                loading="eager"
              />
            </span>
            {isSelf && !profile.avatar_url && (
              <span className="profile-avatar-badge" aria-hidden="true">
                <Camera size={12} />
              </span>
            )}
          </button>

          <div className="profile-identity">
            <h1>
              <span>{display}</span>
              {profile.is_verified && <BadgeCheck size={17} className="verified-tick" aria-label="Verified"/>}
              {profile.is_private && (
                <span className="profile-private-chip">
                  <Lock size={10} aria-hidden="true" /> private
                </span>
              )}
            </h1>
            <small className={hasUsername ? undefined : 'profile-username-empty'}>
              {hasUsername ? `@${profile.username}` : 'no username yet'}
            </small>
            {college && (
              <span className="profile-college-tag">{college}</span>
            )}
          </div>

          <div className="profile-head-tools">
            <button type="button" className="icon-button" aria-label="Copy profile link" onClick={() => void copyProfileLink()}>
              <Link2 size={18}/>
            </button>
            {isSelf && (
              <button
                type="button"
                className="icon-button profile-settings-trigger"
                aria-label="Settings and activity"
                onClick={() => { tapHaptic(4); setSettingsInitialView('menu'); setSettingsOpen(true) }}
              >
                <EllipsisVertical size={20}/>
              </button>
            )}
          </div>
        </div>

        {profile.bio && (
          <p className="profile-bio"><RichText text={profile.bio} onMention={onOpenMention} onHashtag={onOpenHashtag}/></p>
        )}

        {hasAcademicCard && (
          <div className="profile-academic-card">
            {institutionName && (
              <div className="profile-academic-inst">
                <Building2 size={14} className="profile-academic-icon" aria-hidden="true" />
                <div className="profile-academic-copy">
                  <span className="profile-institution" title={institutionName}>{institutionName}</span>
                  {locationLabel && <small className="profile-academic-loc">{locationLabel}</small>}
                </div>
              </div>
            )}
            {academicPills.length > 0 && (
              <div className="profile-academic-pills">
                <GraduationCap size={13} className="profile-academic-icon" aria-hidden="true" />
                {academicPills.map((item, idx) => (
                  <span key={idx} className="profile-meta-chip">{item}</span>
                ))}
              </div>
            )}
          </div>
        )}

        {relation && (
          <div className="profile-relation" aria-label={relationshipExplanation(relation).join(', ')}>
            {(relation.mutual || relation.followsMe) && (
              <span className="profile-relation-chip is-mutual">
                {relation.mutual ? 'Follows you · mutual' : 'Follows you'}
              </span>
            )}
            {relation.commonFollowing > 0 && (
              <button type="button" className="profile-relation-chip is-link" onClick={() => void openMemberList('mutuals')}>
                {relation.commonFollowing === 1
                  ? '1 mutual connection'
                  : `${relation.commonFollowing} mutual connections`}
              </button>
            )}
            {relation.sharedClubs > 0 && (
              <span className="profile-relation-chip">
                {relation.sharedClubs === 1 ? '1 shared community' : `${relation.sharedClubs} shared communities`}
              </span>
            )}
            {relation.sameCollege && <span className="profile-relation-chip">Same college</span>}
            {relation.sameDepartment && <span className="profile-relation-chip">Same department</span>}
          </div>
        )}

        {stats && (
          <div className="profile-stats">
            <button type="button" className={followTab === 'post' ? 'on' : ''} onClick={() => setFollowTab('post')} aria-label={`Posts: ${stats.postCount}. Switch to posts`}>
              <b>{stats.postCount}</b><span>{stats.postCount === 1 ? 'post' : 'posts'}</span>
            </button>
            <button type="button" className={followTab === 'reel' ? 'on' : ''} onClick={() => setFollowTab('reel')} aria-label={`Reels: ${stats.reelCount}. Switch to reels`}>
              <b>{stats.reelCount}</b><span>{stats.reelCount === 1 ? 'reel' : 'reels'}</span>
            </button>
            <button type="button" onClick={() => void openMemberList('followers')} aria-label={`Followers: ${stats.followerCount}. Open list`}>
              <b>{stats.followerCount}</b><span>{stats.followerCount === 1 ? 'follower' : 'followers'}</span>
            </button>
            <button type="button" onClick={() => void openMemberList('following')} aria-label={`Following: ${stats.followingCount}. Open list`}>
              <b>{stats.followingCount}</b><span>following</span>
            </button>
          </div>
        )}

        <div className="profile-actions">
          {isSelf ? (
            <>
              <button
                type="button"
                className="profile-edit"
                onClick={() => { tapHaptic(4); setSettingsInitialView('account'); setSettingsOpen(true) }}
              >
                <UserRound size={15}/> Edit profile
              </button>
              <button type="button" className="profile-share" onClick={() => void shareProfile()}>
                <Share2 size={15}/> Share profile
              </button>
              {onOpenBookmarks && (
                <button
                  type="button"
                  className="profile-saved-btn"
                  aria-label="Saved posts"
                  title="Saved posts"
                  onClick={() => { tapHaptic(4); onOpenBookmarks() }}
                >
                  <Bookmark size={16}/>
                </button>
              )}
            </>
          ) : (
            <>
              {isAdminViewer && (
                <button type="button" className="profile-follow is-following" disabled={verifyBusy} onClick={() => void toggleVerified()}>
                  {verifyBusy ? <Loader2 size={14} className="search-spin"/> : <BadgeCheck size={14}/>} {profile.is_verified ? 'Unverify' : 'Verify'}
                </button>
              )}
              <button type="button" className={`profile-follow ${following ? 'is-following' : ''}`} disabled={followBusy} onClick={() => void toggleFollow()}>
                {followBusy ? <Loader2 size={14} className="search-spin"/> : following ? <><UserRound size={14}/> Following</> : <><UserPlus size={14}/> Follow</>}
              </button>
              <button type="button" className="profile-message" onClick={() => onMessagePerson(profile.id)}>
                <MessageCircle size={14}/> {following ? 'Message' : 'Chat request'}
              </button>
              <button type="button" className="profile-saved-btn" aria-label="Share profile" onClick={() => void shareProfile()}>
                <Share2 size={15}/>
              </button>
            </>
          )}
        </div>
        {verifyNote && <div className="settings-note">{verifyNote}</div>}
        {note && <div className="settings-note" role="status">{note}</div>}
      </div>

      {locked ? (
        <div className="profile-locked">
          <Camera size={26}/>
          <b>This account is private</b>
          <p>Follow to see this member's posts and reels.</p>
        </div>
      ) : (
        <>
          <div className="profile-segment" role="tablist" aria-label={`${display}'s uploads`}>
            <button type="button" role="tab" aria-selected={followTab === 'post'} className={followTab === 'post' ? 'on' : ''} onClick={() => setFollowTab('post')}>
              <Grid3X3 size={15}/> Posts
            </button>
            <button type="button" role="tab" aria-selected={followTab === 'reel'} className={followTab === 'reel' ? 'on' : ''} onClick={() => setFollowTab('reel')}>
              <Clapperboard size={15}/> Reels
            </button>
          </div>

          {postsLoading ? (
            <div className={`profile-grid ${followTab === 'reel' ? 'is-reels' : 'is-posts'}`} aria-hidden="true">
              {Array.from({ length: 6 }, (_, i) => <div key={i} className="profile-grid-item skeleton-tile"><span className="skeleton-fill"/></div>)}
            </div>
          ) : posts.length === 0 ? (
            <div className="profile-empty">
              <span className="profile-empty-icon">{followTab === 'reel' ? <Clapperboard size={24}/> : <Grid3X3 size={24}/>}</span>
              <b>{isSelf ? `No ${followTab === 'reel' ? 'reels' : 'posts'} yet` : `No ${followTab === 'reel' ? 'reels' : 'posts'} from this member yet`}</b>
              <p>{isSelf
                ? `Share your first ${followTab === 'reel' ? 'reel' : 'post'} with your campus.`
                : 'When they post, it appears here.'}</p>
              {isSelf && onCreatePost && (
                <button type="button" className="profile-empty-cta" onClick={() => onCreatePost(followTab === 'reel' ? 'reel' : 'post')}>
                  {followTab === 'reel' ? 'Create your first reel' : 'Create your first post'}
                </button>
              )}
            </div>
          ) : (
             <div className={`profile-grid ${followTab === 'reel' ? 'is-reels' : 'is-posts'}`}>
               {posts.map(post => (
                 <ProfileGridTile
                   key={post.id}
                   post={post}
                   onOpen={() => onOpenPost?.(post)}
                   kindLabel={kindLabel(post)}
                 />
               ))}
             </div>
           )}
         </>
       )}

      {memberList.mode && (
        <div
          className="overlay profile-sheet-overlay"
          onClick={e => { if (e.target === e.currentTarget) setMemberList({ mode: null, rows: [] }) }}
        >
          <div className="bottom-sheet profile-members-sheet" role="dialog" aria-modal="true" aria-label={memberList.mode}>
            <span className="sheet-grabber" aria-hidden="true" />
            <div className="profile-sheet-head">
              <h3>
                {memberList.mode === 'followers'
                  ? 'Followers'
                  : memberList.mode === 'following'
                    ? 'Following'
                    : 'Mutual connections'}
              </h3>
              <button
                type="button"
                className="icon-button"
                aria-label="Close list"
                onClick={() => setMemberList({ mode: null, rows: [] })}
              >
                <X size={18} />
              </button>
            </div>
            {!listLoading && memberList.rows.length > 5 && (
              <label className="profile-sheet-search">
                <Search size={14} aria-hidden="true" />
                <input
                  type="search"
                  value={memberQuery}
                  onChange={e => setMemberQuery(e.target.value)}
                  placeholder="Filter by name or @username…"
                />
              </label>
            )}
            <div className="profile-sheet-body">
              {listLoading && <div className="search-hint"><Loader2 size={15} className="search-spin"/>Loading…</div>}
              {!listLoading && filteredMembers.length === 0 && (
                <div className="search-hint">
                  {memberList.rows.length > 0
                    ? 'No matching people.'
                    : memberList.mode === 'mutuals'
                      ? 'No accounts you both follow yet — mutual connections appear here.'
                      : 'Nobody here yet — follows appear as members follow each other.'}
                </div>
              )}
              {filteredMembers.map(person => (
                <div key={person.id} className="search-row">
                  <button
                    type="button"
                    className="search-row-link"
                    onClick={() => { setMemberList({ mode: null, rows: [] }); onOpenMention(person.id) }}
                    aria-label={`Open ${person.displayName}'s profile`}
                  >
                    <span className="avatar small">
                      <AvatarImage src={person.avatarUrl} fallback={initialsFor(person.displayName, person.username ?? '')} />
                    </span>
                    <span className="search-row-copy">
                      <b>
                        {person.displayName}
                        {person.isVerified && <BadgeCheck size={13} className="verified-tick" aria-label="Verified" />}
                      </b>
                      <small>{person.username ? `@${person.username}` : ''}{person.collegeShort ? ` · ${person.collegeShort}` : ''}{person.isPrivate ? ' · private' : ''}</small>
                    </span>
                  </button>
                  {person.id !== myUserId && (
                    <button
                      type="button"
                      className="search-message"
                      onClick={() => { setMemberList({ mode: null, rows: [] }); onMessagePerson(person.id) }}
                    >
                      <MessageCircle size={13}/> Message
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {avatarLightboxOpen && (
        <div
          className="overlay profile-avatar-overlay"
          onClick={e => { if (e.target === e.currentTarget) setAvatarLightboxOpen(false) }}
        >
          <div className="profile-avatar-lightbox" role="dialog" aria-modal="true" aria-label={`${display}'s profile photo`}>
            <button
              type="button"
              className="icon-button profile-lightbox-close"
              aria-label="Close photo"
              onClick={() => setAvatarLightboxOpen(false)}
            >
              <X size={20} />
            </button>
            <div className="profile-lightbox-ring">
              <AvatarImage
                src={profile.avatar_url}
                fallback={initialsFor(display, profile.username ?? '')}
                alt={`${display}'s profile photo`}
                loading="eager"
              />
            </div>
            <div className="profile-lightbox-meta">
              <b>{display}</b>
              {hasUsername && <span>@{profile.username}</span>}
            </div>
            {isSelf && (
              <button
                type="button"
                className="profile-lightbox-cta"
                onClick={() => {
                  setAvatarLightboxOpen(false)
                  setSettingsInitialView('account')
                  setSettingsOpen(true)
                }}
              >
                <Camera size={15} /> {profile.avatar_url ? 'Update profile photo' : 'Add profile photo'}
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  )
}

/** Layout-matched skeleton (same tile shape as .profile-grid-item). */
function ProfileSkeleton() {
  return (
    <>
      <div className="profile-skeleton-head">
        <span className="skeleton-fill skeleton-avatar"/>
        <span className="skeleton-fill skeleton-name"/>
      </div>
      <div className="profile-grid is-posts">
        {Array.from({ length: 6 }, (_, i) => <div key={i} className="profile-grid-item skeleton-tile"><span className="skeleton-fill"/></div>)}
      </div>
    </>
  )
}

/** One grid tile. A real component (not a map-body callback) because 0051's
 *  signed-media resolution is a hook — hooks live in components, one per tile. */
function ProfileGridTile({ post, onOpen, kindLabel }: {
  post: CampusPost
  onOpen: () => void
  kindLabel: string
}) {
  // 0051 + 0080 + 0081: resolve media + optional external video poster through signed delivery
  const signed = useSignedMedia(post.media ?? null, post.id)
  const thumb = useSignedMediaUrl(post.thumbnailUrl ?? null, post.id)
  const retriedRef = useRef(false)
  useEffect(() => { retriedRef.current = false }, [post.id])
  const media = signed.ready ? (signed.urls[0] ?? null) : null
  const isVideo = post.kind === 'reel' || (media ? /\.(mp4|webm|mov)(\?|$)/i.test(media) : false)
  const isMulti = (post.media?.length ?? 0) > 1
  const excerpt = (post.body ?? '').trim()
  return (
    <button
      type="button"
      className={`profile-grid-item${media ? '' : ' is-text'}${!signed.ready ? ' is-loading' : ''}`}
      onClick={onOpen}
      aria-label={excerpt ? excerpt.slice(0, 70) : 'Open this post'}
    >
      {media
        ? <>
            {isVideo
              ? (thumb.url
                  ? <img src={thumb.url} alt="" loading="lazy" decoding="async" onError={e => { e.currentTarget.style.display = 'none' }}/>
                  : <video
                      src={media}
                      preload="metadata"
                      muted
                      playsInline
                      onError={() => {
                        if (!retriedRef.current && post.media?.[0]) {
                          retriedRef.current = true
                          void signed.refresh(post.media[0])
                        }
                      }}
                    />)
              : <img src={media} alt="" loading="lazy" decoding="async" onError={e => { e.currentTarget.style.display = 'none' }}/>}
            {isVideo && <span className="grid-play" aria-hidden="true"><Play size={15} fill="currentColor"/></span>}
            {!isVideo && isMulti && <span className="grid-multi" aria-hidden="true"><Layers size={13}/></span>}
            <span className="tile-foot">
              <span>{post.time}</span>
              {(post.likes > 0 || post.comments > 0) && (
                <span className="grid-meta">{post.likes > 0 && `♥ ${post.likes}`}{post.likes > 0 && post.comments > 0 ? ' · ' : ''}{post.comments > 0 && `${post.comments} 💬`}</span>
              )}
            </span>
          </>
        : <>
            {kindLabel !== 'Post' && <span className="grid-kind">{kindLabel}</span>}
            <span className="grid-text">{excerpt || 'Open this post'}</span>
            <span className="tile-foot">
              <span>{post.time}</span>
              {(post.likes > 0 || post.comments > 0) && (
                <span className="grid-meta">{post.likes > 0 && `♥ ${post.likes}`}{post.likes > 0 && post.comments > 0 ? ' · ' : ''}{post.comments > 0 && `${post.comments} 💬`}</span>
              )}
            </span>
          </>}
    </button>
  )
}
