import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown, ArrowUp, Camera, Check, EyeOff, Globe, Loader2, Lock, Plus, ShieldCheck, Trash2, X,
} from 'lucide-react'
import * as db from '../lib/db'
import * as cm from '../lib/communities'
import { friendlyMessage, initialsFor } from '../lib/db'
import { supabase } from '../lib/supabase'
import { useSignedMediaUrl } from '../lib/signedMedia'
import { useEscapeKey } from '../lib/menuDismiss'
import { useOverlayBackGuard } from '../lib/navHistory'

type Identity = { id: string; name: string; username: string; initials: string }

type Props = {
  detail: cm.CommunityDetail
  identity: Identity
  notify: (message: string) => void
  onClose: () => void
  onSaved: () => void
}

/**
 * Best-effort square center crop (max 512px) using native canvas so uploaded
 * icons look crisp in square/rounded avatars without heavy cropper deps.
 */
async function prepareSquareIconFile(file: File): Promise<File> {
  if (typeof document === 'undefined' || !file.type.startsWith('image/') || file.type === 'image/gif') {
    return file
  }
  let bitmapUrl: string | null = null
  try {
    bitmapUrl = URL.createObjectURL(file)
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('Image load failed'))
      el.src = bitmapUrl!
    })
    const w = img.naturalWidth || img.width
    const h = img.naturalHeight || img.height
    if (!w || !h) return file

    const side = Math.min(w, h)
    const sx = Math.floor((w - side) / 2)
    const sy = Math.floor((h - side) / 2)
    const outEdge = Math.min(512, side)

    const canvas = document.createElement('canvas')
    canvas.width = outEdge
    canvas.height = outEdge
    const ctx = canvas.getContext('2d')
    if (!ctx) return file
    ctx.drawImage(img, sx, sy, side, side, 0, 0, outEdge, outEdge)

    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/webp', 0.88))
      ?? await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.88))
    if (!blob) return file

    const base = file.name.replace(/\.[^.]+$/, '') || 'icon'
    const ext = blob.type === 'image/webp' ? 'webp' : 'jpg'
    return new File([blob], `${base}.${ext}`, { type: blob.type, lastModified: Date.now() })
  } catch {
    return file
  } finally {
    if (bitmapUrl) URL.revokeObjectURL(bitmapUrl)
  }
}

