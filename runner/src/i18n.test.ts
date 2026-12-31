import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AndroidResource, CatalogResource, I18nTrain, JsonResource, androidEscape, androidPlurals, androidQualifier, checkPlural, checkTranslation, cldrPlurals,
  codeOf, findResources, generated, jsonStyle, memberSpans, ownTooling, jsonLocaleName, tokens, xcodeJson, type I18nDeps, type TranslateInput, type Translation,
} from "./i18n.js";

test("tokens and checkTranslation keep placeholders, markup and ICU arguments", () => {
  assert.deepEqual(tokens("%lld items in %@"), ["%@", "%lld"]);
  assert.equal(checkTranslation("%lld items in %@", "%@ には %lld 件", "ja"), null, "order may change");
  assert.match(checkTranslation("%lld items", "items", "de")!, /placeholders differ/);
  assert.equal(checkTranslation("Hello {name}", "Hallo {name}", "de"), null);
  assert.match(checkTranslation("Hello {name}", "Hallo {nom}", "de")!, /placeholders/);
  assert.equal(checkTranslation("{count, plural, one {# day} other {# days}}", "{count, plural, one {# Tag} other {# Tage}}", "de"), null);
  assert.equal(checkTranslation("Open <b>Settings</b>", "Öffne <b>Einstellungen</b>", "de"), null);
  assert.match(checkTranslation("Open <b>Settings</b>", "Öffne Einstellungen", "de")!, /placeholders/);
  assert.equal(checkTranslation("Open ${applicationName}", "${applicationName} öffnen", "de"), null);
  assert.equal(checkTranslation("%1$@ of %2$@", "%2$@ の %1$@", "ja"), null);
  assert.equal(checkTranslation("Save", "", "de"), "empty");
});

