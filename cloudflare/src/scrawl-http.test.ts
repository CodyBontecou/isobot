import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions, type V4MiniflareOptions } from "miniflare";

/** ScrawlKit's wire format: 4-byte big-endian timeline length, the timeline JSON, the MP4. */
function frame(timeline: unknown, movie: Uint8Array): Uint8Array {
  const json = new TextEncoder().encode(typeof timeline === "string" ? timeline : JSON.stringify(timeline));
  const out = new Uint8Array(4 + json.length + movie.length);
  new DataView(out.buffer).setUint32(0, json.length, false);
  out.set(json, 4); out.set(movie, 4 + json.length);
  return out;
}

test("Scrawl intake stores phone recordings for the runner and dedupes resends", async t => {
  const directory = await mkdtemp(join(tmpdir(), "isobot-scrawl-http-"));
  const bundle = join(directory, "worker.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("./index.ts", import.meta.url))],
    bundle: true, format: "esm", platform: "browser", conditions: ["workerd"],
    external: ["cloudflare:*", "node:*", "path"], outfile: bundle,
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire('/worker.mjs');" },
  });
  const options: V4MiniflareOptions = {
    workers: [{
      name: "isobot-scrawl-http-test", modules: true, scriptPath: bundle, modulesRoot: directory,
      compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
      bindings: { ISOBOT_API_TOKEN: "test-isobot-token", PROMPT_API_TOKEN: "test-prompt-token", SCRAWL_INGEST_TOKEN: "test-phone-token", PI_MODEL: "test-model" },
      r2Buckets: { SCRAWL: "isobot-scrawl" },
    }],
  };
  const runtime = new Miniflare(convertV4MiniflareOptions(options));
  const call = (path: string, init: { method?: string; token?: string | null; body?: Uint8Array | string } = {}) => {
    const headers: Record<string, string> = {};
    const token = init.token === undefined ? "test-phone-token" : init.token;
    if (token) headers.Authorization = `Bearer ${token}`;
    if (init.body !== undefined) headers["Content-Type"] = "application/octet-stream";
    return runtime.dispatchFetch(`https://test${path}`, { method: init.method ?? "GET", headers, body: init.body });
  };
  const movie = new Uint8Array(200_000).map((_, i) => i % 251);
  movie.set([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]);
  const timeline = { app: "Health.md", bundleId: "com.codybontecou.obsidianhealth", recordedAt: "2026-11-29T18:00:00Z", duration: 12.5, events: [] };
  try {
    await t.test("health takes the phone token and refuses anything else", async () => {
      assert.equal((await call("/api/scrawl/health")).status, 200);
      assert.deepEqual(await (await call("/api/scrawl/health")).json(), { ok: true, name: "isobot" });
      assert.equal((await call("/api/scrawl/health", { token: null })).status, 401);
      assert.equal((await call("/api/scrawl/health", { token: "wrong" })).status, 401);
    });

    await t.test("the phone token can't read the runner's queue", async () => {
      assert.equal((await call("/api/scrawl/pending")).status, 401);
      assert.equal((await call("/api/scrawl/pending", { token: "test-isobot-token" })).status, 200);
    });

    let id = "";
    await t.test("ingest stores the pair and answers like a Mac that queued it", async () => {
      const response = await call("/api/scrawl/ingest", { method: "POST", body: frame(timeline, movie) });
      assert.equal(response.status, 200);
      const reply = await response.json() as Record<string, unknown>;
      assert.equal(reply.delivered, true);
      assert.equal(reply.state, "sent");
      assert.equal(reply.sessionTitle, "isobot");
      assert.equal(reply.duplicate, false);
      id = String(reply.id);
      assert.match(id, /^[0-9a-f]{32}$/);
    });

    await t.test("a resend of the same recording is a duplicate", async () => {
      const reply = await (await call("/api/scrawl/ingest", { method: "POST", body: frame(timeline, movie) })).json() as Record<string, unknown>;
      assert.equal(reply.id, id);
      assert.equal(reply.duplicate, true);
    });

    await t.test("the runner lists it and downloads both files byte for byte", async () => {
      const pending = await (await call("/api/scrawl/pending", { token: "test-prompt-token" })).json() as { captures: Record<string, unknown>[] };
      assert.equal(pending.captures.length, 1);
      assert.equal(pending.captures[0].id, id);
      assert.equal(pending.captures[0].bundleId, "com.codybontecou.obsidianhealth");
      assert.equal(pending.captures[0].recordingBytes, movie.length);
      const mp4 = new Uint8Array(await (await call(`/api/scrawl/captures/${id}/recording.mp4`, { token: "test-isobot-token" })).arrayBuffer());
      assert.deepEqual(mp4, movie);
      const json = await (await call(`/api/scrawl/captures/${id}/timeline.json`, { token: "test-isobot-token" })).json();
      assert.deepEqual(json, timeline);
    });

    await t.test("done drops the movie and the queue entry but still dedupes", async () => {
      const done = await call(`/api/scrawl/captures/${id}/done`, { method: "POST", token: "test-isobot-token",
        body: JSON.stringify({ issueUrl: "https://github.com/codybontecou/health-md/issues/12" }) });
      assert.equal(done.status, 204);
      assert.deepEqual(await (await call("/api/scrawl/pending", { token: "test-isobot-token" })).json(), { captures: [] });
      assert.equal((await call(`/api/scrawl/captures/${id}/recording.mp4`, { token: "test-isobot-token" })).status, 404);
      const again = await (await call("/api/scrawl/ingest", { method: "POST", body: frame(timeline, movie) })).json() as Record<string, unknown>;
      assert.equal(again.duplicate, true);
    });

    await t.test("bad frames are refused with a permanent 4xx", async () => {
      assert.equal((await call("/api/scrawl/ingest", { method: "POST", body: new Uint8Array([0, 0]) })).status, 400);
      assert.equal((await call("/api/scrawl/ingest", { method: "POST", body: frame("not json", movie) })).status, 400);
      assert.equal((await call("/api/scrawl/ingest", { method: "POST", body: frame({ app: "x" }, movie) })).status, 400);
      assert.equal((await call("/api/scrawl/ingest", { method: "POST", body: frame({ ...timeline, recordedAt: "2026-11-29T18:05:00Z" }, new Uint8Array(0)) })).status, 400);
      const huge = new Uint8Array(4); new DataView(huge.buffer).setUint32(0, 0xffffffff, false);
      assert.equal((await call("/api/scrawl/ingest", { method: "POST", body: huge })).status, 400);
    });
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
