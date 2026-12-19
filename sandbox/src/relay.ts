import { DurableObject } from "cloudflare:workers";
import {
  bundleKey, GRANT_KEEP_MS, GRANT_WAIT_MS, grantKey, JOB_IDLE_MS, MAX_GRANTS_PER_JOB, KEEP_DONE_MS, MAX_ATTEMPTS, needsOf, parseCaps, parseFromAgent, pickAgent, QUEUE_LIMIT_MS, queueReason,
  type AgentInfo, type Capability, type Grant, type GrantRequest, type Task, type TaskInput, type TaskResult, type TaskState, type ToAgent,
} from "./relayCore.js";

export interface RelayEnv {
  RELAY_BUNDLES: R2Bucket;
}

interface GrantRow extends Record<string, SqlStorageValue> {
  id: string; job: string; repo: string; path: string; reason: string; state: string;
  created: number; decided: number | null; note: string | null; bytes: number | null; late: number; consumed: number;
}

interface Attachment { id: string; caps: Capability[]; slots: number }

interface TaskRow extends Record<string, SqlStorageValue> {
  id: string; job: string; repo: string; body: string; state: string; agent: string | null;
  attempts: number; result: string | null; created: number; updated: number;
}

const TICK_MS = 60_000;
/** A Mac that dropped its connection gets this long to come back and say what it's still running. */
const RECONNECT_GRACE_MS = 2 * 60_000;
/** On top of a task's own timeout, before the hub stops waiting for its Mac. */
const RUN_GRACE_MS = 10 * 60_000;

/**
 * The Mac relay hub: one instance (`hub`) for the account. Macs connect over a hibernatable WebSocket and get
 * tasks; build sandboxes submit tasks and poll for results through the Worker's outbound handler, which names
 * the job, so a sandbox only ever sees its own tasks. State is in SQLite, because the object hibernates.
 */
