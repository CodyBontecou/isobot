import assert from "node:assert/strict";
import { test } from "node:test";
import { MIRROR_TABLES, type MirrorRow, Store } from "./store.js";
import { httpStoreMirror, restoreIfFresh, StoreMirror, type StoreMirrorClient, type StorePushRow } from "./storeMirror.js";

/** The watchdog's store routes (watchdog/src/storeRows.ts), in memory: one row per (runner, table, key), seq per runner. */
class FakeWatchdog implements StoreMirrorClient {
  rows = new Map<string, { runner: string; tbl: string; pk: string; data: string; seq: number }>();
  pushes: StorePushRow[][] = [];
  failNext = 0;
  /** Runs during a push, before it's stored: a write racing the request. */
  duringPush: (() => void) | null = null;

  async push(runner: string, rows: StorePushRow[]) {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error("watchdog store: HTTP 503");
    }
    this.duringPush?.();
    this.duringPush = null;
    this.pushes.push(rows);
    let seq = Math.max(0, ...[...this.rows.values()].filter(row => row.runner === runner).map(row => row.seq));
    for (const row of rows) {
      const key = JSON.stringify([runner, row.tbl, row.pk]);
      if (row.data === null) this.rows.delete(key);
      else this.rows.set(key, { runner, tbl: row.tbl, pk: row.pk, data: JSON.stringify(row.data), seq: ++seq });
    }
    return { ok: true, stored: rows.length };
  }

  async pull(runner: string, after: number, limit: number) {
    const mine = [...this.rows.values()].filter(row => row.runner === runner && row.seq > after).sort((a, b) => a.seq - b.seq);
    const page = mine.slice(0, limit);
    return {
      rows: page.map(row => ({ tbl: row.tbl, pk: row.pk, data: JSON.parse(row.data) as Record<string, unknown> })),
      next: page.at(-1)?.seq ?? after, more: mine.length > page.length,
    };
  }

  async summary(runner: string) {
    const mine = [...this.rows.values()].filter(row => row.runner === runner);
    const tables: Record<string, number> = {};
    for (const row of mine) tables[row.tbl] = (tables[row.tbl] ?? 0) + 1;
    return { rows: mine.length, seq: Math.max(0, ...mine.map(row => row.seq)), tables };
  }

  get(runner: string, tbl: string, pk: unknown[]): Record<string, unknown> | undefined {
    const row = this.rows.get(JSON.stringify([runner, tbl, JSON.stringify(pk)]));
    return row ? JSON.parse(row.data) as Record<string, unknown> : undefined;
  }
}

function mirrored(): { store: Store; watchdog: FakeWatchdog; mirror: StoreMirror; logs: string[] } {
  const store = new Store(":memory:");
  store.setMirrorJournaling(true);
  const watchdog = new FakeWatchdog();
  const logs: string[] = [];
  const mirror = new StoreMirror({ client: watchdog, store, runnerId: "mini", log: line => logs.push(line) });
  return { store, watchdog, mirror, logs };
}

/** Every mirrored table's rows, for comparing two stores. */
function dump(store: Store): Record<string, unknown[]> {
  const db = (store as unknown as { db: import("node:sqlite").DatabaseSync }).db;
  return Object.fromEntries(MIRROR_TABLES.map(table => [table.name,
    db.prepare(`SELECT * FROM ${table.name} ORDER BY ${table.key.join(", ")}`).all().map(row => ({ ...row }))]));
}

function journal(store: Store): { tbl: string; pk: string }[] {
  return store.mirrorChanges(10_000).map(({ tbl, pk }) => ({ tbl, pk }));
}

test("the journal notes inserts, updates and deletes on every mirrored table, by primary key", () => {
  const store = new Store(":memory:");
  store.setMirrorJournaling(true);
  const job = store.enqueue("o", "r", 1, "Add dark mode")!;
  store.update(job.id, { state: "building" });
  store.setCursor("triage:discord", "100");
  store.markSeen("triage", "a");
  store.schedule(job.id, "ci", new Date(), { pr: 1 });
  store.startEffect("release:o/r#1", job.id);
  const tables = new Set(journal(store).map(entry => entry.tbl));
  for (const table of MIRROR_TABLES) assert.ok(tables.has(table.name), `${table.name} is journaled`);
  assert.ok(journal(store).some(entry => entry.tbl === "seen" && entry.pk === JSON.stringify(["triage", "a"])), "composite keys are JSON arrays");
  assert.ok(journal(store).some(entry => entry.tbl === "events" && entry.pk === "[1]"), "event ids are numbers");

  store.mirrorAcked(store.mirrorChanges(10_000));
  assert.equal(store.mirrorStatus().backlog, 0);
  store.clearFollowUp(job.id, "ci");
  store.forget(job.id);
  const deleted = store.mirrorChanges(10_000);
  assert.deepEqual(deleted.filter(change => change.tbl === "jobs" || change.tbl === "followups").map(change => [change.tbl, change.data]),
    [["followups", null], ["jobs", null]], "a delete is journaled with no data");
});

