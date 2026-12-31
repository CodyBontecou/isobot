import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { areaOn, policyFor, type RunnerConfig } from "./config.js";
import { CONFIG_PATH, areaModes, editConfig, fileSetups, followEdit, guessChecks, openSetups, saveEdits, setupIssue, type ManagedEdit, type SaveDeps } from "./managedEdit.js";

/**
 * The real file: edits must work on its formatting. What the owner can change in `runner managed` is set to known
 * values first (no switches, vox.md writing no pieces and Health.md one a week), or their save would fail these tests.
 */
const perWeek = (s: string, repo: string, n: number) => s.replace(new RegExp(`("${repo}": \\{[\\s\\S]*?"perWeek": )\\d+`), `$1${n}`);
const text = perWeek(perWeek(readFileSync(new URL("../config/isobot.json", import.meta.url), "utf8")
  .replace(/\n      "(?:off|watch)": \[[^\]]*\],?/g, ""), "codybontecou/vox.md", 0), "codybontecou/health-md", 1);
const APP = "codybontecou/vox.md";
const parse = (s: string) => JSON.parse(s) as RunnerConfig;
const toggle = (area: string, on: boolean, repo = APP) => ({ kind: "set", repo, area, mode: on ? "on" : "off" }) as ManagedEdit;
const set = (area: string, mode: string, repo = HEALTH) => ({ kind: "set", repo, area, mode }) as ManagedEdit;
const HEALTH = "codybontecou/health-md";

test("switching off adds one line, and back on gives the same file", () => {
  const off = editConfig(text, [toggle("seo", false), toggle("ios", false), toggle("aso", false)]);
  assert.deepEqual(parse(off).repos[APP].off, ["ios", "seo", "aso"]);
  assert.equal(off.split("\n").length, text.split("\n").length + 1);
  assert.equal(editConfig(off, [toggle("ios", true), toggle("aso", true), set("seo", "watch", APP)]), text, "vox.md's own setup writes no pieces");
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

test("watch sits between on and off, and each way back gives the same file", () => {
  const watch = editConfig(text, [set("seo", "watch"), set("aso", "watch"), set("pricing", "off")]);
  assert.deepEqual([parse(watch).repos[HEALTH].watch, parse(watch).repos[HEALTH].off], [["seo", "aso"], ["pricing"]]);
  const policy = policyFor(parse(watch), HEALTH);
  assert.deepEqual([policy.content!.perWeek, policy.aso!.autonomy, policy.pricing!.autonomy], [0, "report", "report"]);
  assert.equal(areaOn(parse(watch), HEALTH, "aso"), true, "watching still reports");
  assert.deepEqual(parse(editConfig(watch, [set("seo", "off")])).repos[HEALTH].watch, ["aso"]);
  assert.equal(editConfig(watch, [set("seo", "on"), set("aso", "on"), set("pricing", "on")]), text);
  assert.deepEqual(areaModes(parse(watch), HEALTH, "seo"), { now: "watch", can: ["on", "watch", "off"] });
  assert.throws(() => editConfig(text, [set("security", "watch")]), /can't be set to watch/);
});

test("a site whose setup writes nothing gets one piece a week when switched on", () => {
  const zero = parse(text);
  zero.repos[HEALTH].content!.perWeek = 0;
  const raw = perWeek(text, HEALTH, 0);
  assert.deepEqual(parse(raw), zero);
  assert.equal(areaModes(zero, HEALTH, "seo").now, "watch");
  assert.equal(parse(editConfig(raw, [set("seo", "on")])).repos[HEALTH].content!.perWeek, 1);
});

test("a setup for an area that watches asks for it on; a new one starts by watching", () => {
  const edit = { kind: "setup" as const, repo: "me/app", area: "seo" as const, details: "" };
  assert.match(setupIssue(edit).body, /Start careful/);
  const on = setupIssue({ ...edit, on: true }).body;
  assert.match(on, /asked for it on.*`perWeek` to 1/);
  assert.doesNotMatch(on, /Start careful/);
});

test("a setup is filed once, from the owner's account, for the owner to merge", async () => {
  const seen: string[][] = [];
  const open = [{ title: "Managed apps: set up seo for me/app", url: "u1" }, { title: "Managed apps: set up nonsense for me/app", url: "u2" }, { title: "Something else", url: "u3" }];
  const deps = { self: "me/isobot", gh: async (args: string[]) => {
    seen.push(args);
    if (args[1] === "list") return JSON.stringify(open);
    if (args.join(" ").includes("parity")) throw new Error("rate limited");
    return "Creating issue\nhttps://github.com/me/isobot/issues/9\n";
  } };
  assert.deepEqual(await openSetups(deps), [{ repo: "me/app", area: "seo", url: "u1" }]);
  assert.ok(seen[0].includes("@me"));
  const setup = (area: "seo" | "aso" | "parity") => ({ kind: "setup" as const, repo: "me/app", area, details: "id 123" });
  const r = await fileSetups(deps, [setup("seo"), setup("aso"), setup("parity")], "isobot:ready");
  assert.deepEqual(r.filed.map(f => f.url), ["u1", "https://github.com/me/isobot/issues/9"]);
  assert.deepEqual([r.failed.map(f => f.area), r.error], [["parity"], "rate limited"]);
  const created = seen.find(a => a[1] === "create")!;
  assert.match(created.join(" "), /set up aso for me\/app.*id 123.*--label isobot:ready/s);
  assert.ok(!created.join(" ").includes("isobot:auto"), "isobot opens the PR and the owner merges it");
});
