import assert from "node:assert/strict";
import { test } from "node:test";
import { queueSnapshot, type QueueInputs, type QueueJob } from "./queue.js";
import { apply, initialState, issueSummary, jobDetails, jobsInOrder, parseInput, render, wrap, type TuiState } from "./queueTui.js";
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

function snap(jobs: HistoryJob[]) {
  const input: QueueInputs = {
    now: NOW, aliveMs: 90_000, paused: false, pausedUntil: null, followUps: [], retryLine: () => null, jobs,
    heartbeat: { at: "2026-12-04T11:59:30Z", pid: 1, activeJobs: [], queued: 0, buildsPausedUntil: null, manuallyPaused: false, lastTriageAt: null, lastCycleError: null },
  };
  return queueSnapshot(input);
}

const details = (job: QueueJob) => [`details of ${job.id}`, "second line"];

test("parseInput reads keys, arrows, clicks and the wheel", () => {
  assert.deepEqual(parseInput("j\x1b[Ak\r q"), [
    { type: "key", key: "down" }, { type: "key", key: "up" }, { type: "key", key: "up" },
    { type: "key", key: "toggle" }, { type: "key", key: "toggle" }, { type: "key", key: "quit" },
  ]);
  assert.deepEqual(parseInput("\x1b[<0;12;7M\x1b[<0;12;7m"), [{ type: "click", row: 6 }]);
  assert.deepEqual(parseInput("\x1b[<65;3;3M\x1b[<64;3;3M"), [{ type: "wheel", delta: 1 }, { type: "wheel", delta: -1 }]);
  assert.deepEqual(parseInput("\x1b[5~\x1b[6~\x1bOB\x1b"), [
    { type: "key", key: "pageup" }, { type: "key", key: "pagedown" }, { type: "key", key: "down" }, { type: "key", key: "collapse" },
  ]);
});

test("apply moves the selection, toggles details and clicks rows", () => {
  const ids = ["a", "b", "c"];
  let state: TuiState = { ...initialState(), selected: "a" };
  state = apply(state, { type: "key", key: "down" }, ids, [], 10).state;
  assert.equal(state.selected, "b");
  state = apply(state, { type: "key", key: "end" }, ids, [], 10).state;
  assert.equal(state.selected, "c");
  state = apply(state, { type: "key", key: "down" }, ids, [], 10).state;
  assert.equal(state.selected, "c", "stays on the last");
  state = apply(state, { type: "key", key: "toggle" }, ids, [], 10).state;
  assert.deepEqual([...state.expanded], ["c"]);
  state = apply(state, { type: "click", row: 2 }, ids, [null, "a", "b"], 10).state;
  assert.equal(state.selected, "b");
  assert.deepEqual([...state.expanded].sort(), ["b", "c"]);
  state = apply(state, { type: "click", row: 2 }, ids, [null, "a", "b"], 10).state;
  assert.deepEqual([...state.expanded], ["c"], "a second click closes it");
  state = apply(state, { type: "click", row: 0 }, ids, [null, "a", "b"], 10).state;
  assert.deepEqual([...state.expanded], ["c"], "a click off any job does nothing");
  state = apply(state, { type: "key", key: "collapse" }, ids, [], 10).state;
  assert.equal(state.expanded.size, 0);
  assert.equal(apply(state, { type: "key", key: "quit" }, ids, [], 10).effect, "quit");
});

