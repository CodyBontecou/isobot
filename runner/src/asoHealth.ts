/**
 * Whether the ASO Tracker is still measuring ranks (aso.ts reads its `health` tool every hour).
 *
 * From Dec 15 to Dec 21 2026 Apple refused nearly every App Store search the tracker made, and no rank was
 * recorded for a week. Nothing said so: the tracker failed its own jobs quietly, the ASO train saw an empty phrase
 * table ("no tracked phrases today") and research went ahead on week-old numbers. A Whereday download dip in the
 * same week couldn't be checked against ranks. This turns the tracker's state into problems the owner hears about
 * once (again daily while they last, and when they clear), a line on the board, and a caveat for research.
 */

export interface TrackerStoreHealth {
  pausedUntil: string | null;
  blockStreak: number;
  lastSuccessAt: string | null;
  lastFailure: { at: string; error: string } | null;
  last24h: { ok: number; failed: number; skipped: number };
}

/** The tracker's `health` tool (aso-tracker src/main/service.ts `Tracker.health`). */
export interface TrackerHealth {
  at: string;
  stores: Partial<Record<"appstore" | "play", TrackerStoreHealth>>;
  apps: { id: string; name: string; store: "appstore" | "play"; autoCheck: string; lastCheckDoneAt: string | null; lastCheckFailed: { at: string; error: string } | null }[];
  databaseBytes: number;
  warnings: string[];
}

export interface TrackerProblem { key: string; text: string }

/** What the runner keeps between checks: `aso:tracker:health`. */
export interface TrackerState {
  at: string;
  health: TrackerHealth | null;
  problems: TrackerProblem[];
  /** Health reads that failed in a row (the tracker didn't answer, or is too old to have `health`). */
  failures: number;
  lastError?: string;
  /** What the owner was last told, and when. */
  alerted: { keys: string[]; at: string } | null;
}

const HOUR = 3_600_000;
/** No search through for this long, while the store has followed apps: ranks have stopped. */
export const STALE_SEARCH_MS = 26 * HOUR;
/** A followed app with no finished check for this long past its schedule. */
export const LATE_CHECK_MS = 26 * HOUR;
/** In the last 24 h at least this many searches were sent, and most were refused. */
export const REFUSED_MIN = 20;
/** The tracker's database past this size (it grew to 1.4 GB of skipped-search rows in December 2026). */
export const DB_WARN_BYTES = 3 * 1024 ** 3;
/** Health reads failing this many hourly passes in a row is a problem: one miss is a restart or a busy tracker. */
export const UNREACHABLE_AFTER = 2;
/** A problem that lasts is posted again this often. */
export const REMIND_MS = 24 * HOUR;

const STORE_NAMES = { appstore: "App Store", play: "Google Play" } as const;

const when = (iso: string) => iso.slice(0, 16).replace("T", " ") + " UTC";
const count = (n: number) => n.toLocaleString("en-US");

