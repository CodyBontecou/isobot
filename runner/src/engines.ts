import type { IssueMatch, MatchInput } from "./issueHygiene.js";
import type { AgentRun, Builder, ConcernVerdict, FollowUpInput, FollowUpVerdict, ReviewInput, ReviseInput, SecurityReview, SecurityReviewInput, TriageInput, VerifyInput } from "./builder.js";
import { UsageLimitError } from "./errors.js";
import type { ReleaseNotes, ReleaseNotesInput, WhatsNewTranslationInput } from "./launch.js";
import type { Review, TriageResult } from "./builder.js";

/**
 * Coding engines: which agent CLI does a job's building and which one reviews it (docs/engines.md). Every engine
 * is a Builder with the same prompts and rules, so swapping one is config: `builder.engine` and `builder.reviewer`
 * for everything, `engine` and `reviewer` on a repository for its jobs. A new engine is one more Builder here.
 */
export type EngineName = "claude" | "codex";
export const ENGINE_NAMES: EngineName[] = ["claude", "codex"];

export interface EngineChoice {
  /** implement and revise */
  build: EngineName;
  /** review, verify, the security pass and judging follow-ups */
  review: EngineName;
}

/** What may refuse an engine for a repository (local Codex runs on the owner's ChatGPT plan: private repos only). */
export type EngineGate = (engine: EngineName) => Promise<string | null>;

/** Engines that hit a usage limit, until when. Shared by every job's router, so one limit moves all work over. */
export class EngineLimits {
  private until = new Map<EngineName, number>();
  constructor(private now: () => number = Date.now) {}
  /** `engine` is over its limit for `ms` from now. */
  limit(engine: EngineName, ms: number): void { this.until.set(engine, this.now() + ms); }
  limited(engine: EngineName): boolean { return this.remainingMs(engine) > 0; }
  remainingMs(engine: EngineName): number { return Math.max((this.until.get(engine) ?? 0) - this.now(), 0); }
}

export interface RoutedBuilderOptions {
  builders: Partial<Record<EngineName, Builder>>;
  choice: EngineChoice;
  limits: EngineLimits;
  gate?: EngineGate;
  /** Notes for the job's timeline: an engine that was skipped, and why. */
  onNote?: (message: string) => void;
}

/**
 * One job's builder: each call goes to the engine its role is configured for. If that engine isn't available
 * (not set up, refused for this repository, or over its usage limit), the call goes to another engine instead,
 * and only when every engine is over its limit does the usage limit reach the pipeline (which pauses builds).
 * A session can't move between engines: a revision on another engine starts a fresh session in the same workspace.
 */
export class RoutedBuilder implements Builder {
  constructor(private o: RoutedBuilderOptions) {}

  private order(preferred: EngineName): EngineName[] {
    return [preferred, ...ENGINE_NAMES.filter(e => e !== preferred)].filter(e => this.o.builders[e]);
  }

  private async route<T>(role: keyof EngineChoice, call: (builder: Builder, engine: EngineName) => Promise<T> | undefined): Promise<T> {
    const preferred = this.o.choice[role];
    let limited: UsageLimitError | null = null;
    let soonest = Infinity;
    const skipped: string[] = [];
    for (const engine of this.order(preferred)) {
      if (this.o.limits.limited(engine)) {
        soonest = Math.min(soonest, this.o.limits.remainingMs(engine));
        skipped.push(`${engine} is over its usage limit`);
        continue;
      }
      const refused = await this.o.gate?.(engine);
      if (refused) { skipped.push(`${engine}: ${refused}`); continue; }
      if (engine !== preferred || skipped.length) this.o.onNote?.(`${role} on ${engine}${skipped.length ? ` (${skipped.join("; ")})` : ` (${preferred} isn't set up)`}`);
      const pending = call(this.o.builders[engine]!, engine);
      if (!pending) { skipped.push(`${engine} can't do this`); continue; }
      try {
        return await pending;
      } catch (error) {
        if (!(error instanceof UsageLimitError)) throw error;
        this.o.limits.limit(engine, error.retryAfterMs ?? 60 * 60_000);
        limited = error;
        skipped.push(`${engine} hit its usage limit`);
      }
    }
    if (limited) throw limited;
    // Every engine is waiting out a limit hit earlier: the pipeline pauses builds until the first one resets.
    if (soonest < Infinity) throw new UsageLimitError(`every coding engine is over its usage limit (${skipped.join("; ")})`, soonest);
    throw new Error(`no coding engine can take this ${role} step: ${skipped.join("; ") || "none is set up"}`);
  }

  implement(input: Parameters<Builder["implement"]>[0]): Promise<AgentRun> {
    return this.route("build", b => b.implement(input));
  }

  revise(input: ReviseInput): Promise<AgentRun> {
    return this.route("build", b => b.revise(input));
  }

  review(input: ReviewInput): Promise<Review> {
    return this.route("review", b => b.review(input));
  }

  verify(input: VerifyInput): Promise<ConcernVerdict[]> {
    return this.route("review", b => b.verify?.(input));
  }

  securityReview(input: SecurityReviewInput): Promise<SecurityReview> {
    return this.route("review", b => b.securityReview?.(input));
  }

  judgeFollowUps(input: FollowUpInput): Promise<FollowUpVerdict[]> {
    return this.route("review", b => b.judgeFollowUps?.(input));
  }

  triage(input: TriageInput): Promise<TriageResult> {
    return this.route("build", b => b.triage(input));
  }

  matchIssues(input: MatchInput): Promise<IssueMatch[]> {
    return this.route("build", async b => b.matchIssues ? b.matchIssues(input) : []);
  }

  releaseNotes(input: ReleaseNotesInput): Promise<ReleaseNotes> {
    return this.route("build", b => b.releaseNotes?.(input));
  }

  translateWhatsNew(input: WhatsNewTranslationInput): Promise<Record<string, string>> {
    return this.route("build", b => b.translateWhatsNew?.(input));
  }
}
