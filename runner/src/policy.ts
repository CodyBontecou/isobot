import type { RepoPolicy } from "./config.js";
import type { Review, SecurityReview } from "./builder.js";
import type { DiffStat } from "./git.js";
import { blockingFindings, type Severity } from "./prSecurity.js";

export interface CheckReport {
  configured: boolean;
  passed: boolean;
  results: { command: string; ok: boolean; output: string }[];
}

export interface GateInput {
  policy: RepoPolicy;
  diff: DiffStat;
  checks: CheckReport;
  review: Review;
  /** Labels on the issue at decision time (the owner can add the stop label at any point). */
  issueLabels: string[];
  stopLabel: string;
  /** The per-change security pass (prSecurity.ts); absent when it didn't run. Findings at `securityMinSeverity` or above block. */
  security?: SecurityReview | null;
  securityMinSeverity?: Severity;
  /** The repository's merge breaker (outcomes.ts): set while a recent bad isobot merge holds automatic merges back. */
  hold?: { until: string; reason: string } | null;
  /**
   * A final review still comes after GitHub CI (requireCi): an approval with no open concerns leaves its confidence,
   * risk and blockers to it, so a doubt CI can settle doesn't hand the PR to the owner before CI runs. A change
   * request or open concerns still count now. A blocker the final review keeps still goes to the owner (gate()).
   */
  reviewAfterCi?: boolean;
}

export interface GateDecision {
  merge: boolean;
  reasons: string[];
  /** Changed files on sensitive paths (sensitivePaths()); set only when there are some. The PR gets `labels.sensitive`. */
  sensitive?: string[];
  /** Some reason is the owner's doing (stop label, a note, an edit, a closed issue): theirs to settle, never dropped. */
  ownerHold?: boolean;
  /** Not now, but not the owner's either (tripwires.ts): the gate runs again at `until` (ISO). */
  defer?: { until: string; why: string };
  /** Where an outside-originated change came from (tripwires.ts outsideOrigin); its merge counts toward the daily cap. */
  outside?: string;
}

export const TEST_FILE = /(^|\/)(tests?|__tests__|spec|[^/]*Tests?)(\/|$)|\.(test|spec)\.[cm]?[jt]sx?$|Tests?\.swift$|Test\.kt$/;

/** Why the review alone keeps a change out of main. The builder gets another round for each of these. */
export function reviewShortfalls(review: Review, policy: Pick<RepoPolicy, "minReviewConfidence">): string[] {
  const reasons: string[] = [];
  if (review.verdict !== "approve") reasons.push("the reviewer requested changes");
  if (review.confidence < policy.minReviewConfidence) reasons.push(`reviewer confidence ${review.confidence.toFixed(2)} is below ${policy.minReviewConfidence}`);
  if (review.risk === "high") reasons.push("the reviewer rated the change high risk");
  return reasons;
}

/**
 * An approval with no open concerns: what it falls short on (confidence, risk, blockers) is a judgement the final
 * review after CI can make again. Concerns are code problems the builder had its rounds for; CI doesn't settle them.
 */
export function scoreOnly(review: Review): boolean {
  return review.verdict === "approve" && review.concerns.length === 0;
}

/** How much an approval's confidence must rise over two review rounds to be worth a third. */
export const MIN_REVIEW_GAIN = 0.03;

/**
 * Why another review round wouldn't help, or null when it might. Called only when the review asks for one.
 * `confidences` is every review's confidence for this build, oldest first, the current one last.
 */
export function reviewStopReason(review: Review, confidences: number[]): string | null {
  const blockers = review.blockers ?? [];
  if (review.concerns.length === 0 && blockers.length > 0) {
    return "every remaining concern needs you, not more code";
  }
  if (review.concerns.length === 0 && (review.rejected?.length ?? 0) > 0) {
    return "verifiers rejected every concern the reviewer raised, so the rest is yours to judge";
  }
  if (review.verdict === "approve" && confidences.length >= 3) {
    const recent = confidences.slice(-3);
    if (recent[2] - recent[0] < MIN_REVIEW_GAIN) {
      return `reviewer confidence stopped improving (${recent.map(c => c.toFixed(2)).join(" → ")})`;
    }
  }
  return null;
}

