import assert from "node:assert/strict";
import { test } from "node:test";
import type { PlayTrainConfig, RunnerConfig } from "./config.js";
import { isReleaseIssue } from "./dashboard.js";
import { Notifier } from "./notify.js";
import { highestName, jsonHolds, PlayTrain, playKey, prFromMessage, touches, type PlayBuild, type PlayTrainDeps } from "./playTrain.js";
import { Store } from "./store.js";
import { FakeGitHub, testConfig } from "./testing.js";
import { changelogEntry } from "./playTrain.js";

const REPO = "codybontecou/whereday";
const [OWNER, NAME] = REPO.split("/");
const PKG = "com.bontecou.whereday";
const key = (what: string) => playKey(OWNER, NAME, what);

/** Local times. Nov 24 2026 is a Tuesday. */
const local = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute);

function fakePlay() {
  const tracks: { track: string; releases: Record<string, unknown>[] }[] = [
    { track: "production", releases: [{ name: "2.0.5", versionCodes: ["40"], status: "completed" }] },
    { track: "internal", releases: [{ name: "2.0.6", versionCodes: ["41"], status: "completed" }] },
    { track: "wear:internal", releases: [{ name: "2.0.6", versionCodes: ["1000041"], status: "completed" }] },
  ];
  const puts: unknown[] = [];
  const commits: string[] = [];
  const state = { failCommit: null as string | null, edits: 0, quotaOut: false };
  const google = {
    json: async (_scope: string, url: string, init?: { method?: string; body?: unknown }) => {
      const method = init?.method ?? "GET";
      if (method === "POST" && url.endsWith("/edits")) {
        state.edits++;
        if (state.quotaOut) throw new Error("Daily edit creation quota exceeded.");
        return { id: "e1" };
      }
      if (method === "DELETE") return null;
      if (method === "GET" && url.endsWith("/edits/e1/tracks")) return { tracks };
      if (method === "GET" && url.endsWith("/edits/e1/tracks/production")) return tracks.find(t => t.track === "production");
      if (method === "GET" && url.endsWith("/edits/e1/tracks/internal")) return tracks.find(t => t.track === "internal");
      if (method === "GET" && url.endsWith("/edits/e1/tracks/wear%3Ainternal")) return tracks.find(t => t.track === "wear:internal");
      if (method === "PUT" && (url.endsWith("/tracks/production") || url.endsWith("/tracks/wear%3Aproduction"))) {
        puts.push(init!.body);
        return init!.body;
      }
      if (method === "POST" && url.includes(":commit")) {
        if (state.failCommit) throw new Error(state.failCommit);
        commits.push(url);
        return {};
      }
      throw new Error(`unexpected ${method} ${url}`);
    },
  };
  return { google, tracks, puts, commits, state };
}

function setup(policy: Partial<PlayTrainConfig> = {}, now0 = new Date("2026-11-16T12:00:00Z"), gate?: PlayTrainDeps["gate"]) {
  const config: RunnerConfig = testConfig();
  config.repos = {
    [REPO]: { ownerAutonomy: "merge", checks: ["make test"], playTrain: {
      packageName: PKG, name: "Whereday", everyHours: 24, holdMinutes: 60, paths: ["android/"], ...policy,
    } },
  };
  const store = new Store(":memory:");
  const github = new FakeGitHub();
  const play = fakePlay();
  let now = now0;
  const posted: string[] = [];
  const notifier = new Notifier({ webhookUrl: "https://discord.test/hook", fetcher: (async (_url: string, init: RequestInit) => {
    posted.push(JSON.parse(String(init.body)).content);
    return new Response(null, { status: 204 });
  }) as typeof fetch });
  const train = new PlayTrain({ config, store, github, notifier, google: play.google, gate, now: () => now });
  const run = async () => { await train.tick(); };
  /** An isobot PR merged on main: its issue, a squash commit touching `files`, and the merged PR GitHub lists. */
  const merge = (issue: number, title: string, files: string[], labels: string[] = []) => {
    github.add(OWNER, NAME, issue, title, labels);
    const pr = issue + 100;
    github.commit(`${title} (#${pr})`, files);
    github.mergedList.push({ number: pr, title, headRef: `isobot/${issue}-x`, mergeCommitSha: null, mergedAt: new Date(now.getTime() - 60_000).toISOString() });
  };
  const ship = () => [...github.issues.values()].filter(i => i.title.startsWith("Ship Android"));
  const releaseIssue = () => [...github.issues.values()].find(i => i.title.startsWith("Release Android"));
  /** The dispatched run appears and ends. */
  const finish = (conclusion: string | null, status = "completed") => {
    const d = github.dispatches.at(-1)!;
    const existing = github.runs.find(r => r.name.includes(d.inputs.isobot_id));
    if (existing) Object.assign(existing, { status, conclusion });
    else github.runs.push({ id: github.runs.length + 1, name: `Android Play release ${d.inputs.version_name} (${d.inputs.version_code}) ${d.inputs.isobot_id}`,
      status, conclusion, headSha: github.history.at(-1)!.sha, url: `https://github.com/${REPO}/actions/runs/${github.runs.length + 1}`, createdAt: now.toISOString() });
  };
  return {
    config, store, github, play, posted, train, run, merge, ship, releaseIssue, finish,
    advance: (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); },
    confirm: () => store.setCursor(key("confirmed"), "1"),
  };
}

test("helpers: PR numbers, path prefixes, Play names", () => {
  assert.equal(prFromMessage("Fix export crash (#257)\n\nbody"), 257);
  assert.equal(prFromMessage("Merge pull request #12 from x/y"), 12);
  assert.equal(prFromMessage("Direct push"), null);
  assert.equal(touches(["android/app/x.kt"], ["android/"]), true);
  assert.equal(touches(["android/app/x.kt"], ["android"]), true);
  assert.equal(touches(["androidx/x"], ["android"]), false);
  assert.equal(touches(["ios/x.swift"], undefined), true);
  assert.equal(highestName(["2.0.5", "41 (2.0.10)", "beta"]), "2.0.10");
});

