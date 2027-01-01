import { spawn } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { TransientError } from "./errors.js";
import type { DeviceBudgetConfig } from "./config.js";
import { run, type RunResult } from "./proc.js";

/**
 * Per-job test devices. The builder's own shell can't reach CoreSimulator or bind adb's port,
 * so the runner (outside every sandbox) creates and boots a device for a job, hands its id
 * to checks and to the builder's isobot shell tool, and throws it away when the job ends.
 *
 * Devices are leased lazily and cost memory only while they're used: a lease boots nothing. A platform
 * boots the first time checks or the builder need it (`ensure`), shuts down again after `idleMinutes`
 * without use, and boots fresh on the next use. Every boot takes a slot from the runner's DeviceBudget,
 * which also asks the Mac's devicepool (when installed) for room, so isobot never starves the owner's
 * own simulators and emulators. Job simulators are slimmed with simslim when it's installed.
 */
export type Platform = "ios" | "android";
export const PLATFORMS: Platform[] = ["ios", "android"];

/** Another build of the app for e2e tests the platform's `install` build can't satisfy (other bundle-time flags). */
export interface TestBuild {
  /** Test names, without folder or `.yaml`. */
  tests: string[];
  install: string;
}

export interface DeviceSpec {
  /**
   * A fresh simulator of this type, e.g. "iPhone 17". `runtime` defaults to the newest installed iOS.
   * `slimExcept`: simslim categories to keep running (default "search,store"); "" slims everything simslim can.
   * `checks`: whether the runner's checks need it booted. Default: a check mentions $ISOBOT_IOS_SIMULATOR.
   * `install`: a command that builds the change and installs it on $ISOBOT_IOS_SIMULATOR; the runner runs it
   * before the change's e2e tests (deviceChecks.ts), so they never depend on the builder having left the app there.
   * `builds`: tests that need another build of the app, each with its own install command.
   */
  ios?: { deviceType: string; runtime?: string; slimExcept?: string; checks?: boolean; install?: string; builds?: TestBuild[] };
  /**
   * An existing AVD used as a template: each job gets its own copy of its configuration (same
   * system image and hardware, fresh data), deleted when the job ends. The template is never
   * booted or modified, so whatever else boots it can't get in a job's way.
   * `checks`: whether the runner's checks need it booted. Default: a check mentions $ANDROID_SERIAL.
   * `install`: like iOS's, on $ANDROID_SERIAL.
   * `memoryMb`: the emulator's RAM, over the template's (vox.md's model test needs 3 GB or more).
   */
  android?: { avd: string; memoryMb?: number; checks?: boolean; install?: string; builds?: TestBuild[] };
}

export interface EnsureOptions {
  /** Give up (TransientError) when no device slot frees up in this long. */
  maxWaitMs?: number;
}

export interface DeviceLease {
  /** ISOBOT_IOS_SIMULATOR (a UDID), ANDROID_SERIAL and ANDROID_HOME, for checks and the builder's isobot shell. Updated in place. */
  env: Record<string, string>;
  /** The platforms this lease covers (the repo's `devices`). */
  platforms: Platform[];
  /** Shown to the builder: which devices are its own, which are up, and how to reach them. */
  describe(): string;
  /** Boots whichever of `platforms` isn't up, waiting for a slot; returns what it did (empty: all were up). */
  ensure(platforms: Platform[], options?: EnsureOptions): Promise<string[]>;
  /** Marks booted `platforms` in use, so idle release leaves them alone, until the returned function is called. */
  hold(platforms: Platform[]): () => void;
  /** ensure + hold around `fn`. */
  use<T>(platforms: Platform[], fn: () => Promise<T>, options?: EnsureOptions): Promise<T>;
  release(): Promise<void>;
  /** Boots again whichever booted device stopped behind the lease's back; returns what it brought back (empty: all up). */
  revive?(): Promise<string[]>;
  /** Shuts down devices unused for the idle time (the lease's timer calls it); returns what it released. */
  releaseIdle?(): Promise<string[]>;
}

export interface LeaseOptions {
  /** Lifecycle notes for the job's timeline: booted, waiting for a slot, released while idle. */
  onEvent?: (message: string) => void;
}

export interface Devices {
  lease(jobId: string, spec: DeviceSpec, options?: LeaseOptions): Promise<DeviceLease>;
  /** Whether this runner boots the platform at all (its deviceBudget isn't 0). Unset: it does. */
  boots?(platform: Platform): boolean;
  /** Whether the template AVD `name` exists on this Mac (its config.ini). Unset: assumed to. */
  hasAvd?(name: string): boolean;
  /** At startup, before any job runs: removes devices a crashed runner left behind. */
  cleanupStale(): Promise<void>;
}

export type Exec = (command: string, args: string[], timeoutMs?: number) => Promise<RunResult>;

