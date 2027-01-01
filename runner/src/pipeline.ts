import { closeAsDuplicate, duplicateOf, relatedIssues, relatedSection } from "./issueHygiene.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { withUsage, type UsageScope } from "./budget.js";
import type { AgentRun, Builder, FollowUpVerdict, JobDevices, PreviousReview, Review, SecurityReview, VerifyInput } from "./builder.js";
import { isReleaseIssue, itemSource } from "./dashboard.js";
import { changedTests, deviceFeedback, deviceSection, failureSummary, MAX_DEVICE_TESTS, RELAY_DEVICE_OUT, runDeviceTests, runnableChecks, type DeviceRun } from "./deviceChecks.js";
import { checkPlatforms, CHECKS_WAIT_MS, deviceBuilds, deviceInstalls, hasDevices, platformsOf, type DeviceLease, type Devices, type Platform, type TestBuild } from "./devices.js";
import { collectMedia, mediaMarkdown, type MediaFile } from "./media.js";
import { EnvironmentRetryError, isTransient, TransientError, UsageLimitError } from "./errors.js";
import { failureFeedback, formatChecks } from "./checks.js";
import { checkEvent, checkKey, checkRetry, checkRetryNotice } from "./checkTriage.js";
import { evidenceFor, MAX_EVIDENCE_RUNS, runEvidence } from "./evidenceRun.js";
import { CONTROL_RUNNER_ID, configuredRepos, contentPolicy, outsideLimits, policyFor, reviewLimits, type Builds, type Environment, type RepoPolicy, type RunnerConfig } from "./config.js";
import { contentEvidenceKey, CONTENT_BUILD_RULES } from "./content.js";
import { securityTask } from "./security.js";
import { parityTask } from "./parity.js";
import { siteAuditTask } from "./siteAudit.js";
import { failureReviewTask, lessonsTask } from "./failureReview.js";
import { experimentTask } from "./experiments.js";
import { growthTask } from "./growth.js";
import type { DiffStat } from "./git.js";
import type { GitHubApi, Issue, IssueComment, PullRequest } from "./github.js";
import { MERGE_RACE } from "./github.js";
import { ALARM_EVENTS, ALARM_GATE_PREFIX, alarmFor, alarmNotice, environmentRetry, infraFailure, retryNotice, type Alarm } from "./alarm.js";
import { asksToRetry, COMMUNITY_MARKER, maxCommentId, noteFeedback, ownerNotes, quoteNote, RUNNER_MARKER, withEarlier, withNotes, type OwnerNote } from "./notes.js";
import type { CardUpdate, Notifier } from "./notify.js";
import { CI_RERUN_GRACE_MS, CI_SETTLE_MS, ciEvidence, ciSummary, failureKey, infraOnly, linkedRuns, MAX_CI_FIX_ROUNDS, type CiFailure, type CiFailures } from "./ciErrors.js";
import { evidenceSection, gatherEvidence, type Evidence, type EvidenceDeps, type EvidenceFile } from "./evidence.js";
import { jobHistoryBrief, seedReview } from "./jobHistory.js";
import { evaluateGate, grantedPaths, reviewShortfalls, reviewStopReason, scoreOnly, strayPaths, type CheckReport, type GateDecision } from "./policy.js";
import { activeHold } from "./outcomes.js";
import { describeTripwires, outsideOrigin, recentMerges, type SecondOpinion, type SecondOpinionAsk } from "./tripwires.js";
import { sandboxName } from "./cloud.js";
import { blockingFindings, findingConcern, needsSecurityReview } from "./prSecurity.js";
import { isParityJob, type FollowUp, type Job, type JobKind, type Store } from "./store.js";
import { parseTreeMarker, type TreeJobObserver, type TreeRef } from "./tree.js";
import { fastLandVerdict } from "./fastLand.js";
import { playKey } from "./playTrain.js";
import { trainKey } from "./train.js";
import { stripHtmlComments } from "./htmlComments.js";

/** The git operations the pipeline needs; `Repo` implements it, tests fake it. */
export interface RepoOps {
  sync(defaultBranch: string): Promise<string>;
  createWorkspace(branch: string, baseSha: string): Promise<string>;
  removeWorkspace(name: string): Promise<void>;
  /** Whether a build workspace for this branch is still there (a restart left it behind). */
  hasWorkspace(name: string): boolean | Promise<boolean>;
  /** Stops commands still running in a workspace a restart left behind (cloud builds keep running). */
  interrupt?(name: string): Promise<void>;
  workspacePath(name: string): string;
  commitPending(dir: string, message: string): Promise<void>;
  /** Drops what the builder changed after `sha` (a round that timed out): the workspace is back at that commit. */
  discard?(dir: string, sha: string): Promise<void>;
  /** Writes files the runner made into the workspace, uncommitted (evidenceRun.ts). Optional for fakes. */
  putFiles?(dir: string, files: { path: string; data: Buffer }[]): Promise<void>;
  capture(dir: string, branch: string): Promise<string>;
  ahead(baseSha: string, sha: string): Promise<number>;
  diffStat(baseSha: string, sha: string): Promise<DiffStat>;
  diff(baseSha: string, sha: string): Promise<string>;
  /** A file's text at a commit, or null when it isn't there (the base commit's REVIEW.md). Optional for fakes. */
  show?(sha: string, file: string): Promise<string | null>;
  push(sha: string, branch: string): Promise<void>;
  checkoutAt(sha: string, name: string): Promise<string>;
  /** Removes leftover workspaces and refs for one issue (🧹); returns what went. */
  purge(number: number): Promise<string[]>;
  fetchBranch(branch: string): Promise<string>;
  mergeBase(a: string, b: string): Promise<string>;
  /**
   * Whether the runner's clone has `sha` (of `branch`'s work), fetching it from GitHub, or for a cloud build from what
   * it kept beyond the disk, when it's there. A runner on a fresh disk (the control Container after a deploy) otherwise
   * lacks a commit recover() kept.
   * Optional for fakes; without it the commit is assumed to be there.
   */
  hasCommit?(sha: string, branch: string): Promise<boolean>;
  /**
   * Merges `sha` (the newest main) into the workspace's branch. A clean merge is committed; on a conflict the
   * merge is left in progress, with markers in the files it returns, for the builder to resolve.
   */
  mergeMain(dir: string, sha: string): Promise<string[]>;
  /**
   * Puts private evidence (evidence.ts) in the workspace's `.git/isobot-evidence/`, where the builder can read it and
   * nothing commits it. Optional: without it the builder gets the evidence's text only.
   */
  putEvidence?(dir: string, files: { name: string; data: Buffer }[]): Promise<void>;
  /**
   * The PR description the builder wrote to the workspace's `.git/isobot-pr-description.md` (prDescription.ts), or null.
   * Optional: without it the PR's Summary is the builder's final message, as before.
   */
  prDescription?(dir: string): Promise<string | null>;
  /** Puts a kept description back in a workspace a resume recreated, so the builder sees what it wrote. */
  putPrDescription?(dir: string, text: string): Promise<void>;
  /** Publishes screenshots/recordings and returns a URL per file name (git.ts). */
  publishMedia(prefix: string, files: { file: string; name: string }[], message: string): Promise<Record<string, string>>;
}

export interface PipelineDeps {
  config: RunnerConfig;
  env: Pick<Environment, "home">;
  store: Store;
  github: GitHubApi;
  builder: Builder;
  notifier: Notifier;
  repo(owner: string, repo: string): RepoOps;
  /**
   * Runs commands in a directory. `sandbox: true` for builder-written code (checks): the
   * implementation must confine it (see sandbox.ts). Release commands run unsandboxed.
   */
  checks(cwd: string, commands: string[], options: { timeoutMs?: number; sandbox: boolean; env?: Record<string, string> }): Promise<CheckReport>;
  /** Parent folder for each build's $ISOBOT_MEDIA (default: the system temp folder). */
  mediaRoot?: string;
  /** Reads a report's private sources for the builder (evidence.ts); without it builds get the issue text only. */
  evidence?: EvidenceDeps;
  /** Boots per-job simulators/emulators for repos with `devices` configured. */
  devices?: Devices;
  /** The clock follow-ups and claim leases run on (tests move it). */
  now?: () => Date;
  /** This runner's name in claim leases, so two runners (e.g. a laptop and the mini) never build one issue twice. */
  runnerId?: string;
  /** "builder" runners leave issue-wide work (🧹 cleanup's labels, comment and close) to the primary. */
  role?: "primary" | "builder" | "auto" | "control";
  /** auto role: whether this runner leads right now (leader.ts). A runner that doesn't only cleans up after itself. */
  leading?: () => boolean;
  /**
   * Keeps a finished builder step's session (sessionStore.ts) so it can be forked on another Mac later; `remote`
   * says it ran in the job's cloud sandbox. Returns a line to log when it couldn't be kept. Never throws.
   */
  keepSession?(job: Job, cwd: string, sessionId: string | null, remote: boolean): Promise<string | null>;
  /** ISOBOT_BUILDS (config.ts); default "on". */
  builds?: Builds | (() => Builds);
  /** False while `builds` is a guess that may change in minutes (AutoBuilds.settled): no job is handed off on it. */
  buildsSettled?: () => boolean;
  /** This runner is a Mac, so it can take the builds `parity.executor: "mac"` keeps there. */
  mac?: boolean;
  /** Cloud builds (cloud.ts), for repos and content sites with `executor: "cloudflare"`. */
  cloud?: CloudExecutor;
  /**
   * The job's builder when coding engines are configured (engines.ts): routes each step to the repository's build or
   * review engine on this Mac (`remote` false) or in the job's cloud sandbox. Unset: `builder` / `cloud.builder`.
   */
  builderFor?(job: Job, remote: boolean): Builder;
  /** Prompt Tree nodes (tree.ts): progress and results of issues with a tree marker go back to their node. */
  trees?: TreeJobObserver;
  /**
   * The second reviewer for outside-originated changes that trip the outside-change checks (tripwires.ts): another
   * model family, on OpenRouter. Unset (no OPENROUTER_API_KEY): such changes go to the owner.
   */
  secondOpinion?: SecondOpinionAsk;
  /** Told of each merge into a default branch, before its release (searchConsole.ts). Must not throw. */
  onMerged?(owner: string, repo: string): void;
  /** How many local builds may run right now with `local` running (governor.ts); unset: config.maxConcurrentJobs. Cloud builds don't count. */
  slots?(local: number): number;
  /** The order to start runnable jobs in (priority.ts); unset: oldest first. */
  startOrder?(jobs: Job[]): Job[];
  /** The Claude token budget (budget.ts); unset: nothing is held. */
  budget?: JobBudget;
  /** Owner grants approved after their build moved on (sandbox relay); `job` is the sandbox name (sandboxName). */
  lateGrants?(): Promise<{ id: string; job: string; path: string }[]>;
  /** Marks a late grant as acted on, once its job is queued to revise. */
  consumeGrant?(id: string): Promise<void>;
}

/** The pipeline's view of the token budget (budget.ts). */
export interface JobBudget {
  /** Whether this job may start on the subscription now. */
  allows(job: Pick<Job, "id">): boolean;
  /** Who the job's model calls are for, for the usage records. */
  scope(job: Job): UsageScope;
  /** Near the weekly reset with budget to spare: one more content slot. */
  extraContentSlot(): boolean;
}

/** An issue isobot filed from a review's pre-existing problems (the marker, or the title older ones carry). */
export function isFollowUpIssue(issue: { title: string; body?: string | null }): boolean {
  return /<!-- isobot:followups -->/.test(issue.body ?? "") || /^(Fix )?pre-existing problems noticed while reviewing #\d+/i.test(issue.title);
}

/** Where one job's workspace, builder and checks live. */
export interface CloudExecutor {
  repo(owner: string, repo: string): RepoOps;
  builder: Builder;
  /** `platforms`: the job devices the commands need booted, for checks that run on a Mac through the relay. */
  checks(cwd: string, commands: string[], options: { timeoutMs?: number; env?: Record<string, string>; checksOn?: "sandbox" | "mac"; platforms?: Platform[] }): Promise<CheckReport>;
}

interface Executor {
  /** A cloud build: no simulators, emulators or captures. */
  remote: boolean;
  repo: RepoOps;
  builder: Builder;
  checks: CloudExecutor["checks"];
}


/** Backoff for transient failures, by attempt number. */
const RETRY_DELAYS_MS = [5 * 60_000, 15 * 60_000, 45 * 60_000, 2 * 60 * 60_000];

const MAX_ATTEMPTS = 5;
/** Cloud builds at once when config.maxCloudJobs is unset. */
export const DEFAULT_MAX_CLOUD_JOBS = 8;

/** Where a running build runs, for startQueued's limits. */
interface Lane { cloud: boolean; content: boolean; parity: boolean; repo: string }
/** Owner notes applied within one build before the rest wait for the PR revision. */
const MAX_NOTE_ROUNDS = 5;
/** Rounds a content builder gets to take back files outside the site's allowed paths before review. */
const MAX_PATH_ROUNDS = 2;
/** A builder call that ran out of its time (builder.ts, codex.ts). */
const BUILDER_TIMEOUT = /\b(?:Claude Code|Codex) timed out after \d+ minutes/;
/** Check runs repeated because a job device stopped under them (not the code's fault, so no fix round). */
const MAX_DEVICE_RERUNS = 2;
/** How many times a PR left behind by main is sent back to merge it in, before the gate decides as usual. */
const MAX_MAIN_ROUNDS = 2;
/** The fast path's rounds of "bring it up to date" (cheap: no builder), for a repo where sibling bumps keep merging first. */
const FAST_LAND_MAIN_ROUNDS = 6;
/** How long the fast path waits for GitHub to write the "Update branch" merge commit: polls × interval. */
const FAST_LAND_HEAD_POLLS = 10;
const FAST_LAND_HEAD_POLL_MS = 3_000;
/** Branch protection wants the PR up to date with its base before it merges. */
const MERGE_BEHIND = /(head branch|branch) (is|was) (not up to date|out of date)/i;
/**
 * Before the first retry of a merge GitHub refused for a race; each further one waits twice as long (2, 4, 8, 16, 32
 * min), since a required check on a self-hosted runner can queue behind other builds for most of an hour.
 */
const MERGE_RETRY_MS = 2 * 60_000;
/** Raced merges retried before the PR goes to the owner. */
const MAX_MERGE_RETRIES = 5;
const CI_WAIT_MS = 90 * 60_000;
/** How long a new PR may go without any CI reporting before "no CI" is final. */
const CI_GRACE_MS = 5 * 60_000;
/**
 * How often a PR waiting for CI is checked. The CI follow-up runs on its own timer (ciFollowUps(), main.ts), not only
 * once per pass of the loop, so a PR merges within seconds of its CI passing.
 */
const CI_POLL_MS = 10_000;
/** While a failing commit's other jobs finish: each look reads every failed job, so not every CI_POLL_MS. */
const CI_FIX_POLL_MS = 60_000;
const BLOCKED_POLL_MS = 2 * 60_000;
/**
 * A review before CI that approved at this confidence or higher, with no blockers, is final once CI passes: no
 * second review (about 45 s of a model call) before the merge. Owner's decision, 2026-12-07.
 */
const FINAL_REVIEW_SKIP_CONFIDENCE = 0.9;
/** A follow-up that keeps erroring is retried this often, and gives up (fails the job) after this many tries. */
const FOLLOW_UP_RETRY_MS = 5 * 60_000;
/** How long after a job finishes a reply on it ("retry", or a note) is still answered. */
const FINISHED_NOTES_HOURS = 48;
const FOLLOW_UP_MAX_ERRORS = 5;
/**
 * A claim lease lasts this long and is renewed when less than LEASE_RENEW_MS is left, while the job is ours. Short,
 * so a laptop that sleeps or is switched off mid-job hands it to another runner within a quarter of an hour
 * (adoptLapsed()); a self-update restart is back well within it.
 */
export const LEASE_MS = 15 * 60_000;
/** Clock difference allowed between runners when telling a takeover from a lost claim race (stillOurs). */
const LEASE_SKEW_MS = 60_000;
/**
 * A runner unseen this long is away (its Mac is off, not just asleep for the night): the leader follows up the PRs it
 * left (adoptAwayPrs()). Its building jobs are taken over much sooner, by their lapsed claims (adoptLapsed()).
 */
export const AWAY_MS = 12 * 3_600_000;
/**
 * The control container isn't a Mac someone closed for the night: gone this long it's on standby or down, and may
 * not be back for weeks. Its open PRs move sooner. (A deploy restarts it within a minute or two.)
 */
export const CONTROL_AWAY_MS = 15 * 60_000;
const LEASE_RENEW_MS = 10 * 60_000;
/** Job states in which this runner holds the issue's claim. */
const HELD_STATES = ["queued", "blocked", "building", "awaiting_ci"];
export const PROPOSAL_MARKER = "<!-- isobot:triage:";
/** Marks triage's "another report" and "same problem as #n" comments: outsider-derived text, never a proposal. */
export const REPORT_MARKER = "<!-- isobot:report:";
export const PROPOSAL_HEADING = "## isobot proposal";

/** Whether a comment is a real proposal written by triage's propose(), not a joined report or pointer. */
export function isProposalComment(body: string): boolean {
  return body.startsWith(PROPOSAL_HEADING) && body.includes(PROPOSAL_MARKER) && !body.includes(REPORT_MARKER);
}

/** What the builder is asked to do, where it came from, and a fingerprint to detect edits. */
export interface TaskSource {
  task: string;
  trusted: boolean;
  author: string;
  fingerprint: string;
}

/**
 * Where a running build is, saved as it goes so a restart can pick it up (recover()).
 * `builder`: a builder session is running; `verify`: the runner is checking, reviewing or merging its work.
 */
interface Progress {
  stage: "builder" | "verify";
  /** The latest builder summary (what checks are run against) and the first one (the PR's description). */
  summary: string;
  main: string;
  media: string;
  /** The PR description the builder wrote (prDescription.ts), kept across a restart that recreates the workspace. */
  description?: string;
}

/** What recover() kept of an interrupted build: its work as a commit, and where it was. */
interface Checkpoint extends Progress {
  sha: string;
  /** Set when a temporary problem (not a restart) stopped the build after the builder had committed: what it was. */
  retry?: string;
}

/**
 * Everything the merge decision needs once the build itself is over, so a PR can wait for CI as a
 * follow-up in SQLite instead of holding a build slot (and survive a restart while it waits).
 */
interface MergeContext {
  sha: string;
  prNumber: number;
  prUrl: string;
  title: string;
  diff: DiffStat;
  checks: CheckReport;
  review: Review;
  /** The security pass on `sha`, when it ran (prSecurity.ts). */
  security?: SecurityReview | null;
  fingerprint: string;
  trusted: boolean;
  author: string;
  /** Follow-up errors so far (see runFollowUps). */
  errors?: number;
  /** Set when the wait is a retry of a merge GitHub refused for a race (retryRefusedMerge), not the first CI wait. */
  mergeRetry?: boolean;
  /** Why the build stopped going round (alarm.ts): the gate keeps the PR for the owner. */
  alarm?: string;
  /** The commit the change started from, for the final review's diff. Follow-ups saved before it existed lack it. */
  baseSha?: string;
  /** `review` is the final review, made after GitHub CI passed (finalReview); a merge retry doesn't review again. */
  audited?: boolean;
  /** The fast path (fastLand): no builder, review or device tests ran; GitHub CI is the check. */
  fast?: boolean;
  /** When CI was first seen failing on `sha`, while its other jobs finish (CI_SETTLE_MS). */
  ciFailedAt?: string;
  /** The failed jobs run again on `sha` because only the CI machine failed: once per commit. */
  ciRerun?: { at: string; jobs: number[] };
}

const leaseKey = (id: string) => `lease:${id}`;
/** The second reviewer's answer for a job's commit (tripwires.ts), so a re-run gate doesn't ask again. */
const secondOpinionKey = (id: string, sha: string) => `second-opinion:${id}:${sha}`;
/** ISO times of a repository's outside-originated merges, for the daily cap. */
const outsideMergesKey = (owner: string, repo: string) => `outside-merges:${owner}/${repo}`.toLowerCase();
/** How long a gate waits before asking a second reviewer that failed again, and how many failures before the owner decides. */
const SECOND_OPINION_RETRY_MS = 60 * 60_000;
const MAX_SECOND_OPINION_FAILURES = 6;
/** Set while a job is handed off to a runner that builds (handOffQueued). */
const handOffKey = (id: string) => `handoff:${id}`;
/** Where a parity job builds: "mac" (config.parity.executor) or "policy", like its repository's other work (placeParity). */
const placeKey = (id: string) => `parity-place:${id}`;
const progressKey = (id: string) => `progress:${id}`;
const checkpointKey = (id: string) => `checkpoint:${id}`;
/** A Prompt Tree job's node and branches (tree.ts), read from its issue's marker and kept for the job's later events. */
const treeKey = (id: string) => `tree:${id}`;

/**
 * Effect-ledger keys (Store.startEffect). A merge is recorded with its merge commit once it happened, by
 * isobot or by you. A release step is recorded before it runs and after it finishes, per merge commit, so a
 * restart in the middle is noticed and never silently repeated or forgotten.
 */
const mergeKey = (id: string, pr: number) => `merge:${id}:${pr}`;
const releaseKey = (id: string, step: "merge" | "ship", sha: string) => `release:${id}:${step}:${sha}`;
interface ReleaseResult { passed: boolean }

/** Job states a retry may start over from. */
const REBUILDABLE = ["merged", "released", "shipped", "closed", "failed", "stopped"];

export class Pipeline {
  private running = new Set<string>();
  /** Where each running build runs (startQueued). */
  private lanes = new Map<string, Lane>();
  private renewing = false;
  /** followUp() or ciFollowUps() is running: one at a time, so a PR is never merged or handed over twice. */
  private followingUp = false;
  /** Repos whose work this runner skips for want of devices, logged once each. */
  private toldMissing = new Set<string>();
  /** Follow-up work running beside the cycle (a merge and release after CI), by job id. */
  private background = new Map<string, Promise<void>>();
  /**
   * Releases (release.onMerge) running or waiting beside the cycle, by job id. A deploy takes minutes, and the loop
   * (heartbeat, board, claims) must not wait for it. One repo's releases run one at a time, in the order its merges
   * were seen, so an older merge's deploy never finishes after a newer one's; different repos release in parallel.
   */
  private releases = new Map<string, Promise<void>>();
  /** The last release queued for each repo, which the next one waits for. */
  private releaseChains = new Map<string, Promise<void>>();
  /** Set on SIGTERM/SIGINT: builds dying because their processes were killed are interruptions, not failures. */
  private shuttingDown = false;
  private selves?: string[];

  constructor(private deps: PipelineDeps) {}

  /**
   * Call before killing child processes. Running jobs stay "building" with their workspaces on disk, and
   * recover() saves and re-queues them on the next start. A deliberate stop doesn't use up an attempt.
   */
  beginShutdown(): void {
    this.shuttingDown = true;
    for (const id of this.running) {
      const job = this.deps.store.get(id);
      if (job?.state === "building") this.deps.store.update(id, { attempts: Math.max(0, job.attempts - 1) });
    }
  }

  private get labels() { return this.deps.config.labels; }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** Builder runners: 🧹 jobs already dropped here, while the label waits for the primary. */
  private readonly cleanedHere = new Set<string>();

  private get runnerId(): string {
    return (this.deps.runnerId ?? "runner").replace(/[^\w.-]+/g, "-");
  }

  /** Resolves once follow-up work started in the background (merges and releases after CI) has finished. */
  async settled(): Promise<void> {
    while (this.background.size || this.releases.size) await Promise.all([...this.background.values(), ...this.releases.values()]);
  }

  /** Jobs whose release is running or queued beside the cycle. */
  get releasing(): string[] {
    return [...this.releases.keys()];
  }

  /** Runs `work` after the repo's earlier releases, without the caller waiting for it. */
  private queueRelease(job: Job, work: () => Promise<void>): void {
    if (this.releases.has(job.id)) return;
    const repoKey = `${job.owner}/${job.repo}`.toLowerCase();
    const before = this.releaseChains.get(repoKey) ?? Promise.resolve();
    const tracked: Promise<void> = before.then(async () => {
      // Stopping: it never started, so its ledger entry is absent and resumeReleases() runs it on the next start.
      if (this.shuttingDown) return;
      await work();
    }).catch(error => console.warn(`[release] ${job.id}: ${(error as Error).message}`))
      .finally(() => {
        this.releases.delete(job.id);
        if (this.releaseChains.get(repoKey) === tracked) this.releaseChains.delete(repoKey);
      });
    this.releaseChains.set(repoKey, tracked);
    this.releases.set(job.id, tracked);
  }

  /**
   * A train's ship or release issue: by the heading the train writes (isReleaseIssue), or, should its body have been
   * edited, because a train's cursor still waits on that issue number. Never a build.
   */
  private isTrainIssue(owner: string, repo: string, issue: Pick<Issue, "number" | "body">): boolean {
    if (isReleaseIssue(issue.body)) return true;
    const cursors = [
      trainKey(owner, repo, "pending"), trainKey(owner, repo, "production-pending"),
      playKey(owner, repo, "pending"), playKey(owner, repo, "running"), playKey(owner, repo, "production-pending"),
    ];
    return cursors.some(key => {
      const raw = this.deps.store.cursor(key);
      if (!raw) return false;
      try {
        return (JSON.parse(raw) as { issue?: number } | null)?.issue === issue.number;
      } catch {
        return false;
      }
    });
  }

