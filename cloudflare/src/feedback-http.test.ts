import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions, type V4MiniflareOptions } from "miniflare";

type Json = Record<string, any>;

// Synthetic values only: no real people, origins or secrets.
const SECRET = "test-feedback-secret-0123456789abcdef";
const OTHER_SECRET = "test-other-secret-0123456789abcdef";
const SITE = "https://demo-site.example";
const OTHER_SITE = "https://other-site.example";
const PROJECTS = {
  demo: { repo: "example/demo", origins: [SITE, "http://localhost:5173"], redact: true },
  other: { repo: "example/other", origins: [OTHER_SITE], redact: false },
  nosecret: { repo: "example/nosecret", origins: ["https://nosecret.example"], redact: true },
};

const b64url = (data: Buffer | string) => Buffer.from(data).toString("base64url");
function mint(claims: Record<string, unknown>, secret = SECRET): string {
  const payload = b64url(JSON.stringify(claims));
  return `v1.${payload}.${createHmac("sha256", secret).update(`v1.${payload}`).digest("base64url")}`;
}
const now = () => Math.floor(Date.now() / 1000);
const claims = (extra: Record<string, unknown> = {}) => ({ p: "demo", sub: "u_synthetic1", label: "Admin", role: "admin", iat: now(), exp: now() + 600, ...extra });

/** A tiny valid PNG (1×1, transparent). */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const pngUrl = (bytes: Buffer = PNG) => `data:image/png;base64,${bytes.toString("base64")}`;

