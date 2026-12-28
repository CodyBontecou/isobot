import { createHash } from "node:crypto";
import { policyFor, type ParityConfig, type ParityLimits, type RunnerConfig } from "./config.js";
import type { AgentJsonInput } from "./builder.js";
import { localDay } from "./content.js";
import type { GitHubApi } from "./github.js";
import { auditWeek } from "./siteAudit.js";
import type { Store } from "./store.js";

/**
 * The feature parity audit: once a week, each app with both an iOS and an Android codebase (a repo's `parity` block)
 * gets a read-only agent review that lists what a user can do on each platform and reports the drifts: a feature
 * one platform has and the other lacks, has only in part, or does differently (formats, defaults, limits, paywall).
 *
 * Each drift becomes one GitHub issue labelled `parity`, naming the platform to change, the reference code on the
 * platform that has it, and what to build with that platform's own equivalents. With `autoApprove` it is opened
 * isobot:ready + isobot:auto, so isobot builds, reviews, merges and ships it like any other approved work; drifts
 * that need the owner (a new store product, an account, a design call, a gap that may be deliberate) wait as
 * isobot:proposed.
 *
 * A drift closed as "not planned" is a decision: it is never filed again and the agent is told it's deliberate.
 * A drift closed as done that the next audit still finds is filed again after REFILE_AFTER_DAYS (the fix fell short).
 */

const AGENT_TIMEOUT_MS = 60 * 60_000;
/** The marker on issues the audit opens (pipeline.ts and dashboard.ts read it). */
export const PARITY_MARKER = "<!-- isobot:parity:";
const MARKER_RE = /<!-- isobot:parity:([0-9a-f]{12,}) -->/;
/** A drift closed as done but still found isn't filed again for this long, so a fix in review or in a release can land. */
const REFILE_AFTER_DAYS = 14;

const hash = (s: string, n = 16) => createHash("sha256").update(s).digest("hex").slice(0, n);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const days = (from: string, to: string) => (Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000;

export type Platform = "ios" | "android";
export type Gap = "missing" | "partial" | "different";
export type Size = "small" | "medium" | "large";
const NAME: Record<Platform, string> = { ios: "iOS", android: "Android" };
const other = (p: Platform): Platform => (p === "ios" ? "android" : "ios");

export interface Drift {
  title: string;
  /** Short kebab-case name of the feature, e.g. export-csv, widgets, reminders. Same feature and side = same drift. */
  feature: string;
  /** The platform that has to change. */
  missingOn: Platform;
  gap: Gap;
  /** What a user can do on the reference platform and can't (or does differently) on the other. */
  description: string;
  /** Files on the platform that has it: the behaviour to match. */
  reference: string[];
  /** Files on the platform to change, or where the feature belongs there. */
  target: string[];
  /** What to build, with the target platform's own equivalents of the reference's system APIs. */
  spec: string;
  size: Size;
  confidence: number;
  /** Why the owner has to decide first (a store product, an account, a design call, possibly deliberate); empty when it can just be built. */
  needsOwner: string;
}

export const PARITY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "features", "drifts"],
  properties: {
    summary: { type: "string", description: "One or two sentences: what you compared and how close the two apps are." },
    features: { type: "integer", minimum: 0, description: "How many user-facing features you inventoried across both apps." },
    drifts: {
      type: "array",
      maxItems: 12,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "feature", "missingOn", "gap", "description", "reference", "target", "spec", "size", "confidence", "needsOwner"],
        properties: {
          title: { type: "string", description: "Specific, from the user's side, e.g. 'Android can't export workouts as CSV' or 'iOS daily reminder ignores the quiet-hours setting'." },
          feature: { type: "string", description: "Short kebab-case name of the feature, stable from week to week: export-csv, home-widget, reminders, share-target, onboarding-paywall…" },
          missingOn: { type: "string", enum: ["ios", "android"], description: "The platform that must change to match the other." },
          gap: { type: "string", enum: ["missing", "partial", "different"], description: "missing: absent there. partial: there but lacking options, screens or cases. different: there but behaves differently (output format, defaults, limits, paywall, copy) in a way users notice." },
          description: { type: "string", description: "What a user can do on one platform and not the other, and how it shows." },
          reference: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10, description: "Repository-relative files (path or path:line) on the platform that has it: the behaviour to match." },
          target: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10, description: "Files on the platform to change, or where the feature belongs there (the screen, module or settings it joins)." },
          spec: { type: "string", description: "What to build, concrete enough to start: screens, settings, defaults, formats, edge cases, the target platform's equivalent APIs, and how to test it." },
          size: { type: "string", enum: ["small", "medium", "large"], description: "small: an afternoon. medium: a few days. large: a week or more." },
          confidence: { type: "number", minimum: 0, maximum: 1, description: "How sure you are the gap is real in the code as it is now, from code you read on both sides." },
          needsOwner: { type: "string", description: "Why the owner must decide before it's built (needs a new store product or price, an account, a paid service, a product or design call, or the gap may be deliberate); empty string when it can just be built." },
        },
      },
    },
  },
} as const;

