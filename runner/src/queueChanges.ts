import { shortRef, type QueueJob, type QueueSnapshot } from "./queue.js";
import type { JobState } from "./store.js";

/**
 * What changed in the queue since the owner last looked. The queue tab (queueTui.ts) re-reads the queue every few
 * seconds; between two reads a job can appear, move (queued → building → failed) or leave, and the runner can pause or
 * go down. Rex animates the tab when its status changes, but the view itself redraws everything, so the change that
 * caught the eye was lost in the list. Each change is kept here, with every state the job went through, until the owner
 * has seen it: the view lists them on top and marks their rows, and they go once the owner has looked and moved on.
 */

export interface QueueChange {
  /** A job's id, or RUNNER_KEY for the runner itself. */
  key: string;
  /** The job's `repo#n` and title, or null for the runner. */
  ref: string | null;
  title: string | null;
  /** The states it went through, oldest first: "new" when it wasn't in the queue before, "left the queue" when it's gone. */
  steps: string[];
  /** When it last changed (ISO). */
  at: string;
  /** The owner has looked at the view since (focus, a key or a tap); it goes when they leave, or after SEEN_KEEP_MS. */
  seen: boolean;
  seenAt: string | null;
}

export const RUNNER_KEY = "@runner";
/** Seen changes stay up this long when the terminal can't tell the view that the owner left (no focus reports). */
export const SEEN_KEEP_MS = 10 * 60_000;
/** The most changes kept; older ones drop off. */
const MAX_CHANGES = 30;

const STATE_WORDS: Partial<Record<JobState, string>> = {
  queued: "queued", building: "building", failed: "failed", blocked: "blocked", awaiting_ci: "waiting for CI", pr_open: "PR open",
};

/** A job's state in words, with its PR once it has one ("PR #12 open"). */
export function jobStep(job: QueueJob): string {
  if (job.state === "pr_open" && job.prNumber) return `PR #${job.prNumber} open`;
  return STATE_WORDS[job.state as JobState] ?? job.state.replaceAll("_", " ");
}

/** The runner's state in words. */
export function runnerStep(snap: QueueSnapshot): string {
  const r = snap.runner;
  if (!r.alive) return r.heartbeatAgeSeconds === null ? "not running" : "stopped reporting";
  if (r.paused) return "paused";
  if (r.pausedUntil) return "usage-limit pause";
  return "running";
}

function jobsOf(snap: QueueSnapshot): QueueJob[] {
  return [...snap.building, ...snap.queued, ...snap.failed, ...snap.waiting];
}

/**
 * The change log after a new read: what differs between `prev` and `next` is added to `log` (a job already in it gets
 * its new state appended and counts as unseen again). With no previous read nothing is a change: the first draw shows
 * the queue as it is.
 */
export function trackChanges(prev: QueueSnapshot | null, next: QueueSnapshot, log: QueueChange[]): QueueChange[] {
  if (!prev) return log;
  const out = new Map(log.map(c => [c.key, c]));
  const at = next.at;
  let changed = false;
  const note = (key: string, ref: string | null, title: string | null, from: string, to: string) => {
    const known = out.get(key);
    const steps = known ? [...known.steps] : [from];
    if (steps.at(-1) !== to) steps.push(to);
    out.delete(key); // re-inserted last, so the newest change is listed first
    out.set(key, { key, ref, title, steps, at, seen: false, seenAt: null });
    changed = true;
  };

  const before = new Map(jobsOf(prev).map(job => [job.id, job]));
  const after = new Map(jobsOf(next).map(job => [job.id, job]));
  for (const [id, job] of after) {
    const old = before.get(id);
    const step = jobStep(job);
    if (!old) note(id, shortRef(job), job.title, "new", step);
    else if (jobStep(old) !== step) note(id, shortRef(job), job.title, jobStep(old), step);
  }
  for (const [id, job] of before) {
    if (!after.has(id)) note(id, shortRef(job), job.title, jobStep(job), "left the queue");
  }
  if (runnerStep(prev) !== runnerStep(next)) note(RUNNER_KEY, null, null, runnerStep(prev), runnerStep(next));

  return changed ? [...out.values()].slice(-MAX_CHANGES) : log;
}

/** The owner is looking: every change counts as seen (it stays up until they leave). */
export function markSeen(log: QueueChange[], now: Date): QueueChange[] {
  return log.some(c => !c.seen) ? log.map(c => c.seen ? c : { ...c, seen: true, seenAt: now.toISOString() }) : log;
}

/** Drops the changes the owner has seen: all of them when they leave the view, else those seen over `keepMs` ago. */
export function dropSeen(log: QueueChange[], now: Date, keepMs = 0): QueueChange[] {
  const keep = log.filter(c => !c.seen || (keepMs > 0 && now.getTime() - Date.parse(c.seenAt!) < keepMs));
  return keep.length === log.length ? log : keep;
}

/** Newest first. */
export function newestFirst(log: QueueChange[]): QueueChange[] {
  return [...log].reverse();
}

/** One change in words: "app#5  queued → building", or "isobot  running → paused". */
export function changeText(change: QueueChange): string {
  return `${change.ref ?? "isobot"}  ${change.steps.join(" → ")}`;
}

/** The ids of jobs with a change still shown, for marking their rows. */
export function changedJobs(log: QueueChange[]): Set<string> {
  return new Set(log.filter(c => c.key !== RUNNER_KEY && c.steps.at(-1) !== "left the queue").map(c => c.key));
}
