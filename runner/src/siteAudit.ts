import { createHash } from "node:crypto";
import { policyFor, type RunnerConfig, type SiteAuditConfig, type SiteAuditLimits } from "./config.js";
import type { AgentJsonInput } from "./builder.js";
import { localDay } from "./content.js";
import type { GitHubApi } from "./github.js";
import type { Store } from "./store.js";

/**
 * The site consistency audit: once a week, each app repository with a `siteAudit` block gets a read-only agent
 * review that compares what its marketing site says (pricing and plans, trials, platforms, features, store
 * channels, release status) with what the app actually ships: the app source, StoreKit and store metadata in the
 * repository, and the live store listings and site.
 *
 * Each mismatch becomes one GitHub issue labelled `site-audit`. The issue names the claim, where the site makes it,
 * what's true and the evidence, so the builder can update every page and locale that repeats it. Mismatches where
 * the app side looks wrong, where it isn't clear which side is right, or that touch legal pages always wait for the
 * owner (isobot:proposed); the rest are approved straight away with `autoApprove`.
 */

const AGENT_TIMEOUT_MS = 45 * 60_000;
/** The marker on issues the audit opens (pipeline.ts reads it). */
export const SITE_AUDIT_MARKER = "<!-- isobot:site-audit:";
const MARKER_RE = /<!-- isobot:site-audit:([0-9a-f]{12,}) -->/;
/** A closed finding isn't filed again for this long, so a declined fix doesn't come back every week. */
const REFILE_AFTER_DAYS = 28;

const hash = (s: string, n = 16) => createHash("sha256").update(s).digest("hex").slice(0, n);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const days = (from: string, to: string) => (Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000;

export type WrongSide = "site" | "app" | "unclear";

export interface SiteFinding {
  title: string;
  /** Short kebab-case name of the fact, e.g. pricing-model, free-trial, platforms. Same topic = same finding. */
  topic: string;
  wrongSide: WrongSide;
  /** What the outdated side says, quoted. */
  claim: string;
  /** What is actually true. */
  truth: string;
  /** Pages or files that make the outdated claim, repository-relative. */
  pages: string[];
  /** Files, lines or URLs that show the truth. */
  evidence: string[];
  fix: string;
  confidence: number;
  /** True when a terms, privacy or other legal page is among the pages. */
  legal: boolean;
}

export const SITE_AUDIT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "findings"],
  properties: {
    summary: { type: "string", description: "One or two sentences: what you compared and the overall state." },
    findings: {
      type: "array",
      maxItems: 10,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "topic", "wrongSide", "claim", "truth", "pages", "evidence", "fix", "confidence", "legal"],
        properties: {
          title: { type: "string", description: "Specific, e.g. 'Site still describes 5 free exports and a lifetime unlock; the app sells subscriptions'." },
          topic: { type: "string", description: "Short kebab-case name of the fact: pricing-model, free-trial, prices, platforms, store-availability, feature-<name>, requirements, release-status, privacy-claims…" },
          wrongSide: { type: "string", enum: ["site", "app", "unclear"], description: "site: the site is out of date. app: the site is right and the app's own copy, metadata or docs are out of date. unclear: the sources disagree and you can't tell which is current." },
          claim: { type: "string", description: "What the outdated side says, quoted briefly." },
          truth: { type: "string", description: "What is actually true now, and as of which source." },
          pages: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 30, description: "Repository-relative files that make the outdated claim, including translations and structured data (JSON-LD), most visible first." },
          evidence: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 8, description: "Files (path:line) or URLs that show the truth." },
          fix: { type: "string", description: "The change that makes them consistent, concrete enough to build: the replacement wording, and every page, locale and test that repeats the claim." },
          confidence: { type: "number", minimum: 0, maximum: 1, description: "How sure you are that the claim is wrong now, from evidence you read." },
          legal: { type: "boolean", description: "True when a terms of service, privacy policy or other legal page is among the pages." },
        },
      },
    },
  },
} as const;

