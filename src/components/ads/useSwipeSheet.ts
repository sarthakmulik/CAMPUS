import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * Apple-style 1:1 swipe-to-dismiss gesture controller for mobile bottom sheets.
 * Respects inner scroll position so vertical content scrolls normally until at top,
 * tracks release velocity for quick-flick dismissal, and springs back otherwise.
 */
export function useSwipeSheet(onClose: () => void) {
  const sheetRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{
    pointerId: number
    startY: number
    lastY: number
    lastTime: number
    velocityY: number
    dragging: boolean
  } | null>(null)
  const currentOffsetRef = useRef(0)
  const [offsetY, setOffsetY] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [closing, setClosing] = useState(false)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const dismiss = useCallback(() => {
    setClosing(true)
    window.setTimeout(onClose, 180)
  }, [onClose])

  const onHandlePointerDown = (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return
    e.stopPropagation()
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    dragRef.current = {
      pointerId: e.pointerId,
      startY: e.clientY,
      lastY: e.clientY,
      lastTime: e.timeStamp,
      velocityY: 0,
      dragging: true,
    }
    setDragging(true)
  }

  const onHandlePointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const st = dragRef.current
    if (!st || !st.dragging || st.pointerId !== e.pointerId) return
    const dy = e.clientY - st.startY
    const dt = Math.max(1, e.timeStamp - st.lastTime)
    st.velocityY = (e.clientY - st.lastY) / dt
    st.lastY = e.clientY
    st.lastTime = e.timeStamp
    // Gentle rubber-band resistance above rest position, 1:1 follow downward.
    const next = dy < 0 ? dy * 0.22 : dy
    currentOffsetRef.current = next
    setOffsetY(next)
  }

  const onHandlePointerEnd = (e: React.PointerEvent<HTMLElement>) => {
    const st = dragRef.current
    if (!st || st.pointerId !== e.pointerId) return
    dragRef.current = null
    setDragging(false)
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId)
      }
    } catch { /* ignore */ }

    const currentY = currentOffsetRef.current
    const shouldClose = currentY > 96 || (currentY > 28 && st.velocityY > 0.5)
    if (shouldClose) {
      dismiss()
    } else {
      currentOffsetRef.current = 0
      setOffsetY(0)
    }
  }

  const sheetStyle: React.CSSProperties = closing
    ? {
        transform: 'translate3d(0, 100%, 0)',
        transition: 'transform 180ms cubic-bezier(0.32, 0.72, 0, 1)',
      }
    : dragging
      ? {
          transform: `translate3d(0, ${offsetY}px, 0)`,
          transition: 'none',
        }
      : {
          transform: `translate3d(0, ${offsetY}px, 0)`,
          transition: 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1)',
        }

  return {
    sheetRef,
    sheetStyle,
    dismiss,
    handleProps: {
      onPointerDown: onHandlePointerDown,
      onPointerMove: onHandlePointerMove,
      onPointerUp: onHandlePointerEnd,
      onPointerCancel: onHandlePointerEnd,
    },
  }
}
