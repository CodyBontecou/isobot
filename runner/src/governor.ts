import { execFileSync } from "node:child_process";
import { readFileSync, statfsSync } from "node:fs";
import { cpus } from "node:os";
import path from "node:path";

/**
 * How many builds this Mac runs right now, from how it's being used (governor in docs/runner.md).
 * The configured maxConcurrentJobs is the ceiling, reached only while nobody uses the Mac; someone at it, a game
 * in front or a remote session lower it, strain stops new work, and overload pauses the builds that are running.
 * Up one build at a time once the Mac has stayed quiet; down at once.
 */
export type Mode = "away" | "working" | "remote" | "gaming" | "strained" | "overloaded";

export interface Signals {
  /** Seconds since the last keyboard/mouse input on this Mac. */
  idleSeconds: number;
  /** Someone connected over Screen Sharing. */
  remote: boolean;
  /** The game in front, or null. */
  game: string | null;
  /** kern.memorystatus_vm_pressure_level: 1 normal, 2 warning, 4 critical. */
  pressure: number;
  /** System-wide memory free, percent (memory_pressure). */
  freePercent: number;
  /** CPU speed limit under thermal throttling, percent (100: not throttled). */
  cpuLimit: number;
  /** CPU busy since the last reading, percent (macOS's load average counts waiting threads and runs high). */
  cpuBusy: number;
  battery: boolean;
  diskFreeGB: number;
}

export interface GovernorConfig {
  /** Builds while the Mac is in use (the ceiling still applies). */
  working: number;
  /** Builds while someone is connected over Screen Sharing. */
  remote: number;
  /** Builds while a game is in front. */
  gaming: number;
  /** Minutes without input before the Mac counts as away. */
  idleMinutes: number;
  /** Below this much free memory (percent) no new work starts. */
  minFreePercent: number;
  /** Below this much free disk (GB) no new work starts. */
  minDiskGB: number;
  /** Minutes the Mac must stay quiet before each step up. */
  rampMinutes: number;
  /** Apps (names or bundle ids, case ignored) that count as games besides the App Store's Games category. */
  games: string[];
}

export const GOVERNOR_DEFAULTS: GovernorConfig = {
  working: 2, remote: 1, gaming: 0, idleMinutes: 10, minFreePercent: 25, minDiskGB: 100, rampMinutes: 3,
  games: ["steam_osx", "Steam", "CrossOver", "wine64-preloader", "GeForceNOW", "Battle.net", "com.valvesoftware.steam"],
};

export interface Decision {
  mode: Mode;
  /** Builds wanted now, before ramping. */
  target: number;
  /** Pause running builds (SIGSTOP) until the overload clears. */
  pause: boolean;
  /** Run builds at background priority (efficiency cores), so whoever uses the Mac doesn't feel them. */
  background: boolean;
  /** Why, for the heartbeat and the queue view. */
  why: string;
}

/** What the signals mean for the number of builds, worst first. */
export function decide(s: Signals, ceiling: number, c: GovernorConfig = GOVERNOR_DEFAULTS): Decision {
  const present = s.idleSeconds < c.idleMinutes * 60;
  const background = present || s.remote || s.game !== null;
  const busy = `CPU ${Math.round(s.cpuBusy)}% busy`;
  // Overloaded: running builds pause. A full CPU only counts while someone uses the Mac (away, builds may fill it),
  // and a game needs more headroom than other use.
  const overload = s.pressure >= 4 ? "memory pressure critical"
    : s.freePercent < 10 ? `${s.freePercent}% memory free`
    : s.cpuLimit < 70 ? `throttled to ${s.cpuLimit}% (heat)`
    : s.game && s.cpuBusy > 80 ? `${s.game} in front, ${busy}`
    : background && s.cpuBusy > 95 ? busy
    : null;
  if (overload) return { mode: "overloaded", target: 0, pause: true, background: true, why: overload };
  const strain = s.battery ? "on battery"
    : s.pressure >= 2 ? "memory pressure"
    : s.freePercent < c.minFreePercent ? `${s.freePercent}% memory free`
    : s.cpuLimit < 100 ? `warm (CPU at ${s.cpuLimit}%)`
    : s.diskFreeGB < c.minDiskGB ? `${Math.round(s.diskFreeGB)} GB disk free`
    : s.cpuBusy > 85 ? busy
    : null;
  if (strain) return { mode: "strained", target: 0, pause: false, background, why: strain };
  if (s.game) return { mode: "gaming", target: Math.min(ceiling, c.gaming), pause: false, background, why: `${s.game} in front` };
  if (s.remote) return { mode: "remote", target: Math.min(ceiling, c.remote), pause: false, background, why: "Screen Sharing session" };
  if (present) return { mode: "working", target: Math.min(ceiling, c.working), pause: false, background, why: `in use (input ${Math.round(s.idleSeconds)}s ago)` };
  return { mode: "away", target: ceiling, pause: false, background: false, why: `idle ${Math.round(s.idleSeconds / 60)} min` };
}

export interface GovernorState extends Decision {
  /** Builds allowed now (ramped toward target). */
  limit: number;
  ceiling: number;
  at: string;
}

/** Ramps the limit: down to the target at once, up one build per rampMinutes of the target staying above it. */
export class Governor {
  private limit: number;
  private raisedAt = 0;
  state: GovernorState | null = null;

