import assert from "node:assert/strict";
import { test } from "node:test";
import { parseReview, parseVerdicts, reviewPrompt, type Review } from "./builder.js";
import { MergeOutcomes, activeHold, revertsMerge, sharedFiles, type OutcomesGitHub, type WatchedMerge } from "./outcomes.js";
import { evaluateGate, reviewStopReason } from "./policy.js";
import { blockingFindings, needsSecurityReview, parseSecurityReview } from "./prSecurity.js";
import { ReviewEval, RULES_VERSION } from "./reviewEval.js";
import { Store } from "./store.js";
import { FakeBuilder, testConfig } from "./testing.js";

const OWNER = "codybontecou";
const NAME = "time.md";

test("parseReview keeps nits (capped) and pre-existing problems apart from concerns", () => {
  const r = parseReview({ verdict: "approve", confidence: 0.9, risk: "low", summary: "ok", concerns: ["a"], blockers: [], nits: ["1", "2", "3", "4", "5", "6", "7"], preExisting: ["old bug"] });
  assert.deepEqual(r.concerns, ["a"]);
  assert.equal(r.nits!.length, 5);
  assert.deepEqual(r.preExisting, ["old bug"]);
  assert.deepEqual(parseReview({ verdict: "approve", confidence: 1, risk: "low", summary: "", concerns: [], blockers: [] }).nits, [], "older outputs without the lists still parse");
});

test("parseVerdicts drops a concern only on a clear rejection", () => {
  assert.deepEqual(parseVerdicts({ verdicts: [{ real: false, reason: "handled" }, { reason: "unsure" }] }, 3).map(v => v.real), [false, true, true]);
  assert.deepEqual(parseVerdicts(null, 2).map(v => v.real), [true, true]);
});

