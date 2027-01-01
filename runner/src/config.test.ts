import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { applyLiveConfig, areaOn, applyRunnerLimits, buildsSetting, cloudRepos, configChange, configuredRepos, contentPolicy, loadConfig, loadEnvironment, policyFor, SWITCHABLE, validateConfig, type RunnerConfig } from "./config.js";
import { exampleConfig } from "./testing.js";

test("the shipped config is valid and lets every app repo merge behind its checks", () => {
  const config = loadConfig();
  const repos = configuredRepos(config);
  assert.ok(repos.length >= 7);
  for (const { owner, repo } of repos) {
    const policy = policyFor(config, `${owner}/${repo}`);
    assert.ok(policy.checks.length > 0);
    // Tether has no tests and no GitHub CI: the runner's build checks are its only gate, so it merges only the
    // owner's own work and never anyone else's.
    if (`${owner}/${repo}` === "isolated-tech/tether") {
      assert.equal(policy.autonomy, "pr");
      assert.equal(policy.ownerAutonomy, "merge");
      assert.equal(policy.requireCi, false);
      continue;
    }
    // An app the owner merges themselves: every app added in `runner managed` starts here (Loupecut too). Promote one
    // once its isobot PRs need no changes.
    if (repo !== "isobot" && policy.autonomy === "pr") {
      assert.equal(policy.ownerAutonomy ?? policy.autonomy, "pr");
      assert.ok(policy.requireCi);
      continue;
    }
    // isobot itself merges only the owner's own work (isobot:auto added by the owner); anything else waits for them.
    assert.equal(policy.autonomy, repo === "isobot" ? "pr" : "merge");
    if (repo === "isobot") assert.equal(policy.ownerAutonomy, "merge");
    assert.ok(policy.requireCi);
  }
  assert.equal(config.discordCategories["gitsync.md"], "codybontecou/GitSync.md");
  assert.equal(config.discordCategories["whereday"], "codybontecou/whereday");
});

test("repos not listed in the config are off", () => {
  const config = exampleConfig();
  assert.equal(policyFor(config, "someone/else").autonomy, "off");
  assert.equal(policyFor(config, "CODYBONTECOU/TIME.MD").autonomy, "merge");
});

test("per-repo policy extends protected paths and overrides release", () => {
  const config = loadConfig();
  config.repos["codybontecou/time.md"] = { protectedPaths: ["db/**"], release: { onMerge: ["make deploy"], onShip: [] } };
  const policy = policyFor(config, "codybontecou/time.md");
  assert.ok(policy.protectedPaths.includes("**/REVIEW.md"));
  assert.ok(policy.protectedPaths.includes("db/**"));
  assert.deepEqual(policy.release.onMerge, ["make deploy"]);
});

test("merge autonomy without checks is rejected", () => {
  const config: RunnerConfig = loadConfig();
  config.repos["codybontecou/time.md"] = { autonomy: "merge" };
  assert.throws(() => validateConfig(config), /needs at least one check command/);
  config.repos["codybontecou/time.md"] = { autonomy: "merge", checks: ["make test"] };
  assert.doesNotThrow(() => validateConfig(config));
});

test("beta post settings are checked", () => {
  const config: RunnerConfig = exampleConfig();
  config.betas = { everyMinutes: 1 };
  assert.throws(() => validateConfig(config), /betas\.everyMinutes/);
  config.betas = {};
  config.repos["codybontecou/time.md"].betas = { channelId: "general" };
  assert.throws(() => validateConfig(config), /betas\.channelId must be a Discord channel id/);
  config.repos["codybontecou/time.md"].betas = { channelId: "1498086728475480226", appId: "6754865693", packageName: "not a package" };
  assert.throws(() => validateConfig(config), /betas\.packageName/);
  config.repos["codybontecou/time.md"].betas = { channelId: "1498086728475480226", appId: "6754865693", joinUrl: "https://testflight.apple.com/join/abc" };
  assert.doesNotThrow(() => validateConfig(config));
});

test("Prompt Tree ships on, and its settings are checked", () => {
  const config: RunnerConfig = loadConfig();
  assert.equal(config.tree?.enabled, true);
  assert.doesNotThrow(() => validateConfig(config));
  config.tree = { enabled: true, pollSeconds: 2 };
  assert.throws(() => validateConfig(config), /tree\.pollSeconds must be 5-3600/);
  config.tree = { enabled: "yes" as unknown as boolean };
  assert.throws(() => validateConfig(config), /tree\.enabled/);
  config.tree = { enabled: true, pollSeconds: 15, claudeDiffs: false };
  assert.doesNotThrow(() => validateConfig(config));
});

