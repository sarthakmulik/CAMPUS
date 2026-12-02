/**
 * Zero-asset procedural Web Audio tactical sound synthesizer for CAMPUS Games.
 * Generates crisp sonar pings, stealth cloaks, countdown ticks, capture stingers,
 * and danger pulses completely offline with zero network dependency.
 */
import type { GameAbilityKey } from './types'

const MUTE_KEY = 'campus:games:sfx_muted'

let audioCtx: AudioContext | null = null
let cachedMuted = readInitialMuted()

function readInitialMuted(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(MUTE_KEY) === '1'
  } catch {
    return false
  }
}

export function isGameSfxMuted(): boolean {
  return cachedMuted
}

export function setGameSfxMuted(muted: boolean): boolean {
  cachedMuted = muted
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(MUTE_KEY, muted ? '1' : '0')
    } catch {
      /* ignore */
    }
  }
  return cachedMuted
}

function getAudioContext(): AudioContext | null {
  if (cachedMuted || typeof window === 'undefined') return null
  const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  if (!audioCtx) {
    audioCtx = new Ctor()
  }
  if (audioCtx.state === 'suspended') {
    void audioCtx.resume().catch(() => undefined)
  }
  return audioCtx
}

function playTone(
  freqStart: number,
  freqEnd: number,
  durationSec: number,
  type: OscillatorType = 'sine',
  gainPeak = 0.14,
  delaySec = 0,
): void {
  const ctx = getAudioContext()
  if (!ctx) return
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
    gain.gain.exponentialRampToValueAtTime(gainPeak, start + Math.min(0.025, durationSec * 0.25))
    gain.gain.exponentialRampToValueAtTime(0.0001, start + durationSec)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start(start)
    osc.stop(start + durationSec + 0.02)
  } catch {
    /* ignore audio policy rejections cleanly */
  }
}

export function playCountdownTick(finalHorn = false): void {
  if (finalHorn) {
    playTone(220, 440, 0.34, 'sawtooth', 0.14, 0)
    playTone(660, 880, 0.28, 'triangle', 0.14, 0.08)
  } else {
    playTone(980, 740, 0.06, 'sine', 0.07, 0)
  }
}

export function playAbilitySfx(key: GameAbilityKey): void {
  switch (key) {
    case 'radar_pulse':
    case 'area_scan':
      playTone(1120, 520, 0.32, 'sine', 0.15, 0)
      playTone(840, 420, 0.24, 'sine', 0.08, 0.16)
      break
    case 'footprint_scanner':
      playTone(540, 1080, 0.18, 'triangle', 0.12, 0)
      playTone(760, 1280, 0.14, 'sine', 0.1, 0.12)
      break
    case 'bounty_target':
      playTone(440, 880, 0.16, 'sawtooth', 0.11, 0)
      playTone(880, 1320, 0.22, 'triangle', 0.12, 0.14)
      break
    case 'ghost_mode':
    case 'smoke_screen':
      playTone(620, 180, 0.34, 'sine', 0.13, 0)
      break
    case 'emergency_escape':
      playTone(320, 1180, 0.24, 'sawtooth', 0.12, 0)
      break
    case 'decoy_signal':
      playTone(740, 980, 0.09, 'square', 0.06, 0)
      playTone(980, 620, 0.14, 'square', 0.06, 0.09)
      break
  }
}

export function playCaptureSfx(): void {
  playTone(523.25, 659.25, 0.12, 'triangle', 0.14, 0)
  playTone(659.25, 783.99, 0.14, 'triangle', 0.14, 0.1)
  playTone(1046.5, 1046.5, 0.26, 'sine', 0.16, 0.2)
}

export function playObjectiveSfx(): void {
  playTone(587.33, 880, 0.14, 'sine', 0.13, 0)
  playTone(1174.66, 1174.66, 0.2, 'triangle', 0.12, 0.11)
}

export function playZoneWarningSfx(): void {
  playTone(330, 260, 0.14, 'sawtooth', 0.07, 0)
  playTone(260, 220, 0.16, 'sawtooth', 0.07, 0.18)
}
