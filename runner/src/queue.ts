import type { Heartbeat } from "./ops.js";
import type { FollowUp, HistoryJob, JobState } from "./store.js";

/**
 * `runner queue`: what isobot is doing and what's next, for a terminal tab (Rex, see runner/rex/isobot.lua) or a
 * script (`--json`). Every runner's jobs count, like `status`: a job another Mac holds is marked with its runner.
 */

export type QueueSection = "building" | "queued" | "waiting" | "failed";

export interface QueueJob {
  /** `owner/repo#n`, lowercase, like Store.jobId. */
  id: string;
  /** `owner/repo#n` as the repository spells it, for GitHub links and commands. */
  ref: string;
  repo: string;
  number: number;
  title: string;
  state: JobState;
  section: QueueSection;
  kind: string;
  prNumber: number | null;
  /** The issue on GitHub, and its PR when there is one. */
  issueUrl: string;
  prUrl: string | null;
  /** Another runner's job (its id), or null for this Mac's. */
  runner: string | null;
  createdAt: string;
  updatedAt: string;
  /** A queued job's backoff: it starts no earlier than this (ISO). */
  notBefore: string | null;
  /** One line on why it's waiting or what went wrong. */
  note: string | null;
  /** Where the issue came from (origin.ts issueOrigin: "discord", "crash", "isobot", "seo", "@login"…), or null if unknown. */
  origin: string | null;
}

export interface QueueSnapshot {
  at: string;
  runner: {
    alive: boolean;
    /** Seconds since the last heartbeat, or null when there is none. */
    heartbeatAgeSeconds: number | null;
    paused: boolean;
    /** A usage-limit pause on builds (ISO), or null. */
    pausedUntil: string | null;
  };
  building: QueueJob[];
  /** In the order the runner starts them: runnable now first (oldest first), then ones in backoff. */
  queued: QueueJob[];
  /** Built and waiting on CI, review, a merge or other issues. */
  waiting: QueueJob[];
  /** Failed recently (see FAILED_WINDOW_MS), newest first. */
  failed: QueueJob[];
}

/** Failed jobs older than this aren't in the queue view; `status` and `inspect` still show them. */
export const FAILED_WINDOW_MS = 48 * 3600_000;

const WAITING: JobState[] = ["blocked", "awaiting_ci", "pr_open"];

export interface QueueInputs {
  now: Date;
  heartbeat: Heartbeat | null;
  /** How old a heartbeat may be and the runner still count as alive. */
  aliveMs: number;
  paused: boolean;
  pausedUntil: string | null;
  /** Every runner's jobs in building, queued, blocked, awaiting_ci, pr_open and failed (Store.historyInState). */
  jobs: HistoryJob[];
  followUps: FollowUp[];
  /** The auto-retry line for a failed job (autoRetry.ts autoRetryLine), or null. */
  retryLine: (job: HistoryJob) => string | null;
  /** Where a job's issue came from (origin.ts OriginCache), or null when not known yet. */
  origin?: (jobId: string) => string | null;
}