export default function EditCommunityModal({ detail, identity, notify, onClose, onSaved }: Props) {
  const canEdit = cm.canOpenCommunityEditor(detail)
  const isOwner = cm.isCommunityOwnerRole(detail.my_role)

  const existingLogo = useSignedMediaUrl(detail.logo_url)
  const existingCover = useSignedMediaUrl(detail.cover_image_url)

  const [name, setName] = useState(detail.name)
  const [category, setCategory] = useState(detail.category)
  const [description, setDescription] = useState(detail.description)
  const [privacy, setPrivacy] = useState<cm.CommunityPrivacy>(detail.privacy)
  const [rules, setRules] = useState<string[]>(() => cm.parseCommunityRules(detail.rules))
  const [newRule, setNewRule] = useState('')

  const [iconFile, setIconFile] = useState<File | null>(null)
  const [coverFile, setCoverFile] = useState<File | null>(null)
  const [iconPreview, setIconPreview] = useState<string | null>(null)
  const [coverPreview, setCoverPreview] = useState<string | null>(null)
  const [removeIcon, setRemoveIcon] = useState(false)
  const [removeCover, setRemoveCover] = useState(false)

  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const [error, setError] = useState<string | null>(null)

  const iconInputRef = useRef<HTMLInputElement>(null)
  const coverInputRef = useRef<HTMLInputElement>(null)

  const guardedClose = (): boolean => {
    if (saving || savingRef.current) return false
    onClose()
    return true
  }

  useOverlayBackGuard(canEdit, guardedClose)
  useEscapeKey(canEdit, guardedClose)

  // Local preview URLs only; deterministically revoked on replace, clear, or unmount.
  useEffect(() => {
    if (!iconFile) {
      setIconPreview(null)
      return
    }
    const url = URL.createObjectURL(iconFile)
    setIconPreview(url)
    return () => { URL.revokeObjectURL(url) }
  }, [iconFile])

  useEffect(() => {
    if (!coverFile) {
      setCoverPreview(null)
      return
    }
    const url = URL.createObjectURL(coverFile)
    setCoverPreview(url)
    return () => { URL.revokeObjectURL(url) }
  }, [coverFile])

  const serializedRules = useMemo(() => cm.serializeCommunityRules(rules), [rules])

  const dirty = useMemo(() => {
    if (description.trim() !== detail.description.trim()) return true
    if (serializedRules !== cm.serializeCommunityRules(cm.parseCommunityRules(detail.rules))) return true
    if (!isOwner) return false
    if (name.trim() !== detail.name.trim()) return true
    if (category !== detail.category) return true
    if (privacy !== detail.privacy) return true
    if (iconFile !== null || coverFile !== null) return true
    if (removeIcon && Boolean(detail.logo_url)) return true
    if (removeCover && Boolean(detail.cover_image_url)) return true
    return false
  }, [
    description, serializedRules, isOwner, name, category, privacy,
    iconFile, coverFile, removeIcon, removeCover, detail,
  ])

  if (!canEdit) return null

  const activeIconSrc = iconPreview ?? (!removeIcon && existingLogo.ready ? existingLogo.url : null)
  const activeCoverSrc = coverPreview ?? (!removeCover && existingCover.ready ? existingCover.url : null)

  const pickIcon = (file: File | undefined) => {
    if (!file) return
    const problem = cm.validateCommunityImageFile(file, 'icon')
    if (problem) { setError(problem); return }
    setError(null)
    setRemoveIcon(false)
    setIconFile(file)
  }

  const pickCover = (file: File | undefined) => {
    if (!file) return
    const problem = cm.validateCommunityImageFile(file, 'cover')
    if (problem) { setError(problem); return }
    setError(null)
    setRemoveCover(false)
    setCoverFile(file)
  }

  const addRule = () => {
    const cleaned = newRule.replace(/[\r\n]+/g, ' ').trim()
    if (!cleaned) return
    const nextSerialized = cm.serializeCommunityRules([...rules, cleaned])
    if (nextSerialized.length > cm.MAX_COMMUNITY_RULES_CHARS) {
      setError(`Rules total cannot exceed ${cm.MAX_COMMUNITY_RULES_CHARS} characters.`)
      return
    }
    setError(null)
    setRules(current => [...current, cleaned])
    setNewRule('')
  }

  const save = async () => {
    if (saving || savingRef.current) return
    savingRef.current = true
    setError(null)
    setSaving(true)
    try {
      const coordinator = cm.createCommunityEditCoordinator({
        uploadIcon: async (userId, file) => {
          const cropped = await prepareSquareIconFile(file)
          return db.uploadAvatar(userId, cropped)
        },
        uploadCover: async (userId, file) => db.uploadMedia(userId, file, { audience: 'public', maxEdge: 1600 }),
        updateCommunityRpc: input => cm.updateCommunity(input),
        cleanupUploadedUrl: async url => {
          // Safe cleanup ONLY for caller's newly uploaded Supabase Storage files;
          // ImageKit CDN assets have no client delete endpoint and stay untouched.
          const target = cm.extractSupabaseStorageTarget(url)
          if (!target || !supabase) return
          await supabase.storage.from(target.bucket).remove([target.path])
        },
      })

      const result = await coordinator.saveCommunityEdits({
        userId: identity.id,
        detail,
        draft: {
          name,
          category,
          description,
          privacy,
          rules,
          iconFile,
          coverFile,
          removeIcon,
          removeCover,
        },
      })

      notify(result.saved ? 'Community updated.' : 'No changes to save.')
      onSaved()
    } catch (err) {
      setError(friendlyMessage(err))
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const privacyConsequence = privacy !== detail.privacy
    ? privacy === 'hidden'
      ? 'Hidden communities disappear from public discovery. Only current active members and invited students can reach it.'
      : privacy === 'private'
        ? 'Private communities appear in discovery, and new join requests will require moderator approval.'
        : 'Public communities allow any eligible campus student to find and read the feed and join directly.'
    : null

  return (
    <div
      className="overlay edit-community-overlay"
      role="presentation"
      onMouseDown={event => { if (event.target === event.currentTarget) guardedClose() }}
    >
      <section
        className="edit-community-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`Edit ${detail.name}`}
      >
        <header className="edit-community-head">
          <div>
            <h2>Edit community</h2>
            <p className="edit-community-sub">
              {isOwner
                ? 'Update branding, details, rules, and privacy.'
                : 'Moderator view — update community description and rules.'}
            </p>
          </div>
          <button
            className="icon-button"
            onClick={guardedClose}
            disabled={saving}
            aria-label="Close editor"
          >
            <X size={18}/>
          </button>
        </header>

        <div className="edit-community-body">
          {!isOwner && (
            <div className="edit-community-role-note">
              <ShieldCheck size={16}/>
              <span>
                Only the owner can edit the community name, icon, cover, category, or privacy settings.
              </span>
            </div>
          )}

          {isOwner && (
            <div className="edit-community-section">
              <h3>Branding</h3>
              <div className="edit-community-cover-box">
                {activeCoverSrc
                  ? <img src={activeCoverSrc} alt="" />
                  : <span className="edit-community-cover-fallback"/>}
                <div className="edit-community-media-actions">
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={saving}
                    onClick={() => coverInputRef.current?.click()}
                  >
                    <Camera size={14}/> {activeCoverSrc ? 'Change cover' : 'Add cover'}
                  </button>
                  {activeCoverSrc && (
                    <button
                      type="button"
                      className="ghost-action danger"
                      disabled={saving}
                      onClick={() => { setCoverFile(null); setRemoveCover(Boolean(detail.cover_image_url)) }}
                    >
                      <Trash2 size={14}/> Remove
                    </button>
                  )}
                </div>
                <input
                  ref={coverInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/gif"
                  hidden
                  onChange={event => {
                    pickCover(event.target.files?.[0])
                    event.target.value = ''
                  }}
                />
              </div>

              <div className="edit-community-icon-row">
                <div className="avatar edit-community-icon-box">
                  {activeIconSrc
                    ? <img src={activeIconSrc} alt="" />
                    : initialsFor(name || detail.name, detail.slug)}
                </div>
                <div className="edit-community-icon-controls">
                  <b>Community icon</b>
                  <span>Square preview. Uploaded only when you tap Save.</span>
                  <div className="edit-community-inline-btns">
                    <button
                      type="button"
                      className="ghost-action"
                      disabled={saving}
                      onClick={() => iconInputRef.current?.click()}
                    >
                      <Camera size={14}/> {activeIconSrc ? 'Change icon' : 'Add icon'}
                    </button>
                    {activeIconSrc && (
                      <button
                        type="button"
                        className="ghost-action danger"
                        disabled={saving}
                        onClick={() => { setIconFile(null); setRemoveIcon(Boolean(detail.logo_url)) }}
                      >
                        <Trash2 size={14}/> Remove
                      </button>
                    )}
                  </div>
                </div>
                <input
                  ref={iconInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/gif"
                  hidden
                  onChange={event => {
                    pickIcon(event.target.files?.[0])
                    event.target.value = ''
                  }}
                />
              </div>
            </div>
          )}

          <div className="edit-community-section">
            <h3>Community info</h3>
            {isOwner ? (
              <>
                <label className="edit-field">
                  <span>Name <small>{name.trim().length}/{cm.MAX_COMMUNITY_NAME_CHARS}</small></span>
                  <input
                    value={name}
                    onChange={event => setName(event.target.value)}
                    maxLength={cm.MAX_COMMUNITY_NAME_CHARS}
                    disabled={saving}
                    placeholder="Community name"
                  />
                </label>

                <div className="edit-field">
                  <span>Category</span>
                  <div className="community-category-picker" role="group" aria-label="Category">
                    {cm.COMMUNITY_CATEGORIES.map(item => (
                      <button
                        type="button"
                        key={item}
                        className={`community-chip${item === category ? ' on' : ''}`}
                        aria-pressed={item === category}
                        disabled={saving}
                        onClick={() => setCategory(item)}
                      >
                        {item}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            ) : (
              <div className="edit-community-locked-summary">
                <b>{detail.name}</b>
                <span>{detail.category} · {detail.privacy}</span>
              </div>
            )}

            <label className="edit-field">
              <span>Description <small>{description.trim().length}/{cm.MAX_COMMUNITY_DESCRIPTION_CHARS}</small></span>
              <textarea
                value={description}
                onChange={event => setDescription(event.target.value)}
                maxLength={cm.MAX_COMMUNITY_DESCRIPTION_CHARS}
                rows={3}
                disabled={saving}
                placeholder="Tell students what this community is about…"
              />
            </label>
          </div>

          <div className="edit-community-section">
            <div className="edit-section-head">
              <h3>Community rules</h3>
              <small>{serializedRules.length}/{cm.MAX_COMMUNITY_RULES_CHARS}</small>
            </div>

            <div className="edit-rules-add">
              <input
                value={newRule}
                onChange={event => setNewRule(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter') { event.preventDefault(); addRule() }
                }}
                disabled={saving}
                maxLength={300}
                placeholder="Add a rule (e.g. Stay respectful)"
                aria-label="New rule"
              />
              <button type="button" className="secondary-button" disabled={saving || !newRule.trim()} onClick={addRule}>
                <Plus size={15}/> Add
              </button>
            </div>

            {rules.length === 0 ? (
              <p className="edit-rules-empty">No rules yet. Add guidelines for your members above.</p>
            ) : (
              <ul className="edit-rules-list">
                {rules.map((rule, index) => (
                  <li key={index} className="edit-rule-row">
                    <span className="edit-rule-num">{index + 1}</span>
                    <input
                      value={rule}
                      disabled={saving}
                      onChange={event => {
                        const value = event.target.value.replace(/[\r\n]+/g, ' ')
                        setRules(current => current.map((r, idx) => idx === index ? value : r))
                      }}
                      aria-label={`Rule ${index + 1}`}
                    />
                    <button
                      type="button"
                      className="icon-button"
                      disabled={saving || index === 0}
                      onClick={() => setRules(current => cm.moveCommunityRule(current, index, -1))}
                      aria-label={`Move rule ${index + 1} up`}
                    >
                      <ArrowUp size={15}/>
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      disabled={saving || index === rules.length - 1}
                      onClick={() => setRules(current => cm.moveCommunityRule(current, index, 1))}
                      aria-label={`Move rule ${index + 1} down`}
                    >
                      <ArrowDown size={15}/>
                    </button>
                    <button
                      type="button"
                      className="icon-button danger"
                      disabled={saving}
                      onClick={() => setRules(current => current.filter((_, idx) => idx !== index))}
                      aria-label={`Remove rule ${index + 1}`}
                    >
                      <Trash2 size={15}/>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {isOwner && (
            <div className="edit-community-section">
              <h3>Privacy</h3>
              <div className="edit-privacy-list">
                <button
                  type="button"
                  className={`privacy-choice${privacy === 'public' ? ' on' : ''}`}
                  aria-pressed={privacy === 'public'}
                  disabled={saving}
                  onClick={() => setPrivacy('public')}
                >
                  <Globe size={18}/>
                  <div>
                    <b>Public</b>
                    <p>Anyone can find it and read its feed; eligible students can join directly.</p>
                  </div>
                </button>
                <button
                  type="button"
                  className={`privacy-choice${privacy === 'private' ? ' on' : ''}`}
                  aria-pressed={privacy === 'private'}
                  disabled={saving}
                  onClick={() => setPrivacy('private')}
                >
                  <Lock size={18}/>
                  <div>
                    <b>Private</b>
                    <p>Listed in discovery, but new join requests require moderator approval or an invite.</p>
                  </div>
                </button>
                <button
                  type="button"
                  className={`privacy-choice${privacy === 'hidden' ? ' on' : ''}`}
                  aria-pressed={privacy === 'hidden'}
                  disabled={saving}
                  onClick={() => setPrivacy('hidden')}
                >
                  <EyeOff size={18}/>
                  <div>
                    <b>Hidden</b>
                    <p>Removed from public discovery. Only active members and invited classmates can see it.</p>
                  </div>
                </button>
              </div>
              {privacyConsequence && (
                <div className="edit-privacy-notice" role="status">{privacyConsequence}</div>
              )}
            </div>
          )}

          {error && <div className="form-error" role="alert">{error}</div>}
        </div>

        <footer className="edit-community-foot">
          <button type="button" className="secondary-button" onClick={guardedClose} disabled={saving}>
            Cancel
          </button>
          <span className="wizard-flex"/>
          <button
            type="button"
            className="primary-button"
            disabled={saving || !dirty}
            onClick={() => void save()}
          >
            {saving ? <><Loader2 size={15} className="spin"/> Saving…</> : <><Check size={15}/> Save changes</>}
          </button>
        </footer>
      </section>
    </div>
  )
}
