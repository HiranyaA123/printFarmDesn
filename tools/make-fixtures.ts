// Generates the test STLs in fixtures/stl (BUILD_SPEC 7). Run: npx tsx tools/make-fixtures.ts
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

type V = [number, number, number];
type Tri = [V, V, V];

export function box(w: number, d: number, h: number, [x, y, z]: V = [0, 0, 0]): Tri[] {
  const v: V[] = [
    [0, 0, 0],
    [w, 0, 0],
    [w, d, 0],
    [0, d, 0],
    [0, 0, h],
    [w, 0, h],
    [w, d, h],
    [0, d, h],
  ].map((p) => [p[0]! + x, p[1]! + y, p[2]! + z]);
  const faces = [
    [0, 2, 1],
    [0, 3, 2],
    [4, 5, 6],
    [4, 6, 7],
    [0, 1, 5],
    [0, 5, 4],
    [1, 2, 6],
    [1, 6, 5],
    [2, 3, 7],
    [2, 7, 6],
    [3, 0, 4],
    [3, 4, 7],
  ];
  return faces.map((f) => f.map((i) => v[i]!) as Tri);
}

/** Bridge/overhang part: two pillars joined by a deck, one closed solid (shared faces removed). */
export function archBridge(): Tri[] {
  // Build as a union of grid cells so the result is one watertight body.
  const cells: Array<[number, number, number]> = []; // x, y, z cell indices (5 mm cells)
  for (let x = 0; x < 8; x++)
    for (let y = 0; y < 2; y++)
      for (let z = 0; z < 5; z++) if (x < 2 || x > 5 || z === 4) cells.push([x, y, z]);
  return voxels(cells, 5);
}

/** Watertight surface of a set of unit cubes (faces between filled cells are dropped). */
export function voxels(cells: Array<[number, number, number]>, size: number): Tri[] {
  const filled = new Set(cells.map((c) => c.join(',')));
  const out: Tri[] = [];
  const dirs: Array<[V, number[]]> = [
    [
      [-1, 0, 0],
      [0, 3, 7, 4],
    ],
    [
      [1, 0, 0],
      [1, 5, 6, 2],
    ],
    [
      [0, -1, 0],
      [0, 4, 5, 1],
    ],
    [
      [0, 1, 0],
      [3, 2, 6, 7],
    ],
    [
      [0, 0, -1],
      [0, 1, 2, 3],
    ],
    [
      [0, 0, 1],
      [4, 7, 6, 5],
    ],
  ];
  for (const [x, y, z] of cells) {
    const v: V[] = [
      [0, 0, 0],
      [1, 0, 0],
      [1, 1, 0],
      [0, 1, 0],
      [0, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
    ].map((p) => [(p[0]! + x) * size, (p[1]! + y) * size, (p[2]! + z) * size]);
    for (const [d, q] of dirs) {
      if (filled.has([x + d[0], y + d[1], z + d[2]].join(','))) continue;
      out.push([v[q[0]!]!, v[q[1]!]!, v[q[2]!]!], [v[q[0]!]!, v[q[2]!]!, v[q[3]!]!]);
    }
  }
  return out;
}

export function binaryStl(faces: Tri[]): Buffer {
  const b = Buffer.alloc(84 + faces.length * 50);
  b.write('DESN1000 test fixture', 0, 'latin1');
  b.writeUInt32LE(faces.length, 80);
  faces.forEach((f, i) => f.flat().forEach((v, n) => b.writeFloatLE(v, 84 + i * 50 + 12 + n * 4)));
  return b;
}

export const FIXTURES: Record<string, Tri[]> = {
  'cube-20mm.stl': box(20, 20, 20),
  'bridge-overhang.stl': archBridge(),
  'too-big-300mm.stl': box(300, 20, 5),
  'inches-tiny.stl': box(0.8, 0.8, 0.4), // a 20 mm part exported in inches
  'open-mesh.stl': box(20, 20, 20).slice(0, 10), // top face missing
  'tall-180mm.stl': box(20, 20, 180),
};

if (
  import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}` ||
  process.argv[1]?.endsWith('make-fixtures.ts')
) {
  const dir = path.join(import.meta.dirname, '..', 'fixtures', 'stl');
  await mkdir(dir, { recursive: true });
  for (const [name, faces] of Object.entries(FIXTURES))
    await writeFile(path.join(dir, name), binaryStl(faces));
  console.log(`Wrote ${Object.keys(FIXTURES).length} fixtures to ${dir}`);
}
