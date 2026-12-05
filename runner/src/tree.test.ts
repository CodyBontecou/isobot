import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Job } from "./store.js";
import {
  cleanDiff, issueBody, issueTitle, parseTreeMarker, plainDiff, treeBranch, treeMarker, TreeIntake, TreeReporter,
  type IntakeDeps, type PendingTreeNode, type TreeNode,
} from "./tree.js";

const TRACE = "<!-- prompt tree: tab / t2 · 2 prompts -->\n# Root · soul.md v1\nWe build small tools.\n\n# 1 · t1\nBuild it.\nExists now: An app.\n\n# 2 · t2  ← build this\nAdd Venmo links.\n";

function turn(id: string, extra: Partial<TreeNode> = {}): TreeNode {
  return { id, tree: "tab", kind: "turn", parent: "t1", label: "Venmo Links", body: "Add Venmo links.", replays: null, status: "queued", response: null, run: null, ...extra };
}

function entry(extra: Partial<PendingTreeNode> = {}, node: Partial<TreeNode> = {}): PendingTreeNode {
  return { tree: { id: "tab", name: "Tab", repo: "someone/tab", baseBranch: "main" }, node: turn("t2", node), trace: TRACE, baseRef: "tree/tab/t1", attempt: 1, ...extra };
}

test("the tree marker names the node and its base; the branch is deterministic", () => {
  assert.equal(treeBranch("tab", "t4b"), "tree/tab/t4b");
  const marker = treeMarker("tab", "t4b", "tree/tab/t3b");
  assert.deepEqual(parseTreeMarker(`hello\n${marker}\n`), { tree: "tab", node: "t4b", base: "tree/tab/t3b", branch: "tree/tab/t4b" });
  assert.equal(parseTreeMarker("<!-- isobot:tree tab/t4b base=../evil -->"), null);
  assert.equal(parseTreeMarker("no marker"), null);
  assert.equal(parseTreeMarker(null), null);
});

test("the issue is the trace with the marker, titled by tree and turn", () => {
  const e = entry();
  assert.equal(issueTitle(e.tree, e.node), "Tab: Venmo Links");
  const body = issueBody(e);
  assert.ok(body.startsWith("<!-- isobot:tree tab/t2 base=tree/tab/t1 -->\n"));
  assert.match(body, /never merged automatically/);
  assert.ok(body.includes("# 2 · t2  ← build this\nAdd Venmo links."));
  assert.deepEqual(parseTreeMarker(body), { tree: "tab", node: "t2", base: "tree/tab/t1", branch: "tree/tab/t2" });
});

function worker(initial: PendingTreeNode[]) {
  const calls: { method: string; path: string; body: Record<string, unknown> | null }[] = [];
  let pending = initial;
  const fail: Record<string, number> = {};
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer runner-token");
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    calls.push({ method: init?.method ?? "GET", path: url.pathname, body });
    const key = `${init?.method ?? "GET"} ${url.pathname}`;
    if (fail[key]) { fail[key]--; return Response.json({ error: "down", message: "down" }, { status: 503 }); }
    if (url.pathname === "/api/tree/pending") return Response.json({ nodes: pending });
    if (url.pathname.endsWith("/claim")) {
      const id = url.pathname.split("/")[5];
      const found = pending.find(e => e.node.id === id);
      if (!found) return Response.json({ error: "not_queued", message: "not queued" }, { status: 409 });
      pending = pending.filter(e => e !== found);
      return Response.json({ node: { ...found.node, status: "running" } });
    }
    if (url.pathname.endsWith("/log")) return Response.json({ ok: true });
    if (url.pathname.endsWith("/done")) return Response.json({ node: {} });
    return Response.json({ error: "not_found", message: "nope" }, { status: 404 });
  }) as typeof fetch;
  return { calls, fetcher, fail, setPending: (p: PendingTreeNode[]) => { pending = p; } };
}

function memoryMarkers() {
  const map = new Map<string, string>();
  return {
    map,
    get: (key: string) => map.get(key) ?? null,
    set: (key: string, value: string) => { map.set(key, value); },
    delete: (key: string) => { map.delete(key); },
    list: (prefix: string) => [...map].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => ({ key, value })),
  };
}

