import assert from "node:assert/strict";
import { test } from "node:test";
import { cut, formatQueue, programStatus, queueSnapshot, type QueueInputs, type QueueSnapshot } from "./queue.js";
import type { HistoryJob, JobState } from "./store.js";

const NOW = new Date("2026-12-04T12:00:00Z");

function job(number: number, state: JobState, fields: Partial<HistoryJob> = {}): HistoryJob {
  return {
    id: `me/app#${number}`, owner: "me", repo: "app", number, title: `Issue ${number}`, state, branch: null, prNumber: null,
    sessionId: null, attempts: 0, lastError: null, notBefore: null, revising: false, kind: "issue",
    createdAt: `2026-12-0${(number % 3) + 1}T00:00:00Z`, updatedAt: "2026-12-04T11:00:00Z", runner: null, ...fields,
  };
}

function inputs(jobs: HistoryJob[], fields: Partial<QueueInputs> = {}): QueueInputs {
  return {
    now: NOW, aliveMs: 90_000, paused: false, pausedUntil: null, followUps: [], retryLine: () => null, jobs,
    heartbeat: { at: "2026-12-04T11:59:30Z", pid: 1, activeJobs: [], queued: 0, buildsPausedUntil: null, manuallyPaused: false, lastTriageAt: null, lastCycleError: null },
    ...fields,
  };
}

test("queued jobs come in the order the runner starts them: runnable oldest first, then backoff by time", () => {
  const snap = queueSnapshot(inputs([
    job(1, "queued", { createdAt: "2026-12-03T00:00:00Z" }),
    job(2, "queued", { createdAt: "2026-12-01T00:00:00Z" }),
    job(3, "queued", { createdAt: "2026-11-01T00:00:00Z", notBefore: "2026-12-04T13:00:00Z", lastError: "push failed\nmore" }),
    job(4, "queued", { createdAt: "2026-11-02T00:00:00Z", notBefore: "2026-12-04T11:00:00Z" }),
  ]));
  assert.deepEqual(snap.queued.map(j => j.number), [4, 2, 1, 3]);
  assert.equal(snap.queued[3].note, "retry after 13:00: push failed");
});

test("sections, links and the runner's health", () => {
  const snap = queueSnapshot(inputs([
    job(1, "building"),
    job(2, "pr_open", { prNumber: 9, lastError: "Required status check \"CI\" is expected. - https://docs.github.com/articles/about-protected-branches" }),
    job(3, "awaiting_ci", { prNumber: 10 }),
    job(4, "failed", { lastError: "the builder made no changes." }),
    job(5, "failed", { updatedAt: "2026-11-20T00:00:00Z" }),
    job(6, "merged"),
  ], {
    followUps: [{ jobId: "me/app#3", kind: "ci", dueAt: "2026-12-04T12:01:00Z", createdAt: "2026-12-04T11:20:00Z", payload: "{}" }],
    retryLine: j => j.number === 4 ? "auto-retry after 2026-12-04 13:00 UTC (when idle)" : null,
  }));
  assert.equal(snap.runner.alive, true);
  assert.equal(snap.runner.heartbeatAgeSeconds, 30);
  assert.deepEqual(snap.building.map(j => j.number), [1]);
  assert.deepEqual(snap.waiting.map(j => j.number).sort(), [2, 3]);
  assert.equal(snap.waiting.find(j => j.number === 2)!.note, "Required status check \"CI\" is expected.");
  assert.equal(snap.waiting.find(j => j.number === 3)!.note, "waiting for CI for 40 min");
  assert.equal(snap.waiting.find(j => j.number === 3)!.prUrl, "https://github.com/me/app/pull/10");
  // An old failure drops out of the view.
  assert.deepEqual(snap.failed.map(j => j.number), [4]);
  assert.equal(snap.failed[0].note, "the builder made no changes. · auto-retry after 2026-12-04 13:00 UTC (when idle)");
  assert.equal(snap.building[0].issueUrl, "https://github.com/me/app/issues/1");
});

