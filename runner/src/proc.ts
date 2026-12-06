import { execFileSync, spawn } from "node:child_process";

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface RunOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
  /** Time that doesn't count against `timeoutMs` (e.g. waiting for a device slot); the deadline moves out by it. */
  pauses?: PauseClock;
  /** Keep only the last N bytes of each stream (long builds produce megabytes of logs). */
  maxBytes?: number;
}

const children = new Set<number>();

/** Builds paused by the load governor (governor.ts): stopped process groups, and the time they've spent stopped. */
const stopped = { on: false, since: 0, total: 0 };
let backgrounded = false;

function stoppedMs(): number {
  return stopped.total + (stopped.on ? Date.now() - stopped.since : 0);
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); } catch { /* already exited */ }
}

/**
 * Pauses (SIGSTOP) or resumes (SIGCONT) every running child process group, and any started while paused. Time
 * paused doesn't count against their timeouts. Returns whether anything changed.
 */
export function pauseChildren(pause: boolean): boolean {
  if (pause === stopped.on) return false;
  if (pause) {
    stopped.on = true;
    stopped.since = Date.now();
    for (const pid of children) signalGroup(pid, "SIGSTOP");
  } else {
    stopped.total += Date.now() - stopped.since;
    stopped.on = false;
    for (const pid of children) signalGroup(pid, "SIGCONT");
  }
  return true;
}

export function childrenPaused(): boolean {
  return stopped.on;
}

/**
 * Runs every child process group at background priority (macOS: efficiency cores, low I/O) or normally again,
 * so builds give way to whoever is using the Mac. Children started later get the current setting.
 */
export function backgroundChildren(on: boolean, setPolicy = taskPolicy): void {
  if (on === backgrounded) return;
  backgrounded = on;
  for (const pid of children) setPolicy(pid, on);
}

function taskPolicy(pgid: number, on: boolean): void {
  let pids: number[] = [pgid];
  try {
    pids = execFileSync("pgrep", ["-g", String(pgid)], { encoding: "utf8", timeout: 5000 }).split("\n").map(Number).filter(n => n > 0);
  } catch { /* none left, or only the leader */ }
  for (const pid of pids) {
    try { execFileSync("taskpolicy", [on ? "-b" : "-B", "-p", String(pid)], { stdio: "ignore", timeout: 5000 }); } catch { /* exited */ }
  }
}

/**
 * Adds up time spent in pauses (overlapping ones count once), so a run's timeout can leave it out. At most
 * `capMs` is credited, so a run that keeps pausing still ends.
 */
export class PauseClock {
  private total = 0;
  private open = 0;
  private since = 0;

  constructor(private capMs = Infinity, private now: () => number = () => Date.now()) {}

  /** Starts a pause; the returned function ends it (calling it again does nothing). */
  start(): () => void {
    if (this.open++ === 0) this.since = this.now();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      if (--this.open === 0) this.total += this.now() - this.since;
    };
  }

  /** Paused time so far, including a pause still going, up to the cap. */
  pausedMs(): number {
    return Math.min(this.capMs, this.total + (this.open ? this.now() - this.since : 0));
  }

  /** Runs `fn` as a pause. */
  async during<T>(fn: () => Promise<T>): Promise<T> {
    const end = this.start();
    try { return await fn(); } finally { end(); }
  }
}

/** Kills every running child process group (used on shutdown so builds don't outlive the runner). */
export function killAllChildren(signal: NodeJS.Signals = "SIGTERM"): void {
  for (const pid of children) {
    try { process.kill(-pid, signal); } catch { /* already exited */ }
    // A paused group only acts on the signal once it runs again.
    if (stopped.on) signalGroup(pid, "SIGCONT");
  }
}

/** The running child process groups (their leaders' pids). */
export function childGroups(): number[] {
  return [...children];
}

export function runningChildren(): number {
  return children.size;
}

/** Runs a program without a shell. Never rejects on a non-zero exit; callers inspect `code`. */
export function run(command: string, args: string[], options: RunOptions): Promise<RunResult> {
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    if (child.pid) {
      children.add(child.pid);
      if (stopped.on) signalGroup(child.pid, "SIGSTOP");
      if (backgrounded) taskPolicy(child.pid, true);
    }
    const stoppedAtStart = stoppedMs();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const keep = (current: string, chunk: Buffer) => {
      const next = current + chunk.toString("utf8");
      return next.length > maxBytes ? next.slice(next.length - maxBytes) : next;
    };
    child.stdout.on("data", chunk => { stdout = keep(stdout, chunk); });
    child.stderr.on("data", chunk => { stderr = keep(stderr, chunk); });
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const expire = () => {
      // Paused time moves the deadline out; check again when the moved deadline comes.
      const left = started + options.timeoutMs! + (options.pauses?.pausedMs() ?? 0) + (stoppedMs() - stoppedAtStart) - Date.now();
      if (left > 1_000) { timer = setTimeout(expire, left); return; }
      // Paused by the governor: the deadline waits until it resumes.
      if (stopped.on) { timer = setTimeout(expire, 60_000); return; }
      timedOut = true;
      // Kill the whole process group: build tools spawn grandchildren.
      try { process.kill(-child.pid!, "SIGTERM"); } catch { child.kill("SIGTERM"); }
      setTimeout(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ } }, 10_000).unref();
    };
    if (options.timeoutMs) timer = setTimeout(expire, options.timeoutMs);
    child.on("error", error => { clearTimeout(timer); if (child.pid) children.delete(child.pid); reject(error); });
    child.on("close", code => { clearTimeout(timer); if (child.pid) children.delete(child.pid); resolve({ code, stdout, stderr, timedOut }); });
    child.stdin.on("error", () => { /* the child may exit before reading its input */ });
    child.stdin.end(options.input ?? "");
  });
}

/** Runs a shell command line, e.g. a configured check such as `make test`. */
export function sh(commandLine: string, options: RunOptions): Promise<RunResult> {
  return run("/bin/sh", ["-c", commandLine], options);
}

let gitIdentity: Record<string, string> = {};

/** Commit identity for builders, which don't see the global git config (it may hold credential helpers). */
export function setGitIdentity(name: string, email: string): void {
  gitIdentity = name && email
    ? { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email }
    : {};
}

const PASSTHROUGH = [
  "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TERM",
  "DEVELOPER_DIR", "JAVA_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT",
];

/**
 * Environment for builders and checks: enough to run toolchains, none of the
 * runner's credentials. ANTHROPIC_API_KEY is dropped so Claude Code always uses
 * the subscription login (it outranks the OAuth token in print mode).
 */
export function workerEnv(extra: Record<string, string | undefined> = {}, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of PASSTHROUGH) if (base[key]) env[key] = base[key];
  env.PATH = base.PATH ?? "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  env.CI = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  // No global/system git config: it can carry credential helpers (e.g. gh's) that would let a builder push.
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  Object.assign(env, gitIdentity);
  for (const [key, value] of Object.entries(extra)) if (value !== undefined) env[key] = value;
  return env;
}

/** Wrangler's credentials for the job review's own commands, from runner.env; none on a Mac that uses its login. */
export function jobReviewCloudflareEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  return {
    CLOUDFLARE_API_TOKEN: env.ISOBOT_JOB_REVIEW_CLOUDFLARE_API_TOKEN || undefined,
    CLOUDFLARE_ACCOUNT_ID: env.ISOBOT_JOB_REVIEW_CLOUDFLARE_ACCOUNT_ID || undefined,
  };
}

export function tail(text: string, bytes = 6000): string {
  return text.length > bytes ? `…${text.slice(text.length - bytes)}` : text;
}
