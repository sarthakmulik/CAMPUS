import { useEffect, useMemo, useState } from 'react'
import {
  ArrowLeft, BadgeCheck, Bell, Bookmark, Building2, CalendarDays, Camera, Check, ChevronRight,
  Database, Download, ExternalLink, Eye, EyeOff, FileText, GraduationCap, HardDrive, KeyRound,
  Loader2, Lock, LogOut, Share2, ShieldAlert, ShieldCheck, SlidersHorizontal,
  Smartphone, Sparkles, Trash2, UserCog, Vibrate, VolumeX, WifiOff, X,
} from 'lucide-react'
import * as db from '../lib/db'
import { getAcademicLockState, resolveAcademicProgress } from '../lib/academicCalendar'
import { clearMediaCache, mediaCacheStats } from '../lib/mediaCache'
import {
  readAppPreferences,
  updateAppPreferences,
  type AppPreferences,
} from '../lib/appPreferences'
import {
  checkForAndroidUpdate,
  fetchLatestReleaseManifest,
  getInstalledAndroidVersion,
  getNativeDeviceSummary,
  openAppPermissionSettings,
  openNotificationSettings,
  reloadAndroidIntoLatestBundle,
  resolveInstalledAndroidVersion,
  subscribeAndroidOtaEvents,
  type AndroidUpdateManifest,
  type InstalledAndroidVersion,
} from '../platform/appUpdater'
import { tapHaptic } from '../platform/haptics'
import { isNativeApp } from '../platform/platform'
import { shareLink } from '../platform/share'
import { isHybridMediaEnabled } from '../services/mediaUploadService'
import type { BlockedRow, Caps, College, Profile as DbProfile, RelationRow, ReportRow, UsernameCheck } from '../lib/db'
import * as telemetry from '../lib/telemetry'
import AvatarImage from './AvatarImage'
import NotificationSettings from './NotificationSettings'

type View = 'menu' | 'account' | 'privacy' | 'password' | 'preferences' | 'data'

type Props = {
  profile: DbProfile
  colleges?: College[]
  userId: string
  caps: Caps
  initialView?: View
  patchProfile: (patch: db.ProfilePatch) => Promise<string | null>
  reloadProfile: () => void
  onOpenConsent?: () => void
  onOpenBookmarks?: () => void
  onOpenWhatsNew?: () => void
  onSignOut: () => void
  onClose: () => void
}

function formatCacheSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB'
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Full-page Apple / Instagram-style settings suite: profile & campus identity,
 * privacy controls, notifications & push sheet, saved posts, device preferences & cache,
 * password security, algorithm/data controls, and native Android release updates.
 */
