import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { RunnerConfig, TrainConfig } from "./config.js";
import type { DeviceLease, Devices, DeviceSpec } from "./devices.js";
import { archivedApp, gateDecision, gatedFile, gateRecords, GateRunner, lastGatePass, recordGate, type GateRecord } from "./gate.js";
import { Store } from "./store.js";
import { testConfig } from "./testing.js";
import { shipSteps, verifyArchiveCommand } from "./train.js";

const REPO = "isolated-tech/Thumble";
const [OWNER, NAME] = REPO.split("/");
const PATHS = ["apps/mobile/", "packages/controller/", "package-lock.json"];
const record = (sha: string, ok: boolean): GateRecord => ({ sha, ok, ms: 1000, at: "2026-12-21T12:00:00Z", trigger: "train" });

test("gated files are path prefixes; a prefix without a slash is a file or a folder", () => {
  assert.ok(gatedFile("apps/mobile/src/App.tsx", PATHS));
  assert.ok(gatedFile("package-lock.json", PATHS));
  assert.ok(gatedFile("packages/controller", ["packages/controller"]));
  assert.ok(gatedFile("packages/controller/x.js", ["packages/controller"]));
  assert.ok(!gatedFile("packages/controller-tools/x.js", ["packages/controller"]));
  assert.ok(!gatedFile("apps/website/index.html", PATHS));
  assert.ok(!gatedFile("apps/mobile-old/x", PATHS));
});