export function siteAuditRules(repo: string, site: SiteAuditConfig): string {
  return [
    `You audit whether the marketing site of ${repo}, one of a solo developer's shipping apps, says the same thing as the app it sells. The site is ${site.site}.`,
    "The repository is the current directory, read-only. Read the site's source pages and the app's own sources of truth yourself.",
    "Compare the facts a reader acts on:",
    "- pricing model and plans (free tier or allowance, trials, subscriptions, lifetime, family plans), and prices where the site states them",
    "- which platforms and stores the app is on (App Store, Google Play, F-Droid, Mac, web, extensions) and what each channel includes",
    "- features the site promises (exports, formats, integrations, automation, sync, AI), and requirements (OS versions, accounts, devices)",
    "- privacy and data-handling claims against what the code does",
    "- release status: 'coming soon', 'pending', 'beta' against what's shipped",
    "Sources of truth, strongest first: the live store listings (WebFetch the App Store and Google Play pages when the app is listed: their in-app purchase list and description are what customers see), the app source and its paywall/entitlement code, StoreKit and store metadata files in the repository, then the repository's own docs (which can be stale too). The live site, when you fetch it, shows what's deployed.",
    "Report only real mismatches you can show from evidence you read. Don't report: wording or style, SEO, a page that's merely incomplete, claims about other companies' products, internal notes and review files, test fixtures, and anything already in the open issues you're given.",
    "Group by fact: one finding per outdated claim, listing every page, translation and JSON-LD block that repeats it, so one change fixes it everywhere.",
    "Set wrongSide honestly. When the site is right and the app's own copy or metadata is stale, say app. When sources disagree and you can't tell which is current, say unclear: the owner decides.",
    "Mark legal true when a terms of service, privacy policy or other legal page is involved; those wait for the owner.",
    `At most 10 findings, the most consequential first (money and availability before features). An empty list is a fine answer when the site is consistent.`,
    ...(site.notes ? [`Notes from the owner about this site: ${site.notes}`] : []),
  ].join("\n");
}

export function parseSiteFindings(output: unknown): { summary: string; findings: SiteFinding[] } {
  const o = (output ?? {}) as { summary?: unknown; findings?: unknown };
  const str = (s: unknown, max: number) => String(s ?? "").trim().slice(0, max);
  const list = (v: unknown, max: number) => (Array.isArray(v) ? v : []).map(x => str(x, 300)).filter(Boolean).slice(0, max);
  const side = (s: unknown): WrongSide => (["site", "app", "unclear"].includes(String(s)) ? String(s) : "unclear") as WrongSide;
  const findings = (Array.isArray(o.findings) ? o.findings : []).slice(0, 10).map((f: Record<string, unknown>) => ({
    title: str(f.title, 160),
    topic: str(f.topic, 50).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "other",
    wrongSide: side(f.wrongSide),
    claim: str(f.claim, 1000),
    truth: str(f.truth, 1000),
    pages: list(f.pages, 30),
    evidence: list(f.evidence, 8),
    fix: str(f.fix, 4000),
    confidence: Math.max(0, Math.min(1, Number(f.confidence) || 0)),
    legal: f.legal === true || list(f.pages, 30).some(p => /terms|privacy|legal|eula|imprint/i.test(p)),
  })).filter(f => f.title && f.pages.length && f.evidence.length);
  return { summary: str(o.summary, 600), findings };
}

/** Same repository, topic and side is the same finding, whatever the agent titles it this week. */
export function siteFindingId(repo: string, f: Pick<SiteFinding, "topic" | "wrongSide">): string {
  return hash(`site|${repo.toLowerCase()}|${f.topic}|${f.wrongSide}`);
}

/** Rules appended to a site-audit issue's build task (pipeline.ts). The reviewer reads the task too. */
export const SITE_AUDIT_BUILD_RULES = [
  "## Site consistency fix rules",
  "This issue came from isobot's weekly site audit, whose agent can be wrong. First confirm the mismatch against the app's sources as they are now (store listing, paywall code, StoreKit/metadata). If the claim is already right, make no changes and say why.",
  "- Change every place that repeats the claim: pages, blog posts, docs, every translation, structured data (JSON-LD FAQ text must stay identical to the visible answer), llms.txt and similar agent files, and the tests that pin the old wording.",
  "- Translate changed sentences into each locale's language in the style of the surrounding text; say in the PR that translations are machine-made.",
  "- Don't touch terms of service, privacy policies or other legal pages unless the issue says the owner approved it; list any legal page that still has the old claim in the PR summary instead.",
  "- Keep prices out of the copy unless the page already states them; the stores show localized prices.",
  "- Don't change the app, its store metadata or its prices to match the site: when the app side is wrong, update its in-repo copy, docs or metadata files only, and say what the owner must change in App Store Connect or Play Console.",
].join("\n");

