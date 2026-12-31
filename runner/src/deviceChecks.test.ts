import assert from "node:assert/strict";
import { test } from "node:test";
import { changedTests, DEVICE_INSTALL_TIMEOUT_MS, DEVICE_TEST_TIMEOUT_MS, deviceFeedback, deviceSection, failureSummary, formatDeviceRuns, parseDeviceChecks, physicalOnlyTest, runDeviceTests, runnableChecks, testCommand, testPlatform, unsafeTest } from "./deviceChecks.js";

const TEST = `# Export: All Time previews
version: 2
requires:
  platform: ios
steps:
  - launch:
      ios:
        app: com.example.app
  - tool: await-ui-element
    args:
      condition: visible
      selector:
        identifier: export_preview
`;

test("parseDeviceChecks keeps well-formed checks and reads anything unclear as physical", () => {
  assert.deepEqual(parseDeviceChecks([
    { check: "Preview opens after All Time", platform: "ios", physical: false },
    { check: "Real Health history loads", platform: "ios" },
    { check: "Saved after force-stop", platform: "android", physical: false },
    { check: "  " },
    "nonsense",
  ]), [
    { check: "Preview opens after All Time", platform: "ios", physical: false },
    { check: "Real Health history loads", platform: "ios", physical: true },
    { check: "Saved after force-stop", platform: "android", physical: false },
  ]);
  assert.deepEqual(parseDeviceChecks(undefined), []);
});

test("runnableChecks keeps simulator checks on platforms the job has", () => {
  const checks = parseDeviceChecks([
    { check: "a", platform: "ios", physical: false },
    { check: "b", platform: "android", physical: false },
    { check: "c", platform: "ios", physical: true },
    { check: "d", platform: "web", physical: false },
  ]);
  assert.deepEqual(runnableChecks(checks, ["ios"]).map(c => c.check), ["a"]);
  assert.deepEqual(runnableChecks(checks, ["ios", "android"]).map(c => c.check), ["a", "b"]);
  assert.deepEqual(runnableChecks(checks, []), []);
});

test("changedTests takes the change's own e2e tests with argent-safe names", () => {
  assert.deepEqual(changedTests([
    { path: ".argent/e2e/export-all-time.yaml" },
    { path: ".argent/e2e/ios/nested_test.yaml" },
    { path: ".argent/e2e/suite/suite.config.yaml" },
    { path: ".argent/e2e/fixtures/data.yaml" },
    { path: ".argent/e2e/bad name.yaml" },
    { path: ".argent/e2e/$(touch x).yaml" },
    { path: ".argent/flows/old.yaml" },
    { path: "src/app.ts" },
  ]), [".argent/e2e/export-all-time.yaml", ".argent/e2e/ios/nested_test.yaml"]);
});

test("testPlatform reads requires: in block and flow style", () => {
  assert.equal(testPlatform(TEST), "ios");
  assert.equal(testPlatform("version: 2\nrequires: { platform: android }\nsteps: []\n"), "android");
  assert.equal(testPlatform("version: 2\nrequires:\n  platform: chromium\n"), null);
  assert.equal(testPlatform("version: 2\nsteps: []\n"), null);
});

test("unsafeTest refuses steps that would leave the sandbox or reach another device", () => {
  assert.equal(unsafeTest(TEST), null);
  assert.equal(unsafeTest("# a script: comment is fine\n" + TEST), null);
  assert.match(unsafeTest(`${TEST}  - script: ./x.sh\n`)!, /script/);
  assert.match(unsafeTest(`${TEST}  - { script: ./x.sh }\n`)!, /script/);
  assert.match(unsafeTest(`${TEST}  - run: other\n`)!, /run/);
  assert.match(unsafeTest(`${TEST}  - tool: e2e-execute\n`)!, /another e2e test/);
  assert.match(unsafeTest(`${TEST}  - tool: screenshot\n    args:\n      udid: OWNER-PHONE\n`)!, /device/);
});

test("testCommand runs on the job's own device variable", () => {
  assert.equal(testCommand(".argent/e2e/a.yaml", "android", "/tmp/o"),
    `argent e2e run '.argent/e2e/a.yaml' --platform android --device "$ANDROID_SERIAL" --output '/tmp/o'`);
});

