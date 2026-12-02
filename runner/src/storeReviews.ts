import type { AscRun } from "./analytics.js";
import type { RunnerConfig } from "./config.js";
import type { GitHubApi } from "./github.js";
import type { Store } from "./store.js";

/**
 * The store-review backstop: tells the owner when App Review rejected a submission and no fix issue exists yet.
 *
 * Rejections are filed as isobot issues by the store-review task (~/dev/store-review, an agents-cron Claude task
 * that reads Play Console's Policy status and App Store Connect's App Review messages in the owner's Chrome, every
 * few hours), because neither store's API gives the reviewer's reasons. That task ends each issue with
 * `<!-- store-review:appstore:<submissionId> -->` (or `:play:<package>:<date>`). This watcher reads App Store
 * submissions through asc, which does say *that* a submission was rejected: one still unresolved after
 * GRACE_MS with no open issue carrying its marker means the task is down or blocked (Chrome closed, signed out),
 * and the owner hears about it once. Play has no API for rejections, so only the task covers Play.
 */

const LOOK_EVERY_MS = 3_600_000;
const GRACE_MS = 3 * 3_600_000;
export const STORE_REVIEW_MARKER = "<!-- store-review:";

/** One entry of `asc review history --output json`. */
export interface ReviewSubmission {
  submissionId: string;
  versionString?: string;
  platform?: string;
  state?: string;
  submittedDate?: string;
  outcome?: string;
  items?: { state?: string; type?: string }[];
}

export function rejected(s: ReviewSubmission): boolean {
  return s.state === "UNRESOLVED_ISSUES" || s.outcome === "rejected" || (s.items ?? []).some(i => i.state === "REJECTED");
}

export interface StoreReviewDeps {
  config: RunnerConfig;
  store: Store;
  /** Read-only asc. */
  asc: AscRun;
  github: Pick<GitHubApi, "openIssues">;
  notify(text: string): Promise<unknown>;
  now?(): Date;
}

export class StoreReviewWatch {
  constructor(private deps: StoreReviewDeps) {}

  private now(): Date { return this.deps.now?.() ?? new Date(); }

  apps(): { appId: string; repo: string }[] {
    if (this.deps.config.storeReviews === false) return [];
    return Object.entries(this.deps.config.appStore?.apps ?? {}).map(([appId, repo]) => ({ appId, repo }));
  }

  enabled(): boolean { return this.apps().length > 0; }

  /** Rejections still without a fix issue past the grace period (each reported once). */
  async tick(force = false): Promise<{ missing: string[] }> {
    const { store } = this.deps;
    const now = this.now();
    const last = store.cursor("store-reviews:looked");
    if (!force && last && now.getTime() - Date.parse(last) < LOOK_EVERY_MS) return { missing: [] };
    store.setCursor("store-reviews:looked", now.toISOString());
    const missing: string[] = [];
    for (const { appId, repo } of this.apps()) {
      try {
        const r = await this.deps.asc(["review", "history", "--app", appId, "--limit", "10", "--output", "json"]);
        if (!r.ok) throw new Error(r.stderr.trim().split("\n").pop() || "asc failed");
        const open = (JSON.parse(r.stdout || "[]") as ReviewSubmission[]).filter(rejected);
        if (!open.length) continue;
        const [owner, name] = repo.split("/");
        const issues = await this.deps.github.openIssues(owner, name);
        for (const s of open) {
          const key = `store-reviews:${s.submissionId}`;
          const first = store.cursor(`${key}:seen`) ?? (store.setCursor(`${key}:seen`, now.toISOString()), now.toISOString());
          if (store.cursor(`${key}:told`)) continue;
          if (issues.some(i => i.body.includes(`${STORE_REVIEW_MARKER}appstore:${s.submissionId}`))) continue;
          if (now.getTime() - Date.parse(first) < GRACE_MS) continue;
          store.setCursor(`${key}:told`, now.toISOString());
          missing.push(`${repo.split("/")[1]} ${s.versionString ?? "?"} (${s.platform ?? "?"}), submission ${s.submissionId}`);
        }
      } catch (error) {
        console.warn(`[store-reviews] ${appId}: ${(error as Error).message}`);
      }
    }
    if (missing.length) {
      await this.deps.notify(
        `🛑 **App Review rejected** ${missing.length === 1 ? "a submission" : `${missing.length} submissions`} more than 3 h ago, and no fix issue is filed yet:\n`
        + missing.map(m => `• ${m}`).join("\n")
        + "\nThe store-review task (~/dev/store-review) should have filed it: check `agents-cron runs` for it and that Chrome is open and signed in to App Store Connect.",
      ).catch(() => undefined);
    }
    return { missing };
  }
}
