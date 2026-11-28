// What the Rig & hands page decides from the backend's state (src/components/visual/rigHandsModel.ts),
// under node's own test runner: npm test. The save gate, which screen the page opens on, what
// gates Start, the five verdicts and the one button's progress.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import {
  acceptRule,
  CHAIN_MINUTES,
  CHAIN_TOTAL_MIN,
  CHECK_NOTE,
  cameraLine,
  cameraTileAspect,
  chainBusy,
  checkJointText,
  checkLimitText,
  heldOutLine,
  chainProgress,
  consoleAnswering,
  cycleFocus,
  gateOf,
  handBoards,
  handRunState,
  lastHandEvent,
  lastRigEvent,
  lostChain,
  lostText,
  measurePlan,
  handStation,
  mmss,
  opensOn,
  parkedAt,
  plateAt,
  PREP_AFTER,
  prepAuto,
  plateEstopNote,
  prepLeft,
  prepOf,
  prepRedo,
  prepStale,
  prepTick,
  quarterTurn,
  redoes,
  rememberChain,
  rigDial,
  rigStation,
  rigVerdictName,
  rigVerdictOf,
  stopAt,
  TOWER_PREP,
  TOWER_PREP_AFTER,
  towerGate,
  towerGateHint,
  towerSeatOf,
  trendLine,
  turnedSize,
  verdictOf,
} from '../src/components/visual/rigHandsModel.ts'
import { saveBlocks } from '../src/components/visual/solve.ts'
import { oneAtATime, sharedRead } from '../src/components/visual/poll.ts'
import { overlayHidden, overlayPose, overlayShownIn } from '../src/components/visual/overlayView.ts'

const status = (over = {}) => ({
  calibrated_at: '2026-11-26T17:16:00',
  recalibrate_every_days: 4,
  due_at: '2026-11-30T17:16:00',
  due: false,
  last_check: null,
  thresholds_on: false,
  ...over,
})
const check = (warnings, stale = false) => ({
  at: '2026-11-26T17:40:00',
  target: 'tower',
  rotation_deg: 0.03,
  translation_mm: 0.2,
  reprojection_px: { a: 0.6, b: 0.7 },
  thresholds: 'off',
  warnings,
  stale,
})

test('the save gate: green under 1.0 px, amber to 1.6, blocked above or on a poor camera', () => {
  const g = (fit_px, precision = { a: { mm: 0.1, deg: 0.04 }, b: { mm: 0.1, deg: 0.04 } }) => gateOf({ fit_px, precision })
  assert.equal(g(0.99).tone, 'ok')
  assert.equal(g(1.0).tone, 'warn')
  assert.equal(g(1.6).tone, 'warn')
  assert.equal(g(1.61).tone, 'err')
  assert.match(g(1.61).why, /over 1\.6 px/)
  assert.equal(g(0.8, { a: { mm: 0.6, deg: 0.04 } }).tone, 'err')
  assert.equal(g(0.8, { b: { mm: 0.1, deg: 0.25 } }).tone, 'err')
  assert.match(g(0.8, { b: { mm: 0.1, deg: 0.25 } }).why, /camera B/)
  // Beside its limit a precision keeps its decimals: ±0.54 mm never reads as ±0.5.
  assert.match(g(0.8, { a: { mm: 0.54, deg: 0.204 } }).why, /±0\.54 mm \/ ±0\.204°/)
  assert.equal(g(0.8, { a: { mm: null, deg: null } }).tone, 'err') // a precision that isn't finite
  // The backend's own judgement (visual_calibration.save_gate) wins.
  const blocked = gateOf({ verdict: 'block', fit_px: 0.9, blocks: ['the solve reports no camera precision'], precision: {} })
  assert.equal(blocked.why, 'the solve reports no camera precision')
  assert.equal(gateOf({ verdict: 'warn', fit_px: 1.2, blocks: [], warnings: ['usable'], precision: {} }).tone, 'warn')
  assert.equal(gateOf(null).tone, 'idle')
  // The step pages' Save to rig: the same gate as the backend's 409, precision included.
  const session = (px, gate) => ({ result: { fit: { reprojection_px: px } }, gate })
  assert.deepEqual(saveBlocks(session(0.8, { verdict: 'block', fit_px: 0.8, blocks: ['camera b is solved to ±0.70 mm'], precision: {} })), ['camera b is solved to ±0.70 mm'])
  assert.deepEqual(saveBlocks(session(1.4, { verdict: 'warn', fit_px: 1.4, blocks: [], warnings: ['fair'], precision: {} })), [])
  assert.deepEqual(saveBlocks(session(1.6)), [])
  assert.equal(saveBlocks(session(1.61)).length, 1)
})

test('the page opens on what runs, else an unseen hand verdict, else on the rig when it wants doing, else on the hand', () => {
  const on = (st, hand = null, rig = null, run = null, handSeen = null) => opensOn({ status: st, hand, rig, run, handSeen })
  assert.equal(on(null), null)
  assert.equal(on(status()), 'hand')
  assert.equal(on(status({ due: true })), 'rig')
  assert.equal(on(status({ calibrated_at: null, due: true })), 'rig')
  assert.equal(on(status({ last_check: check(['B moved 2 mm']) })), 'rig')
  assert.equal(on(status({ last_check: check(['B moved 2 mm'], true) })), 'hand') // an older calibration's
  assert.equal(on(status({ due: true }), { state: 'running' }), 'hand')
  assert.equal(on(status(), { state: 'running' }, { state: 'running' }), 'rig')
  // A debug step's hand run is running too.
  assert.equal(on(status({ due: true }), { state: 'idle' }, null, { state: 'running', hand: 'ser-2161' }), 'hand')
  // A hand verdict this browser hasn't closed wins over a rig that is due; a closed one doesn't.
  const ended = { state: 'failed', started: 500, ended: 900 }
  assert.equal(on(status({ due: true }), ended), 'hand')
  assert.equal(on(null, ended), 'hand')
  assert.equal(on(status({ due: true }), ended, null, null, 500), 'rig')
})

