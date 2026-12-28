import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { autoRetry, ledger } from "./autoRetry.js";
import { loadEnvironment } from "./config.js";
import { Decisions, decisionReport, formatDecisionReport, JEV_CONCURRENCY, lastBuildSummary, retryOutcome, SEVERITY_MIN_CONFIDENCE, severityFrom, severityRater } from "./decisions.js";
import { decide, type Answer, type Decider, type Decision, type Question } from "./jev.js";
import { Notifier } from "./notify.js";
import { OriginCache, type CachedIssue } from "./origin.js";
import { workerEnv } from "./proc.js";
import { Store } from "./store.js";
import { triage } from "./triage.js";
import { exampleConfig, FakeBuilder, FakeGitHub } from "./testing.js";

const HOUR = 60 * 60_000;
const quiet = () => undefined;

/** A fake Jev: records what it was asked and answers with `answer(questions, state)`. */
function fakeJev(answer: (questions: Record<string, Question>, state: Record<string, unknown>) => Record<string, Answer> | Promise<Record<string, Answer>>) {
  const asked: { state: Record<string, unknown>; questions: Record<string, Question> }[] = [];
  let inFlight = 0, maxInFlight = 0;
  const decider: Decider = async (state, questions) => {
    asked.push({ state: state as Record<string, unknown>, questions });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise(resolve => setTimeout(resolve, 2));
      return { model: "typesafe/jev-1.13-20260917", answers: await answer(questions, state as Record<string, unknown>), cost: 0.00003, inputTokens: 300, latencyMs: 200 } satisfies Decision;
    } finally {
      inFlight--;
    }
  };
  return { decider, asked, maxInFlight: () => maxInFlight };
}

const score = (probabilities: Record<string, number>, confidence?: number): Answer => ({
  type: "score", score: Object.entries(probabilities).reduce((sum, [k, p]) => sum + Number(k) * p, 0), probabilities,
  ...(confidence === undefined ? {} : { confidence }),
});

// ---- Severity (live) ---------------------------------------------------------------------------------------------

test("a confident Jev severity is used without the Haiku call, and says so", async () => {
  const store = new Store(":memory:");
  const jev = fakeJev(() => ({ severity: score({ "0": 0.02, "1": 0.06, "2": 0.82, "3": 0.1 }, 0.8) }));
  let haiku = 0;
  const rate = severityRater(new Decisions(store, jev.decider, quiet), async () => { haiku++; return { severity: "low", why: "x" }; });
  const rated = await rate({ title: "Export crashes", body: "token ghp_abcdefghijklmnopqrstuvwxyz0123 in the log", labels: ["bug"] }, "github", { id: "me/app#1", owner: "me", repo: "app" });
  assert.deepEqual(rated, { severity: "high", why: "Jev: high (p=0.82)", by: "jev" });
  assert.equal(haiku, 0);
  assert.deepEqual(Object.keys(jev.asked[0].state).sort(), ["description", "labels", "origin", "repository", "title"]);
  assert.equal(jev.asked[0].state.repository, "me/app");
  assert.doesNotMatch(String(jev.asked[0].state.description), /ghp_/, "token shapes are redacted");
  const question = jev.asked[0].questions.severity as Extract<Question, { type: "score" }>;
  assert.match(question.criteria[0], /^Low/, "criteria go lowest to highest");
  assert.match(question.criteria[3], /^Critical/);
  const [row] = store.decisionRows("severity");
  assert.equal(row.subject, "me/app#1");
  assert.equal(row.baseline, null);
});

