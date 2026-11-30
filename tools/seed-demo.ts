// Fills a LOCAL PREVIEW with example prints through the real flow: teams upload the
// fixture models (with rendered preview images), the running farm checks them with
// OrcaSlicer, a demo marks the simulated printers' plates clear and approves some.
// Needs `npm start` running with authMode: dev. Refuses to run against anything
// that isn't localhost.
//   npx tsx tools/seed-demo.ts [--url http://localhost:8080]
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { encodePng, blank } from '../packages/arm/src/image.ts';
import { parseStl } from '../packages/farm/src/mesh/mesh.ts';

const { values } = parseArgs({
  options: { url: { type: 'string', default: 'http://localhost:8080' } },
});
const base = values.url!.replace(/\/$/, '');
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base))
  throw new Error('Only for a local preview.');
const WEB = { 'x-portal-client': 'web' };

/** Shaded orthographic render of an STL, like the upload page's previews. */
function render(
  positions: Float32Array,
  azimuthDeg: number,
  elevationDeg: number,
  size = 512
): Buffer {
  const az = (azimuthDeg * Math.PI) / 180;
  const el = (elevationDeg * Math.PI) / 180;
  const view = (x: number, y: number, z: number): [number, number, number] => {
    const x1 = x * Math.cos(az) - y * Math.sin(az);
    const y1 = x * Math.sin(az) + y * Math.cos(az);
    return [x1, z * Math.cos(el) - y1 * Math.sin(el), z * Math.sin(el) + y1 * Math.cos(el)];
  };
  const pts: [number, number, number][] = [];
  for (let i = 0; i < positions.length; i += 3)
    pts.push(view(positions[i]!, positions[i + 1]!, positions[i + 2]!));
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const [minX, maxX, minY, maxY] = [
    Math.min(...xs),
    Math.max(...xs),
    Math.min(...ys),
    Math.max(...ys),
  ];
  const scale = (size * 0.8) / Math.max(maxX - minX, maxY - minY, 1e-6);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const img = blank(size, size, 3, 255);
  const depth = new Float32Array(size * size).fill(-Infinity);
  const light = [0.3, 0.5, 0.8].map((v) => v / Math.hypot(0.3, 0.5, 0.8));
  for (let t = 0; t < pts.length; t += 3) {
    const [a, b, c] = [pts[t]!, pts[t + 1]!, pts[t + 2]!];
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n = [
      u[1]! * v[2]! - u[2]! * v[1]!,
      u[2]! * v[0]! - u[0]! * v[2]!,
      u[0]! * v[1]! - u[1]! * v[0]!,
    ];
    const len = Math.hypot(...n) || 1;
    const shade =
      0.35 + 0.65 * Math.abs((n[0]! * light[0]! + n[1]! * light[1]! + n[2]! * light[2]!) / len);
    const rgb = [0x8e, 0x9a, 0xa6].map((ch) => Math.round(ch * shade + 40 * (1 - shade)));
    const P = [a, b, c].map(
      (p) => [size / 2 + (p[0] - cx) * scale, size / 2 - (p[1] - cy) * scale, p[2]] as const
    );
    const [x0, x1] = [
      Math.max(0, Math.floor(Math.min(...P.map((p) => p[0])))),
      Math.min(size - 1, Math.ceil(Math.max(...P.map((p) => p[0])))),
    ];
    const [y0, y1] = [
      Math.max(0, Math.floor(Math.min(...P.map((p) => p[1])))),
      Math.min(size - 1, Math.ceil(Math.max(...P.map((p) => p[1])))),
    ];
    const area =
      (P[1]![0] - P[0]![0]) * (P[2]![1] - P[0]![1]) - (P[2]![0] - P[0]![0]) * (P[1]![1] - P[0]![1]);
    if (Math.abs(area) < 1e-9) continue;
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) {
        const w0 = ((P[1]![0] - x) * (P[2]![1] - y) - (P[2]![0] - x) * (P[1]![1] - y)) / area;
        const w1 = ((P[2]![0] - x) * (P[0]![1] - y) - (P[0]![0] - x) * (P[2]![1] - y)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const z = w0 * P[0]![2] + w1 * P[1]![2] + w2 * P[2]![2];
        if (z <= depth[y * size + x]!) continue;
        depth[y * size + x] = z;
        img.data.set(rgb, (y * size + x) * 3);
      }
  }
  return encodePng(img);
}

