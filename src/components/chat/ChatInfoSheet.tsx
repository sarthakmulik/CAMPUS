import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft, Ban, Bell, BellOff, Check, ChevronRight, Clapperboard, Download, ExternalLink,
  FileText, Flag, Image as ImageIcon, ImagePlus, Link2, Mic, Palette, Pencil, Pin, Play,
  RotateCcw, Search, Trash2, UserPlus, UserRound, Users,
} from 'lucide-react'
import * as db from '../../lib/db'
import type { ChatMessage, ChatSummary, ConversationMember } from '../../lib/db'
import { initialsFor, relativeTime } from '../../lib/db'
import {
  CHAT_THEMES,
  CHAT_WALLPAPERS,
  prepareWallpaperUploadFile,
  resolvePresetWallpaperUrl,
  type ChatThemeId,
  type ChatWallpaperId,
} from '../../lib/chatCustomPrefs'
import { extractChatSharedContent, type SharedSenderFilter } from '../../lib/chatSharedExtract'
import AvatarImage from '../AvatarImage'

type SharedTab = 'media' | 'reels' | 'shared' | 'links' | 'files'

type ChatInfoSheetProps = {
  open: boolean
  conversationId: string
  summary: ChatSummary | null
  peerName: string
  nickname: string
  theme: ChatThemeId
  wallpaper: ChatWallpaperId
  customWallpaperUrl: string | null
  appearanceBusy?: boolean
  peerOnline: boolean
  myId: string
  messages: ChatMessage[]
  hasOlder: boolean
  loadingOlder: boolean
  isGroup: boolean
  isGroupAdmin: boolean
  members: ConversationMember[]
  membersLoading: boolean
  detailsError: string | null
  renaming: boolean
  renameValue: string
  addHandle: string
  addBusy: boolean
  onClose: () => void
  onOpenProfile?: (profileId: string) => void
  onOpenSearch: () => void
  onApplyPref: (action: db.ConversationPrefAction | 'mark_read') => void
  onSelectTheme: (theme: ChatThemeId) => Promise<void> | void
  onSelectWallpaper: (wallpaper: ChatWallpaperId, file?: File) => Promise<void> | void
  onResetAppearance: () => Promise<void> | void
  onSaveNickname: (nickname: string) => Promise<void> | void
  onStartGroupRename: () => void
  onCancelGroupRename: () => void
  onRenameValueChange: (val: string) => void
  onSaveGroupRename: () => void
  onAddHandleChange: (val: string) => void
  onAddGroupMember: () => void
  onRemoveGroupMember: (userId: string) => void
  onRetryMembers: () => void
  onLoadOlder: () => void
  onJumpToMessage: (messageId: string) => void
  onOpenSharedCard: (message: ChatMessage) => void
  onOpenMedia: (info: { url: string; name: string; senderName: string; createdAt: string }) => void
  onBlockPeer?: () => void
  onReportPeer?: () => void
  onClearChat: () => void
  onLeaveGroup: () => void
}

