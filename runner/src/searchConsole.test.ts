import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { validateConfig, type RunnerConfig } from "./config.js";
import { formatCheckIn } from "./chatTools.js";
import { GoogleAuth, type Fetch } from "./google.js";
import { SearchConsole } from "./searchConsole.js";
import { Store } from "./store.js";
import { testConfig } from "./testing.js";

const SA = "isobot-aso@example.iam.gserviceaccount.com";
const OWNER = "owner@example.com";
const SITE = "https://timemd.app/";
const SITEMAP = "https://timemd.app/sitemap.xml";
const FILE = "google51d51e96503b10f8.html";
const STALE = "https://timemd.isolated.tech/sitemap.xml";
const DOMAIN = "sc-domain:isolated.tech";

/** A throwaway service account key, so GoogleAuth signs real JWTs against the mocked token endpoint. */
const keyFile = (() => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const file = path.join(mkdtempSync(path.join(tmpdir(), "gsc-test-")), "key.json");
  writeFileSync(file, JSON.stringify({ client_email: SA, private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }));
  return file;
})();

interface Resource { id: string; site: { type: string; identifier: string }; owners: string[] }

/** Google (token, Site Verification, Search Console) and the site itself, behind one fetch; records every write. */
class FakeGoogle {
  resources: Resource[] = [];
  properties: string[] = [DOMAIN];
  sitemaps = new Map<string, string[]>([[DOMAIN, ["https://isolated.tech/sitemap.xml", STALE]]]);
  fileLive = false;
  /** DELETE answers 404 although the list still shows the sitemap (it went in between). */
  deleteGone = false;
  writes: string[] = [];

