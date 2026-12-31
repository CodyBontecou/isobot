import { test } from "node:test";
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { appJwt, GitHubAppAuth, type GitHubAuth } from "./githubApp.js";
import { githubAuthFrom } from "./config.js";
import { GitHub, requestOwner, requestRepo } from "./github.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

test("the app's JWT is RS256-signed by its key, issued by the app, and short-lived", () => {
  const now = Date.parse("2026-12-07T12:00:00Z");
  const [head, body, signature] = appJwt("123", PEM, now).split(".");
  assert.ok(createVerify("RSA-SHA256").update(`${head}.${body}`).verify(publicKey, Buffer.from(signature, "base64url")));
  const claims = JSON.parse(Buffer.from(body, "base64url").toString());
  assert.equal(claims.iss, "123");
  assert.equal(claims.iat, now / 1000 - 60);
  assert.ok(claims.exp - now / 1000 <= 600, "GitHub refuses JWTs that live over ten minutes");
});

/** A fake GitHub for the app endpoints: one org and one user installation, counting token mints. */
function fakeApi() {
  const calls: string[] = [];
  let minted = 0;
  let clock = Date.parse("2026-12-07T12:00:00Z");
  /** Which installation covers each repository; `down` makes that lookup fail. */
  const repos: Record<string, number> = { "CodyBontecou/app": 1 };
  const state = { down: false };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input).replace("https://api.github.com", "");
    calls.push(`${init?.method ?? "GET"} ${url}`);
    assert.match(new Headers(init?.headers).get("authorization") ?? "", /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    if (url === "/orgs/isolated-tech/installation") return json({ id: 2 });
    if (url === "/users/CodyBontecou/installation") return json({ id: 1 });
    const repo = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(url)?.[1];
    if (repo && state.down) return json({ message: "Server Error" }, 502);
    if (repo) return repos[repo] ? json({ id: repos[repo] }) : json({ message: "Not Found" }, 404);
    if (url.startsWith("/app/installations?")) return json([{ id: 1, account: { login: "CodyBontecou" } }, { id: 2, account: { login: "isolated-tech" } }]);
    if (/^\/(orgs|users)\//.test(url)) return json({ message: "Not Found" }, 404);
    const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url);
    if (mint && init?.method === "POST") {
      minted++;
      return json({ token: `ghs_${mint[1]}_${minted}`, expires_at: new Date(clock + 60 * 60_000).toISOString().replace(/\.\d+Z$/, "Z") });
    }
    return json({ message: "unexpected" }, 500);
  }) as typeof fetch;
  const app = new GitHubAppAuth({ appId: "123", slug: "isolated-isobot", privateKey: PEM, ownerLogin: "CodyBontecou", fetchImpl, now: () => clock });
  return { app, calls, repos, state, minted: () => minted, advance: (ms: number) => { clock += ms; } };
}

test("an app token is per account (org or user installation), cached, and renewed before it expires", async () => {
  const { app, calls, minted, advance } = fakeApi();
  assert.equal(app.login, "isolated-isobot[bot]");
  assert.equal(await app.token(), "ghs_1_1", "no owner means the owner it acts for");
  assert.equal(await app.token("codybontecou"), "ghs_1_1", "cached, and owners match case-insensitively");
  assert.equal(await app.token("isolated-tech"), "ghs_2_2");
  assert.deepEqual(calls.filter(c => c.includes("installation")).slice(0, 2), ["GET /orgs/CodyBontecou/installation", "GET /users/CodyBontecou/installation"]);
  advance(49 * 60_000);
  assert.equal(await app.token(), "ghs_1_1", "still more than ten minutes left");
  advance(2 * 60_000);
  assert.equal(await app.token(), "ghs_1_3", "renewed ten minutes before expiry");
  assert.equal(minted(), 3);
});

test("a transferred repo gets its new account's token under its old name, without a restart", async () => {
  // GitSync.md (2026-12-28): merges under the old name answered 403 "Resource not accessible by integration".
  const { app, calls, repos, state, advance } = fakeApi();
  assert.match(await app.token("CodyBontecou", "app"), /^ghs_1_/);
  const lookups = () => calls.filter(c => c.startsWith("GET /repos/")).length;
  assert.equal(lookups(), 1);
  await app.token("codybontecou", "app");
  assert.equal(lookups(), 1, "kept for half an hour");
  delete repos["CodyBontecou/app"];
  repos["isolated-tech/app"] = 2;
  advance(31 * 60_000);
  assert.match(await app.token("CodyBontecou", "app"), /^ghs_2_/);
  assert.match(await app.token("CodyBontecou"), /^ghs_1_/, "the old owner's own token is unchanged");
  advance(31 * 60_000);
  state.down = true;
  assert.match(await app.token("CodyBontecou", "app"), /^ghs_2_/, "an outage keeps the last answer");
});

