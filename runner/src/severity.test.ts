import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { OriginCache, type CachedIssue } from "./origin.js";
import { ruleSeverity } from "./severity.js";

const issue = (fields: Partial<CachedIssue>): CachedIssue => ({ title: "Something", body: "", labels: [], author: "me", ...fields });

test("ruleSeverity reads what isobot wrote down, and leaves the rest to the model", () => {
  assert.equal(ruleSeverity(issue({ labels: ["isobot:hotfix"] }), "github"), "critical");
  assert.equal(ruleSeverity(issue({ body: "isobot's security audit found a **medium** issue around `a.ts`." }), "security"), "medium");
  assert.equal(ruleSeverity(issue({ body: "| x | 1 | [GHSA-1](https://osv.dev/vulnerability/GHSA-1) (medium), [GHSA-2](https://osv.dev/vulnerability/GHSA-2) (critical) |" }), "security"), "critical");
  assert.equal(ruleSeverity(issue({ body: "Google Play reports a crash in `x`: 40 reports from about 12 users in the last 30 days." }), "crash"), "high");
  assert.equal(ruleSeverity(issue({ body: "a crash: 900 reports from about 1,250 users in the last 30 days." }), "crash"), "critical");
  assert.equal(ruleSeverity(issue({}), "content"), "low");
  assert.equal(ruleSeverity(issue({}), "github"), null);
  assert.equal(ruleSeverity(issue({}), "scrawl"), null);
});

test("OriginCache keeps open dates and rule severities, and rates the rest once", async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "facts-")), "queue-origins.json");
  const jobs = [1, 2, 3].map(n => ({ id: `me/app#${n}`, owner: "me", repo: "app", number: n }));
  const issues: Record<number, CachedIssue> = {
    1: issue({ body: "<!-- isobot:crash:x --> from about 5 users", createdAt: "2026-11-01T00:00:00Z" }),
    2: issue({ title: "Export is broken", createdAt: "2026-11-02T00:00:00Z" }),
    3: issue({ title: "Tweak spacing", createdAt: "2026-11-03T00:00:00Z" }),
  };
  const lookup = async (job: { number: number }) => issues[job.number];
  const cache = new OriginCache(file);
  await cache.fill(jobs, lookup);
  cache.save();
  assert.deepEqual({ ...cache.facts("me/app#1"), at: "" }, { origin: "crash", openedAt: "2026-11-01T00:00:00Z", severity: "high", severityBy: "rule", severityWhy: undefined, v: 2, at: "" });
  assert.equal(cache.facts("me/app#2")?.severity, undefined);

  const asked: string[] = [];
  const rate = async (i: CachedIssue) => {
    asked.push(i.title);
    if (i.title === "Tweak spacing") throw new Error("overloaded");
    return { severity: "high", why: "core feature broken" };
  };
  assert.equal(await cache.rate(jobs, lookup, rate), 1);
  assert.deepEqual(asked.sort(), ["Export is broken", "Tweak spacing"], "only jobs no rule covers are rated");
  const reloaded = new OriginCache(file);
  assert.equal(reloaded.facts("me/app#2")?.severity, "high");
  assert.equal(reloaded.facts("me/app#2")?.severityBy, "claude");
  assert.equal(reloaded.facts("me/app#2")?.severityWhy, "core feature broken");
  assert.equal(reloaded.facts("me/app#3")?.severity, undefined, "a failed rating is tried again later");

  asked.length = 0;
  await reloaded.rate(jobs, lookup, async () => ({ severity: "bogus", why: "" }));
  assert.deepEqual(asked, [], "rated jobs aren't asked again");
  assert.equal(reloaded.facts("me/app#3")?.severity, undefined, "an answer outside the scale is dropped");
});
