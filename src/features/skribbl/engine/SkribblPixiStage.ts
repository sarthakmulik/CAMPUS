import type { Application, Container, Graphics } from 'pixi.js'
import type { SkBrushTool, SkStroke, SkStrokePoint } from '../types'
import {
  SK_LOGICAL_HEIGHT,
  SK_LOGICAL_WIDTH,
  SK_MAX_STROKE_POINTS,
  SK_MAX_STROKES_PER_TURN,
  clampStrokeWidth,
  normalizedToLogicalPoint,
  sanitizeStrokeColor,
} from '../utils/skDrawProtocol'

type PixiModule = typeof import('pixi.js')

export type SkribblStageCallbacks = {
  onContextLostChange?: (lost: boolean) => void
}

function hexColorToNumber(hex: string): number {
  const clean = hex.replace('#', '')
  const parsed = Number.parseInt(clean, 16)
  return Number.isFinite(parsed) ? parsed : 0x111827
}

function drawStrokeOntoGraphics(g: Graphics, stroke: SkStroke): void {
  g.clear()
  const pts = stroke.points
  if (pts.length === 0) return

  const colorNum = hexColorToNumber(sanitizeStrokeColor(stroke.color, stroke.tool))
  const baseWidth = clampStrokeWidth(stroke.width)
  // Compute mild average pressure boost per stroke without jagged polygon seams
  let pSum = 0
  let pCount = 0
  for (const pt of pts) {
    if (typeof pt.p === 'number' && Number.isFinite(pt.p)) {
      pSum += pt.p
      pCount += 1
    }
  }
  const pressureScale = pCount > 0 ? pSum / pCount : 1
  const effectiveWidth = Math.max(2, Math.min(40, baseWidth * pressureScale))

  const p0 = normalizedToLogicalPoint(pts[0])
  if (pts.length === 1) {
    g.circle(p0.x, p0.y, effectiveWidth * 0.5).fill({ color: colorNum })
    return
  }

  g.moveTo(p0.x, p0.y)
  if (pts.length === 2) {
    const p1 = normalizedToLogicalPoint(pts[1])
    g.lineTo(p1.x, p1.y)
  } else {
    for (let i = 1; i < pts.length - 1; i++) {
      const cur = normalizedToLogicalPoint(pts[i])
      const next = normalizedToLogicalPoint(pts[i + 1])
      const midX = (cur.x + next.x) * 0.5
      const midY = (cur.y + next.y) * 0.5
      g.quadraticCurveTo(cur.x, cur.y, midX, midY)
    }
    const last = normalizedToLogicalPoint(pts[pts.length - 1])
    g.lineTo(last.x, last.y)
  }

  g.stroke({
    width: effectiveWidth,
    color: colorNum,
    cap: 'round',
    join: 'round',
  })
}

/**
 * Imperative, lazy-loaded PixiJS 8 drawing engine.
 * Owns vector stroke storage, Graphics scene nodes, throttled RAF renders,
 * device-pixel sizing without distortion, WebGL context-loss recovery, and
 * full GPU disposal on unmount.
 */
export class SkribblPixiStage {
  private pixi: PixiModule | null = null
  private app: Application | null = null
  private strokesLayer: Container | null = null
  private fallbackCtx: CanvasRenderingContext2D | null = null
  private resolution = 1
  private strokes: SkStroke[] = []
  private graphicsMap = new Map<string, Graphics>()
  private rafRenderId = 0
  private destroyed = false
  private contextLost = false
  private width = 640
  private height = 480
  private canvasEl: HTMLCanvasElement | null = null

  constructor(private readonly callbacks: SkribblStageCallbacks = {}) {}

  private onContextLost = (e: Event) => {
    e.preventDefault()
    this.contextLost = true
    this.callbacks.onContextLostChange?.(true)
  }

  private onContextRestored = () => {
    this.contextLost = false
    this.callbacks.onContextLostChange?.(false)
    this.rebuildAllStrokeNodes()
    this.scheduleRender()
  }

