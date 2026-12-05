/**
 * Owner grants, the owner's side (docs/owner-helper.md). Cloud builders and the `isobot` account can't read the
 * owner's files; when a builder asks for one (`request_files`), the request shows in the owner's `isobot queue` tab in
 * Rex with Approve / Deny buttons. Approving copies the path from the owner's own account, here, and uploads it for
 * that one job. Nothing here runs an agent or repository code: it reads the requested path, tars it and uploads it.
 *
 * Nothing is refused outright except what can't be shared at all (a path that doesn't exist, the whole home, too
 * big). Keys, secrets, settings folders and links that leave home are flagged as sensitive, listed by name, and
 * shared only when the owner approves with that list in front of them.
 */
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultDenyPaths } from "./builder.js";
import { run } from "./proc.js";

export const MAX_BYTES = 200 * 1024 * 1024;
export const MAX_FILES = 20_000;

/** Folders under home that hold keys, settings or app data: shareable only as flagged, sensitive items. */
const SENSITIVE_DIRS = ["Library", ".claude", ".claude.json", ".config", ".local/share", ".pi"];
/** Directory names left out of every copy: bulky and rebuilt by tools, never what a request is about. */
const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "DerivedData", ".derived", ".build", ".gradle"]);
/** File and folder names that hold secrets and keys: included only as flagged, sensitive items. */
const SECRET_NAMES = [/^\.env(\..*)?$/i, /\.(pem|p8|p12|pfx|key|keystore|jks|mobileprovision|keychain(-db)?)$/i, /^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/, /^\.(netrc|npmrc|pypirc|git-credentials)$/, /credentials(\.json)?$/i, /^service-account.*\.json$/i, /secrets?\.(json|ya?ml|toml|plist)$/i, /^\.(ssh|gnupg|aws|wrangler|kube|docker|asc|appstoreconnect)$/];

export interface GrantInfo {
  id: string; job: string; repo: string; path: string; reason: string; created: number;
  /** pending: the builder is waiting. expired: it moved on; approving now revises the job with the files. */
  state: "pending" | "expired";
}

export interface Collected {
  /** The folder the copy is made from (the path's parent), and the entries under it. */
  root: string;
  files: string[];
  bytes: number;
  /** Links and dependency folders left out. */
  skipped: number;
  /** Included files that look like secrets or keys (relative paths). */
  secrets: string[];
}

/** The absolute, real path a request names, and why it's sensitive; an error only when it can't be shared at all. */
export function resolveGrantPath(requested: string, home: string): { abs: string; sensitive: string[] } | { error: string } {
  if (!requested.startsWith("~/")) return { error: "only paths written ~/… are shared" };
  const realHome = realpathSync(home);
  let abs: string;
  try {
    abs = realpathSync(path.join(realHome, requested.slice(2)));
  } catch {
    return { error: "that path doesn't exist on the Mac" };
  }
  if (abs === realHome) return { error: "that's your whole home folder" };
  const sensitive: string[] = [];
  if (!abs.startsWith(`${realHome}/`)) sensitive.push(`it leads outside your home, to ${abs}`);
  const blocked = [...defaultDenyPaths(realHome), ...SENSITIVE_DIRS.map(n => path.join(realHome, n))];
  const hit = blocked.find(b => abs === b || abs.startsWith(`${b}/`));
  if (hit) sensitive.push(`~/${path.relative(realHome, hit)} holds keys, settings or app data`);
  if (isSecret(path.basename(abs))) sensitive.push(`${path.basename(abs)} looks like a secret or key`);
  return { abs, sensitive };
}

function isSecret(name: string): boolean {
  return SECRET_NAMES.some(re => re.test(name));
}

