import { randomUUID } from "node:crypto";
import { policyFor, type RunnerConfig, type TrainChecksConfig } from "./config.js";
import type { CheckReport } from "./policy.js";
import { tail } from "./proc.js";

/**
 * The train gate (docs/runner.md "Train checks"): the i18n train and the Play train merge their own PRs once GitHub
 * CI is green, and an app's required CI may not build the code those PRs change (Health.md's CI never builds the
 * Android app, so a translation or changelog line that broke its unit tests merged and failed the Play release).
 * A repository's `trainChecks` names the paths that need more and the commands that check them; when a train PR
 * touches one of those paths, the commands run on the PR's head the way the repository's builds run their checks
 * (a cloud repository's on a Mac through the relay, a local one's in the check sandbox here), and the train merges
 * only once they pass.
 *
 * Runs start as soon as a train first asks, beside its CI, one at a time across the runner, and are kept in a shared
 * cursor per commit so a restart or a new leader picks the result (or an orphaned run) up. Every run logs
 * `train_checks` events with when it started and finished and how long it took.
 */

export type GateState = "none" | "running" | "pass" | "fail";

export interface GateResult {
  state: GateState;
  /** Seconds the checks took, once they finished. */
  seconds?: number;
  /** The failing command and the end of its output. */
  summary?: string;
}

/** What a train asks the gate about: its PR, at the head it will merge. */
export interface GatePr { number: number; sha: string; branch: string }

export interface TrainGateApi {
  /** "none" when the PR needs no train checks; otherwise starts them (once per commit) and says where they are. */
  check(owner: string, repo: string, pr: GatePr, train: string): Promise<GateResult>;
}

interface GateRecord {
  state: "queued" | "running" | "pass" | "fail" | "retry";
  sha: string;
  pr: number;
  train: string;
  /** The process that ran it (for reading the cursor; orphans are found by this process's own runs). */
  instance: string;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  seconds?: number;
  summary?: string;
  /** After a failure that wasn't the checks' (no Mac, the sandbox): when to try again. */
  retryAt?: string;
  attempts: number;
}

export interface TrainGateDeps {
  config: RunnerConfig;
  store: {
    cursor(key: string): string | null;
    setCursor(key: string, value: string): void;
    event(jobId: string | null, kind: string, detail: string | null): void;
  };
  github: { pullFiles(owner: string, repo: string, number: number): Promise<string[]> };
  /** Runs `commands` on `sha` (the head of `branch`) as the repository's build checks run. */
  run(owner: string, repo: string, at: { sha: string; branch: string }, commands: string[], timeoutMs: number): Promise<CheckReport>;
  /** Whether a run may start now (this Mac's load governor, for repositories that check here). Default: yes. */
  canStart?(owner: string, repo: string): boolean;
  now?: () => Date;
}

const DEFAULT_TIMEOUT_MINUTES = 45;
/** A failure that wasn't the checks' is tried again after this, this many times. */
const RETRY_MS = 15 * 60_000;
const MAX_ATTEMPTS = 3;
/** Output that says the checks never ran (no Mac took the task, the sandbox failed): not a test failure. */
const INFRA = /no connected Mac|the relay check didn't report|^relay: |sandbox (?:isn't|is not) (?:up|running)|couldn't (?:start|create) the (?:build )?sandbox/im;

/** Whether a file is under one of the paths (prefixes; a path ending in "/" is a folder). */
export function touchesPaths(files: string[], paths: string[]): boolean {
  return files.some(file => paths.some(p => file === p || file.startsWith(p.endsWith("/") ? p : `${p}/`)));
}

export class TrainGate implements TrainGateApi {
  private readonly instance = randomUUID();
  private readonly active = new Set<string>();
  /** Heads already found to need no checks, so a train's every look doesn't ask GitHub again. */
  private readonly clear = new Set<string>();
  private queue: Promise<void> = Promise.resolve();

  constructor(private deps: TrainGateDeps) {}

  private now(): Date { return this.deps.now?.() ?? new Date(); }

  private key(owner: string, repo: string, sha: string): string {
    return `train-checks:${owner}/${repo}:${sha}`.toLowerCase();
  }

  private record(owner: string, repo: string, sha: string): GateRecord | null {
    return JSON.parse(this.deps.store.cursor(this.key(owner, repo, sha)) ?? "null") as GateRecord | null;
  }

  private save(owner: string, repo: string, record: GateRecord): void {
    this.deps.store.setCursor(this.key(owner, repo, record.sha), JSON.stringify(record));
  }

  config(owner: string, repo: string): TrainChecksConfig | null {
    const checks = policyFor(this.deps.config, `${owner}/${repo}`).trainChecks;
    return checks?.commands.length ? checks : null;
  }