test("a stale or missing heartbeat isn't alive", () => {
  assert.equal(queueSnapshot(inputs([], { heartbeat: null })).runner.alive, false);
  const stale = inputs([]);
  stale.heartbeat!.at = "2026-12-04T11:50:00Z";
  assert.equal(queueSnapshot(stale).runner.alive, false);
});

test("program status: working while building, blocked when paused, error when down", () => {
  const decode = (s: string) => {
    const m = /^\x1b\]7501;state=(\w+):app=isobot:msg=([A-Za-z0-9+/=]*)\x1b\\$/.exec(s);
    assert.ok(m, JSON.stringify(s));
    return { state: m[1], msg: Buffer.from(m[2], "base64").toString("utf8") };
  };
  assert.deepEqual(decode(programStatus(queueSnapshot(inputs([job(1, "building"), job(2, "queued")])))),
    { state: "working", msg: "building app#1, 1 queued" });
  assert.deepEqual(decode(programStatus(queueSnapshot(inputs([job(2, "queued")], { paused: true })))),
    { state: "blocked", msg: "isobot is paused" });
  assert.equal(decode(programStatus(queueSnapshot(inputs([], { heartbeat: null })))).state, "error");
  assert.deepEqual(decode(programStatus(queueSnapshot(inputs([])))), { state: "idle", msg: "queue empty" });
});

