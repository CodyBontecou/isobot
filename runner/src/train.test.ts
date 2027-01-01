import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { RunnerConfig } from "./config.js";
import type { ReleaseNotes } from "./launch.js";
import { Notifier } from "./notify.js";
import { Store } from "./store.js";
import { FakeGitHub, testConfig } from "./testing.js";
import { GateRunner, gateRecords } from "./gate.js";
import { archiveTarget, compareVersions, isBusy, newestBuildVersion, nextVersion, publishCommand, ReleaseTrain, reservedVersion, shipSteps, stepDuration, testflightCommand, timestampBuildNumber, trainVersion, whatsNew, type AppStatus, type BetaBuild, type TrainDeps } from "./train.js";

const REPO = "codybontecou/vox.md";
const [OWNER, NAME] = REPO.split("/");

/** A fake App Store Connect for the App Store path's submission (phasedRelease.ts): its calls and phased release state. */
function fakeConnect() {
  const asc: string[][] = [];
  const connect = { phased: false, phasedSticks: true, failing: new Set<string>() };
  const fake = async (args: string[]) => {
    asc.push(args);
    const verb = args.slice(0, 3).join(" ");
    if ([...connect.failing].some(f => verb.startsWith(f))) return { ok: false, stdout: "", output: "boom" };
    if (verb.startsWith("builds list")) return { ok: true, stdout: JSON.stringify({ data: [{ id: "build-id-1" }] }), output: "" };
    if (verb.startsWith("versions list")) return { ok: true, stdout: JSON.stringify({ data: [{ id: "version-id-1" }] }), output: "" };
    if (verb === "versions phased-release view") return { ok: true, stdout: JSON.stringify({ data: { id: connect.phased ? "phased-1" : "" } }), output: "" };
    if (verb === "versions phased-release create") { connect.phased = connect.phasedSticks; return { ok: true, stdout: "{}", output: "" }; }
    return { ok: true, stdout: "{}", output: "" };
  };
  return { asc, connect, fake };
}

function setup(status: AppStatus = { version: "3.0", state: "READY_FOR_DISTRIBUTION" }, runnerId?: string, extra: Partial<TrainDeps> = {}) {
  const config: RunnerConfig = testConfig();
  config.repos = {
    [REPO]: { ownerAutonomy: "merge", checks: ["make test"], train: { appId: "6758967337", project: "Voxboard.xcodeproj", scheme: "Voxboard", everyHours: 24, holdMinutes: 60 } },
  };
  const store = new Store(":memory:");
  const github = new FakeGitHub();
  let now = new Date("2026-11-16T12:00:00Z");
  const commands: string[] = [];
  const calls: { cwd: string; command: string; env?: Record<string, string> }[] = [];
  const tags: string[] = [];
  const posted: string[] = [];
  let outcome = { ok: true, output: "uploaded" };
  let failOn: RegExp | null = null;
  let changed: string[] = [];
  const diffs: string[] = [];
  const app = { status };
  let head = "abc123def4567890";
  const { asc, connect, fake } = fakeConnect();
  const notifier = new Notifier({ webhookUrl: "https://discord.test/hook", fetcher: (async (_url: string, init: RequestInit) => {
    posted.push(JSON.parse(String(init.body)).content);
    return new Response(null, { status: 204 });
  }) as typeof fetch });
  const train = new ReleaseTrain({
    config, store, github, notifier, runnerId,
    now: () => now,
    repo: () => ({
      sync: async () => head,
      checkoutAt: async () => "/tmp/isobot-train-test",
      removeWorkspace: async () => {},
      pushTag: async (sha, tag) => { tags.push(`${tag}@${sha}`); },
      changedFiles: async (from, to) => { diffs.push(`${from}..${to}`); return changed; },
    }),
    ...extra,
    run: async (cwd, command, _timeoutMs, env) => {
      commands.push(command);
      calls.push({ cwd, command, env });
      return failOn?.test(command) ? { ok: false, output: `${command}: failed` } : outcome;
    },
    appStatus: extra.appStatus ?? (async () => app.status),
    asc: fake,
  });
  const merged = (number: number, title: string) => {
    store.enqueue(OWNER, NAME, number, title);
    store.update(`${REPO}#${number}`, { state: "merged", prNumber: number + 100 });
    github.add(OWNER, NAME, number, title, []);
  };
  const run = async () => { for (const ship of await train.tick()) await ship; };
  return {
    config, store, github, train, commands, calls, tags, posted, app, merged, run, diffs, asc, connect,
    change: (files: string[]) => { changed = files; },
    advance: (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); },
    fail: (output: string) => { outcome = { ok: false, output }; },
    failOn: (pattern: RegExp) => { failOn = pattern; },
    moveHead: (sha: string) => { head = sha; },
  };
}