test("the gate runs when gated files changed since its last pass, and otherwise says which pass covers the build", async () => {
  const gate = { command: "smoke", paths: PATHS };
  const changed = (files: string[]) => async (from: string, to: string) => { assert.deepEqual([from, to], ["pass1", "head"]); return files; };
  assert.deepEqual(await gateDecision(gate, [], "head", changed([])), { run: true, reason: "no gate pass on record" });
  const records = [record("pass1", true), record("fail2", false)];
  assert.equal(lastGatePass(records)!.sha, "pass1", "a failed run doesn't move the last pass");
  assert.deepEqual(await gateDecision(gate, records, "head", changed(["apps/website/a.html", "README.md"])),
    { run: false, reason: "no gated files changed since the last pass at pass1", coveredBy: "pass1" });
  const run = await gateDecision(gate, records, "head", changed(["apps/mobile/src/a.ts", "package-lock.json", "apps/website/a.html"]));
  assert.equal(run.run, true);
  assert.equal(run.reason, "2 gated files changed since the last pass at pass1 (apps/mobile/src/a.ts, package-lock.json)");
  assert.deepEqual(await gateDecision(gate, records, "pass1"), { run: false, reason: "passed at pass1 already", coveredBy: "pass1" });
  assert.equal((await gateDecision({ command: "smoke" }, records, "head", changed([]))).run, true, "without paths, every ship");
  const lost = await gateDecision(gate, records, "head", async () => { throw new Error("bad object pass1"); });
  assert.equal(lost.run, true, "when the diff fails, the gate runs");
  assert.match(lost.reason, /can't compare with pass1: bad object pass1/);
});

test("gate records keep the newest 50", () => {
  const store = new Store(":memory:");
  for (let i = 0; i < 55; i++) recordGate(store, OWNER, NAME, record(`sha${i}`, i % 2 === 0));
  const records = gateRecords(store, OWNER, NAME);
  assert.equal(records.length, 50);
  assert.equal(records.at(-1)!.sha, "sha54");
});

function fakeDevices(fail = false) {
  const leases: { id: string; spec: DeviceSpec; released: boolean; held: number }[] = [];
  const devices: Devices = {
    cleanupStale: async () => {},
    lease: async (id, spec) => {
      const entry = { id, spec, released: false, held: 0 };
      leases.push(entry);
      const env: Record<string, string> = {};
      const lease: DeviceLease = {
        env, platforms: ["ios"], describe: () => "",
        ensure: async () => { if (fail) throw new Error("no iOS slot in 60 min"); env.ISOBOT_IOS_SIMULATOR = "SIM-UDID"; return ["booted"]; },
        hold: () => { entry.held++; return () => { entry.held--; }; },
        use: async (_p, fn) => fn(),
        release: async () => { entry.released = true; },
      };
      return lease;
    },
  };
  return { devices, leases };
}

test("a device gate leases the repo's simulator, runs with it, records the result and always gives the device back", async () => {
  const config: RunnerConfig = testConfig();
  config.repos = { [REPO]: { checks: ["x"], devices: { ios: { deviceType: "iPhone 17" }, android: { avd: "a" } } } };
  const store = new Store(":memory:");
  const { devices, leases } = fakeDevices();
  const runs: { cwd: string; command: string; env?: Record<string, string> }[] = [];
  const work = mkdtempSync(path.join(tmpdir(), "isobot-gate-"));
  const archive = path.join(work, "Thumble.xcarchive");
  mkdirSync(path.join(archive, "Products/Applications/Thumble.app"), { recursive: true });
  let ok = true;
  const runner = new GateRunner({
    config, store, devices, now: () => new Date("2026-12-21T12:00:00Z"),
    run: async (cwd, command, _t, env) => { runs.push({ cwd, command, env }); return { ok, output: ok ? "passed" : "launch pass 1 failed" }; },
    outputDir: (owner, repo, label) => `/logs/gate/${owner}-${repo}/${label}`,
  });
  const gate = { command: "node tools/mobile/ios-smoke.mjs", device: "ios" as const };
  const result = await runner.run(OWNER, NAME, gate, { sha: "abc", dir: "/work/ship", trigger: "train", version: "1.1.2", build: "202612211200",
    env: { ISOBOT_VERSION: "1.1.2" }, archive });
  assert.equal(result.ok, true);
  assert.deepEqual(leases.map(l => [l.id, l.spec, l.released, l.held]), [["gate-Thumble-1.1.2-202612211200", { ios: { deviceType: "iPhone 17" } }, true, 0]],
    "only the iOS device, released, no hold left");
  assert.deepEqual(runs[0].env, { ISOBOT_VERSION: "1.1.2", ISOBOT_GATE_OUTPUT: "/logs/gate/isolated-tech-Thumble/1.1.2-202612211200", ISOBOT_COMMIT: "abc",
    ISOBOT_ARCHIVE_APP: path.join(archive, "Products/Applications/Thumble.app"), ISOBOT_IOS_SIMULATOR: "SIM-UDID" });
  assert.equal(runs[0].cwd, "/work/ship");
  ok = false;
  await runner.run(OWNER, NAME, gate, { sha: "def", dir: "/work/ship", trigger: "production" });
  assert.deepEqual(gateRecords(store, OWNER, NAME).map(r => [r.sha, r.ok, r.trigger]), [["abc", true, "train"], ["def", false, "production"]]);
  rmSync(work, { recursive: true, force: true });

  const busy = fakeDevices(true);
  const blocked = await new GateRunner({ config, store, devices: busy.devices, run: async () => ({ ok: true, output: "" }), outputDir: () => "/o" })
    .run(OWNER, NAME, gate, { sha: "ghi", dir: "/w", trigger: "train" });
  assert.equal(blocked.ok, false);
  assert.match(blocked.output, /the gate couldn't run: no iOS slot in 60 min/);
  assert.equal(busy.leases[0].released, true);
});

test("archivedApp finds the .app in an archive", () => {
  assert.equal(archivedApp("/nonexistent.xcarchive"), null);
});

const darwin = process.platform === "darwin";

function repoWithArchive(plist: Record<string, string>) {
  const dir = mkdtempSync(path.join(tmpdir(), "isobot-verify-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
  git("init", "-q");
  writeFileSync(path.join(dir, "package-lock.json"), "{\"lockfileVersion\":3}\n");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x");
  const app = path.join(dir, "out", "Thumble.xcarchive", "Products", "Applications", "Thumble.app");
  mkdirSync(app, { recursive: true });
  const info = path.join(app, "Info.plist");
  writeFileSync(info, "<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict/></plist>");
  for (const [key, value] of Object.entries(plist)) execFileSync("plutil", ["-insert", key, "-string", value, info]);
  return { dir, git, archive: path.join(dir, "out", "Thumble.xcarchive"), sha: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}"),
    lock: execFileSync("shasum", ["-a", "256", path.join(dir, "package-lock.json")], { encoding: "utf8" }).split(" ")[0] };
}

const THUMBLE: TrainConfig = {
  appId: "6826421489", scheme: "Thumble", everyHours: 24, holdMinutes: 60,
  expo: { dir: "apps/mobile", provenance: {
    env: { commit: "THUMBLE_RELEASE_COMMIT", tree: "THUMBLE_RELEASE_TREE", lock: "THUMBLE_RELEASE_LOCK_SHA256" },
    plist: { commit: "ThumbleSourceCommit", tree: "ThumbleSourceTree", lock: "ThumbleLockSHA256" },
  } },
};

test("prebuild gets the shipped commit, its tree and the lockfile hash in the plugin's environment", { skip: !darwin }, () => {
  const r = repoWithArchive({});
  try {
    const prebuild = shipSteps(THUMBLE).find(s => s.name === "prebuild")!.command;
    // Run it with `npx expo prebuild …` swapped for printing the environment, from the app's folder.
    mkdirSync(path.join(r.dir, "apps/mobile"), { recursive: true });
    const probe = prebuild.replace(/npx expo prebuild .*$/, "env");
    const out = spawnSync("sh", ["-c", probe], { cwd: path.join(r.dir, "apps/mobile"), encoding: "utf8", env: { PATH: process.env.PATH!, ISOBOT_COMMIT: r.sha, GIT_CONFIG_GLOBAL: "/dev/null" } }).stdout;
    assert.match(out, new RegExp(`^THUMBLE_RELEASE_COMMIT=${r.sha}$`, "m"));
    assert.match(out, new RegExp(`^THUMBLE_RELEASE_TREE=${r.tree}$`, "m"));
    assert.match(out, new RegExp(`^THUMBLE_RELEASE_LOCK_SHA256=${r.lock}$`, "m"));
    assert.match(out, /^LANG=en_US\.UTF-8$/m);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test("the archive check passes on matching version and provenance, and names what differs", { skip: !darwin }, () => {
  const good = (r: ReturnType<typeof repoWithArchive>) => ({ ThumbleSourceCommit: r.sha, ThumbleSourceTree: r.tree, ThumbleLockSHA256: r.lock });
  const check = (plist: (r: ReturnType<typeof repoWithArchive>) => Record<string, string>, train = THUMBLE, commit?: string) => {
    const r = repoWithArchive({ CFBundleShortVersionString: "1.1.2", CFBundleVersion: "202612211200" });
    try {
      for (const [key, value] of Object.entries(plist(r))) execFileSync("plutil", ["-insert", key, "-string", value, path.join(archivedApp(r.archive)!, "Info.plist")]);
      const result = spawnSync("sh", ["-c", verifyArchiveCommand(train, r.archive)], { cwd: r.dir, encoding: "utf8",
        env: { PATH: process.env.PATH!, ISOBOT_VERSION: "1.1.2", ISOBOT_BUILD_NUMBER: "202612211200", ISOBOT_COMMIT: commit ?? r.sha, GIT_CONFIG_GLOBAL: "/dev/null" } });
      return { status: result.status, out: `${result.stdout}${result.stderr}` };
    } finally {
      rmSync(r.dir, { recursive: true, force: true });
    }
  };
  assert.equal(check(good).status, 0, check(good).out);
  const missing = check(() => ({}));
  assert.notEqual(missing.status, 0);
  assert.match(missing.out, /verify archive: ThumbleSourceCommit is '', expected '[0-9a-f]{40}'/);
  const wrongLock = check(r => ({ ...good(r), ThumbleLockSHA256: "0".repeat(64) }));
  assert.match(wrongLock.out, /ThumbleLockSHA256 is '0{64}'/);
  const otherCommit = check(good, THUMBLE, "f".repeat(40));
  assert.match(otherCommit.out, /the checkout's commit is '[0-9a-f]{40}', expected 'f{40}'/);
  // Without provenance, only the version and build number are checked.
  assert.equal(check(() => ({}), { ...THUMBLE, expo: { dir: "apps/mobile" } }).status, 0);
  const r = repoWithArchive({ CFBundleShortVersionString: "1.1.1", CFBundleVersion: "2" });
  try {
    const result = spawnSync("sh", ["-c", verifyArchiveCommand({ ...THUMBLE, expo: {} }, r.archive)], { cwd: r.dir, encoding: "utf8",
      env: { PATH: process.env.PATH!, ISOBOT_VERSION: "1.1.2", ISOBOT_BUILD_NUMBER: "202612211200" } });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /CFBundleShortVersionString is '1\.1\.1', expected '1\.1\.2'/);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});
