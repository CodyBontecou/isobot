import { FAILURE_REVIEW_MARKER } from "./failureReview.js";
import { I18N_MARKER } from "./i18n.js";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { itemSource } from "./dashboard.js";
import { SITE_AUDIT_MARKER } from "./siteAudit.js";
import { EXPERIMENT_MARKER } from "./experiments.js";
import { isSeverity, ruleSeverity, type Severity } from "./severity.js";

/**
 * Where a job's issue came from, as one short word for the queue view (`runner queue`, the Rex actions): read from
 * what isobot wrote into the issue (dashboard.ts itemSource for triage, crashes, security, chat, content and
 * releases, plus the markers and titles of the other things that file issues), else who opened it.
 */
export interface OriginIssue {
  title: string;
  body: string | null;
  labels: string[];
  /** The GitHub login that opened it. */
  author: string;
}

export const SOURCE_WORD: Record<string, string> = {
  discord: "discord", email: "email", vox: "vox", appstore: "app store", chat: "chat", content: "content",
  release: "release", crash: "crash", security: "security", parity: "parity", growth: "growth",
};

/**
 * One word for where the issue came from. `owner` is the repository's owner: an issue they opened with no isobot
 * marker is "github" (filed by hand, or by a Claude session on their account); anyone else's is "@login".
 */
