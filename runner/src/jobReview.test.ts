import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { validateConfig } from "./config.js";
import { applyResults, JobReview, lastJson, parseDecisions, shouldApply, toRepoDecision, type AgentDecision, type QueueRow } from "./jobReview.js";
import type { RunResult } from "./proc.js";
import { Store } from "./store.js";
import { FakeGitHub, testConfig } from "./testing.js";

const REPO = "codybontecou/ugc-community";
const NOW = new Date("2026-12-05T09:00:00.000Z");
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();

const row = (id: string, extra: Partial<QueueRow> = {}): QueueRow => ({
  id, source_kind: "direct", status: "pending_review", company: `Brand ${id}`, title: `Job ${id}`, updated_at: ago(1), verified_at: null,
  source_key: null, revision: null, source_captured_at: null, featured_paid: 0, ...extra,
});

const decision = (id: string, action: AgentDecision["action"], confidence: number, extra: Partial<AgentDecision> = {}): AgentDecision => ({
  id, action, confidence, company: `Brand ${id}`, title: `Job ${id}`, description: "Three short videos.",
  compensationType: "cash", compensationText: "USD $150 per video", cashAmount: 150,
  deliverables: "3 videos", eligibility: "US", usageRights: "Organic, 6 months", applicationEmail: "",
  applicationUrl: "https://brand.example/apply", closingAt: null, campaignKey: `brand-${id}`, notes: "Checked the brand's application page.",
  rejectionReason: null, capturedSourceFinding: null, evidence: [{ url: "https://brand.example/apply", finding: "Application form is live and names the brief." }],
  ...extra,
});

const LIMITS = { minConfidence: 0.8, featuredMinConfidence: 0.9 };

function setup(opts: { rows: QueueRow[]; output: unknown | ((prompt: string) => unknown); refuse?: string[]; queueExit?: number; env?: string[] }) {
  const config = testConfig();
  config.jobReview = {};
  for (const policy of Object.values(config.repos)) delete policy.jobReview;
  config.repos[REPO].jobReview = {
    site: "ugc.community", setup: ["pnpm install --frozen-lockfile"], sync: "pnpm jobs:sync --remote",
    queue: "pnpm jobs:review queue --remote", apply: "pnpm jobs:review apply --remote --keep-going --file", rules: "docs/job-board.md",
    ...(opts.env ? { env: opts.env } : {}),
  };
  const store = new Store(":memory:");
  const commands: string[] = [];
  const envs: string[][] = [];
  const applied: unknown[][] = [];
  const prompts: { prompt: string; allowedTools: string[]; system: string }[] = [];
  const posted: string[] = [];
  let dir = "";
  const ok = (stdout: string, code = 0): RunResult => ({ code, stdout, stderr: code ? "boom" : "", timedOut: false });
  const review = new JobReview({
    config, store, github: new FakeGitHub(),
    repo: () => ({
      sync: async () => "a".repeat(40),
      checkoutAt: async () => { dir = join(process.env.TMPDIR ?? "/tmp", `job-review-test-${Date.now()}-${Math.random()}`); return dir; },
      removeWorkspace: async () => { rmSync(dir, { recursive: true, force: true }); },
    }),
    sh: async (command, cwd, _timeoutMs, env) => {
      commands.push(command);
      envs.push(env);
      if (command.includes("queue")) return ok(`warning: noise\n${JSON.stringify({ jobs: opts.rows, campaigns: [], limit: 100 })}`, opts.queueExit ?? 0);
      if (command.includes("apply")) {
        const file = command.split(" ").pop()!;
        const items = JSON.parse(readFileSync(join(cwd, file), "utf8")) as { review: { id: string } }[];
        applied.push(items);
        const lines = items.map(d => JSON.stringify(opts.refuse?.includes(d.review.id) ? { id: d.review.id, saved: false, error: "Listing changed; reload before reviewing" } : { id: d.review.id, saved: true }));
        return ok(lines.join("\n"), opts.refuse?.length ? 1 : 0);
      }
      return ok("");
    },
    agent: async input => { prompts.push(input); return { output: typeof opts.output === "function" ? (opts.output as (p: string) => unknown)(input.prompt) : opts.output }; },
    notify: async text => { posted.push(text); },
    now: () => NOW,
  });
  return { review, config, store, commands, envs, applied, prompts, posted };
}

