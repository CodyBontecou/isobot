import { DurableObject } from "cloudflare:workers";
import { claim, type HistoryRow, isLane, type Lane, LANES, LEASE_MS, type Lease, leaseKey, mayWriteAny, pushEpochs, release, type SharedRow, validHistory, validRows } from "./coord.js";
import { onAlarm, onPing, RETRY_MS, type Step, type WatchState } from "./watch.js";
import { ensureSessions, getSession, latestSession, putSession, SESSION_BODY_LIMIT, validJob, validSession } from "./sessionRows.js";
import { ensureStoreRows, parseStorePush, pullStoreRows, pushStoreRows, type Sql, STORE_BODY_LIMIT, type StoreRow, storeSummary, validRunner } from "./storeRows.js";

interface Env {
  WATCHDOG: DurableObjectNamespace<Watchdog>;
  PING_TOKEN: string;
  DISCORD_WEBHOOK_URL: string;
  GRACE_MINUTES?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response("ok");
    const match = /^\/(ping|status|lease|release|shared|history|store|session)\/([^/]+)$/.exec(url.pathname);
    if (!match || !env.PING_TOKEN || !sameSecret(match[2], env.PING_TOKEN)) return new Response("not found", { status: 404 });
    const watchdog = env.WATCHDOG.getByName("runner");
    const route = `${request.method} ${match[1]}`;
    if (route === "POST ping") {
      await watchdog.ping();
      return new Response("ok");
    }
    if (route === "GET status") return Response.json(await watchdog.status());
    // The runners' store copies (storeRows.ts).
    if (route === "GET store") {
      const runner = url.searchParams.get("runner");
      if (!validRunner(runner)) return new Response("bad runner", { status: 400 });
      if (url.searchParams.get("summary")) return Response.json(await watchdog.storeSummary(runner));
      const after = Number(url.searchParams.get("after") ?? 0);
      return Response.json(await watchdog.pullStore(runner, Number.isFinite(after) ? after : 0, Number(url.searchParams.get("limit") ?? 0)));
    }
    if (route === "POST store") {
      if (Number(request.headers.get("content-length") ?? 0) > STORE_BODY_LIMIT) return new Response("body too large", { status: 413 });
      const push = parseStorePush(await request.text());
      if (typeof push === "string") return new Response(push, { status: push === "body too large" ? 413 : 400 });
      return Response.json(await watchdog.pushStore(push.runner, push.rows));
    }
    // Builder sessions kept for a job (sessionRows.ts).
    if (route === "GET session" || route === "POST session") {
      const job = url.searchParams.get("job");
      if (!validJob(job)) return new Response("bad job", { status: 400 });
      const session = url.searchParams.get("session");
      if (route === "POST session") {
        if (!validSession(session)) return new Response("bad session", { status: 400 });
        if (Number(request.headers.get("content-length") ?? 0) > SESSION_BODY_LIMIT) return new Response("body too large", { status: 413 });
        const body = await request.text();
        if (body.length > SESSION_BODY_LIMIT || !/^[A-Za-z0-9+/]*={0,2}$/.test(body)) return new Response("bad body", { status: 400 });
        await watchdog.putSession(job, session, body);
        return new Response("ok");
      }
      if (session === null) return Response.json(await watchdog.latestSession(job));
      if (!validSession(session)) return new Response("bad session", { status: 400 });
      const found = await watchdog.getSession(job, session);
      return found === null ? new Response("not found", { status: 404 }) : new Response(found);
    }
    if (route === "GET shared") {
      const since = Number(url.searchParams.get("since") ?? 0);
      // `exclude`: a runner that leads one lane while another runner leads the other reads only the other's writes.
      return Response.json(await watchdog.pull(Number.isFinite(since) ? since : 0, url.searchParams.get("exclude") ?? ""));
    }
    if (route === "GET history") {
      const since = Number(url.searchParams.get("since") ?? 0);
      return Response.json(await watchdog.pullHistory(Number.isFinite(since) ? since : 0, url.searchParams.get("runner") ?? ""));
    }
    if (route === "POST lease" || route === "POST release" || route === "POST shared" || route === "POST history") {
      const body = await request.json().catch(() => null) as Record<string, unknown> | null;
      const runnerId = typeof body?.runnerId === "string" && /^[\w.-]{1,64}$/.test(body.runnerId) ? body.runnerId : null;
      if (!body || !runnerId) return new Response("bad request", { status: 400 });
      const lane: Lane | null = body.lane === undefined ? "main" : isLane(body.lane) ? body.lane : null;
      if (!lane) return new Response("bad lane", { status: 400 });
      if (route === "POST lease") return Response.json(await watchdog.claim(runnerId, body.preferred === true, lane, body.backup === true));
      if (route === "POST history") {
        if (!validHistory(body.rows)) return new Response("bad rows", { status: 400 });
        return Response.json(await watchdog.pushHistory(runnerId, body.rows));
      }
      if (route === "POST release") return Response.json(await watchdog.release(runnerId, Number(body.epoch), lane));
      const epochs = pushEpochs(body);
      if (!epochs) return new Response("bad epochs", { status: 400 });
      if (!validRows(body.rows)) return new Response("bad rows", { status: 400 });
      const result = await watchdog.push(runnerId, epochs, body.rows, body.seed === true);
      return Response.json(result, { status: result.ok ? 200 : 409 });
    }
    return new Response("method not allowed", { status: 405 });
  },
} satisfies ExportedHandler<Env>;

