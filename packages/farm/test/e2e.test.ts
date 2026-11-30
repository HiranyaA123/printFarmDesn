// End-to-end (BUILD_SPEC 7, M5): a team uploads, the farm checks with real OrcaSlicer,
// a demo approves, the plate prints on a simulated P1S, a demo clears it, the job is
// ready and the team's updates feed says so. Skipped where OrcaSlicer isn't installed.
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
import { OrcaSlicer } from '../src/slicer/runner.ts';

const root = path.join(import.meta.dirname, '..', '..', '..');
const orca = [process.env.ORCA_SLICER, 'C:/Program Files/OrcaSlicer/orca-slicer.exe'].find(
  (p): p is string => !!p && existsSync(p)
);

describe.skipIf(!orca)('end to end with real OrcaSlicer', () => {
  let portal: Portal;
  let dir: string;
  let store: FarmStore;
  beforeAll(async () => {
    portal = await makePortal();
    await portal.app.listen({ port: 0, host: '127.0.0.1' });
    dir = await mkdtemp(path.join(os.tmpdir(), 'farm-e2e-'));
  });
  afterAll(async () => {
    store?.close();
    await portal.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('upload → check → approve → print → plate cleared → ready, shown to the team', async () => {
    const a = portal.app.server.address();
    const client = new PortalClient(
      `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`,
      FARM_TOKEN
    );
    const rules = rulesConfigSchema.parse(
      parse(await readFile(path.join(root, 'config', 'rules.yaml'), 'utf8'))
    );
    const slicer = new OrcaSlicer({
      executable: orca!,
      datadir: path.join(dir, 'orca'),
      profiles: {
        machine: path.join(root, 'fixtures', 'orca-probe', 'machine.json'),
        process: path.join(root, 'fixtures', 'orca-probe', 'process.json'),
        filament: path.join(root, 'fixtures', 'orca-probe', 'filament.json'),
      },
      timeoutSeconds: 120,
      lowPriority: false,
    });
    const log = createLogger('e2e', { level: 'silent' });
    let clock = Date.now();
    const sim = new SimPrinterDriver('p1', {
      now: () => clock,
      prepareSeconds: 2,
      printSeconds: 30,
    });
    await sim.connect();
    store = new FarmStore(path.join(dir, 'farm.sqlite'));
    const dispatcher = new Dispatcher({
      portal: client,
      printers: [{ id: 'p1', name: 'Sim P1S', armEnabled: false, useAms: false }],
      drivers: new Map([['p1', sim]]),
      store,
      rules,
      slicer,
      orient: { max: 4, minFaceAreaMm2: 25 },
      runtimeDir: dir,
      log,
      startTimeoutMs: 90_000,
      now: () => new Date(clock),
    });
    const worker = new CheckWorker({
      portal: client,
      slicer,
      rules,
      runtimeDir: dir,
      orientationCandidates: 4,
      minFaceAreaMm2: 25,
      supportPenaltySecondsPerGram: 600,
      log,
    });

    const team = await setupTeam(portal);
    const demo = await demoLogin(portal, 'E2E');
    const stl = await readFile(path.join(root, 'fixtures', 'stl', 'bridge-overhang.stl'));
    const id = JSON.parse(
      (
        await upload(portal, team, [], {
          name: 'model',
          filename: 'bridge.stl',
          data: stl,
        })
      ).body
    ).id;
    const job = async () =>
      JSON.parse(
        (
          await portal.app.inject({
            method: 'GET',
            url: `/api/demo/jobs/${id}`,
            headers: { cookie: demo },
          })
        ).body
      );

    await worker.runOnce();
    expect((await job()).state).toBe('awaiting_approval');
    expect(
      (
        await portal.app.inject({
          method: 'POST',
          url: `/api/demo/jobs/${id}/approve`,
          headers: { ...WEB, cookie: demo },
          payload: {},
        })
      ).statusCode
    ).toBe(200);

    await dispatcher.tick(); // reports printers; p1 is not yet confirmed clear
    expect((await job()).state).toBe('queued');
    await portal.app.inject({
      method: 'POST',
      url: '/api/demo/commands',
      headers: { ...WEB, cookie: demo },
      payload: { type: 'plate_cleared', printerId: 'p1', confirm: true },
    });
    await dispatcher.tick(); // clears p1, plans and slices the plate, starts it
    expect((await job()).state).toBe('dispatching');
    expect(sim.starts).toHaveLength(1);

    for (const step of [3_000, 31_000]) {
      clock += step;
      sim.tick();
      await dispatcher.tick();
    }
    expect((await job()).state).toBe('needs_demo');
    await portal.app.inject({
      method: 'POST',
      url: '/api/demo/commands',
      headers: { ...WEB, cookie: demo },
      payload: { type: 'plate_cleared', printerId: 'p1', confirm: true },
    });
    await dispatcher.tick();
    const done = await job();
    expect(done.state).toBe('ready');
    expect(done.plateId).toMatch(/^plate-/);
    expect(done.printerId).toBe('p1');

    // The team hears about it on its page (no emails, BUILD_SPEC 12.11).
    const updates = JSON.parse(
      (
        await portal.app.inject({
          method: 'GET',
          url: '/api/team/updates',
          headers: { cookie: team },
        })
      ).body
    );
    expect(updates.items[0]).toMatchObject({ state: 'ready', unseen: true });
    expect(updates.items[0].message).toMatch(/is ready to collect/);
  }, 240_000);
});
