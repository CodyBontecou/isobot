/**
 * Store mirror (docs/runner.md#store-mirror).
 *
 * runner.sqlite is the working copy; the watchdog's Durable Object SQLite keeps a durable copy of it, so a runner
 * on a disk that doesn't survive a restart (a Cloudflare Container) comes back with its jobs, cursors, triage
 * marks, follow-ups and effect ledger. The store journals every write to a mirrored table (Store.mirrorChanges);
 * this sends each journaled row's current values to the watchdog every couple of seconds, and right after an
 * effect-ledger write. A new disk is filled from the watchdog before the runner starts (restoreIfFresh).
 *
 * The Store API stays synchronous: nothing waits on the network to write. What was written in the last couple of
 * seconds before a disk was lost is the loss window.
 */
import path from "node:path";
import type { Environment } from "./config.js";
import { type MirrorChange, type MirrorRow, Store } from "./store.js";

/** How often the mirror looks for journaled writes. */
export const STORE_MIRROR_EVERY_MS = 2_000;
/** How long a shutdown waits for the last writes to reach the watchdog. */
export const STORE_MIRROR_FLUSH_MS = 5_000;
/** How soon after an effect-ledger write it is sent. */
const KICK_MS = 200;
const BATCH = 500;
/** Per request, so a batch of large rows goes in several requests (the watchdog takes up to 8 MB). */
const MAX_REQUEST_BYTES = 4_000_000;
/** Larger rows can't be stored by the watchdog (a Durable Object SQLite value holds 2 MB): logged and skipped. */
const MAX_ROW_BYTES = 1_500_000;
const MAX_BACKOFF_MS = 60_000;
const PULL_PAGE = 1000;

export interface StorePushRow {
  tbl: string;
  pk: string;
  data: Record<string, unknown> | null;
}

export interface StoreMirrorSummary {
  rows: number;
  seq: number;
  tables: Record<string, number>;
}

export interface StoreMirrorClient {
  push(runner: string, rows: StorePushRow[]): Promise<{ ok: boolean; stored: number }>;
  pull(runner: string, after: number, limit: number): Promise<{ rows: MirrorRow[]; next: number; more: boolean }>;
  summary(runner: string): Promise<StoreMirrorSummary>;
}

/** Whether ISOBOT_STORE_MIRROR is on. */
export function storeMirrorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes)$/i.test(env.ISOBOT_STORE_MIRROR?.trim() ?? "");
}

