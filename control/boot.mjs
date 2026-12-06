// The control container's entry point (docs/control.md). It writes the runner's env file and key files from the
// Worker's secrets, then runs the runner as the `control` role and passes stop signals on to it.
//
// RUNNER_ENV: the text of a runner.env (the same keys as a Mac's).
// RUNNER_ENV_EXTRA: optional runner.env lines appended to it, so one secret can be added (`wrangler secret put
//   RUNNER_ENV_EXTRA`) without rewriting RUNNER_ENV.
// RUNNER_FILES: optional JSON {"<path relative to $HOME>": "<base64>"}, for files such as
//   .config/isobot/play-isobot-aso.json (the Google service account).
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const home = process.env.HOME ?? "/home/isobot";
/** The Worker reads the log here (GET /logs/<token>): the Container's own output isn't readable from outside. */
export const LOG_PORT = 8080;
const LOG_LINES = 2000;
/**
 * Cloudflare's Containers hand even a non-root user Docker's default capabilities, as ambient ones, and bubblewrap
 * (Claude Code's sandbox on Linux, which the runner's agents require) refuses to start with capabilities it didn't
 * get from being setuid. The runner and everything it starts get none: then bubblewrap works, user namespaces
 * included (checked on Cloudflare, 2026-12-04).
 */
export const DROP_CAPS = ["setpriv", "--inh-caps=-all", "--ambient-caps=-all"];
const state = process.env.ISOBOT_HOME ?? path.join(home, "state");

/** The runner.env text: RUNNER_ENV, then RUNNER_ENV_EXTRA's lines (a later key wins in process.loadEnvFile). */
export function runnerEnvText(base, extra) {
  return [base ?? "", extra ?? ""].filter(Boolean).join("\n") + "\n";
}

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

/** The last `limit` lines written, kept in memory. */
export class LogRing {
  constructor(limit = LOG_LINES) { this.limit = limit; this.lines = []; this.partial = ""; }
  write(chunk) {
    const parts = (this.partial + chunk).split("\n");
    this.partial = parts.pop() ?? "";
    for (const line of parts) this.lines.push(`${new Date().toISOString()} ${line}`);
    if (this.lines.length > this.limit) this.lines.splice(0, this.lines.length - this.limit);
  }
  text(tail = this.limit) { return `${this.lines.slice(-tail).join("\n")}\n`; }
}

/** Runs `argv`, copying its output to this process's and into `ring`. Resolves with the exit code. */
function runInto(ring, argv, env, onChild) {
  return new Promise(resolve => {
    const child = spawn(DROP_CAPS[0], [...DROP_CAPS.slice(1), process.execPath, ...argv], { cwd: "/opt/isobot/runner", env, stdio: ["ignore", "pipe", "pipe"] });
    onChild?.(child);
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", chunk => { ring.write(chunk); (stream === child.stdout ? process.stdout : process.stderr).write(chunk); });
    }
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
}

async function main() {
  mkdirSync(state, { recursive: true });
  // Secrets reach the runner through its env file, not this process's environment, so its children
  // (builders, checks) inherit none of them: the runner hands each one only what it needs.
  const envFile = path.join(state, "runner.env");
  writeFileSync(envFile, runnerEnvText(process.env.RUNNER_ENV, process.env.RUNNER_ENV_EXTRA), { mode: 0o600 });
  chmodSync(envFile, 0o600);
  for (const { target, content } of filesFrom(process.env.RUNNER_FILES, home)) {
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, content, { mode: 0o600 });
  }
  const env = { ...process.env };
  delete env.RUNNER_ENV;
  delete env.RUNNER_ENV_EXTRA;
  delete env.RUNNER_FILES;
  // Fixed for this container; runner.env can't make it a Mac.
  Object.assign(env, { ISOBOT_RUNNER_ROLE: "control", ISOBOT_RUNNER_ID: env.ISOBOT_RUNNER_ID || "control", ISOBOT_STORE_MIRROR: "1" });
  const ring = new LogRing();
  createServer((req, res) => {
    const tail = Number(new URL(req.url ?? "/", "http://x").searchParams.get("tail")) || LOG_LINES;
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(ring.text(tail));
  // IPv4 explicitly: the Worker reaches the Container at 10.0.0.1, and not every network maps it to `::`.
  }).listen(LOG_PORT, "0.0.0.0");
  // The doctor's report comes first (there's no terminal to run it from), then the runner.
  const doctor = await runInto(ring, ["/opt/isobot/runner/dist/main.js", "doctor"], env);
  if (doctor.code !== 0) ring.write("[control] doctor found problems (above); starting anyway\n");
  let child = null;
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child?.kill(signal));
  const { code, signal } = await runInto(ring, ["/opt/isobot/runner/dist/main.js", "run"], env, c => { child = c; });
  console.log(`[control] runner exited (${signal ?? code})`);
  process.exit(code ?? 1);
}

if (import.meta.url === `file://${process.argv[1]}`) void main();