/** The rules for a site-audit issue's task, or null for other issues. */
export function siteAuditTask(body: string | null | undefined): string | null {
  return MARKER_RE.test(body ?? "") ? SITE_AUDIT_BUILD_RULES : null;
}

export interface SiteAuditDeps {
  config: RunnerConfig;
  store: Store;
  github: Pick<GitHubApi, "createIssue" | "openIssues" | "defaultBranch">;
  repo(owner: string, repo: string): { sync(branch: string): Promise<string>; checkoutAt(sha: string, name: string): Promise<string>; removeWorkspace(name: string): Promise<void> };
  agent(input: AgentJsonInput): Promise<{ output: unknown }>;
  notify(text: string): Promise<unknown>;
  now?(): Date;
}

/** What one week's audit of a repository found. */
export interface SiteAuditSnapshot {
  day: string;
  sha: string;
  summary: string;
  findings: { title: string; wrongSide: WrongSide; confidence: number; filed: string | null }[];
  filed: string[];
}

/** The local date (YYYY-MM-DD) of the latest `weekday` on or before `now`: the week an audit belongs to. */
export function auditWeek(now: Date, weekday: number): string {
  const d = new Date(now);
  d.setDate(d.getDate() - ((d.getDay() - weekday + 7) % 7));
  return localDay(d);
}

/** Store listing hosts the agent may fetch besides the site itself. */
const STORE_HOSTS = ["apps.apple.com", "play.google.com", "f-droid.org"];

export class SiteAudit {
  constructor(private deps: SiteAuditDeps) {}

  private now(): Date { return this.deps.now?.() ?? new Date(); }
  get limits(): Required<Omit<SiteAuditLimits, "repos">> & Pick<SiteAuditLimits, "repos"> {
    return { autoApprove: false, issuesPerPass: 5, fileIssues: true, minConfidence: 0.75, weekday: 1, hours: [2, 8], ...this.deps.config.siteAudit };
  }

  enabled(): boolean { return Boolean(this.deps.config.siteAudit) && this.repos().length > 0; }

  /** Repositories with a `siteAudit` block, limited to `siteAudit.repos` when that's set. */
  repos(): string[] {
    if (!this.deps.config.siteAudit) return [];
    const all = Object.keys(this.deps.config.repos).filter(r => policyFor(this.deps.config, r).siteAudit);
    const only = this.deps.config.siteAudit.repos?.map(r => r.toLowerCase());
    return only ? all.filter(r => only.includes(r.toLowerCase())) : all;
  }

  errors(): Record<string, string> {
    return Object.fromEntries(this.deps.store.cursorsWithPrefix("site-audit:error:").map(r => [r.key.slice("site-audit:error:".length), r.value]));
  }

  snapshot(repo: string): SiteAuditSnapshot | null {
    return JSON.parse(this.deps.store.cursor(`site-audit:last:${repo.toLowerCase()}`) ?? "null") as SiteAuditSnapshot | null;
  }

