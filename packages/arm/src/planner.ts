// Detections -> push strokes (BUILD_SPEC 6.8 "Push strokes"). Pure geometry.
// Plate coordinates: origin front-left, x right, y toward the back, z up, mm; the
// plate surface is z = 0 once the plate frame is calibrated. Push direction is -y
// (toward the front edge and the ramp). Largest part first. Every waypoint is
// checked BEFORE any motion: finite, floor (z >= floorZ), workspace box and
// reachability. Any failure throws UnsafePlanError, and the result is needs_demo.
import type { Footprint } from '@print-farm/shared';
import type { PushConfig, Workspace } from './config.ts';
import type { Vec3 } from './kinematics.ts';

export interface Stroke {
  x: number;
  waypoints: [Vec3, Vec3, Vec3, Vec3]; // above start, down behind part, pushed, lifted
}

export class UnsafePlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafePlanError';
  }
}

/** One pass for a narrow part; wider parts get passes spaced at most 0.8 x pusher width. */
export function passes(d: Footprint, pusherWidthMm: number): number[] {
  if (d.wMm <= pusherWidthMm) return [d.xMm + d.wMm / 2];
  const step = 0.8 * pusherWidthMm;
  const first = d.xMm + pusherWidthMm / 2;
  const last = d.xMm + d.wMm - pusherWidthMm / 2;
  const n = Math.ceil((last - first) / step) + 1;
  return Array.from({ length: n }, (_, i) => first + ((last - first) * i) / (n - 1));
}

export function planStrokes(
  detections: Footprint[],
  cfg: PushConfig,
  maxPartHeightMm: number,
  plateZ: number
): Stroke[] {
  const travelZ = plateZ + maxPartHeightMm + cfg.safeMarginMm + cfg.dryRunLiftMm;
  const pushZ = plateZ + cfg.pushClearanceMm + cfg.dryRunLiftMm;
  const order = [...detections].sort((a, b) => b.wMm * b.hMm - a.wMm * a.hMm);
  const strokes: Stroke[] = [];
  for (const d of order)
    for (const x of passes(d, cfg.pusherWidthMm)) {
      const yStart = d.yMm + d.hMm + cfg.startMarginMm; // behind the part
      const yEnd = -cfg.overshootMm; // past the plate's front edge
      strokes.push({
        x,
        waypoints: [
          [x, yStart, travelZ],
          [x, yStart, pushZ],
          [x, yEnd, pushZ],
          [x, yEnd, travelZ],
        ],
      });
    }
  return strokes;
}

/** Throws UnsafePlanError on the first waypoint that fails any check. Every check is
 *  written as "must be inside" so NaN (which compares false both ways) never passes. */
export function validateStrokes(
  strokes: Stroke[],
  ws: Workspace,
  floorZ: number,
  reachable: (p: Vec3) => boolean
) {
  strokes.forEach((s, si) =>
    s.waypoints.forEach((p, i) => {
      const where = `Waypoint ${i + 1} of stroke ${si + 1}`;
      if (!Number.isFinite(floorZ) || !p.every(Number.isFinite))
        throw new UnsafePlanError(`${where} is not a finite point (plate frame unknown?).`);
      if (!(p[2] >= floorZ))
        throw new UnsafePlanError(
          `${where} is below the floor (z=${p[2].toFixed(2)} < ${floorZ}).`
        );
      if (!(
        p[0] >= ws.xMinMm &&
        p[0] <= ws.xMaxMm &&
        p[1] >= ws.yMinMm &&
        p[1] <= ws.yMaxMm &&
        p[2] <= ws.zMaxMm
      ))
        throw new UnsafePlanError(`${where} is outside the workspace box.`);
      if (reachable(p) !== true) throw new UnsafePlanError(`${where} is not reachable.`);
    })
  );
}
