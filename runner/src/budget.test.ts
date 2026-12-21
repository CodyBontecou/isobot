import assert from "node:assert/strict";
import { test } from "node:test";
import { Budget, budgetReport, BUDGET_DEFAULTS, callUsage, parseLimitHeaders, planBudget, probeLimits, withUsage, type Limits, type SpendSample } from "./budget.js";
import { validateConfig } from "./config.js";
import { Pipeline } from "./pipeline.js";
import { Store, type Job } from "./store.js";
import { testConfig } from "./testing.js";

const NOW = new Date("2026-12-05T04:00:00Z");
const RESET = "2026-12-08T11:00:00.000Z"; // 79 h after NOW
const HOUR = 3600_000;

const limits = (utilization: number | null, fields: { at?: Date; resetAt?: string | null } = {}): Limits => ({
  at: (fields.at ?? NOW).toISOString(),
  weekly: { utilization, resetAt: fields.resetAt === undefined ? RESET : fields.resetAt, status: "allowed" },
  fiveHour: { utilization: null, resetAt: null, status: null },
  status: "allowed",
});

/** Two weeks of work: each day a $2 critical, $4 high, $6 medium and $8 low job. */
function history(now = NOW, days = 14): SpendSample[] {
  const spend: SpendSample[] = [];
  for (let d = 0; d < days; d++) {
    const at = new Date(now.getTime() - d * 24 * HOUR - HOUR).toISOString();
    spend.push({ at, costUsd: 2, cls: "critical", jobId: `c${d}` }, { at, costUsd: 4, cls: "high", jobId: `h${d}` },
      { at, costUsd: 6, cls: "medium", jobId: `m${d}` }, { at, costUsd: 8, cls: "low", jobId: `l${d}` });
  }
  return spend;
}

test("parseLimitHeaders reads the week's use and reset from Anthropic's unified rate-limit headers", () => {
  // As a setup-token request answered on 2026-12-05.
  const headers = new Headers({
    "anthropic-ratelimit-unified-status": "allowed_warning",
    "anthropic-ratelimit-unified-representative-claim": "seven_day",
    "anthropic-ratelimit-unified-reset": "1796727600",
    "anthropic-ratelimit-unified-7d-utilization": "0.78",
    "anthropic-ratelimit-unified-7d-reset": "1796727600",
    "anthropic-ratelimit-unified-7d-status": "allowed_warning",
  });
  const parsed = parseLimitHeaders(name => headers.get(name), NOW);
  assert.equal(parsed.weekly.utilization, 0.78);
  assert.equal(parsed.weekly.resetAt, "2026-12-08T11:00:00.000Z");
  assert.equal(parsed.weekly.status, "allowed_warning");
  assert.equal(parsed.fiveHour.utilization, null, "no five-hour figure given");
  assert.equal(parsed.status, "allowed_warning");

  const quiet = parseLimitHeaders(name => new Headers({ "anthropic-ratelimit-unified-status": "allowed" }).get(name), NOW);
  assert.equal(quiet.weekly.utilization, null, "under the first warning Anthropic may give no figure");
});

test("probeLimits asks for one token with the OAuth token and reads a 429's headers too", async () => {
  let sent: RequestInit | undefined;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    sent = init;
    return new Response("{}", { status: 429, headers: { "anthropic-ratelimit-unified-7d-utilization": "1", "anthropic-ratelimit-unified-7d-reset": "1796727600" } });
  }) as unknown as typeof fetch;
  const read = await probeLimits("tok", { fetchImpl, now: () => NOW });
  assert.equal(read.weekly.utilization, 1);
  assert.equal((sent!.headers as Record<string, string>).authorization, "Bearer tok");
  assert.equal(JSON.parse(String(sent!.body)).max_tokens, 1);
  await assert.rejects(probeLimits("tok", { fetchImpl: (async () => new Response("no", { status: 401 })) as unknown as typeof fetch }), /HTTP 401/);
});

test("callUsage reads tokens, cost and the costliest model from claude -p JSON", () => {
  const usage = callUsage({
    total_cost_usd: 1.25,
    usage: { input_tokens: 10, output_tokens: 2000, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 4000 },
    modelUsage: { "claude-haiku-5-5": { costUSD: 0.01 }, "claude-opus-5-5": { costUSD: 1.24 } },
  });
  assert.deepEqual(usage, { model: "claude-opus-5-5", inputTokens: 10, outputTokens: 2000, cacheReadTokens: 50_000, cacheWriteTokens: 4000, costUsd: 1.25 });
  assert.equal(callUsage({}), null);
});

