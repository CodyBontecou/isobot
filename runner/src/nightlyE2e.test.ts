import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { validateConfig } from "./config.js";
import { TransientError } from "./errors.js";
import type { DeviceLease, DeviceSpec, Platform } from "./devices.js";
import { E2E_NIGHTLY_LABEL, E2E_NIGHTLY_MARKER, listTests, nightOf, nightlySettings, NightlyE2e } from "./nightlyE2e.js";
import type { CheckReport } from "./policy.js";
import { Store } from "./store.js";
import { FakeGitHub, testConfig } from "./testing.js";

const REPO = "codybontecou/health-md";
const ios = (id: string) => `# ${id}\nversion: 2\nrequires:\n  platform: ios\nsteps:\n  - launch:\n      ios:\n        app: com.example.app\n`;
const android = (id: string) => ios(id).replace("platform: ios", "platform: android");
const TESTS: Record<string, string> = {
  ".argent/e2e/export.yaml": ios("export"),
  ".argent/e2e/sync.yaml": ios("sync"),
  ".argent/e2e/android-share.yaml": android("share"),
  ".argent/e2e/planted-lock.yaml": `${ios("lock")}  - script: rm -rf /tmp/x\n`,
  ".argent/e2e/desktop.yaml": "version: 2\nrequires:\n  platform: chromium\nsteps: []\n",
};

interface Setup {
  failing?: Set<string>;
  /** ensure() refuses this platform, as a full budget or devicepool would. */
  noDevice?: Platform;
  setupFails?: boolean;
  enabled?: boolean;
  config?: Record<string, unknown>;
  when?: Date;
  tests?: Record<string, string>;
}

function setup(o: Setup = {}) {
  const config = testConfig();
  for (const policy of Object.values(config.repos)) delete policy.e2eNightly;
  config.repos[REPO].devices = { ios: { deviceType: "iPhone 17" }, android: { avd: "isobot-api35" } };
  config.repos[REPO].e2eNightly = {
    enabled: o.enabled ?? true, platforms: ["ios"], hour: 3,
    setup: { ios: ["xcodebuild build -scheme App -destination \"id=$ISOBOT_IOS_SIMULATOR\"", "xcrun simctl install \"$ISOBOT_IOS_SIMULATOR\" build/App.app"] },
    ...o.config,
  };
  const store = new Store(":memory:");
  const github = new FakeGitHub();
  const posted: string[] = [];
  const commands: { command: string; env?: Record<string, string>; sandbox: boolean; timeoutMs?: number }[] = [];
  const leases: { jobId: string; spec: DeviceSpec; ensured: Platform[]; held: Platform[]; released: boolean }[] = [];
  const workspaces: string[] = [];
  let now = o.when ?? new Date(2026, 11, 8, 3, 5);
  const tests = o.tests ?? TESTS;
  const nightly = new NightlyE2e({
    config, store, github,
    repo: () => ({
      sync: async () => "c".repeat(40),
      checkoutAt: async (_sha, name) => { workspaces.push(name); return `/w/${name}`; },
      removeWorkspace: async name => { workspaces.splice(workspaces.indexOf(name), 1); },
    }),
    devices: {
      boots: () => true,
      lease: async (jobId, spec) => {
        const entry = { jobId, spec, ensured: [] as Platform[], held: [] as Platform[], released: false };
        leases.push(entry);
        const lease: DeviceLease = {
          env: { ISOBOT_IOS_SIMULATOR: "SIM-1" }, platforms: Object.keys(spec) as Platform[], describe: () => "",
          ensure: async platforms => {
            if (o.noDevice && platforms.includes(o.noDevice)) throw new TransientError("no room for a iOS simulator on this Mac in 30 minutes: interactive session waiting");
            entry.ensured.push(...platforms);
            return [];
          },
          hold: platforms => { entry.held.push(...platforms); return () => undefined; },
          use: async (_p, fn) => fn(),
          release: async () => { entry.released = true; },
        };
        return lease;
      },
    },
    checks: async (_cwd, list, options): Promise<CheckReport> => {
      const command = list.join(" && ");
      commands.push({ command, env: options.env, sandbox: options.sandbox, timeoutMs: options.timeoutMs });
      now = new Date(now.getTime() + 60_000);
      const failed = (o.setupFails && command.startsWith("xcodebuild")) || [...o.failing ?? []].some(t => command.includes(t));
      return { configured: true, passed: !failed, results: [{ command, ok: !failed, output: failed ? `step 3: await-ui-element timed out\nFAIL ${command}` : "PASS" }] };
    },
    notify: async text => { posted.push(text); },
    now: () => now,
    outRoot: mkdtempSync(path.join(tmpdir(), "nightly-test-")),
    listTests: () => Object.keys(tests).sort(),
    read: (_ws, file) => tests[file],
  });
  return { nightly, config, store, github, posted, commands, leases, workspaces, setNow: (d: Date) => { now = d; } };
}

