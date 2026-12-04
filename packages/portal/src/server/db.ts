// Portal database: SQLite through Drizzle (BUILD_SPEC 2.1). Metadata only; model
// files live on disk (12.2). Migrations are plain SQL, applied in order at startup.
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import type {
  CheckReport,
  JobEvent,
  JobState,
  OrientationChoice,
  PrintSettings,
} from '@print-farm/shared';

export const teams = sqliteTable('teams', {
  id: text('id').primaryKey(),
  pinHash: text('pin_hash'),
  pinSetAt: text('pin_set_at'),
  updatesSeenAt: text('updates_seen_at'), // the team's updates feed was last read
});

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  kind: text('kind', { enum: ['team', 'demo'] }).notNull(),
  teamId: text('team_id'),
  demoName: text('demo_name'),
  createdAt: text('created_at').notNull(),
  expiresAt: text('expires_at').notNull(),
});

export const loginFailures = sqliteTable('login_failures', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  subject: text('subject').notNull(), // team id, or "demo"
  at: text('at').notNull(),
});

export interface DemoDecision {
  by: string;
  at: string;
  decision: 'approved' | 'rejected';
  message: string;
}

export const jobs = sqliteTable('jobs', {
  id: text('id').primaryKey(),
  number: integer('number').notNull().unique(), // shown to people: "#123"
  teamId: text('team_id').notNull(),
  title: text('title').notNull(),
  studentNote: text('student_note').notNull(),
  contactEmail: text('contact_email'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  state: text('state').$type<JobState>().notNull(),
  previousJobId: text('previous_job_id'),
  printSettings: text('print_settings', { mode: 'json' }).$type<PrintSettings>(),
  /** The face the team wants on the plate; null = the farm chooses (BUILD_SPEC 12.12). */
  orientation: text('orientation', { mode: 'json' }).$type<OrientationChoice>(),
  checkReport: text('check_report', { mode: 'json' }).$type<CheckReport>(),
  chosenCandidateId: text('chosen_candidate_id'),
  demoDecision: text('demo_decision', { mode: 'json' }).$type<DemoDecision>(),
  approvedAt: text('approved_at'),
  plateId: text('plate_id'),
  printerId: text('printer_id'),
  failureReason: text('failure_reason'),
  /** How many of this part to print, all on one plate (BUILD_SPEC 12.15). */
  copies: integer('copies').notNull().default(1),
});
export type JobRow = typeof jobs.$inferSelect;

export const jobHistory = sqliteTable('job_history', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  jobId: text('job_id').notNull(),
  state: text('state').$type<JobState>().notNull(),
  event: text('event').$type<JobEvent | 'created'>().notNull(),
  at: text('at').notNull(),
  by: text('by').notNull(),
  reason: text('reason'),
});

export const jobFiles = sqliteTable('job_files', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  jobId: text('job_id').notNull(),
  kind: text('kind', { enum: ['stl', 'view', 'thumbnail', 'photo', 'oriented'] }).notNull(),
  name: text('name').notNull(), // file name inside data/jobs/<jobId>/
  size: integer('size').notNull(),
  createdAt: text('created_at').notNull(),
});

export const COMMAND_TYPES = [
  'plate_cleared',
  'pause',
  'resume',
  'confirm_clear',
  'disable', // out of service (BUILD_SPEC 12.12)
  'enable',
  'add_printer', // payload: NewPrinter; the access code is scrubbed once the farm has it
  'remove_printer', // only printers added from the portal
] as const;
export type CommandType = (typeof COMMAND_TYPES)[number];
export const commands = sqliteTable('commands', {
  id: text('id').primaryKey(),
  type: text('type').$type<CommandType>().notNull(),
  printerId: text('printer_id').notNull(),
  by: text('by').notNull(),
  createdAt: text('created_at').notNull(),
  ackedAt: text('acked_at'),
  ok: integer('ok', { mode: 'boolean' }),
  message: text('message'),
  payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>(),
});

export const farmStatus = sqliteTable('farm_status', {
  id: integer('id').primaryKey(),
  snapshot: text('snapshot', { mode: 'json' }).notNull(),
  updatedAt: text('updated_at').notNull(),
});

