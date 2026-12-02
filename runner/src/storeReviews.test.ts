import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfig } from "./config.js";
import { Store } from "./store.js";
import { rejected, StoreReviewWatch, type ReviewSubmission } from "./storeReviews.js";
import { FakeGitHub, testConfig } from "./testing.js";

const HEALTH = "6757763969";

function setup() {
  const config = testConfig();
  const repo = config.appStore!.apps[HEALTH];
  config.appStore!.apps = { [HEALTH]: repo };
  const store = new Store(":memory:");
  const github = new FakeGitHub();
  const posted: string[] = [];
  let now = new Date("2026-12-02T10:00:00Z");
  let history: ReviewSubmission[] = [];
  const calls: string[][] = [];
  const watch = new StoreReviewWatch({
    config, store, github,
    asc: async args => { calls.push(args); return { ok: true, stdout: JSON.stringify(history), stderr: "" }; },
    notify: async text => { posted.push(text); },
    now: () => now,
  });
  const [owner, name] = repo.split("/");
  return {
    watch, github, posted, calls, owner, name,
    set: (h: ReviewSubmission[]) => { history = h; },
    at: (iso: string) => { now = new Date(iso); },
  };
}

const REJECTED: ReviewSubmission = { submissionId: "sub-1", versionString: "4.1.0", platform: "IOS", state: "UNRESOLVED_ISSUES", items: [{ state: "REJECTED", type: "appStoreVersion" }] };

test("rejected reads the submission state, the derived outcome and the items", () => {
  assert.equal(rejected(REJECTED), true);
  assert.equal(rejected({ submissionId: "a", state: "COMPLETE", outcome: "rejected" }), true);
  assert.equal(rejected({ submissionId: "b", state: "COMPLETE", items: [{ state: "REJECTED" }] }), true);
  assert.equal(rejected({ submissionId: "c", state: "COMPLETE", outcome: "approved", items: [{ state: "APPROVED" }] }), false);
  assert.equal(rejected({ submissionId: "d", state: "WAITING_FOR_REVIEW" }), false);
});

test("a rejection without a fix issue reaches the owner once, after the grace period", async () => {
  const t = setup();
  t.set([REJECTED]);
  assert.deepEqual((await t.watch.tick(true)).missing, []);
  t.at("2026-12-02T12:30:00Z");
  assert.deepEqual((await t.watch.tick(true)).missing, []);
  t.at("2026-12-02T13:30:00Z");
  const { missing } = await t.watch.tick(true);
  assert.equal(missing.length, 1);
  assert.match(missing[0], /4\.1\.0 \(IOS\), submission sub-1/);
  assert.equal(t.posted.length, 1);
  assert.match(t.posted[0], /App Review rejected/);
  t.at("2026-12-02T18:00:00Z");
  assert.deepEqual((await t.watch.tick(true)).missing, []);
  assert.equal(t.posted.length, 1);
});

test("an open issue with the submission's marker counts as filed", async () => {
  const t = setup();
  t.set([REJECTED]);
  await t.watch.tick(true);
  t.github.add(t.owner, t.name, 7, "Fix the App Review rejection", ["isobot:ready"], "Guideline 2.1\n<!-- store-review:appstore:sub-1 -->");
  t.at("2026-12-02T20:00:00Z");
  assert.deepEqual((await t.watch.tick(true)).missing, []);
  assert.equal(t.posted.length, 0);
});

test("approved submissions and the hourly limit cost nothing", async () => {
  const t = setup();
  t.set([{ submissionId: "ok", state: "COMPLETE", outcome: "approved" }]);
  await t.watch.tick();
  await t.watch.tick();
  assert.equal(t.calls.length, 1);
  assert.deepEqual(t.calls[0], ["review", "history", "--app", HEALTH, "--limit", "10", "--output", "json"]);
  assert.equal(t.posted.length, 0);
});

test("storeReviews false turns the watcher off; anything but a boolean is refused", () => {
  const t = setup();
  const config = testConfig();
  config.storeReviews = false;
  assert.equal(new StoreReviewWatch({ config, store: new Store(":memory:"), github: t.github, asc: async () => ({ ok: true, stdout: "[]", stderr: "" }), notify: async () => undefined }).enabled(), false);
  assert.equal(t.watch.enabled(), true);
  const bad = testConfig() as unknown as Record<string, unknown>;
  bad.storeReviews = "yes";
  assert.throws(() => validateConfig(bad as never), /storeReviews must be true or false/);
});
