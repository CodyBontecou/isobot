import assert from "node:assert/strict";
import { test } from "node:test";
import { claim, mayWrite, release, validRows, HISTORY_PUSH_LIMIT, validHistory } from "./coord.js";

const T = Date.UTC(2026, 10, 28, 12);
const TTL = 90_000;

test("the first runner to ask leads; the other waits until the lease runs out", () => {
  const first = claim(null, { runnerId: "laptop", preferred: false }, T, TTL);
  assert.equal(first.leading, true);
  assert.deepEqual(first.lease, { holder: "laptop", epoch: 1, until: T + TTL, preferred: false, yieldTo: null });

  const other = claim(first.lease, { runnerId: "builder", preferred: false }, T + 1000, TTL);
  assert.equal(other.leading, false);
  assert.equal(other.lease, first.lease, "a non-preferred runner changes nothing");

  const renewed = claim(first.lease, { runnerId: "laptop", preferred: false }, T + 20_000, TTL);
  assert.equal(renewed.lease.until, T + 20_000 + TTL);
  assert.equal(renewed.lease.epoch, 1, "renewing keeps the epoch");

  const takeover = claim(renewed.lease, { runnerId: "builder", preferred: false }, T + 20_000 + TTL, TTL);
  assert.equal(takeover.leading, true);
  assert.equal(takeover.lease.holder, "builder");
  assert.equal(takeover.lease.epoch, 2);
});

test("a preferred runner asks the holder to hand over, and gets the lease straight from it", () => {
  const held = claim(null, { runnerId: "laptop", preferred: false }, T, TTL).lease;
  const asked = claim(held, { runnerId: "mini", preferred: true }, T + 1000, TTL);
  assert.equal(asked.leading, false);
  assert.equal(asked.lease.yieldTo, "mini");

  const holderSees = claim(asked.lease, { runnerId: "laptop", preferred: false }, T + 5000, TTL);
  assert.equal(holderSees.lease.yieldTo, "mini", "the holder learns someone is waiting");

  const handed = release(holderSees.lease, "laptop", 1, T + 6000, TTL)!;
  assert.deepEqual(handed, { holder: "mini", epoch: 2, until: T + 6000 + TTL, preferred: true, yieldTo: null });
  assert.equal(claim(handed, { runnerId: "mini", preferred: true }, T + 7000, TTL).leading, true);
  assert.equal(claim(handed, { runnerId: "laptop", preferred: false }, T + 7000, TTL).leading, false, "the old holder can't win it back");
});

test("a preferred runner that stopped asking is forgotten", () => {
  const held = claim(null, { runnerId: "laptop", preferred: false }, T, TTL).lease;
  const asked = claim(held, { runnerId: "mini", preferred: true }, T, TTL).lease;
  const later = claim(asked, { runnerId: "laptop", preferred: false }, T + TTL + 1, TTL).lease;
  assert.equal(later.yieldTo, null);
  const left = release(asked, "laptop", 1, T + TTL + 1, TTL)!;
  assert.equal(left.until, 0, "released to nobody rather than to a runner that went away");
});

test("two preferred runners don't take the lease from each other", () => {
  const held = claim(null, { runnerId: "mini", preferred: true }, T, TTL).lease;
  assert.equal(claim(held, { runnerId: "studio", preferred: true }, T + 1000, TTL).lease.yieldTo, null);
});

test("release by someone else, or under an old epoch, changes nothing; a plain release frees the lease", () => {
  const held = claim(null, { runnerId: "laptop", preferred: false }, T, TTL).lease;
  assert.equal(release(held, "mini", 1, T, TTL), held);
  assert.equal(release(held, "laptop", 0, T, TTL), held);
  const freed = release(held, "laptop", 1, T, TTL)!;
  assert.equal(freed.until, 0);
  const next = claim(freed, { runnerId: "mini", preferred: false }, T + 1, TTL);
  assert.equal(next.leading, true);
  assert.equal(next.lease.epoch, 2);
});

