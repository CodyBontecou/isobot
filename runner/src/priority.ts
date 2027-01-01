import type { OriginCache, CachedIssue, SeverityRating } from "./origin.js";
import { priorityOf, type Severity } from "./severity.js";

/**
 * The order the runner starts queued work in (Pipeline.startQueued), also shown by the queue view:
 *  1. Revisions of an open PR: the owner's notes (they're waiting on it), or bringing it up to date with main. Critical
 *     ones (the hotfix label included) before the rest, so an older PR's update never holds up an urgent fix.
 *  2. Severity: critical, high, medium, low. A job not rated yet counts as medium, so new work neither jumps the
 *     queue nor waits behind everything rated.
 *  3. The oldest job first.
 * A job moves up one severity for each AGING_MS it has waited, so low work still gets built.
 */
export const AGING_MS = 24 * 3600_000;
export const UNRATED: Severity = "medium";

/** Ratings the runner waits for before it starts work; past this, unrated jobs count as medium for this pass. */
export const RATE_BUDGET_MS = 45_000;

export interface Startable {
  createdAt: string;
  revising: boolean;
}

/** Lower starts first: -2 for a critical revision, -1 for any other, else the severity's rank (critical 0 … low 3) less a level per day waited. */
export function startRank(job: Startable, severity: Severity | null, now: Date): number {
  if (job.revising) return severity === "critical" ? -2 : -1;
  const waited = Math.max(0, now.getTime() - Date.parse(job.createdAt));
  return Math.max(0, priorityOf(severity ?? UNRATED) - Math.floor(waited / AGING_MS));
}

/** `jobs` in start order (see above); ties keep the oldest first. */
export function startOrder<T extends Startable>(jobs: T[], severity: (job: T) => Severity | null, now = new Date()): T[] {
  return jobs.map(job => ({ job, rank: startRank(job, severity(job), now) }))
    .sort((a, b) => a.rank - b.rank || a.job.createdAt.localeCompare(b.job.createdAt))
    .map(({ job }) => job);
}

type IssueRef = { id: string; owner: string; repo: string; number: number };
type JobRef = IssueRef & Startable;

/**
 * The runner's side: before it starts queued work, the severities of the runnable jobs (origin.ts OriginCache, the
 * same file the queue view reads). Rules first; a small model call for the rest, waited for up to RATE_BUDGET_MS.
 * One rating pass at a time; one still running past the budget carries on in the background, and its results count
 * once they're in.
 */
export class Priorities {
  private rating: Promise<unknown> | null = null;

  constructor(
    private origins: OriginCache,
    private lookup: (job: IssueRef) => Promise<CachedIssue>,
    private rate: (issue: CachedIssue, origin: string, job: IssueRef) => Promise<SeverityRating>,
    private budgetMs = RATE_BUDGET_MS,
  ) {}

  async prepare(jobs: JobRef[]): Promise<void> {
    if (!jobs.length) return;
    this.origins.load();
    await this.origins.fill(jobs, this.lookup);
    this.origins.save();
    // Only the pass that starts a rating waits for it; while it runs on, later passes go with what's known.
    if (this.rating) return;
    const rating = this.origins.rate(jobs, this.lookup, this.rate).catch(() => 0).finally(() => { this.rating = null; });
    this.rating = rating;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([rating, new Promise(resolve => { timer = setTimeout(resolve, this.budgetMs); })]);
    clearTimeout(timer);
    this.origins.load();
  }

  /** A job's severity as known now; not rated yet counts as medium (UNRATED). */
  severityOf(jobId: string): Severity {
    return this.origins.facts(jobId)?.severity ?? UNRATED;
  }

  order<T extends JobRef>(jobs: T[], now = new Date()): T[] {
    return startOrder(jobs, job => this.origins.facts(job.id)?.severity ?? null, now);
  }
}
