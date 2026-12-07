import assert from "node:assert/strict";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { test } from "node:test";
import { appCredentials, GitHubAppAuth, REFRESH_MARGIN_MS, requestOwner } from "./githubApp.js";
import { GitHub, isSelf, selfLogins } from "./github.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

/** A fake GitHub for the App's own endpoints: installations per account, tokens that expire an hour after issue. */
function fakeApi(clock: { t: number }, accounts: Record<string, { id: number; kind: "users" | "orgs" }> = { owner: { id: 11, kind: "users" }, team: { id: 22, kind: "orgs" } }) {
  const calls: string[] = [];
  let issued = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);
    assert.match(new Headers(init?.headers).get("authorization") ?? "", /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const install = /^\/(users|orgs)\/([^/]+)\/installation$/.exec(url.pathname);
    if (install) {
      const account = accounts[install[2].toLowerCase()];
      return account && account.kind === install[1] ? json(200, { id: account.id }) : json(404, { message: "Not Found" });
    }
    const token = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
    if (token && method === "POST") return json(201, { token: `ghs_${token[1]}_${++issued}`, expires_at: new Date(clock.t + 3_600_000).toISOString() });
    if (url.pathname === "/app") return json(200, { slug: "isobot-test" });
    return json(404, { message: "Not Found" });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

test("the App's JWT is RS256, signed by its key, issued by the App and valid under 10 minutes", () => {
  const clock = { t: Date.parse("2026-12-07T12:00:00Z") };
  const auth = new GitHubAppAuth({ appId: "123", privateKey: PEM }, fakeApi(clock).fetchImpl, () => clock.t);
  const [header, payload, signature] = auth.jwt().split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), { alg: "RS256", typ: "JWT" });
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  assert.equal(claims.iss, "123");
  assert.ok(claims.exp - claims.iat <= 600);
  assert.ok(createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(publicKey, Buffer.from(signature, "base64url")));
});