/** The problems in one health read, for the apps isobot follows (`watched`: tracker app ids by store). */
export function trackerProblems(h: TrackerHealth, now: Date, watched: { id: string; store: "appstore" | "play" }[]): TrackerProblem[] {
  const out: TrackerProblem[] = [];
  const ids = new Set(watched.map(w => w.id));
  for (const store of ["appstore", "play"] as const) {
    const s = h.stores[store];
    if (!s || !watched.some(w => w.store === store)) continue;
    const stale = !s.lastSuccessAt || now.getTime() - Date.parse(s.lastSuccessAt) > STALE_SEARCH_MS;
    const { ok, failed, skipped } = s.last24h;
    const refused = ok + failed >= REFUSED_MIN && failed > ok;
    if (!stale && !refused) continue;
    const parts = [
      stale
        ? `${STORE_NAMES[store]} searches haven't gone through since ${s.lastSuccessAt ? when(s.lastSuccessAt) : "the tracker started"}`
        : `Most ${STORE_NAMES[store]} searches are refused`,
      `(last 24 h: ${count(ok)} ok, ${count(failed)} failed, ${count(skipped)} skipped)`,
    ];
    if (s.pausedUntil) parts.push(`· checks paused until ${when(s.pausedUntil)} after ${s.blockStreak} block${s.blockStreak === 1 ? "" : "s"} in a row`);
    if (s.lastFailure) parts.push(`· last error: ${s.lastFailure.error.split("\n")[0].slice(0, 160)}`);
    out.push({ key: `store:${store}`, text: parts.join(" ") });
  }
  for (const app of h.apps) {
    if (!ids.has(app.id) || app.autoCheck === "off") continue;
    const every = app.autoCheck === "weekly" ? 7 * 24 * HOUR : 24 * HOUR;
    const done = app.lastCheckDoneAt ? Date.parse(app.lastCheckDoneAt) : null;
    if (done !== null && now.getTime() - done <= every + LATE_CHECK_MS) continue;
    const failed = app.lastCheckFailed ? ` · last failure ${when(app.lastCheckFailed.at)}: ${app.lastCheckFailed.error.slice(0, 160)}` : "";
    out.push({ key: `app:${app.id}`, text: `${app.name}: no ${app.autoCheck} rank check has finished since ${app.lastCheckDoneAt ? when(app.lastCheckDoneAt) : "it was added"}${failed}` });
  }
  if (h.databaseBytes > DB_WARN_BYTES) out.push({ key: "db", text: `The tracker's database is ${(h.databaseBytes / 1024 ** 3).toFixed(1)} GB` });
  return out;
}

/** The state after one health read (or a failed one), and what to post to the owner, if anything. */
export function nextTrackerState(prev: TrackerState | null, read: { health: TrackerHealth } | { error: string }, now: Date,
  watched: { id: string; store: "appstore" | "play" }[]): { state: TrackerState; post: string | null } {
  const at = now.toISOString();
  let state: TrackerState;
  if ("error" in read) {
    const failures = (prev?.failures ?? 0) + 1;
    const unreachable: TrackerProblem[] = failures >= UNREACHABLE_AFTER
      ? [{ key: "unreachable", text: `The ASO Tracker hasn't answered a health read ${failures} hours in a row: ${read.error.slice(0, 200)}` }]
      : [];
    // Keep the last known problems: a tracker that stopped answering hasn't fixed them.
    const keep = (prev?.problems ?? []).filter(p => p.key !== "unreachable");
    state = { at, health: prev?.health ?? null, problems: [...keep, ...unreachable], failures, lastError: read.error.slice(0, 300), alerted: prev?.alerted ?? null };
  } else {
    state = { at, health: read.health, problems: trackerProblems(read.health, now, watched), failures: 0, alerted: prev?.alerted ?? null };
  }
  const keys = state.problems.map(p => p.key).sort();
  const told = state.alerted?.keys ?? [];
  let post: string | null = null;
  if (keys.length) {
    const changed = keys.join() !== [...told].sort().join();
    const due = !state.alerted || now.getTime() - Date.parse(state.alerted.at) >= REMIND_MS;
    if (changed || due) {
      post = `⚠️ **ASO Tracker**: ranks aren't being measured as they should, so rank reports and ASO research are working from old numbers.\n${state.problems.map(p => `• ${p.text}`).join("\n")}`;
      state.alerted = { keys, at };
    }
  } else if (told.length) {
    const s = state.health?.stores;
    const lines = (["appstore", "play"] as const).flatMap(k => s?.[k]?.lastSuccessAt ? [`${STORE_NAMES[k]}: last search ${when(s[k]!.lastSuccessAt!)}`] : []);
    post = `✅ **ASO Tracker** is measuring again${lines.length ? ` (${lines.join(" · ")})` : ""}.`;
    state.alerted = null;
  }
  return { state, post };
}

/** One line for the board's schedule and the research prompt. */
export function trackerLine(state: TrackerState | null): string {
  if (!state) return "tracker: not checked yet";
  if (state.problems.length) return `tracker ⚠️ ${state.problems.map(p => p.text.split(" (")[0]).join("; ")}`;
  const s = state.health?.stores.appstore;
  return `tracker OK${s ? ` (App Store: ${count(s.last24h.ok)} searches in 24 h)` : ""}`;
}