export const SIMULATOR_PREFIX = "isobot-";
/** Per-job AVDs; anything with this prefix is isobot's to delete. */
export const JOB_AVD_PREFIX = "isobot-job-";
/** Emulator console ports isobot uses; outside the default 5554-5584 range so your own emulators never collide. */
export const ANDROID_PORTS = Array.from({ length: 16 }, (_, i) => 5600 + i * 2);

const BOOT_TIMEOUT_MS = 10 * 60_000;

export function hasDevices(spec: DeviceSpec | undefined): spec is DeviceSpec {
  return Boolean(spec && (spec.ios || spec.android));
}

export function simulatorName(jobId: string): string {
  return `${SIMULATOR_PREFIX}${jobId}`.replace(/[^\w.-]/g, "-").slice(0, 80);
}

/** UDIDs of simulators named isobot-*, from `simctl list devices -j`. */
export function staleSimulators(listJson: string): string[] {
  const parsed = JSON.parse(listJson) as { devices?: Record<string, { name: string; udid: string }[]> };
  return Object.values(parsed.devices ?? {}).flat().filter(d => d.name.startsWith(SIMULATOR_PREFIX)).map(d => d.udid);
}

/** A simulator's state ("Booted", "Shutdown", ...) from `simctl list devices -j`, or null when it's gone. */
export function simulatorState(listJson: string, udid: string): string | null {
  const parsed = JSON.parse(listJson) as { devices?: Record<string, { udid: string; state?: string }[]> };
  return Object.values(parsed.devices ?? {}).flat().find(d => d.udid === udid)?.state ?? null;
}

/** Running emulator serials from `adb devices`. */
export function emulatorSerials(adbDevices: string): string[] {
  return adbDevices.split("\n").map(line => line.trim().split(/\s+/)[0]).filter(serial => /^emulator-\d+$/.test(serial));
}

/**
 * A job's own AVD boots cold with fresh data (-wipe-data, -no-snapshot): nothing carries over between
 * jobs. gRPC (on 127.0.0.1, token-protected) is what argent's gestures drive; without it the emulator
 * also writes no discovery file, so argent can describe the screen but never tap.
 */
export function emulatorArgs(avd: string, port: number, memoryMb?: number): string[] {
  return ["-avd", avd, "-no-window", "-no-audio", "-no-boot-anim", "-no-snapshot", "-wipe-data",
    "-port", String(port), "-grpc", String(port + GRPC_PORT_OFFSET), "-grpc-use-token",
    ...(memoryMb ? ["-memory", String(memoryMb)] : [])];
}

export function jobAvdName(jobId: string, port: number): string {
  return `${JOB_AVD_PREFIX}${jobId.replace(/[^\w-]/g, "-").slice(0, 60)}-${port}`;
}

/** 5600 → 8700: clear of the emulator's default gRPC ports (8554+). */
export const GRPC_PORT_OFFSET = 3100;

export function freePort(inUse: Set<number>): number | null {
  return ANDROID_PORTS.find(port => !inUse.has(port)) ?? null;
}

/** The platforms a spec covers. */
export function platformsOf(spec: DeviceSpec | undefined): Platform[] {
  return PLATFORMS.filter(p => spec?.[p]);
}

/** Each platform's `install` command, for the runner's own e2e run (deviceChecks.ts runDeviceTests). */
export function deviceInstalls(spec: DeviceSpec | undefined): Partial<Record<Platform, string>> {
  return Object.fromEntries(PLATFORMS.flatMap(p => spec?.[p]?.install?.trim() ? [[p, spec[p]!.install!.trim()]] : []));
}

/** Each platform's `builds`: e2e tests that need another build of the app than `install` makes. */
export function deviceBuilds(spec: DeviceSpec | undefined): Partial<Record<Platform, TestBuild[]>> {
  return Object.fromEntries(PLATFORMS.flatMap(p => spec?.[p]?.builds?.length ? [[p, spec[p]!.builds!]] : []));
}

/** Which of the spec's devices the runner's checks need booted (see DeviceSpec `checks`). */
export function checkPlatforms(spec: DeviceSpec | undefined, checks: string[]): Platform[] {
  const mentions = (name: string) => checks.some(check => check.includes(name));
  return platformsOf(spec).filter(p => p === "ios"
    ? spec!.ios!.checks ?? mentions("ISOBOT_IOS_SIMULATOR")
    : spec!.android!.checks ?? mentions("ANDROID_SERIAL"));
}

export function platformLabel(platform: Platform): string {
  return platform === "ios" ? "iOS simulator" : "Android emulator";
}

