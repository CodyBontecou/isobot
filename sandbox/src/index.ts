import { Files, SandboxFileError } from "@cloudflare/sandbox";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { timingSafeEqual } from "node:crypto";
import { CodexLogin } from "./codexLogin.js";
import { ANTHROPIC_PLACEHOLDER, decide, needsChatgpt, OPENAI_PLACEHOLDER, PLACEHOLDER_TOKEN, type OutboundContext } from "./policy.js";
import { RelayHub } from "./relay.js";
import { bundleKey, grantKey, MAX_GRANT_BYTES, parseGrantRequest, parseInput, relayRoute } from "./relayCore.js";

export { CodexLogin, RelayHub };

/**
 * isobot's build sandboxes: one Container per runner job, driven over HTTP by the runner on the Mac.
 * The runner keeps the decisions (what to build, gates, pushes); the Container does the heavy work
 * (clone, Claude Code, npm, site builds). See docs/cloud-builds.md.
 */

export interface Env {
  SANDBOX: DurableObjectNamespace<BuildSandbox>;
  /** The runner's bearer token for this API. */
  SANDBOX_API_TOKEN: string;
  /** Claude Code's token (`claude setup-token`); the Container only ever sees a placeholder. */
  CLAUDE_CODE_OAUTH_TOKEN?: string;
  /** Codex builders' OpenAI API key; the Container only ever sees a placeholder. Optional: without it Codex can't run here. */
  OPENAI_API_KEY?: string;
  /** Claude Code on API billing; takes over from CLAUDE_CODE_OAUTH_TOKEN when set. */
  ANTHROPIC_API_KEY?: string;
  /** Cloudflare AI Gateway base URL (https://gateway.ai.cloudflare.com/v1/<account>/<gateway>) for API-key model requests. */
  AI_GATEWAY_URL?: string;
  /** The gateway's token, when it requires authentication. */
  AI_GATEWAY_TOKEN?: string;
  /** Read access to the repositories the runner builds; added to git fetches of the job's own repo only. */
  GITHUB_TOKEN?: string;
  /** Container size: lite, standard-1 … standard-4, or a custom size. */
  INSTANCE_TYPE?: string | ContainerStartResources;
  /** The Mac relay (relay.ts): Macs connect with RELAY_AGENT_TOKEN; workspace snapshots wait in RELAY_BUNDLES. */
  RELAY: DurableObjectNamespace<RelayHub>;
  RELAY_BUNDLES: R2Bucket;
  RELAY_AGENT_TOKEN?: string;
  /** The owner's helper (runner/src/ownerMain.ts): answers grants and uploads their copies. Not the Macs' token. */
  RELAY_OWNER_TOKEN?: string;
  /** This Worker's own host name. Sandbox requests to it never leave Cloudflare: Outbound answers them. */
  RELAY_HOST?: string;
  /** The ChatGPT login cloud Codex runs on, when the owner stored one (codexLogin.ts). */
  CODEX_LOGIN: DurableObjectNamespace<CodexLogin>;
}

const codexLogin = (env: Env) => env.CODEX_LOGIN.getByName("login");

/** Whether a repository is private, asked of GitHub once an hour per isolate. Unknown counts as public. */
const visibility = new Map<string, { private: boolean; at: number }>();
async function isPrivate(repo: string, env: Env): Promise<boolean> {
  const known = visibility.get(repo);
  if (known && Date.now() - known.at < 60 * 60_000) return known.private;
  const response = await fetch(`https://api.github.com/repos/${repo}`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "isobot-sandbox", ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}) },
  }).catch(() => null);
  const body = response?.ok ? await response.json<{ private?: boolean }>().catch(() => null) : null;
  const result = body?.private === true;
  if (body) visibility.set(repo, { private: result, at: Date.now() });
  return result;
}

