// The plate from above at its park, camera A at the top and camera B on the left (its side rail,
// rig +y): how the tower and the hand go on. Seated on the parked plate, side 0 of the tower faces
// camera A and side 1 camera B (sides counter-clockwise from above, rig config); the hand's thumb
// and index side faces camera A.

const PARK = (swap: number) => `${Math.round(swap)}°`;

function Arrow({ id }: { id: string }) {
  return (
    <defs>
      <marker id={id} viewBox="0 0 10 10" refX="5" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
        <path d="M0 0 L10 5 L0 10z" className="rh-fig-accent-fill" />
      </marker>
    </defs>
  );
}

/** The tower on the parked plate: the side marked "0 → camera" toward camera A, side 1 toward B. */
export function TowerFigure({ swap }: { swap: number }) {
  return (
    <div className="rh-plate-fig">
      <svg
        viewBox="-80 -80 160 163"
        role="img"
        aria-label={`Plate from above, parked at ${PARK(swap)}: the tower's side 0 faces camera A, side 1 faces camera B`}
      >
        <Arrow id="rh-arr-tower" />
        <rect x="-16" y="-78" width="32" height="14" className="rh-fig-ink" />
        <text x="0" y="-67.5" textAnchor="middle" className="rh-fig-label-inv">
          CAM A
        </text>
        <rect x="-79" y="-12" width="13" height="36" className="rh-fig-ink rh-fig-dim" />
        <text x="-69" y="6" textAnchor="middle" transform="rotate(-90 -69 6)" className="rh-fig-label-inv">
          CAM B
        </text>
        <circle cy="6" r="56" className="rh-fig-plate" />
        <path d="M0 -16 L0 -58" className="rh-fig-accent-line" markerEnd="url(#rh-arr-tower)" />
        <rect x="-20" y="-14" width="40" height="40" className="rh-fig-tower" />
        <path d="M-20 -14 L20 -14" className="rh-fig-side0" />
        <text x="0" y="-2" textAnchor="middle" className="rh-fig-side-label accent">
          0
        </text>
        <text x="-14" y="9.5" textAnchor="middle" className="rh-fig-side-label">
          1
        </text>
        <text x="0" y="22" textAnchor="middle" className="rh-fig-side-label dim">
          2
        </text>
        <text x="14" y="9.5" textAnchor="middle" className="rh-fig-side-label dim">
          3
        </text>
        <text x="0" y="78" textAnchor="middle" className="rh-fig-text dim">
          plate parked at {PARK(swap)}
        </text>
      </svg>
      <div className="rh-fig-text-block">
        <b>Seen from above, the plate parked at {PARK(swap)}.</b> Camera A is the low camera. The side
        marked <b>“0 → camera”</b> faces camera A, so side 1 faces camera B, the high camera on the side rail. Side 2 facing
        camera A means the tower is turned round: lift it off and turn it.
      </div>
    </div>
  );
}

/** The hand on the parked plate: the thumb and index side toward camera A, the little finger away. */
export function HandFigure({ swap }: { swap: number }) {
  return (
    <div className="rh-plate-fig">
      <svg
        viewBox="-75 -80 150 163"
        role="img"
        aria-label={`Plate from above, parked at ${PARK(swap)}: the thumb and index side faces camera A`}
      >
        <Arrow id="rh-arr-hand" />
        <rect x="-16" y="-78" width="32" height="14" className="rh-fig-ink" />
        <text x="0" y="-67.5" textAnchor="middle" className="rh-fig-label-inv">
          CAM A
        </text>
        <circle cy="8" r="58" className="rh-fig-plate" />
        <path d="M0 -34 L0 -56" className="rh-fig-accent-line" markerEnd="url(#rh-arr-hand)" />
        <rect x="-11" y="-30" width="22" height="70" rx="10" className="rh-fig-palm" />
        <circle cx="0" cy="-19" r="4" className="rh-fig-accent-fill" />
        <circle cx="0" cy="-4" r="4" className="rh-fig-finger" />
        <circle cx="0" cy="11" r="4" className="rh-fig-finger" />
        <circle cx="0" cy="26" r="4" className="rh-fig-finger" />
        <path d="M-11 -18 q-18 -6 -16 -20" className="rh-fig-thumb" />
        <text x="16" y="-16" className="rh-fig-text">
          index
        </text>
        <text x="-50" y="-34" className="rh-fig-text">
          thumb
        </text>
        <text x="16" y="30" className="rh-fig-text dim">
          little
        </text>
        <text x="0" y="78" textAnchor="middle" className="rh-fig-text dim">
          plate parked at {PARK(swap)}
        </text>
      </svg>
      <div className="rh-fig-text-block">
        <b>Seen from above, the plate parked at {PARK(swap)}.</b> Camera A is the low camera. The thumb and index finger
        point toward it, the little finger away. The palm can’t face camera A. If the thumb points away, lift the hand off
        and turn it round.
      </div>
    </div>
  );
}