test("runDeviceTests runs safe tests and refuses the rest without running them", async () => {
  const files: Record<string, string> = {
    ".argent/e2e/ok.yaml": TEST,
    ".argent/e2e/fails.yaml": TEST,
    ".argent/e2e/sneaky.yaml": `${TEST}  - script: ./x.sh\n`,
    ".argent/e2e/droid.yaml": TEST.replace("platform: ios", "platform: android"),
  };
  const ran: string[] = [];
  const runs = await runDeviceTests([".argent/e2e/ok.yaml", ".argent/e2e/fails.yaml", ".argent/e2e/sneaky.yaml", ".argent/e2e/droid.yaml", ".argent/e2e/gone.yaml"], {
    workspace: "/w", platforms: ["ios"], out: "/tmp/o",
    read: file => { if (!(file in files)) throw new Error("ENOENT"); return files[file]; },
    run: async command => {
      ran.push(command);
      const ok = !command.includes("fails");
      return { configured: true, passed: ok, results: [{ command, ok, output: ok ? "2 passed" : "step 1 failed: export_preview not visible" }] };
    },
  });
  assert.equal(ran.length, 2);
  assert.deepEqual(runs.map(r => [r.test, r.ok, r.refused ?? null]), [
    [".argent/e2e/ok.yaml", true, null],
    [".argent/e2e/fails.yaml", false, null],
    [".argent/e2e/sneaky.yaml", false, "it has a `script:` step"],
    [".argent/e2e/droid.yaml", false, "this repository has no android job device"],
  ]);
  const text = formatDeviceRuns(runs);
  assert.match(text, /runner's, not the builder's/);
  assert.match(text, /❌ `\.argent\/e2e\/fails\.yaml`[\s\S]*export_preview not visible/);
});

test("runDeviceTests refuses physical-phone tests (ios-device-*) instead of failing them on a simulator", async () => {
  assert.equal(physicalOnlyTest(".argent/e2e/ios-device-route-side-rail.yaml"), true);
  assert.equal(physicalOnlyTest(".argent/e2e/qa/ios-device-x.yaml"), true);
  assert.equal(physicalOnlyTest(".argent/e2e/ios-route-side-rail.yaml"), false);
  const ran: string[] = [];
  const runs = await runDeviceTests([".argent/e2e/ios-device-route-side-rail.yaml", ".argent/e2e/ios-route-side-rail.yaml"], {
    workspace: "/w", platforms: ["ios"], out: "/tmp/o", install: { ios: "make install-ios" },
    read: () => TEST,
    run: async command => { ran.push(command.split(" ").slice(0, 4).join(" ")); return { configured: true, passed: true, results: [{ command, ok: true, output: "passed" }] }; },
  });
  assert.deepEqual(ran, ["make install-ios", "argent e2e run '.argent/e2e/ios-route-side-rail.yaml'"]);
  assert.equal(runs[0].ok, false);
  assert.match(runs[0].refused ?? "", /physical phone/);
  assert.equal(runs[1].ok, true);
});