  /** Moves approved issues (ready label) into the local queue and claims them on GitHub. */
  async discover(): Promise<Job[]> {
    const { github, store } = this.deps;
    const claimed: Job[] = [];
    for (const { owner, repo } of configuredRepos(this.deps.config)) {
      let issues: Issue[];
      try {
        issues = await github.issuesWithLabel(owner, repo, this.labels.ready);
      } catch (error) {
        console.warn(`[discover] ${owner}/${repo}: ${(error as Error).message}`);
        continue;
      }
      for (const issue of issues) {
        try {
          if (hasLabel(issue, this.labels.stop) || hasLabel(issue, this.labels.cleanup)) continue;
          // The release trains (App Store and Play) read this label themselves, as the go-ahead for a release.
          if (this.isTrainIssue(owner, repo, issue)) continue;
          // Needs a device this Mac never boots (deviceBudget 0): left, approval and all, for a runner that does.
          if (this.missingDevices(owner, repo, this.kindOf(owner, repo, issue)).length) continue;
          // Left approved for a runner that builds it, or for a Mac with room (parity.executor).
          if (!(await this.mayClaim(issue))) continue;
          // Approval is the trust boundary: only you (or trustedAuthors) may start a build.
          const approval = await github.labeled(owner, repo, issue.number, this.labels.ready);
          const approver = approval?.by ?? null;
          if (!approver || !(await this.isTrusted(approver))) {
            await github.removeLabel(owner, repo, issue.number, this.labels.ready);
            await github.comment(owner, repo, issue.number, `isobot only builds issues approved by its owner; \`${this.labels.ready}\` was added by @${approver ?? "unknown"}.`);
            continue;
          }
          // Another runner (say the mini, while this is the laptop) already holds the issue: leave it to that one.
          const before = await github.issueComments(owner, repo, issue.number);
          const viewer = await this.ownLogins();
          const held = hasLabel(issue, this.labels.building)
            ? liveLeases(before, viewer, this.now()).find(lease => lease.runner !== this.runnerId) : undefined;
          if (held) {
            await github.removeLabel(owner, repo, issue.number, this.labels.ready);
            await github.comment(owner, repo, issue.number,
              `isobot's runner \`${held.runner}\` is already working on this (its claim runs until ${held.until.slice(0, 16).replace("T", " ")} UTC), so this one left it alone. Approve it again once that build is done.`);
            store.event(storeId(owner, repo, issue.number), "claim", `held by ${held.runner}`, { type: "claim", v: 1, runner: this.runnerId, outcome: "held_elsewhere", holder: held.runner });
            continue;
          }
          const baseline = maxCommentId(before);
          const kind = this.kindOf(owner, repo, issue);
          const job = store.enqueue(owner, repo, issue.number, issue.title, kind);
          if (job) this.rememberTree(job.id, issue.body);
          await github.removeLabel(owner, repo, issue.number, this.labels.ready);
          if (!job) {
            const existing = store.get(storeId(owner, repo, issue.number));
            await github.comment(owner, repo, issue.number, `isobot is already on this (${existing?.state.replace("_", " ") ?? "in progress"}${existing?.prNumber ? `, PR #${existing.prNumber}` : ""}).`);
            continue;
          }
          // Only when it's there: removing an absent label is a 404 Octokit logs on every build.
          if (hasLabel(issue, this.labels.failed)) await github.removeLabel(owner, repo, issue.number, this.labels.failed);
          await github.addLabels(owner, repo, issue.number, [this.labels.building]);
          if (!(await this.claim(job, baseline, undefined, approval?.event))) continue;
          await this.listenForNotes(job);
          const { release } = this.policyOf(owner, repo, kind);
          const extraSteps = [...(release.onMerge.length ? ["Release" as const] : []), ...(release.onShip.length ? ["Ship" as const] : [])];
          // "Blocked by #12" in the issue: claimed now, built once #12 is closed.
          if (await this.holdIfBlocked(job, issue, extraSteps)) {
            claimed.push(job);
            continue;
          }
          await this.feed(job, { phase: "queued", title: issue.title, extraSteps });
          claimed.push(job);
        } catch (error) {
          console.warn(`[discover] ${owner}/${repo}#${issue.number}: ${(error as Error).message}`);
        }
      }
      claimed.push(...await this.discoverLand(owner, repo));
    }
    return claimed;
  }

  /**
   * `isobot:land` on a pull request (one of yours, an agent session's, Dependabot's): isobot takes it over. The job is
   * keyed by the PR's own number and continues its branch as a revision, so it gets everything isobot's own PRs get:
   * the default branch merged in, the builder resolving conflicts and fixing checks, the reviewer, protected paths,
   * CI and the merge gates. Who may merge without you is decided by the PR's author, as for an issue.
   */
  private async discoverLand(owner: string, repo: string): Promise<Job[]> {
    const { github, store } = this.deps;
    const claimed: Job[] = [];
    if (this.builds === "parity") return claimed;
    let pulls: Issue[];
    try {
      pulls = await github.pullsWithLabel(owner, repo, this.labels.land);
    } catch (error) {
      console.warn(`[discover] ${owner}/${repo} land: ${(error as Error).message}`);
      return claimed;
    }
    for (const issue of pulls) {
      try {
        if (hasLabel(issue, this.labels.stop)) continue;
        if (this.missingDevices(owner, repo, "issue").length) continue;
        const refuse = async (why: string) => {
          await github.removeLabel(owner, repo, issue.number, this.labels.land);
          await github.comment(owner, repo, issue.number, why);
        };
        const approval = await github.labeled(owner, repo, issue.number, this.labels.land);
        const approver = approval?.by ?? null;
        if (!approver || !(await this.isTrusted(approver))) {
          await refuse(`isobot only takes over PRs its owner asks it to; \`${this.labels.land}\` was added by @${approver ?? "unknown"}.`);
          continue;
        }
        const pull = await github.pull(owner, repo, issue.number);
        if (pull.state !== "open" || pull.merged) { await github.removeLabel(owner, repo, issue.number, this.labels.land); continue; }
        if (!pull.headRef || (pull.headRepo && pull.headRepo.toLowerCase() !== `${owner}/${repo}`.toLowerCase())) {
          await refuse(`isobot can only land PRs whose branch is in this repository${pull.headRepo ? ` (this one is in ${pull.headRepo})` : ""}.`);
          continue;
        }
        const baseline = maxCommentId(await github.issueComments(owner, repo, issue.number));
        const job = store.enqueue(owner, repo, issue.number, issue.title);
        await github.removeLabel(owner, repo, issue.number, this.labels.land);
        if (!job) {
          const existing = store.get(storeId(owner, repo, issue.number));
          await github.comment(owner, repo, issue.number, `isobot is already on this (${existing?.state.replace("_", " ") ?? "in progress"}).`);
          continue;
        }
        store.update(job.id, { prNumber: issue.number, branch: pull.headRef, revising: true });
        await github.removeLabel(owner, repo, issue.number, this.labels.failed);
        await github.addLabels(owner, repo, issue.number, [this.labels.building]);
        const text = `🛬 isobot is taking this PR over: it brings \`${pull.headRef}\` up to date with the default branch, resolves conflicts, ` +
          `fixes failing checks, then reviews it and merges it if every gate passes (otherwise it leaves it to you with the reason). ` +
          `It keeps the PR's scope and its description. Add the \`${this.labels.stop}\` label at any time to stop.`;
        if (!(await this.claim(store.get(job.id)!, baseline, text, approval?.event))) continue;
        await this.listenForNotes(job);
        await this.feed(store.get(job.id)!, { phase: "queued", title: issue.title });
        claimed.push(store.get(job.id)!);
      } catch (error) {
        console.warn(`[discover] ${owner}/${repo}#${issue.number} land: ${(error as Error).message}`);
      }
    }
    return claimed;
  }

  /**
   * The devices the repo's builds need that this runner never boots (its deviceBudget for them is 0). Such work
   * is left for a runner that has them, instead of claimed and failed. Cloud builds use no Mac devices.
   */
  missingDevices(owner: string, repo: string, kind: JobKind, onMac = false): Platform[] {
    const policy = this.policyOf(owner, repo, kind);
    const devices = this.deps.devices;
    if ((policy.executor === "cloudflare" && !onMac) || !devices?.boots) return [];
    const missing = platformsOf(policy.devices).filter(platform => !devices.boots!(platform));
    if (missing.length) {
      const key = `${owner}/${repo}:${missing.join(",")}`;
      if (!this.toldMissing.has(key)) {
        this.toldMissing.add(key);
        console.log(`[discover] ${owner}/${repo}: needs ${missing.join(" and ")} devices this runner doesn't boot; leaving its work to another runner`);
      }
    }
    return missing;
  }

  /** A job that took over an existing PR (`isobot:land`): it is keyed by the PR itself. */
  private isLanding(job: Job): boolean {
    return job.prNumber !== null && job.prNumber === job.number;
  }

  /**
   * Posts the claim comment with this runner's lease, then reads the issue again. Two runners that claimed the
   * same approval at once both see both leases; the earlier comment wins and the other backs off.
   *
   * A claim counts as a contender when it came after `baseline` (the comments this runner read before claiming)
   * or when it answers the same approval (`approval`, the label event's id, written into the claim). The second
   * matters when the other runner's claim lands before this one reads its baseline: the baseline then hides it,
   * and both runners won (vox.md#406, 2026-12-17: control and the MacBook built one PR side by side).
   */
  private async claim(job: Job, baseline: number, text = `🤖 isobot picked this up and is building it now. Add the \`${this.labels.stop}\` label at any time to stop.`, approval?: number): Promise<boolean> {
    const { github, store } = this.deps;
    const until = new Date(this.now().getTime() + LEASE_MS);
    // In the text, so a renewal (which rewrites the comment from the text) keeps it.
    if (approval !== undefined) text = `${text}\n${approvalMarker(approval)}`;
    const commentId = await github.comment(job.owner, job.repo, job.number, `${text}\n\n${leaseMarker(this.runnerId, until)}`);
    store.setCursor(leaseKey(job.id), JSON.stringify({ commentId, until: until.toISOString(), text }));
    store.setCursor(handOffKey(job.id), "");
    const comments = await github.issueComments(job.owner, job.repo, job.number);
    const sameApproval = new Set(approval === undefined ? [] : comments.filter(c => c.body.includes(approvalMarker(approval))).map(c => c.id));
    const contenders = liveLeases(comments, await this.ownLogins(), this.now())
      .filter(lease => lease.id > baseline || sameApproval.has(lease.id)).sort((a, b) => a.id - b.id);
    const winner = contenders[0];
    if (winner && winner.runner !== this.runnerId) {
      store.forget(job.id);
      store.setCursor(leaseKey(job.id), "");
      store.setCursor(handOffKey(job.id), "");
      store.event(job.id, "claim", `lost to ${winner.runner}`, { type: "claim", v: 1, runner: this.runnerId, outcome: "lost", holder: winner.runner });
      console.warn(`[discover] ${job.id}: runner ${winner.runner} claimed it first; leaving it to that runner`);
      return false;
    }
    store.event(job.id, "claim", this.runnerId, { type: "claim", v: 1, runner: this.runnerId, outcome: "won" });
    return true;
  }

  /**
   * Keeps this runner's claim leases alive while it holds the jobs; a runner that dies lets them lapse. Runs from
   * followUp() and on its own timer (main.ts), so a long pass of the loop never lets a live job's claim run out.
   */
  async renewLeases(): Promise<void> {
    if (this.renewing) return;
    this.renewing = true;
    try {
      await this.renewEach();
    } finally {
      this.renewing = false;
    }
  }

  private async renewEach(): Promise<void> {
    const { github, store } = this.deps;
    for (const job of store.inState(...HELD_STATES as Job["state"][])) {
      const raw = store.cursor(leaseKey(job.id));
      if (!raw) continue;
      try {
        const lease = JSON.parse(raw) as { commentId: number; until: string; text: string };
        if (Date.parse(lease.until) - this.now().getTime() > LEASE_RENEW_MS) continue;
        // Handed off (handOffQueued): drop it once another runner has it, and never claim it back.
        if (store.cursor(handOffKey(job.id))) {
          await this.stillOurs(job);
          continue;
        }
        // Lapsed (this Mac slept, or was off): another runner may have taken the issue over meanwhile. A running
        // build finds out itself before it pushes or merges.
        if (Date.parse(lease.until) <= this.now().getTime() && !(await this.stillOurs(job, { forget: !this.running.has(job.id) }))) continue;
        const until = new Date(this.now().getTime() + LEASE_MS);
        await github.updateComment(job.owner, job.repo, lease.commentId, `${lease.text}\n\n${leaseMarker(this.runnerId, until)}`);
        store.setCursor(leaseKey(job.id), JSON.stringify({ ...lease, until: until.toISOString() }));
      } catch (error) {
        console.warn(`[lease] ${job.id}: couldn't renew: ${(error as Error).message}`);
      }
    }
  }

  /**
   * False when another runner took the issue over after this one's lease lapsed (its Mac slept or was switched
   * off): the job is dropped here (unless `forget` is false, for a build still running, which drops it itself).
   * A lease that hasn't run out can't have been taken over, so that costs no GitHub call.
   */
  private async stillOurs(job: Job, { forget = true } = {}): Promise<boolean> {
    const { github, store } = this.deps;
    if (!store.get(job.id)) return false;
    const raw = store.cursor(leaseKey(job.id));
    if (!raw) return true;
    const lease = JSON.parse(raw) as { commentId: number; until: string };
    if (Date.parse(lease.until) > this.now().getTime()) return true;
    let comments: IssueComment[];
    try {
      comments = await github.issueComments(job.owner, job.repo, job.number);
    } catch (error) {
      // Can't tell: carry on, as before leases could be taken over. The next check asks again.
      console.warn(`[lease] ${job.id}: couldn't check the claim: ${(error as Error).message}`);
      return true;
    }
    // Runners take a job over only once this lease has lapsed, so a real taker's lease runs at least LEASE_MS past it.
    // An earlier end is the claim that lost the race when both answered one approval: its comment stays on the issue.
    // Read as a taker, it made the winner drop jobs nobody else had (seven PRs, 2026-12-20 to 25).
    const takenFrom = Date.parse(lease.until) + LEASE_MS - LEASE_SKEW_MS;
    const taker = allLeases(comments, await this.ownLogins())
      .find(l => l.id > lease.commentId && l.runner !== this.runnerId && Date.parse(l.until) >= takenFrom);
    if (!taker) return true;
    if (forget) {
      store.event(job.id, "claim", `taken over by ${taker.runner}`, { type: "claim", v: 1, runner: this.runnerId, outcome: "superseded", holder: taker.runner });
      store.forget(job.id);
      store.setCursor(leaseKey(job.id), "");
      store.setCursor(handOffKey(job.id), "");
      console.warn(`[lease] ${job.id}: runner ${taker.runner} took it over while this one's claim had lapsed; dropping it here`);
    }
    return false;
  }

  /**
   * Issues (and `isobot:land` PRs) another runner claimed and then stopped renewing, because its Mac slept, went
   * offline or was switched off: once every claim on one has lapsed, this runner takes it over. An open PR is
   * continued from its pushed branch; anything that never got as far as a PR is built again from the start (its
   * work so far is on the other Mac). Two runners adopting at once settle it like any claim race.
   */
  async adoptLapsed(): Promise<Job[]> {
    const { github, store } = this.deps;
    const adopted: Job[] = [];
    const viewer = await this.ownLogins();
    for (const { owner, repo } of configuredRepos(this.deps.config)) {
      let candidates: { issue: Issue; pull: boolean }[];
      try {
        candidates = [
          ...(await github.issuesWithLabel(owner, repo, this.labels.building)).map(issue => ({ issue, pull: false })),
          ...(await github.pullsWithLabel(owner, repo, this.labels.building)).map(issue => ({ issue, pull: true })),
        ];
      } catch (error) {
        console.warn(`[adopt] ${owner}/${repo}: ${(error as Error).message}`);
        continue;
      }
      for (const { issue, pull } of candidates) {
        try {
          // A new approval goes through discover(); stop and cleanup mean nobody should build it.
          if ([this.labels.ready, this.labels.land, this.labels.stop, this.labels.cleanup].some(label => hasLabel(issue, label))) continue;
          if (this.isTrainIssue(owner, repo, issue)) continue;
          if (this.missingDevices(owner, repo, pull ? "issue" : this.kindOf(owner, repo, issue)).length) continue;
          const local = store.get(storeId(owner, repo, issue.number));
          // One this Mac handed off (on battery, or more than it had room for) and nobody took: it may take it back.
          const handedOff = local?.state === "queued" && Boolean(store.cursor(handOffKey(local.id)));
          if (local && !handedOff && [...HELD_STATES, "pr_open", "awaiting_ship"].includes(local.state)) continue;
          if (pull ? this.builds === "parity" : !(await this.mayClaim(issue))) continue;
          const comments = await github.issueComments(owner, repo, issue.number);
          const leases = allLeases(comments, viewer);
          const last = leases.at(-1);
          // No claim at all: not a runner's job (or one from before leases). A live one: its runner is on it.
          if (!last || leases.some(l => Date.parse(l.until) > this.now().getTime())) continue;
          // The branch the other runner built on (shared history): the title, and with it the slug, may have changed.
          const knownBranch = store.historyJob(storeId(owner, repo, issue.number))?.branch ?? null;
          if (handedOff) {
            store.forget(local!.id);
            store.setCursor(handOffKey(local!.id), "");
          }
          const job = store.enqueue(owner, repo, issue.number, issue.title, pull ? "issue" : this.kindOf(owner, repo, issue));
          if (!job) continue;
          let pr: PullRequest | null = null;
          if (pull) {
            pr = await github.pull(owner, repo, issue.number);
            if (pr.state !== "open" || pr.merged || !pr.headRef) { store.forget(job.id); continue; }
            store.update(job.id, { prNumber: issue.number, branch: pr.headRef, revising: true });
          } else {
            const branch = this.rememberTree(job.id, issue.body)?.branch ?? knownBranch ?? `isobot/${issue.number}-${slug(issue.title)}`;
            pr = await github.findPull(owner, repo, branch);
            if (pr?.state === "open" && !pr.merged) store.update(job.id, { prNumber: pr.number, branch, revising: true });
            else pr = null;
          }
          const minutes = Math.max(1, Math.round((this.now().getTime() - Date.parse(last.until)) / 60_000));
          // Its own claim: it offered the job to another runner (handOffQueued) and nobody took it.
          const own = last.runner === this.runnerId;
          const next = pr ? `continuing PR #${pr.number} from its pushed branch` : "building it again from the start";
          const text = (own ? `🤖 isobot has this and is ${pr ? next : "building it"}. `
            : `♻️ isobot's runner \`${last.runner}\` stopped renewing its claim on this ${minutes} min ago (its Mac is asleep, offline or switched off), ` +
              `so \`${this.runnerId}\` is taking it over${pr ? "," : " and"} ${next}. `) +
            `Add the \`${this.labels.stop}\` label at any time to stop.`;
          if (!(await this.claim(store.get(job.id)!, maxCommentId(comments), text))) continue;
          store.event(job.id, "claim", `took over from ${last.runner}`, { type: "claim", v: 1, runner: this.runnerId, outcome: "adopted", holder: last.runner });
          // The new claim replaces this runner's old one, so the issue doesn't collect them. A new comment, not an edit:
          // claim() settles races by which comment came first.
          if (own) await github.deleteComment(owner, repo, last.id).catch(error => console.warn(`[adopt] ${job.id}: couldn't remove the old claim: ${(error as Error).message}`));
          // Notes the last runner never acted on (a PR pursuit round it was queued for) are still to do here.
          const position = notesRead(comments.find(c => c.id === last.id)?.body ?? "");
          if (position && store.cursor(`notes-since:${job.id}`) === null) store.setCursor(`notes-since:${job.id}`, position.since);
          await this.listenForNotes(job);
          if (position) store.setCursor(`notes-read:${job.id}`, position.read);
          // The last runner may have been waiting on other issues, not building.
          if (!pr && await this.holdIfBlocked(store.get(job.id)!, issue)) {
            adopted.push(store.get(job.id)!);
            continue;
          }
          await this.feed(store.get(job.id)!, { phase: "queued", title: issue.title, detail: `Taken over from \`${last.runner}\`` });
          adopted.push(store.get(job.id)!);
        } catch (error) {
          console.warn(`[adopt] ${owner}/${repo}#${issue.number}: ${(error as Error).message}`);
        }
      }
    }
    return adopted;
  }

  /**
   * PRs another runner opened and then left behind when its Mac went away for longer than AWAY_MS. Only the runner
   * that owns a job follows its PR up (followUp()), so without this they wait in the queue until that Mac is back,
   * even after they merged. `lastSeen` is each runner's last heartbeat (ms; the watchdog's status), and a runner
   * missing from it counts as away. The PR decides:
   * - merged or closed: the shared history says so, from this runner's copy. What the merge still has to do (its
   *   release, the content publish) stays with the other runner, which does it when it's back.
   * - still open: this runner takes the job over (`pr_open`, with a claim comment), so your notes on it, PR pursuit
   *   and the PR sweep reach it again. A job that was waiting for CI waits for you or for pursuit here: its CI
   *   wait lived on the other Mac.
   * The control container's PRs move after CONTROL_AWAY_MS, merged ones too: on standby it may not be back to finish
   * them. The other runner drops its copy when it's back (followUp(), renewEach()).
   */
  async adoptAwayPrs(lastSeen: Record<string, number>): Promise<{ adopted: string[]; reconciled: string[] }> {
    const { github, store } = this.deps;
    const result = { adopted: [] as string[], reconciled: [] as string[] };
    const now = this.now().getTime();
    for (const job of store.historyInState("pr_open", "awaiting_ci")) {
      if (job.runner === null || job.runner === this.runnerId || job.prNumber === null) continue;
      // A job waiting for CI keeps the long wait: taken over, it would lose that wait.
      const control = job.runner === CONTROL_RUNNER_ID && job.state === "pr_open";
      const limit = control ? CONTROL_AWAY_MS : AWAY_MS;
      if (now - (lastSeen[job.runner] ?? 0) <= limit || now - Date.parse(job.updatedAt) < limit) continue;
      try {
        const pr = await github.pull(job.owner, job.repo, job.prNumber);
        if (control && (pr.merged || pr.state === "closed")) {
          // Nobody else will do what its merge still needs (the content publish): followUp() here sees it and does.
          store.adoptPeerJob(job, "pr_open");
          store.event(job.id, "claim", `took over from ${job.runner}`, { type: "claim", v: 1, runner: this.runnerId, outcome: "adopted", holder: job.runner });
          result.adopted.push(job.id);
          continue;
        }
        if (pr.merged || pr.state === "closed") {
          const state = pr.merged ? "merged" : "closed";
          store.adoptPeerJob(job, state);
          // The publish is that runner's, with the release (see above).
          if (job.kind === "content") store.setCursor(`content:published:${job.id}`, `left to ${job.runner}`);
          store.event(job.id, "reconciled", `${job.runner} has been away; PR #${job.prNumber} was ${state} on GitHub`);
          result.reconciled.push(job.id);
          continue;
        }
        const issue = await github.issue(job.owner, job.repo, job.number);
        if ([this.labels.stop, this.labels.cleanup].some(label => hasLabel(issue, label))) continue;
        const comments = await github.issueComments(job.owner, job.repo, job.number);
        const hours = Math.round((now - (lastSeen[job.runner] ?? Date.parse(job.updatedAt))) / 3_600_000);
        const local = store.adoptPeerJob(job, "pr_open");
        const text = `♻️ isobot's runner \`${job.runner}\` ${control ? "is on standby or offline" : `hasn't been seen for ${hours} h`}, so \`${this.runnerId}\` follows PR #${job.prNumber} now: ` +
          `your notes on it reach isobot again. Add the \`${this.labels.stop}\` label at any time to stop.`;
        if (!(await this.claim(local, maxCommentId(comments), text))) continue;
        store.event(job.id, "claim", `took over from ${job.runner}`, { type: "claim", v: 1, runner: this.runnerId, outcome: "adopted", holder: job.runner });
        // Notes you left while that runner was away are fresh here: read from its last comment on.
        const read = String(comments.filter(c => c.body.includes(RUNNER_MARKER)).at(-1)?.id ?? maxCommentId(comments));
        if (store.cursor(`notes-since:${job.id}`) === null) store.setCursor(`notes-since:${job.id}`, read);
        store.setCursor(`notes-read:${job.id}`, read);
        store.setCursor(`notes-warned:${job.id}`, read);
        result.adopted.push(job.id);
      } catch (error) {
        console.warn(`[adopt-away] ${job.id}: ${(error as Error).message}`);
      }
    }
    return result;
  }

  /**
   * Gives up this runner's claims at once (`runner handback`, when a Mac is switched off with work unfinished), so
   * another runner takes the issues over on its next pass instead of after the lease runs out. The local jobs stay:
   * if nobody has taken one by the time this Mac is back, it carries on with it.
   */
  async handBack(): Promise<string[]> {
    const { github, store } = this.deps;
    const given: string[] = [];
    const past = new Date(this.now().getTime() - 1000);
    for (const job of store.inState(...HELD_STATES as Job["state"][])) {
      const raw = store.cursor(leaseKey(job.id));
      if (!raw) continue;
      try {
        const lease = JSON.parse(raw) as { commentId: number; until: string; text: string };
        await github.updateComment(job.owner, job.repo, lease.commentId, `${lease.text}\n\n${leaseMarker(this.runnerId, past)}${this.notesPosition(job.id)}`);
        store.setCursor(leaseKey(job.id), JSON.stringify({ ...lease, until: past.toISOString() }));
        store.event(job.id, "claim", "handed back", { type: "claim", v: 1, runner: this.runnerId, outcome: "handed_back" });
        given.push(job.id);
      } catch (error) {
        console.warn(`[lease] ${job.id}: couldn't hand it back: ${(error as Error).message}`);
      }
    }
    return given;
  }

  /**
   * On a runner that doesn't build (ISOBOT_BUILDS=off): its claimed jobs that need a build again (a note on a PR
   * waiting for you, `runner verify`, a retry) go to the runners that do. Without this they'd wait here forever:
   * this runner keeps its claims alive, and takeover (adoptLapsed) only looks at lapsed claims on `isobot:building`
   * issues. The issue gets that label and a lapsed claim; the local job stays (renewEach no longer renews it) until
   * the taker's claim shows up, then it is dropped as taken over.
   */
  async handOffQueued(battery = false): Promise<string[]> {
    const { github, store } = this.deps;
    const given: string[] = [];
    const past = new Date(this.now().getTime() - 1000);
    // Parity builds waiting here behind this Mac's limit, never started: another Mac may have room now.
    let waiting = this.macParityHeld((job) => job.state !== "queued" || !this.fresh(job));
    for (const job of store.inState("queued")) {
      if (this.running.has(job.id) || store.cursor(handOffKey(job.id))) continue;
      // Right after a restart nobody may be building these: handed off then, the whole queue came back minutes later
      // with a new comment on every issue (454 comments on 127 issues, 2026-12-27 to 2027-01-01).
      if (!this.onMac(job) && !this.takes(job) && this.deps.buildsSettled?.() === false) continue;
      if (this.takes(job) && !(this.onMac(job) && battery)) {
        if (!this.onMac(job) || !this.fresh(job)) continue;
        // One the token budget holds goes back too, so it doesn't keep this Mac from work that may start.
        if (!this.budgetHolds(job) && ++waiting <= this.parityLimit) continue;
      }
      const raw = store.cursor(leaseKey(job.id));
      if (!raw) continue;
      try {
        const lease = JSON.parse(raw) as { commentId: number; until: string; text: string };
        await github.addLabels(job.owner, job.repo, job.number, [this.labels.building]);
        await github.removeLabel(job.owner, job.repo, job.number, this.labels.review).catch(() => undefined);
        await github.updateComment(job.owner, job.repo, lease.commentId, `${lease.text}\n\n${leaseMarker(this.runnerId, past)}${this.notesPosition(job.id)}`);
        store.setCursor(leaseKey(job.id), JSON.stringify({ ...lease, until: past.toISOString() }));
        store.setCursor(handOffKey(job.id), past.toISOString());
        store.event(job.id, "claim", this.onMac(job) ? "handed off to a Mac with room for it" : "handed off: this runner doesn't build", { type: "claim", v: 1, runner: this.runnerId, outcome: "handed_back" });
        given.push(job.id);
      } catch (error) {
        console.warn(`[lease] ${job.id}: couldn't hand it off: ${(error as Error).message}`);
      }
    }
    return given;
  }

  /** Whether every queued job here with a claim has been handed off (handOffQueued): nothing is left to start. */
  handedOff(): boolean {
    const { store } = this.deps;
    return store.inState("queued").every(job => !store.cursor(leaseKey(job.id)) || Boolean(store.cursor(handOffKey(job.id))));
  }

  /** For a claim given up: how far this runner read the owner's notes, so the next one acts on the rest. */
  private notesPosition(id: string): string {
    const [since, read] = ["since", "read"].map(name => this.deps.store.cursor(`notes-${name}:${id}`));
    return since && read ? `\n<!-- isobot:notes since=${since} read=${read} -->` : "";
  }

  private get builds(): Builds {
    const { builds } = this.deps;
    return typeof builds === "function" ? builds() : builds ?? "on";
  }

  private get parityLimit(): number { return this.deps.config.parity?.maxBuilds ?? Infinity; }

  /** A job this Mac builds itself, not in a cloud sandbox (config.parity.executor, placeParity). */
  private onMac(job: Pick<Job, "id">): boolean {
    return this.deps.config.parity?.executor === "mac" && this.deps.store.cursor(placeKey(job.id)) === "mac";
  }

  /** Whether this runner builds the job: the Macs' parity builds on a Mac, everything else where ISOBOT_BUILDS is on. */
  private takes(job: Pick<Job, "id">): boolean {
    return this.onMac(job) ? Boolean(this.deps.mac) && this.builds !== "off" : this.builds === "on";
  }

  /** Queued and never built: moving it to another runner loses nothing. */
  private fresh(job: Job): boolean {
    return job.attempts === 0 && job.prNumber === null && !this.deps.store.cursor(checkpointKey(job.id));
  }

  /** A queued job the token budget won't let start now (startQueued has the same rule: a revision always starts). */
  private budgetHolds(job: Pick<Job, "id" | "state" | "revising">): boolean {
    return job.state === "queued" && !job.revising && this.deps.budget?.allows(job) === false;
  }

  /** The Macs' parity jobs this runner builds or could start: not the handed-off ones, nor those the budget holds. */
  private macParityHeld(counts: (job: Job) => boolean = () => true): number {
    return this.deps.store.inState("queued", "building")
      .filter(job => this.onMac(job) && !this.deps.store.cursor(handOffKey(job.id)) && !this.budgetHolds(job) && counts(job)).length;
  }

  /**
   * `parity.executor: "mac"` covers the issues isobot's own audit wrote. A title is anyone's to type, so the author
   * decides: anyone else's issue builds where its repository's policy says, in the cloud sandbox.
   */
  private async macParity(issue: Pick<Issue, "title" | "author">): Promise<boolean> {
    return this.deps.config.parity?.executor === "mac" && isParityJob(issue) && isOneOf(issue.author, await this.ownLogins());
  }

  /**
   * Whether this runner may claim the issue now. A Mac claims a parity build only when it could start it, so one
   * that's busy, on battery or asleep doesn't sit on a queue another Mac could work through.
   */
  private async mayClaim(issue: Issue): Promise<boolean> {
    if (!(await this.macParity(issue))) return this.builds === "on";
    if (!this.deps.mac || this.builds === "off" || this.macParityHeld() >= this.parityLimit) return false;
    if (this.deps.slots && this.deps.slots(this.localJobs) <= this.localJobs) return false;
    if (this.missingDevices(issue.owner, issue.repo, "issue", true).length) return false;
    if (this.deps.budget?.allows({ id: storeId(issue.owner, issue.repo, issue.number) }) === false) return false;
    this.deps.store.setCursor(placeKey(storeId(issue.owner, issue.repo, issue.number)), "mac");
    return true;
  }

  /**
   * Settles where each queued parity job builds, before anything starts: new ones, and the ones claimed before
   * `parity.executor` was set (a revision of an open PR moves too, continuing its pushed branch). An interrupted cloud
   * build with work kept in its sandbox finishes there first.
   */
  async placeParity(): Promise<void> {
    const { store, github } = this.deps;
    if (this.deps.config.parity?.executor !== "mac") return;
    for (const job of store.inState("queued")) {
      if (!isParityJob(job) || this.running.has(job.id) || store.cursor(placeKey(job.id)) || store.cursor(checkpointKey(job.id))) continue;
      try {
        const mac = await this.macParity(await github.issue(job.owner, job.repo, job.number));
        // The builder's session lives in the cloud sandbox: a Mac starts a new one from the job's history.
        if (mac && job.sessionId) store.update(job.id, { sessionId: null });
        store.setCursor(placeKey(job.id), mac ? "mac" : "policy");
      } catch (error) {
        console.warn(`[parity] ${job.id}: couldn't tell where it builds: ${(error as Error).message}`);
      }
    }
  }

  /** False while nobody knows yet whether a parity job is a Mac's (GitHub didn't answer placeParity): it waits a pass. */
  private placed(job: Job): boolean {
    const { store } = this.deps;
    return this.deps.config.parity?.executor !== "mac" || Boolean(store.cursor(placeKey(job.id)) || store.cursor(checkpointKey(job.id)));
  }

  /** Whether handOffQueued may have something to give: this runner builds only some work, or a Mac's parity jobs wait. */
  handsOff(battery: boolean): boolean {
    return this.builds !== "on" || (this.deps.config.parity?.executor === "mac" && (battery || !this.deps.mac || this.macParityHeld() > this.parityLimit
      || this.deps.store.inState("queued").some(job => this.onMac(job) && this.budgetHolds(job) && !this.deps.store.cursor(handOffKey(job.id)))));
  }

  /** Parks a claimed job whose issue names open blockers until they close (blockedFollowUp); false when nothing blocks it. */
  private async holdIfBlocked(job: Job, issue: Issue, extraSteps?: ("Release" | "Ship")[]): Promise<boolean> {
    const { github, store } = this.deps;
    const blockers = await this.openBlockers(issue);
    if (!blockers.length) return false;
    store.update(job.id, { state: "blocked" });
    store.schedule(job.id, "blocked", new Date(this.now().getTime() + BLOCKED_POLL_MS), { on: blockers }, this.now());
    store.event(job.id, "blocked", blockers.join(", "), { type: "blocked", v: 1, on: blockers });
    await github.comment(job.owner, job.repo, issue.number, `⛓ Waiting on ${blockers.join(", ")}. isobot builds this once ${blockers.length === 1 ? "it's" : "they're all"} closed.`);
    await this.feed(store.get(job.id)!, { phase: "blocked", title: issue.title, ...(extraSteps ? { extraSteps } : {}), detail: `Waiting on ${blockers.join(", ")}` });
    return true;
  }

  /** The issues named in "Blocked by" / "Depends on" lines of the issue that are still open, as `#12` or `owner/repo#12`. */
  private async openBlockers(issue: Issue): Promise<string[]> {
    const open: string[] = [];
    for (const ref of parseBlockers(issue.body, issue.owner, issue.repo)) {
      if (ref.owner === issue.owner.toLowerCase() && ref.repo === issue.repo.toLowerCase() && ref.number === issue.number) continue;
      const name = ref.owner === issue.owner.toLowerCase() && ref.repo === issue.repo.toLowerCase() ? `#${ref.number}` : `${ref.owner}/${ref.repo}#${ref.number}`;
      try {
        if ((await this.deps.github.issue(ref.owner, ref.repo, ref.number)).state === "open") open.push(name);
      } catch {
        open.push(`${name} (isobot can't read it)`);
      }
    }
    return open;
  }

  /** A content-train issue (content label) in a repo with a site; everything else is ordinary work. */
  kindOf(owner: string, repo: string, issue: Pick<Issue, "labels">): JobKind {
    return hasLabel(issue, this.labels.content) && policyFor(this.deps.config, `${owner}/${repo}`).content ? "content" : "issue";
  }

  /** The repo's policy, or the site's content policy for content-train work. */
  policyOf(owner: string, repo: string, kind: JobKind): RepoPolicy {
    const policy = policyFor(this.deps.config, `${owner}/${repo}`);
    return kind === "content" && policy.content ? contentPolicy(policy) : policy;
  }

  /** A job's policy: its repository's, except that the Macs' parity builds run on this Mac. */
  private jobPolicy(job: Pick<Job, "id" | "owner" | "repo" | "kind">): RepoPolicy {
    const policy = this.policyOf(job.owner, job.repo, job.kind);
    return this.onMac(job) && this.deps.mac ? { ...policy, executor: "local" } : policy;
  }

  /**
   * Starts queued jobs up to the concurrency limits. Local builds share this Mac's slots (the governor's, or
   * config.maxConcurrentJobs), with content work capped at content.maxConcurrentJobs. Cloud builds (`executor:
   * "cloudflare"`) run in their own Container and use next to nothing here, so they don't take the Mac's slots: they
   * start whenever they're queued, one content job and one issue job at a time per repository (two posts to one site
   * would edit the same shared files, but a fix shouldn't wait out a post that may take two hours), up to
   * config.maxCloudJobs in all as a cost backstop. Parity builds, here or in the cloud, stop at
   * config.parity.maxBuilds; one that's held leaves its repository free for other work. Returns the promises for the jobs it started.
   */
  startQueued(): Promise<void>[] {
    const started: Promise<void>[] = [];
    if (this.deps.store.pausedUntil()) return started;
    const { budget } = this.deps;
    const contentLimit = (this.deps.config.content?.maxConcurrentJobs ?? 1) + (budget?.extraContentSlot() ? 1 : 0);
    const cloudLimit = this.deps.config.maxCloudJobs ?? DEFAULT_MAX_CLOUD_JOBS;
    const lanes = [...this.lanes.values()];
    let local = lanes.filter(lane => !lane.cloud).length;
    let localContent = lanes.filter(lane => !lane.cloud && lane.content).length;
    let cloud = lanes.filter(lane => lane.cloud).length;
    // One cloud lane per repository and kind: content posts queue behind each other, fixes behind each other.
    const cloudKey = (lane: Lane) => `${lane.repo} ${lane.content ? "content" : "issue"}`;
    const cloudRepos = new Set(lanes.filter(lane => lane.cloud).map(cloudKey));
    const parityLimit = this.parityLimit;
    let parity = lanes.filter(lane => lane.parity).length;
    const slots = this.deps.slots ? this.deps.slots(local) : this.deps.config.maxConcurrentJobs;
    const runnable = this.deps.store.runnable();
    for (const job of this.deps.startOrder ? this.deps.startOrder(runnable) : runnable) {
      // Another runner's to build, or already offered to one.
      if (this.running.has(job.id) || !this.takes(job) || this.deps.store.cursor(handOffKey(job.id))) continue;
      const lane = this.laneOf(job);
      if (lane.parity && (parity >= parityLimit || !this.placed(job))) continue;
      if (lane.cloud) {
        if (cloud >= cloudLimit || cloudRepos.has(cloudKey(lane))) continue;
        cloud++;
        cloudRepos.add(cloudKey(lane));
      } else {
        if (local >= slots) continue;
        // Local builds run on the Claude subscription: the budget may hold this severity for more urgent work.
        // A revision always starts: the owner is waiting on it.
        if (budget && !job.revising && !budget.allows(job)) continue;
        // Content work takes its own few slots, so a day of posts never holds up app builds.
        if (lane.content && localContent >= contentLimit) continue;
        local++;
        if (lane.content) localContent++;
      }
      if (lane.parity) parity++;
      this.running.add(job.id);
      this.lanes.set(job.id, lane);
      const build = budget ? withUsage(budget.scope(job), () => this.build(job)) : this.build(job);
      started.push(build.finally(() => { this.running.delete(job.id); this.lanes.delete(job.id); }));
    }
    return started;
  }

  /** Where a job builds: a cloud sandbox (when the runner has one and the policy asks for it) or this Mac. */
  private laneOf(job: Job): Lane {
    const policy = this.jobPolicy(job);
    return { cloud: policy.executor === "cloudflare" && !!this.deps.cloud, content: job.kind === "content", parity: isParityJob(job), repo: `${job.owner}/${job.repo}`.toLowerCase() };
  }

  /** Builds running on this Mac, for the governor: cloud builds don't count. */
  get localJobs(): number {
    return [...this.lanes.values()].filter(lane => !lane.cloud).length;
  }

  get activeJobs(): string[] {
    return [...this.running];
  }

  /**
   * After a restart (or crash), before workspaces are cleared: each interrupted build's work is committed
   * and kept, and the job queued to pick up where it was: the builder session resumes, or checks and review
   * run again on its work. A build with nothing on disk starts over.
   */
  async recover(): Promise<void> {
    const { store } = this.deps;
    for (const job of store.inState("building")) {
      let checkpoint: Checkpoint | null = null;
      let lost = "";
      try {
        checkpoint = await this.salvage(job);
      } catch (error) {
        lost = (error as Error).message.split("\n")[0].slice(0, 300);
        console.warn(`[recover] ${job.id}: couldn't keep its work: ${(error as Error).message}`);
      }
      store.setCursor(checkpointKey(job.id), checkpoint ? JSON.stringify(checkpoint) : "");
      store.setCursor(progressKey(job.id), "");
      store.update(job.id, { state: "queued" });
      // Why work was lost goes in the timeline: a Container's log is gone after its restart.
      store.event(job.id, "interrupted", checkpoint ? `kept ${checkpoint.sha.slice(0, 12)} (${checkpoint.stage})`
        : lost ? `couldn't keep its work (${lost}); starts over` : "nothing to keep; starts over");
    }
  }

  /** The job's executor, or null when it can't be made (a cloud repository on a runner without a build sandbox). */
  private executorOrNull(job: Job): Executor | null {
    try { return this.executor(job); } catch { return null; }
  }

  /** This Mac (deps.repo, builder, sandboxed checks), or a Cloudflare build sandbox when the policy says so. */
  private executor(job: Job, policy = this.jobPolicy(job)): Executor {
    if (policy.executor === "cloudflare") {
      const cloud = this.deps.cloud;
      if (!cloud) throw new Error("this repository builds on Cloudflare (`executor: \"cloudflare\"`), but the runner has no build sandbox: set ISOBOT_SANDBOX_URL and ISOBOT_SANDBOX_TOKEN");
      return { remote: true, repo: cloud.repo(job.owner, job.repo), builder: this.deps.builderFor?.(job, true) ?? cloud.builder, checks: cloud.checks };
    }
    return {
      remote: false, repo: this.deps.repo(job.owner, job.repo), builder: this.deps.builderFor?.(job, false) ?? this.deps.builder,
      // Checks run builder-written code, so always sandboxed.
      checks: (cwd, commands, options) => this.deps.checks(cwd, commands, { timeoutMs: options.timeoutMs, env: options.env, sandbox: true }),
    };
  }

  private async salvage(job: Job): Promise<Checkpoint | null> {
    if (!job.branch) return null;
    const raw = this.deps.store.cursor(progressKey(job.id));
    const repo = raw ? this.executor(job).repo : this.executorOrNull(job)?.repo;
    // A restart leaves a cloud build's commands running in its sandbox. Stop them first, even when there's nothing to
    // keep: a clone or checkout that finishes after this runner is gone races the next attempt's setup, and once left
    // a workspace without its base file (vox.md#414, a control deploy 90 s into the build).
    await repo?.interrupt?.(job.branch).catch(error => console.warn(`[recover] ${job.id}: couldn't stop its sandbox commands: ${(error as Error).message}`));
    if (!raw || !repo) return null;
    const progress = JSON.parse(raw) as Progress;
    if (!(await repo.hasWorkspace(job.branch))) return null;
    const dir = repo.workspacePath(job.branch);
    await repo.commitPending(dir, "WIP: interrupted by a runner restart");
    const sha = await repo.capture(dir, job.branch);
    // A local resume starts from a fresh clone: the builder's PR description (prDescription.ts) would be gone.
    const description = await repo.prDescription?.(dir).catch(() => null);
    return { ...progress, ...(description ? { description } : {}), sha };
  }

  private setProgress(id: string, progress: Progress | null): void {
    this.deps.store.setCursor(progressKey(id), progress ? JSON.stringify(progress) : "");
  }

  /**
   * Work the owner asked for: the auto label, added by the runner's own account. Only that account can
   * apply it meaningfully (the owner by hand, or the runner for the owner's Vox.md notes), so a
   * collaborator or bot adding it changes nothing.
   */
  async ownerOriginated(issue: Issue): Promise<boolean> {
    if (!hasLabel(issue, this.labels.auto)) return false;
    const by = await this.deps.github.labeledBy(issue.owner, issue.repo, issue.number, this.labels.auto);
    return Boolean(by) && isOneOf(by!, await this.ownLogins());
  }

  private async isTrusted(login: string): Promise<boolean> {
    const viewer = await this.ownLogins();
    return isOneOf(login, [...viewer, ...(this.deps.config.trustedAuthors ?? [])]);
  }

  /** Whether work written by `login` may merge without you: trusted accounts, plus `trustedPrAuthors` (e.g. Dependabot). */
  private async isTrustedAuthor(login: string): Promise<boolean> {
    return isOneOf(login, this.deps.config.trustedPrAuthors ?? []) || await this.isTrusted(login);
  }

  /** Builds the task text from the issue, preferring isobot's own vetted proposal over a reporter's raw text. */
  async taskFor(issue: Issue): Promise<TaskSource> {
    const viewer = await this.ownLogins();
    const comments: IssueComment[] = await this.deps.github.issueComments(issue.owner, issue.repo, issue.number);
    const proposal = comments.filter(c => isOneOf(c.author, viewer) && isProposalComment(c.body)).at(-1);
    const kind = this.kindOf(issue.owner, issue.repo, issue);
    const policy = this.policyOf(issue.owner, issue.repo, kind);
    let task = buildTask(proposal ? { ...issue, body: proposal.body } : issue, policy);
    if (kind === "content") {
      // The research's private evidence (Search Console figures) never goes on the public issue.
      const evidence = this.deps.store.cursor(contentEvidenceKey(issue.owner, issue.repo, issue.number));
      const paths = `## Files this content may change\nAnything else keeps it from publishing:\n${(policy.allowedPaths ?? []).map(glob => `- \`${glob}\``).join("\n")}`;
      task = [task, CONTENT_BUILD_RULES, paths, ...(evidence ? ["## Private research evidence (keep out of the repository, commits and PR)", evidence] : [])].join("\n\n");
    }
    // A security audit finding: its rules, and on a public repository the details the issue leaves out.
    const security = securityTask(issue.body, this.deps.store);
    if (security) task = [task, security].join("\n\n");
    // A site audit finding: how to bring every page, locale and test in line.
    const siteAudit = siteAuditTask(issue.body);
    if (siteAudit) task = [task, siteAudit].join("\n\n");
    // A parity audit drift: build the feature the other platform has, the target platform's way.
    const parity = parityTask(issue.body);
    if (parity) task = [task, parity].join("\n\n");
    // A repeated check failure: confirm the cause first, and never loosen the check.
    const failureReview = failureReviewTask(issue.body);
    if (failureReview) task = [task, failureReview].join("\n\n");
    // What earlier failed checks taught isobot about this repository.
    const lessons = kind === "content" ? null : lessonsTask(this.deps.store, `${issue.owner}/${issue.repo}`);
    if (lessons) task = [task, lessons].join("\n\n");
    // A growth bet: build that one change, so its effect can be measured.
    const growth = growthTask(issue.body);
    if (growth) task = [task, growth].join("\n\n");
    // An experiment decision or design: build exactly that, inside the app's experiment bounds.
    const experiment = experimentTask(issue.body);
    if (experiment) task = [task, experiment].join("\n\n");
    // Other issues in the repository, so a builder can say this one is a duplicate (issueHygiene.ts). Content isn't
    // duplicated work, and a lookup that fails just leaves the list out.
    if (kind !== "content") {
      const others = await relatedIssues(this.deps.github, issue.owner, issue.repo, this.now(), issue.number).catch(() => []);
      const section = relatedSection(others);
      if (section) task = [task, section].join("\n\n");
    }
    const fingerprint = createHash("sha256").update(`${issue.title}\n${issue.body}\n${proposal?.body ?? ""}`).digest("hex");
    // A stranger's issue that isobot's own proposal replaced, and that isobot itself approved as small,
    // builds from the vetted proposal, so it may go as far as the owner's own work.
    const vetted = Boolean(proposal) && await this.ownerOriginated(issue);
    return { task, trusted: vetted || await this.isTrustedAuthor(issue.author), author: issue.author, fingerprint };
  }

  /**
   * Private evidence the issue points at (evidence.ts), read fresh for each build. Never throws: a build without
   * evidence is what isobot did before. The timeline records what was found, never its content.
   */
  private async evidenceFor(job: Job, issue: Issue): Promise<Evidence | null> {
    if (!this.deps.evidence) return null;
    try {
      const comments = await this.deps.github.issueComments(issue.owner, issue.repo, issue.number);
      // Only isobot's own and trusted accounts' text may point at a source; relayed outsider text never does, and
      // crash markers count only from isobot itself.
      const own = await this.ownLogins();
      const linkTexts: string[] = [];
      const crashTexts: string[] = [];
      for (const { author, body } of [{ author: issue.author, body: issue.body }, ...comments]) {
        if (body.includes(COMMUNITY_MARKER)) continue;
        if (isOneOf(author, own)) crashTexts.push(body);
        if (await this.isTrustedAuthor(author)) linkTexts.push(body);
      }
      const evidence = await gatherEvidence(this.deps.evidence, { repo: `${issue.owner}/${issue.repo}`, linkTexts, crashTexts });
      if (evidence) this.deps.store.event(job.id, "evidence", `read the report's sources: ${evidence.text.length} characters, ${evidence.files.length} image${evidence.files.length === 1 ? "" : "s"}`);
      return evidence;
    } catch (error) {
      this.deps.store.event(job.id, "evidence", `couldn't read the report's sources: ${(error as Error).message.slice(0, 200)}`);
      return null;
    }
  }

  /**
   * GitHub CI's errors for a build (ciErrors.ts), read fresh: the PR's head commit, and the Actions runs the issue
   * links to. Only links written by the owner, isobot or a workflow count, and a fork's run never does: a stranger
   * would otherwise choose the log a builder reads. Never throws.
   */
  private async ciErrorsFor(job: Job, issue: Issue, prSha: string | null, filesPlaced: boolean): Promise<{ text: string; files: EvidenceFile[] } | null> {
    const { github, store } = this.deps;
    try {
      const sources: { title: string; failures: CiFailure[] }[] = [];
      if (prSha && github.ciFailures) {
        const { failures } = await github.ciFailures(issue.owner, issue.repo, prSha);
        sources.push({ title: `On this PR, at commit ${prSha.slice(0, 12)} (before this round)`, failures });
      }
      if (github.runFailures && !this.isLanding(job)) {
        const written = [{ author: issue.author, body: issue.body }, ...await github.issueComments(issue.owner, issue.repo, issue.number)];
        const texts: string[] = [];
        for (const { author, body } of written) {
          if (author === "github-actions" || author === "github-actions[bot]" || await this.isTrustedAuthor(author)) texts.push(body);
        }
        for (const id of linkedRuns(issue.owner, issue.repo, texts)) {
          const run = await github.runFailures(issue.owner, issue.repo, id).catch(() => null);
          if (run) sources.push({ title: `Workflow run ${id}, linked from the issue, at commit ${run.sha.slice(0, 12)} (check whether the default branch still has it)`, failures: run.failures });
        }
      }
      const found = ciEvidence(sources, filesPlaced);
      if (found) store.event(job.id, "ci_errors", ciSummary(sources.flatMap(s => s.failures)));
      return found;
    } catch (error) {
      store.event(job.id, "ci_errors", `couldn't read GitHub CI's errors: ${(error as Error).message.slice(0, 200)}`);
      return null;
    }
  }

  /**
   * isobot's own accounts: the token's login, and with a GitHub App also the owner it acts for. They are one account
   * with a personal token; an App splits it into the owner (who approves) and the app's bot (which writes leases,
   * proposals and the owner's `auto` labels), and both keep the trust the single account had.
   */
  private async ownLogins(): Promise<string[]> {
    this.selves ??= await this.deps.github.identities();
    return this.selves;
  }

  async build(job: Job): Promise<void> {
    const { github, store } = this.deps;
    const policy = this.jobPolicy(job);
    let ex: Executor;
    try {
      ex = this.executor(job, policy);
    } catch (error) {
      return this.fail(job, error as Error);
    }
    const { repo, builder } = ex;
    const attempts = job.attempts + 1;
    if (attempts > MAX_ATTEMPTS) return this.fail(job, new Error(`gave up after ${MAX_ATTEMPTS} interrupted attempts`));
    // A revision continues the open PR's branch and builder session instead of starting over.
    const revising = job.revising && job.prNumber !== null && job.branch !== null;
    // Work a restart interrupted (recover()): it continues from its saved commit on the same branch.
    const savedCheckpoint = store.cursor(checkpointKey(job.id));
    let resume = savedCheckpoint ? JSON.parse(savedCheckpoint) as Checkpoint : null;
    store.setCursor(checkpointKey(job.id), "");
    this.setProgress(job.id, null);
    // Back from sleep, a queued job may have gone to another runner while this Mac was away.
    if (!(await this.stillOurs(job))) return;
    // The kept commit went with the disk it was kept on (a deploy replaced the control Container's): carry on from
    // the PR's branch, or start over, instead of failing on a commit nobody has (health-md#781, vox.md#406).
    if (resume && job.branch && repo.hasCommit && !(await repo.hasCommit(resume.sha, job.branch))) {
      store.event(job.id, "interrupted", `the kept commit ${resume.sha.slice(0, 12)} is gone (the runner's disk was replaced); ${revising ? "revises the PR from its branch" : "starts over"}`);
      resume = null;
    }
    // A Prompt Tree turn pushes its own deterministic branch (tree.ts); everything else isobot/<n>-<slug>.
    let branch = resume && job.branch ? job.branch : revising ? job.branch! : this.treeRef(job.id)?.branch ?? `isobot/${job.number}-${slug(job.title)}`;
    job = store.update(job.id, { state: "building", attempts, branch });
    let workspace: string | null = null;
    let lease: DeviceLease | null = null;
    // Screenshots and recordings of visible changes ($ISOBOT_MEDIA); both of the builder's sandboxes can write temp.
    // An interrupted build keeps the captures it already made.
    const mediaDir = resume?.media && existsSync(resume.media) ? resume.media : mkdtempSync(path.join(this.deps.mediaRoot ?? tmpdir(), "isobot-media-"));
    // A cloud builder can't write to this Mac, so it captures nothing.
    const builderMedia = ex.remote ? undefined : mediaDir;
    // The builder's latest committed work. A temporary problem after this point keeps it (see the catch below),
    // so the retry runs checks and review again instead of rebuilding from scratch.
    let committed: Checkpoint | null = null;
    try {
      const issue = await github.issue(job.owner, job.repo, job.number);
      if (hasLabel(issue, this.labels.stop)) return this.stop(job, issue);
      // The PR may have merged already: isobot merged it just before a restart, or you merged it while a
      // revision waited. Building again would open a second PR; carry on from the merge instead.
      let prSha: string | null = null;
      // The branch the PR merges into. Judged against the default branch instead, a PR into another branch would carry
      // everything that branch has: its tests, its protected files, its size (screentime.md#143 into `cloud`).
      let prBase: string | undefined;
      if (job.prNumber !== null) {
        const pr = await github.pull(job.owner, job.repo, job.prNumber);
        prSha = pr.headSha;
        if (pr.state === "open") prBase = pr.baseRef;
        if (pr.merged && pr.mergeCommitSha) return this.adoptMerge(job, pr, policy);
      }
      if (issue.state === "closed") return this.stop(job, issue);
      // A patch or minor dependency bump you landed: GitHub CI and the gates, without the builder (fastLand.ts).
      if (!resume && this.isLanding(job) && await this.fastLand(job, issue, policy, repo)) return;
      // A Prompt Tree turn builds on its parent's branch and its PR goes back there (never to main unless that's the base).
      const tree = this.rememberTree(job.id, issue.body);
      if (tree && !resume && !revising && branch !== tree.branch) job = store.update(job.id, { branch: branch = tree.branch });
      const source = await this.taskFor(issue);
      const defaultBranch = await github.defaultBranch(job.owner, job.repo);
      const base = tree?.base ?? prBase ?? defaultBranch;
      let mainSha = await repo.sync(defaultBranch);
      if (base !== defaultBranch) {
        try {
          mainSha = await repo.fetchBranch(base);
        } catch (error) {
          throw new Error(`the base branch \`${base}\` isn't on GitHub (was it merged and deleted?): ${(error as Error).message.slice(0, 300)}`);
        }
      }
      // Cloud builds run on Linux: no simulators or emulators (content falls back to tracing the source).
      // A lease boots nothing: each device boots when checks or the builder first need it (devices.ts).
      if (hasDevices(policy.devices) && this.deps.devices && !ex.remote) {
        let toldWaiting = false;
        lease = await this.deps.devices.lease(job.id, policy.devices, {
          onEvent: message => {
            store.event(job.id, "devices", message);
            // Waiting for a slot is worth a word once; boots and idle shutdowns stay in the timeline.
            if (message.startsWith("waiting for") && !toldWaiting) {
              toldWaiting = true;
              void this.deps.notifier.say(job, `⏳ ${message[0].toUpperCase()}${message.slice(1)}`).catch(() => undefined);
            }
          },
        });
      }
      const devices: JobDevices | undefined = lease ?? undefined;
      const timeoutMinutes = job.kind === "content" ? this.deps.config.builder.contentTimeoutMinutes : undefined;
      const notes = await this.takeNotes(job);
      // Everything the owner said since approving goes into the task, so the reviewer judges against it too.
      const landing = this.isLanding(job);
      // The reviewer judges a landed PR's whole change against what its author wrote, not just isobot's fixes.
      // What the issue only points at (a Discord thread's screenshots, a TestFlight tester's note), read privately.
      const evidence = landing ? null : await this.evidenceFor(job, issue);
      const sourceTask = evidence ? `${source.task}\n\n${evidenceSection(evidence, Boolean(repo.putEvidence))}` : source.task;
      const baseTask = withEarlier(landing ? `${LAND_TASK}\n\n${sourceTask}` : sourceTask, notes.earlier);
      let task = withNotes(baseTask, notes.all);
      // For the builder only: the reviewer judges the new commit, not the errors of the one before.
      const ciErrors = resume ? null : await this.ciErrorsFor(job, issue, revising ? prSha : null, Boolean(repo.putEvidence));
      const placeEvidence = async () => {
        const files = [...(evidence?.files ?? []), ...(ciErrors?.files ?? [])];
        if (!files.length || !repo.putEvidence || !workspace) return;
        await repo.putEvidence(workspace, files)
          .catch(error => store.event(job.id, "evidence", `couldn't put the evidence files in the workspace: ${(error as Error).message.slice(0, 200)}`));
      };
      // Earlier builds of this job (other runners', and ones a restart threw away), read before this build adds its own
      // events: a builder session that can't be resumed starts from them instead of from scratch (jobHistory.ts).
      const history = jobHistoryBrief(store, job.id);
      const seeded = seedReview(store, job.id);
      let run: AgentRun;
      let mainSummary = "";
      // The builder's own Summary for the PR (prDescription.ts), read after each round; null: its first summary.
      let description: string | null = null;
      const readDescription = async (): Promise<string | null> => {
        if (!repo.prDescription || !workspace) return null;
        return repo.prDescription(workspace).catch(error => {
          store.event(job.id, "pr_description", `couldn't read the builder's PR description: ${(error as Error).message.slice(0, 200)}`);
          return null;
        });
      };
      let baseSha: string;
      let noteRounds = 0;
      const sessionId = () => run?.sessionId ?? store.get(job.id)?.sessionId ?? null;
      /**
       * Every builder run. Its session id is chosen and saved before it starts, and the stage after, so a
       * restart in the middle resumes that session (recover()).
       */
      const builderStep = async (call: (ids: { sessionId: string | null; newSessionId: string }) => Promise<AgentRun>, from = sessionId()) => {
        const newSessionId = randomUUID();
        store.update(job.id, { sessionId: from ?? newSessionId });
        this.setProgress(job.id, { stage: "builder", summary: "", main: mainSummary, media: mediaDir });
        const result = await call({ sessionId: from, newSessionId });
        store.update(job.id, { sessionId: result.sessionId ?? from ?? newSessionId });
        const kept = await this.deps.keepSession?.(job, workspace!, result.sessionId ?? from ?? newSessionId, ex.remote).catch(() => null);
        if (kept) store.event(job.id, "session_kept", kept);
        mainSummary ||= result.summary;
        this.setProgress(job.id, { stage: "verify", summary: result.summary, main: mainSummary, media: mediaDir });
        return result;
      };
      if (resume) {
        baseSha = await repo.mergeBase(mainSha, resume.sha);
        workspace = await repo.createWorkspace(branch, resume.sha);
        await placeEvidence();
        mainSummary = resume.main;
        description = resume.description ?? null;
        // A local resume recreates the workspace: what the builder wrote goes back, so a resumed session finds it.
        if (description && repo.putPrDescription) {
          await repo.putPrDescription(workspace, description)
            .catch(error => store.event(job.id, "pr_description", `couldn't put the builder's PR description back: ${(error as Error).message.slice(0, 200)}`));
        }
        if (resume.retry) {
          await this.deps.notifier.say(job, `♻️ Trying again after a temporary problem (${resume.retry.slice(0, 200)}). Checks and review run again on the builder's work so far.`);
          run = { ok: true, sessionId: sessionId(), summary: resume.summary };
          this.setProgress(job.id, { stage: "verify", summary: resume.summary, main: mainSummary, media: mediaDir });
        } else if (resume.stage === "builder") {
          await this.feed(job, { phase: "implementing" }, "♻️ The runner restarted mid-build. The builder picks up where it left off.");
          run = await builderStep(ids => builder.revise({ cwd: workspace!, ...ids, history, task, feedback: "", devices, media: builderMedia, timeoutMinutes, resumed: true }));
        } else {
          await this.deps.notifier.say(job, "♻️ The runner restarted mid-build. Checks and review run again on the builder's work so far.");
          run = { ok: true, sessionId: sessionId(), summary: resume.summary };
          this.setProgress(job.id, { stage: "verify", summary: resume.summary, main: mainSummary, media: mediaDir });
        }
        store.event(job.id, "resumed", run.summary);
      } else if (revising) {
        const head = await repo.fetchBranch(branch);
        workspace = await repo.createWorkspace(branch, head);
        await placeEvidence();
        // Other PRs may have merged since this one was built. Bring the newest main in first, so the revision
        // is judged (and merges) against what is live now; GitHub runs no CI on a PR that conflicts.
        const conflicts = await repo.mergeMain(workspace, mainSha);
        baseSha = mainSha;
        if (conflicts.length) store.event(job.id, "main_conflict", conflicts.join(", "));
        await github.removeLabel(job.owner, job.repo, job.number, this.labels.review);
        await github.addLabels(job.owner, job.repo, job.number, [this.labels.building]);
        // A PR isobot is landing got its own comment when it was claimed.
        if (!landing || notes.fresh.length) {
          await github.comment(job.owner, job.repo, job.number, notes.fresh.length
            ? `🔁 isobot is revising PR #${job.prNumber} with your note. Add \`${this.labels.stop}\` to stop.`
            : ciErrors ? `🔁 isobot is fixing GitHub CI's errors on PR #${job.prNumber}. Add \`${this.labels.stop}\` to stop.`
            : `🔁 isobot is bringing PR #${job.prNumber} up to date with ${base}. Add \`${this.labels.stop}\` to stop.`);
        }
        await this.feed(job, { phase: "revising", notes: this.noteCount(job, notes.fresh.length) }, notes.fresh.length ? this.ackNotes(notes.fresh) : undefined);
        if (notes.fresh.length) noteRounds++;
        const grantedLate = store.cursor(`grant-late:${job.id}`);
        if (grantedLate) store.deleteCursor(`grant-late:${job.id}`);
        const request = notes.fresh.length ? noteFeedback(notes.fresh)
          : grantedLate ? lateGrantFeedback(JSON.parse(grantedLate) as string[])
          : landing ? LAND_FEEDBACK
          : "Re-read the task and the owner's follow-up notes, and make sure this branch satisfies all of them.";
        // In the feedback, not the task: a resumed session is only sent the feedback.
        const asked = ciErrors ? `${request}\n\n${ciErrors.text}` : request;
        run = await builderStep(ids => builder.revise({
          cwd: workspace!, ...ids, history, task, devices, media: builderMedia, timeoutMinutes,
          feedback: conflicts.length ? `${conflictFeedback(conflicts, base)}\n\n${asked}` : asked,
        }), job.sessionId);
        store.event(job.id, "revised", run.summary, { type: "builder", v: 1, round: "revise PR", ok: run.ok });
      } else {
        baseSha = mainSha;
        workspace = await repo.createWorkspace(branch, baseSha);
        await placeEvidence();
        await this.feed(job, { phase: "implementing" });
        run = await builderStep(ids => builder.implement({ cwd: workspace!, task: ciErrors ? `${task}\n\n${ciErrors.text}` : task, history, devices, media: builderMedia, timeoutMinutes, sessionId: ids.newSessionId }), null);
        store.event(job.id, "implemented", run.summary, { type: "builder", v: 1, round: "implement", ok: run.ok });
      }
      const commit = async (message: string) => {
        await repo.commitPending(workspace!, message);
        const captured = await repo.capture(workspace!, branch);
        description = (await readDescription()) ?? description;
        committed = { stage: "verify", sha: captured, summary: run.summary, main: mainSummary, media: mediaDir, ...(description ? { description } : {}) };
        return captured;
      };
      let sha = await commit(revising ? `Apply owner feedback for #${issue.number}` : `${issue.title} (#${issue.number})\n\nImplemented by isobot for ${issue.url}`);
      if (await repo.ahead(baseSha, sha) === 0) {
        committed = null;
        const said = run.summary || run.error || "";
        if (alreadyDone(said)) return this.closeAlreadyDone(job, said);
        const twin = await this.duplicateTarget(job, said);
        if (twin) return this.closeDuplicate(job, twin, said);
        return this.fail(job, new Error(`the builder made no changes.\n\nBuilder said:\n\n${quote(said || "(nothing)")}`), false);
      }
      // Whatever stopped a job device since the last run (an idle reaper, memory pressure) boots again first.
      const reviveDevices = async (): Promise<string[]> => {
        if (!lease?.revive) return [];
        const revived = await lease.revive();
        if (revived.length) {
          store.event(job.id, "devices_revived", revived.join("; "), { type: "devices_revived", v: 1, devices: revived });
          await this.deps.notifier.say(job, `🔌 A test device stopped during the job (${revived.join("; ")}). isobot booted it again.`);
        }
        return revived;
      };
      let deviceReruns = 0;
      // Only the devices the checks use boot for them (DeviceSpec `checks`), and stay marked in use while they run.
      const checkDevices = checkPlatforms(policy.devices, policy.checks);
      const runChecks = async (summary: string): Promise<CheckReport> => {
        await reviveDevices();
        await this.feed(job, { phase: "checking" }, `🔨 Builder:\n${quote(summary || "(no summary)", 15)}`);
        for (;;) {
          const checkRun = () => ex.checks(workspace!, policy.checks, { env: lease?.env, checksOn: policy.checksOn, ...(ex.remote && checkDevices.length ? { platforms: checkDevices } : {}) });
          const report = lease && checkDevices.length ? await lease.use(checkDevices, checkRun, { maxWaitMs: CHECKS_WAIT_MS }) : await checkRun();
          store.event(job.id, "checks", report.passed ? "passed" : "failed", checkEvent(report));
          await this.deps.notifier.say(job, checksLine(report));
          // A device that went away under the checks failed them, not the code: run them again on the revived
          // device instead of sending the builder to fix something that isn't broken.
          if (report.passed || !(await reviveDevices()).length) return report;
          if (++deviceReruns > MAX_DEVICE_RERUNS) {
            throw new TransientError(`the job's test devices kept stopping during checks (${deviceReruns} times)`);
          }
        }
      };

      // The PR describes the change itself; fix, review and note rounds are listed after it.
      const laterRounds: { label: string; summary: string }[] = [];
      let checks = await runChecks(run.summary);
      let review: Review | undefined;
      let fixRounds = 0;
      // The error a fix round left as it was without changing anything: another round would meet it again.
      let stuckOn: string | null = null;
      let evidenceRuns = 0;
      let reviewRounds = 0;
      let pathRounds = 0;
      // Each review sees the last one and the builder's answer, so rounds converge instead of starting over.
      // A rebuild starts from the job's last review, so its first round checks what was raised instead of starting over and
      // the stalled-confidence stop sees every earlier round, not only this build's (jobHistory.ts).
      let previous: PreviousReview | undefined = seeded.previous;
      const confidences: number[] = [...seeded.confidences];
      const limits = reviewLimits(this.deps.config);
      // The owner's REVIEW.md as on the base commit: the builder's branch can't rewrite its own review guidance.
      const guide = await this.reviewGuide(repo, baseSha);
      let lastReviewedSha: string | null = null;
      let security: SecurityReview | null = null;
      let securitySha: string | null = null;
      const preExisting = new Set<string>();
      let alarm: Alarm | null = null;
      // Device checks (deviceChecks.ts): the runner's own runs of the change's e2e tests, redone when the commit changes.
      let deviceRuns: DeviceRun[] = [];
      let deviceRunSha: string | null = null;
      let deviceRounds = 0;
      // A round after the review (its concerns, its device checks) that runs out of time: the commit the review saw
      // stands, the round's half-made edits go, no more rounds start, and the gate decides on that review, which
      // leaves what's still open to the owner. Failing the job threw away approved work (whereday#179, twice, each
      // time in the round after an approval). Any other error still fails the job.
      const outOfTime = (error: Error): Error => {
        if (BUILDER_TIMEOUT.test(error.message) && repo.discard) return error;
        throw error;
      };
      const keepReviewed = async (label: string, error: Error) => {
        await repo.discard!(workspace!, sha);
        reviewRounds = this.deps.config.builder.maxReviewRounds;
        deviceRounds = limits.deviceRounds;
        // What the round was addressing is unverified: the PR is the owner's (or PR pursuit's), never an automatic merge.
        alarm = { cause: "approach", reason: `${label} ran out of time (${error.message}); what it was addressing is unverified` };
        store.event(job.id, "round_timeout", `${label}: ${error.message}; the reviewed commit stands, what it was addressing is left open`);
        await this.deps.notifier.say(job, `⏱️ ${label} ran out of time (${error.message}). The reviewed change stands; what that round was addressing is left for you.`);
      };
      // Content is judged as writing, not on a device. A cloud build runs them on a Mac through the relay, on the
      // same job devices its builder used there.
      const devicePlatforms = job.kind === "content" ? []
        : ex.remote ? (policy.macRelay ? platformsOf(policy.devices) : [])
        : lease?.platforms ?? [];
      // On the relay the Mac's checkout of the job is the only writable place the runner can name.
      const deviceOut = ex.remote ? RELAY_DEVICE_OUT : `${mediaDir}-e2e`;
      for (;;) {
        // The owner spoke up (Discord thread, issue comment, `runner say`): their note comes first.
        if (noteRounds < MAX_NOTE_ROUNDS) {
          const late = await this.takeNotes(job);
          if (late.fresh.length) {
            noteRounds++;
            task = withNotes(baseTask, late.all);
            await this.feed(job, { phase: "revising", notes: this.noteCount(job, late.fresh.length) }, this.ackNotes(late.fresh));
            run = await builderStep(ids => builder.revise({ cwd: workspace!, ...ids, history, task, feedback: noteFeedback(late.fresh), devices, media: builderMedia, timeoutMinutes }));
            laterRounds.push({ label: "Owner note", summary: run.summary });
            this.builderEvent(job, laterRounds.at(-1)!.label, run);
            sha = await commit(`Apply owner feedback for #${issue.number}`);
            checks = await runChecks(run.summary);
            continue;
          }
        }
        // The change made a recorded device test out of date: the runner runs it again and commits the new record. A
        // failure of the test itself goes on below, like any failed check.
        const evidence = checks.passed || evidenceRuns >= MAX_EVIDENCE_RUNS || !repo.putFiles ? null : evidenceFor(policy.evidenceRuns, checks);
        if (evidence) {
          evidenceRuns++;
          const started = this.now().getTime();
          await this.feed(job, { phase: "checking" }, `🧪 This change needs the ${evidence.name} run again; isobot is running it.`);
          const platforms = evidence.platform ? [evidence.platform] : [];
          const made = await runEvidence(evidence, (command, timeoutMs) => {
            if (ex.remote) return ex.checks(workspace!, [command], { checksOn: policy.checksOn, timeoutMs, ...(platforms.length ? { platforms } : {}) });
            const go = () => ex.checks(workspace!, [command], { env: lease?.env, timeoutMs });
            return lease && platforms.length ? lease.use(platforms, go, { maxWaitMs: CHECKS_WAIT_MS }) : go();
          });
          const minutes = Math.round((this.now().getTime() - started) / 60_000);
          store.event(job.id, "evidence_run", `${evidence.name}: ${made.files ? "passed" : "failed"}`, { type: "evidence_run", v: 1, name: evidence.name, passed: Boolean(made.files), minutes });
          if (made.files) {
            await repo.putFiles!(workspace!, made.files);
            sha = await commit(`Renew the record of the ${evidence.name} for #${issue.number}`);
            checks = await runChecks(`The runner ran the ${evidence.name} on this change: it passed, and its record is committed.`);
            continue;
          }
          checks = made.report;
          store.event(job.id, "checks", "failed", checkEvent(checks));
          await this.deps.notifier.say(job, checksLine(checks));
        }
        // The devices or the Mac failed the check, not the change: fresh devices first (bounded), then the builder.
        const checkAgain = checks.passed ? null : checkRetry(checks, store.historyEventRecords(job.id, ALARM_EVENTS));
        if (checkAgain) {
          const reason = checkEvent(checks).error ?? "";
          store.event(job.id, "check_retry", reason, { type: "check_retry", v: 1, attempt: checkAgain.attempt, reason });
          await this.deps.notifier.say(job, checkRetryNotice(checks, checkAgain));
          throw new EnvironmentRetryError(`a runner check failed on its setup; retry ${checkAgain.attempt} on fresh devices`, checkAgain.delayMs);
        }
        if (!checks.passed && fixRounds < this.deps.config.builder.maxFixRounds && checkKey(checks) !== stuckOn) {
          fixRounds++;
          const before = { sha, key: checkKey(checks) };
          await this.feed(job, { phase: "fixing", fixRounds });
          run = await builderStep(ids => builder.revise({ cwd: workspace!, ...ids, history, task, feedback: failureFeedback(checks), devices, media: builderMedia, timeoutMinutes }));
          laterRounds.push({ label: `Check fix ${fixRounds}`, summary: run.summary });
            this.builderEvent(job, laterRounds.at(-1)!.label, run);
          sha = await commit(`Fix checks for #${issue.number}`);
          checks = await runChecks(run.summary);
          if (!checks.passed && sha === before.sha && checkKey(checks) === before.key) {
            stuckOn = before.key;
            const reason = checkEvent(checks).error ?? "";
            store.event(job.id, "check_stuck", reason, { type: "check_stuck", v: 1, round: fixRounds, reason });
            await this.deps.notifier.say(job, `🛑 The builder changed nothing and the same check error came back, so isobot stopped the fix rounds: ${reason}`);
          }
          continue;
        }
        // Content can't merge with files outside the site's paths, and no one will merge it by hand: the builder takes them back first.
        if (job.kind === "content" && pathRounds < MAX_PATH_ROUNDS) {
          const stray = strayPaths(policy, await repo.diffStat(baseSha, sha));
          if (stray.protected.length || stray.outside.length) {
            pathRounds++;
            await this.feed(job, { phase: "fixing" }, `↩️ Taking back files content can't change: ${[...stray.protected, ...stray.outside].slice(0, 8).join(", ")}`);
            run = await builderStep(ids => builder.revise({ cwd: workspace!, ...ids, history, task, feedback: pathFeedback(stray, policy.allowedPaths ?? []), devices, media: builderMedia, timeoutMinutes }));
            laterRounds.push({ label: `Path fix ${pathRounds}`, summary: run.summary });
            this.builderEvent(job, laterRounds.at(-1)!.label, run);
            sha = await commit(`Keep #${issue.number} to the site's files`);
            checks = await runChecks(run.summary);
            continue;
          }
        }
        if (devicePlatforms.length && deviceRunSha !== sha) {
          deviceRunSha = sha;
          const tests = changedTests((await repo.diffStat(baseSha, sha)).files);
          deviceRuns = tests.length ? await this.runDeviceTests(job, ex, lease, repo, { workspace: workspace!, sha, platforms: devicePlatforms, install: deviceInstalls(policy.devices), builds: deviceBuilds(policy.devices) }, tests, deviceOut) : [];
        }
        // The reviewer sees exactly the commit the runner captured, diffed in the runner's own clone.
        await this.feed(job, { phase: "reviewing" });
        const fullDiff = await repo.diff(baseSha, sha);
        // Past the first rounds, a review sees only what changed since the last one: re-reading the whole change each
        // round is how reviewers keep finding new things in code that was there from the start.
        const incremental = Boolean(previous && lastReviewedSha && lastReviewedSha !== sha && reviewRounds >= limits.fullReviewRounds);
        review = await builder.review({
          cwd: workspace, task, diff: incremental ? await repo.diff(lastReviewedSha!, sha) : fullDiff, checks: formatChecks(checks),
          media: collectMedia(mediaDir).files.map(f => f.file), previous, content: job.kind === "content", guide: guide ?? undefined,
          ...(deviceRuns.length ? { deviceRuns } : {}),
          ...(policy.requireCi ? { ci: { stage: "ahead" as const } } : {}),
          ...(incremental ? { sinceLast: { files: (await repo.diffStat(baseSha, sha)).files.map(f => f.path) } } : {}),
        });
        lastReviewedSha = sha;
        if (deviceRuns.length) review = { ...review, deviceRuns };
        for (const p of review.preExisting ?? []) preExisting.add(p);
        confidences.push(review.confidence);
        store.event(job.id, "review", `${review.verdict} ${review.confidence} ${review.risk}: ${review.summary}`, {
          type: "review", v: 1, round: reviewRounds + 1, verdict: review.verdict, confidence: review.confidence, risk: review.risk,
          concerns: review.concerns, blockers: review.blockers ?? [], nits: review.nits ?? [], preExisting: review.preExisting ?? [],
          ...(review.deviceChecks?.length ? { deviceChecks: review.deviceChecks.length } : {}),
          ...(incremental ? { incremental: true } : {}),
        });
        await this.deps.notifier.say(job, reviewLine(review));
        // Going badly wrong (every device test failing, confidence collapsing, over every build of the job): stop
        // spending rounds and hand it over (alarm.ts).
        const jobEvents = store.historyEventRecords(job.id, ALARM_EVENTS);
        alarm = alarmFor(jobEvents);
        // Devices or the Mac broke, not the change: try again later on fresh devices (bounded) before the owner.
        const envRetry = alarm ? environmentRetry(alarm, jobEvents) : null;
        if (alarm && envRetry) {
          store.event(job.id, "alarm", alarm.reason, { type: "alarm", v: 1, cause: alarm.cause, reason: alarm.reason, retry: envRetry.attempt });
          await this.deps.notifier.say(job, retryNotice(alarm, envRetry));
          throw new EnvironmentRetryError(`device tests failed for environment reasons; retry ${envRetry.attempt} on fresh devices`, envRetry.delayMs);
        }
        if (alarm) {
          store.event(job.id, "alarm", alarm.reason, { type: "alarm", v: 1, cause: alarm.cause, reason: alarm.reason });
          await this.deps.notifier.say(job, alarmNotice(alarm));
          break;
        }
        // A change request always goes back. An approval that misses the merge bar (confidence or risk)
        // goes back too when the repo could merge, so the builder works the doubts down instead of stopping short.
        const shortfalls = reviewShortfalls(review, policy);
        const mayMerge = policy.autonomy === "merge" || policy.ownerAutonomy === "merge";
        const retry = review.verdict === "request_changes" || (mayMerge && shortfalls.length > 0);
        // Concerns are checked by fresh agents before they cost a round; the merge gate is untouched by what they drop.
        if (retry && review.concerns.length && reviewRounds < this.deps.config.builder.maxReviewRounds) {
          review = await this.verifyConcerns(job, builder, review, { cwd: workspace, task, diff: fullDiff, guide: guide ?? undefined }, limits.verifiers);
        }
        // More rounds can't fix what only the owner can settle, and a stalled score won't move with more code.
        const stop = retry ? reviewStopReason(review, confidences) : null;
        // Checks a job device can settle go back to the builder as e2e tests, with or without a review round.
        const deviceWork = runnableChecks(review.deviceChecks, devicePlatforms);
        let deviceRound = deviceWork.length > 0 && deviceRounds < limits.deviceRounds;
        if (retry && !stop && reviewRounds < this.deps.config.builder.maxReviewRounds) {
          reviewRounds++;
          if (deviceRound) deviceRounds++;
          await this.feed(job, { phase: "addressing", reviewRounds });
          // The last round, after several: patching the same kinds of problem again rarely converges, a different approach might.
          const feedback = reviewFeedback(review, shortfalls, reviewRounds >= 3 && reviewRounds === this.deps.config.builder.maxReviewRounds, deviceRound);
          const round = await builderStep(ids => builder.revise({
            cwd: workspace!, ...ids, history, task, devices, media: builderMedia, timeoutMinutes,
            feedback: deviceRound ? `${feedback}\n\n${deviceFeedback(deviceWork, deviceRuns, deviceOut)}` : feedback,
          })).catch(outOfTime);
          if (!(round instanceof Error)) {
            run = round;
            laterRounds.push({ label: `Review round ${reviewRounds}`, summary: run.summary });
            this.builderEvent(job, laterRounds.at(-1)!.label, run);
            previous = { confidence: review.confidence, concerns: review.concerns, blockers: review.blockers ?? [], ...(review.deviceChecks?.length ? { deviceChecks: review.deviceChecks } : {}), response: run.summary };
            sha = await commit(`Address review for #${issue.number}`);
            checks = await runChecks(run.summary);
            continue;
          }
          await keepReviewed(`Review round ${reviewRounds}`, round);
          deviceRound = false;
        }
        if (deviceRound) {
          deviceRounds++;
          await this.feed(job, { phase: "addressing", reviewRounds },
            `📱 Checking on a test device instead of asking you: ${deviceWork.length} device check${deviceWork.length === 1 ? "" : "s"} go${deviceWork.length === 1 ? "es" : ""} back to the builder as e2e tests.`);
          const round = await builderStep(ids => builder.revise({
            cwd: workspace!, ...ids, history, task, devices, media: builderMedia, timeoutMinutes,
            feedback: deviceFeedback(deviceWork, deviceRuns, deviceOut),
          })).catch(outOfTime);
          if (!(round instanceof Error)) {
            run = round;
            laterRounds.push({ label: `Device round ${deviceRounds}`, summary: run.summary });
            this.builderEvent(job, laterRounds.at(-1)!.label, run);
            previous = { confidence: review.confidence, concerns: review.concerns, blockers: review.blockers ?? [], ...(review.deviceChecks?.length ? { deviceChecks: review.deviceChecks } : {}), response: run.summary };
            sha = await commit(`Add device tests for #${issue.number}`);
            checks = await runChecks(run.summary);
            continue;
          }
          await keepReviewed(`Device round ${deviceRounds}`, round);
        }
        if (stop) await this.deps.notifier.say(job, `⏸️ No more review rounds: ${stop}.`);
        // The security pass, on a change the review would let merge. Its open findings go back like concerns and,
        // while open, keep the merge to the owner (evaluateGate).
        if (!shortfalls.length && mayMerge && job.kind === "issue" && builder.securityReview && securitySha !== sha) {
          const stat = await repo.diffStat(baseSha, sha);
          if (needsSecurityReview(limits.security, stat.files.map(f => f.path), fullDiff)) {
            await this.feed(job, { phase: "reviewing" }, "🛡️ Security pass on the change…");
            security = await builder.securityReview({
              cwd: workspace, repo: `${job.owner}/${job.repo}`, task, diff: fullDiff,
              isPublic: await github.isPublic(job.owner, job.repo).catch(() => true),
            });
            securitySha = sha;
            const open = blockingFindings(security, limits.securityMinSeverity);
            store.event(job.id, "security_review", `${security.findings.length} findings, ${open.length} blocking: ${security.summary}`, {
              type: "security_review", v: 1, findings: security.findings.length, blocking: open.length, severities: security.findings.map(f => f.severity),
            });
            await this.deps.notifier.say(job, open.length
              ? `🛡️ Security pass: ${open.length} finding${open.length === 1 ? "" : "s"} to fix:\n${open.map(f => `- ${f.title} (${f.severity})`).join("\n")}`
              : `🛡️ Security pass: nothing blocking${security.findings.length ? ` (${security.findings.length} minor noted on the PR)` : ""}.`);
            if (open.length && reviewRounds < this.deps.config.builder.maxReviewRounds) {
              reviewRounds++;
              await this.feed(job, { phase: "addressing", reviewRounds });
              run = await builderStep(ids => builder.revise({ cwd: workspace!, ...ids, history, task, feedback: securityFeedback(open.map(findingConcern)), devices, media: builderMedia, timeoutMinutes }));
              laterRounds.push({ label: `Security round ${reviewRounds}`, summary: run.summary });
              this.builderEvent(job, laterRounds.at(-1)!.label, run);
              previous = { confidence: review.confidence, concerns: open.map(findingConcern), blockers: review.blockers ?? [], ...(review.deviceChecks?.length ? { deviceChecks: review.deviceChecks } : {}), response: run.summary };
              sha = await commit(`Address the security pass for #${issue.number}`);
              checks = await runChecks(run.summary);
              continue;
            }
          }
        }
        // A note that arrived during the review goes in before anything is pushed.
        if (noteRounds < MAX_NOTE_ROUNDS && (await this.readNotes(job)).fresh.length) continue;
        break;
      }
      if (!review) throw new Error("review did not run");

      const diff = await repo.diffStat(baseSha, sha);
      // Files the owner shared for this job only (request_files) never leave the sandbox, even force-added.
      const granted = grantedPaths(diff.files.map(f => f.path));
      if (granted.length) throw new Error(`the change includes files the owner shared for this job only (${granted.slice(0, 5).join(", ")}); they are never pushed`);
      // A build that outlived its lease (the Mac slept mid-build) never pushes over the runner that took it over.
      if (!(await this.stillOurs(job))) return;
      await this.feed(job, { phase: "pushing" });
      await repo.push(sha, branch);
      const media = await this.publishMedia(job, repo, mediaDir, sha);
      const reviewed = securitySha === sha ? security : null;
      // The builder's file, as it stands after the last round, in place of its first summary (isobot's own PRs only:
      // a landed PR's description stays its author's).
      description = (await readDescription()) ?? description;
      if (description && !landing) store.event(job.id, "pr_description", `the builder wrote the PR's Summary (${description.length} characters)`);
      const body = prBody({ issue, run: description ?? mainSummary, rounds: laterRounds, checks, review, security: reviewed, diff, media: media.markdown });
      let pr: PullRequest;
      let existing: PullRequest | null;
      if (landing) {
        // Someone else's PR: its description stays theirs; isobot's checks and review go in a comment.
        existing = pr = await github.pull(job.owner, job.repo, job.number);
        if (pr.state !== "open") return this.stop(job, await github.issue(job.owner, job.repo, job.number));
        await github.comment(job.owner, job.repo, job.number, landComment({ run: mainSummary, rounds: laterRounds, checks, review, security: reviewed, diff, media: media.markdown }));
      } else {
        existing = await github.findPull(job.owner, job.repo, branch);
        pr = existing && existing.state === "open"
          ? (await github.updatePull(job.owner, job.repo, existing.number, body), existing)
          : await github.createPull(job.owner, job.repo, { head: branch, base, title: issue.title, body });
      }
      store.update(job.id, { prNumber: pr.number });
      await this.feed(job, { prUrl: pr.url }, `📤 ${pr === existing ? "Updated" : "Opened"} ${pr.url} (${diff.files.length} files, ${diff.changedLines} lines)`);
      await this.toTree(job, (trees, ref) => trees.opened(ref, job, {
        branch, sha, number: pr.number, url: pr.url, summary: mainSummary, issueNumber: issue.number, issueUrl: issue.url,
      }));
      if (media.files.length) await this.deps.notifier.media(job, `📸 What the change looks like (also on ${pr.url}):`, media.files);
      if (media.notes.length) await this.deps.notifier.say(job, `📸 Some captures weren't published:\n${media.notes.map(n => `- ${n}`).join("\n")}`);

      store.event(job.id, "pr", pr.url, { type: "pr", v: 1, number: pr.number, files: diff.files.length, lines: diff.changedLines });
      if (limits.fileFollowUps && preExisting.size && job.kind === "issue") {
        // A follow-up's own build never auto-approves the next round of follow-ups: no chain of fixes nobody asked for.
        const judge = limits.autoApproveFollowUps && !isFollowUpIssue(issue) ? { builder, cwd: workspace!, task, guide: guide ?? undefined } : null;
        await this.fileFollowUps(job, pr, [...preExisting], judge);
      }
      const context: MergeContext = {
        sha, prNumber: pr.number, prUrl: pr.url, title: issue.title, diff, checks, review, security: reviewed,
        fingerprint: source.fingerprint, trusted: source.trusted, author: source.author, baseSha,
        ...(alarm ? { alarm: alarm.reason } : {}),
      };
      // With CI required, this review isn't the last word: the final review after CI decides on confidence and risk.
      const gate = await this.gate(job, policy, context, policy.requireCi);
      if (gate.merge && policy.requireCi) {
        // CI is a follow-up, not a wait inside the build: the slot frees for the next job, and a restart keeps it.
        store.update(job.id, { state: "awaiting_ci" });
        store.schedule(job.id, "ci", new Date(this.now().getTime() + CI_POLL_MS), context, this.now());
        await this.feed(job, { phase: "ci" });
        return;
      }
      await this.conclude(job, policy, context, gate);
    } catch (error) {
      if (this.shuttingDown) return;
      if (isTransient(error)) {
        const kept = committed as Checkpoint | null;
        if (kept) {
          store.setCursor(checkpointKey(job.id), JSON.stringify({ ...kept, retry: (error as Error).message } satisfies Checkpoint));
        }
        await this.retryLater(job, error as Error);
      } else await this.fail(job, error as Error);
    } finally {
      if (lease) await lease.release().catch(error => console.warn(`[devices] ${job.id}: release failed: ${(error as Error).message}`));
      // On shutdown the workspace, captures and progress stay for recover() to pick up.
      if (!this.shuttingDown) {
        this.setProgress(job.id, null);
        // A kept checkpoint (above) brings its captures to the retry.
        if (!store.cursor(checkpointKey(job.id))) rmSync(mediaDir, { recursive: true, force: true });
        rmSync(`${mediaDir}-e2e`, { recursive: true, force: true });
        if (workspace) await repo.removeWorkspace(branch).catch(() => undefined);
      }
    }
  }

  /**
   * The fast path for a dependency bump you landed (fastLand.ts): when every update is a patch or minor version, the
   * builder, reviewer and device tests are skipped. The PR is brought up to date with the default branch on GitHub,
   * and GitHub CI on that commit plus the merge gates (autonomy, protected paths, test skips, the stop label, the
   * breaker) decide, as for any PR. It needs a repo that requires CI. A conflict, a failed CI run or anything this
   * can't read as patch/minor goes the full way. Returns whether it took the job.
   */
  private async fastLand(job: Job, issue: Issue, policy: RepoPolicy, repo: RepoOps): Promise<boolean> {
    const { github, store, config } = this.deps;
    if (!config.fastLand || !policy.requireCi || !isOneOf(issue.author, config.trustedPrAuthors ?? [])) return false;
    // Once fallen back (CI failed, a conflict), the job stays on the full path.
    if (store.events(job.id, 500).some(e => e.kind === "fast_land_fallback")) return false;
    const verdict = fastLandVerdict(issue.title, issue.body);
    if (!verdict.ok) {
      store.event(job.id, "fast_land_skipped", verdict.why);
      return false;
    }
    let pull = await github.pull(job.owner, job.repo, job.number);
    if (pull.mergeable === false) {
      store.event(job.id, "fast_land_fallback", "conflicts with the default branch: the builder resolves it", { type: "fast_land_fallback", v: 1, reason: "conflict" });
      return false;
    }
    if (pull.mergeableState === "behind") {
      if (!github.updateBranch) return false;
      const before = pull.headSha;
      try {
        await github.updateBranch(job.owner, job.repo, job.number, before);
      } catch (error) {
        // GitHub refuses when the head moved or the merge conflicts: the builder brings main in instead.
        const reason = `GitHub couldn't update the branch (${(error as Error).message.slice(0, 200)})`;
        store.event(job.id, "fast_land_fallback", reason, { type: "fast_land_fallback", v: 1, reason });
        return false;
      }
      // GitHub writes the merge commit in the background: wait briefly for the new head.
      for (let i = 0; i < FAST_LAND_HEAD_POLLS && pull.headSha === before; i++) {
        if (i) await new Promise(resolve => setTimeout(resolve, FAST_LAND_HEAD_POLL_MS));
        pull = await github.pull(job.owner, job.repo, job.number);
      }
      if (pull.headSha === before) throw new TransientError("GitHub hasn't finished updating the branch yet");
      store.event(job.id, "fast_land_update", `brought up to date with the default branch: ${pull.headSha.slice(0, 12)}`);
    }
    const defaultBranch = await github.defaultBranch(job.owner, job.repo);
    let mainSha = await repo.sync(defaultBranch);
    if (pull.baseRef && pull.baseRef !== defaultBranch) mainSha = await repo.fetchBranch(pull.baseRef);
    const sha = pull.headSha;
    // The diff the gates read (protected paths, test skips, tripwires), from the PR's own branch.
    await repo.fetchBranch(pull.headRef ?? job.branch!);
    const baseSha = await repo.mergeBase(mainSha, sha);
    const diff = await repo.diffStat(baseSha, sha);
    const source = await this.taskFor(issue);
    const bumps = verdict.bumps.map(b => `${b.name} ${b.from} → ${b.to}`);
    const context: MergeContext = {
      sha, prNumber: job.number, prUrl: pull.url, title: issue.title, diff,
      checks: { configured: true, passed: true, results: [{ command: "fast path: GitHub CI is the check", ok: true, output: "" }] },
      review: { verdict: "approve", confidence: 1, risk: "low", summary: `Fast path: not reviewed. Patch/minor dependency updates (${bumps.slice(0, 5).join(", ")}${bumps.length > 5 ? ", …" : ""}).`, concerns: [] },
      fingerprint: source.fingerprint, trusted: source.trusted, author: source.author, baseSha, audited: true, fast: true,
    };
    store.event(job.id, "fast_land", `${bumps.length} patch/minor update${bumps.length === 1 ? "" : "s"}; waiting for GitHub CI on ${sha.slice(0, 12)}`,
      { type: "fast_land", v: 1, sha, bumps: verdict.bumps });
    store.update(job.id, { state: "awaiting_ci" });
    store.schedule(job.id, "ci", new Date(this.now().getTime() + CI_POLL_MS), context, this.now());
    await github.comment(job.owner, job.repo, job.number,
      `⚡ Fast path: every update here is a patch or minor version (${bumps.slice(0, 8).join(", ")}${bumps.length > 8 ? ", …" : ""}), ` +
      `so isobot skips the builder, review and device tests. It merges once GitHub CI passes on ${sha.slice(0, 12)} and the merge gates agree; ` +
      `if CI fails, it takes the full path instead.`);
    await this.feed(job, { phase: "ci", detail: "Fast path: waiting for GitHub CI" });
    return true;
  }

  /**
   * The change's e2e tests, run by the runner itself on the job's devices (deviceChecks.ts), each under the check
   * sandbox with only that platform's device held. Failures are evidence for the reviewer, not a failed build.
   */
  private async runDeviceTests(job: Job, ex: Executor, lease: DeviceLease | null, repo: RepoOps,
    at: { workspace: string; sha: string; platforms: Platform[]; install?: Partial<Record<Platform, string>>; builds?: Partial<Record<Platform, TestBuild[]>> }, tests: string[], out: string): Promise<DeviceRun[]> {
    await this.feed(job, { phase: "checking" }, `📱 Running the change's device tests: ${tests.slice(0, MAX_DEVICE_TESTS).map(t => `\`${path.basename(t, ".yaml")}\``).join(", ")}`);
    const { workspace, sha, platforms, install, builds } = at;
    const runs = await runDeviceTests(tests, {
      workspace, platforms, out, install, builds,
      // A cloud build's workspace is in its sandbox: the test comes from the commit, and runs on a Mac through the
      // relay (its check sandbox, the job's relay devices: the ones the builder installed the app on).
      ...(ex.remote ? {
        read: async (file: string) => {
          const text = await repo.show?.(sha, file);
          if (text == null) throw new Error(`${file} isn't in ${sha}`);
          return text;
        },
        run: (command: string, platform: Platform, timeoutMs: number) => ex.checks(workspace, [command], { checksOn: "mac", timeoutMs, platforms: [platform] }),
      } : {
        run: (command: string, platform: Platform, timeoutMs: number) => lease!.use([platform],
          () => ex.checks(workspace, [command], { env: lease!.env, timeoutMs }), { maxWaitMs: CHECKS_WAIT_MS }),
      }),
    });
    const passed = runs.filter(r => r.ok).length;
    // The failures' output goes in the detail, so a later build (jobHistory.ts) can see how they failed.
    const failures = runs.filter(r => !r.ok && !r.refused).map(r => `${path.basename(r.test, ".yaml")}: ${failureSummary(r.output)}`);
    this.deps.store.event(job.id, "device_tests", [`${passed} of ${runs.length} passed`, ...failures].join("\n").slice(0, 2000), {
      type: "device_tests", v: 1, passed, failed: runs.filter(r => !r.ok && !r.refused).map(r => r.test), refused: runs.filter(r => r.refused).map(r => r.test),
      infra: runs.filter(r => !r.ok && !r.refused && infraFailure(r.output)).map(r => r.test),
    });
    if (runs.length) {
      await this.deps.notifier.say(job, `📱 Device tests: ${passed} of ${runs.length} passed\n${runs.map(r => `- ${r.refused ? "⛔" : r.ok ? "✅" : "❌"} ${path.basename(r.test, ".yaml")} (${r.platform})${r.refused ? `: not run, ${r.refused}` : ""}`).join("\n")}`);
    }
    return runs;
  }

  /** The repository's REVIEW.md on the base commit, or null. Read from the runner's clone, never the builder's workspace. */
  private async reviewGuide(repo: RepoOps, baseSha: string): Promise<string | null> {
    if (!repo.show) return null;
    for (const file of ["REVIEW.md", ".github/REVIEW.md", "docs/REVIEW.md"]) {
      const text = await repo.show(baseSha, file).catch(() => null);
      if (text?.trim()) return text;
    }
    return null;
  }

  /**
   * Fresh agents check each concern before it costs a builder round; one most of them reject is dropped (kept on the
   * review as `rejected`, shown on the PR). A verifier that fails keeps every concern: only a clear rejection drops one.
   */
  private async verifyConcerns(job: Job, builder: Builder, review: Review, input: Omit<VerifyInput, "concerns">, verifiers: number): Promise<Review> {
    if (!builder.verify || verifiers < 1 || !review.concerns.length) return review;
    const concerns = review.concerns;
    const runs = await Promise.all(Array.from({ length: verifiers }, () =>
      builder.verify!({ ...input, concerns }).catch(error => {
        console.warn(`[review] ${job.id}: verifier failed: ${(error as Error).message}`);
        return concerns.map(() => ({ real: true, reason: "" }));
      })));
    const kept: string[] = [];
    const rejected: { concern: string; reason: string }[] = [];
    concerns.forEach((concern, i) => {
      const no = runs.filter(r => r[i] && !r[i].real);
      if (no.length * 2 > runs.length) rejected.push({ concern, reason: no.map(r => r[i].reason).filter(Boolean).join(" / ") || "rejected" });
      else kept.push(concern);
    });
    this.deps.store.event(job.id, "verify", `${rejected.length} of ${concerns.length} concerns rejected`, {
      type: "verify", v: 1, checked: concerns.length, rejected: rejected.length, verifiers,
    });
    if (rejected.length) {
      await this.deps.notifier.say(job, `🔎 Verifiers dropped ${rejected.length} of ${concerns.length} concern${concerns.length === 1 ? "" : "s"}:\n${rejected.slice(0, 5).map(r => `- ~~${r.concern.slice(0, 160)}~~: ${r.reason.slice(0, 200)}`).join("\n")}`);
    }
    return { ...review, concerns: kept, rejected: [...(review.rejected ?? []), ...rejected] };
  }

  /**
   * Pre-existing problems the reviewer noticed. They never held the change back. With `judge`
   * (review.autoApproveFollowUps) isobot decides each one: worth fixing → one approved issue, the owner's call → one
   * proposed issue, not worth it → dropped and said on the job. Without it, or if judging fails, one proposed issue.
   * Filed once (a restart doesn't file again).
   */
  private async fileFollowUps(job: Job, pr: PullRequest, items: string[], judge: { builder: Builder; cwd: string; task: string; guide?: string } | null): Promise<void> {
    const key = `followups:${job.id}:${pr.number}`;
    if (this.deps.store.cursor(key)) return;
    const list = items.slice(0, 10);
    let verdicts: FollowUpVerdict[] | null = null;
    if (judge?.builder.judgeFollowUps) {
      verdicts = await judge.builder.judgeFollowUps({ cwd: judge.cwd, task: judge.task, items: list, guide: judge.guide }).catch(error => {
        console.warn(`[review] ${job.id}: judging follow-ups failed: ${(error as Error).message}`);
        return null;
      });
    }
    const pick = (d: FollowUpVerdict["decision"]) => list.flatMap((item, i) => (verdicts ? verdicts[i].decision : "owner") === d ? [{ item, reason: verdicts?.[i].reason ?? "" }] : []);
    const fix = pick("fix"), owner = pick("owner"), drop = pick("drop");
    const line = (x: { item: string; reason: string }) => x.reason ? `- ${x.item}\n  - _isobot:_ ${x.reason}` : `- ${x.item}`;
    const intro = `While reviewing ${pr.url}, isobot's reviewer noticed these problems in code that change didn't write. They didn't hold it back; they're here so they aren't lost.`;
    const urls: string[] = [];
    try {
      if (fix.length) {
        const body = [
          intro, "", ...fix.map(line), "",
          `<sub>Approved by isobot's own judgement (review.autoApproveFollowUps); add \`${this.labels.stop}\` to cancel.</sub>`,
          "<!-- isobot:followups -->",
        ].join("\n");
        const issue = await this.deps.github.createIssue(job.owner, job.repo, `Fix pre-existing problems noticed while reviewing #${pr.number}`.slice(0, 120), body, [this.labels.ready]);
        urls.push(issue.url);
        await this.deps.notifier.say(job, `📝 The reviewer found problems in older code; isobot approved fixing ${fix.length}: ${issue.url}`);
      }
      if (owner.length) {
        const body = [
          intro, "", ...owner.map(line), "",
          verdicts ? "isobot left these to you: they need a product, pricing, legal or design decision." : "",
          `Add \`${this.labels.ready}\` to have isobot fix them, or close this issue.`,
          "<!-- isobot:followups -->",
        ].filter(Boolean).join("\n");
        const issue = await this.deps.github.createIssue(job.owner, job.repo, `Pre-existing problems noticed while reviewing #${pr.number}`.slice(0, 120), body, [this.labels.proposed]);
        urls.push(issue.url);
        await this.deps.notifier.say(job, `📝 Filed what the reviewer found in older code as a proposal: ${issue.url}`);
      }
      if (drop.length) {
        await this.deps.notifier.say(job, `🗑️ isobot dropped ${drop.length} older-code note${drop.length === 1 ? "" : "s"} from the review:\n${drop.slice(0, 5).map(d => `- ~~${d.item.slice(0, 160)}~~: ${d.reason.slice(0, 200)}`).join("\n")}`);
      }
      this.deps.store.setCursor(key, urls.join(" ") || "dropped");
    } catch (error) {
      if (urls.length) this.deps.store.setCursor(key, urls.join(" "));
      console.warn(`[review] ${job.id}: follow-up issue failed: ${(error as Error).message}`);
    }
  }

  private builderEvent(job: Job, round: string, run: AgentRun): void {
    this.deps.store.event(job.id, "builder", round, { type: "builder", v: 1, round, ok: run.ok });
  }

  /** The merge decision, from the build's results and the issue as it is now. Re-run right before merging. */
  private async gate(job: Job, policy: RepoPolicy, context: MergeContext, reviewAfterCi = false): Promise<GateDecision> {
    const current = await this.deps.github.issue(job.owner, job.repo, job.number);
    const owner = await this.ownerOriginated(current);
    const effective = owner ? { ...policy, autonomy: policy.ownerAutonomy ?? policy.autonomy } : policy;
    const limits = reviewLimits(this.deps.config);
    // The breaker (outcomes.ts) pauses automatic merges after a bad one; content publishes under its own policy.
    const hold = job.kind === "issue" && effective.autonomy === "merge" ? activeHold(this.deps.store, job.owner, job.repo, this.now()) : null;
    const decision = evaluateGate({
      policy: effective, diff: context.diff, checks: context.checks, review: context.review, issueLabels: current.labels, stopLabel: this.labels.stop,
      security: context.security, securityMinSeverity: limits.securityMinSeverity, hold, reviewAfterCi,
    });
    if (!owner && policy.autonomy !== "merge" && policy.ownerAutonomy === "merge") {
      decision.reasons.push(`it isn't marked as yours; when you add \`${this.labels.auto}\` yourself, isobot merges once every gate passes`);
    }
    const before = decision.reasons.length;
    if (!context.trusted) decision.reasons.push(`the issue was written by @${context.author}, who isn't trusted to merge without you`);
    if ((await this.taskFor(current)).fingerprint !== context.fingerprint) decision.reasons.push("the issue text changed while isobot was building");
    if (current.state === "closed") decision.reasons.push("the issue was closed");
    if (context.alarm) decision.reasons.push(`${ALARM_GATE_PREFIX}: ${context.alarm}`);
    if ((await this.readNotes(job)).fresh.length) decision.reasons.push("you sent a note isobot hasn't applied yet; it will revise the PR with it next");
    // Sibling turns are alternatives built on the same parent, so which one lands is the owner's call, whatever the repo's autonomy.
    if (parseTreeMarker(current.body) || this.treeRef(job.id)) decision.reasons.push("Prompt Tree turns stay open as PRs: sibling turns are alternatives, so you choose which one to merge");
    // The final review decides which blockers CI settled; one it keeps is still the owner's to decide.
    const kept = context.audited ? context.review.blockers ?? [] : [];
    if (kept.length) decision.reasons.push(`the final review, after CI, left ${kept.length === 1 ? "a question" : `${kept.length} questions`} for you`);
    // Outside-originated work: checked last, only when nothing else holds it, so the second reviewer is asked once.
    const outside = outsideOrigin(current, itemSource(current.body, current.labels.map(l => l.toLowerCase())).kind, await this.isTrustedAuthor(current.author));
    let defer: GateDecision["defer"];
    if (outside && decision.reasons.length === 0 && effective.autonomy === "merge") {
      const verdict = await this.outsideCheck(job, policy, context, current, outside);
      if (verdict.hold) decision.reasons.push(verdict.hold);
      else if (verdict.defer) defer = verdict.defer;
    }
    const ownerHold = decision.reasons.length > before || hasLabel(current, this.labels.stop) || (!owner && policy.autonomy !== "merge");
    // Handed over before CI for another reason: the owner still hears what the review fell short on.
    if (reviewAfterCi && decision.reasons.length && scoreOnly(context.review)) decision.reasons.push(...reviewShortfalls(context.review, effective));
    if (defer && decision.reasons.length === 0) return { merge: false, reasons: [defer.why], ownerHold: false, defer, ...(outside ? { outside } : {}) };
    return { merge: decision.reasons.length === 0, reasons: decision.reasons, ownerHold, ...(outside ? { outside } : {}) };
  }

  /**
   * An outside-originated change that would merge on its own (tripwires.ts). When the diff trips a check, a second
   * reviewer from another model family must clear it from the diff and isobot's spec; past that, a per-repository
   * daily cap. `hold` goes to the owner; `defer` tries again later without them.
   */
  private async outsideCheck(job: Job, policy: RepoPolicy, context: MergeContext, issue: Issue, origin: string): Promise<{ hold?: string; defer?: { until: string; why: string } }> {
    const { store } = this.deps;
    const limits = outsideLimits(this.deps.config);
    const now = this.now();
    let wires = context.diff.tripwires;
    if (!wires && context.baseSha) wires = (await this.executor(job, policy).repo.diffStat(context.baseSha, context.sha)).tripwires;
    if (!wires) return { hold: `it came from ${origin}, and the outside-change checks couldn't read this change` };
    if (wires.length) {
      const listed = describeTripwires(wires, 6).join("; ");
      const ask = this.deps.secondOpinion;
      if (!ask) return { hold: `it came from ${origin} and trips the outside-change checks (${listed}), and no second reviewer is set up (OPENROUTER_API_KEY)` };
      const key = secondOpinionKey(job.id, context.sha);
      let opinion = (() => { try { return JSON.parse(store.cursor(key) ?? "null") as SecondOpinion | null; } catch { return null; } })();
      if (!opinion) {
        if (!context.baseSha) return { hold: `it came from ${origin} and trips the outside-change checks (${listed}), and the second reviewer can't see where the change started` };
        const ex = this.executor(job, policy);
        const diff = await ex.repo.diff(context.baseSha, context.sha);
        if (/\n… diff truncated \(/.test(diff)) return { hold: `it came from ${origin}, trips the outside-change checks (${listed}) and is too large for the second reviewer` };
        try {
          opinion = await ask({ repo: `${job.owner}/${job.repo}`, task: (await this.taskFor(issue)).task, diff, tripwires: wires, origin });
        } catch (error) {
          const failures = store.events(job.id, 500).filter(e => e.kind === "second_opinion_failed").length + 1;
          const message = (error as Error).message.slice(0, 300);
          store.event(job.id, "second_opinion_failed", message, { type: "second_opinion_failed", v: 1, attempt: failures, reason: message });
          if (failures >= MAX_SECOND_OPINION_FAILURES) return { hold: `it came from ${origin} and trips the outside-change checks (${listed}), and the second reviewer failed ${failures} times (${message})` };
          return { defer: { until: new Date(now.getTime() + SECOND_OPINION_RETRY_MS).toISOString(), why: `waiting to ask the second reviewer again (${message})` } };
        }
        store.setCursor(key, JSON.stringify(opinion));
        store.event(job.id, "second_opinion", opinion.approve ? "approve" : "hold", {
          type: "second_opinion", v: 1, approve: opinion.approve, model: opinion.model, summary: opinion.summary, concerns: opinion.concerns, cost: opinion.cost ?? null, tripwires: wires.length,
        });
        await this.deps.notifier.say(job, opinion.approve
          ? `🛡️ This came from ${origin} and touched: ${listed}. A second reviewer (${opinion.model}) cleared it: ${opinion.summary}`
          : `🛡️ This came from ${origin} and touched: ${listed}. A second reviewer (${opinion.model}) didn't clear it: ${opinion.summary}${opinion.concerns.length ? `\n${opinion.concerns.map(c => `- ${c}`).join("\n")}` : ""}`);
      }
      if (!opinion.approve) {
        const why = opinion.concerns.length ? opinion.concerns.slice(0, 3).join("; ") : opinion.summary || "no reason given";
        return { hold: `it came from ${origin} and trips the outside-change checks (${listed}); the second reviewer (${opinion.model}) didn't clear it: ${why}` };
      }
    }
    if (limits.mergesPerDay === 0) return { hold: `it came from ${origin}, and outside-originated changes don't merge on their own (outside.mergesPerDay is 0)` };
    const merges = recentMerges(store.cursor(outsideMergesKey(job.owner, job.repo)), now);
    if (merges.length >= limits.mergesPerDay) {
      const until = new Date(Date.parse(merges[merges.length - limits.mergesPerDay]) + 24 * 3600_000 + 60_000).toISOString();
      return { defer: { until, why: `${limits.mergesPerDay} outside-originated changes already merged in ${job.owner}/${job.repo} in the last 24 hours; this one merges after ${until.slice(11, 16)} UTC` } };
    }
    return {};
  }

  /** Merges the reviewed commit when the gate allows, then releases; otherwise leaves the PR to the owner. */
  private async conclude(job: Job, policy: RepoPolicy, context: MergeContext, gate: GateDecision): Promise<void> {
    const { github, store } = this.deps;
    const { prUrl, prNumber, title } = context;
    store.event(job.id, "gate", gate.merge ? "merge" : gate.reasons.join("; "), { type: "gate", v: 1, merge: gate.merge, reasons: gate.reasons });
    await github.removeLabel(job.owner, job.repo, job.number, this.labels.building);

    if (gate.defer) {
      // Not the owner's: the gate runs again when the wait is over (a merge retry, so CI isn't waited for again).
      store.update(job.id, { state: "awaiting_ci" });
      store.schedule(job.id, "ci", new Date(gate.defer.until), { ...context, errors: 0, mergeRetry: true }, this.now());
      await this.feed(job, { phase: "ci", detail: gate.defer.why }, `⏳ Not merging yet: ${gate.defer.why}.`);
      return;
    }
    if (!gate.merge && job.kind === "content" && policy.autonomy === "merge" && !gate.ownerHold) return this.drop(job, context, gate);
    if (!gate.merge) {
      await github.addLabels(job.owner, job.repo, job.number, [this.labels.review]);
      store.update(job.id, { state: "pr_open" });
      const reasons = gate.reasons.map(r => `- ${r}`).join("\n") + needsYou(context.review);
      await github.comment(job.owner, job.repo, job.number, this.isLanding(job)
        ? `🔍 isobot brought this PR as far as it can and is leaving the merge to you:\n${reasons}`
        : `🔍 isobot opened ${prUrl} and is leaving the merge to you:\n${reasons}`);
      await this.feed(job, { phase: "waiting", detail: reasons },
        `🔍 Leaving the merge to you:\n${reasons}\n\nReply here to ask for changes; isobot will revise the PR.`,
        `🔍 **${job.owner}/${job.repo}#${job.number}** ${title}: PR ready for your review: <${prUrl}>`);
      return;
    }

    // A restart between GitHub merging and the runner recording it leaves the job waiting to merge
    // again (e.g. after CI); carry on from that merge rather than have GitHub refuse a second one.
    const current = await github.pull(job.owner, job.repo, prNumber);
    if (current.merged && current.mergeCommitSha) return this.adoptMerge(job, current, policy);

    if (!(await this.stillOurs(job))) return;
    // The daily cap on outside-originated merges, counted and reserved with no await between, so two merges
    // concluding at once can't both take the last place. A merge that doesn't happen gives it back.
    const capKey = outsideMergesKey(job.owner, job.repo);
    let reserved: string | null = null;
    if (gate.outside) {
      const cap = outsideLimits(this.deps.config).mergesPerDay;
      const merges = recentMerges(store.cursor(capKey), this.now());
      if (merges.length >= cap) {
        const until = new Date(Date.parse(merges[merges.length - cap] ?? this.now().toISOString()) + 24 * 3600_000 + 60_000).toISOString();
        return this.conclude(job, policy, context, { ...gate, merge: false, defer: { until, why: `${cap} outside-originated changes already merged in ${job.owner}/${job.repo} in the last 24 hours; this one merges after ${until.slice(11, 16)} UTC` } });
      }
      reserved = this.now().toISOString();
      store.setCursor(capKey, JSON.stringify([...merges, reserved]));
    }
    const release = () => {
      if (reserved) store.setCursor(capKey, JSON.stringify(recentMerges(store.cursor(capKey), this.now()).filter(t => t !== reserved)));
    };
    let mergeSha: string;
    try {
      // `sha` pins the merge to the reviewed commit; GitHub refuses if the branch moved.
      mergeSha = await github.merge(job.owner, job.repo, prNumber, context.sha, `${title} (#${prNumber})`);
      store.finishEffect(mergeKey(job.id, prNumber), job.id, mergeSha);
    } catch (error) {
      // Stopping: whether GitHub merged is unknown; the next start checks the PR (build() and here).
      if (this.shuttingDown) throw error;
      release();
      // Usually a conflict with a newer main: merge main in and build again; past that, hand it to the owner.
      if (await this.conflictsWithMain(job, context).catch(() => false)) return;
      if (await this.retryRefusedMerge(job, context, error as Error).catch(() => false)) return;
      await github.addLabels(job.owner, job.repo, job.number, [this.labels.review]);
      store.update(job.id, { state: "pr_open", lastError: (error as Error).message });
      await github.comment(job.owner, job.repo, job.number, `🔍 Every gate passed but GitHub refused the merge (${(error as Error).message}). ${prUrl} is ready for you.`);
      await this.feed(job, { phase: "waiting", detail: "Every gate passed, but GitHub refused the merge" }, `🔍 GitHub refused the merge: ${(error as Error).message.slice(0, 300)}`);
      return;
    }
    store.update(job.id, { state: "merged" });
    await github.comment(job.owner, job.repo, job.number, context.fast
      ? `✅ isobot merged ${prUrl} on the fast path: patch/minor dependency updates, GitHub CI passed and the policy gates passed (no builder, review or device tests).`
      : `✅ isobot merged ${prUrl} after checks, review (confidence ${context.review.confidence.toFixed(2)}) and policy gates passed.`);
    await this.feed(job, { phase: "merged" }, `✅ Merged ${prUrl}`, `✅ **${job.owner}/${job.repo}#${job.number}** ${title}: merged <${prUrl}>`);
    await this.afterMerge(store.get(job.id)!, mergeSha, policy);
  }

  /**
   * Content the gates refused, after every round the builder had. The content train runs without the owner, so
   * nothing waits on them: the PR and issue close, and the reason goes to the next research run (ContentTrain.research).
   */
  private async drop(job: Job, context: MergeContext, gate: GateDecision): Promise<void> {
    const { github, store } = this.deps;
    const reasons = gate.reasons.map(r => `- ${r}`).join("\n") + needsYou(context.review);
    await github.comment(job.owner, job.repo, job.number,
      `🗑️ isobot dropped this piece: after every round it got, it still didn't pass the content gates, and the content train doesn't wait for a person.\n${reasons}\n\n` +
      `${context.prUrl} is closed and nothing waits on you. The next research run sees why. To build it again, reopen this issue and comment \`retry\`.`);
    await github.closePull(job.owner, job.repo, context.prNumber);
    await github.removeLabel(job.owner, job.repo, job.number, this.labels.ready);
    await github.closeIssue(job.owner, job.repo, job.number, "not_planned");
    store.update(job.id, { state: "closed", lastError: `dropped: ${gate.reasons.join("; ")}`.slice(0, 1000) });
    store.event(job.id, "content_dropped", gate.reasons.join("; "), { type: "dropped", v: 1, reasons: gate.reasons });
    await this.feed(job, { phase: "closed", detail: `Dropped: ${gate.reasons.join("; ")}` }, `🗑️ Dropped (no one has to review it):\n${reasons}`,
      `🗑️ **${job.owner}/${job.repo}#${job.number}** ${context.title}: dropped, ${gate.reasons[0] ?? "gates refused"}`);
  }

  /**
   * Runs the follow-ups that are due: PRs waiting for CI and jobs waiting on another issue. They live in SQLite,
   * so a restart loses none, and a PR waiting for CI holds no build slot.
   */
  private async runFollowUps(): Promise<void> {
    if (this.shuttingDown) return;
    const { store } = this.deps;
    for (const followUp of store.dueFollowUps(this.now())) {
      if (this.running.has(followUp.jobId) || this.background.has(followUp.jobId)) continue;
      const job = store.get(followUp.jobId);
      if (!job) {
        store.clearFollowUp(followUp.jobId, followUp.kind);
        continue;
      }
      try {
        if (followUp.kind === "ci") await this.ciFollowUp(job, followUp);
        else if (followUp.kind === "blocked") await this.blockedFollowUp(job, followUp);
        else store.clearFollowUp(job.id, followUp.kind);
      } catch (error) {
        await this.followUpFailed(job, followUp, error as Error);
      }
    }
  }

  private async followUpFailed(job: Job, followUp: FollowUp, error: Error): Promise<void> {
    const { store } = this.deps;
    const payload = JSON.parse(followUp.payload) as { errors?: number };
    const errors = (payload.errors ?? 0) + 1;
    console.warn(`[follow-up] ${job.id} ${followUp.kind}: ${error.message}`);
    if (isTransient(error) || errors < FOLLOW_UP_MAX_ERRORS) {
      store.schedule(job.id, followUp.kind, new Date(this.now().getTime() + FOLLOW_UP_RETRY_MS), { ...payload, errors });
      return;
    }
    store.clearFollowUp(job.id, followUp.kind);
    await this.fail(job, new Error(`waiting for ${followUp.kind === "ci" ? "CI" : "the issues it depends on"} kept failing: ${error.message}`));
  }

  /** A PR that passed every other gate, waiting for GitHub CI. When CI settles, the gate runs again and decides. */
  private async ciFollowUp(job: Job, followUp: FollowUp): Promise<void> {
    const { store, github } = this.deps;
    if (job.state !== "awaiting_ci") return store.clearFollowUp(job.id, "ci");
    const context = JSON.parse(followUp.payload) as MergeContext;
    const waited = this.now().getTime() - Date.parse(followUp.createdAt);
    const state = await github.ciState(job.owner, job.repo, context.sha);
    const policy = this.jobPolicy(job);
    let outcome: string | null = null;
    // A raced merge in a repo that doesn't require CI only waits out checks still running (GitHub may require them);
    // the first merge didn't wait for CI, so the retry doesn't either.
    if (context.mergeRetry && !policy.requireCi && state !== "pending") outcome = "success";
    else if (state === "success" || state === "failure") outcome = state;
    // Check suites can take minutes to register; "none" is only final after the grace period.
    else if (state === "none" && waited > CI_GRACE_MS) outcome = "none";
    else if (waited > CI_WAIT_MS) outcome = "still pending after 90 minutes";
    if (!outcome) return store.snooze(job.id, "ci", new Date(this.now().getTime() + CI_POLL_MS));
    // GitHub runs no CI on a PR that conflicts with main (something else merged meanwhile): bring main in and
    // build again, rather than count it as missing CI.
    if (outcome === "none" && await this.conflictsWithMain(job, context)) return;
    // CI failed: read why and fix it, or run the jobs again, before anyone is asked to look.
    if (outcome === "failure" && await this.fixCi(job, context, waited)) return;
    store.event(job.id, "ci", outcome, { type: "ci", v: 1, state: outcome, waitedMinutes: Math.round(waited / 60_000) });
    // The fast path didn't hold: the full path (builder, review, devices) takes the PR from here.
    if (context.fast && outcome !== "success") {
      store.event(job.id, "fast_land_fallback", `GitHub CI: ${outcome}`, { type: "fast_land_fallback", v: 1, reason: `GitHub CI: ${outcome}` });
      store.clearFollowUp(job.id, "ci");
      store.update(job.id, { state: "queued", revising: true, attempts: 0 });
      await github.comment(job.owner, job.repo, job.number, `⚡ GitHub CI ${outcome === "failure" ? "failed" : `ended as "${outcome}"`} on the fast path, so isobot takes the full path: the builder fixes it, then review and the gates.`);
      await this.feed(job, { phase: "queued", detail: "Fast path didn't pass CI; taking the full path" });
      return;
    }
    // The merge and release run beside the cycle, like a build, so a long release doesn't hold up claiming.
    const work = (async () => {
      try {
        // CI passed on the reviewed commit: the final review sees its results and its confidence decides the merge,
        // unless the review before CI was already confident enough (FINAL_REVIEW_SKIP_CONFIDENCE).
        const confident = isConfidentApproval(context.review);
        if (outcome === "success" && policy.requireCi && !context.audited && confident) {
          store.event(job.id, "review", `final review skipped: approved at ${context.review.confidence} before CI, and CI passed`);
        }
        const judged = outcome === "success" && policy.requireCi && !context.audited && context.baseSha && !confident
          ? await this.finalReview(job, policy, context) : context;
        // Labels and issue text can change during a long CI run; judge again right before merging.
        const gate = outcome === "success" ? await this.gate(job, policy, judged)
          : { merge: false, reasons: [outcome === "none" ? "no GitHub CI reported on the PR" : `GitHub CI is ${outcome}`] };
        await this.conclude(job, policy, judged, gate);
        // A raced merge goes back to waiting for CI (retryRefusedMerge); keep that follow-up.
        if (store.get(job.id)?.state !== "awaiting_ci") store.clearFollowUp(job.id, "ci");
      } catch (error) {
        if (!this.shuttingDown) await this.followUpFailed(job, followUp, error as Error);
      }
    })().finally(() => this.background.delete(job.id));
    this.background.set(job.id, work);
  }

  /**
   * CI failed on the PR. Once the other jobs have finished (so one round sees every error), the job goes back to its
   * builder with the errors (ciErrorsFor), up to MAX_CI_FIX_ROUNDS per claim; when only the CI machine failed, the
   * failed jobs run again instead, once per commit. False hands the failure to the gate: the rounds are used up, the
   * same errors came back after a fix, or the errors couldn't be read.
   */
  private async fixCi(job: Job, context: MergeContext, waited: number): Promise<boolean> {
    const { store, github } = this.deps;
    if (!github.ciFailures) return false;
    const now = this.now().getTime();
    const again = (change: Partial<MergeContext> = {}) => {
      store.schedule(job.id, "ci", new Date(now + CI_FIX_POLL_MS), { ...context, ...change });
      return true;
    };
    const failedAt = context.ciFailedAt ?? new Date(now).toISOString();
    let found: CiFailures;
    try {
      // Without the logs first: a look every minute shouldn't download them.
      const seen = await github.ciFailures(job.owner, job.repo, context.sha, false);
      const rerun = context.ciRerun;
      // GitHub still shows the jobs that were just run again.
      if (rerun && seen.failures.length && now - Date.parse(rerun.at) < CI_RERUN_GRACE_MS && seen.failures.every(f => rerun.jobs.includes(f.id))) return again();
      if (seen.pending && now - Date.parse(failedAt) < CI_SETTLE_MS && waited < CI_WAIT_MS) return again({ ciFailedAt: failedAt });
      found = await github.ciFailures(job.owner, job.repo, context.sha);
    } catch (error) {
      store.event(job.id, "ci_errors", `couldn't read GitHub CI's errors: ${(error as Error).message.slice(0, 200)}`);
      return false;
    }
    if (!found.failures.length) return false;
    const jobs = found.failures.map(f => f.name);
    const key = failureKey(found.failures);
    const summary = ciSummary(found.failures);
    if (!context.ciRerun && github.rerunFailed && infraOnly(found.failures)) {
      try {
        for (const id of new Set(found.failures.flatMap(f => f.runId ?? []))) await github.rerunFailed(job.owner, job.repo, id);
        store.event(job.id, "ci_fix", summary, { type: "ci_fix", v: 1, action: "rerun", round: 0, sha: context.sha, jobs, key });
        await this.deps.notifier.say(job, `🔁 GitHub CI failed on its machine, not on the change. Running the failed jobs again: ${jobs.join(", ")}`);
        return again({ ciRerun: { at: new Date(now).toISOString(), jobs: found.failures.map(f => f.id) }, ciFailedAt: undefined });
      } catch (error) {
        // No permission, or a run too old to repeat: the gate says what failed.
        store.event(job.id, "ci_errors", `couldn't run the failed jobs again: ${(error as Error).message.slice(0, 200)}`);
      }
    }
    // The fast path already hands a failure to the full path, whose build reads the same errors.
    if (context.fast || infraOnly(found.failures)) return false;
    const history = store.eventsSince(0, { jobId: job.id, limit: 5000 });
    const claimed = history.findLastIndex(e => e.data?.type === "claim" && e.data.outcome === "won");
    const fixes = history.slice(claimed + 1).flatMap(e => e.data?.type === "ci_fix" && e.data.action === "fix" ? [e.data] : []);
    if (fixes.length >= MAX_CI_FIX_ROUNDS || fixes.at(-1)?.key === key) {
      store.event(job.id, "ci_errors", `${fixes.at(-1)?.key === key ? "the same errors came back after a fix" : `still failing after ${fixes.length} rounds`}:\n${summary}`);
      return false;
    }
    store.event(job.id, "ci", "failure", { type: "ci", v: 1, state: "failure", waitedMinutes: Math.round(waited / 60_000) });
    store.event(job.id, "ci_fix", summary, { type: "ci_fix", v: 1, action: "fix", round: fixes.length + 1, sha: context.sha, jobs, key });
    store.clearFollowUp(job.id, "ci");
    store.update(job.id, { state: "queued", revising: true, attempts: 0 });
    await this.feed(job, { phase: "queued", detail: "Fixing GitHub CI's errors" },
      `🔧 GitHub CI failed on ${context.prUrl} (${jobs.slice(0, 5).join(", ")}). isobot read the errors and is fixing them, round ${fixes.length + 1} of ${MAX_CI_FIX_ROUNDS}.`);
    return true;
  }

  /**
   * The last review, after GitHub CI passed on the commit: a fresh reviewer gets the change, CI's jobs and the review
   * made before CI, and its verdict replaces that one for the gate. CI is evidence a review before it can't have, so
   * a merge waits for this instead of a score that held back for "until CI passes". Every PR in a repo that
   * requires CI gets one.
   */
  private async finalReview(job: Job, policy: RepoPolicy, context: MergeContext): Promise<MergeContext> {
    const { github, store } = this.deps;
    const ex = this.executor(job, policy);
    const baseSha = context.baseSha!;
    const { task } = await this.taskFor(await github.issue(job.owner, job.repo, job.number));
    const jobs = await github.ciJobs?.(job.owner, job.repo, context.sha).catch(() => []) ?? [];
    await this.feed(job, { phase: "reviewing" }, "🧾 GitHub CI passed. Final review with its results…");
    const name = `final-review__${job.number}`;
    const dir = await ex.repo.createWorkspace(name, context.sha);
    try {
      const earlier = context.review;
      const review = await ex.builder.review({
        cwd: dir, task, diff: await ex.repo.diff(baseSha, context.sha), checks: formatChecks(context.checks),
        guide: (await this.reviewGuide(ex.repo, baseSha)) ?? undefined, content: job.kind === "content",
        ci: { stage: "passed", jobs, earlier: { confidence: earlier.confidence, risk: earlier.risk, summary: earlier.summary, concerns: earlier.concerns, blockers: earlier.blockers ?? [] } },
      });
      store.event(job.id, "review", `final ${review.verdict} ${review.confidence} ${review.risk}: ${review.summary}`, {
        type: "review", v: 1, round: 0, final: true, verdict: review.verdict, confidence: review.confidence, risk: review.risk,
        concerns: review.concerns, blockers: review.blockers ?? [], nits: review.nits ?? [], preExisting: review.preExisting ?? [],
      });
      await this.deps.notifier.say(job, reviewLine(review).replace("🔍 Review:", "🔍 Final review, after CI:"));
      return { ...context, review: { ...review, ...(earlier.deviceRuns ? { deviceRuns: earlier.deviceRuns } : {}) }, audited: true };
    } finally {
      await ex.repo.removeWorkspace(name).catch(() => undefined);
    }
  }

  /**
   * Whether the PR conflicts with main. If it does and it hasn't been brought up to date too often, the job is
   * queued to revise: the next build merges main in (build()) and the builder resolves the conflicts.
   */
  private async conflictsWithMain(job: Job, context: MergeContext): Promise<boolean> {
    const { store, github } = this.deps;
    const pr = await github.pull(job.owner, job.repo, context.prNumber);
    if (pr.mergeable !== false) return false;
    return this.bringUpToDate(job, context, "conflicts with main (something else merged first), so GitHub won't run CI on it");
  }

  /** Queues the job to revise: the next build merges main in, at most MAX_MAIN_ROUNDS times per job. */
  private async bringUpToDate(job: Job, context: MergeContext, why: string): Promise<boolean> {
    const { store } = this.deps;
    const rounds = store.events(job.id, 500).filter(e => e.kind === "behind_main").length;
    if (rounds >= (context.fast ? FAST_LAND_MAIN_ROUNDS : MAX_MAIN_ROUNDS)) return false;
    store.event(job.id, "behind_main", `round ${rounds + 1}`);
    store.clearFollowUp(job.id, "ci");
    store.update(job.id, { state: "queued", revising: true, attempts: 0 });
    await this.feed(job, { phase: "queued", detail: "Bringing the PR up to date with main" },
      `🔀 ${context.prUrl} ${why}. isobot will merge main in and build it again.`);
    return true;
  }

  /**
   * Whether a merge GitHub refused is worth another try instead of the owner's time. A race (a required check not
   * reported yet, another PR merging at the same moment) waits for CI again and retries, up to MAX_MERGE_RETRIES.
   * A branch protection that wants the PR up to date with main brings main in and builds again, like a conflict.
   */
  private async retryRefusedMerge(job: Job, context: MergeContext, error: Error): Promise<boolean> {
    const { store, github } = this.deps;
    const pr = await github.pull(job.owner, job.repo, context.prNumber);
    // A head that moved isn't a race: GitHub refuses the pinned sha ("Head branch was modified") and the owner decides.
    if (pr.merged || pr.state !== "open") return false;
    if (pr.mergeableState === "behind" || MERGE_BEHIND.test(error.message)) return this.bringUpToDate(job, context, "is behind main and the repository only merges PRs that are up to date with it");
    if (!MERGE_RACE.test(error.message)) return false;
    const retries = store.events(job.id, 500).filter(e => e.kind === "merge_retry" && (e.detail ?? "").startsWith(`#${context.prNumber} `)).length;
    if (retries >= MAX_MERGE_RETRIES) return false;
    store.event(job.id, "merge_retry", `#${context.prNumber} ${retries + 1}: ${error.message}`.slice(0, 500), { type: "merge_retry", v: 1, pr: context.prNumber, attempt: retries + 1, reason: error.message.slice(0, 300) });
    store.update(job.id, { state: "awaiting_ci" });
    // Keeps the deadline clock of a CI follow-up that is already running, so a stuck check still times out.
    store.schedule(job.id, "ci", new Date(this.now().getTime() + MERGE_RETRY_MS * 2 ** retries), { ...context, errors: 0, mergeRetry: true }, this.now());
    await this.feed(job, { phase: "ci", detail: "GitHub wasn't ready to merge yet; trying again" },
      `⏳ GitHub refused the merge for now (${error.message.slice(0, 200)}). isobot will wait for CI and try again.`);
    return true;
  }

  /** A claimed job waiting on other issues ("Blocked by #12"). It builds once they are all closed. */
  private async blockedFollowUp(job: Job, followUp: FollowUp): Promise<void> {
    const { store, github } = this.deps;
    if (job.state !== "blocked") return store.clearFollowUp(job.id, "blocked");
    const issue = await github.issue(job.owner, job.repo, job.number);
    if (issue.state === "closed" || hasLabel(issue, this.labels.stop)) {
      store.clearFollowUp(job.id, "blocked");
      return this.stop(job, issue);
    }
    // Read from the issue as it is now, so editing a blocker out of it takes effect.
    const open = await this.openBlockers(issue);
    if (open.length) {
      const before = (JSON.parse(followUp.payload) as { on?: string[] }).on ?? [];
      store.schedule(job.id, "blocked", new Date(this.now().getTime() + BLOCKED_POLL_MS), { on: open });
      if (open.join() !== before.join()) {
        store.event(job.id, "blocked", open.join(", "), { type: "blocked", v: 1, on: open });
        await this.feed(job, { phase: "blocked", detail: `Waiting on ${open.join(", ")}` });
      }
      return;
    }
    store.clearFollowUp(job.id, "blocked");
    store.update(job.id, { state: "queued" });
    await this.feed(job, { phase: "queued" }, "⛓ Everything this depends on is done; building it next.");
  }

  private async feed(job: Job, update: CardUpdate, post?: string, headline?: string): Promise<void> {
    await this.deps.notifier.job(job, update, post, headline);
    await this.toTree(job, (trees, ref) => trees.update(ref, job, update));
  }

  /** The job's Prompt Tree node, if its issue has a tree marker (remembered from the issue by rememberTree()). */
  private treeRef(jobId: string): TreeRef | null {
    const raw = this.deps.store.cursor(treeKey(jobId));
    return raw ? JSON.parse(raw) as TreeRef : null;
  }

  private rememberTree(jobId: string, body: string): TreeRef | null {
    const ref = parseTreeMarker(body);
    if (ref) this.deps.store.setCursor(treeKey(jobId), JSON.stringify(ref));
    return ref ?? this.treeRef(jobId);
  }

  /** Tells a Prompt Tree job's node; a reporting problem never fails the job (the reporter keeps results to resend). */
  private async toTree(job: Job, tell: (trees: TreeJobObserver, ref: TreeRef) => Promise<void>): Promise<void> {
    const ref = this.deps.trees ? this.treeRef(job.id) : null;
    if (!ref) return;
    try {
      await tell(this.deps.trees!, ref);
    } catch (error) {
      console.warn(`[tree] ${job.id}: couldn't report to ${ref.tree}/${ref.node}: ${(error as Error).message}`);
    }
  }

  private issueUrl(job: Job): string {
    return `https://github.com/${job.owner}/${job.repo}/issues/${job.number}`;
  }

  private noteCount(job: Job, more: number): number {
    return (this.deps.notifier.card(job)?.notes ?? 0) + more;
  }

  /** Discord replies are already in the thread; notes from elsewhere are echoed so the thread is the whole story. */
  private ackNotes(notes: OwnerNote[]): string {
    const echoed = notes.filter(n => n.source !== "discord").map(quoteNote);
    return [...echoed, `💬 Passing ${notes.length === 1 ? "your note" : `${notes.length} notes`} to the builder.`].join("\n\n");
  }

  private async trustedLogins(): Promise<string[]> {
    return [...await this.ownLogins(), ...(this.deps.config.trustedAuthors ?? [])];
  }

  /** Starts listening for owner notes on a newly claimed issue. Comments before the first claim are `earlier` notes: context, never a revision. */
  private async listenForNotes(job: Job): Promise<void> {
    const latest = String(maxCommentId(await this.deps.github.issueComments(job.owner, job.repo, job.number)));
    if (this.deps.store.cursor(`notes-since:${job.id}`) === null) this.deps.store.setCursor(`notes-since:${job.id}`, latest);
    this.deps.store.setCursor(`notes-read:${job.id}`, latest);
    this.deps.store.setCursor(`notes-warned:${job.id}`, latest);
  }

  /**
   * The owner's notes on a job since it was first approved (`all`), those not yet acted on (`fresh`), and what the owner
   * wrote before this runner first claimed it (`earlier`), from isobot's newest proposal on: that one replaced what came before.
   */
  private async readNotes(job: Job): Promise<{ all: OwnerNote[]; fresh: OwnerNote[]; earlier: OwnerNote[]; latest: number }> {
    const { store } = this.deps;
    const comments = await this.deps.github.issueComments(job.owner, job.repo, job.number);
    const latest = maxCommentId(comments);
    const cursor = (name: string) => {
      const key = `notes-${name}:${job.id}`;
      // Jobs from before notes existed start listening now.
      if (store.cursor(key) === null) store.setCursor(key, String(latest));
      return Number(store.cursor(key));
    };
    const trusted = await this.trustedLogins();
    const read = cursor("read");
    const since = cursor("since");
    const all = ownerNotes(comments, trusted, since).notes;
    const own = await this.ownLogins();
    const proposed = maxCommentId(comments.filter(c => isOneOf(c.author, own) && isProposalComment(c.body)));
    const earlier = ownerNotes(comments, trusted, proposed).notes.filter(n => n.id <= since);
    const untrusted = ownerNotes(comments, trusted, cursor("warned")).relayedByUntrusted;
    if (untrusted.length) {
      store.setCursor(`notes-warned:${job.id}`, String(latest));
      await this.deps.notifier.say(job, `⚠️ A Discord reply reached the issue as @${untrusted[0]}, which isobot doesn't trust, so it was ignored. ` +
        "Give the bridge a GitHub token for your account, or add that account to `trustedAuthors`.");
    }
    return { all, fresh: all.filter(n => n.id > read), earlier, latest };
  }

  /** Like readNotes, and marks the fresh notes as acted on. */
  private async takeNotes(job: Job): Promise<{ all: OwnerNote[]; fresh: OwnerNote[]; earlier: OwnerNote[] }> {
    const notes = await this.readNotes(job);
    const key = `notes-read:${job.id}`;
    if (notes.latest > Number(this.deps.store.cursor(key))) this.deps.store.setCursor(key, String(notes.latest));
    return notes;
  }

  /** Infrastructure trouble (network, GitHub, model limits) is retried, not blamed on the issue. */
  private async retryLater(job: Job, error: Error): Promise<void> {
    const { store, github } = this.deps;
    const current = store.get(job.id)!;
    if (error instanceof UsageLimitError) {
      const until = Date.now() + (error.retryAfterMs ?? 60 * 60_000);
      if (!store.pausedUntil()) {
        await this.deps.notifier.discord(`⏸ Claude usage limit reached; isobot builds pause until ${new Date(until).toISOString().slice(11, 16)} UTC.`);
      }
      store.pauseBuilds(until, error.message);
      store.requeue(job.id, until - Date.now(), error.message, false);
      await this.feed(job, { phase: "paused", detail: `Builds resume <t:${Math.floor(until / 1000)}:R>` });
      console.warn(`[build] ${job.id}: usage limit; builds paused until ${new Date(until).toISOString()}`);
      return;
    }
    if (error instanceof EnvironmentRetryError) {
      // Bounded by the alarm (ALARM_ENV_RETRIES), so it doesn't use up one of the job's attempts.
      const delay = error.retryAfterMs ?? RETRY_DELAYS_MS[0];
      store.requeue(job.id, delay, error.message, false);
      await this.feed(job, { phase: "retrying", detail: `${error.message.slice(0, 200)}\nNext try <t:${Math.floor((Date.now() + delay) / 1000)}:R>` });
      console.warn(`[build] ${job.id}: device environment, retrying on fresh devices in ${Math.round(delay / 60_000)} min`);
      return;
    }
    if (current.attempts >= MAX_ATTEMPTS) return this.fail(job, new Error(`still failing after ${MAX_ATTEMPTS} attempts: ${error.message}`));
    const delay = error instanceof Error && "retryAfterMs" in error && typeof error.retryAfterMs === "number"
      ? error.retryAfterMs
      : RETRY_DELAYS_MS[Math.min(current.attempts - 1, RETRY_DELAYS_MS.length - 1)];
    store.requeue(job.id, delay, error.message);
    await this.feed(job, { phase: "retrying", detail: `${error.message.slice(0, 200)}\nNext try <t:${Math.floor((Date.now() + delay) / 1000)}:R>` });
    console.warn(`[build] ${job.id}: transient failure, retrying in ${Math.round(delay / 60_000)} min: ${error.message}`);
    if (current.attempts === 1) {
      await github.comment(job.owner, job.repo, job.number,
        `⏳ isobot hit a temporary problem (${error.message.slice(0, 200)}) and will retry automatically.`).catch(() => undefined);
    }
  }

  /**
   * The due CI (and blocked) follow-ups alone, between passes of the loop (main.ts runs it every few seconds). Skips
   * when nothing waits for CI, and when followUp() is running, which runs them itself.
   */
  async ciFollowUps(): Promise<void> {
    if (this.followingUp || !this.deps.store.inState("awaiting_ci").length) return;
    this.followingUp = true;
    try {
      await this.runFollowUps();
    } finally {
      this.followingUp = false;
    }
  }

  /** Follows PRs that wait for a human: merged → release; closed → done; stop label → stopped. */
  async followUp(): Promise<void> {
    // ciFollowUps() is mid-pass: wait for it rather than skip, so the loop's own follow-up always runs.
    while (this.followingUp) await new Promise(resolve => setTimeout(resolve, 200));
    this.followingUp = true;
    try {
      await this.followUpPass();
    } finally {
      this.followingUp = false;
    }
  }

  private async followUpPass(): Promise<void> {
    const { github, store } = this.deps;
    // Leases first: a Mac back from sleep learns which of its jobs another runner took over before it acts on them.
    await this.renewLeases();
    await this.runFollowUps();
    await this.resumeReleases();
    // Files the owner shared after a build moved on (owner grants): the job's PR is revised with them.
    const late = this.deps.lateGrants ? await this.deps.lateGrants().catch(error => { console.warn(`[grants] ${(error as Error).message}`); return []; }) : [];
    for (const job of store.inState("pr_open")) {
      try {
        if (!job.prNumber) continue;
        // Back after being away: the leader may have taken this PR over meanwhile (adoptAwayPrs()).
        const taker = store.takenOverBy(job.id, this.runnerId, job.updatedAt);
        if (taker) {
          store.event(job.id, "claim", `taken over by ${taker}`, { type: "claim", v: 1, runner: this.runnerId, outcome: "superseded", holder: taker });
          store.forget(job.id);
          store.setCursor(leaseKey(job.id), "");
          console.warn(`[follow-up] ${job.id}: runner ${taker} took its PR over while this one was away; dropping it here`);
          continue;
        }
        const pr: PullRequest = await github.pull(job.owner, job.repo, job.prNumber);
        if (pr.merged && pr.mergeCommitSha) {
          await github.removeLabel(job.owner, job.repo, job.number, this.labels.review);
          const issue = await github.issue(job.owner, job.repo, job.number);
          if (hasLabel(issue, this.labels.stop)) {
            store.update(job.id, { state: "stopped" });
            continue;
          }
          store.finishEffect(mergeKey(job.id, pr.number), job.id, pr.mergeCommitSha);
          store.update(job.id, { state: "merged" });
          await this.feed(job, { phase: "merged" }, `✅ ${pr.url} was merged.`);
          await this.afterMerge(store.get(job.id)!, pr.mergeCommitSha, this.jobPolicy(job));
        } else if (pr.state === "closed") {
          store.update(job.id, { state: "closed" });
          await github.removeLabel(job.owner, job.repo, job.number, this.labels.review);
          await this.feed(job, { phase: "closed" }, `⏹ ${pr.url} was closed without merging.`);
        } else if (job.branch && late.some(g => g.job === sandboxName(job.owner, job.repo, job.branch!))) {
          const granted = late.filter(g => g.job === sandboxName(job.owner, job.repo, job.branch!));
          store.setCursor(`grant-late:${job.id}`, JSON.stringify(granted.map(g => g.path)));
          for (const g of granted) await this.deps.consumeGrant?.(g.id);
          store.update(job.id, { state: "queued", revising: true, attempts: 0 });
          await this.feed(job, { phase: "queued", detail: "Revising the PR with the files you shared" },
            `🔓 You shared ${granted.map(g => `\`${g.path}\``).join(", ")} after the build moved on; isobot will revise ${pr.url} with it.`);
        } else if ((await this.readNotes(job)).fresh.length) {
          // The owner asked for changes on the open PR: revise it, continuing the builder's session.
          store.update(job.id, { state: "queued", revising: true, attempts: 0 });
          await this.feed(job, { phase: "queued", detail: "Revising the PR with your note" }, `💬 Got your note; isobot will revise ${pr.url}.`);
        }
      } catch (error) {
        console.warn(`[follow-up] ${job.id}: ${(error as Error).message}`);
      }
    }
    for (const job of store.inState("awaiting_ship")) {
      let issue: Issue;
      try {
        issue = await github.issue(job.owner, job.repo, job.number);
      } catch (error) {
        console.warn(`[ship] ${job.id}: ${(error as Error).message}`);
        continue;
      }
      if (!hasLabel(issue, this.labels.ship) || hasLabel(issue, this.labels.stop)) continue;
      try {
        await github.removeLabel(job.owner, job.repo, job.number, this.labels.ship);
        const pr = await github.pull(job.owner, job.repo, job.prNumber!);
        const policy = this.jobPolicy(job);
        await this.feed(job, { phase: "shipping" });
        // Your ship label is the go-ahead, also to run a ship step a restart interrupted again.
        const key = releaseKey(job.id, "ship", pr.mergeCommitSha!);
        store.startEffect(key, job.id);
        const report = await this.release(job, pr.mergeCommitSha!, policy.release.onShip, "ship");
        // Killed by a restart: leave it `started` for resumeReleases() to report.
        if (this.shuttingDown) continue;
        store.finishEffect(key, job.id, { passed: report.passed } satisfies ReleaseResult);
        store.update(job.id, { state: report.passed ? "shipped" : "awaiting_ship", lastError: report.passed ? null : "ship step failed" });
        await github.comment(job.owner, job.repo, job.number, report.passed
          ? `🚀 Ship step finished:\n${formatChecks(report)}`
          : `❌ Ship step failed; fix it and add \`${this.labels.ship}\` again to retry:\n${formatChecks(report)}`);
        await this.feed(job, { phase: report.passed ? "shipped" : "shipFailed" }, `${report.passed ? "🚀 Ship step finished" : "❌ Ship step failed"}:\n${checksSummary(report)}`,
          `${report.passed ? "🚀" : "❌"} **${job.id}** ship step ${report.passed ? "finished" : "failed"}`);
      } catch (error) {
        if (this.shuttingDown) continue;
        await github.comment(job.owner, job.repo, job.number,
          `❌ The ship step couldn't start (${(error as Error).message}). Add \`${this.labels.ship}\` again to retry.`).catch(() => undefined);
        await this.feed(job, { phase: "shipFailed", detail: (error as Error).message.slice(0, 300) });
      }
    }
    await this.answerFinished();
  }

  /**
   * Approves an issue to build again for the owner: a "retry" reply in the job's Discord thread or on the issue,
   * `runner retry`, or auto-retry. It adds the ready label with the runner's own (trusted) token, so the usual claim
   * follows on the next pass, with every note since the first approval going to the builder. A job keyed by a pull
   * request (one isobot is landing) gets the land label instead: discovery reads the ready label on issues only, so
   * on a PR it would sit there unclaimed.
   */
  async rebuild(owner: string, repo: string, number: number): Promise<{ ok: boolean; message: string }> {
    const { github, store } = this.deps;
    const job = store.get(storeId(owner, repo, number));
    if (job && !REBUILDABLE.includes(job.state)) {
      return { ok: false, message: `isobot is already on this (${job.state.replace("_", " ")}${job.prNumber ? `, PR #${job.prNumber}` : ""}), so there's nothing to retry.` };
    }
    const issue = await github.issue(owner, repo, number);
    if (issue.state === "closed") return { ok: false, message: `${issue.url} is closed; reopen it to build it again.` };
    if (hasLabel(issue, this.labels.stop)) return { ok: false, message: `${issue.url} has \`${this.labels.stop}\`; remove it to build it again.` };
    await github.addLabels(owner, repo, number, [issue.pullRequest ? this.labels.land : this.labels.ready]);
    return { ok: true, message: `🔁 Building ${issue.url} again; isobot picks it up on its next pass.` };
  }

  /**
   * 🧹 from Discord (the cleanup label): drops the issue from isobot. Waits for a running build to
   * stop, then removes the job's local workspaces and refs, strips isobot's labels, and closes the
   * issue as not planned. An open PR is left alone; close it on GitHub if it should go too.
   */
  async cleanUp(): Promise<void> {
    const { github, store } = this.deps;
    for (const { owner, repo } of configuredRepos(this.deps.config)) {
      let issues: Issue[];
      try {
        issues = await github.issuesWithLabel(owner, repo, this.labels.cleanup);
      } catch (error) {
        console.warn(`[cleanup] ${owner}/${repo}: ${(error as Error).message}`);
        continue;
      }
      for (const issue of issues) {
        const id = storeId(owner, repo, issue.number);
        if (this.running.has(id) || this.releases.has(id)) continue;
        if (this.deps.role === "builder" || ((this.deps.role === "auto" || this.deps.role === "control") && !this.deps.leading?.())) {
          // The primary (or leader) closes the issue and strips the labels; a builder only drops a job of its own and its leftovers.
          const job = store.get(id);
          if (!job || this.cleanedHere.has(id)) continue;
          try {
            if (["queued", "blocked", "building", "awaiting_ci"].includes(job.state)) store.update(id, { state: "stopped" });
            store.clearFollowUp(id);
            const removed = await this.deps.repo(owner, repo).purge(issue.number);
            this.cleanedHere.add(id);
            console.log(`[cleanup] ${id}: ${removed.length} local item(s) removed; the primary closes the issue`);
          } catch (error) {
            console.warn(`[cleanup] ${id}: ${(error as Error).message}`);
          }
          continue;
        }
        try {
          // Closing an issue is the owner's call, like approving one.
          const by = await github.labeledBy(owner, repo, issue.number, this.labels.cleanup);
          if (!by || !(await this.isTrusted(by))) {
            await github.removeLabel(owner, repo, issue.number, this.labels.cleanup);
            await github.comment(owner, repo, issue.number, `isobot only cleans up for its owner; \`${this.labels.cleanup}\` was added by @${by ?? "unknown"}.`);
            continue;
          }
          const job = store.get(id);
          if (job && ["queued", "blocked", "building", "awaiting_ci"].includes(job.state)) store.update(id, { state: "stopped" });
          store.clearFollowUp(id);
          const removed = await this.deps.repo(owner, repo).purge(issue.number);
          const ours = [this.labels.proposed, this.labels.ready, this.labels.building, this.labels.review, this.labels.failed, this.labels.ship, this.labels.stop, this.labels.auto];
          for (const label of ours) if (hasLabel(issue, label)) await github.removeLabel(owner, repo, issue.number, label);
          const pr = job?.prNumber && job.state === "pr_open" ? ` PR #${job.prNumber} is still open; close it if it should go too.` : "";
          await github.comment(owner, repo, issue.number,
            `🧹 Dismissed from Discord: isobot closed this and removed ${removed.length ? removed.map(r => `\`${r}\``).join(", ") : "its labels (nothing was left on the runner)"}.${pr}`);
          await github.closeIssue(owner, repo, issue.number, "not_planned");
          // Last, so a failure above is retried on the next pass.
          await github.removeLabel(owner, repo, issue.number, this.labels.cleanup);
          if (job) await this.feed(store.get(id)!, { phase: "cleaned" }, `🧹 Dismissed: closed the issue and cleaned up.${pr}`);
          console.log(`[cleanup] ${id}: ${removed.length} local item(s) removed, issue closed`);
        } catch (error) {
          console.warn(`[cleanup] ${id}: ${(error as Error).message}`);
        }
      }
    }
  }

  /**
   * A reply on a finished job can't change it: "retry" builds it again, anything else gets told what would.
   * Every job that finished in the last 48 hours is covered, however many there are (a release train finishes
   * a batch at once): one repository-wide comment listing per poll finds the issues with new comments, and
   * only those have their notes read.
   */
  private async answerFinished(): Promise<void> {
    const byRepo = new Map<string, Job[]>();
    for (const job of this.deps.store.recentlyFinished(FINISHED_NOTES_HOURS, 1000)) {
      const key = `${job.owner}/${job.repo}`.toLowerCase();
      byRepo.set(key, [...(byRepo.get(key) ?? []), job]);
    }
    for (const [key, jobs] of byRepo) {
      const cursorKey = `finished-notes-since:${key}`;
      const checkedAt = this.now().getTime();
      const since = this.deps.store.cursor(cursorKey) ?? new Date(checkedAt - FINISHED_NOTES_HOURS * 3_600_000).toISOString();
      let commented: Set<number>;
      try {
        commented = await this.deps.github.commentedSince(jobs[0].owner, jobs[0].repo, since);
      } catch (error) {
        console.warn(`[notes] ${key}: ${(error as Error).message}`);
        continue;
      }
      const ok = await this.answerFinishedJobs(jobs.filter(job => commented.has(job.number)));
      // A minute of overlap for clock skew: notes already acted on are skipped by each job's own cursor.
      // When a job failed, the window stays put so its comment is looked at again on the next poll.
      // The window moves only when comments came back: an unchanged `since` keeps the URL the same, so a quiet repository
      // costs a free 304 (github.ts) instead of a counted call every poll.
      if (ok && commented.size) this.deps.store.setCursor(cursorKey, new Date(checkedAt - 60_000).toISOString());
    }
  }

  /** answerFinished for the jobs with new comments; false when one of them couldn't be handled. */
  private async answerFinishedJobs(jobs: Job[]): Promise<boolean> {
    let ok = true;
    for (const job of jobs) {
      try {
        const { fresh } = await this.takeNotes(job);
        if (!fresh.length) continue;
        if (fresh.some(note => asksToRetry(note.text))) {
          const { message } = await this.rebuild(job.owner, job.repo, job.number);
          await this.deps.notifier.say(job, message);
          continue;
        }
        if (!this.deps.notifier.threads) continue;
        const again = `reply \`retry\` here (or add \`${this.labels.ready}\` to the issue) to build it again with your notes, or open a new issue`;
        await this.deps.notifier.say(job, job.state === "failed"
          ? `💬 Got your note. This job failed, so nothing is running: ${again}.`
          : `💬 Got your note, but this job is already ${job.state.replace("_", " ")}, so there's no open PR to revise. To change more, ${again}.`);
      } catch (error) {
        ok = false;
        console.warn(`[notes] ${job.id}: ${(error as Error).message}`);
      }
    }
    return ok;
  }

  /** A PR that merged before the build got to it (see build()): record the merge and release as usual. */
  private async adoptMerge(job: Job, pr: PullRequest, policy: RepoPolicy): Promise<void> {
    const { github, store } = this.deps;
    store.finishEffect(mergeKey(job.id, pr.number), job.id, pr.mergeCommitSha);
    await github.removeLabel(job.owner, job.repo, job.number, this.labels.building);
    await github.removeLabel(job.owner, job.repo, job.number, this.labels.review);
    store.update(job.id, { state: "merged" });
    store.event(job.id, "adopted_merge", pr.mergeCommitSha);
    await this.feed(job, { phase: "merged" }, `✅ ${pr.url} is already merged; carrying on from the merge.`);
    await this.afterMerge(store.get(job.id)!, pr.mergeCommitSha!, policy);
  }

  /**
   * Release steps a restart left behind, from the effect ledger. One that never started runs now. One
   * that was running when the runner stopped may have partly happened: it runs again only when the repo
   * marks its onMerge commands `replaySafe`, or when you ask (`runner release`, or the ship label for a
   * ship step); otherwise you're told once. Jobs merged before the ledger existed are left alone.
   */
  private async resumeReleases(): Promise<void> {
    const { store } = this.deps;
    for (const job of store.inState("merged", "awaiting_ship")) {
      if (this.running.has(job.id) || this.releases.has(job.id) || job.prNumber === null) continue;
      const merge = store.effect(mergeKey(job.id, job.prNumber));
      if (merge?.status !== "done" || !merge.result) continue;
      const mergeSha = JSON.parse(merge.result) as string;
      try {
        if (job.state === "awaiting_ship") {
          const ship = store.effect(releaseKey(job.id, "ship", mergeSha));
          if (ship?.status === "started") await this.reportInterrupted(job, ship.key, "ship", mergeSha);
          continue;
        }
        const policy = this.jobPolicy(job);
        if (job.state !== "merged" || !policy.release.onMerge.length) continue;
        const release = store.effect(releaseKey(job.id, "merge", mergeSha));
        if (!release || release.status === "started" || release.status === "requested") await this.afterMerge(job, mergeSha, policy);
      } catch (error) {
        console.warn(`[release] ${job.id}: couldn't resume: ${(error as Error).message}`);
      }
    }
  }

  /** You asked to run a merged job's release again (`runner release`); the running runner picks it up. */
  async requestRelease(owner: string, repo: string, number: number): Promise<{ ok: boolean; message: string }> {
    const { store } = this.deps;
    const job = store.get(storeId(owner, repo, number));
    const policy = this.policyOf(owner, repo, job?.kind ?? "issue");
    const merge = job?.prNumber != null ? store.effect(mergeKey(job.id, job.prNumber)) : null;
    if (!job || merge?.status !== "done" || !merge.result) return { ok: false, message: `isobot has no merge on record for ${owner}/${repo}#${number}.` };
    if (!policy.release.onMerge.length) return { ok: false, message: `${owner}/${repo} has no release.onMerge commands.` };
    if (job.state !== "merged") return { ok: false, message: `${job.id} is ${job.state.replace("_", " ")}, so there's no release to run again.` };
    store.requestEffect(releaseKey(job.id, "merge", JSON.parse(merge.result) as string), job.id);
    return { ok: true, message: `📦 Release of ${job.id} requested; the runner runs it on its next pass.` };
  }

  private async reportInterrupted(job: Job, key: string, step: "merge" | "ship", sha: string): Promise<void> {
    const { github, store } = this.deps;
    store.setEffectStatus(key, "interrupted");
    store.update(job.id, { lastError: `${step === "ship" ? "ship step" : "release"} interrupted by a runner restart` });
    const ref = `${job.owner}/${job.repo}#${job.number}`;
    const message = step === "ship"
      ? `⚠️ The ship step for ${sha.slice(0, 12)} was interrupted by a runner restart and may have partly run. isobot never reruns a ship step by itself. Check what it did, then add \`${this.labels.ship}\` again to run it again.`
      : `⚠️ The release of ${sha.slice(0, 12)} was interrupted by a runner restart and may have partly run. isobot doesn't rerun it by itself, because this repository's release commands aren't marked safe to repeat (\`release.replaySafe\`). Check what it did, then run \`npm run runner -- release ${ref}\` to run it again.`;
    await github.comment(job.owner, job.repo, job.number, message);
    await this.feed(job, { phase: step === "ship" ? "shipFailed" : "releaseFailed", detail: "Interrupted by a runner restart" }, message,
      `⚠️ **${job.id}** ${step === "ship" ? "ship step" : "release"} interrupted by a restart`);
  }

  private async afterMerge(job: Job, mergeSha: string, policy: RepoPolicy): Promise<void> {
    const { github, store } = this.deps;
    // A Prompt Tree PR merged into its parent turn's branch isn't on the default branch: nothing to release.
    const tree = this.treeRef(job.id);
    const defaultBranch = await github.defaultBranch(job.owner, job.repo);
    if (tree && tree.base !== defaultBranch) return;
    // Nor is any other PR into another branch (screentime.md's `cloud`). A failed read releases as before.
    if (!tree && job.prNumber !== null) {
      const into = (await github.pull(job.owner, job.repo, job.prNumber).catch(() => null))?.baseRef;
      if (into && into !== defaultBranch) {
        store.event(job.id, "not_released", `merged into ${into}, not ${defaultBranch}: nothing to release yet`);
        return;
      }
    }
    try { this.deps.onMerged?.(job.owner, job.repo); } catch (error) { console.warn(`[pipeline] after-merge hook: ${(error as Error).message}`); }
    if (policy.release.onMerge.length) {
      const key = releaseKey(job.id, "merge", mergeSha);
      const prior = store.effect(key);
      if (prior?.status === "done") {
        // Released already (a restart came after it): only a passing release goes on to the ship step.
        if (!prior.result || !(JSON.parse(prior.result) as ReleaseResult).passed) return;
      } else if (prior?.status === "interrupted" || (prior?.status === "started" && !policy.release.replaySafe)) {
        if (prior.status === "started") await this.reportInterrupted(job, key, "merge", mergeSha);
        return;
      } else {
        // Beside the cycle: the deploy, then the ship step if it passed.
        this.queueRelease(job, async () => {
          await this.runRelease(job, key, mergeSha, policy);
          if (store.get(job.id)?.state === "released") await this.awaitShip(job, policy);
        });
        return;
      }
    }
    await this.awaitShip(job, policy);
  }

  /** A repo with onShip commands waits for the ship label after its release. */
  private async awaitShip(job: Job, policy: RepoPolicy): Promise<void> {
    const { github, store } = this.deps;
    if (policy.release.onShip.length) {
      store.update(job.id, { state: "awaiting_ship" });
      await github.comment(job.owner, job.repo, job.number,
        `🛳 Ready to ship. Add the \`${this.labels.ship}\` label to run: ${policy.release.onShip.map(c => `\`${c}\``).join(", ")}`);
      await this.feed(job, { phase: "ship" }, `🛳 Ready to ship. Add \`${this.labels.ship}\` to the issue to run: ${policy.release.onShip.map(c => `\`${c}\``).join(", ")}`);
    }
  }

  /** Runs onMerge once, recorded in the ledger before and after. Leaves state `released` when it passed. */
  private async runRelease(job: Job, key: string, mergeSha: string, policy: RepoPolicy): Promise<void> {
    const { github, store } = this.deps;
    let report: CheckReport;
    await this.feed(job, { phase: "releasing" });
    store.startEffect(key, job.id);
    try {
      report = await this.release(job, mergeSha, policy.release.onMerge, "merge");
    } catch (error) {
      report = { configured: true, passed: false, results: [{ command: "prepare release checkout", ok: false, output: (error as Error).message }] };
    }
    // Killed by a restart: it stays `started`, and resumeReleases() decides on the next start.
    if (this.shuttingDown) return;
    store.finishEffect(key, job.id, { passed: report.passed } satisfies ReleaseResult);
    store.update(job.id, { state: report.passed ? "released" : "merged", lastError: report.passed ? null : "release failed" });
    await github.comment(job.owner, job.repo, job.number, `${report.passed ? "📦 Released" : "❌ Release failed"}:\n${formatChecks(report)}`);
    await this.feed(job, { phase: report.passed ? "released" : "releaseFailed" }, `${report.passed ? "📦 Released" : "❌ Release failed"}:\n${checksSummary(report)}`,
      `${report.passed ? "📦" : "❌"} **${job.id}** release ${report.passed ? "finished" : "failed"}`);
  }

  private async release(job: Job, sha: string, commands: string[], label: string): Promise<CheckReport> {
    const repo = this.deps.repo(job.owner, job.repo);
    await repo.sync(await this.deps.github.defaultBranch(job.owner, job.repo));
    const name = `release__${job.number}-${label}`;
    const dir = await repo.checkoutAt(sha, name);
    try {
      return await this.deps.checks(dir, commands, { timeoutMs: 90 * 60_000, sandbox: false });
    } finally {
      await repo.removeWorkspace(name).catch(() => undefined);
    }
  }

  /**
   * Publishes the builder's captures to the isobot/media branch for the PR body. Never fails the job:
   * a capture problem only costs the pictures.
   */
  private async publishMedia(job: Job, repo: RepoOps, dir: string, sha: string): Promise<{ files: MediaFile[]; markdown: string; notes: string[] }> {
    const { files, skipped } = collectMedia(dir);
    if (files.length === 0) return { files, markdown: "", notes: skipped };
    try {
      const prefix = `${job.number}/${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}-${sha.slice(0, 8)}`;
      const urls = await repo.publishMedia(prefix, files, `Media for #${job.number} at ${sha.slice(0, 8)}`);
      return { files, markdown: mediaMarkdown(files, urls), notes: skipped };
    } catch (error) {
      console.warn(`[media] ${job.id}: publishing failed: ${(error as Error).message}`);
      return { files, markdown: "", notes: [...skipped, `couldn't publish to GitHub: ${(error as Error).message.slice(0, 200)}`] };
    }
  }

  private async stop(job: Job, issue: Issue): Promise<void> {
    this.deps.store.update(job.id, { state: "stopped" });
    await this.deps.github.removeLabel(job.owner, job.repo, job.number, this.labels.building);
    if (issue.state === "open") await this.deps.github.comment(job.owner, job.repo, job.number, "⏹ isobot stopped working on this issue.");
    await this.feed(job, { phase: "stopped" }, "⏹ Stopped.");
    await this.toTree(job, (trees, ref) => trees.ended(ref, job, {
      reason: issue.state === "closed" ? "The issue was closed before isobot built it." : "Stopped on GitHub (the stop label).",
      issueNumber: job.number, issueUrl: issue.url,
    }));
  }

  /**
   * The builder found nothing to change because the issue is already done on the default branch (most often a crash
   * fixed by other work and not yet released). That's an answer, not a failure: the issue closes as completed with the
   * builder's explanation, and nothing waits on the owner.
   */
  private async closeAlreadyDone(job: Job, said: string): Promise<void> {
    const { github, store } = this.deps;
    store.update(job.id, { state: "closed", lastError: null });
    store.setCursor(checkpointKey(job.id), "");
    store.event(job.id, "already_done", said.slice(0, 1000), { type: "already_done", v: 1 });
    await github.removeLabel(job.owner, job.repo, job.number, this.labels.building);
    await github.comment(job.owner, job.repo, job.number,
      `✅ isobot made no changes: this is already done on the default branch.\n\nBuilder said:\n\n${quote(said, 40)}\n\n` +
      `Closing as completed. If it isn't actually fixed, reopen the issue and comment \`retry\` with what's still wrong.`);
    await github.closeIssue(job.owner, job.repo, job.number, "completed");
    await this.feed(job, { phase: "closed", detail: "Already done on the default branch" }, `✅ Nothing to change: already done on the default branch. Closed the issue.`,
      `✅ **${job.owner}/${job.repo}#${job.number}** ${job.title}: already done on the default branch, closed`);
    await this.toTree(job, (trees, ref) => trees.ended(ref, job, {
      reason: `isobot made no changes: the builder found this already done on \`${ref.base}\`.\n\n${said.slice(0, 4000)}`,
      issueNumber: job.number, issueUrl: this.issueUrl(job),
    }));
  }

  /**
   * The issue a builder that changed nothing named with `Duplicate of #n:`, when that is a real issue in the same
   * repository that isn't this one and wasn't itself closed as not planned or a duplicate. Otherwise null.
   */
  private async duplicateTarget(job: Job, said: string): Promise<number | null> {
    const named = /^\s*\**\s*Duplicate of #(\d+)\b/im.exec(said);
    const number = named ? Number(named[1]) : NaN;
    if (!Number.isInteger(number) || number === job.number) return null;
    try {
      const other = await this.deps.github.issue(job.owner, job.repo, number);
      if (other.pullRequest || (other.state === "closed" && (other.stateReason ?? "completed") !== "completed")) return null;
      return duplicateOf(said, new Set([number]));
    } catch {
      return null;
    }
  }

  /** The builder found another issue already covers this one: it closes as a duplicate of that issue, like closeAlreadyDone. */
  private async closeDuplicate(job: Job, of: number, said: string): Promise<void> {
    const { github, store } = this.deps;
    store.update(job.id, { state: "closed", lastError: null });
    store.setCursor(checkpointKey(job.id), "");
    store.event(job.id, "duplicate", said.slice(0, 1000), { type: "duplicate", v: 1, of });
    await github.removeLabel(job.owner, job.repo, job.number, this.labels.building);
    await closeAsDuplicate(github, job.owner, job.repo, job.number, of, `isobot made no changes: the builder found #${of} already covers this.\n\nBuilder said:\n\n${quote(said, 40)}`);
    await this.feed(job, { phase: "closed", detail: `Duplicate of #${of}` }, `🔗 Nothing to build: this is the same problem as #${of}. Closed it as a duplicate.`,
      `🔗 **${job.owner}/${job.repo}#${job.number}** ${job.title}: duplicate of #${of}, closed`);
    await this.toTree(job, (trees, ref) => trees.ended(ref, job, {
      reason: `isobot made no changes: the builder found #${of} already covers this.\n\n${said.slice(0, 4000)}`,
      issueNumber: job.number, issueUrl: this.issueUrl(job),
    }));
  }

  private async fail(job: Job, error: Error, notify = true): Promise<void> {
    if (this.shuttingDown) return;
    const message = error.message.slice(0, 6000);
    console.error(`[build] ${job.id} failed: ${message}`);
    this.deps.store.update(job.id, { state: "failed", lastError: message });
    // A retry after a failure starts from the task, not from work a temporary problem left behind.
    this.deps.store.setCursor(checkpointKey(job.id), "");
    try {
      await this.deps.github.removeLabel(job.owner, job.repo, job.number, this.labels.building);
      await this.deps.github.addLabels(job.owner, job.repo, job.number, [this.labels.failed]);
      await this.deps.github.comment(job.owner, job.repo, job.number,
        `⚠️ isobot couldn't finish this: ${message}\n\nEdit the issue or comment to clarify, then comment \`retry\` (or add \`${this.labels.ready}\`) to try again.`);
    } catch (githubError) {
      console.error(`[build] ${job.id}: could not report failure: ${(githubError as Error).message}`);
    }
    await this.feed(job, { phase: "failed", detail: message.split("\n")[0].slice(0, 300) },
      `⚠️ isobot couldn't finish this:\n${message.slice(0, 1500)}\n\nReply \`retry\` here to try again. Anything else you say first (or in the same reply, e.g. \`retry, and use the system font\`) goes to the builder.`,
      notify ? `⚠️ **${job.id}** failed: ${message.slice(0, 300)}` : undefined);
    await this.toTree(job, (trees, ref) => trees.ended(ref, job, { reason: `isobot couldn't build this: ${message}`, issueNumber: job.number, issueUrl: this.issueUrl(job) }));
  }
}

