import { Suspense, useEffect, useState, type FormEvent } from 'react'
import { lazyWithRetry } from '../../lib/lazyWithRetry'
import {
  Compass, Crosshair, Globe, Lock, MapPin, Navigation, ShieldCheck, Users, X, Zap,
} from 'lucide-react'
import * as db from '../../lib/db'
import { checkGpsPermission, getCurrentGpsFix, requestGpsPermission } from '../../lib/games/geolocation'
import { recommendHunterCount, validateRoomConfig } from '../../lib/games/registry'

const TacticalMap3D = lazyWithRetry(() => import('./TacticalMap3D'))
import type {
  GameArena,
  GameLocationMode,
  GameRoomDetail,
  GameRoomModeKey,
  GameRoomVisibility,
  GameZoneShrinkSpeed,
} from '../../lib/games/types'

type Props = {
  arenas: GameArena[]
  defaultArena: GameArena | null
  initialMode?: GameRoomModeKey
  onClose: () => void
  onCreated: (room: GameRoomDetail) => void
  notify: (msg: string) => void
}

export default function CreateRoomModal({
  arenas,
  defaultArena,
  initialMode = 'classic',
  onClose,
  onCreated,
  notify,
}: Props) {
  const [name, setName] = useState('')
  const [modeKey, setModeKey] = useState<GameRoomModeKey>(initialMode)
  const [visibility, setVisibility] = useState<GameRoomVisibility>('public')
  const [areaMode, setAreaMode] = useState<'saved' | 'anywhere'>(
    defaultArena && defaultArena.id && arenas.length > 0 ? 'saved' : 'anywhere',
  )
  const [arenaId, setArenaId] = useState<string>(defaultArena?.id || arenas[0]?.id || '')
  const [customAreaName, setCustomAreaName] = useState(
    defaultArena && !defaultArena.id ? defaultArena.name : 'My Play Zone',
  )
  const [centerLat, setCenterLat] = useState<number>(defaultArena?.centerLat ?? 18.5204)
  const [centerLng, setCenterLng] = useState<number>(defaultArena?.centerLng ?? 73.8567)
  const [locating, setLocating] = useState(false)

  useEffect(() => {
    if (defaultArena) return
    let active = true
    void checkGpsPermission().then(st => {
      if (!active || st !== 'granted') return
      void getCurrentGpsFix(6000)
        .then(fix => {
          if (!active) return
          setCenterLat(Number(fix.lat.toFixed(6)))
          setCenterLng(Number(fix.lng.toFixed(6)))
        })
        .catch(() => undefined)
    })
    return () => { active = false }
  }, [defaultArena])

  const [radiusM, setRadiusM] = useState<number>(defaultArena?.defaultRadiusM ?? 450)
  const [maxPlayers, setMaxPlayers] = useState<number>(8)
  const [hunterCount, setHunterCount] = useState<number>(2)
  const [durationMin, setDurationMin] = useState<number>(20)
  const [headStartSec, setHeadStartSec] = useState<number>(45)
  const [zoneShrinkSpeed, setZoneShrinkSpeed] = useState<GameZoneShrinkSpeed>('normal')
  const [abilitiesEnabled, setAbilitiesEnabled] = useState<boolean>(true)
  const [locationMode, setLocationMode] = useState<GameLocationMode>('tactical_clues')

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleCapacityChange = (nextMax: number) => {
    setMaxPlayers(nextMax)
    setHunterCount(prev => Math.max(1, Math.min(nextMax - 1, prev || recommendHunterCount(nextMax))))
  }

  const handleSelectPreset = (id: string) => {
    setArenaId(id)
    const found = arenas.find(a => a.id === id)
    if (found) {
      setCenterLat(found.centerLat)
      setCenterLng(found.centerLng)
      setRadiusM(found.defaultRadiusM)
    }
  }

  const useBrowserGps = async () => {
    setLocating(true)
    try {
      const perm = await requestGpsPermission()
      if (perm === 'denied') {
        notify('Location permission denied — allow location in settings or drag the ZONE pin manually.')
        return
      }
      const fix = await getCurrentGpsFix(9000)
      setAreaMode('anywhere')
      setCenterLat(Number(fix.lat.toFixed(6)))
      setCenterLng(Number(fix.lng.toFixed(6)))
      if (!customAreaName.trim() || customAreaName === 'My Current Zone') {
        setCustomAreaName('Live GPS Zone')
      }
      notify('Locked onto your current GPS coordinates.')
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Unable to lock GPS location.')
    } finally {
      setLocating(false)
    }
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const validationErr = validateRoomConfig({
      name,
      radiusM,
      maxPlayers,
      durationMin,
      hunterCount,
      headStartSec,
    })
    if (validationErr) {
      setError(validationErr)
      return
    }
    setBusy(true)
    setError(null)
    try {
      const activeSaved = areaMode === 'saved' ? arenas.find(a => a.id === arenaId) : null
      const room = await db.createGameRoom({
        name: name.trim() || undefined,
        gameKey: 'manhunt',
        modeKey,
        visibility,
        arenaId: activeSaved?.id ?? null,
        customAreaName: activeSaved ? null : customAreaName.trim() || 'Open Play Zone',
        centerLat: activeSaved ? activeSaved.centerLat : centerLat,
        centerLng: activeSaved ? activeSaved.centerLng : centerLng,
        radiusM,
        maxPlayers,
        durationMin,
        hunterCount,
        headStartSec,
        zoneShrinkSpeed,
        abilitiesEnabled,
        locationMode,
      })
      onCreated(room)
    } catch (err) {
      setError(db.friendlyMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="games-modal-backdrop"
      data-no-page-swipe="true"
      role="dialog"
      aria-modal="true"
      aria-labelledby="games-create-title"
      onClick={e => { if (e.target === e.currentTarget && !busy) onClose() }}
    >
      <div className="games-modal-sheet">
        <header className="games-modal-head">
          <div className="games-modal-hero-pin">
            <span className="games-pin-orb" aria-hidden="true"><MapPin size={18} /></span>
            <div>
              <span className="games-eyebrow">NEW MATCH ROOM</span>
              <h2 id="games-create-title">Create Game Room</h2>
            </div>
          </div>
          <button
            type="button"
            className="icon-button games-close-x"
            aria-label="Close create room modal"
            onClick={onClose}
            disabled={busy}
          >
            <X size={18} />
          </button>
        </header>

        <form className="games-form" onSubmit={e => void submit(e)}>
          <label className="games-field">
            <span>Room Name</span>
            <input
              type="text"
              maxLength={48}
              placeholder="e.g. Night Quad Hunt"
              value={name}
              onChange={e => setName(e.target.value)}
            />
          </label>

          <div className="games-grid-two">
            <label className="games-field">
              <span>Game Mode</span>
              <select
                value={modeKey}
                onChange={e => setModeKey(e.target.value as GameRoomModeKey)}
              >
                <option value="classic">Classic Manhunt</option>
                <option value="infection">Infection Mode</option>
              </select>
            </label>

            <div className="games-field">
              <span>Room Privacy</span>
              <div className="games-seg-row">
                {([
                  { k: 'public', label: 'Public', icon: Globe },
                  { k: 'friends', label: 'Friends', icon: Users },
                  { k: 'private', label: 'Private', icon: Lock },
                ] as const).map(opt => {
                  const Icon = opt.icon
                  return (
                    <button
                      key={opt.k}
                      type="button"
                      className={`games-seg-btn ${visibility === opt.k ? 'on' : ''}`}
                      onClick={() => setVisibility(opt.k)}
                    >
                      <Icon size={12} /> {opt.label}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>

          <div className="games-field">
            <div className="games-field-head">
              <span>Play Area Map (Play Anywhere)</span>
              <button
                type="button"
                className="games-inline-link"
                onClick={useBrowserGps}
                disabled={locating}
              >
                <Navigation size={12} /> {locating ? 'Locating…' : 'Snap to My GPS'}
              </button>
            </div>
            {arenas.length > 0 && (
              <div className="games-seg-row">
                <button
                  type="button"
                  className={`games-seg-btn ${areaMode === 'anywhere' ? 'on' : ''}`}
                  onClick={() => setAreaMode('anywhere')}
                >
                  <Compass size={13} /> Play Anywhere
                </button>
                <button
                  type="button"
                  className={`games-seg-btn ${areaMode === 'saved' ? 'on' : ''}`}
                  onClick={() => setAreaMode('saved')}
                >
                  <MapPin size={13} /> Saved Zones ({arenas.length})
                </button>
              </div>
            )}

            {areaMode === 'saved' && arenas.length > 0 ? (
              <select
                value={arenaId}
                onChange={e => handleSelectPreset(e.target.value)}
                aria-label="Select saved play zone"
              >
                {arenas.map(a => (
                  <option key={a.id} value={a.id}>
                    {a.name} ({a.locality} · {a.defaultRadiusM}m)
                  </option>
                ))}
              </select>
            ) : (
              <div className="games-anywhere-inputs">
                <input
                  type="text"
                  maxLength={60}
                  placeholder="Zone name (e.g. Hostel Block & Ground)"
                  value={customAreaName}
                  onChange={e => setCustomAreaName(e.target.value)}
                />
                <div className="games-coord-grid">
                  <label>
                    <small>Lat</small>
                    <input
                      type="number"
                      step="0.0001"
                      value={centerLat}
                      onChange={e => setCenterLat(Number(e.target.value))}
                    />
                  </label>
                  <label>
                    <small>Lng</small>
                    <input
                      type="number"
                      step="0.0001"
                      value={centerLng}
                      onChange={e => setCenterLng(Number(e.target.value))}
                    />
                  </label>
                </div>
              </div>
            )}

            <Suspense fallback={<div className="games-skel games-skel-map" />}>
              <TacticalMap3D
                centerLat={centerLat}
                centerLng={centerLng}
                boundaryRadiusM={radiusM}
                height={200}
                editableCenter
                onCenterChange={(lat, lng) => {
                  setAreaMode('anywhere')
                  setCenterLat(lat)
                  setCenterLng(lng)
                }}
                onMapError={msg => notify(msg)}
              />
            </Suspense>
          </div>

          <div className="games-grid-two">
            <label className="games-field">
              <span>Boundary Radius ({radiusM} m)</span>
              <input
                type="range"
                min={150}
                max={3000}
                step={50}
                value={radiusM}
                onChange={e => setRadiusM(Number(e.target.value))}
              />
            </label>
            <label className="games-field">
              <span>Match Duration ({durationMin} min)</span>
              <input
                type="range"
                min={5}
                max={60}
                step={5}
                value={durationMin}
                onChange={e => setDurationMin(Number(e.target.value))}
              />
            </label>
          </div>

          <div className="games-grid-three">
            <label className="games-field">
              <span>Max Players</span>
              <select
                value={maxPlayers}
                onChange={e => handleCapacityChange(Number(e.target.value))}
              >
                {[4, 6, 8, 10, 12, 16, 20, 30].map(n => (
                  <option key={n} value={n}>{n} players</option>
                ))}
              </select>
            </label>
            <label className="games-field">
              <span>Hunters</span>
              <select
                value={hunterCount}
                onChange={e => setHunterCount(Number(e.target.value))}
              >
                {Array.from({ length: Math.max(1, maxPlayers - 1) }, (_, idx) => idx + 1)
                  .slice(0, 8)
                  .map(n => (
                    <option key={n} value={n}>{n} hunter{n > 1 ? 's' : ''}</option>
                  ))}
              </select>
            </label>
            <label className="games-field">
              <span>Head Start</span>
              <select
                value={headStartSec}
                onChange={e => setHeadStartSec(Number(e.target.value))}
              >
                {[0, 15, 30, 45, 60, 90, 120].map(s => (
                  <option key={s} value={s}>{s}s</option>
                ))}
              </select>
            </label>
          </div>

          <div className="games-grid-two">
            <label className="games-field">
              <span>Zone Shrink Speed</span>
              <select
                value={zoneShrinkSpeed}
                onChange={e => setZoneShrinkSpeed(e.target.value as GameZoneShrinkSpeed)}
              >
                <option value="slow">Slow</option>
                <option value="normal">Normal (Balanced)</option>
                <option value="fast">Fast</option>
                <option value="none">No Shrink</option>
              </select>
            </label>

            <label className="games-field">
              <span>Location &amp; Guidance Mode</span>
              <select
                value={locationMode}
                onChange={e => setLocationMode(e.target.value as GameLocationMode)}
              >
                <option value="tactical_clues">Tactical Clues + Abilities</option>
                <option value="live_turns">Live 3D Turns &amp; Exact Enemy Pins</option>
              </select>
            </label>
          </div>

          <label className="games-switch-row">
            <div>
              <b><Zap size={14} /> Special Abilities</b>
              <small>Radar Pulse, Footprint Scanner, Ghost Mode &amp; Decoys</small>
            </div>
            <input
              type="checkbox"
              checked={abilitiesEnabled}
              onChange={e => setAbilitiesEnabled(e.target.checked)}
            />
          </label>

          <div className="games-safety-note">
            <ShieldCheck size={16} aria-hidden="true" />
            <span>
              Stay in safe pedestrian areas, obey campus &amp; traffic rules, and never enter restricted zones. Every player confirms this before ready-up.
            </span>
          </div>

          {error && <p className="games-form-error" role="alert">{error}</p>}

          <div className="games-modal-actions">
            <button type="button" className="secondary-button" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="primary-button" disabled={busy}>
              <Crosshair size={15} /> {busy ? 'Creating Room…' : 'Create Room'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