/** The files a copy of `abs` holds: no links or dependency folders; secrets are kept and listed. */
export function collect(abs: string, limits = { bytes: MAX_BYTES, files: MAX_FILES }): Collected | { error: string } {
  const root = path.dirname(abs);
  const files: string[] = [];
  const secrets: string[] = [];
  let bytes = 0;
  let skipped = 0;
  const visit = (rel: string, inSecret: boolean): string | null => {
    const full = path.join(root, rel);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) { skipped++; return null; }
    const secret = inSecret || isSecret(path.basename(full));
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(path.basename(full)) && rel !== path.basename(abs)) { skipped++; return null; }
      for (const name of readdirSync(full).sort()) {
        const error = visit(path.join(rel, name), secret);
        if (error) return error;
      }
      return null;
    }
    if (!st.isFile()) { skipped++; return null; }
    bytes += st.size;
    files.push(rel);
    if (secret) secrets.push(rel);
    if (files.length > limits.files) return `more than ${limits.files} files`;
    if (bytes > limits.bytes) return `more than ${Math.round(limits.bytes / 1024 / 1024)} MB`;
    return null;
  };
  const error = visit(path.basename(abs), false);
  if (error) return { error };
  if (!files.length) return { error: "nothing to share (only links or dependency folders)" };
  return { root, files, bytes, skipped, secrets };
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

/** A secret gitleaks found inside a file of the copy (redacted: the secret itself is never read back). */
export interface SecretFinding { file: string; line: number; rule: string }

/** Finds secrets inside the files of a copy; null when no scanner is installed. */
export type SecretScanner = (abs: string, collected: Collected) => Promise<SecretFinding[] | null>;

/** gitleaks on Homebrew or PATH; null when it isn't installed. */
export function gitleaksBin(): string | null {
  for (const bin of ["/opt/homebrew/bin/gitleaks", "/usr/local/bin/gitleaks"]) if (existsSync(bin)) return bin;
  return null;
}

/**
 * gitleaks over the requested path, by content (an API token in a .py file, a private key in a .txt), redacted.
 * Findings outside the copy's files (in .git, node_modules) are dropped.
 */