test("a reserved version line (another process's beta) never becomes the next versionName; its code still counts", async () => {
  assert.equal(highestName(["3.5.10", "57 (4.90.1)", "4.90.0"], v => /^4\.90\./.test(v)), "3.5.10");
  assert.equal(highestName(["57 (4.90.1)"], v => /^4\.90\./.test(v)), null);
  // Health.md, 2026-12-27: the family beta's 4.90.1 (57) on its closed track made the train pick 4.90.1 (58) for main.
  const t = setup({ reservedVersions: ["^2\\.90\\."] });
  t.play.tracks.push({ track: "Family beta", releases: [{ name: "2.90.1", versionCodes: ["57"], status: "completed" }] });
  await t.run();
  t.merge(6, "Fix Android sync", ["android/app/Sync.kt"]);
  t.advance(3);
  await t.run();
  await t.github.addLabels(OWNER, NAME, t.ship()[0].number, ["isobot:ready"]);
  t.advance(3);
  await t.run();
  const d = t.github.dispatches[0];
  assert.deepEqual([d.inputs.version_code, d.inputs.version_name], ["58", "2.0.7"], "above the family beta's code, the train's own name line");
});

test("without reservedVersions every track's name still counts (unchanged default)", async () => {
  const t = setup();
  t.play.tracks.push({ track: "Family beta", releases: [{ name: "2.90.1", versionCodes: ["57"], status: "completed" }] });
  await t.run();
  t.merge(6, "Fix Android sync", ["android/app/Sync.kt"]);
  t.advance(3);
  await t.run();
  await t.github.addLabels(OWNER, NAME, t.ship()[0].number, ["isobot:ready"]);
  t.advance(3);
  await t.run();
  assert.equal(t.github.dispatches[0].inputs.version_name, "2.90.2");
});

test("a version code an earlier run sent is never reused, even when Play never committed it", async () => {
  const t = setup();
  await t.run();
  t.store.setCursor(key("code"), "45"); // a run uploaded 45, then its commit was refused: Play still lists 41
  t.merge(6, "Fix Android sync", ["android/app/Sync.kt"]);
  t.advance(3);
  await t.run();
  const ship = t.ship()[0];
  await t.github.addLabels(OWNER, NAME, ship.number, ["isobot:ready"]);
  t.advance(3);
  await t.run();
  assert.equal(t.github.dispatches[0]?.inputs.version_code, "46", "the last code sent + 1, not Play's 41 + 1");
  assert.equal(t.store.cursor(key("code")), "46", "the dispatched code is remembered");
});

test("a release tag from a hand-dispatched build counts as shipped: no ship issue for what it carries", async () => {
  const t = setup();
  await t.run();
  t.merge(6, "Fix Android sync", ["android/app/Sync.kt"]);
  const built = t.github.history.at(-1)!.sha;
  t.github.tags.set("android/v2.0.7", built); // the release workflow, run by hand, uploaded and tagged it
  t.github.tags.set("ios/v9.9.9", "c0");
  t.advance(3);
  await t.run();
  assert.equal(t.ship().length, 0, "nothing to ship: the tagged release carries it");
  assert.equal(JSON.parse(t.store.cursor(key("shipped"))!).sha, built, "shipped moves to the tagged commit");
  t.merge(7, "Fix Android widget", ["android/app/Widget.kt"]);
  t.advance(3);
  await t.run();
  assert.equal(t.ship().length, 1, "later work still ships");
  assert.match(t.ship()[0].body, /Fix Android widget/);
  assert.doesNotMatch(t.ship()[0].body, /Fix Android sync/, "the hand-shipped change isn't listed again");
});

test("a release tag in the middle of unshipped work moves shipped to it, and the rest still ships", async () => {
  const t = setup();
  await t.run();
  t.merge(6, "Fix Android sync", ["android/app/Sync.kt"]);
  t.github.tags.set("android/v2.0.7", t.github.history.at(-1)!.sha);
  t.merge(7, "Fix Android widget", ["android/app/Widget.kt"]);
  t.advance(3);
  await t.run();
  t.advance(3);
  await t.run();
  assert.equal(t.ship().length, 1);
  assert.match(t.ship()[0].body, /Fix Android widget/);
  assert.doesNotMatch(t.ship()[0].body, /Fix Android sync/);
});

