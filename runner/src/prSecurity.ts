import type { SecurityReview, SecurityReviewFinding } from "./builder.js";

/**
 * The security pass on each change that could merge without the owner (Pipeline.build). The nightly audit
 * (security.ts) finds holes after they ship; this one looks at a change before it merges, and its open findings
 * keep the merge to the owner, like an open concern from the code review. It runs where it can matter: on changes
 * whose files or added lines reach the places holes come from (servers, webhooks, tokens, storage, shell, URLs,
 * WebViews, CI), or on every change with `review.security: "always"`.
 */

export type Severity = SecurityReviewFinding["severity"];
const RANK: Record<Severity, number> = { critical: 4, high: 3, medium: 2, low: 1 };
export const atLeast = (s: Severity, min: Severity) => RANK[s] >= RANK[min];

/** Paths whose changes always get the security pass in `auto` mode. */
const SENSITIVE_PATH = /(^|\/)(api|apis|server|servers|worker|workers|functions|routes?|handlers?|webhooks?|middleware|auth\w*|oauth|session\w*|crypto|keychain|keystore|security|cloudflare|bridge|sandbox)(\/|\.|$)|\.(sql|entitlements)$|(^|\/)(wrangler\.(toml|jsonc?)|Dockerfile|AndroidManifest\.xml|Info\.plist)$/i;

/** Added lines that touch an attack surface: requests and responses, secrets, shell, files from input, URLs, WebViews. */
const SENSITIVE_LINE = /\b(fetch|request|response|headers?|cookie|cors|Access-Control|token|secret|api[_-]?key|password|credential|bearer|signature|hmac|verify|jwt|oauth|exec|spawn|execSync|child_process|eval|Function\(|innerHTML|dangerouslySetInnerHTML|WKWebView|WebView|evaluateJavaScript|addJavascriptInterface|UserDefaults|SharedPreferences|FileManager|readFile|writeFile|path\.join|URLSession|HttpURLConnection|OkHttp|openURL|deeplink|intent-filter|exported|sql|query\(|prepare\(|redirect|webhook|upload)\b/i;

/** Whether a change needs the security pass: by its files, or by what its added lines touch. Docs-only changes never do. */
export function needsSecurityReview(mode: "auto" | "always" | "off", files: string[], patch: string): boolean {
  if (mode === "off") return false;
  const code = files.filter(f => !/\.(md|markdown|txt|png|jpe?g|gif|webp|svg|mp4|mov)$/i.test(f) && !/(^|\/)docs?\//i.test(f));
  if (!code.length) return false;
  if (mode === "always") return true;
  if (code.some(f => SENSITIVE_PATH.test(f))) return true;
  return patch.split("\n").some(line => line.startsWith("+") && !line.startsWith("+++") && SENSITIVE_LINE.test(line));
}

export function prSecurityRules(repo: string, isPublic: boolean): string {
  return [
    `You are a senior application-security reviewer looking at one change to ${repo}, one of a solo developer's shipping apps (Swift iOS/macOS apps, Kotlin Android apps, TypeScript Cloudflare workers and websites).`,
    "The repository is the current directory, read-only, as it is after the change. Read the surrounding code yourself before you judge.",
    "Report only real, exploitable problems that this change introduces or makes reachable, each tied to a concrete attacker and what they gain:",
    "- server code: missing authentication or authorization, unsigned or unverified webhooks, IDOR, injection (SQL, command, template), SSRF, path traversal, permissive CORS with credentials, secrets or user data in logs or responses, costly or credential-checking endpoints without limits",
    "- secrets or signing material added to the repository or app binary",
    "- mobile: tokens or personal data in UserDefaults/SharedPreferences/plain files instead of the Keychain/Keystore, TLS checks turned off, exported components, deep links or URL schemes that act without checks, WebView bridges reachable from untrusted pages, health or location data leaving the device in ways the app doesn't say",
    "- purchase or entitlement checks a user can bypass on a server (client-only checks in an app are expected)",
    "Don't report: problems in code the change didn't touch (the nightly audit covers those), style, missing best practices without an attack path, test fixtures, debug-only code.",
    "Severity: critical = remote compromise or a live secret anyone can use; high = an attacker reaches user data, money or accounts with modest effort; medium = needs unusual conditions or exposes little; low = defense in depth.",
    "Never write a secret's value: refer to it by file and line.",
    isPublic
      ? "The repository is public and your findings go back to the implementing agent, not onto a public page; still describe each as the change to make, not as a recipe."
      : "The repository is private.",
    "At most 6 findings, the most severe first. An empty list is the right answer when the change adds no hole.",
  ].join("\n");
}

export const PR_SECURITY_SCHEMA = {
  type: "object",
  required: ["summary", "findings"],
  properties: {
    summary: { type: "string" },
    findings: {
      type: "array",
      maxItems: 6,
      items: {
        type: "object",
        required: ["severity", "title", "files", "detail", "fix"],
        properties: {
          severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
          title: { type: "string" },
          files: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 6 },
          detail: { type: "string" },
          fix: { type: "string" },
        },
      },
    },
  },
} as const;

export function parseSecurityReview(value: unknown): SecurityReview {
  const o = (value ?? {}) as { summary?: unknown; findings?: unknown };
  const str = (s: unknown, max: number) => String(s ?? "").trim().slice(0, max);
  const sev = (s: unknown): Severity => (["critical", "high", "medium", "low"].includes(String(s)) ? String(s) : "high") as Severity;
  const findings = (Array.isArray(o.findings) ? o.findings : []).slice(0, 6).map((f: Record<string, unknown>) => ({
    severity: sev(f.severity),
    title: str(f.title, 200),
    files: (Array.isArray(f.files) ? f.files : []).map(x => str(x, 200)).filter(Boolean).slice(0, 6),
    detail: str(f.detail, 3000),
    fix: str(f.fix, 2000),
  })).filter(f => f.title);
  return { summary: str(o.summary, 800), findings };
}

/** Findings at or above `min`: they go back to the builder, and while any is open the merge is the owner's. */
export function blockingFindings(review: SecurityReview | null | undefined, min: Severity): SecurityReviewFinding[] {
  return (review?.findings ?? []).filter(f => atLeast(f.severity, min));
}

/** A finding as a builder concern. */
export function findingConcern(f: SecurityReviewFinding): string {
  return `Security (${f.severity}): ${f.title} [${f.files.join(", ")}]. ${f.detail} Fix: ${f.fix}`;
}