export function parityRules(repo: string, cfg: ParityConfig): string {
  if (cfg.mode === "shared") return sharedParityRules(repo, cfg);
  return [
    `You audit feature parity between the iOS and Android apps of ${repo}, one of a solo developer's shipping apps. The owner wants both apps to offer the same features, each in its platform's own way.`,
    "The repository is the current directory, read-only. Read both codebases yourself.",
    `iOS app: ${cfg.ios.map(p => `\`${p}\``).join(", ")}. Android app: ${cfg.android.map(p => `\`${p}\``).join(", ")}.${cfg.shared?.length ? ` Shared code both use: ${cfg.shared.map(p => `\`${p}\``).join(", ")}.` : ""}`,
    "Method: first inventory the user-facing features of each app from its navigation, screens, settings, onboarding, paywall and entitlements, background work, notifications, widgets, shortcuts and intents, share and import targets, exports and file formats, sync and integrations, and accessibility. Then compare the two lists feature by feature, reading the code on both sides before you report a gap.",
    "Count platform equivalents as parity: HealthKit and Health Connect, App Intents/Shortcuts and app shortcuts/intents, WidgetKit and Glance/App widgets, StoreKit and Play Billing, a share extension and a share target, a custom keyboard and an IME, Live Activities and ongoing notifications, iCloud and the Android app's own sync or storage access. A gap is a difference in what the user can do, not in which API does it.",
    "Not drifts: a capability the other OS doesn't allow or has no equivalent for (say so in the summary instead), watchOS, macOS, visionOS and Wear OS targets unless the notes say otherwise, prices (the pricing train owns them), internal tooling, debug screens, tests, analytics, and wording or styling differences a user wouldn't call a different feature. Differences in output users keep (exported files, notes written to their vault, sync payloads) are drifts even when small: the same input must give the same file on both platforms.",
    "Report only gaps you can show from code you read on both sides; a feature you couldn't find is not missing until you've searched for it under other names. Don't report anything in the open issues or decided gaps you're given.",
    "One drift per feature and side; group the pieces of one feature (a screen, its setting and its export) into one drift. Order them most user-visible first: features on the main screens and things users pay for before settings and edge cases.",
    "Set needsOwner when building it needs something the code can't provide (a new store product or price, an account or API key, a paid service, a product or design decision), or when the gap looks deliberate (a comment, a doc, a changelog says so). Otherwise leave it empty: isobot will build it.",
    "At most 12 drifts. An empty list is a fine answer when the apps match.",
    ...(cfg.manifest ? [`The repository keeps a parity manifest at \`${cfg.manifest}\`: read it first, and treat its claims as leads to check, not as proof.`] : []),
    ...(cfg.notes ? [`Notes from the owner about this app: ${cfg.notes}`] : []),
  ].join("\n");
}

