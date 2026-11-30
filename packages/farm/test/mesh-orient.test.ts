import { describe, expect, it } from 'vitest';
import {
  analyzeMesh,
  boundingBox,
  parseStl,
  signedVolume,
  StlError,
  unitsSuspect,
  watertight,
  type Vec3,
} from '../src/mesh/mesh.ts';
import {
  apply,
  eulerDegrees,
  faceGroups,
  IDENTITY,
  orientationCandidates,
  rotationBetween,
  writeRotatedStl,
  type Matrix3,
} from '../src/orient/orient.ts';
import { archBridge, binaryStl, box, FIXTURES } from '../../../tools/make-fixtures.ts';

const limits = { minLongestSideMm: 2, maxLongestSideMm: 1000 };
const mesh = (name: string) => parseStl(new Uint8Array(binaryStl(FIXTURES[name]!)));
const ascii = (faces: ReturnType<typeof box>) =>
  new TextEncoder().encode(
    `solid t\n${faces.map((f) => `facet normal 0 0 0\nouter loop\n${f.map((v) => `vertex ${v.join(' ')}`).join('\n')}\nendloop\nendfacet`).join('\n')}\nendsolid t\n`
  );

describe('STL parsing and mesh checks', () => {
  it('reads binary and ASCII STL identically', () => {
    const b = parseStl(new Uint8Array(binaryStl(box(20, 20, 20))));
    const a = parseStl(ascii(box(20, 20, 20)));
    expect(b.triangles).toBe(12);
    expect(Array.from(a.positions)).toEqual(Array.from(b.positions));
  });

  it('rejects files that are not STL or are cut off', () => {
    expect(() => parseStl(new TextEncoder().encode('hello world, not a model'.repeat(5)))).toThrow(
      StlError
    );
    expect(() =>
      parseStl(new TextEncoder().encode('solid x\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\n'))
    ).toThrow(/incomplete/);
    expect(() =>
      parseStl(
        new TextEncoder().encode(
          'solid x\nfacet normal 0 0 1\nouter loop\nvertex 0 0 NaN\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid'
        )
      )
    ).toThrow(/invalid/);
  });

  it('measures the bounding box and volume', () => {
    const cube = mesh('cube-20mm.stl');
    expect(boundingBox(cube.positions).size).toEqual([20, 20, 20]);
    expect(signedVolume(cube.positions)).toBeCloseTo(8000, 6);
    const report = analyzeMesh(parseStl(new Uint8Array(binaryStl(archBridge()))), limits);
    expect(report).toMatchObject({
      bboxMm: [40, 10, 25],
      watertight: true,
      badEdges: 0,
      volumeMm3: 6000,
    });
  });

  it('finds holes: every edge must be shared by exactly two triangles', () => {
    expect(watertight(mesh('cube-20mm.stl').positions)).toEqual({ watertight: true, badEdges: 0 });
    expect(watertight(mesh('open-mesh.stl').positions)).toEqual({ watertight: false, badEdges: 4 });
    // A degenerate sliver doesn't break an otherwise closed mesh.
    const withSliver = [
      ...box(10, 10, 10),
      [
        [0, 0, 0],
        [0, 0, 0],
        [5, 0, 0],
      ] as ReturnType<typeof box>[number],
    ];
    expect(watertight(parseStl(new Uint8Array(binaryStl(withSliver))).positions).watertight).toBe(
      true
    );
  });

  it('suspects inch or metre exports from the size', () => {
    expect(unitsSuspect([0.8, 0.8, 0.4], limits)).toBe('too_small');
    expect(unitsSuspect([1200, 10, 10], limits)).toBe('too_large');
    expect(unitsSuspect([20, 20, 20], limits)).toBeNull();
  });
});

const orthonormal = (m: Matrix3) => {
  const r = [m.slice(0, 3), m.slice(3, 6), m.slice(6, 9)] as Vec3[];
  const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const det =
    m[0] * (m[4] * m[8] - m[5] * m[7]) -
    m[1] * (m[3] * m[8] - m[5] * m[6]) +
    m[2] * (m[3] * m[7] - m[4] * m[6]);
  return (
    r.every((v) => Math.abs(dot(v, v) - 1) < 1e-9) &&
    Math.abs(dot(r[0]!, r[1]!)) < 1e-9 &&
    Math.abs(det - 1) < 1e-9
  );
};

describe('orientation candidates', () => {
  it('rotations put any face normal straight down and never scale or mirror', () => {
    const normals: Vec3[] = [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
      [0, 0, -1],
      [0.6, 0.8, 0],
      [-0.48, 0.6, 0.64],
      [0, -0.6, -0.8],
    ];
    for (const n of normals) {
      const m = rotationBetween(n, [0, 0, -1]);
      expect(orthonormal(m)).toBe(true);
      apply(m, n).forEach((v, i) => expect(v).toBeCloseTo([0, 0, -1][i]!, 9));
    }
    expect(eulerDegrees(IDENTITY)).toEqual({ xDeg: 0, yDeg: 0, zDeg: 0 });
    expect(eulerDegrees(rotationBetween([1, 0, 0], [0, 0, -1])).yDeg).toBeCloseTo(90, 5);
  });

  it('groups coplanar faces by normal and sums their area', () => {
    const groups = faceGroups(mesh('cube-20mm.stl'));
    expect(groups).toHaveLength(6);
    for (const g of groups) expect(g.areaMm2).toBeCloseTo(400, 6);
  });

  it('offers auto plus the biggest distinct flat faces, capped, skipping faces too small to stand on', () => {
    const slab = parseStl(new Uint8Array(binaryStl(box(60, 30, 4))));
    const c = orientationCandidates(slab, { max: 4, minFaceAreaMm2: 25 });
    expect(c.map((x) => x.id)).toEqual(['auto', 'face-1', 'face-2', 'face-3']);
    expect(c[0]!.rotation).toBe('auto');
    expect(orientationCandidates(slab, { max: 8, minFaceAreaMm2: 1000 }).map((x) => x.id)).toEqual([
      'auto',
      'face-1',
      'face-2',
    ]);
    expect(orientationCandidates(slab, { max: 1, minFaceAreaMm2: 1 })).toHaveLength(1);
  });

  it('writes a rotated STL with the same shape: same volume, a face now on the bed', () => {
    const slab = parseStl(new Uint8Array(binaryStl(box(60, 30, 4))));
    const face = orientationCandidates(slab, { max: 4, minFaceAreaMm2: 25 }).find(
      (c) => c.id === 'face-3'
    )!;
    const rotated = parseStl(writeRotatedStl(slab, face.rotation as Matrix3));
    expect(Math.abs(signedVolume(rotated.positions))).toBeCloseTo(7200, 3);
    expect(watertight(rotated.positions).watertight).toBe(true);
    const size = boundingBox(rotated.positions)
      .size.map((n) => Math.round(n))
      .sort((a, b) => a - b);
    expect(size).toEqual([4, 30, 60]);
  });
});
