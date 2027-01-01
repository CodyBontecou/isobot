import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { parseRelayCheck, relayChecks, relayTools, type SandboxApi } from "./cloud.js";
import type { DeviceLease, DeviceSpec, Devices } from "./devices.js";
import { Repo } from "./git.js";
import { sh } from "./proc.js";
import { RelayAgent, relayAndroidTemplates, relayCaps, type RelayResult, type RelaySocket, type RelayTask } from "./relayAgent.js";

const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" };
Object.assign(process.env, GIT_ENV);

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

// The Container's MCP server is plain JavaScript in the sandbox image; load it from there.
type McpModule = {
  snapshot(cwd: string): Promise<string>;
  Relay: new (config: object, fetcher: typeof fetch, sleep: (ms: number) => Promise<void>) => { shell(args: object): Promise<RelayResult>; device(args: object): Promise<RelayResult> };
  handle(relay: unknown, request: object): Promise<{ result?: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean } } | undefined>;
};
const mcpPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../sandbox/relay/mcp.mjs");
const mcp = () => import(pathToFileURL(mcpPath).href) as Promise<McpModule>;

/** "GitHub" with one commit, a sandbox workspace cloned from it (its base file too), and a Mac agent. */
function fixture(options: { allowed?: boolean; devices?: Devices; spec?: DeviceSpec } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "isobot-relay-"));
  const origin = path.join(root, "origin.git");
  const work = path.join(root, "workspace");
  git(root, "init", "--quiet", "--bare", "-b", "main", origin);
  git(root, "clone", "--quiet", origin, work);
  writeFileSync(path.join(work, "README.md"), "hello\n");
  writeFileSync(path.join(work, ".gitignore"), "build/\n");
  git(work, "add", ".");
  git(work, "commit", "--quiet", "-m", "init");
  git(work, "push", "--quiet", "origin", "HEAD:main");
  const base = git(work, "rev-parse", "HEAD");
  const baseFile = path.join(root, "base");
  writeFileSync(baseFile, base);
  const bundles = new Map<string, Buffer>();
  const commands: string[] = [];
  const agent = new RelayAgent({
    url: "wss://relay.invalid/relay/agent", token: "t", id: "mini", slots: 1, caps: ["xcode"], devices: options.devices,
    repoFor: async name => options.allowed === false || name !== "codybontecou/app" ? null
      : { repo: new Repo(path.join(root, "home"), "codybontecou", "app", "token", origin), defaultBranch: "main", devices: options.devices ? options.spec ?? { ios: { deviceType: "iPhone 17" } } : undefined },
    download: async (job, head) => {
      const bundle = bundles.get(`${job}/${head}`);
      if (!bundle) throw new Error("no such bundle");
      return bundle;
    },
    run: (cwd, command, env, timeoutMs) => { commands.push(command); return sh(command, { cwd, env: { ...process.env, ...env }, timeoutMs }); },
    log: () => undefined,
  });
  // The sandbox Worker, as the Container sees it: snapshots stored, tasks run straight on the agent.
  const results = new Map<string, RelayResult>();
  let n = 0;
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const route = new URL(url).pathname;
    if (init.method === "PUT" && route.startsWith("/relay/bundles/")) {
      bundles.set(`job-1/${route.split("/").at(-1)}`, Buffer.from(init.body as Uint8Array));
      return new Response(null, { status: 204 });
    }
    if (init.method === "POST" && route === "/relay/tasks") {
      const id = String(++n);
      const task: RelayTask = { id, job: "job-1", repo: "codybontecou/app", input: JSON.parse(String(init.body)) };
      results.set(id, await agent.execute(task));
      return Response.json({ id });
    }
    const id = route.split("/").at(-1)!;
    return Response.json({ state: "done", result: results.get(id) });
  }) as typeof fetch;
  return { root, work, base, baseFile, agent, bundles, commands, fetcher };
}

