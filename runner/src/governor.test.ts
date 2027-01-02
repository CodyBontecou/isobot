import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { GOVERNOR_DEFAULTS, Governor, cpuMeter, decide, deviceSlots, frontGame, type Signals } from "./governor.js";
import { childGroups, childrenPaused, pauseChildren, run } from "./proc.js";

const quiet: Signals = { idleSeconds: 3600, remote: false, game: null, pressure: 1, freePercent: 60, cpuLimit: 100, cpuBusy: 30, battery: false, diskFreeGB: 500 };
const at = (fields: Partial<Signals>) => ({ ...quiet, ...fields });

test("decide: away runs up to the ceiling; use, remote sessions and games lower it", () => {
  assert.deepEqual([decide(quiet, 4).mode, decide(quiet, 4).target, decide(quiet, 4).background], ["away", 4, false]);
  assert.deepEqual([decide(at({ idleSeconds: 20 }), 4).mode, decide(at({ idleSeconds: 20 }), 4).target], ["working", 2]);
  assert.equal(decide(at({ idleSeconds: 20 }), 1).target, 1, "never above the ceiling");
  assert.deepEqual([decide(at({ remote: true }), 4).mode, decide(at({ remote: true }), 4).target], ["remote", 1]);
  const game = decide(at({ idleSeconds: 1, game: "Baldur's Gate 3" }), 5);
  assert.deepEqual([game.mode, game.target, game.pause, game.background], ["gaming", 0, false, true], "a game: nothing new, running builds carry on");
  assert.ok(decide(at({ idleSeconds: 20 }), 4).background);
});

test("decide: strain stops new work; overload pauses running builds", () => {
  for (const s of [at({ battery: true }), at({ freePercent: 20 }), at({ cpuLimit: 90 }), at({ diskFreeGB: 50 })]) {
    const d = decide(s, 4);
    assert.deepEqual([d.mode, d.target, d.pause], ["strained", 0, false], d.why);
  }
  for (const s of [at({ pressure: 4 }), at({ freePercent: 5 }), at({ cpuLimit: 50 }), at({ game: "Factorio", cpuBusy: 85 }), at({ idleSeconds: 5, cpuBusy: 99 })]) {
    const d = decide(s, 4);
    assert.deepEqual([d.mode, d.target, d.pause], ["overloaded", 0, true], d.why);
  }
  assert.deepEqual([decide(at({ cpuBusy: 99 }), 4).mode, decide(at({ cpuBusy: 99 }), 4).hold], ["busy", true], "away, builds may fill the CPU without pausing themselves");
  assert.equal(decide(at({ cpuBusy: 90, idleSeconds: 5 }), 4).mode, "busy");
});

test("Governor starts at what the Mac's use says, climbs a build a minute and drops at once", () => {
  let signals = quiet;
  let t = 0;
  const g = new Governor(4, GOVERNOR_DEFAULTS, () => signals, () => t);
  assert.equal(g.tick().limit, 4, "a (re)start on an idle Mac goes straight to the ceiling");
  signals = at({ idleSeconds: 2, game: "Factorio" });
  assert.equal(g.tick().limit, 0, "down at once");
  signals = quiet;
  t += 30_000;
  assert.equal(g.tick().limit, 0, "up only after a quiet minute");
  t += 30_000;
  assert.equal(g.tick().limit, 1);
  t += 60_000;
  assert.equal(g.tick().limit, 2);
  t += 60_000;
  g.tick();
  t += 60_000;
  assert.equal(g.tick().limit, 4);
  t += 60_000;
  assert.equal(g.tick().limit, 4, "never above the ceiling");
  const busyStart = new Governor(4, GOVERNOR_DEFAULTS, () => at({ cpuBusy: 99 }), () => 0);
  assert.equal(busyStart.tick().limit, 2, "a start on a busy Mac holds the in-use limit");
  const inUse = new Governor(4, GOVERNOR_DEFAULTS, () => at({ idleSeconds: 3 }), () => 0);
  assert.equal(inUse.tick().limit, 2);
});