export default function ChatInfoSheet({
  open,
  summary,
  peerName,
  nickname,
  theme,
  wallpaper,
  customWallpaperUrl,
  appearanceBusy = false,
  peerOnline,
  myId,
  messages,
  hasOlder,
  loadingOlder,
  isGroup,
  isGroupAdmin,
  members,
  membersLoading,
  detailsError,
  renaming,
  renameValue,
  addHandle,
  addBusy,
  onClose,
  onOpenProfile,
  onOpenSearch,
  onApplyPref,
  onSelectTheme,
  onSelectWallpaper,
  onResetAppearance,
  onSaveNickname,
  onStartGroupRename,
  onCancelGroupRename,
  onRenameValueChange,
  onSaveGroupRename,
  onAddHandleChange,
  onAddGroupMember,
  onRemoveGroupMember,
  onRetryMembers,
  onLoadOlder,
  onJumpToMessage,
  onOpenSharedCard,
  onOpenMedia,
  onBlockPeer,
  onReportPeer,
  onClearChat,
  onLeaveGroup,
}: ChatInfoSheetProps) {
  const [senderFilter, setSenderFilter] = useState<SharedSenderFilter>('all')
  const [tab, setTab] = useState<SharedTab>('media')
  const [nickEditing, setNickEditing] = useState(false)
  const [nickDraft, setNickDraft] = useState(nickname)
  const [themeOpen, setThemeOpen] = useState(false)
  const [mediaUrls, setMediaUrls] = useState<Record<string, string>>({})
  const [addOpen, setAddOpen] = useState(false)
  const [wallpaperBusy, setWallpaperBusy] = useState(false)
  const [wallpaperError, setWallpaperError] = useState<string | null>(null)
  const [nickBusy, setNickBusy] = useState(false)
  const themeSectionRef = useRef<HTMLElement | null>(null)
  const wallpaperInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    setNickDraft(nickname)
    if (!open) {
      setNickEditing(false)
      setThemeOpen(false)
      setAddOpen(false)
    }
  }, [nickname, open])

  const segregated = useMemo(
    () => extractChatSharedContent(messages, myId, senderFilter),
    [messages, myId, senderFilter],
  )

  useEffect(() => {
    if (!open) return
    const nonEmpty: SharedTab | undefined =
      segregated.media.length > 0 ? 'media'
        : segregated.reels.length > 0 ? 'reels'
          : segregated.links.length > 0 ? 'links'
            : segregated.shared.length > 0 ? 'shared'
              : segregated.files.length > 0 ? 'files'
                : 'media'
    setTab(cur => {
      if (segregated[cur].length > 0) return cur
      return nonEmpty ?? 'media'
    })
  }, [open, segregated])

  useEffect(() => {
    if (!open || segregated.media.length === 0) return
    const missing = segregated.media
      .map(i => i.attachment.path)
      .filter(p => !mediaUrls[p])
    if (missing.length === 0) return
    let alive = true
    void db.chatAttachmentUrls(missing.slice(0, 60)).then(map => {
      if (alive && Object.keys(map).length > 0) {
        setMediaUrls(cur => ({ ...cur, ...map }))
      }
    }).catch(() => undefined)
    return () => { alive = false }
  }, [open, segregated.media, mediaUrls])

  const effectiveName = (!isGroup && nickname) ? nickname : peerName
  const peerId = !isGroup ? summary?.peerId ?? null : null
  const activeThemeMeta = CHAT_THEMES.find(t => t.id === theme) ?? CHAT_THEMES[0]
  const activeWallpaperMeta = CHAT_WALLPAPERS.find(w => w.id === wallpaper) ?? null
  const activeWallpaperUrl = wallpaper === 'custom'
    ? customWallpaperUrl
    : resolvePresetWallpaperUrl(wallpaper)
  const hasCustomAppearance = theme !== 'default' || wallpaper !== 'none'
  const busyThemeControls = appearanceBusy || wallpaperBusy

  const handlePickWallpaperFile = async (file: File | undefined) => {
    if (!file) return
    setWallpaperBusy(true)
    setWallpaperError(null)
    try {
      const prepared = await prepareWallpaperUploadFile(file)
      await onSelectWallpaper('custom', prepared)
    } catch (err) {
      setWallpaperError(err instanceof Error ? err.message : 'Could not upload that wallpaper.')
    } finally {
      setWallpaperBusy(false)
    }
  }

  const jumpThemeSection = () => {
    setThemeOpen(true)
    window.requestAnimationFrame(() => {
      themeSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    })
  }

  return (
    <div
      className={`chat-info-sheet${open ? ' open' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={isGroup ? 'Group info' : 'Chat info'}
      aria-hidden={!open}
    >
      <div className="chat-info-topbar">
        <button
          type="button"
          className="icon-button"
          aria-label="Back to chat"
          onClick={onClose}
        >
          <ArrowLeft size={19} />
        </button>
        <b>{isGroup ? 'Group details' : 'Details'}</b>
        <span className="chat-info-topbar-spacer" aria-hidden="true" />
      </div>

      <div className="chat-info-scroll">
        {/* Hero identity block */}
        <section className="chat-info-hero">
          <div className="chat-info-avatar-wrap">
            <span className={`avatar chat-info-avatar${isGroup ? ' group' : ''}`}>
              <AvatarImage
                src={!isGroup ? summary?.peerAvatar : null}
                fallback={initialsFor(effectiveName, summary?.peerUsername ?? '')}
              />
            </span>
            {!isGroup && peerOnline && <span className="chat-info-online-dot" aria-label="Online now" />}
          </div>
          <h1>{effectiveName}</h1>
          <p className="chat-info-sub">
            {isGroup ? (
              <>Group · {summary?.memberCount ?? members.length} members</>
            ) : (
              <>
                {nickname && nickname !== peerName ? `${peerName} · ` : ''}
                {summary?.peerUsername ? `@${summary.peerUsername}` : 'Direct message'}
                {peerOnline && (
                  <span className="chat-info-online-pill">
                    <i className="dm-online-dot" aria-hidden="true" /> Online now
                  </span>
                )}
              </>
            )}
          </p>

          {/* Instagram-style horizontal quick-action buttons */}
          <div className="chat-info-quick-row">
            {!isGroup && peerId && onOpenProfile && (
              <button
                type="button"
                className="chat-info-quick-btn"
                onClick={() => {
                  onClose()
                  onOpenProfile(peerId)
                }}
              >
                <span className="chat-info-quick-icon"><UserRound size={18} /></span>
                <span>Profile</span>
              </button>
            )}
            {isGroup && isGroupAdmin && (
              <button
                type="button"
                className="chat-info-quick-btn"
                onClick={() => setAddOpen(v => !v)}
              >
                <span className="chat-info-quick-icon"><UserPlus size={18} /></span>
                <span>Add</span>
              </button>
            )}
            <button
              type="button"
              className="chat-info-quick-btn"
              onClick={() => {
                onClose()
                onOpenSearch()
              }}
            >
              <span className="chat-info-quick-icon"><Search size={18} /></span>
              <span>Search</span>
            </button>
            <button
              type="button"
              className={`chat-info-quick-btn${summary?.muted ? ' is-active' : ''}`}
              onClick={() => onApplyPref(summary?.muted ? 'unmute' : 'mute')}
            >
              <span className="chat-info-quick-icon">
                {summary?.muted ? <Bell size={18} /> : <BellOff size={18} />}
              </span>
              <span>{summary?.muted ? 'Unmute' : 'Mute'}</span>
            </button>
            <button
              type="button"
              className="chat-info-quick-btn"
              onClick={jumpThemeSection}
            >
              <span className="chat-info-quick-icon">
                <i className="chat-info-theme-orb" style={{ background: activeThemeMeta.swatch }} aria-hidden="true" />
              </span>
              <span>Theme</span>
            </button>
          </div>
        </section>

        {/* Customization section */}
        <section className="chat-info-card" ref={themeSectionRef}>
          <h3 className="chat-info-section-title">Chat customization</h3>

          <button
            type="button"
            className="chat-info-list-row"
            onClick={() => setThemeOpen(v => !v)}
            aria-expanded={themeOpen}
          >
            <span className="chat-info-row-icon"><Palette size={17} /></span>
            <span className="chat-info-row-copy">
              <b>Theme &amp; background</b>
              <small>
                {activeThemeMeta.label} · {activeWallpaperMeta ? activeWallpaperMeta.label : wallpaper === 'custom' ? 'Custom photo' : 'Gradient tint'} · Synced for everyone
              </small>
            </span>
            <span
              className="chat-info-theme-orb"
              style={activeWallpaperUrl ? { backgroundImage: `url(${activeWallpaperUrl})`, backgroundSize: 'cover', backgroundPosition: 'center' } : { background: activeThemeMeta.swatch }}
              aria-hidden="true"
            />
            <ChevronRight size={16} className={`chat-info-chev${themeOpen ? ' rotated' : ''}`} />
          </button>

          {themeOpen && (
            <div className="chat-info-appearance-panel">
              <div className="chat-info-subhead-row">
                <span>Bubble &amp; accent color</span>
                {hasCustomAppearance && (
                  <button
                    type="button"
                    className="link-button chat-info-reset-btn"
                    disabled={busyThemeControls}
                    onClick={() => { void onResetAppearance() }}
                  >
                    <RotateCcw size={12} /> Reset
                  </button>
                )}
              </div>
              <div className="chat-info-theme-grid" role="radiogroup" aria-label="Chat theme presets">
                {CHAT_THEMES.map(item => {
                  const active = item.id === theme
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={`chat-info-theme-chip${active ? ' selected' : ''}`}
                      disabled={busyThemeControls}
                      onClick={() => { void onSelectTheme(item.id) }}
                    >
                      <span className="chat-info-theme-swatch" style={{ background: item.swatch }}>
                        {active && <Check size={14} />}
                      </span>
                      <small>{item.label}</small>
                    </button>
                  )
                })}
              </div>

              <div className="chat-info-subhead-row">
                <span>Background wallpaper</span>
              </div>
              <div className="chat-info-wallpaper-grid" role="radiogroup" aria-label="Chat background wallpapers">
                <button
                  type="button"
                  role="radio"
                  aria-checked={wallpaper === 'none'}
                  className={`chat-info-wallpaper-card is-tint${wallpaper === 'none' ? ' selected' : ''}`}
                  disabled={busyThemeControls}
                  onClick={() => { void onSelectWallpaper('none') }}
                >
                  <span className="chat-info-wallpaper-tint" style={{ background: activeThemeMeta.swatch }} />
                  {wallpaper === 'none' && <span className="chat-info-wallpaper-check"><Check size={13} /></span>}
                  <span className="chat-info-wallpaper-label">Theme tint</span>
                </button>

                {CHAT_WALLPAPERS.map(wp => {
                  const active = wallpaper === wp.id
                  return (
                    <button
                      key={wp.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={`chat-info-wallpaper-card${active ? ' selected' : ''}`}
                      disabled={busyThemeControls}
                      onClick={() => { void onSelectWallpaper(wp.id) }}
                    >
                      <img src={wp.src} alt={wp.label} loading="lazy" />
                      {active && <span className="chat-info-wallpaper-check"><Check size={13} /></span>}
                      <span className="chat-info-wallpaper-label">{wp.label}</span>
                    </button>
                  )
                })}

                <button
                  type="button"
                  role="radio"
                  aria-checked={wallpaper === 'custom'}
                  className={`chat-info-wallpaper-card is-upload${wallpaper === 'custom' ? ' selected' : ''}`}
                  disabled={busyThemeControls}
                  onClick={() => {
                    if (customWallpaperUrl && wallpaper !== 'custom') {
                      void onSelectWallpaper('custom')
                    } else {
                      wallpaperInputRef.current?.click()
                    }
                  }}
                >
                  {customWallpaperUrl ? (
                    <img src={customWallpaperUrl} alt="Shared custom wallpaper" />
                  ) : (
                    <span className="chat-info-wallpaper-upload-icon">
                      <ImagePlus size={20} />
                    </span>
                  )}
                  {wallpaper === 'custom' && <span className="chat-info-wallpaper-check"><Check size={13} /></span>}
                  <span className="chat-info-wallpaper-label">
                    {wallpaperBusy ? 'Uploading…' : customWallpaperUrl ? 'Shared photo' : 'Pick photo'}
                  </span>
                </button>
              </div>
              {customWallpaperUrl && (
                <button
                  type="button"
                  className="link-button chat-info-swap-photo"
                  disabled={busyThemeControls}
                  onClick={() => wallpaperInputRef.current?.click()}
                >
                  Upload a different photo
                </button>
              )}
              {wallpaperError && <p className="chats-hint error">{wallpaperError}</p>}
              <input
                ref={wallpaperInputRef}
                type="file"
                accept="image/*"
                hidden
                onChange={event => {
                  const f = event.target.files?.[0]
                  event.target.value = ''
                  void handlePickWallpaperFile(f)
                }}
              />
            </div>
          )}

          {!isGroup ? (
            <>
              <button
                type="button"
                className="chat-info-list-row"
                onClick={() => setNickEditing(v => !v)}
                aria-expanded={nickEditing}
              >
                <span className="chat-info-row-icon"><Pencil size={17} /></span>
                <span className="chat-info-row-copy">
                  <b>Nickname</b>
                  <small>{nickname ? `${nickname} · synced to your account` : `Set a nickname for ${peerName}`}</small>
                </span>
                <ChevronRight size={16} className={`chat-info-chev${nickEditing ? ' rotated' : ''}`} />
              </button>
              {nickEditing && (
                <form
                  className="chat-info-inline-form"
                  onSubmit={async e => {
                    e.preventDefault()
                    setNickBusy(true)
                    try {
                      await onSaveNickname(nickDraft)
                      setNickEditing(false)
                    } finally {
                      setNickBusy(false)
                    }
                  }}
                >
                  <input
                    value={nickDraft}
                    maxLength={36}
                    disabled={nickBusy}
                    placeholder={`Nickname for ${peerName}`}
                    onChange={e => setNickDraft(e.target.value)}
                    autoFocus
                  />
                  <button type="submit" className="primary-button small" disabled={nickBusy}>
                    {nickBusy ? 'Saving…' : 'Save'}
                  </button>
                  {nickname && (
                    <button
                      type="button"
                      className="secondary-button small"
                      disabled={nickBusy}
                      onClick={async () => {
                        setNickBusy(true)
                        try {
                          setNickDraft('')
                          await onSaveNickname('')
                          setNickEditing(false)
                        } finally {
                          setNickBusy(false)
                        }
                      }}
                    >
                      Reset
                    </button>
                  )}
                </form>
              )}
            </>
          ) : renaming ? (
            <div className="chat-info-inline-form">
              <input
                value={renameValue}
                maxLength={60}
                placeholder={peerName}
                onChange={event => onRenameValueChange(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    onSaveGroupRename()
                  }
                }}
                autoFocus
              />
              <button type="button" className="primary-button small" onClick={onSaveGroupRename} disabled={!renameValue.trim()}>Save</button>
              <button type="button" className="secondary-button small" onClick={onCancelGroupRename}>Cancel</button>
            </div>
          ) : (
            <button
              type="button"
              className="chat-info-list-row"
              onClick={onStartGroupRename}
            >
              <span className="chat-info-row-icon"><Pencil size={17} /></span>
              <span className="chat-info-row-copy">
                <b>Group name</b>
                <small>{isGroupAdmin ? `Rename “${peerName}”` : 'Only group admins can rename'}</small>
              </span>
              <ChevronRight size={16} className="chat-info-chev" />
            </button>
          )}
        </section>

        {/* Shared content & media segregation section */}
        <section className="chat-info-card">
          <div className="chat-info-seg-head">
            <h3 className="chat-info-section-title">Shared in this chat</h3>
            {!isGroup && (
              <div className="chat-info-sender-pills" role="group" aria-label="Filter shared items by sender">
                {([
                  ['all', 'All'],
                  ['peer', peerName.split(/\s+/)[0] || 'Them'],
                  ['mine', 'You'],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={`chat-info-sender-pill${senderFilter === key ? ' active' : ''}`}
                    onClick={() => setSenderFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="chat-info-tabs" role="tablist" aria-label="Shared content categories">
            {([
              ['media', 'Media', segregated.media.length, ImageIcon],
              ['reels', 'Reels', segregated.reels.length, Clapperboard],
              ['links', 'Links', segregated.links.length, Link2],
              ['shared', 'Posts', segregated.shared.length, ExternalLink],
              ['files', 'Files', segregated.files.length, FileText],
            ] as const).map(([key, label, count, Icon]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                className={`chat-info-tab${tab === key ? ' active' : ''}`}
                onClick={() => setTab(key)}
              >
                <Icon size={14} />
                <span>{label}</span>
                {count > 0 && <i>{count}</i>}
              </button>
            ))}
          </div>

          <div className="chat-info-tab-panel" role="tabpanel">
            {tab === 'media' && (
              segregated.media.length === 0 ? (
                <div className="chat-info-empty">
                  <ImageIcon size={22} />
                  <span>No photos or videos {senderFilter === 'peer' ? `sent by ${effectiveName} ` : senderFilter === 'mine' ? 'sent by you ' : ''}in loaded messages.</span>
                </div>
              ) : (
                <div className="chat-info-media-grid">
                  {segregated.media.map(item => {
                    const src = mediaUrls[item.attachment.path]
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className="chat-info-media-tile"
                        onClick={() => {
                          if (item.kind === 'image' && src) {
                            onOpenMedia({
                              url: src,
                              name: item.attachment.name,
                              senderName: item.message.senderName,
                              createdAt: item.message.createdAt,
                            })
                          } else {
                            onClose()
                            onJumpToMessage(item.message.id)
                          }
                        }}
                        aria-label={item.kind === 'video' ? `Open video from ${item.message.senderName}` : `View photo from ${item.message.senderName}`}
                      >
                        {src ? (
                          item.kind === 'video' ? (
                            <>
                              <video src={src} muted playsInline preload="metadata" />
                              <span className="chat-info-video-badge"><Play size={12} fill="currentColor" /></span>
                            </>
                          ) : (
                            <img src={src} alt={item.attachment.name} loading="lazy" />
                          )
                        ) : (
                          <span className="chat-info-media-placeholder">
                            {item.kind === 'video' ? <Play size={16} /> : <ImageIcon size={16} />}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              )
            )}

            {tab === 'reels' && (
              segregated.reels.length === 0 ? (
                <div className="chat-info-empty">
                  <Clapperboard size={22} />
                  <span>No shared Reels found here yet.</span>
                </div>
              ) : (
                <div className="chat-info-item-list">
                  {segregated.reels.map(m => (
                    <button
                      key={m.id}
                      type="button"
                      className="chat-info-shared-row"
                      onClick={() => onOpenSharedCard(m)}
                    >
                      <span className="chat-info-shared-thumb">
                        {m.sharedImage ? (
                          <img src={m.sharedImage} alt="" loading="lazy" />
                        ) : (
                          <Clapperboard size={18} />
                        )}
                        <span className="chat-info-video-badge"><Play size={10} fill="currentColor" /></span>
                      </span>
                      <span className="chat-info-row-copy">
                        <b>{m.sharedTitle ?? 'Shared Reel'}</b>
                        <small>
                          {m.sharedAuthor ? `by ${m.sharedAuthor} · ` : ''}
                          {m.senderId === myId ? 'Sent by you' : `Sent by ${m.senderName}`} · {relativeTime(m.createdAt)}
                        </small>
                      </span>
                      <ChevronRight size={15} className="chat-info-chev" />
                    </button>
                  ))}
                </div>
              )
            )}

            {tab === 'links' && (
              segregated.links.length === 0 ? (
                <div className="chat-info-empty">
                  <Link2 size={22} />
                  <span>No shared links in loaded messages.</span>
                </div>
              ) : (
                <div className="chat-info-item-list">
                  {segregated.links.map(link => (
                    <div key={link.id} className="chat-info-link-row">
                      <a
                        href={link.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="chat-info-link-main"
                      >
                        <span className="chat-info-row-icon"><Link2 size={16} /></span>
                        <span className="chat-info-row-copy">
                          <b>{link.host}</b>
                          <small>{link.url}</small>
                          <small className="chat-info-meta">{link.message.senderId === myId ? 'You' : link.message.senderName} · {relativeTime(link.createdAt)}</small>
                        </span>
                        <ExternalLink size={14} className="chat-info-chev" />
                      </a>
                      <button
                        type="button"
                        className="chat-info-jump-pill"
                        onClick={() => {
                          onClose()
                          onJumpToMessage(link.message.id)
                        }}
                      >
                        Jump
                      </button>
                    </div>
                  ))}
                </div>
              )
            )}

            {tab === 'shared' && (
              segregated.shared.length === 0 ? (
                <div className="chat-info-empty">
                  <ExternalLink size={22} />
                  <span>No shared posts, profiles, listings, or events yet.</span>
                </div>
              ) : (
                <div className="chat-info-item-list">
                  {segregated.shared.map(m => (
                    <button
                      key={m.id}
                      type="button"
                      className="chat-info-shared-row"
                      onClick={() => {
                        onClose()
                        onOpenSharedCard(m)
                      }}
                    >
                      <span className="chat-info-shared-thumb">
                        {m.sharedImage ? <img src={m.sharedImage} alt="" loading="lazy" /> : <ExternalLink size={16} />}
                      </span>
                      <span className="chat-info-row-copy">
                        <b>{m.sharedTitle ?? `Shared ${m.sharedKind}`}</b>
                        <small>
                          {m.sharedKind} · {m.senderId === myId ? 'You' : m.senderName} · {relativeTime(m.createdAt)}
                        </small>
                      </span>
                      <ChevronRight size={15} className="chat-info-chev" />
                    </button>
                  ))}
                </div>
              )
            )}

            {tab === 'files' && (
              segregated.files.length === 0 ? (
                <div className="chat-info-empty">
                  <FileText size={22} />
                  <span>No documents or voice notes found here.</span>
                </div>
              ) : (
                <div className="chat-info-item-list">
                  {segregated.files.map(item => (
                    <button
                      key={item.id}
                      type="button"
                      className="chat-info-shared-row"
                      onClick={() => {
                        onClose()
                        onJumpToMessage(item.message.id)
                      }}
                    >
                      <span className="chat-info-row-icon">
                        {item.isVoice ? <Mic size={16} /> : <FileText size={16} />}
                      </span>
                      <span className="chat-info-row-copy">
                        <b>{item.isVoice ? 'Voice note' : item.attachment.name}</b>
                        <small>{item.message.senderId === myId ? 'You' : item.message.senderName} · {relativeTime(item.message.createdAt)}</small>
                      </span>
                      <span className="chat-info-jump-pill">View</span>
                    </button>
                  ))}
                </div>
              )
            )}

            {hasOlder && (
              <button
                type="button"
                className="secondary-button chat-info-load-older"
                disabled={loadingOlder}
                onClick={onLoadOlder}
              >
                {loadingOlder ? <span className="mini-spinner" /> : 'Load older messages for more media & links'}
              </button>
            )}
          </div>
        </section>

        {/* Group members panel (Groups only) */}
        {isGroup && (
          <section className="chat-info-card">
            <div className="chat-info-seg-head">
              <h3 className="chat-info-section-title">Members ({members.length})</h3>
              {isGroupAdmin && (
                <button type="button" className="link-button" onClick={() => setAddOpen(v => !v)}>
                  {addOpen ? 'Done' : '+ Add member'}
                </button>
              )}
            </div>
            {isGroupAdmin && addOpen && (
              <div className="chat-info-inline-form">
                <input
                  placeholder="Add member by @username"
                  value={addHandle}
                  maxLength={40}
                  onChange={event => onAddHandleChange(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      onAddGroupMember()
                    }
                  }}
                />
                <button type="button" className="primary-button small" onClick={onAddGroupMember} disabled={addBusy || !addHandle.trim()}>
                  {addBusy ? <span className="mini-spinner" /> : 'Add'}
                </button>
              </div>
            )}
            {membersLoading && <div className="chats-hint"><span className="mini-spinner" />Loading members…</div>}
            {detailsError && (
              <div className="chats-hint error">
                {detailsError} <button className="link-button" onClick={onRetryMembers}>Retry</button>
              </div>
            )}
            <div className="dm-member-list">
              {members.map(member => (
                <div key={member.id} className="dm-member-row">
                  <span className="avatar small">
                    <AvatarImage src={member.avatarUrl} fallback={initialsFor(member.displayName, member.username)} />
                  </span>
                  <span className="dm-member-copy">
                    <b>{member.displayName}{member.id === myId ? ' (you)' : ''}</b>
                    <small>{member.username ? `@${member.username}` : 'Member'}{member.role === 'admin' ? ' · admin' : ''}</small>
                  </span>
                  {isGroupAdmin && member.id !== myId && (
                    <button
                      type="button"
                      className="link-button danger"
                      onClick={() => onRemoveGroupMember(member.id)}
                      aria-label={`Remove ${member.displayName}`}
                    >
                      Remove
                    </button>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Chat controls */}
        <section className="chat-info-card">
          <h3 className="chat-info-section-title">Chat controls</h3>
          <button
            type="button"
            className="chat-info-list-row"
            onClick={() => onApplyPref(summary?.pinned ? 'unpin' : 'pin')}
          >
            <span className="chat-info-row-icon"><Pin size={17} /></span>
            <span className="chat-info-row-copy">
              <b>{summary?.pinned ? 'Unpin conversation' : 'Pin to top'}</b>
              <small>Keep this conversation pinned at the top of your inbox</small>
            </span>
          </button>
          <button
            type="button"
            className="chat-info-list-row"
            onClick={() => onApplyPref(summary?.archived ? 'unarchive' : 'archive')}
          >
            <span className="chat-info-row-icon"><Download size={17} /></span>
            <span className="chat-info-row-copy">
              <b>{summary?.archived ? 'Unarchive chat' : 'Archive chat'}</b>
              <small>Move between your active inbox and Archived tab</small>
            </span>
          </button>
          <button
            type="button"
            className="chat-info-list-row"
            onClick={() => {
              onApplyPref('mark_unread')
              onClose()
            }}
          >
            <span className="chat-info-row-icon"><Users size={17} /></span>
            <span className="chat-info-row-copy">
              <b>Mark as unread</b>
              <small>Flag this chat so you remember to come back later</small>
            </span>
          </button>
        </section>

        {/* Safety & destructive actions */}
        <section className="chat-info-card">
          <h3 className="chat-info-section-title">Privacy &amp; support</h3>
          {!isGroup && peerId && onBlockPeer && (
            <button
              type="button"
              className="chat-info-list-row danger"
              onClick={onBlockPeer}
            >
              <span className="chat-info-row-icon danger"><Ban size={17} /></span>
              <span className="chat-info-row-copy">
                <b>Block {effectiveName}</b>
                <small>Stop receiving messages or profile interactions from them</small>
              </span>
            </button>
          )}
          {!isGroup && peerId && onReportPeer && (
            <button
              type="button"
              className="chat-info-list-row danger"
              onClick={onReportPeer}
            >
              <span className="chat-info-row-icon danger"><Flag size={17} /></span>
              <span className="chat-info-row-copy">
                <b>Report {effectiveName}</b>
                <small>Flag harassment, spam, or unsafe behavior for review</small>
              </span>
            </button>
          )}
          {isGroup ? (
            <button
              type="button"
              className="chat-info-list-row danger"
              onClick={onLeaveGroup}
            >
              <span className="chat-info-row-icon danger"><Trash2 size={17} /></span>
              <span className="chat-info-row-copy">
                <b>Leave group</b>
                <small>You will stop receiving new messages from this group</small>
              </span>
            </button>
          ) : (
            <button
              type="button"
              className="chat-info-list-row danger"
              onClick={onClearChat}
            >
              <span className="chat-info-row-icon danger"><Trash2 size={17} /></span>
              <span className="chat-info-row-copy">
                <b>Clear chat for me</b>
                <small>Removes message history on your account only</small>
              </span>
            </button>
          )}
        </section>
      </div>
    </div>
  )
}
