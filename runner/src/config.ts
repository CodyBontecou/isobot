import type { ReportersSettings } from "./reporters.js";
import type { I18nLimits } from "./i18n.js";
import type { GovernorConfig } from "./governor.js";
import type { ArtifactsConfig } from "./artifacts.js";
import type { ScrawlConfig } from "./scrawl.js";
import type { TreeConfig } from "./tree.js";
import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadGitHubApp, tokenAuth, type GitHubAuth } from "./githubApp.js";
import type { ChatConfig } from "./chat.js";
import type { DeviceSpec } from "./devices.js";
import type { EvidenceRun } from "./evidenceRun.js";
import { cloudDutyErrors, isDuty, type Duty } from "./duties.js";
import { BUDGET_CLASSES, type BudgetClass, type BudgetSettings } from "./budget.js";
import { ENGINE_NAMES, type EngineChoice, type EngineName } from "./engines.js";
import type { DeploySignal } from "./github.js";
import type { SelfUpdateConfig } from "./selfUpdate.js";

/**
 * Autonomy ladder for one repository. Policy lives in the isobot repo, never in
 * the target repo, so a builder can't grant itself more autonomy by editing files.
 * - off: never build
 * - pr: build, review and open a PR; a human merges
 * - merge: also merge automatically when every gate passes
 * Release commands are separate: onMerge runs after any merge of an isobot PR
 * when configured, and onShip waits for the owner's ship label.
 */
export type Autonomy = "off" | "pr" | "merge";

/** Areas that can be switched off for one repository (RepoPolicy.off), keeping their setup; managedView.ts AREAS. */
export const SWITCHABLE = ["ios", "play", "seo", "aeo", "site", "aso", "pricing", "growth", "ads", "security", "crashes", "parity", "e2e", "i18n", "tests", "jobs", "discordRead", "discordPosts", "discordOverview"] as const;
export type SwitchArea = typeof SWITCHABLE[number];
/** Areas that can also only watch: read their numbers and report weekly, but change nothing. */
export const WATCHABLE = ["seo", "aso", "pricing"] as const satisfies readonly SwitchArea[];
export type WatchArea = typeof WATCHABLE[number];

export interface RepoPolicy {
  /**
   * Areas switched off here (`runner managed`, Space). The setup below stays, so switching one back on needs nothing else.
   * ASO and pricing still read their numbers, since crashes and growth use them, but post and change nothing.
   */
  off?: SwitchArea[];
  /** Areas that only watch here: numbers and weekly reports, no changes. */
  watch?: WatchArea[];
  /** Areas that make no sense here (Google Play for an app without Android): `runner managed` shows "-" and never offers them. */
  never?: SwitchArea[];
  autonomy: Autonomy;
  /** Commands the runner executes itself to verify a change; required for merge/release. */
  checks: string[];
  /** Changes to these globs always need a human. */
  protectedPaths: string[];
  minReviewConfidence: number;
  /** Wait for GitHub CI on the PR before an automatic merge. */
  requireCi: boolean;
  release: {
    /** Run on the merge commit after an isobot PR merges (e.g. deploy a Worker, upload to TestFlight). */
    onMerge: string[];
    /** Run only after the owner adds the ship label (e.g. App Store submission). */
    onShip: string[];
    /**
     * onMerge is safe to run twice on the same merge commit (a Worker or site deploy). Then a release a
     * restart interrupted runs again by itself; otherwise the runner tells you and waits for
     * `runner release <repo#n>`. Ship steps never rerun by themselves.
     */
    replaySafe?: boolean;
  };
  /** Extra guidance appended to the builder prompt for this repo. */
  notes?: string;
  /**
   * Autonomy for work that came from the owner: issues carrying the auto label,
   * added by the owner's own account (by hand, or by the runner for the owner's
   * Vox.md notes). Defaults to `autonomy`. Every merge gate still applies.
   */
  ownerAutonomy?: Autonomy;
  /** Ship merged isobot work to the App Store, or to TestFlight, on a schedule (see train.ts). */
  train?: TrainConfig;
  /** Build merged work for Google Play and promote it to production on a schedule (see playTrain.ts). */
  playTrain?: PlayTrainConfig;
  /**
   * Devices the runner boots for each job (devices.ts). Checks and the builder's isobot shell
   * see them as $ISOBOT_IOS_SIMULATOR and $ANDROID_SERIAL; the builder can also drive them with argent.
   */
  devices?: DeviceSpec;
  /**
   * Committed records of slow device tests the runner renews itself when a check says one is out of date
   * (evidenceRun.ts), instead of sending the builder to fix it.
   */
  evidenceRuns?: EvidenceRun[];
  /**
   * The nightly e2e regression run (nightlyE2e.ts): the whole `.argent/e2e` suite on main, once a night, on the
   * runner's background-class devices. Off unless `enabled` is true.
   */
  e2eNightly?: NightlyE2eConfig;
  /** The app's marketing site: daily SEO research turns into content issues that build and merge (content.ts). */
  content?: ContentConfig;
  /** App Store search tracking and listing proposals for the app, from the local ASO Tracker (aso.ts). */
  aso?: AsoAppConfig;
  /** isobot sets this app's prices on the App Store and Google Play (pricing.ts). Needs the runner-wide `pricing`. */
  pricing?: PricingAppConfig;
  /** The weekly site consistency audit (siteAudit.ts): the marketing site against the app. Needs the runner-wide `siteAudit`. */
  siteAudit?: SiteAuditConfig;
  /** The weekly feature parity audit (parity.ts): the iOS app against the Android app. Needs the runner-wide `parity`. */
  parity?: ParityConfig;
  /** The job board review (jobReview.ts): the repo's listing queue, decided by an agent and applied. Needs the runner-wide `jobReview`. */
  jobReview?: JobReviewConfig;
  /** The app is in the growth loop (growth.ts). Needs the runner-wide `growth` and this repository's `pricing`. */
  growth?: GrowthConfig;
  /** The app's A/B experiments, run by isobot (experiments.ts). Needs the runner-wide `experiments`. */
  experiments?: ExperimentsConfig;
  /**
   * Beta posts (betas.ts): every TestFlight build and Google Play testing-track release reaching testers is
   * posted in the app's Discord channel. Needs the runner-wide `betas`. Most fields default from `train` and `aso`.
   */
  betas?: BetaAppConfig;
  /** Keep one message about the app current in its Discord overview channel (overviews.ts). */
  overview?: OverviewConfig;
  /**
   * Only files matching these globs may change for an automatic merge. Set by the content train for its
   * own jobs (the site's directory); unset means anywhere.
   */
  allowedPaths?: string[];
  /**
   * Where builds run: "local" (this Mac, the default) or "cloudflare" (a build sandbox on Cloudflare,
   * see docs/cloud-builds.md). Cloud builds have no simulators or emulators: `devices` are skipped, and
   * checks must run on Linux.
   */
  executor?: Executor;
  /**
   * Cloud builds of this repository get the Mac relay's `shell` and `device` tools: commands that need Xcode,
   * a simulator or an emulator run on a connected Mac (relayAgent.ts, docs/cloud-builds.md). `devices` says
   * which job devices the builder may ask for there. Default false.
   */
  macRelay?: boolean;
  /**
   * Cloud builds of this repository may ask the owner for a path on their Mac (`request_files`). The owner's
   * helper asks in Discord and shares a filtered, read-only copy for that job only (docs/owner-helper.md).
   * Default false.
   */
  ownerGrants?: boolean;
  /**
   * Where a cloud build's runner checks run: "sandbox" (the job's Linux Container, the default) or "mac" (a Mac
   * through the relay, in a checkout of the sandbox's commit, with the job's devices). Needs `macRelay`.
   */
  checksOn?: "sandbox" | "mac";
  /**
   * Checks the i18n and Play trains' own PRs must pass before they merge, when they touch `paths`: for code the
   * repository's required CI doesn't build (trainGate.ts). They run like the repository's build checks (on a Mac
   * through the relay with `checksOn: "mac"`, else in the check sandbox), one at a time.
   */
  trainChecks?: TrainChecksConfig;
  /** The coding engine that builds this repository's jobs, in place of `builder.engine` (docs/engines.md). */
  engine?: EngineName;
  /** The engine that reviews them (review, verify, security pass), in place of `builder.reviewer`. */
  reviewer?: EngineName;
}

export type Executor = "local" | "cloudflare";

export const CONTENT_TURNS = ["new", "refresh"] as const;
export type ContentTurn = typeof CONTENT_TURNS[number];

/**
 * One marketing site fed by the content train. Content jobs replace the repo's checks, protected paths and
 * release steps with these (they keep its devices, for verified walkthroughs and screenshots), never ship through the release train, and merge on `autonomy`.
 */
export interface ContentConfig {
  /** The site's host, e.g. healthmd.app. Published URLs must be on it. */
  site: string;
  /** The OpenSEO project for the site (list_projects). */
  openseoProjectId: string;
  /** Content issues (and so research runs) per day, 1-12. Set this or `perWeek`, not both. */
  perDay?: number;
  /** Pieces per week, 0-7, evenly spaced. 0 pauses new pieces; the weekly search report and AI audit still run. */
  perWeek?: number;
  /**
   * What each piece must be, in turn: `["new", "refresh"]` alternates a new page and an update of an existing one,
   * `["refresh"]` only updates. A turn passes once its piece is filed. Without it, research chooses freely.
   */
  mix?: ContentTurn[];
  /** Which topics research should stick to or leave alone on this site. Goes to research only, not the builder. */
  focus?: string;
  /** Files a content change may touch; anything else leaves the merge to a human. */
  allowedPaths: string[];
  /** Commands that build and validate the site; required to merge. */
  checks: string[];
  /** Wait for GitHub CI on content PRs (only where site PRs actually run CI). Default false. */
  requireCi?: boolean;
  /** Protected paths for content jobs, besides the always-protected ones (CI, secrets, agent config). */
  protectedPaths?: string[];
  /**
   * The review confidence content needs to merge, in place of the repo's minReviewConfidence. Defaults to
   * CONTENT_MIN_REVIEW_CONFIDENCE: content is reviewed as an editor would (builder.ts CONTENT_REVIEW_RULES),
   * a page is cheap to fix after it's live, and the checks and path gates still hold.
   */
  minReviewConfidence?: number;
  /** Command run in a checkout of main after the site is live, with the new URLs as arguments (IndexNow). */
  indexNow?: string;
  /**
   * How production deploys show up on GitHub, so publishing waits until a deploy contains the merge:
   * `{ "workflow": "website-publish.yml" }` (its successful push runs on the default branch) or
   * `{ "environment": "Production" }` (GitHub deployments, as Vercel makes). Without it, a page answering
   * 200 counts as live, which a refreshed page always does.
   * `{ "release": true }`: the site deploys only through the repository's own `release.onMerge` (no GitHub
   * signal). Content jobs then keep those commands, and publishing waits until the job's release passed.
   */
  deploy?: DeploySignal | { release: true };
  /** House rules for writing on this site: where posts go, frontmatter, CTAs, translations. */
  notes: string;
  /** off: research nothing; pr: build and leave the merge to you; merge: merge when every gate passes. Default merge. */
  autonomy?: Autonomy;
  /** Where content jobs build (RepoPolicy.executor); defaults to "local". */
  executor?: Executor;
}

/**
 * One app followed by the ASO train. ASO Tracker measures its phrases every day; the runner keeps a daily
 * snapshot, posts a weekly rank report, and proposes measured listing changes. It never writes to App Store Connect.
 */
export interface AsoAppConfig {
  /** App Store app id (the digits in apps.apple.com/app/id…); the app must already be in ASO Tracker. */
  appId: string;
  /** The App Store Connect locale proposals are written for. Default en-US. */
  locale?: string;
  /** The storefront whose ranks the report and proposals use. Default us. */
  storefront?: string;
  /** What to protect or aim for in this app's listing (brand, tone, phrases to keep). */
  notes?: string;
  /**
   * Phrases the listing must keep wherever the live text has them, enforced in code: a drafted field that drops
   * one falls back to the live text (listingKeep.ts). Applies to the App Store fields the train writes and, with
   * `play.mustKeep` added, to the Play listing (which also always keeps PLAY_MUST_KEEP, such as "Wear OS").
   */
  mustKeep?: string[];
  /**
   * off: follow nothing; report: snapshot and weekly report only; propose: also research listing proposals,
   * applied on an owner's ✅; apply: research and apply them without asking. Default propose.
   */
  autonomy?: "off" | "report" | "propose" | "apply";
  /**
   * YYYY-MM-DD: App Store listing research starts on this local day at the earliest, e.g. while someone is judging
   * the last change by hand. Owner drafts and approved ones still apply; Google Play isn't affected.
   */
  researchFrom?: string;
  /** The App Store platform an approved proposal is written to. Default IOS. */
  platform?: "IOS" | "MAC_OS";
  /** The same app on Google Play: its ranks, weekly report and listing proposals run alongside the App Store's. */
  play?: AsoPlayConfig;
}

export interface AsoPlayConfig {
  /** The Play package name (applicationId); the app must already be in ASO Tracker as a Play app. */
  packageName: string;
  /** The Play listing language proposals are written for. Default en-US. */
  language?: string;
  /** Play-specific notes for the listing; the App Store notes apply when absent. */
  notes?: string;
  /** Phrases the Play listing must keep, on top of the app's `mustKeep` and PLAY_MUST_KEEP (listingKeep.ts). */
  mustKeep?: string[];
  /** As for the App Store; default the App Store's autonomy. */
  autonomy?: "off" | "report" | "propose" | "apply";
  /**
   * Where the repository keeps this listing's text, one file per field ("{locale}" stands for the Play language).
   * After every listing change isobot opens a PR that writes the live text there and merges it once CI passes,
   * so a release workflow that uploads the repo's listing can't undo it.
   */
  repoListing?: { title: string; shortDescription: string; fullDescription: string };
}

export interface PricingAppConfig {
  /**
   * off: nothing; report: snapshots and outcomes only; propose: decisions are posted and applied on an owner's ✅;
   * apply: isobot changes prices on its own (an owner's 🛑 undoes a change). Default propose.
   */
  autonomy?: "off" | "report" | "propose" | "apply";
  /** App Store app id; default aso.appId. */
  appId?: string;
  /** Play package; default aso.play.packageName. */
  packageName?: string;
  /** false leaves the Play app's prices alone. */
  play?: boolean;
  /** Product ids or names never to change (upgrade products are always locked). */
  lock?: string[];
  /** Absolute US price limits per product id, inside the runner-wide floor/ceiling. */
  bounds?: Record<string, { min?: number; max?: number }>;
  /** Open an issue (isobot:ready + auto) to update hardcoded prices on the site and docs after each change. */
  siteIssues?: boolean;
  /** What to protect or aim for (read by the decision run). */
  notes?: string;
}

/** One repository's nightly e2e regression run (nightlyE2e.ts, docs/review.md "Nightly e2e"). */
export interface NightlyE2eConfig {
  /** Off unless true. */
  enabled?: boolean;
  /** Platforms to run, each needing the repository's `devices` entry. Default: every platform `devices` has. */
  platforms?: ("ios" | "android")[];
  /** Local hour the night's run starts (it may start up to 4 hours later, after another repository's). Default 3. */
  hour?: number;
  /** Per test. Default 10. */
  testTimeoutMinutes?: number;
  /** The whole run, setup included; tests not reached by then are listed as not run. Default 180. */
  maxMinutes?: number;
  /** How long to wait for a device slot before the platform sits the night out. Default 30. */
  deviceWaitMinutes?: number;
  /**
   * Commands that build the app from main and install it on the device, per platform, run in the checkout under the
   * check sandbox with `$ISOBOT_IOS_SIMULATOR` / `$ANDROID_SERIAL` set. A fresh device has no app, so without them
   * every test fails at its launch step.
   */
  setup?: Partial<Record<"ios" | "android", string[]>>;
  /**
   * Commands run before every test, per platform, as `setup` is: for clearing the app's data, so one test's leftovers
   * can't fail the next. A command that fails is logged and the test runs anyway.
   */
  beforeEach?: Partial<Record<"ios" | "android", string[]>>;
  /**
   * Tests to leave out, by file name without `.yaml` (`*` matches any part): the ones a fresh simulator or emulator
   * can never pass, such as those that need a physical phone or a paired Mac.
   */
  skip?: string[];
}

/** Runner-wide settings for the pricing train (pricing.ts). */
export interface PricingLimits {
  /** Days a price is live before it's judged or changed again. Default 28. */
  minDays?: number;
  /** A change is judged by this many days at the latest, even with few downloads. Default 56. */
  maxDays?: number;
  /** Days between decision runs once a change may be made. Default 7. */
  everyDays?: number;
  /** First downloads after a change before it's judged (up to maxDays). Default 150. */
  minDownloads?: number;
  /** Largest relative move per change. Default 0.35. */
  maxStep?: number;
  /** Lowest and highest price, as multiples of the price isobot first saw. Default 0.5 and 2. */
  floor?: number;
  ceiling?: number;
  /** A change that earns under this share per download (and clearly so) is undone on its own. Default 0.85. */
  revertBelow?: number;
  /** [from, to) local hours for decision runs. Default [9, 21]. */
  hours?: [number, number];
  /** Free trial length, to credit a conversion to the day its trial started. Default 7. */
  trialDays?: number;
  /** Store fee on proceeds. Default 0.15 (Small Business Program, and Play's subscription rate). */
  fee?: number;
  /** Paid periods a new subscriber is expected to pay for. Default week 8, month 5, year 1.5. */
  expectedPeriods?: Partial<Record<"week" | "month" | "year", number>>;
}

/** Runner-wide settings for the ASO train (aso.ts). */
export interface AnalyticsLimits {
  /** Processing dates read back from today; older ones are never fetched. Default 35. */
  backfillDays?: number;
  /** App Store app ids to follow; default every app in appStore.apps. */
  apps?: string[];
  /** The vendor number for Sales and Trends reports (sales.ts); ASC_VENDOR_NUMBER in runner.env works too. */
  vendorNumber?: string;
  /** Sales and subscription reports read per pass, each. Default 40. */
  salesPerPass?: number;
}

export interface CrashLimits {
  /** A crash group is filed as a GitHub issue once it reaches this many affected users (Play) or reports. Default 2. */
  minUsers?: number;
  /** New GitHub issues per app and pass, biggest groups first; the rest wait for the next pass. Default 3. */
  issuesPerPass?: number;
  /** False: report in the check-in and Discord only, never open issues. Default true. */
  fileIssues?: boolean;
  /** True: crash issues are approved as they're opened (isobot:ready + isobot:auto), so isobot builds, merges and
   * ships the fix under the repo's ownerAutonomy without waiting. Default false (isobot:proposed). */
  autoApprove?: boolean;
}

/** One app's marketing site, for the weekly site consistency audit (siteAudit.ts). */
export interface SiteAuditConfig {
  /** The site's host, e.g. healthmd.app. The agent may fetch it. */
  site: string;
  /** Where the site's source lives in the repository (directories or globs). */
  paths: string[];
  /** Where the app's facts start: paywall code, StoreKit files, store metadata, pricing docs. */
  sources?: string[];
  /** Live store listing URLs (App Store, Google Play, F-Droid), the strongest source for prices and plans. */
  storeUrls?: string[];
  /** What the agent should know about this site (legal pages, channels, wording rules). */
  notes?: string;
}

/** An app with an iOS and an Android codebase, for the weekly feature parity audit (parity.ts). */
export interface ParityConfig {
  /**
   * "native" (default): two apps, Swift and Kotlin, compared whole. "shared": one cross-platform app (Expo/React
   * Native) whose platforms differ only in native modules, config plugins, widgets and platform branches.
   */
  mode?: "native" | "shared";
  /** Where the iOS app lives, with its extensions and widgets (not watchOS or macOS); in "shared" mode its iOS-only native code. */
  ios: string[];
  /** Where the Android app lives; in "shared" mode its Android-only native code. */
  android: string[];
  /** Code both apps use (a Rust core, shared formats); in "shared" mode the cross-platform app itself (required). */
  shared?: string[];
  /** A parity manifest kept in the repository (e.g. android/FEATURE_PARITY.md): the agent reads it, builds update it. */
  manifest?: string;
  /** What the agent should know: deliberate differences, platform-only features, which side leads. */
  notes?: string;
}