test("unknown autonomy levels are rejected", () => {
  const config = loadConfig();
  config.repos["codybontecou/time.md"] = { autonomy: "yolo" as never };
  assert.throws(() => validateConfig(config), /unknown autonomy/);
});

test("environment requires a GitHub token and HTTPS Pi URL", () => {
  assert.throws(() => loadEnvironment({}), /GITHUB_TOKEN/);
  assert.throws(() => loadEnvironment({ GITHUB_TOKEN: "t", ISOBOT_PI_URL: "http://pi.example.com" }), /HTTPS/);
  assert.throws(() => loadEnvironment({ GITHUB_TOKEN: "t", ISOBOT_HEARTBEAT_URL: "http://hc.example/ping" }), /HEARTBEAT_URL must use HTTPS/);
  assert.equal(loadEnvironment({ GITHUB_TOKEN: "t", ISOBOT_HEARTBEAT_URL: " https://hc.example/ping " }).heartbeatUrl, "https://hc.example/ping");
  assert.equal(loadEnvironment({ GITHUB_TOKEN: "t" }).heartbeatUrl, undefined);
  assert.equal(loadEnvironment({ GITHUB_TOKEN: "t", ISOBOT_RUNNER_ID: " mac mini " }).runnerId, "mac-mini");
  assert.match(loadEnvironment({ GITHUB_TOKEN: "t" }).runnerId, /^[\w.-]+$/);
  assert.equal(loadEnvironment({ GITHUB_TOKEN: "t" }).role, "primary");
  assert.equal(loadEnvironment({ GITHUB_TOKEN: "t", ISOBOT_RUNNER_ROLE: " Builder " }).role, "builder");
  assert.equal(loadEnvironment({ GITHUB_TOKEN: "t", ISOBOT_RUNNER_ROLE: "builds" }).role, "builder");
  assert.throws(() => loadEnvironment({ GITHUB_TOKEN: "t", ISOBOT_RUNNER_ROLE: "worker" }), /ISOBOT_RUNNER_ROLE/);
  assert.throws(() => loadEnvironment({ GITHUB_TOKEN: "t", ISOBOT_RUNNER_ROLE: "auto" }), /needs ISOBOT_HEARTBEAT_URL/);
  const auto = loadEnvironment({ GITHUB_TOKEN: "t", ISOBOT_RUNNER_ROLE: "auto", ISOBOT_HEARTBEAT_URL: "https://w.example/ping/abc", ISOBOT_LEADER_PREFERRED: "1" });
  assert.equal(auto.role, "auto");
  assert.equal(auto.leaderPreferred, true);
  assert.equal(loadEnvironment({ GITHUB_TOKEN: "t" }).leaderPreferred, false);
  const env = loadEnvironment({ GITHUB_TOKEN: "t", ISOBOT_PI_URL: "https://pi.isolated.tech/", ISOBOT_HOME: "/tmp/x" });
  assert.equal(env.piUrl, "https://pi.isolated.tech");
  assert.equal(env.home, "/tmp/x");
  assert.deepEqual(env.imap, []);
});

test("vox config is validated", () => {
  const ok = { ...loadConfig(), vox: { conversation: "isobot", autoApprove: true } } as RunnerConfig;
  assert.doesNotThrow(() => validateConfig(ok));
  assert.throws(() => validateConfig({ ...ok, vox: { conversation: "../x", autoApprove: true } }), /vox.conversation/);
  assert.throws(() => validateConfig({ ...ok, vox: { conversation: "isobot", autoApprove: "yes" } } as unknown as RunnerConfig), /vox.autoApprove/);
  assert.throws(() => validateConfig({ ...ok, vox: { conversation: "isobot", autoApprove: true, minAutoApproveConfidence: 0 } }), /minAutoApproveConfidence/);
  assert.throws(() => validateConfig({ ...ok, vox: { conversation: "isobot", autoApprove: true, maxProposalsPerNote: 0 } }), /maxProposalsPerNote/);
});

