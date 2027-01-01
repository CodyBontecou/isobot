import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { GitHubAuth } from "./githubApp.js";
import { removeDerivedData } from "./cleanup.js";
import { readPrDescriptionFile, writePrDescriptionFile } from "./prDescription.js";
import { skipMarkers } from "./policy.js";
import { tripwires, type Tripwire } from "./tripwires.js";
import { isTransient } from "./errors.js";
import { run, workerEnv, type RunResult } from "./proc.js";

/** What GitHub (or any git remote) says when asked for a commit it hasn't got. */
const MISSING_COMMIT = /not our ref|couldn't find remote ref|unadvertised object|no such remote ref|bad object/i;

export interface DiffStat {
  files: { path: string; added: number; removed: number; binary: boolean }[];
  changedLines: number;
  /** Test-disabling markers the change adds on net (see policy.ts skipMarkers). */
  skipMarkers?: { path: string; marker: string }[];
  /** What the outside-change checks found (tripwires.ts); absent in contexts saved before they existed. */
  tripwires?: Tripwire[];
}

/** Binary changes can't be counted in lines; weigh them heavily so they can't slip under size limits. */
export const BINARY_FILE_WEIGHT = 100;

/** Where isobot keeps screenshots and recordings for PR bodies (see publishMedia). */
export const MEDIA_BRANCH = "isobot/media";

/** Never run repository hooks or fsmonitor commands from runner-side git calls. */
const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

/**
 * Git for one repository, split so the GitHub token never meets builder-controlled files:
 * - a bare clone that only the runner touches: fetches, diffs, gate inputs and pushes happen here;
 * - a throwaway clone per job (objects shared read-only) where the builder works.
 * The runner copies the job's commit into the bare clone, then judges and pushes that exact commit.
 */
export class Repo {
  readonly barePath: string;
  private static locks = new Map<string, Promise<unknown>>();

  constructor(
    private home: string,
    readonly owner: string,
    readonly repo: string,
    /** A fixed token, or a GitHub App whose token for this repository's owner is fetched for each command. */
    private auth: string | GitHubAuth,
    /** Overridable for tests (a local bare repository). */
    readonly remote = `https://github.com/${owner}/${repo}.git`,
    private workRoot = path.join(home, "work"),
  ) {
    this.barePath = path.join(home, "repos", owner, `${repo}.git`);
  }