export interface ParityLimits {
  /** True: drifts that don't need the owner are approved as they're opened (isobot:ready + isobot:auto). Default false. */
  autoApprove?: boolean;
  /** New issues per repository and week, most user-visible first. Default 3. */
  issuesPerPass?: number;
  /** False: report on Discord only, never open issues. Default true. */
  fileIssues?: boolean;
  /** Drifts below this confidence aren't filed. Default 0.75. */
  minConfidence?: number;
  /** The day of the week the audit runs, 0 = Sunday. Default 3 (Wednesday); a missed day catches up the next day. */
  weekday?: number;
  /** Local hours [from, to) the audit runs in. Default [2, 8]. */
  hours?: [number, number];
  /** Repositories to audit, owner/repo. Default every repository with a `parity` block. */
  repos?: string[];
  /**
   * Parity builds each runner has going at once, revisions of their PRs included. They mostly wait on the runner's few
   * test devices, so more of them side by side hold paid Containers open without finishing sooner. Default no limit.
   */
  maxBuilds?: number;
  /**
   * Where the builds of the audit's own issues run. "mac": on a Mac runner itself, not in a cloud sandbox that stays
   * open (and billed) while it waits for that Mac. Each Mac claims one when it has room; with no Mac up they wait.
   * Only issues isobot opened itself count, whatever a title says. Default: like the repository's other work.
   */
  executor?: "mac";
}

export interface GrowthConfig {
  /** Told to the review. The isobot repository is public, so no business figures here. */
  notes?: string;
}

/** The growth loop (growth.ts, docs/growth.md). */
export interface GrowthLimits {
  /** True: bets that don't need the owner are approved as they're opened (isobot:ready + isobot:auto). Default false. */
  autoApprove?: boolean;
  /** The day of the week reviews start, 0 = Sunday. Default 4 (Thursday); a missed day catches up the next day. */
  weekday?: number;
  /** Local hours [from, to) reviews run in. Default [2, 8]. */
  hours?: [number, number];
  /** Bets below this confidence aren't filed. Default 0.5. */
  minConfidence?: number;
  /** Days live before a bet is judged. Default 28. */
  minDays?: number;
  /** Judged after this many days even with fewer than minDownloads. Default 56. */
  maxDays?: number;
  /** First downloads a bet's window needs before maxDays. Default 150. */
  minDownloads?: number;
  /** Repositories, owner/repo. Default every repository with a `growth` block. */
  repos?: string[];
}

export interface SiteAuditLimits {
  /** True: mismatches where the site is the side to fix, with no legal page, are approved as they're opened. Default false. */
  autoApprove?: boolean;
  /** New issues per repository and week, most consequential first. Default 5. */
  issuesPerPass?: number;
  /** False: report on Discord only, never open issues. Default true. */
  fileIssues?: boolean;
  /** Findings below this confidence aren't filed. Default 0.75. */
  minConfidence?: number;
  /** The day of the week the audit runs, 0 = Sunday. Default 1 (Monday); a missed day catches up the next day. */
  weekday?: number;
  /** Local hours [from, to) the audit runs in. Default [2, 8]. */
  hours?: [number, number];
  /** Repositories to audit, owner/repo. Default every repository with a `siteAudit` block. */
  repos?: string[];
}

/** A web app whose A/B experiments isobot runs (experiments.ts, docs/experiments.md). */
export interface ExperimentsConfig {
  /** The app's host, e.g. ugc.community. The design agent may fetch it. */
  site: string;
  /** The report endpoint: JSON with the running experiment, its metrics and the rule's `recommendation`. */
  reportUrl: string;
  /** The runner environment variable holding the report's bearer token. */
  tokenEnv: string;
  /** Page paths a new experiment may change (its exposurePath), as the app's analytics stores them. */
  pages: string[];
  /** Files or directories (ending in /) a new experiment may never change. */
  forbiddenPaths?: string[];
  /** The app's experiments doc with the bounds. Default docs/experiments.md. */
  doc?: string;
  /** What the design agent should know. */
  notes?: string;
}

export interface ExperimentsLimits {
  /** Hours between looks per repository. Default 6. */
  everyHours?: number;
  /** True: decision and new-experiment issues are approved as they're opened (isobot:ready + isobot:auto). Default false. */
  autoApprove?: boolean;
  /** False: never design new experiments, only act on running ones. Default true. */
  design?: boolean;
  /** Days between design attempts when the agent proposes nothing or its design is refused. Default 1. */
  designCooldownDays?: number;
  /** Repositories, owner/repo. Default every repository with an `experiments` block. */
  repos?: string[];
}

/** A job board whose listings the runner reviews on a schedule (jobReview.ts). Commands run in a fresh checkout of main. */
export interface JobReviewConfig {
  /** The board's host, e.g. ugc.community, for reports. */
  site: string;
  /** Run first, in order, e.g. `pnpm install --frozen-lockfile`. */
  setup?: string[];
  /** Imports new listings before the queue is read. A failure is reported but doesn't stop the review. */
  sync?: string;
  /** Prints the review queue as JSON: `{ jobs, campaigns, limit }`. */
  queue: string;
  /** Applies decisions from the file path appended to it, printing a `{ id, saved, error? }` line per decision. */
  apply: string;
  /** Where the board's review rules live in the repository, for the agent to read. */
  rules?: string;
  /** What the agent should know about this board. */
  notes?: string;
  /**
   * Names of runner environment variables passed to this board's commands, which otherwise get the scrubbed
   * environment. For credentials the board's tools read from the environment, e.g. `CLOUDFLARE_API_TOKEN` and
   * `CLOUDFLARE_ACCOUNT_ID` for Wrangler where there is no Wrangler login (the control container). A name that
   * isn't set on this runner is left out, so a Mac's own login still applies.
   */
  env?: string[];
}

export interface JobReviewLimits {
  /** Hours between runs per repository. Default 12. */
  everyHours?: number;
  /** Publish, reject and close decisions below this confidence are held and reported instead of applied. Default 0.8. */
  minConfidence?: number;
  /** The bar for a paid Featured listing, whose rejection refunds the brand. Default 0.9. */
  featuredMinConfidence?: number;
  /** Listings per agent call. Default 20. */
  batchSize?: number;
  /** Listings per run; the rest wait for the next run. Default 60. */
  maxPerRun?: number;
  /** Published external listings are rechecked once their last review is this old (they drop off after 7). Default 3. */
  refreshAfterDays?: number;
  /** Repositories to review, owner/repo. Default every repository with a `jobReview` block. */
  repos?: string[];
  /**
   * What happens to a clarification the reviewer wants to send a brand. "propose" (the only value for now): it is posted
   * to the staff channel and sent only after the owner's 👍. Auto-sending is a later phase, a config change plus a follow-up.
   */
  clarify?: "propose";
}

export interface SecurityLimits {
  /** True: security issues are approved as they're opened (isobot:ready + isobot:auto). Default false (isobot:proposed). */
  autoApprove?: boolean;
  /** New GitHub issues per repository and night, most severe first; the rest wait for the next night. Default 3. */
  issuesPerPass?: number;
  /** False: report in the check-in only, never open issues. Default true. */
  fileIssues?: boolean;
  /** The agent's findings below this severity aren't filed. Default "medium". */
  minSeverity?: "critical" | "high" | "medium";
  /** The agent's findings below this confidence aren't filed. Default 0.7. */
  minConfidence?: number;
  /** A lockfile gets an issue when an advisory reaches this severity. Default "high". */
  dependencySeverity?: "critical" | "high" | "medium";
  /** Days between full reviews of a repository (one full review a night across all of them). Default 7. */
  fullEveryDays?: number;
  /** Local hours [from, to) the audit runs in. Default [1, 7]. */
  hours?: [number, number];
  /** Repositories to audit, owner/repo. Default every configured repository isobot builds. */
  repos?: string[];
  /** Scanner binaries. Defaults "osv-scanner" and "gitleaks" (on PATH). */
  osvScanner?: string;
  gitleaks?: string;
}

/** The nightly app scan (appRescan.ts). It only suggests areas: leave the block out to turn it off. */
export interface AppScanConfig {
  /** Local hours [from, to) the scan starts in. Default [1, 7]. */
  hours?: [number, number];
}

/** The nightly failure review (failureReview.ts). What it finds is fixed without the owner: leave the block out to turn it off. */
export interface FailureReviewLimits {
  /** How far back failures are grouped. Default 7. */
  days?: number;
  /** Different jobs one cause must have hit. Default 3. */
  minJobs?: number;
  /** Causes the agent is less sure of aren't filed. Default 0.7. */
  minConfidence?: number;
  /** Fixes and lessons per repository and night, costliest first. Default 3. */
  issuesPerPass?: number;
  /** Local hours [from, to) the review runs in. Default [1, 7]. */
  hours?: [number, number];
  /** isobot's own repository, owner/repo, where setup problems are filed. Default the repository whose checks failed. */
  runnerRepo?: string;
  /** Repositories to review, owner/repo. Default every configured repository isobot builds. */
  repos?: string[];
}

export interface PrSweepConfig {
  /** False turns the sweep off. Default true. */
  enabled?: boolean;
  /** Hours between sweeps. Default 6. */
  everyHours?: number;
  /** A PR with no activity this many days is called stale. Default 14. */
  staleDays?: number;
  /** Close release and ship PRs whose version (or a newer one) is already out. Default true. */
  closeSuperseded?: boolean;
  /**
   * How many `trustedPrAuthors` PRs (Dependabot's) one sweep may hand to isobot by adding `isobot:land` itself.
   * Default 0: you add the label.
   */
  autoLand?: number;
}

/** One site whose Search Console isobot sets up (searchConsole.ts, docs/search-console.md). */
export interface SearchConsoleSite {
  /** The repository the site is built from (owner/repo): a merge there triggers a run, and changes are reported on its PRs. */
  repo: string;
  /** The Search Console property: a URL-prefix property like https://example.com/ (with the trailing slash), or sc-domain:example.com. */
  site: string;
  /** "FILE": verify ownership with an HTML file the site serves. Without it the service account must already have access. */
  verify?: "FILE";
  /** Sitemaps to submit (full URLs). */
  sitemaps?: string[];
}

export interface SearchConsoleConfig {
  /** Google service account key (JSON). Default aso.googleKey, then ~/.config/isobot/play-isobot-aso.json. */
  googleKey?: string;
  sites?: SearchConsoleSite[];
  /** Sitemaps to delete from a property; one already gone counts as done. `repo` gets the report comment (else the check-in). */
  removeSitemaps?: { property: string; sitemap: string; repo?: string }[];
}

/** Apple Ads (Search Ads) management (appleAds.ts, docs/apple-ads.md). Credentials live in runner.env. */
export interface AppleAdsConfig {
  /** The hard cap: the weekly budgets (daily budget × 7) of every enabled campaign in the ad account, together. The owner sets it. */
  weeklyCap: number;
  /** The ad account's currency, which budgets and the cap are in. Default "USD". */
  currency?: string;
  /** "report": read, report and enforce the cap only. "auto": also pause, cut bids and budgets, add negative keywords
   * and shift budget, after a first report-only week. "off": nothing. Default "report". */
  autonomy?: "off" | "report" | "auto";
  /** Days of report-only before "auto" acts, counted from the first successful read. Default 7. */
  reportOnlyDays?: number;
  /** App Store ids whose campaigns isobot manages (a subset of appStore.apps). Default every app in appStore.apps. */
  apps?: string[];
  /** Days of data each decision looks at. Default 14. */
  lookbackDays?: number;
  /** A keyword that spent this much with no installs is paused (2× for an ad group, 3× for a campaign). Default 10. */
  pauseAfterSpend?: number;
  /** A search term that spent this much with no installs becomes an exact negative keyword. Default 4. */
  negativeAfterSpend?: number;
  /** The share of a new paying user's first payment that ads may cost, worked out per app from its sales. Above it a
   * keyword's bid is cut by a quarter. Default 0.7. */
  maxCostShare?: number;
  /** The most any app may pay per paying user, and the limit for one with too few sales to work it out. Default 20. */
  maxCostPerPayingUser?: number;
  /** For an app with no paying users to estimate from: above this cost per install a keyword's bid is cut. Default 2. */
  maxCostPerInstall?: number;
  /** Changes made in one daily pass at most. Default 20. */
  maxChangesPerDay?: number;
}

export interface PlayRolloutLimits {
  /** Rollout fractions in order, ending at 1 (everyone). Default [0.2, 0.5, 1]. */
  stages?: number[];
  /** Days a release stays at each stage before the next, one per stage but the last. Default [2, 5]. */
  holdDays?: number[];
  /** A crash or ANR cluster new in the version halts the rollout once it reaches this many users. Default 2. */
  minUsers?: number;
}

export interface BetaLimits {
  /** How often TestFlight and Play are read for new beta builds. Default 30. */
  everyMinutes?: number;
}

export interface AsoLimits {
  /** The ASO Tracker CLI: an installed app's `Contents/Resources/aso`, or a checkout's `bin/aso.mjs`. */
  cli: string;
  /** For a checkout's CLI: the Electron executable to start the tracker with (ASO_APP_BINARY). */
  appBinary?: string;
  /** For a checkout's CLI: the app bundle's app.asar (ASO_APP_PATH). */
  appPath?: string;
  /** Weekday (0 = Sunday) of the weekly rank report, or null for none. Default 1. */
  reportWeekday?: number | null;
  /** Days between listing research runs per app. Default 7. */
  researchEveryDays?: number;
  /** Days an App Store name, subtitle or keyword change stays live before research may draft the next one. 0 turns it off. Default 18. */
  measureDays?: number;
  /** Local hours [from, to) research and reports run in. Default [8, 22]. */
  hours?: [number, number];
  /** Google service account key (JSON) for Play listings and Play Console reports. Default ~/.config/isobot/play-isobot-aso.json. */
  googleKey?: string;
  /** Play Console's bulk report bucket (pubsite_prod_<developer id>), for Play analytics; off without it. */
  playReportsBucket?: string;
}

/** Runner-wide limits for the content train. */
export interface ContentLimits {
  /** Content builds at once on this Mac, so app work isn't starved. Default 1. Cloud content builds (`executor: "cloudflare"`) don't count: they run one per site, under maxCloudJobs. */
  maxConcurrentJobs?: number;
  /** OpenSEO credits one research run may spend. Default 100. */
  maxCreditsPerRun?: number;
  /** OpenSEO credits all research may spend in a day. Default 1500. */
  maxCreditsPerDay?: number;
  /** Below this balance research stops and the owner hears about it once. Default 300. */
  minCreditsRemaining?: number;
  /** Local weekday (0 = Sunday) for each site's weekly search report; null for none. Default 1 (Monday). */
  reportWeekday?: number | null;
  /**
   * Local weekday for each site's weekly AI visibility audit; null for none. Default 1 (Monday). It reads the
   * answers OpenSEO's own weekly schedule collected (set per project in OpenSEO, Sundays), so keep it after that.
   */
  aiVisibilityWeekday?: number | null;
  /** Local hours research may start, [from, to). Default [6, 22]. */
  hours?: [number, number];
}

export interface TrainConfig {
  /** App Store Connect app id. */
  appId: string;
  /**
   * Xcode project or workspace (relative to the repo root) and the scheme to archive. An `expo` train may leave both
   * out: it archives `<expo.dir>/ios/<scheme>.xcworkspace`, the workspace prebuild and `pod install` make.
   */
  project?: string;
  workspace?: string;
  scheme: string;
  platform?: "IOS" | "MAC_OS";
  /** At most one train per this many hours. */
  everyHours: number;
  /** Warning time between announcing a train and shipping it. */
  holdMinutes: number;
  /**
   * Commands run in the checkout before archiving (e.g. building a Rust core), each a timed step with
   * ISOBOT_VERSION and ISOBOT_BUILD_NUMBER in its environment (train.ts shipSteps).
   */
  prepare?: string[];
  /** An Expo (React Native) app: install, prebuild, version and `pod install` before the archive (train.ts shipSteps). */
  expo?: ExpoConfig;
  /**
   * The app's own release check, run before the upload when files under `paths` changed since the commit that last
   * passed it, and by the weekly production release for builds it never covered (gate.ts).
   */
  gate?: GateConfig;
  /**
   * The Keep a Changelog file the app bundles as its What's New sheet, relative to the repo root. Before `prepare`,
   * a ship writes the entry for the version it builds from the train's notes (the owner's own entry is kept; the
   * train's grows with later builds), and after the upload opens a PR with it that the train merges once GitHub's
   * checks pass (changelog.ts, train.ts landChangelogPulls).
   */
  changelog?: string;
  /** Announce each version to users in Discord once it's live on the App Store (launch.ts). */
  launch?: LaunchConfig;
  /**
   * Ship to TestFlight instead of the App Store: each train uploads a build, adds it to this external
   * group and submits it for Beta App Review. Nothing goes to App Review, and the launch post
   * goes out when external testers can install the build.
   */
  testflight?: TestFlightConfig;
  /**
   * Weekly App Store release of the newest TestFlight build that external testers have had for `minBetaHours`
   * (production.ts). Needs `testflight`. Each version is submitted with a 7-day phased release.
   */
  production?: ProductionConfig;
  /**
   * The fast lane for urgent fixes (issues with the hotfix label, and crash-audit issues from the live app): a merged
   * fix leaves on the next train without waiting out `everyHours`, after `holdMinutes`, and with `production` set its
   * build goes to App Review as soon as App Store Connect has processed it, with no beta soak and no weekly slot.
   */
  fastLane?: FastLaneConfig;
  /**
   * Version lines another release process owns, as regular expressions matched against a marketing version (Health.md's
   * hand-shipped family beta is `^4\\.90\\.`). The train never takes its next version from them, never keeps one as
   * its own, and never adopts a build that carries one (train.ts reservedVersion).
   */
  reservedVersions?: string[];
}

export interface ExpoConfig {
  /** The app's folder, with app.json (or app.config.*) and, after prebuild, ios/. Repo-relative; default the root. */
  dir?: string;
  /** Installs the JavaScript dependencies, run at the repo root (where the lockfile of npm workspaces is). Default `npm ci`. */
  install?: string;
  /** Run `expo prebuild --platform ios`. Default true; false where ios/ is committed (a bare React Native app). */
  prebuild?: boolean;
  /** The app target's Info.plist, repo-relative. Default `<dir>/ios/<scheme>/Info.plist`, where prebuild puts it. */
  infoPlist?: string;
  /**
   * Source provenance the app's config plugin embeds: prebuild gets the shipped commit, its tree and the lockfile's
   * SHA-256 in these environment variables, and the archived app's Info.plist must carry them under these keys
   * (checked before the upload). `lockfile` is repo-relative, default package-lock.json.
   */
  provenance?: ProvenanceConfig;
}

export type ProvenanceValue = "commit" | "tree" | "lock";

export interface ProvenanceConfig {
  env: Partial<Record<ProvenanceValue, string>>;
  plist: Partial<Record<ProvenanceValue, string>>;
  lockfile?: string;
}

export interface GateConfig {
  /**
   * Run in the ship's checkout (clean: the train keeps its own files outside it) with ISOBOT_VERSION, ISOBOT_BUILD_NUMBER,
   * ISOBOT_COMMIT, ISOBOT_GATE_OUTPUT (an evidence folder), ISOBOT_IOS_SIMULATOR with `device`, and ISOBOT_ARCHIVE_APP
   * (the archived .app) when the ship archived before it. Exit 0 passes.
   */
  command: string;
  /** Path prefixes whose changes make the gate run. Unset: it runs on every ship. */
  paths?: string[];
  /** A simulator the gate needs: leased like a job's, from the repo's `devices` and the runner's deviceBudget. */
  device?: "ios";
  /** Default 60. */
  timeoutMinutes?: number;
}