export async function gitleaksScan(abs: string, collected: Collected, bin = gitleaksBin()): Promise<SecretFinding[] | null> {
  if (!bin) return null;
  const dir = mkdtempSync(path.join(tmpdir(), "isobot-scan-"));
  try {
    const report = path.join(dir, "report.json");
    const result = await run(bin, ["dir", abs, "--redact", "--no-banner", "--no-color", "--exit-code", "0", "--report-format", "json", "--report-path", report, "--max-target-megabytes", "10"], {
      cwd: dir, timeoutMs: 3 * 60_000,
    });
    if (result.code !== 0) throw new Error(`gitleaks failed: ${result.stderr.trim().split("\n").at(-1)?.slice(0, 200) ?? `exit ${result.code}`}`);
    const raw = JSON.parse(readFileSync(report, "utf8") || "[]") as { File?: string; StartLine?: number; RuleID?: string }[];
    const shared = new Set(collected.files);
    const seen = new Set<string>();
    const findings: SecretFinding[] = [];
    for (const f of raw) {
      const file = path.relative(collected.root, path.isAbsolute(f.File ?? "") ? f.File! : path.join(abs, f.File ?? ""));
      const finding = { file, line: f.StartLine ?? 0, rule: f.RuleID ?? "secret" };
      const key = `${finding.file}:${finding.line}:${finding.rule}`;
      if (shared.has(file) && !seen.has(key)) { seen.add(key); findings.push(finding); }
    }
    return findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const findingKey = (f: SecretFinding) => `${f.file}:${f.line}:${f.rule}`;

export function size(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** One request as the queue shows it. */
export interface RequestView {
  grant: GrantInfo;
  /** What approving would share, or why it can't be shared. */
  preview: Collected | { error: string };
  /** Why it's sensitive (the path itself, secret files, secrets found inside files); empty when it isn't. */
  sensitive: string[];
  /** Secrets gitleaks found inside the copy's files; null when it couldn't scan. */
  findings: SecretFinding[] | null;
  visibility: "public" | "private" | "unknown";
}

export interface OwnerConfig {
  sandboxUrl: string;
  ownerToken: string;
  home: string;
}

export class OwnerGrants {
  private fetch: typeof fetch;
  private scan: SecretScanner;
  private views = new Map<string, RequestView>();

  constructor(private c: OwnerConfig, deps: { fetcher?: typeof fetch; scan?: SecretScanner } = {}) {
    this.fetch = deps.fetcher ?? fetch;
    this.scan = deps.scan ?? ((abs, collected) => gitleaksScan(abs, collected));
  }

  /** Open requests, oldest first, each looked at once (previews are kept until the request is answered). */
  async open(): Promise<RequestView[]> {
    const { grants } = await this.relay<{ grants: GrantInfo[] }>("GET", "/relay/owner/grants");
    const views: RequestView[] = [];
    for (const grant of grants) {
      let view = this.views.get(grant.id);
      if (!view) {
        const resolved = resolveGrantPath(grant.path, this.c.home);
        const preview = "abs" in resolved ? collect(resolved.abs) : resolved;
        const sensitive = "abs" in resolved ? [...resolved.sensitive] : [];
        if (!("error" in preview) && preview.secrets.length) {
          sensitive.push(`${preview.secrets.length} secret or key file(s): ${preview.secrets.slice(0, 4).map(f => path.basename(f)).join(", ")}${preview.secrets.length > 4 ? ", …" : ""}`);
        }
        let findings: SecretFinding[] | null = null;
        if ("abs" in resolved && !("error" in preview)) {
          try {
            findings = await this.scan(resolved.abs, preview);
            if (findings === null) sensitive.push("not scanned for secrets inside files: gitleaks isn't installed (brew install gitleaks)");
            else for (const f of findings.slice(0, 5)) sensitive.push(`secret found: ${f.rule} in ${f.file.split("/").slice(1).join("/") || f.file}:${f.line}`);
            if (findings && findings.length > 5) sensitive.push(`… and ${findings.length - 5} more secrets found inside files`);
          } catch (error) {
            sensitive.push(`not scanned for secrets inside files: ${(error as Error).message}`);
          }
        }
        view = { grant, preview, sensitive, findings, visibility: await this.visibility(grant.repo) };
      }
      view = { ...view, grant };
      this.views.set(grant.id, view);
      views.push(view);
    }
    for (const id of this.views.keys()) if (!grants.some(g => g.id === id)) this.views.delete(id);
    return views;
  }

  /** Copies the path again (it may have changed since it was shown) and uploads it for the job. */
  async approve(id: string): Promise<string> {
    const view = this.views.get(id);
    if (!view) throw new Error("that request is gone");
    const resolved = resolveGrantPath(view.grant.path, this.c.home);
    if ("error" in resolved) throw new Error(resolved.error);
    const collected = collect(resolved.abs);
    if ("error" in collected) throw new Error(collected.error);
    const shown = "error" in view.preview ? [] : view.preview.secrets;
    if (collected.secrets.some(f => !shown.includes(f))) {
      this.views.delete(id);
      throw new Error("new secret files appeared since it was shown; look again");
    }
    // Scanned again: a secret that wasn't in the list you approved stops it.
    if (view.findings) {
      const now = await this.scan(resolved.abs, collected).catch(() => null);
      const known = new Set(view.findings.map(findingKey));
      if (now === null) throw new Error("couldn't scan the copy for secrets again; try again");
      if (now.some(f => !known.has(findingKey(f)))) {
        this.views.delete(id);
        throw new Error("new secrets were found inside files since it was shown; look again");
      }
    }
    const tgz = await pack(collected);
    const note = `${collected.files.length} file(s) from ${view.grant.path}${view.grant.state === "expired" ? " (approved after the build moved on)" : ""}`;
    await this.relay("PUT", `/relay/owner/grants/${id}/files?note=${encodeURIComponent(note)}`, tgz);
    this.views.delete(id);
    return `shared ${collected.files.length} file(s), ${size(collected.bytes)}${view.grant.state === "expired" ? "; isobot will revise the job with them" : ""}`;
  }

  async deny(id: string): Promise<void> {
    await this.relay("POST", `/relay/owner/grants/${id}/deny`, { note: "the owner said no" });
    this.views.delete(id);
  }

  private async visibility(repo: string): Promise<"public" | "private" | "unknown"> {
    try {
      const response = await this.fetch(`https://api.github.com/repos/${repo}`, { headers: { "user-agent": "isobot-queue" }, signal: AbortSignal.timeout(15_000) });
      if (response.status === 404) return "private";
      if (!response.ok) return "unknown";
      return (await response.json() as { private?: boolean }).private ? "private" : "public";
    } catch {
      return "unknown";
    }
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

/** owner.env → config, or null when it isn't set up (the queue then shows no requests). */
export function ownerConfig(env: Record<string, string>, home: string): OwnerConfig | null {
  const sandboxUrl = env.ISOBOT_SANDBOX_URL?.trim();
  const ownerToken = env.ISOBOT_RELAY_OWNER_TOKEN?.trim();
  return sandboxUrl && ownerToken ? { sandboxUrl, ownerToken, home } : null;
}
