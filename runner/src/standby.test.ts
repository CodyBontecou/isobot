import assert from "node:assert/strict";
import { test } from "node:test";
import { AutoBuilds, CONTROL_GONE_MS, QUIET_MS, RELY_ON_MAC_MS, Standby } from "./standby.js";

const T = Date.UTC(2026, 11, 26);
const lease = (holder: string, until: number) => ({ lease: { holder, epoch: 1, until, yieldTo: null } });

test("the container leaves only once a Mac has led for a while and its own work is done", () => {
  let now = T;
  const standby = new Standby("control", () => now);
  const mac = (done: boolean) => standby.tick(lease("mini", now + 60_000), done);
  assert.equal(standby.tick({ lease: null }, true), null, "no Mac: it stays");
  assert.equal(mac(true), null);
  now += RELY_ON_MAC_MS - 1;
  assert.equal(mac(true), null);
  assert.equal(standby.leaving, false);
  now += 1;
  assert.equal(mac(false), "leave");
  now += 60 * 60_000;
  assert.equal(mac(false), null, "a build or a CI wait still runs: it doesn't cut it short");
  assert.equal(mac(true), null);
  now += QUIET_MS;
  assert.equal(standby.tick(null, true), null, "an unanswered look decides nothing");
  assert.equal(mac(true), "exit");
});

test("a Mac that goes away again keeps the container, and its wait starts over", () => {
  let now = T;
  const standby = new Standby("control", () => now);
  standby.tick(lease("mini", now + 60_000), false);
  now += RELY_ON_MAC_MS;
  assert.equal(standby.tick(lease("mini", now + 60_000), false), "leave");
  assert.equal(standby.tick(lease("mini", now - 1), true), "stay", "its lease ran out");
  assert.equal(standby.leaving, false);
  assert.equal(standby.tick(lease("mini", now + 60_000), true), null);
});

test("ISOBOT_BUILDS=auto follows the container, and sits out a deploy's restart", () => {
  let now = T;
  const auto = new AutoBuilds(() => now);
  assert.equal(auto.now(null), "parity", "not known yet");
  assert.equal(auto.now("control"), "parity");
  assert.equal(auto.now("mini"), "parity");
  now += CONTROL_GONE_MS - 1;
  assert.equal(auto.now("mini"), "parity");
  assert.equal(auto.now("control"), "parity", "back after a deploy");
  assert.equal(auto.now("mini"), "parity");
  now += CONTROL_GONE_MS;
  assert.equal(auto.now("MacBook-Pro"), "on");
  assert.equal(auto.now("control"), "parity", "switched back to always on: at once");
});

test("ISOBOT_BUILDS=auto is settled only once the container is known to lead, or to be gone", () => {
  let now = T;
  const auto = new AutoBuilds(() => now);
  assert.equal(auto.settled(null), false, "just started");
  assert.equal(auto.settled("mini"), false, "the container may only be restarting");
  now += CONTROL_GONE_MS;
  assert.equal(auto.settled("mini"), true);
  assert.equal(auto.settled("control"), true);
  assert.equal(auto.settled(null), false);
});
