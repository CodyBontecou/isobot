import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { withAttention, type BoardItem } from "./dashboard.js";
import type { SweepResult } from "./prSweep.js";

/**
 * What waits on the owner, for the queue view: the open issues and PRs the board counts under "Needs you" and
 * "PRs need you". The rules are the board's (board/ui/main.tsx Overview, board/ui/common.tsx prNeedsYou): keep the
 * two in step, or the numbers stop agreeing.
 */

export type NeedKind = "proposed" | "failed" | "review";

/** What an item labelled for the owner asks of them, or null when it asks nothing. */
export function needKind(item: BoardItem): NeedKind | null {
  if (item.state !== "open") return null;
  return (["failed", "review", "proposed"] as const).find(kind => item.labels.includes(`isobot:${kind}`)) ?? null;
}

/** Whether the last PR sweep left something for the owner to do (isobot's own review PRs are counted by their issue). */
export function prNeedsYou(item: BoardItem): boolean {
  return item.kind === "pr" && item.state === "open" && Boolean(item.attention?.action) && item.attention?.status !== "review";
}

export interface NeedsRead {
  /** When GitHub was last read (ISO). */
  at: string;
  /** Open items that wait on the owner, labels or not; the sweep's verdicts are put on when they're shown. */
  items: BoardItem[];
  /** Repositories the last read failed for; their items are from the read before. */
  errors: string[];
}

export interface NeedsSource {
  repos: () => string[];
  /** A repository's open issues and PRs. */
  read: (owner: string, repo: string) => Promise<BoardItem[]>;
  sweep: () => SweepResult | null;
}

/** How old the kept read may get before the open tab reads GitHub again (one request per repository). */
export const NEEDS_EVERY_MS = 2 * 60_000;

/** The repositories' open items, read every few minutes and kept in a file the queue tab and `runner queue` share. */
export class NeedsCache {
  private kept: NeedsRead | null = null;
  private reading: Promise<void> | null = null;
  private triedAt = 0;

  constructor(private file: string, private source: NeedsSource) {}

  static in(home: string, source: NeedsSource): NeedsCache {
    return new NeedsCache(path.join(home, "queue-needs.json"), source);
  }

  /** The last read with the newest sweep's verdicts, or null before the first one. */
  latest(): NeedsRead | null {
    this.load();
    return this.kept && { ...this.kept, items: withAttention(this.kept.items, this.source.sweep()) };
  }

  /** Reads GitHub when the kept read is older than NEEDS_EVERY_MS; one read at a time. */
  refresh(now = new Date()): Promise<void> {
    if (this.reading) return this.reading;
    this.load();
    const last = Math.max(this.triedAt, this.kept ? Date.parse(this.kept.at) : 0);
    if (now.getTime() - last < NEEDS_EVERY_MS) return Promise.resolve();
    this.triedAt = now.getTime();
    return this.reading = this.read(now).finally(() => { this.reading = null; });
  }

  private async read(now: Date): Promise<void> {
    const errors: string[] = [];
    const before = this.kept?.items ?? [];
    const lists = await Promise.all(this.source.repos().map(async name => {
      const [owner, repo] = name.split("/");
      try {
        return await this.source.read(owner, repo);
      } catch {
        errors.push(name);
        return before.filter(item => item.repo.toLowerCase() === name.toLowerCase());
      }
    }));
    // Every open PR is kept: the sweep decides later which ones wait on the owner.
    this.kept = { at: now.toISOString(), items: lists.flat().filter(item => item.kind === "pr" || needKind(item)), errors };
    try {
      const part = `${this.file}.${process.pid}.part`;
      writeFileSync(part, JSON.stringify(this.kept));
      renameSync(part, this.file);
    } catch {
      // Only this process has it then; the next read tries the file again.
    }
  }

  /** Picks up a newer read another process wrote. */
  private load(): void {
    try {
      if (!existsSync(this.file)) return;
      const disk = JSON.parse(readFileSync(this.file, "utf8")) as NeedsRead;
      if (!this.kept || disk.at > this.kept.at) this.kept = disk;
    } catch {
      // A torn file: the next read replaces it.
    }
  }
}