test("a sandbox's workspace, uncommitted and untracked changes included, reaches the Mac checkout the command runs in", async () => {
  const f = fixture();
  const { Relay } = await mcp();
  writeFileSync(path.join(f.work, "README.md"), "changed in the sandbox\n");
  writeFileSync(path.join(f.work, "New.swift"), "let x = 1\n");
  const relay = new Relay({ cwd: f.work, relayUrl: "https://relay.test", baseFile: f.baseFile, devices: [] }, f.fetcher, async () => {});
  const first = await relay.shell({ command: "cat README.md New.swift && mkdir -p build && echo cached > build/out" });
  assert.equal(first.exitCode, 0, first.error ?? first.output);
  assert.match(first.output, /changed in the sandbox/);
  assert.match(first.output, /let x = 1/);
  // The builder's own staging and HEAD are untouched by the snapshot.
  assert.equal(git(f.work, "rev-parse", "HEAD"), f.base);
  assert.match(git(f.work, "status", "--porcelain"), /\?\? New\.swift/);

  // An unchanged workspace is the same snapshot, so it isn't uploaded again.
  await relay.shell({ command: "true" });
  assert.equal(f.bundles.size, 1);

  // The next change lands in the same checkout: ignored build output survives, removed files go.
  rmSync(path.join(f.work, "New.swift"));
  const second = await relay.shell({ command: "ls; cat build/out" });
  assert.equal(second.exitCode, 0, second.error ?? second.output);
  assert.doesNotMatch(second.output, /New\.swift/);
  assert.match(second.output, /cached/);
  assert.equal(f.bundles.size, 2);
});

test("a snapshot on a base newer than the Mac's clone fetches that base first", async () => {
  const f = fixture();
  const { Relay } = await mcp();
  const relay = new Relay({ cwd: f.work, relayUrl: "https://relay.test", baseFile: f.baseFile, devices: [] }, f.fetcher, async () => {});
  assert.equal((await relay.shell({ command: "true" })).exitCode, 0);
  // The job's base moves to a commit on another branch (a tree turn's base), which main doesn't have.
  writeFileSync(path.join(f.work, "README.md"), "on a branch\n");
  git(f.work, "commit", "--quiet", "-am", "branch work");
  git(f.work, "push", "--quiet", "origin", "HEAD:refs/heads/feature");
  writeFileSync(f.baseFile, git(f.work, "rev-parse", "HEAD"));
  writeFileSync(path.join(f.work, "Extra.swift"), "let y = 2\n");
  const result = await relay.shell({ command: "cat README.md Extra.swift" });
  assert.equal(result.exitCode, 0, result.error ?? result.output);
  assert.match(result.output, /on a branch[\s\S]*let y = 2/);
});

test("a job resumed from kept work that was never pushed still reaches the Mac", async () => {
  const f = fixture();
  const { Relay } = await mcp();
  writeFileSync(path.join(f.work, "README.md"), "kept, never pushed\n");
  git(f.work, "commit", "--quiet", "-am", "kept work");
  // The workspace starts from that commit, which "GitHub" doesn't have.
  writeFileSync(f.baseFile, git(f.work, "rev-parse", "HEAD"));
  writeFileSync(path.join(f.work, "Extra.swift"), "let z = 3\n");
  const relay = new Relay({ cwd: f.work, relayUrl: "https://relay.test", baseFile: f.baseFile, devices: [] }, f.fetcher, async () => {});
  const result = await relay.shell({ command: "cat README.md Extra.swift" });
  assert.equal(result.exitCode, 0, result.error ?? result.output);
  assert.match(result.output, /kept, never pushed[\s\S]*let z = 3/);
});

test("repositories without macRelay are refused, and device requests need the job's devices", async () => {
  const refused = fixture({ allowed: false });
  const task = (input: RelayTask["input"]): RelayTask => ({ id: "1", job: "job-1", repo: "codybontecou/app", input });
  assert.match((await refused.agent.execute(task({ kind: "device", platform: "ios" }))).error ?? "", /may not use the Mac relay/);
  const f = fixture();
  assert.match((await f.agent.execute(task({ kind: "device", platform: "ios" }))).error ?? "", /no ios device/);
});

