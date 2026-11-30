import { describe, expect, it } from 'vitest';
import type { ArmToFarm, Detection } from '@print-farm/shared';
import { MotionError } from '../src/arm-driver.ts';
import { CycleRunner, type CycleHandles } from '../src/cycle.ts';
import { passes, planStrokes, UnsafePlanError, validateStrokes } from '../src/planner.ts';
import { CFG, part } from './helpers.ts';

const ok = () => true;
const WS = CFG.workspace;

describe('push planner', () => {
  it('pushes from behind the part to past the front edge, level, then lifts', () => {
    const [s] = planStrokes([part(100, 100, 15, 20)], CFG.push, 30, 0);
    const [a, b, c, d] = s!.waypoints;
    expect(a).toEqual([107.5, 128, 45]); // centre, behind the back edge, above the tallest part
    expect(b).toEqual([107.5, 128, CFG.push.pushClearanceMm]);
    expect(c).toEqual([107.5, -CFG.push.overshootMm, CFG.push.pushClearanceMm]);
    expect(d).toEqual([107.5, -CFG.push.overshootMm, 45]);
  });

  it('largest part first; wide parts get several passes', () => {
    const s = planStrokes([part(10, 10, 10, 10), part(150, 50, 18, 40)], CFG.push, 30, 0);
    expect(s.map((x) => x.x)).toEqual([159, 15]);
    const xs = passes(part(40, 40, 60, 10), 20);
    expect(xs[0]).toBe(50);
    expect(xs.at(-1)).toBe(90);
    for (let i = 1; i < xs.length; i++) expect(xs[i]! - xs[i - 1]!).toBeLessThanOrEqual(16 + 1e-9);
  });

  it('dry run and plate height shift every waypoint', () => {
    const base = planStrokes([part(100, 100, 15, 20)], CFG.push, 30, 0)[0]!.waypoints;
    const dry = planStrokes([part(100, 100, 15, 20)], { ...CFG.push, dryRunLiftMm: 20 }, 30, 0)[0]!
      .waypoints;
    dry.forEach((p, i) => expect(p[2] - base[i]![2]).toBe(20));
  });

  it('refuses the floor, the workspace, unreachable points and NaN', () => {
    const good = planStrokes([part(100, 100, 15, 20)], CFG.push, 30, 0);
    expect(() => validateStrokes(good, WS, 0.5, ok)).not.toThrow();
    const low = planStrokes([part(100, 100, 15, 20)], { ...CFG.push, pushClearanceMm: 0.2 }, 30, 0);
    expect(() => validateStrokes(low, WS, 0.5, ok)).toThrow(/floor/);
    expect(() =>
      validateStrokes(planStrokes([part(100, 250, 15, 20)], CFG.push, 30, 0), WS, 0.5, ok)
    ).toThrow(/workspace/);
    expect(() =>
      validateStrokes(planStrokes([part(100, 100, 15, 20)], CFG.push, 300, 0), WS, 0.5, ok)
    ).toThrow(/workspace/);
    expect(() => validateStrokes(good, WS, 0.5, (p) => p[1] > 0)).toThrow(/reachable/);
    expect(() =>
      validateStrokes(planStrokes([part(100, 100, 15, 20)], CFG.push, 30, NaN), WS, NaN, ok)
    ).toThrow(UnsafePlanError);
    expect(() => validateStrokes(good, WS, NaN, ok)).toThrow(/finite/);
  });

  it('random plans either stay above the floor or are refused', () => {
    let seed = 7;
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let k = 0; k < 300; k++) {
      const parts = Array.from({ length: 1 + Math.floor(rand() * 4) }, () =>
        part(rand() * 230, rand() * 200, 2 + rand() * 60, 2 + rand() * 60)
      );
      const plateZ = rand() * 50;
      const s = planStrokes(parts, CFG.push, 1 + rand() * 100, plateZ);
      try {
        validateStrokes(s, WS, plateZ + 0.5, ok);
        for (const st of s)
          for (const p of st.waypoints) expect(p[2]).toBeGreaterThanOrEqual(plateZ + 0.5);
      } catch (e) {
        expect(e).toBeInstanceOf(UnsafePlanError);
      }
    }
  });
});