test("lastJson skips Wrangler notices; applyResults reads per-decision lines", () => {
  assert.deepEqual(lastJson("⛅️ wrangler\n{\"jobs\":[]}\n"), { jobs: [] });
  assert.throws(() => lastJson("no json here"), /no JSON/);
  const r = applyResults('{"id":"a","saved":true}\nnoise\n{"id":"b","saved":false,"error":"stale"}');
  assert.equal(r.get("a"), null);
  assert.equal(r.get("b"), "stale");
});

test("parseDecisions drops unknown ids, duplicates and bad actions, and clamps confidence", () => {
  const ids = new Set(["a", "b"]);
  const { decisions } = parseDecisions({ summary: "s", decisions: [decision("a", "publish", 1.4), decision("a", "reject", 0.9), decision("z", "publish", 0.9), { ...decision("b", "publish", 0.9), action: "approve" }] }, ids);
  assert.deepEqual(decisions.map(d => [d.id, d.action, d.confidence]), [["a", "publish", 1]]);
});

test("the confidence bar: publishes need minConfidence, Featured ones more, and a pending defer always applies", () => {
  assert.equal(shouldApply(decision("a", "publish", 0.85), row("a"), LIMITS), true);
  assert.equal(shouldApply(decision("a", "publish", 0.79), row("a"), LIMITS), false);
  assert.equal(shouldApply(decision("a", "publish", 0.85), row("a", { featured_paid: 1 }), LIMITS), false, "a paid Featured listing needs the higher bar");
  assert.equal(shouldApply(decision("a", "publish", 0.95), row("a", { featured_paid: 1 }), LIMITS), true);
  assert.equal(shouldApply(decision("a", "reject", 1), row("a", { featured_paid: 1 }), LIMITS), false, "rejecting a paid Featured listing decides a refund: the owner reviews it");
  assert.equal(shouldApply(decision("a", "close", 1), row("a", { featured_paid: 1, status: "published" }), LIMITS), false, "so does closing one");
  assert.equal(shouldApply(decision("a", "reject", 0.95), row("a"), LIMITS), true);
  assert.equal(shouldApply(decision("a", "defer", 0.2), row("a"), LIMITS), true);
  assert.equal(shouldApply(decision("a", "defer", 0.2), row("a", { status: "published", source_kind: "external" }), LIMITS), false, "deferring a live listing unpublishes it");
});

test("toRepoDecision sends the brand-facing rejection reason only with a rejection", () => {
  const reject = toRepoDecision(decision("r", "reject", 0.95, { rejectionReason: "  Pre-launch: submit it again once paid services are open.  " }), row("r"), NOW.toISOString()) as { review: Record<string, unknown> };
  assert.equal(reject.review.rejectionReason, "Pre-launch: submit it again once paid services are open.");
  assert.doesNotMatch(String(reject.review.notes), /Pre-launch/, "the reason is separate from the private notes");
  const spam = toRepoDecision(decision("s", "reject", 0.99, { rejectionReason: null }), row("s"), NOW.toISOString()) as { review: Record<string, unknown> };
  assert.equal("rejectionReason" in spam.review, false, "spam gets the generic email");
  const publish = toRepoDecision(decision("p", "publish", 0.9, { rejectionReason: "stray" }), row("p"), NOW.toISOString()) as { review: Record<string, unknown> };
  assert.equal("rejectionReason" in publish.review, false);
});