test("device requests and device commands use one lease per job, held while a command runs", async () => {
  const calls: string[] = [];
  const lease: DeviceLease = {
    env: { ISOBOT_IOS_SIMULATOR: "SIM-1" }, platforms: ["ios"], describe: () => "iOS simulator SIM-1",
    ensure: async platforms => { calls.push(`ensure ${platforms}`); return ["booted the iOS simulator"]; },
    hold: platforms => { calls.push(`hold ${platforms}`); return () => calls.push("release hold"); },
    use: async (_p, fn) => fn(), release: async () => { calls.push("release"); },
  };
  let leases = 0;
  const devices: Devices = { lease: async () => { leases++; return lease; }, cleanupStale: async () => {} };
  const f = fixture({ devices });
  const { Relay } = await mcp();
  const relay = new Relay({ cwd: f.work, relayUrl: "https://relay.test", baseFile: f.baseFile, devices: ["ios"] }, f.fetcher, async () => {});
  const device = await relay.device({ platform: "ios" });
  assert.equal(device.output, "iOS simulator SIM-1");
  const run = await relay.shell({ command: "echo \"$ISOBOT_IOS_SIMULATOR\"" });
  assert.match(run.output, /SIM-1/);
  assert.deepEqual(run.notes, ["booted the iOS simulator"]);
  assert.equal(leases, 1);
  assert.deepEqual(calls, ["ensure ios", "ensure ios", "hold ios", "release hold"]);
  await f.agent.end("job-1");
  assert.equal(calls.at(-1), "release");
  assert.deepEqual(relayCaps(devices).caps, ["xcode", "ios", "android"]);
  assert.deepEqual(relayCaps({ ...devices, boots: p => p === "ios" }).caps, ["xcode", "ios"]);
});

test("once a job has devices, a command that names none still holds them and gets their ids", async () => {
  const calls: string[] = [];
  const lease: DeviceLease = {
    env: { ANDROID_SERIAL: "emulator-5602" }, platforms: ["android"], describe: () => "Android emulator emulator-5602",
    ensure: async platforms => { calls.push(`ensure ${platforms}`); return []; },
    hold: platforms => { calls.push(`hold ${platforms}`); return () => calls.push("release hold"); },
    use: async (_p, fn) => fn(), release: async () => {},
  };
  let leases = 0;
  const devices: Devices = { lease: async () => { leases++; return lease; }, cleanupStale: async () => {} };
  const f = fixture({ devices, spec: { android: { avd: "isobot-api35" } } });
  const { Relay } = await mcp();
  const relay = new Relay({ cwd: f.work, relayUrl: "https://relay.test", baseFile: f.baseFile, devices: ["android"] }, f.fetcher, async () => {});
  // Before the job has a device, a plain build leases nothing.
  await relay.shell({ command: "echo build" });
  assert.equal(leases, 0);
  await relay.device({ platform: "android" });
  calls.length = 0;
  // A Gradle build names no device, but the emulator it's about to install on must not count as idle meanwhile.
  const build = await relay.shell({ command: "env | grep ^ANDROID_" });
  assert.match(build.output, /=emulator-5602/);
  assert.deepEqual(calls, ["hold android", "release hold"]);
  assert.equal(leases, 1);
});

test("over the socket: hello says what's running and tasks are answered", async () => {
  const sent: string[] = [];
  let socket!: RelaySocket;
  const agent = new RelayAgent({
    url: "wss://relay.invalid/relay/agent", token: "secret", id: "mini", slots: 2, caps: ["xcode", "ios"],
    repoFor: async () => null, download: async () => Buffer.alloc(0), run: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
    log: () => undefined,
    socket: (url, token) => {
      assert.equal(token, "secret");
      assert.equal(new URL(url).search, "?id=mini&caps=xcode%2Cios&slots=2");
      socket = { send: data => sent.push(data), close: () => undefined, onopen: null, onmessage: null, onclose: null, onerror: null };
      return socket;
    },
  });
  agent.start();
  socket.onopen!();
  assert.deepEqual(JSON.parse(sent[0]), { t: "hello", running: [] });
  socket.onmessage!({ data: JSON.stringify({ t: "task", task: { id: "t1", job: "job-1", repo: "codybontecou/app", input: { kind: "device", platform: "ios" } } }) });
  for (let i = 0; i < 50 && sent.length < 2; i++) await new Promise(r => setTimeout(r, 10));
  const done = JSON.parse(sent[1]);
  assert.equal(done.t, "done");
  assert.equal(done.id, "t1");
  assert.match(done.result.error, /may not use the Mac relay/);
  await agent.stop();
});

