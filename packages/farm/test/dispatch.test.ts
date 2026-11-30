// Dispatcher + plate-clear interlock against a real portal (in-process) and simulated
// printers on a test clock (BUILD_SPEC 7: interlock tests, 10: safety invariants).
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
import { Dispatcher, type PrinterInfo } from '../src/dispatch/dispatcher.ts';
import { FarmStore } from '../src/dispatch/store.ts';
import { SimPrinterDriver } from '../src/printers/sim.ts';
import type { Slicer } from '../src/slicer/runner.ts';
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
// The settings the fixture was sliced with, so "were the settings applied?" passes.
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

let portal: Portal;
let base: string;
let dir: string;
let clock: number;
let store: FarmStore;
let sims: Map<string, SimPrinterDriver>;
let slicerCalls: Array<{ placement: string | undefined }>;
let dispatcher: Dispatcher;
let worker: CheckWorker;
let team: string;
let demo: string;

const slicer: Slicer = {
  slice: async (_input, opts) => {
    slicerCalls.push({ placement: opts.placement });
    return { ok: true, bytes: sliced, error: null, seconds: 0 };
  },
};
const PRINTERS: PrinterInfo[] = [
  { id: 'p1', name: 'P1S 1', armEnabled: false, useAms: false },
  { id: 'p2', name: 'P1S 2', armEnabled: false, useAms: false },
];

beforeEach(async () => {
  portal = await makePortal();
  await portal.app.listen({ port: 0, host: '127.0.0.1' });
  const a = portal.app.server.address();
  base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
  dir = await mkdtemp(path.join(os.tmpdir(), 'farm-dispatch-'));
  clock = Date.parse('2026-11-28T09:00:00Z');
  store = new FarmStore(path.join(dir, 'farm.sqlite'));
  sims = new Map(
    PRINTERS.map((p) => [
      p.id,
      new SimPrinterDriver(p.id, { now: () => clock, printSeconds: 60, prepareSeconds: 5 }),
    ])
  );
  for (const s of sims.values()) await s.connect();
  slicerCalls = [];
  const client = new PortalClient(base, FARM_TOKEN);
  dispatcher = new Dispatcher({
    portal: client,
    printers: PRINTERS,
    drivers: sims,
    store,
    rules,
    slicer,
    orient: { max: 3, minFaceAreaMm2: 25 },
    runtimeDir: dir,
    log,
    startTimeoutMs: 90_000,
    now: () => new Date(clock),
  });
  worker = new CheckWorker({
    portal: client,
    slicer,
    rules,
    runtimeDir: dir,
    orientationCandidates: 3,
    minFaceAreaMm2: 25,
    supportPenaltySecondsPerGram: 600,
    log,
  });
  team = await setupTeam(portal);
  demo = await demoLogin(portal, 'Sam');
});
afterEach(async () => {
  store.close();
  await portal.close();
  await rm(dir, { recursive: true, force: true });
});

const advance = (ms: number) => {
  clock += ms;
  for (const s of sims.values()) s.tick();
};
const job = async (id: string) =>
  JSON.parse(
    (
      await portal.app.inject({
        method: 'GET',
        url: `/api/demo/jobs/${id}`,
        headers: { cookie: demo },
      })
    ).body
  );
/** Upload, check (fake slicer) and approve a cube; returns the job id. */
async function approvedJob(size = 20, cookie = team) {
  const body = await upload(
    portal,
    cookie,
    [{ name: 'settings', value: JSON.stringify(SETTINGS) }],
    {
      name: 'model',
      filename: 'c.stl',
      data: binaryStl(box(size, size, 10)),
    }
  );
  const id = JSON.parse(body.body).id as string;
  await worker.runOnce();
  const r = await portal.app.inject({
    method: 'POST',
    url: `/api/demo/jobs/${id}/approve`,
    headers: { ...WEB, cookie: demo },
    payload: {},
  });
  expect(JSON.parse(r.body).state).toBe('queued');
  return id;
}
async function demoCommand(type: string, printerId: string) {
  const r = await portal.app.inject({
    method: 'POST',
    url: '/api/demo/commands',
    headers: { ...WEB, cookie: demo },
    payload: { type, printerId, confirm: true },
  });
  return JSON.parse(r.body) as { id: string; error?: string };
}
const commandResult = async (id: string) => {
  const r = JSON.parse(
    (
      await portal.app.inject({
        method: 'GET',
        url: '/api/demo/printers',
        headers: { cookie: demo },
      })
    ).body
  );
  return r.recent.find((c: { id: string }) => c.id === id);
};

