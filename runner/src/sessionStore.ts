/**
 * Builder sessions kept after the job (docs/runner.md#kept-builder-sessions).
 *
 * A builder's Claude Code session (`~/.claude/projects/<cwd>/<id>.jsonl`) lives where the build ran. Two copies
 * outlive it, and the queue's "open" fetches whichever has it into its own ~/.claude/projects and forks it:
 * - Cloud builds: the sandbox Worker's R2 copy of the Container's sessions (`sessions.tgz`, cloud.ts keepSessions,
 *   30 days). Nothing new is stored for them: fetchCloudSession reads that copy.
 * - MacBook builds, which nothing else keeps: when a builder or revise step ends, the session is redacted,
 *   compressed and sent to the watchdog under the job id (one per job, the latest, 30 days).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { redact } from "./chatTools.js";

/** Compressed bytes sent at most; a longer session isn't kept (the open falls back to a new conversation). */
export const SESSION_MAX_BYTES = 6_000_000;

export interface StoredSession {
  sessionId: string;
  /** Compressed size. */
  bytes: number;
  /** ISO time it was saved. */
  at: string;
}

export interface SessionStoreClient {
  put(job: string, sessionId: string, gz: Buffer): Promise<void>;
  /** The latest session kept for a job, or null. */
  latest(job: string): Promise<StoredSession | null>;
  get(job: string, sessionId: string): Promise<Buffer | null>;
}

/**
 * A session transcript with secrets taken out: chatTools' redact() plus what a coding session can carry that a
 * chat can't (bearer tokens, private keys, cloud and Slack keys, `KEY=value` lines for secret-looking names).
 */
export function redactSession(text: string): string {
  return redact(text)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|(?=")|$)/g, "[redacted]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g, "$1 [redacted]")
    .replace(/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "[redacted]")
    .replace(/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, "[redacted]")
    .replace(/\bsk-ant-[A-Za-z0-9_-]{10,}/g, "[redacted]")
    .replace(/\bAIza[A-Za-z0-9_-]{30,}/g, "[redacted]")
    .replace(/\b(\w*(?:TOKEN|SECRET|PASSWORD|API_?KEY|PRIVATE_?KEY|CREDENTIALS?)\w*)(["']?\s*[=:]\s*\\?["']?)([^\s"'\\,;]{8,})/gi, "$1$2[redacted]");
}

/** Redacted, compressed; null when it's over the cap. */
export function packSession(jsonl: string): Buffer | null {
  const gz = gzipSync(Buffer.from(redactSession(jsonl), "utf8"));
  return gz.length > SESSION_MAX_BYTES ? null : gz;
}

/** Claude Code's project folder name for a working directory (buildTimeline.ts transcriptPath). */
export function projectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

export const validJobId = (job: string): boolean => /^[\w.-]{1,100}\/[\w.-]{1,100}#\d{1,9}$/.test(job);
export const validSessionId = (id: string): boolean => /^[0-9a-f-]{36}$/i.test(id);

/**
 * Sends a finished builder step's session. `read` gives its JSONL (local file or the Container's). Never throws:
 * keeping a session is a convenience, so a failure is returned as a line for the job's events.
 */
export async function keepSession(client: SessionStoreClient, read: () => Promise<string | null>, job: string, sessionId: string | null): Promise<string | null> {
  if (!sessionId || !validSessionId(sessionId) || !validJobId(job)) return null;
  try {
    const text = await read();
    if (!text) return null;
    const gz = packSession(text);
    if (!gz) return `session ${sessionId} is too large to keep`;
    await client.put(job, sessionId, gz);
    return null;
  } catch (error) {
    return `couldn't keep session ${sessionId}: ${(error as Error).message.slice(0, 200)}`;
  }
}

/**
 * Writes a kept session where Claude Code looks for it when run in `cwd`, so `--resume <id> --fork-session` finds
 * it. Returns the file, or null when none is kept (or it can't be read).
 */
export async function fetchSession(client: SessionStoreClient, job: string, sessionId: string, cwd: string, projectsDir: string): Promise<string | null> {
  if (!validSessionId(sessionId) || !validJobId(job)) return null;
  const gz = await client.get(job, sessionId);
  if (!gz) return null;
  const text = gunzipSync(gz);
  const dir = path.join(projectsDir, projectSlug(cwd));
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  writeFileSync(file, text, { mode: 0o600 });
  return file;
}

