// The motor testbench page: a few motors on a bus, no hand around them.
// Its modes, switched in the header: *cycle* — hold them (torque), jog
// them to tension a tendon, capture each motor's range by moving it by hand,
// then cycle the range and watch the numbers — *thermal* — clamp the shafts,
// drive a current waveform into the motors and record their temperature —
// *fingers* — mount a hand: tendons onto motors, the coupling between
// tendons and joints, each joint's range, then drive the joints — *load*
// — one motor cycles against a second one that loads it, for hours, with
// the wear tracked per cycle — *weight* — each motor lifts a hanging weight
// through its tubes — and *bend* — two lanes lift a weight through tubes a
// card bends, a campaign of radii and angles. Same backend, same
// gates, same e-stop as the console — just the controls a bench needs, on
// one screen.

import { useEffect, useState } from 'react'
import { api } from '../api/rest'
import { startStreamClient, subscribeTopic } from '../api/streamClient'
import { TOPICS, type HandState } from '../api/types'
import { ErrorBanner } from '../components/common/ErrorBanner'
import { ErrorBoundary } from '../components/common/ErrorBoundary'
import { FaultPopup } from '../components/common/FaultPopup'
import { HandNotices } from '../components/common/HandNotices'
import { refreshHandInfo } from '../components/hand/handStore'
import { HandMenu } from '../components/header/HandMenu'
import { HardwareVersionBadge } from '../components/header/HardwareVersion'
import { TensionDialogs } from '../components/setup/TensionDialogs'
import { TransportBar } from '../components/transport/TransportBar'
import { FingerWorkflow } from '../fingers/FingerWorkflow'
import { LoadRoles } from '../load/LoadRoles'
import { LoadRun } from '../load/LoadRun'
import { LoadSetup } from '../load/LoadSetup'
import { LoadPlan } from '../load/LoadPlan'
import { NoLoadPanel } from '../load/NoLoadPanel'
import { BoardRunBanner } from '../hang/BoardRunBanner'
import { HangPanel } from '../hang/HangPanel'
import { BendPanel } from '../bend/BendPanel'
import { useLoadStore } from '../load/loadStore'
import { useFingerStore } from '../fingers/fingerStore'
import { EStopButton } from '../components/header/EStopButton'
import { ThemeToggle } from '../components/header/ThemeToggle'
import { useAppStore } from '../state/appStore'
import { useOperationStore } from '../state/operationStore'
import { ThermalMotors } from '../thermal/ThermalMotors'
import { ThermalRun } from '../thermal/ThermalRun'
import { ThermalSetup } from '../thermal/ThermalSetup'
import { useThermalStore } from '../thermal/thermalStore'
import { type BenchMode, HAND_MODES, selectedOr, useBenchStore } from './benchStore'
import { BenchSetup } from './BenchSetup'
import { readiness } from './readiness'
import { BenchLog } from './BenchLog'
import { BusPanel } from './BusPanel'
import { CyclePanel } from './CyclePanel'
import { MotorCard } from './MotorCard'
import { RunPanel } from './RunPanel'
import { TorqueBar } from './TorqueBar'
import { TowerPanel } from './tower/TowerPanel'
import { UsbIndicator } from './UsbIndicator'

const STATE_CLASS: Record<HandState, string> = {
  connected: 'connected',
  degraded: 'busy',
  detecting: 'busy',
  connecting: 'busy',
  reconnecting: 'busy',
  maintenance: 'maintenance',
  disconnected: 'disconnected',
}

const STATE_LABEL: Record<HandState, string> = {
  connected: 'Connected',
  degraded: 'Degraded',
  detecting: 'Searching…',
  connecting: 'Connecting…',
  reconnecting: 'Reconnecting…',
  maintenance: 'Maintenance',
  disconnected: 'Disconnected',
}

// The bench's own config is named this; any other model is a whole hand.
const BENCH_MODEL = 'orca-bench'