/** The rules for one cross-platform app (Expo/React Native): only the platform-specific code can drift. */
function sharedParityRules(repo: string, cfg: ParityConfig): string {
  return [
    `You audit feature parity between the iPhone and Android versions of ${repo}, one of a solo developer's shipping apps. It is one cross-platform app (Expo/React Native): the same JavaScript runs on both platforms, so drifts can only come from the code that differs by platform. The owner wants both platforms to offer the same features, each in its platform's own way.`,
    "The repository is the current directory, read-only. Read the code yourself.",
    `The cross-platform app: ${cfg.shared!.map(p => `\`${p}\``).join(", ")}. iOS-only native code: ${cfg.ios.map(p => `\`${p}\``).join(", ")}. Android-only native code: ${cfg.android.map(p => `\`${p}\``).join(", ")}. The ios/ and android/ project directories are generated (Continuous Native Generation) and are not the source.`,
    "Method: find everything that differs by platform, then judge what a user of each platform can and can't do because of it:",
    "- native modules: the functions each platform's implementation exposes (a function one side lacks, or returns different shapes, units, limits or errors for the same call), and the JavaScript that calls them",
    "- `Platform.OS` / `Platform.select` branches, `.ios.js` / `.android.js` files, `Platform.isPad` and version checks: a screen, setting, option, export field or flow shown or working on one platform only",
    "- config plugins and app.json/app.config per-platform settings: permissions, widgets, intents and shortcuts, share targets, background modes, deep links, notifications",
    "- purchases and entitlements per store (StoreKit and Play Billing): the same plans and unlocks on both, prices aside",
    "Count platform equivalents as parity: iOS Screen Time and Android usage stats, WidgetKit and Android app widgets, App Intents and app shortcuts, security-scoped bookmarks and the Storage Access Framework, StoreKit and Play Billing. A gap is a difference in what the user can do, not in which API does it.",
    "Not drifts: data or capabilities the other OS doesn't expose (say so in the summary instead), prices (the pricing train owns them), wording and styling, debug and sample-data code, tests, and anything outside the paths above (desktop apps, browser extensions, servers, websites). Differences in output users keep (exported files, synced records) are drifts even when small: the same records must give the same file on both platforms.",
    "Report only gaps you can show from code you read; a capability you couldn't find on one side is not missing until you've searched for it under other names. Don't report anything in the open issues or decided gaps you're given.",
    "In `reference` give the files that implement it on the platform that has it (native code or the JavaScript branch); in `target` the native folder, config plugin or JavaScript branch where the other platform's version belongs. Never point `target` at the generated ios/ or android/ directories.",
    "One drift per feature and side, most user-visible first. Set needsOwner when building it needs something the code can't provide (a new store product, an account, a paid service, a product or design decision), or when the gap looks deliberate (a comment, a doc, a changelog says so). Otherwise leave it empty: isobot will build it.",
    "At most 12 drifts. An empty list is a fine answer when the platforms match.",
    ...(cfg.manifest ? [`The repository keeps a parity manifest at \`${cfg.manifest}\`: read it first, and treat its claims as leads to check, not as proof.`] : []),
    ...(cfg.notes ? [`Notes from the owner about this app: ${cfg.notes}`] : []),
  ].join("\n");
}

export function parseDrifts(output: unknown): { summary: string; features: number; drifts: Drift[] } {
  const o = (output ?? {}) as { summary?: unknown; features?: unknown; drifts?: unknown };
  const str = (s: unknown, max: number) => String(s ?? "").trim().slice(0, max);
  const list = (v: unknown, max: number) => (Array.isArray(v) ? v : []).map(x => str(x, 300)).filter(Boolean).slice(0, max);
  const pick = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(String(v) as T) ? String(v) as T : fallback);
  const drifts = (Array.isArray(o.drifts) ? o.drifts : []).slice(0, 12).flatMap((d: Record<string, unknown>) => {
    if (d.missingOn !== "ios" && d.missingOn !== "android") return [];
    return [{
      title: str(d.title, 160),
      feature: str(d.feature, 50).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "other",
      missingOn: d.missingOn as Platform,
      gap: pick(d.gap, ["missing", "partial", "different"] as const, "missing"),
      description: str(d.description, 2000),
      reference: list(d.reference, 10),
      target: list(d.target, 10),
      spec: str(d.spec, 5000),
      size: pick(d.size, ["small", "medium", "large"] as const, "medium"),
      confidence: Math.max(0, Math.min(1, Number(d.confidence) || 0)),
      needsOwner: str(d.needsOwner, 500),
    }];
  }).filter(d => d.title && d.reference.length && d.spec);
  return { summary: str(o.summary, 600), features: Math.max(0, Math.floor(Number(o.features) || 0)), drifts };
}

