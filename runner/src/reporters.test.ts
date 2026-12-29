import assert from "node:assert/strict";
import { test } from "node:test";
import type { TriageItem } from "./builder.js";
import { addReporters, recordRelease, reporterFor, reportersOf, ReporterUpdates, updateText, type Reporter, type ReportersDeps } from "./reporters.js";
import { findReview } from "./reporterSend.js";
import { Store } from "./store.js";
import { FakeGitHub } from "./testing.js";
import type { AppStatus } from "./train.js";

const T0 = Date.parse("2026-12-01T10:00:00Z");

function item(overrides: Partial<TriageItem> & Pick<TriageItem, "id" | "source">): TriageItem {
  return { repo: "codybontecou/vox.md", author: "fan", url: null, text: "x", ...overrides };
}

const DISCORD = item({ id: "discord:5", source: "discord", url: "https://discord.com/channels/1/22/5" });
const EMAIL = item({ id: "email:me@gmail.com:7:42", source: "email", author: "Ann <ann@example.com>" });
const REVIEW = item({ id: "appstore:14402673845", source: "appstore", author: "johnbaguette", review: { appId: "6758967337", title: "Layout bugged" } });

test("reporters are read from triage items; the owner's own notes and issues aren't", () => {
  assert.deepEqual(reporterFor(DISCORD, "codybontecou")?.discord, { channelId: "22", messageId: "5" });
  assert.deepEqual(reporterFor(EMAIL, "codybontecou")?.email, { account: "me@gmail.com", uidValidity: "7", uid: 42 });
  assert.deepEqual(reporterFor(REVIEW, "codybontecou")?.appstore, { appId: "6758967337", nickname: "johnbaguette", title: "Layout bugged" });
  assert.deepEqual(reporterFor(item({ id: "github:a/b#1", source: "github", author: "someone" }), "codybontecou")?.github, { login: "someone" });
  assert.equal(reporterFor(item({ id: "github:a/b#1", source: "github", author: "CodyBontecou" }), "codybontecou"), null);
  assert.equal(reporterFor(item({ id: "github:a/b#1", source: "github", author: "dependabot[bot]" }), "codybontecou"), null);
  assert.equal(reporterFor(item({ id: "vox:n1", source: "vox" }), "codybontecou"), null);
  assert.equal(reporterFor(item({ id: "discord:9", source: "discord", url: null }), "codybontecou"), null);
});

test("each item is one reporter on an issue, however often it's recorded", () => {
  const store = new Store(":memory:");
  const reporters = [reporterFor(DISCORD, "o")!, reporterFor(EMAIL, "o")!];
  assert.equal(addReporters(store, "CodyBontecou", "Vox.md", 3, { title: "Fix", kind: "bug" }, reporters), 2);
  assert.equal(addReporters(store, "codybontecou", "vox.md", 3, { title: "Fix", kind: "bug" }, [reporters[0]]), 0);
  assert.equal(reportersOf(store, "codybontecou", "vox.md", 3)?.reporters.length, 2);
  // Shared between runners: the key never looks like a job's (owner/repo#n), which stays on one Mac.
  assert.ok(store.cursorsWithPrefix("reporters:").every(row => !row.key.includes("#")));
});

class Harness {
  store = new Store(":memory:");
  github = new FakeGitHub();
  now = T0;
  status: AppStatus = { version: "3.0.4", state: "READY_FOR_DISTRIBUTION" };
  statusReads = 0;
  staff: { text: string; reactions?: readonly string[] }[] = [];
  stop = false;
  sent: string[] = [];
  failDiscord = false;
  appStore: "sent" | "answered" | "missing" = "sent";
  config: ReportersDeps["config"] = { reporters: {} };

  duty(overrides: Partial<ReportersDeps> = {}) {
    return new ReporterUpdates({
      config: this.config, store: this.store, github: this.github,
      notify: async (text, reactions) => { this.staff.push({ text, reactions }); return { channelId: "staff", messageId: `m${this.staff.length}` }; },
      stopped: async () => this.stop,
      appStatus: async () => { this.statusReads++; return this.status; },
      discordReply: async (channelId, messageId, content) => {
        if (this.failDiscord) throw new Error("Missing Access");
        this.sent.push(`discord ${channelId}/${messageId}: ${content}`);
      },
      emailReply: async (email, text) => { this.sent.push(`email ${email.uid}: ${text}`); },
      appStoreReply: async (review, text) => { this.sent.push(`appstore ${review.nickname}: ${text}`); return this.appStore; },
      now: () => new Date(this.now),
      ...overrides,
    });
  }

  report(number: number, items: TriageItem[], kind: "bug" | "feature" = "bug"): void {
    addReporters(this.store, "codybontecou", "vox.md", number, { title: "Fix it", kind }, items.map(i => reporterFor(i, "codybontecou", new Date(this.now))!));
  }

