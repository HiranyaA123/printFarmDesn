// Start the portal: npm run portal (reads .env, config/portal.yaml).
import path from 'node:path';
import 'dotenv/config';
import {
  assertSafeAuthMode,
  createLogger,
  loadConfig,
  portalConfigSchema,
  rulesConfigSchema,
} from '@print-farm/shared';
import { buildApp } from './app.ts';
import { pruneSessions } from './auth.ts';
import { openDb } from './db.ts';
import { JobStorage } from './files.ts';

const log = createLogger('portal');
const config = await loadConfig(
  process.env.PORTAL_CONFIG ?? path.join('config', 'portal.yaml'),
  portalConfigSchema
);
assertSafeAuthMode(config);
// Shared with the farm: the limits for what teams may choose at upload.
const rules = await loadConfig(
  process.env.RULES_CONFIG ?? path.join('config', 'rules.yaml'),
  rulesConfigSchema
);
const dataDir = path.resolve(config.paths.data);
const storage = new JobStorage(dataDir);
await storage.ensure();
const db = openDb(path.join(dataDir, 'portal.sqlite'));
const app = await buildApp({
  config,
  db,
  storage,
  log,
  studentSettings: rules.studentSettings,
});
const prune = setInterval(() => pruneSessions(db, new Date()), 3_600_000);
prune.unref();

// Listen on localhost only: students reach it through the Cloudflare Tunnel (BUILD_SPEC 12.2).
await app.listen({ port: config.port, host: process.env.PORTAL_HOST ?? '127.0.0.1' });

for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, async () => {
    await app.close();
    db.$client.close();
    process.exit(0);
  });