test("only the current holder, under its epoch, before the lease runs out, may write", () => {
  const held = claim(null, { runnerId: "laptop", preferred: false }, T, TTL).lease;
  assert.equal(mayWrite(held, "laptop", 1, T + 1000), true);
  assert.equal(mayWrite(held, "laptop", 1, T + TTL), false, "expired");
  assert.equal(mayWrite(held, "laptop", 0, T + 1000), false, "old epoch");
  assert.equal(mayWrite(held, "mini", 1, T + 1000), false);
  assert.equal(mayWrite(null, "laptop", 1, T), false);
});

test("shared rows are checked before they're stored", () => {
  assert.equal(validRows([{ table: "cursors", key: "chat:state", value: "{}" }, { table: "seen", key: "triage\u001fx", value: null }]), true);
  assert.equal(validRows([{ table: "jobs", key: "x", value: "y" }]), false);
  assert.equal(validRows([{ table: "cursors", key: "", value: "y" }]), false);
  assert.equal(validRows([{ table: "cursors", key: "k", value: 3 }]), false);
  assert.equal(validRows({}), false);
});

test("history rows: jobs and events as JSON strings, within size limits", () => {
  const row = { kind: "job", key: "o/r#1", at: "2026-12-01T00:00:00Z", value: "{}" };
  assert.ok(validHistory([row, { ...row, kind: "event", key: "42" }]));
  assert.ok(!validHistory([{ ...row, kind: "cursor" }]));
  assert.ok(!validHistory([{ ...row, value: "x".repeat(20_001) }]));
  assert.ok(!validHistory([{ ...row, key: "" }]));
  assert.ok(!validHistory(Array.from({ length: HISTORY_PUSH_LIMIT + 1 }, () => row)));
  assert.ok(!validHistory("nope"));
});

test("lanes: each has its own lease key; a push needs any one lane still held under its epoch", async () => {
  const { leaseKey, mayWriteAny, pushEpochs, isLane } = await import("./coord.js");
  assert.equal(leaseKey("main"), "lease", "main stays where the single lease always was");
  assert.equal(leaseKey("cloud"), "lease:cloud");
  assert.equal(isLane("cloud"), true);
  assert.equal(isLane("moon"), false);
  const main = claim(null, { runnerId: "mini", preferred: true }, T, TTL).lease;
  const cloud = claim(null, { runnerId: "control", preferred: true }, T, TTL).lease;
  assert.equal(mayWriteAny({ main, cloud }, "control", { cloud: 1 }, T + 1), true);
  assert.equal(mayWriteAny({ main, cloud }, "control", { main: 1 }, T + 1), false, "it doesn't hold main");
  assert.equal(mayWriteAny({ main, cloud }, "mini", { main: 1, cloud: 1 }, T + 1), true, "one of them is enough");
  assert.equal(mayWriteAny({ main, cloud }, "control", { cloud: 1 }, T + TTL + 1), false, "lapsed");
  assert.deepEqual(pushEpochs({ epoch: 3 }), { main: 3 }, "an older runner's push is for main");
  assert.deepEqual(pushEpochs({ epochs: { main: 3, cloud: 2 }, epoch: 3 }), { main: 3, cloud: 2 });
  assert.equal(pushEpochs({ epochs: { moon: 1 } }), null);
  assert.equal(pushEpochs({ epoch: "x" }), null);
});

test("the backup takes a lane from an ordinary runner, never from the preferred one", () => {
  const at = 1_000_000;
  const book = claim(null, { runnerId: "MacBook-Pro", preferred: false }, at).lease;
  const asked = claim(book, { runnerId: "mini", preferred: false, backup: true }, at + 1).lease;
  assert.equal(asked.yieldTo, "mini");
  const mini = claim(release(asked, "MacBook-Pro", asked.epoch, at + 2), { runnerId: "mini", preferred: false, backup: true }, at + 3);
  assert.equal(mini.leading, true);
  assert.equal(claim(mini.lease, { runnerId: "MacBook-Pro", preferred: false }, at + 4).lease.yieldTo, null);
  const back = claim(mini.lease, { runnerId: "control", preferred: true }, at + 5).lease;
  assert.equal(back.yieldTo, "control", "the control container gets it back when it's switched on again");
  const control = claim(release(back, "mini", back.epoch, at + 6), { runnerId: "control", preferred: true }, at + 7).lease;
  assert.equal(claim(control, { runnerId: "mini", preferred: false, backup: true }, at + 8).lease.yieldTo, null);
});
