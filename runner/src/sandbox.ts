import { homedir, tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import path from "node:path";
import { defaultBuildCaches, defaultDenyPaths } from "./builder.js";

/**
 * macOS Seatbelt profile for commands the runner executes on builder-written code
 * (checks such as `npm test`). The builder controls those scripts, so they get the
 * same limits as the builder's own shell: no keychain, no credential folders or
 * runner secrets, and writes only to the workspace, temp and toolchain caches.
 */
export interface SandboxPaths {
  workspace: string;
  /** Extra files or folders that must not be read (runner.env, state…). */
  secrets: string[];
  /** The owner's own files (builder.ts personalPaths), not readable either. */
  personal?: string[];
  /** Readable even inside `personal`: isobot's own checkout, for an agent that runs whole inside the sandbox (Codex). */
  allowRead?: string[];
  /** Extra writable locations (from builder.settings.sandbox.filesystem.allowWrite). */
  allowWrite?: string[];
}

/** Keychain and credential-agent services; denying them blocks `security find-*-password` and friends. */
const KEYCHAIN_SERVICES = [
  "com.apple.SecurityServer", "com.apple.securityd.xpc", "com.apple.security.agent",
  "com.apple.secd", "com.apple.security.keychain-circle-notification", "com.apple.CoreAuthentication.daemon",
];

function quote(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`;
}

/** Seatbelt matches resolved paths (/private/var…, not /var…). */
function real(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}

/**
 * The Android Gradle plugin locks (and on a new Mac creates) the debug keystore in ~/.android on every signed build,
 * so `installDebug` fails within seconds ("Unable to create debug keystore … because it is not writable") when the
 * folder is read-only. The folder is writable, apart from what a command must not change: the AVDs (the job
 * devices' templates and copies) and adb's key pair.
 */
export function androidUserPaths(home = homedir()): { writable: string; protected: string[] } {
  const dir = path.join(home, ".android");
  return { writable: dir, protected: [path.join(dir, "avd"), path.join(dir, "adbkey"), path.join(dir, "adbkey.pub")] };
}

export function sandboxProfile(paths: SandboxPaths, home = homedir()): string {
  const denyRead = [...defaultDenyPaths(home), ...paths.secrets];
  const personal = paths.personal ?? [];
  const android = androidUserPaths(home);
  const writable = [
    paths.workspace, tmpdir(), "/private/tmp", "/private/var/folders", "/dev",
    ...defaultBuildCaches(home), android.writable, ...(paths.allowWrite ?? []),
  ];
  const subpaths = (list: string[]) => [...new Set(list.flatMap(p => [p, real(p)]))].map(p => `(subpath ${quote(p)})`).join(" ");
  return [
    "(version 1)",
    "(allow default)",
    `(deny mach-lookup ${KEYCHAIN_SERVICES.map(name => `(global-name ${quote(name)})`).join(" ")})`,
    // Later rules win: the secrets' rule comes last, so nothing allowed back here opens a secret.
    ...(personal.length ? [`(deny file-read* ${subpaths(personal)})`] : []),
    ...(paths.allowRead?.length ? [`(allow file-read* ${subpaths(paths.allowRead)})`] : []),
    `(deny file-read* ${denyRead.flatMap(p => [`(subpath ${quote(p)})`, `(subpath ${quote(real(p))})`]).join(" ")})`,
    "(deny file-write*)",
    `(allow file-write* ${subpaths(writable)})`,
    // Later rules win: these stay read-only inside the writable ~/.android.
    `(deny file-write* ${subpaths(android.protected)})`,
  ].join("\n");
}

/** argv that runs `commandLine` under the profile. */
export function sandboxed(commandLine: string, profile: string): [string, string[]] {
  return ["/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", commandLine]];
}

/**
 * Runner secrets and state that builders, checks and other agents must not read: the env file, the store, logs,
 * and a GitHub App's private key (ISOBOT_GITHUB_APP_DIR), which can mint tokens for every account it is installed on.
 */
export function runnerSecretPaths(home: string, env: NodeJS.ProcessEnv, cwd: string): string[] {
  const appDir = env.ISOBOT_GITHUB_APP_DIR?.trim();
  return ["runner.env", "runner.sqlite", "runner.sqlite-wal", "runner.sqlite-shm", "logs", "runner.lock", "paused", "heartbeat.json", "webhooks"]
    .map(entry => path.join(home, entry))
    .concat(path.resolve(cwd, ".env.runner"), ...(appDir ? [path.resolve(appDir)] : []));
}
