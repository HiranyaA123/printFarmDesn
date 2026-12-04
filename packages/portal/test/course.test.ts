// Course settings, copies, fair queue, ready-by estimates, collection, usage, practice
// team and approve-all-clean (BUILD_SPEC 12.15).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { usageCsv, type TeamUsage } from '../src/server/course.ts';
import {
  demoLogin,
  FARM,
  makePortal,
  report,
  setupTeam,
  upload,
  WEB,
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
const post = (url: string, payload: unknown, cookie = '') =>
  p.app.inject({ method: 'POST', url, headers: { ...WEB, cookie }, payload: payload as object });
const get = (url: string, cookie = '', headers: Record<string, string> = {}) =>
  p.app.inject({ method: 'GET', url, headers: { cookie, ...headers } });
const farmEvent = (id: string, event: string) =>
  p.app.inject({
    method: 'POST',
    url: `/api/farm/jobs/${id}/events`,
    headers: FARM,
    payload: { event, printerId: 'p1' },
  });
/** A check that passed with nothing for a demo to look at (no AI flags). */
const quiet = () =>
  report({
    ai: { verdict: 'ok', flags: [], studentMessage: 'Looks printable.', demoNote: '' },
  });
const checked = async (id: string, r = quiet()) => {
  expect((await farmEvent(id, 'check_started')).statusCode).toBe(200);
  const res = await p.app.inject({
    method: 'POST',
    url: `/api/farm/jobs/${id}/check-result`,
    headers: FARM,
    payload: { report: JSON.stringify(r) },
  });
  expect(json(res).state).toBe('awaiting_approval');
};
const uploadWith = (cookie: string, fields: Record<string, string>) =>
  upload(
    p,
    cookie,
    Object.entries(fields).map(([name, value]) => ({ name, value }))
  );
async function queuedJob(cookie: string, demo: string, fields: Record<string, string> = {}) {
  const res = await uploadWith(cookie, fields);
  expect(res.statusCode, res.body).toBe(200);
  const id = json(res).id as string;
  await checked(id);
  expect((await post(`/api/demo/jobs/${id}/approve`, {}, demo)).statusCode).toBe(200);
  return id;
}
const printer = (over: Record<string, unknown> = {}) => ({
  id: 'p1',
  name: 'P1S 1',
  online: true,
  gcodeState: 'IDLE',
  progressPct: null,
  remainingMin: null,
  bedTempC: null,
  nozzleTempC: null,
  errors: [],
  currentPlateId: null,
  plateClear: true,
  plateClearSetBy: null,
  plateClearSetAt: null,
  paused: false,
  armEnabled: false,
  ...over,
});
const farmStatus = (printers: unknown[]) =>
  p.app.inject({ method: 'POST', url: '/api/farm/status', headers: FARM, payload: { printers } });
const saveSettings = async (demo: string, patch: Record<string, unknown>) => {
  const current = json(await get('/api/demo/settings', demo));
  const res = await post('/api/demo/settings', { ...current, ...patch }, demo);
  expect(res.statusCode, res.body).toBe(200);
  return json(res);
};

describe('course settings', () => {
  it('start with useful defaults that anyone can read, and only demos can change', async () => {
    const course = json(await get('/api/course'));
    expect(course).toMatchObject({
      collection: { location: '', windowHours: 48 },
      deadlines: [],
      maxCopies: 10,
      practiceTeam: true,
    });
    expect(course.tips.length).toBeGreaterThan(3);
    const team = await setupTeam(p);
    expect((await post('/api/demo/settings', course, team)).statusCode).toBe(401);

    const demo = await demoLogin(p);
    const saved = await saveSettings(demo, {
      collection: { location: 'Shelf by the J17 door', windowHours: 72, note: 'Open 9–5' },
      deadlines: [{ id: 'd1', title: 'Wing prototype', dueAt: '2026-12-10T06:00:00.000Z' }],
      tips: [{ id: 't1', title: 'Use mm', body: 'Export in millimetres.' }],
    });
    expect(saved.collection.location).toBe('Shelf by the J17 door');
    expect(json(await get('/api/course')).deadlines).toHaveLength(1);
    // Bad values are refused, nothing half-saved.
    const current = json(await get('/api/demo/settings', demo));
    for (const bad of [
      { ...current, deadlines: [{ id: 'x', title: 'No date', dueAt: 'Friday' }] },
      { ...current, maxCopies: 99 },
      { ...current, tips: [current.tips[0], current.tips[0]] }, // duplicate id
    ])
      expect((await post('/api/demo/settings', bad, demo)).statusCode).toBe(400);
    expect(json(await get('/api/course')).maxCopies).toBe(10);
    const log = json(await get('/api/demo/activity', demo)) as Array<{ action: string }>;
    expect(log.some((a) => a.action === 'settings.saved')).toBe(true);
  });
});

describe('copies', () => {
  it('a team asks for several copies, up to the limit; the farm is told', async () => {
    const team = await setupTeam(p);
    const res = await uploadWith(team, { copies: '3' });
    expect(res.statusCode, res.body).toBe(200);
    expect(json(res).copies).toBe(3);
    const work = json(await get('/api/farm/work', '', FARM));
    expect(work.check[0].copies).toBe(3);
    expect((await uploadWith(team, { copies: '11' })).statusCode).toBe(400);
    expect((await uploadWith(team, { copies: '0' })).statusCode).toBe(400);
    const demo = await demoLogin(p);
    await saveSettings(demo, { maxCopies: 2 });
    const tooMany = await uploadWith(team, { copies: '3' });
    expect(tooMany.statusCode).toBe(400);
    expect(json(tooMany).error).toMatch(/up to 2 copies/);
  });
});

describe('fair queue and ready-by estimate', () => {
  it('teams take turns, and each queued print gets a place and an estimate', async () => {
    const a = await setupTeam(p, '1A');
    const b = await setupTeam(p, '2B');
    const demo = await demoLogin(p);
    const a1 = await queuedJob(a, demo);
    p.advance(60_000);
    const a2 = await queuedJob(a, demo);
    p.advance(60_000);
    const a3 = await queuedJob(a, demo, { copies: '2' });
    p.advance(60_000);
    const b1 = await queuedJob(b, demo);
    const order = json(await get('/api/farm/work', '', FARM)).queued.map(
      (j: { id: string }) => j.id
    );
    expect(order).toEqual([a1, b1, a2, a3]); // B's first print doesn't wait behind A's three
    expect(json(await get('/api/farm/work', '', FARM)).queued[3].copies).toBe(2);

    // No printer reporting: a place in the queue but no time.
    let view = json(await get(`/api/jobs/${b1}`, b));
    expect(view.queue).toEqual({ position: 2, readyAt: null, lateFor: null });

    // One idle printer: 30 min per print (+5 start, +20 clearing), one after another.
    expect((await farmStatus([printer()])).statusCode).toBe(200);
    view = json(await get(`/api/jobs/${b1}`, b));
    expect(view.queue.position).toBe(2);
    expect(Date.parse(view.queue.readyAt)).toBe(
      Date.parse('2026-11-28T01:03:00.000Z') + 110 * 60_000
    );
    const status = json(await get('/api/queue-status', a));
    expect(status).toMatchObject({ queued: 4, printers: 1, printingMinutes: 150 });

    // A deadline before the estimate: the team is warned.
    await saveSettings(demo, {
      deadlines: [{ id: 'd1', title: 'Wing prototype', dueAt: '2026-11-28T03:00:00.000Z' }],
    });
    const late = json(await get(`/api/jobs/${a3}`, a));
    expect(late.queue.lateFor).toMatchObject({ title: 'Wing prototype' });
    const outlook = json(await get('/api/demo/outlook', demo));
    expect(outlook.deadlines[0]).toMatchObject({ title: 'Wing prototype' });
    expect(outlook.deadlines[0].lateJobs).toBeGreaterThan(0);
  });
});

describe('collection', () => {
  it('a ready part says where and by when; late ones are flagged to the team and demos', async () => {
    const team = await setupTeam(p);
    const demo = await demoLogin(p);
    await saveSettings(demo, {
      collection: { location: 'Shelf by the J17 door', windowHours: 48, note: '' },
    });
    const id = await queuedJob(team, demo, { copies: '2' });
    for (const e of [
      'dispatch_started',
      'print_started',
      'print_finished',
      'manual_removal_required',
      'plate_cleared',
    ])
      expect((await farmEvent(id, e)).statusCode).toBe(200);
    let view = json(await get(`/api/jobs/${id}`, team));
    expect(view.state).toBe('ready');
    expect(view.collection).toMatchObject({
      location: 'Shelf by the J17 door',
      collectBy: new Date(Date.parse('2026-11-28T01:00:00.000Z') + 48 * 3_600_000).toISOString(),
      overdue: false,
    });
    p.advance(49 * 3_600_000);
    view = json(await get(`/api/jobs/${id}`, team));
    expect(view.collection.overdue).toBe(true);
    const demo2 = await demoLogin(p); // the first demo sign-in expired meanwhile
    const shelf = json(await get('/api/demo/shelf', demo2));
    expect(shelf[0]).toMatchObject({ id, overdue: true, copies: 2 });
    const alerts = json(await get('/api/demo/alerts', demo2)) as Array<{ message: string }>;
    expect(
      alerts.some((a) => /waited on the shelf for over 48 hours \(teams 4L\)/.test(a.message))
    ).toBe(true);

    // Usage counts the finished print once, with both parts.
    const usage = json(await get('/api/demo/usage', demo2)) as TeamUsage[];
    expect(usage).toHaveLength(60);
    expect(usage.find((u) => u.teamId === '4L')).toMatchObject({
      uploads: 1,
      done: 1,
      parts: 2,
      plasticG: 12,
      printHours: 1,
    });
    expect(json(await get('/api/team/usage', team))).toMatchObject({ done: 1, parts: 2 });
    const csv = await get('/api/demo/usage.csv', demo2);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.body).toContain('"4L","yes","1","0","1","2"');
    expect((await get('/api/demo/usage.csv', team)).statusCode).toBe(401);
  });

  it('CSV cells are quoted and formula-like text is defused', () => {
    const row = { teamId: '=HYPERLINK("x")', pinSet: false } as unknown as TeamUsage;
    expect(usageCsv([row]).split('\r\n')[1]).toMatch(/^"'=HYPERLINK\(""x""\)","no"/);
  });
});

