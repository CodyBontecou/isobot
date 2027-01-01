import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { relayToolRules, type ExecFn, type McpServer } from "./builder.js";
import { transcriptPath } from "./buildTimeline.js";
import type { Platform } from "./devices.js";
import { isTransient, TransientError } from "./errors.js";
import type { DiffStat } from "./git.js";
import type { RepoOps } from "./pipeline.js";
import type { CheckReport } from "./policy.js";
import { cleanPrDescription, PR_DESCRIPTION_FILE } from "./prDescription.js";
import { tail, type RunOptions, type RunResult } from "./proc.js";

/**
 * Cloud builds: the heavy part of a job (clone, Claude Code, npm, site builds) runs in an isobot-sandbox
 * Container on Cloudflare (sandbox/ in this repository) instead of on this Mac. The runner keeps everything
 * that decides: it reads the builder's commits back as git bundles into its own bare clone, then diffs,
 * gates and pushes exactly as for a local build. The Container never holds the runner's credentials.
 */

export type TaskStatus =
  | { state: "running" }
  | { state: "exited"; exitCode: number; stdout: string; stderr: string }
  | { state: "lost"; stdout: string; stderr: string };

export interface TaskRequest { argv: string[]; cwd?: string; env?: Record<string, string>; stdin?: string }

/** The sandbox Worker's API (sandbox/src/index.ts). */
export interface SandboxApi {
  start(name: string, repo: string): Promise<{ running: boolean }>;
  status(name: string): Promise<{ running: boolean; repo: string | null }>;
  destroy(name: string): Promise<void>;
  startTask(name: string, task: TaskRequest): Promise<{ id: string }>;
  readTask(name: string, id: string, tailBytes?: number): Promise<TaskStatus>;
  killTask(name: string, id: string): Promise<void>;
  runningTasks(name: string): Promise<string[]>;
  readFile(name: string, file: string): Promise<Buffer | null>;
  writeFile(name: string, file: string, data: Buffer | string): Promise<void>;
  /** Tells the Mac relay the job is over, so its Mac drops the checkout and devices. */
  endRelayJob?(name: string): Promise<void>;
  /** How long the job's Mac relay tasks have waited so far (queue, checkout, devices). */
  relayWaited?(name: string): Promise<number>;
  /** Keeps a job's file beyond its sandbox and the runner's disk (the Worker's R2, private): see KeptFile. */
  keep?(name: string, file: KeptFile, data: Buffer): Promise<void>;
  /** A file keep() kept for the sandbox, or null. */
  kept?(name: string, file: KeptFile): Promise<Buffer | null>;
}

/** sessions.tgz: the sandbox's Claude Code sessions. commit.bundle: the job's newest captured work. */
export type KeptFile = "sessions.tgz" | "commit.bundle";