test("nothing is journaled until journaling is on, and turning it on queues every row; off forgets the journal", () => {
  const store = new Store(":memory:");
  store.enqueue("o", "r", 1, "x");
  store.setCursor("k", "v");
  assert.equal(store.mirrorStatus().backlog, 0, "off by default: the Macs' stores don't grow a journal");
  const queued = store.setMirrorJournaling(true);
  assert.equal(queued, store.mirrorStatus().backlog);
  assert.ok(journal(store).some(entry => entry.tbl === "jobs" && entry.pk === JSON.stringify(["o/r#1"])));
  assert.ok(journal(store).some(entry => entry.tbl === "cursors" && entry.pk === JSON.stringify(["k"])));
  assert.equal(store.setMirrorJournaling(true), 0, "already on: nothing queued again");
  store.setMirrorJournaling(false);
  assert.equal(store.mirrorStatus().backlog, 0);
  store.setCursor("k", "w");
  assert.equal(store.mirrorStatus().backlog, 0);
});

test("the mirror sends rows and acknowledges them; a row written during the push stays for the next one", async () => {
  const { store, watchdog, mirror } = mirrored();
  store.setCursor("a", "1");
  store.setCursor("b", "1");
  watchdog.duringPush = () => store.setCursor("a", "2");
  await mirror.sync();
  assert.equal(watchdog.get("mini", "cursors", ["b"])?.value, "1");
  // The racing write was acknowledged neither as "1" nor lost: it went in the run the racing call queued, or waits.
  await mirror.sync();
  assert.equal(watchdog.get("mini", "cursors", ["a"])?.value, "2");
  assert.equal(store.mirrorStatus().backlog, 0);
  assert.ok(store.mirrorStatus().pushedAt);
});

test("mirrorAcked keeps an entry whose seq moved since it was read", () => {
  const store = new Store(":memory:");
  store.setMirrorJournaling(true);
  store.setCursor("builds:a", "1");
  const read = store.mirrorChanges();
  store.setCursor("builds:a", "2");
  store.mirrorAcked(read);
  const left = store.mirrorChanges();
  assert.equal(left.length, 1);
  assert.equal(left[0].data?.value, "2");
});

test("a failed push keeps the journal, backs off and logs once; the next one sends it", async () => {
  let now = 1_000_000;
  const store = new Store(":memory:");
  store.setMirrorJournaling(true);
  const watchdog = new FakeWatchdog();
  const logs: string[] = [];
  const mirror = new StoreMirror({ client: watchdog, store, runnerId: "mini", log: line => logs.push(line), now: () => now });
  store.setCursor("builds:a", "1");
  watchdog.failNext = 2;
  assert.equal(await mirror.sync(), 0);
  assert.equal(await mirror.sync(), 0);
  assert.equal(logs.length, 1, "the same failure is logged once");
  assert.match(store.mirrorStatus().error ?? "", /503/);
  assert.equal(store.mirrorStatus().backlog, 1);
  now += 10_000;
  assert.equal(await mirror.sync(), 1, "one row: a job-free cursor that isn't shared");
  assert.equal(store.mirrorStatus().backlog, 0);
  assert.equal(store.mirrorStatus().error, null);
  assert.deepEqual(logs.at(-1), "working again");
});

