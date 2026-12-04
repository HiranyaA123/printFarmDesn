import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  asciiStl,
  binaryStl,
  cookieFrom,
  demoLogin,
  FARM,
  jpeg,
  makePortal,
  multipart,
  png,
  report,
  setupTeam,
  upload,
  WEB,
  RULES,
  type Portal,
} from './helpers.ts';

let p: Portal;
beforeEach(async () => {
  p = await makePortal();
});
afterEach(async () => {
  await p.close();
});

const json = (res: { body: string }) => JSON.parse(res.body);
const post = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
  p.app.inject({
    method: 'POST',
    url,
    headers: { ...WEB, ...headers },
    payload: payload as object,
  });
const get = (url: string, headers: Record<string, string> = {}) =>
  p.app.inject({ method: 'GET', url, headers });
const farmEvent = (id: string, event: string, extra: Record<string, unknown> = {}) =>
  p.app.inject({
    method: 'POST',
    url: `/api/farm/jobs/${id}/events`,
    headers: FARM,
    payload: { event, ...extra },
  });
const checkResult = (id: string, r = report()) =>
  p.app.inject({
    method: 'POST',
    url: `/api/farm/jobs/${id}/check-result`,
    headers: FARM,
    payload: { report: JSON.stringify(r) },
  });

async function jobAwaitingApproval(cookie: string) {
  const id = json(await upload(p, cookie)).id as string;
  expect((await farmEvent(id, 'check_started')).statusCode).toBe(200);
  expect(json(await checkResult(id)).state).toBe('awaiting_approval');
  return id;
}

