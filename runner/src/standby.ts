/**
 * The control container as a backup for the Macs (docs/control.md, "Standby"). Its Worker starts it with
 * ISOBOT_STANDBY=1 when no Mac leads. Once one has led again for a while the container takes nothing new, hands its
 * queue and lane over, lets builds and CI waits finish, and exits: a Container bills its memory for as long as it's up.
 */
import { CONTROL_RUNNER_ID, type Builds } from "./config.js";
import type { CoordinatorStatus } from "./leader.js";

/** A Mac must have led without a break for this long: one that's rebooting its way back isn't relied on yet. */
export const RELY_ON_MAC_MS = 10 * 60_000;
/** Nothing left to do for this long before it exits, so its last job states reach the shared history. */
export const QUIET_MS = 90_000;

export class Standby {
  private macSince: number | null = null;
  private quietSince: number | null = null;
  /** Finishing up: no new work, no lanes. */
  leaving = false;

  constructor(private readonly runnerId: string, private readonly now: () => number = Date.now) {}

  /** One look (every minute). `status` null: the watchdog didn't answer, so nothing changes. */
  tick(status: Pick<CoordinatorStatus, "lease"> | null, done: boolean): "leave" | "stay" | "exit" | null {
    if (!status) return null;
    const now = this.now();
    // Only Macs ask for the main lane.
    const mac = status.lease && status.lease.until > now && status.lease.holder !== this.runnerId;
    if (!mac) {
      this.macSince = this.quietSince = null;
      if (!this.leaving) return null;
      this.leaving = false;
      return "stay";
    }
    this.macSince ??= now;
    if (!this.leaving) {
      if (now - this.macSince < RELY_ON_MAC_MS) return null;
      this.leaving = true;
      return "leave";
    }
    if (!done) { this.quietSince = null; return null; }
    this.quietSince ??= now;
    return now - this.quietSince >= QUIET_MS ? "exit" : null;
  }
}

/** A deploy restarts the container, which hands its lane to a Mac for a minute or so: no reason to change. */
export const CONTROL_GONE_MS = 3 * 60_000;

/** ISOBOT_BUILDS=auto on a Mac: parity work while the control container leads the cloud lane, everything while it's away. */
export class AutoBuilds {
  private goneSince: number | null = null;

  constructor(private readonly clock: () => number = Date.now) {}

  /** `cloudHolder`: who leads the cloud lane, as last heard; null when this runner doesn't know. */
  now(cloudHolder: string | null): Builds {
    if (cloudHolder === null || cloudHolder === CONTROL_RUNNER_ID) { this.goneSince = null; return "parity"; }
    this.goneSince ??= this.clock();
    return this.clock() - this.goneSince >= CONTROL_GONE_MS ? "on" : "parity";
  }

  /**
   * Whether now() is an answer, not the wait for one: after a restart, or while the container may only be restarting,
   * it says "parity" without knowing that anyone else builds. Queued jobs stay here until this is true.
   */
  settled(cloudHolder: string | null): boolean {
    return cloudHolder === CONTROL_RUNNER_ID || this.now(cloudHolder) === "on";
  }
}
