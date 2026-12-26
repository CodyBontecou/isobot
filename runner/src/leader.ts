/**
 * Leader election for runners in the `auto` role (docs/runner.md#leader).
 *
 * Every auto runner builds. One of them, the leader, also runs the duties that must not run twice: triage,
 * the staff chat, the board, 💻 handoff, the release trains and the store reads. Who leads is a lease in the
 * watchdog (watchdog/src/coord.ts), renewed every RENEW_MS; when the leader's Mac sleeps or goes off, the lease
 * runs out and another runner takes over.
 *
 * Those duties keep their place in cursors and triage marks (store.ts). The leader sends every change to the
 * watchdog as it goes; a runner taking over first fetches what changed since it last led, so it carries on
 * where the last leader stopped instead of posting, triaging or releasing again.
 */
import type { SharedRow, Store } from "./store.js";

/**
 * Leader lanes (docs/runner.md#lanes): the leader duties split into two leases. `main` keeps every duty not moved
 * yet, including those only a Mac can do (ASO's tracker, the 💻 handoff, Scrawl, App Store uploads); `cloud`
 * holds the duties named in `cloudDuties`, which the always-on control container leads while it's up. A Mac
 * runner asks for both, so with no control container, or with it down, the Macs lead everything as before.
 */
export type Lane = "main" | "cloud";
export const LANES: Lane[] = ["main", "cloud"];

export const RENEW_MS = 20_000;
/** The watchdog's lease length (coord.ts LEASE_MS). */
export const LEASE_MS = 90_000;
/**
 * A leader that can't renew stops leading this long before its lease could run out, so it has stopped before
 * anyone else can take over. Measured on this Mac's clock from the last renewal it got, never the watchdog's.
 */
const STOP_MARGIN_MS = 25_000;
const VERSION_KEY = "shared:version";
const PUSH_BATCH = 500;

export interface ClaimReply {
  /** The lane the watchdog answered for; a watchdog from before lanes leaves it out. */
  lane?: Lane;
  leading: boolean;
  holder: string;
  epoch: number;
  until: number;
  yieldTo: string | null;
  version: number;
}

export interface Coordinator {
  claim(runnerId: string, preferred: boolean, lane?: Lane, backup?: boolean): Promise<ClaimReply>;
  release(runnerId: string, epoch: number, lane?: Lane): Promise<void>;
  /** `epochs`: the epoch of each lane this runner holds; the watchdog takes the push if any of them is current. */
  push(runnerId: string, epochs: Partial<Record<Lane, number>>, rows: SharedRow[], seed?: boolean): Promise<{ ok: boolean; version: number; reason?: string }>;
  /** `exclude`: leave out the rows this runner wrote itself (it has them). */
  pull(since: number, exclude?: string): Promise<{ rows: SharedRow[]; version: number; more: boolean }>;
  status(): Promise<CoordinatorStatus>;
}

export interface LeaseView { holder: string; epoch: number; until: number; yieldTo: string | null }

export interface CoordinatorStatus {
  /** When the leader last sent a healthy heartbeat (ms), or null. */
  lastPing?: number | null;
  lease: LeaseView | null;
  /** Each lane's lease (older watchdogs send only `lease`, which is `main`). */
  leases?: Partial<Record<Lane, LeaseView | null>>;
  runners: Record<string, { at: number; preferred: boolean; leading: boolean; lanes?: Lane[] }>;
  version: number;
}

