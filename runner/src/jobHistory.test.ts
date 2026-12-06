import assert from "node:assert/strict";
import { test } from "node:test";
import { implementPrompt, revisePrompt } from "./builder.js";
import type { EventData } from "./events.js";
import { HISTORY_BRIEF_MAX, jobHistoryBrief, seedReview, type HistoryRecord, type HistorySource } from "./jobHistory.js";

/** Events oldest first, as a job wrote them; the source serves them newest first like Store.historyEventRecords. */
function source(events: [string, string | null, EventData | null][]): HistorySource {
  const records: HistoryRecord[] = events.map(([kind, detail, data], i) => ({
    at: new Date(Date.parse("2026-12-06T10:00:00Z") + i * 60_000).toISOString(), kind, detail, data, runner: null,
  }));
  return { historyEventRecords: () => [...records].reverse() };
}

const review = (confidence: number, concerns: string[], verdict: "approve" | "request_changes" = "request_changes", final = false): [string, string, EventData] =>
  ["review", `${verdict} ${confidence} medium: summary at ${confidence}`, { type: "review", v: 1, round: 1, verdict, confidence, risk: "medium", concerns, blockers: [], ...(final ? { final } : {}) }];
const devices = (passed: number, failed: string[], output = ""): [string, string, EventData] =>
  ["device_tests", `${passed} of ${passed + failed.length} passed${output ? `\n${output}` : ""}`, { type: "device_tests", v: 1, passed, failed, refused: [] }];

test("a job's first build has no brief and no seeded review", () => {
  const empty = source([["queued", "Title", null], ["claim", "won", null]]);
  assert.equal(jobHistoryBrief(empty, "j"), "");
  assert.deepEqual(seedReview(empty, "j"), { confidences: [] });
});

test("the brief names device tests that failed in every run, and says when nothing passed", () => {
  const brief = jobHistoryBrief(source([
    ["implemented", "Added the player.", null],
    devices(0, [".argent/e2e/a.yaml", ".argent/e2e/b.yaml"]),
    review(0.6, ["Play button gone"]),
    ["interrupted", "nothing to keep; starts over", null],
    ["revised", "Put the play button back.", null],
    devices(0, [".argent/e2e/a.yaml", ".argent/e2e/b.yaml", ".argent/e2e/c.yaml"], "a: step 3 timed out | no device"),
    review(0.2, ["Play button gone", "Audio card never renders"]),
  ]), "j");
  assert.match(brief, /## Earlier attempts on this job/);
  assert.match(brief, /failed in all 2 runs: a\.yaml, b\.yaml/);
  assert.match(brief, /No device test passed in any of the 2 runs/);
  assert.match(brief, /Latest review .*request_changes, confidence 0\.20/);
  assert.match(brief, /0\.60 → 0\.20/);
  assert.match(brief, /a: step 3 timed out/, "the failure output is passed on");
  assert.match(brief, /Put the play button back\./);
  assert.match(brief, /not a fact/);
  // The latest review's concerns aren't listed again under the earlier ones.
  assert.equal(brief.match(/Play button gone/g)?.length, 1);
});

test("the brief keeps to its cap, cutting the least useful sections first", () => {
  const long = "x".repeat(3000);
  const brief = jobHistoryBrief(source([
    ["implemented", long, null],
    review(0.5, Array.from({ length: 20 }, (_, i) => `concern ${i} ${"y".repeat(250)}`)),
  ]), "j");
  assert.ok(brief.length <= HISTORY_BRIEF_MAX, `${brief.length} chars`);
  assert.match(brief, /Latest review/);
  assert.ok(brief.indexOf("Latest review") < brief.indexOf("What the builder said"), "the builder's own account comes last, so it's cut first");
  assert.ok((brief.match(/concern \d+/g) ?? []).length <= 8, "a long concern list is cut");
});

test("the reviewer is seeded from the last builder-round review and the builder's answer after it", () => {
  const seeded = seedReview(source([
    review(0.7, ["old"], "approve"),
    ["revised", "first answer", null],
    review(0.5, ["missing test"]),
    ["revised", "Added the test.", null],
    review(0.9, [], "approve", true),
  ]), "j");
  assert.deepEqual(seeded.previous, { confidence: 0.5, concerns: ["missing test"], blockers: [], response: "Added the test." });
  assert.deepEqual(seeded.confidences, [0.7, 0.5], "oldest first; the final review after CI isn't a round");
});

test("only a session that starts fresh gets the brief", () => {
  const input = { task: "Task", feedback: "Fix it", history: "## Earlier attempts on this job" };
  assert.match(revisePrompt({ ...input, sessionId: null }), /Task\n\n## Earlier attempts on this job/);
  assert.doesNotMatch(revisePrompt({ ...input, sessionId: "s1" }), /Earlier attempts/);
  assert.match(revisePrompt({ ...input, sessionId: null, resumed: true }), /Earlier attempts[\s\S]*## Interrupted/);
  assert.equal(implementPrompt({ task: "Task" }), "Task");
  assert.match(implementPrompt({ task: "Task", history: "## Earlier attempts on this job" }), /Task\n\n## Earlier/);
});