/**
 * Sensitive paths: what decides how the apps are built, signed, released and deployed, and how CI runs. A change to
 * one never merges without the owner, whoever wrote it and however well it reviewed (docs/review.md, "Sensitive
 * paths"). Protected paths are the agents' own instructions; these are the release machinery. A repository adds globs
 * with `sensitivePaths` and drops built-in ones, by their exact text here, with `sensitiveExempt`.
 */
export const SENSITIVE_PATHS = [
  // CI: workflows, composite actions, Dependabot, CODEOWNERS, the scripts workflows run.
  ".github/**",
  // Fastlane lanes, Appfile/Matchfile, and the store metadata they upload.
  "**/fastlane/**",
  // Signing: entitlements, export options, provisioning profiles, certificates, keystores and their properties files.
  "**/*.entitlements",
  "**/ExportOptions*.plist",
  "**/*.mobileprovision",
  "**/*.provisionprofile",
  "**/*.p12",
  "**/*.p8",
  "**/*.cer",
  "**/*.jks",
  "**/*.keystore",
  "**/keystore.properties",
  "**/key.properties",
  "**/signing.properties",
  // App Store Connect CLI config (export options, API key references).
  "**/.asc/**",
  // Cloudflare deploy config (wrangler.toml, wrangler.jsonc, wrangler.public.jsonc…).
  "**/wrangler*.toml",
  "**/wrangler*.json",
  "**/wrangler*.jsonc",
  // Release and deploy scripts.
  "**/scripts/**/*release*",
  "**/scripts/**/*deploy*",
  "**/scripts/**/*publish*",
  "**/scripts/**/*sign*",
];

/** How the gate names a sensitive-path change; PR pursuit (prPursuit.ts) leaves such a PR to the owner. */
export const SENSITIVE_GATE_PREFIX = "touches sensitive paths (CI, signing, release or deploy config)";

/**
 * Not a path: signing settings changed inside build files (an Xcode project, an .xcconfig, Gradle), found by
 * signingChanges(). Listed in `sensitiveExempt` to stop counting them.
 */
export const SIGNING_SETTINGS = "signing-settings";

/** Build files where signing is configured alongside everything else. */
const SIGNING_FILE = /\.(?:pbxproj|xcconfig|xcscheme|gradle|gradle\.kts|properties)$/i;
/** Xcode and Gradle signing settings: team, identity, style, profiles, entitlements file, signing configs and keystores. */
const SIGNING_SETTING = /\b(?:CODE_SIGN_\w+|OTHER_CODE_SIGN_FLAGS|DEVELOPMENT_TEAM|DevelopmentTeam|PROVISIONING_PROFILE\w*|ProvisioningStyle|signingConfigs?|storeFile|storePassword|keyAlias|keyPassword|enableV\d+Signing|v\dSigningEnabled)\b/;

/**
 * Build files whose signing settings a unified diff changes: a line naming a setting that the change adds or removes,
 * where moving an identical line doesn't count. A changed team or profile is a removed line and an added one, so it
 * counts; a version bump on a nearby line doesn't.
 */
export function signingChanges(patch: string): string[] {
  const lines = new Map<string, Map<string, number>>();
  let file = "";
  let header = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) { header = true; file = ""; continue; }
    if (header) {
      if (line.startsWith("@@")) header = false;
      else if (line.startsWith("+++ ")) file = line.slice(4).replace(/^b\//, "");
      else if (line.startsWith("--- ") && !file) file = line.slice(4).replace(/^a\//, "");
      if (file === "/dev/null") file = "";
      continue;
    }
    const sign = line[0] === "+" ? 1 : line[0] === "-" ? -1 : 0;
    if (!sign || !file || !SIGNING_FILE.test(file) || !SIGNING_SETTING.test(line.slice(1))) continue;
    const counts = lines.get(file) ?? new Map<string, number>();
    const text = line.slice(1).trim();
    counts.set(text, (counts.get(text) ?? 0) + sign);
    lines.set(file, counts);
  }
  return [...lines].filter(([, counts]) => [...counts.values()].some(n => n !== 0)).map(([path]) => path);
}

/** The sensitive globs for a repository: the built-in ones it doesn't exempt, and its own. */
export function sensitiveGlobs(policy: Pick<RepoPolicy, "sensitivePaths" | "sensitiveExempt">): string[] {
  const exempt = new Set(policy.sensitiveExempt ?? []);
  return [...SENSITIVE_PATHS.filter(glob => !exempt.has(glob)), ...(policy.sensitivePaths ?? [])];
}

