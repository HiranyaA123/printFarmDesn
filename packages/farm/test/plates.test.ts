import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { rulesConfigSchema, teamCodes } from '@print-farm/shared';
import { boundingBox, parseStl, signedVolume, watertight } from '../src/mesh/mesh.ts';
import { stencil, tagGeometry, tagMesh, tagSize } from '../src/plates/tag.ts';
import {
  attachPoint,
  fitsFlexZone,
  flexZoneRect,
  overlaps,
  planPlate,
  planWholeJobs,
  type PlatePart,
} from '../src/plates/planner.ts';
import { copiesRules } from '../src/rules/rules.ts';
import { buildPlateStl, normalize, orientedMesh } from '../src/plates/build.ts';
import { readPlacedMesh } from '../src/slicer/mesh3mf.ts';
import { binaryStl, box } from '../../../tools/make-fixtures.ts';

const root = path.join(import.meta.dirname, '..', '..', '..');
const rules = rulesConfigSchema.parse(
  parse(await readFile(path.join(root, 'config', 'rules.yaml'), 'utf8'))
);
const mesh = (faces: ReturnType<typeof box>) => parseStl(new Uint8Array(binaryStl(faces)));

describe('tear-away tags', () => {
  it('stencils every team code with no loose islands of plastic', () => {
    for (const code of teamCodes([1, 2, 3, 4, 5, 6, 7, 8, 9], 'ABCDEFGHIJKLMNOPQRSTUVWXYZ')) {
      const holes = stencil(code);
      // Flood-fill plate material from the outside of the text box: it must reach every material pixel.
      const H = holes.length + 2;
      const W = holes[0]!.length + 2;
      const solid = (r: number, c: number) =>
        r === 0 || c === 0 || r === H - 1 || c === W - 1 || !holes[r - 1]![c - 1];
      const seen = new Set<string>();
      const stack: Array<[number, number]> = [[0, 0]];
      while (stack.length) {
        const [r, c] = stack.pop()!;
        const k = `${r},${c}`;
        if (r < 0 || c < 0 || r >= H || c >= W || seen.has(k) || !solid(r, c)) continue;
        seen.add(k);
        stack.push([r + 1, c], [r - 1, c], [r, c + 1], [r, c - 1]);
      }
      let material = 0;
      for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) if (solid(r, c)) material++;
      expect(seen.size, code).toBe(material);
      expect(holes.flat().filter(Boolean).length, `${code} still has visible text`).toBeGreaterThan(
        8
      );
    }
  });

  it('is one closed solid: 2-layer plate, bridge and a thinner 1-layer notch into the part', () => {
    const g = tagGeometry('4L', rules.tag, 10, 10, [16, 30]);
    const m = tagMesh('4L', rules.tag, g);
    const positions = Float32Array.from(m);
    expect(watertight(positions)).toEqual({ watertight: true, badEdges: 0 });
    const box = boundingBox(positions);
    expect(box.max[2]).toBeCloseTo(rules.tag.layers * rules.tag.layerHeightMm, 5);
    expect(box.max[1]).toBeCloseTo(30 + rules.tag.overlapMm, 5); // reaches overlapMm into the part
    expect(g.notch.w).toBe(rules.tag.notchWidthMm);
    expect(g.bridge.w).toBe(rules.tag.bridgeWidthMm);
    // Every triangle past the bridge is at most one layer tall (the weak point).
    for (let i = 1; i < positions.length; i += 3)
      if (positions[i]! > g.notch.y + 1e-6)
        expect(positions[i + 1]!).toBeLessThanOrEqual(
          rules.tag.notchLayers * rules.tag.layerHeightMm + 1e-6
        );
    const size = tagSize('4L', rules.tag);
    expect(signedVolume(positions)).toBeLessThan(
      size.w * size.h * rules.tag.layers * rules.tag.layerHeightMm
    ); // holes cut through
  });
});

