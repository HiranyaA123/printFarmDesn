// Job operations shared by the team, demo and farm routes. Every state change goes
// through the shared state machine, writes history and the activity log, and is
// done inside one SQLite transaction.
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm';
import {
  canTransition,
  transition,
  type JobEvent,
  type JobState,
  type OrientationChoice,
  type PrintSettings,
} from '@print-farm/shared';
import type { Logger } from '@print-farm/shared';
import { activity, jobFiles, jobHistory, jobs, type JobRow, type PortalDb } from './db.ts';

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function logActivity(
  db: PortalDb,
  now: Date,
  actor: string,
  action: string,
  target: string,
  detail: Record<string, unknown> = {}
) {
  db.insert(activity).values({ at: now.toISOString(), actor, action, target, detail }).run();
}

/** Who did something, as shown to teams: demos stay anonymous to students. */
export const publicActor = (by: string) =>
  by.startsWith('demo:') ? 'demo' : by.startsWith('arm:') ? 'arm' : by;

/** What a team sees in its updates feed when one of its jobs reaches these states.
 *  Teams are told on the website when they sign in; there are no emails (BUILD_SPEC 12.3). */
export const TEAM_UPDATES: Partial<Record<JobState, string>> = {
  awaiting_approval: 'passed the checks and is waiting for a demo',
  needs_changes: 'needs changes before it can be printed',
  rejected: 'was not approved',
  queued: 'was approved and is waiting for a printer',
  printing: 'started printing',
  ready: 'is ready to collect',
  failed: 'failed to print',
  cancelled: 'was cancelled',
};
const UPDATE_STATES = Object.keys(TEAM_UPDATES) as JobState[];

/** The team's recent job updates, newest first; "unseen" ones came after its last visit. */
export function teamUpdates(db: PortalDb, teamId: string, seenAt: string | null, limit = 30) {
  return db
    .select({
      id: jobHistory.id,
      jobId: jobs.id,
      number: jobs.number,
      title: jobs.title,
      state: jobHistory.state,
      at: jobHistory.at,
      by: jobHistory.by,
      event: jobHistory.event,
      reason: jobHistory.reason,
    })
    .from(jobHistory)
    .innerJoin(jobs, eq(jobs.id, jobHistory.jobId))
    .where(
      and(
        eq(jobs.teamId, teamId),
        or(inArray(jobHistory.state, UPDATE_STATES), eq(jobHistory.event, 'recheck'))
      )
    )
    .orderBy(desc(jobHistory.id))
    .limit(limit)
    .all()
    .map((u) => ({
      id: u.id,
      jobId: u.jobId,
      number: u.number,
      title: u.title,
      state: u.state,
      at: u.at,
      message:
        u.event === 'recheck'
          ? `A demo changed the print settings of #${u.number} "${u.title}"; it is being checked again.`
          : `Print #${u.number} "${u.title}" ${TEAM_UPDATES[u.state]}.`,
      // Demo names stay with demos; a rejection or failure reason, or what a demo changed, is shown.
      reason:
        u.state === 'rejected' || u.state === 'failed' || u.event === 'recheck' ? u.reason : null,
      byTeam: u.by.startsWith('team:'),
      unseen: !seenAt || u.at > seenAt,
    }));
}

export interface JobDeps {
  db: PortalDb;
  now: () => Date;
  log: Logger;
  publicBaseUrl: string;
}

export function getJob(db: PortalDb, id: string): JobRow {
  const job = db.select().from(jobs).where(eq(jobs.id, id)).get();
  if (!job) throw new HttpError(404, 'Job not found.');
  return job;
}

export function createJob(
  deps: JobDeps,
  input: {
    teamId: string;
    title: string;
    studentNote: string;
    previousJobId: string | null;
    printSettings: PrintSettings;
    orientation?: OrientationChoice | null;
    copies?: number;
    files: Array<{ kind: 'stl' | 'view'; name: string; size: number }>;
  },
  id = randomUUID()
): JobRow {
  const { db } = deps;
  const at = deps.now().toISOString();
  return db.$client.transaction(() => {
    const number =
      (db
        .select({ n: sql<number>`coalesce(max(${jobs.number}), 0)` })
        .from(jobs)
        .get()?.n ?? 0) + 1;
    db.insert(jobs)
      .values({
        id,
        number,
        teamId: input.teamId,
        title: input.title,
        studentNote: input.studentNote,
        createdAt: at,
        updatedAt: at,
        state: 'uploaded',
        previousJobId: input.previousJobId,
        printSettings: input.printSettings,
        orientation: input.orientation ?? null,
        copies: input.copies ?? 1,
      })
      .run();
    db.insert(jobHistory)
      .values({ jobId: id, state: 'uploaded', event: 'created', at, by: `team:${input.teamId}` })
      .run();
    for (const f of input.files)
      db.insert(jobFiles)
        .values({ jobId: id, kind: f.kind, name: f.name, size: f.size, createdAt: at })
        .run();
    logActivity(db, deps.now(), `team:${input.teamId}`, 'job.uploaded', id, {
      number,
      title: input.title,
      ...(input.copies && input.copies > 1 ? { copies: input.copies } : {}),
    });
    return getJob(db, id);
  })();
}

