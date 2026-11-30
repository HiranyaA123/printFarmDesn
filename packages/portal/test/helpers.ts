import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import {
  createLogger,
  portalConfigSchema,
  rulesConfigSchema,
  type CheckReport,
} from '@print-farm/shared';
import { buildApp } from '../src/server/app.ts';
import { openDb } from '../src/server/db.ts';
import { JobStorage } from '../src/server/files.ts';

export const RULES = rulesConfigSchema.parse(
  parse(
    readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'config', 'rules.yaml'), 'utf8')
  )
);

export const FARM_TOKEN = 'farm-token-for-tests-0123456789';
export const DEMO_PASSWORD = 'demo-password-for-tests';

export function testConfig(overrides: Record<string, unknown> = {}) {
  return portalConfigSchema.parse({
    port: 8080,
    publicBaseUrl: 'https://print.test',
    authMode: 'pin',
    teams: { streams: [1, 2, 3, 4], letters: 'ABCDEFGHIJKLMNO' },
    pin: { maxFailedAttempts: 5, windowMinutes: 15 },
    demo: { username: 'demo', password: DEMO_PASSWORD },
    sessionSecret: 'session-secret-for-tests-0123456789abcdef',
    farmToken: FARM_TOKEN,
    uploadLimitMb: 1,
    paths: { data: 'unused' },
    ...overrides,
  });
}

export async function makePortal(
  overrides: Record<string, unknown> = {},
  opts: { production?: boolean; webRoot?: string | null } = {}
) {
  const dir = await mkdtemp(path.join(tmpdir(), 'portal-test-'));
  let clock = new Date('2026-11-28T01:00:00.000Z');
  const db = openDb(path.join(dir, 'portal.sqlite'));
  const storage = new JobStorage(dir);
  const log = createLogger('test', {
    level: 'silent',
    destination: new Writable({ write: (_c, _e, d) => d() }),
  });
  const app = await buildApp({
    config: testConfig(overrides),
    db,
    storage,
    log,
    now: () => clock,
    webRoot: opts.webRoot ?? null,
    production: opts.production ?? false,
    studentSettings: RULES.studentSettings,
  });
  return {
    app,
    db,
    dir,
    storage,
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    },
    async close() {
      await app.close();
      db.$client.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
export type Portal = Awaited<ReturnType<typeof makePortal>>;

/** A binary STL cube-ish mesh (12 triangles, contents don't matter to the portal). */
export function binaryStl(triangles = 12): Buffer {
  const b = Buffer.alloc(84 + triangles * 50);
  b.write('test model', 0, 'latin1');
  b.writeUInt32LE(triangles, 80);
  for (let i = 0; i < triangles; i++) b.writeFloatLE(i, 84 + i * 50 + 12);
  return b;
}
export const asciiStl = () =>
  Buffer.from(
    'solid part\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid part\n'
  );

export function png(size = 512): Buffer {
  const b = Buffer.alloc(64);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(size, 16);
  b.writeUInt32BE(size, 20);
  return b;
}
export const jpeg = () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);

type Part =
  { name: string; value: string } | { name: string; filename: string; data: Buffer; type?: string };
export function multipart(parts: Part[]) {
  const boundary = '----portaltest' + Math.random().toString(16).slice(2);
  const chunks: Buffer[] = [];
  for (const p of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if ('value' in p)
      chunks.push(
        Buffer.from(`Content-Disposition: form-data; name="${p.name}"\r\n\r\n${p.value}\r\n`)
      );
    else {
      chunks.push(
        Buffer.from(
          `Content-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\nContent-Type: ${p.type ?? 'application/octet-stream'}\r\n\r\n`
        )
      );
      chunks.push(p.data, Buffer.from('\r\n'));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

export const WEB = { 'x-portal-client': 'web' };
export const FARM = { authorization: `Bearer ${FARM_TOKEN}` };

export function cookieFrom(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : String(raw ?? '');
  return String(first).split(';')[0]!;
}

export async function setupTeam(p: Portal, teamId = '4L', pin = '024680') {
  const res = await p.app.inject({
    method: 'POST',
    url: '/api/team/setup',
    headers: WEB,
    payload: { teamId, pin, confirmPin: pin, confirmed: true },
  });
  if (res.statusCode !== 200) throw new Error(res.body);
  return cookieFrom(res);
}
export async function demoLogin(p: Portal, name = 'Sam') {
  const res = await p.app.inject({
    method: 'POST',
    url: '/api/demo/login',
    headers: WEB,
    payload: { username: 'demo', password: DEMO_PASSWORD, name },
  });
  if (res.statusCode !== 200) throw new Error(res.body);
  return cookieFrom(res);
}

export async function upload(
  p: Portal,
  cookie: string,
  extra: Part[] = [],
  model: Part = { name: 'model', filename: 'rib.stl', data: binaryStl() }
) {
  const body = multipart([
    { name: 'title', value: 'Wing rib' },
    model,
    { name: 'views', filename: 'top.png', data: png(), type: 'image/png' },
    ...extra,
  ]);
  return p.app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: { ...WEB, ...body.headers, cookie },
    payload: body.payload,
  });
}

export function report(overrides: Partial<CheckReport> = {}): CheckReport {
  return {
    mesh: {
      triangles: 12,
      bboxMm: [20, 20, 20],
      watertight: true,
      volumeMm3: 8000,
      unitsSuspect: null,
    },
    candidates: [
      {
        id: 'auto',
        label: 'Auto',
        rotation: 'auto',
        ok: true,
        printSeconds: 1800,
        filamentG: 6,
        supportG: 0.5,
        supportShare: 0.08,
        heightMm: 20,
        score: 2100,
      },
      {
        id: 'face-1',
        label: 'Flat face 1',
        rotation: { xDeg: 90, yDeg: 0, zDeg: 0 },
        ok: true,
        printSeconds: 2400,
        filamentG: 7,
        supportG: 0,
        score: 2400,
      },
      {
        id: 'face-2',
        label: 'Flat face 2',
        rotation: { xDeg: 0, yDeg: 90, zDeg: 0 },
        ok: false,
        error: 'Slicer timed out',
      },
    ],
    chosenId: 'auto',
    rules: [
      { id: 'height', pass: true, value: 20, limit: 150, message: 'Height is within the limit.' },
    ],
    rulesPass: true,
    previews: { views: ['view-0.png'] },
    ai: {
      verdict: 'flag',
      flags: [{ type: 'fragile', detail: 'Thin trailing edge' }],
      studentMessage: 'Looks printable; the trailing edge is thin.',
      demoNote: 'Check trailing edge thickness.',
    },
    aiStatus: 'ok',
    ...overrides,
  };
}