describe('plate planning', () => {
  const part = (id: string, w: number, d: number, h = 10, team = '4L'): PlatePart => ({
    jobId: id,
    teamId: team,
    size: [w, d, h],
    attach: [w / 2, 0],
  });

  it('places parts and tags inside the margins, away from exclusions and each other', () => {
    const parts = Array.from({ length: 12 }, (_, i) =>
      part(
        `j${i}`,
        20 + (i % 4) * 8,
        15 + (i % 3) * 10,
        10,
        `${1 + (i % 4)}${'ABCDEFGHIJKLMNO'[i]}`
      )
    );
    const layout = planPlate(parts, rules);
    expect(layout.unplaced).toEqual([]);
    const [W, D] = rules.plate.sizeMm;
    for (const p of layout.placements) {
      expect(p.area.x).toBeGreaterThanOrEqual(rules.plate.marginMm - 1e-6);
      expect(p.area.y + p.area.h).toBeLessThanOrEqual(D - rules.plate.marginMm + 1e-6);
      expect(p.area.x + p.area.w).toBeLessThanOrEqual(W - rules.plate.marginMm + 1e-6);
      for (const e of rules.plate.exclusions)
        expect(overlaps(p.area, { x: e.xMm, y: e.yMm, w: e.wMm, h: e.hMm })).toBe(false);
      for (const q of layout.placements)
        if (q !== p) expect(overlaps(p.area, q.area, rules.plate.partSpacingMm - 1e-3)).toBe(false);
      // The tag sits in front of its part, with the bridge reaching back into it.
      expect(p.tag.tag.y + p.tag.tag.h).toBeLessThanOrEqual(p.y + 1e-6);
      expect(p.tag.notch.y + p.tag.notch.h).toBeGreaterThan(p.y);
    }
  });

  it('keeps big parts out of the flexer zone but lets small ones in', () => {
    const zone = flexZoneRect(rules.plate);
    const big = Array.from({ length: 6 }, (_, i) => part(`big${i}`, 60, 60, 40));
    const layout = planPlate(big, rules);
    for (const p of layout.placements) expect(overlaps(p.area, zone)).toBe(false);
    expect(fitsFlexZone([30, 20, 10], rules.plate.flexZone)).toBe(true);
    expect(fitsFlexZone([30, 20, 50], rules.plate.flexZone)).toBe(false); // too tall
    const small = Array.from({ length: 90 }, (_, i) => part(`s${i}`, 15, 15, 8)); // enough to fill the plate
    const filled = planPlate(small, rules);
    expect(filled.placements.some((p) => p.inFlexZone)).toBe(true);
  });

  it('reports parts that do not fit instead of overlapping them', () => {
    const noZone = {
      ...rules,
      plate: { ...rules.plate, flexZone: { ...rules.plate.flexZone, enabled: false } },
    };
    const layout = planPlate(
      [part('a', 200, 200), part('b', 200, 200), part('c', 300, 20)],
      noZone
    );
    expect(layout.placements.map((p) => p.jobId)).toEqual(['a']);
    expect(layout.unplaced.sort()).toEqual(['b', 'c']);
  });

  it('joins the tag to the front of an L-shaped part’s first layer, not its overhang', () => {
    // Front edge only on the left leg (x 0–10), back bar overhangs nothing.
    const l = normalize(mesh([...box(10, 30, 6), ...box(30, 10, 6, [10, 20, 0])]));
    const [ax, ay] = attachPoint(l, rules.tag.notchWidthMm);
    expect(ay).toBeCloseTo(0, 5);
    expect(ax).toBeLessThanOrEqual(10 - rules.tag.notchWidthMm / 2 + 1e-6);
  });
});

