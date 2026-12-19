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
import { blankRecord } from "./sales.js";
import { Store } from "./store.js";
import { testConfig } from "./testing.js";

const VOX = "6758967337";
const HEALTH = "6757763969";

const m = (spend: number, installs: number, taps = installs * 3, newDownloads = installs): Metrics => ({ spend, installs, taps, newDownloads, impressions: taps * 10 });
const campaign = (id: number, adamId: string, daily: number | null, status = "ENABLED", extra: Partial<Campaign> = {}): Campaign => ({
  id, name: `C${id}`, adamId, status, deleted: false, dailyBudget: daily, budget: null, currency: "USD", ...extra,
});

/** The Apple Ads API in memory: campaigns, report rows by level, and every write. */
class FakeApi {
  campaignList: Campaign[] = [];
  reports = new Map<string, ReportRow[]>();
  writes: string[] = [];
  failPause = new Set<number>();

  async campaigns() { return this.campaignList.map(c => ({ ...c })); }
  async updateCampaign(id: number, u: { status?: string; dailyBudgetAmount?: { amount: string } }) {
    if (u.status === "PAUSED" && this.failPause.has(id)) throw new Error("HTTP 500");
    this.writes.push(`campaign ${id} ${JSON.stringify(u)}`);
    this.campaignList = this.campaignList.map(c => c.id !== id ? c : { ...c, ...(u.status ? { status: u.status } : {}), ...(u.dailyBudgetAmount ? { dailyBudget: Number(u.dailyBudgetAmount.amount) } : {}) });
  }
  async updateAdGroup(cid: number, agid: number, u: unknown) { this.writes.push(`adgroup ${cid}/${agid} ${JSON.stringify(u)}`); }
  async updateKeywords(cid: number, agid: number, u: unknown) { this.writes.push(`keywords ${cid}/${agid} ${JSON.stringify(u)}`); }
  async addNegativeKeywords(cid: number, agid: number, texts: string[]) { this.writes.push(`negative ${cid}/${agid} ${texts.join(",")}`); }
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
  // A lifetime budget counts whole.
  assert.equal(capState([campaign(1, VOX, null, "ENABLED", { budget: 150 })], 100, "USD").ok, false);
});

test("parseCampaign reads Apple's campaign JSON", () => {
  const c = parseCampaign({ id: 42, name: "Vox US", adamId: 6758967337, status: "ENABLED", dailyBudgetAmount: { amount: "7.50", currency: "USD" }, displayStatus: "RUNNING" });
  assert.deepEqual(c, { id: 42, name: "Vox US", adamId: VOX, status: "ENABLED", deleted: false, dailyBudget: 7.5, budget: null, currency: "USD" });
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
        { id: 211, adGroupId: 21, text: "in dead group", status: "ACTIVE", bid: 1, m: m(45, 0) },
        { id: 221, adGroupId: 22, text: "dud", status: "ACTIVE", bid: 1, m: m(25, 0) },
        { id: 222, adGroupId: 22, text: "cheap", status: "ACTIVE", bid: 1, m: m(19, 0) },
        { id: 223, adGroupId: 22, text: "paused already", status: "PAUSED", bid: 1, m: m(30, 0) },
      ],
    }),
  ], new Map(), rules, noMemory);
  assert.deepEqual(actions.map(a => `${a.kind} ${"text" in a ? a.text : a.name}`), ["pause-campaign C1", "pause-adgroup Dead", "pause-keyword dud"]);
});

