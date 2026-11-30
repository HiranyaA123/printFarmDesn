// Fixes from the code audit (2026-11-28).
import { describe, expect, it } from 'vitest';
import { faceGroups, orientationCandidates } from '../src/orient/orient.ts';
import type { Mesh } from '../src/mesh/mesh.ts';

/** A UV sphere: every triangle faces a slightly different way, like a curved airfoil. */
function sphere(radius: number, rings: number, segments: number): Mesh {
  const out: number[] = [];
  const point = (r: number, s: number) => {
    const theta = (Math.PI * r) / rings;
    const phi = (2 * Math.PI * s) / segments;
    return [
      radius * Math.sin(theta) * Math.cos(phi),
      radius * Math.sin(theta) * Math.sin(phi),
      radius * Math.cos(theta),
    ];
  };
  for (let r = 0; r < rings; r++)
    for (let s = 0; s < segments; s++) {
      const a = point(r, s),
        b = point(r + 1, s),
        c = point(r + 1, s + 1),
        d = point(r, s + 1);
      out.push(...a, ...b, ...c, ...a, ...c, ...d);
    }
  return { positions: Float32Array.from(out), triangles: out.length / 9 };
}

describe('audit fixes', () => {
  it('groups face directions of a curved 200k-triangle part quickly', () => {
    const mesh = sphere(40, 250, 400); // 200,000 triangles, ~100k distinct normals
    const started = performance.now();
    const groups = faceGroups(mesh);
    const ms = performance.now() - started;
    expect(mesh.triangles).toBe(200_000);
    expect(ms).toBeLessThan(5_000);
    const total = groups.reduce((s, g) => s + g.areaMm2, 0);
    expect(total).toBeCloseTo(4 * Math.PI * 40 * 40, -2); // all area accounted for
    // A sphere has no big flat face, so only "auto" is offered.
    expect(orientationCandidates(mesh, { max: 4, minFaceAreaMm2: 25 }).map((c) => c.id)).toEqual([
      'auto',
    ]);
  });
});