/** The Play train (playTrain.ts): merged work → the repo's Play release workflow → internal → staged production. */
export interface PlayTrainConfig {
  /** Google Play package name. */
  packageName: string;
  /** Display name in issues and posts; default the repo name. */
  name?: string;
  /** The workflow that builds, signs and uploads to the internal track (docs/play-release-contract.md). Default android-play-release.yml. */
  workflow?: string;
  /** At most one build per this many hours (the fast lane aside). */
  everyHours: number;
  /** Warning time between announcing a build and dispatching it. */
  holdMinutes: number;
  /** Only merged work touching these paths (prefixes) starts a build. Default: any change. */
  paths?: string[];
  /** Weekly promotion of a soaked internal build to production as a staged rollout. Off without it. */
  production?: PlayProductionConfig;
  /** Urgent fixes skip the daily slot and the soak (same labels and holds as the App Store fast lane). */
  fastLane?: FastLaneConfig;
  /**
   * Commit the release's version before building it, through a PR merged once CI is green, so the tagged commit
   * carries the version Play gets (F-Droid, tag-based workflows and local builds read it). Off where the version
   * only ever comes from the workflow's inputs.
   */
  bump?: PlayBumpConfig;
  /**
   * Version lines another release process owns, as regular expressions matched against a marketing version (Health.md's
   * hand-shipped family beta is `^4\\.90\\.`). The train never takes its next versionName from them and never adopts
   * a build that carries one; version codes still count, since Play's are global (train.ts reservedVersion).
   */
  reservedVersions?: string[];
}

export interface TrainChecksConfig {
  /** Repo-relative prefixes (a folder ends in "/"); a train PR touching one of them gets the commands. */
  paths: string[];
  /** Run in order on the PR's head, from the repository root; the first failure holds the merge. */
  commands: string[];
  /** Per command. Default 45. */
  timeoutMinutes?: number;
}

export interface PlayBumpConfig {
  /**
   * Gradle file with `versionCode = N` and `versionName = "X.Y.Z"`. Optional when `json` holds the version, as in an
   * Expo app whose android/ prebuild makes: `{ "path": "app.json", "name": "expo.version", "code": "expo.android.versionCode" }`.
   */
  gradle?: string;
  /** Keep-a-changelog file that needs an entry for the version (`## [X.Y.Z] - date`). */
  changelog?: string;
  /**
   * For an app with a store-free build (F-Droid) that hides Google Play-only notes: the marker its changelog parser
   * reads at the end of such a note (Health.md: `<!-- play -->`). Notes about buying or paying get it. Unset where every
   * build shows every note (the marker would mean nothing there).
   */
  playOnlyMarker?: string;
  /** JSON files holding the version: dotted key paths for the name and the code. */
  json?: { path: string; name?: string; code?: string }[];
}

export interface PlayProductionConfig {
  /** Local weekday (0 = Sunday). Default 2. */
  weekday?: number;
  /** Local hour. Default 10. */
  hour?: number;
  /** How long a build must have been on the internal track. Default 48. */
  minInternalHours?: number;
  /** Time between the announcement and the promotion. Default 4. */
  holdHours?: number;
  /** The staged rollout's starting fraction (playRollout.ts moves it on). Default 0.2. */
  userFraction?: number;
  /**
   * The release workflow also uploads a Wear OS build of the same version to `wear:internal`, with this much added to
   * the phone's version code (Vox.md: 1000000). It goes to `wear:production` in the same edit as the phone build, for
   * everyone. Without it the watch app on production never changes.
   */
  wearCodeOffset?: number;
}

export interface FastLaneConfig {
  /** Warning time before a train carrying a fix ships. Default 10. */
  holdMinutes?: number;
  /** Warning time between announcing a fix's App Store release and submitting it. Default 30. */
  releaseHoldMinutes?: number;
  /**
   * App Store trains: a fix whose PR only changes files under these path prefixes (another platform's code, such as
   * the Android app) doesn't hurry this train. A Play train uses its own `paths` instead.
   */
  skipPaths?: string[];
}

export interface ProductionConfig {
  /** Local weekday (0 = Sunday) the weekly release is announced. Default 2 (Tuesday). */
  weekday?: number;
  /** Local hour it's announced. Default 10. */
  hour?: number;
  /** How long external testers must have had a build before it may go to the App Store. Default 48. */
  minBetaHours?: number;
  /** Time between the announcement and submitting for App Review. Default 4. */
  holdHours?: number;
  /** Post the train's launch post when the version goes live. Off where another service already announces App Store releases. Default true. */
  announce?: boolean;
}

export interface TestFlightConfig {
  /** The external beta group's name or id in App Store Connect. */
  group: string;
  /** The group's public TestFlight link, for the launch post. Without it the post tells existing testers to update. */
  joinUrl?: string;
}

export interface BetaAppConfig {
  /** Off: no beta posts for this app. Default true wherever there's a channel. */
  enabled?: boolean;
  /** The app's public Discord channel; defaults to train.launch.channelId. */
  channelId?: string;
  /** The app's name as users know it; defaults to train.launch.name, then the repo name. */
  name?: string;
  /** App Store app id for TestFlight builds; defaults to train.appId, then aso.appId. */
  appId?: string;
  /** TestFlight platform; defaults to train.platform, then IOS. */
  platform?: "IOS" | "MAC_OS";
  /** Public TestFlight link for the post; defaults to train.testflight.joinUrl. */
  joinUrl?: string;
  /** Play package for testing-track releases; defaults to aso.play.packageName. */
  packageName?: string;
  /** Post TestFlight builds. Default true. */
  testflight?: boolean;
  /** Post Google Play testing-track releases. Default true. */
  play?: boolean;
  /** Post each version that goes live on the App Store. For an app without a train: `train.launch` posts a train's. Default false. */
  appStore?: boolean;
}

export interface OverviewConfig {
  /** The app's overview channel. Needs the bot. The message id is kept by the runner. */
  channelId: string;
  /** The app's name as users know it; defaults to train.launch.name, then betas.name, then the repo name. */
  name?: string;
  /** App Store app id; defaults to train.appId, then betas.appId, then aso.appId. */
  appId?: string;
  /** A short description of the app. */
  description?: string;
  /** Website, docs and other routes to list under the App Store link. */
  links?: { label: string; url: string }[];
}

export interface LaunchConfig {
  /** The app's public Discord channel for release posts. Needs the bot (not just a webhook). */
  channelId: string;
  /** The app's name as users know it; defaults to the scheme. */
  name?: string;
  /** App Store link in the post; defaults to apps.apple.com/app/id<appId>. */
  storeUrl?: string;
}

/**
 * How many simulators and emulators this runner may have up at once, across all jobs (devices.ts DeviceBudget).
 * Jobs still build in parallel; only a job that needs a device waits for a slot. On a Mac with devicepool, every
 * boot also asks it for room (`check-boot --class background`), so isobot shares the Mac's limits with the owner's
 * own sessions and yields to them.
 */
export interface DeviceBudgetConfig {
  /** iOS simulators at once. Default 1. */
  ios?: number;
  /** Android emulators at once. Default 1. */
  android?: number;
  /** A job device unused this long shuts down, and boots fresh when next needed. Default 10. */
  idleMinutes?: number;
  /** devicepool's path, or false to boot without asking it. Default: found in Homebrew's bin or ~/.local/bin. */
  devicepool?: string | false;
  /** Boot job simulators slim with simslim (found the same way). Default true. */
  slim?: boolean;
}

/** The Claude token budget's settings (budget.ts BudgetSettings), all optional. */
export interface BudgetConfig extends Partial<BudgetSettings> {
  /** false: record usage but hold nothing back. */
  enabled?: boolean;
  /** The model the limits probe asks for one token. */
  probeModel?: string;
  /** A duty's budget class over budget.ts DUTY_CLASS, e.g. { "aso": "low" }. */
  duties?: Partial<Record<Duty, BudgetClass>>;
}

export interface RunnerConfig {
  pollSeconds: number;
  /**
   * Minutes between triage passes. A pass with nothing new only polls the sources (no Claude call), so a short
   * interval mostly costs API polling; it decides how long a bug report waits before it becomes an issue.
   */
  triageMinutes: number;
  /**
   * Leader duties the `cloud` lane leads (duties.ts, docs/runner.md#lanes): the control container while it's up,
   * otherwise whichever Mac holds that lane. Everything else stays in `main`. Applies without a restart.
   */
  cloudDuties?: string[];
  maxConcurrentJobs: number;
  /**
   * false: nothing builds on Cloudflare. Every repository and content site builds on the Macs whatever its `executor`
   * says (localOnly), and the control container builds nothing (buildsSetting). Default true.
   */
  cloudBuilds?: boolean;
  /**
   * Cloud builds (`executor: "cloudflare"`) at once, across all repositories; one content and one issue job per
   * repository at a time. They run
   * in their own Containers, so they don't take maxConcurrentJobs or the governor's slots. A cost backstop. Default 8.
   */
  maxCloudJobs?: number;
  /**
   * Load governor (governor.ts): maxConcurrentJobs becomes the ceiling, reached while nobody uses the Mac; fewer
   * while it's in use, none while strained, running builds paused while overloaded. `false` turns it off.
   */
  governor?: Partial<GovernorConfig> | false;
  /**
   * The Claude token budget (budget.ts, docs/runner.md#token-budget): holds low-severity work back for more urgent
   * work as the week's limit fills, and releases what's unneeded before the weekly reset. On by default when
   * CLAUDE_CODE_OAUTH_TOKEN is set.
   */
  budget?: BudgetConfig;
  /** The i18n train (i18n.ts): nightly translations of every app and site into `languages`; off without it. */
  i18n?: I18nLimits;
  /** Runner-wide device slots; see DeviceBudgetConfig. */
  deviceBudget?: DeviceBudgetConfig;
  /** How many inbound items one triage pass may turn into proposals. */
  maxProposalsPerTriage: number;
  /** How many issues one inbound item (a Discord message, email or review) may become. Default 5; voice notes use vox.maxProposalsPerNote. */
  maxProposalsPerItem?: number;
  builder: {
    /** The default build engine (legacy name; `engine` wins). */
    kind: EngineName;
    /** The coding engine for builds: "claude" (Claude Code) or "codex" (Codex CLI). Default `kind`. */
    engine?: EngineName;
    /** The engine for reviews, verification and the security pass. Default the build engine. A different one gives a second opinion. */
    reviewer?: EngineName;
    /** Codex settings; Codex is only offered as an engine (and fallback) when this block is present. */
    codex?: { model?: string; effort?: "low" | "medium" | "high" | "xhigh" };
    /** Claude Code's model. */
    model?: string;
    timeoutMinutes: number;
    /** Limit for content-train jobs, which translate the new page into every site locale; defaults to timeoutMinutes. */
    contentTimeoutMinutes?: number;
    maxTurns?: number;
    maxFixRounds: number;
    maxReviewRounds: number;
    /** Claude Code settings JSON passed with --settings (sandbox and deny rules). */
    settings: Record<string, unknown>;
  };
  labels: Labels;
  /** GitHub logins (besides the token's owner) whose issues may merge without a human. */
  trustedAuthors?: string[];
  /**
   * GitHub logins (e.g. `dependabot[bot]`) whose own pull requests, once you add `isobot:land`, may merge without you
   * after every gate passes. Narrower than `trustedAuthors`: they can't approve work and their comments aren't your notes.
   */
  trustedPrAuthors?: string[];
  /**
   * The fast path (fastLand.ts): a `trustedPrAuthors` PR you land whose updates are all patch or minor versions skips
   * the builder, reviewer and device tests, and merges on GitHub CI and the merge gates. Repos that don't require CI
   * never take it. Off unless true.
   */
  fastLand?: boolean;
  /** Discord category name → owner/repo, for triage of community messages. */
  discordCategories: Record<string, string>;
  /** The owner's Vox.md captures, posted by a Vox HTTP preset to one Pi conversation. */
  vox?: VoxConfig;
  /** Small proposals (as rated by triage) from any source skip the approval click; major ones never do. */
  autoApprove?: AutoApproveConfig;
  /** App Store reviews to triage, read from Apple's public customer-reviews feed (no API key). */
  appStore?: AppStoreConfig;
  /** The staff chat in the job-card channel (chat.ts). On by default when the bot is configured. */
  chat?: ChatConfig;
  /** Limits for the content train (content.ts); per-site settings live in each repo's `content`. */
  content?: ContentLimits;
  /** The ASO train (aso.ts); per-app settings live in each repo's `aso`. */
  aso?: AsoLimits;
  /** App Store Connect analytics (analytics.ts) for the apps in appStore.apps. Off without this block. */
  analytics?: AnalyticsLimits;
  /** The crash audit (crashes.ts): App Store, TestFlight and Google Play crashes. Off without this block. */
  crashes?: CrashLimits;
  /** The nightly security audit (security.ts): dependencies, secrets and an agent's code review. Off without this block. */
  security?: SecurityLimits;
  /** The nightly scan of every app for areas it could add (appRescan.ts). Off without this block. */
  appScan?: AppScanConfig;
  /** The nightly review of repeated check failures (failureReview.ts). Off without this block. */
  failureReview?: FailureReviewLimits;
  /** The weekly site consistency audit (siteAudit.ts); per-site settings live in each repo's `siteAudit`. Off without this block. */
  siteAudit?: SiteAuditLimits;
  /** The weekly feature parity audit (parity.ts); per-app settings live in each repo's `parity`. Off without this block. */
  parity?: ParityLimits;
  /** The growth loop (growth.ts); an app joins with a `growth` block. Off without this block. */
  growth?: GrowthLimits;
  /** The job board review (jobReview.ts); per-board settings live in each repo's `jobReview`. Off without this block. */
  jobReview?: JobReviewLimits;
  /** The experiments duty (experiments.ts); per-app settings live in each repo's `experiments`. Off without this block. */
  experiments?: ExperimentsLimits;
  /** How changes are reviewed and how merged ones are watched (docs/review.md). On with defaults without this block. */
  review?: ReviewConfig;
  /** Changes that came from outside (tripwires.ts, docs/review.md): the second reviewer and the daily cap. On with defaults. */
  outside?: OutsideConfig;
  /** The Play rollout train (playRollout.ts): staged production rollouts move forward on their own. Off without this block. */
  playRollout?: PlayRolloutLimits;
  /** Search Console reconcile (searchConsole.ts): verify sites, submit and remove sitemaps. Off without this block. */
  searchConsole?: SearchConsoleConfig;
  /** Apple Ads (appleAds.ts): campaigns managed within a weekly cap. Off without this block and the runner.env credentials. */
  appleAds?: AppleAdsConfig;
  /** Beta posts (betas.ts): TestFlight and Google Play testing builds in each app's Discord channel. Off without this block. */
  betas?: BetaLimits;
  /**
   * Reporter updates (reporters.ts): people whose feedback became an issue hear back once its fix is live in a
   * store, after a hold in the staff channel. Off without this block.
   */
  reporters?: ReportersSettings;
  /** The pricing train (pricing.ts); per-app settings live in each repo's `pricing`. Off without this block. */
  pricing?: PricingLimits;
  /** The pull request sweep (prSweep.ts): every open PR in the configured repos, sorted into what needs the owner. On by default. */
  prSweep?: PrSweepConfig;
  /** The issue sweep (issueHygiene.ts): false turns it off. Default on. */
  issueSweep?: boolean;
  /** The board's Artifacts view, kept current from claude.ai (artifacts.ts). Off without this block. */
  artifacts?: ArtifactsConfig;
  /** Scrawl captures from the owner's phones become ready issues (scrawl.ts, docs/scrawl.md). Off without this block. */
  scrawl?: ScrawlConfig;
  /** Prompt Tree turns sent from the owner's app become tree-branch builds (tree.ts, docs/prompt-tree.md). Off unless `enabled`. */
  tree?: TreeConfig;
  /** 💻 on isobot's Discord messages opens the conversation in the owner's local Herdr (handoff.ts). */
  handoff?: HandoffConfig;
  /** Keep the live checkout on the isobot repo's main: pull, rebuild, deploy and restart (selfUpdate.ts). Off without this block. */
  selfUpdate?: SelfUpdateConfig;
  defaults: RepoPolicy;
  repos: Record<string, Partial<RepoPolicy>>;
}

export interface HandoffConfig {
  /** Default: on when the Discord bot is configured and the Herdr CLI is installed. */
  enabled?: boolean;
  /** The Herdr CLI. Default "herdr" on PATH. */
  herdrBin?: string;
  /** Herdr workspace (by label) for tabs that belong to no repo. Default "isobot". */
  workspace?: string;
  /** Working directory for those tabs, and for a repo with no local checkout. Default ~/dev. "~/" is expanded. */
  cwd?: string;
  /** Rex session (by label) where the board's "Open in Claude Code" opens its tabs (claudeTab.ts). Default "isobot". */
  rexSession?: string;
}

export interface AutoApproveConfig {
  /** Sources whose small proposals are approved automatically. The owner's Vox notes follow vox.autoApprove. */
  sources: ("discord" | "github" | "email" | "appstore")[];
  /** Kinds of change that may be approved automatically. */
  kinds: ("bug" | "feature" | "chore")[];
  /** Below this triage confidence a proposal still waits. */
  minConfidence: number;
}

export interface AppStoreConfig {
  /** App Store app id (the digits in apps.apple.com/app/id…) → owner/repo. */
  apps: Record<string, string>;
  /** Storefronts to read, as lowercase two-letter country codes. The feed is per storefront. */
  countries: string[];
}

export interface VoxConfig {
  /** Pi conversation the Vox preset posts to (`/api/vox?mode=memory&conversation=<this>`). */
  conversation: string;
  /** File confident proposals from these notes straight as ready, so builds start without a click. */
  autoApprove: boolean;
  /** Below this triage confidence a Vox proposal still waits for approval. Default 0.7. */
  minAutoApproveConfidence?: number;
  /** Most proposals one rambling note may produce. Default 3. */
  maxProposalsPerNote?: number;
  /** How the owner's product names come out of speech-to-text, for the triage model. */
  hints?: string;
  /** The Vox notebook the vox-inbox task keeps, shown on the board's Vox view. "~/" is expanded. Default ~/dev/vox-notebook. */
  notebook?: string;
}

/** docs/review.md. Every field has a default (REVIEW_DEFAULTS). */
export interface ReviewConfig {
  /** Fresh agents that check each concern before it costs the builder a round; a concern most of them reject is dropped. 0 turns it off. */
  verifiers?: number;
  /** Reviews that see the whole change; later rounds see only what changed since the previous review. */
  fullReviewRounds?: number;
  /**
   * Device rounds per build (deviceChecks.ts): the builder turns the reviewer's device checks into argent e2e tests on
   * its job devices, and the runner runs them before the next review. 0 turns them off (checks then go to you).
   */
  deviceRounds?: number;
  /** The per-change security pass (prSecurity.ts) on changes that could merge without you. */
  security?: "auto" | "always" | "off";
  /** Findings of the security pass at or above this keep the merge to you until fixed. */
  securityMinSeverity?: "critical" | "high" | "medium";
  /** File pre-existing problems the reviewer noticed as one proposed issue per PR. */
  fileFollowUps?: boolean;
  /**
   * Isobot judges each follow-up itself (Builder.judgeFollowUps): ones worth fixing are filed approved (isobot:ready),
   * product/pricing/legal calls wait for the owner (isobot:proposed), the rest are dropped and listed on the job. Off:
   * everything waits for the owner. Default true.
   */
  autoApproveFollowUps?: boolean;
  /** How long a merge is watched for a revert, the bad-merge label or a security finding in its files. */
  watchDays?: number;
  /** After a bad isobot merge, automatic merges in that repository pause this long. 0 turns the breaker off. */
  holdDays?: number;
  /** The label that marks a merged PR as bad (on the PR or its issue). */
  badMergeLabel?: string;
  /** The review eval (reviewEval.ts): replay the reviewer on past PRs when its rules change, and at least this often. 0: only on demand. */
  evalEveryDays?: number;
  /** Cases one eval run replays: every bad merge (newest first) up to this, then clean merges. */
  evalMaxCases?: number;
  /** Clean merges (watched to the end, nothing went wrong) kept as cases, so the eval also counts false alarms. */
  evalCleanCases?: number;
}