export class RelayHub extends DurableObject<RelayEnv> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: RelayEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY, job TEXT NOT NULL, repo TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL,
      agent TEXT, attempts INTEGER NOT NULL DEFAULT 0, result TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL)`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS tasks_state ON tasks (state, created)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS jobs (job TEXT PRIMARY KEY, repo TEXT NOT NULL, agent TEXT, last INTEGER NOT NULL)");
    // Time the job's tasks spent waiting: in the queue for a Mac, then on the Mac for the checkout and devices.
    if (!this.rows<{ name: string } & Record<string, SqlStorageValue>>("PRAGMA table_info(jobs)").some(c => c.name === "waited")) {
      this.sql.exec("ALTER TABLE jobs ADD COLUMN waited INTEGER NOT NULL DEFAULT 0");
    }
    // Owner grants: decided by the owner's helper, never by a Mac agent or a sandbox.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS grants (
      id TEXT PRIMARY KEY, job TEXT NOT NULL, repo TEXT NOT NULL, path TEXT NOT NULL, reason TEXT NOT NULL, state TEXT NOT NULL,
      created INTEGER NOT NULL, decided INTEGER, note TEXT, bytes INTEGER, late INTEGER NOT NULL DEFAULT 0, consumed INTEGER NOT NULL DEFAULT 0)`);
    // Keepalive pings are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** A Mac connecting (the Worker checked its token). */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("expected a WebSocket\n", { status: 426 });
    const url = new URL(request.url);
    const id = (url.searchParams.get("id") ?? "").replace(/[^\w.-]+/g, "-").slice(0, 64);
    if (!id) return new Response("id is required\n", { status: 400 });
    const slots = Math.min(Math.max(Number.parseInt(url.searchParams.get("slots") ?? "1", 10) || 1, 1), 8);
    // One connection per Mac: a reconnect replaces whatever is left of the old one.
    for (const ws of this.ctx.getWebSockets(id)) ws.close(4000, "replaced by a new connection");
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [id]);
    pair[1].serializeAttachment({ id, caps: parseCaps(url.searchParams.get("caps")), slots } satisfies Attachment);
    await this.schedule();
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const me = ws.deserializeAttachment() as Attachment | null;
    if (!me || typeof raw !== "string") return;
    const message = parseFromAgent(raw);
    if (!message) return;
    const now = Date.now();
    if (message.t === "hello") {
      // Whatever this Mac was running before it reconnected and no longer has is lost with it.
      for (const row of this.rows("SELECT * FROM tasks WHERE state = 'running' AND agent = ?", me.id)) {
        if (!message.running.includes(row.id)) this.lose(row, "the Mac running it restarted");
        else this.sql.exec("UPDATE tasks SET updated = ? WHERE id = ?", now, row.id);
      }
    } else {
      const row = this.rows("SELECT * FROM tasks WHERE id = ?", message.id)[0];
      if (row && row.state === "running" && row.agent === me.id) {
        this.sql.exec("UPDATE tasks SET state = 'done', result = ?, updated = ? WHERE id = ?", JSON.stringify(message.result), now, row.id);
        this.sql.exec("UPDATE jobs SET last = ?, waited = waited + ? WHERE job = ?", now, message.result.setupMs ?? 0, row.job);
      }
    }
    this.dispatch();
    await this.schedule();
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    const me = ws.deserializeAttachment() as Attachment | null;
    // Its running tasks wait out RECONNECT_GRACE_MS (alarm) for the Mac to come back.
    if (me) this.sql.exec("UPDATE tasks SET updated = ? WHERE state = 'running' AND agent = ?", Date.now(), me.id);
    if (code !== 4000) ws.close(1000, "closing");
    await this.schedule();
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws, 1011);
  }

  /** A sandbox's request; `job` and `repo` come from the Worker, never from the sandbox. */
  async submit(job: string, repo: string, input: TaskInput): Promise<{ id: string }> {
    const id = crypto.randomUUID();
    const now = Date.now();
    const task: Task = { id, job, repo, input, needs: needsOf(input) };
    this.sql.exec("INSERT INTO tasks (id, job, repo, body, state, created, updated) VALUES (?, ?, ?, ?, 'queued', ?, ?)", id, job, repo, JSON.stringify(task), now, now);
    this.sql.exec("INSERT INTO jobs (job, repo, agent, last) VALUES (?, ?, NULL, ?) ON CONFLICT (job) DO UPDATE SET last = excluded.last", job, repo, now);
    this.dispatch();
    await this.schedule();
    return { id };
  }

  read(job: string, id: string): TaskState | null {
    const row = this.rows("SELECT * FROM tasks WHERE id = ? AND job = ?", id, job)[0];
    if (!row) return null;
    const now = Date.now();
    if (row.state === "done") return { state: "done", result: JSON.parse(row.result ?? "{}") as TaskResult };
    if (row.state === "running") return { state: "running", agent: row.agent ?? "", runningMs: now - row.updated };
    const task = JSON.parse(row.body) as Task;
    return { state: "queued", waitingMs: now - row.created, reason: queueReason(task, this.agents()) };
  }

  /** How long the job's relay tasks have waited so far (queue, checkout, devices): the runner leaves it out of build timeouts. */
  waited(job: string): number {
    return this.rows<{ waited: number } & Record<string, SqlStorageValue>>("SELECT waited FROM jobs WHERE job = ?", job)[0]?.waited ?? 0;
  }

  /** A sandbox asks for a path on the owner's Mac; `job` and `repo` come from the Worker. */
  async requestGrant(job: string, repo: string, request: GrantRequest): Promise<{ id: string }> {
    // Asked again for a path the owner already approved for this job (a revision after a late approval): reuse it.
    const approved = this.rows<GrantRow>("SELECT * FROM grants WHERE job = ? AND path = ? AND state = 'approved' ORDER BY decided DESC", job, request.path)[0];
    if (approved) {
      this.sql.exec("UPDATE grants SET consumed = 1 WHERE id = ?", approved.id);
      return { id: approved.id };
    }
    const count = this.rows<{ n: number } & Record<string, SqlStorageValue>>("SELECT COUNT(*) AS n FROM grants WHERE job = ?", job)[0]?.n ?? 0;
    if (count >= MAX_GRANTS_PER_JOB) throw new Error(`this job already asked ${count} times`);
    const id = crypto.randomUUID();
    this.sql.exec("INSERT INTO grants (id, job, repo, path, reason, state, created) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
      id, job, repo, request.path, request.reason, Date.now());
    await this.schedule();
    return { id };
  }

  /** One of the job's own grants. */
  readGrant(job: string, id: string): Grant | null {
    const row = this.rows<GrantRow>("SELECT * FROM grants WHERE id = ? AND job = ?", id, job)[0];
    return row ? toGrant(row) : null;
  }

  /** For the owner: requests waiting for an answer, and unanswered ones that can still be approved late. */
  openGrants(): Grant[] {
    return this.rows<GrantRow>("SELECT * FROM grants WHERE state IN ('pending', 'expired') ORDER BY created").map(toGrant);
  }

  /** For the runner: late approvals whose job hasn't been revised with them yet. */
  lateGrants(): Grant[] {
    return this.rows<GrantRow>("SELECT * FROM grants WHERE state = 'approved' AND late = 1 AND consumed = 0 ORDER BY decided").map(toGrant);
  }

  /** For the runner: the job was queued to revise with this late approval. */
  consumeGrant(id: string): void {
    this.sql.exec("UPDATE grants SET consumed = 1 WHERE id = ?", id);
  }

  /** For the owner: the answer. An approval comes after its copy is stored (grantKey); an expired request can still be approved. */
  decideGrant(id: string, approved: boolean, note: string, bytes: number | null): Grant {
    const row = this.rows<GrantRow>("SELECT * FROM grants WHERE id = ?", id)[0];
    if (!row) throw new Error("no such grant");
    if (row.state !== "pending" && row.state !== "expired") throw new Error(`the grant is already ${row.state}`);
    this.sql.exec("UPDATE grants SET state = ?, decided = ?, note = ?, bytes = ?, late = ? WHERE id = ?",
      approved ? "approved" : "denied", Date.now(), note.slice(0, 1000), bytes, approved && row.state === "expired" ? 1 : 0, id);
    return toGrant(this.rows<GrantRow>("SELECT * FROM grants WHERE id = ?", id)[0]);
  }

  /** The runner is done with a job: its Mac drops the checkout and devices, and its snapshots go. */
  async endJob(job: string): Promise<void> {
    const home = this.rows<{ agent: string | null } & Record<string, SqlStorageValue>>("SELECT agent FROM jobs WHERE job = ?", job)[0]?.agent;
    if (home) this.send(home, { t: "end", job });
    for (const row of this.rows("SELECT * FROM tasks WHERE job = ? AND state = 'queued'", job)) this.finish(row, "the job ended");
    this.sql.exec("DELETE FROM jobs WHERE job = ?", job);
    // Its grants outlive the workspace (a revision reuses them, a late approval revives the job); the alarm sweeps them.
    await this.deleteBundles(job);
  }

  agents(): AgentInfo[] {
    const busy = new Map<string, number>();
    for (const row of this.rows<{ agent: string; n: number } & Record<string, SqlStorageValue>>("SELECT agent, COUNT(*) AS n FROM tasks WHERE state = 'running' GROUP BY agent")) busy.set(row.agent, row.n);
    return this.ctx.getWebSockets().flatMap(ws => {
      const a = ws.deserializeAttachment() as Attachment | null;
      return a ? [{ id: a.id, caps: a.caps, slots: a.slots, busy: busy.get(a.id) ?? 0 }] : [];
    });
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const connected = new Set(this.agents().map(a => a.id));
    for (const row of this.rows("SELECT * FROM tasks WHERE state = 'running'")) {
      const task = JSON.parse(row.body) as Task;
      const limit = (task.input.kind === "shell" ? task.input.timeoutMs ?? 0 : 0) + RUN_GRACE_MS;
      if (!connected.has(row.agent ?? "") && now - row.updated > RECONNECT_GRACE_MS) this.lose(row, "the Mac running it disconnected");
      else if (now - row.updated > limit) this.finish(row, "the Mac never reported back", true);
    }
    for (const row of this.rows("SELECT * FROM tasks WHERE state = 'queued' AND created < ?", now - QUEUE_LIMIT_MS)) {
      this.finish(row, `waited ${Math.round(QUEUE_LIMIT_MS / 60_000)} minutes for a Mac: ${queueReason(JSON.parse(row.body) as Task, this.agents())}`);
    }
    this.sql.exec("DELETE FROM tasks WHERE state = 'done' AND updated < ?", now - KEEP_DONE_MS);
    this.sql.exec("UPDATE grants SET state = 'expired', note = 'the owner did not answer in time' WHERE state = 'pending' AND created < ?", now - GRANT_WAIT_MS);
    for (const row of this.rows<GrantRow>("SELECT * FROM grants WHERE created < ?", now - GRANT_KEEP_MS)) {
      await this.env.RELAY_BUNDLES.delete(grantKey(row.job, row.id));
      this.sql.exec("DELETE FROM grants WHERE id = ?", row.id);
    }
    for (const row of this.rows<{ job: string } & Record<string, SqlStorageValue>>("SELECT job FROM jobs WHERE last < ?", now - JOB_IDLE_MS)) await this.endJob(row.job);
    this.dispatch();
    await this.schedule();
  }

  /** Hands queued tasks, oldest first, to Macs with room. */
  private dispatch(): void {
    const agents = this.agents();
    for (const row of this.rows("SELECT * FROM tasks WHERE state = 'queued' ORDER BY created")) {
      const task = JSON.parse(row.body) as Task;
      const affinity = this.rows<{ agent: string | null } & Record<string, SqlStorageValue>>("SELECT agent FROM jobs WHERE job = ?", task.job)[0]?.agent ?? null;
      const agent = pickAgent(task, agents, affinity);
      if (!agent || !this.send(agent, { t: "task", task })) continue;
      const now = Date.now();
      this.sql.exec("UPDATE tasks SET state = 'running', agent = ?, attempts = attempts + 1, updated = ? WHERE id = ?", agent, now, row.id);
      // `updated` is when it was queued (or queued again after its Mac was lost).
      this.sql.exec("UPDATE jobs SET agent = ?, last = ?, waited = waited + ? WHERE job = ?", agent, now, Math.max(0, now - row.updated), task.job);
      const info = agents.find(a => a.id === agent);
      if (info) info.busy++;
    }
  }

  /** Back to the queue, unless it has been lost too often. */
  private lose(row: TaskRow, why: string): void {
    if (row.attempts >= MAX_ATTEMPTS) return this.finish(row, `${why}, ${row.attempts} times`);
    this.sql.exec("UPDATE tasks SET state = 'queued', agent = NULL, updated = ? WHERE id = ?", Date.now(), row.id);
    // Its checkout and devices may be gone with that Mac; let the job start fresh anywhere.
    this.sql.exec("UPDATE jobs SET agent = NULL WHERE job = ? AND agent = ?", row.job, row.agent);
  }

  private finish(row: TaskRow, error: string, timedOut = false): void {
    const result: TaskResult = { exitCode: null, timedOut, output: "", error };
    this.sql.exec("UPDATE tasks SET state = 'done', result = ?, updated = ? WHERE id = ?", JSON.stringify(result), Date.now(), row.id);
  }

  private send(agent: string, message: ToAgent): boolean {
    const ws = this.ctx.getWebSockets(agent)[0];
    if (!ws) return false;
    try {
      ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  private async deleteBundles(job: string): Promise<void> {
    await this.deletePrefix(bundleKey(job, "").replace(/\.bundle$/, ""));
  }

  private async deletePrefix(prefix: string): Promise<void> {
    let cursor: string | undefined;
    do {
      const page = await this.env.RELAY_BUNDLES.list({ prefix, cursor });
      if (page.objects.length) await this.env.RELAY_BUNDLES.delete(page.objects.map(o => o.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }

  /** Keeps the alarm going while anything is queued, running or held by a job. */
  private async schedule(): Promise<void> {
    const open = this.rows<{ n: number } & Record<string, SqlStorageValue>>("SELECT (SELECT COUNT(*) FROM tasks WHERE state != 'done') + (SELECT COUNT(*) FROM jobs) + (SELECT COUNT(*) FROM grants) AS n")[0]?.n ?? 0;
    if (open > 0 && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + TICK_MS);
  }

  private rows<T extends Record<string, SqlStorageValue> = TaskRow>(query: string, ...bindings: SqlStorageValue[]): T[] {
    return this.sql.exec<T>(query, ...bindings).toArray();
  }
}

function toGrant(row: GrantRow): Grant {
  return {
    id: row.id, job: row.job, repo: row.repo, path: row.path, reason: row.reason, state: row.state as Grant["state"],
    created: row.created, decided: row.decided ?? null, note: row.note ?? null, bytes: row.bytes ?? null,
    late: row.late === 1, consumed: row.consumed === 1,
  };
}
