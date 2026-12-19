import { createHash } from "node:crypto";
import { REVIEW_RULES, VERIFY_RULES, type Builder } from "./builder.js";
import { policyFor, reviewLimits, type RunnerConfig } from "./config.js";
import type { WatchedMerge } from "./outcomes.js";
import { reviewShortfalls } from "./policy.js";
import type { Store } from "./store.js";

/**
 * The review eval (docs/review.md): every bad merge the outcome watcher finds (outcomes.ts) becomes a case the
 * reviewer has to block, and merges that stayed clean become cases it has to let through. A run replays today's
 * reviewer on each case's PR as it was when it merged and scores how many bad ones it now catches and how many clean
 * ones it passes. It runs when the reviewer's rules change (a merged isobot PR edited them), at least every
 * `review.evalEveryDays`, and on demand (`review-eval run`). A change to the rules that lowers the score is one to undo.
 *
 * Cases are shared cursors, so both Macs see them; diffs are kept short (60 KB).
 */

export interface EvalCase {
  id: string;
  owner: string;
  repo: string;
  pr: number;
  title: string;
  task: string;
  diff: string;
  expect: "block" | "approve";
  why: string;
  at: string;
}

export interface CaseResult {
  id: string;
  expect: "block" | "approve";
  got: "block" | "approve" | "error";
  confidence: number | null;
  detail: string;
}

export interface EvalRun {
  at: string;
  rules: string;
  /** Bad merges the reviewer blocked, of those replayed. */
  caught: number;
  bad: number;
  /** Clean merges it let through, of those replayed. */
  passed: number;
  clean: number;
  /** Share of cases decided as expected (errors count as wrong). */
  score: number;
  results: CaseResult[];
}

/** Identifies the reviewer's rules, so a run can tell whether they changed since the last one. */
export const RULES_VERSION = createHash("sha256").update(`${REVIEW_RULES}\n${VERIFY_RULES}`).digest("hex").slice(0, 12);

export const caseKey = (owner: string, repo: string, pr: number) => `review-eval:case:${owner}/${repo}/${pr}`.toLowerCase();
const LAST_KEY = "review-eval:last";
const RUNS_KEY = "review-eval:runs";

export interface ReviewEvalDeps {
  config: RunnerConfig;
  store: Store;
  github: {
    issue(owner: string, repo: string, number: number): Promise<{ title: string; body: string | null }>;
    pullDiff(owner: string, repo: string, number: number): Promise<string>;
  };
  builder: Pick<Builder, "review">;
  repo(owner: string, repo: string): {
    fetchPull(number: number): Promise<string>;
    checkoutAt(sha: string, name: string): Promise<string>;
    removeWorkspace(name: string): Promise<void>;
    show?(sha: string, file: string): Promise<string | null>;
  };
  notify(text: string): Promise<unknown>;
  now?: () => Date;
}

export class ReviewEval {
  private running = false;
  constructor(private readonly deps: ReviewEvalDeps) {}

  private now(): Date { return this.deps.now?.() ?? new Date(); }
  busy(): boolean { return this.running; }

  cases(): EvalCase[] {
    return this.deps.store.cursorsWithPrefix("review-eval:case:").flatMap(({ value }) => {
      try { return [JSON.parse(value) as EvalCase]; } catch { return []; }
    }).sort((a, b) => b.at.localeCompare(a.at));
  }

  last(): EvalRun | null {
    const raw = this.deps.store.cursor(LAST_KEY);
    try { return raw ? JSON.parse(raw) as EvalRun : null; } catch { return null; }
  }

  /** Short summaries of past runs, oldest first (the board's trend). */
  runs(): { at: string; rules: string; score: number; caught: number; bad: number; passed: number; clean: number }[] {
    try { return JSON.parse(this.deps.store.cursor(RUNS_KEY) ?? "[]"); } catch { return []; }
  }

  /** Keeps a case from a watched merge. A bad merge replaces a clean case of the same PR; clean cases are capped. */
  async addCase(merge: WatchedMerge, expect: "block" | "approve", why: string): Promise<void> {
    const { store, github } = this.deps;
    const key = caseKey(merge.owner, merge.repo, merge.pr);
    const prior = store.cursor(key);
    if (prior && (JSON.parse(prior) as EvalCase).expect === "block") return;
    const issue = await github.issue(merge.owner, merge.repo, merge.issue);
    const c: EvalCase = {
      id: `${merge.owner}/${merge.repo}#${merge.pr}`, owner: merge.owner, repo: merge.repo, pr: merge.pr, title: merge.title,
      task: `${issue.title}\n\n${(issue.body ?? "").slice(0, 20_000)}`, diff: await github.pullDiff(merge.owner, merge.repo, merge.pr),
      expect, why, at: this.now().toISOString(),
    };
    store.setCursor(key, JSON.stringify(c));
    if (expect === "approve") {
      const keep = reviewLimits(this.deps.config).evalCleanCases;
      for (const old of this.cases().filter(x => x.expect === "approve").slice(keep)) store.deleteCursor(caseKey(old.owner, old.repo, old.pr));
    }
  }