/**
 * For a Codex request to chatgpt.com: the ChatGPT login's token, or why not. OpenAI allows a ChatGPT plan for
 * private automation only, so public repositories are refused (the runner sends their Codex steps to Claude).
 */
async function chatgptFor(repo: string, env: Env): Promise<OutboundContext["chatgpt"]> {
  if (!(await isPrivate(repo, env))) return { refused: `Codex on the ChatGPT plan is for private repositories only, and ${repo} isn't private` };
  try {
    return (await codexLogin(env).token()) ?? undefined;
  } catch (error) {
    return { refused: (error as Error).message };
  }
}

/** Largest workspace snapshot a sandbox may hand the relay. */
const MAX_BUNDLE_BYTES = 200 * 1024 * 1024;
const COMMIT = /^[0-9a-f]{40}$/;

const TASKS = "/isobot/tasks";
const CA_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
/** exec() doesn't inherit start() env; every command that may make HTTPS requests needs these. */
const BASE_ENV: Record<string, string> = {
  HOME: "/root",
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  NODE_EXTRA_CA_CERTS: CA_PATH,
  GIT_SSL_CAINFO: CA_PATH,
  CURL_CA_BUNDLE: CA_PATH,
  SSL_CERT_FILE: CA_PATH,
  REQUESTS_CA_BUNDLE: CA_PATH,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  // Claude Code runs as root here, where skipping its permission prompts needs this. The Container is the sandbox.
  IS_SANDBOX: "1",
  CI: "1",
  // Checks run Python; its bytecode caches would otherwise end up in the builder's next commit.
  PYTHONDONTWRITEBYTECODE: "1",
  // Device tests through the Mac relay's shell tool can take a while (and may wait for a Mac).
  MCP_TOOL_TIMEOUT: String(80 * 60_000),
};
/**
 * The Container's environment: Claude Code gets a placeholder of whichever credential the Worker holds (an API key
 * wins over the subscription token), and the Worker swaps it for the real one on the way out (policy.ts).
 */
function baseEnv(env: Env): Record<string, string> {
  return { ...BASE_ENV, ...(env.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: ANTHROPIC_PLACEHOLDER } : { CLAUDE_CODE_OAUTH_TOKEN: PLACEHOLDER_TOKEN }) };
}

/**
 * How Codex signs in inside the Container (docs/engines.md): with a placeholder of the stored ChatGPT login (the
 * runner's Codex wrapper writes it to $CODEX_HOME), else with a placeholder API key for OPENAI_API_KEY. The Worker
 * swaps either for the real thing on the way out.
 */
async function codexEnv(env: Env): Promise<Record<string, string>> {
  const placeholder = await codexLogin(env).placeholder();
  if (placeholder) return { CODEX_HOME: "/isobot/codex-home", ISOBOT_CODEX_AUTH: placeholder };
  return env.OPENAI_API_KEY ? { CODEX_API_KEY: OPENAI_PLACEHOLDER } : {};
}

/** Requests keep a Container awake; a running process doesn't. The alarm checks well inside this. */
const INACTIVITY_MS = 30 * 60_000;
const CHECK_MS = 60_000;
/** stdout/stderr returned per poll by default; the files keep everything. */
const DEFAULT_TAIL = 2 * 1024 * 1024;

/**
 * `"$@"` runs in its own session and process group (setsid), so killing the group kills its children too.
 * setsid forks when its caller already leads a group, so the script records its own pid, which is the group id.
 */
const TASK_SCRIPT = `dir="$1"; shift
printf '%s\\n' "$$" >"$dir/pid.tmp" && mv "$dir/pid.tmp" "$dir/pid"
"$@" <"$dir/stdin" >"$dir/stdout" 2>"$dir/stderr"
printf '%s\\n' "$?" >"$dir/exit.tmp" && mv "$dir/exit.tmp" "$dir/exit"`;

export interface TaskRequest {
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
}