test("a busy CPU holds the limit: nothing new starts, and it's back at once when the CPU calms down", () => {
  let signals = quiet;
  let t = 0;
  const g = new Governor(4, GOVERNOR_DEFAULTS, () => signals, () => t);
  assert.equal(g.tick().limit, 4);
  signals = at({ cpuBusy: 97 });
  const busy = g.tick();
  assert.deepEqual([busy.mode, busy.limit], ["busy", 4], "the limit isn't reset");
  assert.equal(g.slots(2), 2, "no more than are running");
  assert.equal(g.slots(5), 4);
  signals = quiet;
  t += 15_000;
  assert.equal(g.tick().limit, 4);
  assert.equal(g.slots(2), 4, "free again right away");
  signals = at({ pressure: 2 });
  const warned = g.tick();
  assert.deepEqual([warned.mode, warned.limit, warned.hold], ["busy", 4, true], "a memory-pressure warning holds too");
  signals = at({ freePercent: 20 });
  assert.equal(g.tick().limit, 0, "under 25 % free still drops it");
});

test("Governor runs at the ceiling when the signals can't be read", () => {
  const g = new Governor(3, GOVERNOR_DEFAULTS, () => { throw new Error("no ioreg"); }, () => 0);
  const s = g.tick();
  assert.equal(s.target, 3);
  assert.match(s.why, /unreadable/);
});

test("frontGame: the Games category or a listed app", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "game-"));
  const app = path.join(dir, "Hades.app");
  mkdirSync(path.join(app, "Contents"), { recursive: true });
  writeFileSync(path.join(app, "Contents", "Info.plist"), "<dict><key>LSApplicationCategoryType</key>\n<string>public.app-category.action-games</string></dict>");
  const front = (name: string, id: string, bundle: string) => () => `"${name}" ASN:0x0-0x1: (in front)\n    bundleID="${id}"\n    bundle path="${bundle}"\n`;
  assert.equal(frontGame([], front("Hades", "com.supergiant.hades", app)), "Hades");
  assert.equal(frontGame(["Steam"], front("Steam", "com.valvesoftware.steam", "/nonexistent")), "Steam");
  const rex = path.join(dir, "Rex.app");
  mkdirSync(path.join(rex, "Contents"), { recursive: true });
  writeFileSync(path.join(rex, "Contents", "Info.plist"), "<dict><key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string></dict>");
  assert.equal(frontGame(["Steam"], front("Rex", "com.superlogical.rex", rex)), null);
});

test("cpuMeter averages over its window, so a short spike doesn't count as busy", () => {
  // Counters per 15 s reading: quiet (20 % busy) for 2 min, then one fully busy reading.
  let t = 0;
  let busy = 0;
  let idle = 0;
  const meter = cpuMeter(() => [{ model: "", speed: 0, times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } }], 120_000, () => t);
  const step = (share: number) => { t += 15_000; busy += 15 * share; idle += 15 * (1 - share); return meter(); };
  for (let i = 0; i < 8; i++) assert.ok(Math.abs(step(0.2) - 20) < 0.01);
  const spike = step(1);
  assert.ok(spike > 25 && spike < 35, `a 15 s spike barely moves the 2 min average (${spike})`);
  for (let i = 0; i < 8; i++) step(1);
  assert.ok(step(1) > 99, "two busy minutes do");
});

test("paused children are stopped, don't time out, and run again when resumed", async () => {
  const marker = path.join(mkdtempSync(path.join(tmpdir(), "governor-")), "ran");
  const result = run("/bin/sh", ["-c", 'sleep 0.613; : > "$1"; echo done', "sh", marker], { cwd: "/", timeoutMs: 900 });
  await new Promise(resolve => setTimeout(resolve, 100));
  try {
    assert.ok(pauseChildren(true));
    assert.ok(childrenPaused());
    assert.equal(pauseChildren(true), false, "already paused");
    assert.equal(childGroups().length, 1);
    await new Promise(resolve => setTimeout(resolve, 1200));
    // Not read from ps: it's setuid, so it can't run inside the check sandbox.
    assert.equal(existsSync(marker), false, "stopped: nothing ran while paused");
  } finally {
    pauseChildren(false);
  }
  const r = await result;
  assert.equal(r.timedOut, false, "the pause doesn't count against the timeout");
  assert.equal(r.stdout.trim(), "done");
  assert.ok(existsSync(marker), "ran again once resumed");
});

test("deviceSlots: the ceiling while away, one otherwise", () => {
  assert.equal(deviceSlots("away", 2), 2);
  for (const mode of ["working", "remote", "gaming", "busy", "strained", "overloaded"] as const) assert.equal(deviceSlots(mode, 2), 1, mode);
  assert.equal(deviceSlots("working", 0), 0);
});
