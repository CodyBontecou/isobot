import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { changelogDate, planChangelog } from "./changelog.js";
import { areaOn, policyFor, configuredRepos, type ProvenanceValue, type RunnerConfig, type TrainConfig } from "./config.js";
import { gateDecision, gateRecords, type GateRunner } from "./gate.js";
import { CRASH_MARKER } from "./crashes.js";
import { isOwnLogin, type GitHubApi } from "./github.js";
import { activeHold } from "./outcomes.js";
import { ownerSkipsPhased, StepError, submitWithPhasedRelease, type Asc } from "./phasedRelease.js";
import { strayPaths } from "./policy.js";
import { recordDone, recordFailed } from "./discordRecords.js";
import { overviewMessage, type OtherApp } from "./overview.js";
import { cleanNotes, fallbackNotes, launchMessage, launchCaptures, mediaRefs, summaryText, type ReleaseNotes, type ReleaseNotesInput } from "./launch.js";
import { captionFor, DISCORD_MAX_BYTES } from "./media.js";
import type { Notifier, UploadFile } from "./notify.js";
import { recordRelease } from "./reporters.js";
import { Store, type Job } from "./store.js";

/**
 * The release train: once a day (per repo), merged isobot work ships to the App Store.
 *
 *   1. merged isobot jobs are waiting, the last train left `everyHours` ago, and nothing is in App Review
 *   2. a "ship" issue announces the version and its changes; `holdMinutes` later, unless it has the stop
 *      label or was closed, the runner archives and uploads with `asc publish appstore`, which creates the version
 *      and attaches the build; then it turns on a 7-day phased release, reads it back, and only then submits the
 *      version for App Review (phasedRelease.ts). An urgent train skips the phased release only when the owner put
 *      the hotfix label on its ship issue.
 *   3. the commit gets a `v<version>` tag, the jobs become shipped, and their issues hear about it
 *   4. with `launch` set, once the App Store has the version on sale, the app's public Discord channel
 *      gets a launch post: the user-facing notes and a capture from each change (launch.ts)
 *
 * The notes (and What's New) are written by the model at step 2, so the owner sees them during the hold.
 *
 * With `testflight` set, step 2 runs `asc publish testflight` instead: the build goes to that external
 * group and to Beta App Review, never to App Review. The version is still the App Store's with the
 * patch bumped (so builds pile up under it until a real release), the tag is
 * `testflight/<version>-<build>`, a build waiting on Beta App Review holds the next train, and the
 * launch post goes out once external testers can install it.
 *
 * Each TestFlight build is kept in the `betas` cursor until the weekly production release (production.ts)
 * takes it to the App Store.
 *
 * A repo's first train waits for the owner to add the ready label to the ship issue; later ones don't.
 *
 * With `changelog` set, the ship writes the version's entry into the app's bundled What's New file before `prepare`
 * (unless the owner wrote one; a later build of the same version adds to the train's own entry), and after the upload
 * opens or updates a PR with it, which the train merges once its checks pass (landChangelogPulls).
 * Fast lane (`fastLane`): when the waiting work includes an urgent fix (its issue has the hotfix label), the train
 * doesn't wait out `everyHours`, holds only `fastLane.holdMinutes`, and records the build as a hotfix so the
 * production release (production.ts) takes it to App Review without the beta soak.
 */

/** App Store version states in which a new version must not be submitted. */
const BUSY_STATES = new Set([
  "PREPARE_FOR_SUBMISSION", "READY_FOR_REVIEW", "WAITING_FOR_REVIEW", "IN_REVIEW", "PENDING_DEVELOPER_RELEASE",
  "PENDING_APPLE_RELEASE", "PROCESSING_FOR_DISTRIBUTION", "REJECTED", "METADATA_REJECTED", "DEVELOPER_REJECTED", "INVALID_BINARY",
]);

export interface AppStatus {
  /** The latest App Store version string, if any. */
  version: string | null;
  /** Its App Store state (READY_FOR_DISTRIBUTION, IN_REVIEW, …). */
  state: string | null;
  /**
   * The marketing version of the newest uploaded build, which may be a beta ahead of the App Store. Asked with
   * `skip`, the newest build whose version `skip` doesn't match (a reserved line's builds are passed over).
   */
  latestBuild?: string | null;
}

export interface TrainRepo {
  sync(defaultBranch: string): Promise<string>;
  checkoutAt(sha: string, name: string): Promise<string>;
  removeWorkspace(name: string): Promise<void>;
  pushTag(sha: string, tag: string): Promise<void>;
  /** The files that differ between two commits (git.ts Repo.changedFiles), for the release gate's paths. */
  changedFiles?(from: string, to: string): Promise<string[]>;
  /** Commits one file's new text on `baseSha` and pushes it to `branch` (git.ts Repo.commitFile). */
  commitFile?(baseSha: string, branch: string, file: string, text: string, message: string): Promise<string>;
}

/** Where a ship's in-app changelog entry goes to the default branch: one PR per version. */
export function changelogBranch(version: string): string {
  return `isobot/changelog-${version}`;
}

/** A changelog PR the train opened and merges itself once its checks pass (landChangelogPulls). */
interface ChangelogPull {
  number: number;
  version: string;
  /** The commit the train pushed; any other head means someone else pushed. */
  sha: string;
  openedAt: string;
}
/** How often open changelog PRs are looked at (a few GitHub calls each). */
const CHANGELOG_CHECK_MS = 2 * 60_000;
const CHANGELOG_CI_GRACE_MS = 5 * 60_000;
const CHANGELOG_CI_WAIT_MS = 90 * 60_000;

/** TestFlight external build states in which Apple is still deciding: the next build waits. */
const BETA_BUSY_STATES = new Set(["PROCESSING", "IN_EXPORT_COMPLIANCE_REVIEW", "WAITING_FOR_BETA_REVIEW", "IN_BETA_REVIEW"]);
/** External testers can install the build. */
export const BETA_LIVE_STATES = new Set(["BETA_APPROVED", "IN_BETA_TESTING"]);
/** The build will never reach external testers. */
export const BETA_DEAD_STATES = new Set(["BETA_REJECTED", "EXPIRED", "PROCESSING_EXCEPTION"]);

export interface TrainDeps {
  config: RunnerConfig;
  store: Store;
  github: GitHubApi;
  notifier: Notifier;
  repo(owner: string, repo: string): TrainRepo;
  /** Runs a shell command unsandboxed (it signs and uploads), returning its outcome. */
  run(cwd: string, command: string, timeoutMs: number, env?: Record<string, string>): Promise<{ ok: boolean; output: string }>;
  /** Runs `train.gate` (gate.ts); without it a train with a gate fails at the gate. */
  gate?: GateRunner;
  /**
   * Runs `asc` (it changes App Store Connect). A train that ships to the App Store itself (no `testflight`) needs it:
   * the version is submitted only after its phased release is confirmed, and without `asc` it isn't submitted at all.
   */
  asc?: Asc;
  /** `skip`: marketing versions to pass over for `latestBuild` (the train's `reservedVersions`). */
  appStatus(appId: string, platform: string, skip?: (version: string) => boolean): Promise<AppStatus>;
  /** A TestFlight build's external state (WAITING_FOR_BETA_REVIEW, IN_BETA_TESTING, …), or null if it can't be found. */
  betaState?(appId: string, platform: string, buildNumber: string): Promise<string | null>;
  now?: () => Date;
  /** True once the runner is stopping: a ship killed by shutdown stays pending and starts over next time. */
  stopping?: () => boolean;
  /**
   * This runner's name. With several runners sharing the lead (leader.ts), a ship records who runs it, and
   * another runner that takes the lead doesn't start the same release over while that record is fresh.
   */
  runnerId?: string;
  /** Writes user-facing release notes; without it (or when it fails) they come from the job titles. */
  notes?(input: ReleaseNotesInput): Promise<ReleaseNotes>;
  /** A merged PR's description: context for the notes, and where its captures are linked. */
  pullBody?(owner: string, repo: string, number: number): Promise<string>;
  /** A PR's author's login: the train merges its own changelog PRs only (landChangelogPulls). */
  pullAuthor?(owner: string, repo: string, number: number): Promise<string>;
  /** The paths a PR changes, as GitHub lists them. */
  pullFiles?(owner: string, repo: string, number: number): Promise<string[]>;
  /** A file at a commit, for the captures on the isobot/media branch. */
  fileAt?(owner: string, repo: string, ref: string, file: string): Promise<Buffer>;
}

interface Pending {
  issue: number;
  sha: string;
  version: string;
  jobs: string[];
  announcedAt: string;
  /** Absent on a train announced before notes existed. */
  notes?: ReleaseNotes;
  /** When the issue was last brought up to date with the default branch (refreshPending). */
  refreshedAt?: string;
  /** Old cursors only: first trains used to wait for approval and remind the owner. */
  remindedAt?: string;
  /** Issue numbers of the urgent fixes it carries: the train takes the fast lane. */
  hotfix?: number[];
}

/** A submitted version waiting to go live, so its launch post can go out. */
interface Launch {
  version: string;
  /** Set for a TestFlight build: the post waits for it to reach external testers. */
  build?: string;
  notes: ReleaseNotes;
  jobs: { number: number; prNumber: number | null }[];
  failures?: number;
}

/** How often a submitted version's App Store state is checked for its launch post. */
const LAUNCH_CHECK_MS = 15 * 60_000;
const LAUNCH_MAX_FAILURES = 5;
/** Discord's limit for a whole message's attachments (non-boosted). */
const LAUNCH_MAX_BYTES = 24 * 1024 * 1024;

