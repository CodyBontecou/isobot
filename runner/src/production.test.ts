import assert from "node:assert/strict";
import { test } from "node:test";
import type { FastLaneConfig, GateConfig, RunnerConfig, ProductionConfig } from "./config.js";
import { isReleaseIssue } from "./dashboard.js";
import { GateRunner, gateRecords } from "./gate.js";
import { Notifier } from "./notify.js";
import { lastSlot, nextSlot, ProductionRelease, type ProductionDeps } from "./production.js";
import { Store } from "./store.js";
import { FakeGitHub, testConfig } from "./testing.js";
import type { AppStatus, BetaBuild } from "./train.js";

const REPO = "codybontecou/vox.md";
const [OWNER, NAME] = REPO.split("/");
const key = (what: string) => `train:${REPO}:${what}`.toLowerCase();

/** Local times, so the weekday and hour match however the machine's clock is set. Nov 24 2026 is a Tuesday. */
const local = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute);

function setup(opts: { production?: ProductionConfig; status?: AppStatus; now?: Date; fastLane?: FastLaneConfig; listing?: (owner: string, repo: string) => Promise<string | null>;
  gate?: GateConfig; extra?: Partial<ProductionDeps>; reservedVersions?: string[] } = {}) {
  const config: RunnerConfig = testConfig();
  config.repos = {
    [REPO]: { ownerAutonomy: "merge", checks: ["make test"], train: {
      appId: "6758967337", project: "Voxboard.xcodeproj", scheme: "Voxboard", everyHours: 24, holdMinutes: 60,
      testflight: { group: "Public beta" }, launch: { channelId: "123456789012345678", name: "Vox.md" },
      production: opts.production ?? {},
      ...(opts.fastLane ? { fastLane: opts.fastLane } : {}),
      ...(opts.gate ? { gate: opts.gate } : {}),
      ...(opts.reservedVersions ? { reservedVersions: opts.reservedVersions } : {}),
    } },
  };
  const store = new Store(":memory:");
  const github = new FakeGitHub();
  let now = opts.now ?? local(24, 10, 5);
  const app = { status: opts.status ?? { version: "3.0.4", state: "READY_FOR_DISTRIBUTION" } as AppStatus };
  const beta = new Map<string, string>();
  const calls: string[][] = [];
  const failing = new Set<string>();
  const state = { phased: false, phasedSticks: true };
  const posted: string[] = [];
  const harness = { locales: [{ id: "loc-en" }, { id: "loc-de" }] as { id: string; attributes?: { locale: string } }[] };
  const notifier = new Notifier({ webhookUrl: "https://discord.test/hook", fetcher: (async (_url: string, init: RequestInit) => {
    posted.push(JSON.parse(String(init.body)).content);
    return new Response(null, { status: 204 });
  }) as typeof fetch });
  const release = new ProductionRelease({
    config, store, github, notifier,
    now: () => now,
    appStatus: async () => app.status,
    betaState: async (_app, _platform, build) => beta.get(build) ?? null,
    ...opts.extra,
    ...(opts.listing ? { listing: async (owner: string, repo: string) => { calls.push(["listing", owner, repo]); return opts.listing!(owner, repo); } } : {}),
    asc: async args => {
      calls.push(args);
      const verb = args.slice(0, 3).join(" ");
      if ([...failing].some(f => verb.startsWith(f))) return { ok: false, stdout: "", output: "boom" };
      if (verb.startsWith("builds list")) return { ok: true, stdout: JSON.stringify({ data: [{ id: "build-id-1" }] }), output: "" };
      if (verb.startsWith("versions list")) return { ok: true, stdout: JSON.stringify({ data: [{ id: "version-id-1" }] }), output: "" };
      if (verb.startsWith("localizations list")) return { ok: true, stdout: JSON.stringify({ data: harness.locales }), output: "" };
      if (verb === "versions phased-release view") return { ok: true, stdout: JSON.stringify({ data: { id: state.phased ? "phased-1" : "" } }), output: "" };
      if (verb === "versions phased-release create") { state.phased = state.phasedSticks; return { ok: true, stdout: "{}", output: "" }; }
      return { ok: true, stdout: "{}", output: "" };
    },
  });
  const betas = (entries: BetaBuild[]) => store.setCursor(key("betas"), JSON.stringify(entries));
  const run = async () => { for (const p of await release.tick()) await p; };
  return Object.assign(harness, {
    store, github, app, beta, calls, failing, state, posted, betas, run, release,
    // Past the 5-minute check spacing.
    advance: (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); },
    releaseIssue: () => [...github.issues.values()].find(i => i.title.startsWith("Release ")),
  });
}

