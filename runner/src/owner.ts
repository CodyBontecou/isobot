/**
 * The owner's helper (docs/owner-helper.md): a small process in the owner's own macOS account. The runner and the
 * relay agent live in the `isobot` account and can't read the owner's files; when a cloud builder asks for one
 * (`request_files`), this asks the owner in Discord and, on 🔓, uploads a filtered, read-only copy for that job.
 * It runs no agent and no repository code: it reads the requested path, filters it, tars it and uploads it.
 */
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultDenyPaths } from "./builder.js";
import { run } from "./proc.js";

export const APPROVE = "🔓";
export const DENY = "🚫";
export const MAX_BYTES = 200 * 1024 * 1024;
export const MAX_FILES = 20_000;
const DISCORD = "https://discord.com/api/v10";

/** Folders under home a grant never reaches, on top of the agents' deny list (builder.ts). */
const NEVER = ["Library", ".claude", ".claude.json", ".config", ".local/share", ".pi", "Applications"];
/** Directory names left out of every copy. */
const SKIP_DIRS = new Set([".git", "node_modules", ".ssh", ".gnupg", ".aws", ".wrangler", ".venv", "DerivedData", ".derived", ".build", ".gradle"]);
/** File names left out of every copy: secrets and keys. */
const SKIP_FILES = [/^\.env(\..*)?$/i, /\.(pem|p8|p12|pfx|key|keystore|jks|mobileprovision|keychain(-db)?)$/i, /^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/, /^\.(netrc|npmrc|pypirc|git-credentials)$/, /^\.DS_Store$/, /credentials(\.json)?$/i, /^service-account.*\.json$/i, /secrets?\.(json|ya?ml|toml|plist)$/i];

export interface GrantInfo { id: string; job: string; repo: string; path: string; reason: string; created: number }

export interface Collected {
  /** The folder the copy is made from (the path's parent), and the entries under it. */
  root: string;
  files: string[];
  bytes: number;
  skipped: number;
}

/** The absolute, real path a grant may share, or why not. */
export function resolveGrantPath(requested: string, home: string): { abs: string } | { error: string } {
  if (!requested.startsWith("~/")) return { error: "only paths under your home are shared" };
  const realHome = realpathSync(home);
  let abs: string;
  try {
    abs = realpathSync(path.join(realHome, requested.slice(2)));
  } catch {
    return { error: "that path doesn't exist on the Mac" };
  }
  if (abs === realHome || !abs.startsWith(`${realHome}/`)) return { error: "it points outside your home (or is your whole home)" };
  const blocked = [...defaultDenyPaths(realHome), ...NEVER.map(n => path.join(realHome, n))];
  const hit = blocked.find(b => abs === b || abs.startsWith(`${b}/`));
  if (hit) return { error: `${path.relative(realHome, hit)} is never shared (keys, settings or app data)` };
  if (skipFile(path.basename(abs))) return { error: "that file looks like a secret or key" };
  return { abs };
}

function skipFile(name: string): boolean {
  return SKIP_FILES.some(re => re.test(name));
}

/** The files a copy of `abs` holds: no symlinks, secrets, keys, .git or dependency folders. */
export function collect(abs: string, limits = { bytes: MAX_BYTES, files: MAX_FILES }): Collected | { error: string } {
  const root = path.dirname(abs);
  const files: string[] = [];
  let bytes = 0;
  let skipped = 0;
  const visit = (rel: string): string | null => {
    const full = path.join(root, rel);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) { skipped++; return null; }
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(path.basename(full)) && rel !== path.basename(abs)) { skipped++; return null; }
      for (const name of readdirSync(full).sort()) {
        const error = visit(path.join(rel, name));
        if (error) return error;
      }
      return null;
    }
    if (!st.isFile()) { skipped++; return null; }
    if (skipFile(path.basename(full))) { skipped++; return null; }
    bytes += st.size;
    files.push(rel);
    if (files.length > limits.files) return `more than ${limits.files} files: ask for a smaller folder`;
    if (bytes > limits.bytes) return `more than ${Math.round(limits.bytes / 1024 / 1024)} MB: ask for a smaller folder`;
    return null;
  };
  const error = visit(path.basename(abs));
  if (error) return { error };
  if (!files.length) return { error: "nothing left to share after leaving out secrets, keys, .git and dependencies" };
  return { root, files, bytes, skipped };
}

