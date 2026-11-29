import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { run } from "./proc.js";

/**
 * isobot keeping itself current. The runner runs from a checkout of the isobot repository (the live checkout,
 * ~/dev/isobot). When that repository's main branch moves (an isobot PR the owner merged from chat or the board,
 * or anyone else's merge), this fast-forwards the live checkout, rebuilds the runner, deploys the Workers whose
 * code changed, and asks the loop to restart once nothing is running. launchd starts the new build. A change to
 * the runner's config alone is applied in place instead (reloadConfig), when it only touches sections the runner
 * reads afresh: no rebuild, no restart, and builds keep starting.
 *
 * It never touches a checkout that isn't clean and on the branch, and never rewrites history: anything but a
 * fast-forward is reported and left alone. A failed build leaves the old runner running.
 */
export interface SelfUpdateConfig {
  enabled?: boolean;
  /** Default "main". */
  branch?: string;
  /** How often to fetch. Default 5. */
  everyMinutes?: number;
  /**
   * Folder → command run in the live checkout when files under that folder changed, e.g.
   * {"board": "npm --prefix board run deploy"}. The runner itself (runner/) always rebuilds.
   */
  deploy?: Record<string, string>;
  /** Restart even with children still running (triage, chat turns) after this long. Default 30. Builds are always waited for. */
  maxWaitMinutes?: number;
}

export interface ExecResult { ok: boolean; output: string }
export type Exec = (command: string, args: string[], options: { cwd: string; timeoutMs: number }) => Promise<ExecResult>;

/**
 * Applies runner/config/isobot.json to the running runner. "applied": the running config now matches it;
 * "unchanged": nothing in it differs; "restart": it changes something only a restart applies; "invalid": it
 * doesn't load, and the running config stays as it was.
 */
export type ConfigReload = { status: "applied" | "unchanged" | "restart" } | { status: "invalid"; error: string };

export interface SelfUpdateOptions {
  /** The live checkout's root (the folder holding runner/). */
  root: string;
  config: SelfUpdateConfig;
  notify: (text: string) => Promise<unknown>;
  exec?: Exec;
  now?: () => number;
  /** Without it, a config change rebuilds and restarts like any other change under runner/. */
  reloadConfig?: () => ConfigReload;
}

export interface PendingRestart {
  sha: string;
  since: number;
  summary: string;
}

const BUILT_FILE = path.join("runner", "dist", ".built-sha");
/** The runner's config, read at runtime from the checkout (not compiled into dist/). */
const CONFIG_FILE = "runner/config/isobot.json";
/**
 * Folder → the commit each deploy folder was last deployed from. What changed is measured from there (and
 * dependencies and the runner build from BUILT_FILE), not from where the checkout was: a checkout someone pulled
 * by hand is already at the new commit, and measuring from it would find nothing to deploy.
 */
const DEPLOYED_FILE = path.join("runner", "dist", ".deployed.json");
const SH_TIMEOUT = 20 * 60_000;
const GIT_TIMEOUT = 2 * 60_000;

export const defaultExec: Exec = async (command, args, { cwd, timeoutMs }) => {
  // The owner's own environment, unlike builders: git needs its credentials and wrangler its login.
  const result = await run(command, args, { cwd, timeoutMs, maxBytes: 64 * 1024 });
  const output = `${result.stdout}\n${result.stderr}`.trim();
  return { ok: result.code === 0 && !result.timedOut, output: result.timedOut ? `timed out\n${output}` : output };
};

export class SelfUpdate {
  pending: PendingRestart | null = null;
  private lastFetch = -Infinity;
  private running = false;
  /** A target that failed, so it isn't retried every few minutes; the next merge tries again. */
  private failedSha: string | null = null;
  private warned: string | null = null;
  private exec: Exec;
  private now: () => number;

  constructor(private o: SelfUpdateOptions) {
    this.exec = o.exec ?? defaultExec;
    this.now = o.now ?? Date.now;
  }

  enabled(): boolean {
    return this.o.config.enabled !== false;
  }

  /** Fetches when due and applies a new main. Never throws; problems go to notify. */
  async tick(): Promise<void> {
    if (!this.enabled() || this.running || this.pending) return;
    if (this.now() - this.lastFetch < (this.o.config.everyMinutes ?? 5) * 60_000) return;
    this.lastFetch = this.now();
    this.running = true;
    try {
      await this.update();
    } catch (error) {
      await this.warn(`⚠️ isobot couldn't update itself: ${(error as Error).message.slice(0, 400)}`);
    } finally {
      this.running = false;
    }
  }