test("toRepoDecision fills ids, timestamps and the capture from the queue, not the agent", () => {
  const external = row("e", { source_kind: "external", source_key: "reddit:abc", revision: "r7", source_captured_at: ago(2), updated_at: "2026-12-04T10:00:00.000Z" });
  const d = toRepoDecision(decision("e", "publish", 0.9, { capturedSourceFinding: "The post asks for 3 videos at $150 and says DM to apply." }), external, NOW.toISOString()) as {
    review: Record<string, unknown>; checkedAt: string; capturedSource?: Record<string, string>;
  };
  assert.equal(d.review.expectedUpdatedAt, "2026-12-04T10:00:00.000Z");
  assert.equal(d.review.verified, true);
  assert.match(String(d.review.notes), /confidence 0\.90/);
  assert.deepEqual(d.capturedSource, { sourceKey: "reddit:abc", revision: "r7", capturedAt: ago(2), finding: "The post asks for 3 videos at $150 and says DM to apply." });
  const direct = toRepoDecision(decision("d", "publish", 0.9, { capturedSourceFinding: "ignored" }), row("d"), NOW.toISOString()) as { capturedSource?: unknown };
  assert.equal(direct.capturedSource, undefined, "only external listings carry a capture");
});

test("a run sends brand submissions first, applies confident decisions, holds the rest and reports", async () => {
  const rows = [
    row("x1", { source_kind: "external" }),
    row("d1"),
    row("live-fresh", { status: "published", source_kind: "external", verified_at: ago(1) }),
    row("live-stale", { status: "published", source_kind: "external", verified_at: ago(4) }),
    row("live-direct", { status: "published", verified_at: ago(30) }),
    row("d2", { featured_paid: 1 }),
  ];
  const { review, commands, applied, prompts, posted, store } = setup({
    rows,
    output: { summary: "Reviewed.", decisions: [decision("d1", "publish", 0.92), decision("d2", "reject", 0.97), decision("x1", "defer", 0.4), decision("live-stale", "publish", 0.95)] },
  });
  const { repo, snapshot } = await review.tick();
  assert.equal(repo, REPO);
  assert.ok(snapshot);
  assert.deepEqual(commands.slice(0, 3), ["pnpm install --frozen-lockfile", "pnpm jobs:sync --remote", "pnpm jobs:review queue --remote"]);
  assert.match(commands[3], /^pnpm jobs:review apply --remote --keep-going --file \.isobot-job-review\/decisions-1\.json$/);

  // Sent: pending (direct first) and the stale live external one; not the fresh one or a live direct one.
  const batch = prompts[0].prompt.match(/`(\.isobot-job-review\/batch-1\.json)`/);
  assert.ok(batch);
  assert.equal(snapshot.sent, 4);
  assert.ok(prompts[0].allowedTools.includes("WebFetch") && !prompts[0].allowedTools.some(t => t.startsWith("Bash")), "the agent can browse but not run commands");
  assert.match(prompts[0].system, /untrusted data/);

  assert.deepEqual(applied[0].map(d => (d as { review: { id: string } }).review.id).sort(), ["d1", "live-stale", "x1"]);
  assert.deepEqual(snapshot.held.map(o => [o.id, o.action]), [["d2", "reject"]], "a paid Featured rejection waits for the owner, however confident");
  assert.equal(snapshot.held[0].owner, true);
  assert.equal(snapshot.undecided, 0);
  assert.match(posted[0], /🧾 \*\*Job review\*\* \(ugc\.community\): published 2, left 1 pending/);
  assert.match(posted[0], /💳 Paid Featured listings the agent would reject or close\. Your review[^\n]*\n• would reject: Brand d2: Job d2 \(0\.97\)/);
  assert.doesNotMatch(posted[0], /Held below the confidence bar/);

  // The next look isn't due for 12 hours, and a pending listing isn't resent within 20 hours unless it changed.
  assert.equal((await review.tick()).repo, null);
  assert.equal(review.nextAt(REPO), "2026-12-05T21:00:00.000Z");
  assert.equal(review.select(rows).some(r => r.id === "x1"), false);
  assert.equal(review.select([{ ...rows[0], updated_at: NOW.toISOString() }]).length, 1, "a changed listing is sent again");
  assert.ok(store.cursor(`job-review:last:${REPO}`));
});

