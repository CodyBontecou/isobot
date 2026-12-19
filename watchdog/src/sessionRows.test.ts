import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ensureSessions, getSession, latestSession, putSession, SESSION_CHUNK, validJob } from "./sessionRows.js";
import type { Sql } from "./storeRows.js";

function sql(): Sql {
  const db = new DatabaseSync(":memory:");
  const s: Sql = {
    all: <T>(query: string, ...params: (string | number | null)[]) => db.prepare(query).all(...params) as T[],
    run: (query, ...params) => void db.prepare(query).run(...params),
    transaction: fn => { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } },
  };
  ensureSessions(s);
  return s;
}

const A = "7a1d6c8e-1111-4c4c-9a9a-0123456789ab";
const B = "7a1d6c8e-2222-4c4c-9a9a-0123456789ab";
const JOB = "o/r#5";
const DAY = 86_400_000;

test("a session is stored in chunks and read back whole; a job keeps only its latest", () => {
  const db = sql();
  const big = "A".repeat(SESSION_CHUNK * 2 + 10);
  putSession(db, JOB, A, big, 1000);
  assert.equal(getSession(db, JOB, A), big);
  assert.deepEqual(latestSession(db, JOB)?.sessionId, A);
  putSession(db, JOB, B, "QUJD", 2000);
  assert.equal(getSession(db, JOB, A), null, "the older session is dropped");
  assert.equal(getSession(db, JOB, B), "QUJD");
  assert.equal(latestSession(db, "o/r#6"), null);
});

test("sessions older than the retention are dropped on the next save", () => {
  const db = sql();
  putSession(db, "o/r#1", A, "QUJD", 1000);
  putSession(db, "o/r#2", B, "QUJD", 1000 + 61 * DAY);
  assert.equal(latestSession(db, "o/r#1"), null);
  assert.ok(latestSession(db, "o/r#2"));
  assert.ok(validJob(JOB) && !validJob("../x"));
});
