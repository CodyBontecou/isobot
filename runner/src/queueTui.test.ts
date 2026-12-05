import assert from "node:assert/strict";
import { test } from "node:test";
import { queueSnapshot, type QueueInputs, type QueueJob } from "./queue.js";
import { apply, eventInspector, eventKey, eventRef, fill, initialState, issueSummary, jobDetails, jobsInOrder, parseInput, render, span, wrap, type Detail, type InspectEvent, type Layout, type TuiState } from "./queueTui.js";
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

const details = (job: QueueJob): Detail[] => [`details of ${job.id}`, "second line"];
const texts = (lines: Detail[]) => lines.map(l => typeof l === "string" ? l : l.text);
const st = (fields: Partial<TuiState>): TuiState => ({ ...initialState(), ...fields });
const layout = (items: string[], rows: (string | null)[] = []): Layout =>
  ({ items, hits: rows.flatMap((key, row) => key ? [{ row, from: 0, to: Infinity, key }] : []), nav: null, page: 10 });

test("parseInput reads keys, arrows, clicks and the wheel", () => {
  assert.deepEqual(parseInput("j\x1b[Ak\r q"), [
    { type: "key", key: "down" }, { type: "key", key: "up" }, { type: "key", key: "up" },
    { type: "key", key: "toggle" }, { type: "key", key: "toggle" }, { type: "key", key: "quit" },
  ]);
  assert.deepEqual(parseInput("\x1b[<0;12;7M\x1b[<0;12;7m"), [{ type: "click", row: 6, column: 11 }]);
  assert.deepEqual(parseInput("\x1b[D\x1b[Chl\x7f"), [
    { type: "key", key: "left" }, { type: "key", key: "right" }, { type: "key", key: "left" }, { type: "key", key: "right" }, { type: "key", key: "back" },
  ]);
  assert.deepEqual(parseInput("\x1b[<65;3;3M\x1b[<64;3;3M"), [{ type: "wheel", delta: 1 }, { type: "wheel", delta: -1 }]);
  assert.deepEqual(parseInput("\x1b[5~\x1b[6~\x1bOB\x1b"), [
    { type: "key", key: "pageup" }, { type: "key", key: "pagedown" }, { type: "key", key: "down" }, { type: "key", key: "collapse" },
  ]);
});

test("apply moves the selection, toggles details and clicks rows", () => {
  const ids = ["a", "b", "c"];
  const L = layout(ids);
  let state: TuiState = st({ selected: "a" });
  state = apply(state, { type: "key", key: "down" }, L).state;
  assert.equal(state.selected, "b");
  state = apply(state, { type: "key", key: "end" }, L).state;
  assert.equal(state.selected, "c");
  state = apply(state, { type: "key", key: "down" }, L).state;
  assert.equal(state.selected, "c", "stays on the last");
  state = apply(state, { type: "key", key: "toggle" }, L).state;
  assert.deepEqual([...state.expanded], ["c"]);
  const rows = layout(ids, [null, "a", "b"]);
  state = apply(state, { type: "click", row: 2, column: 5 }, rows).state;
  assert.equal(state.selected, "b");
  assert.deepEqual([...state.expanded].sort(), ["b", "c"]);
  state = apply(state, { type: "click", row: 2, column: 5 }, rows).state;
  assert.deepEqual([...state.expanded], ["c"], "a second click closes it");
  state = apply(state, { type: "click", row: 0, column: 5 }, rows).state;
  assert.deepEqual([...state.expanded], ["c"], "a click off any job does nothing");
  state = apply(state, { type: "key", key: "collapse" }, L).state;
  assert.equal(state.expanded.size, 0);
  state = apply({ ...state, selected: "a" }, { type: "key", key: "right" }, L).state;
  assert.deepEqual([...state.expanded], ["a"], "→ opens a job");
  state = apply(state, { type: "key", key: "left" }, L).state;
  assert.equal(state.expanded.size, 0, "← closes it");
  assert.equal(apply(state, { type: "key", key: "quit" }, L).effect, "quit");
});

