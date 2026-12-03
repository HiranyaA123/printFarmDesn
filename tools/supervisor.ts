// Runs the whole farm on the mini PC and keeps it running (npm start):
//   - starts the website, then the farm, then the arm (each only if its config exists);
//   - restarts any that stops, waiting 1 s, 2 s, 5 s ... up to 60 s between tries,
//     and resetting the wait once a service has stayed up for a minute;
//   - writes each one's output to runtime/logs/<name>.log (rotated at 10 MB);
//   - runs the backup every night (default 02:00) and keeps the newest 14;
//   - writes runtime/supervisor.json with each service's state, for checking.
// tools/install-service.ts makes this start when the mini PC boots.
//
//   npm start [-- --only portal,farm] [--without arm] [--fake-arm cleared1]
//             [--backup-at 02:00 | --no-backup]
import 'dotenv/config';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { parse } from 'yaml';
import { backupAll } from './backup.ts';

export interface ServiceDef {
  name: string;
  script: string;
  args: string[];
  needs: string[]; // config files that must exist
}

export const SERVICES: ServiceDef[] = [
  {
    name: 'portal',
    script: 'packages/portal/src/server/main.ts',
    args: [],
    needs: ['config/portal.yaml'],
  },
  {
    name: 'farm',
    script: 'packages/farm/src/cli/index.ts',
    args: ['run'],
    needs: ['config/farm.yaml'],
  },
  { name: 'arm', script: 'packages/arm/src/main.ts', args: [], needs: ['config/arm.json'] },
];

const DELAYS = [1, 2, 5, 10, 30, 60];
/** Seconds to wait before restart number `failures` (1-based); a long run resets it. */
export function restartDelay(failures: number): number {
  return DELAYS[Math.min(Math.max(failures, 1), DELAYS.length) - 1]!;
}

/** Milliseconds from `now` until the next local HH:MM. */
export function msUntil(hhmm: string, now = new Date()): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59)
    throw new Error(`Bad time "${hhmm}" (use HH:MM).`);
  const next = new Date(now);
  next.setHours(Number(m[1]), Number(m[2]), 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

const MAX_LOG = 10 * 1024 * 1024;

interface Running {
  def: ServiceDef;
  child: ChildProcess | null;
  failures: number;
  restarts: number;
  startedAt: number | null;
  lastExit: string | null;
  state: 'starting' | 'running' | 'waiting' | 'stopped';
}

export class Supervisor {
  readonly services: Running[];
  #stopping = false;
  #timers = new Set<NodeJS.Timeout>();

  constructor(
    defs: ServiceDef[],
    readonly opts: {
      root: string;
      logsDir: string;
      statusFile: string;
      quiet?: boolean;
      node?: string;
    }
  ) {
    this.services = defs.map((def) => ({
      def,
      child: null,
      failures: 0,
      restarts: 0,
      startedAt: null,
      lastExit: null,
      state: 'stopped',
    }));
    mkdirSync(opts.logsDir, { recursive: true });
  }

  log(line: string) {
    const stamped = `${new Date().toISOString()} ${line}`;
    if (!this.opts.quiet) console.log(stamped);
    this.#append('supervisor', stamped + '\n');
  }

  #append(name: string, text: string) {
    const file = path.join(this.opts.logsDir, `${name}.log`);
    try {
      if (existsSync(file) && statSync(file).size > MAX_LOG) renameSync(file, `${file}.1`);
    } catch {
      // another process may be rotating it; carry on
    }
    const s = createWriteStream(file, { flags: 'a' });
    s.end(text);
  }

  #status() {
    const now = Date.now();
    writeFileSync(
      this.opts.statusFile,
      JSON.stringify(
        {
          updatedAt: new Date().toISOString(),
          services: this.services.map((s) => ({
            name: s.def.name,
            state: s.state,
            pid: s.child?.pid ?? null,
            restarts: s.restarts,
            upSeconds:
              s.startedAt && s.state === 'running' ? Math.round((now - s.startedAt) / 1000) : 0,
            lastExit: s.lastExit,
          })),
        },
        null,
        2
      ) + '\n'
    );
  }

  start(s: Running) {
    if (this.#stopping) return;
    s.state = 'starting';
    const child = spawn(
      this.opts.node ?? process.execPath,
      ['--import', 'tsx', s.def.script, ...s.def.args],
      {
        cwd: this.opts.root,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }
    );
    s.child = child;
    s.startedAt = Date.now();
    s.state = 'running';
    this.log(`${s.def.name} started (pid ${child.pid})`);
    const forward = (chunk: Buffer) => {
      this.#append(s.def.name, chunk.toString());
      if (!this.opts.quiet)
        for (const line of chunk.toString().split(/\r?\n/))
          if (line) console.log(`[${s.def.name}] ${line}`);
    };
    child.stdout!.on('data', forward);
    child.stderr!.on('data', forward);
    child.on('error', (err) => this.log(`${s.def.name} could not start: ${err.message}`));
    child.on('exit', (code, signal) => {
      s.child = null;
      s.lastExit = `${new Date().toISOString()} code ${code ?? '-'}${signal ? ` signal ${signal}` : ''}`;
      if (this.#stopping) {
        s.state = 'stopped';
        this.#status();
        return;
      }
      const upFor = (Date.now() - (s.startedAt ?? Date.now())) / 1000;
      s.failures = upFor > 60 ? 1 : s.failures + 1;
      s.restarts++;
      const wait = restartDelay(s.failures);
      s.state = 'waiting';
      this.log(
        `${s.def.name} stopped (${s.lastExit}) after ${upFor.toFixed(0)} s; restarting in ${wait} s`
      );
      this.#status();
      const t = setTimeout(() => {
        this.#timers.delete(t);
        this.start(s);
      }, wait * 1000);
      this.#timers.add(t);
    });
    this.#status();
  }

  async startAll(waitFor?: (s: Running) => Promise<void>) {
    for (const s of this.services) {
      this.start(s);
      if (waitFor) await waitFor(s);
    }
  }

  schedule(hhmm: string, name: string, job: () => Promise<string>) {
    const arm = () => {
      const t = setTimeout(async () => {
        this.#timers.delete(t);
        try {
          this.log(`${name}: ${await job()}`);
        } catch (err) {
          this.log(`${name} FAILED: ${(err as Error).message}`);
        }
        arm();
      }, msUntil(hhmm));
      this.#timers.add(t);
    };
    arm();
  }

  async stop() {
    this.#stopping = true;
    for (const t of this.#timers) clearTimeout(t);
    // Arm first, then farm, then website (reverse start order).
    for (const s of [...this.services].reverse()) {
      const child = s.child;
      if (!child) continue;
      const exited = new Promise<void>((r) => child.once('exit', () => r()));
      child.kill('SIGINT');
      const t = setTimeout(() => child.kill('SIGKILL'), 5000);
      await exited;
      clearTimeout(t);
    }
    this.#status();
  }
}

function waitForPort(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tryOnce = () => {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => {
        sock.destroy();
        resolve(true);
      });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() > deadline) resolve(false);
        else setTimeout(tryOnce, 300);
      });
    };
    tryOnce();
  });
}

