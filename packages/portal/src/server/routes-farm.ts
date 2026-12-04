// Farm API (BUILD_SPEC 6.2 Farm API). The farm always starts the connection: it polls
// for work and posts results. Bearer token; every body is validated with zod.
import { createReadStream } from 'node:fs';
import { stat, writeFile } from 'node:fs/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { checkReportSchema, type JobEvent } from '@print-farm/shared';
import { sameSecret } from './auth.ts';
import { commands, farmStatus, jobFiles, jobs } from './db.ts';
import { checkPng, isJpeg, JOB_FILE_NAME, MAX_PHOTO_BYTES } from './files.ts';
import { applyJobEvent, getJob, HttpError, jobFilesOf, logActivity } from './jobs.ts';
import { farmSnapshotSchema } from './routes-demo.ts';
import { printQueue } from './course.ts';
import type { Ctx } from './app.ts';

/** Events the farm may report. Approve/reject/cancel/collected are people's decisions;
 *  rules_failed/check_passed come only through check-result. */
export const FARM_EVENTS = [
  'check_started',
  'check_retry',
  'dispatch_started',
  'dispatch_failed',
  'print_started',
  'print_failed',
  'print_finished',
  'arm_cycle_started',
  'manual_removal_required',
  'arm_cleared',
  'arm_needs_demo',
  'plate_cleared',
] as const satisfies readonly JobEvent[];

const eventBodySchema = z.object({
  event: z.enum(FARM_EVENTS),
  by: z
    .string()
    .regex(/^(farm|arm:[\w-]{1,60}|demo:.{1,60})$/)
    .default('farm'),
  reason: z.string().max(2000).optional(),
  printerId: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .optional(),
  plateId: z.string().max(64).optional(),
});

interface Upload {
  fields: Record<string, string>;
  file: { field: string; bytes: Buffer } | null;
}
async function readBody(req: FastifyRequest, maxFileBytes: number): Promise<Upload> {
  if (!req.isMultipart())
    return {
      fields: Object.fromEntries(
        Object.entries((req.body ?? {}) as Record<string, unknown>).map(([k, v]) => [
          k,
          typeof v === 'string' ? v : JSON.stringify(v),
        ])
      ),
      file: null,
    };
  const fields: Record<string, string> = {};
  let file: Upload['file'] = null;
  for await (const part of req.parts()) {
    if (part.type === 'field') fields[part.fieldname] = String(part.value);
    else {
      const bytes = await part.toBuffer();
      if (file || bytes.length > maxFileBytes)
        throw new HttpError(400, 'Unexpected or oversized file.');
      file = { field: part.fieldname, bytes };
    }
  }
  return { fields, file };
}

/** Multipart with several named files, each with its own size limit. */
async function readFiles(req: FastifyRequest, limits: Record<string, number>) {
  const fields: Record<string, string> = {};
  const files = new Map<string, Buffer>();
  if (!req.isMultipart()) {
    for (const [k, v] of Object.entries((req.body ?? {}) as Record<string, unknown>))
      fields[k] = typeof v === 'string' ? v : JSON.stringify(v);
    return { fields, files };
  }
  for await (const part of req.parts()) {
    if (part.type === 'field') fields[part.fieldname] = String(part.value);
    else {
      const limit = limits[part.fieldname];
      const bytes = await part.toBuffer();
      if (limit === undefined || files.has(part.fieldname) || bytes.length > limit)
        throw new HttpError(400, 'Unexpected or oversized file.');
      files.set(part.fieldname, bytes);
    }
  }
  return { fields, files };
}

/** A command's details without secrets, for storing after the ack and for showing demos. */
export function redactPayload(payload: Record<string, unknown> | null) {
  if (!payload) return null;
  const { accessCode: _secret, ...rest } = payload;
  return rest;
}