/** simslim categories job simulators keep, like the pool's general-purpose simulator. */
export const DEFAULT_SLIM_EXCEPT = "search,store";
/** A job device unused this long shuts down; the next use boots a fresh one. */
export const DEFAULT_IDLE_MINUTES = 10;
/** How long a check run waits for a device slot before the job retries later. */
export const CHECKS_WAIT_MS = 2 * 60 * 60_000;
/** How long one of the builder's device requests waits (it has to answer within the MCP tool timeout). */
export const BUILDER_WAIT_MS = 30 * 60_000;

/** The newest time (epoch ms) argent was called with one of `ids`, from its call log's text; 0 when never. */
export function argentLastUse(logText: string, ids: string[]): number {
  let last = 0;
  for (const line of logText.split("\n")) {
    if (!line.includes("\"tool_called\"")) continue;
    const udid = /"udid":"([^"]+)"/.exec(line)?.[1];
    if (!udid || !ids.includes(udid)) continue;
    const ts = Date.parse(/"ts":"([^"]+)"/.exec(line)?.[1] ?? "");
    if (Number.isFinite(ts) && ts > last) last = ts;
  }
  return last;
}

/** `name` in the first of `dirs` that has it, or null. */
export function findTool(name: string, dirs: string[]): string | null {
  return dirs.map(dir => path.join(dir, name)).find(file => existsSync(file)) ?? null;
}

/** Where simslim and devicepool live on the Macs isobot runs on (launchd's PATH has neither). */
export function toolDirs(home = homedir()): string[] {
  return ["/opt/homebrew/bin", "/usr/local/bin", path.join(home, ".local", "bin")];
}

/**
 * Asks the Mac's device arbiter for room before a boot. `admit` resolves null to go ahead, or the reason to
 * wait (asked again every poll). Anything other than a clear "no" lets the boot go ahead: a broken arbiter
 * must not stop every job.
 */
export interface PoolGate {
  admit(platform: Platform, name: string, session: string): Promise<string | null>;
}

/**
 * `devicepool check-boot --class background`: isobot's boots count against the Mac's limits (shared with the
 * owner's sessions) and the background share, yield to sessions waiting for a device, and wait out memory
 * pressure. See ~/.claude/rules/device-pool.md.
 */
export class DevicepoolGate implements PoolGate {
  private warned = false;
  constructor(private bin: string, private exec: Exec = defaultExec) {}

  async admit(platform: Platform, name: string, session: string): Promise<string | null> {
    const result = await this.exec(this.bin, ["check-boot", platform, name, "--class", "background", "--session", session], 120_000);
    if (result.code === 0) return null;
    const said = (result.stderr || result.stdout).trim();
    // Exit 2 with argparse's usage line is a devicepool too old for --class, not a "no".
    if (result.code === 2 && !/^usage:/m.test(said)) return said.split("\n")[0] || "the Mac's device limit is reached";
    if (!this.warned) console.warn(`[devices] devicepool check-boot failed (${result.code}); booting without it: ${said.slice(0, 300)}`);
    this.warned = true;
    return null;
  }
}

/**
 * The runner's own device slots, per platform, first come first served, plus the Mac-wide gate. A job holds a slot
 * from the moment it starts booting a device until that device is shut down.
 */
export class DeviceBudget {
  private used: Record<Platform, number> = { ios: 0, android: 0 };
  private queue: Record<Platform, (() => void)[]> = { ios: [], android: [] };

  /** The configured slots, the most `setLimit` may give (the load governor lowers it while the Mac is in use). */
  readonly ceiling: Record<Platform, number>;