/**
 * Whether a builder that changed nothing says the work is already done: the `Already done:` line BUILDER_RULES asks
 * for, or the plain words builders used before that rule ("already fixed on `main`").
 */
export function alreadyDone(summary: string): boolean {
  if (/^\W*already done\W*:/im.test(summary)) return true;
  return /\balready (?:fixed|implemented|done|resolved|in place|handled)\b[^.\n]{0,40}\bon\s+`?(?:main|master|the (?:default|base) branch)\b/i.test(summary);
}

export function buildTask(issue: Pick<Issue, "title" | "url" | "body">, policy: RepoPolicy): string {
  const body = stripHtmlComments(issue.body)
    .replace(/^@codex implement this\s*$/gim, "")
    .replace(/^<sub>Proposed by isobot triage[\s\S]*?<\/sub>\s*$/gim, "")
    .trim();
  return [
    `# ${issue.title}`,
    `GitHub issue: ${issue.url}`,
    body || "(no description)",
    ...(policy.notes ? ["## Repository notes from the owner", policy.notes] : []),
  ].join("\n\n");
}

/** For a PR isobot takes over (`isobot:land`): the reviewer judges the PR's whole change, not only isobot's fixes. */
const LAND_TASK = "You are landing an existing pull request someone else wrote: the task below is its title and description. " +
  "Judge and finish the PR's whole change as it stands against the branch it merges into, not only what isobot adds.";