export interface OutsideConfig {
  /** The second reviewer's OpenRouter model, from another family than the builder's. */
  reviewModel?: string;
  /** Outside-originated changes isobot merges on its own per repository in 24 hours; more wait for the window. 0: none merge on their own. */
  mergesPerDay?: number;
}

export const OUTSIDE_DEFAULTS: Required<OutsideConfig> = { reviewModel: "openai/gpt-6.2-sol", mergesPerDay: 3 };

export function outsideLimits(config: Pick<RunnerConfig, "outside">): Required<OutsideConfig> {
  return { ...OUTSIDE_DEFAULTS, ...config.outside };
}

export const REVIEW_DEFAULTS: Required<ReviewConfig> = {
  verifiers: 1, fullReviewRounds: 2, deviceRounds: 2, security: "auto", securityMinSeverity: "high", fileFollowUps: true, autoApproveFollowUps: true,
  watchDays: 14, holdDays: 7, badMergeLabel: "isobot:bad-merge", evalEveryDays: 7, evalMaxCases: 16, evalCleanCases: 8,
};

export function reviewLimits(config: Pick<RunnerConfig, "review">): Required<ReviewConfig> {
  return { ...REVIEW_DEFAULTS, ...config.review };
}

export interface Labels {
  proposed: string;
  ready: string;
  building: string;
  review: string;
  failed: string;
  ship: string;
  stop: string;
  /** Owner-originated work: lets the repo's ownerAutonomy apply. Only counts when the owner added it. */
  auto: string;
  /** Dismiss: the runner removes what it made locally, strips its labels and closes the issue. Default isobot:cleanup. */
  cleanup: string;
  /** On a pull request: isobot takes it over and brings it to merge (Pipeline.discoverLand). Default isobot:land. */
  land: string;
  /** Marks content-train issues: they build with the site's content policy. Default isobot:content. */
  content: string;
  /**
   * An urgent fix for the live app: once merged it takes the train's fast lane (TestFlight right away, then App
   * Review without the beta soak). On a fast-lane release issue it means "skip the phased release". Default isobot:hotfix.
   */
  hotfix: string;
}

/**
 * primary: every duty, on its own. builder: builds only. auto: builds, and leads (every duty) while it holds
 * the watchdog's lease, so several Macs share the work and any of them can be switched off (leader.ts).
 * control: the always-on control container on Cloudflare (docs/control.md). It leads only the `cloud` lane (the
 * duties in `cloudDuties`), takes it back whenever it's up, and builds only with ISOBOT_BUILDS=on.
 */
/** What a runner builds (ISOBOT_BUILDS): everything, nothing new, or only the Macs' parity builds. */
export type Builds = "on" | "off" | "parity";
/** The control container's runner id (control/boot.mjs). */
export const CONTROL_RUNNER_ID = "control";

export type RunnerRole = "primary" | "builder" | "auto" | "control";

export function runnerRole(value: string | undefined): RunnerRole {
  const role = value?.trim().toLowerCase() || "primary";
  if (role === "primary" || role === "all") return "primary";
  if (role === "builder" || role === "builds") return "builder";
  if (role === "auto" || role === "shared") return "auto";
  if (role === "control" || role === "cloud") return "control";
  throw new Error(`ISOBOT_RUNNER_ROLE must be "primary", "builder", "auto" or "control", not "${value}"`);
}