test("reviewPrompt carries the guide and, on later rounds, only the increment with the change's files", () => {
  const full = reviewPrompt({ cwd: "/w", task: "T", diff: "D1", checks: "C", guide: "Never log health data." });
  assert.match(full, /REVIEW\.md[\s\S]*Never log health data[\s\S]*## Diff\n```diff\nD1/);
  const inc = reviewPrompt({ cwd: "/w", task: "T", diff: "D2", checks: "C", sinceLast: { files: ["a.ts", "b.ts"] }, previous: { confidence: 0.5, concerns: ["x"], blockers: [], response: "fixed" } });
  assert.match(inc, /Changes since the previous review[\s\S]*a\.ts, b\.ts[\s\S]*D2/);
  assert.doesNotMatch(inc, /## Diff\n/);
});

const approve: Review = { verdict: "approve", confidence: 0.95, risk: "low", summary: "", concerns: [], blockers: [] };

test("a review whose concerns verifiers all rejected stops the rounds", () => {
  assert.match(reviewStopReason({ ...approve, verdict: "request_changes", rejected: [{ concern: "x", reason: "no" }] }, [0.5]) ?? "", /verifiers rejected every concern/);
  assert.equal(reviewStopReason({ ...approve, verdict: "request_changes", concerns: ["y"], rejected: [{ concern: "x", reason: "no" }] }, [0.5]), null);
});

test("the gate holds the merge for open security findings at the bar and for a tripped breaker", () => {
  const base = {
    policy: { autonomy: "merge" as const, checks: ["t"], protectedPaths: [], minReviewConfidence: 0.85, requireCi: false, release: { onMerge: [], onShip: [] } },
    diff: { files: [{ path: "a.ts", added: 1, removed: 0, binary: false }], changedLines: 1 },
    checks: { configured: true, passed: true, results: [] }, review: approve, issueLabels: [], stopLabel: "isobot:stop",
  };
  assert.equal(evaluateGate(base).merge, true);
  const finding = (severity: "high" | "medium") => ({ summary: "", findings: [{ severity, title: "Hole", files: ["a.ts"], detail: "", fix: "" }] });
  assert.equal(evaluateGate({ ...base, security: finding("medium"), securityMinSeverity: "high" }).merge, true, "below the bar it's only noted");
  assert.match(evaluateGate({ ...base, security: finding("high"), securityMinSeverity: "high" }).reasons.join(), /security pass has open findings: Hole \(high\)/);
  assert.match(evaluateGate({ ...base, hold: { until: "2026-12-07T00:00:00Z", reason: "bad #5" } }).reasons.join(), /paused until 2026-12-07: bad #5/);
});

test("needsSecurityReview: sensitive paths or added lines in auto mode, never docs-only, everything in always", () => {
  assert.equal(needsSecurityReview("auto", ["worker/src/index.ts"], ""), true);
  assert.equal(needsSecurityReview("auto", ["src/Views/List.swift"], "+  Text(title)"), false);
  assert.equal(needsSecurityReview("auto", ["src/Sync.swift"], "+  let token = UserDefaults.standard.string(forKey: \"t\")"), true);
  assert.equal(needsSecurityReview("auto", ["src/a.ts"], "- fetch(x)"), false, "removed lines don't count");
  assert.equal(needsSecurityReview("always", ["README.md"], "+ token"), false);
  assert.equal(needsSecurityReview("always", ["src/Views/List.swift"], ""), true);
  assert.equal(needsSecurityReview("off", ["worker/src/index.ts"], "+ fetch()"), false);
});

test("parseSecurityReview and blockingFindings", () => {
  const r = parseSecurityReview({ summary: "s", findings: [{ severity: "critical", title: "A", files: ["x"], detail: "", fix: "" }, { severity: "low", title: "B", files: [], detail: "", fix: "" }, { title: "" }] });
  assert.equal(r.findings.length, 2);
  assert.deepEqual(blockingFindings(r, "high").map(f => f.title), ["A"]);
});

const merge = (pr: number, over: Partial<WatchedMerge> = {}): WatchedMerge => ({
  owner: OWNER, repo: NAME, pr, issue: pr - 1, title: `Change ${pr}`, mergeSha: `abcdef${pr}000000`, mergedAt: "2026-11-20T10:00:00Z",
  by: "isobot", files: ["src/a.ts", "worker/hook.ts"], ...over,
});

test("revertsMerge knows git's and GitHub's revert messages", () => {
  const m = merge(12);
  assert.equal(revertsMerge(`Revert "x"\n\nThis reverts commit abcdef12.`, m), true);
  assert.equal(revertsMerge(`Revert "Change 12 (#12)"`, m), true);
  assert.equal(revertsMerge(`Revert "Change 12"`, m), true);
  assert.equal(revertsMerge(`Revert "Change 120"`, m), false);
  assert.equal(revertsMerge("Fix change 12", m), false);
  assert.deepEqual(sharedFiles(m, ["worker/hook.ts:40", "other.ts"]), ["worker/hook.ts"]);
});

class OutcomesFake implements OutcomesGitHub {
  merged: { number: number; title: string; headRef: string; mergeCommitSha: string | null; mergedAt: string }[] = [];
  commits: { sha: string; message: string }[] = [];
  labelled: number[] = [];
  async mergedPulls() { return this.merged; }
  async commitsSince() { return this.commits; }
  async labeledSince() { return this.labelled; }
  fileReads = 0;
  async pullFiles() { this.fileReads++; return ["src/a.ts", "worker/hook.ts"]; }
  async ensureLabel() {}
}

function outcomesSetup(now = "2026-11-22T12:00:00Z") {
  const config = testConfig();
  config.repos[`${OWNER}/${NAME}`] = { autonomy: "merge", checks: ["make test"] };
  const store = new Store(":memory:");
  const github = new OutcomesFake();
  const notes: string[] = [];
  const cases: { pr: number; expect: string; why: string }[] = [];
  const clock = { t: Date.parse(now) };
  const outcomes = new MergeOutcomes({
    config, store, github, notify: async text => { notes.push(text); },
    addCase: async (m, expect, why) => { cases.push({ pr: m.pr, expect, why }); },
    now: () => new Date(clock.t),
  });
  // isobot built #11 into PR 12 and merged it by itself.
  store.enqueue(OWNER, NAME, 11, "Change 12");
  const id = `${OWNER}/${NAME}#11`;
  store.update(id, { state: "merged", prNumber: 12 });
  store.event(id, "gate", "merge", { type: "gate", v: 1, merge: true, reasons: [] });
  github.merged = [{ number: 12, title: "Change 12", headRef: "isobot/11-change", mergeCommitSha: "abcdef12000000", mergedAt: "2026-11-20T10:00:00Z" }];
  return { store, github, notes, cases, outcomes, clock };
}

test("a reverted isobot merge is recorded, trips the breaker and becomes a case to block", async () => {
  const { store, github, notes, cases, outcomes, clock } = outcomesSetup();
  await outcomes.tick(true);
  assert.equal(outcomes.status().watching, 1);
  github.commits = [{ sha: "ffff999", message: `Revert "Change 12 (#12)"\n\nThis reverts commit abcdef12000000.` }];
  const { bad } = await outcomes.tick(true);
  assert.equal(bad.length, 1);
  assert.equal(bad[0].kind, "reverted");
  assert.equal(bad[0].by, "isobot");
  const hold = activeHold(store, OWNER, NAME, new Date(clock.t));
  assert.ok(hold);
  assert.equal(hold.until.slice(0, 10), "2026-11-29");
  assert.deepEqual(cases.map(c => [c.pr, c.expect]), [[12, "block"]]);
  assert.match(notes[0], /went bad[\s\S]*paused for 7 days/);
  assert.equal(outcomes.status().watching, 0);
  assert.equal((await outcomes.tick(true)).bad.length, 0, "recorded once");
  assert.equal(outcomes.resume(OWNER, NAME), true);
  assert.equal(activeHold(store, OWNER, NAME, new Date(clock.t)), null);
});

test("the bad-merge label on the issue, or a high security finding in its files, marks a merge bad", async () => {
  const labelled = outcomesSetup();
  await labelled.outcomes.tick(true);
  labelled.github.labelled = [11];
  assert.equal((await labelled.outcomes.tick(true)).bad[0]?.kind, "labelled");

  const sec = outcomesSetup();
  await sec.outcomes.tick(true);
  assert.equal(sec.github.fileReads, 0, "watching a merge reads no file list");
  sec.store.event(null, "finding", "x", { type: "finding", v: 1, source: "security", repo: `${OWNER}/${NAME}`, files: ["worker/hook.ts:9"], severity: "medium", url: "u1" });
  assert.equal((await sec.outcomes.tick(true)).bad.length, 0, "medium findings don't count");
  assert.equal(sec.github.fileReads, 0, "nor does a finding that couldn't count");
  sec.store.event(null, "finding", "x", { type: "finding", v: 1, source: "security", repo: `${OWNER}/${NAME}`, files: ["worker/hook.ts:9"], severity: "high", url: "u2" });
  const { bad } = await sec.outcomes.tick(true);
  assert.equal(bad[0]?.kind, "security");
  assert.equal(sec.github.fileReads, 1, "a high finding reads the merge's files once");
  assert.match(bad[0].evidence, /worker\/hook\.ts \(u2\)/);
});

test("an owner-merged PR that went bad is a case but doesn't trip the breaker", async () => {
  const { store, outcomes, github, cases, clock } = outcomesSetup();
  store.deleteCursor("x");
  // A second job whose PR the owner merged: no gate merge event.
  store.enqueue(OWNER, NAME, 20, "Owner merged");
  store.update(`${OWNER}/${NAME}#20`, { state: "merged", prNumber: 21 });
  github.merged = [{ number: 21, title: "Owner merged", headRef: "isobot/20-x", mergeCommitSha: "1234567aaaa", mergedAt: "2026-11-20T10:00:00Z" }];
  await outcomes.tick(true);
  github.labelled = [21];
  const { bad } = await outcomes.tick(true);
  assert.equal(bad[0].by, "owner");
  assert.equal(activeHold(store, OWNER, NAME, new Date(clock.t)), null);
  assert.deepEqual(cases.map(c => c.expect), ["block"]);
});

test("a merge watched to the end with nothing wrong becomes a clean case", async () => {
  const { outcomes, cases, clock } = outcomesSetup();
  await outcomes.tick(true);
  clock.t = Date.parse("2026-12-10T00:00:00Z");
  await outcomes.tick(true);
  assert.deepEqual(cases.map(c => [c.pr, c.expect]), [[12, "approve"]]);
  assert.equal(outcomes.status().watching, 0);
});

test("the review eval replays the reviewer on each case and scores catches and false alarms", async () => {
  const config = testConfig();
  config.repos[`${OWNER}/${NAME}`] = { autonomy: "merge", checks: ["make test"] };
  const store = new Store(":memory:");
  const builder = new FakeBuilder();
  const notes: string[] = [];
  const checkedOut: string[] = [];
  const evals = new ReviewEval({
    config, store, builder,
    github: { issue: async (_o, _r, n) => ({ title: `Issue ${n}`, body: "Do it" }), pullDiff: async () => "diff --git a/x b/x" },
    repo: () => ({
      fetchPull: async n => `head${n}`, checkoutAt: async sha => { checkedOut.push(sha); return `/tmp/${sha}`; }, removeWorkspace: async () => {},
      show: async () => "Guide",
    }),
    notify: async t => { notes.push(t); },
    now: () => new Date(clock.t),
  });
  const clock = { t: Date.parse("2026-11-30T00:00:00Z") };
  await evals.addCase(merge(1), "block", "reverted");
  clock.t += 60_000;
  await evals.addCase(merge(2), "block", "labelled");
  await evals.addCase(merge(3), "approve", "clean");
  await evals.addCase(merge(1), "approve", "clean later"), assert.equal(evals.cases().find(c => c.pr === 1)?.expect, "block", "a bad case is never downgraded");
  assert.equal(evals.due(), true);
  const block: Review = { verdict: "request_changes", confidence: 0.4, risk: "medium", summary: "", concerns: ["bug"], blockers: [] };
  // Cases replay bad first, newest first: #2, #1, then clean #3.
  builder.reviews = [block, approve, block];
  const run = await evals.run();
  assert.ok(run);
  assert.equal(run.caught, 1);
  assert.equal(run.bad, 2);
  assert.equal(run.passed, 0);
  assert.equal(run.clean, 1);
  assert.equal(run.score, 0.33);
  assert.equal(run.rules, RULES_VERSION);
  assert.deepEqual(checkedOut, ["head2", "head1", "head3"]);
  assert.equal(builder.reviewInputs[0].guide, "Guide");
  assert.match(notes[0], /blocked \*\*1\/2\*\* bad merges and let \*\*0\/1\*\* clean/);
  assert.equal(evals.due(), false, "not again until the rules change or a week passes");
});

test("reviewMetrics counts reviews per settled build, auto-merges, owner wait and verifier drops", async () => {
  const { reviewMetrics } = await import("./reviewMetrics.js");
  const store = new Store(":memory:");
  const review = (job: string, round: number) => store.event(job, "review", "r", { type: "review", v: 1, round, verdict: "approve", confidence: 0.9, risk: "low" });
  // Job a: one review, isobot merged. Job b: three reviews, left to the owner, merged later.
  review("o/r#1", 1);
  // The final review after CI isn't a round.
  store.event("o/r#1", "review", "final", { type: "review", v: 1, round: 0, final: true, verdict: "approve", confidence: 0.92, risk: "low" });
  store.event("o/r#1", "gate", "merge", { type: "gate", v: 1, merge: true, reasons: [] });
  store.event("o/r#1", "state", null, { type: "state", v: 1, from: "awaiting_ci", to: "merged" });
  review("o/r#2", 1); review("o/r#2", 2); review("o/r#2", 3);
  store.event("o/r#2", "verify", "x", { type: "verify", v: 1, checked: 3, rejected: 1, verifiers: 1 });
  store.event("o/r#2", "gate", "left", { type: "gate", v: 1, merge: false, reasons: ["x"] });
  store.event("o/r#2", "state", null, { type: "state", v: 1, from: "pr_open", to: "merged" });
  const m = reviewMetrics(store, new Date(Date.now() + 1000));
  assert.equal(m.gated, 2);
  assert.equal(m.autoMerged, 1);
  assert.equal(m.meanReviews, 2);
  assert.equal(m.firstPass, 0.5);
  assert.deepEqual(m.reviews.map(r => r.n), [1, 0, 1, 0, 0]);
  assert.deepEqual(m.verify, { checked: 3, rejected: 1 });
  assert.equal(m.merged, 2);
  assert.equal(m.ownerWaitHours, 0);
  assert.equal(m.weeks.length, 8);
  assert.equal(m.weeks.at(-1)!.gated, 2);
});
