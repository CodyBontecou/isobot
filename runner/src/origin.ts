import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { itemSource } from "./dashboard.js";
import { SITE_AUDIT_MARKER } from "./siteAudit.js";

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

const SOURCE_WORD: Record<string, string> = {
  discord: "discord", email: "email", vox: "vox", appstore: "app store", chat: "chat", content: "content",
  release: "release", crash: "crash", security: "security",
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
  if (body.includes(SITE_AUDIT_MARKER) || labels.includes("site-audit")) return "site audit";
  if (body.includes("<!-- isobot:scrawl ")) return "scrawl";
  if (body.includes("<!-- isobot:tree ")) return "tree";
  if (/^SEO:/i.test(issue.title) || /\(Search Console\)\s*$/.test(issue.title)) return "seo";
  if (/^Update hardcoded (lifetime )?prices/i.test(issue.title)) return "pricing";
  if (issue.author && issue.author.toLowerCase() !== owner.toLowerCase() && !issue.author.endsWith("[bot]")) return `@${issue.author}`;
  return "github";
}

/**
 * Origins are looked up once per issue and kept in `queue-origins.json` beside the runner's state, so the queue view
 * reads GitHub only for jobs it hasn't seen. The file never holds more than the newest MAX_CACHED entries.
 */
const MAX_CACHED = 2000;

export class OriginCache {
  private entries: Record<string, { origin: string; at: string }> = {};
  private dirty = false;

  constructor(private file: string) {
    try {
      if (existsSync(file)) this.entries = JSON.parse(readFileSync(file, "utf8")) as typeof this.entries;
    } catch {
      this.entries = {};
    }
  }

  static in(home: string): OriginCache {
    return new OriginCache(path.join(home, "queue-origins.json"));
  }

  get(jobId: string): string | null {
    return this.entries[jobId]?.origin ?? null;
  }

  set(jobId: string, origin: string, now = new Date()): void {
    this.entries[jobId] = { origin, at: now.toISOString() };
    this.dirty = true;
  }

  /**
   * Fills in the origins of `jobs` it doesn't know yet, a few lookups at a time. A lookup that fails is left out
   * (shown as "?") and tried again next time.
   */
  async fill(jobs: { id: string; owner: string; repo: string; number: number }[], lookup: (job: { owner: string; repo: string; number: number }) => Promise<OriginIssue>, concurrency = 6): Promise<void> {
    const missing = jobs.filter(job => !this.get(job.id));
    let next = 0;
    const worker = async () => {
      while (next < missing.length) {
        const job = missing[next++];
        try {
          this.set(job.id, issueOrigin(await lookup(job), job.owner));
        } catch {
          // Unknown for now; asked again on the next draw.
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, missing.length) }, worker));
  }

  save(): void {
    if (!this.dirty) return;
    const kept = Object.entries(this.entries).sort((a, b) => b[1].at.localeCompare(a[1].at)).slice(0, MAX_CACHED);
    this.entries = Object.fromEntries(kept);
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.entries));
    renameSync(`${this.file}.tmp`, this.file);
    this.dirty = false;
  }
}
