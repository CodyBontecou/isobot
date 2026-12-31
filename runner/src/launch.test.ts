import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanNotes, cleanTranslations, fallbackNotes, isPurchaseNote, LAUNCH_MAX_CHARS, launchCaptures, launchMessage, mediaRefs, summaryText } from "./launch.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";

test("model notes are cleaned before they go public", () => {
  const notes = cleanNotes({
    headline: "## Big\nnews <@123> @everyone https://x.example/y",
    items: [{ kind: "new", text: "  Export\nto PDF  " }, { kind: "bogus", text: "Faster sync" }, { kind: "fixed", text: "   " }],
    whatsNew: "",
  });
  assert.equal(notes.headline, "Big news everyone");
  assert.deepEqual(notes.items, [{ kind: "new", text: "Export to PDF" }, { kind: "improved", text: "Faster sync" }]);
  assert.equal(notes.whatsNew, "• Export to PDF\n• Faster sync", "a missing What's New is built from the items");
  assert.equal(cleanNotes(null).whatsNew, "Bug fixes and improvements.");
});

test("purchase notes are flagged by the model or by their words", () => {
  const notes = cleanNotes({ headline: "", whatsNew: "", items: [
    { kind: "new", text: "You can now buy Lifetime outright instead of starting the trial.", purchase: false },
    { kind: "improved", text: "Clearer plan options.", purchase: true },
    { kind: "fixed", text: "Exports no longer stall.", purchase: false },
    { kind: "fixed", text: "Restore Purchase works during setup." },
  ] });
  assert.deepEqual(notes.items.map(i => i.purchase ?? false), [true, true, false, true]);
  for (const text of ["Subscriptions with a free trial.", "Accessible paywall.", "Existing grandfathered access is preserved.", "Clearer renewal terms.",
    "Your first export is free.", "Improved revoked-access handling.", "New prices in more countries."]) assert.ok(isPurchaseNote(text), text);
  for (const text of ["Faster sync.", "Display settings moved.", "Folder pickers show their path.", "Trail runs export their route."]) assert.ok(!isPurchaseNote(text), text);
});

test("the fallback keeps today's What's New", () => {
  assert.equal(fallbackNotes([{ title: "Fix  export\ncrash" }]).whatsNew, "Fixes and improvements in this update:\n• Fix export crash");
});

test("the launch post groups changes by kind, or shows What's New when there are none", () => {
  const url = "https://apps.apple.com/app/id1";
  const grouped = launchMessage("Sync.md", "1.2.3", { headline: "Hi", items: [
    { kind: "fixed", text: "B" }, { kind: "new", text: "A" }, { kind: "improved", text: "C" },
  ], whatsNew: "" }, url);
  assert.equal(grouped, "# 🎉 Sync.md 1.2.3 is out\n\nHi\n\n✨ **New**\n• A\n\n🐛 **Fixed**\n• B\n\n💅 **Improved**\n• C\n\n📲 Update on the App Store: <https://apps.apple.com/app/id1>");
  assert.match(launchMessage("X", "1", { headline: "", items: [], whatsNew: "Bug fixes." }, url), /is out\n\nBug fixes\.\n\n📲/);
});

test("TestFlight and Google Play betas get the same post, only the store and link differ", () => {
  const notes = { headline: "", items: [], whatsNew: "Try the new export." };
  assert.equal(launchMessage("Vox.md", "3.1", notes, "", { joinUrl: "https://testflight.apple.com/join/abc" }),
    "# 🧪 Vox.md 3.1 beta is on TestFlight\n\nTry the new export.\n\n🧪 Join the beta on TestFlight: <https://testflight.apple.com/join/abc>");
  assert.equal(launchMessage("Vox.md", "3.1", notes, "", { store: "play", track: "open testing", joinUrl: "https://play.google.com/apps/testing/md.vox.android" }),
    "# 🧪 Vox.md 3.1 beta is on Google Play (open testing)\n\nTry the new export.\n\n🧪 Join the beta on Google Play: <https://play.google.com/apps/testing/md.vox.android>");
  assert.match(launchMessage("Vox.md", "3.1", notes, "", { store: "play", track: "internal testing" }), /on Google Play \(internal testing\)[\s\S]*🧪 Testers: update in the Play Store\.$/);
  assert.match(launchMessage("Vox.md", "3.1", notes, "", {}), /🧪 Testers: update in the TestFlight app\.$/);
});

