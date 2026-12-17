import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { impliedPlatforms } from "./deviceSocket.js";
import { BUILDER_WAIT_MS, type DeviceLease, type DeviceSpec, type Devices, type Platform } from "./devices.js";
import { tail, type RunResult } from "./proc.js";

/**
 * The Mac end of the relay (sandbox/src/relay.ts): a cloud builder's `shell` and `device` calls that need Xcode,
 * a simulator or an emulator run here. The runner keeps one outbound WebSocket to the hub, so the Mac opens no
 * ports. Each call brings a snapshot of the sandbox's workspace as a git bundle; it lands in the repository's
 * bare clone and a checkout per job (kept between calls, so builds are incremental), and the command runs under
 * the same check sandbox a local build's shell tool uses, with the job's own devices. See docs/cloud-builds.md.
 *
 * Message shapes mirror sandbox/src/relayCore.ts.
 */

export interface RelayTask {
  id: string;
  job: string;
  repo: string;
  input:
    | { kind: "shell"; command: string; head: string; base: string; timeoutMs?: number; platforms?: Platform[] }
    | { kind: "device"; platform: Platform };
}

export interface RelayResult {
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  notes?: string[];
  error?: string;
  /** Time spent on the checkout and on waiting for and booting devices (the hub adds it to the job's wait). */
  setupMs?: number;
}

/** What the agent needs of git.ts Repo. */
export interface RelayRepo {
  sync(defaultBranch: string): Promise<string>;
  fetchCommit(sha: string): Promise<void>;
  fetchBundle(file: string, ref: string, branch: string): Promise<string>;
  hasWorkspace(name: string): boolean;
  createWorkspace(branch: string, sha: string): Promise<string>;
  updateWorkspace(name: string, branch: string): Promise<string>;
  removeWorkspace(name: string): Promise<void>;
}

export interface RelayAgentOptions {
  /** wss://…/relay/agent */
  url: string;
  token: string;
  /** This Mac's name (ISOBOT_RUNNER_ID). */
  id: string;
  /** Tasks at once. */
  slots: number;
  /**
   * What this Mac offers: xcode, ios, android. A function is asked again on every connect and every few minutes
   * (CAPS_RECHECK_MS): when the answer changes, the agent reconnects to advertise it, and logs `why`.
   */
  caps: string[] | (() => RelayCaps);
  /** The repository's relay settings, or null when it may not use this Mac. */
  repoFor(fullName: string): Promise<{ repo: RelayRepo; defaultBranch: string; devices?: DeviceSpec } | null>;
  /** A snapshot bundle from the hub. */
  download(job: string, head: string): Promise<Buffer>;
  devices?: Devices;
  /** Runs a command line in `cwd` under the check sandbox. */
  run(cwd: string, command: string, env: Record<string, string>, timeoutMs: number): Promise<RunResult>;
  /** Extra environment for commands (shims on PATH, as for local checks). */
  env?: Record<string, string>;
  log?: (line: string) => void;
  /** For tests. */
  socket?: (url: string, token: string) => RelaySocket;
  now?: () => number;
}

/** The WebSocket surface the agent uses (the global WebSocket in Node 22+). */
export interface RelaySocket {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: ((event: unknown) => void) | null;
}

/** This Mac's capabilities, and why any platform it could otherwise offer is left out. */
export interface RelayCaps { caps: string[]; why?: string }

/** The snapshot ref the sandbox bundles (sandbox/relay/mcp.mjs). */
const SNAPSHOT_REF = "refs/isobot/relay";
const OUTPUT_BYTES = 12_000;
const PING_MS = 30_000;
const RECONNECT_MS = [1_000, 5_000, 15_000, 60_000];
/** How often the agent checks whether what it offers changed (a template AVD deleted or restored). */
export const CAPS_RECHECK_MS = 5 * 60_000;
/** Jobs the hub hasn't ended after this long without a call are released here anyway. */
const IDLE_JOB_MS = 4 * 60 * 60_000;

interface JobState { repo: RelayRepo; fullName: string; lease?: DeviceLease; last: number }

/** Workspace and bundle branch for a job: refs/isobot/relay/<job> in the bare clone, work/…/relay__<job>. */
export const relayBranch = (job: string) => `relay/${job}`;

