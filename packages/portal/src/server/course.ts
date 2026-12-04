// Course settings, the fair queue's "ready by" estimate, team usage and the practice
// team (BUILD_SPEC 12.15). Demos change the settings on the Settings page.
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import {
  CLEAR_MINUTES,
  courseSettingsSchema,
  defaultCourseSettings,
  fairOrder,
  farmPrinterFreeIn,
  forecastQueue,
  jobMinutes,
  nextDeadline,
  PRACTICE_TEAM,
  type CourseSettings,
  type PrinterRecord,
} from '@print-farm/shared';
import {
  farmStatus,
  jobFiles,
  jobHistory,
  jobs,
  sessions,
  settings,
  teams,
  type JobRow,
  type PortalDb,
} from './db.ts';
import { logActivity } from './jobs.ts';
import type { JobStorage } from './files.ts';

const COURSE_KEY = 'course';

/** The stored settings; anything missing or unreadable falls back to the defaults. */
export function getCourse(db: PortalDb): CourseSettings {
  const row = db.select().from(settings).where(eq(settings.key, COURSE_KEY)).get();
  if (!row) return defaultCourseSettings();
  const parsed = courseSettingsSchema.safeParse(row.value);
  return parsed.success ? parsed.data : defaultCourseSettings();
}

export function saveCourse(db: PortalDb, value: CourseSettings, by: string, now: Date) {
  const at = now.toISOString();
  db.insert(settings)
    .values({ key: COURSE_KEY, value, updatedAt: at, updatedBy: by })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: at, updatedBy: by } })
    .run();
  logActivity(db, now, by, 'settings.saved', COURSE_KEY, {
    deadlines: value.deadlines.length,
    tips: value.tips.length,
  });
  return getCourse(db);
}

/** Prints that are on a printer, or about to be. */
const ON_PRINTER = ['dispatching', 'printing', 'cooling', 'clearing', 'needs_demo'] as const;
/** A farm report older than this is too old to estimate from. */
export const FORECAST_STALE_MS = 5 * 60_000;

const chosenSeconds = (j: JobRow) => {
  const r = j.checkReport;
  const id = j.chosenCandidateId ?? r?.chosenId;
  return r?.candidates.find((c) => c.id === id)?.printSeconds;
};

/** Queued jobs in the order the farm prints them: teams take turns. Practice prints never print. */
export function printQueue(db: PortalDb): JobRow[] {
  return fairOrder(
    db
      .select()
      .from(jobs)
      .where(and(eq(jobs.state, 'queued'), ne(jobs.teamId, PRACTICE_TEAM)))
      .all()
  );
}

export interface QueueForecast {
  /** Per job: place in the queue (queued jobs only) and the estimated ready time. */
  jobs: Map<string, { position: number | null; readyAt: string | null }>;
  queued: number;
  printingMinutes: number;
  printers: number;
  /** When the last queued print should be ready; null = no estimate. */
  endsAt: string | null;
}

function latestPrinters(db: PortalDb, now: Date): PrinterRecord[] | null {
  const row = db.select().from(farmStatus).where(eq(farmStatus.id, 1)).get();
  if (!row || now.getTime() - Date.parse(row.updatedAt) > FORECAST_STALE_MS) return null;
  const printers = (row.snapshot as { printers?: PrinterRecord[] }).printers;
  return Array.isArray(printers) ? printers : null;
}

export function queueForecast(db: PortalDb, now: Date): QueueForecast {
  const queue = printQueue(db);
  const records = latestPrinters(db, now) ?? [];
  const usable = records.filter((p) => p.online && !p.disabled && !p.paused);
  const minutes = queue.map((j) => ({ id: j.id, minutes: jobMinutes(chosenSeconds(j), j.copies) }));
  const forecast = forecastQueue(
    minutes,
    usable.map((p) => ({ freeInMin: farmPrinterFreeIn(p) })),
    now
  );
  const out = new Map<string, { position: number | null; readyAt: string | null }>();
  // The place in the queue is known even when no printer is reporting; the time isn't.
  queue.forEach((j, i) =>
    out.set(j.id, { position: i + 1, readyAt: forecast.get(j.id)?.readyAt ?? null })
  );
  // Prints already on a printer: ready when that printer's plate is done and cleared.
  const onPrinter = db
    .select()
    .from(jobs)
    .where(inArray(jobs.state, [...ON_PRINTER]))
    .all();
  for (const j of onPrinter) {
    const p = records.find((r) => r.id === j.printerId && r.online);
    const mins = p ? farmPrinterFreeIn(p) : records.length ? CLEAR_MINUTES : null;
    out.set(j.id, {
      position: null,
      readyAt: mins === null ? null : new Date(now.getTime() + mins * 60_000).toISOString(),
    });
  }
  const last = queue.at(-1);
  return {
    jobs: out,
    queued: queue.length,
    printingMinutes: Math.round(minutes.reduce((s, m) => s + m.minutes, 0)),
    printers: usable.length,
    endsAt: last ? (forecast.get(last.id)?.readyAt ?? null) : null,
  };
}

