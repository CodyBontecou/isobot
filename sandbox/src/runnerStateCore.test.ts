import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeCursor, encodeCursor, parseChanges } from "./runnerStateCore.js";

test("a runner's batch is checked before it's stored", () => {
  const changes = parseChanges({ changes: [{ table: "jobs", key: '["o/r#1"]', row: { id: "o/r#1" } }, { table: "cursors", key: '["x"]', row: null }] });
  assert.equal(changes.length, 2);
  assert.equal(changes[1].row, null);
  assert.throws(() => parseChanges({}), /array/);
  assert.throws(() => parseChanges({ changes: Array(1001).fill({ table: "jobs", key: "k", row: null }) }), /at most/);
  assert.throws(() => parseChanges({ changes: [{ table: "jobs; DROP", key: "k", row: null }] }), /bad table/);
  assert.throws(() => parseChanges({ changes: [{ table: "jobs", key: "", row: null }] }), /bad key/);
  assert.throws(() => parseChanges({ changes: [{ table: "jobs", key: "k", row: [1] }] }), /object or null/);
});

test("page cursors round-trip and junk is refused", () => {
  assert.deepEqual(decodeCursor(encodeCursor("events", "[42]")), ["events", "[42]"]);
  assert.deepEqual(decodeCursor(null), ["", ""]);
  assert.throws(() => decodeCursor(btoa("[1]")), /bad cursor/);
});