export class RelayAgent {
  private socket: RelaySocket | null = null;
  /** Task id → its job's name, while it runs. */
  private running = new Map<string, string>();
  private work = new Set<Promise<void>>();
  private jobs = new Map<string, JobState>();
  private stopped = false;
  private failures = 0;
  private timers: NodeJS.Timeout[] = [];
  private log: (line: string) => void;
  private now: () => number;
  /** What the open connection advertised (the hub routes by it). */
  private advertised: string[] = [];

  constructor(private o: RelayAgentOptions) {
    // Timestamped, so a job's waits, boots and commands can be timed from the runner log.
    this.log = o.log ?? (line => console.log(`[relay] ${new Date().toISOString()} ${line}`));
    this.now = o.now ?? Date.now;
  }

  start(): void {
    this.connect();
    this.timers.push(setInterval(() => { try { this.socket?.send("ping"); } catch { /* reconnects on close */ } }, PING_MS).unref());
    this.timers.push(setInterval(() => void this.releaseIdle(), 10 * 60_000).unref());
    this.timers.push(setInterval(() => this.recheckCaps(), CAPS_RECHECK_MS).unref());
  }

  /** What this Mac offers right now. A failing check offers the last known set rather than nothing. */
  private currentCaps(): RelayCaps {
    if (Array.isArray(this.o.caps)) return { caps: this.o.caps };
    try { return this.o.caps(); } catch (error) {
      this.log(`checking this Mac's capabilities failed: ${(error as Error).message}`);
      return { caps: this.advertised };
    }
  }

  /**
   * Reconnects when what this Mac offers changed since it connected, so the hub stops sending it work it can't do
   * (and sends it again once it can). Running tasks survive: the new connection's hello names them (exposed for tests).
   */
  recheckCaps(): boolean {
    if (!this.socket || this.stopped) return false;
    const now = this.currentCaps();
    if (now.caps.join(",") === this.advertised.join(",")) return false;
    const dropped = this.advertised.filter(c => !now.caps.includes(c));
    const added = now.caps.filter(c => !this.advertised.includes(c));
    this.log(`capabilities changed (${[...dropped.map(c => `-${c}`), ...added.map(c => `+${c}`)].join(" ")})${now.why ? `: ${now.why}` : ""}; reconnecting to advertise them`);
    this.socket.close();
    return true;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    this.socket?.close();
    await Promise.allSettled([...this.work]);
    for (const job of [...this.jobs.keys()]) await this.end(job);
  }