export class HttpSandboxApi implements SandboxApi {
  constructor(private baseUrl: string, private token: string, private fetcher: typeof fetch = fetch) {
    if (!/^https:\/\//.test(baseUrl)) throw new Error("ISOBOT_SANDBOX_URL must use HTTPS");
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }

  private async call(method: string, route: string, body?: unknown, raw?: Buffer | string): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.baseUrl}${route}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: raw !== undefined ? new Uint8Array(typeof raw === "string" ? Buffer.from(raw) : raw) : body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(5 * 60_000),
      });
    } catch (error) {
      throw new TransientError(`build sandbox unreachable: ${(error as Error).message}`);
    }
    if (response.status === 404 && method === "GET" && (route.includes("/files?") || route.startsWith("/keep/"))) return response;
    if (!response.ok) {
      const text = (await response.text()).trim().slice(0, 500);
      // Cloudflare-side trouble (5xx, rate limits) is temporary; a 4xx is a bug or bad config.
      const error = `build sandbox ${method} ${route.split("?")[0]} failed (${response.status}): ${text}`;
      throw response.status >= 500 || response.status === 429 ? new TransientError(error) : new Error(error);
    }
    return response;
  }

  private sandbox(name: string): string { return `/sandboxes/${encodeURIComponent(name)}`; }

  async start(name: string, repo: string) { return (await this.call("POST", `${this.sandbox(name)}/start`, { repo })).json() as Promise<{ running: boolean }>; }
  async status(name: string) { return (await this.call("GET", this.sandbox(name))).json() as Promise<{ running: boolean; repo: string | null }>; }
  async destroy(name: string) { await this.call("DELETE", this.sandbox(name)); }
  async startTask(name: string, task: TaskRequest) { return (await this.call("POST", `${this.sandbox(name)}/tasks`, task)).json() as Promise<{ id: string }>; }
  async readTask(name: string, id: string, tailBytes?: number) {
    return (await this.call("GET", `${this.sandbox(name)}/tasks/${id}${tailBytes !== undefined ? `?tail=${tailBytes}` : ""}`)).json() as Promise<TaskStatus>;
  }
  async killTask(name: string, id: string) { await this.call("DELETE", `${this.sandbox(name)}/tasks/${id}`); }
  async runningTasks(name: string) { return ((await (await this.call("GET", `${this.sandbox(name)}/tasks`)).json()) as { running: string[] }).running; }
  async readFile(name: string, file: string) {
    const response = await this.call("GET", `${this.sandbox(name)}/files?path=${encodeURIComponent(file)}`);
    return response.status === 404 ? null : Buffer.from(await response.arrayBuffer());
  }
  async writeFile(name: string, file: string, data: Buffer | string) { await this.call("PUT", `${this.sandbox(name)}/files?path=${encodeURIComponent(file)}`, undefined, data); }
  async keep(name: string, file: KeptFile, data: Buffer) { await this.call("PUT", `/keep/${encodeURIComponent(name)}/${file}`, undefined, data); }
  async kept(name: string, file: KeptFile) {
    const response = await this.call("GET", `/keep/${encodeURIComponent(name)}/${file}`);
    return response.status === 404 ? null : Buffer.from(await response.arrayBuffer());
  }
  async endRelayJob(name: string) { await this.call("DELETE", `/relay/jobs/${name}`); }
  async relayWaited(name: string) { return ((await (await this.call("GET", `/relay/jobs/${name}`)).json()) as { waitedMs: number }).waitedMs; }
  async lateGrants(): Promise<{ id: string; job: string; path: string }[]> {
    return ((await (await this.call("GET", "/relay/late-grants")).json()) as { grants: { id: string; job: string; path: string }[] }).grants;
  }
  async consumeGrant(id: string) { await this.call("POST", `/relay/late-grants/${encodeURIComponent(id)}/consumed`); }
  /** Cloud Codex's ChatGPT login, held by the Worker (docs/engines.md). */
  async codexLogin() { return (await (await this.call("GET", "/codex/login")).json()) as CodexLoginStatus; }
  async storeCodexLogin(authJson: unknown) { return (await (await this.call("PUT", "/codex/login", authJson)).json()) as CodexLoginStatus; }
  async renewCodexLogin() { return (await (await this.call("POST", "/codex/login/renew")).json()) as CodexLoginStatus; }
  /** The Macs connected to the relay. */
  async relayAgents() { return ((await (await this.call("GET", "/relay/agents")).json()) as { agents: { id: string; caps: string[]; slots: number; busy: number }[] }).agents; }
}

export interface CodexLoginStatus { signedIn: boolean; apiKey?: boolean; accountId?: string; plan?: string; expiresAt?: string; lastRefresh?: string; lastError?: string }

export interface RemoteRunOptions {
  cwd: string;
  env?: Record<string, string>;
  input?: string;
  timeoutMs?: number;
  /** How much of each stream to keep (RunOptions.maxBytes). */
  maxBytes?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * The job's relay wait so far (SandboxApi.relayWaited). What it grows by during the run is left out of the timeout,
   * up to one timeout's worth, as a Mac build leaves out device waits (builder.ts PauseClock).
   */
  waited?: () => Promise<number>;
}

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
/** Polls that may fail in a row (network blips) before a run counts as unreachable. */
const MAX_POLL_FAILURES = 12;
/** Waits before retrying a throttled clone or checkout in place: 30 s, then 2 min. */
const GITHUB_RETRY_MS = [30_000, 120_000];