function handles(looks: Detection[][], over: Partial<CycleHandles> = {}) {
  const log = { looks: 0, pushes: 0, reports: [] as ArmToFarm[] };
  const h: CycleHandles = {
    look: async () => {
      log.looks++;
      return {
        parts: looks[Math.min(log.looks, looks.length) - 1]!,
        framePath: `look-${log.looks}`,
      };
    },
    isClear: (p) => p.reduce((s, x) => s + x.areaMm2, 0) < 25,
    plan: () => [
      {
        x: 1,
        waypoints: [
          [0, 0, 0],
          [0, 0, 0],
          [0, 0, 0],
          [0, 0, 0],
        ],
      },
    ],
    validate: () => undefined,
    push: async () => {
      log.pushes++;
      return true;
    },
    report: (m) => log.reports.push(m),
    shouldAbort: () => false,
    ...over,
  };
  return { h, log };
}
const big = [part(10, 10, 20, 20)];

describe('cycle runner', () => {
  it('clear on the first look needs no push', async () => {
    const { h, log } = handles([[]]);
    expect(await new CycleRunner(h).run('c1', 3)).toMatchObject({ result: 'cleared', attempts: 0 });
    expect(log.pushes).toBe(0);
  });

  it('cleared after one push, with a detection report per look', async () => {
    const { h, log } = handles([big, []]);
    const r = new CycleRunner(h);
    expect(await r.run('c1', 3)).toMatchObject({
      result: 'cleared',
      attempts: 1,
      photoPath: 'look-2',
    });
    expect(r.state).toBe('IDLE');
    expect(log.reports.map((m) => (m.type === 'detection' ? m.attempt : 0))).toEqual([1, 2]);
  });

  it('small residue counts as clear; a stubborn part goes to a demo', async () => {
    expect(await new CycleRunner(handles([[part(0, 0, 2, 5)]]).h).run('c', 3)).toMatchObject({
      result: 'cleared',
    });
    const { h, log } = handles([big]);
    const r = await new CycleRunner(h).run('c1', 3);
    expect(r).toMatchObject({ result: 'needs_demo', attempts: 3 });
    expect(r.reason).toContain('3 tries');
    expect(log.looks).toBe(4);
  });

  it('an unsafe plan or unreachable step is needs_demo with no motion; a servo problem is a fault', async () => {
    let t = handles([big], {
      validate: () => {
        throw new UnsafePlanError('below floor');
      },
    });
    expect(await new CycleRunner(t.h).run('c', 3)).toMatchObject({
      result: 'needs_demo',
      reason: 'below floor',
    });
    expect(t.log.pushes).toBe(0);
    t = handles([big], {
      push: async () => {
        throw new MotionError('ik', 'no pose');
      },
    });
    expect((await new CycleRunner(t.h).run('c', 3)).result).toBe('needs_demo');
    t = handles([big], {
      push: async () => {
        throw new MotionError('stall', 'stuck');
      },
    });
    expect((await new CycleRunner(t.h).run('c', 3)).result).toBe('fault');
  });

  it('aborts mid-push or before the next attempt', async () => {
    expect(
      await new CycleRunner(handles([big], { push: async () => false }).h).run('c', 3)
    ).toMatchObject({
      result: 'aborted',
      attempts: 1,
    });
    let looks = 0;
    const t = handles([big], { shouldAbort: () => looks >= 1 });
    const look = t.h.look;
    t.h.look = async () => {
      looks++;
      return look();
    };
    expect((await new CycleRunner(t.h).run('c', 3)).result).toBe('aborted');
    expect(looks).toBe(1);
  });
});
