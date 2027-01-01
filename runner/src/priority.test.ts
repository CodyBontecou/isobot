import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { OriginCache, type CachedIssue } from "./origin.js";
import { Pipeline } from "./pipeline.js";
import { AGING_MS, Priorities, startOrder, startRank } from "./priority.js";
import type { Severity } from "./severity.js";
import { Store, type Job } from "./store.js";
import { testConfig } from "./testing.js";

const NOW = new Date("2026-12-04T12:00:00Z");
const job = (id: string, fields: { createdAt?: string; revising?: boolean } = {}) => ({ id, createdAt: fields.createdAt ?? "2026-12-04T11:00:00Z", revising: fields.revising ?? false });

test("startRank: revisions first, then severity, unrated as medium, a level up per day waited", () => {
  assert.equal(startRank(job("a", { revising: true }), "low", NOW), -1);
  assert.equal(startRank(job("a", { revising: true }), "critical", NOW), -2, "a critical revision before the others");
  assert.equal(startRank(job("a", { revising: true }), null, NOW), -1);
  assert.equal(startRank(job("a"), "critical", NOW), 0);
  assert.equal(startRank(job("a"), "low", NOW), 3);
  assert.equal(startRank(job("a"), null, NOW), 2, "not rated yet counts as medium");
  const twoDays = new Date(NOW.getTime() - 2 * AGING_MS - 60_000).toISOString();
  assert.equal(startRank(job("a", { createdAt: twoDays }), "low", NOW), 1);
  assert.equal(startRank(job("a", { createdAt: "2026-11-01T00:00:00Z" }), "low", NOW), 0, "never below critical's rank");
});

test("startOrder sorts by rank, then the oldest", () => {
  const sev: Record<string, Severity | null> = { low: "low", high: "high", crit: "critical", none: null, rev: "low", old: "high" };
  const jobs = [
    job("low"), job("high", { createdAt: "2026-12-04T10:00:00Z" }), job("none"), job("crit"),
    job("rev", { revising: true }), job("old", { createdAt: "2026-12-04T09:00:00Z" }),
  ];
  assert.deepEqual(startOrder(jobs, j => sev[j.id], NOW).map(j => j.id), ["rev", "crit", "old", "high", "none", "low"]);
});

test("an urgent fix's revision takes its repository's one cloud build before an older PR's revision", async () => {
  const config = testConfig();
  config.repos["me/app"] = { ...config.defaults, executor: "cloudflare" } as unknown as typeof config.repos[string];
  const store = new Store(":memory:");
  const cloud = {} as unknown as NonNullable<ConstructorParameters<typeof Pipeline>[0]["cloud"]>;
  const severity = (j: Job): Severity => j.number === 2 ? "critical" : "high";
  const pipeline = new Pipeline({ config, env: { home: "/tmp/isobot-test" }, store, cloud, startOrder: (jobs: Job[]) => startOrder(jobs, severity) } as unknown as ConstructorParameters<typeof Pipeline>[0]);
  store.enqueue("me", "app", 1, "An older PR, behind main");
  await new Promise(resolve => setTimeout(resolve, 5));
  store.enqueue("me", "app", 2, "The hotfix, behind main");
  for (const n of [1, 2]) store.update(`me/app#${n}`, { revising: true });
  const started: number[] = [];
  (pipeline as unknown as { build: (job: Job) => Promise<void> }).build = async j => { started.push(j.number); await new Promise(() => {}); };
  pipeline.startQueued();
  assert.deepEqual(started, [2]);
});