/** Runs one command in a sandbox and waits for it, like proc.run. A timeout kills it (and its children). */
export async function runRemote(api: SandboxApi, name: string, argv: string[], options: RemoteRunOptions): Promise<RunResult> {
  const sleep = options.sleep ?? wait;
  const waitedNow = async () => options.waited ? await options.waited().catch(() => null) : null;
  const waitedAtStart = options.timeoutMs ? await waitedNow() : null;
  const { id } = await api.startTask(name, { argv, cwd: options.cwd, env: options.env ?? {}, stdin: options.input ?? "" });
  const started = Date.now();
  let deadline = options.timeoutMs ? started + options.timeoutMs : Infinity;
  let pausedMs = 0;
  let failures = 0;
  for (;;) {
    await sleep(options.pollMs ?? 5_000);
    if (Date.now() > deadline && waitedAtStart !== null) {
      // Waiting on the Mac relay doesn't count: move the deadline by what the job's relay tasks waited meanwhile.
      const now = await waitedNow();
      if (now !== null) {
        pausedMs = Math.min(options.timeoutMs!, Math.max(0, now - waitedAtStart));
        deadline = started + options.timeoutMs! + pausedMs;
      }
    }
    if (Date.now() > deadline) {
      await api.killTask(name, id).catch(() => undefined);
      const last = await api.readTask(name, id, options.maxBytes).catch(() => null);
      const output = last && last.state !== "running" ? last : { stdout: "", stderr: "" };
      return { code: null, stdout: output.stdout, stderr: output.stderr, timedOut: true, ...(pausedMs ? { pausedMs } : {}) };
    }
    let status: TaskStatus;
    try {
      status = await api.readTask(name, id, options.maxBytes);
      failures = 0;
    } catch (error) {
      if (!(error instanceof TransientError) || ++failures >= MAX_POLL_FAILURES) throw error;
      continue;
    }
    if (status.state === "running") continue;
    if (status.state === "exited") return { code: status.exitCode, stdout: status.stdout, stderr: status.stderr, timedOut: false };
    // The Container stopped under the command (a Cloudflare restart or eviction): worth another try later.
    throw new TransientError(`the build sandbox lost the command \`${argv[0]}\`: ${tail(status.stderr || status.stdout, 500) || "no output"}`);
  }
}

/** Sandbox workspaces sit at /workspace/<name>; the name in the path routes builder and check commands. */
export const WORKSPACE_ROOT = "/workspace/";

export function sandboxFor(cwd: string): string {
  if (!cwd.startsWith(WORKSPACE_ROOT)) throw new Error(`${cwd} isn't a cloud build workspace`);
  return cwd.slice(WORKSPACE_ROOT.length).split("/")[0];
}

