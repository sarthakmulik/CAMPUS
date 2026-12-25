export interface SpotlightRect {
  top: number
  left: number
  width: number
  height: number
}

export interface SpotlightOverlayProps {
  targetRect: SpotlightRect | null
  padding?: number
}

/**
 * Lightweight GPU-friendly spotlight mask using a clipped cutout box + ring
 * rather than expensive multi-pass blur filters so Moto G72 & mobile WebViews
 * stay at smooth 60fps during transitions.
 */
export function SpotlightOverlay({ targetRect, padding = 8 }: SpotlightOverlayProps) {
  if (!targetRect) {
    return <div className="wn-spotlight-scrim" aria-hidden="true" />
  }

  const vw = typeof window !== 'undefined' ? window.innerWidth : 390
  const vh = typeof window !== 'undefined' ? window.innerHeight : 844

  const left = Math.max(4, targetRect.left - padding)
  const top = Math.max(4, targetRect.top - padding)
  const width = Math.min(vw - left - 4, Math.max(32, targetRect.width + padding * 2))
  const height = Math.min(vh - top - 4, Math.max(32, targetRect.height + padding * 2))

  return (
    <div className="wn-spotlight-layer" aria-hidden="true">
      <div
        className="wn-spotlight-hole"
        style={{
          transform: `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`,
          width: `${Math.round(width)}px`,
          height: `${Math.round(height)}px`,
        }}
      />
    </div>
  )
}
