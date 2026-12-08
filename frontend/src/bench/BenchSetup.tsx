// Setup on the bench: the stage cards say what is done and what is next, the
// console's own tension and calibration steps do the work, and the hand map
// shows which motor drives which joint and where each joint is in its range.

import { useAppStore } from '../state/appStore'
import { CalibrateStep } from '../components/setup/CalibrateStep'
import type { StepState } from '../components/setup/FlowStep'
import { OperationLogPane } from '../components/setup/OperationLogPane'
import { shortDate } from '../components/setup/setupUtils'
import { TensionStep } from '../components/setup/TensionStep'
import { HandScenePanel } from '../components/three/HandScenePanel'
import { HandMap } from './HandMap'
import { readiness, type StageState } from './readiness'

const MARK: Record<StageState, string> = { done: '✓', next: '›', todo: '○', warn: '!' }

const asStep = (state: StageState | undefined): StepState =>
  state === 'done' ? 'done' : state === 'next' ? 'next' : state === 'warn' ? 'warn' : 'todo'

export function BenchSetup() {
  const handInfo = useAppStore((s) => s.handInfo)
  const ready = readiness(handInfo)
  const stage = (key: string) => ready.stages.find((s) => s.key === key)?.state

  return (
    <>
      <ol className="bench-stages" aria-label="setup progress">
        {ready.stages.map((s) => (
          <li key={s.key} className={`bench-stage ${s.state}`}>
            <span className="bench-stage-mark">{MARK[s.state]}</span>
            <span className="bench-stage-title">{s.title}</span>
            <span className="bench-stage-detail">{s.detail}</span>
            {s.when && <span className="bench-stage-when">{shortDate(s.when)}</span>}
          </li>
        ))}
      </ol>
      <p className={`bench-gate ${ready.strength ? (ready.caveat ? 'caveat' : 'open') : ''}`}>
        {ready.strength
          ? `Ready for the strength tests${ready.caveat ? `, but ${ready.caveat}` : ''}.`
          : `Strength is locked: ${ready.blocker}.`}
      </p>
      <div className="flow">
        <TensionStep state={asStep(stage('tension'))} />
        <span className="flow-arrow" aria-hidden="true">›</span>
        <CalibrateStep state={asStep(stage('calibrate'))} />
      </div>
      <div className="bench-split">
        <HandMap />
        <HandScenePanel height={460} />
      </div>
      <details className="log-collapse">
        <summary>Operation log</summary>
        <OperationLogPane />
      </details>
    </>
  )
}