const SHIPPABLE = ["merged", "released"] as const;
/** How often a repo's merged PRs are read for work another runner merged (importForeign). */
const FOREIGN_EVERY_MS = 30 * 60_000;
/** How far back to look for them when no train has shipped yet. */
const FOREIGN_FIRST_LOOK_MS = 14 * 24 * 60 * 60_000;

/**
 * How often a waiting train is brought up to date: a ship issue that waits (a first train's approval, a version
 * in review) would otherwise ship the commit and changes it was announced with, however old (vox.md#168 waited
 * six days on a week-old commit while fifteen merges queued behind it).
 */
const REFRESH_EVERY_MS = 60 * 60_000;
/**
 * With a fast lane, how often waiting work is checked for urgent fixes between trains (it reads each job's issue),
 * and how often a waiting train is brought up to date while it carries none.
 */
const FAST_CHECK_MS = 5 * 60_000;
const FAST_HOLD_MINUTES = 10;
/** How often the owner hears that a first train still waits for `isobot:ready`. */

/** What a repo's last successful train shipped: its commit, and when it was announced (its commit is main then). */
interface Shipped { sha: string; announcedAt: string }
/** How long a ship's record of who runs it holds off other runners (archive, upload and submit take far less). */
const SHIP_CLAIM_MS = 6 * 60 * 60_000;

/** A TestFlight build the train uploaded, kept until a weekly production release includes it (production.ts). */
export interface BetaBuild {
  version: string;
  build: string;
  /** When it was submitted to Beta App Review. */
  at: string;
  jobs: { id: string; number: number; title: string; prNumber: number | null }[];
  /** Issue numbers of urgent fixes in this build: production.ts sends it to App Review without the beta soak. */
  hotfix?: number[];
  /** The commit it was built from (builds recorded before this was added have none). */
  sha?: string;
  /** With `train.gate`: the commit whose gate pass covers this build. Unset: the gate never covered it (production.ts runs it). */
  gate?: string;
}

/** Store key for a repo's train cursors; production.ts shares them. */
export function trainKey(owner: string, repo: string, what: string): string {
  return `train:${owner}/${repo}:${what}`.toLowerCase();
}

/** Launch cursors: a TestFlight build's, and an App Store version's from the weekly production release. */
const LAUNCH_KEYS = ["launch", "launch-appstore"] as const;
const MAX_BETA_HISTORY = 60;

export function nextVersion(current: string | null): string {
  const parts = (current ?? "1.0").split(".").map(n => Number.parseInt(n, 10) || 0);
  while (parts.length < 3) parts.push(0);
  parts[2] += 1;
  return parts.slice(0, 3).join(".");
}

/** A build number that only grows and fits CFBundleVersion: YYYYMMDDHHMM in UTC. */
/**
 * The version a train ships. The App Store's with the patch bumped; on TestFlight, a beta version
 * already ahead of the App Store (an open 4.0.0 while 3.5.0 is live) is kept, so testers never get an older version.
 */
export function trainVersion(train: Pick<TrainConfig, "testflight" | "reservedVersions">, status: AppStatus): string {
  const reserved = reservedVersion(train.reservedVersions);
  const next = nextVersion(status.version && !reserved(status.version) ? status.version : null);
  // A reserved line (another process's beta, e.g. Health.md's family beta 4.90.x) is never kept as the train's own.
  if (!train.testflight || !status.latestBuild || reserved(status.latestBuild)) return next;
  return compareVersions(status.latestBuild, next) > 0 ? status.latestBuild : next;
}

/**
 * The marketing version of the newest build in `asc builds list --include preReleaseVersion --sort -uploadedDate` JSON
 * that `skip` passes, or null when every build is skipped.
 */
export function newestBuildVersion(json: string, skip: (version: string) => boolean): string | null {
  const doc = JSON.parse(json) as {
    data?: { attributes?: { uploadedDate?: string }; relationships?: { preReleaseVersion?: { data?: { id?: string } | null } } }[];
    included?: { type?: string; id?: string; attributes?: { version?: string } }[];
  };
  const versions = new Map((doc.included ?? []).filter(i => i.type === "preReleaseVersions" && i.id).map(i => [i.id!, i.attributes?.version ?? null]));
  const builds = [...(doc.data ?? [])].sort((a, b) => Date.parse(b.attributes?.uploadedDate ?? "") - Date.parse(a.attributes?.uploadedDate ?? ""));
  for (const build of builds) {
    const id = build.relationships?.preReleaseVersion?.data?.id;
    const version = id ? versions.get(id) : null;
    if (version && !skip(version)) return version;
  }
  return null;
}

/**
 * Whether a marketing version is on a line another release process owns (`reservedVersions` of a train): the trains
 * never base their next version on it and never adopt a build that carries it. Without patterns nothing is reserved.
 */
export function reservedVersion(patterns: string[] | undefined): (version: string) => boolean {
  const res = (patterns ?? []).map(p => new RegExp(p));
  return version => res.some(re => re.test(version));
}

export function timestampBuildNumber(at: Date): string {
  return at.toISOString().replace(/[-:T]/g, "").slice(0, 12);
}

export function isBusy(status: AppStatus): boolean {
  return status.state !== null && BUSY_STATES.has(status.state);
}

export function whatsNew(jobs: Pick<Job, "title">[]): string {
  return fallbackNotes(jobs).whatsNew;
}

/** -1, 0 or 1, comparing dotted version strings numerically. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(n => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map(n => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

const shq = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** An Expo app's folder (repo-relative, "." for the root). */
export function expoDir(train: Pick<TrainConfig, "expo">): string {
  return path.posix.normalize(train.expo?.dir ?? ".");
}

/** What `asc publish` archives: the train's project or workspace, or for an Expo app the workspace prebuild makes. */
export function archiveTarget(train: Pick<TrainConfig, "project" | "workspace" | "expo" | "scheme">): string {
  if (train.workspace) return `--workspace ${shq(train.workspace)}`;
  if (train.project) return `--project ${shq(train.project)}`;
  return `--workspace ${shq(path.posix.join(expoDir(train), "ios", `${train.scheme}.xcworkspace`))}`;
}

/** One named, timed step of a ship: where it runs (repo-relative), what it runs and for how long at most. */
export interface ShipStep {
  name: string;
  dir: string;
  command: string;
  timeoutMs: number;
  /** The release gate (`train.gate`): run through gate.ts, only when needed. */
  gate?: boolean;
}

const STEP_TIMEOUT_MS = 60 * 60_000;
const UPLOAD_TIMEOUT_MS = 3 * 60 * 60_000;

/** Shell that computes a provenance value in the checkout (any folder of it): the shipped commit, its tree, the lockfile's SHA-256. */
function provenanceValue(value: ProvenanceValue, lockfile: string): string {
  if (value === "commit") return `"$ISOBOT_COMMIT"`;
  if (value === "tree") return `"$(git rev-parse 'HEAD^{tree}')"`;
  return `"$(shasum -a 256 "$(git rev-parse --show-toplevel)"/${shq(lockfile)} | cut -d' ' -f1)"`;
}

/**
 * The steps a ship runs in the checkout before the archive. Each is timed on its own (train_step events and the ship
 * issue), so a slow train says where its time went.
 *
 * Without `expo` that's `prepare`, one step per command. With `expo` (a React Native app whose native projects
 * `expo prebuild` makes): install the JavaScript dependencies at the repo root, `prepare`, `expo prebuild --platform
 * ios` in the app's folder (skipped with `prebuild: false`, where ios/ is committed; with `provenance`, given the
 * shipped commit, tree and lockfile hash for the app's config plugin), the release's version and build number into the
 * generated Info.plist (prebuild writes app.json's literally, so the archive's MARKETING_VERSION and
 * CURRENT_PROJECT_VERSION flags don't reach it), then `pod install`.
 *
 * Every step gets ISOBOT_VERSION, ISOBOT_BUILD_NUMBER and ISOBOT_COMMIT in its environment.
 */
export function shipSteps(train: TrainConfig): ShipStep[] {
  const prepare = (train.prepare ?? []).map((command, i, all) =>
    ({ name: all.length === 1 ? "prepare" : `prepare ${i + 1}`, dir: ".", command, timeoutMs: STEP_TIMEOUT_MS }));
  const expo = train.expo;
  if (!expo) return prepare;
  const dir = expoDir(train);
  const plist = expo.infoPlist ?? path.posix.join(dir, "ios", train.scheme, "Info.plist");
  // Expo's CLI and CocoaPods both fail without a UTF-8 locale, which a LaunchAgent doesn't have.
  const utf8 = "LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8";
  const p = expo.provenance;
  const provenance = p ? (Object.entries(p.env) as [ProvenanceValue, string][])
    .map(([value, name]) => `${name}=${provenanceValue(value, p.lockfile ?? "package-lock.json")} `).join("") : "";
  return [
    { name: "install", dir: ".", command: expo.install ?? "npm ci", timeoutMs: STEP_TIMEOUT_MS },
    ...prepare,
    ...(expo.prebuild === false ? [] : [{ name: "prebuild", dir, command: `${utf8} ${provenance}npx expo prebuild --platform ios --no-install`, timeoutMs: STEP_TIMEOUT_MS }]),
    { name: "version", dir: ".", timeoutMs: 60_000,
      command: `plutil -replace CFBundleShortVersionString -string "$ISOBOT_VERSION" ${shq(plist)} && plutil -replace CFBundleVersion -string "$ISOBOT_BUILD_NUMBER" ${shq(plist)}` },
    { name: "pods", dir: path.posix.join(dir, "ios"), command: `${utf8} pod install`, timeoutMs: STEP_TIMEOUT_MS },
  ];
}

/**
 * Checks the archived app before it goes anywhere: its version and build number are the release's and, with
 * `expo.provenance`, its Info.plist carries the shipped commit, tree and lockfile hash, and the checkout is that commit.
 */
