import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, CheckCircle2, Eraser, Pen, RotateCcw, SkipForward, Trash2, Undo2 } from 'lucide-react'
import { onAppPause, onAppResume } from '../../../platform/lifecycle'
import type { SkBrushTool } from '../types'
import {
  SK_BRUSH_WIDTHS,
  SK_PALETTE,
  SK_PRACTICE_WORDS,
} from '../utils/skDrawProtocol'
import SkribblCanvas, { type SkribblCanvasHandle } from './SkribblCanvas'
import { playSkRoundCompleteSfx, playSkRoundCountdownSfx } from '../audio/skSoundEngine'

type Props = {
  userId: string
  reducedMotion: boolean
  onBack: () => void
}

const PRACTICE_STREAK_KEY = 'campus:skribbl:practice_best_streak'

function readBestStreak(): number {
  if (typeof window === 'undefined') return 0
  try {
    return Number.parseInt(window.localStorage.getItem(PRACTICE_STREAK_KEY) || '0', 10) || 0
  } catch {
    return 0
  }
}

export default function SkribblPractice({ userId, reducedMotion, onBack }: Props) {
  const [promptIdx, setPromptIdx] = useState(0)
  const [turnIndex, setTurnIndex] = useState(1)
  const [secondsLeft, setSecondsLeft] = useState(60)
  const [sketchedCount, setSketchedCount] = useState(0)
  const [bestCount, setBestCount] = useState(readBestStreak)
  const [tool, setTool] = useState<SkBrushTool>('pen')
  const [color, setColor] = useState<string>(SK_PALETTE[0])
  const [brushWidth, setBrushWidth] = useState<number>(SK_BRUSH_WIDTHS[1])
  const [strokeCount, setStrokeCount] = useState(0)
  const [confirmClear, setConfirmClear] = useState(false)

  const canvasHandleRef = useRef<SkribblCanvasHandle | null>(null)
  const currentPrompt = SK_PRACTICE_WORDS[promptIdx % SK_PRACTICE_WORDS.length]

  useEffect(() => {
    playSkRoundCountdownSfx()
  }, [turnIndex])

  useEffect(() => {
    let paused = false
    let timerId: number | null = window.setInterval(() => {
      if (!paused) {
        setSecondsLeft(prev => (prev > 0 ? prev - 1 : 0))
      }
    }, 1000)
    const unsubPause = onAppPause(() => {
      paused = true
      if (timerId !== null) {
        window.clearInterval(timerId)
        timerId = null
      }
    })
    const unsubResume = onAppResume(() => {
      paused = false
      if (timerId === null) {
        timerId = window.setInterval(() => {
          setSecondsLeft(prev => (prev > 0 ? prev - 1 : 0))
        }, 1000)
      }
    })
    return () => {
      unsubPause()
      unsubResume()
      if (timerId !== null) window.clearInterval(timerId)
    }
  }, [])

  const advancePrompt = (completed: boolean) => {
    setConfirmClear(false)
    if (completed) {
      playSkRoundCompleteSfx(true)
      const next = sketchedCount + 1
      setSketchedCount(next)
      if (next > bestCount) {
        setBestCount(next)
        try {
          window.localStorage.setItem(PRACTICE_STREAK_KEY, String(next))
        } catch {
          /* ignore */
        }
      }
    }
    setPromptIdx(i => (i + 1) % SK_PRACTICE_WORDS.length)
    setTurnIndex(t => t + 1)
    setSecondsLeft(60)
  }

  return (
    <div className="sk-practice-wrap">
      <div className="sk-arena-topbar">
        <button type="button" className="games-back-pill" onClick={onBack}>
          <ArrowLeft size={14} /> Hub
        </button>
        <div className="sk-word-banner artist">
          <small>SOLO PRACTICE · {currentPrompt.category.toUpperCase()}</small>
          <strong>{currentPrompt.word.toUpperCase()}</strong>
        </div>
        <div className={`sk-timer-pill ${secondsLeft <= 10 ? 'urgent' : ''}`}>
          <span>{secondsLeft}s</span>
        </div>
      </div>

      <div className="sk-practice-meta">
        <span>Sketched: <b>{sketchedCount}</b> · Best streak: <b>{bestCount}</b></span>
        <span className="games-muted-pill">Offline practice · Online matches award CAMPUS XP</span>
      </div>

      <SkribblCanvas
        ref={canvasHandleRef}
        turnIndex={turnIndex}
        userId={userId}
        canDraw
        tool={tool}
        color={color}
        brushWidth={brushWidth}
        reducedMotion={reducedMotion}
        onStrokeCountChange={setStrokeCount}
      />

      <div className="games-card sk-toolbar">
        <div className="sk-palette-row" role="group" aria-label="Color palette">
          {SK_PALETTE.map(c => (
            <button
              key={c}
              type="button"
              aria-label={`Color ${c}`}
              className={`sk-swatch ${tool === 'pen' && color === c ? 'on' : ''}`}
              style={{ backgroundColor: c }}
              onClick={() => {
                setTool('pen')
                setColor(c)
              }}
            />
          ))}
        </div>

        <div className="sk-tools-row">
          <div className="sk-sizes-row">
            {SK_BRUSH_WIDTHS.map(w => (
              <button
                key={w}
                type="button"
                aria-label={`Brush size ${w}`}
                className={`sk-size-btn ${brushWidth === w ? 'on' : ''}`}
                onClick={() => setBrushWidth(w)}
              >
                <span style={{ width: Math.max(6, Math.min(20, w * 0.8)), height: Math.max(6, Math.min(20, w * 0.8)) }} />
              </button>
            ))}
          </div>

          <div className="sk-tool-actions">
            <button
              type="button"
              className={`sk-tool-btn ${tool === 'pen' ? 'on' : ''}`}
              onClick={() => setTool('pen')}
              title="Pen"
            >
              <Pen size={15} />
            </button>
            <button
              type="button"
              className={`sk-tool-btn ${tool === 'eraser' ? 'on' : ''}`}
              onClick={() => setTool('eraser')}
              title="Eraser"
            >
              <Eraser size={15} />
            </button>
            <button
              type="button"
              className="sk-tool-btn"
              disabled={strokeCount === 0}
              onClick={() => canvasHandleRef.current?.undoLocal()}
              title="Undo last stroke"
            >
              <Undo2 size={15} />
            </button>
            {!confirmClear ? (
              <button
                type="button"
                className="sk-tool-btn"
                disabled={strokeCount === 0}
                onClick={() => setConfirmClear(true)}
                title="Clear canvas"
              >
                <Trash2 size={15} />
              </button>
            ) : (
              <button
                type="button"
                className="sk-tool-btn danger"
                onClick={() => {
                  canvasHandleRef.current?.clearLocal()
                  setConfirmClear(false)
                }}
              >
                Clear?
              </button>
            )}
          </div>
        </div>

        <div className="sk-practice-footer">
          <button type="button" className="games-cta-secondary games-small-btn" onClick={() => advancePrompt(false)}>
            <SkipForward size={14} /> Skip Prompt
          </button>
          <button type="button" className="games-cta-primary games-small-btn" onClick={() => advancePrompt(true)}>
            {secondsLeft === 0 ? <RotateCcw size={14} /> : <CheckCircle2 size={14} />}
            {secondsLeft === 0 ? 'Next Sketch' : 'Done · Next Word'}
          </button>
        </div>
      </div>
    </div>
  )
}