/** Changed files on sensitive paths, or with signing settings changed (unless the repository exempts those). */
export function sensitiveFiles(policy: Pick<RepoPolicy, "sensitivePaths" | "sensitiveExempt">, diff: Pick<DiffStat, "files" | "signing">): string[] {
  const globs = sensitiveGlobs(policy);
  const files = diff.files.filter(file => globs.some(glob => matchesGlob(file.path, glob))).map(file => file.path);
  if (!(policy.sensitiveExempt ?? []).includes(SIGNING_SETTINGS)) {
    for (const path of diff.signing ?? []) if (!files.includes(path)) files.push(path);
  }
  return files;
}

/**
 * Changed files the policy keeps out of an automatic merge: protected ones, sensitive ones (not also protected), and
 * ones outside `allowedPaths`.
 */
export function strayPaths(
  policy: Pick<RepoPolicy, "protectedPaths" | "allowedPaths" | "sensitivePaths" | "sensitiveExempt">,
  diff: Pick<DiffStat, "files" | "signing">,
): { protected: string[]; sensitive: string[]; outside: string[] } {
  const allowed = policy.allowedPaths;
  const isProtected = diff.files.filter(file => policy.protectedPaths.some(glob => matchesGlob(file.path, glob))).map(file => file.path);
  return {
    protected: isProtected,
    sensitive: sensitiveFiles(policy, diff).filter(file => !isProtected.includes(file)),
    outside: allowed ? diff.files.filter(file => !allowed.some(glob => matchesGlob(file.path, glob))).map(file => file.path) : [],
  };
}

/**
 * Deterministic merge gate. The model's opinion is one input; everything else is
 * checked here so a confident but wrong agent can't talk its way into main.
 */
export function evaluateGate(input: GateInput): GateDecision {
  const reasons: string[] = [];
  const { policy, diff, checks, review } = input;
  if (policy.autonomy !== "merge") reasons.push(`repository autonomy is "${policy.autonomy}" (human merges)`);
  if (input.issueLabels.some(label => label.toLowerCase() === input.stopLabel.toLowerCase())) reasons.push("the issue has the stop label");
  if (!checks.configured) reasons.push("no runner checks are configured for this repository");
  else if (!checks.passed) reasons.push("runner checks failed");
  if (!(input.reviewAfterCi && scoreOnly(review))) reasons.push(...reviewShortfalls(review, policy));
  if (diff.files.length === 0) reasons.push("the change is empty");
  const stray = strayPaths(policy, diff);
  if (stray.protected.length) reasons.push(`touches protected paths: ${stray.protected.slice(0, 8).join(", ")}`);
  if (stray.sensitive.length) reasons.push(`${SENSITIVE_GATE_PREFIX}: ${stray.sensitive.slice(0, 8).join(", ")}`);
  if (stray.outside.length) reasons.push(`changes files outside the allowed paths: ${stray.outside.slice(0, 8).join(", ")}`);
  // Deleting test lines is how an agent "fixes" a failing test; additions are fine.
  const weakenedTests = diff.files.filter(file => TEST_FILE.test(file.path) && file.removed > file.added).map(file => file.path);
  if (weakenedTests.length) reasons.push(`removes more test lines than it adds: ${weakenedTests.slice(0, 5).join(", ")}`);
  // A same-size edit can still switch tests off; any new skip/ignore/focus marker leaves the merge to a human.
  const skips = diff.skipMarkers ?? [];
  if (skips.length) reasons.push(`disables or narrows tests: ${skips.slice(0, 5).map(s => `${s.marker} in ${s.path}`).join(", ")}`);
  const open = blockingFindings(input.security, input.securityMinSeverity ?? "high");
  if (open.length) reasons.push(`the security pass has open findings: ${open.slice(0, 3).map(f => `${f.title} (${f.severity})`).join("; ")}`);
  if (input.hold) reasons.push(`automatic merges in this repository are paused until ${input.hold.until.slice(0, 10)}: ${input.hold.reason}`);
  return { merge: reasons.length === 0, reasons, ...(stray.sensitive.length ? { sensitive: stray.sensitive } : {}) };
}

/**
 * Ways to switch a test off (or, with "only"/"fit", to run just some) across the stacks isobot builds.
 * Matched on any file, not just test files, because xcodebuild flags and test-runner arguments live
 * in scripts and Makefiles. False positives only mean a human merges.
 */
