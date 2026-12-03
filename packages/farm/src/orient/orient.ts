// Orientation candidates (BUILD_SPEC 6.1 Orientation candidates).
// "auto" lets OrcaSlicer orient the original STL (--orient 1). Flat-face candidates
// rotate the mesh in our own code so a large flat face sits on the bed, and are
// sliced with --orient 0.
import type { Mesh, Vec3 } from '../mesh/mesh.ts';

export type Matrix3 = [number, number, number, number, number, number, number, number, number];
export const IDENTITY: Matrix3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const norm = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];

export function apply(m: Matrix3, v: Vec3): Vec3 {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

/** Rotation taking unit vector `from` onto unit vector `to` (Rodrigues). */
export function rotationBetween(from: Vec3, to: Vec3): Matrix3 {
  const c = dot(from, to);
  if (c > 1 - 1e-9) return [...IDENTITY];
  if (c < -1 + 1e-9) {
    // 180°: turn about any axis perpendicular to `from`.
    const axis = Math.abs(from[0]) < 0.9 ? cross(from, [1, 0, 0]) : cross(from, [0, 1, 0]);
    const [x, y, z] = scale(axis, 1 / norm(axis));
    return [
      2 * x * x - 1,
      2 * x * y,
      2 * x * z,
      2 * x * y,
      2 * y * y - 1,
      2 * y * z,
      2 * x * z,
      2 * y * z,
      2 * z * z - 1,
    ];
  }
  const v = cross(from, to);
  const k = 1 / (1 + c);
  return [
    v[0] * v[0] * k + c,
    v[0] * v[1] * k - v[2],
    v[0] * v[2] * k + v[1],
    v[1] * v[0] * k + v[2],
    v[1] * v[1] * k + c,
    v[1] * v[2] * k - v[0],
    v[2] * v[0] * k - v[1],
    v[2] * v[1] * k + v[0],
    v[2] * v[2] * k + c,
  ];
}

/** XYZ Euler angles (degrees) of a rotation matrix, for the report only. */
export function eulerDegrees(m: Matrix3): { xDeg: number; yDeg: number; zDeg: number } {
  const r = (n: number) => Math.round(((n * 180) / Math.PI) * 10) / 10 || 0;
  const sy = -m[6];
  const y = Math.asin(Math.max(-1, Math.min(1, sy)));
  if (Math.abs(sy) < 0.99999)
    return { xDeg: r(Math.atan2(m[7], m[8])), yDeg: r(y), zDeg: r(Math.atan2(m[3], m[0])) };
  return { xDeg: r(Math.atan2(-m[5], m[4])), yDeg: r(y), zDeg: 0 };
}

export interface FaceGroup {
  normal: Vec3;
  areaMm2: number;
}

/**
 * Group triangles whose normals are within `toleranceDeg`, summing their area.
 * The default tolerance is 1°, tighter than the ~5° in BUILD_SPEC 6.1: facets of a
 * real flat face point exactly the same way, while with 5° a patch of a curved
 * surface (a sphere, an airfoil) was offered as a "flat face" it can't stand on.
 * Linear time: normals are first binned into small direction cells (~0.5°), then
 * cells are merged greedily, largest first. A curved part (e.g. an airfoil with
 * hundreds of thousands of triangles) has thousands of distinct normals, so
 * comparing every triangle with every group would be far too slow.
 */
export function faceGroups(mesh: Mesh, toleranceDeg = 1): FaceGroup[] {
  const cosTol = Math.cos((toleranceDeg * Math.PI) / 180);
  const CELLS = 120; // per axis: cells about 0.5° wide
  const cells = new Map<string, { sum: Vec3; areaMm2: number }>();
  const p = mesh.positions;
  for (let i = 0; i < p.length; i += 9) {
    const ax = p[i]!;
    const ay = p[i + 1]!;
    const az = p[i + 2]!;
    const n = cross(
      [p[i + 3]! - ax, p[i + 4]! - ay, p[i + 5]! - az],
      [p[i + 6]! - ax, p[i + 7]! - ay, p[i + 8]! - az]
    );
    const len = norm(n);
    if (len < 1e-12) continue;
    const area = len / 2;
    const key = `${Math.round((n[0] / len) * CELLS)},${Math.round((n[1] / len) * CELLS)},${Math.round((n[2] / len) * CELLS)}`;
    const cell = cells.get(key);
    // Area-weighted sum of unit normals = n/2 for each triangle.
    if (cell) {
      cell.sum = [cell.sum[0] + n[0] / 2, cell.sum[1] + n[1] / 2, cell.sum[2] + n[2] / 2];
      cell.areaMm2 += area;
    } else cells.set(key, { sum: [n[0] / 2, n[1] / 2, n[2] / 2], areaMm2: area });
  }
  type Group = { sum: Vec3; normal: Vec3; areaMm2: number };
  const groups: Group[] = [];
  // Groups are indexed by the direction cell of their first member, so a cell only
  // compares against groups in nearby cells (within the tolerance), not all of them.
  const index = new Map<string, Group[]>();
  // Index cells are about as wide as the tolerance, so a match is always in one of
  // the 27 cells around (never more than one cell away).
  const GRID = Math.max(1, Math.floor(1 / ((toleranceDeg * Math.PI) / 180)));
  const reach = 1;
  const cellOf = (v: Vec3) => v.map((c) => Math.round(c * GRID)) as Vec3;
  for (const cell of [...cells.values()].sort((a, b) => b.areaMm2 - a.areaMm2)) {
    const length = norm(cell.sum);
    if (length < 1e-12) continue;
    const normal = scale(cell.sum, 1 / length);
    const [cx, cy, cz] = cellOf(normal);
    let g: Group | undefined;
    search: for (let dx = -reach; dx <= reach; dx++)
      for (let dy = -reach; dy <= reach; dy++)
        for (let dz = -reach; dz <= reach; dz++) {
          g = index
            .get(`${cx + dx},${cy + dy},${cz + dz}`)
            ?.find((x) => dot(x.normal, normal) >= cosTol);
          if (g) break search;
        }
    if (g) {
      g.sum = [g.sum[0] + cell.sum[0], g.sum[1] + cell.sum[1], g.sum[2] + cell.sum[2]];
      g.areaMm2 += cell.areaMm2;
      g.normal = scale(g.sum, 1 / norm(g.sum));
    } else {
      const created = { sum: cell.sum, normal, areaMm2: cell.areaMm2 };
      groups.push(created);
      const key = `${cx},${cy},${cz}`;
      index.set(key, [...(index.get(key) ?? []), created]);
    }
  }
  return groups
    .map(({ normal, areaMm2 }) => ({ normal, areaMm2 }))
    .sort((x, y) => y.areaMm2 - x.areaMm2);
}

export interface Candidate {
  id: string; // "auto", "face-1", ...
  label: string;
  rotation: Matrix3 | 'auto';
}

/**
 * Up to `max` candidates: auto first, then the largest flat faces big enough to
 * stand on, each rotated to face straight down. Near-duplicate rotations are dropped.
 */
export function orientationCandidates(
  mesh: Mesh,
  opts: { max: number; minFaceAreaMm2: number; toleranceDeg?: number }
): Candidate[] {
  const out: Candidate[] = [{ id: 'auto', label: 'Slicer auto-orient', rotation: 'auto' }];
  const down: Vec3 = [0, 0, -1];
  const seen: Vec3[] = [];
  for (const g of faceGroups(mesh, opts.toleranceDeg ?? 1)) {
    if (out.length >= opts.max) break;
    if (g.areaMm2 < opts.minFaceAreaMm2) break;
    if (seen.some((n) => dot(n, g.normal) > Math.cos((10 * Math.PI) / 180))) continue;
    seen.push(g.normal);
    const n = out.length;
    out.push({
      id: `face-${n}`,
      label:
        dot(g.normal, down) > 0.999
          ? 'As uploaded (flat base down)'
          : `Flat face ${n} down (${Math.round(g.areaMm2)} mm²)`,
      rotation: rotationBetween(g.normal, down),
    });
  }
  return out;
}

/** The rotation that puts the team's picked face (outward normal `down`) on the plate. */
export function pickedRotation(down: Vec3): Matrix3 {
  const length = norm(down);
  if (!(length > 1e-9)) throw new Error('The picked face has no direction.');
  return rotationBetween(scale(down, 1 / length), [0, 0, -1]);
}

/** Rotate every vertex and write a binary STL (normals left zero; slicers recompute them). */
export function writeRotatedStl(mesh: Mesh, m: Matrix3): Uint8Array {
  const bytes = new Uint8Array(84 + mesh.triangles * 50);
  const view = new DataView(bytes.buffer);
  new TextEncoder().encodeInto('DESN1000 print farm candidate', bytes);
  view.setUint32(80, mesh.triangles, true);
  const p = mesh.positions;
  for (let t = 0; t < mesh.triangles; t++)
    for (let v = 0; v < 3; v++) {
      const i = t * 9 + v * 3;
      const r = apply(m, [p[i]!, p[i + 1]!, p[i + 2]!]);
      for (let a = 0; a < 3; a++) view.setFloat32(84 + t * 50 + 12 + v * 12 + a * 4, r[a]!, true);
    }
  return bytes;
}