  async init(
    canvas: HTMLCanvasElement,
    width: number,
    height: number,
    reducedMotion: boolean,
  ): Promise<void> {
    if (this.destroyed) return
    this.canvasEl = canvas
    this.width = Math.max(240, Math.round(width))
    this.height = Math.max(180, Math.round(height))

    const dprCap = reducedMotion ? 1.25 : 2
    const resolution =
      typeof window !== 'undefined'
        ? Math.min(window.devicePixelRatio || 1, dprCap)
        : 1
    this.resolution = resolution

    try {
      const pixi = await import('pixi.js')
      if (this.destroyed) return
      this.pixi = pixi

      const app = new pixi.Application()
      await app.init({
        canvas,
        width: this.width,
        height: this.height,
        backgroundColor: 0xffffff,
        antialias: !reducedMotion,
        resolution,
        autoDensity: true,
        preference: 'webgl',
        autoStart: false,
        preserveDrawingBuffer: false,
      })

      if (this.destroyed) {
        app.destroy(
          { removeView: false },
          { children: true, texture: true, textureSource: true, context: true },
        )
        return
      }

      this.app = app
      const layer = new pixi.Container()
      this.strokesLayer = layer
      app.stage.addChild(layer)
      this.applyStageScale()

      canvas.addEventListener('webglcontextlost', this.onContextLost, false)
      canvas.addEventListener('webglcontextrestored', this.onContextRestored, false)

      this.rebuildAllStrokeNodes()
      app.render()
    } catch {
      if (this.destroyed) return
      // Graceful Canvas2D fallback when WebGL is disabled/blacklisted on constrained WebViews
      this.pixi = null
      this.app = null
      this.fallbackCtx = canvas.getContext('2d')
      this.syncFallbackDimensions()
      this.renderFrameNow()
    }
  }

  isUsingFallbackRenderer(): boolean {
    return Boolean(this.fallbackCtx && !this.app)
  }

  private syncFallbackDimensions(): void {
    if (!this.canvasEl || !this.fallbackCtx) return
    this.canvasEl.width = Math.max(1, Math.round(this.width * this.resolution))
    this.canvasEl.height = Math.max(1, Math.round(this.height * this.resolution))
  }

  private renderFallback2d(): void {
    const ctx = this.fallbackCtx
    if (!ctx) return
    const scaleX = (this.width * this.resolution) / SK_LOGICAL_WIDTH
    const scaleY = (this.height * this.resolution) / SK_LOGICAL_HEIGHT

    ctx.save()
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height)
    ctx.scale(scaleX, scaleY)
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'

