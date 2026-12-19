import assert from "node:assert/strict";
import test from "node:test";
import {
  compileTrace, fileName, isBranch, isSelfOrDescendant, labelFrom, nodeFile, promptOf, readDiff, readNodeInput, readRun,
  slugify, transcribe, uniqueId, WHISPER, type TreeNode,
} from "./tree-model.js";

const at = "2026-11-30T12:00:00.000Z";
function node(id: string, parent: string | null, body: string, extra: Partial<TreeNode> = {}): TreeNode {
  return {
    id, tree: "tab", kind: parent ? "turn" : "root", parent, label: id, source: parent ? "typed" : null, body, design: null,
    replays: null, revises: null, audio: null, status: parent ? "draft" : null, response: null, run: null, log: [], diff: null,
    createdAt: at, updatedAt: at, ...extra,
  };
}

test("ids are slugs, de-duplicated within 64 characters", () => {
  assert.equal(slugify("Tab — Split the Bill!"), "tab-split-the-bill");
  assert.equal(slugify("Café"), "cafe");
  assert.equal(slugify("!!!"), "tree");
  const taken = new Set(["tab", "tab-2"]);
  assert.equal(uniqueId("tab", id => taken.has(id)), "tab-3");
  const long = "a".repeat(64);
  assert.equal(uniqueId(long, id => id === long).length, 64);
});

test("branch names follow git's rules", () => {
  for (const ok of ["main", "develop", "tree/tab/t1", "release-1.2"]) assert.ok(isBranch(ok), ok);
  for (const bad of ["", "/main", "main/", "a..b", "a//b", "x.lock", "-x", "has space", "a~b"]) assert.ok(!isBranch(bad), bad);
});

test("a replay's prompt is the replayed turn's, followed through replays of replays", () => {
  const byId = new Map([
    ["root", node("root", null, "soul")],
    ["t1", node("t1", "root", "Build it")],
    ["t1-r2", node("t1-r2", "r2", "", { replays: "t1", source: null })],
    ["t1-r3", node("t1-r3", "r3", "", { replays: "t1-r2", source: null })],
  ]);
  assert.equal(promptOf(byId.get("t1-r3")!, byId), "Build it");
  assert.ok(isSelfOrDescendant("t1", "root", byId));
  assert.ok(!isSelfOrDescendant("root", "t1", byId));
});

test("the trace puts the root first and earlier responses as Exists now", () => {
  const byId = new Map([
    ["root", node("root", null, "We build small tools.", { label: "soul.md v1", design: "Ledger" })],
    ["t1", node("t1", "root", "Build a bill splitter.", { status: "built", response: "SwiftUI app." })],
    ["t2", node("t2", "t1", "Add Venmo links.")],
  ]);
  assert.equal(compileTrace({ id: "tab" }, "t2", byId), [
    "<!-- prompt tree: tab / t2 · 2 prompts -->",
    "# Root · soul.md v1", "We build small tools.", "Design system: Ledger", "",
    "# 1 · t1", "Build a bill splitter.", "Exists now: SwiftUI app.", "",
    "# 2 · t2  ← build this", "Add Venmo links.", "",
  ].join("\n"));
  assert.equal(compileTrace({ id: "tab" }, "missing", byId), "");
});

test("the node file has YAML frontmatter, the prompt and the response", () => {
  const byId = new Map([
    ["root", node("root", null, "soul")],
    ["t3b", node("t3b", "root", "Share link", { label: "Share Link" })],
    ["t4b", node("t4b", "t3b", "Venmo links", {
      label: "Venmo: per person", source: "voice", status: "built", audio: { key: "audio/tab/t4b.m4a", durationSec: 3 },
      run: { branch: "tree/tab/t4b", commit: "3f9a2c1deadbeef", pr: 4 }, response: "Done.",
    })],
  ]);
  assert.equal(fileName(byId.get("t3b")!), "t3b-share-link");
  const file = nodeFile(byId.get("t4b")!, byId);
  assert.match(file, /^---\nkind: turn\nlabel: "Venmo: per person"\nparent: "\[\[t3b-share-link\]\]"\nsource: voice\naudio: attachments\/t4b\.m4a\nstatus: built\nrun: \{ branch: tree\/tab\/t4b, commit: 3f9a2c1, pr: 4 \}\n/);
  assert.match(file, /---\n\nVenmo links\n\n## Response\n\nDone\.\n$/);
});

test("labels come from the first words when none is given", () => {
  assert.equal(labelFrom("when everyone has claimed, give me a link"), "When Everyone Has Claimed Give");
  assert.equal(labelFrom("  "), "Untitled");
});

test("inputs are checked field by field", () => {
  assert.deepEqual(readNodeInput({ parent: "t1", body: "x", status: "built", run: {} }), { parent: "t1", body: "x" });
  assert.ok("error" in (readNodeInput({ parent: "Bad Id" }) as object));
  assert.ok("error" in (readNodeInput({ source: "spoken" }) as object));
  assert.deepEqual(readRun({ issue: 3, branch: "tree/tab/t1", commit: "abc1234", extra: true }), { issue: 3, branch: "tree/tab/t1", commit: "abc1234" });
  assert.ok("error" in (readRun({ prUrl: "https://evil.example/pull/1" }) as object));
  assert.deepEqual(readDiff(["+ a", "- b", "  c"]), ["+ a", "- b", "  c"]);
  assert.ok("error" in (readDiff(["a"]) as object));
});

test("transcription uses Whisper and gives up quietly", async () => {
  const calls: { model: string; input: unknown }[] = [];
  const ai = { run: async (model: string, input: unknown) => { calls.push({ model, input }); return { text: "  Add a  share link. " }; } };
  assert.equal(await transcribe(ai, new Uint8Array([1, 2, 3])), "Add a share link.");
  assert.equal(calls[0].model, WHISPER);
  assert.deepEqual(calls[0].input, { audio: "AQID" });
  const broken = { run: async () => { throw new Error("model unavailable"); } };
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await transcribe(broken, new Uint8Array([1])), null);
  } finally {
    console.warn = warn;
  }
  assert.equal(await transcribe({ run: async () => ({ text: "" }) }, new Uint8Array([1])), null);
  assert.equal(await transcribe(undefined, new Uint8Array([1])), null);
});
