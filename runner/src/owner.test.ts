import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { collect, gitleaksBin, gitleaksScan, OwnerGrants, ownerConfig, pack, parseEnvFile, resolveGrantPath, type Collected, type RequestView, type SecretFinding } from "./owner.js";
import { lateGrantFeedback } from "./pipeline.js";
import { grantedPaths } from "./policy.js";
import type { QueueSnapshot } from "./queue.js";
import { apply, parseInput, render, requestKey, tabStatus, type Layout, type RequestBlock } from "./queueTui.js";

/** A fake home with a project, secrets inside and beside it, a key folder, and links. */
function home() {
  const root = mkdtempSync(path.join(tmpdir(), "isobot-owner-"));
  const h = path.join(root, "home");
  const designs = path.join(h, "dev", "designs");
  mkdirSync(path.join(designs, "icons"), { recursive: true });
  mkdirSync(path.join(designs, ".git"), { recursive: true });
  mkdirSync(path.join(designs, "node_modules", "x"), { recursive: true });
  mkdirSync(path.join(h, ".asc", "keys"), { recursive: true });
  mkdirSync(path.join(h, "Library", "Mail"), { recursive: true });
  writeFileSync(path.join(designs, "README.md"), "designs\n");
  writeFileSync(path.join(designs, "icons", "app.svg"), "<svg/>\n");
  writeFileSync(path.join(designs, ".git", "config"), "[core]\n");
  writeFileSync(path.join(designs, "node_modules", "x", "index.js"), "x\n");
  writeFileSync(path.join(h, ".asc", "keys", "AuthKey_ABC.p8"), "key\n");
  writeFileSync(path.join(h, "dev", "app.env"), "x\n");
  writeFileSync(path.join(root, "outside.txt"), "outside\n");
  symlinkSync(path.join(root, "outside.txt"), path.join(designs, "escape.txt"));
  symlinkSync(root, path.join(h, "dev", "link-out"));
  return { root, h, designs };
}