test("apply walks into a job's timeline and opens an event in the inspector, then steps and goes back", () => {
  const e1 = eventKey("a", "#2");
  const e2 = eventKey("a", "#1");
  const L = layout(["a", e1, e2, "b"], [null, "a", e1, e2, "b"]);
  let state = st({ selected: "a", expanded: new Set(["a"]) });
  state = apply(state, { type: "key", key: "down" }, L).state;
  assert.equal(state.selected, e1, "↓ from an open job goes to its first event");
  state = apply(state, { type: "key", key: "toggle" }, L).state;
  assert.equal(state.inspect, e1, "⏎ on an event opens it");
  assert.deepEqual([...state.expanded], ["a"], "and leaves the job open");
  const inspector: Layout = { items: [], hits: [{ row: 1, from: 2, to: 9, key: "@back" }, { row: 1, from: 24, to: 31, key: "@older" }], nav: { newer: null, older: "#1" }, page: 10 };
  state = apply(state, { type: "key", key: "down" }, inspector).state;
  assert.equal(state.inspectScroll, 1, "↓ scrolls the inspector");
  state = apply(state, { type: "key", key: "right" }, inspector).state;
  assert.equal(state.inspect, e2, "→ goes to the older event");
  assert.equal(state.inspectScroll, 0);
  assert.equal(apply(state, { type: "key", key: "left" }, inspector).state.inspect, e2, "no newer: stays");
  assert.equal(apply(state, { type: "click", row: 1, column: 26 }, inspector).state.inspect, e2, "the older → link");
  const back = apply(state, { type: "click", row: 1, column: 4 }, inspector).state;
  assert.equal(back.inspect, null, "the ‹ queue link goes back");
  assert.equal(back.selected, e2, "with the event it showed selected");
  assert.equal(apply(state, { type: "key", key: "collapse" }, inspector).state.inspect, null, "so does Esc");
  assert.equal(apply(st({ selected: "a" }), { type: "click", row: 3, column: 0 }, L).state.inspect, e2, "a click on an event opens it");
});