  constructor(readonly limits: Record<Platform, number>, private gate?: PoolGate, private pollMs = 30_000,
    private sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms)), private now = () => Date.now()) {
    this.ceiling = { ...limits };
  }

  /**
   * Changes a platform's slots, up to the configured ceiling (and at least 1 where the ceiling has one, so jobs
   * waiting for a device never fail for it). Raising it grants waiting jobs at once; lowering it lets the slots in
   * use run out (nothing is shut down).
   */
  setLimit(platform: Platform, slots: number): void {
    const ceiling = this.ceiling[platform];
    const next = Math.min(ceiling, Math.max(ceiling > 0 ? 1 : 0, slots));
    if (next === this.limits[platform]) return;
    this.limits[platform] = next;
    while (this.used[platform] < this.limits[platform] && this.queue[platform].length) {
      this.used[platform]++;
      this.queue[platform].shift()!();
    }
  }

  /** Slots in use right now. */
  inUse(platform: Platform): number {
    return this.used[platform];
  }

  /** Resolves, once a slot is free and the gate admits the boot, with the function that gives the slot back. */
  async acquire(platform: Platform, name: string, session: string, options: { maxWaitMs?: number; onWait?: (reason: string) => void } = {}): Promise<() => void> {
    const maxWaitMs = options.maxWaitMs ?? CHECKS_WAIT_MS;
    const deadline = this.now() + maxWaitMs;
    const minutes = Math.round(maxWaitMs / 60_000);
    if (this.limits[platform] < 1) throw new Error(`this runner boots no ${platformLabel(platform)}s (deviceBudget.${platform} is 0)`);
    if (this.used[platform] >= this.limits[platform] || this.queue[platform].length) {
      const limit = this.limits[platform];
      options.onWait?.(`isobot's ${limit} ${platformLabel(platform)} slot${limit === 1 ? " is" : "s are"} in use by other jobs`);
      await new Promise<void>((resolve, reject) => {
        const grant = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          this.queue[platform] = this.queue[platform].filter(g => g !== grant);
          reject(new TransientError(`no ${platformLabel(platform)} slot freed up in ${minutes} minutes (other isobot jobs held them)`));
        }, maxWaitMs);
        timer.unref?.();
        this.queue[platform].push(grant);
      });
    } else {
      this.used[platform]++;
    }
    let given = false;
    const giveBack = () => {
      if (given) return;
      given = true;
      this.used[platform]--;
      // A lowered limit (setLimit) lets the slots in use run out before the next job gets one.
      if (this.used[platform] >= this.limits[platform]) return;
      const next = this.queue[platform].shift();
      if (next) { this.used[platform]++; next(); }
    };
    try {
      let told = false;
      for (;;) {
        const reason = this.gate ? await this.gate.admit(platform, name, session) : null;
        if (reason === null) return giveBack;
        if (!told) options.onWait?.(reason);
        told = true;
        if (this.now() >= deadline) throw new TransientError(`no room for a ${platformLabel(platform)} on this Mac in ${minutes} minutes: ${reason}`);
        await this.sleep(this.pollMs);
      }
    } catch (error) {
      giveBack();
      throw error;
    }
  }
}

/** The runner's devices: its budget (with devicepool when the Mac has it) and simslim, from `deviceBudget`. */
export function localDevices(logDir: string, config: DeviceBudgetConfig = {}, home = homedir()): { devices: LocalDevices; budget: DeviceBudget; devicepool: string | null; simslim: string | null } {
  const devicepool = config.devicepool === false ? null : config.devicepool ?? findTool("devicepool", toolDirs(home));
  const simslim = config.slim === false ? null : findTool("simslim", toolDirs(home));
  const argent = findTool("argent", toolDirs(home));
  const budget = new DeviceBudget({ ios: config.ios ?? 1, android: config.android ?? 1 }, devicepool ? new DevicepoolGate(devicepool) : undefined);
  const devices = new LocalDevices(logDir, defaultExec, process.env, undefined, {
    budget, simslim, argent, idleMinutes: config.idleMinutes, argentLog: path.join(home, ".argent", "mcp-calls.log"),
  });
  devices.setup = `at most ${budget.limits.ios} iOS simulator(s) and ${budget.limits.android} Android emulator(s) at once, released after ${config.idleMinutes ?? DEFAULT_IDLE_MINUTES} idle minutes; ` +
    `devicepool ${devicepool ?? "not found (runner limits only)"}; simslim ${simslim ?? "not found (stock simulators)"}`;
  return { devices, budget, devicepool, simslim };
}

export interface LocalDevicesOptions {
  /** Without one every boot goes ahead (tests, and runners on Macs that don't budget). */
  budget?: DeviceBudget;
  /** simslim's path; null or unset boots stock simulators. */
  simslim?: string | null;
  /**
   * argent's path. A new simulator gets argent's accessibility settings before its first boot (`boot-device
   * --prepareOnly`); without them argent warns it "could not verify all pre-boot accessibility settings" and the
   * e2e tests' element waits can miss what's on screen. Null or unset skips it.
   */
  argent?: string | null;
  idleMinutes?: number;
  /** argent's call log, so a device the builder drives with argent counts as in use. */
  argentLog?: string;
  now?: () => number;
}

interface Booted {
  id: string;
  stop: () => Promise<void>;
  holds: number;
  lastUsed: number;
}

export class LocalDevices implements Devices {
  private ports = new Set<number>();
  private sdk: string;
  private avdHome: string;
  private now: () => number;
  /** One line on the budget, devicepool and simslim this runner uses, for its startup log. */
  setup = "no device budget";

  constructor(private logDir: string, private exec: Exec = defaultExec, env: NodeJS.ProcessEnv = process.env, private sleep = (ms: number) => new Promise(r => setTimeout(r, ms)), private options: LocalDevicesOptions = {}) {
    this.sdk = env.ANDROID_HOME ?? env.ANDROID_SDK_ROOT ?? path.join(homedir(), "Library", "Android", "sdk");
    this.avdHome = env.ANDROID_AVD_HOME ?? path.join(env.ANDROID_USER_HOME ?? path.join(env.HOME ?? homedir(), ".android"), "avd");
    this.now = options.now ?? (() => Date.now());
  }

