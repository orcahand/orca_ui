// The bench as it stands: the moving motor on the left, the pulling motor on
// the right, one tendon loop through two Bowden tubes between their spools.
// It marks where the tension is set and where it is measured, and during a
// run fills in both tensions and the friction between them.

export interface DiagramEnd {
  name: string
  role: string
  // What the operator set at this end, or null where it is measured.
  set: string | null
  // Live tension at this end, N.
  now: number | null
}

const fmtN = (v: number | null) => (v === null || !Number.isFinite(v) ? null : `${v.toFixed(1)} N`)

function EndTag({ x, end, cls, anchor }: { x: number; end: DiagramEnd; cls: string; anchor: 'start' | 'end' }) {
  const now = fmtN(end.now)
  const w = 132
  const bx = anchor === 'start' ? x : x - w
  const tx = bx + w / 2
  return (
    <g className={`diagram-tag ${cls} ${end.set ? 'set' : 'measured'}`}>
      <rect x={bx} y={80} width={w} height={56} rx={3} />
      <text x={tx} y={95} textAnchor="middle" className="diagram-tag-kind">
        {end.set ? 'YOU SET' : 'MEASURED'}
      </text>
      <text x={tx} y={114} textAnchor="middle" className="diagram-tag-value">
        {end.set ?? now ?? '—'}
      </text>
      {end.set && now && (
        <text x={tx} y={129} textAnchor="middle" className="diagram-tag-kind">
          now {now}
        </text>
      )}
    </g>
  )
}

export function LoadDiagram({
  dut,
  load,
  friction,
  idle,
}: {
  dut: DiagramEnd
  load: DiagramEnd
  friction: number | null
  // What the friction is, shown before there is a value.
  idle: string
}) {
  const W = 680
  const lx = 118
  const rx = W - 118
  return (
    <svg className="load-diagram" viewBox={`0 0 ${W} 210`} width="100%" role="img" aria-label="the bench: two motors joined by a tendon loop">
      <path className="diagram-tube" d={`M${lx} 72 C ${lx + 140} 40, ${rx - 140} 40, ${rx} 72`} />
      <path className="diagram-tube" d={`M${lx} 148 C ${lx + 140} 180, ${rx - 140} 180, ${rx} 148`} />
      <path className="diagram-tendon" d={`M${lx} 72 C ${lx + 140} 40, ${rx - 140} 40, ${rx} 72`} />
      <path className="diagram-tendon" d={`M${lx} 148 C ${lx + 140} 180, ${rx - 140} 180, ${rx} 148`} />

      <g className="diagram-motor dut">
        <rect x={20} y={70} width={78} height={80} rx={4} />
        <circle cx={lx} cy={110} r={38} className="diagram-spool" />
        <text x={59} y={58} textAnchor="middle" className="diagram-name">{dut.name}</text>
        <text x={59} y={172} textAnchor="middle" className="diagram-role">{dut.role}</text>
      </g>
      <g className="diagram-motor load">
        <rect x={W - 98} y={70} width={78} height={80} rx={4} />
        <circle cx={rx} cy={110} r={38} className="diagram-spool" />
        <text x={W - 59} y={58} textAnchor="middle" className="diagram-name">{load.name}</text>
        <text x={W - 59} y={172} textAnchor="middle" className="diagram-role">{load.role}</text>
      </g>

      <EndTag x={lx + 46} end={dut} cls="dut" anchor="start" />
      <EndTag x={rx - 46} end={load} cls="load" anchor="end" />

      <text x={W / 2} y={36} textAnchor="middle" className="diagram-tube-label">Bowden tubes</text>
      <text x={W / 2} y={104} textAnchor="middle" className="diagram-friction-kind">FRICTION</text>
      <text x={W / 2} y={122} textAnchor="middle" className="diagram-friction">
        {friction === null ? idle : `${friction.toFixed(2)} N`}
      </text>
    </svg>
  )
}