export function queueSnapshot(input: QueueInputs): QueueSnapshot {
  const { now, heartbeat } = input;
  const age = heartbeat ? Math.max(0, Math.round((now.getTime() - Date.parse(heartbeat.at)) / 1000)) : null;
  const follow = new Map<string, FollowUp>();
  for (const f of input.followUps) if (!follow.has(f.jobId) || f.dueAt < follow.get(f.jobId)!.dueAt) follow.set(f.jobId, f);
  const toJob = (job: HistoryJob, section: QueueSection, note: string | null): QueueJob => {
    const ref = `${job.owner}/${job.repo}#${job.number}`;
    return {
      id: job.id, ref, repo: `${job.owner}/${job.repo}`, number: job.number, title: job.title, state: job.state, section,
      kind: job.kind, prNumber: job.prNumber,
      issueUrl: `https://github.com/${job.owner}/${job.repo}/issues/${job.number}`,
      prUrl: job.prNumber ? `https://github.com/${job.owner}/${job.repo}/pull/${job.prNumber}` : null,
      runner: job.runner, createdAt: job.createdAt, updatedAt: job.updatedAt, notBefore: job.notBefore, note,
      origin: input.origin?.(job.id) ?? null,
    };
  };
  const nowIso = now.toISOString();
  const byCreated = (a: HistoryJob, b: HistoryJob) => a.createdAt.localeCompare(b.createdAt);
  const of = (...states: JobState[]) => input.jobs.filter(job => states.includes(job.state));

  const queued = of("queued");
  const ready = queued.filter(job => !job.notBefore || job.notBefore <= nowIso).sort(byCreated);
  const later = queued.filter(job => job.notBefore && job.notBefore > nowIso)
    .sort((a, b) => a.notBefore!.localeCompare(b.notBefore!));
  const failedSince = new Date(now.getTime() - FAILED_WINDOW_MS).toISOString();

  return {
    at: nowIso,
    runner: {
      alive: age !== null && age * 1000 < input.aliveMs,
      heartbeatAgeSeconds: age,
      paused: input.paused,
      pausedUntil: input.pausedUntil,
    },
    building: of("building").sort(byCreated).map(job => toJob(job, "building", null)),
    queued: [
      ...ready.map(job => toJob(job, "queued", job.revising ? "revising its PR with your notes" : null)),
      ...later.map(job => toJob(job, "queued", `retry after ${clock(job.notBefore!)}${job.lastError ? `: ${firstLine(job.lastError)}` : ""}`)),
    ],
    waiting: of(...WAITING).sort(byCreated).map(job => toJob(job, "waiting", waitingNote(job, follow.get(job.id), now))),
    failed: of("failed").filter(job => job.updatedAt >= failedSince)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(job => toJob(job, "failed", [job.lastError && firstLine(job.lastError), input.retryLine(job)].filter(Boolean).join(" · ") || null)),
  };
}

function waitingNote(job: HistoryJob, followUp: FollowUp | undefined, now: Date): string | null {
  if (followUp) {
    const minutes = Math.round((now.getTime() - Date.parse(followUp.createdAt)) / 60_000);
    if (followUp.kind === "ci") return `waiting for CI for ${minutes} min`;
    if (followUp.kind === "blocked") {
      const on = (safeJson(followUp.payload) as { on?: string[] } | null)?.on;
      return `waiting on ${on?.length ? on.join(", ") : "other issues"}`;
    }
    return `${followUp.kind.replaceAll("_", " ")} (${minutes} min)`;
  }
  if (job.state === "awaiting_ci") return "waiting for CI";
  if (job.state === "blocked") return "blocked";
  return job.lastError ? firstLine(job.lastError) : null;
}

function safeJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

function firstLine(text: string): string {
  // GitHub's merge refusals end with a link to its docs on protected branches; the line reads better without it.
  return text.split("\n")[0].replace(/\s+-\s+https:\/\/docs\.github\.com\/\S*$/, "").trim().slice(0, 160);
}

function clock(iso: string): string {
  return iso.slice(11, 16);
}

// ── Text view ────────────────────────────────────────────────────────────────

const ESC = "\x1b[";
const style = {
  bold: (s: string, on: boolean) => on ? `${ESC}1m${s}${ESC}22m` : s,
  dim: (s: string, on: boolean) => on ? `${ESC}2m${s}${ESC}22m` : s,
  color: (code: number, s: string, on: boolean) => on ? `${ESC}${code}m${s}${ESC}39m` : s,
};

export interface FormatOptions {
  /** Terminal width; lines are cut to fit. */
  width?: number;
  color?: boolean;
  /** Times are shown in this zone (default the machine's). */
  timeZone?: string;
}

