import assert from "node:assert/strict";
import { test } from "node:test";
import { betaApps, BetaPosts, playVersion, trackLabel } from "./betas.js";
import type { RunnerConfig } from "./config.js";
import { Store } from "./store.js";
import { testConfig } from "./testing.js";
import { trainKey } from "./train.js";

const PKG = "com.example.app";
const CHANNEL = "1498086776181362848";

interface FakeBuild { id: string; number: string; version: string; uploaded: string; state: string; notes?: string }

/** App Store Connect's GET /v1/builds envelope, as asc api prints it. */
class FakeAsc {
  builds: FakeBuild[] = [];
  calls: string[][] = [];
  error = "";
  run = async (args: string[]) => {
    this.calls.push(args);
    if (this.error) return { ok: false, stdout: "", stderr: this.error };
    const data = this.builds.map(b => ({
      id: b.id, type: "builds", attributes: { version: b.number, uploadedDate: b.uploaded },
      relationships: {
        preReleaseVersion: { data: { type: "preReleaseVersions", id: `v-${b.id}` } },
        buildBetaDetail: { data: { type: "buildBetaDetails", id: `d-${b.id}` } },
        betaBuildLocalizations: { data: b.notes ? [{ type: "betaBuildLocalizations", id: `l-${b.id}` }] : [] },
      },
    }));
    const included = this.builds.flatMap(b => [
      { id: `v-${b.id}`, type: "preReleaseVersions", attributes: { version: b.version } },
      { id: `d-${b.id}`, type: "buildBetaDetails", attributes: { externalBuildState: b.state } },
      ...(b.notes ? [{ id: `l-${b.id}`, type: "betaBuildLocalizations", attributes: { locale: "en-US", whatsNew: b.notes } }] : []),
    ]);
    return { ok: true, stdout: JSON.stringify({ data, included }), stderr: "" };
  };
}

interface FakeTrack { track: string; releases: { name?: string; versionCodes: string[]; status: string; releaseNotes?: { language: string; text: string }[] }[] }

/** Google Play's edits.tracks.list and tracks.releases.list. */
class FakePlay {
  tracks: FakeTrack[] = [{ track: "production", releases: [{ name: "20 (2.0.0)", versionCodes: ["20"], status: "completed" }] }];
  /** Track → version codes Google is still reviewing. */
  inReview = new Map<string, string[]>();
  deleted = 0;
  async json(_scope: string, url: string, init: { method?: string } = {}): Promise<unknown> {
    const method = init.method ?? "GET";
    if (url.endsWith("/edits") && method === "POST") return { id: "e1" };
    if (url.endsWith("/edits/e1/tracks") && method === "GET") return { tracks: structuredClone(this.tracks) };
    if (url.endsWith("/edits/e1") && method === "DELETE") { this.deleted++; return null; }
    const m = /\/tracks\/([^/]+)\/releases$/.exec(url);
    if (m) {
      const track = this.tracks.find(t => t.track === decodeURIComponent(m[1]));
      return { releases: (track?.releases ?? []).map(r => ({
        activeArtifacts: r.versionCodes.map(c => ({ versionCode: Number(c) })),
        releaseLifecycleState: r.versionCodes.some(c => this.inReview.get(track!.track)?.includes(c)) ? "RELEASE_LIFECYCLE_STATE_IN_REVIEW" : "RELEASE_LIFECYCLE_STATE_PUBLISHED",
      })) };
    }
    throw new Error(`unexpected ${method} ${url}`);
  }
}

function setup(repo: Partial<RunnerConfig["repos"][string]> = {}) {
  const config = { ...testConfig(), betas: {} } as RunnerConfig;
  config.repos = {
    "owner/app": {
      aso: { appId: "123456", play: { packageName: PKG } },
      train: { appId: "123456", scheme: "App", project: "App.xcodeproj", everyHours: 24, holdMinutes: 60,
        testflight: { group: "Public", joinUrl: "https://testflight.apple.com/join/abc" }, launch: { channelId: CHANNEL, name: "App" } },
      ...repo,
    } as RunnerConfig["repos"][string],
  };
  const store = new Store(":memory:");
  const asc = new FakeAsc();
  const play = new FakePlay();
  const posts: { channel: string; text: string }[] = [];
  const staff: string[] = [];
  let failPost = false;
  let now = new Date("2026-11-29T12:00:00Z");
  const betas = new BetaPosts({
    config, store, asc: asc.run, google: play,
    post: async (channel, text) => { if (failPost) throw new Error("Discord 500"); posts.push({ channel, text }); },
    canPost: () => true,
    notify: async text => { staff.push(text); },
    now: () => now,
  });
  return { betas, asc, play, posts, staff, store, config, later: (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); }, failPosts: (v: boolean) => { failPost = v; } };
}

