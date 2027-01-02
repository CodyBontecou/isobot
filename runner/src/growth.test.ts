import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { validateConfig } from "./config.js";
import { itemSource } from "./dashboard.js";
import { betId, detectable, figures, growthBrief, growthHold, GrowthLoop, growthTask, parseReview, type Bet } from "./growth.js";
import type { DayValue, PricingApp } from "./pricing.js";
import { recordRelease } from "./reporters.js";
import { Store } from "./store.js";
import { loadSetup, FakeGitHub, testConfig } from "./testing.js";

const REPO = "codybontecou/health-md";
const APP = "111";
const PKG = "com.example.app";
const add = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

const ONBOARD = {
  title: "Show a sample export before asking for permission", slug: "Sample export", store: "appstore", lever: "onboarding", metric: "trialRate",
  problem: "The first screen asks for access before showing what the app makes.", spec: "Add a sample note as step 1. Test the order of the steps.",
  files: ["App/Onboarding.swift"], evidence: "Trials per download fell to 12%.", expect: "trialRate up by a third", confidence: 0.8, needsOwner: "",
};
const PAYWALL = { ...ONBOARD, title: "Explain the plans on the paywall", slug: "plans", lever: "paywall", metric: "value", confidence: 0.9 };
const SHARE = { ...ONBOARD, title: "Offer to share an export", slug: "share", lever: "referral", metric: "downloads", confidence: 0.7 };
const review = (...bets: object[]) => ({ summary: "Trials fell.", bottleneck: "First run.", bets, briefs: { listing: "Try 'sleep log'.", pricing: "" }, lessons: ["First run matters (likely)."] });

function setup(output: unknown = review(ONBOARD)) {
  const config = testConfig();
  config.growth = { autoApprove: true, minDownloads: 50 };
  for (const policy of Object.values(config.repos)) delete policy.growth;
  config.repos[REPO].growth = { notes: "Privacy is the pitch." };
  const store = new Store(":memory:");
  const github = new FakeGitHub();
  const posted: string[] = [];
  const inputs: { prompt: string; system: string; allowedTools: string[] }[] = [];
  // Thursday, 03:00.
  const env = { now: new Date(2026, 11, 31, 3, 0), live: "1.0", through: "2026-12-28", out: output, value: (_day: string): number => 40 };
  const app = (market: "appstore" | "play", appId: string): PricingApp => ({ owner: "codybontecou", repo: "health-md", market, appId, pricing: { autonomy: "apply" } });
  const loop = new GrowthLoop({
    config, store, github,
    pricing: {
      apps: () => [app("appstore", APP), app("play", PKG)],
      dataThrough: a => (a.market === "appstore" ? env.through : null),
      dayValues: (_a, from, to) => { const out: DayValue[] = []; for (let d = from; d <= to; d = add(d, 1)) out.push({ day: d, downloads: 10, lifetime: 0, subs: {}, value: env.value(d) }); return out; },
      context: () => "Products: weekly",
    },
    repo: () => ({ sync: async () => "c".repeat(40), checkoutAt: async () => "/w", removeWorkspace: async () => undefined }),
    liveVersion: async () => env.live,
    agent: async input => { inputs.push(input); return { output: env.out }; },
    notify: async text => { posted.push(text); },
    now: () => env.now,
  });
  /** Apple analytics days with `trials(day)` trials for 10 downloads. */
  const analytics = (from: string, to: string, trials: (day: string) => number) => {
    for (let d = from; d <= to; d = add(d, 1)) store.setCursor(`analytics:${APP}:day:${d}`, JSON.stringify({ m: { firstDownloads: 10, pageViews: 50, searchImpressions: 200, subEvents: { "Offer start": trials(d) } } }));
  };
  return { loop, config, store, github, posted, inputs, env, analytics, issues: () => [...github.issues.values()] };
}

test("figures finds business numbers and leaves ordinary specs alone", () => {
  for (const s of ["earns $4.15", "12% convert", "12 percent", "300 downloads", "1,396 page views", "only 24 new paid subscribers", "one in five visitors", "20 USD"]) assert.ok(figures(s).length, s);
  for (const s of ["Show 3 steps, then the export", "Wait 2 seconds", "iOS 26 and later", "Ask after the third export", "44 pt tap target", "Works for trial and paid users"]) assert.deepEqual(figures(s), [], s);
});