describe('approve all clean prints', () => {
  it('approves only the prints with no warnings', async () => {
    const team = await setupTeam(p);
    const demo = await demoLogin(p);
    const clean = json(await upload(p, team)).id as string;
    const noted = json(await uploadWith(team, { note: 'Please print in red' })).id as string;
    const flagged = json(await upload(p, team)).id as string;
    await checked(clean);
    await checked(noted);
    await checked(flagged, report()); // the AI flagged a thin trailing edge
    const queue = json(await get('/api/demo/queue', demo)) as Array<{ id: string; clean: boolean }>;
    expect(queue.find((j) => j.id === clean)?.clean).toBe(true);
    expect(queue.find((j) => j.id === noted)?.clean).toBe(false);
    expect(queue.find((j) => j.id === flagged)?.clean).toBe(false);
    const r = json(await post('/api/demo/approve-clean', { ids: [clean, noted, flagged] }, demo));
    expect(r.approved).toHaveLength(1);
    expect(r.skipped).toHaveLength(2);
    expect(json(await get(`/api/jobs/${clean}`, team)).state).toBe('queued');
    expect(json(await get(`/api/jobs/${noted}`, team)).state).toBe('awaiting_approval');
    expect((await post('/api/demo/approve-clean', { ids: [] }, team)).statusCode).toBe(401);
  });
});