const HAND_TABS: { mode: BenchMode; label: string; title: string; kind: string }[] = [
  {
    mode: 'setup',
    label: 'Setup',
    title: 'get the hand ready: motors, slack, tension, calibration, ranges',
    kind: 'calibrate',
  },
  {
    mode: 'strength',
    label: 'Strength',
    title: 'finger strength campaign: weights at the fingertip, 300 mA and 1 A',
    kind: 'strength_lift',
  },
]

const MODES: { mode: BenchMode; label: string; title: string; kind: string }[] = [
  {
    mode: 'cycle',
    label: 'Cycle',
    title: 'tension and cycle tendons: hold, jog, capture a range, cycle it',
    kind: 'motor_cycle',
  },
  {
    mode: 'thermal',
    label: 'Thermal',
    title: 'thermal test: clamp the shafts, drive a current waveform, record the temperature',
    kind: 'motor_thermal',
  },
  {
    mode: 'load',
    label: 'Load',
    title: 'load test: one motor cycles against a second one that loads it, with wear tracked per cycle',
    kind: 'motor_load',
  },
  {
    mode: 'hang',
    label: 'Weight',
    title: 'hanging weight: each motor lifts its own weighed mass through the tubes, all together, for hours — friction and wear per cycle',
    kind: 'motor_hang',
  },
  {
    mode: 'bend',
    label: 'Bend',
    title: 'bend bench: two lanes lift a weight through tubes bent by a card — a campaign of radii and angles against the straight run',
    kind: 'motor_bend',
  },
  {
    mode: 'fingers',
    label: 'Fingers',
    title: 'fingers on the motors: name the joints, capture their ends, drive them from sliders',
    kind: 'finger_control',
  },
]