test('the hand station: the one button, a debug step\'s run, the unseen verdict, else not started', () => {
  const idle = { state: 'idle' }
  const debugRun = { state: 'running', kind: 'check', hand: 'ser-2161', progress: { eta_s: 240, steps: [{ name: 'check', poses: 6, taken: 2 }] } }
  const st = handStation({ chain: idle, run: debugRun, op: null, verdict: null, now: 1000 })
  assert.equal(st.tone, 'run')
  assert.equal(st.word, 'Checking')
  assert.match(st.meta, /pose 2 of 6/)
  assert.equal(handStation({ chain: idle, run: null, op: null, verdict: null, now: 1000 }).word, 'Not started')
  const ended = { state: 'done', hand: 'ser-2161', started: 1, ended: 2 }
  assert.equal(handStation({ chain: ended, run: null, op: null, verdict: { verdict: 'pass', missing: [] }, now: 1000 }).word, 'Passed')
})

test('the rig station says due, not calibrated or ready', () => {
  const now = new Date('2026-11-27T09:00:00')
  assert.equal(rigStation(status(), null, null, now).tone, 'ok')
  assert.equal(rigStation(status({ due: true }), null, null, now).word, 'Due')
  assert.equal(rigStation(status({ calibrated_at: null }), null, null, now).tone, 'err')
  assert.equal(rigStation(status(), null, { warning: 'fit up 40%' }, now).tone, 'warn')
  const running = { state: 'running', steps: [{ name: 'camera_sweep', label: 'Camera sweep', state: 'running' }], progress: { stop: 14, of: 22, angle: 198 } }
  assert.equal(rigStation(status({ due: true }), running, null, now).meta, 'Camera sweep · stop 14 of 22')
})

test('Start waits for every item: the three manual ticks and the two the console ticks', () => {
  assert.deepEqual(prepLeft({ parked: true, connected: true }), ['tower', 'mount', 'cables'])
  assert.deepEqual(prepLeft({ parked: true, tower: true, mount: true, cables: true }), ['connected'])
  assert.deepEqual(prepLeft({ parked: true, tower: true, mount: true, cables: true, connected: true }), [])
  assert.equal(parkedAt(180.6, 180), true)
  assert.equal(parkedAt(170, 180), false)
  assert.equal(parkedAt(null, 180), false)
})

test('the turntable board is never offered as the hand', () => {
  const b = (device, ports, kind = 'oh_board') => ({ device, ports, kind, side: 'right', hand_id: null, serial: null, board_id: null, model_name: null, busy: false, held_by_console: false })
  const boards = [b('/dev/cu.usbmodem4', ['/dev/cu.usbmodem4']), b('/dev/cu.usbmodem1101', ['/dev/cu.usbmodem1101']), b('/dev/cu.usbserial', [], 'motor_adapter')]
  assert.deepEqual(handBoards(boards, ['/dev/cu.usbmodem1101']).map((x) => x.device), ['/dev/cu.usbmodem4'])
})

test('the five verdicts, and the rig calibration\'s', () => {
  const s = (verdict, missing = []) => ({ verdict, missing })
  assert.equal(verdictOf(s('pass')).word, 'PASSED')
  assert.equal(verdictOf(s('pass', ['ring_abd'])).word, 'SET ASIDE')
  const warned = { ...s('pass'), results: { accuracy: { verdict: 'warn', why: 'held-out RMS 3.20° is above 3° (accepted)' } } }
  assert.deepEqual(verdictOf(warned), { word: 'PASSED WITH A WARNING', tone: 'warn', mark: '!' })
  assert.equal(verdictOf({ ...warned, missing: ['ring_abd'] }).word, 'SET ASIDE')
  assert.equal(verdictOf(s('not_written')).word, 'BOARD NOT WRITTEN')
  assert.equal(verdictOf(s('fail')).word, 'FAILED')
  assert.equal(verdictOf(s('stopped')).word, 'STOPPED')
  assert.equal(rigVerdictOf({ verdict: 'saved_with_warning' }).tone, 'warn')
  assert.equal(rigVerdictOf({ verdict: 'failed' }).word, 'FAILED')
  assert.equal(rigVerdictOf({ verdict: 'not_saved' }).tone, 'err')
  // A chain that ended without its summary: done is saved (its save step passed), never FAILED.
  assert.equal(rigVerdictName({ state: 'done', summary: null }), 'saved')
  assert.equal(rigVerdictName({ state: 'stopped', summary: null }), 'stopped')
  assert.equal(rigVerdictName({ state: 'failed', summary: null }), 'failed')
  assert.equal(rigVerdictName({ state: 'done', summary: { verdict: 'not_saved', next: '' } }), 'not_saved')
})