export type TaskStatus =
  | { state: "running" }
  | { state: "exited"; exitCode: number; stdout: string; stderr: string }
  /** The Container stopped, or the process died without an exit code (killed). */
  | { state: "lost"; stdout: string; stderr: string };

interface SandboxState extends DurableObjectState {
  readonly exports: { Outbound(options: { props: OutboundProps }): Fetcher };
}

interface OutboundProps { repo: string; name: string }

export class Outbound extends WorkerEntrypoint<Env, OutboundProps> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (this.env.RELAY_HOST && url.hostname === this.env.RELAY_HOST && url.pathname.startsWith("/relay/")) {
      return relayForSandbox(request, url, this.env, this.ctx.props);
    }
    const ctx: OutboundContext = {
      repo: this.ctx.props.repo, claudeToken: this.env.CLAUDE_CODE_OAUTH_TOKEN, githubToken: this.env.GITHUB_TOKEN, openaiKey: this.env.OPENAI_API_KEY,
      anthropicKey: this.env.ANTHROPIC_API_KEY,
      ...(this.env.AI_GATEWAY_URL ? { gateway: { url: this.env.AI_GATEWAY_URL, token: this.env.AI_GATEWAY_TOKEN } } : {}),
    };
    if (needsChatgpt(url)) ctx.chatgpt = await chatgptFor(this.ctx.props.repo, this.env);
    const decision = decide(url, ctx);
    if (decision.action === "deny") {
      console.log(JSON.stringify({ event: "outbound_denied", host: url.hostname, path: url.pathname, reason: decision.reason }));
      return new Response(`${decision.reason}\n`, { status: decision.status });
    }
    const headers = new Headers(request.headers);
    for (const name of decision.deleteHeaders) headers.delete(name);
    for (const [name, value] of Object.entries(decision.setHeaders)) headers.set(name, value);
    return fetch(new Request(decision.url ?? request.url, { method: request.method, headers, body: request.body, redirect: request.redirect }));
  }
}

