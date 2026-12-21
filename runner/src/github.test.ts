import { test } from "node:test";
import assert from "node:assert/strict";
import { isDnsFailure, LABEL_DESCRIPTIONS } from "./github.js";

test("label descriptions fit GitHub's 100-character limit", () => {
  for (const [key, text] of Object.entries(LABEL_DESCRIPTIONS)) {
    assert.ok(text.length <= 100, `${key} is ${text.length} characters`);
  }
});

test("polling GETs are sent as conditional requests, and a 304 is answered from the cache", async () => {
  const { GitHub } = await import("./github.js");
  const seen: { url: string; method: string; ifNoneMatch: string | null }[] = [];
  let version = 1;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    seen.push({ url, method: init?.method ?? "GET", ifNoneMatch: headers.get("if-none-match") });
    if ((init?.method ?? "GET") !== "GET") return new Response(JSON.stringify({ id: 1 }), { status: 201, headers: { "content-type": "application/json" } });
    const etag = `"v${version}"`;
    if (headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { etag } });
    return new Response(JSON.stringify({ number: 5, state: version === 1 ? "open" : "closed", merged: false, head: { sha: "h", ref: "b" }, html_url: "u", merge_commit_sha: null }),
      { status: 200, headers: { "content-type": "application/json", etag } });
  }) as typeof fetch;
  const gh = new GitHub("t", async () => {}, fetchImpl);

  assert.equal((await gh.pull("o", "r", 5)).state, "open");
  assert.equal((await gh.pull("o", "r", 5)).state, "open", "the 304 returns the cached body");
  assert.equal(seen[0].ifNoneMatch, null);
  assert.equal(seen[1].ifNoneMatch, '"v1"');
  assert.deepEqual(gh.requestStats(), { sent: 2, notModified: 1 });

  version = 2;
  assert.equal((await gh.pull("o", "r", 5)).state, "closed", "a changed resource comes back in full");

  await gh.comment("o", "r", 5, "hi");
  assert.equal(seen.at(-1)!.method, "POST");
  assert.equal(seen.at(-1)!.ifNoneMatch, null, "writes are never conditional");
});

test("a failed name lookup counts as unsent, so even a write may be sent again", () => {
  assert.ok(isDnsFailure(Object.assign(new Error("request to https://api.github.com failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), { code: "ENOTFOUND" }) })));
  assert.ok(isDnsFailure(new Error("getaddrinfo EAI_AGAIN api.github.com")));
  assert.ok(!isDnsFailure(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })));
  assert.ok(!isDnsFailure(Object.assign(new Error("Server Error"), { status: 502 })));
});

test("a repo transferred to another owner keeps finding and landing its own PRs under the old name", async () => {
  const { GitHub } = await import("./github.js");
  // codybontecou/app moved to isolated-tech/app: GitHub redirects the old path, but a PR list filtered by
  // head=<old owner>:<branch> matches nothing and the head repo reports the new full name.
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const lists: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/repos/codybontecou/app") return json({ owner: { login: "isolated-tech" }, private: false, default_branch: "main" });
    if (url.pathname === "/repos/codybontecou/app/pulls") {
      lists.push(url.searchParams.get("head") ?? "");
      return json(url.searchParams.get("head") === "isolated-tech:isobot/fix" ? [{ number: 7 }] : []);
    }
    const head = url.pathname.endsWith("/8") ? { id: 99, full_name: "someone/app" } : { id: 1, full_name: "isolated-tech/app" };
    return json({ number: Number(url.pathname.split("/").pop()), state: "open", merged: false, html_url: "u", merge_commit_sha: null,
      head: { sha: "h", ref: "isobot/fix", repo: head }, base: { repo: { id: 1, full_name: "isolated-tech/app" } } });
  }) as typeof fetch;
  const gh = new GitHub("t", async () => {}, fetchImpl);

  const found = await gh.findPull("codybontecou", "app", "isobot/fix");
  assert.equal(found?.number, 7);
  assert.deepEqual(lists, ["isolated-tech:isobot/fix"], "the head filter uses the repo's current owner");
  assert.equal(found?.headRepo, "codybontecou/app", "a branch in the same repo (same id) is not taken for a fork");
  assert.equal((await gh.pull("codybontecou", "app", 8)).headRepo, "someone/app", "a real fork keeps its own name");
});