describe('team login', () => {
  it('lists all 60 teams in dropdown order, none set up yet', async () => {
    const teams = json(await get('/api/teams')) as Array<{ id: string; practice: boolean }>;
    expect(teams.filter((t) => !t.practice)).toHaveLength(60);
    expect(teams[0]).toEqual({ id: '1A', needsSetup: true, practice: false });
    expect(teams.at(-2)!.id).toBe('4O');
    expect(teams.at(-1)).toMatchObject({ id: '0P', practice: true }); // lectures (BUILD_SPEC 12.15)
  });

  it('the first visitor sets the PIN; nobody can set it again', async () => {
    expect(
      (
        await post('/api/team/setup', {
          teamId: '4L',
          pin: '024680',
          confirmPin: '024681',
          confirmed: true,
        })
      ).statusCode
    ).toBe(400);
    expect(
      (await post('/api/team/setup', { teamId: '4L', pin: '024680', confirmPin: '024680' }))
        .statusCode
    ).toBe(400);
    expect(
      (
        await post('/api/team/setup', {
          teamId: '9Z',
          pin: '024680',
          confirmPin: '024680',
          confirmed: true,
        })
      ).statusCode
    ).toBe(400);
    const cookie = await setupTeam(p);
    expect(json(await get('/api/me', { cookie })).auth).toEqual({ kind: 'team', teamId: '4L' });
    const again = await post('/api/team/setup', {
      teamId: '4L',
      pin: '111111',
      confirmPin: '111111',
      confirmed: true,
    });
    expect(again.statusCode).toBe(409);
    expect(
      json(await get('/api/teams')).find((t: { id: string }) => t.id === '4L').needsSetup
    ).toBe(false);
  });

  it('setting a PIN is race-safe: of two simultaneous setups exactly one wins', async () => {
    const results = await Promise.all(
      ['111111', '222222'].map((pin) =>
        post('/api/team/setup', { teamId: '2B', pin, confirmPin: pin, confirmed: true })
      )
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  });

  it('teammates sign in with the PIN; wrong PINs are limited per team', async () => {
    await setupTeam(p, '3C', '135790');
    expect((await post('/api/team/login', { teamId: '3C', pin: '000000' })).statusCode).toBe(401);
    const ok = await post('/api/team/login', { teamId: '3C', pin: '135790' });
    expect(ok.statusCode).toBe(200);
    expect(cookieFrom(ok)).toMatch(/^pf_session=/);
    for (let i = 0; i < 4; i++) await post('/api/team/login', { teamId: '3C', pin: '000000' });
    // 5 failures in the window: even the right PIN is refused until it passes.
    expect((await post('/api/team/login', { teamId: '3C', pin: '135790' })).statusCode).toBe(429);
    expect((await post('/api/team/login', { teamId: '1A', pin: '000000' })).statusCode).toBe(409); // other teams unaffected
    p.advance(16 * 60_000);
    expect((await post('/api/team/login', { teamId: '3C', pin: '135790' })).statusCode).toBe(200);
  });

  it('rejects state-changing requests without the client header (CSRF)', async () => {
    const res = await p.app.inject({
      method: 'POST',
      url: '/api/team/login',
      payload: { teamId: '4L', pin: '024680' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('ignores forged or tampered session cookies', async () => {
    const cookie = await setupTeam(p);
    const forged = cookie.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
    expect(json(await get('/api/me', { cookie: forged })).auth).toBeNull();
    expect((await get('/api/jobs', { cookie: 'pf_session=made-up' })).statusCode).toBe(401);
  });

  it('logout ends the session on the server', async () => {
    const cookie = await setupTeam(p);
    await post('/api/logout', {}, { cookie });
    expect((await get('/api/jobs', { cookie })).statusCode).toBe(401);
  });

  it('dev login does not exist in pin mode or in production', async () => {
    expect((await post('/api/dev/login', { as: 'demo' })).statusCode).toBe(404);
    const dev = await makePortal({ authMode: 'dev' });
    try {
      expect(
        (
          await dev.app.inject({
            method: 'POST',
            url: '/api/dev/login',
            headers: WEB,
            payload: { as: 'demo' },
          })
        ).statusCode
      ).toBe(200);
    } finally {
      await dev.close();
    }
    const prod = await makePortal({ authMode: 'dev' }, { production: true });
    try {
      expect(
        (
          await prod.app.inject({
            method: 'POST',
            url: '/api/dev/login',
            headers: WEB,
            payload: { as: 'demo' },
          })
        ).statusCode
      ).toBe(404);
    } finally {
      await prod.close();
    }
  });
});

describe('uploads', () => {
  it('stores the model and views on disk and starts the job as uploaded', async () => {
    const cookie = await setupTeam(p);
    const res = await upload(p, cookie, [{ name: 'note', value: 'Please print soon' }]);
    expect(res.statusCode).toBe(200);
    const job = json(res);
    expect(job).toMatchObject({
      number: 1,
      teamId: '4L',
      title: 'Wing rib',
      state: 'uploaded',
      studentNote: 'Please print soon',
      cancellable: true,
    });
    const files = await readdir(path.join(p.dir, 'jobs', job.id));
    expect(files.sort()).toEqual(['model.stl', 'view-0.png']);
    expect((await stat(path.join(p.dir, 'jobs', job.id, 'model.stl'))).size).toBe(
      binaryStl().length
    );
    expect(await readdir(path.join(p.dir, 'tmp'))).toEqual([]); // temp files cleaned up
    expect(
      json(await upload(p, cookie, [], { name: 'model', filename: 'a.STL', data: asciiStl() }))
        .number
    ).toBe(2);
  });

  it('rejects non-STL, broken STL, bad previews, oversize files and missing titles', async () => {
    const cookie = await setupTeam(p);
    const bad = async (
      model: Parameters<typeof upload>[3],
      extra: Parameters<typeof upload>[2] = []
    ) => upload(p, cookie, extra, model);
    expect((await bad({ name: 'model', filename: 'rib.step', data: binaryStl() })).statusCode).toBe(
      400
    );
    expect(
      json(await bad({ name: 'model', filename: 'rib.stl', data: Buffer.alloc(500, 7) })).error
    ).toMatch(/not an STL/);
    expect(
      json(
        await bad({
          name: 'model',
          filename: 'rib.stl',
          data: Buffer.from('solid x\nfacet normal 0 0 1\n'.padEnd(200)),
        })
      ).error
    ).toMatch(/cut off/);
    const wrongView = multipart([
      { name: 'title', value: 'x' },
      { name: 'model', filename: 'a.stl', data: binaryStl() },
      { name: 'views', filename: 'v.png', data: png(256) },
    ]);
    expect(
      (
        await p.app.inject({
          method: 'POST',
          url: '/api/jobs',
          headers: { ...WEB, ...wrongView.headers, cookie },
          payload: wrongView.payload,
        })
      ).statusCode
    ).toBe(400);
    expect(
      (await bad({ name: 'model', filename: 'big.stl', data: binaryStl(25_000) })).statusCode
    ).toBe(413); // 1 MB limit in tests
    const noTitle = multipart([{ name: 'model', filename: 'a.stl', data: binaryStl() }]);
    expect(
      json(
        await p.app.inject({
          method: 'POST',
          url: '/api/jobs',
          headers: { ...WEB, ...noTitle.headers, cookie },
          payload: noTitle.payload,
        })
      ).error
    ).toMatch(/title/);
    expect(json(await get('/api/jobs', { cookie }))).toEqual([]); // nothing half-created
    expect(await readdir(path.join(p.dir, 'jobs'))).toEqual([]);
  });

  it('requires a team login and limits a team to 10 prints in progress', async () => {
    const anon = multipart([
      { name: 'title', value: 'x' },
      { name: 'model', filename: 'a.stl', data: binaryStl() },
    ]);
    expect(
      (
        await p.app.inject({
          method: 'POST',
          url: '/api/jobs',
          headers: { ...WEB, ...anon.headers },
          payload: anon.payload,
        })
      ).statusCode
    ).toBe(401);
    const cookie = await setupTeam(p);
    for (let i = 0; i < 10; i++) expect((await upload(p, cookie)).statusCode).toBe(200);
    expect((await upload(p, cookie)).statusCode).toBe(429);
    const first = json(await get('/api/jobs', { cookie })).at(-1).id;
    await post(`/api/jobs/${first}/cancel`, {}, { cookie });
    expect((await upload(p, cookie)).statusCode).toBe(200);
  });

  it('teams only see and download their own jobs', async () => {
    const mine = await setupTeam(p, '4L');
    const theirs = await setupTeam(p, '1A', '987654');
    const id = json(await upload(p, mine)).id;
    expect((await get(`/api/jobs/${id}`, { cookie: theirs })).statusCode).toBe(404);
    expect((await get(`/api/jobs/${id}/files/model.stl`, { cookie: theirs })).statusCode).toBe(404);
    expect((await post(`/api/jobs/${id}/cancel`, {}, { cookie: theirs })).statusCode).toBe(404);
    const dl = await get(`/api/jobs/${id}/files/model.stl`, { cookie: mine });
    expect(dl.statusCode).toBe(200);
    expect(dl.rawPayload.equals(binaryStl())).toBe(true);
    for (const name of ['..%2F..%2Fportal.sqlite', 'model.STL', 'view-9.png', 'secret.txt'])
      expect((await get(`/api/jobs/${id}/files/${name}`, { cookie: mine })).statusCode).toBe(404);
  });

  it('resubmissions link only to the team’s own finished jobs', async () => {
    const cookie = await setupTeam(p);
    const id = json(await upload(p, cookie)).id;
    expect((await upload(p, cookie, [{ name: 'previousJobId', value: id }])).statusCode).toBe(400); // still active
    await farmEvent(id, 'check_started');
    await checkResult(
      id,
      report({
        rulesPass: false,
        rules: [
          {
            id: 'height',
            pass: false,
            value: 200,
            limit: 150,
            message: 'Too tall.',
            fix: 'Lay it flat.',
          },
        ],
      })
    );
    const again = json(await upload(p, cookie, [{ name: 'previousJobId', value: id }]));
    expect(again.previousJobId).toBe(id);
  });
});

describe('farm API', () => {
  it('needs the bearer token', async () => {
    expect((await get('/api/farm/work')).statusCode).toBe(401);
    expect(
      (await get('/api/farm/work', { authorization: 'Bearer wrong-token-of-some-length' }))
        .statusCode
    ).toBe(401);
    expect((await get('/api/farm/work', FARM)).statusCode).toBe(200);
  });

  it('hands out uploaded jobs, accepts a check result and keeps the slicer thumbnail', async () => {
    const cookie = await setupTeam(p);
    const id = json(await upload(p, cookie)).id;
    const work = json(await get('/api/farm/work', FARM));
    expect(work.check).toEqual([
      {
        id,
        number: 1,
        title: 'Wing rib',
        studentNote: '',
        files: ['model.stl', 'view-0.png'],
        printSettings: RULES.studentSettings.defaults,
        orientation: null,
        copies: 1,
      },
    ]);
    const file = await get(`/api/farm/jobs/${id}/files/model.stl`, FARM);
    expect(file.rawPayload.equals(binaryStl())).toBe(true);
    // A result is refused until the farm has said it started checking.
    expect((await checkResult(id)).statusCode).toBe(409);
    await farmEvent(id, 'check_started');
    const body = multipart([
      { name: 'report', value: JSON.stringify(report()) },
      { name: 'thumbnail', filename: 't.png', data: png(300) },
    ]);
    const res = await p.app.inject({
      method: 'POST',
      url: `/api/farm/jobs/${id}/check-result`,
      headers: { ...FARM, ...body.headers },
      payload: body.payload,
    });
    expect(json(res)).toEqual({ state: 'awaiting_approval' });
    const view = json(await get(`/api/jobs/${id}`, { cookie }));
    expect(view.files.map((f: { name: string }) => f.name)).toContain('thumbnail.png');
    expect(view.check.chosen).toMatchObject({ label: 'Auto', printSeconds: 1800 });
    expect(view.check.aiMessage).toBe('Looks printable; the trailing edge is thin.');
    expect(JSON.stringify(view)).not.toContain('Check trailing edge thickness'); // demo note stays with demos
  });

  it('a failed rule sends the job back to the team with the reason', async () => {
    const cookie = await setupTeam(p);
    const id = json(await upload(p, cookie)).id;
    await farmEvent(id, 'check_started');
    const r = report({
      rulesPass: false,
      rules: [
        {
          id: 'plate_fit',
          pass: false,
          value: 300,
          limit: 246,
          message: 'Your part is 300 mm long; the plate fits 246 mm.',
          fix: 'Split it into two parts.',
        },
      ],
    });
    expect(json(await checkResult(id, r)).state).toBe('needs_changes');
    const view = json(await get(`/api/jobs/${id}`, { cookie }));
    expect(view.check.rules[0].fix).toBe('Split it into two parts.');
    expect(view.history.at(-1)).toMatchObject({ state: 'needs_changes', by: 'farm' });
    // The team hears about it on the website, not by email.
    const updates = json(await get('/api/team/updates', { cookie }));
    expect(updates.unseen).toBe(1);
    expect(updates.items[0]).toMatchObject({
      jobId: id,
      state: 'needs_changes',
      message: 'Print #1 "Wing rib" needs changes before it can be printed.',
      unseen: true,
    });
  });

  it('the updates feed: newest first, only for this team, demo names hidden, mark as read', async () => {
    const team = await setupTeam(p);
    const other = await setupTeam(p, '1A', '135791');
    const demo = await demoLogin(p, 'Sam');
    const a = await jobAwaitingApproval(team);
    p.advance(60_000);
    await post(
      `/api/demo/jobs/${a}/reject`,
      { message: 'Not part of the project.' },
      { cookie: demo }
    );
    const mine = json(await get('/api/team/updates', { cookie: team }));
    expect(mine.items.map((i: { state: string }) => i.state)).toEqual([
      'rejected',
      'awaiting_approval',
    ]);
    expect(mine.items[0].reason).toBe('Not part of the project.');
    expect(JSON.stringify(mine)).not.toContain('Sam');
    expect(json(await get('/api/team/updates', { cookie: other })).items).toEqual([]);
    expect((await post('/api/team/updates/seen', {}, { cookie: team })).statusCode).toBe(200);
    expect(json(await get('/api/team/updates', { cookie: team })).unseen).toBe(0);
    p.advance(60_000);
    const b = await jobAwaitingApproval(team);
    const after = json(await get('/api/team/updates', { cookie: team }));
    expect(after.unseen).toBe(1);
    expect(after.items[0]).toMatchObject({ jobId: b, unseen: true });
    expect((await get('/api/team/updates', { cookie: demo })).statusCode).toBe(401);
  });

  it('validates reports and events, and refuses decisions that belong to people', async () => {
    const cookie = await setupTeam(p);
    const id = json(await upload(p, cookie)).id;
    await farmEvent(id, 'check_started');
    expect((await checkResult(id, { ...report(), chosenId: 'nope' })).statusCode).toBe(400);
    expect(
      (
        await p.app.inject({
          method: 'POST',
          url: `/api/farm/jobs/${id}/check-result`,
          headers: FARM,
          payload: { report: '{not json' },
        })
      ).statusCode
    ).toBe(400);
    for (const event of ['approve', 'reject', 'cancel', 'collected', 'check_passed', 'made_up'])
      expect((await farmEvent(id, event)).statusCode).toBe(400);
    expect((await farmEvent(id, 'print_finished')).statusCode).toBe(409); // illegal in "checking"
    expect((await farmEvent('no-such-job', 'check_started')).statusCode).toBe(404);
  });
});

describe('demo portal', () => {
  it('uses one shared login, needs a name, and limits wrong passwords', async () => {
    expect(
      (await post('/api/demo/login', { username: 'demo', password: 'wrong', name: 'Sam' }))
        .statusCode
    ).toBe(401);
    expect(
      (
        await post('/api/demo/login', {
          username: 'demo',
          password: 'demo-password-for-tests',
          name: ' ',
        })
      ).statusCode
    ).toBe(400);
    const cookie = await demoLogin(p, 'Sam');
    expect(json(await get('/api/me', { cookie })).auth).toEqual({ kind: 'demo', name: 'Sam' });
    const team = await setupTeam(p);
    expect((await get('/api/demo/queue', { cookie: team })).statusCode).toBe(401); // teams can't use demo routes
    for (let i = 0; i < 5; i++)
      await post('/api/demo/login', { username: 'demo', password: 'wrong', name: 'X' });
    expect(
      (
        await post('/api/demo/login', {
          username: 'demo',
          password: 'demo-password-for-tests',
          name: 'Sam',
        })
      ).statusCode
    ).toBe(429);
  });

  it('approves with a chosen candidate, or rejects with a message the team can read', async () => {
    const team = await setupTeam(p);
    const demo = await demoLogin(p, 'Sam');
    const a = await jobAwaitingApproval(team);
    const b = await jobAwaitingApproval(team);
    const queue = json(await get('/api/demo/queue', { cookie: demo }));
    expect(queue.map((j: { id: string }) => j.id)).toEqual([a, b]); // oldest first
    expect(queue[0].checkReport.ai.demoNote).toBe('Check trailing edge thickness.');
    expect(
      (await post(`/api/demo/jobs/${a}/approve`, { candidateId: 'face-2' }, { cookie: demo }))
        .statusCode
    ).toBe(409); // didn't slice
    const approved = json(
      await post(`/api/demo/jobs/${a}/approve`, { candidateId: 'face-1' }, { cookie: demo })
    );
    expect(approved).toMatchObject({ state: 'queued', chosenCandidateId: 'face-1' });
    expect(json(await get('/api/farm/work', FARM)).queued[0]).toMatchObject({
      id: a,
      teamId: '4L',
      chosenCandidateId: 'face-1',
    });
    expect(
      (await post(`/api/demo/jobs/${b}/reject`, { message: '' }, { cookie: demo })).statusCode
    ).toBe(400);
    await post(
      `/api/demo/jobs/${b}/reject`,
      { message: 'This is not part of the wing project.' },
      { cookie: demo }
    );
    const seen = json(await get(`/api/jobs/${b}`, { cookie: team }));
    expect(seen).toMatchObject({
      state: 'rejected',
      decisionMessage: 'This is not part of the wing project.',
    });
    expect(seen.history.at(-1).by).toBe('demo'); // demo names are not shown to students
    const log = json(await get('/api/demo/activity', { cookie: demo }));
    expect(log.find((e: { action: string }) => e.action === 'job.reject').actor).toBe('demo:Sam');
  });

  it('runs a job from approval to collected, with a photo, through farm events', async () => {
    const team = await setupTeam(p);
    const demo = await demoLogin(p);
    const id = await jobAwaitingApproval(team);
    await post(`/api/demo/jobs/${id}/approve`, {}, { cookie: demo });
    expect(
      json(await farmEvent(id, 'dispatch_started', { printerId: 'p1', plateId: 'plate-7' })).state
    ).toBe('dispatching');
    expect((await post(`/api/jobs/${id}/cancel`, {}, { cookie: team })).statusCode).toBe(409); // too late to cancel
    await farmEvent(id, 'print_started');
    await farmEvent(id, 'print_finished');
    await farmEvent(id, 'manual_removal_required');
    const photo = multipart([
      { name: 'event', value: 'plate_cleared' },
      { name: 'by', value: 'demo:Sam' },
      { name: 'photo', filename: 'p.jpg', data: jpeg() },
    ]);
    const cleared = await p.app.inject({
      method: 'POST',
      url: `/api/farm/jobs/${id}/events`,
      headers: { ...FARM, ...photo.headers },
      payload: photo.payload,
    });
    expect(json(cleared).state).toBe('ready');
    const view = json(await get(`/api/jobs/${id}`, { cookie: team }));
    expect(view.files.map((f: { name: string }) => f.name)).toContain('photo-1.jpg');
    expect(view.history.map((h: { state: string }) => h.state)).toEqual([
      'uploaded',
      'checking',
      'awaiting_approval',
      'queued',
      'dispatching',
      'printing',
      'cooling',
      'needs_demo',
      'ready',
    ]);
    const shelf = json(await get('/api/demo/jobs?state=ready', { cookie: demo }));
    expect(shelf.map((j: { id: string }) => j.id)).toEqual([id]);
    expect(json(await post(`/api/demo/jobs/${id}/collected`, {}, { cookie: demo })).state).toBe(
      'collected'
    );
  });

  it('turns printer actions into commands the farm acknowledges', async () => {
    const demo = await demoLogin(p);
    expect(
      (await post('/api/demo/commands', { type: 'pause', printerId: 'p1' }, { cookie: demo }))
        .statusCode
    ).toBe(409); // no farm report yet
    const printer = {
      id: 'p1',
      name: 'P1S 1',
      online: true,
      gcodeState: 'FINISH',
      progressPct: 100,
      remainingMin: 0,
      bedTempC: 30,
      nozzleTempC: 30,
      errors: [],
      currentPlateId: null,
      plateClear: false,
      plateClearSetBy: null,
      plateClearSetAt: null,
      paused: false,
      armEnabled: false,
    };
    expect(
      (
        await p.app.inject({
          method: 'POST',
          url: '/api/farm/status',
          headers: FARM,
          payload: { printers: [{ ...printer, plateClearSetBy: 'ai' }] },
        })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await p.app.inject({
          method: 'POST',
          url: '/api/farm/status',
          headers: FARM,
          payload: { printers: [printer] },
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await post(
          '/api/demo/commands',
          { type: 'plate_cleared', printerId: 'p1' },
          { cookie: demo }
        )
      ).statusCode
    ).toBe(400); // needs confirm
    const setStatus = (printers: unknown[]) =>
      p.app.inject({
        method: 'POST',
        url: '/api/farm/status',
        headers: FARM,
        payload: { printers },
      });
    await setStatus([{ ...printer, gcodeState: 'RUNNING', progressPct: 40 }]);
    const busy = await post(
      '/api/demo/commands',
      { type: 'plate_cleared', printerId: 'p1', confirm: true },
      { cookie: demo }
    );
    expect(busy.statusCode).toBe(409); // never while the printer is printing
    expect(json(busy).error).toMatch(/still printing/);
    await setStatus([printer]);
    const cmd = json(
      await post(
        '/api/demo/commands',
        { type: 'plate_cleared', printerId: 'p1', confirm: true },
        { cookie: demo }
      )
    );
    expect(
      json(
        await post(
          '/api/demo/commands',
          { type: 'plate_cleared', printerId: 'p1', confirm: true },
          { cookie: demo }
        )
      ).id
    ).toBe(cmd.id); // no duplicates
    expect(
      json(await get('/api/farm/work', FARM)).commands.map((c: { id: string }) => c.id)
    ).toEqual([cmd.id]);
    const printers = json(await get('/api/demo/printers', { cookie: demo }));
    expect(printers).toMatchObject({ stale: false, pending: [{ id: cmd.id, by: 'demo:Sam' }] });
    await p.app.inject({
      method: 'POST',
      url: `/api/farm/commands/${cmd.id}/ack`,
      headers: FARM,
      payload: { ok: true },
    });
    expect(json(await get('/api/farm/work', FARM)).commands).toEqual([]);
    p.advance(120_000);
    expect(json(await get('/api/demo/printers', { cookie: demo })).stale).toBe(true);
  });

  it('resetting a team PIN signs the team out and reopens setup', async () => {
    const team = await setupTeam(p, '2F');
    const demo = await demoLogin(p);
    expect(
      json(await get('/api/demo/teams', { cookie: demo })).find(
        (t: { id: string }) => t.id === '2F'
      ).pinSetAt
    ).not.toBeNull();
    await post('/api/demo/teams/2F/reset-pin', {}, { cookie: demo });
    expect((await get('/api/jobs', { cookie: team })).statusCode).toBe(401);
    expect(
      json(await get('/api/teams')).find((t: { id: string }) => t.id === '2F').needsSetup
    ).toBe(true);
    await setupTeam(p, '2F', '555555');
  });

  it('demos can cancel any job before dispatch, and see per-state counts', async () => {
    const team = await setupTeam(p);
    const demo = await demoLogin(p);
    const id = json(await upload(p, team)).id;
    expect(json(await get('/api/demo/counts', { cookie: demo })).uploaded).toBe(1);
    expect(json(await post(`/api/jobs/${id}/cancel`, {}, { cookie: demo })).state).toBe(
      'cancelled'
    );
    expect(json(await get('/api/demo/counts', { cookie: demo }))).toMatchObject({
      uploaded: 0,
      cancelled: 1,
    });
  });
});

describe('print settings chosen by the team', () => {
  const custom = {
    layerHeightMm: 0.12,
    wallLoops: 4,
    infillPercent: 40,
    infillPattern: 'gyroid',
    topLayers: 6,
    bottomLayers: 5,
    supports: 'tree',
    ironing: true,
  };
  it('offers the lab limits, stores a valid choice and shows it to the team, demos and farm', async () => {
    const cookie = await setupTeam(p);
    expect((await get('/api/print-options')).statusCode).toBe(401);
    const options = json(await get('/api/print-options', { cookie }));
    expect(options.limits.defaults).toEqual(RULES.studentSettings.defaults);
    expect(options.infillPatterns.gyroid).toBe('Gyroid');
    const job = json(
      await upload(p, cookie, [{ name: 'settings', value: JSON.stringify(custom) }])
    );
    expect(job.printSettings).toEqual(custom);
    const demo = await demoLogin(p);
    expect(json(await get(`/api/demo/jobs/${job.id}`, { cookie: demo })).printSettings).toEqual(
      custom
    );
    expect(json(await get('/api/farm/work', FARM)).check[0].printSettings).toEqual(custom);
  });

  it('uses the lab defaults when none are sent', async () => {
    const cookie = await setupTeam(p);
    expect(json(await upload(p, cookie)).printSettings).toEqual(RULES.studentSettings.defaults);
  });

  it('refuses choices outside the lab limits, with a reason, and saves nothing', async () => {
    const cookie = await setupTeam(p);
    const bad = async (settings: unknown) =>
      upload(p, cookie, [
        {
          name: 'settings',
          value: typeof settings === 'string' ? settings : JSON.stringify(settings),
        },
      ]);
    expect(json(await bad({ ...custom, layerHeightMm: 0.3 })).error).toMatch(
      /Layer height must be one of/
    );
    expect(json(await bad({ ...custom, wallLoops: 20 })).error).toMatch(
      /Walls must be between 1 and 6/
    );
    expect(json(await bad({ ...custom, infillPercent: 33 })).error).toMatch(/multiple of 5/);
    expect((await bad({ ...custom, infillPattern: 'bogus' })).statusCode).toBe(400); // OrcaSlicer would silently ignore it
    expect((await bad({ ...custom, nozzle_temperature: 300 })).statusCode).toBe(200); // unknown keys are dropped, never passed on
    expect((await bad('{not json')).statusCode).toBe(400);
    const jobs = json(await get('/api/jobs', { cookie }));
    expect(jobs).toHaveLength(1);
    expect(jobs[0].printSettings).not.toHaveProperty('nozzle_temperature');
  });
});

describe('print again', () => {
  it('a demo puts a failed print back in the queue; teams and the farm cannot', async () => {
    const team = await setupTeam(p);
    const demo = await demoLogin(p, 'Sam');
    const id = await jobAwaitingApproval(team);
    await post(`/api/demo/jobs/${id}/approve`, { candidateId: 'face-1' }, { cookie: demo });
    expect((await post(`/api/demo/jobs/${id}/requeue`, {}, { cookie: demo })).statusCode).toBe(409); // only failed jobs
    await farmEvent(id, 'dispatch_started', { printerId: 'p1', plateId: 'plate-1' });
    await farmEvent(id, 'dispatch_failed', { reason: 'upload timed out' });
    const failed = json(await get(`/api/demo/jobs/${id}`, { cookie: demo }));
    expect(failed).toMatchObject({ state: 'failed', requeueable: true, cancellable: false });
    expect((await post(`/api/demo/jobs/${id}/requeue`, {}, { cookie: team })).statusCode).toBe(401);
    expect((await farmEvent(id, 'requeue')).statusCode).toBe(400);
    const again = json(await post(`/api/demo/jobs/${id}/requeue`, {}, { cookie: demo }));
    expect(again).toMatchObject({
      state: 'queued',
      plateId: null,
      printerId: null,
      failureReason: null,
      chosenCandidateId: 'face-1',
    });
    expect(again.history.at(-1)).toMatchObject({ event: 'requeue', by: 'demo:Sam' });
    expect(json(await get('/api/farm/work', FARM)).queued.map((j: { id: string }) => j.id)).toEqual(
      [id]
    );
  });
});