const LAND_FEEDBACK = "This branch is an existing pull request you were asked to land, written by someone else. The branch it merges into " +
  "was just merged in. Keep the PR's scope and intent: resolve any conflicts, make the repository's checks pass, and fix what " +
  "they show is broken. Don't add features, rename things or refactor beyond what landing it needs. If the PR can't land as " +
  "written (it needs a decision only its author can make), make no changes and say why.";

/** isobot's report on a PR it is landing, posted as a comment so the author's description stays theirs. */
function landComment(input: { run: string; rounds?: { label: string; summary: string }[]; checks: CheckReport; review: Review; security?: SecurityReview | null; diff: DiffStat; media?: string }): string {
  const { run, checks, review, diff } = input;
  const rounds = (input.rounds ?? []).filter(r => r.summary.trim());
  return [
    `## 🛬 isobot's landing report`,
    `${diff.files.length} files, ${diff.changedLines} lines against the default branch.`,
    "### What isobot did",
    run || "(builder gave no summary)",
    ...(rounds.length ? [`<details><summary>Later rounds (${rounds.length})</summary>\n\n${rounds.map(r => `**${r.label}:** ${r.summary}`).join("\n\n")}\n\n</details>`] : []),
    ...(input.media ? ["### Screenshots", input.media] : []),
    "### Runner checks",
    formatChecks(checks),
    "### Independent review",
    reviewSection(review, input.security),
  ].join("\n\n").slice(0, 65_000);
}