  /**
   * True once the update is built and it's safe to restart: no build running (they'd be interrupted), and no other
   * child process (a chat turn, triage) unless the wait has gone on longer than maxWaitMinutes.
   */
  readyToRestart(activeJobs: number, children: number): boolean {
    if (!this.pending || activeJobs > 0) return false;
    return children === 0 || this.now() - this.pending.since > (this.o.config.maxWaitMinutes ?? 30) * 60_000;
  }

  private async update(): Promise<void> {
    const branch = this.o.config.branch ?? "main";
    const head = await this.git(["rev-parse", "--abbrev-ref", "HEAD"]);
    if (head !== branch) return this.warn(`⚠️ isobot can't update itself: the live checkout is on \`${head}\`, not \`${branch}\`.`);
    if (await this.git(["status", "--porcelain", "--untracked-files=no"])) {
      return this.warn(`⚠️ isobot can't update itself: the live checkout (${this.o.root}) has uncommitted changes.`);
    }
    await this.git(["fetch", "--quiet", "origin", branch]);
    const before = await this.git(["rev-parse", "HEAD"]);
    const target = await this.git(["rev-parse", `origin/${branch}`]);
    const built = this.builtSha() ?? before;
    const deployed = this.deployedShas();
    // A folder never recorded counts as deployed with the runner's build (the state before this was kept).
    const deployBase = (folder: string) => deployed[folder] ?? built;
    const folders = Object.keys(this.o.config.deploy ?? {});
    if (target === before && built === before && folders.every(f => deployBase(f) === before)) return;
    if (target === this.failedSha) return;
    if (target !== before) {
      const ff = await this.exec("git", ["merge-base", "--is-ancestor", "HEAD", `origin/${branch}`], { cwd: this.o.root, timeoutMs: GIT_TIMEOUT });
      if (!ff.ok) return this.warn(`⚠️ isobot can't update itself: the live checkout has commits that aren't on origin/${branch}.`);
      await this.git(["merge", "--ff-only", "--quiet", `origin/${branch}`]);
    }
    this.warned = null;

    // Measured from the runner's build, not the checkout: a lockfile pulled by hand still needs its npm ci.
    const sinceBuilt = built === target ? [] : await this.changed(built, target).catch(() => ["runner/"]);
    const runnerFiles = sinceBuilt.filter(f => f.startsWith("runner/"));
    // A config-only change is applied in place when it can be; otherwise the runner rebuilds and restarts.
    let runnerChanged = runnerFiles.length > 0;
    let reloaded = false;
    if (runnerChanged && this.o.reloadConfig && runnerFiles.every(f => f === CONFIG_FILE)) {
      const reload = this.o.reloadConfig();
      if (reload.status === "invalid") {
        this.failedSha = target;
        await this.o.notify(`❌ isobot pulled ${target.slice(0, 10)} but its config doesn't load, so the runner keeps its current config: ${reload.error.slice(0, 400)}`);
        return;
      }
      if (reload.status !== "restart") {
        runnerChanged = false;
        reloaded = reload.status === "applied";
      }
    }
    // The merges since the oldest of the checkout, the build and the deploys (by ancestry, newest first).
    const oldest = await this.oldest([before, built, ...folders.map(deployBase)]);
    const titles = oldest === target ? [] : (await this.git(["log", "--format=%s", "--no-merges", `${oldest}..${target}`]).catch(() => "")).split("\n").filter(Boolean);
    const short = target.slice(0, 10);
    const lines: string[] = [];
    let ok = true;

    // Dependencies first: npm ci where a lockfile changed (the root's serves tests, the others their own folder).
    for (const lock of sinceBuilt.filter(f => /(^|\/)package-lock\.json$/.test(f))) {
      const dir = path.dirname(lock);
      if (!existsSync(path.join(this.o.root, dir, "package.json"))) continue;
      const step = await this.sh(`npm ci --prefix ${shellQuote(dir)} --no-audit --no-fund`);
      lines.push(`${step.ok ? "✅" : "❌"} npm ci in ${dir}`);
      if (!step.ok) { ok = false; lines.push(clip(step.output)); }
    }
    if (ok && runnerChanged) {
      const step = await this.sh("npm --prefix runner run build");
      lines.push(`${step.ok ? "✅" : "❌"} runner build`);
      if (step.ok) writeFileSync(path.join(this.o.root, BUILT_FILE), target);
      else { ok = false; lines.push(clip(step.output)); }
    }
    if (ok) {
      for (const [folder, command] of Object.entries(this.o.config.deploy ?? {})) {
        const base = deployBase(folder);
        if (base === target) continue;
        const changed = await this.changed(base, target).catch(() => null);
        // Nothing under it changed: record the new commit so the next check starts from here.
        if (changed && !changed.some(f => f.startsWith(`${folder.replace(/\/$/, "")}/`))) { this.recordDeployed(folder, target); continue; }
        const step = await this.sh(command);
        lines.push(`${step.ok ? "✅" : "❌"} ${folder}: \`${command}\``);
        if (step.ok) this.recordDeployed(folder, target);
        else { ok = false; lines.push(clip(step.output)); }
      }
    }

    const what = titles.length ? `\n${titles.slice(0, 8).map(t => `• ${t}`).join("\n")}${titles.length > 8 ? `\n• … ${titles.length - 8} more` : ""}` : "";
    if (!ok) {
      this.failedSha = target;
      await this.o.notify(`❌ isobot pulled ${short} but couldn't finish updating itself; the runner keeps running its previous build.${what}\n${lines.join("\n")}`);
      return;
    }
    this.failedSha = null;
    // Nothing under runner/ changed: the running build is the target's, so later checks measure from here.
    if (!runnerChanged && built !== target) writeFileSync(path.join(this.o.root, BUILT_FILE), target);
    if (runnerChanged) {
      const summary = `${short}${what}`;
      this.pending = { sha: target, since: this.now(), summary };
      await this.o.notify(`🔄 isobot updated itself to ${summary}\n${lines.join("\n")}\nIt restarts into the new build once no build is running; new builds wait until then.`);
    } else if (reloaded) {
      await this.o.notify(`🔄 isobot applied the config from ${short} without restarting${what}${lines.length ? `\n${lines.join("\n")}` : ""}`);
    } else if (lines.length) {
      await this.o.notify(`🔄 isobot deployed ${short}${what}\n${lines.join("\n")}`);
    }
  }