export function BenchApp() {
  const status = useAppStore((s) => s.status)
  const wsConnected = useAppStore((s) => s.wsConnected)
  const handInfo = useAppStore((s) => s.handInfo)
  const poseSource = useAppStore((s) => s.control?.pose_source ?? null)
  const motors = useBenchStore((s) => s.motors)
  const selected = useBenchStore((s) => s.selected)
  const model = useBenchStore((s) => s.model)
  const adoptHand = useBenchStore((s) => s.adoptHand)
  const mode = useBenchStore((s) => s.mode)
  const setMode = useBenchStore((s) => s.setMode)
  const adoptThermal = useThermalStore((s) => s.adopt)
  const adoptFingers = useFingerStore((s) => s.adopt)
  const adoptLoad = useLoadStore((s) => s.adopt)
  const loadRoles = useLoadStore((s) => s.roles)
  const thermalFree = useThermalStore((s) => s.settings.load === 'free')
  const setError = useAppStore((s) => s.setError)
  const [quitting, setQuitting] = useState(false)
  const [reconnecting, setReconnecting] = useState(false)
  const torqueOn = useAppStore((s) => s.status?.torque_enabled ?? false)
  const runningKind = useOperationStore((s) =>
    s.operation && s.operation.state !== 'done' && s.operation.state !== 'error'
      ? s.operation.kind
      : null,
  )

  useEffect(() => {
    startStreamClient()
    subscribeTopic(TOPICS.motorsState)
    subscribeTopic(TOPICS.usbPresence)
    api.status().then(useAppStore.getState().setStatus).catch(() => undefined)
    void refreshHandInfo()
  }, [])

  // A whole hand gets the hand tabs, loose motors the motor ones; a mode
  // remembered from the other kind falls back to the first tab.
  const isHand = handInfo !== null && handInfo.model_name !== BENCH_MODEL
  useEffect(() => {
    if (handInfo === null) return
    const handMode = HAND_MODES.includes(mode)
    if (isHand && !handMode) setMode('setup')
    else if (!isHand && handMode) setMode('cycle')
  }, [handInfo, isHand, mode, setMode])
  const tabs = isHand ? HAND_TABS : MODES
  const ready = readiness(isHand ? handInfo : null)

  useEffect(() => {
    if (handInfo) adoptHand(handInfo)
  }, [handInfo, adoptHand])
  useEffect(() => {
    if (model) {
      adoptThermal(model, motors)
      adoptFingers(model, motors)
      void adoptLoad(model, motors)
    }
  }, [model, motors, adoptThermal, adoptFingers, adoptLoad])

  // A run in progress decides the mode: opening the page mid-run lands on
  // the panels that show it.
  useEffect(() => {
    if (runningKind === 'motor_thermal') setMode('thermal')
    else if (runningKind === 'motor_cycle') setMode('cycle')
    else if (runningKind === 'finger_control') setMode('fingers')
    else if (runningKind === 'motor_load' || runningKind === 'motor_noload') setMode('load')
    else if (runningKind === 'motor_hang') setMode('hang')
    else if (runningKind === 'motor_bend') setMode('bend')
  }, [runningKind, setMode])

  // The console stops reading the motors once torque is on (commands and
  // reads share the bus). The bench wants the shaft position at all times —
  // that is how a range is captured — so pin the estimate source. Two
  // motors are a light load; a hand's 17 would be the console's call.
  useEffect(() => {
    if (isHand) return
    if (wsConnected && poseSource !== null && poseSource !== 'estimate') {
      api.setPoseSource('estimate').catch(() => undefined)
    }
  }, [wsConnected, poseSource, isHand])

  const state: HandState = !wsConnected ? 'disconnected' : (status?.state ?? 'detecting')
  const port = status?.ports?.motor ?? null
  const connected = wsConnected && (state === 'connected' || state === 'degraded')

  const reconnect = () => {
    if (torqueOn && !window.confirm('Reconnect? The session is dropped and redialled; the motors are released.')) return
    setReconnecting(true)
    api
      .reconnect()
      .then((r) => {
        useAppStore.getState().setStatus(r.status)
        setError(null)
      })
      .catch((error) => setError(String((error as Error).message ?? error)))
      .finally(() => setReconnecting(false))
  }

  return (
    <div className="container bench">
      <div className="bench-top">
        <header>
          <h1 className="brand">
            <span className="brand-mark">◈ ORCA</span>
            <span className="brand-sub">{isHand ? 'HAND BENCH' : 'MOTOR BENCH'}</span>
          </h1>
          <div className="bench-mode-switch" role="tablist" aria-label="bench mode">
            {tabs.map(({ mode: m, label, title, kind }) => (
              <button
                key={m}
                role="tab"
                aria-selected={mode === m}
                className={`bench-mode-tab ${mode === m ? 'on' : ''}`}
                title={title}
                onClick={() => setMode(m)}
              >
                {label}
                {runningKind === kind && <i className="bench-mode-live" aria-label="running" />}
              </button>
            ))}
          </div>
          {isHand && <HandMenu />}
          {isHand && <HardwareVersionBadge />}
          <UsbIndicator connected={connected} />
          <span
            className={`status-indicator ${STATE_CLASS[state] ?? 'busy'}`}
            title={status?.message ?? ''}
          >
            {wsConnected ? STATE_LABEL[state] ?? state : 'Backend offline'}
          </span>
          <button
            className="btn btn-secondary bench-reconnect"
            disabled={!wsConnected || reconnecting || runningKind !== null}
            title={
              !wsConnected
                ? 'the backend is offline — start orca-bench again'
                : runningKind !== null
                  ? 'a run is in progress — stop it first'
                  : 'drop the motor session and connect again (after a power cycle, a replug or a stuck bus)'
            }
            onClick={reconnect}
          >
            {reconnecting || state === 'reconnecting' || state === 'connecting' ? '⟳ connecting…' : '⟳ Reconnect'}
          </button>
          {status?.model && (
            <span className="capability-badge" title={port ?? 'motor port not resolved'}>
              {status.model}
              {port ? ` · ${port}` : ''}
            </span>
          )}
          <div className="header-spacer" />
          <a
            className="btn btn-secondary bench-console-link"
            href="/console"
            title="the full hand console, on the same backend"
          >
            Full console
          </a>
          <ThemeToggle />
          <button
            className="btn btn-secondary bench-quit"
            disabled={!wsConnected || quitting || runningKind !== null}
            title={
              runningKind !== null
                ? 'a run is in progress — stop it first'
                : 'stop the backend (same as Ctrl+C in the terminal); closing the tab does this too after a few seconds'
            }
            onClick={() => {
              if (!window.confirm('Stop the backend? The motors are released.')) return
              setQuitting(true)
              api.quit().catch((error) => {
                setError(String((error as Error).message ?? error))
                setQuitting(false)
              })
            }}
          >
            {quitting ? 'stopping…' : '⏻ Quit'}
          </button>
          <EStopButton />
        </header>
        <ErrorBanner />
        {isHand ? (
          <TransportBar />
        ) : (
        <TorqueBar
          connected={connected}
          heldHint={
            mode === 'thermal'
              ? thermalFree
                ? 'all held — set the waveform, Start; the motors will turn'
                : 'all held — clamp the shafts, set the waveform, Start'
              : mode === 'fingers'
                ? 'all held — in Control, Engage to drive the joints'
                : mode === 'load'
                  ? 'all held — set A and B on the moving motor, then Start'
                : mode === 'hang' || mode === 'bend'
                  ? 'held — set A (bottom) and B (top), then Start'
                : 'all held — jog to tension, Start to cycle'
          }
        />
        )}
      </div>
      <BoardRunBanner />
      {!isHand && <BusPanel connected={connected} />}
      {!isHand && mode !== 'load' && mode !== 'hang' && mode !== 'bend' && <TowerPanel connected={connected} />}
      {isHand && connected && <HandNotices />}
      {isHand ? (
        mode === 'strength' ? (
          <section className="bench-locked">
            <h2>Strength</h2>
            <p>
              {ready.strength
                ? 'The strength campaign is the next step on this branch.'
                : `Locked: ${ready.blocker}.`}
            </p>
          </section>
        ) : (
          <BenchSetup />
        )
      ) : mode === 'fingers' ? (
        <FingerWorkflow connected={connected} />
      ) : mode === 'load' ? (
        <>
          <LoadRoles />
          <LoadPlan connected={connected} />
          <div className="load-cards">
            {(['dut', 'load'] as const).map((role) => {
              const motor = motors.find((m) => m.id === loadRoles[role])
              return motor ? (
                <MotorCard key={role} motor={motor} connected={connected} role={role} />
              ) : (
                <section key={role} className="panel panel-empty">
                  {role === 'dut' ? 'Pick the moving motor above.' : 'Pick the pulling motor above.'}
                </section>
              )
            })}
          </div>
          <div className="bench-main load-main">
            <LoadSetup connected={connected} />
            <LoadRun />
          </div>
          <NoLoadPanel connected={connected} />
        </>
      ) : mode === 'hang' ? (
        <HangPanel connected={connected} />
      ) : mode === 'bend' ? (
        <BendPanel connected={connected} />
      ) : mode === 'thermal' ? (
        <>
          <ThermalMotors connected={connected} />
          <div className="bench-main thermal-main">
            <ThermalSetup connected={connected} />
            <ThermalRun />
          </div>
        </>
      ) : (
        <>
          {motors.length === 0 ? (
            <section className="panel panel-empty">
              {connected
                ? 'The connected config names no motors.'
                : 'Waiting for the motor bus… power the motors, plug in the adapter, or scan to see what answers.'}
            </section>
          ) : (
            <div className="bench-motors" style={{ '--count': motors.length } as React.CSSProperties}>
              {selectedOr(motors, selected).map((motor) => (
                <MotorCard key={motor.id} motor={motor} connected={connected} />
              ))}
            </div>
          )}
          <div className="bench-main">
            <CyclePanel connected={connected} />
            <RunPanel />
          </div>
        </>
      )}
      <BenchLog />
      {isHand && (
        <>
          <ErrorBoundary label="The tensioning dialog">
            <TensionDialogs />
          </ErrorBoundary>
          <ErrorBoundary label="The motor fault popup">
            <FaultPopup />
          </ErrorBoundary>
        </>
      )}
    </div>
  )
}