function prBody(input: { issue: Issue; run: string; rounds?: { label: string; summary: string }[]; checks: CheckReport; review: Review; security?: SecurityReview | null; diff: DiffStat; media?: string }): string {
  const { issue, run, checks, review, diff } = input;
  const rounds = (input.rounds ?? []).filter(r => r.summary.trim());
  return [
    `Closes #${issue.number}`,
    "## Summary",
    run || "(builder gave no summary)",
    ...(rounds.length ? [`<details><summary>Later rounds (${rounds.length})</summary>\n\n${rounds.map(r => `**${r.label}:** ${r.summary}`).join("\n\n")}\n\n</details>`] : []),
    ...(input.media ? ["## Screenshots", input.media] : []),
    "## Runner checks",
    formatChecks(checks),
    "## Independent review",
    reviewSection(review, input.security),
    `<sub>${diff.files.length} files · ${diff.changedLines} lines changed · built by isobot</sub>`,
  ].join("\n\n");
}

/**
 * The review on a PR: verdict, summary, concerns tagged by kind (Important blocks, Nit and Pre-existing never do),
 * what verifiers dropped, and the security pass.
 */
export function reviewSection(review: Review, security?: SecurityReview | null): string {
  const lines = [
    ...review.concerns.map(c => `- **Important:** ${c}`),
    ...(review.nits ?? []).map(n => `- **Nit:** ${n}`),
    ...(review.preExisting ?? []).map(p => `- **Pre-existing:** ${p}`),
  ];
  const dropped = review.rejected?.length
    ? `\n\n<details><summary>Concerns verifiers dropped (${review.rejected.length})</summary>\n\n${review.rejected.map(r => `- ${r.concern}\n  - ${r.reason}`).join("\n")}\n\n</details>`
    : "";
  const sec = security
    ? `\n\n**Security pass:** ${security.summary || "done"}${security.findings.length ? `\n${security.findings.map(f => `- **${f.severity}:** ${f.title} (${f.files.join(", ")})`).join("\n")}` : ""}`
    : "";
  return `**${review.verdict}** · confidence ${review.confidence.toFixed(2)} · risk ${review.risk}\n\n${review.summary}${lines.length ? `\n\n${lines.join("\n")}` : ""}${dropped}${needsYou(review)}${sec}`;
}