  /**
   * From the audit weekday on, inside its hours, audits the next repository not yet audited this week (one per
   * call, so a long review doesn't hold up the loop). A missed weekday catches up on the next day in hours.
   * `force` audits now; `only` picks the repository.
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
      : this.repos().find(r => force || this.deps.store.cursor(`site-audit:week:${r.toLowerCase()}`) !== week) ?? null;
    if (!repo) return { repo: null, filed: [] };
    this.deps.store.setCursor(`site-audit:week:${repo.toLowerCase()}`, week);
    const k = `site-audit:error:${repo.toLowerCase()}`;
    try {
      const snap = await this.audit(repo);
      this.deps.store.deleteCursor(k);
      const l = this.deps.config.labels;
      const head = `🌐 **Site audit** of ${repo} (${policyFor(this.deps.config, repo).siteAudit!.site})`;
      const text = snap.filed.length
        ? `${head}: opened ${plural(snap.filed.length, "issue")}. Approved ones build and merge; the rest wait for \`${l.ready}\`.\n${snap.filed.map(f => `• ${f}`).join("\n")}`
        : `${head}: ${snap.findings.length ? `${plural(snap.findings.length, "finding")}, none new to file.` : "consistent with the app."}`;
      await this.deps.notify(text).catch(() => undefined);
      return { repo, filed: snap.filed };
    } catch (error) {
      const message = (error as Error).message.slice(0, 300);
      if (this.deps.store.cursor(k) !== message) this.deps.store.event(null, "site_audit_error", `${repo}: ${message}`);
      console.warn(`[site-audit] ${repo}: ${message}`);
      this.deps.store.setCursor(k, message);
      return { repo, filed: [] };
    }
  }

  async audit(repo: string): Promise<SiteAuditSnapshot> {
    const { store, github } = this.deps;
    const [owner, name] = repo.split("/");
    const key = repo.toLowerCase();
    const site = policyFor(this.deps.config, repo).siteAudit;
    if (!site) throw new Error(`${repo} has no siteAudit configuration`);
    const today = localDay(this.now());
    const git = this.deps.repo(owner, name);
    const sha = await git.sync(await github.defaultBranch(owner, name));
    const ws = `site-audit__${Date.now()}`;
    const dir = await git.checkoutAt(sha, ws);
    try {
      const open = (await github.openIssues(owner, name)).filter(i => (i.body ?? "").includes(SITE_AUDIT_MARKER) || i.labels.includes("site-audit"));
      const known = this.known(key);
      const prompt = [
        `Repository: ${repo} at ${sha.slice(0, 12)}. Today: ${today}. Site: https://${site.site}/`,
        `The site's source: ${site.paths.map(p => `\`${p}\``).join(", ")}.`,
        site.sources?.length ? `The app's facts start here (look further as needed): ${site.sources.map(p => `\`${p}\``).join(", ")}.` : "",
        site.storeUrls?.length ? `Live store listings: ${site.storeUrls.join(", ")}` : "",
        open.length ? `Open site-audit issues (don't report these again):\n${open.slice(0, 30).map(i => `- #${i.number} ${i.title}`).join("\n")}` : "",
        known.length ? `Findings filed in earlier weeks (report one again only if it's still wrong and not in the open issues):\n${known.map(t => `- ${t}`).join("\n")}` : "",
      ].filter(Boolean).join("\n\n");
      const hosts = [site.site, ...STORE_HOSTS];
      const { output } = await this.deps.agent({
        cwd: dir, prompt, system: siteAuditRules(repo, site), schema: SITE_AUDIT_SCHEMA as unknown as Record<string, unknown>,
        tools: "Read,Grep,Glob,WebFetch", allowedTools: ["Read", "Grep", "Glob", ...hosts.map(h => `WebFetch(domain:${h})`)], timeoutMs: AGENT_TIMEOUT_MS,
      });
      const { summary, findings } = parseSiteFindings(output);
      const filed = await this.file(owner, name, findings, open);
      const snap: SiteAuditSnapshot = {
        day: today, sha, summary,
        findings: findings.map(f => ({ title: f.title, wrongSide: f.wrongSide, confidence: f.confidence, filed: filed.urls.get(f) ?? null })),
        filed: filed.lines,
      };
      store.setCursor(`site-audit:last:${key}`, JSON.stringify(snap));
      store.event(null, "site_audit", `${repo}: ${plural(findings.length, "finding")}, ${plural(filed.lines.length, "issue")} filed`);
      return snap;
    } finally {
      await git.removeWorkspace(ws).catch(() => undefined);
    }
  }

  private known(key: string): string[] {
    return JSON.parse(this.deps.store.cursor(`site-audit:known:${key}`) ?? "[]") as string[];
  }

  /** Approved straight away only when the site is the side to fix, nothing legal is touched, and autoApprove is on. */
  private labels(f: SiteFinding): string[] {
    const l = this.deps.config.labels;
    return this.limits.autoApprove && f.wrongSide === "site" && !f.legal ? [l.ready, l.auto, "site-audit"] : [l.proposed, "site-audit"];
  }

