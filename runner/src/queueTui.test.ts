import assert from "node:assert/strict";
import { test } from "node:test";
import { queueSnapshot, type QueueInputs, type QueueJob } from "./queue.js";
import { apply, CLAUDE_REF, eventInspector, eventKey, eventRef, fill, MORE_EVENTS, initialState, issueSummary, jobDetails, jobsInOrder, parseInput, render, span, wrap, type Detail, type InspectEvent, type Layout, type TuiState } from "./queueTui.js";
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

const details = (job: QueueJob, _all: boolean): Detail[] => [`details of ${job.id}`, "second line"];
const texts = (lines: Detail[]) => lines.map(l => typeof l === "string" ? l : l.text);
const st = (fields: Partial<TuiState>): TuiState => ({ ...initialState(), ...fields });
const layout = (items: string[], rows: (string | null)[] = []): Layout =>
  ({ items, hits: rows.flatMap((key, row) => key ? [{ row, from: 0, to: Infinity, key }] : []), page: 10 });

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

test("apply walks into a job's timeline and opens and closes an event in place", () => {
  const e1 = eventKey("a", "#2");
  const e2 = eventKey("a", "#1");
  const L = layout(["a", e1, e2, "b"], [null, "a", e1, e2, "b"]);
  let state = st({ selected: "a", expanded: new Set(["a"]) });
  state = apply(state, { type: "key", key: "down" }, L).state;
  assert.equal(state.selected, e1, "↓ from an open job goes to its first event");
  state = apply(state, { type: "key", key: "toggle" }, L).state;
  assert.deepEqual([...state.expanded].sort(), ["a", e1], "⏎ on an event opens it under its line, the job stays open");
  assert.equal(state.selected, e1);
  state = apply(state, { type: "key", key: "toggle" }, L).state;
  assert.deepEqual([...state.expanded], ["a"], "again closes it");
  state = apply(state, { type: "key", key: "right" }, L).state;
  assert.deepEqual([...state.expanded].sort(), ["a", e1], "→ opens it");
  state = apply(state, { type: "key", key: "left" }, L).state;
  assert.deepEqual([...state.expanded], ["a"], "← closes the open event first");
  assert.equal(state.selected, e1);
  state = apply(state, { type: "key", key: "left" }, L).state;
  assert.deepEqual([...state.expanded], [], "then its job");
  assert.equal(state.selected, "a");
  const clicked = apply(st({ selected: "a", expanded: new Set(["a"]) }), { type: "click", row: 3, column: 0 }, L).state;
  assert.deepEqual([[...clicked.expanded].sort(), clicked.selected], [["a", e2], e2], "a click on an event opens it");
  assert.equal(apply({ ...clicked, expanded: new Set(["a", e1, e2]) }, { type: "key", key: "collapse" }, L).state.expanded.size, 0, "Esc closes all");
});

