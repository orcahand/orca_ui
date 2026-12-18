// The testbench page. Its modes, switched in the header: *cycle* — hold the
// bench's motors (torque), jog them to tension a tendon, capture each
// motor's range by moving it by hand, then cycle the range and watch the
// numbers — *thermal* — clamp the shafts, drive a current waveform into the
// motors and record their temperature — *weight* — each motor lifts a
// hanging weight through its tubes — *bend* — two lanes lift a weight
// through tubes a card bends, a campaign of radii and angles — and *hand* —
// the whole hand instead of the loose motors: its setup (tension,
// calibration, motor map, ranges) and the strength tests. Picking Hand
// switches the backend to the hand; picking any other tab switches it back.
// Same backend, same gates, same e-stop as the console.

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
import { NeutralButton } from '../components/motors/NeutralButton'
import { TensionDialogs } from '../components/setup/TensionDialogs'
import { TransportBar } from '../components/transport/TransportBar'
import { BoardRunBanner } from '../hang/BoardRunBanner'
import { HangPanel } from '../hang/HangPanel'
import { BendPanel } from '../bend/BendPanel'
import { useFingerStore } from '../fingers/fingerStore'
import { EStopButton } from '../components/header/EStopButton'
import { ThemeToggle } from '../components/header/ThemeToggle'
import { useAppStore } from '../state/appStore'
import { useOperationStore } from '../state/operationStore'
import { ThermalMotors } from '../thermal/ThermalMotors'
import { ThermalRun } from '../thermal/ThermalRun'
import { ThermalSetup } from '../thermal/ThermalSetup'
import { useThermalStore } from '../thermal/thermalStore'
import { type BenchMode, selectedOr, useBenchStore } from './benchStore'
import { StrengthPanel } from '../strength/StrengthPanel'
import { BenchSetup } from './BenchSetup'
import { useHandConfirmed } from './confirmations'
import { readiness } from './readiness'
import { BenchLog } from './BenchLog'
import { BusPanel } from './BusPanel'
import { CyclePanel } from './CyclePanel'
import { MotorCard } from './MotorCard'
import { RunPanel } from './RunPanel'
import { HandTorqueButton } from './HandTorqueButton'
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
    mode: 'hand',
    label: 'Hand',
    title: 'the whole hand: tension, calibrate, motor map and ranges, then the strength tests',
    kind: 'calibrate',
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
  const thermalFree = useThermalStore((s) => s.settings.load === 'free')
  const setError = useAppStore((s) => s.setError)
  const [quitting, setQuitting] = useState(false)
  const [reconnecting, setReconnecting] = useState(false)
  const [switching, setSwitching] = useState(false)
  // Within the Hand tab: getting the hand ready, or the strength campaign.
  const [handView, setHandViewState] = useState<'setup' | 'strength'>(() => {
    if (window.location.hash === '#strength') return 'strength'
    try {
      return localStorage.getItem('orca-bench.hand-view') === 'strength' ? 'strength' : 'setup'
    } catch {
      return 'setup'
    }
  })
  const setHandView = (next: 'setup' | 'strength') => {
    setHandViewState(next)
    try {
      localStorage.setItem('orca-bench.hand-view', next)
    } catch {
      /* storage disabled: not remembered */
    }
  }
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

  // What the backend drives decides the tab whenever it changes: opening the
  // page on a hand lands on Hand, on the loose motors never on Hand.
  const isHand = handInfo !== null && handInfo.model_name !== BENCH_MODEL
  const modelName = handInfo?.model_name ?? null
  useEffect(() => {
    if (modelName === null || switching) return
    const { mode: current, setMode: set } = useBenchStore.getState()
    if (isHand && current !== 'hand') set('hand')
    else if (!isHand && current === 'hand') set('cycle')
  }, [modelName, isHand, switching])
  const confirmed = useHandConfirmed(isHand ? handInfo?.hand?.id : null)
  const ready = readiness(isHand ? handInfo : null, confirmed)

  // Hand and the motor tabs run on different configs: crossing over switches
  // the backend, which drops the session and releases the motors.
  const pickMode = (next: BenchMode) => {
    const wantHand = next === 'hand'
    if (handInfo === null || wantHand === isHand) {
      setMode(next)
      return
    }
    const what = wantHand ? 'the hand' : 'the bench motors'
    if (torqueOn && !window.confirm(`Switch to ${what}? The motors are released.`)) return
    setSwitching(true)
    setMode(next)
    api
      .benchTarget(wantHand ? 'hand' : 'motors')
      .then((r) => {
        useAppStore.getState().setStatus(r.status)
        setError(null)
        return refreshHandInfo()
      })
      .catch((error) => {
        setError(String((error as Error).message ?? error))
        setMode(wantHand ? 'cycle' : 'hand')
      })
      .finally(() => setSwitching(false))
  }

  useEffect(() => {
    if (handInfo) adoptHand(handInfo)
  }, [handInfo, adoptHand])
  useEffect(() => {
    if (model) {
      adoptThermal(model, motors)
      adoptFingers(model, motors)
    }
  }, [model, motors, adoptThermal, adoptFingers])

  // A run in progress decides the mode: opening the page mid-run lands on
  // the panels that show it.
  useEffect(() => {
    if (runningKind === 'motor_thermal') setMode('thermal')
    else if (runningKind === 'motor_cycle') setMode('cycle')
    else if (runningKind === 'motor_hang') setMode('hang')
    else if (runningKind === 'motor_bend') setMode('bend')
    else if (runningKind === 'strength_lift') {
      setMode('hand')
      setHandViewState('strength')
    }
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
            {MODES.map(({ mode: m, label, title, kind }) => (
              <button
                key={m}
                role="tab"
                aria-selected={mode === m}
                className={`bench-mode-tab ${mode === m ? 'on' : ''}`}
                title={title}
                disabled={switching || (runningKind !== null && (m === 'hand') !== isHand)}
                onClick={() => pickMode(m)}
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
          {isHand && <HandTorqueButton />}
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
              : mode === 'hang' || mode === 'bend'
                  ? 'held — set A (bottom) and B (top), then Start'
                : 'all held — jog to tension, Start to cycle'
          }
        />
        )}
      </div>
      <BoardRunBanner />
      {!isHand && <BusPanel connected={connected} />}
      {!isHand && (mode === 'cycle' || mode === 'thermal') && <TowerPanel connected={connected} />}
      {isHand && connected && <HandNotices />}
      {mode === 'hand' ? (
        isHand && !switching ? (
          <>
            <div className="bench-subbar">
              <nav className="view-tabs bench-subtabs" aria-label="hand views">
                <button
                  className={`view-tab ${handView === 'setup' ? 'active' : ''}`}
                  title="motors, slack, tension, calibration, ranges, joint control"
                  onClick={() => setHandView('setup')}
                >
                  Setup
                </button>
                <button
                  className={`view-tab ${handView === 'strength' ? 'active' : ''}`}
                  title={ready.strength ? 'the strength campaign' : `locked: ${ready.blocker}`}
                  onClick={() => setHandView('strength')}
                >
                  Strength
                </button>
              </nav>
              <NeutralButton showConfigure />
            </div>
            {handView === 'setup' ? (
              <BenchSetup />
            ) : (
              <StrengthPanel ready={ready.strength} blocker={ready.blocker} />
            )}
          </>
        ) : (
          <section className="panel panel-empty">
            {switching
              ? 'Switching to the hand…'
              : `Looking for the hand… ${status?.message ?? ''}`}
          </section>
        )
      ) : isHand ? (
        <section className="panel panel-empty">Switching to the bench motors…</section>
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
