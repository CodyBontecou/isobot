import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CLOSE_MIN_CONFIDENCE, holdKind, nextPursuitAt, parseVerdict, PURSUIT_DELAYS_MS, PURSUIT_PER_PASS, pursuePrs, pursuitLedger, settle,
  type PursuitVerdict,
} from "./prPursuit.js";
import { Store } from "./store.js";

const HOUR = 3_600_000;

function setup(verdicts: Record<number, Partial<PursuitVerdict>> = {}, issueState: Record<number, "open" | "closed"> = {}) {
  const store = new Store(":memory:");
  const log: string[] = [];
  const prompts: string[] = [];
  const deps = {
    store,
    cwd: "/tmp",
    labels: { review: "isobot:review", stop: "isobot:stop" },
    canMerge: () => true,
    github: {
      issue: async (_o: string, _r: string, n: number) => ({ state: issueState[n] ?? "open" as const, title: `Issue ${n}`, body: "body", labels: [], url: "u" }),
      note: async (_o: string, _r: string, n: number, body: string) => { log.push(`note ${n}: ${body}`); return "url"; },
      comment: async (_o: string, _r: string, n: number, body: string) => { log.push(`comment ${n}: ${body}`); return 1; },
      closePull: async (_o: string, _r: string, n: number) => { log.push(`closePull ${n}`); },
      closeIssue: async (_o: string, _r: string, n: number, reason?: string) => { log.push(`closeIssue ${n} ${reason}`); },
      removeLabel: async () => undefined,
    },
    agent: async (input: { prompt: string }) => {
      prompts.push(input.prompt);
      const n = Number(/Job: o\/r#(\d+)/.exec(input.prompt)?.[1]);
      return { output: { action: "continue", closeKind: null, reason: "fixable", instructions: "Answer the blocker.", confidence: 0.7, ...verdicts[n] } };
    },
  };
  return { store, deps, log, prompts };
}

function held(store: Store, number: number, reasons: string, pr = number + 100) {
  store.enqueue("o", "r", number, `Issue ${number}`);
  store.update(`o/r#${number}`, { state: "pr_open", prNumber: pr });
  store.event(`o/r#${number}`, "gate", reasons);
  return store.get(`o/r#${number}`)!;
}

const after = (iso: string, ms: number) => new Date(Date.parse(iso) + ms);

test("a held PR goes back to work with the judge's instructions once its gap is up", async () => {
  const { store, deps, log } = setup();
  const job = held(store, 1, "reviewer confidence 0.78 is below 0.85");
  assert.deepEqual((await pursuePrs(deps, after(job.updatedAt, 10 * 60_000))).continued, [], "too soon");
  const result = await pursuePrs(deps, after(job.updatedAt, PURSUIT_DELAYS_MS[0] + 1));
  assert.deepEqual(result.continued, ["o/r#1"]);
  assert.match(log[0], /^note 1: 🔁 PR pursuit, round 1 of/);
  assert.match(log[0], /confidence 0.78 is below 0.85/);
  assert.match(log[0], /Answer the blocker\./);
  assert.equal(pursuitLedger(store, "o/r#1").rounds, 1);
});

test("a round isn't started again before its revision began", async () => {
  const { deps, store } = setup();
  const job = held(store, 1, "the reviewer requested changes");
  const t = after(job.updatedAt, PURSUIT_DELAYS_MS[0] + 1);
  await pursuePrs(deps, t);
  assert.deepEqual((await pursuePrs(deps, after(t.toISOString(), 20 * HOUR))).continued, []);
  assert.deepEqual((await pursuePrs(deps, after(t.toISOString(), 25 * HOUR))).continued, ["o/r#1"], "a note nobody picked up is retried a day later");
});

test("a confident close closes the PR and the issue with the reason", async () => {
  const { deps, store, log } = setup({ 2: { action: "close", closeKind: "unsafe", reason: "It deletes user data.", confidence: 0.9 } });
  const job = held(store, 2, "the security pass has open findings: x (high)");
  const result = await pursuePrs(deps, after(job.updatedAt, PURSUIT_DELAYS_MS[0] + 1));
  assert.deepEqual(result.closed, ["o/r#2"]);
  assert.match(log[0], /comment 2: 🗑️ isobot closed this .*unsafe to merge/s);
  assert.match(log[0], /It deletes user data\./);
  assert.ok(log.includes("closePull 102"));
  assert.ok(log.includes("closeIssue 2 not_planned"));
});

test("already done closes the issue as completed", async () => {
  const { deps, store, log } = setup({ 3: { action: "close", closeKind: "already_done", confidence: 0.95 } });
  const job = held(store, 3, "the change is empty");
  await pursuePrs(deps, after(job.updatedAt, PURSUIT_DELAYS_MS[0] + 1));
  assert.ok(log.includes("closeIssue 3 completed"));
});

test("a close below the bar keeps going, and goes to the owner once rounds are used up", () => {
  const unsure = parseVerdict({ action: "close", closeKind: "cant_do", reason: "", instructions: "", confidence: CLOSE_MIN_CONFIDENCE - 0.1 });
  assert.equal(settle(unsure, false), "continue");
  assert.equal(settle(unsure, true), "owner");
  assert.equal(settle(parseVerdict({ action: "continue", confidence: 0.9 }), true), "owner");
  assert.equal(settle(parseVerdict({ action: "close", closeKind: "wont_do", confidence: 0.9 }), true), "close");
});

test("the last round tells the judge continue isn't on offer", async () => {
  const { deps, store, prompts } = setup({ 4: { action: "owner", reason: "needs your phone", confidence: 0.9 } });
  const job = held(store, 4, "the reviewer requested changes");
  store.setCursor("pursuit:o/r:4", JSON.stringify({ rounds: PURSUIT_DELAYS_MS.length, at: "2000-01-01T00:00:00.000Z" }));
  const result = await pursuePrs(deps, after(job.updatedAt, 25 * HOUR));
  assert.deepEqual(result.owner, ["o/r#4"]);
  assert.match(prompts[0], /rounds are used up/);
  assert.equal(nextPursuitAt(store.get("o/r#4")!, pursuitLedger(store, "o/r#4")), null, "not judged again until the job changes");
});

test("owner-only gate reasons are never pursued; a breaker hold waits", async () => {
  assert.equal(holdKind(['repository autonomy is "pr" (human merges)']), "owner");
  assert.equal(holdKind(["the issue was written by @x, who isn't trusted to merge without you"]), "owner");
  assert.equal(holdKind(["automatic merges in this repository are paused until 2026-12-09: bad merge"]), "wait");
  assert.equal(holdKind(["reviewer confidence 0.7 is below 0.85", "runner checks failed"]), null);
  const { deps, store, prompts } = setup();
  const job = held(store, 5, "the issue has the stop label");
  const result = await pursuePrs(deps, after(job.updatedAt, 2 * HOUR));
  assert.deepEqual(result, { continued: [], closed: [], owner: [], skipped: [] });
  assert.equal(prompts.length, 0, "no judge call");
});

test("someone else's PR is never closed: a close goes to the owner", async () => {
  const { deps, store, log } = setup({ 6: { action: "close", closeKind: "wont_do", confidence: 0.95 } });
  const job = held(store, 6, "the reviewer requested changes", 6);
  const result = await pursuePrs(deps, after(job.updatedAt, PURSUIT_DELAYS_MS[0] + 1));
  assert.deepEqual(result.owner, ["o/r#6"]);
  assert.ok(!log.some(l => l.startsWith("closePull")));
});

test("only while idle, only the leader, a few per pass, and repos that can't merge alone are skipped", async () => {
  const { deps, store } = setup();
  for (let n = 10; n < 10 + PURSUIT_PER_PASS + 2; n++) held(store, n, "the reviewer requested changes");
  // From the last job written: on a slow machine the held jobs' timestamps differ by a few ms (flaked on CI).
  const t = after(store.get(`o/r#${10 + PURSUIT_PER_PASS + 1}`)!.updatedAt, PURSUIT_DELAYS_MS[0] + 1);
  assert.deepEqual((await pursuePrs({ ...deps, leading: false }, t)).continued, []);
  assert.deepEqual((await pursuePrs({ ...deps, canMerge: () => false }, t)).continued, []);
  store.enqueue("o", "r", 99, "Queued work");
  assert.deepEqual((await pursuePrs(deps, t)).continued, [], "queued work goes first");
  store.update("o/r#99", { state: "merged" });
  assert.equal((await pursuePrs(deps, t)).continued.length, PURSUIT_PER_PASS);
});

test("a job queued behind its repository's build doesn't hold pursuit back", async () => {
  const { deps, store } = setup();
  const job = held(store, 20, "the reviewer requested changes");
  const t = after(job.updatedAt, PURSUIT_DELAYS_MS[0] + 1);
  store.enqueue("o", "busy", 1, "Building");
  store.update("o/busy#1", { state: "building" });
  store.enqueue("o", "busy", 2, "Waits for the repository's build");
  assert.deepEqual((await pursuePrs(deps, t)).continued, ["o/r#20"]);
});