    for (const stroke of this.strokes) {
      const pts = stroke.points
      if (pts.length === 0) continue
      const color = sanitizeStrokeColor(stroke.color, stroke.tool)
      const baseWidth = clampStrokeWidth(stroke.width)
      let pSum = 0
      let pCnt = 0
      for (const pt of pts) {
        if (typeof pt.p === 'number' && Number.isFinite(pt.p)) {
          pSum += pt.p
          pCnt += 1
        }
      }
      const effectiveWidth = Math.max(2, Math.min(40, baseWidth * (pCnt > 0 ? pSum / pCnt : 1)))

      const p0 = normalizedToLogicalPoint(pts[0])
      if (pts.length === 1) {
        ctx.fillStyle = color
        ctx.beginPath()
        ctx.arc(p0.x, p0.y, effectiveWidth * 0.5, 0, Math.PI * 2)
        ctx.fill()
        continue
      }

      ctx.strokeStyle = color
      ctx.lineWidth = effectiveWidth
      ctx.beginPath()
      ctx.moveTo(p0.x, p0.y)
      if (pts.length === 2) {
        const p1 = normalizedToLogicalPoint(pts[1])
        ctx.lineTo(p1.x, p1.y)
      } else {
        for (let i = 1; i < pts.length - 1; i++) {
          const cur = normalizedToLogicalPoint(pts[i])
          const next = normalizedToLogicalPoint(pts[i + 1])
          ctx.quadraticCurveTo(cur.x, cur.y, (cur.x + next.x) * 0.5, (cur.y + next.y) * 0.5)
        }
        const last = normalizedToLogicalPoint(pts[pts.length - 1])
        ctx.lineTo(last.x, last.y)
      }
      ctx.stroke()
    }
    ctx.restore()
  }

  private renderFrameNow(): void {
    if (this.destroyed || this.contextLost) return
    if (this.app) {
      this.app.render()
    } else if (this.fallbackCtx) {
      this.renderFallback2d()
    }
  }

  private applyStageScale(): void {
    if (!this.strokesLayer) return
    this.strokesLayer.scale.set(
      this.width / SK_LOGICAL_WIDTH,
      this.height / SK_LOGICAL_HEIGHT,
    )
  }

  resize(width: number, height: number): void {
    if (this.destroyed) return
    const nextW = Math.max(240, Math.round(width))
    const nextH = Math.max(180, Math.round(height))
    if (nextW === this.width && nextH === this.height) return
    this.width = nextW
    this.height = nextH
    if (this.app) {
      this.app.renderer.resize(nextW, nextH)
      this.applyStageScale()
      this.scheduleRender()
    } else if (this.fallbackCtx) {
      this.syncFallbackDimensions()
      this.scheduleRender()
    }
  }

  private scheduleRender(): void {
    if (this.destroyed || this.contextLost || (!this.app && !this.fallbackCtx) || this.rafRenderId !== 0) return
    const reqRaf = typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame : null
    if (!reqRaf) {
      this.renderFrameNow()
      return
    }
    this.rafRenderId = reqRaf(() => {
      this.rafRenderId = 0
      this.renderFrameNow()
    })
  }

  private createOrUpdateStrokeNode(stroke: SkStroke): void {
    if (!this.pixi || !this.strokesLayer || this.destroyed) return
    let g = this.graphicsMap.get(stroke.strokeId)
    if (!g) {
      g = new this.pixi.Graphics()
      this.graphicsMap.set(stroke.strokeId, g)
      this.strokesLayer.addChild(g)
    }
    drawStrokeOntoGraphics(g, stroke)
  }

  private rebuildAllStrokeNodes(): void {
    if (!this.strokesLayer || !this.pixi || this.destroyed) return
    for (const g of this.graphicsMap.values()) {
      this.strokesLayer.removeChild(g)
      g.destroy(true)
    }
    this.graphicsMap.clear()
    for (const stroke of this.strokes) {
      this.createOrUpdateStrokeNode(stroke)
    }
  }

  appendSegment(opts: {
    strokeId: string
    turnIndex: number
    tool: SkBrushTool
    color: string
    width: number
    points: SkStrokePoint[]
  }): void {
    if (this.destroyed || opts.points.length === 0) return

    let existing = this.strokes.find(s => s.strokeId === opts.strokeId)
    if (!existing) {
      // Bound max stroke entries cleanly for constrained Android RAM
      if (this.strokes.length >= SK_MAX_STROKES_PER_TURN) {
        const evicted = this.strokes.shift()
        if (evicted) {
          const g = this.graphicsMap.get(evicted.strokeId)
          if (g) {
            this.strokesLayer?.removeChild(g)
            g.destroy(true)
            this.graphicsMap.delete(evicted.strokeId)
          }
        }
      }
      existing = {
        strokeId: opts.strokeId,
        turnIndex: opts.turnIndex,
        tool: opts.tool,
        color: sanitizeStrokeColor(opts.color, opts.tool),
        width: clampStrokeWidth(opts.width),
        points: [],
      }
      this.strokes.push(existing)
    }

    const roomLeft = SK_MAX_STROKE_POINTS - existing.points.length
    if (roomLeft > 0) {
      existing.points.push(...opts.points.slice(0, roomLeft))
    }

    this.createOrUpdateStrokeNode(existing)
    this.scheduleRender()
  }

  undo(strokeId?: string): string | null {
    if (this.destroyed || this.strokes.length === 0) return null
    let idx = this.strokes.length - 1
    if (strokeId) {
      const foundIdx = this.strokes.findIndex(s => s.strokeId === strokeId)
      if (foundIdx >= 0) idx = foundIdx
      else return null
    }
    const [removed] = this.strokes.splice(idx, 1)
    if (!removed) return null

    const g = this.graphicsMap.get(removed.strokeId)
    if (g) {
      this.strokesLayer?.removeChild(g)
      g.destroy(true)
      this.graphicsMap.delete(removed.strokeId)
    }
    this.scheduleRender()
    return removed.strokeId
  }

  clear(): void {
    if (this.destroyed) return
    this.strokes = []
    for (const g of this.graphicsMap.values()) {
      this.strokesLayer?.removeChild(g)
      g.destroy(true)
    }
    this.graphicsMap.clear()
    this.scheduleRender()
  }

  replaceAllStrokes(nextStrokes: SkStroke[]): void {
    if (this.destroyed) return
    this.strokes = nextStrokes.slice(0, SK_MAX_STROKES_PER_TURN).map(s => ({
      ...s,
      points: s.points.slice(0, SK_MAX_STROKE_POINTS),
    }))
    this.rebuildAllStrokeNodes()
    this.scheduleRender()
  }

  getStrokesSnapshot(): SkStroke[] {
    return this.strokes.map(s => ({
      ...s,
      points: s.points.map(p => ({ ...p })),
    }))
  }

  getStrokeCount(): number {
    return this.strokes.length
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true

    if (this.rafRenderId !== 0) {
      if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(this.rafRenderId)
      }
      this.rafRenderId = 0
    }

    if (this.canvasEl) {
      this.canvasEl.removeEventListener('webglcontextlost', this.onContextLost, false)
      this.canvasEl.removeEventListener('webglcontextrestored', this.onContextRestored, false)
      this.canvasEl = null
    }

    for (const g of this.graphicsMap.values()) {
      g.destroy(true)
    }
    this.graphicsMap.clear()
    this.strokes = []
    this.strokesLayer = null
    this.fallbackCtx = null

    if (this.app) {
      this.app.destroy(
        { removeView: false },
        {
          children: true,
          texture: true,
          textureSource: true,
          context: true,
        },
      )
      this.app = null
    }
    this.pixi = null
  }
}
