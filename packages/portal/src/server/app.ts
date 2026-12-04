// The portal's HTTP server (BUILD_SPEC 6.2 + 12). Built as a function so tests can
// run it in-process with fastify.inject and a temporary data folder.
import { existsSync } from 'node:fs';
import path from 'node:path';
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { ZodError } from 'zod';
import {
  teamCodes,
  PRACTICE_TEAM,
  type Logger,
  type PortalConfig,
  type StudentSettingsLimits,
} from '@print-farm/shared';
import { readSession, SESSION_COOKIE, type Auth } from './auth.ts';
import { seedTeams, type PortalDb } from './db.ts';
import { JobStorage } from './files.ts';
import { HttpError, type JobDeps } from './jobs.ts';
import { registerTeamRoutes } from './routes-team.ts';
import { registerDemoRoutes } from './routes-demo.ts';
import { registerFarmRoutes } from './routes-farm.ts';

declare module 'fastify' {
  interface FastifyRequest {
    auth: Auth | null;
  }
}

export interface PortalDeps {
  config: PortalConfig;
  db: PortalDb;
  storage: JobStorage;
  log: Logger;
  now?: () => Date;
  webRoot?: string | null; // built React app; null in API-only tests
  production?: boolean;
  studentSettings: StudentSettingsLimits; // rules.yaml → studentSettings
}

export interface Ctx extends JobDeps {
  config: PortalConfig;
  storage: JobStorage;
  teams: string[];
  production: boolean;
  studentSettings: StudentSettingsLimits;
}

export function requireTeam(req: FastifyRequest): Extract<Auth, { kind: 'team' }> {
  if (req.auth?.kind !== 'team') throw new HttpError(401, 'Sign in with your team first.');
  return req.auth;
}
export function requireDemo(req: FastifyRequest): Extract<Auth, { kind: 'demo' }> {
  if (req.auth?.kind !== 'demo') throw new HttpError(401, 'Demo sign-in required.');
  return req.auth;
}

export function sessionCookie(reply: FastifyReply, ctx: Ctx, id: string, maxAgeSeconds: number) {
  reply.setCookie(SESSION_COOKIE, id, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: ctx.production,
    signed: true,
    maxAge: maxAgeSeconds,
  });
}

export async function buildApp(deps: PortalDeps) {
  const now = deps.now ?? (() => new Date());
  const production = deps.production ?? process.env.NODE_ENV === 'production';
  const teams = teamCodes(deps.config.teams.streams, deps.config.teams.letters);
  seedTeams(deps.db, [...teams, PRACTICE_TEAM]); // the practice team for lectures (BUILD_SPEC 12.15)
  await deps.storage.ensure();
  const ctx: Ctx = {
    db: deps.db,
    now,
    log: deps.log,
    publicBaseUrl: deps.config.publicBaseUrl.replace(/\/$/, ''),
    config: deps.config,
    storage: deps.storage,
    teams,
    production,
    studentSettings: deps.studentSettings,
  };

  const app = Fastify({
    loggerInstance: deps.log as FastifyBaseLogger,
    trustProxy: production, // behind cloudflared on the same machine
    bodyLimit: 2 * 1024 * 1024,
    // The farm polls every few seconds: log errors and job events, not every request.
    logController: new LogController({ disableRequestLogging: true }),
  });
  await app.register(cookie, { secret: deps.config.sessionSecret });
  await app.register(multipart, {
    limits: {
      fileSize: deps.config.uploadLimitMb * 1024 * 1024,
      files: 6,
      fields: 10,
      fieldSize: 1024 * 1024, // the farm's CheckReport JSON
    },
  });
  app.decorateRequest('auth', null);

  app.addHook('onRequest', async (req) => {
    req.auth = null;
    const raw = req.cookies[SESSION_COOKIE];
    if (raw) {
      const unsigned = req.unsignCookie(raw);
      if (unsigned.valid && unsigned.value) req.auth = readSession(deps.db, unsigned.value, now());
    }
    // CSRF: browsers can't send this custom header cross-site without a CORS
    // preflight, which this server never allows. The farm uses a bearer token instead.
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (
      mutating &&
      req.url.startsWith('/api/') &&
      !req.url.startsWith('/api/farm/') &&
      req.headers['x-portal-client'] !== 'web'
    )
      throw new HttpError(403, 'Missing client header.');
  });

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'same-origin');
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; worker-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
    );
    return payload;
  });

  app.setErrorHandler((error, req, reply) => {
    if (error instanceof HttpError)
      return reply.status(error.status).send({ error: error.message });
    if (error instanceof ZodError)
      return reply.status(400).send({
        error: error.issues.map((i) => `${i.path.join('.') || 'request'}: ${i.message}`).join('; '),
      });
    const status = (error as { statusCode?: number }).statusCode;
    if (status === 413 || (error as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE')
      return reply
        .status(413)
        .send({ error: `Files must be ${deps.config.uploadLimitMb} MB or smaller.` });
    if (status && status >= 400 && status < 500)
      return reply.status(status).send({ error: (error as Error).message });
    req.log.error({ err: error }, 'request failed');
    return reply.status(500).send({ error: 'Something went wrong. Please try again.' });
  });

  app.get('/healthz', async () => {
    deps.db.$client.prepare('SELECT 1').get();
    return { ok: true };
  });

  registerTeamRoutes(app, ctx);
  registerDemoRoutes(app, ctx);
  registerFarmRoutes(app, ctx);

  app.all('/api/*', async () => {
    throw new HttpError(404, 'Not found.');
  });

  const webRoot =
    deps.webRoot === undefined ? path.resolve(import.meta.dirname, '../../dist/web') : deps.webRoot;
  if (webRoot && existsSync(path.join(webRoot, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: webRoot,
      prefix: '/',
      index: ['index.html'],
      // Pages are always rechecked, so a rebuild never leaves phones holding a page
      // that points at deleted scripts. Built assets have content hashes in their
      // names, so they can be cached for a long time.
      cacheControl: false,
      setHeaders: (res, filePath) =>
        res.header(
          'Cache-Control',
          filePath.endsWith('.html')
            ? 'no-cache'
            : production && /[\\/]assets[\\/]/.test(filePath)
              ? 'public, max-age=31536000, immutable'
              : 'no-cache'
        ),
    });
    app.get('/demo', (_req, reply) => reply.redirect('/demo/'));
    app.get('/demo/', (_req, reply) =>
      reply.header('Cache-Control', 'no-cache').sendFile('demo.html')
    );
  } else if (webRoot !== null) {
    app.get('/', async (_req, reply) =>
      reply.type('text/plain').send('The website has not been built yet. Run: npm run portal:build')
    );
  }
  return app;
}
