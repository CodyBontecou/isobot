import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunnerConfig } from "./config.js";
import type { CheckReport } from "./policy.js";
import { testConfig } from "./testing.js";
import { touchesPaths, TrainGate } from "./trainGate.js";

const REPO = "codybontecou/health-md";
const [OWNER, NAME] = REPO.split("/");
const PR = { number: 711, sha: "a".repeat(40), branch: "isobot/i18n-2026-12-10-abc123" };

function setup(files: string[], outcomes: CheckReport[]) {
  const config: RunnerConfig = testConfig();
  config.repos = { [REPO]: { trainChecks: { paths: ["apps/android/"], commands: ["gradle unit tests"], timeoutMinutes: 30 } } };
  const cursors = new Map<string, string>();
  const logged: string[] = [];
  const store = {
    cursor: (k: string) => cursors.get(k) ?? null,
    setCursor: (k: string, v: string) => { cursors.set(k, v); },
    event: (_job: string | null, kind: string, detail: string | null) => { if (kind === "train_checks") logged.push(detail ?? ""); },
  };
  let now = new Date("2026-12-10T02:00:00Z");
  const runs: { sha: string; branch: string; commands: string[]; timeoutMs: number }[] = [];
  const pending: (() => void)[] = [];
  const gate = new TrainGate({
    config, store,
    github: { pullFiles: async () => files },
    run: async (_o, _r, at, commands, timeoutMs) => {
      runs.push({ ...at, commands, timeoutMs });
      await new Promise<void>(resolve => pending.push(resolve));
      now = new Date(now.getTime() + 171_000);
      return outcomes.shift()!;
    },
    now: () => now,
  });
  /** Lets the running check finish, then lets its bookkeeping settle. */
  const finish = async () => { pending.shift()!(); for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  const events = () => logged;
  return { config, store, gate, runs, finish, events, advance: (ms: number) => { now = new Date(now.getTime() + ms); } };
}

const pass: CheckReport = { configured: true, passed: true, results: [{ command: "gradle unit tests", ok: true, output: "BUILD SUCCESSFUL" }] };
const fail: CheckReport = { configured: true, passed: false, results: [{ command: "gradle unit tests", ok: false, output: "ChangelogParserTest > shipped changelog FAILED\nBUILD FAILED" }] };

test("touchesPaths matches folders and files", () => {
  assert.ok(touchesPaths(["apps/android/app/src/main/res/values-da/strings.xml"], ["apps/android/"]));
  assert.ok(touchesPaths(["apps/android/CHANGELOG.android.md"], ["apps/android"]));
  assert.ok(!touchesPaths(["apps/apple/HealthMd/Localizable.xcstrings", "apps/android-notes.md"], ["apps/android/"]));
});

test("a train PR outside the checked paths, or a repo without train checks, needs nothing", async () => {
  const t = setup(["apps/apple/HealthMd/Localizable.xcstrings"], []);
  assert.deepEqual(await t.gate.check(OWNER, NAME, PR, "i18n"), { state: "none" });
  assert.deepEqual(await t.gate.check("codybontecou", "whereday", PR, "i18n"), { state: "none" });
  assert.equal(t.runs.length, 0);
});

test("a PR touching the paths runs the checks once on its head, timed, and keeps the result", async () => {
  const t = setup(["apps/android/app/src/main/res/values-da/strings.xml"], [pass]);
  assert.deepEqual(await t.gate.check(OWNER, NAME, PR, "i18n"), { state: "running" });
  assert.deepEqual(await t.gate.check(OWNER, NAME, PR, "i18n"), { state: "running" }, "asked again while it runs: no second run");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(t.runs.map(r => [r.sha, r.branch, r.commands, r.timeoutMs]), [[PR.sha, PR.branch, ["gradle unit tests"], 30 * 60_000]]);
  await t.finish();
  assert.deepEqual(await t.gate.check(OWNER, NAME, PR, "i18n"), { state: "pass", seconds: 171, summary: undefined });
  assert.equal(t.runs.length, 1);
  const [started, finished] = t.events();
  assert.match(started, /^codybontecou\/health-md#711 i18n started at aaaaaaaaaaaa \(1 command\(s\), queued 0s\)$/);
  assert.match(finished, /#711 i18n passed in 171s at aaaaaaaaaaaa \(started 2026-12-10T02:00:00\.000Z, finished 2026-12-10T02:02:51\.000Z\)$/);
});

test("failing checks hold the PR with the failing command's output", async () => {
  const t = setup(["apps/android/CHANGELOG.android.md"], [fail]);
  await t.gate.check(OWNER, NAME, PR, "play");
  await new Promise(resolve => setImmediate(resolve));
  await t.finish();
  const result = await t.gate.check(OWNER, NAME, PR, "play");
  assert.equal(result.state, "fail");
  assert.match(result.summary!, /`gradle unit tests`[\s\S]*ChangelogParserTest > shipped changelog FAILED/);
  assert.match(t.events()[1], /#711 play failed in 171s .*: gradle unit tests$/);
});

test("checks that couldn't run (no Mac) are tried again later, not counted as a failure", async () => {
  const noMac: CheckReport = { configured: true, passed: false, results: [{ command: "gradle unit tests", ok: false, output: "relay: no connected Mac took the task in 30 minutes" }] };
  const t = setup(["apps/android/x.xml"], [noMac, pass]);
  await t.gate.check(OWNER, NAME, PR, "i18n");
  await new Promise(resolve => setImmediate(resolve));
  await t.finish();
  assert.deepEqual(await t.gate.check(OWNER, NAME, PR, "i18n"), { state: "running" }, "waiting to retry");
  assert.equal(t.runs.length, 1);
  t.advance(15 * 60_000);
  await t.gate.check(OWNER, NAME, PR, "i18n");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(t.runs.length, 2);
  await t.finish();
  assert.equal((await t.gate.check(OWNER, NAME, PR, "i18n")).state, "pass");
});

test("a run left behind by a restart starts again", async () => {
  const t = setup(["apps/android/x.xml"], [pass]);
  t.store.setCursor(`train-checks:${REPO}:${PR.sha}`, JSON.stringify({ state: "running", sha: PR.sha, pr: PR.number, train: "i18n", instance: "old", queuedAt: "2026-12-10T01:00:00Z", attempts: 1 }));
  assert.deepEqual(await t.gate.check(OWNER, NAME, PR, "i18n"), { state: "running" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(t.runs.length, 1);
  await t.finish();
  assert.equal((await t.gate.check(OWNER, NAME, PR, "i18n")).state, "pass");
});
