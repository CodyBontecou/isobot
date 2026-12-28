import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig, validateConfig } from "./config.js";
import { itemSource } from "./dashboard.js";
import { driftId, ParityAudit, parityRules, parityTask, parseDrifts } from "./parity.js";
import { isParityJob, Store } from "./store.js";
import { FakeGitHub, testConfig } from "./testing.js";

const CSV = {
  title: "Android can't export workouts as CSV", feature: "Export CSV", missingOn: "android", gap: "missing",
  description: "iOS exports workouts to CSV from the Export screen; Android offers Markdown and JSON only.",
  reference: ["apps/apple/HealthMd/Export/CSVExporter.swift:12"], target: ["apps/android/app/src/main/kotlin/export/ExportScreen.kt"],
  spec: "Add CSV to Android's format picker with the same columns and file names.", size: "medium", confidence: 0.9, needsOwner: "",
};
const WIDGET = { ...CSV, title: "iOS lacks the streak widget", feature: "streak-widget", missingOn: "ios", gap: "partial", confidence: 0.85 };
const PAID = { ...CSV, title: "Android has no family plan", feature: "family-plan", needsOwner: "Needs a Play subscription product." };
const WEAK = { ...CSV, title: "Maybe different", feature: "maybe", confidence: 0.5 };

function setup(output: unknown, when = new Date(2026, 11, 9, 3, 0)) {
  const config = testConfig();
  config.parity = { autoApprove: true };
  for (const policy of Object.values(config.repos)) delete policy.parity;
  config.repos["codybontecou/health-md"].parity = { ios: ["apps/apple/HealthMd"], android: ["apps/android"], shared: ["packages/contracts"], manifest: "docs/features/feature-parity.md", notes: "Exports must match." };
  const store = new Store(":memory:");
  const github = new FakeGitHub();
  const inputs: { prompt: string; system: string; allowedTools: string[] }[] = [];
  const posted: string[] = [];
  let now = when;
  let out = output;
  const audit = new ParityAudit({
    config, store, github,
    repo: () => ({ sync: async () => "c".repeat(40), checkoutAt: async () => "/w/repo", removeWorkspace: async () => undefined }),
    agent: async input => { inputs.push(input); return { output: out }; },
    notify: async text => { posted.push(text); },
    now: () => now,
  });
  return { audit, config, store, github, inputs, posted, setNow: (d: Date) => { now = d; }, setOutput: (o: unknown) => { out = o; } };
}

test("shared mode audits only the platform-specific code of one cross-platform app", () => {
  const rules = parityRules("codybontecou/screentime.md", { mode: "shared", ios: ["modules/screen-time/ios"], android: ["modules/screen-time/android"], shared: ["src", "client"], notes: "Data differs by OS." });
  assert.match(rules, /one cross-platform app \(Expo\/React Native\)/);
  assert.match(rules, /The cross-platform app: `src`, `client`\. iOS-only native code: `modules\/screen-time\/ios`\. Android-only native code: `modules\/screen-time\/android`\./);
  assert.match(rules, /Platform\.OS/);
  assert.match(rules, /Never point `target` at the generated ios\/ or android\/ directories/);
  assert.match(rules, /Data differs by OS\./);
  assert.doesNotMatch(rules, /inventory the user-facing features of each app/, "not the two-codebase method");
  assert.match(parityTask("<!-- isobot:parity:0123456789abcdef -->")!, /never create or edit the generated ios\/ and android\/ directories/);
});

test("parseDrifts normalizes features, drops drifts without a side, reference or spec", () => {
  const { drifts, features } = parseDrifts({ summary: "x", features: 41.7, drifts: [CSV, { ...CSV, missingOn: "web" }, { ...CSV, reference: [] }, { ...CSV, spec: "" }, { ...CSV, gap: "?", size: "huge" }] });
  assert.equal(features, 41);
  assert.equal(drifts.length, 2);
  assert.equal(drifts[0].feature, "export-csv");
  assert.equal(drifts[1].gap, "missing");
  assert.equal(drifts[1].size, "medium");
});

