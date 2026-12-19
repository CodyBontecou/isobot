import { createHash } from "node:crypto";
import { policyFor, type ExperimentsConfig, type ExperimentsLimits, type RunnerConfig } from "./config.js";
import type { AgentJsonInput } from "./builder.js";
import { localDay } from "./content.js";
import type { GitHubApi } from "./github.js";
import type { Store } from "./store.js";

/**
 * The experiments duty (docs/experiments.md): isobot runs a web app's A/B tests on its own, the way the pricing
 * train runs prices. Owner decision 2026-12-09, for ugc.community first.
 *
 * Every `everyHours` it reads the app's experiment report (a JSON endpoint behind a bearer token) and:
 * - posts one line a day with the primary metric per arm and what the app's rule says;
 * - when the rule says `stop-keep-control` or `ship-variant`, files one issue that tells the builder to do exactly
 *   that (approved straight away with `autoApprove`), so it builds, merges and deploys like any fix;
 * - once the experiment has ended and nothing is open, asks a read-only agent to design the next one inside the
 *   bounds the app's own experiments doc sets, checks the design against `pages` and the report's metrics itself,
 *   and files it as an issue to build.
 *
 * The decision rule lives in the app (its report's `recommendation`), not here: isobot acts on it and never judges
 * the numbers itself.
 */

const AGENT_TIMEOUT_MS = 30 * 60_000;
/** The marker on issues this duty opens (pipeline.ts and origin.ts read it). */
export const EXPERIMENT_MARKER = "<!-- isobot:experiment:";
const MARKER_RE = /<!-- isobot:experiment:(decision|design):([0-9a-z-]+) -->/;

const hash = (s: string, n = 12) => createHash("sha256").update(s).digest("hex").slice(0, n);
const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
const days = (from: string, to: string) => (Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000;

export type Action = "continue" | "stop-keep-control" | "ship-variant" | "none";

/** The part of the app's report (ugc.community `lib/experiments/report.ts`) this duty reads. */
export interface ExperimentReport {
  key: string;
  title: string;
  status: "running" | "paused" | "ended" | string;
  startedAt: string;
  plannedEnd: string;
  exposurePath: string;
  labels: { control: string; variant: string };
  arms: { control: { sessions: number }; variant: { sessions: number } };
  metrics: { key: string; label: string; primary: boolean; verdict: string; control: { count: number; rate: number }; variant: { count: number; rate: number }; probabilityVariantBetter: number | null }[];
  recommendation: { action: Action; reason: string };
}

/** Throws unless `value` has the fields the duty acts on. */
export function parseReport(value: unknown): ExperimentReport {
  const r = value as Partial<ExperimentReport> | null;
  const actions: Action[] = ["continue", "stop-keep-control", "ship-variant", "none"];
  if (!r || typeof r.key !== "string" || !/^[a-z0-9-]{3,60}$/.test(r.key)) throw new Error("report has no valid key");
  if (typeof r.status !== "string" || !r.recommendation || !actions.includes(r.recommendation.action)) throw new Error("report has no status or recommendation");
  if (!Array.isArray(r.metrics) || !r.arms?.control || !r.arms?.variant) throw new Error("report has no arms or metrics");
  return r as ExperimentReport;
}

/** One line: primary metric per arm, sessions, and what the rule says. */
export function summaryLine(r: ExperimentReport): string {
  const p = r.metrics.find(m => m.primary);
  const arms = p
    ? `${p.label}: control ${pct(p.control.rate)} (${p.control.count}/${r.arms.control.sessions}) · variant ${pct(p.variant.rate)} (${p.variant.count}/${r.arms.variant.sessions})${p.probabilityVariantBetter === null ? "" : ` · ${pct(p.probabilityVariantBetter)} variant better`}`
    : `sessions: control ${r.arms.control.sessions} · variant ${r.arms.variant.sessions}`;
  return `**${r.key}** (${r.status}, until ${r.plannedEnd.slice(0, 10)}): ${arms}. Rule: \`${r.recommendation.action}\`.`;
}

export interface ExperimentDesign {
  key: string;
  title: string;
  hypothesis: string;
  change: string;
  exposurePath: string;
  primaryMetric: string;
  files: string[];
  why: string;
}

export const DESIGN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "experiment"],
  properties: {
    summary: { type: "string", description: "One or two sentences: what you looked at and why this experiment (or none)." },
    experiment: {
      anyOf: [{ type: "null" }, {
        type: "object",
        additionalProperties: false,
        required: ["key", "title", "hypothesis", "change", "exposurePath", "primaryMetric", "files", "why"],
        properties: {
          key: { type: "string", description: "kebab-case, ends with -YYYY-MM, e.g. jobs-pay-sort-2026-12. Never reuse an earlier key." },
          title: { type: "string", description: "Short: 'Homepage hero: subhead or live stat line'." },
          hypothesis: { type: "string", description: "What the variant changes for visitors and why it should move the primary metric." },
          change: { type: "string", description: "Exactly what the variant shows instead of control, concrete enough to build: copy, which element, where, from which data." },
          exposurePath: { type: "string", description: "The one page path the variant changes, as analytics stores it, e.g. / or /jobs." },
          primaryMetric: { type: "string", description: "The report metric key that decides it, one the change could plausibly move." },
          files: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10, description: "Repository files the build will change." },
          why: { type: "string", description: "Why this over other ideas: past results, the page's traffic and what visitors do there." },
        },
      }],
    },
  },
} as const;