test("relayCaps offers android only when every template AVD the repositories name exists here", () => {
  const avds = new Set(["isobot-api35"]);
  const devices = { lease: async () => { throw new Error("unused"); }, cleanupStale: async () => {}, hasAvd: (name: string) => avds.has(name) } as Devices;
  assert.deepEqual(relayCaps(devices, ["isobot-api35"]), { caps: ["xcode", "ios", "android"] });
  const missing = relayCaps(devices, ["isobot-api35", "pixel-tablet"]);
  assert.deepEqual(missing.caps, ["xcode", "ios"]);
  assert.match(missing.why!, /template AVD pixel-tablet doesn't exist on this Mac/);
  avds.clear();
  assert.deepEqual(relayCaps(devices, ["isobot-api35"]).caps, ["xcode", "ios"]);
  assert.deepEqual(relayAndroidTemplates([{ macRelay: true, devices: { android: { avd: "a" } } }, { macRelay: false, devices: { android: { avd: "b" } } }, { macRelay: true }]), ["a"]);
  assert.deepEqual(relayAndroidTemplates([]), ["isobot-api35"]);
  // A Devices without the check (tests, older fakes) keeps offering android.
  assert.deepEqual(relayCaps({ ...devices, hasAvd: undefined }, ["isobot-api35"]).caps, ["xcode", "ios", "android"]);
});

test("the agent advertises what it can do now: a template AVD going or coming back reconnects with new caps", async () => {
  const urls: string[] = [];
  const logs: string[] = [];
  const sockets: RelaySocket[] = [];
  let caps = { caps: ["xcode", "ios", "android"] } as { caps: string[]; why?: string };
  const agent = new RelayAgent({
    url: "wss://relay.invalid/relay/agent", token: "t", id: "MacBook-Pro", slots: 1, caps: () => caps,
    repoFor: async () => null, download: async () => Buffer.alloc(0), run: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
    log: line => logs.push(line),
    socket: url => {
      urls.push(new URL(url).searchParams.get("caps")!);
      const socket: RelaySocket = { send: () => undefined, close: () => socket.onclose?.(), onopen: null, onmessage: null, onclose: null, onerror: null };
      sockets.push(socket);
      return socket;
    },
  });
  agent.start();
  sockets[0].onopen!();
  assert.equal(agent.recheckCaps(), false, "nothing changed");
  caps = { caps: ["xcode", "ios"], why: "not offering android: the template AVD isobot-api35 doesn't exist on this Mac" };
  assert.equal(agent.recheckCaps(), true);
  assert.ok(logs.some(l => /capabilities changed \(-android\): not offering android/.test(l)));
  for (let i = 0; i < 200 && urls.length < 2; i++) await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(urls, ["xcode,ios,android", "xcode,ios"]);
  sockets[1].onopen!();
  assert.ok(logs.some(l => /connected as MacBook-Pro \(xcode, ios, 1 at once\)/.test(l)));
  caps = { caps: ["xcode", "ios", "android"] };
  assert.equal(agent.recheckCaps(), true);
  assert.ok(logs.some(l => /capabilities changed \(\+android\)/.test(l)));
  await agent.stop();
});

test("cloud builders of macRelay repositories get the relay MCP server, configured in their Container", async () => {
  const files = new Map<string, string>();
  const api = {
    status: async (name: string) => ({ running: true, repo: name === "app-job" ? "codybontecou/app" : "codybontecou/site" }),
    writeFile: async (_name: string, file: string, data: Buffer | string) => { files.set(file, String(data)); },
  } as unknown as SandboxApi;
  const tools = relayTools(api, "https://isobot-sandbox.example.workers.dev", repo => repo === "codybontecou/app" ? { macRelay: true, platforms: ["ios"] } : { platforms: [] });
  assert.equal(await tools("/workspace/site-job"), null);
  const session = await tools("/workspace/app-job");
  assert.deepEqual(session?.server, { command: "node", args: ["/usr/local/lib/isobot/relay-mcp.mjs", "/isobot/mcp/app-job/relay.json"] });
  assert.match(session!.rules, /mcp__isobot__shell/);
  assert.match(session!.rules, /\(ios\)/);
  assert.deepEqual(JSON.parse(files.get("/isobot/mcp/app-job/relay.json")!), {
    cwd: "/workspace/app-job", relayUrl: "https://isobot-sandbox.example.workers.dev", baseFile: "/isobot/base/app-job", devices: ["ios"], mac: true, grants: false,
  });
  assert.doesNotMatch(session!.rules, /request_files/);
});

test("ownerGrants gives a cloud builder request_files, with or without the Mac tools", async () => {
  const files = new Map<string, string>();
  const api = {
    status: async () => ({ running: true, repo: "codybontecou/site" }),
    writeFile: async (_name: string, file: string, data: Buffer | string) => { files.set(file, String(data)); },
  } as unknown as SandboxApi;
  const session = await relayTools(api, "https://relay.example", () => ({ ownerGrants: true, platforms: ["ios"] }))("/workspace/site-job");
  assert.match(session!.rules, /mcp__isobot__request_files/);
  assert.doesNotMatch(session!.rules, /mcp__isobot__shell/);
  assert.deepEqual(JSON.parse(files.get("/isobot/mcp/site-job/relay.json")!), {
    cwd: "/workspace/site-job", relayUrl: "https://relay.example", baseFile: "/isobot/base/site-job", devices: [], mac: false, grants: true,
  });
});

test("the relay MCP server lists the device tool only for jobs with devices and reports failures as tool errors", async () => {
  const { handle } = await mcp();
  const relay = (devices: string[], result: RelayResult) => ({ config: { devices }, shell: async () => result, device: async () => result });
  const list = async (devices: string[]) => (await handle(relay(devices, { exitCode: 0, timedOut: false, output: "" }), { jsonrpc: "2.0", id: 1, method: "tools/list" }))!.result!.tools!.map(t => t.name);
  assert.deepEqual(await list([]), ["shell"]);
  assert.deepEqual(await list(["ios"]), ["shell", "device"]);
  const failed = await handle(relay([], { exitCode: 65, timedOut: false, output: "** TEST FAILED **", notes: ["(waited for a Mac: every Mac that can run it is busy)"] }),
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "shell", arguments: { command: "xcodebuild test" } } });
  assert.equal(failed!.result!.isError, true);
  assert.equal(failed!.result!.content![0].text, "(waited for a Mac: every Mac that can run it is busy)\nexit 65\n** TEST FAILED **");
});