  boots(platform: Platform): boolean {
    return !this.options.budget || this.options.budget.limits[platform] >= 1;
  }

  hasAvd(name: string): boolean {
    return existsSync(path.join(this.avdHome, `${name}.avd`, "config.ini"));
  }

  private get adb(): string { return path.join(this.sdk, "platform-tools", "adb"); }
  private get emulator(): string { return path.join(this.sdk, "emulator", "emulator"); }

  async lease(jobId: string, spec: DeviceSpec, options: LeaseOptions = {}): Promise<DeviceLease> {
    // `env` is the same object for the lease's whole life: a device booted, replaced or released later updates it in
    // place, so checks and the builder's shell always see the devices that are up now.
    const env: Record<string, string> = {};
    // Gradle needs the SDK whether or not an emulator is up, and the runner's own environment usually doesn't name it.
    if (spec.android) env.ANDROID_HOME = this.sdk;
    const platforms = platformsOf(spec);
    const session = `isobot:${jobId}`;
    const up: Partial<Record<Platform, Booted>> = {};
    const booting: Partial<Record<Platform, Promise<string>>> = {};
    /** The device a platform had before idle release shut it down, for the "fresh device" note. */
    const replaced: Partial<Record<Platform, string>> = {};
    const idleMs = (this.options.idleMinutes ?? DEFAULT_IDLE_MINUTES) * 60_000;
    let released = false;
    const say = (message: string) => { try { options.onEvent?.(message); } catch { /* a timeline note never breaks a boot */ } };
    const envKey = (p: Platform) => p === "ios" ? "ISOBOT_IOS_SIMULATOR" : "ANDROID_SERIAL";

    const bootOne = async (p: Platform, ensureOptions: EnsureOptions): Promise<string> => {
      let booted: { id: string; stop: () => Promise<void> };
      if (p === "ios") {
        const name = simulatorName(jobId);
        const giveBack = await this.acquire(p, name, session, ensureOptions, say);
        try {
          const udid = await this.bootSimulator(name, spec.ios!, say);
          booted = { id: udid, stop: async () => { try { await this.deleteSimulator(udid); } finally { giveBack(); } } };
        } catch (error) {
          giveBack();
          throw error;
        }
      } else {
        const port = await this.takePort();
        const avd = jobAvdName(jobId, port);
        let giveBack: () => void;
        try {
          giveBack = await this.acquire(p, avd, session, ensureOptions, say);
        } catch (error) {
          this.ports.delete(port);
          throw error;
        }
        try {
          const emulator = await this.bootEmulator(spec.android!.avd, port, avd, spec.android!.memoryMb);
          booted = { id: emulator.serial, stop: async () => { try { await emulator.stop(); } finally { giveBack(); } } };
        } catch (error) {
          giveBack();
          throw error;
        }
      }
      if (released) {
        await booted.stop().catch(() => undefined);
        throw new Error("the job's devices were released while one was booting");
      }
      up[p] = { ...booted, holds: 0, lastUsed: this.now() };
      env[envKey(p)] = booted.id;
      const old = replaced[p];
      delete replaced[p];
      const note = old
        ? `${platformLabel(p)} ${old} was shut down after ${idleMs / 60_000} idle minutes; booted a fresh one, ${booted.id}. Install the app on it again.`
        : `booted ${platformLabel(p)} ${booted.id}`;
      say(note);
      return note;
    };

    const ensure = async (wanted: Platform[], ensureOptions: EnsureOptions = {}): Promise<string[]> => {
      const notes: string[] = [];
      for (const p of PLATFORMS.filter(w => wanted.includes(w) && spec[w])) {
        if (released) throw new Error("the job's devices were already released");
        const device = up[p];
        if (device) { device.lastUsed = this.now(); continue; }
        booting[p] ??= bootOne(p, ensureOptions).finally(() => { delete booting[p]; });
        notes.push(await booting[p]!);
      }
      return notes;
    };

    const hold = (wanted: Platform[]) => {
      const held = wanted.map(p => up[p]).filter((d): d is Booted => Boolean(d));
      for (const device of held) device.holds++;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        for (const device of held) { device.holds--; device.lastUsed = this.now(); }
      };
    };

    const shutDown = async (p: Platform) => {
      const device = up[p];
      if (!device) return;
      delete up[p];
      if (env[envKey(p)] === device.id) delete env[envKey(p)];
      await device.stop().catch(error => console.warn(`[devices] ${jobId}: couldn't stop ${device.id}: ${(error as Error).message}`));
    };