test("an unsure or failing Jev leaves the rating to Haiku, and Haiku's answer is kept beside Jev's", async () => {
  const store = new Store(":memory:");
  const unsure = fakeJev(() => ({ severity: score({ "0": 0.4, "1": 0.35, "2": 0.25 }, SEVERITY_MIN_CONFIDENCE - 0.01) }));
  const haiku = async () => ({ severity: "medium", why: "partly broken" });
  const issue = { title: "t", body: null, labels: [] };
  assert.deepEqual(await severityRater(new Decisions(store, unsure.decider, quiet), haiku)(issue, "github", { id: "me/app#2", owner: "me", repo: "app" }),
    { severity: "medium", why: "partly broken", by: "claude" });
  assert.deepEqual(store.decisionRows("severity")[0].baseline, { severity: "medium", by: "claude" });

  const down: Decider = async () => { throw new Error("decision API 503: overloaded"); };
  const logged: string[] = [];
  assert.equal((await severityRater(new Decisions(store, down, line => logged.push(line)), haiku)(issue, "github", { id: "me/app#3", owner: "me", repo: "app" })).by, "claude");
  assert.match(logged[0], /\[jev\] severity me\/app#3: decision API 503/);
  assert.match(store.decisionRows("severity").find(r => r.subject === "me/app#3")!.error!, /503/);

  const off = severityRater(null, haiku);
  assert.equal((await off(issue, "github", { id: "me/app#4", owner: "me", repo: "app" })).by, "claude", "without a key it's the Haiku call as before");
  assert.equal(store.decisionRows("severity").length, 2, "and nothing is stored");
});

test("severityFrom takes the most probable level, not the weighted score rounded", () => {
  // Split between low and critical: the weighted score is 1.5 (medium-high), a level Jev barely considered.
  assert.deepEqual(severityFrom(score({ "0": 0.5, "1": 0.02, "2": 0.03, "3": 0.45 }, 0.3)), { level: "low", p: 0.5, confidence: 0.3 });
  assert.equal(severityFrom(score({ "2": 0.9 }))?.confidence, 0.9, "without a confidence, the top probability gates");
  assert.equal(severityFrom({ type: "refusal" }), null);
  assert.equal(severityFrom(score({ "7": 1 })), null);
});

test("the queue keeps which rater decided", async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "facts-")), "queue-origins.json");
  const cache = new OriginCache(file);
  const job = { id: "me/app#1", owner: "me", repo: "app", number: 1 };
  const issue: CachedIssue = { title: "Export is broken", body: "", labels: [], author: "me" };
  await cache.fill([job], async () => issue);
  await cache.rate([job], async () => issue, async () => ({ severity: "high", why: "Jev: high (p=0.82)", by: "jev" }));
  assert.equal(new OriginCache(file).facts(job.id)?.severityBy, "jev");
  assert.equal(new OriginCache(file).facts(job.id)?.severityWhy, "Jev: high (p=0.82)");
});

// ---- Triage (shadow) ---------------------------------------------------------------------------------------------

function triageSetup(items: { id: string; repo: string | null; text: string; source?: "discord" | "email" | "vox" | "appstore" }[]) {
  const config = { ...exampleConfig(), autoApprove: undefined };
  const store = new Store(":memory:");
  const builder = new FakeBuilder();
  builder.triageResult = {
    digest: "",
    decisions: [
      { id: items[0].id, action: "propose", repo: "codybontecou/time.md", kind: "bug", scope: "small", title: "Fix export", spec: "Steps", confidence: 0.9, reason: "clear" },
      ...items.slice(1).map(item => ({ id: item.id, action: "ignore" as const, repo: null, kind: "feature" as const, scope: "major" as const, title: "", spec: "", confidence: 0.1, reason: "chat" })),
    ],
  };
  const sources = [{
    name: "fake",
    collect: async () => ({ cursors: {}, items: items.map(item => ({
      id: item.id, source: item.source ?? "discord" as const, repo: item.repo, author: "Jane Fan <jane@example.com>", url: null, text: item.text,
    })) }),
  }];
  return { config, store, builder, sources, github: new FakeGitHub() };
}

