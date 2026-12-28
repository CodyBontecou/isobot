import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * Where the runner's GitHub credentials come from: a fixed token (a PAT or OAuth token for the owner's account), or a
 * GitHub App, whose installation tokens are per account and last an hour.
 *
 * Why an App (2026-12-07): the owner's own token shares one 5,000/h rate limit with every Claude session and the gh
 * CLI on the Mac; agents watching CI used it up and stalled the runner. Each App installation has its own limit
 * (5,000-12,500/h), and what isobot does shows on GitHub as the app's bot, not as the owner.
 */
export interface GitHubAuth {
  /**
   * A token for requests about `owner`'s repositories (the default account when there's no owner). With `repo`, the
   * token of the account that has that repository now, which differs from `owner` once it was transferred.
   */
  token(owner?: string, repo?: string): Promise<string>;
  /** The account requests are made as, when known without asking GitHub (an App's bot login). */
  readonly login?: string;
  /**
   * The owner's login, when the token isn't the owner's own (a GitHub App acting for them). The owner and the app's
   * bot are then both isobot's own accounts: the owner approves, the bot writes leases and proposals.
   */
  readonly ownerLogin?: string;
}

export function tokenAuth(token: string): GitHubAuth {
  return { token: async () => token };
}

export interface GitHubAppOptions {
  appId: string;
  /** The app's slug: its bot posts as `<slug>[bot]`. */
  slug: string;
  privateKey: string;
  /** The owner the app acts for, and the account used for requests that name none. */
  ownerLogin: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const API = "https://api.github.com";
/** An installation token is renewed this long before it expires (they last an hour). */
const RENEW_BEFORE_MS = 10 * 60_000;
/** How long a repository's installation is kept, so a transfer is noticed without a restart. */
const REPO_INSTALLATION_MS = 30 * 60_000;

function b64url(data: Buffer | string): string {
  return Buffer.from(data).toString("base64url");
}

/** The app's own short-lived JWT (RS256), used only to look up installations and mint their tokens. */
export function appJwt(appId: string, privateKey: string, nowMs: number): string {
  const now = Math.floor(nowMs / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  // Backdated a minute for clock drift; GitHub allows at most ten minutes.
  const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
  const signature = createSign("RSA-SHA256").update(`${head}.${body}`).sign(privateKey);
  return `${head}.${body}.${b64url(signature)}`;
}

export class GitHubAppAuth implements GitHubAuth {
  readonly login: string;
  readonly ownerLogin: string;
  private installations = new Map<string, number>();
  private repoInstallations = new Map<string, { id: number; until: number }>();
  private tokens = new Map<number, { token: string; expiresAt: number }>();
  private pending = new Map<number, Promise<string>>();
  private fetchImpl: typeof fetch;
  private now: () => number;

  constructor(private options: GitHubAppOptions) {
    this.login = `${options.slug}[bot]`;
    this.ownerLogin = options.ownerLogin;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async token(owner = this.ownerLogin, repo?: string): Promise<string> {
    const id = repo ? await this.repoInstallation(owner, repo) : await this.installation(owner);
    const cached = this.tokens.get(id);
    if (cached && cached.expiresAt - this.now() > RENEW_BEFORE_MS) return cached.token;
    // Concurrent requests for the same installation share one renewal.
    let pending = this.pending.get(id);
    if (!pending) {
      pending = this.mint(id).finally(() => this.pending.delete(id));
      this.pending.set(id, pending);
    }
    return pending;
  }

  private async mint(id: number): Promise<string> {
    const data = await this.call("POST", `/app/installations/${id}/access_tokens`) as { token: string; expires_at: string };
    this.tokens.set(id, { token: data.token, expiresAt: Date.parse(data.expires_at) });
    return data.token;
  }

  /**
   * The installation that covers `owner/repo`. A transferred repo keeps its old name in isobot.json, and GitHub
   * redirects requests to it, but the old owner's token can't write there ("Resource not accessible by integration").
   * This route isn't redirected (it answers 404), so a repo `owner` no longer has is looked for by name in the other
   * accounts the app is installed on. When nothing covers it, or GitHub can't say, it's the owner's installation.
   */
  private async repoInstallation(owner: string, repo: string): Promise<number> {
    const key = `${owner}/${repo}`.toLowerCase();
    const known = this.repoInstallations.get(key);
    if (known && known.until > this.now()) return known.id;
    const lookup = async (account: string) =>
      (await this.call("GET", `/repos/${encodeURIComponent(account)}/${encodeURIComponent(repo)}/installation`, true) as { id: number } | null)?.id;
    try {
      let id = await lookup(owner);
      if (id === undefined) {
        const all = await this.call("GET", "/app/installations?per_page=100") as { account: { login: string } | null }[];
        for (const { account } of all) {
          if (!account || account.login.toLowerCase() === owner.toLowerCase()) continue;
          id = await lookup(account.login);
          if (id !== undefined) break;
        }
      }
      id ??= await this.installation(owner);
      this.repoInstallations.set(key, { id, until: this.now() + REPO_INSTALLATION_MS });
      return id;
    } catch {
      return known?.id ?? this.installation(owner);
    }
  }

  /** The app's installation on `owner`: an organization's, else a user's. */
  private async installation(owner: string): Promise<number> {
    const key = owner.toLowerCase();
    const known = this.installations.get(key);
    if (known !== undefined) return known;
    for (const route of [`/orgs/${encodeURIComponent(owner)}/installation`, `/users/${encodeURIComponent(owner)}/installation`]) {
      const data = await this.call("GET", route, true) as { id: number } | null;
      if (data) {
        this.installations.set(key, data.id);
        return data.id;
      }
    }
    throw new Error(`GitHub App ${this.options.slug} isn't installed on ${owner}: install it there to let isobot work on its repositories`);
  }

  private async call(method: string, route: string, notFoundIsNull = false): Promise<unknown> {
    const response = await this.fetchImpl(API + route, {
      method,
      headers: {
        Authorization: `Bearer ${appJwt(this.options.appId, this.options.privateKey, this.now())}`,
        Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "isobot-runner/0.1",
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (notFoundIsNull && response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      const text = (await response.text()).slice(0, 300);
      throw new Error(`GitHub App ${this.options.slug}: ${method} ${route} returned HTTP ${response.status}: ${text}`);
    }
    return response.json();
  }
}

/**
 * Loads a GitHub App from a folder holding `app.json` ({ id, slug }) and `private-key.pem`, as the owner's
 * setup writes them (/Users/Shared/company/secrets/github-apps/<name>/, owner-only).
 */
export function loadGitHubApp(dir: string, ownerLogin: string): GitHubAppAuth {
  const info = JSON.parse(readFileSync(path.join(dir, "app.json"), "utf8")) as { id?: number | string; slug?: string };
  if (!info.id || !info.slug) throw new Error(`${dir}/app.json needs the app's id and slug`);
  const privateKey = readFileSync(path.join(dir, "private-key.pem"), "utf8");
  return new GitHubAppAuth({ appId: String(info.id), slug: info.slug, privateKey, ownerLogin });
}
