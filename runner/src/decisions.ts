import { homedir } from "node:os";
import type { SeverityInput, TriageDecision, TriageItem } from "./builder.js";
import { redact } from "./chatTools.js";
import { DecisionError, topOf, type Answer, type Decider, type Decision, type Question } from "./jev.js";
import { isSeverity, type Severity } from "./severity.js";
import type { DecisionRow, HistoryJob, JobState, Store } from "./store.js";

/**
 * A decision model (TypeSafe's Jev via OpenRouter, jev.ts) in three places, all off without OPENROUTER_API_KEY:
 *
 * - Severity (live): Jev scores an issue's severity first; its answer is used when it is confident enough
 *   (SEVERITY_MIN_CONFIDENCE), otherwise the existing Haiku call decides as before. Rows: kind "severity".
 * - Triage (shadow): Jev answers per inbound item whether it is actionable, its kind, scope and repository. Nothing
 *   reads those answers; Claude's own decision is stored beside them. Rows: kind "triage".
 * - Auto-retry (shadow): Jev guesses how a retry will go. The retry happens regardless; the job's later state is
 *   the outcome. Rows: kind "retry".
 *
 * `runner decisions` compares them (decisionReport). Every call is bounded (10 s, JEV_CONCURRENCY at a time), and a
 * failure is logged, stored as the row's error and otherwise ignored: no existing flow waits on a shadow call or
 * fails because of one. Only text the matching Claude call already gets is sent (never authors, emails, ids or
 * secrets), with token shapes redacted.
 */

/** Jev's severity is used when its confidence is at least this; below it, Haiku rates the issue as before. */
export const SEVERITY_MIN_CONFIDENCE = 0.6;
/** Jev calls in flight at once, per process (the API answers in well under a second). */
export const JEV_CONCURRENCY = 3;
/** Above this many repositories the triage repo question is skipped: a long list of bare names says little. */
const MAX_REPO_CHOICES = 40;
/** A triage item's actionable probability at or above this counts as "propose" in the report. */
const ACTIONABLE_AT = 0.5;

/** Ordered lowest to highest: a score's index is its level. Mirrors builder.ts SEVERITY_RULES. */
export const SEVERITY_LEVELS: Severity[] = ["low", "medium", "high", "critical"];

export const SEVERITY_QUESTION: Question = {
  type: "score",
  instructions: "How severe is this GitHub issue for the people who use a solo developer's shipped app, site or tool? Judge the impact on users, not how hard the fix is.",
  criteria: [
    "Low: polish, wording, small UI tweaks, new content or SEO pages, docs, tooling, refactors, or a new feature nobody is waiting on.",
    "Medium: a feature partly broken or confusing but with a workaround, a bug most users won't hit, or a notable UX problem.",
    "High: a core feature broken or wrong for many users, a crash on a common path, an App Store or Play rejection, or revenue at risk.",
    "Critical: data loss or corruption, a security or privacy exposure, purchases or sign-in broken, or the app crashing or unusable for many users.",
  ],
};

export const TRIAGE_QUESTIONS: Record<string, Question> = {
  actionable: {
    type: "noul",
    instructions: "This message asks for a concrete change to one of the developer's apps, sites or tools (a bug to fix, a feature to add or a chore to do), so it should become a work proposal.",
  },
  kind: {
    type: "choice",
    instructions: "If this message were turned into a work item, which kind would it be?",
    criteria: {
      bug: "It reports a bug: something in the product is broken, wrong or crashes.",
      feature: "It asks for a new feature or an improvement to how the product works.",
      chore: "It asks for maintenance with no new behaviour, such as docs, wording, content, dependencies, tooling or cleanup.",
    },
  },
  scope: {
    type: "choice",
    instructions: "If this message were turned into a work item, how big would the change be?",
    criteria: {
      small: "It is a small, contained change that one developer could make and ship in a single sitting without design decisions.",
      major: "It is a large or open-ended change that needs design decisions, touches several parts of the product, or needs the owner's judgement.",
    },
  },
};

export const RETRY_QUESTIONS: Record<string, Question> = {
  retry_outcome: {
    type: "choice",
    instructions: "An automated coding agent tried to resolve this GitHub issue and failed. Which describes the situation best?",
    criteria: {
      worth_retrying: "Retrying with a different approach is likely to succeed: the failure looks like a fixable code problem, a flaky step or a timeout.",
      needs_owner: "The work can't succeed without the owner: it needs a decision, missing information, access, or a change of scope.",
      already_resolved: "The issue is already resolved or needs no change, so another attempt would change nothing.",
      blocked_by_environment: "The failure comes from the build environment, such as a broken toolchain, a simulator or device problem, the network, rate limits or a third-party outage, and retrying won't help until that is repaired.",
    },
  },
};

