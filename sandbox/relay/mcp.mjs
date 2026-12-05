#!/usr/bin/env node
// The cloud builder's isobot MCP server: the same `shell` and `device` tools a local build has (runner/src/mcp.ts),
// but the commands run on a Mac through the relay (src/relay.ts). The workspace goes over as a git snapshot: a
// commit of everything in it (tracked or not, ignored files left out) on top of the commit the job started from.
// No credentials here: requests to the relay host are answered by the sandbox Worker, which knows which job this is.
//
// Usage: node mcp.mjs <config.json>   with {"cwd", "relayUrl", "baseFile", "devices": ["ios", ...]}
//        node mcp.mjs check <config.json> <command> [timeoutMs] [platforms, e.g. ios,android]
//          One of the runner's gate checks on a Mac: prints the result as a JSON line, exits with the command's code.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const exec = promisify(execFile);
const POLL_MS = 3_000;
const OUTPUT_CHARS = 12_000;
const SNAPSHOT_REF = "refs/isobot/relay";
// A fixed date makes the snapshot of an unchanged workspace the same commit, so it isn't uploaded twice.
const FIXED_DATE = "1970-01-01T00:00:00Z";

export function tools(devices) {
  const platforms = { type: "array", items: { type: "string", enum: ["ios", "android"] } };
  const shell = {
    name: "shell",
    description: [
      "Run a shell command (via /bin/sh -c) on a Mac, in a checkout of this workspace as it is now (committed or not; ignored files are not copied).",
      "Use it for what this Linux sandbox can't do: xcodebuild, swift on Apple platforms, xcrun simctl, the job's iOS simulator or Android emulator (adb, ./gradlew connectedCheck).",
      "Changes the command makes on the Mac do not come back here: edit files here, then run the command again.",
      "It runs under isobot's check sandbox there: no credentials or keychain; only the checkout, temp and build caches are writable.",
      "It can wait for a free Mac or device slot. Output is the exit code plus the last 12,000 characters of stdout and stderr.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command line, e.g. xcodebuild test -scheme App -destination \"id=$ISOBOT_IOS_SIMULATOR\"" },
        timeoutMinutes: { type: "number", description: "Kill the command after this many minutes (default 20, at most 45)." },
        devices: { ...platforms, description: "The job devices this command needs (booted first). Inferred when omitted: $ISOBOT_IOS_SIMULATOR means ios; $ANDROID_SERIAL, adb or Gradle connected tests mean android." },
      },
      required: ["command"],
    },
  };
  const device = {
    name: "device",
    description: "Boot this job's own iOS simulator or Android emulator on the Mac if it isn't up, and get its id. Device ids are only valid in shell commands (they live on the Mac).",
    inputSchema: { type: "object", properties: { platform: { type: "string", enum: ["ios", "android"] } }, required: ["platform"] },
  };
  return devices.length ? [shell, device] : [shell];
}

/** Platforms a command uses without saying so (runner/src/deviceSocket.ts impliedPlatforms). */
export function impliedPlatforms(command) {
  const found = [];
  if (/ISOBOT_IOS_SIMULATOR/.test(command)) found.push("ios");
  if (/ANDROID_SERIAL|\badb\b|connected[A-Z]\w*|connectedCheck/.test(command)) found.push("android");
  return found;
}

async function git(cwd, args, env = {}) {
  const { stdout } = await exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    cwd, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.trim();
}