async function login(as: 'team' | 'demo', teamId?: string) {
  const res = await fetch(`${base}/api/dev/login`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json' },
    body: JSON.stringify({ as, ...(teamId ? { teamId } : {}) }),
  });
  if (!res.ok)
    throw new Error(`Sign-in failed (${res.status}). Is authMode: dev set in config/portal.yaml?`);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

async function upload(cookie: string, file: string, title: string, note = '') {
  const stl = await readFile(path.join('fixtures', 'stl', file));
  const { positions } = parseStl(stl);
  const form = new FormData();
  form.append('title', title);
  form.append('note', note);
  form.append('model', new Blob([new Uint8Array(stl)]), file);
  for (const [i, [az, el]] of [
    [30, 25],
    [120, 25],
    [210, 25],
    [300, 35],
  ].entries())
    form.append(
      'views',
      new Blob([new Uint8Array(render(positions, az!, el!))], { type: 'image/png' }),
      `view-${i}.png`
    );
  const res = await fetch(`${base}/api/jobs`, {
    method: 'POST',
    headers: { ...WEB, cookie },
    body: form,
  });
  if (!res.ok) throw new Error(`Upload of ${file} failed: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { id: string }).id;
}

const json = async <T>(url: string, cookie: string) =>
  (await (await fetch(`${base}${url}`, { headers: { cookie } })).json()) as T;
const post = (url: string, cookie: string, body: unknown) =>
  fetch(`${base}${url}`, {
    method: 'POST',
    headers: { ...WEB, cookie, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const plan = [
  { team: '4L', file: 'bridge-overhang.stl', title: 'Wing rib', approve: true },
  { team: '4L', file: 'cube-20mm.stl', title: 'Spacer block', approve: true },
  { team: '2C', file: 'cube-20mm.stl', title: 'Mounting cube', approve: true },
  { team: '3F', file: 'bridge-overhang.stl', title: 'Tail bracket', approve: false }, // left for you to approve
  { team: '1A', file: 'too-big-300mm.stl', title: 'Fuselage (one piece)', approve: false }, // fails: too big
  { team: '1A', file: 'tall-180mm.stl', title: 'Antenna mast', approve: false }, // fails: too tall
];

console.log(`Seeding ${base} ...`);
const demo = await login('demo');
// Start of day: a demo checks each simulated printer and marks its plate clear.
let printers: { id: string }[] = [];
for (let i = 0; i < 20 && !printers.length; i++) {
  const r = await json<{ snapshot: { printers: { id: string }[] } | null }>(
    '/api/demo/printers',
    demo
  );
  printers = r.snapshot?.printers ?? [];
  if (!printers.length) await new Promise((r) => setTimeout(r, 1000)); // the farm reports every few seconds
}
for (const p of printers) {
  const r = await post('/api/demo/commands', demo, {
    type: 'plate_cleared',
    printerId: p.id,
    confirm: true,
  });
  console.log(`  plate cleared on ${p.id}: ${r.status}`);
}
const jobs: { id: string; approve: boolean; title: string }[] = [];
for (const item of plan) {
  const cookie = await login('team', item.team);
  jobs.push({
    id: await upload(cookie, item.file, item.title),
    approve: item.approve,
    title: item.title,
  });
  console.log(`  ${item.team} uploaded "${item.title}"`);
}
console.log('Waiting for the farm to check them with OrcaSlicer (about 10-30 s each)...');
const deadline = Date.now() + 10 * 60_000;
const pending = new Set(jobs.map((j) => j.id));
while (pending.size && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 3000));
  for (const id of [...pending]) {
    const job = await json<{ state: string; checkReport?: { chosenId: string } }>(
      `/api/demo/jobs/${id}`,
      demo
    );
    if (['uploaded', 'checking'].includes(job.state)) continue;
    pending.delete(id);
    const j = jobs.find((x) => x.id === id)!;
    console.log(`  "${j.title}" -> ${job.state}`);
    if (j.approve && job.state === 'awaiting_approval') {
      const r = await post(`/api/demo/jobs/${id}/approve`, demo, {});
      console.log(`    approved: ${r.status}`);
    }
  }
}
if (pending.size) console.log(`${pending.size} still waiting for a check: is the farm running?`);
console.log('Done. Approved prints go onto the simulated printers next.');
