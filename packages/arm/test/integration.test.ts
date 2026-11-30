// The real arm Controller + FarmLink against the farm's real ArmBridge over TCP
// (replaces the old MATLAB link check). The bridge only emits messages that pass
// the shared zod schemas, so a badly built arm message shows up as a missing reply.
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger, farmMessage, type ArmToFarm } from '@print-farm/shared';
import { ArmBridge } from '../../farm/src/arm-bridge/bridge.ts';
import { Controller } from '../src/controller.ts';
import { FarmLink } from '../src/link.ts';
import { CFG, part } from './helpers.ts';

const log = createLogger('test', {
  level: 'silent',
  destination: new Writable({ write: (_c, _e, d) => d() }),
});
let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

describe('arm <-> farm bridge', () => {
  it('hello, heartbeats, an observe and a safely refused cycle, all valid on the farm side', async () => {
    const bridge = new ArmBridge({ log, mode: 'advisory', heartbeatTimeoutSeconds: 3 });
    const port = await bridge.listen('127.0.0.1', 0);
    const got: ArmToFarm[] = [];
    bridge.on('message', (m) => {
      got.push(m);
      if (m.type === 'hello') {
        bridge.send(
          farmMessage('observe_request', { requestId: 'obs-1', printerId: 'p1', expect: 'part' })
        );
        bridge.send(
          farmMessage('cycle_request', {
            cycleId: 'cyc-1',
            printerId: 'p1',
            expected: [{ xMm: 100, yMm: 100, wMm: 15, hMm: 20, angleDeg: 0 }],
            maxPartHeightMm: 20,
            maxAttempts: 3,
            flex: false,
          })
        );
      }
    });
    let ctl!: Controller;
    const link = new FarmLink('127.0.0.1', port, (m) => ctl.receive(m));
    ctl = new Controller({ ...CFG, farm: { ...CFG.farm, port } }, link, {
      look: async () => ({ parts: [part(100, 100, 15, 20, 300)], framePath: 'runtime/cycles/x' }),
      isClear: () => false,
      push: null,
      reachable: () => false,
      retract: null,
      plateZ: () => 0,
      calibratedPrinters: ['p1'],
    });
    cleanup = async () => {
      link.close();
      await bridge.close();
    };
    const deadline = Date.now() + 5000;
    while (!got.some((m) => m.type === 'cycle_result') && Date.now() < deadline) {
      await ctl.step();
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(got.find((m) => m.type === 'hello')).toMatchObject({ calibratedPrinters: ['p1'] });
    expect(got.some((m) => m.type === 'heartbeat')).toBe(true);
    expect(bridge.status().healthy).toBe(true);
    expect(got.find((m) => m.type === 'observe_result')).toMatchObject({
      requestId: 'obs-1',
      clear: false,
    });
    expect(got.find((m) => m.type === 'cycle_result')).toMatchObject({
      cycleId: 'cyc-1',
      result: 'needs_demo',
      attempts: 0,
    });
  });
});
