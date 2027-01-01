import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ANDROID_PORTS, emulatorArgs, emulatorExitError, emulatorSerials, freePort, LocalDevices, LOCKED_AVD_RETRY_MS, LOW_DISK_RETRY_MS, MISSING_AVD_RETRY_MS, simulatorName, simulatorState, staleSimulators, type Exec } from "./devices.js";
import { TransientError } from "./errors.js";
import type { RunResult } from "./proc.js";

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false });
const UDID = "11111111-2222-3333-4444-555555555555";

test("simulator names are prefixed and safe for simctl", () => {
  assert.equal(simulatorName("codybontecou/health-md#329"), "isobot-codybontecou-health-md-329");
});

test("stale cleanup only targets isobot-named simulators and isobot emulator ports", () => {
  const list = JSON.stringify({ devices: { "iOS-27": [{ name: "isobot-x#1", udid: "A" }, { name: "VoxQuote-QA", udid: "B" }] } });
  assert.deepEqual(staleSimulators(list), ["A"]);
  assert.deepEqual(emulatorSerials("List of devices attached\nemulator-5554\tdevice\nemulator-5600\tdevice\nR58M\tdevice\n"), ["emulator-5554", "emulator-5600"]);
  assert.equal(freePort(new Set([5600, 5602])), 5604);
  assert.equal(freePort(new Set(ANDROID_PORTS)), null);
});

test("an iOS lease creates and boots a fresh simulator, and release deletes it", async () => {
  const calls: string[] = [];
  const exec: Exec = async (command, args) => {
    calls.push([command, ...args].join(" "));
    return args[1] === "create" ? ok(`${UDID}\n`) : ok();
  };
  const lease = await new LocalDevices("/tmp/isobot-test-devices", exec).lease("o/r#1", { ios: { deviceType: "iPhone 17" } });
  assert.deepEqual(calls, [], "a lease boots nothing by itself");
  assert.match(lease.describe(), /not booted yet/);
  assert.deepEqual(await lease.ensure(["ios"]), [`booted iOS simulator ${UDID}`]);
  assert.deepEqual(await lease.ensure(["ios", "android"]), [], "up already, and the repo has no Android");
  assert.deepEqual(lease.env, { ISOBOT_IOS_SIMULATOR: UDID });
  assert.match(lease.describe(), new RegExp(UDID));
  await lease.release();
  assert.deepEqual(lease.env, {}, "a released device leaves the env");
  assert.deepEqual(calls, [
    "xcrun simctl create isobot-o-r-1 iPhone 17",
    `xcrun simctl bootstatus ${UDID} -b`,
    `xcrun simctl shutdown ${UDID}`,
    `xcrun simctl delete ${UDID}`,
  ]);
});

test("with argent, a new simulator gets argent's accessibility settings before it boots", async () => {
  const calls: string[] = [];
  const exec: Exec = async (command, args) => {
    calls.push([command, ...args].join(" "));
    return args[1] === "create" ? ok(`${UDID}\n`) : ok();
  };
  const lease = await new LocalDevices("/tmp/isobot-test-devices", exec, {}, undefined, { argent: "/opt/homebrew/bin/argent" })
    .lease("o/r#4", { ios: { deviceType: "iPhone 17" } });
  await lease.ensure(["ios"]);
  assert.deepEqual(calls.slice(0, 3), [
    ["xcrun", "simctl", "create", "isobot-o-r-4", "iPhone 17"].join(" "),
    `/opt/homebrew/bin/argent run boot-device --udid ${UDID} --prepareOnly`,
    `xcrun simctl bootstatus ${UDID} -b`,
  ]);
  await lease.release();
});

