/**
 * Shared job history between runners (docs/runner.md#shared-history).
 *
 * Each Mac keeps its own jobs and events in runner.sqlite, so without this one runner can't see what another
 * built, failed or retried. Every runner sends its own jobs and events to the watchdog (under its runner id)
 * and fetches everyone else's into peer_jobs and peer_events. Status, inspect, chat, the board and the
 * auto-retry read the merged view (Store.history*); the pipeline only ever acts on this Mac's own jobs.
 */
import type { HistoryRow, PeerHistoryRow, Store } from "./store.js";

/** How often each runner sends and fetches. */
export const HISTORY_SYNC_MS = 60_000;
const PUSH_BATCH = 200;
/** The first sync sends every job and this much of the event log. */
const BACKFILL_DAYS = 30;
/** Peer events kept locally (the watchdog keeps 60 days). */
const PEER_EVENT_DAYS = 60;
const VERSION_KEY = "shared:history_version";
const SEEDED_KEY = "shared:history_seeded";

export interface HistoryClient {
  push(runnerId: string, rows: HistoryRow[]): Promise<{ ok: boolean; version: number }>;
  pull(since: number, runnerId: string): Promise<{ rows: PeerHistoryRow[]; version: number; more: boolean }>;
}

/** The watchdog's history routes, at the same address and token as the heartbeat (`…/ping/<token>`). */
export function httpHistory(heartbeatUrl: string, fetchImpl: typeof fetch = fetch): HistoryClient {
  const match = /^(.*)\/ping\/([^/?#]+)\/?$/.exec(heartbeatUrl.trim());
  if (!match) throw new Error("ISOBOT_HEARTBEAT_URL must end in /ping/<token> to share job history");
  const [, base, token] = match;
  const call = async <T>(method: "GET" | "POST", query: string, body?: unknown): Promise<T> => {
    const response = await fetchImpl(`${base}/history/${token}${query}`, {
      method, signal: AbortSignal.timeout(20_000),
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`watchdog history: HTTP ${response.status}${response.status === 404 ? " (deploy the watchdog: npm run watchdog:deploy)" : ""}`);
    return await response.json() as T;
  };
  return {
    push: (runnerId, rows) => call("POST", "", { runnerId, rows }),
    pull: (since, runnerId) => call("GET", `?since=${since}&runner=${encodeURIComponent(runnerId)}`),
  };
}

export class HistorySync {
  private lastError: string | null = null;

  constructor(private readonly o: { client: HistoryClient; store: Store; runnerId: string; now?: () => number; log?: (line: string) => void }) {}

  /** One exchange: send what changed here, then fetch what changed elsewhere. Never throws. */
  async tick(): Promise<{ sent: number; fetched: number }> {
    const { store } = this.o;
    const now = this.o.now?.() ?? Date.now();
    let sent = 0;
    let fetched = 0;
    try {
      if (!store.cursor(SEEDED_KEY)) {
        store.queueAllHistory(new Date(now - BACKFILL_DAYS * 86_400_000).toISOString());
        store.setCursor(SEEDED_KEY, new Date(now).toISOString());
      }
      for (;;) {
        const { rows, seq } = store.historyChanges(PUSH_BATCH);
        if (!seq) break;
        if (rows.length) await this.o.client.push(this.o.runnerId, rows);
        store.historySent(seq);
        sent += rows.length;
      }
      let since = Number(store.cursor(VERSION_KEY) ?? 0) || 0;
      for (;;) {
        const page = await this.o.client.pull(since, this.o.runnerId);
        store.applyPeerHistory(page.rows);
        fetched += page.rows.length;
        since = page.version;
        store.setCursor(VERSION_KEY, String(since));
        if (!page.more) break;
      }
      store.prunePeerEvents(new Date(now - PEER_EVENT_DAYS * 86_400_000).toISOString());
      if (this.lastError) this.log("working again");
      this.lastError = null;
    } catch (error) {
      const message = (error as Error).message;
      // Once per kind of failure, not every minute; what wasn't sent stays queued.
      if (message !== this.lastError) this.log(`sync failed, will retry: ${message}`);
      this.lastError = message;
    }
    return { sent, fetched };
  }

  private log(line: string): void {
    (this.o.log ?? (text => console.log(`[history] ${text}`)))(line);
  }
}
