import type { Heartbeat } from "./ops.js";
import type { IssueFacts } from "./origin.js";
import { needKind, prNeedsYou, type NeedKind, type NeedsRead } from "./queueNeeds.js";
import { SOURCE_WORD } from "./origin.js";
import type { BoardItem } from "./dashboard.js";
import { priorityOf, type Severity } from "./severity.js";
import { startOrder } from "./priority.js";
import type { FollowUp, HistoryJob, JobState } from "./store.js";

/**
 * `runner queue`: what isobot is doing and what's next, for a terminal tab (Rex, see runner/rex/isobot.lua) or a
 * script (`--json`). Every runner's jobs count, like `status`: a job another Mac holds is marked with its runner.
 */

export type QueueSection = "building" | "queued" | "waiting" | "failed" | "needsYou" | "prs";

export interface QueueJob {
  /** `owner/repo#n`, lowercase, like Store.jobId. */
  id: string;
  /** `owner/repo#n` as the repository spells it, for GitHub links and commands. */
  ref: string;
  repo: string;
  number: number;
  title: string;
  /** The job's state; in needsYou an item without a live job has what it asks, and in prs it's "open". */
  state: JobState | NeedKind | "open";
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
  /** How bad it is (severity.ts), or null while it isn't rated yet. */
  severity: Severity | null;
  /** "rule" when isobot wrote it down, "claude" when a model rated it; with the model's reason. */
  severityBy: "rule" | "claude" | "jev" | null;
  severityWhy: string | null;
  /** When the GitHub issue was opened, or the job's creation when that isn't known yet. */
  openedAt: string;
  /** A queued job's place in the order the runner starts them (1 = next), whatever order the view shows it in. */
  position: number | null;
  /** needsYou and prs: the heading it goes under ("proposed, waiting for your approval"). */
  group?: string;
}

/** What waits on the owner, counted as the board does. */
export interface NeedsSection {
  /** The board's number: `jobs` plus the ones already in another section. */
  total: number;
  jobs: QueueJob[];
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
    /** The load governor's last decision on this Mac (governor.ts), when it's on. */
    governor?: { mode: string; limit: number; ceiling: number; paused: boolean; why: string };
    /** The Claude token budget (budget.ts): which severities may start on the subscription. */
    budget?: QueueBudget;
    /** Whose heartbeat this is when it isn't this Mac's runner's (ops.ts shownHeartbeat). */
    from?: string;
  };
  /** Every section is in priority order (byPriority): most severe first, then the oldest issue. */
  building: QueueJob[];
  /** Each one's `position` is where the runner starts it (priority.ts startOrder), then ones in backoff. */
  queued: QueueJob[];
  /** Built and waiting on CI, review, a merge or other issues. */
  waiting: QueueJob[];
  /** Failed recently (see FAILED_WINDOW_MS), newest first. */
  failed: QueueJob[];
  /** The board's "Needs you": proposals to approve, failures, reviews and releases to confirm. Null before GitHub was read. */
  needsYou: NeedsSection | null;
  /** The board's "PRs need you": what the last PR sweep left to the owner. */
  prs: NeedsSection | null;
  /** When the two above were read from GitHub, and the repositories that read failed for. */
  needsRead: { at: string; errors: string[] } | null;
}

/** Failed jobs older than this aren't in the queue view; `status` and `inspect` still show them. */
export const FAILED_WINDOW_MS = 48 * 3600_000;

const WAITING: JobState[] = ["blocked", "awaiting_ci", "pr_open"];

