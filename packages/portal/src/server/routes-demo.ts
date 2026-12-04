// Demo portal API: shared demo login, approval queue, printers and commands,
// ready shelf, team PIN resets and the activity log (BUILD_SPEC 6.2 Demo UI, 12.3).
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  describeSettings,
  JOB_STATES,
  newPrinterSchema,
  orientationChoiceSchema,
  printerRecordSchema,
  printSettingsSchema,
  settingsProblems,
  courseSettingsSchema,
} from '@print-farm/shared';
import {
  createSession,
  DEMO_SESSION_HOURS,
  endTeamSessions,
  recentFailures,
  recordFailure,
  sameSecret,
} from './auth.ts';
import { activity, COMMAND_TYPES, commands, farmStatus, jobs, teams } from './db.ts';
import {
  applyJobEvent,
  cleanForApproval,
  demoJobView,
  getJob,
  HttpError,
  logActivity,
} from './jobs.ts';
import {
  deadlineOutlook,
  getCourse,
  overdueJobs,
  readySince,
  resetPractice,
  saveCourse,
  teamUsage,
  usageCsv,
} from './course.ts';
import { requireDemo, sessionCookie, type Ctx } from './app.ts';
import { redactPayload } from './routes-farm.ts';

/** The farm reports at least every pollSeconds; after this the snapshot is shown as stale. */
export const STATUS_STALE_MS = 60_000;
/** A nightly backup older than this is late (BUILD_SPEC 12.13). */
export const BACKUP_LATE_MS = 36 * 3_600_000;
const backupStatusSchema = z.object({
  at: z.string(),
  ok: z.boolean(),
  mirror: z.boolean().default(false),
  message: z.string().max(2000),
});

/** The nightly backup's last result (written by tools/backup.ts); null = never ran here. */
async function backupAlert(dataDir: string, now: number) {
  const raw = await readFile(path.join(dataDir, 'backup-status.json'), 'utf8').catch(() => null);
  if (raw === null) return null;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // unreadable: treated like a failed backup below
  }
  const s = backupStatusSchema.safeParse(parsed);
  if (!s.success)
    return {
      level: 'bad' as const,
      message: 'The last backup left an unreadable status. Check runtime/logs/supervisor.log.',
    };
  if (!s.data.ok)
    return {
      level: 'bad' as const,
      message: `The last backup had a problem: ${s.data.message}. See RUNBOOK "Backups".`,
    };
  if (now - Date.parse(s.data.at) > BACKUP_LATE_MS)
    return {
      level: 'warn' as const,
      message: `No backup since ${new Date(s.data.at).toLocaleString('en-AU', { timeZone: 'Australia/Sydney' })}. Is the farm computer running npm start?`,
    };
  return null;
}
/** A plate can't be declared clear while the printer may still be using it. */
export const BUSY_GCODE_STATES = ['PREPARE', 'RUNNING', 'PAUSE'];
const ON_PRINTER = ['dispatching', 'printing', 'cooling', 'clearing', 'needs_demo'] as const;

export function farmSnapshotSchema() {
  return z.object({
    printers: z.array(printerRecordSchema).max(50),
    arm: z
      .object({
        online: z.boolean(),
        state: z.string().max(40).nullable(),
        mode: z.enum(['advisory', 'active']).nullable(),
        agreementRate: z.number().min(0).max(1).nullable(),
      })
      .nullable()
      .default(null),
    /** Queued jobs whose plate keeps failing to slice (BUILD_SPEC 12.13). */
    heldJobs: z
      .array(
        z.object({
          number: z.number().int(),
          failures: z.number().int(),
          error: z.string().max(300),
        })
      )
      .max(200)
      .default([]),
  });
}

