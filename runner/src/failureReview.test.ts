import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfig } from "./config.js";
import type { EventData } from "./events.js";
import { candidates, FailureReview, failureReviewTask, groupFailures, parsePatterns, scrub } from "./failureReview.js";
import { Store } from "./store.js";
import { FakeGitHub, testConfig } from "./testing.js";

const REPO = "codybontecou/health-md";
const ANDROID = "bash scripts/ci/android.sh";
const CONTRACTS = "make test-contracts";
const NO_DEVICE = "error: ANDROID_SERIAL: Select exactly one already booted CI device";

const failed = (command: string, error?: string, cause?: "setup"): EventData =>
  ({ type: "checks", v: 1, passed: false, failed: [command], ...(error ? { error, output: `step 1\n${error}` } : {}), ...(cause ? { cause } : {}) });
const passed: EventData = { type: "checks", v: 1, passed: true, failed: [] };
const revise = (jobId: string, costUsd: number): EventData =>
  ({ type: "usage", v: 1, call: "revise", engine: "claude", model: null, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd, jobId });

const pattern = (errors: string[], extra = {}) => ({ kind: "repo", title: "Regenerate the contract index", cause: "The index is stale.", fix: "Generate it in the check.", errors, confidence: 0.9, ...extra });

function setup() {
  const config = testConfig();
  config.failureReview = { repos: [REPO], runnerRepo: "codybontecou/isobot" };
  const store = new Store(":memory:");
  const github = new FakeGitHub();
  github.publicRepos.add(REPO);
  const prompts: string[] = [];
  const posted: string[] = [];
  const removed: string[] = [];
  const s = {
    config, store, github, prompts, posted, removed,
    /** Today at 3:00, inside the review's hours. Events carry the real clock, which its window covers. */
    now: new Date(new Date().setHours(3, 0, 0, 0)),
    /** The agent's answer, given the error ids in its prompt. */
    answer: (ids: string[]): unknown => ({ patterns: [pattern(ids)] }),
  };
  const review = new FailureReview({
    config, store, github,
    repo: () => ({ sync: async () => "c".repeat(40), checkoutAt: async () => "/w/repo", removeWorkspace: async name => { removed.push(name); } }),
    agent: async input => {
      prompts.push(input.prompt);
      assert.deepEqual(input.allowedTools, ["Read", "Grep", "Glob"], "read-only");
      return { output: s.answer([...input.prompt.matchAll(/### Error (\w+)/g)].map(m => m[1])) };
    },
    notify: async text => { posted.push(text); },
    now: () => s.now,
  });
  const fail = (job: number, command: string, error?: string, cause?: "setup") => store.event(`${REPO}#${job}`, "checks", "failed", failed(command, error, cause));
  return { ...s, state: s, review, fail };
}

const at = (n: number) => new Date(Date.UTC(2027, 0, 1, 0, n)).toISOString();
const stream = (rows: [string | null, EventData][]) => rows.map(([jobId, data], i) => ({ jobId, at: at(i), data }));

test("failures group by command and error, whatever the numbers in them", () => {
  const groups = groupFailures(stream([
    [`${REPO}#1`, failed(CONTRACTS, "error: index stale at line 12")],
    [`${REPO}#1`, failed(CONTRACTS, "error: index stale at line 14")],
    ["Codybontecou/Health-MD#2", failed(CONTRACTS, "error: index stale at line 99")],
    [`${REPO}#3`, failed(CONTRACTS, "error: unknown field")],
    [`${REPO}#4`, failed(CONTRACTS)],
    [`${REPO}#5`, passed],
    [null, failed(CONTRACTS, "error: index stale at line 1")],
  ])).get(REPO)!;
  assert.equal(groups.length, 1);
  assert.equal(groups[0].unexplained, 1);
  assert.deepEqual(groups[0].errors.map(e => [e.failures, e.jobs.length]), [[3, 2], [1, 1]]);
});

test("a fix round's cost goes to the error it was fixing, until the job's next checks", () => {
  const [group] = groupFailures(stream([
    [null, revise(`${REPO}#1`, 100)],
    [`${REPO}#1`, failed(CONTRACTS, "error: stale")],
    [null, revise(`${REPO}#1`, 2)],
    [null, revise(`${REPO}#2`, 50)],
    [`${REPO}#1`, passed],
    [null, revise(`${REPO}#1`, 30)],
  ])).get(REPO)!;
  assert.equal(group.errors[0].costUsd, 2);
});

test("only commands whose unfiled errors hit enough jobs are candidates, costliest first", () => {
  const rows: [string | null, EventData][] = [];
  for (const n of [1, 2, 3]) rows.push([`${REPO}#${n}`, failed(ANDROID, NO_DEVICE, "setup")]);
  for (const n of [4, 5, 6]) rows.push([`${REPO}#${n}`, failed(CONTRACTS, "error: stale")], [null, revise(`${REPO}#${n}`, 1)]);
  // One job failing many times is one job.
  for (let i = 0; i < 9; i++) rows.push([`${REPO}#7`, failed("npm test", "error: x")]);
  const groups = groupFailures(stream(rows)).get(REPO)!;
  const found = candidates(groups, new Set(), 3);
  assert.deepEqual(found.map(g => g.command), [CONTRACTS, ANDROID]);
  assert.deepEqual(candidates(groups, new Set([found[0].errors[0].id]), 3).map(g => g.command), [ANDROID]);
});

test("a repeated cause becomes one proposed issue, once", async () => {
  const { review, fail, github, posted, config, removed, prompts, store } = setup();
  for (const n of [1, 2, 3]) fail(n, CONTRACTS, "error: stale index");
  assert.equal((await review.tick(true)).filed.length, 1);
  const [issue] = await github.openIssues("codybontecou", "health-md");
  assert.deepEqual(issue.labels, [config.labels.proposed], "waits for the owner");
  assert.match(issue.body!, /failed 3 times in 3 jobs/);
  assert.match(issue.body!, /error: stale index/);
  assert.match(issue.body!, /in #1, #2, #3, last on \d{4}-\d\d-\d\d: /);
  assert.doesNotMatch(issue.body!, /step 1/, "no raw output");
  assert.match(failureReviewTask(issue.body)!, /Never remove, skip or loosen a check/);
  assert.equal(posted.length, 2);
  assert.equal(removed.length, 1);
  fail(4, CONTRACTS, "error: stale index");
  assert.deepEqual(await review.tick(true, REPO), { repo: null, filed: [] });
  assert.equal(prompts.length, 1);
  assert.match(review.report().join("\n"), /3 failures in the 7 days before/);
  store.close();
});

test("the code, not the agent, counts the jobs behind a pattern", async () => {
  const { review, fail, state, github } = setup();
  fail(1, CONTRACTS, "error: stale index");
  fail(2, CONTRACTS, "error: stale index");
  fail(3, CONTRACTS, "error: something else");
  state.answer = ids => ({ patterns: [pattern([ids[0], "madeup000000", "madeup000001"])] });
  assert.deepEqual((await review.tick(true)).filed, [], "two real jobs, and ids nothing recorded");
  state.answer = ids => ({ patterns: [pattern(ids, { confidence: 0.4 })] });
  assert.deepEqual((await review.tick(true, REPO)).filed, [], "unsure");
  state.answer = ids => ({ patterns: [pattern(ids), pattern(ids, { title: "The same errors again", confidence: 0.8 })] });
  assert.equal((await review.tick(true, REPO)).filed.length, 1, "each error counts once");
  assert.equal((await github.openIssues("codybontecou", "health-md"))[0].title, "Regenerate the contract index");
});

test("nothing new since the last look costs no model call", async () => {
  const { review, fail, state, prompts } = setup();
  state.answer = () => ({ patterns: [] });
  for (const n of [1, 2, 3]) fail(n, CONTRACTS, "error: stale index");
  await review.tick(true);
  await review.tick(true);
  assert.equal(prompts.length, 1);
  fail(4, CONTRACTS, "error: stale index");
  await review.tick(true);
  assert.equal(prompts.length, 2, "another job hit it");
});

test("it runs once a day, inside its hours, and a failed review is kept for the report", async () => {
  const { review, fail, state, prompts } = setup();
  for (const n of [1, 2, 3]) fail(n, CONTRACTS, "error: stale index");
  state.now.setHours(12);
  assert.equal((await review.tick()).repo, null);
  state.now.setHours(3);
  state.answer = () => { throw new Error("usage limit"); };
  assert.equal((await review.tick()).repo, REPO);
  assert.match(review.report().join("\n"), /last review failed: usage limit/);
  assert.equal((await review.tick()).repo, null, "tomorrow");
  assert.equal(prompts.length, 1);
});

test("a setup problem goes to isobot's repository, but never from a private repository to a public one", async () => {
  for (const [source, runner, expected] of [[true, true, "isobot"], [false, true, "health-md"], [false, false, "isobot"]] as const) {
    const { review, fail, state, github } = setup();
    github.publicRepos.clear();
    if (source) github.publicRepos.add(REPO);
    if (runner) github.publicRepos.add("codybontecou/isobot");
    for (const n of [1, 2, 3]) fail(n, ANDROID, NO_DEVICE, "setup");
    state.answer = ids => ({ patterns: [pattern(ids, { kind: "setup" })] });
    await review.tick(true);
    assert.equal((await github.openIssues("codybontecou", expected)).length, 1, `${source} ${runner}`);
  }
});

test("text from check output can't carry tokens, paths, markers or mentions onto an issue", () => {
  const out = scrub(`/Users/someone/dev/x ghp_${"a".repeat(36)} me@example.com <!-- isobot:security:dep:1 --> hi @octocat @types/node`, 500);
  assert.doesNotMatch(out, /someone|ghp_|example\.com|<!--|@octocat|@types/);
  const [p] = parsePatterns({ patterns: [pattern(["a", "a"], { title: "x\ny" }), { kind: "other" }, null] });
  assert.equal(p.title, "x y");
  assert.deepEqual(p.errors, ["a"]);
  assert.deepEqual(parsePatterns(null), []);
});

test("build rules follow the kind in the marker", () => {
  assert.equal(failureReviewTask("no marker"), null);
  assert.match(failureReviewTask("<!-- isobot:failure-review:lesson:0123456789ab -->")!, /Only edit the agent instructions/);
  assert.match(failureReviewTask("<!-- isobot:failure-review:setup:0123456789ab -->")!, /regression test/);
});

test("the config block is checked", () => {
  const bad = testConfig();
  bad.failureReview = { minJobs: 1 };
  assert.throws(() => validateConfig(bad), /failureReview\.minJobs/);
  bad.failureReview = { repos: ["someone/else"] };
  assert.throws(() => validateConfig(bad), /someone\/else isn't in repos/);
  bad.failureReview = { runnerRepo: "isobot" };
  assert.throws(() => validateConfig(bad), /runnerRepo must be owner\/repo/);
});