test("decide cuts bids by cost per paying user when the app has a paid rate, else by cost per install", () => {
  const kw = (id: number, spend: number, installs: number) => ({ id, adGroupId: 1, text: `k${id}`, status: "ACTIVE", bid: 2, m: m(spend, installs) });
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
    keywords: [{ id: 9, adGroupId: 1, text: "voice notes", status: "ACTIVE", bid: 1, m: m(10, 6) }],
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
    { meta: { campaignId: 1, adamId: Number(VOX) }, m: m(40, 20) },
    { meta: { campaignId: 2, adamId: Number(HEALTH) }, m: m(80, 10) },
  ]);
  api.reports.set("adgroups:1", [{ meta: { adGroupId: 11, adGroupName: "Brand", adGroupStatus: "ENABLED" }, m: m(40, 20) }]);
  api.reports.set("keywords:1", [
    { meta: { keywordId: 111, keyword: "vox", keywordStatus: "ACTIVE", adGroupId: 11, bidAmount: { amount: "1.00", currency: "USD" } }, m: m(15, 20) },
    { meta: { keywordId: 112, keyword: "dictation", keywordStatus: "ACTIVE", adGroupId: 11, bidAmount: { amount: "1.00", currency: "USD" } }, m: m(25, 0) },
  ]);
  api.reports.set("searchterms:1", [{ meta: { searchTermText: "free dictation", adGroupId: 11 }, m: m(6, 0) }]);
  api.reports.set("adgroups:2", [{ meta: { adGroupId: 21, adGroupName: "Generic", adGroupStatus: "ENABLED" }, m: m(80, 10, 100) }]);
  api.reports.set("keywords:2", []);
}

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
    'keywords 1/11 [{"id":112,"status":"PAUSED"}]',
    "negative 1/11 free dictation",
    'campaign 2 {"dailyBudgetAmount":{"amount":"6.40","currency":"USD"}}',
    'campaign 1 {"dailyBudgetAmount":{"amount":"6.60","currency":"USD"}}',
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
  // Sales for Vox.md over the report week (Nov 25 to Dec 1): 100 first downloads, 4 new subscriptions, 1 lifetime.
  for (let d = 25; d <= 31; d++) {
    const day = d <= 30 ? `2026-11-${d}` : "2026-12-01";
    const r = blankRecord();
    r.downloads = d === 25 ? 40 : 10;
    if (d === 26) { r.subscriptions = 5; r.renewals = 1; r.lifetime = 1; }
    store.setCursor(`sales:${VOX}:day:${day}`, JSON.stringify(r));
  }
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

test("the API signs in with an ES256 client secret and sends the org context", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const keyPath = path.join(mkdtempSync(path.join(tmpdir(), "apple-ads-test-")), "key.pem");
  writeFileSync(keyPath, privateKey.export({ type: "sec1", format: "pem" }));
  const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  const reply = (status: number, value: unknown) => ({ ok: status < 300, status, text: async () => JSON.stringify(value), arrayBuffer: async () => new ArrayBuffer(0) });
  const fetchFn: Fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body });
    if (url === "https://appleid.apple.com/auth/oauth2/token") return reply(200, { access_token: "tok", expires_in: 3600 });
    if (url.includes("/campaigns?")) {
      const offset = Number(new URL(url).searchParams.get("offset"));
      return reply(200, { data: offset === 0 ? [{ id: 1, adamId: 1, status: "ENABLED", dailyBudgetAmount: { amount: "1", currency: "USD" } }] : [{ id: 2, adamId: 2, status: "PAUSED" }], pagination: { totalResults: 1001 } });
    }
    if (url.endsWith("/campaigns/5")) return reply(400, { error: { errors: [{ message: "budget too low", field: "dailyBudgetAmount" }] } });
    return reply(404, {});
  };
  const api = new AppleAdsApi({ clientId: "SEARCHADS.client", teamId: "SEARCHADS.team", keyId: "kid1", orgId: "123", keyPath }, fetchFn, () => Date.parse("2026-12-02T00:00:00Z"));
  const campaigns = await api.campaigns();
  assert.deepEqual(campaigns.map(c => c.id), [1, 2]);
  // One sign-in for both pages.
  assert.equal(calls.filter(c => c.url.includes("oauth2")).length, 1);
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
  assert.equal(calls[1].headers.authorization, "Bearer tok");
  assert.equal(calls[1].headers["x-ap-context"], "orgId=123");
  await assert.rejects(api.updateCampaign(5, { status: "PAUSED" }), /budget too low \(dailyBudgetAmount\)/);
  assert.deepEqual(JSON.parse(calls.at(-1)!.body!), { campaign: { status: "PAUSED" } });
});
