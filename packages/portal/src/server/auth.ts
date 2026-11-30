// Team PIN and shared demo login (BUILD_SPEC 12.3). Sessions are random ids in a
// signed httpOnly cookie, stored server-side so they can be revoked.
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { and, eq, gt, lt, sql } from 'drizzle-orm';
import { loginFailures, sessions, type PortalDb } from './db.ts';

const scrypt = promisify(scryptCb) as (pw: string, salt: string, len: number) => Promise<Buffer>;

export async function hashPin(pin: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await scrypt(pin, salt, 64)).toString('hex')}`;
}
export async function checkPin(pin: string, stored: string | null): Promise<boolean> {
  if (!stored) return false;
  const [salt, hex] = stored.split(':');
  if (!salt || !hex) return false;
  const expected = Buffer.from(hex, 'hex');
  const actual = await scrypt(pin, salt, 64);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
/** Constant-time comparison for strings of any length (demo password, farm token). */
export function sameSecret(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export const TEAM_SESSION_DAYS = 30;
export const DEMO_SESSION_HOURS = 12;
export const SESSION_COOKIE = 'pf_session';

export type Auth =
  | { kind: 'team'; teamId: string; sessionId: string }
  | { kind: 'demo'; demoName: string; sessionId: string };

export function actorOf(auth: Auth): string {
  return auth.kind === 'team' ? `team:${auth.teamId}` : `demo:${auth.demoName}`;
}

export function createSession(
  db: PortalDb,
  now: Date,
  who: { kind: 'team'; teamId: string } | { kind: 'demo'; demoName: string }
): string {
  const id = randomBytes(32).toString('base64url');
  const ms = who.kind === 'team' ? TEAM_SESSION_DAYS * 86_400_000 : DEMO_SESSION_HOURS * 3_600_000;
  db.insert(sessions)
    .values({
      id,
      kind: who.kind,
      teamId: who.kind === 'team' ? who.teamId : null,
      demoName: who.kind === 'demo' ? who.demoName : null,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ms).toISOString(),
    })
    .run();
  return id;
}

export function readSession(db: PortalDb, id: string, now: Date): Auth | null {
  const row = db
    .select()
    .from(sessions)
    .where(and(eq(sessions.id, id), gt(sessions.expiresAt, now.toISOString())))
    .get();
  if (!row) return null;
  if (row.kind === 'team' && row.teamId) return { kind: 'team', teamId: row.teamId, sessionId: id };
  if (row.kind === 'demo' && row.demoName)
    return { kind: 'demo', demoName: row.demoName, sessionId: id };
  return null;
}

export function endSession(db: PortalDb, id: string) {
  db.delete(sessions).where(eq(sessions.id, id)).run();
}
export function endTeamSessions(db: PortalDb, teamId: string) {
  db.delete(sessions).where(eq(sessions.teamId, teamId)).run();
}
export function pruneSessions(db: PortalDb, now: Date) {
  db.delete(sessions).where(lt(sessions.expiresAt, now.toISOString())).run();
  db.delete(loginFailures)
    .where(lt(loginFailures.at, new Date(now.getTime() - 86_400_000).toISOString()))
    .run();
}

/** Failed attempts inside the window, per team (or "demo"), across all IPs. */
export function recentFailures(
  db: PortalDb,
  subject: string,
  now: Date,
  windowMinutes: number
): number {
  const since = new Date(now.getTime() - windowMinutes * 60_000).toISOString();
  return (
    db
      .select({ n: sql<number>`count(*)` })
      .from(loginFailures)
      .where(and(eq(loginFailures.subject, subject), gt(loginFailures.at, since)))
      .get()?.n ?? 0
  );
}
export function recordFailure(db: PortalDb, subject: string, now: Date) {
  db.insert(loginFailures).values({ subject, at: now.toISOString() }).run();
}
