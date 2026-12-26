/**
 * Builder sessions kept for a job (runner/src/sessionStore.ts, docs/runner.md#kept-builder-sessions).
 *
 * MacBook builder sessions only (cloud ones are in the sandbox Worker's R2, 30 days). One session per job: the latest. The runner sends it redacted and gzipped, base64 text; it is split into chunks
 * here because a Durable Object SQLite value holds 2 MB. Kept free of Cloudflare APIs so it can be tested in Node.
 */
import type { Sql } from "./storeRows.js";

export const SESSION_CHUNK = 1_000_000;
/** Largest base64 body taken (a 6 MB session compresses to this at most). */
export const SESSION_BODY_LIMIT = 8_500_000;
export const SESSION_DAYS = 30;

export const validJob = (job: unknown): job is string => typeof job === "string" && /^[\w.-]{1,100}\/[\w.-]{1,100}#\d{1,9}$/.test(job);
export const validSession = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id);

export function ensureSessions(sql: Sql): void {
  sql.run(`CREATE TABLE IF NOT EXISTS sessions (
    job TEXT NOT NULL, session TEXT NOT NULL, idx INTEGER NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL, bytes INTEGER NOT NULL,
    PRIMARY KEY (job, session, idx)
  )`);
}

/** Keeps `base64` as the job's session, dropping its other sessions and any older than SESSION_DAYS. */
export function putSession(sql: Sql, job: string, session: string, base64: string, now: number): void {
  sql.transaction(() => {
    sql.run("DELETE FROM sessions WHERE job = ? OR at < ?", job, now - SESSION_DAYS * 86_400_000);
    const bytes = Math.floor(base64.length * 3 / 4);
    for (let idx = 0, at = 0; at < base64.length || idx === 0; idx++, at += SESSION_CHUNK) {
      sql.run("INSERT INTO sessions (job, session, idx, data, at, bytes) VALUES (?, ?, ?, ?, ?, ?)", job, session, idx, base64.slice(at, at + SESSION_CHUNK), now, bytes);
    }
  });
}

export function getSession(sql: Sql, job: string, session: string): string | null {
  const rows = sql.all<{ data: string }>("SELECT data FROM sessions WHERE job = ? AND session = ? ORDER BY idx", job, session);
  return rows.length ? rows.map(r => r.data).join("") : null;
}

export function latestSession(sql: Sql, job: string): { sessionId: string; bytes: number; at: string } | null {
  const row = sql.all<{ session: string; at: number; bytes: number }>("SELECT session, at, bytes FROM sessions WHERE job = ? AND idx = 0 ORDER BY at DESC LIMIT 1", job)[0];
  return row ? { sessionId: row.session, bytes: Number(row.bytes), at: new Date(Number(row.at)).toISOString() } : null;
}
