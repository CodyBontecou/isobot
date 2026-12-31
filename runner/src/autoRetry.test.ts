import assert from "node:assert/strict";
import { test } from "node:test";
import { AUTO_RETRY_DELAYS_MS, autoRetry, autoRetryLine, ledger, retryNote } from "./autoRetry.js";
import { Store } from "./store.js";

const HOUR = 60 * 60_000;

function setup(states: Record<number, "open" | "closed"> = {}) {
  const store = new Store(":memory:");
  const notes: string[] = [];
  const rebuilt: number[] = [];
  const deps = {
    store,
    github: {
      issue: async (_o: string, _r: string, n: number) => ({ state: states[n] ?? "open" as const }),
      note: async (_o: string, _r: string, n: number, body: string) => { notes.push(`${n}: ${body}`); return "url"; },
    },
    rebuild: async (_o: string, _r: string, n: number) => { rebuilt.push(n); return { ok: true, message: "ok" }; },
  };
  return { store, deps, notes, rebuilt };
}

function failed(store: Store, number: number, error: string, state: "failed" | "stopped" = "failed") {
  store.enqueue("o", "r", number, `Issue ${number}`);
  return store.update(`o/r#${number}`, { state, lastError: error });
}

test("a failed job is retried once its backoff is up, with the last error as a note", async () => {
  const { store, deps, notes, rebuilt } = setup();
  const job = failed(store, 1, "Claude Code timed out after 60 minutes");
  const failedAt = Date.parse(job.updatedAt);
  assert.deepEqual((await autoRetry(deps, new Date(failedAt + HOUR / 2))).retried, [], "too soon");
  assert.deepEqual((await autoRetry(deps, new Date(failedAt + HOUR + 1))).retried, ["o/r#1"]);
  assert.deepEqual(rebuilt, [1]);
  assert.match(notes[0], /Automatic retry 1 of 3/);
  assert.match(notes[0], /> Claude Code timed out/);
  assert.match(notes[0], /smallest change/);
  assert.equal(ledger(store, "o/r#1").count, 1);
});

test("retries stop after the last backoff step", async () => {
  const { store, deps, rebuilt } = setup();
  const job = failed(store, 2, "boom");
  store.setCursor("autoretry:o/r#2", JSON.stringify({ count: AUTO_RETRY_DELAYS_MS.length, at: job.updatedAt }));
  await autoRetry(deps, new Date(Date.parse(job.updatedAt) + 30 * 24 * HOUR - 1));
  assert.deepEqual(rebuilt, []);
  assert.match(autoRetryLine(store, store.get("o/r#2")!)!, /used up/);
});

test("nothing is retried while work is queued", async () => {
  const { store, deps, rebuilt } = setup();
  const job = failed(store, 3, "boom");
  store.enqueue("o", "r", 4, "Queued");
  await autoRetry(deps, new Date(Date.parse(job.updatedAt) + 2 * HOUR));
  assert.deepEqual(rebuilt, []);
});

test("a job queued behind its repository's build, or blocked on others, doesn't hold retries back", async () => {
  const { store, deps, rebuilt } = setup();
  const job = failed(store, 3, "boom");
  store.enqueue("o", "busy", 1, "Building");
  store.update("o/busy#1", { state: "building" });
  store.enqueue("o", "busy", 2, "Waits for the repository's build");
  store.enqueue("o", "other", 3, "Waits on a dependency");
  store.update("o/other#3", { state: "blocked" });
  await autoRetry(deps, new Date(Date.parse(job.updatedAt) + 2 * HOUR));
  assert.deepEqual(rebuilt, [3]);
});

test("failed and stopped jobs whose issue closed are marked closed; open stopped jobs are left alone", async () => {
  const { store, deps, rebuilt } = setup({ 5: "closed", 6: "closed" });
  failed(store, 5, "boom");
  failed(store, 6, "", "stopped");
  const open = failed(store, 7, "", "stopped");
  const result = await autoRetry(deps, new Date(Date.parse(open.updatedAt) + 2 * HOUR));
  assert.deepEqual(result.closed.sort(), ["o/r#5", "o/r#6"]);
  assert.equal(store.get("o/r#5")!.state, "closed");
  assert.equal(store.get("o/r#7")!.state, "stopped");
  assert.deepEqual(rebuilt, []);
});

