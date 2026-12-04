// Team login (dropdown + PIN), uploads and the team's own jobs (BUILD_SPEC 6.2, 12.3).
import { createReadStream, createWriteStream } from 'node:fs';
import { rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance } from 'fastify';
import { and, eq, isNull, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  INFILL_PATTERNS,
  isTerminal,
  JOB_STATES,
  pinSchema,
  orientationChoiceSchema,
  printSettingsSchema,
  settingsProblems,
  type OrientationChoice,
  SUPPORT_CHOICES,
  teamCodeSchema,
  PRACTICE_TEAM,
} from '@print-farm/shared';
import {
  createSession,
  checkPin,
  endSession,
  hashPin,
  recentFailures,
  recordFailure,
  SESSION_COOKIE,
  TEAM_SESSION_DAYS,
  DEMO_SESSION_HOURS,
  actorOf,
} from './auth.ts';
import { jobs, teams } from './db.ts';
import { getCourse, queueForecast, teamJobExtras, teamUsage } from './course.ts';
import { checkPng, checkStl, JOB_FILE_NAME, MAX_VIEW_BYTES } from './files.ts';
import {
  applyJobEvent,
  createJob,
  getJob,
  HttpError,
  logActivity,
  teamJobs,
  teamJobView,
  teamUpdates,
} from './jobs.ts';
import { requireTeam, sessionCookie, type Ctx } from './app.ts';

/** A configured team, or the practice team while demos have it switched on (BUILD_SPEC 12.15). */
const teamId = (ctx: Ctx) =>
  teamCodeSchema.refine(
    (t) => ctx.teams.includes(t) || (t === PRACTICE_TEAM && getCourse(ctx.db).practiceTeam),
    'Choose your team from the list.'
  );

const TERMINAL = JOB_STATES.filter(isTerminal);
export const MAX_ACTIVE_JOBS_PER_TEAM = 10;