function intake(initial: PendingTreeNode[], overrides: Partial<IntakeDeps> = {}) {
  const markers = memoryMarkers();
  const w = worker(initial);
  const issues: { owner: string; repo: string; title: string; body: string; labels: string[] }[] = [];
  const approved: { number: number; comment: string; labels: string[] }[] = [];
  const deps: IntakeDeps = {
    config: { enabled: true }, piUrl: "https://pi.test", piToken: "runner-token", markers, runnerId: "mini",
    labels: ["isobot:ready", "isobot:auto"], fetcher: w.fetcher, log: () => {},
    knowsRepo: repo => repo.toLowerCase() === "someone/tab",
    createIssue: async (owner, repo, title, body, labels) => {
      issues.push({ owner, repo, title, body, labels });
      return { number: 40 + issues.length, url: `https://github.com/${owner}/${repo}/issues/${40 + issues.length}` };
    },
    issueOpen: async () => true,
    approveAgain: async (_owner, _repo, number, comment, labels) => { approved.push({ number, comment, labels }); },
    ...overrides,
  };
  return { deps, markers, w, issues, approved, intake: new TreeIntake(deps) };
}

test("a sent turn is claimed and becomes one ready issue in the tree's repo", async () => {
  const h = intake([entry()]);
  assert.deepEqual(await h.intake.poll(), ["https://github.com/someone/tab/issues/41"]);
  assert.equal(h.issues.length, 1);
  assert.deepEqual(h.issues[0].labels, ["isobot:ready", "isobot:auto"]);
  assert.equal(h.issues[0].title, "Tab: Venmo Links");
  assert.match(h.issues[0].body, /isobot:tree tab\/t2 base=tree\/tab\/t1/);
  const claim = h.w.calls.find(c => c.path.endsWith("/claim"))!;
  assert.equal(claim.path, "/api/tree/runs/tab/t2/claim");
  assert.deepEqual(claim.body, { runner: "mini" });
  assert.deepEqual(h.w.calls.find(c => c.path.endsWith("/log"))!.body, { msg: "Issue #41: https://github.com/someone/tab/issues/41" });
  assert.match(h.markers.get("tree:intake:tab/t2/1") ?? "", /"issue":\{"number":41/);
  assert.deepEqual(await h.intake.poll(), [], "nothing left");
  assert.equal(h.issues.length, 1);
});

test("a repo isobot doesn't build fails the node with the reason instead of making an issue", async () => {
  const h = intake([entry({ tree: { id: "tab", name: "Tab", repo: "someone/other", baseBranch: "main" } })]);
  await h.intake.poll();
  assert.equal(h.issues.length, 0);
  const done = h.w.calls.find(c => c.path.endsWith("/done"))!;
  assert.equal(done.body!.status, "failed");
  assert.match(String(done.body!.response), /isobot doesn't build `someone\/other`: add it to `repos`/);
});

test("a claim another runner won makes no issue", async () => {
  const h = intake([entry()]);
  h.w.setPending([]);
  // The node is listed, but gone by the time this runner claims it.
  const listed = entry();
  const original = h.intake.pending.bind(h.intake);
  h.intake.pending = async () => { await original(); return [listed]; };
  await h.intake.poll();
  assert.equal(h.issues.length, 0);
  assert.equal(h.markers.map.size, 0);
});

test("a turn claimed before a crash gets its issue on the next poll, without claiming twice", async () => {
  let broken = true;
  const h = intake([entry()], {
    createIssue: async (owner, repo) => {
      if (broken) { broken = false; throw new Error("GitHub is down"); }
      return { number: 7, url: `https://github.com/${owner}/${repo}/issues/7` };
    },
  });
  assert.deepEqual(await h.intake.poll(), []);
  assert.deepEqual(await h.intake.poll(), ["https://github.com/someone/tab/issues/7"]);
  assert.equal(h.w.calls.filter(c => c.path.endsWith("/claim")).length, 1);
});

test("a failed turn sent again goes back to its open issue", async () => {
  const h = intake([entry({ attempt: 2 }, { run: { issue: 9, issueUrl: "https://github.com/someone/tab/issues/9" } })]);
  assert.deepEqual(await h.intake.poll(), ["https://github.com/someone/tab/issues/9"]);
  assert.equal(h.issues.length, 0);
  assert.deepEqual(h.approved.map(a => [a.number, a.labels]), [[9, ["isobot:ready", "isobot:auto"]]]);
  assert.match(h.markers.get("tree:intake:tab/t2/2") ?? "", /"issue":\{"number":9/);

  const closed = intake([entry({ attempt: 2 }, { run: { issue: 9 } })], { issueOpen: async () => false });
  await closed.intake.poll();
  assert.equal(closed.issues.length, 1, "a closed one gets a new issue");
});

const job = { id: "someone/tab#41", owner: "someone", repo: "tab", number: 41 } as Job;
const ref = { tree: "tab", node: "t2", base: "tree/tab/t1", branch: "tree/tab/t2" };

function reporter(nodes: TreeNode[] = [], diff?: (input: { label: string; before: string; after: string }) => Promise<string[]>) {
  const home = mkdtempSync(path.join(tmpdir(), "isobot-tree-report-"));
  const w = worker([]);
  const base = w.fetcher;
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    if (new URL(String(input)).pathname === "/api/tree/trees/tab") return Response.json({ tree: {}, nodes });
    return base(input, init);
  }) as typeof fetch;
  return { home, w, reporter: new TreeReporter({ piUrl: "https://pi.test", piToken: "runner-token", home, fetcher, diff, log: () => {} }) };
}

const pr = { branch: "tree/tab/t2", sha: "3f9a2c1d", number: 8, url: "https://github.com/someone/tab/pull/8", summary: "Added Venmo links.", issueNumber: 41, issueUrl: "https://github.com/someone/tab/issues/41" };

test("progress goes to the node's log; the PR is reported as built with its run", async () => {
  const h = reporter([turn("t2")]);
  await h.reporter.update(ref, job, { phase: "implementing" });
  await h.reporter.update(ref, job, { phase: "checking" });
  await h.reporter.update(ref, job, { prUrl: pr.url });
  await h.reporter.update(ref, job, { phase: "failed" });
  assert.deepEqual(h.w.calls.filter(c => c.path.endsWith("/log")).map(c => c.body!.msg), ["Building", "Running checks"]);
  await h.reporter.opened(ref, job, pr);
  const done = h.w.calls.find(c => c.path.endsWith("/done"))!;
  assert.equal(done.path, "/api/tree/runs/tab/t2/done");
  assert.deepEqual(done.body, {
    status: "built", response: "Added Venmo links.",
    run: { issue: 41, issueUrl: pr.issueUrl, branch: "tree/tab/t2", commit: "3f9a2c1d", pr: 8, prUrl: pr.url },
  });
});

test("a failure is reported with its reason", async () => {
  const h = reporter();
  await h.reporter.ended(ref, job, { reason: "isobot couldn't build this: checks failed", issueNumber: 41, issueUrl: pr.issueUrl });
  const done = h.w.calls.find(c => c.path.endsWith("/done"))!;
  assert.deepEqual(done.body, { status: "failed", response: "isobot couldn't build this: checks failed", run: { issue: 41, issueUrl: pr.issueUrl } });
});

test("a result the Worker couldn't take is sent again on the next flush, once", async () => {
  const h = reporter();
  h.w.fail["POST /api/tree/runs/tab/t2/done"] = 1;
  await h.reporter.ended(ref, job, { reason: "nope", issueNumber: 41, issueUrl: pr.issueUrl });
  assert.equal(readdirSync(path.join(h.home, "tree-outbox")).length, 1);
  await h.reporter.flush();
  assert.equal(readdirSync(path.join(h.home, "tree-outbox")).length, 0);
  assert.equal(h.w.calls.filter(c => c.path.endsWith("/done")).length, 2);
  await h.reporter.flush();
  assert.equal(h.w.calls.filter(c => c.path.endsWith("/done")).length, 2);
});

test("a replay is compared with the turn it replays: Claude's lines, or a plain diff", async () => {
  const nodes = [turn("t2", { response: "Camera screen.\nBlue buttons." }), turn("t2-r2", { replays: "t2" })];
  const replayRef = { ...ref, node: "t2-r2", branch: "tree/tab/t2-r2" };
  const claude = reporter(nodes, async () => ["- Blue buttons", "+ Neon buttons", "  Camera screen"]);
  await claude.reporter.opened(replayRef, job, { ...pr, summary: "Camera screen.\nNeon buttons." });
  assert.deepEqual(claude.w.calls.find(c => c.path.endsWith("/done"))!.body!.diff, ["- Blue buttons", "+ Neon buttons", "  Camera screen"]);

  const fallback = reporter(nodes, async () => ["not a diff line"]);
  await fallback.reporter.opened(replayRef, job, { ...pr, summary: "Camera screen.\nNeon buttons." });
  assert.deepEqual(fallback.w.calls.find(c => c.path.endsWith("/done"))!.body!.diff, ["  Camera screen.", "+ Neon buttons.", "- Blue buttons."]);

  const plain = reporter([turn("t2")]);
  await plain.reporter.opened(ref, job, pr);
  assert.equal(plain.w.calls.find(c => c.path.endsWith("/done"))!.body!.diff, undefined, "not a replay: no diff");
});

test("the plain diff keeps changes and shortens what's the same", () => {
  assert.deepEqual(plainDiff("a\nb\nc\nd", "a\nb\nc\ne"), ["  … 2 unchanged, then: c", "+ e", "- d"]);
  assert.deepEqual(plainDiff("", "new"), ["+ new"]);
  assert.equal(plainDiff("", Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n")).length, 24);
  assert.deepEqual(cleanDiff(["+ a", "- b"]), ["+ a", "- b"]);
  assert.equal(cleanDiff(["+ a", "b"]), null);
  assert.equal(cleanDiff("x"), null);
});