export function designRules(repo: string, c: ExperimentsConfig): string {
  return [
    `You design the next A/B experiment for ${repo}, a solo developer's live web app. isobot runs its experiments on its own, one at a time, and the owner has approved that within the bounds in \`${c.doc ?? "docs/experiments.md"}\`.`,
    `Read \`${c.doc ?? "docs/experiments.md"}\` first and follow its "isobot runs experiments" bounds exactly: what may change, what never may, and what each experiment needs. The repository is the current directory, read-only.`,
    `Pages you may experiment on (exposurePath): ${c.pages.map(p => `\`${p}\``).join(", ")}.`,
    "Propose one change with a clear hypothesis that could move a real outcome (opening jobs, applying, posting), not decoration. Prefer what earlier results suggest; don't repeat an earlier experiment or reverse a shipped winner without a new reason.",
    "Traffic is small, so only a large effect shows in two weeks: choose changes bold enough to matter, on the busiest pages.",
    "Every number or claim the variant shows must come from live data or be true today. Never touch prices or anything paid, privacy, consent or analytics, sign-in, emails, form fields or validation, admin pages or migrations.",
    "Return experiment: null when no change inside the bounds is worth testing now.",
    ...(c.notes ? [`Notes from the owner: ${c.notes}`] : []),
  ].join("\n");
}

/** Normalizes the agent's design and checks it against the runner's own guards. Returns the reason it's refused. */
export function checkDesign(output: unknown, c: ExperimentsConfig, metrics: string[], usedKeys: string[]): { design: ExperimentDesign | null; summary: string; refused?: string } {
  const o = (output ?? {}) as { summary?: unknown; experiment?: Record<string, unknown> | null };
  const str = (s: unknown, max: number) => String(s ?? "").trim().slice(0, max);
  const summary = str(o.summary, 600);
  if (!o.experiment) return { design: null, summary };
  const e = o.experiment;
  const design: ExperimentDesign = {
    key: str(e.key, 60).toLowerCase(), title: str(e.title, 120), hypothesis: str(e.hypothesis, 1500), change: str(e.change, 4000),
    exposurePath: str(e.exposurePath, 100), primaryMetric: str(e.primaryMetric, 40),
    files: (Array.isArray(e.files) ? e.files : []).map(f => str(f, 200)).filter(Boolean).slice(0, 10), why: str(e.why, 1500),
  };
  const refuse = (why: string) => ({ design: null, summary, refused: why });
  if (!/^[a-z0-9]+(-[a-z0-9]+)*-\d{4}-\d{2}$/.test(design.key)) return refuse(`key "${design.key}" isn't kebab-case ending in -YYYY-MM`);
  if (usedKeys.includes(design.key)) return refuse(`key "${design.key}" was used before`);
  if (!c.pages.includes(design.exposurePath)) return refuse(`page ${design.exposurePath} isn't in experiments.pages`);
  if (!metrics.includes(design.primaryMetric)) return refuse(`metric ${design.primaryMetric} isn't one the report measures (${metrics.join(", ")})`);
  if (!design.title || !design.hypothesis || !design.change || !design.files.length) return refuse("the design is missing its title, hypothesis, change or files");
  const forbidden = (c.forbiddenPaths ?? []).find(glob => design.files.some(f => f === glob || (glob.endsWith("/") && f.startsWith(glob))));
  if (forbidden) return refuse(`it would change ${forbidden}, which experiments never touch`);
  return { design, summary };
}