  async check(owner: string, repo: string, pr: GatePr, train: string): Promise<GateResult> {
    const checks = this.config(owner, repo);
    if (!checks) return { state: "none" };
    const key = this.key(owner, repo, pr.sha);
    if (this.clear.has(key)) return { state: "none" };
    let record = this.record(owner, repo, pr.sha);
    if (!record) {
      // Only PRs that touch the checked paths pay for the checks.
      const files = await this.deps.github.pullFiles(owner, repo, pr.number);
      if (!touchesPaths(files, checks.paths)) {
        this.clear.add(key);
        return { state: "none" };
      }
    }
    if (record?.state === "pass" || record?.state === "fail") return { state: record.state, seconds: record.seconds, summary: record.summary };
    // Queued or running with no run in this process: a restart or a new leader left it behind.
    const orphaned = record && (record.state === "queued" || record.state === "running") && !this.active.has(key);
    const due = record?.state === "retry" && Date.parse(record.retryAt ?? "") <= this.now().getTime();
    if (!record || orphaned || due) {
      record = { state: "queued", sha: pr.sha, pr: pr.number, train, instance: this.instance, queuedAt: this.now().toISOString(), attempts: record?.attempts ?? 0 };
      this.save(owner, repo, record);
      this.active.add(key);
      // One run at a time across the runner: each holds a Mac (or this one) for minutes.
      this.queue = this.queue.then(() => this.run(owner, repo, pr, checks, record!)).catch(error => console.warn(`[train-checks] ${owner}/${repo}: ${(error as Error).message}`))
        .finally(() => this.active.delete(key));
    }
    return { state: "running" };
  }

  /**
   * Runs a repository's train checks on a commit now, outside any train, and times it (`runner train-checks`): for
   * measuring them, or trying a change to the commands. Nothing is recorded.
   */
  async runNow(owner: string, repo: string, at: { sha: string; branch: string }): Promise<{ report: CheckReport; seconds: number } | null> {
    const checks = this.config(owner, repo);
    if (!checks) return null;
    const started = Date.now();
    const report = await this.deps.run(owner, repo, at, checks.commands, (checks.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES) * 60_000);
    return { report, seconds: Math.round((Date.now() - started) / 1000) };
  }

  private async run(owner: string, repo: string, pr: GatePr, checks: TrainChecksConfig, queued: GateRecord): Promise<void> {
    const name = `${owner}/${repo}`;
    while (this.deps.canStart && !this.deps.canStart(owner, repo)) await new Promise(resolve => setTimeout(resolve, 60_000));
    const started = this.now();
    const record: GateRecord = { ...queued, state: "running", startedAt: started.toISOString(), attempts: queued.attempts + 1 };
    this.save(owner, repo, record);
    const waited = Math.round((started.getTime() - Date.parse(queued.queuedAt)) / 1000);
    this.deps.store.event(null, "train_checks", `${name}#${pr.number} ${queued.train} started at ${pr.sha.slice(0, 12)} (${checks.commands.length} command(s), queued ${waited}s)`);
    console.log(`[train-checks] ${name}#${pr.number}: started at ${pr.sha.slice(0, 12)}`);
    let report: CheckReport;
    try {
      report = await this.deps.run(owner, repo, { sha: pr.sha, branch: pr.branch }, checks.commands, (checks.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES) * 60_000);
    } catch (error) {
      report = { configured: true, passed: false, results: [{ command: "prepare the checkout", ok: false, output: `relay: ${(error as Error).message}` }] };
    }
    const finished = this.now();
    const seconds = Math.round((finished.getTime() - started.getTime()) / 1000);
    const failed = report.results.find(r => !r.ok);
    const infra = Boolean(failed && INFRA.test(failed.output));
    const summary = failed ? `\`${failed.command}\`\n\n\`\`\`\n${tail(failed.output, 3000)}\n\`\`\`` : undefined;
    const state = report.passed ? "pass" : infra && record.attempts < MAX_ATTEMPTS ? "retry" : "fail";
    this.save(owner, repo, {
      ...record, state, finishedAt: finished.toISOString(), seconds, summary,
      ...(state === "retry" ? { retryAt: new Date(finished.getTime() + RETRY_MS).toISOString() } : {}),
    });
    const outcome = state === "pass" ? "passed" : state === "retry" ? "couldn't run (retrying)" : "failed";
    this.deps.store.event(null, "train_checks",
      `${name}#${pr.number} ${queued.train} ${outcome} in ${seconds}s at ${pr.sha.slice(0, 12)} (started ${record.startedAt}, finished ${finished.toISOString()})` +
      (failed ? `: ${failed.command}` : ""));
    console.log(`[train-checks] ${name}#${pr.number}: ${outcome} in ${seconds}s`);
  }
}
