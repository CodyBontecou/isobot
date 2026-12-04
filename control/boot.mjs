// The control container's entry point (docs/control.md). It writes the runner's env file and key files from the
// Worker's secrets, then runs the runner as the `control` role and passes stop signals on to it.
//
// RUNNER_ENV: the text of a runner.env (the same keys as a Mac's).
// RUNNER_FILES: optional JSON {"<path relative to $HOME>": "<base64>"}, for files such as
//   .config/isobot/play-isobot-aso.json (the Google service account).
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const home = process.env.HOME ?? "/home/isobot";
const state = process.env.ISOBOT_HOME ?? path.join(home, "state");

export function filesFrom(json, base) {
  if (!json) return [];
  const parsed = JSON.parse(json);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("RUNNER_FILES must be a JSON object");
  return Object.entries(parsed).map(([name, b64]) => {
    const target = path.resolve(base, name);
    // Only under $HOME, never over the runner itself or out of the home folder.
    if (!target.startsWith(`${base}/`) || typeof b64 !== "string") throw new Error(`RUNNER_FILES: bad entry ${name}`);
    return { target, content: Buffer.from(b64, "base64") };
  });
}

function main() {
  mkdirSync(state, { recursive: true });
  // Secrets reach the runner through its env file, not this process's environment, so its children
  // (builders, checks) inherit none of them: the runner hands each one only what it needs.
  const envFile = path.join(state, "runner.env");
  writeFileSync(envFile, `${process.env.RUNNER_ENV ?? ""}\n`, { mode: 0o600 });
  chmodSync(envFile, 0o600);
  for (const { target, content } of filesFrom(process.env.RUNNER_FILES, home)) {
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, content, { mode: 0o600 });
  }
  const env = { ...process.env };
  delete env.RUNNER_ENV;
  delete env.RUNNER_FILES;
  // Fixed for this container; runner.env can't make it a Mac.
  Object.assign(env, { ISOBOT_RUNNER_ROLE: "control", ISOBOT_RUNNER_ID: env.ISOBOT_RUNNER_ID || "control", ISOBOT_STORE_MIRROR: "1" });
  // The doctor's report goes to the Container's log first (there's no terminal to run it from), then the runner.
  const doctor = spawnSync(process.execPath, ["/opt/isobot/runner/dist/main.js", "doctor"], { cwd: "/opt/isobot/runner", env, stdio: "inherit", timeout: 120_000 });
  if (doctor.status !== 0) console.log("[control] doctor found problems (above); starting anyway");
  const child = spawn(process.execPath, ["/opt/isobot/runner/dist/main.js", "run"], { cwd: "/opt/isobot/runner", env, stdio: "inherit" });
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child.kill(signal));
  child.on("exit", (code, signal) => {
    console.log(`[control] runner exited (${signal ?? code})`);
    process.exit(code ?? 1);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) main();