test("every app with a channel and a store gets beta posts; settings default from train and aso", () => {
  const config = testConfig();
  const apps = betaApps(config);
  for (const repo of ["health-md", "GitSync.md", "whereday", "vox.md", "Thumble", "imghost", "Instarep.ly", "screentime.md"]) assert.ok(apps.some(a => a.repo === repo), `${repo} has beta posts`);
  const vox = apps.find(a => a.repo === "vox.md")!;
  assert.equal(vox.appId, "6758967337");
  assert.equal(vox.packageName, "md.vox.android");
  assert.equal(vox.name, "Vox.md");
  assert.equal(vox.joinUrl, "https://testflight.apple.com/join/dQXXSTxv");
  // No train: the repo's own betas block names the app and its channel.
  const insta = apps.find(a => a.repo === "Instarep.ly")!;
  assert.equal(insta.appId, "6754865693");
  assert.equal(insta.name, "Instarep.ly");
  // No channel, no posts.
  assert.ok(!apps.some(a => a.repo === "pocketcut"));
  config.repos["codybontecou/vox.md"].betas = { play: false };
  assert.equal(betaApps(config).find(a => a.repo === "vox.md")!.packageName, undefined);
  config.repos["codybontecou/vox.md"].betas = { enabled: false };
  assert.ok(!betaApps(config).some(a => a.repo === "vox.md"));
});

test("switched off, an app gets no beta posts", () => {
  const { config } = setup({ off: ["discordPosts"] });
  assert.deepEqual(betaApps(config), []);
});

test("Play names and tracks read the way testers know them", () => {
  assert.equal(playVersion("42 (1.2.3)", "42"), "1.2.3");
  assert.equal(playVersion("1.2.3", "42"), "1.2.3");
  assert.equal(playVersion(undefined, "42"), "build 42");
  assert.equal(trackLabel("internal"), "internal testing");
  assert.equal(trackLabel("alpha"), "closed testing");
  assert.equal(trackLabel("beta"), "open testing");
  assert.equal(trackLabel("qa-team"), "closed testing, qa-team");
});

test("the first look only remembers what's out; a new TestFlight build is posted once, with its notes", async () => {
  const { betas, asc, posts, staff, later } = setup({ aso: { appId: "123456" } } as never);
  asc.builds = [{ id: "b1", number: "100", version: "1.0.1", uploaded: "2026-11-20T10:00:00Z", state: "IN_BETA_TESTING", notes: "Old" }];
  await betas.tick(true);
  assert.equal(posts.length, 0, "betas already out aren't posted");

  asc.builds.unshift({ id: "b2", number: "101", version: "1.0.2", uploaded: "2026-11-29T10:00:00Z", state: "WAITING_FOR_BETA_REVIEW", notes: "Try the new export" });
  await betas.tick(true);
  assert.equal(posts.length, 0, "a build still in Beta App Review waits");

  asc.builds[0].state = "BETA_APPROVED";
  assert.deepEqual(await betas.tick(), [], "nothing is read before everyMinutes");
  later(31);
  await betas.tick();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].channel, CHANNEL);
  assert.equal(posts[0].text, "# 🧪 App 1.0.2 beta is on TestFlight\n\nTry the new export\n\n🧪 Join the beta on TestFlight: <https://testflight.apple.com/join/abc>");
  assert.match(staff.at(-1)!, /App 1\.0\.2\*\* beta is on TestFlight \(build 101\)/);
  assert.ok(asc.calls[0].includes("filter[app]=123456"));
  assert.ok(asc.calls[0].includes("filter[preReleaseVersion.platform]=IOS"));

  await betas.tick(true);
  assert.equal(posts.length, 1, "posted once");
});