test("the rules name both codebases, shared code, the manifest and the owner's notes", () => {
  const rules = parityRules("codybontecou/health-md", { ios: ["apps/apple/HealthMd"], android: ["apps/android"], shared: ["packages/contracts"], manifest: "docs/features/feature-parity.md", notes: "Exports must match." });
  assert.match(rules, /iOS app: `apps\/apple\/HealthMd`\. Android app: `apps\/android`\./);
  assert.match(rules, /Shared code both use: `packages\/contracts`/);
  assert.match(rules, /parity manifest at `docs\/features\/feature-parity\.md`/);
  assert.match(rules, /Exports must match\./);
});

test("a week's audit files drifts, approves the buildable ones, and doesn't refile open ones", async () => {
  const { audit, github, store, inputs, posted, setNow } = setup({ summary: "Close.", features: 40, drifts: [CSV, WIDGET, PAID, WEAK] });
  const { repo, filed } = await audit.tick();
  assert.equal(repo, "codybontecou/health-md");
  assert.equal(filed.length, 3, "the low-confidence drift isn't filed");
  assert.deepEqual(inputs[0].allowedTools, ["Read", "Grep", "Glob"], "read-only");

  const issues = [...github.issues.values()];
  const csv = issues.find(i => i.title === "Android parity: Android can't export workouts as CSV")!;
  assert.deepEqual(csv.labels, ["isobot:ready", "isobot:auto", "parity"]);
  assert.ok(issues.length && issues.every(isParityJob), "parity.maxBuilds knows them by these titles");
  assert.match(csv.body, /\*\*Reference \(iOS, the behaviour to match\):\*\*\n- `apps\/apple\/HealthMd\/Export\/CSVExporter\.swift:12`/);
  assert.match(csv.body, /feature-parity\.md/);
  assert.match(parityTask(csv.body)!, /Feature parity rules/);
  assert.equal(parityTask("an ordinary issue"), null);
  assert.equal(itemSource(csv.body).kind, "parity");
  const widget = issues.find(i => i.title.startsWith("iOS parity:"))!;
  assert.match(widget.body, /Android has and iOS lacks/);
  const paid = issues.find(i => i.title.includes("family plan"))!;
  assert.deepEqual(paid.labels, ["isobot:proposed", "parity"], "drifts that need the owner wait");
  assert.match(paid.body, /Waiting for the owner: Needs a Play subscription product/);
  assert.match(posted[0], /Parity audit.*4 drifts \(3 on Android, 1 on iOS\); opened 3 issues/s);
  assert.equal(store.eventsSince(0).filter(e => e.kind === "parity_issue").length, 3);

  // Same week: nothing to do. Next week: open issues aren't filed again.
  assert.equal((await audit.tick()).repo, null);
  setNow(new Date(2026, 11, 16, 3, 0));
  assert.equal((await audit.tick()).filed.length, 0);
  assert.match(inputs[1].prompt, /Open parity issues/);
  assert.match(posted[1], /none new to file/);
  assert.match(audit.checkIn().lines[0], /\(12-16\): 4 drifts \(3 Android, 1 iOS\)$/);
});