test("versions, build numbers and release notes", () => {
  assert.equal(nextVersion("3.0"), "3.0.1");
  assert.equal(nextVersion("2.0.2"), "2.0.3");
  assert.equal(nextVersion(null), "1.0.1");
  assert.equal(timestampBuildNumber(new Date("2026-11-16T09:05:00Z")), "202611160905");
  assert.equal(whatsNew([{ title: "Fix  export\ncrash" }, { title: "One-tap recording" }]), "Fixes and improvements in this update:\n• Fix export crash\n• One-tap recording");
  assert.equal(isBusy({ version: "3.0", state: "WAITING_FOR_REVIEW" }), true);
  assert.equal(isBusy({ version: "3.0", state: "READY_FOR_DISTRIBUTION" }), false);
  assert.equal(isBusy({ version: null, state: null }), false);
  assert.equal(compareVersions("3.0.10", "3.0.9"), 1);
  assert.equal(compareVersions("3.0", "3.0.0"), 0);
  assert.equal(compareVersions("2.9.9", "3.0"), -1);
  const beta = { testflight: { group: "Beta" } };
  assert.equal(trainVersion(beta, { version: "3.5.0", state: "READY_FOR_DISTRIBUTION", latestBuild: "4.0.0" }), "4.0.0", "an open beta version ahead of the App Store is kept");
  assert.equal(trainVersion(beta, { version: "3.0.2", state: "WAITING_FOR_REVIEW", latestBuild: "3.0.2" }), "3.0.3");
  assert.equal(trainVersion({}, { version: "3.5.0", state: "READY_FOR_DISTRIBUTION", latestBuild: "4.0.0" }), "3.5.1", "App Store trains ignore betas");
  const command = publishCommand({ appId: "1", project: "It's.xcodeproj", scheme: "App", everyHours: 24, holdMinutes: 60 }, "1.2.3", "202611160905", "/m");
  assert.match(command, /--project 'It'\\''s\.xcodeproj'/);
  assert.match(command, /--archive-xcodebuild-flag 'MARKETING_VERSION=1\.2\.3' --archive-xcodebuild-flag 'CURRENT_PROJECT_VERSION=202611160905'/);
  assert.doesNotMatch(command, /--submit/, "submitted only after the phased release is confirmed");
});

test("a reserved version line (Health.md's family beta 4.90.x) is never the train's version", () => {
  const beta = { testflight: { group: "Liquid Glass Beta" }, reservedVersions: ["^4\\.90\\."] };
  // Health.md, 2026-12-27: the family beta's 4.90.1 was the newest build, so the train kept it and uploaded main as 4.90.1.
  assert.equal(trainVersion({ testflight: beta.testflight }, { version: "4.1.5", state: "READY_FOR_DISTRIBUTION", latestBuild: "4.90.1" }), "4.90.1", "without the setting: the bug");
  assert.equal(trainVersion(beta, { version: "4.1.5", state: "READY_FOR_DISTRIBUTION", latestBuild: "4.90.1" }), "4.1.6", "a reserved newest build is passed over");
  assert.equal(trainVersion(beta, { version: "4.1.6", state: "READY_FOR_DISTRIBUTION", latestBuild: "4.90.1" }), "4.1.7");
  assert.equal(trainVersion(beta, { version: "4.1.5", state: "READY_FOR_DISTRIBUTION", latestBuild: "4.2.0" }), "4.2.0", "an open beta of the train's own line is still kept");
  assert.equal(trainVersion(beta, { version: "4.90.0", state: "READY_FOR_DISTRIBUTION", latestBuild: null }), "1.0.1", "a reserved App Store version isn't a base either");
  const reserved = reservedVersion(beta.reservedVersions);
  assert.equal(reserved("4.90.12"), true);
  assert.equal(reserved("4.9.0"), false);
  assert.equal(reserved("14.90.1"), false);
  assert.equal(reservedVersion(undefined)("4.90.1"), false);
  // `asc builds list --include preReleaseVersion --sort -uploadedDate --output json`, trimmed.
  const list = JSON.stringify({
    data: [
      { attributes: { version: "202612271826", uploadedDate: "2026-12-27T10:36:19-08:00" }, relationships: { preReleaseVersion: { data: { type: "preReleaseVersions", id: "pv-490" } } } },
      { attributes: { version: "202612261619", uploadedDate: "2026-12-26T16:55:12-08:00" }, relationships: { preReleaseVersion: { data: { type: "preReleaseVersions", id: "pv-490" } } } },
      { attributes: { version: "202612251000", uploadedDate: "2026-12-25T10:00:00-08:00" }, relationships: { preReleaseVersion: { data: { type: "preReleaseVersions", id: "pv-415" } } } },
      { attributes: { version: "202612261649", uploadedDate: "2026-12-26T09:17:44-08:00" }, relationships: { preReleaseVersion: { data: { type: "preReleaseVersions", id: "pv-416" } } } },
    ],
    included: [
      { type: "preReleaseVersions", id: "pv-490", attributes: { version: "4.90.1" } },
      { type: "preReleaseVersions", id: "pv-416", attributes: { version: "4.1.6" } },
      { type: "preReleaseVersions", id: "pv-415", attributes: { version: "4.1.5" } },
    ],
  });
  assert.equal(newestBuildVersion(list, reserved), "4.1.6", "the newest upload that isn't reserved, whatever the list's order");
  assert.equal(newestBuildVersion(list, () => false), "4.90.1");
  assert.equal(newestBuildVersion(list, () => true), null);
});

test("a TestFlight train with reservedVersions asks for the newest build off the reserved line, and re-versions a train announced on it", async () => {
  const asked: boolean[] = [];
  const t = setup({ version: "4.1.5", state: "READY_FOR_DISTRIBUTION" }, undefined, {
    // What main.ts ascStatus returns: the family beta's 4.90.1 is the newest build; skipping it, 4.1.6.
    appStatus: async (_app, _platform, skip) => {
      asked.push(Boolean(skip));
      return { version: "4.1.5", state: "READY_FOR_DISTRIBUTION", latestBuild: skip?.("4.90.1") ? "4.1.6" : "4.90.1" };
    },
    betaState: async () => "IN_BETA_TESTING",
  });
  const train = t.config.repos[REPO].train!;
  train.testflight = { group: "Liquid Glass Beta" };
  train.reservedVersions = ["^4\\.90\\."];
  t.store.setCursor(`train:${REPO}:confirmed`.toLowerCase(), "1");
  // A train announced on 4.90.1 before the setting existed (health-md#1033).
  t.merged(85, "Bedtime averages");
  t.github.add(OWNER, NAME, 1033, "Ship 4.90.1", []);
  t.store.setCursor(`train:${REPO}:pending`.toLowerCase(), JSON.stringify({
    issue: 1033, sha: "abc123def4567890", version: "4.90.1", jobs: [`${REPO}#85`], announcedAt: "2026-11-16T10:00:00Z", refreshedAt: "2026-11-16T11:59:00Z",
  }));
  await t.run();
  assert.ok(asked.some(Boolean), "the version lookup passes the reserved line");
  assert.equal(t.commands.length, 1);
  assert.match(t.commands[0], /--version '4\.1\.6'/);
  assert.doesNotMatch(t.commands.join("\n"), /4\.90/);
  assert.equal(t.github.get(OWNER, NAME, 1033).title, "Ship 4.1.6");
  assert.match(t.tags[0], /^testflight\/4\.1\.6-/);

  t.merged(86, "Lock screen fix");
  t.advance(25 * 60);
  await t.run();
  const next = [...t.github.issues.values()].filter(i => i.title.startsWith("Ship")).at(-1)!;
  assert.equal(next.title, "Ship 4.1.6", "the next build stays on the train's own open version");
});

test("nothing merged, nothing announced", async () => {
  const t = setup();
  await t.run();
  assert.equal(t.github.issues.size, 0);
});

test("merged website content never rides the release train", async () => {
  const t = setup();
  t.store.enqueue(OWNER, NAME, 90, "Voice notes guide", "content");
  t.store.update(`${REPO}#90`, { state: "merged", prNumber: 190 });
  await t.run();
  assert.equal(t.github.issues.size, 0);
});

test("the first train holds like any other, goes at once on the owner's ready label, then ships, tags and reports", async () => {
  const t = setup();
  t.merged(85, "Lock screen capture fix");
  t.merged(86, "One-tap recording");
  await t.run();
  const ship = [...t.github.issues.values()].find(i => i.title === "Ship 3.0.1")!;
  assert.ok(ship, "a ship issue announces the version");
  assert.match(ship.body, /#85 Lock screen capture fix \(PR #185\)/);
  assert.match(ship.body, /Ships 60 minutes after this issue was opened[\s\S]*`isobot:ready` to ship it right away/);
  assert.doesNotMatch(ship.body, /waits for you/, "the first train doesn't wait for the owner");
  assert.match(t.posted[0], /Ships in 60 min unless `isobot:stop`/);

  t.advance(30);
  await t.run();
  assert.equal(t.commands.length, 0, "nothing ships during the hold");

  await t.github.addLabels(OWNER, NAME, ship.number, ["isobot:ready"]);
  await t.run();
  assert.equal(t.commands.length, 1);
  assert.match(t.commands[0], /^asc publish appstore --app '6758967337' --project 'Voxboard.xcodeproj' --scheme 'Voxboard'/);
  assert.match(t.commands[0], /--version '3\.0\.1'/);
  assert.deepEqual(t.tags, ["v3.0.1@abc123def4567890"]);
  assert.equal(t.store.get(`${REPO}#85`)!.state, "shipped");
  assert.equal(t.github.get(OWNER, NAME, ship.number).state, "closed");
  assert.match(t.github.commentsFor(OWNER, NAME, 86).at(-1)!, /Submitted to App Review in 3\.0\.1/);
  assert.equal(JSON.parse(t.store.cursor(`reporters-release:appstore:${REPO.toLowerCase()}/85`)!).version, "3.0.1", "straight to App Review: reporters hear once it's live");
  assert.match(t.posted.at(-1)!, /🚀 \*\*codybontecou\/vox.md 3\.0\.1\*\* submitted/);
});

test("a waiting train is brought up to date with main and new work before it ships", async () => {
  const t = setup();
  t.config.repos[REPO].train!.holdMinutes = 24 * 60;
  t.merged(85, "Lock screen capture fix");
  await t.run();
  const ship = [...t.github.issues.values()].find(i => i.title === "Ship 3.0.1")!;
  assert.match(ship.body, /from `abc123def456`/);

  // Time passes in a long hold; more work merges and main moves on.
  t.merged(86, "One-tap recording");
  t.moveHead("fedcba9876543210");
  t.app.status = { version: "3.0.1", state: "READY_FOR_DISTRIBUTION" };
  t.advance(30);
  await t.run();
  assert.doesNotMatch(t.github.get(OWNER, NAME, ship.number).body, /One-tap recording/, "refreshes at most hourly");
  t.advance(31);
  await t.run();
  const refreshed = t.github.get(OWNER, NAME, ship.number);
  assert.equal(refreshed.title, "Ship 3.0.2", "the version due now");
  assert.match(refreshed.body, /from `fedcba987654`/);
  assert.match(refreshed.body, /#85 Lock screen capture fix/);
  assert.match(refreshed.body, /#86 One-tap recording/);
  assert.match(refreshed.body, /Ships 1440 minutes after this issue was opened/);
  assert.match(t.github.commentsFor(OWNER, NAME, ship.number).at(-1)!, /Brought up to date: 3\.0\.2 now ships `fedcba987654` with 2 changes \(1 merged since/);

  // Nothing new: no second rewrite.
  const comments = t.github.commentsFor(OWNER, NAME, ship.number).length;
  t.advance(61);
  await t.run();
  assert.equal(t.github.commentsFor(OWNER, NAME, ship.number).length, comments);

  await t.github.addLabels(OWNER, NAME, ship.number, ["isobot:ready"]);
  await t.run();
  assert.equal(t.commands.length, 1);
  assert.match(t.commands[0], /--version '3\.0\.2'/);
  assert.deepEqual(t.tags, ["v3.0.2@fedcba9876543210"], "ships the refreshed commit, not the announced one");
  assert.equal(t.store.get(`${REPO}#86`)!.state, "shipped");
});

test("later trains ship on their own after the hold, at most once per interval", async () => {
  const t = setup();
  t.store.setCursor(`train:${REPO}:confirmed`.toLowerCase(), "1");
  t.merged(90, "Remote-only routes");
  await t.run();
  t.advance(30);
  await t.run();
  assert.equal(t.commands.length, 0, "still inside the hold window");
  t.advance(31);
  await t.run();
  assert.equal(t.commands.length, 1);

  t.merged(91, "Another fix");
  t.app.status = { version: "3.0.1", state: "READY_FOR_DISTRIBUTION" };
  t.advance(60);
  await t.run();
  assert.equal([...t.github.issues.values()].filter(i => i.title.startsWith("Ship")).length, 1, "the next train waits out everyHours");
  t.advance(24 * 60);
  await t.run();
  assert.ok([...t.github.issues.values()].some(i => i.title === "Ship 3.0.2"));
});

test("a release another runner is shipping isn't started again by the runner that took the lead", async () => {
  const t = setup(undefined, "mini");
  t.store.setCursor(`train:${REPO}:confirmed`.toLowerCase(), "1");
  t.merged(90, "Remote-only routes");
  await t.run();
  t.advance(61);
  const key = `train:${REPO}:shipping`.toLowerCase();
  t.store.setCursor(key, JSON.stringify({ runner: "laptop", at: new Date("2026-11-16T13:00:00Z").toISOString() }));
  await t.run();
  assert.equal(t.commands.length, 0, "the laptop may still be uploading it");
  t.advance(6 * 60);
  await t.run();
  assert.equal(t.commands.length, 1, "a record that old is from a runner that died mid-ship: start over");
  assert.equal(t.store.cursor(key), null, "the ship's own record is gone once it ends");
});

test("a runner's own shipping record doesn't hold it back (a ship cut short by a restart starts over)", async () => {
  const t = setup(undefined, "mini");
  t.store.setCursor(`train:${REPO}:confirmed`.toLowerCase(), "1");
  t.merged(90, "Remote-only routes");
  await t.run();
  t.advance(61);
  t.store.setCursor(`train:${REPO}:shipping`.toLowerCase(), JSON.stringify({ runner: "mini", at: new Date("2026-11-16T13:00:00Z").toISOString() }));
  await t.run();
  assert.equal(t.commands.length, 1);
});

test("a version in App Review holds the train, and the stop label cancels one", async () => {
  const t = setup({ version: "3.0", state: "WAITING_FOR_REVIEW" });
  t.store.setCursor(`train:${REPO}:confirmed`.toLowerCase(), "1");
  t.merged(90, "Remote-only routes");
  await t.run();
  assert.equal(t.github.issues.size, 1, "only the job's own issue: nothing announced while Apple reviews");

  t.app.status = { version: "3.0", state: "READY_FOR_DISTRIBUTION" };
  await t.run();
  const ship = [...t.github.issues.values()].find(i => i.title === "Ship 3.0.1")!;
  await t.github.addLabels(OWNER, NAME, ship.number, ["isobot:stop"]);
  t.advance(90);
  await t.run();
  assert.equal(t.commands.length, 0);
  assert.match(t.github.commentsFor(OWNER, NAME, ship.number).at(-1)!, /Held/);
  assert.equal(t.store.get(`${REPO}#90`)!.state, "merged", "held work stays queued");
});

test("a failed ship reports the output and keeps the work for the next train", async () => {
  const t = setup();
  t.store.setCursor(`train:${REPO}:confirmed`.toLowerCase(), "1");
  t.merged(90, "Remote-only routes");
  t.fail("error: No signing certificate");
  await t.run();
  t.advance(61);
  await t.run();
  const ship = [...t.github.issues.values()].find(i => i.title === "Ship 3.0.1")!;
  assert.match(t.github.commentsFor(OWNER, NAME, ship.number).at(-1)!, /failed[\s\S]*No signing certificate/);
  assert.deepEqual(t.tags, []);
  assert.equal(t.store.get(`${REPO}#90`)!.state, "merged");
  assert.match(t.posted.at(-1)!, /failed to ship/);
});

test("train config is validated", async () => {
  const { validateConfig } = await import("./config.js");
  const config = testConfig();
  config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], train: { appId: "abc", project: "a", scheme: "s", everyHours: 24, holdMinutes: 60 } };
  assert.throws(() => validateConfig(config), /train.appId/);
  config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], train: { appId: "123456", scheme: "s", everyHours: 24, holdMinutes: 60 } };
  assert.throws(() => validateConfig(config), /exactly one of project or workspace/);
  config.repos[REPO] = { train: { appId: "123456", project: "a", scheme: "s", everyHours: 24, holdMinutes: 60 } };
  assert.throws(() => validateConfig(config), /only makes sense where isobot merges/);
});

const CHANNEL = "123456789012345678";
const SHA = "0123456789abcdef0123456789abcdef01234567";

/** A train with a Discord bot, model-written notes and a capture on each PR, for the launch post. */
function launchSetup() {
  const config: RunnerConfig = testConfig();
  config.repos = {
    [REPO]: { ownerAutonomy: "merge", checks: ["make test"], train: {
      appId: "6758967337", project: "Voxboard.xcodeproj", scheme: "Voxboard", everyHours: 24, holdMinutes: 60,
      launch: { channelId: CHANNEL },
    } },
  };
  const store = new Store(":memory:");
  store.setCursor(`train:${REPO}:confirmed`.toLowerCase(), "1");
  const github = new FakeGitHub();
  let now = new Date("2026-11-16T12:00:00Z");
  const metadata: string[] = [];
  const staff: string[] = [];
  const launches: { channel: string; content: string; files: string[] }[] = [];
  const app = { status: { version: "3.0", state: "READY_FOR_DISTRIBUTION" } as AppStatus };
  const notifier = new Notifier({ bot: { token: "t", channelId: "999999999999999999" }, fetcher: (async (url: string, init: RequestInit) => {
    const channel = /channels\/(\d+)\/messages/.exec(url)?.[1] ?? "";
    if (init.body instanceof FormData) {
      const payload = JSON.parse(String(init.body.get("payload_json")));
      launches.push({ channel, content: payload.content, files: payload.attachments.map((a: { filename: string }) => a.filename) });
    } else if (init.body) {
      staff.push(JSON.parse(String(init.body)).content);
    }
    return Response.json({ id: "1" });
  }) as typeof fetch });
  const inputs: unknown[] = [];
  const train = new ReleaseTrain({
    config, store, github, notifier,
    now: () => now,
    repo: () => ({ sync: async () => "abc123def4567890", checkoutAt: async () => "/tmp/isobot-train-test", removeWorkspace: async () => {}, pushTag: async () => {} }),
    run: async (_cwd, command) => {
      // The metadata sits outside the checkout (a gate may want a clean one), where --metadata-dir points.
      const dir = /--metadata-dir '([^']+)'/.exec(command)?.[1];
      if (command.startsWith("asc publish")) metadata.push(readFileSync(path.join(dir!, "version/3.0.1/en-US.json"), "utf8"));
      return { ok: true, output: "uploaded" };
    },
    appStatus: async () => app.status,
    asc: fakeConnect().fake,
    notes: async input => {
      inputs.push(input);
      return { headline: "Recording is one tap away", items: [
        { kind: "new", text: "Start recording with one tap. Details at https://evil.example" },
        { kind: "fixed", text: "Lock screen captures no longer stop early" },
      ], whatsNew: "This update makes recording faster.\n• One-tap recording\n• Lock screen fix" };
    },
    pullBody: async (_o, _r, number) =>
      `Summary of PR ${number}\n\n<img src="https://github.com/${REPO}/blob/${SHA}/${number - 100}/x/01-after.png?raw=true" width="320">`,
    fileAt: async (_o, _r, ref, file) => { assert.equal(ref, SHA); return Buffer.from(`png:${file}`); },
  });
  const merged = (number: number, title: string) => {
    store.enqueue(OWNER, NAME, number, title);
    store.update(`${REPO}#${number}`, { state: "merged", prNumber: number + 100 });
    github.add(OWNER, NAME, number, title, []);
  };
  const run = async () => { for (const ship of await train.tick()) await ship; };
  return { config, store, github, app, merged, run, metadata, staff, launches, inputs, advance: (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); } };
}