test("checksOn mac: each runner check goes through the relay script in the job's Container, stopping at the first failure", async () => {
  const started: { name: string; argv: string[] }[] = [];
  const replies = [
    { exitCode: 0, timedOut: false, output: "contracts ok" },
    { exitCode: 65, timedOut: false, output: "** TEST FAILED **", notes: ["(waited for a Mac)"] },
  ];
  const api = {
    status: async () => ({ running: true, repo: "codybontecou/app" }),
    writeFile: async () => undefined,
    startTask: async (name: string, task: { argv: string[] }) => { started.push({ name, argv: task.argv }); return { id: `t${started.length}` }; },
    readTask: async (_name: string, id: string) => ({ state: "exited", exitCode: id === "t1" ? 0 : 1, stdout: `log line\n${JSON.stringify(replies[Number(id.slice(1)) - 1])}\n`, stderr: "" }),
  } as unknown as SandboxApi;
  const checks = relayChecks(api, "https://relay.example", () => ({ macRelay: true, platforms: ["ios"] }), async () => undefined);
  const report = await checks("/workspace/app-job", ["./contracts.sh", "xcodebuild test", "never"], { checksOn: "mac", timeoutMs: 60_000 });
  assert.equal(report.passed, false);
  assert.deepEqual(report.results.map(r => [r.command, r.ok]), [["./contracts.sh", true], ["xcodebuild test", false]]);
  assert.equal(report.results[1].output, "(waited for a Mac)\n** TEST FAILED **");
  assert.deepEqual(started[0].argv, ["node", "/usr/local/lib/isobot/relay-mcp.mjs", "check", "/isobot/mcp/app-job/relay.json", "./contracts.sh", "60000"]);

  // Devices the runner names go along (a script that uses $ANDROID_SERIAL inside), only ones the job has.
  started.length = 0;
  await checks("/workspace/app-job", ["./contracts.sh"], { checksOn: "mac", timeoutMs: 60_000, platforms: ["ios", "android"] });
  assert.deepEqual(started[0].argv.slice(-2), ["60000", "ios"]);

  // Without checksOn mac (a content job, or the default), checks run in the sandbox itself.
  started.length = 0;
  await checks("/workspace/app-job", ["npm test"], {});
  assert.deepEqual(started[0].argv, ["/bin/sh", "-c", "npm test"]);
  assert.equal(parseRelayCheck("no json"), null);
});