test("a drift closed as not planned is decided for good; one closed as done is refiled after two weeks if still found", async () => {
  const { audit, github, inputs, setNow } = setup({ summary: "", features: 10, drifts: [CSV, WIDGET] });
  await audit.tick();
  const csv = [...github.issues.values()].find(i => i.title.includes("CSV"))!;
  const widget = [...github.issues.values()].find(i => i.title.includes("widget"))!;
  await github.closeIssue("codybontecou", "health-md", csv.number, "not_planned");
  await github.closeIssue("codybontecou", "health-md", widget.number, "completed");

  setNow(new Date(2026, 11, 16, 3, 0));
  assert.equal((await audit.tick()).filed.length, 0, "a week after closing, neither comes back");
  setNow(new Date(2026, 11, 23, 3, 0));
  const { filed } = await audit.tick();
  assert.equal(filed.length, 1, "the widget still isn't there two weeks on, so it's filed again");
  assert.match(filed[0], /streak widget/);
  assert.match(inputs[2].prompt, /owner decided to keep[\s\S]*Android export-csv: Android parity: Android can't export workouts as CSV/);
});

test("one feature listed twice is one issue", async () => {
  const { audit } = setup({ summary: "", features: 10, drifts: [CSV, { ...CSV, title: "CSV export missing on Android" }] });
  assert.equal((await audit.tick()).filed.length, 1);
});

test("issuesPerPass caps the week's new issues, most user-visible (first) first", async () => {
  const many = Array.from({ length: 6 }, (_, i) => ({ ...CSV, title: `Gap ${i}`, feature: `gap-${i}` }));
  const { audit, config } = setup({ summary: "", features: 10, drifts: many });
  config.parity!.issuesPerPass = 2;
  const { filed } = await audit.tick();
  assert.deepEqual(filed.map(f => /Gap (\d)/.exec(f)![1]), ["0", "1"]);
});

test("the audit waits for its weekday and hours, and reports failures", async () => {
  const { audit, store, setNow } = setup({ summary: "", features: 0, drifts: [] }, new Date(2026, 11, 9, 14, 0));
  assert.equal((await audit.tick()).repo, null, "outside the hours");
  setNow(new Date(2026, 11, 9, 3, 0));
  assert.equal((await audit.tick()).repo, "codybontecou/health-md");
  const broken = new ParityAudit({
    ...(audit as unknown as { deps: ConstructorParameters<typeof ParityAudit>[0] }).deps,
    agent: async () => { throw new Error("no structured output"); },
  });
  await broken.tick(true);
  assert.ok(store.cursor("parity:error:codybontecou/health-md"));
  assert.ok(broken.checkIn().flags.some(f => /couldn't run/.test(f)));
});

test("off without the runner-wide block or any repository's parity", () => {
  const { audit, config } = setup({ summary: "", features: 0, drifts: [] });
  delete config.parity;
  assert.equal(audit.enabled(), false);
  config.parity = {};
  delete config.repos["codybontecou/health-md"].parity;
  assert.equal(audit.enabled(), false);
});

test("driftId is the repository, feature and side", () => {
  assert.equal(driftId("codybontecou/Health-md", { feature: "export-csv", missingOn: "android" }), driftId("codybontecou/health-md", { feature: "export-csv", missingOn: "android" }));
  assert.notEqual(driftId("codybontecou/health-md", { feature: "export-csv", missingOn: "android" }), driftId("codybontecou/health-md", { feature: "export-csv", missingOn: "ios" }));
});

test("validateConfig checks the parity blocks, and the live config's are valid", () => {
  assert.doesNotThrow(() => validateConfig(loadConfig()));
  const config = testConfig();
  config.parity = { weekday: 9 };
  assert.throws(() => validateConfig(config), /parity.weekday/);
  config.parity = { repos: ["codybontecou/time.md"] };
  delete config.repos["codybontecou/time.md"].parity;
  assert.throws(() => validateConfig(config), /parity.repos/);
  config.parity = {};
  config.repos["codybontecou/time.md"].parity = { ios: ["../ios"], android: ["android"] };
  assert.throws(() => validateConfig(config), /parity.ios/);
  config.repos["codybontecou/time.md"].parity = { ios: ["ios"], android: [] };
  assert.throws(() => validateConfig(config), /parity.android/);
  config.repos["codybontecou/time.md"].parity = { mode: "shared", ios: ["modules/x/ios"], android: ["modules/x/android"] };
  assert.throws(() => validateConfig(config), /required in shared mode/);
  config.repos["codybontecou/time.md"].parity = { mode: "hybrid" as "shared", ios: ["a"], android: ["b"], shared: ["c"] };
  assert.throws(() => validateConfig(config), /parity.mode/);
});