// ---------- usage ----------

export interface TeamUsage {
  teamId: string;
  pinSet: boolean;
  uploads: number;
  inProgress: number;
  done: number;
  parts: number;
  failed: number;
  rejected: number;
  needsChanges: number;
  cancelled: number;
  plasticG: number;
  printHours: number;
}

const DONE = new Set(['ready', 'collected']);
const ENDED = new Set(['ready', 'collected', 'failed', 'rejected', 'needs_changes', 'cancelled']);

/** Every team's prints, parts and plastic. Finished prints count once; practice is left out. */
export function teamUsage(db: PortalDb, teamIds: string[]): TeamUsage[] {
  const rows = db.select().from(jobs).where(ne(jobs.teamId, PRACTICE_TEAM)).all();
  const pins = new Map(
    db
      .select({ id: teams.id, pinSetAt: teams.pinSetAt })
      .from(teams)
      .all()
      .map((t) => [t.id, !!t.pinSetAt])
  );
  return teamIds.map((teamId) => {
    const mine = rows.filter((j) => j.teamId === teamId);
    const done = mine.filter((j) => DONE.has(j.state));
    const chosen = (j: JobRow) => {
      const r = j.checkReport;
      const id = j.chosenCandidateId ?? r?.chosenId;
      return r?.candidates.find((c) => c.id === id);
    };
    const count = (state: string) => mine.filter((j) => j.state === state).length;
    return {
      teamId,
      pinSet: pins.get(teamId) ?? false,
      uploads: mine.length,
      inProgress: mine.filter((j) => !ENDED.has(j.state)).length,
      done: done.length,
      parts: done.reduce((s, j) => s + j.copies, 0),
      failed: count('failed'),
      rejected: count('rejected'),
      needsChanges: count('needs_changes'),
      cancelled: count('cancelled'),
      plasticG: Math.round(done.reduce((s, j) => s + (chosen(j)?.filamentG ?? 0) * j.copies, 0)),
      printHours:
        Math.round(
          done.reduce((s, j) => s + ((chosen(j)?.printSeconds ?? 0) * j.copies) / 3600, 0) * 10
        ) / 10,
    };
  });
}

const CSV_COLUMNS: Array<[keyof TeamUsage, string]> = [
  ['teamId', 'Team'],
  ['pinSet', 'PIN set'],
  ['uploads', 'Uploads'],
  ['inProgress', 'In progress'],
  ['done', 'Prints done'],
  ['parts', 'Parts done'],
  ['failed', 'Failed'],
  ['rejected', 'Rejected'],
  ['needsChanges', 'Needs changes'],
  ['cancelled', 'Cancelled'],
  ['plasticG', 'Plastic (g)'],
  ['printHours', 'Print hours'],
];

/** CSV for the course coordinators. Cells are quoted, and a leading = + - @ is defused. */
export function usageCsv(rows: TeamUsage[]): string {
  const cell = (v: unknown) => {
    let s = typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v);
    if (/^[=+\-@]/.test(s)) s = `'${s}`;
    return `"${s.replaceAll('"', '""')}"`;
  };
  return [
    CSV_COLUMNS.map(([, h]) => cell(h)).join(','),
    ...rows.map((r) => CSV_COLUMNS.map(([k]) => cell(r[k])).join(',')),
  ].join('\r\n');
}

// ---------- shelf ----------

/** When each ready job reached the shelf (its last move into "ready"). */
export function readySince(db: PortalDb, ids: string[]): Map<string, string> {
  if (!ids.length) return new Map();
  const rows = db
    .select({ jobId: jobHistory.jobId, at: sql<string>`max(${jobHistory.at})` })
    .from(jobHistory)
    .where(and(inArray(jobHistory.jobId, ids), eq(jobHistory.state, 'ready')))
    .groupBy(jobHistory.jobId)
    .all();
  return new Map(rows.map((r) => [r.jobId, r.at]));
}