test("apply reads through a tall open event before moving on", () => {
  const e1 = eventKey("a", "#2");
  const L: Layout = { ...layout(["a", e1, "b"]), hidden: { above: 0, below: 25 } };
  const state = st({ selected: e1, expanded: new Set(["a", e1]), scroll: 4 });
  assert.deepEqual([apply(state, { type: "key", key: "down" }, L).state.scroll, apply(state, { type: "key", key: "down" }, L).state.selected], [12, e1], "↓ scrolls a page less two");
  assert.equal(apply(state, { type: "wheel", delta: 1 }, L).state.scroll, 7, "the wheel three lines");
  assert.equal(apply(state, { type: "key", key: "up" }, L).state.selected, "a", "nothing hidden above: ↑ moves on");
  const end: Layout = { ...L, hidden: { above: 5, below: 0 } };
  assert.equal(apply(state, { type: "key", key: "down" }, end).state.selected, "b", "at its end ↓ moves on");
  assert.equal(apply(state, { type: "key", key: "up" }, end).state.scroll, 0, "↑ scrolls back up");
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

test("wrap breaks plain lines at words, and styled ones only outside their styles", () => {
  assert.deepEqual(wrap("short", 40), ["short"]);
  const long = "- one two three four five six seven eight nine ten eleven twelve thirteen";
  const lines = wrap(long, 30);
  assert.ok(lines.length > 1 && lines.length <= 3);
  for (const l of lines) assert.ok(l.length <= 30, l);
  assert.ok(lines[1].startsWith("  "), "continues under the list item's text");
  // A timeline line: the dim clock stays whole, a link is never split, and each piece is short enough.
  const url = "https://github.com/me/app/pull/12";
  const styled = `  \x1b[2m12-04 11:53\x1b[22m pr: opened \x1b]8;;${url}\x1b\\${url}\x1b]8;;\x1b\\ for review today`;
  const pieces = wrap(styled, 30);
  assert.ok(pieces.length > 1, "it wraps");
  assert.equal(pieces.map(strip).map(p => p.trim()).join(" "), strip(styled).trim(), "nothing is lost");
  assert.ok(pieces.some(p => strip(p).trim() === url), "the link sits whole on its own line");
  for (const p of pieces) assert.equal((p.match(/\x1b\]8;;/g) ?? []).length % 2, 0, `link opened and closed: ${JSON.stringify(p)}`);
  assert.ok(pieces[0].includes("\x1b[2m12-04 11:53\x1b[22m"));
  // A dim span across a break is closed at the line's end and opened again on the next.
  const dimmed = wrap(`severity low \x1b[2m(rated by Claude: a cosmetic gap above the clock)\x1b[22m`, 30);
  assert.ok(dimmed.length > 1);
  assert.ok(dimmed[0].endsWith("\x1b[0m") && dimmed[1].includes("\x1b[2m"), JSON.stringify(dimmed));
  assert.match(wrap("word ".repeat(100), 30).at(-1)!, /…$/, "the last line says there's more");
});

test("issueSummary drops isobot's markers, footers and images", () => {
  const body = "## Why\n\nIt crashes.\n![shot](https://x/y.png)\n<!-- isobot:triage:discord:1 -->\n---\n<sub>Proposed by isobot</sub>\n- step one";
  assert.deepEqual(issueSummary(body), ["## Why", "It crashes.", "- step one"]);
  assert.deepEqual(issueSummary("| a | b |\n| --- | --- |\n| 1 | 2 |", 2), ["| a | b |", "| --- | --- |", "| 1 | 2 |"], "a table's rule line isn't counted");
  assert.deepEqual(issueSummary("bad \x1b]8;;x\x07 escape"), ["bad ]8;;x escape"], "no escape sequences of its own");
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

test("jobDetails makes timeline lines openable and the earlier ones too", () => {
  const j = jobsInOrder(snap([job(5, "pr_open")]))[0];
  const inputs = {
    now: NOW, attempts: 0, lastError: null, followUps: [], issue: [], color: false, totalEvents: 9,
    events: EVENTS.slice(0, 2).map(e => ({ at: e.at, text: e.kind, runner: e.runner, ref: eventRef(e) })),
  };
  const lines = jobDetails(j, inputs);
  const events = lines.filter((l): l is { text: string; ref: string } => typeof l !== "string");
  assert.deepEqual(events.map(e => e.ref), ["#12", "MacBook-Pro#11", MORE_EVENTS]);
  assert.match(events[2].text, /7 earlier/);
  const all = jobDetails(j, { ...inputs, totalEvents: 2, showingAll: true });
  assert.ok(all.some(l => typeof l !== "string" && l.ref === MORE_EVENTS && /only the recent/.test(l.text)), "and back to fewer");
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

test("render unfolds an open event under its line and keeps it a single item", () => {
  const s = snap([job(1, "building"), job(2, "queued")]);
  const j = jobsInOrder(s)[0];
  const withEvents = (): Detail[] => ["facts", { text: "  12-04 11:58 review", ref: "MacBook-Pro#11" }, { text: "  12-04 11:55 checks", ref: "#10" }];
  const inspect = (job: QueueJob, ref: string, width: number) => eventInspector(job, EVENTS, ref, { now: NOW, width, color: false });
  const key = eventKey(j.id, "MacBook-Pro#11");
  const screen = render(s, st({ selected: key, expanded: new Set([j.id, key]) }), { width: 90, height: 80, details: withEvents, inspect, color: false });
  const text = screen.lines.map(strip);
  const row = text.findIndex(l => l.includes("11:58 review"));
  const checks = text.findIndex(l => l.includes("11:55 checks"));
  assert.ok(text.slice(row + 1, checks).some(l => /^ {12}confidence +0\.8/.test(l.trimEnd()) || /^ {14}confidence +0\.8/.test(l)), "its typed data sits under it, indented");
  assert.ok(text.slice(row + 1, checks).some(l => l.includes("word reached the file.")), "and its whole text");
  assert.deepEqual(screen.items, [j.id, key, eventKey(j.id, "#10"), "me/app#2"], "its lines aren't items of their own");
  assert.equal(screen.hits.find(h => h.row === row + 2)?.key, key, "a click on them closes it");
  assert.match(screen.lines[row], /\x1b\[48;5;236m/);
  assert.doesNotMatch(screen.lines[row + 2], /\x1b\[48;5;236m/, "only its own line is on the selection background");
  const closed = render(s, st({ selected: key, expanded: new Set([j.id]) }), { width: 90, height: 80, details: withEvents, inspect, color: false });
  assert.equal(closed.lines.map(strip).findIndex(l => l.includes("11:55 checks")), row + 1, "closed, nothing sits under it");
});

test("render scrolls through a tall open event and says what's hidden", () => {
  const s = snap([job(1, "building")]);
  const j = jobsInOrder(s)[0];
  const withEvents = (): Detail[] => [{ text: "  12-04 11:58 review", ref: "#11" }];
  const inspect = () => ({ title: "", lines: Array.from({ length: 50 }, (_, i) => `line ${i}`), newer: null, older: null });
  const key = eventKey(j.id, "#11");
  const top = render(s, st({ selected: key, expanded: new Set([j.id, key]) }), { width: 80, height: 20, details: withEvents, inspect, color: false });
  assert.match(strip(top.lines[1]), /11:58 review/, "opened, it starts at the top of the screen");
  assert.deepEqual([top.hidden.above, top.hidden.below > 0], [0, true]);
  const mid = render(s, { ...top.state, scroll: 20 }, { width: 80, height: 20, details: withEvents, inspect, color: false });
  assert.equal(mid.state.scroll, 20, "scrolled inside it, the view stays put");
  assert.ok(mid.hidden.above > 0 && mid.hidden.below > 0);
  const past = render(s, { ...top.state, scroll: 45 }, { width: 80, height: 20, details: withEvents, inspect, color: false });
  assert.equal(past.hidden.below, 0, "scrolled to its end");
});

test("eventInspector shows when, where, the typed data and the whole text", () => {
  const j = jobsInOrder(snap([job(5, "pr_open", { prNumber: 9 })]))[0];
  const view = eventInspector(j, EVENTS, "MacBook-Pro#11", { now: NOW, width: 70, color: false })!;
  const text = view.lines.join("\n");
  assert.equal(view.title, "app#5 · event 2 of 3");
  assert.deepEqual([view.newer, view.older], ["#12", "#10"]);
  assert.match(text, /2026-12-04T11:58:10Z/);
  assert.match(text, /prev +checks, 3 min earlier/);
  assert.match(text, /next +state:pr_open, 50 s later/);
  assert.match(text, /runner +MacBook-Pro \(from its shared history\)/);
  assert.match(text, /event +#11 in MacBook-Pro's events table · 2 of 3/);
  assert.match(text, /data +\(review v1\)/);
  assert.match(text, /confidence +0\.8/);
  assert.match(text, /concerns +none/);
  assert.match(text, /blockers \(1\)\n +- Needs a real iCloud vault on a device\./);
  assert.match(text, /nits \(2\)\n +- one\n +- two/);
  assert.match(text, /every word reached the file\./, "the text is whole, not cut to one line");
  for (const line of view.lines) assert.ok(line.length <= 70, line);
  assert.equal(eventInspector(j, EVENTS, "#404", { now: NOW, width: 70 }), null);
  const linked = eventInspector(j, EVENTS, "MacBook-Pro#11", { now: NOW, width: 70 })!;
  assert.ok(linked.lines.some(l => l.includes("\x1b]8;;https://github.com/me/app/pull/9\x1b\\")), "URLs in the text are links");
});

test("fill wraps without a line limit and span says durations in words", () => {
  const lines = fill("word ".repeat(60).trim(), 30, 2);
  assert.ok(lines.length > 5 && lines.every(l => l.length <= 30));
  assert.ok(lines[1].startsWith("  "));
  assert.deepEqual([span(42_000), span(180_000), span(125 * 60_000), span(76 * 3_600_000)], ["42 s", "3 min", "2 h 5 min", "3 days 4 h"]);
});

test("a phone-width queue drops columns, puts titles under their rows and shortens header and footer", () => {
  const jobs = [job(1, "queued", { title: "Fix the crash when the sync stops halfway" }), job(2, "queued", { title: "Second" })];
  const wide = render(snap(jobs), st({}), { width: 120, height: 20, details, footer: "long footer", shortFooter: "short" });
  const wideText = wide.lines.map(strip);
  assert.ok(wideText.some(l => l.includes("app#1") && l.includes("Fix the crash")), "wide: the title is on the row");
  assert.ok(wideText.at(-1)!.startsWith("long footer"));

  const phone = render(snap(jobs), st({ selected: "me/app#1", expanded: new Set(["me/app#1"]) }), { width: 40, height: 30, details, footer: "long footer", shortFooter: "short" });
  const text = phone.lines.map(strip);
  for (const l of text) assert.ok(l.length <= 40, `fits: ${l}`);
  let at = text.findIndex(l => l.includes("app#1 "));
  assert.ok(at > 0 && !text[at].includes("Fix"), "the row keeps its columns");
  assert.match(text[at + 1], /^ {6}Fix the crash when the sync stops *$/, "and the title follows on its own line,");
  assert.match(text[at + 2], /^ {6}halfway *$/, "whole while the job is open");
  at++;
  assert.ok(phone.lines[at].includes("\x1b[48;5;236m") && phone.lines[at + 1].includes("\x1b[48;5;236m"), "both lines are selected");
  assert.ok(phone.hits.some(h => h.row === at + 1 && h.key === "me/app#1"), "tapping the title opens the job");
  assert.match(text[at + 2], /^ {4}details of me\/app#1/, "details sit 4 in, not 8");
  assert.ok(text.at(-1)!.startsWith("short"), "the short footer");
  assert.doesNotMatch(text[0], /heartbeat/, "the header drops its words");
});

test("o and n open a job in Claude Code from anywhere in it; a conversation line runs on Enter or a click", () => {
  const j = jobsInOrder(snap([job(1, "pr_open")]))[0];
  const withConversations = (q: QueueJob): Detail[] => jobDetails(q, {
    now: NOW, events: [{ at: "2026-12-04T11:58:00Z", text: "review", runner: null, ref: "#11" }], followUps: [], issue: [], lastError: null, attempts: 1, color: false,
    conversations: [{ key: "abc", text: "you · new, started 1 h ago" }, { key: "builder", text: "isobot's builder" }, { key: "new", text: "+ a new conversation" }],
  });
  const screen = render(snap([job(1, "pr_open")]), { ...initialState(), selected: j.id, expanded: new Set([j.id]) }, { width: 100, height: 40, color: false, details: withConversations });
  const mine = eventKey(j.id, `${CLAUDE_REF}abc`);
  assert.deepEqual(screen.items, [j.id, mine, eventKey(j.id, `${CLAUDE_REF}builder`), eventKey(j.id, `${CLAUDE_REF}new`), eventKey(j.id, "#11")]);
  const text = screen.lines.join("\n");
  assert.match(text, /claude  \(⏎ or click: open in a new tab · o: the first · n: a new one\)/);
  assert.match(text, /⌁ you · new, started 1 h ago/);
  const L: Layout = { items: screen.items, hits: screen.hits, page: 10 };
  const st = (selected: string) => ({ ...screen.state, selected });

  assert.deepEqual(parseInput("on"), [{ type: "key", key: "claude" }, { type: "key", key: "claudeNew" }]);
  assert.deepEqual(apply(st(j.id), { type: "key", key: "claude" }, L).effect, { claude: j.id, conversation: "best", focus: null });
  assert.deepEqual(apply(st(eventKey(j.id, "#11")), { type: "key", key: "claude" }, L).effect, { claude: j.id, conversation: "best", focus: "#11" }, "an event: put first");
  assert.deepEqual(apply(st(mine), { type: "key", key: "claude" }, L).effect, { claude: j.id, conversation: "abc", focus: null });
  assert.deepEqual(apply(st(mine), { type: "key", key: "claudeNew" }, L).effect, { claude: j.id, conversation: "new", focus: null });
  const entered = apply(st(mine), { type: "key", key: "toggle" }, L);
  assert.deepEqual(entered.effect, { claude: j.id, conversation: "abc", focus: null });
  assert.ok(!entered.state.expanded.has(mine), "it runs, it doesn't unfold");
  const row = screen.lines.findIndex(l => l.includes("isobot's builder"));
  const clicked = apply(st(j.id), { type: "click", row, column: 12 }, L);
  assert.deepEqual(clicked.effect, { claude: j.id, conversation: "builder", focus: null });
  assert.equal(clicked.state.selected, eventKey(j.id, `${CLAUDE_REF}builder`));
  assert.equal(apply({ ...screen.state, selected: "req:x" }, { type: "key", key: "claude" }, L).effect, null, "not on a file request");
  assert.equal(render(snap([job(1, "pr_open")]), screen.state, { width: 100, height: 40, color: false, details: withConversations, status: "opened app#1" }).lines.at(-1), "opened app#1");
});
