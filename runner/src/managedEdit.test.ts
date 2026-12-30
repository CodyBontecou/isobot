import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { RunnerConfig } from "./config.js";
import { CONFIG_PATH, editConfig, followEdit, guessChecks, saveEdits, type ManagedEdit, type SaveDeps } from "./managedEdit.js";

/** The real file: edits must work on its formatting. Its own switches are cleared so these don't depend on them. */
const text = readFileSync(new URL("../config/isobot.json", import.meta.url), "utf8").replace(/\n      "off": \[[^\]]*\],?/g, "");
const APP = "codybontecou/vox.md";
const parse = (s: string) => JSON.parse(s) as RunnerConfig;
const toggle = (area: string, on: boolean, repo = APP) => ({ kind: "toggle", repo, area, on }) as ManagedEdit;

test("switching off adds one line, and back on gives the same file", () => {
  const off = editConfig(text, [toggle("seo", false), toggle("ios", false)]);
  assert.deepEqual(parse(off).repos[APP].off, ["ios", "seo"]);
  assert.equal(off.split("\n").length, text.split("\n").length + 1);
  assert.equal(editConfig(off, [toggle("ios", true), toggle("seo", true)]), text);
});

test("every app in the file can be switched", () => {
  for (const repo of Object.keys(parse(text).repos)) {
    const off = editConfig(text, [toggle("security", false, repo)]);
    assert.deepEqual(parse(off).repos[repo].off, ["security"], repo);
    assert.equal(editConfig(off, [toggle("security", true, repo)]), text, repo);
  }
});

test("a new app opens PRs for the owner to merge, and can be switched in the same save", () => {
  const next = parse(editConfig(text, [{ kind: "add", repo: "me/new-app", checks: ["npm test"] }, toggle("security", false, "me/new-app"), toggle("i18n", true, "me/new-app")]));
  assert.deepEqual(next.repos["me/new-app"], { off: ["security"], executor: "cloudflare", autonomy: "pr", checks: ["npm test"] });
  assert.ok(next.i18n!.repos!.includes("me/new-app"));
  const mac = parse(editConfig(text, [{ kind: "add", repo: "me/ios", checks: ["swift test"] }])).repos["me/ios"];
  assert.deepEqual([mac.macRelay, mac.checksOn], [true, "mac"]);
  assert.throws(() => editConfig(text, [{ kind: "add", repo: APP.toUpperCase(), checks: ["x"] }]), /already managed/);
  assert.throws(() => editConfig(text, [toggle("seo", false, "me/none")]), /isn't managed/);
});

test("checks are guessed from the repository's root", () => {
  assert.deepEqual(guessChecks(["package.json", "pnpm-lock.yaml"], JSON.stringify({ scripts: { test: "vitest", typecheck: "tsc", dev: "vite" } })), ["pnpm install --frozen-lockfile && pnpm run typecheck && pnpm run test"]);
  assert.deepEqual(guessChecks(["package.json"], JSON.stringify({ scripts: { test: "echo \"Error: no test specified\" && exit 1" } })), []);
  assert.deepEqual(guessChecks(["Package.swift", "android/gradlew"]), ["swift test", "cd android && ./gradlew --console=plain --no-daemon test"]);
});

function fake(answers: Record<string, string | Error>) {
  const calls: string[] = [];
  const written: { branch: string; path: string; content: string }[] = [];
  const deps = {
    self: "me/isobot", now: () => new Date("2026-12-30T15:00:00Z"),
    gh: async (args: string[]) => {
      calls.push(args.slice(0, 2).join(" "));
      const a = answers[args.slice(0, 2).join(" ")] ?? answers[args[0]] ?? "";
      if (a instanceof Error) throw a;
      return a;
    },
    github: {
      fileAt: async (_o: string, _r: string, ref: string, file: string) => { assert.deepEqual([ref, file], ["abc", CONFIG_PATH]); return Buffer.from(text); },
      commitFiles: async (_o: string, _r: string, branch: string, _base: string, _m: string, files: { path: string; content: string }[]) => { written.push({ branch, ...files[0] }); return "def"; },
      createPull: async () => ({ number: 7 }),
    },
  } as unknown as SaveDeps;
  return { deps, calls, written };
}

test("a save opens one PR from main that merges when CI passes", async () => {
  const { deps, calls, written } = fake({ api: '{"sha":"abc"}', "pr list": "[]" });
  assert.deepEqual(await saveEdits(deps, [toggle("seo", false)]), { number: 7, url: "https://github.com/me/isobot/pull/7" });
  assert.equal(written[0].branch, "managed/20261230150000");
  assert.deepEqual(parse(written[0].content).repos[APP].off, ["seo"]);
  assert.ok(calls.includes("pr merge"));
});

test("a second save waits for the first, and a refused auto-merge is said", async () => {
  const open = fake({ api: '{"sha":"abc"}', "pr list": JSON.stringify([{ number: 5, url: "u5", headRefName: "managed/1", isCrossRepository: false }]) });
  await assert.rejects(saveEdits(open.deps, [toggle("seo", false)]), /still merging \(u5\)/);
  assert.equal(open.written.length, 0);
  // Anyone can name a fork's branch managed/…; that isn't the owner's change.
  const fork = fake({ api: '{"sha":"abc"}', "pr list": JSON.stringify([{ number: 5, url: "u5", headRefName: "managed/1", isCrossRepository: true }]), "pr merge": new Error("not allowed") });
  assert.match((await saveEdits(fork.deps, [toggle("seo", false)])).warning!, /won't merge by itself \(not allowed\)/);
});

test("a saved change is followed: brought up to date, merged or failed", async () => {
  const at = (pr: object) => fake({ "pr view": JSON.stringify({ state: "OPEN", mergeStateStatus: "BLOCKED", statusCheckRollup: [], ...pr }) });
  const saved = { number: 7, url: "u7" };
  const behind = at({ mergeStateStatus: "BEHIND" });
  assert.equal((await followEdit(behind.deps, saved)).state, "waiting");
  assert.ok(behind.calls.includes("pr update-branch"));
  assert.equal((await followEdit(at({ state: "MERGED" }).deps, saved)).state, "merged");
  assert.match((await followEdit(at({ statusCheckRollup: [{ name: "test", conclusion: "FAILURE" }] }).deps, saved)).text, /didn't pass test/);
});