test("installation tokens: one per account (user or organization), cached, shared by concurrent callers and renewed before expiry", async () => {
  const clock = { t: Date.parse("2026-12-07T12:00:00Z") };
  const api = fakeApi(clock);
  const auth = new GitHubAppAuth({ appId: "123", privateKey: PEM }, api.fetchImpl, () => clock.t);
  const [a, b] = await Promise.all([auth.token("owner"), auth.token("Owner")]);
  assert.equal(a, "ghs_11_1");
  assert.equal(b, a);
  assert.equal(await auth.token("team"), "ghs_22_2");
  assert.deepEqual(api.calls, ["GET /users/owner/installation", "POST /app/installations/11/access_tokens", "GET /users/team/installation", "GET /orgs/team/installation", "POST /app/installations/22/access_tokens"]);
  // Still good: cached. Within the margin of expiry: renewed.
  clock.t += 3_600_000 - REFRESH_MARGIN_MS - 1000;
  assert.equal(await auth.token("owner"), "ghs_11_1");
  clock.t += 2000;
  assert.equal(await auth.token("owner"), "ghs_11_3");
  await assert.rejects(auth.token("stranger"), /isn't installed on stranger/);
  assert.equal(await auth.botLogin(), "isobot-test[bot]");
});

test("configured installation ids skip the lookup", async () => {
  const clock = { t: Date.parse("2026-12-07T12:00:00Z") };
  const api = fakeApi(clock);
  const auth = new GitHubAppAuth({ appId: "123", privateKey: PEM, installations: { Owner: 11 } }, api.fetchImpl, () => clock.t);
  await auth.token("owner");
  assert.deepEqual(api.calls, ["POST /app/installations/11/access_tokens"]);
});

test("requestOwner finds the account a REST or GraphQL request is about", () => {
  assert.equal(requestOwner({ url: "/repos/{owner}/{repo}/issues", owner: "team", repo: "x" }), "team");
  assert.equal(requestOwner({ url: "/graphql", variables: { owner: "owner", name: "x" } }), "owner");
  assert.equal(requestOwner({ url: "https://api.github.com/repos/owner/x/pulls/1" }), "owner");
  assert.equal(requestOwner({ url: "/user" }), null);
});

test("App credentials come from the environment, inline or from a file, and a half-configured App is an error", () => {
  const read = (file: string) => { assert.equal(file, "/keys/app.pem"); return PEM; };
  assert.equal(appCredentials({}, read), null);
  assert.deepEqual(appCredentials({ ISOBOT_GITHUB_APP_ID: "42", ISOBOT_GITHUB_APP_PRIVATE_KEY_FILE: "/keys/app.pem" }, read), { appId: "42", privateKey: PEM });
  const inline = appCredentials({ ISOBOT_GITHUB_APP_ID: "42", ISOBOT_GITHUB_APP_PRIVATE_KEY: PEM.trim().replace(/\n/g, "\\n"), ISOBOT_GITHUB_APP_INSTALLATIONS: "owner=11, team=22" }, read)!;
  assert.equal(inline.privateKey, PEM.trim());
  assert.deepEqual(inline.installations, { owner: 11, team: 22 });
  assert.throws(() => appCredentials({ ISOBOT_GITHUB_APP_ID: "42" }, read), /exactly one of/);
  assert.throws(() => appCredentials({ ISOBOT_GITHUB_APP_PRIVATE_KEY_FILE: "/keys/app.pem" }, read), /ISOBOT_GITHUB_APP_ID/);
  assert.throws(() => appCredentials({ ISOBOT_GITHUB_APP_ID: "42", ISOBOT_GITHUB_APP_PRIVATE_KEY: "nope" }, read), /PEM private key/);
  assert.throws(() => appCredentials({ ISOBOT_GITHUB_APP_ID: "42", ISOBOT_GITHUB_APP_PRIVATE_KEY_FILE: "/keys/app.pem", ISOBOT_GITHUB_APP_INSTALLATIONS: "owner" }, read), /owner=123/);
});

test("as an App, each request carries its account's installation token, and the owner comes from ownerLogin", async () => {
  const clock = { t: Date.now() };
  const api = fakeApi(clock);
  const seen: { path: string; authorization: string | null }[] = [];
  const octokitFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push({ path: url.pathname, authorization: new Headers(init?.headers).get("authorization") });
    return new Response(JSON.stringify({ default_branch: "main", private: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const auth = new GitHubAppAuth({ appId: "123", privateKey: PEM }, api.fetchImpl, () => clock.t);
  assert.throws(() => new GitHub(auth, async () => {}, octokitFetch), /needs ownerLogin/);
  const github = new GitHub(auth, async () => {}, octokitFetch, { ownerLogin: "Owner" });
  await github.defaultBranch("owner", "app");
  await github.defaultBranch("team", "site");
  assert.deepEqual(seen, [
    { path: "/repos/owner/app", authorization: "token ghs_11_1" },
    { path: "/repos/team/site", authorization: "token ghs_22_2" },
  ]);
  assert.equal(await github.viewer(), "Owner");
  assert.deepEqual(await github.selfLogins(), ["Owner", "isobot-test[bot]"]);
  assert.ok(await isSelf(github, "ISOBOT-TEST[bot]"));
  assert.ok(await isSelf(github, "owner"));
  assert.ok(!(await isSelf(github, "dependabot[bot]")));
  assert.ok(!(await isSelf(github, null)));
});

test("with a token, the owner is the token's account unless ownerLogin names another (a machine user's token)", async () => {
  const user = (login: string) => (async () => new Response(JSON.stringify({ login }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  const own = new GitHub("ghp_x", async () => {}, user("Owner"));
  assert.equal(await own.viewer(), "Owner");
  assert.deepEqual(await own.selfLogins(), ["Owner"]);
  const same = new GitHub("ghp_x", async () => {}, user("Owner"), { ownerLogin: "owner" });
  assert.deepEqual(await same.selfLogins(), ["owner"]);
  const machine = new GitHub("github_pat_x", async () => {}, user("isobot-machine"), { ownerLogin: "owner" });
  assert.equal(await machine.viewer(), "owner");
  assert.deepEqual(await machine.selfLogins(), ["owner", "isobot-machine"]);
  // Fakes with only viewer() count that one login.
  assert.deepEqual(await selfLogins({ viewer: async () => "owner" }), ["owner"]);
});
