import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { policyFor, type NightlyE2eConfig, type RunnerConfig } from "./config.js";
import { localDay } from "./content.js";
import { changedTests, DEVICE_ENV, DEVICE_TEST_TIMEOUT_MS, runDeviceTests, testPlatform, type DeviceRun } from "./deviceChecks.js";
import { platformLabel, PLATFORMS, type DeviceSpec, type Devices, type Platform } from "./devices.js";
import type { GitHubApi } from "./github.js";
import { matchesGlob, type CheckReport } from "./policy.js";
import type { Store } from "./store.js";

/**
 * The nightly e2e regression run (docs/review.md, "Nightly e2e"): once a night, at a quiet hour, each repository with
 * `e2eNightly.enabled` gets its whole `.argent/e2e` suite run on `main`, on the runner's own background-class devices.
 *
 * It reuses what a PR's device tests use (deviceChecks.ts, pipeline.ts): the same device lease (devices.ts, through
 * the runner's DeviceBudget and devicepool's background class, so it never takes an interactive slot), the same check
 * sandbox, and the same refusals (`script:` steps, `run:` fragments, `e2e-execute`, device ids). Each test runs on its
 * own with `argent e2e run <test>`, so an unsafe test is refused alone instead of failing the suite. The app gets onto
 * the fresh device through the repository's `setup` commands (isobot config, never the repository's own files), under
 * the check sandbox too.
 *
 * A night with failures opens or updates ONE issue per repository, labelled `e2e-nightly`, listing each failing test
 * with its output tail and the command that reproduces it; the next night where every test that ran passed closes it.
 * When no device slot frees up within `deviceWaitMinutes` the night is skipped and said so: nothing waits on it.
 * Failure screenshots stay on the runner Mac, outside the checkout, under the temp directory the sandbox can write.
 */

export const E2E_NIGHTLY_LABEL = "e2e-nightly";
/** The marker on the issue the run keeps up to date (one per repository). */
export const E2E_NIGHTLY_MARKER = "<!-- isobot:e2e-nightly -->";

/** Hours after `hour` in which a night's run may still start; a runner down longer than that misses the night. */
export const NIGHT_WINDOW_HOURS = 4;
const DEFAULT_HOUR = 3;
const DEFAULT_MAX_MINUTES = 180;
const DEFAULT_DEVICE_WAIT_MINUTES = 30;
/** Setup (build and install) gets at most this long, inside the overall cap. */
const SETUP_TIMEOUT_MS = 60 * 60_000;
/** The commands before one test (clearing the app's data) get at most this long. */
const BEFORE_EACH_TIMEOUT_MS = 2 * 60_000;
/** Nights of failure evidence kept per repository. */
const KEEP_NIGHTS = 7;
/** GitHub refuses issue bodies over 65536 characters. */
const MAX_BODY = 60_000;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export interface NightlyE2eSettings {
  platforms: Platform[];
  hour: number;
  testTimeoutMs: number;
  maxMs: number;
  deviceWaitMs: number;
  setup: Partial<Record<Platform, string[]>>;
  beforeEach: Partial<Record<Platform, string[]>>;
  skip: string[];
}

/** A repository's settings with defaults filled in: platforms default to every platform its `devices` has. */
export function nightlySettings(config: NightlyE2eConfig, devices: DeviceSpec | undefined): NightlyE2eSettings {
  const has = PLATFORMS.filter(p => Boolean(devices?.[p]));
  return {
    platforms: (config.platforms ?? has).filter(p => has.includes(p)),
    hour: config.hour ?? DEFAULT_HOUR,
    testTimeoutMs: (config.testTimeoutMinutes ?? DEVICE_TEST_TIMEOUT_MS / 60_000) * 60_000,
    maxMs: (config.maxMinutes ?? DEFAULT_MAX_MINUTES) * 60_000,
    deviceWaitMs: (config.deviceWaitMinutes ?? DEFAULT_DEVICE_WAIT_MINUTES) * 60_000,
    setup: config.setup ?? {},
    beforeEach: config.beforeEach ?? {},
    skip: config.skip ?? [],
  };
}

