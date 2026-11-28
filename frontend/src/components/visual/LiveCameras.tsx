// Both rig cameras side by side, live from the backend's one stream (backendCamera.ts), each turned
// as the step pages last turned it (the same stored turn), with its letter, a live mark and an
// optional line over the bottom of the image. No overlay: the debug steps draw the model.
// Each tile shows the camera's whole frame: the tile takes the turned frame's shape (capped in
// height by rigHands.css) and the canvas is laid over it and letterboxed, never cropped.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { usePageVisible } from "../common/usePageVisible";
import { visualApi, type CamerasState } from "./api";
import { useCameraFeeds, type CameraFeed } from "./backendCamera";
import { usePoll } from "./rigHandsData";
import { cameraLine, cameraTileAspect, quarterTurn, turnedSize } from "./rigHandsModel";

const CAMERAS_MS = 5000;

const ROTATIONS_KEY = "orca-ui.visual-calibration.rotations"; // per camera (VisualCalibrationView.tsx)
const ROTATION_KEY = "orca-ui.visual-calibration.rotation"; // the single turn of before

export const CAMERA_PLACE: Record<string, string> = {
  a: "low, almost level",
  b: "high, looking down 45°",
};

function turnOf(camera: string): number {
  try {
    const all = JSON.parse(localStorage.getItem(ROTATIONS_KEY) ?? "{}") as Record<string, number>;
    return quarterTurn(all[camera] ?? JSON.parse(localStorage.getItem(ROTATION_KEY) ?? "270"));
  } catch {
    return 270;
  }
}

function Frame({ feed, turn }: { feed: CameraFeed; turn: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let raf = 0;
    const draw = () => {
      raf = 0;
      const v = feed.frame;
      const c = canvas.current;
      const ctx = c?.getContext("2d");
      if (!v || !c || !ctx) return;
      const [w, h] = turnedSize([v.width, v.height], turn);
      if (c.width !== w || c.height !== h) {
        c.width = w;
        c.height = h;
      }
      ctx.setTransform(1, 0, 0, 1, w / 2, h / 2);
      ctx.rotate((turn * Math.PI) / 180);
      ctx.drawImage(v, -v.width / 2, -v.height / 2);
    };
    const off = feed.listen(() => {
      if (!raf) raf = requestAnimationFrame(draw);
    });
    draw();
    return () => {
      off();
      cancelAnimationFrame(raf);
    };
  }, [feed, turn]);
  return <canvas ref={canvas} className="rh-cam-canvas" />;
}

export function LiveCameras({
  cameras,
  on = true,
  foot,
  caption,
}: {
  cameras: string[];
  on?: boolean;
  foot?: (camera: string) => ReactNode; // over the bottom of the image
  caption?: (camera: string) => ReactNode; // under it; default: where the camera sits
}) {
  const visible = usePageVisible();
  const { feeds, sizes, errors } = useCameraFeeds(cameras, on && visible);
  // What the backend says of each camera (lost, stale, found again), as a line under it.
  const [held, setHeld] = useState<CamerasState | null>(null);
  usePoll(visualApi.cameras, { onValue: setHeld, ms: CAMERAS_MS, on: on && visible && cameras.length > 0 });
  if (!cameras.length) return null;
  return (
    <div className="rh-cams">
      {cameras.map((c) => {
        const live = !!feeds[c] && !!sizes[c] && !errors[c];
        const line = cameraLine(held?.cameras.find((x) => x.name === c));
        const turn = turnOf(c);
        return (
          <figure key={c} className="rh-cam">
            <div className="rh-cam-view" style={{ aspectRatio: cameraTileAspect(sizes[c], turn) }}>
              {live ? <Frame feed={feeds[c]} turn={turn} /> : <span className="rh-cam-letter">{c.toUpperCase()}</span>}
              <span className="rh-cam-badge">{c.toUpperCase()}</span>
              {live && <span className="rh-cam-live">live</span>}
              {!live && (
                <span className={`rh-cam-wait${errors[c] ? " warn" : ""}`}>
                  {errors[c] ?? (on ? `opening camera ${c.toUpperCase()}…` : "")}
                </span>
              )}
              {foot && <div className="rh-cam-foot">{foot(c)}</div>}
            </div>
            <figcaption className="rh-cam-cap">
              {caption ? caption(c) : `Camera ${c.toUpperCase()}, ${CAMERA_PLACE[c] ?? ""}`}
              {line && <span className="rh-cam-note">{line}</span>}
            </figcaption>
          </figure>
        );
      })}
    </div>
  );
}
