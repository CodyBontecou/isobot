/**
 * What a build sandbox may send out. The Container has no credentials: the Worker adds them here, and only
 * where they belong.
 *
 * - Claude Code holds a placeholder token. Requests to the Anthropic API get the real one.
 * - git reads the job's own repository from GitHub with the Worker's token. Pushes are refused
 *   (git-receive-pack, whoever's token): only the runner pushes, and only the commit it reviewed.
 * - Everything else goes out over HTTPS with no credentials: npm, pip and the web pages a content
 *   builder checks its claims against. That matches a local build, which also has the internet, and
 *   the Container holds nothing to leak but the repository it was given.
 * - Plain HTTP is refused, so nothing travels unencrypted.
 */

export const ANTHROPIC_HOST = "api.anthropic.com";
export const OPENAI_HOST = "api.openai.com";

/** What Codex is started with (CODEX_API_KEY); never valid anywhere. */
export const OPENAI_PLACEHOLDER = "sk-isobot-sandbox-placeholder";

/** What Claude Code is started with; never valid anywhere. */
export const PLACEHOLDER_TOKEN = "sk-ant-oat01-isobot-sandbox-placeholder";
/** Claude Code's placeholder API key, when the Worker holds an Anthropic API key instead of a subscription token. */
export const ANTHROPIC_PLACEHOLDER = "sk-ant-api03-isobot-sandbox-placeholder";

export interface OutboundContext {
  /** `owner/name` of the job's repository: the only one git may read with the Worker's token. */
  repo: string;
  claudeToken?: string;
  githubToken?: string;
  /** For Codex builders (docs/engines.md). */
  openaiKey?: string;
  /** An Anthropic API key: used in place of `claudeToken` (the subscription) when set. */
  anthropicKey?: string;
  /**
   * Cloudflare AI Gateway for model requests made with API keys: its base URL
   * (https://gateway.ai.cloudflare.com/v1/<account>/<gateway>) and, for an authenticated gateway, its token.
   */
  gateway?: { url: string; token?: string };
}

export type OutboundDecision =
  | { action: "deny"; status: number; reason: string }
  | { action: "forward"; setHeaders: Record<string, string>; deleteHeaders: string[]; url?: string };

const forward = (setHeaders: Record<string, string> = {}, deleteHeaders: string[] = []): OutboundDecision =>
  ({ action: "forward", setHeaders, deleteHeaders });
const deny = (status: number, reason: string): OutboundDecision => ({ action: "deny", status, reason });

/** git's smart-HTTP paths under github.com/<owner>/<repo>(.git)/. */
const GIT_PATH = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;

function viaGateway(decision: OutboundDecision, ctx: OutboundContext, path: string): OutboundDecision {
  if (decision.action !== "forward" || !ctx.gateway) return decision;
  return {
    ...decision,
    url: `${ctx.gateway.url.replace(/\/$/, "")}${path}`,
    setHeaders: { ...decision.setHeaders, ...(ctx.gateway.token ? { "cf-aig-authorization": `Bearer ${ctx.gateway.token}` } : {}) },
  };
}

export function decide(url: URL, ctx: OutboundContext): OutboundDecision {
  if (url.protocol !== "https:") return deny(403, `${url.hostname} is reachable only over HTTPS`);
  const host = url.hostname.toLowerCase();
  if (host === ANTHROPIC_HOST && ctx.anthropicKey) {
    // API billing, through AI Gateway when there is one: https://api.anthropic.com/v1/messages → <gateway>/anthropic/v1/messages.
    return viaGateway(forward({ "x-api-key": ctx.anthropicKey }, ["authorization"]), ctx, `/anthropic${url.pathname}${url.search}`);
  }
  if (host === ANTHROPIC_HOST) {
    if (!ctx.claudeToken) return deny(503, "the sandbox Worker has no Claude credentials (ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN)");
    // Whatever the Container sent is replaced, so its placeholder is never forwarded.
    return forward({ authorization: `Bearer ${ctx.claudeToken}` }, ["x-api-key"]);
  }
  if (host === OPENAI_HOST) {
    if (!ctx.openaiKey) return deny(503, "the sandbox Worker has no OpenAI API key (OPENAI_API_KEY) for Codex");
    // https://api.openai.com/v1/responses → <gateway>/openai/responses
    return viaGateway(forward({ authorization: `Bearer ${ctx.openaiKey}` }), ctx, `/openai${url.pathname.replace(/^\/v1(?=\/)/, "")}${url.search}`);
  }
  if (host === "github.com") {
    const git = GIT_PATH.exec(url.pathname);
    if (git) {
      const service = git[3] === "info/refs" ? url.searchParams.get("service") : git[3];
      if (service === "git-receive-pack") return deny(403, "pushing from a build sandbox is not allowed; the runner pushes");
      if (service !== "git-upload-pack") return deny(403, "unknown git service");
      const ours = `${git[1]}/${git[2]}`.toLowerCase() === ctx.repo.toLowerCase();
      // Other repositories are fetched without credentials, so only public ones work.
      if (ours && ctx.githubToken) return forward({ authorization: `Basic ${btoa(`x-access-token:${ctx.githubToken}`)}` });
      return forward({}, ["authorization"]);
    }
  }
  // No credentials leave the Worker for any other host.
  return forward({}, ["authorization", "proxy-authorization", "cookie"]);
}
