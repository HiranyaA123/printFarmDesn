// Shared plate planning (BUILD_SPEC 12.4). Pure: decides where each part and its
// tear-away tag go on the plate. Plate coordinates: origin at the front-left corner,
// x to the right, y toward the back (the arm pushes parts toward −y, the ramp).
import type { RulesConfig } from '@print-farm/shared';
import type { Mesh } from '../mesh/mesh.ts';
import { boundingBox } from '../mesh/mesh.ts';
import { tagGeometry, tagSize, type TagGeometry } from './tag.ts';

type Rect = { x: number; y: number; w: number; h: number };

export interface PlatePart {
  jobId: string;
  teamId: string; // the tag text, e.g. "4L"
  /** Oriented part size (x, y, z) with its envelope's min corner at the origin. */
  size: [number, number, number];
  /** Where the tag joins: front of the first layer, in the part's own x/y. */
  attach: [number, number];
}

export interface Placement extends PlatePart {
  /** Plate position of the part's min corner. */
  x: number;
  y: number;
  /** The whole reserved area: part, tag and the gap between them. */
  area: Rect;
  tag: TagGeometry;
  inFlexZone: boolean;
}

export interface PlateLayout {
  placements: Placement[];
  unplaced: string[]; // job ids that didn't fit this plate
}

export const overlaps = (a: Rect, b: Rect, gap = 0) =>
  a.x < b.x + b.w + gap - 1e-6 &&
  a.x + a.w + gap > b.x + 1e-6 &&
  a.y < b.y + b.h + gap - 1e-6 &&
  a.y + a.h + gap > b.y + 1e-6;

export function flexZoneRect(plate: RulesConfig['plate']): Rect {
  const [W, D] = plate.sizeMm;
  const z = plate.flexZone;
  return {
    x: z.corner.endsWith('left') ? 0 : W - z.widthMm,
    y: z.corner.startsWith('front') ? 0 : D - z.depthMm,
    w: z.widthMm,
    h: z.depthMm,
  };
}

/** Parts small enough for the flexer zone (BUILD_SPEC 12.4): both footprint sides and height. */
export function fitsFlexZone(
  size: [number, number, number],
  zone: RulesConfig['plate']['flexZone']
): boolean {
  const [a, b] = [...size.slice(0, 2)].sort((m, n) => m - n) as [number, number];
  const [la, lb] = [...zone.maxPartFootprintMm].sort((m, n) => m - n) as [number, number];
  return a <= la && b <= lb && size[2] <= zone.maxPartHeightMm;
}

/**
 * Bottom-left packing, largest parts first. Each item reserves the part's footprint
 * plus its tag in front (lower y). Items keep `partSpacingMm` apart, stay inside the
 * margin, avoid exclusions, and only small enough parts enter the flexer zone.
 */
export function planPlate(parts: PlatePart[], rules: RulesConfig): PlateLayout {
  const { plate, tag: tagCfg } = rules;
  const [W, D] = plate.sizeMm;
  const m = plate.marginMm;
  const zone = flexZoneRect(plate);
  const placements: Placement[] = [];
  const unplaced: string[] = [];
  const sorted = [...parts].sort(
    (a, b) => b.size[0] * b.size[1] - a.size[0] * a.size[1] || a.jobId.localeCompare(b.jobId)
  );
  for (const part of sorted) {
    const t = tagSize(part.teamId, tagCfg);
    const w = Math.max(part.size[0], t.w);
    const h = t.h + tagCfg.gapMm + part.size[1];
    const xs = [
      m,
      ...placements.map((p) => p.area.x + p.area.w + plate.partSpacingMm),
      ...plate.exclusions.map((e) => e.xMm + e.wMm + plate.partSpacingMm),
    ];
    const ys = [
      m,
      ...placements.map((p) => p.area.y + p.area.h + plate.partSpacingMm),
      ...plate.exclusions.map((e) => e.yMm + e.hMm + plate.partSpacingMm),
    ];
    let best: { area: Rect; score: number } | null = null;
    for (const y of ys)
      for (const x of xs) {
        const area = { x, y, w, h };
        if (x + w > W - m + 1e-6 || y + h > D - m + 1e-6) continue;
        if (
          plate.exclusions.some((e) =>
            overlaps(area, { x: e.xMm, y: e.yMm, w: e.wMm, h: e.hMm }, plate.partSpacingMm)
          )
        )
          continue;
        if (
          plate.flexZone.enabled &&
          overlaps(area, zone) &&
          !fitsFlexZone(part.size, plate.flexZone)
        )
          continue;
        if (placements.some((p) => overlaps(area, p.area, plate.partSpacingMm))) continue;
        const score = y * 1000 + x;
        if (!best || score < best.score) best = { area, score };
      }
    if (!best) {
      unplaced.push(part.jobId);
      continue;
    }
    const { area } = best;
    const x = area.x + (w - part.size[0]) / 2;
    const y = area.y + t.h + tagCfg.gapMm;
    const attach: [number, number] = [x + part.attach[0], y + part.attach[1]];
    const tagX = Math.min(Math.max(attach[0] - t.w / 2, area.x), area.x + area.w - t.w);
    placements.push({
      ...part,
      x,
      y,
      area,
      tag: tagGeometry(part.teamId, tagCfg, tagX, area.y, attach),
      inFlexZone: plate.flexZone.enabled && overlaps(area, zone),
    });
  }
  return { placements, unplaced };
}