/**
 * Apply one state-machine event. `patch` sets extra columns in the same transaction.
 * Throws HttpError 409 when the event isn't legal in the job's current state.
 */
export function applyJobEvent(
  deps: JobDeps,
  jobId: string,
  event: JobEvent,
  by: string,
  opts: {
    reason?: string | null;
    patch?: Partial<Omit<JobRow, 'id' | 'number' | 'state'>>;
    detail?: Record<string, unknown>;
  } = {}
): JobRow {
  const { db } = deps;
  const now = deps.now();
  const job = db.$client.transaction(() => {
    const current = getJob(db, jobId);
    if (!canTransition(current.state, event))
      throw new HttpError(
        409,
        `Job #${current.number} is ${current.state.replaceAll('_', ' ')}; "${event.replaceAll('_', ' ')}" is not possible now.`
      );
    const state = transition(current.state, event);
    db.update(jobs)
      .set({ ...opts.patch, state, updatedAt: now.toISOString() })
      .where(eq(jobs.id, jobId))
      .run();
    db.insert(jobHistory)
      .values({ jobId, state, event, at: now.toISOString(), by, reason: opts.reason ?? null })
      .run();
    logActivity(db, now, by, `job.${event}`, jobId, {
      number: current.number,
      from: current.state,
      to: state,
      ...(opts.reason ? { reason: opts.reason } : {}),
      ...opts.detail,
    });
    return getJob(db, jobId);
  })();
  return job;
}

export function jobHistoryOf(db: PortalDb, jobId: string) {
  return db
    .select()
    .from(jobHistory)
    .where(eq(jobHistory.jobId, jobId))
    .orderBy(asc(jobHistory.id))
    .all();
}
export function jobFilesOf(db: PortalDb, jobId: string) {
  return db
    .select()
    .from(jobFiles)
    .where(eq(jobFiles.jobId, jobId))
    .orderBy(asc(jobFiles.id))
    .all();
}
export function teamJobs(db: PortalDb, teamId: string) {
  return db.select().from(jobs).where(eq(jobs.teamId, teamId)).orderBy(desc(jobs.createdAt)).all();
}

/** What a team may see about its own job: no demo names, no AI demo note. */
export function teamJobView(db: PortalDb, job: JobRow) {
  const report = job.checkReport;
  const chosen = report?.candidates.find(
    (c) => c.id === (job.chosenCandidateId ?? report.chosenId)
  );
  return {
    id: job.id,
    number: job.number,
    teamId: job.teamId,
    title: job.title,
    studentNote: job.studentNote,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    state: job.state,
    previousJobId: job.previousJobId,
    printSettings: job.printSettings,
    orientation: job.orientation,
    copies: job.copies,
    cancellable: canTransition(job.state, 'cancel'),
    history: jobHistoryOf(db, job.id).map((h) => ({
      state: h.state,
      at: h.at,
      by: publicActor(h.by),
      reason: h.reason,
    })),
    files: jobFilesOf(db, job.id).map((f) => ({ kind: f.kind, name: f.name, size: f.size })),
    check: report
      ? {
          rulesPass: report.rulesPass,
          rules: report.rules,
          mesh: {
            bboxMm: report.mesh.bboxMm,
            triangles: report.mesh.triangles,
            watertight: report.mesh.watertight,
          },
          chosen: chosen
            ? {
                label: chosen.label,
                printSeconds: chosen.printSeconds,
                filamentG: chosen.filamentG,
                supportG: chosen.supportG,
                heightMm: chosen.heightMm,
              }
            : null,
          aiMessage: report.ai?.studentMessage ?? null,
        }
      : null,
    decisionMessage: job.demoDecision?.decision === 'rejected' ? job.demoDecision.message : null,
    failureReason: job.failureReason,
  };
}
export type TeamJobView = ReturnType<typeof teamJobView>;

/**
 * A print a demo can approve without opening it (BUILD_SPEC 12.15): it passed every
 * check, its chosen orientation sliced, the AI raised nothing, supports aren't off and
 * the team left no note to read. Same warnings as the approval card shows.
 */
export function cleanForApproval(job: JobRow): boolean {
  const r = job.checkReport;
  if (job.state !== 'awaiting_approval' || !r?.rulesPass) return false;
  const chosen = r.candidates.find((c) => c.id === (job.chosenCandidateId ?? r.chosenId));
  return (
    !!chosen?.ok &&
    !(r.ai?.flags ?? []).length &&
    job.printSettings?.supports !== 'off' &&
    !job.studentNote.trim()
  );
}

/** Demos see everything about a job. */
export function demoJobView(db: PortalDb, job: JobRow) {
  return {
    ...job,
    clean: cleanForApproval(job),
    cancellable: canTransition(job.state, 'cancel'),
    requeueable: canTransition(job.state, 'requeue'),
    recheckable: canTransition(job.state, 'recheck'),
    history: jobHistoryOf(db, job.id),
    files: jobFilesOf(db, job.id).map((f) => ({ kind: f.kind, name: f.name, size: f.size })),
  };
}
export type DemoJobView = ReturnType<typeof demoJobView>;
