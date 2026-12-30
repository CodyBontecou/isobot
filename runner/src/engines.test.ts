import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentRun, Builder } from "./builder.js";
import { engineChoice, validateConfig } from "./config.js";
import { EngineLimits, RoutedBuilder, type EngineName } from "./engines.js";
import { UsageLimitError } from "./errors.js";
import { testConfig } from "./testing.js";

/** A builder that says which engine ran, or fails the way it's told to. */
function fake(name: EngineName, calls: string[], fail?: () => Error): Builder {
  const run = async (what: string): Promise<AgentRun> => {
    calls.push(`${name} ${what}`);
    if (fail) throw fail();
    return { ok: true, sessionId: `${name}-session`, summary: name };
  };
  return {
    implement: () => run("implement"),
    revise: () => run("revise"),
    review: async () => { await run("review"); return { verdict: "approve", confidence: 1, risk: "low", summary: name, concerns: [], blockers: [], nits: [], preExisting: [] }; },
    verify: async () => { await run("verify"); return []; },
    judgeFollowUps: async () => { await run("judgeFollowUps"); return []; },
    triage: async () => { await run("triage"); return { decisions: [] } as never; },
  };
}

const input = { cwd: "/w", task: "t" };
const review = { cwd: "/w", task: "t", diff: "d", checks: "c" };

test("builds and reviews go to their own engines", async () => {
  const calls: string[] = [];
  const builder = new RoutedBuilder({ builders: { claude: fake("claude", calls), codex: fake("codex", calls) }, choice: { build: "codex", review: "claude" }, limits: new EngineLimits() });
  await builder.implement(input);
  await builder.review(review);
  await builder.verify({ ...review, concerns: ["x"] });
  assert.ok((builder as Builder).judgeFollowUps, "the pipeline skips judging when the builder has no judgeFollowUps");
  await builder.judgeFollowUps({ cwd: "/w", task: "t", items: ["x"] });
  assert.deepEqual(calls, ["codex implement", "claude review", "claude verify", "claude judgeFollowUps"]);
});

test("an engine that isn't set up, or is refused for the repository, hands over and says why", async () => {
  const calls: string[] = [];
  const notes: string[] = [];
  const missing = new RoutedBuilder({ builders: { claude: fake("claude", calls) }, choice: { build: "codex", review: "codex" }, limits: new EngineLimits(), onNote: n => notes.push(n) });
  await missing.implement(input);
  const gated = new RoutedBuilder({
    builders: { claude: fake("claude", calls), codex: fake("codex", calls) }, choice: { build: "codex", review: "codex" }, limits: new EngineLimits(),
    gate: async engine => engine === "codex" ? "private repositories only" : null, onNote: n => notes.push(n),
  });
  await gated.implement(input);
  assert.deepEqual(calls, ["claude implement", "claude implement"]);
  assert.deepEqual(notes, ["build on claude (codex isn't set up)", "build on claude (codex: private repositories only)"]);
});

test("a usage limit moves the work to the other engine and keeps it there until the limit resets", async () => {
  let now = 1_000_000;
  const limits = new EngineLimits(() => now);
  const calls: string[] = [];
  const builders = { claude: fake("claude", calls, () => new UsageLimitError("Claude usage limit", 60_000)), codex: fake("codex", calls) };
  const job = () => new RoutedBuilder({ builders, choice: { build: "claude", review: "claude" }, limits });
  const first = await job().implement(input);
  assert.equal(first.summary, "codex");
  // Another job, while Claude is still limited: straight to Codex.
  await job().review(review);
  assert.deepEqual(calls, ["claude implement", "codex implement", "codex review"]);
  // Once the limit resets, Claude gets its work back.
  now += 2 * 60_000;
  const claudeAgain: string[] = [];
  const recovered = new RoutedBuilder({ builders: { claude: fake("claude", claudeAgain), codex: fake("codex", claudeAgain) }, choice: { build: "claude", review: "claude" }, limits });
  await recovered.implement(input);
  assert.deepEqual(claudeAgain, ["claude implement"]);
});

test("when every engine is over its limit, the pipeline gets a usage limit (and pauses builds)", async () => {
  const limits = new EngineLimits();
  const calls: string[] = [];
  const limited = () => new UsageLimitError("usage limit", 30 * 60_000);
  const builder = new RoutedBuilder({ builders: { claude: fake("claude", calls, limited), codex: fake("codex", calls, limited) }, choice: { build: "claude", review: "claude" }, limits });
  await assert.rejects(builder.implement(input), UsageLimitError);
  // Both are remembered as limited: the next call doesn't spend another attempt on either.
  await assert.rejects(builder.revise({ ...input, sessionId: null, feedback: "f" }), (error: Error) => error instanceof UsageLimitError && /every coding engine/.test(error.message));
  assert.deepEqual(calls, ["claude implement", "codex implement"]);
});

test("other failures aren't retried on another engine", async () => {
  const calls: string[] = [];
  const builder = new RoutedBuilder({ builders: { claude: fake("claude", calls, () => new Error("compile error")), codex: fake("codex", calls) }, choice: { build: "claude", review: "claude" }, limits: new EngineLimits() });
  await assert.rejects(builder.implement(input), /compile error/);
  assert.deepEqual(calls, ["claude implement"]);
});

test("engine config: repository choice over builder defaults, reviewer defaults to the builder, codex needs its block", () => {
  const config = testConfig();
  assert.deepEqual(engineChoice(config, "a/b"), { build: "claude", review: "claude" });
  config.builder.engine = "codex";
  config.builder.codex = {};
  assert.deepEqual(engineChoice(config, "a/b"), { build: "codex", review: "codex" });
  config.builder.reviewer = "claude";
  config.repos["a/b"] = { ...(config.repos["a/b"] ?? {}), engine: "claude", reviewer: "codex" } as never;
  assert.deepEqual(engineChoice(config, "a/b"), { build: "claude", review: "codex" });
  validateConfig(config);
  const bad = testConfig();
  delete bad.builder.codex;
  bad.builder.reviewer = "codex";
  assert.throws(() => validateConfig(bad), /builder\.codex|codex. block/);
  const unknown = testConfig();
  unknown.builder.engine = "gemini" as EngineName;
  assert.throws(() => validateConfig(unknown), /builder\.engine must be one of claude, codex/);
});