test("parseReview drops bets with unknown levers or metrics Play doesn't report", () => {
  const { bets } = parseReview(review(ONBOARD, { ...ONBOARD, lever: "price" }, { ...ONBOARD, store: "play" }, { ...ONBOARD, files: [] }));
  assert.equal(bets.length, 1);
  assert.equal(bets[0].slug, "sample-export");
});

test("a review files a bet without its numbers, keeps lessons and briefs, and posts the numbers to staff", async () => {
  const { loop, store, posted, inputs, issues } = setup(review(ONBOARD, SHARE));
  const { repo, filed } = await loop.tick();
  assert.equal(repo, REPO);
  assert.equal(filed.length, 2, "one per lane");
  assert.deepEqual(inputs[0].allowedTools, ["Read", "Grep", "Glob"]);
  assert.match(inputs[0].system, /Privacy is the pitch/);
  assert.match(inputs[0].prompt, /Products: weekly/);
  const [issue] = issues();
  assert.deepEqual(issue.labels, ["isobot:ready", "isobot:auto", "growth"]);
  assert.doesNotMatch(issue.body!, /12%|a third|Trials per download/);
  assert.deepEqual(itemSource(issue.body), { kind: "growth" });
  assert.match(growthTask(issue.body)!, /No dark patterns/);
  assert.equal(growthTask("Do the thing"), null);
  assert.match(posted[0], /\*\*Growth\*\*, last 28 days/, "the scoreboard first");
  assert.match(posted.join("\n"), /Bottleneck:\*\* First run/);
  assert.deepEqual(loop.lessons(REPO), ["First run matters (likely)."]);
  assert.match(growthBrief(store, REPO, "listing"), /sleep log/);
  assert.equal(growthBrief(store, REPO, "pricing"), "");
  assert.equal((await loop.tick()).repo, null, "once a week");
});

test("a failed review is tried again on the next look, three times a week at most", async () => {
  const { loop, env, store, inputs } = setup("not a review");
  assert.deepEqual((await loop.tick()).filed, []);
  assert.ok(store.cursor(`growth:error:${REPO}:review`), "the failure shows");
  env.out = review(ONBOARD);
  const again = await loop.tick();
  assert.deepEqual([again.repo, again.filed.length], [REPO, 1]);
  assert.equal(store.cursor(`growth:error:${REPO}:review`), null, "and clears once it works");
  assert.equal((await loop.tick()).repo, null, "done for the week");

  env.now = new Date(2027, 0, 7, 3, 0);
  env.out = "not a review";
  const before = inputs.length;
  for (let i = 0; i < 5; i++) await loop.tick();
  assert.equal(inputs.length - before, 3);
});