  private connect(): void {
    if (this.stopped) return;
    const url = new URL(this.o.url);
    url.searchParams.set("id", this.o.id);
    const { caps, why } = this.currentCaps();
    this.advertised = caps;
    if (why) this.log(why);
    url.searchParams.set("caps", caps.join(","));
    url.searchParams.set("slots", String(this.o.slots));
    const socket = this.o.socket
      ? this.o.socket(url.href, this.o.token)
      // Node's WebSocket (undici) takes headers in its options; the hub checks the token before upgrading.
      : new (WebSocket as unknown as new (url: string, options: object) => RelaySocket)(url.href, { headers: { authorization: `Bearer ${this.o.token}` } });
    this.socket = socket;
    socket.onopen = () => {
      this.failures = 0;
      this.log(`connected as ${this.o.id} (${caps.join(", ") || "no capabilities"}, ${this.o.slots} at once)`);
      socket.send(JSON.stringify({ t: "hello", running: [...this.running.keys()] }));
    };
    socket.onmessage = event => { if (typeof event.data === "string") this.receive(event.data); };
    socket.onerror = () => undefined;
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.stopped) return;
      const wait = RECONNECT_MS[Math.min(this.failures++, RECONNECT_MS.length - 1)];
      if (this.failures === 3) this.log(`can't reach the relay; retrying every ${RECONNECT_MS.at(-1)! / 1000}s`);
      setTimeout(() => this.connect(), wait).unref();
    };
  }

  /** Handles one hub message (exposed for tests). */
  receive(raw: string): void {
    if (raw === "pong") return;
    let message: { t?: string; task?: RelayTask; job?: string };
    try { message = JSON.parse(raw) as typeof message; } catch { return; }
    if (message.t === "end" && typeof message.job === "string") {
      void this.end(message.job);
    } else if (message.t === "task" && message.task && !this.running.has(message.task.id)) {
      const task = message.task;
      this.running.set(task.id, task.job);
      const work: Promise<void> = this.execute(task)
        .catch((error: Error): RelayResult => {
          // A device this Mac can't boot (a template AVD gone): stop offering it now rather than at the next check.
          this.recheckCaps();
          return { exitCode: null, timedOut: false, output: "", error: error.message.slice(0, 2000) };
        })
        .then(result => this.reply(task.id, result))
        .finally(() => { this.running.delete(task.id); this.work.delete(work); });
      this.work.add(work);
    }
  }

  /** Results are sent when a connection is up; a reconnect's hello tells the hub what is still running. */
  private reply(id: string, result: RelayResult): void {
    const send = (attempt: number) => {
      if (this.socket) {
        try { this.socket.send(JSON.stringify({ t: "done", id, result })); return; } catch { /* retry below */ }
      }
      if (attempt < 20 && !this.stopped) setTimeout(() => send(attempt + 1), 3_000).unref();
    };
    send(0);
  }

  /** Runs one task (exposed for tests). */
  async execute(task: RelayTask): Promise<RelayResult> {
    const config = await this.o.repoFor(task.repo);
    if (!config) return { exitCode: null, timedOut: false, output: "", error: `${task.repo} may not use the Mac relay on ${this.o.id}` };
    const job = this.job(task.job, task.repo, config.repo);
    if (task.input.kind === "device") {
      const lease = await this.lease(job, task.job, config.devices);
      if (!lease || !lease.platforms.includes(task.input.platform)) return { exitCode: null, timedOut: false, output: "", error: `this job has no ${task.input.platform} device` };
      const asked = this.now();
      const notes = await lease.ensure([task.input.platform], { maxWaitMs: BUILDER_WAIT_MS });
      return { exitCode: 0, timedOut: false, output: lease.describe(), notes, setupMs: this.now() - asked };
    }
    const { command, head, base } = task.input;
    const started = this.now();
    const dir = await this.checkout(job, task.job, config.defaultBranch, head, base);
    const asked = task.input.platforms?.length ? task.input.platforms : impliedPlatforms(command);
    // A command that names no device still runs under the job's lease once it has one, with its device ids:
    // a Gradle or xcodebuild build that comes before an install names no device.
    const lease = asked.length ? await this.lease(job, task.job, config.devices) : job.lease;
    const platforms = asked.filter(p => lease?.platforms.includes(p));
    const timeoutMs = task.input.timeoutMs ?? 20 * 60_000;
    const go = () => this.o.run(dir, command, { ...(this.o.env ?? {}), ...(lease?.env ?? {}) }, timeoutMs);
    const notes: string[] = [];
    if (lease && platforms.length) notes.push(...await lease.ensure(platforms, { maxWaitMs: BUILDER_WAIT_MS }));
    const ready = this.now();
    // Every device the job has up is held for the whole command, not only the ones it names: idle release would
    // otherwise shut an emulator down in the middle of the build that is about to install on it.
    const release = lease?.hold(lease.platforms);
    let result: RunResult;
    try { result = await go(); } finally { release?.(); }
    job.last = this.now();
    this.log(`${task.job}: task ${task.id} ${result.timedOut ? "timed out" : `exit ${result.code}`} after ${seconds(job.last - ready)}` +
      `${ready - started >= 1000 ? ` (+${seconds(ready - started)} for the checkout and devices)` : ""}: ${oneLine(command)}`);
    return { exitCode: result.code, timedOut: result.timedOut, output: tail(`${result.stdout}\n${result.stderr}`.trim(), OUTPUT_BYTES), notes, setupMs: ready - started };
  }

  private job(name: string, fullName: string, repo: RelayRepo): JobState {
    let job = this.jobs.get(name);
    if (!job || job.fullName !== fullName) {
      job = { repo, fullName, last: this.now() };
      this.jobs.set(name, job);
    }
    job.last = this.now();
    return job;
  }

  private async lease(job: JobState, name: string, spec: DeviceSpec | undefined): Promise<DeviceLease | undefined> {
    if (!spec || !this.o.devices) return undefined;
    job.lease ??= await this.o.devices.lease(`relay-${name}`, spec, { onEvent: message => this.log(`${name}: ${message}`) });
    return job.lease;
  }

  /** The job's checkout at the snapshot `head`. */
  private async checkout(job: JobState, name: string, defaultBranch: string, head: string, base: string): Promise<string> {
    const branch = relayBranch(name);
    const folder = mkdtempSync(path.join(tmpdir(), "isobot-relay-"));
    try {
      const file = path.join(folder, "snapshot.bundle");
      writeFileSync(file, await this.o.download(name, head));
      await job.repo.sync(defaultBranch);
      let sha: string;
      try {
        sha = await job.repo.fetchBundle(file, SNAPSHOT_REF, branch);
      } catch {
        // The bundle assumes `base`, which may be newer than this clone's default branch (`bundle verify
        // --quiet` says nothing about why it failed). Fetch it and try once more; a second failure is real.
        await job.repo.fetchCommit(base);
        sha = await job.repo.fetchBundle(file, SNAPSHOT_REF, branch);
      }
      if (sha !== head) throw new Error(`the snapshot bundle holds ${sha.slice(0, 12)}, not ${head.slice(0, 12)}`);
      return job.repo.hasWorkspace(branch) ? await job.repo.updateWorkspace(branch, branch) : await job.repo.createWorkspace(branch, head);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  /** The job is over: release its devices and remove its checkout. */
  async end(name: string): Promise<void> {
    const job = this.jobs.get(name);
    if (!job) return;
    this.jobs.delete(name);
    await job.lease?.release().catch(error => this.log(`${name}: releasing devices failed: ${(error as Error).message}`));
    await job.repo.removeWorkspace(relayBranch(name)).catch(error => this.log(`${name}: removing the checkout failed: ${(error as Error).message}`));
    this.log(`${name}: ended`);
  }

  private async releaseIdle(): Promise<void> {
    const busy = new Set(this.running.values());
    for (const [name, job] of [...this.jobs]) {
      if (busy.has(name)) continue;
      if (this.now() - job.last > IDLE_JOB_MS) await this.end(name);
    }
  }
}

const seconds = (ms: number) => `${Math.round(ms / 1000)}s`;
/** A command for a log line: one line, at most 160 characters. */
const oneLine = (command: string) => { const line = command.replace(/\s+/g, " ").trim(); return line.length > 160 ? `${line.slice(0, 159)}…` : line; };

/** The template AVD every Mac is set up with (docs/runner.md, "Test devices and the isobot shell"). */
export const DEFAULT_ANDROID_TEMPLATE = "isobot-api35";

/** The template AVDs the repositories that use the relay name, or the default when none names one. */
export function relayAndroidTemplates(policies: { macRelay?: boolean; devices?: DeviceSpec }[]): string[] {
  const named = policies.flatMap(p => p.macRelay && p.devices?.android?.avd ? [p.devices.android.avd] : []);
  return named.length ? [...new Set(named)] : [DEFAULT_ANDROID_TEMPLATE];
}

/**
 * This Mac's relay capabilities: Xcode always (the runner needs it), and each platform its device budget allows.
 * Android also needs every template AVD the relayed repositories name (`devices.android.avd`): a Mac without one
 * would fail every Android device test with "the template AVD … doesn't exist", so it doesn't offer android and the
 * hub sends that work to another Mac, or holds it until one can take it.
 */
export function relayCaps(devices: Devices | undefined, androidTemplates: string[] = []): RelayCaps {
  const caps = ["xcode"];
  let why: string | undefined;
  for (const platform of ["ios", "android"] as Platform[]) {
    if (!devices || !(devices.boots?.(platform) ?? true)) continue;
    if (platform === "android" && devices.hasAvd) {
      const missing = [...new Set(androidTemplates)].filter(name => !devices.hasAvd!(name));
      if (missing.length) {
        why = `not offering android: the template AVD${missing.length === 1 ? "" : "s"} ${missing.join(", ")} ${missing.length === 1 ? "doesn't" : "don't"} exist on this Mac (create ${missing.length === 1 ? "it" : "them"} with avdmanager; see docs/runner.md)`;
        continue;
      }
    }
    caps.push(platform);
  }
  return why ? { caps, why } : { caps };
}
