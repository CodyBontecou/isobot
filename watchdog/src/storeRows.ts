/**
 * The runners' store copies (runner/src/storeMirror.ts, docs/runner.md#store-mirror).
 *
 * Each runner sends every row it writes to its runner.sqlite (jobs, cursors, events, triage marks, follow-ups,
 * the effect ledger and its outboxes) and they are kept here under its runner id, one row per (table, primary
 * key). A runner starting on a new disk reads its rows back in seq order. Rows are stored as the runner sent
 * them: the watchdog doesn't know the runner's schema.
 *
 * Kept free of Cloudflare APIs (it takes a small SQL interface) so it can be tested in Node.
 */

export type SqlValue = string | number | null;

/** What the Durable Object's SQLite (or node:sqlite in tests) has to offer. */
export interface Sql {
  all<T>(query: string, ...params: SqlValue[]): T[];
  run(query: string, ...params: SqlValue[]): void;
  transaction<T>(fn: () => T): T;
}

export interface StoreRow {
  tbl: string;
  /** The row's primary key, a JSON array. */
  pk: string;
  /** The row's columns, or null for a deleted row. */
  data: Record<string, unknown> | null;
}

/** A request's body (a Worker takes up to 100 MB; this is far above any batch the runner sends). */
export const STORE_BODY_LIMIT = 8_000_000;
export const STORE_PUSH_LIMIT = 1000;
/** A Durable Object SQLite value holds up to 2 MB. */
export const STORE_ROW_LIMIT = 1_900_000;
export const STORE_PULL_LIMIT = 1000;
/** A page of rows read back stops growing past this many bytes of data. */
const PULL_BYTES = 4_000_000;

export function ensureStoreRows(sql: Sql): void {
  sql.run(`CREATE TABLE IF NOT EXISTS store_rows (
    runner TEXT NOT NULL, tbl TEXT NOT NULL, pk TEXT NOT NULL, data TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (runner, tbl, pk)
  )`);
  sql.run("CREATE INDEX IF NOT EXISTS store_rows_seq ON store_rows (runner, seq)");
}

/** Parses and checks a push body; a string says what's wrong with it. */
export function parseStorePush(text: string): { runner: string; rows: StoreRow[] } | string {
  if (text.length > STORE_BODY_LIMIT) return "body too large";
  let body: { runner?: unknown; rows?: unknown };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    return "bad json";
  }
  if (!body || typeof body !== "object") return "bad json";
  if (!validRunner(body.runner)) return "bad runner";
  if (!Array.isArray(body.rows) || body.rows.length > STORE_PUSH_LIMIT) return "bad rows";
  const rows: StoreRow[] = [];
  for (const row of body.rows as unknown[]) {
    if (!row || typeof row !== "object") return "bad rows";
    const { tbl, pk, data } = row as Record<string, unknown>;
    if (typeof tbl !== "string" || !/^[a-z_]{1,40}$/.test(tbl)) return "bad table";
    if (typeof pk !== "string" || pk.length === 0 || pk.length > 2000) return "bad key";
    if (data !== null && (typeof data !== "object" || Array.isArray(data))) return "bad data";
    if (data !== null && JSON.stringify(data).length > STORE_ROW_LIMIT) return "row too large";
    rows.push({ tbl, pk, data: data as Record<string, unknown> | null });
  }
  return { runner: body.runner, rows };
}

export function validRunner(runner: unknown): runner is string {
  return typeof runner === "string" && /^[\w.-]{1,64}$/.test(runner);
}

/** Stores a batch in one transaction: each row replaces the runner's copy with a new seq, a null deletes it. */
export function pushStoreRows(sql: Sql, runner: string, rows: StoreRow[]): { ok: true; stored: number } {
  sql.transaction(() => {
    let seq = maxSeq(sql, runner);
    for (const row of rows) {
      if (row.data === null) {
        sql.run("DELETE FROM store_rows WHERE runner = ? AND tbl = ? AND pk = ?", runner, row.tbl, row.pk);
        continue;
      }
      sql.run(`INSERT INTO store_rows (runner, tbl, pk, data, seq) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (runner, tbl, pk) DO UPDATE SET data = excluded.data, seq = excluded.seq`,
      runner, row.tbl, row.pk, JSON.stringify(row.data), ++seq);
    }
  });
  return { ok: true, stored: rows.length };
}

/** A runner's rows after `after`, oldest first, a page at a time; `next` is where the next page starts. */
export function pullStoreRows(sql: Sql, runner: string, after: number, limit = STORE_PULL_LIMIT): { rows: StoreRow[]; next: number; more: boolean } {
  const take = Math.max(1, Math.min(STORE_PULL_LIMIT, Math.floor(limit) || STORE_PULL_LIMIT));
  const found = sql.all<{ tbl: string; pk: string; data: string; seq: number }>(
    "SELECT tbl, pk, data, seq FROM store_rows WHERE runner = ? AND seq > ? ORDER BY seq LIMIT ?", runner, after, take + 1);
  const rows: StoreRow[] = [];
  let next = after;
  let bytes = 0;
  for (const row of found.slice(0, take)) {
    if (rows.length && bytes + row.data.length > PULL_BYTES) break;
    rows.push({ tbl: row.tbl, pk: row.pk, data: JSON.parse(row.data) as Record<string, unknown> });
    next = row.seq;
    bytes += row.data.length;
  }
  return { rows, next, more: found.length > rows.length };
}

/** How many rows of each table a runner has here, for `runner store-mirror status`. */
export function storeSummary(sql: Sql, runner: string): { rows: number; seq: number; tables: Record<string, number> } {
  const counts = sql.all<{ tbl: string; n: number }>("SELECT tbl, count(*) AS n FROM store_rows WHERE runner = ? GROUP BY tbl ORDER BY tbl", runner);
  return {
    rows: counts.reduce((sum, row) => sum + Number(row.n), 0),
    seq: maxSeq(sql, runner),
    tables: Object.fromEntries(counts.map(row => [row.tbl, Number(row.n)])),
  };
}

function maxSeq(sql: Sql, runner: string): number {
  return Number(sql.all<{ s: number | null }>("SELECT max(seq) AS s FROM store_rows WHERE runner = ?", runner)[0]?.s ?? 0);
}
