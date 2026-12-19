import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { cleanTitle, issueTitle, narration, repoForApp, ScrawlIntake, type PendingCapture, type ScrawlDeps } from "./scrawl.js";
import { MP4, PNG } from "./testing.js";

const SUMMARY = `[scrawl 0:18 · iPhone · Whereday 2.0 (60) · /Users/me/Library/Application Support/isobot/scrawl/x/capture.scrawl]
Open contact-sheet.png and frames/ in that folder before changing anything: the marks and words only make sense on the images, which can show more than the text does.
- #1 (0:04) “The slider is not working as expected.”
- #2 (0:07) [tapped] “It's kind of like this slide on a cruise,”
- #3 (0:09) [swiped down] “drag and hold and let it go, but it doesn't.”
`;

test("apps map to repos by the longest bundle-ID prefix, ignoring case", () => {
  const apps = { "com.bontecou": "codybontecou/whereday", "com.bontecou.syncmd": "codybontecou/GitSync.md" };
  assert.equal(repoForApp(apps, "com.bontecou.isome"), "codybontecou/whereday");
  assert.equal(repoForApp(apps, "COM.bontecou.syncmd.debug"), "codybontecou/GitSync.md");
  assert.equal(repoForApp(apps, "md.vox.android"), null);
});

test("the title is the app and the first sentence said", () => {
  assert.equal(narration(SUMMARY).startsWith("The slider is not working as expected. It's kind of"), true);
  assert.equal(issueTitle("Whereday", SUMMARY), "Whereday: The slider is not working as expected");
  assert.equal(issueTitle("Health.md", "- #1 (0:01) [tapped]\n"), "Health.md: Scrawl capture");
  const long = `- #1 (0:01) “${"word ".repeat(40)}”`;
  const title = issueTitle("Vox.md", long);
  assert.ok(title.length <= "Vox.md: ".length + 91 && title.endsWith("…"), title);
});

function harness(overrides: Partial<ScrawlDeps> = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "isobot-scrawl-"));
  const capture: PendingCapture = {
    id: "0123456789abcdef0123456789abcdef", bundleId: "com.bontecou.isome", app: "Whereday",
    recordedAt: "2026-11-29T18:00:00Z", receivedAt: "2026-11-29T18:00:20Z", duration: 18, recordingBytes: MP4.length,
  };
  const calls: string[] = [];
  let pending = [capture];
  const issues: { owner: string; repo: string; title: string; body: string; labels: string[] }[] = [];
  const published: { prefix: string; names: string[] }[] = [];
  let imports = 0;
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer runner-token");
    calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (url.pathname === "/api/scrawl/pending") return Response.json({ captures: pending });
    if (url.pathname.endsWith("/timeline.json")) return Response.json({ app: "Whereday", bundleId: capture.bundleId });
    if (url.pathname.endsWith("/recording.mp4")) return new Response(MP4);
    if (url.pathname.endsWith("/done")) { pending = []; return new Response(null, { status: 204 }); }
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  const deps: ScrawlDeps = {
    config: { apps: { "com.bontecou.isome": "codybontecou/whereday" }, bin: "/fake/scrawl" },
    piUrl: "https://pi.test", piToken: "runner-token", home, labels: ["isobot:ready", "isobot:auto"],
    fetcher, log: () => {},
    runScrawl: async (bin, args) => {
      imports++;
      assert.equal(bin, "/fake/scrawl");
      assert.equal(args[0], "import");
      const out = args[args.indexOf("--out") + 1];
      mkdirSync(path.join(out, "frames"), { recursive: true });
      writeFileSync(path.join(out, "summary.md"), SUMMARY);
      writeFileSync(path.join(out, "scrawl.json"), JSON.stringify({ durationMs: 18_000, source: "iphone", device: { name: "iPhone", system: "iOS 27.0.1", appShortVersion: "2.0", appVersion: "60" } }));
      writeFileSync(path.join(out, "contact-sheet.png"), PNG);
      for (const n of [1, 2, 3]) writeFileSync(path.join(out, "frames", `frame-0${n}.png`), PNG);
      return { code: 0, stdout: SUMMARY, stderr: "" };
    },
    publishMedia: async (owner, repo, prefix, files) => {
      published.push({ prefix, names: files.map(f => f.name) });
      return Object.fromEntries(files.map(f => [f.name, `https://github.com/${owner}/${repo}/blob/abc/${prefix}/${f.name}?raw=true`]));
    },
    createIssue: async (owner, repo, title, body, labels) => {
      issues.push({ owner, repo, title, body, labels });
      return { number: 42, url: `https://github.com/${owner}/${repo}/issues/42` };
    },
    ...overrides,
  };
  return { deps, home, capture, calls, issues, published, imports: () => imports, setPending: (p: PendingCapture[]) => { pending = p; } };
}

