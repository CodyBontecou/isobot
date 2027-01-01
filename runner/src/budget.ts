import { AsyncLocalStorage } from "node:async_hooks";
import type { Duty } from "./duties.js";
import type { Severity } from "./severity.js";
import type { Store } from "./store.js";

/**
 * The Claude token budget (docs/runner.md#token-budget).
 *
 * isobot shares the owner's Claude subscription, whose weekly limit resets at a fixed time. Without a budget, low
 * work (translations, posts, backlog) spends the week as fast as it arrives and a crash fix found on day six waits for
 * the reset. So the runner:
 *  1. records what every Claude call costs (Budget.record, from `claude -p` JSON) with the job, duty and severity
 *     it was for, as `usage` events that the shared history carries to every runner;
 *  2. reads where the week stands from Anthropic's rate-limit headers (probeLimits: a one-token request);
 *  3. forecasts, from the last few weeks, what each severity will spend before the reset (planBudget);
 *  4. holds back what higher severities and the owner will need: a job or duty starts only if what's left after
 *     those reserves covers its typical cost. Critical work and the owner's own requests are never held;
 *  5. near the reset, with more left than the forecast needs, opens everything and adds a content slot (surplus),
 *     since what's unused at the reset is lost.
 * Without a fresh reading or enough history it holds nothing back (today's behaviour), and the usage-limit pause
 * (errors.ts UsageLimitError) stays the backstop.
 */

/** What a call is spent on: a severity, or the owner's own requests (chat, board, Prompt Tree, Scrawl). */
export type BudgetClass = Severity | "owner";
export const BUDGET_CLASSES: BudgetClass[] = ["owner", "critical", "high", "medium", "low"];
const HELD_ORDER: Severity[] = ["critical", "high", "medium", "low"];

// ---- attribution ---------------------------------------------------------------------------------------------

/** Who a model call is for. Set around a job's build and each duty's run; nested scopes add to the outer one. */
export interface UsageScope {
  jobId?: string;
  repo?: string;
  duty?: string;
  severity?: BudgetClass;
}

const scopes = new AsyncLocalStorage<UsageScope>();

export function withUsage<T>(scope: UsageScope, fn: () => T): T {
  return scopes.run({ ...scopes.getStore(), ...scope }, fn);
}

export function usageScope(): UsageScope {
  return scopes.getStore() ?? {};
}

/**
 * The budget class of each duty's own model calls. Duties that start no model calls are high, so they're never held.
 * Jobs a duty files (content posts, crash fixes) are queued jobs with their own severity.
 */
export const DUTY_CLASS: Record<Duty, BudgetClass> = {
  triage: "high", chat: "owner", board: "owner", trains: "high", production: "high", "play-train": "high",
  content: "low", aso: "medium", scrawl: "owner", handoff: "owner", analytics: "high", crashes: "high",
  security: "high", "site-audit": "low", i18n: "low", "job-review": "low", outcomes: "medium", artifacts: "owner",
  "play-rollout": "high", "search-console": "high", betas: "low", pricing: "medium", "pr-sweep": "high",
  "auto-retry": "high", tree: "owner", experiments: "low", "apple-ads": "medium", "pr-pursuit": "high", "issue-sweep": "low",
  parity: "low", "failure-review": "low", growth: "medium", reporters: "high", "e2e-nightly": "high", "app-scan": "high",
};

// ---- one call's usage ----------------------------------------------------------------------------------------

export interface CallUsage {
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** What the call would cost at API prices: the common unit for calls on different models. */
  costUsd: number;
}

