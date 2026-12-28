import { createHash } from "node:crypto";
import type { Issue, IssueComment } from "./github.js";
import { RUNNER_MARKER, TERMINAL_MARKER } from "./notes.js";
import { pendingWork, type HistoryJob, type Job, type Store } from "./store.js";

/**
 * Auto-retry: failed jobs don't sit until someone types `retry`. While nothing is queued on any runner, the leader
 * rebuilds a failed job whose issue is still open, with the last error passed to the builder as a note, a few
 * times with growing gaps. It sees every runner's jobs (history.ts), so a job that failed on another Mac is
 * retried too, and one another Mac already retried is judged by its newest copy. Every runner marks its own
 * failed or stopped jobs closed once their issue or PR was closed (fixed by hand, merged, a duplicate), so
 * status no longer lists them as failed. Stopped jobs with an open issue are left alone: stopping is the owner's call.
 *
 * A builder that made no changes stopped for want of information (no repro, no screen, no log), not because of a
 * passing glitch: the same build with the same input ends the same way. Such a job is retried only once the issue
 * has something new: its text edited, or a comment that isn't isobot's own. Until then it waits, and `status` says so.
 */

/** Wait after the failure before each automatic retry; its length is the number of retries a job gets. */
export const AUTO_RETRY_DELAYS_MS = [60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000];
/** Rebuilds started per pass, so a backlog of failures doesn't crowd out new work. */
export const AUTO_RETRY_PER_PASS = 2;
/** Failures older than this are history, not work: they are neither retried nor looked up. */
const MAX_AGE_MS = 14 * 24 * 60 * 60_000;
const LEDGER = "autoretry:";

/**
 * The ledger key: `owner/repo:n`, without the `#n` that keeps a cursor on one Mac (store.ts sharedCursor), so the
 * count goes with the lead to whichever runner leads next.
 */
function ledgerKey(jobId: string): string {
  return `${LEDGER}${jobId.replace(/#(\d+)$/, ":$1")}`;
}

export interface AutoRetryLedger {
  count: number;
  at: string;
}

export interface AutoRetryDeps {
  store: Store;
  /** config.parity.maxBuilds: parity jobs held by it don't count as pending work. */
  maxParityBuilds?: number;
  /** config.parity.executor is "mac": parity jobs wait for a Mac's own slot, so none count as pending work. */
  parityOnMacs?: boolean;
  github: {
    issue(owner: string, repo: string, number: number): Promise<Pick<Issue, "state"> & Partial<Pick<Issue, "title" | "body">>>;
    /** For a "made no changes" failure: whether anyone added to the issue since. Without it such jobs aren't retried. */
    issueComments?(owner: string, repo: string, number: number): Promise<IssueComment[]>;
    note(owner: string, repo: string, number: number, body: string): Promise<string>;
  };
  /** Whether this runner leads: only the leader retries; every runner closes its own resolved jobs. */
  leading?: boolean;
  /** Pipeline.rebuild: adds the ready label (the land label on a PR) after checking the issue is open and not stopped. */
  rebuild(owner: string, repo: string, number: number): Promise<{ ok: boolean; message: string }>;
  /**
   * Called once per retry started, with its attempt number: the decision model's shadow guess (decisions.ts
   * retryShadow). It runs in the background and changes nothing here; a throw is ignored.
   */
  shadow?(job: HistoryJob, attempt: number): void;
}

export interface AutoRetryResult {
  retried: string[];
  closed: string[];
  skipped: string[];
  /** "made no changes" failures waiting for new information on their issue. */
  waiting: string[];
}

/** A failure the builder ended by changing nothing: a retry needs new input, not just time. */
export function needsInput(job: Pick<Job, "lastError">): boolean {
  return /made no changes/i.test(job.lastError ?? "");
}

/**
 * The issue as it was when isobot gave up: a hash of its text, and the newest comment that came before isobot's
 * failure report. An edit, or a comment that isn't isobot's own after that, is new information.
 */
interface InputMark { failedAt: string; text: string; comment: number }

const inputKey = (jobId: string) => `${LEDGER}input:${jobId.replace(/#(\d+)$/, ":$1")}`;
/** How often a waiting job's issue is read again. */
const INPUT_CHECK_MS = 30 * 60_000;