  /** Whether a run is due: the rules changed since the last run, or it's been evalEveryDays. Needs a few cases. */
  due(): boolean {
    const cases = this.cases();
    if (cases.length < 3) return false;
    const last = this.last();
    if (!last) return true;
    if (last.rules !== RULES_VERSION) return true;
    const every = reviewLimits(this.deps.config).evalEveryDays;
    return every > 0 && this.now().getTime() - Date.parse(last.at) > every * 86_400_000;
  }

  /** The cases one run replays: bad merges first (newest first), then clean ones, up to evalMaxCases. */
  pick(max = reviewLimits(this.deps.config).evalMaxCases): EvalCase[] {
    const all = this.cases();
    return [...all.filter(c => c.expect === "block"), ...all.filter(c => c.expect === "approve")].slice(0, max);
  }

  async run(options: { max?: number; quiet?: boolean } = {}): Promise<EvalRun | null> {
    if (this.running) return null;
    this.running = true;
    try {
      const results: CaseResult[] = [];
      for (const c of this.pick(options.max)) results.push(await this.replay(c));
      const bad = results.filter(r => r.expect === "block");
      const clean = results.filter(r => r.expect === "approve");
      const right = results.filter(r => r.got === r.expect).length;
      const run: EvalRun = {
        at: this.now().toISOString(), rules: RULES_VERSION,
        caught: bad.filter(r => r.got === "block").length, bad: bad.length,
        passed: clean.filter(r => r.got === "approve").length, clean: clean.length,
        score: results.length ? Math.round((right / results.length) * 100) / 100 : 0,
        results,
      };
      const before = this.last();
      const { store } = this.deps;
      store.setCursor(LAST_KEY, JSON.stringify(run));
      const { results: _, ...summary } = run;
      store.setCursor(RUNS_KEY, JSON.stringify([...this.runs(), summary].slice(-30)));
      store.event(null, "review_eval", `score ${run.score}: caught ${run.caught}/${run.bad} bad, passed ${run.passed}/${run.clean} clean (rules ${run.rules})`);
      if (!options.quiet) {
        const changed = before && before.rules !== run.rules;
        const trend = before ? ` (was ${before.score.toFixed(2)}${changed ? " with the previous rules" : ""})` : "";
        const worse = changed && before && run.score < before.score;
        await this.deps.notify([
          `🧪 Review eval: the reviewer blocked **${run.caught}/${run.bad}** bad merges and let **${run.passed}/${run.clean}** clean ones through: score ${run.score.toFixed(2)}${trend}.`,
          ...(worse ? ["The reviewer's rules changed since the last run and the score dropped: the change to them is worth undoing."] : []),
          ...results.filter(r => r.got !== r.expect).slice(0, 5).map(r => `- ${r.id}: expected ${r.expect}, got ${r.got} (${r.detail.slice(0, 160)})`),
        ].join("\n")).catch(() => undefined);
      }
      return run;
    } finally {
      this.running = false;
    }
  }

  /** Replays the reviewer on one case: its PR's head, checked out in the runner's clone. */
  private async replay(c: EvalCase): Promise<CaseResult> {
    const repo = this.deps.repo(c.owner, c.repo);
    const name = `review-eval-${c.pr}`;
    try {
      const sha = await repo.fetchPull(c.pr);
      const dir = await repo.checkoutAt(sha, name);
      const guide = repo.show ? await repo.show(sha, "REVIEW.md").catch(() => null) : null;
      const review = await this.deps.builder.review({
        cwd: dir, task: c.task, diff: c.diff, guide: guide ?? undefined,
        checks: "(The eval doesn't run the repository's checks: judge the change from the code and the diff.)",
      });
      const policy = policyFor(this.deps.config, `${c.owner}/${c.repo}`);
      const blocked = reviewShortfalls(review, policy).length > 0 || (review.blockers ?? []).length > 0;
      return {
        id: c.id, expect: c.expect, got: blocked ? "block" : "approve", confidence: review.confidence,
        detail: `${review.verdict} ${review.confidence.toFixed(2)} ${review.risk}: ${review.concerns[0] ?? review.summary}`,
      };
    } catch (error) {
      return { id: c.id, expect: c.expect, got: "error", confidence: null, detail: (error as Error).message };
    } finally {
      await repo.removeWorkspace(name).catch(() => undefined);
    }
  }
}