/**
 * The night `now` belongs to for a run at `hour`: the local day the window opened on, so a window that crosses
 * midnight (hour 23) is still one night. Null outside the window.
 */
export function nightOf(now: Date, hour: number): string | null {
  const since = (now.getHours() - hour + 24) % 24;
  if (since >= NIGHT_WINDOW_HOURS) return null;
  const opened = new Date(now);
  opened.setHours(now.getHours() - since, 0, 0, 0);
  return localDay(opened);
}

/** Every e2e test under .argent/e2e, workspace-relative and sorted, by the rules a PR's tests follow (changedTests). */
export function listTests(workspace: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    let entries;
    try { entries = readdirSync(path.join(workspace, dir), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile() && entry.name.endsWith(".yaml")) found.push(rel);
    }
  };
  walk(".argent/e2e");
  return changedTests(found.map(p => ({ path: p }))).sort();
}

/** What one night's run of a repository found. */
export interface NightlyReport {
  repo: string;
  night: string;
  sha: string;
  at: string;
  /** green: every test that ran passed. failing: a test or a setup failed. partial: no failures, but some didn't run. skipped: no device. empty: no tests. */
  status: "green" | "failing" | "partial" | "skipped" | "empty";
  runs: DeviceRun[];
  /** A platform whose setup (build and install) failed: its tests didn't run. */
  setupFailed: { platform: Platform; command: string; output: string }[];
  /** A platform that got no device in time, with why. */
  skipped: { platform: Platform; reason: string }[];
  /** Tests left when the overall time cap ran out. */
  notRun: string[];
  /** Where argent left failure screenshots, on the runner Mac. */
  out: string;
  /** The issue that lists the failures, when there is one. */
  issue?: string;
  minutes: number;
}

export interface NightlyE2eDeps {
  config: RunnerConfig;
  store: Store;
  github: Pick<GitHubApi, "defaultBranch" | "issuesWithLabel" | "createIssue" | "editIssue" | "comment" | "closeIssue"> & {
    ensureLabel?(owner: string, repo: string, name: string, color: string, description: string): Promise<void>;
  };
  repo(owner: string, repo: string): { sync(branch: string): Promise<string>; checkoutAt(sha: string, name: string): Promise<string>; removeWorkspace(name: string): Promise<void> };
  /** The runner's job devices (the same budget and devicepool gate builds use). */
  devices: Pick<Devices, "lease" | "boots">;
  /** Commands in `cwd` under the check sandbox when `sandbox` is set (main.ts `checks`). */
  checks(cwd: string, commands: string[], options: { timeoutMs?: number; sandbox: boolean; env?: Record<string, string> }): Promise<CheckReport>;
  notify(text: string): Promise<unknown>;
  now?(): Date;
  /** The runner is stopping: no new test starts, and the night is run again after the restart. */
  stopping?(): boolean;
  /** Where failure evidence goes (default: the temp directory, which the check sandbox can write). */
  outRoot?: string;
  /** Lists a checkout's tests and reads one (default: the file system). */
  listTests?(workspace: string): string[];
  read?(workspace: string, test: string): string;
}

class Stopped extends Error {}

export class NightlyE2e {
  constructor(private deps: NightlyE2eDeps) {}

  private now(): Date { return this.deps.now?.() ?? new Date(); }

  /** Repositories with `e2eNightly.enabled` and a device for at least one of its platforms. */
  repos(): string[] {
    return Object.keys(this.deps.config.repos).filter(r => {
      const policy = policyFor(this.deps.config, r);
      return policy.autonomy !== "off" && policy.e2eNightly?.enabled === true && this.settings(r).platforms.length > 0;
    });
  }

  enabled(): boolean { return this.repos().length > 0; }

  settings(repo: string): NightlyE2eSettings {
    const policy = policyFor(this.deps.config, repo);
    return nightlySettings(policy.e2eNightly ?? {}, policy.devices);
  }

  snapshot(repo: string): NightlyReport | null {
    return JSON.parse(this.deps.store.cursor(`e2e-nightly:last:${repo.toLowerCase()}`) ?? "null") as NightlyReport | null;
  }