/** The doubts only the owner can settle, as a section for a PR body or hand-off comment ("" when there are none). */
function needsYou(review: Review): string {
  const blockers = review.blockers ?? [];
  const devices = deviceSection(review.deviceRuns ?? [], review.deviceChecks ?? []);
  return `${blockers.length ? `\n\n**Needs you** (code can't settle these):\n${blockers.map(b => `- ${b}`).join("\n")}` : ""}${devices}`;
}

function conflictFeedback(conflicts: string[], base: string): string {
  return [
    `Other changes merged into ${base} since this branch was built, and merging ${base} in conflicts in:`,
    conflicts.slice(0, 30).map(f => `- ${f}`).join("\n"),
    "The merge is in progress in your workspace. Resolve every conflict keeping both sides: the other pages, links and " +
      `entries from ${base} stay, and this branch's additions go on top. Where a file is generated by the site's build ` +
      "(a sitemap, an index, a rendered page), resolve its source and rebuild it instead of hand-merging the output. " +
      "Leave no conflict markers, rerun the checks, and commit.",
  ].join("\n\n");
}

function pathFeedback(stray: { protected: string[]; outside: string[] }, allowed: string[]): string {
  const list = (files: string[]) => files.slice(0, 20).map(f => `- ${f}`).join("\n");
  return [
    "This content can't publish: it changes files the content train may not touch.",
    ...(stray.protected.length ? [`Protected (CI, headers, workers, manifests, agent config):\n${list(stray.protected)}`] : []),
    ...(stray.outside.length ? [`Outside the site's content paths:\n${list(stray.outside)}`] : []),
    `Content may only change:\n${allowed.map(g => `- ${g}`).join("\n")}`,
    "Put each of these files back as it was before your first commit on this branch (or delete it if you added it), " +
      "then make the content work without them: drop the part that needed them, or do it within the allowed files. " +
      "If a file is regenerated by the site's build, change the source so the build no longer touches it. Rebuild, rerun the checks and commit.",
  ].join("\n\n");
}

function securityFeedback(concerns: string[]): string {
  return [
    "A security pass on your change found problems that keep it from merging:",
    concerns.map(c => `- ${c}`).join("\n"),
    "Fix each at its root with the smallest change that closes it, and add a test that would have caught it where the code is testable. " +
      "If a finding is wrong about the code, say so in your summary with the file and line that show it, instead of working around it. " +
      "Never quote a secret's value, and never weaken or skip tests.",
  ].join("\n\n");
}

function reviewFeedback(review: Review, shortfalls: string[], reconsider = false, onDevice = false): string {
  const concerns = review.concerns.map(c => `- ${c}`).join("\n");
  const blockers = (review.blockers ?? []).map(b => `- ${b}`).join("\n");
  const head = review.verdict === "request_changes"
    ? [`An independent reviewer requested changes (confidence ${review.confidence.toFixed(2)}, risk ${review.risk}):`, review.summary]
    : [`An independent reviewer approved, but the change can't merge yet: ${shortfalls.join("; ")}.`, `Reviewer's summary:\n\n${review.summary}`];
  return [
    ...head,
    ...(reconsider ? ["This is the last review round, after several that didn't settle it. Before patching again, step back: " +
      "if the same kinds of problem keep coming back, the approach is the problem. Consider a simpler or different way to do the task, " +
      "even if it means rewriting what you have, and say in your summary which you chose and why."] : []),
    concerns ? `Concerns to resolve (each names a class of problem; fix every place it occurs, not only the line cited):\n\n${concerns}`
      : onDevice ? "They listed no code concerns: what's left is showing the change works on a device (below)."
      : "They listed no specific concerns; re-check correctness and edge cases, and add tests that prove the behaviour.",
    ...(blockers ? [`These go to the owner; don't try to resolve them in code:\n\n${blockers}`] : []),
    "Resolve the concerns with real fixes or tests, in the simplest way that works: a smaller change is easier to trust than more machinery. " +
      "If a concern can't be resolved in code, say so in your summary instead of working around it. " +
      "Stay within the task: don't add unrelated changes, and never weaken or skip tests.",
  ].join("\n\n");
}

/** The marker in a claim comment saying which runner holds the issue, and until when (renewed while it works). */
/** Names the approval (the label event) a claim answers, beside its lease; see Pipeline.claim. */
export function approvalMarker(event: number): string {
  return `<!-- isobot:claim-for=${event} -->`;
}

/** The reading position in a claim another runner gave up (Pipeline.notesPosition). */
function notesRead(body: string): { since: string; read: string } | null {
  const match = /<!-- isobot:notes since=(\d+) read=(\d+) -->/.exec(body);
  return match ? { since: match[1], read: match[2] } : null;
}

export function leaseMarker(runner: string, until: Date): string {
  return `<!-- isobot:lease runner=${runner} until=${until.toISOString()} -->`;
}

/** Every lease in the issue's comments, lapsed or not, oldest first. Only the runner's own account can write one that counts. */
/** Case-insensitive: is `login` one of `logins`. */
function isOneOf(login: string, logins: string | string[]): boolean {
  return (Array.isArray(logins) ? logins : [logins]).some(l => l.toLowerCase() === login.toLowerCase());
}

export function allLeases(comments: IssueComment[], viewer: string | string[]): { id: number; runner: string; until: string }[] {
  const leases: { id: number; runner: string; until: string }[] = [];
  for (const comment of comments) {
    if (!isOneOf(comment.author, viewer)) continue;
    const match = /<!-- isobot:lease runner=([\w.-]+) until=([\dT:.\-Z]+) -->/.exec(comment.body);
    if (match) leases.push({ id: comment.id, runner: match[1], until: match[2] });
  }
  return leases.sort((a, b) => a.id - b.id);
}

/** Unexpired leases in the issue's comments. Only the runner's own account can write one that counts. */
export function liveLeases(comments: IssueComment[], viewer: string | string[], now: Date): { id: number; runner: string; until: string }[] {
  const leases: { id: number; runner: string; until: string }[] = [];
  for (const comment of comments) {
    if (!isOneOf(comment.author, viewer)) continue;
    const match = /<!-- isobot:lease runner=([\w.-]+) until=([\dT:.\-Z]+) -->/.exec(comment.body);
    if (match && Date.parse(match[2]) > now.getTime()) leases.push({ id: comment.id, runner: match[1], until: match[2] });
  }
  return leases;
}

/**
 * Issues a body says it waits on: lines starting "Blocked by", "Depends on" or "Waits on", naming `#12`,
 * `owner/repo#12` or an issue URL. Lowercased, deduplicated, in order.
 */
export function parseBlockers(body: string, owner: string, repo: string): { owner: string; repo: string; number: number }[] {
  const found = new Map<string, { owner: string; repo: string; number: number }>();
  const text = stripHtmlComments(body);
  for (const line of text.split("\n")) {
    const match = /^\s*(?:[-*]\s*)?(?:\*\*)?(?:blocked by|depends on|waits on)(?:\*\*)?\s*:?\s*(.+)$/i.exec(line);
    if (!match) continue;
    const refs = /(?:https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+))|(?:([\w.-]+)\/([\w.-]+))?#(\d+)/g;
    for (const ref of match[1].matchAll(refs)) {
      const item = ref[3]
        ? { owner: ref[1].toLowerCase(), repo: ref[2].toLowerCase(), number: Number(ref[3]) }
        : { owner: (ref[4] ?? owner).toLowerCase(), repo: (ref[5] ?? repo).toLowerCase(), number: Number(ref[6]) };
      found.set(`${item.owner}/${item.repo}#${item.number}`, item);
    }
  }
  return [...found.values()];
}

