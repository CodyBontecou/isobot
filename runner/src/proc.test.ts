import assert from "node:assert/strict";
import { test } from "node:test";
import { PauseClock, jobReviewCloudflareEnv, run, workerEnv } from "./proc.js";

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

test("the job review's Cloudflare credentials reach its commands as Wrangler's, and nothing else's", () => {
  const base = { PATH: "/bin", HOME: "/h", ISOBOT_JOB_REVIEW_CLOUDFLARE_API_TOKEN: "tok", ISOBOT_JOB_REVIEW_CLOUDFLARE_ACCOUNT_ID: "acc" };
  const env = workerEnv(jobReviewCloudflareEnv(base), base);
  assert.equal(env.CLOUDFLARE_API_TOKEN, "tok");
  assert.equal(env.CLOUDFLARE_ACCOUNT_ID, "acc");
  assert.equal(env.ISOBOT_JOB_REVIEW_CLOUDFLARE_API_TOKEN, undefined);
  assert.equal(workerEnv({}, base).CLOUDFLARE_API_TOKEN, undefined);
  // A Mac without them keeps using its Wrangler login: no empty CLOUDFLARE_API_TOKEN.
  assert.equal("CLOUDFLARE_API_TOKEN" in workerEnv(jobReviewCloudflareEnv({ PATH: "/bin" }), { PATH: "/bin" }), false);
});