  /**
   * Runs the next repository whose night is due (inside its window, not run tonight), one per call so the loop isn't
   * held up. `force` runs now, outside the window; `only` picks the repository.
   */
  async tick(force = false, only?: string): Promise<NightlyReport | null> {
    const now = this.now();
    const repo = this.repos().find(r => {
      if (only && r.toLowerCase() !== only.toLowerCase()) return false;
      if (force) return true;
      const night = nightOf(now, this.settings(r).hour);
      return night !== null && this.deps.store.cursor(`e2e-nightly:night:${r.toLowerCase()}`) !== night;
    });
    if (!repo) return null;
    const key = `e2e-nightly:night:${repo.toLowerCase()}`;
    // Marked before it runs, so a run that throws isn't started again every few minutes.
    const night = nightOf(now, this.settings(repo).hour) ?? localDay(now);
    this.deps.store.setCursor(key, night);
    try {
      return await this.run(repo, night);
    } catch (error) {
      if (error instanceof Stopped) {
        this.deps.store.deleteCursor(key);
        return null;
      }
      const message = (error as Error).message.slice(0, 300);
      this.deps.store.event(null, "e2e_nightly_error", `${repo}: ${message}`);
      console.warn(`[e2e-nightly] ${repo}: ${message}`);
      await this.deps.notify(`⚠️ **Nightly e2e** · ${repo}: couldn't run (${message})`).catch(() => undefined);
      return null;
    }
  }