/** A sandbox name per job branch: readable, unique per repository and branch, within Cloudflare's 63 characters. */
export function sandboxName(owner: string, repo: string, branch: string): string {
  const hash = createHash("sha256").update(`${owner}/${repo}:${branch}`.toLowerCase()).digest("hex").slice(0, 10);
  const readable = `${repo}-${branch}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50).replace(/-+$/, "");
  return `${readable || "job"}-${hash}`;
}

/**
 * Claude Code in a sandbox, for ClaudeCodeBuilder. Only `cwd`, the prompt (stdin) and the timeout cross over:
 * `options.env` is the runner's own environment, Claude token included, and the Container has its own.
 */
export function remoteExec(api: SandboxApi, sleep?: (ms: number) => Promise<void>): ExecFn {
  return (command: string, args: string[], options: RunOptions) => {
    const name = sandboxFor(options.cwd);
    const waited = api.relayWaited ? () => api.relayWaited!(name) : undefined;
    return runRemote(api, name, [command, ...args], { cwd: options.cwd, input: options.input, timeoutMs: options.timeoutMs, maxBytes: options.maxBytes, sleep, waited });
  };
}

/** A builder session's Claude Code transcript in its Container (HOME is /root there, sandbox/src/index.ts). */
export function remoteTranscript(api: SandboxApi): (cwd: string, sessionId: string) => Promise<string | null> {
  return async (cwd, sessionId) => (await api.readFile(sandboxFor(cwd), transcriptPath("/root", cwd, sessionId)))?.toString("utf8") ?? null;
}

/** Where the sandbox image keeps the relay's MCP server (sandbox/Dockerfile). */
const RELAY_MCP = "/usr/local/lib/isobot/relay-mcp.mjs";

/**
 * ClaudeCodeBuilder's sessionTools for cloud builds: repositories with `macRelay` get the relay's `shell` and
 * `device` tools (sandbox/relay/mcp.mjs), configured per session in the Container. `relayUrl` is the sandbox
 * Worker itself: the Container's requests to it are answered by the Worker's outbound handler, which knows the job.
 */
export interface RelayPolicy { macRelay?: boolean; ownerGrants?: boolean; platforms: Platform[] }

/** The relay script's config for a workspace, written into its Container; null when the repo doesn't use the relay. */
async function relayConfig(api: SandboxApi, relayUrl: string, policyOf: (repo: string) => RelayPolicy, cwd: string): Promise<{ file: string; policy: RelayPolicy } | null> {
  const name = sandboxFor(cwd);
  const { repo } = await api.status(name);
  if (!repo) return null;
  const policy = policyOf(repo);
  if (!policy.macRelay && !policy.ownerGrants) return null;
  const file = `/isobot/mcp/${name}/relay.json`;
  await api.writeFile(name, file, JSON.stringify({
    cwd, relayUrl, baseFile: baseFile(name), devices: policy.macRelay ? policy.platforms : [], mac: Boolean(policy.macRelay), grants: Boolean(policy.ownerGrants),
  }));
  return { file, policy };
}

/** What a builder is told about `request_files` (sandbox/relay/mcp.mjs). */
export const GRANT_RULES = [
  "",
  "Files on the owner's Mac:",
  "- `mcp__isobot__request_files` asks the owner for a read-only copy of a path on their Mac (a design file, a sibling project, a dataset the issue names). Use it only when the task can't be done without it, and ask for the smallest path. It waits for the owner's answer; if refused or unanswered, carry on without it and say so.",
  "- An approved copy lands in `_granted/<id>/`, which git ignores. Don't commit it or paste secrets from it.",
].join("\n");

export function relayTools(api: SandboxApi, relayUrl: string, policyOf: (repo: string) => RelayPolicy) {
  return async (cwd: string): Promise<{ server: McpServer; rules: string } | null> => {
    const relay = await relayConfig(api, relayUrl, policyOf, cwd);
    if (!relay) return null;
    const rules = [relay.policy.macRelay ? relayToolRules(relay.policy.platforms) : "", relay.policy.ownerGrants ? GRANT_RULES : ""].filter(Boolean).join("\n");
    return { server: { command: "node", args: [RELAY_MCP, relay.file] }, rules };
  };
}

/**
 * A cloud build's runner checks: in the job's sandbox, or for `checksOn: "mac"` repositories on a Mac through the
 * relay. Either way the command runs in the Container's view of the workspace: the relay script there sends a
 * snapshot to the Mac and reports back, so nothing about the check depends on where the runner is.
 */
export function relayChecks(api: SandboxApi, relayUrl: string, policyOf: (repo: string) => RelayPolicy, sleep?: (ms: number) => Promise<void>) {
  return async (cwd: string, commands: string[], options: { timeoutMs?: number; env?: Record<string, string>; checksOn?: "sandbox" | "mac"; platforms?: Platform[] } = {}): Promise<CheckReport> => {
    // The job's policy decides (a content job's site checks stay in the sandbox on an app repository).
    const relay = options.checksOn === "mac" ? await relayConfig(api, relayUrl, policyOf, cwd) : null;
    if (relay && !relay.policy.macRelay) return remoteChecks(api, cwd, commands, { timeoutMs: options.timeoutMs, env: options.env, sleep });
    if (!relay) return remoteChecks(api, cwd, commands, { timeoutMs: options.timeoutMs, env: options.env, sleep });
    const timeoutMs = options.timeoutMs ?? 45 * 60_000;
    const results: CheckReport["results"] = [];
    for (const command of commands) {
      // The relay can queue a check for a Mac for up to 30 minutes before it runs.
      // Devices the runner knows the checks need, whatever the command line says (DeviceSpec `checks`).
      const platforms = (options.platforms ?? []).filter(p => relay.policy.platforms.includes(p));
      const argv = ["node", RELAY_MCP, "check", relay.file, command, String(timeoutMs), ...(platforms.length ? [platforms.join(",")] : [])];
      const run = await runRemote(api, sandboxFor(cwd), argv, { cwd, timeoutMs: timeoutMs + 40 * 60_000, sleep });
      const reply = parseRelayCheck(run.stdout);
      const ok = Boolean(reply) && reply!.exitCode === 0 && !reply!.timedOut && !reply!.error;
      const output = reply
        ? tail([...(reply.notes ?? []), reply.error ? `relay: ${reply.error}` : "", reply.output].filter(Boolean).join("\n").trim(), 6000)
        : tail(`the relay check didn't report: ${run.stderr || run.stdout}`.trim(), 6000);
      results.push({ command, ok, output: reply?.timedOut ? `Timed out.\n${output}` : output });
      if (!ok) break;
    }
    return { configured: commands.length > 0, passed: results.every(r => r.ok), results };
  };
}

/** The relay script's last stdout line: { exitCode, timedOut, output, notes?, error? }. */
export function parseRelayCheck(stdout: string): { exitCode: number | null; timedOut: boolean; output: string; notes?: string[]; error?: string } | null {
  const line = stdout.trim().split("\n").reverse().find(l => l.startsWith("{"));
  if (!line) return null;
  try { return JSON.parse(line); } catch { return null; }
}

