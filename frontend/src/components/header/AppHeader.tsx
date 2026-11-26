// Console header: brand lockup, the view tabs, the hand chip (the hand, its model, board, link and
// what's new in one pop-over), the theme switch and the E-stop hard right. Sticky: the E-stop is
// always in view. Capability badges + Hz meters live in the Motors tab.

import type { ViewName } from '../../state/appStore'
import { useAppStore, useResearchUi } from '../../state/appStore'
import { EStopButton } from './EStopButton'
import { HandChip } from './HandChip'
import { ThemeToggle } from './ThemeToggle'

const TABS: { id: ViewName; label: string }[] = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: '3d', label: '3D' },
  { id: 'poses', label: 'Poses' },
  { id: 'teleop', label: 'Teleop' },
  { id: 'setup', label: 'Setup' },
  { id: 'motors', label: 'Motors' },
  { id: 'study', label: 'Study' },
]

export function AppHeader() {
  const status = useAppStore((s) => s.status)
  const view = useAppStore((s) => s.view)
  const setView = useAppStore((s) => s.setView)
  const research = useResearchUi()

  // Every tab is offered for every hand: the dashboard's own sections are
  // capability-gated one level down, so a motors-only hand gets a shorter
  // page rather than no page. Bare motor mode is the exception — there is no
  // hand to pose, no pose library worth keeping and nothing to calibrate, so
  // only the two tabs that act on motors are offered. The Study tab is a
  // research extra, offered only with --research-ui.
  const bare = status?.bare ?? false
  const tabs = bare
    ? TABS.filter((tab) => tab.id === 'dashboard' || tab.id === 'motors')
    : TABS.filter((tab) => tab.id !== 'study' || research)

  return (
    <header>
      <h1 className="brand">
        <span className="brand-logo" role="img" aria-label="ORCA" />
        <span className="brand-sub">HAND CONSOLE</span>
      </h1>
      <nav className="view-tabs">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            className={`view-tab ${view === tab.id || (tab.id === 'setup' && view === 'visual-calibration') ? 'active' : ''}`}
            onClick={() => setView(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </nav>
      <div className="header-spacer" />
      <HandChip />
      <ThemeToggle />
      <EStopButton />
    </header>
  )
}
