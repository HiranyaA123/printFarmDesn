// Nightly backup (BUILD_SPEC M5, 12.13).
//
// Layout of a backup folder (the local one, and the optional mirror on another disk):
//   jobs/            every job's files. Only new or changed files are copied each night,
//                    and nothing is ever deleted here, so models are stored once.
//   <timestamp>/     portal.sqlite and farm.sqlite (SQLite online backup, consistent while
//                    running), the arm's calibration, and BACKUP.txt. The newest `keep`
//                    are kept. Older backups made before 12.13 also had a jobs/ inside.
// The mirror is meant for another disk, a network share or a synced cloud folder. Its
// databases have the printer access codes blanked: anyone who can read it must not be
// able to drive the printers (re-enter the codes after restoring from the mirror).
//
//   npx tsx tools/backup.ts [--data ./data] [--to ./backups] [--keep 14] [--mirror E:\farm-backups]
// `npm start` runs it every night: RUNBOOK.md, "Backups".
import { copyFile, cp, mkdir, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export interface SyncResult {
  files: number;
  bytes: number;
  copied: number;
  copiedBytes: number;
}

export interface BackupResult {
  /** The dated folder with the databases. */
  dir: string;
  /** Size of the dated folder. */
  files: number;
  bytes: number;
  /** The shared jobs/ folder: how much it holds, and what was copied this time. */
  jobs: SyncResult;
  removed: string[];
}

async function sizeOf(dir: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true }))
    if (e.isFile()) {
      files++;
      bytes += (await stat(path.join(e.parentPath, e.name))).size;
    }
  return { files, bytes };
}

/**
 * Copy the files under `from` that are missing or changed under `to`. Nothing is deleted.
 * "Changed" = different size or modified time (2 s tolerance: FAT USB drives round times).
 */