/** Course settings demos change on the Settings page (BUILD_SPEC 12.15): one JSON row per key. */
export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).notNull(),
  updatedAt: text('updated_at').notNull(),
  updatedBy: text('updated_by').notNull(),
});

export const activity = sqliteTable('activity', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  at: text('at').notNull(),
  actor: text('actor').notNull(), // "team:4L", "demo:Sam", "farm", "system"
  action: text('action').notNull(),
  target: text('target').notNull(),
  detail: text('detail', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
});

const MIGRATIONS: string[] = [
  `CREATE TABLE teams (id TEXT PRIMARY KEY, pin_hash TEXT, pin_set_at TEXT);
   CREATE TABLE sessions (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('team','demo')),
     team_id TEXT REFERENCES teams(id), demo_name TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
   CREATE INDEX sessions_team ON sessions(team_id);
   CREATE TABLE login_failures (id INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT NOT NULL, at TEXT NOT NULL);
   CREATE INDEX login_failures_subject ON login_failures(subject, at);
   CREATE TABLE jobs (id TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, team_id TEXT NOT NULL REFERENCES teams(id),
     title TEXT NOT NULL, student_note TEXT NOT NULL, contact_email TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
     state TEXT NOT NULL, previous_job_id TEXT REFERENCES jobs(id), check_report TEXT, chosen_candidate_id TEXT,
     demo_decision TEXT, approved_at TEXT, plate_id TEXT, printer_id TEXT, failure_reason TEXT);
   CREATE INDEX jobs_team ON jobs(team_id, created_at);
   CREATE INDEX jobs_state ON jobs(state, created_at);
   CREATE TABLE job_history (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL REFERENCES jobs(id),
     state TEXT NOT NULL, event TEXT NOT NULL, at TEXT NOT NULL, by TEXT NOT NULL, reason TEXT);
   CREATE INDEX job_history_job ON job_history(job_id, id);
   CREATE TABLE job_files (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL REFERENCES jobs(id),
     kind TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL, UNIQUE(job_id, name));
   CREATE TABLE commands (id TEXT PRIMARY KEY, type TEXT NOT NULL, printer_id TEXT NOT NULL, by TEXT NOT NULL,
     created_at TEXT NOT NULL, acked_at TEXT, ok INTEGER, message TEXT);
   CREATE TABLE farm_status (id INTEGER PRIMARY KEY CHECK(id = 1), snapshot TEXT NOT NULL, updated_at TEXT NOT NULL);
   CREATE TABLE activity (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL,
     action TEXT NOT NULL, target TEXT NOT NULL, detail TEXT NOT NULL);
   CREATE INDEX activity_at ON activity(at);`,
  // 2: settings chosen by the team at upload (BUILD_SPEC 12.8)
  `ALTER TABLE jobs ADD COLUMN print_settings TEXT;`,
  // 3: team updates feed instead of emails (BUILD_SPEC 12.3); contact_email is no longer used
  `ALTER TABLE teams ADD COLUMN updates_seen_at TEXT;`,
  // 4: team-picked orientation; details for add-printer commands (BUILD_SPEC 12.12)
  `ALTER TABLE jobs ADD COLUMN orientation TEXT;
   ALTER TABLE commands ADD COLUMN payload TEXT;`,
  // 5: copies per job; course settings (BUILD_SPEC 12.15)
  `ALTER TABLE jobs ADD COLUMN copies INTEGER NOT NULL DEFAULT 1;
   CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL,
     updated_by TEXT NOT NULL);`,
];

export type PortalDb = BetterSQLite3Database & { $client: Database.Database };

export function openDb(file: string): PortalDb {
  const sqlite = new Database(file);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  const version = sqlite.pragma('user_version', { simple: true }) as number;
  for (let v = version; v < MIGRATIONS.length; v++)
    sqlite.transaction(() => {
      sqlite.exec(MIGRATIONS[v]!);
      sqlite.pragma(`user_version = ${v + 1}`);
    })();
  return drizzle(sqlite) as PortalDb;
}

/** Make sure every configured team exists (never deletes teams or their jobs). */
export function seedTeams(db: PortalDb, ids: string[]) {
  const insert = db.$client.prepare('INSERT OR IGNORE INTO teams (id) VALUES (?)');
  db.$client.transaction(() => ids.forEach((id) => insert.run(id)))();
}