test("isobot feedback: widget comments with feedback tokens, the runner's queue and status", async t => {
  const directory = await mkdtemp(join(tmpdir(), "isobot-feedback-http-"));
  const bundle = join(directory, "worker.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("./index.ts", import.meta.url))],
    bundle: true, format: "esm", platform: "browser", conditions: ["workerd"],
    external: ["cloudflare:*", "node:*", "path"], outfile: bundle,
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire('/worker.mjs');" },
  });
  const options: V4MiniflareOptions = {
    workers: [{
      name: "isobot-feedback-http-test", modules: true, scriptPath: bundle, modulesRoot: directory,
      compatibilityDate: "2026-10-07", compatibilityFlags: ["nodejs_compat"],
      bindings: {
        ISOBOT_API_TOKEN: "test-isobot-token", PROMPT_API_TOKEN: "test-runner-token", PI_MODEL: "test-model",
        FEEDBACK_PROJECTS: JSON.stringify(PROJECTS), FEEDBACK_SECRET_DEMO: SECRET, FEEDBACK_SECRET_OTHER: OTHER_SECRET,
      },
      durableObjects: { FeedbackProject: { className: "FeedbackProject", useSQLite: true } },
      r2Buckets: { SCRAWL: "isobot-scrawl" },
    }],
  };
  const runtime = new Miniflare(convertV4MiniflareOptions(options));
  const call = async (path: string, init: { method?: string; token?: string | null; origin?: string | null; json?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    const token = init.token === undefined ? mint(claims()) : init.token;
    if (token) headers.Authorization = `Bearer ${token}`;
    const origin = init.origin === undefined ? SITE : init.origin;
    if (origin) headers.Origin = origin;
    let body: string | undefined;
    if (init.json !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(init.json); }
    const response = await runtime.dispatchFetch(`https://test${path}`, { method: init.method ?? (body ? "POST" : "GET"), headers, body });
    const type = response.headers.get("Content-Type") ?? "";
    const parsed = type.includes("json") ? await response.json() as Json : { bytes: Buffer.from(await response.arrayBuffer()) };
    return { status: response.status, headers: response.headers, body: parsed as Json };
  };
  const runner = { token: "test-runner-token", origin: null };
  let n = 0;
  const comment = (extra: Record<string, unknown> = {}) => ({
    clientId: `client-${++n}-synthetic`, kind: "bug", text: "The status badge overlaps the date on narrow screens",
    page: { path: "/billing?period=2026-11", title: "Billing", viewport: { w: 390, h: 844 }, dpr: 3 },
    target: { selector: "main .badge", tag: "span", safeText: "Paid", rect: { x: 1, y: 2, w: 3, h: 4 }, testId: "invoice-status" },
    redaction: { mode: "wireframe", safeTextOnly: true }, piiWarnings: [], userAgent: "test-agent",
    ...extra,
  });

  try {
    await t.test("cors: preflights for configured origins only, with the exact origin reflected", async () => {
      const pre = (origin: string) => runtime.dispatchFetch("https://test/api/feedback/comments", { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization, content-type" } });
      const ok = await pre(SITE);
      assert.equal(ok.status, 204);
      assert.equal(ok.headers.get("Access-Control-Allow-Origin"), SITE);
      assert.equal(ok.headers.get("Vary"), "Origin");
      assert.match(ok.headers.get("Access-Control-Allow-Headers") ?? "", /Authorization/);
      assert.equal((await pre("http://localhost:5173")).status, 204);
      const bad = await pre("https://evil.example");
      assert.equal(bad.status, 403);
      assert.equal(bad.headers.get("Access-Control-Allow-Origin"), null);
      await bad.arrayBuffer();
      assert.equal((await pre(`${SITE}.evil.example`)).status, 403);
    });

    await t.test("origin: missing or foreign origins are refused, and a token is held to its own project's origins", async () => {
      assert.equal((await call("/api/feedback/comments", { origin: null })).status, 403);
      assert.equal((await call("/api/feedback/comments", { origin: "https://evil.example" })).status, 403);
      const crossed = await call("/api/feedback/comments", { origin: OTHER_SITE });
      assert.equal(crossed.status, 403, "a demo token from the other project's site");
      assert.equal(crossed.headers.get("Access-Control-Allow-Origin"), null);
      const fine = await call("/api/feedback/comments");
      assert.equal(fine.status, 200);
      assert.equal(fine.headers.get("Access-Control-Allow-Origin"), SITE);
      assert.equal(fine.headers.get("Vary"), "Origin");
    });

    await t.test("tokens: only a valid, current, admin token for a configured project with a secret", async () => {
      const refused = async (token: string | null, origin = SITE) => {
        const r = await call("/api/feedback/comments", { token, origin });
        assert.equal(r.status, 401, `expected 401 for ${token?.slice(0, 40)}`);
        assert.equal(r.headers.get("Access-Control-Allow-Origin"), origin, "the widget can read the 401");
      };
      await refused(null);
      await refused("not-a-token");
      await refused(mint(claims(), "wrong-secret-0123456789abcdef"));
      await refused(mint(claims()).slice(0, -2) + "AA");
      await refused(mint(claims({ exp: now() - 1, iat: now() - 100 })));
      await refused(mint(claims({ exp: now() + 3700 })), );
      await refused(mint(claims({ role: "viewer" })));
      await refused(mint(claims({ sub: "someone@example.com" })));
      await refused(mint(claims({ iat: now() + 3000, exp: now() + 3500 })));
      await refused(mint(claims({ p: "unknown" })));
      await refused(mint(claims({ p: "nosecret" })), "https://nosecret.example");
      await refused(`v2.${mint(claims()).slice(3)}`);
      // The payload is what's signed: changing it after signing breaks the signature.
      const [, , sig] = mint(claims()).split(".");
      await refused(`v1.${b64url(JSON.stringify(claims({ sub: "u_other" })))}.${sig}`);
      assert.equal((await call("/api/feedback/comments", { token: mint(claims({ exp: now() + 3600, iat: now() })) })).status, 200, "exactly an hour is fine");
      assert.equal((await call("/api/feedback/comments", { token: mint(claims({ label: undefined })) })).status, 200, "label is optional");
    });

    let first: Json = {};
    await t.test("create: 201, then the same clientId gives back the same comment", async () => {
      const body = comment({ screenshot: pngUrl(), drawing: { strokes: [[[1, 2], [3, 4]]], w: 390, h: 844 } });
      const created = await call("/api/feedback/comments", { json: body });
      assert.equal(created.status, 201);
      first = created.body.comment;
      assert.match(first.id, /^fb_[0-9a-f]{24}$/);
      assert.equal(first.project, "demo");
      assert.deepEqual(first.author, { sub: "u_synthetic1", label: "Admin" });
      assert.equal(first.status, "received");
      assert.equal(first.hasScreenshot, true);
      assert.equal(first.needsRunner, true);
      assert.equal(first.screenshot, undefined, "the image isn't echoed");
      assert.equal(first.userAgent, undefined, "the widget doesn't get the user agent back");
      assert.deepEqual(first.messages.map((m: Json) => [m.from, m.text]), [["client", body.text]]);
      const again = await call("/api/feedback/comments", { json: body });
      assert.equal(again.status, 200);
      assert.equal(again.body.comment.id, first.id);
      const thief = await call("/api/feedback/comments", { json: body, token: mint(claims({ sub: "u_synthetic2" })) });
      assert.equal(thief.status, 409, "another person can't read a comment by guessing its clientId");
    });

    await t.test("validation: sizes, kinds, PNG data URLs only", async () => {
      const bad = async (extra: Record<string, unknown>, status = 400) => assert.equal((await call("/api/feedback/comments", { json: comment(extra) })).status, status, JSON.stringify(extra).slice(0, 80));
      await bad({ text: "x".repeat(4001) });
      await bad({ text: "  " });
      await bad({ kind: "praise" });
      await bad({ clientId: "x" });
      await bad({ page: { path: "billing" } });
      await bad({ screenshot: "data:image/jpeg;base64,/9j/4AAQ" });
      await bad({ screenshot: "https://example.com/x.png" });
      await bad({ screenshot: `data:image/png;base64,${Buffer.from("not a png at all").toString("base64")}` });
      await bad({ screenshot: pngUrl(Buffer.concat([PNG, Buffer.alloc(1.5 * 1024 * 1024)])) });
      await bad({ piiWarnings: ["Phone Number!"] });
      await bad({ drawing: { strokes: "lots", w: 1, h: 1 } });
      assert.equal((await call("/api/feedback/comments", { json: comment({ text: "y".repeat(4000) }) })).status, 201, "4000 characters is the limit, not over it");
    });

    await t.test("redaction: a redacting project refuses anything but a wireframe screenshot", async () => {
      const r = await call("/api/feedback/comments", { json: comment({ screenshot: pngUrl(), redaction: { mode: "pixels", safeTextOnly: false } }) });
      assert.equal(r.status, 422);
      assert.equal(r.body.error, "redaction_required");
      assert.equal((await call("/api/feedback/comments", { json: comment({ screenshot: pngUrl(), redaction: undefined }) })).status, 422);
      assert.equal((await call("/api/feedback/comments", { json: comment({ redaction: undefined }) })).status, 201, "no screenshot, nothing to redact");
      const other = await call("/api/feedback/comments", { origin: OTHER_SITE, token: mint(claims({ p: "other" }), OTHER_SECRET), json: comment({ screenshot: pngUrl(), redaction: { mode: "pixels" } }) });
      assert.equal(other.status, 201, "a project with redact: false takes it");
    });

    await t.test("list: newest first, filtered by path (query ignored), never another project's", async () => {
      const q = await call("/api/feedback/comments", { json: comment({ kind: "question", text: "What does Ready mean here?", page: { path: "/dispatch" } }) });
      const all = await call("/api/feedback/comments");
      assert.equal(all.body.comments[0].id, q.body.comment.id);
      assert.ok(all.body.comments.every((c: Json) => c.project === "demo"));
      const billing = await call("/api/feedback/comments?path=/billing");
      assert.ok(billing.body.comments.length >= 1);
      assert.ok(billing.body.comments.every((c: Json) => c.page.path.startsWith("/billing")));
      assert.ok(billing.body.comments.every((c: Json) => c.screenshot === undefined));
      const dispatch = await call("/api/feedback/comments?path=/dispatch");
      assert.deepEqual(dispatch.body.comments.map((c: Json) => c.id), [q.body.comment.id]);
    });

    await t.test("runner auth: the queue takes the Pi token, never a feedback token", async () => {
      assert.equal((await call("/api/feedback/pending")).status, 401);
      assert.equal((await call("/api/feedback/pending", { token: "nope", origin: null })).status, 401);
      assert.equal((await call(`/api/feedback/runner/demo/comments/${first.id}/status`, { json: { status: "done" } })).status, 401);
      assert.equal((await call("/api/feedback/pending", { token: "test-isobot-token", origin: null })).status, 200);
    });

    await t.test("runner: pending across projects with repo, screenshot bytes, status and handled", async () => {
      const pending = await call("/api/feedback/pending", runner);
      assert.equal(pending.status, 200);
      const mine = pending.body.comments.find((c: Json) => c.id === first.id);
      assert.equal(mine.repo, "example/demo");
      assert.equal(mine.project, "demo");
      assert.equal(mine.userAgent, "test-agent");
      assert.ok(pending.body.comments.some((c: Json) => c.project === "other" && c.repo === "example/other"));
      const shot = await call(`/api/feedback/runner/demo/comments/${first.id}/screenshot`, runner);
      assert.equal(shot.status, 200);
      assert.equal(shot.headers.get("Content-Type"), "image/png");
      assert.deepEqual(shot.body.bytes, PNG);
      assert.equal((await call(`/api/feedback/runner/other/comments/${first.id}/screenshot`, runner)).status, 404, "wrong project");
      assert.equal((await call(`/api/feedback/runner/nope/comments/${first.id}/screenshot`, runner)).status, 404);
      assert.equal((await call(`/api/feedback/runner/demo/comments/${first.id}/status`, { ...runner, json: {} })).status, 400);
      assert.equal((await call(`/api/feedback/runner/demo/comments/${first.id}/status`, { ...runner, json: { status: "withdrawn" } })).status, 400);
      assert.equal((await call(`/api/feedback/runner/demo/comments/${first.id}/status`, { ...runner, json: { issueUrl: "https://evil.example/1" } })).status, 400);
      const set = await call(`/api/feedback/runner/demo/comments/${first.id}/status`, { ...runner, json: {
        status: "proposed", issueUrl: "https://github.com/example/demo/issues/7", reply: "Logged as a proposed change.", handled: true, seen: 1,
      } });
      assert.equal(set.status, 200);
      assert.equal(set.body.comment.status, "proposed");
      assert.equal(set.body.comment.needsRunner, false);
      assert.equal(set.body.comment.runnerSeen, 2);
      assert.deepEqual(set.body.comment.messages.map((m: Json) => m.from), ["client", "isobot"]);
      const after = await call("/api/feedback/pending", runner);
      assert.ok(!after.body.comments.some((c: Json) => c.id === first.id));
    });

    await t.test("replies re-queue a comment; a reply the runner hadn't seen keeps it queued", async () => {
      const replied = await call(`/api/feedback/comments/${first.id}/replies`, { json: { text: "Also on the invoice list", piiWarnings: ["phone"] }, token: mint(claims({ sub: "u_synthetic2", label: "Admin" })) });
      assert.equal(replied.status, 200, "any admin of the project may reply");
      assert.equal(replied.body.comment.needsRunner, true);
      assert.deepEqual(replied.body.comment.messages.at(-1).piiWarnings, ["phone"]);
      // The runner read 2 messages, then this third one landed before its handled call.
      const stale = await call(`/api/feedback/runner/demo/comments/${first.id}/status`, { ...runner, json: { handled: true, seen: 2 } });
      assert.equal(stale.body.comment.needsRunner, true);
      const done = await call(`/api/feedback/runner/demo/comments/${first.id}/status`, { ...runner, json: { handled: true, seen: 3 } });
      assert.equal(done.body.comment.needsRunner, false);
      assert.equal((await call(`/api/feedback/comments/${first.id}/replies`, { json: { text: "" } })).status, 400);
      assert.equal((await call("/api/feedback/comments/fb_doesnotexist0/replies", { json: { text: "hi" } })).status, 404);
    });

    await t.test("approve only from preview; withdraw only by the author before anyone acted", async () => {
      assert.equal((await call(`/api/feedback/comments/${first.id}/approve`, { method: "POST" })).status, 409);
      assert.equal((await call(`/api/feedback/comments/${first.id}/withdraw`, { method: "POST", token: mint(claims({ sub: "u_synthetic2" })) })).status, 403);
      await call(`/api/feedback/runner/demo/comments/${first.id}/status`, { ...runner, json: { status: "preview", prUrl: "https://github.com/example/demo/pull/8", previewUrl: "https://preview.demo-site.example" } });
      assert.equal((await call(`/api/feedback/comments/${first.id}/withdraw`, { method: "POST" })).status, 409);
      const approved = await call(`/api/feedback/comments/${first.id}/approve`, { method: "POST", token: mint(claims({ sub: "u_synthetic2" })) });
      assert.equal(approved.status, 200);
      assert.equal(approved.body.comment.status, "approved");
      assert.equal(approved.body.comment.needsRunner, true);
      assert.equal(approved.body.comment.prUrl, "https://github.com/example/demo/pull/8");

      const fresh = (await call("/api/feedback/comments", { json: comment() })).body.comment;
      const withdrawn = await call(`/api/feedback/comments/${fresh.id}/withdraw`, { method: "POST" });
      assert.equal(withdrawn.status, 200);
      assert.equal(withdrawn.body.comment.status, "withdrawn");
      assert.equal(withdrawn.body.comment.needsRunner, false, "no issue yet: nothing for the runner to do");
      const ignored = await call(`/api/feedback/runner/demo/comments/${fresh.id}/status`, { ...runner, json: { status: "proposed", handled: true } });
      assert.equal(ignored.body.comment.status, "withdrawn", "the runner can't revive a withdrawn comment");
      assert.equal((await call(`/api/feedback/comments/${fresh.id}/replies`, { json: { text: "hello" } })).status, 409);
    });

    await t.test("a token for one project can't reach another project's comments", async () => {
      const r = await call(`/api/feedback/comments/${first.id}/replies`, { origin: OTHER_SITE, token: mint(claims({ p: "other" }), OTHER_SECRET), json: { text: "hi" } });
      assert.equal(r.status, 404);
    });
  } finally {
    await runtime.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