export function verifyArchiveCommand(train: TrainConfig, archive: string): string {
  const p = train.expo?.provenance;
  const lines = [
    `app="$(ls -d ${shq(archive)}/Products/Applications/*.app 2>/dev/null | head -n 1)"`,
    `[ -n "$app" ] || { echo "verify archive: no .app in ${archive.replaceAll('"', "")}"; exit 1; }`,
    `v() { plutil -extract "$1" raw -o - "$app/Info.plist" 2>/dev/null; }`,
    `same() { [ "$1" = "$2" ] || { echo "verify archive: $3 is '$1', expected '$2'"; exit 1; }; }`,
    `same "$(v CFBundleShortVersionString)" "$ISOBOT_VERSION" CFBundleShortVersionString`,
    `same "$(v CFBundleVersion)" "$ISOBOT_BUILD_NUMBER" CFBundleVersion`,
  ];
  if (p) {
    lines.push(`same "$(git rev-parse HEAD)" "$ISOBOT_COMMIT" "the checkout's commit"`);
    for (const [value, key] of Object.entries(p.plist) as [ProvenanceValue, string][]) {
      lines.push(`same "$(v ${shq(key)})" ${provenanceValue(value, p.lockfile ?? "package-lock.json")} ${shq(key)}`);
    }
  }
  lines.push(`echo "verify archive: ok ($app)"`);
  return lines.join("\n");
}

/**
 * The steps from the archive to the upload, with the gate (when the train has one) where it goes.
 *
 * Without `expo`: the gate, then `asc publish` archives and uploads in one step. With `expo`, the archive is its own
 * step (`asc xcode archive` into `scratch`, outside the checkout), so the archived app is checked (verifyArchiveCommand)
 * and the gate can test it (ISOBOT_ARCHIVE_APP) before `asc xcode export` makes the IPA and `asc publish` uploads it.
 */
export function archiveSteps(train: TrainConfig, scratch: string, version: string, buildNumber: string, upload: (ipa?: string) => string): ShipStep[] {
  const gate: ShipStep[] = train.gate ? [{ name: "gate", dir: ".", command: train.gate.command, timeoutMs: (train.gate.timeoutMinutes ?? 60) * 60_000, gate: true }] : [];
  if (!train.expo) return [...gate, { name: "archive and upload", dir: ".", command: upload(), timeoutMs: UPLOAD_TIMEOUT_MS }];
  const archive = path.join(scratch, `${train.scheme}.xcarchive`);
  const ipa = path.join(scratch, `${train.scheme}.ipa`);
  return [
    { name: "archive", dir: ".", timeoutMs: UPLOAD_TIMEOUT_MS, command: [
      "asc xcode archive", archiveTarget(train), `--scheme ${shq(train.scheme)}`, "--configuration Release", `--archive-path ${shq(archive)}`, "--overwrite",
      `--xcodebuild-flag ${shq(`MARKETING_VERSION=${version}`)}`, `--xcodebuild-flag ${shq(`CURRENT_PROJECT_VERSION=${buildNumber}`)}`, "--output json",
    ].join(" ") },
    { name: "verify archive", dir: ".", timeoutMs: 60_000, command: verifyArchiveCommand(train, archive) },
    ...gate,
    { name: "export", dir: ".", timeoutMs: STEP_TIMEOUT_MS, command: `asc xcode export --archive-path ${shq(archive)} --ipa-path ${shq(ipa)} --overwrite --output json` },
    { name: "upload", dir: ".", timeoutMs: UPLOAD_TIMEOUT_MS, command: upload(ipa) },
  ];
}

/** "1m 05s" */
export function stepDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

/** What `asc publish` uploads: an IPA the ship already built, or the project it archives itself with the release's version. */
function publishSource(train: TrainConfig, version: string, buildNumber: string, ipa?: string): { target: string; flags: string } {
  if (ipa) return { target: `--ipa ${shq(ipa)}`, flags: "" };
  return {
    target: `${archiveTarget(train)} --scheme ${shq(train.scheme)}`,
    flags: `--archive-xcodebuild-flag ${shq(`MARKETING_VERSION=${version}`)} --archive-xcodebuild-flag ${shq(`CURRENT_PROJECT_VERSION=${buildNumber}`)}`,
  };
}

export function publishCommand(train: TrainConfig, version: string, buildNumber: string, metadataDir: string, ipa?: string): string {
  const { target, flags } = publishSource(train, version, buildNumber, ipa);
  return [
    "asc publish appstore", `--app ${shq(train.appId)}`, target, `--platform ${train.platform ?? "IOS"}`,
    `--version ${shq(version)}`, `--metadata-dir ${shq(metadataDir)}`, flags,
    // No --submit: the version is submitted after its phased release is confirmed (submitWithPhasedRelease).
    "--wait --timeout 90m --output json",
  ].filter(Boolean).join(" ");
}

export function testflightCommand(train: TrainConfig, version: string, buildNumber: string, testNotes: string, uploadOnly = false, ipa?: string): string {
  const { target, flags } = publishSource(train, version, buildNumber, ipa);
  if (uploadOnly) {
    // The fast lane: processed and ready for App Review, never sent to Beta App Review (which would hold it).
    return [
      "asc publish testflight", `--app ${shq(train.appId)}`, target, `--platform ${train.platform ?? "IOS"}`,
      `--version ${shq(version)}`, flags,
      "--upload-only --wait --timeout 90m --output json",
    ].filter(Boolean).join(" ");
  }
  return [
    "asc publish testflight", `--app ${shq(train.appId)}`, target, `--platform ${train.platform ?? "IOS"}`,
    `--version ${shq(version)}`, `--group ${shq(train.testflight!.group)}`, `--test-notes ${shq(testNotes.slice(0, 3900))}`, "--locale en-US", flags,
    "--wait --timeout 90m --submit --confirm --output json",
  ].filter(Boolean).join(" ");
}

/** A fast-lane TestFlight build with a production release: uploaded for App Review only, without external testers. */
export function uploadOnly(train: TrainConfig, pending: { hotfix?: number[] }): boolean {
  return Boolean(pending.hotfix?.length && train.fastLane && train.testflight && train.production);
}

export class ReleaseTrain {
  private running = new Set<string>();
  private lastBusyNote = new Map<string, number>();
  private lastLaunchCheck = new Map<string, number>();
  private lastForeign = new Map<string, number>();
  private lastChangelogCheck = new Map<string, number>();
  private lastFastCheck = new Map<string, number>();