/** The watchdog's store routes, at the same address and token as the heartbeat (`…/ping/<token>`). */
export function httpStoreMirror(heartbeatUrl: string, fetchImpl: typeof fetch = fetch): StoreMirrorClient {
  const match = /^(.*)\/ping\/([^/?#]+)\/?$/.exec(heartbeatUrl.trim());
  if (!match) throw new Error("ISOBOT_HEARTBEAT_URL must end in /ping/<token> to mirror the store");
  const [, base, token] = match;
  const call = async <T>(method: "GET" | "POST", query: string, body?: unknown): Promise<T> => {
    const response = await fetchImpl(`${base}/store/${token}${query}`, {
      method, signal: AbortSignal.timeout(30_000),
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`watchdog store: HTTP ${response.status}${response.status === 404 ? " (deploy the watchdog: npm run watchdog:deploy)" : ""}`);
    return await response.json() as T;
  };
  const runnerQuery = (runner: string) => `?runner=${encodeURIComponent(runner)}`;
  return {
    push: (runner, rows) => call("POST", "", { runner, rows }),
    pull: (runner, after, limit) => call("GET", `${runnerQuery(runner)}&after=${after}&limit=${limit}`),
    summary: runner => call("GET", `${runnerQuery(runner)}&summary=1`),
  };
}

export interface StoreMirrorOptions {
  client: StoreMirrorClient;
  store: Store;
  runnerId: string;
  now?: () => number;
  log?: (line: string) => void;
}

export class StoreMirror {
  private running: Promise<number> | null = null;
  private again = false;
  private failures = 0;
  private retryAt = 0;
  private lastError: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private kickTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly now: () => number;

  constructor(private readonly o: StoreMirrorOptions) {
    this.now = o.now ?? Date.now;
  }

  /** Mirrors on its own clock, and soon after every effect-ledger write. */
  start(): void {
    this.o.store.onEffectWrite = () => this.kick();
    this.timer ??= setInterval(() => {
      if (this.now() >= this.retryAt) void this.sync();
    }, STORE_MIRROR_EVERY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.kickTimer) clearTimeout(this.kickTimer);
    this.timer = this.kickTimer = null;
    this.o.store.onEffectWrite = null;
  }

  /** Sends soon (an effect was recorded), unless a failure is being backed off. */
  kick(): void {
    if (this.kickTimer || this.now() < this.retryAt) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      void this.sync();
    }, KICK_MS);
    this.kickTimer.unref?.();
  }

  /**
   * Sends everything journaled, a batch at a time. Never throws: a failure is logged once per kind, backed off
   * (2 s doubling to a minute), and what wasn't acknowledged stays journaled. Returns the rows sent.
   * A call while one runs waits for it and then runs again, so writes made meanwhile go too.
   */
  sync(): Promise<number> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.drain().finally(() => {
      this.running = null;
      if (this.again) {
        this.again = false;
        void this.sync();
      }
    });
    return this.running;
  }

  /** On shutdown: waits for what's journaled to reach the watchdog, at most `timeoutMs`. True if it all did. */
  async flush(timeoutMs = STORE_MIRROR_FLUSH_MS): Promise<boolean> {
    const deadline = this.now() + timeoutMs;
    const done = (async () => {
      // A sync already under way may have read its batch before the last writes; one more after it.
      if (this.running) await this.running;
      this.retryAt = 0;
      await this.sync();
      return this.o.store.mirrorStatus().backlog === 0;
    })();
    const timeout = new Promise<boolean>(resolve => setTimeout(() => resolve(false), Math.max(0, deadline - this.now())).unref?.());
    return Promise.race([done, timeout]);
  }

  private async drain(): Promise<number> {
    const { store } = this.o;
    let sent = 0;
    try {
      for (;;) {
        const changes = store.mirrorChanges(BATCH);
        if (!changes.length) break;
        for (const chunk of chunks(changes, this.log.bind(this))) {
          const rows = chunk.filter(change => !change.skip).map(({ tbl, pk, data }) => ({ tbl, pk, data }));
          if (rows.length) {
            const result = await this.o.client.push(this.o.runnerId, rows);
            if (!result.ok) throw new Error("the watchdog refused the rows");
          }
          store.mirrorAcked(chunk);
          sent += rows.length;
        }
      }
      if (sent) store.setMirrorResult({ pushedAt: new Date(this.now()).toISOString() });
      if (this.lastError) this.log("working again");
      this.lastError = null;
      this.failures = 0;
      this.retryAt = 0;
    } catch (error) {
      const message = (error as Error).message;
      if (message !== this.lastError) this.log(`push failed, kept for the next one: ${message}`);
      this.lastError = message;
      this.failures++;
      this.retryAt = this.now() + Math.min(MAX_BACKOFF_MS, STORE_MIRROR_EVERY_MS * 2 ** (this.failures - 1));
      try {
        store.setMirrorResult({ error: message });
      } catch {
        // The store itself failing is the caller's problem, not the mirror's.
      }
    }
    return sent;
  }

  private log(line: string): void {
    (this.o.log ?? (text => console.log(`[mirror] ${text}`)))(line);
  }
}