test("render highlights the selection, shows details under an expanded row and maps rows to jobs", () => {
  const s = snap([job(1, "building"), job(2, "queued"), job(3, "queued")]);
  const screen = render(s, { selected: "me/app#2", expanded: new Set(["me/app#2"]), scroll: 0 }, { width: 80, height: 30, details });
  assert.equal(screen.lines.length, 30);
  const text = screen.lines.map(strip);
  const row = text.findIndex(l => l.includes("app#2 "));
  assert.match(text[row], /^ ▾ +1\. app#2/);
  assert.match(screen.lines[row], /\x1b\[48;5;236m/, "the selected row is on the selection background");
  assert.equal(text[row + 1].trim(), "details of me/app#2");
  assert.equal(screen.jobAt[row], "me/app#2");
  assert.equal(screen.jobAt[row + 1], "me/app#2", "clicking its details closes it too");
  assert.equal(screen.jobAt[text.findIndex(l => l.includes("app#3 "))], "me/app#3");
  assert.equal(screen.jobAt[0], null);
});

test("render keeps the selection when jobs come and go, and falls back to the first", () => {
  const before = { selected: "me/app#9", expanded: new Set(["me/app#9", "me/app#2"]), scroll: 0 };
  const screen = render(snap([job(2, "queued"), job(3, "queued")]), before, { width: 80, height: 20, details });
  assert.equal(screen.state.selected, "me/app#2");
  assert.deepEqual([...screen.state.expanded], ["me/app#2"]);
});

test("render scrolls so the selected job and its details are in view", () => {
  const jobs = Array.from({ length: 40 }, (_, i) => job(i + 1, "queued"));
  const last = "me/app#40";
  const screen = render(snap(jobs), { selected: last, expanded: new Set([last]), scroll: 0 }, { width: 80, height: 15, details });
  const text = screen.lines.map(strip);
  assert.ok(text.some(l => l.includes("app#40 ")), "the selected row is shown");
  assert.ok(text.some(l => l.includes("details of me/app#40")), "and its details");
  assert.match(text[0], /^isobot/, "the header stays put");
  assert.match(text[14], /of \d+ lines/, "the footer says where you are");
  // Back to the top: scrolls up again.
  const top = render(snap(jobs), { ...screen.state, selected: "me/app#1" }, { width: 80, height: 15, details });
  assert.ok(top.lines.map(strip).some(l => l.startsWith("Queued (40)")));
});

test("wrap breaks plain lines at words and leaves styled ones whole", () => {
  assert.deepEqual(wrap("short", 40), ["short"]);
  const long = "- one two three four five six seven eight nine ten eleven twelve thirteen";
  const lines = wrap(long, 30);
  assert.ok(lines.length > 1 && lines.length <= 3);
  for (const l of lines) assert.ok(l.length <= 30, l);
  assert.ok(lines[1].startsWith("  "), "continues under the list item's text");
  assert.deepEqual(wrap("\x1b[2mstyled\x1b[22m " + "x".repeat(80), 30).length, 1);
  assert.match(wrap("word ".repeat(100), 30).at(-1)!, /…$/, "the last line says there's more");
});

test("issueSummary drops isobot's markers, footers and images", () => {
  const body = "## Why\n\nIt crashes.\n![shot](https://x/y.png)\n<!-- isobot:triage:discord:1 -->\n---\n<sub>Proposed by isobot</sub>\n- step one";
  assert.deepEqual(issueSummary(body), ["Why", "It crashes.", "- step one"]);
  assert.deepEqual(issueSummary(Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n"), 3), ["line 0", "line 1", "line 2", "…"]);
  assert.deepEqual(issueSummary(null), []);
});

test("jobDetails lists facts, links, the error, follow-ups, the issue and recent events", () => {
  const s = snap([job(5, "pr_open", { prNumber: 9, runner: "MacBook-Pro", createdAt: "2026-12-04T10:00:00Z" })]);
  const j = jobsInOrder(s)[0];
  const lines = jobDetails({ ...j, origin: "crash" }, {
    now: NOW, attempts: 2, lastError: "checks failed\nmore", followUps: ["waiting for CI for 5 min"],
    issue: ["It crashes."], events: [{ at: "2026-12-04T11:58:00Z", text: "CI pending", runner: null }], color: false,
  });
  assert.equal(lines[0], "pr open · from crash · on MacBook-Pro · opened 2 h ago · updated 1 h ago · 2 attempts");
  assert.ok(lines.includes("severity not rated yet"));
  const rated = jobDetails({ ...j, severity: "high", severityBy: "claude", severityWhy: "core export broken" }, {
    now: NOW, attempts: 0, lastError: null, followUps: [], issue: [], events: [], color: false,
  });
  assert.ok(rated.includes("severity high (rated by Claude: core export broken)"));
  assert.ok(lines.includes("issue  https://github.com/me/app/issues/5"));
  assert.ok(lines.includes("PR     https://github.com/me/app/pull/9"));
  assert.ok(lines.includes("error  checks failed") && lines.includes("       more"));
  assert.ok(lines.includes("next   waiting for CI for 5 min"));
  assert.ok(lines.includes("  It crashes."));
  assert.ok(lines.some(l => /CI pending$/.test(l)));
  const linked = jobDetails(j, { now: NOW, attempts: 0, lastError: null, followUps: [], issue: "loading", events: [] });
  assert.ok(linked.some(l => l.includes("\x1b]8;;https://github.com/me/app/issues/5\x1b\\")), "links are OSC 8 hyperlinks");
  assert.ok(linked.some(l => l.includes("reading the issue")));
});
