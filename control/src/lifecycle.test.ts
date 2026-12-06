import assert from "node:assert/strict";
import { test } from "node:test";
import { BOOT_GRACE_MS, CRASH_PAUSE_MS, decideStart, PLANNED_STOP, runnerEnv, type RunnerState, started } from "./lifecycle.js";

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