function hasLabel(issue: Pick<Issue, "labels">, label: string): boolean {
  return issue.labels.some(l => l.toLowerCase() === label.toLowerCase());
}

function storeId(owner: string, repo: string, number: number): string {
  return `${owner}/${repo}#${number}`.toLowerCase();
}

export function slug(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40).replace(/-$/, "") || "change";
}

function quote(text: string, lines = 40): string {
  return text.split("\n").slice(0, lines).map(line => `> ${line}`).join("\n");
}

function checksSummary(report: CheckReport): string {
  return report.results.map(r => `${r.ok ? "✅" : "❌"} \`${r.command}\``).join("\n") || "(no commands)";
}

function checksLine(report: CheckReport): string {
  if (!report.configured) return "🧪 No runner checks are configured for this repository.";
  return `🧪 Checks ${report.passed ? "passed" : "failed"}:\n${checksSummary(report)}`;
}

function reviewLine(review: Review): string {
  const concerns = review.concerns.slice(0, 5).map(c => `- ${c}`).join("\n");
  const blockers = [
    ...(review.blockers ?? []).slice(0, 3).map(b => `- 🙋 ${b}`),
    ...(review.deviceChecks ?? []).slice(0, 3).map(c => `- 📱 ${c.check}${c.physical ? " (real device)" : ""}`),
  ].join("\n");
  return `🔍 Review: **${review.verdict === "approve" ? "approved" : "changes requested"}** · confidence ${review.confidence.toFixed(2)} · risk ${review.risk}\n${quote(review.summary, 10)}${concerns ? `\n${concerns}` : ""}${blockers ? `\n${blockers}` : ""}`;
}

/** The revision after the owner shared files the build had asked for and stopped waiting on (owner grants). */
export function lateGrantFeedback(paths: string[]): string {
  return [
    `The owner has now approved your earlier request_files request for ${paths.map(p => `\`${p}\``).join(", ")}. It came after you had moved on.`,
    "Call `mcp__isobot__request_files` again with exactly the same path: it's approved, so the copy arrives at once in `_granted/<id>/`.",
    "Then finish the part of the task you couldn't do without it, run the checks, and say in your summary what changed now that you have it.",
  ].join("\n");
}

/** A review before CI that needs no second look once CI passes: approved, no blockers, FINAL_REVIEW_SKIP_CONFIDENCE or higher. */
export function isConfidentApproval(review: { verdict: string; confidence: number; blockers?: unknown[] }): boolean {
  return review.verdict === "approve" && !(review.blockers?.length) && review.confidence >= FINAL_REVIEW_SKIP_CONFIDENCE;
}