    let sweeping = false;
    const releaseIdle = async (): Promise<string[]> => {
      if (sweeping || released) return [];
      sweeping = true;
      try {
        const idle = PLATFORMS.filter(p => up[p] && up[p]!.holds === 0 && this.now() - up[p]!.lastUsed >= idleMs);
        if (!idle.length) return [];
        // The builder drives its devices with argent too, which the runner doesn't see otherwise.
        const log = this.options.argentLog ? readTail(this.options.argentLog, 4 * 1024 * 1024) : "";
        const done: string[] = [];
        for (const p of idle) {
          const device = up[p]!;
          device.lastUsed = Math.max(device.lastUsed, argentLastUse(log, [device.id]));
          if (device.holds > 0 || this.now() - device.lastUsed < idleMs) continue;
          replaced[p] = device.id;
          await shutDown(p);
          const note = `shut down ${platformLabel(p)} ${device.id} after ${idleMs / 60_000} idle minutes; it boots again when needed`;
          say(note);
          done.push(note);
        }
        return done;
      } finally {
        sweeping = false;
      }
    };
    const timer = setInterval(() => { void releaseIdle().catch(() => undefined); }, Math.min(60_000, Math.max(1000, idleMs / 4)));
    timer.unref?.();

    const describe = () => platforms.map(p => {
      const what = p === "ios" ? `iOS simulator ${spec.ios!.deviceType}` : `Android emulator (a fresh copy of ${spec.android!.avd}, yours alone)`;
      const device = up[p];
      if (device) {
        return p === "ios"
          ? `- ${what}: UDID ${device.id} (booted; in the isobot shell it's $ISOBOT_IOS_SIMULATOR, e.g. \`xcodebuild test -destination "id=$ISOBOT_IOS_SIMULATOR"\`).`
          : `- ${what}: serial ${device.id} (booted; adb and Gradle pick it up from $ANDROID_SERIAL in the isobot shell).`;
      }
      return `- ${what}: not booted yet. It boots the first time you need it: call \`mcp__isobot__device\` with platform "${p}", or run an isobot shell command with devices: ["${p}"].`;
    }).join("\n");

    /**
     * Something outside the job can stop its devices mid-build (an idle reaper, memory pressure, a person). Checks
     * that then can't find the device fail for a reason no code change fixes, so the runner asks before each check
     * run: whatever was up and is now down boots again, and the answer names it.
     */
    const revive = async () => {
      const revived: string[] = [];
      for (const p of PLATFORMS) {
        const device = up[p];
        if (!device || booting[p]) continue;
        const alive = p === "ios" ? await this.simulatorBooted(device.id) : await this.emulatorUp(device.id);
        if (alive) continue;
        await shutDown(p);
        await ensure([p]);
        revived.push(`${platformLabel(p)} ${device.id} → ${up[p]!.id}`);
      }
      return revived;
    };

    const release = async () => {
      released = true;
      clearInterval(timer);
      await Promise.allSettled(Object.values(booting));
      for (const p of PLATFORMS) await shutDown(p);
    };

    const use = async <T>(wanted: Platform[], fn: () => Promise<T>, ensureOptions?: EnsureOptions): Promise<T> => {
      await ensure(wanted, ensureOptions);
      const done = hold(wanted);
      try { return await fn(); } finally { done(); }
    };

