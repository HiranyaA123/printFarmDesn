// Arm bridge + cycle coordinator with the fake arm (BUILD_SPEC 7: "all fake-arm
// scenarios behave as specified"; 10: invariants 3 and 5).
import net from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { createLogger, rulesConfigSchema } from '@print-farm/shared';
import {
  demoLogin,
  makePortal,
  setupTeam,
  upload,
  FARM_TOKEN,
  WEB,
  type Portal,
} from '../../portal/test/helpers.ts';
import { PortalClient } from '../src/portal-client/client.ts';
import { CheckWorker } from '../src/pipeline/worker.ts';
import { Dispatcher } from '../src/dispatch/dispatcher.ts';
import { FarmStore } from '../src/dispatch/store.ts';
import { SimPrinterDriver } from '../src/printers/sim.ts';
import { ArmBridge } from '../src/arm-bridge/bridge.ts';
import { CycleCoordinator } from '../src/cycle/coordinator.ts';
import type { Slicer } from '../src/slicer/runner.ts';
import { FakeArm, type Scenario } from '../../../tools/fake-arm.ts';
import { binaryStl, box } from '../../../tools/make-fixtures.ts';

const root = path.join(import.meta.dirname, '..', '..', '..');
const rules = {
  ...rulesConfigSchema.parse(
    parse(await readFile(path.join(root, 'config', 'rules.yaml'), 'utf8'))
  ),
  maxSupportShare: 1,
};
const sliced = new Uint8Array(
  await readFile(path.join(root, 'fixtures', 'gcode3mf', 'overhang-probe-orca-2.5.2.gcode.3mf'))
);
const SETTINGS = {
  layerHeightMm: 0.2,
  wallLoops: 2,
  infillPercent: 20,
  infillPattern: 'crosshatch',
  topLayers: 4,
  bottomLayers: 3,
  supports: 'normal',
  ironing: false,
};
const log = createLogger('test', { level: 'silent' });
const slicer: Slicer = {
  slice: async () => ({ ok: true, bytes: sliced, error: null, seconds: 0 }),
};

let cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