  private async file(owner: string, name: string, findings: SiteFinding[], open: { body: string | null }[]): Promise<{ lines: string[]; urls: Map<SiteFinding, string> }> {
    const { store, github } = this.deps;
    const repo = `${owner}/${name}`;
    const key = repo.toLowerCase();
    const lines: string[] = [];
    const urls = new Map<SiteFinding, string>();
    if (!this.limits.fileIssues) return { lines, urls };
    const openText = open.map(i => i.body ?? "").join("\n");
    const today = localDay(this.now());
    const l = this.deps.config.labels;
    const due = findings.filter(f => {
      if (f.confidence < this.limits.minConfidence) return false;
      const id = siteFindingId(repo, f);
      if (openText.includes(`${SITE_AUDIT_MARKER}${id}`)) return false;
      const last = store.cursor(`site-audit:filed:${id}`);
      return !last || days(last, today) >= REFILE_AFTER_DAYS;
    });
    for (const f of due.slice(0, this.limits.issuesPerPass)) {
      const id = siteFindingId(repo, f);
      const labels = this.labels(f);
      const approved = labels.includes(l.ready);
      const title = (f.wrongSide === "app" ? `App copy out of date: ${f.title}` : f.wrongSide === "unclear" ? `Site and app disagree: ${f.title}` : `Site out of date: ${f.title}`).slice(0, 120);
      const body = [
        `isobot's weekly site audit found ${{ site: "the site out of step with the app", app: "the app's own copy or metadata out of date; the site is right", unclear: "the site and the app disagreeing" }[f.wrongSide]} (confidence ${f.confidence.toFixed(2)}).`,
        "",
        `**Says:** ${f.claim}`,
        "",
        `**True:** ${f.truth}`,
        "",
        "**Where:**",
        ...f.pages.map(p => `- \`${p}\``),
        "",
        "**Evidence:**",
        ...f.evidence.map(e => `- ${/^https?:\/\//.test(e) ? e : `\`${e}\``}`),
        "",
        "**Fix:**",
        f.fix,
        ...(f.legal ? ["", "⚖️ A legal page is involved, so this waits for the owner. Say in a comment whether the legal text may change."] : []),
        ...(f.wrongSide === "unclear" ? ["", "The sources disagree; the owner should say which is current before this is built."] : []),
        "",
        "---",
        approved
          ? `<sub>Opened by isobot's site audit and approved automatically (siteAudit.autoApprove); add \`${l.stop}\` to cancel.</sub>`
          : `<sub>Opened by isobot's site audit. Add \`${l.ready}\` to approve a fix.</sub>`,
        `${SITE_AUDIT_MARKER}${id} -->`,
      ].join("\n");
      const issue = await github.createIssue(owner, name, title, body, labels);
      store.setCursor(`site-audit:filed:${id}`, today);
      store.setCursor(`site-audit:known:${key}`, JSON.stringify([...this.known(key), `${f.title} (${f.topic})`].slice(-40)));
      store.event(null, "site_audit_issue", `${repo}: ${title} ${issue.url}`);
      urls.set(f, issue.url);
      lines.push(`${repo}: ${title}${approved ? "" : " (waiting for you)"} <${issue.url}>`);
    }
    return { lines, urls };
  }

  /** A line per repository whose last audit found something, and flags for audits that are overdue or failing. */
  checkIn(): { lines: string[]; flags: string[] } {
    const lines: string[] = [];
    const flags: string[] = [];
    const today = localDay(this.now());
    for (const repo of this.repos()) {
      const s = this.snapshot(repo);
      if (!s) continue;
      if (s.findings.length) lines.push(`**${repo}** (${s.day.slice(5)}): ${plural(s.findings.length, "finding")}${s.filed.length ? ` · ${plural(s.filed.length, "issue")} filed` : ""}`);
      if (days(s.day, today) > 9) flags.push(`⚠️ ${repo}'s site hasn't been audited since ${s.day}.`);
    }
    const errors = Object.entries(this.errors());
    if (errors.length) flags.push(`⚠️ Site audit couldn't run ${errors.map(([r, e]) => `${r} (${e.slice(0, 120)})`).join("; ")}.`);
    return { lines, flags };
  }
}
