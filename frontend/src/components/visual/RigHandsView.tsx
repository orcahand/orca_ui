// Setup › Rig & hands: the camera rig and the hands measured on it. Two stations always in view
// (the rig: calibrated, due, last check, drift; the hand: its state), one screen with whatever needs
// doing now, and every step on its own in the Debug steps drawer (VisualCalibrationView, unchanged
// step pages). The page opens on the rig when it wants doing, else on the hand.

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useAppStore } from "../../state/appStore";
import { isOperationActive, useOperationStore } from "../../state/operationStore";
import { SetupTabs } from "../setup/SetupTabs";
import { usePageVisible } from "../common/usePageVisible";
import { DebugDrawer } from "./DebugDrawer";
import { HandPrepare, HandRunning, startBlocked, Verdict } from "./HandScreen";
import { visualApi, type ChainSummary, type HandChain, type RigInfo } from "./api";
import { STEPS, type StepId } from "./instructions";
import { useHandChain, useHandRun } from "./MeasureJointRanges";
import { useRigMissing } from "./missing";
import { clearPrep, store, stored, useLostChain, useRigChain, useRigStatus, useTurntable } from "./rigHandsData";
import { chainBusy, consoleAnswering, handStation, lastHandEvent, lastRigEvent, lostText, opensOn, rigNeedsWork, rigStation, verdictUnseen, type Screen, type Station } from "./rigHandsModel";
import { Note, Pill } from "./rigHandsUi";
import { RigScreen } from "./RigScreen";
import { VisualCalibrationView } from "./VisualCalibrationView";
import "./rigHands.css";

const CHAIN_SEEN_KEY = "orca-ui.visual-calibration.chain-seen"; // the one button's run whose verdict was closed
const RIG_SEEN_KEY = "orca-ui.rig-hands.rig-seen"; // the rig calibration whose result was closed
// The one buttons seen running, to tell a run the console's restart lost (it comes back idle).
const HAND_LIVE_KEY = "orca-ui.rig-hands.hand-chain-seen-running";
const RIG_LIVE_KEY = "orca-ui.rig-hands.rig-chain-seen-running";

/** A chain that ended without its summary (the summary failed): its verdict from its own state. */
function fallbackSummary(chain: HandChain): ChainSummary {
  const step = chain.steps?.find((s) => s.name === chain.failed_step);
  const of = (name: string) => chain.steps?.find((s) => s.name === name);
  return {
    verdict: chain.state === "stopped" ? "stopped" : chain.state === "done" ? "pass" : "fail",
    failed_step: chain.failed_step ?? null,
    reason: chain.reason ?? null,
    next: step ? `${step.label}: ${chain.reason ?? chain.state}.` : (chain.reason ?? `The steps ${chain.state}.`),
    results: null,
    missing: [],
    recorded: [],
    board: { state: of("write")?.state ?? "todo", reason: of("write")?.reason ?? null },
    check: { state: of("check")?.state ?? "todo", reason: of("check")?.reason ?? null },
  };
}

function StationButton({
  n,
  title,
  station,
  current,
  onClick,
}: {
  n: number;
  title: ReactNode;
  station: Station;
  current: boolean;
  onClick: () => void;
}) {
  return (
    <button
      className={`rh-station${current ? " current" : ""}`}
      data-tone={station.tone}
      aria-current={current ? "step" : undefined}
      onClick={onClick}
    >
      <span className="rh-station-num">{n}</span>
      <span className="rh-station-body">
        <span className="rh-station-title">
          {title} <Pill tone={station.tone}>{station.word}</Pill>
        </span>
        {station.meta && <span className="rh-station-meta">{station.meta}</span>}
      </span>
    </button>
  );
}