export interface QueueBudget {
  mode: "off" | "open" | "reserving" | "surplus";
  why: string;
  open: Record<Severity, boolean>;
}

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
  /** The PR pursuit line for a held PR (prPursuit.ts pursuitLine), or null. */
  pursuitLine?: (job: HistoryJob) => string | null;
  /** What's known about a job's issue (origin.ts OriginCache), or null when nothing is yet. */
  facts?: (jobId: string) => IssueFacts | null;
  budget?: QueueBudget;
  /** The open items that may wait on the owner (queueNeeds.ts), or null before the first read. */
  needs?: NeedsRead | null;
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
      ...factsOf(input.facts?.(job.id) ?? null, job.createdAt),
      position: null,
    };
  };
  const nowIso = now.toISOString();
  const byCreated = (a: HistoryJob, b: HistoryJob) => a.createdAt.localeCompare(b.createdAt);
  const of = (...states: JobState[]) => input.jobs.filter(job => states.includes(job.state));

  const queued = of("queued");
  // Held by the token budget (budget.ts): its severity waits for more urgent work. Revisions always start.
  const heldNote = (job: HistoryJob): string | null => {
    const severity = input.facts?.(job.id)?.severity ?? "medium";
    return input.budget?.mode === "reserving" && !input.budget.open[severity] ? `held by the token budget (${severity} waits for more urgent work)` : null;
  };
  // The order the runner starts them in (priority.ts): revisions (critical ones first), then severity, then the oldest.
  const ready = startOrder(queued.filter(job => !job.notBefore || job.notBefore <= nowIso).sort(byCreated),
    job => input.facts?.(job.id)?.severity ?? null, now);
  const later = queued.filter(job => job.notBefore && job.notBefore > nowIso)
    .sort((a, b) => a.notBefore!.localeCompare(b.notBefore!));
  const failedSince = new Date(now.getTime() - FAILED_WINDOW_MS).toISOString();

  const sections = {
    building: byPriority(of("building").sort(byCreated).map(job => toJob(job, "building", null))),
    queued: byPriority([
      ...ready.map(job => toJob(job, "queued", job.revising ? "revising its PR with your notes" : heldNote(job))),
      ...later.map(job => toJob(job, "queued", `retry after ${clock(job.notBefore!)}${job.lastError ? `: ${firstLine(job.lastError)}` : ""}`)),
    ].map((job, i) => ({ ...job, position: i + 1 }))),
    waiting: byPriority(of(...WAITING).sort(byCreated).map(job => toJob(job, "waiting", [waitingNote(job, follow.get(job.id), now), input.pursuitLine?.(job)].filter(Boolean).join(" · ") || null))),
    failed: byPriority(of("failed").filter(job => job.updatedAt >= failedSince)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(job => toJob(job, "failed", [job.lastError && firstLine(job.lastError), input.retryLine(job)].filter(Boolean).join(" · ") || null))),
  };
  const shown = Object.values(sections).flat();
  const needs = input.needs ? needsSections(input.needs.items, shown, of("awaiting_ship").map(job => toJob(job, "needsYou", null)), input.facts) : null;

  return {
    at: nowIso,
    runner: {
      alive: age !== null && age * 1000 < input.aliveMs,
      heartbeatAgeSeconds: age,
      // This Mac's pause file belongs to its own runner. When the heartbeat is another runner's (the leader's, from
      // the watchdog: this Mac's runner is off), that pause isn't isobot's: a paused runner hands the lead on, so the
      // one that pings isn't paused.
      paused: input.paused && !heartbeat?.runner,
      pausedUntil: input.pausedUntil,
      ...(heartbeat?.governor ? { governor: heartbeat.governor } : {}),
      ...(input.budget ? { budget: input.budget } : {}),
      ...(heartbeat?.runner ? { from: heartbeat.runner } : {}),
    },
    ...sections,
    needsYou: needs?.needsYou ?? null,
    prs: needs?.prs ?? null,
    needsRead: input.needs ? { at: input.needs.at, errors: input.needs.errors } : null,
  };
}

const NEED_GROUPS: Record<NeedKind, string> = {
  proposed: "proposed, waiting for your approval", failed: "failed", review: "in review, left to you",
};
/** The sweep's verdicts (prSweep.ts PullStatus) in words, in the order they're worth acting on. */
const PR_GROUPS: Record<string, string> = {
  ready: "ready to merge", failing: "CI failing", conflicting: "conflicts with main", duplicate: "duplicate", superseded: "superseded", draft: "stale draft",
};
const SHIP_GROUP = "ready to ship";
const NEED_ORDER = [SHIP_GROUP, NEED_GROUPS.review, NEED_GROUPS.failed, NEED_GROUPS.proposed];