async function setup(
  opts: {
    mode?: 'advisory' | 'active';
    requireDemoConfirm?: boolean;
    scenario?: Scenario;
    disagree?: boolean;
  } = {}
) {
  const portal: Portal = await makePortal();
  await portal.app.listen({ port: 0, host: '127.0.0.1' });
  cleanup.push(() => portal.close());
  const a = portal.app.server.address();
  const client = new PortalClient(
    `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`,
    FARM_TOKEN
  );
  const dir = await mkdtemp(path.join(os.tmpdir(), 'farm-arm-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  let clock = Date.parse('2026-11-28T09:00:00Z');
  const sim = new SimPrinterDriver('p1', {
    now: () => clock,
    prepareSeconds: 2,
    printSeconds: 30,
    coolSeconds: 10,
  });
  await sim.connect();
  const store = new FarmStore(path.join(dir, 'farm.sqlite'));
  cleanup.push(() => store.close());
  const bridge = new ArmBridge({ log, mode: opts.mode ?? 'active', heartbeatTimeoutSeconds: 1 });
  const port = await bridge.listen('127.0.0.1', 0);
  cleanup.push(() => bridge.close());
  const coordinator = new CycleCoordinator({
    bridge,
    store,
    portal: client,
    log,
    coolBedC: 35,
    maxAttempts: 3,
    requireDemoConfirm: opts.requireDemoConfirm ?? true,
    maxPartHeightMm: 150,
    now: () => new Date(clock),
  });
  const dispatcher = new Dispatcher({
    portal: client,
    printers: [{ id: 'p1', name: 'P1S 1', armEnabled: true, useAms: false }],
    drivers: new Map([['p1', sim]]),
    store,
    rules,
    slicer,
    orient: { max: 3, minFaceAreaMm2: 25 },
    runtimeDir: dir,
    log,
    startTimeoutMs: 90_000,
    now: () => new Date(clock),
    coordinator,
  });
  const arm = new FakeArm({
    scenario: opts.scenario ?? 'cleared1',
    printers: ['p1'],
    disagree: opts.disagree ?? false,
    stepMs: 20,
  });
  await arm.connect(port);
  cleanup.push(() => arm.close());
  await vi.waitFor(() => expect(bridge.healthy()).toBe(true));
  const worker = new CheckWorker({
    portal: client,
    slicer,
    rules,
    runtimeDir: dir,
    orientationCandidates: 3,
    minFaceAreaMm2: 25,
    supportPenaltySecondsPerGram: 600,
    log,
  });
  const team = await setupTeam(portal);
  const demo = await demoLogin(portal, 'Sam');
  const body = await upload(portal, team, [{ name: 'settings', value: JSON.stringify(SETTINGS) }], {
    name: 'model',
    filename: 'c.stl',
    data: binaryStl(box(20, 20, 10)),
  });
  const id = JSON.parse(body.body).id as string;
  await worker.runOnce();
  await portal.app.inject({
    method: 'POST',
    url: `/api/demo/jobs/${id}/approve`,
    headers: { ...WEB, cookie: demo },
    payload: {},
  });
  store.setPlateClear('p1', true, 'demo:setup', new Date(clock));
  const state = async () =>
    JSON.parse(
      (
        await portal.app.inject({
          method: 'GET',
          url: `/api/demo/jobs/${id}`,
          headers: { cookie: demo },
        })
      ).body
    ).state as string;
  const command = async (type: string) =>
    portal.app.inject({
      method: 'POST',
      url: '/api/demo/commands',
      headers: { ...WEB, cookie: demo },
      payload: { type, printerId: 'p1', confirm: true },
    });
  const advance = async (ms: number) => {
    clock += ms;
    sim.tick();
    await dispatcher.tick();
  };
  /** Print until FINISH; returns when the dispatcher has seen it. */
  const printToFinish = async () => {
    await dispatcher.tick();
    await advance(3_000);
    expect(arm.received).not.toContain('cycle_request'); // invariant 5: nothing while printing
    await advance(31_000);
  };
  return { portal, store, sim, bridge, arm, dispatcher, state, command, advance, printToFinish };
}

describe('arm cycles (active mode)', () => {
  it('waits for the bed to cool, clears, and needs a demo to confirm before the plate counts as clear', async () => {
    const t = await setup();
    await t.printToFinish();
    expect(await t.state()).toBe('cooling');
    expect(t.arm.received).not.toContain('cycle_request'); // bed still hot
    await t.advance(10_000); // cooled below 35 °C
    await vi.waitFor(async () =>
      expect(t.store.activePlate('p1')?.status).toBe('awaiting_confirm')
    );
    expect(await t.state()).toBe('clearing');
    expect(t.store.flags('p1').plateClear).toBe(false); // not until a demo confirms (invariant 3)
    await t.command('confirm_clear');
    await t.dispatcher.tick();
    expect(await t.state()).toBe('ready');
    expect(t.store.flags('p1')).toMatchObject({ plateClear: true });
    expect(t.store.flags('p1').setBy).toMatch(/^arm:cycle-/);
  });

  it('without demo confirmation, a clear from the arm makes the job ready by itself', async () => {
    const t = await setup({ requireDemoConfirm: false, scenario: 'cleared3' });
    await t.printToFinish();
    await t.advance(10_000);
    await vi.waitFor(async () => expect(await t.state()).toBe('ready'), { timeout: 3000 });
    expect(t.store.flags('p1').setBy).toMatch(/^arm:/);
  });

  for (const scenario of ['needs_demo', 'fault'] as const)
    it(`hands the plate to a demo when the arm reports ${scenario}`, async () => {
      const t = await setup({ scenario });
      await t.printToFinish();
      await t.advance(10_000);
      await vi.waitFor(async () => expect(await t.state()).toBe('needs_demo'), { timeout: 3000 });
      expect(t.store.flags('p1').plateClear).toBe(false);
      await t.command('plate_cleared');
      await t.dispatcher.tick();
      expect(await t.state()).toBe('ready');
      expect(t.store.flags('p1').setBy).toBe('demo:Sam');
    });

  it('if the arm’s heartbeat stops mid-cycle, a demo takes over', async () => {
    const t = await setup({ scenario: 'heartbeat-stops' });
    await t.printToFinish();
    await t.advance(10_000);
    await vi.waitFor(() => expect(t.store.activePlate('p1')?.status).toBe('clearing'));
    await new Promise((r) => setTimeout(r, 1300)); // heartbeat timeout is 1 s in this test
    await t.dispatcher.tick();
    expect(await t.state()).toBe('needs_demo');
    expect(t.arm.received).toContain('abort');
  });

  it('a printer with no healthy arm goes straight to the demo', async () => {
    const t = await setup();
    t.arm.close();
    await vi.waitFor(() => expect(t.bridge.healthy()).toBe(false));
    await t.printToFinish();
    expect(await t.state()).toBe('needs_demo');
  });
});

describe('advisory mode (Phase 2)', () => {
  it('asks the camera after FINISH and after Plate cleared, and tracks agreement', async () => {
    const t = await setup({ mode: 'advisory' });
    await t.printToFinish();
    expect(await t.state()).toBe('needs_demo'); // demos still remove parts
    await vi.waitFor(() => expect(t.store.agreementRate()).toBe(1));
    await t.command('plate_cleared');
    await t.dispatcher.tick();
    await vi.waitFor(() =>
      expect(t.arm.received.filter((m) => m === 'observe_request')).toHaveLength(2)
    );
    await vi.waitFor(() => expect(t.store.agreementRate()).toBe(1));
    const printers = JSON.parse(
      (
        await t.portal.app.inject({
          method: 'GET',
          url: '/api/demo/printers',
          headers: { cookie: await demoLogin(t.portal, 'X') },
        })
      ).body
    );
    expect(printers.snapshot.arm).toMatchObject({
      online: true,
      mode: 'advisory',
      agreementRate: 1,
    });
  });

  it('records disagreement when the camera is wrong', async () => {
    const t = await setup({ mode: 'advisory', disagree: true });
    await t.printToFinish();
    await vi.waitFor(() => expect(t.store.agreementRate()).toBe(0));
  });
});

const NL = String.fromCharCode(10);

describe('bridge', () => {
  it('ignores junk, needs hello + heartbeat to be healthy, and accepts one arm at a time', async () => {
    const bridge = new ArmBridge({ log, mode: 'active', heartbeatTimeoutSeconds: 1 });
    const port = await bridge.listen('127.0.0.1', 0);
    cleanup.push(() => bridge.close());
    const first = net.connect(port, '127.0.0.1');
    cleanup.push(() => first.destroy());
    await new Promise((r) => first.once('connect', r));
    const now = () => new Date().toISOString();
    first.write('not json' + NL);
    first.write(JSON.stringify({ type: 'heartbeat', id: 'x' }) + NL); // missing fields
    await new Promise((r) => setTimeout(r, 100));
    expect(bridge.healthy()).toBe(false);
    const replies: string[] = [];
    first.setEncoding('utf8');
    first.on('data', (d: string) => replies.push(d));
    first.write(
      JSON.stringify({
        type: 'hello',
        id: '1',
        ts: now(),
        version: 't',
        calibratedPrinters: ['p1'],
        capabilities: [],
      }) + NL
    );
    first.write(JSON.stringify({ type: 'heartbeat', id: '2', ts: now(), state: 'IDLE' }) + NL);
    await vi.waitFor(() => expect(bridge.healthy()).toBe(true));
    await vi.waitFor(() => expect(replies.join('')).toMatch(/"hello_ack".*"mode":"active"/));
    const second = net.connect(port, '127.0.0.1');
    cleanup.push(() => second.destroy());
    const refused = await new Promise<string>((resolve) => {
      let text = '';
      second.setEncoding('utf8');
      second.on('data', (d: string) => (text += d));
      second.on('close', () => resolve(text));
    });
    expect(refused).toMatch(/"BUSY"/);
    expect(bridge.healthy()).toBe(true);
    first.write(JSON.stringify({ type: 'heartbeat', id: '3', ts: now(), state: 'ESTOP' }) + NL);
    await vi.waitFor(() => expect(bridge.healthy()).toBe(false)); // e-stop is never healthy
  });
});
