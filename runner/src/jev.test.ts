import assert from "node:assert/strict";
import { test } from "node:test";
import { DECISION_MODEL, DECISIONS_URL, DecisionError, decide, jevDecider, parseAnswer, topOf } from "./jev.js";

function fakeFetch(status: number, body: unknown, seen: { url?: string; init?: RequestInit }[] = []): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
}

test("decide posts the pinned model, the state and the questions, and reads every answer type", async () => {
  const seen: { url?: string; init?: RequestInit }[] = [];
  const fetcher = fakeFetch(200, {
    id: "dec_1", model: "typesafe/jev-1.13-20260917",
    answers: {
      a: { type: "noul", noul: 0.91 },
      b: { type: "choice", choice: "bug", probabilities: { bug: 0.7, feature: 0.3 }, confidence: 0.55 },
      c: { type: "score", score: 2.3, probabilities: { "0": 0.05, "1": 0.1, "2": 0.4, "3": 0.45 }, confidence: 0.4 },
      d: { type: "refusal" },
      e: { type: "ranking", order: ["x"] },
      f: { type: "noul", noul: "high" },
    },
    usage: { input_tokens: 412, output_tokens: 0, cost: 0.0000173 },
  }, seen);
  const decision = await decide("sk-or-test", { title: "x" }, { a: { type: "noul", instructions: "It is a bug." } }, { fetcher });
  assert.equal(seen[0].url, DECISIONS_URL);
  assert.equal(seen[0].init?.method, "POST");
  assert.deepEqual(seen[0].init?.headers, { Authorization: "Bearer sk-or-test", "Content-Type": "application/json" });
  assert.deepEqual(JSON.parse(String(seen[0].init?.body)), { model: DECISION_MODEL, state: { title: "x" }, questions: { a: { type: "noul", instructions: "It is a bug." } } });
  assert.ok(seen[0].init?.signal, "every request has a timeout");
  assert.equal(decision.model, "typesafe/jev-1.13-20260917");
  assert.deepEqual(decision.answers.a, { type: "noul", noul: 0.91 });
  assert.deepEqual(decision.answers.b, { type: "choice", choice: "bug", probabilities: { bug: 0.7, feature: 0.3 }, confidence: 0.55 });
  assert.equal(decision.answers.c.type, "score");
  assert.deepEqual(decision.answers.d, { type: "refusal" });
  assert.deepEqual(decision.answers.e, { type: "unknown" }, "an answer type the client doesn't know doesn't fail the rest");
  assert.deepEqual(decision.answers.f, { type: "unknown" }, "nor does a malformed one");
  assert.equal(decision.cost, 0.0000173);
  assert.equal(decision.inputTokens, 412);
});

test("decide turns HTTP errors, bad bodies and network failures into DecisionError", async () => {
  await assert.rejects(decide("k", {}, {}, { fetcher: fakeFetch(429, { error: { code: 429, message: "Rate limited" } }) }),
    (error: unknown) => error instanceof DecisionError && error.status === 429 && /429: Rate limited/.test(error.message));
  await assert.rejects(decide("k", {}, {}, { fetcher: fakeFetch(502, "<html>bad gateway</html>") }), /502: <html>bad gateway/);
  await assert.rejects(decide("k", {}, {}, { fetcher: fakeFetch(200, "not json") }), /isn't JSON/);
  await assert.rejects(decide("k", {}, {}, { fetcher: fakeFetch(200, { model: "m" }) }), /no answers/);
  const offline = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
  await assert.rejects(decide("k", {}, {}, { fetcher: offline }), (error: unknown) => error instanceof DecisionError && /fetch failed/.test(error.message));
  // A missing usage block or model isn't an error.
  const bare = await decide("k", {}, {}, { fetcher: fakeFetch(200, { answers: {} }) });
  assert.equal(bare.model, DECISION_MODEL);
  assert.equal(bare.cost, null);
});

test("the request is aborted after the timeout", async () => {
  const hang = ((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  })) as typeof fetch;
  await assert.rejects(decide("k", {}, {}, { fetcher: hang, timeoutMs: 20 }), DecisionError);
});

test("jevDecider is null without a key, so callers skip Jev entirely", () => {
  assert.equal(jevDecider(undefined), null);
  assert.equal(jevDecider("  "), null);
  assert.equal(typeof jevDecider("sk-or-x"), "function");
});

test("parseAnswer and topOf", () => {
  assert.deepEqual(parseAnswer(null), { type: "unknown" });
  assert.deepEqual(parseAnswer({ type: "choice", choice: "a", probabilities: { a: 0.6, b: "x" } }), { type: "choice", choice: "a", probabilities: { a: 0.6 } });
  assert.deepEqual(topOf({ low: 0.2, high: 0.5, medium: 0.3 }), { key: "high", p: 0.5 });
  assert.equal(topOf({}), null);
});