test("text view lists each section and fits the width", () => {
  const text = formatQueue(queueSnapshot(inputs([job(1, "building"), job(2, "queued", { title: "x".repeat(200) })], {
    facts: id => id === "me/app#1" ? { origin: "crash", at: "", severity: "high", severityBy: "rule", openedAt: "2026-11-20T12:00:00Z" } : null,
  })), { width: 90, timeZone: "UTC" });
  assert.match(text, /^isobot {2}alive \(heartbeat 30s ago\) {2}· 12:00/);
  assert.match(text, /Building \(1\)\n▌ {3}● app#1 +crash +high +14d +Issue 1/);
  assert.match(text, /Queued \(1\)\n {3}1\. app#2 +\? +– +\d+d +x/);
  assert.match(text, /Waiting on CI, review or merge \(0\)\n {2}nothing/);
  for (const line of text.split("\n")) assert.ok([...line].length <= 90, line);
});

test("a narrow text view drops the severity column first, then the origin", () => {
  const jobs = [job(1, "queued", { title: "A title that wants room" })];
  const facts = () => ({ origin: "github", at: "", severity: "high" as const, severityBy: "rule" as const, openedAt: "2026-11-20T12:00:00Z" });
  const at = (width: number) => formatQueue(queueSnapshot(inputs(jobs, { facts })), { width, timeZone: "UTC" }).split("\n").find(l => l.includes("app#1"))!;
  assert.match(at(70), /app#1 +github +\d+d +A title/);
  assert.doesNotMatch(at(70), /high/);
  assert.match(at(46), /app#1 +\d+d +A title/, "the title keeps the row while it has 24 columns");
});

test("every section's columns line up, whatever its marker or queue number", () => {
  const queued = Array.from({ length: 12 }, (_, i) => job(100 + i, "queued"));
  const text = formatQueue(queueSnapshot(inputs([job(1, "building"), ...queued, job(2, "failed"), job(3, "pr_open")], {
    facts: id => ({ origin: id.endsWith("#1") ? "crash" : "github", at: "", ...(id.endsWith("#2") ? { severity: "critical" as const } : {}) }),
  })), { width: 200 });
  const rows = text.split("\n").filter(line => / app#\d+ /.test(line) && !line.includes("──"));
  assert.equal(rows.length, 15);
  const refAt = new Set(rows.map(line => line.indexOf("app#")));
  const originAt = new Set(rows.map(line => line.search(/ (crash|github) /)));
  const ageAt = new Set(rows.map(line => line.search(/\d+d /)));
  assert.deepEqual([...refAt], [6]);
  assert.equal(originAt.size, 1);
  assert.equal(ageAt.size, 1, "the age column lines up, whatever the severity");
});

test("cut keeps escape sequences and counts only visible columns", () => {
  assert.equal(cut("abcdef", 4), "abc…");
  assert.equal(cut("abc", 4), "abc");
  assert.equal(cut("\x1b[1mabcdef\x1b[22m", 4), "\x1b[1mabc…\x1b[0m");
});

test("each section is in priority order, with a divider per severity; queued jobs keep their start position", () => {
  const sev: Record<number, "critical" | "high" | "low" | undefined> = { 1: "low", 2: "critical", 3: undefined, 4: "high", 5: "high" };
  const snap = queueSnapshot(inputs([1, 2, 3, 4, 5].map(n => job(n, "queued", { createdAt: `2026-12-0${n}T00:00:00Z` })), {
    facts: id => ({ origin: "github", at: "", ...(sev[Number(id.split("#")[1])] ? { severity: sev[Number(id.split("#")[1])] } : {}) }),
  }));
  assert.deepEqual(snap.queued.map(j => j.number), [2, 4, 5, 1, 3]);
  assert.deepEqual(snap.queued.map(j => j.position), [2, 4, 5, 1, 3], "positions are the runner's start order");
  const text = formatQueue(snap, { width: 120 });
  // Dividers and rows, in display order: each row as its start position.
  const order = text.split("\n").filter(l => l.includes("──") || / app#\d/.test(l))
    .map(l => l.includes("──") ? l.trim() : /(\d+)\. app#/.exec(l)![1]);
  assert.deepEqual(order, ["── critical (1)", "2", "── high (2)", "4", "5", "── low (1)", "1", "── not rated yet (1)", "3"]);
  assert.ok(text.includes("── critical (1)") && text.includes("── not rated yet (1)"));
  assert.ok(text.indexOf("── critical") < text.indexOf("── high") && text.indexOf("── high") < text.indexOf("── low"));
  // One severity in a section: no dividers.
  const plain = formatQueue(queueSnapshot(inputs([job(1, "queued"), job(2, "queued")])), { width: 120 });
  assert.ok(!plain.includes("──"));
});

test("the header shows the load governor's mode, limit and reason", () => {
  const beat = (governor: NonNullable<QueueSnapshot["runner"]["governor"]>) => inputs([], {
    heartbeat: { at: "2026-12-04T11:59:30Z", pid: 1, activeJobs: [], queued: 0, buildsPausedUntil: null, manuallyPaused: false, lastTriageAt: null, lastCycleError: null, governor },
  });
  const head = (governor: Parameters<typeof beat>[0]) => formatQueue(queueSnapshot(beat(governor)), { width: 140 }).split("\n")[0];
  assert.match(head({ mode: "away", limit: 3, ceiling: 4, paused: false, why: "idle 25 min" }), /away · 3\/4 builds \(idle 25 min\)/);
  assert.match(head({ mode: "overloaded", limit: 0, ceiling: 4, paused: true, why: "memory pressure critical" }), /builds paused: memory pressure critical/);
  assert.doesNotMatch(formatQueue(queueSnapshot(inputs([])), { width: 140 }).split("\n")[0], /builds/);
});

test("a heartbeat read from the watchdog names the runner it came from", () => {
  const snap = inputs([]);
  snap.heartbeat = { ...snap.heartbeat!, runner: "mini" };
  const view = queueSnapshot(snap);
  assert.equal(view.runner.from, "mini");
  assert.match(formatQueue(view, { width: 120, color: false }), /alive \(heartbeat 30s ago from mini\)/);
});

test("this Mac's pause file isn't shown beside another runner's heartbeat", () => {
  const local = queueSnapshot(inputs([], { paused: true }));
  assert.equal(local.runner.paused, true);
  const snap = inputs([], { paused: true });
  snap.heartbeat = { ...snap.heartbeat!, runner: "mini" };
  const view = queueSnapshot(snap);
  assert.equal(view.runner.paused, false);
  assert.doesNotMatch(formatQueue(view, { width: 120, color: false }), /PAUSED/);
});