if (process.argv[1]?.endsWith('supervisor.ts')) {
  const { values } = parseArgs({
    options: {
      only: { type: 'string' },
      without: { type: 'string' },
      'fake-arm': { type: 'string' },
      'backup-at': { type: 'string', default: '02:00' },
      'no-backup': { type: 'boolean', default: false },
      'backup-mirror': { type: 'string' },
    },
  });
  const root = process.cwd();
  const pick = (list?: string) => (list ? list.split(',').map((s) => s.trim()) : null);
  const only = pick(values.only);
  const without = pick(values.without) ?? [];
  let defs = SERVICES.filter((d) => (!only || only.includes(d.name)) && !without.includes(d.name));
  if (values['fake-arm'])
    defs = [
      ...defs.filter((d) => d.name !== 'arm'),
      {
        name: 'arm',
        script: 'tools/fake-arm.ts',
        args: ['--scenario', values['fake-arm']],
        needs: [],
      },
    ];
  const missing = defs.filter((d) => d.needs.some((f) => !existsSync(path.join(root, f))));
  defs = defs.filter((d) => !missing.includes(d));
  const sup = new Supervisor(defs, {
    root,
    logsDir: path.join(root, 'runtime', 'logs'),
    statusFile: path.join(root, 'runtime', 'supervisor.json'),
  });
  for (const d of missing) sup.log(`${d.name} skipped: ${d.needs.join(', ')} not found`);
  if (!defs.length) {
    sup.log('Nothing to run.');
    process.exit(1);
  }
  let portalPort = 8080;
  try {
    portalPort = Number(
      parse(readFileSync(path.join(root, 'config', 'portal.yaml'), 'utf8'))?.port ?? 8080
    );
  } catch {
    // default
  }
  let bridgePort = 7071;
  try {
    bridgePort = Number(
      parse(readFileSync(path.join(root, 'config', 'farm.yaml'), 'utf8'))?.arm?.bridgePort ?? 7071
    );
  } catch {
    // default
  }
  // farm.yaml "backup:" (BUILD_SPEC 12.13); --backup-mirror overrides the mirror.
  const backupConfig = { keep: 14, mirror: null as string | null };
  try {
    const b = parse(readFileSync(path.join(root, 'config', 'farm.yaml'), 'utf8'))?.backup;
    if (typeof b?.keep === 'number' && b.keep >= 1) backupConfig.keep = Math.floor(b.keep);
    if (typeof b?.mirror === 'string' && b.mirror.trim()) backupConfig.mirror = b.mirror.trim();
  } catch {
    // defaults
  }
  if (values['backup-mirror']) backupConfig.mirror = values['backup-mirror'];
  if (backupConfig.mirror) backupConfig.mirror = path.resolve(root, backupConfig.mirror);
  await sup.startAll(async (s) => {
    // The farm talks to the website, and the arm connects to the farm: start each
    // once the one before it is answering.
    if (s.def.name === 'portal' && !(await waitForPort(portalPort, 60_000)))
      sup.log(`portal is not answering on port ${portalPort} yet; starting the rest anyway`);
    if (
      s.def.name === 'farm' &&
      defs.some((d) => d.name === 'arm') &&
      !(await waitForPort(bridgePort, 60_000))
    )
      sup.log(
        `farm's arm bridge is not answering on port ${bridgePort} yet; starting the arm anyway`
      );
  });
  if (!values['no-backup'])
    sup.schedule(values['backup-at']!, 'nightly backup', async () => {
      const r = await backupAll(
        path.join(root, 'data'),
        path.join(root, 'backups'),
        backupConfig.keep,
        backupConfig.mirror
      );
      if (!r.ok) throw new Error(r.message);
      return r.message;
    });
  sup.log(
    `running: ${defs.map((d) => d.name).join(', ')}${values['no-backup'] ? '' : `; backup daily at ${values['backup-at']}${backupConfig.mirror ? ` (copy to ${backupConfig.mirror})` : ' (no second copy: set backup.mirror in farm.yaml)'}`}. Ctrl+C stops everything.`
  );
  let stopping = false;
  const shutdown = async () => {
    if (stopping) process.exit(1);
    stopping = true;
    sup.log('stopping');
    await sup.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