test("a long launch post leaves out its last items, never the App Store link", () => {
  const url = "https://apps.apple.com/app/id1";
  const items = Array.from({ length: 20 }, (_, i) => ({ kind: "new" as const, text: `${i} ${"x".repeat(290)}` }));
  const post = launchMessage("App", "2.0", { headline: "h".repeat(200), items, whatsNew: "" }, url);
  assert.ok(post.length <= LAUNCH_MAX_CHARS, `${post.length} characters`);
  assert.match(post, /…and \d+ more\n\n📲 Update on the App Store: <https:\/\/apps\.apple\.com\/app\/id1>$/);
  const plain = launchMessage("App", "2.0", { headline: "", items: [], whatsNew: "w".repeat(4000) }, url);
  assert.ok(plain.length <= LAUNCH_MAX_CHARS);
  assert.match(plain, /w…\n\n📲 Update on the App Store/);
});

test("captures come only from the repo's own media commits, images first", () => {
  const body = [
    `🎬 [Demo](https://github.com/o/r/blob/${SHA}/7/a/02-demo.mp4?raw=true) (video, 3 MB)`,
    `<img src="https://github.com/o/r/blob/${SHA}/7/a/01-after.png?raw=true" width="320">`,
    `<img src="https://github.com/other/r/blob/${SHA}/7/a/evil.png?raw=true">`,
    `<img src="https://github.com/o/r/blob/${SHA}/7/../../secret.png?raw=true">`,
    `<img src="https://github.com/o/r/blob/${SHA}/7/a/01-after.png?raw=true">`,
  ].join("\n");
  assert.deepEqual(mediaRefs(body, "o", "r").map(r => `${r.kind}:${r.path}`), ["image:7/a/01-after.png", "video:7/a/02-demo.mp4"]);
});

test("summaries drop media markup", () => {
  assert.equal(summaryText(`Did it.\n\n<img src="x">\n\n\n🎬 [Demo](https://github.com/o/r/blob/${SHA}/a.mp4?raw=true)`), "Did it.\n\n🎬 [Demo]()");
});

test("UI changes launch with a Before / After pair, others with one capture", () => {
  const ref = (name: string, kind: "image" | "video" = "image") => ({ ref: SHA, path: `7/${name}`, name, kind });
  const names = (refs: ReturnType<typeof ref>[]) => launchCaptures(refs).map(c => `${c.label ?? "-"}:${c.ref.name}`);
  assert.deepEqual(names([ref("01-before-sheet.png"), ref("02-after-sheet.png"), ref("03-flow.mp4", "video")]), ["Before:01-before-sheet.png", "After:02-after-sheet.png"]);
  assert.deepEqual(names([ref("01-before-a.png"), ref("02-before-b.png"), ref("03-after-b.png"), ref("04-after-a.png")]), ["Before:01-before-a.png", "After:04-after-a.png"]);
  assert.deepEqual(names([ref("01-before-sheet.png"), ref("02-sheet.png")]), ["-:02-sheet.png"], "a lone before shot is not the result");
  assert.deepEqual(names([ref("02-after-sheet.png")]), ["-:02-after-sheet.png"]);
  assert.deepEqual(names([ref("01-before-sheet.png")]), []);
  assert.deepEqual(names([ref("01-flow.png"), ref("02-other.png")]), ["-:01-flow.png"]);
});

test("What's New translations keep only the locales asked for, without links, mentions or empty text", () => {
  const value = { translations: [
    { locale: "zh-Hans", text: " 新增：\r\n• 自动保存延迟 https://evil.example \n\n\n\n• 修复 " },
    { locale: "fr-FR", text: "Pas demandé" },
    { locale: "ja", text: "  " },
    { locale: "ko", text: "가".repeat(4000) },
  ] };
  const out = cleanTranslations(value, ["zh-Hans", "ja", "ko"]);
  assert.deepEqual(Object.keys(out), ["zh-Hans"]);
  assert.match(out["zh-Hans"], /^新增：\n• 自动保存延迟/);
  assert.doesNotMatch(out["zh-Hans"], /https|\n{3}/);
  assert.deepEqual(cleanTranslations(null, ["ja"]), {});
});