export interface Environment {
  home: string;
  /** ISOBOT_GITHUB_APP_DIR + ISOBOT_OWNER_LOGIN (a GitHub App), else ISOBOT_GITHUB_TOKEN: how the runner reaches GitHub. */
  githubAuth: GitHubAuth;
  /** OPENROUTER_API_KEY: the decision model (decisions.ts). Without it nothing asks Jev. Never passed to builders. */
  openrouterKey?: string;
  piUrl?: string;
  piToken?: string;
  discordWebhookUrl?: string;
  /** Bot token and channel for job status cards and threads (takes precedence over the webhook). */
  discordBot?: { token: string; channelId: string };
  /** Where the staff chat listens: ISOBOT_CHAT_CHANNEL_ID, else the job-card channel. */
  chatChannelId?: string;
  /** Optional link to a job in isobot's UI, with `{id}` for the job id. */
  jobUrl?: string;
  /** Mailboxes to triage, from ISOBOT_IMAP_* and ISOBOT_IMAP_*_2 … _9. */
  imap: ImapAccount[];
  claudeBin: string;
  /** The Codex CLI (ISOBOT_CODEX_BIN) and isobot's own CODEX_HOME with its ChatGPT login (ISOBOT_CODEX_HOME, default <home>/codex). */
  codexBin: string;
  codexHome: string;
  /** Dead-man's-switch URL pinged after each healthy cycle, so an outside service notices a dead runner. */
  heartbeatUrl?: string;
  /** This runner's name in claim leases (ISOBOT_RUNNER_ID, else the host name), so two runners never build one issue. */
  runnerId: string;
  /**
   * ISOBOT_RUNNER_ROLE. "primary" (the default) does everything. "builder" only claims and builds approved issues
   * (behind claim leases) and sees its own jobs through CI, merge and release: no triage, staff chat, board, 💻
   * handoff, trains or store reads, which keep their place in this runner's SQLite and would run twice beside a primary.
   */
  role: RunnerRole;
  /** auto role: this Mac takes the lead back whenever it's up (ISOBOT_LEADER_PREFERRED=1, for the always-on one). */
  leaderPreferred: boolean;
  /**
   * ISOBOT_BUILDS: whether this runner claims and starts new builds (on by default; off by default for the control
   * role). Off, it still sees the jobs it already has through CI, merge and release, then builds nothing more:
   * how a Mac hands building to the control container (docs/control.md, "Phase 4"). "parity": it builds only what
   * `parity.executor: "mac"` gives the Macs. "auto": "parity" while the control container leads the cloud lane, "on"
   * while it's away (standby.ts autoBuilds), so a Mac follows the container's mode by itself.
   */
  builds: Builds | "auto";
  /** ISOBOT_STANDBY=1 (set by the control Worker): the container is a backup and leaves once a Mac leads (standby.ts). */
  standby: boolean;
  /**
   * This Mac's own limits, over the shared config's (applyRunnerLimits): ISOBOT_MAX_CONCURRENT_JOBS,
   * ISOBOT_DEVICES_IOS and ISOBOT_DEVICES_ANDROID. A laptop you also work on can take fewer jobs and devices.
   */
  limits: { maxConcurrentJobs?: number; ios?: number; android?: number };
  /** ISOBOT_PAUSE_ON_BATTERY=1: on battery this Mac claims and starts nothing new (running jobs carry on). */
  pauseOnBattery: boolean;
  /** The isobot-sandbox Worker for cloud builds (`executor: "cloudflare"`), from ISOBOT_SANDBOX_URL and ISOBOT_SANDBOX_TOKEN. */
  sandbox?: { url: string; token: string };
  /**
   * This Mac as a relay agent for cloud builds (relayAgent.ts), from ISOBOT_RELAY_AGENT_TOKEN (and
   * ISOBOT_RELAY_SLOTS, default 1). Needs `sandbox`: the relay lives in the same Worker.
   */
  relay?: { url: string; token: string; slots: number };
  /** The isobot board Worker (bot.isolated.tech), from ISOBOT_BOARD_URL and ISOBOT_BOARD_TOKEN. */
  board?: { url: string; token: string };
  /** ISOBOT_GSC_OWNER: the Google account added as an owner of each site the Search Console reconcile verifies. */
  gscOwner?: string;
  /** Apple Ads API credentials (ISOBOT_APPLE_ADS_*), when the client id is set. */
  appleAds?: { clientId: string; teamId: string; keyId: string; adAccountId?: string; keyPath: string };
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The checkout of the isobot repository the runner runs from (the folder holding runner/). */
export const LIVE_ROOT = path.resolve(ROOT, "..");

export function loadConfig(file = process.env.ISOBOT_RUNNER_CONFIG ?? path.join(ROOT, "config", "isobot.json")): RunnerConfig {
  const raw = JSON.parse(readFileSync(file, "utf8")) as RunnerConfig;
  validateConfig(raw);
  return raw.cloudBuilds === false ? localOnly(raw) : raw;
}

/** `cloudBuilds: false`: every `executor` becomes "local". The file keeps them, for when cloud builds are back on. */
function localOnly(config: RunnerConfig): RunnerConfig {
  for (const policy of [config.defaults, ...Object.values(config.repos)]) {
    if (policy.executor) policy.executor = "local";
    if (policy.content?.executor) policy.content.executor = "local";
  }
  return config;
}

/**
 * ISOBOT_BUILDS under the shared config. With `cloudBuilds: false` the Macs build everything: "parity" and "auto" leave
 * the rest to the control container, which has no Xcode, simulators or check sandbox and so builds nothing.
 */
export function buildsSetting(config: Pick<RunnerConfig, "cloudBuilds">, env: Pick<Environment, "builds" | "role">): Environment["builds"] {
  if (config.cloudBuilds !== false) return env.builds;
  if (env.role === "control") return "off";
  return env.builds === "off" ? "off" : "on";
}

/**
 * The config sections the running runner reads afresh each time it needs them, so a new value applies without a
 * restart: which repositories it serves and their policies. Everything else (budgets, sources, trains' limits,
 * the builder) is wired into objects at startup and needs a restart.
 */
const LIVE_SECTIONS = ["repos", "defaults", "cloudDuties"] as const satisfies readonly (keyof RunnerConfig)[];

/** What startup decides from the live sections; when this changes, the new config needs a restart after all. */
function startupFacts(config: RunnerConfig): string {
  // main.ts creates the Play publisher only when some repo has a Play listing.
  return JSON.stringify({ playApps: asoApps(config).some(a => a.store === "play") });
}

/**
 * How a newly loaded config differs from the running one: "unchanged", "live" (only sections the runner reads
 * afresh; applyLiveConfig makes it current) or "restart" (anything else).
 */
export function configChange(current: RunnerConfig, next: RunnerConfig): "unchanged" | "live" | "restart" {
  const keys = new Set([...Object.keys(current), ...Object.keys(next)]) as Set<keyof RunnerConfig>;
  const changed = [...keys].filter(key => JSON.stringify(current[key]) !== JSON.stringify(next[key]));
  if (!changed.length) return "unchanged";
  if (!changed.every(key => (LIVE_SECTIONS as readonly string[]).includes(key))) return "restart";
  return startupFacts(current) === startupFacts(next) ? "live" : "restart";
}

/** Replaces the live sections in place, so every holder of the running config sees them on its next read. */
export function applyLiveConfig(current: RunnerConfig, next: RunnerConfig): void {
  for (const key of LIVE_SECTIONS) (current as unknown as Record<string, unknown>)[key] = next[key];
}

const PROPERTY = /^(https:\/\/[^/\s?#]+\/(?:[^\s?#]*\/)?|sc-domain:[a-z0-9.-]+\.[a-z]{2,})$/i;
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;
const SITEMAP = /^https:\/\/[^/\s?#]+\/\S*$/i;

function validateSearchConsole(config: RunnerConfig, fail: (message: string) => never): void {
  const c = config.searchConsole!;
  if (c.googleKey !== undefined && (typeof c.googleKey !== "string" || !c.googleKey.trim())) fail("searchConsole.googleKey must be a path");
  if (c.sites !== undefined && !Array.isArray(c.sites)) fail("searchConsole.sites must be a list");
  const seen = new Set<string>();
  for (const s of c.sites ?? []) {
    if (typeof s?.repo !== "string" || !REPO_NAME.test(s.repo)) fail(`searchConsole.sites: ${String(s?.repo)} must be a repository, owner/repo`);
    if (typeof s.site !== "string" || !PROPERTY.test(s.site)) fail(`searchConsole.sites: ${String(s.site)} must be a URL-prefix property ending in / (https://example.com/) or sc-domain:example.com`);
    if (seen.has(s.site.toLowerCase())) fail(`searchConsole.sites: ${s.site} is listed twice`);
    seen.add(s.site.toLowerCase());
    if (s.verify !== undefined && s.verify !== "FILE") fail(`searchConsole.sites: ${s.site}: verify must be "FILE" (or left out)`);
    if (s.verify && s.site.startsWith("sc-domain:")) fail(`searchConsole.sites: ${s.site}: a domain property can't be verified with a FILE`);
    if (s.sitemaps !== undefined && !Array.isArray(s.sitemaps)) fail(`searchConsole.sites: ${s.site}: sitemaps must be a list of URLs`);
    for (const m of s.sitemaps ?? []) {
      if (typeof m !== "string" || !SITEMAP.test(m)) fail(`searchConsole.sites: ${s.site}: ${String(m)} isn't an https sitemap URL`);
      if (!s.site.startsWith("sc-domain:") && !m.toLowerCase().startsWith(s.site.toLowerCase())) fail(`searchConsole.sites: ${s.site}: the sitemap ${m} must be under the site`);
    }
  }
  if (c.removeSitemaps !== undefined && !Array.isArray(c.removeSitemaps)) fail("searchConsole.removeSitemaps must be a list");
  for (const r of c.removeSitemaps ?? []) {
    if (typeof r?.property !== "string" || !PROPERTY.test(r.property)) fail(`searchConsole.removeSitemaps: ${String(r?.property)} must be a property (https://example.com/ or sc-domain:example.com)`);
    if (typeof r.sitemap !== "string" || !SITEMAP.test(r.sitemap)) fail(`searchConsole.removeSitemaps: ${String(r.sitemap)} isn't an https sitemap URL`);
    if (r.repo !== undefined && (typeof r.repo !== "string" || !REPO_NAME.test(r.repo))) fail(`searchConsole.removeSitemaps: ${String(r.repo)} must be a repository, owner/repo`);
  }
}

function validateAppleAds(config: RunnerConfig, fail: (message: string) => never): void {
  const a = config.appleAds!;
  if (!(typeof a.weeklyCap === "number" && a.weeklyCap > 0 && a.weeklyCap <= 10_000)) fail("appleAds.weeklyCap must be the weekly cap, more than 0 (and at most 10000)");
  if (a.currency !== undefined && !/^[A-Z]{3}$/.test(a.currency)) fail("appleAds.currency must be a three-letter currency code like USD");
  if (a.autonomy !== undefined && !["off", "report", "auto"].includes(a.autonomy)) fail("appleAds.autonomy must be off, report or auto");
  if (a.reportOnlyDays !== undefined && !(Number.isInteger(a.reportOnlyDays) && a.reportOnlyDays >= 0 && a.reportOnlyDays <= 60)) fail("appleAds.reportOnlyDays must be 0-60");
  if (a.apps !== undefined && !Array.isArray(a.apps)) fail("appleAds.apps must be a list of App Store ids");
  if (!config.appStore) fail("appleAds needs appStore.apps (the apps whose campaigns it manages)");
  for (const id of a.apps ?? []) if (!config.appStore?.apps?.[id]) fail(`appleAds.apps: ${id} isn't in appStore.apps`);
  if (a.lookbackDays !== undefined && !(Number.isInteger(a.lookbackDays) && a.lookbackDays >= 7 && a.lookbackDays <= 90)) fail("appleAds.lookbackDays must be 7-90");
  for (const key of ["pauseAfterSpend", "negativeAfterSpend", "maxCostPerPayingUser", "maxCostPerInstall"] as const) {
    const v = a[key];
    if (v !== undefined && !(typeof v === "number" && v > 0)) fail(`appleAds.${key} must be more than 0`);
  }
  if (a.maxCostShare !== undefined && !(typeof a.maxCostShare === "number" && a.maxCostShare > 0 && a.maxCostShare <= 1)) fail("appleAds.maxCostShare must be more than 0 and at most 1");
  if (a.maxChangesPerDay !== undefined && !(Number.isInteger(a.maxChangesPerDay) && a.maxChangesPerDay >= 0 && a.maxChangesPerDay <= 200)) fail("appleAds.maxChangesPerDay must be 0-200");
}

function validateReservedVersions(patterns: unknown, what: string, fail: (message: string) => never): void {
  if (patterns === undefined) return;
  if (!Array.isArray(patterns) || !patterns.every(x => typeof x === "string" && x.trim())) fail(`${what} must be a list of regular expressions`);
  for (const pattern of patterns as string[]) {
    try { new RegExp(pattern); } catch { fail(`${what}: "${pattern}" isn't a valid regular expression`); }
  }
}

export function validateConfig(config: RunnerConfig): void {
  const fail = (message: string): never => { throw new Error(`Invalid runner config: ${message}`); };
  if (!(config.pollSeconds >= 15)) fail("pollSeconds must be at least 15");
  if (!(config.triageMinutes >= 1)) fail("triageMinutes must be at least 1");
  for (const error of cloudDutyErrors(config.cloudDuties)) fail(error);
  if (!(config.maxConcurrentJobs >= 1 && config.maxConcurrentJobs <= 8)) fail("maxConcurrentJobs must be 1-8");
  if (config.cloudBuilds !== undefined && typeof config.cloudBuilds !== "boolean") fail("cloudBuilds must be true or false");
  if (config.maxCloudJobs !== undefined && !(Number.isInteger(config.maxCloudJobs) && config.maxCloudJobs >= 1 && config.maxCloudJobs <= 32)) fail("maxCloudJobs must be 1-32");
  if (config.i18n !== undefined) {
    const t = config.i18n;
    if (!Array.isArray(t.languages) || !t.languages.every(l => typeof l === "string" && /^[a-z]{2,3}(-[A-Z][a-z]{3}|-[A-Z]{2})?$/.test(l))) fail("i18n.languages must be a list of codes like de, pt-BR, zh-Hans");
    if (t.repos !== undefined && !(Array.isArray(t.repos) && t.repos.every(r => /^[^/\s]+\/[^/\s]+$/.test(r)))) fail("i18n.repos must be owner/repo names");
    for (const key of ["chunkSize", "chunksPerRun", "concurrency"] as const) {
      if (t[key] !== undefined && !(Number.isInteger(t[key]) && t[key]! >= 1 && t[key]! <= 500)) fail(`i18n.${key} must be 1-500`);
    }
    if (t.hours !== undefined && !(Array.isArray(t.hours) && t.hours.length === 2 && t.hours.every(h => Number.isInteger(h) && h >= 0 && h <= 24))) fail("i18n.hours must be [from, to] hours");
  }
  if (config.governor !== undefined && config.governor !== false) {
    const g = config.governor;
    if (typeof g !== "object" || g === null) fail("governor must be an object or false");
    for (const key of ["working", "remote", "gaming"] as const) {
      if (g[key] !== undefined && !(Number.isInteger(g[key]) && g[key]! >= 0 && g[key]! <= 8)) fail(`governor.${key} must be 0-8`);
    }
    for (const key of ["idleMinutes", "minFreePercent", "minDiskGB", "rampMinutes"] as const) {
      if (g[key] !== undefined && !(typeof g[key] === "number" && g[key]! >= 0)) fail(`governor.${key} must be a number ≥ 0`);
    }
    if (g.games !== undefined && !(Array.isArray(g.games) && g.games.every(x => typeof x === "string"))) fail("governor.games must be a list of app names");
  }
  const engine = (where: string, value: unknown) => {
    if (value !== undefined && !(ENGINE_NAMES as unknown[]).includes(value)) fail(`${where} must be one of ${ENGINE_NAMES.join(", ")}`);
  };
  engine("builder.kind", config.builder?.kind);
  engine("builder.engine", config.builder?.engine);
  engine("builder.reviewer", config.builder?.reviewer);
  if (config.builder?.codex?.effort !== undefined && !["low", "medium", "high", "xhigh"].includes(config.builder.codex.effort)) fail("builder.codex.effort must be low, medium, high or xhigh");
  const usesCodex = (e?: EngineName) => e === "codex";
  if ((usesCodex(config.builder?.kind) || usesCodex(config.builder?.engine) || usesCodex(config.builder?.reviewer)) && !config.builder.codex) fail("builder: add a `codex` block (it may be empty) to use the codex engine");
  if (config.deviceBudget) {
    const b = config.deviceBudget;
    for (const key of ["ios", "android"] as const) {
      if (b[key] !== undefined && !(Number.isInteger(b[key]) && b[key]! >= 0 && b[key]! <= 8)) fail(`deviceBudget.${key} must be 0-8`);
    }
    if (b.idleMinutes !== undefined && !(b.idleMinutes >= 1 && b.idleMinutes <= 240)) fail("deviceBudget.idleMinutes must be 1-240");
    if (b.devicepool !== undefined && b.devicepool !== false && !(typeof b.devicepool === "string" && b.devicepool.trim())) fail("deviceBudget.devicepool must be a path or false");
    if (b.slim !== undefined && typeof b.slim !== "boolean") fail("deviceBudget.slim must be true or false");
  }
  const contentTimeout = config.builder.contentTimeoutMinutes;
  if (contentTimeout !== undefined && !(contentTimeout >= 1 && contentTimeout <= 240)) fail("builder.contentTimeoutMinutes must be 1-240");
  // Added after the others; older configs get the default.
  if (config.labels && !config.labels.cleanup) config.labels.cleanup = "isobot:cleanup";
  if (config.labels && !config.labels.content) config.labels.content = "isobot:content";
  if (config.labels && !config.labels.land) config.labels.land = "isobot:land";
  if (config.labels && !config.labels.hotfix) config.labels.hotfix = "isobot:hotfix";
  for (const key of ["proposed", "ready", "building", "review", "failed", "ship", "stop", "auto"] as const) {
    if (!config.labels?.[key]) fail(`labels.${key} is required`);
  }
  if (config.budget) {
    const b = config.budget;
    const fraction = (key: "ownerShare" | "criticalFloor" | "surplusMargin") => {
      if (b[key] !== undefined && !(typeof b[key] === "number" && b[key]! >= 0 && b[key]! <= 1)) fail(`budget.${key} must be 0-1 (a fraction of the week)`);
    };
    fraction("ownerShare"); fraction("criticalFloor"); fraction("surplusMargin");
    if (b.enabled !== undefined && typeof b.enabled !== "boolean") fail("budget.enabled must be true or false");
    if (b.surplusHours !== undefined && !(typeof b.surplusHours === "number" && b.surplusHours >= 0 && b.surplusHours <= 168)) fail("budget.surplusHours must be 0-168");
    if (b.lookbackDays !== undefined && !(Number.isInteger(b.lookbackDays) && b.lookbackDays >= 1 && b.lookbackDays <= 60)) fail("budget.lookbackDays must be 1-60");
    if (b.probeMinutes !== undefined && !(typeof b.probeMinutes === "number" && b.probeMinutes >= 5 && b.probeMinutes <= 120)) fail("budget.probeMinutes must be 5-120");
    for (const [duty, cls] of Object.entries(b.duties ?? {})) {
      if (!isDuty(duty)) fail(`budget.duties: unknown duty "${duty}"`);
      if (!(BUDGET_CLASSES as string[]).includes(cls as string)) fail(`budget.duties.${duty} must be one of ${BUDGET_CLASSES.join(", ")}`);
    }
  }
  if (config.scrawl) {
    const sc = config.scrawl;
    if (!sc.apps || typeof sc.apps !== "object" || Array.isArray(sc.apps)) fail("scrawl.apps must map bundle IDs to owner/repo");
    for (const [app, repo] of Object.entries(sc.apps)) {
      if (!app.trim() || typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo)) fail(`scrawl.apps.${app}: repo must be owner/repo`);
    }
    if (sc.pollSeconds !== undefined && !(sc.pollSeconds >= 15 && sc.pollSeconds <= 3600)) fail("scrawl.pollSeconds must be 15-3600");
    if (sc.maxFrames !== undefined && !(Number.isInteger(sc.maxFrames) && sc.maxFrames >= 0 && sc.maxFrames <= 7)) fail("scrawl.maxFrames must be 0-7");
  }
  if (config.tree) {
    const t = config.tree;
    if (t.enabled !== undefined && typeof t.enabled !== "boolean") fail("tree.enabled must be true or false");
    if (t.pollSeconds !== undefined && !(t.pollSeconds >= 5 && t.pollSeconds <= 3600)) fail("tree.pollSeconds must be 5-3600");
    if (t.claudeDiffs !== undefined && typeof t.claudeDiffs !== "boolean") fail("tree.claudeDiffs must be true or false");
  }
  if (config.artifacts) {
    const a = config.artifacts;
    if (a.everyHours !== undefined && !(a.everyHours >= 1 && a.everyHours <= 168)) fail("artifacts.everyHours must be 1-168");
    if (!Array.isArray(a.projects)) fail("artifacts.projects must be a list");
    for (const p of a.projects) {
      if (typeof p?.project !== "string" || !p.project.trim() || !Array.isArray(p.match) || !p.match.every(m => typeof m === "string" && m.trim()))
        fail("each artifacts.projects entry needs a project and match words");
      if (p.repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(p.repo)) fail(`artifacts project ${p.project}: repo must be owner/repo`);
    }
  }
  for (const [category, repo] of Object.entries(config.discordCategories ?? {})) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) fail(`discordCategories.${category} must be owner/repo`);
  }
  const perItem = config.maxProposalsPerItem;
  if (perItem !== undefined && !(Number.isInteger(perItem) && perItem >= 1 && perItem <= 10)) fail("maxProposalsPerItem must be 1-10");
  if (config.vox) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(config.vox.conversation ?? "")) fail("vox.conversation must be 1-100 letters, digits, underscores or hyphens");
    if (typeof config.vox.autoApprove !== "boolean") fail("vox.autoApprove must be true or false");
    const min = config.vox.minAutoApproveConfidence;
    if (min !== undefined && !(min > 0 && min <= 1)) fail("vox.minAutoApproveConfidence must be in (0, 1]");
    const most = config.vox.maxProposalsPerNote;
    if (most !== undefined && !(Number.isInteger(most) && most >= 1 && most <= 10)) fail("vox.maxProposalsPerNote must be 1-10");
    if (config.vox.notebook !== undefined && (typeof config.vox.notebook !== "string" || !config.vox.notebook.trim())) fail("vox.notebook must be a path");
  }
  if (config.autoApprove) {
    const a = config.autoApprove;
    if (!Array.isArray(a.sources) || a.sources.some(x => !["discord", "github", "email", "appstore"].includes(x))) fail("autoApprove.sources must list discord, github, email or appstore");
    if (!Array.isArray(a.kinds) || a.kinds.some(x => !["bug", "feature", "chore"].includes(x))) fail("autoApprove.kinds must list bug, feature or chore");
    if (!(a.minConfidence > 0 && a.minConfidence <= 1)) fail("autoApprove.minConfidence must be in (0, 1]");
  }
  if (config.appStore) {
    const apps = Object.entries(config.appStore.apps ?? {});
    if (apps.length === 0) fail("appStore.apps must list at least one app");
    for (const [id, repo] of apps) {
      if (!/^\d{6,12}$/.test(id)) fail(`appStore.apps key ${id} must be a numeric App Store id`);
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) fail(`appStore.apps.${id} must be owner/repo`);
    }
    const countries = config.appStore.countries ?? [];
    if (countries.length === 0 || countries.some(c => !/^[a-z]{2}$/.test(c))) fail("appStore.countries must be lowercase two-letter country codes");
  }
  if (config.analytics) {
    const a = config.analytics;
    if (!config.appStore) fail("analytics needs appStore.apps (the apps it reads)");
    if (a.backfillDays !== undefined && !(Number.isInteger(a.backfillDays) && a.backfillDays >= 1 && a.backfillDays <= 180)) fail("analytics.backfillDays must be 1-180");
    for (const id of a.apps ?? []) if (!config.appStore?.apps?.[id]) fail(`analytics.apps: ${id} isn't in appStore.apps`);
    if (a.vendorNumber !== undefined && !/^\d{5,12}$/.test(a.vendorNumber)) fail("analytics.vendorNumber must be App Store Connect's vendor number (digits)");
    if (a.salesPerPass !== undefined && !(Number.isInteger(a.salesPerPass) && a.salesPerPass >= 1 && a.salesPerPass <= 400)) fail("analytics.salesPerPass must be 1-400");
  }
  if (config.crashes) {
    const c = config.crashes;
    if (c.minUsers !== undefined && !(Number.isInteger(c.minUsers) && c.minUsers >= 1)) fail("crashes.minUsers must be a whole number of at least 1");
    if (c.issuesPerPass !== undefined && !(Number.isInteger(c.issuesPerPass) && c.issuesPerPass >= 0 && c.issuesPerPass <= 20)) fail("crashes.issuesPerPass must be 0-20");
    if (c.fileIssues !== undefined && typeof c.fileIssues !== "boolean") fail("crashes.fileIssues must be true or false");
    if (c.autoApprove !== undefined && typeof c.autoApprove !== "boolean") fail("crashes.autoApprove must be true or false");
  }
  if (config.security) {
    const c = config.security;
    const sev = ["critical", "high", "medium"];
    if (c.autoApprove !== undefined && typeof c.autoApprove !== "boolean") fail("security.autoApprove must be true or false");
    if (c.fileIssues !== undefined && typeof c.fileIssues !== "boolean") fail("security.fileIssues must be true or false");
    if (c.issuesPerPass !== undefined && !(Number.isInteger(c.issuesPerPass) && c.issuesPerPass >= 0 && c.issuesPerPass <= 20)) fail("security.issuesPerPass must be 0-20");
    if (c.minSeverity !== undefined && !sev.includes(c.minSeverity)) fail("security.minSeverity must be critical, high or medium");
    if (c.dependencySeverity !== undefined && !sev.includes(c.dependencySeverity)) fail("security.dependencySeverity must be critical, high or medium");
    if (c.minConfidence !== undefined && !(typeof c.minConfidence === "number" && c.minConfidence >= 0 && c.minConfidence <= 1)) fail("security.minConfidence must be 0-1");
    if (c.fullEveryDays !== undefined && !(Number.isInteger(c.fullEveryDays) && c.fullEveryDays >= 1 && c.fullEveryDays <= 90)) fail("security.fullEveryDays must be 1-90");
    if (c.hours !== undefined && !(Array.isArray(c.hours) && c.hours.length === 2 && c.hours.every(h => Number.isInteger(h) && h >= 0 && h <= 24))) fail("security.hours must be [from, to], hours 0-24");
    for (const r of c.repos ?? []) if (!config.repos[r]) fail(`security.repos: ${r} isn't in repos`);
  }
  const scanHours = config.appScan?.hours;
  if (scanHours !== undefined && !(Array.isArray(scanHours) && scanHours.length === 2 && scanHours.every(h => Number.isInteger(h) && h >= 0 && h <= 24) && scanHours[0] < scanHours[1])) fail("appScan.hours must be [from, to], hours 0-24");
  if (config.failureReview) {
    const c = config.failureReview;
    const int = (v: unknown, min: number, max: number) => v === undefined || (Number.isInteger(v) && (v as number) >= min && (v as number) <= max);
    if (!int(c.days, 1, 60)) fail("failureReview.days must be 1-60");
    if (!int(c.minJobs, 2, 50)) fail("failureReview.minJobs must be 2-50");
    if (!int(c.issuesPerPass, 0, 20)) fail("failureReview.issuesPerPass must be 0-20");
    if (c.minConfidence !== undefined && !(typeof c.minConfidence === "number" && c.minConfidence >= 0 && c.minConfidence <= 1)) fail("failureReview.minConfidence must be 0-1");
    if (c.hours !== undefined && !(Array.isArray(c.hours) && c.hours.length === 2 && c.hours.every(h => int(h, 0, 24)))) fail("failureReview.hours must be [from, to], hours 0-24");
    if (c.runnerRepo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(c.runnerRepo)) fail("failureReview.runnerRepo must be owner/repo");
    for (const r of c.repos ?? []) if (!config.repos[r]) fail(`failureReview.repos: ${r} isn't in repos`);
  }
  if (config.siteAudit) {
    const c = config.siteAudit;
    if (c.autoApprove !== undefined && typeof c.autoApprove !== "boolean") fail("siteAudit.autoApprove must be true or false");
    if (c.fileIssues !== undefined && typeof c.fileIssues !== "boolean") fail("siteAudit.fileIssues must be true or false");
    if (c.issuesPerPass !== undefined && !(Number.isInteger(c.issuesPerPass) && c.issuesPerPass >= 0 && c.issuesPerPass <= 20)) fail("siteAudit.issuesPerPass must be 0-20");
    if (c.minConfidence !== undefined && !(typeof c.minConfidence === "number" && c.minConfidence >= 0 && c.minConfidence <= 1)) fail("siteAudit.minConfidence must be 0-1");
    if (c.weekday !== undefined && !(Number.isInteger(c.weekday) && c.weekday >= 0 && c.weekday <= 6)) fail("siteAudit.weekday must be 0-6 (0 = Sunday)");
    if (c.hours !== undefined && !(Array.isArray(c.hours) && c.hours.length === 2 && c.hours.every(h => Number.isInteger(h) && h >= 0 && h <= 24))) fail("siteAudit.hours must be [from, to], hours 0-24");
    for (const r of c.repos ?? []) if (!config.repos[r]?.siteAudit) fail(`siteAudit.repos: ${r} has no siteAudit block in repos`);
  }
  if (config.parity) {
    const c = config.parity;
    if (c.autoApprove !== undefined && typeof c.autoApprove !== "boolean") fail("parity.autoApprove must be true or false");
    if (c.fileIssues !== undefined && typeof c.fileIssues !== "boolean") fail("parity.fileIssues must be true or false");
    if (c.issuesPerPass !== undefined && !(Number.isInteger(c.issuesPerPass) && c.issuesPerPass >= 0 && c.issuesPerPass <= 12)) fail("parity.issuesPerPass must be 0-12");
    if (c.minConfidence !== undefined && !(typeof c.minConfidence === "number" && c.minConfidence >= 0 && c.minConfidence <= 1)) fail("parity.minConfidence must be 0-1");
    if (c.weekday !== undefined && !(Number.isInteger(c.weekday) && c.weekday >= 0 && c.weekday <= 6)) fail("parity.weekday must be 0-6 (0 = Sunday)");
    if (c.hours !== undefined && !(Array.isArray(c.hours) && c.hours.length === 2 && c.hours.every(h => Number.isInteger(h) && h >= 0 && h <= 24))) fail("parity.hours must be [from, to], hours 0-24");
    if (c.executor !== undefined && c.executor !== "mac") fail('parity.executor must be "mac" (or left out)');
    if (c.maxBuilds !== undefined && !(Number.isInteger(c.maxBuilds) && c.maxBuilds >= 1 && c.maxBuilds <= 32)) fail("parity.maxBuilds must be 1-32");
    for (const r of c.repos ?? []) if (!config.repos[r]?.parity) fail(`parity.repos: ${r} has no parity block in repos`);
  }
  if (config.growth) {
    const c = config.growth;
    const whole = (v: unknown, min: number, max: number) => v === undefined || (Number.isInteger(v) && (v as number) >= min && (v as number) <= max);
    if (c.autoApprove !== undefined && typeof c.autoApprove !== "boolean") fail("growth.autoApprove must be true or false");
    if (!whole(c.weekday, 0, 6)) fail("growth.weekday must be 0-6 (0 = Sunday)");
    if (c.hours !== undefined && !(Array.isArray(c.hours) && c.hours.length === 2 && c.hours.every(h => whole(h, 0, 24)) && c.hours[0] < c.hours[1])) fail("growth.hours must be [from, to], hours 0-24, from before to");
    if (c.minConfidence !== undefined && !(typeof c.minConfidence === "number" && c.minConfidence >= 0 && c.minConfidence <= 1)) fail("growth.minConfidence must be 0-1");
    if (!whole(c.minDays, 14, 120)) fail("growth.minDays must be 14-120");
    if (!whole(c.maxDays, 14, 180) || (c.maxDays ?? 56) < (c.minDays ?? 28)) fail("growth.maxDays must be 14-180 and at least minDays");
    if (!whole(c.minDownloads, 0, 100_000)) fail("growth.minDownloads must be 0-100000");
    for (const r of c.repos ?? []) if (!config.repos[r]?.growth) fail(`growth.repos: ${r} has no growth block in repos`);
  }
  for (const [name, policy] of Object.entries(config.repos)) {
    if (policy.growth && !policy.pricing) fail(`${name}: growth needs a pricing block (it defines the app's value per download)`);
  }
  if (config.jobReview) {
    const c = config.jobReview;
    const between = (v: unknown, min: number, max: number, whole = false) => v === undefined || (typeof v === "number" && v >= min && v <= max && (!whole || Number.isInteger(v)));
    if (!between(c.everyHours, 1, 168)) fail("jobReview.everyHours must be 1-168");
    if (!between(c.minConfidence, 0, 1)) fail("jobReview.minConfidence must be 0-1");
    if (!between(c.featuredMinConfidence, 0, 1)) fail("jobReview.featuredMinConfidence must be 0-1");
    if (!between(c.batchSize, 1, 50, true)) fail("jobReview.batchSize must be 1-50");
    if (!between(c.maxPerRun, 1, 100, true)) fail("jobReview.maxPerRun must be 1-100");
    if (!between(c.refreshAfterDays, 1, 6)) fail("jobReview.refreshAfterDays must be 1-6 (listings drop off after 7)");
    if (c.clarify !== undefined && c.clarify !== "propose") fail('jobReview.clarify must be "propose" (the owner approves every clarification)');
    for (const r of c.repos ?? []) if (!config.repos[r]?.jobReview) fail(`jobReview.repos: ${r} has no jobReview block in repos`);
  }
  for (const [name, policy] of Object.entries(config.repos)) {
    const j = policy.jobReview;
    if (!j) continue;
    if (typeof j.site !== "string" || !j.site || /[/:]/.test(j.site)) fail(`${name}: jobReview.site must be a bare host, e.g. example.com`);
    if (typeof j.queue !== "string" || !j.queue.trim()) fail(`${name}: jobReview.queue must be the command that prints the review queue`);
    if (typeof j.apply !== "string" || !j.apply.trim()) fail(`${name}: jobReview.apply must be the command that applies a decisions file`);
    if (j.setup !== undefined && !(Array.isArray(j.setup) && j.setup.every(c => typeof c === "string" && c.trim()))) fail(`${name}: jobReview.setup must be a list of commands`);
    if (j.env !== undefined && !(Array.isArray(j.env) && j.env.every(k => typeof k === "string" && /^[A-Z][A-Z0-9_]*$/.test(k)))) fail(`${name}: jobReview.env must be a list of environment variable names`);
  }
  if (config.experiments) {
    const c = config.experiments;
    if (c.everyHours !== undefined && !(typeof c.everyHours === "number" && c.everyHours >= 1 && c.everyHours <= 168)) fail("experiments.everyHours must be 1-168");
    if (c.autoApprove !== undefined && typeof c.autoApprove !== "boolean") fail("experiments.autoApprove must be true or false");
    if (c.design !== undefined && typeof c.design !== "boolean") fail("experiments.design must be true or false");
    if (c.designCooldownDays !== undefined && !(typeof c.designCooldownDays === "number" && c.designCooldownDays >= 0 && c.designCooldownDays <= 60)) fail("experiments.designCooldownDays must be 0-60");
    for (const r of c.repos ?? []) if (!config.repos[r]?.experiments) fail(`experiments.repos: ${r} has no experiments block in repos`);
  }
  for (const [name, policy] of Object.entries(config.repos)) {
    const e = policy.experiments;
    if (!e) continue;
    if (typeof e.site !== "string" || !e.site || /[/:]/.test(e.site)) fail(`${name}: experiments.site must be a bare host, e.g. example.com`);
    if (typeof e.reportUrl !== "string" || !/^https:\/\//.test(e.reportUrl)) fail(`${name}: experiments.reportUrl must be an https URL`);
    if (typeof e.tokenEnv !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(e.tokenEnv)) fail(`${name}: experiments.tokenEnv must be an environment variable name`);
    if (!Array.isArray(e.pages) || !e.pages.length || !e.pages.every(p => typeof p === "string" && p.startsWith("/"))) fail(`${name}: experiments.pages must list page paths starting with /`);
    if (e.forbiddenPaths !== undefined && !(Array.isArray(e.forbiddenPaths) && e.forbiddenPaths.every(p => typeof p === "string" && p))) fail(`${name}: experiments.forbiddenPaths must be a list of paths`);
  }
  for (const [name, policy] of Object.entries(config.repos)) {
    const n = policy.e2eNightly;
    if (!n) continue;
    const whole = (v: unknown, min: number, max: number) => v === undefined || (Number.isInteger(v) && (v as number) >= min && (v as number) <= max);
    const platforms = ["ios", "android"] as const;
    if (n.enabled !== undefined && typeof n.enabled !== "boolean") fail(`${name}: e2eNightly.enabled must be true or false`);
    if (n.platforms !== undefined && !(Array.isArray(n.platforms) && n.platforms.length && n.platforms.every(p => platforms.includes(p)))) fail(`${name}: e2eNightly.platforms must list ios and/or android`);
    for (const p of n.platforms ?? platforms.filter(p => policy.devices?.[p])) {
      if (!policy.devices?.[p]) fail(`${name}: e2eNightly runs ${p} but the repository's devices have no ${p}`);
    }
    if (n.enabled && !platforms.some(p => policy.devices?.[p])) fail(`${name}: e2eNightly needs the repository's devices`);
    if (!whole(n.hour, 0, 23)) fail(`${name}: e2eNightly.hour must be 0-23`);
    if (!whole(n.testTimeoutMinutes, 1, 60)) fail(`${name}: e2eNightly.testTimeoutMinutes must be 1-60`);
    if (!whole(n.maxMinutes, 10, 600)) fail(`${name}: e2eNightly.maxMinutes must be 10-600`);
    if (!whole(n.deviceWaitMinutes, 0, 240)) fail(`${name}: e2eNightly.deviceWaitMinutes must be 0-240`);
    if (n.skip !== undefined && !(Array.isArray(n.skip) && n.skip.every(t => typeof t === "string" && /^[\w*-]+$/.test(t)))) fail(`${name}: e2eNightly.skip must list test names without .yaml (* matches any part)`);
    for (const key of ["setup", "beforeEach"] as const) {
      const lists = n[key];
      if (lists === undefined) continue;
      if (typeof lists !== "object" || lists === null || Array.isArray(lists)) fail(`${name}: e2eNightly.${key} must map ios/android to lists of commands`);
      for (const [p, commands] of Object.entries(lists)) {
        if (!platforms.includes(p as "ios")) fail(`${name}: e2eNightly.${key}: unknown platform ${p}`);
        if (!(Array.isArray(commands) && commands.every(c => typeof c === "string" && c.trim()))) fail(`${name}: e2eNightly.${key}.${p} must be a list of commands`);
      }
    }
  }
  for (const [name, policy] of Object.entries(config.repos)) {
    if (policy.off !== undefined && !(Array.isArray(policy.off) && policy.off.every(a => (SWITCHABLE as readonly string[]).includes(a)))) {
      fail(`${name}: off must list areas from ${SWITCHABLE.join(", ")}`);
    }
    if (policy.watch !== undefined && !(Array.isArray(policy.watch) && policy.watch.every(a => (WATCHABLE as readonly string[]).includes(a) && !policy.off?.includes(a)))) {
      fail(`${name}: watch must list areas from ${WATCHABLE.join(", ")} that aren't in off`);
    }
    if (policy.never !== undefined && !(Array.isArray(policy.never) && policy.never.every(a => (SWITCHABLE as readonly string[]).includes(a) && !policy.off?.includes(a) && !(policy.watch as string[] | undefined)?.includes(a)))) {
      fail(`${name}: never must list areas from ${SWITCHABLE.join(", ")} that aren't in off or watch`);
    }
  }
  for (const [name, policy] of Object.entries(config.repos)) {
    const s = policy.siteAudit;
    if (!s) continue;
    if (typeof s.site !== "string" || !s.site || /[/:]/.test(s.site)) fail(`${name}: siteAudit.site must be a bare host, e.g. example.com`);
    if (!Array.isArray(s.paths) || !s.paths.length) fail(`${name}: siteAudit.paths must list where the site's source lives`);
  }
  for (const [name, policy] of Object.entries(config.repos)) {
    const p = policy.parity;
    if (!p) continue;
    const paths = (v: unknown) => Array.isArray(v) && v.length > 0 && v.every(x => typeof x === "string" && x && !x.startsWith("/") && !x.split("/").includes(".."));
    if (!paths(p.ios)) fail(`${name}: parity.ios must list the iOS app's directories (repository-relative)`);
    if (!paths(p.android)) fail(`${name}: parity.android must list the Android app's directories (repository-relative)`);
    if (p.mode !== undefined && p.mode !== "native" && p.mode !== "shared") fail(`${name}: parity.mode must be native or shared`);
    if ((p.shared !== undefined || p.mode === "shared") && !paths(p.shared)) fail(`${name}: parity.shared must list repository-relative paths${p.mode === "shared" ? " (the cross-platform app, required in shared mode)" : ""}`);
    if (p.manifest !== undefined && !paths([p.manifest])) fail(`${name}: parity.manifest must be a repository-relative path`);
  }
  if (config.outside) {
    const o = config.outside;
    if (o.reviewModel !== undefined && !(typeof o.reviewModel === "string" && /^[\w.-]+\/[\w.:-]+$/.test(o.reviewModel))) fail("outside.reviewModel must be an OpenRouter model id, e.g. openai/gpt-6.2-sol");
    if (o.mergesPerDay !== undefined && !(Number.isInteger(o.mergesPerDay) && o.mergesPerDay >= 0 && o.mergesPerDay <= 50)) fail("outside.mergesPerDay must be 0-50");
  }
  if (config.review) {
    const r = config.review;
    const whole = (v: unknown, min: number, max: number) => v === undefined || (Number.isInteger(v) && (v as number) >= min && (v as number) <= max);
    if (!whole(r.verifiers, 0, 5)) fail("review.verifiers must be 0-5");
    if (!whole(r.fullReviewRounds, 1, 10)) fail("review.fullReviewRounds must be 1-10");
    if (!whole(r.deviceRounds, 0, 5)) fail("review.deviceRounds must be 0-5");
    if (r.security !== undefined && !["auto", "always", "off"].includes(r.security)) fail("review.security must be auto, always or off");
    if (r.securityMinSeverity !== undefined && !["critical", "high", "medium"].includes(r.securityMinSeverity)) fail("review.securityMinSeverity must be critical, high or medium");
    if (r.fileFollowUps !== undefined && typeof r.fileFollowUps !== "boolean") fail("review.fileFollowUps must be true or false");
    if (r.autoApproveFollowUps !== undefined && typeof r.autoApproveFollowUps !== "boolean") fail("review.autoApproveFollowUps must be true or false");
    if (!whole(r.watchDays, 1, 90)) fail("review.watchDays must be 1-90");
    if (!whole(r.holdDays, 0, 90)) fail("review.holdDays must be 0-90");
    if (r.badMergeLabel !== undefined && !(typeof r.badMergeLabel === "string" && r.badMergeLabel.trim())) fail("review.badMergeLabel must be a label name");
    if (!whole(r.evalEveryDays, 0, 90)) fail("review.evalEveryDays must be 0-90");
    if (!whole(r.evalMaxCases, 1, 100)) fail("review.evalMaxCases must be 1-100");
    if (!whole(r.evalCleanCases, 0, 100)) fail("review.evalCleanCases must be 0-100");
  }
  if (config.issueSweep !== undefined && typeof config.issueSweep !== "boolean") fail("issueSweep must be true or false");
  if (config.prSweep) {
    const s = config.prSweep;
    if (s.enabled !== undefined && typeof s.enabled !== "boolean") fail("prSweep.enabled must be true or false");
    if (s.everyHours !== undefined && !(s.everyHours >= 1 && s.everyHours <= 168)) fail("prSweep.everyHours must be 1-168");
    if (s.staleDays !== undefined && !(Number.isInteger(s.staleDays) && s.staleDays >= 1)) fail("prSweep.staleDays must be a whole number of at least 1");
    if (s.closeSuperseded !== undefined && typeof s.closeSuperseded !== "boolean") fail("prSweep.closeSuperseded must be true or false");
    if (s.autoLand !== undefined && !(Number.isInteger(s.autoLand) && s.autoLand >= 0 && s.autoLand <= 50)) fail("prSweep.autoLand must be a whole number from 0 to 50");
  }
  if (config.playRollout) {
    const r = config.playRollout;
    if (r.stages !== undefined && !(Array.isArray(r.stages) && r.stages.length >= 1 && r.stages.every((x, i) => typeof x === "number" && x > 0 && x <= 1 && (i === 0 || x > r.stages![i - 1])) && r.stages[r.stages.length - 1] === 1)) fail("playRollout.stages must be rising fractions above 0 that end at 1");
    const stages = r.stages ?? [0.2, 0.5, 1];
    if (r.holdDays !== undefined && !(Array.isArray(r.holdDays) && r.holdDays.length === stages.length - 1 && r.holdDays.every(d => typeof d === "number" && d >= 0 && d <= 30))) fail("playRollout.holdDays needs one number of days (0-30) per stage but the last");
    if (r.minUsers !== undefined && !(Number.isInteger(r.minUsers) && r.minUsers >= 1)) fail("playRollout.minUsers must be a whole number of at least 1");
  }
  if (config.betas) {
    const m = config.betas.everyMinutes;
    if (m !== undefined && !(Number.isInteger(m) && m >= 5 && m <= 1440)) fail("betas.everyMinutes must be a whole number from 5 to 1440");
  }
  if (config.reporters) {
    const r = config.reporters;
    if (r.everyMinutes !== undefined && !(Number.isInteger(r.everyMinutes) && r.everyMinutes >= 5 && r.everyMinutes <= 1440)) fail("reporters.everyMinutes must be a whole number from 5 to 1440");
    if (r.holdMinutes !== undefined && !(Number.isInteger(r.holdMinutes) && r.holdMinutes >= 0 && r.holdMinutes <= 1440)) fail("reporters.holdMinutes must be a whole number from 0 to 1440");
    for (const [source, on] of Object.entries(r.sources ?? {})) {
      if (!["discord", "email", "appstore", "github"].includes(source)) fail(`reporters.sources.${source}: the sources are discord, email, appstore and github`);
      if (typeof on !== "boolean") fail(`reporters.sources.${source} must be true or false`);
    }
  }
  if (config.handoff) {
    const h = config.handoff;
    if (h.enabled !== undefined && typeof h.enabled !== "boolean") fail("handoff.enabled must be true or false");
    for (const key of ["herdrBin", "workspace", "cwd", "rexSession"] as const) {
      if (h[key] !== undefined && (typeof h[key] !== "string" || !h[key])) fail(`handoff.${key} must be a non-empty string`);
    }
  }
  if (config.chat) {
    const c = config.chat;
    if (c.enabled !== undefined && typeof c.enabled !== "boolean") fail("chat.enabled must be true or false");
    if (c.checkInHour !== undefined && c.checkInHour !== null && !(Number.isInteger(c.checkInHour) && c.checkInHour >= 0 && c.checkInHour <= 23)) fail("chat.checkInHour must be 0-23 or null");
    if (c.maxConcurrent !== undefined && !(Number.isInteger(c.maxConcurrent) && c.maxConcurrent >= 1 && c.maxConcurrent <= 4)) fail("chat.maxConcurrent must be 1-4");
    if (c.timeoutMinutes !== undefined && !(c.timeoutMinutes >= 1 && c.timeoutMinutes <= 60)) fail("chat.timeoutMinutes must be 1-60");
    if (c.maxTurns !== undefined && !(Number.isInteger(c.maxTurns) && c.maxTurns >= 1)) fail("chat.maxTurns must be a positive integer");
  }
  if (config.content) {
    const c = config.content;
    const positive = (v: number | undefined, key: string) => { if (v !== undefined && !(Number.isInteger(v) && v >= 1)) fail(`content.${key} must be a positive integer`); };
    positive(c.maxConcurrentJobs, "maxConcurrentJobs");
    positive(c.maxCreditsPerRun, "maxCreditsPerRun");
    positive(c.maxCreditsPerDay, "maxCreditsPerDay");
    if (c.minCreditsRemaining !== undefined && !(Number.isInteger(c.minCreditsRemaining) && c.minCreditsRemaining >= 0)) fail("content.minCreditsRemaining must be 0 or more");
    if (c.reportWeekday !== undefined && c.reportWeekday !== null && !(Number.isInteger(c.reportWeekday) && c.reportWeekday >= 0 && c.reportWeekday <= 6)) fail("content.reportWeekday must be 0-6 or null");
    if (c.aiVisibilityWeekday !== undefined && c.aiVisibilityWeekday !== null && !(Number.isInteger(c.aiVisibilityWeekday) && c.aiVisibilityWeekday >= 0 && c.aiVisibilityWeekday <= 6)) fail("content.aiVisibilityWeekday must be 0-6 or null");
    if (c.hours !== undefined && !(Array.isArray(c.hours) && c.hours.length === 2 && c.hours.every(h => Number.isInteger(h) && h >= 0 && h <= 24) && c.hours[0] < c.hours[1])) {
      fail("content.hours must be [from, to) local hours with from < to");
    }
  }
  if (config.pricing) {
    const p = config.pricing;
    const num = (v: unknown, lo: number, hi: number) => v === undefined || (typeof v === "number" && v >= lo && v <= hi);
    if (!num(p.minDays, 7, 120) || !(p.minDays === undefined || Number.isInteger(p.minDays))) fail("pricing.minDays must be a whole number 7-120");
    if (!num(p.maxDays, 7, 180) || (p.maxDays ?? 56) < (p.minDays ?? 28)) fail("pricing.maxDays must be 7-180 and at least minDays");
    if (!num(p.everyDays, 1, 90)) fail("pricing.everyDays must be 1-90");
    if (!num(p.minDownloads, 0, 100_000)) fail("pricing.minDownloads must be 0-100000");
    if (!num(p.maxStep, 0.01, 1)) fail("pricing.maxStep must be 0.01-1");
    if (!num(p.floor, 0.05, 1) || !num(p.ceiling, 1, 10)) fail("pricing.floor must be 0.05-1 and pricing.ceiling 1-10");
    if (!num(p.revertBelow, 0, 1)) fail("pricing.revertBelow must be 0-1");
    if (!num(p.trialDays, 0, 90) || !num(p.fee, 0, 0.5)) fail("pricing.trialDays must be 0-90 and pricing.fee 0-0.5");
    if (p.hours !== undefined && !(Array.isArray(p.hours) && p.hours.length === 2 && p.hours[0] < p.hours[1] && p.hours[0] >= 0 && p.hours[1] <= 24)) fail("pricing.hours must be [from, to) local hours");
    for (const [k, v] of Object.entries(p.expectedPeriods ?? {})) if (!["week", "month", "year"].includes(k) || !num(v, 0.1, 520)) fail(`pricing.expectedPeriods.${k} must be 0.1-520`);
  }
  if (config.aso) {
    const a = config.aso;
    if (!a.cli?.trim()) fail("aso.cli must be the ASO Tracker CLI's path");
    if (a.reportWeekday !== undefined && a.reportWeekday !== null && !(Number.isInteger(a.reportWeekday) && a.reportWeekday >= 0 && a.reportWeekday <= 6)) fail("aso.reportWeekday must be 0-6 or null");
    if (a.researchEveryDays !== undefined && !(Number.isInteger(a.researchEveryDays) && a.researchEveryDays >= 1 && a.researchEveryDays <= 90)) fail("aso.researchEveryDays must be 1-90");
    if (a.measureDays !== undefined && !(Number.isInteger(a.measureDays) && a.measureDays >= 0 && a.measureDays <= 90)) fail("aso.measureDays must be 0-90");
    if (a.hours !== undefined && !(Array.isArray(a.hours) && a.hours.length === 2 && a.hours.every(h => Number.isInteger(h) && h >= 0 && h <= 24) && a.hours[0] < a.hours[1])) {
      fail("aso.hours must be [from, to) local hours with from < to");
    }
  }
  for (const [name, partial] of Object.entries(config.repos ?? {})) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(name)) fail(`repo key ${name} must be owner/repo`);
    const policy = policyFor(config, name);
    if (!["off", "pr", "merge"].includes(policy.autonomy)) fail(`${name}: unknown autonomy "${policy.autonomy}"`);
    if (policy.autonomy === "merge" && policy.checks.length === 0) {
      fail(`${name}: autonomy "merge" needs at least one check command; unverified changes are never merged automatically`);
    }
    if (policy.ownerAutonomy !== undefined && !["off", "pr", "merge"].includes(policy.ownerAutonomy)) fail(`${name}: unknown ownerAutonomy "${policy.ownerAutonomy}"`);
    if (policy.ownerAutonomy === "merge" && policy.checks.length === 0) {
      fail(`${name}: ownerAutonomy "merge" needs at least one check command; unverified changes are never merged automatically`);
    }
    if (policy.train) {
      const t = policy.train;
      validateReservedVersions(t.reservedVersions, `${name}: train.reservedVersions`, fail);
      if (!/^\d{6,12}$/.test(t.appId ?? "")) fail(`${name}: train.appId must be a numeric App Store id`);
      if (!t.scheme) fail(`${name}: train needs a scheme`);
      if (t.project && t.workspace) fail(`${name}: train needs exactly one of project or workspace`);
      if (!t.project && !t.workspace && !t.expo) fail(`${name}: train needs exactly one of project or workspace (or expo, which archives the workspace prebuild makes)`);
      if (t.prepare !== undefined && !(Array.isArray(t.prepare) && t.prepare.every(c => typeof c === "string" && c.trim()))) fail(`${name}: train.prepare must be a list of commands`);
      if (t.expo !== undefined) {
        const e = t.expo;
        const rel = (x: unknown) => typeof x === "string" && x.trim() !== "" && x === x.trim() && !x.startsWith("/") && !x.split(/[\\/]/).includes("..");
        if (typeof e !== "object" || e === null || Array.isArray(e)) fail(`${name}: train.expo must be an object`);
        if ((t.platform ?? "IOS") !== "IOS") fail(`${name}: train.expo builds the iOS app, so train.platform must be IOS`);
        if (e.dir !== undefined && !rel(e.dir)) fail(`${name}: train.expo.dir must be a repo-relative folder`);
        if (e.install !== undefined && !(typeof e.install === "string" && e.install.trim())) fail(`${name}: train.expo.install must be a command`);
        if (e.prebuild !== undefined && typeof e.prebuild !== "boolean") fail(`${name}: train.expo.prebuild must be true or false`);
        if (e.infoPlist !== undefined && !(rel(e.infoPlist) && /\.plist$/.test(e.infoPlist))) fail(`${name}: train.expo.infoPlist must be a repo-relative .plist file`);
        if (e.provenance !== undefined) {
          const p = e.provenance;
          const keys = (o: unknown) => o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o).sort().join(",") : null;
          const ok = (o: Record<string, unknown>, pattern: RegExp) => Object.entries(o).every(([k, v]) => ["commit", "tree", "lock"].includes(k) && typeof v === "string" && pattern.test(v));
          if (!p || typeof p !== "object" || !keys(p.env) || keys(p.env) !== keys(p.plist)) fail(`${name}: train.expo.provenance needs env and plist with the same keys (commit, tree, lock)`);
          if (!ok(p.env, /^[A-Z_][A-Z0-9_]*$/)) fail(`${name}: train.expo.provenance.env maps commit, tree and lock to environment variable names`);
          if (!ok(p.plist, /^[A-Za-z_][\w.-]*$/)) fail(`${name}: train.expo.provenance.plist maps commit, tree and lock to Info.plist keys`);
          if (p.lockfile !== undefined && !rel(p.lockfile)) fail(`${name}: train.expo.provenance.lockfile must be a repo-relative file`);
        }
      }
      if (t.gate !== undefined) {
        const g = t.gate;
        if (!g || typeof g !== "object" || Array.isArray(g) || !(typeof g.command === "string" && g.command.trim())) fail(`${name}: train.gate needs a command`);
        if (g.paths !== undefined && !(Array.isArray(g.paths) && g.paths.length && g.paths.every(x => typeof x === "string" && x.trim() && !x.startsWith("/") && !x.split("/").includes("..")))) {
          fail(`${name}: train.gate.paths must be repo-relative path prefixes`);
        }
        if (g.device !== undefined && g.device !== "ios") fail(`${name}: train.gate.device must be "ios"`);
        if (g.device && !policy.devices?.ios) fail(`${name}: train.gate.device "ios" leases the repo's devices.ios, which isn't set`);
        if (g.timeoutMinutes !== undefined && !(g.timeoutMinutes >= 1 && g.timeoutMinutes <= 240)) fail(`${name}: train.gate.timeoutMinutes must be 1–240`);
      }
      if (!(t.everyHours >= 1)) fail(`${name}: train.everyHours must be at least 1`);
      if (!(t.holdMinutes >= 0)) fail(`${name}: train.holdMinutes must be 0 or more`);
      if ((policy.ownerAutonomy ?? policy.autonomy) !== "merge" && policy.autonomy !== "merge") fail(`${name}: a train only makes sense where isobot merges`);
      if (t.changelog !== undefined) {
        const file = typeof t.changelog === "string" ? t.changelog.trim() : "";
        if (!file || file !== t.changelog || file.startsWith("/") || file.split(/[\\/]/).includes("..") || !/\.md$/i.test(file)) {
          fail(`${name}: train.changelog must be a repo-relative path to a Markdown file`);
        }
      }
      if (t.launch) {
        if (!/^\d{17,20}$/.test(t.launch.channelId ?? "")) fail(`${name}: train.launch.channelId must be a Discord channel id`);
        if (t.launch.storeUrl !== undefined && !/^https:\/\/\S+$/.test(t.launch.storeUrl)) fail(`${name}: train.launch.storeUrl must be an https URL`);
      }
      if (t.production) {
        const p = t.production;
        if (!t.testflight) fail(`${name}: train.production promotes TestFlight builds, so it needs train.testflight`);
        if (p.weekday !== undefined && !(Number.isInteger(p.weekday) && p.weekday >= 0 && p.weekday <= 6)) fail(`${name}: train.production.weekday must be 0–6`);
        if (p.hour !== undefined && !(Number.isInteger(p.hour) && p.hour >= 0 && p.hour <= 23)) fail(`${name}: train.production.hour must be 0–23`);
        if (p.minBetaHours !== undefined && !(p.minBetaHours >= 0)) fail(`${name}: train.production.minBetaHours must be 0 or more`);
        if (p.holdHours !== undefined && !(p.holdHours >= 0)) fail(`${name}: train.production.holdHours must be 0 or more`);
      }
      if (t.fastLane) {
        const f = t.fastLane;
        if (typeof f !== "object" || Array.isArray(f)) fail(`${name}: train.fastLane must be an object`);
        if (f.holdMinutes !== undefined && !(f.holdMinutes >= 0 && f.holdMinutes <= 24 * 60)) fail(`${name}: train.fastLane.holdMinutes must be 0–1440`);
        if (f.releaseHoldMinutes !== undefined && !(f.releaseHoldMinutes >= 0 && f.releaseHoldMinutes <= 24 * 60)) fail(`${name}: train.fastLane.releaseHoldMinutes must be 0–1440`);
        if (f.skipPaths !== undefined && !(Array.isArray(f.skipPaths) && f.skipPaths.every(x => typeof x === "string" && x.trim() && !x.startsWith("/")))) fail(`${name}: train.fastLane.skipPaths must be repo-relative path prefixes`);
      }
      if (t.testflight) {
        if (!t.testflight.group?.trim()) fail(`${name}: train.testflight.group must name an external beta group`);
        if (t.testflight.joinUrl !== undefined && !/^https:\/\/testflight\.apple\.com\/join\/\w+$/.test(t.testflight.joinUrl)) {
          fail(`${name}: train.testflight.joinUrl must be a https://testflight.apple.com/join/… link`);
        }
      }
    }
    if (policy.playTrain) {
      const p = policy.playTrain;
      validateReservedVersions(p.reservedVersions, `${name}: playTrain.reservedVersions`, fail);
      if (!/^[a-zA-Z][\w]*(\.[a-zA-Z][\w]*)+$/.test(p.packageName ?? "")) fail(`${name}: playTrain.packageName must be a Play package name`);
      if (p.workflow !== undefined && !/^[\w.-]+\.ya?ml$/.test(p.workflow)) fail(`${name}: playTrain.workflow must be a workflow file name`);
      if (!(p.everyHours >= 1)) fail(`${name}: playTrain.everyHours must be at least 1`);
      if (!(p.holdMinutes >= 0)) fail(`${name}: playTrain.holdMinutes must be 0 or more`);
      if (p.paths !== undefined && !(Array.isArray(p.paths) && p.paths.every(x => typeof x === "string" && x.trim() && !x.startsWith("/")))) fail(`${name}: playTrain.paths must be repo-relative path prefixes`);
      if ((policy.ownerAutonomy ?? policy.autonomy) !== "merge" && policy.autonomy !== "merge") fail(`${name}: a Play train only makes sense where isobot merges`);
      if (p.production) {
        const q = p.production;
        if (q.weekday !== undefined && !(Number.isInteger(q.weekday) && q.weekday >= 0 && q.weekday <= 6)) fail(`${name}: playTrain.production.weekday must be 0–6`);
        if (q.hour !== undefined && !(Number.isInteger(q.hour) && q.hour >= 0 && q.hour <= 23)) fail(`${name}: playTrain.production.hour must be 0–23`);
        if (q.minInternalHours !== undefined && !(q.minInternalHours >= 0)) fail(`${name}: playTrain.production.minInternalHours must be 0 or more`);
        if (q.holdHours !== undefined && !(q.holdHours >= 0)) fail(`${name}: playTrain.production.holdHours must be 0 or more`);
        if (q.userFraction !== undefined && !(q.userFraction > 0 && q.userFraction <= 1)) fail(`${name}: playTrain.production.userFraction must be above 0 and at most 1`);
        if (q.wearCodeOffset !== undefined && !(Number.isInteger(q.wearCodeOffset) && q.wearCodeOffset > 0)) fail(`${name}: playTrain.production.wearCodeOffset must be a whole number above 0`);
      }
      if (p.bump) {
        const rel = (x: unknown) => typeof x === "string" && x.trim() !== "" && !x.startsWith("/") && !x.split("/").includes("..");
        if (p.bump.gradle !== undefined && !rel(p.bump.gradle)) fail(`${name}: playTrain.bump.gradle must be a repo-relative file`);
        if (p.bump.gradle === undefined && !p.bump.json?.length) fail(`${name}: playTrain.bump needs a gradle file or json files that hold the version`);
        if (p.bump.changelog !== undefined && !rel(p.bump.changelog)) fail(`${name}: playTrain.bump.changelog must be a repo-relative file`);
        if (p.bump.playOnlyMarker !== undefined && (typeof p.bump.playOnlyMarker !== "string" || !p.bump.playOnlyMarker.trim() || !p.bump.changelog)) fail(`${name}: playTrain.bump.playOnlyMarker must be a non-empty string, with bump.changelog`);
        for (const j of p.bump.json ?? []) if (!rel(j.path) || (!j.name && !j.code)) fail(`${name}: playTrain.bump.json entries need a repo-relative path and a name or code key`);
      }
      if (p.fastLane) {
        const f = p.fastLane;
        if (f.holdMinutes !== undefined && !(f.holdMinutes >= 0 && f.holdMinutes <= 24 * 60)) fail(`${name}: playTrain.fastLane.holdMinutes must be 0–1440`);
        if (f.releaseHoldMinutes !== undefined && !(f.releaseHoldMinutes >= 0 && f.releaseHoldMinutes <= 24 * 60)) fail(`${name}: playTrain.fastLane.releaseHoldMinutes must be 0–1440`);
        if (f.skipPaths !== undefined && !(Array.isArray(f.skipPaths) && f.skipPaths.every(x => typeof x === "string" && x.trim() && !x.startsWith("/")))) fail(`${name}: playTrain.fastLane.skipPaths must be repo-relative path prefixes`);
      }
    }
    if (policy.overview) {
      const o = policy.overview;
      if (!/^\d{17,20}$/.test(o.channelId ?? "")) fail(`${name}: overview.channelId must be a Discord channel id`);
      if (o.appId !== undefined && !/^\d{6,12}$/.test(o.appId)) fail(`${name}: overview.appId must be a numeric App Store id`);
      if (!(o.appId ?? policy.train?.appId ?? policy.betas?.appId ?? policy.aso?.appId)) fail(`${name}: overview needs an App Store id (overview.appId)`);
      for (const link of o.links ?? []) {
        if (!link?.label || !/^https:\/\/\S+$/.test(link.url ?? "")) fail(`${name}: overview.links need a label and an https url`);
      }
    }
    if (policy.betas) {
      const b = policy.betas;
      if (b.enabled !== undefined && typeof b.enabled !== "boolean") fail(`${name}: betas.enabled must be true or false`);
      if (b.testflight !== undefined && typeof b.testflight !== "boolean") fail(`${name}: betas.testflight must be true or false`);
      if (b.play !== undefined && typeof b.play !== "boolean") fail(`${name}: betas.play must be true or false`);
      if (b.appStore !== undefined && typeof b.appStore !== "boolean") fail(`${name}: betas.appStore must be true or false`);
      if (b.appStore && policy.train?.launch) fail(`${name}: betas.appStore is for an app without train.launch, which already posts App Store versions`);
      if (b.appStore && !(b.appId ?? policy.train?.appId ?? policy.aso?.appId)) fail(`${name}: betas.appStore needs betas.appId`);
      if (b.channelId !== undefined && !/^\d{17,20}$/.test(b.channelId)) fail(`${name}: betas.channelId must be a Discord channel id`);
      if (b.appId !== undefined && !/^\d{6,12}$/.test(b.appId)) fail(`${name}: betas.appId must be a numeric App Store id`);
      if (b.platform !== undefined && b.platform !== "IOS" && b.platform !== "MAC_OS") fail(`${name}: betas.platform must be IOS or MAC_OS`);
      if (b.packageName !== undefined && !/^[a-zA-Z][\w]*(\.[a-zA-Z][\w]*)+$/.test(b.packageName)) fail(`${name}: betas.packageName must be a Play package name like com.example.app`);
      if (b.joinUrl !== undefined && !/^https:\/\/testflight\.apple\.com\/join\/\w+$/.test(b.joinUrl)) fail(`${name}: betas.joinUrl must be a https://testflight.apple.com/join/… link`);
    }
    for (const [where, executor] of [[name, policy.executor], [`${name}: content`, policy.content?.executor]] as const) {
      if (executor !== undefined && executor !== "local" && executor !== "cloudflare") fail(`${where}: executor must be "local" or "cloudflare"`);
    }
    if (policy.checksOn !== undefined && policy.checksOn !== "sandbox" && policy.checksOn !== "mac") fail(`${name}: checksOn must be "sandbox" or "mac"`);
    if (policy.checksOn === "mac" && !policy.macRelay) fail(`${name}: checksOn "mac" needs macRelay: true`);
    if (policy.trainChecks !== undefined) {
      const t = policy.trainChecks;
      if (!Array.isArray(t.paths) || !t.paths.length || !t.paths.every(p => typeof p === "string" && p && !p.startsWith("/"))) fail(`${name}: trainChecks.paths must be repo-relative paths`);
      if (!Array.isArray(t.commands) || !t.commands.length || !t.commands.every(c => typeof c === "string" && c.trim())) fail(`${name}: trainChecks.commands must be a list of commands`);
      if (t.timeoutMinutes !== undefined && !(Number.isInteger(t.timeoutMinutes) && t.timeoutMinutes > 0 && t.timeoutMinutes <= 120)) fail(`${name}: trainChecks.timeoutMinutes must be 1-120`);
    }
    for (const [where, value] of [[`${name}: engine`, policy.engine], [`${name}: reviewer`, policy.reviewer]] as const) {
      engine(where, value);
      if (value === "codex" && !config.builder.codex) fail(`${where}: add a builder.codex block to use the codex engine`);
    }
    for (const e of policy.evidenceRuns ?? []) {
      const files = Object.entries(e.files ?? {});
      const inside = (p: unknown) => typeof p === "string" && p.length > 0 && !path.isAbsolute(p) && !p.split("/").some(part => part === ".." || part === ".git" || part === "");
      if (!e.name?.trim() || !e.when?.trim() || !e.run?.trim()) fail(`${name}: evidenceRuns need name, when and run`);
      if (!files.length || !files.every(([from, to]) => inside(from) && inside(to))) fail(`${name}: evidenceRuns "${e.name}" needs files, paths inside the repository`);
      if (e.platform !== undefined && !policy.devices?.[e.platform]) fail(`${name}: evidenceRuns "${e.name}" runs on ${e.platform}, which the repository's devices don't have`);
      if (e.timeoutMinutes !== undefined && !(e.timeoutMinutes > 0 && e.timeoutMinutes <= 90)) fail(`${name}: evidenceRuns "${e.name}" timeoutMinutes must be 1 to 90`);
    }
    if (policy.devices) {
      const d = policy.devices;
      if (d.android?.memoryMb !== undefined && !(Number.isInteger(d.android.memoryMb) && d.android.memoryMb >= 1024 && d.android.memoryMb <= 8192)) fail(`${name}: devices.android.memoryMb must be 1024 to 8192`);
      if (d.ios && !d.ios.deviceType?.trim()) fail(`${name}: devices.ios.deviceType is required (e.g. "iPhone 17")`);
      if (d.android && !/^[\w.-]+$/.test(d.android.avd ?? "")) fail(`${name}: devices.android.avd must be an AVD name`);
      if (d.ios?.slimExcept !== undefined && !/^[\w-]*(,[\w-]+)*$/.test(d.ios.slimExcept)) fail(`${name}: devices.ios.slimExcept must be comma-separated simslim categories`);
      for (const p of ["ios", "android"] as const) {
        if (d[p]?.checks !== undefined && typeof d[p]!.checks !== "boolean") fail(`${name}: devices.${p}.checks must be true or false`);
        if (d[p]?.install !== undefined && (typeof d[p]!.install !== "string" || !d[p]!.install!.trim())) fail(`${name}: devices.${p}.install must be a non-empty command`);
        const builds = d[p]?.builds;
        if (builds !== undefined) {
          if (!Array.isArray(builds)) fail(`${name}: devices.${p}.builds must be a list`);
          const seen = new Set<string>();
          for (const b of builds) {
            if (!Array.isArray(b?.tests) || !b.tests.length || !b.tests.every(t => typeof t === "string" && /^[\w-]+$/.test(t))) fail(`${name}: devices.${p}.builds needs tests, a list of e2e test names (no folder or .yaml)`);
            if (typeof b.install !== "string" || !b.install.trim()) fail(`${name}: devices.${p}.builds needs install, a non-empty command`);
            for (const t of b.tests) {
              if (seen.has(t)) fail(`${name}: devices.${p}.builds names ${t} twice`);
              seen.add(t);
            }
          }
        }
      }
    }
    if (policy.content) {
      const c = policy.content;
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(c.site ?? "")) fail(`${name}: content.site must be a host name like example.com`);
      if (!/^[\w-]{8,}$/.test(c.openseoProjectId ?? "")) fail(`${name}: content.openseoProjectId must be an OpenSEO project id`);
      if ((c.perDay === undefined) === (c.perWeek === undefined)) fail(`${name}: content needs perDay or perWeek, not both`);
      if (c.perDay !== undefined && !(Number.isInteger(c.perDay) && c.perDay >= 1 && c.perDay <= 12)) fail(`${name}: content.perDay must be 1-12`);
      if (c.perWeek !== undefined && !(Number.isInteger(c.perWeek) && c.perWeek >= 0 && c.perWeek <= 7)) fail(`${name}: content.perWeek must be 0-7`);
      if (c.mix !== undefined && !(Array.isArray(c.mix) && c.mix.length > 0 && c.mix.every(turn => CONTENT_TURNS.includes(turn)))) fail(`${name}: content.mix must list "new" and/or "refresh"`);
      if (c.focus !== undefined && (typeof c.focus !== "string" || !c.focus.trim())) fail(`${name}: content.focus must be a non-empty text`);
      if (!Array.isArray(c.allowedPaths) || c.allowedPaths.length === 0) fail(`${name}: content.allowedPaths must list the site's files`);
      if (c.minReviewConfidence !== undefined && !(c.minReviewConfidence > 0 && c.minReviewConfidence <= 1)) fail(`${name}: content.minReviewConfidence must be in (0, 1]`);
      if (c.autonomy !== undefined && !["off", "pr", "merge"].includes(c.autonomy)) fail(`${name}: unknown content.autonomy "${c.autonomy}"`);
      if ((c.autonomy ?? "merge") === "merge" && !(c.checks?.length)) fail(`${name}: content.checks must build the site before content merges automatically`);
      if (!c.notes?.trim()) fail(`${name}: content.notes must tell the builder how this site's content works`);
      if (c.deploy !== undefined) {
        const d = c.deploy as { workflow?: unknown; environment?: unknown; release?: unknown };
        const named = (v: unknown) => typeof v === "string" && /^[\w./ -]{1,100}$/.test(v);
        const kinds = [named(d.workflow), named(d.environment), d.release === true].filter(Boolean).length;
        if (kinds !== 1 || Object.keys(d).length !== 1) fail(`${name}: content.deploy must be { "workflow": "<file>.yml" }, { "environment": "<name>" } or { "release": true }`);
        if (d.release === true && !policy.release.onMerge.length) fail(`${name}: content.deploy { "release": true } needs release.onMerge commands that deploy the site`);
      }
    }
    if (policy.aso) {
      const a = policy.aso;
      if (!/^\d{6,12}$/.test(a.appId ?? "")) fail(`${name}: aso.appId must be an App Store app id`);
      if (a.researchFrom !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(a.researchFrom) || Number.isNaN(Date.parse(a.researchFrom)))) fail(`${name}: aso.researchFrom must be YYYY-MM-DD`);
      if (a.locale !== undefined && !/^[a-z]{2,3}(-[A-Za-z0-9]{2,4})*$/.test(a.locale)) fail(`${name}: aso.locale must be an App Store Connect locale like en-US`);
      if (a.storefront !== undefined && !/^[a-z]{2}$/.test(a.storefront)) fail(`${name}: aso.storefront must be a two-letter storefront like us`);
      if (a.autonomy !== undefined && !["off", "report", "propose", "apply"].includes(a.autonomy)) fail(`${name}: unknown aso.autonomy "${a.autonomy}"`);
      if (a.platform !== undefined && !["IOS", "MAC_OS"].includes(a.platform)) fail(`${name}: aso.platform must be IOS or MAC_OS`);
      if (!config.aso) fail(`${name}: aso needs the runner-wide aso.cli`);
      if (a.play) {
        if (!/^[a-zA-Z][\w]*(\.[a-zA-Z][\w]*)+$/.test(a.play.packageName ?? "")) fail(`${name}: aso.play.packageName must be a Play package name like com.example.app`);
        if (a.play.language !== undefined && !/^[a-z]{2,3}(-[A-Za-z0-9]{2,4})?$/.test(a.play.language)) fail(`${name}: aso.play.language must be a Play language like en-US`);
        if (a.play.autonomy !== undefined && !["off", "report", "propose", "apply"].includes(a.play.autonomy)) fail(`${name}: unknown aso.play.autonomy "${a.play.autonomy}"`);
        if (a.play.repoListing !== undefined) {
          for (const field of ["title", "shortDescription", "fullDescription"] as const) {
            const file = (a.play.repoListing as Record<string, unknown>)[field];
            if (typeof file !== "string" || !file || file.startsWith("/") || file.split("/").includes("..")) fail(`${name}: aso.play.repoListing.${field} must be a path in the repository`);
          }
        }
      }
    }
    if (policy.pricing) {
      const p = policy.pricing;
      if (p.autonomy !== undefined && !["off", "report", "propose", "apply"].includes(p.autonomy)) fail(`${name}: unknown pricing.autonomy "${p.autonomy}"`);
      if (!config.pricing) fail(`${name}: pricing needs the runner-wide pricing block`);
      if (!(p.appId ?? policy.aso?.appId) && !(p.packageName ?? policy.aso?.play?.packageName)) fail(`${name}: pricing needs an App Store app id or a Play package (pricing.appId / aso.appId, pricing.packageName / aso.play.packageName)`);
      if (p.appId !== undefined && !/^\d{6,12}$/.test(p.appId)) fail(`${name}: pricing.appId must be an App Store app id`);
      if (p.lock !== undefined && !(Array.isArray(p.lock) && p.lock.every(x => typeof x === "string"))) fail(`${name}: pricing.lock must list product ids or names`);
      for (const [id, b] of Object.entries(p.bounds ?? {})) {
        if ((b.min !== undefined && !(b.min > 0)) || (b.max !== undefined && !(b.max > 0)) || (b.min !== undefined && b.max !== undefined && b.min > b.max)) fail(`${name}: pricing.bounds.${id} needs 0 < min <= max`);
      }
    }
    if (!(policy.minReviewConfidence > 0 && policy.minReviewConfidence <= 1)) fail(`${name}: minReviewConfidence must be in (0, 1]`);
    void partial;
  }
  if (config.searchConsole) validateSearchConsole(config, fail);
  if (config.appleAds) validateAppleAds(config, fail);
}