/** The items waiting on the owner that no section shows yet, with the board's totals. An item is listed once. */
function needsSections(items: BoardItem[], shown: QueueJob[], shipping: QueueJob[], facts: QueueInputs["facts"]): { needsYou: NeedsSection; prs: NeedsSection } {
  const listed = new Set(shown.flatMap(job => [job.id, ...(job.prNumber ? [`${job.repo}#${job.prNumber}`.toLowerCase()] : [])]));
  const toItem = (item: BoardItem, section: QueueSection, state: QueueJob["state"], group: string, note: string | null): QueueJob => {
    const id = `${item.repo}#${item.number}`.toLowerCase();
    const known = facts?.(id) ?? null;
    return {
      id, ref: `${item.repo}#${item.number}`, repo: item.repo, number: item.number, title: item.title, state, section, group, note,
      kind: item.kind === "pr" ? "pr" : "issue", prNumber: null, issueUrl: item.url, prUrl: item.kind === "pr" ? item.url : null,
      runner: null, createdAt: item.createdAt, updatedAt: item.updatedAt, notBefore: null, position: null,
      ...factsOf(known, item.createdAt), origin: known?.origin ?? SOURCE_WORD[item.source.kind] ?? item.source.kind,
    };
  };
  const take = (jobs: QueueJob[], order: (group: string) => number): NeedsSection => {
    const fresh = byPriority(jobs.filter(job => !listed.has(job.id))).sort((a, b) => order(a.group!) - order(b.group!));
    for (const job of fresh) listed.add(job.id);
    return { total: jobs.length, jobs: fresh };
  };
  const releases = new Set(shipping.map(job => job.id));
  const needsYou = take([
    ...shipping.map(job => ({ ...job, group: SHIP_GROUP })),
    ...items.flatMap(item => {
      const kind = needKind(item);
      return kind && !releases.has(`${item.repo}#${item.number}`.toLowerCase()) ? [toItem(item, "needsYou", kind, NEED_GROUPS[kind], null)] : [];
    }),
  ], group => NEED_ORDER.indexOf(group));
  const waiting = items.filter(prNeedsYou);
  const groups = Object.values(PR_GROUPS);
  const prs = take(waiting.map(item => toItem(item, "prs", "open", PR_GROUPS[item.attention!.status] ?? item.attention!.status, `${item.attention!.reason} · ${item.attention!.action}`)),
    group => groups.includes(group) ? groups.indexOf(group) : groups.length);
  return { needsYou, prs };
}

function factsOf(facts: IssueFacts | null, jobCreatedAt: string): Pick<QueueJob, "origin" | "severity" | "severityBy" | "severityWhy" | "openedAt"> {
  return {
    origin: facts?.origin ?? null, severity: facts?.severity ?? null, severityBy: facts?.severityBy ?? null,
    severityWhy: facts?.severityWhy ?? null, openedAt: facts?.openedAt ?? jobCreatedAt,
  };
}

/** Most severe first; within a severity, queued jobs in start order and the rest oldest issue first (stable). */
export function byPriority(jobs: QueueJob[]): QueueJob[] {
  return jobs.map((job, i) => ({ job, i }))
    .sort((a, b) => priorityOf(a.job.severity) - priorityOf(b.job.severity)
      || (a.job.position !== null && b.job.position !== null ? a.job.position - b.job.position : a.job.openedAt.localeCompare(b.job.openedAt))
      || a.i - b.i)
    .map(({ job }) => job);
}

/** Whole days since `iso`, as the age column shows it ("0d", "12d"). */
export function ageDays(iso: string, now: Date): string {
  return `${Math.max(0, Math.floor((now.getTime() - Date.parse(iso)) / 86_400_000))}d`;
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
  /** Jobs whose details are open (queueTui.ts); their rows get ▾. */
  expanded?: ReadonlySet<string>;
  /** Jobs that changed since the owner last looked (queueChanges.ts); their rows get a ✦ where ▾ goes. */
  changed?: ReadonlySet<string>;
}

/** Below this many columns (a phone) the queue goes compact: a short header, and fewer columns or a title line. */
export const NARROW = 80;

/** One line of the queue view; a job's row and its note line carry its id. */
export interface QueueLine {
  text: string;
  kind: "header" | "title" | "group" | "row" | "note" | "blank" | "empty";
  jobId?: string;
  /** A line that's selectable without being a job's: a "… N more" line (moreKey). */
  key?: string;
}

/** The item key of a group's "… N more" line; opening it lists the whole group. */
export const moreKey = (section: string, group: string) => `more:${section}:${group}`;
/** Rows a group of needsYou or prs shows before its "… N more" line, in the tab. */
const GROUP_SHOWN = 5;

/** The queue as text: a header line, then a section per kind of job. */
export function formatQueue(snap: QueueSnapshot, options: FormatOptions = {}): string {
  return queueLines(snap, options).map(line => line.text).join("\n");
}