test("the first Play train starts from today's main, holds, goes at once on the owner's ready label, dispatches the workflow and follows the run", async () => {
  const t = setup();
  await t.run();
  assert.equal(t.ship().length, 0);
  assert.equal(JSON.parse(t.store.cursor(key("shipped"))!).sha, "c0", "starts from main as it is");

  t.merge(5, "iOS only tweak", ["IsoMe/View.swift"]);
  t.merge(6, "Fix Android sync", ["android/app/Sync.kt"]);
  t.advance(3);
  await t.run();
  const ship = t.ship()[0];
  assert.ok(ship, "android work announces a train");
  assert.match(ship.body, /#5 iOS only tweak \(PR #105\)[\s\S]*#6 Fix Android sync \(PR #106\)/);
  assert.match(ship.body, /Builds 60 minutes after this issue was opened[\s\S]*`isobot:ready` to build it right away/);
  assert.doesNotMatch(ship.body, /waits for you/, "the first train doesn't wait for the owner");
  assert.ok(isReleaseIssue(ship.body), "job discovery never claims the ship issue: its ready label is the train's go-ahead");

  t.advance(30);
  await t.run();
  assert.equal(t.github.dispatches.length, 0, "nothing builds during the hold");
  await t.github.addLabels(OWNER, NAME, ship.number, ["isobot:ready"]);
  t.advance(3);
  await t.run();
  assert.equal(t.github.dispatches.length, 1);
  const d = t.github.dispatches[0];
  assert.equal(d.workflow, "android-play-release.yml");
  assert.equal(d.ref, "main");
  assert.deepEqual([d.inputs.version_code, d.inputs.version_name], ["42", "2.0.7"], "Play's highest phone code + 1 (Wear tracks have their own range), its highest name bumped");
  assert.match(d.inputs.isobot_id, /^isobot-whereday-42$/);

  t.finish(null, "in_progress");
  t.advance(3);
  await t.run();
  assert.equal(t.github.get(OWNER, NAME, ship.number).state, "open", "still running");
  t.finish("success");
  t.advance(3);
  await t.run();
  assert.equal(t.github.get(OWNER, NAME, ship.number).state, "closed");
  assert.match(t.github.commentsFor(OWNER, NAME, ship.number).at(-1)!, /2\.0\.7\*\* \(42\) is on the internal track/);
  assert.match(t.github.commentsFor(OWNER, NAME, 6).at(-1)!, /On Google Play internal testing in Android 2\.0\.7 \(42\)/);
  const builds = JSON.parse(t.store.cursor(key("builds"))!) as PlayBuild[];
  assert.deepEqual(builds.map(b => [b.versionCode, b.versionName, b.sha]), [[42, "2.0.7", "c2"]]);
  assert.equal(JSON.parse(t.store.cursor(key("shipped"))!).sha, "c2");
  assert.ok(t.posted.some(m => /Android 2\.0\.7 \(42\) is on Google Play internal testing/.test(m)));
});

test("work that doesn't touch the Android app moves the baseline without a train", async () => {
  const t = setup();
  await t.run();
  t.merge(5, "iOS only tweak", ["IsoMe/View.swift"]);
  t.advance(3);
  await t.run();
  assert.equal(t.ship().length, 0);
  assert.equal(JSON.parse(t.store.cursor(key("shipped"))!).sha, "c1");
});

test("later trains wait out the hold and everyHours; an urgent fix doesn't", async () => {
  const t = setup({ fastLane: {} });
  await t.run();
  t.confirm();
  t.store.setCursor(key("last"), new Date("2026-11-16T11:00:00Z").toISOString());
  t.merge(6, "Fix Android sync", ["android/app/Sync.kt"]);
  t.advance(10);
  await t.run();
  assert.equal(t.ship().length, 0, "a train left an hour ago");

  t.merge(7, "Crash on launch", ["android/app/Main.kt"], ["isobot:hotfix"]);
  t.advance(6);
  await t.run();
  const ship = t.ship()[0];
  assert.match(ship.body, /🚑 \*\*Fast lane\*\* for #7/);
  assert.match(ship.body, /Builds 10 minutes after/);
  t.advance(11);
  await t.run();
  assert.equal(t.github.dispatches.length, 1);
  t.finish("success");
  t.advance(3);
  await t.run();
  assert.deepEqual((JSON.parse(t.store.cursor(key("builds"))!) as PlayBuild[])[0].hotfix, [7]);
});

test("a failed run keeps the changes for the next train; a missing workflow doesn't retry every pass", async () => {
  const t = setup();
  await t.run();
  t.confirm();
  t.merge(6, "Fix Android sync", ["android/app/Sync.kt"]);
  t.advance(3);
  await t.run();
  t.advance(61);
  await t.run();
  t.finish("failure");
  t.advance(3);
  await t.run();
  assert.match(t.github.commentsFor(OWNER, NAME, t.ship()[0].number).at(-1)!, /didn't reach Google Play: the run ended failure/);
  assert.equal(JSON.parse(t.store.cursor(key("shipped"))!).sha, "c0", "nothing shipped");
  assert.equal(t.store.cursor(key("builds")), null);

  t.advance(24 * 60);
  await t.run();
  assert.equal(t.ship().length, 2, "the next train takes the same changes");
  assert.match(t.ship()[1].body, /#6 Fix Android sync/);
  t.github.dispatchError = new Error("Not Found: workflow android-play-release.yml");
  t.advance(61);
  await t.run();
  t.advance(3);
  await t.run();
  assert.equal(t.github.dispatches.length, 1);
  assert.match(t.github.commentsFor(OWNER, NAME, t.ship()[1].number).at(-1)!, /Couldn't start `android-play-release\.yml`: Not Found/);
  assert.equal(t.store.cursor(key("pending")), "", "dropped until the next train");
});

const build = (code: number, name: string, at: Date, hotfix?: number[]): PlayBuild =>
  ({ versionCode: code, versionName: name, sha: `s${code}`, at: at.toISOString(), changes: [{ pr: code + 100, issue: code, title: `Change ${code}` }], ...(hotfix ? { hotfix } : {}) });

test("the weekly production release promotes a soaked internal build as a staged rollout beside the completed one", async () => {
  const t = setup({ production: {} }, local(24, 10, 5));
  t.store.setCursor(key("shipped"), JSON.stringify({ sha: "c0", at: local(20, 0).toISOString() }));
  t.store.setCursor(key("builds"), JSON.stringify([build(41, "2.0.6", local(21, 9)), build(42, "2.0.7", local(24, 9))]));
  await t.run();
  const issue = t.releaseIssue()!;
  assert.equal(issue.title, "Release Android 2.0.6 to Google Play");
  assert.match(issue.body, /staged rollout at 20%/);
  assert.doesNotMatch(issue.body, /Change 42/, "a build younger than minInternalHours waits");
  assert.match(issue.body, /Promotes 4 h after this issue was opened[\s\S]*`isobot:ready` to promote it right away/);
  assert.ok(isReleaseIssue(issue.body), "job discovery leaves the release issue to the train");
  await t.github.addLabels(OWNER, NAME, issue.number, ["isobot:ready"]);
  t.advance(3);
  await t.run();
  assert.deepEqual(t.play.puts, [{ track: "production", releases: [
    { name: "2.0.5", versionCodes: ["40"], status: "completed" },
    { name: "2.0.6", versionCodes: ["41"], status: "inProgress", userFraction: 0.2, releaseNotes: [{ language: "en-US", text: "Fixes and improvements in this update:\n• Change 41" }] },
  ] }]);
  assert.equal(t.play.commits.length, 1);
  assert.equal(t.github.get(OWNER, NAME, issue.number).state, "closed");
  assert.deepEqual((JSON.parse(t.store.cursor(key("builds"))!) as PlayBuild[]).map(b => b.versionCode), [42]);
  assert.ok(t.posted.some(m => /promoted to Google Play production as a staged rollout at \*\*20%\*\*/.test(m)));
  const release = JSON.parse(t.store.cursor(`reporters-release:play:${REPO}/41`)!);
  assert.deepEqual([release.store, release.version, release.gradual, release.liveAt], ["play", "2.0.6", true, new Date(local(24, 10, 8).getTime() + 24 * 3_600_000).toISOString()],
    "Play reporters hear a day after promotion, once Google has reviewed it");

  t.advance(24 * 60);
  await t.run();
  assert.equal([...t.github.issues.values()].filter(i => i.title.startsWith("Release")).length, 1, "once a week");
});

test("with wearCodeOffset, the Wear OS build of the promoted version goes to every watch in the same edit", async () => {
  const promote = async (code: number, name: string) => {
    const t = setup({ production: { wearCodeOffset: 1_000_000 } }, local(24, 10, 5));
    t.store.setCursor(key("shipped"), JSON.stringify({ sha: "c0", at: local(20, 0).toISOString() }));
    t.store.setCursor(key("builds"), JSON.stringify([build(code, name, local(21, 9))]));
    await t.run();
    await t.github.addLabels(OWNER, NAME, t.releaseIssue()!.number, ["isobot:ready"]);
    t.advance(3);
    await t.run();
    assert.equal(t.play.commits.length, 1, "one commit carries both");
    return t;
  };
  const t = await promote(41, "2.0.6");
  assert.equal(t.play.puts.length, 2);
  assert.deepEqual(t.play.puts[1], { track: "wear:production", releases: [
    { name: "2.0.6", versionCodes: ["1000041"], status: "completed", releaseNotes: [{ language: "en-US", text: "Fixes and improvements in this update:\n• Change 41" }] },
  ] });
  assert.ok(t.posted.some(m => /Wear OS build of this version goes to every watch/.test(m)));

  const missing = await promote(42, "2.0.7");
  assert.equal(missing.play.puts.length, 1, "another version's watch build is never promoted in its place");
  assert.ok(missing.posted.some(m => /Wear OS build isn't on the Wear internal track/.test(m)));
});

test("a fast-lane build goes to production at once; the hotfix label sends it to everyone", async () => {
  const t = setup({ production: {}, fastLane: { releaseHoldMinutes: 0 } }, local(26, 15));
  t.store.setCursor(key("production-confirmed"), "1");
  t.store.setCursor(key("production-slot"), local(24, 10).toISOString());
  t.store.setCursor(key("shipped"), JSON.stringify({ sha: "c0", at: local(20, 0).toISOString() }));
  t.store.setCursor(key("builds"), JSON.stringify([build(41, "2.0.6", local(25, 9)), build(42, "2.0.7", local(26, 14), [42])]));
  await t.run();
  const issue = t.releaseIssue()!;
  assert.equal(issue.title, "Release Android 2.0.7 to Google Play");
  assert.match(issue.body, /fast-lane Google Play release/);
  assert.ok(isReleaseIssue(issue.body), "job discovery leaves the fast-lane release issue to the train");
  assert.match(issue.body, /Change 41[\s\S]*Change 42 \(PR #142\) 🚑/);
  await t.github.addLabels(OWNER, NAME, issue.number, ["isobot:hotfix"]);
  t.advance(3);
  await t.run();
  assert.deepEqual((t.play.puts[0] as { releases: { status: string; userFraction?: number }[] }).releases.map(r => [r.status, r.userFraction]), [["completed", undefined]]);
  assert.match(t.github.commentsFor(OWNER, NAME, 42).at(-1)!, /to everyone/);
});

test("a failed promotion leaves the fast lane for the weekly release", async () => {
  const t = setup({ production: {}, fastLane: { releaseHoldMinutes: 0 } }, local(26, 15));
  t.store.setCursor(key("production-confirmed"), "1");
  t.store.setCursor(key("production-slot"), local(24, 10).toISOString());
  t.store.setCursor(key("shipped"), JSON.stringify({ sha: "c0", at: local(20, 0).toISOString() }));
  t.store.setCursor(key("builds"), JSON.stringify([build(42, "2.0.7", local(26, 14), [42])]));
  t.play.state.failCommit = "403 The caller does not have permission";
  await t.run();
  t.advance(3);
  await t.run();
  assert.match(t.github.commentsFor(OWNER, NAME, t.releaseIssue()!.number).at(-1)!, /Couldn't promote 2\.0\.7[\s\S]*403/);
  t.advance(3);
  await t.run();
  assert.equal([...t.github.issues.values()].filter(i => i.title.startsWith("Release")).length, 1, "no retry loop");
  assert.ok((JSON.parse(t.store.cursor(key("builds"))!) as PlayBuild[]).every(b => !b.hotfix));
});

test("Play train config is validated", async () => {
  const { validateConfig } = await import("./config.js");
  const config = testConfig();
  const base = { packageName: PKG, everyHours: 24, holdMinutes: 60 };
  config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], playTrain: { ...base, packageName: "nope" } };
  assert.throws(() => validateConfig(config), /playTrain.packageName/);
  config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], playTrain: { ...base, workflow: "../x.yml" } };
  assert.throws(() => validateConfig(config), /playTrain.workflow/);
  config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], playTrain: { ...base, production: { userFraction: 0 } } };
  assert.throws(() => validateConfig(config), /playTrain.production.userFraction/);
  config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], playTrain: { ...base, production: { wearCodeOffset: 0 } } };
  assert.throws(() => validateConfig(config), /playTrain.production.wearCodeOffset/);
  config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], playTrain: { ...base, reservedVersions: ["^4\\.90\\.", "("] } };
  assert.throws(() => validateConfig(config), /playTrain.reservedVersions: "\(" isn't a valid regular expression/);
  config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], playTrain: { ...base, reservedVersions: "^4\\.90\\." as unknown as string[] } };
  assert.throws(() => validateConfig(config), /playTrain.reservedVersions must be a list/);
  config.repos[REPO] = { checks: ["x"], playTrain: base };
  assert.throws(() => validateConfig(config), /Play train only makes sense where isobot merges/);
});