test("relay script check mode: the command runs on a Mac with up to 90 minutes", async () => {
  const { check } = await mcp() as unknown as { check: (relay: unknown, command: string, timeoutMs: number) => Promise<RelayResult> };
  const calls: unknown[] = [];
  const relay = { shell: async (args: unknown, max: number) => { calls.push([args, max]); return { exitCode: 0, timedOut: false, output: "" }; } };
  await check(relay, "xcodebuild test", 80 * 60_000);
  assert.deepEqual(calls, [[{ command: "xcodebuild test", timeoutMinutes: 80 }, 90]]);
});

test("relay script check mode: named devices boot along with the ones the command implies", async () => {
  const { check, parsePlatforms } = await mcp() as unknown as {
    check: (relay: unknown, command: string, timeoutMs: number, platforms?: string[]) => Promise<RelayResult>;
    parsePlatforms: (arg?: string) => string[];
  };
  const calls: unknown[] = [];
  const relay = { shell: async (args: unknown) => { calls.push(args); return { exitCode: 0, timedOut: false, output: "" }; } };
  await check(relay, "bash scripts/ci/android.sh", 60_000, parsePlatforms("android"));
  await check(relay, "xcodebuild -destination id=$ISOBOT_IOS_SIMULATOR", 60_000, parsePlatforms("android,watchos"));
  await check(relay, "make", 60_000, parsePlatforms(undefined));
  assert.deepEqual(calls, [
    { command: "bash scripts/ci/android.sh", timeoutMinutes: 1, devices: ["android"] },
    { command: "xcodebuild -destination id=$ISOBOT_IOS_SIMULATOR", timeoutMinutes: 1, devices: ["android", "ios"] },
    { command: "make", timeoutMinutes: 1 },
  ]);
});

test("checksOn mac needs the relay; content jobs keep their checks in the sandbox", async () => {
  const { contentPolicy, validateConfig } = await import("./config.js");
  const { testConfig } = await import("./testing.js");
  const config = testConfig();
  const name = Object.keys(config.repos)[0];
  config.repos[name] = { ...config.repos[name], checksOn: "mac" };
  assert.throws(() => validateConfig(config), /checksOn "mac" needs macRelay/);
  config.repos[name] = { ...config.repos[name], macRelay: true };
  validateConfig(config);
  assert.equal(contentPolicy({ ...config.repos[name], content: { checks: [] } } as never).checksOn, "sandbox");
});
