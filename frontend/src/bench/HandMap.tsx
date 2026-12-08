// Joints by finger: the motor on each, and where the joint sits in its range
// right now. A motor that did not answer when the bus opened is marked on
// every joint it drives.

import { Panel } from '../components/common/Panel'
import { RomBarGauge } from '../components/encoders/RomBarGauge'
import { useAppStore } from '../state/appStore'
import type { JointInfo } from '../api/types'

const FINGERS = ['thumb', 'index', 'middle', 'ring', 'pinky', 'wrist'] as const

const fingerOf = (id: string) => id.split('_')[0]
const jointName = (id: string) => (id.includes('_') ? id.slice(id.indexOf('_') + 1) : id)

export function HandMap() {
  const handInfo = useAppStore((s) => s.handInfo)
  if (!handInfo) return null
  const absent = new Set(handInfo.absent_joints ?? [])
  const groups = FINGERS.map((f) => ({
    finger: f,
    joints: handInfo.joints.filter((j) => fingerOf(j.id) === f),
  })).filter((g) => g.joints.length > 0)

  return (
    <Panel title="Motors and ranges">
      <div className="hand-map">
        {groups.map(({ finger, joints }) => (
          <section key={finger} className="hand-map-finger">
            <h3>{finger}</h3>
            {joints.map((j: JointInfo) => (
              <div key={j.id} className={`hand-map-joint ${absent.has(j.id) ? 'absent' : ''}`}>
                <span
                  className="hand-map-motor"
                  title={
                    absent.has(j.id)
                      ? 'this motor did not answer'
                      : j.inverted
                        ? 'motor turns the other way round'
                        : 'motor ID'
                  }
                >
                  {j.motor_id === null ? '–' : `M${j.motor_id}`}
                  {j.inverted ? '↺' : ''}
                </span>
                <span className="hand-map-rom" title={`${jointName(j.id)}: range ${j.rom[0]}° … ${j.rom[1]}°`}>
                  <RomBarGauge joint={j} />
                </span>
              </div>
            ))}
          </section>
        ))}
      </div>
    </Panel>
  )
}
