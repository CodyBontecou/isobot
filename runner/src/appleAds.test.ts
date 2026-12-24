import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AppleAds, AppleAdsApi, capState, decide, parseCampaign, type Campaign, type CampaignData, type Metrics, type ReportRow } from "./appleAds.js";
import { AsoTrain } from "./aso.js";
import { validateConfig, type RunnerConfig } from "./config.js";
import type { Fetch } from "./google.js";
import { blankCounts, blankRecord } from "./sales.js";
import { Store } from "./store.js";
import { testConfig } from "./testing.js";

const VOX = "6758967337";
const HEALTH = "6757763969";

const m = (spend: number, installs: number, taps = installs * 3, newDownloads = installs): Metrics => ({ spend, installs, taps, newDownloads, impressions: taps * 10 });
const campaign = (id: number, adamId: string, daily: number | null, status = "ENABLED", extra: Partial<Campaign> = {}): Campaign => ({
  id, name: `C${id}`, adamId, status, deleted: false, dailyBudget: daily, currency: "USD", ...extra,
});

/** The Apple Ads API in memory: campaigns, report rows by level, and every write. */
class FakeApi {
  campaignList: Campaign[] = [];
  reports = new Map<string, ReportRow[]>();
  writes: string[] = [];
  failPause = new Set<number>();

  others: { id: string; name: string; roles: string[] }[] = [];

  async adAccount() { return "77"; }
  async accounts() { return [{ id: "77", name: "Isolated", roles: ["API Account Manager"] }, ...this.others]; }
  async campaigns() { return this.campaignList.map(c => ({ ...c })); }
  async updateCampaign(id: number, u: { status?: string; dailyBudget?: { value: { amount: string } } }) {
    if (u.status === "PAUSED" && this.failPause.has(id)) throw new Error("HTTP 500");
    this.writes.push(`campaign ${id} ${JSON.stringify(u)}`);
    this.campaignList = this.campaignList.map(c => c.id !== id ? c : { ...c, ...(u.status ? { status: u.status } : {}), ...(u.dailyBudget ? { dailyBudget: Number(u.dailyBudget.value.amount) } : {}) });
  }
  async updateAdGroup(id: number, u: unknown) { this.writes.push(`adgroup ${id} ${JSON.stringify(u)}`); }
  async updateKeyword(id: number, u: unknown) { this.writes.push(`keyword ${id} ${JSON.stringify(u)}`); }
  async addNegativeKeyword(agid: number, text: string) { this.writes.push(`negative ${agid} ${text}`); }
  async report(level: string, _start: string, _end: string, campaignId?: number) {
    return this.reports.get(campaignId ? `${level}:${campaignId}` : level) ?? [];
  }
}

function setup(opts: { autonomy?: "report" | "auto"; now?: Date; cap?: number } = {}) {
  const config: RunnerConfig = testConfig();
  config.appleAds = { weeklyCap: opts.cap ?? 100, autonomy: opts.autonomy ?? "auto", apps: [VOX, HEALTH] };
  const store = new Store(":memory:");
  const api = new FakeApi();
  const posts: string[] = [];
  let now = opts.now ?? new Date("2026-12-02T10:00:00");
  const ads = new AppleAds({ config, store, api, notify: async t => { posts.push(t); }, now: () => now, log: () => {}, warn: () => {} });
  return { config, store, api, posts, ads, setNow: (d: Date) => { now = d; } };
}

test("the shipped config validates, with the four apps under a $100 weekly cap", () => {
  const config = testConfig();
  validateConfig(config);
  assert.equal(config.appleAds?.weeklyCap, 100);
  assert.deepEqual([...config.appleAds!.apps!].sort(), ["6757763969", "6758960270", "6758967337", "6761960794"]);
  const bad = (patch: object) => assert.throws(() => validateConfig({ ...config, appleAds: { ...config.appleAds!, ...patch } }), /appleAds/);
  bad({ weeklyCap: 0 });
  bad({ autonomy: "yolo" });
  bad({ apps: ["123456789"] });
  bad({ currency: "usd" });
});