function issueText(issue: Partial<Pick<Issue, "title" | "body">>): string {
  return createHash("sha256").update(`${issue.title ?? ""}\n${issue.body ?? ""}`).digest("hex");
}

/** isobot's own comments (failure reports, retry notes, leases) are never new information. */
const fromOthers = (comments: IssueComment[]) => comments.filter(c => !c.body.includes(RUNNER_MARKER)).map(c => c.id);

/** The first mark: comments after isobot's newest one (its failure report) already count as answers to it. */
function firstMark(failedAt: string, issue: Partial<Pick<Issue, "title" | "body">>, comments: IssueComment[]): InputMark {
  const ours = Math.max(0, ...comments.filter(c => c.body.includes(RUNNER_MARKER)).map(c => c.id));
  return { failedAt, text: issueText(issue), comment: Math.max(0, ...fromOthers(comments).filter(id => id < ours)) };
}

function hasNewInput(mark: InputMark, issue: Partial<Pick<Issue, "title" | "body">>, comments: IssueComment[]): boolean {
  return issueText(issue) !== mark.text || Math.max(0, ...fromOthers(comments)) > mark.comment;
}

/** Whether a job's issue looks no different from when it was marked waiting (a mark from an older failure is reset). */
export function waitingForInput(store: Store, job: Pick<Job, "id" | "lastError" | "updatedAt">): boolean {
  if (!needsInput(job)) return false;
  try {
    const mark = JSON.parse(store.cursor(inputKey(job.id)) ?? "null") as InputMark | null;
    return mark?.failedAt === job.updatedAt;
  } catch {
    return false;
  }
}

export function ledger(store: Store, jobId: string): AutoRetryLedger {
  try {
    // The first ledgers (before the key was shared) were kept under the job id itself.
    const value = store.cursor(ledgerKey(jobId)) ?? store.cursor(`${LEDGER}${jobId}`);
    if (value) return JSON.parse(value) as AutoRetryLedger;
  } catch {
    // A bad entry counts as none.
  }
  return { count: 0, at: "" };
}

/** When the job may be retried next, or null when its automatic retries are used up. */
export function nextRetryAt(job: Pick<Job, "updatedAt">, entry: AutoRetryLedger): Date | null {
  const delay = AUTO_RETRY_DELAYS_MS[entry.count];
  if (delay === undefined) return null;
  return new Date(Date.parse(job.updatedAt) + delay);
}

/** What the builder reads on the retry: the last failure, and how to avoid repeating it. */
export function retryNote(job: Pick<Job, "lastError">, attempt: number): string {
  const error = (job.lastError ?? "no error was recorded").trim().slice(0, 1500);
  const hints = [
    /timed out/i.test(error) ? "The last try ran out of time: do the smallest change that resolves the issue, and leave follow-ups for a new issue." : "",
    /made no changes/i.test(error) ? "The last try changed nothing. If the issue is already resolved on the default branch, say `Already done:` and why; if a constraint blocks it, take the smallest change within it, or explain exactly what decision you need." : "",
  ].filter(Boolean);
  return [
    `🔁 Automatic retry ${attempt} of ${AUTO_RETRY_DELAYS_MS.length}. The last try failed:`,
    "",
    error.split("\n").map(line => `> ${line}`).join("\n"),
    "",
    "Take a different approach from the last try where that's what failed.",
    ...hints,
    "",
    TERMINAL_MARKER,
  ].join("\n");
}