/**
 * Plan a plate where each job's copies stay together (BUILD_SPEC 12.15): a job whose
 * copies don't all fit is left off this plate entirely, and the rest are planned again
 * without it, so a team never gets half its copies on one plate and half on another.
 */
export function planWholeJobs(parts: PlatePart[], rules: RulesConfig): PlateLayout {
  const want = new Map<string, number>();
  for (const p of parts) want.set(p.jobId, (want.get(p.jobId) ?? 0) + 1);
  const dropped = new Set<string>();
  let left = parts;
  for (;;) {
    const layout = planPlate(left, rules);
    const got = new Map<string, number>();
    for (const p of layout.placements) got.set(p.jobId, (got.get(p.jobId) ?? 0) + 1);
    const partial = [...want.keys()].filter(
      (id) => !dropped.has(id) && (got.get(id) ?? 0) < want.get(id)!
    );
    if (!partial.length) return { placements: layout.placements, unplaced: [...dropped] };
    for (const id of partial) dropped.add(id);
    left = left.filter((p) => !dropped.has(p.jobId)); // shrinks every round, so this ends
  }
}

/**
 * Where a tag should join the part: the front (lowest y) of the part's bed-contact
 * area, as near its centre line as possible, so the whole notch lands on the part.
 * `mesh` must already be oriented with its min corner at the origin.
 */
export function attachPoint(mesh: Mesh, notchWidthMm: number): [number, number] {
  const p = mesh.positions;
  const size = boundingBox(p).size;
  const half = notchWidthMm / 2;
  const edges: Array<[number, number, number, number]> = []; // x1, y1, x2, y2 of bed-contact triangle edges
  let lowest: [number, number] | null = null;
  for (let i = 0; i < p.length; i += 9) {
    const zs = [p[i + 2]!, p[i + 5]!, p[i + 8]!];
    for (let k = 0; k < 3; k++)
      if (zs[k]! <= 0.2) {
        const v: [number, number] = [p[i + k * 3]!, p[i + k * 3 + 1]!];
        if (
          !lowest ||
          v[1] < lowest[1] - 1e-9 ||
          (Math.abs(v[1] - lowest[1]) < 1e-9 &&
            Math.abs(v[0] - size[0] / 2) < Math.abs(lowest[0] - size[0] / 2))
        )
          lowest = v;
      }
    if (zs.every((z) => z <= 0.05))
      for (let k = 0; k < 3; k++) {
        const a = i + k * 3;
        const b = i + ((k + 1) % 3) * 3;
        edges.push([p[a]!, p[a + 1]!, p[b]!, p[b + 1]!]);
      }
  }
  const frontAt = (c: number) => {
    let best = Infinity;
    for (const [x1, y1, x2, y2] of edges) {
      if ((x1 - c) * (x2 - c) > 0 || x1 === x2) continue;
      best = Math.min(best, y1 + ((c - x1) / (x2 - x1)) * (y2 - y1));
    }
    return best;
  };
  let choice: { x: number; y: number; score: number } | null = null;
  if (edges.length && size[0] > notchWidthMm + 0.4) {
    const steps = 40;
    for (let s = 0; s <= steps; s++) {
      const offset = Math.ceil(s / 2) * (s % 2 ? 1 : -1) * ((size[0] - 2 * half - 0.4) / steps);
      const c = size[0] / 2 + offset;
      if (c < half + 0.2 || c > size[0] - half - 0.2) continue;
      const y = Math.max(frontAt(c - half + 0.05), frontAt(c), frontAt(c + half - 0.05));
      if (!Number.isFinite(y)) continue;
      const score = y + 0.25 * Math.abs(offset);
      if (!choice || score < choice.score) choice = { x: c, y, score };
    }
  }
  if (choice) return [choice.x, choice.y];
  return lowest ?? [size[0] / 2, 0];
}