test("render highlights the selection, shows details under an expanded row and maps rows to jobs", () => {
  const s = snap([job(1, "building"), job(2, "queued"), job(3, "queued")]);
  const screen = render(s, st({ selected: "me/app#2", expanded: new Set(["me/app#2"]) }), { width: 80, height: 30, details });
  assert.equal(screen.lines.length, 30);
  const text = screen.lines.map(strip);
  const row = text.findIndex(l => l.includes("app#2 "));
  assert.match(text[row], /^ ▾ +1\. app#2/);
  assert.match(screen.lines[row], /\x1b\[48;5;236m/, "the selected row is on the selection background");
  assert.equal(text[row + 1].trim(), "details of me/app#2");
  const keyAt = (r: number) => screen.hits.find(h => h.row === r)?.key ?? null;
  assert.equal(keyAt(row), "me/app#2");
  assert.equal(keyAt(row + 1), "me/app#2", "clicking its details closes it too");
  assert.equal(keyAt(text.findIndex(l => l.includes("app#3 "))), "me/app#3");
  assert.equal(keyAt(0), null);
  assert.deepEqual(screen.items, ["me/app#1", "me/app#2", "me/app#3"]);
});

test("render keeps the selection when jobs come and go, and falls back to the first", () => {
  const before = st({ selected: "me/app#9", expanded: new Set(["me/app#9", "me/app#2"]) });
  const screen = render(snap([job(2, "queued"), job(3, "queued")]), before, { width: 80, height: 20, details });
  assert.equal(screen.state.selected, "me/app#2");
  assert.deepEqual([...screen.state.expanded], ["me/app#2"]);
});

test("render scrolls so the selected job and its details are in view", () => {
  const jobs = Array.from({ length: 40 }, (_, i) => job(i + 1, "queued"));
  const last = "me/app#40";
  const screen = render(snap(jobs), st({ selected: last, expanded: new Set([last]) }), { width: 80, height: 15, details });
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
  const lines = texts(jobDetails({ ...j, origin: "crash" }, {
    now: NOW, attempts: 2, lastError: "checks failed\nmore", followUps: ["waiting for CI for 5 min"],
    issue: ["It crashes."], events: [{ at: "2026-12-04T11:58:00Z", text: "CI pending", runner: null }], color: false,
  }));
  assert.equal(lines[0], "pr open · from crash · on MacBook-Pro · opened 2 h ago · updated 1 h ago · 2 attempts");
  assert.ok(lines.includes("severity not rated yet"));
  const rated = texts(jobDetails({ ...j, severity: "high", severityBy: "claude", severityWhy: "core export broken" }, {
    now: NOW, attempts: 0, lastError: null, followUps: [], issue: [], events: [], color: false,
  }));
  assert.ok(rated.includes("severity high (rated by Claude: core export broken)"));
  assert.ok(lines.includes("issue  https://github.com/me/app/issues/5"));
  assert.ok(lines.includes("PR     https://github.com/me/app/pull/9"));
  assert.ok(lines.includes("error  checks failed") && lines.includes("       more"));
  assert.ok(lines.includes("next   waiting for CI for 5 min"));
  assert.ok(lines.includes("  It crashes."));
  assert.ok(lines.some(l => /CI pending$/.test(l)));
  const linked = texts(jobDetails(j, { now: NOW, attempts: 0, lastError: null, followUps: [], issue: "loading", events: [] }));
  assert.ok(linked.some(l => l.includes("\x1b]8;;https://github.com/me/app/issues/5\x1b\\")), "links are OSC 8 hyperlinks");
  assert.ok(linked.some(l => l.includes("reading the issue")));
});

const EVENTS: InspectEvent[] = [
  { id: 12, at: "2026-12-04T11:59:00Z", kind: "state:pr_open", detail: null, data: { type: "state", v: 1, from: "building", to: "pr_open" }, runner: null },
  {
    id: 11, at: "2026-12-04T11:58:10Z", kind: "review", runner: "MacBook-Pro",
    detail: "approve 0.8 medium: Both concerns are fixed.\n\n**1. Takes routed away.** See https://github.com/me/app/pull/9 for the change, which keeps a note open while its save fails and only closes once every word reached the file.",
    data: { type: "review", v: 1, round: 2, verdict: "approve", confidence: 0.8, risk: "medium", concerns: [], blockers: ["Needs a real iCloud vault on a device."], nits: ["one", "two"] },
  },
  { id: 10, at: "2026-12-04T11:55:00Z", kind: "checks", detail: "passed", data: { type: "checks", v: 1, passed: true, failed: [] }, runner: null },
];

test("jobDetails makes timeline lines openable and says how many are older", () => {
  const j = jobsInOrder(snap([job(5, "pr_open")]))[0];
  const lines = jobDetails(j, {
    now: NOW, attempts: 0, lastError: null, followUps: [], issue: [], color: false, totalEvents: 9,
    events: EVENTS.slice(0, 2).map(e => ({ at: e.at, text: e.kind, runner: e.runner, ref: eventRef(e) })),
  });
  const events = lines.filter((l): l is { text: string; ref: string } => typeof l !== "string");
  assert.deepEqual(events.map(e => e.ref), ["#12", "MacBook-Pro#11"]);
  assert.ok(texts(lines).some(l => l.includes("7 earlier")));
});

test("render selects and highlights an event line, and maps it to its key", () => {
  const s = snap([job(1, "building"), job(2, "queued")]);
  const withEvents = (j: QueueJob): Detail[] => ["facts", { text: "  12-04 11:58 review", ref: "#11" }, { text: "  12-04 11:55 checks", ref: "#10" }];
  const key = eventKey("me/app#1", "#11");
  const screen = render(s, st({ selected: key, expanded: new Set(["me/app#1"]) }), { width: 80, height: 20, details: withEvents });
  assert.deepEqual(screen.items, ["me/app#1", key, eventKey("me/app#1", "#10"), "me/app#2"]);
  const row = screen.lines.findIndex(l => strip(l).includes("11:58 review"));
  assert.match(screen.lines[row], /\x1b\[48;5;236m/, "the selected event is on the selection background");
  assert.equal(screen.hits.find(h => h.row === row)?.key, key);
  assert.equal(screen.hits.find(h => h.row === row - 1)?.key, "me/app#1", "a plain detail line still toggles its job");
  // The event scrolls out of the recent list: the selection falls back to its job.
  const gone = render(s, st({ selected: eventKey("me/app#1", "#1"), expanded: new Set(["me/app#1"]) }), { width: 80, height: 20, details: withEvents });
  assert.equal(gone.state.selected, "me/app#1");
});

test("render shows the inspector with a tappable bar, and falls back to the queue when the event is gone", () => {
  const s = snap([job(1, "building")]);
  const j = jobsInOrder(s)[0];
  const inspect = (job: QueueJob, ref: string, width: number) => eventInspector(job, EVENTS, ref, { now: NOW, width, color: false, describe: e => e.kind });
  const screen = render(s, st({ selected: "me/app#1", inspect: eventKey(j.id, "MacBook-Pro#11") }), { width: 90, height: 40, details, inspect, color: false });
  const text = screen.lines.map(strip);
  assert.match(text[1], /‹ queue +← newer +older → +⌁ open in Claude Code +app#1 · event 2 of 3/);
  assert.deepEqual(screen.nav, { newer: "#12", older: "#10" });
  for (const [key, label] of [["@back", "‹ queue"], ["@newer", "← newer"], ["@older", "older →"]]) {
    const hit = screen.hits.find(h => h.key === key)!;
    assert.equal(text[1].slice(hit.from, hit.to), label);
  }
  assert.ok(text.some(l => l.trim() === "review"));
  const gone = render(s, st({ selected: "me/app#1", inspect: eventKey(j.id, "#99") }), { width: 90, height: 40, details, inspect, color: false });
  assert.equal(gone.nav, null, "an event that's gone shows the queue");
});

test("eventInspector shows when, where, the typed data and the whole text", () => {
  const j = jobsInOrder(snap([job(5, "pr_open", { prNumber: 9 })]))[0];
  const view = eventInspector(j, EVENTS, "MacBook-Pro#11", { now: NOW, width: 70, color: false, describe: () => "review 2: approve · confidence 0.80" })!;
  const text = view.lines.join("\n");
  assert.equal(view.title, "app#5 · event 2 of 3");
  assert.deepEqual([view.newer, view.older], ["#12", "#10"]);
  assert.match(text, /2026-12-04T11:58:10Z/);
  assert.match(text, /prev +checks, 3 min earlier/);
  assert.match(text, /next +state:pr_open, 50 s later/);
  assert.match(text, /runner +MacBook-Pro \(from its shared history\)/);
  assert.match(text, /event +#11 in MacBook-Pro's events table · 2 of 3/);
  assert.match(text, /PR +https:\/\/github.com\/me\/app\/pull\/9/);
  assert.match(text, /data +\(review v1\)/);
  assert.match(text, /confidence +0\.8/);
  assert.match(text, /concerns +none/);
  assert.match(text, /blockers \(1\)\n +- Needs a real iCloud vault on a device\./);
  assert.match(text, /nits \(2\)\n +- one\n +- two/);
  assert.match(text, /every word reached the file\./, "the text is whole, not cut to one line");
  for (const line of view.lines) assert.ok(line.length <= 70, line);
  assert.equal(eventInspector(j, EVENTS, "#404", { now: NOW, width: 70, describe: e => e.kind }), null);
  const linked = eventInspector(j, EVENTS, "MacBook-Pro#11", { now: NOW, width: 70, describe: e => e.kind })!;
  assert.ok(linked.lines.some(l => l.includes("\x1b]8;;https://github.com/me/app/pull/9\x1b\\")), "URLs in the text are links");
});

test("fill wraps without a line limit and span says durations in words", () => {
  const lines = fill("word ".repeat(60).trim(), 30, 2);
  assert.ok(lines.length > 5 && lines.every(l => l.length <= 30));
  assert.ok(lines[1].startsWith("  "));
  assert.deepEqual([span(42_000), span(180_000), span(125 * 60_000), span(76 * 3_600_000)], ["42 s", "3 min", "2 h 5 min", "3 days 4 h"]);
});

test("c opens the selected job, or the event in the inspector, in Claude Code; its links do too", () => {
  const ev = eventKey("a", "#2");
  const L = layout(["a", ev, "b"], [null, "a", "@claude:a", ev, "b"]);
  assert.deepEqual(parseInput("c"), [{ type: "key", key: "claude" }]);
  assert.deepEqual(apply(st({ selected: "b" }), { type: "key", key: "claude" }, L).effect, { claude: "b" });
  assert.deepEqual(apply(st({ selected: ev }), { type: "key", key: "claude" }, L).effect, { claude: ev });
  assert.equal(apply(st({}), { type: "key", key: "claude" }, L).effect, null, "nothing selected yet");
  const clicked = apply(st({ selected: "b", expanded: new Set(["a"]) }), { type: "click", row: 2, column: 3 }, L);
  assert.deepEqual(clicked.effect, { claude: "a" });
  assert.equal(clicked.state.selected, "a");
  assert.deepEqual([...clicked.state.expanded], ["a"], "the link doesn't close the job");
  const inspecting = st({ selected: ev, inspect: ev });
  assert.deepEqual(apply(inspecting, { type: "key", key: "claude" }, L).effect, { claude: ev });
  const bar: Layout = { items: [], hits: [{ row: 1, from: 40, to: 60, key: "@claude" }], nav: null, page: 10 };
  assert.deepEqual(apply(inspecting, { type: "click", row: 1, column: 45 }, bar).effect, { claude: ev });
});

test("render makes the Claude Code link clickable but not selectable, and shows a status line", () => {
  const s = snap([job(1, "failed", { lastError: "boom" }), job(2, "queued")]);
  const withLink = (j: QueueJob): Detail[] => jobDetails(j, { now: NOW, events: [], followUps: [], issue: [], lastError: null, attempts: 0, color: false, claude: true });
  const screen = render(s, st({ selected: "me/app#1", expanded: new Set(["me/app#1"]) }), { width: 100, height: 30, color: false, details: withLink, status: "opened app#1" });
  const row = screen.lines.findIndex(l => l.includes("open in Claude Code"));
  assert.ok(row > 0);
  assert.ok(screen.hits.some(h => h.row === row && h.key === "@claude:me/app#1"));
  assert.ok(!screen.items.some(i => i.startsWith("@")));
  assert.equal(screen.lines.at(-1), "opened app#1");
  const inspector = render(s, st({ selected: eventKey("me/app#1", "#1"), inspect: eventKey("me/app#1", "#1") }), {
    width: 100, height: 20, color: false, details: withLink,
    inspect: () => ({ title: "app#1 · event 1 of 1", lines: ["x"], newer: null, older: null }),
  });
  assert.ok(inspector.hits.some(h => h.row === 1 && h.key === "@claude"));
  assert.match(inspector.lines[1], /open in Claude Code/);
});