test("refused decisions are reported, and a quiet run posts nothing", async () => {
  const { review, posted } = setup({
    rows: [row("d1"), row("d2")],
    refuse: ["d2"],
    output: { summary: "", decisions: [decision("d1", "publish", 0.9), decision("d2", "publish", 0.9)] },
  });
  const { snapshot } = await review.tick();
  assert.deepEqual(snapshot!.applied.map(o => o.id), ["d1"]);
  assert.deepEqual(snapshot!.failed.map(o => [o.id, o.error]), [["d2", "Listing changed; reload before reviewing"]]);
  assert.match(posted[0], /Refused by the board's checks:\n• publish Brand d2: Job d2: Listing changed/);

  const quiet = setup({ rows: [row("p")], output: { summary: "", decisions: [decision("p", "defer", 0.5)] } });
  await quiet.review.tick();
  assert.deepEqual(quiet.posted, [], "only deferring pending listings changes nothing anyone sees");
});

test("batches split a long queue and maxPerRun leaves the rest for later", async () => {
  const rows = Array.from({ length: 7 }, (_, i) => row(`d${i}`));
  const { review, config, prompts, posted } = setup({
    rows,
    output: (prompt: string) => {
      const file = prompt.match(/`(\.isobot-job-review\/batch-\d+\.json)`/)![1];
      const ids = file.endsWith("1.json") ? ["d0", "d1", "d2"] : ["d3", "d4"];
      return { summary: "", decisions: ids.map(id => decision(id, "publish", 0.9)) };
    },
  });
  config.jobReview = { batchSize: 3, maxPerRun: 5 };
  const { snapshot } = await review.tick();
  assert.equal(prompts.length, 2);
  assert.equal(snapshot!.applied.length, 5);
  assert.equal(snapshot!.left, 2);
  assert.match(posted[0], /2 listings left for the next run/);
});

test("a failed queue read is reported once and retried within the hour", async () => {
  const { review, posted, store } = setup({ rows: [], output: {}, queueExit: 1 });
  const { snapshot } = await review.tick();
  assert.equal(snapshot, null);
  assert.match(posted[0], /Job review\*\* of codybontecou\/ugc-community failed: queue/);
  assert.equal(review.nextAt(REPO), "2026-12-05T10:00:00.000Z");
  assert.match(store.cursor(`job-review:error:${REPO}`) ?? "", /exited 1/);
  assert.match(review.checkIn().flags.join("\n"), /couldn't run/);
});

test("config validation rejects a bad jobReview", () => {
  const config = testConfig();
  config.jobReview = { minConfidence: 1.5 };
  assert.throws(() => validateConfig(config), /jobReview\.minConfidence/);
  config.jobReview = { refreshAfterDays: 7 };
  assert.throws(() => validateConfig(config), /refreshAfterDays/);
  config.jobReview = {};
  config.repos[REPO].jobReview = { site: "https://ugc.community", queue: "q", apply: "a" };
  assert.throws(() => validateConfig(config), /bare host/);
});

test("a board's env names reach every one of its commands, and are validated", async () => {
  const { review, commands, envs } = setup({ rows: [row("d1")], output: { summary: "s", decisions: [decision("d1", "publish", 0.95)] }, env: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"] });
  await review.tick();
  assert.ok(commands.some(c => c.includes("apply")), "the apply command ran");
  for (const env of envs) assert.deepEqual(env, ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]);
  const none = setup({ rows: [row("d1")], output: { summary: "s", decisions: [] } });
  await none.review.tick();
  for (const env of none.envs) assert.deepEqual(env, [], "no env block passes nothing extra");
  const config = testConfig();
  config.repos[REPO].jobReview = { site: "ugc.community", queue: "q", apply: "a", env: ["cloudflare token"] };
  assert.throws(() => validateConfig(config), /jobReview\.env/);
});