    return { env, platforms, describe, ensure, hold, use, release, revive, releaseIdle };
  }

  private async acquire(p: Platform, name: string, session: string, options: EnsureOptions, say: (m: string) => void): Promise<() => void> {
    const budget = this.options.budget;
    if (!budget) return () => undefined;
    return budget.acquire(p, name, session, { maxWaitMs: options.maxWaitMs, onWait: reason => say(`waiting for a ${platformLabel(p)} slot: ${reason}`) });
  }

  private async simulatorBooted(udid: string): Promise<boolean> {
    const list = await this.exec("xcrun", ["simctl", "list", "devices", "-j"], 120_000);
    // A failed listing says nothing about the device; don't reboot on it.
    if (list.code !== 0) return true;
    return simulatorState(list.stdout, udid) === "Booted";
  }

  private async emulatorUp(serial: string): Promise<boolean> {
    const state = await this.exec(this.adb, ["-s", serial, "get-state"], 30_000);
    return state.code === 0 && state.stdout.trim() === "device";
  }

  /**
   * A new simulator, booted slim when simslim is installed: a stock one runs every background daemon and took
   * 11-13 GB on the mini. A failed slim still boots (stock), so the job isn't lost to it.
   */
  private async bootSimulator(name: string, ios: NonNullable<DeviceSpec["ios"]>, say: (m: string) => void = () => undefined): Promise<string> {
    const created = await this.must("xcrun", ["simctl", "create", name, ios.deviceType, ...(ios.runtime ? [ios.runtime] : [])], 120_000, "create the iOS simulator");
    const udid = created.stdout.trim().split("\n").at(-1)!.trim();
    if (!/^[0-9A-F-]{36}$/i.test(udid)) throw new Error(`simctl create printed no UDID: ${created.stdout.slice(0, 200)}`);
    try {
      if (this.options.argent) {
        // Settings only take effect at boot, so this comes before it. A failure still boots (the tests then say so).
        const prepared = await this.exec(this.options.argent, ["run", "boot-device", "--udid", udid, "--prepareOnly"], 120_000);
        if (prepared.code !== 0 || prepared.timedOut) {
          const why = (prepared.stderr || prepared.stdout).trim().slice(-300) || (prepared.timedOut ? "timed out" : `exit ${prepared.code}`);
          console.warn(`[devices] argent couldn't prepare ${udid}'s accessibility settings: ${why}`);
          say(`argent couldn't apply its accessibility settings to simulator ${udid}, so e2e tests may not see the screen: ${why}`);
        }
      }
      if (this.options.simslim) {
        const except = ios.slimExcept ?? DEFAULT_SLIM_EXCEPT;
        const slim = await this.exec(this.options.simslim, ["on", udid, ...(except ? ["--except", except] : [])], BOOT_TIMEOUT_MS);
        if (slim.code !== 0 || slim.timedOut) {
          const why = (slim.stderr || slim.stdout).trim().slice(-300) || (slim.timedOut ? "timed out" : `exit ${slim.code}`);
          console.warn(`[devices] simslim couldn't slim ${udid}; booting it stock: ${why}`);
          say(`simslim couldn't slim simulator ${udid}, so it runs stock (more memory): ${why}`);
        }
      }
      await this.must("xcrun", ["simctl", "bootstatus", udid, "-b"], BOOT_TIMEOUT_MS, "boot the iOS simulator");
    } catch (error) {
      await this.deleteSimulator(udid);
      throw error;
    }
    return udid;
  }

  private async deleteSimulator(udid: string): Promise<void> {
    await this.exec("xcrun", ["simctl", "shutdown", udid], 120_000);
    await this.exec("xcrun", ["simctl", "delete", udid], 120_000);
  }

  /** A job's own AVD: the template's config.ini (system image, hardware) and nothing else. */
  private createJobAvd(template: string, name: string): () => void {
    const config = path.join(this.avdHome, `${template}.avd`, "config.ini");
    // The Mac's setup, not the change: the job waits and retries (the relay stops offering android meanwhile).
    if (!existsSync(config)) {
      throw new TransientError(`the template AVD ${template} doesn't exist on this Mac (no ${config}); create it in Android Studio or with avdmanager. ` +
        `isobot retries in ${MISSING_AVD_RETRY_MS / 60_000} minutes`, MISSING_AVD_RETRY_MS);
    }
    const dir = path.join(this.avdHome, `${name}.avd`);
    const remove = () => { rmSync(dir, { recursive: true, force: true }); rmSync(path.join(this.avdHome, `${name}.ini`), { force: true }); };
    remove();
    mkdirSync(dir, { recursive: true });
    copyFileSync(config, path.join(dir, "config.ini"));
    const target = /^target=(.*)$/m.exec(readText(path.join(this.avdHome, `${template}.ini`)))?.[1];
    writeFileSync(path.join(this.avdHome, `${name}.ini`), `avd.ini.encoding=UTF-8\npath=${dir}\npath.rel=avd/${name}.avd\n${target ? `target=${target}\n` : ""}`);
    return remove;
  }

  /** Reserves an emulator console port; the emulator's stop gives it back (or the caller, when it never boots). */
  private async takePort(): Promise<number> {
    await this.must(this.adb, ["start-server"], 60_000, "start adb");
    const running = emulatorSerials((await this.exec(this.adb, ["devices"], 30_000)).stdout).map(s => Number(s.slice("emulator-".length)));
    const port = freePort(new Set([...this.ports, ...running]));
    if (port === null) throw new TransientError("every isobot emulator port is in use");
    this.ports.add(port);
    return port;
  }

  private async bootEmulator(template: string, port: number, avd: string, memoryMb?: number): Promise<{ serial: string; stop: () => Promise<void> }> {
    const serial = `emulator-${port}`;
    let removeAvd: () => void;
    try {
      removeAvd = this.createJobAvd(template, avd);
    } catch (error) {
      this.ports.delete(port);
      throw error;
    }
    mkdirSync(this.logDir, { recursive: true });
    const log = openSync(path.join(this.logDir, `${serial}.log`), "w");
    const child = spawn(this.emulator, emulatorArgs(avd, port, memoryMb), {
      detached: true, stdio: ["ignore", log, log],
    });
    closeSync(log);
    child.unref();
    const stop = async () => {
      await this.exec(this.adb, ["-s", serial, "emu", "kill"], 60_000);
      for (let i = 0; i < 20 && child.exitCode === null; i++) await this.sleep(500);
      try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already exited */ }
      removeAvd();
      this.ports.delete(port);
    };
    try {
      const deadline = Date.now() + BOOT_TIMEOUT_MS;
      for (;;) {
        if (child.exitCode !== null) {
          const logFile = path.join(this.logDir, `${serial}.log`);
          throw emulatorExitError(template, child.exitCode, readTail(logFile), logFile);
        }
        const prop = await this.exec(this.adb, ["-s", serial, "shell", "getprop", "sys.boot_completed"], 30_000);
        if (prop.stdout.trim() === "1") break;
        if (Date.now() > deadline) throw new TransientError(`the Android emulator (${template}) didn't finish booting in ${BOOT_TIMEOUT_MS / 60_000} minutes`);
        await this.sleep(3000);
      }
    } catch (error) {
      await stop();
      throw error;
    }
    return { serial, stop };
  }

  async cleanupStale(): Promise<void> {
    const list = await this.exec("xcrun", ["simctl", "list", "devices", "-j"], 120_000);
    if (list.code === 0) for (const udid of staleSimulators(list.stdout)) await this.deleteSimulator(udid);
    const adb = await this.exec(this.adb, ["devices"], 30_000).catch(() => null);
    for (const serial of emulatorSerials(adb?.stdout ?? "")) {
      if (ANDROID_PORTS.includes(Number(serial.slice("emulator-".length)))) await this.exec(this.adb, ["-s", serial, "emu", "kill"], 60_000);
    }
    // Job AVDs a crashed runner left behind (their emulators were just stopped).
    for (const entry of existsSync(this.avdHome) ? readdirSync(this.avdHome) : []) {
      if (entry.startsWith(JOB_AVD_PREFIX)) rmSync(path.join(this.avdHome, entry), { recursive: true, force: true });
    }
  }

  private async must(command: string, args: string[], timeoutMs: number, what: string): Promise<RunResult> {
    const result = await this.exec(command, args, timeoutMs);
    if (result.code !== 0 || result.timedOut) {
      throw new TransientError(`couldn't ${what}: ${(result.stderr || result.stdout).trim().slice(-500) || (result.timedOut ? "timed out" : `exit ${result.code}`)}`);
    }
    return result;
  }
}

