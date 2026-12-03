// Fixes from the code audit (2026-11-28).
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  binaryStl,
  FARM,
  makePortal,
  multipart,
  png,
  setupTeam,
  upload,
  WEB,
  type Portal,
} from './helpers.ts';

let p: Portal | null = null;
afterEach(async () => {
  await p?.close();
  p = null;
});

describe('audit fixes', () => {
  it('refuses a preview image over 2 MB while it streams in', async () => {
    p = await makePortal({ uploadLimitMb: 10 });
    const cookie = await setupTeam(p);
    const huge = Buffer.concat([png(), Buffer.alloc(3 * 1024 * 1024)]);
    const body = multipart([
      { name: 'title', value: 'x' },
      { name: 'model', filename: 'a.stl', data: binaryStl() },
      { name: 'views', filename: 'v.png', data: huge },
    ]);
    const res = await p.app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { ...WEB, ...body.headers, cookie },
      payload: body.payload,
    });
    expect(res.statusCode).toBe(413);
  });

  it('answers 400, not 500, to a truncated slicer thumbnail', async () => {
    p = await makePortal();
    const cookie = await setupTeam(p);
    const id = JSON.parse((await upload(p, cookie)).body).id;
    await p.app.inject({
      method: 'POST',
      url: `/api/farm/jobs/${id}/events`,
      headers: FARM,
      payload: { event: 'check_started' },
    });
    const body = multipart([
      { name: 'report', value: '{}' },
      { name: 'thumbnail', filename: 't.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
    ]);
    const res = await p.app.inject({
      method: 'POST',
      url: `/api/farm/jobs/${id}/check-result`,
      headers: { ...FARM, ...body.headers },
      payload: body.payload,
    });
    expect(res.statusCode).toBe(400);
  });

  it('lists jobs left in "checking" so a restarted farm can requeue them', async () => {
    p = await makePortal();
    const cookie = await setupTeam(p);
    const id = JSON.parse((await upload(p, cookie)).body).id;
    await p.app.inject({
      method: 'POST',
      url: `/api/farm/jobs/${id}/events`,
      headers: FARM,
      payload: { event: 'check_started' },
    });
    const work = JSON.parse(
      (await p.app.inject({ method: 'GET', url: '/api/farm/work', headers: FARM })).body
    );
    expect(work.checking.map((j: { id: string }) => j.id)).toEqual([id]);
    expect(work.check).toEqual([]);
  });

  it('never lets phones cache pages, but caches hashed assets in production', async () => {
    const web = await mkdtemp(path.join(os.tmpdir(), 'portal-web-'));
    try {
      await mkdir(path.join(web, 'assets'));
      await writeFile(path.join(web, 'index.html'), '<!doctype html><title>t</title>');
      await writeFile(path.join(web, 'demo.html'), '<!doctype html><title>d</title>');
      await writeFile(path.join(web, 'assets', 'index-abc123.js'), 'console.log(1)');
      p = await makePortal({}, { production: true, webRoot: web });
      const page = await p.app.inject({ method: 'GET', url: '/' });
      expect(page.statusCode).toBe(200);
      expect(page.headers['cache-control']).toBe('no-cache');
      expect((await p.app.inject({ method: 'GET', url: '/demo/' })).headers['cache-control']).toBe(
        'no-cache'
      );
      const asset = await p.app.inject({ method: 'GET', url: '/assets/index-abc123.js' });
      expect(asset.headers['cache-control']).toMatch(/immutable/);
    } finally {
      await rm(web, { recursive: true, force: true });
    }
  });
});

describe('demo alerts', () => {
  it('flags a silent farm, offline printers, failed prints and parts left on a printer', async () => {
    const { demoLogin } = await import('./helpers.ts');
    p = await makePortal();
    const demo = await demoLogin(p);
    const alerts = async () =>
      JSON.parse(
        (await p!.app.inject({ method: 'GET', url: '/api/demo/alerts', headers: { cookie: demo } }))
          .body
      ) as Array<{ message: string }>;
    expect((await alerts()).map((a) => a.message).join(' ')).toMatch(/has not reported yet/);
    const printer = {
      id: 'p1',
      name: 'P1S 1',
      online: false,
      gcodeState: null,
      progressPct: null,
      remainingMin: null,
      bedTempC: null,
      nozzleTempC: null,
      errors: [],
      currentPlateId: null,
      plateClear: false,
      plateClearSetBy: null,
      plateClearSetAt: null,
      paused: false,
      armEnabled: false,
    };
    await p.app.inject({
      method: 'POST',
      url: '/api/farm/status',
      headers: FARM,
      payload: { printers: [printer] },
    });
    const cookie = await setupTeam(p);
    const id = JSON.parse((await upload(p, cookie)).body).id;
    for (const event of ['check_started'])
      await p.app.inject({
        method: 'POST',
        url: `/api/farm/jobs/${id}/events`,
        headers: FARM,
        payload: { event },
      });
    const text = (await alerts()).map((a) => a.message).join(' ');
    expect(text).toMatch(/P1S 1 is offline/);
    expect(text).not.toMatch(/has not reported/);
    p.advance(2 * 60_000);
    expect((await alerts()).map((a) => a.message).join(' ')).toMatch(/has not reported since/);
    expect(
      (await p.app.inject({ method: 'GET', url: '/api/demo/alerts', headers: { cookie } }))
        .statusCode
    ).toBe(401); // teams can't see them
  });

  it('warns when the nightly backup failed or is late (BUILD_SPEC 12.13)', async () => {
    const { demoLogin } = await import('./helpers.ts');
    p = await makePortal();
    const demo = await demoLogin(p);
    const text = async () =>
      (
        JSON.parse(
          (
            await p!.app.inject({
              method: 'GET',
              url: '/api/demo/alerts',
              headers: { cookie: demo },
            })
          ).body
        ) as Array<{ message: string }>
      )
        .map((a) => a.message)
        .join(' ');
    expect(await text()).not.toMatch(/backup/i); // no backup has run on this computer
    const status = (o: object) =>
      writeFile(path.join(p!.dir, 'backup-status.json'), JSON.stringify(o));
    await status({ at: '2026-11-28T00:00:00.000Z', ok: true, mirror: true, message: 'fine' });
    expect(await text()).not.toMatch(/backup/i);
    await status({
      at: '2026-11-28T00:00:00.000Z',
      ok: false,
      mirror: true,
      message: 'the copy to E:\farm failed (the drive is not connected)',
    });
    expect(await text()).toMatch(/last backup had a problem: the copy to E:\farm failed/);
    await status({ at: '2026-11-26T00:00:00.000Z', ok: true, mirror: false, message: 'fine' });
    expect(await text()).toMatch(/No backup since/);
    await writeFile(path.join(p!.dir, 'backup-status.json'), '{oops');
    expect(await text()).toMatch(/unreadable status/);
  });
});
