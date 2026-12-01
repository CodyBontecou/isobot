import { configuredRepos, reviewLimits, type RunnerConfig } from "./config.js";
import type { MergedPull } from "./github.js";
import type { HistoryJob, Store } from "./store.js";

/**
 * What happens to isobot's work after it merges (docs/review.md). Every PR isobot built and that merged is watched
 * for `review.watchDays`. It went bad when:
 *
 *   - reverted: a commit on the default branch reverts its merge commit, or a merged PR titled `Revert "<its title>"`
 *   - labelled: the owner put the bad-merge label (`isobot:bad-merge`) on the PR or its issue, or ran
 *     `outcomes mark <repo>#<pr> <what went wrong>`
 *   - security: the nightly security audit filed a high or critical finding in a file the merge changed
 *
 * A bad merge is recorded, posted to the staff channel and kept as a review eval case (reviewEval.ts), which the
 * reviewer has to block from then on. When isobot merged it by itself, the repository's breaker trips: automatic
 * merges there pause for `review.holdDays` (evaluateGate), and PRs wait for the owner. A merge watched to the end
 * with nothing wrong becomes a clean case, so the eval also counts the reviewer's false alarms.
 *
 * Watch and outcome records are shared cursors (no `#n` in their keys), so whichever Mac leads carries on.
 */

/** How often the watcher looks (the leader's loop asks more often; this is the floor). */
export const OUTCOMES_EVERY_MS = 6 * 3_600_000;

export type BadKind = "reverted" | "labelled" | "security";

export interface WatchedMerge {
  owner: string;
  repo: string;
  pr: number;
  /** The issue the job built (the PR's own number for a landed PR). */
  issue: number;
  title: string;
  mergeSha: string;
  mergedAt: string;
  /** isobot merged it after its gates, or the owner merged an isobot PR. */
  by: "isobot" | "owner";
  /**
   * Paths the merge changed, read only when a security finding needs matching against them (most merges never do).
   * Absent until then; entries from before this was lazy have them already.
   */
  files?: string[];
}

export interface BadMerge extends WatchedMerge {
  kind: BadKind;
  evidence: string;
  at: string;
}

export interface Hold {
  until: string;
  reason: string;
  pr: number;
  at: string;
}

const slug = (owner: string, repo: string) => `${owner}/${repo}`.toLowerCase();
const mergeId = (owner: string, repo: string, pr: number) => `${slug(owner, repo)}/${pr}`;
export const watchKey = (owner: string, repo: string, pr: number) => `outcomes:watch:${mergeId(owner, repo, pr)}`;
export const badKey = (owner: string, repo: string, pr: number) => `outcomes:bad:${mergeId(owner, repo, pr)}`;
export const holdKey = (owner: string, repo: string) => `breaker:${slug(owner, repo)}`;

/** The repository's breaker while it is on, else null. */
export function activeHold(store: Pick<Store, "cursor">, owner: string, repo: string, now = new Date()): Hold | null {
  const raw = store.cursor(holdKey(owner, repo));
  if (!raw) return null;
  try {
    const hold = JSON.parse(raw) as Hold;
    return Date.parse(hold.until) > now.getTime() ? hold : null;
  } catch { return null; }
}

/** Every bad merge recorded, newest first. */
export function badMerges(store: Pick<Store, "cursorsWithPrefix">): BadMerge[] {
  return store.cursorsWithPrefix("outcomes:bad:").flatMap(({ value }) => {
    try { return [JSON.parse(value) as BadMerge]; } catch { return []; }
  }).sort((a, b) => b.at.localeCompare(a.at));
}

/** Every repository's breaker that is on. */
export function activeHolds(store: Pick<Store, "cursorsWithPrefix">, now = new Date()): (Hold & { repo: string })[] {
  return store.cursorsWithPrefix("breaker:").flatMap(({ key, value }) => {
    try {
      const hold = JSON.parse(value) as Hold;
      return Date.parse(hold.until) > now.getTime() ? [{ ...hold, repo: key.slice("breaker:".length) }] : [];
    } catch { return []; }
  });
}

