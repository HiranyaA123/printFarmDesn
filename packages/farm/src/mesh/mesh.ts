// STL parsing and mesh checks (BUILD_SPEC 6.1 Mesh). Pure functions over a flat
// Float32Array of triangle corners: [x0,y0,z0, x1,y1,z1, x2,y2,z2, ...].

export interface Mesh {
  positions: Float32Array;
  triangles: number;
}

export class StlError extends Error {}

/** Parse binary or ASCII STL. Binary is detected by its exact size. */
export function parseStl(bytes: Uint8Array): Mesh {
  if (bytes.length >= 84) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = view.getUint32(80, true);
    if (count > 0 && bytes.length === 84 + count * 50) {
      const positions = new Float32Array(count * 9);
      for (let i = 0; i < count; i++)
        for (let k = 0; k < 9; k++)
          positions[i * 9 + k] = view.getFloat32(84 + i * 50 + 12 + k * 4, true);
      return checked({ positions, triangles: count });
    }
  }
  const text = new TextDecoder('latin1').decode(bytes);
  if (!/^\s*solid\b/i.test(text)) throw new StlError('Not an STL file.');
  const values: number[] = [];
  for (const m of text.matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/gi))
    values.push(Number(m[1]), Number(m[2]), Number(m[3]));
  if (!values.length || values.length % 9)
    throw new StlError('The STL file is empty or incomplete.');
  return checked({ positions: Float32Array.from(values), triangles: values.length / 9 });
}

function checked(mesh: Mesh): Mesh {
  for (const v of mesh.positions)
    if (!Number.isFinite(v)) throw new StlError('The STL has invalid coordinates.');
  return mesh;
}

export type Vec3 = [number, number, number];

export function boundingBox(positions: Float32Array): { min: Vec3; max: Vec3; size: Vec3 } {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3)
    for (let a = 0; a < 3; a++) {
      const v = positions[i + a]!;
      if (v < min[a]!) min[a] = v;
      if (v > max[a]!) max[a] = v;
    }
  return { min, max, size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]] };
}

/** Signed volume as a sum of tetrahedra from the origin (positive for outward normals). */
export function signedVolume(positions: Float32Array): number {
  let total = 0;
  for (let i = 0; i < positions.length; i += 9) {
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = positions.subarray(
      i,
      i + 9
    ) as unknown as number[];
    total +=
      ax! * (by! * cz! - bz! * cy!) - ay! * (bx! * cz! - bz! * cx!) + az! * (bx! * cy! - by! * cx!);
  }
  return total / 6;
}

/**
 * Watertight test: quantise vertices to 1e-4 mm, build an undirected edge map, and
 * require every edge to be shared by exactly two triangles. Degenerate triangles
 * (two corners the same after quantising) are ignored.
 */
export function watertight(positions: Float32Array): { watertight: boolean; badEdges: number } {
  const q = (v: number) => Math.round(v * 1e4);
  const ids = new Map<string, number>();
  const vertex = (i: number) => {
    const key = `${q(positions[i]!)},${q(positions[i + 1]!)},${q(positions[i + 2]!)}`;
    let id = ids.get(key);
    if (id === undefined) ids.set(key, (id = ids.size));
    return id;
  };
  const edges = new Map<string, number>();
  for (let i = 0; i < positions.length; i += 9) {
    const t = [vertex(i), vertex(i + 3), vertex(i + 6)];
    if (t[0] === t[1] || t[1] === t[2] || t[0] === t[2]) continue;
    for (let k = 0; k < 3; k++) {
      const a = t[k]!;
      const b = t[(k + 1) % 3]!;
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      edges.set(key, (edges.get(key) ?? 0) + 1);
    }
  }
  let bad = 0;
  for (const n of edges.values()) if (n !== 2) bad++;
  return { watertight: bad === 0 && edges.size > 0, badEdges: bad };
}

export function unitsSuspect(
  size: Vec3,
  limits: { minLongestSideMm: number; maxLongestSideMm: number }
): 'too_small' | 'too_large' | null {
  const longest = Math.max(...size);
  if (longest < limits.minLongestSideMm) return 'too_small';
  if (longest > limits.maxLongestSideMm) return 'too_large';
  return null;
}

export interface MeshReport {
  triangles: number;
  bboxMm: Vec3;
  watertight: boolean;
  badEdges: number;
  volumeMm3: number;
  unitsSuspect: 'too_small' | 'too_large' | null;
}

export function analyzeMesh(
  mesh: Mesh,
  limits: { minLongestSideMm: number; maxLongestSideMm: number }
): MeshReport {
  const box = boundingBox(mesh.positions);
  const w = watertight(mesh.positions);
  const round = (n: number) => Math.round(n * 1000) / 1000;
  return {
    triangles: mesh.triangles,
    bboxMm: box.size.map(round) as Vec3,
    watertight: w.watertight,
    badEdges: w.badEdges,
    volumeMm3: round(Math.abs(signedVolume(mesh.positions))),
    unitsSuspect: unitsSuspect(box.size, limits),
  };
}

export function toBinaryStl(mesh: Mesh): Uint8Array {
  const bytes = new Uint8Array(84 + mesh.triangles * 50);
  const view = new DataView(bytes.buffer);
  new TextEncoder().encodeInto('DESN1000 print farm', bytes);
  view.setUint32(80, mesh.triangles, true);
  for (let t = 0; t < mesh.triangles; t++)
    for (let k = 0; k < 9; k++)
      view.setFloat32(84 + t * 50 + 12 + k * 4, mesh.positions[t * 9 + k]!, true);
  return bytes;
}
