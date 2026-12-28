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

/**
 * Queued work that idle-only duties (auto-retry, PR pursuit) should step aside for. A blocked job waits on its
 * dependencies, and a queued one whose repository already builds a job of its kind waits on that build (cloud builds
 * run one content and one issue job per repository): neither would start sooner, so neither keeps every other
 * repository's retries and pursuits waiting. The same goes for a parity job on a runner already at `maxParityBuilds`
 * (config.parity.maxBuilds). With `parityOnMacs` (config.parity.executor) no parity job counts: those wait for a
 * Mac's own slot, which the cloud work these duties start doesn't take.
 */
export function pendingWork(store: { historyInState(...states: JobState[]): HistoryJob[] }, maxParityBuilds = Infinity, parityOnMacs = false): HistoryJob[] {
  const lane = (job: HistoryJob) => `${job.owner}/${job.repo} ${job.kind === "content" ? "content" : "issue"}`.toLowerCase();
  const active = store.historyInState("building");
  const building = new Set(active.map(lane));
  const parityFull = (runner: string | null) => active.filter(job => job.runner === runner && isParityJob(job)).length >= maxParityBuilds;
  return store.historyInState("queued").filter(job => !building.has(lane(job)) && !(isParityJob(job) && (parityOnMacs || parityFull(job.runner))));
}

/** Whether a job builds an issue the parity audit opened, by the title it gives them (parity.ts `file`). */
export function isParityJob(job: Pick<Job, "title">): boolean {
  return /^(?:iOS|Android) parity: /.test(job.title);
}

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

/**
 * The tables the store mirror keeps in the watchdog (storeMirror.ts), each with its primary key. A new durable
 * table is one line here. Not mirrored: peer_jobs and peer_events (other runners' history, fetched again from
 * the watchdog after a restore), the journal itself and its state.
 */
export const MIRROR_TABLES: readonly { name: string; key: readonly string[] }[] = [
  { name: "jobs", key: ["id"] },
  { name: "cursors", key: ["key"] },
  { name: "events", key: ["id"] },
  { name: "seen", key: ["source", "item"] },
  { name: "followups", key: ["job_id", "kind"] },
  { name: "effects", key: ["key"] },
  { name: "shared_outbox", key: ["tbl", "key"] },
  { name: "history_outbox", key: ["kind", "key"] },
];

/** A journaled write: the row's table, primary key (a JSON array) and current values, null once deleted. */
export interface MirrorChange {
  tbl: string;
  pk: string;
  seq: number;
  data: Record<string, unknown> | null;
}

/** A row of the watchdog's copy, as restored. */
export interface MirrorRow {
  tbl: string;
  pk: string;
  data: Record<string, unknown> | null;
}

/** history.ts's bookmark in the other runners' history; cleared by a restore so it fetches all of it again. */
const PEER_HISTORY_VERSION_KEY = "shared:history_version";
/** How far a restore moves the next event id past the last restored one (see restoreMirror). */
const RESTORED_EVENT_ID_GAP = 10_000;