/** Whether `area` isn't switched off for `repo`. For duties that list repositories themselves; policyFor covers the rest. */
export function areaOn(config: Pick<RunnerConfig, "repos">, repo: string, area: SwitchArea): boolean {
  const key = Object.keys(config.repos).find(k => k.toLowerCase() === repo.toLowerCase());
  return !(key && config.repos[key].off?.includes(area));
}

/** The policy with its switched-off areas taken out, or down to measuring where other areas need the numbers. */
function withoutOff(policy: RepoPolicy): RepoPolicy {
  if (!policy.off?.length && !policy.watch?.length) return policy;
  const off = new Set<SwitchArea>(policy.off);
  const out = { ...policy };
  if (off.has("ios")) delete out.train;
  if (off.has("play")) delete out.playTrain;
  if (off.has("site")) delete out.siteAudit;
  if (off.has("growth")) delete out.growth;
  if (off.has("parity")) delete out.parity;
  if (off.has("e2e")) delete out.e2eNightly;
  if (off.has("tests")) delete out.experiments;
  if (off.has("jobs")) delete out.jobReview;
  // The train's launch block stays: it also names the app. The train asks areaOn before it posts.
  if (off.has("discordPosts")) out.betas = { ...out.betas, enabled: false };
  if (off.has("discordOverview")) delete out.overview;
  // Content issues already filed still build under the content policy, so the block stays.
  const still = (area: WatchArea) => off.has(area) || Boolean(policy.watch?.includes(area));
  if (still("seo") && out.content) out.content = { ...out.content, perDay: undefined, perWeek: 0 };
  const measure = <T extends { autonomy?: "off" | "report" | "propose" | "apply" }>(c: T): T => (c.autonomy === "off" ? c : { ...c, autonomy: "report" });
  if (still("aso") && out.aso) out.aso = { ...measure(out.aso), ...(out.aso.play ? { play: measure(out.aso.play) } : {}) };
  if (still("pricing") && out.pricing) out.pricing = measure(out.pricing);
  return out;
}

