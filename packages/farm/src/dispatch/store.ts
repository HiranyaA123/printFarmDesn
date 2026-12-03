// The farm's own database (BUILD_SPEC 2.1): plate-clear flags and plates, so a
// restart never forgets that a plate is occupied.
import Database from 'better-sqlite3';

export interface PrinterFlags {
  plateClear: boolean;
  setBy: string | null; // "demo:<name>" | "arm:<cycleId>" | null
  setAt: string | null;
  paused: boolean;
  /** Out of service (a demo turned it off): no new jobs, no offline alerts. */
  disabled: boolean;
}

/** A printer a demo added from the portal (farm.yaml printers are never stored here). */
export interface AddedPrinter {
  id: string;
  name: string;
  host: string;
  serial: string;
  accessCode: string;
  armEnabled: boolean;
  useAms: boolean;
  driver: 'bambu' | 'sim';
  addedBy: string;
  addedAt: string;
}

export type PlateStatus =
  | 'dispatching'
  | 'printing'
  | 'cooling' // finished; waiting for the bed to cool before the arm
  | 'clearing' // arm cycle in progress
  | 'awaiting_confirm' // arm says clear; a demo must confirm (requireDemoConfirm)
  | 'needs_demo'
  | 'finished'
  | 'failed';
export const ACTIVE_PLATE: PlateStatus[] = [
  'dispatching',
  'printing',
  'cooling',
  'clearing',
  'awaiting_confirm',
  'needs_demo',
];
const ACTIVE_SQL = ACTIVE_PLATE.map((s) => `'${s}'`).join(',');

export interface PlateRow {
  id: string;
  printerId: string;
  status: PlateStatus;
  jobIds: string[];
  layout: unknown;
  createdAt: string;
  startedAt: string | null;
  reason: string | null;
  cycleId: string | null;
}

export class FarmStore {
  readonly db: Database.Database;
  constructor(file: string) {
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS printers (id TEXT PRIMARY KEY, plate_clear INTEGER NOT NULL DEFAULT 0,
        set_by TEXT, set_at TEXT, paused INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS plates (id TEXT PRIMARY KEY, printer_id TEXT NOT NULL, status TEXT NOT NULL,
        job_ids TEXT NOT NULL, layout TEXT NOT NULL, created_at TEXT NOT NULL, started_at TEXT, reason TEXT);
      CREATE INDEX IF NOT EXISTS plates_printer ON plates(printer_id, status);
      CREATE TABLE IF NOT EXISTS observations (id INTEGER PRIMARY KEY AUTOINCREMENT, printer_id TEXT NOT NULL,
        expect TEXT NOT NULL, camera_clear INTEGER NOT NULL, agree INTEGER NOT NULL, at TEXT NOT NULL);`);
    const cols = this.db.prepare('PRAGMA table_info(plates)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'cycle_id'))
      this.db.exec('ALTER TABLE plates ADD COLUMN cycle_id TEXT');
    const pcols = this.db.prepare('PRAGMA table_info(printers)').all() as Array<{ name: string }>;
    if (!pcols.some((c) => c.name === 'disabled'))
      this.db.exec('ALTER TABLE printers ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0');
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS added_printers (id TEXT PRIMARY KEY, name TEXT NOT NULL,
      host TEXT NOT NULL, serial TEXT NOT NULL, access_code TEXT NOT NULL, arm_enabled INTEGER NOT NULL,
      use_ams INTEGER NOT NULL, driver TEXT NOT NULL, added_by TEXT NOT NULL, added_at TEXT NOT NULL)`);
  }

  flags(printerId: string): PrinterFlags {
    this.db.prepare('INSERT OR IGNORE INTO printers (id) VALUES (?)').run(printerId); // unknown printer: NOT clear
    const r = this.db.prepare('SELECT * FROM printers WHERE id = ?').get(printerId) as {
      plate_clear: number;
      set_by: string | null;
      set_at: string | null;
      paused: number;
      disabled: number;
    };
    return {
      plateClear: r.plate_clear === 1,
      setBy: r.set_by,
      setAt: r.set_at,
      paused: r.paused === 1,
      disabled: r.disabled === 1,
    };
  }

  setDisabled(printerId: string, disabled: boolean) {
    this.flags(printerId);
    this.db
      .prepare('UPDATE printers SET disabled = ? WHERE id = ?')
      .run(disabled ? 1 : 0, printerId);
  }

  addedPrinters(): AddedPrinter[] {
    return (
      this.db.prepare('SELECT * FROM added_printers ORDER BY added_at').all() as Array<{
        id: string;
        name: string;
        host: string;
        serial: string;
        access_code: string;
        arm_enabled: number;
        use_ams: number;
        driver: 'bambu' | 'sim';
        added_by: string;
        added_at: string;
      }>
    ).map((r) => ({
      id: r.id,
      name: r.name,
      host: r.host,
      serial: r.serial,
      accessCode: r.access_code,
      armEnabled: r.arm_enabled === 1,
      useAms: r.use_ams === 1,
      driver: r.driver,
      addedBy: r.added_by,
      addedAt: r.added_at,
    }));
  }