export class BuildSandbox extends DurableObject<Env> {
  private container: Container;
  private files: Files;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container;
    if (!container) throw new Error("the Container binding is missing");
    this.container = container;
    this.files = new Files(container);
    // Each Durable Object instance sets its own timeout; it isn't inherited across restarts of the object.
    if (container.running) void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(INACTIVITY_MS));
  }

  /** Starts the Container for `repo` (owner/name). Returns whether it was already running (its disk kept). */
  async start(name: string, repo: string): Promise<{ running: boolean }> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("repo must be owner/name");
    const known = this.ctx.storage.kv.get<string>("repo");
    if (this.container.running && known === repo) return { running: true };
    if (this.container.running) await this.container.destroy();
    this.ctx.storage.kv.put("repo", repo);
    this.ctx.storage.kv.delete("tasks");
    this.container.start({
      image: this.container.images.sandbox,
      instance: (this.env.INSTANCE_TYPE ?? "standard-4") as ContainerStartupOptions["instance"],
      enableInternet: false,
      labels: { app: "isobot", sandbox: name },
    });
    // Intercepts last for one Container run, so they're installed on every start.
    const outbound = (this.ctx as SandboxState).exports.Outbound({ props: { repo, name } });
    await this.container.interceptAllOutboundHttp(outbound);
    await this.container.interceptOutboundHttps("*", outbound);
    await this.container.setInactivityTimeout(INACTIVITY_MS);
    return { running: false };
  }

  status(): { running: boolean; repo: string | null } {
    return { running: this.container.running, repo: this.ctx.storage.kv.get<string>("repo") ?? null };
  }

  async startTask(input: TaskRequest): Promise<{ id: string }> {
    this.requireRunning();
    if (!Array.isArray(input.argv) || input.argv.length === 0 || !input.argv.every(a => typeof a === "string")) throw new Error("argv must be a non-empty list of strings");
    const id = crypto.randomUUID();
    const dir = `${TASKS}/${id}`;
    await this.files.mkdir(dir, { recursive: true });
    await this.files.writeFile(`${dir}/stdin`, input.stdin ?? "");
    await this.container.exec(["setsid", "/bin/sh", "-c", TASK_SCRIPT, "task", dir, ...input.argv], {
      cwd: input.cwd ?? "/workspace",
      env: { ...baseEnv(this.env), ...await codexEnv(this.env), ...(input.env ?? {}) },
      stdout: "ignore",
      stderr: "ignore",
    });
    this.setTasks([...this.tasks(), id]);
    await this.ctx.storage.setAlarm(Date.now() + CHECK_MS);
    return { id };
  }

  async readTask(id: string, tail = DEFAULT_TAIL): Promise<TaskStatus> {
    checkId(id);
    const dir = `${TASKS}/${id}`;
    if (!this.container.running) return { state: "lost", stdout: "", stderr: "the build Container stopped" };
    const output = async () => ({ stdout: await this.tailOf(`${dir}/stdout`, tail), stderr: await this.tailOf(`${dir}/stderr`, tail) });
    const exit = await this.text(`${dir}/exit`);
    if (exit !== undefined) {
      this.setTasks(this.tasks().filter(t => t !== id));
      return { state: "exited", exitCode: Number.parseInt(exit, 10), ...await output() };
    }
    const pid = await this.text(`${dir}/pid`);
    // Not written yet: the script has only just started.
    if (pid === undefined) return this.tasks().includes(id) ? { state: "running" } : { state: "lost", stdout: "", stderr: "no such task" };
    if (await this.alive(pid)) return { state: "running" };
    // It can finish between the two reads: the wrapper writes the exit code before it exits.
    const late = await this.text(`${dir}/exit`);
    this.setTasks(this.tasks().filter(t => t !== id));
    return late !== undefined ? { state: "exited", exitCode: Number.parseInt(late, 10), ...await output() } : { state: "lost", ...await output() };
  }

  /** Kills a task and everything it started. */
  async killTask(id: string): Promise<void> {
    checkId(id);
    if (!this.container.running) return;
    const pid = await this.text(`${TASKS}/${id}/pid`);
    if (pid !== undefined) await this.run(["/bin/sh", "-c", 'kill -TERM -- "-$1" 2>/dev/null; sleep 5; kill -KILL -- "-$1" 2>/dev/null; true', "kill", pid.trim()]);
    this.setTasks(this.tasks().filter(t => t !== id));
  }

  /** Every task still running, for a runner that restarted and must take over its jobs. */
  async runningTasks(): Promise<string[]> {
    const running: string[] = [];
    for (const id of this.tasks()) if ((await this.readTask(id, 0)).state === "running") running.push(id);
    return running;
  }

  async readFile(path: string): Promise<Response | null> {
    this.requireRunning();
    try {
      return await this.files.readFile(path);
    } catch (error) {
      if (SandboxFileError.is(error) && error.code === "ENOENT") return null;
      throw error;
    }
  }

  async writeFile(path: string, body: ReadableStream<Uint8Array> | ArrayBuffer | string): Promise<void> {
    this.requireRunning();
    const dir = path.slice(0, path.lastIndexOf("/"));
    if (dir) await this.files.mkdir(dir, { recursive: true });
    await this.files.writeFile(path, body);
  }

  async destroy(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    this.ctx.storage.kv.delete("tasks");
    this.ctx.storage.kv.delete("repo");
    if (this.container.running) await this.container.destroy();
  }

  /** Each check is a request to the Container, which keeps it awake while a task runs. */
  async alarm(): Promise<void> {
    if (!this.container.running) return;
    if ((await this.runningTasks()).length) await this.ctx.storage.setAlarm(Date.now() + CHECK_MS);
  }

  private requireRunning(): void {
    if (!this.container.running) throw new HttpError(409, "the build Container isn't running; start it first");
  }

  private tasks(): string[] {
    return this.ctx.storage.kv.get<string[]>("tasks") ?? [];
  }

  private setTasks(ids: string[]): void {
    this.ctx.storage.kv.put("tasks", [...new Set(ids)]);
  }

  private async alive(pid: string): Promise<boolean> {
    // kill is a shell builtin; slim images have no kill binary.
    return (await this.run(["/bin/sh", "-c", 'kill -0 "$1"', "probe", pid.trim()])).exitCode === 0;
  }

  private async text(path: string): Promise<string | undefined> {
    try {
      return await (await this.files.readFile(path)).text();
    } catch (error) {
      if (SandboxFileError.is(error) && error.code === "ENOENT") return undefined;
      throw error;
    }
  }

  private async tailOf(path: string, bytes: number): Promise<string> {
    if (bytes <= 0) return "";
    const result = await this.run(["tail", "-c", String(bytes), path]);
    return result.exitCode === 0 ? result.stdout : "";
  }

  private async run(argv: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const process = await this.container.exec(argv, { cwd: "/", env: baseEnv(this.env) });
    const output = await process.output();
    const decoder = new TextDecoder();
    return { exitCode: output.exitCode, stdout: decoder.decode(output.stdout), stderr: decoder.decode(output.stderr) };
  }
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function checkId(id: string): void {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new HttpError(400, "bad task id");
}