test("at most a couple of retries start per pass", async () => {
  const { store, deps, rebuilt } = setup();
  for (const n of [10, 11, 12]) failed(store, n, "boom");
  await autoRetry(deps, new Date(Date.now() + 2 * HOUR));
  assert.equal(rebuilt.length, 2);
});

test("the note asks a builder that changed nothing to say why", () => {
  assert.match(retryNote({ lastError: "the builder made no changes." }, 2), /Already done:/);
});

function withIssue(deps: ReturnType<typeof setup>["deps"], issue: { body: string; comments: { id: number; author: string; body: string }[] }) {
  return {
    ...deps,
    github: {
      ...deps.github,
      issue: async () => ({ state: "open" as const, title: "T", body: issue.body }),
      issueComments: async () => issue.comments,
    },
  };
}

const RUNNER = "<!-- isobot:runner -->";

test("a builder that made no changes isn't retried until the issue gets new information", async () => {
  const { store, deps, rebuilt, notes } = setup();
  const job = failed(store, 7, "the builder made no changes.");
  const issue = { body: "Crash, no log", comments: [{ id: 10, author: "isobot", body: `⚠️ isobot couldn't finish this\n\n${RUNNER}` }] };
  const d = withIssue(deps, issue);
  const at = Date.parse(job.updatedAt);
  let result = await autoRetry(d, new Date(at + 2 * HOUR));
  assert.deepEqual(result.retried, []);
  assert.deepEqual(result.waiting, ["o/r#7"]);
  assert.match(autoRetryLine(store, store.get("o/r#7")!)!, /waits for new information/);
  // isobot's own comments change nothing.
  issue.comments.push({ id: 11, author: "isobot", body: `🔁 something\n\n${RUNNER}` });
  result = await autoRetry(d, new Date(at + 3 * HOUR));
  assert.deepEqual(result.retried, []);
  // Someone else answers: the next pass (after the 30-minute re-read gap) retries.
  issue.comments.push({ id: 12, author: "tester", body: "It crashes when I go to the Home Screen" });
  result = await autoRetry(d, new Date(at + 3 * HOUR + 10 * 60_000));
  assert.deepEqual(result.retried, [], "not re-read within 30 minutes");
  result = await autoRetry(d, new Date(at + 4 * HOUR));
  assert.deepEqual(result.retried, ["o/r#7"]);
  assert.deepEqual(rebuilt, [7]);
  assert.equal(notes.length, 1);
});

test("an edited issue counts as new information for a no-change failure", async () => {
  const { store, deps, rebuilt } = setup();
  const job = failed(store, 8, "the builder made no changes.");
  const issue = { body: "UI broken", comments: [] as { id: number; author: string; body: string }[] };
  const d = withIssue(deps, issue);
  const at = Date.parse(job.updatedAt);
  await autoRetry(d, new Date(at + 2 * HOUR));
  issue.body = "UI broken on the capture screen in the thumb layout; screenshot attached";
  await autoRetry(d, new Date(at + 3 * HOUR));
  assert.deepEqual(rebuilt, [8]);
});

test("a reply that came before the first look at a no-change failure still counts", async () => {
  const { store, deps, rebuilt } = setup();
  const job = failed(store, 9, "the builder made no changes.");
  const d = withIssue(deps, { body: "x", comments: [
    { id: 1, author: "reporter", body: "original report" },
    { id: 2, author: "isobot", body: `⚠️ couldn't finish\n\n${RUNNER}` },
    { id: 3, author: "reporter", body: "here is the log" },
  ] });
  await autoRetry(d, new Date(Date.parse(job.updatedAt) + 2 * HOUR));
  assert.deepEqual(rebuilt, [9]);
});

test("without a comment reader a no-change failure is skipped, not retried blind", async () => {
  const { store, deps, rebuilt } = setup();
  const job = failed(store, 10, "the builder made no changes.");
  const result = await autoRetry(deps, new Date(Date.parse(job.updatedAt) + 2 * HOUR));
  assert.deepEqual(rebuilt, []);
  assert.match(result.skipped[0], /no comment reader/);
});