test("triage asks Jev about each item in the background and keeps Claude's decision beside it, changing nothing", async () => {
  const items = Array.from({ length: 8 }, (_, i) => ({ id: `discord:${i + 1}`, repo: i === 0 ? null : "codybontecou/time.md", text: i === 0 ? "export crashes on iPad" : `chat ${i}` }));
  const { config, store, builder, sources, github } = triageSetup(items);
  const jev = fakeJev(questions => ({
    actionable: { type: "noul", noul: 0.9 },
    kind: { type: "choice", choice: "bug", probabilities: { bug: 0.8, feature: 0.2 } },
    scope: { type: "choice", choice: "major", probabilities: { small: 0.4, major: 0.6 } },
    ...(questions.repo ? { repo: { type: "choice", choice: Object.keys((questions.repo as { criteria: Record<string, string> }).criteria).find(k =>
      (questions.repo as { criteria: Record<string, string> }).criteria[k].includes("codybontecou/time.md"))!, probabilities: {} } } : {}),
  }) as Record<string, Answer>);
  const decisions = new Decisions(store, jev.decider, quiet);
  const report = await triage({ config, store, github, builder, notifier: new Notifier(), sources, decisions });
  await decisions.settled();

  assert.equal(report.proposals.length, 1, "Claude's proposals go ahead as before");
  assert.equal(jev.asked.length, 8);
  assert.ok(jev.maxInFlight() <= JEV_CONCURRENCY, `at most ${JEV_CONCURRENCY} calls at once, saw ${jev.maxInFlight()}`);
  for (const { state } of jev.asked) {
    assert.ok(!JSON.stringify(state).includes("jane"), "authors and emails are never sent");
    assert.ok(!("id" in state), "nor item ids");
  }
  assert.ok(jev.asked.find(a => a.state.message === "export crashes on iPad")!.questions.repo, "the repository is asked for an item without one");
  assert.equal(jev.asked.find(a => a.state.message === "chat 1")!.questions.repo, undefined, "and not for an item whose repository is known");

  const rows = store.decisionRows("triage");
  assert.equal(rows.length, 8);
  const first = rows.find(r => r.subject === "discord:1")!;
  assert.equal((first.answers as Record<string, Answer & { choice?: string }>).repo.choice, "codybontecou/time.md", "choice keys are mapped back to the repository");
  assert.deepEqual(first.baseline, { action: "propose", proposals: 1, kind: "bug", scope: "small", repo: "codybontecou/time.md", confidence: 0.9, reason: "clear" });
  const ignored = rows.find(r => r.subject === "discord:2")!.baseline as { action: string; reason: string };
  assert.equal(ignored.action, "ignore");
  assert.equal(ignored.reason, "chat", "an ignored item keeps the model's reason, so a skip can be explained later");

  const report2 = decisionReport(store);
  assert.deepEqual(report2.triage.actionable, { compared: 8, agreed: 1 }, "Jev said actionable to all 8; Claude proposed 1");
  assert.deepEqual(report2.triage.kind, { compared: 1, agreed: 1 });
  assert.deepEqual(report2.triage.scope, { compared: 1, agreed: 0 });
  assert.deepEqual(report2.triage.repo, { compared: 1, agreed: 1 });

  // A later pass with the same items doesn't ask again.
  jev.asked.length = 0;
  decisions.triageShadow(sources[0] ? (await sources[0].collect()).items : [], ["codybontecou/time.md"]);
  await decisions.settled();
  assert.equal(jev.asked.length, 0);
});

test("a user's own documents (Vox.md notes) are never sent to Jev; inbound feedback, emails included, is", async () => {
  const { config, store, builder, sources, github } = triageSetup([
    { id: "discord:1", repo: "codybontecou/time.md", text: "export is broken" },
    { id: "email:1", repo: null, text: "support email body", source: "email" },
    { id: "vox:1", repo: null, text: "private voice note", source: "vox" },
    { id: "appstore:1", repo: "codybontecou/time.md", text: "crashes on launch", source: "appstore" },
  ]);
  const jev = fakeJev(() => ({ actionable: { type: "noul", noul: 0.5 } }));
  const decisions = new Decisions(store, jev.decider, quiet);
  await triage({ config, store, github, builder, notifier: new Notifier(), sources, decisions });
  await decisions.settled();
  const sent = jev.asked.map(a => String(a.state.message));
  assert.deepEqual(sent.sort(), ["crashes on launch", "export is broken", "support email body"]);
  assert.ok(!sent.some(m => m.includes("private")), "Vox text never leaves the machine");
  assert.equal(store.hasDecision("triage", "vox:1"), false);
});

