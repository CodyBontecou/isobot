import { createConnection, createServer, type Socket } from "node:net";
import { rmSync } from "node:fs";
import type { EnsureOptions, Platform } from "./devices.js";

/**
 * How the builder's isobot MCP server (mcp.ts, a separate process Claude Code starts) reaches the job's devices,
 * which the runner owns: a Unix socket in the session's config directory, one JSON request per connection.
 *
 * - `{"op":"env"}`: the device variables right now.
 * - `{"op":"ensure","platforms":[...]}`: boots whichever isn't up (waiting for a slot), then answers.
 * - `{"op":"hold","platforms":[...]}`: ensure, then keeps them marked in use until the client closes the connection,
 *   so a long test run is never shut down as idle under it.
 */
export interface SocketDevices {
  env: Record<string, string>;
  platforms: Platform[];
  describe(): string;
  ensure(platforms: Platform[], options?: EnsureOptions): Promise<string[]>;
  hold(platforms: Platform[]): () => void;
}

export interface DeviceRequest {
  op: "env" | "ensure" | "hold";
  platforms?: Platform[];
}

export interface DeviceReply {
  env: Record<string, string>;
  describe: string;
  notes: string[];
  error?: string;
}

/** The variables the runner sets for devices; a client drops whichever the reply leaves out. */
export const DEVICE_ENV_KEYS = ["ISOBOT_IOS_SIMULATOR", "ANDROID_SERIAL"];

/** Serves `devices` on `socketPath` until the returned function is called. */
export async function serveDevices(devices: SocketDevices, socketPath: string, options: EnsureOptions = {}): Promise<() => Promise<void>> {
  rmSync(socketPath, { force: true });
  const open = new Set<Socket>();
  const server = createServer(socket => {
    open.add(socket);
    let release: (() => void) | null = null;
    let buffer = "";
    let handled = false;
    const done = () => { release?.(); release = null; open.delete(socket); };
    socket.on("close", done);
    socket.on("error", done);
    socket.on("data", chunk => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0 || handled) return;
      handled = true;
      void answer(buffer.slice(0, newline)).then(reply => {
        if (!socket.destroyed) socket.write(`${JSON.stringify(reply)}\n`);
      });
    });
    const answer = async (line: string): Promise<DeviceReply> => {
      const reply = (notes: string[] = [], error?: string): DeviceReply => ({ env: { ...devices.env }, describe: devices.describe(), notes, ...(error ? { error } : {}) });
      try {
        const request = JSON.parse(line) as DeviceRequest;
        const platforms = (request.platforms ?? []).filter(p => devices.platforms.includes(p));
        const unknown = (request.platforms ?? []).filter(p => !devices.platforms.includes(p));
        if (unknown.length) return reply([], `this job has no ${unknown.join(" or ")} device (the repo's devices: ${devices.platforms.join(", ") || "none"})`);
        if (request.op === "env") return reply();
        const notes = await devices.ensure(platforms, options);
        if (request.op === "hold" && !socket.destroyed) release = devices.hold(platforms);
        return reply(notes);
      } catch (error) {
        return reply([], (error as Error).message);
      }
    };
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => { server.off("error", reject); resolve(); });
  });
  return async () => {
    for (const socket of open) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(socketPath, { force: true });
  };
}

/**
 * Sends one request. The reply comes with `close`, which ends the connection: for `hold`, call it once the
 * devices are no longer in use.
 */
export function requestDevices(socketPath: string, request: DeviceRequest): Promise<{ reply: DeviceReply; close: () => void }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let buffer = "";
    let settled = false;
    const fail = (error: Error) => { if (!settled) { settled = true; socket.destroy(); reject(error); } };
    socket.on("error", fail);
    socket.on("close", () => fail(new Error("the runner closed the device connection without answering")));
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", chunk => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0 || settled) return;
      settled = true;
      try {
        resolve({ reply: JSON.parse(buffer.slice(0, newline)) as DeviceReply, close: () => socket.end() });
      } catch (error) {
        socket.destroy();
        reject(error as Error);
      }
    });
  });
}

/** The platforms a shell command evidently needs: it names a device's variable, or drives adb or connected tests. */
export function impliedPlatforms(command: string): Platform[] {
  const platforms: Platform[] = [];
  if (/ISOBOT_IOS_SIMULATOR/.test(command)) platforms.push("ios");
  if (/ANDROID_SERIAL|\badb\b|connected[A-Z]\w*|connectedCheck/.test(command)) platforms.push("android");
  return platforms;
}