test('the one button\'s progress: poses and the run\'s own estimate, the later steps at their usual minutes', () => {
  const now = 10_000
  const chain = {
    state: 'running',
    steps: [
      { name: 'calibrate', label: 'Calibrate the motors', state: 'done', started: 100, ended: 320 },
      { name: 'measure', label: 'Measure joint ranges', state: 'running', started: 400, ended: null },
      { name: 'write', label: 'Write to board', state: 'todo', started: null, ended: null },
      { name: 'check', label: 'Check with the cameras', state: 'todo', started: null, ended: null },
    ],
  }
  const run = {
    state: 'running',
    kind: 'measure',
    hand: 'ser-2161',
    progress: { eta_s: 1860, steps: [{ name: 'short', poses: 72, taken: 41 }, { name: 'check', poses: 25, taken: 0 }, { name: 'ranges' }] },
  }
  const p = chainProgress(chain, run, null, now)
  assert.deepEqual(p.poses, { taken: 41, total: 97 })
  assert.equal(p.step.name, 'measure')
  assert.equal(p.leftS, 1860 + 60 + 8 * 60) // the check's 12 poses: ~8 min
  assert.deepEqual(p.segments.map((s) => Math.round(s.frac * 100)), [100, 42, 0, 0])
  // The motor calibration from its operation's progress.
  const cal = chainProgress({ state: 'running', steps: [{ ...chain.steps[0], state: 'running', ended: null }] }, null, { kind: 'calibrate', progress: 0.5 }, now)
  assert.equal(cal.segments[0].frac, 0.5)
  assert.equal(cal.leftS, 120)
})

test('the plate\'s stop and the fit line', () => {
  assert.equal(stopAt([0, 15, 30], 15.4), 1)
  assert.equal(stopAt([0, 15, 30], 22), null)
  assert.equal(trendLine([0.6], 0.6, 400, 80), null)
  const line = trendLine([0.6, null, 0.8], 0.6, 400, 80)
  assert.equal(line.points.split(' ').length, 2)
  assert.ok(line.baseY > 0 && line.baseY < 80)
})

test('m:ss rounds first: never 1:60', () => {
  assert.equal(mmss(119.6), '2:00')
  assert.equal(mmss(59.5), '1:00')
  assert.equal(mmss(61.2), '1:01')
  assert.equal(mmss(-3), '0:00')
})

test('the rig plate\'s dial: where the plate is, the stops done only during the sweeps', () => {
  const stops = [0, 15, 30, 45]
  const chain = (name, progress) => ({ state: 'running', steps: [{ name, state: 'running' }], progress })
  // Light turns the plate without photos: the needle's stop, nothing done.
  assert.deepEqual(rigDial(chain('light', { phase: 'light', angle: 30.4 }), stops), { current: 2, done: 0 })
  assert.deepEqual(rigDial(chain('light', { stop: 3, of: 4, angle: 30 }), stops), { current: 2, done: 0 })
  assert.deepEqual(rigDial(chain('camera_sweep', { stop: 3, of: 4, angle: 30 }), stops), { current: 2, done: 2 })
  assert.deepEqual(rigDial(chain('rotation_sweep', { stop: 2, of: 4, angle: null }), stops), { current: 1, done: 1 })
})

test('a poll never stacks: a tick is skipped while one is pending, an asked-for refresh runs after it', async () => {
  const calls = []
  const got = []
  const fetch = () => new Promise((resolve, reject) => calls.push({ resolve, reject }))
  const p = oneAtATime(fetch, (v) => got.push(v), (e) => got.push(`error ${e}`))
  const settle = () => new Promise((r) => setTimeout(r, 0))
  p.tick()
  p.tick()
  p.tick()
  assert.equal(calls.length, 1) // a slow backend: one request, not three
  p.refresh() // asked for while one is pending: once that one ends
  assert.equal(calls.length, 1)
  calls[0].resolve('old')
  await settle()
  assert.equal(calls.length, 2)
  calls[1].reject('down')
  await settle()
  assert.deepEqual(got, ['old', 'error down'])
  assert.equal(p.pending(), false)
  p.tick()
  assert.equal(calls.length, 3)
})

test('a chain that is stopping still holds the rig: the page stays on it and says Stopping', () => {
  const stopping = { state: 'stopping', hand: 'ser-2161', stopped: 'stopped', started: 500, ended: null, steps: [] }
  assert.equal(chainBusy(stopping), true)
  assert.equal(chainBusy({ state: 'running' }), true)
  assert.equal(chainBusy({ state: 'stopped', ended: 900 }), false)
  assert.equal(chainBusy(null), false)
  assert.equal(opensOn({ status: status({ due: true }), hand: stopping, rig: null, run: null, handSeen: null }), 'hand')
  assert.equal(opensOn({ status: status(), hand: null, rig: { state: 'stopping' }, run: null, handSeen: null }), 'rig')
  assert.equal(handStation({ chain: stopping, run: null, op: null, verdict: null, now: 1000 }).word, 'Stopping')
  assert.equal(rigStation(status(), { state: 'stopping', stopped: 'e-stop' }, null).word, 'Stopping')
})

test('a console that stops answering reads so, not Running fine, and the time left goes', () => {
  assert.equal(consoleAnswering(true, 0, 1), true)
  assert.equal(consoleAnswering(true, 0, 2), false) // two polls in a row unanswered
  assert.equal(consoleAnswering(false, 0, 0), false) // the live link down
  assert.equal(handRunState({ dead_workers: [] }, 'ok', true).word, 'Running fine')
  assert.equal(handRunState({ dead_workers: [] }, 'ok', false).word, 'Console not answering')
  assert.equal(handRunState({ dead_workers: ['w1.log'] }, null, true).tone, 'err')
  const chain = { state: 'running', hand: 'ser-2161', steps: [{ name: 'measure', label: 'Measure', state: 'running', started: 0 }] }
  const down = handStation({ chain, run: null, op: null, verdict: null, now: 100, answering: false, lastOk: null })
  assert.equal(down.word, 'Console not answering')
  assert.doesNotMatch(down.meta, /left/)
  assert.equal(rigStation(status(), { state: 'running', steps: [] }, null, new Date(), { answering: false, lastOk: null }).word, 'Console not answering')
  assert.equal(rigStation(status(), { state: 'idle' }, null, new Date(), { answering: false, lastOk: null }).word, 'Ready') // nothing runs: nothing to say
})