test("the cap counts every enabled campaign's daily budget × 7, and fails closed", () => {
  assert.deepEqual(capState([campaign(1, VOX, 5), campaign(2, HEALTH, 9), campaign(3, HEALTH, 50, "PAUSED")], 100, "USD"), { total: 98, ok: true });
  assert.equal(capState([campaign(1, VOX, 10), campaign(2, HEALTH, 5)], 100, "USD").ok, false);
  // A deleted campaign doesn't count.
  assert.equal(capState([campaign(1, VOX, 50, "ENABLED", { deleted: true })], 100, "USD").ok, true);
  // No budget at all, or a budget in another currency, can't be shown to fit.
  assert.match(capState([campaign(1, VOX, null)], 100, "USD").reason!, /no budget/);
  assert.match(capState([campaign(1, VOX, 1, "ENABLED", { currency: "EUR" })], 100, "USD").reason!, /EUR/);
});

test("parseCampaign reads Apple's campaign JSON", () => {
  const c = parseCampaign({ id: 42, name: "Vox US", promotedObjectType: "APPSTORE_APP", promotedObjectId: "6758967337", status: "ENABLED", dailyBudget: { value: { amount: "7.50", currency: "USD" } }, displayStatus: "RUNNING" });
  assert.deepEqual(c, { id: 42, name: "Vox US", adamId: VOX, status: "ENABLED", deleted: false, dailyBudget: 7.5, currency: "USD" });
});

test("a breach pauses every enabled campaign, in any mode, and posts to Discord", async () => {
  const { api, ads, posts } = setup({ autonomy: "report" });
  // Another app's campaign counts too: the cap is the whole org's.
  api.campaignList = [campaign(1, VOX, 10), campaign(2, HEALTH, 6), campaign(3, "999999999", 1), campaign(4, VOX, 50, "PAUSED")];
  const r = await ads.tick();
  assert.equal(r.breached, true);
  assert.deepEqual(api.writes, [1, 2, 3].map(id => `campaign ${id} {"status":"PAUSED"}`));
  assert.equal(posts.length, 1);
  assert.match(posts[0], /cap breached.*\$119\.00, over the \$100\.00 cap/);
  assert.match(posts[0], /apple-ads enable/);
  assert.equal(ads.changes().length, 3);
  // Paused, the next pass finds nothing to do.
  api.writes = [];
  const again = await ads.tick();
  assert.equal(again.breached, false);
  assert.deepEqual(api.writes, []);
});

test("a dry run reports a breach but pauses nothing", async () => {
  const { api, ads, posts } = setup();
  api.campaignList = [campaign(1, VOX, 20)];
  const r = await ads.tick(true, true);
  assert.equal(r.breached, true);
  assert.match(r.held[0], /would be paused/);
  assert.deepEqual(api.writes, []);
  assert.deepEqual(posts, []);
});