export async function syncDir(from: string, to: string): Promise<SyncResult> {
  const r: SyncResult = { files: 0, bytes: 0, copied: 0, copiedBytes: 0 };
  if (!existsSync(from)) return r;
  for (const e of await readdir(from, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const src = path.join(e.parentPath, e.name);
    const dest = path.join(to, path.relative(from, src));
    const s = await stat(src);
    r.files++;
    r.bytes += s.size;
    const d = await stat(dest).catch(() => null);
    if (d && d.size === s.size && Math.abs(d.mtimeMs - s.mtimeMs) <= 2000) continue;
    await mkdir(path.dirname(dest), { recursive: true });
    await copyFile(src, dest);
    await utimes(dest, s.atime, s.mtime);
    r.copied++;
    r.copiedBytes += s.size;
  }
  return r;
}

/** Blank printer access codes (and any not-yet-scrubbed add-printer command) in a copy. */
function scrubSecrets(file: string, kind: 'portal' | 'farm') {
  const db = new Database(file);
  try {
    const has = (t: string) =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    if (kind === 'farm' && has('added_printers'))
      db.exec("UPDATE added_printers SET access_code = ''");
    if (kind === 'portal' && has('commands'))
      db.exec("UPDATE commands SET payload = NULL WHERE type = 'add_printer'");
    db.exec('VACUUM'); // so the old values don't linger in free pages
  } finally {
    db.close();
  }
}

export async function backup(
  dataDir: string,
  backupsDir: string,
  keep = 14,
  now = new Date(),
  opts: { secrets?: boolean } = {}
): Promise<BackupResult> {
  const keepSecrets = opts.secrets ?? true;
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const dir = path.join(backupsDir, stamp);
  await mkdir(dir, { recursive: true });
  for (const [from, to, kind] of [
    [path.join(dataDir, 'portal', 'portal.sqlite'), 'portal.sqlite', 'portal'],
    [path.join(dataDir, 'farm', 'farm.sqlite'), 'farm.sqlite', 'farm'],
  ] as const)
    if (existsSync(from)) {
      const db = new Database(from, { readonly: true, fileMustExist: true });
      try {
        await db.backup(path.join(dir, to)); // consistent even while the portal is writing
      } finally {
        db.close();
      }
      if (!keepSecrets) scrubSecrets(path.join(dir, to), kind);
    }
  // The arm's calibration (joint ranges, poses, plate views): hours of hands-on work.
  const arm = path.join(dataDir, 'arm');
  if (existsSync(arm)) await cp(arm, path.join(dir, 'arm'), { recursive: true });
  const jobs = await syncDir(path.join(dataDir, 'portal', 'jobs'), path.join(backupsDir, 'jobs'));
  await writeFile(
    path.join(dir, 'BACKUP.txt'),
    `DESN1000 print farm backup ${now.toISOString()}\n` +
      `Job files are in ../jobs (shared by all backups in this folder).\n` +
      (keepSecrets ? '' : 'Printer access codes were blanked in this copy.\n') +
      `Restore: RUNBOOK.md, "Restore from a backup".\n`
  );
  const { files, bytes } = await sizeOf(dir);
  // Retention: oldest backups go first; never touch anything that isn't a backup folder.
  const all = (await readdir(backupsDir, { withFileTypes: true }))
    .filter(
      (e) =>
        e.isDirectory() &&
        /^\d{4}-\d{2}-\d{2}T/.test(e.name) &&
        existsSync(path.join(backupsDir, e.name, 'BACKUP.txt'))
    )
    .map((e) => e.name)
    .sort();
  const removed = all.slice(0, Math.max(0, all.length - keep));
  for (const name of removed)
    await rm(path.join(backupsDir, name), { recursive: true, force: true });
  return { dir, files, bytes, jobs, removed };
}

const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;
export const describeBackup = (r: BackupResult) =>
  `${r.dir}: databases ${mb(r.bytes)}; job files ${r.jobs.copied} new (${mb(r.jobs.copiedBytes)}) of ${r.jobs.files} (${mb(r.jobs.bytes)})` +
  (r.removed.length ? `; removed ${r.removed.join(', ')}` : '');

/** Where the website reads the last result, to warn demos (BUILD_SPEC 12.13). */
export const backupStatusFile = (dataDir: string) =>
  path.join(dataDir, 'portal', 'backup-status.json');
export interface BackupStatus {
  at: string;
  ok: boolean;
  mirror: boolean;
  message: string;
}

async function attempt(
  dataDir: string,
  backupsDir: string,
  keep: number,
  mirror: string | null,
  now: Date
): Promise<{ ok: boolean; message: string }> {
  const local = await backup(dataDir, backupsDir, keep, now);
  if (!mirror) return { ok: true, message: describeBackup(local) };
  try {
    if (!existsSync(path.parse(path.resolve(mirror)).root))
      throw new Error('the drive is not connected');
    const m = await backup(dataDir, mirror, keep, now, { secrets: false });
    return { ok: true, message: `${describeBackup(local)}\nmirror ${describeBackup(m)}` };
  } catch (error) {
    return {
      ok: false,
      message: `the copy to ${mirror} failed (${(error as Error).message}); the backup on this computer worked`,
    };
  }
}

/**
 * The local backup, then the mirror; a missing mirror drive never stops the local one.
 * The result is saved for the website, which warns demos when a backup failed or is late.
 */
export async function backupAll(
  dataDir: string,
  backupsDir: string,
  keep: number,
  mirror: string | null,
  now = new Date()
): Promise<{ ok: boolean; message: string }> {
  const result = await attempt(dataDir, backupsDir, keep, mirror, now).catch((error: Error) => ({
    ok: false,
    message: `the backup on this computer failed (${error.message})`,
  }));
  const status: BackupStatus = { at: now.toISOString(), mirror: !!mirror, ...result };
  if (existsSync(path.join(dataDir, 'portal')))
    await writeFile(backupStatusFile(dataDir), JSON.stringify(status, null, 2));
  return result;
}

if (process.argv[1]?.endsWith('backup.ts')) {
  const arg = (name: string, fallback: string) => {
    const i = process.argv.indexOf(name);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
  };
  const mirror = arg('--mirror', '');
  const r = await backupAll(
    path.resolve(arg('--data', 'data')),
    path.resolve(arg('--to', 'backups')),
    Number(arg('--keep', '14')),
    mirror ? path.resolve(mirror) : null
  );
  console.log(r.message);
  if (!r.ok) process.exitCode = 1;
}