/** The journal triggers for one mirrored table: insert, update (old and new key) and delete. */
function mirrorTriggers(table: { name: string; key: readonly string[] }): string {
  const note = (row: "NEW" | "OLD") => `INSERT INTO mirror_journal (tbl, pk, seq)
      VALUES ('${table.name}', json_array(${table.key.map(column => `${row}.${column}`).join(", ")}), (SELECT coalesce(max(seq), 0) + 1 FROM mirror_journal))
      ON CONFLICT (tbl, pk) DO UPDATE SET seq = excluded.seq;`;
  const when = "WHEN (SELECT journaling FROM mirror_state WHERE id = 1) = 1";
  return `
    CREATE TRIGGER IF NOT EXISTS mirror_${table.name}_insert AFTER INSERT ON ${table.name} ${when} BEGIN ${note("NEW")} END;
    CREATE TRIGGER IF NOT EXISTS mirror_${table.name}_update AFTER UPDATE ON ${table.name} ${when} BEGIN ${note("OLD")} ${note("NEW")} END;
    CREATE TRIGGER IF NOT EXISTS mirror_${table.name}_delete AFTER DELETE ON ${table.name} ${when} BEGIN ${note("OLD")} END;`;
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
    // The token budget reads its usage records by kind (eventsOfKind).
    this.db.exec("CREATE INDEX IF NOT EXISTS events_kind ON events (kind, at)");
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
      CREATE INDEX IF NOT EXISTS peer_events_kind ON peer_events (kind, at);
    `);
    // Store mirror (storeMirror.ts, docs/runner.md#store-mirror): while journaling is on, every write to a durable
    // table notes its primary key here, newest seq last, and the mirror sends the row's current value (or its
    // deletion) to the watchdog. Journaling is a flag in the database, not in one process, so a CLI command
    // writing while the runner mirrors is journaled too. A restore turns it off while it loads rows that are
    // already in the watchdog.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mirror_journal (tbl TEXT NOT NULL, pk TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (tbl, pk));
      CREATE INDEX IF NOT EXISTS mirror_journal_seq ON mirror_journal (seq);
      CREATE TABLE IF NOT EXISTS mirror_state (
        id INTEGER PRIMARY KEY CHECK (id = 1), journaling INTEGER NOT NULL DEFAULT 0, pushed_at TEXT, error TEXT, restored_at TEXT
      );
      INSERT OR IGNORE INTO mirror_state (id, journaling) VALUES (1, 0);
      ${MIRROR_TABLES.map(mirrorTriggers).join("\n")}
    `);
    // Shadow answers from a decision model (decisions.ts, docs/runner.md#decision-model): one row per question set
    // asked about a subject (a job's severity, a triage item, one auto-retry), with the decision isobot actually
    // went by beside it (`baseline`). Kept on this Mac only: not mirrored, not shared, never sent to the board.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS decisions (
        kind TEXT NOT NULL, subject TEXT NOT NULL, job_id TEXT, at TEXT NOT NULL,
        model TEXT, answers TEXT, error TEXT, cost REAL, latency_ms INTEGER,
        baseline TEXT, baseline_at TEXT,
        PRIMARY KEY (kind, subject)
      );
    `);
  }

  /** Whether writes are being journaled for the store mirror. */
  mirrorJournaling(): boolean {
    return Boolean((this.db.prepare("SELECT journaling FROM mirror_state WHERE id = 1").get() as { journaling: number } | undefined)?.journaling);
  }

  /**
   * Turns journaling on or off. Turning it on queues every row (a full first copy, see queueAllForMirror) and
   * returns how many; turning it off forgets the journal, since the watchdog's copy stops being kept up to date.
   */
  setMirrorJournaling(on: boolean): number {
    if (on === this.mirrorJournaling()) return 0;
    if (!on) {
      this.db.exec("UPDATE mirror_state SET journaling = 0; DELETE FROM mirror_journal");
      return 0;
    }
    return this.transaction(() => {
      this.db.exec("UPDATE mirror_state SET journaling = 1");
      return this.queueAllForMirror();
    });
  }

  /** Queues every row of every mirrored table to send (`store-mirror seed`). Returns how many were queued. */
  queueAllForMirror(): number {
    return this.transaction(() => {
      let seq = this.mirrorSeq();
      const put = this.db.prepare("INSERT INTO mirror_journal (tbl, pk, seq) VALUES (?, ?, ?) ON CONFLICT (tbl, pk) DO UPDATE SET seq = excluded.seq");
      let queued = 0;
      for (const table of MIRROR_TABLES) {
        const keys = this.db.prepare(`SELECT json_array(${table.key.join(", ")}) AS pk FROM ${table.name}`).all() as { pk: string }[];
        for (const { pk } of keys) put.run(table.name, pk, ++seq);
        queued += keys.length;
      }
      return queued;
    });
  }

  /** Journaled writes, oldest first, each with the row's current values (null: it was deleted). */
  mirrorChanges(limit = 500): MirrorChange[] {
    const entries = this.db.prepare("SELECT tbl, pk, seq FROM mirror_journal ORDER BY seq LIMIT ?").all(limit) as { tbl: string; pk: string; seq: number }[];
    return entries.map(entry => ({ ...entry, data: this.mirrorRow(entry.tbl, entry.pk) }));
  }

  /**
   * Forgets journal entries the watchdog has stored. Only entries still at the seq that was sent: a row written
   * again meanwhile has a newer seq and goes in the next batch.
   */
  mirrorAcked(changes: { tbl: string; pk: string; seq: number }[]): void {
    const done = this.db.prepare("DELETE FROM mirror_journal WHERE tbl = ? AND pk = ? AND seq = ?");
    this.transaction(() => {
      for (const change of changes) done.run(change.tbl, change.pk, change.seq);
    });
  }

  /** How many rows wait to be mirrored, and how the last push went. */
  mirrorStatus(): { journaling: boolean; backlog: number; pushedAt: string | null; error: string | null; restoredAt: string | null } {
    const state = this.db.prepare("SELECT journaling, pushed_at, error, restored_at FROM mirror_state WHERE id = 1").get() as
      { journaling: number; pushed_at: string | null; error: string | null; restored_at: string | null };
    const backlog = Number((this.db.prepare("SELECT count(*) AS n FROM mirror_journal").get() as { n: number }).n);
    return { journaling: Boolean(state.journaling), backlog, pushedAt: state.pushed_at, error: state.error, restoredAt: state.restored_at };
  }

  /** Records how a push went, for `doctor` and `store-mirror status` (other processes). */
  setMirrorResult(result: { pushedAt: string } | { error: string }): void {
    if ("pushedAt" in result) this.db.prepare("UPDATE mirror_state SET pushed_at = ?, error = NULL").run(result.pushedAt);
    else this.db.prepare("UPDATE mirror_state SET error = ?").run(result.error.slice(0, 500));
  }

  /** Whether this is a new disk: no jobs, cursors or events. Only such a store may be restored. */
  freshForRestore(): boolean {
    return !this.db.prepare("SELECT 1 FROM jobs LIMIT 1").get() && !this.db.prepare("SELECT 1 FROM cursors LIMIT 1").get()
      && !this.db.prepare("SELECT 1 FROM events LIMIT 1").get();
  }

  /**
   * Loads rows from the watchdog's copy into a fresh store, in one transaction, without journaling them (they are
   * the watchdog's already). Events keep their ids. The outboxes are loaded last: loading jobs, events and
   * cursors fills them through their own triggers, and that would send restored rows to the history and the
   * shared state as if they were new. After it, journaling is on.
   */
  restoreMirror(rows: MirrorRow[]): number {
    if (!this.freshForRestore()) throw new Error("refusing to restore into a store that already has jobs, cursors or events");
    const columns = new Map(MIRROR_TABLES.map(table => [table.name, new Set(
      (this.db.prepare(`PRAGMA table_info(${table.name})`).all() as { name: string }[]).map(column => column.name))]));
    const outboxes = new Set<string>(["shared_outbox", "history_outbox"]);
    const ordered = [...rows.filter(row => !outboxes.has(row.tbl)), ...rows.filter(row => outboxes.has(row.tbl))];
    let restored = 0;
    this.transaction(() => {
      this.db.exec("UPDATE mirror_state SET journaling = 0");
      let outboxesCleared = false;
      for (const row of ordered) {
        const known = columns.get(row.tbl);
        if (!known || !row.data) continue;
        if (outboxes.has(row.tbl) && !outboxesCleared) {
          this.db.exec("DELETE FROM shared_outbox; DELETE FROM history_outbox");
          outboxesCleared = true;
        }
        // Only columns this version of the store has: a newer runner's extra columns are dropped, not an error.
        const names = Object.keys(row.data).filter(name => known.has(name));
        if (!names.length) continue;
        this.db.prepare(`INSERT OR REPLACE INTO ${row.tbl} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
          .run(...names.map(name => row.data![name] as string | number | null));
        restored++;
      }
      if (!outboxesCleared) this.db.exec("DELETE FROM shared_outbox; DELETE FROM history_outbox");
      // Events written after the last mirrored one were lost with the old disk, but other runners may have their
      // ids already (shared history): start new events well past them, so no id means two different events.
      this.db.exec(`UPDATE sqlite_sequence SET seq = seq + ${RESTORED_EVENT_ID_GAP} WHERE name = 'events'`);
      // Peer history isn't mirrored (the watchdog has it anyway): fetch it all again.
      this.db.prepare("DELETE FROM cursors WHERE key = ?").run(PEER_HISTORY_VERSION_KEY);
      this.db.prepare("UPDATE mirror_state SET journaling = 1, restored_at = ?").run(new Date().toISOString());
    });
    return restored;
  }

  private mirrorRow(tbl: string, pk: string): Record<string, unknown> | null {
    const table = MIRROR_TABLES.find(t => t.name === tbl);
    if (!table) return null;
    let values: unknown;
    try {
      values = JSON.parse(pk);
    } catch {
      return null;
    }
    if (!Array.isArray(values) || values.length !== table.key.length) return null;
    const where = table.key.map(column => `${column} = ?`).join(" AND ");
    const row = this.db.prepare(`SELECT * FROM ${table.name} WHERE ${where}`).get(...values as (string | number | null)[]);
    return row ? { ...row } : null;
  }

  private mirrorSeq(): number {
    return Number((this.db.prepare("SELECT coalesce(max(seq), 0) AS s FROM mirror_journal").get() as { s: number }).s);
  }

  private transaction<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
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
      .map(row => ({ ...(JSON.parse(row.data) as Job), runner: row.runner })).filter(job => !this.supersededOnPeer(job));
    return latestPerJob([...local, ...peers]).slice(0, limit);
  }

  /** One job's latest copy across runners (see history). */
  historyJob(id: string): HistoryJob | null {
    const local = this.get(id);
    const peers = (this.db.prepare("SELECT runner, data FROM peer_jobs WHERE id = ?").all(id) as { runner: string; data: string }[])
      .map(row => ({ ...(JSON.parse(row.data) as Job), runner: row.runner })).filter(job => !this.supersededOnPeer(job));
    return latestPerJob([...(local ? [{ ...local, runner: null }] : []), ...peers])[0] ?? null;
  }

  /**
   * A peer's copy of a job it dropped because another runner took the issue over (pipeline.ts stillOurs): the peer
   * deletes its row, but the last copy it shared stays here, so its later "taken over" event marks it stale.
   */
  private supersededOnPeer(job: Job & { runner: string }): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM peer_events WHERE runner = ? AND job_id = ? AND kind = 'claim' AND detail LIKE 'taken over by %' AND at >= ? LIMIT 1")
      .get(job.runner, job.id, job.updatedAt));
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

  /** One job's events on every runner, newest first, with their row ids and typed data (what an open event shows in the queue). */
  historyEventRecords(jobId: string, limit = 500): { id: number; at: string; kind: string; detail: string | null; data: EventData | null; runner: string | null }[] {
    const local = (this.db.prepare("SELECT id, at, kind, detail, data FROM events WHERE job_id = ? ORDER BY id DESC LIMIT ?").all(jobId, limit) as { id: number; at: string; kind: string; detail: string | null; data: string | null }[])
      .map(row => ({ ...row, data: parseData(row.data), runner: null as string | null }));
    const peers = (this.db.prepare("SELECT id, at, kind, detail, data, runner FROM peer_events WHERE job_id = ? ORDER BY at DESC LIMIT ?").all(jobId, limit) as { id: number; at: string; kind: string; detail: string | null; data: string | null; runner: string }[])
      .map(row => ({ ...row, data: parseData(row.data) }));
    // Same instant: the higher id is the later one.
    return [...local, ...peers].sort((a, b) => b.at.localeCompare(a.at) || b.id - a.id).slice(0, limit);
  }

  /** Other runners' events after `afterAt` (ISO), oldest first, for `runner inspect`. */
  peerEventsSince(afterAt: string, options: { jobId?: string; limit?: number } = {}): (StoredEvent & { runner: string })[] {
    const rows = (options.jobId
      ? this.db.prepare("SELECT * FROM peer_events WHERE at > ? AND job_id = ? ORDER BY at LIMIT ?").all(afterAt, options.jobId, options.limit ?? 500)
      : this.db.prepare("SELECT * FROM peer_events WHERE at > ? AND kind != 'usage' ORDER BY at LIMIT ?").all(afterAt, options.limit ?? 500)) as unknown as (EventRow & { runner: string })[];
    return rows.map(row => ({ id: row.id, jobId: row.job_id, at: row.at, kind: row.kind, detail: row.detail, data: parseData(row.data), runner: row.runner }));
  }

  /** Events of these kinds since `sinceIso` on every runner (this Mac's and its peers'), oldest first, with their typed data. */
  eventsOfKind(kinds: string[], sinceIso: string, limit = 5000): (StoredEvent & { runner: string | null })[] {
    const marks = kinds.map(() => "?").join(", ");
    const local = (this.db.prepare(`SELECT * FROM events WHERE kind IN (${marks}) AND at >= ? ORDER BY at, id LIMIT ?`).all(...kinds, sinceIso, limit) as unknown as EventRow[])
      .map(row => ({ id: row.id, jobId: row.job_id, at: row.at, kind: row.kind, detail: row.detail, data: parseData(row.data), runner: null }));
    const peers = (this.db.prepare(`SELECT * FROM peer_events WHERE kind IN (${marks}) AND at >= ? ORDER BY at, id LIMIT ?`).all(...kinds, sinceIso, limit) as unknown as (EventRow & { runner: string })[])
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

  /**
   * Events after `afterId` (all jobs, or one), oldest first, with their typed data where they have it. Across all
   * jobs it leaves out the per-call `usage` records (budget.ts): eventsOfKind reads those.
   */
  eventsSince(afterId: number, options: { jobId?: string; limit?: number } = {}): StoredEvent[] {
    const rows = (options.jobId
      ? this.db.prepare("SELECT * FROM events WHERE id > ? AND job_id = ? ORDER BY id LIMIT ?").all(afterId, options.jobId, options.limit ?? 500)
      : this.db.prepare("SELECT * FROM events WHERE id > ? AND kind != 'usage' ORDER BY id LIMIT ?").all(afterId, options.limit ?? 500)) as unknown as EventRow[];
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

  /**
   * Makes another runner's copy of a job this runner's own (Pipeline.adoptAwayPrs), in `state`, updated now so it's
   * the latest copy in the shared history. Replaces any older copy of its own.
   */
  adoptPeerJob(job: Job, state: JobState): Job {
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO jobs (id, owner, repo, number, title, state, branch, pr_number, session_id, attempts, last_error, not_before, revising, kind, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, 0, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title = excluded.title, state = excluded.state, branch = excluded.branch, pr_number = excluded.pr_number,
        session_id = NULL, attempts = excluded.attempts, last_error = excluded.last_error, not_before = NULL, revising = 0, kind = excluded.kind,
        created_at = excluded.created_at, updated_at = excluded.updated_at`)
      .run(job.id, job.owner, job.repo, job.number, job.title, state, job.branch, job.prNumber, job.attempts, job.lastError, job.kind, job.createdAt, now);
    return this.get(job.id)!;
  }

  /** Whether another runner took this job over from `runnerId` (its "took over from" claim event) at or after `sinceIso`. */
  takenOverBy(jobId: string, runnerId: string, sinceIso: string): string | null {
    const row = this.db.prepare("SELECT runner FROM peer_events WHERE job_id = ? AND kind = 'claim' AND detail = ? AND at >= ? ORDER BY at DESC LIMIT 1")
      .get(jobId, `took over from ${runnerId}`, sinceIso) as { runner: string } | undefined;
    return row?.runner ?? null;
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
    this.onEffectWrite?.();
  }

  /**
   * Called after every effect-ledger write (the store mirror sets it), so the record of a side effect reaches the
   * watchdog within moments rather than at the next periodic sync.
   */
  onEffectWrite: (() => void) | null = null;

  private setEffect(key: string, jobId: string | null, status: EffectStatus, result: string | null): void {
    this.db.prepare(`INSERT INTO effects (key, job_id, status, result, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET job_id = excluded.job_id, status = excluded.status, result = excluded.result, updated_at = excluded.updated_at`)
      .run(key, jobId, status, result, new Date().toISOString());
    this.onEffectWrite?.();
  }

  /** Records that a triage item was handled; returns false if it was already seen. */
  markSeen(source: string, item: string): boolean {
    const result = this.db.prepare("INSERT OR IGNORE INTO seen (source, item, at) VALUES (?, ?, ?)").run(source, item, new Date().toISOString());
    return Number(result.changes) > 0;
  }

  isSeen(source: string, item: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM seen WHERE source = ? AND item = ?").get(source, item));
  }

  /** Stores a decision model's answers (or why there are none) about a subject; the baseline beside it is kept. */
  recordDecision(kind: DecisionKind, subject: string, fields: { jobId?: string | null; model?: string | null; answers?: unknown; error?: string | null; cost?: number | null; latencyMs?: number | null }, now = new Date()): void {
    this.db.prepare(`INSERT INTO decisions (kind, subject, job_id, at, model, answers, error, cost, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (kind, subject) DO UPDATE SET job_id = coalesce(excluded.job_id, decisions.job_id), at = excluded.at, model = excluded.model,
        answers = excluded.answers, error = excluded.error, cost = excluded.cost, latency_ms = excluded.latency_ms`)
      .run(kind, subject, fields.jobId ?? null, now.toISOString(), fields.model ?? null, fields.answers === undefined || fields.answers === null ? null : JSON.stringify(fields.answers),
        fields.error ? fields.error.slice(0, 500) : null, fields.cost ?? null, fields.latencyMs ?? null);
  }

  /** Stores what isobot actually decided about a subject (Claude's triage, Haiku's severity), beside the model's answers. */
  recordDecisionBaseline(kind: DecisionKind, subject: string, baseline: unknown, jobId: string | null = null, now = new Date()): void {
    this.db.prepare(`INSERT INTO decisions (kind, subject, job_id, at, baseline, baseline_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (kind, subject) DO UPDATE SET baseline = excluded.baseline, baseline_at = excluded.baseline_at, job_id = coalesce(excluded.job_id, decisions.job_id)`)
      .run(kind, subject, jobId, now.toISOString(), JSON.stringify(baseline), now.toISOString());
  }

  /** Whether the model already answered about this subject (a failed attempt doesn't count). */
  hasDecision(kind: DecisionKind, subject: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM decisions WHERE kind = ? AND subject = ? AND answers IS NOT NULL").get(kind, subject));
  }

  /** Stored decision rows of one kind, oldest first, optionally only those since `sinceIso`. */
  decisionRows(kind: DecisionKind, sinceIso = ""): DecisionRow[] {
    const rows = this.db.prepare("SELECT * FROM decisions WHERE kind = ? AND at >= ? ORDER BY at").all(kind, sinceIso) as {
      kind: DecisionKind; subject: string; job_id: string | null; at: string; model: string | null; answers: string | null; error: string | null;
      cost: number | null; latency_ms: number | null; baseline: string | null; baseline_at: string | null;
    }[];
    const parse = (text: string | null): unknown => {
      if (text === null) return null;
      try { return JSON.parse(text); } catch { return null; }
    };
    return rows.map(row => ({
      kind: row.kind, subject: row.subject, jobId: row.job_id, at: row.at, model: row.model, answers: parse(row.answers),
      error: row.error, cost: row.cost, latencyMs: row.latency_ms, baseline: parse(row.baseline), baselineAt: row.baseline_at,
    }));
  }

  close(): void {
    this.db.close();
  }
}

/** What a decision row is about: a job's severity, a triage item, or one automatic retry of a job. */
export type DecisionKind = "severity" | "triage" | "retry";

export interface DecisionRow {
  kind: DecisionKind;
  subject: string;
  jobId: string | null;
  at: string;
  model: string | null;
  answers: unknown;
  error: string | null;
  cost: number | null;
  latencyMs: number | null;
  baseline: unknown;
  baselineAt: string | null;
}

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
