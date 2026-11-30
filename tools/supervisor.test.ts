import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { systemdUnit, windowsTaskXml } from './install-service.ts';
import { msUntil, restartDelay, Supervisor } from './supervisor.ts';

let dir = '';
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = '';
});

describe('supervisor', () => {
  it('backs off restarts up to a minute', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 50].map(restartDelay)).toEqual([1, 2, 5, 10, 30, 60, 60, 60]);
  });

  it('finds the next daily run time', () => {
    const now = new Date(2026, 11, 1, 1, 30, 0);
    expect(msUntil('02:00', now)).toBe(30 * 60_000);
    expect(msUntil('01:00', now)).toBe(23.5 * 3_600_000); // tomorrow
    expect(() => msUntil('25:00', now)).toThrow('Bad time');
  });

  it('restarts a service that crashes, logs it, and stops everything cleanly', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'supervisor-'));
    const crash = path.join(dir, 'crash.ts');
    const steady = path.join(dir, 'steady.ts');
    await writeFile(crash, "console.log('crash up'); setTimeout(() => process.exit(3), 100);\n");
    await writeFile(steady, "console.log('steady up'); setInterval(() => {}, 1000);\n");
    const sup = new Supervisor(
      [
        { name: 'crash', script: crash, args: [], needs: [] },
        { name: 'steady', script: steady, args: [], needs: [] },
      ],
      {
        root: path.join(import.meta.dirname, '..'), // so "--import tsx" resolves
        logsDir: path.join(dir, 'logs'),
        statusFile: path.join(dir, 'status.json'),
        quiet: true,
      }
    );
    await sup.startAll();
    await new Promise((r) => setTimeout(r, 3500)); // crash at ~0.1 s, restart after 1 s, crash again...
    const crashed = sup.services.find((s) => s.def.name === 'crash')!;
    expect(crashed.restarts).toBeGreaterThanOrEqual(1);
    expect(crashed.lastExit).toContain('code 3');
    const status = JSON.parse(await readFile(path.join(dir, 'status.json'), 'utf8'));
    expect(status.services.find((s: { name: string }) => s.name === 'steady').state).toBe(
      'running'
    );
    await sup.stop();
    expect(sup.services.every((s) => s.child === null)).toBe(true);
    const log = await readFile(path.join(dir, 'logs', 'supervisor.log'), 'utf8');
    expect(log).toMatch(/crash stopped \(.*code 3\) after \d+ s; restarting in 1 s/);
    expect(await readFile(path.join(dir, 'logs', 'crash.log'), 'utf8')).toContain('crash up');
  }, 15_000);
});

describe('boot-time install', () => {
  it('Windows task: at boot, restarts on failure, no time limit, escaped paths', () => {
    const xml = windowsTaskXml('C:\\farm & co', 'C:\\Program Files\\nodejs\\node.exe', 'lab');
    expect(xml).toContain('<BootTrigger>');
    expect(xml).toContain('<RestartOnFailure><Interval>PT1M</Interval>');
    expect(xml).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>');
    expect(xml).toContain('<WorkingDirectory>C:\\farm &amp; co</WorkingDirectory>');
    expect(xml).toContain('<Arguments>--import tsx tools/supervisor.ts</Arguments>');
  });

  it('systemd unit: always restarts, stops with SIGINT', () => {
    const unit = systemdUnit('/opt/print-farm', '/usr/bin/node', 'farm');
    expect(unit).toContain('Restart=always');
    expect(unit).toContain('KillSignal=SIGINT');
    expect(unit).toContain('ExecStart=/usr/bin/node --import tsx tools/supervisor.ts');
    expect(unit).toContain('WorkingDirectory=/opt/print-farm');
  });
});
