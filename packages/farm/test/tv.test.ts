import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PrinterRecord } from '@print-farm/shared';
import { startTv, tvSnapshot } from '../src/tv/server.ts';

const printer = (o: Partial<PrinterRecord> = {}): PrinterRecord => ({
  disabled: false,
  removable: false,
  id: 'p1',
  name: 'P1S 1',
  online: true,
  gcodeState: 'RUNNING',
  progressPct: 42,
  remainingMin: 30,
  bedTempC: 60,
  nozzleTempC: 220,
  errors: [],
  currentPlateId: 'plate-1',
  awaitingConfirm: false,
  plateClear: false,
  plateClearSetBy: 'demo:Alex Smith',
  plateClearSetAt: null,
  paused: false,
  armEnabled: true,
  ...o,
});

describe('TV dashboard', () => {
  it('shows job numbers only: no team codes, names or emails (safety invariant 7)', () => {
    const snap = tvSnapshot({
      printers: [printer()],
      arm: { online: true, state: 'IDLE', mode: 'active', agreementRate: 0.9 },
      queuedNumbers: [12, 13],
    });
    const text = JSON.stringify(snap);
    expect(text).not.toMatch(/Alex|Smith|demo:|@/);
    expect(snap.queue).toEqual({ count: 2, next: [12, 13] });
    expect(snap.activePrinter).toBe('p1');
    expect(Object.keys(snap.printers[0]!).sort()).toEqual([
      'bedTempC',
      'disabled',
      'id',
      'name',
      'online',
      'plate',
      'plateClear',
      'progressPct',
      'state',
    ]);
  });

  it('serves the page and camera frames, and pushes snapshots over the WebSocket', async () => {
    const frames = await mkdtemp(path.join(os.tmpdir(), 'tv-frames-'));
    await writeFile(path.join(frames, 'p1.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const app = await startTv({
      host: '127.0.0.1',
      port: 0,
      framesDir: frames,
      snapshot: () => tvSnapshot({ printers: [printer()], arm: null, queuedNumbers: [7] }),
    });
    try {
      const a = app.server.address();
      const base = `127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
      expect(await (await fetch(`http://${base}/tv`)).text()).toMatch(
        /Print Farm · DESN1000 Morphing Wing/
      );
      expect((await fetch(`http://${base}/frames/p1.png`)).headers.get('content-type')).toBe(
        'image/png'
      );
      expect((await fetch(`http://${base}/frames/p9.png`)).status).toBe(404);
      expect((await fetch(`http://${base}/frames/..%2Fsecret.png`)).status).toBe(404);
      const ws = new WebSocket(`ws://${base}/tv/ws`);
      const first = await new Promise<string>((resolve, reject) => {
        ws.onmessage = (e) => resolve(String(e.data));
        ws.onerror = () => reject(new Error('ws error'));
      });
      ws.close();
      expect(JSON.parse(first).queue).toEqual({ count: 1, next: [7] });
    } finally {
      await app.close();
      await rm(frames, { recursive: true, force: true });
    }
  });
});