export async function autoRetry(deps: AutoRetryDeps, now = new Date()): Promise<AutoRetryResult> {
  const { store, github } = deps;
  const result: AutoRetryResult = { retried: [], closed: [], skipped: [], waiting: [] };
  const leading = deps.leading ?? true;
  // Only idle capacity: work queued on any runner that could start goes first (pendingWork).
  const idle = pendingWork(store, deps.maxParityBuilds, deps.parityOnMacs).length === 0;
  const recent = (job: Job) => now.getTime() - Date.parse(job.updatedAt) < MAX_AGE_MS;
  // Each job's newest copy across runners: a failure another Mac has since retried or built isn't one any more.
  const candidates: HistoryJob[] = store.historyInState("failed", "stopped").filter(recent)
    .filter(job => leading || job.runner === null)
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  for (const job of candidates) {
    const entry = ledger(store, job.id);
    const due = job.state === "failed" ? nextRetryAt(job, entry) : null;
    const wantsRetry = leading && idle && due !== null && due <= now && result.retried.length < AUTO_RETRY_PER_PASS;
    // Look the issue up only when it decides something: a retry now, or whether a stale failure is resolved.
    // Each job is checked for closing at most daily.
    const checkKey = `${LEDGER}checked:${job.id}`;
    const lastCheck = store.cursor(checkKey);
    if (!wantsRetry && lastCheck && now.getTime() - Date.parse(lastCheck) < 24 * 60 * 60_000) continue;
    let issue: Awaited<ReturnType<AutoRetryDeps["github"]["issue"]>>;
    try {
      issue = await github.issue(job.owner, job.repo, job.number);
    } catch (error) {
      result.skipped.push(`${job.id}: ${(error as Error).message}`);
      continue;
    }
    store.setCursor(checkKey, now.toISOString());
    if (issue.state === "closed") {
      // Another Mac's job is closed by that Mac, the only one that can change it.
      if (job.runner !== null) continue;
      store.update(job.id, { state: "closed" });
      store.event(job.id, "auto_retry", `closed on GitHub, so it was marked closed instead of ${job.state}`);
      result.closed.push(job.id);
      continue;
    }
    if (!wantsRetry) continue;
    if (needsInput(job)) {
      // The same input gives the same "made no changes": wait until someone adds to the issue.
      let mark: InputMark | null = null;
      try {
        mark = JSON.parse(store.cursor(inputKey(job.id)) ?? "null") as InputMark | null;
      } catch {
        // A bad mark counts as none.
      }
      if (mark?.failedAt !== job.updatedAt) mark = null;
      const checkedKey = `${inputKey(job.id)}:checked`;
      const checked = store.cursor(checkedKey);
      if (mark && checked && now.getTime() - Date.parse(checked) < INPUT_CHECK_MS) {
        result.waiting.push(job.id);
        continue;
      }
      let comments: IssueComment[];
      try {
        if (!github.issueComments) throw new Error("no comment reader");
        comments = await github.issueComments(job.owner, job.repo, job.number);
      } catch (error) {
        result.skipped.push(`${job.id}: ${(error as Error).message}`);
        continue;
      }
      store.setCursor(checkedKey, now.toISOString());
      if (!mark) {
        mark = firstMark(job.updatedAt, issue, comments);
        store.setCursor(inputKey(job.id), JSON.stringify(mark));
        if (!hasNewInput(mark, issue, comments)) {
          store.event(job.id, "auto_retry", "not retried: the builder made no changes, so it waits for new information on the issue (an edit or a comment)");
          result.waiting.push(job.id);
          continue;
        }
      } else if (!hasNewInput(mark, issue, comments)) {
        result.waiting.push(job.id);
        continue;
      }
    }
    const rebuilt = await deps.rebuild(job.owner, job.repo, job.number);
    if (!rebuilt.ok) {
      result.skipped.push(`${job.id}: ${rebuilt.message}`);
      continue;
    }
    const attempt = entry.count + 1;
    // The note goes after the ready label, like `runner retry <ref> <note>`, so the new build reads it.
    await github.note(job.owner, job.repo, job.number, retryNote(job, attempt)).catch(() => undefined);
    store.setCursor(ledgerKey(job.id), JSON.stringify({ count: attempt, at: now.toISOString() } satisfies AutoRetryLedger));
    store.event(job.id, "auto_retry", `${job.runner ? `failed on ${job.runner}; ` : ""}retry ${attempt} of ${AUTO_RETRY_DELAYS_MS.length}: ${(job.lastError ?? "").split("\n")[0].slice(0, 200)}`);
    try {
      deps.shadow?.(job, attempt);
    } catch {
      // A shadow never stops a retry.
    }
    result.retried.push(job.id);
  }
  return result;
}

/** One line per job for `status`: when it retries next, or that its automatic retries are used up. */
export function autoRetryLine(store: Store, job: Job): string | null {
  if (job.state !== "failed") return null;
  if (waitingForInput(store, job)) return "waits for new information on the issue (an edit or a comment) before an auto-retry";
  const next = nextRetryAt(job, ledger(store, job.id));
  return next ? `auto-retry after ${next.toISOString().slice(0, 16).replace("T", " ")} UTC (when idle)`
    : `auto-retries used up (${AUTO_RETRY_DELAYS_MS.length}); \`retry\` it by hand`;
}
