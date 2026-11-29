import assert from "node:assert/strict";
import { test } from "node:test";
import { pingHeartbeat, onBattery } from "./ops.js";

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
