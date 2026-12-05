/**
 * How bad a queued job's issue is, for the queue view: critical, high, medium or low. Where isobot already wrote it
 * down, that's the answer (ruleSeverity): the security audit's rating, a dependency issue's worst advisory, a crash's
 * reach, the hotfix label. Content posts are low. Anything else is rated once, by the decision model when it is
 * confident (decisions.ts, with OPENROUTER_API_KEY), else by a small Claude call (builder.ts rateSeverity), and kept
 * with the origin (origin.ts OriginCache).
 */
export type Severity = "critical" | "high" | "medium" | "low";
export const SEVERITIES: Severity[] = ["critical", "high", "medium", "low"];
const RANK: Record<Severity, number> = { critical: 4, high: 3, medium: 2, low: 1 };

/** A crash reaching at least this many users is critical; any other crash is high. */
export const CRASH_CRITICAL_USERS = 100;

export function isSeverity(value: unknown): value is Severity {
  return typeof value === "string" && (SEVERITIES as string[]).includes(value);
}

export function ruleSeverity(issue: { title: string; body: string | null; labels: string[] }, origin: string, hotfixLabel = "isobot:hotfix"): Severity | null {
  const body = issue.body ?? "";
  const labels = issue.labels.map(l => l.toLowerCase());
  if (labels.includes(hotfixLabel.toLowerCase())) return "critical";
  // The security audit's own finding: "found a **high** issue around …".
  const finding = /found a \*\*(critical|high|medium|low)\*\* issue/.exec(body)?.[1];
  if (finding) return finding as Severity;
  // A dependency issue lists each advisory as "[GHSA-…](https://osv.dev/…) (high)": its worst one.
  const advisories = [...body.matchAll(/\]\(https:\/\/osv\.dev\/[^)]*\) \((critical|high|medium|low)\)/g)].map(m => m[1] as Severity);
  if (advisories.length) return advisories.sort((a, b) => RANK[b] - RANK[a])[0];
  if (origin === "crash") {
    const users = Number(/from about ([\d,]+) users?/.exec(body)?.[1]?.replaceAll(",", "") ?? 0);
    return users >= CRASH_CRITICAL_USERS ? "critical" : "high";
  }
  if (origin === "content" || origin === "i18n") return "low";
  return null;
}

const PRIORITY: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/** The rank a severity sorts by: critical 0 … low 3, not rated yet 4. */
export function priorityOf(severity: Severity | null): number {
  return severity ? PRIORITY[severity] ?? 4 : 4;
}