test("revive boots a fresh simulator when the job's one stopped, and updates the same env in place", async () => {
  const UDID2 = "99999999-2222-3333-4444-555555555555";
  const calls: string[] = [];
  let created = 0;
  let state = "Booted";
  const exec: Exec = async (command, args) => {
    calls.push([command, ...args].join(" "));
    if (args[1] === "create") return ok(`${created++ ? UDID2 : UDID}\n`);
    if (args[1] === "list") return ok(JSON.stringify({ devices: { "iOS-27": [{ udid: UDID, state }] } }));
    return ok();
  };
  const lease = await new LocalDevices("/tmp/isobot-test-devices", exec).lease("o/r#3", { ios: { deviceType: "iPhone 17" } });
  const env = lease.env;
  assert.deepEqual(await lease.revive!(), [], "nothing booted, nothing to revive");
  await lease.ensure(["ios"]);
  assert.deepEqual(await lease.revive!(), [], "a booted simulator is left alone");
  state = "Shutdown";
  assert.deepEqual(await lease.revive!(), [`iOS simulator ${UDID} → ${UDID2}`]);
  assert.equal(env.ISOBOT_IOS_SIMULATOR, UDID2, "checks holding the env see the new device");
  assert.match(lease.describe(), new RegExp(UDID2));
  assert.ok(calls.includes(`xcrun simctl delete ${UDID}`), "the stopped one is thrown away");
  await lease.release();
  assert.ok(calls.includes(`xcrun simctl delete ${UDID2}`));
});

test("simulatorState reads a device's state, or null when it's gone", () => {
  const list = JSON.stringify({ devices: { a: [{ udid: "A", state: "Booted" }], b: [{ udid: "B", state: "Shutdown" }] } });
  assert.equal(simulatorState(list, "A"), "Booted");
  assert.equal(simulatorState(list, "B"), "Shutdown");
  assert.equal(simulatorState(list, "C"), null);
});

test("a simulator that fails to boot is deleted and reported as transient", async () => {
  const calls: string[] = [];
  const exec: Exec = async (command, args) => {
    calls.push(args.slice(0, 2).join(" "));
    if (args[1] === "create") return ok(UDID);
    if (args[1] === "bootstatus") return { code: 1, stdout: "", stderr: "Unable to boot", timedOut: false };
    return ok();
  };
  const lease = await new LocalDevices("/tmp/x", exec).lease("o/r#2", { ios: { deviceType: "iPhone 17" } });
  await assert.rejects(lease.ensure(["ios"]), (error: Error) => {
    assert.equal(error.constructor.name, "TransientError");
    assert.match(error.message, /Unable to boot/);
    return true;
  });
  assert.ok(calls.includes("simctl delete"));
});

test("job emulators boot fresh and expose token-protected gRPC for argent", () => {
  const args = emulatorArgs("isobot-job-x-5602", 5602);
  assert.deepEqual(args.slice(0, 2), ["-avd", "isobot-job-x-5602"]);
  assert.ok(args.includes("-wipe-data") && args.includes("-no-snapshot"), "nothing carries over between jobs");
  assert.equal(args[args.indexOf("-port") + 1], "5602");
  assert.equal(args[args.indexOf("-grpc") + 1], "8702");
  assert.ok(args.includes("-grpc-use-token"));
  assert.ok(!args.includes("-memory"), "the template's own memory unless the repository asks for more");
  assert.deepEqual(emulatorArgs("x", 5602, 4096).slice(-2), ["-memory", "4096"]);
});

/** A fake SDK whose emulator runs `script`, and an AVD home holding the isobot-api35 template. */
function fakeAndroid(script: string) {
  const sdk = mkdtempSync(path.join(tmpdir(), "isobot-sdk-"));
  mkdirSync(path.join(sdk, "emulator"));
  writeFileSync(path.join(sdk, "emulator", "emulator"), `#!/bin/sh\n${script}\n`);
  chmodSync(path.join(sdk, "emulator", "emulator"), 0o755);
  const avdHome = path.join(sdk, "avd");
  mkdirSync(path.join(avdHome, "isobot-api35.avd"), { recursive: true });
  writeFileSync(path.join(avdHome, "isobot-api35.avd", "config.ini"), "image.sysdir.1 = system-images/android-35/google_apis/arm64-v8a/\nhw.device.name = pixel_7\n");
  writeFileSync(path.join(avdHome, "isobot-api35.avd", "userdata-qemu.img"), "the template's data");
  writeFileSync(path.join(avdHome, "isobot-api35.ini"), "path=/x\ntarget=android-35\n");
  return { sdk, avdHome, env: { ANDROID_HOME: sdk, ANDROID_AVD_HOME: avdHome } };
}