/** The `usage` fields of `claude -p --output-format json`, as far as this reads them. */
export interface CliUsageFields {
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  modelUsage?: Record<string, { costUSD?: number }>;
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** A call's usage from its result, or null when it reported none. The model is the one that cost most. */
export function callUsage(result: CliUsageFields): CallUsage | null {
  const u = result.usage;
  if (!u && result.total_cost_usd === undefined) return null;
  const models = Object.entries(result.modelUsage ?? {}).sort((a, b) => num(b[1]?.costUSD) - num(a[1]?.costUSD));
  return {
    model: models[0]?.[0] ?? null,
    inputTokens: num(u?.input_tokens), outputTokens: num(u?.output_tokens),
    cacheReadTokens: num(u?.cache_read_input_tokens), cacheWriteTokens: num(u?.cache_creation_input_tokens),
    costUsd: num(result.total_cost_usd),
  };
}

// ---- the week's limits ---------------------------------------------------------------------------------------

export interface Window {
  /** 0-1, or null when Anthropic didn't say (it may leave it out while use is low). */
  utilization: number | null;
  resetAt: string | null;
  /** allowed, allowed_warning or rejected. */
  status: string | null;
}

export interface Limits {
  at: string;
  weekly: Window;
  fiveHour: Window;
  /** The overall status: allowed, allowed_warning or rejected. */
  status: string | null;
}

/** The plan limits from a response's `anthropic-ratelimit-unified-*` headers. */
export function parseLimitHeaders(get: (name: string) => string | null, now = new Date()): Limits {
  const h = (name: string) => get(`anthropic-ratelimit-unified-${name}`);
  const window = (prefix: string): Window => {
    const utilization = h(`${prefix}-utilization`);
    const reset = Number(h(`${prefix}-reset`));
    return {
      utilization: utilization !== null && Number.isFinite(Number(utilization)) ? Number(utilization) : null,
      resetAt: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : null,
      status: h(`${prefix}-status`),
    };
  };
  const weekly = window("7d");
  // The representative reset is the weekly one when the week is what binds.
  if (!weekly.resetAt && h("representative-claim") === "seven_day") {
    const reset = Number(h("reset"));
    if (Number.isFinite(reset) && reset > 0) weekly.resetAt = new Date(reset * 1000).toISOString();
  }
  return { at: now.toISOString(), weekly, fiveHour: window("5h"), status: h("status") };
}

export const PROBE_MODEL = "claude-haiku-5-5";

/**
 * Reads the plan's limits: one request for a single token on the smallest model, with the subscription's OAuth
 * token, for its rate-limit headers. (The usage endpoint Claude Code's /usage reads needs a login scope that a
 * `claude setup-token` token doesn't have.) Throws when the request fails other than for the limit itself.
 */
export async function probeLimits(token: string, options: { model?: string; fetchImpl?: typeof fetch; now?: () => Date } = {}): Promise<Limits> {
  const response = await (options.fetchImpl ?? fetch)("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: {
      authorization: `Bearer ${token}`,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "oauth-2025-04-20",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: options.model ?? PROBE_MODEL, max_tokens: 1,
      system: "You are Claude Code, Anthropic's official CLI for Claude.",
      messages: [{ role: "user", content: "." }],
    }),
  });
  // A 429 at the limit still carries the headers, and is exactly what the budget wants to know.
  if (!response.ok && response.status !== 429) throw new Error(`limits probe: HTTP ${response.status}`);
  await response.body?.cancel().catch(() => undefined);
  return parseLimitHeaders(name => response.headers.get(name), options.now?.() ?? new Date());
}

// ---- the plan ------------------------------------------------------------------------------------------------

export interface BudgetSettings {
  /** The owner's own share of a week (0-1): kept free in proportion to the time left. */
  ownerShare: number;
  /** Always kept free for critical work (0-1 of the week). */
  criticalFloor: number;
  /** Hours before the reset in which unneeded budget is released (surplus). */
  surplusHours: number;
  /** How much must be left over the forecast (0-1 of the week) to call it surplus. */
  surplusMargin: number;
  /** History the forecast learns from. */
  lookbackDays: number;
  /** Minutes between limit readings. */
  probeMinutes: number;
}

export const BUDGET_DEFAULTS: BudgetSettings = {
  ownerShare: 0.2, criticalFloor: 0.05, surplusHours: 24, surplusMargin: 0.05, lookbackDays: 28, probeMinutes: 15,
};

/** A reading older than this holds nothing back. */
export const STALE_MS = 90 * 60_000;
/** Tracked spend this week before its ratio to the week's % is trusted. */
const MIN_RATIO_USD = 5;
/** History the forecast needs before it reserves anything. */
const MIN_HISTORY_HOURS = 12;
const WEEK_MS = 7 * 24 * 3600_000;

/** One recorded call, for the forecast. */
export interface SpendSample {
  at: string;
  costUsd: number;
  cls: BudgetClass;
  jobId?: string;
}

