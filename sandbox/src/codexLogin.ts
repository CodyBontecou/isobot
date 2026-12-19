import { DurableObject } from "cloudflare:workers";
import { CODEX_CLIENT_ID, expiresAtMs, type Login, type LoginStatus, parseLogin, placeholderAuth, planOf, TOKEN_URL } from "./codexAuth.js";

export type { LoginStatus };

/**
 * The ChatGPT login cloud Codex builds run on (docs/engines.md, "Codex in the cloud").
 *
 * OpenAI lets a ChatGPT plan drive Codex in trusted private automation, as long as one login isn't shared by
 * machines or concurrent jobs: its refresh token changes every time it's used, so two holders sign each other out.
 * So the login has exactly one holder, this Durable Object. It renews the tokens itself, and the Worker adds the
 * current access token to a Container's requests to chatgpt.com. The Containers only get a placeholder (tokens
 * valid nowhere, with the real account id, which Codex checks against the account list).
 */

/** Renew an access token this close to its expiry. */
const RENEW_BEFORE_MS = 10 * 60_000;
/** Renew at least this often, so the refresh token is never left unused long enough to lapse. */
const RENEW_EVERY_MS = 5 * 24 * 60 * 60_000;
const CHECK_MS = 12 * 60 * 60_000;

export class CodexLogin extends DurableObject {
  private renewing: Promise<Login> | null = null;

  private login(): Login | undefined {
    return this.ctx.storage.kv.get<Login>("login");
  }

  async store(raw: unknown): Promise<LoginStatus> {
    const login = parseLogin(raw);
    this.ctx.storage.kv.put("login", login);
    this.ctx.storage.kv.delete("lastError");
    await this.ctx.storage.setAlarm(Date.now() + CHECK_MS);
    return this.status();
  }

  status(): LoginStatus {
    const login = this.login();
    const lastError = this.ctx.storage.kv.get<string>("lastError");
    if (!login) return { signedIn: false, ...(lastError ? { lastError } : {}) };
    return {
      signedIn: true, accountId: login.account_id, plan: planOf(login.id_token),
      expiresAt: new Date(expiresAtMs(login.access_token)).toISOString(), lastRefresh: login.last_refresh,
      ...(lastError ? { lastError } : {}),
    };
  }

  /** The placeholder auth.json for a Container, or null without a login. */
  placeholder(): string | null {
    const login = this.login();
    return login ? placeholderAuth(login.account_id, planOf(login.id_token)) : null;
  }

  /** A current access token, renewed first when it's about to expire. */
  async token(): Promise<{ accessToken: string; accountId: string } | null> {
    let login = this.login();
    if (!login) return null;
    if (expiresAtMs(login.access_token) - Date.now() < RENEW_BEFORE_MS) login = await this.renew();
    return { accessToken: login.access_token, accountId: login.account_id };
  }

  /** Renews the tokens. One at a time: a second caller waits for the renewal already under way. */
  renew(): Promise<Login> {
    this.renewing ??= this.renewNow().finally(() => { this.renewing = null; });
    return this.renewing;
  }

  async forget(): Promise<void> {
    this.ctx.storage.kv.delete("login");
    this.ctx.storage.kv.delete("lastError");
    await this.ctx.storage.deleteAlarm();
  }

  async alarm(): Promise<void> {
    const login = this.login();
    if (!login) return;
    if (Date.now() - Date.parse(login.last_refresh) > RENEW_EVERY_MS) await this.renew().catch(() => undefined);
    await this.ctx.storage.setAlarm(Date.now() + CHECK_MS);
  }

  private async renewNow(): Promise<Login> {
    const login = this.login();
    if (!login) throw new Error("no ChatGPT login is stored");
    const response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: CODEX_CLIENT_ID, grant_type: "refresh_token", refresh_token: login.refresh_token, scope: "openid profile email" }),
    });
    const body = await response.json().catch(() => ({})) as { access_token?: string; refresh_token?: string; id_token?: string; error?: unknown; error_description?: string };
    if (!response.ok || !body.access_token) {
      const reason = `renewing the ChatGPT login failed (${response.status}): ${body.error_description ?? JSON.stringify(body.error ?? body).slice(0, 200)}`;
      this.ctx.storage.kv.put("lastError", reason);
      throw new Error(reason);
    }
    const renewed: Login = {
      ...login,
      access_token: body.access_token,
      refresh_token: body.refresh_token ?? login.refresh_token,
      id_token: body.id_token ?? login.id_token,
      last_refresh: new Date().toISOString(),
    };
    this.ctx.storage.kv.put("login", renewed);
    this.ctx.storage.kv.delete("lastError");
    return renewed;
  }
}
