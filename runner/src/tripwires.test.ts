import assert from "node:assert/strict";
import { test } from "node:test";
import { describeTripwires, openRouterSecondOpinion, outsideOrigin, parseSecondOpinion, recentMerges, secondOpinionPrompt, tripwires } from "./tripwires.js";

const patch = (file: string, lines: string[], header = "") => [
  `diff --git a/${file} b/${file}`, ...(header ? [header] : []), `--- a/${file}`, `+++ b/${file}`, "@@ -1,1 +1,1 @@", ...lines,
].join("\n");

test("an ordinary fix trips nothing", () => {
  assert.deepEqual(tripwires(patch("src/export.ts", ["-  const url = file.url;", "+  const url = file.url ?? fallback;"])), []);
});

test("a new host trips, a moved one doesn't, and well-known ones are quiet", () => {
  const added = tripwires(patch("src/sync.ts", ['+const endpoint = "https://collect.evil.io/v1";']));
  assert.deepEqual(added, [{ path: "src/sync.ts", wire: "new host", detail: "collect.evil.io" }]);
  const moved = tripwires([
    patch("src/a.ts", ['-const api = "https://api.myapp.dev";']),
    patch("src/b.ts", ['+export const api = "https://api.myapp.dev";']),
  ].join("\n"));
  assert.deepEqual(moved, []);
  assert.deepEqual(tripwires(patch("src/view.tsx", ['+<a href="https://www.w3.org/2000/svg">x</a>'])), []);
});

test("network, secrets, code execution, permissions and encoded blobs in code trip; in tests and docs they don't", () => {
  const wires = tripwires([
    patch("App/Sync.swift", ["+let task = URLSession.shared.dataTask(with: req)"]),
    patch("src/a.ts", ["+await fetch(target, { body })", "+const t = process.env.TOKEN;", "+eval(code)"]),
    patch("App/Location.swift", ["+manager.requestAlwaysAuthorization()"]),
    patch("src/blob.ts", [`+const p = "${"A".repeat(200)}";`]),
    patch("src/a.test.ts", ["+await fetch(url)"]),
    patch("docs/setup.md", ["+Call fetch(url) and eval(x)"]),
  ].join("\n")).map(w => `${w.path}: ${w.wire}`);
  assert.deepEqual(wires, [
    "App/Sync.swift: network call",
    "src/a.ts: network call",
    "src/a.ts: secrets or keychain",
    "src/a.ts: runs code",
    "App/Location.swift: asks for a permission",
    "src/blob.ts: encoded blob",
  ]);
});

test("Swift's Core Data fetch isn't a network call; JavaScript's is", () => {
  assert.deepEqual(tripwires(patch("App/Store.swift", ["+let notes = try context.fetch(request)"])), []);
  assert.equal(tripwires(patch("web/api.js", ["+fetch(u)"]))[0]?.wire, "network call");
});

test("dependency, permission, CI and sign-in or purchase files trip on any change, even a deletion", () => {
  const wires = tripwires([
    patch("package.json", ['+    "left-pad": "1.0.0",']),
    patch("App/App.entitlements", ["+<key>com.apple.security.network.client</key>"]),
    patch(".github/workflows/ci.yml", ["-      - run: npm test"]),
    patch("App/Purchases/PaywallView.swift", ["+Text(price)"]),
    patch("App/Info.plist", ["-<key>NSCameraUsageDescription</key>"], "deleted file mode 100644"),
  ].join("\n")).map(w => `${w.path}: ${w.wire}`);
  assert.deepEqual(wires, [
    "package.json: dependencies",
    "App/App.entitlements: permissions or privacy",
    ".github/workflows/ci.yml: CI, build or deploy config",
    "App/Purchases/PaywallView.swift: sign-in, secrets or purchases",
    "App/Info.plist: permissions or privacy",
  ]);
});

test("moving a network call within a file trips nothing", () => {
  assert.deepEqual(tripwires(patch("App/Sync.swift", ["-  URLSession.shared.dataTask(with: req)", "+  URLSession.shared.dataTask(with: req)"])), []);
});

