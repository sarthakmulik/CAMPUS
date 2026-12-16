/**
 * Procedural Web Audio synthesizer for Imposter: Campus Edition.
 * Reuses shared CAMPUS `gameAudioManager` so mute state, autoplay unlock,
 * and background pause stay synchronized across all CAMPUS games.
 */
import { gameAudioManager } from '../../../lib/games/gameAudioManager'
import { isGameSfxMuted, setGameSfxMuted } from '../../../lib/games/soundEngine'

export { isGameSfxMuted as isImpSfxMuted, setGameSfxMuted as setImpSfxMuted }

export function playImpRoleRevealSfx(isImposter: boolean): void {
  if (isImposter) {
    gameAudioManager.playTone({ freqStart: 196, freqEnd: 146.83, durationSec: 0.28, type: 'sawtooth', gainPeak: 0.11, delaySec: 0 })
    gameAudioManager.playTone({ freqStart: 277.18, freqEnd: 185, durationSec: 0.3, type: 'triangle', gainPeak: 0.12, delaySec: 0.14 })
  } else {
    gameAudioManager.playTone({ freqStart: 440, freqEnd: 659.25, durationSec: 0.2, type: 'triangle', gainPeak: 0.11, delaySec: 0 })
    gameAudioManager.playTone({ freqStart: 880, freqEnd: 880, durationSec: 0.22, type: 'sine', gainPeak: 0.12, delaySec: 0.12 })
  }
}

export function playImpPhaseShiftSfx(): void {
  gameAudioManager.playTone({ freqStart: 587.33, freqEnd: 783.99, durationSec: 0.12, type: 'sine', gainPeak: 0.08, delaySec: 0 })
}

export function playImpClueSendSfx(): void {
  gameAudioManager.playTone({ freqStart: 523.25, freqEnd: 698.46, durationSec: 0.09, type: 'triangle', gainPeak: 0.08, delaySec: 0 })
}

export function playImpTickSfx(): void {
  gameAudioManager.playTone({ freqStart: 880, freqEnd: 840, durationSec: 0.045, type: 'sine', gainPeak: 0.06, delaySec: 0 })
}

export function playImpVoteCastSfx(): void {
  gameAudioManager.playTone({ freqStart: 660, freqEnd: 520, durationSec: 0.07, type: 'triangle', gainPeak: 0.09, delaySec: 0 })
}

export function playImpEliminationSfx(wasImposter: boolean): void {
  if (wasImposter) {
    gameAudioManager.playTone({ freqStart: 440, freqEnd: 880, durationSec: 0.24, type: 'triangle', gainPeak: 0.13, delaySec: 0 })
  } else {
    gameAudioManager.playTone({ freqStart: 311.13, freqEnd: 185, durationSec: 0.3, type: 'sawtooth', gainPeak: 0.1, delaySec: 0 })
  }
}

export function playImpVictorySfx(won: boolean): void {
  if (won) {
    gameAudioManager.playTone({ freqStart: 523.25, freqEnd: 523.25, durationSec: 0.11, type: 'triangle', gainPeak: 0.12, delaySec: 0 })
    gameAudioManager.playTone({ freqStart: 659.25, freqEnd: 659.25, durationSec: 0.11, type: 'triangle', gainPeak: 0.12, delaySec: 0.09 })
    gameAudioManager.playTone({ freqStart: 783.99, freqEnd: 1046.5, durationSec: 0.3, type: 'sine', gainPeak: 0.15, delaySec: 0.18 })
  } else {
    gameAudioManager.playTone({ freqStart: 392, freqEnd: 293.66, durationSec: 0.2, type: 'triangle', gainPeak: 0.1, delaySec: 0 })
    gameAudioManager.playTone({ freqStart: 293.66, freqEnd: 220, durationSec: 0.32, type: 'sine', gainPeak: 0.11, delaySec: 0.16 })
  }
}
