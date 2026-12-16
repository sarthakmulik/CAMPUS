import { useEffect, useImperativeHandle, useRef, useState, forwardRef } from 'react'
import { RotateCcw } from 'lucide-react'
import { SkribblPixiStage } from '../engine/SkribblPixiStage'
import type { SkBrushTool, SkDrawBroadcastPacket, SkStroke, SkStrokePoint } from '../types'
import {
  SK_MAX_POINTS_PER_PACKET,
  SK_MAX_STROKE_POINTS,
  mapPointerToNormalized,
} from '../utils/skDrawProtocol'

export type SkribblCanvasHandle = {
  applyRemotePacket: (packet: SkDrawBroadcastPacket) => void
  undoLocal: () => void
  clearLocal: () => void
  resetTurn: (turnIndex: number) => void
  exportStrokes: () => SkStroke[]
}

type Props = {
  turnIndex: number
  turnKey?: string
  userId: string
  canDraw: boolean
  tool: SkBrushTool
  color: string
  brushWidth: number
  reducedMotion: boolean
  onEmitDrawPacket?: (packet: SkDrawBroadcastPacket) => void
  onStrokeCountChange?: (count: number) => void
}

/**
 * Responsive 4:3 PixiJS 8 canvas wrapper.
 * Keeps pointer sampling, batching (~40ms), and WebGL rendering strictly
 * inside imperative refs so high-frequency sketching never triggers React re-renders.
 */
