import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EventData } from "./events.js";

/** issue: an ordinary approved issue; content: a content-train issue, built under the site's content policy. */
export type JobKind = "issue" | "content";

export type JobState =
  | "queued" | "blocked" | "building" | "awaiting_ci" | "pr_open" | "merged" | "released"
  | "awaiting_ship" | "shipped" | "closed" | "failed" | "stopped";

/** States a crash can interrupt; Pipeline.recover() picks them up from what the workspace kept. */
export const ACTIVE_STATES: JobState[] = ["queued", "building"];

/**
 * Something the runner will check on later, kept in SQLite so it outlives a restart and holds no build slot.
 * One per (job, kind); scheduling again replaces it.
 */
export interface FollowUp {
  jobId: string;
  kind: string;
  /** ISO time it is next due. */
  dueAt: string;
  /** ISO time it was first scheduled (for deadlines such as "give up after 90 minutes"). */
  createdAt: string;
  payload: string;
}

/**
 * A side effect in the effect ledger (Store.startEffect): `started` before it runs, `done` once its result is
 * saved. A `started` effect after a restart is one that may or may not have happened; whoever owns it decides
 * whether it's safe to run again. `interrupted` means the owner was told and it waits for them;
 * `requested` means they asked for it to run again.
 */
export type EffectStatus = "started" | "done" | "interrupted" | "requested";

export interface Effect {
  key: string;
  jobId: string | null;
  status: EffectStatus;
  /** What the effect returned (JSON), once done. */
  result: string | null;
  updatedAt: string;
}

export interface Job {
  id: string;
  owner: string;
  repo: string;
  number: number;
  title: string;
  state: JobState;
  branch: string | null;
  prNumber: number | null;
  sessionId: string | null;
  attempts: number;
  lastError: string | null;
  /** Earliest time a queued job may start (retry backoff), ISO or null. */
  notBefore: string | null;
  /** Queued to revise its open PR with the owner's notes, rather than build from scratch. */
  revising: boolean;
  kind: JobKind;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string; owner: string; repo: string; number: number; title: string; state: JobState;
  branch: string | null; pr_number: number | null; session_id: string | null; attempts: number;
  last_error: string | null; created_at: string; updated_at: string; not_before: string | null; revising: number | null; kind: string | null;
}

/** A row of this Mac's job history as sent to the other runners (history.ts): a job or an event, as JSON. */
export interface HistoryRow {
  kind: "job" | "event";
  key: string;
  at: string;
  value: string;
}

/** A history row from another runner. */
export interface PeerHistoryRow extends HistoryRow {
  runner: string;
}

/** A job as any runner last saw it: `runner` is the peer it came from, or null for this Mac's own. */
export type HistoryJob = Job & { runner: string | null };