/** Ready jobs that have waited longer than the collection window. */
export function overdueJobs(db: PortalDb, course: CourseSettings, now: Date) {
  const ready = db.select().from(jobs).where(eq(jobs.state, 'ready')).all();
  const since = readySince(
    db,
    ready.map((j) => j.id)
  );
  const limit = course.collection.windowHours * 3_600_000;
  return ready
    .map((j) => ({ job: j, readyAt: since.get(j.id) ?? j.updatedAt }))
    .filter((r) => now.getTime() - Date.parse(r.readyAt) > limit);
}

// ---------- practice team ----------

/** Clear the practice team: its PIN, sessions, prints and their files. Real teams are untouched. */
export async function resetPractice(
  db: PortalDb,
  storage: JobStorage,
  by: string,
  now: Date
): Promise<number> {
  const ids = db
    .select({ id: jobs.id })
    .from(jobs)
    .where(eq(jobs.teamId, PRACTICE_TEAM))
    .all()
    .map((j) => j.id);
  db.$client.transaction(() => {
    if (ids.length) {
      db.delete(jobFiles).where(inArray(jobFiles.jobId, ids)).run();
      db.delete(jobHistory).where(inArray(jobHistory.jobId, ids)).run();
      // A real job resubmitted from a practice one can't exist (teams only resubmit their own).
      db.delete(jobs).where(inArray(jobs.id, ids)).run();
    }
    db.delete(sessions).where(eq(sessions.teamId, PRACTICE_TEAM)).run();
    db.update(teams)
      .set({ pinHash: null, pinSetAt: null, updatesSeenAt: null })
      .where(eq(teams.id, PRACTICE_TEAM))
      .run();
    logActivity(db, now, by, 'practice.reset', PRACTICE_TEAM, { prints: ids.length });
  })();
  for (const id of ids) await storage.removeJob(id);
  return ids.length;
}

// ---------- what a team sees about one of its prints ----------

/**
 * Extra facts for the team's job views: place in the queue and a "ready by about"
 * estimate, the first deadline it may miss, and where and by when to collect it.
 * Built once per request, then applied to each job.
 */
export function teamJobExtras(db: PortalDb, list: JobRow[], now: Date) {
  const course = getCourse(db);
  const live = (j: JobRow) =>
    j.state === 'queued' || (ON_PRINTER as readonly string[]).includes(j.state);
  const forecast = list.some(live) ? queueForecast(db, now) : null;
  const since = readySince(
    db,
    list.filter((j) => j.state === 'ready').map((j) => j.id)
  );
  const upcoming = course.deadlines
    .filter((d) => Date.parse(d.dueAt) > now.getTime())
    .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
  return (j: JobRow) => {
    const practice = j.teamId === PRACTICE_TEAM;
    const f = !practice && live(j) ? (forecast?.jobs.get(j.id) ?? null) : null;
    const readyAt = f?.readyAt ?? null;
    const lateFor = readyAt
      ? (upcoming.find((d) => Date.parse(readyAt) > Date.parse(d.dueAt)) ?? null)
      : null;
    let collection = null;
    if (j.state === 'ready') {
      const at = since.get(j.id) ?? j.updatedAt;
      const by = new Date(Date.parse(at) + course.collection.windowHours * 3_600_000);
      collection = {
        location: course.collection.location,
        note: course.collection.note,
        readyAt: at,
        collectBy: by.toISOString(),
        overdue: now.getTime() > by.getTime(),
      };
    }
    return {
      practice,
      queue: f ? { position: f.position, readyAt, lateFor } : null,
      collection,
    };
  };
}
export type TeamJobExtras = ReturnType<ReturnType<typeof teamJobExtras>>;

/** For demos: how the queue stands against the coming deadlines. */
export function deadlineOutlook(db: PortalDb, now: Date) {
  const course = getCourse(db);
  const f = queueForecast(db, now);
  const next = nextDeadline(course.deadlines, now);
  const upcoming = course.deadlines
    .filter((d) => Date.parse(d.dueAt) > now.getTime())
    .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))
    .slice(0, 3)
    .map((d) => ({
      ...d,
      lateJobs: [...f.jobs.values()].filter(
        (j) => j.readyAt && Date.parse(j.readyAt) > Date.parse(d.dueAt)
      ).length,
    }));
  return {
    queued: f.queued,
    printingMinutes: f.printingMinutes,
    printers: f.printers,
    endsAt: f.endsAt,
    next,
    deadlines: upcoming,
  };
}