test("nightOf: the night a run belongs to, inside its window only", () => {
  assert.equal(nightOf(new Date(2026, 11, 8, 3, 0), 3), "2026-12-08");
  assert.equal(nightOf(new Date(2026, 11, 8, 6, 59), 3), "2026-12-08");
  assert.equal(nightOf(new Date(2026, 11, 8, 7, 0), 3), null);
  assert.equal(nightOf(new Date(2026, 11, 8, 2, 59), 3), null);
  // A window that crosses midnight is still one night.
  assert.equal(nightOf(new Date(2026, 11, 8, 23, 30), 23), "2026-12-08");
  assert.equal(nightOf(new Date(2026, 11, 9, 1, 0), 23), "2026-12-08");
});

test("nightlySettings defaults to the repository's device platforms and the documented limits", () => {
  const s = nightlySettings({ enabled: true }, { ios: { deviceType: "iPhone 17" } });
  assert.deepEqual(s.platforms, ["ios"]);
  assert.equal(s.hour, 3);
  assert.equal(s.testTimeoutMs, 10 * 60_000);
  assert.equal(s.maxMs, 180 * 60_000);
  assert.equal(s.deviceWaitMs, 30 * 60_000);
  assert.deepEqual(nightlySettings({ platforms: ["android"] }, { ios: { deviceType: "iPhone 17" } }).platforms, [], "a platform without a device is dropped");
});

test("listTests walks .argent/e2e with the same rules as a PR's tests", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "nightly-list-"));
  mkdirSync(path.join(dir, ".argent/e2e/ios"), { recursive: true });
  mkdirSync(path.join(dir, ".argent/e2e/fixtures"), { recursive: true });
  for (const f of ["b.yaml", "a.yaml", "ios/nested.yaml", "fixtures/data.yaml", "suite.config.yaml", "bad name.yaml", "notes.md"]) {
    writeFileSync(path.join(dir, ".argent/e2e", f), "x");
  }
  assert.deepEqual(listTests(dir), [".argent/e2e/a.yaml", ".argent/e2e/b.yaml", ".argent/e2e/ios/nested.yaml"]);
});

test("off by default: a repository needs e2eNightly.enabled", () => {
  const { nightly } = setup({ enabled: false });
  assert.equal(nightly.enabled(), false);
  assert.deepEqual(nightly.repos(), []);
});