test("a failing or hanging Jev never fails or holds up triage", async () => {
  const { config, store, builder, sources, github } = triageSetup([{ id: "discord:1", repo: "codybontecou/time.md", text: "bug" }]);
  const logged: string[] = [];
  const failing = new Decisions(store, async () => { throw new Error("decision API 429: Rate limited"); }, line => logged.push(line));
  const report = await triage({ config, store, github, builder, notifier: new Notifier(), sources, decisions: failing });
  await failing.settled();
  assert.equal(report.proposals.length, 1);
  assert.match(logged.join("\n"), /429/);
  assert.equal(store.decisionRows("triage")[0].answers, null);
  assert.equal(store.hasDecision("triage", "discord:1"), false, "a failed answer is asked again next time");

  const second = triageSetup([{ id: "discord:9", repo: "codybontecou/time.md", text: "bug" }]);
  let release!: () => void;
  const hanging = new Decisions(second.store, () => new Promise(resolve => { release = () => resolve({ model: "m", answers: {}, cost: null, inputTokens: null, latencyMs: 1 }); }), quiet);
  const done = await triage({ config: second.config, store: second.store, github: second.github, builder: second.builder, notifier: new Notifier(), sources: second.sources, decisions: hanging });
  assert.equal(done.proposals.length, 1, "triage finished while Jev was still out");
  release();
  await hanging.settled();
});

// ---- Auto-retry (shadow) -----------------------------------------------------------------------------------------

function retrySetup(shadow?: (job: { id: string }, attempt: number) => void) {
  const store = new Store(":memory:");
  const rebuilt: number[] = [];
  const deps = {
    store,
    github: { issue: async () => ({ state: "open" as const }), note: async () => "url" },
    rebuild: async (_o: string, _r: string, n: number) => { rebuilt.push(n); return { ok: true, message: "ok" }; },
    ...(shadow ? { shadow } : {}),
  };
  store.enqueue("o", "r", 1, "Export crashes");
  store.event("o/r#1", "implemented", "Changed the exporter to stream rows.");
  const job = store.update("o/r#1", { state: "failed", lastError: "xcodebuild failed: simulator didn't boot (token sk-abcdefghijklmnopqrstuvwxyz)" });
  return { store, deps, rebuilt, failedAt: Date.parse(job.updatedAt) };
}

test("each automatic retry asks Jev how it will go, records it, and retries regardless", async () => {
  let decisions!: Decisions;
  const jev = fakeJev(() => ({ retry_outcome: { type: "choice", choice: "blocked_by_environment", probabilities: { blocked_by_environment: 0.7, worth_retrying: 0.3 } } }));
  const { store, deps, rebuilt, failedAt } = retrySetup((job, attempt) => decisions.retryShadow(job as never, attempt, lastBuildSummary(store, job.id)));
  decisions = new Decisions(store, jev.decider, quiet);
  assert.deepEqual((await autoRetry(deps, new Date(failedAt + HOUR + 1))).retried, ["o/r#1"]);
  await decisions.settled();
  assert.deepEqual(rebuilt, [1]);
  assert.deepEqual(Object.keys(jev.asked[0].state).sort(), ["issue_title", "last_build_summary", "last_error"]);
  assert.equal(jev.asked[0].state.last_build_summary, "Changed the exporter to stream rows.");
  assert.doesNotMatch(String(jev.asked[0].state.last_error), /sk-abc/);
  assert.deepEqual(Object.keys((jev.asked[0].questions.retry_outcome as { criteria: object }).criteria),
    ["worth_retrying", "needs_owner", "already_resolved", "blocked_by_environment"]);
  const [row] = store.decisionRows("retry");
  assert.equal(row.subject, "o/r#1:1");
  assert.equal(row.jobId, "o/r#1");

  // The retry fails again: Jev's guess and the outcome meet in the report.
  store.update("o/r#1", { state: "failed" });
  const report = decisionReport(store, { retriesOf: id => ledger(store, id).count });
  assert.deepEqual(report.retry.table, { blocked_by_environment: { "failed again": 1 } });
  assert.deepEqual(report.retry.agreement, { compared: 1, agreed: 1 });
  assert.match(formatDecisionReport(report), /Auto-retry \(shadow\): 1 retries answered/);
});

