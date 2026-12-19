import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfig } from "./config.js";
import { auditWeek, parseSiteFindings, SiteAudit, siteAuditTask, siteFindingId } from "./siteAudit.js";
import { Store } from "./store.js";
import { FakeGitHub, testConfig } from "./testing.js";

const PRICING = {
  title: "Site still describes 5 free exports and a lifetime unlock", topic: "Pricing Model", wrongSide: "site",
  claim: "5 free export actions, then a one-time lifetime unlock. No subscription.",
  truth: "Weekly or yearly subscriptions with a 7-day trial, or Lifetime (App Store listing, 2026-12-03).",
  pages: ["apps/website/apple-health-to-csv/index.html", "apps/website/about/index.html"],
  evidence: ["https://apps.apple.com/us/app/health-md/id6757763969", "apps/website/docs-src/src/content/docs/paywall.md:10"],
  fix: "Replace the sentence on every page and locale.", confidence: 0.95, legal: false,
};
const TERMS = { ...PRICING, title: "Terms still describe the free allowance", topic: "terms-pricing", pages: ["apps/website/terms-of-service.html"], legal: false };
const UNSURE = { ...PRICING, title: "F-Droid status", topic: "f-droid", wrongSide: "unclear", confidence: 0.8 };
const WEAK = { ...PRICING, title: "Maybe outdated", topic: "maybe", confidence: 0.4 };

function setup(output: unknown, when = new Date(2026, 11, 7, 3, 0)) {
  const config = testConfig();
  config.siteAudit = { autoApprove: true };
  for (const policy of Object.values(config.repos)) delete policy.siteAudit;
  config.repos["codybontecou/health-md"].siteAudit = { site: "healthmd.app", paths: ["apps/website/"], sources: ["apps/apple/HealthMd.storekit"], storeUrls: ["https://apps.apple.com/us/app/health-md/id6757763969"] };
  const store = new Store(":memory:");
  const github = new FakeGitHub();
  const inputs: { prompt: string; allowedTools: string[]; tools: string }[] = [];
  const posted: string[] = [];
  let now = when;
  const audit = new SiteAudit({
    config, store, github,
    repo: () => ({ sync: async () => "c".repeat(40), checkoutAt: async () => "/w/repo", removeWorkspace: async () => undefined }),
    agent: async input => { inputs.push(input); return { output }; },
    notify: async text => { posted.push(text); },
    now: () => now,
  });
  return { audit, config, store, github, inputs, posted, setNow: (d: Date) => { now = d; } };
}

test("auditWeek is the latest audit weekday on or before the date", () => {
  assert.equal(auditWeek(new Date(2026, 11, 7, 3), 1), "2026-12-07"); // a Monday
  assert.equal(auditWeek(new Date(2026, 11, 9, 3), 1), "2026-12-07"); // Wednesday, same week
  assert.equal(auditWeek(new Date(2026, 11, 6, 3), 1), "2026-11-30"); // Sunday belongs to the week before
});

test("parseSiteFindings normalizes topics, flags legal pages and drops findings without evidence", () => {
  const { findings } = parseSiteFindings({ summary: "x", findings: [PRICING, TERMS, { ...PRICING, evidence: [] }, { ...PRICING, wrongSide: "nonsense" }] });
  assert.equal(findings.length, 3);
  assert.equal(findings[0].topic, "pricing-model");
  assert.equal(findings[1].legal, true, "a terms page is legal whatever the agent says");
  assert.equal(findings[2].wrongSide, "unclear");
});

