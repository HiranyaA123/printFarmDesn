// Nightly backup (BUILD_SPEC M5): consistent copies of the portal and farm databases
// (SQLite online backup, safe while running) and every job's files, into
// backups/<timestamp>/. Keeps the newest `--keep` backups (default 14).
//
//   npx tsx tools/backup.ts [--data ./data] [--to ./backups] [--keep 14]
// Schedule it nightly with Windows Task Scheduler (or cron on the mini PC): RUNBOOK.md.
import { cp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export interface BackupResult {
  dir: string;
  files: number;
  bytes: number;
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

export async function backup(
  dataDir: string,
  backupsDir: string,
  keep = 14,
  now = new Date()
): Promise<BackupResult> {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const dir = path.join(backupsDir, stamp);
  await mkdir(dir, { recursive: true });
  for (const [from, to] of [
    [path.join(dataDir, 'portal', 'portal.sqlite'), 'portal.sqlite'],
    [path.join(dataDir, 'farm', 'farm.sqlite'), 'farm.sqlite'],
  ] as const)
    if (existsSync(from)) {
      const db = new Database(from, { readonly: true, fileMustExist: true });
      try {
        await db.backup(path.join(dir, to)); // consistent even while the portal is writing
      } finally {
        db.close();
      }
    }
  const jobs = path.join(dataDir, 'portal', 'jobs');
  if (existsSync(jobs)) await cp(jobs, path.join(dir, 'jobs'), { recursive: true });
  // The arm's calibration (joint ranges, poses, plate views): hours of hands-on work.
  const arm = path.join(dataDir, 'arm');
  if (existsSync(arm)) await cp(arm, path.join(dir, 'arm'), { recursive: true });
  await writeFile(
    path.join(dir, 'BACKUP.txt'),
    `DESN1000 print farm backup ${now.toISOString()}\nRestore: RUNBOOK.md, "Restore from a backup".\n`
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
  return { dir, files, bytes, removed };
}

if (process.argv[1]?.endsWith('backup.ts')) {
  const arg = (name: string, fallback: string) => {
    const i = process.argv.indexOf(name);
    return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
  };
  const result = await backup(
    path.resolve(arg('--data', 'data')),
    path.resolve(arg('--to', 'backups')),
    Number(arg('--keep', '14'))
  );
  console.log(
    `Backup written to ${result.dir}: ${result.files} files, ${(result.bytes / 1048576).toFixed(1)} MB.${result.removed.length ? ` Removed old backups: ${result.removed.join(', ')}.` : ''}`
  );
}