test("runDeviceTests installs the app once per platform before its tests, and skips them when the install fails", async () => {
  const files: Record<string, string> = {
    ".argent/e2e/a.yaml": TEST,
    ".argent/e2e/b.yaml": TEST,
    ".argent/e2e/droid.yaml": TEST.replace("platform: ios", "platform: android"),
  };
  const ran: string[] = [];
  const runs = await runDeviceTests(Object.keys(files), {
    workspace: "/w", platforms: ["ios", "android"], out: "/tmp/o",
    install: { ios: "make install-ios", android: "make install-android" },
    read: file => files[file],
    run: async (command, platform) => {
      ran.push(`${platform}: ${command.split(" ").slice(0, 4).join(" ")}`);
      const ok = command !== "make install-android";
      return { configured: true, passed: ok, results: [{ command, ok, output: ok ? "passed" : "adb: device offline" }] };
    },
  });
  assert.deepEqual(ran, [
    "ios: make install-ios",
    "ios: argent e2e run '.argent/e2e/a.yaml'",
    "ios: argent e2e run '.argent/e2e/b.yaml'",
    "android: make install-android",
  ]);
  assert.deepEqual(runs.map(r => [r.test, r.ok]), [[".argent/e2e/a.yaml", true], [".argent/e2e/b.yaml", true], [".argent/e2e/droid.yaml", false]]);
  assert.match(runs[2].output, /couldn't build and install the app on the android job device[\s\S]*device offline/);
  assert.equal(runs[2].refused, undefined, "a failed install counts as a failure, so the builder hears about it");
});

test("runDeviceTests installs a test's own build, and the default one again for the tests after it", async () => {
  const ran: [string, number][] = [];
  const runs = await runDeviceTests([".argent/e2e/a.yaml", ".argent/e2e/no-data.yaml", ".argent/e2e/b.yaml"], {
    workspace: "/w", platforms: ["ios"], out: "/tmp/o",
    install: { ios: "make sample" }, builds: { ios: [{ tests: ["no-data"], install: "make real" }] },
    read: () => TEST,
    run: async (command, _platform, timeoutMs) => {
      ran.push([command.split(" ").slice(0, 4).join(" "), timeoutMs]);
      return { configured: true, passed: true, results: [{ command, ok: true, output: "passed" }] };
    },
  });
  assert.deepEqual(ran, [
    ["make sample", DEVICE_INSTALL_TIMEOUT_MS], ["argent e2e run '.argent/e2e/a.yaml'", DEVICE_TEST_TIMEOUT_MS],
    ["make real", DEVICE_INSTALL_TIMEOUT_MS], ["argent e2e run '.argent/e2e/no-data.yaml'", DEVICE_TEST_TIMEOUT_MS],
    ["make sample", DEVICE_INSTALL_TIMEOUT_MS], ["argent e2e run '.argent/e2e/b.yaml'", DEVICE_TEST_TIMEOUT_MS],
  ]);
  assert.ok(runs.every(r => r.ok));
});

test("runDeviceTests names a missing install command instead of failing the change (screentime.md#143)", async () => {
  const run = (output: string, install?: { ios: string }) => runDeviceTests([".argent/e2e/a.yaml"], {
    workspace: "/w", platforms: ["ios"], out: "/tmp/o", install, read: () => TEST,
    run: async command => ({ configured: true, passed: command === "make ios", results: [{ command, ok: command === "make ios", output }] }),
  });
  const launch = "✗ step 1 launch | restart-app failed: [Tool:restart-app] Failed to restart iOS app com.example.app";
  assert.match((await run(launch))[0].refused ?? "", /devices\.ios\.install/);
  assert.equal((await run("step 3 failed: export_preview not visible"))[0].refused, undefined, "a real failure stays a failure");
  assert.equal((await run(launch, { ios: "make ios" }))[0].refused, undefined, "an installed app that won't open is a failure");
});

test("deviceFeedback asks for self-contained tests and passes on what failed", () => {
  const text = deviceFeedback(parseDeviceChecks([{ check: "Preview opens", platform: "ios", physical: false }]),
    [{ test: ".argent/e2e/x.yaml", platform: "ios", ok: false, output: "step 2 failed" }], "/tmp/o");
  assert.match(text, /\(ios\) Preview opens/);
  assert.match(text, /no `script:` steps/);
  assert.match(text, /step 2 failed/);
});

test("deviceSection lists the runner's runs and the checks left for the owner, with the phone command", () => {
  const text = deviceSection([{ test: ".argent/e2e/x.yaml", platform: "ios", ok: true, output: "" }],
    parseDeviceChecks([{ check: "Real history loads", platform: "ios", physical: true }]));
  assert.match(text, /✅ `\.argent\/e2e\/x\.yaml`/);
  assert.match(text, /Device checks for you[\s\S]*Real history loads/);
  assert.match(text, /argent e2e run \.argent\/e2e\/x\.yaml --platform ios --device "\$\(myphone id\)"/);
  assert.equal(deviceSection([], []), "");
});

test("a failure's timeline line names the cause, not the build tool's closing boilerplate", () => {
  const gradle = [
    "    Finished `dev` profile [unoptimized + debuginfo] target(s) in 11.15s",
    "FAILURE: Build failed with an exception.",
    "",
    "* What went wrong:",
    "Execution failed for task ':app:validateSigningPlayE2e'.",
    "> java.io.IOException: Unable to create debug keystore in /Users/me/.android because it is not writable.",
    "",
    "* Try:",
    "> Run with --stacktrace option to get the stack trace.",
    "> Run with --scan to get full insights.",
    "> Get more help at https://help.gradle.org.",
    "",
    "BUILD FAILED in 12s",
  ].join("\n");
  assert.equal(failureSummary(gradle),
    "Execution failed for task ':app:validateSigningPlayE2e'. | > java.io.IOException: Unable to create debug keystore in /Users/me/.android because it is not writable.");
  assert.equal(failureSummary("Compiling…\n/src/App.swift:3:1: error: cannot find 'Foo' in scope\n** BUILD FAILED **"), "/src/App.swift:3:1: error: cannot find 'Foo' in scope");
  assert.equal(failureSummary("a\nb\nc\nd\ne"), "b | c | d | e");
  assert.equal(failureSummary("x".repeat(400)).length, 300);
});