describe('dispatcher', () => {
  it('prints approved jobs together on one plate, then waits for a demo to clear it', async () => {
    const ids = [await approvedJob(), await approvedJob(25), await approvedJob(15)];
    store.setPlateClear('p1', true, 'demo:setup', new Date(clock));
    await dispatcher.tick();
    expect(sims.get('p1')!.starts).toHaveLength(1); // one shared plate
    expect(slicerCalls.at(-1)!.placement).toBe('keep');
    expect(store.flags('p1').plateClear).toBe(false); // invariant 2
    for (const id of ids) expect((await job(id)).state).toBe('dispatching');
    expect(sims.get('p2')!.starts).toHaveLength(0); // p2 was never confirmed clear (invariant 1)

    advance(6_000);
    await dispatcher.tick();
    for (const id of ids) expect((await job(id)).state).toBe('printing');
    const status = JSON.parse(
      (
        await portal.app.inject({
          method: 'GET',
          url: '/api/demo/printers',
          headers: { cookie: demo },
        })
      ).body
    );
    expect(status.snapshot.printers.find((p: { id: string }) => p.id === 'p1')).toMatchObject({
      gcodeState: 'RUNNING',
      plateClear: false,
    });

    // "Plate cleared" while printing is refused by the portal (and would be by the farm).
    expect((await demoCommand('plate_cleared', 'p1')).error).toMatch(/still printing/);

    advance(61_000);
    await dispatcher.tick();
    for (const id of ids) expect((await job(id)).state).toBe('needs_demo');
    expect(store.flags('p1').plateClear).toBe(false);

    const cmd = await demoCommand('plate_cleared', 'p1');
    await dispatcher.tick();
    expect(await commandResult(cmd.id)).toMatchObject({ ok: true });
    for (const id of ids) expect((await job(id)).state).toBe('ready');
    expect(store.flags('p1')).toMatchObject({ plateClear: true, setBy: 'demo:Sam' }); // invariant 3
  });

  it('a failed print fails its jobs and leaves the plate not clear', async () => {
    const id = await approvedJob();
    store.setPlateClear('p1', true, 'demo:setup', new Date(clock));
    sims.get('p1')!.failNextPrintAt = 40;
    await dispatcher.tick();
    advance(6_000);
    await dispatcher.tick();
    advance(40_000);
    await dispatcher.tick();
    const j = await job(id);
    expect(j.state).toBe('failed');
    expect(j.failureReason).toMatch(/Simulated failure/);
    expect(store.flags('p1').plateClear).toBe(false);
    const another = await approvedJob();
    await dispatcher.tick();
    expect((await job(another)).state).toBe('queued'); // nothing prints until a demo clears p1
    expect(sims.get('p1')!.starts).toHaveLength(1);
  });

  it('fails the plate if the printer never starts, and keeps it not clear', async () => {
    const id = await approvedJob();
    store.setPlateClear('p1', true, 'demo:setup', new Date(clock));
    sims.get('p1')!.refuseNextStart = true;
    await dispatcher.tick();
    advance(91_000);
    await dispatcher.tick();
    expect((await job(id)).state).toBe('failed');
    expect(store.flags('p1').plateClear).toBe(false);
  });

  it('respects pause, and treats a printer it cannot reach at start-up as not clear', async () => {
    store.setPlateClear('p1', true, 'demo:setup', new Date(clock));
    store.setPlateClear('p2', true, 'demo:setup', new Date(clock));
    await dispatcher.tick(); // the farm reports its printers before demos can send commands
    sims.get('p2')!.goOffline();
    dispatcher.init();
    expect(store.flags('p1').plateClear).toBe(true);
    expect(store.flags('p2').plateClear).toBe(false);
    const pause = await demoCommand('pause', 'p1');
    await dispatcher.tick();
    expect(await commandResult(pause.id)).toMatchObject({ ok: true });
    const id = await approvedJob();
    await dispatcher.tick();
    expect((await job(id)).state).toBe('queued');
    await demoCommand('resume', 'p1');
    await dispatcher.tick(); // resume applied, then dispatch in the same tick
    expect((await job(id)).state).toBe('dispatching');
  });

  it('never prints on an occupied plate over a long random run (safety invariants 1–3)', async () => {
    // A physical model of each plate: occupied from the moment a print starts until a
    // demo (who only presses when the printer has stopped) clears it.
    const occupied = new Map(PRINTERS.map((p) => [p.id, false]));
    for (const p of PRINTERS) store.setPlateClear(p.id, true, 'demo:setup', new Date(clock));
    // Several teams: each team may only have 10 prints in progress.
    const teams = [
      team,
      ...(await Promise.all(
        ['1A', '2B', '3C', '4D', '1E'].map((t) => setupTeam(portal, t, '135790'))
      )),
    ];
    let made = 0;
    let seed = 42;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const startsBefore = new Map(PRINTERS.map((p) => [p.id, 0]));
    for (let step = 0; step < 120; step++) {
      const r = rand();
      const p = PRINTERS[Math.floor(rand() * PRINTERS.length)]!;
      const sim = sims.get(p.id)!;
      if (r < 0.15) await approvedJob(10 + Math.floor(rand() * 30), teams[made++ % teams.length]);
      else if (r < 0.3) {
        const s = sim.state();
        if (s.online && !['PREPARE', 'RUNNING', 'PAUSE'].includes(s.gcodeState ?? '')) {
          const cmd = await demoCommand('plate_cleared', p.id);
          await dispatcher.tick();
          if (cmd.id && (await commandResult(cmd.id))?.ok) occupied.set(p.id, false);
        }
      } else if (r < 0.35) sim.failNextPrintAt = 30;
      else if (r < 0.38) sim.goOffline();
      else if (r < 0.45) sim.goOnline();
      else if (r < 0.5) await demoCommand(rand() < 0.5 ? 'pause' : 'resume', p.id);
      else advance(Math.floor(rand() * 40_000));
      await dispatcher.tick();
      for (const q of PRINTERS) {
        const starts = sims.get(q.id)!.starts.length;
        if (starts > startsBefore.get(q.id)!) {
          expect(
            occupied.get(q.id),
            `step ${step}: print started on an occupied plate (${q.id})`
          ).toBe(false);
          occupied.set(q.id, true);
          startsBefore.set(q.id, starts);
        }
        if (store.flags(q.id).plateClear)
          expect(occupied.get(q.id), `step ${step}: ${q.id} marked clear while occupied`).toBe(
            false
          );
        if (store.flags(q.id).plateClear) expect(store.flags(q.id).setBy).toMatch(/^demo:/);
      }
    }
    expect([...sims.values()].reduce((n, s) => n + s.starts.length, 0)).toBeGreaterThan(2); // the run did print
  }, 120_000);
});
