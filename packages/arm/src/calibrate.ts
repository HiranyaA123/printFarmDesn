// Hands-on setup commands (npm run arm -- <command>). Several switch the servos'
// torque off so the arm can be moved by hand: HOLD THE ARM when asked, or it drops.
// Torque always comes back on, holding the current pose, before a command returns
// (also on Ctrl+C).
import http from 'node:http';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { z } from 'zod';
import { FfmpegCamera } from './camera.ts';
import {
  armCalibrationSchema,
  printerCalibrationSchema,
  printerFile,
  readJson,
  updatePrinterCalibration,
  writeJsonAtomic,
  type ArmConfig,
} from './config.ts';
import { loadModel, openBus } from './hardware.ts';
import { encodePng } from './image.ts';
import { JointMap } from './joint-map.ts';
import { fitPlateFrame, type Vec3 } from './kinematics.ts';
import type { ServoBus } from './servo-bus.ts';
import { applyH, fitHomography, warpToPlate, type Mat3 } from './vision.ts';

const say = (s: string) => console.log(s);

async function ask(q: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(q)).trim();
  } finally {
    rl.close();
  }
}

/** Goal = present position first, so the arm doesn't jump to an old goal; then torque on. */
async function holdHere(bus: ServoBus, ids: number[]) {
  const counts = await bus.readPositions(ids);
  await bus.moveCounts(ids, counts, 100, 10);
  await bus.setTorque(ids, true);
}

/** Torque off, the person moves the arm, Enter, read the counts, torque back on. */
export async function teach(bus: ServoBus, map: JointMap, prompt: string): Promise<number[]> {
  const ids = map.ids;
  await ask('Hold the arm now (torque is about to switch off). Press Enter when ready. ');
  await bus.setTorque(ids, false);
  const restore = () => holdHere(bus, ids).finally(() => process.exit(130));
  process.once('SIGINT', restore);
  try {
    await ask(`${prompt} `);
    const counts = await bus.readPositions(ids);
    say(`Counts: ${counts.join(' ')}`);
    return counts;
  } finally {
    process.removeListener('SIGINT', restore);
    await holdHere(bus, ids);
  }
}

async function withBus<T>(cfg: ArmConfig, fn: (bus: ServoBus, map: JointMap) => Promise<T>) {
  const bus = await openBus(cfg);
  const map = new JointMap(cfg.joints, cfg.servo.countsPerRev);
  try {
    return await fn(bus, map);
  } finally {
    await bus.port.close();
  }
}

export function servoCheck(cfg: ArmConfig) {
  return withBus(cfg, async (bus, map) => {
    say('Nothing moves: this only reads.');
    say('joint           id  model  position  temp  voltage');
    for (const j of map.joints)
      try {
        const model = await bus.ping(j.id);
        const [pos] = await bus.readPositions([j.id]);
        const h = await bus.health(j.id);
        say(
          `${j.name.padEnd(14)} ${String(j.id).padStart(3)} ${String(model).padStart(6)} ${String(pos).padStart(9)} ${String(h.temperatureC).padStart(4)}C ${h.voltage.toFixed(1).padStart(7)}V`
        );
      } catch (err) {
        say(`${j.name.padEnd(14)} ${String(j.id).padStart(3)}  NOT OK: ${(err as Error).message}`);
      }
  });
}

// ---- joints ----
const measuredSchema = z.record(
  z.string(),
  z.object({
    minCount: z.number().int().optional(),
    maxCount: z.number().int().optional(),
    zeroCount: z.number().int().optional(),
    direction: z.union([z.literal(1), z.literal(-1)]).optional(),
  })
);
type Measured = z.infer<typeof measuredSchema>;