test("a week's audit files issues, approves only plain site fixes, and doesn't refile", async () => {
  const { audit, github, store, inputs, posted, setNow } = setup({ summary: "Pricing copy is stale.", findings: [PRICING, TERMS, UNSURE, WEAK] });
  const { repo, filed } = await audit.tick();
  assert.equal(repo, "codybontecou/health-md");
  assert.equal(filed.length, 3, "the low-confidence finding isn't filed");
  assert.match(inputs[0].prompt, /Site: https:\/\/healthmd\.app\//);
  assert.match(inputs[0].prompt, /HealthMd\.storekit/);
  assert.ok(inputs[0].allowedTools.includes("WebFetch(domain:healthmd.app)"));
  assert.ok(inputs[0].allowedTools.includes("WebFetch(domain:apps.apple.com)"));
  assert.ok(!inputs[0].allowedTools.includes("WebFetch"), "fetching is limited to the site and the stores");

  const issues = [...github.issues.values()];
  const pricing = issues.find(i => i.title.startsWith("Site out of date: Site still describes"))!;
  assert.deepEqual(pricing.labels, ["isobot:ready", "isobot:auto", "site-audit"]);
  assert.match(pricing.body, /\*\*True:\*\* Weekly or yearly/);
  assert.match(pricing.body, /- https:\/\/apps\.apple\.com/);
  assert.match(siteAuditTask(pricing.body)!, /Site consistency fix rules/);
  assert.equal(siteAuditTask("an ordinary issue"), null);
  const terms = issues.find(i => i.title.includes("Terms"))!;
  assert.deepEqual(terms.labels, ["isobot:proposed", "site-audit"], "legal pages wait for the owner");
  assert.match(terms.body, /legal page/);
  const unsure = issues.find(i => i.title.startsWith("Site and app disagree"))!;
  assert.deepEqual(unsure.labels, ["isobot:proposed", "site-audit"]);
  assert.match(posted[0], /Site audit.*healthmd\.app.*opened 3 issues/s);

  // Same week: nothing to do. Next week: the open issues aren't filed again.
  assert.equal((await audit.tick()).repo, null);
  setNow(new Date(2026, 11, 14, 3, 0));
  const again = await audit.tick();
  assert.equal(again.repo, "codybontecou/health-md");
  assert.equal(again.filed.length, 0);
  assert.match(inputs[1].prompt, /Open site-audit issues/);
  assert.match(posted[1], /none new to file/);
  assert.ok(store.cursor(`site-audit:filed:${siteFindingId("codybontecou/health-md", { topic: "pricing-model", wrongSide: "site" })}`));
  assert.match(audit.checkIn().lines[0], /\(12-14\): 4 findings$/);
});

test("the audit waits for its weekday and hours, catches up after a missed day, and reports failures", async () => {
  const { audit, store, setNow } = setup({ summary: "", findings: [] }, new Date(2026, 11, 6, 3, 0));
  // Sunday 03:00: last week's audit is due (it never ran), so it runs; then nothing until Monday.
  assert.equal((await audit.tick()).repo, "codybontecou/health-md");
  setNow(new Date(2026, 11, 6, 4, 0));
  assert.equal((await audit.tick()).repo, null);
  setNow(new Date(2026, 11, 7, 14, 0));
  assert.equal((await audit.tick()).repo, null, "outside the hours");
  setNow(new Date(2026, 11, 8, 3, 0));
  assert.equal((await audit.tick()).repo, "codybontecou/health-md", "a missed Monday catches up on Tuesday");

  const broken = new SiteAudit({
    ...(audit as unknown as { deps: ConstructorParameters<typeof SiteAudit>[0] }).deps,
    agent: async () => { throw new Error("no structured output"); },
  });
  await broken.tick(true);
  assert.ok(store.cursor("site-audit:error:codybontecou/health-md"));
  assert.ok(broken.checkIn().flags.some(f => /couldn't run/.test(f)));
});

test("off without the runner-wide block or any repository's siteAudit", async () => {
  const { audit, config } = setup({ summary: "", findings: [] });
  delete config.siteAudit;
  assert.equal(audit.enabled(), false);
  config.siteAudit = {};
  delete config.repos["codybontecou/health-md"].siteAudit;
  assert.equal(audit.enabled(), false);
});

test("validateConfig checks the siteAudit blocks", () => {
  const config = testConfig();
  config.siteAudit = { weekday: 7 };
  assert.throws(() => validateConfig(config), /siteAudit.weekday/);
  config.siteAudit = { repos: ["codybontecou/time.md"] };
  delete config.repos["codybontecou/time.md"].siteAudit;
  assert.throws(() => validateConfig(config), /siteAudit.repos/);
  config.siteAudit = {};
  config.repos["codybontecou/time.md"].siteAudit = { site: "https://time.md", paths: ["site/"] };
  assert.throws(() => validateConfig(config), /bare host/);
});
