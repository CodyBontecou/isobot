import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { fetchSession, httpSessionStore, keepSession, packSession, projectSlug, redactSession, type SessionStoreClient } from "./sessionStore.js";

const ID = "7a1d6c8e-1111-4c4c-9a9a-0123456789ab";
const JOB = "o/r#5";
const secrets = [
  "ghp_" + "a".repeat(30), "sk-" + "b".repeat(30), "sk-ant-api03-" + "c".repeat(30), "xoxb-1234567890-abcdefghij",
  "AKIA" + "A".repeat(16), "Bearer " + "d".repeat(30),
];

test("redactSession strips tokens, keys and secret-looking assignments", () => {
  const line = JSON.stringify({ type: "user", text: `token ${secrets.join(" ")} CLOUDFLARE_API_TOKEN=abcdef123456 and -----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY----- fin` });
  const out = redactSession(line);
  for (const secret of [...secrets.map(s => s.replace(/^Bearer /, "")), "abcdef123456", "MIIabc"]) assert.ok(!out.includes(secret), `${secret} left in`);
  assert.match(out, /fin/);
  JSON.parse(out);
});

test("packSession compresses the redacted text", () => {
  const gz = packSession(`{"a":"${secrets[0]}"}\n`)!;
  assert.ok(!gunzipSync(gz).toString().includes(secrets[0]));
  assert.equal(packSession("x".repeat(1)) !== null, true);
});

function memory(): SessionStoreClient & { kept: Map<string, Buffer> } {
  const kept = new Map<string, Buffer>();
  return { kept, put: async (job, id, gz) => void kept.set(`${job} ${id}`, gz), latest: async () => null, get: async (job, id) => kept.get(`${job} ${id}`) ?? null };
}

test("a kept session is uploaded redacted, and fetched back where Claude Code looks for it", async () => {
  const client = memory();
  const note = await keepSession(client, async () => `{"t":"${secrets[1]}"}\n`, JOB, ID);
  assert.equal(note, null);
  assert.ok(!gunzipSync(client.kept.get(`${JOB} ${ID}`)!).toString().includes(secrets[1]));
  const dir = mkdtempSync(path.join(tmpdir(), "sess-"));
  const file = await fetchSession(client, JOB, ID, "/Users/me/dev/app", dir);
  assert.equal(file, path.join(dir, projectSlug("/Users/me/dev/app"), `${ID}.jsonl`));
  assert.match(readFileSync(file!, "utf8"), /redacted/);
  assert.equal(await fetchSession(client, JOB, "7a1d6c8e-9999-4c4c-9a9a-0123456789ab", "/x", dir), null);
});

test("keepSession never throws, and skips a missing transcript or a codex thread id", async () => {
  const client = memory();
  assert.equal(await keepSession(client, async () => null, JOB, ID), null);
  assert.equal(await keepSession(client, async () => "x", JOB, "thread_abc"), null);
  assert.match((await keepSession({ ...client, put: async () => { throw new Error("HTTP 500"); } }, async () => "x", JOB, ID))!, /couldn't keep session.*HTTP 500/);
  assert.equal(client.kept.size, 0);
});

test("httpSessionStore talks to the watchdog's session route", async () => {
  const calls: { url: string; method?: string; body?: unknown }[] = [];
  const client = httpSessionStore("https://w.example/ping/tok", (async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method, body: init?.body });
    return init?.method === "POST" ? new Response("ok") : new Response(Buffer.from("hi").toString("base64"));
  }) as typeof fetch);
  await client.put(JOB, ID, Buffer.from("hi"));
  assert.equal(calls[0].url, `https://w.example/session/tok?job=o%2Fr%235&session=${ID}`);
  assert.equal(calls[0].body, "aGk=");
  assert.equal((await client.get(JOB, ID))!.toString(), "hi");
});