export function policyFor(config: RunnerConfig, repo: string): RepoPolicy {
  const key = Object.keys(config.repos).find(k => k.toLowerCase() === repo.toLowerCase());
  const own = key ? config.repos[key] : undefined;
  const base = config.defaults;
  return withoutOff({
    ...base,
    ...own,
    autonomy: own?.autonomy ?? (key ? base.autonomy : "off"),
    protectedPaths: [...base.protectedPaths, ...(own?.protectedPaths ?? [])],
    release: {
      onMerge: own?.release?.onMerge ?? base.release.onMerge,
      onShip: own?.release?.onShip ?? base.release.onShip,
      replaySafe: own?.release?.replaySafe ?? base.release.replaySafe ?? false,
    },
  });
}

/**
 * Protected for content jobs whatever the site says: CI, deploy and secret configuration, agent
 * instructions and hooks. Content globs replace the app's (`**\/*premium*` and the like), which match
 * ordinary post slugs.
 */
export const CONTENT_PROTECTED_PATHS = [
  ".github/**", "**/.env*", "**/wrangler.json*", "**/wrangler.toml", "**/vercel.json", "**/netlify.toml", "**/_headers",
  "**/migrations/**", ".claude/**", "**/CLAUDE.md", "**/AGENTS.md", "**/REVIEW.md", ".mcp.json", ".codex/**", ".agents/**", ".pi/**",
  ".gitmodules", "**/.githooks/**", "**/.husky/**", "**/package.json", "**/package-lock.json",
];

