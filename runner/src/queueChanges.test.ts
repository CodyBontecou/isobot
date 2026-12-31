import assert from "node:assert/strict";
import { test } from "node:test";
import { queueSnapshot, type QueueInputs } from "./queue.js";
import { changedJobs, changeText, dropSeen, markSeen, newestFirst, RUNNER_KEY, trackChanges, type QueueChange } from "./queueChanges.js";
import { parseInput, render, tabStatus, type Detail } from "./queueTui.js";
import type { HistoryJob, JobState } from "./store.js";

const NOW = new Date("2026-12-04T12:00:00Z");
const strip = (s: string) => s.replace(/\x1b\[[\d;?]*[A-Za-z]/g, "").replace(/\x1b\][^\x1b\x07]*(\x1b\\|\x07)/g, "");

function job(number: number, state: JobState, fields: Partial<HistoryJob> = {}): HistoryJob {
  return {
    id: `me/app#${number}`, owner: "me", repo: "app", number, title: `Issue ${number}`, state, branch: null, prNumber: null,
    sessionId: null, attempts: 0, lastError: null, notBefore: null, revising: false, kind: "issue",
    createdAt: `2026-12-01T00:0${number % 10}:00Z`, updatedAt: "2026-12-04T11:00:00Z", runner: null, ...fields,
  };
}

function snap(jobs: HistoryJob[], fields: Partial<QueueInputs> = {}, now = NOW) {
  return queueSnapshot({
    now, aliveMs: 90_000, paused: false, pausedUntil: null, followUps: [], retryLine: () => null, jobs,
    heartbeat: { at: new Date(now.getTime() - 30_000).toISOString(), pid: 1, activeJobs: [], queued: 0, buildsPausedUntil: null, manuallyPaused: false, lastTriageAt: null, lastCycleError: null },
    ...fields,
  });
}

const details = (): Detail[] => [];
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

test("trackChanges sees nothing on the first read", () => {
  assert.deepEqual(trackChanges(null, snap([job(1, "queued")]), []), []);
});

test("trackChanges notes new jobs, moves, PRs, jobs that leave and the runner pausing", () => {
  const a = snap([job(1, "queued"), job(2, "building"), job(3, "awaiting_ci")]);
  const b = snap([job(1, "building"), job(3, "pr_open", { prNumber: 12 }), job(4, "queued")], { paused: true }, later(1));
  const log = trackChanges(a, b, []);
  const text = new Map(log.map(c => [c.key, changeText(c)]));
  assert.equal(text.get("me/app#1"), "app#1  queued → building");
  assert.equal(text.get("me/app#2"), "app#2  building → left the queue");
  assert.equal(text.get("me/app#3"), "app#3  waiting for CI → PR #12 open");
  assert.equal(text.get("me/app#4"), "app#4  new → queued");
  assert.equal(text.get(RUNNER_KEY), "isobot  running → paused");
  assert.ok(log.every(c => !c.seen && c.at === b.at));
  assert.deepEqual([...changedJobs(log)].sort(), ["me/app#1", "me/app#3", "me/app#4"], "a job that left has no row to mark");
});

test("trackChanges keeps a job's path until it's seen, and a quiet read changes nothing", () => {
  const a = snap([job(1, "queued")]);
  const b = snap([job(1, "building")], {}, later(1));
  const c = snap([job(1, "failed", { lastError: "boom" })], {}, later(2));
  let log = trackChanges(a, b, []);
  log = trackChanges(b, c, log);
  assert.equal(log.length, 1);
  assert.equal(changeText(log[0]), "app#1  queued → building → failed");
  assert.equal(trackChanges(c, c, log), log);
});

test("markSeen and dropSeen: changes go once the owner has looked and left, or after a while", () => {
  const a = snap([job(1, "queued")]);
  let log = trackChanges(a, snap([job(1, "building")], {}, later(1)), []);
  assert.equal(dropSeen(log, later(2)), log, "unseen changes stay");
  log = markSeen(log, later(2));
  assert.ok(log[0].seen);
  assert.equal(dropSeen(log, later(5), 10 * 60_000).length, 1, "kept a while without focus reports");
  assert.equal(dropSeen(log, later(13), 10 * 60_000).length, 0);
  assert.equal(dropSeen(log, later(3)).length, 0, "leaving the tab drops them at once");
  // A seen job that changes again is unseen again.
  const again = trackChanges(snap([job(1, "building")]), snap([job(1, "failed")], {}, later(3)), log);
  assert.equal(again[0].seen, false);
  assert.equal(changeText(again[0]), "app#1  queued → building → failed");
});

test("render lists what changed on top, newest first, marks the rows and opens a job from its line", () => {
  const a = snap([job(1, "queued"), job(2, "queued")]);
  let log = trackChanges(a, snap([job(1, "building"), job(2, "queued")], {}, later(1)), []);
  const b = snap([job(1, "building"), job(2, "building")], {}, later(3));
  log = trackChanges(snap([job(1, "building"), job(2, "queued")], {}, later(1)), b, log);
  const screen = render(b, { selected: null, expanded: new Set(), scroll: 0 }, { width: 100, height: 30, details, changes: log });
  const text = screen.lines.map(strip);
  const title = text.findIndex(l => l.startsWith("✦ What changed (2)"));
  assert.equal(title, 2, "under the header, after a blank line");
  assert.match(text[3], /✦ app#2 {2}queued → building · 0 min ago · Issue 2/);
  assert.match(text[4], /✦ app#1 {2}queued → building · 2 min ago · Issue 1/);
  assert.equal(screen.hits.find(h => h.row === 3)?.key, "me/app#2", "tapping a change opens its job");
  const row = text.findIndex(l => /^ ✦ +● app#1/.test(l));
  assert.ok(row > 4, "the job's own row is marked ✦");
  assert.deepEqual(screen.items, ["me/app#1", "me/app#2"], "change lines aren't extra stops for ↑/↓");
  const plain = render(b, { selected: null, expanded: new Set(), scroll: 0 }, { width: 100, height: 30, details });
  assert.ok(!plain.lines.map(strip).some(l => l.includes("What changed")));
});

test("tabStatus names the newest unseen change, and goes back to the plain status once seen", () => {
  const a = snap([job(1, "queued"), job(2, "queued")]);
  const b = snap([job(1, "failed"), job(2, "building")], {}, later(1));
  const log = trackChanges(a, b, []);
  const msg = (s: string) => Buffer.from(/msg=([A-Za-z0-9+/=]*)/.exec(s)![1], "base64").toString("utf8");
  const status = tabStatus(b, 0, log);
  assert.match(status, /state=working:app=isobot/);
  assert.equal(msg(status), `✦ ${changeText(newestFirst(log)[0]).replace(/\s+/g, " ")} (+1 more)`);
  assert.equal(msg(tabStatus(b, 0, markSeen(log, later(2)))), "building app#2");
  assert.match(msg(tabStatus(b, 1, log)), /file request/, "a file request still comes first");
});

test("parseInput reads focus reports and c", () => {
  assert.deepEqual(parseInput("\x1b[I\x1b[Oc"), [{ type: "focus", in: true }, { type: "focus", in: false }, { type: "key", key: "clear" }]);
});

// Keep the type import honest for readers: a change is plain data.
const _shape: QueueChange = { key: "k", ref: null, title: null, steps: ["a", "b"], at: NOW.toISOString(), seen: false, seenAt: null };
void _shape;