/** Whether a commit message reverts this merge: git's "This reverts commit <sha>", or GitHub's `Revert "<title>"`. */
export function revertsMerge(message: string, merge: Pick<WatchedMerge, "mergeSha" | "title" | "pr">): boolean {
  const reverts = /This reverts commit ([0-9a-f]{7,40})/gi;
  for (const m of message.matchAll(reverts)) if (merge.mergeSha.toLowerCase().startsWith(m[1].toLowerCase())) return true;
  const first = message.split("\n")[0].trim();
  const title = /^Revert "(.*)"/.exec(first)?.[1];
  if (!title) return false;
  const bare = (t: string) => t.replace(/\s*\(#\d+\)\s*$/, "").trim().toLowerCase();
  return bare(title) === bare(merge.title) || new RegExp(`\\(#${merge.pr}\\)\\s*$`).test(title);
}

/** Files a finding names (`path:line` reduced to the path) that the merge changed. */
export function sharedFiles(merge: Pick<WatchedMerge, "files">, findingFiles: string[]): string[] {
  const changed = new Set((merge.files ?? []).map(f => f.toLowerCase()));
  return findingFiles.map(f => f.replace(/:\d+(-\d+)?$/, "")).filter(f => changed.has(f.toLowerCase()));
}

/** What the watcher needs from GitHub (the GitHub class has it all). */
export interface OutcomesGitHub {
  mergedPulls?(owner: string, repo: string, since: string): Promise<MergedPull[]>;
  commitsSince(owner: string, repo: string, since: string): Promise<{ sha: string; message: string }[]>;
  labeledSince(owner: string, repo: string, label: string, since: string): Promise<number[]>;
  pullFiles(owner: string, repo: string, number: number): Promise<string[]>;
  ensureLabel(owner: string, repo: string, name: string, color: string, description: string): Promise<void>;
}

export interface OutcomesDeps {
  config: RunnerConfig;
  store: Store;
  github: OutcomesGitHub;
  notify(text: string): Promise<unknown>;
  /** Keeps a review eval case (reviewEval.ts): `block` for a bad merge, `approve` for a clean one. */
  addCase?(merge: WatchedMerge, expect: "block" | "approve", why: string): Promise<void>;
  now?: () => Date;
}

export class MergeOutcomes {
  /** Repositories whose bad-merge label this process has made sure of. */
  private labelled = new Set<string>();
  constructor(private readonly deps: OutcomesDeps) {}

  private now(): Date { return this.deps.now?.() ?? new Date(); }
  get limits() { return reviewLimits(this.deps.config); }

  /** Repositories isobot merges into. */
  repos(): { owner: string; repo: string }[] {
    return configuredRepos(this.deps.config);
  }

  /** One pass over every repository, at most every OUTCOMES_EVERY_MS unless forced. */
  async tick(force = false): Promise<{ watched: number; bad: BadMerge[] }> {
    const { store } = this.deps;
    const last = store.cursor("outcomes:synced");
    if (!force && last && this.now().getTime() - Date.parse(last) < OUTCOMES_EVERY_MS) return { watched: 0, bad: [] };
    store.setCursor("outcomes:synced", this.now().toISOString());
    const jobs = store.history(2000);
    const found: BadMerge[] = [];
    let watched = 0;
    for (const { owner, repo } of this.repos()) {
      try {
        const result = await this.syncRepo(owner, repo, jobs);
        watched += result.watched;
        found.push(...result.bad);
      } catch (error) {
        console.warn(`[outcomes] ${owner}/${repo}: ${(error as Error).message}`);
      }
    }
    return { watched, bad: found };
  }

  private watched(owner: string, repo: string): WatchedMerge[] {
    const prefix = `outcomes:watch:${slug(owner, repo)}/`;
    return this.deps.store.cursorsWithPrefix(prefix).flatMap(({ value }) => {
      try { return [JSON.parse(value) as WatchedMerge]; } catch { return []; }
    });
  }

  async syncRepo(owner: string, repo: string, jobs: HistoryJob[]): Promise<{ watched: number; bad: BadMerge[] }> {
    const { store, github } = this.deps;
    const limits = this.limits;
    const now = this.now();
    const since = new Date(now.getTime() - limits.watchDays * 86_400_000).toISOString();
    if (!this.labelled.has(slug(owner, repo))) {
      await github.ensureLabel(owner, repo, limits.badMergeLabel, "b60205", "On a merged isobot PR (or its issue): the change went bad; isobot keeps it as a review eval case")
        .then(() => this.labelled.add(slug(owner, repo)), () => undefined);
    }

    // New merges of isobot PRs start being watched.
    const ours = new Map(jobs.filter(j => j.owner.toLowerCase() === owner.toLowerCase() && j.repo.toLowerCase() === repo.toLowerCase() && j.prNumber)
      .map(j => [j.prNumber!, j]));
    const merged = github.mergedPulls ? await github.mergedPulls(owner, repo, since) : [];
    for (const pull of merged) {
      const job = ours.get(pull.number);
      if (!job || !pull.mergeCommitSha || store.cursor(watchKey(owner, repo, pull.number)) || store.cursor(badKey(owner, repo, pull.number))) continue;
      const byIsobot = store.historyEvents(job.id, 200).some(e => e.kind === "gate" && e.detail === "merge");
      const entry: WatchedMerge = {
        owner, repo, pr: pull.number, issue: job.number, title: pull.title, mergeSha: pull.mergeCommitSha, mergedAt: pull.mergedAt,
        by: byIsobot ? "isobot" : "owner",
      };
      store.setCursor(watchKey(owner, repo, pull.number), JSON.stringify(entry));
    }

    const watch = this.watched(owner, repo);
    if (!watch.length) return { watched: 0, bad: [] };
    const oldest = watch.reduce((a, w) => (w.mergedAt < a ? w.mergedAt : a), now.toISOString());
    const commits = await github.commitsSince(owner, repo, oldest);
    const labelled = new Set(await github.labeledSince(owner, repo, limits.badMergeLabel, oldest));
    const findings = store.eventsOfKind(["finding"], oldest).flatMap(e => e.data?.type === "finding" && e.data.repo.toLowerCase() === slug(owner, repo) ? [{ at: e.at, ...e.data }] : []);
    const bad: BadMerge[] = [];
    for (const w of watch) {
      const revert = commits.find(c => c.sha !== w.mergeSha && revertsMerge(c.message, w))
        ?? merged.find(p => p.number !== w.pr && p.mergedAt > w.mergedAt && revertsMerge(p.title, w));
      const serious = findings.filter(f => f.at > w.mergedAt && ["critical", "high"].includes(f.severity));
      if (serious.length && !w.files) {
        // Only now does the merge's file list matter: read it once and keep it with the watch entry.
        const files = await github.pullFiles(owner, repo, w.pr).catch(() => null);
        if (files) {
          w.files = files;
          store.setCursor(watchKey(owner, repo, w.pr), JSON.stringify(w));
        }
      }
      const finding = serious.find(f => sharedFiles(w, f.files).length);
      const outcome: { kind: BadKind; evidence: string } | null =
        revert ? { kind: "reverted", evidence: "sha" in revert ? `reverted by ${revert.sha.slice(0, 7)}` : `reverted by #${revert.number}` }
        : labelled.has(w.pr) || labelled.has(w.issue) ? { kind: "labelled", evidence: `labelled ${limits.badMergeLabel}` }
        : finding ? { kind: "security", evidence: `${finding.severity} security finding in ${sharedFiles(w, finding.files).join(", ")} (${finding.url})` }
        : null;
      if (outcome) {
        bad.push(await this.record(w, outcome.kind, outcome.evidence));
      } else if (w.mergedAt < since) {
        // Watched to the end with nothing wrong: a clean case, so the eval also measures false alarms.
        store.deleteCursor(watchKey(owner, repo, w.pr));
        await this.deps.addCase?.(w, "approve", `merged ${w.mergedAt.slice(0, 10)}; nothing went wrong in ${limits.watchDays} days`).catch(error =>
          console.warn(`[outcomes] ${owner}/${repo}#${w.pr}: clean case failed: ${(error as Error).message}`));
      }
    }
    return { watched: watch.length, bad };
  }

  /** Records a bad merge, trips the breaker when isobot merged it, keeps it as an eval case and tells the owner. */
  async record(w: WatchedMerge, kind: BadKind, evidence: string): Promise<BadMerge> {
    const { store } = this.deps;
    const now = this.now();
    const bad: BadMerge = { ...w, kind, evidence, at: now.toISOString() };
    store.setCursor(badKey(w.owner, w.repo, w.pr), JSON.stringify(bad));
    store.deleteCursor(watchKey(w.owner, w.repo, w.pr));
    const holdDays = this.limits.holdDays;
    const held = w.by === "isobot" && holdDays > 0;
    if (held) {
      const hold: Hold = { until: new Date(now.getTime() + holdDays * 86_400_000).toISOString(), reason: `isobot's merge of #${w.pr} went bad (${evidence})`, pr: w.pr, at: now.toISOString() };
      store.setCursor(holdKey(w.owner, w.repo), JSON.stringify(hold));
    }
    store.event(null, "bad_merge", `${w.owner}/${w.repo}#${w.pr} ${kind}: ${evidence}`, {
      type: "bad_merge", v: 1, repo: `${w.owner}/${w.repo}`, pr: w.pr, kind, by: w.by, evidence, held,
    });
    await this.deps.addCase?.(w, "block", `${kind}: ${evidence}`).catch(error =>
      console.warn(`[outcomes] ${w.owner}/${w.repo}#${w.pr}: eval case failed: ${(error as Error).message}`));
    await this.deps.notify([
      `🚨 **${w.owner}/${w.repo}#${w.pr}** ${w.title}: a merged change went bad (${evidence}).`,
      `${w.by === "isobot" ? "isobot merged it by itself" : "You merged it after isobot's review"}; it's now a review eval case the reviewer must block.`,
      ...(held ? [`Automatic merges in ${w.owner}/${w.repo} are paused for ${holdDays} days; isobot's PRs there wait for you. \`npm run runner -- outcomes resume ${w.owner}/${w.repo}\` ends it early.`] : []),
    ].join("\n")).catch(() => undefined);
    return bad;
  }

  /** The owner's verdict from the CLI: `outcomes mark owner/repo#pr <what went wrong>`. */
  async mark(owner: string, repo: string, pr: number, why: string): Promise<BadMerge> {
    const { store } = this.deps;
    const existing = store.cursor(badKey(owner, repo, pr));
    if (existing) return JSON.parse(existing) as BadMerge;
    const raw = store.cursor(watchKey(owner, repo, pr));
    if (!raw) throw new Error(`${owner}/${repo}#${pr} isn't a merge isobot is watching (only isobot's PRs from the last ${this.limits.watchDays} days are)`);
    return this.record(JSON.parse(raw) as WatchedMerge, "labelled", why ? `owner: ${why}` : "marked by the owner");
  }

  /** Ends a repository's breaker early. */
  resume(owner: string, repo: string): boolean {
    const had = Boolean(activeHold(this.deps.store, owner, repo, this.now()));
    this.deps.store.deleteCursor(holdKey(owner, repo));
    return had;
  }

  /** For `outcomes` and the check-in: what is watched, what went bad, which repositories are paused. */
  status(): { watching: number; bad: BadMerge[]; holds: (Hold & { repo: string })[] } {
    const { store } = this.deps;
    return {
      watching: store.cursorsWithPrefix("outcomes:watch:").length,
      bad: badMerges(store),
      holds: activeHolds(store, this.now()),
    };
  }
}