export function RigHandsView() {
  const visible = usePageVisible();
  const missing = useRigMissing((s) => s.missing);
  const handId = useAppStore((s) => s.handInfo?.hand?.id ?? null);
  const op = useOperationStore((s) => s.operation);
  const [rig, setRig] = useState<RigInfo | null>(null);
  const [rigError, setRigError] = useState<string | null>(null);
  useEffect(() => {
    visualApi.rig().then(setRig, (e: Error) => setRigError(e.message));
  }, []);

  const rigStatus = useRigStatus();
  const { status } = rigStatus;
  const rigChain = useRigChain(visible);
  const [chain, refreshChain, chainHealth] = useHandChain(visible);
  const [run, refreshRun, runHealth] = useHandRun(visible);
  // Two polls in a row unanswered, or the live link down: a run's view says so and stops its clock.
  const wsConnected = useAppStore((s) => s.wsConnected);
  const handAnswering = consoleAnswering(wsConnected, chainHealth.misses, runHealth.misses);
  const handLastOk = chainHealth.lastOk;
  const rigAnswering = consoleAnswering(wsConnected, rigChain.health.misses);
  const [screen, setScreen] = useState<Screen | null>(null);
  const [debugStep, setDebugStep] = useState<StepId | null>(null);
  const [drawer, setDrawer] = useState(false);
  const debugButton = useRef<HTMLButtonElement>(null); // the drawer gives the focus back to it
  const [chainSeen, setChainSeen] = useState<number | null>(() => stored<number | null>(CHAIN_SEEN_KEY, null));
  const [rigSeen, setRigSeen] = useState<number | null>(() => stored<number | null>(RIG_SEEN_KEY, null));

  // Opened on whatever runs, else the rig when it wants doing, else the hand; once, then the operator's.
  const [lostHand, closeLostHand] = useLostChain(HAND_LIVE_KEY, chain);
  const [lostRig, closeLostRig] = useLostChain(RIG_LIVE_KEY, rigChain.chain);
  const opening =
    rigChain.available === null
      ? null
      : opensOn({ status, hand: chain, rig: rigChain.chain, run, handSeen: chainSeen, lostHand: !!lostHand, lostRig: !!lostRig });
  useEffect(() => {
    if (screen === null && (opening !== null || rigStatus.unread)) setScreen(opening ?? "rig");
  }, [screen, opening, rigStatus.unread]);
  const shown: Screen = screen ?? "rig";

  // Running until its verdict is made (the state turns before the summary is written).
  const handRunning = !!chain && chain.state !== "idle" && !chain.ended;
  const rigRunning = chainBusy(rigChain.chain);
  const verdictShown = verdictUnseen(chain, chainSeen);
  const summary = chain ? (chain.summary ?? fallbackSummary(chain)) : null;
  const [prepEpoch, setPrepEpoch] = useState(0); // a new one starts the hand's list again
  const wasRigRunning = useRef(false);
  useEffect(() => {
    if (wasRigRunning.current && !rigRunning) {
      rigStatus.refresh(); // a calibration that ended: its dates, and the seat it found
      visualApi.rig().then(setRig, () => undefined);
    }
    wasRigRunning.current = rigRunning;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rigRunning]);
  // Both screens: a start sends the plate's E-STOP count as rendered at the click.
  const [tt, setTt] = useTurntable(visible && !debugStep && !verdictShown, handRunning ? 1000 : 1500);
  // On the hand screen and the idle rig screen the plate is connected read-only (torque off), so its
  // angle is known: Park ticks itself on both lists.
  const ttConnected = tt?.connected ?? null;
  const readPlate =
    (shown === "hand" && !handRunning) || (screen === "rig" && rigChain.available !== null && !rigRunning && !handRunning);
  useEffect(() => {
    if (readPlate && ttConnected === false) visualApi.connect(false).then(setTt, () => undefined);
  }, [readPlate, ttConnected, setTt]);

  const closeVerdict = () => {
    setChainSeen(chain?.started ?? null);
    store(CHAIN_SEEN_KEY, chain?.started ?? null);
  };
  const closeRig = (started: number | null) => {
    setRigSeen(started);
    store(RIG_SEEN_KEY, started);
  };
  const openStep = useCallback((step: StepId) => {
    setDrawer(false);
    setPageStep(null);
    setDebugStep(step);
  }, []);
  // The tower goes on the plate for a check or a calibration: the hand's ticks start again after.
  const checkRig = () => {
    clearPrep();
    setPrepEpoch((n) => n + 1);
    rigStatus.check();
  };
  const refreshHand = () => {
    refreshChain();
    refreshRun();
  };

  const rigBusy =
    handRunning || run?.state === "running"
      ? "A hand is being measured on the rig: check or calibrate the rig once that has ended."
      : null;
  const rig1 = rigStation(
    status,
    rigChain.chain,
    run?.state === "running" ? run.progress?.drift : null,
    new Date(),
    { answering: rigAnswering, lastOk: rigChain.health.lastOk },
    lostRig,
  );
  const hand2: Station = handStation({
    chain,
    run,
    op: isOperationActive(op) ? op : null,
    verdict: verdictShown ? summary : null,
    now: Date.now() / 1000,
    answering: handAnswering,
    lastOk: handLastOk,
    lost: lostHand,
  });

  const [stopping, setStopping] = useState(false);
  const [handError, setHandError] = useState<string | null>(null); // Stop's or Start's
  const stopChain = () => {
    setStopping(true);
    setHandError(null);
    visualApi
      .handChainStop()
      .catch((e: Error) => setHandError(e.message))
      .finally(() => {
        setStopping(false);
        refreshHand();
      });
  };

  // The step page moves on by itself (its Next): the bar names the step it shows.
  const [pageStep, setPageStep] = useState<StepId | null>(null);
  const debugTitle = debugStep ? STEPS.find((s) => s.id === (pageStep ?? debugStep))?.title : null;
  const blocked = startBlocked(chain, run, rigRunning, op);
  const rigNote =
    status && rigNeedsWork(status)
      ? !status.calibrated_at
        ? "The rig is not calibrated."
        : status.due
          ? "The rig calibration is due."
          : "The last rig check warned."
      : null;

  return (
    <>
      <SetupTabs />
      <section className="rh">
        <div className="rh-stations">
          <StationButton
            n={1}
            title="Rig"
            station={rig1}
            current={!debugStep && shown === "rig"}
            onClick={() => {
              setDebugStep(null);
              setScreen("rig");
            }}
          />
          <StationButton
            n={2}
            title={
              <>
                Hand {(chainBusy(chain) ? chain!.hand : handId) && <span className="rh-num">{chainBusy(chain) ? chain!.hand : handId}</span>}
              </>
            }
            station={hand2}
            current={!debugStep && shown === "hand"}
            onClick={() => {
              setDebugStep(null);
              setScreen("hand");
            }}
          />
          <button
            ref={debugButton}
            className="rh-debug-btn"
            onClick={() => setDrawer(true)}
            title="Every step on its own, for debugging"
            aria-haspopup="dialog"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4z" />
            </svg>
            Debug steps
          </button>
        </div>

        {missing && (
          <div className="rh-note err" role="alert">
            <span className="rh-note-ic">✕</span>
            <div>
              <b>Missing on this computer.</b> {missing.message} Then restart orca-ui and reload this page.
            </div>
          </div>
        )}
        {rigError && !missing && (
          <div className="rh-note err" role="alert">
            <span className="rh-note-ic">✕</span>
            <div>The rig can’t be read: {rigError}</div>
          </div>
        )}

        {debugStep ? (
          <div className="rh-debug-bar">
            <button className="btn btn-secondary btn-sm" onClick={() => setDebugStep(null)}>
              ← Rig &amp; hands
            </button>
            <span>
              Debug step: <b>{debugTitle}</b>. The big buttons on Rig &amp; hands run these for you.
            </span>
            <button className="rh-link" onClick={() => setDrawer(true)}>
              All steps
            </button>
          </div>
        ) : shown === "rig" ? (
          <RigScreen
            rig={rig}
            status={status}
            unread={rigStatus.unread}
            check={checkRig}
            checking={rigStatus.checking}
            checkError={rigStatus.checkError}
            rigBusy={rigBusy}
            chain={rigChain.chain}
            chainAvailable={rigChain.available}
            lost={lostRig}
            closeLost={closeLostRig}
            answering={rigAnswering}
            lastOk={rigChain.health.lastOk}
            refreshChain={() => {
              rigChain.refresh();
              rigStatus.refresh();
            }}
            seen={rigSeen}
            onSeen={(started) => {
              closeRig(started);
              rigStatus.refresh();
            }}
            onMeasure={() => setScreen("hand")}
            onDebug={() => setDrawer(true)}
            estopCount={tt?.estop_count}
            tt={tt}
            setTt={setTt}
            handEvent={lastHandEvent(chain, run)}
          />
        ) : handRunning && chain ? (
          <HandRunning
            chain={chain}
            run={run}
            rig={rig}
            tt={tt}
            op={op}
            onStop={stopChain}
            stopping={stopping || chain.state === "stopping"}
            error={handError}
            answering={handAnswering}
            lastOk={handLastOk}
          />
        ) : verdictShown && chain ? (
          <Verdict
            chain={chain}
            summary={summary!}
            onNext={() => {
              closeVerdict();
              clearPrep();
            }}
            onDebug={(step) => {
              closeVerdict();
              openStep(step);
            }}
          />
        ) : (
          <>
            {lostHand && (
              <Note tone="err">
                {lostText(lostHand, "hand")}{" "}
                <button className="rh-link" onClick={closeLostHand}>
                  OK
                </button>
              </Note>
            )}
            <HandPrepare
              key={prepEpoch}
              rig={rig}
              tt={tt}
              setTt={setTt}
              blocked={blocked}
              rigNote={rigNote}
              onStarted={() => {
                setHandError(null);
                closeLostHand();
                refreshHand();
              }}
              onStartError={setHandError}
              onDebug={openStep}
              onRig={() => setScreen("rig")}
              rigEvent={lastRigEvent(status, rigChain.chain)}
            />
          </>
        )}
      </section>
      {debugStep && (
        <VisualCalibrationView
          key={debugStep}
          initialStep={debugStep}
          live={{ handRun: run, refreshHandRun: refreshRun, chain, rigChain: rigChain.chain }}
          onStep={setPageStep}
        />
      )}
      <DebugDrawer
        open={drawer}
        onClose={() => setDrawer(false)}
        onOpen={openStep}
        rig={rig}
        status={status}
        run={run}
        check={checkRig}
        checking={rigStatus.checking}
        checkError={rigStatus.checkError}
        checkBlocked={rigBusy}
        returnFocus={debugButton}
      />
    </>
  );
}