  private deployedShas(): Record<string, string> {
    try {
      const v = JSON.parse(readFileSync(path.join(this.o.root, DEPLOYED_FILE), "utf8")) as unknown;
      return v && typeof v === "object" ? v as Record<string, string> : {};
    } catch {
      return {};
    }
  }

  private recordDeployed(folder: string, sha: string): void {
    const file = path.join(this.o.root, DEPLOYED_FILE);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ ...this.deployedShas(), [folder]: sha }));
  }

  /** The commit among these that the others descend from (the oldest); the first one when git can't tell. */
  private async oldest(shas: string[]): Promise<string> {
    let oldest = shas[0];
    for (const sha of shas.slice(1)) {
      if (sha === oldest) continue;
      const r = await this.exec("git", ["merge-base", "--is-ancestor", sha, oldest], { cwd: this.o.root, timeoutMs: GIT_TIMEOUT });
      if (r.ok) oldest = sha;
    }
    return oldest;
  }

  private builtSha(): string | null {
    try {
      return readFileSync(path.join(this.o.root, BUILT_FILE), "utf8").trim() || null;
    } catch {
      return null;
    }
  }

  private async changed(from: string, to: string): Promise<string[]> {
    return (await this.git(["diff", "--name-only", from, to])).split("\n").filter(Boolean);
  }

  private async git(args: string[]): Promise<string> {
    const result = await this.exec("git", args, { cwd: this.o.root, timeoutMs: GIT_TIMEOUT });
    if (!result.ok) throw new Error(`git ${args[0]} failed: ${result.output.slice(0, 300)}`);
    return result.output.trim();
  }

  private sh(command: string): Promise<ExecResult> {
    return this.exec("/bin/sh", ["-c", command], { cwd: this.o.root, timeoutMs: SH_TIMEOUT });
  }

  /** The same problem is reported once, not every few minutes. */
  private async warn(text: string): Promise<void> {
    if (this.warned === text) return;
    this.warned = text;
    console.warn(`[self-update] ${text}`);
    await this.o.notify(text);
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function clip(output: string): string {
  const text = output.length > 600 ? `…${output.slice(-600)}` : output;
  return "```\n" + text.replace(/```/g, "ˋˋˋ") + "\n```";
}
