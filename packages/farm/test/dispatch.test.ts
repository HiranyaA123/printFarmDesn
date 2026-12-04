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
import { Dispatcher, HELD_ALERT_AFTER, type PrinterInfo } from '../src/dispatch/dispatcher.ts';
import { parseStl } from '../src/mesh/mesh.ts';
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
async function approvedJob(size = 20, cookie = team, copies = 1) {
  const body = await upload(
    portal,
    cookie,
    [
      { name: 'settings', value: JSON.stringify(SETTINGS) },
      { name: 'copies', value: String(copies) },
    ],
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

  it('prints all copies of a job on one plate, each with a tag, and claims the job once', async () => {
    const triple = await approvedJob(20, team, 3);
    const single = await approvedJob(15);
    const checked = await job(triple);
    expect(
      checked.checkReport.rules.find((r: { id: string }) => r.id === 'copies_fit')
    ).toMatchObject({
      pass: true,
    });
    store.setPlateClear('p1', true, 'demo:setup', new Date(clock));
    await dispatcher.tick();
    expect(sims.get('p1')!.starts).toHaveLength(1);
    const plate = store.activePlate('p1')!;
    expect(plate.jobIds.sort()).toEqual([triple, single].sort()); // each job once
    const layout = plate.layout as Array<{ jobId: string }>;
    expect(layout.filter((p) => p.jobId === triple)).toHaveLength(3);
    expect(layout.filter((p) => p.jobId === single)).toHaveLength(1);
    for (const id of [triple, single]) expect((await job(id)).state).toBe('dispatching');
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

// ---------- BUILD_SPEC 12.13: a plate that will not slice must not block the queue ----------
describe('a plate that will not slice', () => {
  it('halves the plate to find the bad part, holds it back, prints the rest and alerts demos', async () => {
    // The oldest job becomes a 30 mm tall cube on the plate, which the test slicer refuses.
    // (The fake check slicer makes every part the same fixture, so the cube is swapped in
    // where the dispatcher downloads the parts.)
    const bad = await approvedJob();
    const good = [await approvedJob(), await approvedJob(15), await approvedJob(12)];
    const real = dispatcher.d.portal;
    const portalWithCube = new Proxy(real, {
      get(target, key) {
        if (key === 'download')
          return async (jobId: string, name: string) =>
            jobId === bad
              ? new Uint8Array(binaryStl(box(30, 30, 30)))
              : target.download(jobId, name);
        const v = Reflect.get(target, key) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const plateSizes: number[] = [];
    const refusing: Slicer = {
      slice: async (input, opts) => {
        const mesh = parseStl(new Uint8Array(await readFile(input)));
        let top = -Infinity;
        let bottom = Infinity;
        for (let i = 2; i < mesh.positions.length; i += 3) {
          top = Math.max(top, mesh.positions[i]!);
          bottom = Math.min(bottom, mesh.positions[i]!);
        }
        plateSizes.push(top - bottom);
        return top - bottom > 27
          ? { ok: false, bytes: null, error: 'simulated slicer crash', seconds: 0 }
          : slicer.slice(input, opts);
      },
    };
    dispatcher = new Dispatcher({ ...dispatcher.d, portal: portalWithCube, slicer: refusing });
    store.setPlateClear('p1', true, 'demo:setup', new Date(clock));

    await dispatcher.tick(); // all four on one plate: fails
    await dispatcher.tick(); // half the plate: still has the cube, fails
    await dispatcher.tick(); // the cube alone: fails, so it is held back
    expect(dispatcher.held.get(bad)).toMatchObject({ failures: 1 });
    await dispatcher.tick(); // the three others share the next plate
    expect(sims.get('p1')!.starts).toHaveLength(1);
    for (const id of good) expect((await job(id)).state).toBe('dispatching');
    expect((await job(bad)).state).toBe('queued'); // never failed or changed by the farm

    // While it is held back it is not sliced again on every tick.
    store.setPlateClear('p2', true, 'demo:setup', new Date(clock));
    const calls = plateSizes.length;
    advance(10_000);
    await dispatcher.tick();
    expect(plateSizes.length).toBe(calls);

    // It is retried later, waiting longer each time; then demos are told.
    for (let n = 2; n <= HELD_ALERT_AFTER; n++) {
      advance(30 * 60_000);
      await dispatcher.tick();
      expect(dispatcher.held.get(bad)?.failures).toBe(n);
    }
    const number = (await job(bad)).number;
    const alerts = await demoGet('/api/demo/alerts');
    expect(alerts.map((a: { message: string }) => a.message)).toContain(
      `Print #${number} would not slice onto a plate (${HELD_ALERT_AFTER} tries: simulated slicer crash). The rest of the queue keeps printing. Fix its settings in All prints, or cancel it.`
    );

    // Cancelling it clears the alert.
    const r = await portal.app.inject({
      method: 'POST',
      url: `/api/jobs/${bad}/cancel`,
      headers: { ...WEB, cookie: demo },
      payload: {},
    });
    expect(r.statusCode).toBe(200);
    await dispatcher.tick();
    expect(dispatcher.held.size).toBe(0);
    expect(JSON.stringify(await demoGet('/api/demo/alerts'))).not.toMatch(/would not slice/);
  });
});

// ---------- BUILD_SPEC 12.12: printers managed from the demo portal ----------
const demoGet = async (url: string) =>
  JSON.parse((await portal.app.inject({ method: 'GET', url, headers: { cookie: demo } })).body);

describe('printers added, turned off and removed by demos', () => {
  it('gives a printer that is out of service no new prints and no offline alerts', async () => {
    store.setPlateClear('p1', true, 'demo:setup', new Date(clock));
    await dispatcher.tick();
    const off = await demoCommand('disable', 'p1');
    await dispatcher.tick();
    expect(await commandResult(off.id)).toMatchObject({ ok: true });
    expect(store.flags('p1').disabled).toBe(true);
    const id = await approvedJob();
    await dispatcher.tick();
    expect((await job(id)).state).toBe('queued');
    expect(sims.get('p1')!.starts).toHaveLength(0);
    // Out of service on purpose: no "offline" alert for it, and the demos see why.
    sims.get('p1')!.goOffline();
    await dispatcher.tick();
    const alerts = (await demoGet('/api/demo/alerts')) as Array<{ message: string }>;
    expect(alerts.map((a) => a.message).join(' ')).not.toMatch(/P1S 1 is offline/);
    const status = await demoGet('/api/demo/printers');
    expect(status.snapshot.printers.find((p: { id: string }) => p.id === 'p1')).toMatchObject({
      disabled: true,
      removable: false,
    });
    sims.get('p1')!.goOnline();
    await demoCommand('enable', 'p1');
    await dispatcher.tick();
    expect((await job(id)).state).toBe('dispatching');
  });

  it('adds a printer that starts NOT clear, never keeps its access code, and removes it', async () => {
    dispatcher.d.makeDriver = (p) =>
      new SimPrinterDriver(p.id, { now: () => clock, printSeconds: 60, prepareSeconds: 5 });
    await dispatcher.tick();
    const add = await portal.app.inject({
      method: 'POST',
      url: '/api/demo/printers',
      headers: { ...WEB, cookie: demo },
      payload: {
        name: 'P1S 4',
        host: '192.168.1.54',
        serial: '01P00A000000004',
        accessCode: 'secret-8x',
        driver: 'sim',
      },
    });
    expect(add.statusCode).toBe(200);
    const cmd = JSON.parse(add.body);
    expect(cmd.printerId).toBe('p1s-4');
    expect(add.body).not.toMatch(/secret-8x/);
    expect(JSON.stringify(await demoGet('/api/demo/printers'))).not.toMatch(/secret-8x/);

    await dispatcher.tick();
    expect(await commandResult(cmd.id)).toMatchObject({ ok: true });
    // Safety invariant 3: a new printer is not clear until a demo says so.
    expect(store.flags('p1s-4').plateClear).toBe(false);
    expect(store.addedPrinters().map((p) => p.id)).toEqual(['p1s-4']);
    const status = await demoGet('/api/demo/printers');
    expect(status.snapshot.printers.find((p: { id: string }) => p.id === 'p1s-4')).toMatchObject({
      name: 'P1S 4',
      online: true,
      plateClear: false,
      removable: true,
    });
    // Once the farm has it, the portal keeps no copy of the access code.
    const stored = portal.db.$client
      .prepare("SELECT payload FROM commands WHERE type = 'add_printer'")
      .all();
    expect(JSON.stringify(stored)).not.toMatch(/secret-8x/);
    expect(JSON.stringify(await demoGet('/api/demo/activity'))).not.toMatch(/secret-8x/);

    const id = await approvedJob();
    await dispatcher.tick();
    expect((await job(id)).state).toBe('queued'); // no plate is clear yet (invariant 1)
    await demoCommand('plate_cleared', 'p1s-4');
    await dispatcher.tick();
    expect((await job(id)).printerId).toBe('p1s-4');

    // farm.yaml printers can't be removed from the portal.
    expect((await demoCommand('remove_printer', 'p1')).error).toMatch(/farm\.yaml/);
    // A printer with a plate on record can't be removed either.
    const busy = await demoCommand('remove_printer', 'p1s-4');
    await dispatcher.tick();
    expect(await commandResult(busy.id)).toMatchObject({ ok: false });
    expect(store.addedPrinters()).toHaveLength(1);
  });

  it('removes an added printer once its plate is clear, and forgets it after a restart', async () => {
    dispatcher.d.makeDriver = (p) =>
      new SimPrinterDriver(p.id, { now: () => clock, printSeconds: 60, prepareSeconds: 5 });
    await dispatcher.tick();
    await portal.app.inject({
      method: 'POST',
      url: '/api/demo/printers',
      headers: { ...WEB, cookie: demo },
      payload: {
        name: 'Spare',
        host: '10.0.0.9',
        serial: 'ABC123456',
        accessCode: 'x1234567',
        driver: 'sim',
      },
    });
    await dispatcher.tick();
    expect(store.addedPrinters()).toHaveLength(1);
    const rm = await demoCommand('remove_printer', 'spare');
    await dispatcher.tick();
    expect(await commandResult(rm.id)).toMatchObject({ ok: true });
    expect(store.addedPrinters()).toHaveLength(0);
    expect(dispatcher.snapshot().map((p) => p.id)).toEqual(['p1', 'p2']);
  });
});

// ---------- BUILD_SPEC 12.12: the team picks which face sits on the plate ----------
describe("the team's orientation and a demo's settings fix", () => {
  it('slices and prints the face the team picked, and tells the team if it cannot', async () => {
    const body = await upload(
      portal,
      team,
      [
        { name: 'settings', value: JSON.stringify(SETTINGS) },
        { name: 'orientation', value: JSON.stringify({ down: [1, 0, 0] }) },
      ],
      { name: 'model', filename: 'c.stl', data: binaryStl(box(20, 20, 10)) }
    );
    const id = JSON.parse(body.body).id as string;
    expect((await job(id)).orientation).toEqual({ down: [1, 0, 0] });
    await worker.runOnce();
    const checked = await job(id);
    expect(checked.state).toBe('awaiting_approval');
    expect(checked.checkReport.candidates[0].id).toBe('picked');
    expect(checked.checkReport.chosenId).toBe('picked'); // never swapped for a "better" one
    await portal.app.inject({
      method: 'POST',
      url: `/api/demo/jobs/${id}/approve`,
      headers: { ...WEB, cookie: demo },
      payload: {},
    });
    store.setPlateClear('p1', true, 'demo:setup', new Date(clock));
    await dispatcher.tick();
    const plate = store.activePlate('p1')!;
    // The 20 × 20 × 10 block stands on its 20 × 10 side: 20 mm tall.
    const size = (plate.layout as Array<{ size: number[] }>)[0]!.size;
    expect(size[2]).toBeCloseTo(20, 3);
    expect(Math.min(size[0]!, size[1]!)).toBeCloseTo(10, 3);
  });

  it('a picked face the slicer cannot use comes back to the team with a fix', async () => {
    const failing: Slicer = {
      slice: async (input, opts) =>
        input.endsWith('picked.stl')
          ? {
              ok: false,
              bytes: null,
              error: 'No object is fully inside the print volume.',
              seconds: 0,
            }
          : slicer.slice(input, opts),
    };
    const w = new CheckWorker({ ...worker.opts, slicer: failing });
    const body = await upload(
      portal,
      team,
      [
        { name: 'settings', value: JSON.stringify(SETTINGS) },
        { name: 'orientation', value: JSON.stringify({ down: [0, 1, 0] }) },
      ],
      { name: 'model', filename: 'c.stl', data: binaryStl(box(20, 20, 10)) }
    );
    const id = JSON.parse(body.body).id as string;
    await w.runOnce();
    const j = await job(id);
    expect(j.state).toBe('needs_changes');
    expect(j.checkReport.chosenId).toBeNull();
    expect(j.checkReport.rules.find((r: { pass: boolean }) => !r.pass).fix).toMatch(
      /Let the farm choose/
    );
  });

  it('refuses an orientation that is not a direction', async () => {
    const r = await upload(portal, team, [
      { name: 'orientation', value: JSON.stringify({ down: [0, 0, 5] }) },
    ]);
    expect(r.statusCode).toBe(400);
    expect(r.body).toMatch(/orientation/i);
  });

  it('a demo fixes the settings: the job is checked again, re-approved, and the team is told', async () => {
    const id = await approvedJob();
    const fix = (printSettings: unknown) =>
      portal.app.inject({
        method: 'POST',
        url: `/api/demo/jobs/${id}/settings`,
        headers: { ...WEB, cookie: demo },
        payload: { printSettings },
      });
    // The lab's limits still apply to demos.
    expect((await fix({ ...SETTINGS, layerHeightMm: 0.33 })).statusCode).toBe(400);
    expect((await fix(SETTINGS)).body).toMatch(/Nothing changed/);
    const r = await fix({ ...SETTINGS, supports: 'tree' });
    expect(r.statusCode).toBe(200);
    const j = await job(id);
    expect(j).toMatchObject({ state: 'uploaded', chosenCandidateId: null, approvedAt: null });
    expect(j.printSettings.supports).toBe('tree');
    expect(j.history.at(-1)).toMatchObject({
      event: 'recheck',
      by: 'demo:Sam',
      reason: 'Supports: Normal supports → Tree supports',
    });
    // The farm checks it again with the new settings.
    const work = await new PortalClient(base, FARM_TOKEN).work();
    expect(work.check.find((c) => c.id === id)?.printSettings?.supports).toBe('tree');
    expect(work.queued.find((c) => c.id === id)).toBeUndefined();
    // The team's updates feed says what changed, without the demo's name.
    const feed = JSON.parse(
      (
        await portal.app.inject({
          method: 'GET',
          url: '/api/team/updates',
          headers: { cookie: team },
        })
      ).body
    );
    const update = feed.items.find((u: { message: string }) =>
      /changed the print settings/.test(u.message)
    );
    expect(update.reason).toBe('Supports: Normal supports → Tree supports');
    expect(JSON.stringify(feed)).not.toMatch(/Sam/);
  });
});
