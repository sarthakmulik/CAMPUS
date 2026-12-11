import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useSavedFlag } from '../lib/bookmarks'
import {
  BadgeCheck, BookOpen, Bookmark, Building2, ChartNoAxesColumn, Check, CheckCircle2, ChevronDown, Clock3,
  EyeOff, Flag, Heart, MessageCircle, MoreHorizontal, Pencil, Pin, Play, Repeat2, Share2, Sparkles, Trash2, VolumeX,
} from 'lucide-react'
import { relativeTime } from '../lib/db'
import { summarizeClosedPoll } from '../lib/polls'
import { useMenuDismiss } from '../lib/menuDismiss'
import { extractPostFeatures } from '../lib/algorithm/features'
import * as telemetry from '../lib/telemetry'
import {
  defaultAspectRatioForPost,
  getCachedMediaDims,
  isPortrait9x16,
  type MediaDimSource,
  recordMediaDims,
  subscribeMediaDims,
} from '../lib/mediaAspect'
import { useSignedMedia, useSignedMediaUrl } from '../lib/signedMedia'
import { tapHaptic } from '../platform/haptics'
import type { CampusPost, PollState } from '../types'
import AvatarImage from './AvatarImage'
import RichText from './RichText'
import ReelPlayer from './ReelPlayer'

export interface PostCardProps {
  post: CampusPost
  isOwn: boolean
  onLike: () => void
  onSave: () => void
  onComment: () => void
  onShare: () => void
  onReport: () => void
  onRepost: () => void
  onBlock: () => void
  onMute: () => void
  onEdit: () => void
  onDelete: () => void
  onMessage: () => void
  /** Moderators pin announcements inside community feeds; absent elsewhere. */
  onPin?: () => void
  onOpenMention: (profileId: string) => void
  onOpenTag: (query: string) => void
  /** hydrated poll state (batched with the feed page). `undefined` = still
   *  loading, `null` = unavailable; only polls carry these. */
  poll?: PollState | null
  /** submits the whole selection; resolves success so the UI can roll back */
  onVote?: (optionIds: string[]) => Promise<boolean>
  /** Above-the-fold priority hint (disables observer delay for top cards). */
  eager?: boolean
  /** Triggered once when the post enters the lookahead band (~900px). */
  onNearViewport?: () => void
  /** Redirects Feed video taps straight into full-screen Discover Reels. */
  onOpenReel?: (post: CampusPost) => void
  /** Hides redundant Confession/college pills inside the dedicated Confessions feed. */
  hideConfessionBadges?: boolean
  /** Hides duplicate college badge inside a campus-specific feed. */
  hideCampusChip?: boolean
}

