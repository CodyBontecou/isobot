/** The pure side of the ChatGPT login cloud Codex runs on (codexLogin.ts holds it). */

/** The Codex CLI's OAuth client (codex-rs login), for renewing its tokens. */
export const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const TOKEN_URL = "https://auth.openai.com/oauth/token";

export interface Login {
  access_token: string;
  refresh_token: string;
  id_token: string;
  account_id: string;
  last_refresh: string;
}

export interface LoginStatus {
  signedIn: boolean;
  accountId?: string;
  plan?: string;
  expiresAt?: string;
  lastRefresh?: string;
  lastError?: string;
}

/** A JWT's claims (unverified: these are our own tokens, read for their expiry and account). */
export function claims(token: string): Record<string, unknown> {
  try {
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0))));
  } catch {
    return {};
  }
}

export function expiresAtMs(token: string): number {
  const exp = claims(token).exp;
  return typeof exp === "number" ? exp * 1000 : 0;
}

export function planOf(idToken: string): string | undefined {
  const auth = claims(idToken)["https://api.openai.com/auth"] as Record<string, unknown> | undefined;
  return typeof auth?.chatgpt_plan_type === "string" ? auth.chatgpt_plan_type : undefined;
}

/** A Codex auth.json (`codex login` on a Mac) as a Login; throws when it isn't a ChatGPT login. */
export function parseLogin(raw: unknown): Login {
  const file = raw as { auth_mode?: string; tokens?: Record<string, unknown>; last_refresh?: string } | null;
  const tokens = file?.tokens ?? {};
  for (const key of ["access_token", "refresh_token", "id_token", "account_id"]) {
    if (typeof tokens[key] !== "string" || !tokens[key]) throw new Error(`not a ChatGPT login: tokens.${key} is missing`);
  }
  return {
    access_token: tokens.access_token as string, refresh_token: tokens.refresh_token as string,
    id_token: tokens.id_token as string, account_id: tokens.account_id as string,
    last_refresh: typeof file?.last_refresh === "string" ? file.last_refresh : new Date().toISOString(),
  };
}

/**
 * What a Container gets as $CODEX_HOME/auth.json: unsigned tokens that are valid nowhere, never expiring and never
 * due for renewal (so Codex doesn't try), carrying the real account id and plan.
 */
export function placeholderAuth(accountId: string, plan = "plus"): string {
  const part = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  const auth = { "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: plan } };
  const jwt = (extra: object) => `${part({ alg: "none", typ: "JWT" })}.${part({ iss: "isobot-sandbox-placeholder", exp: 4102444800, iat: 1700000000, ...auth, ...extra })}.placeholder`;
  return JSON.stringify({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: { id_token: jwt({ email: "isobot@placeholder.invalid" }), access_token: jwt({}), refresh_token: "isobot-sandbox-placeholder", account_id: accountId },
    last_refresh: "2099-01-01T00:00:00Z",
  });
}
