import { readFileSync } from "node:fs";
import path from "node:path";
import type { Platform, TestBuild } from "./devices.js";
import type { CheckReport } from "./policy.js";

/**
 * Device checks (docs/review.md, "Device checks"): what the reviewer wants confirmed by running the app, kept apart
 * from blockers (owner decisions). A check a simulator or emulator can settle goes back to the builder, which
 * writes an argent e2e test for it; the runner then runs the change's e2e tests itself on the job's devices, so the
 * reviewer judges results the runner saw, not the builder's account of them. A check that needs real hardware or
 * real data stays with the owner, with the command that runs its test on their phone.
 */
export interface DeviceCheck {
  /** What running the app should show, stated so a test can confirm it. */
  check: string;
  platform: "ios" | "android" | "web";
  /** Needs a physical device, the owner's real data or account, or hardware a simulator lacks. */
  physical: boolean;
}

/** One e2e test the runner ran on a job device. */
export interface DeviceRun {
  /** Workspace-relative path, e.g. .argent/e2e/export-all-time.yaml. */
  test: string;
  platform: Platform;
  ok: boolean;
  /** The tail of argent's output: every step on a failure, the outcome on a pass. */
  output: string;
  /** Why the runner didn't run it (an unsafe step, no device for its platform); then `ok` is false. */
  refused?: string;
}

/** Most device checks per review, and most tests the runner runs per change. */
export const MAX_DEVICE_CHECKS = 8;
export const MAX_DEVICE_TESTS = 6;
/** Per test: a launch can take half a minute on a cold simulator, and tests wait for UI. */
export const DEVICE_TEST_TIMEOUT_MS = 10 * 60_000;
/** Building and installing the app: a clean React Native build takes far longer than one test. */
export const DEVICE_INSTALL_TIMEOUT_MS = 30 * 60_000;

export function parseDeviceChecks(value: unknown): DeviceCheck[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): DeviceCheck[] => {
    const v = (item ?? {}) as Partial<DeviceCheck>;
    const check = String(v.check ?? "").trim().slice(0, 1000);
    if (!check) return [];
    const platform = v.platform === "android" || v.platform === "web" ? v.platform : "ios";
    // Anything but an explicit false is the safe reading: a check that might need the owner's phone stays theirs.
    return [{ check, platform, physical: v.physical !== false }];
  }).slice(0, MAX_DEVICE_CHECKS);
}

/** Checks the builder can settle on this job's own devices: not physical, on a platform the job has. */
export function runnableChecks(checks: DeviceCheck[] | undefined, platforms: Platform[]): DeviceCheck[] {
  return (checks ?? []).filter(c => !c.physical && c.platform !== "web" && platforms.includes(c.platform));
}

/** argent's name rule (letters, digits, _ and -), in .argent/e2e. Anything else isn't run, so a path is safe in a shell line. */
const TEST_PATH = /^\.argent\/e2e\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.yaml$/;

/** The change's own e2e tests under .argent/e2e, not suite files or fixtures. A deleted one is skipped when it can't be read. */
export function changedTests(files: { path: string }[]): string[] {
  return files
    .map(f => f.path)
    .filter(p => TEST_PATH.test(p) && !p.endsWith("/suite.config.yaml") && !p.includes("/fixtures/"));
}

/**
 * Tests written for a physical phone, which a job simulator can't run (vox.md keeps its on-phone QA as
 * `.argent/e2e/ios-device-*.yaml`). argent's `requires:` only names a platform and a runtime kind, not a physical
 * device, so the file name is the marker. They're refused (reported as not run), never counted as failures.
 */
export const PHYSICAL_TEST_PREFIXES = ["ios-device-"];

export function physicalOnlyTest(test: string): boolean {
  const name = path.basename(test);
  return PHYSICAL_TEST_PREFIXES.some(prefix => name.startsWith(prefix));
}

