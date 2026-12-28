import assert from "node:assert/strict";
import { test } from "node:test";
import type { RepoPolicy } from "./config.js";
import type { DeploySignal } from "./github.js";
import { parseIssueFix } from "./github.js";
import { fixReaches, recordBuiltFrom, recordFixedBy, ReleaseDiscovery, targetsFor, type DiscoveryDeps, type IssueFix } from "./reporterDiscovery.js";
import { addReporters, recordRelease, releaseOf, ReporterUpdates, reportersOf, updateText, type Reporter } from "./reporters.js";
import { Store } from "./store.js";
import { FakeGitHub } from "./testing.js";

const T0 = Date.parse("2026-12-25T10:00:00Z");
const FIX = "f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1";
const BUILD_SHA = "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";
const OLD_SHA = "0000000000000000000000000000000000000000";

const APP: Partial<RepoPolicy> = {
  train: { appId: "6758967337", scheme: "Vox.md", launch: { name: "Vox.md", storeUrl: "https://apps.apple.com/app/vox-md/id6758967337" } } as RepoPolicy["train"],
  playTrain: { packageName: "md.vox.android", name: "Vox.md", paths: ["apps/android/"] } as RepoPolicy["playTrain"],
};
const SITE: Partial<RepoPolicy> = { content: { site: "ugc.community", deploy: { workflow: "deploy.yml" } } as RepoPolicy["content"] };

const DISCORD: Reporter = { item: "discord:5", source: "discord", name: "fan", at: "2026-12-20T00:00:00Z", discord: { channelId: "22", messageId: "5" } };

class Harness {
  store = new Store(":memory:");
  now = T0;
  fix: IssueFix = { state: "completed", closedAt: "2026-12-23T00:00:00Z", commits: [FIX] };
  /** Per-issue answers, for duplicates; others get \`fix\`. */
  fixes = new Map<number, IssueFix>();
  files: string[] | null = ["apps/apple/Sources/Capture.swift"];
  /** Commits each live sha contains. */
  history = new Map<string, string[]>([[BUILD_SHA, [FIX, BUILD_SHA]], [OLD_SHA, [OLD_SHA]]]);
  tags: { name: string; sha: string }[] = [];
  appStore: { version: string; build: string } | null = { version: "3.0.8", build: "202612232256" };
  play: { version: string; gradual: boolean } | null = null;
  deploy: string | null = null;
  staff: string[] = [];
  fixReads = 0;
  repos: Record<string, Partial<RepoPolicy>> = { "codybontecou/vox.md": APP, "codybontecou/ugc-community": SITE };

  discovery(): ReleaseDiscovery {
    const deps: DiscoveryDeps = {
      config: { repos: this.repos as DiscoveryDeps["config"]["repos"], reporters: {} },
      store: this.store,
      github: {
        issueFix: async (_o, _r, n) => { this.fixReads++; return this.fixes.get(n) ?? this.fix; },
        contains: async (_o, _r, base, head) => (this.history.get(head) ?? [head]).includes(base),
        tagCommits: async (_o, _r, prefix) => this.tags.filter(t => t.name.startsWith(prefix)),
        latestDeploy: async (_o, _r, _d: DeploySignal) => this.deploy,
        changedFiles: async () => this.files,
      },
      liveAppStore: async () => this.appStore,
      livePlay: async () => this.play,
      notify: async text => { this.staff.push(text); },
      now: () => new Date(this.now),
    };
    return new ReleaseDiscovery(deps);
  }

  report(repo = "vox.md", number = 605): void {
    addReporters(this.store, "codybontecou", repo, number, { title: "Configurable auto-save delay", kind: "feature" }, [DISCORD]);
  }
}

test("where a repo ships: App Store and Play for apps; a website only when the repo is one", () => {
  assert.deepEqual(targetsFor("codybontecou/vox.md", APP).map(t => t.store), ["appstore", "play"]);
  assert.equal(targetsFor("codybontecou/vox.md", APP)[0].url, "https://apps.apple.com/app/vox-md/id6758967337");
  assert.deepEqual(targetsFor("codybontecou/ugc-community", SITE).map(t => [t.store, t.url]), [["web", "https://ugc.community"]]);
  // An app's content.deploy is its marketing site, not where the app's fixes go live.
  assert.deepEqual(targetsFor("codybontecou/vox.md", { ...APP, ...SITE }).map(t => t.store), ["appstore", "play"]);
  assert.deepEqual(targetsFor("codybontecou/time.md", {}), []);
  assert.deepEqual(targetsFor("x/site", { content: { site: "a.b", deploy: { release: true } } as RepoPolicy["content"] }), []);
});