/** Same repository, feature and side is the same drift, whatever the agent titles it this week. */
export function driftId(repo: string, d: Pick<Drift, "feature" | "missingOn">): string {
  return hash(`parity|${repo.toLowerCase()}|${d.feature}|${d.missingOn}`);
}

/** Rules appended to a parity issue's build task (pipeline.ts). The reviewer reads the task too. */
export const PARITY_BUILD_RULES = [
  "## Feature parity rules",
  "This issue came from isobot's weekly parity audit, whose agent can be wrong. First read the reference code and confirm the gap is real on the target platform as it is now. If the two already match, make no changes and say why.",
  "- Build it on the target platform only, in that platform's own idiom (its UI toolkit, navigation, system APIs and design language), matching the reference's behaviour: the same options, defaults, limits, edge cases and error handling. Don't change the reference platform, except to move logic into code both apps share.",
  "- Anything users keep (exported files, notes written to their vault, sync payloads, file names) must come out identical on both platforms for the same input; add a test that pins the output.",
  "- Gate it the way the reference does: a paid feature uses the target's existing entitlement code. Never add store products or change prices; if it needs a product the target's store doesn't have, stop and say so.",
  "- Add user-facing strings in the base language through the target's localization files; the i18n train translates the rest.",
  "- Add tests on the target platform (unit tests, and a UI or e2e test where the repository has them for similar screens).",
  "- When the repository keeps a parity manifest (the audit names it in the issue), update its row for this feature.",
  "- In an Expo/React Native app, never create or edit the generated ios/ and android/ directories: native code goes in the native module's ios/ or android/ folder, and project settings in a config plugin or app.json. Keep the JavaScript shared; branch on the platform only where the native APIs differ.",
  "- A large feature may land in steps: build the main user path completely first, and list what's left in the PR summary; the next audit files the rest.",
].join("\n");

/** The rules for a parity issue's task, or null for other issues. */
export function parityTask(body: string | null | undefined): string | null {
  return MARKER_RE.test(body ?? "") ? PARITY_BUILD_RULES : null;
}

export interface ParityDeps {
  config: RunnerConfig;
  store: Store;
  github: Pick<GitHubApi, "createIssue" | "openIssues" | "defaultBranch" | "issue">;
  repo(owner: string, repo: string): { sync(branch: string): Promise<string>; checkoutAt(sha: string, name: string): Promise<string>; removeWorkspace(name: string): Promise<void> };
  agent(input: AgentJsonInput): Promise<{ output: unknown }>;
  notify(text: string): Promise<unknown>;
  now?(): Date;
}

/** What one week's audit of a repository found. */
export interface ParitySnapshot {
  day: string;
  sha: string;
  summary: string;
  features: number;
  drifts: { title: string; missingOn: Platform; gap: Gap; size: Size; confidence: number; filed: string | null }[];
  filed: string[];
  /** How long the audit took, seconds. */
  seconds: number;
}

/** Where a drift filed before stands. */
interface FiledRecord { day: string; number: number }

export class ParityAudit {
  constructor(private deps: ParityDeps) {}

  private now(): Date { return this.deps.now?.() ?? new Date(); }
  get limits(): Required<Omit<ParityLimits, "repos" | "maxBuilds" | "executor">> & Pick<ParityLimits, "repos" | "maxBuilds" | "executor"> {
    return { autoApprove: false, issuesPerPass: 3, fileIssues: true, minConfidence: 0.75, weekday: 3, hours: [2, 8], ...this.deps.config.parity };
  }

