import { readdirSync } from "node:fs";
import path from "node:path";
import type { GateConfig, RunnerConfig } from "./config.js";
import { policyFor } from "./config.js";
import type { DeviceLease, Devices } from "./devices.js";
import type { Store } from "./store.js";

/**
 * The release gate (`train.gate`): the app's own release check (a smoke test of a Release build on a simulator, say),
 * run before a TestFlight build is uploaded, and before the weekly production release when a build it takes never
 * passed it.
 *
 * "When needed": the gate runs when files under `paths` changed since the last commit that passed it (or on every
 * ship without `paths`). A ship that skips it is covered by that earlier pass, so every build on record is either
 * gated or covered; production.ts runs it for builds that are neither (made before the gate was configured).
 *
 * Results go in the `train:<repo>:gate` cursor (newest last), so a skipped run can say where the gate last passed.
 */

export interface GateRecord {
  sha: string;
  ok: boolean;
  ms: number;
  at: string;
  /** What ran it: a ship (`train`) or the weekly release (`production`). */
  trigger: "train" | "production";
  version?: string;
  build?: string;
}

export interface GateDecision {
  run: boolean;
  /** Why, for the ship issue and the step event: "3 gated files changed since abc1234", "covered by abc1234". */
  reason: string;
  /** With `run` false: the commit whose pass covers this one. */
  coveredBy?: string;
}

const MAX_RECORDS = 50;
/** How long a gate waits for a free simulator slot before it fails the ship. */
const DEVICE_WAIT_MS = 60 * 60_000;
const DEFAULT_TIMEOUT_MINUTES = 60;

export function gateKey(owner: string, repo: string): string {
  return `train:${owner}/${repo}:gate`.toLowerCase();
}

export function gateRecords(store: Store, owner: string, repo: string): GateRecord[] {
  try {
    return JSON.parse(store.cursor(gateKey(owner, repo)) || "[]") as GateRecord[];
  } catch {
    return [];
  }
}

export function recordGate(store: Store, owner: string, repo: string, record: GateRecord): void {
  store.setCursor(gateKey(owner, repo), JSON.stringify([...gateRecords(store, owner, repo), record].slice(-MAX_RECORDS)));
}

export function lastGatePass(records: GateRecord[]): GateRecord | null {
  return [...records].reverse().find(r => r.ok) ?? null;
}

/** Whether a repo-relative file is under one of the gate's path prefixes (a prefix without a trailing / also matches a file). */
export function gatedFile(file: string, paths: string[]): boolean {
  return paths.some(prefix => prefix.endsWith("/") ? file.startsWith(prefix) : file === prefix || file.startsWith(`${prefix}/`));
}

/**
 * Whether the gate must run for `sha`. `changedFiles(from, to)` lists the files that differ between two commits; when it
 * throws (the old commit is gone, say), the gate runs.
 */
export async function gateDecision(gate: GateConfig, records: GateRecord[], sha: string,
  changedFiles?: (from: string, to: string) => Promise<string[]>): Promise<GateDecision> {
  const pass = lastGatePass(records);
  const short = (s: string) => s.slice(0, 12);
  if (pass?.sha === sha) return { run: false, reason: `passed at ${short(sha)} already`, coveredBy: sha };
  if (!gate.paths?.length) return { run: true, reason: "the gate runs on every ship (no paths)" };
  if (!pass) return { run: true, reason: "no gate pass on record" };
  if (!changedFiles) return { run: true, reason: `can't compare with ${short(pass.sha)}` };
  let files: string[];
  try {
    files = await changedFiles(pass.sha, sha);
  } catch (error) {
    return { run: true, reason: `can't compare with ${short(pass.sha)}: ${(error as Error).message.slice(0, 200)}` };
  }
  const gated = files.filter(file => gatedFile(file, gate.paths!));
  if (gated.length) {
    return { run: true, reason: `${gated.length} gated file${gated.length === 1 ? "" : "s"} changed since the last pass at ${short(pass.sha)} (${gated.slice(0, 3).join(", ")}${gated.length > 3 ? ", …" : ""})` };
  }
  return { run: false, reason: `no gated files changed since the last pass at ${short(pass.sha)}`, coveredBy: pass.sha };
}

