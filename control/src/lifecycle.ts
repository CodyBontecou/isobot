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
