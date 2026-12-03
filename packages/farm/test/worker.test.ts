// The check worker against a real portal (in-process, temporary data folder).
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { createLogger, rulesConfigSchema } from '@print-farm/shared';
import {
  makePortal,
  setupTeam,
  upload,
  FARM_TOKEN,
  type Portal,
} from '../../portal/test/helpers.ts';
import { PortalClient } from '../src/portal-client/client.ts';
import { CheckWorker, eachLimited } from '../src/pipeline/worker.ts';
import type { Slicer } from '../src/slicer/runner.ts';
import type { AiProvider } from '../src/ai/ai.ts';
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
const goodSlicer: Slicer = {
  slice: async () => ({ ok: true, bytes: sliced, error: null, seconds: 0 }),
};
const crashingSlicer: Slicer = {
  slice: async () => {
    throw new Error('slicer process vanished');
  },
};

let portal: Portal;
let runtime: string;
let base: string;
beforeEach(async () => {
  portal = await makePortal();
  await portal.app.listen({ port: 0, host: '127.0.0.1' });
  const address = portal.app.server.address();
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  runtime = await mkdtemp(path.join(os.tmpdir(), 'farm-runtime-'));
});
afterEach(async () => {
  await portal.close();
  await rm(runtime, { recursive: true, force: true });
});

const worker = (slicer: Slicer, ai: AiProvider | null = null, concurrency = 1) =>
  new CheckWorker({
    ai,
    concurrency,
    portal: new PortalClient(base, FARM_TOKEN),
    slicer,
    rules,
    runtimeDir: runtime,
    orientationCandidates: 3,
    minFaceAreaMm2: 25,
    supportPenaltySecondsPerGram: 600,
    log: createLogger('test', { level: 'silent' }),
  });
// A real closed cube (the portal helpers' default STL is junk that fails the mesh check).
const cube = () => ({ name: 'model', filename: 'cube.stl', data: binaryStl(box(20, 20, 20)) });
// The settings the saved fixture was sliced with, so the farm's settings check passes.
const fixtureSettings = {
  name: 'settings',
  value: JSON.stringify({
    layerHeightMm: 0.2,
    wallLoops: 2,
    infillPercent: 20,
    infillPattern: 'crosshatch',
    topLayers: 4,
    bottomLayers: 3,
    supports: 'normal',
    ironing: false,
  }),
};
const teamJob = async (cookie: string, id: string) =>
  JSON.parse(
    (await portal.app.inject({ method: 'GET', url: `/api/jobs/${id}`, headers: { cookie } })).body
  );

describe('check worker', () => {
  it('checks an upload and posts the report with the slicer thumbnail', async () => {
    const cookie = await setupTeam(portal);
    const model = { name: 'model', filename: 'cube.stl', data: binaryStl(box(20, 20, 20)) };
    const id = JSON.parse((await upload(portal, cookie, [fixtureSettings], model)).body).id;
    expect(await worker(goodSlicer).runOnce()).toBe(1);
    const job = await teamJob(cookie, id);
    expect(job.state).toBe('awaiting_approval');
    expect(job.check.chosen).toMatchObject({ printSeconds: 1422, filamentG: 2.96 });
    expect(job.files.map((f: { name: string }) => f.name)).toEqual([
      'model.stl',
      'view-0.png',
      'thumbnail.png',
      'oriented-auto.stl',
    ]);
    expect(job.history.map((h: { state: string }) => h.state)).toEqual([
      'uploaded',
      'checking',
      'awaiting_approval',
    ]);
    expect(await worker(goodSlicer).runOnce()).toBe(0); // nothing left to check
  });

  it('retries a crashed check, then hands it back saying it is not the team’s fault', async () => {
    const cookie = await setupTeam(portal);
    const id = JSON.parse((await upload(portal, cookie, [fixtureSettings], cube())).body).id;
    const w = worker(crashingSlicer);
    await w.runOnce();
    expect((await teamJob(cookie, id)).state).toBe('uploaded'); // check_retry
    await w.runOnce();
    await w.runOnce();
    const job = await teamJob(cookie, id);
    expect(job.state).toBe('needs_changes');
    expect(job.check.rules[0].fix).toMatch(/not your fault/);
  });

  it('checks up to slicer.concurrency jobs at once, never more (BUILD_SPEC 12.13)', async () => {
    const cookie = await setupTeam(portal);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++)
      ids.push(JSON.parse((await upload(portal, cookie, [fixtureSettings], cube())).body).id);
    let running = 0;
    let most = 0;
    const slowSlicer: Slicer = {
      slice: async (input, opts) => {
        running++;
        most = Math.max(most, running);
        await new Promise((r) => setTimeout(r, 15));
        running--;
        return goodSlicer.slice(input, opts);
      },
    };
    expect(await worker(slowSlicer, null, 2).runOnce()).toBe(5);
    expect(most).toBe(2);
    for (const id of ids) expect((await teamJob(cookie, id)).state).toBe('awaiting_approval');
  });

  it('eachLimited keeps order of start and the limit', async () => {
    const started: number[] = [];
    let running = 0;
    let most = 0;
    await eachLimited([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      started.push(n);
      running++;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, (8 - n) * 2));
      running--;
    });
    expect(started).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(most).toBe(3);
    await eachLimited([], 3, async () => undefined); // nothing to do is fine
  });

  it('skips a job cancelled before the farm reached it and carries on', async () => {
    const cookie = await setupTeam(portal);
    const first = JSON.parse((await upload(portal, cookie, [fixtureSettings], cube())).body).id;
    const second = JSON.parse((await upload(portal, cookie, [fixtureSettings], cube())).body).id;
    const client = new PortalClient(base, FARM_TOKEN);
    await client.event(first, 'check_started'); // another worker already took it
    expect(await worker(goodSlicer).runOnce()).toBe(1);
    expect((await teamJob(cookie, second)).state).toBe('awaiting_approval');
  });

  it('adds AI notes for demos, but a "flag" never changes the job (safety invariant 4)', async () => {
    const cookie = await setupTeam(portal);
    const id = JSON.parse((await upload(portal, cookie, [fixtureSettings], cube())).body).id;
    let seenViews = 0;
    const ai: AiProvider = {
      name: 'test',
      check: async (input) => {
        seenViews = input.views.length;
        return {
          verdict: 'flag',
          flags: [{ type: 'not_coursework', detail: 'Looks like a chess piece.' }],
          studentMessage: 'A demo will take a look.',
          demoNote: 'Possibly not coursework.',
        };
      },
    };
    await worker(goodSlicer, ai).runOnce();
    const job = await teamJob(cookie, id);
    expect(job.state).toBe('awaiting_approval'); // still a human decision
    expect(job.check.aiMessage).toBe('A demo will take a look.');
    expect(seenViews).toBe(1); // the uploaded preview view was passed on
    const work = JSON.parse(
      (
        await portal.app.inject({
          method: 'GET',
          url: '/api/farm/work',
          headers: { authorization: `Bearer ${FARM_TOKEN}` },
        })
      ).body
    );
    expect(work.check).toEqual([]);
  });
});
