/**
 * When the control Durable Object starts the runner Container. Kept free of Cloudflare APIs so it's tested in Node.
 */
export interface RunnerState {
  startedAt: number | null;
  starts: number;
  lastReason: string | null;
  exitedAt: number | null;
  lastExit: string | null;
  /** Start times in the last CRASH_WINDOW_MS, for the crash-loop brake. */
  recentStarts: number[];
}

/** What `lastExit` says after a stop on purpose. */
export const PLANNED_STOP = "stopped for a restart";

/** A start this recent is still coming up: don't start it twice. */
export const BOOT_GRACE_MS = 2 * 60_000;
export const CRASH_WINDOW_MS = 30 * 60_000;
/** This many starts in the window means it keeps dying: slow down to one start every CRASH_PAUSE_MS. */
export const CRASH_STARTS = 5;
export const CRASH_PAUSE_MS = 10 * 60_000;

/** `always`: the runner is up all the time. `standby`: only while no Mac leads (docs/control.md, "Standby"). */
export type Mode = "always" | "standby";
export const isMode = (value: unknown): value is Mode => value === "always" || value === "standby";

/** No Mac has led for this long: long enough for one to restart or update itself. */
export const UNCOVERED_MS = 5 * 60_000;
/** The watchdog hasn't answered for this long: better a runner too many than none. */
export const UNKNOWN_MS = 15 * 60_000;

/** Since when no Mac has been known to lead, and whether that's because the watchdog didn't answer. */
export interface Uncovered { since: number; unknown: boolean }

/**
 * In standby, whether a container that's off should come up. `holder` leads the cloud lane now; null: nobody does;
 * undefined: the watchdog didn't answer.
 */
export function decideStandby(uncovered: Uncovered | null, holder: string | null | undefined, now: number): { uncovered: Uncovered | null; start: boolean; reason: string } {
  if (holder) return { uncovered: null, start: false, reason: `standby: ${holder} leads` };
  const unknown = holder === undefined;
  const next = uncovered?.unknown === unknown ? uncovered : { since: now, unknown };
  const start = now - next.since >= (unknown ? UNKNOWN_MS : UNCOVERED_MS);
  return { uncovered: next, start, reason: `standby: ${unknown ? "the watchdog doesn't answer" : "no Mac leads"}` };
}

/** The lane's holder from the watchdog's status, while its lease runs. */
export function cloudHolder(status: { leases?: { cloud?: { holder: string; until: number } | null } }, now: number): string | null {
  const lease = status.leases?.cloud;
  return lease && lease.until > now ? lease.holder : null;
}

/** The watchdog's token: the end of ISOBOT_HEARTBEAT_URL (…/ping/<token>) in the runner's env. The last line wins. */
export function watchdogToken(env: string): string | null {
  return [...env.matchAll(/^\s*(?:export\s+)?ISOBOT_HEARTBEAT_URL=["']?\S*\/ping\/([^/\s"'?#]+)/gm)].at(-1)?.[1] ?? null;
}

export function decideStart(state: RunnerState, running: boolean, now: number): { start: boolean; reason: string } {
  if (running) return { start: false, reason: "running" };
  const recent = state.recentStarts.filter(at => now - at < CRASH_WINDOW_MS);
  const last = recent.at(-1);
  if (last !== undefined && now - last < BOOT_GRACE_MS && state.exitedAt === null) return { start: false, reason: "starting" };
  // A stop on purpose (a restart onto a new deploy) starts again at once and isn't a crash.
  if (state.lastExit === PLANNED_STOP) return { start: true, reason: "restart" };
  if (recent.length >= CRASH_STARTS && last !== undefined && now - last < CRASH_PAUSE_MS) {
    return { start: false, reason: `crash loop: ${recent.length} starts in ${CRASH_WINDOW_MS / 60_000} min, next in ${Math.ceil((CRASH_PAUSE_MS - (now - last)) / 60_000)} min` };
  }
  return { start: true, reason: state.startedAt === null ? "first start" : `not running${state.lastExit ? ` (${state.lastExit})` : ""}` };
}

/** The state after a start at `now`. */
export function started(state: RunnerState, now: number, reason: string): RunnerState {
  return {
    ...state, startedAt: now, starts: state.starts + 1, lastReason: reason, exitedAt: null, lastExit: null,
    recentStarts: [...state.recentStarts.filter(at => now - at < CRASH_WINDOW_MS), now],
  };
}

/**
 * The Worker's secrets named `<prefix>_<NAME>` (RUNNER_ENV_EXTRA, RUNNER_ENV_GITHUB_APP, …), sorted by name. A secret
 * can't be read back, so each group of keys added later gets its own secret instead of a retyped RUNNER_ENV.
 */
function extras(env: Record<string, unknown>, prefix: string): [string, string][] {
  return Object.entries(env)
    .filter((entry): entry is [string, string] => entry[0].startsWith(`${prefix}_`) && typeof entry[1] === "string")
    .sort(([a], [b]) => a.localeCompare(b));
}

/** The container's runner.env: RUNNER_ENV, then every RUNNER_ENV_<NAME> secret by name. Later lines win. */
export function runnerEnv(env: { RUNNER_ENV: string } & Record<string, unknown>): string {
  return [env.RUNNER_ENV, ...extras(env, "RUNNER_ENV").map(([, text]) => text)].filter(part => part?.trim()).join("\n");
}

/**
 * The container's key files: RUNNER_FILES merged with every RUNNER_FILES_<NAME> secret (each JSON
 * {"<path under $HOME>": "<base64>"}; later names win a path). One that isn't a JSON object is skipped and named in
 * `skipped`, so a bad extra can't keep the runner from starting; boot.mjs still checks every path.
 */
export function runnerFiles(env: { RUNNER_FILES?: string } & Record<string, unknown>): { json?: string; skipped: string[] } {
  const parts: [string, string][] = [...(env.RUNNER_FILES?.trim() ? [["RUNNER_FILES", env.RUNNER_FILES] as [string, string]] : []), ...extras(env, "RUNNER_FILES")];
  const merged: Record<string, unknown> = {};
  const skipped: string[] = [];
  for (const [name, text] of parts) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      Object.assign(merged, parsed);
    } catch {
      skipped.push(name);
    }
  }
  return { json: Object.keys(merged).length ? JSON.stringify(merged) : undefined, skipped };
}