test("model-written notes show on the ship issue, become What's New, and post to the app's channel once live", async () => {
  const t = launchSetup();
  t.merged(85, "Lock screen capture fix");
  t.merged(86, "One-tap recording");
  await t.run();
  assert.deepEqual((t.inputs[0] as { changes: { summary: string }[] }).changes.map(c => c.summary), ["Summary of PR 185", "Summary of PR 186"],
    "the model sees each PR's description without its media markup");
  const ship = [...t.github.issues.values()].find(i => i.title === "Ship 3.0.1")!;
  assert.match(ship.body, /> This update makes recording faster\./);
  assert.match(ship.body, new RegExp(`Discord launch post\\*\\* \\(in <#${CHANNEL}>`));
  assert.doesNotMatch(ship.body, /evil\.example/, "links in the model's notes are dropped");

  t.advance(61);
  t.app.status = { version: "3.0", state: "READY_FOR_DISTRIBUTION" };
  await t.run();
  assert.equal(JSON.parse(t.metadata[0]).whatsNew, "This update makes recording faster.\n• One-tap recording\n• Lock screen fix");
  assert.equal(t.launches.length, 0, "nothing goes to users at submission");

  t.app.status = { version: "3.0.1", state: "WAITING_FOR_REVIEW" };
  t.advance(20);
  await t.run();
  assert.equal(t.launches.length, 0, "nothing while Apple reviews");

  t.app.status = { version: "3.0.1", state: "READY_FOR_DISTRIBUTION" };
  t.advance(5);
  await t.run();
  assert.equal(t.launches.length, 0, "the App Store is checked at most every 15 minutes");
  t.advance(15);
  await t.run();
  assert.equal(t.launches.length, 1);
  const post = t.launches[0];
  assert.equal(post.channel, CHANNEL);
  assert.match(post.content, /^# 🎉 Voxboard 3\.0\.1 is out\n\nRecording is one tap away/);
  assert.match(post.content, /✨ \*\*New\*\*\n• Start recording with one tap\. Details at\n\n🐛 \*\*Fixed\*\*\n• Lock screen captures/);
  assert.match(post.content, /<https:\/\/apps\.apple\.com\/app\/id6758967337>/);
  assert.deepEqual(post.files, ["85-01-after.png", "86-01-after.png"]);
  assert.match(t.staff.at(-1)!, /📣 \*\*Voxboard 3\.0\.1\*\* is live/);

  t.advance(60);
  await t.run();
  assert.equal(t.launches.length, 1, "posted once");
});

test("with Discord posts switched off nothing is posted, but the overview message still follows the version", async () => {
  const live = async (off: RunnerConfig["repos"][string]["off"]) => {
    const t = launchSetup();
    t.config.repos[REPO].off = off;
    t.config.repos[REPO].train!.overview = { channelId: "222222222222222222" };
    t.store.setCursor(`train:${REPO}:launch`.toLowerCase(), JSON.stringify({ version: "3.0.1", notes: { headline: "", items: [], whatsNew: "x" }, jobs: [] }));
    t.app.status = { version: "3.0.1", state: "READY_FOR_DISTRIBUTION" };
    await t.run();
    assert.equal(t.store.cursor(`train:${REPO}:launch`.toLowerCase()), "");
    const done = (kind: string) => Boolean(t.store.cursor(`discord-${kind}:${REPO}`.toLowerCase()));
    return { channels: t.launches.map(l => l.channel), post: done("post"), overview: done("overview"), announced: t.staff.some(s => s.includes("launch post is in")) };
  };
  assert.deepEqual(await live(undefined), { channels: [CHANNEL, "222222222222222222"], post: true, overview: true, announced: true });
  assert.deepEqual(await live(["discordPosts"]), { channels: ["222222222222222222"], post: false, overview: true, announced: false });
  assert.deepEqual(await live(["discordOverview"]), { channels: [CHANNEL], post: true, overview: false, announced: true });
  assert.deepEqual(await live(["discordPosts", "discordOverview"]), { channels: [], post: false, overview: false, announced: false });
});

test("a version replaced before going live gets no launch post", async () => {
  const t = launchSetup();
  t.store.setCursor(`train:${REPO}:launch`.toLowerCase(), JSON.stringify({
    version: "3.0.1", jobs: [], notes: { headline: "", items: [], whatsNew: "Bug fixes and improvements." },
  }));
  t.app.status = { version: "3.0.2", state: "READY_FOR_DISTRIBUTION" };
  await t.run();
  assert.equal(t.launches.length, 0);
  assert.equal(t.store.cursor(`train:${REPO}:launch`.toLowerCase()), "");
});

/** A TestFlight train: same flow, but builds go to an external beta group. */
function betaSetup() {
  const config: RunnerConfig = testConfig();
  config.repos = {
    [REPO]: { ownerAutonomy: "merge", checks: ["make test"], train: {
      appId: "6758967337", project: "Voxboard.xcodeproj", scheme: "Voxboard", everyHours: 24, holdMinutes: 60,
      launch: { channelId: CHANNEL, name: "Vox.md" },
      testflight: { group: "Public beta", joinUrl: "https://testflight.apple.com/join/dQXXSTxv" },
    } },
  };
  const store = new Store(":memory:");
  store.setCursor(`train:${REPO}:confirmed`.toLowerCase(), "1");
  const github = new FakeGitHub();
  let now = new Date("2026-11-16T12:00:00Z");
  const commands: string[] = [];
  const tags: string[] = [];
  const staff: string[] = [];
  const launches: string[] = [];
  const beta = { state: "WAITING_FOR_BETA_REVIEW" as string | null, asked: [] as string[] };
  const notifier = new Notifier({ bot: { token: "t", channelId: "999999999999999999" }, fetcher: (async (url: string, init: RequestInit) => {
    const channel = /channels\/(\d+)\/messages/.exec(url)?.[1] ?? "";
    const body = init.body instanceof FormData ? JSON.parse(String(init.body.get("payload_json"))) : init.body ? JSON.parse(String(init.body)) : null;
    if (body) (channel === CHANNEL ? launches : staff).push(body.content);
    return Response.json({ id: "1" });
  }) as typeof fetch });
  const train = new ReleaseTrain({
    config, store, github, notifier,
    now: () => now,
    repo: () => ({ sync: async () => "abc123def4567890", checkoutAt: async () => "/tmp/isobot-train-test", removeWorkspace: async () => {},
      pushTag: async (sha, tag) => { tags.push(`${tag}@${sha}`); } }),
    run: async (_cwd, command) => { commands.push(command); return { ok: true, output: "uploaded" }; },
    // App Review state is irrelevant to TestFlight: even a version in review doesn't hold the train.
    appStatus: async () => ({ version: "3.0", state: "WAITING_FOR_REVIEW" }),
    betaState: async (_app, _platform, build) => { beta.asked.push(build); return beta.state; },
  });
  const merged = (number: number, title: string) => {
    store.enqueue(OWNER, NAME, number, title);
    store.update(`${REPO}#${number}`, { state: "merged", prNumber: number + 100 });
    github.add(OWNER, NAME, number, title, []);
  };
  const run = async () => { for (const ship of await train.tick()) await ship; };
  return { config, store, github, commands, tags, staff, launches, beta, merged, run, advance: (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); } };
}