test("App Store config is validated", () => {
  const config = loadConfig();
  assert.equal(config.appStore?.apps["6758960270"], "codybontecou/GitSync.md");
  // appleAds names apps of the shipped list, which this replaces.
  const ok = { ...config, appleAds: undefined, appStore: { apps: { "123456": "codybontecou/vox.md" }, countries: ["us"] } } as RunnerConfig;
  assert.doesNotThrow(() => validateConfig(ok));
  assert.throws(() => validateConfig({ ...ok, appStore: { apps: {}, countries: ["us"] } }), /at least one app/);
  assert.throws(() => validateConfig({ ...ok, appStore: { apps: { "vox": "codybontecou/vox.md" }, countries: ["us"] } }), /numeric App Store id/);
  assert.throws(() => validateConfig({ ...ok, appStore: { apps: { "123456": "vox.md" }, countries: ["us"] } }), /owner\/repo/);
  assert.throws(() => validateConfig({ ...ok, appStore: { apps: { "123456": "codybontecou/vox.md" }, countries: ["USA"] } }), /country codes/);
});

test("ownerAutonomy merge needs checks, like autonomy merge", () => {
  const config = loadConfig();
  config.repos["codybontecou/time.md"] = { autonomy: "pr", ownerAutonomy: "merge", checks: [] };
  assert.throws(() => validateConfig(config), /ownerAutonomy "merge" needs at least one check command/);
  config.repos["codybontecou/time.md"] = { autonomy: "pr", ownerAutonomy: "merge", checks: ["make test"] };
  assert.doesNotThrow(() => validateConfig(config));
});

test("several mailboxes load from numbered IMAP variables, Gmail by default", () => {
  const env = loadEnvironment({
    GITHUB_TOKEN: "t",
    ISOBOT_IMAP_USER: "a@gmail.com", ISOBOT_IMAP_PASSWORD: "abcd efgh ijkl mnop",
    ISOBOT_IMAP_USER_2: "b@example.com", ISOBOT_IMAP_PASSWORD_2: "x", ISOBOT_IMAP_HOST_2: "imap.example.com",
    ISOBOT_IMAP_USER_3: "c@gmail.com",
  });
  assert.deepEqual(env.imap, [
    { host: "imap.gmail.com", port: 993, user: "a@gmail.com", password: "abcdefghijklmnop", mailbox: "INBOX", query: "-from:me (category:primary OR to:isolated.tech)" },
    { host: "imap.example.com", port: 993, user: "b@example.com", password: "x", mailbox: "INBOX", query: "" },
  ], "an account without a password is skipped");
  assert.throws(() => loadEnvironment({ GITHUB_TOKEN: "t", ISOBOT_IMAP_USER: "a@example.com", ISOBOT_IMAP_PASSWORD: "x" }), /ISOBOT_IMAP_HOST/);
});

test("a config that only changes repos or defaults applies in place; anything else needs a restart", () => {
  const running = loadConfig();
  const held = running;
  assert.equal(configChange(running, loadConfig()), "unchanged");

  const added = loadConfig();
  added.repos["codybontecou/new-app"] = { checks: ["npm test"] };
  added.defaults = { ...added.defaults, minReviewConfidence: 0.9 };
  assert.equal(configChange(running, added), "live");
  applyLiveConfig(running, added);
  assert.equal(held, running, "the same object, so every holder sees it");
  assert.ok(configuredRepos(held).some(r => r.repo === "new-app"));
  assert.equal(policyFor(held, "codybontecou/new-app").minReviewConfidence, 0.9);
  assert.equal(configChange(running, added), "unchanged");

  const budget = loadConfig();
  budget.maxConcurrentJobs = running.maxConcurrentJobs + 1;
  assert.equal(configChange(loadConfig(), budget), "restart");
});

test("a repo change that alters what startup wires (a first Play listing) needs a restart", () => {
  const base = loadConfig();
  for (const policy of Object.values(base.repos)) delete (policy as { aso?: unknown }).aso;
  const play = structuredClone(base);
  play.repos["codybontecou/time.md"] = { ...play.repos["codybontecou/time.md"], aso: { appId: "123456789", play: { packageName: "com.example.app" } } as never };
  assert.equal(configChange(base, play), "restart");
});