test("a shadow that throws never stops a retry", async () => {
  const { deps, rebuilt, failedAt } = retrySetup(() => { throw new Error("boom"); });
  assert.deepEqual((await autoRetry(deps, new Date(failedAt + HOUR + 1))).retried, ["o/r#1"]);
  assert.deepEqual(rebuilt, [1]);
});

test("retryOutcome reads the job as it stands", () => {
  assert.equal(retryOutcome({ state: "merged" }, false), "landed");
  assert.equal(retryOutcome({ state: "pr_open" }, false), "landed");
  assert.equal(retryOutcome({ state: "merged" }, true), "failed again", "a later retry means this one failed");
  assert.equal(retryOutcome({ state: "building" }, false), "in progress");
  assert.equal(retryOutcome(null, false), "unknown");
});

// ---- Report and key handling -------------------------------------------------------------------------------------

test("the report sums usage and severity agreement where Haiku decided", () => {
  const store = new Store(":memory:");
  const answers = (probabilities: Record<string, number>, confidence: number) => ({ severity: score(probabilities, confidence) });
  store.recordDecision("severity", "a#1", { model: "m", answers: answers({ "2": 0.9 }, 0.9), cost: 0.00003, latencyMs: 200 });
  store.recordDecision("severity", "a#2", { model: "m", answers: answers({ "1": 0.5, "2": 0.5 }, 0.3), cost: 0.00003, latencyMs: 400 });
  store.recordDecisionBaseline("severity", "a#2", { severity: "medium", by: "claude" });
  store.recordDecision("severity", "a#3", { model: "m", answers: answers({ "0": 0.5, "3": 0.5 }, 0.2), cost: 0.00003, latencyMs: 300 });
  store.recordDecisionBaseline("severity", "a#3", { severity: "high", by: "claude" });
  store.recordDecision("severity", "a#4", { error: "decision API 500: x" });
  const report = decisionReport(store);
  assert.deepEqual(report.usage, { calls: 4, failed: 1, costUsd: 0.00009, avgLatencyMs: 300 });
  assert.equal(report.severity.jevDecided, 1);
  assert.equal(report.severity.fellBack, 2);
  assert.equal(report.severity.failed, 1);
  assert.deepEqual(report.severity.agreement, { compared: 2, agreed: 1 });
  assert.match(formatDecisionReport(report), /50% of 2/);
});

test("the key comes from runner.env's OPENROUTER_API_KEY and never reaches builders", () => {
  assert.equal(loadEnvironment({ ISOBOT_GITHUB_TOKEN: "t", OPENROUTER_API_KEY: " sk-or-v1-x " }).openrouterKey, "sk-or-v1-x");
  assert.equal(loadEnvironment({ ISOBOT_GITHUB_TOKEN: "t" }).openrouterKey, undefined);
  assert.equal(workerEnv({}, { PATH: "/bin", HOME: "/h", OPENROUTER_API_KEY: "sk-or-v1-x" }).OPENROUTER_API_KEY, undefined);
});

test("decide is what a real Decisions call goes through", async () => {
  // Wiring check: jevDecider's decider feeds decide's typed answers straight into Decisions.
  const fetcher = (async () => new Response(JSON.stringify({ model: "m", answers: { severity: { type: "score", score: 3, probabilities: { "3": 0.95 }, confidence: 0.9 } }, usage: { input_tokens: 1 } }))) as unknown as typeof fetch;
  const store = new Store(":memory:");
  const decisions = new Decisions(store, (state, questions) => decide("k", state, questions, { fetcher }), quiet);
  const rated = await decisions.rateSeverity({ subject: "o/r#1", repo: "o/r", origin: "github", title: "Data loss", body: "", labels: [] }, async () => { throw new Error("not called"); });
  assert.equal(rated.severity, "critical");
});