/** The review confidence content merges at unless the site sets its own (ContentConfig.minReviewConfidence). */
export const CONTENT_MIN_REVIEW_CONFIDENCE = 0.75;

/** The policy a content-train job builds and merges under (see ContentConfig). */
export function contentPolicy(policy: RepoPolicy): RepoPolicy {
  const content = policy.content;
  if (!content) throw new Error("this repository has no content configuration");
  const autonomy = content.autonomy ?? "merge";
  return {
    ...policy,
    autonomy,
    ownerAutonomy: autonomy,
    checks: content.checks,
    protectedPaths: [...CONTENT_PROTECTED_PATHS, ...(content.protectedPaths ?? [])],
    allowedPaths: content.allowedPaths,
    minReviewConfidence: content.minReviewConfidence ?? CONTENT_MIN_REVIEW_CONFIDENCE,
    requireCi: content.requireCi ?? false,
    // A site that only deploys through the repo's own release (deploy: { release: true }) keeps its onMerge;
    // every other site deploys from its own CI, and content never ships.
    release: content.deploy && "release" in content.deploy
      ? { onMerge: policy.release.onMerge, onShip: [], replaySafe: policy.release.replaySafe } : { onMerge: [], onShip: [] },
    notes: content.notes,
    executor: content.executor ?? "local",
    // Site checks are Linux builds: they stay in the sandbox even where the app's checks need a Mac.
    checksOn: "sandbox",
    // Walkthroughs are verified, and screenshotted, on the app's own simulator or emulator.
    train: undefined,
  };
}

/** Repositories whose site the content train writes for. */
export function contentRepos(config: RunnerConfig): { owner: string; repo: string; content: ContentConfig }[] {
  return Object.keys(config.repos).flatMap(key => {
    const content = policyFor(config, key).content;
    if (!content || (content.autonomy ?? "merge") === "off") return [];
    const [owner, repo] = key.split("/");
    return [{ owner, repo, content }];
  });
}

export function configuredRepos(config: RunnerConfig): { owner: string; repo: string }[] {
  return Object.keys(config.repos)
    .filter(key => policyFor(config, key).autonomy !== "off")
    .map(key => { const [owner, repo] = key.split("/"); return { owner, repo }; });
}

export interface ImapAccount {
  host: string;
  port: number;
  user: string;
  password: string;
  mailbox: string;
  /** Gmail search (X-GM-RAW) a message must match to reach triage; empty reads everything. */
  query: string;
}

/** Personal Gmail is mostly not product feedback: read the Primary tab and mail to the product domain. */
export const DEFAULT_GMAIL_QUERY = "-from:me (category:primary OR to:isolated.tech)";

function imapAccounts(env: NodeJS.ProcessEnv): ImapAccount[] {
  const accounts: ImapAccount[] = [];
  for (const suffix of ["", "_2", "_3", "_4", "_5", "_6", "_7", "_8", "_9"]) {
    const get = (name: string) => env[`ISOBOT_IMAP_${name}${suffix}`]?.trim() || undefined;
    const user = get("USER");
    const password = get("PASSWORD")?.replace(/\s+/g, "");
    if (!user || !password) continue;
    const host = get("HOST") ?? (/@(gmail|googlemail)\.com$/i.test(user) ? "imap.gmail.com" : undefined);
    if (!host) throw new Error(`ISOBOT_IMAP_HOST${suffix} is required for ${user}`);
    accounts.push({
      host, user, password,
      port: Number(get("PORT") ?? 993),
      mailbox: get("MAILBOX") ?? "INBOX",
      query: env[`ISOBOT_IMAP_QUERY${suffix}`] ?? (host === "imap.gmail.com" ? DEFAULT_GMAIL_QUERY : ""),
    });
  }
  return accounts;
}

function discordBot(env: NodeJS.ProcessEnv): Environment["discordBot"] {
  const token = env.ISOBOT_DISCORD_BOT_TOKEN;
  const channelId = env.ISOBOT_DISCORD_CHANNEL_ID;
  if (!token && !channelId) return undefined;
  if (!token || !channelId) throw new Error("set both ISOBOT_DISCORD_BOT_TOKEN and ISOBOT_DISCORD_CHANNEL_ID, or neither");
  if (!/^\d{15,25}$/.test(channelId)) throw new Error("ISOBOT_DISCORD_CHANNEL_ID must be a Discord channel id (digits)");
  return { token, channelId };
}

function relayEnv(env: NodeJS.ProcessEnv): Environment["relay"] {
  const token = env.ISOBOT_RELAY_AGENT_TOKEN?.trim();
  if (!token) return undefined;
  const sandbox = sandboxEnv(env);
  if (!sandbox) throw new Error("ISOBOT_RELAY_AGENT_TOKEN needs ISOBOT_SANDBOX_URL: the relay is part of the sandbox Worker");
  const slots = Number.parseInt(env.ISOBOT_RELAY_SLOTS ?? "1", 10);
  if (!(slots >= 1 && slots <= 8)) throw new Error("ISOBOT_RELAY_SLOTS must be 1-8");
  return { url: `${sandbox.url.replace(/^https:/, "wss:")}/relay/agent`, token, slots };
}

function sandboxEnv(env: NodeJS.ProcessEnv): Environment["sandbox"] {
  const url = env.ISOBOT_SANDBOX_URL?.trim();
  const token = env.ISOBOT_SANDBOX_TOKEN?.trim();
  if (!url && !token) return undefined;
  if (!url || !token) throw new Error("set both ISOBOT_SANDBOX_URL and ISOBOT_SANDBOX_TOKEN, or neither");
  if (!/^https:\/\//.test(url)) throw new Error("ISOBOT_SANDBOX_URL must use HTTPS");
  return { url: url.replace(/\/$/, ""), token };
}

/**
 * Apps the ASO train follows: each repo's App Store app, then its Play app. A Play app's `aso` is its own:
 * the package name as `appId` and the listing language as `locale`.
 */
export type AsoApp = { owner: string; repo: string; aso: AsoAppConfig; store: "appstore" | "play"; repoListing?: AsoPlayConfig["repoListing"] };

export function asoApps(config: RunnerConfig): AsoApp[] {
  if (!config.aso) return [];
  return Object.keys(config.repos).flatMap(key => {
    const aso = policyFor(config, key).aso;
    if (!aso) return [];
    const [owner, repo] = key.split("/");
    const out: AsoApp[] = [];
    if ((aso.autonomy ?? "propose") !== "off") out.push({ owner, repo, aso, store: "appstore" });
    const play = aso.play;
    const autonomy = play?.autonomy ?? aso.autonomy ?? "propose";
    if (play && autonomy !== "off") {
      out.push({ owner, repo, store: "play", aso: { appId: play.packageName, locale: play.language ?? "en-US", storefront: "us", notes: play.notes ?? aso.notes, autonomy, mustKeep: [...(aso.mustKeep ?? []), ...(play.mustKeep ?? [])] }, repoListing: play.repoListing });
    }
    return out;
  });
}

/** Which engine builds and which reviews `repo`'s jobs: the repository's own choice, else builder.engine/reviewer. */
export function engineChoice(config: RunnerConfig, repo: string): EngineChoice {
  const policy = policyFor(config, repo);
  const build = policy.engine ?? config.builder.engine ?? config.builder.kind ?? "claude";
  return { build, review: policy.reviewer ?? config.builder.reviewer ?? build };
}

/** Repos with app or content builds on Cloudflare (`executor: "cloudflare"`). */
export function cloudRepos(config: RunnerConfig): string[] {
  return Object.keys(config.repos).filter(repo => {
    const policy = policyFor(config, repo);
    return policy.executor === "cloudflare" || policy.content?.executor === "cloudflare";
  });
}

/**
 * A GitHub App (ISOBOT_GITHUB_APP_DIR: a folder with app.json and private-key.pem) acting for ISOBOT_OWNER_LOGIN,
 * with its own rate limit; else the owner's own token (ISOBOT_GITHUB_TOKEN), as before.
 */
export function githubAuthFrom(env: NodeJS.ProcessEnv): GitHubAuth {
  const appDir = env.ISOBOT_GITHUB_APP_DIR?.trim();
  if (appDir) {
    const owner = env.ISOBOT_OWNER_LOGIN?.trim();
    if (!owner) throw new Error("ISOBOT_GITHUB_APP_DIR needs ISOBOT_OWNER_LOGIN: the GitHub account whose approvals isobot follows");
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner)) throw new Error(`ISOBOT_OWNER_LOGIN "${owner}" isn't a GitHub login`);
    return loadGitHubApp(appDir, owner);
  }
  const token = env.ISOBOT_GITHUB_TOKEN ?? env.GITHUB_TOKEN;
  if (!token) throw new Error("ISOBOT_GITHUB_TOKEN (or GITHUB_TOKEN) is required, or ISOBOT_GITHUB_APP_DIR with ISOBOT_OWNER_LOGIN");
  return tokenAuth(token);
}

export function loadEnvironment(env: NodeJS.ProcessEnv = process.env): Environment {
  const githubAuth = githubAuthFrom(env);
  const piUrl = env.ISOBOT_PI_URL;
  if (piUrl && !/^https:\/\//.test(piUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(`${piUrl}/`)) {
    throw new Error("ISOBOT_PI_URL must use HTTPS");
  }
  const heartbeatUrl = env.ISOBOT_HEARTBEAT_URL?.trim() || undefined;
  if (heartbeatUrl && !/^https:\/\//.test(heartbeatUrl)) throw new Error("ISOBOT_HEARTBEAT_URL must use HTTPS");
  // The lease lives in the watchdog, at the heartbeat's address.
  const role = runnerRole(env.ISOBOT_RUNNER_ROLE);
  if ((role === "auto" || role === "control") && !/\/ping\/[^/]+\/?$/.test(heartbeatUrl ?? "")) {
    throw new Error(`ISOBOT_RUNNER_ROLE=${role} needs ISOBOT_HEARTBEAT_URL (…/ping/<token>): the leader lease lives in the watchdog`);
  }
  const buildsSetting = env.ISOBOT_BUILDS?.trim().toLowerCase();
  if (buildsSetting && !/^(on|off|1|0|true|false|yes|no|parity|auto)$/.test(buildsSetting)) throw new Error(`ISOBOT_BUILDS must be "on", "off", "parity" or "auto", not "${env.ISOBOT_BUILDS}"`);
  if (buildsSetting === "auto" && role !== "auto") throw new Error("ISOBOT_BUILDS=auto is for a Mac in the auto role");
  const builds: Environment["builds"] = buildsSetting === "parity" || buildsSetting === "auto" ? buildsSetting : (buildsSetting ? /^(on|1|true|yes)$/.test(buildsSetting) : role !== "control") ? "on" : "off";
  const imap = imapAccounts(env);
  const home = env.ISOBOT_HOME ?? path.join(homedir(), "Library", "Application Support", "isobot");
  return {
    home,
    githubAuth,
    openrouterKey: env.OPENROUTER_API_KEY?.trim() || undefined,
    piUrl: piUrl?.replace(/\/$/, ""),
    piToken: env.ISOBOT_PI_TOKEN,
    discordWebhookUrl: env.ISOBOT_DISCORD_WEBHOOK_URL,
    discordBot: discordBot(env),
    chatChannelId: env.ISOBOT_CHAT_CHANNEL_ID?.trim() || discordBot(env)?.channelId,
    jobUrl: env.ISOBOT_JOB_URL,
    imap,
    claudeBin: env.ISOBOT_CLAUDE_BIN ?? "claude",
    codexBin: env.ISOBOT_CODEX_BIN ?? "codex",
    codexHome: env.ISOBOT_CODEX_HOME?.trim() || path.join(home, "codex"),
    heartbeatUrl,
    runnerId: (env.ISOBOT_RUNNER_ID?.trim() || hostname().split(".")[0] || "runner").replace(/[^\w.-]+/g, "-"),
    role,
    builds,
    standby: role === "control" && env.ISOBOT_STANDBY === "1",
    leaderPreferred: /^(1|true|yes)$/i.test(env.ISOBOT_LEADER_PREFERRED?.trim() ?? ""),
    limits: {
      maxConcurrentJobs: envLimit(env, "ISOBOT_MAX_CONCURRENT_JOBS", 1, 8),
      ios: envLimit(env, "ISOBOT_DEVICES_IOS", 0, 8),
      android: envLimit(env, "ISOBOT_DEVICES_ANDROID", 0, 8),
    },
    pauseOnBattery: /^(1|true|yes)$/i.test(env.ISOBOT_PAUSE_ON_BATTERY?.trim() ?? ""),
    sandbox: sandboxEnv(env),
    relay: relayEnv(env),
    board: boardEnv(env),
    gscOwner: env.ISOBOT_GSC_OWNER?.trim() || undefined,
    appleAds: appleAdsEnv(env),
  };
}

/** Apple Ads API credentials: the three ids Apple shows, the ad account id when there are several, and the private key's path (default ~/.config/isobot/apple-ads.pem). */
function appleAdsEnv(env: NodeJS.ProcessEnv): Environment["appleAds"] {
  const get = (name: string) => env[`ISOBOT_APPLE_ADS_${name}`]?.trim() || "";
  const clientId = get("CLIENT_ID");
  if (!clientId) return undefined;
  const teamId = get("TEAM_ID"), keyId = get("KEY_ID"), adAccountId = get("AD_ACCOUNT_ID") || undefined;
  if (!teamId || !keyId) throw new Error("ISOBOT_APPLE_ADS_CLIENT_ID needs ISOBOT_APPLE_ADS_TEAM_ID and ISOBOT_APPLE_ADS_KEY_ID");
  if (adAccountId && !/^\d+$/.test(adAccountId)) throw new Error("ISOBOT_APPLE_ADS_AD_ACCOUNT_ID must be the ad account's numeric id");
  const keyPath = (get("KEY") || "~/.config/isobot/apple-ads.pem").replace(/^~(?=\/)/, homedir());
  return { clientId, teamId, keyId, adAccountId, keyPath };
}

function envLimit(env: NodeJS.ProcessEnv, name: string, min: number, max: number): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  return value;
}

/** This Mac's limits from runner.env (Environment.limits) over the shared config's, so each Mac sizes its own share. */
export function applyRunnerLimits(config: RunnerConfig, env: Pick<Environment, "limits">): RunnerConfig {
  const { maxConcurrentJobs, ios, android } = env.limits;
  if (maxConcurrentJobs !== undefined) config.maxConcurrentJobs = maxConcurrentJobs;
  if (ios !== undefined || android !== undefined) {
    config.deviceBudget = { ...config.deviceBudget, ...(ios !== undefined ? { ios } : {}), ...(android !== undefined ? { android } : {}) };
  }
  return config;
}

function boardEnv(env: NodeJS.ProcessEnv): Environment["board"] {
  const url = env.ISOBOT_BOARD_URL?.trim().replace(/\/$/, "");
  const token = env.ISOBOT_BOARD_TOKEN?.trim();
  if (!url && !token) return undefined;
  if (!url || !token) throw new Error("ISOBOT_BOARD_URL and ISOBOT_BOARD_TOKEN go together");
  if (!/^https:\/\//.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(url)) throw new Error("ISOBOT_BOARD_URL must use HTTPS");
  return { url, token };
}

/** Where the board's Vox view reads the notebook (vox.notebook, default ~/dev/vox-notebook). */
export function voxNotebookDir(config: RunnerConfig): string {
  const dir = config.vox?.notebook ?? "~/dev/vox-notebook";
  return dir === "~" ? homedir() : dir.startsWith("~/") ? path.join(homedir(), dir.slice(2)) : path.resolve(dir);
}
