import assert from "node:assert/strict";
import { test } from "node:test";
import { autoRetry } from "./autoRetry.js";
import { HistorySync, type HistoryClient } from "./history.js";
import { Store, type HistoryRow, type PeerHistoryRow } from "./store.js";

/** The watchdog's history routes in memory: one versioned table, rows from every runner. */
function fakeWatchdog() {
  const rows: (PeerHistoryRow & { version: number })[] = [];
  let version = 0;
  const client = (): HistoryClient => ({
    push: async (runner: string, batch: HistoryRow[]) => {
      for (const row of batch) {
        const at = rows.findIndex(r => r.runner === runner && r.kind === row.kind && r.key === row.key);
        if (at >= 0) rows.splice(at, 1);
        rows.push({ ...row, runner, version: ++version });
      }
      return { ok: true, version };
    },
    pull: async (since: number, runner: string) => {
      const page = rows.filter(r => r.version > since).sort((a, b) => a.version - b.version);
      return { rows: page.filter(r => r.runner !== runner).map(({ version: _, ...r }) => r), version: page.at(-1)?.version ?? Math.max(since, version), more: false };
    },
  });
  return { client };
}

function pair() {
  const watchdog = fakeWatchdog();
  const mini = new Store(":memory:");
  const laptop = new Store(":memory:");
  const sync = {
    mini: new HistorySync({ client: watchdog.client(), store: mini, runnerId: "mini", log: () => undefined }),
    laptop: new HistorySync({ client: watchdog.client(), store: laptop, runnerId: "MacBook-Pro", log: () => undefined }),
  };
  return { mini, laptop, sync };
}

test("each runner sees the other's jobs and events, marked with the runner", async () => {
  const { mini, laptop, sync } = pair();
  mini.enqueue("o", "r", 1, "Built on the mini");
  await new Promise(resolve => setTimeout(resolve, 5)); // #2 must be newer: in the same millisecond, the local copy sorts first
  laptop.enqueue("o", "r", 2, "Built on the laptop");
  laptop.update("o/r#2", { state: "failed", lastError: "the builder made no changes." });
  await sync.mini.tick();
  await sync.laptop.tick();
  await sync.mini.tick();

  const seen = mini.history(10);
  assert.deepEqual(seen.map(job => [job.id, job.runner, job.state]), [["o/r#2", "MacBook-Pro", "failed"], ["o/r#1", null, "queued"]]);
  assert.equal(laptop.historyJob("o/r#1")?.runner, "mini");
  assert.deepEqual(mini.historyEvents("o/r#2").map(e => [e.kind, e.runner]), [["state:failed", "MacBook-Pro"], ["queued", "MacBook-Pro"]]);
  assert.equal(mini.get("o/r#2"), null, "a peer's job never becomes one this Mac acts on");
  assert.equal(mini.historyInState("failed")[0].id, "o/r#2");
});

test("the newest copy of a job wins, whichever Mac has it", async () => {
  const { mini, laptop, sync } = pair();
  mini.enqueue("o", "r", 3, "Flaky");
  mini.update("o/r#3", { state: "failed", lastError: "timed out" });
  await sync.mini.tick();
  await new Promise(resolve => setTimeout(resolve, 5));
  // The laptop retried it later and it merged there.
  laptop.enqueue("o", "r", 3, "Flaky");
  laptop.update("o/r#3", { state: "merged" });
  await sync.laptop.tick();
  await sync.mini.tick();
  assert.equal(mini.historyJob("o/r#3")?.state, "merged");
  assert.equal(mini.historyJob("o/r#3")?.runner, "MacBook-Pro");
  assert.deepEqual(mini.historyInState("failed"), [], "no longer a failure anywhere");
});

test("the first sync sends the jobs a runner already had", async () => {
  const { mini, laptop, sync } = pair();
  laptop.enqueue("o", "r", 4, "Old work");
  laptop.historySent(Number.MAX_SAFE_INTEGER); // as if written before history sharing existed
  await sync.laptop.tick();
  await sync.mini.tick();
  assert.equal(mini.historyJob("o/r#4")?.title, "Old work");
});

