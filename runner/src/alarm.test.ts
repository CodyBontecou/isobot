import assert from "node:assert/strict";
import test from "node:test";
import { ALARM_ENV_RETRIES, ALARM_ENV_RETRY_MS, ALARM_GATE_PREFIX, alarmFor, alarmNotice, environmentRetry, infraFailure, retryNotice } from "./alarm.js";
import type { EventData } from "./events.js";
import { holdKind } from "./prPursuit.js";

type Rec = { kind: string; data: EventData | null };
const review = (confidence: number, final = false): Rec => ({ kind: "review", data: { type: "review", v: 1, round: 1, verdict: "request_changes", confidence, risk: "medium", ...(final ? { final } : {}) } });
const devices = (passed: number, failed: string[], refused: string[] = []): Rec => ({ kind: "device_tests", data: { type: "device_tests", v: 1, passed, failed, refused } });
const alarmed: Rec = { kind: "alarm", data: { type: "alarm", v: 1, cause: "approach", reason: "earlier" } };
// Events are newest first, like Store.historyEventRecords.
const newestFirst = (...oldestFirst: Rec[]) => oldestFirst.reverse();

test("two device-test runs in a row with nothing passing look like the environment", () => {
  const alarm = alarmFor(newestFirst(devices(0, [".argent/e2e/a.yaml"]), review(0.8), devices(0, [".argent/e2e/a.yaml", ".argent/e2e/b.yaml"]), review(0.7)));
  assert.equal(alarm?.cause, "environment");
  assert.match(alarm!.reason, /every device test failed in the last 2 runs \(2 tests, a\.yaml, b\.yaml\)/);
});

test("one failing device run, or a run with something passing, isn't an alarm", () => {
  assert.equal(alarmFor(newestFirst(devices(0, ["a.yaml"]), review(0.8))), null);
  assert.equal(alarmFor(newestFirst(devices(0, ["a.yaml"]), devices(1, ["b.yaml"]), review(0.8))), null);
  // Tests that were only refused (no device) say nothing about the change or the setup.
  assert.equal(alarmFor(newestFirst(devices(0, [], ["a.yaml"]), devices(0, [], ["a.yaml"]))), null);
});

test("a review at or under the floor is an alarm about the approach", () => {
  assert.equal(alarmFor([review(0.3)])?.cause, "approach");
  assert.equal(alarmFor([review(0.31)]), null);
});

test("confidence falling on each of the last two reviews trips once under 0.5", () => {
  assert.match(alarmFor(newestFirst(review(0.8), review(0.6), review(0.45)))!.reason, /0\.80 → 0\.60 → 0\.45/);
  assert.equal(alarmFor(newestFirst(review(0.9), review(0.7), review(0.55))), null, "falling, but still above 0.5");
  assert.equal(alarmFor(newestFirst(review(0.6), review(0.4), review(0.45))), null, "a dip that recovers");
});

test("the final review after CI doesn't count toward a collapse", () => {
  assert.equal(alarmFor(newestFirst(review(0.8), review(0.2, true))), null);
});

test("evidence from before the last alarm doesn't count again", () => {
  assert.equal(alarmFor(newestFirst(devices(0, ["a.yaml"]), devices(0, ["a.yaml"]), review(0.2), alarmed, review(0.7))), null);
  assert.equal(alarmFor(newestFirst(alarmed, devices(0, ["a.yaml"]), devices(0, ["a.yaml"])))?.cause, "environment");
});

test("vox.md#385 (2026-12-06) trips the alarm", () => {
  const failing = devices(0, ["ios-thumb-declutter-editor.yaml", "spatial-audio-recording-device.yaml"]);
  assert.ok(alarmFor(newestFirst(review(0.8), failing, review(0.6), failing, review(0.4))));
});