test("a bet with figures in its public text isn't filed", async () => {
  const { loop, posted, issues } = setup(review({ ...ONBOARD, problem: "Only 12% of people start a trial." }));
  await loop.tick();
  assert.equal(issues().length, 0);
  assert.match(posted.join("\n"), /not filed, its public text has figures \(12%/);
});

test("paywall, offer, store assets and ads wait for the owner whatever the agent says; a second bet in a lane is skipped", async () => {
  const { loop, issues, posted } = setup(review(PAYWALL, ONBOARD, { ...ONBOARD, slug: "other", title: "Shorter first run", confidence: 0.7 }));
  await loop.tick();
  const labels = Object.fromEntries(issues().map(i => [i.title, i.labels[0]]));
  assert.deepEqual(labels, { [PAYWALL.title]: "isobot:proposed", [ONBOARD.title]: "isobot:ready" });
  assert.match(posted.join("\n"), /Shorter first run: #\d+ .* is being built or shipped/);
  assert.deepEqual(loop.bets(REPO).map(b => b.state), ["waiting", "open"]);
});

test("a bet is live once its version is on the App Store, holds prices, and is judged after its window", async () => {
  const { loop, store, env, analytics, posted } = setup();
  await loop.tick();
  const [bet] = loop.bets(REPO);
  recordRelease(store, "codybontecou", "health-md", [bet.number], { store: "appstore", version: "1.1", app: "Health.md", url: "u", appId: APP });
  env.now = new Date(2027, 0, 2, 12);
  await loop.tick();
  assert.equal(loop.bets(REPO)[0].state, "open", "1.0 is still the live version");
  assert.equal(growthHold(store, REPO, "appstore"), null);

  env.now = new Date(2027, 0, 5, 12);
  env.live = "1.2";
  await loop.tick();
  assert.equal(loop.bets(REPO)[0].liveDay, "2027-01-05", "a later version carries it too");
  assert.match(growthHold(store, REPO, "appstore")!, /is being measured/);
  assert.equal(growthHold(store, REPO, "play"), null);

  analytics("2026-11-01", "2027-02-10", d => (d < "2027-01-05" ? 2 : 4) + Number(d.slice(-1)) % 2);
  env.through = "2027-01-31";
  env.now = new Date(2027, 1, 2, 12);
  await loop.tick();
  assert.equal(loop.bets(REPO)[0].state, "live", "27 days aren't enough");

  store.setCursor(`pricing:${APP}:history`, JSON.stringify([{ at: "x", liveDay: "2026-12-24", by: "outside", changes: [] }]));
  env.through = "2027-02-01";
  env.now = new Date(2027, 1, 3, 12);
  await loop.tick();
  const judged = loop.bets(REPO)[0];
  assert.equal(judged.outcome?.verdict, "better");
  assert.deepEqual([judged.outcome?.before.from, judged.outcome?.before.to, judged.outcome?.after.to], ["2026-12-08", "2027-01-04", "2027-02-01"]);
  assert.equal(judged.goal?.ratio, 1, "value per day didn't move");
  assert.deepEqual(judged.mixed, ["price change 2026-12-24"]);
  assert.match(posted.at(-1)!, /better.*trials started/);
  assert.equal(growthHold(store, REPO, "appstore"), null);
  assert.match(loop.context(REPO), /judged better/);
});

test("the proceeds lane takes turns with the pricing train", async () => {
  const { loop, store, env } = setup();
  const app = { owner: "codybontecou", repo: "health-md", market: "appstore", appId: APP, pricing: { autonomy: "apply" } } as PricingApp;
  assert.equal(loop.laneBusy(REPO, app, "proceeds"), null);
  store.setCursor(`pricing:${APP}:history`, JSON.stringify([{ at: "x", liveDay: "2026-12-20", by: "isobot", changes: [] }]));
  assert.match(loop.laneBusy(REPO, app, "proceeds")!, /price change of 2026-12-20/);
  assert.equal(loop.laneBusy(REPO, app, "installs"), null);
  store.deleteCursor(`pricing:${APP}:history`);
  store.setCursor(`growth:bets:${REPO}`, JSON.stringify([{ number: 5, title: "x", store: "appstore", metric: "value", state: "judged", judgedAt: "2026-12-30T12:00:00.000Z" } as Bet]));
  assert.match(loop.laneBusy(REPO, app, "proceeds")!, /pricing train has the next turn/);
  store.setCursor(`pricing:${APP}:decided`, "2026-12-30T18:00:00.000Z");
  assert.equal(loop.laneBusy(REPO, app, "proceeds"), null, "it held or changed: growth's turn again");
  store.deleteCursor(`pricing:${APP}:decided`);
  env.now = new Date(2027, 0, 9, 12);
  assert.equal(loop.laneBusy(REPO, app, "proceeds"), null, "and it isn't waited for forever");
});

test("closed as not planned drops a bet for good; one that never ships frees its lane; an approval starts its clock", async () => {
  const { loop, github, env, store, posted } = setup(review(PAYWALL, ONBOARD));
  await loop.tick();
  const [paywall, onboard] = loop.bets(REPO);
  Object.assign(github.get("codybontecou", "health-md", onboard.number), { state: "closed", stateReason: "not_planned" });
  env.now = new Date(2027, 1, 20, 12);
  await loop.tick();
  assert.deepEqual(loop.bets(REPO).map(b => b.state), ["waiting", "dropped"], "waiting for the owner never goes stale");
  github.get("codybontecou", "health-md", paywall.number).labels = ["isobot:ready", "growth"];
  env.now = new Date(2027, 1, 21, 12);
  await loop.tick();
  assert.equal(loop.bets(REPO)[0].state, "open");
  env.now = new Date(2027, 3, 15, 12);
  await loop.tick();
  assert.equal(loop.bets(REPO)[0].state, "dropped");
  assert.match(posted.at(-1)!, /growth live codybontecou\/health-md/);
  await loop.markLive(REPO, paywall.number, "2027-04-01");
  assert.equal(loop.bets(REPO)[0].state, "live");
  await assert.rejects(loop.markLive(REPO, paywall.number, "2028-01-01"), /not a past day/);
  store.deleteCursor(`growth:week:${REPO}`);
  await loop.tick(true, REPO);
  assert.equal(loop.bets(REPO).filter(b => b.id === betId(REPO, { store: "appstore", slug: "sample-export" })).length, 1, "not filed again");
});

test("a failed review is posted once and doesn't stop the loop", async () => {
  const { loop, env, posted } = setup({});
  assert.deepEqual((await loop.tick()).filed, []);
  await loop.tick(true, REPO);
  assert.equal(posted.filter(p => /review failed/.test(p)).length, 1);
  assert.match(loop.checkIn().flags[0], /came back empty/);
  env.out = review();
  await loop.tick(true, REPO);
  assert.deepEqual(loop.checkIn().flags, []);
});

test("the score marks a change within normal swings", () => {
  const { loop, env } = setup();
  env.value = d => (Number(d.slice(-2)) % 2 ? 0 : d > "2026-11-30" ? 82 : 80);
  assert.match(loop.scoreLines(REPO)[0], /within its normal swings/);
  env.value = d => (d > "2026-11-30" ? 80 : 40);
  assert.match(loop.scoreLines(REPO)[0], /\+100%: downloads \+0%, value per download \+100%$/);
});

test("trialPaid matches conversions to the day their trial started, App Store only", () => {
  const { loop, store } = setup();
  store.setCursor(`subev:${APP}:day:2026-12-13`, JSON.stringify({ trialStarts: 8, converted: 1 }));
  store.setCursor(`subev:${APP}:day:2026-12-20`, JSON.stringify({ trialStarts: 5, converted: 2 }));
  const app = { owner: "codybontecou", repo: "health-md", market: "appstore", appId: APP, pricing: {} } as PricingApp;
  assert.deepEqual(loop.series(app, "trialPaid", "2026-12-01", "2026-12-13").map(d => [d.day, d.value, d.downloads]), [["2026-12-13", 2, 8]]);
  assert.deepEqual(loop.series({ ...app, market: "play", appId: PKG }, "trialPaid", "2026-12-01", "2026-12-28"), []);
  assert.equal(parseReview(review({ ...ONBOARD, store: "play", metric: "trialPaid" })).bets.length, 0);
});

test("ads that cost more per install than a download brings are flagged", () => {
  const { loop, store } = setup();
  store.setCursor(`appleAds:week:${APP}`, JSON.stringify({ from: "2026-12-21", to: "2026-12-27", spend: 50, installs: 10 }));
  assert.match(loop.scoreLines(REPO).join("\n"), /\$5\.00 per install over 10 installs, ⚠️ more than the \$4\.00 a download brings/);
});

test("detectable: steadier days show smaller changes", () => {
  const days = (spread: number) => Array.from({ length: 28 }, (_, i) => ({ day: add("2026-12-01", i), value: 40 + (i % 2 ? spread : -spread), downloads: 10, lifetime: 0, subs: {} }));
  assert.ok(detectable(days(5))! < detectable(days(30))!);
  assert.equal(detectable(days(5).slice(0, 7)), null);
});

test("config: growth needs pricing and sane windows; the shipped config is valid", () => {
  const config = testConfig();
  config.growth = { minDays: 60, maxDays: 30 };
  assert.throws(() => validateConfig(config), /growth\.maxDays/);
  config.growth = {};
  config.repos[REPO] = { ...config.repos[REPO], growth: {} };
  delete config.repos[REPO].pricing;
  assert.throws(() => validateConfig(config), /growth needs a pricing block/);
  const live = loadSetup(fileURLToPath(new URL("../config/isobot.json", import.meta.url)));
  assert.ok(live.cloudDuties?.includes("growth"));
  assert.equal(Object.values(live.repos).filter(r => r.growth).length, 4);
});
