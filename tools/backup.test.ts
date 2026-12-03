import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { backup, backupAll, backupStatusFile, syncDir } from './backup.ts';

let dir: string;
let data: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'farm-backup-'));
  data = path.join(dir, 'data');
  await mkdir(path.join(data, 'portal', 'jobs', 'j1'), { recursive: true });
  await mkdir(path.join(data, 'farm'), { recursive: true });
  const portal = new Database(path.join(data, 'portal', 'portal.sqlite'));
  portal.exec(`CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('kept');
    CREATE TABLE commands (id TEXT, type TEXT, payload TEXT);
    INSERT INTO commands VALUES ('c1', 'add_printer', '{"accessCode":"sekret12"}')`);
  portal.close();
  await writeFile(path.join(data, 'portal', 'jobs', 'j1', 'model.stl'), 'solid x');
  const farm = new Database(path.join(data, 'farm', 'farm.sqlite'));
  farm.exec(`CREATE TABLE added_printers (id TEXT, access_code TEXT NOT NULL);
    INSERT INTO added_printers VALUES ('p4', 'sekret12')`);
  farm.close();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
const day = (n: number) => new Date(Date.UTC(2026, 10, 20 + n));

describe('backup', () => {
  it('copies both databases consistently, stores job files once, and keeps the newest N', async () => {
    const to = path.join(dir, 'backups');
    await mkdir(path.join(to, 'not-a-backup'), { recursive: true });
    const runs = [];
    for (let i = 0; i < 4; i++) runs.push(await backup(data, to, 3, day(i)));
    expect(runs[0]!.jobs).toMatchObject({ files: 1, copied: 1 });
    expect(runs[3]!.jobs).toMatchObject({ files: 1, copied: 0 }); // unchanged: not copied again
    const kept = (await readdir(to)).sort();
    expect(kept).toHaveLength(5); // 3 backups + jobs/ + the folder that isn't a backup, untouched
    expect(kept).toContain('not-a-backup');
    expect(kept).toContain('jobs');
    const newest = path.join(to, kept.filter((k) => /^\d{4}-/.test(k)).at(-1)!);
    const copy = new Database(path.join(newest, 'portal.sqlite'), { readonly: true });
    expect(copy.prepare('SELECT v FROM t').get()).toEqual({ v: 'kept' });
    copy.close();
    expect(await readdir(newest)).not.toContain('jobs'); // job files live in the shared folder
    expect(await readFile(path.join(to, 'jobs', 'j1', 'model.stl'), 'utf8')).toBe('solid x');
    // The local copy keeps the access codes, so a restore needs nothing re-entered.
    const farm = new Database(path.join(newest, 'farm.sqlite'), { readonly: true });
    expect(farm.prepare('SELECT access_code FROM added_printers').get()).toEqual({
      access_code: 'sekret12',
    });
    farm.close();
  });

  it('copies only new or changed files and never deletes from the shared folder', async () => {
    const from = path.join(data, 'portal', 'jobs');
    const to = path.join(dir, 'mirror-jobs');
    expect(await syncDir(from, to)).toMatchObject({ files: 1, copied: 1 });
    expect(await syncDir(from, to)).toMatchObject({ files: 1, copied: 0 });
    await mkdir(path.join(from, 'j2'));
    await writeFile(path.join(from, 'j2', 'model.stl'), 'solid yy');
    await writeFile(path.join(from, 'j1', 'model.stl'), 'solid changed');
    expect(await syncDir(from, to)).toMatchObject({ files: 2, copied: 2 });
    expect(await readFile(path.join(to, 'j1', 'model.stl'), 'utf8')).toBe('solid changed');
    await rm(path.join(from, 'j2'), { recursive: true });
    await syncDir(from, to);
    expect((await stat(path.join(to, 'j2', 'model.stl'))).size).toBe(8); // still there
    expect(await syncDir(path.join(dir, 'nothing-here'), to)).toMatchObject({ files: 0 });
  });

  it('mirrors to a second folder without printer access codes, and records the result', async () => {
    const mirror = path.join(dir, 'second-disk');
    const r = await backupAll(data, path.join(dir, 'backups'), 14, mirror, day(0));
    expect(r.ok).toBe(true);
    const [stamp] = (await readdir(mirror)).filter((k) => /^\d{4}-/.test(k));
    const farm = new Database(path.join(mirror, stamp!, 'farm.sqlite'), { readonly: true });
    expect(farm.prepare('SELECT access_code FROM added_printers').get()).toEqual({
      access_code: '',
    });
    farm.close();
    const portal = new Database(path.join(mirror, stamp!, 'portal.sqlite'), { readonly: true });
    expect(portal.prepare('SELECT payload FROM commands').get()).toEqual({ payload: null });
    portal.close();
    for (const f of ['farm.sqlite', 'portal.sqlite'])
      expect((await readFile(path.join(mirror, stamp!, f))).includes('sekret12')).toBe(false);
    expect(await readFile(path.join(mirror, 'jobs', 'j1', 'model.stl'), 'utf8')).toBe('solid x');
    expect(JSON.parse(await readFile(backupStatusFile(data), 'utf8'))).toMatchObject({
      ok: true,
      mirror: true,
    });
  });

  it('a mirror that cannot be written still leaves the local backup, and says so', async () => {
    const blocked = path.join(dir, 'a-file');
    await writeFile(blocked, 'not a folder');
    const r = await backupAll(data, path.join(dir, 'backups'), 14, blocked, day(0));
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/the backup on this computer worked/);
    expect((await readdir(path.join(dir, 'backups'))).some((k) => /^\d{4}-/.test(k))).toBe(true);
    expect(JSON.parse(await readFile(backupStatusFile(data), 'utf8'))).toMatchObject({
      ok: false,
    });
  });
});