/** The queue view's lines, each tagged with what it is (queueTui.ts selects and expands rows by their job). */
export function queueLines(snap: QueueSnapshot, options: FormatOptions = {}): QueueLine[] {
  const width = Math.max(40, options.width ?? 120);
  const color = options.color ?? false;
  const lines: QueueLine[] = [];
  const time = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: options.timeZone });
  const fit = (line: string) => cut(line, width);
  const narrow = width < NARROW;

  const r = snap.runner;
  // Narrow, the header keeps the facts and drops the words around them, so it fits a phone.
  const from = r.from ? (narrow ? ` @${r.from}` : ` from ${r.from}`) : "";
  const health = r.heartbeatAgeSeconds === null ? style.color(31, narrow ? "no heartbeat" : "no heartbeat (not running?)", color)
    : r.alive ? style.color(32, `alive`, color) + style.dim(narrow ? ` ${r.heartbeatAgeSeconds}s${from}` : ` (heartbeat ${r.heartbeatAgeSeconds}s ago${from})`, color)
    : style.color(31, narrow ? `STALE ${r.heartbeatAgeSeconds}s${from}` : `STALE (heartbeat ${r.heartbeatAgeSeconds}s ago${from})`, color);
  const g = r.governor;
  // The load governor: how many builds this Mac allows now and why ("away · 3/4 builds").
  const load = g ? (g.paused ? style.color(31, narrow ? "builds paused" : `builds paused: ${g.why}`, color)
    : style.color(g.mode === "away" ? 32 : g.mode === "strained" || g.mode === "busy" ? 33 : 36, narrow ? `${g.mode} ${g.limit}/${g.ceiling}` : `${g.mode} · ${g.limit}/${g.ceiling} builds`, color) + (narrow ? "" : style.dim(` (${g.why})`, color))) : "";
  const b = r.budget;
  // The token budget, when it holds something back or has spare to spend before the weekly reset.
  const held = b?.mode === "reserving" ? (Object.keys(b.open) as Severity[]).filter(sev => !b.open[sev]) : [];
  const budget = b?.mode === "reserving" ? style.color(33, `budget: holding ${held.join(", ")}`, color)
    : b?.mode === "surplus" ? style.color(32, "budget: surplus before the reset", color) : "";
  // How much waits on the owner, at the top because its sections are at the bottom.
  const asks = [snap.needsYou?.total ? `${snap.needsYou.total} need you` : "", snap.prs?.total ? `${snap.prs.total} PRs` : ""].filter(Boolean).join(" · ");
  const pauses = [asks ? style.color(33, asks, color) : "", r.paused ? style.color(33, "PAUSED", color) : "", r.pausedUntil ? style.color(33, narrow ? `paused to ${time(r.pausedUntil)}` : `usage-limit pause until ${time(r.pausedUntil)}`, color) : "", budget, load].filter(Boolean);
  lines.push({ kind: "header", text: fit(`${style.bold("isobot", color)}  ${health}${pauses.length ? `  ${pauses.join("  ")}` : ""}  ${style.dim(`· ${time(snap.at)}`, color)}`) });

  // A row is its columns, then its title (with PR and runner).
  type Row = (job: QueueJob, i: number) => [string, string];
  const pushRow = (job: QueueJob, i: number, line: Row) => {
    const [first, title] = line(job, i);
    if (titleLine) {
      // The title on a line of its own under the row, part of the row: it highlights and opens with it.
      lines.push({ kind: "row", jobId: job.id, text: fit(first) });
      // An open job shows its whole title, wrapped; the others keep to one line.
      const pieces = options.expanded?.has(job.id) ? wordWrap(job.title, width - 7) : [title];
      if (pieces.length > 1) pieces[pieces.length - 1] += title.slice(job.title.length);
      for (const piece of pieces) lines.push({ kind: "row", jobId: job.id, text: fit(`      ${piece}`) });
    } else lines.push({ kind: "row", jobId: job.id, text: fit(`${first}  ${title}`) });
    if (job.note) lines.push({ kind: "note", jobId: job.id, text: fit(style.dim(`${narrow ? "      " : "        "}↳ ${job.note}`, color)) });
  };
  const heading = (title: string, code: number, count: number) => {
    lines.push({ kind: "blank", text: "" });
    lines.push({ kind: "title", text: fit(style.bold(style.color(code, `${title} (${count})`, color), color)) });
  };
  const section = (title: string, code: number, jobs: QueueJob[], line: Row, empty: string) => {
    heading(title, code, jobs.length);
    if (!jobs.length) lines.push({ kind: "empty", text: style.dim(`  ${empty}`, color) });
    // Jobs come most severe first; a section with more than one severity gets a divider for each.
    const groups = new Set(jobs.map(job => job.severity ?? "unrated"));
    jobs.forEach((job, i) => {
      const group = job.severity ?? "unrated";
      if (groups.size > 1 && (i === 0 || (jobs[i - 1].severity ?? "unrated") !== group)) {
        const count = jobs.filter(j => (j.severity ?? "unrated") === group).length;
        const label = group === "unrated" ? "not rated yet" : group;
        lines.push({ kind: "group", text: fit(`  ${tint(job.severity, `── ${label} (${count})`)}`) });
      }
      pushRow(job, i, line);
    });
  };
  // What waits on the owner: a divider per group; in the tab a long group folds to its first few rows.
  const needsSection = (id: string, title: string, needs: NeedsSection | null, line: Row) => {
    if (!needs) return;
    heading(title, 33, needs.total);
    if (!needs.total) lines.push({ kind: "empty", text: style.dim("  nothing", color) });
    for (const group of new Set(needs.jobs.map(job => job.group!))) {
      const jobs = needs.jobs.filter(job => job.group === group);
      lines.push({ kind: "group", text: fit(style.dim(`  ── ${group} (${jobs.length})`, color)) });
      const key = moreKey(id, group);
      const folds = options.expanded !== undefined && jobs.length > GROUP_SHOWN + 1;
      const open = options.expanded?.has(key);
      (folds && !open ? jobs.slice(0, GROUP_SHOWN) : jobs).forEach((job, i) => pushRow(job, i, line));
      if (folds) lines.push({ kind: "row", key, text: fit(style.dim(open ? "      ▴ show fewer" : `      … ${jobs.length - GROUP_SHOWN} more`, color)) });
    }
    const above = needs.total - needs.jobs.length;
    if (above) lines.push({ kind: "empty", text: fit(style.dim(`  ${needs.jobs.length ? `${above} more` : `all ${above}`} already listed above`, color)) });
  };
  const who = (job: QueueJob) => job.runner ? style.dim(` @${job.runner}`, color) : "";
  // Columns: a 6-wide lead (severity bar, ▾, marker or queue position), repo#n sized to the longest one shown, then the origin.
  const all = [...snap.building, ...snap.queued, ...snap.failed, ...snap.waiting, ...(snap.needsYou?.jobs ?? []), ...(snap.prs?.jobs ?? [])];
  const refWidth = Math.max(8, ...all.map(job => shortRef(job).length));
  const originWidth = Math.min(11, Math.max(6, ...all.map(job => (job.origin ?? "?").length)));
  // The lead: a bar in the severity's colour, ▾ when the details are open (✦ when it changed since you looked), then the
  // marker or queue position.
  const tint = (severity: Severity | null, text: string) => {
    if (!color) return text;
    if (severity === "critical") return `${ESC}1;31m${text}${ESC}22;39m`;
    if (severity === "high") return style.color(31, text, true);
    if (severity === "medium") return style.color(33, text, true);
    if (severity === "low") return style.color(32, text, true);
    return style.dim(text, true);
  };
  const flag = (job: QueueJob) => options.expanded?.has(job.id) ? "▾" : options.changed?.has(job.id) ? (color ? `${ESC}1;93m✦${ESC}22;39m` : "✦") : " ";
  const lead = (job: QueueJob, mark: string) => `${job.severity ? tint(job.severity, "▌") : " "}${flag(job)}${mark.padStart(3)} `;
  const now = new Date(snap.at);
  const ageWidth = Math.max(3, ...all.map(job => ageDays(job.openedAt, now).length));
  const sev = (job: QueueJob) => job.severity === "low" ? style.dim("low".padEnd(8), color) : tint(job.severity, (job.severity ?? "–").padEnd(8));
  // As the screen narrows, columns give way so the title keeps room: first severity (the bar and the dividers show it),
  // then the origin; when even that leaves the title too little, it goes on a line of its own under the row.
  const leadWidth = 6;
  const columnsWidth = (sevOn: boolean, originOn: boolean) => refWidth + (originOn ? 2 + originWidth : 0) + (sevOn ? 2 + 8 : 0) + 1 + ageWidth;
  const minTitle = 24;
  const showSev = width - leadWidth - columnsWidth(true, true) - 2 >= 40;
  const inline = width - leadWidth - columnsWidth(false, false) - 2 >= minTitle;
  const showOrigin = showSev || !inline || width - leadWidth - columnsWidth(false, true) - 2 >= minTitle;
  const titleLine = !inline;
  // repo#n · origin · severity · age (days since the issue was opened) · title
  const name = (job: QueueJob) => [
    shortRef(job).padEnd(refWidth),
    ...(showOrigin ? [`  ${style.color(33, (job.origin ?? "?").slice(0, originWidth).padEnd(originWidth), color)}`] : []),
    ...(showSev ? [`  ${sev(job)}`] : []),
    ` ${style.dim(ageDays(job.openedAt, now).padStart(ageWidth), color)}`,
  ].join("");
  const pr = (job: QueueJob) => job.prNumber ? style.dim(`  PR #${job.prNumber}`, color) : "";

  section("Building", 36, snap.building, job => [`${lead(job, "●")}${name(job)}`, `${job.title}${pr(job)}${who(job)}`], "nothing");
  section("Queued", 34, snap.queued, job => [`${lead(job, `${job.position ?? "?"}.`)}${name(job)}`, `${job.title}${who(job)}`], "empty");
  section("Failed, last 48 h", 31, snap.failed, job => [`${lead(job, "✗")}${name(job)}`, `${job.title}${who(job)}`], "nothing");
  section("Waiting on CI, review or merge", 35, snap.waiting, job => [`${lead(job, "◌")}${name(job)}`, `${job.title}${pr(job)}${who(job)}`], "nothing");
  const ask = (job: QueueJob): [string, string] => [`${lead(job, "◇")}${name(job)}`, `${job.title}${pr(job)}${who(job)}`];
  needsSection("needsYou", "Needs you", snap.needsYou, ask);
  needsSection("prs", "PRs need you", snap.prs, ask);
  if (snap.needsRead?.errors.length) lines.push({ kind: "empty", text: fit(style.dim(`  couldn't read ${snap.needsRead.errors.join(", ")}: shown as last read`, color)) });
  return lines;
}