  appStoreRelease(numbers: number[], version = "3.0.4"): void {
    recordRelease(this.store, "codybontecou", "vox.md", numbers, {
      store: "appstore", version, app: "Vox.md", url: "https://apps.apple.com/app/id6758967337", appId: "6758967337", platform: "IOS", gradual: true,
    }, new Date(this.now));
  }

  later(minutes: number): void {
    this.now += minutes * 60_000;
  }
}

test("nothing goes out until the version is live; then it's held, and sent once the hold passes", async () => {
  const h = new Harness();
  h.report(3, [DISCORD, EMAIL, REVIEW]);
  h.appStoreRelease([3]);
  h.status = { version: "3.0.3", state: "READY_FOR_DISTRIBUTION" };
  const duty = h.duty();

  assert.deepEqual(await duty.tick(), [], "3.0.4 isn't live yet");
  assert.equal(h.staff.length, 0);

  h.status = { version: "3.0.4", state: "READY_FOR_DISTRIBUTION" };
  h.later(25);
  assert.match((await duty.tick())[0], /3 updates held for 60 min/);
  assert.equal(h.staff.length, 1);
  assert.deepEqual(h.staff[0].reactions, ["🛑"]);
  assert.match(h.staff[0].text, /out in Vox\.md 3\.0\.4 \(App Store\)/);
  assert.match(h.staff[0].text, /Discord reply\*\* \(fan\)/);
  assert.equal(h.sent.length, 0, "held first");

  h.later(30);
  assert.deepEqual(await duty.tick(), [], "still in the hold");
  h.later(31);
  assert.match((await duty.tick())[0], /Discord reply: sent, email reply: sent, App Store review reply: sent/);
  assert.equal(h.sent.length, 3);
  assert.match(h.sent[0], /^discord 22\/5: The problem you reported is fixed in Vox\.md 3\.0\.4, out now on the App Store/);
  assert.match(h.sent[1], /^email 42: Hi,\n\nThe problem you reported is fixed in Vox\.md 3\.0\.4/);
  assert.match(h.sent[2], /^appstore johnbaguette: Thanks for the review!/);

  await duty.tick();
  assert.equal(h.sent.length, 3, "each reporter hears once");
  assert.equal(duty.pending().length, 0, "the release is done");
});

test("a 🛑 on the held message sends nothing", async () => {
  const h = new Harness();
  h.report(3, [DISCORD]);
  h.appStoreRelease([3]);
  const duty = h.duty();
  await duty.tick();
  h.stop = true;
  h.later(61);
  assert.match((await duty.tick())[0], /stopped by 🛑/);
  await duty.tick();
  assert.equal(h.sent.length, 0);
  assert.equal(duty.pending().length, 0);
});

test("App Store reviewers hear about App Store releases only; Play waits for Google's review", async () => {
  const h = new Harness();
  h.report(4, [DISCORD, REVIEW], "feature");
  recordRelease(h.store, "codybontecou", "vox.md", [4], {
    store: "play", version: "2.1.0", app: "Vox.md", url: "https://play.google.com/store/apps/details?id=md.vox.android",
    liveAt: new Date(T0 + 24 * 3_600_000).toISOString(), gradual: true,
  }, new Date(T0));
  const duty = h.duty();
  assert.deepEqual(await duty.tick(), [], "Google is still reviewing it");
  h.later(24 * 60);
  assert.match((await duty.tick())[0], /1 update held/);
  h.later(61);
  await duty.tick();
  assert.deepEqual(h.sent.map(s => s.split(":")[0]), ["discord 22/5"]);
  assert.match(h.sent[0], /What you asked for is in Vox\.md 2\.1\.0, out now on Google Play.*rolling out/);
  assert.equal(h.statusReads, 0, "Play never asks App Store Connect");
});

test("a later version that replaced the release carries the change", async () => {
  const h = new Harness();
  h.report(3, [DISCORD]);
  h.appStoreRelease([3], "3.0.4");
  h.status = { version: "3.0.5", state: "READY_FOR_DISTRIBUTION" };
  const duty = h.duty();
  await duty.tick();
  assert.match(h.staff[0].text, /Vox\.md 3\.0\.5/);
});

test("App Store Connect is asked at most every 20 minutes per app", async () => {
  const h = new Harness();
  h.report(3, [DISCORD]);
  h.report(4, [EMAIL]);
  h.appStoreRelease([3, 4]);
  h.status = { version: "3.0.3", state: "READY_FOR_DISTRIBUTION" };
  const duty = h.duty();
  await duty.tick();
  await duty.tick();
  assert.equal(h.statusReads, 1);
  h.later(21);
  await duty.tick();
  assert.equal(h.statusReads, 2);
});

