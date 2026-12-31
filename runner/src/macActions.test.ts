import assert from "node:assert/strict";
import { test } from "node:test";
import { MacActions } from "./macActions.js";

function board(actions: unknown[]) {
  const calls: { url: string; method: string; body?: unknown; auth: string | null }[] = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined, auth: headers.get("Authorization") });
    return new Response(JSON.stringify(init.method === "POST" ? { ok: true } : { actions }), { status: 200 });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

test("the Mac poll opens Claude Code for each click, reports back once, and refuses other repos", async () => {
  const opened: string[] = [];
  const b = board([
    { id: "a", kind: "claude", repo: "me/app", number: 5, by: "owner" },
    { id: "b", kind: "claude", repo: "someone/else", number: 1, by: "owner" },
    { id: "c", kind: "approve", repo: "me/app", number: 6, by: "owner" },
  ]);
  const actions = new MacActions({
    url: "https://board", token: "t", repos: () => ["Me/App"], fetch: b.fetch,
    claude: async issue => { opened.push(`${issue.owner}/${issue.repo}#${issue.number}`); return "opened app#5 in Claude Code"; },
  });
  const results = await actions.poll();
  assert.deepEqual(opened, ["Me/App#5"], "the runner's spelling of the repo");
  assert.deepEqual(results.map(r => [r.id, r.ok]), [["a", true], ["b", false]], "an approve is the board leader's, left alone");
  assert.equal(results[0].text, "Opened app#5 in Claude Code");
  assert.equal(b.calls[0].url, "https://board/api/ingest/actions?for=mac");
  assert.equal(b.calls[0].auth, "Bearer t");
  assert.deepEqual((b.calls[1].body as { results: unknown[] }).results.length, 2);
  // Still pending on the board until the results land: a second poll doesn't open it again.
  assert.deepEqual(await actions.poll(), []);
  assert.deepEqual(opened, ["Me/App#5"]);
});

test("a failure to open comes back as the action's result", async () => {
  const b = board([{ id: "a", kind: "claude", repo: "me/app", number: 5, by: "" }]);
  const actions = new MacActions({ url: "u", token: "t", repos: () => ["me/app"], fetch: b.fetch, claude: async () => { throw new Error("rex window new failed: no session isobot\nmore"); } });
  assert.deepEqual(await actions.poll(), [{ id: "a", ok: false, text: "rex window new failed: no session isobot" }]);
});
