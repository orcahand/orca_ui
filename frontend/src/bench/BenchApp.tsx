// The test bench page with a whole hand on it: the console's session, safety
// stack and setup steps, laid out for test campaigns. Setup gets the hand
// ready (motors, slack, tension, calibration, ranges); Strength runs the
// strength campaign once the hand is calibrated after its last tensioning.

import { useEffect, useState } from 'react'
import { api } from '../api/rest'
import { startStreamClient } from '../api/streamClient'
import { BootHero } from '../components/BootHero'
import { ErrorBanner } from '../components/common/ErrorBanner'
import { ErrorBoundary } from '../components/common/ErrorBoundary'
import { FaultPopup } from '../components/common/FaultPopup'
import { HandNotices } from '../components/common/HandNotices'
import { refreshHandInfo } from '../components/hand/handStore'
import { StatusPill } from '../components/header/AppHeader'
import { BoardPicker } from '../components/header/BoardPicker'
import { EStopButton } from '../components/header/EStopButton'
import { HandMenu } from '../components/header/HandMenu'
import { HardwareVersionBadge } from '../components/header/HardwareVersion'
import { LinkControls } from '../components/header/LinkControls'
import { ThemeToggle } from '../components/header/ThemeToggle'
import { TensionDialogs } from '../components/setup/TensionDialogs'
import { TransportBar } from '../components/transport/TransportBar'
import { useAppStore } from '../state/appStore'
import { BenchSetup } from './BenchSetup'
import { readiness } from './readiness'

type Tab = 'setup' | 'strength'

const TAB_KEY = 'orca-bench.tab'
const BOOT_STATES = new Set(['disconnected', 'detecting', 'connecting'])

function storedTab(): Tab {
  try {
    return localStorage.getItem(TAB_KEY) === 'strength' ? 'strength' : 'setup'
  } catch {
    return 'setup'
  }
}

export function BenchApp() {
  const wsConnected = useAppStore((s) => s.wsConnected)
  const handState = useAppStore((s) => s.status?.state ?? null)
  const leavingMaintenance = useAppStore((s) => s.status?.leaving_maintenance ?? false)
  const handInfo = useAppStore((s) => s.handInfo)
  const [tab, setTabState] = useState<Tab>(storedTab)

  useEffect(() => {
    startStreamClient()
    api.status().then(useAppStore.getState().setStatus).catch(() => undefined)
    void refreshHandInfo()
  }, [])

  const setTab = (next: Tab) => {
    setTabState(next)
    try {
      localStorage.setItem(TAB_KEY, next)
    } catch {
      /* storage disabled: the tab is not remembered */
    }
  }

  const booting =
    !wsConnected || handState === null || (BOOT_STATES.has(handState) && !leavingMaintenance)
  const ready = readiness(handInfo)

  return (
    <div className="container bench">
      <div className="bench-top">
        <header>
          <h1 className="brand">
            <span className="brand-logo" role="img" aria-label="ORCA" />
            <span className="brand-sub">TEST BENCH</span>
          </h1>
          <HandMenu />
          <HardwareVersionBadge />
          <BoardPicker />
          <StatusPill />
          <LinkControls />
          <div className="header-spacer" />
          <nav className="view-tabs" aria-label="bench tabs">
            <button
              className={`view-tab ${tab === 'setup' ? 'active' : ''}`}
              title="get the hand ready: motors, slack, tension, calibration, ranges"
              onClick={() => setTab('setup')}
            >
              Setup
            </button>
            <button
              className={`view-tab ${tab === 'strength' ? 'active' : ''}`}
              title={ready.strength ? 'finger strength campaign' : ready.blocker ?? ''}
              onClick={() => setTab('strength')}
            >
              Strength
            </button>
          </nav>
          <ThemeToggle />
          <EStopButton />
        </header>
        <TransportBar />
        <ErrorBanner />
      </div>
      {!booting && <HandNotices />}
      {booting ? (
        <BootHero />
      ) : tab === 'setup' ? (
        <BenchSetup />
      ) : (
        <section className="bench-locked">
          <h2>Strength</h2>
          <p>
            {ready.strength
              ? 'The strength campaign comes in the next step of this branch.'
              : `Locked: ${ready.blocker}`}
          </p>
        </section>
      )}
      <ErrorBoundary label="The tensioning dialog">
        <TensionDialogs />
      </ErrorBoundary>
      <ErrorBoundary label="The motor fault popup">
        <FaultPopup />
      </ErrorBoundary>
    </div>
  )
}