test('a run the console\'s restart lost: seen running, then idle with no start', () => {
  const running = { state: 'running', started: 1764175920, hand: 'ser-2161' }
  let seen = rememberChain(null, running)
  assert.deepEqual(seen, { started: 1764175920, hand: 'ser-2161' })
  assert.equal(rememberChain(seen, null), seen) // not answering: keep it
  assert.equal(lostChain(seen, running), null)
  // It ended and the backend says how: nothing lost, nothing kept.
  assert.equal(rememberChain(seen, { state: 'done', started: 1764175920, ended: 1764179000 }), null)
  // The console restarted: it comes back idle, without a start.
  const idle = { state: 'idle' }
  seen = rememberChain(seen, idle)
  assert.deepEqual(lostChain(seen, idle), { started: 1764175920, hand: 'ser-2161' })
  assert.match(lostText(lostChain(seen, idle), 'hand'), /^The console restarted during hand ser-2161’s run \(started \d\d:\d\d[^)]*\)\. It did not finish\. Start again\.$/)
  assert.match(lostText(seen, 'rig'), /during the rig calibration/)
  assert.equal(lostChain(null, idle), null) // never seen running: nothing to say
  // The page opens on it.
  assert.equal(opensOn({ status: status({ due: true }), hand: idle, rig: null, run: null, handSeen: null, lostHand: true }), 'hand')
  assert.equal(opensOn({ status: status(), hand: idle, rig: idle, run: null, handSeen: null, lostRig: true }), 'rig')
})

test('the hand\'s ticks start again once the tower went on the plate after the first of them, from anywhere', () => {
  const t0 = Date.parse('2026-11-26T18:00:00')
  let prep = prepTick(prepOf(null), 'tower', true, t0)
  prep = prepTick(prep, 'mount', true, t0 + 60_000)
  assert.equal(prep.since, t0) // dated by its first tick
  const st = status({ calibrated_at: '2026-11-26T17:16:00', last_check: check([]) }) // the check at 17:40
  assert.equal(prepStale(prep, lastRigEvent(st, null)), false)
  // Calibrated again (from another tab or the CLI), or the rig's one button started: stale.
  assert.equal(prepStale(prep, lastRigEvent(status({ calibrated_at: '2026-11-26T18:20:00' }), null)), true)
  assert.equal(prepStale(prep, lastRigEvent(st, { state: 'running', started: t0 / 1000 + 300 })), true)
  // A restart of the console forgets the rig chain: not a reason to start again.
  assert.equal(prepStale(prep, lastRigEvent(st, { state: 'idle' })), false)
  assert.deepEqual(prepOf({ tower: true }), { since: null, ticks: {} }) // the older shape: no ticks
})

test('a camera\'s trouble as one plain line: lost, stale, else its last note', () => {
  assert.equal(cameraLine({ name: 'a', stale: null, lost: null, note: null }), null)
  assert.equal(cameraLine({ name: 'a', lost: { since: '17:52:03', why: 'not on USB' }, stale: null, note: 'lost at 17:52:03: not on USB' }), 'Lost since 17:52:03: not on USB.')
  assert.equal(cameraLine({ name: 'b', stale: 'no frame for 12 s', lost: null }), 'Its capture: no frame for 12 s.')
  assert.match(cameraLine({ name: 'b', note: 'lost at 17:52:03 (not on USB); found again at index 1 at 17:53:10: run Check cameras' }), /^Lost at .*found again/)
  assert.equal(cameraLine(undefined), null)
})

test('what a measurement takes, from its own blocks of poses', () => {
  const run = { state: 'running', kind: 'measure', progress: { steps: [{ name: 'N00-baseline', poses: 1, taken: 1 }, { name: 'N07-short', poses: 58, taken: 3 }, { name: 'N08-V', poses: 26, taken: 0 }, { name: 'ranges' }] } }
  assert.match(measurePlan(run), /^1 \+ 58 poses, then 26 held out to score them; /)
  assert.match(measurePlan(null), /^The poses, then the held-out poses/)
  const one = { state: 'running', kind: 'measure', progress: { steps: [{ name: 'N00-baseline', poses: 1, taken: 0 }] } }
  assert.match(measurePlan(one), /^1 poses; /)
})

