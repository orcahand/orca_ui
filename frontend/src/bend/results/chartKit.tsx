// The components the results charts share: marker shapes and the tooltip.

import { useLayoutEffect, useRef, useState, type ReactNode, type SVGProps } from 'react'
import type { Shape } from './chartMath'

/** A data marker of about equal weight in every shape; `r` is the circle's radius. */
export function Marker({ shape, x, y, r = 4.5, ...rest }: { shape: Shape; x: number; y: number; r?: number } & SVGProps<SVGPathElement>) {
  const s = r * 0.9
  const t = r * 1.25
  const d =
    shape === 'circle'
      ? `M${x - r},${y}a${r},${r} 0 1,0 ${2 * r},0a${r},${r} 0 1,0 ${-2 * r},0Z`
      : shape === 'square'
        ? `M${x - s},${y - s}h${2 * s}v${2 * s}h${-2 * s}Z`
        : shape === 'triangle'
          ? `M${x},${y - t}L${x + t},${y + t * 0.8}L${x - t},${y + t * 0.8}Z`
          : shape === 'down'
            ? `M${x},${y + t}L${x + t},${y - t * 0.8}L${x - t},${y - t * 0.8}Z`
            : shape === 'diamond'
              ? `M${x},${y - t}L${x + t},${y}L${x},${y + t}L${x - t},${y}Z`
              : `M${x - r},${y - r * 0.35}h${r * 0.65}v${-r * 0.65}h${r * 0.7}v${r * 0.65}h${r * 0.65}v${r * 0.7}h${-r * 0.65}v${r * 0.65}h${-r * 0.7}v${-r * 0.65}h${-r * 0.65}Z`
  return <path d={d} {...rest} />
}

const TIP_GAP = 14

/** The floating tooltip, kept inside the window. */
export function TipBox({ x, y, body }: { x: number; y: number; body: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: x + TIP_GAP, top: y + TIP_GAP })
  useLayoutEffect(() => {
    const box = ref.current?.getBoundingClientRect()
    if (!box) return
    const fits = (at: number, size: number, room: number) => at + TIP_GAP + size <= room - 8
    setPos({
      left: fits(x, box.width, window.innerWidth) ? x + TIP_GAP : Math.max(8, x - TIP_GAP - box.width),
      top: fits(y, box.height, window.innerHeight) ? y + TIP_GAP : Math.max(8, y - TIP_GAP - box.height),
    })
  }, [x, y, body])
  return (
    <div ref={ref} className="bend-tip" role="tooltip" style={pos}>
      {body}
    </div>
  )
}

/** A row of a tooltip: the value leads, the label follows. */
export function TipRow({ label, children, tone }: { label: string; children: ReactNode; tone?: 'warn' }) {
  return (
    <div className={`bend-tip-row ${tone ?? ''}`}>
      <b>{children}</b>
      <span>{label}</span>
    </div>
  )
}
