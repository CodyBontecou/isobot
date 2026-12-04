/**
 * This runner's state, mirrored to Cloudflare (docs/runner.md#state-mirror).
 *
 * runner.sqlite is the runner's memory: its jobs and their timelines, every cursor and triage mark, pending
 * follow-ups and the record of side effects. Kept only on one Mac's disk, it dies with that disk, and a runner
 * can't move to a machine without one (the always-on Container of Phase 3). So every write to its own tables is
 * noted (Store.mirrorChanges) and sent within a minute to the sandbox Worker's RunnerState Durable Object, under
 * this runner's id; `state restore` rebuilds an empty store from that copy.
 *
 * The local store stays the one the runner reads and writes: the mirror is a copy, a minute behind at most.
 */
import type { MirrorRow, Store } from "./store.js";

export const STATE_SYNC_MS = 60_000;
const PUSH_BATCH = 500;
const SEEDED_KEY = "builds:state_mirror_seeded";

export interface StateRow { table: string; key: string; row: Record<string, unknown> }
export interface StateStats { tables: Record<string, number>; updatedAt: string | null }

export interface StateClient {
  push(runnerId: string, changes: MirrorRow[]): Promise<{ applied: number }>;
  page(runnerId: string, after: string | null): Promise<{ rows: StateRow[]; next: string | null }>;
  stats(runnerId: string): Promise<StateStats>;
}

/** The sandbox Worker's /state routes (ISOBOT_SANDBOX_URL, ISOBOT_SANDBOX_TOKEN). */
export function httpState(sandbox: { url: string; token: string }, fetchImpl: typeof fetch = fetch): StateClient {
  const call = async <T>(method: "GET" | "POST", route: string, body?: unknown): Promise<T> => {
    const response = await fetchImpl(`${sandbox.url}${route}`, {
      method, signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${sandbox.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const text = (await response.text()).trim().slice(0, 300);
      throw new Error(`state mirror: HTTP ${response.status}${response.status === 404 ? " (deploy the sandbox Worker: npm run sandbox:deploy)" : ""}${text ? `: ${text}` : ""}`);
    }
    return await response.json() as T;
  };
  const base = (runnerId: string) => `/state/${encodeURIComponent(runnerId)}`;
  return {
    push: (runnerId, changes) => call("POST", base(runnerId), { changes }),
    page: (runnerId, after) => call("GET", `${base(runnerId)}${after ? `?after=${encodeURIComponent(after)}` : ""}`),
    stats: runnerId => call("GET", `${base(runnerId)}/stats`),
  };
}

export class StateMirror {
  private lastError: string | null = null;
  lastSentAt: number | null = null;

  constructor(private readonly o: { client: StateClient; store: Store; runnerId: string; now?: () => number; log?: (line: string) => void }) {}

  /** Sends everything queued. Never throws; what wasn't sent stays queued for the next tick. */
  async tick(): Promise<{ sent: number; error?: string }> {
    const { store } = this.o;
    let sent = 0;
    try {
      // The first sync sends every row, so the copy starts complete. The cursor is job-scoped style
      // (`builds:`), so it isn't shared with the other runners: each mirrors its own store.
      if (!store.cursor(SEEDED_KEY)) {
        store.queueMirrorAll();
        store.setCursor(SEEDED_KEY, new Date(this.o.now?.() ?? Date.now()).toISOString());
      }
      for (;;) {
        const { rows, seq } = store.mirrorChanges(PUSH_BATCH);
        if (!seq) break;
        if (rows.length) await this.o.client.push(this.o.runnerId, rows);
        store.mirrorSent(seq);
        sent += rows.length;
      }
      this.lastSentAt = this.o.now?.() ?? Date.now();
      if (this.lastError) this.log("working again");
      this.lastError = null;
      return { sent };
    } catch (error) {
      const message = (error as Error).message;
      if (message !== this.lastError) this.log(`sync failed, will retry: ${message}`);
      this.lastError = message;
      return { sent, error: message };
    }
  }

  private log(line: string): void {
    (this.o.log ?? (text => console.log(`[state] ${text}`)))(line);
  }
}

/**
 * Rebuilds an empty store from this runner's mirrored copy. Refuses a store that has jobs or events: restoring
 * over live state would mix two histories. Returns the rows written.
 */
export async function restoreState(o: { client: StateClient; store: Store; runnerId: string; log?: (line: string) => void }): Promise<number> {
  if (!o.store.isEmpty()) throw new Error("this runner's store already has jobs or events: restore only into a fresh runner.sqlite");
  const rows: StateRow[] = [];
  let after: string | null = null;
  do {
    const page = await o.client.page(o.runnerId, after);
    rows.push(...page.rows);
    after = page.next;
  } while (after);
  if (!rows.length) throw new Error(`no mirrored state for runner ${o.runnerId}`);
  const written = o.store.restoreMirror(rows);
  // The restored store was mirrored already: don't send it all again.
  o.store.setCursor(SEEDED_KEY, new Date().toISOString());
  o.store.mirrorSent(Number.MAX_SAFE_INTEGER);
  o.log?.(`restored ${written} row(s) for ${o.runnerId}`);
  return written;
}