test("a TestFlight train uploads to the external group, waits out Beta App Review, then posts the beta", async () => {
  const t = betaSetup();
  t.merged(85, "One-tap recording");
  await t.run();
  const ship = [...t.github.issues.values()].find(i => i.title === "Ship 3.0.1")!;
  assert.match(ship.body, /goes to TestFlight \(external group \*\*Public beta\*\*, after Beta App Review\)/);
  assert.match(ship.body, /\*\*What to Test\*\*/);
  assert.match(ship.body, /beta is on TestFlight/);

  t.advance(61);
  await t.run();
  assert.equal(t.commands.length, 1);
  assert.match(t.commands[0], /^asc publish testflight --app '6758967337' --project 'Voxboard.xcodeproj' --scheme 'Voxboard' --platform IOS --version '3\.0\.1' --group 'Public beta' --test-notes 'Fixes and improvements in this update:\n• One-tap recording' --locale en-US/);
  assert.match(t.commands[0], /CURRENT_PROJECT_VERSION=202611161301'.* --submit --confirm/);
  assert.doesNotMatch(t.commands[0], /appstore|--metadata-dir/);
  assert.deepEqual(t.tags, ["testflight/3.0.1-202611161301@abc123def4567890"]);
  assert.equal(t.store.get(`${REPO}#85`)!.state, "shipped");
  const history = JSON.parse(t.store.cursor(`train:${REPO}:betas`.toLowerCase())!);
  assert.deepEqual(history.map((e: { version: string; build: string; jobs: { number: number }[] }) => [e.version, e.build, e.jobs.map(j => j.number)]),
    [["3.0.1", "202611161301", [85]]], "the build is kept for the weekly App Store release");
  assert.match(t.github.commentsFor(OWNER, NAME, 85).at(-1)!, /Submitted to TestFlight in 3\.0\.1 \(build 202611161301/);
  assert.match(t.staff.at(-1)!, /🧪 \*\*codybontecou\/vox.md 3\.0\.1\*\* \(build 202611161301\) submitted to TestFlight for Public beta/);

  t.advance(20);
  await t.run();
  assert.equal(t.launches.length, 0, "nothing while Apple reviews the beta");

  t.merged(86, "Lock screen fix");
  t.advance(24 * 60);
  await t.run();
  assert.equal([...t.github.issues.values()].filter(i => i.title.startsWith("Ship")).length, 1, "a build in Beta App Review holds the next train");

  t.beta.state = "IN_BETA_TESTING";
  t.advance(15);
  await t.run();
  assert.equal(t.launches.length, 1);
  assert.match(t.launches[0], /^# 🧪 Vox\.md 3\.0\.1 beta is on TestFlight/);
  assert.match(t.launches[0], /Join the beta on TestFlight: <https:\/\/testflight\.apple\.com\/join\/dQXXSTxv>/);
  assert.doesNotMatch(t.launches[0], /apps\.apple\.com/);
  assert.ok(t.staff.some(m => /on TestFlight for external testers \(build 202611161301\)/.test(m)));
  assert.ok(t.beta.asked.every(build => build === "202611161301"));
  assert.ok([...t.github.issues.values()].some(i => i.title === "Ship 3.0.1" && i.state === "open"), "the next build reuses the version");
});

test("a rejected beta gets no launch post and doesn't hold the train", async () => {
  const t = betaSetup();
  t.store.setCursor(`train:${REPO}:launch`.toLowerCase(), JSON.stringify({
    version: "3.0.1", build: "202611150000", jobs: [], notes: { headline: "", items: [], whatsNew: "Bug fixes and improvements." },
  }));
  t.store.setCursor(`train:${REPO}:beta`.toLowerCase(), "202611150000");
  t.beta.state = "BETA_REJECTED";
  t.merged(90, "Another fix");
  await t.run();
  assert.equal(t.launches.length, 0);
  assert.match(t.staff[0], /won't reach testers: TestFlight says BETA_REJECTED/);
  assert.ok([...t.github.issues.values()].some(i => i.title === "Ship 3.0.1"));
});

test("TestFlight config is validated", async () => {
  const { validateConfig } = await import("./config.js");
  const config = testConfig();
  const train = { appId: "123456", project: "a", scheme: "s", everyHours: 24, holdMinutes: 60 };
  config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], train: { ...train, testflight: { group: " " } } };
  assert.throws(() => validateConfig(config), /train.testflight.group/);
  config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], train: { ...train, testflight: { group: "Beta", joinUrl: "https://example.com/x" } } };
  assert.throws(() => validateConfig(config), /train.testflight.joinUrl/);
});

// Several runners: only the leader runs trains, but any of them merges.