test("an effect-ledger write kicks a sync soon", async () => {
  const { store, watchdog, mirror } = mirrored();
  mirror.start();
  try {
    store.startEffect("release:o/r#1", "o/r#1");
    // Well before the 2 s clock; polled, so a busy test machine doesn't make it flaky.
    for (let waited = 0; waited < 1500 && !watchdog.get("mini", "effects", ["release:o/r#1"]); waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(watchdog.get("mini", "effects", ["release:o/r#1"])?.status, "started");
  } finally {
    mirror.stop();
  }
});

test("flush sends what's left and says whether it all went", async () => {
  const { store, watchdog, mirror } = mirrored();
  store.setCursor("a", "1");
  assert.equal(await mirror.flush(1000), true);
  assert.equal(watchdog.get("mini", "cursors", ["a"])?.value, "1");
  const hung = new StoreMirror({ client: { ...watchdog, push: () => new Promise(() => undefined) } as unknown as StoreMirrorClient, store, runnerId: "mini", log: () => undefined });
  store.setCursor("a", "2");
  assert.equal(await hung.flush(50), false, "a watchdog that doesn't answer doesn't hold the shutdown");
});

test("round trip: a store mirrored to the watchdog restores into a new disk with the same rows, event ids included", async () => {
  const { store, watchdog, mirror } = mirrored();
  const job = store.enqueue("o", "r", 1, "Add dark mode")!;
  store.update(job.id, { state: "pr_open", prNumber: 7, branch: "isobot/1-dark" });
  store.enqueue("o", "r", 2, "Gone");
  store.forget("o/r#2");
  store.setCursor("triage:discord", "100");
  store.setCursor("discord:o/r#1", "card");
  store.setCursor("shared:history_version", "42");
  store.markSeen("github", "o/r#5");
  store.schedule(job.id, "ci", new Date("2026-12-04T12:00:00Z"), { pr: 7 }, new Date("2026-12-04T11:00:00Z"));
  store.startEffect("release:o/r#1:merge", job.id);
  store.finishEffect("release:o/r#1:merge", job.id, { sha: "abc" });
  store.event(null, "note", "a".repeat(5000));
  // Shared and history outboxes as they stand: some sent, some not.
  store.historySent(store.historyChanges(3).seq);
  await mirror.sync();
  assert.equal(store.mirrorStatus().backlog, 0);
  const before = dump(store);

  const fresh = new Store(":memory:");
  assert.equal(await restoreIfFresh(fresh, watchdog, "mini", () => undefined), watchdog.rows.size);
  const after = dump(fresh);
  const peerVersion = (rows: unknown[]) => rows.filter(row => (row as { key: string }).key !== "shared:history_version");
  assert.deepEqual({ ...after, cursors: after.cursors }, { ...before, cursors: peerVersion(before.cursors) },
    "every row back, the peer-history bookmark aside (peer history is fetched again)");
  assert.equal(fresh.get("o/r#2"), null, "a deleted row stays deleted");
  assert.equal(fresh.mirrorStatus().backlog, 0, "restored rows aren't journaled again");
  assert.equal(fresh.mirrorJournaling(), true);
  assert.ok(fresh.mirrorStatus().restoredAt);
  // New writes after the restore are journaled, and new events don't reuse ids other runners may have seen.
  const lastId = fresh.lastEventId();
  fresh.event(null, "after", null);
  assert.ok(fresh.lastEventId() > lastId + 1000);
  assert.ok(fresh.mirrorStatus().backlog > 0);
});

test("restore never touches a store that has state, and a runner with nothing in the watchdog starts fresh", async () => {
  const watchdog = new FakeWatchdog();
  await watchdog.push("mini", [{ tbl: "cursors", pk: JSON.stringify(["a"]), data: { key: "a", value: "old" } }]);
  const existing = new Store(":memory:");
  existing.setCursor("a", "mine");
  assert.equal(await restoreIfFresh(existing, watchdog, "mini"), null);
  assert.equal(existing.cursor("a"), "mine");
  assert.throws(() => existing.restoreMirror([{ tbl: "cursors", pk: "[\"a\"]", data: { key: "a", value: "old" } }]), /refusing/);
  assert.equal(await restoreIfFresh(new Store(":memory:"), watchdog, "laptop", () => undefined), 0);
});

test("restore pages through the watchdog and drops unknown tables and columns", async () => {
  const watchdog = new FakeWatchdog();
  const rows: StorePushRow[] = Array.from({ length: 2500 }, (_, i) => ({ tbl: "cursors", pk: JSON.stringify([`k${i}`]), data: { key: `k${i}`, value: String(i), future: 1 } }));
  rows.push({ tbl: "not_a_table", pk: "[1]", data: { x: 1 } });
  await watchdog.push("mini", rows);
  const fresh = new Store(":memory:");
  const restored = await restoreIfFresh(fresh, watchdog, "mini", () => undefined);
  assert.equal(restored, 2500);
  assert.equal(fresh.cursor("k2499"), "2499");
});

test("restore loads the outboxes as they were, not as refilled by the tables' own triggers", () => {
  const rows: MirrorRow[] = [
    { tbl: "cursors", pk: "[\"triage:discord\"]", data: { key: "triage:discord", value: "100" } },
    { tbl: "jobs", pk: "[\"o/r#1\"]", data: { id: "o/r#1", owner: "o", repo: "r", number: 1, title: "t", state: "queued", attempts: 0, created_at: "2026-12-04T00:00:00Z", updated_at: "2026-12-04T00:00:00Z", kind: "issue", revising: 0 } },
    { tbl: "shared_outbox", pk: "[\"cursors\",\"x\"]", data: { tbl: "cursors", key: "x", seq: 9 } },
  ];
  const store = new Store(":memory:");
  store.restoreMirror(rows);
  assert.deepEqual(store.sharedChanges().rows.map(row => row.key), ["x"], "the restored cursor isn't sent to the shared state as new");
  assert.equal(store.historyChanges().rows.length, 0, "the restored job isn't sent to the history as new");
});

test("httpStoreMirror uses the heartbeat's address and token", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ ok: true, stored: 1, rows: [], next: 0, more: false }), { status: 200 });
  }) as unknown as typeof fetch;
  const client = httpStoreMirror("https://watchdog.example/ping/secret", fakeFetch);
  await client.push("mini", [{ tbl: "cursors", pk: "[\"a\"]", data: null }]);
  await client.pull("mini", 5, 100);
  assert.equal(calls[0].url, "https://watchdog.example/store/secret");
  assert.equal(calls[0].init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { runner: "mini", rows: [{ tbl: "cursors", pk: "[\"a\"]", data: null }] });
  assert.equal(calls[1].url, "https://watchdog.example/store/secret?runner=mini&after=5&limit=100");
  assert.throws(() => httpStoreMirror("https://watchdog.example/heartbeat"), /ping/);
});
