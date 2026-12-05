import type { EventData } from "./events.js";
import { activeHolds, badMerges, type BadMerge } from "./outcomes.js";
import type { EvalRun } from "./reviewEval.js";
import type { Store } from "./store.js";

/**
 * The board's Review view: how isobot's review is doing, from the typed events every runner keeps (events.ts) and the
 * outcome watcher's records. The numbers the review system is tuned by (docs/review.md): reviews until a change is
 * settled, how often it merges without the owner, how long the owner's PRs wait, what verifiers drop, and how often a
 * merge goes bad (the guardrail).
 */

export const REVIEW_DAYS = 30;
const WEEKS = 8;

export interface ReviewWeek {
  /** Monday of the week (UTC), YYYY-MM-DD. */
  week: string;
  /** Builds that reached the merge gate. */
  gated: number;
  /** Of those, merged by isobot. */
  autoMerged: number;
  /** Mean reviews per gated build. */
  meanReviews: number | null;
  /** Share settled after a single review. */
  firstPass: number | null;
}

export interface ReviewMetrics {
  at: string;
  days: number;
  gated: number;
  autoMerged: number;
  meanReviews: number | null;
  firstPass: number | null;
  /** Share that needed five reviews or more. */
  fivePlus: number | null;
  /** Gated builds by how many reviews they took: "1" … "4", "5+". */
  reviews: { label: string; n: number }[];
  /** Median hours an isobot PR left to the owner waited until it merged. */
  ownerWaitHours: number | null;
  verify: { checked: number; rejected: number };
  security: { runs: number; blocking: number };
  /** Merges in the window (by isobot or the owner) and the bad ones among them. */
  merged: number;
  badInWindow: number;
  bad: Pick<BadMerge, "owner" | "repo" | "pr" | "title" | "kind" | "by" | "evidence" | "at" | "mergedAt">[];
  holds: { repo: string; until: string; reason: string }[];
  eval: { last: Omit<EvalRun, "results"> | null; runs: { at: string; score: number; caught: number; bad: number; passed: number; clean: number }[] };
  weeks: ReviewWeek[];
}

const monday = (iso: string) => {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};
const mean = (xs: number[]) => xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100 : null;
const share = (n: number, of: number) => of ? Math.round((n / of) * 100) / 100 : null;
function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return Math.round((s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) * 10) / 10;
}

/** One build that reached the gate: how many reviews it took and how the gate went. */
interface Settled { job: string; at: string; reviews: number; merge: boolean }

export function reviewMetrics(store: Store, now = new Date()): ReviewMetrics {
  const since = new Date(now.getTime() - Math.max(REVIEW_DAYS, WEEKS * 7) * 86_400_000).toISOString();
  const windowStart = new Date(now.getTime() - REVIEW_DAYS * 86_400_000).toISOString();
  const events = store.eventsOfKind(["review", "gate", "verify", "security_review", "state"], since);

  // Per job, reviews since its last gate; each gate closes a build.
  const pending = new Map<string, number>();
  const settled: Settled[] = [];
  const leftAt = new Map<string, string>();
  const waits: number[] = [];
  let merged = 0;
  const verify = { checked: 0, rejected: 0 };
  const security = { runs: 0, blocking: 0 };
  for (const e of events) {
    const job = e.jobId ?? "";
    const d = e.data as EventData | null;
    if (!d) continue;
    const inWindow = e.at >= windowStart;
    // The final review after CI isn't a round: counting it would put every CI-gated build at two reviews or more.
    if (d.type === "review") { if (!d.final) pending.set(job, (pending.get(job) ?? 0) + 1); }
    else if (d.type === "gate") {
      const reviews = pending.get(job) ?? 0;
      pending.delete(job);
      if (reviews) settled.push({ job, at: e.at, reviews, merge: d.merge });
      if (!d.merge) leftAt.set(job, e.at);
    } else if (d.type === "state" && d.to === "merged") {
      if (inWindow) merged++;
      const left = leftAt.get(job);
      if (left) {
        if (inWindow) waits.push((Date.parse(e.at) - Date.parse(left)) / 3_600_000);
        leftAt.delete(job);
      }
    } else if (d.type === "verify" && inWindow) {
      verify.checked += d.checked;
      verify.rejected += d.rejected;
    } else if (d.type === "security_review" && inWindow) {
      security.runs++;
      if (d.blocking) security.blocking++;
    }
  }

  const recent = settled.filter(s => s.at >= windowStart);
  const counts = recent.map(s => s.reviews);
  const labels = ["1", "2", "3", "4", "5+"];
  const reviews = labels.map((label, i) => ({ label, n: counts.filter(c => (i === 4 ? c >= 5 : c === i + 1)).length }));

  const thisWeek = monday(now.toISOString());
  const weeks: ReviewWeek[] = [];
  for (let i = WEEKS - 1; i >= 0; i--) {
    const d = new Date(`${thisWeek}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - i * 7);
    const week = d.toISOString().slice(0, 10);
    const inWeek = settled.filter(s => monday(s.at) === week);
    weeks.push({
      week, gated: inWeek.length, autoMerged: inWeek.filter(s => s.merge).length,
      meanReviews: mean(inWeek.map(s => s.reviews)), firstPass: share(inWeek.filter(s => s.reviews === 1).length, inWeek.length),
    });
  }

  const bad = badMerges(store).filter(b => b.at >= new Date(now.getTime() - 90 * 86_400_000).toISOString());
  const parse = <T>(key: string, fallback: T): T => { try { return JSON.parse(store.cursor(key) ?? "") as T; } catch { return fallback; } };
  const last = parse<EvalRun | null>("review-eval:last", null);
  const { results: _, ...lastSummary } = last ?? ({ results: [] } as unknown as EvalRun);

  return {
    at: now.toISOString(), days: REVIEW_DAYS,
    gated: recent.length, autoMerged: recent.filter(s => s.merge).length,
    meanReviews: mean(counts), firstPass: share(counts.filter(c => c === 1).length, counts.length),
    fivePlus: share(counts.filter(c => c >= 5).length, counts.length),
    reviews, ownerWaitHours: median(waits), verify, security,
    merged, badInWindow: bad.filter(b => b.mergedAt >= windowStart).length,
    bad: bad.map(({ owner, repo, pr, title, kind, by, evidence, at, mergedAt }) => ({ owner, repo, pr, title, kind, by, evidence, at, mergedAt })),
    holds: activeHolds(store, now).map(h => ({ repo: h.repo, until: h.until, reason: h.reason })),
    eval: { last: last ? lastSummary : null, runs: parse("review-eval:runs", []) },
    weeks,
  };
}
