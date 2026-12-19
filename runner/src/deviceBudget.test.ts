import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { argentLastUse, checkPlatforms, DeviceBudget, DevicepoolGate, LocalDevices, type Exec, type PoolGate } from "./devices.js";
import { impliedPlatforms, requestDevices, serveDevices, type SocketDevices } from "./deviceSocket.js";
import { handle, withDeviceEnv, type ShellToolConfig } from "./mcp.js";
import { TransientError } from "./errors.js";
import type { RunResult } from "./proc.js";
import { canSandbox } from "./testing.js";
import { sandboxProfile } from "./sandbox.js";
import { workerEnv } from "./proc.js";

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false });
const UDID = "11111111-2222-3333-4444-555555555555";
const UDID2 = "99999999-2222-3333-4444-555555555555";
const tick = () => new Promise(r => setImmediate(r));

test("checks need a device only when they use it, unless the repo says otherwise", () => {
  const spec = { ios: { deviceType: "iPhone 17" }, android: { avd: "isobot-api35" } };
  assert.deepEqual(checkPlatforms(spec, ["xcodebuild test -destination \"id=$ISOBOT_IOS_SIMULATOR\""]), ["ios"]);
  assert.deepEqual(checkPlatforms(spec, ["xcodebuild build -destination 'generic/platform=iOS Simulator'"]), [], "a generic build needs no simulator");
  assert.deepEqual(checkPlatforms(spec, ["adb -s $ANDROID_SERIAL install x.apk"]), ["android"]);
  assert.deepEqual(checkPlatforms({ ...spec, android: { avd: "a", checks: true } }, ["bash scripts/ci/android.sh"]), ["android"]);
  assert.deepEqual(checkPlatforms({ ios: { deviceType: "x", checks: false } }, ["$ISOBOT_IOS_SIMULATOR"]), []);
  assert.deepEqual(checkPlatforms(undefined, ["anything"]), []);
});

test("shell commands imply the devices they name", () => {
  assert.deepEqual(impliedPlatforms("xcrun simctl io \"$ISOBOT_IOS_SIMULATOR\" screenshot a.png"), ["ios"]);
  assert.deepEqual(impliedPlatforms("adb exec-out screencap -p > a.png"), ["android"]);
  assert.deepEqual(impliedPlatforms("./gradlew :app:connectedDebugAndroidTest"), ["android"]);
  assert.deepEqual(impliedPlatforms("swift build && ./gradlew test"), []);
});