/** The watchdog's coordinator, at the same address and token as the heartbeat (`…/ping/<token>`). */
export function httpCoordinator(heartbeatUrl: string, fetchImpl: typeof fetch = fetch): Coordinator {
  const match = /^(.*)\/ping\/([^/?#]+)\/?$/.exec(heartbeatUrl.trim());
  if (!match) throw new Error("ISOBOT_HEARTBEAT_URL must end in /ping/<token> for the auto and control roles");
  const [, base, token] = match;
  const call = async <T>(method: "GET" | "POST", route: string, body?: unknown, query = ""): Promise<T> => {
    const response = await fetchImpl(`${base}/${route}/${token}${query}`, {
      method, signal: AbortSignal.timeout(15_000),
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    // A refused push (409) still answers with JSON saying why.
    if (!response.ok && response.status !== 409) throw new Error(`coordinator ${route}: HTTP ${response.status}`);
    return await response.json() as T;
  };
  return {
    claim: (runnerId, preferred, lane = "main", backup = false) => call("POST", "lease", { runnerId, preferred, lane, ...(backup ? { backup } : {}) }),
    release: async (runnerId, epoch, lane = "main") => { await call("POST", "release", { runnerId, epoch, lane }); },
    // `epoch` too, for a watchdog from before lanes, which reads only that (main's).
    push: (runnerId, epochs, rows, seed = false) => call("POST", "shared", { runnerId, epochs, ...(epochs.main !== undefined ? { epoch: epochs.main } : {}), rows, seed }),
    pull: (since, exclude) => call("GET", "shared", undefined, `?since=${since}${exclude ? `&exclude=${encodeURIComponent(exclude)}` : ""}`),
    status: () => call("GET", "status"),
  };
}

export type LeaderChange =
  /** Took the lane's lease, fetched the shared state: start that lane's duties. */
  | { kind: "gained"; lane: Lane; epoch: number; from: string | null }
  /** Lost it (another runner holds it, or this one couldn't renew in time): stop them. */
  | { kind: "lost"; lane: Lane; reason: string }
  /** Handed it on: to the preferred runner, or to whoever asks next (`to` null: this one is paused). */
  | { kind: "yielded"; lane: Lane; to: string | null };

export interface LaneOptions {
  lane: Lane;
  /** Takes this lane back whenever it's up (the always-on Mac for `main`, the control container for `cloud`). */
  preferred: boolean;
  /** Takes this lane from any runner but the preferred one: the always-on Mac, while the control container is away. */
  backup?: boolean;
}

export interface LeadershipOptions {
  coordinator: Coordinator;
  store: Store;
  runnerId: string;
  /** The lanes this runner asks for. Default: `main` only, as before lanes. */
  lanes?: LaneOptions[];
  /** Shorthand for `lanes: [{ lane: "main", preferred }]`. */
  preferred?: boolean;
  /** Whether this runner is between that lane's duties, so it can hand over without cutting one short. Settable later. */
  idle?: (lane: Lane) => boolean;
  now?: () => number;
  log?: (line: string) => void;
}

interface LaneState {
  options: LaneOptions;
  leading: boolean;
  epoch: number;
  /** When the last renewal came back, on this runner's clock. */
  renewedAt: number;
  holder: string | null;
}

export class Leadership {
  private readonly lanes: LaneState[];
  private waitingForSeed = false;
  /**
   * Whether the watchdog knows lanes (it names the lane in its claim replies). Until it does, no catch-up reads: a
   * watchdog from before lanes ignores `exclude` and would send this runner's own writes back over newer ones.
   */
  private lanesKnown = false;
  /** Whether this runner is between a lane's duties (see LeadershipOptions.idle). */
  idle: (lane: Lane) => boolean;
  /** True while this runner shouldn't lead (`runner pause`): it hands every lane on when idle and doesn't ask. */
  standby: () => boolean = () => false;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(private readonly o: LeadershipOptions) {
    this.now = o.now ?? Date.now;
    this.idle = o.idle ?? (() => true);
    this.log = o.log ?? (line => console.log(`[leader] ${line}`));
    const lanes = o.lanes?.length ? o.lanes : [{ lane: "main" as Lane, preferred: o.preferred ?? false }];
    this.lanes = lanes.map(options => ({ options, leading: false, epoch: 0, renewedAt: 0, holder: null }));
  }

  /** Whether this runner leads the `main` lane (what "leads" meant before lanes). */
  get leading(): boolean {
    return this.leads("main");
  }

  /** Whether this runner leads `lane` right now. */
  leads(lane: Lane): boolean {
    return this.lanes.some(l => l.options.lane === lane && l.leading);
  }

  /** Whether it leads any lane. */
  get leadingAny(): boolean {
    return this.lanes.some(l => l.leading);
  }

  /** The lanes this runner asks for. */
  get laneNames(): Lane[] {
    return this.lanes.map(l => l.options.lane);
  }

  /** Who leads `main` (or `lane`), as far as this runner last heard. */
  get leader(): string | null {
    return this.holderOf("main");
  }

  holderOf(lane: Lane): string | null {
    return this.lanes.find(l => l.options.lane === lane)?.holder ?? null;
  }

  /** One renewal of every lane; call every RENEW_MS. Returns what changed, if anything. Never throws. */
  async tick(): Promise<LeaderChange[]> {
    const changes: LeaderChange[] = [];
    for (const lane of this.lanes) {
      const change = await this.tickLane(lane);
      if (change) changes.push(change);
    }
    // Keep up with what the other lane's leader writes: its cursors are this runner's to carry on from the moment
    // it takes that lane over, and the chat and board read them meanwhile. The lanes' duties write disjoint keys,
    // so another runner's rows only ever replace what this one wrote to a lane it has since lost.
    if (this.leadingAny && this.lanesKnown) {
      await this.pullAll(false).catch(error => this.log(`couldn't fetch the shared state: ${(error as Error).message}`));
    }
    if (this.leadingAny) await this.pushChanges();
    return changes;
  }

  private async tickLane(lane: LaneState): Promise<LeaderChange | null> {
    const name = lane.options.lane;
    if (this.standby()) {
      if (!lane.leading) return null;
      if (this.idle(name) && await this.pushChanges()) {
        await this.o.coordinator.release(this.o.runnerId, lane.epoch, name).catch(() => undefined);
        lane.leading = false;
        lane.holder = null;
        return { kind: "yielded", lane: name, to: null };
      }
      // Busy (or the push failed): keep the lease until it can hand over cleanly.
    }
    const before = lane.holder;
    let reply: ClaimReply;
    try {
      reply = await this.o.coordinator.claim(this.o.runnerId, lane.options.preferred, name, lane.options.backup);
    } catch (error) {
      // The watchdog is unreachable (or this runner is offline): keep leading only while no one else can have taken over.
      if (lane.leading && this.now() - lane.renewedAt > LEASE_MS - STOP_MARGIN_MS) {
        return this.drop(lane, `couldn't renew the lease: ${(error as Error).message}`);
      }
      return null;
    }
    lane.holder = reply.holder;
    if (reply.lane === name) this.lanesKnown = true;
    if (!reply.leading) {
      return lane.leading ? this.drop(lane, `${reply.holder} holds the lease now`) : null;
    }
    lane.renewedAt = this.now();
    if (!lane.leading || reply.epoch !== lane.epoch) {
      if (reply.version === 0) {
        // Nothing shared yet. Leading now would start triage and the trains with this runner's cursors, which on a
        // fresh disk means doing everything again. Wait for `runner shared seed` from the Mac that was primary.
        if (!this.waitingForSeed) this.log("the shared state is empty: run `runner shared seed` on the Mac that has been primary");
        this.waitingForSeed = true;
        await this.o.coordinator.release(this.o.runnerId, reply.epoch, name).catch(() => undefined);
        lane.holder = null;
        return null;
      }
      this.waitingForSeed = false;
      try {
        // The epoch first: a push made while pulling must carry it.
        lane.epoch = reply.epoch;
        await this.pullAll(true);
      } catch (error) {
        // Without the latest state it must not lead. Give the lease back so nobody waits on it.
        this.log(`couldn't fetch the shared state: ${(error as Error).message}`);
        await this.o.coordinator.release(this.o.runnerId, reply.epoch, name).catch(() => undefined);
        lane.leading = false;
        return null;
      }
      lane.leading = true;
      await this.pushChanges();
      return { kind: "gained", lane: name, epoch: reply.epoch, from: before && before !== this.o.runnerId ? before : null };
    }
    if (reply.yieldTo && reply.yieldTo !== this.o.runnerId && this.idle(name)) {
      // Everything sent first, so the preferred runner starts where this one stopped.
      if (!await this.pushChanges()) return null;
      await this.o.coordinator.release(this.o.runnerId, lane.epoch, name).catch(() => undefined);
      lane.leading = false;
      lane.holder = reply.yieldTo;
      return { kind: "yielded", lane: name, to: reply.yieldTo };
    }
    return null;
  }

  /** On shutdown: send what's left and give every lane up, so another runner takes over at once. */
  async stepDown(): Promise<void> {
    if (!this.leadingAny) return;
    await this.pushChanges();
    for (const lane of this.lanes) {
      if (!lane.leading) continue;
      lane.leading = false;
      await this.o.coordinator.release(this.o.runnerId, lane.epoch, lane.options.lane).catch(() => undefined);
    }
  }

  /** Sends shared changes made since the last push. False if they couldn't all go (they stay queued). */
  async pushChanges(): Promise<boolean> {
    const epochs: Partial<Record<Lane, number>> = {};
    for (const lane of this.lanes) if (lane.leading) epochs[lane.options.lane] = lane.epoch;
    if (!Object.keys(epochs).length) return false;
    for (;;) {
      const { rows, seq } = this.o.store.sharedChanges(PUSH_BATCH);
      if (!rows.length) return true;
      let result: { ok: boolean; version: number; reason?: string };
      try {
        result = await this.o.coordinator.push(this.o.runnerId, epochs, rows);
      } catch (error) {
        this.log(`push failed, kept for the next one: ${(error as Error).message}`);
        return false;
      }
      if (!result.ok) {
        // Someone else leads: what this runner wrote since losing the lease is not theirs to take.
        this.log(`push refused (${result.reason ?? "not the leader"})`);
        return false;
      }
      this.o.store.sharedSent(rows, seq);
      // The version isn't moved on here: another lane's leader may have written in between, and only a pull
      // (which leaves this runner's own rows out) may step over those.
    }
  }

  /** Seeds an empty shared copy with every shared row on this Mac (`runner shared seed`). */
  static async seed(coordinator: Coordinator, store: Store, runnerId: string): Promise<number> {
    const rows = store.allShared();
    if (!rows.length) throw new Error("this Mac has no shared state to seed from");
    // One request: the watchdog takes a seed only while its copy is empty, so it can't arrive in parts.
    const result = await coordinator.push(runnerId, {}, rows, true);
    if (!result.ok) throw new Error(`not seeded: ${result.reason ?? "refused"}`);
    store.clearSharedChanges();
    store.setCursor(VERSION_KEY, String(result.version));
    return rows.length;
  }

  private async pullAll(report: boolean): Promise<void> {
    let since = Number(this.o.store.cursor(VERSION_KEY) ?? 0) || 0;
    let fetched = 0;
    for (;;) {
      const page = await this.o.coordinator.pull(since, this.o.runnerId);
      this.o.store.applyShared(page.rows);
      fetched += page.rows.length;
      if (page.version !== since) this.o.store.setCursor(VERSION_KEY, String(page.version));
      since = page.version;
      if (!page.more) break;
    }
    if (report || fetched) this.log(`fetched ${fetched} shared row(s), now at version ${since}`);
  }

  private drop(lane: LaneState, reason: string): LeaderChange {
    lane.leading = false;
    this.log(`stepped down from ${lane.options.lane}: ${reason}`);
    return { kind: "lost", lane: lane.options.lane, reason };
  }
}