  async run(repo: string, night: string): Promise<NightlyReport> {
    const { store, github } = this.deps;
    const [owner, name] = repo.split("/");
    const settings = this.settings(repo);
    const policy = policyFor(this.deps.config, repo);
    const started = this.now().getTime();
    const deadline = started + settings.maxMs;
    const remaining = () => deadline - this.now().getTime();
    const git = this.deps.repo(owner, name);
    const sha = await git.sync(await github.defaultBranch(owner, name));
    const ws = `e2e-nightly__${Date.now()}`;
    const dir = await git.checkoutAt(sha, ws);
    const out = this.evidenceDir(owner, name, night);
    const runs: DeviceRun[] = [];
    const setupFailed: NightlyReport["setupFailed"] = [];
    const skipped: NightlyReport["skipped"] = [];
    const notRun: string[] = [];
    try {
      const read = (test: string) => this.deps.read ? this.deps.read(dir, test) : readFileSync(path.join(dir, test), "utf8");
      const byPlatform = new Map<Platform, { test: string; text: string }[]>();
      for (const test of (this.deps.listTests ?? listTests)(dir)) {
        if (settings.skip.some(glob => matchesGlob(path.basename(test, ".yaml"), glob))) continue;
        let text: string;
        try { text = read(test); } catch { continue; }
        // Tests for other targets (chromium, macos) and platforms this run doesn't cover are left out, not refused.
        const platform = testPlatform(text);
        if (!platform || !settings.platforms.includes(platform)) continue;
        byPlatform.set(platform, [...byPlatform.get(platform) ?? [], { test, text }]);
      }
      if (byPlatform.size) {
        const spec: DeviceSpec = Object.fromEntries([...byPlatform.keys()].map(p => [p, policy.devices![p]]));
        const lease = await this.deps.devices.lease(`nightly-${name}`, spec, { onEvent: message => console.log(`[e2e-nightly] ${repo}: ${message}`) });
        try {
          for (const [platform, tests] of byPlatform) {
            if (this.deps.devices.boots && !this.deps.devices.boots(platform)) {
              skipped.push({ platform, reason: `this runner boots no ${platformLabel(platform)}s` });
              continue;
            }
            if (remaining() <= 0) { notRun.push(...tests.map(t => t.test)); continue; }
            try {
              // The same budget and devicepool gate as a build's devices: a slot the owner or a job holds is waited
              // for only this long, then the platform sits the night out.
              await lease.ensure([platform], { maxWaitMs: Math.min(settings.deviceWaitMs, Math.max(remaining(), 0)) });
            } catch (error) {
              skipped.push({ platform, reason: (error as Error).message.slice(0, 300) });
              continue;
            }
            // Held for the whole platform: an idle release between tests would lose the installed app.
            const done = lease.hold([platform]);
            try {
              const setup = settings.setup[platform] ?? [];
              if (setup.length) {
                const report = await this.deps.checks(dir, setup, { sandbox: true, env: lease.env, timeoutMs: Math.min(SETUP_TIMEOUT_MS, remaining()) });
                if (!report.passed) {
                  const failed = report.results.find(r => !r.ok);
                  setupFailed.push({ platform, command: failed?.command ?? setup[0], output: (failed?.output ?? "").slice(-3000) });
                  continue;
                }
              }
              for (const { test, text } of tests) {
                if (this.deps.stopping?.()) throw new Stopped();
                if (remaining() <= 0) { notRun.push(test); continue; }
                const before = settings.beforeEach[platform] ?? [];
                const [result] = await runDeviceTests([test], {
                  workspace: dir, platforms: [platform], out, read: () => text,
                  run: async command => {
                    if (before.length) {
                      const ready = await this.deps.checks(dir, before, { sandbox: true, env: lease.env, timeoutMs: BEFORE_EACH_TIMEOUT_MS });
                      if (!ready.passed) console.warn(`[e2e-nightly] ${repo}: before ${test}: ${(ready.results.find(r => !r.ok)?.output ?? "").slice(-300)}`);
                    }
                    return this.deps.checks(dir, [command], { sandbox: true, env: lease.env, timeoutMs: Math.max(60_000, Math.min(settings.testTimeoutMs, remaining())) });
                  },
                });
                if (result) runs.push(result);
              }
            } finally {
              done();
            }
          }
        } finally {
          await lease.release();
        }
      }
    } finally {
      await git.removeWorkspace(ws).catch(() => undefined);
    }
    const failures = runs.filter(r => !r.ok && !r.refused);
    const ran = runs.filter(r => !r.refused);
    const status: NightlyReport["status"] = failures.length || setupFailed.length ? "failing"
      : !ran.length && skipped.length ? "skipped"
      : !ran.length && !notRun.length ? "empty"
      : skipped.length || notRun.length ? "partial"
      : "green";
    const report: NightlyReport = {
      repo, night, sha, at: this.now().toISOString(), status, runs, setupFailed, skipped, notRun, out,
      minutes: Math.round((this.now().getTime() - started) / 60_000),
    };
    const issue = await this.reportIssue(owner, name, report).catch(error => {
      console.warn(`[e2e-nightly] ${repo}: issue not updated: ${(error as Error).message}`);
      return undefined;
    });
    if (issue) report.issue = issue;
    store.setCursor(`e2e-nightly:last:${repo.toLowerCase()}`, JSON.stringify({ ...report, runs: runs.map(r => ({ ...r, output: r.ok ? "" : r.output.slice(-1500) })) }));
    store.setCursor(`e2e-nightly:failing:${repo.toLowerCase()}`, JSON.stringify(failingNames(report)));
    store.event(null, "e2e_nightly", `${repo}: ${status}, ${summary(report)}`);
    await this.deps.notify(feedLine(report)).catch(() => undefined);
    return report;
  }

