// Hooks the results charts share: the container's width and one tooltip.

import { createElement, useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { TipBox } from './chartKit'

/** The element's width in px, kept current; charts are drawn 1:1 so text keeps its size. */
export function useWidth<T extends HTMLElement>(fallback = 480) {
  const ref = useRef<T>(null)
  const [width, setWidth] = useState(fallback)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => setWidth(Math.max(220, Math.floor(el.clientWidth)))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return [ref, width] as const
}

interface TipState {
  x: number
  y: number
  body: ReactNode
}

/** One tooltip at viewport coordinates; rendered on the body, clear of any panel's clipping. */
export function useTip() {
  const [tip, setTip] = useState<TipState | null>(null)
  const show = useCallback((x: number, y: number, body: ReactNode) => setTip({ x, y, body }), [])
  const hide = useCallback(() => setTip(null), [])
  return { node: tip ? createPortal(createElement(TipBox, tip), document.body) : null, show, hide }
}
