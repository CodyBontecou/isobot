import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { defaultExec, SelfUpdate, type ConfigReload, type Exec } from "./selfUpdate.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();

/** An origin, the live checkout cloned from it, and a second clone to push "merges" from. */
function repos() {
  const dir = mkdtempSync(path.join(tmpdir(), "isobot-self-"));
  const origin = path.join(dir, "origin.git");
  execFileSync("git", ["init", "--bare", "-q", "-b", "main", origin]);
  const dev = path.join(dir, "dev");
  execFileSync("git", ["clone", "-q", origin, dev], { stdio: "pipe" });
  for (const repo of [dev]) {
    git(repo, "config", "user.email", "t@example.com");
    git(repo, "config", "user.name", "t");
  }
  write(dev, "runner/src/a.ts", "1");
  write(dev, "board/ui.ts", "1");
  write(dev, "README.md", "1");
  commit(dev, "start");
  git(dev, "push", "-q", "origin", "main");
  const live = path.join(dir, "live");
  execFileSync("git", ["clone", "-q", origin, live]);
  mkdirSync(path.join(live, "runner", "dist"), { recursive: true });
  return { dev, live };
}

function write(repo: string, file: string, text: string) {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
}
function commit(repo: string, message: string) {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
}
function merge(dev: string, file: string, message: string) {
  write(dev, file, String(Math.random()));
  commit(dev, message);
  git(dev, "push", "-q", "origin", "main");
  return git(dev, "rev-parse", "HEAD");
}

function setup(over: { failBuild?: boolean; reload?: () => ConfigReload } = {}) {
  const { dev, live } = repos();
  const commands: string[] = [];
  const notes: string[] = [];
  let clock = 0;
  const exec: Exec = async (command, args, options) => {
    if (command === "git") return defaultExec(command, args, options);
    commands.push(args[1]);
    return { ok: !(over.failBuild && args[1].includes("run build")), output: "boom" };
  };
  const update = new SelfUpdate({
    root: live, exec, notify: async text => notes.push(text), now: () => clock,
    config: { deploy: { board: "npm --prefix board run deploy" } },
    reloadConfig: over.reload,
  });
  return { dev, live, commands, notes, update, later: () => { clock += 10 * 60_000; } };
}

test("a merge under runner/ is pulled, built and waits to restart; a board change is deployed", async () => {
  const s = setup();
  await s.update.tick();
  assert.deepEqual(s.commands, [], "nothing new: nothing runs");

  const sha = merge(s.dev, "runner/src/a.ts", "Chat: let the issues tool read closed issues");
  merge(s.dev, "board/ui.ts", "Board: tidy the dock");
  s.later();
  await s.update.tick();
  assert.equal(git(s.live, "rev-parse", "HEAD"), git(s.dev, "rev-parse", "HEAD"));
  assert.deepEqual(s.commands, ["npm --prefix runner run build", "npm --prefix board run deploy"]);
  assert.equal(readFileSync(path.join(s.live, "runner/dist/.built-sha"), "utf8"), git(s.dev, "rev-parse", "HEAD"));
  assert.ok(s.update.pending);
  assert.notEqual(sha, s.update.pending.sha);
  assert.match(s.notes.at(-1)!, /updated itself.*\n• Board: tidy the dock\n• Chat: let the issues tool/s);

  assert.equal(s.update.readyToRestart(1, 0), false, "a build is running");
  assert.equal(s.update.readyToRestart(0, 2), false, "a chat turn is running");
  assert.equal(s.update.readyToRestart(0, 0), true);
  s.later(); s.later(); s.later(); s.later();
  assert.equal(s.update.readyToRestart(0, 2), true, "children don't hold it up forever");
  assert.equal(s.update.readyToRestart(1, 0), false, "builds always do");
});

test("a docs-only merge is pulled without a build or restart", async () => {
  const s = setup();
  merge(s.dev, "README.md", "Docs");
  s.later();
  await s.update.tick();
  assert.equal(git(s.live, "rev-parse", "HEAD"), git(s.dev, "rev-parse", "HEAD"));
  assert.deepEqual(s.commands, []);
  assert.equal(s.update.pending, null);
});