test("each Mac can set its own job and device limits over the shared config", () => {
  const env = loadEnvironment({ GITHUB_TOKEN: "t", ISOBOT_MAX_CONCURRENT_JOBS: "1", ISOBOT_DEVICES_ANDROID: "0", ISOBOT_PAUSE_ON_BATTERY: "1" });
  assert.deepEqual(env.limits, { maxConcurrentJobs: 1, ios: undefined, android: 0 });
  assert.equal(env.pauseOnBattery, true);
  const config = applyRunnerLimits({ maxConcurrentJobs: 3, deviceBudget: { ios: 1, android: 1, idleMinutes: 10 } } as RunnerConfig, env);
  assert.equal(config.maxConcurrentJobs, 1);
  assert.deepEqual(config.deviceBudget, { ios: 1, android: 0, idleMinutes: 10 });
  const plain = loadEnvironment({ GITHUB_TOKEN: "t" });
  assert.deepEqual(applyRunnerLimits({ maxConcurrentJobs: 3 } as RunnerConfig, plain), { maxConcurrentJobs: 3 });
  assert.equal(plain.pauseOnBattery, false);
  assert.throws(() => loadEnvironment({ GITHUB_TOKEN: "t", ISOBOT_MAX_CONCURRENT_JOBS: "0" }), /ISOBOT_MAX_CONCURRENT_JOBS must be a whole number from 1 to 8/);
  assert.throws(() => loadEnvironment({ GITHUB_TOKEN: "t", ISOBOT_DEVICES_IOS: "two" }), /ISOBOT_DEVICES_IOS/);
});

test("the review block is validated and fills in its defaults", async () => {
  const { reviewLimits, REVIEW_DEFAULTS } = await import("./config.js");
  const config = loadConfig();
  assert.deepEqual(reviewLimits({}), REVIEW_DEFAULTS);
  assert.equal(reviewLimits({ review: { verifiers: 0 } }).verifiers, 0);
  for (const bad of [{ verifiers: 9 }, { security: "sometimes" }, { holdDays: -1 }, { securityMinSeverity: "low" }]) {
    assert.throws(() => validateConfig({ ...config, review: bad as never }), /review\./);
  }
  assert.ok(policyFor(config, "codybontecou/time.md").protectedPaths.includes("**/REVIEW.md"));
});

test("cloudDuties: known duties only, never one that needs a Mac, and moving one applies without a restart", () => {
  const config = loadConfig();
  const next = structuredClone(config);
  next.cloudDuties = ["outcomes", "auto-retry"];
  assert.doesNotThrow(() => validateConfig(next));
  assert.equal(configChange(config, next), "live");
  applyLiveConfig(config, next);
  assert.deepEqual(config.cloudDuties, ["outcomes", "auto-retry"]);
  next.cloudDuties = ["aso"];
  assert.throws(() => validateConfig(next), /"aso" needs a Mac/);
  next.cloudDuties = ["trains"];
  assert.throws(() => validateConfig(next), /xcodebuild/);
  next.cloudDuties = ["triage-ish"];
  assert.throws(() => validateConfig(next), /unknown duty "triage-ish"/);
});

test("the control role leads with the watchdog's lease and builds only when told to", () => {
  const base = { ISOBOT_GITHUB_TOKEN: "t", ISOBOT_HEARTBEAT_URL: "https://w.example/ping/abc" };
  const control = loadEnvironment({ ...base, ISOBOT_RUNNER_ROLE: "control" });
  assert.equal(control.role, "control");
  assert.equal(control.builds, "off");
  assert.equal(loadEnvironment({ ...base, ISOBOT_RUNNER_ROLE: "control", ISOBOT_BUILDS: "on" }).builds, "on");
  assert.equal(loadEnvironment({ ...base, ISOBOT_RUNNER_ROLE: "auto" }).builds, "on");
  assert.equal(loadEnvironment({ ...base, ISOBOT_RUNNER_ROLE: "auto", ISOBOT_BUILDS: "off" }).builds, "off");
  assert.equal(loadEnvironment({ ...base, ISOBOT_RUNNER_ROLE: "auto", ISOBOT_BUILDS: "parity" }).builds, "parity");
  assert.throws(() => loadEnvironment({ ...base, ISOBOT_BUILDS: "sometimes" }), /ISOBOT_BUILDS/);
  assert.throws(() => loadEnvironment({ ISOBOT_GITHUB_TOKEN: "t", ISOBOT_RUNNER_ROLE: "control" }), /needs ISOBOT_HEARTBEAT_URL/);
});