  enabled(): boolean { return Boolean(this.deps.config.parity) && this.repos().length > 0; }

  /** Repositories with a `parity` block, limited to `parity.repos` when that's set. */
  repos(): string[] {
    if (!this.deps.config.parity) return [];
    const all = Object.keys(this.deps.config.repos).filter(r => policyFor(this.deps.config, r).parity);
    const only = this.deps.config.parity.repos?.map(r => r.toLowerCase());
    return only ? all.filter(r => only.includes(r.toLowerCase())) : all;
  }

  errors(): Record<string, string> {
    return Object.fromEntries(this.deps.store.cursorsWithPrefix("parity:error:").map(r => [r.key.slice("parity:error:".length), r.value]));
  }

  snapshot(repo: string): ParitySnapshot | null {
    return JSON.parse(this.deps.store.cursor(`parity:last:${repo.toLowerCase()}`) ?? "null") as ParitySnapshot | null;
  }

  /**
   * From the audit weekday on, inside its hours, audits the next repository not yet audited this week (one per call,
   * so a long review doesn't hold up the loop). A missed weekday catches up on the next day in hours. `force` audits
   * now; `only` picks the repository.
   */
  async tick(force = false, only?: string): Promise<{ repo: string | null; filed: string[] }> {
    if (!this.enabled()) return { repo: null, filed: [] };
    const now = this.now();
    const [from, to] = this.limits.hours;
    const hour = now.getHours();
    if (!force && !(from <= to ? hour >= from && hour < to : hour >= from || hour < to)) return { repo: null, filed: [] };
    const week = auditWeek(now, this.limits.weekday);
    const repo = only
      ? this.repos().find(r => r.toLowerCase() === only.toLowerCase()) ?? null
      : this.repos().find(r => force || this.deps.store.cursor(`parity:week:${r.toLowerCase()}`) !== week) ?? null;
    if (!repo) return { repo: null, filed: [] };
    this.deps.store.setCursor(`parity:week:${repo.toLowerCase()}`, week);
    const k = `parity:error:${repo.toLowerCase()}`;
    try {
      const snap = await this.audit(repo);
      this.deps.store.deleteCursor(k);
      const l = this.deps.config.labels;
      const head = `🔁 **Parity audit** of ${repo}`;
      const sides = (["android", "ios"] as const).map(p => [p, snap.drifts.filter(d => d.missingOn === p).length] as const).filter(([, n]) => n).map(([p, n]) => `${n} on ${NAME[p]}`);
      const text = snap.filed.length
        ? `${head}: ${plural(snap.drifts.length, "drift")} (${sides.join(", ")}); opened ${plural(snap.filed.length, "issue")}. Approved ones build, merge and ship; the rest wait for \`${l.ready}\`.\n${snap.filed.map(f => `• ${f}`).join("\n")}`
        : `${head}: ${snap.drifts.length ? `${plural(snap.drifts.length, "drift")} (${sides.join(", ")}), none new to file.` : "iOS and Android match."}`;
      await this.deps.notify(text).catch(() => undefined);
      return { repo, filed: snap.filed };
    } catch (error) {
      const message = (error as Error).message.slice(0, 300);
      if (this.deps.store.cursor(k) !== message) this.deps.store.event(null, "parity_audit_error", `${repo}: ${message}`);
      console.warn(`[parity] ${repo}: ${message}`);
      this.deps.store.setCursor(k, message);
      return { repo, filed: [] };
    }
  }

