/**
 * Procedural Web Audio synthesizer for Skribbl Campus.
 * Reuses the shared CAMPUS `gameAudioManager` singleton so all CAMPUS Games
 * share one AudioContext, mute setting (`campus:games:sfx_muted`), and
 * background pause/resume lifecycle.
 */
import { gameAudioManager } from '../../../lib/games/gameAudioManager'
import { isGameSfxMuted, setGameSfxMuted } from '../../../lib/games/soundEngine'

export { isGameSfxMuted as isSkSfxMuted, setGameSfxMuted as setSkSfxMuted }

export function playSkRoundCountdownSfx(): void {
  gameAudioManager.playTone({ freqStart: 523.25, freqEnd: 659.25, durationSec: 0.12, type: 'triangle', gainPeak: 0.11, delaySec: 0, attackCapSec: 0.02 })
  gameAudioManager.playTone({ freqStart: 783.99, freqEnd: 1046.5, durationSec: 0.18, type: 'sine', gainPeak: 0.13, delaySec: 0.1, attackCapSec: 0.02 })
}

export function playSkCorrectGuessSfx(rank = 1): void {
  const boost = rank === 1 ? 1.08 : 1
  gameAudioManager.playTone({ freqStart: 587.33 * boost, freqEnd: 587.33 * boost, durationSec: 0.1, type: 'triangle', gainPeak: 0.13, delaySec: 0, attackCapSec: 0.015 })
  gameAudioManager.playTone({ freqStart: 880 * boost, freqEnd: 1174.66 * boost, durationSec: 0.22, type: 'sine', gainPeak: 0.15, delaySec: 0.08, attackCapSec: 0.02 })
}

export function playSkTimerWarningSfx(): void {
  gameAudioManager.playTone({ freqStart: 880, freqEnd: 740, durationSec: 0.06, type: 'sine', gainPeak: 0.065, delaySec: 0, attackCapSec: 0.015 })
}

export function playSkRoundCompleteSfx(solved: boolean): void {
  if (solved) {
    gameAudioManager.playTone({ freqStart: 523.25, freqEnd: 659.25, durationSec: 0.14, type: 'triangle', gainPeak: 0.12, delaySec: 0, attackCapSec: 0.02 })
    gameAudioManager.playTone({ freqStart: 783.99, freqEnd: 1046.5, durationSec: 0.24, type: 'sine', gainPeak: 0.13, delaySec: 0.11, attackCapSec: 0.02 })
  } else {
    gameAudioManager.playTone({ freqStart: 440, freqEnd: 293.66, durationSec: 0.24, type: 'triangle', gainPeak: 0.09, delaySec: 0, attackCapSec: 0.02 })
  }
}

export function playSkVictorySfx(): void {
  gameAudioManager.playTone({ freqStart: 523.25, freqEnd: 523.25, durationSec: 0.11, type: 'triangle', gainPeak: 0.12, delaySec: 0 })
  gameAudioManager.playTone({ freqStart: 659.25, freqEnd: 659.25, durationSec: 0.11, type: 'triangle', gainPeak: 0.12, delaySec: 0.09 })
  gameAudioManager.playTone({ freqStart: 783.99, freqEnd: 783.99, durationSec: 0.13, type: 'triangle', gainPeak: 0.13, delaySec: 0.18 })
  gameAudioManager.playTone({ freqStart: 1046.5, freqEnd: 1318.5, durationSec: 0.34, type: 'sine', gainPeak: 0.16, delaySec: 0.28 })
}