const job = (number: number, title: string) => ({ id: `${REPO}#${number}`, number, title, prNumber: number + 100 });
const entry = (version: string, build: string, at: Date, jobs: BetaBuild["jobs"], hotfix?: number[]): BetaBuild =>
  ({ version, build, at: at.toISOString(), jobs, ...(hotfix ? { hotfix } : {}) });

test("weekly slots are local weekday and hour", () => {
  assert.deepEqual(lastSlot(local(24, 10, 5), 2, 10), local(24, 10));
  assert.deepEqual(lastSlot(local(24, 9, 59), 2, 10), local(17, 10), "before the hour, last week's slot");
  assert.deepEqual(lastSlot(local(27, 8), 2, 10), local(24, 10));
  assert.deepEqual(nextSlot(local(24, 10, 5), 2, 10), new Date(2026, 11, 1, 10));
});

test("the owner's ready label sends a weekly release before its hold ends: it stages, turns on phased release and submits the soaked build", async () => {
  const t = setup();
  t.betas([
    entry("3.0.5", "202611201000", local(20, 10), [job(85, "One-tap recording")]),
    entry("3.0.5", "202611211000", local(21, 10), [job(86, "Lock screen fix")]),
    entry("3.0.5", "202611240900", local(24, 9), [job(87, "Too fresh")]),
  ]);
  t.beta.set("202611201000", "IN_BETA_TESTING").set("202611211000", "IN_BETA_TESTING").set("202611240900", "IN_BETA_TESTING");
  await t.run();
  const issue = t.releaseIssue()!;
  assert.equal(issue.title, "Release 3.0.5 to the App Store");
  assert.match(issue.body, /TestFlight build \*\*3\.0\.5 \(202611211000\)\*\*, with external testers for 72 h/);
  assert.match(issue.body, /#85 One-tap recording[\s\S]*#86 Lock screen fix/);
  assert.doesNotMatch(issue.body, /Too fresh/, "a build younger than minBetaHours isn't included");
  assert.match(issue.body, /7-day phased release/);
  assert.match(issue.body, /Submits 4 h after this issue was opened[\s\S]*`isobot:ready` to submit it right away/);
  assert.doesNotMatch(issue.body, /waits for you/, "no release waits for the owner, the first one included");

  t.advance(60);
  await t.run();
  assert.equal(t.calls.length, 0, "nothing is submitted during the 4 h hold");

  await t.github.addLabels(OWNER, NAME, issue.number, ["isobot:ready"]);
  t.advance(6);
  await t.run();
  const verbs = t.calls.map(c => c.slice(0, 3).join(" "));
  assert.deepEqual(verbs, [
    "builds list --app", "release stage --app", "versions list --app", "localizations list --version",
    "localizations update --id", "localizations update --id", "versions update --version-id",
    "versions phased-release view", "versions phased-release create", "versions phased-release view", "review submit --app",
  ]);
  const stage = t.calls[1];
  assert.deepEqual(stage.slice(stage.indexOf("--version"), stage.indexOf("--version") + 4), ["--version", "3.0.5", "--build-id", "build-id-1"]);
  assert.ok(stage.join(" ").includes("--copy-metadata-from 3.0.4 --exclude-fields whatsNew"));
  assert.ok(t.calls[0].join(" ").includes("--build-number 202611211000"));
  assert.ok(t.calls[6].join(" ").includes("--release-type AFTER_APPROVAL"));
  assert.ok(t.calls.at(-1)!.join(" ").includes("--version-id version-id-1 --build-id build-id-1"));

  assert.equal(t.github.get(OWNER, NAME, issue.number).state, "closed");
  const left = JSON.parse(t.store.cursor(key("betas"))!) as BetaBuild[];
  assert.deepEqual(left.map(e => e.build), ["202611240900"], "released builds leave the history; the fresh one waits for next week");
  assert.equal(JSON.parse(t.store.cursor(key("launch-appstore"))!).version, "3.0.5");
  assert.ok(t.posted.some(m => /submitted for App Review with a 7-day phased release/.test(m)));
  // Each change's reporters hear once 3.0.5 is live (reporters.ts).
  const release = JSON.parse(t.store.cursor(`reporters-release:appstore:${REPO.toLowerCase()}/86`)!);
  assert.deepEqual([release.version, release.appId, release.gradual], ["3.0.5", "6758967337", true]);
});

test("a TestFlight build on a reserved version line never goes to the App Store; its changes ride with the next build", async () => {
  // Health.md, 2026-12-27: the train uploaded main as 4.90.1, the family beta's line, before reservedVersions existed.
  const reservedVersions = ["^4\\.90\\."];
  const t = setup({ reservedVersions });
  t.betas([
    entry("3.0.5", "202611201000", local(20, 10), [job(85, "One-tap recording")]),
    entry("4.90.1", "202611211000", local(21, 10), [job(86, "Bedtime averages")]),
    entry("3.0.5", "202611231000", local(23, 10), [job(87, "Too fresh")]),
  ]);
  for (const build of ["202611201000", "202611211000", "202611231000"]) t.beta.set(build, "IN_BETA_TESTING");
  await t.run();
  const issue = t.releaseIssue()!;
  assert.equal(issue.title, "Release 3.0.5 to the App Store", "not 4.90.1, the newest soaked build");
  assert.match(issue.body, /TestFlight build \*\*3\.0\.5 \(202611201000\)\*\*/);
  assert.doesNotMatch(issue.body, /Bedtime averages/, "built after the pick: next week's");

  // A build of the train's own line after the reserved one carries its changes.
  const u = setup({ reservedVersions });
  u.betas([
    entry("4.90.1", "202611211000", local(21, 10), [job(86, "Bedtime averages")]),
    entry("3.0.5", "202611220900", local(22, 9), [job(87, "Lock screen fix")]),
  ]);
  u.beta.set("202611211000", "IN_BETA_TESTING").set("202611220900", "IN_BETA_TESTING");
  await u.run();
  assert.equal(u.releaseIssue()!.title, "Release 3.0.5 to the App Store");
  assert.match(u.releaseIssue()!.body, /#86 Bedtime averages[\s\S]*#87 Lock screen fix/);

  // Once a release after it is on the App Store, the reserved build leaves the history; before that it stays.
  const v = setup({ reservedVersions, status: { version: "3.0.6", state: "READY_FOR_DISTRIBUTION" } });
  v.betas([
    entry("3.0.6", "202611200900", local(20, 9), [job(84, "Released")]),
    entry("4.90.1", "202611211000", local(21, 10), [job(86, "Bedtime averages")]),
    entry("3.0.6", "202611220900", local(22, 9), [job(87, "Lock screen fix")]),
    entry("4.90.2", "202611231000", local(23, 10), [job(88, "Later reserved")]),
    entry("3.0.7", "202611240900", local(24, 9), [job(89, "Too fresh")]),
  ]);
  await v.run();
  const left = JSON.parse(v.store.cursor(key("betas"))!) as BetaBuild[];
  assert.deepEqual(left.map(e => e.version), ["4.90.2", "3.0.7"]);
  assert.equal(v.releaseIssue(), undefined, "a reserved build is never picked, soaked or not");
});

test("every week, the first one included, goes on its own after the hold, and only once per week", async () => {
  const t = setup({ production: { holdHours: 4 } });
  t.betas([entry("3.0.5", "202611201000", local(20, 10), [job(85, "One-tap recording")])]);
  t.beta.set("202611201000", "IN_BETA_TESTING");
  await t.run();
  assert.match(t.releaseIssue()!.body, /Submits 4 h after/);
  t.advance(3 * 60);
  await t.run();
  assert.equal(t.calls.length, 0, "still in the hold");
  t.advance(61);
  await t.run();
  assert.ok(t.calls.some(c => c[0] === "review"));
  const issues = t.github.issues.size;
  t.app.status = { version: "3.0.5", state: "READY_FOR_DISTRIBUTION" };
  t.advance(24 * 60);
  await t.run();
  assert.equal(t.github.issues.size, issues, "no second release the same week");
});

test("without a soaked build, the week is skipped with one note", async () => {
  const t = setup();
  t.betas([entry("3.0.5", "202611240900", local(24, 9), [job(87, "Fresh")])]);
  t.beta.set("202611240900", "IN_BETA_TESTING");
  await t.run();
  assert.equal(t.releaseIssue(), undefined);
  assert.equal(t.posted.length, 1);
  assert.match(t.posted[0], /no weekly App Store release\. No TestFlight build ahead of 3\.0\.4 has been with external testers for 48 h yet/);
  t.advance(60);
  await t.run();
  assert.equal(t.posted.length, 1, "said once");
});

test("builds testers can't install, and builds the App Store already has, aren't released", async () => {
  const t = setup({ status: { version: "3.0.5", state: "READY_FOR_DISTRIBUTION" } });
  t.betas([
    entry("3.0.5", "202611180000", local(18, 0), [job(80, "Shipped by hand")]),
    entry("3.0.6", "202611200000", local(20, 0), [job(81, "Rejected beta")]),
  ]);
  t.beta.set("202611200000", "BETA_REJECTED");
  await t.run();
  assert.equal(t.releaseIssue(), undefined);
  assert.deepEqual((JSON.parse(t.store.cursor(key("betas"))!) as BetaBuild[]).map(e => e.version), ["3.0.6"], "3.0.5 is on the App Store, so its builds are dropped");
});

test("a version already in App Review holds the weekly release until it clears", async () => {
  const t = setup({ status: { version: "3.0.5", state: "WAITING_FOR_REVIEW" } });
  t.betas([entry("3.0.6", "202611200000", local(20, 0), [job(81, "Fix")])]);
  t.beta.set("202611200000", "IN_BETA_TESTING");
  await t.run();
  assert.equal(t.releaseIssue(), undefined);
  assert.equal(t.posted.length, 0);
  t.app.status = { version: "3.0.5", state: "READY_FOR_DISTRIBUTION" };
  t.advance(24 * 60);
  await t.run();
  assert.equal(t.releaseIssue()!.title, "Release 3.0.6 to the App Store", "it catches up later in the week");
});

test("never submits when the phased release can't be confirmed", async () => {
  const t = setup();
  t.store.setCursor(key("production-confirmed"), "1");
  t.state.phasedSticks = false;
  t.betas([entry("3.0.5", "202611200000", local(20, 0), [job(85, "Fix")])]);
  t.beta.set("202611200000", "IN_BETA_TESTING");
  await t.run();
  t.advance(5 * 60);
  await t.run();
  assert.equal(t.calls.some(c => c[0] === "review"), false);
  const issue = t.releaseIssue()!;
  assert.match(t.github.commentsFor(OWNER, NAME, issue.number).at(-1)!, /❌ Couldn't check phased release/);
  assert.equal(t.store.cursor(key("production-pending")), "");
  assert.equal((JSON.parse(t.store.cursor(key("betas"))!) as BetaBuild[]).length, 1, "the build waits for next week");
});

test("the stop label skips the week", async () => {
  const t = setup();
  t.store.setCursor(key("production-confirmed"), "1");
  t.betas([entry("3.0.5", "202611200000", local(20, 0), [job(85, "Fix")])]);
  t.beta.set("202611200000", "IN_BETA_TESTING");
  await t.run();
  await t.github.addLabels(OWNER, NAME, t.releaseIssue()!.number, ["isobot:stop"]);
  t.advance(5 * 60);
  await t.run();
  assert.equal(t.calls.length, 0);
  assert.ok(t.posted.some(m => /App Store release skipped/.test(m)));
});

test("before the TestFlight train has recorded any build, the week passes quietly", async () => {
  const t = setup();
  await t.run();
  assert.equal(t.posted.length, 0);
  assert.equal(t.releaseIssue(), undefined);
  assert.ok(t.store.cursor(key("production-slot")));
});

test("production config is validated", async () => {
  const { validateConfig } = await import("./config.js");
  const config = testConfig();
  const train = { appId: "6758967337", project: "Voxboard.xcodeproj", scheme: "Voxboard", everyHours: 24, holdMinutes: 60 };
  config.repos = { [REPO]: { ownerAutonomy: "merge", checks: ["x"], train: { ...train, production: {} } } };
  assert.throws(() => validateConfig(config), /needs train\.testflight/);
  config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], train: { ...train, testflight: { group: "Beta" }, production: { weekday: 7 } } };
  assert.throws(() => validateConfig(config), /weekday must be 0–6/);
  config.repos[REPO] = { ownerAutonomy: "merge", checks: ["x"], train: { ...train, testflight: { group: "Beta" }, production: { weekday: 2, hour: 10 } } };
  validateConfig(config);
});

// Fast lane: a build with urgent fixes goes to App Review without the soak or the weekly slot.

/** Thursday, far from Tuesday's slot, with the weekly release already handled. */
function fastSetup(fastLane: FastLaneConfig = {}) {
  const t = setup({ fastLane, now: local(26, 15) });
  t.store.setCursor(key("production-confirmed"), "1");
  t.store.setCursor(key("production-slot"), local(24, 10).toISOString());
  t.betas([
    entry("3.0.5", "202611251000", local(25, 10), [job(85, "One-tap recording")]),
    entry("3.0.5", "202611261400", local(26, 14), [job(91, "Fix crash on launch")], [91]),
  ]);
  return t;
}

test("a fast-lane build goes to App Review once processed, with a phased release, after the short hold", async () => {
  const t = fastSetup();
  t.beta.set("202611261400", "PROCESSING");
  await t.run();
  assert.equal(t.releaseIssue(), undefined, "App Review needs a processed build");

  t.beta.set("202611261400", "WAITING_FOR_BETA_REVIEW");
  t.advance(6);
  await t.run();
  const issue = t.releaseIssue()!;
  assert.equal(issue.title, "Release 3.0.5 to the App Store");
  assert.match(issue.body, /fast-lane App Store release/);
  assert.ok(isReleaseIssue(issue.body), "job discovery leaves it to the train");
  assert.match(issue.body, /carries urgent fixes \(#91\)/);
  assert.match(issue.body, /#85 One-tap recording[\s\S]*#91 Fix crash on launch \(PR #191\) 🚑/, "everything since the last App Store release goes with it");
  assert.match(issue.body, /add `isobot:hotfix` to this issue before it submits/);
  assert.match(issue.body, /expedite/);
  assert.match(t.posted.at(-1)!, /🚑 .*takes the fast lane.*Goes to App Review in 30 min with a 7-day phased release/);

  t.advance(20);
  await t.run();
  assert.equal(t.calls.length, 0, "inside the hold");
  t.advance(11);
  await t.run();
  const verbs = t.calls.map(c => c.slice(0, 3).join(" "));
  assert.ok(verbs.includes("versions phased-release create"));
  assert.ok(verbs.includes("review submit --app"));
  assert.ok(t.calls[0].join(" ").includes("--build-number 202611261400"));
  assert.deepEqual(JSON.parse(t.store.cursor(key("betas"))!), [], "released builds leave the history");
  assert.ok(t.posted.some(m => /🚑 .*submitted for App Review with a 7-day phased release/.test(m)));
});

test("the hotfix label on a fast-lane release issue skips the phased release", async () => {
  const t = fastSetup({ releaseHoldMinutes: 0 });
  t.beta.set("202611261400", "IN_BETA_TESTING");
  await t.run();
  const issue = t.releaseIssue()!;
  await t.github.addLabels(OWNER, NAME, issue.number, ["isobot:hotfix"]);
  t.advance(6);
  await t.run();
  const verbs = t.calls.map(c => c.slice(0, 3).join(" "));
  assert.ok(!verbs.some(v => v.startsWith("versions phased-release")), "no phased release");
  assert.ok(verbs.includes("review submit --app"));
  assert.match(t.github.commentsFor(OWNER, NAME, 91).at(-1)!, /released to everyone once approved \(no phased release\)/);
});

test("a hotfix label someone else added to a fast-lane release issue keeps the phased release", async () => {
  const t = fastSetup({ releaseHoldMinutes: 0 });
  t.beta.set("202611261400", "IN_BETA_TESTING");
  await t.run();
  const issue = t.releaseIssue()!;
  await t.github.addLabels(OWNER, NAME, issue.number, ["isobot:hotfix"]);
  t.github.labelers.set(`${REPO}#${issue.number}:isobot:hotfix`, "a-collaborator");
  t.advance(6);
  await t.run();
  const verbs = t.calls.map(c => c.slice(0, 3).join(" "));
  assert.ok(verbs.includes("versions phased-release create"));
  assert.ok(verbs.indexOf("versions phased-release create") < verbs.indexOf("review submit --app"));
});

test("the hotfix label means nothing on a weekly release issue", async () => {
  const t = setup({ production: { holdHours: 0 } });
  t.store.setCursor(key("production-confirmed"), "1");
  t.betas([entry("3.0.5", "202611201000", local(20, 10), [job(85, "One-tap recording")])]);
  t.beta.set("202611201000", "IN_BETA_TESTING");
  await t.run();
  await t.github.addLabels(OWNER, NAME, t.releaseIssue()!.number, ["isobot:hotfix"]);
  t.advance(6);
  await t.run();
  assert.ok(t.calls.some(c => c.slice(0, 3).join(" ") === "versions phased-release create"));
});

test("a stopped, rejected or failed fast lane leaves its fixes for the weekly release, without retrying", async () => {
  const stopped = fastSetup();
  stopped.beta.set("202611261400", "IN_BETA_TESTING");
  await stopped.run();
  await stopped.github.addLabels(OWNER, NAME, stopped.releaseIssue()!.number, ["isobot:stop"]);
  stopped.advance(6);
  await stopped.run();
  stopped.advance(6);
  await stopped.run();
  assert.equal([...stopped.github.issues.values()].filter(i => i.title.startsWith("Release ")).length, 1, "not announced again");
  assert.equal(stopped.calls.length, 0);
  assert.ok(JSON.parse(stopped.store.cursor(key("betas"))!).every((e: BetaBuild) => !e.hotfix));

  const rejected = fastSetup();
  rejected.beta.set("202611261400", "BETA_REJECTED");
  await rejected.run();
  assert.equal(rejected.releaseIssue(), undefined);
  assert.match(rejected.posted.at(-1)!, /can't take the fast lane .*TestFlight says BETA_REJECTED/);

  const failed = fastSetup({ releaseHoldMinutes: 0 });
  failed.beta.set("202611261400", "IN_BETA_TESTING");
  failed.failing.add("review submit");
  await failed.run();
  failed.advance(6);
  await failed.run();
  const calls = failed.calls.length;
  assert.ok(calls > 0);
  failed.advance(6);
  await failed.run();
  assert.equal(failed.calls.length, calls, "no retry loop");
  assert.match(failed.github.commentsFor(OWNER, NAME, failed.releaseIssue()!.number).at(-1)!, /the weekly release tries again/);
});

test("a fast-lane build waits while a version is in App Review", async () => {
  const t = fastSetup();
  t.beta.set("202611261400", "IN_BETA_TESTING");
  t.app.status = { version: "3.0.4", state: "WAITING_FOR_REVIEW" };
  await t.run();
  assert.equal(t.releaseIssue(), undefined);
  t.app.status = { version: "3.0.4", state: "READY_FOR_DISTRIBUTION" };
  t.advance(6);
  await t.run();
  assert.ok(t.releaseIssue());
});

test("an approved ASO listing goes onto the staged version before What's New and submission, and its failure doesn't stop the release", async () => {
  for (const fails of [false, true]) {
    const t = setup({ listing: async () => { if (fails) throw new Error("asc down"); return "keywords set on 3.0.5"; } });
    t.betas([entry("3.0.5", "202611201000", local(20, 10), [job(85, "One-tap recording")])]);
    t.beta.set("202611201000", "IN_BETA_TESTING");
    await t.run();
    await t.github.addLabels(OWNER, NAME, t.releaseIssue()!.number, ["isobot:ready"]);
    t.advance(6);
    await t.run();
    const verbs = t.calls.map(c => c.slice(0, 3).join(" "));
    const at = verbs.indexOf(`listing ${OWNER} ${NAME}`);
    // Before What's New, so a locale the listing adds (es-MX, say) gets What's New too.
    assert.ok(at > verbs.indexOf("versions list --app") && at < verbs.indexOf("localizations list --version"), "after staging, before What's New");
    assert.ok(at < verbs.indexOf("review submit --app"), "before submission");
    assert.equal(verbs.at(-1), "review submit --app", fails ? "submitted anyway" : "submitted");
  }
});

test("What's New is translated per locale; English locales and failed translations keep the English text", async () => {
  const locales = ["en-US", "en-GB", "zh-Hans", "zh-Hant", ...Array.from({ length: 13 }, (_, i) => `x${String.fromCharCode(97 + i)}`)];
  const asked: string[][] = [];
  const t = setup({ extra: { translate: async input => {
    asked.push(input.locales);
    if (!input.locales.includes("zh-Hans")) throw new Error("model down");
    return { "zh-Hans": "修复了锁屏问题。" };
  } } });
  t.locales = locales.map(locale => ({ id: `loc-${locale}`, attributes: { locale } }));
  t.betas([entry("3.0.5", "202611201000", local(20, 10), [job(85, "One-tap recording")])]);
  t.beta.set("202611201000", "IN_BETA_TESTING");
  await t.run();
  await t.github.addLabels(OWNER, NAME, t.releaseIssue()!.number, ["isobot:ready"]);
  t.advance(6);
  await t.run();
  assert.deepEqual(asked.map(a => a.length), [13, 2], "English isn't sent, and locales go in batches");
  const set = new Map(t.calls.filter(c => c.includes("--whats-new")).map(c => [c[c.indexOf("--id") + 1], c[c.indexOf("--whats-new") + 1]]));
  assert.equal(set.size, locales.length, "every locale gets What's New");
  assert.equal(set.get("loc-zh-Hans"), "修复了锁屏问题。");
  for (const locale of locales.filter(l => l !== "zh-Hans")) assert.match(set.get(`loc-${locale}`)!, /One-tap recording/, `${locale} keeps English`);
  assert.equal(t.calls.at(-1)!.slice(0, 2).join(" "), "review submit", "a failed batch doesn't stop the release");
});

function gated(gateOk = true) {
  const runs: { cwd: string; env?: Record<string, string> }[] = [];
  const checkouts: string[] = [];
  const removed: string[] = [];
  const holder: { gate?: GateRunner } = {};
  // The runner records in setup's store, which exists only once setup returns.
  const gate = { run: (...args: Parameters<GateRunner["run"]>) => holder.gate!.run(...args) } as unknown as GateRunner;
  const t = setup({ gate: { command: "smoke", paths: ["apps/mobile/"] }, extra: { gate, repo: () => ({
    sync: async () => "head", pushTag: async () => {},
    checkoutAt: async (sha, name) => { checkouts.push(`${sha}@${name}`); return `/work/${name}`; },
    removeWorkspace: async name => { removed.push(name); },
  }) } });
  holder.gate = new GateRunner({ config: testConfig(), store: t.store, outputDir: () => "/logs/gate",
    run: async (cwd, _command, _t, env) => { runs.push({ cwd, env }); return { ok: gateOk, output: gateOk ? "ok" : "journey pass 2 failed" }; } });
  return { t, runs, checkouts, removed };
}

async function toSubmit(t: ReturnType<typeof setup>) {
  t.beta.set("202611201000", "IN_BETA_TESTING").set("202611211000", "IN_BETA_TESTING");
  await t.run();
  const issue = t.releaseIssue()!;
  await t.github.addLabels(OWNER, NAME, issue.number, ["isobot:ready"]);
  t.advance(6);
  await t.run();
  return issue;
}

test("a release covering a build the gate never covered runs the gate on its commit before staging", async () => {
  const g = gated();
  g.t.betas([
    { ...entry("3.0.5", "202611201000", local(20, 10), [job(85, "One-tap recording")]), sha: "aaa", gate: "aaa" },
    { ...entry("3.0.5", "202611211000", local(21, 10), [job(86, "Lock screen fix")]), sha: "bbb" },
  ]);
  await toSubmit(g.t);
  assert.deepEqual(g.checkouts, ["bbb@gate__3.0.5-202611211000"]);
  assert.deepEqual(g.removed, ["gate__3.0.5-202611211000"]);
  assert.equal(g.runs[0].cwd, "/work/gate__3.0.5-202611211000");
  assert.deepEqual([g.runs[0].env?.ISOBOT_COMMIT, g.runs[0].env?.ISOBOT_BUILD_NUMBER], ["bbb", "202611211000"]);
  assert.deepEqual(gateRecords(g.t.store, OWNER, NAME).map(r => [r.sha, r.ok, r.trigger]), [["bbb", true, "production"]]);
  assert.equal(g.t.calls.at(-1)![0], "review", "then staged and submitted as usual");
});

test("a failed production gate stops the release before anything is staged", async () => {
  const g = gated(false);
  g.t.betas([{ ...entry("3.0.5", "202611211000", local(21, 10), [job(86, "Lock screen fix")]), sha: "bbb" }]);
  const issue = await toSubmit(g.t);
  assert.equal(g.t.calls.length, 0, "App Store Connect is untouched");
  assert.match(g.t.github.commentsFor(OWNER, NAME, issue.number).at(-1)!, /Couldn't pass the release gate[\s\S]*journey pass 2 failed/);
});

test("a release whose builds the gate covered doesn't run it again; one with no recorded commit can't be gated and stops", async () => {
  const g = gated();
  g.t.betas([{ ...entry("3.0.5", "202611211000", local(21, 10), [job(86, "Lock screen fix")]), sha: "bbb", gate: "aaa" }]);
  await toSubmit(g.t);
  assert.equal(g.runs.length, 0);
  assert.equal(g.t.calls.at(-1)![0], "review");

  const old = gated();
  old.t.betas([entry("3.0.5", "202611211000", local(21, 10), [job(86, "Lock screen fix")])]);
  const issue = await toSubmit(old.t);
  assert.equal(old.t.calls.length, 0);
  assert.match(old.t.github.commentsFor(OWNER, NAME, issue.number).at(-1)!, /build 202611211000 has no recorded commit, so the gate can't run on it/);
});