const SkribblCanvas = forwardRef<SkribblCanvasHandle, Props>(function SkribblCanvas(
  {
    turnIndex,
    turnKey,
    userId,
    canDraw,
    tool,
    color,
    brushWidth,
    reducedMotion,
    onEmitDrawPacket,
    onStrokeCountChange,
  },
  ref,
) {
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const stageRef = useRef<SkribblPixiStage | null>(null)
  const [contextLost, setContextLost] = useState(false)
  const [initError, setInitError] = useState<string | null>(null)

  const toolRef = useRef(tool)
  toolRef.current = tool
  const colorRef = useRef(color)
  colorRef.current = color
  const widthRef = useRef(brushWidth)
  widthRef.current = brushWidth
  const canDrawRef = useRef(canDraw)
  canDrawRef.current = canDraw
  const turnRef = useRef(turnIndex)
  turnRef.current = turnIndex
  const userIdRef = useRef(userId)
  userIdRef.current = userId
  const emitRef = useRef(onEmitDrawPacket)
  emitRef.current = onEmitDrawPacket
  const countCbRef = useRef(onStrokeCountChange)
  countCbRef.current = onStrokeCountChange

  const seqRef = useRef(0)
  const seenRemoteKeysRef = useRef<Set<string>>(new Set())
  const activeStrokeRef = useRef<{
    pointerId: number
    strokeId: string
    pointCount: number
    pendingBatch: SkStrokePoint[]
    batchTimer: number | null
  } | null>(null)

  const flushBatch = () => {
    const active = activeStrokeRef.current
    if (!active) return
    if (active.batchTimer !== null) {
      window.clearTimeout(active.batchTimer)
      active.batchTimer = null
    }
    if (active.pendingBatch.length === 0) return

    while (active.pendingBatch.length > 0) {
      const chunk = active.pendingBatch.splice(0, SK_MAX_POINTS_PER_PACKET)
      emitRef.current?.({
        type: 'stroke_segment',
        senderId: userIdRef.current,
        turnIndex: turnRef.current,
        seq: ++seqRef.current,
        strokeId: active.strokeId,
        tool: toolRef.current,
        color: colorRef.current,
        width: widthRef.current,
        points: chunk,
      })
    }
  }

  useImperativeHandle(
    ref,
    () => ({
      applyRemotePacket(packet) {
        const stage = stageRef.current
        if (!stage || packet.turnIndex !== turnRef.current) return
        if (packet.type === 'stroke_segment') {
          const dedupKey = `${packet.senderId}:${packet.turnIndex}:${packet.strokeId}:${packet.seq}`
          if (packet.seq > 0 && seenRemoteKeysRef.current.has(dedupKey)) return
          if (packet.seq > 0) {
            if (seenRemoteKeysRef.current.size > 2000) seenRemoteKeysRef.current.clear()
            seenRemoteKeysRef.current.add(dedupKey)
          }
          stage.appendSegment({
            strokeId: packet.strokeId,
            turnIndex: packet.turnIndex,
            tool: packet.tool,
            color: packet.color,
            width: packet.width,
            points: packet.points,
          })
        } else if (packet.type === 'undo') {
          stage.undo(packet.strokeId)
        } else if (packet.type === 'clear') {
          stage.clear()
        } else if (packet.type === 'canvas_sync') {
          stage.replaceAllStrokes(packet.strokes)
        }
        countCbRef.current?.(stage.getStrokeCount())
      },
      undoLocal() {
        const stage = stageRef.current
        if (!stage) return
        const removedId = stage.undo()
        if (removedId) {
          countCbRef.current?.(stage.getStrokeCount())
          emitRef.current?.({
            type: 'undo',
            senderId: userIdRef.current,
            turnIndex: turnRef.current,
            seq: ++seqRef.current,
            strokeId: removedId,
          })
        }
      },
      clearLocal() {
        const stage = stageRef.current
        if (!stage) return
        stage.clear()
        countCbRef.current?.(0)
        emitRef.current?.({
          type: 'clear',
          senderId: userIdRef.current,
          turnIndex: turnRef.current,
          seq: ++seqRef.current,
        })
      },
      resetTurn() {
        activeStrokeRef.current = null
        stageRef.current?.clear()
        countCbRef.current?.(0)
      },
      exportStrokes() {
        return stageRef.current?.getStrokesSnapshot() ?? []
      },
    }),
    [],
  )

  // Lifecycle-managed PixiJS 8 Application + ResizeObserver
  useEffect(() => {
    const wrap = wrapRef.current
    const canvas = canvasRef.current
    if (!wrap || !canvas) return

    let disposed = false
    const stage = new SkribblPixiStage({
      onContextLostChange: lost => {
        if (!disposed) setContextLost(lost)
      },
    })
    stageRef.current = stage

    const rect = wrap.getBoundingClientRect()
    const initW = rect.width > 0 ? rect.width : 640
    const initH = rect.height > 0 ? rect.height : Math.round((initW * 3) / 4)

    void stage.init(canvas, initW, initH, reducedMotion).catch(err => {
      if (!disposed) {
        setInitError(err instanceof Error ? err.message : 'Unable to initialize drawing surface.')
      }
    })

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(entries => {
        if (disposed) return
        const entry = entries[0]
        if (!entry) return
        const { width, height } = entry.contentRect
        if (width > 0 && height > 0) {
          stage.resize(width, height)
        }
      })
      ro.observe(wrap)
    }

    return () => {
      disposed = true
      if (activeStrokeRef.current?.batchTimer != null) {
        window.clearTimeout(activeStrokeRef.current.batchTimer)
      }
      activeStrokeRef.current = null
      ro?.disconnect()
      stage.destroy()
      if (stageRef.current === stage) stageRef.current = null
    }
  }, [reducedMotion])

  // Clear board cleanly whenever server turn or rematch advances
  const resolvedTurnKey = turnKey ?? String(turnIndex)
  useEffect(() => {
    activeStrokeRef.current = null
    seenRemoteKeysRef.current.clear()
    stageRef.current?.clear()
    countCbRef.current?.(0)
  }, [resolvedTurnKey])

  const startStrokeSegment = (pointerId: number, pt: SkStrokePoint) => {
    const strokeId = `${userIdRef.current.slice(0, 6)}-${turnRef.current}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    activeStrokeRef.current = {
      pointerId,
      strokeId,
      pointCount: 1,
      pendingBatch: [pt],
      batchTimer: window.setTimeout(flushBatch, 38),
    }
    stageRef.current?.appendSegment({
      strokeId,
      turnIndex: turnRef.current,
      tool: toolRef.current,
      color: colorRef.current,
      width: widthRef.current,
      points: [pt],
    })
    countCbRef.current?.(stageRef.current?.getStrokeCount() ?? 1)
  }

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!canDrawRef.current || contextLost || initError) return
    if (e.button !== 0 && e.pointerType === 'mouse') return
    const canvas = canvasRef.current
    if (!canvas) return
    e.preventDefault()

    try {
      canvas.setPointerCapture(e.pointerId)
    } catch {
      /* ignore capture issues in unsupported webviews */
    }

    const pt = mapPointerToNormalized(
      e.clientX,
      e.clientY,
      canvas.getBoundingClientRect(),
      e.pressure > 0 && e.pointerType !== 'mouse' ? 0.65 + e.pressure * 0.7 : undefined,
    )
    if (!pt) return
    startStrokeSegment(e.pointerId, pt)
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const active = activeStrokeRef.current
    if (!active || active.pointerId !== e.pointerId || !canDrawRef.current) return
    const canvas = canvasRef.current
    if (!canvas) return
    e.preventDefault()

    const rect = canvas.getBoundingClientRect()
    const pt = mapPointerToNormalized(
      e.clientX,
      e.clientY,
      rect,
      e.pressure > 0 && e.pointerType !== 'mouse' ? 0.65 + e.pressure * 0.7 : undefined,
    )
    if (!pt) return

    // Chain cleanly into a new stroke segment if a single gesture exceeds per-stroke point cap
    if (active.pointCount >= SK_MAX_STROKE_POINTS - 2) {
      flushBatch()
      startStrokeSegment(e.pointerId, pt)
      return
    }

    active.pointCount += 1
    active.pendingBatch.push(pt)
    stageRef.current?.appendSegment({
      strokeId: active.strokeId,
      turnIndex: turnRef.current,
      tool: toolRef.current,
      color: colorRef.current,
      width: widthRef.current,
      points: [pt],
    })

    if (active.pendingBatch.length >= SK_MAX_POINTS_PER_PACKET) {
      flushBatch()
    } else if (active.batchTimer === null) {
      active.batchTimer = window.setTimeout(flushBatch, 38)
    }
  }

  const finishPointer = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const active = activeStrokeRef.current
    if (!active || active.pointerId !== e.pointerId) return
    const canvas = canvasRef.current
    try {
      if (canvas?.hasPointerCapture(e.pointerId)) {
        canvas.releasePointerCapture(e.pointerId)
      }
    } catch {
      /* ignore */
    }
    flushBatch()
    activeStrokeRef.current = null
  }

  return (
    <div ref={wrapRef} className={`sk-canvas-wrap ${canDraw ? 'can-draw' : 'spectate'}`}>
      <canvas
        ref={canvasRef}
        className="sk-pixi-canvas"
        aria-label={canDraw ? 'Interactive drawing canvas' : 'Live artist drawing canvas'}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishPointer}
        onPointerCancel={finishPointer}
      />
      {(contextLost || initError) && (
        <div className="sk-canvas-overlay" role="status">
          <RotateCcw size={18} />
          <span>{initError ?? 'Restoring graphics surface…'}</span>
        </div>
      )}
    </div>
  )
})

export default SkribblCanvas