/** Rules appended to an experiment issue's build task (pipeline.ts). The reviewer reads the task too. */
export const EXPERIMENT_BUILD_RULES = [
  "## Experiment rules",
  "This issue came from isobot's experiments duty. Read the repository's experiments doc (docs/experiments.md) first and follow it: its \"isobot runs experiments\" section and \"Pausing, ending, shipping\".",
  "- A decision (stop or ship): do exactly the action named, nothing else. Set the experiment's status to \"ended\", remove the losing arm's markup and the data-exp-show attributes, keep the tests passing, and add the result with its numbers to the doc's \"Past experiments\".",
  "- A new experiment: build exactly the change described as the variant, with control left as it is, both arms in the HTML and marked with data-exp-show. Use the key, exposurePath and primaryMetric given; startedAt is today, plannedEnd 14 days later, status \"running\", labels short. Add tests for any new logic and the experiment to \"Past experiments\" as running.",
  "- Stay inside the doc's bounds. If the change would need anything they forbid (prices, privacy, consent, analytics, sign-in, emails, form fields, admin, migrations) or a claim that isn't true from live data, make no changes and say why.",
].join("\n");

/** The rules for an experiment issue's task, or null for other issues. */
export function experimentTask(body: string | null | undefined): string | null {
  return MARKER_RE.test(body ?? "") ? EXPERIMENT_BUILD_RULES : null;
}

export interface ExperimentsDeps {
  config: RunnerConfig;
  store: Store;
  github: Pick<GitHubApi, "createIssue" | "openIssues" | "defaultBranch">;
  repo(owner: string, repo: string): { sync(branch: string): Promise<string>; checkoutAt(sha: string, name: string): Promise<string>; removeWorkspace(name: string): Promise<void> };
  agent(input: AgentJsonInput): Promise<{ output: unknown }>;
  notify(text: string): Promise<unknown>;
  /** Fetches the report with the token; a test passes its own. */
  fetchReport(url: string, token: string): Promise<unknown>;
  env(name: string): string | undefined;
  now?(): Date;
}

export interface ExperimentsSnapshot {
  at: string;
  key: string;
  status: string;
  action: Action;
  line: string;
  /** Issues opened this look. */
  filed: string[];
}