export function registerTeamRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;

  app.get('/api/teams', async () => {
    const practice = getCourse(db).practiceTeam;
    const order = [...ctx.teams, ...(practice ? [PRACTICE_TEAM] : [])];
    return db
      .select({ id: teams.id, needsSetup: sql<number>`${teams.pinHash} IS NULL` })
      .from(teams)
      .all()
      .filter((t) => order.includes(t.id))
      .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
      .map((t) => ({ id: t.id, needsSetup: !!t.needsSetup, practice: t.id === PRACTICE_TEAM }));
  });

  // Course settings everyone may read: where to collect, deadlines, design tips (BUILD_SPEC 12.15).
  app.get('/api/course', async () => getCourse(db));

  // How busy the farm is, for the team home page and the upload page.
  app.get('/api/queue-status', async (req) => {
    if (!req.auth) throw new HttpError(401, 'Sign in first.');
    const f = queueForecast(db, ctx.now());
    return {
      queued: f.queued,
      printingMinutes: f.printingMinutes,
      printers: f.printers,
      endsAt: f.endsAt,
    };
  });

  // The team's own totals (finished prints count once).
  app.get('/api/team/usage', async (req) => {
    const auth = requireTeam(req);
    return teamUsage(db, [auth.teamId])[0];
  });

  app.get('/api/me', async (req) => ({
    auth: req.auth
      ? req.auth.kind === 'team'
        ? { kind: 'team', teamId: req.auth.teamId }
        : { kind: 'demo', name: req.auth.demoName }
      : null,
    authMode: ctx.config.authMode,
  }));

  // What the upload form may offer: the lab's limits plus display names.
  app.get('/api/print-options', async (req) => {
    if (!req.auth) throw new HttpError(401, 'Sign in first.');
    return {
      limits: ctx.studentSettings,
      uploadLimitMb: ctx.config.uploadLimitMb,
      infillPatterns: INFILL_PATTERNS,
      supports: SUPPORT_CHOICES,
    };
  });

  // First visitor for a team sets its PIN. The WHERE pin_hash IS NULL makes it race-safe.
  app.post('/api/team/setup', async (req, reply) => {
    const body = z
      .object({
        teamId: teamId(ctx),
        pin: pinSchema,
        confirmPin: z.string(),
        confirmed: z.literal(true, 'Confirm that this is your team.'),
      })
      .parse(req.body);
    if (body.pin !== body.confirmPin) throw new HttpError(400, 'The two PINs do not match.');
    const hash = await hashPin(body.pin);
    const done = db
      .update(teams)
      .set({ pinHash: hash, pinSetAt: ctx.now().toISOString() })
      .where(and(eq(teams.id, body.teamId), isNull(teams.pinHash)))
      .run();
    if (!done.changes)
      throw new HttpError(
        409,
        'This team already has a PIN. Ask a teammate for it, or ask a demo to reset it.'
      );
    logActivity(db, ctx.now(), `team:${body.teamId}`, 'team.pin_set', body.teamId);
    sessionCookie(
      reply,
      ctx,
      createSession(db, ctx.now(), { kind: 'team', teamId: body.teamId }),
      TEAM_SESSION_DAYS * 86400
    );
    return { ok: true, teamId: body.teamId };
  });

  app.post('/api/team/login', async (req, reply) => {
    const body = z.object({ teamId: teamId(ctx), pin: z.string().max(20) }).parse(req.body);
    const { maxFailedAttempts, windowMinutes } = ctx.config.pin;
    if (recentFailures(db, body.teamId, ctx.now(), windowMinutes) >= maxFailedAttempts)
      throw new HttpError(
        429,
        `Too many wrong PINs for team ${body.teamId}. Wait ${windowMinutes} minutes and try again.`
      );
    const team = db.select().from(teams).where(eq(teams.id, body.teamId)).get();
    if (!team?.pinHash) throw new HttpError(409, 'This team has no PIN yet. Set one up first.');
    if (!(await checkPin(body.pin, team.pinHash))) {
      recordFailure(db, body.teamId, ctx.now());
      throw new HttpError(401, 'Wrong PIN.');
    }
    sessionCookie(
      reply,
      ctx,
      createSession(db, ctx.now(), { kind: 'team', teamId: body.teamId }),
      TEAM_SESSION_DAYS * 86400
    );
    return { ok: true, teamId: body.teamId };
  });

  app.post('/api/logout', async (req, reply) => {
    if (req.auth) endSession(db, req.auth.sessionId);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  // Development only: one-click test team / test demo (BUILD_SPEC 6.2 AUTH_MODE=dev).
  app.post('/api/dev/login', async (req, reply) => {
    if (ctx.config.authMode !== 'dev' || ctx.production) throw new HttpError(404, 'Not found.');
    const body = z
      .object({ as: z.enum(['team', 'demo']), teamId: teamId(ctx).optional() })
      .parse(req.body);
    const who =
      body.as === 'team'
        ? ({ kind: 'team', teamId: body.teamId ?? ctx.teams[0]! } as const)
        : ({ kind: 'demo', demoName: 'Test demo' } as const);
    sessionCookie(
      reply,
      ctx,
      createSession(db, ctx.now(), who),
      who.kind === 'team' ? TEAM_SESSION_DAYS * 86400 : DEMO_SESSION_HOURS * 3600
    );
    return { ok: true };
  });

  // What happened to the team's prints, newest first. Teams are told here, when they
  // sign in, instead of by email (BUILD_SPEC 12.3). "Mark as read" is per team.
  app.get('/api/team/updates', async (req) => {
    const auth = requireTeam(req);
    const team = db.select().from(teams).where(eq(teams.id, auth.teamId)).get();
    const items = teamUpdates(db, auth.teamId, team?.updatesSeenAt ?? null);
    return {
      seenAt: team?.updatesSeenAt ?? null,
      unseen: items.filter((i) => i.unseen).length,
      items,
    };
  });

  app.post('/api/team/updates/seen', async (req) => {
    const auth = requireTeam(req);
    db.update(teams)
      .set({ updatesSeenAt: ctx.now().toISOString() })
      .where(eq(teams.id, auth.teamId))
      .run();
    return { ok: true };
  });

  app.get('/api/jobs', async (req) => {
    const auth = requireTeam(req);
    const list = teamJobs(db, auth.teamId);
    const extras = teamJobExtras(db, list, ctx.now());
    return list.map((j) => ({ ...teamJobView(db, j), ...extras(j) }));
  });

  app.get('/api/jobs/:id', async (req) => {
    const auth = requireTeam(req);
    const job = getJob(db, (req.params as { id: string }).id);
    if (job.teamId !== auth.teamId) throw new HttpError(404, 'Job not found.');
    return { ...teamJobView(db, job), ...teamJobExtras(db, [job], ctx.now())(job) };
  });

  // Teams cancel their own jobs; demos may cancel any job (before dispatch).
  app.post('/api/jobs/:id/cancel', async (req) => {
    const auth = req.auth;
    if (!auth) throw new HttpError(401, 'Sign in first.');
    const job = getJob(db, (req.params as { id: string }).id);
    if (auth.kind === 'team' && job.teamId !== auth.teamId)
      throw new HttpError(404, 'Job not found.');
    const updated = applyJobEvent(ctx, job.id, 'cancel', actorOf(auth));
    return { state: updated.state };
  });

  app.get('/api/jobs/:id/files/:name', async (req, reply) => {
    const auth = req.auth;
    if (!auth) throw new HttpError(401, 'Sign in first.');
    const { id, name } = req.params as { id: string; name: string };
    const job = getJob(db, id);
    if (auth.kind === 'team' && job.teamId !== auth.teamId)
      throw new HttpError(404, 'Job not found.');
    if (!JOB_FILE_NAME.test(name)) throw new HttpError(404, 'File not found.');
    const file = ctx.storage.file(id, name);
    const info = await stat(file).catch(() => null);
    if (!info) throw new HttpError(404, 'File not found.');
    const type = name.endsWith('.stl')
      ? 'model/stl'
      : name.endsWith('.png')
        ? 'image/png'
        : 'image/jpeg';
    reply
      .header('Content-Type', type)
      .header('Content-Length', info.size)
      .header('Cache-Control', 'private, max-age=300');
    if (name.endsWith('.stl'))
      reply.header('Content-Disposition', `attachment; filename="job-${job.number}.stl"`);
    return reply.send(createReadStream(file));
  });

  // Upload: one STL plus up to four 512 × 512 PNG views rendered in the browser.
  app.post('/api/jobs', async (req) => {
    const auth = requireTeam(req);
    const active =
      db
        .select({ n: sql<number>`count(*)` })
        .from(jobs)
        .where(and(eq(jobs.teamId, auth.teamId), notInArray(jobs.state, TERMINAL)))
        .get()?.n ?? 0;
    if (active >= MAX_ACTIVE_JOBS_PER_TEAM)
      throw new HttpError(
        429,
        `Your team already has ${active} prints in progress. Wait for some to finish, or cancel one.`
      );
    if (!req.isMultipart()) throw new HttpError(400, 'Upload the model as a file.');

    const fields: Record<string, string> = {};
    const views: Buffer[] = [];
    let stlTmp: string | null = null;
    const tmpPaths: string[] = [];
    try {
      for await (const part of req.parts()) {
        if (part.type === 'field') {
          fields[part.fieldname] = String(part.value);
          continue;
        }
        if (part.fieldname === 'model' && !stlTmp) {
          if (!/\.stl$/i.test(part.filename)) {
            await part.toBuffer().catch(() => undefined);
            throw new HttpError(400, 'Only .stl files can be printed. Export your part as STL.');
          }
          stlTmp = path.join(ctx.storage.tmpDir(), `${randomUUID()}.stl`);
          tmpPaths.push(stlTmp);
          await pipeline(part.file, createWriteStream(stlTmp));
          if (part.file.truncated)
            throw new HttpError(413, `Files must be ${ctx.config.uploadLimitMb} MB or smaller.`);
        } else if (part.fieldname === 'views' && views.length < 4) {
          const bytes = await readCapped(part.file, MAX_VIEW_BYTES);
          if (!checkPng(bytes))
            throw new HttpError(
              400,
              'Preview images must be 512 × 512 PNG files. Reload the page and try again.'
            );
          views.push(bytes);
        } else {
          await part.toBuffer().catch(() => undefined);
          throw new HttpError(400, 'Unexpected file in the upload.');
        }
      }
      if (!stlTmp) throw new HttpError(400, 'Choose an STL file to upload.');
      const meta = z
        .object({
          title: z.string().trim().min(1, 'Give the print a name.').max(80),
          note: z.string().trim().max(300, 'Keep the note under 300 characters.').default(''),
          previousJobId: z.string().max(64).default(''),
          settings: z.string().max(2000).default(''),
          orientation: z.string().max(200).default(''),
          copies: z.coerce.number().int().min(1, 'Ask for at least one copy.').default(1),
        })
        .parse(fields);
      const { maxCopies } = getCourse(db);
      if (meta.copies > maxCopies)
        throw new HttpError(400, `You can ask for up to ${maxCopies} copies of one part.`);
      if (meta.previousJobId) {
        const prev = db.select().from(jobs).where(eq(jobs.id, meta.previousJobId)).get();
        if (!prev || prev.teamId !== auth.teamId || !isTerminal(prev.state))
          throw new HttpError(
            400,
            'You can only resubmit your own finished, rejected or cancelled print.'
          );
      }
      // The team's print settings, checked against the lab's limits (BUILD_SPEC 12.8).
      let chosen: unknown = ctx.studentSettings.defaults;
      if (meta.settings)
        try {
          chosen = JSON.parse(meta.settings);
        } catch {
          throw new HttpError(
            400,
            'The print settings could not be read. Reload the page and try again.'
          );
        }
      const printSettings = printSettingsSchema.parse(chosen);
      const problems = settingsProblems(printSettings, ctx.studentSettings);
      if (problems.length) throw new HttpError(400, problems.join(' '));
      // Which face goes on the plate (BUILD_SPEC 12.12); empty = the farm chooses.
      let orientation: OrientationChoice | null = null;
      if (meta.orientation) {
        let raw: unknown;
        try {
          raw = JSON.parse(meta.orientation);
        } catch {
          raw = null;
        }
        const parsed = orientationChoiceSchema.nullable().safeParse(raw);
        if (!parsed.success)
          throw new HttpError(400, 'The orientation could not be read. Pick the face again.');
        orientation = parsed.data;
      }
      const stl = await checkStl(stlTmp);
      if (!stl.ok) throw new HttpError(400, stl.reason);

      const id = randomUUID();
      const stlSize = (await stat(stlTmp)).size;
      await ctx.storage.place(stlTmp, id, 'model.stl');
      tmpPaths.length = 0;
      for (const [i, bytes] of views.entries())
        await writeFile(ctx.storage.file(id, `view-${i}.png`), bytes);
      try {
        const job = createJob(
          ctx,
          {
            teamId: auth.teamId,
            title: meta.title,
            studentNote: meta.note,
            previousJobId: meta.previousJobId || null,
            printSettings,
            orientation,
            copies: meta.copies,
            files: [
              { kind: 'stl', name: 'model.stl', size: stlSize },
              ...views.map((v, i) => ({
                kind: 'view' as const,
                name: `view-${i}.png`,
                size: v.length,
              })),
            ],
          },
          id
        );
        req.log.info({ jobId: id, teamId: auth.teamId, triangles: stl.triangles }, 'job uploaded');
        return teamJobView(db, job);
      } catch (error) {
        await ctx.storage.removeJob(id);
        throw error;
      }
    } finally {
      for (const p of tmpPaths) await rm(p, { force: true });
    }
  });
}

/** Read a small upload into memory, giving up as soon as it passes `max` bytes. */
async function readCapped(
  stream: AsyncIterable<Buffer> & { resume(): unknown },
  max: number
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > max) {
      stream.resume(); // drain the rest so the request can finish
      throw new HttpError(413, 'A preview image is too large. Reload the page and try again.');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
