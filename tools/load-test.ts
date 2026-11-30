// Load test: a deadline rush on the website, against a real portal process with its
// own throw-away data folder (never your real data).
//   1. all 60 teams sign in for the first time at once;
//   2. every team uploads models at the same moment (default 2 each, 5 MB, 4 previews);
//   3. for a while, every team refreshes its page every 2 s, demos watch the queue,
//      and the farm downloads each new model as the check worker would;
//   4. optionally, one real OrcaSlicer check, to estimate how long the backlog takes.
//
//   npm run load-test [-- --uploads 2 --mb 5 --seconds 30 --slice fixtures/stl/bridge-overhang.stl]
import { spawn, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile, readdir, stat } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { promisify } from 'node:util';

const { values } = parseArgs({
  options: {
    uploads: { type: 'string', default: '2' },
    mb: { type: 'string', default: '5' },
    seconds: { type: 'string', default: '30' },
    slice: { type: 'string' },
    keep: { type: 'boolean', default: false },
  },
});
const UPLOADS = Number(values.uploads);
const MB = Number(values.mb);
const SECONDS = Number(values.seconds);
const STREAMS = [1, 2, 3, 4];
const LETTERS = 'ABCDEFGHIJKLMNO';
const TEAMS = STREAMS.flatMap((s) => [...LETTERS].map((l) => `${s}${l}`));

// ---- measurements ----
const samples = new Map<string, number[]>();
const errors = new Map<string, number>();
async function timed<T>(name: string, fn: () => Promise<Response>, ok = (r: Response) => r.ok) {
  const t = performance.now();
  try {
    const res = await fn();
    const body = await res.arrayBuffer();
    (samples.get(name) ?? samples.set(name, []).get(name)!).push(performance.now() - t);
    if (!ok(res)) {
      errors.set(name, (errors.get(name) ?? 0) + 1);
      if ((errors.get(name) ?? 0) <= 3)
        console.log(`  ${name} -> ${res.status} ${Buffer.from(body).toString().slice(0, 160)}`);
    }
    return { res, body: Buffer.from(body) as unknown as T };
  } catch (err) {
    errors.set(name, (errors.get(name) ?? 0) + 1);
    if ((errors.get(name) ?? 0) <= 3) console.log(`  ${name} -> ${(err as Error).message}`);
    return null;
  }
}
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0;
};

// ---- payloads ----
function stl(mb: number): Buffer {
  const triangles = Math.max(12, Math.floor((mb * 1048576 - 84) / 50));
  const b = Buffer.alloc(84 + triangles * 50);
  b.write('load test model', 0, 'latin1');
  b.writeUInt32LE(triangles, 80);
  for (let i = 0; i < triangles; i++) {
    const o = 84 + i * 50 + 12;
    b.writeFloatLE(i % 200, o); // vertex coords; contents don't matter to the portal
    b.writeFloatLE((i * 7) % 200, o + 16);
    b.writeFloatLE((i * 13) % 200, o + 28);
  }
  return b;
}
function png(bytes = 150_000): Buffer {
  const b = randomBytes(bytes);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(512, 16);
  b.writeUInt32BE(512, 20);
  return b;
}
function multipart(
  parts: (
    { name: string; value: string } | { name: string; filename: string; data: Buffer; type: string }
  )[]
) {
  const boundary = '----loadtest' + randomBytes(8).toString('hex');
  const chunks: Buffer[] = [];
  for (const p of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if ('value' in p)
      chunks.push(
        Buffer.from(`Content-Disposition: form-data; name="${p.name}"\r\n\r\n${p.value}\r\n`)
      );
    else
      chunks.push(
        Buffer.from(
          `Content-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\nContent-Type: ${p.type}\r\n\r\n`
        ),
        p.data,
        Buffer.from('\r\n')
      );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), type: `multipart/form-data; boundary=${boundary}` };
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true }))
    if (e.isFile()) total += (await stat(path.join(e.parentPath, e.name))).size;
  return total;
}