/** Splits a batch into requests of at most MAX_REQUEST_BYTES; a row too large to store is marked to skip. */
function chunks(changes: MirrorChange[], log: (line: string) => void): (MirrorChange & { skip?: boolean })[][] {
  const out: (MirrorChange & { skip?: boolean })[][] = [];
  let current: (MirrorChange & { skip?: boolean })[] = [];
  let bytes = 0;
  for (const change of changes) {
    const size = JSON.stringify(change.data).length + change.pk.length + 64;
    if (size > MAX_ROW_BYTES) {
      log(`${change.tbl} ${change.pk} is ${Math.round(size / 1000)} kB, too large to mirror: skipped`);
      current.push({ ...change, skip: true });
      continue;
    }
    if (current.length && bytes + size > MAX_REQUEST_BYTES) {
      out.push(current);
      current = [];
      bytes = 0;
    }
    current.push(change);
    bytes += size;
  }
  if (current.length) out.push(current);
  return out;
}

/**
 * Fills a fresh store (a new disk: no jobs, cursors or events) with this runner's rows from the watchdog. Returns
 * how many rows it restored, or null when the store wasn't fresh (a Mac's existing store is never touched).
 * Throws if the watchdog can't be read: starting empty on a disk that should have had state would triage,
 * post and release again.
 */
export async function restoreIfFresh(store: Store, client: StoreMirrorClient, runnerId: string, log: (line: string) => void = line => console.log(`[mirror] ${line}`)): Promise<number | null> {
  if (!store.freshForRestore()) return null;
  const rows: MirrorRow[] = [];
  let after = 0;
  for (;;) {
    const page = await retry(() => client.pull(runnerId, after, PULL_PAGE));
    rows.push(...page.rows);
    if (!page.more || page.next <= after) break;
    after = page.next;
  }
  if (!rows.length) {
    log(`the watchdog has no store for ${runnerId}: starting fresh`);
    return 0;
  }
  const restored = store.restoreMirror(rows);
  log(`restored ${restored} row(s) for ${runnerId} from the watchdog`);
  return restored;
}

async function retry<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= attempts) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
    }
  }
}

/**
 * Before `run` opens the store: with mirroring on, a new disk gets its store back from the watchdog. Its own
 * Store, closed again, so nothing else has written to it first.
 */
export async function restoreStoreOnStart(env: Pick<Environment, "home" | "heartbeatUrl" | "runnerId">, processEnv: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!storeMirrorEnabled(processEnv)) return;
  if (!env.heartbeatUrl) throw new Error("ISOBOT_STORE_MIRROR=1 needs ISOBOT_HEARTBEAT_URL (…/ping/<token>): the copy lives in the watchdog");
  const store = new Store(path.join(env.home, "runner.sqlite"));
  try {
    await restoreIfFresh(store, httpStoreMirror(env.heartbeatUrl), env.runnerId);
  } finally {
    store.close();
  }
}

/**
 * At start: with mirroring on, turns journaling on (queuing a full first copy the first time) and starts the
 * mirror. With it off, stops journaling, so a store that was mirrored once doesn't keep a growing journal.
 */
export function startStoreMirror(store: Store, env: Pick<Environment, "heartbeatUrl" | "runnerId">, processEnv: NodeJS.ProcessEnv = process.env): StoreMirror | null {
  if (!storeMirrorEnabled(processEnv)) {
    if (store.mirrorJournaling()) {
      store.setMirrorJournaling(false);
      console.log("[mirror] ISOBOT_STORE_MIRROR is off: stopped journaling (turning it on again sends a full copy)");
    }
    return null;
  }
  if (!env.heartbeatUrl) throw new Error("ISOBOT_STORE_MIRROR=1 needs ISOBOT_HEARTBEAT_URL (…/ping/<token>): the copy lives in the watchdog");
  const queued = store.setMirrorJournaling(true);
  if (queued) console.log(`[mirror] journaling on: sending a first full copy (${queued} rows)`);
  const mirror = new StoreMirror({ client: httpStoreMirror(env.heartbeatUrl), store, runnerId: env.runnerId });
  mirror.start();
  void mirror.sync();
  return mirror;
}

