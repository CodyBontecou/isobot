/**
 * The Mac relay's rules, apart from the Durable Object that keeps its state (relay.ts), so they can be tested
 * without Cloudflare. A cloud builder can't run xcodebuild, simulators or emulators; the relay hands those
 * commands to a Mac that holds an outbound WebSocket to the hub (runner/src/relayAgent.ts). See docs/cloud-builds.md.
 */

export type Platform = "ios" | "android";
/** What a Mac offers: Xcode, and booting each device platform. */
export type Capability = "xcode" | Platform;
export const CAPABILITIES: Capability[] = ["xcode", "ios", "android"];

/** What a build sandbox asks of a Mac. */
export type TaskInput =
  /** A command in a checkout of `head`, a snapshot of the sandbox's workspace (a commit on top of `base`). */
  | { kind: "shell"; command: string; head: string; base: string; timeoutMs?: number; platforms?: Platform[] }
  /** Boots the job's own device on that platform if it isn't up, and says how to reach it. */
  | { kind: "device"; platform: Platform };

export interface Task {
  id: string;
  /** The sandbox's name: one job, and the key for its Mac checkout and devices. */
  job: string;
  /** `owner/name` */
  repo: string;
  input: TaskInput;
  /** Capabilities the Mac must have. */
  needs: Capability[];
}

export interface TaskResult {
  exitCode: number | null;
  timedOut: boolean;
  /** The tail of stdout and stderr. */
  output: string;
  /** Device notes (booted, waiting for a slot). */
  notes?: string[];
  /** Set when the Mac couldn't run the task at all (checkout failed, no such device). */
  error?: string;
  /** Time the Mac spent on the checkout and on waiting for and booting devices before the command ran. */
  setupMs?: number;
}

export type TaskState =
  | { state: "queued"; waitingMs: number; reason: string }
  | { state: "running"; agent: string; runningMs: number }
  | { state: "done"; result: TaskResult };

export interface AgentInfo {
  id: string;
  caps: Capability[];
  slots: number;
  /** Tasks running there now. */
  busy: number;
}

/** Hub ↔ Mac messages, one JSON object per WebSocket message. */
export type ToAgent =
  | { t: "task"; task: Task }
  | { t: "end"; job: string };
export type FromAgent =
  /** First message after connecting: tasks still running on this Mac from before a reconnect. */
  | { t: "hello"; running: string[] }
  | { t: "done"; id: string; result: TaskResult };

/** A builder's command gets 45 minutes (relay-mcp.mjs caps it); the runner's gate checks up to 90, as on a Mac. */
export const MAX_TIMEOUT_MS = 90 * 60_000;
export const DEFAULT_TIMEOUT_MS = 20 * 60_000;
/** How long a task may wait for a Mac before it fails (a device slot can take a while, a Mac may be asleep). */
export const QUEUE_LIMIT_MS = 30 * 60_000;
/** The most setup time one task can report (a device slot waits at most this long). */
export const MAX_SETUP_MS = 2 * 60 * 60_000;
/** Dispatched tasks lost with their Mac go back to the queue this many times. */
export const MAX_ATTEMPTS = 2;
/** Results are kept this long for a poller that comes back late. */
export const KEEP_DONE_MS = 24 * 60 * 60_000;
/** Jobs a Mac hears nothing about for this long are ended there (checkout and devices released). */
export const JOB_IDLE_MS = 3 * 60 * 60_000;

const SHA = /^[0-9a-f]{40}$/;
const PLATFORMS = new Set<string>(["ios", "android"]);