  async audit(repo: string): Promise<ParitySnapshot> {
    const started = Date.now();
    const { store, github } = this.deps;
    const [owner, name] = repo.split("/");
    const key = repo.toLowerCase();
    const cfg = policyFor(this.deps.config, repo).parity;
    if (!cfg) throw new Error(`${repo} has no parity configuration`);
    const today = localDay(this.now());
    const git = this.deps.repo(owner, name);
    const sha = await git.sync(await github.defaultBranch(owner, name));
    const ws = `parity__${Date.now()}`;
    const dir = await git.checkoutAt(sha, ws);
    try {
      const open = (await github.openIssues(owner, name)).filter(i => (i.body ?? "").includes(PARITY_MARKER) || i.labels.includes("parity"));
      const decided = this.decided(key);
      const prompt = [
        `Repository: ${repo} at ${sha.slice(0, 12)}. Today: ${today}.`,
        open.length ? `Open parity issues (don't report these again):\n${open.slice(0, 40).map(i => `- #${i.number} ${i.title}`).join("\n")}` : "",
        decided.length ? `Gaps the owner decided to keep (deliberate; never report them):\n${decided.map(t => `- ${t}`).join("\n")}` : "",
      ].filter(Boolean).join("\n\n");
      const { output } = await this.deps.agent({
        cwd: dir, prompt, system: parityRules(repo, cfg), schema: PARITY_SCHEMA as unknown as Record<string, unknown>,
        tools: "Read,Grep,Glob", allowedTools: ["Read", "Grep", "Glob"], timeoutMs: AGENT_TIMEOUT_MS,
      });
      const { summary, features, drifts } = parseDrifts(output);
      const filed = await this.file(owner, name, cfg, drifts, open);
      const seconds = Math.round((Date.now() - started) / 1000);
      const snap: ParitySnapshot = {
        day: today, sha, summary, features, seconds,
        drifts: drifts.map(d => ({ title: d.title, missingOn: d.missingOn, gap: d.gap, size: d.size, confidence: d.confidence, filed: filed.urls.get(d) ?? null })),
        filed: filed.lines,
      };
      store.setCursor(`parity:last:${key}`, JSON.stringify(snap));
      store.event(null, "parity_audit", `${repo}: ${features} features, ${plural(drifts.length, "drift")}, ${plural(filed.lines.length, "issue")} filed in ${seconds}s`);
      return snap;
    } finally {
      await git.removeWorkspace(ws).catch(() => undefined);
    }
  }

  /** Gaps the owner closed as not planned: deliberate, told to the agent and never filed again. */
  private decided(key: string): string[] {
    return JSON.parse(this.deps.store.cursor(`parity:decided:${key}`) ?? "[]") as string[];
  }

  private labels(d: Drift): string[] {
    const l = this.deps.config.labels;
    return this.limits.autoApprove && !d.needsOwner ? [l.ready, l.auto, "parity"] : [l.proposed, "parity"];
  }

  /**
   * Whether a drift filed before may be filed again: not while its issue is open, never when the owner closed it as
   * not planned (that's recorded as decided), and after REFILE_AFTER_DAYS when it was closed as done but is still found.
   */
  private async mayRefile(owner: string, name: string, key: string, d: Drift, record: FiledRecord, today: string): Promise<boolean> {
    if (record.number) {
      const issue = await this.deps.github.issue(owner, name, record.number).catch(() => null);
      if (!issue || issue.state === "open") return false;
      if (issue.stateReason === "not_planned" || issue.stateReason === "duplicate") {
        const line = `${NAME[d.missingOn]} ${d.feature}: ${issue.title} (#${issue.number})`;
        const decided = this.decided(key);
        if (!decided.some(x => x.startsWith(`${NAME[d.missingOn]} ${d.feature}:`))) this.deps.store.setCursor(`parity:decided:${key}`, JSON.stringify([...decided, line].slice(-60)));
        return false;
      }
    }
    return days(record.day, today) >= REFILE_AFTER_DAYS;
  }