test("checkPlural wants the language's categories and only valid ones", () => {
  const src = { one: "%lld gap", other: "%lld gaps" };
  assert.equal(checkPlural(src, { one: "%lld Lücke", other: "%lld Lücken" }, "de"), null);
  assert.match(checkPlural(src, { other: "%lld Lücken" }, "de")!, /"one" missing/);
  assert.equal(checkPlural(src, { other: "%lld 件" }, "ja"), null);
  assert.match(checkPlural(src, { one: "x", other: "%lld 件" }, "ja")!, /isn't a ja category/);
  assert.match(checkPlural(src, { one: "%lld", few: "%lld", other: "%lld" }, "ru")!, /"many" missing/);
  assert.equal(checkPlural(src, { one: "une lacune", many: "%lld lacunes", other: "%lld lacunes" }, "fr"), null, "one may drop the number");
});

const CATALOG = `{
  "sourceLanguage" : "en",
  "strings" : {
    "%lld gap(s)" : {
      "localizations" : {
        "en" : { "variations" : { "plural" : { "one" : { "stringUnit" : { "state" : "translated", "value" : "%lld gap" } }, "other" : { "stringUnit" : { "state" : "translated", "value" : "%lld gaps" } } } } }
      }
    },
    "Done" : {
      "localizations" : { "de" : { "stringUnit" : { "state" : "translated", "value" : "Fertig" } }, "fr" : { "stringUnit" : { "state" : "needs_review", "value" : "Fini" } } }
    },
    "Obsidian" : { "shouldTranslate" : false },
    "Old" : { "extractionState" : "stale" },
    "Open %@" : { "comment" : "Opens a vault" }
  },
  "version" : "1.0"
}`;

test("Android plurals list exactly CLDR's categories, each keeping the number", () => {
  assert.deepEqual(cldrPlurals("es"), ["one", "many", "other"]);
  assert.deepEqual(cldrPlurals("da"), ["one", "other"]);
  assert.deepEqual(cldrPlurals("id"), ["other"]);
  assert.deepEqual(cldrPlurals("ar"), ["zero", "one", "two", "few", "many", "other"]);
  const src = { one: "Updated %1$s minute ago", other: "Updated %1$s minutes ago" };
  const es = cldrPlurals("es");
  assert.equal(checkPlural(src, { one: "Hace %1$s minuto", many: "Hace %1$s minutos", other: "Hace %1$s minutos" }, "es", es), null);
  assert.match(checkPlural(src, { one: "Hace %1$s minuto", other: "Hace %1$s minutos" }, "es", es)!, /"many" missing/);
  assert.match(checkPlural(src, { one: "Hace un minuto", many: "Hace %1$s minutos", other: "Hace %1$s minutos" }, "es", es)!, /one: placeholders differ/,
    "Android counts the arguments of every form");
  assert.match(checkTranslation("No history\\nyet", "Ei historiaa vielä", "fi")!, /line breaks differ/);
});

test("CatalogResource finds what's missing or needs review, writes translations in Xcode's layout", () => {
  const c = new CatalogResource("App/Localizable.xcstrings", CATALOG);
  assert.deepEqual(c.languages, ["de", "fr"]);
  assert.deepEqual(c.gaps("de").map(g => g.key), ["%lld gap(s)", "Open %@"]);
  assert.deepEqual(c.gaps("fr").map(g => g.key), ["%lld gap(s)", "Done", "Open %@"], "needs_review is retranslated");
  assert.deepEqual(c.gaps("de")[0].plural, { one: "%lld gap", other: "%lld gaps" });
  assert.equal(c.gaps("de")[1].comment, "Opens a vault");
  assert.deepEqual(c.glossary("de", 10), [{ source: "Done", target: "Fertig" }]);
  c.apply("de", [{ key: "Open %@", value: "%@ öffnen" }, { key: "%lld gap(s)", plural: { one: "%lld Lücke", other: "%lld Lücken" } }]);
  c.apply("ar", [{ key: "Done", value: "تم" }]);
  assert.deepEqual(c.gaps("de"), []);
  const out = c.serialize();
  assert.ok(out.startsWith('{\n  "sourceLanguage" : "en",\n  "strings" : {\n    "%lld gap(s)" : {'));
  assert.match(out, /"Open %@" : \{\n      "comment" : "Opens a vault",\n      "localizations" : \{\n        "de" : \{\n          "stringUnit" : \{\n            "state" : "translated",\n            "value" : "%@ öffnen"\n/);
  // A new language sorts in among the others; the source language stays first.
  assert.ok(out.indexOf('"ar" : {') < out.indexOf('"de" : {\n          "stringUnit" : {\n            "state" : "translated",\n            "value" : "Fertig"'));
  assert.ok(!out.endsWith("\n"));
  assert.deepEqual(JSON.parse(out).strings["%lld gap(s)"].localizations.de.variations.plural.one.stringUnit.value, "%lld Lücke");
  assert.equal(xcodeJson("a/b", 0), '"a\\/b"', "Xcode escapes slashes");
  assert.equal(xcodeJson("a/b", 0, jsonStyle('{\n  "x": "c/d"\n}')), '"a/b"', "a file that doesn't escape them");

});

test("Android: strings across files, translations found in any file, new ones beside their source", () => {
  const strings = `<resources>\n  <string name="app_name" translatable="false">GitSync</string>\n  <string name="save">Save</string>\n</resources>\n`;
  const account = `<resources>\n  <string name="greet">Hi %1$s</string>\n</resources>\n`;
  // German keeps "greet" in a differently named file: it counts, and isn't duplicated.
  const deOther = `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <string name="greet">Hallo %1$s</string>\n</resources>\n`;
  const a = new AndroidResource("app/src/main/res/values", new Map([["strings.xml", strings], ["account_strings.xml", account]]),
    new Map([["de", new Map([["other.xml", deOther]])]]), ["de"]);
  assert.deepEqual(a.gaps("de", new Set()).map(g => g.key), ["save"]);
  assert.deepEqual(a.gaps("de", new Set(["greet"])).map(g => g.key), ["save", "greet"]);
  assert.deepEqual(a.gaps("fr", new Set()).map(g => g.key), ["save", "greet"]);
  const de = a.apply("de", [{ key: "save", value: "Speichern" }, { key: "greet", value: "Hallo %1$s, l'ami" }]);
  assert.deepEqual([...de.keys()].sort(), ["other.xml", "strings.xml"], "greet replaced where it was; save added beside its source");
  assert.match(de.get("other.xml")!, /<string name="greet">Hallo %1\$s, l\\'ami<\/string>/);
  assert.match(de.get("strings.xml")!, /^<\?xml[\s\S]*<string name="save">Speichern<\/string>\n<\/resources>\n$/);
  const fr = a.apply("fr", [{ key: "greet", value: "Salut %1$s" }]);
  assert.deepEqual([...fr.keys()], ["account_strings.xml"]);
  assert.ok(generated("<!-- Generated from the canonical Apple catalog by tools/x.py. -->\n<resources>"));
  assert.ok(!generated("<resources>\n  <!-- the settings screen -->"));
  assert.equal(androidEscape("@home l'x \\'y"), "\\@home l\\'x \\'y");
  assert.equal(androidQualifier("zh-Hans", ["b+zh+Hans"]), "b+zh+Hans");
  assert.equal(androidQualifier("he", ["iw"]), "iw");
  assert.equal(androidQualifier("he", []), "iw");
  assert.equal(androidQualifier("pt-BR"), "pt-rBR");
  assert.equal(codeOf("b+zh+Hant"), "zh-Hant");
  assert.equal(codeOf("in"), "id");
  assert.equal(codeOf("night"), null);
});

test("Android: plurals are translated and written, strings with no words are copied as they are", () => {
  const strings = `<resources>\n  <string name="sep">", "</string>\n  <string name="save">Save</string>\n  <plurals name="mins">\n    <item quantity="one">%1$s minute</item>\n    <item quantity="other">%1$s minutes</item>\n  </plurals>\n  <plurals name="fixed" translatable="false">\n    <item quantity="other">x</item>\n  </plurals>\n</resources>\n`;
  const redesign = `<resources>\n  <string name="count">11</string>\n</resources>\n`;
  const de = `<resources>\n    <string name="save">Speichern</string>\n    <plurals name="mins">\n        <item quantity="one">%1$s Minute</item>\n        <item quantity="other">alt</item>\n    </plurals>\n</resources>\n`;
  assert.deepEqual([...androidPlurals(strings)], [["mins", { one: "%1$s minute", other: "%1$s minutes" }]], "translatable=false is left out");
  const a = new AndroidResource("res/values", new Map([["strings.xml", strings], ["redesign.xml", redesign]]), new Map([["de", new Map([["strings.xml", de]])]]), ["de"]);
  assert.deepEqual(a.gaps("de", new Set()), [], "de has the plural already");
  assert.deepEqual(a.gaps("de", new Set(["mins"])).map(g => [g.key, g.plural]), [["mins", { one: "%1$s minute", other: "%1$s minutes" }]], "a stale plural comes back");
  assert.deepEqual(a.gaps("fr", new Set()).map(g => g.key), ["save", "mins"]);
  assert.deepEqual(a.copies("de", new Set()), [{ key: "sep", value: '", "', verbatim: true }, { key: "count", value: "11", verbatim: true }]);
  assert.ok(a.sources.mins, "plurals are in the stale-source ledger");

  const out = a.apply("de", [...a.copies("de", new Set()), { key: "mins", plural: { other: "%1$s Minuten", one: "%1$s Minute" } }]);
  assert.match(out.get("strings.xml")!, /<plurals name="mins">\n        <item quantity="one">%1\$s Minute<\/item>\n        <item quantity="other">%1\$s Minuten<\/item>\n    <\/plurals>/, "replaced where it was, in CLDR order");
  assert.equal(out.get("strings.xml")!.match(/<plurals/g)!.length, 1);
  assert.match(out.get("strings.xml")!, /    <string name="sep">", "<\/string>\n<\/resources>\n$/, "copied unescaped, appended");
  assert.match(out.get("redesign.xml")!, /<string name="count">11<\/string>/, "beside its source file");
  const fr = a.apply("fr", [{ key: "mins", plural: { one: "%1$s minute", many: "%1$s de minutes", other: "%1$s minutes" } }]);
  assert.match(fr.get("strings.xml")!, /^<\?xml[\s\S]*    <plurals name="mins">\n        <item quantity="one">%1\$s minute<\/item>\n        <item quantity="many">%1\$s de minutes<\/item>/);
});

test("JSON messages: nested gaps, stale keys, new files ordered like English", () => {
  const en = { nav: { home: "Home", docs: "Docs" }, hero: { title: "Notes from {app}", url: "https://x.y" }, list: ["One", "Two"] };
  const de = { nav: { home: "Start" } };
  const j = new JsonResource("site/locales/en.json", JSON.stringify(en), new Map([["de", de]]), ["de"]);
  assert.deepEqual(j.gaps("de", new Set()).map(g => g.key.replaceAll("\u0000", ".")), ["nav.docs", "hero.title", "list.0", "list.1"]);
  const out = j.apply("de", [{ key: "nav\u0000docs", value: "Doku" }, { key: "list\u00000", value: "Eins" }], "  ");
  assert.deepEqual(JSON.parse(out), { nav: { home: "Start", docs: "Doku" }, list: ["Eins"] });
  const fr = j.apply("fr", [{ key: "hero\u0000title", value: "Notes de {app}" }, { key: "nav\u0000home", value: "Accueil" }], "  ");
  assert.deepEqual(Object.keys(JSON.parse(fr)), ["nav", "hero"], "English's key order");
  assert.equal(jsonLocaleName("pt-BR", ["de", "pt-br", "zh-hans"]), "pt-br");
  assert.equal(jsonLocaleName("pt-BR", ["de", "pt-BR"]), "pt-BR");
});

test("findResources skips build output and docs", () => {
  const found = findResources([
    "App/Localizable.xcstrings", "build/App/Localizable.xcstrings", "docs/x/Localizable.xcstrings",
    "android/app/src/main/res/values/strings.xml", "android/app/src/main/res/values-de/strings.xml", "android/app/src/main/res/values-night/strings.xml",
    "website/locales/en.json", "website/locales/de.json", "website/locales/pt-BR.json", "node_modules/x/locales/en.json",
  ]);
  assert.deepEqual(found.catalogs, ["App/Localizable.xcstrings"]);
  assert.deepEqual(found.android, [{ dir: "android/app/src/main/res", sources: ["android/app/src/main/res/values/strings.xml"], folders: ["de"],
    files: ["android/app/src/main/res/values-de/strings.xml", "android/app/src/main/res/values-night/strings.xml"] }], "values-night isn't a language");
  assert.deepEqual(found.json, [{ dir: "website/locales", source: "website/locales/en.json", names: ["de", "pt-BR"] }]);
});

function fakes(files: Record<string, string>, translate: (input: TranslateInput) => Translation[], limits: { chunksPerRun?: number } = {}, gate?: I18nDeps["gate"]) {
  const cursors = new Map<string, string>();
  const commits: { branch: string; files: { path: string; content: string }[] }[] = [];
  const issues: { title: string; body: string; labels: string[] }[] = [];
  const merged: number[] = [];
  const closed: number[] = [];
  let ci: "pending" | "success" | "failure" = "pending";
  const github = {
    defaultBranch: async () => "main",
    compare: async () => ({ head: "base-sha" }),
    treePaths: async () => Object.keys(files),
    fileAt: async (_o: string, _r: string, _ref: string, f: string) => { if (!(f in files)) throw new Error("404"); return Buffer.from(files[f]); },
    commitFiles: async (_o: string, _r: string, branch: string, _b: string, _m: string, f: { path: string; content: string }[]) => { commits.push({ branch, files: f }); return "head-sha"; },
    createPull: async () => ({ number: 42 }),
    ciState: async () => ci,
    merge: async (_o: string, _r: string, n: number) => { merged.push(n); return "merge-sha"; },
    closePull: async (_o: string, _r: string, n: number) => { closed.push(n); },
    openIssues: async () => [],
    createIssue: async (_o: string, _r: string, title: string, body: string, labels: string[]) => { issues.push({ title, body, labels }); return { number: 7 }; },
  };
  const calls: TranslateInput[] = [];
  const train = new I18nTrain({
    config: { i18n: { languages: ["de", "ja"], chunkSize: 2, ...limits }, labels: { ready: "isobot:ready", auto: "isobot:auto" } },
    github: github as unknown as I18nDeps["github"],
    store: { cursor: k => cursors.get(k) ?? null, setCursor: (k, v) => { cursors.set(k, v); }, deleteCursor: k => { cursors.delete(k); }, cursorsWithPrefix: p => [...cursors].filter(([key]) => key.startsWith(p)).map(([key, value]) => ({ key, value })), event: () => undefined } as I18nDeps["store"],
    repos: () => ["me/app"],
    translate: async input => { calls.push(input); return translate(input); },
    notify: async () => undefined,
    gate,
    now: () => new Date("2026-12-05T02:00:00"),
  });
  return { train, commits, issues, merged, closed, calls, cursors, setCi: (s: typeof ci) => { ci = s; } };
}

test("the train translates in chunks, drops translations that fail the checks, opens one PR and merges it on green", async () => {
  const en = { a: "Save", b: "Open {name}", c: "Close", d: "Delete %@" };
  const f = fakes({ "site/locales/en.json": JSON.stringify(en), "site/locales/de.json": JSON.stringify({ a: "Speichern" }) }, input =>
    input.items.map(i => ({ key: i.key, value: i.key === "b" && input.lang === "ja" ? "開く" : `[${input.lang}] ${i.source}` })));
  const { repo, pr } = await f.train.tick();
  assert.deepEqual([repo, pr], ["me/app", 42]);
  assert.equal(f.calls.length, 4, "de: 3 strings in chunks of 2, ja: 4 in chunks of 2");
  assert.ok(f.calls.every(c => c.items.length <= 2));
  assert.equal(f.calls[0].lang, "de", "the language closest to done goes first");
  const written = Object.fromEntries(f.commits[0].files.map(x => [x.path, JSON.parse(x.content)]));
  assert.deepEqual(written["site/locales/de.json"], { a: "Speichern", b: "[de] Open {name}", c: "[de] Close", d: "[de] Delete %@" });
  assert.equal(written["site/locales/ja.json"].b, undefined, "lost its {name}: dropped");
  assert.equal(written["site/locales/ja.json"].a, "[ja] Save");
  assert.equal(f.issues.length, 1, "ja is new to the site: an issue to wire it in");
  assert.match(f.issues[0].title, /offer 1 more languages/);
  assert.deepEqual(f.issues[0].labels, ["isobot:ready", "isobot:auto"]);
  assert.deepEqual(f.train.report("me/app"), { at: new Date("2026-12-05T02:00:00").toISOString(), missing: 7, translated: 6, dropped: 1, pr: 42 });

  assert.deepEqual(await f.train.tick(), { repo: null, pr: null }, "one run a night, and none while its PR is open");
  f.setCi("success");
  await f.train.tick();
  assert.deepEqual(f.merged, [42]);
  assert.equal(f.cursors.get("i18n:open:me/app"), undefined);
  // Asked again (a second file filed nothing new): the issue is filed once.
  await f.train.tick(true);
  assert.equal(f.issues.length, 1);
});

test("the train closes a PR whose CI fails, and files a setup issue for a repo with nothing to translate", async () => {
  const f = fakes({ "site/locales/en.json": '{"a":"Save"}' }, input => input.items.map(i => ({ key: i.key, value: "X" })));
  await f.train.tick();
  f.setCi("failure");
  await f.train.tick();
  assert.deepEqual(f.closed, [42]);
  assert.equal(f.train.paused("me/app"), false, "one failure");
  f.cursors.delete("i18n:day:me/app");
  f.setCi("pending");
  await f.train.tick();
  f.setCi("failure");
  await f.train.tick();
  assert.equal(f.train.paused("me/app"), true, "two in a row: paused");
  f.cursors.delete("i18n:day:me/app");
  assert.deepEqual(await f.train.tick(), { repo: null, pr: null });
  f.cursors.set("i18n:ledger:site/locales/en.json:me/other-app", "{}");
  assert.ok(f.cursors.has("i18n:ledger:site/locales/en.json:me/app"));
  f.train.resume("me/App");
  assert.deepEqual([...f.cursors.keys()].filter(k => k.startsWith("i18n:ledger:")), ["i18n:ledger:site/locales/en.json:me/other-app"],
    "translations fixed by hand during the pause aren't overwritten as stale");
  assert.equal(f.train.paused("me/app"), false);
  const g = fakes({ "src/App.tsx": "x" }, () => []);
  await g.train.tick();
  assert.equal(g.issues.length, 1);
  assert.match(g.issues[0].title, /set up localization \(2 languages\)/);
  assert.match(g.issues[0].body, /<!-- isobot:i18n:setup -->/);
  await g.train.tick(true);
  assert.equal(g.issues.length, 1, "once");
});

test("a PR its repository's train checks cover merges only once they pass, and closes when they fail", async () => {
  let gate: "running" | "pass" | "fail" = "running";
  const asked: string[] = [];
  const f = fakes({ "site/locales/en.json": '{"a":"Save"}' }, input => input.items.map(i => ({ key: i.key, value: "X" })), {}, {
    check: async (_o, _r, pr, train) => { asked.push(`${train}#${pr.number}@${pr.sha}`); return gate === "fail" ? { state: "fail", seconds: 46, summary: "tests failed" } : { state: gate }; },
  });
  await f.train.tick();
  f.setCi("success");
  await f.train.tick();
  assert.deepEqual(f.merged, [], "CI is green, the train checks still run");
  assert.deepEqual(asked, ["i18n#42@head-sha", "i18n#42@head-sha"], "asked from the first look, beside CI");
  gate = "pass";
  await f.train.tick();
  assert.deepEqual(f.merged, [42]);

  f.cursors.delete("i18n:day:me/app");
  await f.train.tick(true);
  gate = "fail";
  await f.train.tick();
  assert.deepEqual(f.closed, [42]);
  assert.equal(f.cursors.get("i18n:fails:me/app"), "1", "counts toward pausing the repo");
});

test("a catalog with its own tooling isn't written; a builder issue adds its languages", async () => {
  const en = { metadata: { locale: "en", status: "source" }, allow_identical: ["s_1"], strings: { s_1: "Vox.md", s_2: "Record" } };
  const de = { metadata: { locale: "de", status: "requires-human-review", source: "machine" }, strings: { s_1: "Vox.md", s_2: "Aufnehmen" } };
  const f = fakes({ "website-content/locales/en.json": JSON.stringify(en), "website-content/locales/de.json": JSON.stringify(de) }, () => { throw new Error("no model calls"); });
  assert.equal(ownTooling(en), true);
  assert.equal(ownTooling({ nav: { home: "Home" } }), false);
  const { pr } = await f.train.tick();
  assert.equal(pr, null);
  assert.equal(f.calls.length, 0);
  assert.equal(f.issues.length, 1);
  assert.match(f.issues[0].body, /own tooling/);
  assert.match(f.issues[0].body, /Japanese \(`ja`\)/);
});

test("a catalog rewrite touches only the entries it translated, whatever the file's style", () => {
  // Numeric keys (JavaScript would move "5" first), a one-line entry, ": " separators, unescaped slashes.
  const text = '{\n  "sourceLanguage": "en",\n  "strings": {\n    "": {},\n    "5": {\n      "localizations": {\n        "de": {"stringUnit":{"state":"translated","value":"5"}}\n      }\n    },\n' +
    '    "A/B \\"x\\"": {},\n    "Save": {\n      "comment": "button"\n    }\n  },\n  "version": "1.0"\n}\n';
  const c = new CatalogResource("x.xcstrings", text);
  assert.deepEqual(c.gaps("de").map(g => g.key), ["A/B \"x\"", "Save"]);
  c.apply("de", [{ key: "Save", value: "Sichern/Speichern" }]);
  const out = c.serialize();
  assert.equal(out, text.replace('"comment": "button"\n    }', '"comment": "button",\n      "localizations": {\n        "de": {\n          "stringUnit": {\n            "state": "translated",\n            "value": "Sichern/Speichern"\n          }\n        }\n      }\n    }'));
  assert.equal(new CatalogResource("x.xcstrings", text).serialize(), text, "nothing changed: same bytes");
  assert.deepEqual([...memberSpans(text, text.indexOf("{")).keys()], ["sourceLanguage", "strings", "version"]);
});

test("a night's budget counts strings, not calls", async () => {
  const en = { a: "Save", b: "Open", c: "Close", d: "Delete" };
  const f = fakes({ "locales/en.json": JSON.stringify(en), "locales/de.json": JSON.stringify({ a: "Speichern", b: "Öffnen", c: "Schließen" }) },
    input => input.items.map(i => ({ key: i.key, value: `[${input.lang}] ${i.source}` })), { chunksPerRun: 1 });
  await f.train.tick();
  // Budget 2 strings: German's single leftover, then nothing that fits (Japanese's first chunk is 2).
  assert.deepEqual(f.calls.map(c => [c.lang, c.items.length]), [["de", 1]]);
});

test("the train finishes an Android locale: plurals with the language's exact categories, wordless strings copied", async () => {
  const res = "app/src/main/res";
  const f = fakes({
    [`${res}/values/strings.xml`]: `<resources>\n  <string name="save">Save</string>\n  <string name="sep">", "</string>\n  <plurals name="mins">\n    <item quantity="one">%1$s minute</item>\n    <item quantity="other">%1$s minutes</item>\n  </plurals>\n</resources>\n`,
    [`${res}/values-de/strings.xml`]: `<resources>\n    <string name="save">Speichern</string>\n</resources>\n`,
  }, input => input.items.map(i => i.plural
    // The model adds a category German doesn't have: it's left out, not the whole translation.
    ? { key: i.key, plural: (input.lang === "de" ? { zero: "keine", one: "%1$s Minute", other: "%1$s Minuten" } : { other: "%1$s 分" }) as Record<string, string> }
    : { key: i.key, value: `[${input.lang}] ${i.source}` }), { chunksPerRun: 10 });
  const { pr } = await f.train.tick();
  assert.equal(pr, 42);
  assert.deepEqual(f.calls.map(c => [c.lang, c.pluralCategories]), [["de", ["one", "other"]], ["ja", ["other"]]]);
  const written = Object.fromEntries(f.commits[0].files.map(x => [x.path, x.content]));
  const de = written[`${res}/values-de/strings.xml`];
  assert.match(de, /<string name="sep">", "<\/string>/);
  assert.match(de, /<plurals name="mins">\n        <item quantity="one">%1\$s Minute<\/item>\n        <item quantity="other">%1\$s Minuten<\/item>\n    <\/plurals>/);
  assert.doesNotMatch(de, /zero/);
  const ja = written[`${res}/values-ja/strings.xml`];
  assert.match(ja, /<string name="sep">", "<\/string>/, "a new language gets the copies with its first translations");
  assert.match(ja, /<plurals name="mins">\n        <item quantity="other">%1\$s 分<\/item>\n    <\/plurals>/);
  assert.equal(f.train.report("me/app")!.missing, 5, "de: the plural and the copy; ja: all three");
});

test("a language the app doesn't have yet isn't started with copies alone", async () => {
  const res = "app/src/main/res";
  const f = fakes({
    [`${res}/values/strings.xml`]: `<resources>\n  <string name="save">Save</string>\n  <string name="n">11</string>\n</resources>\n`,
    [`${res}/values-de/strings.xml`]: `<resources>\n    <string name="save">Speichern</string>\n</resources>\n`,
  }, () => { throw new Error("model down"); });
  await f.train.tick().catch(() => undefined);
  const files = f.commits[0]?.files.map(x => x.path) ?? [];
  assert.deepEqual(files, [`${res}/values-de/strings.xml`], "de's copy goes in; ja waits for real translations");
});
