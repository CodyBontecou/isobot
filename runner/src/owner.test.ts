import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { APPROVE, askText, collect, DENY, OwnerHelper, ownerConfig, pack, parseEnvFile, resolveGrantPath, type Collected } from "./owner.js";
import { grantedPaths } from "./policy.js";

/** A fake home with a project, secrets beside it, and a key folder. */
function home() {
  const root = mkdtempSync(path.join(tmpdir(), "isobot-owner-"));
  const h = path.join(root, "home");
  const designs = path.join(h, "dev", "designs");
  mkdirSync(path.join(designs, "icons"), { recursive: true });
  mkdirSync(path.join(designs, ".git"), { recursive: true });
  mkdirSync(path.join(designs, "node_modules", "x"), { recursive: true });
  mkdirSync(path.join(h, ".ssh"), { recursive: true });
  mkdirSync(path.join(h, "Library", "Mail"), { recursive: true });
  writeFileSync(path.join(designs, "README.md"), "designs\n");
  writeFileSync(path.join(designs, "icons", "app.svg"), "<svg/>\n");
  writeFileSync(path.join(designs, ".env"), "SECRET=1\n");
  writeFileSync(path.join(designs, ".env.production"), "SECRET=2\n");
  writeFileSync(path.join(designs, "AuthKey_ABC.p8"), "key\n");
  writeFileSync(path.join(designs, ".git", "config"), "[core]\n");
  writeFileSync(path.join(designs, "node_modules", "x", "index.js"), "x\n");
  writeFileSync(path.join(h, ".ssh", "id_ed25519"), "key\n");
  writeFileSync(path.join(root, "outside.txt"), "outside\n");
  symlinkSync(path.join(root, "outside.txt"), path.join(designs, "escape.txt"));
  symlinkSync(path.join(root), path.join(h, "dev", "link-out"));
  return { root, h, designs };
}

