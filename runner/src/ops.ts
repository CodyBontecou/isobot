import { execFileSync } from "node:child_process";
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Keeps the Mac from idle-sleeping while builds run (a laptop lid or display sleep would stall them). */
export class Awake {
  private child: ChildProcess | null = null;

  update(busy: boolean): void {
    if (busy && !this.child) {
      // -i: prevent idle sleep; -w: exit when the runner exits, even if it crashes.
      this.child = spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
      this.child.on("error", () => { this.child = null; });
      this.child.on("exit", () => { this.child = null; });
    } else if (!busy && this.child) {
      this.child.kill();
      this.child = null;
    }
  }
}

/**
 * Rotates a log that launchd appends to. launchd keeps the file open, so it is
 * copied and truncated in place rather than renamed.
 */
export function rotateLog(file: string, maxBytes = 10 * 1024 * 1024, keep = 3): boolean {
  if (!existsSync(file) || statSync(file).size < maxBytes) return false;
  for (let i = keep - 1; i >= 1; i--) {
    const from = `${file}.${i}`;
    if (existsSync(from)) renameSync(from, `${file}.${i + 1}`);
  }
  copyFileSync(file, `${file}.1`);
  truncateSync(file, 0);
  rmSync(`${file}.${keep + 1}`, { force: true });
  return true;
}

export interface Heartbeat {
  at: string;
  pid: number;
  activeJobs: string[];
  queued: number;
  buildsPausedUntil: string | null;
  manuallyPaused: boolean;
  lastTriageAt: string | null;
  lastCycleError: string | null;
  /** The load governor's last decision (governor.ts), when it's on. */
  governor?: { mode: string; limit: number; ceiling: number; paused: boolean; why: string };
  /** Set when this is another Mac's runner, read from the watchdog (shownHeartbeat): the runner that leads. */
  runner?: string;
}

export function writeHeartbeat(home: string, beat: Heartbeat): void {
  const file = path.join(home, "heartbeat.json");
  writeFileSync(`${file}.tmp`, JSON.stringify(beat, null, 2));
  renameSync(`${file}.tmp`, file);
}

export function readHeartbeat(home: string): Heartbeat | null {
  try { return JSON.parse(readFileSync(path.join(home, "heartbeat.json"), "utf8")) as Heartbeat; } catch { return null; }
}

/**
 * The heartbeat a Mac shows (status, queue): its own runner's while that one is fresh. Otherwise, when the watchdog is
 * set, the leader's last healthy ping (only a healthy leader pings), so a Mac whose own runner is off, e.g. the
 * MacBook, still sees the runner that leads instead of its own old heartbeat.json. Never throws.
 */
export async function shownHeartbeat(local: Heartbeat | null, aliveMs: number,
  watchdog: (() => Promise<{ lastPing?: number | null; lease?: { holder: string } | null }>) | null,
  now = Date.now()): Promise<Heartbeat | null> {
  const age = heartbeatAge(local, now);
  if (!watchdog || (age !== null && age < aliveMs)) return local;
  try {
    const { lastPing, lease } = await watchdog();
    if (!lastPing || (local && Date.parse(local.at) >= lastPing)) return local;
    return {
      at: new Date(lastPing).toISOString(), pid: 0, activeJobs: [], queued: 0, buildsPausedUntil: null,
      manuallyPaused: false, lastTriageAt: null, lastCycleError: null, runner: lease?.holder ?? "leader",
    };
  } catch {
    return local;
  }
}

/** Whether a heartbeat is recent enough to believe the runner is alive and cycling. */
/**
 * Pings an external dead-man's switch (healthchecks.io, Better Stack, Cronitor…). Only healthy
 * cycles ping, so a runner that is down, asleep, offline or failing every cycle all look the same
 * from outside: the pings stop and that service alerts. Never throws.
 */
export async function pingHeartbeat(url: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const response = await fetchImpl(url, { method: "POST", signal: AbortSignal.timeout(10_000) });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

export function heartbeatAge(beat: Heartbeat | null, now = Date.now()): number | null {
  return beat ? now - Date.parse(beat.at) : null;
}

let battery: { at: number; on: boolean } | null = null;

/** Whether this Mac runs on battery now (`pmset -g batt`), read at most once a minute. A desktop, or a failed read, is never on battery. */
export function onBattery(now = Date.now(), read = () => execFileSync("pmset", ["-g", "batt"], { encoding: "utf8", timeout: 5000 })): boolean {
  if (battery && now - battery.at < 60_000) return battery.on;
  let on = false;
  try { on = /drawing from 'Battery Power'/.test(read()); } catch { /* no pmset: not a laptop on battery */ }
  battery = { at: now, on };
  return on;
}