/** A test's `requires: platform:` (one platform only); null when it names none, several, or another target. */
export function testPlatform(text: string): Platform | null {
  const block = text.match(/^requires:\s*\n((?:[ \t]+.*\n?)+)/m)?.[1] ?? text.match(/^requires:\s*\{([^}]*)\}/m)?.[1] ?? "";
  const platform = block.match(/platform:\s*["']?([a-z-]+)["']?\s*$/m)?.[1] ?? block.match(/platform:\s*["']?([a-z-]+)/)?.[1];
  return platform === "ios" || platform === "android" ? platform : null;
}

/**
 * Why the runner won't run a builder-written test, or null. Without `argent link`, argent's tool-server runs
 * `script:` steps outside the runner's sandbox, and `run:` fragments and `e2e-execute` reach other files that would
 * need the same check; a test that names a device could reach one that isn't the job's. Device-check tests are
 * self-contained, so these are refused rather than followed. Comments are ignored; a false alarm only costs the
 * builder a rewrite.
 */
export function unsafeTest(text: string): string | null {
  const code = text.split("\n").map(line => line.replace(/(^|\s)#.*$/, "")).join("\n");
  if (/(^|[\s{,-])script\s*:/m.test(code)) return "it has a `script:` step";
  if (/(^|[\s{,-])run\s*:/m.test(code)) return "it runs a `run:` fragment";
  if (/e2e-(execute|start-recording|finish-recording|add-)/.test(code)) return "it runs or records another e2e test";
  if (/(^|[\s{,-])(udid|serial|deviceId)\s*:/m.test(code)) return "it names a device";
  return null;
}

/** Where a cloud build's device tests leave failure evidence: inside the Mac's checkout of the job (relayAgent.ts). */
export const RELAY_DEVICE_OUT = ".isobot-e2e";

export const DEVICE_ENV: Record<Platform, string> = { ios: "ISOBOT_IOS_SIMULATOR", android: "ANDROID_SERIAL" };

/** The shell line that runs one test on the job's device. `test` matches TEST_PATH, `out` is the runner's own temp path. */
export function testCommand(test: string, platform: Platform, out: string): string {
  return `argent e2e run '${test}' --platform ${platform} --device "$${DEVICE_ENV[platform]}" --output '${out.replaceAll("'", "")}'`;
}

export interface DeviceTestDeps {
  workspace: string;
  /** Platforms the job's lease has. */
  platforms: Platform[];
  /** Runs one command under the check sandbox with the job's device ids (Executor.checks via the lease). */
  run(command: string, platform: Platform, timeoutMs: number): Promise<CheckReport>;
  out: string;
  /** A test's text (default: from the workspace on disk). */
  read?(file: string): string | Promise<string>;
  /**
   * The repository's command that builds the change and installs it on the platform's job device
   * (`devices.<platform>.install`). It runs once per platform, before that platform's first test, so the tests
   * see the reviewed commit even when the device was replaced since the builder installed the app, or the
   * builder had nothing to change and built nothing.
   */
  install?: Partial<Record<Platform, string>>;
  /** Tests that need another build of the app (`devices.<platform>.builds`): each installs before its own tests. */
  builds?: Partial<Record<Platform, TestBuild[]>>;
}

/** argent's words when a test's first launch finds no app on the device. */
const NOT_LAUNCHED = /restart-app failed|is not installed|isn't installed/i;

/** Runs the change's e2e tests, each on its platform's job device, and reports every one (a failure doesn't stop the rest). */
export async function runDeviceTests(tests: string[], deps: DeviceTestDeps): Promise<DeviceRun[]> {
  const read = (file: string) => readFileSync(file, "utf8");
  const runs: DeviceRun[] = [];
  const installFor = (test: string, platform: Platform): string | undefined =>
    (deps.builds?.[platform]?.find(b => b.tests.includes(path.basename(test, ".yaml")))?.install ?? deps.install?.[platform])?.trim() || undefined;
  // Per platform, what is on the device now: the command that put it there, and why it failed (null: it worked).
  const installed = new Map<Platform, { command: string; error: string | null }>();
  const install = async (platform: Platform, command: string | undefined): Promise<string | null> => {
    if (!command) return null;
    if (installed.get(platform)?.command !== command) {
      const report = await deps.run(command, platform, DEVICE_INSTALL_TIMEOUT_MS);
      installed.set(platform, { command, error: report.passed ? null : (report.results[0]?.output ?? "").trim().slice(-2500) || "it failed with no output" });
    }
    return installed.get(platform)!.error;
  };
  for (const test of tests.slice(0, MAX_DEVICE_TESTS)) {
    let text: string;
    try { text = await (deps.read ? deps.read(test) : read(path.join(deps.workspace, test))); } catch { continue; }
    const platform = testPlatform(text);
    const refuse = (why: string): DeviceRun => ({ test, platform: platform ?? "ios", ok: false, output: "", refused: why });
    if (!platform) { runs.push(refuse("its `requires:` block names neither ios nor android")); continue; }
    if (!deps.platforms.includes(platform)) { runs.push(refuse(`this repository has no ${platform} job device`)); continue; }
    if (physicalOnlyTest(test)) { runs.push(refuse("it's for a physical phone (its name starts with ios-device-), and job devices are simulators")); continue; }
    const unsafe = unsafeTest(text);
    if (unsafe) { runs.push(refuse(unsafe)); continue; }
    const command = installFor(test, platform);
    const notInstalled = await install(platform, command);
    if (notInstalled) {
      runs.push({ test, platform, ok: false, output: `Not run: the runner couldn't build and install the app on the ${platform} job device (devices.${platform}.install):\n${notInstalled}` });
      continue;
    }
    const report = await deps.run(testCommand(test, platform, deps.out), platform, DEVICE_TEST_TIMEOUT_MS);
    const result = report.results[0];
    // With no install command the app is only there if the builder left it. When it isn't, that's isobot's setup, not
    // the change: say what is missing instead of failing the test, which would retry on fresh devices to no end.
    if (!command && !report.passed && NOT_LAUNCHED.test(result?.output ?? "")) {
      runs.push(refuse(`the app couldn't be opened, and isobot has no command to install it on ${platform} (set devices.${platform}.install for this repository in isobot's config)`));
      continue;
    }
    runs.push({ test, platform, ok: report.passed, output: (result?.output ?? "").slice(-3000) });
  }
  return runs;
}

const mark = (r: DeviceRun) => r.refused ? "⛔" : r.ok ? "✅" : "❌";

/** For the reviewer: what the runner itself ran. */
export function formatDeviceRuns(runs: DeviceRun[]): string {
  if (!runs.length) return "";
  return [
    "\n\n## Device tests the runner ran",
    "The runner ran the change's argent e2e tests itself on the job's own simulator or emulator, after the builder finished. " +
      "These results are the runner's, not the builder's account. Open each test with Read: a pass counts only as far as its steps really check the claim " +
      "(an `await-ui-element` or `assert` on the outcome, not just taps). A test that passes without checking what it says is a concern. " +
      "A failure at the launch step because the app isn't installed means the device was replaced since the builder installed it, not that the code is wrong.",
    runs.map(r => `- ${mark(r)} \`${r.test}\` (${r.platform})${r.refused ? `: not run, ${r.refused}` : r.ok ? "" : `\n\n\`\`\`\n${r.output.slice(-1500)}\n\`\`\``}`).join("\n"),
  ].join("\n\n");
}

/**
 * One line on why a device test failed, for the timeline. A build's last lines are boilerplate (Gradle's "Run with
 * --scan … BUILD FAILED in 12s"), so the cause is taken from where the tool states it: Gradle's "What went wrong"
 * section, or the first `error:` line (xcodebuild, the compilers). Otherwise the output's last lines.
 */
export function failureSummary(output: string, max = 300): string {
  const lines = output.trim().split("\n").map(l => l.trim());
  const wrong = lines.findIndex(l => l === "* What went wrong:");
  let picked: string[];
  if (wrong >= 0) {
    const end = lines.findIndex((l, i) => i > wrong && (l === "" || l.startsWith("* ")));
    picked = lines.slice(wrong + 1, end < 0 ? undefined : end);
  } else {
    const error = lines.find(l => /(^|\s)error:/i.test(l));
    picked = error ? [error] : lines.slice(-4);
  }
  const text = picked.filter(Boolean).join(" | ");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** For the builder: the checks to turn into tests, and what failed last time. */
export function deviceFeedback(checks: DeviceCheck[], runs: DeviceRun[], out: string): string {
  const failed = runs.filter(r => !r.ok);
  return [
    "The reviewer wants these confirmed by running the app. Settle them on your own job devices instead of leaving them to the owner:",
    checks.map(c => `- (${c.platform}) ${c.check}`).join("\n"),
    "For each one, write an argent e2e test in `.argent/e2e/<name>.yaml` (load the `argent-create-e2e` skill first) and commit it. Each test:\n" +
      "- starts with a header comment (what it checks, prerequisites, side effects) and has `requires:` with `platform: ios` or `platform: android`;\n" +
      "- launches the app itself (`launch:` as its first real step), using sample or seeded data, never anything personal;\n" +
      "- gets the app into the state it needs by itself, every run, on a freshly installed app: no onboarding left to finish by hand, no folder granted earlier through a system picker, no data from an earlier run. " +
      "When the app has no way to start there, add one to the app in debug builds only (a launch argument or environment value that skips onboarding, seeds sample data or uses a folder inside the app's own container) and use it from the test;\n" +
      "- ends each claim with a check (`await-ui-element`, `assert`), not just taps, so a pass means the behaviour is there;\n" +
      "- is self-contained: no `script:` steps, no `run:` fragments, no `e2e-execute`, and no device ids. The runner refuses tests with any of these.\n" +
      "Build and install the app on your job device, then run each test there yourself through `mcp__isobot__shell` (`argent e2e run .argent/e2e/<name>.yaml --platform ios --device \"$ISOBOT_IOS_SIMULATOR\"`, or `--platform android --device \"$ANDROID_SERIAL\"`) until it passes. " +
      "Leave the app installed: after you finish, the runner runs every e2e test the change adds or edits on the same devices and gives the reviewer its results.",
    ...(failed.length ? [
      `Last time, the runner's own run of these failed or was refused (failure screenshots, when there are any, are under ${out}):`,
      failed.map(r => `- \`${r.test}\`: ${r.refused ? `not run, ${r.refused}` : `\n\n\`\`\`\n${r.output.slice(-1200)}\n\`\`\``}`).join("\n"),
    ] : []),
    "If a check turns out to need real hardware or the owner's own data after all, say so in your summary instead of faking it. If a test shows the code is wrong, fix the code.",
  ].join("\n\n");
}

/** For the PR: the runner's runs, and the device checks left for the owner (with the command for their phone where a test exists). */
export function deviceSection(runs: DeviceRun[], open: DeviceCheck[]): string {
  const parts: string[] = [];
  if (runs.length) {
    parts.push(`**Device tests the runner ran:**\n${runs.map(r => `- ${mark(r)} \`${r.test}\` (${r.platform}${r.refused ? `, not run: ${r.refused}` : ""})`).join("\n")}`);
  }
  if (open.length) {
    const phoneTests = runs.filter(r => r.platform === "ios" && !r.refused);
    const hint = phoneTests.length
      ? `\n\nOn your phone: ${phoneTests.map(r => `\`argent e2e run ${r.test} --platform ios --device "$(myphone id)"\``).join(", ")}`
      : "";
    parts.push(`**Device checks for you** (need a real device or your own data):\n${open.map(c => `- (${c.platform}) ${c.check}`).join("\n")}${hint}`);
  }
  return parts.length ? `\n\n${parts.join("\n\n")}` : "";
}

/** The note `runner verify` leaves on a PR that was handed to the owner: it queues a revision that re-checks it. */
export const VERIFY_NOTE = "Re-check this PR before it comes back to me. Bring it up to date with main, then settle " +
  "whatever a simulator or emulator can show: the reviewer's device checks go to you as argent e2e tests on your job " +
  "devices, and the runner runs them itself. Leave only what needs my real phone, my own data or a decision for me.";
