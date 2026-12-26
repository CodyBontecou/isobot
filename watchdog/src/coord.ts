/**
 * Leader election for runners in the `auto` role (docs/runner.md#leader).
 *
 * One lease, held by one runner at a time. The holder runs every duty that must not run twice (triage, chat,
 * board, trains, store reads); every runner builds. A holder renews every ~20 s; if it stops (the Mac sleeps,
 * goes offline or is switched off), the lease runs out and the next runner to ask takes it.
 *
 * A runner marked preferred (the always-on Mac) gets the lease back: while another runner holds it, the
 * preferred one's claims set `yieldTo`, and the holder hands over when it is between duties.
 *
 * `epoch` goes up with every new holder. Shared-state writes carry it, so a holder that lost the lease without
 * knowing (asleep, offline) can't overwrite what its successor wrote.
 *
 * Kept free of Cloudflare APIs so it can be tested in Node.
 */
export interface Lease {
  holder: string;
  epoch: number;
  /** Epoch ms the lease runs out unless renewed. */
  until: number;
  /** Whether the holder is the preferred runner. */
  preferred: boolean;
  /** Whether the holder is the lane's backup (the always-on Mac for `cloud`): ahead of other Macs, behind the preferred one. */
  backup?: boolean;
  /** A preferred runner waiting for the holder to hand over, and when it last asked. */
  yieldTo: string | null;
  yieldAt?: number;
}

export interface ClaimRequest {
  runnerId: string;
  preferred: boolean;
  backup?: boolean;
}

const rank = (r: { preferred: boolean; backup?: boolean }) => r.preferred ? 2 : r.backup ? 1 : 0;

export interface ClaimResult {
  lease: Lease;
  leading: boolean;
}

export const LEASE_MS = 90_000;

export function claim(lease: Lease | null, request: ClaimRequest, now: number, ttlMs = LEASE_MS): ClaimResult {
  if (!lease || lease.until <= now) {
    // Free, or its holder went quiet: whoever asks first. A new epoch even when the same runner takes it back,
    // since it may have written nothing in between but can't know whether someone else did.
    return {
      lease: { holder: request.runnerId, epoch: (lease?.epoch ?? 0) + 1, until: now + ttlMs, preferred: request.preferred, ...(request.backup ? { backup: true } : {}), yieldTo: null },
      leading: true,
    };
  }
  if (lease.holder === request.runnerId) {
    // A preferred runner that stopped asking (it went away again) is no longer waiting.
    const waiting = lease.yieldTo && now - (lease.yieldAt ?? 0) < ttlMs ? { yieldTo: lease.yieldTo, yieldAt: lease.yieldAt } : { yieldTo: null, yieldAt: undefined };
    const { backup: _before, ...held } = lease;
    return { lease: { ...held, ...waiting, until: now + ttlMs, preferred: request.preferred, ...(request.backup ? { backup: true } : {}) }, leading: true };
  }
  if (rank(request) > rank(lease)) {
    return { lease: { ...lease, yieldTo: request.runnerId, yieldAt: now }, leading: false };
  }
  return { lease, leading: false };
}

/**
 * The holder gives the lease up (shutting down, or handing over to a preferred runner). With `yieldTo` set the
 * lease goes straight to that runner, so the runner that leaves can't win it back in a race.
 */
export function release(lease: Lease | null, runnerId: string, epoch: number, now: number, ttlMs = LEASE_MS): Lease | null {
  if (!lease || lease.holder !== runnerId || lease.epoch !== epoch) return lease;
  if (lease.yieldTo && now - (lease.yieldAt ?? 0) < ttlMs) return { holder: lease.yieldTo, epoch: lease.epoch + 1, until: now + ttlMs, preferred: true, yieldTo: null };
  return { ...lease, until: 0, yieldTo: null, yieldAt: undefined };
}

/** Whether `runnerId` may write shared state under `epoch` right now. */
export function mayWrite(lease: Lease | null, runnerId: string, epoch: number, now: number): boolean {
  return Boolean(lease && lease.holder === runnerId && lease.epoch === epoch && lease.until > now);
}

/**
 * Leader lanes (docs/runner.md#lanes). Each lane is its own lease with its own holder and epoch, so the leader
 * duties can be split between runners: `main` holds everything not moved yet, and `cloud` holds the duties
 * `cloudDuties` (runner/config/isobot.json) hands to the always-on control container. A runner that asks without
 * naming a lane (an older runner) asks for `main`, which is stored where the single lease always was.
 */
export const LANES = ["main", "cloud"] as const;
export type Lane = typeof LANES[number];

export function isLane(value: unknown): value is Lane {
  return typeof value === "string" && (LANES as readonly string[]).includes(value);
}

/** Where a lane's lease is kept in the Durable Object's storage. */
export function leaseKey(lane: Lane): string {
  return lane === "main" ? "lease" : `lease:${lane}`;
}

/**
 * Whether a push may write: `epochs` names, per lane, the epoch the runner believes it holds. Any one lane still
 * held under its epoch is enough, because the lanes' duties write disjoint cursors; a runner that holds none of the
 * lanes it names (it lost them without knowing) is refused, as before.
 */
export function mayWriteAny(leases: Partial<Record<Lane, Lease | null>>, runnerId: string, epochs: Partial<Record<Lane, number>>, now: number): boolean {
  return LANES.some(lane => epochs[lane] !== undefined && mayWrite(leases[lane] ?? null, runnerId, epochs[lane]!, now));
}

/** A push's `epochs`: `{ main: 4, cloud: 2 }`, or the older form, a bare `epoch` for `main`. */
export function pushEpochs(body: { epoch?: unknown; epochs?: unknown }): Partial<Record<Lane, number>> | null {
  if (body.epochs !== undefined) {
    if (!body.epochs || typeof body.epochs !== "object" || Array.isArray(body.epochs)) return null;
    const epochs: Partial<Record<Lane, number>> = {};
    for (const [lane, epoch] of Object.entries(body.epochs as Record<string, unknown>)) {
      if (!isLane(lane) || typeof epoch !== "number" || !Number.isInteger(epoch)) return null;
      epochs[lane] = epoch;
    }
    return epochs;
  }
  const epoch = Number(body.epoch);
  return Number.isInteger(epoch) ? { main: epoch } : null;
}

/** A shared-state row: a runner cursor or a triage mark (`table`), with `value` null for a deleted one. */
export interface SharedRow {
  table: "cursors" | "seen";
  key: string;
  value: string | null;
}

export function validRows(rows: unknown): rows is SharedRow[] {
  return Array.isArray(rows) && rows.every(row => row && typeof row === "object"
    && (row.table === "cursors" || row.table === "seen") && typeof row.key === "string" && row.key.length > 0
    && (row.value === null || typeof row.value === "string"));
}

/**
 * Job history every runner shares (runner/src/history.ts): a job or an event as JSON. Unlike shared rows, any
 * runner writes these, each under its own id, so no lease is needed; readers get every other runner's rows.
 */
export interface HistoryRow {
  kind: "job" | "event";
  key: string;
  /** When the job was last updated or the event happened (ISO), for pruning. */
  at: string;
  value: string;
}

export const HISTORY_PUSH_LIMIT = 500;

export function validHistory(rows: unknown): rows is HistoryRow[] {
  return Array.isArray(rows) && rows.length <= HISTORY_PUSH_LIMIT && rows.every(row => row && typeof row === "object"
    && (row.kind === "job" || row.kind === "event") && typeof row.key === "string" && row.key.length > 0 && row.key.length <= 300
    && typeof row.at === "string" && row.at.length <= 40 && typeof row.value === "string" && row.value.length <= 20_000);
}