test('the step pages poll the plate one read at a time, never on a bare timer', () => {
  // A bare 200 ms setInterval around /turntable stacked requests on a slow backend until they
  // held the browser's few connections and E-STOP's POST waited behind them.
  const src = readFileSync(new URL('../src/components/visual/VisualCalibrationView.tsx', import.meta.url), 'utf8')
  const timers = [...src.matchAll(/setInterval\(([\s\S]*?)\}, *\d+\)/g)].map((m) => m[1])
  assert.deepEqual(timers.filter((body) => /visualApi\.turntable\(/.test(body)), [])
  assert.match(src, /usePoll\(visualApi\.turntable, \{[\s\S]*?on: pageVisible && /)
})

test('a shared read asked for while one is in flight reads once more after it; the latest answer wins', async () => {
  const calls = []
  const written = []
  const read = sharedRead(() => new Promise((resolve, reject) => calls.push({ resolve, reject })), (v) => written.push(v))
  const settle = () => new Promise((r) => setTimeout(r, 0))
  const first = read.load()
  assert.equal(calls.length, 1)
  const scan = read.load() // a Scan while the first probe is under way: not its answer
  const again = read.load() // everyone asking meanwhile shares the one more read
  assert.equal(scan, again)
  assert.equal(calls.length, 1)
  calls[0].resolve('before the click')
  assert.equal(await first, 'before the click')
  await settle()
  assert.equal(calls.length, 2)
  calls[1].resolve('after the click')
  assert.equal(await scan, 'after the click')
  assert.deepEqual(written, ['before the click', 'after the click'])

  // A board picked while a probe is under way: that probe's older list is not written over it.
  const pending = read.load()
  read.overtake()
  calls[2].resolve('stale list')
  await pending
  assert.deepEqual(written, ['before the click', 'after the click'])
  // A failed read lets the next one start.
  const failed = read.load()
  calls[3].reject(new Error('port busy'))
  await assert.rejects(failed, /port busy/)
  read.load()
  assert.equal(calls.length, 5)
})

test('the debug drawer\'s Tab goes round it and the header\'s E-STOP, never locking E-STOP out', () => {
  const cycle = ['Close', 'Open', 'Check', 'E-STOP'] // the drawer's, then the header's E-STOP
  assert.equal(cycleFocus(cycle, 'Check', false), 'E-STOP') // after the drawer's last
  assert.equal(cycleFocus(cycle, 'E-STOP', false), 'Close') // and round again
  assert.equal(cycleFocus(cycle, 'Close', true), 'E-STOP') // Shift+Tab from the first
  assert.equal(cycleFocus(cycle, 'panel', false), 'Close') // from the drawer itself
  assert.equal(cycleFocus(cycle, 'panel', true), 'E-STOP')
  assert.equal(cycleFocus([], 'panel', false), null)
  const src = readFileSync(new URL('../src/components/visual/DebugDrawer.tsx', import.meta.url), 'utf8')
  assert.match(src, /\.btn-estop/)
  assert.doesNotMatch(src, /aria-modal="true"/) // the header outside it stays live
})

test('after E-STOP the plate says so, and only the operator\'s own clicks clear its latch', () => {
  // E-STOP latches the plate: a run's or a loop's moves are refused until a start or a manual move,
  // home, park or connect on the page clears it. A click sends the plate's estop_count as rendered
  // when clicked (not read after its awaits): an E-STOP pressed during a sweep's camera check refuses
  // the sweep's first move instead of being cleared by it.
  assert.equal(plateEstopNote({ estopped: true }), 'E-STOP active — the next start or manual move clears it')
  assert.equal(plateEstopNote({ estopped: false }), null)
  assert.equal(plateEstopNote(null), null)
  const read = (f) => readFileSync(new URL(`../src/components/${f}`, import.meta.url), 'utf8')
  const api = read('visual/api.ts')
  for (const [name, body] of [['connect', 'torque, operator'], ['home', 'hold, operator'], ['move', 'angle, hold, operator'], ['park', 'operator'], ['handChainStart', 'operator'], ['calibrateMotor', 'operator'], ['handRunStart', 'dry, check, operator'], ['rigChainStart', 'operator']])
    assert.match(api, new RegExp(`${name}: \\([^)]*operator\\?: number\\)[^\\n]*\\n?[^\\n]*json\\(\\{ ${body} \\}\\)`), name)
  assert.doesNotMatch(api, /operator = (true|false)/)
  const panel = read('rig/RigPanel.tsx')
  for (const call of ['move(a, false, t.estop_count)', 'park(t.estop_count)', 'home(false, t.estop_count)'])
    assert.ok(panel.includes(`visualApi.${call}`), call)
  assert.match(panel, /plateEstopNote\(t\)/)
  const view = read('visual/VisualCalibrationView.tsx')
  assert.match(view, /visualApi\.home\(true, tt\?\.estop_count\)/)          // the sweep's click
  assert.match(view, /visualApi\.move\(stop, true, tt\?\.estop_count\)/)    // the capture's
  assert.match(view, /setTt\(await visualApi\.move\(stop, true\)\);\n\s+s = await shoot/)   // the sweep's loop: never
  assert.doesNotMatch(view, /visualApi\.\w+\([^)]*\btrue\)\)?;? *\/\/ the click/)
  assert.match(view, /prev\.estopped === next\.estopped/)
  // The starts too: the count as rendered, never one read after the connect a start awaits first.
  assert.match(read('visual/MeasureJointRanges.tsx'), /handRunStart\(false, kind === "check", estopCount\)/)
  assert.match(read('visual/RigScreen.tsx'), /rigChainStart\(estopCount\)/)
  assert.match(read('visual/HandScreen.tsx'), /handChainStart\(tt\?\.estop_count\)/)
  assert.equal((view.match(/estopCount=\{tt\?\.estop_count\}/g) || []).length, 2)
  assert.match(read('visual/RigHandsView.tsx'), /estopCount=\{tt\?\.estop_count\}/)
  assert.doesNotMatch(read('visual/RigHandsView.tsx'), /visualApi\.connect\([^)]*estop_count/)   // an effect's connect
})

test('the one button takes 48 min, from one table, and the check is 12 poses in 8 of them', () => {
  assert.equal(CHAIN_TOTAL_MIN, 48)
  assert.deepEqual(CHAIN_MINUTES, { calibrate: 4, measure: 35, write: 1, check: 8 })
  assert.equal(CHECK_NOTE, '12 poses · about 8 min')
})

