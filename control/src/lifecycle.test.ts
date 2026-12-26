import assert from "node:assert/strict";
import { test } from "node:test";
import { BOOT_GRACE_MS, cloudHolder, CRASH_PAUSE_MS, decideStandby, decideStart, PLANNED_STOP, runnerEnv, runnerFiles, type RunnerState, started, UNCOVERED_MS, UNKNOWN_MS, watchdogToken } from "./lifecycle.js";

const T = Date.UTC(2026, 11, 4, 12);
const fresh: RunnerState = { startedAt: null, starts: 0, lastReason: null, exitedAt: null, lastExit: null, recentStarts: [] };

test("starts when it isn't running, not twice while it comes up, and brakes a crash loop", () => {
  assert.deepEqual(decideStart(fresh, false, T), { start: true, reason: "first start" });
  assert.equal(decideStart(fresh, true, T).start, false);
  let state = started(fresh, T, "first start");
  assert.equal(decideStart(state, false, T + 30_000).reason, "starting");
  assert.equal(decideStart(state, false, T + BOOT_GRACE_MS + 1).start, true);
  state = { ...state, exitedAt: T + 10_000, lastExit: "exited" };
  assert.match(decideStart(state, false, T + 20_000).reason, /not running \(exited\)/, "an exit ends the grace");
  let now = T;
  state = fresh;
  for (let i = 0; i < 5; i++) {
    state = { ...started(state, now, "x"), exitedAt: now + 1000, lastExit: "exited" };
    now += 60_000;
  }
  assert.match(decideStart(state, false, now).reason, /crash loop/);
  assert.equal(decideStart(state, false, now - 60_000 + CRASH_PAUSE_MS).start, true);
  assert.deepEqual(decideStart({ ...state, lastExit: PLANNED_STOP }, false, now), { start: true, reason: "restart" }, "restarts after deploys aren't crashes");
});

test("runnerEnv appends RUNNER_ENV_EXTRA after RUNNER_ENV, when set", () => {
  assert.equal(runnerEnv({ RUNNER_ENV: "A=1\nB=2" }), "A=1\nB=2");
  assert.equal(runnerEnv({ RUNNER_ENV: "A=1", RUNNER_ENV_EXTRA: "OPENROUTER_API_KEY=k" }), "A=1\nOPENROUTER_API_KEY=k");
  assert.equal(runnerEnv({ RUNNER_ENV: "A=1", RUNNER_ENV_EXTRA: "  " }), "A=1");
});

test("runnerEnv appends every RUNNER_ENV_<NAME> secret by name, so the app's keys need no retyped RUNNER_ENV", () => {
  assert.equal(runnerEnv({ RUNNER_ENV: "A=1", RUNNER_ENV_GITHUB_APP: "G=1", RUNNER_ENV_EXTRA: "E=1", RUNNER_FILES: "{}", OTHER: "x" }), "A=1\nE=1\nG=1");
});

test("runnerFiles merges RUNNER_FILES_<NAME> into RUNNER_FILES and skips one that isn't JSON", () => {
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  assert.deepEqual(runnerFiles({}), { json: undefined, skipped: [] });
  assert.deepEqual(runnerFiles({ RUNNER_FILES: JSON.stringify({ ".asc/a": b64("a") }) }), { json: JSON.stringify({ ".asc/a": b64("a") }), skipped: [] });
  const merged = runnerFiles({
    RUNNER_FILES: JSON.stringify({ ".asc/a": b64("a") }),
    RUNNER_FILES_GITHUB_APP: JSON.stringify({ ".config/isobot/github-apps/isobot/private-key.pem": b64("k") }),
    RUNNER_FILES_BROKEN: "not json",
  });
  assert.deepEqual(JSON.parse(merged.json!), { ".asc/a": b64("a"), ".config/isobot/github-apps/isobot/private-key.pem": b64("k") });
  assert.deepEqual(merged.skipped, ["RUNNER_FILES_BROKEN"]);
});

test("on standby it starts only once no Mac has led for a while, or the watchdog stays silent", () => {
  assert.deepEqual(decideStandby({ since: 1, unknown: false }, "mini", T), { uncovered: null, start: false, reason: "standby: mini leads" });
  const first = decideStandby(null, null, T);
  assert.equal(first.start, false);
  assert.equal(decideStandby(first.uncovered, null, T + UNCOVERED_MS - 1).start, false);
  assert.equal(decideStandby(first.uncovered, null, T + UNCOVERED_MS).start, true);
  const silent = decideStandby(first.uncovered, undefined, T + UNCOVERED_MS);
  assert.equal(silent.start, false, "not knowing is timed on its own");
  assert.equal(decideStandby(silent.uncovered, undefined, T + UNCOVERED_MS + UNKNOWN_MS).start, true);
});

test("the cloud lane's holder counts only while its lease runs", () => {
  assert.equal(cloudHolder({ leases: { cloud: { holder: "mini", until: T + 1 } } }, T), "mini");
  assert.equal(cloudHolder({ leases: { cloud: { holder: "mini", until: T } } }, T), null);
  assert.equal(cloudHolder({}, T), null);
});

test("watchdogToken reads the heartbeat URL, the last one winning", () => {
  assert.equal(watchdogToken("A=1\nISOBOT_HEARTBEAT_URL=https://w.example/ping/one\nB=2"), "one");
  assert.equal(watchdogToken('ISOBOT_HEARTBEAT_URL="https://w.example/ping/one/"\nISOBOT_HEARTBEAT_URL=https://w.example/ping/two'), "two");
  assert.equal(watchdogToken("#ISOBOT_HEARTBEAT_URL=https://w.example/ping/x"), null);
});
