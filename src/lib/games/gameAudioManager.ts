/**
 * Shared GameAudioManager for CAMPUS Games.
 * Consolidates Web Audio synthesis onto a single AudioContext, unifies mute
 * persistence (`campus:games:sfx_muted`), suspends audio cleanly on app pause,
 * safely resumes on app resume within browser autoplay constraints, and
 * releases listeners/context cleanly on dispose.
 */
import { onAppPause, onAppResume } from '../../platform/lifecycle'

export const GAME_SFX_MUTE_KEY = 'campus:games:sfx_muted'

export type AudioContextLike = {
  readonly state: AudioContextState
  readonly currentTime: number
  readonly destination: AudioDestinationNode
  resume: () => Promise<void>
  suspend: () => Promise<void>
  close: () => Promise<void>
  createOscillator: () => OscillatorNode
  createGain: () => GainNode
}

export type GameAudioToneOptions = {
  freqStart: number
  freqEnd: number
  durationSec: number
  type?: OscillatorType
  gainPeak?: number
  delaySec?: number
  attackCapSec?: number
}

export type GameAudioManagerDeps = {
  createContext?: () => AudioContextLike | null
  readMuted?: () => boolean
  writeMuted?: (muted: boolean) => void
  onPause?: (cb: () => void) => () => void
  onResume?: (cb: () => void) => () => void
  registerGestureUnlock?: (onGesture: () => void) => () => void
}

function defaultReadMuted(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(GAME_SFX_MUTE_KEY) === '1'
  } catch {
    return false
  }
}

function defaultWriteMuted(muted: boolean): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(GAME_SFX_MUTE_KEY, muted ? '1' : '0')
  } catch {
    /* ignore storage write failures in private/restricted webviews */
  }
}

function defaultCreateContext(): AudioContextLike | null {
  if (typeof window === 'undefined') return null
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  try {
    return new Ctor()
  } catch {
    return null
  }
}

function defaultRegisterGestureUnlock(onGesture: () => void): () => void {
  if (typeof document === 'undefined') return () => {}
  const handler = () => onGesture()
  const opts: AddEventListenerOptions = { passive: true, capture: true }
  document.addEventListener('pointerdown', handler, opts)
  document.addEventListener('keydown', handler, opts)
  return () => {
    document.removeEventListener('pointerdown', handler, opts)
    document.removeEventListener('keydown', handler, opts)
  }
}

export class GameAudioManager {
  private ctx: AudioContextLike | null = null
  private muted: boolean
  private pausedByLifecycle = false
  private wasRunningBeforePause = false
  private hasUserGesture = false
  private lifecycleAttached = false
  private unsubPause: (() => void) | null = null
  private unsubResume: (() => void) | null = null
  private unsubGesture: (() => void) | null = null
  private readonly deps: Required<GameAudioManagerDeps>

  constructor(deps: GameAudioManagerDeps = {}) {
    this.deps = {
      createContext: deps.createContext ?? defaultCreateContext,
      readMuted: deps.readMuted ?? defaultReadMuted,
      writeMuted: deps.writeMuted ?? defaultWriteMuted,
      onPause: deps.onPause ?? onAppPause,
      onResume: deps.onResume ?? onAppResume,
      registerGestureUnlock: deps.registerGestureUnlock ?? defaultRegisterGestureUnlock,
    }
    this.muted = this.deps.readMuted()
  }

  private ensureLifecycleHooks(): void {
    if (this.lifecycleAttached) return
    this.lifecycleAttached = true
    this.unsubPause = this.deps.onPause(() => this.handleAppPause())
    this.unsubResume = this.deps.onResume(() => this.handleAppResume())
    this.unsubGesture = this.deps.registerGestureUnlock(() => this.handleUserGesture())
  }

  private handleUserGesture(): void {
    this.hasUserGesture = true
    if (this.ctx && !this.muted && !this.pausedByLifecycle && this.ctx.state === 'suspended') {
      void Promise.resolve(this.ctx.resume()).catch(() => undefined)
    }
  }

  private handleAppPause(): void {
    this.pausedByLifecycle = true
    if (!this.ctx) return
    this.wasRunningBeforePause = this.ctx.state === 'running'
    if (this.ctx.state === 'running') {
      void Promise.resolve(this.ctx.suspend()).catch(() => undefined)
    }
  }

  private handleAppResume(): void {
    this.pausedByLifecycle = false
    if (!this.ctx || this.muted) return
    // Respect browser/WebView autoplay restrictions: only resume automatically if
    // the context had previously unlocked via user interaction and was running.
    if (this.ctx.state === 'suspended' && (this.wasRunningBeforePause || this.hasUserGesture)) {
      void Promise.resolve(this.ctx.resume()).catch(() => undefined)
    }
    this.wasRunningBeforePause = false
  }

  isMuted(): boolean {
    return this.muted
  }

  setMuted(muted: boolean): boolean {
    this.muted = Boolean(muted)
    this.deps.writeMuted(this.muted)
    if (this.muted && this.ctx && this.ctx.state === 'running') {
      void Promise.resolve(this.ctx.suspend()).catch(() => undefined)
    } else if (!this.muted && !this.pausedByLifecycle && this.ctx && this.ctx.state === 'suspended' && this.hasUserGesture) {
      void Promise.resolve(this.ctx.resume()).catch(() => undefined)
    }
    return this.muted
  }

  getContext(): AudioContextLike | null {
    if (this.muted || this.pausedByLifecycle) return null
    this.ensureLifecycleHooks()
    if (!this.ctx) {
      this.ctx = this.deps.createContext()
    }
    if (!this.ctx) return null
    if (this.ctx.state === 'running') {
      this.hasUserGesture = true
    } else if (this.ctx.state === 'suspended') {
      void Promise.resolve(this.ctx.resume()).catch(() => undefined)
    }
    return this.ctx
  }

  playTone(opts: GameAudioToneOptions): void {
    const ctx = this.getContext()
    if (!ctx) return
    const {
      freqStart,
      freqEnd,
      durationSec,
      type = 'sine',
      gainPeak = 0.14,
      delaySec = 0,
      attackCapSec = 0.025,
    } = opts
    try {
      const start = ctx.currentTime + delaySec
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = type
      osc.frequency.setValueAtTime(freqStart, start)
      if (freqEnd !== freqStart) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(30, freqEnd), start + durationSec)
      }
      gain.gain.setValueAtTime(0.0001, start)
      gain.gain.exponentialRampToValueAtTime(gainPeak, start + Math.min(attackCapSec, durationSec * 0.25))
      gain.gain.exponentialRampToValueAtTime(0.0001, start + durationSec)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(start)
      osc.stop(start + durationSec + 0.02)
    } catch {
      /* ignore autoplay policy rejections cleanly */
    }
  }

  /** Visible for lifecycle teardown and deterministic tests. */
  getActiveContextForTest(): AudioContextLike | null {
    return this.ctx
  }

  dispose(): void {
    this.unsubPause?.()
    this.unsubPause = null
    this.unsubResume?.()
    this.unsubResume = null
    this.unsubGesture?.()
    this.unsubGesture = null
    this.lifecycleAttached = false
    this.pausedByLifecycle = false
    this.wasRunningBeforePause = false
    this.hasUserGesture = false
    if (this.ctx) {
      const ctxToClose = this.ctx
      this.ctx = null
      if (ctxToClose.state !== 'closed') {
        void Promise.resolve(ctxToClose.close()).catch(() => undefined)
      }
    }
  }
}

export const gameAudioManager = new GameAudioManager()