/** What a runner's claim gets back: whether it leads, who does, and how far the shared state has got. */
export interface ClaimReply {
  lane: Lane;
  leading: boolean;
  holder: string;
  epoch: number;
  until: number;
  yieldTo: string | null;
  version: number;
}

/**
 * Runners seen claiming, for `runner status` and the board. `leading` is the `main` lane (what older runners and
 * the board read); `lanes` lists every lane the runner held when it last asked.
 */
export type RunnersSeen = Record<string, { at: number; preferred: boolean; leading: boolean; lanes?: Lane[] }>;

const PULL_LIMIT = 2000;
/** How long the shared job history keeps events; jobs are kept for good. */
const HISTORY_DAYS = 60;

export class Watchdog extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The leader's shared state (coord.ts): every row stamped with the version that last wrote it.
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS shared (
      tbl TEXT NOT NULL, key TEXT NOT NULL, value TEXT, version INTEGER NOT NULL, PRIMARY KEY (tbl, key)
    )`);
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS shared_version ON shared (version)");
    // Who wrote each row, so a runner leading one lane can read the other lane's writes without its own.
    const sharedColumns = ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(shared)").toArray().map(c => c.name);
    if (!sharedColumns.includes("writer")) ctx.storage.sql.exec("ALTER TABLE shared ADD COLUMN writer TEXT");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)");
    // Every runner's job history (coord.ts HistoryRow), each under its own runner id, versioned like `shared`.
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS history (
      runner TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, at TEXT NOT NULL, value TEXT NOT NULL, version INTEGER NOT NULL,
      PRIMARY KEY (runner, kind, key)
    )`);
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS history_version ON history (version)");
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS history_at ON history (kind, at)");
    ensureStoreRows(this.sql);
    ensureSessions(this.sql);
  }

  async putSession(job: string, session: string, base64: string): Promise<void> {
    putSession(this.sql, job, session, base64, Date.now());
  }

  async getSession(job: string, session: string): Promise<string | null> {
    return getSession(this.sql, job, session);
  }

  async latestSession(job: string): Promise<{ sessionId: string; bytes: number; at: string } | null> {
    return latestSession(this.sql, job);
  }

  /** The store copies' SQL (storeRows.ts), over this object's SQLite. */
  private get sql(): Sql {
    const { storage } = this.ctx;
    return {
      all: <T>(query: string, ...params: (string | number | null)[]) => storage.sql.exec(query, ...params).toArray() as T[],
      run: (query, ...params) => void storage.sql.exec(query, ...params),
      transaction: fn => storage.transactionSync(fn),
    };
  }

  async pushStore(runner: string, rows: StoreRow[]): Promise<{ ok: true; stored: number }> {
    return pushStoreRows(this.sql, runner, rows);
  }

  async pullStore(runner: string, after: number, limit: number): Promise<{ rows: StoreRow[]; next: number; more: boolean }> {
    return pullStoreRows(this.sql, runner, after, limit);
  }

  async storeSummary(runner: string): Promise<{ rows: number; seq: number; tables: Record<string, number> }> {
    return storeSummary(this.sql, runner);
  }

  private get graceMs(): number {
    const minutes = Number(this.env.GRACE_MINUTES ?? 10);
    return (Number.isFinite(minutes) && minutes >= 2 ? minutes : 10) * 60_000;
  }

  private async load(): Promise<WatchState> {
    return (await this.ctx.storage.get<WatchState>("state")) ?? { lastPing: null, alertedAt: null };
  }

  async ping(): Promise<void> {
    await this.apply(onPing(await this.load(), Date.now(), this.graceMs));
  }

  async status(): Promise<WatchState & { graceMinutes: number; lease: Lease | null; leases: Partial<Record<Lane, Lease | null>>; runners: RunnersSeen; version: number }> {
    const leases = await this.leases();
    return {
      ...(await this.load()), graceMinutes: this.graceMs / 60_000,
      lease: leases.main ?? null, leases, runners: await this.runners(), version: this.version(),
    };
  }

  async claim(runnerId: string, preferred: boolean, lane: Lane = "main", backup = false): Promise<ClaimReply> {
    const now = Date.now();
    const { lease, leading } = claim(await this.lease(lane), { runnerId, preferred, backup }, now, LEASE_MS);
    const runners = await this.runners();
    const seen = runners[runnerId];
    const lanes = new Set<Lane>(seen && now - seen.at < LEASE_MS ? seen.lanes ?? (seen.leading ? ["main"] : []) : []);
    if (leading) lanes.add(lane); else lanes.delete(lane);
    // `preferred` is per claim: the control runner is preferred on `cloud` only, so keep whichever it said last.
    runners[runnerId] = { at: now, preferred, leading: lanes.has("main"), lanes: [...lanes] };
    // Runners gone for a week drop off the list.
    for (const [id, other] of Object.entries(runners)) if (now - other.at > 7 * 86_400_000) delete runners[id];
    await this.ctx.storage.put({ [leaseKey(lane)]: lease, runners });
    return { lane, leading, holder: lease.holder, epoch: lease.epoch, until: lease.until, yieldTo: lease.yieldTo, version: this.version() };
  }

  async release(runnerId: string, epoch: number, lane: Lane = "main"): Promise<{ holder: string | null }> {
    const lease = release(await this.lease(lane), runnerId, epoch, Date.now(), LEASE_MS);
    if (lease) await this.ctx.storage.put(leaseKey(lane), lease);
    return { holder: lease && lease.until > Date.now() ? lease.holder : null };
  }

  /**
   * Writes shared rows, only from the runner that holds the lease under that epoch. `seed` loads the first copy
   * (from the Mac that was the primary) and is taken only while nothing has been written yet.
   */
  async push(runnerId: string, epochs: Partial<Record<Lane, number>>, rows: SharedRow[], seed: boolean): Promise<{ ok: boolean; version: number; reason?: string }> {
    const current = this.version();
    if (seed ? current !== 0 : !mayWriteAny(await this.leases(), runnerId, epochs, Date.now())) {
      return { ok: false, version: current, reason: seed ? "already seeded" : "not the leader" };
    }
    // Each row gets its own version, so a reader can page through them in order and resume anywhere.
    let version = current;
    this.ctx.storage.transactionSync(() => {
      for (const row of rows) {
        this.ctx.storage.sql.exec(`INSERT INTO shared (tbl, key, value, version, writer) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (tbl, key) DO UPDATE SET value = excluded.value, version = excluded.version, writer = excluded.writer`,
        row.table, row.key, row.value, ++version, runnerId);
      }
      this.ctx.storage.sql.exec("INSERT INTO meta (k, v) VALUES ('version', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", version);
    });
    return { ok: true, version };
  }

  /**
   * Rows written after `since`, oldest first, a page at a time; `version` is where the next page starts. Rows
   * `exclude` wrote itself are left out of the page but still counted, so its next page starts after them.
   */
  async pull(since: number, exclude = ""): Promise<{ rows: SharedRow[]; version: number; more: boolean }> {
    const rows = this.ctx.storage.sql.exec<{ tbl: string; key: string; value: string | null; version: number; writer: string | null }>(
      "SELECT tbl, key, value, version, writer FROM shared WHERE version > ? ORDER BY version LIMIT ?", since, PULL_LIMIT).toArray();
    const through = rows.length ? rows[rows.length - 1].version : Math.max(since, this.version());
    return {
      rows: rows.filter(row => !exclude || row.writer !== exclude)
        .map(row => ({ table: row.tbl as SharedRow["table"], key: row.key, value: row.value })),
      version: through, more: through < this.version(),
    };
  }

  /** Stores a runner's own job history; events older than HISTORY_DAYS are dropped as new ones come in. */
  async pushHistory(runnerId: string, rows: HistoryRow[]): Promise<{ ok: true; version: number }> {
    let version = this.meta("history_version");
    this.ctx.storage.transactionSync(() => {
      for (const row of rows) {
        this.ctx.storage.sql.exec(`INSERT INTO history (runner, kind, key, at, value, version) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT (runner, kind, key) DO UPDATE SET at = excluded.at, value = excluded.value, version = excluded.version`,
        runnerId, row.kind, row.key, row.at, row.value, ++version);
      }
      this.ctx.storage.sql.exec("INSERT INTO meta (k, v) VALUES ('history_version', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", version);
      const cutoff = new Date(Date.now() - HISTORY_DAYS * 86_400_000).toISOString();
      this.ctx.storage.sql.exec("DELETE FROM history WHERE kind = 'event' AND at < ?", cutoff);
    });
    return { ok: true, version };
  }

  /** Other runners' history after `since`, oldest first, a page at a time; `version` is where the next page starts. */
  async pullHistory(since: number, runnerId: string): Promise<{ rows: (HistoryRow & { runner: string })[]; version: number; more: boolean }> {
    const rows = this.ctx.storage.sql.exec<{ runner: string; kind: string; key: string; at: string; value: string; version: number }>(
      "SELECT runner, kind, key, at, value, version FROM history WHERE version > ? ORDER BY version LIMIT ?", since, PULL_LIMIT).toArray();
    const latest = this.meta("history_version");
    const through = rows.length ? rows[rows.length - 1].version : Math.max(since, latest);
    return {
      rows: rows.filter(row => row.runner !== runnerId)
        .map(row => ({ runner: row.runner, kind: row.kind as HistoryRow["kind"], key: row.key, at: row.at, value: row.value })),
      version: through, more: through < latest,
    };
  }

  private meta(key: string): number {
    const row = this.ctx.storage.sql.exec<{ v: number }>("SELECT v FROM meta WHERE k = ?", key).toArray()[0];
    return row?.v ?? 0;
  }

  private async lease(lane: Lane = "main"): Promise<Lease | null> {
    return (await this.ctx.storage.get<Lease>(leaseKey(lane))) ?? null;
  }

  private async leases(): Promise<Partial<Record<Lane, Lease | null>>> {
    const leases: Partial<Record<Lane, Lease | null>> = {};
    for (const lane of LANES) leases[lane] = await this.lease(lane);
    return leases;
  }

  private async runners(): Promise<RunnersSeen> {
    return (await this.ctx.storage.get<RunnersSeen>("runners")) ?? {};
  }

  private version(): number {
    const row = this.ctx.storage.sql.exec<{ v: number }>("SELECT v FROM meta WHERE k = 'version'").toArray()[0];
    return row?.v ?? 0;
  }

  async alarm(): Promise<void> {
    const step = onAlarm(await this.load(), Date.now(), this.graceMs);
    if (step) await this.apply(step);
  }

  private async apply(step: Step): Promise<void> {
    const posted = !step.message || await this.post(step.message);
    if (!posted && step.state.alertedAt !== null) {
      // An alert Discord didn't take: keep the old state so the next alarm sends it again.
      await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
      return;
    }
    // A lost "back" message isn't worth retrying; the runner is healthy either way.
    await this.ctx.storage.put("state", step.state);
    await this.ctx.storage.setAlarm(step.alarmAt);
  }

  private async post(content: string): Promise<boolean> {
    try {
      const response = await fetch(this.env.DISCORD_WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
      });
      return response.ok;
    } catch {
      return false;
    }
  }
}

function sameSecret(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  return left.byteLength === right.byteLength && crypto.subtle.timingSafeEqual(left, right);
}
