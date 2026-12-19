import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions, type V4MiniflareOptions } from "miniflare";

const origin = "https://pi.test";
const web = "https://prompt-tree.pages.dev";
const verifier = "p".repeat(43);
const challenge = async (value: string) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))).toString("base64url");
type AppToken = { token: string; tokenId: string; name: string; scopes: string[]; expiresAt: string; user: { id: string; login: string; name: string | null }; server: string };

test("Prompt Tree signs in with GitHub through fixed callbacks and uses account tokens on its own routes", async t => {
  const directory = await mkdtemp(join(tmpdir(), "isobot-tree-auth-"));
  const bundle = join(directory, "worker.mjs");
  const clientChallenge = await challenge(verifier);
  await build({
    entryPoints: [fileURLToPath(new URL("./index.ts", import.meta.url))],
    bundle: true, format: "esm", platform: "browser", conditions: ["workerd"],
    external: ["cloudflare:*", "node:*", "path"], outfile: bundle,
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire('/worker.mjs');" },
  });
  let githubId = 42;
  const options: V4MiniflareOptions = {
    workers: [{
      name: "isobot-tree-auth-test", modules: true, scriptPath: bundle, modulesRoot: directory,
      compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
      bindings: { AUTH_ORIGIN: origin, GITHUB_OAUTH_ALLOWED_IDS: "42", GITHUB_OAUTH_CLIENT_ID: "synthetic-client",
        GITHUB_OAUTH_CLIENT_SECRET: "synthetic-secret", PI_MODEL: "test", TREE_API_TOKEN: "test-app-token",
        PROMPT_API_TOKEN: "test-runner-token", TREE_ALLOWED_ORIGINS: `${web},https://*.prompt-tree.pages.dev` },
      durableObjects: { AccountAuth: { className: "AccountAuth", useSQLite: true }, PromptTree: { className: "PromptTree", useSQLite: true } },
      r2Buckets: { TREE_AUDIO: "isobot-prompt-tree" },
      outboundService: async request => {
        if (request.url === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "synthetic-github-token", token_type: "bearer" });
        if (request.url === "https://api.github.com/user") return Response.json({ id: githubId, login: "owner", name: "Owner" });
        return new Response(null, { status: 500 });
      },
    }],
  };
  const runtime = new Miniflare(convertV4MiniflareOptions(options));
  const local = (path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    runtime.dispatchFetch(`${origin}${path}`, { ...init, redirect: "manual" });
  const login = async (client: string | null) => {
    const response = await local(`/auth/github/login${client ? `?client=${client}&code_challenge=${clientChallenge}` : ""}`);
    assert.equal(response.status, 302);
    const authorize = new URL(response.headers.get("Location")!);
    assert.equal(authorize.searchParams.get("redirect_uri"), `${origin}/auth/github/callback`);
    return { response, state: authorize.searchParams.get("state")! };
  };
  const callback = (state: string, query = "code=synthetic-github-code", cookie = `__Host-isobot_oauth=${state}`) =>
    local(`/auth/github/callback?state=${state}&${query}`, { headers: { Cookie: cookie } });
  const codeFor = async (client: string, callbackBase: string) => {
    const { state } = await login(client);
    const response = await callback(state);
    const location = response.headers.get("Location")!;
    assert.ok(location.startsWith(`${callbackBase}?code=`), location);
    assert.doesNotMatch(response.headers.get("Set-Cookie")!, /__Host-isobot_session=[A-Za-z0-9]/);
    return new URL(location).searchParams.get("code")!;
  };
  const exchange = (code: string, from: string, extra: Record<string, unknown> = {}) => local("/api/auth/native/exchange", {
    method: "POST", headers: { Origin: from, "Content-Type": "application/json" }, body: JSON.stringify({ code, codeVerifier: verifier, ...extra }),
  });
  const tree = (path: string, token: string, init: { method?: string; json?: unknown } = {}) => local(path, {
    method: init.method ?? "GET", headers: { Authorization: `Bearer ${token}`, Origin: web, ...(init.json ? { "Content-Type": "application/json" } : {}) },
    ...(init.json ? { body: JSON.stringify(init.json) } : {}),
  });
  let webToken: AppToken;
  try {
    await t.test("login takes only allowlisted clients, each with a PKCE challenge", async () => {
      for (const query of ["client=prompttree", "client=prompttree-web", `client=evil&code_challenge=${clientChallenge}`,
        `client=prompttree&client=prompttree-web&code_challenge=${clientChallenge}`, `client=https://evil.example&code_challenge=${clientChallenge}`]) {
        const response = await local(`/auth/github/login?${query}`);
        assert.equal(response.status, 400, query);
        assert.equal(response.headers.has("Set-Cookie"), false);
      }
      const { response } = await login("prompttree-web");
      assert.match(response.headers.get("Set-Cookie")!, /__Host-isobot_oauth_client=prompttree-web; Max-Age=1200; Path=\/; Secure; HttpOnly; SameSite=Lax/);
    });

    await t.test("web: the callback lands on the fixed Pages URL and the exchange answers its origin with CORS", async () => {
      const code = await codeFor("prompttree-web", `${web}/auth/callback`);
      const preflight = (from: string) => local("/api/auth/native/exchange", { method: "OPTIONS",
        headers: { Origin: from, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
      const ok = await preflight(web);
      assert.equal(ok.status, 204);
      assert.equal(ok.headers.get("Access-Control-Allow-Origin"), web);
      assert.match(ok.headers.get("Access-Control-Allow-Headers")!, /Content-Type/);
      assert.equal((await preflight("https://evil.example")).status, 403);
      // Another client's origin can't redeem a web code, and trying doesn't burn it.
      assert.equal((await exchange(code, origin)).status, 401);
      assert.equal((await exchange(code, "https://evil.example")).status, 403);
      const before = Date.now();
      const response = await exchange(code, web);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Access-Control-Allow-Origin"), web);
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.equal(response.headers.has("Set-Cookie"), false);
      webToken = await response.json() as AppToken;
      assert.deepEqual(Object.keys(webToken).sort(), ["expiresAt", "name", "scopes", "server", "token", "tokenId", "user"]);
      assert.match(webToken.token, /^isobot_pat_[A-Za-z0-9_-]{43}$/);
      assert.equal(webToken.name, "Prompt Tree (web)");
      assert.deepEqual(webToken.scopes, ["read", "write"]);
      assert.equal(webToken.server, origin);
      assert.deepEqual(webToken.user, { id: "42", login: "owner", name: "Owner" });
      const days90 = 90 * 86_400_000;
      assert.ok(Date.parse(webToken.expiresAt) >= before + days90 && Date.parse(webToken.expiresAt) <= Date.now() + days90);
      const again = await exchange(code, web);
      assert.equal(again.status, 401);
      assert.equal(again.headers.get("Access-Control-Allow-Origin"), web, "errors are readable by the web app too");
    });

    await t.test("native: prompttree lands on its app scheme and gets a token named for the device", async () => {
      const code = await codeFor("prompttree", "prompttree://auth/callback");
      assert.equal((await exchange(code, web)).status, 401, "a web origin can't redeem an app code");
      const response = await exchange(code, origin, { platform: "android" });
      assert.equal(response.status, 200);
      assert.equal(response.headers.has("Access-Control-Allow-Origin"), false);
      const issued = await response.json() as AppToken;
      assert.equal(issued.name, "Prompt Tree (Android)");
      assert.equal((await (await exchange(await codeFor("prompttree", "prompttree://auth/callback"), origin)).json() as AppToken).name, "Prompt Tree (iPhone)");
    });

    await t.test("ios keeps its callback and session exchange, and can't be redeemed from a Prompt Tree origin", async () => {
      const code = await codeFor("ios", "isobot://auth");
      assert.equal((await exchange(code, web)).status, 401);
      const response = await exchange(code, origin);
      assert.equal(response.status, 200);
      assert.deepEqual(Object.keys(await response.json() as object).sort(), ["credential", "csrfToken", "expiresAt", "user"]);
    });

    await t.test("failures go to each client's own fixed callback", async () => {
      const denied = await login("prompttree-web");
      assert.equal((await callback(denied.state, "error=access_denied")).headers.get("Location"), `${web}/auth/callback?error=denied`);
      githubId = 99;
      const blocked = await login("prompttree");
      assert.equal((await callback(blocked.state)).headers.get("Location"), "prompttree://auth/callback?error=not_allowed");
      githubId = 42;
      const lost = "l".repeat(43);
      for (const [marker, location] of [["prompttree-web", `${web}/auth/callback?error=invalid_state`],
        ["prompttree", "prompttree://auth/callback?error=invalid_state"], ["evil", "/console?authError=invalid_state"]]) {
        const response = await callback(lost, "code=x", `__Host-isobot_oauth=${lost}; __Host-isobot_oauth_client=${marker}`);
        assert.equal(response.headers.get("Location"), location, marker);
      }
    });

    await t.test("the token reaches the app's tree routes with CORS, never the runner's queue", async () => {
      const health = await tree("/api/tree/health", webToken.token);
      assert.equal(health.status, 200);
      assert.equal(health.headers.get("Access-Control-Allow-Origin"), web);
      assert.equal((await tree("/api/tree/trees", webToken.token, { method: "POST", json: { name: "Signed in" } })).status, 201);
      assert.equal((await tree("/api/tree/pending", webToken.token)).status, 401);
      assert.equal((await tree("/api/tree/runs/signed-in/x/claim", webToken.token, { method: "POST", json: { runner: "mini" } })).status, 401);
      assert.equal((await tree("/api/tree/health", `isobot_pat_${"x".repeat(43)}`)).status, 401);
      assert.equal((await tree("/api/tree/health", "test-app-token")).status, 200, "the pairing token keeps working");
      assert.equal((await tree("/api/tree/pending", "test-runner-token")).status, 200);
    });

    await t.test("console sessions list and revoke the token; read-only tokens can't write", async () => {
      const { state } = await login(null);
      const cookie = (await callback(state)).headers.get("Set-Cookie")!.match(/__Host-isobot_session=([A-Za-z0-9_-]{43})/)![1];
      const sessionHeaders = { Cookie: `__Host-isobot_session=${cookie}` };
      const csrf = (await (await local("/api/auth/session", { headers: sessionHeaders })).json() as { csrfToken: string }).csrfToken;
      const mutate = { ...sessionHeaders, Origin: origin, "X-CSRF-Token": csrf, "Content-Type": "application/json" };
      const listed = await (await local("/api/auth/tokens", { headers: sessionHeaders })).json() as { tokens: { id: string; name: string; scopes: string[] }[] };
      assert.ok(listed.tokens.some(token => token.id === webToken.tokenId && token.name === "Prompt Tree (web)"));
      const readOnly = await (await local("/api/auth/tokens", { method: "POST", headers: mutate,
        body: JSON.stringify({ name: "Reader", scopes: ["read"], expiresInDays: 30 }) })).json() as { token: string };
      assert.equal((await tree("/api/tree/trees", readOnly.token)).status, 200);
      assert.equal((await tree("/api/tree/trees", readOnly.token, { method: "POST", json: { name: "Nope" } })).status, 401);
      const issued = await (await exchange(await codeFor("prompttree", "prompttree://auth/callback"), origin)).json() as AppToken;
      assert.equal((await tree("/api/tree/health", issued.token)).status, 200);
      assert.equal((await local(`/api/auth/tokens/${issued.tokenId}`, { method: "DELETE", headers: mutate })).status, 200);
      assert.equal((await tree("/api/tree/health", issued.token)).status, 401);
    });

    await t.test("sign-out: a token revokes only itself, cross-origin", async () => {
      const preflight = await local("/api/auth/token", { method: "OPTIONS", headers: { Origin: web, "Access-Control-Request-Method": "DELETE" } });
      assert.equal(preflight.status, 204);
      assert.equal((await local("/api/auth/token", { method: "DELETE" })).status, 401);
      assert.equal((await local("/api/auth/token", { method: "POST", headers: { Authorization: `Bearer ${webToken.token}` } })).status, 405);
      const response = await local("/api/auth/token", { method: "DELETE", headers: { Authorization: `Bearer ${webToken.token}`, Origin: web } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Access-Control-Allow-Origin"), web);
      assert.deepEqual(await response.json(), { id: webToken.tokenId, revoked: true });
      assert.equal((await tree("/api/tree/health", webToken.token)).status, 401);
      assert.equal((await local("/api/auth/token", { method: "DELETE", headers: { Authorization: `Bearer ${webToken.token}` } })).status, 401);
    });
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
