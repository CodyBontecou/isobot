import assert from "node:assert/strict";
import { test } from "node:test";
import { pingHeartbeat, onBattery, shownHeartbeat } from "./ops.js";

test("the external heartbeat pings with POST and never throws", async () => {
  const seen: string[] = [];
  const ok = (async (url: string, init?: RequestInit) => { seen.push(`${init?.method} ${url}`); return new Response("OK"); }) as typeof fetch;
  assert.equal(await pingHeartbeat("https://hc.example/ping/abc", ok), true);
  assert.deepEqual(seen, ["POST https://hc.example/ping/abc"]);
  assert.equal(await pingHeartbeat("https://hc.example/x", (async () => new Response("no", { status: 404 })) as typeof fetch), false);
  assert.equal(await pingHeartbeat("https://hc.example/x", (async () => { throw new Error("offline"); }) as typeof fetch), false);
});

test("onBattery reads pmset, at most once a minute, and treats a failed read as on power", () => {
  const battery = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t80%; discharging";
  const power = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t80%; charged";
  assert.equal(onBattery(1_000_000, () => battery), true);
  assert.equal(onBattery(1_030_000, () => power), true, "cached for a minute");
  assert.equal(onBattery(1_070_000, () => power), false);
  assert.equal(onBattery(1_200_000, () => { throw new Error("no pmset"); }), false);
});

test("shownHeartbeat keeps a fresh local heartbeat and falls back to the leader's ping", async () => {
  const now = Date.parse("2026-12-06T10:00:00Z");
  const beat = (at: string) => ({ at, pid: 1, activeJobs: [], queued: 0, buildsPausedUntil: null, manuallyPaused: false, lastTriageAt: null, lastCycleError: null });
  const fresh = beat("2026-12-06T09:59:50Z");
  const old = beat("2026-12-02T23:55:00Z");
  let asked = 0;
  const watchdog = async () => { asked++; return { lastPing: now - 5000, lease: { holder: "mini" } }; };
  assert.equal(await shownHeartbeat(fresh, 90_000, watchdog, now), fresh);
  assert.equal(asked, 0, "a fresh local heartbeat doesn't ask the watchdog");
  const remote = await shownHeartbeat(old, 90_000, watchdog, now);
  assert.equal(remote?.at, "2026-12-06T09:59:55.000Z");
  assert.equal(remote?.runner, "mini");
  assert.equal((await shownHeartbeat(null, 90_000, watchdog, now))?.runner, "mini");
  assert.equal(await shownHeartbeat(old, 90_000, null, now), old, "no watchdog: the local one");
  assert.equal(await shownHeartbeat(old, 90_000, async () => { throw new Error("offline"); }, now), old, "unreachable: the local one");
  assert.equal(await shownHeartbeat(old, 90_000, async () => ({ lastPing: null }), now), old);
});