/** How long to wait before trying again when the template AVD is missing on this Mac. */
export const MISSING_AVD_RETRY_MS = 30 * 60_000;

/** How long to wait before trying again when someone else's emulator holds the AVD. */
export const LOCKED_AVD_RETRY_MS = 15 * 60_000;

/** How long to wait before trying again when the emulator finds too little free disk. */
export const LOW_DISK_RETRY_MS = 30 * 60_000;

/**
 * Why an emulator exited during boot. An AVD that another, writable emulator holds (one booted by
 * hand, Android Studio or another agent's argent session, without -read-only) is temporary: the job
 * waits for it rather than failing. Anything else is reported with the end of the emulator's log.
 */
export function emulatorExitError(avd: string, code: number, log: string, logFile: string): Error {
  if (/Another emulator instance is running/i.test(log)) {
    return new TransientError(
      `the AVD ${avd} is in use by an emulator isobot didn't start (booted without -read-only, e.g. by Android Studio or another agent's argent session). ` +
      `isobot retries in ${LOCKED_AVD_RETRY_MS / 60_000} minutes; shut that emulator down, or boot it with -read-only, to free it.`,
      LOCKED_AVD_RETRY_MS,
    );
  }
  if (/not have enough disk space/i.test(log)) {
    return new TransientError(
      `the Mac is out of disk space for the Android emulator (it needs room for the AVD's data partition). ` +
      `isobot retries in ${LOW_DISK_RETRY_MS / 60_000} minutes; free space (DerivedData, old simulators and AVDs) to unblock it. See ${logFile}`,
      LOW_DISK_RETRY_MS,
    );
  }
  const last = log.split("\n").map(line => line.trim()).filter(line => /ERROR|FATAL|PANIC/i.test(line)).slice(-3).join(" / ");
  return new Error(`the emulator exited with ${code}${last ? `: ${last.slice(0, 400)}` : ""}; see ${logFile}`);
}

function readText(file: string): string {
  try { return readTail(file, 64_000); } catch { return ""; }
}

function readTail(file: string, bytes = 16_384): string {
  try {
    const size = statSync(file).size;
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    const fd = openSync(file, "r");
    try { readSync(fd, buffer, 0, length, size - length); } finally { closeSync(fd); }
    return buffer.toString("utf8");
  } catch {
    return "";
  }
}

const defaultExec: Exec = (command, args, timeoutMs) => run(command, args, { cwd: homedir(), timeoutMs }).catch(error => ({
  code: 127, stdout: "", stderr: (error as Error).message, timedOut: false,
}));