test("a failed push keeps the rows for the next tick", async () => {
  const store = new Store(":memory:");
  store.enqueue("o", "r", 5, "Waits");
  let up = false;
  const sent: string[] = [];
  const client: HistoryClient = {
    push: async (_runner, rows) => { if (!up) throw new Error("fetch failed"); sent.push(...rows.map(r => r.key)); return { ok: true, version: 1 }; },
    pull: async since => ({ rows: [], version: since, more: false }),
  };
  const sync = new HistorySync({ client, store, runnerId: "mini", log: () => undefined });
  await sync.tick();
  up = true;
  await sync.tick();
  assert.ok(sent.includes("o/r#5"));
});

test("the leader retries a job that failed on the other Mac; a follower leaves it alone", async () => {
  const { mini, laptop, sync } = pair();
  laptop.enqueue("o", "r", 6, "Failed on the laptop");
  laptop.update("o/r#6", { state: "failed", lastError: "Claude Code timed out after 60 minutes" });
  await sync.laptop.tick();
  await sync.mini.tick();
  const later = new Date(Date.now() + 2 * 3_600_000);
  const rebuilt: number[] = [];
  const deps = (store: Store, leading: boolean) => ({
    store, leading,
    github: { issue: async () => ({ state: "open" as const }), note: async () => "url" },
    rebuild: async (_o: string, _r: string, n: number) => { rebuilt.push(n); return { ok: true, message: "ok" }; },
  });
  assert.deepEqual((await autoRetry(deps(laptop, false), later)).retried, [], "only the leader retries");
  assert.deepEqual((await autoRetry(deps(mini, true), later)).retried, ["o/r#6"]);
  assert.ok(mini.cursor("autoretry:o/r:6"), "the ledger is a shared cursor, so it follows the lead");
});

test("a follower closes its own resolved jobs; the leader doesn't touch another Mac's", async () => {
  const { mini, laptop, sync } = pair();
  laptop.enqueue("o", "r", 7, "Fixed by hand");
  laptop.update("o/r#7", { state: "failed", lastError: "boom" });
  await sync.laptop.tick();
  await sync.mini.tick();
  const github = { issue: async () => ({ state: "closed" as const }), note: async () => "url" };
  const rebuild = async () => ({ ok: true, message: "ok" });
  assert.deepEqual((await autoRetry({ store: mini, github, rebuild, leading: true })).closed, []);
  assert.deepEqual((await autoRetry({ store: laptop, github, rebuild, leading: false })).closed, ["o/r#7"]);
  await sync.laptop.tick();
  await sync.mini.tick();
  assert.equal(mini.historyJob("o/r#7")?.state, "closed");
});

test("a peer's copy of a job it dropped after another runner took it over is stale", async () => {
  const { mini, laptop, sync } = pair();
  mini.enqueue("o", "r", 548, "Export bug");
  mini.update("o/r#548", { state: "pr_open" });
  await new Promise(resolve => setTimeout(resolve, 5));
  // The laptop was interrupted: its copy goes back to queued (newer than the mini's), is shared, then the laptop
  // finds the mini took it over and drops it (pipeline.ts stillOurs), which deletes its row.
  laptop.enqueue("o", "r", 548, "Export bug");
  await sync.laptop.tick();
  laptop.event("o/r#548", "claim", "taken over by mini", { type: "claim", v: 1, runner: "MacBook-Pro", outcome: "superseded", holder: "mini" });
  laptop.forget("o/r#548");
  await sync.laptop.tick();
  await sync.mini.tick();
  assert.equal(mini.historyJob("o/r#548")?.state, "pr_open", "the mini's own copy, not the laptop's stale one");
  assert.deepEqual(mini.historyInState("queued"), []);
  assert.deepEqual(mini.history(10).map(job => [job.id, job.runner]), [["o/r#548", null]]);
});
