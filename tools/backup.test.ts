import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { backup } from './backup.ts';

let dir: string;
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('backup', () => {
  it('copies both databases consistently and every job file, and keeps the newest N', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'farm-backup-'));
    const data = path.join(dir, 'data');
    await mkdir(path.join(data, 'portal', 'jobs', 'j1'), { recursive: true });
    await mkdir(path.join(data, 'farm'), { recursive: true });
    const portal = new Database(path.join(data, 'portal', 'portal.sqlite'));
    portal.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('kept')");
    await writeFile(path.join(data, 'portal', 'jobs', 'j1', 'model.stl'), 'solid x');
    const farm = new Database(path.join(data, 'farm', 'farm.sqlite'));
    farm.exec('CREATE TABLE p (id TEXT)');
    farm.close();
    const to = path.join(dir, 'backups');
    await mkdir(path.join(to, 'not-a-backup'), { recursive: true });
    for (let i = 0; i < 4; i++) await backup(data, to, 3, new Date(Date.UTC(2026, 10, 20 + i)));
    portal.close();
    const kept = (await readdir(to)).sort();
    expect(kept).toHaveLength(4); // 3 backups + the folder that isn't a backup, untouched
    expect(kept).toContain('not-a-backup');
    const newest = path.join(to, kept.filter((k) => k !== 'not-a-backup').at(-1)!);
    const copy = new Database(path.join(newest, 'portal.sqlite'), { readonly: true });
    expect(copy.prepare('SELECT v FROM t').get()).toEqual({ v: 'kept' });
    copy.close();
    expect(await readFile(path.join(newest, 'jobs', 'j1', 'model.stl'), 'utf8')).toBe('solid x');
  });
});