/** The repository's checks, run in the job's sandbox. Same report as checks.ts runChecks. */
export async function remoteChecks(api: SandboxApi, cwd: string, commands: string[], options: { timeoutMs?: number; env?: Record<string, string>; sleep?: (ms: number) => Promise<void> } = {}): Promise<CheckReport> {
  const results: CheckReport["results"] = [];
  for (const command of commands) {
    const result = await runRemote(api, sandboxFor(cwd), ["/bin/sh", "-c", command], { cwd, env: options.env, timeoutMs: options.timeoutMs ?? 45 * 60_000, sleep: options.sleep });
    const ok = result.code === 0 && !result.timedOut;
    const output = tail(`${result.stdout}\n${result.stderr}`.trim(), 6000);
    results.push({ command, ok, output: result.timedOut ? `Timed out.\n${output}` : output });
    if (!ok) break;
  }
  return { configured: commands.length > 0, passed: results.every(r => r.ok), results };
}

/** What CloudRepo needs of the runner's local clone (git.ts Repo). */
export interface LocalClone {
  readonly owner: string;
  readonly repo: string;
  /** Where the sandbox clones from: GitHub (tests use a local bare repository). */
  readonly remote: string;
  sync(defaultBranch: string): Promise<string>;
  bundle(sha: string, ref: string, defaultBranch: string): Promise<Buffer | null>;
  fetchBundle(file: string, ref: string, branch: string): Promise<string>;
  /** Clones if this disk has no clone yet, and fetches `sha` if the clone lacks it. */
  ensureCommit(sha: string): Promise<void>;
  hasCommit(sha: string): Promise<boolean>;
  ahead(baseSha: string, sha: string): Promise<number>;
  diffStat(baseSha: string, sha: string): Promise<DiffStat>;
  diff(baseSha: string, sha: string): Promise<string>;
  show?(sha: string, file: string): Promise<string | null>;
  push(sha: string, branch: string): Promise<void>;
  checkoutAt(sha: string, name: string): Promise<string>;
  removeWorkspace(name: string): Promise<void>;
  purge(number: number): Promise<string[]>;
  fetchBranch(branch: string): Promise<string>;
  mergeBase(a: string, b: string): Promise<string>;
  publishMedia(prefix: string, files: { file: string; name: string }[], message: string): Promise<Record<string, string>>;
}

/** Where a sandbox keeps the commit its workspace started from: what its bundles may assume the runner has. */
const baseFile = (name: string) => `/isobot/base/${name}`;
const CAPTURE_REF = "refs/isobot/capture";
const KEEP_REF = "refs/isobot/keep";
/** Claude Code's home in the sandbox image (HOME=/root, sandbox/src/index.ts): sessions are in its projects/. */
const CLAUDE_HOME = "/root/.claude";
const SESSIONS_TGZ = "/isobot/sessions.tgz";
const UPLOAD_REF = "refs/isobot/upload";
const BUNDLE_IN = "/isobot/in.bundle";
const BUNDLE_OUT = "/isobot/out.bundle";
/** Never run repository hooks or fsmonitor commands. */
const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

/**
 * A build workspace in a cloud sandbox, behind the pipeline's RepoOps. The workspace (and Claude Code's
 * session) live in the Container; commits come back to the runner's bare clone as bundles. Everything
 * the gates read (ahead, diffs) and every push happens locally, on exactly the commit that came back.
 */
export class CloudRepo implements RepoOps {
  private defaultBranch = "main";

  constructor(private local: LocalClone, private api: SandboxApi, private sleep?: (ms: number) => Promise<void>) {}

  private name(branch: string): string { return sandboxName(this.local.owner, this.local.repo, branch); }

  private async git(name: string, args: string[], cwd: string, allowFailure = false): Promise<RunResult> {
    const result = await runRemote(this.api, name, ["git", ...SAFE, ...args], { cwd, timeoutMs: 20 * 60_000, sleep: this.sleep });
    if (!allowFailure && (result.code !== 0 || result.timedOut)) {
      throw new Error(`git ${args[0]} failed in the build sandbox: ${tail((result.stderr || result.stdout).trim(), 1500)}`);
    }
    return result;
  }

  /**
   * A git probe of a workspace that may not exist (a clone that failed, a Container that restarted): run from `/`
   * with `-C`, so a missing folder is a failed command. As the task's cwd, the Container couldn't even start it
   * (a 500, which reads as temporary) and every retry of the job would stop there.
   */
  private gitAt(name: string, dir: string, args: string[]): Promise<RunResult> {
    return this.git(name, ["-C", dir, ...args], "/", true);
  }