test("TestFlight builds the release train uploaded are left to the train", async () => {
  const { betas, asc, posts, store } = setup({ aso: { appId: "123456" } } as never);
  await betas.tick(true);
  store.setCursor(trainKey("owner", "app", "betas"), JSON.stringify([{ version: "1.0.2", build: "202611291000", at: "2026-11-29T10:00:00Z", jobs: [] }]));
  asc.builds = [{ id: "b2", number: "202611291000", version: "1.0.2", uploaded: "2026-11-29T10:00:00Z", state: "IN_BETA_TESTING" }];
  const lines = await betas.tick(true);
  assert.equal(posts.length, 0);
  assert.match(lines.join("\n"), /release train's/);
  // An older build turning live later isn't posted either.
  asc.builds.push({ id: "b1", number: "99", version: "1.0.1", uploaded: "2026-11-28T10:00:00Z", state: "IN_BETA_TESTING" });
  await betas.tick(true);
  assert.equal(posts.length, 0);
});

test("a Google Play testing release is posted once it's live, as the widest track it's on, and not again when promoted", async () => {
  const { betas, play, posts, staff } = setup({ train: undefined, betas: { channelId: CHANNEL, name: "App" } } as never);
  play.tracks.push({ track: "internal", releases: [{ name: "21 (2.1.0)", versionCodes: ["21"], status: "completed" }] });
  await betas.tick(true);
  assert.equal(posts.length, 0, "first look");

  play.tracks.find(t => t.track === "internal")!.releases = [{ name: "22 (2.2.0)", versionCodes: ["22"], status: "completed" }];
  play.tracks.push({ track: "beta", releases: [{ name: "22 (2.2.0)", versionCodes: ["22"], status: "completed", releaseNotes: [{ language: "de-DE", text: "Neu" }, { language: "en-US", text: "New charts" }] }] });
  play.inReview.set("beta", ["22"]);
  await betas.tick(true);
  assert.equal(posts.length, 1, "internal testing isn't reviewed, so it's posted while open testing waits");
  assert.equal(posts[0].text, "# 🧪 App 2.2.0 beta is on Google Play (internal testing)\n\nBug fixes and improvements.\n\n🧪 Testers: update in the Play Store.");

  play.inReview.clear();
  await betas.tick(true);
  assert.equal(posts.length, 1, "the same version code on a wider track isn't posted again");

  play.tracks.find(t => t.track === "internal")!.releases = [];
  play.tracks.find(t => t.track === "beta")!.releases = [{ name: "2.3.0", versionCodes: ["23"], status: "completed", releaseNotes: [{ language: "en-US", text: "New charts" }] }];
  await betas.tick(true);
  assert.equal(posts.length, 2);
  assert.equal(posts[1].text, "# 🧪 App 2.3.0 beta is on Google Play (open testing)\n\nNew charts\n\n🧪 Join the beta on Google Play: <https://play.google.com/apps/testing/com.example.app>");
  assert.match(staff.at(-1)!, /on Google Play for open testing \(version code 23\)/);
  assert.ok(play.deleted >= 4, "every edit is deleted, never committed");
});

test("Play releases in review, drafts and production builds aren't betas", async () => {
  const { betas, play, posts } = setup({ train: undefined, betas: { channelId: CHANNEL } } as never);
  await betas.tick(true);
  play.tracks.push({ track: "alpha", releases: [{ name: "30", versionCodes: ["30"], status: "completed" }, { name: "31", versionCodes: ["31"], status: "draft" }] });
  play.tracks.push({ track: "wear:beta", releases: [{ name: "40", versionCodes: ["40"], status: "completed" }] });
  play.tracks[0].releases.push({ name: "20 (2.0.0)", versionCodes: ["20"], status: "completed" });
  play.inReview.set("alpha", ["30"]);
  await betas.tick(true);
  assert.equal(posts.length, 0);
  play.inReview.clear();
  await betas.tick(true);
  assert.equal(posts.length, 1);
  assert.match(posts[0].text, /^# 🧪 app 30 beta is on Google Play \(closed testing\)/);
});

test("a failed post is retried, then given up on and reported; a failed read is reported once", async () => {
  const { betas, asc, posts, staff, failPosts } = setup({ aso: { appId: "123456" } } as never);
  await betas.tick(true);
  asc.builds = [{ id: "b2", number: "101", version: "1.0.2", uploaded: "2026-11-29T10:00:00Z", state: "IN_BETA_TESTING" }];
  failPosts(true);
  for (let i = 0; i < 4; i++) await betas.tick(true);
  assert.equal(staff.length, 0);
  await betas.tick(true);
  assert.match(staff.at(-1)!, /Couldn't post the \*\*App 1\.0\.2\*\* beta/);
  failPosts(false);
  await betas.tick(true);
  assert.equal(posts.length, 0, "given up for good");

  asc.error = "unauthorized";
  const before = staff.length;
  await betas.tick(true);
  await betas.tick(true);
  assert.equal(staff.length, before + 1, "the same error is posted once");
});

test("off without the runner-wide block or a bot", () => {
  const { betas, config } = setup();
  assert.ok(betas.enabled());
  delete config.betas;
  assert.ok(!betas.enabled());
  const store = new Store(":memory:");
  const noBot = new BetaPosts({ config: { ...config, betas: {} }, store, asc: null, google: null, post: async () => undefined, canPost: () => false, notify: async () => undefined });
  assert.ok(!noBot.enabled());
});
