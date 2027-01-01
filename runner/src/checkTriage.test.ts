import assert from "node:assert/strict";
import test from "node:test";
import { CHECK_ERROR_MAX, CHECK_RETRY_MS, checkEvent, checkKey, checkRetry, setupFailure } from "./checkTriage.js";
import { describeEvent, type EventData } from "./events.js";
import type { CheckReport } from "./policy.js";

const failing = (output: string, command = "make test"): CheckReport => ({ configured: true, passed: false, results: [{ command: "lint", ok: true, output: "" }, { command, ok: false, output }] });
const passing: CheckReport = { configured: true, passed: true, results: [{ command: "make test", ok: true, output: "relay: not a failure" }] };
const rec = (data: EventData) => ({ data });

test("health-md's real setup failures read as setup", () => {
  for (const output of [
    "scripts/ci/android.sh: line 6: ANDROID_SERIAL: Select exactly one already booted CI device",
    "> Task :app:connectedPlayE2eAndroidTest FAILED\nError: INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package com.healthmd.android.e2e signatures do not match newer version; ignoring!",
    "a note\nrelay: no Android emulator slot freed up in 30 minutes (other isobot jobs held them)",
  ]) assert.ok(setupFailure(failing(output)), output);
});

test("failures of the code don't, and neither does a passing check", () => {
  for (const output of [
    "e: ClinicSponsorshipManager.kt:228:33 Returns are prohibited in functions with expression body",
    "AssertionError: expected the relay: line to be shown",
    "Timed out.\n> Task :app:compileDebugKotlin",
  ]) assert.ok(!setupFailure(failing(output)), output);
  assert.ok(!setupFailure(passing));
});

test("setup failures retry a bounded number of times, and passing checks start the count again", () => {
  const report = failing("relay: lost the Mac");
  const retry = (attempt: number) => rec({ type: "check_retry", v: 1, attempt, reason: "x" });
  assert.deepEqual(checkRetry(report, []), { attempt: 1, delayMs: CHECK_RETRY_MS[0] });
  assert.deepEqual(checkRetry(report, [rec(checkEvent(report)), retry(1)]), { attempt: 2, delayMs: CHECK_RETRY_MS[1] });
  assert.equal(checkRetry(report, [retry(2), retry(1)]), null);
  assert.equal(checkRetry(report, [rec(checkEvent(passing)), retry(2), retry(1)])?.attempt, 1);
  assert.equal(checkRetry(failing("1 test failed"), []), null);
  // A Mac keeps a job's devices for 10 idle minutes: sooner would get the same ones back.
  assert.ok(CHECK_RETRY_MS.every(ms => ms > 10 * 60_000));
});

test("the key ignores times, line numbers and hashes, not the error or the command", () => {
  const key = checkKey(failing("error: Foo.kt:12 bad\nBUILD FAILED in 21s\nsha 8c51b3116"));
  assert.equal(checkKey(failing("error: Foo.kt:14 bad\nBUILD FAILED in 32s\nsha a313811a8")), key);
  assert.notEqual(checkKey(failing("error: Bar.kt:12 bad\nBUILD FAILED in 21s")), key);
  assert.notEqual(checkKey(failing("error: Foo.kt:12 bad\nBUILD FAILED in 21s", "make lint")), key);
  assert.equal(checkKey(passing), "");
});

test("the event keeps the error, the end of the output and the cause, without tokens", () => {
  const token = `ghp_${"a1".repeat(18)}`;
  const data = checkEvent(failing(`${"x".repeat(3000)}\nerror: push with ${token} refused\ndone`));
  assert.deepEqual(data.failed, ["make test"]);
  assert.equal(data.error, "error: push with [redacted] refused");
  assert.ok(data.output!.length <= CHECK_ERROR_MAX && data.output!.endsWith("done") && !data.output!.includes("ghp_"));
  assert.equal(data.cause, undefined);
  const setup = checkEvent(failing("relay: lost the Mac"));
  assert.equal(setup.cause, "setup");
  assert.equal(describeEvent("checks", "failed", setup), "checks failed on their setup: make test (relay: lost the Mac)");
  assert.deepEqual(checkEvent(passing), { type: "checks", v: 1, passed: true, failed: [] });
  // Events from before the error was kept still read.
  assert.equal(describeEvent("checks", "failed", { type: "checks", v: 1, passed: false, failed: ["make test"] }), "checks failed: make test");
});