test("a repo no installation covers, or an outage on the first lookup, falls back to the owner's token", async () => {
  const { app, state } = fakeApi();
  assert.match(await app.token("CodyBontecou", "elsewhere"), /^ghs_1_/);
  state.down = true;
  assert.match(await app.token("isolated-tech", "tether"), /^ghs_2_/);
});

test("concurrent requests share one token mint, and an account without the app says to install it", async () => {
  const { app, minted } = fakeApi();
  const tokens = await Promise.all([app.token(), app.token(), app.token()]);
  assert.deepEqual(new Set(tokens), new Set(["ghs_1_1"]));
  assert.equal(minted(), 1);
  await assert.rejects(app.token("someone-else"), /isn't installed on someone-else/);
});

test("config: an app needs ISOBOT_OWNER_LOGIN; without one the token is still required", () => {
  assert.throws(() => githubAuthFrom({ ISOBOT_GITHUB_APP_DIR: "/nowhere" }), /needs ISOBOT_OWNER_LOGIN/);
  assert.throws(() => githubAuthFrom({ ISOBOT_GITHUB_APP_DIR: "/nowhere", ISOBOT_OWNER_LOGIN: "not a login" }), /isn't a GitHub login/);
  assert.throws(() => githubAuthFrom({}), /ISOBOT_GITHUB_TOKEN \(or GITHUB_TOKEN\) is required/);
  assert.equal(githubAuthFrom({ ISOBOT_GITHUB_TOKEN: "t" }).ownerLogin, undefined);
});

test("requestOwner reads the owner from parameters or the URL", () => {
  assert.equal(requestOwner({ owner: "a", url: "/repos/{owner}/{repo}" }), "a");
  assert.equal(requestOwner({ org: "isolated-tech" }), "isolated-tech");
  assert.equal(requestOwner({ url: "https://api.github.com/repos/b/c/pulls" }), "b");
  assert.equal(requestOwner({ url: "/graphql" }), undefined);
  assert.equal(requestRepo({ owner: "a", repo: "r.md", url: "/repos/{owner}/{repo}" }), "r.md");
  assert.equal(requestRepo({ url: "https://api.github.com/repos/b/c.md/pulls" }), "c.md");
  assert.equal(requestRepo({ url: "/repos/{owner}/{repo}" }), undefined);
  assert.equal(requestRepo({ org: "isolated-tech", url: "/orgs/{org}/repos" }), undefined);
});

test("the client sends each account's token, follows pagination to the same account, and knows its bot without GET /user", async () => {
  const auth: GitHubAuth = { token: async (owner, repo) => `tok-${owner ?? "default"}/${repo ?? ""}`, login: "isolated-isobot[bot]", ownerLogin: "CodyBontecou" };
  const seen: { url: string; auth: string | null }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, auth: new Headers(init?.headers).get("authorization") });
    const page2 = "https://api.github.com/repositories/42/issues?labels=x&page=2";
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (!url.includes("page=2")) headers.link = `<${page2}>; rel="next", <${page2}>; rel="last"`;
    return new Response(JSON.stringify([]), { status: 200, headers });
  }) as typeof fetch;
  const gh = new GitHub(auth, async () => {}, fetchImpl);
  await gh.issuesWithLabel("isolated-tech", "tether", "x");
  assert.equal(seen.length, 2, "two pages");
  assert.equal(seen[0].auth, "token tok-isolated-tech/tether");
  assert.match(seen[1].url, /\/repositories\/42\//);
  assert.equal(seen[1].auth, "token tok-isolated-tech/tether", "page 2 names no owner but keeps the first page's account");
  assert.equal(await gh.viewer(), "isolated-isobot[bot]");
  assert.deepEqual(await gh.identities(), ["CodyBontecou", "isolated-isobot[bot]"]);
  assert.ok(!seen.some(s => s.url.endsWith("/user")));
});

test("with a personal token the one account is both owner and runner", async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ login: "CodyBontecou" }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  const gh = new GitHub("t", async () => {}, fetchImpl);
  assert.deepEqual(await gh.identities(), ["CodyBontecou"]);
});