test("a fix reaches a store's app only if it touched that app", () => {
  const [appstore, play] = targetsFor("codybontecou/vox.md", APP);
  assert.equal(fixReaches(play, ["apps/apple/x.swift"]), false);
  assert.equal(fixReaches(play, ["apps/android/app/x.kt", "README.md"]), true);
  assert.equal(fixReaches(appstore, ["apps/android/app/x.kt"]), false);
  assert.equal(fixReaches(appstore, ["apps/android/app/x.kt", "packages/core/lib.rs"]), true);
  assert.equal(fixReaches(play, null), true);
  assert.equal(fixReaches({ ...play, paths: undefined } as typeof play, ["anything"]), true);
});

test("a hand-shipped App Store fix is found through its release tag, and the reporter is held then told", async () => {
  const h = new Harness();
  h.report();
  h.tags = [{ name: "v3.0.8", sha: BUILD_SHA }, { name: "v3.0.80", sha: OLD_SHA }];
  const discovery = h.discovery();
  assert.deepEqual(await discovery.tick(), ["codybontecou/vox.md#605: appstore 3.0.8 carries it, play: not in this app"]);
  assert.equal(releaseOf(h.store, "appstore", "codybontecou", "vox.md", 605).release?.version, "3.0.8");
  assert.equal(releaseOf(h.store, "play", "codybontecou", "vox.md", 605).done, true);

  // The reporters duty takes it from here, as for a release the release steps recorded.
  const sent: string[] = [];
  const duty = new ReporterUpdates({
    config: { reporters: {} }, store: h.store, github: new FakeGitHub(),
    notify: async text => { h.staff.push(text); return { channelId: "staff", messageId: "m1" }; },
    stopped: async () => false,
    appStatus: async () => ({ version: "3.0.8", state: "READY_FOR_DISTRIBUTION" }),
    discordReply: async (_c, _m, text) => { sent.push(text); },
    discover: () => discovery.tick(),
    now: () => new Date(h.now),
  });
  await duty.tick();
  assert.match(h.staff.at(-1)!, /codybontecou\/vox.md#605\*\* is out in Vox.md 3.0.8 \(App Store\)/);
  assert.deepEqual(sent, []);
  h.now += 61 * 60_000;
  await duty.tick();
  assert.deepEqual(sent, ["What you asked for is in Vox.md 3.0.8, out now on the App Store: <https://apps.apple.com/app/vox-md/id6758967337> Thanks for reporting it!"]);
  // Settled: nothing is recorded or sent again.
  h.now += 61 * 60_000;
  await duty.tick();
  assert.equal(sent.length, 1);
  assert.equal(h.fixReads, 1);
});

test("the TestFlight train's history traces a build without a tag", async () => {
  const h = new Harness();
  h.report();
  h.store.setCursor("train:codybontecou/vox.md:betas", JSON.stringify([{ version: "3.0.8", build: "202612232256", at: "x", jobs: [], sha: BUILD_SHA }]));
  await h.discovery().tick();
  assert.equal(releaseOf(h.store, "appstore", "codybontecou", "vox.md", 605).release?.version, "3.0.8");
});

test("a live build nothing traces is said once in the staff channel, until built-from names its commit", async () => {
  const h = new Harness();
  h.report();
  const discovery = h.discovery();
  assert.deepEqual(await discovery.tick(), ["codybontecou/vox.md#605: play: not in this app"]);
  h.now += 30 * 60_000;
  await discovery.tick();
  assert.equal(h.staff.length, 1);
  assert.match(h.staff[0], /Vox.md 3.0.8\*\* \(build 202612232256\) is live on the App Store/);
  assert.match(h.staff[0], /reporters built-from codybontecou\/vox.md appstore 3.0.8 <commit>/);
  assert.equal(releaseOf(h.store, "appstore", "codybontecou", "vox.md", 605).release, null);

  recordBuiltFrom(h.store, "CodyBontecou", "Vox.md", "appstore", "3.0.8", BUILD_SHA);
  h.now += 30 * 60_000;
  assert.deepEqual(await discovery.tick(), ["codybontecou/vox.md#605: appstore 3.0.8 carries it"]);
});

test("a live version that doesn't carry the fix yet is left to the next pass", async () => {
  const h = new Harness();
  h.report();
  h.tags = [{ name: "v3.0.8", sha: OLD_SHA }];
  const discovery = h.discovery();
  await discovery.tick();
  assert.equal(releaseOf(h.store, "appstore", "codybontecou", "vox.md", 605).release, null);
  assert.equal(releaseOf(h.store, "appstore", "codybontecou", "vox.md", 605).done, false);
  // The store isn't asked again inside 20 minutes.
  h.appStore = { version: "3.0.9", build: "202612260000" };
  h.tags.push({ name: "testflight/3.0.9-202612260000", sha: BUILD_SHA });
  h.now += 5 * 60_000;
  await discovery.tick();
  assert.equal(releaseOf(h.store, "appstore", "codybontecou", "vox.md", 605).release, null);
  h.now += 20 * 60_000;
  await discovery.tick();
  assert.equal(releaseOf(h.store, "appstore", "codybontecou", "vox.md", 605).release?.version, "3.0.9");
});

test("an Android fix goes to Play only, with its staged rollout, live right away", async () => {
  const h = new Harness();
  h.report();
  h.files = ["apps/android/app/src/Main.kt"];
  h.play = { version: "3.0.9", gradual: true };
  h.tags = [{ name: "android/v3.0.9", sha: BUILD_SHA }];
  await h.discovery().tick();
  const play = releaseOf(h.store, "play", "codybontecou", "vox.md", 605).release!;
  assert.equal(play.version, "3.0.9");
  assert.equal(play.gradual, true);
  assert.equal(play.liveAt, new Date(T0).toISOString());
  assert.equal(releaseOf(h.store, "appstore", "codybontecou", "vox.md", 605).done, true);
});

test("a website fix is live once a production deploy contains it", async () => {
  const h = new Harness();
  h.report("ugc-community", 12);
  h.deploy = OLD_SHA;
  const discovery = h.discovery();
  await discovery.tick();
  assert.equal(releaseOf(h.store, "web", "codybontecou", "ugc-community", 12).release, null);
  h.deploy = BUILD_SHA;
  h.now += 21 * 60_000;
  await discovery.tick();
  const release = releaseOf(h.store, "web", "codybontecou", "ugc-community", 12).release!;
  assert.equal(release.app, "ugc.community");
  assert.equal(updateText(DISCORD, "bug", release, release.version), "The problem you reported is fixed on ugc.community: <https://ugc.community> Thanks for reporting it!");
  assert.doesNotMatch(updateText({ ...DISCORD, source: "github", github: { login: "ann" } }, "bug", release, release.version), /undefined/);
});

test("open issues wait; not-planned ones settle quietly; unlinked fixes and unwatched repos are said once", async () => {
  const h = new Harness();
  h.report();
  h.fix = { state: "open", closedAt: null, commits: [] };
  const discovery = h.discovery();
  assert.deepEqual(await discovery.tick(), []);
  assert.equal(h.staff.length, 0);

  const closed = new Harness();
  closed.report();
  closed.fix = { state: "not_planned", closedAt: "2026-12-24T00:00:00Z", commits: [] };
  await closed.discovery().tick();
  assert.equal(releaseOf(closed.store, "appstore", "codybontecou", "vox.md", 605).done, true);
  assert.equal(closed.staff.length, 0);

  const unlinked = new Harness();
  unlinked.report();
  unlinked.fix = { state: "completed", closedAt: "2026-12-24T00:00:00Z", commits: [] };
  const d = unlinked.discovery();
  await d.tick();
  await d.tick();
  assert.equal(unlinked.staff.length, 1);
  assert.match(unlinked.staff[0], /no merged PR or commit is linked/);

  const unwatched = new Harness();
  unwatched.report("time.md", 3);
  unwatched.repos["codybontecou/time.md"] = {};
  const u = unwatched.discovery();
  await u.tick();
  await u.tick();
  assert.equal(unwatched.staff.length, 1);
  assert.match(unwatched.staff[0], /can't see when codybontecou\/time.md changes go live/);
});

test("a store a release step already recorded, or that's settled, is left alone", async () => {
  const h = new Harness();
  h.report();
  recordRelease(h.store, "codybontecou", "vox.md", [605], { store: "appstore", version: "3.0.9", app: "Vox.md", url: "u", appId: "1" }, new Date(T0));
  h.tags = [{ name: "v3.0.8", sha: BUILD_SHA }];
  await h.discovery().tick();
  assert.equal(releaseOf(h.store, "appstore", "codybontecou", "vox.md", 605).release?.version, "3.0.9");
});

test("an issue that never ships within the give-up window settles without updates", async () => {
  const h = new Harness();
  h.report();
  h.fix = { state: "completed", closedAt: "2026-10-01T00:00:00Z", commits: [FIX] };
  assert.deepEqual(await h.discovery().tick(), ["codybontecou/vox.md#605: not live 45 days after closing; no updates"]);
  assert.equal(releaseOf(h.store, "appstore", "codybontecou", "vox.md", 605).done, true);
});

/** The reporters duty over a harness, recording what it sends. */
function dutyFor(h: Harness, discovery: ReleaseDiscovery, github = new FakeGitHub()): { duty: ReporterUpdates; sent: string[]; github: FakeGitHub } {
  const sent: string[] = [];
  const duty = new ReporterUpdates({
    config: { reporters: {} }, store: h.store, github,
    notify: async text => { h.staff.push(text); return { channelId: "staff", messageId: `m${h.staff.length}` }; },
    stopped: async () => false,
    appStatus: async () => h.appStore ? { version: h.appStore.version, state: "READY_FOR_DISTRIBUTION" } : { version: null, state: null },
    discordReply: async (_c, m, text) => { sent.push(`discord ${m}: ${text}`); },
    discover: () => discovery.tick(),
    now: () => new Date(h.now),
  });
  return { duty, sent, github };
}

const GITHUB_REPORTER: Reporter = { item: "github:codybontecou/vox.md#994", source: "github", name: "zisstp", at: "2026-12-21T00:00:00Z", github: { login: "zisstp" } };

test("GitHub's answer: duplicates (marked, or a trusted 'Duplicate of #n'), and changes that mention an unlinked issue", () => {
  const closed = { state: "CLOSED" as const, closedAt: "2026-12-24T00:00:00Z", closedByPullRequestsReferences: { nodes: [] } };
  // isobot's builder closes with a comment; GitHub may only take not_planned.
  assert.deepEqual(parseIssueFix({ ...closed, stateReason: "NOT_PLANNED", timelineItems: { nodes: [] },
    comments: { nodes: [{ body: "Duplicate of #519\n\nisobot made no changes", authorAssociation: "NONE", author: { __typename: "Bot" } }] } }),
  { state: "not_planned", closedAt: closed.closedAt, commits: [], duplicate: true, duplicateOf: 519 });
  // A stranger can't redirect reporters with a comment; GitHub's own mark counts.
  const stranger = parseIssueFix({ ...closed, stateReason: "DUPLICATE", comments: { nodes: [{ body: "duplicate of #1", authorAssociation: "NONE", author: { __typename: "User" } }] },
    timelineItems: { nodes: [{ __typename: "MarkedAsDuplicateEvent", isCrossRepository: false, canonical: { __typename: "Issue", number: 960 } }] } });
  assert.equal(stranger.duplicateOf, 960);
  assert.equal(parseIssueFix({ ...closed, stateReason: "DUPLICATE", timelineItems: { nodes: [] }, comments: { nodes: [] } }).duplicateOf, undefined);

  const mentioned = parseIssueFix({ ...closed, stateReason: "COMPLETED", comments: { nodes: [] }, timelineItems: { nodes: [
    { __typename: "CrossReferencedEvent", isCrossRepository: false, source: { __typename: "PullRequest", number: 989, merged: true, mergedAt: "2026-12-23T00:00:00Z", mergeCommit: { oid: "a1" } } },
    { __typename: "CrossReferencedEvent", isCrossRepository: false, source: { __typename: "PullRequest", number: 999, merged: true, mergedAt: "2026-12-27T00:00:00Z", mergeCommit: { oid: "late" } } },
    { __typename: "CrossReferencedEvent", isCrossRepository: true, source: { __typename: "PullRequest", number: 5, merged: true, mergedAt: "2026-12-23T00:00:00Z", mergeCommit: { oid: "other" } } },
    { __typename: "ReferencedEvent", isCrossRepository: false, commit: { oid: "c0ffee0123456789", committedDate: "2026-12-22T00:00:00Z" } },
    { __typename: "ClosedEvent", closer: null },
  ] } });
  assert.deepEqual(mentioned.mentioned, { commits: ["a1", "c0ffee0123456789"], from: ["PR #989", "commit c0ffee012"] });
  assert.equal(mentioned.state, "completed");
});

test("a duplicate's reporters move to the issue it duplicates, and a GitHub reporter is answered on their own issue", async () => {
  const h = new Harness();
  h.report("vox.md", 960);
  addReporters(h.store, "codybontecou", "vox.md", 994, { title: "Profiles vanish", kind: "bug" }, [GITHUB_REPORTER]);
  h.fixes.set(994, { state: "not_planned", closedAt: "2026-12-22T00:00:00Z", commits: [], duplicate: true, duplicateOf: 960 });
  h.fixes.set(960, { state: "open", closedAt: null, commits: [] });
  const discovery = h.discovery();
  assert.deepEqual(await discovery.tick(), ["codybontecou/vox.md#994: duplicate of #960; 1 reporter moved there"]);
  assert.deepEqual(reportersOf(h.store, "codybontecou", "vox.md", 960)!.reporters.map(r => [r.item, r.from, r.afterClose]), [["discord:5", undefined, undefined], [GITHUB_REPORTER.item, 994, undefined]]);
  assert.equal(releaseOf(h.store, "appstore", "codybontecou", "vox.md", 994).done, true);

  // #960 ships: both hear, the GitHub reporter on #994.
  h.fixes.set(960, { state: "completed", closedAt: "2026-12-23T00:00:00Z", commits: [FIX] });
  h.tags = [{ name: "v3.0.8", sha: BUILD_SHA }];
  const { duty, sent, github } = dutyFor(h, h.discovery());
  await duty.tick();
  assert.match(h.staff.at(-1)!, /GitHub comment\*\* \(zisstp, from #994\)/);
  h.now += 61 * 60_000;
  await duty.tick();
  assert.equal(sent.length, 1);
  assert.deepEqual(github.comments.map(c => c.key), ["codybontecou/vox.md#994"]);
  assert.match(github.comments[0].body, /^@zisstp what you asked for is in Vox.md 3.0.8/);
});

test("a reporter folded in after the update went out still hears, unless they reported after it", async () => {
  const h = new Harness();
  h.report("vox.md", 960);
  h.tags = [{ name: "v3.0.8", sha: BUILD_SHA }];
  const discovery = h.discovery();
  const { duty, sent } = dutyFor(h, discovery);
  await duty.tick();
  h.now += 61 * 60_000;
  await duty.tick();
  assert.equal(sent.length, 1);
  await duty.tick();
  assert.equal(releaseOf(h.store, "appstore", "codybontecou", "vox.md", 960).done, true);

  // Two Discord reports were filed as #994, closed later as a duplicate of #960: one from before #960 closed, one after 3.0.8 went out.
  const before: Reporter = { ...DISCORD, item: "discord:6", name: "early", at: "2026-12-22T00:00:00Z", discord: { channelId: "22", messageId: "6" } };
  const after: Reporter = { ...DISCORD, item: "discord:7", name: "late", at: new Date(h.now + 60_000).toISOString(), discord: { channelId: "22", messageId: "7" } };
  addReporters(h.store, "codybontecou", "vox.md", 994, { title: "Same", kind: "feature" }, [before, after]);
  h.fixes.set(994, { state: "not_planned", closedAt: new Date(h.now).toISOString(), commits: [], duplicate: true, duplicateOf: 960 });
  h.now += 5 * 60_000;
  await duty.tick();
  assert.match(h.staff.at(-1)!, /tells the person who reported it/);
  assert.match(h.staff.at(-1)!, /\(early, from #994\)/);
  assert.doesNotMatch(h.staff.at(-1)!, /late/);
  h.now += 61 * 60_000;
  await duty.tick();
  assert.deepEqual(sent.map(s => s.split(":")[0]), ["discord 5", "discord 6"]);
  await duty.tick();
  assert.equal(releaseOf(h.store, "appstore", "codybontecou", "vox.md", 960).done, true);
});

test("an issue closed with nothing linked uses the changes that mention it, and says so; fixed-by names it outright", async () => {
  const h = new Harness();
  h.report();
  h.tags = [{ name: "v3.0.8", sha: BUILD_SHA }];
  h.fix = { state: "completed", closedAt: "2026-12-23T00:00:00Z", commits: [], mentioned: { commits: [FIX], from: ["PR #611"] } };
  const { duty } = dutyFor(h, h.discovery());
  await duty.tick();
  assert.equal(releaseOf(h.store, "appstore", "codybontecou", "vox.md", 605).release?.inferred, "PR #611");
  assert.match(h.staff.at(-1)!, /isobot took it from PR #611, which mention it\. If that isn't the fix, react 🛑/);

  const h2 = new Harness();
  h2.report();
  h2.tags = [{ name: "v3.0.8", sha: BUILD_SHA }];
  h2.fix = { state: "completed", closedAt: "2026-12-23T00:00:00Z", commits: [] };
  const discovery = h2.discovery();
  await discovery.tick();
  assert.match(h2.staff[0], /reporters fixed-by codybontecou\/vox.md#605 <commit or #PR>/);
  recordFixedBy(h2.store, "codybontecou", "vox.md", 605, [FIX]);
  assert.deepEqual(await discovery.tick(), ["codybontecou/vox.md#605: appstore 3.0.8 carries it, play: not in this app"]);
  assert.equal(releaseOf(h2.store, "appstore", "codybontecou", "vox.md", 605).release?.inferred, undefined);
});

test("a PR linked after the close is noticed within the hour, not only after a restart", async () => {
  const h = new Harness();
  h.report();
  h.tags = [{ name: "v3.0.8", sha: BUILD_SHA }];
  h.fix = { state: "completed", closedAt: "2026-12-23T00:00:00Z", commits: [] };
  const discovery = h.discovery();
  await discovery.tick();
  h.fix = { state: "completed", closedAt: "2026-12-23T00:00:00Z", commits: [FIX] };
  h.now += 30 * 60_000;
  assert.deepEqual(await discovery.tick(), []);
  h.now += 31 * 60_000;
  assert.deepEqual(await discovery.tick(), ["codybontecou/vox.md#605: appstore 3.0.8 carries it, play: not in this app"]);
});

test("a duplicate of no named issue is said once and waits to be told which", async () => {
  const h = new Harness();
  h.report();
  h.fix = { state: "not_planned", closedAt: "2026-12-23T00:00:00Z", commits: [], duplicate: true };
  const discovery = h.discovery();
  await discovery.tick();
  await discovery.tick();
  assert.equal(h.staff.length, 1);
  assert.match(h.staff[0], /closed as a duplicate without saying of which issue/);
  assert.equal(releaseOf(h.store, "appstore", "codybontecou", "vox.md", 605).done, false);
});

test("someone who reported on a closed issue hears only if the fix wasn't live yet when isobot first looked", async () => {
  const late: Reporter = { ...DISCORD, item: "discord:9", afterClose: true, discord: { channelId: "22", messageId: "9" } };
  // Already live at the first look: they likely have it, and it didn't help.
  const h = new Harness();
  addReporters(h.store, "codybontecou", "vox.md", 605, { title: "x", kind: "bug" }, [late]);
  h.tags = [{ name: "v3.0.8", sha: BUILD_SHA }];
  const first = dutyFor(h, h.discovery());
  await first.duty.tick();
  assert.equal(releaseOf(h.store, "appstore", "codybontecou", "vox.md", 605).release, null);
  assert.equal(h.staff.filter(t => t.startsWith("📨")).length, 0);

  // Not live yet at first: they're told once it is.
  const h2 = new Harness();
  addReporters(h2.store, "codybontecou", "vox.md", 605, { title: "x", kind: "bug" }, [late]);
  h2.appStore = { version: "3.0.7", build: "1" };
  h2.tags = [{ name: "v3.0.7", sha: OLD_SHA }, { name: "v3.0.8", sha: BUILD_SHA }];
  const second = dutyFor(h2, h2.discovery());
  await second.duty.tick();
  h2.appStore = { version: "3.0.8", build: "202612232256" };
  h2.now += 21 * 60_000;
  await second.duty.tick();
  h2.now += 61 * 60_000;
  await second.duty.tick();
  assert.equal(second.sent.length, 1);
});