test("planBudget: a tight week holds everything but critical work", () => {
  const plan = planBudget({ limits: limits(0.78), spend: history(), now: NOW });
  assert.equal(plan.mode, "reserving");
  assert.deepEqual(plan.open, { critical: true, high: false, medium: false, low: false });
  assert.equal(Math.round(plan.hoursLeft!), 79);
  // The owner's 20% share of the 79 h left, on top of the 78% already used.
  assert.ok(Math.abs(plan.available! - (1 - 0.78 - 0.2 * 79 / 168)) < 1e-9);
  assert.match(plan.why, /holding high, medium, low/);
});

test("planBudget: a middle week holds low work for what's more urgent", () => {
  const plan = planBudget({ limits: limits(0.55), spend: history(), now: NOW });
  assert.equal(plan.mode, "reserving");
  assert.deepEqual(plan.open, { critical: true, high: true, medium: true, low: false });
  assert.ok(plan.reserve!.low > plan.reserve!.medium && plan.reserve!.medium > plan.reserve!.high, "each severity keeps what's above it");
  assert.ok(plan.demand!.low > plan.demand!.critical, "low work spends most in this history");
});

test("planBudget: a comfortable week holds nothing", () => {
  const plan = planBudget({ limits: limits(0.3), spend: history(), now: NOW });
  assert.equal(plan.mode, "open");
  assert.deepEqual(plan.open, { critical: true, high: true, medium: true, low: true });
  assert.equal(plan.extraContentSlot, false);
});

test("planBudget: near the reset with more left than the forecast needs, everything runs with an extra content slot", () => {
  const now = new Date(Date.parse(RESET) - 10 * HOUR);
  const plan = planBudget({ limits: limits(0.4, { at: now }), spend: history(now), now });
  assert.equal(plan.mode, "surplus");
  assert.equal(plan.extraContentSlot, true);
  assert.deepEqual(plan.open, { critical: true, high: true, medium: true, low: true });
  // The same use further from the reset isn't surplus.
  const early = new Date(Date.parse(RESET) - 30 * HOUR);
  assert.notEqual(planBudget({ limits: limits(0.4, { at: early }), spend: history(early), now: early }).mode, "surplus");
});

test("planBudget holds nothing without a fresh reading, a figure, or enough history", () => {
  assert.equal(planBudget({ limits: null, spend: history(), now: NOW }).mode, "off");
  const stale = planBudget({ limits: limits(0.95, { at: new Date(NOW.getTime() - 2 * HOUR) }), spend: history(), now: NOW });
  assert.equal(stale.mode, "off");
  assert.ok(Object.values(stale.open).every(Boolean));
  const noFigure = planBudget({ limits: limits(null), spend: history(), now: NOW });
  assert.equal(noFigure.mode, "open");
  const learning = planBudget({ limits: limits(0.95), spend: history().filter(x => Date.parse(x.at) > NOW.getTime() - 2 * HOUR), now: NOW });
  assert.equal(learning.mode, "open");
  assert.match(learning.why, /learning/);
});

test("planBudget holds nothing once the read week has reset", () => {
  const plan = planBudget({ limits: limits(0.95, { resetAt: new Date(NOW.getTime() - HOUR).toISOString() }), spend: history(), now: NOW });
  assert.equal(plan.mode, "off");
  assert.ok(Object.values(plan.open).every(Boolean));
});

test("planBudget never holds critical work, even when the week is spent", () => {
  const plan = planBudget({ limits: limits(1), spend: history(), now: NOW });
  assert.equal(plan.mode, "reserving");
  assert.equal(plan.open.critical, true);
  assert.equal(new Budget({ store: new Store(":memory:"), now: () => NOW }).allows("critical"), true);
});

test("planBudget starts reserving only once 12 h of history exist", () => {
  // Today's jobs plus a first sample `hoursAgo` back; the older days are left out.
  const spanning = (hoursAgo: number): SpendSample[] => history(NOW, 1).concat([{ at: new Date(NOW.getTime() - hoursAgo * HOUR).toISOString(), costUsd: 1, cls: "low", jobId: "first" }]);
  assert.equal(planBudget({ limits: limits(0.78), spend: spanning(11), now: NOW }).mode, "open");
  assert.equal(planBudget({ limits: limits(0.78), spend: spanning(13), now: NOW }).mode, "reserving");
});

test("planBudget falls back to last week's ratio while this week has little tracked use", () => {
  const spend = history().filter(x => Date.parse(x.at) < Date.parse(RESET) - 7 * 24 * HOUR);
  assert.equal(planBudget({ limits: limits(0.78), spend, now: NOW }).mode, "open", "no ratio yet");
  assert.equal(planBudget({ limits: limits(0.78), spend, lastRatio: 0.01, now: NOW }).mode, "reserving");
});