export default function ProfileSettings({
  profile,
  colleges = [],
  userId,
  caps,
  initialView = 'menu',
  patchProfile,
  reloadProfile,
  onOpenConsent,
  onOpenBookmarks,
  onOpenWhatsNew,
  onSignOut,
  onClose,
}: Props) {
  const [view, setView] = useState<View>(initialView)
  const [busy, setBusy] = useState(false)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [otaReadyVersion, setOtaReadyVersion] = useState<string | null>(null)
  const [latestWebManifest, setLatestWebManifest] = useState<AndroidUpdateManifest | null>(null)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const [notifSheetOpen, setNotifSheetOpen] = useState(false)
  const [androidVersion, setAndroidVersion] = useState<InstalledAndroidVersion | null>(() => getInstalledAndroidVersion())

  useEffect(() => {
    let alive = true
    void resolveInstalledAndroidVersion().then(info => {
      if (alive && info) setAndroidVersion(info)
    })
    return () => { alive = false }
  }, [])

  useEffect(() => {
    if (!androidVersion) return
    if (androidVersion.stagedOtaBundleCode && androidVersion.stagedOtaBundleCode > Math.max(androidVersion.versionCode, androidVersion.runningOtaBundleCode ?? 0)) {
      setOtaReadyVersion(androidVersion.stagedOtaBundleVersion || `build ${androidVersion.stagedOtaBundleCode}`)
    }
    return subscribeAndroidOtaEvents(ev => {
      if (ev.status === 'ready') {
        setOtaReadyVersion(ev.bundleVersion || `build ${ev.bundleCode}`)
        note(true, `Latest update (${ev.bundleVersion || `build ${ev.bundleCode}`}) is ready — tap below to restart.`)
      }
    })
  }, [androidVersion?.stagedOtaBundleCode, androidVersion?.runningOtaBundleCode, androidVersion?.versionCode])

  async function runManualUpdateCheck() {
    if (checkingUpdate) return
    tapHaptic(8)
    setCheckingUpdate(true)
    setMessage(null)
    setLatestWebManifest(null)
    try {
      const outcome = await checkForAndroidUpdate({ force: true })
      if (outcome.available) {
        window.dispatchEvent(new CustomEvent('campus:show-update-offer', { detail: outcome }))
      } else if (outcome.reason === 'ota_ready') {
        setOtaReadyVersion(outcome.otaVersion || 'latest')
        note(true, `Update ${outcome.otaVersion || ''} downloaded silently — tap "Restart to apply" below.`.trim())
      } else if (outcome.reason === 'ota_updating') {
        note(true, 'Downloading latest update silently in the background — it will apply automatically on your next open.')
      } else if (outcome.reason === 'up_to_date') {
        const runningLabel = outcome.installed?.runningOtaBundleVersion || outcome.installed?.versionName || outcome.installed?.versionCode
        note(true, `You are on the latest version (v${runningLabel}).`)
      } else if (outcome.reason === 'unsupported') {
        const webManifest = await fetchLatestReleaseManifest()
        if (webManifest) {
          setLatestWebManifest(webManifest)
          note(true, isNativeApp
            ? `Latest Android release is v${webManifest.versionName} (Build ${webManifest.versionCode}) — tap below to download.`
            : `You are using CAMPUS Web. Latest Android APK is v${webManifest.versionName}.`)
        } else {
          note(false, 'Could not reach update server — check your connection and try again.')
        }
      } else if (outcome.reason === 'ota_failed') {
        note(false, 'Update package download failed — check your connection and try again.')
      } else if (outcome.reason === 'unavailable') {
        note(false, 'Could not reach update server — check your connection and try again.')
      }
    } finally {
      setCheckingUpdate(false)
    }
  }

  // privacy
  const [privateMode, setPrivateMode] = useState(Boolean(profile.is_private))
  const [blocked, setBlocked] = useState<BlockedRow[] | null>(null)
  const [muted, setMuted] = useState<RelationRow[] | null>(null)

  // account
  const [name, setName] = useState(profile.display_name ?? '')
  const [username, setUsername] = useState(profile.username ?? '')
  const [bio, setBio] = useState(profile.bio ?? '')
  const [usernameState, setUsernameState] = useState<UsernameCheck>(profile.username ? 'available' : 'idle')
  const [avatarFile, setAvatarFile] = useState<File | null>(null)
  const avatarPreviewUrl = useMemo(() => (avatarFile ? URL.createObjectURL(avatarFile) : null), [avatarFile])
  useEffect(() => () => { if (avatarPreviewUrl) URL.revokeObjectURL(avatarPreviewUrl) }, [avatarPreviewUrl])
  const [email, setEmail] = useState<string | null>(null)

  // password
  const [password, setPassword] = useState('')
  const [passwordAgain, setPasswordAgain] = useState('')
  const [showPass, setShowPass] = useState(false)

  // device preferences & storage cache
  const [appPrefs, setAppPrefs] = useState<AppPreferences>(() => readAppPreferences())
  const [cacheStats, setCacheStats] = useState<{ entries: number; bytes: number } | null>(null)
  const [clearingCache, setClearingCache] = useState(false)

  // data
  const [reports, setReports] = useState<ReportRow[] | null>(null)
  const [consent, setConsent] = useState<telemetry.DataConsentState | null>(null)

  useEffect(() => {
    if (view !== 'data') return
    if (reports === null) void db.loadMyReports().then(setReports).catch(() => setReports([]))
    void telemetry.loadConsentState(userId).then(setConsent).catch(() => undefined)
  }, [view, userId, reports])

  useEffect(() => {
    if (view !== 'preferences') return
    void mediaCacheStats().then(setCacheStats).catch(() => setCacheStats({ entries: 0, bytes: 0 }))
  }, [view])

  const currentCollegeName = useMemo(() => {
    const match = colleges.find(c => c.id === profile.college_id)
    return match?.name || match?.short_name || null
  }, [colleges, profile.college_id])

  async function togglePersonalization(next: boolean) {
    tapHaptic(8)
    setBusy(true)
    setMessage(null)
    try {
      const nextTraining = next ? Boolean(consent?.trainingConsent) : false
      const updated = await telemetry.saveConsentState(next, nextTraining, userId)
      setConsent(updated)
      note(true, next ? 'Feed personalization turned on.' : 'Personalization turned off — using standard campus ranking.')
    } catch (error) {
      note(false, db.friendlyMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function toggleTrainingConsent(next: boolean) {
    tapHaptic(8)
    setBusy(true)
    setMessage(null)
    try {
      const nextPers = next ? true : (consent?.personalizationEnabled ?? true)
      const updated = await telemetry.saveConsentState(nextPers, next, userId)
      setConsent(updated)
      note(true, next
        ? 'Thank you — anonymized engagement signals will help improve CAMPUS models.'
        : 'Model training collection paused. Stored signals can be deleted below.')
    } catch (error) {
      note(false, db.friendlyMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function clearServerTrainingData() {
    setBusy(true)
    setMessage(null)
    try {
      const removed = await telemetry.deleteMyTrainingData(userId)
      const updated = await telemetry.loadConsentState(userId, true)
      setConsent(updated)
      note(true, removed > 0 ? `Deleted ${removed} collected training signal${removed === 1 ? '' : 's'} and paused collection.` : 'No stored training signals found — collection stays off.')
    } catch (error) {
      note(false, db.friendlyMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function resetLocalTasteProfile() {
    setBusy(true)
    setMessage(null)
    try {
      await telemetry.resetOnDevicePersonalization(userId)
      note(true, 'On-device taste profile cleared — your feed starts fresh from here.')
    } finally {
      setBusy(false)
    }
  }

  async function downloadAccountArchive() {
    setBusy(true)
    setMessage(null)
    try {
      const archive = await telemetry.exportMyAccountData()
      const blob = new Blob([JSON.stringify(archive, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `campus-data-${new Date().toISOString().slice(0, 10)}.json`
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 4000)
      note(true, 'Your CAMPUS data export has downloaded.')
    } catch (error) {
      note(false, db.friendlyMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function shareOwnProfile() {
    tapHaptic(8)
    const handle = profile.username ? `@${profile.username}` : ''
    const url = typeof window !== 'undefined'
      ? `${window.location.origin}${window.location.pathname}#u/${encodeURIComponent(profile.username || userId)}`
      : ''
    const outcome = await shareLink({
      title: `${profile.display_name ?? 'Member'} on CAMPUS`,
      text: handle ? `Connect with ${handle} on CAMPUS` : 'Check out this profile on CAMPUS',
      url,
    })
    if (outcome === 'copied') note(true, 'Profile link copied to clipboard.')
    else if (outcome === 'shared') note(true, 'Profile shared.')
  }

  async function handleClearMediaCache() {
    if (clearingCache) return
    tapHaptic(8)
    setClearingCache(true)
    await clearMediaCache()
    const stats = await mediaCacheStats().catch(() => ({ entries: 0, bytes: 0 }))
    setCacheStats(stats)
    setClearingCache(false)
    note(true, 'Cached images cleared to free storage.')
  }

  function updateDevicePref(patch: Partial<AppPreferences>) {
    const next = updateAppPreferences(patch)
    setAppPrefs(next)
    if (patch.hapticsEnabled) tapHaptic(12)
  }

  // 0057 / 0106: one-time academic identity within the student's locked college
  const [deptOptions, setDeptOptions] = useState<db.InstitutionDept[]>([])
  const [pendingDepartmentId, setPendingDepartmentId] = useState<string | null>(null)
  const [pendingDepartmentText, setPendingDepartmentText] = useState(profile.department ?? '')
  const [pendingProgramId, setPendingProgramId] = useState<string | null>(null)
  const [pendingPrograms, setPendingPrograms] = useState<db.InstitutionProgram[]>([])
  const [campusOptions, setCampusOptions] = useState<db.InstitutionCampus[]>([])
  const [pendingCampusId, setPendingCampusId] = useState<string | null>(profile.campus_id ?? null)
  const [pendingCourse, setPendingCourse] = useState(profile.course ?? '')
  const [pendingYear, setPendingYear] = useState(profile.year_of_study ? String(profile.year_of_study) : '')
  const [pendingSemester, setPendingSemester] = useState(profile.semester ? String(profile.semester) : '')

  const lockedCollegeId = profile.college_id ?? ''
  const academicLock = useMemo(
    () => getAcademicLockState(profile, deptOptions.length > 0),
    [profile, deptOptions.length],
  )
  const academicProgress = useMemo(() => resolveAcademicProgress(profile), [profile])

  function note(ok: boolean, text: string) {
    setMessage({ ok, text })
    if (typeof window !== 'undefined') window.scrollTo?.({ top: 0, behavior: 'smooth' })
  }

  async function loadRelationLists() {
    setBlocked(null)
    setMuted(null)
    try {
      const [blocks, mutes] = await Promise.all([
        db.loadBlocked(userId),
        db.loadUserRelation('user_mutes', userId),
      ])
      setBlocked(blocks)
      setMuted(mutes)
    } catch {
      setBlocked([])
      setMuted([])
    }
  }

  useEffect(() => {
    if (view === 'privacy') void loadRelationLists()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, userId])

  useEffect(() => {
    if (view === 'data') {
      setReports(null)
      void db.loadMyReports().then(setReports).catch(() => setReports([]))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view])

  useEffect(() => {
    if (view === 'account' && email === null) {
      void db.currentEmail().then(address => setEmail(address ?? 'unavailable')).catch(() => setEmail('unavailable'))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view])

  useEffect(() => {
    if (!lockedCollegeId) {
      setDeptOptions([])
      setPendingPrograms([])
      setCampusOptions([])
      return
    }
    let cancelled = false
    void Promise.all([
      db.listDepartments(lockedCollegeId),
      db.listPrograms(lockedCollegeId),
      db.listInstitutionCampuses(lockedCollegeId),
    ])
      .then(([depts, programs, campuses]) => {
        if (cancelled) return
        setDeptOptions(depts)
        setPendingPrograms(programs)
        setCampusOptions(campuses)
        if (!profile.campus_id) {
          setPendingCampusId(current => {
            if (current && campuses.some(c => c.id === current)) return current
            if (campuses.length === 1) return campuses[0].id
            return null
          })
        }
      })
      .catch(() => {
        if (cancelled) return
        setDeptOptions([])
        setPendingPrograms([])
        setCampusOptions([])
      })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lockedCollegeId])

  async function saveInstitute() {
    if (academicLock.allLocked) {
      note(false, 'Academic details are already locked. Semester updates automatically on the Indian academic calendar.')
      return
    }
    const chosenDept = deptOptions.find(option => option.id === pendingDepartmentId) ?? null
    const chosenProgram = pendingPrograms.find(option => option.id === pendingProgramId) ?? null
    const nextCourse = academicLock.courseLocked
      ? undefined
      : (chosenProgram ? chosenProgram.name : pendingCourse.trim() || undefined)
    const nextDeptName = academicLock.departmentLocked
      ? undefined
      : (chosenDept ? chosenDept.name : pendingDepartmentText.trim() || undefined)
    const nextYear = academicLock.yearLocked
      ? undefined
      : (pendingYear ? Number(pendingYear) : undefined)
    const nextSem = academicLock.semesterLocked
      ? undefined
      : (pendingSemester ? Number(pendingSemester) : undefined)
    const nextCampusId = !profile.campus_id && pendingCampusId ? pendingCampusId : undefined

    const patch: db.ProfilePatch = {
      ...(nextCampusId ? { campus_id: nextCampusId } : {}),
      ...(!academicLock.departmentLocked && chosenDept ? { department_id: chosenDept.id } : {}),
      ...(nextDeptName ? { department: nextDeptName } : {}),
      ...(!academicLock.courseLocked && chosenProgram ? { academic_program_id: chosenProgram.id } : {}),
      ...(nextCourse ? { course: nextCourse } : {}),
      ...(nextYear ? { year_of_study: nextYear } : {}),
      ...(nextSem ? { semester: nextSem } : {}),
      ...(nextSem && !profile.academic_declared_at ? {
        academic_declared_at: new Date().toISOString(),
        academic_anchor_year: nextYear ?? profile.year_of_study ?? null,
        academic_anchor_semester: nextSem,
      } : {}),
    }

    if (Object.keys(patch).length === 0) {
      note(false, 'Select at least one missing academic detail before saving.')
      return
    }

    setBusy(true)
    setMessage(null)
    try {
      const failure = await patchProfile(patch)
      reloadProfile()
      if (failure) note(false, failure)
      else {
        setPendingDepartmentId(null)
        setPendingProgramId(null)
        tapHaptic(14)
        note(true, 'Academic details saved and locked. Semester will now follow the Indian academic timetable.')
      }
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    const value = username.trim().toLowerCase()
    if (!value || value === (profile.username ?? '')) { setUsernameState(value ? 'available' : 'idle'); return }
    let cancelled = false
    void db.checkUsername(value, caps, profile.username)
      .then(result => { if (!cancelled) setUsernameState(result.state) })
      .catch(() => { if (!cancelled) setUsernameState('idle') })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [username])

  async function togglePrivate(value: boolean) {
    tapHaptic(8)
    setBusy(true)
    setMessage(null)
    try {
      await db.setPrivateProfile(userId, value)
      setPrivateMode(value)
      reloadProfile()
      note(true, value ? 'Your account is now private.' : 'Your account is public again.')
    } catch (error) {
      note(false, db.friendlyMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function unblock(targetId: string) {
    setBusy(true)
    try {
      await db.unblockUser(userId, targetId)
      await loadRelationLists()
    } catch (error) {
      note(false, db.friendlyMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function unmute(targetId: string) {
    setBusy(true)
    try {
      await db.unsetUserRelation('user_mutes', userId, targetId)
      await loadRelationLists()
    } catch (error) {
      note(false, db.friendlyMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const lastUsernameChange = profile.username_changed_at
  const cooldownMs = lastUsernameChange ? new Date(lastUsernameChange).getTime() + 30 * 24 * 60 * 60 * 1000 : 0
  const usernameLocked = Boolean(profile.username) && cooldownMs > Date.now()
  const cooldownDate = usernameLocked ? new Date(cooldownMs).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' }) : null

  async function saveAccount() {
    if (!name.trim()) { note(false, 'Your name cannot be empty.'); return }
    if (username.trim() && usernameState === 'taken') { note(false, 'That username belongs to someone else.'); return }
    setBusy(true)
    setMessage(null)
    try {
      const nextAvatar = avatarFile ? await db.uploadAvatar(userId, avatarFile) : null
      const failure = await patchProfile({
        display_name: name.trim(),
        ...(username.trim() && username.trim() !== (profile.username ?? '') ? { username: username.trim() } : {}),
        bio: bio.trim(),
        ...(nextAvatar ? {
          avatar_url: nextAvatar,
          storage_provider: (isHybridMediaEnabled() ? 'imagekit' : 'supabase') as 'imagekit' | 'supabase',
        } : {}),
      })
      reloadProfile()
      if (failure) note(false, failure)
      else {
        tapHaptic(14)
        note(true, 'Profile saved.')
        setAvatarFile(null)
      }
    } catch (error) {
      note(false, db.friendlyMessage(error))
    } finally {
      setBusy(false)
    }
  }

  async function savePassword() {
    if (password.length < 8) { note(false, 'Passwords need at least 8 characters.'); return }
    if (password !== passwordAgain) { note(false, 'The two passwords do not match.'); return }
    setBusy(true)
    setMessage(null)
    try {
      await db.changePassword(password)
      setPassword('')
      setPasswordAgain('')
      tapHaptic(14)
      note(true, 'Password changed — use it the next time you sign in.')
    } catch (error) {
      note(false, db.friendlyMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const goView = (next: View) => {
    tapHaptic(6)
    setView(next)
    setMessage(null)
  }

  const initials = db.initialsFor(profile.display_name || profile.username || 'C')
  const nativeDeviceSummary = isNativeApp ? getNativeDeviceSummary() : null

  const menuView = (
    <div className="settings-list">
      <button type="button" className="settings-profile-hero" onClick={() => goView('account')}>
        <span className="settings-hero-avatar">
          <AvatarImage
            src={profile.avatar_url}
            alt={profile.display_name ?? 'Profile avatar'}
            fallback={<span className="settings-hero-initials">{initials}</span>}
          />
        </span>
        <span className="settings-hero-copy">
          <b>
            {profile.display_name || 'Your profile'}
            {profile.is_verified && <BadgeCheck size={15} className="verified-tick" aria-label="Verified" />}
          </b>
          <small>{profile.username ? `@${profile.username}` : 'Tap to complete profile'}</small>
          {currentCollegeName && (
            <span className="settings-hero-college"><Building2 size={11} /> {currentCollegeName}</span>
          )}
        </span>
        <span className="settings-hero-edit">Edit</span>
      </button>

      <div className="settings-section-title">Account</div>
      <div className="settings-group">
        <button type="button" className="settings-item" onClick={() => goView('account')}>
          <span className="settings-icon-badge tone-violet"><UserCog size={16} /></span>
          <span><b>Account &amp; campus</b><small>Name, @username, bio, photo &amp; college</small></span>
          <ChevronRight size={17} className="settings-chevron" />
        </button>
        <button type="button" className="settings-item" onClick={() => goView('password')}>
          <span className="settings-icon-badge tone-indigo"><KeyRound size={16} /></span>
          <span><b>Password &amp; security</b><small>Change the password you sign in with</small></span>
          <ChevronRight size={17} className="settings-chevron" />
        </button>
        <button type="button" className="settings-item" onClick={() => void shareOwnProfile()}>
          <span className="settings-icon-badge tone-pink"><Share2 size={16} /></span>
          <span><b>Share profile</b><small>Copy your CAMPUS link or share with friends</small></span>
          <ChevronRight size={17} className="settings-chevron" />
        </button>
      </div>

      <div className="settings-section-title">Privacy &amp; activity</div>
      <div className="settings-group">
        <button type="button" className="settings-item" onClick={() => goView('privacy')}>
          <span className="settings-icon-badge tone-emerald"><Lock size={16} /></span>
          <span><b>Privacy</b><small>Blocked, muted &amp; post visibility</small></span>
          <span className={`settings-status-pill ${privateMode ? 'is-private' : ''}`}>
            {privateMode ? 'Private' : 'Public'}
          </span>
          <ChevronRight size={17} className="settings-chevron" />
        </button>
        <button type="button" className="settings-item" onClick={() => { tapHaptic(6); setNotifSheetOpen(true) }}>
          <span className="settings-icon-badge tone-rose"><Bell size={16} /></span>
          <span><b>Notifications &amp; push</b><small>Push alerts, categories, quiet hours &amp; devices</small></span>
          <ChevronRight size={17} className="settings-chevron" />
        </button>
        {onOpenBookmarks && (
          <button type="button" className="settings-item" onClick={() => { tapHaptic(6); onOpenBookmarks() }}>
            <span className="settings-icon-badge tone-amber"><Bookmark size={16} /></span>
            <span><b>Saved posts</b><small>Posts &amp; opportunities you bookmarked</small></span>
            <ChevronRight size={17} className="settings-chevron" />
          </button>
        )}
      </div>

      <div className="settings-section-title">Preferences &amp; data</div>
      <div className="settings-group">
        <button type="button" className="settings-item" onClick={() => goView('preferences')}>
          <span className="settings-icon-badge tone-sky"><SlidersHorizontal size={16} /></span>
          <span><b>App preferences &amp; storage</b><small>Haptics, Data Saver, reduce motion &amp; image cache</small></span>
          <ChevronRight size={17} className="settings-chevron" />
        </button>
        <button type="button" className="settings-item" onClick={() => goView('data')}>
          <span className="settings-icon-badge tone-purple"><FileText size={16} /></span>
          <span><b>Data &amp; Algorithm</b><small>Personalization, training consent &amp; archive</small></span>
          <ChevronRight size={17} className="settings-chevron" />
        </button>
      </div>

      <div className="settings-section-title">App &amp; updates</div>
      <div className="settings-group">
        <button
          type="button"
          className="settings-item"
          onClick={() => {
            tapHaptic(6)
            if (onOpenWhatsNew) onOpenWhatsNew()
            else window.dispatchEvent(new CustomEvent('campus:open-whats-new'))
          }}
        >
          <span className="settings-icon-badge tone-purple"><Sparkles size={16} /></span>
          <span>
            <b>What&apos;s New in CAMPUS</b>
            <small>See recent updates &amp; replay the interactive feature tour</small>
          </span>
          <ChevronRight size={17} className="settings-chevron" />
        </button>
        <button type="button" className="settings-item" disabled={checkingUpdate} onClick={() => void runManualUpdateCheck()}>
          <span className="settings-icon-badge tone-teal">
            {checkingUpdate ? <Loader2 size={16} className="spinner-ic" /> : <Download size={16} />}
          </span>
          <span>
            <b>Check for updates</b>
            <small>
              {checkingUpdate
                ? 'Checking mirrors for latest release…'
                : androidVersion
                  ? `Installed v${androidVersion.versionName || androidVersion.versionCode}${androidVersion.runningOtaBundleVersion ? ` · Live ${androidVersion.runningOtaBundleVersion}` : ` (Build ${androidVersion.versionCode})`} · Tap to check`
                  : 'Check for the latest CAMPUS release & APK'}
            </small>
          </span>
          {androidVersion && <span className="settings-version-pill">v{androidVersion.versionName || androidVersion.versionCode}</span>}
          <ChevronRight size={17} className="settings-chevron" />
        </button>
        {otaReadyVersion && (
          <button type="button" className="settings-item" onClick={() => reloadAndroidIntoLatestBundle()}>
            <span className="settings-icon-badge tone-purple"><Sparkles size={16} /></span>
            <span>
              <b>Restart to apply {otaReadyVersion}</b>
              <small>Downloaded silently — tap to switch right now</small>
            </span>
            <ChevronRight size={17} className="settings-chevron" />
          </button>
        )}
        {latestWebManifest && (
          <button
            type="button"
            className="settings-item"
            onClick={() => window.open(latestWebManifest.apkUrl, '_blank', 'noopener,noreferrer')}
          >
            <span className="settings-icon-badge tone-teal"><Download size={16} /></span>
            <span>
              <b>Download CAMPUS v{latestWebManifest.versionName}</b>
              <small>Tap to download the signed Android APK from GitHub Releases</small>
            </span>
            <ExternalLink size={16} className="settings-chevron" />
          </button>
        )}
      </div>

      <div className="settings-group danger-group">
        <button type="button" className="settings-item danger" onClick={() => { tapHaptic(10); onSignOut() }}>
          <span className="settings-icon-badge tone-danger"><LogOut size={16} /></span>
          <span><b>Sign out</b><small>End this session on CAMPUS</small></span>
        </button>
      </div>

      {nativeDeviceSummary && (
        <div className="settings-footer-meta">{nativeDeviceSummary}</div>
      )}
    </div>
  )

  const privacyView = (
    <div className="settings-list">
      <div className="settings-group">
        <button type="button" className="settings-row" disabled={busy} onClick={() => void togglePrivate(!privateMode)}>
          <span className="settings-icon-badge tone-emerald"><Lock size={16} /></span>
          <span><b>Private account</b><small>{privateMode ? 'Only people you approve see your posts' : 'Anyone on CAMPUS sees your posts'}</small></span>
          <i className={`settings-switch ${privateMode ? 'on' : ''}`} aria-hidden="true"><u /></i>
        </button>
      </div>

      <div className="settings-section-title">Blocked accounts</div>
      <div className="settings-group">
        {blocked === null && <div className="settings-note"><Loader2 size={14} className="spinner-ic" />Loading…</div>}
        {blocked !== null && blocked.length === 0 && <div className="settings-note">You have not blocked anyone.</div>}
        {blocked?.map(row => (
          <div key={row.blocked_id} className="settings-person">
            <span>{row.display_name ?? 'Classmate'}{row.username ? <small> @{row.username}</small> : null}</span>
            <button type="button" className="settings-small-action" disabled={busy} onClick={() => void unblock(row.blocked_id)}>Unblock</button>
          </div>
        ))}
      </div>

      <div className="settings-section-title">Muted accounts</div>
      <div className="settings-group">
        {muted === null && <div className="settings-note"><Loader2 size={14} className="spinner-ic" />Loading…</div>}
        {muted !== null && muted.length === 0 && <div className="settings-note">You have not muted anyone. Mute keeps their posts out of your feed without them knowing.</div>}
        {muted?.map(row => (
          <div key={row.id} className="settings-person">
            <VolumeX size={14} />
            <span>{row.display_name ?? 'Classmate'}{row.username ? <small> @{row.username}</small> : null}</span>
            <button type="button" className="settings-small-action" disabled={busy} onClick={() => void unmute(row.id)}>Unmute</button>
          </div>
        ))}
      </div>
    </div>
  )

  const accountView = (
    <div className="settings-list">
      <div className="settings-group">
        <div className="settings-avatar-studio">
          <span className="settings-studio-ring">
            {avatarPreviewUrl ? (
              <img src={avatarPreviewUrl} alt="New profile preview" />
            ) : (
              <AvatarImage
                src={profile.avatar_url}
                alt={profile.display_name ?? 'Current avatar'}
                fallback={<span className="settings-studio-initials">{initials}</span>}
              />
            )}
          </span>
          <div className="settings-studio-meta">
            <b>{profile.display_name || 'Your photo'}</b>
            <small>{avatarFile ? `Ready: ${avatarFile.name}` : 'Square photo recommended · under 5 MB'}</small>
            <div className="settings-studio-actions">
              <label className="settings-photo-btn">
                <Camera size={14} />
                <span>{avatarFile ? 'Choose another' : 'Change photo'}</span>
                <input
                  type="file"
                  accept="image/*"
                  hidden
                  onChange={event => {
                    const file = event.target.files?.[0] ?? null
                    const problem = file ? db.validateAvatarFile(file) : null
                    if (problem) { note(false, problem); setAvatarFile(null); return }
                    setAvatarFile(file)
                  }}
                />
              </label>
              {avatarFile && (
                <button type="button" className="settings-photo-clear" onClick={() => setAvatarFile(null)}>
                  Cancel
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      <div className="settings-section-title">Your profile</div>
      <div className="settings-group settings-form-card">
        <label className="settings-field">
          <span>Name</span>
          <input value={name} maxLength={60} onChange={event => setName(event.target.value)} />
        </label>
        <label className="settings-field">
          <span>Username</span>
          <input
            value={username}
            maxLength={24}
            disabled={usernameLocked}
            onChange={event => setUsername(event.target.value)}
          />
          {usernameLocked ? (
            <em>Usernames can be changed once every 30 days — yours unlocks on {cooldownDate}.</em>
          ) : (
            <>
              {username.trim() && username.trim() !== (profile.username ?? '') && (
                <em className={usernameState === 'taken' ? 'bad' : usernameState === 'available' ? 'ok' : ''}>
                  {usernameState === 'taken'
                    ? 'That username belongs to someone else — pick another.'
                    : usernameState === 'available'
                      ? `@${username.trim().toLowerCase()} is free.`
                      : usernameState === 'invalid'
                        ? '3–20 characters — lowercase letters, numbers and underscores only.'
                        : 'Checking…'}
                </em>
              )}
              <em className="dim">Changing it starts a 30-day cooldown — one change per month.</em>
            </>
          )}
        </label>
        <label className="settings-field">
          <div className="settings-field-row">
            <span>Bio</span>
            <small className="settings-char-count">{bio.length}/220</small>
          </div>
          <textarea value={bio} maxLength={220} rows={3} placeholder="Tell classmates what you are into…" onChange={event => setBio(event.target.value)} />
        </label>
        <button type="button" className="settings-primary" disabled={busy} onClick={() => void saveAccount()}>
          {busy ? <Loader2 size={15} className="spinner-ic" /> : <BadgeCheck size={15} />} Save profile
        </button>
      </div>

      <div className="settings-section-title">Institute &amp; class</div>
      <div className="settings-group settings-form-card">
        <div className="settings-locked-college">
          <span className="settings-icon-badge tone-violet"><Building2 size={16} /></span>
          <span className="settings-locked-copy">
            <b>{currentCollegeName || 'No college assigned yet'}</b>
            <small>
              {profile.academic?.campusName ? `${profile.academic.campusName} · ` : ''}
              {academicLock.collegeLocked
                ? 'Locked after signup to protect campus data isolation'
                : 'Select your college from the My College tab'}
            </small>
          </span>
          {academicLock.collegeLocked && (
            <span className="settings-lock-pill"><Lock size={11} /> Locked</span>
          )}
        </div>

        {academicProgress.hasSchedule && (
          <div className={`settings-schedule-banner ${academicProgress.isCompleted ? 'completed' : ''}`}>
            <span className="settings-icon-badge tone-teal">
              {academicProgress.isCompleted ? <GraduationCap size={16} /> : <CalendarDays size={16} />}
            </span>
            <span className="settings-schedule-copy">
              <b>
                {academicProgress.isCompleted
                  ? `Pass-out · ${academicProgress.totalSemesters} semesters completed`
                  : `${academicProgress.effectiveYear === 6 ? 'Postgraduate' : `Year ${academicProgress.effectiveYear}`} · Semester ${academicProgress.effectiveSemester} of ${academicProgress.totalSemesters}`}
              </b>
              <small>
                {academicProgress.isCompleted
                  ? 'Final term finished — pass-out & alumni status options coming soon.'
                  : `${academicProgress.termLabel} · Auto-advances ${academicProgress.nextTransitionLabel}`}
              </small>
            </span>
          </div>
        )}

        {academicLock.hasAnyEditableAcademic && (
          <div className="settings-onetime-notice">
            <ShieldCheck size={14} />
            <span>One-time setup: once filled, course, department, year &amp; semester lock as read-only and update automatically on India&apos;s Jan/Jul academic calendar.</span>
          </div>
        )}

        {!profile.campus_id && campusOptions.length > 1 && (
          <label className="settings-field">
            <span>Campus</span>
            <select value={pendingCampusId ?? ''} onChange={event => setPendingCampusId(event.target.value || null)}>
              <option value="">Not set</option>
              {campusOptions.map(option => (
                <option key={option.id} value={option.id}>
                  {[option.name, option.locality].filter(Boolean).join(', ')}{option.is_primary ? ' (main)' : ''}
                </option>
              ))}
            </select>
          </label>
        )}

        {academicLock.courseLocked ? (
          <div className="settings-readonly-field">
            <span>Course / program</span>
            <b>{profile.academic?.programName || profile.course}</b>
            <Lock size={13} aria-label="Locked" />
          </div>
        ) : pendingPrograms.length > 0 ? (
          <label className="settings-field">
            <span>Course / program</span>
            <select
              value={pendingProgramId ?? ''}
              onChange={event => {
                const value = event.target.value || null
                setPendingProgramId(value)
                const chosen = pendingPrograms.find(option => option.id === value)
                if (chosen) setPendingCourse(chosen.name)
              }}
            >
              <option value="">Not set</option>
              {pendingPrograms.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
            </select>
          </label>
        ) : (
          <label className="settings-field">
            <span>Course</span>
            <input value={pendingCourse} maxLength={60} placeholder="e.g. B.Tech, BCA, MBA" onChange={event => setPendingCourse(event.target.value)} />
          </label>
        )}

        {academicLock.departmentLocked ? (
          <div className="settings-readonly-field">
            <span>Department</span>
            <b>{profile.academic?.departmentName || profile.department}</b>
            <Lock size={13} aria-label="Locked" />
          </div>
        ) : deptOptions.length > 0 ? (
          <label className="settings-field">
            <span>Department</span>
            <select value={pendingDepartmentId ?? ''} onChange={event => setPendingDepartmentId(event.target.value || null)}>
              <option value="">Not set</option>
              {deptOptions.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
            </select>
          </label>
        ) : (
          <label className="settings-field">
            <span>Department / branch</span>
            <input
              value={pendingDepartmentText}
              maxLength={80}
              placeholder="e.g. Computer Engineering"
              onChange={event => setPendingDepartmentText(event.target.value)}
            />
          </label>
        )}

        <div className="settings-field-split">
          {academicLock.yearLocked ? (
            <div className="settings-readonly-field">
              <span>Year</span>
              <b>
                {academicProgress.effectiveYear === 6
                  ? 'Postgraduate'
                  : `Year ${academicProgress.effectiveYear ?? profile.year_of_study}`}
              </b>
              <Lock size={13} aria-label="Locked" />
            </div>
          ) : (
            <label className="settings-field">
              <span>Year</span>
              <select value={pendingYear} onChange={event => setPendingYear(event.target.value)}>
                <option value="">Not set</option>
                {[1, 2, 3, 4, 5].map(value => <option key={value} value={value}>Year {value}</option>)}
                <option value="6">Postgraduate</option>
              </select>
            </label>
          )}

          {academicLock.semesterLocked ? (
            <div className="settings-readonly-field">
              <span>Semester</span>
              <b>
                {academicProgress.isCompleted
                  ? `Sem ${academicProgress.effectiveSemester} (Done)`
                  : `Semester ${academicProgress.effectiveSemester ?? profile.semester}`}
              </b>
              <Lock size={13} aria-label="Locked" />
            </div>
          ) : (
            <label className="settings-field">
              <span>Semester</span>
              <select value={pendingSemester} onChange={event => setPendingSemester(event.target.value)}>
                <option value="">Not set</option>
                {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(value => <option key={value} value={value}>Semester {value}</option>)}
              </select>
            </label>
          )}
        </div>

        {academicLock.hasAnyEditableAcademic && (
          <button type="button" className="settings-primary" disabled={busy} onClick={() => void saveInstitute()}>
            {busy ? <Loader2 size={15} className="spinner-ic" /> : <Lock size={15} />} Save &amp; lock academic details
          </button>
        )}
      </div>

      <div className="settings-section-title">Signed-in account</div>
      <div className="settings-group">
        <div className="settings-person plain">
          <small>Verified email</small>
          <b>{email ?? '…'}</b>
        </div>
      </div>
    </div>
  )

  const passwordLenOk = password.length >= 8
  const passwordMatch = Boolean(password && passwordAgain && password === passwordAgain)

  const passwordView = (
    <div className="settings-list">
      <div className="settings-group settings-form-card">
        <label className="settings-field">
          <span>New password</span>
          <span className="settings-search-box">
            <input
              type={showPass ? 'text' : 'password'}
              value={password}
              maxLength={72}
              autoComplete="new-password"
              placeholder="At least 8 characters"
              onChange={event => setPassword(event.target.value)}
            />
            <button
              type="button"
              className="settings-search-clear"
              aria-label={showPass ? 'Hide password' : 'Show password'}
              onClick={() => setShowPass(s => !s)}
            >
              {showPass ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          </span>
        </label>
        <label className="settings-field">
          <span>Repeat new password</span>
          <input
            type={showPass ? 'text' : 'password'}
            value={passwordAgain}
            maxLength={72}
            autoComplete="new-password"
            placeholder="Re-enter your new password"
            onChange={event => setPasswordAgain(event.target.value)}
          />
          {passwordAgain && !passwordMatch && <em className="bad">The two passwords do not match.</em>}
        </label>
        <div className="settings-pass-checks">
          <span className={passwordLenOk ? 'ok' : ''}><Check size={12} /> 8+ characters</span>
          <span className={passwordMatch ? 'ok' : ''}><Check size={12} /> Passwords match</span>
        </div>
        <button type="button" className="settings-primary" disabled={busy || !passwordLenOk || !passwordMatch} onClick={() => void savePassword()}>
          {busy ? <Loader2 size={15} className="spinner-ic" /> : <KeyRound size={15} />} Change password
        </button>
      </div>
    </div>
  )

  const preferencesView = (
    <div className="settings-list">
      <div className="settings-section-title">Experience &amp; playback</div>
      <div className="settings-group">
        <button type="button" className="settings-row" onClick={() => updateDevicePref({ hapticsEnabled: !appPrefs.hapticsEnabled })}>
          <span className="settings-icon-badge tone-violet"><Vibrate size={16} /></span>
          <span>
            <b>Haptic feedback</b>
            <small>Subtle tactile pulses on likes, voice holds &amp; menus</small>
          </span>
          <i className={`settings-switch ${appPrefs.hapticsEnabled ? 'on' : ''}`} aria-hidden="true"><u /></i>
        </button>

        <button type="button" className="settings-row" onClick={() => updateDevicePref({ dataSaver: !appPrefs.dataSaver })}>
          <span className="settings-icon-badge tone-amber"><WifiOff size={16} /></span>
          <span>
            <b>Data Saver</b>
            <small>Stop feed video auto-play &amp; cut background video preloading</small>
          </span>
          <i className={`settings-switch ${appPrefs.dataSaver ? 'on' : ''}`} aria-hidden="true"><u /></i>
        </button>

        <button type="button" className="settings-row" onClick={() => updateDevicePref({ reduceMotion: !appPrefs.reduceMotion })}>
          <span className="settings-icon-badge tone-sky"><SlidersHorizontal size={16} /></span>
          <span>
            <b>Reduce motion</b>
            <small>Use calm minimal transitions instead of spring motion</small>
          </span>
          <i className={`settings-switch ${appPrefs.reduceMotion ? 'on' : ''}`} aria-hidden="true"><u /></i>
        </button>
      </div>

      <div className="settings-section-title">Storage &amp; cache</div>
      <div className="settings-group">
        <div className="settings-person">
          <span className="settings-icon-badge tone-teal"><HardDrive size={16} /></span>
          <span>
            Cached photos &amp; media
            <small>
              {cacheStats === null
                ? ' Calculating…'
                : ` · ${cacheStats.entries} file${cacheStats.entries === 1 ? '' : 's'} (${formatCacheSize(cacheStats.bytes)})`}
            </small>
          </span>
          <button
            type="button"
            className="settings-small-action"
            disabled={clearingCache || !cacheStats || cacheStats.entries === 0}
            onClick={() => void handleClearMediaCache()}
          >
            {clearingCache ? 'Clearing…' : 'Clear'}
          </button>
        </div>
      </div>

      {isNativeApp && (
        <>
          <div className="settings-section-title">Android system permissions</div>
          <div className="settings-group">
            <button type="button" className="settings-item" onClick={() => openNotificationSettings()}>
              <span className="settings-icon-badge tone-rose"><Bell size={16} /></span>
              <span><b>Android notification settings</b><small>Manage system channels, sound &amp; lock-screen display</small></span>
              <ExternalLink size={16} className="settings-chevron" />
            </button>
            <button type="button" className="settings-item" onClick={() => openAppPermissionSettings()}>
              <span className="settings-icon-badge tone-indigo"><Smartphone size={16} /></span>
              <span><b>Camera, microphone &amp; app permissions</b><small>Open Android App Info to inspect hardware access</small></span>
              <ExternalLink size={16} className="settings-chevron" />
            </button>
          </div>
        </>
      )}
    </div>
  )

  const dataView = (
    <div className="settings-list">
      <div className="settings-section-title"><Sparkles size={13} /> Algorithm &amp; training data</div>
      <div className="settings-group">
        <button type="button" className="settings-row" disabled={busy || !consent} onClick={() => void togglePersonalization(!(consent?.personalizationEnabled ?? true))}>
          <span className="settings-icon-badge tone-purple"><Sparkles size={16} /></span>
          <span>
            <b>Personalized For You &amp; Reels</b>
            <small>{consent?.personalizationEnabled === false ? 'Off — using general campus freshness and discussion ranking' : 'Adapts rankings from your likes, saves, topics, and watch time'}</small>
          </span>
          <i className={`settings-switch ${consent?.personalizationEnabled !== false ? 'on' : ''}`} aria-hidden="true"><u /></i>
        </button>

        <button type="button" className="settings-row" disabled={busy || !consent} onClick={() => void toggleTrainingConsent(!(consent?.trainingConsent ?? false))}>
          <span className="settings-icon-badge tone-indigo"><Database size={16} /></span>
          <span>
            <b>Contribute anonymized model training data</b>
            <small>
              {consent?.trainingConsent
                ? `On · ${consent.collectedSignalCount} anonymized signal${consent.collectedSignalCount === 1 ? '' : 's'} stored (never private DMs or confession authors)`
                : 'Off · helps train better campus recommendations when enabled'}
            </small>
          </span>
          <i className={`settings-switch ${consent?.trainingConsent ? 'on' : ''}`} aria-hidden="true"><u /></i>
        </button>

        {onOpenConsent && (
          <button type="button" className="settings-item" disabled={busy} onClick={() => { onClose(); onOpenConsent() }}>
            <span className="settings-icon-badge tone-teal"><ShieldCheck size={16} /></span>
            <span><b>Review data consent details</b><small>See the full breakdown of what is and is not collected</small></span>
            <ChevronRight size={17} className="settings-chevron" />
          </button>
        )}

        <button type="button" className="settings-item" disabled={busy} onClick={() => void resetLocalTasteProfile()}>
          <span className="settings-icon-badge tone-sky"><Sparkles size={16} /></span>
          <span><b>Reset on-device taste profile</b><small>Clear local topic and creator preferences on this phone</small></span>
          <ChevronRight size={17} className="settings-chevron" />
        </button>

        <button type="button" className="settings-item" disabled={busy} onClick={() => void downloadAccountArchive()}>
          <span className="settings-icon-badge tone-emerald"><Database size={16} /></span>
          <span><b>Download my CAMPUS archive (.json)</b><small>Export your profile, posts, comments, bookmarks, reports &amp; consent record</small></span>
          <ChevronRight size={17} className="settings-chevron" />
        </button>

        <button type="button" className="settings-item danger" disabled={busy} onClick={() => void clearServerTrainingData()}>
          <span className="settings-icon-badge tone-danger"><Trash2 size={16} /></span>
          <span><b>Delete collected training data</b><small>Permanently erase your uploaded training signals and turn off collection</small></span>
        </button>
      </div>

      <div className="settings-note low">
        <ShieldCheck size={13} /> Private DM chats, anonymous confession author identities, emails, and phone numbers are never collected or included in training data.
      </div>

      <div className="settings-section-title"><ShieldAlert size={13} /> Reports you filed</div>
      <div className="settings-group">
        {reports === null && <div className="settings-note"><Loader2 size={14} className="spinner-ic" />Loading…</div>}
        {reports !== null && reports.length === 0 && (
          <div className="settings-note">None yet — ⋯ → Report on any post records the report here.</div>
        )}
        {reports?.map(report => (
          <div key={report.id} className="settings-person">
            <span>{report.reason}<small> · {new Date(report.created_at).toLocaleDateString()} · {report.status}</small></span>
          </div>
        ))}
      </div>
      <div className="settings-note low">
        <Camera size={13} /> Your posts, chats and reports live on CAMPUS's own database.
      </div>
      <div className="settings-note low">
        <Eye size={13} /> Private accounts keep posts from everyone except approved followers — enforced by row-level security on the server, not a UI promise.
      </div>
    </div>
  )

  const titleMap: Record<View, string> = {
    menu: 'Settings & activity',
    account: 'Edit profile & campus',
    privacy: 'Privacy',
    password: 'Password & security',
    preferences: 'Preferences & storage',
    data: 'Data & algorithm',
  }

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return
    window.dispatchEvent(new CustomEvent('campus:chrome-reset'))
    document.querySelector('.app-shell')?.classList.remove('chrome-away')
    const scroller = document.querySelector<HTMLElement>('.settings-page .settings-list')
    if (!scroller) return
    scroller.scrollTop = 0
    let rafId: number | null = null
    const pushScroll = () => {
      rafId = null
      window.dispatchEvent(new CustomEvent('campus:chrome-scroll', {
        detail: {
          scrollTop: scroller.scrollTop,
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
        },
      }))
    }
    const onListScroll = () => {
      if (rafId !== null) return
      rafId = window.requestAnimationFrame(pushScroll)
    }
    scroller.addEventListener('scroll', onListScroll, { passive: true })
    return () => {
      scroller.removeEventListener('scroll', onListScroll)
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      window.dispatchEvent(new CustomEvent('campus:chrome-reset'))
    }
  }, [view])

  useEffect(() => {
    if (notifSheetOpen && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('campus:chrome-reset'))
    }
  }, [notifSheetOpen])

  const body = view === 'menu'
    ? menuView
    : view === 'privacy'
      ? privacyView
      : view === 'account'
        ? accountView
        : view === 'password'
          ? passwordView
          : view === 'preferences'
            ? preferencesView
            : dataView

  const handleHeadBack = () => {
    if (view === 'menu' || (initialView !== 'menu' && view === initialView)) {
      tapHaptic(6)
      onClose()
      return
    }
    goView('menu')
  }

  return (
    <section className="settings-page">
      <div className="settings-head">
        {view !== 'menu'
          ? <button type="button" className="icon-button settings-back-btn" aria-label="Back" onClick={handleHeadBack}><ArrowLeft size={19} /></button>
          : <button type="button" className="icon-button settings-back-btn" aria-label="Back to profile" onClick={handleHeadBack}><X size={19} /></button>}
        <b>{titleMap[view]}</b>
        <span className="settings-head-spacer" />
      </div>
      {message && <div className={`settings-message ${message.ok ? 'good' : ''}`} role="status">{message.text}</div>}
      {body}

      <NotificationSettings
        open={notifSheetOpen}
        onClose={() => setNotifSheetOpen(false)}
        notify={text => note(true, text)}
        userId={userId}
      />
    </section>
  )
}