export async function fetchReportJson(url: string, token: string): Promise<unknown> {
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": "isobot-experiments" }, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}

export class Experiments {
  constructor(private deps: ExperimentsDeps) {}

  private now(): Date { return this.deps.now?.() ?? new Date(); }
  get limits(): Required<Omit<ExperimentsLimits, "repos">> & Pick<ExperimentsLimits, "repos"> {
    return { everyHours: 6, autoApprove: false, design: true, designCooldownDays: 1, ...this.deps.config.experiments };
  }

  enabled(): boolean { return Boolean(this.deps.config.experiments) && this.repos().length > 0; }

  repos(): string[] {
    if (!this.deps.config.experiments) return [];
    const all = Object.keys(this.deps.config.repos).filter(r => policyFor(this.deps.config, r).experiments);
    const only = this.deps.config.experiments.repos?.map(r => r.toLowerCase());
    return only ? all.filter(r => only.includes(r.toLowerCase())) : all;
  }

  snapshot(repo: string): ExperimentsSnapshot | null {
    return JSON.parse(this.deps.store.cursor(`experiments:last:${repo.toLowerCase()}`) ?? "null") as ExperimentsSnapshot | null;
  }

  private history(key: string): string[] {
    return JSON.parse(this.deps.store.cursor(`experiments:history:${key}`) ?? "[]") as string[];
  }

  /** Looks at the next repository due (one per call); `force` looks now, `only` picks the repository. */
  async tick(force = false, only?: string): Promise<{ repo: string | null; snapshot: ExperimentsSnapshot | null }> {
    if (!this.enabled()) return { repo: null, snapshot: null };
    const now = this.now();
    const due = (r: string) => {
      const last = this.snapshot(r)?.at;
      return force || !last || now.getTime() - Date.parse(last) >= this.limits.everyHours * 3_600_000;
    };
    const repo = only ? this.repos().find(r => r.toLowerCase() === only.toLowerCase()) ?? null : this.repos().find(due) ?? null;
    if (!repo) return { repo: null, snapshot: null };
    const k = `experiments:error:${repo.toLowerCase()}`;
    try {
      const snapshot = await this.look(repo);
      this.deps.store.deleteCursor(k);
      return { repo, snapshot };
    } catch (error) {
      const message = (error as Error).message.slice(0, 300);
      if (this.deps.store.cursor(k) !== message) {
        this.deps.store.event(null, "experiments_error", `${repo}: ${message}`);
        await this.deps.notify(`⚠️ 🧪 Experiments for ${repo} couldn't run: ${message}`).catch(() => undefined);
      }
      this.deps.store.setCursor(k, message);
      // Counts as a look, so a broken endpoint is retried next period, not every loop.
      this.deps.store.setCursor(`experiments:last:${repo.toLowerCase()}`, JSON.stringify({ ...(this.snapshot(repo) ?? { key: "", status: "", action: "none", line: "", filed: [] }), at: now.toISOString() }));
      return { repo, snapshot: null };
    }
  }

  async look(repo: string): Promise<ExperimentsSnapshot> {
    const { store, github } = this.deps;
    const c = policyFor(this.deps.config, repo).experiments;
    if (!c) throw new Error(`${repo} has no experiments configuration`);
    const token = this.deps.env(c.tokenEnv);
    if (!token) throw new Error(`${c.tokenEnv} isn't set on this runner`);
    const report = parseReport(await this.deps.fetchReport(c.reportUrl, token));
    const [owner, name] = repo.split("/");
    const key = repo.toLowerCase();
    const now = this.now();
    const today = localDay(now);
    const line = summaryLine(report);
    const filed: string[] = [];
    const open = (await github.openIssues(owner, name)).filter(i => (i.body ?? "").includes(EXPERIMENT_MARKER));
    const action = report.recommendation.action;

    if (action === "stop-keep-control" || action === "ship-variant") {
      const id = `${report.key}-${action}`;
      if (!store.cursor(`experiments:acted:${key}:${id}`) && !open.some(i => (i.body ?? "").includes(`decision:${id} -->`))) {
        const url = await this.fileDecision(owner, name, report, id);
        store.setCursor(`experiments:acted:${key}:${id}`, url);
        filed.push(url);
        const verb = action === "ship-variant" ? `ship the variant (${report.labels.variant})` : `stop and keep control (${report.labels.control})`;
        await this.deps.notify(`🧪 **${report.title}**: the rule says ${verb}. ${report.recommendation.reason}\n${line}\nOpened <${url}>.`).catch(() => undefined);
        const past = this.history(key);
        store.setCursor(`experiments:history:${key}`, JSON.stringify([...past, `${report.key} (${report.title}): ${action}. ${line}`].slice(-20)));
      }
    } else if (action === "continue" && store.cursor(`experiments:posted:${key}`) !== today) {
      store.setCursor(`experiments:posted:${key}`, today);
      await this.deps.notify(`🧪 ${line}`).catch(() => undefined);
    } else if (action === "none" && report.status === "ended" && this.limits.design && !open.length) {
      const last = store.cursor(`experiments:designed:${key}`);
      if (!last || days(last.slice(0, 10), today) >= this.limits.designCooldownDays) {
        store.setCursor(`experiments:designed:${key}`, today);
        const url = await this.design(repo, c, report);
        if (url) filed.push(url);
      }
    }

    const snapshot: ExperimentsSnapshot = { at: now.toISOString(), key: report.key, status: report.status, action, line, filed };
    store.setCursor(`experiments:last:${key}`, JSON.stringify(snapshot));
    store.event(null, "experiments", `${repo}: ${report.key} ${report.status}, ${action}${filed.length ? `, filed ${filed.join(" ")}` : ""}`);
    return snapshot;
  }

  private labels(): string[] {
    const l = this.deps.config.labels;
    return this.limits.autoApprove ? [l.ready, l.auto, "experiment"] : [l.proposed, "experiment"];
  }

  private footer(id: string, kind: "decision" | "design"): string[] {
    const l = this.deps.config.labels;
    return ["", "---", this.limits.autoApprove
      ? `<sub>Opened by isobot's experiments duty and approved automatically (experiments.autoApprove); add \`${l.stop}\` to cancel.</sub>`
      : `<sub>Opened by isobot's experiments duty. Add \`${l.ready}\` to approve.</sub>`, `${EXPERIMENT_MARKER}${kind}:${id} -->`];
  }

  private async fileDecision(owner: string, name: string, r: ExperimentReport, id: string): Promise<string> {
    const ship = r.recommendation.action === "ship-variant";
    const title = `${ship ? "Ship" : "End"} experiment ${r.key}: ${ship ? `keep "${r.labels.variant}"` : `keep "${r.labels.control}"`}`.slice(0, 120);
    const rows = r.metrics.map(m => `| ${m.primary ? "**" : ""}${m.label}${m.primary ? "** (decides)" : ""} | ${pct(m.control.rate)} (${m.control.count}) | ${pct(m.variant.rate)} (${m.variant.count}) | ${m.verdict} |`);
    const body = [
      `isobot's experiments duty read the report for **${r.title}** (\`${r.key}\`, started ${r.startedAt.slice(0, 10)}, exposure \`${r.exposurePath}\`).`,
      "",
      `**The rule says:** \`${r.recommendation.action}\`. ${r.recommendation.reason}`,
      "",
      `| Metric | Control: ${r.labels.control} (${r.arms.control.sessions} sessions) | Variant: ${r.labels.variant} (${r.arms.variant.sessions} sessions) | Verdict |`,
      "| --- | --- | --- | --- |",
      ...rows,
      "",
      ship
        ? "**Do:** ship the variant. Remove the control markup and the `data-exp-show` attributes, set the experiment's `status` to `\"ended\"`, and record the result in docs/experiments.md \"Past experiments\" with the numbers above."
        : "**Do:** keep control. Remove the variant markup and the `data-exp-show` attributes (and code only the variant used), set the experiment's `status` to `\"ended\"`, and record the result in docs/experiments.md \"Past experiments\" with the numbers above.",
      ...this.footer(id, "decision"),
    ].join("\n");
    const issue = await this.deps.github.createIssue(owner, name, title, body, this.labels());
    this.deps.store.event(null, "experiments_issue", `${owner}/${name}: ${title} ${issue.url}`);
    return issue.url;
  }

  /** Asks the agent for the next experiment; files it when it passes the guards. Returns the issue URL, if any. */
  private async design(repo: string, c: ExperimentsConfig, last: ExperimentReport): Promise<string | null> {
    const { store, github } = this.deps;
    const [owner, name] = repo.split("/");
    const key = repo.toLowerCase();
    const git = this.deps.repo(owner, name);
    const sha = await git.sync(await github.defaultBranch(owner, name));
    const ws = `experiments__${Date.now()}`;
    const dir = await git.checkoutAt(sha, ws);
    try {
      const history = this.history(key);
      const metrics = last.metrics.map(m => m.key);
      const usedKeys = [...new Set([last.key, ...history.map(h => h.split(" ")[0])])];
      const prompt = [
        `Repository: ${repo} at ${sha.slice(0, 12)}. Today: ${localDay(this.now())}. Site: https://${c.site}/`,
        `Metrics the report measures (primaryMetric must be one): ${last.metrics.map(m => `${m.key} (${m.label})`).join(", ")}.`,
        `The last experiment: ${summaryLine(last)}`,
        history.length ? `Earlier experiments and their outcomes, oldest first:\n${history.map(h => `- ${h}`).join("\n")}` : "",
        `Keys already used (never reuse): ${usedKeys.join(", ")}.`,
      ].filter(Boolean).join("\n\n");
      const { output } = await this.deps.agent({
        cwd: dir, prompt, system: designRules(repo, c), schema: DESIGN_SCHEMA as unknown as Record<string, unknown>,
        tools: "Read,Grep,Glob,WebFetch", allowedTools: ["Read", "Grep", "Glob", `WebFetch(domain:${c.site})`], timeoutMs: AGENT_TIMEOUT_MS,
      });
      const { design, summary, refused } = checkDesign(output, c, metrics, usedKeys);
      if (refused) {
        store.event(null, "experiments_refused", `${repo}: ${refused}`);
        await this.deps.notify(`🧪 Next experiment for ${repo} refused by isobot's guards: ${refused}. Trying again in ${this.limits.designCooldownDays} day(s).`).catch(() => undefined);
        return null;
      }
      if (!design) {
        await this.deps.notify(`🧪 No new experiment for ${repo} now: ${summary || "nothing inside the bounds worth testing."}`).catch(() => undefined);
        return null;
      }
      const title = `Experiment ${design.key}: ${design.title}`.slice(0, 120);
      const body = [
        `isobot's experiments duty designed the next A/B test for ${repo} (bounds: \`${c.doc ?? "docs/experiments.md"}\`).`,
        "",
        `**Hypothesis:** ${design.hypothesis}`,
        "",
        `**Variant:** ${design.change}`,
        "",
        `**Control:** the page as it is now.`,
        "",
        `- key: \`${design.key}\``,
        `- exposurePath: \`${design.exposurePath}\``,
        `- primaryMetric: \`${design.primaryMetric}\``,
        `- runs 14 days from the deploy; the app's rule decides it`,
        "",
        "**Files:**",
        ...design.files.map(f => `- \`${f}\``),
        "",
        `**Why this one:** ${design.why}`,
        ...this.footer(hash(design.key), "design"),
      ].join("\n");
      const issue = await github.createIssue(owner, name, title, body, this.labels());
      store.event(null, "experiments_issue", `${repo}: ${title} ${issue.url}`);
      await this.deps.notify(`🧪 **Next experiment** for ${repo}: ${design.title} (\`${design.exposurePath}\`, decides on ${design.primaryMetric}). ${summary}\nOpened <${issue.url}>.`).catch(() => undefined);
      return issue.url;
    } finally {
      await git.removeWorkspace(ws).catch(() => undefined);
    }
  }

  /** Lines for `experiments checkin`: the last look per repository, and flags for failures. */
  checkIn(): { lines: string[]; flags: string[] } {
    const lines: string[] = [];
    const flags: string[] = [];
    for (const repo of this.repos()) {
      const s = this.snapshot(repo);
      if (s?.line) lines.push(`${repo} (${s.at.slice(0, 16).replace("T", " ")}): ${s.line}`);
      const error = this.deps.store.cursor(`experiments:error:${repo.toLowerCase()}`);
      if (error) flags.push(`⚠️ Experiments for ${repo} failing: ${error.slice(0, 160)}`);
    }
    return { lines, flags };
  }
}
