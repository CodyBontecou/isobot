import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { issueOrigin, OriginCache, type OriginIssue } from "./origin.js";

const issue = (fields: Partial<OriginIssue>): OriginIssue => ({ title: "Something", body: "", labels: [], author: "owner", ...fields });

test("issueOrigin reads isobot's markers, labels and titles, then the author", () => {
  const cases: [Partial<OriginIssue>, string][] = [
    [{ body: "spec\n<!-- isobot:triage:discord:123 -->" }, "discord"],
    [{ body: "**Source:** https://github.com/x/y/issues/1\n<!-- isobot:triage:github:x -->" }, "github"],
    [{ body: "<!-- isobot:triage:appstore:9 -->" }, "app store"],
    [{ body: "<!-- isobot:crash:abc -->" }, "crash"],
    [{ body: "<!-- isobot:security:dep:bde4d2d67f4918a6:1c8f -->" }, "security"],
    [{ body: "<sub>Researched by isobot's content train for x.</sub>" }, "content"],
    [{ labels: ["from-vox"] }, "vox"],
    [{ labels: ["from-discord-dm"] }, "discord dm"],
    [{ title: "Pre-existing problems noticed while reviewing #23" }, "isobot"],
    [{ body: "<!-- isobot:site-audit:7dd3e5e561f8c8a2 -->" }, "site audit"],
    [{ body: "<!-- isobot:failure-review:lesson:7dd3e5e561f8 -->" }, "failure review"],
    [{ body: "<!-- isobot:scrawl 55cb5f1b -->\nScrawl capture" }, "scrawl"],
    [{ body: "<!-- isobot:tree t/n base=main -->" }, "tree"],
    [{ title: "SEO: noindex sample data files (Search Console duplicate canonical)" }, "seo"],
    [{ title: "Update hardcoded lifetime prices to $49.99 / $99.99 (2026-11-30)" }, "pricing"],
    [{ author: "RazorII" }, "@RazorII"],
    [{ author: "dependabot[bot]" }, "github"],
    [{ author: "Owner" }, "github"],
  ];
  for (const [fields, want] of cases) assert.equal(issueOrigin(issue(fields), "owner"), want, JSON.stringify(fields));
});

test("OriginCache looks each job up once, keeps it on disk and retries failures", async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "origins-")), "queue-origins.json");
  const jobs = [1, 2, 3].map(n => ({ id: `me/app#${n}`, owner: "me", repo: "app", number: n }));
  let calls = 0;
  const lookup = async (job: { number: number }) => {
    calls++;
    if (job.number === 3) throw new Error("rate limited");
    return issue({ body: job.number === 1 ? "<!-- isobot:crash:x -->" : "" , author: "me" });
  };
  const cache = new OriginCache(file);
  await cache.fill(jobs, lookup);
  cache.save();
  assert.equal(calls, 3);
  assert.equal(cache.get("me/app#1"), "crash");
  assert.equal(cache.get("me/app#2"), "github");
  assert.equal(cache.get("me/app#3"), null);

  const again = new OriginCache(file);
  calls = 0;
  await again.fill(jobs, lookup);
  assert.equal(calls, 1, "only the failed one is asked again");
  assert.equal(again.get("me/app#1"), "crash");
});
