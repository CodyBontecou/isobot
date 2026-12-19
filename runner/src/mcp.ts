import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { DEVICE_ENV_KEYS, impliedPlatforms, requestDevices, type DeviceReply } from "./deviceSocket.js";
import type { Platform } from "./devices.js";
import { run, tail } from "./proc.js";
import { sandboxed } from "./sandbox.js";

/**
 * A minimal stdio MCP server Claude Code starts for each builder session (`--mcp-config`).
 * Its one tool runs a command in the job's workspace under the runner's check sandbox: the
 * same confinement the runner's own checks use for builder-written code (no keychain, no
 * credentials, writes only to the workspace and caches), but unlike the builder's Bash
 * sandbox it can reach CoreSimulator, adb and local ports. So it grants nothing the checks
 * don't already, and it lets the builder run device tests while it works instead of after.
 */
export interface ShellToolConfig {
  cwd: string;
  /** Seatbelt profile (sandbox.ts). */
  profile: string;
  env: Record<string, string>;
  maxTimeoutMs: number;
  /** The runner's device socket (deviceSocket.ts) for this job; unset when the repo has no devices. */
  devicesSocket?: string;
  /** The agent itself runs under `profile` already (a local Codex builder): run commands directly. */
  unwrapped?: boolean;
}

export const SHELL_TOOL = "shell";
export const DEVICE_TOOL = "device";

const PLATFORM_LIST = { type: "array", items: { type: "string", enum: ["ios", "android"] } };

const TOOL = {
  name: SHELL_TOOL,
  description: [
    "Run a shell command (via /bin/sh -c) in this repository, under isobot's check sandbox: the one the runner's own checks run in.",
    "Use it for anything your Bash tool's sandbox blocks: running tests on the iOS simulator or Android emulator isobot booted for you",
    "(xcodebuild test, ./gradlew connectedCheck, xcrun simctl, adb), and tests that open local network ports.",
    "Credentials and the keychain stay off limits, and only the workspace, temp and build caches are writable.",
    "Output is the exit code plus the last 12,000 characters of stdout and stderr.",
  ].join(" "),
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "The command line, e.g. xcodebuild test -scheme App -destination \"id=$ISOBOT_IOS_SIMULATOR\"" },
      timeoutMinutes: { type: "number", description: "Kill the command after this many minutes (default 20)." },
      devices: {
        ...PLATFORM_LIST,
        description: "The job devices this command needs (booted first if they aren't up, and kept up while it runs). " +
          "Inferred when omitted: $ISOBOT_IOS_SIMULATOR means ios; $ANDROID_SERIAL, adb or Gradle connected tests mean android. Pass it for scripts that use a device without saying so.",
      },
    },
    required: ["command"],
  },
};

const DEVICE = {
  name: DEVICE_TOOL,
  description: [
    "Boot this job's own iOS simulator or Android emulator if it isn't up, and get its id (UDID or adb serial).",
    "Call it before driving the device with argent (mcp__argent__*), and again after a pause of several minutes:",
    "isobot shuts a job device down when nobody used it for a while and boots a fresh one on the next request,",
    "so an id from earlier can be gone (then install the app again). Booting can wait for a free device slot.",
  ].join(" "),
  inputSchema: {
    type: "object",
    properties: { platform: { type: "string", enum: ["ios", "android"] } },
    required: ["platform"],
  },
};

/** The config's environment with the device variables replaced by the runner's current ones. */
export function withDeviceEnv(base: Record<string, string>, devices: Record<string, string>): Record<string, string> {
  const env = { ...base };
  for (const key of DEVICE_ENV_KEYS) delete env[key];
  return { ...env, ...devices };
}

function deviceText(reply: DeviceReply): string {
  return [...reply.notes, "This job's devices now:", reply.describe || "(none)"].join("\n");
}

interface Request { jsonrpc: "2.0"; id?: number | string; method: string; params?: Record<string, unknown> }

export async function handle(config: ShellToolConfig, request: Request): Promise<unknown | undefined> {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: request.id, result });
  const error = (code: number, message: string) => ({ jsonrpc: "2.0", id: request.id, error: { code, message } });
  if (request.id === undefined) return undefined; // notifications (initialized, cancelled) need no answer
  switch (request.method) {
    case "initialize":
      return reply({
        protocolVersion: String(request.params?.protocolVersion ?? "2025-06-18"),
        capabilities: { tools: {} },
        serverInfo: { name: "isobot", version: "1.0.0" },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: config.devicesSocket ? [TOOL, DEVICE] : [TOOL] });
    case "tools/call": {
      const params = request.params ?? {};
      const text = (body: string, isError = false) => reply({ content: [{ type: "text", text: body }], isError });
      if (params.name === DEVICE_TOOL && config.devicesSocket) {
        const platform = (params.arguments as { platform?: unknown } | undefined)?.platform;
        if (platform !== "ios" && platform !== "android") return text("platform must be \"ios\" or \"android\"", true);
        const { reply: answer, close } = await requestDevices(config.devicesSocket, { op: "ensure", platforms: [platform] });
        close();
        return answer.error ? text(`${answer.error}\n\n${deviceText(answer)}`, true) : text(deviceText(answer));
      }
      if (params.name !== SHELL_TOOL) return error(-32602, `unknown tool ${String(params.name)}`);
      const args = (params.arguments ?? {}) as { command?: unknown; timeoutMinutes?: unknown; devices?: unknown };
      if (typeof args.command !== "string" || !args.command.trim()) return text("command is required", true);
      const minutes = Number(args.timeoutMinutes);
      const timeoutMs = Math.min(config.maxTimeoutMs, Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : 20 * 60_000);
      let env = config.env;
      let release = () => undefined as void;
      let notes: string[] = [];
      if (config.devicesSocket) {
        const asked = Array.isArray(args.devices) ? args.devices.filter((p): p is Platform => p === "ios" || p === "android") : impliedPlatforms(args.command);
        const { reply: answer, close } = await requestDevices(config.devicesSocket, asked.length ? { op: "hold", platforms: asked } : { op: "env" });
        if (answer.error) { close(); return text(`${answer.error}\n\n${deviceText(answer)}`, true); }
        env = withDeviceEnv(config.env, answer.env);
        release = close;
        notes = answer.notes;
      }
      try {
        const result = config.unwrapped
          ? await run("/bin/sh", ["-c", args.command], { cwd: config.cwd, env, timeoutMs })
          : await run(...sandboxed(args.command, config.profile), { cwd: config.cwd, env, timeoutMs });
        const output = tail(`${result.stdout}\n${result.stderr}`.trim(), 12_000);
        const status = result.timedOut ? `timed out after ${Math.round(timeoutMs / 60_000)} min` : `exit ${result.code}`;
        return text(`${notes.length ? `${notes.join("\n")}\n` : ""}${status}\n${output}`, result.timedOut || result.code !== 0);
      } finally {
        release();
      }
    }
    default:
      return error(-32601, `method not found: ${request.method}`);
  }
}

export function serve(config: ShellToolConfig, input = process.stdin, output = process.stdout): void {
  const lines = createInterface({ input });
  lines.on("line", line => {
    if (!line.trim()) return;
    let request: Request;
    try { request = JSON.parse(line) as Request; } catch { return; }
    void handle(config, request)
      .catch(err => ({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: (err as Error).message } }))
      .then(response => { if (response) output.write(`${JSON.stringify(response)}\n`); });
  });
}

// `node mcp.js <config.json>`: the runner writes the config per builder session.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  serve(JSON.parse(readFileSync(process.argv[2], "utf8")) as ShellToolConfig);
}