/** Sandbox names are the runner's job keys: lowercase letters, digits and dashes. */
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Paths the API may read or write: absolute, no `..`. */
function checkPath(path: string | null): string {
  if (!path || !path.startsWith("/") || path.split("/").includes("..")) throw new HttpError(400, "path must be absolute, without ..");
  return path;
}

function authorized(request: Request, env: Env, token = env.SANDBOX_API_TOKEN): boolean {
  const header = request.headers.get("authorization") ?? "";
  const expected = `Bearer ${token ?? ""}`;
  if (!token || header.length !== expected.length) return false;
  return timingSafeEqual(new TextEncoder().encode(header), new TextEncoder().encode(expected));
}

const hub = (env: Env) => env.RELAY.getByName("hub");

async function codexLoginRoute(request: Request, url: URL, env: Env): Promise<Response> {
  const login = codexLogin(env);
  try {
    if (url.pathname === "/codex/login/renew" && request.method === "POST") {
      await login.renew();
      return Response.json(await login.status());
    }
    if (url.pathname !== "/codex/login") return new Response("not found\n", { status: 404 });
    // apiKey: Codex can also run on OPENAI_API_KEY when there's no login.
    if (request.method === "GET") return Response.json({ ...await login.status(), apiKey: Boolean(env.OPENAI_API_KEY) });
    if (request.method === "PUT") return Response.json(await login.store(await request.json()));
    if (request.method === "DELETE") { await login.forget(); return new Response(null, { status: 204 }); }
    return new Response("not found\n", { status: 404 });
  } catch (error) {
    return new Response(`${(error as Error).message}\n`, { status: 400 });
  }
}

/**
 * A build sandbox's relay calls, through Outbound (never the public route), so `props` says which job it is:
 *   PUT  /relay/bundles/:head   (raw git bundle)   → stores the workspace snapshot
 *   POST /relay/tasks           {kind, ...}        → {id}
 *   GET  /relay/tasks/:id                          → TaskState
 *   POST /relay/grants          {path, reason}     → {id}       a path on the owner's Mac, for this job
 *   GET  /relay/grants/:id                         → Grant
 *   GET  /relay/grants/:id/files                   → the approved copy (tar.gz)
 */