test("each repo's Play train ships that repo's own Play app", async () => {
  const { loadConfig } = await import("./config.js");
  const config = loadConfig();
  const trains = Object.entries(config.repos).filter(([, policy]) => policy.playTrain);
  assert.ok(trains.length >= 4);
  for (const [repo, policy] of trains) {
    assert.equal(policy.playTrain!.packageName, policy.aso?.play?.packageName, `${repo}'s playTrain is another app's`);
  }
});

const GRADLE = "android {\n    defaultConfig {\n        versionCode = 41\n        versionName = \"2.0.6\"\n    }\n}\n";
const CHANGELOG = "# Changelog\n\n## [2.0.6] - 2026-11-20\n\n### Fixed\n- Old fix.\n";

test("with a Play-only marker, purchase notes are marked and the store-free build keeps a note of its own", () => {
  const notes = (items: { kind: "new" | "fixed" | "improved"; text: string; purchase?: boolean }[]) => ({ headline: "", whatsNew: "", items });
  const mixed = changelogEntry(CHANGELOG, "2.0.7", "2026-12-10", notes([
    { kind: "new", text: "You can now buy Lifetime outright instead of starting the trial." },
    { kind: "new", text: "Plan options are clearer.", purchase: true },
    { kind: "fixed", text: "Exports no longer stall." },
  ]), "<!-- play -->");
  assert.match(mixed, /### Added\n- You can now buy Lifetime outright instead of starting the trial\. <!-- play -->\n- Plan options are clearer\. <!-- play -->\n\n### Fixed\n- Exports no longer stall\.\n\n## \[2\.0\.6\]/);

  const onlyPurchases = changelogEntry(CHANGELOG, "2.0.7", "2026-12-10", notes([{ kind: "fixed", text: "Restore Purchase works again." }]), "<!-- play -->");
  assert.match(onlyPurchases, /### Changed\n- Bug fixes and improvements\.\n\n### Fixed\n- Restore Purchase works again\. <!-- play -->/, "an entry with nothing for F-Droid still has a note");

  // No store-free build: nothing to mark.
  assert.doesNotMatch(changelogEntry(CHANGELOG, "2.0.7", "2026-12-10", notes([{ kind: "new", text: "Buy Lifetime outright.", purchase: true }])), /<!--/);
});

test("with bump, a version PR merges once CI is green, then the build starts from it", async () => {
  const t = setup({ bump: { gradle: "android/app/build.gradle.kts", changelog: "android/CHANGELOG.android.md", json: [{ path: "android/scope.json", name: "release.name", code: "release.code" }] } });
  t.github.files.set("android/app/build.gradle.kts", GRADLE).set("android/CHANGELOG.android.md", CHANGELOG)
    .set("android/scope.json", "{\n  \"release\": {\n    \"name\": \"2.0.6\",\n    \"code\": 41\n  }\n}\n");
  await t.run();
  t.confirm();
  t.merge(6, "Fix Android sync", ["android/app/Sync.kt"]);
  t.advance(3);
  await t.run();
  t.advance(61);
  t.github.ci = "pending";
  await t.run();
  assert.equal(t.github.dispatches.length, 0, "the build waits for the version PR");
  const commit = t.github.fileCommits[0];
  assert.equal(commit.branch, "isobot/play-version-42");
  const files = Object.fromEntries(commit.files.map(f => [f.path, f.content]));
  assert.match(files["android/app/build.gradle.kts"], /versionCode = 42\n\s+versionName = "2\.0\.7"/);
  assert.match(files["android/CHANGELOG.android.md"], /^## \[2\.0\.7\] - \d{4}-\d\d-\d\d\n\n### Changed\n- Fix Android sync\n\n## \[2\.0\.6\]/m);
  assert.deepEqual(JSON.parse(files["android/scope.json"]), { release: { name: "2.0.7", code: 42 } });
  const pr = [...t.github.pulls.values()].find(p => p.branch === "isobot/play-version-42")!;
  assert.ok(pr);
  assert.match(t.github.commentsFor(OWNER, NAME, t.ship()[0].number).at(-1)!, /Version PR #\d+ sets 2\.0\.7 \(42\)/);

  t.github.ci = "success";
  t.advance(3);
  await t.run();
  assert.ok(t.github.merged.includes(pr.number), "merged once green");
  assert.equal(t.github.dispatches.length, 1);
  assert.deepEqual([t.github.dispatches[0].inputs.version_code, t.github.dispatches[0].inputs.version_name], ["42", "2.0.7"]);
  t.finish("success");
  t.advance(3);
  await t.run();
  assert.equal(t.github.get(OWNER, NAME, t.ship()[0].number).state, "closed");
});

test("an Expo app's version PR sets app.json, with no Gradle file (android/ is made by prebuild)", async () => {
  const t = setup({ paths: ["apps/mobile/"], bump: { json: [{ path: "apps/mobile/app.json", name: "expo.version", code: "expo.android.versionCode" }] } });
  t.github.files.set("apps/mobile/app.json", JSON.stringify({ expo: { name: "Thumble", version: "1.1.1", android: { package: PKG, versionCode: 3 } } }, null, 2) + "\n");
  await t.run();
  t.confirm();
  t.merge(6, "Fix pairing", ["apps/mobile/src/pair.ts"]);
  t.advance(3);
  await t.run();
  t.advance(61);
  t.github.ci = "pending";
  await t.run();
  const commit = t.github.fileCommits[0];
  assert.deepEqual(commit.files.map(f => f.path), ["apps/mobile/app.json"]);
  assert.deepEqual(JSON.parse(commit.files[0].content).expo, { name: "Thumble", version: "2.0.7", android: { package: PKG, versionCode: 42 } });
});

test("when the default branch already holds the version, no empty version PR: the build starts from its head, with a timed skipped step", async () => {
  // Thumble, 2026-12-21: app.json on main already had 1.1.2 (12) and the train opened a version PR with no changes
  // (isolated-tech/Thumble#46), then failed on that PR's unrelated CI.
  const t = setup({ paths: ["apps/mobile/"], bump: { json: [{ path: "apps/mobile/app.json", name: "expo.version", code: "expo.android.versionCode" }] } });
  // Formatted differently from what bumpJson writes: the values decide, not the text.
  t.github.files.set("apps/mobile/app.json", JSON.stringify({ expo: { name: "Thumble", version: "2.0.7", android: { package: PKG, versionCode: 42 } } }, null, 4));
  await t.run();
  t.confirm();
  t.merge(6, "Fix pairing", ["apps/mobile/src/pair.ts"]);
  t.advance(3);
  await t.run();
  t.advance(61);
  t.github.ci = "pending";
  await t.run();
  assert.equal(t.github.fileCommits.length, 0, "nothing to commit");
  assert.equal([...t.github.pulls.values()].filter(p => p.branch.startsWith("isobot/play-version-")).length, 0, "no version PR");
  assert.equal(t.github.dispatches.length, 1, "dispatched at once, not after a PR's CI");
  assert.deepEqual([t.github.dispatches[0].inputs.version_code, t.github.dispatches[0].inputs.version_name], ["42", "2.0.7"]);
  assert.equal(t.github.dispatches[0].ref, "main");
  const comments = t.github.commentsFor(OWNER, NAME, t.ship()[0].number);
  assert.ok(comments.some(c => /No version PR: the default branch already sets 2\.0\.7 \(42\)/.test(c)));
  const step = t.store.eventsOfKind(["train_step"], "1970-01-01T00:00:00Z")[0];
  assert.ok(step, "a train_step event records the skipped step");
  const data = step.data as { step: string; skipped?: string; ms: number };
  assert.equal(data.step, "version PR");
  assert.match(data.skipped ?? "", /already has 2\.0\.7 \(42\)/);
  assert.equal(typeof data.ms, "number");
});

test("a version PR carries only the files that change", async () => {
  const t = setup({ bump: { gradle: "android/app/build.gradle.kts", json: [{ path: "android/scope.json", name: "release.name", code: "release.code" }] } });
  t.github.files.set("android/app/build.gradle.kts", GRADLE)
    .set("android/scope.json", "{\n  \"release\": {\n    \"name\": \"2.0.7\",\n    \"code\": 42\n  }\n}\n");
  await t.run();
  t.confirm();
  t.merge(6, "Fix Android sync", ["android/app/Sync.kt"]);
  t.advance(3);
  await t.run();
  t.advance(61);
  t.github.ci = "pending";
  await t.run();
  assert.deepEqual(t.github.fileCommits[0].files.map(f => f.path), ["android/app/build.gradle.kts"]);
  assert.equal(t.github.dispatches.length, 0, "the build still waits for the version PR");
});

test("jsonHolds compares dotted keys by value", () => {
  const text = JSON.stringify({ expo: { version: "1.1.2", android: { versionCode: 12 } } });
  assert.equal(jsonHolds(text, [{ key: "expo.version", value: "1.1.2" }, { key: "expo.android.versionCode", value: 12 }]), true);
  assert.equal(jsonHolds(text, [{ key: "expo.version", value: "1.1.2" }, { key: "expo.android.versionCode", value: 13 }]), false);
  assert.equal(jsonHolds(text, [{ key: "expo.android.versionCode", value: "12" }]), false, "a string isn't the number");
  assert.equal(jsonHolds(text, [{ key: "expo.ios.buildNumber", value: "12" }]), false);
});

test("playTrain.bump needs somewhere to write the version", async () => {
  const { validateConfig } = await import("./config.js");
  const config = testConfig();
  const playTrain = { packageName: PKG, everyHours: 24, holdMinutes: 60 };
  config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], playTrain: { ...playTrain, bump: {} } };
  assert.throws(() => validateConfig(config), /playTrain.bump needs a gradle file or json files/);
  config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], playTrain: { ...playTrain, bump: { json: [{ path: "app.json", name: "expo.version" }] } } };
  validateConfig(config);
});

