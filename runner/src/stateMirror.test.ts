import assert from "node:assert/strict";
import { test } from "node:test";
import { restoreState, type StateClient, StateMirror, type StateRow } from "./stateMirror.js";
import { type MirrorRow, Store } from "./store.js";

/** The RunnerState Durable Object's behaviour: latest row per (table, key), pages in (table, key) order. */
function fakeState(pageSize = 3): StateClient & { copies: Map<string, Map<string, StateRow>>; pushes: number; fail: boolean } {
  const copies = new Map<string, Map<string, StateRow>>();
  const client = {
    copies, pushes: 0, fail: false,
    async push(runnerId: string, changes: MirrorRow[]) {
      if (client.fail) throw new Error("state mirror: HTTP 503");
      client.pushes++;
      const copy = copies.get(runnerId) ?? new Map<string, StateRow>();
      copies.set(runnerId, copy);
      for (const { table, key, row } of changes) {
        if (row) copy.set(JSON.stringify([table, key]), { table, key, row: JSON.parse(JSON.stringify(row)) });
        else copy.delete(JSON.stringify([table, key]));
      }
      return { applied: changes.length };
    },
    async page(runnerId: string, after: string | null) {
      const all = [...(copies.get(runnerId)?.entries() ?? [])].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const start = after ? all.findIndex(([id]) => id === after) + 1 : 0;
      const slice = all.slice(start, start + pageSize);
      return { rows: slice.map(([, row]) => row), next: slice.length === pageSize ? slice.at(-1)![0] : null };
    },
    async stats(runnerId: string) {
      const tables: Record<string, number> = {};
      for (const { table } of copies.get(runnerId)?.values() ?? []) tables[table] = (tables[table] ?? 0) + 1;
      return { tables, updatedAt: null };
    },
  };
  return client;
}

function busyStore(): Store {
  const store = new Store(":memory:");
  const job = store.enqueue("o", "r", 7, "Add sync")!;
  store.update(job.id, { state: "pr_open", prNumber: 12, branch: "isobot/7-add-sync" });
  store.event(job.id, "claimed", "claim won by mini");
  store.event(job.id, "pr_opened", "#12", { type: "pr", number: 12 } as never);
  store.setCursor("triage:o/r", "2026-12-04T00:00:00Z");
  store.setCursor("o/r#7:card", "123");
  store.markSeen("triage", "o/r#8");
  store.startEffect("merge:o/r#7", job.id);
  store.finishEffect("merge:o/r#7", job.id, { sha: "abc" });
  return store;
}

const dump = (store: Store) => ({
  jobs: store.all(100), events: store.eventsSince(0), cursors: store.cursorsWithPrefix(""),
  seen: store.isSeen("triage", "o/r#8"), effect: store.effect("merge:o/r#7"), followUps: store.followUps(),
});

test("the first sync sends every row; later ones only what changed, deletions included", async () => {
  const store = busyStore();
  const client = fakeState();
  const mirror = new StateMirror({ client, store, runnerId: "mini", log: () => {} });
  const first = await mirror.tick();
  assert.ok(first.sent >= 7, `sent ${first.sent}`);
  assert.equal(store.mirrorPending(), 0);
  assert.equal((await mirror.tick()).sent, 0, "nothing changed, nothing sent");

  store.setCursor("triage:o/r", "2026-12-05T00:00:00Z");
  store.deleteCursor("o/r#7:card");
  const second = await mirror.tick();
  assert.equal(second.sent, 2);
  const copy = client.copies.get("mini")!;
  assert.equal(copy.get(JSON.stringify(["cursors", '["triage:o/r"]']))?.row.value, "2026-12-05T00:00:00Z");
  assert.equal(copy.has(JSON.stringify(["cursors", '["o/r#7:card"]'])), false, "a deleted row leaves the copy");
});

test("a failed push keeps the changes queued for the next tick", async () => {
  const store = busyStore();
  const client = fakeState();
  const logs: string[] = [];
  const mirror = new StateMirror({ client, store, runnerId: "mini", log: line => logs.push(line) });
  client.fail = true;
  const failed = await mirror.tick();
  assert.match(failed.error ?? "", /503/);
  assert.ok(store.mirrorPending() > 0);
  await mirror.tick();
  assert.equal(logs.length, 1, "the same failure is logged once");
  client.fail = false;
  await mirror.tick();
  assert.equal(store.mirrorPending(), 0);
  assert.equal(logs.at(-1), "working again");
});

test("restore rebuilds an empty store with the same jobs, timeline, cursors, marks and effects", async () => {
  const original = busyStore();
  const client = fakeState(2);
  await new StateMirror({ client, store: original, runnerId: "mini", log: () => {} }).tick();
  original.setCursor("shared:version", "41");
  await new StateMirror({ client, store: original, runnerId: "mini", log: () => {} }).tick();

  const fresh = new Store(":memory:");
  const written = await restoreState({ client, store: fresh, runnerId: "mini" });
  assert.equal(written, client.copies.get("mini")!.size);
  const before = dump(original);
  const after = dump(fresh);
  assert.deepEqual(after.jobs, before.jobs);
  assert.deepEqual(after.events, before.events);
  assert.equal(after.seen, true);
  assert.deepEqual(after.effect, before.effect);
  // The syncs with the watchdog start over, so nothing queued for the other runners is lost.
  assert.equal(fresh.cursor("shared:version"), null);
  assert.equal(fresh.cursor("triage:o/r"), "2026-12-04T00:00:00Z");
  assert.equal(fresh.mirrorPending(), 0, "restored rows aren't sent back");
  // New events carry on after the restored ones.
  fresh.event("o/r#7", "note", null);
  assert.equal(fresh.eventsSince(0).at(-1)!.id, before.events.at(-1)!.id + 1);
});

test("restore refuses a store with history, and an empty copy", async () => {
  const client = fakeState();
  await assert.rejects(restoreState({ client, store: busyStore(), runnerId: "mini" }), /fresh runner\.sqlite/);
  await assert.rejects(restoreState({ client, store: new Store(":memory:"), runnerId: "laptop" }), /no mirrored state/);
});