test("a failed pause on breach is in the Discord post", async () => {
  const { api, ads, posts } = setup();
  api.campaignList = [campaign(1, VOX, 20), campaign(2, HEALTH, 1)];
  api.failPause.add(1);
  const r = await ads.tick();
  assert.equal(r.errors.length, 1);
  assert.match(posts[0], /Couldn't pause: C1/);
});

const rules = { pauseAfterSpend: 20, negativeAfterSpend: 5, maxCostPerPayingUser: 40, maxCostPerInstall: 5 };
const noMemory = { cutRecently: () => false, shiftedRecently: false, negated: () => false };

function data(c: Campaign, total: Metrics, extra: Partial<CampaignData> = {}): CampaignData {
  return { campaign: c, m: total, adGroups: [], keywords: [], terms: [], ...extra };
}

test("decide pauses what spends without installs, from the campaign down", () => {
  const actions = decide([
    data(campaign(1, VOX, 5), m(60, 0)),
    data(campaign(2, VOX, 5), m(100, 10), {
      adGroups: [{ id: 21, name: "Dead", status: "ENABLED", m: m(45, 0) }, { id: 22, name: "Live", status: "ENABLED", m: m(55, 10) }],
      keywords: [
        { id: 211, adGroupId: 21, text: "in dead group", status: "ENABLED", bid: 1, m: m(45, 0) },
        { id: 221, adGroupId: 22, text: "dud", status: "ENABLED", bid: 1, m: m(25, 0) },
        { id: 222, adGroupId: 22, text: "cheap", status: "ENABLED", bid: 1, m: m(19, 0) },
        { id: 223, adGroupId: 22, text: "paused already", status: "PAUSED", bid: 1, m: m(30, 0) },
      ],
    }),
  ], new Map(), rules, noMemory);
  assert.deepEqual(actions.map(a => `${a.kind} ${"text" in a ? a.text : a.name}`), ["pause-campaign C1", "pause-adgroup Dead", "pause-keyword dud"]);
});

test("decide cuts bids by cost per paying user when the app has a paid rate, else by cost per install", () => {
  const kw = (id: number, spend: number, installs: number) => ({ id, adGroupId: 1, text: `k${id}`, status: "ENABLED", bid: 2, m: m(spend, installs) });
  const c = data(campaign(1, VOX, 5), m(200, 30), { adGroups: [{ id: 1, name: "G", status: "ENABLED", m: m(200, 30) }], keywords: [kw(1, 50, 10), kw(2, 50, 5), kw(3, 50, 20)] });
  // A 10% paid rate: k1 is $50 per paying user (cut), k2 $100 (cut), k3 $25 (kept).
  const byPaying = decide([c], new Map([[VOX, 0.1]]), rules, noMemory);
  assert.deepEqual(byPaying.map(a => a.kind === "cut-bid" ? `${a.text} ${a.from}→${a.to}` : a.kind), ["k1 2→1.5", "k2 2→1.5"]);
  assert.match(byPaying[0].reason, /\$50\.00 per paying user \(est\.\), over \$40\.00/);
  // No paid rate: cost per install against $5. k2 is $10 an install.
  const byInstall = decide([c], new Map([[VOX, null]]), rules, noMemory);
  assert.deepEqual(byInstall.map(a => a.kind === "cut-bid" ? a.text : a.kind), ["k2"]);
  // A keyword cut in the last week waits.
  assert.deepEqual(decide([c], new Map([[VOX, null]]), rules, { ...noMemory, cutRecently: id => id === 2 }), []);
});

test("decide adds search terms that spend without installs as negatives, once", () => {
  const c = data(campaign(1, VOX, 5), m(60, 6), {
    adGroups: [{ id: 1, name: "G", status: "ENABLED", m: m(60, 6) }],
    keywords: [{ id: 9, adGroupId: 1, text: "voice notes", status: "ENABLED", bid: 1, m: m(10, 6) }],
    terms: [
      { text: "free recorder", adGroupId: 1, m: m(6, 0) },
      { text: "Free Recorder", adGroupId: 1, m: m(6, 0) },
      { text: "voice notes", adGroupId: 1, m: m(9, 0) },
      { text: "cheap", adGroupId: 1, m: m(4, 0) },
      { text: "converts", adGroupId: 1, m: m(9, 2) },
    ],
  });
  assert.deepEqual(decide([c], new Map(), rules, noMemory).map(a => a.kind === "negative" ? a.text : a.kind), ["free recorder"]);
  assert.deepEqual(decide([c], new Map(), rules, { ...noMemory, negated: (_g, t) => t.toLowerCase() === "free recorder" }), []);
});

test("decide shifts a fifth of the worst campaign's budget to the best, the total unchanged", () => {
  const best = data(campaign(1, VOX, 5), m(40, 20));
  const worst = data(campaign(2, HEALTH, 10), m(80, 10));
  const actions = decide([best, worst], new Map(), rules, noMemory);
  assert.deepEqual(actions.map(a => a.kind === "budget" ? `${a.name} ${a.from}→${a.to}` : a.kind), ["C2 10→8", "C1 5→7"]);
  assert.deepEqual(decide([best, worst], new Map(), rules, { ...noMemory, shiftedRecently: true }), []);
  // Close enough: no shift.
  assert.deepEqual(decide([best, data(campaign(2, HEALTH, 10), m(50, 20))], new Map(), rules, noMemory), []);
});

function seedReports(api: FakeApi) {
  api.campaignList = [campaign(1, VOX, 5), campaign(2, HEALTH, 8)];
  api.reports.set("campaigns", [
    { meta: { id: 1, promotedObjectId: VOX }, m: m(40, 20) },
    { meta: { id: 2, promotedObjectId: HEALTH }, m: m(80, 10) },
  ]);
  api.reports.set("adgroups:1", [{ meta: { id: 11, name: "Brand", status: "ENABLED" }, m: m(40, 20) }]);
  api.reports.set("keywords:1", [
    { meta: { id: 111, text: "vox", status: "ENABLED", adGroupId: 11, bid: { amount: "1.00", currency: "USD" } }, m: m(15, 20) },
    { meta: { id: 112, text: "dictation", status: "ENABLED", adGroupId: 11, bid: { amount: "1.00", currency: "USD" } }, m: m(25, 0) },
  ]);
  api.reports.set("searchterms:1", [{ meta: { searchTermText: "free dictation", adGroupId: 11 }, m: m(6, 0) }]);
  api.reports.set("adgroups:2", [{ meta: { id: 21, name: "Generic", status: "ENABLED" }, m: m(80, 10, 100) }]);
  api.reports.set("keywords:2", []);
}

/** A day of subscription events: trials that converted to the yearly plan, and renewals. */
function seedEvents(store: Store, adamId: string, day: string, converted: number, renewals: number) {
  const plan = { ...blankCounts(), converted, renewals, name: "Yearly", period: "1 Year", oldPrice: false, renewByPeriod: {} };
  store.setCursor(`subev:${adamId}:day:${day}`, JSON.stringify({ ...blankCounts(), converted, renewals, events: {}, cancelReasons: {}, plans: [plan] }));
}

test("an app's limit per paying user comes from what a first payment brings in, renewals left out", async () => {
  const { api, ads, store } = setup();
  const r = blankRecord();
  r.downloads = 100;
  // 6 charges: 4 converted trials and 2 renewals. The Sales report calls all of them renewals.
  r.subscriptions = r.renewals = 6;
  r.lifetime = 1;
  r.proceeds.lifetime = 30;
  store.setCursor(`sales:${VOX}:day:2026-11-20`, JSON.stringify(r));
  seedEvents(store, VOX, "2026-11-20", 4, 2);
  // 10 yearly subscribers bring in $12.50 a month: $15 a charge.
  store.setCursor(`subs:${VOX}:day:2026-11-20`, JSON.stringify({ paid: 10, trials: 0, offer: 0, retry: 0, monthly: 12.5, plans: [{ name: "Yearly", period: "1 Year", paid: 10, trial: 0, offer: 0, retry: 0, grace: 0, monthly: 12.5 }] }));
  assert.deepEqual(ads.newCustomers(VOX, "2026-11-01", "2026-11-30"), { paying: 5, value: 90 });
  assert.equal(ads.paidRate(VOX), 0.05);
  // $18 a paying user × 0.7. Health.md has no sales, so no limit of its own.
  assert.deepEqual([...ads.payingLimits()], [[VOX, 12.6]]);
  api.others = [{ id: "78", name: "Old", roles: [] }];
  const status = (await ads.status()).join("\n");
  assert.match(status, /vox\.md limit: \$12\.60 per paying user, about \$0\.63 per install/);
  assert.match(status, /health-md limit: \$2\.00 per install/);
  assert.match(status, /Ad account 77\. ⚠️ The cap doesn't cover the other ad accounts: 78 Old/);
});

test("decide holds an app to its own limit, and never above the ceiling", () => {
  const c = data(campaign(1, VOX, 5), m(50, 20), { adGroups: [{ id: 1, name: "G", status: "ENABLED", m: m(50, 20) }], keywords: [{ id: 1, adGroupId: 1, text: "k", status: "ENABLED", bid: 2, m: m(50, 20) }] });
  // $25 per paying user.
  const at = (limit: number, ceiling = 40) => decide([c], new Map([[VOX, 0.1]]), { ...rules, maxCostPerPayingUser: ceiling, payingLimits: new Map([[VOX, limit]]) }, noMemory).length;
  assert.equal(at(30), 0);
  assert.equal(at(20), 1);
  assert.equal(at(30, 22), 1);
});

test("the first week is report-only: decisions are listed as would, nothing is written", async () => {
  const { api, ads, store, setNow } = setup();
  seedReports(api);
  const r = await ads.tick();
  assert.equal(api.writes.length, 0);
  assert.deepEqual(r.changes, []);
  assert.ok(r.held.some(h => /paused keyword "dictation"/.test(h)));
  assert.ok(r.held.some(h => /negative keyword "free dictation"/.test(h)));
  assert.ok(r.held.some(h => /shifted/.test(h)));
  assert.match(ads.weekLine(VOX)!, /Would change\*\* \(report-only until 2026-12-09, then automatic\)/);
  // A week later the same decisions are made.
  setNow(new Date("2026-12-09T10:00:00"));
  const later = await ads.tick();
  assert.equal(later.errors.length, 0);
  assert.deepEqual(api.writes, [
    'keyword 112 {"status":"PAUSED"}',
    "negative 11 free dictation",
    'campaign 2 {"dailyBudget":{"value":{"amount":"6.40","currency":"USD"}}}',
    'campaign 1 {"dailyBudget":{"value":{"amount":"6.60","currency":"USD"}}}',
  ]);
  assert.equal(store.cursor(`appleAds:would:${VOX}`), null);
  const line = ads.weekLine(VOX)!;
  assert.match(line, /isobot changed\*\* \(3\)/);
  assert.match(line, /paused keyword "dictation"/);
  // Once a day: the next pass the same day only checks the cap.
  api.writes = [];
  await ads.tick();
  assert.deepEqual(api.writes, []);
});

test("autonomy report never writes, but still enforces the cap", async () => {
  const { api, ads } = setup({ autonomy: "report", now: new Date("2026-12-02T10:00:00") });
  seedReports(api);
  ads["deps"].store.setCursor("appleAds:since", "2026-10-01T00:00:00Z");
  const r = await ads.tick();
  assert.ok(r.held.length > 0);
  assert.deepEqual(api.writes, []);
});

test("a budget raise that would break the cap is refused, after a fresh read", async () => {
  const { api, ads, store } = setup({ cap: 100 });
  store.setCursor("appleAds:since", "2026-10-01T00:00:00Z");
  seedReports(api);
  // Under the cap at the start of the pass…
  const original = api.updateCampaign.bind(api);
  api.updateCampaign = async (id, u) => {
    await original(id, u);
    // …but someone raises another campaign by hand between the cut and the raise.
    if (id === 2) api.campaignList.push(campaign(9, "999999999", 7));
  };
  const r = await ads.tick();
  assert.ok(r.held.some(h => /C1.*refused, the weekly budgets add up to/.test(h)), r.held.join("\n"));
  assert.ok(!api.writes.some(w => w.startsWith("campaign 1 ")));
});

test("the week's numbers: spend, installs, paying users from sales, cost per paying user and proposals", async () => {
  const { api, ads, store } = setup();
  seedReports(api);
  // Sales for Vox.md over the report week (Nov 25 to Dec 1): 100 first downloads, 1 lifetime, and 5 subscription
  // charges that Sales calls renewals: 4 trials that converted and 1 real renewal, as the events say.
  for (let d = 25; d <= 31; d++) {
    const day = d <= 30 ? `2026-11-${d}` : "2026-12-01";
    const r = blankRecord();
    r.downloads = d === 25 ? 40 : 10;
    if (d === 26) { r.subscriptions = 5; r.renewals = 5; r.lifetime = 1; }
    store.setCursor(`sales:${VOX}:day:${day}`, JSON.stringify(r));
  }
  seedEvents(store, VOX, "2026-11-26", 4, 1);
  // ASO phrases: one targeted already, one in the top 10, two worth a keyword set, one without demand.
  store.setCursor(`aso:${VOX}:day:2026-12-01`, JSON.stringify({ "us|vox": [3, 40], "us|speech to text": [25, 60], "us|voice memo": [null, 45], "us|tiny": [80, 5], "us|dictation app": [4, 70], "de|diktat": [50, 50] }));
  await ads.tick();
  const line = ads.weekLine(VOX)!;
  // 20 ad downloads of 100 → a fifth of the 5 paying users.
  assert.match(line, /\$40\.00 spent, 20 installs, \$2\.00 per install; ~1\.0 paying users \(est\., 5 for the app\), \$40\.00 per paying user/);
  assert.match(line, /keyword set.*`speech to text` \(demand 60, #25\), `voice memo` \(demand 45, unranked\)/);
  assert.doesNotMatch(line, /`vox`|tiny|diktat|dictation app/);
  // Health.md has no sales data.
  assert.match(ads.weekLine(HEALTH)!, /paying users: no sales data yet/);
});

test("an app without a campaign gets a first-campaign proposal sized to the cap's room", async () => {
  const { api, ads } = setup();
  api.campaignList = [campaign(1, VOX, 5)];
  await ads.tick();
  assert.match(ads.weekLine(HEALTH)!, /a first Search Results campaign \(US\), up to \$9\.00 a day/);
});

test("the owner's enable checks the cap first", async () => {
  const { api, ads } = setup();
  api.campaignList = [campaign(1, VOX, 10), campaign(2, HEALTH, 5, "PAUSED"), campaign(3, HEALTH, 3, "PAUSED")];
  await assert.rejects(ads.enable(2), /over the \$100\.00 cap/);
  assert.match(await ads.enable(3), /now \$91\.00 of \$100\.00/);
  assert.deepEqual(api.writes, ['campaign 3 {"status":"ENABLED"}']);
  assert.match(await ads.pause(1), /paused "C1"/);
});

test("the Monday summary goes out once, after the ASO hours start", async () => {
  const { api, ads, posts, setNow } = setup({ now: new Date("2026-11-30T07:00:00") });
  api.campaignList = [campaign(1, VOX, 5)];
  await ads.tick();
  assert.equal(posts.length, 0);
  setNow(new Date("2026-11-30T09:00:00"));
  await ads.tick();
  await ads.tick();
  assert.equal(posts.length, 1);
  assert.match(posts[0], /Apple Ads week.*Weekly budgets \$35\.00 of the \$100\.00 cap \(1 campaigns on\)/);
});

test("the ASO report carries the app's Apple Ads week as a second message", async () => {
  const config = testConfig();
  const store = new Store(":memory:");
  const posts: string[] = [];
  const aso = new AsoTrain({
    config, store, github: {} as never, repo: () => { throw new Error("no repo"); }, agent: async () => ({ output: null }),
    notifier: { discord: async (t: string) => { posts.push(t); return null; } },
    tracker: { call: async () => ({ concepts: [] }) },
    appleAds: { weekLine: id => id === VOX ? "💰 ads week" : null },
    now: () => new Date("2026-11-30T09:00:00"),
  });
  const app = { owner: "codybontecou", repo: "vox.md", aso: { appId: VOX } };
  const text = await aso.report(app, true);
  assert.equal(posts.length, 2);
  assert.equal(posts[1], "💰 ads week");
  assert.match(text!, /💰 ads week$/);
});

const reply = (status: number, value: unknown) => ({ ok: status < 300, status, text: async () => JSON.stringify(value), arrayBuffer: async () => new ArrayBuffer(0) });

/** The API client over a fake Apple: `answer` gets each call but the sign-in, as method, path and JSON body. */
function client(answer: (method: string, path: string, body: any) => ReturnType<typeof reply>, adAccountId?: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const keyPath = path.join(mkdtempSync(path.join(tmpdir(), "apple-ads-test-")), "key.pem");
  writeFileSync(keyPath, privateKey.export({ type: "sec1", format: "pem" }));
  const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  const fetchFn: Fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body });
    if (url === "https://appleid.apple.com/auth/oauth2/token") return reply(200, { access_token: "tok", expires_in: 3600 });
    assert.ok(url.startsWith("https://api.ads.apple.com/v1/"), url);
    return answer(init.method ?? "GET", url.slice("https://api.ads.apple.com/v1".length), init.body ? JSON.parse(init.body) : undefined);
  };
  const api = new AppleAdsApi({ clientId: "SEARCHADS.client", teamId: "SEARCHADS.team", keyId: "kid1", adAccountId, keyPath }, fetchFn, () => Date.parse("2026-12-02T00:00:00Z"));
  return { api, calls, publicKey };
}
const acl = (id: number, name: string) => ({ adAccount: { id, name, orgId: 1 }, roles: ["API Account Manager"] });

test("the API signs in with an ES256 client secret, finds the ad account and pages through the campaigns", async () => {
  const { api, calls, publicKey } = client((_method, p, body) => {
    if (p === "/acls") return reply(200, { result: { acls: [acl(123, "Isolated")] } });
    if (p === "/campaigns/query") {
      const { offset } = body.pagination;
      return reply(200, { result: offset === 0 ? [{ id: 1, promotedObjectId: "1", status: "ENABLED", dailyBudget: { value: { amount: "1", currency: "USD" } } }] : [{ id: 2, promotedObjectId: "2", status: "PAUSED" }], pagination: { offset, pageSize: 1, totalCount: 2 } });
    }
    return reply(404, {});
  });
  assert.deepEqual((await api.campaigns()).map(c => c.id), [1, 2]);
  // One sign-in and one account lookup for both pages.
  assert.deepEqual(calls.map(c => new URL(c.url).pathname), ["/v1/acls", "/auth/oauth2/token", "/v1/campaigns/query", "/v1/campaigns/query"].sort((a, b) => a === "/auth/oauth2/token" ? -1 : b === "/auth/oauth2/token" ? 1 : 0));
  const form = new URLSearchParams(calls[0].body);
  assert.equal(form.get("grant_type"), "client_credentials");
  assert.equal(form.get("scope"), "searchadsorg");
  const [h, p, s] = form.get("client_secret")!.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h, "base64url").toString()), { alg: "ES256", kid: "kid1" });
  const payload = JSON.parse(Buffer.from(p, "base64url").toString()) as Record<string, unknown>;
  assert.equal(payload.sub, "SEARCHADS.client");
  assert.equal(payload.iss, "SEARCHADS.team");
  assert.equal(payload.aud, "https://appleid.apple.com");
  assert.ok(verify("sha256", Buffer.from(`${h}.${p}`), { key: createPublicKey(publicKey.export({ type: "spki", format: "pem" })), dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url")));
  assert.equal(calls[1].headers["x-ap-context"], undefined);
  assert.equal(calls[2].headers.authorization, "Bearer tok");
  assert.equal(calls[2].headers["x-ap-context"], "adAccountId=123");
  assert.deepEqual(JSON.parse(calls[2].body!), { pagination: { offset: 0, pageSize: 1000, fetchTotalCount: true } });
});

test("several ad accounts need the id; a configured one is used without asking", async () => {
  const two = client((_m, p) => p === "/acls" ? reply(200, { result: { acls: [acl(1, "A"), acl(2, "B")] } }) : reply(200, { result: [] }));
  await assert.rejects(two.api.campaigns(), /2 ad accounts \(1 A, 2 B\): set ISOBOT_APPLE_ADS_AD_ACCOUNT_ID/);
  const set = client(() => reply(200, { result: [], pagination: { totalCount: 0 } }), "2");
  assert.deepEqual(await set.api.campaigns(), []);
  assert.equal(set.calls.at(-1)!.headers["x-ap-context"], "adAccountId=2");
});

test("a campaign list that can't be read is an error, never an empty list the cap would pass", async () => {
  await assert.rejects(client(() => reply(200, {}), "1").api.campaigns(), /no campaign list/);
  await assert.rejects(client(() => reply(200, { result: [], error: { code: "X", message: "nope" } }), "1").api.campaigns(), /nope/);
  // What api.ads.apple.com really answers without a valid token.
  const refused = { data: null, pagination: null, error: { errors: [{ messageCode: "UNAUTHORIZED", message: "No authentication header provided", field: "" }] } };
  await assert.rejects(client(() => reply(401, refused), "1").api.campaigns(), /HTTP 401: No authentication header provided$/);
});

test("writes and reports use the Platform API's paths and shapes", async () => {
  const { api, calls } = client((method, p) => p === "/campaigns/5" ? reply(400, { error: { code: "VALIDATION_ERROR", message: "Validation errors found", details: [{ code: "LOW", message: "budget too low", info: { field: "dailyBudget" } }] } })
    : p.startsWith("/reports/") ? reply(200, { result: { rows: [{ metadata: { id: 9, text: "k" }, totalMetrics: { localSpend: { amount: "4.50", currency: "USD" }, taps: 3, impressions: 40, totalInstalls: 2, totalNewDownloads: 1 } }] }, pagination: { offset: 0, pageSize: 1, totalCount: 1 } })
      : reply(method === "POST" ? 201 : 200, { result: { id: 1 } }), "123");
  const last = () => { const c = calls.at(-1)!; return [c.method, c.url.slice("https://api.ads.apple.com/v1".length), JSON.parse(c.body!)]; };
  await assert.rejects(api.updateCampaign(5, { status: "PAUSED" }), /HTTP 400: Validation errors found; budget too low \(dailyBudget\)/);
  assert.deepEqual(last(), ["PUT", "/campaigns/5", { status: "PAUSED" }]);
  await api.updateAdGroup(6, { status: "PAUSED" });
  assert.deepEqual(last(), ["PUT", "/adgroups/6", { status: "PAUSED" }]);
  await api.updateKeyword(7, { bid: { amount: "0.75", currency: "USD" } });
  assert.deepEqual(last(), ["PUT", "/keywords/7", { bid: { amount: "0.75", currency: "USD" } }]);
  await api.addNegativeKeyword(6, "free");
  assert.deepEqual(last(), ["POST", "/negative-keywords", { adGroupId: 6, text: "free", matchType: "EXACT", status: "ENABLED" }]);
  assert.deepEqual(await api.report("keywords", "2026-11-18", "2026-12-01", 5), [{ meta: { id: 9, text: "k" }, m: { spend: 4.5, installs: 2, newDownloads: 1, taps: 3, impressions: 40 } }]);
  assert.deepEqual(last(), ["POST", "/reports/apps/keywords/query", {
    timeRange: { start: "2026-11-18", end: "2026-12-01", timeZone: "UTC" }, filters: [{ field: "campaignId", operator: "EQUALS", value: 5 }],
    options: { includeRows: ["EMPTY_METRICS"] }, sorting: [{ field: "localSpend", order: "DESC" }], pagination: { offset: 0, pageSize: 1000 },
  }]);
  // Apple reports search terms only in the account's time zone, and has no empty rows for them.
  await api.report("searchterms", "2026-11-18", "2026-12-01", 5);
  assert.equal(last()[2].timeRange.timeZone, "ORTZ");
  assert.equal(last()[2].options, undefined);
});