  /**
   * git that reads from GitHub (clone, and a partial clone's checkout fetching blobs). GitHub throttles
   * the shared Cloudflare egress now and then; a short wait usually clears it, so retry here before the
   * job is requeued (isTransient classifies what's left).
   */
  private async gitFromGitHub(name: string, args: string[], cwd: string, before?: () => Promise<unknown>): Promise<RunResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        await before?.();
        return await this.git(name, args, cwd);
      } catch (error) {
        if (attempt >= GITHUB_RETRY_MS.length || !isTransient(error)) throw error;
        console.warn(`[cloud] ${name}: git ${args[0]} failed (${(error as Error).message.slice(-120)}); retrying in ${GITHUB_RETRY_MS[attempt] / 1000}s`);
        await (this.sleep ?? wait)(GITHUB_RETRY_MS[attempt]);
      }
    }
  }

  async sync(defaultBranch: string): Promise<string> {
    this.defaultBranch = defaultBranch;
    return this.local.sync(defaultBranch);
  }

  workspacePath(branch: string): string {
    return `${WORKSPACE_ROOT}${this.name(branch)}`;
  }

  /** Private evidence for the builder (evidence.ts), in the sandbox's workspace under `.git`: never committed. */
  async putEvidence(dir: string, files: { name: string; data: Buffer }[]): Promise<void> {
    const name = sandboxFor(dir);
    for (const file of files) await this.api.writeFile(name, `${dir}/.git/isobot-evidence/${path.basename(file.name)}`, file.data);
  }

  /**
   * The builder's PR description (prDescription.ts), from the sandbox. The Container holds no runner secrets, so a
   * link there can only point at the sandbox's own files.
   */
  async prDescription(dir: string): Promise<string | null> {
    const data = await this.api.readFile(sandboxFor(dir), `${dir}/${PR_DESCRIPTION_FILE}`);
    return cleanPrDescription(data?.toString("utf8"));
  }

  async putPrDescription(dir: string, text: string): Promise<void> {
    await this.api.writeFile(sandboxFor(dir), `${dir}/${PR_DESCRIPTION_FILE}`, text);
  }

  /**
   * A clone at `baseSha` on `branch` in the job's sandbox. A sandbox that is still up with its workspace
   * already at that commit (a runner restart mid-build) is kept as it is, with its installed dependencies.
   * Its base file is written again either way: a restart during the first setup can leave the clone and checkout
   * finishing in the sandbox after the runner that would have written it is gone, and capture() needs it.
   */
  async createWorkspace(branch: string, baseSha: string): Promise<string> {
    const name = this.name(branch);
    const dir = this.workspacePath(branch);
    const { running } = await this.api.start(name, `${this.local.owner}/${this.local.repo}`);
    if (running) {
      const head = await this.gitAt(name, dir, ["rev-parse", "HEAD"]);
      if (head.code === 0 && head.stdout.trim() === baseSha) {
        await this.api.writeFile(name, baseFile(name), baseSha);
        return dir;
      }
    } else {
      // A new Container: bring back the job's Claude Code sessions, so a revision resumes its builder (vox.md#394).
      await this.restoreSessions(name);
    }
    const clean = () => runRemote(this.api, name, ["rm", "-rf", dir], { cwd: "/", sleep: this.sleep });
    try {
      await this.gitFromGitHub(name, ["clone", "--quiet", "--filter=blob:none", "--no-checkout", this.local.remote, dir], "/", clean);
    } catch (error) {
      // Nothing worth keeping: the next attempt starts a fresh Container rather than one with a half-made workspace.
      await this.api.destroy(name).catch(() => undefined);
      throw error;
    }
    if ((await this.git(name, ["cat-file", "-e", `${baseSha}^{commit}`], dir, true)).code !== 0) {
      // Not on GitHub (a commit the runner kept after a restart): send it over.
      await this.git(name, ["fetch", "--quiet", "origin", baseSha], dir, true);
      if ((await this.git(name, ["cat-file", "-e", `${baseSha}^{commit}`], dir, true)).code !== 0) {
        const bundle = await this.local.bundle(baseSha, UPLOAD_REF, this.defaultBranch);
        if (!bundle) throw new Error(`the build sandbox can't get ${baseSha.slice(0, 12)}`);
        await this.api.writeFile(name, BUNDLE_IN, bundle);
        await this.git(name, ["fetch", "--quiet", BUNDLE_IN, `+${UPLOAD_REF}:${UPLOAD_REF}`], dir);
      }
    }
    await this.gitFromGitHub(name, ["checkout", "--quiet", "-B", branch, baseSha], dir);
    await this.api.writeFile(name, baseFile(name), baseSha);
    return dir;
  }

  /**
   * Keeps the sandbox's Claude Code sessions beyond it (api.keep). Best effort: without them a revision starts a
   * fresh session with the job's history brief, as before.
   */
  private async keepSessions(name: string): Promise<void> {
    if (!this.api.keep) return;
    try {
      const options = { cwd: "/", timeoutMs: 5 * 60_000, sleep: this.sleep };
      if ((await runRemote(this.api, name, ["test", "-d", `${CLAUDE_HOME}/projects`], options)).code !== 0) return;
      const packed = await runRemote(this.api, name, ["tar", "-czf", SESSIONS_TGZ, "-C", CLAUDE_HOME, "projects"], options);
      if (packed.code !== 0 || packed.timedOut) throw new Error(tail((packed.stderr || packed.stdout).trim(), 300) || `exit ${packed.code}`);
      const data = await this.api.readFile(name, SESSIONS_TGZ);
      if (data) await this.api.keep(name, "sessions.tgz", data);
    } catch (error) {
      console.warn(`[cloud] ${name}: couldn't keep its Claude Code sessions: ${(error as Error).message.slice(0, 300)}`);
    }
  }

  private async restoreSessions(name: string): Promise<void> {
    if (!this.api.kept) return;
    try {
      const data = await this.api.kept(name, "sessions.tgz");
      if (!data) return;
      await this.api.writeFile(name, SESSIONS_TGZ, data);
      const options = { cwd: "/", timeoutMs: 5 * 60_000, sleep: this.sleep };
      await runRemote(this.api, name, ["mkdir", "-p", CLAUDE_HOME], options);
      const unpacked = await runRemote(this.api, name, ["tar", "-xzf", SESSIONS_TGZ, "-C", CLAUDE_HOME], options);
      if (unpacked.code !== 0 || unpacked.timedOut) throw new Error(tail((unpacked.stderr || unpacked.stdout).trim(), 300) || `exit ${unpacked.code}`);
    } catch (error) {
      console.warn(`[cloud] ${name}: couldn't bring back its Claude Code sessions: ${(error as Error).message.slice(0, 300)}`);
    }
  }

  /** Keeps the job's newest work beyond the runner's disk (api.keep), as a bundle on top of the default branch. */
  private async keepCommit(name: string, sha: string): Promise<void> {
    if (!this.api.keep) return;
    try {
      const bundle = await this.local.bundle(sha, KEEP_REF, this.defaultBranch);
      if (bundle) await this.api.keep(name, "commit.bundle", bundle);
    } catch (error) {
      console.warn(`[cloud] ${name}: couldn't keep ${sha.slice(0, 12)}: ${(error as Error).message.slice(0, 300)}`);
    }
  }

  /**
   * Whether the runner's clone has `sha`: from GitHub, or from the work keepCommit kept for the branch when a deploy
   * replaced the disk the commit was on (health-md#781, vox.md#406).
   */
  async hasCommit(sha: string, branch: string): Promise<boolean> {
    if (await this.local.hasCommit(sha)) return true;
    const bundle = await this.api.kept?.(this.name(branch), "commit.bundle");
    if (!bundle) return false;
    const folder = mkdtempSync(path.join(tmpdir(), "isobot-kept-"));
    try {
      const file = path.join(folder, "kept.bundle");
      writeFileSync(file, bundle);
      await this.local.fetchBundle(file, KEEP_REF, branch);
    } catch (error) {
      console.warn(`[cloud] ${this.name(branch)}: the kept work didn't come back: ${(error as Error).message.slice(0, 300)}`);
      return false;
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
    return this.local.hasCommit(sha);
  }

  async hasWorkspace(branch: string): Promise<boolean> {
    const name = this.name(branch);
    if (!(await this.api.status(name)).running) return false;
    return (await this.gitAt(name, this.workspacePath(branch), ["rev-parse", "--git-dir"])).code === 0;
  }

  /** A runner restart leaves the sandbox's commands running; stop them before taking the work over. */
  async interrupt(branch: string): Promise<void> {
    const name = this.name(branch);
    if (!(await this.api.status(name)).running) return;
    for (const id of await this.api.runningTasks(name)) await this.api.killTask(name, id);
  }

  async removeWorkspace(name: string): Promise<void> {
    // Release checkouts stay local (release commands run on the runner).
    if (name.startsWith("release__")) return this.local.removeWorkspace(name);
    if ((await this.api.status(this.name(name)).catch(() => ({ running: false }))).running) await this.keepSessions(this.name(name));
    await this.api.destroy(this.name(name));
    await this.api.endRelayJob?.(this.name(name)).catch(error => console.warn(`[relay] ending ${this.name(name)} failed: ${(error as Error).message}`));
  }

  async mergeMain(dir: string, sha: string): Promise<string[]> {
    const name = sandboxFor(dir);
    if ((await this.git(name, ["cat-file", "-e", `${sha}^{commit}`], dir, true)).code !== 0) {
      await this.gitFromGitHub(name, ["fetch", "--quiet", "origin", sha], dir);
    }
    const merged = await this.git(name, ["merge", "--quiet", "--no-edit", "--no-verify", "-m", "Merge main", sha], dir, true);
    if (merged.code === 0 && !merged.timedOut) return [];
    const conflicts = (await this.git(name, ["diff", "--name-only", "--diff-filter=U"], dir)).stdout.split("\n").filter(Boolean);
    if (!conflicts.length) throw new Error(`git merge failed in the build sandbox: ${tail((merged.stderr || merged.stdout).trim(), 1500)}`);
    return conflicts;
  }

  async commitPending(dir: string, message: string): Promise<void> {
    const name = sandboxFor(dir);
    const status = await this.git(name, ["status", "--porcelain"], dir);
    if (!status.stdout.trim()) return;
    await this.git(name, ["add", "-A"], dir);
    await this.git(name, ["commit", "--quiet", "--no-verify", "-m", message], dir);
  }

  /** Files the runner made (evidenceRun.ts), into the sandbox's workspace. */
  async putFiles(dir: string, files: { path: string; data: Buffer }[]): Promise<void> {
    for (const file of files) await this.api.writeFile(sandboxFor(dir), `${dir}/${file.path}`, file.data);
  }

  async discard(dir: string, sha: string): Promise<void> {
    const name = sandboxFor(dir);
    await this.git(name, ["reset", "--hard", "--quiet", sha], dir);
    await this.git(name, ["clean", "-fdq"], dir);
  }

  /** Where the workspace's work left the default branch: a commit GitHub has. */
  private async forkPoint(name: string, dir: string): Promise<string | null> {
    for (const main of ["refs/remotes/origin/HEAD", "refs/remotes/origin/main"]) {
      const fork = await this.git(name, ["merge-base", "HEAD", main], dir, true);
      if (fork.code === 0 && fork.stdout.trim()) return fork.stdout.trim();
    }
    return null;
  }

  /** Brings the workspace's HEAD into the runner's bare clone, as a bundle on top of the commit it started from. */
  async capture(dir: string, branch: string): Promise<string> {
    const name = sandboxFor(dir);
    const base = (await this.api.readFile(name, baseFile(name)))?.toString("utf8").trim();
    if (!base) throw new Error("the build sandbox lost track of where its workspace started");
    // After a restart on a fresh disk (the control Container) the runner has no clone yet, or one without the
    // commit the workspace started from (a PR head): get it first, or the bundle has nothing to land on.
    // A job that resumed from kept, never pushed work started from a commit GitHub can't give back: the bundle then
    // starts where the work left the default branch, and brings those commits along.
    const from = await this.local.hasCommit(base) ? base : await this.forkPoint(name, dir) ?? base;
    if (from !== base) await this.local.ensureCommit(from);
    // Every builder round ends in a capture: its sessions are kept now, in case the Container doesn't last.
    await this.keepSessions(name);
    const head = (await this.git(name, ["rev-parse", "HEAD"], dir)).stdout.trim();
    // Nothing new (or history rewound to an ancestor): the runner already has that commit.
    if ((await this.git(name, ["merge-base", "--is-ancestor", head, from], dir, true)).code === 0) return head;
    await this.git(name, ["update-ref", CAPTURE_REF, head], dir);
    await this.git(name, ["bundle", "create", "--quiet", BUNDLE_OUT, CAPTURE_REF, "--not", from], dir);
    const bundle = await this.api.readFile(name, BUNDLE_OUT);
    if (!bundle) throw new Error("the build sandbox's bundle went missing");
    const folder = mkdtempSync(path.join(tmpdir(), "isobot-capture-"));
    try {
      const file = path.join(folder, "capture.bundle");
      writeFileSync(file, bundle);
      const sha = await this.local.fetchBundle(file, CAPTURE_REF, branch);
      await this.keepCommit(name, sha);
      return sha;
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  ahead(baseSha: string, sha: string) { return this.local.ahead(baseSha, sha); }
  diffStat(baseSha: string, sha: string) { return this.local.diffStat(baseSha, sha); }
  diff(baseSha: string, sha: string) { return this.local.diff(baseSha, sha); }
  show(sha: string, file: string) { return this.local.show ? this.local.show(sha, file) : Promise.resolve(null); }
  push(sha: string, branch: string) { return this.local.push(sha, branch); }
  checkoutAt(sha: string, name: string) { return this.local.checkoutAt(sha, name); }
  purge(number: number) { return this.local.purge(number); }
  fetchBranch(branch: string) { return this.local.fetchBranch(branch); }
  mergeBase(a: string, b: string) { return this.local.mergeBase(a, b); }
  publishMedia(prefix: string, files: { file: string; name: string }[], message: string) { return this.local.publishMedia(prefix, files, message); }
}
