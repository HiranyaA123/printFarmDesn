// The controller against a fake link and fake hardware.
import { describe, expect, it } from 'vitest';
import type { Detection } from '@print-farm/shared';
import { runStrokes } from '../src/arm-driver.ts';
import { Controller, type Hardware } from '../src/controller.ts';
import { CFG, farm, FakeLink, part } from './helpers.ts';

function make(over: Partial<Hardware> = {}) {
  let t = 0;
  const link = new FakeLink();
  const hw: Hardware = {
    look: async (id) => ({ parts: [], framePath: `frames/${id}` }),
    isClear: (p) => p.reduce((s, x) => s + x.areaMm2, 0) < 25,
    push: null,
    reachable: () => true,
    retract: null,
    plateZ: () => 0,
    calibratedPrinters: ['p1'],
    ...over,
  };
  const ctl = new Controller(CFG, link, hw, () => t);
  return { ctl, link, setTime: (s: number) => (t = s) };
}
const cycle = (id = 'c1', printerId = 'p1') =>
  farm('cycle_request', {
    cycleId: id,
    printerId,
    expected: [],
    maxPartHeightMm: 30,
    maxAttempts: 3,
    flex: false,
  });
const big: Detection[] = [part(100, 100, 15, 20, 300)];

describe('arm controller', () => {
  it('says hello once, then heartbeats every second', async () => {
    const { ctl, link, setTime } = make();
    await ctl.step();
    expect(link.sent[0]).toMatchObject({
      type: 'hello',
      capabilities: ['observe'],
      calibratedPrinters: ['p1'],
    });
    expect(link.ofType('heartbeat')).toHaveLength(1);
    setTime(0.5);
    await ctl.step();
    expect(link.ofType('heartbeat')).toHaveLength(1);
    setTime(1.1);
    await ctl.step();
    expect(link.ofType('heartbeat')).toHaveLength(2);
    expect(link.ofType('hello')).toHaveLength(1);
  });

  it('reconnects and says hello again; mode resets until the next hello_ack', async () => {
    const { ctl, link, setTime } = make();
    ctl.receive(farm('hello_ack', { mode: 'active' }));
    await ctl.step();
    expect(ctl.mode).toBe('active');
    link.connected = false;
    setTime(5);
    await ctl.step();
    expect(link.connects).toBe(1);
    expect(ctl.mode).toBeNull();
    await ctl.step();
    expect(link.ofType('hello')).toHaveLength(2);
  });

  it('answers observe requests; a camera error is a fault', async () => {
    let r = make();
    r.ctl.receive(farm('observe_request', { requestId: 'r1', printerId: 'p1', expect: 'empty' }));
    await r.ctl.step();
    expect(r.link.ofType('observe_result')[0]).toMatchObject({
      requestId: 'r1',
      clear: true,
      framePath: 'frames/p1',
    });
    r = make({
      look: async () => {
        throw new Error('unplugged');
      },
    });
    r.ctl.receive(farm('observe_request', { requestId: 'r1', printerId: 'p1', expect: 'part' }));
    await r.ctl.step();
    expect(r.link.ofType('fault')[0]).toMatchObject({ code: 'CAMERA' });
    expect(r.link.ofType('observe_result')).toHaveLength(0);
  });

  it('refuses cycles in advisory mode, without motion, or for an uncalibrated printer', async () => {
    let moved = false;
    const push = async () => ((moved = true), true);
    for (const [mode, hw, req, why] of [
      ['advisory', { push }, cycle(), 'advisory'],
      ['active', {}, cycle(), 'not set up'],
      ['active', { push }, cycle('c1', 'p9'), 'calibration'],
    ] as const) {
      const { ctl, link } = make(hw);
      ctl.receive(farm('hello_ack', { mode }));
      ctl.receive(req);
      await ctl.step();
      const r = link.ofType('cycle_result')[0]!;
      expect(r.result).toBe('needs_demo');
      expect(r.reason).toContain(why);
    }
    expect(moved).toBe(false);
  });

  it('clears a plate in active mode, never planning below the floor', async () => {
    let looks = 0;
    const pushed: number[] = [];
    const { ctl, link } = make({
      look: async () => ({ parts: ++looks > 1 ? [] : big, framePath: 'f' }),
      push: async (_id, strokes) => {
        for (const s of strokes) for (const p of s.waypoints) pushed.push(p[2]);
        return true;
      },
    });
    ctl.receive(farm('hello_ack', { mode: 'active' }));
    ctl.receive(cycle());
    await ctl.step();
    expect(link.ofType('cycle_result')[0]).toMatchObject({ result: 'cleared', attempts: 1 });
    expect(Math.min(...pushed)).toBeGreaterThanOrEqual(0.5);
    expect(link.ofType('detection')).toHaveLength(2);
    expect(link.ofType('detection')[0]!.parts[0]!.areaMm2).toBe(300);
  });

  it('never moves when the plate frame is unknown', async () => {
    let moved = false;
    const { ctl, link } = make({
      look: async () => ({ parts: big, framePath: 'f' }),
      push: async () => ((moved = true), true),
      plateZ: () => NaN,
    });
    ctl.receive(farm('hello_ack', { mode: 'active' }));
    ctl.receive(cycle());
    await ctl.step();
    expect(link.ofType('cycle_result')[0]!.result).toBe('needs_demo');
    expect(moved).toBe(false);
  });

  it('an abort stops between steps; other messages wait for after the cycle', async () => {
    let moves = 0;
    let ctlRef: Controller;
    const { ctl, link } = make({
      look: async () => ({ parts: big, framePath: 'f' }),
      push: (_id, strokes, abort) =>
        runStrokes(
          strokes,
          CFG.push,
          async () => {
            moves++;
            if (moves === 2) {
              ctlRef.receive(
                farm('observe_request', { requestId: 'r9', printerId: 'p1', expect: 'part' })
              );
              ctlRef.receive(farm('abort', { cycleId: 'c1', reason: 'demo pressed stop' }));
            }
          },
          abort
        ),
    });
    ctlRef = ctl;
    ctl.receive(farm('hello_ack', { mode: 'active' }));
    ctl.receive(cycle());
    await ctl.step();
    expect(link.ofType('cycle_result')[0]!.result).toBe('aborted');
    expect(moves).toBe(2);
    expect(link.ofType('observe_result')).toHaveLength(1); // handled right after, same step
  });

  it('losing the link aborts the cycle', async () => {
    const { ctl, link } = make({
      look: async () => ({ parts: big, framePath: 'f' }),
      push: (_id, strokes, abort) =>
        runStrokes(strokes, CFG.push, async () => void (link.connected = false), abort),
    });
    ctl.receive(farm('hello_ack', { mode: 'active' }));
    ctl.receive(cycle());
    await ctl.step();
    expect(link.ofType('cycle_result')).toHaveLength(0); // sent while disconnected: lost
  });

  it('retracts after every outcome; a failed retract latches FAULT and refuses cycles', async () => {
    for (const [push, expected] of [
      [async () => true, 'needs_demo'],
      [async () => false, 'aborted'],
      [
        async () => {
          throw new Error('stall');
        },
        'fault',
      ],
    ] as const) {
      const retracts: string[] = [];
      const { ctl, link } = make({
        look: async () => ({ parts: big, framePath: 'f' }),
        push,
        retract: async (id) => void retracts.push(id),
      });
      ctl.receive(farm('hello_ack', { mode: 'active' }));
      ctl.receive(cycle());
      await ctl.step();
      expect(link.ofType('cycle_result')[0]!.result).toBe(expected);
      expect(retracts).toEqual(['p1']);
    }
    const { ctl, link } = make({
      push: async () => true,
      retract: async () => {
        throw new Error('elbow stuck');
      },
    });
    ctl.receive(farm('hello_ack', { mode: 'active' }));
    ctl.receive(cycle());
    await ctl.step();
    expect(link.ofType('cycle_result')[0]!.result).toBe('cleared');
    expect(link.ofType('fault')[0]).toMatchObject({ code: 'RETRACT' });
    expect(link.ofType('heartbeat').at(-1)!.state).toBe('FAULT');
    ctl.receive(cycle('c2'));
    await ctl.step();
    expect(link.ofType('cycle_result')[1]).toMatchObject({ result: 'needs_demo' });
    expect(link.ofType('cycle_result')[1]!.reason).toContain('FAULT');
  });
});