test("the budget hands out slots first come first served, and waits for them", async () => {
  const budget = new DeviceBudget({ ios: 1, android: 1 });
  const first = await budget.acquire("ios", "a", "s");
  const waits: string[] = [];
  let second = false;
  const pending = budget.acquire("ios", "b", "s", { onWait: reason => waits.push(reason) }).then(giveBack => { second = true; return giveBack; });
  await tick();
  assert.equal(second, false, "the one iOS slot is taken");
  assert.match(waits[0], /isobot's 1 iOS simulator slot is in use by other jobs/);
  const android = await budget.acquire("android", "c", "s");
  assert.equal(budget.inUse("android"), 1, "platforms are counted separately");
  first();
  first();
  const giveBack = await pending;
  assert.equal(second, true);
  assert.equal(budget.inUse("ios"), 1, "giving a slot back twice counts once");
  giveBack();
  android();
  assert.equal(budget.inUse("ios"), 0);
});

test("a slot that never frees up is a temporary problem, and a zero budget is a clear error", async () => {
  const budget = new DeviceBudget({ ios: 1, android: 0 });
  await budget.acquire("ios", "a", "s");
  await assert.rejects(budget.acquire("ios", "b", "s", { maxWaitMs: 20 }), (error: Error) => error instanceof TransientError && /slot freed up/.test(error.message));
  assert.equal(budget.inUse("ios"), 1, "the timed-out waiter took nothing");
  await assert.rejects(budget.acquire("android", "c", "s"), (error: Error) => !(error instanceof TransientError) && /deviceBudget.android is 0/.test(error.message));
});

test("the Mac-wide gate is asked before every boot and waited out", async () => {
  const answers: (string | null)[] = ["devicepool: boot limit reached (android 1/1)", null];
  const asked: string[] = [];
  const gate: PoolGate = { admit: async (platform, name, session) => { asked.push(`${platform} ${name} ${session}`); return answers.shift() ?? null; } };
  let slept = 0;
  const budget = new DeviceBudget({ ios: 1, android: 1 }, gate, 5, async () => { slept++; });
  const waits: string[] = [];
  const giveBack = await budget.acquire("android", "isobot-job-x-5600", "isobot:o/r#1", { onWait: r => waits.push(r) });
  assert.deepEqual(asked, ["android isobot-job-x-5600 isobot:o/r#1", "android isobot-job-x-5600 isobot:o/r#1"]);
  assert.equal(slept, 1);
  assert.deepEqual(waits, ["devicepool: boot limit reached (android 1/1)"]);
  giveBack();

  let now = 0;
  const stuck = new DeviceBudget({ ios: 1, android: 1 }, { admit: async () => "memory pressure" }, 5, async () => { now += 60_000; }, () => now);
  await assert.rejects(stuck.acquire("ios", "a", "s", { maxWaitMs: 120_000 }), (error: Error) => error instanceof TransientError && /no room for a iOS simulator on this Mac in 2 minutes: memory pressure/.test(error.message));
  assert.equal(stuck.inUse("ios"), 0, "a boot that never got room gives its slot back");
});

test("devicepool's answer: 0 boots, 2 waits, anything else (or an old devicepool) boots anyway", async () => {
  const replies: RunResult[] = [
    ok("ok"),
    { code: 2, stdout: "", stderr: "devicepool: boot limit reached (ios 2/2)\nBooted: ...", timedOut: false },
    { code: 2, stdout: "", stderr: "usage: devicepool [-h] ...\ndevicepool: error: unrecognized arguments: --class background", timedOut: false },
    { code: 127, stdout: "", stderr: "not found", timedOut: false },
  ];
  const calls: string[][] = [];
  const exec: Exec = async (command, args) => { calls.push([command, ...args]); return replies.shift()!; };
  const gate = new DevicepoolGate("/bin/devicepool", exec);
  assert.equal(await gate.admit("ios", "isobot-o-r-1", "isobot:o/r#1"), null);
  assert.equal(await gate.admit("ios", "isobot-o-r-1", "isobot:o/r#1"), "devicepool: boot limit reached (ios 2/2)");
  assert.equal(await gate.admit("ios", "x", "s"), null);
  assert.equal(await gate.admit("ios", "x", "s"), null);
  assert.deepEqual(calls[0], ["/bin/devicepool", "check-boot", "ios", "isobot-o-r-1", "--class", "background", "--session", "isobot:o/r#1"]);
});

/** A fake simctl: creates UDID then UDID2, everything else succeeds. */
function simctl(calls: string[], extra: (command: string, args: string[]) => RunResult | undefined = () => undefined): Exec {
  let created = 0;
  return async (command, args) => {
    calls.push([path.basename(command), ...args].join(" "));
    const special = extra(command, args);
    if (special) return special;
    if (args[1] === "create") return ok(`${created++ ? UDID2 : UDID}\n`);
    if (args[1] === "list") return ok(JSON.stringify({ devices: { "iOS-27": [{ udid: UDID, state: "Booted" }, { udid: UDID2, state: "Booted" }] } }));
    return ok();
  };
}

test("job simulators boot slim, keeping the repo's categories, and fall back to stock when simslim fails", async () => {
  const calls: string[] = [];
  const devices = new LocalDevices("/tmp/x", simctl(calls), process.env, undefined, { simslim: "/opt/homebrew/bin/simslim" });
  const lease = await devices.lease("o/r#1", { ios: { deviceType: "iPhone 17", slimExcept: "search,store,health,icloud" } });
  await lease.ensure(["ios"]);
  assert.deepEqual(calls.slice(0, 3), [
    "xcrun simctl create isobot-o-r-1 iPhone 17",
    `simslim on ${UDID} --except search,store,health,icloud`,
    `xcrun simctl bootstatus ${UDID} -b`,
  ]);
  await lease.release();

  const failing: string[] = [];
  const events: string[] = [];
  const broken = new LocalDevices("/tmp/x", simctl(failing, command => command.endsWith("simslim") ? { code: 1, stdout: "", stderr: "boot timed out", timedOut: false } : undefined),
    process.env, undefined, { simslim: "/opt/homebrew/bin/simslim" });
  const stock = await broken.lease("o/r#2", { ios: { deviceType: "iPhone 17" } }, { onEvent: m => events.push(m) });
  assert.deepEqual(await stock.ensure(["ios"]), [`booted iOS simulator ${UDID}`], "still booted");
  assert.ok(failing.includes(`simslim on ${UDID} --except search,store`), "the default keeps search and store");
  assert.ok(events.some(e => /simslim couldn't slim simulator .* runs stock .*boot timed out/.test(e)));
  await stock.release();
});

test("a booted device holds a budget slot until it's shut down", async () => {
  const budget = new DeviceBudget({ ios: 1, android: 1 });
  const devices = new LocalDevices("/tmp/x", simctl([]), process.env, undefined, { budget });
  const a = await devices.lease("o/r#1", { ios: { deviceType: "iPhone 17" } });
  const b = await devices.lease("o/r#2", { ios: { deviceType: "iPhone 17" } });
  assert.equal(budget.inUse("ios"), 0, "leases alone take no slot");
  await a.ensure(["ios"]);
  assert.equal(budget.inUse("ios"), 1);
  await assert.rejects(b.ensure(["ios"], { maxWaitMs: 20 }), /slot freed up/);
  await a.release();
  assert.equal(budget.inUse("ios"), 0);
  await b.ensure(["ios"]);
  assert.equal(b.env.ISOBOT_IOS_SIMULATOR, UDID2);
  await b.release();
  assert.equal(budget.inUse("ios"), 0);
});

test("an idle device shuts down, unless it's held or argent used it, and the next use boots a fresh one", async () => {
  let now = Date.parse("2026-11-28T12:00:00Z");
  const calls: string[] = [];
  const dir = mkdtempSync(path.join(tmpdir(), "isobot-argent-"));
  const argentLog = path.join(dir, "mcp-calls.log");
  writeFileSync(argentLog, "");
  const budget = new DeviceBudget({ ios: 1, android: 1 });
  const events: string[] = [];
  const devices = new LocalDevices("/tmp/x", simctl(calls), process.env, undefined, { budget, idleMinutes: 10, argentLog, now: () => now });
  const lease = await devices.lease("o/r#1", { ios: { deviceType: "iPhone 17" } }, { onEvent: m => events.push(m) });
  await lease.ensure(["ios"]);

  const done = lease.hold(["ios"]);
  now += 30 * 60_000;
  assert.deepEqual(await lease.releaseIdle!(), [], "a test run holding it keeps it up however long it takes");
  done();
  now += 9 * 60_000;
  assert.deepEqual(await lease.releaseIdle!(), [], "used 9 minutes ago");

  now += 2 * 60_000;
  writeFileSync(argentLog, `${JSON.stringify({ ts: new Date(now - 60_000).toISOString(), event: "tool_called", name: "gesture-tap", args: { udid: UDID } })}\n`);
  assert.deepEqual(await lease.releaseIdle!(), [], "the builder tapped through it with argent a minute ago");

  now += 11 * 60_000;
  assert.deepEqual(await lease.releaseIdle!(), [`shut down iOS simulator ${UDID} after 10 idle minutes; it boots again when needed`]);
  assert.ok(calls.includes(`xcrun simctl delete ${UDID}`));
  assert.equal(lease.env.ISOBOT_IOS_SIMULATOR, undefined);
  assert.equal(budget.inUse("ios"), 0, "its slot is free for other jobs");
  assert.match(lease.describe(), /not booted yet/);

  const notes = await lease.ensure(["ios"]);
  assert.match(notes[0], new RegExp(`${UDID} was shut down after 10 idle minutes; booted a fresh one, ${UDID2}\\. Install the app on it again\\.`));
  assert.equal(lease.env.ISOBOT_IOS_SIMULATOR, UDID2);
  await lease.release();
  assert.ok(events.some(e => e.startsWith("shut down")) && events.some(e => e.includes("fresh one")));
});

test("argent's call log tells which device it drove last", () => {
  const log = [
    JSON.stringify({ ts: "2026-11-28T12:00:00.000Z", event: "tool_called", name: "describe", args: { udid: "A" } }),
    JSON.stringify({ ts: "2026-11-28T12:05:00.000Z", event: "auto_screenshot", name: "describe", args: { udid: "A" } }),
    JSON.stringify({ ts: "2026-11-28T12:03:00.000Z", event: "tool_called", name: "gesture-tap", args: { udid: "emulator-5600" } }),
    "not json",
  ].join("\n");
  assert.equal(argentLastUse(log, ["A"]), Date.parse("2026-11-28T12:00:00.000Z"));
  assert.equal(argentLastUse(log, ["emulator-5600"]), Date.parse("2026-11-28T12:03:00.000Z"));
  assert.equal(argentLastUse(log, ["B"]), 0);
});

/** A SocketDevices with one booted iOS simulator after the first ensure. */
function fakeSocketDevices() {
  const state = { ensured: [] as string[][], holds: 0 };
  const devices: SocketDevices = {
    env: { ANDROID_HOME: "/sdk" },
    platforms: ["ios"],
    describe: () => devices.env.ISOBOT_IOS_SIMULATOR ? `- iOS simulator: UDID ${devices.env.ISOBOT_IOS_SIMULATOR}` : "- iOS simulator: not booted yet",
    ensure: async platforms => {
      state.ensured.push(platforms);
      if (platforms.includes("ios") && !devices.env.ISOBOT_IOS_SIMULATOR) { devices.env.ISOBOT_IOS_SIMULATOR = "SIM-9"; return ["booted iOS simulator SIM-9"]; }
      return [];
    },
    hold: () => { state.holds++; return () => { state.holds--; }; },
  };
  return { devices, state };
}

test("the device socket boots on request and holds devices for as long as the connection stays open", async () => {
  const { devices, state } = fakeSocketDevices();
  const socket = path.join(mkdtempSync(path.join(tmpdir(), "isobot-sock-")), "d.sock");
  const stop = await serveDevices(devices, socket);
  try {
    const env = await requestDevices(socket, { op: "env" });
    env.close();
    assert.deepEqual(env.reply.env, { ANDROID_HOME: "/sdk" });
    assert.deepEqual(state.ensured, [], "env boots nothing");

    const held = await requestDevices(socket, { op: "hold", platforms: ["ios"] });
    assert.deepEqual(held.reply.notes, ["booted iOS simulator SIM-9"]);
    assert.equal(held.reply.env.ISOBOT_IOS_SIMULATOR, "SIM-9");
    assert.equal(state.holds, 1);
    held.close();
    for (let i = 0; i < 50 && state.holds; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(state.holds, 0, "closing the connection ends the hold");

    const wrong = await requestDevices(socket, { op: "ensure", platforms: ["android"] });
    wrong.close();
    assert.match(wrong.reply.error!, /this job has no android device/);
  } finally {
    await stop();
  }
});

test("the builder's device tool boots its device; the shell drops device ids the runner no longer has", async () => {
  const { devices, state } = fakeSocketDevices();
  const dir = mkdtempSync(path.join(tmpdir(), "isobot-mcpdev-"));
  const socket = path.join(dir, "d.sock");
  const stop = await serveDevices(devices, socket);
  const config: ShellToolConfig = {
    cwd: dir, profile: sandboxProfile({ workspace: dir, secrets: [] }),
    env: workerEnv({ ISOBOT_IOS_SIMULATOR: "STALE" }) as Record<string, string>, maxTimeoutMs: 60_000, devicesSocket: socket,
  };
  type Reply = { result: { tools?: { name: string }[]; content: { text: string }[]; isError: boolean } };
  try {
    const list = await handle(config, { jsonrpc: "2.0", id: 1, method: "tools/list" }) as Reply;
    assert.deepEqual(list.result.tools!.map(t => t.name), ["shell", "device"]);
    const device = await handle(config, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "device", arguments: { platform: "ios" } } }) as Reply;
    assert.equal(device.result.isError, false);
    assert.match(device.result.content[0].text, /booted iOS simulator SIM-9\nThis job's devices now:\n- iOS simulator: UDID SIM-9/);
    const android = await handle(config, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "device", arguments: { platform: "android" } } }) as Reply;
    assert.equal(android.result.isError, true);
    assert.deepEqual(withDeviceEnv({ PATH: "/bin", ISOBOT_IOS_SIMULATOR: "STALE", ANDROID_SERIAL: "emulator-5600" }, { ISOBOT_IOS_SIMULATOR: "SIM-9" }),
      { PATH: "/bin", ISOBOT_IOS_SIMULATOR: "SIM-9" });
    if (canSandbox) {
      const shell = await handle(config, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "shell", arguments: { command: "echo sim=$ISOBOT_IOS_SIMULATOR" } } }) as Reply;
      assert.match(shell.result.content[0].text, /sim=SIM-9/, "the shell sees the runner's current id, not the one from session start");
      for (let i = 0; i < 50 && state.holds; i++) await new Promise(r => setTimeout(r, 10));
      assert.equal(state.holds, 0, "the command named the simulator, so it was held while it ran and let go after");
    }
  } finally {
    await stop();
  }
});