/** The watchdog's session routes, at the same address and token as the heartbeat (`…/ping/<token>`). */
export function httpSessionStore(heartbeatUrl: string, fetchImpl: typeof fetch = fetch): SessionStoreClient {
  const match = /^(.*)\/ping\/([^/?#]+)\/?$/.exec(heartbeatUrl.trim());
  if (!match) throw new Error("ISOBOT_HEARTBEAT_URL must end in /ping/<token> to keep sessions");
  const [, base, token] = match;
  const url = (query: Record<string, string>) => `${base}/session/${token}?${new URLSearchParams(query)}`;
  return {
    async put(job, sessionId, gz) {
      const response = await fetchImpl(url({ job, session: sessionId }), {
        method: "POST", headers: { "Content-Type": "text/plain" }, body: gz.toString("base64"), signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) throw new Error(`watchdog session: HTTP ${response.status}${response.status === 404 ? " (deploy the watchdog: npm run watchdog:deploy)" : ""}`);
    },
    async latest(job) {
      const response = await fetchImpl(url({ job }), { signal: AbortSignal.timeout(15_000) });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`watchdog session: HTTP ${response.status}`);
      return await response.json() as StoredSession | null;
    },
    async get(job, sessionId) {
      const response = await fetchImpl(url({ job, session: sessionId }), { signal: AbortSignal.timeout(60_000) });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`watchdog session: HTTP ${response.status}`);
      return Buffer.from(await response.text(), "base64");
    },
  };
}

/** Largest sessions.tgz content read (bytes uncompressed): the archive is written by the build Container. */
const ARCHIVE_MAX_BYTES = 500_000_000;

/**
 * The bytes of one regular file in a tar archive, read in memory: nothing is extracted to disk, so a link or a path
 * in the archive can't write or point anywhere. The archive comes from the build Container, so it's untrusted:
 * it is rejected whole (throws) if any entry is a symlink, hard link, device or other non-file, has an absolute
 * path or a ".." segment, or if it is malformed. Returns null when no entry is `wanted`.
 */
export function readTarFile(tar: Buffer, wanted: (name: string) => boolean): Buffer | null {
  let found: Buffer | null = null;
  let longName: string | null = null;
  let paxPath: string | null = null;
  for (let at = 0; at + 512 <= tar.length;) {
    const header = tar.subarray(at, at + 512);
    if (header.every(b => b === 0)) break;
    const field = (from: number, length: number) => header.toString("utf8", from, from + length).replace(/\0.*$/s, "");
    const size = parseInt(field(124, 12).trim() || "0", 8);
    if (!Number.isFinite(size) || size < 0 || at + 512 + size > tar.length) throw new Error("malformed archive");
    const type = String.fromCharCode(header[156] || 0x30);
    const data = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") { longName = data.toString("utf8").replace(/\0.*$/s, ""); continue; }
    if (type === "x") { paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString("utf8"))?.[1] ?? paxPath; continue; }
    if (type === "g") continue;
    const prefix = field(345, 155);
    const name = paxPath ?? longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    longName = paxPath = null;
    if (type !== "0" && type !== "5") throw new Error(`unsafe archive entry ${JSON.stringify(name)} (type ${type})`);
    if (name.startsWith("/") || /^[A-Za-z]:/.test(name) || name.split("/").includes("..") || name.includes("\0") || name.includes("\\")) {
      throw new Error(`unsafe archive path ${JSON.stringify(name)}`);
    }
    if (type === "0" && wanted(name)) found = Buffer.from(data);
  }
  return found;
}

/**
 * Brings a cloud job's session back from the sandbox Worker's R2 copy (`sessions.tgz`, the Container's
 * ~/.claude/projects) into the project folder for `cwd`. Null when nothing is kept or it doesn't hold the session.
 * Only `projects/<folder>/<sessionId>.jsonl` is read (readTarFile); a hostile archive throws.
 */
export async function fetchCloudSession(api: { kept?(name: string, file: "sessions.tgz"): Promise<Buffer | null> }, sandbox: string, sessionId: string, cwd: string, projectsDir: string): Promise<string | null> {
  if (!validSessionId(sessionId) || !api.kept) return null;
  const data = await api.kept(sandbox, "sessions.tgz");
  if (!data) return null;
  const tar = gunzipSync(data, { maxOutputLength: ARCHIVE_MAX_BYTES });
  const expected = new RegExp(`^(?:\\./)?projects/[^/]+/${sessionId}\\.jsonl$`, "i");
  const session = readTarFile(tar, name => expected.test(name));
  if (!session) return null;
  const dir = path.join(projectsDir, projectSlug(cwd));
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  writeFileSync(file, session, { mode: 0o600 });
  return file;
}
