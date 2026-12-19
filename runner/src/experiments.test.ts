import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfig } from "./config.js";
import { checkDesign, EXPERIMENT_MARKER, experimentTask, Experiments, parseReport, summaryLine, type ExperimentReport } from "./experiments.js";
import { issueOrigin } from "./origin.js";
import { Store } from "./store.js";
import { FakeGitHub, testConfig } from "./testing.js";

const REPO = "codybontecou/health-md";
const APP = { site: "example.app", reportUrl: "https://example.app/api/experiments/report", tokenEnv: "EXAMPLE_EXPERIMENTS_TOKEN", pages: ["/", "/jobs"], forbiddenPaths: ["app/privacy/", "lib/auth/"] };

function report(action: ExperimentReport["recommendation"]["action"], over: Partial<ExperimentReport> = {}): ExperimentReport {
  return {
    key: "hero-stats-2026-12", title: "Homepage hero: subhead or live stat line", status: "running", startedAt: "2026-12-09T00:00:00Z", plannedEnd: "2026-12-24T00:00:00Z",
    exposurePath: "/", labels: { control: "Subhead (current)", variant: "Stat line" },
    arms: { control: { sessions: 300 }, variant: { sessions: 310 } },
    metrics: [
      { key: "openedJob", label: "Opened a job", primary: true, verdict: "no-clear-difference", control: { count: 72, rate: 0.24 }, variant: { count: 81, rate: 0.261 }, probabilityVariantBetter: 0.72 },
      { key: "applyClicks", label: "Clicked apply", primary: false, verdict: "not-enough-data", control: { count: 40, rate: 0.13 }, variant: { count: 44, rate: 0.14 }, probabilityVariantBetter: 0.6 },
    ],
    recommendation: { action, reason: "test" },
    ...over,
  };
}

function setup(reports: unknown[], design: unknown = null, opts: { token?: string; autoApprove?: boolean } = {}) {
  const config = testConfig();
  config.experiments = { autoApprove: opts.autoApprove ?? true };
  for (const policy of Object.values(config.repos)) delete policy.experiments;
  config.repos[REPO].experiments = APP;
  const store = new Store(":memory:");
  const github = new FakeGitHub();
  const posted: string[] = [];
  const prompts: { prompt: string; system: string; allowedTools: string[] }[] = [];
  const fetched: { url: string; token: string }[] = [];
  let now = new Date("2026-12-10T12:00:00Z");
  const queue = [...reports];
  const experiments = new Experiments({
    config, store, github,
    repo: () => ({ sync: async () => "c".repeat(40), checkoutAt: async () => "/w/repo", removeWorkspace: async () => undefined }),
    agent: async input => { prompts.push(input); return { output: design }; },
    notify: async text => { posted.push(text); },
    fetchReport: async (url, token) => { fetched.push({ url, token }); const next = queue.length > 1 ? queue.shift() : queue[0]; if (next instanceof Error) throw next; return next; },
    env: name => name === APP.tokenEnv ? (opts.token ?? "t".repeat(40)) : undefined,
    now: () => now,
  });
  return { experiments, config, store, github, posted, prompts, fetched, setNow: (d: Date) => { now = d; } };
}

const DESIGN = {
  summary: "The jobs page is the busiest after the homepage.",
  experiment: { key: "jobs-pay-first-2026-12", title: "Jobs: pay before brand", hypothesis: "Pay first helps creators pick.", change: "Show per-video pay as the first line of each row.", exposurePath: "/jobs", primaryMetric: "openedJob", files: ["components/job-board/feed-view.tsx"], why: "Most apply clicks start on /jobs." },
};

test("config: an experiments block needs a host, an https report URL, a token name and pages", () => {
  const config = testConfig();
  config.experiments = {};
  config.repos[REPO].experiments = APP;
  assert.doesNotThrow(() => validateConfig(config));
  config.repos[REPO].experiments = { ...APP, reportUrl: "http://example.app/r" };
  assert.throws(() => validateConfig(config), /reportUrl/);
  config.repos[REPO].experiments = { ...APP, pages: ["jobs"] };
  assert.throws(() => validateConfig(config), /pages/);
  config.repos[REPO].experiments = { ...APP, tokenEnv: "lower" };
  assert.throws(() => validateConfig(config), /tokenEnv/);
});

test("parseReport refuses a report without a key or a known recommendation", () => {
  assert.equal(parseReport(report("continue")).key, "hero-stats-2026-12");
  assert.throws(() => parseReport({ ...report("continue"), key: "Bad Key" }), /key/);
  assert.throws(() => parseReport({ ...report("continue"), recommendation: { action: "merge-everything", reason: "" } }), /recommendation/);
  assert.match(summaryLine(report("continue")), /Opened a job: control 24\.0% \(72\/300\) · variant 26\.1% \(81\/310\) · 72\.0% variant better/);
});

test("while running it posts one line a day with the token, and files nothing", async () => {
  const { experiments, posted, fetched, github, setNow } = setup([report("continue")]);
  await experiments.tick();
  assert.deepEqual(fetched, [{ url: APP.reportUrl, token: "t".repeat(40) }]);
  assert.equal(posted.length, 1);
  assert.match(posted[0], /hero-stats-2026-12.*Rule: `continue`/);
  assert.equal(github.issues.size, 0);
  assert.equal((await experiments.tick()).repo, null, "not due again for everyHours");
  setNow(new Date("2026-12-10T19:00:00Z"));
  await experiments.tick();
  assert.equal(posted.length, 1, "the same day isn't posted twice");
  setNow(new Date("2026-12-11T19:00:00Z"));
  await experiments.tick();
  assert.equal(posted.length, 2);
});

