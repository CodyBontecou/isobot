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