  constructor(
    private ceiling: number,
    private config: GovernorConfig = GOVERNOR_DEFAULTS,
    private read: () => Signals = signalReader(config.games),
    private now: () => number = Date.now,
  ) {
    // Start where the Mac's use says, but no higher than the use-free limit: a restart doesn't jump to the ceiling.
    this.limit = Math.min(ceiling, config.working);
    this.raisedAt = now();
  }

  tick(): GovernorState {
    let decision: Decision;
    try {
      decision = decide(this.read(), this.ceiling, this.config);
    } catch (error) {
      // Signals unreadable: run as before the governor (the ceiling), never stall the queue.
      decision = { mode: "away", target: this.ceiling, pause: false, background: false, why: `signals unreadable: ${(error as Error).message}` };
    }
    const t = this.now();
    if (decision.target < this.limit) {
      this.limit = decision.target;
      this.raisedAt = t;
    } else if (decision.target > this.limit && t - this.raisedAt >= this.config.rampMinutes * 60_000) {
      this.limit++;
      this.raisedAt = t;
    } else if (decision.target === this.limit) {
      this.raisedAt = Math.max(this.raisedAt, t - this.config.rampMinutes * 60_000);
    }
    this.state = { ...decision, limit: this.limit, ceiling: this.ceiling, at: new Date(t).toISOString() };
    return this.state;
  }
}

const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });

/** CPU busy percent between calls, from the kernel's per-core counters (no sampling delay). */
export function cpuMeter(read = cpus): () => number {
  const totals = () => read().reduce((t, cpu) => {
    const { user, nice, sys, idle, irq } = cpu.times;
    return { idle: t.idle + idle, all: t.all + user + nice + sys + idle + irq };
  }, { idle: 0, all: 0 });
  let last = totals();
  return () => {
    const now = totals();
    const all = now.all - last.all;
    const busy = all > 0 ? 100 * (1 - (now.idle - last.idle) / all) : 0;
    last = now;
    return Math.max(0, Math.min(100, busy));
  };
}

/** Reads this Mac's signals (macOS tools only; each one that fails reads as harmless). */
export function signalReader(games = GOVERNOR_DEFAULTS.games, home = process.env.HOME ?? "/"): () => Signals {
  const cpu = cpuMeter();
  return () => readSignals(cpu, games, home);
}

export function readSignals(cpuBusy: () => number, games = GOVERNOR_DEFAULTS.games, home = process.env.HOME ?? "/"): Signals {
  const attempt = <T>(fn: () => T, fallback: T): T => { try { return fn(); } catch { return fallback; } };
  const idle = attempt(() => Number(/"HIDIdleTime" = (\d+)/.exec(run("ioreg", ["-c", "IOHIDSystem", "-d", "4"]))?.[1] ?? NaN) / 1e9, NaN);
  return {
    idleSeconds: Number.isFinite(idle) ? idle : Infinity,
    remote: attempt(() => /\.5900\s+\S+\s+ESTABLISHED/.test(run("netstat", ["-an", "-p", "tcp"])), false),
    game: attempt(() => frontGame(games), null),
    pressure: attempt(() => Number(run("sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]).trim()) || 1, 1),
    freePercent: attempt(() => Number(/free percentage: (\d+)%/.exec(run("memory_pressure", []))?.[1] ?? 100), 100),
    cpuLimit: attempt(() => Number(/CPU_Speed_Limit\s*=\s*(\d+)/.exec(run("pmset", ["-g", "therm"]))?.[1] ?? 100), 100),
    cpuBusy: cpuBusy(),
    battery: attempt(() => /drawing from 'Battery Power'/.test(run("pmset", ["-g", "batt"])), false),
    diskFreeGB: attempt(() => { const s = statfsSync(home); return (s.bavail * s.bsize) / 1e9; }, Infinity),
  };
}

/** The app in front when it's a game: the App Store's Games category, or a name/bundle id in `games`. */
export function frontGame(games: string[], info = () => run("lsappinfo", ["info", "-only", "bundleid", "-only", "name", "-only", "bundlepath", run("lsappinfo", ["front"]).trim()])): string | null {
  const text = info();
  const bundleId = /"CFBundleIdentifier"="([^"]+)"/.exec(text)?.[1] ?? /bundleID="([^"]+)"/.exec(text)?.[1] ?? "";
  const name = /"LSDisplayName"="([^"]+)"/.exec(text)?.[1] ?? /^"?([^"(]+?)"?\s+ASN:/m.exec(text)?.[1]?.trim() ?? "";
  const bundlePath = /"LSBundlePath"="([^"]+)"/.exec(text)?.[1] ?? /bundle path="([^"]+)"/.exec(text)?.[1] ?? "";
  const wanted = new Set(games.map(g => g.toLowerCase()));
  if (wanted.has(bundleId.toLowerCase()) || wanted.has(name.toLowerCase())) return name || bundleId;
  if (bundlePath) {
    const plist = readFileSync(path.join(bundlePath, "Contents", "Info.plist"), "utf8");
    if (/<key>LSApplicationCategoryType<\/key>\s*<string>public\.app-category\.[a-z-]*games<\/string>/.test(plist)) return name || bundleId;
  }
  return null;
}