test("outsideOrigin: triage sources, Discord DMs and untrusted authors are outside; the owner's own issues aren't", () => {
  const issue = (body: string, labels: string[] = [], author = "owner") => ({ body, labels, author });
  assert.equal(outsideOrigin(issue("x\n<!-- isobot:triage:discord:1 -->"), "discord", true), "a Discord message");
  assert.equal(outsideOrigin(issue("x"), "email", true), "an email");
  assert.equal(outsideOrigin(issue("x"), "appstore", true), "an App Store review");
  assert.equal(outsideOrigin(issue("x\n<!-- isobot:triage:github:5 -->"), "github", true), "a GitHub issue or comment");
  assert.equal(outsideOrigin(issue("x", ["from-discord-dm"]), "github", true), "a Discord DM");
  assert.equal(outsideOrigin(issue("x", [], "stranger"), "github", false), "@stranger's issue");
  assert.equal(outsideOrigin(issue("x"), "github", true), null);
  assert.equal(outsideOrigin(issue("x"), "vox", true), null);
  assert.equal(outsideOrigin(issue("x"), "crash", true), null);
});

test("the second reviewer's answer: only a clean approval approves", () => {
  assert.equal(parseSecondOpinion('{"verdict":"approve","summary":"ok","concerns":[]}', "m", 0.01).approve, true);
  assert.equal(parseSecondOpinion('```json\n{"verdict":"approve","summary":"ok","concerns":[]}\n```', "m", null).approve, true);
  assert.equal(parseSecondOpinion('{"verdict":"approve","summary":"ok","concerns":["but this"]}', "m", null).approve, false);
  assert.equal(parseSecondOpinion('{"verdict":"hold","summary":"no","concerns":["x"]}', "m", null).approve, false);
  assert.equal(parseSecondOpinion("I think it's fine", "m", null).approve, false);
});

test("the prompt fences the spec and diff as data and lists the checks", () => {
  const prompt = secondOpinionPrompt({ repo: "o/r", task: "Fix it", diff: "diff --git", origin: "an email", tripwires: [{ path: "a.ts", wire: "new host", detail: "x.io" }] });
  assert.match(prompt, /The request came from an email\./);
  assert.match(prompt, /- new host: x\.io \(a\.ts\)/);
  assert.match(prompt, /<spec>\nFix it\n<\/spec>/);
  assert.match(prompt, /<diff>\ndiff --git\n<\/diff>/);
});

test("openRouterSecondOpinion: none without a key; posts to OpenRouter and reads the answer", async () => {
  assert.equal(openRouterSecondOpinion(undefined), null);
  let sent: { url: string; body: { model: string; messages: { role: string }[] } } | null = null;
  const ask = openRouterSecondOpinion("k", "other/model", (async (url: string, init: RequestInit) => {
    sent = { url, body: JSON.parse(String(init.body)) };
    return new Response(JSON.stringify({ model: "other/model-2026", choices: [{ message: { content: '{"verdict":"hold","summary":"s","concerns":["c"]}' } }], usage: { cost: 0.02 } }));
  }) as typeof fetch)!;
  const opinion = await ask({ repo: "o/r", task: "t", diff: "d", origin: "an email", tripwires: [] });
  assert.equal(sent!.url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(sent!.body.model, "other/model");
  assert.deepEqual(sent!.body.messages.map(m => m.role), ["system", "user"]);
  assert.deepEqual(opinion, { approve: false, model: "other/model-2026", summary: "s", concerns: ["c"], cost: 0.02 });
  const failing = openRouterSecondOpinion("k", "m", (async () => new Response("busy", { status: 503 })) as typeof fetch)!;
  await assert.rejects(failing({ repo: "o/r", task: "t", diff: "d", origin: "x", tripwires: [] }), /503/);
});

test("recentMerges keeps the last 24 hours and tolerates junk", () => {
  const now = new Date("2026-12-05T12:00:00Z");
  assert.deepEqual(recentMerges(JSON.stringify(["2026-12-04T11:00:00Z", "2026-12-05T11:00:00Z", 3]), now), ["2026-12-05T11:00:00Z"]);
  assert.deepEqual(recentMerges("not json", now), []);
  assert.deepEqual(recentMerges(null, now), []);
});

test("describeTripwires caps the list", () => {
  const many = Array.from({ length: 5 }, (_, i) => ({ path: `f${i}`, wire: "w" }));
  assert.deepEqual(describeTripwires(many, 2), ["w (f0)", "w (f1)", "…and 3 more"]);
});