// Each pair: what a POSITIVE joint angle looks like in am-arm200.urdf (worked out from
// its joint axes), and the opposite. "The arm's right" = your right when you stand
// behind the arm facing the way the gripper points. The gripper is held at one fixed
// position, so its direction never matters.
const DIRECTION_WORDS: Record<string, [string, string, string]> = {
  shoulder_pan: ['the whole arm swings toward its', 'right', 'left'],
  shoulder_lift: ['the elbow goes', 'down', 'up'],
  elbow_flex: ['the gripper goes', 'up', 'down'],
  wrist_flex: ['the gripper tips', 'down', 'up'],
  wrist_yaw: ['the gripper turns toward the arm’s', 'right', 'left'],
  wrist_roll: ['seen from behind the arm, the gripper rolls', 'clockwise', 'anticlockwise'],
};

export async function calibrateJoints(cfg: ArmConfig, step: string, only?: string) {
  const file = path.join(cfg.paths.data, 'joints-measured.json');
  const saved: Measured = (await readJson(file, measuredSchema)) ?? {};
  const names = cfg.joints.map((j) => j.name);
  if (only && !names.includes(only))
    throw new Error(`Unknown joint "${only}". Joints: ${names.join(', ')}`);
  const pick = (all: string[]) => (only ? all.filter((n) => n === only) : all);
  await withBus(cfg, async (bus, map) => {
    if (step === 'zero') {
      say(
        'Zero pose: the folded pose of the URDF model. Base facing straight forward; upper arm leaning back,'
      );
      say(
        'about 20° above horizontal; forearm folded back over it, level and pointing forward; the gripper'
      );
      say(
        'IN A STRAIGHT LINE with the forearm (not bent up or down), pointing straight ahead, jaws opening'
      );
      say('sideways, closed.');
      const counts = await teach(bus, map, 'Put the arm in the zero pose, then press Enter.');
      for (const n of pick(names)) (saved[n] ??= {}).zeroCount = counts[names.indexOf(n)]!;
    } else if (step === 'directions') {
      for (const n of pick(Object.keys(DIRECTION_WORDS))) {
        const k = names.indexOf(n);
        const [what, pos, neg] = DIRECTION_WORDS[n]!;
        const [before] = await bus.readPositions([cfg.joints[k]!.id]);
        const after = await teach(
          bus,
          map,
          `Move ONLY ${n} about 20 degrees, whichever way it can go. Then press Enter.`
        );
        const delta = after[k]! - before!;
        if (Math.abs(delta) < 50) {
          say(
            `${n} barely moved (${delta} counts); not saved. Redo: npm run arm -- calibrate-joints directions ${n}`
          );
          continue;
        }
        let answer = '';
        while (![pos, neg].includes(answer.toLowerCase()))
          answer = await ask(
            `Which way did it go: ${what} ${pos} or ${neg}? Type ${pos} or ${neg}: `
          );
        (saved[n] ??= {}).direction = (Math.sign(delta) *
          (answer.toLowerCase() === pos ? 1 : -1)) as 1 | -1;
        say(`${n}: direction ${saved[n].direction}`);
        await writeJsonAtomic(file, saved);
      }
    } else if (step === 'ranges') {
      for (const n of pick(names)) {
        const k = names.indexOf(n);
        say(`\n--- ${n} (servo ${cfg.joints[k]!.id}) ---`);
        const a = await teach(
          bus,
          map,
          `Move ONLY ${n} to one end of its safe range, then press Enter.`
        );
        const b = await teach(
          bus,
          map,
          `Now move ${n} to the OTHER end of its safe range, then press Enter.`
        );
        if (Math.abs(a[k]! - b[k]!) < 100) {
          say(
            `${n} only moved ${Math.abs(a[k]! - b[k]!)} counts; not saved. Redo: npm run arm -- calibrate-joints ranges ${n}`
          );
          continue;
        }
        Object.assign((saved[n] ??= {}), {
          minCount: Math.min(a[k]!, b[k]!),
          maxCount: Math.max(a[k]!, b[k]!),
        });
        say(
          `${n}: ${saved[n].minCount} to ${saved[n].maxCount} (${(((saved[n].maxCount! - saved[n].minCount!) * 360) / cfg.servo.countsPerRev).toFixed(0)}° of travel)`
        );
        await writeJsonAtomic(file, saved);
      }
    } else throw new Error('Step must be ranges, zero or directions.');
  });
  await writeJsonAtomic(file, saved);
  say(`Saved to ${file}. Apply it with: npm run arm -- apply-joints`);
}