export interface BudgetPlan {
  /** off: no reading, nothing held. open: nothing needs holding. reserving: some severities held. surplus: near the reset, everything open. */
  mode: "off" | "open" | "reserving" | "surplus";
  why: string;
  at: string;
  open: Record<Severity, boolean>;
  /** One more content slot than configured (surplus). */
  extraContentSlot: boolean;
  utilization?: number;
  resetAt?: string;
  hoursLeft?: number;
  /** What isobot may still use before the reset, after the owner's share (0-1 of the week). */
  available?: number;
  /** The week's fraction one dollar of tracked use moves. */
  ratio?: number;
  /** Expected use before the reset, per class (0-1 of the week). */
  demand?: Record<BudgetClass, number>;
  /** A typical job's use, per severity (0-1 of the week). */
  jobCost?: Record<Severity, number>;
  /** What's held back for higher classes when a severity starts (0-1 of the week). */
  reserve?: Record<Severity, number>;
}

const allOpen = (): Record<Severity, boolean> => ({ critical: true, high: true, medium: true, low: true });
const pct = (fraction: number) => `${Math.round(fraction * 1000) / 10}%`;
const zeroes = <K extends string>(keys: K[]): Record<K, number> => Object.fromEntries(keys.map(k => [k, 0])) as Record<K, number>;

export function planBudget(input: { limits: Limits | null; spend: SpendSample[]; lastRatio?: number | null; settings?: Partial<BudgetSettings>; now?: Date }): BudgetPlan {
  const s = { ...BUDGET_DEFAULTS, ...input.settings };
  const now = input.now ?? new Date();
  const at = now.toISOString();
  const off = (why: string): BudgetPlan => ({ mode: "off", why, at, open: allOpen(), extraContentSlot: false });
  const { limits } = input;
  if (!limits) return off("no reading of the plan's limits yet");
  if (now.getTime() - Date.parse(limits.at) > STALE_MS) return off(`the last reading of the plan's limits is from ${limits.at}`);
  const u = limits.weekly.utilization;
  const resetMs = limits.weekly.resetAt ? Date.parse(limits.weekly.resetAt) : NaN;
  if (u === null || !Number.isFinite(resetMs)) {
    return { ...off("the week is under Anthropic's first usage warning (no figure given)"), mode: "open" };
  }
  // A week that has already reset: the figure is last week's, and the next reading is due.
  if (resetMs <= now.getTime()) return off(`the last reading's week reset at ${limits.weekly.resetAt}; waiting for a new one`);
  const hoursLeft = (resetMs - now.getTime()) / 3600_000;
  const base = { at, utilization: u, resetAt: limits.weekly.resetAt!, hoursLeft };
  // The owner's past use is already in `u`; what they'll still want is their share of the time left.
  const available = 1 - u - s.ownerShare * Math.min(1, hoursLeft / 168);
  const when = `resets in ${Math.round(hoursLeft)}h`;

  // What a dollar of tracked use is worth in this week's %. Owner use in `u` makes it high, which errs on holding back.
  const weekStart = resetMs - WEEK_MS;
  const weekUsd = input.spend.filter(x => Date.parse(x.at) >= weekStart).reduce((sum, x) => sum + x.costUsd, 0);
  const ratio = weekUsd >= MIN_RATIO_USD && u > 0 ? u / weekUsd : input.lastRatio ?? null;

  const since = now.getTime() - s.lookbackDays * 24 * 3600_000;
  const recent = input.spend.filter(x => Date.parse(x.at) >= since);
  const first = recent.reduce((min, x) => Math.min(min, Date.parse(x.at)), Infinity);
  const spanHours = (now.getTime() - first) / 3600_000;
  if (!ratio || !(spanHours >= MIN_HISTORY_HOURS)) {
    return { ...base, mode: "open", open: allOpen(), extraContentSlot: false, available,
      why: `${pct(u)} of the week used, ${when}; still learning what work costs, so nothing is held back` };
  }

  const demand = zeroes(BUDGET_CLASSES);
  const usdBy = zeroes(BUDGET_CLASSES);
  const jobs: Record<Severity, Set<string>> = { critical: new Set(), high: new Set(), medium: new Set(), low: new Set() };
  const jobUsd = zeroes(HELD_ORDER);
  for (const x of recent) {
    usdBy[x.cls] += x.costUsd;
    if (x.jobId && x.cls !== "owner") { jobs[x.cls].add(x.jobId); jobUsd[x.cls] += x.costUsd; }
  }
  for (const cls of BUDGET_CLASSES) demand[cls] = (usdBy[cls] / spanHours) * hoursLeft * ratio;
  const jobCost = zeroes(HELD_ORDER);
  const allJobs = HELD_ORDER.reduce((n, sev) => n + jobs[sev].size, 0);
  const typical = allJobs ? HELD_ORDER.reduce((sum, sev) => sum + jobUsd[sev], 0) / allJobs : 0;
  for (const sev of HELD_ORDER) jobCost[sev] = (jobs[sev].size ? jobUsd[sev] / jobs[sev].size : typical) * ratio;

  const reserve = zeroes(HELD_ORDER);
  let above = s.criticalFloor + demand.owner + demand.critical;
  for (const sev of HELD_ORDER.slice(1)) {
    reserve[sev] = above;
    above += demand[sev];
  }
  const totalNeed = above;
  const detail = { ...base, available, ratio, demand, jobCost, reserve };

  if (hoursLeft <= s.surplusHours && available - totalNeed >= s.surplusMargin) {
    return { ...detail, mode: "surplus", open: allOpen(), extraContentSlot: true,
      why: `${pct(u)} of the week used, ${when}: ${pct(available - totalNeed)} more than the forecast needs, so everything runs` };
  }
  const open = allOpen();
  for (const sev of HELD_ORDER.slice(1)) open[sev] = available - reserve[sev] >= jobCost[sev];
  const held = HELD_ORDER.filter(sev => !open[sev]);
  if (!held.length) {
    return { ...detail, mode: "open", open, extraContentSlot: false,
      why: `${pct(u)} of the week used, ${when}: ${pct(available)} left for isobot covers the forecast` };
  }
  return { ...detail, mode: "reserving", open, extraContentSlot: false,
    why: `${pct(u)} of the week used, ${when}: ${pct(Math.max(0, available))} left for isobot; holding ${held.join(", ")} work for what's more urgent` };
}

