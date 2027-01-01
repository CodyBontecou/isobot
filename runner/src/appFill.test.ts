import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { appFill, foundLine } from "./appFill.js";
import { gradleTests, iosBuild, type AppFacts } from "./appScan.js";
import { whyFailed } from "./checks.js";
import { areaOn, policyFor, type RunnerConfig } from "./config.js";
import { areaModes, describeEdit, editConfig, type FillEdit, type ManagedEdit } from "./managedEdit.js";
import { managedFoot, toggleEdit, withEdits, type ManagedSnapshot } from "./managedView.js";

const text = readFileSync(new URL("../config/isobot.json", import.meta.url), "utf8");
const parse = (s: string) => JSON.parse(s) as RunnerConfig;
const facts = (over: Partial<AppFacts> = {}): AppFacts => ({
  repo: "me/nova",
  ios: { project: "project.yml", ids: ["com.me.nova"], app: { id: "1234567890", name: "Nova", bundle: "com.me.nova" } },
  android: { project: "android/app/build.gradle.kts", ids: ["com.me.nova"], app: { id: "com.me.nova", name: "Nova", bundle: "com.me.nova" } },
  sites: [{ host: "nova.app", path: "website/public/" }], storekit: ["Nova.storekit"], e2e: 3, workflows: [],
  discord: { name: "Nova", updates: "111111111111111111" }, checks: [], code: { ios: ["App"], android: ["android"] }, problems: [], ...over,
});
const add: ManagedEdit = { kind: "add", repo: "me/nova", checks: ["swift test"] };

test("a new app gets every area the scan is enough for, in one valid change", () => {
  const fill = appFill(facts(), parse(text))!;
  assert.deepEqual(fill.modes, { crashes: "on", pricing: "watch", growth: "off", parity: "off", site: "off", discordPosts: "off" });
  const next = parse(editConfig(text, [add, fill]));
  const policy = next.repos["me/nova"];
  assert.deepEqual([policy.off, policy.watch], [["site", "growth", "parity", "discordPosts"], ["pricing"]]);
  assert.equal(next.appStore!.apps["1234567890"], "me/nova");
  assert.deepEqual(policy.siteAudit!.paths, ["website/"]);
  assert.equal(policyFor(next, "me/nova").pricing!.autonomy, "report", "pricing changes nothing until it's switched on");
  assert.equal(policyFor(next, "me/nova").parity, undefined);
  assert.ok(areaOn(next, "me/nova", "crashes"));
  // One key later, with no setup left to do.
  const on = parse(editConfig(editConfig(text, [add, fill]), [{ kind: "set", repo: "me/nova", area: "parity", mode: "on" }]));
  assert.deepEqual(policyFor(on, "me/nova").parity, { ios: ["App"], android: ["android"] });
  assert.equal(areaModes(next, "me/nova", "pricing").now, "watch");
});

test("nothing else in the config changes, and what an app already has is left alone", () => {
  const before = parse(text);
  const after = parse(editConfig(text, [add, appFill(facts(), before)!]));
  delete after.repos["me/nova"];
  delete after.appStore!.apps["1234567890"];
  assert.deepEqual(after, before);
  const c = parse(editConfig(text, [add, appFill(facts(), before)!]));
  assert.equal(appFill(facts(), c), null, "a second scan has nothing to add");
  const never = structuredClone(before);
  never.repos["me/nova"] = { never: ["parity", "crashes"] } as RunnerConfig["repos"][string];
  const fill = appFill(facts(), never)!;
  assert.deepEqual([fill.modes.parity, fill.modes.crashes, fill.appStoreId], [undefined, undefined, undefined]);
});

test("a store app that belongs to another repository is refused", () => {
  const [id, owner] = Object.entries(parse(text).appStore!.apps)[0];
  const fill: FillEdit = { kind: "fill", repo: "me/nova", blocks: {}, modes: { crashes: "on" }, appStoreId: id };
  assert.throws(() => editConfig(text, [add, fill]), new RegExp(`already ${owner}`));
});

test("an app without stores or a site adds nothing but itself", () => {
  const bare = facts({ ios: null, android: null, sites: [], e2e: 0, discord: null, code: { ios: [], android: [] } });
  assert.equal(appFill(bare, parse(text)), null);
  assert.equal(foundLine(bare), "no store app or site");
});

test("Space changes an area the scan set up, before it's saved", () => {
  const snap = { at: "", areas: [], things: [] } as ManagedSnapshot;
  const edits: ManagedEdit[] = [add, appFill(facts(), parse(text))!];
  assert.equal(withEdits(snap, edits).things[0].cells.parity!.staged, "off");
  const parity = toggleEdit(snap, edits, { repo: "me/nova", area: "parity" }).edits;
  assert.equal((parity[1] as FillEdit).modes.parity, "on");
  let pricing = edits;
  const seen = [1, 2, 3].map(() => { pricing = toggleEdit(snap, pricing, { repo: "me/nova", area: "pricing" }).edits; return (pricing[1] as FillEdit).modes.pricing; });
  assert.deepEqual(seen, ["off", "on", "watch"]);
  assert.deepEqual(toggleEdit(snap, edits, { repo: "me/nova", area: "builds" }).edits, [], "taking the app back takes its setup too");
  assert.match(describeEdit(edits[1]), /on: crashes; only watching: pricing; set up but off: /);
  assert.ok(managedFoot({ mode: "apps", staged: 2 }, 80));
});

test("the iOS build comes from the project's own name and scheme", () => {
  assert.match(iosBuild("project.yml", "name: Nova\n", [])!, /^PATH=.* xcodegen --quiet && xcodebuild build -project Nova\.xcodeproj -scheme Nova /);
  assert.match(iosBuild("apps/ios/project.yml", "name: Nova # app\n", [])!, /^cd apps\/ios && /);
  const scheme = (n: string) => `a/My App.xcodeproj/xcshareddata/xcschemes/${n}.xcscheme`;
  assert.match(iosBuild("a/My App.xcodeproj/project.pbxproj", "", [scheme("Nova Tests"), scheme("NovaMac"), scheme("Nova")])!, /-project 'a\/My App\.xcodeproj' -scheme Nova /);
  assert.match(iosBuild("Nova.xcodeproj/project.pbxproj", "", [])!, /-scheme Nova /);
  assert.equal(iosBuild("apps/mobile/app.json", "{}", []), null);
  assert.equal(iosBuild("src-tauri/gen/apple/project.yml", "name: x", []), null);
});

test("an Android app below the top gets its own Gradle tests", () => {
  assert.match(gradleTests("apps/android/app/build.gradle.kts", ["apps/android/gradlew"])!, /^cd apps\/android && \.\/gradlew .* test$/);
  assert.equal(gradleTests("android/app/build.gradle.kts", ["android/gradlew"]), null, "guessChecks has this one");
  assert.equal(gradleTests("src-tauri/gen/android/app/build.gradle.kts", ["src-tauri/gen/android/gradlew"]), null);
  assert.equal(gradleTests("apps/android/app/build.gradle", []), null);
});

test("a failed command says why, not just that it failed", () => {
  assert.equal(whyFailed("error: the command failed with exit code 0\nApp/A.swift:3: error: cannot find 'x'\n** BUILD FAILED **"), "App/A.swift:3: error: cannot find 'x'");
  assert.equal(whyFailed("* What went wrong:\nCould not determine the dependencies.\n> SDK location not found.\n\nBUILD FAILED in 5s"), "Could not determine the dependencies. > SDK location not found.");
  assert.equal(whyFailed("one\ntwo\n"), "two");
});