test("each job boots its own copy of the template AVD, deleted when the job ends", async () => {
  const android = fakeAndroid("echo \"$@\" > \"$(dirname \"$0\")/args\"; sleep 30");
  // "Booted" once the fake emulator has started (written its arguments).
  const exec: Exec = async (_command, args) => ok(args.includes("getprop") ? (existsSync(path.join(android.sdk, "emulator", "args")) ? "1\n" : "") : "List of devices attached\n");
  const devices = new LocalDevices(path.join(android.sdk, "logs"), exec, android.env, () => new Promise(r => setTimeout(r, 20)));
  const lease = await devices.lease("codybontecou/health-md#342", { android: { avd: "isobot-api35" } });
  assert.equal(lease.env.ANDROID_HOME, android.sdk, "Gradle gets the SDK before any emulator boots");
  assert.equal(lease.env.ANDROID_SERIAL, undefined);
  await lease.ensure(["android"]);
  const job = "isobot-job-codybontecou-health-md-342-5600";
  assert.equal(lease.env.ANDROID_SERIAL, "emulator-5600");
  assert.match(readFileSync(path.join(android.sdk, "emulator", "args"), "utf8"), new RegExp(`^-avd ${job} `));
  assert.deepEqual(readdirSync(path.join(android.avdHome, `${job}.avd`)), ["config.ini"], "the template's config only, never its data");
  assert.match(readFileSync(path.join(android.avdHome, `${job}.ini`), "utf8"), /target=android-35/);
  await lease.release();
  assert.equal(existsSync(path.join(android.avdHome, `${job}.avd`)), false);
  assert.equal(existsSync(path.join(android.avdHome, `${job}.ini`)), false);
  assert.ok(existsSync(path.join(android.avdHome, "isobot-api35.avd", "userdata-qemu.img")), "the template is untouched");
});