// ---- run ----
const work = await mkdtemp(path.join(os.tmpdir(), 'print-farm-load-'));
const port = await freePort();
const secret = () => randomBytes(32).toString('base64url');
const demoPassword = secret();
const farmToken = secret();
await writeFile(
  path.join(work, 'portal.yaml'),
  JSON.stringify({
    port,
    publicBaseUrl: `http://127.0.0.1:${port}`,
    authMode: 'pin',
    teams: { streams: STREAMS, letters: LETTERS },
    pin: { maxFailedAttempts: 5, windowMinutes: 15 },
    demo: { username: 'demo', password: demoPassword },
    sessionSecret: secret(),
    farmToken,
    uploadLimitMb: Math.max(50, Math.ceil(MB) + 5),
    retentionDays: 0,
    paths: { data: path.join(work, 'data') },
  })
);
console.log(`Starting a throw-away portal on port ${port} (data in ${work})...`);
const portal = spawn(process.execPath, ['--import', 'tsx', 'packages/portal/src/server/main.ts'], {
  env: {
    ...process.env,
    PORTAL_CONFIG: path.join(work, 'portal.yaml'),
    NODE_ENV: 'development',
    LOG_LEVEL: 'warn',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
  windowsHide: true,
});
portal.stderr!.on('data', (c: Buffer) => process.stderr.write(`[portal] ${c}`));
const base = `http://127.0.0.1:${port}`;
for (let i = 0; ; i++) {
  if (i > 100) throw new Error('portal did not start');
  try {
    if ((await fetch(`${base}/api/teams`)).ok) break;
  } catch {
    await new Promise((r) => setTimeout(r, 200));
  }
}
const WEB = { 'x-portal-client': 'web' };
const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0]!;
const rss = async () => {
  if (process.platform !== 'win32') return null;
  const { stdout } = await promisify(execFile)('tasklist', [
    '/FI',
    `PID eq ${portal.pid}`,
    '/FO',
    'CSV',
    '/NH',
  ]);
  const m = /"([\d,.]+) K"/.exec(stdout);
  return m ? Number(m[1]!.replace(/[,.]/g, '')) / 1024 : null;
};

