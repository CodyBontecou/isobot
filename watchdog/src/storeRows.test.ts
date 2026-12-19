import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ensureStoreRows, parseStorePush, pullStoreRows, pushStoreRows, type Sql, STORE_PUSH_LIMIT, storeSummary } from "./storeRows.js";

/** The Durable Object's SQL, played by node:sqlite. */
function sql(): Sql {
  const db = new DatabaseSync(":memory:");
  const s: Sql = {
    all: <T>(query: string, ...params: (string | number | null)[]) => db.prepare(query).all(...params) as T[],
    run: (query, ...params) => void db.prepare(query).run(...params),
    transaction: fn => {
      db.exec("BEGIN");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  ensureStoreRows(s);
  return s;
}

test("rows are kept per runner, replaced by key, and deleted by a null", () => {
  const db = sql();
  pushStoreRows(db, "mini", [
    { tbl: "cursors", pk: "[\"a\"]", data: { key: "a", value: "1" } },
    { tbl: "events", pk: "[1]", data: { id: 1, kind: "queued" } },
  ]);
  pushStoreRows(db, "laptop", [{ tbl: "cursors", pk: "[\"a\"]", data: { key: "a", value: "laptop" } }]);
  pushStoreRows(db, "mini", [{ tbl: "cursors", pk: "[\"a\"]", data: { key: "a", value: "2" } }, { tbl: "events", pk: "[1]", data: null }]);
  const page = pullStoreRows(db, "mini", 0);
  assert.deepEqual(page.rows, [{ tbl: "cursors", pk: "[\"a\"]", data: { key: "a", value: "2" } }]);
  assert.equal(page.more, false);
  assert.deepEqual(storeSummary(db, "laptop").tables, { cursors: 1 });
  assert.equal(storeSummary(db, "mini").rows, 1);
});

test("pulls page in seq order and resume from next", () => {
  const db = sql();
  pushStoreRows(db, "mini", Array.from({ length: 25 }, (_, i) => ({ tbl: "cursors", pk: JSON.stringify([`k${i}`]), data: { key: `k${i}` } })));
  const seen: string[] = [];
  let after = 0;
  for (let pages = 0; ; pages++) {
    assert.ok(pages < 10);
    const page = pullStoreRows(db, "mini", after, 10);
    seen.push(...page.rows.map(row => row.pk));
    after = page.next;
    if (!page.more) break;
  }
  assert.equal(seen.length, 25);
  assert.equal(new Set(seen).size, 25);
  assert.equal(seen[0], "[\"k0\"]");
});

test("a push body is checked: runner, table, key, data, batch and row size", () => {
  const ok = parseStorePush(JSON.stringify({ runner: "mini", rows: [{ tbl: "cursors", pk: "[\"a\"]", data: null }] }));
  assert.deepEqual(ok, { runner: "mini", rows: [{ tbl: "cursors", pk: "[\"a\"]", data: null }] });
  assert.equal(parseStorePush("nope"), "bad json");
  assert.equal(parseStorePush(JSON.stringify({ runner: "../x", rows: [] })), "bad runner");
  assert.equal(parseStorePush(JSON.stringify({ runner: "mini", rows: [{ tbl: "Jobs; DROP", pk: "[1]", data: null }] })), "bad table");
  assert.equal(parseStorePush(JSON.stringify({ runner: "mini", rows: [{ tbl: "jobs", pk: "", data: null }] })), "bad key");
  assert.equal(parseStorePush(JSON.stringify({ runner: "mini", rows: [{ tbl: "jobs", pk: "[1]", data: [1] }] })), "bad data");
  assert.equal(parseStorePush(JSON.stringify({ runner: "mini", rows: Array.from({ length: STORE_PUSH_LIMIT + 1 }, () => ({ tbl: "jobs", pk: "[1]", data: null })) })), "bad rows");
  assert.equal(parseStorePush(JSON.stringify({ runner: "mini", rows: [{ tbl: "jobs", pk: "[1]", data: { x: "a".repeat(2_000_000) } }] })), "row too large");
});