test("time.md is retired: its Discord tickets go to screentime.md, which replaced it", () => {
  const config = loadConfig();
  assert.equal(policyFor(config, "codybontecou/time.md").autonomy, "off");
  assert.equal(config.discordCategories["time.md"], "codybontecou/screentime.md");
});

test("every job device has a command that installs the app (screentime.md had none for iOS, so its tests failed at launch)", () => {
  const missing = Object.entries(loadConfig().repos).flatMap(([name, policy]) =>
    (["ios", "android"] as const).filter(p => policy.devices?.[p] && !policy.devices[p]!.install).map(p => `${name.toLowerCase()} ${p}`));
  assert.deepEqual(missing, []);
});

test("devices.<platform>.builds is checked", () => {
  const withBuilds = (builds: unknown) => {
    const config = loadConfig();
    config.repos["codybontecou/screentime.md"].devices!.ios!.builds = builds as never;
    return () => validateConfig(config);
  };
  assert.doesNotThrow(withBuilds([{ tests: ["a"], install: "make a" }]));
  assert.throws(withBuilds([{ tests: [], install: "make a" }]), /builds needs tests/);
  assert.throws(withBuilds([{ tests: ["a.yaml"], install: "make a" }]), /builds needs tests/);
  assert.throws(withBuilds([{ tests: ["a"], install: " " }]), /builds needs install/);
  assert.throws(withBuilds([{ tests: ["a"], install: "x" }, { tests: ["a"], install: "y" }]), /names a twice/);
});

test("a switched-off area stops acting but keeps its setup", () => {
  const config = loadConfig();
  const name = "codybontecou/health-md";
  delete config.repos[name].off;
  delete config.repos[name].watch;
  const before = structuredClone(config.repos[name]);
  config.repos[name].off = [...SWITCHABLE];
  validateConfig(config);
  const policy = policyFor(config, name);
  for (const key of ["train", "playTrain", "siteAudit", "growth", "parity"] as const) assert.equal(policy[key], undefined, key);
  assert.equal(policy.content!.perWeek, 0, "no new pieces, but filed ones still have their content policy");
  assert.deepEqual([policy.aso!.autonomy, policy.aso!.play!.autonomy, policy.pricing!.autonomy], ["report", "report", "report"], "numbers are still read");
  assert.equal(policy.autonomy, "merge", "builds go on");
  assert.equal(areaOn(config, "CODYBONTECOU/health-md", "security"), false);
  delete config.repos[name].off;
  assert.deepEqual(config.repos[name], before);
  config.repos[name].off = ["seo"];
  config.repos[name].watch = ["seo"];
  assert.throws(() => validateConfig(config), /watch must list areas/);
  delete config.repos[name].watch;
  config.repos[name].off = ["builds" as never];
  assert.throws(() => validateConfig(config), /off must list areas/);
});

test("cloudBuilds: false builds everything on the Macs, and the control container builds nothing", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "isobot-cloud-off-"));
  const file = path.join(dir, "isobot.json");
  const raw = JSON.parse(readFileSync(new URL("../config/isobot.json", import.meta.url), "utf8"));
  const [name] = Object.keys(raw.repos).filter(r => raw.repos[r].content);
  raw.repos[name].executor = raw.repos[name].content.executor = "cloudflare";
  const load = (cloudBuilds: unknown) => {
    writeFileSync(file, JSON.stringify({ ...raw, cloudBuilds }));
    return loadConfig(file);
  };
  try {
    assert.ok(cloudRepos(load(true)).includes(name));
    assert.ok(cloudRepos(load(undefined)).includes(name), "on by default");
    const off = load(false);
    assert.deepEqual(cloudRepos(off), []);
    assert.equal(contentPolicy(policyFor(off, name)).executor, "local");
    assert.throws(() => load("no"), /cloudBuilds must be true or false/);

    for (const builds of ["on", "parity", "auto"] as const) assert.equal(buildsSetting(off, { role: "auto", builds }), "on", builds);
    assert.equal(buildsSetting(off, { role: "auto", builds: "off" }), "off", "a Mac switched off stays off");
    assert.equal(buildsSetting(off, { role: "control", builds: "on" }), "off");
    assert.equal(buildsSetting({}, { role: "control", builds: "on" }), "on");
    assert.equal(buildsSetting({}, { role: "auto", builds: "auto" }), "auto");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