export function issueOrigin(issue: OriginIssue, owner: string): string {
  const body = issue.body ?? "";
  const labels = issue.labels.map(l => l.toLowerCase());
  const source = itemSource(body, labels);
  if (source.kind !== "github") return SOURCE_WORD[source.kind] ?? source.kind;
  // Triage proposals from GitHub carry the triage marker; they came in as someone's GitHub issue or comment.
  if (/<!-- isobot:triage:github:/.test(body)) return "github";
  if (labels.includes("from-discord-dm")) return "discord dm";
  if (/^Pre-existing problems noticed while reviewing #\d+/.test(issue.title)) return "isobot";
  if (body.includes(I18N_MARKER)) return "i18n";
  if (body.includes(SITE_AUDIT_MARKER) || labels.includes("site-audit")) return "site audit";
  if (body.includes(FAILURE_REVIEW_MARKER)) return "failure review";
  if (body.includes(EXPERIMENT_MARKER)) return "experiment";
  if (body.includes("<!-- isobot:scrawl ")) return "scrawl";
  if (body.includes("<!-- isobot:tree ")) return "tree";
  if (/^SEO:/i.test(issue.title) || /\(Search Console\)\s*$/.test(issue.title)) return "seo";
  if (/^Update hardcoded (lifetime )?prices/i.test(issue.title)) return "pricing";
  if (issue.author && issue.author.toLowerCase() !== owner.toLowerCase() && !issue.author.endsWith("[bot]")) return `@${issue.author}`;
  return "github";
}

/** What the queue view keeps about each job's issue, read from GitHub once. */
export interface IssueFacts {
  origin: string;
  /** When the issue was opened (ISO), if GitHub said. */
  openedAt?: string;
  severity?: Severity;
  /**
   * "rule": from what isobot wrote (severity.ts ruleSeverity); "claude": rated by a small Claude call; "jev": by the
   * decision model, confident enough to skip that call (decisions.ts).
   */
  severityBy?: "rule" | "claude" | "jev";
  /** The model's reason, in a few words (Jev gives none: its level and probability instead). */
  severityWhy?: string;
  /** 2 once read with open dates and severities; entries the origin-only version wrote are read again once. */
  v?: 2;
  at: string;
}

/** A model's rating; `by` says which model decided (default: Claude). */
export interface SeverityRating { severity: string; why: string; by?: "claude" | "jev" }

export interface CachedIssue extends OriginIssue {
  createdAt?: string;
}

/**
 * Origins, severities and open dates are looked up once per issue and kept in `queue-origins.json` beside the
 * runner's state, so the queue view reads GitHub only for jobs it hasn't seen, and rates each issue only once. The
 * file never holds more than the newest MAX_CACHED entries.
 */
const MAX_CACHED = 2000;

type JobRef = { id: string; owner: string; repo: string; number: number };

export class OriginCache {
  private entries: Record<string, IssueFacts> = {};
  private dirty = false;

  constructor(private file: string, private hotfixLabel = "isobot:hotfix") {
    this.load();
  }

  static in(home: string, hotfixLabel?: string): OriginCache {
    return new OriginCache(path.join(home, "queue-origins.json"), hotfixLabel);
  }

  /** Picks up what another process (the queue tab, the Rex palette) wrote since. */
  load(): void {
    try {
      if (existsSync(this.file)) {
        const disk = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, IssueFacts>;
        // Ours win only where we have something they don't (an unsaved lookup).
        this.entries = this.dirty ? { ...disk, ...Object.fromEntries(Object.entries(this.entries).filter(([id, f]) => !disk[id] || (f.severity && !disk[id].severity))) } : disk;
      }
    } catch {
      // A torn or missing file: start over; the facts come back from GitHub.
    }
  }

  get(jobId: string): string | null {
    return this.entries[jobId]?.origin ?? null;
  }

  facts(jobId: string): IssueFacts | null {
    return this.entries[jobId] ?? null;
  }

  set(jobId: string, origin: string, now = new Date()): void {
    this.entries[jobId] = { ...this.entries[jobId], origin, at: now.toISOString() };
    this.dirty = true;
  }

  private learn(job: JobRef, issue: CachedIssue, now = new Date()): IssueFacts {
    const origin = issueOrigin(issue, job.owner);
    const known = this.entries[job.id];
    const rule = ruleSeverity(issue, origin, this.hotfixLabel);
    const facts: IssueFacts = {
      ...known, origin, v: 2, at: now.toISOString(),
      ...(issue.createdAt ? { openedAt: issue.createdAt } : {}),
      ...(rule ? { severity: rule, severityBy: "rule" as const, severityWhy: undefined } : {}),
    };
    this.entries[job.id] = facts;
    this.dirty = true;
    return facts;
  }

  /**
   * Fills in the origin, open date and rule-based severity of `jobs` it doesn't know yet, a few lookups at a time.
   * A lookup that fails is left out (shown as "?") and tried again next time.
   */
  async fill(jobs: JobRef[], lookup: (job: JobRef) => Promise<CachedIssue>, concurrency = 6): Promise<void> {
    const missing = jobs.filter(job => !this.entries[job.id]?.origin || this.entries[job.id]?.v !== 2);
    await pool(missing, concurrency, async job => {
      try {
        this.learn(job, await lookup(job));
      } catch {
        // Unknown for now; asked again on the next draw.
      }
    });
  }

  /**
   * Rates the jobs no rule could, with `rate` (a small model call), `concurrency` at a time. Saves after each, so a
   * long first pass shows up as it goes. Returns how many it rated. A rating that fails is tried again next time.
   */
  async rate(jobs: JobRef[], lookup: (job: JobRef) => Promise<CachedIssue>, rate: (issue: CachedIssue, origin: string, job: JobRef) => Promise<SeverityRating>, concurrency = 2): Promise<number> {
    const todo = jobs.filter(job => this.entries[job.id]?.origin && !this.entries[job.id]?.severity);
    let rated = 0;
    await pool(todo, concurrency, async job => {
      try {
        const issue = await lookup(job);
        const facts = this.learn(job, issue);
        if (facts.severity) return; // a rule applies after all (a label added since)
        const result = await rate(issue, facts.origin, job);
        if (!isSeverity(result.severity)) return;
        this.load();
        this.entries[job.id] = { ...facts, ...this.entries[job.id], severity: result.severity, severityBy: result.by ?? "claude", severityWhy: result.why.slice(0, 120), at: new Date().toISOString() };
        this.dirty = true;
        this.save();
        rated++;
      } catch {
        // Tried again on the next pass.
      }
    });
    return rated;
  }

  save(): void {
    if (!this.dirty) return;
    const kept = Object.entries(this.entries).sort((a, b) => b[1].at.localeCompare(a[1].at)).slice(0, MAX_CACHED);
    this.entries = Object.fromEntries(kept);
    writeFileSync(`${this.file}.tmp.${process.pid}`, JSON.stringify(this.entries));
    renameSync(`${this.file}.tmp.${process.pid}`, this.file);
    this.dirty = false;
  }
}

async function pool<T>(items: T[], concurrency: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await work(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}
