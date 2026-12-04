import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { GOVERNOR_DEFAULTS, Governor, cpuMeter, decide, frontGame, type Signals } from "./governor.js";
import { execFileSync } from "node:child_process";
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
  for (const s of [at({ battery: true }), at({ pressure: 2 }), at({ freePercent: 20 }), at({ cpuLimit: 90 }), at({ diskFreeGB: 50 }), at({ cpuBusy: 90 })]) {
    const d = decide(s, 4);
    assert.deepEqual([d.mode, d.target, d.pause], ["strained", 0, false], d.why);
  }
  for (const s of [at({ pressure: 4 }), at({ freePercent: 5 }), at({ cpuLimit: 50 }), at({ game: "Factorio", cpuBusy: 85 }), at({ idleSeconds: 5, cpuBusy: 99 })]) {
    const d = decide(s, 4);
    assert.deepEqual([d.mode, d.target, d.pause], ["overloaded", 0, true], d.why);
  }
  assert.equal(decide(at({ cpuBusy: 99 }), 4).mode, "strained", "away, builds may fill the CPU without pausing themselves");
});

test("Governor ramps up one build per quiet stretch and drops at once", () => {
  let signals = quiet;
  let t = 0;
  const g = new Governor(4, GOVERNOR_DEFAULTS, () => signals, () => t);
  assert.equal(g.tick().limit, 2, "starts at the in-use limit, not the ceiling");
  t += 60_000;
  assert.equal(g.tick().limit, 2);
  t += 2 * 60_000;
  assert.equal(g.tick().limit, 3);
  t += 3 * 60_000;
  assert.equal(g.tick().limit, 4);
  t += 3 * 60_000;
  assert.equal(g.tick().limit, 4, "never above the ceiling");
  signals = at({ idleSeconds: 2, game: "Factorio" });
  assert.equal(g.tick().limit, 0, "down at once");
  signals = quiet;
  t += 60_000;
  assert.equal(g.tick().limit, 0, "up only after a quiet stretch");
  t += 2 * 60_000;
  assert.equal(g.tick().limit, 1);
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

test("cpuMeter: busy share of the time since the last reading", () => {
  let n = 0;
  const reads = [[{ user: 0, nice: 0, sys: 0, idle: 0, irq: 0 }], [{ user: 60, nice: 0, sys: 15, idle: 25, irq: 0 }]];
  const meter = cpuMeter(() => reads[Math.min(n++, 1)].map(times => ({ times, model: "", speed: 0 })));
  assert.equal(meter(), 75);
});

test("paused children are stopped, don't time out, and run again when resumed", async () => {
  const result = run("/bin/sh", ["-c", "sleep 0.613; echo done"], { cwd: "/", timeoutMs: 900 });
  await new Promise(resolve => setTimeout(resolve, 100));
  try {
    assert.ok(pauseChildren(true));
    assert.ok(childrenPaused());
    assert.equal(pauseChildren(true), false, "already paused");
    const [leader] = childGroups();
    assert.match(execFileSync("ps", ["-o", "stat=", "-p", String(leader)], { encoding: "utf8" }), /T/, "stopped");
    await new Promise(resolve => setTimeout(resolve, 1200));
  } finally {
    pauseChildren(false);
  }
  const r = await result;
  assert.equal(r.timedOut, false, "the pause doesn't count against the timeout");
  assert.equal(r.stdout.trim(), "done");
});