test("a pending capture becomes one ready issue with its images, then is marked done", async () => {
  const h = harness();
  const created = await new ScrawlIntake(h.deps).poll();
  assert.deepEqual(created, ["https://github.com/codybontecou/whereday/issues/42"]);
  assert.equal(h.issues.length, 1);
  const issue = h.issues[0];
  assert.equal(issue.repo, "whereday");
  assert.equal(issue.title, "Whereday: The slider is not working as expected");
  assert.deepEqual(issue.labels, ["isobot:ready", "isobot:auto"]);
  assert.match(issue.body, /<!-- isobot:scrawl 0123456789abcdef0123456789abcdef -->/);
  assert.match(issue.body, /\*\*Whereday 2\.0 \(60\)\*\* on iPhone, iOS 27\.0\.1 · 0:18/);
  assert.match(issue.body, /!\[Contact sheet\]\(https:\/\/github\.com\/codybontecou\/whereday\/blob\/abc\/scrawl\/0123456789abcdef0123456789abcdef\/contact-sheet\.png\?raw=true\)/);
  assert.match(issue.body, /- #1 \(0:04\) “The slider is not working as expected\.”/);
  assert.doesNotMatch(issue.body, /^\[scrawl /m);
  assert.match(issue.body, /Recording: \[recording\.mp4\]/);
  assert.deepEqual(h.published[0].names, ["contact-sheet.png", "frame-01.png", "frame-02.png", "frame-03.png", "recording.mp4"]);
  assert.ok(h.calls.includes("POST /api/scrawl/captures/0123456789abcdef0123456789abcdef/done"));
  assert.ok(existsSync(path.join(h.home, "scrawl", h.capture.id, "issue.json")));
});

test("an issue made before a failed done call is never made twice", async () => {
  let failDone = true;
  const h = harness();
  const base = h.deps.fetcher!;
  h.deps.fetcher = (async (input: string | URL, init?: RequestInit) => {
    if (String(input).endsWith("/done") && failDone) { failDone = false; return new Response("down", { status: 503 }); }
    return base(input, init);
  }) as typeof fetch;
  const intake = new ScrawlIntake(h.deps);
  assert.deepEqual(await intake.poll(), []);
  assert.equal(h.issues.length, 1);
  assert.deepEqual(await intake.poll(), []);
  assert.equal(h.issues.length, 1, "the retry only marks it done");
  assert.equal(h.imports(), 1);
  // The refused first try never reaches the recording fetcher, so only the retry shows up.
  assert.equal(h.calls.filter(c => c.endsWith("/done")).length, 1);
});

test("a capture from an unmapped app waits, and a failed import retries without an issue", async () => {
  const h = harness();
  h.deps.config = { apps: { "md.vox": "codybontecou/vox.md" } };
  assert.deepEqual(await new ScrawlIntake(h.deps).poll(), []);
  assert.equal(h.issues.length, 0);
  assert.ok(!h.calls.some(c => c.endsWith("/done")));

  const broken = harness({ runScrawl: async () => ({ code: 1, stdout: "", stderr: "transcriber exploded" }) });
  const lines: string[] = [];
  broken.deps.log = line => lines.push(line);
  assert.deepEqual(await new ScrawlIntake(broken.deps).poll(), []);
  assert.equal(broken.issues.length, 0);
  assert.match(lines.join("\n"), /scrawl import failed \(1\): transcriber exploded/);
});

test("a Claude title is cleaned up and prefixed with the app", () => {
  assert.equal(cleanTitle("Vox.md", "\"Let the whole bottom bar scroll sideways.\"\n"), "Vox.md: Let the whole bottom bar scroll sideways");
  assert.equal(cleanTitle("Vox.md", "Vox.md: make the bar scroll"), "Vox.md: Make the bar scroll");
  assert.equal(cleanTitle("Vox.md", "  "), null);
  assert.ok(cleanTitle("Vox.md", "word ".repeat(40))!.endsWith("…"));
});

test("Claude writes the issue title, and a failure falls back to the first sentence", async () => {
  const seen: { app: string; summary: string }[] = [];
  const h = harness({ title: async input => { seen.push(input); return "Make the date slider easy to drag down."; } });
  await new ScrawlIntake(h.deps).poll();
  assert.equal(h.issues[0].title, "Whereday: Make the date slider easy to drag down");
  assert.equal(seen[0].app, "Whereday");
  assert.match(seen[0].summary, /slider is not working/);

  const failing = harness({ title: async () => { throw new Error("claude not logged in"); } });
  await new ScrawlIntake(failing.deps).poll();
  assert.equal(failing.issues[0].title, "Whereday: The slider is not working as expected");
});