/** A commit of the whole workspace on top of HEAD, made with a scratch index so the builder's staging is untouched. */
export async function snapshot(cwd) {
  const dir = await mkdtemp(path.join(tmpdir(), "isobot-relay-"));
  const env = { GIT_INDEX_FILE: path.join(dir, "index") };
  try {
    await git(cwd, ["read-tree", "HEAD"], env);
    await git(cwd, ["add", "-A"], env);
    const tree = await git(cwd, ["write-tree"], env);
    return await git(cwd, ["commit-tree", tree, "-p", "HEAD", "-m", "isobot relay snapshot"], {
      GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function bundle(cwd, head, base) {
  const dir = await mkdtemp(path.join(tmpdir(), "isobot-relay-"));
  const file = path.join(dir, "snapshot.bundle");
  try {
    await git(cwd, ["update-ref", SNAPSHOT_REF, head]);
    await git(cwd, ["bundle", "create", "--quiet", file, SNAPSHOT_REF, "--not", base]);
    return await readFile(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export class Relay {
  constructor(config, fetcher = fetch, sleep = ms => new Promise(r => setTimeout(r, ms))) {
    this.config = config;
    this.fetch = fetcher;
    this.sleep = sleep;
    this.uploaded = new Set();
  }

  async call(method, route, body, raw) {
    const response = await this.fetch(`${this.config.relayUrl.replace(/\/$/, "")}${route}`, {
      method,
      headers: raw ? { "content-type": "application/octet-stream" } : body ? { "content-type": "application/json" } : {},
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    });
    if (!response.ok) throw new Error(`relay ${method} ${route}: ${response.status} ${(await response.text()).trim().slice(0, 500)}`);
    return response.status === 204 ? null : response.json();
  }

  async run(input, deadlineMs) {
    const { id } = await this.call("POST", "/relay/tasks", input);
    let said = "";
    const notes = [];
    for (;;) {
      await this.sleep(POLL_MS);
      const state = await this.call("GET", `/relay/tasks/${id}`);
      if (state.state === "done") return { ...state.result, notes: [...notes, ...(state.result.notes ?? [])] };
      // Waiting is worth a line in the result, once per reason.
      if (state.state === "queued" && state.reason !== said && state.waitingMs > 30_000) { said = state.reason; notes.push(`(waited for a Mac: ${state.reason})`); }
      if (Date.now() > deadlineMs) return { exitCode: null, timedOut: true, output: "", notes, error: "gave up waiting for the relay" };
    }
  }

  async shell(args, maxMinutes = 45) {
    const base = readFileSync(this.config.baseFile, "utf8").trim();
    const head = await snapshot(this.config.cwd);
    if (!this.uploaded.has(head)) {
      await this.call("PUT", `/relay/bundles/${head}`, undefined, await bundle(this.config.cwd, head, base));
      this.uploaded.add(head);
    }
    const minutes = Number(args.timeoutMinutes);
    const timeoutMs = Math.min(maxMinutes, Number.isFinite(minutes) && minutes > 0 ? minutes : 20) * 60_000;
    const asked = Array.isArray(args.devices) ? args.devices.filter(p => p === "ios" || p === "android") : impliedPlatforms(args.command);
    const platforms = asked.filter(p => this.config.devices.includes(p));
    // The task can queue for a Mac for up to 30 minutes on the hub, then run.
    return this.run({ kind: "shell", command: args.command, head, base, timeoutMs, platforms }, Date.now() + timeoutMs + 40 * 60_000);
  }

  device(args) {
    return this.run({ kind: "device", platform: args.platform }, Date.now() + 40 * 60_000);
  }
}

function text(id, body, isError = false) {
  return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: body }], isError } };
}

export function format(result) {
  const lines = [...(result.notes ?? [])];
  if (result.error) lines.push(`error: ${result.error}`);
  else lines.push(result.timedOut ? "timed out" : `exit ${result.exitCode}`);
  if (result.output) lines.push(result.output.slice(-OUTPUT_CHARS));
  return lines.join("\n");
}

export async function handle(relay, request) {
  if (request.id === undefined) return undefined;
  const reply = result => ({ jsonrpc: "2.0", id: request.id, result });
  switch (request.method) {
    case "initialize":
      return reply({ protocolVersion: String(request.params?.protocolVersion ?? "2025-06-18"), capabilities: { tools: {} }, serverInfo: { name: "isobot", version: "1.0.0" } });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: tools(relay.config.devices) });
    case "tools/call": {
      const name = request.params?.name;
      const args = request.params?.arguments ?? {};
      let result;
      if (name === "shell") {
        if (typeof args.command !== "string" || !args.command.trim()) return text(request.id, "command is required", true);
        result = await relay.shell(args);
      } else if (name === "device" && relay.config.devices.length) {
        if (!relay.config.devices.includes(args.platform)) return text(request.id, `this job has no ${args.platform} device`, true);
        result = await relay.device(args);
      } else {
        return { jsonrpc: "2.0", id: request.id, error: { code: -32602, message: `unknown tool ${String(name)}` } };
      }
      return text(request.id, format(result), Boolean(result.error) || result.timedOut || result.exitCode !== 0);
    }
    default:
      return { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: `method not found: ${request.method}` } };
  }
}

/** The runner's gate check mode: one command, its result as JSON on stdout. */
export async function check(relay, command, timeoutMs, platforms = []) {
  const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
  // Checks may use any of the job's devices; the Mac boots what the command evidently needs, plus the ones the
  // runner names (DeviceSpec `checks`: a script that uses $ANDROID_SERIAL inside doesn't say so on its command line).
  const named = platforms.filter(p => p === "ios" || p === "android");
  if (!named.length) return relay.shell({ command, timeoutMinutes: minutes }, 90);
  const devices = [...new Set([...named, ...impliedPlatforms(command)])];
  return relay.shell({ command, timeoutMinutes: minutes, devices }, 90);
}

/** The runner's platform list argument ("ios,android"), or none. */
export function parsePlatforms(arg) {
  return String(arg ?? "").split(",").map(p => p.trim()).filter(p => p === "ios" || p === "android");
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href;
if (isMain && process.argv[2] === "check") {
  const relay = new Relay({ devices: [], ...JSON.parse(readFileSync(process.argv[3], "utf8")) });
  check(relay, process.argv[4], Number(process.argv[5]) || 45 * 60_000, parsePlatforms(process.argv[6]))
    .catch(error => ({ exitCode: null, timedOut: false, output: "", error: error.message }))
    .then(result => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
      process.exitCode = result.exitCode === 0 && !result.timedOut && !result.error ? 0 : 1;
    });
} else if (isMain) {
  const relay = new Relay({ devices: [], ...JSON.parse(readFileSync(process.argv[2], "utf8")) });
  createInterface({ input: process.stdin }).on("line", line => {
    if (!line.trim()) return;
    let request;
    try { request = JSON.parse(line); } catch { return; }
    void handle(relay, request)
      .catch(error => text(request.id, `error: ${error.message}`, true))
      .then(response => { if (response) process.stdout.write(`${JSON.stringify(response)}\n`); });
  });
}