test("Priorities rates runnable jobs within its budget, once, and orders by what it knows", async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "prio-")), "queue-origins.json");
  const issues: Record<number, CachedIssue> = {
    1: { title: "Spacing", body: "", labels: [], author: "me", createdAt: "2026-12-01T00:00:00Z" },
    2: { title: "Crash", body: "<!-- isobot:crash:x --> from about 5 users", labels: [], author: "me", createdAt: "2026-12-02T00:00:00Z" },
    3: { title: "Slow one", body: "", labels: [], author: "me", createdAt: "2026-12-03T00:00:00Z" },
  };
  const jobs = [1, 2, 3].map(n => ({ id: `me/app#${n}`, owner: "me", repo: "app", number: n, createdAt: "2026-12-04T11:00:00Z", revising: false }));
  let calls = 0;
  let release: () => void = () => {};
  const slow = new Promise<void>(resolve => { release = resolve; });
  const p = new Priorities(new OriginCache(file), async j => issues[j.number], async (issue) => {
    calls++;
    if (issue.title === "Slow one") { await slow; return { severity: "critical", why: "late" }; }
    return { severity: "low", why: "polish" };
  }, 50);
  await p.prepare(jobs);
  assert.equal(calls, 2, "the crash has a rule; the other two are rated");
  // #2 high by rule, #1 low, #3 still unrated (medium) after the budget.
  assert.deepEqual(p.order(jobs, NOW).map(j => j.number), [2, 3, 1]);
  await p.prepare(jobs);
  assert.equal(calls, 2, "a pass still running isn't started again");
  release();
  await new Promise(resolve => setTimeout(resolve, 20));
  await p.prepare(jobs);
  assert.deepEqual(p.order(jobs, NOW).map(j => j.number), [3, 2, 1], "the late rating counts once it's in");
  assert.equal(calls, 2);
});

test("Pipeline.startQueued starts jobs in the given order", async () => {
  const config = testConfig();
  config.maxConcurrentJobs = 1;
  const store = new Store(":memory:");
  const order = (jobs: Job[]) => [...jobs].sort((a, b) => b.number - a.number);
  const pipeline = new Pipeline({ config, env: { home: "/tmp/isobot-test" }, store, startOrder: order } as unknown as ConstructorParameters<typeof Pipeline>[0]);
  store.enqueue("me", "app", 1, "first");
  store.enqueue("me", "app", 2, "second");
  const started: number[] = [];
  (pipeline as unknown as { build: (job: Job) => Promise<void> }).build = async j => { started.push(j.number); };
  await Promise.all(pipeline.startQueued());
  assert.deepEqual(started, [2], "the highest priority goes first, one slot");
});

test("Pipeline.startQueued takes its limit from slots()", async () => {
  const config = testConfig();
  config.maxConcurrentJobs = 4;
  const store = new Store(":memory:");
  let slots = 0;
  const pipeline = new Pipeline({ config, env: { home: "/tmp/isobot-test" }, store, slots: () => slots } as unknown as ConstructorParameters<typeof Pipeline>[0]);
  for (const n of [1, 2, 3]) store.enqueue("me", "app", n, `job ${n}`);
  const started: number[] = [];
  (pipeline as unknown as { build: (job: Job) => Promise<void> }).build = async j => { started.push(j.number); await new Promise(() => {}); };
  pipeline.startQueued();
  assert.deepEqual(started, [], "no slots: nothing starts");
  slots = 2;
  pipeline.startQueued();
  assert.equal(started.length, 2);
});

test("Pipeline.startQueued: cloud builds don't take the Mac's slots, run one per repository, and stop at maxCloudJobs", async () => {
  const config = testConfig();
  config.maxConcurrentJobs = 4;
  config.maxCloudJobs = 3;
  const site = (n: string) => ({ ...config.defaults, executor: "cloudflare" as const, content: { site: `${n}.example`, executor: "cloudflare" as const } }) as unknown as typeof config.repos[string];
  for (const n of ["a", "b", "c", "d"]) config.repos[`me/${n}`] = site(n);
  const store = new Store(":memory:");
  let slots = 0;
  const cloud = {} as unknown as NonNullable<ConstructorParameters<typeof Pipeline>[0]["cloud"]>;
  const seen: number[] = [];
  const pipeline = new Pipeline({ config, env: { home: "/tmp/isobot-test" }, store, cloud, slots: (local: number) => { seen.push(local); return slots; } } as unknown as ConstructorParameters<typeof Pipeline>[0]);
  store.enqueue("me", "a", 1, "post a1", "content");
  store.enqueue("me", "a", 2, "post a2", "content");
  store.enqueue("me", "b", 3, "post b", "content");
  store.enqueue("me", "c", 4, "fix c");
  store.enqueue("me", "d", 5, "post d", "content");
  store.enqueue("me", "app", 6, "local fix");
  const started: string[] = [];
  (pipeline as unknown as { build: (job: Job) => Promise<void> }).build = async j => { started.push(`${j.repo}#${j.number}`); await new Promise(() => {}); };
  pipeline.startQueued();
  assert.deepEqual(started, ["a#1", "b#3", "c#4"], "the Mac has no slots, yet cloud work starts: one per repository, three in all");
  assert.equal(pipeline.localJobs, 0);
  slots = 1;
  pipeline.startQueued();
  assert.deepEqual(started.slice(3), ["app#6"], "the local job takes the Mac's slot; the cloud cap still holds");
  assert.equal(seen.at(-1), 0, "the governor is told only about local builds");
  assert.equal(pipeline.localJobs, 1);
});

