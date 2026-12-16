/**
 * Procedural Web Audio synthesizer tailored for CAMPUS Truth or Dare.
 * Delegates to the shared GameAudioManager (`campus:games:sfx_muted` & single
 * shared AudioContext with pause/resume suspension) while preserving existing APIs.
 */
import { gameAudioManager } from '../../../lib/games/gameAudioManager'
import { isGameSfxMuted, setGameSfxMuted } from '../../../lib/games/soundEngine'

function playTone(
  freqStart: number,
  freqEnd: number,
  durationSec: number,
  type: OscillatorType = 'sine',
  gainPeak = 0.1,
  delaySec = 0,
): void {
  gameAudioManager.playTone({
    freqStart,
    freqEnd,
    durationSec,
    type,
    gainPeak,
    delaySec,
    attackCapSec: 0.02,
  })
}

export { isGameSfxMuted as isTdSfxMuted, setGameSfxMuted as setTdSfxMuted }

export function playBottleWhoosh(): void {
  playTone(180, 520, 0.22, 'triangle', 0.09, 0)
  playTone(340, 210, 0.26, 'sine', 0.06, 0.14)
}

export function playBottleTick(pitchScale = 1): void {
  const base = Math.max(420, Math.min(1250, 760 * pitchScale))
  playTone(base, base * 0.72, 0.038, 'triangle', 0.045, 0)
}

export function playRevealFanfare(): void {
  playTone(523.25, 523.25, 0.12, 'triangle', 0.11, 0)
  playTone(659.25, 659.25, 0.12, 'triangle', 0.11, 0.09)
  playTone(783.99, 783.99, 0.14, 'triangle', 0.12, 0.18)
  playTone(1046.5, 1046.5, 0.28, 'sine', 0.14, 0.27)
}

export function playChoiceSting(choice: 'truth' | 'dare'): void {
  if (choice === 'truth') {
    playTone(698.46, 880, 0.14, 'sine', 0.11, 0)
    playTone(1046.5, 1046.5, 0.18, 'triangle', 0.09, 0.1)
  } else {
    playTone(293.66, 440, 0.14, 'sawtooth', 0.08, 0)
    playTone(587.33, 880, 0.22, 'triangle', 0.11, 0.11)
  }
}

export function playRoundCompleteSfx(skipped: boolean): void {
  if (skipped) {
    playTone(440, 311.13, 0.18, 'triangle', 0.08, 0)
    return
  }
  playTone(587.33, 783.99, 0.14, 'triangle', 0.12, 0)
  playTone(987.77, 1174.66, 0.24, 'sine', 0.13, 0.11)
}