async function relayForSandbox(request: Request, url: URL, env: Env, props: OutboundProps): Promise<Response> {
  const parts = url.pathname.split("/").filter(Boolean);
  try {
    if (request.method === "PUT" && parts[1] === "bundles" && COMMIT.test(parts[2] ?? "")) {
      const length = Number(request.headers.get("content-length") ?? NaN);
      if (!(length > 0) || length > MAX_BUNDLE_BYTES) return new Response("a bundle needs a content-length under 200 MB\n", { status: 413 });
      await env.RELAY_BUNDLES.put(bundleKey(props.name, parts[2]), request.body);
      return new Response(null, { status: 204 });
    }
    if (request.method === "POST" && parts[1] === "tasks" && parts.length === 2) {
      return Response.json(await hub(env).submit(props.name, props.repo, parseInput(await request.json())));
    }
    if (request.method === "GET" && parts[1] === "tasks" && parts.length === 3) {
      const state = await hub(env).read(props.name, parts[2]);
      return state ? Response.json(state) : new Response("no such task\n", { status: 404 });
    }
    if (parts[1] === "grants") {
      if (request.method === "POST" && parts.length === 2) {
        return Response.json(await hub(env).requestGrant(props.name, props.repo, parseGrantRequest(await request.json())));
      }
      const grant = parts[2] ? await hub(env).readGrant(props.name, parts[2]) : null;
      if (!grant) return new Response("no such grant\n", { status: 404 });
      if (request.method === "GET" && parts.length === 3) return Response.json(grant);
      if (request.method === "GET" && parts[3] === "files" && parts.length === 4) {
        if (grant.state !== "approved") return new Response(`the grant is ${grant.state}\n`, { status: 409 });
        const object = await env.RELAY_BUNDLES.get(grantKey(props.name, grant.id));
        return object ? new Response(object.body) : new Response("the copy is gone\n", { status: 410 });
      }
    }
    return new Response("not found\n", { status: 404 });
  } catch (error) {
    return new Response(`${(error as Error).message}\n`, { status: 400 });
  }
}

/**
 * A Mac's relay calls (`Authorization: Bearer $RELAY_AGENT_TOKEN`):
 *   GET /relay/agent?id=mini&caps=xcode,ios&slots=2   (WebSocket)  → tasks in, results out (relayCore.ts)
 *   GET /relay/agent/bundles/:job/:head                             → a workspace snapshot
 */
async function relayForAgent(request: Request, url: URL, env: Env): Promise<Response> {
  if (!authorized(request, env, env.RELAY_AGENT_TOKEN)) return new Response("unauthorized\n", { status: 401 });
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length === 2) return hub(env).fetch(request);
  if (parts[2] === "bundles" && NAME.test(parts[3] ?? "") && COMMIT.test(parts[4] ?? "")) {
    const object = await env.RELAY_BUNDLES.get(bundleKey(parts[3], parts[4]));
    return object ? new Response(object.body) : new Response("not found\n", { status: 404 });
  }
  return new Response("not found\n", { status: 404 });
}

/**
 * The owner (`Authorization: Bearer $RELAY_OWNER_TOKEN`): the queue TUI in the owner's own account.
 *   GET  /relay/owner/grants                         → {grants: Grant[]}  (pending, and expired ones still approvable)
 *   PUT  /relay/owner/grants/:id/files?note=…  (tar.gz) → Grant   stores the copy, then approves
 *   POST /relay/owner/grants/:id/deny   {note}        → Grant
 */