/** Word-wraps plain text to `width` columns (a word longer than that is split). */
function wordWrap(text: string, width: number): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > width) {
    let at = rest.lastIndexOf(" ", width);
    if (at < width / 2) at = width;
    out.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  if (rest) out.push(rest);
  return out.length ? out : [""];
}

/** `repo#n` without the owner, the way people say it. */
export function shortRef(job: Pick<QueueJob, "repo" | "number">): string {
  return `${job.repo.split("/")[1]}#${job.number}`;
}

/** Cuts a line to `width` visible columns, keeping its escape sequences (SGR styles, OSC 8 links). */
export function cut(line: string, width: number): string {
  let visible = 0;
  let out = "";
  for (let i = 0; i < line.length; i++) {
    const end = escapeEnd(line, i);
    if (end !== -1) { out += line.slice(i, end); i = end - 1; continue; }
    if (visible >= width - 1 && hasVisibleAfter(line, i + 1)) return `${out}…${line.includes("\x1b") ? `${ESC}0m` : ""}${line.includes("\x1b]8;") ? "\x1b]8;;\x1b\\" : ""}`;
    out += line[i];
    visible++;
  }
  return out;
}

/** How many columns a line takes on screen (escape sequences take none). */
export function visibleWidth(line: string): number {
  let visible = 0;
  for (let i = 0; i < line.length; i++) {
    const end = escapeEnd(line, i);
    if (end !== -1) { i = end - 1; continue; }
    visible++;
  }
  return visible;
}

function hasVisibleAfter(line: string, from: number): boolean {
  for (let i = from; i < line.length; i++) {
    const end = escapeEnd(line, i);
    if (end === -1) return true;
    i = end - 1;
  }
  return false;
}

/** If an escape sequence starts at `i`, the index just past it; else -1. CSI ends at a final byte, OSC at ST or BEL. */
function escapeEnd(line: string, i: number): number {
  if (line[i] !== "\x1b") return -1;
  if (line[i + 1] === "[") {
    for (let j = i + 2; j < line.length; j++) if (line.charCodeAt(j) >= 0x40 && line.charCodeAt(j) <= 0x7e) return j + 1;
    return line.length;
  }
  if (line[i + 1] === "]") {
    for (let j = i + 2; j < line.length; j++) {
      if (line[j] === "\x07") return j + 1;
      if (line[j] === "\x1b" && line[j + 1] === "\\") return j + 2;
    }
    return line.length;
  }
  return -1;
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