/** The most recently updated copy of each job, newest first; this Mac's own wins a tie. */
export function latestPerJob(jobs: HistoryJob[]): HistoryJob[] {
  const best = new Map<string, HistoryJob>();
  for (const job of jobs) {
    const current = best.get(job.id);
    if (!current || job.updatedAt > current.updatedAt || (job.updatedAt === current.updatedAt && job.runner === null)) best.set(job.id, job);
  }
  return [...best.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** A row of the state the leader shares (leader.ts): a cursor, or a triage mark keyed `source␟item`. */
export interface SharedRow {
  table: "cursors" | "seen";
  key: string;
  value: string | null;
}

/**
 * Which cursors are shared, as SQL over `$key`. Not shared: anything about one job (its key holds `owner/repo#n`),
 * which lives with the Mac building it; the usage-limit pause, which is per Mac; and `shared:*`, the sync's own.
 */
const SHARED_CURSOR = "($key NOT GLOB '*#[0-9]*' AND $key NOT GLOB 'builds:*' AND $key NOT GLOB 'shared:*')";

/** Whether a cursor key is shared (the same rule as SHARED_CURSOR). */
export function sharedCursor(key: string): boolean {
  return !/#[0-9]/.test(key) && !key.startsWith("builds:") && !key.startsWith("shared:");
}

/** Local durable state. GitHub labels are the visible queue; this records progress and cursors. */
export class Store {
  private db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    // The wait comes first: everything after it, journal_mode included, may meet a lock held by another
    // process (the previous runner exiting, or a CLI command) and must wait for it rather than fail.
    this.db.exec("PRAGMA busy_timeout = 15000");
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, repo TEXT NOT NULL, number INTEGER NOT NULL,
        title TEXT NOT NULL, state TEXT NOT NULL, branch TEXT, pr_number INTEGER, session_id TEXT,
        attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cursors (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT, at TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT
      );
      CREATE TABLE IF NOT EXISTS seen (source TEXT NOT NULL, item TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (source, item));
      CREATE TABLE IF NOT EXISTS followups (
        job_id TEXT NOT NULL, kind TEXT NOT NULL, due_at TEXT NOT NULL, created_at TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (job_id, kind)
      );
      CREATE TABLE IF NOT EXISTS effects (
        key TEXT PRIMARY KEY, job_id TEXT, status TEXT NOT NULL, result TEXT, updated_at TEXT NOT NULL
      );
    `);
    const eventColumns = (this.db.prepare("PRAGMA table_info(events)").all() as { name: string }[]).map(c => c.name);
    if (!eventColumns.includes("data")) this.db.exec("ALTER TABLE events ADD COLUMN data TEXT");
    const columns = (this.db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[]).map(c => c.name);
    if (!columns.includes("not_before")) this.db.exec("ALTER TABLE jobs ADD COLUMN not_before TEXT");
    if (!columns.includes("revising")) this.db.exec("ALTER TABLE jobs ADD COLUMN revising INTEGER NOT NULL DEFAULT 0");
    if (!columns.includes("kind")) this.db.exec("ALTER TABLE jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'issue'");
    // Shared state (leader.ts): every write to a shared cursor or triage mark is noted here, newest seq last,
    // so the leader can send what changed. Job-scoped cursors (their key holds an issue id) stay on the Mac
    // that has the job, as does the usage-limit pause and the sync's own bookmark.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS shared_outbox (tbl TEXT NOT NULL, key TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (tbl, key));
      CREATE TRIGGER IF NOT EXISTS shared_cursor_insert AFTER INSERT ON cursors WHEN ${SHARED_CURSOR.replaceAll("$key", "NEW.key")}
        BEGIN INSERT INTO shared_outbox VALUES ('cursors', NEW.key, (SELECT coalesce(max(seq), 0) + 1 FROM shared_outbox)) ON CONFLICT (tbl, key) DO UPDATE SET seq = excluded.seq; END;
      CREATE TRIGGER IF NOT EXISTS shared_cursor_update AFTER UPDATE ON cursors WHEN ${SHARED_CURSOR.replaceAll("$key", "NEW.key")}
        BEGIN INSERT INTO shared_outbox VALUES ('cursors', NEW.key, (SELECT coalesce(max(seq), 0) + 1 FROM shared_outbox)) ON CONFLICT (tbl, key) DO UPDATE SET seq = excluded.seq; END;
      CREATE TRIGGER IF NOT EXISTS shared_cursor_delete AFTER DELETE ON cursors WHEN ${SHARED_CURSOR.replaceAll("$key", "OLD.key")}
        BEGIN INSERT INTO shared_outbox VALUES ('cursors', OLD.key, (SELECT coalesce(max(seq), 0) + 1 FROM shared_outbox)) ON CONFLICT (tbl, key) DO UPDATE SET seq = excluded.seq; END;
      CREATE TRIGGER IF NOT EXISTS shared_seen_insert AFTER INSERT ON seen
        BEGIN INSERT INTO shared_outbox VALUES ('seen', NEW.source || char(31) || NEW.item, (SELECT coalesce(max(seq), 0) + 1 FROM shared_outbox)) ON CONFLICT (tbl, key) DO UPDATE SET seq = excluded.seq; END;
    `);
    // Job history shared between runners (history.ts): every job and event this Mac writes is noted in
    // history_outbox and sent to the watchdog; the other runners' copies land in peer_jobs and peer_events.
    // Peer rows are only read (status, inspect, chat, the board, auto-retry), never built or followed up here.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS history_outbox (kind TEXT NOT NULL, key TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (kind, key));
      CREATE TRIGGER IF NOT EXISTS history_job_insert AFTER INSERT ON jobs
        BEGIN INSERT INTO history_outbox VALUES ('job', NEW.id, (SELECT coalesce(max(seq), 0) + 1 FROM history_outbox)) ON CONFLICT (kind, key) DO UPDATE SET seq = excluded.seq; END;
      CREATE TRIGGER IF NOT EXISTS history_job_update AFTER UPDATE ON jobs
        BEGIN INSERT INTO history_outbox VALUES ('job', NEW.id, (SELECT coalesce(max(seq), 0) + 1 FROM history_outbox)) ON CONFLICT (kind, key) DO UPDATE SET seq = excluded.seq; END;
      CREATE TRIGGER IF NOT EXISTS history_event_insert AFTER INSERT ON events
        BEGIN INSERT INTO history_outbox VALUES ('event', CAST(NEW.id AS TEXT), (SELECT coalesce(max(seq), 0) + 1 FROM history_outbox)) ON CONFLICT (kind, key) DO UPDATE SET seq = excluded.seq; END;
      CREATE TABLE IF NOT EXISTS peer_jobs (runner TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (runner, id));
      CREATE INDEX IF NOT EXISTS peer_jobs_updated ON peer_jobs (updated_at);
      CREATE TABLE IF NOT EXISTS peer_events (
        runner TEXT NOT NULL, id INTEGER NOT NULL, job_id TEXT, at TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT, data TEXT,
        PRIMARY KEY (runner, id)
      );
      CREATE INDEX IF NOT EXISTS peer_events_job ON peer_events (job_id, at);
      CREATE INDEX IF NOT EXISTS peer_events_at ON peer_events (at);
    `);
    // This runner's own state, mirrored to Cloudflare (stateMirror.ts): every write to one of its tables is
    // noted here by primary key, newest seq last, and sent within a minute, so the store can be rebuilt
    // elsewhere (`state restore`). Peer copies and the outboxes aren't mirrored: they're fetched or rebuilt.
    this.db.exec("CREATE TABLE IF NOT EXISTS mirror_outbox (tbl TEXT NOT NULL, key TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (tbl, key))");
    for (const [table, keys] of Object.entries(MIRRORED)) {
      for (const [op, row] of [["insert", "NEW"], ["update", "NEW"], ["delete", "OLD"]] as const) {
        const key = `json_array(${keys.map(k => `${row}.${k}`).join(", ")})`;
        this.db.exec(`CREATE TRIGGER IF NOT EXISTS mirror_${table}_${op} AFTER ${op.toUpperCase()} ON ${table}
          BEGIN INSERT INTO mirror_outbox VALUES ('${table}', ${key}, (SELECT coalesce(max(seq), 0) + 1 FROM mirror_outbox)) ON CONFLICT (tbl, key) DO UPDATE SET seq = excluded.seq; END;`);
      }
    }
  }

  /** Mirrored rows changed since they were last sent, oldest first: the row now, or null if it's gone. */
  mirrorChanges(limit = 500): { rows: MirrorRow[]; seq: number } {
    const outbox = this.db.prepare("SELECT tbl, key, seq FROM mirror_outbox ORDER BY seq LIMIT ?").all(limit) as { tbl: MirrorTable; key: string; seq: number }[];
    const rows = outbox.filter(entry => entry.tbl in MIRRORED).map(({ tbl, key }) => {
      const values = JSON.parse(key) as (string | number)[];
      const where = MIRRORED[tbl].map(k => `${k} = ?`).join(" AND ");
      const row = this.db.prepare(`SELECT * FROM ${tbl} WHERE ${where}`).get(...values) as Record<string, unknown> | undefined;
      return { table: tbl, key, row: row ?? null };
    });
    return { rows, seq: outbox.at(-1)?.seq ?? 0 };
  }

  /** Drops the sent entries; a row written again since was given a newer seq and stays queued. */
  mirrorSent(seq: number): void {
    this.db.prepare("DELETE FROM mirror_outbox WHERE seq <= ?").run(seq);
  }

  mirrorPending(): number {
    return Number((this.db.prepare("SELECT count(*) AS n FROM mirror_outbox").get() as { n: number }).n);
  }

  /** Queues every mirrored row: the first sync, so the copy starts complete. */
  queueMirrorAll(): void {
    this.transaction(() => {
      let seq = Number((this.db.prepare("SELECT coalesce(max(seq), 0) AS s FROM mirror_outbox").get() as { s: number }).s);
      const put = this.db.prepare("INSERT INTO mirror_outbox VALUES (?, ?, ?) ON CONFLICT (tbl, key) DO NOTHING");
      for (const [table, keys] of Object.entries(MIRRORED)) {
        for (const { key } of this.db.prepare(`SELECT json_array(${keys.join(", ")}) AS key FROM ${table}`).all() as { key: string }[]) put.run(table, key, ++seq);
      }
    });
  }

  /** No jobs and no events: a store that has never run, safe to restore into. */
  isEmpty(): boolean {
    return !this.db.prepare("SELECT 1 FROM jobs UNION ALL SELECT 1 FROM events LIMIT 1").get();
  }

  /**
   * Writes rows from the mirror into this store (`state restore`). Peer history is fetched again and every own
   * job and event is offered to the other runners again, since what was queued for them didn't survive.
   */
  restoreMirror(rows: { table: string; row: Record<string, unknown> }[]): number {
    let count = 0;
    this.transaction(() => {
      for (const { table, row } of rows) {
        if (!(table in MIRRORED)) continue;
        const columns = Object.keys(row).filter(c => /^\w+$/.test(c));
        this.db.prepare(`INSERT OR REPLACE INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
          .run(...columns.map(c => row[c] as string | number | null));
        count++;
      }
      // Restored rows are already in the mirror; the history and shared syncs start over.
      this.db.exec("DELETE FROM mirror_outbox");
      this.db.prepare("DELETE FROM cursors WHERE key IN ('shared:version', 'shared:history_version', 'shared:history_seeded')").run();
    });
    return count;
  }

  private transaction(run: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      run();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Shared rows written since they were last sent, oldest first, with the seq to acknowledge them by. */
  sharedChanges(limit = 1000): { rows: SharedRow[]; seq: number } {
    const outbox = this.db.prepare("SELECT tbl, key, seq FROM shared_outbox ORDER BY seq LIMIT ?").all(limit) as { tbl: SharedRow["table"]; key: string; seq: number }[];
    return { rows: outbox.map(({ tbl, key }) => ({ table: tbl, key, value: this.sharedValue(tbl, key) })), seq: outbox.at(-1)?.seq ?? 0 };
  }

  /** Every shared row, for seeding the shared copy from this Mac. */
  allShared(): SharedRow[] {
    const cursors = (this.db.prepare(`SELECT key, value FROM cursors WHERE ${SHARED_CURSOR.replaceAll("$key", "key")} ORDER BY key`).all() as { key: string; value: string }[])
      .map(row => ({ table: "cursors" as const, key: row.key, value: row.value }));
    const seen = (this.db.prepare("SELECT source, item, at FROM seen ORDER BY source, item").all() as { source: string; item: string; at: string }[])
      .map(row => ({ table: "seen" as const, key: `${row.source}\u001f${row.item}`, value: row.at }));
    return [...cursors, ...seen];
  }

  /** Marks changes up to `seq` as sent; a row written again since keeps its newer seq and goes next time. */
  sharedSent(rows: SharedRow[], seq: number): void {
    const done = this.db.prepare("DELETE FROM shared_outbox WHERE tbl = ? AND key = ? AND seq <= ?");
    for (const row of rows) done.run(row.table, row.key, seq);
  }

  clearSharedChanges(): void {
    this.db.exec("DELETE FROM shared_outbox");
  }

  /**
   * Takes rows from the shared copy: they replace this Mac's, and stop being changes to send. One transaction,
   * so a crash half-way leaves the old state rather than a mix.
   */
  applyShared(rows: SharedRow[]): void {
    const upsert = this.db.prepare("INSERT INTO cursors (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    const remove = this.db.prepare("DELETE FROM cursors WHERE key = ?");
    const seen = this.db.prepare("INSERT OR REPLACE INTO seen (source, item, at) VALUES (?, ?, ?)");
    const unseen = this.db.prepare("DELETE FROM seen WHERE source = ? AND item = ?");
    const sent = this.db.prepare("DELETE FROM shared_outbox WHERE tbl = ? AND key = ?");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of rows) {
        if (row.table === "cursors") {
          if (row.value === null) remove.run(row.key);
          else upsert.run(row.key, row.value);
        } else {
          const [source, ...rest] = row.key.split("\u001f");
          if (row.value === null) unseen.run(source, rest.join("\u001f"));
          else seen.run(source, rest.join("\u001f"), row.value);
        }
        sent.run(row.table, row.key);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private sharedValue(table: SharedRow["table"], key: string): string | null {
    if (table === "cursors") return this.cursor(key);
    const [source, ...rest] = key.split("\u001f");
    const row = this.db.prepare("SELECT at FROM seen WHERE source = ? AND item = ?").get(source, rest.join("\u001f")) as { at: string } | undefined;
    return row?.at ?? null;
  }

  /** Job history written since it was last sent (history.ts), oldest first, with the seq to acknowledge it by. */
  historyChanges(limit = 200): { rows: HistoryRow[]; seq: number } {
    const outbox = this.db.prepare("SELECT kind, key, seq FROM history_outbox ORDER BY seq LIMIT ?").all(limit) as { kind: HistoryRow["kind"]; key: string; seq: number }[];
    const rows: HistoryRow[] = [];
    for (const { kind, key } of outbox) {
      if (kind === "job") {
        const job = this.get(key);
        if (job) rows.push({ kind, key, at: job.updatedAt, value: JSON.stringify(job) });
      } else {
        const row = this.db.prepare("SELECT * FROM events WHERE id = ?").get(Number(key)) as EventRow | undefined;
        if (row) rows.push({ kind, key, at: row.at, value: JSON.stringify({ jobId: row.job_id, at: row.at, kind: row.kind, detail: row.detail, data: row.data }) });
      }
    }
    return { rows, seq: outbox.at(-1)?.seq ?? 0 };
  }

  /** Marks history up to `seq` as sent; a job written again since keeps its newer seq and goes next time. */
  historySent(seq: number): void {
    this.db.prepare("DELETE FROM history_outbox WHERE seq <= ?").run(seq);
  }

  /** Queues every job and the events since `sinceIso` to send: the first sync after history sharing started. */
  queueAllHistory(sinceIso: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let seq = Number((this.db.prepare("SELECT coalesce(max(seq), 0) AS s FROM history_outbox").get() as { s: number }).s);
      const put = this.db.prepare("INSERT INTO history_outbox VALUES (?, ?, ?) ON CONFLICT (kind, key) DO NOTHING");
      for (const { id } of this.db.prepare("SELECT id FROM jobs ORDER BY updated_at").all() as { id: string }[]) put.run("job", id, ++seq);
      for (const { id } of this.db.prepare("SELECT id FROM events WHERE at >= ? ORDER BY id").all(sinceIso) as { id: number }[]) put.run("event", String(id), ++seq);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Takes other runners' history (history.ts). A job row replaces that runner's older copy; events are kept once. */
  applyPeerHistory(rows: PeerHistoryRow[]): void {
    const job = this.db.prepare(`INSERT INTO peer_jobs (runner, id, data, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (runner, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at WHERE excluded.updated_at >= peer_jobs.updated_at`);
    const event = this.db.prepare("INSERT OR IGNORE INTO peer_events (runner, id, job_id, at, kind, detail, data) VALUES (?, ?, ?, ?, ?, ?, ?)");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of rows) {
        let value: Record<string, unknown>;
        try {
          value = JSON.parse(row.value) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (row.kind === "job") {
          if (typeof value.id !== "string" || typeof value.updatedAt !== "string") continue;
          job.run(row.runner, value.id, row.value, value.updatedAt);
        } else {
          const id = Number(row.key);
          if (!Number.isFinite(id) || typeof value.at !== "string" || typeof value.kind !== "string") continue;
          event.run(row.runner, id, typeof value.jobId === "string" ? value.jobId : null, value.at, value.kind,
            typeof value.detail === "string" ? value.detail : null, typeof value.data === "string" ? value.data : null);
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Every runner's jobs, newest first: this Mac's and its peers' (history.ts), one row per job, the most recently
   * updated copy winning. `runner` is null for this Mac's own. Read-only: act only on jobs from `get`/`inState`.
   */
  history(limit = 50): HistoryJob[] {
    const local = this.all(limit).map(job => ({ ...job, runner: null }));
    const peers = (this.db.prepare("SELECT runner, data FROM peer_jobs ORDER BY updated_at DESC LIMIT ?").all(limit) as { runner: string; data: string }[])
      .map(row => ({ ...(JSON.parse(row.data) as Job), runner: row.runner }));
    return latestPerJob([...local, ...peers]).slice(0, limit);
  }

  /** One job's latest copy across runners (see history). */
  historyJob(id: string): HistoryJob | null {
    const local = this.get(id);
    const peers = (this.db.prepare("SELECT runner, data FROM peer_jobs WHERE id = ?").all(id) as { runner: string; data: string }[])
      .map(row => ({ ...(JSON.parse(row.data) as Job), runner: row.runner }));
    return latestPerJob([...(local ? [{ ...local, runner: null }] : []), ...peers])[0] ?? null;
  }

  /** Jobs whose latest copy across runners is in one of `states` (see history), oldest first like inState. */
  historyInState(...states: JobState[]): HistoryJob[] {
    const marks = states.map(() => "?").join(", ");
    const ids = new Set([
      ...this.inState(...states).map(job => job.id),
      ...(this.db.prepare(`SELECT DISTINCT id FROM peer_jobs WHERE json_extract(data, '$.state') IN (${marks})`).all(...states) as { id: string }[]).map(row => row.id),
    ]);
    return [...ids].map(id => this.historyJob(id)).filter((job): job is HistoryJob => Boolean(job && states.includes(job.state)))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** One job's events on every runner, newest first, like events(). */
  historyEvents(jobId: string, limit = 20): { at: string; kind: string; detail: string | null; runner: string | null }[] {
    const local = (this.db.prepare("SELECT at, kind, detail FROM events WHERE job_id = ? ORDER BY id DESC LIMIT ?").all(jobId, limit) as { at: string; kind: string; detail: string | null }[])
      .map(event => ({ ...event, runner: null }));
    const peers = this.db.prepare("SELECT at, kind, detail, runner FROM peer_events WHERE job_id = ? ORDER BY at DESC LIMIT ?").all(jobId, limit) as { at: string; kind: string; detail: string | null; runner: string }[];
    return [...local, ...peers].sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
  }

  /** Other runners' events after `afterAt` (ISO), oldest first, for `runner inspect`. */
  peerEventsSince(afterAt: string, options: { jobId?: string; limit?: number } = {}): (StoredEvent & { runner: string })[] {
    const rows = (options.jobId
      ? this.db.prepare("SELECT * FROM peer_events WHERE at > ? AND job_id = ? ORDER BY at LIMIT ?").all(afterAt, options.jobId, options.limit ?? 500)
      : this.db.prepare("SELECT * FROM peer_events WHERE at > ? ORDER BY at LIMIT ?").all(afterAt, options.limit ?? 500)) as unknown as (EventRow & { runner: string })[];
    return rows.map(row => ({ id: row.id, jobId: row.job_id, at: row.at, kind: row.kind, detail: row.detail, data: parseData(row.data), runner: row.runner }));
  }

  /** Events of these kinds since `sinceIso` on every runner (this Mac's and its peers'), oldest first, with their typed data. */
  eventsOfKind(kinds: string[], sinceIso: string, limit = 5000): (StoredEvent & { runner: string | null })[] {
    const marks = kinds.map(() => "?").join(", ");
    const local = (this.db.prepare(`SELECT * FROM events WHERE kind IN (${marks}) AND at >= ? ORDER BY at LIMIT ?`).all(...kinds, sinceIso, limit) as unknown as EventRow[])
      .map(row => ({ id: row.id, jobId: row.job_id, at: row.at, kind: row.kind, detail: row.detail, data: parseData(row.data), runner: null }));
    const peers = (this.db.prepare(`SELECT * FROM peer_events WHERE kind IN (${marks}) AND at >= ? ORDER BY at LIMIT ?`).all(...kinds, sinceIso, limit) as unknown as (EventRow & { runner: string })[])
      .map(row => ({ id: row.id, jobId: row.job_id, at: row.at, kind: row.kind, detail: row.detail, data: parseData(row.data), runner: row.runner }));
    return [...local, ...peers].sort((a, b) => a.at.localeCompare(b.at)).slice(-limit);
  }

  /** Drops peer events older than `beforeIso`, so the copy of other runners' logs stays bounded. */
  prunePeerEvents(beforeIso: string): void {
    this.db.prepare("DELETE FROM peer_events WHERE at < ?").run(beforeIso);
  }

  /** Puts a job back in the queue to retry after `delayMs` (transient failure). */
  requeue(id: string, delayMs: number, reason: string, countAttempt = true): Job {
    const job = this.get(id);
    if (!job) throw new Error(`Job ${id} disappeared`);
    this.db.prepare("UPDATE jobs SET state = 'queued', not_before = ?, last_error = ?, attempts = ?, updated_at = ? WHERE id = ?")
      .run(new Date(Date.now() + delayMs).toISOString(), reason.slice(0, 4000), countAttempt ? job.attempts : Math.max(0, job.attempts - 1), new Date().toISOString(), id);
    this.event(id, "retry", reason);
    return this.get(id)!;
  }

  /** Queued jobs whose backoff has passed. */
  runnable(now = new Date()): Job[] {
    return this.inState("queued").filter(job => !job.notBefore || job.notBefore <= now.toISOString());
  }

  /** Global build pause (e.g. Claude usage limit) until an ISO time. */
  pausedUntil(): string | null {
    const value = this.cursor("builds:paused_until");
    return value && value > new Date().toISOString() ? value : null;
  }

  pauseBuilds(untilMs: number, reason: string): void {
    this.setCursor("builds:paused_until", new Date(untilMs).toISOString());
    this.event(null, "builds_paused", reason);
  }

  static jobId(owner: string, repo: string, number: number): string {
    return `${owner}/${repo}#${number}`.toLowerCase();
  }

  get(id: string): Job | null {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Row | undefined;
    return row ? toJob(row) : null;
  }

  /** Inserts a queued job, or re-queues a finished one that was approved again. Returns null if already active. */
  enqueue(owner: string, repo: string, number: number, title: string, kind: JobKind = "issue"): Job | null {
    const id = Store.jobId(owner, repo, number);
    const existing = this.get(id);
    const now = new Date().toISOString();
    if (existing && (ACTIVE_STATES.includes(existing.state) || ["blocked", "awaiting_ci", "pr_open", "awaiting_ship"].includes(existing.state))) return null;
    this.db.prepare(`INSERT INTO jobs (id, owner, repo, number, title, state, attempts, kind, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state = 'queued', title = excluded.title, attempts = 0, last_error = NULL,
        session_id = NULL, pr_number = NULL, branch = NULL, not_before = NULL, revising = 0, kind = excluded.kind, updated_at = excluded.updated_at`)
      .run(id, owner, repo, number, title, kind, now, now);
    // A fresh approval gets a fresh Discord card and thread.
    this.db.prepare("DELETE FROM cursors WHERE key = ?").run(`discord:${id}`);
    this.event(id, "queued", title);
    return this.get(id);
  }

  update(id: string, fields: Partial<Pick<Job, "state" | "branch" | "prNumber" | "sessionId" | "attempts" | "lastError" | "title" | "revising">>): Job {
    const columns: Record<string, string> = {
      state: "state", branch: "branch", prNumber: "pr_number", sessionId: "session_id",
      attempts: "attempts", lastError: "last_error", title: "title", revising: "revising",
    };
    // A revision lasts until the job leaves the build (PR updated, merged, failed, stopped).
    if (fields.state && !ACTIVE_STATES.includes(fields.state) && fields.revising === undefined) fields = { ...fields, revising: false };
    const before = fields.state ? this.get(id)?.state ?? null : null;
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    for (const [key, value] of Object.entries(fields)) {
      sets.push(`${columns[key]} = ?`);
      values.push(typeof value === "boolean" ? Number(value) : value as string | number | null);
    }
    sets.push("updated_at = ?");
    values.push(new Date().toISOString(), id);
    this.db.prepare(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ?`).run(...values);
    if (fields.state) this.event(id, `state:${fields.state}`, fields.lastError ?? null, { type: "state", v: 1, from: before, to: fields.state });
    const job = this.get(id);
    if (!job) throw new Error(`Job ${id} disappeared`);
    return job;
  }

  inState(...states: JobState[]): Job[] {
    const marks = states.map(() => "?").join(", ");
    return (this.db.prepare(`SELECT * FROM jobs WHERE state IN (${marks}) ORDER BY created_at`).all(...states) as unknown as Row[]).map(toJob);
  }

  /** Jobs that finished (or wait on a human after merging) within the last `hours`, newest first. */
  recentlyFinished(hours: number, limit = 10): Job[] {
    const since = new Date(Date.now() - hours * 3_600_000).toISOString();
    return (this.db.prepare(`SELECT * FROM jobs WHERE state IN ('merged', 'released', 'awaiting_ship', 'shipped', 'closed', 'failed', 'stopped')
      AND updated_at >= ? ORDER BY updated_at DESC LIMIT ?`).all(since, limit) as unknown as Row[]).map(toJob);
  }

  all(limit = 50): Job[] {
    return (this.db.prepare("SELECT * FROM jobs ORDER BY updated_at DESC LIMIT ?").all(limit) as unknown as Row[]).map(toJob);
  }

  /** Records an event: `detail` for people reading the log, `data` (events.ts) for tools such as `runner inspect`. */
  event(jobId: string | null, kind: string, detail: string | null, data?: EventData): void {
    this.db.prepare("INSERT INTO events (job_id, at, kind, detail, data) VALUES (?, ?, ?, ?, ?)")
      .run(jobId, new Date().toISOString(), kind, detail === null ? null : detail.slice(0, 4000), data ? JSON.stringify(data) : null);
  }

  events(jobId: string, limit = 20): { at: string; kind: string; detail: string | null }[] {
    return this.db.prepare("SELECT at, kind, detail FROM events WHERE job_id = ? ORDER BY id DESC LIMIT ?").all(jobId, limit) as never;
  }

  /** Events after `afterId` (all jobs, or one), oldest first, with their typed data where they have it. */
  eventsSince(afterId: number, options: { jobId?: string; limit?: number } = {}): StoredEvent[] {
    const rows = (options.jobId
      ? this.db.prepare("SELECT * FROM events WHERE id > ? AND job_id = ? ORDER BY id LIMIT ?").all(afterId, options.jobId, options.limit ?? 500)
      : this.db.prepare("SELECT * FROM events WHERE id > ? ORDER BY id LIMIT ?").all(afterId, options.limit ?? 500)) as unknown as EventRow[];
    return rows.map(row => ({ id: row.id, jobId: row.job_id, at: row.at, kind: row.kind, detail: row.detail, data: parseData(row.data) }));
  }

  /** The id of the newest event, to start following from. */
  lastEventId(): number {
    return Number((this.db.prepare("SELECT MAX(id) AS id FROM events").get() as { id: number | null }).id ?? 0);
  }

  /** Schedules (or reschedules) a follow-up; a fresh one starts its deadline clock now. */
  schedule(jobId: string, kind: string, dueAt: Date, payload: unknown, now = new Date()): void {
    this.db.prepare(`INSERT INTO followups (job_id, kind, due_at, created_at, payload) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(job_id, kind) DO UPDATE SET due_at = excluded.due_at, payload = excluded.payload`)
      .run(jobId, kind, dueAt.toISOString(), now.toISOString(), JSON.stringify(payload));
  }

  /** Moves a follow-up's next check, keeping its payload and deadline clock. */
  snooze(jobId: string, kind: string, dueAt: Date): void {
    this.db.prepare("UPDATE followups SET due_at = ? WHERE job_id = ? AND kind = ?").run(dueAt.toISOString(), jobId, kind);
  }

  /** Follow-ups due by `now`, earliest first. */
  dueFollowUps(now = new Date()): FollowUp[] {
    return (this.db.prepare("SELECT * FROM followups WHERE due_at <= ? ORDER BY due_at").all(now.toISOString()) as unknown as FollowUpRow[]).map(toFollowUp);
  }

  followUps(jobId?: string): FollowUp[] {
    const rows = jobId
      ? this.db.prepare("SELECT * FROM followups WHERE job_id = ? ORDER BY due_at").all(jobId)
      : this.db.prepare("SELECT * FROM followups ORDER BY due_at").all();
    return (rows as unknown as FollowUpRow[]).map(toFollowUp);
  }

  clearFollowUp(jobId: string, kind?: string): void {
    if (kind) this.db.prepare("DELETE FROM followups WHERE job_id = ? AND kind = ?").run(jobId, kind);
    else this.db.prepare("DELETE FROM followups WHERE job_id = ?").run(jobId);
  }

  /** Forgets a job that was never really ours (another runner won the claim). */
  forget(id: string): void {
    this.db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
    this.clearFollowUp(id);
  }

  cursor(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM cursors WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  /** Cursors whose key starts with `prefix`, oldest key first. */
  cursorsWithPrefix(prefix: string): { key: string; value: string }[] {
    return this.db.prepare("SELECT key, value FROM cursors WHERE substr(key, 1, ?) = ? ORDER BY key").all(prefix.length, prefix) as { key: string; value: string }[];
  }

  deleteCursor(key: string): void {
    this.db.prepare("DELETE FROM cursors WHERE key = ?").run(key);
  }

  setCursor(key: string, value: string): void {
    this.db.prepare("INSERT INTO cursors (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /** One side effect's ledger entry (see EffectStatus), or null if it never started. */
  effect(key: string): Effect | null {
    const row = this.db.prepare("SELECT key, job_id, status, result, updated_at FROM effects WHERE key = ?").get(key) as
      { key: string; job_id: string | null; status: EffectStatus; result: string | null; updated_at: string } | undefined;
    return row ? { key: row.key, jobId: row.job_id, status: row.status, result: row.result, updatedAt: row.updated_at } : null;
  }

  /** Records that a side effect is about to run. Call it before the effect, so a crash mid-way leaves it `started`. */
  startEffect(key: string, jobId: string | null): void {
    this.setEffect(key, jobId, "started", null);
  }

  /** Records a side effect's result. Call it right after the effect returns. */
  finishEffect(key: string, jobId: string | null, result: unknown = null): void {
    this.setEffect(key, jobId, "done", result === null ? null : JSON.stringify(result));
  }

  /** Asks for an effect to run (again): the owner said so, e.g. `runner release`. */
  requestEffect(key: string, jobId: string | null): void {
    this.setEffect(key, jobId, "requested", null);
  }

  setEffectStatus(key: string, status: EffectStatus): void {
    this.db.prepare("UPDATE effects SET status = ?, updated_at = ? WHERE key = ?").run(status, new Date().toISOString(), key);
  }

  private setEffect(key: string, jobId: string | null, status: EffectStatus, result: string | null): void {
    this.db.prepare(`INSERT INTO effects (key, job_id, status, result, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET job_id = excluded.job_id, status = excluded.status, result = excluded.result, updated_at = excluded.updated_at`)
      .run(key, jobId, status, result, new Date().toISOString());
  }

  /** Records that a triage item was handled; returns false if it was already seen. */
  markSeen(source: string, item: string): boolean {
    const result = this.db.prepare("INSERT OR IGNORE INTO seen (source, item, at) VALUES (?, ?, ?)").run(source, item, new Date().toISOString());
    return Number(result.changes) > 0;
  }

  isSeen(source: string, item: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM seen WHERE source = ? AND item = ?").get(source, item));
  }

  close(): void {
    this.db.close();
  }
}

/** The tables mirrored to Cloudflare (stateMirror.ts), with their primary keys. */
export const MIRRORED = {
  jobs: ["id"], cursors: ["key"], events: ["id"], seen: ["source", "item"], followups: ["job_id", "kind"], effects: ["key"],
} as const satisfies Record<string, readonly string[]>;
export type MirrorTable = keyof typeof MIRRORED;

/** One mirrored row: `key` is its primary key as a JSON array, `row` null once it's deleted. */
export interface MirrorRow { table: MirrorTable; key: string; row: Record<string, unknown> | null }

export interface StoredEvent {
  id: number;
  jobId: string | null;
  at: string;
  kind: string;
  detail: string | null;
  data: EventData | null;
}

interface EventRow { id: number; job_id: string | null; at: string; kind: string; detail: string | null; data: string | null }
interface FollowUpRow { job_id: string; kind: string; due_at: string; created_at: string; payload: string }

function toFollowUp(row: FollowUpRow): FollowUp {
  return { jobId: row.job_id, kind: row.kind, dueAt: row.due_at, createdAt: row.created_at, payload: row.payload };
}

function parseData(raw: string | null): EventData | null {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw) as EventData;
    return data && typeof data === "object" && typeof data.type === "string" ? data : null;
  } catch {
    return null;
  }
}

function toJob(row: Row): Job {
  return {
    id: row.id, owner: row.owner, repo: row.repo, number: row.number, title: row.title, state: row.state,
    branch: row.branch, prNumber: row.pr_number, sessionId: row.session_id, attempts: row.attempts,
    lastError: row.last_error, notBefore: row.not_before ?? null, revising: Boolean(row.revising), kind: row.kind === "content" ? "content" : "issue", createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