  private authArgs(token: string): string[] {
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    return ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`];
  }

  private async git(args: string[], cwd: string, auth = false, input?: string): Promise<RunResult> {
    const token = auth ? (typeof this.auth === "string" ? this.auth : await this.auth.token(this.owner, this.repo)) : "";
    const result = await run("git", [...SAFE, ...(auth ? this.authArgs(token) : []), ...args], {
      cwd, env: workerEnv({ GIT_CONFIG_NOSYSTEM: "1" }), timeoutMs: 15 * 60_000, input,
    });
    if (result.code !== 0) {
      const output = result.stderr || result.stdout;
      const message = (token ? output.replaceAll(token, "***") : output).trim();
      throw new Error(`git ${args[0]} failed: ${message.slice(-1500)}`);
    }
    return result;
  }

  /** Serialises operations on the shared bare clone (fetch, clone-from, push) across concurrent jobs. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const key = this.barePath;
    const previous = Repo.locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    Repo.locks.set(key, next.catch(() => undefined));
    return next;
  }

  /** Fetches the default branch and returns its commit. */
  sync(defaultBranch: string): Promise<string> {
    return this.exclusive(async () => {
      if (!existsSync(path.join(this.barePath, "HEAD"))) {
        mkdirSync(path.dirname(this.barePath), { recursive: true });
        await this.git(["clone", "--bare", "--quiet", this.remote, this.barePath], path.dirname(this.barePath), true);
      }
      await this.git(["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${defaultBranch}:refs/heads/${defaultBranch}`], this.barePath, true);
      return (await this.git(["rev-parse", `refs/heads/${defaultBranch}^{commit}`], this.barePath)).stdout.trim();
    });
  }

  /** Fetches a pushed branch (an open PR's head) into the runner's clone and returns its commit. */
  fetchBranch(branch: string): Promise<string> {
    return this.exclusive(async () => {
      const ref = `refs/isobot/${branch}`;
      await this.git(["fetch", "--quiet", "--no-tags", "--force", "origin", `+refs/heads/${branch}:${ref}`], this.barePath, true);
      return (await this.git(["rev-parse", `${ref}^{commit}`], this.barePath)).stdout.trim();
    });
  }

  /** Fetches a pull request's head (any author's, including forks) and returns its commit. */
  fetchPull(number: number): Promise<string> {
    return this.exclusive(async () => {
      const ref = `refs/isobot/pull/${number}`;
      await this.git(["fetch", "--quiet", "--no-tags", "--force", "origin", `+refs/pull/${number}/head:${ref}`], this.barePath, true);
      return (await this.git(["rev-parse", `${ref}^{commit}`], this.barePath)).stdout.trim();
    });
  }

  async mergeBase(a: string, b: string): Promise<string> {
    return (await this.git(["merge-base", a, b], this.barePath)).stdout.trim();
  }

  /** Private evidence for the builder (evidence.ts): inside `.git`, so it is never committed. */
  async putEvidence(dir: string, files: { name: string; data: Buffer }[]): Promise<void> {
    const target = path.join(dir, ".git", "isobot-evidence");
    mkdirSync(target, { recursive: true });
    for (const file of files) writeFileSync(path.join(target, path.basename(file.name)), file.data);
  }

  /** The builder's PR description (prDescription.ts): read without following links the builder may have planted. */
  async prDescription(dir: string): Promise<string | null> {
    return readPrDescriptionFile(dir);
  }

  async putPrDescription(dir: string, text: string): Promise<void> {
    writePrDescriptionFile(dir, text);
  }

  workspacePath(name: string): string {
    return path.join(this.workRoot, this.owner, this.repo, name.replaceAll("/", "__"));
  }

  /** A fresh clone at `baseSha` on a new local branch. Builders get this directory and nothing else. */
  createWorkspace(branch: string, baseSha: string): Promise<string> {
    return this.exclusive(async () => {
      const dir = this.workspacePath(branch);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(path.dirname(dir), { recursive: true });
      await this.git(["clone", "--quiet", "--shared", "--no-checkout", this.barePath, dir], path.dirname(dir));
      await this.git(["checkout", "--quiet", "-B", branch, baseSha], dir);
      return dir;
    });
  }

  /**
   * Makes sure the bare clone exists and has `sha`: cloned (every branch) if this disk has none yet, and the one
   * commit fetched from GitHub if it's missing. A runner on a fresh disk (the control Container after a restart)
   * needs it before it can take in a bundle a cloud sandbox made on top of that commit (CloudRepo.capture).
   */
  ensureCommit(sha: string): Promise<void> {
    return this.exclusive(async () => {
      if (!existsSync(path.join(this.barePath, "HEAD"))) {
        mkdirSync(path.dirname(this.barePath), { recursive: true });
        await this.git(["clone", "--bare", "--quiet", this.remote, this.barePath], path.dirname(this.barePath), true);
      }
      const has = await run("git", [...SAFE, "cat-file", "-e", `${sha}^{commit}`], { cwd: this.barePath, env: workerEnv() });
      if (has.code !== 0) await this.git(["fetch", "--quiet", "--no-tags", "origin", sha], this.barePath, true);
    });
  }

  /**
   * Whether the bare clone has `sha` (see ensureCommit), fetched from GitHub when it's there. False when GitHub doesn't
   * have it either (a commit kept on a disk that's gone); a network failure is thrown, so it's retried, not lost.
   */
  async hasCommit(sha: string): Promise<boolean> {
    try {
      await this.ensureCommit(sha);
      return true;
    } catch (error) {
      // GitHub saying it hasn't got the commit comes as "git fetch failed", which reads as a network failure.
      if (MISSING_COMMIT.test((error as Error).message)) return false;
      if (isTransient(error)) throw error;
      return false;
    }
  }

  /** Fetches one commit from GitHub into the bare clone (e.g. the base a relay snapshot assumes). */
  fetchCommit(sha: string): Promise<void> {
    return this.exclusive(async () => {
      await this.git(["fetch", "--quiet", "--no-tags", "origin", sha], this.barePath, true);
    });
  }

  /**
   * Moves an existing workspace to the commit at `refs/isobot/<branch>` in the bare clone (fetchBundle put it
   * there), keeping ignored files such as dependencies and build output, so a Mac relay checkout builds
   * incrementally between calls.
   */
  updateWorkspace(name: string, branch: string): Promise<string> {
    return this.exclusive(async () => {
      const dir = this.workspacePath(name);
      await this.git(["fetch", "--quiet", "--no-tags", "--force", "origin", `+refs/isobot/${branch}:refs/isobot/relay-head`], dir);
      await this.git(["checkout", "--quiet", "--force", "--detach", "refs/isobot/relay-head"], dir);
      await this.git(["clean", "--quiet", "-fd"], dir);
      return dir;
    });
  }

  hasWorkspace(name: string): boolean {
    return existsSync(path.join(this.workspacePath(name), ".git"));
  }

  async removeWorkspace(name: string): Promise<void> {
    const dir = this.workspacePath(name);
    rmSync(dir, { recursive: true, force: true });
    // Xcode keyed its DerivedData to this path; nothing will build here again.
    removeDerivedData(dir);
  }

  /**
   * Removes what this repository's clone still holds for one issue: leftover build and release
   * workspaces (with their DerivedData) and the job's branch refs. Returns what went, for the issue comment.
   */
  purge(number: number): Promise<string[]> {
    return this.exclusive(async () => {
      const removed: string[] = [];
      const root = path.join(this.workRoot, this.owner, this.repo);
      for (const entry of existsSync(root) ? readdirSync(root) : []) {
        if (!entry.startsWith(`isobot__${number}-`) && !entry.startsWith(`release__${number}-`)) continue;
        const dir = path.join(root, entry);
        rmSync(dir, { recursive: true, force: true });
        removeDerivedData(dir);
        removed.push(`workspace ${entry.replace(/^isobot__/, "isobot/")}`);
      }
      if (existsSync(path.join(this.barePath, "HEAD"))) {
        const refs = (await this.git(["for-each-ref", "--format=%(refname)", "refs/isobot/isobot/"], this.barePath)).stdout
          .split("\n").filter(ref => ref.startsWith(`refs/isobot/isobot/${number}-`));
        for (const ref of refs) {
          await this.git(["update-ref", "-d", ref], this.barePath);
          removed.push(`ref ${ref.slice("refs/isobot/".length)}`);
        }
      }
      return removed;
    });
  }

  async mergeMain(dir: string, sha: string): Promise<string[]> {
    try {
      await this.git(["merge", "--quiet", "--no-edit", "--no-verify", "-m", "Merge main", sha], dir);
      return [];
    } catch (error) {
      const conflicts = (await this.git(["diff", "--name-only", "--diff-filter=U"], dir)).stdout.split("\n").filter(Boolean);
      if (!conflicts.length) throw error;
      return conflicts;
    }
  }

  /** Commits anything left uncommitted in a workspace (no hooks run). */
  async commitPending(dir: string, message: string): Promise<void> {
    const status = await this.git(["status", "--porcelain"], dir);
    if (!status.stdout.trim()) return;
    await this.git(["add", "-A"], dir);
    await this.git(["commit", "--quiet", "--no-verify", "-m", message], dir);
  }

  /** Writes files the runner made (evidenceRun.ts) into the workspace, never through a link the builder left there. */
  async putFiles(dir: string, files: { path: string; data: Buffer }[]): Promise<void> {
    const root = realpathSync(dir);
    for (const file of files) {
      const to = path.join(root, file.path);
      mkdirSync(path.dirname(to), { recursive: true });
      if (realpathSync(path.dirname(to)) !== path.dirname(to) || lstatSync(to, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`${file.path} goes through a link in the workspace; not writing it`);
      }
      writeFileSync(to, file.data);
    }
  }

  async discard(dir: string, sha: string): Promise<void> {
    await this.git(["reset", "--hard", "--quiet", sha], dir);
    await this.git(["clean", "-fdq"], dir);
  }

  /** Copies the workspace's HEAD into the runner's bare clone and returns that commit. */
  capture(dir: string, branch: string): Promise<string> {
    return this.exclusive(async () => {
      const ref = `refs/isobot/${branch}`;
      await this.git(["fetch", "--quiet", "--no-tags", "--force", dir, `+HEAD:${ref}`], this.barePath);
      return (await this.git(["rev-parse", `${ref}^{commit}`], this.barePath)).stdout.trim();
    });
  }

  /**
   * A git bundle of `sha` for a cloud build sandbox, holding what isn't on `defaultBranch` here (the sandbox
   * cloned GitHub, so it has that). The commit arrives as `ref`. Null when there's nothing to send.
   */
  bundle(sha: string, ref: string, defaultBranch: string): Promise<Buffer | null> {
    return this.exclusive(async () => {
      const file = path.join(tmpdir(), `isobot-${randomUUID()}.bundle`);
      await this.git(["update-ref", ref, sha], this.barePath);
      try {
        const result = await run("git", [...SAFE, "bundle", "create", "--quiet", file, ref, "--not", `refs/heads/${defaultBranch}`], { cwd: this.barePath, env: workerEnv() });
        if (result.code !== 0) {
          if (/empty bundle/i.test(result.stderr)) return null;
          throw new Error(`git bundle failed: ${result.stderr.trim().slice(-1000)}`);
        }
        return readFileSync(file);
      } finally {
        rmSync(file, { force: true });
        await this.git(["update-ref", "-d", ref], this.barePath).catch(() => undefined);
      }
    });
  }

  /** Copies `ref` from a bundle a cloud build sandbox made into the runner's bare clone (like capture()). */
  fetchBundle(file: string, ref: string, branch: string): Promise<string> {
    return this.exclusive(async () => {
      const target = `refs/isobot/${branch}`;
      await this.git(["bundle", "verify", "--quiet", file], this.barePath);
      await this.git(["fetch", "--quiet", "--no-tags", "--force", file, `+${ref}:${target}`], this.barePath);
      return (await this.git(["rev-parse", `${target}^{commit}`], this.barePath)).stdout.trim();
    });
  }

  /** Diff stats between two commits, computed in the runner's clone. Renames are split so paths are real. */
  async diffStat(baseSha: string, sha: string): Promise<DiffStat> {
    const result = await this.git(["diff", "--numstat", "--no-renames", "-z", baseSha, sha], this.barePath);
    const files = result.stdout.split("\0").filter(Boolean).map(record => {
      const [added, removed, ...rest] = record.split("\t");
      const binary = added === "-";
      return { path: rest.join("\t"), added: binary ? 0 : Number(added), removed: binary ? 0 : Number(removed), binary };
    });
    // Unbounded on purpose: a skip hidden past a truncation point must still block the merge.
    const patch = await run("git", [...SAFE, "diff", "--no-renames", "--unified=0", "--no-color", baseSha, sha], { cwd: this.barePath, env: workerEnv(), maxBytes: 64 * 1024 * 1024 });
    return {
      files,
      changedLines: files.reduce((sum, f) => sum + (f.binary ? BINARY_FILE_WEIGHT : f.added + f.removed), 0),
      skipMarkers: skipMarkers(patch.stdout),
      tripwires: tripwires(patch.stdout),
    };
  }

  async diff(baseSha: string, sha: string, maxBytes = 150_000): Promise<string> {
    const result = await run("git", [...SAFE, "diff", "--no-renames", baseSha, sha], { cwd: this.barePath, env: workerEnv(), maxBytes: maxBytes * 2 });
    const text = result.stdout;
    return text.length > maxBytes ? `${text.slice(0, maxBytes)}\n… diff truncated (${text.length} bytes) …` : text;
  }

  /** A file's text at a commit, or null when it isn't there. */
  async show(sha: string, file: string): Promise<string | null> {
    const result = await run("git", [...SAFE, "show", `${sha}:${file}`], { cwd: this.barePath, env: workerEnv(), maxBytes: 1024 * 1024 });
    return result.code === 0 ? result.stdout : null;
  }

  /** The paths that differ between two commits, from the runner's clone (renames split, so both paths count). */
  async changedFiles(from: string, to: string): Promise<string[]> {
    const result = await this.git(["diff", "--name-only", "--no-renames", "-z", from, to], this.barePath);
    return result.stdout.split("\0").filter(Boolean);
  }

  /** Commits between base and sha (0 means the builder changed nothing). */
  async ahead(baseSha: string, sha: string): Promise<number> {
    return Number((await this.git(["rev-list", "--count", `${baseSha}..${sha}`], this.barePath)).stdout.trim());
  }

  /** Pushes exactly `sha` to `branch` on GitHub. isobot owns isobot/* branches, so it may overwrite them. */
  push(sha: string, branch: string): Promise<void> {
    return this.exclusive(async () => {
      await this.git(["push", "--quiet", "--force", "origin", `${sha}:refs/heads/${branch}`], this.barePath, true);
    });
  }

  /**
   * Publishes screenshots/recordings on the `isobot/media` branch and returns a URL per name, pinned
   * to the new commit. Each commit holds only its own files under `prefix/` and keeps the previous
   * tip as parent, so older links keep working. The branch has no workflows, so pushing runs nothing.
   */
  publishMedia(prefix: string, files: { file: string; name: string }[], message: string): Promise<Record<string, string>> {
    return this.exclusive(async () => {
      if (files.length === 0) return {};
      const ref = "refs/isobot/media-remote";
      let parent: string | null = null;
      try {
        await this.git(["fetch", "--quiet", "--no-tags", "--force", "origin", `+refs/heads/${MEDIA_BRANCH}:${ref}`], this.barePath, true);
        parent = (await this.git(["rev-parse", `${ref}^{commit}`], this.barePath)).stdout.trim();
      } catch (error) {
        if (!/couldn't find remote ref/i.test((error as Error).message)) throw error;
      }
      const entries: string[] = [];
      for (const f of files) {
        const blob = (await this.git(["hash-object", "-w", "--", f.file], this.barePath)).stdout.trim();
        entries.push(`100644 blob ${blob}\t${f.name}`);
      }
      let tree = (await this.git(["mktree"], this.barePath, false, `${entries.join("\n")}\n`)).stdout.trim();
      for (const segment of prefix.split("/").filter(Boolean).reverse()) {
        tree = (await this.git(["mktree"], this.barePath, false, `040000 tree ${tree}\t${segment}\n`)).stdout.trim();
      }
      const commit = (await this.git(["-c", "user.name=isobot", "-c", "user.email=isobot@users.noreply.github.com",
        "commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message], this.barePath)).stdout.trim();
      await this.git(["push", "--quiet", "origin", `${commit}:refs/heads/${MEDIA_BRANCH}`], this.barePath, true);
      return Object.fromEntries(files.map(f => [f.name, `https://github.com/${this.owner}/${this.repo}/blob/${commit}/${prefix}/${f.name}?raw=true`]));
    });
  }

  /**
   * Commits one file's new text on top of `baseSha` and pushes it to `branch` on GitHub (an isobot/* branch, so it
   * may be overwritten). Built in a throwaway clone and copied into the bare clone first, like a builder's work;
   * no hooks run. Returns the commit.
   */
  async commitFile(baseSha: string, branch: string, file: string, text: string, message: string): Promise<string> {
    const name = `commit__${branch}`;
    const dir = await this.createWorkspace(name, baseSha);
    try {
      const target = path.resolve(dir, file);
      if (!target.startsWith(`${dir}${path.sep}`)) throw new Error(`${file} is outside the repository`);
      if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new Error(`${file} is a symbolic link`);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, text);
      await this.git(["add", "--", file], dir);
      await this.git(["commit", "--quiet", "--no-verify", "-m", message], dir);
      const sha = await this.capture(dir, branch);
      await this.push(sha, branch);
      return sha;
    } finally {
      await this.removeWorkspace(name).catch(() => undefined);
    }
  }

  /** Tags a released commit on GitHub (never moves an existing tag). */
  pushTag(sha: string, tag: string): Promise<void> {
    return this.exclusive(async () => {
      await this.git(["push", "--quiet", "origin", `${sha}:refs/tags/${tag}`], this.barePath, true);
    });
  }

  /** A clean checkout of a commit, for release commands. */
  checkoutAt(sha: string, name: string): Promise<string> {
    return this.exclusive(async () => {
      const dir = this.workspacePath(name);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(path.dirname(dir), { recursive: true });
      await this.git(["clone", "--quiet", "--shared", "--no-checkout", this.barePath, dir], path.dirname(dir));
      await this.git(["checkout", "--quiet", "--detach", sha], dir);
      return dir;
    });
  }
}