test("Budget records each call with its scope as a usage event, outside job timelines and the cross-job feed", () => {
  const store = new Store(":memory:");
  const budget = new Budget({ store });
  const usage = { model: "claude-opus-5-5", inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, costUsd: 0.5 };
  withUsage({ jobId: "me/app#1", repo: "me/app", severity: "high" }, () => budget.record("implement", usage));
  withUsage({ duty: "i18n" }, () => budget.record("translate", usage));
  const events = store.eventsOfKind(["usage"], "2000-01-01T00:00:00Z");
  assert.equal(events.length, 2);
  assert.deepEqual(events.map(e => [e.jobId, (e.data as { jobId?: string }).jobId, (e.data as { severity?: string }).severity]),
    [[null, "me/app#1", "high"], [null, undefined, "low"]], "a duty's calls take its class");
  assert.deepEqual(store.events("me/app#1"), [], "not in the job's timeline");
  assert.deepEqual(store.eventsSince(0), [], "not in the board's event feed");
});

test("Budget gates severities and duties from the stored reading and recorded use", () => {
  const store = new Store(":memory:");
  const now = new Date();
  const budget = new Budget({ store, now: () => now });
  assert.equal(budget.plan().mode, "off", "no token and no reading");
  store.setCursor("budget:limits", JSON.stringify(limits(0.97, { at: now, resetAt: new Date(now.getTime() + 60 * HOUR).toISOString() })));
  // Recorded use: data written straight to the store, back over two weeks.
  const db = (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db;
  for (const x of history(now)) db.prepare("INSERT INTO events (job_id, at, kind, detail, data) VALUES (NULL, ?, 'usage', NULL, ?)")
    .run(x.at, JSON.stringify({ type: "usage", v: 1, costUsd: x.costUsd, severity: x.cls, jobId: x.jobId }));
  const fresh = new Budget({ store, now: () => now });
  assert.equal(fresh.plan().mode, "reserving");
  assert.equal(fresh.allows("critical"), true);
  assert.equal(fresh.allows("owner"), true);
  assert.equal(fresh.allows("low"), false);
  assert.equal(fresh.allowsDuty("i18n"), false, "a low duty waits");
  assert.equal(fresh.allowsDuty("chat"), true, "the owner's chat is never held");
  const report = budgetReport(fresh.plan(), BUDGET_DEFAULTS).join("\n");
  assert.match(report, /97% used/);
  assert.match(report, /low +no/);
});

test("Pipeline.startQueued leaves local jobs the budget holds, but always starts a revision", async () => {
  const config = testConfig();
  config.maxConcurrentJobs = 4;
  const store = new Store(":memory:");
  const scopes: unknown[] = [];
  const budget = {
    allows: (job: Job) => job.number !== 1,
    scope: (job: Job) => ({ jobId: job.id, severity: "low" as const }),
    extraContentSlot: () => false,
  };
  const pipeline = new Pipeline({ config, env: { home: "/tmp/isobot-test" }, store, budget } as unknown as ConstructorParameters<typeof Pipeline>[0]);
  for (const n of [1, 2]) store.enqueue("me", "app", n, `job ${n}`);
  const started: number[] = [];
  (pipeline as unknown as { build: (job: Job) => Promise<void> }).build = async j => {
    started.push(j.number);
    const { usageScope } = await import("./budget.js");
    scopes.push(usageScope());
  };
  await Promise.all(pipeline.startQueued());
  assert.deepEqual(started, [2], "job 1 is held");
  assert.deepEqual(scopes, [{ jobId: store.get("me/app#2")!.id, severity: "low" }], "the build runs in the job's usage scope");
  store.update(store.get("me/app#2")!.id, { state: "merged" });
  store.update(store.get("me/app#1")!.id, { revising: true });
  await Promise.all(pipeline.startQueued());
  assert.deepEqual(started, [2, 1], "a revision starts even when its severity is held");
});

test("a job the budget holds doesn't take a build slot from the next one", async () => {
  const config = testConfig();
  config.maxConcurrentJobs = 1;
  const store = new Store(":memory:");
  const budget = { allows: (job: Job) => job.number !== 1, scope: () => ({}), extraContentSlot: () => false };
  const pipeline = new Pipeline({ config, env: { home: "/tmp/isobot-test" }, store, budget } as unknown as ConstructorParameters<typeof Pipeline>[0]);
  for (const n of [1, 2]) store.enqueue("me", "app", n, `job ${n}`);
  const started: number[] = [];
  (pipeline as unknown as { build: (job: Job) => Promise<void> }).build = async j => { started.push(j.number); };
  await Promise.all(pipeline.startQueued());
  assert.deepEqual(started, [2]);
});

test("validateConfig checks the budget block", () => {
  const config = testConfig();
  config.budget = { ownerShare: 0.25, duties: { aso: "low" } };
  validateConfig(config);
  config.budget = { ownerShare: 25 };
  assert.throws(() => validateConfig(config), /budget.ownerShare must be 0-1/);
  config.budget = { duties: { nope: "low" } as never };
  assert.throws(() => validateConfig(config), /unknown duty "nope"/);
  config.budget = { duties: { aso: "urgent" } as never };
  assert.throws(() => validateConfig(config), /budget.duties.aso/);
});