/** A tar.gz of exactly `files` (relative to `root`), with no macOS metadata. */
export async function pack(collected: Collected): Promise<Buffer> {
  const dir = mkdtempSync(path.join(tmpdir(), "isobot-grant-"));
  try {
    const list = path.join(dir, "files.txt");
    const out = path.join(dir, "copy.tgz");
    writeFileSync(list, `${collected.files.join("\n")}\n`);
    const result = await run("tar", ["-czf", out, "-C", collected.root, "-T", list], {
      cwd: collected.root, env: { ...process.env, COPYFILE_DISABLE: "1" }, timeoutMs: 10 * 60_000,
    });
    if (result.code !== 0) throw new Error(`tar failed: ${result.stderr.slice(0, 300)}`);
    return readFileSync(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function size(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Builder text shown in Discord: one line, no mentions or markdown links. */
function quote(text: string, max: number): string {
  return text.replace(/[\r\n]+/g, " ").replace(/[`@]/g, "'").slice(0, max);
}

export function askText(grant: GrantInfo, preview: Collected, visibility: "public" | "private" | "unknown"): string {
  const warn = visibility === "private" ? "" : `\n⚠️ ${grant.repo} is ${visibility === "public" ? "a **public** repository" : "possibly public"}: whatever the builder copies into the change becomes public.`;
  return [
    `🔐 A build for **${grant.repo}** asks to read \`${quote(grant.path, 200)}\` on your Mac.`,
    `> ${quote(grant.reason, 500)}`,
    `It would get ${preview.files.length} file(s), ${size(preview.bytes)}, read-only, for this job only${preview.skipped ? ` (${preview.skipped} left out: secrets, keys, .git, dependencies, links)` : ""}.${warn}`,
    `React ${APPROVE} to share or ${DENY} to refuse. It expires in 30 minutes.`,
  ].join("\n");
}

export interface OwnerConfig {
  sandboxUrl: string;
  ownerToken: string;
  discordToken: string;
  channelId: string;
  /** Discord user ids whose reaction counts. */
  ownerIds: string[];
  home: string;
  /** Where the helper remembers which Discord message asks about which grant. */
  stateFile: string;
}

interface Asked { messageId: string; abs: string }

export class OwnerHelper {
  private fetch: typeof fetch;
  private log: (line: string) => void;

  constructor(private c: OwnerConfig, deps: { fetcher?: typeof fetch; log?: (line: string) => void } = {}) {
    this.fetch = deps.fetcher ?? fetch;
    this.log = deps.log ?? (line => console.log(`[owner] ${line}`));
  }

  /** One pass: ask about new requests, act on answered ones. */
  async tick(): Promise<void> {
    const { grants } = await this.relay<{ grants: GrantInfo[] }>("GET", "/relay/owner/grants");
    const state = this.load();
    const next: Record<string, Asked> = {};
    for (const grant of grants) {
      try {
        const asked = state[grant.id];
        if (!asked) {
          const made = await this.ask(grant);
          if (made) next[grant.id] = made;
          continue;
        }
        next[grant.id] = asked;
        const answer = await this.answer(asked.messageId);
        if (answer === "approve") {
          await this.share(grant, asked);
          delete next[grant.id];
        } else if (answer === "deny") {
          await this.relay("POST", `/relay/owner/grants/${grant.id}/deny`, { note: "the owner said no" });
          await this.reply(asked.messageId, `${DENY} Refused.`);
          this.log(`${grant.id}: refused ${grant.path}`);
          delete next[grant.id];
        }
      } catch (error) {
        this.log(`${grant.id}: ${(error as Error).message}`);
        if (state[grant.id]) next[grant.id] = state[grant.id];
      }
    }
    this.save(next);
  }

  /** Posts the question, or refuses at once when the path can't be shared. */
  private async ask(grant: GrantInfo): Promise<Asked | null> {
    const resolved = resolveGrantPath(grant.path, this.c.home);
    const preview = "abs" in resolved ? collect(resolved.abs) : resolved;
    if ("error" in preview) {
      await this.relay("POST", `/relay/owner/grants/${grant.id}/deny`, { note: preview.error });
      await this.post(`🔐 A build for **${grant.repo}** asked for \`${quote(grant.path, 200)}\`; refused automatically: ${preview.error}.`);
      this.log(`${grant.id}: refused ${grant.path} automatically: ${preview.error}`);
      return null;
    }
    const message = await this.post(askText(grant, preview, await this.visibility(grant.repo)));
    for (const emoji of [APPROVE, DENY]) await this.discord("PUT", `/channels/${this.c.channelId}/messages/${message}/reactions/${encodeURIComponent(emoji)}/@me`);
    this.log(`${grant.id}: asked about ${grant.path} for ${grant.repo}`);
    return { messageId: message, abs: (resolved as { abs: string }).abs };
  }

  /** Copies again at answer time (the files may have changed), within the same rules. */
  private async share(grant: GrantInfo, asked: Asked): Promise<void> {
    const resolved = resolveGrantPath(grant.path, this.c.home);
    const collected = "abs" in resolved && resolved.abs === asked.abs ? collect(resolved.abs) : { error: "the path changed since you were asked" };
    if ("error" in collected) {
      await this.relay("POST", `/relay/owner/grants/${grant.id}/deny`, { note: collected.error });
      await this.reply(asked.messageId, `Couldn't share it: ${collected.error}.`);
      return;
    }
    const tgz = await pack(collected);
    const note = `${collected.files.length} file(s) from ${grant.path}`;
    await this.relay("PUT", `/relay/owner/grants/${grant.id}/files?note=${encodeURIComponent(note)}`, tgz);
    await this.reply(asked.messageId, `${APPROVE} Shared ${collected.files.length} file(s), ${size(collected.bytes)}, with this job only.`);
    this.log(`${grant.id}: shared ${note} (${size(tgz.length)} packed) with ${grant.job}`);
  }

  /** The owner's reaction, if any; a refusal wins over an approval. */
  private async answer(messageId: string): Promise<"approve" | "deny" | null> {
    const by = async (emoji: string) => {
      const users = await this.discord("GET", `/channels/${this.c.channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}?limit=100`) as { id: string }[] | null;
      return (users ?? []).some(u => this.c.ownerIds.includes(u.id));
    };
    if (await by(DENY)) return "deny";
    if (await by(APPROVE)) return "approve";
    return null;
  }

  private async visibility(repo: string): Promise<"public" | "private" | "unknown"> {
    try {
      const response = await this.fetch(`https://api.github.com/repos/${repo}`, { headers: { "user-agent": "isobot-owner-helper" }, signal: AbortSignal.timeout(15_000) });
      if (response.status === 404) return "private";
      if (!response.ok) return "unknown";
      return (await response.json() as { private?: boolean }).private ? "private" : "public";
    } catch {
      return "unknown";
    }
  }

  private async post(content: string): Promise<string> {
    const message = await this.discord("POST", `/channels/${this.c.channelId}/messages`, { content, allowed_mentions: { parse: [] } }) as { id: string };
    return message.id;
  }

  private async reply(messageId: string, content: string): Promise<void> {
    await this.discord("POST", `/channels/${this.c.channelId}/messages`, { content, allowed_mentions: { parse: [] }, message_reference: { message_id: messageId, fail_if_not_exists: false } });
  }

  private async discord(method: string, route: string, body?: unknown): Promise<unknown> {
    const response = await this.fetch(`${DISCORD}${route}`, {
      method,
      headers: { authorization: `Bot ${this.c.discordToken}`, "content-type": "application/json", "user-agent": "isobot-owner-helper (https://github.com, 0.1)" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Discord ${method} ${route.replace(/\d{15,}/g, ":id")}: HTTP ${response.status}`);
    return response.status === 204 ? null : response.json();
  }

  private async relay<T = unknown>(method: string, route: string, body?: unknown): Promise<T> {
    const raw = Buffer.isBuffer(body);
    const response = await this.fetch(`${this.c.sandboxUrl.replace(/\/$/, "")}${route}`, {
      method,
      headers: { authorization: `Bearer ${this.c.ownerToken}`, ...(raw ? { "content-type": "application/gzip" } : body ? { "content-type": "application/json" } : {}) },
      body: raw ? new Uint8Array(body as Buffer) : body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(raw ? 10 * 60_000 : 30_000),
    });
    if (!response.ok) throw new Error(`relay ${method} ${route.split("?")[0]}: HTTP ${response.status} ${(await response.text()).trim().slice(0, 200)}`);
    return await response.json() as T;
  }

  private load(): Record<string, Asked> {
    try { return JSON.parse(readFileSync(this.c.stateFile, "utf8")) as Record<string, Asked>; } catch { return {}; }
  }

  private save(state: Record<string, Asked>): void {
    writeFileSync(`${this.c.stateFile}.tmp`, JSON.stringify(state), { mode: 0o600 });
    renameSync(`${this.c.stateFile}.tmp`, this.c.stateFile);
  }
}

/** Reads KEY=value lines (the owner.env format), ignoring comments. */
export function parseEnvFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trimStart().startsWith("#")) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return env;
}

export function ownerConfig(env: Record<string, string>, home: string, stateDir: string): OwnerConfig {
  const need = (key: string) => {
    const value = env[key]?.trim();
    if (!value) throw new Error(`${key} is missing from owner.env`);
    return value;
  };
  return {
    sandboxUrl: need("ISOBOT_SANDBOX_URL"),
    ownerToken: need("ISOBOT_RELAY_OWNER_TOKEN"),
    discordToken: need("ISOBOT_DISCORD_BOT_TOKEN"),
    channelId: need("ISOBOT_DISCORD_CHANNEL_ID"),
    ownerIds: need("ISOBOT_OWNER_DISCORD_IDS").split(",").map(s => s.trim()).filter(Boolean),
    home,
    stateFile: path.join(stateDir, "grants.json"),
  };
}