export function registerFarmRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  app.addHook('onRequest', async (req) => {
    if (!req.url.startsWith('/api/farm/')) return;
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token || !sameSecret(token, ctx.config.farmToken))
      throw new HttpError(401, 'Bad farm token.');
  });

  app.get('/api/farm/work', async () => {
    const pick = (state: 'uploaded' | 'queued' | 'checking') =>
      db
        .select()
        .from(jobs)
        .where(eq(jobs.state, state))
        .orderBy(asc(state === 'queued' ? jobs.approvedAt : jobs.createdAt))
        .limit(100)
        .all();
    return {
      // Jobs a farm started checking but never finished (e.g. it restarted mid-check).
      checking: pick('checking').map((j) => ({ id: j.id, number: j.number, since: j.updatedAt })),
      check: pick('uploaded').map((j) => ({
        id: j.id,
        number: j.number,
        title: j.title,
        studentNote: j.studentNote, // untrusted text: the farm passes it to the AI as data only
        printSettings: j.printSettings, // null only for jobs from before settings existed
        orientation: j.orientation,
        copies: j.copies,
        files: jobFilesOf(db, j.id).map((f) => f.name),
      })),
      // Teams take turns (BUILD_SPEC 12.15); practice prints are never sent to print.
      queued: printQueue(db)
        .slice(0, 100)
        .map((j) => ({
          id: j.id,
          number: j.number,
          teamId: j.teamId,
          approvedAt: j.approvedAt,
          chosenCandidateId: j.chosenCandidateId,
          checkReport: j.checkReport,
          printSettings: j.printSettings,
          orientation: j.orientation,
          copies: j.copies,
          files: jobFilesOf(db, j.id).map((f) => f.name),
        })),
      commands: db
        .select()
        .from(commands)
        .where(isNull(commands.ackedAt))
        .orderBy(asc(commands.createdAt))
        .all(),
    };
  });

  app.get('/api/farm/jobs/:id/files/:name', async (req, reply) => {
    const { id, name } = req.params as { id: string; name: string };
    getJob(db, id);
    if (!JOB_FILE_NAME.test(name)) throw new HttpError(404, 'File not found.');
    const file = ctx.storage.file(id, name);
    const info = await stat(file).catch(() => null);
    if (!info) throw new HttpError(404, 'File not found.');
    reply.header('Content-Type', 'application/octet-stream').header('Content-Length', info.size);
    return reply.send(createReadStream(file));
  });

  // CheckReport (+ optional slicer thumbnail). Rules decide the next state; the AI never does.
  app.post('/api/farm/jobs/:id/check-result', async (req) => {
    const id = (req.params as { id: string }).id;
    const job = getJob(db, id);
    const { fields, files } = await readFiles(req, {
      thumbnail: 2 * 1024 * 1024,
      // The slicer's auto-oriented part, kept for building plates (BUILD_SPEC 12.4).
      oriented: ctx.config.uploadLimitMb * 1024 * 1024 * 2,
    });
    const file = files.has('thumbnail')
      ? { field: 'thumbnail', bytes: files.get('thumbnail')! }
      : null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fields.report ?? '');
    } catch {
      throw new HttpError(400, 'report must be JSON.');
    }
    const report = checkReportSchema.parse(parsed);
    if (report.chosenId !== null && !report.candidates.some((c) => c.id === report.chosenId))
      throw new HttpError(400, 'chosenId must name one of the candidates.');
    if (file) {
      if (
        file.field !== 'thumbnail' ||
        file.bytes.length < 24 ||
        !checkPng(file.bytes, file.bytes.readUInt32BE(16))
      )
        throw new HttpError(400, 'thumbnail must be a PNG.');
      if (job.state !== 'checking')
        throw new HttpError(409, `Job #${job.number} is not being checked.`);
      await writeFile(ctx.storage.file(id, 'thumbnail.png'), file.bytes);
      db.insert(jobFiles)
        .values({
          jobId: id,
          kind: 'thumbnail',
          name: 'thumbnail.png',
          size: file.bytes.length,
          createdAt: ctx.now().toISOString(),
        })
        .onConflictDoNothing()
        .run();
      report.previews.slicerThumbnail = 'thumbnail.png';
    }
    const oriented = files.get('oriented');
    if (oriented) {
      if (job.state !== 'checking')
        throw new HttpError(409, `Job #${job.number} is not being checked.`);
      await writeFile(ctx.storage.file(id, 'oriented-auto.stl'), oriented);
      db.insert(jobFiles)
        .values({
          jobId: id,
          kind: 'oriented',
          name: 'oriented-auto.stl',
          size: oriented.length,
          createdAt: ctx.now().toISOString(),
        })
        .onConflictDoUpdate({
          target: [jobFiles.jobId, jobFiles.name],
          set: { size: oriented.length },
        })
        .run();
    }
    const failed = report.rules.filter((r) => !r.pass);
    const updated = applyJobEvent(
      ctx,
      id,
      report.rulesPass ? 'check_passed' : 'rules_failed',
      'farm',
      {
        reason: report.rulesPass
          ? null
          : failed.map((r) => r.message).join(' ') || 'The model did not pass the checks.',
        patch: { checkReport: report, chosenCandidateId: report.chosenId },
      }
    );
    req.log.info(
      { jobId: id, rulesPass: report.rulesPass, aiStatus: report.aiStatus },
      'check result stored'
    );
    return { state: updated.state };
  });

  app.post('/api/farm/jobs/:id/events', async (req) => {
    const id = (req.params as { id: string }).id;
    const { fields, file } = await readBody(req, MAX_PHOTO_BYTES);
    const body = eventBodySchema.parse(fields);
    const job = getJob(db, id);
    let photo: string | null = null;
    if (file) {
      const png = file.bytes.subarray(1, 4).toString('latin1') === 'PNG';
      if (file.field !== 'photo' || (!isJpeg(file.bytes) && !png))
        throw new HttpError(400, 'photo must be a JPEG or PNG.');
      const n =
        db
          .select({ n: sql<number>`count(*)` })
          .from(jobFiles)
          .where(and(eq(jobFiles.jobId, id), eq(jobFiles.kind, 'photo')))
          .get()?.n ?? 0;
      photo = `photo-${n + 1}.${png ? 'png' : 'jpg'}`;
    }
    const patch: Partial<typeof jobs.$inferSelect> = {};
    if (body.printerId) patch.printerId = body.printerId;
    if (body.plateId) patch.plateId = body.plateId;
    if ((body.event === 'print_failed' || body.event === 'dispatch_failed') && body.reason)
      patch.failureReason = body.reason;
    const updated = applyJobEvent(ctx, job.id, body.event, body.by, {
      reason: body.reason ?? null,
      patch,
    });
    if (photo && file) {
      await writeFile(ctx.storage.file(id, photo), file.bytes);
      db.insert(jobFiles)
        .values({
          jobId: id,
          kind: 'photo',
          name: photo,
          size: file.bytes.length,
          createdAt: ctx.now().toISOString(),
        })
        .run();
    }
    req.log.info({ jobId: id, printerId: body.printerId, event: body.event }, 'farm event');
    return { state: updated.state };
  });

  app.post('/api/farm/status', async (req) => {
    const snapshot = farmSnapshotSchema().parse(req.body);
    const at = ctx.now().toISOString();
    db.insert(farmStatus)
      .values({ id: 1, snapshot, updatedAt: at })
      .onConflictDoUpdate({ target: farmStatus.id, set: { snapshot, updatedAt: at } })
      .run();
    return { ok: true };
  });

  app.post('/api/farm/commands/:id/ack', async (req) => {
    const id = (req.params as { id: string }).id;
    const body = z
      .object({ ok: z.boolean(), message: z.string().max(500).optional() })
      .parse(req.body);
    const command = db.select().from(commands).where(eq(commands.id, id)).get();
    if (!command) throw new HttpError(404, 'Command not found.');
    if (command.ackedAt) return command;
    db.update(commands)
      .set({
        ackedAt: ctx.now().toISOString(),
        ok: body.ok,
        message: body.message ?? null,
        // The farm has the printer details now: don't keep its access code here.
        ...(command.payload ? { payload: redactPayload(command.payload) } : {}),
      })
      .where(eq(commands.id, id))
      .run();
    logActivity(
      db,
      ctx.now(),
      'farm',
      `command.${body.ok ? 'done' : 'failed'}`,
      command.printerId,
      { commandId: id, type: command.type, ...(body.message ? { message: body.message } : {}) }
    );
    return db.select().from(commands).where(eq(commands.id, id)).get();
  });
}