test("a version PR that fails CI is closed and the build doesn't start", async () => {
  const t = setup({ bump: { gradle: "android/app/build.gradle.kts" } });
  t.github.files.set("android/app/build.gradle.kts", GRADLE);
  await t.run();
  t.confirm();
  t.merge(6, "Fix Android sync", ["android/app/Sync.kt"]);
  t.advance(3);
  await t.run();
  t.advance(61);
  t.github.ci = "failure";
  await t.run();
  t.advance(3);
  await t.run();
  assert.equal(t.github.dispatches.length, 0);
  assert.equal([...t.github.pulls.values()].find(p => p.branch === "isobot/play-version-42")!.state, "closed");
  assert.match(t.github.commentsFor(OWNER, NAME, t.ship()[0].number).at(-1)!, /didn't reach Google Play: version PR #\d+ failed CI/);
  assert.equal(t.store.cursor(key("running")), "");
});

test("a version PR merge refused for a required check that hasn't finished waits and tries again", async () => {
  const t = setup({ bump: { gradle: "android/app/build.gradle.kts" } });
  t.github.files.set("android/app/build.gradle.kts", GRADLE);
  await t.run();
  t.confirm();
  t.merge(6, "Fix Android sync", ["android/app/Sync.kt"]);
  t.advance(3);
  await t.run();
  t.advance(61);
  await t.run();
  const pr = [...t.github.pulls.values()].find(p => p.branch === "isobot/play-version-42")!;
  // Every check GitHub listed is green, but a required job behind a `needs:` hasn't been created yet.
  t.github.ci = "success";
  const merge = t.github.merge.bind(t.github);
  let refusals = 2;
  t.github.merge = async (...args: Parameters<typeof merge>) => {
    if (refusals-- > 0) throw new Error("Repository rule violations found\n\n5 of 9 required status checks have not succeeded: 1 expected.");
    return merge(...args);
  };
  t.advance(3);
  await t.run();
  assert.equal(pr.state, "open", "the version PR stays open");
  assert.equal(t.github.dispatches.length, 0);
  t.advance(10);
  await t.run();
  t.advance(10);
  await t.run();
  assert.ok(t.github.merged.includes(pr.number), "merged once GitHub accepts it");
  assert.equal(t.github.dispatches.length, 1);
});

test("a version PR still refused for pending checks at its deadline is closed", async () => {
  const t = setup({ bump: { gradle: "android/app/build.gradle.kts" } });
  t.github.files.set("android/app/build.gradle.kts", GRADLE);
  await t.run();
  t.confirm();
  t.merge(6, "Fix Android sync", ["android/app/Sync.kt"]);
  t.advance(3);
  await t.run();
  t.advance(61);
  await t.run();
  t.github.ci = "success";
  t.github.merge = async () => { throw new Error("2 of 9 required status checks are expected."); };
  t.advance(3);
  await t.run();
  assert.equal([...t.github.pulls.values()].find(p => p.branch === "isobot/play-version-42")!.state, "open");
  t.advance(121);
  await t.run();
  assert.equal(t.github.dispatches.length, 0);
  assert.equal([...t.github.pulls.values()].find(p => p.branch === "isobot/play-version-42")!.state, "closed");
  assert.match(t.github.commentsFor(OWNER, NAME, t.ship()[0].number).at(-1)!, /version PR #\d+ couldn't merge: 2 of 9 required status checks are expected/);
});

test("a run that failed after the phone upload still counts, with a warning", async () => {
  const t = setup();
  await t.run();
  t.confirm();
  t.merge(6, "Fix Android sync", ["android/app/Sync.kt"]);
  t.advance(3);
  await t.run();
  t.advance(61);
  await t.run();
  t.finish("failure");
  t.github.artifacts.set(t.github.runs[0].id, ["play-release"]);
  t.advance(3);
  await t.run();
  const comment = t.github.commentsFor(OWNER, NAME, t.ship()[0].number).at(-1)!;
  assert.match(comment, /is on the internal track[\s\S]*⚠️ But the run ended failure after the upload/);
  assert.equal((JSON.parse(t.store.cursor(key("builds"))!) as PlayBuild[]).length, 1);
});

test("an iOS-only urgent fix doesn't hurry the Android build", async () => {
  const t = setup({ fastLane: {} });
  await t.run();
  t.confirm();
  t.store.setCursor(key("last"), new Date("2026-11-16T11:00:00Z").toISOString());
  t.merge(6, "Fix Android sync", ["android/app/Sync.kt"]);
  t.merge(7, "Fix iOS crash", ["IsoMe/Crash.swift"], ["isobot:hotfix"]);
  t.github.prFiles.set(107, ["IsoMe/Crash.swift"]);
  t.advance(10);
  await t.run();
  assert.equal(t.ship().length, 0);
});

test("the train's own version PR isn't listed as a change", async () => {
  const t = setup();
  await t.run();
  t.confirm();
  t.merge(6, "Android 2.0.7 (42): version for the Google Play release", ["android/app/build.gradle.kts"]);
  t.advance(30);
  await t.run();
  assert.equal(t.ship().length, 0);
});

test("with train checks, the version PR merges only once they pass; a failure closes it and the work waits", async () => {
  let gate: "running" | "pass" | "fail" = "running";
  const t = setup({ bump: { gradle: "android/app/build.gradle.kts", changelog: "android/CHANGELOG.android.md" } }, undefined, {
    check: async (_o, _r, _pr, train) => { assert.equal(train, "play"); return gate === "fail" ? { state: "fail", seconds: 46, summary: "`gradle`\n\nChangelogParserTest FAILED" } : { state: gate }; },
  });
  t.github.files.set("android/app/build.gradle.kts", GRADLE).set("android/CHANGELOG.android.md", CHANGELOG);
  await t.run();
  t.confirm();
  t.merge(6, "Fix Android sync", ["android/app/Sync.kt"]);
  t.advance(3);
  await t.run();
  t.advance(61);
  t.github.ci = "success";
  await t.run();
  const pr = [...t.github.pulls.values()].find(p => p.branch === "isobot/play-version-42")!;
  t.advance(3);
  await t.run();
  assert.ok(!t.github.merged.includes(pr.number), "CI is green, the train checks still run");
  assert.equal(t.github.dispatches.length, 0);
  gate = "fail";
  t.advance(3);
  await t.run();
  assert.ok(!t.github.merged.includes(pr.number));
  assert.equal(t.github.dispatches.length, 0, "no release from a version PR that fails the app's tests");
  assert.match(t.github.commentsFor(OWNER, NAME, pr.number).at(-1)!, /train checks failed[\s\S]*ChangelogParserTest FAILED/);
  assert.match(t.github.commentsFor(OWNER, NAME, t.ship()[0].number).at(-1)!, /failed the train checks/);
});

/** A train that has shipped up to c0 and whose Play has 42 (2.0.7) on internal, uploaded by a hand-dispatched run. */
async function manualUpload(t: ReturnType<typeof setup>) {
  await t.run(); // starts from today's head
  t.merge(6, "Fix Android sync", ["android/app/Sync.kt"]);
  t.github.add(OWNER, NAME, 50, "Ship Android Whereday", []); // a failed train run's ship issue, still open
  const built = t.github.history.at(-1)!.sha;
  const internal = t.play.tracks.find(x => x.track === "internal")!;
  internal.releases = [{ name: "2.0.7", versionCodes: ["42"], status: "completed" }];
  return built;
}

test("a build uploaded to internal outside the train is adopted: promoted after the soak, not rebuilt", async () => {
  const t = setup({ production: {} });
  const built = await manualUpload(t);
  t.github.descendants.set("c0", [built]);
  t.github.tags.set("android/v2.0.7", built);
  const uploadedAt = "2026-11-16T11:00:00.000Z";
  t.github.runs.push({ id: 9, name: "manual-fdroid-unblock", status: "completed", conclusion: "success", headSha: built,
    url: `https://github.com/${REPO}/actions/runs/9`, createdAt: uploadedAt, updatedAt: uploadedAt });
  t.advance(3);
  await t.run();
  const builds = JSON.parse(t.store.cursor(key("builds"))!) as PlayBuild[];
  assert.equal(builds.length, 1);
  assert.deepEqual([builds[0].versionCode, builds[0].versionName, builds[0].sha, builds[0].at], [42, "2.0.7", built, uploadedAt]);
  assert.deepEqual(builds[0].changes.map(c => c.pr), [106]);
  assert.equal(JSON.parse(t.store.cursor(key("shipped"))!).sha, built);
  assert.equal(t.github.issues.get(`${REPO}#50`)?.state, "closed", "the open ship issue is closed");
  assert.match(t.github.commentsFor(OWNER, NAME, 50).join("\n"), /outside the train/);
  assert.equal(t.ship().filter(i => i.state === "open").length, 0, "the next train doesn't rebuild it");
  t.advance(60);
  await t.run();
  assert.equal(t.ship().filter(i => i.state === "open").length, 0);
  // Out for 48 h: the weekly release takes it.
  t.advance(49 * 60);
  await t.run();
  assert.match(t.releaseIssue()?.title ?? "", /Release Android 2\.0\.7/);
});

test("an internal build with no traceable run records nothing and posts one notice", async () => {
  const t = setup({ production: {} });
  await manualUpload(t);
  t.advance(3);
  await t.run();
  t.advance(61); // the next look for outside builds
  await t.run();
  assert.equal(t.store.cursor(key("builds")) ?? "", "");
  assert.equal(t.posted.filter(p => /couldn't find the release run/.test(p)).length, 1);
});

test("the normal path is unchanged: a build the train records isn't adopted again", async () => {
  const t = setup({ production: {} });
  await t.run();
  t.store.setCursor(key("builds"), JSON.stringify([{ versionCode: 41, versionName: "2.0.6", sha: "c0", at: "2026-11-10T00:00:00Z", changes: [] }]));
  t.advance(3);
  await t.run();
  assert.equal(JSON.parse(t.store.cursor(key("builds"))!).length, 1);
  assert.equal(t.posted.filter(p => /outside the Play train|couldn't find/.test(p)).length, 0);
});

test("adopting: a run found by its version code (no tag) counts even when a later step failed, with the artifact", async () => {
  const t = setup({ production: {} });
  const built = await manualUpload(t);
  t.github.descendants.set("c0", [built]);
  t.github.runs.push({ id: 9, name: "manual Android Play release 2.0.7 (42)", status: "completed", conclusion: "failure", headSha: built,
    url: `https://github.com/${REPO}/actions/runs/9`, createdAt: "2026-11-16T11:00:00.000Z", updatedAt: "2026-11-16T11:30:00.000Z" });
  t.advance(3);
  await t.run();
  assert.equal(t.store.cursor(key("builds")) ?? "", "", "a failed run without the upload artifact isn't the upload");
  t.github.artifacts.set(9, ["play-release"]);
  t.advance(61);
  await t.run();
  const builds = JSON.parse(t.store.cursor(key("builds"))!) as PlayBuild[];
  assert.deepEqual([builds[0].versionCode, builds[0].sha, builds[0].at], [42, built, "2026-11-16T11:30:00.000Z"]);
});

test("adopting: a tag with no findable run is adopted with the soak starting now", async () => {
  const t = setup({ production: {} });
  const built = await manualUpload(t);
  t.github.descendants.set("c0", [built]);
  t.github.tags.set("android/v2.0.7", built);
  t.advance(3);
  await t.run();
  const builds = JSON.parse(t.store.cursor(key("builds"))!) as PlayBuild[];
  assert.equal(builds[0].at, new Date("2026-11-16T12:03:00Z").toISOString());
});

test("adopting: nothing happens while the train runs a build, for a build older than shipped, or one already on production", async () => {
  const t = setup({ production: {} });
  const built = await manualUpload(t);
  t.github.descendants.set("c0", [built]);
  t.github.tags.set("android/v2.0.7", built);
  t.store.setCursor(key("running"), JSON.stringify({ issue: 50, versionCode: 42, versionName: "2.0.7", isobotId: "x", startedAt: "2026-11-16T12:00:00Z", runId: 1, sha: built, changes: [], notes: { headline: "", items: [], whatsNew: "" }, announcedAt: "2026-11-16T12:00:00Z" }));
  t.advance(3);
  await t.run();
  assert.equal(t.store.cursor(key("builds")) ?? "", "", "running: left to follow()");
  t.store.setCursor(key("running"), "");
  t.store.setCursor(key("shipped"), JSON.stringify({ sha: "c9", at: "2026-11-16T12:00:00Z" })); // the train is already past the tag
  t.advance(61);
  await t.run();
  assert.equal(t.store.cursor(key("builds")) ?? "", "", "older than shipped: not adopted");
  assert.equal(t.posted.filter(p => /couldn't find/.test(p)).length, 0, "and no notice either");
  t.store.setCursor(key("shipped"), JSON.stringify({ sha: "c0", at: "2026-11-16T12:00:00Z" }));
  t.play.tracks.find(x => x.track === "production")!.releases = [{ name: "2.0.7", versionCodes: ["42"], status: "completed" }];
  t.advance(61);
  await t.run();
  assert.equal(t.store.cursor(key("builds")) ?? "", "", "already on production: not adopted");
});

test("adopting: an internal build on a reserved version line is never the train's", async () => {
  const t = setup({ production: {}, reservedVersions: ["^2\\.90\\."] });
  const built = await manualUpload(t);
  t.github.descendants.set("c0", [built]);
  t.play.tracks.find(x => x.track === "internal")!.releases = [{ name: "2.90.1", versionCodes: ["42"], status: "completed" }];
  t.github.tags.set("android/v2.90.1", built);
  t.advance(3);
  await t.run();
  assert.equal(t.store.cursor(key("builds")) ?? "", "", "not adopted");
  assert.equal(t.github.issues.get(`${REPO}#50`)?.state, "open", "the train's own ship issue stays open");
  assert.equal(t.posted.filter(p => /outside the Play train|couldn't find/.test(p)).length, 0);
});

test("a day of ticks opens few Play edits: Google caps the edits created per day, and releases need them too", async () => {
  // Tuesday 11:00, the weekly slot already handled, with a build waiting for next week.
  const t = setup({ production: {}, fastLane: {} }, local(24, 11));
  t.store.setCursor(key("shipped"), JSON.stringify({ sha: "c0", at: local(24, 9).toISOString() }));
  t.store.setCursor(key("production-slot"), local(24, 10).toISOString());
  t.store.setCursor(key("builds"), JSON.stringify([build(41, "2.0.6", local(24, 9))]));
  for (let minutes = 0; minutes < 24 * 60; minutes += 2) {
    await t.run();
    t.advance(2);
  }
  assert.ok(t.play.state.edits > 0, "it still looks for outside builds");
  assert.ok(t.play.state.edits <= 24, `${t.play.state.edits} edits in a day`);
});

test("a waiting build asks Google once an hour while the edit quota is used up, then starts", async () => {
  const t = setup();
  await t.run();
  t.merge(6, "Fix Android sync", ["android/app/Sync.kt"]);
  t.advance(3);
  await t.run();
  await t.github.addLabels(OWNER, NAME, t.ship()[0].number, ["isobot:ready"]);
  t.play.state.quotaOut = true;
  t.play.state.edits = 0;
  for (let minutes = 0; minutes < 5 * 60; minutes += 2) {
    t.advance(2);
    await t.run();
  }
  assert.ok(t.play.state.edits >= 4 && t.play.state.edits <= 6, `${t.play.state.edits} tries in 5 hours`);
  assert.equal(t.github.dispatches.length, 0);
  assert.ok(t.store.cursor(key("pending")), "the build keeps waiting");
  t.play.state.quotaOut = false;
  t.advance(61);
  await t.run();
  assert.equal(t.github.dispatches.length, 1, "it starts by itself once Google takes edits again");
});

test("a promotion refused for the edit quota stays announced and goes once Google takes edits again", async () => {
  const t = setup({ production: {} }, local(24, 10, 5));
  t.store.setCursor(key("shipped"), JSON.stringify({ sha: "c0", at: local(20, 0).toISOString() }));
  t.store.setCursor(key("builds"), JSON.stringify([build(41, "2.0.6", local(21, 9))]));
  await t.run();
  const issue = t.releaseIssue()!;
  await t.github.addLabels(OWNER, NAME, issue.number, ["isobot:ready"]);
  t.play.state.quotaOut = true;
  t.advance(3);
  await t.run();
  assert.ok(t.store.cursor(key("production-pending")), "not dropped until next week");
  assert.equal(t.github.commentsFor(OWNER, NAME, issue.number).filter(c => /Couldn't promote/.test(c)).length, 0);
  t.play.state.quotaOut = false;
  t.advance(61);
  await t.run();
  assert.equal(t.play.commits.length, 1);
  assert.equal(t.github.get(OWNER, NAME, issue.number).state, "closed");
});