/** The .app inside an Xcode archive, or null. */
export function archivedApp(archive: string): string | null {
  try {
    const dir = path.join(archive, "Products", "Applications");
    const app = readdirSync(dir).find(name => name.endsWith(".app"));
    return app ? path.join(dir, app) : null;
  } catch {
    return null;
  }
}

export interface GateRunnerDeps {
  config: RunnerConfig;
  store: Store;
  run(cwd: string, command: string, timeoutMs: number, env?: Record<string, string>): Promise<{ ok: boolean; output: string }>;
  /** For `device` gates: the runner's devices (the same leases and budget as jobs' devices). */
  devices?: Devices;
  /** Where a gate run keeps its evidence (`ISOBOT_GATE_OUTPUT`). */
  outputDir(owner: string, repo: string, label: string): string;
  now?: () => Date;
}

export interface GateRun {
  sha: string;
  /** The checkout of `sha` it runs in. */
  dir: string;
  trigger: GateRecord["trigger"];
  version?: string;
  build?: string;
  /** The ship's environment (ISOBOT_VERSION, …); the gate adds ISOBOT_GATE_OUTPUT, the device and ISOBOT_ARCHIVE_APP. */
  env?: Record<string, string>;
  /** An Xcode archive of the same commit, whose .app the gate can test (ISOBOT_ARCHIVE_APP). */
  archive?: string;
}

export class GateRunner {
  constructor(private deps: GateRunnerDeps) {}

  /** Runs the gate once, records it, and returns the outcome. A device it can't get fails the gate. */
  async run(owner: string, repo: string, gate: GateConfig, r: GateRun): Promise<{ ok: boolean; output: string; ms: number }> {
    const { store } = this.deps;
    const now = () => this.deps.now?.() ?? new Date();
    const label = `${r.version ?? "release"}-${r.build ?? r.sha.slice(0, 12)}`;
    const env: Record<string, string> = { ...r.env, ISOBOT_GATE_OUTPUT: this.deps.outputDir(owner, repo, label), ISOBOT_COMMIT: r.sha };
    const app = r.archive ? archivedApp(r.archive) : null;
    if (app) env.ISOBOT_ARCHIVE_APP = app;
    const started = Date.now();
    let lease: DeviceLease | null = null;
    let result: { ok: boolean; output: string };
    try {
      if (gate.device) {
        const spec = policyFor(this.deps.config, `${owner}/${repo}`).devices?.[gate.device];
        if (!this.deps.devices || !spec) throw new Error(`the gate needs an ${gate.device} device, and ${owner}/${repo} has no devices.${gate.device} (or this runner boots none)`);
        lease = await this.deps.devices.lease(`gate-${repo}-${label}`, { [gate.device]: spec }, { onEvent: message => console.log(`[gate] ${owner}/${repo}: ${message}`) });
        await lease.ensure([gate.device], { maxWaitMs: DEVICE_WAIT_MS });
        Object.assign(env, lease.env);
      }
      const hold = lease?.hold([gate.device!]);
      try {
        result = await this.deps.run(r.dir, gate.command, (gate.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES) * 60_000, env);
      } finally {
        hold?.();
      }
    } catch (error) {
      result = { ok: false, output: `the gate couldn't run: ${(error as Error).message}` };
    } finally {
      await lease?.release().catch(error => console.warn(`[gate] ${owner}/${repo}: couldn't release devices: ${(error as Error).message}`));
    }
    const ms = Date.now() - started;
    recordGate(store, owner, repo, { sha: r.sha, ok: result.ok, ms, at: now().toISOString(), trigger: r.trigger,
      ...(r.version ? { version: r.version } : {}), ...(r.build ? { build: r.build } : {}) });
    return { ...result, ms };
  }
}