// ---- the runner's side ---------------------------------------------------------------------------------------

const LIMITS_KEY = "budget:limits";
const RATIO_KEY = "budget:ratio";
const PLAN_MS = 60_000;

export interface BudgetOptions {
  store: Store;
  settings?: Partial<BudgetSettings>;
  /** The subscription's OAuth token; without one the plan's limits can't be read and nothing is held. */
  token?: string;
  model?: string;
  duties?: Partial<Record<string, BudgetClass>>;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  log?: (line: string) => void;
}

export class Budget {
  private cached: BudgetPlan | null = null;
  private lastProbe = 0;
  private lastError: string | null = null;
  readonly settings: BudgetSettings;

  constructor(private o: BudgetOptions) {
    this.settings = { ...BUDGET_DEFAULTS, ...o.settings };
  }

  private now(): Date { return this.o.now?.() ?? new Date(); }

  /** Reads the plan's limits when due. Never throws. */
  async refresh(force = false): Promise<void> {
    const now = this.now().getTime();
    if (!this.o.token) return;
    if (!force && now - this.lastProbe < this.settings.probeMinutes * 60_000) return;
    this.lastProbe = now;
    try {
      const limits = await probeLimits(this.o.token, { model: this.o.model, fetchImpl: this.o.fetchImpl, now: () => this.now() });
      this.o.store.setCursor(LIMITS_KEY, JSON.stringify(limits));
      this.cached = null;
      const plan = this.plan();
      if (plan.ratio) this.o.store.setCursor(RATIO_KEY, String(plan.ratio));
      if (this.lastError) this.log("reading limits again");
      this.lastError = null;
    } catch (error) {
      const message = (error as Error).message;
      if (message !== this.lastError) this.log(`couldn't read the plan's limits: ${message}`);
      this.lastError = message;
    }
  }

  limits(): Limits | null {
    const raw = this.o.store.cursor(LIMITS_KEY);
    try { return raw ? JSON.parse(raw) as Limits : null; } catch { return null; }
  }

