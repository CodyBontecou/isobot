import assert from "node:assert/strict";
import { test } from "node:test";
import { PauseClock, run } from "./proc.js";

test("a pause clock adds up pauses, counts overlapping ones once and stops at its cap", () => {
  let now = 0;
  const clock = new PauseClock(50, () => now);
  const a = clock.start();
  now = 10;
  const b = clock.start();
  now = 20;
  a();
  assert.equal(clock.pausedMs(), 20, "still paused while b is open");
  now = 30;
  b();
  b();
  assert.equal(clock.pausedMs(), 30);
  now = 100;
  assert.equal(clock.pausedMs(), 30, "no pause open, no time added");
  clock.start();
  now = 200;
  assert.equal(clock.pausedMs(), 50, "capped");
});

test("time spent paused doesn't count against a run's timeout", async () => {
  const pauses = new PauseClock();
  const end = pauses.start();
  setTimeout(end, 1_500);
  // 1.2 s timeout, 1.5 s paused, a 2 s command: it only finishes because the pause moved the deadline out.
  const kept = await run("/bin/sh", ["-c", "sleep 2"], { cwd: "/", timeoutMs: 1_200, pauses });
  assert.equal(kept.timedOut, false);
  assert.equal(kept.code, 0);
  const killed = await run("/bin/sh", ["-c", "sleep 2"], { cwd: "/", timeoutMs: 1_200 });
  assert.equal(killed.timedOut, true);
});