test("revive boots the job's emulator again when adb no longer sees it", async () => {
  const android = fakeAndroid("echo \"$@\" >> \"$(dirname \"$0\")/args\"; sleep 30");
  let up = true;
  const exec: Exec = async (_command, args) => {
    if (args.includes("getprop")) return ok(existsSync(path.join(android.sdk, "emulator", "args")) ? "1\n" : "");
    if (args.includes("get-state")) return up ? ok("device\n") : { code: 1, stdout: "", stderr: "error: device 'emulator-5600' not found", timedOut: false };
    return ok("List of devices attached\n");
  };
  const devices = new LocalDevices(path.join(android.sdk, "logs"), exec, android.env, () => new Promise(r => setTimeout(r, 20)));
  const lease = await devices.lease("codybontecou/health-md#440", { android: { avd: "isobot-api35" } });
  await lease.ensure(["android"]);
  assert.deepEqual(await lease.revive!(), []);
  up = false;
  const revived = await lease.revive!();
  up = true;
  assert.equal(revived.length, 1);
  assert.match(revived[0], /^Android emulator emulator-5600 → emulator-56\d\d$/);
  // The fake reports "booted" once its args file exists, which the first boot already wrote: wait for the second line.
  const boots = () => readFileSync(path.join(android.sdk, "emulator", "args"), "utf8").trim().split("\n").length;
  for (let i = 0; i < 100 && boots() < 2; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(boots(), 2, "booted a second time");
  assert.equal(lease.env.ANDROID_SERIAL, revived[0].split(" → ")[1]);
  await lease.release();
});

test("startup removes job AVDs a crashed runner left behind, and nothing else", async () => {
  const android = fakeAndroid("exit 0");
  mkdirSync(path.join(android.avdHome, "isobot-job-old-5600.avd"));
  writeFileSync(path.join(android.avdHome, "isobot-job-old-5600.ini"), "");
  const exec: Exec = async (_command, args) => ok(args[0] === "simctl" ? "{\"devices\":{}}" : "List of devices attached\n");
  await new LocalDevices(path.join(android.sdk, "logs"), exec, android.env).cleanupStale();
  assert.deepEqual(readdirSync(android.avdHome).sort(), ["isobot-api35.avd", "isobot-api35.ini"]);
});

test("a missing template AVD is the Mac's setup, not the job's: a clear error the job waits out", async () => {
  const android = fakeAndroid("exit 0");
  const exec: Exec = async () => ok("List of devices attached\n");
  const devices = new LocalDevices(path.join(android.sdk, "logs"), exec, android.env);
  assert.equal(devices.hasAvd("isobot-api35"), true);
  assert.equal(devices.hasAvd("nope"), false);
  const lease = await devices.lease("o/r#5", { android: { avd: "nope" } });
  await assert.rejects(lease.ensure(["android"]), (error: Error) => {
    assert.ok(error instanceof TransientError);
    assert.equal(error.retryAfterMs, MISSING_AVD_RETRY_MS);
    assert.match(error.message, /template AVD nope doesn't exist/);
    return true;
  });
});

test("an AVD held by someone else's writable emulator is waited out, not blamed on the job", async () => {
  const { sdk, env: androidEnv } = fakeAndroid("exit 1");
  // What the real emulator prints when a writable instance (e.g. an argent boot) holds the AVD.
  writeFileSync(path.join(sdk, "emulator", "emulator"), "#!/bin/sh\necho 'WARNING | Another emulator is still running, wait for a sec...'\necho 'ERROR | Another emulator instance is running. Please close it or run all emulators with -read-only flag.'\nexit 1\n");
  chmodSync(path.join(sdk, "emulator", "emulator"), 0o755);
  const exec: Exec = async () => ok("List of devices attached\n");
  const devices = new LocalDevices(path.join(sdk, "logs"), exec, androidEnv, () => new Promise(r => setTimeout(r, 50)));
  const lease = await devices.lease("o/r#3", { android: { avd: "isobot-api35" } });
  await assert.rejects(lease.ensure(["android"]), (error: Error) => {
    assert.ok(error instanceof TransientError);
    assert.equal(error.retryAfterMs, LOCKED_AVD_RETRY_MS);
    assert.match(error.message, /isobot-api35 is in use by an emulator isobot didn't start/);
    return true;
  });
});

test("an emulator out of disk space waits and retries instead of failing the job", () => {
  // What the real emulator printed for vox.md#97 when the Mac's disk was full.
  const log = "INFO         |   Checking: hasSufficientDiskSpace\nINFO         |      Error: Your device does not have enough disk space to run avd: `isobot-job-o-r-1-5600`\nFATAL        | Your device does not have enough disk space to run avd: `isobot-job-o-r-1-5600`.\n";
  const error = emulatorExitError("isobot-api35", 1, log, "/l.log");
  assert.ok(error instanceof TransientError);
  assert.equal(error.retryAfterMs, LOW_DISK_RETRY_MS);
  assert.match(error.message, /out of disk space/);
});

test("other emulator exits name the error from its log", () => {
  const error = emulatorExitError("a", 1, "INFO | starting\nERROR | x86 emulation currently requires hardware acceleration\n", "/l.log");
  assert.ok(!(error instanceof TransientError));
  assert.match(error.message, /exited with 1: ERROR \| x86 emulation currently requires hardware acceleration; see \/l.log/);
});