test("a grant reaches only real paths inside home, never key or settings folders", () => {
  const { h } = home();
  assert.ok("abs" in resolveGrantPath("~/dev/designs", h));
  assert.match((resolveGrantPath("~/.ssh", h) as { error: string }).error, /never shared/);
  assert.match((resolveGrantPath("~/Library/Mail", h) as { error: string }).error, /never shared/);
  assert.match((resolveGrantPath("~/dev/link-out", h) as { error: string }).error, /outside your home/);
  assert.match((resolveGrantPath("~/dev/missing", h) as { error: string }).error, /doesn't exist/);
  assert.match((resolveGrantPath("~/dev/designs/AuthKey_ABC.p8", h) as { error: string }).error, /secret or key/);
  assert.match((resolveGrantPath("/etc", h) as { error: string }).error, /under your home/);
});

test("a copy leaves out secrets, keys, .git, dependencies and links", () => {
  const { h } = home();
  const abs = (resolveGrantPath("~/dev/designs", h) as { abs: string }).abs;
  const c = collect(abs) as Collected;
  assert.deepEqual(c.files, ["designs/README.md", "designs/icons/app.svg"]);
  assert.equal(c.skipped, 6);
  assert.match((collect(abs, { bytes: 5, files: 100 }) as { error: string }).error, /smaller folder/);
});

const mcpPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../sandbox/relay/mcp.mjs");
type Mcp = {
  unpack(tgz: Buffer, dest: string): Promise<void>;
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
  const relay = new Relay({ cwd: work, relayUrl: "https://relay.test", devices: [], grants: true }, fetcher, async () => undefined);
  const result = await relay.requestFiles({ path: "~/dev/designs", reason: "the icon" });
  assert.equal(result.exitCode, 0, result.error);
  assert.match(result.output, /2 file\(s\) in _granted\/g1\//);
  const file = path.join(work, "_granted", "g1", "designs", "icons", "app.svg");
  assert.equal(readFileSync(file, "utf8"), "<svg/>\n");
  assert.equal(statSync(file).mode & 0o222, 0, "read-only");
  assert.ok(!existsSync(path.join(work, "_granted", "g1", "designs", ".env")));
  assert.match(readFileSync(path.join(work, ".git", "info", "exclude"), "utf8"), /^\/_granted\/$/m);
});

test("a refusal tells the builder to carry on without it", async () => {
  const fetcher = (async (url: string, init?: RequestInit) => new URL(url).pathname === "/relay/grants" && init?.method === "POST"
    ? Response.json({ id: "g2" }) : Response.json({ id: "g2", state: "denied", note: "the owner said no" })) as typeof fetch;
  const { Relay } = await mcp();
  const relay = new Relay({ cwd: tmpdir(), relayUrl: "https://relay.test", devices: [], grants: true }, fetcher, async () => undefined);
  const result = await relay.requestFiles({ path: "~/x", reason: "y" });
  assert.equal(result.exitCode, 1);
  assert.match(result.error ?? "", /denied: the owner said no\. Carry on without it/);
});

/** Discord + relay, in memory. */
function fakes(pending: object[]) {
  const posts: { content: string; reply?: string }[] = [];
  const reactions = new Map<string, string[]>();
  const relayCalls: { method: string; route: string; bytes?: number; body?: unknown }[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const method = init?.method ?? "GET";
    if (u.hostname === "api.github.com") return Response.json({ private: false });
    if (u.hostname === "discord.com") {
      if (method === "POST") {
        const body = JSON.parse(String(init!.body)) as { content: string; message_reference?: { message_id: string } };
        posts.push({ content: body.content, reply: body.message_reference?.message_id });
        return Response.json({ id: `m${posts.length}` });
      }
      if (method === "PUT") return new Response(null, { status: 204 });
      const emoji = decodeURIComponent(u.pathname.split("/reactions/")[1]);
      return Response.json((reactions.get(emoji) ?? []).map(id => ({ id })));
    }
    relayCalls.push({ method, route: u.pathname, ...(init?.body instanceof Uint8Array ? { bytes: init.body.length } : init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (method === "GET") return Response.json({ grants: pending });
    return Response.json({});
  }) as typeof fetch;
  return { posts, reactions, relayCalls, fetcher };
}

test("the helper asks in Discord, and shares only after the owner's 🔓", async () => {
  const { h, root } = home();
  const grant = { id: "g1", job: "health-md-12-x", repo: "codybontecou/health-md", path: "~/dev/designs", reason: "the @everyone icon `source`", created: 1 };
  const f = fakes([grant]);
  const helper = new OwnerHelper({ sandboxUrl: "https://relay.test", ownerToken: "t", discordToken: "d", channelId: "c", ownerIds: ["owner"], home: h, stateFile: path.join(root, "grants.json") }, { fetcher: f.fetcher, log: () => undefined });
  await helper.tick();
  assert.equal(f.posts.length, 1);
  assert.match(f.posts[0].content, /asks to read `~\/dev\/designs`/);
  assert.match(f.posts[0].content, /2 file\(s\)/);
  assert.match(f.posts[0].content, /\*\*public\*\* repository/);
  assert.ok(!f.posts[0].content.includes("@everyone") && !f.posts[0].content.includes("`source`"), "builder text can't mention or format");
  f.reactions.set(APPROVE, ["someone-else"]);
  await helper.tick();
  assert.equal(f.relayCalls.filter(c => c.method === "PUT").length, 0, "only the owner's reaction counts");
  f.reactions.set(APPROVE, ["owner"]);
  await helper.tick();
  const put = f.relayCalls.find(c => c.method === "PUT")!;
  assert.equal(put.route, "/relay/owner/grants/g1/files");
  assert.ok((put.bytes ?? 0) > 0);
  assert.match(f.posts.at(-1)!.content, /Shared 2 file\(s\)/);
  assert.equal(f.posts.at(-1)!.reply, "m1");
});

test("a 🚫 wins, and a path that can't be shared is refused without asking", async () => {
  const { h, root } = home();
  const f = fakes([{ id: "g1", job: "j", repo: "o/r", path: "~/dev/designs", reason: "r", created: 1 }, { id: "g2", job: "j", repo: "o/r", path: "~/.ssh", reason: "r", created: 1 }]);
  const helper = new OwnerHelper({ sandboxUrl: "https://relay.test", ownerToken: "t", discordToken: "d", channelId: "c", ownerIds: ["owner"], home: h, stateFile: path.join(root, "grants.json") }, { fetcher: f.fetcher, log: () => undefined });
  await helper.tick();
  const denied = f.relayCalls.filter(c => c.route.endsWith("/deny"));
  assert.deepEqual(denied.map(c => c.route), ["/relay/owner/grants/g2/deny"]);
  assert.match(String((denied[0].body as { note: string }).note), /never shared/);
  f.reactions.set(APPROVE, ["owner"]);
  f.reactions.set(DENY, ["owner"]);
  await helper.tick();
  assert.ok(f.relayCalls.some(c => c.route === "/relay/owner/grants/g1/deny"));
  assert.equal(f.relayCalls.filter(c => c.method === "PUT").length, 0);
});

test("owner.env is read on its own and needs every key", () => {
  const env = parseEnvFile("# helper\nISOBOT_SANDBOX_URL=https://s\nISOBOT_RELAY_OWNER_TOKEN='t'\nISOBOT_DISCORD_BOT_TOKEN=d\nISOBOT_DISCORD_CHANNEL_ID=1\nISOBOT_OWNER_DISCORD_IDS=1, 2\n");
  assert.deepEqual(ownerConfig(env, "/h", "/s").ownerIds, ["1", "2"]);
  assert.equal(ownerConfig(env, "/h", "/s").ownerToken, "t");
  assert.throws(() => ownerConfig({}, "/h", "/s"), /ISOBOT_SANDBOX_URL is missing/);
});

test("shared files are never pushed, wherever they end up", () => {
  assert.deepEqual(grantedPaths(["src/a.ts", "_granted/g1/x.svg", "app/_granted/y", "granted.md"]), ["_granted/g1/x.svg", "app/_granted/y"]);
});

test("the question says how much would be shared", () => {
  const text = askText({ id: "g", job: "j", repo: "o/r", path: "~/a", reason: "r", created: 0 }, { root: "/", files: ["a"], bytes: 3 * 1024 * 1024, skipped: 0 }, "private");
  assert.match(text, /1 file\(s\), 3\.0 MB/);
  assert.ok(!text.includes("public"));
});