/** `doctor`'s line: whether mirroring is on, the journal's backlog and the last successful push. */
export function mirrorDoctorLine(store: Store, processEnv: NodeJS.ProcessEnv = process.env): { good: boolean | null; label: string; detail: string } {
  const label = "Store mirror (ISOBOT_STORE_MIRROR)";
  const status = store.mirrorStatus();
  if (!storeMirrorEnabled(processEnv)) {
    return { good: null, label: "Store mirror off: runner.sqlite lives only on this disk (ISOBOT_STORE_MIRROR=1 keeps a copy in the watchdog)", detail: "" };
  }
  const pushed = status.pushedAt ? `last push ${status.pushedAt}` : "nothing pushed yet";
  const detail = `${status.backlog} row(s) waiting, ${pushed}${status.error ? `, last error: ${status.error.slice(0, 120)}` : ""}${status.restoredAt ? `, restored ${status.restoredAt}` : ""}`;
  // A backlog is normal for a moment; a large one with an error means the watchdog isn't taking rows.
  return { good: !(status.error && status.backlog > 0), label, detail: status.journaling ? detail : `journaling not on yet (starts with the runner); ${detail}` };
}

/** `runner store-mirror status | seed | restore`. */
export async function storeMirrorCommand(verb: string | undefined, store: Store, env: Pick<Environment, "heartbeatUrl" | "runnerId">): Promise<number> {
  if (!env.heartbeatUrl) {
    console.error("needs ISOBOT_HEARTBEAT_URL (…/ping/<token>): the store's copy lives in the watchdog");
    return 2;
  }
  const client = httpStoreMirror(env.heartbeatUrl);
  if (verb === "seed") {
    const queued = store.mirrorJournaling() ? store.queueAllForMirror() : store.setMirrorJournaling(true);
    console.log(`queued ${queued} row(s); sending…`);
    const mirror = new StoreMirror({ client, store, runnerId: env.runnerId });
    const sent = await mirror.sync();
    const left = store.mirrorStatus().backlog;
    console.log(`sent ${sent} row(s) for ${env.runnerId}${left ? `; ${left} still waiting (the runner sends them, or run seed again)` : ""}`);
    if (!storeMirrorEnabled()) console.log("ISOBOT_STORE_MIRROR is off in runner.env: the runner stops journaling at its next start until you turn it on");
    return left ? 1 : 0;
  }
  if (verb === "restore") {
    if (!store.freshForRestore()) {
      console.error("this store already has jobs, cursors or events: a restore only fills a new, empty runner.sqlite");
      return 1;
    }
    const restored = await restoreIfFresh(store, client, env.runnerId);
    console.log(`restored ${restored ?? 0} row(s) for ${env.runnerId}`);
    return 0;
  }
  if (verb && verb !== "status") {
    console.error("usage: store-mirror [status | seed | restore]");
    return 2;
  }
  const status = store.mirrorStatus();
  console.log(`mirroring: ${storeMirrorEnabled() ? "on" : "off"} (ISOBOT_STORE_MIRROR), journaling ${status.journaling ? "on" : "off"}`);
  console.log(`journal: ${status.backlog} row(s) waiting; last push ${status.pushedAt ?? "never"}${status.error ? `; last error: ${status.error}` : ""}`);
  if (status.restoredAt) console.log(`restored from the watchdog ${status.restoredAt}`);
  const remote = await client.summary(env.runnerId).catch((error: Error) => error);
  if (remote instanceof Error) {
    console.log(`watchdog: ${remote.message}`);
    return 1;
  }
  console.log(`watchdog: ${remote.rows} row(s) for ${env.runnerId}${remote.rows ? `: ${Object.entries(remote.tables).map(([t, n]) => `${t} ${n}`).join(", ")}` : ""}`);
  return 0;
}