export interface SeverityRating { severity: string; why: string; by: "jev" | "claude" }
export interface SeverityAsk { subject: string; repo: string; origin: string; title: string; body: string; labels: string[] }

/** Text for the model: token shapes redacted and the home folder shortened, as Discord gets it. */
function clean(text: string, max: number): string {
  return redact(text.slice(0, max)).replaceAll(homedir(), "~");
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Jev's level for a severity answer: the most probable level, and the confidence that gates it. */
export function severityFrom(answer: Answer | undefined): { level: Severity; p: number; confidence: number } | null {
  if (answer?.type !== "score") return null;
  const top = topOf(answer.probabilities);
  // Without probabilities, the weighted score rounded is all there is.
  const index = top ? Number(top.key) : Math.round(answer.score);
  const level = SEVERITY_LEVELS[index];
  if (!level) return null;
  const p = top?.p ?? 0;
  return { level, p, confidence: answer.confidence ?? p };
}

/**
 * Sources that are a user's own documents: the owner's Vox.md voice notes. Owner rule (2026-12-05): never send a
 * user's documents off their devices, so these are never sent to the decision model. Inbound feedback (emails,
 * GitHub issues, Discord messages, App Store reviews) is.
 */
export const PRIVATE_SOURCES: ReadonlySet<TriageItem["source"]> = new Set(["vox"]);

export class Decisions {
  private active = 0;
  private waiting: (() => void)[] = [];
  private pending = new Set<Promise<unknown>>();

  constructor(private store: Store, private decider: Decider, private log: (line: string) => void = line => console.warn(line)) {}

  /** Runs `work` when a slot is free, so a 60-item triage chunk never means 60 requests at once. */
  private async limit<T>(work: () => Promise<T>): Promise<T> {
    if (this.active >= JEV_CONCURRENCY) await new Promise<void>(resolve => this.waiting.push(resolve));
    this.active++;
    try {
      return await work();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }

  /** Asks and stores the answers (or the error). Never throws; returns null on failure. */
  private async ask(kind: "severity" | "triage" | "retry", subject: string, jobId: string | null, state: unknown, questions: Record<string, Question>,
    translate: (decision: Decision) => Decision = d => d): Promise<Decision | null> {
    try {
      const decision = translate(await this.limit(() => this.decider(state, questions)));
      this.store.recordDecision(kind, subject, { jobId, model: decision.model, answers: decision.answers, cost: decision.cost, latencyMs: decision.latencyMs });
      return decision;
    } catch (error) {
      const status = error instanceof DecisionError && error.status ? ` (HTTP ${error.status})` : "";
      this.log(`[jev] ${kind} ${subject}: ${message(error)}${status}`);
      try {
        this.store.recordDecision(kind, subject, { jobId, error: message(error) });
      } catch {
        // The store is the runner's problem, not this shadow's.
      }
      return null;
    }
  }

  /** Background work started by the shadows, so tests (and a one-shot CLI) can wait for it. */
  async settled(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  private track(work: Promise<unknown>): void {
    const tracked = work.catch(() => undefined).finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
  }

  /**
   * Severity for the queue and priority order (live). Jev first; at or above SEVERITY_MIN_CONFIDENCE its most probable
   * level is used, else `fallback` (the Haiku call) decides and its rating is stored beside Jev's for the report.
   * The most probable level, not the probability-weighted score rounded: a split between low and critical would
   * average to medium, a level Jev gave little weight.
   */
  async rateSeverity(input: SeverityAsk, fallback: () => Promise<{ severity: string; why: string }>): Promise<SeverityRating> {
    const state = {
      repository: input.repo, origin: input.origin, labels: input.labels,
      title: clean(input.title, 300), description: clean(input.body, 6_000),
    };
    const decision = await this.ask("severity", input.subject, input.subject, state, { severity: SEVERITY_QUESTION });
    const jev = severityFrom(decision?.answers.severity);
    if (jev && jev.confidence >= SEVERITY_MIN_CONFIDENCE) {
      return { severity: jev.level, why: `Jev: ${jev.level} (p=${jev.p.toFixed(2)})`, by: "jev" };
    }
    const rated = await fallback();
    if (decision && isSeverity(rated.severity)) {
      try {
        this.store.recordDecisionBaseline("severity", input.subject, { severity: rated.severity, by: "claude" }, input.subject);
      } catch (error) {
        this.log(`[jev] severity ${input.subject}: ${message(error)}`);
      }
    }
    return { ...rated, by: "claude" };
  }

  /**
   * Triage shadow: asks about each item not asked about before, in the background, and returns at once. Repository
   * is asked only for items that came without one, among `repos`.
   */
  triageShadow(items: TriageItem[], repos: string[]): void {
    const choices = repos.length >= 2 && repos.length <= MAX_REPO_CHOICES ? repos : [];
    // Choice keys stay plain (r1, r2, …): repository names have slashes and dots.
    const keys = new Map(choices.map((repo, i) => [`r${i + 1}`, repo]));
    const repoQuestion: Question = {
      type: "choice",
      instructions: "Which of the developer's repositories is this message about?",
      criteria: Object.fromEntries([...keys].map(([key, repo]) => [key, `It is about the product in the repository ${repo}.`])),
    };
    const named = (decision: Decision): Decision => {
      const answer = decision.answers.repo;
      if (answer?.type !== "choice") return decision;
      const repo: Answer = {
        ...answer, choice: keys.get(answer.choice) ?? answer.choice,
        probabilities: Object.fromEntries(Object.entries(answer.probabilities).map(([key, p]) => [keys.get(key) ?? key, p])),
      };
      return { ...decision, answers: { ...decision.answers, repo } };
    };
    for (const item of items) {
      if (PRIVATE_SOURCES.has(item.source)) continue;
      let known: boolean;
      try {
        known = this.store.hasDecision("triage", item.id);
      } catch {
        continue;
      }
      if (known) continue;
      const state = {
        source: item.source, ...(item.repo ? { repository: item.repo } : {}),
        ...(item.rating !== undefined ? { app_store_stars: item.rating } : {}),
        message: clean(item.text, 8_000),
      };
      const questions = item.repo || !keys.size ? TRIAGE_QUESTIONS : { ...TRIAGE_QUESTIONS, repo: repoQuestion };
      this.track(this.ask("triage", item.id, null, state, questions, named));
    }
  }

  /**
   * Claude's triage decision for each item of a chunk, beside Jev's answers. An item with no decision was ignored.
   * The model's reason is kept too, ignored items included, so "why was this skipped?" has an answer.
   */
  recordTriage(items: TriageItem[], decisions: TriageDecision[]): void {
    for (const item of items) {
      const mine = decisions.filter(d => d.id === item.id);
      // A voice note may hold several proposals: the most confident one stands for the item.
      const proposed = mine.filter(d => d.action === "propose").sort((a, b) => b.confidence - a.confidence);
      const main = proposed[0] ?? mine[0];
      const baseline = {
        action: proposed.length ? "propose" : "ignore", proposals: proposed.length,
        ...(main ? { kind: main.kind, scope: main.scope, repo: item.repo ?? main.repo, confidence: main.confidence, reason: main.reason } : {}),
      };
      try {
        this.store.recordDecisionBaseline("triage", item.id, baseline);
      } catch (error) {
        this.log(`[jev] triage ${item.id}: ${message(error)}`);
      }
    }
  }

  /** Auto-retry shadow: what Jev expects of retry `attempt`, asked in the background. The retry goes ahead regardless. */
  retryShadow(job: { id: string; title: string; lastError: string | null }, attempt: number, buildSummary: string | null): void {
    const state = {
      issue_title: clean(job.title, 300),
      last_error: clean(job.lastError ?? "no error was recorded", 1_500),
      ...(buildSummary ? { last_build_summary: clean(buildSummary, 2_000) } : {}),
    };
    this.track(this.ask("retry", `${job.id}:${attempt}`, job.id, state, RETRY_QUESTIONS));
  }
}

/**
 * The severity rater the queue view and the priority order use: Jev first when it's on (Decisions.rateSeverity),
 * else, or when Jev isn't sure, the Claude call `claude` (builder.ts rateSeverity) exactly as before.
 */
export function severityRater(decisions: Decisions | null, claude: (input: SeverityInput) => Promise<{ severity: string; why: string }>) {
  return (issue: { title: string; body: string | null; labels: string[] }, origin: string, job: { id: string; owner: string; repo: string }): Promise<SeverityRating> => {
    const input: SeverityInput = { repo: `${job.owner}/${job.repo}`, origin, title: issue.title, body: issue.body ?? "", labels: issue.labels };
    if (!decisions) return claude(input).then(rated => ({ ...rated, by: "claude" as const }));
    return decisions.rateSeverity({ subject: job.id, ...input }, () => claude(input));
  };
}

/** The builder's latest summary of a job (implemented / revised / resumed events), for the retry shadow. */
export function lastBuildSummary(store: Pick<Store, "historyEvents">, jobId: string): string | null {
  const events = store.historyEvents(jobId, 50);
  return events.find(e => ["implemented", "revised", "resumed"].includes(e.kind) && e.detail)?.detail ?? null;
}

// ---- The report -------------------------------------------------------------------------------------------------

const LANDED: JobState[] = ["pr_open", "awaiting_ci", "merged", "released", "awaiting_ship", "shipped"];

/** What came of one automatic retry, from the job as every runner last saw it. */
export function retryOutcome(job: Pick<HistoryJob, "state"> | null, retriedAgain: boolean): string {
  if (!job) return "unknown";
  if (retriedAgain) return "failed again";
  if (LANDED.includes(job.state)) return "landed";
  if (job.state === "failed") return "failed again";
  if (job.state === "closed") return "closed";
  if (job.state === "stopped") return "stopped";
  return "in progress";
}

type Tally = Record<string, Record<string, number>>;
const bump = (tally: Tally, row: string, column: string) => {
  tally[row] ??= {};
  tally[row][column] = (tally[row][column] ?? 0) + 1;
};

interface Agreement { compared: number; agreed: number }
const agreement = (): Agreement => ({ compared: 0, agreed: 0 });
const count = (a: Agreement, same: boolean) => { a.compared++; if (same) a.agreed++; };

const answersOf = (row: DecisionRow) => (row.answers ?? {}) as Record<string, Answer>;
const choiceOf = (answer: Answer | undefined) => answer?.type === "choice" ? answer.choice : null;

export interface DecisionReport {
  since: string;
  usage: { calls: number; failed: number; costUsd: number; avgLatencyMs: number | null };
  severity: { asked: number; jevDecided: number; fellBack: number; failed: number; agreement: Agreement; table: Tally };
  triage: { asked: number; withClaude: number; actionable: Agreement; kind: Agreement; scope: Agreement; repo: Agreement;
    meanActionable: { propose: number | null; ignore: number | null } };
  retry: { asked: number; agreement: Agreement; table: Tally };
}

/**
 * Agreement between Jev and what isobot went by. Severity: Jev's most probable level against Haiku's, where Haiku
 * decided (rows Jev decided have nothing to compare). Triage: actionable (p ≥ 0.5) against Claude proposing; kind
 * and scope where Claude proposed; repository where Jev was asked. Retry: worth_retrying against the retry landing
 * a PR, once the job has settled.
 */
export function decisionReport(store: Pick<Store, "decisionRows" | "historyJob">, options: { sinceIso?: string; retriesOf?: (jobId: string) => number } = {}): DecisionReport {
  const since = options.sinceIso ?? "";
  const rows = (["severity", "triage", "retry"] as const).flatMap(kind => store.decisionRows(kind, since));
  const asked = rows.filter(row => row.answers !== null || row.error !== null);
  const latencies = asked.map(row => row.latencyMs).filter((ms): ms is number => typeof ms === "number");
  const usage = {
    calls: asked.length, failed: asked.filter(row => row.error && row.answers === null).length,
    costUsd: Number(asked.reduce((sum, row) => sum + (row.cost ?? 0), 0).toFixed(6)),
    avgLatencyMs: latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null,
  };

  const severity: DecisionReport["severity"] = { asked: 0, jevDecided: 0, fellBack: 0, failed: 0, agreement: agreement(), table: {} };
  for (const row of rows.filter(r => r.kind === "severity")) {
    if (row.answers === null) { if (row.error) severity.failed++; continue; }
    severity.asked++;
    const jev = severityFrom(answersOf(row).severity);
    const haiku = (row.baseline as { severity?: string } | null)?.severity;
    if (!haiku) {
      if (jev && jev.confidence >= SEVERITY_MIN_CONFIDENCE) severity.jevDecided++;
      continue;
    }
    severity.fellBack++;
    if (!jev) continue;
    count(severity.agreement, jev.level === haiku);
    bump(severity.table, `jev ${jev.level}`, `haiku ${haiku}`);
  }

  const triage: DecisionReport["triage"] = { asked: 0, withClaude: 0, actionable: agreement(), kind: agreement(), scope: agreement(), repo: agreement(),
    meanActionable: { propose: null, ignore: null } };
  const sums = { propose: [0, 0], ignore: [0, 0] };
  for (const row of rows.filter(r => r.kind === "triage")) {
    if (row.answers === null) continue;
    triage.asked++;
    const claude = row.baseline as { action?: "propose" | "ignore"; kind?: string; scope?: string; repo?: string | null } | null;
    if (!claude?.action) continue;
    triage.withClaude++;
    const answers = answersOf(row);
    if (answers.actionable?.type === "noul") {
      count(triage.actionable, (answers.actionable.noul >= ACTIONABLE_AT) === (claude.action === "propose"));
      sums[claude.action][0] += answers.actionable.noul;
      sums[claude.action][1]++;
    }
    if (claude.action !== "propose") continue;
    const kind = choiceOf(answers.kind), scope = choiceOf(answers.scope), repo = choiceOf(answers.repo);
    if (kind && claude.kind) count(triage.kind, kind === claude.kind);
    if (scope && claude.scope) count(triage.scope, scope === claude.scope);
    if (repo && claude.repo) count(triage.repo, repo.toLowerCase() === claude.repo.toLowerCase());
  }
  for (const action of ["propose", "ignore"] as const) {
    const [sum, n] = sums[action];
    triage.meanActionable[action] = n ? Number((sum / n).toFixed(2)) : null;
  }

  const retry: DecisionReport["retry"] = { asked: 0, agreement: agreement(), table: {} };
  for (const row of rows.filter(r => r.kind === "retry")) {
    const choice = choiceOf(answersOf(row).retry_outcome);
    if (!choice || !row.jobId) continue;
    retry.asked++;
    const attempt = Number(row.subject.split(":").pop());
    const retries = options.retriesOf?.(row.jobId) ?? attempt;
    const outcome = retryOutcome(store.historyJob(row.jobId), retries > attempt);
    bump(retry.table, choice, outcome);
    if (outcome === "landed" || outcome === "failed again" || outcome === "stopped") count(retry.agreement, (choice === "worth_retrying") === (outcome === "landed"));
  }
  return { since, usage, severity, triage, retry };
}

const pct = (a: Agreement) => a.compared ? `${Math.round(100 * a.agreed / a.compared)}% of ${a.compared}` : "nothing to compare yet";

function table(tally: Tally): string[] {
  return Object.entries(tally).sort(([a], [b]) => a.localeCompare(b))
    .map(([row, columns]) => `    ${row.padEnd(24)} ${Object.entries(columns).sort(([a], [b]) => a.localeCompare(b)).map(([c, n]) => `${c} ${n}`).join(" · ")}`);
}

export function formatDecisionReport(report: DecisionReport): string {
  const { usage, severity, triage, retry } = report;
  return [
    `Jev decisions${report.since ? ` since ${report.since.slice(0, 10)}` : ""}: ${usage.calls} calls, ${usage.failed} failed, $${usage.costUsd.toFixed(4)}` +
      `${usage.avgLatencyMs !== null ? `, ${usage.avgLatencyMs} ms on average` : ""}`,
    "",
    `Severity (live, threshold ${SEVERITY_MIN_CONFIDENCE}): ${severity.asked} answered, ${severity.jevDecided} decided by Jev, ${severity.fellBack} fell back to Haiku, ${severity.failed} failed`,
    `  Jev's top level = Haiku's, where Haiku decided: ${pct(severity.agreement)}`,
    ...table(severity.table),
    "",
    `Triage (shadow): ${triage.asked} items answered, ${triage.withClaude} with Claude's decision`,
    `  actionable (p ≥ ${ACTIONABLE_AT}) = Claude proposed: ${pct(triage.actionable)}` +
      ` (mean p: proposed ${triage.meanActionable.propose ?? "–"}, ignored ${triage.meanActionable.ignore ?? "–"})`,
    `  kind, where Claude proposed: ${pct(triage.kind)}`,
    `  scope, where Claude proposed: ${pct(triage.scope)}`,
    `  repository, where Jev was asked: ${pct(triage.repo)}`,
    "",
    `Auto-retry (shadow): ${retry.asked} retries answered`,
    `  worth_retrying = the retry landed a PR, once settled: ${pct(retry.agreement)}`,
    ...table(retry.table),
  ].join("\n");
}