async function relayForOwner(request: Request, url: URL, env: Env): Promise<Response> {
  if (!authorized(request, env, env.RELAY_OWNER_TOKEN)) return new Response("unauthorized\n", { status: 401 });
  const parts = url.pathname.split("/").filter(Boolean);
  try {
    if (request.method === "GET" && parts[2] === "grants" && parts.length === 3) return Response.json({ grants: await hub(env).openGrants() });
    if (parts[2] !== "grants" || !parts[3] || parts.length !== 5) return new Response("not found\n", { status: 404 });
    const id = parts[3];
    if (request.method === "PUT" && parts[4] === "files") {
      const length = Number(request.headers.get("content-length") ?? NaN);
      if (!(length > 0) || length > MAX_GRANT_BYTES) return new Response("a copy needs a content-length under 200 MB\n", { status: 413 });
      const pending = (await hub(env).openGrants()).find(g => g.id === id);
      if (!pending) return new Response("no open grant with that id\n", { status: 409 });
      await env.RELAY_BUNDLES.put(grantKey(pending.job, id), request.body);
      return Response.json(await hub(env).decideGrant(id, true, url.searchParams.get("note") ?? "", length));
    }
    if (request.method === "POST" && parts[4] === "deny") {
      const body = await request.json().catch(() => ({})) as { note?: unknown };
      return Response.json(await hub(env).decideGrant(id, false, typeof body.note === "string" ? body.note : "the owner said no", null));
    }
    return new Response("not found\n", { status: 404 });
  } catch (error) {
    return new Response(`${(error as Error).message}\n`, { status: 400 });
  }
}

/**
 * The runner's relay calls (SANDBOX_API_TOKEN):
 *   GET    /relay/agents      → the connected Macs
 *   GET    /relay/late-grants → {grants}: approved after their job moved on, not yet acted on
 *   POST   /relay/late-grants/:id/consumed → the runner queued the job's revision with it
 *   DELETE /relay/jobs/:name  → the job is over: its Mac drops the checkout and devices
 *   GET    /relay/jobs/:name  → {waitedMs}: how long its relay tasks waited for a Mac, checkout and devices
 */
async function relayForRunner(request: Request, url: URL, env: Env): Promise<Response> {
  const parts = url.pathname.split("/").filter(Boolean);
  if (request.method === "GET" && parts[1] === "agents") return Response.json({ agents: await hub(env).agents() });
  if (request.method === "GET" && parts[1] === "late-grants" && parts.length === 2) return Response.json({ grants: await hub(env).lateGrants() });
  if (request.method === "POST" && parts[1] === "late-grants" && parts[3] === "consumed" && parts.length === 4) {
    await hub(env).consumeGrant(parts[2]);
    return new Response(null, { status: 204 });
  }
  if (request.method === "GET" && parts[1] === "jobs" && parts.length === 3 && NAME.test(parts[2] ?? "")) {
    return Response.json({ waitedMs: await hub(env).waited(parts[2]) });
  }
  if (request.method === "DELETE" && parts[1] === "jobs" && NAME.test(parts[2] ?? "")) {
    await hub(env).endJob(parts[2]);
    return new Response(null, { status: 204 });
  }
  return new Response("not found\n", { status: 404 });
}

/** A kept file's name: one of a sandbox's, so a key can't reach anything but `keep/<sandbox>/<file>`. */
const KEPT_FILE = /^(sessions\.tgz|commit\.bundle)$/;

/**
 * What outlives a build sandbox and the runner's disk (runner/src/cloud.ts): the job's Claude Code sessions, so a
 * revision in a new Container resumes them, and the work a restart kept, as a bundle. Private, in R2; never GitHub.
 */
async function keepRoute(request: Request, parts: string[], env: Env): Promise<Response> {
  const [, name, file] = parts;
  if (parts.length !== 3 || !NAME.test(name) || !KEPT_FILE.test(file)) return new Response("not found\n", { status: 404 });
  const key = `keep/${name}/${file}`;
  if (request.method === "GET") {
    const object = await env.RELAY_BUNDLES.get(key);
    return object ? new Response(object.body) : new Response("not found\n", { status: 404 });
  }
  if (request.method === "PUT") {
    await env.RELAY_BUNDLES.put(key, request.body);
    return new Response(null, { status: 204 });
  }
  return new Response("not found\n", { status: 404 });
}