/** Copies the measured joints into config/arm.json, keeping each range clear of the
 *  0/4095 wrap and making sure the held gripper position is inside its range. */
export async function applyJoints(cfg: ArmConfig, configFile = path.join('config', 'arm.json')) {
  const measured = await readJson(
    path.join(cfg.paths.data, 'joints-measured.json'),
    measuredSchema
  );
  if (!measured) throw new Error('Nothing measured yet (run calibrate-joints).');
  const raw = JSON.parse(await readFile(configFile, 'utf8')) as {
    joints: Record<string, unknown>[];
  };
  const top = cfg.servo.countsPerRev - 1;
  raw.joints = cfg.joints.map((j) => {
    const m = measured[j.name] ?? {};
    const next = {
      ...j,
      minCount: m.minCount ?? j.minCount,
      maxCount: m.maxCount ?? j.maxCount,
      zeroCount: m.zeroCount ?? j.zeroCount,
      direction: m.direction ?? j.direction,
    };
    next.minCount = Math.max(next.minCount, 100); // clear of the wrap
    next.maxCount = Math.min(next.maxCount, top - 100);
    if (j.name === 'gripper') {
      const held = Math.round(
        next.zeroCount +
          (next.direction * cfg.tool.gripperRad * cfg.servo.countsPerRev) / (2 * Math.PI)
      );
      next.minCount = Math.min(next.minCount, held - 5);
      next.maxCount = Math.max(next.maxCount, held + 5);
    }
    say(
      `${j.name.padEnd(14)} zero ${next.zeroCount}, direction ${next.direction}, range ${next.minCount}-${next.maxCount}`
    );
    return next;
  });
  new JointMap(raw.joints as never, cfg.servo.countsPerRev); // validate before writing
  await writeFile(configFile, JSON.stringify(raw, null, 2) + '\n');
  say(`Updated ${configFile}.`);
}

// ---- poses ----
function checkInRange(map: JointMap, counts: number[]) {
  const bad = map.outOfRange(counts);
  if (bad.length)
    throw new Error(
      `That pose is outside the safe range: ${bad.join('; ')}. Move those joints a little further in and try again.`
    );
}

export async function calibratePark(cfg: ArmConfig) {
  const parkCounts = await withBus(cfg, async (bus, map) => {
    const counts = await teach(
      bus,
      map,
      'Move the arm to its park pose (clear of every printer), then press Enter.'
    );
    checkInRange(map, counts);
    return counts;
  });
  await writeJsonAtomic(
    path.join(cfg.paths.data, 'arm.json'),
    armCalibrationSchema.parse({ parkCounts })
  );
  say('Saved the park pose.');
}

export async function calibratePhotoPose(cfg: ArmConfig, printerId: string) {
  const photoCounts = await withBus(cfg, async (bus, map) => {
    const counts = await teach(
      bus,
      map,
      `Move the camera above printer ${printerId} so the whole plate is in view, then press Enter.`
    );
    checkInRange(map, counts);
    return counts;
  });
  await updatePrinterCalibration(cfg.paths.data, printerId, { photoCounts });
  say(`Saved the photo pose for ${printerId}. Next: npm run arm -- calibrate-plate ${printerId}`);
}

