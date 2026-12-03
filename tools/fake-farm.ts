// Development stand-in for the farm program (until M1/M4). It talks to the portal
// through the real farm API, so the website can be tried end to end:
//   - "checks" each upload: measures the STL and posts a made-up CheckReport
//   - with --print: runs approved jobs on two simulated printers, in seconds
//   - executes demo commands (plate cleared, pause/resume) and reports printer status
// Never point this at a real portal with real students' jobs.
//
//   npm run fake-farm -- [--print] [--url http://127.0.0.1:8080]
import 'dotenv/config';
import { checkReportSchema, type CheckReport, type PrinterRecord } from '@print-farm/shared';

const args = process.argv.slice(2);
const urlAt = args.indexOf('--url');
const url = (
  (urlAt >= 0 ? args[urlAt + 1] : undefined) ??
  process.env.PORTAL_URL ??
  'http://127.0.0.1:8080'
).replace(/\/$/, '');
const simulatePrinting = args.includes('--print');
const skipChecks = args.includes('--no-check'); // let `npm run farm -- check-worker` check uploads
const token = process.env.FARM_TOKEN;
if (!token) throw new Error('Set FARM_TOKEN in .env (the same value the portal uses).');
const auth = { authorization: `Bearer ${token}` };

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(url + path, {
    ...init,
    headers: {
      ...auth,
      ...(init.body && typeof init.body === 'string' ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${path} → ${res.status} ${text}`);
  return (text ? JSON.parse(text) : null) as T;
}
const post = <T>(path: string, body: unknown) =>
  call<T>(path, { method: 'POST', body: JSON.stringify(body) });

/** Bounding box of a binary or ASCII STL. */
function bbox(buf: Buffer): [number, number, number] {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const add = (x: number, y: number, z: number) =>
    [x, y, z].forEach((v, a) => ((min[a] = Math.min(min[a]!, v)), (max[a] = Math.max(max[a]!, v))));
  const n = buf.length >= 84 ? buf.readUInt32LE(80) : 0;
  if (n > 0 && buf.length === 84 + n * 50)
    for (let i = 0; i < n; i++)
      for (let v = 0; v < 3; v++) {
        const o = 84 + i * 50 + 12 + v * 12;
        add(buf.readFloatLE(o), buf.readFloatLE(o + 4), buf.readFloatLE(o + 8));
      }
  else
    for (const m of buf.toString('latin1').matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g))
      add(Number(m[1]), Number(m[2]), Number(m[3]));
  return min.map((v, a) => (Number.isFinite(v) ? max[a]! - v : 0)) as [number, number, number];
}

function fakeReport(size: [number, number, number]): CheckReport {
  const [x, y, z] = size;
  const longest = Math.max(x, y, z);
  const volume = x * y * z * 0.3;
  const minutes = Math.max(10, Math.round(volume / 400));
  const fits = Math.min(x, y) <= 246 && Math.max(x, y) <= 246;
  const rules: CheckReport['rules'] = [
    longest < 2
      ? {
          id: 'units',
          pass: false,
          value: longest,
          limit: 2,
          message: `Your part is only ${longest.toFixed(2)} mm long.`,
          fix: 'If it was exported in inches, scale it by 25.4.',
        }
      : { id: 'units', pass: true, message: 'Size looks like millimetres.' },
    fits
      ? { id: 'plate_fit', pass: true, message: 'Fits on the plate.' }
      : {
          id: 'plate_fit',
          pass: false,
          value: Math.max(x, y),
          limit: 246,
          message: `Your part is ${Math.max(x, y).toFixed(0)} mm wide; the plate fits 246 mm.`,
          fix: 'Split it into two parts or scale it down.',
        },
    z <= 150
      ? { id: 'height', pass: true, value: z, limit: 150, message: 'Height is within the limit.' }
      : {
          id: 'height',
          pass: false,
          value: z,
          limit: 150,
          message: `Your part is ${z.toFixed(0)} mm tall; the limit is 150 mm.`,
          fix: 'Lay it on its side.',
        },
    minutes <= 240
      ? {
          id: 'print_time',
          pass: true,
          value: minutes,
          limit: 240,
          message: `About ${minutes} minutes to print.`,
        }
      : {
          id: 'print_time',
          pass: false,
          value: minutes,
          limit: 240,
          message: `About ${minutes} minutes to print; the limit is 240.`,
          fix: 'Make it smaller or hollow.',
        },
  ];
  return checkReportSchema.parse({
    mesh: {
      triangles: 0,
      bboxMm: size,
      watertight: true,
      volumeMm3: volume,
      unitsSuspect: longest < 2 ? 'too_small' : null,
    },
    candidates: [
      {
        id: 'auto',
        label: 'Auto (fake farm)',
        rotation: 'auto',
        ok: true,
        printSeconds: minutes * 60,
        filamentG: volume / 800,
        supportG: volume / 8000,
        supportShare: 0.1,
        heightMm: z,
        footprintMm: [x, y],
        score: minutes * 60 + 60,
      },
      {
        id: 'face-1',
        label: 'Lay flat (fake farm)',
        rotation: { xDeg: 90, yDeg: 0, zDeg: 0 },
        ok: true,
        printSeconds: minutes * 66,
        filamentG: volume / 820,
        supportG: 0,
        supportShare: 0,
        heightMm: y,
        footprintMm: [x, z],
        score: minutes * 66,
      },
    ],
    chosenId: 'auto',
    rules,
    rulesPass: rules.every((r) => r.pass),
    previews: { views: [] },
    aiStatus: 'disabled',
  });
}

// ---------- simulated printers ----------
type Sim = PrinterRecord & { jobId: string | null; startedAt: number };
const printers: Sim[] = ['p1', 'p2'].map((id, i) => ({
  id,
  name: `P1S ${i + 1} (simulated)`,
  online: true,
  gcodeState: 'IDLE',
  progressPct: null,
  remainingMin: null,
  bedTempC: 24,
  nozzleTempC: 24,
  errors: [],
  currentPlateId: null,
  awaitingConfirm: false,
  plateClear: true,
  plateClearSetBy: 'demo:setup',
  plateClearSetAt: new Date().toISOString(),
  paused: false,
  disabled: false,
  removable: false,
  armEnabled: false,
  jobId: null,
  startedAt: 0,
}));
const PRINT_MS = 20_000;
const snapshot = () => ({
  printers: printers.map(({ jobId: _j, startedAt: _s, ...p }) => p),
  arm: null,
});

async function tick() {
  const work = await call<{
    check: Array<{ id: string; number: number }>;
    queued: Array<{ id: string; number: number }>;
    commands: Array<{ id: string; type: string; printerId: string; by: string }>;
  }>('/api/farm/work');

  for (const job of skipChecks ? [] : work.check) {
    await post(`/api/farm/jobs/${job.id}/events`, { event: 'check_started' });
    const stl = Buffer.from(
      await (
        await fetch(`${url}/api/farm/jobs/${job.id}/files/model.stl`, { headers: auth })
      ).arrayBuffer()
    );
    const report = fakeReport(bbox(stl));
    await post(`/api/farm/jobs/${job.id}/check-result`, { report: JSON.stringify(report) });
    console.log(`checked #${job.number}: ${report.rulesPass ? 'passed' : 'needs changes'}`);
  }

  for (const cmd of work.commands) {
    const p = printers.find((x) => x.id === cmd.printerId);
    let ok = !!p;
    let message: string | undefined;
    if (p && cmd.type === 'plate_cleared') {
      if (p.gcodeState === 'RUNNING') ((ok = false), (message = 'Printer is printing.'));
      else {
        if (p.jobId)
          await post(`/api/farm/jobs/${p.jobId}/events`, {
            event: 'plate_cleared',
            by: cmd.by,
          }).catch((e: Error) => console.warn(e.message));
        Object.assign(p, {
          plateClear: true,
          plateClearSetBy: cmd.by,
          plateClearSetAt: new Date().toISOString(),
          jobId: null,
          gcodeState: 'IDLE',
          progressPct: null,
        });
      }
    } else if (p && (cmd.type === 'pause' || cmd.type === 'resume'))
      p.paused = cmd.type === 'pause';
    else if (p) ((ok = false), (message = 'No arm on this simulated printer.'));
    await post(`/api/farm/commands/${cmd.id}/ack`, { ok, ...(message ? { message } : {}) });
    console.log(`command ${cmd.type} on ${cmd.printerId}: ${ok ? 'done' : message}`);
  }

  if (simulatePrinting) {
    for (const p of printers.filter((x) => x.gcodeState === 'RUNNING' && x.jobId)) {
      const pct = Math.min(100, Math.round(((Date.now() - p.startedAt) / PRINT_MS) * 100));
      Object.assign(p, {
        progressPct: pct,
        remainingMin: Math.ceil(((100 - pct) / 100) * 30),
        bedTempC: 60,
        nozzleTempC: 220,
      });
      if (pct >= 100) {
        await post(`/api/farm/jobs/${p.jobId}/events`, { event: 'print_finished' });
        await post(`/api/farm/jobs/${p.jobId}/events`, { event: 'manual_removal_required' });
        Object.assign(p, { gcodeState: 'FINISH', remainingMin: 0, bedTempC: 30, nozzleTempC: 40 });
        console.log(`printer ${p.id} finished; waiting for a demo to clear the plate`);
      }
    }
    for (const job of work.queued) {
      const free = printers.find(
        (p) =>
          p.online &&
          p.plateClear &&
          !p.paused &&
          (p.gcodeState === 'IDLE' || p.gcodeState === 'FINISH')
      );
      if (!free) break;
      free.plateClear = false; // interlock: false before "upload" (BUILD_SPEC 6.4 step 3)
      free.plateClearSetBy = null;
      free.plateClearSetAt = null;
      await post(`/api/farm/jobs/${job.id}/events`, {
        event: 'dispatch_started',
        printerId: free.id,
        plateId: `sim-${job.number}`,
      });
      await post(`/api/farm/jobs/${job.id}/events`, { event: 'print_started' });
      Object.assign(free, {
        jobId: job.id,
        gcodeState: 'RUNNING',
        startedAt: Date.now(),
        progressPct: 0,
        currentPlateId: `sim-${job.number}`,
      });
      console.log(`printing #${job.number} on ${free.id}`);
    }
  }
  await post('/api/farm/status', snapshot());
}

console.log(
  `Fake farm polling ${url}${simulatePrinting ? ' (simulating printers)' : ''}. Ctrl+C to stop.`
);
for (;;) {
  await tick().catch((e: Error) => console.warn('tick failed:', e.message));
  await new Promise((r) => setTimeout(r, 3000));
}