/** The queue as text: a header line, then a section per kind of job. */
export function formatQueue(snap: QueueSnapshot, options: FormatOptions = {}): string {
  const width = Math.max(40, options.width ?? 120);
  const color = options.color ?? false;
  const lines: string[] = [];
  const time = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: options.timeZone });
  const fit = (line: string) => cut(line, width);

  const r = snap.runner;
  const health = r.heartbeatAgeSeconds === null ? style.color(31, "no heartbeat (not running?)", color)
    : r.alive ? style.color(32, `alive`, color) + style.dim(` (heartbeat ${r.heartbeatAgeSeconds}s ago)`, color)
    : style.color(31, `STALE (heartbeat ${r.heartbeatAgeSeconds}s ago)`, color);
  const pauses = [r.paused ? style.color(33, "PAUSED", color) : "", r.pausedUntil ? style.color(33, `usage-limit pause until ${time(r.pausedUntil)}`, color) : ""].filter(Boolean);
  lines.push(fit(`${style.bold("isobot", color)}  ${health}${pauses.length ? `  ${pauses.join("  ")}` : ""}  ${style.dim(`· ${time(snap.at)}`, color)}`));

  const section = (title: string, code: number, jobs: QueueJob[], line: (job: QueueJob, i: number) => string, empty: string) => {
    lines.push("");
    lines.push(fit(style.bold(style.color(code, `${title} (${jobs.length})`, color), color)));
    if (!jobs.length) lines.push(style.dim(`  ${empty}`, color));
    jobs.forEach((job, i) => {
      lines.push(fit(line(job, i)));
      if (job.note) lines.push(fit(style.dim(`       ↳ ${job.note}`, color)));
    });
  };
  const who = (job: QueueJob) => job.runner ? style.dim(` @${job.runner}`, color) : "";
  // Columns: a 5-wide lead (marker or queue number), repo#n sized to the longest one shown, then the origin.
  const all = [...snap.building, ...snap.queued, ...snap.failed, ...snap.waiting];
  const refWidth = Math.max(8, ...all.map(job => shortRef(job).length));
  const originWidth = Math.min(11, Math.max(6, ...all.map(job => (job.origin ?? "?").length)));
  const lead = (mark: string) => `${mark.padStart(4)} `;
  const name = (job: QueueJob) => `${shortRef(job).padEnd(refWidth)}  ${style.color(33, (job.origin ?? "?").slice(0, originWidth).padEnd(originWidth), color)}`;
  const pr = (job: QueueJob) => job.prNumber ? style.dim(`  PR #${job.prNumber}`, color) : "";

  section("Building", 36, snap.building, job => `${lead("●")}${name(job)}  ${job.title}${pr(job)}${who(job)}`, "nothing");
  section("Queued", 34, snap.queued, (job, i) => `${lead(`${i + 1}.`)}${name(job)}  ${job.title}${who(job)}`, "empty");
  section("Failed, last 48 h", 31, snap.failed, job => `${lead("✗")}${name(job)}  ${job.title}${who(job)}`, "nothing");
  section("Waiting on CI, review or merge", 35, snap.waiting, job => `${lead("◌")}${name(job)}  ${job.title}${pr(job)}${who(job)}`, "nothing");
  return lines.join("\n");
}

/** `repo#n` without the owner, the way people say it. */
export function shortRef(job: Pick<QueueJob, "repo" | "number">): string {
  return `${job.repo.split("/")[1]}#${job.number}`;
}

/** Cuts a line to `width` visible columns, keeping its escape sequences. */
export function cut(line: string, width: number): string {
  let visible = 0;
  let out = "";
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\x1b") {
      const end = line.indexOf("m", i);
      if (end !== -1) { out += line.slice(i, end + 1); i = end; continue; }
    }
    if (visible >= width - 1 && i < line.length - 1) return `${out}…${line.includes("\x1b") ? `${ESC}0m` : ""}`;
    out += line[i];
    visible++;
  }
  return out;
}

// ── Program Status Protocol (OSC 7501) ───────────────────────────────────────

/**
 * What the queue tab tells the terminal (https://www.superlogical.com/rex/docs/build/program-status): working
 * while something builds, error when the runner is down, blocked when it's paused, idle otherwise. Rex shows it on the tab.
 */
export function programStatus(snap: QueueSnapshot): string {
  const r = snap.runner;
  let state: string;
  let msg: string;
  if (!r.alive) {
    state = "error";
    msg = r.heartbeatAgeSeconds === null ? "isobot runner isn't running" : `isobot heartbeat is ${r.heartbeatAgeSeconds}s old`;
  } else if (r.paused || r.pausedUntil) {
    state = "blocked";
    msg = r.paused ? "isobot is paused" : "isobot builds paused by a usage limit";
  } else if (snap.building.length) {
    state = "working";
    msg = `building ${snap.building.map(shortRef).join(", ")}${snap.queued.length ? `, ${snap.queued.length} queued` : ""}`;
  } else {
    state = "idle";
    msg = snap.queued.length ? `${snap.queued.length} queued` : "queue empty";
  }
  return `\x1b]7501;state=${state}:app=isobot:msg=${Buffer.from(msg, "utf8").toString("base64")}\x1b\\`;
}