test('the held-out line never says undefined, with no pose scored too', () => {
  const none = { poses: 0, values: 0, rms: null, median: null, max: null, range95: null, joints: {} }
  const line = heldOutLine({ n: 0, n_all: 0, planned: 26, before: {}, after: {}, report: { board: none, fit: none, chosen: none },
    verdict: 'fail', why: 'only 0 of the 26 held-out poses were scored (needs 20): the accuracy cannot be told' })
  assert.ok(!line.includes('undefined') && !line.includes('NaN'), line)
  assert.match(line, /^Held-out accuracy \(0 of 26 poses, 0 values\): RMS – with the board’s ranges → – .*median –, worst –\. Not accepted: only 0/)
  const rep = { poses: 24, values: 400, rms: 1.4, median: 0.9, max: 4.0, range95: [1.2, 1.6], joints: {} }
  const ok = heldOutLine({ n: 24, n_all: 25, planned: 26, before: {}, after: {}, report: { board: { ...rep, rms: 4.0 }, fit: rep, chosen: rep },
    verdict: 'ok', joint_warn: { ring_pip: { rms: 9.5, level: 9.22 } } })
  assert.match(ok, /24 of 26 poses, 400 values\): RMS 4\.00° .* → 1\.40° .*95 % range 1\.20°–1\.60°\), median 0\.90°, worst 4\.00°/)
  assert.match(ok, /Above their own warn level: ring_pip 9\.50° \(over 9\.22°\)/)
  assert.match(acceptRule(null), /fewer than 20 .* above 3\.5°, and warns above 3°/)
})

test('a re-checked joint shows its latest look beside its first, and its limit how it is made', () => {
  const first = { n: 12, rms: 3.6, reference: 1.2, margin: 1.8, limit: 3.0, state: 'fail' }
  assert.equal(checkJointText({ ...first, rms: 3.4, first }), '3.40° ✕ (first 3.60°, re-checked)')
  assert.equal(checkJointText({ ...first, rms: 2.1, state: 'pass', first }), '2.10° (first 3.60°, re-checked)')
  assert.equal(checkJointText({ n: 4, rms: 1.0, reference: 1.2, margin: 1.8, state: 'not measured' }), '1.00° (not measured)')
  assert.equal(checkJointText(undefined, { rms: 1.5, max: 3.0 }), '1.5 / 3.0°')
  assert.equal(checkLimitText(first), '3.00° (1.20° + 1.80°)')
  assert.equal(checkLimitText({ n: 3, rms: null, reference: null, margin: 1.8, state: 'not measured' }), '–')
})

test('a live camera tile takes the turned frame’s shape, so the whole frame shows', () => {
  assert.deepEqual(turnedSize([1280, 720], 270), [720, 1280])
  assert.deepEqual(turnedSize([1280, 720], 90), [720, 1280])
  assert.deepEqual(turnedSize([1280, 720], 180), [1280, 720])
  assert.deepEqual(turnedSize([1280, 720], -90), [720, 1280])
  assert.equal(quarterTurn('nonsense'), 270)
  assert.equal(quarterTurn(null), 270)
  assert.equal(quarterTurn('90'), 90)
  assert.equal(quarterTurn(0), 0)
  assert.equal(quarterTurn(450), 90)
  assert.equal(cameraTileAspect([1280, 720], 270), 720 / 1280)
  assert.equal(cameraTileAspect([1280, 720], 0), 1280 / 720)
  assert.equal(cameraTileAspect([640, 480], 90), 480 / 640)
  assert.equal(cameraTileAspect(undefined, 270), 720 / 1280) // before the first frame: the stream's 1280×720
  assert.equal(cameraTileAspect([0, 0], 0), 1280 / 720)
})