const JS_FILE = /\.[cm]?[jt]sx?$/i;
const SKIP_PATTERNS: [string, RegExp, RegExp?][] = [
  ["skip/only/todo", /\b(?:it|test|describe|context|suite|bench)\s*\.\s*(?:skip|only|todo|skipIf|runIf)\b/],
  // JavaScript-only spellings: `fit(` or `skip: true` mean something else in Swift or Kotlin.
  ["xit/fit", /(?<![\w.])[xf](?:it|describe|test|context)\s*\(/, JS_FILE],
  ["skip option", /\b(?:skip|todo)\s*:\s*(?:true|["'`])/, JS_FILE],
  ["XCTSkip", /\bXCTSkip(?:If|Unless)?\b/],
  // Swift Testing traits only; SwiftUI's `.disabled(isLoading)` modifier is everywhere.
  [".disabled", /@(?:Test|Suite)\s*\(.*\.(?:disabled|enabled\s*\(\s*if)\b/],
  ["-skip-testing", /-skip-testing\b|-skip-test-configuration\b|-only-testing\b/],
  ["@Ignore/@Disabled", /@(?:Ignore|Disabled|DisabledIf\w*)\b/],
  ["Python skip", /\b(?:unittest\.skip\w*|pytest\.mark\.(?:skip\w*|xfail)|pytest\.skip|skipTest)\b/],
  ["#[ignore]", /#\s*\[\s*ignore\b/],
  ["t.Skip", /\bt\.Skip(?:Now|f)?\s*\(/],
  ["test filter", /--(?:testPathIgnorePatterns|exclude-task)\b|\s-x\s+test\b|\bcargo\s+test\b.*\s--skip\b/],
];

/** Prose mentions `-skip-testing` and friends without running anything. */
const DOC_FILE = /\.(?:md|markdown|txt|rst|adoc|html?)$|(?:^|\/)docs?\//i;

/**
 * Markers a unified diff adds on net, per file: occurrences on "+" lines minus those on "-" lines,
 * so moving an existing skip around doesn't count, but adding one does. Only files that already
 * existed count: a skip in a brand-new file switches off nothing that ran before.
 */
export function skipMarkers(patch: string): { path: string; marker: string }[] {
  const counts = new Map<string, number>();
  let file = "";
  let header = false;
  let created = false;
  for (const line of patch.split("\n")) {
    // File headers sit between "diff --git" and the first hunk; inside hunks "---"/"+++" are content.
    if (line.startsWith("diff --git ")) { header = true; file = ""; created = false; continue; }
    if (header) {
      if (line.startsWith("@@")) header = false;
      else if (line.startsWith("new file mode") || line === "--- /dev/null") created = true;
      else if (line.startsWith("+++ ")) file = line.slice(4).replace(/^b\//, "");
      else if (line.startsWith("--- ") && !file) file = line.slice(4).replace(/^a\//, "");
      if (file === "/dev/null") file = "";
      continue;
    }
    const sign = line[0] === "+" ? 1 : line[0] === "-" ? -1 : 0;
    if (!sign || !file || created || DOC_FILE.test(file)) continue;
    for (const [name, pattern, only] of SKIP_PATTERNS) {
      if ((only && !only.test(file)) || !pattern.test(line.slice(1))) continue;
      const key = `${file}\0${name}`;
      counts.set(key, (counts.get(key) ?? 0) + sign);
    }
  }
  return [...counts].filter(([, n]) => n > 0).map(([key]) => { const [path, marker] = key.split("\0"); return { path, marker }; });
}

/** Minimal glob: `**` spans directories, `*` stays within one, `?` is one character. Case-insensitive. */
/** Paths under _granted/ (the owner's shared copies, sandbox/relay/mcp.mjs), at any depth. */
export function grantedPaths(files: string[]): string[] {
  return files.filter(f => f === "_granted" || f.startsWith("_granted/") || f.includes("/_granted/"));
}

export function matchesGlob(file: string, glob: string): boolean {
  let pattern = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === "*" && glob[i + 1] === "*") {
      pattern += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += glob[i + 2] === "/" ? 2 : 1;
    } else if (char === "*") pattern += "[^/]*";
    else if (char === "?") pattern += "[^/]";
    else pattern += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${pattern}$`, "i").test(file);
}