test("setLimit: raising grants waiting jobs at once; lowering lets slots in use run out first", async () => {
  const budget = new DeviceBudget({ ios: 2, android: 1 });
  budget.setLimit("ios", 1);
  assert.equal(budget.limits.ios, 1);
  const first = await budget.acquire("ios", "a", "s");
  let second: (() => void) | null = null;
  const waiting = budget.acquire("ios", "b", "s").then(give => { second = give; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(second, null, "one slot, in use");
  budget.setLimit("ios", 5);
  assert.equal(budget.limits.ios, 2, "never above the configured ceiling");
  await waiting;
  assert.ok(second, "granted as soon as the limit rose");
  assert.equal(budget.inUse("ios"), 2);
  budget.setLimit("ios", 0);
  assert.equal(budget.limits.ios, 1, "never below one where the ceiling has one");
  let third: (() => void) | null = null;
  const queued = budget.acquire("ios", "c", "s").then(give => { third = give; });
  first();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(third, null, "still 1 in use against a limit of 1: no slot yet");
  (second as unknown as () => void)();
  await queued;
  assert.ok(third);
  assert.equal(budget.inUse("ios"), 1);
  const none = new DeviceBudget({ ios: 0, android: 1 });
  none.setLimit("ios", 2);
  assert.equal(none.limits.ios, 0, "a runner that boots no simulators keeps booting none");
});