export function registerDemoRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  app.post('/api/demo/login', async (req, reply) => {
    const body = z
      .object({
        username: z.string().max(100),
        password: z.string().max(200),
        name: z
          .string()
          .trim()
          .min(1, 'Type your name so the activity log shows who did what.')
          .max(60),
      })
      .parse(req.body);
    if (
      recentFailures(db, 'demo', ctx.now(), ctx.config.pin.windowMinutes) >=
      ctx.config.pin.maxFailedAttempts
    )
      throw new HttpError(429, 'Too many wrong passwords. Wait and try again.');
    const ok =
      sameSecret(body.username, ctx.config.demo.username) &&
      sameSecret(body.password, ctx.config.demo.password);
    if (!ok) {
      recordFailure(db, 'demo', ctx.now());
      throw new HttpError(401, 'Wrong username or password.');
    }
    sessionCookie(
      reply,
      ctx,
      createSession(db, ctx.now(), { kind: 'demo', demoName: body.name }),
      DEMO_SESSION_HOURS * 3600
    );
    logActivity(db, ctx.now(), `demo:${body.name}`, 'demo.signed_in', 'demo');
    return { ok: true, name: body.name };
  });

  app.get('/api/demo/counts', async (req) => {
    requireDemo(req);
    const rows = db
      .select({ state: jobs.state, n: sql<number>`count(*)` })
      .from(jobs)
      .groupBy(jobs.state)
      .all();
    return Object.fromEntries(JOB_STATES.map((s) => [s, rows.find((r) => r.state === s)?.n ?? 0]));
  });

  app.get('/api/demo/queue', async (req) => {
    requireDemo(req);
    return db
      .select()
      .from(jobs)
      .where(eq(jobs.state, 'awaiting_approval'))
      .orderBy(asc(jobs.createdAt))
      .all()
      .map((j) => demoJobView(db, j));
  });

  app.get('/api/demo/jobs', async (req) => {
    requireDemo(req);
    const q = z
      .object({ state: z.enum(JOB_STATES).optional(), team: z.string().max(4).optional() })
      .parse(req.query);
    const where = [
      ...(q.state ? [eq(jobs.state, q.state)] : []),
      ...(q.team ? [eq(jobs.teamId, q.team.toUpperCase())] : []),
    ];
    return db
      .select()
      .from(jobs)
      .where(where.length ? and(...where) : undefined)
      .orderBy(q.state === 'ready' ? asc(jobs.updatedAt) : desc(jobs.createdAt))
      .limit(500)
      .all()
      .map((j) => demoJobView(db, j));
  });

  app.get('/api/demo/jobs/:id', async (req) => {
    requireDemo(req);
    return demoJobView(db, getJob(db, (req.params as { id: string }).id));
  });

  const approve = (jobId: string, demoName: string, candidateId?: string, bulk = false) => {
    const job = getJob(db, jobId);
    const report = job.checkReport;
    const chosen = candidateId ?? job.chosenCandidateId ?? report?.chosenId ?? null;
    if (!report || !chosen || !report.candidates.some((c) => c.id === chosen && c.ok))
      throw new HttpError(409, 'Choose a candidate that sliced successfully before approving.');
    const at = ctx.now().toISOString();
    const by = `demo:${demoName}`;
    return applyJobEvent(ctx, job.id, 'approve', by, {
      patch: {
        chosenCandidateId: chosen,
        approvedAt: at,
        demoDecision: { by, at, decision: 'approved', message: '' },
      },
      detail: { candidateId: chosen, ...(bulk ? { bulk: true } : {}) },
    });
  };

  // Approve, optionally choosing a different slicer candidate (orientation).
  app.post('/api/demo/jobs/:id/approve', async (req) => {
    const auth = requireDemo(req);
    const { candidateId } = z
      .object({ candidateId: z.string().max(40).optional() })
      .parse(req.body ?? {});
    return demoJobView(db, approve((req.params as { id: string }).id, auth.demoName, candidateId));
  });

  // Approve every print with no warnings in one go (BUILD_SPEC 12.15). Only the ids the
  // demo saw are approved, and each is checked again here, so nothing new slips in.
  app.post('/api/demo/approve-clean', async (req) => {
    const auth = requireDemo(req);
    const { ids } = z.object({ ids: z.array(z.string().max(64)).max(500) }).parse(req.body);
    const approved: number[] = [];
    const skipped: number[] = [];
    for (const id of ids) {
      const job = db.select().from(jobs).where(eq(jobs.id, id)).get();
      if (!job) continue;
      if (!cleanForApproval(job)) {
        skipped.push(job.number);
        continue;
      }
      approved.push(approve(id, auth.demoName, undefined, true).number);
    }
    return { approved, skipped };
  });

  app.post('/api/demo/jobs/:id/reject', async (req) => {
    const auth = requireDemo(req);
    const { message } = z
      .object({
        message: z.string().trim().min(5, 'Tell the team why, so they can fix it.').max(2000),
      })
      .parse(req.body);
    const by = `demo:${auth.demoName}`;
    const job = applyJobEvent(ctx, (req.params as { id: string }).id, 'reject', by, {
      reason: message,
      patch: { demoDecision: { by, at: ctx.now().toISOString(), decision: 'rejected', message } },
    });
    return demoJobView(db, job);
  });

  // A failed print goes back in the queue on its own (BUILD_SPEC 12.4); the farm
  // plans it onto a new plate. Approval and the chosen orientation are kept.
  app.post('/api/demo/jobs/:id/requeue', async (req) => {
    const auth = requireDemo(req);
    return demoJobView(
      db,
      applyJobEvent(ctx, (req.params as { id: string }).id, 'requeue', `demo:${auth.demoName}`, {
        patch: { plateId: null, printerId: null, failureReason: null },
      })
    );
  });

  // A demo fixes the print settings (e.g. turns supports on) and the farm checks the
  // job again with them; it then comes back for approval (BUILD_SPEC 12.12).
  app.post('/api/demo/jobs/:id/settings', async (req) => {
    const auth = requireDemo(req);
    const body = z
      .object({
        printSettings: printSettingsSchema,
        /** Absent = keep the team's choice; null = let the farm choose. */
        orientation: orientationChoiceSchema.nullable().optional(),
      })
      .parse(req.body);
    const problems = settingsProblems(body.printSettings, ctx.studentSettings);
    if (problems.length) throw new HttpError(400, problems.join(' '));
    const job = getJob(db, (req.params as { id: string }).id);
    const before = job.printSettings ?? ctx.studentSettings.defaults;
    const old = new Map(describeSettings(before));
    const changes = describeSettings(body.printSettings)
      .filter(([k, v]) => old.get(k) !== v)
      .map(([k, v]) => `${k}: ${old.get(k)} → ${v}`);
    const orientationChanged =
      body.orientation !== undefined && !!job.orientation !== !!body.orientation;
    if (orientationChanged)
      changes.push(body.orientation ? 'Orientation: picked face' : 'Orientation: farm chooses');
    if (!changes.length) throw new HttpError(400, 'Nothing changed.');
    const reason = changes.join('; ');
    return demoJobView(
      db,
      applyJobEvent(ctx, job.id, 'recheck', `demo:${auth.demoName}`, {
        reason,
        patch: {
          printSettings: body.printSettings,
          ...(body.orientation !== undefined ? { orientation: body.orientation } : {}),
          // A new check means a new approval.
          chosenCandidateId: null,
          approvedAt: null,
          demoDecision: null,
          plateId: null,
          printerId: null,
          failureReason: null,
        },
        detail: { changes },
      })
    );
  });

  app.post('/api/demo/jobs/:id/collected', async (req) => {
    const auth = requireDemo(req);
    return demoJobView(
      db,
      applyJobEvent(ctx, (req.params as { id: string }).id, 'collected', `demo:${auth.demoName}`)
    );
  });

  app.get('/api/demo/printers', async (req) => {
    requireDemo(req);
    const row = db.select().from(farmStatus).where(eq(farmStatus.id, 1)).get();
    const pending = db
      .select()
      .from(commands)
      .where(isNull(commands.ackedAt))
      .orderBy(asc(commands.createdAt))
      .all();
    const recent = db
      .select()
      .from(commands)
      .orderBy(desc(commands.createdAt))
      .limit(20)
      .all()
      .map((c) => ({ ...c, payload: redactPayload(c.payload) }));
    // Which prints are on each printer, so a demo knows whose parts they are removing.
    const onPrinters = db
      .select({
        id: jobs.id,
        number: jobs.number,
        teamId: jobs.teamId,
        title: jobs.title,
        state: jobs.state,
        printerId: jobs.printerId,
      })
      .from(jobs)
      .where(inArray(jobs.state, [...ON_PRINTER]))
      .orderBy(asc(jobs.number))
      .all();
    return {
      snapshot: row?.snapshot ?? null,
      updatedAt: row?.updatedAt ?? null,
      stale: !row || ctx.now().getTime() - new Date(row.updatedAt).getTime() > STATUS_STALE_MS,
      pending: pending.map((c) => ({ ...c, payload: redactPayload(c.payload) })),
      recent,
      jobs: onPrinters,
    };
  });

  // Add a printer (BUILD_SPEC 12.12). The farm creates the driver; the access code is
  // dropped from the portal's database as soon as the farm acknowledges.
  app.post('/api/demo/printers', async (req) => {
    const auth = requireDemo(req);
    const printer = newPrinterSchema.parse(req.body);
    const row = db.select().from(farmStatus).where(eq(farmStatus.id, 1)).get();
    const snapshot = row ? farmSnapshotSchema().safeParse(row.snapshot) : null;
    const taken = new Set([
      ...(snapshot?.success ? snapshot.data.printers.map((p) => p.id) : []),
      ...db
        .select({ id: commands.printerId })
        .from(commands)
        .where(and(eq(commands.type, 'add_printer'), isNull(commands.ackedAt)))
        .all()
        .map((c) => c.id),
    ]);
    if (
      snapshot?.success &&
      snapshot.data.printers.some((p) => p.name.toLowerCase() === printer.name.toLowerCase())
    )
      throw new HttpError(409, `There is already a printer called ${printer.name}.`);
    const base =
      printer.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 30) || 'printer';
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
    const command = {
      id: randomUUID(),
      type: 'add_printer' as const,
      printerId: id,
      by: `demo:${auth.demoName}`,
      createdAt: ctx.now().toISOString(),
      payload: printer,
    };
    db.insert(commands).values(command).run();
    // Never put the access code in the activity log.
    logActivity(db, ctx.now(), command.by, 'command.add_printer', id, {
      commandId: command.id,
      name: printer.name,
      driver: printer.driver,
    });
    return { ...command, payload: redactPayload(command.payload) };
  });

  // Printer actions become commands the farm executes and acknowledges (BUILD_SPEC 6.2).
  app.post('/api/demo/commands', async (req) => {
    const auth = requireDemo(req);
    const body = z
      .object({
        type: z.enum(COMMAND_TYPES).exclude(['add_printer']),
        printerId: z.string().regex(/^[a-z0-9-]+$/),
        confirm: z.boolean().optional(),
      })
      .parse(req.body);
    if (body.type === 'plate_cleared' && body.confirm !== true)
      throw new HttpError(400, 'Confirm that the plate is empty and clean first.');
    const row = db.select().from(farmStatus).where(eq(farmStatus.id, 1)).get();
    const snapshot = row ? farmSnapshotSchema().safeParse(row.snapshot) : null;
    const printer = snapshot?.success
      ? snapshot.data.printers.find((p) => p.id === body.printerId)
      : undefined;
    if (!printer) throw new HttpError(409, 'That printer is not reported by the farm right now.');
    if (body.type === 'remove_printer') {
      if (body.confirm !== true) throw new HttpError(400, 'Confirm removing the printer first.');
      if (!printer.removable)
        throw new HttpError(409, `${printer.name} is set up in farm.yaml; turn it off instead.`);
    }
    // The farm enforces this too (safety invariants, BUILD_SPEC 10); refuse it here first.
    if (body.type === 'plate_cleared' && BUSY_GCODE_STATES.includes(printer.gcodeState ?? ''))
      throw new HttpError(409, `${printer.name} is still printing. Wait until it has finished.`);
    const duplicate = db
      .select()
      .from(commands)
      .where(
        and(
          eq(commands.printerId, body.printerId),
          eq(commands.type, body.type),
          isNull(commands.ackedAt)
        )
      )
      .get();
    if (duplicate) return duplicate;
    const command = {
      id: randomUUID(),
      type: body.type,
      printerId: body.printerId,
      by: `demo:${auth.demoName}`,
      createdAt: ctx.now().toISOString(),
    };
    db.insert(commands).values(command).run();
    logActivity(db, ctx.now(), command.by, `command.${body.type}`, body.printerId, {
      commandId: command.id,
    });
    return command;
  });

  // Things a demo should act on now (BUILD_SPEC M5 "error alerts to demos").
  app.get('/api/demo/alerts', async (req) => {
    requireDemo(req);
    const now = ctx.now().getTime();
    const alerts: Array<{ level: 'bad' | 'warn'; message: string }> = [];
    const row = db.select().from(farmStatus).where(eq(farmStatus.id, 1)).get();
    if (!row || now - new Date(row.updatedAt).getTime() > STATUS_STALE_MS)
      alerts.push({
        level: 'bad',
        message: row
          ? `The farm computer has not reported since ${new Date(row.updatedAt).toLocaleTimeString('en-AU', { timeZone: 'Australia/Sydney' })}. Check it is running.`
          : 'The farm computer has not reported yet.',
      });
    const snapshot = row ? farmSnapshotSchema().safeParse(row.snapshot) : null;
    for (const p of snapshot?.success ? snapshot.data.printers : []) {
      if (p.disabled) continue; // out of service on purpose
      if (!p.online) alerts.push({ level: 'warn', message: `${p.name} is offline.` });
      else if (p.errors.length)
        alerts.push({ level: 'bad', message: `${p.name} reports: ${p.errors.join(', ')}` });
    }
    const backup = await backupAlert(ctx.storage.root, now);
    if (backup) alerts.push(backup);
    for (const h of snapshot?.success ? snapshot.data.heldJobs : [])
      alerts.push({
        level: 'bad',
        message: `Print #${h.number} would not slice onto a plate (${h.failures} tries: ${h.error}). The rest of the queue keeps printing. Fix its settings in All prints, or cancel it.`,
      });
    const since = (ms: number) => new Date(now - ms).toISOString();
    const failed = db
      .select({ number: jobs.number })
      .from(jobs)
      .where(and(eq(jobs.state, 'failed'), sql`${jobs.updatedAt} > ${since(86_400_000)}`))
      .all();
    if (failed.length)
      alerts.push({
        level: 'bad',
        message: `${failed.length} print${failed.length > 1 ? 's' : ''} failed in the last day (#${failed.map((j) => j.number).join(', #')}).`,
      });
    const waiting = db
      .select({ number: jobs.number, printerId: jobs.printerId })
      .from(jobs)
      .where(and(eq(jobs.state, 'needs_demo'), sql`${jobs.updatedAt} < ${since(30 * 60_000)}`))
      .all();
    for (const printerId of new Set(waiting.map((j) => j.printerId)))
      alerts.push({
        level: 'warn',
        message: `Finished parts have waited over 30 minutes to be removed from ${printerId ?? 'a printer'}.`,
      });
    const queue =
      db
        .select({ n: sql<number>`count(*)` })
        .from(jobs)
        .where(
          and(eq(jobs.state, 'awaiting_approval'), sql`${jobs.createdAt} < ${since(2 * 3_600_000)}`)
        )
        .get()?.n ?? 0;
    if (queue)
      alerts.push({
        level: 'warn',
        message: `${queue} print${queue > 1 ? 's have' : ' has'} waited over 2 hours for approval.`,
      });
    const course = getCourse(db);
    const overdue = overdueJobs(db, course, ctx.now());
    if (overdue.length)
      alerts.push({
        level: 'warn',
        message: `${overdue.length} part${overdue.length > 1 ? 's have' : ' has'} waited on the shelf for over ${course.collection.windowHours} hours (teams ${[...new Set(overdue.map((o) => o.job.teamId))].join(', ')}). See Ready shelf.`,
      });
    return alerts;
  });

  // Ready parts, oldest first, with how long each has waited (BUILD_SPEC 12.15).
  app.get('/api/demo/shelf', async (req) => {
    requireDemo(req);
    const course = getCourse(db);
    const ready = db.select().from(jobs).where(eq(jobs.state, 'ready')).all();
    const since = readySince(
      db,
      ready.map((j) => j.id)
    );
    const limit = course.collection.windowHours * 3_600_000;
    const now = ctx.now().getTime();
    return ready
      .map((j) => {
        const readyAt = since.get(j.id) ?? j.updatedAt;
        return { ...demoJobView(db, j), readyAt, overdue: now - Date.parse(readyAt) > limit };
      })
      .sort((a, b) => a.readyAt.localeCompare(b.readyAt));
  });

  // How the queue stands against the coming deadlines.
  app.get('/api/demo/outlook', async (req) => {
    requireDemo(req);
    return deadlineOutlook(db, ctx.now());
  });

  // Course settings (BUILD_SPEC 12.15).
  app.get('/api/demo/settings', async (req) => {
    requireDemo(req);
    return getCourse(db);
  });
  app.post('/api/demo/settings', async (req) => {
    const auth = requireDemo(req);
    const value = courseSettingsSchema.parse(req.body);
    const ids = [...value.deadlines.map((d) => d.id), ...value.tips.map((t) => t.id)];
    if (new Set(ids).size !== ids.length) throw new HttpError(400, 'Two items share an id.');
    return saveCourse(db, value, `demo:${auth.demoName}`, ctx.now());
  });

  // Clear the practice team for the next lecture: its PIN, prints and files.
  app.post('/api/demo/practice/reset', async (req) => {
    const auth = requireDemo(req);
    const removed = await resetPractice(db, ctx.storage, `demo:${auth.demoName}`, ctx.now());
    return { removed };
  });

  // Every team's prints, parts, plastic and hours; also as CSV for the course coordinators.
  app.get('/api/demo/usage', async (req) => {
    requireDemo(req);
    return teamUsage(db, ctx.teams);
  });
  app.get('/api/demo/usage.csv', async (req, reply) => {
    requireDemo(req);
    const day = ctx.now().toISOString().slice(0, 10);
    reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="print-usage-${day}.csv"`)
      .header('Cache-Control', 'no-store');
    return '\ufeff' + usageCsv(teamUsage(db, ctx.teams));
  });

  app.get('/api/demo/teams', async (req) => {
    requireDemo(req);
    const rows = db.select({ id: teams.id, pinSetAt: teams.pinSetAt }).from(teams).all();
    const counts = db
      .select({
        teamId: jobs.teamId,
        n: sql<number>`count(*)`,
        done: sql<number>`sum(${jobs.state} IN ('ready','collected'))`,
      })
      .from(jobs)
      .groupBy(jobs.teamId)
      .all();
    return ctx.teams.map((id) => {
      const c = counts.find((x) => x.teamId === id);
      return {
        id,
        pinSetAt: rows.find((r) => r.id === id)?.pinSetAt ?? null,
        jobs: c?.n ?? 0,
        completed: c?.done ?? 0,
      };
    });
  });

  app.post('/api/demo/teams/:id/reset-pin', async (req) => {
    const auth = requireDemo(req);
    const id = (req.params as { id: string }).id;
    if (!ctx.teams.includes(id)) throw new HttpError(404, 'Team not found.');
    db.$client.transaction(() => {
      db.update(teams).set({ pinHash: null, pinSetAt: null }).where(eq(teams.id, id)).run();
      endTeamSessions(db, id);
      logActivity(db, ctx.now(), `demo:${auth.demoName}`, 'team.pin_reset', id);
    })();
    return { ok: true };
  });

  app.get('/api/demo/activity', async (req) => {
    requireDemo(req);
    const { limit, before } = z
      .object({
        limit: z.coerce.number().int().min(1).max(500).default(200),
        before: z.coerce.number().int().optional(),
      })
      .parse(req.query);
    return db
      .select()
      .from(activity)
      .where(before ? sql`${activity.id} < ${before}` : undefined)
      .orderBy(desc(activity.id))
      .limit(limit)
      .all();
  });
}