test("a failed send is tried again, then reported in the staff channel", async () => {
  const h = new Harness();
  h.report(3, [DISCORD]);
  h.appStoreRelease([3]);
  h.failDiscord = true;
  const duty = h.duty();
  await duty.tick();
  h.later(61);
  for (let i = 0; i < 3; i++) await duty.tick();
  assert.match(h.staff.at(-1)!.text, /Couldn't tell fan \(Discord reply\) that codybontecou\/vox\.md#3 is out: Missing Access/);
  assert.equal(h.staff.filter(s => s.text.startsWith("⚠️")).length, 1);
  await duty.tick();
  assert.equal(duty.pending().length, 0);
});

test("an App Store review the owner already answered is left alone", async () => {
  const h = new Harness();
  h.report(3, [REVIEW]);
  h.appStoreRelease([3]);
  h.appStore = "answered";
  const duty = h.duty();
  await duty.tick();
  h.later(61);
  assert.match((await duty.tick())[0], /App Store review reply: answered/);
});

test("a Discord DM issue is the owner's to answer, once it's live; other issues without reporters are dropped", async () => {
  const h = new Harness();
  h.github.add("codybontecou", "vox.md", 7, "From a DM", ["from-discord-dm"]);
  h.github.add("codybontecou", "vox.md", 8, "From the owner", []);
  h.appStoreRelease([7, 8]);
  h.status = { version: "3.0.3", state: "READY_FOR_DISTRIBUTION" };
  const duty = h.duty();
  await duty.tick();
  assert.deepEqual(duty.pending().map(p => p.key), ["appstore:codybontecou/vox.md/7"]);
  h.status = { version: "3.0.4", state: "READY_FOR_DISTRIBUTION" };
  h.later(21);
  await duty.tick();
  assert.match(h.staff[0].text, /came from a Discord DM and is out now in Vox\.md 3\.0\.4.*Let them know by hand/);
  assert.equal(duty.pending().length, 0);
});

test("a version that never goes live is dropped after 30 days", async () => {
  const h = new Harness();
  h.report(3, [DISCORD]);
  h.appStoreRelease([3]);
  h.status = { version: "3.0.3", state: "READY_FOR_DISTRIBUTION" };
  const duty = h.duty();
  h.later(31 * 24 * 60);
  assert.match((await duty.tick())[0], /never went live/);
  assert.equal(duty.pending().length, 0);
});

test("a turned-off source isn't sent, and without a staff channel nothing is", async () => {
  const h = new Harness();
  h.config = { reporters: { sources: { email: false } } };
  h.report(3, [DISCORD, EMAIL]);
  h.appStoreRelease([3]);
  await h.duty().tick();
  assert.doesNotMatch(h.staff[0].text, /email reply/);

  const g = new Harness();
  g.report(3, [DISCORD]);
  g.appStoreRelease([3]);
  assert.match((await g.duty({ notify: async () => null }).tick())[0], /skipped, no staff channel/);
  assert.equal(g.sent.length, 0);
});

test("an earlier version never replaces a later one in the release record", () => {
  const h = new Harness();
  h.appStoreRelease([3], "3.0.5");
  h.appStoreRelease([3], "3.0.4");
  assert.equal(JSON.parse(h.store.cursor("reporters-release:appstore:codybontecou/vox.md/3")!).version, "3.0.5");
});

test("update texts name the version and where to get it; GitHub mentions the reporter", () => {
  const release = { store: "appstore" as const, version: "3.0.4", app: "Vox.md", url: "https://apps.apple.com/app/id1", at: "", gradual: false };
  const github: Reporter = { item: "github:a/b#1", source: "github", name: "someone", at: "", github: { login: "someone" } };
  assert.match(updateText({ ...github, about: "Merge loops" }, "bug", release, "3.0.4"), /^@someone one of the things you brought up \("Merge loops"\) is fixed in Vox\.md 3\.0\.4/);
  assert.equal(updateText(github, "bug", release, "3.0.4"), "@someone the problem you reported is fixed in Vox.md 3.0.4, out now on the App Store: https://apps.apple.com/app/id1\n\nThanks for reporting it!");
});

test("an App Store review is found by nickname and title, and only when that's unambiguous", () => {
  const reviews = [
    { id: "a", attributes: { reviewerNickname: "johnbaguette", title: "Layout bugged" } },
    { id: "b", attributes: { reviewerNickname: "other", title: "Layout bugged" } },
  ];
  assert.equal(findReview(reviews, { appId: "1", nickname: "JohnBaguette", title: " layout bugged" })?.id, "a");
  assert.equal(findReview([...reviews, { id: "c", attributes: { reviewerNickname: "johnbaguette", title: "Layout bugged" } }], { appId: "1", nickname: "johnbaguette", title: "Layout bugged" }), null);
  assert.equal(findReview(reviews, { appId: "1", nickname: "nobody", title: "x" }), null);
});