test('the live camera canvas is laid over its tile and letterboxed, so its pixels never size (and crop) the tile', () => {
  const css = readFileSync(new URL('../src/components/visual/rigHands.css', import.meta.url), 'utf8')
  const rule = (sel) => {
    const m = css.match(new RegExp(`(^|\\n)${sel.replace('.', '\\.')}\\s*\\{([^}]*)\\}`))
    assert.ok(m, `${sel} rule`)
    return m[2]
  }
  const canvas = rule('.rh-cam-canvas')
  for (const d of [/position:\s*absolute/, /inset:\s*0/, /width:\s*100%/, /height:\s*100%/, /object-fit:\s*contain/])
    assert.match(canvas, d)
  const view = rule('.rh-cam-view')
  assert.match(view, /position:\s*relative/)
  assert.match(view, /max-height:\s*\d+vh/)
  const tsx = readFileSync(new URL('../src/components/visual/LiveCameras.tsx', import.meta.url), 'utf8')
  assert.match(tsx, /aspectRatio: cameraTileAspect\(/)
})

test('a done step reopens: it and the ticks resting on it untick, the list keeps its date', () => {
  const t0 = Date.parse('2026-11-28T10:00:00')
  let p = prepTick(prepOf(null), 'parked', true, t0)
  for (const id of ['tower', 'mount', 'cables']) p = prepTick(p, id, true, t0 + 1000)
  // The plate moved before the hand went on: Park again, the tower stays off.
  const r = prepRedo(p, 'parked')
  assert.deepEqual(r.ticks, { tower: true })
  assert.equal(r.since, t0)
  assert.equal(r.held, true)
  assert.deepEqual(prepRedo(p, 'tower').ticks, { parked: true })
  assert.deepEqual(prepRedo(p, 'mount').ticks, { parked: true, tower: true })
  assert.deepEqual(prepRedo(p, 'cables').ticks, { parked: true, tower: true, mount: true })
  assert.equal(prepRedo(p, 'mount').held, undefined) // only Park is held
  assert.deepEqual(prepLeft({ ...prepRedo(p, 'mount').ticks, connected: true }), ['mount', 'cables'])
  // Every step a redo reaches comes later on the list.
  for (const [id, after] of Object.entries(PREP_AFTER))
    for (const a of after) assert.ok(['parked', 'tower', 'mount', 'cables', 'connected'].indexOf(a) > ['parked', 'tower', 'mount', 'cables', 'connected'].indexOf(id))
  // The hold is kept by the browser, and an older list without it reads as not held.
  assert.equal(prepOf(JSON.parse(JSON.stringify(r))).held, true)
  assert.equal(prepOf({ since: t0, ticks: {} }).held, undefined)
})

test('a reopened Park stays open while the plate still reads parked, until it is seen away or Park is pressed', () => {
  const t = (angle, torque = false, connected = true) => ({ connected, torque, angle })
  assert.equal(plateAt(t(180.5), 180), 'parked')
  assert.equal(plateAt(t(180.5, true), 180), 'unknown') // torqued: not let go
  assert.equal(plateAt(t(177), 180), 'unknown') // between the tolerance and twice it: jitter, not away
  assert.equal(plateAt(t(176), 180), 'unknown')
  assert.equal(plateAt(t(175.9), 180), 'away')
  assert.equal(plateAt(t(null), 180), 'unknown')
  assert.equal(plateAt(t(180, false, false), 180), 'unknown')

  const t0 = Date.parse('2026-11-28T10:00:00')
  const fresh = prepOf(null)
  const ticked = prepAuto(fresh, 'parked', t0)
  assert.equal(ticked.ticks.parked, true) // the console ticks it
  assert.equal(prepAuto(ticked, 'parked'), ticked) // nothing to do: the same list
  // The tick never drops by itself: the plate turns while the hand goes on (176°) and for the cables.
  assert.equal(prepAuto(ticked, 'away'), ticked)
  // Reopened at the park: the rule doesn't tick it straight back.
  const reopened = prepRedo(ticked, 'parked')
  assert.equal(prepAuto(reopened, 'parked'), reopened)
  assert.equal(prepAuto(reopened, 'unknown'), reopened)
  // Seen away, then back: ticked again.
  const away = prepAuto(reopened, 'away')
  assert.equal(away.held, undefined)
  assert.equal(away.ticks.parked, undefined)
  assert.equal(prepAuto(away, 'parked').ticks.parked, true)
  // Or Park pressed (or It is parked): ticked, the hold ends.
  const pressed = prepTick(reopened, 'parked', true)
  assert.equal(pressed.ticks.parked, true)
  assert.equal(pressed.held, undefined)
  // Another tick while held keeps the hold.
  assert.equal(prepTick(reopened, 'tower', true).held, true)
})

test('one board is one candidate: its two CDC ports, the held one pinned', () => {
  const b = (device, over = {}) => ({ device, ports: [device], kind: 'oh_board', side: 'right', hand_id: 'ser-6653', serial: 'ser-6653', board_id: '4CF3086AAA2B2B62', model_name: 'orcahand-right', busy: false, held_by_console: false, ...over })
  const rig = ['/dev/cu.usbmodem1101', '/dev/cu.usbmodem1103']
  // As /api/boards listed it on 28 Nov: the rig's two ports, the session's port, the board's other CDC.
  const live = [
    b('/dev/cu.usbmodem1101', { hand_id: null, serial: null, board_id: null, side: null, busy: true, role: 'rig' }),
    b('/dev/cu.usbmodem1103', { hand_id: 'rig-2', serial: 'rig-2', board_id: '2F3893D7AA2D2D00', role: 'rig' }),
    b('/dev/cu.usbmodem3101', { held_by_console: true }),
    b('/dev/cu.usbmodem3103', { role: 'hand' }),
  ]
  const one = handBoards(live, rig)
  assert.equal(one.length, 1)
  assert.equal(one[0].device, '/dev/cu.usbmodem3101') // the port the session holds
  assert.deepEqual(one[0].ports, ['/dev/cu.usbmodem3101', '/dev/cu.usbmodem3103'])
  assert.equal(one[0].held_by_console, true)
  assert.equal(one[0].busy, false)
  // Not held: the pinned port, else a free one.
  const free = [b('/dev/cu.usbmodem3101', { busy: true }), b('/dev/cu.usbmodem3103')]
  assert.equal(handBoards(free, [])[0].device, '/dev/cu.usbmodem3103')
  assert.equal(handBoards(free, [], '/dev/cu.usbmodem3101')[0].device, '/dev/cu.usbmodem3101')
  // A rig board is never offered, even off the rig's own device list.
  assert.deepEqual(handBoards(live, []).map((x) => x.device), ['/dev/cu.usbmodem3101'])

  // Two boards are two candidates, even with one hand serial (two MCU ids).
  const two = handBoards([b('/dev/cu.usbmodem3101'), b('/dev/cu.usbmodem5101', { board_id: 'AAAA', serial: 'ser-7000', hand_id: 'ser-7000' }), b('/dev/cu.usbmodem5103', { board_id: 'BBBB' })], [])
  assert.deepEqual(two.map((x) => x.device), ['/dev/cu.usbmodem3101', '/dev/cu.usbmodem5101', '/dev/cu.usbmodem5103'])

  // No MCU id: grouped by the hand serial; an unprovisioned port with neither stands alone.
  const noId = handBoards([
    b('/dev/cu.usbmodem3101', { board_id: null, held_by_console: true }),
    b('/dev/cu.usbmodem3103', { board_id: null }),
    b('/dev/cu.usbmodem7101', { board_id: null, serial: null, hand_id: null }),
    b('/dev/cu.usbmodem7103', { board_id: null, serial: null, hand_id: null }),
  ], [])
  assert.deepEqual(noId.map((x) => [x.device, x.ports.length]), [['/dev/cu.usbmodem3101', 2], ['/dev/cu.usbmodem7101', 1], ['/dev/cu.usbmodem7103', 1]])
})

test('the overlay switched on says what hides it, and switching it on shows it', () => {
  const view = (mode, hand = 1, tiles = 1) => ({ mode, fade: 0, layers: { hand: { color: '#fff', opacity: hand }, tiles: { color: '#fff', opacity: tiles } } })
  assert.equal(overlayHidden(view('overlay'), 'hand'), null)
  assert.match(overlayHidden(view('camera'), 'hand'), /camera/)
  assert.match(overlayHidden(view('seg'), 'hand'), /segmentation/)
  assert.equal(overlayHidden(view('seg-model'), 'hand', true), null) // the pose step's own segmentation
  assert.match(overlayHidden(view('overlay', 0), 'hand'), /hand layer/)
  assert.equal(overlayHidden(view('overlay', 0), 'tiles'), null)
  const shown = overlayShownIn(view('camera', 0), 'hand')
  assert.equal(shown.mode, 'overlay')
  assert.equal(shown.layers.hand.opacity, 1)
  assert.equal(shown.fade, 0)
  assert.equal(overlayHidden(shown, 'hand'), null)
  assert.equal(overlayShownIn(view('camera', 0.4), 'hand').layers.hand.opacity, 0.4) // a chosen fade stays
})

test('a hand without a motor calibration is drawn open; a calibrated one follows its joints', () => {
  const joints = [{ id: 'wrist' }, { id: 'index_mcp' }]
  assert.deepEqual(overlayPose(false, joints), { wrist: 0, index_mcp: 0 })
  assert.equal(overlayPose(true, joints), null)
  assert.equal(overlayPose(null, joints), null) // no motor session: nothing to say, the stream
  assert.equal(overlayPose(false, undefined), null)
})

test('the tower list gates Calibrate and Check: Park by the console, three ticks by hand, Redo and a hand on the plate reopen', () => {
  const t0 = Date.parse('2026-11-28T10:00:00')
  const left = (p) => prepLeft(p.ticks, TOWER_PREP)
  let p = prepAuto(prepOf(null), 'parked', t0)
  assert.deepEqual(left(p), ['hand', 'seated', 'clear'])
  assert.equal(towerGateHint(left(p)), 'Tick the 3 items above first.')
  assert.deepEqual(towerGate(left(p)), { calibrate: false, check: false })
  assert.equal(towerGateHint(left(prepTick(prepTick(p, 'hand', true, t0), 'seated', true, t0))), 'Tick the 1 item above first.')
  for (const id of ['hand', 'seated', 'clear']) p = prepTick(p, id, true, t0 + 1000)
  assert.deepEqual(left(p), [])
  assert.equal(towerGateHint(left(p)), null)
  assert.deepEqual(towerGate(left(p)), { calibrate: true, check: true })
  // Ticked by hand, not parked: the gate waits for Park.
  const unparked = prepTick(prepTick(prepTick(prepOf(null), 'hand', true, t0), 'seated', true, t0), 'clear', true, t0)
  assert.match(towerGateHint(left(unparked)), /^Park the plate/)
  // Check takes its photo where the plate is: the plate unread (no Park tick) blocks only Calibrate.
  assert.deepEqual(towerGate(left(unparked)), { calibrate: false, check: true })
  // The tower is seated on the parked plate: redoing Park or the hand reopens the seat and the path.
  assert.deepEqual(prepRedo(p, 'parked', TOWER_PREP_AFTER).ticks, { hand: true })
  assert.equal(prepRedo(p, 'parked', TOWER_PREP_AFTER).held, true)
  assert.deepEqual(prepRedo(p, 'seated', TOWER_PREP_AFTER).ticks, { parked: true, hand: true })
  assert.deepEqual(redoes('hand', TOWER_PREP_AFTER), ['hand', 'seated', 'clear'])
  for (const [id, after] of Object.entries(TOWER_PREP_AFTER))
    for (const a of after) assert.ok(TOWER_PREP.indexOf(a) > TOWER_PREP.indexOf(id))
  // A hand run started after the first tick (the one button's or the debug steps'): the list is stale.
  assert.equal(lastHandEvent(null, null), null)
  assert.equal(lastHandEvent({ started: t0 / 1000 + 60 }, { started: t0 / 1000 - 60 }), t0 + 60_000)
  assert.equal(prepStale(p, lastHandEvent({ started: t0 / 1000 + 60 }, null)), true)
  assert.equal(prepStale(p, lastHandEvent({ started: t0 / 1000 - 60 }, null)), false)
})

test("a rig calibration's tower seat comes from its solve's mounting_found warning", () => {
  const chain = (rot, cam) => ({
    steps: [
      { name: 'camera_sweep', result: cam === undefined ? null : { warnings: cam } },
      { name: 'rotation_sweep', result: rot === undefined ? null : { warnings: rot } },
    ],
  })
  const found = (n, side0) => ({ code: 'mounting_found', severity: 'info', message: `Tower mounted at ${n}°: side 0 faces the camera at ${side0}°.` })
  assert.equal(towerSeatOf(chain([found(180, 0)])), 180) // 28 Nov: side 0 to the camera at plate 0
  assert.equal(towerSeatOf(chain([found(0, 180)])), 0) // 26 Nov: as the CAD, at the park
  assert.equal(towerSeatOf(chain([{ code: 'residual_high', message: 'The fit is 2 px' }, found(270, 270)])), 270)
  assert.equal(towerSeatOf(chain(undefined, [found(90, 90)])), 90) // the rotation solve never ran: the camera solve's
  assert.equal(towerSeatOf(chain([found(0, 180)], [found(180, 0)])), 0) // the rotation solve's wins
  const unusual = { code: 'mounting_unusual', message: 'The tower sits at 40°, not at one of the mountings.' }
  assert.equal(towerSeatOf(chain([unusual])), null)
  assert.equal(towerSeatOf(chain([unusual], [found(0, 180)])), null) // the rotation solve said it: off the seats, not the camera solve's 0
  assert.equal(towerSeatOf(chain(['a plain string warning'])), null)
  assert.equal(towerSeatOf({ steps: [] }), null)
  assert.equal(towerSeatOf(null), null)
})