  addPrinter(p: AddedPrinter) {
    this.db
      .prepare(
        'INSERT INTO added_printers (id, name, host, serial, access_code, arm_enabled, use_ams, driver, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        p.id,
        p.name,
        p.host,
        p.serial,
        p.accessCode,
        p.armEnabled ? 1 : 0,
        p.useAms ? 1 : 0,
        p.driver,
        p.addedBy,
        p.addedAt
      );
    // A new printer starts NOT clear (safety invariant 3): a demo confirms the plate first.
    this.setPlateClear(p.id, false, null, new Date(p.addedAt));
  }

  removePrinter(id: string) {
    this.db.prepare('DELETE FROM added_printers WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM printers WHERE id = ?').run(id);
  }

  /** Safety invariant 3: true only with a demo or arm provenance. */
  setPlateClear(printerId: string, clear: boolean, by: string | null, at: Date) {
    if (clear && !(by && /^(demo:.+|arm:.+)$/.test(by)))
      throw new Error('A plate can only be marked clear by a demo or the arm.');
    this.flags(printerId);
    this.db
      .prepare('UPDATE printers SET plate_clear = ?, set_by = ?, set_at = ? WHERE id = ?')
      .run(clear ? 1 : 0, clear ? by : null, clear ? at.toISOString() : null, printerId);
  }

  setPaused(printerId: string, paused: boolean) {
    this.flags(printerId);
    this.db.prepare('UPDATE printers SET paused = ? WHERE id = ?').run(paused ? 1 : 0, printerId);
  }

  activePlate(printerId: string): PlateRow | null {
    const r = this.db
      .prepare(
        `SELECT * FROM plates WHERE printer_id = ? AND status IN (${ACTIVE_SQL}) ORDER BY created_at DESC LIMIT 1`
      )
      .get(printerId);
    return r ? this.#row(r) : null;
  }

  activeJobIds(): Set<string> {
    const rows = this.db
      .prepare(`SELECT job_ids FROM plates WHERE status IN (${ACTIVE_SQL})`)
      .all() as Array<{ job_ids: string }>;
    return new Set(rows.flatMap((r) => JSON.parse(r.job_ids) as string[]));
  }

  createPlate(p: Omit<PlateRow, 'startedAt' | 'reason' | 'cycleId'>) {
    this.db
      .prepare(
        'INSERT INTO plates (id, printer_id, status, job_ids, layout, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(
        p.id,
        p.printerId,
        p.status,
        JSON.stringify(p.jobIds),
        JSON.stringify(p.layout),
        p.createdAt
      );
  }

  updatePlate(
    id: string,
    patch: Partial<Pick<PlateRow, 'status' | 'startedAt' | 'reason' | 'jobIds' | 'cycleId'>>
  ) {
    const cur = this.plate(id);
    if (!cur) throw new Error(`plate ${id} not found`);
    const next = { ...cur, ...patch };
    this.db
      .prepare(
        'UPDATE plates SET status = ?, started_at = ?, reason = ?, job_ids = ?, cycle_id = ? WHERE id = ?'
      )
      .run(next.status, next.startedAt, next.reason, JSON.stringify(next.jobIds), next.cycleId, id);
  }

  plate(id: string): PlateRow | null {
    const r = this.db.prepare('SELECT * FROM plates WHERE id = ?').get(id);
    return r ? this.#row(r) : null;
  }

  plateByCycle(cycleId: string): PlateRow | null {
    const r = this.db.prepare('SELECT * FROM plates WHERE cycle_id = ?').get(cycleId);
    return r ? this.#row(r) : null;
  }

  /** Advisory mode: camera vs demo. "part" is asked right after FINISH, "empty" after Plate cleared. */
  recordObservation(printerId: string, expect: 'part' | 'empty', cameraClear: boolean, at: Date) {
    const agree = (expect === 'empty') === cameraClear;
    this.db
      .prepare(
        'INSERT INTO observations (printer_id, expect, camera_clear, agree, at) VALUES (?, ?, ?, ?, ?)'
      )
      .run(printerId, expect, cameraClear ? 1 : 0, agree ? 1 : 0, at.toISOString());
  }

  /** Rolling agreement over the last 50 observations, or null before any. */
  agreementRate(): number | null {
    const r = this.db
      .prepare(
        'SELECT AVG(agree) AS rate, COUNT(*) AS n FROM (SELECT agree FROM observations ORDER BY id DESC LIMIT 50)'
      )
      .get() as { rate: number | null; n: number };
    return r.n ? r.rate : null;
  }

  close() {
    this.db.close();
  }

  #row(r: unknown): PlateRow {
    const x = r as {
      id: string;
      printer_id: string;
      status: PlateStatus;
      job_ids: string;
      layout: string;
      created_at: string;
      started_at: string | null;
      reason: string | null;
      cycle_id: string | null;
    };
    return {
      id: x.id,
      printerId: x.printer_id,
      status: x.status,
      jobIds: JSON.parse(x.job_ids),
      layout: JSON.parse(x.layout),
      createdAt: x.created_at,
      startedAt: x.started_at,
      reason: x.reason,
      cycleId: x.cycle_id ?? null,
    };
  }
}