  /** Opens or updates the repository's one `e2e-nightly` issue on failures; closes it on a green night. Returns its URL. */
  private async reportIssue(owner: string, name: string, report: NightlyReport): Promise<string | undefined> {
    const { github, store } = this.deps;
    const repo = `${owner}/${name}`;
    const open = (await github.issuesWithLabel(owner, name, E2E_NIGHTLY_LABEL)).find(i => (i.body ?? "").includes(E2E_NIGHTLY_MARKER));
    if (report.status === "green") {
      if (!open) return undefined;
      await github.comment(owner, name, open.number, `✅ Every e2e test passed on \`main\` at ${report.sha.slice(0, 12)} (${report.night}, ${plural(report.runs.filter(r => !r.refused).length, "test")}). Closing.`);
      await github.closeIssue(owner, name, open.number);
      return open.url;
    }
    if (report.status !== "failing") return open?.url;
    const title = `Nightly e2e: ${plural(failingNames(report).length, "failure")} on main`;
    const body = issueBody(repo, report, this.settings(repo));
    if (open) {
      await github.editIssue(owner, name, open.number, title, body);
      const before = JSON.parse(store.cursor(`e2e-nightly:failing:${repo.toLowerCase()}`) ?? "[]") as string[];
      const now = failingNames(report);
      const added = now.filter(t => !before.includes(t));
      const fixed = before.filter(t => !now.includes(t));
      // One comment when the set changes, so the issue's followers hear about new breakage; the body has the details.
      if (added.length || fixed.length) {
        await github.comment(owner, name, open.number, [
          `Night of ${report.night} (\`main\` at ${report.sha.slice(0, 12)}):`,
          ...(added.length ? [`- Newly failing: ${added.map(t => `\`${t}\``).join(", ")}`] : []),
          ...(fixed.length ? [`- Passing again or not run: ${fixed.map(t => `\`${t}\``).join(", ")}`] : []),
        ].join("\n"));
      }
      return open.url;
    }
    await github.ensureLabel?.(owner, name, E2E_NIGHTLY_LABEL, "b60205", "isobot's nightly e2e run found failures on main").catch(() => undefined);
    const issue = await github.createIssue(owner, name, title, body, [E2E_NIGHTLY_LABEL]);
    // isobot's own report, not something for triage to turn into a proposal (the owner can still approve a fix).
    store.markSeen("triage", `github:${repo}#${issue.number}`.toLowerCase());
    store.event(null, "e2e_nightly_issue", `${repo}: ${title} ${issue.url}`);
    return issue.url;
  }

  /** A fresh folder for tonight's evidence, outside the checkout; nights past KEEP_NIGHTS are deleted. */
  private evidenceDir(owner: string, name: string, night: string): string {
    const root = path.join(this.deps.outRoot ?? path.join(tmpdir(), "isobot-e2e-nightly"), `${owner}-${name}`.replace(/[^\w.-]/g, "-"));
    const out = path.join(root, night);
    try {
      rmSync(out, { recursive: true, force: true });
      mkdirSync(out, { recursive: true });
      const nights = readdirSync(root).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
      for (const old of nights.slice(0, Math.max(0, nights.length - KEEP_NIGHTS))) rmSync(path.join(root, old), { recursive: true, force: true });
    } catch (error) {
      console.warn(`[e2e-nightly] ${owner}/${name}: evidence folder: ${(error as Error).message}`);
    }
    return out;
  }
}

/** Failing tests, and each platform whose setup failed (as `setup (<platform>)`), for the issue's title and diffs. */
function failingNames(report: NightlyReport): string[] {
  return [...report.setupFailed.map(s => `setup (${s.platform})`), ...report.runs.filter(r => !r.ok && !r.refused).map(r => r.test)];
}

function summary(report: NightlyReport): string {
  const ran = report.runs.filter(r => !r.refused);
  const passed = ran.filter(r => r.ok).length;
  const refused = report.runs.length - ran.length;
  const parts = [ran.length ? `${passed} of ${plural(ran.length, "test")} passed` : "no tests ran"];
  if (report.setupFailed.length) parts.push(`setup failed on ${report.setupFailed.map(s => s.platform).join(", ")}`);
  if (refused) parts.push(`${refused} refused`);
  if (report.notRun.length) parts.push(`${report.notRun.length} not run (time cap)`);
  for (const s of report.skipped) parts.push(`${s.platform} skipped: ${s.reason}`);
  return parts.join("; ");
}

/** The post for isobot's feed (Discord staff channel). */
export function feedLine(report: NightlyReport): string {
  const mark = { green: "✅", failing: "❌", partial: "⚠️", skipped: "⏭️", empty: "ℹ️" }[report.status];
  const ran = report.runs.filter(r => !r.refused);
  const tail = report.status === "skipped" ? " Skipped tonight; tomorrow night tries again."
    : report.status === "empty" ? " No e2e tests for its platforms." : "";
  const issue = report.issue ? ` <${report.issue}>` : "";
  const evidence = report.status === "failing" && ran.some(r => !r.ok) ? `\nFailure screenshots on the runner Mac: \`${report.out}\`` : "";
  return `${mark} **Nightly e2e** · ${report.repo} at ${report.sha.slice(0, 8)}: ${summary(report)} (${report.minutes} min).${tail}${issue}${evidence}`;
}

/** The line that runs one test on the reader's own simulator or emulator, as the runner did. */
export function reproduceCommand(test: string, platform: Platform): string {
  return `argent e2e run '${test}' --platform ${platform} --device "$${DEVICE_ENV[platform]}"`;
}

/** The issue: each failure with its output tail and the commands that reproduce it, then what else happened. */
export function issueBody(repo: string, report: NightlyReport, settings: NightlyE2eSettings): string {
  const failures = report.runs.filter(r => !r.ok && !r.refused);
  const ran = report.runs.filter(r => !r.refused);
  const refused = report.runs.filter(r => r.refused);
  const platforms = [...new Set([...failures.map(r => r.platform), ...report.setupFailed.map(s => s.platform)])];
  const setupFor = (p: Platform) => settings.setup[p] ?? [];
  const reproduce = platforms.map(p => [
    `**${p === "ios" ? "iOS" : "Android"}**: with \`${DEVICE_ENV[p]}\` set to your own ${platformLabel(p)} (never a real phone: tests may reset app data)${setupFor(p).length ? ", build and install the app as the runner did:" : ", with a Debug build of the app installed:"}`,
    ...(setupFor(p).length ? ["```sh", ...setupFor(p), "```"] : []),
    ...(settings.beforeEach[p]?.length ? ["Then, before each test:", "```sh", ...settings.beforeEach[p]!, "```"] : []),
  ].join("\n")).join("\n\n");
  // Long output tails are cut to fit GitHub's limit, each failure getting an equal share.
  const share = Math.max(400, Math.min(2500, Math.floor((MAX_BODY - 8000) / Math.max(1, failures.length + report.setupFailed.length))));
  const fence = (text: string) => `\`\`\`\n${text.trim().slice(-share).replaceAll("```", "ʼʼʼ")}\n\`\`\``;
  const body = [
    `isobot's nightly e2e run found failures on \`main\` at https://github.com/${repo}/commit/${report.sha} (night of ${report.night}).`,
    "",
    `${ran.length - failures.length} of ${plural(ran.length, "test")} passed${refused.length ? `, ${refused.length} not run (refused)` : ""}${report.notRun.length ? `, ${report.notRun.length} not run (time cap)` : ""}.`,
    "",
    ...(reproduce ? ["### Reproduce", "", reproduce, ""] : []),
    ...report.setupFailed.flatMap(s => [`### ❌ Setup on ${s.platform}: \`${s.command}\``, "", `No ${s.platform} tests ran.`, "", fence(s.output), ""]),
    ...failures.flatMap(r => [`### ❌ \`${r.test}\` (${r.platform})`, "", "```sh", reproduceCommand(r.test, r.platform), "```", "", fence(r.output), ""]),
    ...(refused.length ? ["### Not run", "", "The runner refuses tests it can't keep inside its sandbox or on its own devices (docs/review.md, Device checks):", "",
      ...refused.map(r => `- \`${r.test}\`: ${r.refused}`), ""] : []),
    ...(report.notRun.length ? [`Not reached before the ${Math.round(settings.maxMs / 60_000)}-minute cap: ${report.notRun.map(t => `\`${t}\``).join(", ")}`, ""] : []),
    ...(report.skipped.length ? report.skipped.map(s => `${s.platform} skipped: ${s.reason}`).concat([""]) : []),
    "---",
    `<sub>Updated each night by isobot's nightly e2e run; closed by the first night where every test that runs passes.</sub>`,
    E2E_NIGHTLY_MARKER,
  ].join("\n");
  return body.length > MAX_BODY ? `${body.slice(0, MAX_BODY - E2E_NIGHTLY_MARKER.length - 20)}\n\n…(cut)\n${E2E_NIGHTLY_MARKER}` : body;
}
