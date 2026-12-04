import assert from "node:assert/strict";
import { test } from "node:test";
import { claims, expiresAtMs, parseLogin, placeholderAuth, planOf } from "./codexAuth.js";

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (body: object) => `${part({ alg: "RS256" })}.${part(body)}.sig`;

test("a Codex auth.json becomes the stored login; API-key logins and broken files are refused", () => {
  const file = { auth_mode: "chatgpt", tokens: { access_token: "a", refresh_token: "r", id_token: "i", account_id: "acct" }, last_refresh: "2026-12-04T00:00:00Z" };
  assert.deepEqual(parseLogin(file), { access_token: "a", refresh_token: "r", id_token: "i", account_id: "acct", last_refresh: "2026-12-04T00:00:00Z" });
  assert.throws(() => parseLogin({ auth_mode: "apikey", OPENAI_API_KEY: "sk-..." }), /not a ChatGPT login/);
  assert.throws(() => parseLogin(null), /not a ChatGPT login/);
});

test("token expiry and plan come from the JWTs", () => {
  assert.equal(expiresAtMs(jwt({ exp: 1_800_000_000 })), 1_800_000_000_000);
  assert.equal(expiresAtMs("not-a-jwt"), 0);
  assert.equal(planOf(jwt({ "https://api.openai.com/auth": { chatgpt_plan_type: "pro" } })), "pro");
});

test("the Container's placeholder: the real account, tokens valid nowhere, never due for renewal", () => {
  const auth = JSON.parse(placeholderAuth("acct-123", "pro"));
  assert.equal(auth.auth_mode, "chatgpt");
  assert.equal(auth.tokens.account_id, "acct-123");
  assert.equal(auth.tokens.refresh_token, "isobot-sandbox-placeholder");
  assert.ok(Date.parse(auth.last_refresh) > Date.parse("2090-01-01"));
  for (const token of [auth.tokens.access_token, auth.tokens.id_token]) {
    const body = claims(token);
    assert.equal(body.iss, "isobot-sandbox-placeholder");
    assert.deepEqual(body["https://api.openai.com/auth"], { chatgpt_account_id: "acct-123", chatgpt_plan_type: "pro" });
    assert.ok(expiresAtMs(token) > Date.parse("2090-01-01"));
    assert.ok(token.endsWith(".placeholder"), "unsigned: no service accepts it");
  }
});