test("the rule's ship decision files one approved issue with the numbers, once", async () => {
  const { experiments, github, posted } = setup([report("ship-variant")]);
  const { snapshot } = await experiments.tick(true);
  assert.equal(snapshot?.filed.length, 1);
  const issue = [...github.issues.values()][0];
  assert.match(issue.title, /^Ship experiment hero-stats-2026-12: keep "Stat line"/);
  assert.deepEqual(issue.labels, ["isobot:ready", "isobot:auto", "experiment"]);
  assert.match(issue.body ?? "", /\*\*Opened a job\*\* \(decides\) \| 24\.0% \(72\) \| 26\.1% \(81\)/);
  assert.match(issue.body ?? "", /<!-- isobot:experiment:decision:hero-stats-2026-12-ship-variant -->/);
  assert.equal(experimentTask(issue.body)?.startsWith("## Experiment rules"), true);
  assert.equal(issueOrigin({ title: issue.title, body: issue.body, labels: issue.labels, author: "isobot[bot]" }, "codybontecou"), "experiment");
  assert.match(posted[0], /ship the variant/);
  await experiments.tick(true);
  assert.equal(github.issues.size, 1, "not filed twice");
});

test("harm stops the test; without autoApprove the issue waits for the owner", async () => {
  const { experiments, github } = setup([report("stop-keep-control", { metrics: [{ ...report("continue").metrics[0], verdict: "control-likely-better" }] })], null, { autoApprove: false });
  await experiments.tick(true);
  const issue = [...github.issues.values()][0];
  assert.match(issue.title, /^End experiment hero-stats-2026-12: keep "Subhead \(current\)"/);
  assert.deepEqual(issue.labels, ["isobot:proposed", "experiment"]);
  assert.match(issue.body ?? "", /\*\*Do:\*\* keep control/);
});

test("once it has ended and nothing is open, the agent designs the next one and it's filed", async () => {
  const { experiments, github, prompts, posted } = setup([report("ship-variant"), report("none", { status: "ended" })], DESIGN);
  await experiments.tick(true); // ship decision
  [...github.issues.values()][0].state = "closed"; // merged and deployed
  await experiments.tick(true);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].system, /docs\/experiments\.md/);
  assert.deepEqual(prompts[0].allowedTools, ["Read", "Grep", "Glob", "WebFetch(domain:example.app)"]);
  assert.match(prompts[0].prompt, /hero-stats-2026-12 \(Homepage hero.*ship-variant/, "past results reach the agent");
  const filed = [...github.issues.values()].find(i => i.title.startsWith("Experiment jobs-pay-first-2026-12"));
  assert.ok(filed);
  assert.deepEqual(filed!.labels, ["isobot:ready", "isobot:auto", "experiment"]);
  assert.ok(filed!.body?.includes(`${EXPERIMENT_MARKER}design:`));
  assert.match(posted.at(-1)!, /Next experiment/);
  await experiments.tick(true);
  assert.equal(prompts.length, 1, "an open experiment issue stops another design");
});

test("the runner's guards refuse a design outside the bounds", () => {
  const ok = checkDesign(DESIGN, APP, ["openedJob"], ["hero-stats-2026-12"]);
  assert.equal(ok.design?.key, "jobs-pay-first-2026-12");
  const refused = (over: Record<string, unknown>) => checkDesign({ ...DESIGN, experiment: { ...DESIGN.experiment, ...over } }, APP, ["openedJob"], ["hero-stats-2026-12"]).refused;
  assert.match(refused({ exposurePath: "/dashboard" }) ?? "", /isn't in experiments\.pages/);
  assert.match(refused({ primaryMetric: "revenue" }) ?? "", /isn't one the report measures/);
  assert.match(refused({ key: "hero-stats-2026-12" }) ?? "", /used before/);
  assert.match(refused({ key: "No Date" }) ?? "", /kebab-case/);
  assert.match(refused({ files: ["app/privacy/page.tsx"] }) ?? "", /app\/privacy\//);
  assert.equal(checkDesign({ summary: "nothing", experiment: null }, APP, ["openedJob"], []).design, null);
});

test("a refused or empty design is posted and retried after the cooldown, not every look", async () => {
  const { experiments, prompts, posted, setNow } = setup([report("none", { status: "ended" })], { ...DESIGN, experiment: { ...DESIGN.experiment, exposurePath: "/admin" } });
  await experiments.tick(true);
  assert.match(posted.at(-1)!, /refused by isobot's guards/);
  setNow(new Date("2026-12-10T20:00:00Z"));
  await experiments.tick(true);
  assert.equal(prompts.length, 1, "same day: no second design");
  setNow(new Date("2026-12-11T20:00:00Z"));
  await experiments.tick(true);
  assert.equal(prompts.length, 2);
});

test("a paused experiment gets neither decisions nor designs", async () => {
  const { experiments, github, prompts } = setup([report("none", { status: "paused" })], DESIGN);
  await experiments.tick(true);
  assert.equal(github.issues.size, 0);
  assert.equal(prompts.length, 0);
});

test("a missing token or a failing endpoint is posted once and kept for the check-in", async () => {
  const { experiments, posted } = setup([new Error("https://example.app/api/experiments/report answered 401")]);
  await experiments.tick(true);
  await experiments.tick(true);
  assert.equal(posted.length, 1);
  assert.match(posted[0], /couldn't run: .*401/);
  assert.match(experiments.checkIn().flags[0], /failing/);
  const missing = setup([report("continue")], null, { token: "" });
  await missing.experiments.tick(true);
  assert.match(missing.posted[0], /EXAMPLE_EXPERIMENTS_TOKEN isn't set/);
});