/** Touch the pusher tip on three plate points; fits the plate frame (z = 0 on the surface). */
export async function calibratePlateFrame(cfg: ArmConfig, printerId: string) {
  const model = await loadModel(cfg);
  const pts = await withBus(cfg, async (bus, map) => {
    const out: Vec3[] = [];
    for (const where of ['front-left', 'front-right', 'back-left'])
      out.push(
        model.fk(
          map.toRadians(
            await teach(
              bus,
              map,
              `Touch the pusher tip to the ${where} corner of the plate, 5 mm in from both edges. Then press Enter.`
            )
          )
        )
      );
    return out;
  });
  const [fl, fr, bl] = pts as [Vec3, Vec3, Vec3];
  say(
    `Touched ${Math.hypot(fr[0] - fl[0], fr[1] - fl[1], fr[2] - fl[2]).toFixed(1)} mm apart (x) and ${Math.hypot(bl[0] - fl[0], bl[1] - fl[1], bl[2] - fl[2]).toFixed(1)} mm (y); expect about ${cfg.vision.plateSizeMm[0] - 10}.`
  );
  // The touches were 5 mm in from the edges: move the origin to the true corner.
  const T = fitPlateFrame(fl, fr, bl);
  const shifted = T.map((row, r) =>
    r < 3 ? [row[0]!, row[1]!, row[2]!, row[3]! - 5 * row[0]! - 5 * row[1]!] : row
  );
  await updatePrinterCalibration(cfg.paths.data, printerId, { plateToArm: shifted });
  say(`Saved the plate frame for ${printerId}.`);
}

// ---- camera ----
/** Shows a camera frame on a local page; you click the four plate corners. */
export async function calibratePlate(cfg: ArmConfig, printerId: string, port = 8092) {
  const frame = await new FfmpegCamera(cfg.camera).snapshot();
  const png = encodePng(frame);
  const [W, D] = cfg.vision.plateSizeMm;
  const corners: [number, number][] = [
    [0, 0],
    [W, 0],
    [W, D],
    [0, D],
  ];
  const page = `<!doctype html><meta charset=utf-8><title>Plate corners</title>
<style>body{font:16px system-ui;margin:16px}img{max-width:100%;cursor:crosshair;display:block}#s{margin:8px 0}</style>
<p>Click the plate corners in this order: <b>front-left, front-right, back-right, back-left</b> (front = the printer's door side).</p>
<p id=s>0 of 4</p><img id=i src="/frame.png"><script>
const pts=[];const i=document.getElementById('i');const s=document.getElementById('s');
i.onclick=e=>{const r=i.getBoundingClientRect();pts.push([(e.clientX-r.left)*i.naturalWidth/r.width,(e.clientY-r.top)*i.naturalHeight/r.height]);
s.textContent=pts.length+' of 4';if(pts.length===4)fetch('/corners',{method:'POST',body:JSON.stringify(pts)}).then(r=>r.text()).then(t=>s.textContent=t)};
</script>`;
  await new Promise<void>((resolve) => {
    const server = http.createServer(async (req, res) => {
      if (req.url === '/frame.png')
        return res.writeHead(200, { 'content-type': 'image/png' }).end(png);
      if (req.method === 'POST' && req.url === '/corners') {
        let body = '';
        for await (const c of req) body += c;
        const px = z
          .array(z.tuple([z.number(), z.number()]))
          .length(4)
          .parse(JSON.parse(body));
        const H = fitHomography(px, corners);
        const err = Math.max(
          ...px.map((p, k) => Math.hypot(...applyH(H, p).map((v, i) => v - corners[k]![i]!)))
        );
        await updatePrinterCalibration(cfg.paths.data, printerId, { H });
        res.writeHead(200).end(`Saved (fit error ${err.toFixed(2)} mm). You can close this page.`);
        server.close();
        return resolve();
      }
      res.writeHead(200, { 'content-type': 'text/html' }).end(page);
    });
    server.listen(port, '127.0.0.1', () =>
      say(`Open http://127.0.0.1:${port}/ and click the four plate corners.`)
    );
  });
  say(
    `Saved the plate view for ${printerId}. Next (plate empty and clean): npm run arm -- capture-reference ${printerId}`
  );
}

export async function captureReference(cfg: ArmConfig, printerId: string) {
  const cal = await readJson(printerFile(cfg.paths.data, printerId), printerCalibrationSchema);
  if (!cal?.H) throw new Error(`Run calibrate-plate ${printerId} first.`);
  const top = warpToPlate(await new FfmpegCamera(cfg.camera).snapshot(), cal.H as Mat3, cfg.vision);
  const file = printerFile(cfg.paths.data, printerId, '-reference.png');
  await writeFile(file, encodePng(top));
  say(`Saved the empty-plate reference to ${file}${existsSync(file) ? '' : ' (?)'}.`);
}