try {
  // 1. Everyone signs in for the first time.
  let t0 = performance.now();
  const cookies = new Map<string, string>();
  await Promise.all(
    TEAMS.map(async (team, i) => {
      const pin = String(100000 + i * 7919).slice(0, 6);
      const r = await timed('first sign-in (set PIN)', () =>
        fetch(`${base}/api/team/setup`, {
          method: 'POST',
          headers: { ...WEB, 'content-type': 'application/json' },
          body: JSON.stringify({ teamId: team, pin, confirmPin: pin, confirmed: true }),
        })
      );
      if (r?.res.ok) cookies.set(team, cookieOf(r.res));
    })
  );
  console.log(
    `1. ${cookies.size}/${TEAMS.length} teams signed in, ${((performance.now() - t0) / 1000).toFixed(1)} s`
  );
  const demo = cookieOf(
    await fetch(`${base}/api/demo/login`, {
      method: 'POST',
      headers: { ...WEB, 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'demo', password: demoPassword, name: 'Load test' }),
    })
  );

  // 2. The rush: every team uploads at the same moment.
  const model = stl(MB);
  const view = png();
  t0 = performance.now();
  let uploaded = 0;
  await Promise.all(
    [...cookies].flatMap(([team, cookie]) =>
      Array.from({ length: UPLOADS }, async (_, k) => {
        const form = multipart([
          { name: 'title', value: `Team ${team} part ${k + 1}` },
          {
            name: 'model',
            filename: `part${k + 1}.stl`,
            data: model,
            type: 'application/octet-stream',
          },
          ...[0, 1, 2, 3].map((v) => ({
            name: 'views',
            filename: `v${v}.png`,
            data: view,
            type: 'image/png',
          })),
        ]);
        const r = await timed('upload', () =>
          fetch(`${base}/api/jobs`, {
            method: 'POST',
            headers: { ...WEB, cookie, 'content-type': form.type },
            body: form.body,
          })
        );
        if (r?.res.ok) uploaded++;
      })
    )
  );
  const rushSeconds = (performance.now() - t0) / 1000;
  const totalMb = (uploaded * (model.length + 4 * view.length)) / 1048576;
  console.log(
    `2. ${uploaded}/${cookies.size * UPLOADS} uploads (${totalMb.toFixed(0)} MB) in ${rushSeconds.toFixed(1)} s`
  );

  // 3. Everyone keeps refreshing; demos watch; the farm downloads the new models.
  t0 = performance.now();
  const until = Date.now() + SECONDS * 1000;
  const loop = async (fn: () => Promise<unknown>, everyMs: number) => {
    while (Date.now() < until) {
      const start = Date.now();
      await fn();
      await new Promise((r) => setTimeout(r, Math.max(0, everyMs - (Date.now() - start))));
    }
  };
  const FARM = { authorization: `Bearer ${farmToken}` };
  let downloaded = 0;
  const farmLoop = async () => {
    const w = await timed<Buffer>('farm: work', () =>
      fetch(`${base}/api/farm/work`, { headers: FARM })
    );
    const work = w ? JSON.parse(String(w.body)) : null;
    for (const job of (work?.check ?? []).slice(0, 3)) {
      const d = await timed('farm: download model', () =>
        fetch(`${base}/api/farm/jobs/${job.id}/files/model.stl`, { headers: FARM })
      );
      if (d?.res.ok) downloaded++;
      await timed('farm: event', () =>
        fetch(`${base}/api/farm/jobs/${job.id}/events`, {
          method: 'POST',
          headers: { ...FARM, 'content-type': 'application/json' },
          body: JSON.stringify({ event: 'check_started' }),
        })
      );
    }
  };
  const memBefore = await rss();
  await Promise.all([
    ...[...cookies.values()].map((cookie) =>
      loop(async () => {
        await timed('team: my prints', () => fetch(`${base}/api/jobs`, { headers: { cookie } }));
        await timed("team: what's new", () =>
          fetch(`${base}/api/team/updates`, { headers: { cookie } })
        );
      }, 2000)
    ),
    ...[1, 2, 3].map(() =>
      loop(async () => {
        await timed('demo: queue', () =>
          fetch(`${base}/api/demo/queue`, { headers: { cookie: demo } })
        );
        await timed('demo: all jobs', () =>
          fetch(`${base}/api/demo/jobs`, { headers: { cookie: demo } })
        );
        await timed('demo: alerts', () =>
          fetch(`${base}/api/demo/alerts`, { headers: { cookie: demo } })
        );
      }, 2000)
    ),
    loop(farmLoop, 1000),
  ]);
  const memAfter = await rss();
  console.log(`3. ${SECONDS} s of everyone refreshing; the farm downloaded ${downloaded} models`);

  // 4. Optional: one real check, to estimate the checking backlog.
  let sliceSeconds: number | null = null;
  if (values.slice) {
    const t = performance.now();
    await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', 'packages/farm/src/cli/index.ts', 'check', values.slice, '--json'],
      {
        maxBuffer: 20 * 1048576,
      }
    );
    sliceSeconds = (performance.now() - t) / 1000;
  }

  // ---- report ----
  console.log('\nResponse times (ms)');
  console.log('  what                         count  errors   median     p95      max');
  for (const [name, xs] of samples)
    console.log(
      `  ${name.padEnd(28)} ${String(xs.length).padStart(5)} ${String(errors.get(name) ?? 0).padStart(7)} ${pct(xs, 50).toFixed(0).padStart(8)} ${pct(xs, 95).toFixed(0).padStart(7)} ${Math.max(
        ...xs
      )
        .toFixed(0)
        .padStart(8)}`
    );
  const disk = await dirSize(path.join(work, 'data'));
  console.log(
    `\nDisk: ${(disk / 1048576).toFixed(0)} MB for ${uploaded} uploads (${(disk / Math.max(uploaded, 1) / 1048576).toFixed(1)} MB each)`
  );
  if (memBefore !== null)
    console.log(
      `Portal memory: ${memBefore.toFixed(0)} MB during the rush, ${memAfter?.toFixed(0)} MB after refreshing`
    );
  if (sliceSeconds !== null)
    console.log(
      `Checking: one real check of ${values.slice} took ${sliceSeconds.toFixed(1)} s, so ${uploaded} uploads take about ${((uploaded * sliceSeconds) / 60).toFixed(0)} min with one check at a time (slicer.concurrency).`
    );
  const totalErrors = [...errors.values()].reduce((a, b) => a + b, 0);
  console.log(totalErrors ? `\n${totalErrors} errors (see above).` : '\nNo errors.');
  process.exitCode = totalErrors ? 1 : 0;
} finally {
  portal.kill();
  await new Promise((r) => portal.once('exit', r));
  if (!values.keep) await rm(work, { recursive: true, force: true });
}