test("Pipeline.startQueued: a cloud fix doesn't wait for the same site's content post, but posts and fixes each go one at a time", async () => {
  const config = testConfig();
  config.maxConcurrentJobs = 0;
  config.repos["me/site"] = { ...config.defaults, executor: "cloudflare", content: { site: "site.example", executor: "cloudflare" } } as unknown as typeof config.repos[string];
  const store = new Store(":memory:");
  const cloud = {} as unknown as NonNullable<ConstructorParameters<typeof Pipeline>[0]["cloud"]>;
  const pipeline = new Pipeline({ config, env: { home: "/tmp/isobot-test" }, store, cloud } as unknown as ConstructorParameters<typeof Pipeline>[0]);
  store.enqueue("me", "site", 1, "post one", "content");
  store.enqueue("me", "site", 2, "post two", "content");
  store.enqueue("me", "site", 3, "fix one");
  store.enqueue("me", "site", 4, "fix two");
  const started: number[] = [];
  (pipeline as unknown as { build: (job: Job) => Promise<void> }).build = async j => { started.push(j.number); await new Promise(() => {}); };
  pipeline.startQueued();
  assert.deepEqual(started, [1, 3], "one post and one fix run side by side");
  pipeline.startQueued();
  assert.deepEqual(started, [1, 3], "the second post and fix wait for their own kind");
});

test("Pipeline.startQueued: a cloud repository without a sandbox builds as local work", async () => {
  const config = testConfig();
  config.maxConcurrentJobs = 1;
  config.repos["me/a"] = { ...config.defaults, executor: "cloudflare" } as unknown as typeof config.repos[string];
  const store = new Store(":memory:");
  const pipeline = new Pipeline({ config, env: { home: "/tmp/isobot-test" }, store } as unknown as ConstructorParameters<typeof Pipeline>[0]);
  store.enqueue("me", "a", 1, "one");
  store.enqueue("me", "app", 2, "two");
  const started: number[] = [];
  (pipeline as unknown as { build: (job: Job) => Promise<void> }).build = async j => { started.push(j.number); await new Promise(() => {}); };
  pipeline.startQueued();
  assert.deepEqual(started, [1], "it takes the one local slot");
});

test("Pipeline.startQueued: parity builds stop at parity.maxBuilds, revisions included, and leave their repository to other work", async () => {
  const config = testConfig();
  config.parity = { maxBuilds: 1 };
  for (const n of ["a", "b", "c"]) config.repos[`me/${n}`] = { ...config.defaults, executor: "cloudflare" } as unknown as typeof config.repos[string];
  const store = new Store(":memory:");
  const cloud = {} as unknown as NonNullable<ConstructorParameters<typeof Pipeline>[0]["cloud"]>;
  const pipeline = new Pipeline({ config, env: { home: "/tmp/isobot-test" }, store, cloud } as unknown as ConstructorParameters<typeof Pipeline>[0]);
  store.enqueue("me", "a", 1, "iOS parity: one");
  store.enqueue("me", "b", 2, "Android parity: two");
  store.enqueue("me", "b", 3, "An ordinary fix");
  store.enqueue("me", "c", 4, "Android parity: a revision");
  store.update("me/c#4", { revising: true });
  const started: number[] = [];
  let finish = () => {};
  (pipeline as unknown as { build: (job: Job) => Promise<void> }).build = async j => {
    started.push(j.number);
    store.update(j.id, { state: "building" });
    await new Promise<void>(resolve => { if (j.number === 1) finish = resolve; });
  };
  const [first] = pipeline.startQueued();
  assert.deepEqual(started, [1, 3], "one parity build; the held one doesn't block its repository's fix");
  pipeline.startQueued();
  assert.deepEqual(started, [1, 3], "still held on the next pass");
  finish();
  await first;
  pipeline.startQueued();
  assert.deepEqual(started, [1, 3, 4], "the next parity job starts once a slot is free");
});