test("a failed build keeps the old runner and isn't retried until the next merge", async () => {
  const s = setup({ failBuild: true });
  merge(s.dev, "runner/src/a.ts", "Break it");
  s.later();
  await s.update.tick();
  assert.equal(s.update.pending, null);
  assert.match(s.notes.at(-1)!, /couldn't finish updating itself.*❌ runner build/s);
  s.later();
  await s.update.tick();
  assert.equal(s.commands.length, 1, "same commit: not built again");
  merge(s.dev, "runner/src/a.ts", "Fix it");
  s.later();
  await s.update.tick();
  assert.equal(s.commands.length, 2);
});

test("a dirty or off-branch live checkout is left alone and reported once", async () => {
  const s = setup();
  merge(s.dev, "runner/src/a.ts", "Change");
  write(s.live, "README.md", "local edit");
  s.later();
  await s.update.tick();
  s.later();
  await s.update.tick();
  assert.equal(s.notes.length, 1);
  assert.match(s.notes[0], /uncommitted changes/);
  assert.deepEqual(s.commands, []);
  git(s.live, "checkout", "-q", "--", "README.md");
  git(s.live, "checkout", "-q", "-b", "topic");
  s.later();
  await s.update.tick();
  assert.match(s.notes.at(-1)!, /on `topic`, not `main`/);
});

test("a checkout pulled by hand still gets its npm ci, runner build and board deploy", async () => {
  const s = setup();
  // The runner last built and deployed the starting commit.
  writeFileSync(path.join(s.live, "runner/dist/.built-sha"), git(s.live, "rev-parse", "HEAD"));
  write(s.dev, "board/package.json", "{}");
  write(s.dev, "board/package-lock.json", "{}");
  merge(s.dev, "board/ui.ts", "Board: Play revenue");
  merge(s.dev, "runner/src/a.ts", "Runner: read every sales month");
  // Someone runs `git pull` in the live checkout before the runner looks.
  git(s.live, "pull", "-q", "--ff-only", "origin", "main");
  s.later();
  await s.update.tick();
  assert.deepEqual(s.commands, ["npm ci --prefix 'board' --no-audit --no-fund", "npm --prefix runner run build", "npm --prefix board run deploy"]);
  assert.match(s.notes.at(-1)!, /updated itself.*• Runner: read every sales month\n• Board: Play revenue/s);
  assert.deepEqual(JSON.parse(readFileSync(path.join(s.live, "runner/dist/.deployed.json"), "utf8")), { board: git(s.dev, "rev-parse", "HEAD") });
});

test("a deploy that failed is retried by the next merge even if that merge doesn't touch its folder", async () => {
  const { dev, live } = repos();
  const commands: string[] = [];
  let failDeploy = true;
  let clock = 0;
  const exec: Exec = async (command, args, options) => {
    if (command === "git") return defaultExec(command, args, options);
    commands.push(args[1]);
    return { ok: !(failDeploy && args[1].includes("deploy")), output: "boom" };
  };
  const update = new SelfUpdate({ root: live, exec, notify: async () => {}, now: () => clock, config: { deploy: { board: "npm --prefix board run deploy" } } });
  writeFileSync(path.join(live, "runner/dist/.built-sha"), git(live, "rev-parse", "HEAD"));
  merge(dev, "board/ui.ts", "Board change");
  clock += 10 * 60_000;
  await update.tick();
  assert.deepEqual(commands, ["npm --prefix board run deploy"]);
  failDeploy = false;
  merge(dev, "README.md", "Docs");
  clock += 10 * 60_000;
  await update.tick();
  assert.deepEqual(commands, ["npm --prefix board run deploy", "npm --prefix board run deploy"], "the board change is still undeployed");
});

test("after a docs-only merge, later checks run nothing again", async () => {
  const s = setup();
  writeFileSync(path.join(s.live, "runner/dist/.built-sha"), git(s.live, "rev-parse", "HEAD"));
  write(s.dev, "board/package.json", "{}");
  write(s.dev, "board/package-lock.json", "{}");
  merge(s.dev, "board/ui.ts", "Board deps");
  s.later();
  await s.update.tick();
  assert.deepEqual(s.commands, ["npm ci --prefix 'board' --no-audit --no-fund", "npm --prefix board run deploy"]);
  merge(s.dev, "README.md", "Docs");
  s.later();
  await s.update.tick();
  s.later();
  await s.update.tick();
  assert.equal(s.commands.length, 2, "no npm ci or deploy again");
  assert.equal(readFileSync(path.join(s.live, "runner/dist/.built-sha"), "utf8"), git(s.dev, "rev-parse", "HEAD"));
});

test("a config-only merge is applied in place: no build, no restart, builds keep starting", async () => {
  let reloads = 0;
  const s = setup({ reload: () => (reloads++, { status: "applied" }) });
  const sha = merge(s.dev, "runner/config/isobot.json", "Runner: build screentime.md issues like the other apps");
  s.later();
  await s.update.tick();
  assert.equal(reloads, 1);
  assert.deepEqual(s.commands, [], "no npm ci, build or deploy");
  assert.equal(s.update.pending, null);
  assert.equal(readFileSync(path.join(s.live, "runner/dist/.built-sha"), "utf8"), sha);
  assert.match(s.notes.at(-1)!, /applied the config from .* without restarting\n• Runner: build screentime.md/s);

  s.later();
  await s.update.tick();
  assert.equal(reloads, 1, "later checks don't reload again");
});

test("a config change only a restart applies rebuilds and waits to restart", async () => {
  const s = setup({ reload: () => ({ status: "restart" }) });
  const sha = merge(s.dev, "runner/config/isobot.json", "Runner: two iOS job simulators");
  s.later();
  await s.update.tick();
  assert.deepEqual(s.commands, ["npm --prefix runner run build"]);
  assert.equal(s.update.pending?.sha, sha);
});

test("a config that doesn't load keeps the running config and isn't retried until the next merge", async () => {
  let status: ConfigReload = { status: "invalid", error: "Invalid runner config: maxConcurrentJobs must be 1-8" };
  const s = setup({ reload: () => status });
  merge(s.dev, "runner/config/isobot.json", "Runner: a typo");
  s.later();
  await s.update.tick();
  assert.deepEqual(s.commands, []);
  assert.equal(s.update.pending, null);
  assert.match(s.notes.at(-1)!, /config doesn't load.*maxConcurrentJobs/);
  const notes = s.notes.length;
  s.later();
  await s.update.tick();
  assert.equal(s.notes.length, notes, "reported once");

  status = { status: "applied" };
  const fixed = merge(s.dev, "runner/config/isobot.json", "Runner: fix the typo");
  s.later();
  await s.update.tick();
  assert.equal(readFileSync(path.join(s.live, "runner/dist/.built-sha"), "utf8"), fixed);
  assert.equal(s.update.pending, null);
});

test("config and code changed together rebuild and restart without reloading", async () => {
  let reloads = 0;
  const s = setup({ reload: () => (reloads++, { status: "applied" }) });
  write(s.dev, "runner/config/isobot.json", "{}");
  merge(s.dev, "runner/src/a.ts", "Runner: a new repo setting and the code that reads it");
  s.later();
  await s.update.tick();
  assert.equal(reloads, 0);
  assert.deepEqual(s.commands, ["npm --prefix runner run build"]);
  assert.ok(s.update.pending);
});