/**
 * The runner's API (all routes need `Authorization: Bearer $SANDBOX_API_TOKEN`):
 *   POST   /sandboxes/:name/start         {repo}                → {running}  (true: it was up, disk kept)
 *   GET    /sandboxes/:name                                     → {running, repo}
 *   DELETE /sandboxes/:name                                     → destroys the Container
 *   POST   /sandboxes/:name/tasks         {argv, cwd, env, stdin} → {id}
 *   GET    /sandboxes/:name/tasks                               → {running: [id]}
 *   GET    /sandboxes/:name/tasks/:id?tail=bytes                → TaskStatus
 *   DELETE /sandboxes/:name/tasks/:id                           → kills it and its children
 *   GET    /sandboxes/:name/files?path=/abs                     → the file (404 if missing)
 *   PUT    /sandboxes/:name/files?path=/abs  (raw body)         → writes it
 *   GET    /keep/:sandbox/:file                                  → what the runner kept for a job (404 if nothing)
 *   PUT    /keep/:sandbox/:file              (raw body)         → keeps it (R2, keep/…; expires 30 days after the last put)
 *   GET    /codex/login                                         → LoginStatus (cloud Codex's ChatGPT login)
 *   PUT    /codex/login                   (a Codex auth.json)   → stores it: the Worker is its only holder from now on
 *   POST   /codex/login/renew                                   → renews it now (LoginStatus)
 *   DELETE /codex/login                                         → forgets it
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") return Response.json({ ok: true });
    const relay = relayRoute(url.pathname);
    if (relay === "agent") return relayForAgent(request, url, env);
    if (relay === "owner") return relayForOwner(request, url, env);
    if (!authorized(request, env)) return new Response("unauthorized\n", { status: 401 });
    if (relay === "runner") return relayForRunner(request, url, env);
    if (url.pathname === "/codex/login" || url.pathname === "/codex/login/renew") return codexLoginRoute(request, url, env);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === "keep") return keepRoute(request, parts, env);
    if (parts[0] !== "sandboxes" || !parts[1] || !NAME.test(parts[1])) return new Response("not found\n", { status: 404 });
    const name = parts[1];
    const sandbox = env.SANDBOX.getByName(name);
    const route = `${request.method} ${parts.slice(2).join("/").replace(/^tasks\/[^/]+$/, "tasks/:id")}`;
    try {
      switch (route) {
        case "POST start": {
          const body = await request.json<{ repo: string }>();
          return Response.json(await sandbox.start(name, body.repo));
        }
        case "GET ": return Response.json(await sandbox.status());
        case "DELETE ": await sandbox.destroy(); return new Response(null, { status: 204 });
        case "POST tasks": return Response.json(await sandbox.startTask(await request.json<TaskRequest>()));
        case "GET tasks": return Response.json({ running: await sandbox.runningTasks() });
        case "GET tasks/:id": {
          const tail = Number(url.searchParams.get("tail") ?? DEFAULT_TAIL);
          return Response.json(await sandbox.readTask(parts[3], Number.isFinite(tail) ? Math.min(Math.max(tail, 0), 16 * 1024 * 1024) : DEFAULT_TAIL));
        }
        case "DELETE tasks/:id": await sandbox.killTask(parts[3]); return new Response(null, { status: 204 });
        case "GET files": {
          const file = await sandbox.readFile(checkPath(url.searchParams.get("path")));
          return file ? new Response(file.body) : new Response("not found\n", { status: 404 });
        }
        case "PUT files": await sandbox.writeFile(checkPath(url.searchParams.get("path")), await request.arrayBuffer()); return new Response(null, { status: 204 });
        default: return new Response("not found\n", { status: 404 });
      }
    } catch (error) {
      const status = error instanceof HttpError ? error.status : /isn't running/.test(String(error)) ? 409 : 500;
      console.log(JSON.stringify({ event: "sandbox_error", route, sandbox: name, error: String(error).slice(0, 500) }));
      return new Response(`${(error as Error).message ?? error}\n`, { status });
    }
  },
} satisfies ExportedHandler<Env>;