  fetch: Fetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const body = init.body && init.body.startsWith("{") ? JSON.parse(init.body) as Record<string, unknown> : null;
    const reply = (status: number, value: unknown) => ({
      ok: status < 300, status, text: async () => typeof value === "string" ? value : JSON.stringify(value), arrayBuffer: async () => new ArrayBuffer(0),
    });
    if (url === "https://oauth2.googleapis.com/token") return reply(200, { access_token: "tok", expires_in: 3600 });
    if (url === `${SITE}${FILE}`) return this.fileLive ? reply(200, `google-site-verification: ${FILE}`) : reply(404, "Not found");
    assert.equal(init.headers?.authorization, "Bearer tok");
    if (method !== "GET") this.writes.push(`${method} ${decodeURIComponent(url.replace(/^https:\/\/www\.googleapis\.com\//, ""))}`);
    const v = "https://www.googleapis.com/siteVerification/v1";
    const w = "https://www.googleapis.com/webmasters/v3/sites";
    if (url === `${v}/webResource` && method === "GET") return reply(200, { items: this.resources });
    if (url === `${v}/token` && method === "POST") {
      assert.deepEqual(body, { site: { type: "SITE", identifier: SITE }, verificationMethod: "FILE" });
      return reply(200, { method: "FILE", token: FILE });
    }
    if (url === `${v}/webResource?verificationMethod=FILE` && method === "POST") {
      if (!this.fileLive) return reply(400, { error: { message: "The necessary verification token could not be found on your site." } });
      const r = { id: encodeURIComponent(SITE), site: { type: "SITE", identifier: SITE }, owners: [SA] };
      this.resources.push(r);
      return reply(200, r);
    }
    if (url.startsWith(`${v}/webResource/`) && method === "PUT") {
      const id = decodeURIComponent(url.slice(`${v}/webResource/`.length));
      const r = this.resources.find(x => x.id === id);
      if (!r) return reply(404, { error: { message: "not found" } });
      r.owners = (body as { owners: string[] }).owners;
      return reply(200, r);
    }
    if (url === w && method === "GET") return reply(200, { siteEntry: this.properties.map(siteUrl => ({ siteUrl, permissionLevel: "siteOwner" })) });
    const m = /^https:\/\/www\.googleapis\.com\/webmasters\/v3\/sites\/([^/]+)(?:\/sitemaps(?:\/([^/]+))?)?$/.exec(url);
    if (m) {
      const property = decodeURIComponent(m[1]);
      const feed = m[2] ? decodeURIComponent(m[2]) : null;
      if (!url.includes("/sitemaps") && method === "PUT") { this.properties.push(property); this.sitemaps.set(property, []); return reply(204, ""); }
      if (!this.properties.includes(property)) return reply(403, { error: { message: "User does not have sufficient permission", errors: [{ reason: "forbidden" }] } });
      const list = this.sitemaps.get(property) ?? [];
      if (!feed && method === "GET") return reply(200, list.length ? { sitemap: list.map(path => ({ path })) } : {});
      if (feed && method === "PUT") { list.push(feed); this.sitemaps.set(property, list); return reply(204, ""); }
      if (feed && method === "DELETE") {
        if (this.deleteGone || !list.includes(feed)) return reply(404, { error: { message: "Not found" } });
        this.sitemaps.set(property, list.filter(s => s !== feed));
        return reply(204, "");
      }
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
}

function setup(options: { owner?: string | null; pulls?: number[] } = {}) {
  const config = { ...testConfig() } as RunnerConfig;
  config.searchConsole = {
    sites: [{ repo: "codybontecou/time.md", site: SITE, verify: "FILE", sitemaps: [SITEMAP] }],
    removeSitemaps: [{ property: DOMAIN, sitemap: STALE }],
  };
  validateConfig(config);
  const google = new FakeGoogle();
  const store = new Store(":memory:");
  const comments: { repo: string; number: number; body: string }[] = [];
  const warnings: string[] = [];
  const logs: string[] = [];
  let now = new Date("2026-12-03T12:00:00Z");
  const gsc = new SearchConsole({
    config, store,
    google: new GoogleAuth(keyFile, google.fetch, () => now.getTime()),
    fetch: google.fetch,
    github: {
      mergedPulls: async () => (options.pulls ?? [57]).map((number, i) => ({ number, title: "t", headRef: "h", mergeCommitSha: null, mergedAt: `2026-12-0${i + 1}T00:00:00Z` })),
      comment: async (owner, repo, number, body) => { comments.push({ repo: `${owner}/${repo}`, number, body }); return 1; },
    },
    owner: options.owner === undefined ? OWNER : options.owner,
    warn: m => warnings.push(m), log: m => logs.push(m),
    now: () => now,
  });
  return { gsc, google, store, comments, warnings, logs, later: (hours: number) => { now = new Date(now.getTime() + hours * 3_600_000); } };
}

test("the verification file isn't live yet: the site is skipped, the stale sitemap still goes", async () => {
  const { gsc, google, logs } = setup();
  const result = await gsc.tick();
  assert.deepEqual(result.waiting, [SITE]);
  assert.deepEqual(result.errors, []);
  assert.ok(logs.some(l => l.includes("waiting for verification file")));
  // No verification attempt, no property, no sitemap for the site: only the token request and the removal.
  assert.deepEqual(google.writes, ["POST siteVerification/v1/token", `DELETE webmasters/v3/sites/${DOMAIN}/sitemaps/${STALE}`]);
  assert.equal(google.resources.length, 0);
});

test("first verify: verified, owner added, property added, sitemap submitted, stale sitemap removed; the second run writes nothing", async () => {
  const { gsc, google, comments } = setup({ pulls: [56, 57] });
  google.fileLive = true;
  const result = await gsc.tick();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(google.resources[0].owners, [SA, OWNER]);
  assert.ok(google.properties.includes(SITE));
  assert.deepEqual(google.sitemaps.get(SITE), [SITEMAP]);
  assert.ok(!google.sitemaps.get(DOMAIN)!.includes(STALE));
  assert.deepEqual(result.changes, [
    `verified ${SITE} (file ${FILE})`, `added the owner to ${SITE}`, `added the Search Console property ${SITE}`,
    `submitted the sitemap ${SITEMAP}`, `removed the sitemap ${STALE} from ${DOMAIN}`,
  ]);
  // The site's changes go on the newest merged PR; the removal names no repo, so it goes to the check-in.
  assert.equal(comments.length, 1);
  assert.equal(comments[0].number, 57);
  assert.match(comments[0].body, /verified https:\/\/timemd\.app\//);
  assert.doesNotMatch(comments[0].body, new RegExp(OWNER));
  assert.match(gsc.checkIn().flags.join("\n"), /removed the sitemap https:\/\/timemd\.isolated\.tech\/sitemap\.xml/);

  const writes = google.writes.length;
  // A forced sweep reads the done entries but changes nothing.
  const again = await gsc.tick(true);
  assert.deepEqual(again.changes, []);
  assert.equal(google.writes.length, writes);
});

test("already verified and owned with the sitemap submitted: a no-op", async () => {
  const { gsc, google, comments } = setup();
  google.resources.push({ id: encodeURIComponent(SITE), site: { type: "SITE", identifier: SITE }, owners: [SA, OWNER] });
  google.properties.push(SITE);
  google.sitemaps.set(SITE, [SITEMAP]);
  google.sitemaps.set(DOMAIN, ["https://isolated.tech/sitemap.xml"]);
  const result = await gsc.tick();
  assert.deepEqual(result, { changes: [], waiting: [], errors: [] });
  assert.deepEqual(google.writes, []);
  assert.equal(comments.length, 0);
});

test("a sitemap already submitted isn't submitted again", async () => {
  const { gsc, google } = setup();
  google.resources.push({ id: encodeURIComponent(SITE), site: { type: "SITE", identifier: SITE }, owners: [SA] });
  google.properties.push(SITE);
  google.sitemaps.set(SITE, [SITEMAP]);
  const result = await gsc.tick();
  assert.deepEqual(result.changes, [`added the owner to ${SITE}`, `removed the sitemap ${STALE} from ${DOMAIN}`]);
  assert.ok(!google.writes.some(w => w.startsWith(`PUT webmasters/v3/sites/${SITE}`)));
});

test("a delete that returns 404 counts as done", async () => {
  const { gsc, google, store } = setup();
  google.deleteGone = true;
  const result = await gsc.tick();
  assert.deepEqual(result.errors, []);
  assert.ok(!result.changes.some(c => c.startsWith("removed")));
  assert.ok(store.cursorsWithPrefix("searchConsole:remove:").length === 1);
});

test("without ISOBOT_GSC_OWNER verification still runs, the owner is skipped and a warning is logged", async () => {
  const { gsc, google, warnings } = setup({ owner: null });
  google.fileLive = true;
  const result = await gsc.tick();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(google.resources[0].owners, [SA]);
  assert.ok(!google.writes.some(w => w.startsWith("PUT siteVerification")));
  assert.deepEqual(google.sitemaps.get(SITE), [SITEMAP]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /ISOBOT_GSC_OWNER/);
});

test("a merge retries a waiting site until its file is live; done entries aren't re-checked between sweeps", async () => {
  const { gsc, google, later } = setup();
  await gsc.tick();
  later(1);
  // Between sweeps and without a merge, nothing is read at all.
  google.writes = [];
  assert.deepEqual(await gsc.tick(), { changes: [], waiting: [], errors: [] });
  gsc.merged("codybontecou", "time.md");
  assert.deepEqual((await gsc.tick()).waiting, [SITE]);
  google.fileLive = true;
  later(0.2);
  const result = await gsc.tick();
  assert.equal(result.changes[0], `verified ${SITE} (file ${FILE})`);
  // Done: a later merge doesn't queue it again.
  gsc.merged("codybontecou", "time.md");
  google.writes = [];
  assert.deepEqual(await gsc.tick(), { changes: [], waiting: [], errors: [] });
  assert.deepEqual(google.writes, []);
  assert.match(gsc.status().join("\n"), /timemd\.app\/ \(codybontecou\/time\.md\): done/);
});

test("the daily sweep resubmits a sitemap that disappeared", async () => {
  const { gsc, google, later } = setup();
  google.fileLive = true;
  await gsc.tick();
  google.sitemaps.set(SITE, []);
  later(25);
  const result = await gsc.tick();
  assert.deepEqual(result.changes, [`submitted the sitemap ${SITEMAP}`]);
});

test("Search Console changes without a PR go into the check-in", async () => {
  const { gsc, google } = setup({ pulls: [] });
  google.fileLive = true;
  await gsc.tick();
  const section = gsc.checkIn();
  assert.equal(section.flags.length, 5);
  const text = formatCheckIn({ runner: { paused: false, usageLimitPauseUntil: null, lastCycleError: null }, review: [], ship: [], failed: [], releaseFailed: [], proposals: [] } as never, [], undefined, undefined, undefined, undefined, section)!;
  assert.match(text, /\*\*Search Console\*\*\n🔎 codybontecou\/time\.md: verified/);
});

test("config validation", () => {
  const bad = (sc: unknown) => {
    const config = { ...testConfig(), searchConsole: sc } as RunnerConfig;
    assert.throws(() => validateConfig(config));
  };
  bad({ sites: [{ repo: "time.md", site: SITE }] });
  bad({ sites: [{ repo: "codybontecou/time.md", site: "https://timemd.app" }] });
  bad({ sites: [{ repo: "codybontecou/time.md", site: SITE, verify: "DNS_TXT" }] });
  bad({ sites: [{ repo: "codybontecou/time.md", site: DOMAIN, verify: "FILE" }] });
  bad({ sites: [{ repo: "codybontecou/time.md", site: SITE, sitemaps: ["https://other.app/sitemap.xml"] }] });
  bad({ removeSitemaps: [{ property: "isolated.tech", sitemap: STALE }] });
  // The shipped config is valid (testConfig loads it).
  assert.ok(testConfig().searchConsole?.sites?.length);
});