  constructor(private deps: TrainDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** Whether a ship is under way (a leader hands over only when none is). */
  shipping(): boolean {
    return this.running.size > 0;
  }

  /** One pass over every repo with a train. Ships run in the background; the returned promises are for tests. */
  async tick(): Promise<Promise<void>[]> {
    const started: Promise<void>[] = [];
    for (const { owner, repo } of configuredRepos(this.deps.config)) {
      const name = `${owner}/${repo}`;
      const train = policyFor(this.deps.config, name).train;
      if (!train || this.running.has(name)) continue;
      if (train.changelog || this.changelogPulls(owner, repo).length) {
        await this.landChangelogPulls(owner, repo, train).catch(error => console.warn(`[train] ${name} changelog PRs: ${(error as Error).message}`));
      }
      for (const which of LAUNCH_KEYS) {
        try {
          await this.launchStep(owner, repo, train, which);
        } catch (error) {
          console.warn(`[train] ${name} launch: ${(error as Error).message}`);
        }
      }
      try {
        const ship = await this.step(owner, repo, train);
        if (ship) {
          this.running.add(name);
          started.push(ship().catch(error => console.warn(`[train] ${name}: ${(error as Error).message}`)).finally(() => this.running.delete(name)));
        }
      } catch (error) {
        console.warn(`[train] ${name}: ${(error as Error).message}`);
      }
    }
    return started;
  }

  private key(owner: string, repo: string, what: string): string {
    return trainKey(owner, repo, what);
  }

  private waiting(owner: string, repo: string): Job[] {
    const name = `${owner}/${repo}`.toLowerCase();
    // Content-train work is on the website, which deploys on merge; it never needs an app release.
    return this.deps.store.inState(...SHIPPABLE).filter(job => job.kind !== "content" && `${job.owner}/${job.repo}`.toLowerCase() === name);
  }

  /**
   * The work this repo's next train takes. With several runners (docs/runner.md, "Two runners") a job lives in the
   * store of the Mac that built it, but only the leader runs trains: so the leader first takes in what other runners
   * merged (importForeign), and leaves out anything the last train already carried, which happens when a runner
   * that built a job leads later. Marks those shipped here.
   */
  private async shippable(owner: string, repo: string): Promise<Job[]> {
    const { store, github } = this.deps;
    await this.importForeign(owner, repo).catch(error => console.warn(`[train] ${owner}/${repo}: couldn't read merged PRs: ${(error as Error).message}`));
    const jobs = this.waiting(owner, repo).filter(job => {
      // A train's own changelog PR, landed through isobot:land, only records what already shipped.
      if (!job.branch?.startsWith(changelogBranch(""))) return true;
      store.update(job.id, { state: "shipped" });
      store.event(job.id, "train", "the release train's changelog entry; nothing to ship");
      return false;
    });
    const shipped = this.shipped(owner, repo);
    if (!shipped || !jobs.length) return jobs;
    const left: Job[] = [];
    for (const job of jobs) {
      try {
        const merge = job.prNumber ? (await github.pull(owner, repo, job.prNumber)).mergeCommitSha : null;
        if (merge && await github.contains(owner, repo, merge, shipped.sha)) {
          store.update(job.id, { state: "shipped" });
          store.event(job.id, "train", `already in ${shipped.sha.slice(0, 12)}, which another runner's train shipped`);
          continue;
        }
      } catch (error) {
        console.warn(`[train] ${job.id}: couldn't tell whether it shipped: ${(error as Error).message}`);
      }
      left.push(job);
    }
    return left;
  }

  /**
   * The urgent fixes among `jobs`: issues with the hotfix label. Crash-audit issues from Google Play are Android's
   * and don't hurry an App Store train.
   */
  private async hotfixes(owner: string, repo: string, jobs: Job[], train?: TrainConfig): Promise<number[]> {
    const label = this.deps.config.labels.hotfix.toLowerCase();
    const skip = train?.fastLane?.skipPaths;
    const found: number[] = [];
    for (const job of jobs) {
      const issue = await this.deps.github.issue(owner, repo, job.number).catch(() => null);
      if (!issue || !issue.labels.some(l => l.toLowerCase() === label)) continue;
      if (issue.body?.includes(`${CRASH_MARKER}play:`)) continue;
      if (skip?.length && job.prNumber && this.deps.github.pullFiles) {
        // Unknown files count as this app's: better an early train than a fix left waiting.
        const files = await this.deps.github.pullFiles(owner, repo, job.prNumber).catch(() => null);
        if (files?.length && files.every(file => underAny(file, skip))) continue;
      }
      found.push(job.number);
    }
    return found;
  }

  /** How long an announced train waits before shipping. */
  private holdMinutes(train: TrainConfig, pending: Pick<Pending, "hotfix">): number {
    return pending.hotfix?.length && train.fastLane ? Math.min(train.holdMinutes, train.fastLane.holdMinutes ?? FAST_HOLD_MINUTES) : train.holdMinutes;
  }

  private shipped(owner: string, repo: string): Shipped | null {
    const raw = this.deps.store.cursor(this.key(owner, repo, "shipped"));
    return raw ? JSON.parse(raw) as Shipped : null;
  }

  /**
   * isobot PRs (`isobot/<n>-…` branches) merged since the last train's commit by another runner: this Mac has no job
   * for them, so it adds one, already released (their release steps ran where they merged), for the train to ship
   * and list. Content work and anything the last train's commit has are left out.
   */
  private async importForeign(owner: string, repo: string): Promise<void> {
    const { store, github } = this.deps;
    const name = `${owner}/${repo}`;
    if (!github.mergedPulls || this.now().getTime() - (this.lastForeign.get(name) ?? 0) < FOREIGN_EVERY_MS) return;
    this.lastForeign.set(name, this.now().getTime());
    const shipped = this.shipped(owner, repo);
    const since = shipped?.announcedAt ?? new Date(this.now().getTime() - FOREIGN_FIRST_LOOK_MS).toISOString();
    for (const pull of await github.mergedPulls(owner, repo, since)) {
      const match = /^isobot\/(\d+)-/.exec(pull.headRef);
      if (!match) continue;
      const number = Number(match[1]);
      const id = Store.jobId(owner, repo, number);
      if (store.get(id)) continue;
      if (shipped && pull.mergeCommitSha && await github.contains(owner, repo, pull.mergeCommitSha, shipped.sha)) continue;
      const issue = await github.issue(owner, repo, number).catch(() => null);
      if (!issue || issue.labels.some(l => l.toLowerCase() === this.deps.config.labels.content.toLowerCase())) continue;
      if (!store.enqueue(owner, repo, number, issue.title)) continue;
      store.update(id, { state: "released", prNumber: pull.number, branch: pull.headRef });
      store.event(id, "train", `merged on another runner in PR #${pull.number}; ships with this Mac's next train`);
    }
  }

  /** Decides what this repo's train does now; returns the ship itself when it should start. */
  private async step(owner: string, repo: string, train: TrainConfig): Promise<(() => Promise<void>) | null> {
    const { store, github } = this.deps;
    const labels = this.deps.config.labels;
    const pendingKey = this.key(owner, repo, "pending");
    const raw = store.cursor(pendingKey);
    let pending = raw ? JSON.parse(raw) as Pending : null;
    const now = this.now();

    if (!pending) {
      const last = store.cursor(this.key(owner, repo, "last"));
      const due = !last || now.getTime() - Date.parse(last) >= train.everyHours * 3_600_000;
      const name = `${owner}/${repo}`;
      if (!due) {
        // Between trains only the fast lane can start one, and it looks every few minutes, not every tick.
        if (!train.fastLane || now.getTime() - (this.lastFastCheck.get(name) ?? -Infinity) < FAST_CHECK_MS) return null;
        this.lastFastCheck.set(name, now.getTime());
      }
      const jobs = await this.shippable(owner, repo);
      if (jobs.length === 0) return null;
      const hotfix = train.fastLane ? await this.hotfixes(owner, repo, jobs, train) : [];
      if (!due && !hotfix.length) return null;
      const status = await this.deps.appStatus(train.appId, train.platform ?? "IOS", reservedVersion(train.reservedVersions));
      if (!uploadOnly(train, { hotfix }) && await this.busy(owner, repo, train, status)) return null;
      const version = trainVersion(train, status);
      const sha = await this.deps.repo(owner, repo).sync(await github.defaultBranch(owner, repo));
      const notes = await this.notesFor(owner, repo, train, version, jobs);
      const changelog = await this.changelogPreview(owner, repo, train, version, sha, jobs, notes);
      const next: Pending = { issue: 0, sha, version, jobs: jobs.map(job => job.id), announcedAt: now.toISOString(), notes, ...(hotfix.length ? { hotfix } : {}) };
      const issue = await github.createIssue(owner, repo, `Ship ${version}`, this.issueBody(`${owner}/${repo}`, train, version, sha, jobs, notes, next, changelog), []);
      next.issue = issue.number;
      store.setCursor(pendingKey, JSON.stringify(next));
      store.event(null, "train", `${owner}/${repo} ${version} announced in #${issue.number}${hotfix.length ? " (fast lane)" : ""}`);
      const fast = hotfix.length ? `🚑 Fast lane for ${hotfix.map(n => `#${n}`).join(", ")}. ` : "";
      await this.deps.notifier.discord(`${hotfix.length ? "🚑" : "🚂"} **${owner}/${repo} ${version}** is next: ${jobs.length} change${jobs.length === 1 ? "" : "s"}. ${fast}` +
        `Ships in ${this.holdMinutes(train, next)} min unless \`${labels.stop}\` lands on <${issue.url}>`);
      return null;
    }

    const issue = await github.issue(owner, repo, pending.issue);
    if (issue.state === "closed" || issue.labels.some(l => l.toLowerCase() === labels.stop.toLowerCase())) {
      store.setCursor(pendingKey, "");
      store.setCursor(this.key(owner, repo, "last"), now.toISOString());
      await github.comment(owner, repo, pending.issue, `🛑 Held. The changes stay queued for the next train in ${train.everyHours}h.`);
      await this.deps.notifier.discord(`🛑 ${owner}/${repo} ${pending.version} held; the next train tries again in ${train.everyHours}h.`);
      return null;
    }
    // A train announced on a reserved version line (before `reservedVersions` was set) is brought up to date at once.
    const reserved = reservedVersion(train.reservedVersions);
    if (reserved(pending.version)) pending = { ...pending, refreshedAt: new Date(0).toISOString() };
    if (!this.shippingBy(owner, repo, now)) pending = await this.refreshPending(owner, repo, train, pending);
    if (reserved(pending.version)) {
      console.warn(`[train] ${owner}/${repo}: ${pending.version} is a reserved version line; not shipping it`);
      return null;
    }
    // No first-train approval: it ships after the hold, or at once when the owner adds the ready label.
    const by = issue.labels.some(l => l.toLowerCase() === labels.ready.toLowerCase())
      ? await github.labeledBy(owner, repo, pending.issue, labels.ready) : null;
    const goNow = by && await isOwnLogin(github, by);
    if (!goNow && now.getTime() - Date.parse(pending.announcedAt) < this.holdMinutes(train, pending) * 60_000) return null;
    const shipping = this.shippingBy(owner, repo, now);
    if (shipping && shipping !== this.deps.runnerId) {
      console.log(`[train] ${owner}/${repo}: ${shipping} is shipping ${pending.version}; not starting it again here`);
      return null;
    }
    const status = await this.deps.appStatus(train.appId, train.platform ?? "IOS");
    if (!uploadOnly(train, pending) && await this.busy(owner, repo, train, status)) return null;
    return async () => {
      const key = this.key(owner, repo, "shipping");
      store.setCursor(key, JSON.stringify({ runner: this.deps.runnerId ?? null, at: this.now().toISOString() }));
      try {
        await this.ship(owner, repo, train, pending);
      } finally {
        store.deleteCursor(key);
      }
    };
  }

  /** The ship issue's text: what goes out, where, and when. */
  private issueBody(repo: string, train: TrainConfig, version: string, sha: string, jobs: Job[], notes: ReleaseNotes,
    pending: Pick<Pending, "hotfix">, changelog = ""): string {
    const labels = this.deps.config.labels;
    const list = jobs.map(job => `- #${job.number} ${job.title}${job.prNumber ? ` (PR #${job.prNumber})` : ""}`).join("\n");
    const beta = train.testflight;
    const preview = train.launch && areaOn(this.deps.config, repo, "discordPosts")
      ? `\n\n**Discord launch post** (in <#${train.launch.channelId}> once ${beta ? "external testers can install it" : "the version is live"})\n\n` +
        quote(launchMessage(appName(train), version, notes, storeUrl(train), beta))
      : "";
    const where = beta ? `TestFlight (external group **${beta.group}**, after Beta App Review)` : "App Review";
    const when = `Ships ${this.holdMinutes(train, pending)} minutes after this issue was opened. Add \`${labels.stop}\` or close the issue to hold it, ` +
      `or \`${labels.ready}\` to ship it right away.`;
    const fast = pending.hotfix?.length
      ? `🚑 **Fast lane** for ${pending.hotfix.map(n => `#${n}`).join(", ")} (\`${labels.hotfix}\`): this train didn't wait for the daily slot` +
        `${beta && train.production ? ", and its build goes to App Review as soon as App Store Connect has processed it, without the beta soak. " +
          "It's uploaded for App Review only: external testers get the fix with the next regular train" : ""}.\n\n`
      : "";
    const phased = beta ? ""
      : `\n\n**Phased release:** 7 days, turned on and checked before it's submitted. It only slows automatic updates.` +
        (pending.hotfix?.length ? ` To release this urgent fix to everyone once approved, add \`${labels.hotfix}\` to this issue before it ships.` : "");
    return `## isobot release train\n\n${fast}Version **${version}** from \`${sha.slice(0, 12)}\` goes to ${where} with:\n\n${list}\n\n` +
      `**${beta ? "What to Test" : "What's New"}**\n\n${quote(notes.whatsNew)}${changelog}${preview}${phased}\n\n${when}`;
  }

  /**
   * Brings a waiting train up to date (at most every REFRESH_EVERY_MS): when the default branch moved or more work
   * merged since it was announced, the pending train takes the new commit, every shippable job, the version due now
   * and fresh notes, and the issue is rewritten to match. The hold timer and any approval on the issue stay.
   */
  private async refreshPending(owner: string, repo: string, train: TrainConfig, pending: Pending): Promise<Pending> {
    const { store, github } = this.deps;
    const now = this.now();
    // A train with a fast lane looks more often, so an urgent fix that merges (or is marked) while it waits hurries it.
    const every = train.fastLane && !pending.hotfix?.length ? FAST_CHECK_MS : REFRESH_EVERY_MS;
    if (now.getTime() - Date.parse(pending.refreshedAt ?? pending.announcedAt) < every) return pending;
    const sha = await this.deps.repo(owner, repo).sync(await github.defaultBranch(owner, repo));
    const jobs = await this.shippable(owner, repo);
    const ids = jobs.map(job => job.id);
    const sameJobs = ids.length === pending.jobs.length && ids.every(id => pending.jobs.includes(id));
    let next: Pending = { ...pending, refreshedAt: now.toISOString() };
    if (train.fastLane && jobs.length) {
      const hotfix = await this.hotfixes(owner, repo, jobs, train);
      const added = hotfix.filter(n => !pending.hotfix?.includes(n));
      next = { ...next, hotfix: hotfix.length ? hotfix : undefined };
      if (added.length) {
        await github.comment(owner, repo, pending.issue, `🚑 Now carries the urgent fix${added.length === 1 ? "" : "es"} ${added.map(n => `#${n}`).join(", ")}: ` +
          `it takes the fast lane and ships ${this.holdMinutes(train, next)} minutes after it was announced.`);
        store.event(null, "train", `${owner}/${repo} ${pending.version} takes the fast lane for ${added.map(n => `#${n}`).join(", ")}`);
      }
    }
    if (sha !== pending.sha || !sameJobs || reservedVersion(train.reservedVersions)(pending.version)) {
      // Nothing left to ship (another runner's train carried it all): keep the announced train as it was.
      if (jobs.length) {
        const version = trainVersion(train, await this.deps.appStatus(train.appId, train.platform ?? "IOS", reservedVersion(train.reservedVersions)));
        const notes = await this.notesFor(owner, repo, train, version, jobs);
        next = { ...next, sha, version, jobs: ids, notes };
        const changelog = await this.changelogPreview(owner, repo, train, version, sha, jobs, notes);
        await github.editIssue(owner, repo, pending.issue, `Ship ${version}`, this.issueBody(`${owner}/${repo}`, train, version, sha, jobs, notes, next, changelog));
        const added = ids.filter(id => !pending.jobs.includes(id)).length;
        await github.comment(owner, repo, pending.issue,
          `🔄 Brought up to date: ${version} now ships \`${sha.slice(0, 12)}\` with ${jobs.length} change${jobs.length === 1 ? "" : "s"}` +
          `${added ? ` (${added} merged since this was announced)` : ""}.`);
        store.event(null, "train", `${owner}/${repo} ${version} refreshed to ${sha.slice(0, 12)} in #${pending.issue}`);
      }
    }
    store.setCursor(this.key(owner, repo, "pending"), JSON.stringify(next));
    return next;
  }


  /**
   * Which runner is shipping this repo's release, if another one may still be at it: a ship takes well under
   * SHIP_CLAIM_MS, so an older record is one whose runner died mid-ship, and the release starts over.
   */
  private shippingBy(owner: string, repo: string, now: Date): string | null {
    try {
      const raw = this.deps.store.cursor(this.key(owner, repo, "shipping"));
      const claim = raw ? JSON.parse(raw) as { runner: string | null; at: string } : null;
      return claim?.runner && now.getTime() - Date.parse(claim.at) < SHIP_CLAIM_MS ? claim.runner : null;
    } catch {
      return null;
    }
  }

  /** The entry the train last wrote for a version (planChangelog). Shared between runners: no `#n` in the key. */
  private recordedEntry(owner: string, repo: string, version: string): string | null {
    return this.deps.store.cursor(this.key(owner, repo, `changelog:${version}`)) || null;
  }

  /**
   * The ship issue's "In-app changelog" section: the entry the ship will write to `train.changelog`, or a note that
   * the owner's own entry for the version is kept. Reading the file is best effort: without it, the entry is shown.
   */
  private async changelogPreview(owner: string, repo: string, train: TrainConfig, version: string, sha: string, jobs: Job[], notes: ReleaseNotes): Promise<string> {
    if (!train.changelog) return "";
    const title = `\n\n**In-app changelog** (\`${train.changelog}\`)\n\n`;
    let current = "";
    if (this.deps.fileAt) {
      try {
        current = (await this.deps.fileAt(owner, repo, sha, train.changelog)).toString("utf8");
      } catch (error) {
        console.warn(`[train] ${owner}/${repo}: couldn't read ${train.changelog} at ${sha.slice(0, 12)}: ${(error as Error).message}`);
      }
    }
    const plan = planChangelog(current, version, changelogDate(this.now()), changelogItems(notes, jobs), this.recordedEntry(owner, repo, version));
    if (plan.action === "owner") return `${title}The file already has your entry for ${version}; it ships as written and nothing is generated.`;
    if (plan.action === "none") {
      return plan.entry ? `${title}The train's entry for ${version} already lists every change; it ships unchanged.` : `${title}No user-facing items, so no entry is added.`;
    }
    const how = plan.extended
      ? "The train's earlier entry for this version, with this build's changes added (its date stays)"
      : "Added above the newest entry (dated the day it ships)";
    return `${title}${how}, and sent to the default branch in a PR after the upload:\n\n\`\`\`markdown\n${plan.entry.trimEnd()}\n\`\`\``;
  }

  /**
   * Writes the version's entry into the checkout's changelog before `prepare` and the archive, so the app's What's
   * New sheet has it (planChangelog decides what). Returns the entry and the file's new text when it changed. Throws
   * when the file can't be read or written.
   */
  private writeChangelog(owner: string, repo: string, dir: string, file: string, pending: Pending, jobs: Job[]): { entry: string; text: string } | null {
    const target = path.resolve(dir, file);
    if (!target.startsWith(`${path.resolve(dir)}${path.sep}`)) throw new Error(`${file} is outside the repository`);
    if (!existsSync(target)) throw new Error(`${file} doesn't exist at ${pending.sha.slice(0, 12)}`);
    // Written outside any sandbox: never follow a link out of the checkout.
    if (lstatSync(target).isSymbolicLink()) throw new Error(`${file} is a symbolic link`);
    const plan = planChangelog(readFileSync(target, "utf8"), pending.version, changelogDate(this.now()),
      changelogItems(pending.notes, jobs), this.recordedEntry(owner, repo, pending.version));
    if (plan.action !== "write") return null;
    writeFileSync(target, plan.text);
    return { entry: plan.entry, text: plan.text };
  }

  private changelogPulls(owner: string, repo: string): ChangelogPull[] {
    try {
      return JSON.parse(this.deps.store.cursor(this.key(owner, repo, "changelog-pulls")) || "[]") as ChangelogPull[];
    } catch {
      return [];
    }
  }

  private setChangelogPulls(owner: string, repo: string, pulls: ChangelogPull[]): void {
    this.deps.store.setCursor(this.key(owner, repo, "changelog-pulls"), pulls.length ? JSON.stringify(pulls) : "");
  }

  /**
   * Brings the default branch's changelog in line with what shipped: commits the file on `pending.sha` to
   * `isobot/changelog-<version>` and opens a PR, or updates the open one for that version. landChangelogPulls then
   * merges it. Never fails the ship: problems are logged and said on the ship issue.
   */
  private async syncChangelog(owner: string, repo: string, train: TrainConfig, pending: Pending, text: string): Promise<void> {
    const { github, store } = this.deps;
    const name = `${owner}/${repo}`;
    const file = train.changelog!;
    const branch = changelogBranch(pending.version);
    const title = `Changelog: ${pending.version} release notes`;
    const body = `The release train shipped ${pending.version} (#${pending.issue}) with this entry in \`${file}\`, the app's What's New sheet. ` +
      `This brings the default branch in line, so the apps' changelog checks pass and the next train sees it.\n\n` +
      `The runner merges it once GitHub's checks pass, as long as it changes only \`${file}\` and nobody else pushed to it ` +
      `(docs/runner.md, "In-app changelog"); otherwise it goes through \`${this.deps.config.labels.land}\`. ` +
      `Keep the entry's wording: it is what users of ${pending.version} see.`;
    try {
      const git = this.deps.repo(owner, repo);
      if (!git.commitFile) throw new Error("this runner's git can't commit files");
      const open = await github.findPull(owner, repo, branch);
      const base = await github.defaultBranch(owner, repo);
      const sha = await git.commitFile(pending.sha, branch, file, text, title);
      let number: number;
      if (open && open.state === "open") {
        number = open.number;
        await github.updatePull(owner, repo, number, body);
        await github.comment(owner, repo, number, `🔄 Updated for ${pending.version}'s newer build (#${pending.issue}).`);
      } else {
        number = (await github.createPull(owner, repo, { head: branch, base, title, body })).number;
      }
      const pulls = this.changelogPulls(owner, repo).filter(p => p.number !== number);
      pulls.push({ number, version: pending.version, sha, openedAt: this.now().toISOString() });
      this.setChangelogPulls(owner, repo, pulls);
      store.event(null, "train", `${name} ${pending.version} changelog PR #${number}${open?.state === "open" ? " updated" : ""}`);
      await github.comment(owner, repo, pending.issue,
        `📝 The in-app changelog entry for ${pending.version} goes to \`${base}\` in #${number}${open?.state === "open" ? " (updated)" : ""}; ` +
        `the runner merges it once its checks pass.`);
    } catch (error) {
      const message = (error as Error).message.slice(0, 500);
      console.warn(`[train] ${name} ${pending.version}: changelog PR failed: ${message}`);
      await github.comment(owner, repo, pending.issue,
        `⚠️ ${pending.version} shipped with its in-app changelog entry, but the PR that adds it to the default branch couldn't be opened or updated: ${message}\n\n` +
        `Add the ${pending.version} entry to \`${file}\` by hand, or the apps' changelog check fails on the next build.`).catch(() => undefined);
    }
  }

  /**
   * Merges the train's own changelog PRs without a builder or reviewer: a narrow exception the owner approved,
   * for a PR that only records release notes already shipped. Every condition is checked against GitHub right
   * before merging; any miss hands the PR to the normal land path (`isobot:land`), which builds, reviews and gates it:
   *
   * - it's still the train's: on `isobot/changelog-<version>`, opened by the runner's token, its head the exact
   *   commit the train pushed (nobody else pushed to it), and not conflicting with the default branch;
   * - GitHub lists exactly one changed file, `train.changelog`, and the policy doesn't protect it or keep it out;
   * - the repo lets isobot merge the owner's work (`ownerAutonomy`, else `autonomy`, is "merge") and no breaker
   *   hold is on;
   * - GitHub's checks on that commit passed (no checks at all, a failure, or 90 minutes pending is a miss).
   *
   * A PR with the stop label, or one closed or merged by hand, is dropped. While builds are paused nothing merges.
   */
  private async landChangelogPulls(owner: string, repo: string, train: TrainConfig): Promise<void> {
    const pulls = this.changelogPulls(owner, repo);
    if (!pulls.length) return;
    const last = this.lastChangelogCheck.get(`${owner}/${repo}`) ?? -Infinity;
    if (this.now().getTime() - last < CHANGELOG_CHECK_MS) return;
    this.lastChangelogCheck.set(`${owner}/${repo}`, this.now().getTime());
    const { github, store } = this.deps;
    const labels = this.deps.config.labels;
    const name = `${owner}/${repo}`;
    const now = this.now();
    const keep: ChangelogPull[] = [];
    for (const entry of pulls) {
      try {
        const verdict = await this.changelogPullVerdict(owner, repo, train, entry, now);
        if (verdict.action === "wait") { keep.push(entry); continue; }
        if (verdict.action === "drop") continue;
        if (verdict.action === "merge") {
          await github.merge(owner, repo, entry.number, entry.sha, `Changelog: ${entry.version} release notes (#${entry.number})`);
          store.event(null, "train", `${name} ${entry.version} changelog PR #${entry.number} merged`);
          await github.comment(owner, repo, entry.number,
            `✅ Merged: it changes only \`${train.changelog}\`, came from the release train and GitHub's checks passed.`).catch(() => undefined);
          continue;
        }
        await github.addLabels(owner, repo, entry.number, [labels.land]);
        store.event(null, "train", `${name} ${entry.version} changelog PR #${entry.number} handed to ${labels.land}: ${verdict.reason}`);
        await github.comment(owner, repo, entry.number,
          `🛬 The runner doesn't merge this directly (${verdict.reason}), so it goes through \`${labels.land}\`: build, review and the merge gates.`).catch(() => undefined);
      } catch (error) {
        console.warn(`[train] ${name} changelog PR #${entry.number}: ${(error as Error).message}`);
        keep.push(entry);
      }
    }
    // Ships may have added PRs meanwhile; only the ones looked at here change.
    const looked = new Set(pulls.map(p => `${p.number}:${p.sha}`));
    this.setChangelogPulls(owner, repo, [...this.changelogPulls(owner, repo).filter(p => !looked.has(`${p.number}:${p.sha}`)), ...keep]);
  }

  private async changelogPullVerdict(owner: string, repo: string, train: TrainConfig, entry: ChangelogPull, now: Date):
    Promise<{ action: "wait" } | { action: "drop" } | { action: "merge" } | { action: "land"; reason: string }> {
    const { github, store } = this.deps;
    const pull = await github.pull(owner, repo, entry.number);
    if (pull.state !== "open" || pull.merged) return { action: "drop" };
    const issue = await github.issue(owner, repo, entry.number);
    if (issue.labels.some(l => l.toLowerCase() === this.deps.config.labels.stop.toLowerCase())) return { action: "drop" };
    if (store.pausedUntil()) return { action: "wait" };
    const land = (reason: string) => ({ action: "land" as const, reason });
    if (!train.changelog) return land("the train no longer has a changelog");
    if (pull.headRef !== changelogBranch(entry.version)) return land(`its branch is ${pull.headRef ?? "unknown"}`);
    if (pull.headSha !== entry.sha) return land("its branch has commits the release train didn't push");
    if (pull.mergeable === false) return land("it conflicts with the default branch");
    const policy = policyFor(this.deps.config, `${owner}/${repo}`);
    const stray = strayPaths(policy, { files: [{ path: train.changelog, added: 0, removed: 0, binary: false }] });
    if (stray.protected.length || stray.outside.length) return land(`the policy keeps \`${train.changelog}\` out of automatic merges`);
    if ((policy.ownerAutonomy ?? policy.autonomy) !== "merge") return land("this repository doesn't let isobot merge the owner's work");
    const hold = activeHold(store, owner, repo, now);
    if (hold) return land(`automatic merges here are paused until ${hold.until.slice(0, 10)}`);
    const ci = await github.ciState(owner, repo, entry.sha);
    const waited = now.getTime() - Date.parse(entry.openedAt);
    if (ci === "failure") return land("GitHub's checks failed");
    if (ci === "none" && waited > CHANGELOG_CI_GRACE_MS) return land("GitHub reported no checks");
    if (ci !== "success") return waited > CHANGELOG_CI_WAIT_MS ? land("GitHub's checks are still pending after 90 minutes") : { action: "wait" };
    // Checked on GitHub right before merging: who opened it, and every file it changes.
    if (!this.deps.pullAuthor || !this.deps.pullFiles) return land("this runner can't check its author and files");
    const author = await this.deps.pullAuthor(owner, repo, entry.number);
    if (!(await isOwnLogin(github, author))) return land(`it was opened by @${author}, not the runner`);
    const files = await this.deps.pullFiles(owner, repo, entry.number);
    if (files.length !== 1 || files[0] !== train.changelog) {
      return land(`it changes ${files.length === 1 ? `\`${files[0]}\`` : `${files.length} files`}, not only \`${train.changelog}\``);
    }
    return { action: "merge" };
  }

  /** User-facing notes for a version, falling back to the job titles. */
  private async notesFor(owner: string, repo: string, train: TrainConfig, version: string, jobs: Job[]): Promise<ReleaseNotes> {
    if (!this.deps.notes) return fallbackNotes(jobs);
    try {
      const changes = await Promise.all(jobs.map(async job => ({
        number: job.number, title: job.title,
        summary: job.prNumber && this.deps.pullBody ? summaryText(await this.deps.pullBody(owner, repo, job.prNumber).catch(() => "")) : "",
      })));
      return cleanNotes(await this.deps.notes({ app: appName(train), version, changes }));
    } catch (error) {
      console.warn(`[train] ${owner}/${repo} ${version}: release notes fell back to job titles: ${(error as Error).message}`);
      return fallbackNotes(jobs);
    }
  }

  /** Posts a submitted version's launch once the App Store has it on sale. */
  private async launchStep(owner: string, repo: string, train: TrainConfig, which: (typeof LAUNCH_KEYS)[number]): Promise<void> {
    const { store, notifier } = this.deps;
    const key = this.key(owner, repo, which);
    const raw = store.cursor(key);
    if (!raw) return;
    const name = `${owner}/${repo}`;
    const launch = JSON.parse(raw) as Launch;
    // With posts switched off the version is still followed until it's live, for the overview message.
    const posts = areaOn(this.deps.config, name, "discordPosts");
    if (!train.launch || !notifier.canPost || (!posts && (launch.build || !train.overview))) {
      store.setCursor(key, "");
      return;
    }
    const now = this.now().getTime();
    if (now - (this.lastLaunchCheck.get(key) ?? -Infinity) < LAUNCH_CHECK_MS) return;
    this.lastLaunchCheck.set(key, now);
    if (launch.build) {
      const state = await this.betaState(train, launch.build);
      if (state && BETA_DEAD_STATES.has(state)) {
        store.setCursor(key, "");
        await notifier.discord(`⚠️ **${appName(train)} ${launch.version}** (build ${launch.build}) won't reach testers: TestFlight says ${state}. No launch post.`);
        return;
      }
      if (!state || !BETA_LIVE_STATES.has(state)) return;
    } else {
      const status = await this.deps.appStatus(train.appId, train.platform ?? "IOS");
      if (status.version && compareVersions(status.version, launch.version) > 0) {
        // A later version took its place (this one was rejected and replaced): its post would be wrong.
        store.setCursor(key, "");
        console.log(`[train] ${name}: ${launch.version} never went live (now ${status.version}); no launch post`);
        return;
      }
      if (status.version !== launch.version || status.state !== "READY_FOR_DISTRIBUTION") return;
    }
    const app = appName(train);
    const beta = launch.build ? train.testflight ?? {} : undefined;
    let files: UploadFile[] = [];
    try {
      files = await this.launchMedia(owner, repo, launch);
      if (posts) await notifier.post(train.launch.channelId, launchMessage(app, launch.version, launch.notes, storeUrl(train), beta), files);
    } catch (error) {
      const failures = (launch.failures ?? 0) + 1;
      if (failures < LAUNCH_MAX_FAILURES) {
        store.setCursor(key, JSON.stringify({ ...launch, failures }));
        throw error;
      }
      store.setCursor(key, "");
      recordFailed(store, "post", name, `couldn't post the ${launch.version} launch: ${(error as Error).message}`);
      await notifier.discord(`⚠️ Couldn't post the **${app} ${launch.version}** launch in <#${train.launch.channelId}>: ${(error as Error).message.slice(0, 300)}`);
      return;
    }
    store.setCursor(key, "");
    if (!beta) await this.updateOverview(owner, repo, train, launch.version, files);
    if (!posts) return;
    recordDone(store, "post", name, beta ? `${launch.version} beta on TestFlight (build ${launch.build})` : `${launch.version} on the App Store`, this.now());
    store.event(null, "train", `${name} ${launch.version} launch posted`);
    await notifier.discord(`📣 **${app} ${launch.version}** is ${beta ? `on TestFlight for external testers (build ${launch.build})` : "live on the App Store"}; ` +
      `the launch post is in <#${train.launch.channelId}>.`);
  }

  /**
   * Edits the app's overview message for a live version (posting it the first time) with the version, links, the
   * sibling apps and the release's captures. Best effort: the launch is already out, so a failure only warns.
   */
  private async updateOverview(owner: string, repo: string, train: TrainConfig, version: string, files: UploadFile[]): Promise<void> {
    const overview = train.overview;
    const { store, notifier } = this.deps;
    if (!overview) return;
    const key = this.key(owner, repo, "overview");
    const self = `${owner}/${repo}`;
    const others: OtherApp[] = [];
    for (const other of configuredRepos(this.deps.config)) {
      if (`${other.owner}/${other.repo}` === self) continue;
      const t = policyFor(this.deps.config, `${other.owner}/${other.repo}`).train;
      if (t?.launch) others.push({ name: appName(t), url: storeUrl(t) });
    }
    try {
      const text = overviewMessage({ name: appName(train), version, description: overview.description, storeUrl: storeUrl(train), links: overview.links }, others);
      const id = await notifier.upsert(overview.channelId, text, files, store.cursor(key) || undefined);
      if (!id) return;
      store.setCursor(key, id);
      recordDone(store, "overview", self, version, this.now());
    } catch (error) {
      recordFailed(store, "overview", self, `couldn't update it for ${version}: ${(error as Error).message}`);
      console.warn(`[train] ${self}: overview update skipped: ${(error as Error).message}`);
    }
  }

  /** One capture per change, or a Before / After pair for UI changes (a screenshot if it has one), within Discord's limits. A missing capture costs only itself. */
  private async launchMedia(owner: string, repo: string, launch: Launch): Promise<UploadFile[]> {
    const { pullBody, fileAt } = this.deps;
    if (!pullBody || !fileAt) return [];
    const files: UploadFile[] = [];
    let total = 0;
    for (const job of launch.jobs) {
      if (!job.prNumber || files.length >= 10) continue;
      try {
        const refs = mediaRefs(await pullBody(owner, repo, job.prNumber), owner, repo);
        const captures = launchCaptures(refs);
        // A Before / After pair goes out together or not at all; alone, "After" is today's single capture.
        const loaded: UploadFile[] = [];
        let size = 0;
        for (const { ref, label } of captures) {
          const data = await fileAt(owner, repo, ref.ref, ref.path);
          loaded.push({ name: `${job.number}${label ? `-${label.toLowerCase()}` : ""}-${ref.name}`, data, description: label ? `${label}: ${captionFor(ref.name)}` : captionFor(ref.name) });
          size += data.length;
        }
        let kept = loaded;
        if (loaded.length === 2 && (loaded.some(f => f.data.length > DISCORD_MAX_BYTES) || total + size > LAUNCH_MAX_BYTES || files.length + 2 > 10)) kept = loaded.slice(1);
        kept = kept.filter(f => f.data.length <= DISCORD_MAX_BYTES && total + f.data.length <= LAUNCH_MAX_BYTES && files.length < 10);
        for (const file of kept) { files.push(file); total += file.data.length; }
      } catch (error) {
        console.warn(`[train] ${owner}/${repo}#${job.number}: launch capture skipped: ${(error as Error).message}`);
      }
    }
    return files;
  }

  /** Whether Apple is still busy with the last release: App Review for the App Store, Beta App Review for TestFlight. */
  private async busy(owner: string, repo: string, train: TrainConfig, status: AppStatus): Promise<boolean> {
    if (!train.testflight) {
      if (isBusy(status)) await this.busyNote(owner, repo, status);
      return isBusy(status);
    }
    const last = this.deps.store.cursor(this.key(owner, repo, "beta"));
    if (!last) return false;
    const state = await this.betaState(train, last);
    if (!state || !BETA_BUSY_STATES.has(state)) return false;
    await this.busyNote(owner, repo, { version: `build ${last}`, state });
    return true;
  }

  private async betaState(train: TrainConfig, build: string): Promise<string | null> {
    if (!this.deps.betaState) return null;
    return this.deps.betaState(train.appId, train.platform ?? "IOS", build);
  }

  private async busyNote(owner: string, repo: string, status: AppStatus): Promise<void> {
    const name = `${owner}/${repo}`;
    const last = this.lastBusyNote.get(name) ?? 0;
    if (Date.now() - last < 6 * 3_600_000) return;
    this.lastBusyNote.set(name, Date.now());
    console.log(`[train] ${name}: waiting, App Store version ${status.version} is ${status.state}`);
  }

  /**
   * The App Store path's submission, after `asc publish appstore` uploaded the build and attached it: a 7-day phased
   * release created and confirmed, then App Review. Without the phased release nothing is submitted, unless the train
   * carries urgent fixes and the owner added the hotfix label to its ship issue.
   */
  private async submitPhased(owner: string, repo: string, train: TrainConfig, pending: Pending, buildNumber: string): Promise<{ ok: boolean; output: string }> {
    const { github } = this.deps;
    const log: string[] = [];
    try {
      const issue = await github.issue(owner, repo, pending.issue);
      const skip = await ownerSkipsPhased(github, owner, repo, pending.issue, issue.labels, this.deps.config.labels.hotfix, Boolean(pending.hotfix?.length));
      const { phasedId } = await submitWithPhasedRelease(this.deps.asc!, {
        appId: train.appId, platform: train.platform ?? "IOS", version: pending.version, buildNumber, phased: !skip,
      }, log);
      return { ok: true, output: phasedId ? `7-day phased release ${phasedId}` : "no phased release (urgent fix; the owner added the hotfix label)" };
    } catch (error) {
      const step = error instanceof StepError ? error.step : "submit for review";
      const detail = error instanceof StepError ? error.detail : (error as Error).message;
      return { ok: false, output: `Uploaded, but not submitted: couldn't ${step}. The version may be left in App Store Connect with its build attached.\n${[...log, detail].join("\n")}` };
    }
  }

  private async ship(owner: string, repo: string, train: TrainConfig, pending: Pending): Promise<void> {
    const { store, github } = this.deps;
    const name = `${owner}/${repo}`;
    const git = this.deps.repo(owner, repo);
    const workspace = `ship__${pending.version}`;
    const dir = await git.checkoutAt(pending.sha, workspace);
    const jobs = pending.jobs.map(id => store.get(id)).filter((job): job is Job => Boolean(job));
    // Chosen at ship time, so a retry after an interrupted upload never reuses a build number.
    const buildNumber = timestampBuildNumber(this.now());
    const fast = uploadOnly(train, pending);
    // An upload-only build reaches no testers: no Beta App Review to wait for, no beta launch post.
    const beta = fast ? undefined : train.testflight;
    const tag = train.testflight ? `testflight/${pending.version}-${buildNumber}` : `v${pending.version}`;
    await github.comment(owner, repo, pending.issue,
      fast ? `🏗 Archiving and uploading ${pending.version} (build ${buildNumber}) for App Review (fast lane, not sent to testers).`
        : `🏗 Archiving, uploading and submitting ${pending.version} (build ${buildNumber})${beta ? ` to TestFlight (${beta.group})` : ""}.`);
    store.event(null, "train", `${name} ${pending.version} shipping`);
    let result: { ok: boolean; output: string };
    /** The changelog entry this ship wrote and the file's new text, when it wrote one. */
    let changelog: { entry: string; text: string } | null = null;
    /** Each step's name and time ("pods 1m 32s"), for the ship issue; the failing step's name, if one failed. */
    const timings: string[] = [];
    let failedStep = "";
    /** The commit whose gate pass covers this build (it ran here, or nothing gated changed since), when the train has a gate. */
    let gateCover: string | undefined;
    // The train's own files (metadata, archive, IPA) stay outside the checkout, so a gate that wants a clean source has one.
    const scratch = `${dir}.out`;
    try {
      rmSync(scratch, { recursive: true, force: true });
      mkdirSync(scratch, { recursive: true });
      const metadata = path.join(scratch, "metadata");
      rmSync(metadata, { recursive: true, force: true });
      mkdirSync(path.join(metadata, "version", pending.version), { recursive: true });
      writeFileSync(path.join(metadata, "version", pending.version, "en-US.json"), JSON.stringify({ whatsNew: pending.notes?.whatsNew ?? whatsNew(jobs) }, null, 2));
      if (train.changelog) {
        try {
          changelog = this.writeChangelog(owner, repo, dir, train.changelog, pending, jobs);
        } catch (error) {
          const message = (error as Error).message.slice(0, 500);
          console.warn(`[train] ${name} ${pending.version}: no changelog entry: ${message}`);
          await github.comment(owner, repo, pending.issue, `⚠️ Couldn't add the ${pending.version} entry to \`${train.changelog}\`: ${message}`).catch(() => undefined);
        }
      }
      const notes = pending.notes?.whatsNew ?? whatsNew(jobs);
      const upload = (ipa?: string) => fast ? testflightCommand(train, pending.version, buildNumber, notes, true, ipa)
        : beta ? testflightCommand(train, pending.version, buildNumber, notes, false, ipa) : publishCommand(train, pending.version, buildNumber, metadata, ipa);
      const env = { ISOBOT_VERSION: pending.version, ISOBOT_BUILD_NUMBER: buildNumber, ISOBOT_COMMIT: pending.sha };
      const appStore = !fast && !beta;
      result = { ok: true, output: "" };
      // Refused before anything is archived: without asc the version couldn't get its phased release.
      if (appStore && !this.deps.asc) result = { ok: false, output: "Not shipped: App Store submissions need the runner's asc to turn on and confirm the phased release first." };
      for (const step of result.ok ? [...shipSteps(train), ...archiveSteps(train, scratch, pending.version, buildNumber, upload)] : []) {
        const started = Date.now();
        let note = "";
        if (step.gate) {
          const decision = await gateDecision(train.gate!, gateRecords(store, owner, repo), pending.sha,
            git.changedFiles ? (from, to) => git.changedFiles!(from, to) : undefined);
          if (!decision.run) {
            gateCover = decision.coveredBy;
            timings.push(`gate skipped (${decision.reason})`);
            store.event(null, "train_step", `${name} ${pending.version} gate skipped: ${decision.reason}`,
              { type: "train_step", v: 1, repo: name, version: pending.version, build: buildNumber, step: "gate", ok: true, ms: 0, skipped: decision.reason });
            continue;
          }
          note = ` (${decision.reason})`;
          result = this.deps.gate
            ? await this.deps.gate.run(owner, repo, train.gate!, { sha: pending.sha, dir, trigger: "train", version: pending.version, build: buildNumber, env,
              ...(train.expo ? { archive: path.join(scratch, `${train.scheme}.xcarchive`) } : {}) })
            : { ok: false, output: "this runner has no gate runner, so the release gate can't run" };
          if (result.ok) gateCover = pending.sha;
        } else {
          result = await this.deps.run(path.join(dir, step.dir), step.command, step.timeoutMs, env);
        }
        const took = Date.now() - started;
        timings.push(`${step.name} ${stepDuration(took)}${note}`);
        store.event(null, "train_step", `${name} ${pending.version} ${step.name} ${result.ok ? "ok" : "failed"} in ${stepDuration(took)}`,
          { type: "train_step", v: 1, repo: name, version: pending.version, build: buildNumber, step: step.name, ok: result.ok, ms: took });
        console.log(`[train] ${name} ${pending.version}: ${step.name} ${result.ok ? "ok" : "failed"} in ${stepDuration(took)}`);
        if (!result.ok) {
          failedStep = step.name;
          break;
        }
      }
      if (result.ok && appStore) result = await this.submitPhased(owner, repo, train, pending, buildNumber);
      if (result.ok) await git.pushTag(pending.sha, tag);
    } finally {
      await git.removeWorkspace(workspace).catch(() => undefined);
      rmSync(scratch, { recursive: true, force: true });
    }
    if (this.deps.stopping?.()) return;
    store.setCursor(this.key(owner, repo, "pending"), "");
    store.setCursor(this.key(owner, repo, "last"), this.now().toISOString());
    const tail = result.output.trim().slice(-3500);
    if (!result.ok) {
      store.event(null, "train", `${name} ${pending.version} failed`);
      await github.comment(owner, repo, pending.issue, `❌ Shipping ${pending.version} failed${failedStep ? ` at **${failedStep}**` : ""}; the changes stay queued for the next train.` +
        `${timings.length ? `\n\nSteps: ${timings.join(" · ")}` : ""}\n\n\`\`\`\n${tail}\n\`\`\``);
      await this.deps.notifier.discord(`❌ **${name} ${pending.version}** failed to ship. Details: <https://github.com/${name}/issues/${pending.issue}>`);
      return;
    }
    store.setCursor(this.key(owner, repo, "confirmed"), "1");
    // A shared cursor, so whichever runner leads next knows what's out already (shippable()).
    store.setCursor(this.key(owner, repo, "shipped"), JSON.stringify({ sha: pending.sha, announcedAt: pending.announcedAt } satisfies Shipped));
    if (beta) store.setCursor(this.key(owner, repo, "beta"), buildNumber);
    if (train.testflight) {
      const history = JSON.parse(store.cursor(this.key(owner, repo, "betas")) || "[]") as BetaBuild[];
      history.push({ version: pending.version, build: buildNumber, at: this.now().toISOString(), sha: pending.sha,
        ...(train.gate && gateCover ? { gate: gateCover } : {}),
        jobs: jobs.map(job => ({ id: job.id, number: job.number, title: job.title, prNumber: job.prNumber })),
        ...(pending.hotfix?.length && train.fastLane ? { hotfix: pending.hotfix } : {}) });
      store.setCursor(this.key(owner, repo, "betas"), JSON.stringify(history.slice(-MAX_BETA_HISTORY)));
    }
    if (train.launch && !fast) {
      const launch: Launch = {
        version: pending.version, ...(beta ? { build: buildNumber } : {}), notes: pending.notes ?? fallbackNotes(jobs),
        jobs: jobs.map(job => ({ number: job.number, prNumber: job.prNumber })),
      };
      store.setCursor(this.key(owner, repo, "launch"), JSON.stringify(launch));
    }
    // A train that goes straight to App Review: its reporters hear once the version is live (reporters.ts).
    if (this.deps.config.reporters && !beta && !fast) {
      recordRelease(store, owner, repo, jobs.map(job => job.number), {
        store: "appstore", version: pending.version, app: appName(train), url: storeUrl(train), appId: train.appId, platform: train.platform ?? "IOS",
      }, this.now());
    }
    for (const job of jobs) {
      store.update(job.id, { state: "shipped" });
      const where = fast ? `App Store Connect in ${pending.version} (build ${buildNumber}), on its way to App Review in the fast lane`
        : beta ? `TestFlight in ${pending.version} (build ${buildNumber}, external testers after Beta App Review)` : `App Review in ${pending.version}`;
      await github.comment(owner, repo, job.number, `🚀 Submitted to ${where} (#${pending.issue}).`).catch(() => undefined);
    }
    const review = fast ? "processed, and goes to App Review next (fast lane)" : beta ? `added to the TestFlight group ${beta.group} and submitted for Beta App Review`
      : `submitted for App Review (${result.output})`;
    await github.comment(owner, repo, pending.issue, `🚀 ${pending.version} (build ${buildNumber}) is uploaded and ${review}, tagged \`${tag}\`.` +
      `${timings.length ? `\n\nSteps: ${timings.join(" · ")}` : ""}`);
    if (changelog) {
      // What shipped is the train's entry now: a later build of this version adds to it unless someone edits it.
      store.setCursor(this.key(owner, repo, `changelog:${pending.version}`), changelog.entry);
      await this.syncChangelog(owner, repo, train, pending, changelog.text);
    }
    await github.closeIssue(owner, repo, pending.issue);
    store.event(null, "train", `${name} ${pending.version} submitted${beta ? ` to TestFlight (build ${buildNumber})` : ""}`);
    await this.deps.notifier.discord(`${fast ? "🚑" : beta ? "🧪" : "🚀"} **${name} ${pending.version}** ${fast ? `(build ${buildNumber}) uploaded for App Review in the fast lane` : beta ? `(build ${buildNumber}) submitted to TestFlight for ${beta.group}` : "submitted for App Review"} ` +
      `with ${jobs.length} change${jobs.length === 1 ? "" : "s"}.`);
  }
}

/** Whether a file is under one of the path prefixes. */
export function underAny(file: string, prefixes: string[]): boolean {
  return prefixes.some(p => file === p || file.startsWith(p.endsWith("/") ? p : `${p}/`));
}

/** The changelog's bullets: the model's notes, or the job titles when it wrote none. */
function changelogItems(notes: ReleaseNotes | undefined, jobs: Pick<Job, "title">[]): ReleaseNotes["items"] {
  return notes?.items.length ? notes.items : fallbackNotes(jobs).items;
}

function appName(train: TrainConfig): string {
  return train.launch?.name ?? train.scheme;
}

function storeUrl(train: TrainConfig): string {
  return train.launch?.storeUrl ?? `https://apps.apple.com/app/id${train.appId}`;
}

function quote(text: string): string {
  return text.split("\n").map(line => `> ${line}`).join("\n");
}
