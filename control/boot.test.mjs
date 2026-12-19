import assert from "node:assert/strict";
import { test } from "node:test";
import { filesFrom } from "./boot.mjs";

test("key files land under $HOME only", () => {
  const b64 = Buffer.from("{}").toString("base64");
  assert.deepEqual(filesFrom(JSON.stringify({ ".config/isobot/key.json": b64 }), "/home/isobot").map(f => f.target), ["/home/isobot/.config/isobot/key.json"]);
  assert.throws(() => filesFrom(JSON.stringify({ "../../etc/passwd": b64 }), "/home/isobot"), /bad entry/);
  assert.throws(() => filesFrom(JSON.stringify({ "/etc/x": b64 }), "/home/isobot"), /bad entry/);
  assert.throws(() => filesFrom("[]", "/home/isobot"), /JSON object/);
  assert.deepEqual(filesFrom(undefined, "/home/isobot"), []);
});

test("the log ring keeps whole lines, the newest last, up to its limit", async () => {
  const { LogRing } = await import("./boot.mjs");
  const ring = new LogRing(3);
  ring.write("one\ntw");
  ring.write("o\nthree\nfour\n");
  const lines = ring.text().trim().split("\n").map(l => l.replace(/^\S+ /, ""));
  assert.deepEqual(lines, ["two", "three", "four"]);
  assert.deepEqual(ring.text(1).trim().split("\n").map(l => l.replace(/^\S+ /, "")), ["four"]);
});