/** Validates what a sandbox sent; throws a message meant for the builder. */
export function parseInput(raw: unknown): TaskInput {
  const body = (raw ?? {}) as Record<string, unknown>;
  if (body.kind === "device") {
    if (typeof body.platform !== "string" || !PLATFORMS.has(body.platform)) throw new Error('platform must be "ios" or "android"');
    return { kind: "device", platform: body.platform as Platform };
  }
  if (body.kind !== "shell") throw new Error('kind must be "shell" or "device"');
  if (typeof body.command !== "string" || !body.command.trim()) throw new Error("command is required");
  if (typeof body.head !== "string" || !SHA.test(body.head) || typeof body.base !== "string" || !SHA.test(body.base)) throw new Error("head and base must be commit ids");
  const platforms = Array.isArray(body.platforms) ? [...new Set(body.platforms.filter((p): p is Platform => typeof p === "string" && PLATFORMS.has(p)))] : [];
  const asked = Number(body.timeoutMs);
  const timeoutMs = Number.isFinite(asked) && asked > 0 ? Math.min(asked, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
  return { kind: "shell", command: body.command, head: body.head, base: body.base, timeoutMs, platforms };
}

/** What a Mac must offer to run `input`: Xcode for every shell command, plus each device platform it uses. */
export function needsOf(input: TaskInput): Capability[] {
  if (input.kind === "device") return [input.platform];
  return ["xcode", ...(input.platforms ?? [])];
}

export function parseCaps(raw: string | null): Capability[] {
  return (raw ?? "").split(",").map(c => c.trim()).filter((c): c is Capability => (CAPABILITIES as string[]).includes(c));
}

/**
 * The Mac for a task, or null to keep it queued. A job stays on the Mac it started on while that Mac is
 * connected, because its checkout and devices live there; it moves only when that Mac is gone.
 */
export function pickAgent(task: Pick<Task, "needs">, agents: AgentInfo[], affinity: string | null): string | null {
  const able = agents.filter(a => task.needs.every(n => a.caps.includes(n)));
  const home = affinity ? able.find(a => a.id === affinity) : undefined;
  if (home) return home.busy < home.slots ? home.id : null;
  const free = able.filter(a => a.busy < a.slots).sort((a, b) => a.busy / a.slots - b.busy / b.slots || a.id.localeCompare(b.id));
  return free[0]?.id ?? null;
}

/** Why a task is still waiting, for the builder. */
export function queueReason(task: Pick<Task, "needs">, agents: AgentInfo[]): string {
  if (agents.length === 0) return "no Mac is connected to the relay";
  const able = agents.filter(a => task.needs.every(n => a.caps.includes(n)));
  if (able.length === 0) return `no connected Mac offers ${task.needs.join(" + ")}`;
  return "every Mac that can run it is busy";
}

/** Parses a Mac's message; null for anything malformed. */
export function parseFromAgent(raw: string): FromAgent | null {
  let message: unknown;
  try { message = JSON.parse(raw); } catch { return null; }
  const m = message as Record<string, unknown>;
  if (m?.t === "hello" && Array.isArray(m.running)) return { t: "hello", running: m.running.filter((id): id is string => typeof id === "string") };
  if (m?.t === "done" && typeof m.id === "string" && m.result && typeof m.result === "object") {
    const r = m.result as Record<string, unknown>;
    return {
      t: "done", id: m.id,
      result: {
        exitCode: typeof r.exitCode === "number" ? r.exitCode : null,
        timedOut: r.timedOut === true,
        output: typeof r.output === "string" ? r.output.slice(-20_000) : "",
        ...(Array.isArray(r.notes) ? { notes: r.notes.filter((n): n is string => typeof n === "string").slice(0, 20) } : {}),
        ...(typeof r.error === "string" ? { error: r.error.slice(0, 2000) } : {}),
        ...(typeof r.setupMs === "number" && Number.isFinite(r.setupMs) && r.setupMs > 0 ? { setupMs: Math.min(Math.round(r.setupMs), MAX_SETUP_MS) } : {}),
      },
    };
  }
  return null;
}

/**
 * Owner grants (docs/owner-helper.md): a builder asks for a path on the owner's Mac; the owner's helper asks the
 * owner, and on approval uploads a filtered, read-only copy for that one job. Nothing here reads the owner's files.
 */
export type GrantState = "pending" | "approved" | "denied" | "expired";

export interface GrantRequest {
  /** A path under the owner's home, written as ~/… */
  path: string;
  /** Why the job needs it, in the builder's words (shown to the owner, never acted on). */
  reason: string;
}

export interface Grant extends GrantRequest {
  id: string;
  job: string;
  repo: string;
  state: GrantState;
  created: number;
  decided: number | null;
  /** Approved after it expired: the job had moved on, so the runner revises it with the files (consumed once it has). */
  late: boolean;
  consumed: boolean;
  /** The owner's helper's note: what was shared, or why not. */
  note: string | null;
  bytes: number | null;
}

/** How long a builder waits for the owner before it moves on (the request can still be approved later). */
export const GRANT_WAIT_MS = 30 * 60_000;
/** How long requests and approved copies are kept: a late approval revives the job within this window. */
export const GRANT_KEEP_MS = 7 * 24 * 60 * 60_000;
/** Largest copy the owner's helper may upload for one grant. */
export const MAX_GRANT_BYTES = 200 * 1024 * 1024;
/** Requests one job may make. */
export const MAX_GRANTS_PER_JOB = 10;

/** Validates a builder's request; throws a message meant for the builder. */
export function parseGrantRequest(raw: unknown): GrantRequest {
  const body = (raw ?? {}) as Record<string, unknown>;
  const p = typeof body.path === "string" ? body.path.trim() : "";
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (!p.startsWith("~/") || p.length < 3) throw new Error("path must be under the owner's home, written ~/…");
  if (p.length > 300 || /[\0\n\r]/.test(p)) throw new Error("path is too long or has control characters");
  if (p.split("/").some(part => part === "..")) throw new Error("path may not contain ..");
  if (!reason) throw new Error("reason is required: say what you need from it and why");
  return { path: p, reason: reason.slice(0, 500) };
}

/** R2 key of a grant's copy. */
export function grantKey(job: string, id: string): string {
  return `grants/${job}/${id}.tgz`;
}

/** R2 key of a workspace snapshot. */
export function bundleKey(job: string, head: string): string {
  return `bundles/${job}/${head}.bundle`;
}

/**
 * Who a /relay path is for: "agent" (a Mac, RELAY_AGENT_TOKEN: the WebSocket and snapshot downloads), "owner"
 * (the owner's helper, RELAY_OWNER_TOKEN: grants) or "runner" (SANDBOX_API_TOKEN: /relay/agents, /relay/jobs/...).
 * Exact segments: /relay/agents is the runner's.
 */
export function relayRoute(pathname: string): "agent" | "owner" | "runner" | null {
  if (pathname === "/relay/agent" || pathname.startsWith("/relay/agent/")) return "agent";
  if (pathname === "/relay/owner" || pathname.startsWith("/relay/owner/")) return "owner";
  if (pathname.startsWith("/relay/")) return "runner";
  return null;
}