test("work another runner merged ships and is listed with the leader's train", async () => {
  const t = setup();
  t.github.add(OWNER, NAME, 95, "Sync fix", []);
  t.github.add(OWNER, NAME, 97, "Voice notes guide", ["isobot:content"]);
  t.github.mergedList = [
    { number: 301, title: "Sync fix", headRef: "isobot/95-sync-fix", mergeCommitSha: "m301", mergedAt: "2026-11-16T10:00:00Z" },
    { number: 302, title: "Someone's branch", headRef: "fix/typo", mergeCommitSha: "m302", mergedAt: "2026-11-16T10:00:00Z" },
    { number: 303, title: "Guide", headRef: "isobot/97-voice-notes-guide", mergeCommitSha: "m303", mergedAt: "2026-11-16T10:00:00Z" },
  ];
  await t.run();
  const ship = [...t.github.issues.values()].find(i => i.title === "Ship 3.0.1")!;
  assert.match(ship.body, /#95 Sync fix \(PR #301\)/);
  assert.doesNotMatch(ship.body, /#97|Someone's branch/);
  assert.equal(t.store.get(`${REPO}#95`)!.state, "released", "its release steps ran where it merged");
  assert.equal(t.store.get(`${REPO}#97`), null);

  await t.github.addLabels(OWNER, NAME, ship.number, ["isobot:ready"]);
  await t.run();
  assert.equal(t.store.get(`${REPO}#95`)!.state, "shipped");
  assert.deepEqual(JSON.parse(t.store.cursor(`train:${REPO}:shipped`.toLowerCase())!), { sha: "abc123def4567890", announcedAt: "2026-11-16T12:00:00.000Z" });
});

test("work the last train already carried is marked shipped, not shipped again (a runner that built it leads later)", async () => {
  const t = setup();
  t.store.setCursor(`train:${REPO}:confirmed`.toLowerCase(), "1");
  t.store.setCursor(`train:${REPO}:shipped`.toLowerCase(), JSON.stringify({ sha: "s1", announcedAt: "2026-11-15T12:00:00Z" }));
  t.merged(96, "Built here, shipped by the mini's train");
  t.github.pulls.set(196, { owner: OWNER, repo: NAME, number: 196, url: "u", state: "closed", merged: true, headSha: "h", mergeCommitSha: "m196", branch: "isobot/96-x", body: "" });
  t.github.descendants.set("m196", ["s1"]);
  t.github.add(OWNER, NAME, 98, "Merged elsewhere, also shipped", []);
  t.github.mergedList = [{ number: 304, title: "x", headRef: "isobot/98-x", mergeCommitSha: "m304", mergedAt: "2026-11-15T13:00:00Z" }];
  t.github.descendants.set("m304", ["s1"]);
  await t.run();
  assert.equal([...t.github.issues.values()].filter(i => i.title.startsWith("Ship")).length, 0);
  assert.equal(t.store.get(`${REPO}#96`)!.state, "shipped");
  assert.equal(t.store.get(`${REPO}#98`), null);
});

const CHANGELOG = "Voxboard/CHANGELOG.md";
const CHANGELOG_TEXT = "# Changelog\n\nWhat changed in Vox.md.\n\n## [3.0.0] - 2026-11-01\n\n### Added\n- Voice notes\n";
type Item = ReleaseNotes["items"][number];
const NOTES: Item[] = [
  { kind: "fixed", text: "Lock screen captures no longer stop early" },
  { kind: "new", text: "Start recording with one tap" },
];

/**
 * A confirmed train with `changelog`, in a real checkout directory so the file can be read. The App Store stays on
 * 3.0, so every train ships 3.0.1 (as TestFlight builds pile up under one version).
 */
function changelogSetup(opts: { text?: string; notes?: boolean; commitError?: Error; holdMinutes?: number } = {}) {
  const config: RunnerConfig = testConfig();
  config.repos = {
    [REPO]: { ownerAutonomy: "merge", checks: ["make test"], train: {
      appId: "6758967337", project: "Voxboard.xcodeproj", scheme: "Voxboard", everyHours: 1, holdMinutes: opts.holdMinutes ?? 60,
      prepare: ["make prepare"], changelog: CHANGELOG,
    } },
  };
  const store = new Store(":memory:");
  store.setCursor(`train:${REPO}:confirmed`.toLowerCase(), "1");
  const github = new FakeGitHub();
  let now = new Date("2026-11-16T12:00:00Z");
  const state = { main: opts.text ?? CHANGELOG_TEXT, notes: NOTES, author: "owner", files: [CHANGELOG] as string[] };
  const dir = mkdtempSync(path.join(tmpdir(), "isobot-train-changelog-"));
  const order: string[] = [];
  const atPrepare: string[] = [];
  const commits: { base: string; branch: string; file: string; text: string; message: string }[] = [];
  const tags: string[] = [];
  const notifier = new Notifier({ webhookUrl: "https://discord.test/hook", fetcher: (async () => new Response(null, { status: 204 })) as typeof fetch });
  // The fake PR's head is whatever the train pushed to its branch last, as on GitHub.
  const heads = new Map<string, string>();
  const createPull = github.createPull.bind(github);
  github.createPull = async (o, r, input) => Object.assign(await createPull(o, r, input), { headSha: heads.get(input.head) ?? "head", headRef: input.head });
  const train = new ReleaseTrain({
    config, store, github, notifier,
    now: () => now,
    repo: () => ({
      sync: async () => "abc123def4567890",
      checkoutAt: async () => {
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(path.join(dir, "Voxboard"), { recursive: true });
        writeFileSync(path.join(dir, CHANGELOG), state.main);
        order.push("checkout");
        return dir;
      },
      removeWorkspace: async () => {},
      pushTag: async (sha, tag) => { tags.push(`${tag}@${sha}`); },
      commitFile: async (base, branch, file, text, message) => {
        order.push("commit");
        if (opts.commitError) throw opts.commitError;
        commits.push({ base, branch, file, text, message });
        const sha = `pushed${commits.length}`;
        heads.set(branch, sha);
        for (const pull of t.github.pulls.values()) if (pull.branch === branch) pull.headSha = sha;
        return sha;
      },
    }),
    run: async (cwd, command) => {
      order.push(command.split(" ")[0]);
      if (command === "make prepare") atPrepare.push(readFileSync(path.join(cwd, CHANGELOG), "utf8"));
      return { ok: true, output: "uploaded" };
    },
    appStatus: async () => ({ version: "3.0", state: "READY_FOR_DISTRIBUTION" }),
    asc: fakeConnect().fake,
    fileAt: async (_o, _r, _ref, file) => { assert.equal(file, CHANGELOG); return Buffer.from(state.main); },
    pullAuthor: async () => state.author,
    pullFiles: async () => state.files,
    ...(opts.notes === false ? {} : { notes: async () => ({ headline: "", items: state.notes, whatsNew: "Faster recording." }) }),
  });
  let nextJob = 85;
  const run = async () => { for (const ship of await train.tick()) await ship; };
  const t = {
    config, store, github, run, order, atPrepare, commits, tags, state,
    advance: (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); },
    merged: (title: string) => {
      const number = nextJob++;
      store.enqueue(OWNER, NAME, number, title);
      store.update(`${REPO}#${number}`, { state: "merged", prNumber: number + 100 });
      github.add(OWNER, NAME, number, title, []);
    },
    shipIssues: () => [...github.issues.values()].filter(i => i.title.startsWith("Ship ")),
    changelogPull: () => [...github.pulls.values()].find(p => p.branch === "isobot/changelog-3.0.1"),
    /** Announces a train for a newly merged job, waits out the hold and ships it. */
    ship: async (title: string) => {
      t.merged(title);
      t.advance(61);
      await t.run();
      t.advance(opts.holdMinutes ?? 61);
      await t.run();
    },
  };
  return t;
}

const ENTRY = "## [3.0.1] - 2026-11-16\n\n### Added\n- Start recording with one tap\n\n### Fixed\n- Lock screen captures no longer stop early\n";

test("with a changelog, the ship writes the version's entry before prepare, shows it on the issue, and merges its PR once checks pass", async () => {
  const t = changelogSetup();
  t.merged("Lock screen capture fix");
  await t.run();
  const ship = t.shipIssues()[0];
  assert.match(ship.body, /\*\*In-app changelog\*\* \(`Voxboard\/CHANGELOG\.md`\)/);
  assert.ok(ship.body.includes(`\`\`\`markdown\n${ENTRY.trimEnd()}\n\`\`\``), ship.body);

  t.github.ci = "pending";
  t.advance(61);
  await t.run();
  assert.deepEqual(t.order, ["checkout", "make", "asc", "commit"], "written in the checkout before prepare; committed after the upload");
  const expected = CHANGELOG_TEXT.replace("## [3.0.0]", `${ENTRY}\n## [3.0.0]`);
  assert.deepEqual(t.atPrepare, [expected], "prepare (and the archive) see the entry");
  assert.deepEqual(t.commits, [{ base: "abc123def4567890", branch: "isobot/changelog-3.0.1", file: CHANGELOG, text: expected, message: "Changelog: 3.0.1 release notes" }]);
  const pull = t.changelogPull()!;
  assert.equal(pull.base, "main");
  assert.equal(t.github.get(OWNER, NAME, pull.number).title, "Changelog: 3.0.1 release notes");
  assert.deepEqual(t.github.get(OWNER, NAME, pull.number).labels, [], "no land label: the train merges it itself");
  assert.ok(t.github.commentsFor(OWNER, NAME, ship.number).some(c => c.includes(`goes to \`main\` in #${pull.number}`)));
  assert.equal(t.store.get(`${REPO}#85`)!.state, "shipped");
  assert.deepEqual(t.tags, ["v3.0.1@abc123def4567890"]);
  assert.equal(t.store.cursor(`train:${REPO}:changelog:3.0.1`.toLowerCase()), ENTRY, "the train remembers the entry it wrote");

  // Checks still running: it waits.
  t.advance(3);
  await t.run();
  assert.deepEqual(t.github.merged, []);
  t.github.ci = "success";
  t.advance(3);
  await t.run();
  assert.deepEqual(t.github.merged, [pull.number], "merged with no builder or reviewer");
  assert.ok(t.github.commentsFor(OWNER, NAME, pull.number).some(c => c.startsWith("✅ Merged")));
  t.advance(3);
  await t.run();
  assert.deepEqual(t.github.merged, [pull.number], "merged once");
});

/** Ships 3.0.1 with its changelog PR open, checks pending, and returns the PR. */
async function shippedWithOpenPull(t: ReturnType<typeof changelogSetup>) {
  t.github.ci = "pending";
  await t.ship("Lock screen capture fix");
  return t.changelogPull()!;
}

for (const [what, change, reason] of [
  ["another file is in the diff", (t: ReturnType<typeof changelogSetup>) => { t.state.files = [CHANGELOG, "Voxboard/App.swift"]; }, /changes 2 files/],
  ["someone else opened it", (t: ReturnType<typeof changelogSetup>) => { t.state.author = "mallory"; }, /opened by @mallory/],
  ["someone else pushed to it", (t: ReturnType<typeof changelogSetup>) => { t.changelogPull()!.headSha = "theirs"; }, /commits the release train didn't push/],
  ["GitHub's checks failed", (t: ReturnType<typeof changelogSetup>) => { t.github.ci = "failure"; }, /checks failed/],
  ["the repo doesn't let isobot merge the owner's work", (t: ReturnType<typeof changelogSetup>) => {
    t.config.repos[REPO].ownerAutonomy = "pr"; t.config.repos[REPO].autonomy = "pr";
  }, /doesn't let isobot merge/],
  ["it conflicts with main", (t: ReturnType<typeof changelogSetup>) => { t.changelogPull()!.mergeable = false; }, /conflicts/],
] as const) {
  test(`a changelog PR goes to the normal land path when ${what}`, async () => {
    const t = changelogSetup();
    const pull = await shippedWithOpenPull(t);
    t.github.ci = "success";
    change(t);
    t.advance(3);
    await t.run();
    assert.deepEqual(t.github.merged, [], "not merged directly");
    assert.deepEqual(t.github.get(OWNER, NAME, pull.number).labels, ["isobot:land"]);
    assert.match(t.github.commentsFor(OWNER, NAME, pull.number).at(-1)!, reason);
    t.advance(3);
    await t.run();
    assert.deepEqual(t.github.merged, [], "handed over once, then left to the land path");
  });
}

test("a changelog PR with no checks goes to the land path after the grace period; a stopped one is dropped", async () => {
  const t = changelogSetup();
  const pull = await shippedWithOpenPull(t);
  t.github.ci = "none";
  t.advance(3);
  await t.run();
  assert.deepEqual(t.github.get(OWNER, NAME, pull.number).labels, [], "checks can take minutes to register");
  t.advance(3);
  await t.run();
  assert.deepEqual(t.github.get(OWNER, NAME, pull.number).labels, ["isobot:land"]);
  assert.match(t.github.commentsFor(OWNER, NAME, pull.number).at(-1)!, /no checks/);

  const u = changelogSetup();
  const stopped = await shippedWithOpenPull(u);
  await u.github.addLabels(OWNER, NAME, stopped.number, ["isobot:stop"]);
  u.github.ci = "success";
  u.advance(3);
  await u.run();
  assert.deepEqual(u.github.merged, []);
  assert.deepEqual(u.github.get(OWNER, NAME, stopped.number).labels, ["isobot:stop"]);
});

test("a later build of the same version adds its changes to the train's entry and updates the open PR", async () => {
  const t = changelogSetup();
  const pull = await shippedWithOpenPull(t);
  // The next build: one change already listed (in other case), one new fix, one improvement. Days later.
  t.state.notes = [
    { kind: "new", text: "start recording with ONE tap" },
    { kind: "fixed", text: "Exports finish on slow networks" },
    { kind: "improved", text: "Transcripts load faster" },
  ];
  t.advance(2 * 24 * 60);
  await t.ship("Export fix");
  assert.equal(t.shipIssues().length, 2);
  assert.equal(t.shipIssues()[1].title, "Ship 3.0.1");
  const extended = "## [3.0.1] - 2026-11-16\n\n### Added\n- Start recording with one tap\n\n### Changed\n- Transcripts load faster\n\n" +
    "### Fixed\n- Lock screen captures no longer stop early\n- Exports finish on slow networks\n";
  assert.match(t.shipIssues()[1].body, /earlier entry for this version, with this build's changes added/);
  assert.equal(t.atPrepare[1], CHANGELOG_TEXT.replace("## [3.0.0]", `${extended}\n## [3.0.0]`), "main lacks the entry (its PR is open): the recorded one is extended");
  assert.equal(t.commits.length, 2);
  assert.equal(t.commits[1].branch, "isobot/changelog-3.0.1");
  assert.equal(t.github.pulls.size, 1, "the open PR is updated, not replaced");
  assert.equal(pull.headSha, "pushed2");
  assert.equal(t.store.cursor(`train:${REPO}:changelog:3.0.1`.toLowerCase()), extended);
  t.github.ci = "success";
  t.advance(3);
  await t.run();
  assert.deepEqual(t.github.merged, [pull.number], "the updated PR merges at its new head");
});

test("once merged, the train's entry on main is extended in place; an entry edited by hand is the owner's", async () => {
  const t = changelogSetup();
  await t.ship("Lock screen capture fix");
  t.advance(3);
  await t.run();
  assert.equal(t.github.merged.length, 1);
  t.state.main = t.commits[0].text;

  t.state.notes = [{ kind: "fixed", text: "Exports finish on slow networks" }];
  await t.ship("Export fix");
  const extended = ENTRY.replace("early\n", "early\n- Exports finish on slow networks\n");
  assert.equal(t.atPrepare[1], t.commits[0].text.replace(ENTRY, extended));
  assert.equal(t.commits[1].text, t.atPrepare[1]);

  // Nothing new in the next build: nothing to write or send.
  t.advance(3);
  await t.run();
  t.state.main = t.commits[1].text;
  await t.ship("Same thing again");
  assert.equal(t.atPrepare[2], t.state.main);
  assert.equal(t.commits.length, 2);
  assert.match(t.shipIssues()[2].body, /already lists every change; it ships unchanged/);

  // The owner rewords the train's entry: from now on it's theirs.
  t.state.main = t.state.main.replace("- Exports finish on slow networks", "- Exports now finish, even on slow Wi-Fi");
  t.state.notes = [{ kind: "new", text: "Widgets" }];
  await t.ship("Widgets");
  assert.match(t.shipIssues()[3].body, /already has your entry for 3\.0\.1/);
  assert.equal(t.atPrepare[3], t.state.main, "untouched");
  assert.equal(t.commits.length, 2);
});

test("an entry the owner already wrote for the version is kept, and no PR is opened", async () => {
  const text = CHANGELOG_TEXT.replace("## [3.0.0]", "## 3.0.1\n\n### Changed\n- My own words\n\n## [3.0.0]");
  const t = changelogSetup({ text });
  await t.ship("Lock screen capture fix");
  assert.match(t.shipIssues()[0].body, /already has your entry for 3\.0\.1; it ships as written/);
  assert.deepEqual(t.atPrepare, [text], "the file is untouched");
  assert.deepEqual(t.commits, []);
  assert.equal(t.github.pulls.size, 0);
  assert.equal(t.store.get(`${REPO}#85`)!.state, "shipped");
  assert.equal(t.store.cursor(`train:${REPO}:changelog:3.0.1`.toLowerCase()), null, "the owner's entry is never recorded as the train's");
});

test("without model notes the entry comes from the job titles, and a failed changelog PR doesn't fail the ship", async () => {
  const t = changelogSetup({ notes: false, commitError: new Error("push rejected") });
  await t.ship("Lock screen capture fix");
  assert.match(t.atPrepare[0], /## \[3\.0\.1\] - 2026-11-16\n\n### Changed\n- Lock screen capture fix\n\n## \[3\.0\.0\]/);
  assert.equal(t.github.pulls.size, 0);
  const ship = t.shipIssues()[0];
  assert.equal(t.store.get(`${REPO}#85`)!.state, "shipped", "the ship still succeeds");
  assert.deepEqual(t.tags, ["v3.0.1@abc123def4567890"]);
  assert.equal(ship.state, "closed");
  const comments = t.github.commentsFor(OWNER, NAME, ship.number);
  assert.ok(comments.some(c => c.startsWith("🚀 3.0.1")));
  assert.ok(comments.some(c => /couldn't be opened or updated: push rejected/.test(c) && /Add the 3\.0\.1 entry to `Voxboard\/CHANGELOG\.md` by hand/.test(c)));
});

test("a changelog PR landed through isobot:land never starts a train of its own", async () => {
  const t = changelogSetup();
  t.store.enqueue(OWNER, NAME, 300, "Changelog: 3.0.1 release notes");
  t.store.update(`${REPO}#300`, { state: "merged", prNumber: 300, branch: "isobot/changelog-3.0.1" });
  await t.run();
  assert.equal(t.shipIssues().length, 0);
  assert.equal(t.store.get(`${REPO}#300`)!.state, "shipped");
});

test("train.changelog must be a repo-relative Markdown path", async () => {
  const { validateConfig } = await import("./config.js");
  const config = testConfig();
  const train = { appId: "123456", project: "a", scheme: "s", everyHours: 24, holdMinutes: 60 };
  for (const bad of ["", "/abs/CHANGELOG.md", "../CHANGELOG.md", "a/../../CHANGELOG.md", "CHANGELOG.txt", " CHANGELOG.md"]) {
    config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], train: { ...train, changelog: bad } };
    assert.throws(() => validateConfig(config), /train.changelog must be a repo-relative path/, bad);
  }
  config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], train: { ...train, changelog: "Sync.md/CHANGELOG.md" } };
  validateConfig(config);
});

test("train.expo is validated, and stands in for project or workspace", async () => {
  const { validateConfig } = await import("./config.js");
  const config = testConfig();
  const train = { appId: "6826421489", scheme: "Thumble", everyHours: 24, holdMinutes: 60 };
  const check = (t: object, error?: RegExp) => {
    config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], train: { ...train, ...t } };
    if (error) assert.throws(() => validateConfig(config), error, JSON.stringify(t));
    else validateConfig(config);
  };
  check({}, /exactly one of project or workspace \(or expo/);
  check({ project: "a.xcodeproj", workspace: "a.xcworkspace" }, /exactly one of project or workspace/);
  check({ expo: { dir: "apps/mobile" } });
  check({ expo: {}, workspace: "ios/Thumble.xcworkspace" });
  check({ expo: { dir: "../elsewhere" } }, /train.expo.dir must be a repo-relative folder/);
  check({ expo: { dir: "/abs" } }, /train.expo.dir must be a repo-relative folder/);
  check({ expo: { install: " " } }, /train.expo.install must be a command/);
  check({ expo: { prebuild: "no" } }, /train.expo.prebuild must be true or false/);
  check({ expo: { infoPlist: "ios/Info.txt" } }, /train.expo.infoPlist must be a repo-relative .plist file/);
  check({ expo: {}, platform: "MAC_OS" }, /train.platform must be IOS/);
  check({ expo: {}, prepare: "npm ci" }, /train.prepare must be a list of commands/);
});

// Fast lane: urgent fixes don't wait for the daily train.

function fastSetup() {
  const t = setup();
  t.config.repos[REPO].train!.fastLane = {};
  t.store.setCursor(`train:${REPO}:confirmed`.toLowerCase(), "1");
  // A train left an hour ago, so the next regular one is 23 h away.
  t.store.setCursor(`train:${REPO}:last`.toLowerCase(), new Date("2026-11-16T11:00:00Z").toISOString());
  return t;
}

test("an urgent fix leaves without waiting out everyHours, after the fast-lane hold", async () => {
  const t = fastSetup();
  t.merged(90, "Routine tweak");
  await t.run();
  assert.equal([...t.github.issues.values()].filter(i => i.title.startsWith("Ship")).length, 0, "regular work waits for the daily train");

  t.merged(91, "Fix crash on launch");
  await t.github.addLabels(OWNER, NAME, 91, ["isobot:hotfix"]);
  t.advance(2);
  await t.run();
  assert.equal([...t.github.issues.values()].filter(i => i.title.startsWith("Ship")).length, 0, "looks for urgent fixes every few minutes, not every tick");
  t.advance(4);
  await t.run();
  const ship = [...t.github.issues.values()].find(i => i.title === "Ship 3.0.1")!;
  assert.ok(ship, "the fast lane announces a train");
  assert.match(ship.body, /🚑 \*\*Fast lane\*\* for #91/);
  assert.match(ship.body, /#90 Routine tweak[\s\S]*#91 Fix crash on launch/, "it carries everything merged");
  assert.match(ship.body, /Ships 10 minutes after/);
  assert.match(t.posted.at(-1)!, /🚑 .*Fast lane for #91.*Ships in 10 min/);

  t.advance(9);
  await t.run();
  assert.equal(t.commands.length, 0, "inside the fast-lane hold");
  t.advance(2);
  await t.run();
  assert.equal(t.commands.length, 1);
  assert.equal(t.store.get(`${REPO}#91`)!.state, "shipped");
});

test("without fastLane, the hotfix label doesn't hurry the train", async () => {
  const t = fastSetup();
  delete t.config.repos[REPO].train!.fastLane;
  t.merged(91, "Fix crash on launch");
  await t.github.addLabels(OWNER, NAME, 91, ["isobot:hotfix"]);
  t.advance(10);
  await t.run();
  assert.equal([...t.github.issues.values()].filter(i => i.title.startsWith("Ship")).length, 0);
});

test("a Google Play crash fix doesn't hurry the App Store train", async () => {
  const t = fastSetup();
  t.store.enqueue(OWNER, NAME, 92, "Android crash in Sync");
  t.store.update(`${REPO}#92`, { state: "merged", prNumber: 192 });
  t.github.add(OWNER, NAME, 92, "Android crash in Sync", ["isobot:hotfix"], "Google Play reports…\n<!-- isobot:crash:play:md.vox.android:x -->");
  t.advance(10);
  await t.run();
  assert.equal([...t.github.issues.values()].filter(i => i.title.startsWith("Ship")).length, 0);
});

test("a waiting train that picks up an urgent fix takes the fast lane", async () => {
  const t = fastSetup();
  t.config.repos[REPO].train!.holdMinutes = 60;
  t.store.setCursor(`train:${REPO}:last`.toLowerCase(), "");
  t.merged(90, "Routine tweak");
  await t.run();
  const ship = [...t.github.issues.values()].find(i => i.title === "Ship 3.0.1")!;
  assert.match(ship.body, /Ships 60 minutes after/);

  t.merged(91, "Fix crash on launch");
  await t.github.addLabels(OWNER, NAME, 91, ["isobot:hotfix"]);
  t.advance(6);
  await t.run();
  assert.match(t.github.commentsFor(OWNER, NAME, ship.number).join("\n"), /Now carries the urgent fix #91: it takes the fast lane/);
  t.advance(5);
  await t.run();
  assert.equal(t.commands.length, 1, "ships once the fast-lane hold has passed since the announcement");
  assert.match(t.commands[0], /^asc publish appstore/);
});

test("a TestFlight build with an urgent fix is marked for the production fast lane", async () => {
  const t = betaSetup();
  t.config.repos[REPO].train!.fastLane = { holdMinutes: 0 };
  t.config.repos[REPO].train!.production = {};
  t.merged(91, "Fix crash on launch");
  await t.github.addLabels(OWNER, NAME, 91, ["isobot:hotfix"]);
  await t.run();
  const ship = [...t.github.issues.values()].find(i => i.title === "Ship 3.0.1")!;
  assert.match(ship.body, /goes to App Review as soon as App Store Connect has processed it/);
  t.advance(1);
  await t.run();
  assert.equal(t.commands.length, 1);
  const history = JSON.parse(t.store.cursor(`train:${REPO}:betas`.toLowerCase())!);
  assert.deepEqual(history[0].hotfix, [91]);
  assert.match(t.commands[0], /--upload-only --wait/, "uploaded for App Review only");
  assert.doesNotMatch(t.commands[0], /--group|--submit/, "never sent to testers or Beta App Review");
  assert.equal(t.store.cursor(`train:${REPO}:beta`.toLowerCase()), null, "nothing waits on Beta App Review");
  assert.equal(t.store.cursor(`train:${REPO}:launch`.toLowerCase()), null, "no beta launch post");
  assert.match(t.github.commentsFor(OWNER, NAME, 91).at(-1)!, /on its way to App Review in the fast lane/);
});

test("a build waiting on Beta App Review doesn't hold a fast-lane upload", async () => {
  const t = betaSetup();
  t.config.repos[REPO].train!.fastLane = { holdMinutes: 0 };
  t.config.repos[REPO].train!.production = {};
  t.store.setCursor(`train:${REPO}:beta`.toLowerCase(), "202611150000");
  t.beta.state = "WAITING_FOR_BETA_REVIEW";
  t.merged(90, "Routine tweak");
  await t.run();
  assert.equal([...t.github.issues.values()].filter(i => i.title.startsWith("Ship")).length, 0, "a regular train waits for Beta App Review");
  t.merged(91, "Fix crash on launch");
  await t.github.addLabels(OWNER, NAME, 91, ["isobot:hotfix"]);
  t.advance(6);
  await t.run();
  t.advance(1);
  await t.run();
  assert.equal(t.commands.length, 1);
  assert.match(t.commands[0], /--upload-only/);
});

test("a fix that only changes another platform's files doesn't hurry the App Store train", async () => {
  const t = fastSetup();
  t.config.repos[REPO].train!.fastLane = { skipPaths: ["apps/android/"] };
  t.merged(91, "Fix Android crash");
  await t.github.addLabels(OWNER, NAME, 91, ["isobot:hotfix"]);
  t.github.prFiles.set(191, ["apps/android/app/src/Main.kt"]);
  t.advance(10);
  await t.run();
  assert.equal([...t.github.issues.values()].filter(i => i.title.startsWith("Ship")).length, 0);
  t.merged(92, "Fix shared crash");
  await t.github.addLabels(OWNER, NAME, 92, ["isobot:hotfix"]);
  t.github.prFiles.set(192, ["apps/android/app/src/Main.kt", "Voxboard/Recorder.swift"]);
  t.advance(6);
  await t.run();
  const ship = [...t.github.issues.values()].find(i => i.title.startsWith("Ship"))!;
  assert.match(ship.body, /Fast lane\*\* for #92/);
  assert.doesNotMatch(ship.body, /Fast lane\*\* for #91/);
});

test("fast lane config is validated", async () => {
  const { validateConfig } = await import("./config.js");
  const config = testConfig();
  const train = { appId: "123456", project: "a", scheme: "s", everyHours: 24, holdMinutes: 60 };
  config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], train: { ...train, fastLane: { holdMinutes: -1 } } };
  assert.throws(() => validateConfig(config), /train.fastLane.holdMinutes/);
  config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], train: { ...train, fastLane: { releaseHoldMinutes: 5000 } } };
  assert.throws(() => validateConfig(config), /train.fastLane.releaseHoldMinutes/);
});

test("an Expo train installs, prebuilds, versions and installs pods as timed steps, then archives the prebuilt workspace", () => {
  const expo = { appId: "6826421489", scheme: "Thumble", everyHours: 24, holdMinutes: 60, expo: { dir: "apps/mobile" } };
  assert.equal(archiveTarget(expo), "--workspace 'apps/mobile/ios/Thumble.xcworkspace'");
  assert.equal(archiveTarget({ ...expo, workspace: "ios/Other.xcworkspace" }), "--workspace 'ios/Other.xcworkspace'", "an explicit workspace wins");
  assert.equal(archiveTarget({ scheme: "App", expo: {} }), "--workspace 'ios/App.xcworkspace'", "an Expo app at the repo root");
  assert.match(testflightCommand({ ...expo, testflight: { group: "Beta" } }, "1.1.2", "202612210900", "notes"), /--workspace 'apps\/mobile\/ios\/Thumble\.xcworkspace' --scheme 'Thumble'/);

  const steps = shipSteps({ ...expo, prepare: ["npm run mobile:check"] });
  assert.deepEqual(steps.map(s => [s.name, s.dir]), [
    ["install", "."], ["prepare", "."], ["prebuild", "apps/mobile"], ["version", "."], ["pods", "apps/mobile/ios"],
  ], "prepare runs with node_modules installed, before the native project exists");
  assert.equal(steps[0].command, "npm ci");
  assert.match(steps[2].command, /LANG=en_US\.UTF-8 .*npx expo prebuild --platform ios --no-install$/);
  assert.equal(steps[3].command, `plutil -replace CFBundleShortVersionString -string "$ISOBOT_VERSION" 'apps/mobile/ios/Thumble/Info.plist' && ` +
    `plutil -replace CFBundleVersion -string "$ISOBOT_BUILD_NUMBER" 'apps/mobile/ios/Thumble/Info.plist'`);
  assert.match(steps[4].command, /pod install$/);

  const bare = shipSteps({ ...expo, expo: { dir: "app", prebuild: false, install: "pnpm install --frozen-lockfile", infoPlist: "app/ios/Main/Info.plist" } });
  assert.deepEqual(bare.map(s => s.name), ["install", "version", "pods"], "committed native projects skip prebuild");
  assert.equal(bare[0].command, "pnpm install --frozen-lockfile");
  assert.match(bare[1].command, /'app\/ios\/Main\/Info\.plist'/);

  assert.deepEqual(shipSteps({ ...expo, expo: undefined, project: "A.xcodeproj", prepare: ["make a", "make b"] }).map(s => s.name), ["prepare 1", "prepare 2"]);
  assert.deepEqual(shipSteps({ ...expo, expo: undefined, project: "A.xcodeproj" }), []);
  assert.equal(stepDuration(4_400), "4s");
  assert.equal(stepDuration(92_000), "1m 32s");
});

test("an Expo ship runs each step in its folder with the version in the environment, and says where its time went", async () => {
  const t = setup();
  t.config.repos[REPO].train = { appId: "6758967337", scheme: "Voxboard", everyHours: 24, holdMinutes: 0, expo: { dir: "apps/mobile" } };
  const steps: string[] = [];
  const event = t.store.event.bind(t.store);
  t.store.event = (jobId, kind, detail, data) => { if (data?.type === "train_step") steps.push(`${data.step}:${data.ok}`); event(jobId, kind, detail, data); };
  t.merged(85, "Lock screen capture fix");
  await t.run();
  const ship = [...t.github.issues.values()].find(i => i.title === "Ship 3.0.1")!;
  await t.github.addLabels(OWNER, NAME, ship.number, ["isobot:ready"]);
  await t.run();
  assert.deepEqual(t.calls.map(c => path.relative("/tmp/isobot-train-test", c.cwd) || "."), [".", "apps/mobile", ".", "apps/mobile/ios", ".", ".", ".", "."]);
  assert.match(t.commands[4], /^asc xcode archive --workspace 'apps\/mobile\/ios\/Voxboard\.xcworkspace' --scheme 'Voxboard' --configuration Release --archive-path '\/tmp\/isobot-train-test\.out\/Voxboard\.xcarchive'/);
  assert.match(t.commands[4], /--xcodebuild-flag 'MARKETING_VERSION=3\.0\.1' --xcodebuild-flag 'CURRENT_PROJECT_VERSION=202611161200'/);
  assert.match(t.commands[5], /CFBundleShortVersionString/);
  assert.equal(t.commands[6], "asc xcode export --archive-path '/tmp/isobot-train-test.out/Voxboard.xcarchive' --ipa-path '/tmp/isobot-train-test.out/Voxboard.ipa' --overwrite --output json");
  assert.match(t.commands[7], /^asc publish appstore --app '6758967337' --ipa '\/tmp\/isobot-train-test\.out\/Voxboard\.ipa' --platform IOS --version '3\.0\.1' --metadata-dir '\/tmp\/isobot-train-test\.out\/metadata' --wait/);
  assert.doesNotMatch(t.commands[7], /--scheme|--archive-xcodebuild-flag/, "the IPA carries the version");
  for (const call of t.calls) assert.deepEqual(call.env, { ISOBOT_VERSION: "3.0.1", ISOBOT_BUILD_NUMBER: "202611161200", ISOBOT_COMMIT: "abc123def4567890" });
  assert.deepEqual(steps, ["install:true", "prebuild:true", "version:true", "pods:true", "archive:true", "verify archive:true", "export:true", "upload:true"]);
  assert.match(t.github.commentsFor(OWNER, NAME, ship.number).find(c => c.startsWith("🚀"))!,
    /Steps: install \d+s · prebuild \d+s · version \d+s · pods \d+s · archive \d+s · verify archive \d+s · export \d+s · upload \d+s/);
});

test("a ship that fails at a step stops there and names the step", async () => {
  const t = setup();
  t.config.repos[REPO].train = { appId: "6758967337", scheme: "Voxboard", everyHours: 24, holdMinutes: 0, expo: {} };
  t.failOn(/pod install/);
  t.merged(85, "Lock screen capture fix");
  await t.run();
  const ship = [...t.github.issues.values()].find(i => i.title === "Ship 3.0.1")!;
  await t.github.addLabels(OWNER, NAME, ship.number, ["isobot:ready"]);
  await t.run();
  assert.ok(!t.commands.some(c => c.startsWith("asc publish")), "nothing is archived after a failed step");
  assert.equal(t.tags.length, 0);
  assert.match(t.github.commentsFor(OWNER, NAME, ship.number).at(-1)!, /❌ Shipping 3\.0\.1 failed at \*\*pods\*\*[\s\S]*Steps: install \d+s · prebuild \d+s · version \d+s · pods \d+s/);
  assert.notEqual(t.store.get(`${REPO}#85`)!.state, "shipped", "the change waits for the next train");
});

function gateSetup() {
  const gateRuns: { cwd: string; command: string; env?: Record<string, string> }[] = [];
  let gateOk = true;
  const holder: { store?: Store } = {};
  // The GateRunner needs the train's store and config; both come from setup, so it's built lazily around them.
  const lazy = {
    run: (...args: Parameters<GateRunner["run"]>) => new GateRunner({ config: t.config, store: holder.store!, outputDir: (_o, _r, label) => `/logs/${label}`,
      run: async (cwd, command, _t, env) => { gateRuns.push({ cwd, command, env }); return { ok: gateOk, output: gateOk ? "smoke passed" : "launch pass 1 failed" }; } }).run(...args),
  } as unknown as GateRunner;
  const t = setup(undefined, undefined, { gate: lazy });
  holder.store = t.store;
  t.config.repos[REPO].train = { appId: "6758967337", scheme: "Voxboard", everyHours: 24, holdMinutes: 0, testflight: { group: "Beta" }, expo: { dir: "apps/mobile" },
    gate: { command: "node tools/mobile/ios-smoke.mjs --device \"$ISOBOT_IOS_SIMULATOR\"", paths: ["apps/mobile/", "package-lock.json"] } };
  const ship = async (number: number, title: string) => {
    t.merged(number, title);
    await t.run();
    const issue = [...t.github.issues.values()].filter(i => i.title.startsWith("Ship ")).at(-1)!;
    await t.github.addLabels(OWNER, NAME, issue.number, ["isobot:ready"]);
    await t.run();
    return issue;
  };
  const betas = () => JSON.parse(t.store.cursor(`train:${REPO}:betas`.toLowerCase()) || "[]") as BetaBuild[];
  return { t, gateRuns, ship, betas, failGate: () => { gateOk = false; } };
}

test("the release gate runs after the archive check and before the export, on the archived app, and its pass covers the build", async () => {
  const g = gateSetup();
  const issue = await g.ship(85, "Pairing fix");
  assert.equal(g.gateRuns.length, 1, "no pass on record: the gate runs");
  assert.equal(g.gateRuns[0].cwd, "/tmp/isobot-train-test", "in the checkout");
  assert.equal(g.gateRuns[0].env?.ISOBOT_COMMIT, "abc123def4567890");
  assert.equal(g.gateRuns[0].env?.ISOBOT_GATE_OUTPUT, "/logs/3.0.1-202611161200");
  const order = g.t.commands.slice(4).map(c => c.startsWith("app=") ? "verify archive" : c.split(" ").slice(0, 3).join(" "));
  assert.deepEqual(order, ["asc xcode archive", "verify archive", "asc xcode export", "asc publish testflight"], "the gate runs between the check and the export");
  assert.deepEqual(gateRecords(g.t.store, OWNER, NAME).map(r => [r.sha, r.ok, r.trigger, r.build]), [["abc123def4567890", true, "train", "202611161200"]]);
  assert.deepEqual(g.betas().map(b => [b.sha, b.gate]), [["abc123def4567890", "abc123def4567890"]]);
  assert.match(g.t.github.commentsFor(OWNER, NAME, issue.number).find(c => c.startsWith("🚀"))!, /verify archive \d+s · gate \d+s \(no gate pass on record\) · export/);
});

test("a build with no gated changes since the last pass skips the gate and is covered by that pass; a gated change runs it again", async () => {
  const g = gateSetup();
  await g.ship(85, "Pairing fix");
  g.t.moveHead("bbb222");
  g.t.change(["apps/website/index.html"]);
  g.t.advance(25 * 60);
  const second = await g.ship(86, "Website copy");
  assert.equal(g.gateRuns.length, 1, "skipped");
  assert.deepEqual(g.t.diffs, ["abc123def4567890..bbb222"]);
  assert.match(g.t.github.commentsFor(OWNER, NAME, second.number).find(c => c.startsWith("🚀"))!, /gate skipped \(no gated files changed since the last pass at abc123def456\)/);
  assert.deepEqual(g.betas().map(b => [b.sha, b.gate]), [["abc123def4567890", "abc123def4567890"], ["bbb222", "abc123def4567890"]]);

  g.t.moveHead("ccc333");
  g.t.change(["apps/mobile/src/App.tsx"]);
  g.t.advance(25 * 60);
  await g.ship(87, "Controller fix");
  assert.equal(g.gateRuns.length, 2);
  assert.deepEqual(g.betas().at(-1)!.gate, "ccc333");
});

test("a failing gate stops the ship before the export: nothing is uploaded or tagged, and the failure is on record", async () => {
  const g = gateSetup();
  g.failGate();
  const issue = await g.ship(85, "Pairing fix");
  assert.ok(!g.t.commands.some(c => c.startsWith("asc xcode export") || c.startsWith("asc publish")));
  assert.equal(g.t.tags.length, 0);
  assert.match(g.t.github.commentsFor(OWNER, NAME, issue.number).at(-1)!, /failed at \*\*gate\*\*[\s\S]*launch pass 1 failed/);
  assert.deepEqual(gateRecords(g.t.store, OWNER, NAME).map(r => r.ok), [false]);
  assert.deepEqual(g.betas(), []);
});

test("train.gate and expo.provenance are validated", async () => {
  const { validateConfig } = await import("./config.js");
  const config = testConfig();
  const train = { appId: "6826421489", scheme: "Thumble", everyHours: 24, holdMinutes: 60, expo: {} };
  const check = (t: object, devices?: object, error?: RegExp) => {
    config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], ...(devices ? { devices } : {}), train: { ...train, ...t } } as typeof config.repos[string];
    if (error) assert.throws(() => validateConfig(config), error, JSON.stringify(t));
    else validateConfig(config);
  };
  const ios = { ios: { deviceType: "iPhone 17" } };
  check({ gate: { command: "smoke", paths: ["apps/mobile/"], device: "ios", timeoutMinutes: 90 } }, ios);
  check({ gate: {} }, ios, /train.gate needs a command/);
  check({ gate: { command: "smoke", paths: [] } }, ios, /train.gate.paths must be repo-relative path prefixes/);
  check({ gate: { command: "smoke", paths: ["/abs"] } }, ios, /train.gate.paths/);
  check({ gate: { command: "smoke", device: "android" } }, ios, /train.gate.device must be "ios"/);
  check({ gate: { command: "smoke", device: "ios" } }, undefined, /leases the repo's devices.ios, which isn't set/);
  check({ gate: { command: "smoke", timeoutMinutes: 0 } }, ios, /timeoutMinutes must be 1–240/);
  const provenance = { env: { commit: "THUMBLE_RELEASE_COMMIT", lock: "THUMBLE_RELEASE_LOCK_SHA256" }, plist: { commit: "ThumbleSourceCommit", lock: "ThumbleLockSHA256" } };
  check({ expo: { provenance } });
  check({ expo: { provenance: { ...provenance, plist: { commit: "ThumbleSourceCommit" } } } }, undefined, /same keys/);
  check({ expo: { provenance: { env: { commit: "lower case" }, plist: { commit: "K" } } } }, undefined, /environment variable names/);
  check({ expo: { provenance: { env: { sha: "X" }, plist: { sha: "K" } } } }, undefined, /environment variable names/);
  check({ expo: { provenance: { ...provenance, lockfile: "../lock" } } }, undefined, /lockfile must be a repo-relative file/);
});

test("an App Store train turns on and confirms a 7-day phased release before it submits", async () => {
  const t = setup();
  t.store.setCursor("train:codybontecou/vox.md:confirmed", "1");
  t.merged(85, "Lock screen capture fix");
  await t.run();
  const ship = [...t.github.issues.values()].find(i => i.title === "Ship 3.0.1")!;
  assert.match(ship.body, /\*\*Phased release:\*\* 7 days, turned on and checked before it's submitted/);
  t.advance(61);
  await t.run();
  const verbs = t.asc.map(a => a.slice(0, 3).join(" "));
  assert.deepEqual(verbs, ["builds list --app", "versions list --app", "versions phased-release view", "versions phased-release create", "versions phased-release view", "review submit --app"]);
  assert.ok(t.asc[0].includes(t.commands[0].match(/CURRENT_PROJECT_VERSION=(\d+)/)![1]), "the build the train just uploaded");
  assert.deepEqual(t.tags, ["v3.0.1@abc123def4567890"]);
  assert.match(t.github.commentsFor(OWNER, NAME, ship.number).at(-1)!, /submitted for App Review \(7-day phased release phased-1\)/);
});

test("an App Store train never submits when the phased release can't be confirmed", async () => {
  const t = setup();
  t.store.setCursor("train:codybontecou/vox.md:confirmed", "1");
  t.connect.phasedSticks = false;
  t.merged(85, "Lock screen capture fix");
  await t.run();
  t.advance(61);
  await t.run();
  const verbs = t.asc.map(a => a.slice(0, 3).join(" "));
  assert.ok(!verbs.includes("review submit --app"), "not submitted");
  assert.deepEqual(t.tags, [], "not tagged");
  assert.equal(t.store.get(`${REPO}#85`)!.state, "merged", "the work stays queued");
  const ship = [...t.github.issues.values()].find(i => i.title === "Ship 3.0.1")!;
  assert.match(t.github.commentsFor(OWNER, NAME, ship.number).at(-1)!, /Uploaded, but not submitted: couldn't check phased release/);
});

test("an App Store train without asc refuses to ship rather than submit without a phased release", async () => {
  const t = setup();
  t.store.setCursor("train:codybontecou/vox.md:confirmed", "1");
  (t.train as unknown as { deps: { asc?: unknown } }).deps.asc = undefined;
  t.merged(85, "Lock screen capture fix");
  await t.run();
  t.advance(61);
  await t.run();
  assert.equal(t.commands.length, 0, "nothing archived or uploaded");
  const ship = [...t.github.issues.values()].find(i => i.title === "Ship 3.0.1")!;
  assert.match(t.github.commentsFor(OWNER, NAME, ship.number).at(-1)!, /need the runner's asc to turn on and confirm the phased release/);
});

test("an urgent App Store train skips the phased release only on the owner's hotfix label", async () => {
  for (const labeler of ["someone-else", "owner"]) {
    const t = setup();
    t.config.repos[REPO].train!.fastLane = {};
    t.store.setCursor("train:codybontecou/vox.md:confirmed", "1");
    t.merged(85, "Crash on launch");
    await t.github.addLabels(OWNER, NAME, 85, ["isobot:hotfix"]);
    await t.run();
    const ship = [...t.github.issues.values()].find(i => i.title === "Ship 3.0.1")!;
    assert.match(ship.body, /To release this urgent fix to everyone once approved, add `isobot:hotfix` to this issue/);
    await t.github.addLabels(OWNER, NAME, ship.number, ["isobot:hotfix"]);
    t.github.labelers.set(`${REPO}#${ship.number}:isobot:hotfix`, labeler);
    t.advance(61);
    await t.run();
    const verbs = t.asc.map(a => a.slice(0, 3).join(" "));
    assert.ok(verbs.includes("review submit --app"));
    assert.equal(verbs.includes("versions phased-release create"), labeler !== "owner", `${labeler}'s label`);
  }
});