test("a request is refused only when it can't be shared at all; keys, settings and links out of home are flagged", () => {
  const { h } = home();
  assert.deepEqual((resolveGrantPath("~/dev/designs", h) as { sensitive: string[] }).sensitive, []);
  assert.match((resolveGrantPath("~/.asc", h) as { sensitive: string[] }).sensitive.join(), /~\/\.asc holds keys/);
  assert.match((resolveGrantPath("~/Library/Mail", h) as { sensitive: string[] }).sensitive.join(), /~\/Library holds/);
  assert.match((resolveGrantPath("~/dev/link-out", h) as { sensitive: string[] }).sensitive.join(), /leads outside your home/);
  assert.match((resolveGrantPath("~/.asc/keys/AuthKey_ABC.p8", h) as { sensitive: string[] }).sensitive.join(), /AuthKey_ABC\.p8 looks like a secret/);
  assert.match((resolveGrantPath("~/dev/missing", h) as { error: string }).error, /doesn't exist/);
  assert.match((resolveGrantPath("~/dev/..", h) as { error: string }).error, /whole home/);
  assert.match((resolveGrantPath("/etc", h) as { error: string }).error, /~\//);
});

test("a copy keeps secrets but lists them, and leaves out .git, dependencies and links", () => {
  const { h, designs } = home();
  writeFileSync(path.join(designs, ".env"), "SECRET=1\n");
  writeFileSync(path.join(designs, "AuthKey_XYZ.p8"), "key\n");
  const c = collect((resolveGrantPath("~/dev/designs", h) as { abs: string }).abs) as Collected;
  assert.deepEqual(c.files, ["designs/.env", "designs/AuthKey_XYZ.p8", "designs/README.md", "designs/icons/app.svg"]);
  assert.deepEqual(c.secrets, ["designs/.env", "designs/AuthKey_XYZ.p8"]);
  assert.equal(c.skipped, 3);
  const keys = collect((resolveGrantPath("~/.asc", h) as { abs: string }).abs) as Collected;
  assert.deepEqual(keys.secrets, [".asc/keys/AuthKey_ABC.p8"], "everything under a key folder counts as secret");
  assert.match((collect((resolveGrantPath("~/dev/designs", h) as { abs: string }).abs, { bytes: 5, files: 100 }) as { error: string }).error, /MB/);
});

/** The relay's owner routes, in memory. */
function relay(grants: object[]) {
  const calls: { method: string; route: string; bytes?: number; body?: unknown }[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    if (u.hostname === "api.github.com") return Response.json({ private: false });
    const method = init?.method ?? "GET";
    calls.push({ method, route: u.pathname, ...(init?.body instanceof Uint8Array ? { bytes: init.body.length } : init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (method === "GET") return Response.json({ grants });
    return Response.json({});
  }) as typeof fetch;
  return { calls, fetcher };
}

test("the queue shows what would be shared, and Approve uploads it", async () => {
  const { h, designs } = home();
  writeFileSync(path.join(designs, "AuthKey_XYZ.p8"), "key\n");
  const r = relay([{ id: "g1", job: "health-md-12-x", repo: "codybontecou/health-md", path: "~/dev/designs", reason: "the icon", created: 1, state: "pending" }]);
  const owner = new OwnerGrants({ sandboxUrl: "https://relay.test", ownerToken: "t", home: h }, { fetcher: r.fetcher, scan: async () => [] });
  const [view] = await owner.open();
  assert.equal((view.preview as Collected).files.length, 3);
  assert.deepEqual(view.sensitive, ["1 secret or key file(s): AuthKey_XYZ.p8"]);
  assert.equal(view.visibility, "public");
  assert.match(await owner.approve("g1"), /shared 3 file\(s\)/);
  const put = r.calls.find(c => c.method === "PUT")!;
  assert.equal(put.route, "/relay/owner/grants/g1/files");
  assert.ok((put.bytes ?? 0) > 0);
});

test("Approve refuses when a secret appeared after the request was shown", async () => {
  const { h, designs } = home();
  const r = relay([{ id: "g1", job: "j", repo: "o/r", path: "~/dev/designs", reason: "r", created: 1, state: "pending" }]);
  const owner = new OwnerGrants({ sandboxUrl: "https://relay.test", ownerToken: "t", home: h }, { fetcher: r.fetcher, scan: async () => [] });
  await owner.open();
  writeFileSync(path.join(designs, ".env.local"), "SECRET=2\n");
  await assert.rejects(owner.approve("g1"), /new secret files appeared/);
  assert.equal(r.calls.filter(c => c.method === "PUT").length, 0);
});

test("Deny tells the relay, and a late approval says the job will be revised", async () => {
  const { h } = home();
  const r = relay([{ id: "g1", job: "j", repo: "o/r", path: "~/dev/designs", reason: "r", created: 1, state: "expired" }, { id: "g2", job: "j", repo: "o/r", path: "~/dev/designs", reason: "r", created: 1, state: "pending" }]);
  const owner = new OwnerGrants({ sandboxUrl: "https://relay.test", ownerToken: "t", home: h }, { fetcher: r.fetcher, scan: async () => [] });
  await owner.open();
  assert.match(await owner.approve("g1"), /isobot will revise the job/);
  await owner.deny("g2");
  assert.deepEqual(r.calls.filter(c => c.method === "POST").map(c => c.route), ["/relay/owner/grants/g2/deny"]);
});

const mcpPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../sandbox/relay/mcp.mjs");
type Mcp = {
  tools(devices: string[], options?: { mac?: boolean; grants?: boolean }): { name: string }[];
  Relay: new (config: object, fetcher: typeof fetch, sleep: (ms: number) => Promise<void>) => { requestFiles(args: object): Promise<{ exitCode: number | null; output: string; error?: string }> };
};
const mcp = () => import(pathToFileURL(mcpPath).href) as Promise<Mcp>;

test("the builder gets the copy read-only under _granted/, excluded from git", async () => {
  const { h } = home();
  const tgz = await pack(collect((resolveGrantPath("~/dev/designs", h) as { abs: string }).abs) as Collected);
  const work = mkdtempSync(path.join(tmpdir(), "isobot-work-"));
  mkdirSync(path.join(work, ".git", "info"), { recursive: true });
  const states = ["pending", "approved"];
  const fetcher = (async (url: string, init?: RequestInit) => {
    const route = new URL(url).pathname;
    if (init?.method === "POST" && route === "/relay/grants") return Response.json({ id: "g1" });
    if (route === "/relay/grants/g1") return Response.json({ id: "g1", state: states.shift() ?? "approved", note: "2 file(s) from ~/dev/designs" });
    if (route === "/relay/grants/g1/files") return new Response(new Uint8Array(tgz));
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  const { Relay, tools } = await mcp();
  assert.deepEqual(tools(["ios"], { mac: false, grants: true }).map(t => t.name), ["request_files"]);
  assert.deepEqual(tools(["ios"]).map(t => t.name), ["shell", "device"]);
  const result = await new Relay({ cwd: work, relayUrl: "https://relay.test", devices: [], grants: true }, fetcher, async () => undefined)
    .requestFiles({ path: "~/dev/designs", reason: "the icon" });
  assert.equal(result.exitCode, 0, result.error);
  assert.match(result.output, /2 file\(s\) in _granted\/g1\//);
  const file = path.join(work, "_granted", "g1", "designs", "icons", "app.svg");
  assert.equal(readFileSync(file, "utf8"), "<svg/>\n");
  assert.equal(statSync(file).mode & 0o222, 0, "read-only");
  assert.ok(!existsSync(path.join(work, "_granted", "g1", "designs", "escape.txt")), "links aren't copied");
  assert.match(readFileSync(path.join(work, ".git", "info", "exclude"), "utf8"), /^\/_granted\/$/m);
});

test("a refusal tells the builder to carry on without it", async () => {
  const fetcher = (async (url: string, init?: RequestInit) => new URL(url).pathname === "/relay/grants" && init?.method === "POST"
    ? Response.json({ id: "g2" }) : Response.json({ id: "g2", state: "denied", note: "the owner said no" })) as typeof fetch;
  const { Relay } = await mcp();
  const result = await new Relay({ cwd: tmpdir(), relayUrl: "https://relay.test", devices: [], grants: true }, fetcher, async () => undefined)
    .requestFiles({ path: "~/x", reason: "y" });
  assert.equal(result.exitCode, 1);
  assert.match(result.error ?? "", /denied: the owner said no\. Carry on without it/);
});

// ── The queue tab ────────────────────────────────────────────────────────────

const snap = { runner: { alive: true, heartbeatAgeSeconds: 3, paused: false, pausedUntil: null }, building: [], queued: [], failed: [], waiting: [] } as unknown as QueueSnapshot;
const view = (id: string, extra: Partial<RequestView> = {}): RequestView => ({
  grant: { id, job: "j", repo: "codybontecou/health-md", path: "~/dev/designs", reason: "the app icon source", created: Date.now(), state: "pending" },
  preview: { root: "/", files: ["a", "b"], bytes: 2048, skipped: 0, secrets: [] }, sensitive: [], findings: [], visibility: "private", ...extra,
});

function screenOf(block: RequestBlock) {
  return render(snap, { selected: null, expanded: new Set(), scroll: 0 }, { width: 100, height: 30, color: false, details: () => [], requests: block });
}

test("file requests are pinned above the jobs with Approve and Deny buttons", () => {
  const screen = screenOf({ views: [view("g1", { sensitive: ["~/.asc holds keys, settings or app data"], visibility: "public" })], status: new Map(), recent: [] });
  const text = screen.lines.join("\n");
  assert.match(text, /🔐 Waiting on you · 1 file request/);
  assert.match(text, /health-md wants ~\/dev\/designs/);
  assert.match(text, /2 file\(s\), 2 KB, read-only, this job only · public repo/);
  assert.match(text, /⚠️ sensitive: ~\/\.asc holds keys/);
  assert.equal(screen.state.selected, requestKey("g1"), "the request is selected first");
  const row = screen.lines.findIndex(l => l.includes("[ Approve ]"));
  const approve = screen.lines[row].indexOf("[ Approve ]");
  const deny = screen.lines[row].indexOf("[ Deny ]");
  const layout: Layout = { items: screen.items, hits: screen.hits, page: 10 };
  const click = (column: number) => apply(screen.state, { type: "click", row, column }, layout).effect;
  assert.deepEqual(click(approve + 2), { request: "g1", action: "approve" });
  assert.deepEqual(click(deny + 2), { request: "g1", action: "deny" });
  assert.equal(click(deny + 20), null, "past the buttons is just the row");
  const keys = (k: string) => parseInput(k).map(i => apply(screen.state, i, layout).effect);
  assert.deepEqual(keys("a"), [{ request: "g1", action: "approve" }]);
  assert.deepEqual(keys("d"), [{ request: "g1", action: "deny" }]);
});

test("a request being answered shows its progress instead of buttons; one that can't be shared offers only Deny", () => {
  const busy = screenOf({ views: [view("g1")], status: new Map([["g1", "sharing…"]]), recent: ["✓ earlier: shared"] });
  assert.ok(busy.lines.some(l => l.includes("sharing…")));
  assert.ok(!busy.lines.some(l => l.includes("[ Approve ]")));
  assert.ok(busy.lines.some(l => l.includes("✓ earlier: shared")));
  const broken = screenOf({ views: [view("g2", { preview: { error: "more than 200 MB" } })], status: new Map(), recent: [] });
  assert.ok(broken.lines.some(l => l.includes("can't be shared: more than 200 MB")));
  assert.ok(broken.lines.some(l => l.includes("[ Deny ]")) && !broken.lines.some(l => l.includes("[ Approve ]")));
});

test("the tab tells Rex it's waiting on you while a request is open", () => {
  assert.match(tabStatus(snap, 2), /^\x1b\]7501;state=blocked:kind=permission:app=isobot:msg=/);
  assert.equal(Buffer.from(/msg=([^\x1b]+)/.exec(tabStatus(snap, 2))![1], "base64").toString(), "2 file requests waiting for you");
  assert.doesNotMatch(tabStatus(snap, 0), /kind=permission/);
});

test("a late approval revises the job and tells the builder to ask again", () => {
  assert.match(lateGrantFeedback(["~/dev/designs"]), /approved your earlier request_files request for `~\/dev\/designs`/);
  assert.match(lateGrantFeedback(["~/dev/designs"]), /exactly the same path/);
});

test("owner.env needs only the relay URL and the owner token", () => {
  const env = parseEnvFile("# owner\nISOBOT_SANDBOX_URL=https://s\nISOBOT_RELAY_OWNER_TOKEN='t'\n");
  assert.deepEqual(ownerConfig(env, "/h"), { sandboxUrl: "https://s", ownerToken: "t", home: "/h" });
  assert.equal(ownerConfig({}, "/h"), null);
});

test("shared files are never pushed, wherever they end up", () => {
  assert.deepEqual(grantedPaths(["src/a.ts", "_granted/g1/x.svg", "app/_granted/y", "granted.md"]), ["_granted/g1/x.svg", "app/_granted/y"]);
});

test("secrets found inside ordinary files are listed, and a new one stops Approve", async () => {
  const { h } = home();
  const r = relay([{ id: "g1", job: "j", repo: "o/r", path: "~/dev/designs", reason: "r", created: 1, state: "pending" }]);
  let findings: SecretFinding[] = [{ file: "designs/icons/app.svg", line: 3, rule: "generic-api-key" }];
  const owner = new OwnerGrants({ sandboxUrl: "https://relay.test", ownerToken: "t", home: h }, { fetcher: r.fetcher, scan: async () => findings });
  const [view] = await owner.open();
  assert.deepEqual(view.sensitive, ["secret found: generic-api-key in icons/app.svg:3"]);
  findings = [...findings, { file: "designs/README.md", line: 1, rule: "github-pat" }];
  await assert.rejects(owner.approve("g1"), /new secrets were found inside files/);
  assert.equal(r.calls.filter(c => c.method === "PUT").length, 0);
});

test("without gitleaks the request says it wasn't scanned", async () => {
  const { h } = home();
  const r = relay([{ id: "g1", job: "j", repo: "o/r", path: "~/dev/designs", reason: "r", created: 1, state: "pending" }]);
  const [view] = await new OwnerGrants({ sandboxUrl: "https://relay.test", ownerToken: "t", home: h }, { fetcher: r.fetcher, scan: async () => null }).open();
  assert.match(view.sensitive.join(), /not scanned for secrets inside files: gitleaks isn't installed/);
});

test("gitleaks finds a key inside a normal file, only in what would be shared", { skip: !gitleaksBin() && "gitleaks isn't installed" }, async () => {
  const { h, designs } = home();
  const token = ["ghp", "_", "R7xKq2LmZ9vB4nT8wY1cD6fH3jS5pE0aUiQo"].join("");
  writeFileSync(path.join(designs, "upload.py"), `import os\nTOKEN = "${token}"\n`);
  writeFileSync(path.join(designs, ".git", "leaked"), `TOKEN = "${token}"\n`);
  const abs = (resolveGrantPath("~/dev/designs", h) as { abs: string }).abs;
  const found = await gitleaksScan(abs, collect(abs) as Collected);
  assert.deepEqual(found?.map(f => [f.file, f.line]), [["designs/upload.py", 2]]);
});