describe('practice team', () => {
  it('is checked like a real team but never printed, and demos clear it', async () => {
    const demo = await demoLogin(p);
    const practice = await setupTeam(p, '0P');
    const id = await queuedJob(practice, demo);
    expect(json(await get('/api/farm/work', '', FARM)).queued).toEqual([]);
    expect(json(await get(`/api/jobs/${id}`, practice))).toMatchObject({
      practice: true,
      queue: null,
    });
    expect(
      (json(await get('/api/demo/usage', demo)) as TeamUsage[]).some((u) => u.teamId === '0P')
    ).toBe(false);

    const r = json(await post('/api/demo/practice/reset', {}, demo));
    expect(r.removed).toBe(1);
    expect((await get(`/api/jobs/${id}`, practice)).statusCode).toBe(401); // signed out
    const teams = json(await get('/api/teams')) as Array<{ id: string; needsSetup: boolean }>;
    expect(teams.find((t) => t.id === '0P')?.needsSetup).toBe(true);

    // Switched off: gone from the list, and it can't be used.
    await saveSettings(demo, { practiceTeam: false });
    expect(
      (json(await get('/api/teams')) as Array<{ id: string }>).some((t) => t.id === '0P')
    ).toBe(false);
    const res = await p.app.inject({
      method: 'POST',
      url: '/api/team/setup',
      headers: WEB,
      payload: { teamId: '0P', pin: '135790', confirmPin: '135790', confirmed: true },
    });
    expect(res.statusCode).toBe(400);
  });
});
