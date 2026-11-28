// Why a step page's model overlay, switched on, still draws nothing: the camera views' own View
// panel (one for every step, kept by the browser) can show the camera only, a segmentation, or
// the overlay's layer at 0 %. The overlay switch and the View panel are separate controls, so the
// page says which one hides it and offers the fix (VisualCalibrationView.tsx).

export type OverlayMode = "camera" | "overlay" | "seg" | "seg-model";

/** What the overlay draws on this step: the tiles (rig steps) or the hand URDF (hand steps). */
export type OverlayLayer = "tiles" | "hand";

export interface OverlayViewLike {
  mode: OverlayMode;
  layers: Record<string, { opacity: number }>;
}

/** Why the View panel hides the overlay that is switched on, or null when it shows it. `seg`: the
 * step has a segmentation to show (the pose estimate's), so a segmentation View is a choice. */
export function overlayHidden(view: OverlayViewLike, layer: OverlayLayer, seg = false): string | null {
  if (view.mode === "camera") return "the camera views’ View is set to “camera” only";
  if (view.mode === "seg" || view.mode === "seg-model")
    return seg ? null : "the camera views’ View shows the segmentation";
  if ((view.layers[layer]?.opacity ?? 1) <= 0) return `the ${layer} layer is at 0 % in View`;
  return null;
}

/** The View that shows the overlay: camera + overlay, and the layer at full if it was at 0. */
export function overlayShownIn<V extends OverlayViewLike>(view: V, layer: OverlayLayer): V {
  const l = view.layers[layer];
  return {
    ...view,
    mode: "overlay",
    layers: l && l.opacity <= 0 ? { ...view.layers, [layer]: { ...l, opacity: 1 } } : view.layers,
  };
}

/** The joint angles to draw the hand at, or null for its live stream: a hand without a motor
 * calibration has no joint angles worth drawing (its estimate is the raw motors through a default
 * map), so it is drawn at the URDF's zero, the open hand, which is enough to check the mount. */
export function overlayPose(
  motorsCalibrated: boolean | null | undefined,
  joints: { id: string }[] | null | undefined,
): Record<string, number> | null {
  if (motorsCalibrated !== false || !joints) return null;
  return Object.fromEntries(joints.map((j) => [j.id, 0]));
}
