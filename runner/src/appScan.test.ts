import assert from "node:assert/strict";
import { test } from "node:test";
import { androidIds, ascApps, homeHost, iosIds, missingFor, playApps, scanApp, scanText, type ScanDeps } from "./appScan.js";
import type { RunnerConfig } from "./config.js";

const config = { repos: {}, discordCategories: { nova: "me/nova-app" } } as unknown as RunnerConfig;
const FILES: Record<string, string> = {
  "project.yml": "settings:\n  PRODUCT_BUNDLE_IDENTIFIER: com.me.nova.tests\n  PRODUCT_BUNDLE_IDENTIFIER: com.me.nova\n",
  "android/app/build.gradle.kts": 'defaultConfig {\n  applicationId = "com.me.nova.android"\n}',
  "node_modules/x/project.yml": "PRODUCT_BUNDLE_IDENTIFIER: com.other.app\n",
  "site/index.html": '<link rel="canonical" href="https://nova.app/">',
  "site/de/index.html": '<link rel="canonical" href="https://nova.app/de/">',
  "Nova.storekit": "{}", ".argent/e2e/first-run.yaml": "", ".github/workflows/ci.yml": "",
};
const deps = (over: Partial<ScanDeps> = {}, files = FILES): ScanDeps => ({
  config,
  github: { defaultBranch: async () => "main", treePaths: async () => Object.keys(files), fileAt: async (_o: string, _r: string, _b: string, f: string) => Buffer.from(files[f]) } as ScanDeps["github"],
  appStore: async () => [{ id: "99", name: "Other", bundle: "com.other.app" }, { id: "12", name: "Nova", bundle: "com.me.nova" }],
  play: async () => [],
  discord: { at: "", sections: [{ name: "Nova", channels: [{ id: "5", name: "updates" }] }] },
  ...over,
});

test("ids are read from Xcode, XcodeGen, Gradle, Expo and Tauri files", () => {
  assert.deepEqual(iosIds('PRODUCT_BUNDLE_IDENTIFIER = "bontecou.Sync-md";\n"PRODUCT_BUNDLE_IDENTIFIER" = com.a.b;'), ["bontecou.Sync-md", "com.a.b"]);
  assert.deepEqual(iosIds('"ios": { "bundleIdentifier": "com.a.ios" }'), ["com.a.ios"]);
  assert.deepEqual(iosIds("PRODUCT_BUNDLE_IDENTIFIER = $(BASE).x;"), []);
  assert.deepEqual(androidIds("applicationId 'com.a.b'"), ["com.a.b"]);
  assert.deepEqual(androidIds('"android": { "package": "com.a.android" }'), ["com.a.android"]);
  assert.deepEqual(androidIds('{ "identifier": "com.a.tauri" }'), ["com.a.tauri"]);
});

test("a site is a page that names itself as a home page", () => {
  assert.equal(homeHost('<link href="https://a.app/" rel="canonical">'), "a.app");
  assert.equal(homeHost('<meta property="og:url" content="https://a.app">'), "a.app");
  assert.equal(homeHost('<link rel="canonical" href="https://a.app/blog/">'), null);
  assert.equal(homeHost("<title>An app's own window</title>"), null);
});

test("the store decides which id is the app's, and dependencies are left out", async () => {
  const facts = await scanApp(deps(), "me/nova-app");
  assert.equal(facts.ios?.app?.id, "12");
  assert.equal(facts.android?.app, null);
  assert.deepEqual(facts.sites, [{ host: "nova.app", path: "site/" }]);
  assert.deepEqual(facts.discord, { name: "Nova", updates: "5", overview: undefined });
  const missing = missingFor(facts, config);
  assert.deepEqual([missing.crashes, missing.parity, missing.discordOverview], [[], [], ["an #overview channel"]]);
  assert.match(scanText(facts, config), /com\.me\.nova\.android, not on Google Play yet/);
});

test("a store that can't be read is reported, not taken for a missing app", async () => {
  const facts = await scanApp(deps({ appStore: async () => { throw new Error("expired key"); } }), "me/nova-app");
  assert.equal(facts.ios?.app, undefined);
  assert.deepEqual(facts.problems, ["App Store Connect: expired key"]);
  assert.match(scanText(facts, config), /App Store Connect couldn't be read/);
});

test("an app without stores, site or tests is still scanned", async () => {
  const facts = await scanApp(deps({ discord: { at: "", sections: [] } }, { "README.md": "" }), "me/tool");
  assert.deepEqual([facts.ios, facts.android, facts.sites, facts.e2e, facts.discord], [null, null, [], 0, null]);
  assert.deepEqual(missingFor(facts, config).security, []);
  await assert.rejects(scanApp(deps(), "nova"), /Usage/);
});

test("both shapes of gplay's list are read, and an unknown answer is an error", () => {
  const app = { displayName: "Nova", packageName: "com.me.nova" };
  const want = [{ id: "com.me.nova", name: "Nova", bundle: "com.me.nova" }];
  assert.deepEqual(playApps([app]), want);
  assert.deepEqual(playApps({ apps: [app] }), want);
  assert.throws(() => playApps({ items: [] }), /wasn't readable/);
  assert.throws(() => ascApps([]), /wasn't readable/);
});