describe('building the plate', () => {
  it('writes every part at its place plus its tag, as one STL', () => {
    const cube = normalize(mesh(box(20, 20, 10)));
    const parts = ['a', 'b', 'c'].map((id, i) => ({
      jobId: id,
      teamId: `${i + 1}A`,
      size: [20, 20, 10] as [number, number, number],
      attach: attachPoint(cube, rules.tag.notchWidthMm),
    }));
    const layout = planPlate(parts, rules);
    const stl = parseStl(buildPlateStl(layout, new Map(parts.map((p) => [p.jobId, cube])), rules));
    const all = boundingBox(stl.positions);
    expect(all.min[2]).toBeCloseTo(0, 5);
    expect(all.max[2]).toBeCloseTo(10, 5);
    const first = layout.placements[0]!;
    expect(all.min[1]).toBeCloseTo(first.tag.tag.y, 4); // tags are the frontmost plastic
    expect(stl.triangles).toBeGreaterThan(3 * 12);
  });

  it('recomputes a face orientation, and uses the saved mesh for "auto"', () => {
    const slab = mesh(box(60, 30, 4));
    const face = orientedMesh(slab, 'face-3', { max: 4, minFaceAreaMm2: 25 }, null);
    expect(
      boundingBox(face.positions)
        .size.map((n) => Math.round(n))
        .sort((a, b) => a - b)
    ).toEqual([4, 30, 60]);
    expect(() => orientedMesh(slab, 'auto', { max: 4, minFaceAreaMm2: 25 }, null)).toThrow(
      /missing/
    );
    expect(() => orientedMesh(slab, 'face-9', { max: 4, minFaceAreaMm2: 25 }, null)).toThrow(
      /not found/
    );
  });

  it('reads the placed, oriented part back out of real OrcaSlicer output', async () => {
    const bytes = new Uint8Array(
      await readFile(path.join(root, 'fixtures', 'gcode3mf', 'overhang-probe-orca-2.5.2.gcode.3mf'))
    );
    const placed = await readPlacedMesh(bytes);
    const size = boundingBox(placed.positions).size;
    // The probe model is an 8 × 8 × 20 post with a 30 × 8 × 4 deck on top: 30 × 8 × 24 overall.
    // (two touching boxes, so not one closed solid; size and volume are what matter here)
    expect(size.map((n) => Math.round(n)).sort((a, b) => a - b)).toEqual([8, 24, 30]);
    expect(Math.abs(signedVolume(placed.positions))).toBeCloseTo(8 * 8 * 20 + 30 * 8 * 4, 0);
  });
});

describe('copies (BUILD_SPEC 12.15)', () => {
  const part = (jobId: string, w: number, d: number): PlatePart => ({
    jobId,
    teamId: '4L',
    size: [w, d, 10],
    attach: [w / 2, 0],
  });
  it('keeps every copy of a job on the same plate, or leaves the whole job for the next', () => {
    const many = Array.from({ length: 4 }, () => part('big', 100, 100));
    const layout = planWholeJobs([...many, part('small', 20, 20)], rules);
    const count = (id: string) => layout.placements.filter((p) => p.jobId === id).length;
    expect(count('big')).toBe(0); // only some of the four would fit: none go on this plate
    expect(count('small')).toBe(1);
    expect(layout.unplaced).toEqual(['big']);
    const two = planWholeJobs([part('pair', 60, 60), part('pair', 60, 60)], rules);
    expect(two.placements.map((p) => p.jobId)).toEqual(['pair', 'pair']);
    expect(two.unplaced).toEqual([]);
  });

  it('checks the copies fit on one plate when the model is checked', () => {
    const candidate = {
      id: 'auto',
      label: 'Auto',
      rotation: 'auto' as const,
      ok: true,
      footprintMm: [60, 60] as [number, number],
      heightMm: 20,
    };
    expect(copiesRules(candidate, 1, rules)).toEqual([]);
    expect(copiesRules(candidate, 4, rules)[0]).toMatchObject({ id: 'copies_fit', pass: true });
    const tooMany = copiesRules({ ...candidate, footprintMm: [120, 120] }, 6, rules)[0]!;
    expect(tooMany).toMatchObject({ id: 'copies_fit', pass: false, value: 6 });
    expect(tooMany.limit).toBeLessThan(6);
    expect(tooMany.fix).toMatch(/copies or fewer/);
  });
});
