import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions, type V4MiniflareOptions } from "miniflare";

type Json = Record<string, any>;

test("Prompt Tree: the app keeps trees and nodes, the runner builds what's sent", async t => {
  const directory = await mkdtemp(join(tmpdir(), "isobot-tree-http-"));
  const bundle = join(directory, "worker.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("./index.ts", import.meta.url))],
    bundle: true, format: "esm", platform: "browser", conditions: ["workerd"],
    external: ["cloudflare:*", "node:*", "path"], outfile: bundle,
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire('/worker.mjs');" },
  });
  const options: V4MiniflareOptions = {
    workers: [{
      name: "isobot-tree-http-test", modules: true, scriptPath: bundle, modulesRoot: directory,
      compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
      bindings: { ISOBOT_API_TOKEN: "test-isobot-token", PROMPT_API_TOKEN: "test-runner-token", TREE_API_TOKEN: "test-app-token", PI_MODEL: "test-model", TREE_ALLOWED_ORIGINS: "https://prompt-tree.pages.dev,https://*.prompt-tree.pages.dev" },
      durableObjects: { PromptTree: { className: "PromptTree", useSQLite: true } },
      r2Buckets: { TREE_AUDIO: "isobot-prompt-tree" },
    }],
  };
  const runtime = new Miniflare(convertV4MiniflareOptions(options));
  const call = async (path: string, init: { method?: string; token?: string | null; json?: unknown; body?: Uint8Array; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { ...init.headers };
    const token = init.token === undefined ? "test-app-token" : init.token;
    if (token) headers.Authorization = `Bearer ${token}`;
    let body: string | Uint8Array | undefined = init.body;
    if (init.json !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(init.json); }
    const response = await runtime.dispatchFetch(`https://test${path}`, { method: init.method ?? "GET", headers, body });
    const type = response.headers.get("Content-Type") ?? "";
    return { status: response.status, body: (type.includes("json") ? await response.json() : new Uint8Array(await response.arrayBuffer())) as Json };
  };
  const runner = { token: "test-runner-token" };
  const put = (path: string, json: unknown) => call(path, { method: "PUT", json });
  const post = (path: string, json: unknown = {}, token?: string) => call(path, { method: "POST", json, token });

  try {
    await t.test("auth: the app token reaches app routes only; the runner token reaches everything", async () => {
      assert.deepEqual((await call("/api/tree/health")).body, { ok: true });
      assert.equal((await call("/api/tree/health", { token: null })).status, 401);
      const wrong = await call("/api/tree/health", { token: "nope" });
      assert.equal(wrong.status, 401);
      assert.equal(wrong.body.error, "unauthorized");
      assert.equal(typeof wrong.body.message, "string");
      assert.equal((await call("/api/tree/pending")).status, 401, "the app can't read the runner's queue");
      assert.equal((await call("/api/tree/runs/x/y/claim", { method: "POST", json: { runner: "mini" } })).status, 401);
      assert.equal((await call("/api/tree/pending", runner)).status, 200);
      assert.equal((await call("/api/tree/trees", runner)).status, 200);
      assert.equal((await call("/api/tree/health", { token: "test-isobot-token" })).status, 200);
    });

    await t.test("cors: the web app's origins get preflights and headers, others don't", async () => {
      const pre = (origin: string) => runtime.dispatchFetch("https://test/api/tree/trees", { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "PUT" } });
      const ok = await pre("https://prompt-tree.pages.dev");
      assert.equal(ok.status, 204);
      assert.equal(ok.headers.get("Access-Control-Allow-Origin"), "https://prompt-tree.pages.dev");
      assert.match(ok.headers.get("Access-Control-Allow-Headers") ?? "", /Authorization/);
      assert.equal((await pre("https://abc123.prompt-tree.pages.dev")).status, 204, "preview deploys");
      assert.equal((await pre("https://evil.example")).status, 403);
      assert.equal((await pre("https://evilprompt-tree.pages.dev")).status, 403);
      const get = await runtime.dispatchFetch("https://test/api/tree/health", { headers: { Origin: "https://prompt-tree.pages.dev", Authorization: "Bearer test-app-token" } });
      assert.equal(get.headers.get("Access-Control-Allow-Origin"), "https://prompt-tree.pages.dev");
      await get.arrayBuffer();
      const other = await runtime.dispatchFetch("https://test/api/tree/health", { headers: { Origin: "https://evil.example", Authorization: "Bearer test-app-token" } });
      assert.equal(other.headers.get("Access-Control-Allow-Origin"), null);
      await other.arrayBuffer();
    });

    await t.test("creating a tree makes its root, with a de-duplicated slug", async () => {
      const first = await post("/api/tree/trees", { name: "Tab", description: "Split the bill" });
      assert.equal(first.status, 201);
      assert.equal(first.body.tree.id, "tab");
      assert.equal(first.body.tree.baseBranch, "main");
      assert.equal(first.body.tree.repo, null);
      assert.match(first.body.tree.hue, /^#[0-9a-f]{6}$/);
      assert.deepEqual(first.body.nodes.map((n: Json) => [n.id, n.kind, n.parent, n.status]), [["root", "root", null, null]]);
      const second = await post("/api/tree/trees", { name: "Tab!" });
      assert.equal(second.body.tree.id, "tab-2");
      assert.equal((await post("/api/tree/trees", { name: "  " })).status, 400);
    });

    await t.test("turns chain from the root; drafts edit freely, parents must exist and can't loop", async () => {
      await put("/api/tree/trees/tab/nodes/root", { body: "We build small tools that respect people.", design: "Ledger", label: "soul.md v1" });
      const t1 = await put("/api/tree/trees/tab/nodes/t1", { parent: "root", body: "Build a tiny bill splitter.", source: "typed", label: "Bill Splitter" });
      assert.equal(t1.status, 201);
      assert.equal(t1.body.node.status, "draft");
      assert.equal(t1.body.node.kind, "turn");
      await put("/api/tree/trees/tab/nodes/t2", { parent: "t1", body: "Add OCR for the receipt." });
      assert.equal((await put("/api/tree/trees/tab/nodes/t3", { parent: "nope", body: "x" })).status, 400);
      assert.equal((await put("/api/tree/trees/tab/nodes/t3", { body: "no parent" })).status, 400);
      assert.equal((await put("/api/tree/trees/tab/nodes/t3", { parent: "t1", design: "Ledger" })).status, 400, "only roots have a design");
      const loop = await put("/api/tree/trees/tab/nodes/t1", { parent: "t2" });
      assert.equal(loop.status, 400);
      assert.equal(loop.body.error, "cycle");
      const edited = await put("/api/tree/trees/tab/nodes/t2", { body: "Add on-device OCR for the receipt.", status: "built", response: "ignored" });
      assert.equal(edited.body.node.body, "Add on-device OCR for the receipt.");
      assert.equal(edited.body.node.status, "draft", "status is the server's");
      assert.equal(edited.body.node.response, null);
      assert.equal(edited.body.node.label, "Add OCR For The Receipt", "a turn keeps the label it was given (or got from its first prompt) gets one from its prompt");
      assert.equal((await call("/api/tree/trees/nope/nodes/t1", { method: "PUT", json: { parent: "root" } })).status, 404);
      assert.equal((await call("/api/tree/trees/tab/nodes/Bad_Id", { method: "PUT", json: { parent: "root" } })).status, 404);
    });

    await t.test("send needs a repo, and only drafts (or failed turns) go", async () => {
      const noRepo = await post("/api/tree/trees/tab/nodes/t1/send");
      assert.equal(noRepo.status, 409);
      assert.equal(noRepo.body.error, "no_repo");
      const patched = await call("/api/tree/trees/tab", { method: "PATCH", json: { repo: "someone/tab", baseBranch: "develop", active: { tree: "root", root: "t1" } } });
      assert.equal(patched.body.tree.repo, "someone/tab");
      assert.equal(patched.body.tree.baseBranch, "develop");
      assert.equal((await call("/api/tree/trees/tab", { method: "PATCH", json: { repo: "not a repo" } })).status, 400);
      await put("/api/tree/trees/tab/nodes/blank", { parent: "root" });
      assert.equal((await post("/api/tree/trees/tab/nodes/blank/send")).body.error, "empty_prompt");
      assert.equal((await post("/api/tree/trees/tab/nodes/root/send")).status, 409);
      const sent = await post("/api/tree/trees/tab/nodes/t1/send");
      assert.equal(sent.body.node.status, "queued");
      assert.equal(sent.body.node.log.at(-1).msg, "Sent");
      assert.equal((await post("/api/tree/trees/tab/nodes/t1/send")).body.error, "not_sendable");
      await post("/api/tree/trees/tab/nodes/t2/send");
    });

    await t.test("a sent turn can't change except its label, and isn't deletable", async () => {
      const edit = await put("/api/tree/trees/tab/nodes/t1", { body: "Something else" });
      assert.equal(edit.status, 409);
      assert.equal(edit.body.error, "not_editable");
      const relabel = await put("/api/tree/trees/tab/nodes/t1", { label: "Splitter", body: "Build a tiny bill splitter." });
      assert.equal(relabel.status, 200, "sending back the same body is not a change");
      assert.equal(relabel.body.node.label, "Splitter");
      assert.equal((await call("/api/tree/trees/tab/nodes/t1", { method: "DELETE" })).body.error, "not_deletable");
      assert.equal((await call("/api/tree/trees/tab/nodes/root", { method: "DELETE" })).body.error, "not_deletable");
      await put("/api/tree/trees/tab/nodes/d1", { parent: "blank", body: "child of a draft" });
      assert.equal((await call("/api/tree/trees/tab/nodes/blank", { method: "DELETE" })).body.error, "has_children");
      assert.deepEqual((await call("/api/tree/trees/tab/nodes/d1", { method: "DELETE" })).body, { ok: true });
      assert.deepEqual((await call("/api/tree/trees/tab/nodes/blank", { method: "DELETE" })).body, { ok: true });
      assert.equal((await call("/api/tree/trees/tab/nodes/blank/file")).status, 404);
    });

    await t.test("pending lists a turn once its parent is a root or built, with the trace and base", async () => {
      const pending = await call("/api/tree/pending", runner);
      assert.equal(pending.body.nodes.length, 1, "t2 waits for t1");
      const entry = pending.body.nodes[0];
      assert.equal(entry.node.id, "t1");
      assert.equal(entry.tree.id, "tab");
      assert.equal(entry.baseRef, "develop");
      assert.equal(entry.attempt, 1);
      assert.equal(entry.trace, [
        "<!-- prompt tree: tab / t1 · 1 prompt -->",
        "# Root · soul.md v1",
        "We build small tools that respect people.",
        "Design system: Ledger",
        "",
        "# 1 · t1  ← build this",
        "Build a tiny bill splitter.",
        "",
      ].join("\n"));
    });

    await t.test("claim, log and done move a turn to built and unlock its children", async () => {
      const claimed = await post("/api/tree/runs/tab/t1/claim", { runner: "mini" }, runner.token);
      assert.equal(claimed.body.node.status, "running");
      assert.equal((await post("/api/tree/runs/tab/t1/claim", { runner: "mini" }, runner.token)).status, 409);
      assert.equal((await post("/api/tree/runs/tab/t2/done", { status: "built" }, runner.token)).body.error, "not_running");
      assert.deepEqual((await post("/api/tree/runs/tab/t1/log", { msg: "Building" }, runner.token)).body, { ok: true });
      assert.deepEqual((await call("/api/tree/pending", runner)).body.nodes, []);
      const run = { issue: 7, issueUrl: "https://github.com/someone/tab/issues/7", branch: "tree/tab/t1", commit: "3f9a2c1d", pr: 8, prUrl: "https://github.com/someone/tab/pull/8" };
      assert.equal((await post("/api/tree/runs/tab/t1/done", { status: "built", run: { ...run, commit: "nope" } }, runner.token)).status, 400);
      const done = await post("/api/tree/runs/tab/t1/done", { status: "built", response: "SwiftUI app: camera screen.", run }, runner.token);
      assert.equal(done.body.node.status, "built");
      assert.deepEqual(done.body.node.run, run);
      assert.deepEqual(done.body.node.log.map((l: Json) => l.msg), ["Sent", "Claimed by mini", "Building", "Built: https://github.com/someone/tab/pull/8"]);
      const next = (await call("/api/tree/pending", runner)).body.nodes;
      assert.deepEqual(next.map((e: Json) => [e.node.id, e.baseRef]), [["t2", "tree/tab/t1"]]);
      assert.match(next[0].trace, /^<!-- prompt tree: tab \/ t2 · 2 prompts -->/);
      assert.match(next[0].trace, /# 1 · t1\nBuild a tiny bill splitter\.\nExists now: SwiftUI app: camera screen\.\n\n# 2 · t2  ← build this\nAdd on-device OCR/);
    });

    await t.test("a failed turn can be sent again and keeps its issue", async () => {
      await post("/api/tree/runs/tab/t2/claim", { runner: "mini" }, runner.token);
      const failed = await post("/api/tree/runs/tab/t2/done", { status: "failed", response: "Checks failed", run: { issue: 9, issueUrl: "https://github.com/someone/tab/issues/9" } }, runner.token);
      assert.equal(failed.body.node.status, "failed");
      const again = await post("/api/tree/trees/tab/nodes/t2/send");
      assert.equal(again.body.node.status, "queued");
      assert.deepEqual(again.body.node.run, { issue: 9, issueUrl: "https://github.com/someone/tab/issues/9" });
      assert.equal(again.body.node.response, null);
      assert.equal((await call("/api/tree/pending", runner)).body.nodes[0].attempt, 2);
    });

    await t.test("trace and file render the node", async () => {
      const trace = await call("/api/tree/trees/tab/nodes/t2/trace");
      assert.match(trace.body.markdown, /# 2 · t2  ← build this/);
      const file = (await call("/api/tree/trees/tab/nodes/t1/file")).body.markdown as string;
      assert.equal(file, [
        "---", "kind: turn", "label: Splitter", "parent: \"[[root-soul-md-v1]]\"", "source: typed", "status: built",
        "run: { branch: tree/tab/t1, commit: 3f9a2c1, pr: 8, issue: 7 }",
        `created: ${file.match(/created: (.+)/)![1]}`, "---", "", "Build a tiny bill splitter.", "", "## Response", "", "SwiftUI app: camera screen.", "",
      ].join("\n"));
      const child = (await call("/api/tree/trees/tab/nodes/t2/file")).body.markdown as string;
      assert.match(child, /^parent: "\[\[t1-splitter\]\]"$/m);
    });

    await t.test("audio goes to R2; without Workers AI the body stays for the user to type", async () => {
      await put("/api/tree/trees/tab/nodes/v1", { parent: "t1" });
      const audio = new Uint8Array(4096).map((_, i) => i % 256);
      const refused = await call("/api/tree/trees/tab/nodes/v1/audio", { method: "PUT", body: audio, headers: { "Content-Type": "audio/ogg" } });
      assert.equal(refused.status, 415);
      const uploaded = await call("/api/tree/trees/tab/nodes/v1/audio", { method: "PUT", body: audio, headers: { "Content-Type": "audio/m4a", "X-Duration-Sec": "12.5" } });
      assert.equal(uploaded.status, 200);
      assert.deepEqual(uploaded.body.node.audio, { key: "audio/tab/v1.m4a", durationSec: 12.5 });
      assert.equal(uploaded.body.node.source, "voice");
      assert.equal(uploaded.body.node.body, "");
      const back = await call("/api/tree/trees/tab/nodes/v1/audio");
      assert.deepEqual(back.body, audio);
      assert.equal((await call("/api/tree/trees/tab/nodes/t1/audio", { method: "PUT", body: audio, headers: { "Content-Type": "audio/m4a" } })).body.error, "not_editable");
      const file = (await call("/api/tree/trees/tab/nodes/v1/file")).body.markdown as string;
      assert.match(file, /^audio: attachments\/v1\.m4a$/m);
      const cleared = await put("/api/tree/trees/tab/nodes/v1", { audio: null });
      assert.equal(cleared.body.node.audio, null);
    });

    await t.test("a step replay queues one turn per prompt under a new root, built in order", async () => {
      const replay = await post("/api/tree/trees/tab/replay", { root: { label: "soul.md v2", body: "Loud and playful.", design: "Neon" }, path: ["t1", "t2"], mode: "step" });
      assert.equal(replay.status, 201);
      assert.equal(replay.body.root.id, "r2");
      assert.equal(replay.body.root.kind, "root");
      assert.deepEqual(replay.body.nodes.map((n: Json) => [n.id, n.parent, n.replays, n.status, n.body, n.source]),
        [["t1-r2", "r2", "t1", "queued", "", null], ["t2-r2", "t1-r2", "t2", "queued", "", null]]);
      const pending = (await call("/api/tree/pending", runner)).body.nodes as Json[];
      const entry = pending.find(e => e.node.id === "t1-r2")!;
      assert.equal(entry.baseRef, "develop");
      assert.match(entry.trace, /# Root · soul\.md v2\nLoud and playful\.\nDesign system: Neon\n\n# 1 · t1-r2  ← build this\nBuild a tiny bill splitter\./);
      assert.ok(!pending.some(e => e.node.id === "t2-r2"), "the second waits for the first");
      assert.equal((await post("/api/tree/trees/tab/replay", { root: { label: "x", body: "", design: null }, path: ["nope"], mode: "step" })).status, 400);
      assert.equal((await post("/api/tree/trees/tab/replay", { root: { label: "x", body: "", design: null }, path: ["t1"], mode: "both" })).status, 400);
    });

    await t.test("a one-shot replay is one entry for its last node, and done marks the whole path", async () => {
      const replay = await post("/api/tree/trees/tab/replay", { root: { label: "soul.md v3", body: "Quiet.", design: null }, path: ["t1", "t2"], mode: "oneshot" });
      const [first, last] = replay.body.nodes as Json[];
      assert.deepEqual([first.id, last.id], ["t1-r3", "t2-r3"]);
      const pending = (await call("/api/tree/pending", runner)).body.nodes as Json[];
      assert.ok(!pending.some(e => e.node.id === "t1-r3"));
      const entry = pending.find(e => e.node.id === "t2-r3")!;
      assert.equal(entry.baseRef, "develop");
      assert.match(entry.trace, /# 1 · t1-r3  ← build this\n[\s\S]*# 2 · t2-r3  ← build this/);
      assert.equal((await post("/api/tree/runs/tab/t1-r3/claim", { runner: "mini" }, runner.token)).status, 409);
      await post("/api/tree/runs/tab/t2-r3/claim", { runner: "mini" }, runner.token);
      const tree = (await call("/api/tree/trees/tab")).body.nodes as Json[];
      assert.equal(tree.find(n => n.id === "t1-r3")!.status, "running");
      const run = { branch: "tree/tab/t2-r3", commit: "abcdef1", pr: 12, prUrl: "https://github.com/someone/tab/pull/12" };
      await post("/api/tree/runs/tab/t2-r3/done", { status: "built", response: "Quiet version.", run, diff: ["- Loud", "+ Quiet", "  Same layout"] }, runner.token);
      const after = (await call("/api/tree/trees/tab")).body.nodes as Json[];
      const member = after.find(n => n.id === "t1-r3")!;
      assert.equal(member.status, "built");
      assert.deepEqual(member.run, run);
      assert.deepEqual(after.find(n => n.id === "t2-r3")!.diff, ["- Loud", "+ Quiet", "  Same layout"]);
      assert.equal((await post("/api/tree/runs/tab/t2-r3/done", { status: "built", diff: ["nope"] }, runner.token)).status, 400);
    });

    await t.test("the tree list counts turns, leaves, running and queued", async () => {
      const list = (await call("/api/tree/trees")).body.trees as Json[];
      const tab = list.find(t => t.id === "tab")!;
      assert.equal(tab.counts.turns, 7);
      assert.equal(tab.counts.queued, 3);
      assert.equal(tab.counts.running, 0);
      assert.equal(tab.counts.leaves, 4);
      assert.equal(tab.latest.id, "t2-r3");
      assert.equal(list.find(t => t.id === "tab-2")!.latest, null);
    });
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
