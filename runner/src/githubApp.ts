import { createPrivateKey, createSign, type KeyObject } from "node:crypto";

/**
 * GitHub App authentication (docs/runner.md, "GitHub identity"). With an App, isobot acts as its own identity
 * (`<app-slug>[bot]`) with short-lived installation tokens, instead of the owner's account with a long-lived token.
 *
 * One App is installed once per account that owns configured repositories (the owner's user and, say, an
 * organization); each installation has its own token. Tokens last an hour; one is renewed when it has under
 * `REFRESH_MARGIN_MS` left, so a git push or a long request never starts with a token about to expire.
 */

export interface GitHubAppCredentials {
  appId: string;
  /** The App's private key (PEM). */
  privateKey: string;
  /** Installation ids by account login, to skip the lookup (optional; looked up and cached otherwise). */
  installations?: Record<string, number>;
}

/** Renew an installation token when it has less than this left. Tokens last 60 minutes. */
export const REFRESH_MARGIN_MS = 10 * 60_000;
const API = "https://api.github.com";

export class GitHubAppAuth {
  private key: KeyObject;
  private installations = new Map<string, number>();
  private tokens = new Map<number, { token: string; expiresAt: number }>();
  /** One request per installation at a time: concurrent callers share it. */
  private pending = new Map<number, Promise<string>>();
  private lookups = new Map<string, Promise<number>>();
  private slug: string | null = null;

  constructor(
    readonly credentials: GitHubAppCredentials,
    private fetchImpl: typeof fetch = fetch,
    private now: () => number = Date.now,
  ) {
    this.key = createPrivateKey(credentials.privateKey);
    for (const [owner, id] of Object.entries(credentials.installations ?? {})) this.installations.set(owner.toLowerCase(), id);
  }

  /** A JWT for the App itself (RS256, 9 minutes; GitHub allows 10), backdated a minute for clock drift. */
  jwt(): string {
    const now = Math.floor(this.now() / 1000);
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: now - 60, exp: now + 9 * 60, iss: this.credentials.appId })}`;
    const signature = createSign("RSA-SHA256").update(unsigned).sign(this.key).toString("base64url");
    return `${unsigned}.${signature}`;
  }

  private async api<T>(method: string, route: string): Promise<T> {
    const response = await this.fetchImpl(`${API}${route}`, {
      method,
      headers: { authorization: `Bearer ${this.jwt()}`, accept: "application/vnd.github+json", "user-agent": "isobot-runner/0.1", "x-github-api-version": "2022-11-28" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const body = (await response.text().catch(() => "")).slice(0, 300);
      throw Object.assign(new Error(`GitHub App ${method} ${route} returned HTTP ${response.status}${body ? `: ${body}` : ""}`), { status: response.status });
    }
    return await response.json() as T;
  }

  /** The installation on `owner` (a user or an organization), looked up once. */
  async installationFor(owner: string): Promise<number> {
    const key = owner.toLowerCase();
    const known = this.installations.get(key);
    if (known) return known;
    let lookup = this.lookups.get(key);
    if (!lookup) {
      lookup = this.lookup(owner).finally(() => this.lookups.delete(key));
      this.lookups.set(key, lookup);
    }
    return lookup;
  }

  private async lookup(owner: string): Promise<number> {
    const key = owner.toLowerCase();
    let data: { id: number };
    try {
      data = await this.api<{ id: number }>("GET", `/users/${encodeURIComponent(owner)}/installation`);
    } catch (error) {
      if ((error as { status?: number }).status !== 404) throw error;
      try {
        data = await this.api<{ id: number }>("GET", `/orgs/${encodeURIComponent(owner)}/installation`);
      } catch (orgError) {
        if ((orgError as { status?: number }).status !== 404) throw orgError;
        throw new Error(`the GitHub App isn't installed on ${owner}: install it there (docs/runner.md, "GitHub identity")`);
      }
    }
    this.installations.set(key, data.id);
    return data.id;
  }

  /** A token for `owner`'s installation, renewed when it has under REFRESH_MARGIN_MS left. */
  async token(owner: string): Promise<string> {
    const id = await this.installationFor(owner);
    const cached = this.tokens.get(id);
    if (cached && cached.expiresAt - this.now() > REFRESH_MARGIN_MS) return cached.token;
    const inflight = this.pending.get(id);
    if (inflight) return inflight;
    const request = this.api<{ token: string; expires_at: string }>("POST", `/app/installations/${id}/access_tokens`)
      .then(data => {
        this.tokens.set(id, { token: data.token, expiresAt: Date.parse(data.expires_at) });
        return data.token;
      })
      .finally(() => this.pending.delete(id));
    this.pending.set(id, request);
    return request;
  }

  /** The App's bot login, `<slug>[bot]`: the author of what isobot writes on GitHub. */
  async botLogin(): Promise<string> {
    this.slug ??= (await this.api<{ slug: string }>("GET", "/app")).slug;
    return `${this.slug}[bot]`;
  }
}

/**
 * The account a GitHub REST or GraphQL request is about, for picking the installation token: the `owner` parameter,
 * else the first path segment after /repos/, /users/ or /orgs/. Null when the request names none.
 */
export function requestOwner(options: Record<string, unknown>): string | null {
  if (typeof options.owner === "string" && options.owner) return options.owner;
  const variables = options.variables as { owner?: unknown } | undefined;
  if (typeof variables?.owner === "string" && variables.owner) return variables.owner;
  const match = /^(?:https:\/\/api\.github\.com)?\/(?:repos|users|orgs)\/([^/{}?]+)/.exec(String(options.url ?? ""));
  return match ? decodeURIComponent(match[1]) : null;
}

/** App credentials from the environment, or null when no App is configured. Throws on a half-configured App. */
export function appCredentials(env: NodeJS.ProcessEnv, readFile: (file: string) => string): GitHubAppCredentials | null {
  const appId = env.ISOBOT_GITHUB_APP_ID?.trim();
  const inline = env.ISOBOT_GITHUB_APP_PRIVATE_KEY?.trim();
  const file = env.ISOBOT_GITHUB_APP_PRIVATE_KEY_FILE?.trim();
  const installs = env.ISOBOT_GITHUB_APP_INSTALLATIONS?.trim();
  if (!appId && !inline && !file && !installs) return null;
  if (!appId || !/^\d+$/.test(appId)) throw new Error("ISOBOT_GITHUB_APP_ID must be the App's numeric id");
  if (Boolean(inline) === Boolean(file)) throw new Error("set exactly one of ISOBOT_GITHUB_APP_PRIVATE_KEY and ISOBOT_GITHUB_APP_PRIVATE_KEY_FILE");
  // Single-line env values carry the PEM's newlines as \n.
  const privateKey = inline ? inline.replace(/\\n/g, "\n") : readFile(file!);
  if (!/-----BEGIN (?:RSA )?PRIVATE KEY-----/.test(privateKey)) throw new Error("the GitHub App private key must be a PEM private key");
  const installations: Record<string, number> = {};
  for (const pair of (installs ?? "").split(",").map(s => s.trim()).filter(Boolean)) {
    const [owner, id] = pair.split("=").map(s => s.trim());
    if (!owner || !/^\d+$/.test(id ?? "")) throw new Error("ISOBOT_GITHUB_APP_INSTALLATIONS must look like owner=123,org=456");
    installations[owner] = Number(id);
  }
  return { appId, privateKey, ...(Object.keys(installations).length ? { installations } : {}) };
}
