// Build one plate STL: every part in its chosen orientation at its planned position,
// plus its tag. OrcaSlicer 2.5.2 keeps these positions when slicing with
// --arrange 0 --orient 0 and no --ensure-on-bed (checked: bodies landed exactly where
// placed). Overlapping bodies (the tag notch) are sliced as one object.
// TODO(verify): a test print shows each notch fused to its part on layer 1.
import { boundingBox, parseStl, type Mesh } from '../mesh/mesh.ts';
import {
  orientationCandidates,
  pickedRotation,
  writeRotatedStl,
  type Matrix3,
} from '../orient/orient.ts';
import { PICKED_CANDIDATE, type OrientationChoice, type RulesConfig } from '@print-farm/shared';
import { tagMesh } from './tag.ts';
import type { PlateLayout } from './planner.ts';

/** Move a mesh so its envelope's min corner is at the origin. */
export function normalize(mesh: Mesh): Mesh {
  const { min } = boundingBox(mesh.positions);
  const out = new Float32Array(mesh.positions.length);
  for (let i = 0; i < out.length; i += 3) {
    out[i] = mesh.positions[i]! - min[0];
    out[i + 1] = mesh.positions[i + 1]! - min[1];
    out[i + 2] = mesh.positions[i + 2]! - min[2];
  }
  return { positions: out, triangles: mesh.triangles };
}

/**
 * The part as the approved candidate prints it. Face candidates are recomputed from
 * the original STL (deterministic); "auto" uses the oriented mesh saved at check time;
 * "picked" uses the face the team chose (stored on the job).
 */
export function orientedMesh(
  original: Mesh,
  candidateId: string,
  opts: { max: number; minFaceAreaMm2: number },
  autoMesh: Mesh | null,
  picked: OrientationChoice | null = null
): Mesh {
  if (candidateId === PICKED_CANDIDATE) {
    if (!picked) throw new Error("The team's orientation is missing; re-check the job.");
    return normalize(parseStl(writeRotatedStl(original, pickedRotation(picked.down))));
  }
  if (candidateId === 'auto') {
    if (!autoMesh) throw new Error('The auto-oriented model is missing; re-check the job.');
    return normalize(autoMesh);
  }
  const c = orientationCandidates(original, opts).find((x) => x.id === candidateId);
  if (!c || c.rotation === 'auto')
    throw new Error(`Orientation ${candidateId} not found; re-check the job.`);
  return normalize(parseStl(writeRotatedStl(original, c.rotation as Matrix3)));
}

export function buildPlateStl(
  layout: PlateLayout,
  meshes: Map<string, Mesh>,
  rules: RulesConfig
): Uint8Array {
  const chunks: Float32Array[] = [];
  for (const p of layout.placements) {
    const mesh = meshes.get(p.jobId);
    if (!mesh) throw new Error(`No mesh for job ${p.jobId}`);
    const moved = new Float32Array(mesh.positions.length);
    for (let i = 0; i < moved.length; i += 3) {
      moved[i] = mesh.positions[i]! + p.x;
      moved[i + 1] = mesh.positions[i + 1]! + p.y;
      moved[i + 2] = mesh.positions[i + 2]!;
    }
    chunks.push(moved, tagMesh(p.teamId, rules.tag, p.tag));
  }
  const triangles = chunks.reduce((n, c) => n + c.length / 9, 0);
  const bytes = new Uint8Array(84 + triangles * 50);
  const view = new DataView(bytes.buffer);
  new TextEncoder().encodeInto('DESN1000 print farm plate', bytes);
  view.setUint32(80, triangles, true);
  let t = 0;
  for (const c of chunks)
    for (let i = 0; i < c.length; i += 9, t++)
      for (let k = 0; k < 9; k++) view.setFloat32(84 + t * 50 + 12 + k * 4, c[i + k]!, true);
  return bytes;
}
