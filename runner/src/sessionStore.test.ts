import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { fetchCloudSession, fetchSession, httpSessionStore, keepSession, packSession, projectSlug, redactSession, type SessionStoreClient } from "./sessionStore.js";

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

test("a cloud session comes from the sandbox's R2 copy of the Container's sessions, not a second store", async () => {
  const src = mkdtempSync(path.join(tmpdir(), "sess-src-"));
  mkdirSync(path.join(src, "projects", "-workspace-job-1"), { recursive: true });
  writeFileSync(path.join(src, "projects", "-workspace-job-1", `${ID}.jsonl`), '{"t":"hello"}\n');
  const tgz = path.join(src, "sessions.tgz");
  execFileSync("tar", ["-czf", tgz, "-C", src, "projects"]);
  const asked: string[] = [];
  const api = { kept: async (name: string, file: "sessions.tgz") => { asked.push(`${name}/${file}`); return name === "job-1" ? readFileSync(tgz) : null; } };
  const dir = mkdtempSync(path.join(tmpdir(), "sess-"));
  const file = await fetchCloudSession(api, "job-1", ID, "/Users/me/dev/app", dir);
  assert.equal(file, path.join(dir, projectSlug("/Users/me/dev/app"), `${ID}.jsonl`));
  assert.equal(readFileSync(file!, "utf8"), '{"t":"hello"}\n');
  assert.deepEqual(asked, ["job-1/sessions.tgz"]);
  assert.equal(await fetchCloudSession(api, "other", ID, "/x", dir), null, "nothing kept");
  assert.equal(await fetchCloudSession(api, "job-1", "7a1d6c8e-9999-4c4c-9a9a-0123456789ab", "/x", dir), null, "not in the archive");
});

/** A .tgz holding one regular file under exactly this name, which neither GNU tar nor bsdtar writes the same way. */
function tgzNamed(name: string, content: string): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write("0000644\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${Buffer.byteLength(content).toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.write("        0", 148); // the checksum counts as spaces while it's summed; then type "0", a regular file
  header.write("ustar\u000000", 257);
  header.write(`${header.reduce((sum, b) => sum + b, 0).toString(8).padStart(6, "0")}\0 `, 148);
  const data = Buffer.alloc(Math.ceil(Buffer.byteLength(content) / 512) * 512);
  data.write(content);
  return gzipSync(Buffer.concat([header, data, Buffer.alloc(1024)]));
}

test("a hostile sessions.tgz from the container is refused: links, absolute and .. paths, and nothing is written outside", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sess-evil-"));
  const outside = path.join(dir, "outside");
  mkdirSync(outside);
  const build = (name: string, setup: (root: string) => void) => {
    const root = mkdtempSync(path.join(dir, "root-"));
    mkdirSync(path.join(root, "projects", "p"), { recursive: true });
    writeFileSync(path.join(root, "projects", "p", `${ID}.jsonl`), "{}\n");
    setup(root);
    const out = path.join(dir, `${name}.tgz`);
    execFileSync("tar", ["-czf", out, "-C", root, "projects", ...(name === "abs" ? [] : [])]);
    return readFileSync(out);
  };
  const projects = path.join(dir, "projects-out");
  const cases: Record<string, Buffer> = {
    symlinkDir: build("symlinkDir", r => symlinkSync(outside, path.join(r, "projects", "p", "link"))),
    symlinkFile: build("symlinkFile", r => symlinkSync("/etc/passwd", path.join(r, "projects", "q.jsonl"))),
    hardlink: build("hardlink", r => linkSync(path.join(r, "projects", "p", `${ID}.jsonl`), path.join(r, "projects", "p", "hard"))),
  };
  // Absolute and ".." names, which tar -c won't write by default.
  cases.abs = tgzNamed(`/tmp/evil/${ID}.jsonl`, "x");
  cases.dots = tgzNamed(`projects/../../${ID}.jsonl`, "x");
  for (const [name, archive] of Object.entries(cases)) {
    const names = execFileSync("tar", ["-tPzf", "-"], { input: archive, encoding: "utf8" });
    assert.match(names, new RegExp(ID), `${name}: tar reads the archive`);
  }
  for (const [name, archive] of Object.entries(cases)) {
    await assert.rejects(fetchCloudSession({ kept: async () => archive }, "job", ID, "/Users/me/app", projects), /unsafe archive/, name);
  }
  assert.equal(existsSync(projects), false, "nothing was written");
  assert.deepEqual(readdirSync(outside), []);
  // Only the expected file is read: other regular files in the archive are ignored.
  const fine = build("fine", r => writeFileSync(path.join(r, "projects", "p", "other.jsonl"), "no"));
  const file = await fetchCloudSession({ kept: async () => fine }, "job", ID, "/Users/me/app", projects);
  assert.equal(readFileSync(file!, "utf8"), "{}\n");
  assert.deepEqual(readdirSync(path.dirname(file!)), [`${ID}.jsonl`]);
});