const VIDEO_URL_RE = /\.(mp4|webm|mov|m4v|ogv)(?:[?#]|$)/i

function PostHeader({
  post,
  isOwn,
  canActOnAuthor,
  menuOpen,
  setMenuOpen,
  menuWrapRef,
  onOpenMention,
  onEdit,
  onDelete,
  onPin,
  onReport,
  onShare,
  onMute,
  onBlock,
  onMessage,
}: {
  post: CampusPost
  isOwn: boolean
  canActOnAuthor: boolean
  menuOpen: boolean
  setMenuOpen: (next: boolean | ((v: boolean) => boolean)) => void
  menuWrapRef: RefObject<HTMLDivElement>
  onOpenMention: (profileId: string) => void
  onEdit: () => void
  onDelete: () => void
  onPin?: () => void
  onReport: () => void
  onShare: () => void
  onMute: () => void
  onBlock: () => void
  onMessage: () => void
}) {
  return (
    <div className="post-head">
      <button
        className={`post-author-link${post.anonymous || !post.authorId ? ' static' : ''}`}
        onClick={() => { if (!post.anonymous && post.authorId) onOpenMention(post.authorId) }}
        aria-label={post.anonymous ? 'Anonymous confession' : `Open ${post.author}'s profile`}
        tabIndex={post.anonymous || !post.authorId ? -1 : 0}
      >
        <span className={`avatar post-avatar ${post.anonymous ? 'anonymous-avatar' : ''}`}>
          {post.anonymous
            ? <BookOpen size={21}/>
            : <AvatarImage src={post.authorAvatar} fallback={post.initials} />}
        </span>
        <span className="post-id">
          <span className="post-namerow">
            <b>{post.author}</b>
            {post.authorVerified && <BadgeCheck size={15} className="verified-tick" aria-label="Verified"/>}
          </span>
          <span className="post-idline">
            {post.handle && <><span>{post.handle}</span><i>·</i></>}
            <span>{post.time}</span>
            {post.editedAt && <><i>·</i><span className="edited-marker">edited {relativeTime(post.editedAt)}</span></>}
            {post.college && <><i>·</i><span>{post.college}</span></>}
          </span>
        </span>
      </button>
      <div ref={menuWrapRef} className="post-menu-wrap" style={{ display: 'contents' }}>
        <button className="icon-button more-button" onClick={() => setMenuOpen(v => !v)} aria-label="More options">
          <MoreHorizontal size={20}/>
        </button>
        {menuOpen && (
          <div className="post-menu">
            {isOwn && <button onClick={() => { onEdit(); setMenuOpen(false) }}><Pencil size={15}/> Edit post</button>}
            {isOwn && <button className="danger" onClick={() => { onDelete(); setMenuOpen(false) }}><Trash2 size={15}/> Delete post</button>}
            {onPin && <button onClick={() => { onPin(); setMenuOpen(false) }}>{post.isPinned ? <><Pin size={15}/> Unpin from top</> : <><Pin size={15}/> Pin to top</>}</button>}
            <button onClick={() => { onReport(); setMenuOpen(false) }}><Flag size={15}/> Report post</button>
            <button onClick={() => { onShare(); setMenuOpen(false) }}><Share2 size={15}/> Copy post text</button>
            {canActOnAuthor && !isOwn && <button onClick={() => { onMute(); setMenuOpen(false) }}><VolumeX size={15}/> Mute {post.handle}</button>}
            {canActOnAuthor && !isOwn && <button onClick={() => { onBlock(); setMenuOpen(false) }}><EyeOff size={15}/> Block {post.handle}</button>}
            {canActOnAuthor && !isOwn && <button onClick={() => { onMessage(); setMenuOpen(false) }}><MessageCircle size={15}/> Message {post.handle}</button>}
          </div>
        )}
      </div>
    </div>
  )
}

function PostMedia({ children }: { children: ReactNode }) {
  return <div className="post-media-slot">{children}</div>
}

function PostActions({
  post,
  saved,
  onLike,
  onComment,
  onRepost,
  onShare,
  onSave,
  onReport,
}: {
  post: CampusPost
  saved: boolean
  onLike: () => void
  onComment: () => void
  onRepost: () => void
  onShare: () => void
  onSave: () => void
  onReport: () => void
}) {
  return (
    <div className="post-actions" onMouseDown={e => { if ((e.target as HTMLElement).closest('button')) e.preventDefault() }}>
      <button className={post.liked ? 'liked' : ''} onClick={() => { if (!post.liked) tapHaptic(8); onLike() }} aria-label={`Like post (${post.likes})`}>
        <Heart size={19} fill={post.liked ? 'currentColor' : 'none'}/><span>{post.likes}</span>
      </button>
      <button onClick={onComment} aria-label={`Comment (${post.comments})`}>
        <MessageCircle size={19}/><span>{post.comments}</span>
      </button>
      <button className={post.reposted ? 'reposted' : ''} onClick={onRepost} aria-label={`Repost (${post.reposts})`}>
        <Repeat2 size={19}/><span>{post.reposts}</span>
      </button>
      <button onClick={onShare} aria-label="Share">
        <Share2 size={18}/>
      </button>
      <span className="action-spacer"/>
      <button className={saved ? 'saved' : ''} onClick={onSave} aria-label={saved ? 'Remove saved post' : 'Save post'}>
        <Bookmark size={19} fill={saved ? 'currentColor' : 'none'}/>
      </button>
      <button onClick={onReport} aria-label="Report">
        <Flag size={18}/>
      </button>
    </div>
  )
}

function PostBadges({ post, hideConfessionBadges = false, hideCampusChip = false }: { post: CampusPost; hideConfessionBadges?: boolean; hideCampusChip?: boolean }) {
  const showConf = post.anonymous && !hideConfessionBadges
  const showTag = Boolean(post.tag) && !((hideConfessionBadges || hideCampusChip) && post.college && post.tag === post.college)
  if (!post.trending && !showConf && !showTag && post.audience !== 'college') return null
  return (
    <div className="post-badges">
      {post.trending && <span className="badge trending-badge"><Sparkles size={12}/> Trending</span>}
      {showConf && <span className="badge confession-badge">😳 Confession</span>}
      {showTag && <span className="badge college-badge">{post.tag}</span>}
      {post.audience === 'college' && <span className="badge audience-badge"><Building2 size={12}/> My College</span>}
    </div>
  )
}

/** "Ends in 2 days 5 hours" / "Ended 3 hours ago" — derived from the DB's
 *  closes_at (UTC storage, local display), never from a client timer. */
function closeLabel(state: PollState): string {
  if (!state.closesAt) return 'Open poll'
  const end = new Date(state.closesAt).getTime()
  const diff = end - Date.now()
  if (diff <= 0) return `Poll ended ${relativeTime(state.closesAt)}`
  const minutes = Math.floor(diff / 60000)
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const mins = minutes % 60
  if (minutes < 60) return `Ends in ${mins} min`
  if (days >= 1) return hours >= 1 ? `Ends in ${days}d ${hours}h` : `Ends in ${days}d`
  return `Ends in ${hours}h`
}

/**
 * The poll voting block. Before voting, options are plain tappable choices
 * (single choice taps through at once; multiple choice toggles and submits
 * explicitly). After voting — or once the poll ends — they become result
 * bars driven by the server state: counts + rounded percentages, with the
 * reader's own selection highlighted. A real failure rolls everything back
 * and reports through `onVote`'s success=false + parent notify.
 */
export function PollBlock({ poll, onVote }: { poll: PollState; onVote?: (optionIds: string[]) => Promise<boolean> }) {
  const hasVoted = poll.options.some(option => option.mine)
  const [picking, setPicking] = useState(false)
  const [closedExpanded, setClosedExpanded] = useState(false)
  const initialMineKey = poll.options.filter(option => option.mine).map(option => option.id).join(',')
  const [selection, setSelection] = useState<string[]>(() =>
    poll.options.filter(option => option.mine).map(option => option.id))
  const [busy, setBusy] = useState(false)
  const [selectionError, setSelectionError] = useState('')
  const lastMineKey = useRef(initialMineKey)

  useEffect(() => {
    setClosedExpanded(false)
  }, [poll.postId])

  // A new authoritative state (e.g. after voting elsewhere, or state refresh)
  // re-syncs the local picker; the ref avoids fighting the user's edits.
  useEffect(() => {
    const mineKey = poll.options.filter(option => option.mine).map(option => option.id).join(',')
    if (mineKey !== lastMineKey.current) {
      lastMineKey.current = mineKey
      setSelection(poll.options.filter(option => option.mine).map(option => option.id))
    }
  }, [initialMineKey, poll.options])

  const votingAllowed = Boolean(onVote) && poll.isOpen && !busy
  const showResults = !poll.isOpen || hasVoted
  const showPickers = votingAllowed && !showResults || (poll.isOpen && hasVoted && picking && votingAllowed)

  const toggle = (optionId: string) => {
    if (!votingAllowed) return
    setSelectionError('')
    if (poll.multipleChoice) {
      setSelection(current => current.includes(optionId)
        ? current.filter(id => id !== optionId)
        : [...current, optionId])
    } else {
      setPicking(false) // direct re-vote attempt; submit immediately below
      void submit([optionId])
    }
  }

  const submit = async (ids?: string[]) => {
    const finalIds = (ids ?? selection).filter(Boolean)
    if (!finalIds.length) { setSelectionError('Pick at least one option.'); return }
    if (!onVote) return
    setBusy(true)
    setSelectionError('')
    const ok = await onVote(finalIds)
    setBusy(false)
    if (ok) {
      lastMineKey.current = finalIds.join(',')
      setPicking(false)
    } else {
      // authoritative state arrives separately; restore picker if it changed
      setSelection(poll.options.filter(option => option.mine).map(option => option.id))
      if (!hasVoted) setPicking(true)
    }
  }

  const total = poll.totalVotes

  if (!poll.isOpen) {
    const summary = summarizeClosedPoll(poll)
    const endedRel = poll.closesAt ? relativeTime(poll.closesAt) : ''
    const winnerNames = summary.winners.map(w => w.label).join(' · ')
    const winnerIds = new Set(summary.winners.map(w => w.id))

    return (
      <div className="poll-block poll-block-closed" role="group" aria-label="Closed campus poll results">
        <div className={`poll-verdict${summary.isZeroVote ? ' is-empty' : ''}`}>
          <div className="poll-verdict-meta">
            <span className="poll-verdict-tag">
              {summary.isZeroVote ? <Clock3 size={12}/> : <CheckCircle2 size={12}/>}
              {summary.isZeroVote ? 'Poll closed' : 'Final results'}
            </span>
            <span className="poll-verdict-stats">
              {summary.isZeroVote
                ? (endedRel ? `No votes · ${endedRel}` : 'No votes recorded')
                : `${summary.totalVotes} ${summary.totalVotes === 1 ? 'vote' : 'votes'}${endedRel ? ` · Ended ${endedRel}` : ''}`}
            </span>
          </div>

          {!summary.isZeroVote && summary.winners.length > 0 && (
            <div className="poll-verdict-winner">
              <span className="poll-verdict-fill" style={{ width: `${Math.min(summary.topPct, 100)}%` }} aria-hidden="true"/>
              <span className="poll-verdict-winner-inner">
                <span className="poll-verdict-badge">{summary.isTie ? 'Tied' : 'Leading'}</span>
                <span className="poll-verdict-title">{winnerNames}</span>
                <span className="poll-verdict-pct">{summary.topPct}%{summary.isTie ? ' each' : ''}</span>
              </span>
            </div>
          )}

          <div className="poll-verdict-foot">
            {summary.myPicks.length > 0 ? (
              <span className="poll-verdict-mine">
                <Check size={12}/> Your vote: {summary.myPicks.map(p => p.label).join(', ')}
              </span>
            ) : (
              <span className="poll-verdict-closed-note">
                {summary.isZeroVote ? 'Voting period ended with no responses' : 'Voting closed'}
              </span>
            )}
            <button
              type="button"
              className="poll-verdict-toggle"
              aria-expanded={closedExpanded}
              onClick={() => setClosedExpanded(v => !v)}
            >
              <span>{closedExpanded ? 'Hide options' : `View ${summary.optionCount} options`}</span>
              <ChevronDown size={14} className={closedExpanded ? 'open' : undefined}/>
            </button>
          </div>
        </div>

        {closedExpanded && (
          <div className="poll-options is-closed">
            {poll.options.map(option => {
              const pct = summary.pctById[option.id] ?? 0
              const pickedHere = Boolean(option.mine)
              const isWinner = winnerIds.has(option.id)
              return (
                <div
                  key={option.id}
                  className={`poll-option result closed${pickedHere ? ' mine' : ''}${isWinner ? ' winner' : ''}`}
                  aria-label={pickedHere ? `${option.label}, your pick, ${pct}% of ${summary.totalVotes} votes` : `${option.label}, ${pct}% of ${summary.totalVotes} votes`}
                >
                  {pickedHere && <Check size={14} className="poll-mine-tick" aria-hidden="true"/>}
                  <span className="poll-bar" style={{ width: `${Math.min(pct, 100)}%` }} aria-hidden="true"/>
                  <span className="poll-option-line">
                    <span className="poll-option-label">{option.label}</span>
                    <span className="poll-figures">{pct}% <i>·</i> {option.votes} {option.votes === 1 ? 'vote' : 'votes'}</span>
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="poll-block" role="group" aria-label="Campus poll">
      <div className="poll-status-row">
        {poll.multipleChoice && <span className="poll-chip multi">Multiple choices allowed</span>}
        <span className="poll-chip time">{closeLabel(poll)}</span>
        {showResults && <span className="poll-chip recorded"><Check size={12}/> Your vote is recorded</span>}
        {showResults && <span className="poll-chip results">Results <i>·</i> {total} {total === 1 ? 'vote' : 'votes'}</span>}
      </div>

      <div className="poll-options">
        {poll.options.map(option => {
          const pct = total > 0 ? Math.round((option.votes / total) * 100) : 0
          const barStyle = { width: `${Math.min(pct, 100)}%` }
          const pickedHere = poll.options.some(entry => entry.mine && entry.id === option.id)
          const selectedHere = selection.includes(option.id)
          const interactive = showPickers && votingAllowed
          return interactive ? (
            <button
              key={option.id}
              className={`poll-option pick ${selectedHere ? 'checked' : ''}${poll.multipleChoice ? ' multi' : ''}`}
              onClick={() => toggle(option.id)}
              aria-pressed={selectedHere ? 'true' : 'false'}
              disabled={busy}
            >
              {poll.multipleChoice && <span className={`poll-box ${selectedHere ? 'on' : ''}`}>{selectedHere && <Check size={13}/>}</span>}
              <span className="poll-option-label">{option.label}</span>
            </button>
          ) : (
            <button
              key={option.id}
              className={`poll-option result ${pickedHere ? 'mine' : ''}`}
              onClick={() => { if (pickedHere && onVote) setPicking(true) }}
              aria-label={pickedHere ? `${option.label}, your pick, ${pct}% of ${total} votes` : `${option.label}, ${pct}% of ${total} votes`}
            >
              {pickedHere && showResults && <Check size={14} className="poll-mine-tick" aria-hidden="true"/>}
              <span className="poll-bar" style={barStyle} aria-hidden="true"/>
              <span className="poll-option-line">
                <span className="poll-option-label">{option.label}</span>
                <span className="poll-figures">{pct}% <i>·</i> {option.votes} {option.votes === 1 ? 'vote' : 'votes'}</span>
              </span>
            </button>
          )
        })}
      </div>

      {total === 0 && showResults && <p className="poll-hint">No votes yet — tap an option above to vote.</p>}
      {selectionError && <p className="poll-error" role="alert">{selectionError}</p>}

      {poll.multipleChoice && showPickers && votingAllowed && (
        <button className="poll-submit" disabled={busy || selection.length === 0} onClick={() => void submit()}>
          {busy ? 'Recording…' : `Submit vote${selection.length > 1 ? ` (${selection.length})` : ''}`}
        </button>
      )}
      {hasVoted && !picking && votingAllowed && (
        <button className="poll-change" onClick={() => {
          setSelection(poll.options.filter(option => option.mine).map(option => option.id))
          setPicking(true)
        }}>
          Change your vote
        </button>
      )}
    </div>
  )
}

export function PostCard({
  post, isOwn, onLike, onSave, onComment, onShare, onReport, onRepost,
  onBlock, onMute, onEdit, onDelete, onMessage, onPin, onOpenMention, onOpenTag,
  poll, onVote, eager = false, onNearViewport, onOpenReel, hideConfessionBadges = false, hideCampusChip = false,
}: PostCardProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const menuWrapRef = useRef<HTMLDivElement>(null)
  useMenuDismiss(menuOpen, () => setMenuOpen(false), () => [menuWrapRef.current])
  const [slide, setSlide] = useState(0)
  const rawMediaList = post.media?.filter(Boolean) ?? []
  const rawMediaCount = rawMediaList.length
  const isVideoPost = rawMediaCount === 1 && (post.kind === 'reel' || VIDEO_URL_RE.test(rawMediaList[0]))
  const aspectSources = [...rawMediaList, post.thumbnailUrl]
  const [dims, setDims] = useState(() => getCachedMediaDims(aspectSources))
  const [imgLoaded, setImgLoaded] = useState(false)

  // Reset image opacity fade & sync aspect cache when post changes.
  useEffect(() => {
    setImgLoaded(false)
    setDims(getCachedMediaDims([...(post.media?.filter(Boolean) ?? []), post.thumbnailUrl]))
  }, [post.id, post.media, post.thumbnailUrl])

  // Subscribe to offscreen lookahead decoder so exact dimensions arrive BEFORE viewport entry.
  useEffect(() => {
    if (!rawMediaCount) return
    const sync = () => {
      const next = getCachedMediaDims([...(post.media?.filter(Boolean) ?? []), post.thumbnailUrl])
      if (next) setDims(prev => (prev && prev.width === next.width && prev.height === next.height && prev.source === next.source ? prev : next))
    }
    sync()
    return subscribeMediaDims(sync)
  }, [rawMediaCount, post.media, post.thumbnailUrl])

  // Mount media URL resolution smoothly ~950px before entering the viewport
  // (eagerly on the top above-the-fold cards), and activate video readiness
  // once near the viewport (~320px).
  const [seen, setSeen] = useState(() => Boolean(eager))
  const [nearVideo, setNearVideo] = useState(() => Boolean(eager && isVideoPost))
  const cardRef = useRef<HTMLElement | null>(null)
  const onNearRef = useRef(onNearViewport)
  onNearRef.current = onNearViewport
  const nearFiredRef = useRef(false)

  useEffect(() => {
    nearFiredRef.current = false
  }, [post.id])

  useEffect(() => {
    if (seen && (!isVideoPost || nearVideo) && nearFiredRef.current) return
    const node = cardRef.current
    if (!node || typeof IntersectionObserver === 'undefined') {
      setSeen(true)
      setNearVideo(true)
      if (!nearFiredRef.current) {
        nearFiredRef.current = true
        onNearRef.current?.()
      }
      return
    }
    const cleanups: Array<() => void> = []
    if (!seen || !nearFiredRef.current) {
      const lookaheadObserver = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return
        setSeen(true)
        if (!nearFiredRef.current) {
          nearFiredRef.current = true
          onNearRef.current?.()
        }
        lookaheadObserver.disconnect()
      }, { rootMargin: '950px 0px' })
      lookaheadObserver.observe(node)
      cleanups.push(() => lookaheadObserver.disconnect())
    }
    if (isVideoPost && !nearVideo) {
      const videoObserver = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return
        setNearVideo(true)
        videoObserver.disconnect()
      }, { rootMargin: '320px 0px' })
      videoObserver.observe(node)
      cleanups.push(() => videoObserver.disconnect())
    }
    return () => {
      for (const cleanup of cleanups) cleanup()
    }
  }, [seen, nearVideo, isVideoPost, post.id])

  // Behavioral dwell / impression / skip tracking for the ranking engine.
  // Respects user consent internally inside telemetry.recordBehavioralSignal.
  const enteredAtRef = useRef<number | null>(null)
  const loggedDwellRef = useRef(false)
  useEffect(() => {
    const node = cardRef.current
    if (!node || typeof IntersectionObserver === 'undefined') return
    const flushDwell = () => {
      const started = enteredAtRef.current
      if (!started || loggedDwellRef.current) return
      enteredAtRef.current = null
      const ms = Date.now() - started
      if (ms < 350) return
      loggedDwellRef.current = true
      const features = extractPostFeatures(post)
      telemetry.recordBehavioralSignal({
        signalType: ms >= 3500 ? 'dwell' : ms <= 950 ? 'skip' : 'impression',
        targetKind: post.kind === 'reel' ? 'reel' : post.poll ? 'poll' : post.anonymous ? 'confession' : 'post',
        targetId: post.id,
        topics: features.topics,
        hashtags: features.hashtags,
        authorKey: post.anonymous ? null : post.handle,
        anonymous: Boolean(post.anonymous),
        format: features.format,
        dwellMs: ms,
        surface: 'for_you',
        context: { hasMedia: (post.media?.length ?? 0) > 0 },
      })
    }
    const observer = new IntersectionObserver(
      entries => {
        const visible = entries.some(entry => entry.isIntersecting && entry.intersectionRatio >= 0.55)
        if (visible) {
          if (!enteredAtRef.current) enteredAtRef.current = Date.now()
        } else {
          flushDwell()
        }
      },
      { threshold: [0.2, 0.55] },
    )
    observer.observe(node)
    return () => {
      flushDwell()
      observer.disconnect()
    }
  }, [post.id, post.kind, post.poll, post.anonymous, post.handle, post.body, post.media])
  // 0051 + 0080 + 0081: media sources, private B2 videos, and restricted thumbnails
  // mint short-lived signed URLs per caller; hold a skeleton until resolution settles.
  const media = useSignedMedia(seen ? post.media ?? null : null, post.id)
  const thumb = useSignedMediaUrl(seen && isVideoPost ? post.thumbnailUrl ?? null : null, post.id)
  const mediaRetriedRef = useRef(false)
  useEffect(() => { mediaRetriedRef.current = false }, [post.id])
  const slides = media.urls.filter(Boolean)
  const canActOnAuthor = Boolean(post.handle) && !post.anonymous
  // the saved flag comes from the shared saved store (persisted through
  // post_bookmarks), so every feed that renders this card shows one truth
  const saved = useSavedFlag(post.kind === 'reel' ? 'reel' : 'post', post.id)
  const trackRef = useRef<HTMLDivElement | null>(null)
  const onTrackScroll = () => {
    const track = trackRef.current
    if (!track || slides.length < 2) return
    const index = Math.round(track.scrollLeft / track.clientWidth)
    setSlide(index > slides.length - 1 ? slides.length - 1 : index < 0 ? 0 : index)
  }
  const goSlide = (index: number) => {
    setSlide(index)
    const track = trackRef.current
    if (track) track.scrollTo({ left: index * track.clientWidth, behavior: 'smooth' })
  }
  const reservedRatio = dims?.ratio ?? defaultAspectRatioForPost(isVideoPost ? 'reel' : post.kind, rawMediaCount)
  const handleReelDimensions = useCallback((width: number, height: number, sourceKind: MediaDimSource = 'video') => {
    const updated = recordMediaDims([post.thumbnailUrl, post.media?.[0]], width, height, sourceKind)
    if (updated) setDims(updated)
  }, [post.thumbnailUrl, post.media])

  const hasVisibleMedia = rawMediaCount > 0 && !(media.ready && slides.length === 0)
  const mediaBlock = rawMediaCount === 0 ? null : !seen || !media.ready ? (
    <div
      className={`post-media-box media-loading${isVideoPost ? ' is-reel' : rawMediaCount > 1 ? ' is-carousel' : ''}`}
      style={{ aspectRatio: String(reservedRatio), ...(isVideoPost && onOpenReel ? { cursor: 'pointer' } : undefined) }}
      aria-label={seen ? (isVideoPost && onOpenReel ? 'Open in Reels' : 'Loading media') : undefined}
      aria-hidden={!seen ? 'true' : undefined}
      role={isVideoPost && onOpenReel ? 'button' : undefined}
      tabIndex={isVideoPost && onOpenReel ? 0 : undefined}
      onClick={isVideoPost && onOpenReel ? () => onOpenReel(post) : undefined}
      onKeyDown={isVideoPost && onOpenReel ? (e => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); onOpenReel(post) } }) : undefined}
    >
      {isVideoPost && thumb.url && (
        <img
          className="post-media-poster"
          src={thumb.url}
          alt=""
          aria-hidden="true"
          decoding="async"
          onLoad={e => {
            const img = e.currentTarget
            handleReelDimensions(img.naturalWidth, img.naturalHeight, 'poster')
          }}
        />
      )}
      {isVideoPost && (
        <span className="reel-deferred-badge" aria-hidden="true"><Play size={22} fill="currentColor" strokeWidth={1.75}/></span>
      )}
    </div>
  ) : slides.length === 1 ? (
    isVideoPost
      ? <div className="post-media-box is-reel" style={{ aspectRatio: String(reservedRatio) }}>
          <ReelPlayer
            src={slides[0]}
            poster={thumb.url}
            aspectRatio={reservedRatio}
            preloadMode={eager || nearVideo ? 'auto' : !dims ? 'metadata' : 'none'}
            playbackKey={post.id}
            onOpenFullReel={onOpenReel ? () => onOpenReel(post) : undefined}
            onDimensions={handleReelDimensions}
            onMediaError={() => {
              if (!mediaRetriedRef.current && post.media?.[0]) {
                mediaRetriedRef.current = true
                void media.refresh(post.media[0])
              }
            }}
          />
        </div>
      : <div
          className={`post-media-box${imgLoaded ? ' is-loaded' : ' is-loading'}`}
          style={{ aspectRatio: String(reservedRatio) }}
        >
          <img
            className={`post-media${imgLoaded ? ' loaded' : ''}`}
            src={slides[0]}
            alt=""
            loading={eager ? 'eager' : 'lazy'}
            decoding="async"
            fetchPriority={eager ? 'high' : 'auto'}
            onLoad={e => {
              const img = e.currentTarget
              const recorded = recordMediaDims([post.media?.[0], slides[0]], img.naturalWidth, img.naturalHeight, 'image')
              if (recorded) setDims(recorded)
              setImgLoaded(true)
            }}
          />
        </div>
  ) : slides.length > 1 ? (
    <div className="carousel" role="group" aria-label="Image carousel">
      <div className="carousel-track" data-no-page-swipe="true" ref={trackRef} onScroll={onTrackScroll}>
        {slides.map((url, idx) => (
          <img
            key={url}
            src={url}
            alt=""
            loading={eager && idx === 0 ? 'eager' : 'lazy'}
            decoding="async"
            draggable={false}
            onLoad={e => {
              if (idx !== 0) return
              const img = e.currentTarget
              recordMediaDims([post.media?.[0], url], img.naturalWidth, img.naturalHeight)
            }}
          />
        ))}
      </div>
      {slides.length > 1 && <div className="carousel-dots">{slides.map((url, index) => <button key={url} className={index === slide ? 'on' : ''} onClick={() => goSlide(index)} aria-label={`Image ${index + 1} of ${slides.length}`}/>)}</div>}
      {slides.length > 1 && <>
        <button className="carousel-arrow left" onClick={() => goSlide(Math.max(0, slide - 1))} aria-label="Previous image" disabled={slide === 0}>‹</button>
        <button className="carousel-arrow right" onClick={() => goSlide(Math.min(slides.length - 1, slide + 1))} aria-label="Next image" disabled={slide === slides.length - 1}>›</button>
      </>}
    </div>
  ) : null
  const pollBlock = post.kind === 'poll' ? (
    poll === undefined
      ? <p className="poll-loading" role="status"><ChartNoAxesColumn size={14}/> Loading poll results…</p>
      : poll === null
        ? <p className="poll-hint">Poll results are unavailable right now.</p>
        : <PollBlock poll={poll} onVote={onVote}/>
  ) : null
  const isVideo9x16 = isVideoPost && isPortrait9x16(dims)
  const headerEl = (
    <PostHeader
      post={post}
      isOwn={isOwn}
      canActOnAuthor={canActOnAuthor}
      menuOpen={menuOpen}
      setMenuOpen={setMenuOpen}
      menuWrapRef={menuWrapRef}
      onOpenMention={onOpenMention}
      onEdit={onEdit}
      onDelete={onDelete}
      onPin={onPin}
      onReport={onReport}
      onShare={onShare}
      onMute={onMute}
      onBlock={onBlock}
      onMessage={onMessage}
    />
  )
  const actionsEl = (
    <PostActions
      post={post}
      saved={saved}
      onLike={onLike}
      onComment={onComment}
      onRepost={onRepost}
      onShare={onShare}
      onSave={onSave}
      onReport={onReport}
    />
  )

  if (isVideo9x16 && mediaBlock) {
    return (
      <article className="post-card is-video-9x16" ref={cardRef}>
        <PostMedia>
          {headerEl}
          {mediaBlock}
        </PostMedia>
        <div className="post-content">
          {actionsEl}
          {(hasVisibleMedia && post.kind !== 'poll') && (
            <p className="post-body post-caption">
              <RichText text={post.body} onMention={onOpenMention} onHashtag={onOpenTag}/>
            </p>
          )}
          <PostBadges post={post} hideConfessionBadges={hideConfessionBadges} hideCampusChip={hideCampusChip}/>
          {pollBlock}
        </div>
      </article>
    )
  }

  return (
    <article className="post-card" ref={cardRef}>
      {headerEl}
      <div className="post-content">
        {/* meaningful scope chip only: a college-scoped post announces exactly
            who can see it (0049). Ordinary public posts get no label. */}
        <PostBadges post={post} hideConfessionBadges={hideConfessionBadges} hideCampusChip={hideCampusChip}/>
        {(!hasVisibleMedia && post.kind !== 'poll') && <p className="post-body"><RichText text={post.body} onMention={onOpenMention} onHashtag={onOpenTag}/></p>}
        {post.kind === 'poll' && <p className="post-body poll-question">{!hasVisibleMedia ? <RichText text={post.body} onMention={onOpenMention} onHashtag={onOpenTag}/> : post.body}</p>}
        {mediaBlock && <PostMedia>{mediaBlock}</PostMedia>}
        {pollBlock}
        {actionsEl}
        {(hasVisibleMedia && post.kind !== 'poll') && <p className="post-body post-caption"><RichText text={post.body} onMention={onOpenMention} onHashtag={onOpenTag}/></p>}
      </div>
    </article>
  )
}

export default PostCard