test("the notice says what looks wrong, and an approach alarm's gate reason stays with the owner", () => {
  assert.match(alarmNotice({ cause: "environment", reason: "x" }), /^🚨 isobot stopped this build: x\.\nThis looks like the environment/);
  assert.match(alarmNotice({ cause: "approach", reason: "x" }), /This looks like the approach/);
  assert.equal(holdKind([`${ALARM_GATE_PREFIX}: the reviewer's confidence fell to 0.20`]), "owner");
});

const infraDevices = (failed: string[], detail = ""): Rec & { detail: string } => ({ kind: "device_tests", detail, data: { type: "device_tests", v: 1, passed: 0, failed, refused: [], infra: failed } });
const retried = (retry: number): Rec => ({ kind: "alarm", data: { type: "alarm", v: 1, cause: "environment", reason: "earlier", retry } });

test("infra signatures read as the devices or the Mac, not the app", () => {
  for (const output of [
    "step 1 (restart-app) restart-app failed: simulator not responding",
    "relay: the template AVD isobot-api35 doesn't exist (no ~/.android/avd/isobot-api35.avd/config.ini)",
    "waited 30 minutes for a Mac: no connected Mac offers xcode + android",
    "Not run: the runner couldn't build and install the app on the ios job device (devices.ios.install):\n…",
    "argent could not verify all pre-boot accessibility settings",
  ]) assert.equal(infraFailure(output), true, output);
  assert.equal(infraFailure("step 3 failed: await-ui-element export_preview not visible after 10s"), false);
});

test("an environment alarm says whether its failures carry infra signatures, from the event or (older rows) its detail", () => {
  assert.equal(alarmFor(newestFirst(infraDevices(["a.yaml"]), infraDevices(["a.yaml"])))?.infra, true);
  assert.equal(alarmFor(newestFirst(infraDevices(["a.yaml"]), devices(0, ["a.yaml"])))?.infra, false, "one run failed on the app");
  const old = (detail: string): Rec => ({ kind: "device_tests", detail, data: { type: "device_tests", v: 1, passed: 0, failed: ["a.yaml"], refused: [] } } as Rec);
  assert.equal(alarmFor(newestFirst(old("a: restart-app failed"), old("a: relay: no Mac")))?.infra, true);
});

test("environment retries: bounded, reset when the job went to the owner, never for code-caused failures", () => {
  const alarm = { cause: "environment" as const, reason: "x", infra: true };
  assert.deepEqual(environmentRetry(alarm, []), { attempt: 1, delayMs: ALARM_ENV_RETRY_MS[0] });
  assert.deepEqual(environmentRetry(alarm, newestFirst(retried(1))), { attempt: 2, delayMs: ALARM_ENV_RETRY_MS[1] });
  assert.equal(environmentRetry(alarm, newestFirst(...Array.from({ length: ALARM_ENV_RETRIES }, (_, i) => retried(i + 1)))), null);
  assert.deepEqual(environmentRetry(alarm, newestFirst(retried(1), retried(2), alarmed)), { attempt: 1, delayMs: ALARM_ENV_RETRY_MS[0] }, "the owner's turn resets it");
  assert.equal(environmentRetry({ ...alarm, infra: false }, []), null);
  assert.equal(environmentRetry({ cause: "approach", reason: "x" }, []), null);
  assert.match(retryNotice(alarm, { attempt: 1, delayMs: 30 * 60_000 }), /tries again on fresh devices in 30 minutes \(retry 1 of 2\)/);
});

test("after a retry, the first run on fresh devices is enough evidence", () => {
  assert.equal(alarmFor(newestFirst(infraDevices(["a.yaml"]), infraDevices(["a.yaml"]), retried(1), review(0.8))), null);
  const again = alarmFor(newestFirst(retried(1), infraDevices(["a.yaml"])));
  assert.equal(again?.cause, "environment");
  assert.match(again!.reason, /in the run on fresh devices/);
  assert.equal(alarmFor(newestFirst(retried(1), devices(1, ["a.yaml"]))), null);
});
