import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { BoardItem } from "./dashboard.js";
import type { SweepResult } from "./prSweep.js";
import { formatQueue, moreKey, queueSnapshot, type QueueInputs } from "./queue.js";
import { NEEDS_EVERY_MS, NeedsCache } from "./queueNeeds.js";
import { apply, initialState, render } from "./queueTui.js";
import type { HistoryJob, JobState } from "./store.js";

const NOW = new Date("2026-12-04T12:00:00Z");

function item(number: number, labels: string[], fields: Partial<BoardItem> = {}): BoardItem {
  return {
    repo: "me/App", number, kind: "issue", title: `Item ${number}`, url: `https://github.com/me/App/issues/${number}`, state: "open",
    merged: false, draft: false, author: "me", labels, comments: 0, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
    closedAt: null, source: { kind: "github" }, ...fields,
  };
}
const pull = (number: number, status: string, action: string | null, fields: Partial<BoardItem> = {}) =>
  item(number, [], { kind: "pr", attention: { status, reason: `why ${number}`, action, at: "" }, ...fields });

function job(number: number, state: JobState, fields: Partial<HistoryJob> = {}): HistoryJob {
  return {
    id: `me/app#${number}`, owner: "me", repo: "app", number, title: `Issue ${number}`, state, branch: null, prNumber: null,
    sessionId: null, attempts: 0, lastError: null, notBefore: null, revising: false, kind: "issue",
    createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-04T11:00:00Z", runner: null, ...fields,
  };
}

function snap(jobs: HistoryJob[], items: BoardItem[] | null, errors: string[] = []) {
  const input: QueueInputs = {
    now: NOW, aliveMs: 90_000, paused: false, pausedUntil: null, followUps: [], retryLine: () => null, jobs,
    heartbeat: { at: "2026-12-04T11:59:30Z", pid: 1, activeJobs: [], queued: 0, buildsPausedUntil: null, manuallyPaused: false, lastTriageAt: null, lastCycleError: null },
    needs: items && { at: NOW.toISOString(), items, errors },
  };
  return queueSnapshot(input);
}

test("totals follow the board's rules, and an item already in a section isn't listed again", () => {
  const s = snap([job(1, "queued", { prNumber: 20 }), job(9, "awaiting_ship")], [
    item(1, ["isobot:review"]), item(2, ["isobot:proposed"]), item(3, ["isobot:failed"]), item(4, ["isobot:ready"]),
    item(5, ["isobot:proposed"], { state: "closed" }),
    pull(20, "failing", "fix CI"), pull(21, "ready", "merge it"), pull(22, "review", "merge it"), pull(23, "runner", null),
  ]);
  assert.equal(s.needsYou!.total, 4);
  assert.deepEqual(s.needsYou!.jobs.map(j => j.number), [9, 3, 2]);
  assert.equal(s.prs!.total, 2);
  assert.deepEqual(s.prs!.jobs.map(j => [j.number, j.note]), [[21, "why 21 · merge it"]]);
  const text = formatQueue(s, { width: 120 });
  assert.match(text, /4 need you · 2 PRs/);
  assert.match(text, /Needs you \(4\)\n {2}── ready to ship \(1\)/);
  assert.match(text, /1 more already listed above/);
});

test("before the first GitHub read there are no sections; a failed repository is named", () => {
  assert.doesNotMatch(formatQueue(snap([], null)), /need you/i);
  assert.match(formatQueue(snap([], [], ["me/app"])), /couldn't read me\/app/);
});

test("the tab folds a long group; its last line opens and closes it", () => {
  const s = snap([], Array.from({ length: 9 }, (_, i) => item(i + 1, ["isobot:proposed"])));
  const options = { width: 120, height: 60, color: false, details: () => [] };
  const key = moreKey("needsYou", s.needsYou!.jobs[0].group!);
  const folded = render(s, { ...initialState(), selected: key }, options);
  assert.equal(folded.items.length, 6);
  assert.equal(folded.state.selected, key);
  assert.ok(folded.lines.some(l => l.includes("… 4 more")));
  const opened = apply(folded.state, { type: "key", key: "toggle" }, { items: folded.items, hits: folded.hits, page: 10 });
  const open = render(s, opened.state, options);
  assert.equal(open.items.length, 10);
  assert.ok(open.lines.some(l => l.includes("show fewer")));
  // Not a job: there's no conversation to open.
  assert.equal(apply(open.state, { type: "key", key: "claude" }, { items: open.items, hits: open.hits, page: 10 }).effect, null);
});

test("the cache reads every few minutes, shares its file and keeps a repository whose read failed", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "needs-"));
  let reads = 0;
  let fail = false;
  const source = {
    repos: () => ["me/App"],
    read: async () => { reads++; if (fail) throw new Error("502"); return [item(1, ["isobot:proposed"]), item(2, []), item(3, [], { kind: "pr" as const })]; },
    sweep: () => ({ at: "", pulls: [{ repo: "me/app", number: 3, status: "ready", reason: "green", action: "merge it" }] }) as unknown as SweepResult,
  };
  const cache = NeedsCache.in(home, source);
  assert.equal(cache.latest(), null);
  await Promise.all([cache.refresh(NOW), cache.refresh(NOW)]);
  await cache.refresh(NOW);
  assert.equal(reads, 1);
  assert.deepEqual(NeedsCache.in(home, source).latest()!.items.map(i => i.number), [1, 3]);
  assert.equal(cache.latest()!.items[1].attention!.action, "merge it");
  fail = true;
  await cache.refresh(new Date(NOW.getTime() + NEEDS_EVERY_MS));
  assert.equal(reads, 2);
  assert.deepEqual(cache.latest()!.errors, ["me/App"]);
  assert.equal(cache.latest()!.items.length, 2);
});
