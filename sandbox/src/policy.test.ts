import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, needsChatgpt, type OutboundContext } from "./policy.js";

const ctx: OutboundContext = { repo: "codybontecou/health-md", claudeToken: "real-claude", githubToken: "real-github" };
const at = (url: string, c = ctx) => decide(new URL(url), c);

test("Anthropic API requests get the real Claude token in place of whatever the Container sent", () => {
  assert.deepEqual(at("https://api.anthropic.com/v1/messages"), { action: "forward", setHeaders: { authorization: "Bearer real-claude" }, deleteHeaders: ["x-api-key"] });
  assert.equal(at("https://api.anthropic.com/v1/messages", { ...ctx, claudeToken: undefined }).action, "deny");
});

test("git reads the job's own repository with the Worker's token, case-insensitively, with or without .git", () => {
  const basic = { authorization: `Basic ${btoa("x-access-token:real-github")}` };
  assert.deepEqual(at("https://github.com/codybontecou/health-md.git/info/refs?service=git-upload-pack"), { action: "forward", setHeaders: basic, deleteHeaders: [] });
  assert.deepEqual(at("https://github.com/CodyBontecou/health-md/git-upload-pack"), { action: "forward", setHeaders: basic, deleteHeaders: [] });
});

test("other repositories are fetched without credentials", () => {
  assert.deepEqual(at("https://github.com/codybontecou/vox.md.git/git-upload-pack"), { action: "forward", setHeaders: {}, deleteHeaders: ["authorization"] });
});

test("pushes are refused, to the job's repository and any other", () => {
  for (const url of [
    "https://github.com/codybontecou/health-md.git/info/refs?service=git-receive-pack",
    "https://github.com/codybontecou/health-md.git/git-receive-pack",
    "https://github.com/someone/else/git-receive-pack",
  ]) assert.equal(at(url).action, "deny", url);
});

test("plain HTTP is refused, and other hosts get no credentials", () => {
  assert.equal(at("http://registry.npmjs.org/astro").action, "deny");
  assert.deepEqual(at("https://registry.npmjs.org/astro"), { action: "forward", setHeaders: {}, deleteHeaders: ["authorization", "proxy-authorization", "cookie"] });
  assert.deepEqual(at("https://api.github.com/user"), { action: "forward", setHeaders: {}, deleteHeaders: ["authorization", "proxy-authorization", "cookie"] });
});

test("OpenAI API requests get the Worker's key for Codex, or are refused without one", () => {
  const withKey = { ...ctx, openaiKey: "real-openai" };
  assert.deepEqual(at("https://api.openai.com/v1/responses", withKey), { action: "forward", setHeaders: { authorization: "Bearer real-openai" }, deleteHeaders: [] });
  assert.equal(at("https://api.openai.com/v1/responses").action, "deny");
});

test("with an Anthropic API key and AI Gateway, Claude's requests go through the gateway with the key", () => {
  const c = { ...ctx, anthropicKey: "real-anthropic", gateway: { url: "https://gateway.ai.cloudflare.com/v1/acct/isobot/", token: "gw" } };
  assert.deepEqual(at("https://api.anthropic.com/v1/messages?beta=true", c), {
    action: "forward", url: "https://gateway.ai.cloudflare.com/v1/acct/isobot/anthropic/v1/messages?beta=true",
    setHeaders: { "x-api-key": "real-anthropic", "cf-aig-authorization": "Bearer gw" }, deleteHeaders: ["authorization"],
  });
  // No gateway: straight to Anthropic with the key.
  assert.deepEqual(at("https://api.anthropic.com/v1/messages", { ...ctx, anthropicKey: "real-anthropic" }), { action: "forward", setHeaders: { "x-api-key": "real-anthropic" }, deleteHeaders: ["authorization"] });
});

test("Codex's OpenAI requests map onto the gateway's /openai base", () => {
  const c = { ...ctx, openaiKey: "real-openai", gateway: { url: "https://gateway.ai.cloudflare.com/v1/acct/isobot" } };
  const decision = at("https://api.openai.com/v1/responses", c);
  assert.equal(decision.action === "forward" && decision.url, "https://gateway.ai.cloudflare.com/v1/acct/isobot/openai/responses");
  assert.deepEqual(decision.action === "forward" && decision.setHeaders, { authorization: "Bearer real-openai" });
});

test("Codex on the ChatGPT plan: its endpoints get the real token, the rest of the account stays closed", () => {
  const c = { ...ctx, chatgpt: { accessToken: "real-access", accountId: "acct-1" } };
  assert.equal(needsChatgpt(new URL("https://chatgpt.com/backend-api/codex/responses")), true);
  assert.equal(needsChatgpt(new URL("https://chatgpt.com/backend-api/conversations")), false);
  assert.deepEqual(at("https://chatgpt.com/backend-api/codex/responses", c), { action: "forward", setHeaders: { authorization: "Bearer real-access", "chatgpt-account-id": "acct-1" }, deleteHeaders: ["cookie"] });
  assert.deepEqual(at("https://chatgpt.com/backend-api/wham/accounts/check", c).action, "forward");
  // Conversations, plugins and the rest of the ChatGPT API: refused, token or not.
  assert.equal(at("https://chatgpt.com/backend-api/conversations", c).action, "deny");
  assert.equal(at("https://chatgpt.com/backend-api/ps/plugins/installed", c).action, "deny");
  // Only the Worker renews the login.
  assert.equal(at("https://auth.openai.com/oauth/token", c).action, "deny");
  // No login stored, or the repository may not use it.
  assert.match(String((at("https://chatgpt.com/backend-api/codex/responses", ctx) as { reason: string }).reason), /no ChatGPT login/);
  const refused = at("https://chatgpt.com/backend-api/codex/responses", { ...ctx, chatgpt: { refused: "x isn't private" } });
  assert.deepEqual(refused, { action: "deny", status: 403, reason: "x isn't private" });
  // chatgpt.com outside the API (e.g. Codex's install script) carries nothing.
  assert.deepEqual(at("https://chatgpt.com/codex/install.sh", c), { action: "forward", setHeaders: {}, deleteHeaders: ["authorization", "proxy-authorization", "cookie"] });
});