  /** The current plan, recomputed at most once a minute. */
  plan(): BudgetPlan {
    const now = this.now();
    if (this.cached && now.getTime() - Date.parse(this.cached.at) < PLAN_MS) return this.cached;
    if (!this.o.token && !this.limits()) {
      this.cached = { mode: "off", why: "no CLAUDE_CODE_OAUTH_TOKEN to read the plan's limits with", at: now.toISOString(), open: allOpen(), extraContentSlot: false };
      return this.cached;
    }
    const since = new Date(now.getTime() - Math.max(this.settings.lookbackDays * 24 * 3600_000, WEEK_MS)).toISOString();
    const spend: SpendSample[] = [];
    for (const e of this.o.store.eventsOfKind(["usage"], since, 200_000)) {
      const d = e.data as { type?: string; costUsd?: number; severity?: string; jobId?: string } | null;
      if (d?.type !== "usage" || !d.costUsd) continue;
      const cls = (BUDGET_CLASSES as string[]).includes(d.severity ?? "") ? d.severity as BudgetClass : "medium";
      spend.push({ at: e.at, costUsd: d.costUsd, cls, ...(d.jobId ? { jobId: d.jobId } : {}) });
    }
    const lastRatio = Number(this.o.store.cursor(RATIO_KEY)) || null;
    this.cached = planBudget({ limits: this.limits(), spend, lastRatio, settings: this.settings, now });
    return this.cached;
  }

  /** Whether work of this class may start now. The owner's requests and critical work always may. */
  allows(cls: BudgetClass | null | undefined): boolean {
    if (cls === "owner" || cls === "critical") return true;
    return this.plan().open[cls ?? "medium"];
  }

  /** The budget class of a duty's own model calls. */
  dutyClass(duty: Duty): BudgetClass {
    return this.o.duties?.[duty] ?? DUTY_CLASS[duty];
  }

  /** Whether a duty's run may start now. */
  allowsDuty(duty: Duty): boolean {
    return this.allows(this.dutyClass(duty));
  }

  /** Notes one model call's usage, with the job, duty and severity it ran for (the current UsageScope). */
  record(call: string, usage: CallUsage): void {
    const scope = usageScope();
    const severity = scope.severity ?? (scope.duty && scope.duty in DUTY_CLASS ? this.dutyClass(scope.duty as Duty) : undefined);
    try {
      this.o.store.event(null, "usage", null, {
        type: "usage", v: 1, call, engine: "claude", model: usage.model,
        inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens, costUsd: usage.costUsd,
        ...(scope.jobId ? { jobId: scope.jobId } : {}), ...(scope.repo ? { repo: scope.repo } : {}),
        ...(scope.duty ? { duty: scope.duty } : {}), ...(severity ? { severity } : {}),
      });
    } catch (error) {
      this.log(`couldn't record usage: ${(error as Error).message}`);
    }
  }

  private log(line: string): void {
    (this.o.log ?? (text => console.log(`[budget] ${text}`)))(line);
  }
}

/** One line for status, the queue view and the chat. */
export function describePlan(plan: BudgetPlan): string {
  const icon = { off: "○", open: "●", reserving: "◐", surplus: "◆" }[plan.mode];
  return `${icon} token budget ${plan.mode}: ${plan.why}`;
}

/** The `runner budget` report. */
export function budgetReport(plan: BudgetPlan, settings: BudgetSettings): string[] {
  const lines = [describePlan(plan)];
  if (plan.utilization !== undefined && plan.resetAt) {
    lines.push(`  week: ${pct(plan.utilization)} used, resets ${plan.resetAt} (${Math.round(plan.hoursLeft ?? 0)}h)`);
    lines.push(`  left for isobot: ${pct(plan.available ?? 0)} after your ${pct(settings.ownerShare)} share of the time left`);
  }
  if (plan.ratio) lines.push(`  $1 of tracked use ≈ ${pct(plan.ratio)} of the week`);
  if (plan.demand) {
    lines.push("  forecast to the reset, by class:");
    for (const cls of BUDGET_CLASSES) lines.push(`    ${cls.padEnd(8)} ${pct(plan.demand[cls]).padStart(6)}`);
  }
  if (plan.jobCost && plan.reserve) {
    lines.push("  severity  open  typical job  held back for higher");
    for (const sev of HELD_ORDER) {
      lines.push(`    ${sev.padEnd(8)} ${(plan.open[sev] ? "yes" : "no").padEnd(5)} ${pct(plan.jobCost[sev]).padStart(11)}  ${sev === "critical" ? "—" : pct(plan.reserve[sev])}`);
    }
  }
  if (plan.extraContentSlot) lines.push("  surplus: one more content build at a time");
  return lines;
}