  private async file(owner: string, name: string, cfg: ParityConfig, drifts: Drift[], open: { body: string | null }[]): Promise<{ lines: string[]; urls: Map<Drift, string> }> {
    const { store, github } = this.deps;
    const repo = `${owner}/${name}`;
    const key = repo.toLowerCase();
    const lines: string[] = [];
    const urls = new Map<Drift, string>();
    if (!this.limits.fileIssues) return { lines, urls };
    const openText = open.map(i => i.body ?? "").join("\n");
    const today = localDay(this.now());
    const l = this.deps.config.labels;
    const due: Drift[] = [];
    const seen = new Set<string>();
    for (const d of drifts) {
      if (due.length >= this.limits.issuesPerPass) break;
      if (d.confidence < this.limits.minConfidence) continue;
      const id = driftId(repo, d);
      // The agent can list one feature twice; it's one issue.
      if (seen.has(id) || openText.includes(`${PARITY_MARKER}${id}`)) continue;
      seen.add(id);
      const record = JSON.parse(store.cursor(`parity:filed:${id}`) ?? "null") as FiledRecord | null;
      if (record && !await this.mayRefile(owner, name, key, d, record, today)) continue;
      due.push(d);
    }
    for (const d of due) {
      const id = driftId(repo, d);
      const labels = this.labels(d);
      const approved = labels.includes(l.ready);
      const title = `${NAME[d.missingOn]} parity: ${d.title}`.slice(0, 120);
      const body = [
        `isobot's weekly parity audit found ${{ missing: "a feature", partial: "part of a feature", different: "behaviour" }[d.gap]} that ${NAME[other(d.missingOn)]} has and ${NAME[d.missingOn]} ${d.gap === "different" ? "does differently" : "lacks"} (${d.size}, confidence ${d.confidence.toFixed(2)}).`,
        "",
        d.description,
        "",
        `**Reference (${NAME[other(d.missingOn)]}, the behaviour to match):**`,
        ...d.reference.map(f => `- \`${f}\``),
        "",
        `**Where it goes (${NAME[d.missingOn]}):**`,
        ...d.target.map(f => `- \`${f}\``),
        "",
        "**What to build:**",
        d.spec,
        ...(cfg.manifest ? ["", `Update this feature's row in \`${cfg.manifest}\` too.`] : []),
        ...(d.needsOwner ? ["", `🙋 Waiting for the owner: ${d.needsOwner}`] : []),
        "",
        `Close this as **not planned** if the difference is deliberate: the audit won't file it again.`,
        "",
        "---",
        approved
          ? `<sub>Opened by isobot's parity audit and approved automatically (parity.autoApprove); add \`${l.stop}\` to cancel.</sub>`
          : `<sub>Opened by isobot's parity audit. Add \`${l.ready}\` to approve the build.</sub>`,
        `${PARITY_MARKER}${id} -->`,
      ].join("\n");
      const issue = await github.createIssue(owner, name, title, body, labels);
      store.setCursor(`parity:filed:${id}`, JSON.stringify({ day: today, number: issue.number } satisfies FiledRecord));
      store.event(null, "parity_issue", `${repo}: ${title} ${issue.url}`);
      urls.set(d, issue.url);
      lines.push(`${repo}: ${title}${approved ? "" : " (waiting for you)"} <${issue.url}>`);
    }
    return { lines, urls };
  }

  /** A line per repository whose last audit found drifts, and flags for audits that are overdue or failing. */
  checkIn(): { lines: string[]; flags: string[] } {
    const lines: string[] = [];
    const flags: string[] = [];
    const today = localDay(this.now());
    for (const repo of this.repos()) {
      const s = this.snapshot(repo);
      if (!s) continue;
      if (s.drifts.length) {
        const by = (p: Platform) => s.drifts.filter(d => d.missingOn === p).length;
        lines.push(`**${repo}** (${s.day.slice(5)}): ${plural(s.drifts.length, "drift")} (${by("android")} Android, ${by("ios")} iOS)${s.filed.length ? ` · ${plural(s.filed.length, "issue")} filed` : ""}`);
      }
      if (days(s.day, today) > 9) flags.push(`⚠️ ${repo} hasn't been parity-audited since ${s.day}.`);
    }
    const errors = Object.entries(this.errors());
    if (errors.length) flags.push(`⚠️ Parity audit couldn't run ${errors.map(([r, e]) => `${r} (${e.slice(0, 120)})`).join("; ")}.`);
    return { lines, flags };
  }
}