test("a failing night opens one labelled issue with the output tail and the reproduce command", async () => {
  const t = setup({ failing: new Set(["sync.yaml"]) });
  const report = await t.nightly.tick();
  assert.ok(report);
  assert.equal(report.status, "failing");
  // Background devices from the runner's own lease, only the platforms this night runs, released at the end.
  assert.equal(t.leases.length, 1);
  assert.equal(t.leases[0].jobId, "nightly-health-md");
  assert.deepEqual(Object.keys(t.leases[0].spec), ["ios"]);
  assert.deepEqual(t.leases[0].held, ["ios"]);
  assert.equal(t.leases[0].released, true);
  assert.deepEqual(t.workspaces, [], "the checkout is removed");
  // Setup, then one sandboxed run per test with the device's id; the chromium and Android tests aren't run or refused.
  assert.ok(t.commands.every(c => c.sandbox && c.env?.ISOBOT_IOS_SIMULATOR === "SIM-1"));
  assert.match(t.commands[0].command, /^xcodebuild build/);
  const runs = t.commands.slice(1).map(c => c.command);
  assert.equal(runs.length, 2);
  assert.match(runs[0], /^argent e2e run '\.argent\/e2e\/export\.yaml' --platform ios --device "\$ISOBOT_IOS_SIMULATOR" --output '/);
  assert.ok(!runs.some(c => c.includes("planted-lock") || c.includes("desktop") || c.includes("android-share")));
  assert.ok(!report.out.startsWith("/w/"), "evidence stays outside the checkout");
  assert.deepEqual(report.runs.map(r => [r.test, r.ok, Boolean(r.refused)]), [
    [".argent/e2e/export.yaml", true, false],
    [".argent/e2e/planted-lock.yaml", false, true],
    [".argent/e2e/sync.yaml", false, false],
  ]);

  const issues = [...t.github.issues.values()];
  assert.equal(issues.length, 1);
  const [issue] = issues;
  assert.deepEqual(issue.labels, [E2E_NIGHTLY_LABEL]);
  assert.equal(issue.title, "Nightly e2e: 1 failure on main");
  assert.ok(issue.body.includes(E2E_NIGHTLY_MARKER));
  assert.ok(issue.body.includes(`argent e2e run '.argent/e2e/sync.yaml' --platform ios --device "$ISOBOT_IOS_SIMULATOR"`));
  assert.ok(issue.body.includes("await-ui-element timed out"));
  assert.ok(issue.body.includes("xcrun simctl install"), "the setup commands are part of the reproduction");
  assert.match(issue.body, /planted-lock\.yaml`: it has a `script:` step/);
  assert.equal(report.issue, issue.url);
  // Triage leaves isobot's own report alone.
  assert.ok(t.store.isSeen("triage", `github:${REPO}#${issue.number}`.toLowerCase()));
  assert.equal(t.posted.length, 1);
  assert.match(t.posted[0], /❌ \*\*Nightly e2e\*\* · codybontecou\/health-md at cccccccc: 1 of 2 tests passed; 1 refused/);
});

test("beforeEach runs before every test that runs, and a failing one doesn't stop the test", async () => {
  const clear = 'argent run clear-app-data --udid "$ISOBOT_IOS_SIMULATOR" --bundleId com.example.app';
  const t = setup({ config: { beforeEach: { ios: [clear] } }, failing: new Set(["sync.yaml", "clear-app-data"]) });
  const report = await t.nightly.tick();
  assert.deepEqual(t.commands.slice(1).map(c => c.command === clear ? "clear" : c.command.match(/e2e\/([\w-]+)\.yaml/)?.[1]), ["clear", "export", "clear", "sync"]);
  assert.ok(t.commands.every(c => c.sandbox && c.env?.ISOBOT_IOS_SIMULATOR === "SIM-1"));
  assert.deepEqual(report!.runs.filter(r => !r.refused).map(r => r.ok), [true, false]);
  assert.ok([...t.github.issues.values()][0].body.includes(clear), "part of the reproduction");
});

test("tests named in skip are left out", async () => {
  const t = setup({ failing: new Set(["sync.yaml"]) });
  t.config.repos[REPO].e2eNightly!.skip = ["sy*"];
  const report = await t.nightly.tick();
  assert.equal(report?.status, "green");
  assert.ok(!report?.runs.some(r => r.test.includes("sync")));
  t.config.repos[REPO].e2eNightly!.skip = ["a/b.yaml"];
  assert.throws(() => validateConfig(t.config), /e2eNightly\.skip must list test names/);
});

test("once a night: the next look in the window does nothing; the next night updates the same issue", async () => {
  const t = setup({ failing: new Set(["sync.yaml"]) });
  await t.nightly.tick();
  t.setNow(new Date(2026, 11, 8, 4, 0));
  assert.equal(await t.nightly.tick(), null);
  t.setNow(new Date(2026, 11, 8, 12, 0));
  assert.equal(await t.nightly.tick(), null, "outside the window");

  t.setNow(new Date(2026, 11, 9, 3, 1));
  // Same issue, new body, and one comment naming what newly broke.
  const again = setupSharing(t, new Set(["sync.yaml", "export.yaml"]));
  const report = await again.tick();
  assert.equal(report?.status, "failing");
  assert.equal(t.github.issues.size, 1);
  const [issue] = [...t.github.issues.values()];
  assert.equal(issue.title, "Nightly e2e: 2 failures on main");
  const comments = t.github.comments.filter(c => c.key === `${REPO}#${issue.number}`);
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /Newly failing: `\.argent\/e2e\/export\.yaml`/);
});

/** A second NightlyE2e over the same store and GitHub, with a different set of failing tests. */
function setupSharing(t: ReturnType<typeof setup>, failing: Set<string>) {
  const fresh = setup({ failing, when: new Date(2026, 11, 9, 3, 1) });
  return new NightlyE2e({
    ...(fresh.nightly as unknown as { deps: ConstructorParameters<typeof NightlyE2e>[0] }).deps,
    store: t.store, github: t.github, config: t.config,
  });
}

test("a green night closes the issue", async () => {
  const t = setup({ failing: new Set(["sync.yaml"]) });
  await t.nightly.tick();
  const green = setupSharing(t, new Set());
  const report = await green.tick();
  assert.equal(report?.status, "green");
  const [issue] = [...t.github.issues.values()];
  assert.equal(issue.state, "closed");
  assert.match(t.github.comments.at(-1)!.body, /Every e2e test passed/);
});

test("no device in time: the night is skipped cleanly, the issue untouched", async () => {
  const t = setup({ failing: new Set(["sync.yaml"]) });
  await t.nightly.tick();
  const bodyBefore = [...t.github.issues.values()][0].body;
  const fresh = setup({ noDevice: "ios", when: new Date(2026, 11, 9, 3, 1) });
  const skipped = new NightlyE2e({ ...(fresh.nightly as unknown as { deps: ConstructorParameters<typeof NightlyE2e>[0] }).deps, store: t.store, github: t.github, config: t.config });
  const report = await skipped.tick();
  assert.equal(report?.status, "skipped");
  assert.equal(fresh.commands.length, 0, "nothing ran: no setup, no tests");
  assert.equal(fresh.leases[0].released, true);
  const [issue] = [...t.github.issues.values()];
  assert.equal(issue.state, "open");
  assert.equal(issue.body, bodyBefore);
  assert.match(fresh.posted[0], /⏭️ .*ios skipped: no room for a iOS simulator.*Skipped tonight/s);
});

test("a failed setup is a failure, and its platform's tests don't run", async () => {
  const t = setup({ setupFails: true });
  const report = await t.nightly.tick();
  assert.equal(report?.status, "failing");
  assert.equal(t.commands.length, 1);
  assert.equal(report?.runs.length, 0);
  const [issue] = [...t.github.issues.values()];
  assert.match(issue.body, /### ❌ Setup on ios: `xcodebuild build/);
});

test("the overall cap leaves the rest listed as not run", async () => {
  const t = setup({ config: { maxMinutes: 10 } });
  // Each fake command takes a minute; setup plus the first test pass, then the clock jumps past the cap.
  const deps = (t.nightly as unknown as { deps: { checks: (...a: unknown[]) => Promise<CheckReport>; now: () => Date } }).deps;
  const inner = deps.checks;
  let calls = 0;
  deps.checks = async (...args: unknown[]) => {
    const result = await inner(...args);
    if (++calls === 2) t.setNow(new Date(deps.now().getTime() + 20 * 60_000));
    return result;
  };
  const report = await t.nightly.tick();
  assert.equal(report?.status, "partial");
  assert.deepEqual(report?.notRun, [".argent/e2e/planted-lock.yaml", ".argent/e2e/sync.yaml"]);
  assert.equal(t.github.issues.size, 0, "no failures, no issue");
});

test("the config refuses a nightly run without devices for its platforms", () => {
  const config = testConfig();
  config.repos[REPO].devices = { ios: { deviceType: "iPhone 17" } };
  config.repos[REPO].e2eNightly = { enabled: true, platforms: ["android"] };
  assert.throws(() => validateConfig(config), /e2eNightly runs android but the repository's devices have no android/);
  config.repos[REPO].e2eNightly = { enabled: true, hour: 25 };
  assert.throws(() => validateConfig(config), /e2eNightly\.hour must be 0-23/);
  config.repos[REPO].e2eNightly = { enabled: true, setup: { ios: "make install" as unknown as string[] } };
  assert.throws(() => validateConfig(config), /e2eNightly\.setup\.ios must be a list of commands/);
  config.repos[REPO].e2eNightly = { enabled: true, hour: 2, setup: { ios: ["make install"] } };
  validateConfig(config);
});
