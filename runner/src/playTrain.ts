import { configuredRepos, policyFor, type PlayBumpConfig, type PlayTrainConfig, type RunnerConfig } from "./config.js";
import type { GoogleJson } from "./crashes.js";
import { isOwnLogin, MERGE_RACE, type GitHubApi, type WorkflowRun } from "./github.js";
import { PUBLISHER_SCOPE } from "./google.js";
import { cleanNotes, fallbackNotes, isPurchaseNote, summaryText, type ReleaseNotes, type ReleaseNotesInput } from "./launch.js";
import type { Notifier } from "./notify.js";
import { lastSlot, nextSlot } from "./production.js";
import { playUrl, PLAY_REVIEW_HOURS, recordRelease } from "./reporters.js";
import type { Store } from "./store.js";
import { compareVersions, nextVersion, reservedVersion } from "./train.js";
import type { TrainGateApi } from "./trainGate.js";

/**
 * The Play train: merged work reaches Google Play the way the TestFlight train and the weekly App Store release
 * bring it to iPhones.
 *
 *   1. Build. When work that touches `paths` merged since the last Android build, the last train left
 *      `everyHours` ago (or the work includes an urgent fix: the fast lane), a "Ship Android x.y.z" issue
 *      announces it. `holdMinutes` later the runner dispatches the repo's release workflow (`workflow`, default
 *      android-play-release.yml) with the next versionCode (Play's highest plus one) and versionName; the workflow
 *      qualifies, signs and uploads it to the internal track (docs/play-release-contract.md). The runner follows the
 *      run and reports it.
 *   2. Production. On `production.weekday` at `hour`, the newest internal build that has been out for
 *      `minInternalHours` is promoted to production as a staged rollout at `userFraction`, after `holdHours`;
 *      playRollout.ts takes it from there (20% → 50% → everyone, halting on new crashes). A build carrying an
 *      urgent fix goes as soon as it's uploaded, after `fastLane.releaseHoldMinutes`; the hotfix label on that
 *      release issue sends it to everyone at once.
 *
 * First trains and first promotions wait for the owner's ready label. Signing keys stay in the repo's GitHub
 * environment; the runner only uses its Play key to read version codes and to promote.
 */

const PUBLISHER = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications";
const DEFAULT_WORKFLOW = "android-play-release.yml";
const CHECK_EVERY_MS = 2 * 60_000;
const FAST_CHECK_MS = 5 * 60_000;
const REFRESH_EVERY_MS = 60 * 60_000;
/**
 * How often to look for builds uploaded outside the train. Reading a track opens a Play edit, and Google caps the
 * edits created per day: a look every tick used the cap up, and then releases couldn't upload either (2026-12-27).
 */
const ADOPT_EVERY_MS = 60 * 60_000;
/** After Google says an app's daily edits are used up, how long the train opens none for that app. */
const QUOTA_PAUSE_MS = 60 * 60_000;
const FAST_HOLD_MINUTES = 10;
const FAST_RELEASE_HOLD_MINUTES = 30;
/** A dispatched run that hasn't shown up by then never started. */
const RUN_APPEAR_MS = 15 * 60_000;
const RUN_TIMEOUT_MS = 4 * 3_600_000;
const MAX_BUILD_HISTORY = 40;
/** A version PR whose CI hasn't finished by then is given up on. */
const BUMP_TIMEOUT_MS = 2 * 3_600_000;
/** The artifact a release run writes once the phone build is on the internal track (docs/play-release-contract.md). */
const RELEASE_ARTIFACT = "play-release";
const VERSION_PR = /^Android \S+ \(\d+\): version for the Google Play release/;
const PRODUCTION_DEFAULTS = { weekday: 2, hour: 10, minInternalHours: 48, holdHours: 4, userFraction: 0.2 };

/** Google refused an app's Play edit for the day's quota, just now or within QUOTA_PAUSE_MS. */
class PlayQuotaError extends Error {
  constructor(message: string, readonly fresh: boolean) {
    super(message);
  }
}

export interface PlayTrainDeps {
  config: RunnerConfig;
  store: Store;
  github: GitHubApi;
  notifier: Notifier;
  google: GoogleJson;
  notes?(input: ReleaseNotesInput): Promise<ReleaseNotes>;
  pullBody?(owner: string, repo: string, number: number): Promise<string>;
  /** The repository's train checks (trainGate.ts): a version PR touching their paths merges only once they pass. */
  gate?: TrainGateApi;
  now?: () => Date;
}

/** One merged change: its PR and, for isobot's work, the issue it fixed. */
export interface PlayChange { pr: number; issue: number | null; title: string }

/** A build the train put on the internal track. */
export interface PlayBuild {
  versionCode: number;
  versionName: string;
  sha: string;
  at: string;
  changes: PlayChange[];
  hotfix?: number[];
}

interface Pending {
  issue: number;
  /** The default branch when it was announced. */
  sha: string;
  changes: PlayChange[];
  notes: ReleaseNotes;
  announcedAt: string;
  refreshedAt?: string;
  hotfix?: number[];
}

interface Running extends Pending {
  versionCode: number;
  versionName: string;
  isobotId: string;
  startedAt: string;
  runId?: number;
  runUrl?: string;
  /** With `bump`: the version PR that merges before the workflow is dispatched. Unset once it merged. */
  bump?: { pr: number; branch: string; sha: string; openedAt: string };
}

interface PendingPromotion {
  issue: number;
  build: PlayBuild;
  changes: PlayChange[];
  notes: ReleaseNotes;
  announcedAt: string;
  fast?: number[];
}

interface Shipped { sha: string; at: string }

/** The tag prefix the release workflow pushes after an upload (play-release-contract.md: `android/v<version_name>`). */
const RELEASE_TAG_PREFIX = "android/v";

export function playKey(owner: string, repo: string, what: string): string {
  return `play:${owner}/${repo}:${what}`.toLowerCase();
}

/** The PR number a squash or merge commit names: "Title (#123)" or "Merge pull request #123". */
export function prFromMessage(message: string): number | null {
  const first = message.split("\n")[0];
  const m = /\(#(\d+)\)\s*$/.exec(first) ?? /^Merge pull request #(\d+)/.exec(first);
  return m ? Number(m[1]) : null;
}

/** Whether a file is under one of the train's paths (prefixes; no paths means every file). */
export function touches(files: string[], paths: string[] | undefined): boolean {
  if (!paths?.length) return true;
  return files.some(file => paths.some(p => file === p || file.startsWith(p.endsWith("/") ? p : `${p}/`)));
}

/**
 * The highest MAJOR.MINOR.PATCH in Play's release names ("3.5.8", "42 (3.5.8)"), leaving out names on a reserved line
 * (`reservedVersions`: Health.md's family beta 4.90.x on its closed track).
 */
export function highestName(names: string[], reserved: (version: string) => boolean = () => false): string | null {
  let best: string | null = null;
  for (const name of names) {
    const m = /(\d+)\.(\d+)\.(\d+)/.exec(name);
    if (m && !reserved(m[0]) && (!best || compareVersions(m[0], best) > 0)) best = m[0];
  }
  return best;
}

const CHANGELOG_SECTIONS = { new: "Added", improved: "Changed", fixed: "Fixed" } as const;
const GENERAL_NOTE = "Bug fixes and improvements.";

/** Sets `versionCode = N` and `versionName = "X.Y.Z"` in a Gradle file; throws when either line is missing. */
export function bumpGradle(text: string, code: number, name: string): string {
  const codeLine = /^(\s*versionCode\s*=\s*)\d+/m;
  const nameLine = /^(\s*versionName\s*=\s*")[^"]*(")/m;
  if (!codeLine.test(text) || !nameLine.test(text)) throw new Error("the Gradle file has no literal versionCode/versionName lines to update");
  return text.replace(codeLine, `$1${code}`).replace(nameLine, `$1${name}$2`);
}

/** Sets dotted key paths in a JSON document, keeping two-space indentation and a final newline. */
export function bumpJson(text: string, values: { key: string; value: string | number }[]): string {
  const doc = JSON.parse(text) as Record<string, unknown>;
  for (const { key, value } of values) {
    const parts = key.split(".");
    let node = doc as Record<string, unknown>;
    for (const part of parts.slice(0, -1)) {
      if (typeof node[part] !== "object" || node[part] === null) throw new Error(`${key} isn't in the JSON file`);
      node = node[part] as Record<string, unknown>;
    }
    if (!(parts.at(-1)! in node)) throw new Error(`${key} isn't in the JSON file`);
    node[parts.at(-1)!] = value;
  }
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** Whether a JSON document already has every dotted key at the given value. */
export function jsonHolds(text: string, values: { key: string; value: string | number }[]): boolean {
  const doc = JSON.parse(text) as unknown;
  return values.every(({ key, value }) => {
    let node = doc;
    for (const part of key.split(".")) {
      if (typeof node !== "object" || node === null) return false;
      node = (node as Record<string, unknown>)[part];
    }
    return node === value;
  });
}

/**
 * Adds a `## [X.Y.Z] - date` entry above the newest one, unless the version has one already. With `playOnlyMarker`
 * (an app whose store-free build hides Play-only notes), notes about buying or paying end with the marker, and an
 * entry left with only such notes gets a general one too, so the store-free build still has its version's entry.
 */
export function changelogEntry(text: string, name: string, date: string, notes: ReleaseNotes, playOnlyMarker?: string): string {
  if (new RegExp(`^## \\[${name.replaceAll(".", "\\.")}\\]`, "m").test(text)) return text;
  const marker = playOnlyMarker?.trim();
  const playOnly = (item: ReleaseNotes["items"][number]) => Boolean(marker) && (item.purchase === true || isPurchaseNote(item.text));
  const line = (item: ReleaseNotes["items"][number]) => {
    const t = item.text.replace(/\s+/g, " ").trim();
    return playOnly(item) ? `${t} ${marker}` : t;
  };
  // A store-free build needs a note of its own for the version (Health.md's CI checks its entry has one).
  const general = Boolean(marker) && notes.items.length > 0 && notes.items.every(playOnly);
  const sections = (Object.keys(CHANGELOG_SECTIONS) as (keyof typeof CHANGELOG_SECTIONS)[])
    .map(kind => ({ title: CHANGELOG_SECTIONS[kind], items: [...notes.items.filter(i => i.kind === kind).map(line), ...(general && kind === "improved" ? [GENERAL_NOTE] : [])] }))
    .filter(section => section.items.length);
  const body = sections.length
    ? sections.map(section => `### ${section.title}\n${section.items.map(item => `- ${item}`).join("\n")}`).join("\n\n")
    : `### Changed\n- ${GENERAL_NOTE}`;
  const entry = `## [${name}] - ${date}\n\n${body}\n\n`;
  const at = text.search(/^## \[/m);
  return at < 0 ? `${text.trimEnd()}\n\n${entry}` : text.slice(0, at) + entry + text.slice(at);
}

export class PlayTrain {
  private lastCheck = new Map<string, number>();
  private lastFast = new Map<string, number>();
  private promoting = new Set<string>();

  constructor(private deps: PlayTrainDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  repos(): { owner: string; repo: string; train: PlayTrainConfig }[] {
    return configuredRepos(this.deps.config)
      .map(({ owner, repo }) => ({ owner, repo, train: policyFor(this.deps.config, `${owner}/${repo}`).playTrain }))
      .filter((r): r is { owner: string; repo: string; train: PlayTrainConfig } => Boolean(r.train));
  }

  /**
   * Whether a promotion is being committed (a leader hands over only when none is). A dispatched build doesn't count:
   * its state is in shared cursors, so the next leader follows the run.
   */
  busy(): boolean {
    return this.promoting.size > 0;
  }

  async tick(): Promise<void> {
    for (const { owner, repo, train } of this.repos()) {
      const name = `${owner}/${repo}`;
      const at = this.now().getTime();
      if (at - (this.lastCheck.get(name) ?? -Infinity) < CHECK_EVERY_MS) continue;
      this.lastCheck.set(name, at);
      try {
        await this.adoptOutsideBuild(owner, repo, train);
      } catch (error) {
        this.warn(`${name} adopt`, error);
      }
      try {
        await this.buildStep(owner, repo, train);
      } catch (error) {
        this.warn(`${name}`, error);
      }
      if (!train.production) continue;
      try {
        await this.productionStep(owner, repo, train);
      } catch (error) {
        this.warn(`${name} production`, error);
      }
    }
  }

  // ---- Adopting builds uploaded outside the train ----

  /**
   * A build on the internal track the train didn't upload (its own run failed and someone dispatched the release
   * workflow by hand, or released locally) is recorded like its own: promotable after the usual soak, and what it
   * carries counts as shipped. Without this the weekly release has nothing to promote and the next train rebuilds
   * the same changes.
   */
  private async adoptOutsideBuild(owner: string, repo: string, train: PlayTrainConfig): Promise<void> {
    const { github, store } = this.deps;
    if (this.cursor<Running>(owner, repo, "running")) return;
    const shipped = this.cursor<Shipped>(owner, repo, "shipped");
    if (!shipped || !github.compare) return;
    // Kept in a cursor, so a restart or a new leader doesn't look again at once. Set first: a failed look waits too.
    const looked = Date.parse(store.cursor(playKey(owner, repo, "adopt-checked")) ?? "");
    if (this.now().getTime() - looked < ADOPT_EVERY_MS) return;
    this.set(owner, repo, "adopt-checked", this.now().toISOString());
    const internal = await this.internalBuild(train.packageName);
    if (!internal) return;
    // Another release process's version line (`reservedVersions`) is never the train's to adopt.
    if (internal.name && reservedVersion(train.reservedVersions)(internal.name)) return;
    const builds = this.cursor<PlayBuild[]>(owner, repo, "builds") ?? [];
    if (internal.code <= Math.max(0, ...builds.map(b => b.versionCode))) return;
    if (internal.code <= await this.productionCode(train.packageName)) return;

    const name = `${owner}/${repo}`;
    const found = await this.findUpload(owner, repo, train, shipped, internal);
    if (!found || (found.sha !== shipped.sha && !await github.contains(owner, repo, shipped.sha, found.sha).catch(() => false))) {
      // Untraceable, or older than what the train already shipped (a build from before the train started).
      if (found || store.cursor(playKey(owner, repo, "adopt-notice")) === String(internal.code)) return;
      this.set(owner, repo, "adopt-notice", String(internal.code));
      store.event(null, "play_train", `${name} Android ${internal.name ?? ""} (${internal.code}) is on internal but no release run or tag was found`);
      await this.deps.notifier.discord(`⚠️ **${name}** Google Play internal has version code ${internal.code}${internal.name ? ` (${internal.name})` : ""} that the Play train didn't upload, and I couldn't find the release run or \`${RELEASE_TAG_PREFIX}<version>\` tag for it. ` +
        `It isn't in the train's records, so the weekly production release won't promote it: someone should look.`);
      return;
    }
    const diff = await github.compare(owner, repo, shipped.sha, found.sha);
    const changes = found.sha === shipped.sha ? [] : await this.changes(owner, repo, shipped, diff.commits);
    const versionName = internal.name ?? found.tagName?.slice(RELEASE_TAG_PREFIX.length) ?? String(internal.code);
    const build: PlayBuild = { versionCode: internal.code, versionName, sha: found.sha, at: found.at, changes };
    builds.push(build);
    this.set(owner, repo, "builds", builds.slice(-MAX_BUILD_HISTORY));
    this.set(owner, repo, "shipped", { sha: found.sha, at: found.at } satisfies Shipped);
    this.set(owner, repo, "last", this.now().toISOString());
    this.set(owner, repo, "confirmed", "1");
    this.set(owner, repo, "code", String(Math.max(internal.code, Number(store.cursor(playKey(owner, repo, "code")) ?? 0) || 0)));
    const via = found.url ? ` (${found.url})` : "";
    // A waiting announcement listed work this build already carries: drop it, the next pass announces what's left.
    const pending = this.cursor<Pending>(owner, repo, "pending");
    if (pending) this.set(owner, repo, "pending", null);
    const ship = (await github.openIssues(owner, repo)).filter(i => /^Ship Android\b/.test(i.title) && !i.pullRequest);
    for (const issue of ship) {
      await github.comment(owner, repo, issue.number, `✅ Android ${versionName} (${internal.code}) was uploaded to the internal track outside the train${via}, so the train adopted it: it carries this work.`).catch(() => undefined);
      await github.closeIssue(owner, repo, issue.number).catch(() => undefined);
    }
    for (const change of changes) {
      if (change.issue && !ship.some(i => i.number === change.issue)) await github.comment(owner, repo, change.issue, `🤖 On Google Play internal testing in Android ${versionName} (${internal.code}), uploaded outside the train${via}.`).catch(() => undefined);
    }
    store.event(null, "play_train", `${name} adopted ${versionName} (${internal.code}) uploaded outside the train`);
    await this.deps.notifier.discord(`🤖 **${name}** Android ${versionName} (${internal.code}) was uploaded outside the Play train${via}; adopted with ${changes.length} change${changes.length === 1 ? "" : "s"}. It's promotable after the usual soak.`);
  }

  /** The release run (or at least the tagged commit) behind an internal build. */
  private async findUpload(owner: string, repo: string, train: PlayTrainConfig, shipped: Shipped, internal: { code: number; name: string | null }):
    Promise<{ sha: string; at: string; url?: string; tagName?: string } | null> {
    const { github } = this.deps;
    const tags = internal.name && github.tagCommits ? await github.tagCommits(owner, repo, RELEASE_TAG_PREFIX).catch(() => []) : [];
    const tag = tags.find(t => t.name === `${RELEASE_TAG_PREFIX}${internal.name}`);
    const workflow = train.workflow ?? DEFAULT_WORKFLOW;
    const runs = github.workflowRuns ? await github.workflowRuns(owner, repo, workflow, new Date(Date.parse(shipped.at) - 86_400_000).toISOString()).catch(() => []) : [];
    const finished = runs.filter(r => r.status === "completed");
    const code = `(${internal.code})`;
    const candidates = tag ? finished.filter(r => r.headSha === tag.sha) : finished.filter(r => r.name.includes(code));
    // Newest first: the run that uploaded it, which wrote the contract's artifact (a later step may have failed).
    for (const run of candidates) {
      const uploaded = run.conclusion === "success" || (await github.runArtifacts?.(owner, repo, run.id).catch(() => []) ?? []).includes(RELEASE_ARTIFACT);
      if (uploaded) return { sha: tag?.sha ?? run.headSha, at: run.updatedAt ?? run.createdAt, url: run.url, ...(tag ? { tagName: tag.name } : {}) };
    }
    // A tag without a findable run: the upload time is unknown, so the soak starts now.
    return tag ? { sha: tag.sha, at: this.now().toISOString(), tagName: tag.name } : null;
  }

  /** Logs a failed step. A step that only found its app paused for the quota says nothing: the refusal was logged. */
  private warn(step: string, error: unknown): void {
    if (error instanceof PlayQuotaError && !error.fresh) return;
    console.warn(`[play-train] ${step}: ${(error as Error).message}`);
  }

  /**
   * Opens a Play edit. Once Google refuses one for the daily quota, that app opens none for QUOTA_PAUSE_MS: a waiting
   * build asked again every tick (2026-12-27). The pause is a cursor, so a restart or a new leader keeps it.
   */
  private async openEdit(pkg: string): Promise<{ id: string }> {
    const { google, store } = this.deps;
    const pauseKey = `play-quota:${pkg}`;
    const until = Date.parse(store.cursor(pauseKey) ?? "");
    if (this.now().getTime() < until) throw new PlayQuotaError(`Play's daily edit quota is used up; next try ${new Date(until).toISOString()}`, false);
    let edit: { id?: string };
    try {
      edit = await google.json(PUBLISHER_SCOPE, `${PUBLISHER}/${pkg}/edits`, { method: "POST", body: {} }) as { id?: string };
    } catch (error) {
      const message = (error as Error).message;
      if (!/edit creation quota/i.test(message)) throw error;
      const next = new Date(this.now().getTime() + QUOTA_PAUSE_MS).toISOString();
      store.setCursor(pauseKey, next);
      throw new PlayQuotaError(`${message} Next try ${next}.`, true);
    }
    if (!edit?.id) throw new Error(`couldn't open a Play edit for ${pkg}`);
    return { id: edit.id };
  }

  /** The internal track's highest phone version code and its release's name. */
  private async internalBuild(pkg: string): Promise<{ code: number; name: string | null } | null> {
    const g = this.deps.google;
    const edit = await this.openEdit(pkg);
    try {
      const t = await g.json(PUBLISHER_SCOPE, `${PUBLISHER}/${pkg}/edits/${edit.id}/tracks/internal`) as { releases?: { name?: string; versionCodes?: string[] }[] } | null;
      let best: { code: number; name: string | null } | null = null;
      for (const rel of t?.releases ?? []) {
        const code = Math.max(0, ...(rel.versionCodes ?? []).map(Number).filter(Number.isFinite));
        if (code > (best?.code ?? 0)) best = { code, name: highestName([rel.name ?? ""]) };
      }
      return best;
    } finally {
      await g.json(PUBLISHER_SCOPE, `${PUBLISHER}/${pkg}/edits/${edit.id}`, { method: "DELETE" }).catch(() => undefined);
    }
  }

  // ---- Build: merged work → internal track ----

  private cursor<T>(owner: string, repo: string, what: string): T | null {
    const raw = this.deps.store.cursor(playKey(owner, repo, what));
    return raw ? JSON.parse(raw) as T : null;
  }

  private set(owner: string, repo: string, what: string, value: unknown): void {
    this.deps.store.setCursor(playKey(owner, repo, what), value === null ? "" : typeof value === "string" ? value : JSON.stringify(value));
  }

  private appName(train: PlayTrainConfig, repo: string): string {
    return train.name ?? repo;
  }

  private holdMinutes(train: PlayTrainConfig, pending: Pick<Pending, "hotfix">): number {
    return pending.hotfix?.length && train.fastLane ? Math.min(train.holdMinutes, train.fastLane.holdMinutes ?? FAST_HOLD_MINUTES) : train.holdMinutes;
  }

  private async buildStep(owner: string, repo: string, train: PlayTrainConfig): Promise<void> {
    const running = this.cursor<Running>(owner, repo, "running");
    if (running) return this.follow(owner, repo, train, running);
    const pending = this.cursor<Pending>(owner, repo, "pending");
    if (pending) return this.waitOrStart(owner, repo, train, pending);

    const { github, store } = this.deps;
    const name = `${owner}/${repo}`;
    const now = this.now();
    const last = store.cursor(playKey(owner, repo, "last"));
    const due = !last || now.getTime() - Date.parse(last) >= train.everyHours * 3_600_000;
    if (!due) {
      if (!train.fastLane || now.getTime() - (this.lastFast.get(name) ?? -Infinity) < FAST_CHECK_MS) return;
      this.lastFast.set(name, now.getTime());
    }
    const shipped = this.cursor<Shipped>(owner, repo, "shipped");
    const branch = await github.defaultBranch(owner, repo);
    if (!shipped) {
      // Nothing on record yet: start from today's default branch, so the first train carries only new work.
      const head = await github.compare!(owner, repo, branch, branch);
      this.set(owner, repo, "shipped", { sha: head.head, at: now.toISOString() } satisfies Shipped);
      store.event(null, "play_train", `${name}: Play train starts from ${head.head.slice(0, 12)}`);
      return;
    }
    const diff = await github.compare!(owner, repo, shipped.sha, branch);
    if (diff.head === shipped.sha) return;
    const tagged = await this.releaseTagged(owner, repo, diff.commits);
    if (tagged) {
      // A release built outside the train (a hand-dispatched run of the release workflow) tagged this commit:
      // what it contains is on Play already, so the train only ships what came after it.
      this.set(owner, repo, "shipped", { sha: tagged.sha, at: now.toISOString() } satisfies Shipped);
      store.event(null, "play_train", `${name}: ${tagged.name} already ships ${tagged.sha.slice(0, 12)}; Play train moves on from there`);
      return;
    }
    if (diff.files && !touches(diff.files, train.paths)) {
      // Merged work that doesn't touch the Android app: nothing to build, and later notes shouldn't list it.
      this.set(owner, repo, "shipped", { sha: diff.head, at: now.toISOString() } satisfies Shipped);
      return;
    }
    if (diff.commits.length && diff.commits.every(c => VERSION_PR.test(c.message.split("\n")[0]))) {
      // Only the train's own version PR since the last build (a run that failed after it merged): nothing new to ship.
      this.set(owner, repo, "shipped", { sha: diff.head, at: shipped.at } satisfies Shipped);
      return;
    }
    const changes = await this.changes(owner, repo, shipped, diff.commits);
    const hotfix = train.fastLane ? await this.hotfixes(owner, repo, changes, train) : [];
    if (!due && !hotfix.length) return;
    const notes = await this.notesFor(owner, repo, train, changes);
    const next: Pending = { issue: 0, sha: diff.head, changes, notes, announcedAt: now.toISOString(), ...(hotfix.length ? { hotfix } : {}) };
    const issue = await github.createIssue(owner, repo, `Ship Android ${this.appName(train, repo)}`, this.issueBody(train, next), []);
    next.issue = issue.number;
    this.set(owner, repo, "pending", next);
    store.event(null, "play_train", `${name} Android announced in #${issue.number}${hotfix.length ? " (fast lane)" : ""}`);
    const labels = this.deps.config.labels;
    await this.deps.notifier.discord(`${hotfix.length ? "🚑" : "🤖"} **${name}** Android build is next: ${changes.length} change${changes.length === 1 ? "" : "s"}` +
      `${hotfix.length ? `, fast lane for ${hotfix.map(n => `#${n}`).join(", ")}` : ""}. ` +
      `Builds in ${this.holdMinutes(train, next)} min unless \`${labels.stop}\` lands on <${issue.url}>`);
  }

  /** The newest of `commits` an `android/v*` release tag points at (the release workflow tags what it uploaded), or null. */
  private async releaseTagged(owner: string, repo: string, commits: { sha: string }[]): Promise<{ name: string; sha: string } | null> {
    if (!commits.length || !this.deps.github.tagCommits) return null;
    const tags = await this.deps.github.tagCommits(owner, repo, RELEASE_TAG_PREFIX).catch(() => []);
    if (!tags.length) return null;
    for (const commit of [...commits].reverse()) {
      const tag = tags.find(t => t.sha === commit.sha);
      if (tag) return { name: tag.name, sha: commit.sha };
    }
    return null;
  }

  /** The changes in `commits`, newest last, with the isobot issue each fixed (from its `isobot/<n>-…` branch). */
  private async changes(owner: string, repo: string, shipped: Shipped, commits: { sha: string; message: string }[]): Promise<PlayChange[]> {
    // A day's margin: only the mapping from PR to issue comes from here; which changes count comes from the commits.
    const since = new Date(Date.parse(shipped.at) - 86_400_000).toISOString();
    const pulls = await this.deps.github.mergedPulls?.(owner, repo, since).catch(() => []) ?? [];
    const issueOf = new Map(pulls.map(p => [p.number, /^isobot\/(\d+)-/.exec(p.headRef)?.[1]]));
    const out: PlayChange[] = [];
    for (const commit of commits) {
      const pr = prFromMessage(commit.message);
      if (!pr || out.some(c => c.pr === pr)) continue;
      // The train's own version PRs aren't changes to ship.
      if (VERSION_PR.test(commit.message.split("\n")[0])) continue;
      const issue = issueOf.get(pr);
      out.push({ pr, issue: issue ? Number(issue) : null, title: commit.message.split("\n")[0].replace(/\s*\(#\d+\)\s*$/, "").replace(/^Merge pull request #\d+ from \S+/, "").trim() || `PR #${pr}` });
    }
    return out;
  }

  /** Issues among the changes with the hotfix label (Play crash-audit issues included: they're this app's). */
  private async hotfixes(owner: string, repo: string, changes: PlayChange[], train: PlayTrainConfig): Promise<number[]> {
    const label = this.deps.config.labels.hotfix.toLowerCase();
    const found: number[] = [];
    for (const change of changes) {
      if (!change.issue) continue;
      const issue = await this.deps.github.issue(owner, repo, change.issue).catch(() => null);
      if (!issue?.labels.some(l => l.toLowerCase() === label)) continue;
      if (train.paths?.length && this.deps.github.pullFiles) {
        // Another platform's fix doesn't hurry the Android build. Unknown files count: better early than left waiting.
        const files = await this.deps.github.pullFiles(owner, repo, change.pr).catch(() => null);
        if (files?.length && !touches(files, train.paths)) continue;
      }
      found.push(change.issue);
    }
    return found;
  }

  private issueBody(train: PlayTrainConfig, pending: Pick<Pending, "sha" | "changes" | "notes" | "hotfix">): string {
    const labels = this.deps.config.labels;
    const list = pending.changes.length
      ? pending.changes.map(c => `- ${c.issue ? `#${c.issue} ` : ""}${c.title} (PR #${c.pr})${pending.hotfix?.includes(c.issue ?? -1) ? " 🚑" : ""}`).join("\n")
      : "- (changes without a PR)";
    const fast = pending.hotfix?.length
      ? `🚑 **Fast lane** for ${pending.hotfix.map(n => `#${n}`).join(", ")} (\`${labels.hotfix}\`): this build didn't wait for the daily slot` +
        `${train.production ? ", and it goes to production as soon as it's on the internal track, without the soak" : ""}.\n\n`
      : "";
    const when = `Builds ${this.holdMinutes(train, pending)} minutes after this issue was opened. Add \`${labels.stop}\` or close the issue to hold it, ` +
      `or \`${labels.ready}\` to build it right away.`;
    return `## isobot Play train\n\n${fast}The Android app from \`${pending.sha.slice(0, 12)}\` is built by \`${train.workflow ?? DEFAULT_WORKFLOW}\`, ` +
      `signed and uploaded to the Google Play **internal** track, with the next version code. Changes:\n\n${list}\n\n` +
      `**What's new**\n\n${quote(pending.notes.whatsNew)}\n\n${when}`;
  }

  private async waitOrStart(owner: string, repo: string, train: PlayTrainConfig, pending: Pending): Promise<void> {
    const { github, store } = this.deps;
    const labels = this.deps.config.labels;
    const now = this.now();
    const issue = await github.issue(owner, repo, pending.issue);
    if (issue.state === "closed" || issue.labels.some(l => l.toLowerCase() === labels.stop.toLowerCase())) {
      this.set(owner, repo, "pending", null);
      this.set(owner, repo, "last", now.toISOString());
      await github.comment(owner, repo, pending.issue, `🛑 Held. The changes stay queued for the next Play train in ${train.everyHours}h.`).catch(() => undefined);
      return;
    }
    pending = await this.refresh(owner, repo, train, pending);
    // No first-train approval: it builds after the hold, or at once when the owner adds the ready label.
    const by = issue.labels.some(l => l.toLowerCase() === labels.ready.toLowerCase()) ? await github.labeledBy(owner, repo, pending.issue, labels.ready) : null;
    const goNow = by && await isOwnLogin(github, by);
    if (!goNow && now.getTime() - Date.parse(pending.announcedAt) < this.holdMinutes(train, pending) * 60_000) return;
    await this.start(owner, repo, train, pending);
  }

  /** Brings a waiting train up to date: newer commits, and urgent fixes merged or marked since (fast lane). */
  private async refresh(owner: string, repo: string, train: PlayTrainConfig, pending: Pending): Promise<Pending> {
    const every = train.fastLane && !pending.hotfix?.length ? FAST_CHECK_MS : REFRESH_EVERY_MS;
    const now = this.now();
    if (now.getTime() - Date.parse(pending.refreshedAt ?? pending.announcedAt) < every) return pending;
    const { github, store } = this.deps;
    const shipped = this.cursor<Shipped>(owner, repo, "shipped")!;
    const diff = await github.compare!(owner, repo, shipped.sha, await github.defaultBranch(owner, repo));
    const changes = diff.head === pending.sha ? pending.changes : await this.changes(owner, repo, shipped, diff.commits);
    const hotfix = train.fastLane ? await this.hotfixes(owner, repo, changes, train) : [];
    const added = hotfix.filter(n => !pending.hotfix?.includes(n));
    let next: Pending = { ...pending, sha: diff.head, changes, refreshedAt: now.toISOString(), hotfix: hotfix.length ? hotfix : undefined };
    if (diff.head !== pending.sha) {
      next = { ...next, notes: await this.notesFor(owner, repo, train, changes) };
      await github.editIssue(owner, repo, pending.issue, `Ship Android ${this.appName(train, repo)}`, this.issueBody(train, next));
    }
    if (added.length) {
      await github.comment(owner, repo, pending.issue, `🚑 Now carries the urgent fix${added.length === 1 ? "" : "es"} ${added.map(n => `#${n}`).join(", ")}: ` +
        `it takes the fast lane and builds ${this.holdMinutes(train, next)} minutes after it was announced.`);
    }
    this.set(owner, repo, "pending", next);
    return next;
  }

  /**
   * Reads Play's highest version code and name across tracks, inside a throwaway edit. Codes count on every phone track
   * (Play's are global); names on a reserved line (`reserved`) don't.
   */
  async playVersions(pkg: string, reserved: (version: string) => boolean = () => false): Promise<{ code: number; name: string | null }> {
    const g = this.deps.google;
    const edit = await this.openEdit(pkg);
    try {
      const r = await g.json(PUBLISHER_SCOPE, `${PUBLISHER}/${pkg}/edits/${edit.id}/tracks`) as { tracks?: { track?: string; releases?: { name?: string; versionCodes?: string[] }[] }[] } | null;
      // Phone tracks only: form-factor tracks ("wear:internal") use their own code range (Vox.md's Wear codes are the phone's + 1,000,000).
      const releases = (r?.tracks ?? []).filter(t => !t.track?.includes(":")).flatMap(t => t.releases ?? []);
      const code = Math.max(0, ...releases.flatMap(rel => (rel.versionCodes ?? []).map(Number)).filter(Number.isFinite));
      return { code, name: highestName(releases.map(rel => rel.name ?? ""), reserved) };
    } finally {
      await g.json(PUBLISHER_SCOPE, `${PUBLISHER}/${pkg}/edits/${edit.id}`, { method: "DELETE" }).catch(() => undefined);
    }
  }

  private async start(owner: string, repo: string, train: PlayTrainConfig, pending: Pending): Promise<void> {
    const { github, store } = this.deps;
    const name = `${owner}/${repo}`;
    const play = await this.playVersions(train.packageName, reservedVersion(train.reservedVersions));
    // Play only lists committed releases, but an upload whose commit failed (e.g. a missing permission) still uses up
    // its version code ("Version code 12 has already been used"). So never go below the last code this train sent.
    const versionCode = Math.max(play.code, Number(store.cursor(playKey(owner, repo, "code")) ?? 0) || 0) + 1;
    const versionName = nextVersion(play.name);
    const isobotId = `isobot-${repo}-${versionCode}`.toLowerCase().replace(/[^a-z0-9-]/g, "-");
    const running: Running = { ...pending, versionCode, versionName, isobotId, startedAt: this.now().toISOString() };
    if (!train.bump) return this.dispatch(owner, repo, train, running);
    const began = this.now().getTime();
    try {
      const bump = await this.openBump(owner, repo, train.bump, running);
      if (!bump) {
        // The default branch already holds this version (an earlier run's version PR merged, or someone set it by
        // hand): an empty version PR would only wait on CI for nothing, so the build starts from the branch's head.
        const reason = `the default branch already has ${versionName} (${versionCode})`;
        store.event(null, "train_step", `${name} Android ${versionName} version PR skipped: ${reason}`,
          { type: "train_step", v: 1, repo: name, version: versionName, build: String(versionCode), step: "version PR", ok: true, ms: this.now().getTime() - began, skipped: reason });
        await github.comment(owner, repo, pending.issue, `📝 No version PR: the default branch already sets ${versionName} (${versionCode}), so the build starts from its head.`).catch(() => undefined);
        return this.dispatch(owner, repo, train, running);
      }
      running.bump = bump;
      store.event(null, "train_step", `${name} Android ${versionName} version PR #${bump.pr} opened in ${Math.round((this.now().getTime() - began) / 1000)}s`,
        { type: "train_step", v: 1, repo: name, version: versionName, build: String(versionCode), step: "version PR", ok: true, ms: this.now().getTime() - began });
    } catch (error) {
      this.set(owner, repo, "pending", null);
      this.set(owner, repo, "last", this.now().toISOString());
      const why = (error as Error).message.slice(0, 500);
      store.event(null, "play_train", `${name} Android version PR failed: ${why}`);
      await github.comment(owner, repo, pending.issue, `❌ Couldn't open the version PR for ${versionName}: ${why}\n\nThe changes stay queued for the next Play train in ${train.everyHours}h.`).catch(() => undefined);
      await this.deps.notifier.discord(`❌ **${name}** Play train couldn't open its version PR: ${why.slice(0, 200)}`);
      return;
    }
    this.set(owner, repo, "running", running);
    this.set(owner, repo, "pending", null);
    store.event(null, "play_train", `${name} Android ${versionName} (${versionCode}) version PR #${running.bump.pr}`);
    await github.comment(owner, repo, pending.issue, `📝 Version PR #${running.bump.pr} sets ${versionName} (${versionCode}) in the repo; the build starts once its CI is green and it's merged.`);
  }

  /**
   * A PR from the default branch's tip that commits the release's version (Gradle, JSON, changelog). Null when
   * every file already says so: there is nothing to commit.
   */
  private async openBump(owner: string, repo: string, bump: PlayBumpConfig, running: Running): Promise<NonNullable<Running["bump"]> | null> {
    const { github } = this.deps;
    if (!github.fileAt || !github.commitFiles) throw new Error("this GitHub client can't write files");
    const branch = await github.defaultBranch(owner, repo);
    const base = (await github.compare!(owner, repo, branch, branch)).head;
    const read = async (file: string) => (await github.fileAt!(owner, repo, base, file)).toString("utf8");
    const files: { path: string; content: string }[] = [];
    if (bump.gradle) {
      const text = await read(bump.gradle);
      const next = bumpGradle(text, running.versionCode, running.versionName);
      if (next !== text) files.push({ path: bump.gradle, content: next });
    }
    for (const j of bump.json ?? []) {
      const values = [...(j.name ? [{ key: j.name, value: running.versionName }] : []), ...(j.code ? [{ key: j.code, value: running.versionCode }] : [])];
      const text = await read(j.path);
      const next = bumpJson(text, values);
      // Compared as values, not text: a file formatted another way that already holds the version needs no PR.
      if (!jsonHolds(text, values)) files.push({ path: j.path, content: next });
    }
    if (bump.changelog) {
      const text = await read(bump.changelog);
      const next = changelogEntry(text, running.versionName, this.now().toISOString().slice(0, 10), running.notes, bump.playOnlyMarker);
      if (next !== text) files.push({ path: bump.changelog, content: next });
    }
    if (!files.length) return null;
    const title = `Android ${running.versionName} (${running.versionCode}): version for the Google Play release`;
    const head = `isobot/play-version-${running.versionCode}`;
    const sha = await github.commitFiles(owner, repo, head, base, `${title}\n\nFor the Play train's release in #${running.issue}.`, files);
    const pull = await github.createPull(owner, repo, { head, base: branch, title,
      body: `The Play train commits the version it's about to release, so the tagged commit carries it (F-Droid, tag-based workflows and local builds read it). ` +
        `isobot merges this once CI is green, then builds the release (#${running.issue}).` });
    // The train checks start now, beside CI, not at the next look.
    await this.deps.gate?.check(owner, repo, { number: pull.number, sha, branch: head }, "play").catch(error => console.warn(`[play-train] ${owner}/${repo}: train checks: ${(error as Error).message}`));
    return { pr: pull.number, branch: head, sha, openedAt: this.now().toISOString() };
  }

  /** Waits for the version PR's CI, merges it, and starts the build. */
  private async followBump(owner: string, repo: string, train: PlayTrainConfig, running: Running): Promise<void> {
    const { github } = this.deps;
    const bump = running.bump!;
    // Started beside CI, so the two run at once.
    const gate = this.deps.gate ? await this.deps.gate.check(owner, repo, { number: bump.pr, sha: bump.sha, branch: bump.branch }, "play") : { state: "none" as const };
    const ci = await github.ciState(owner, repo, bump.sha);
    if (ci === "pending" || (ci !== "failure" && gate.state === "running")) {
      if (this.now().getTime() - Date.parse(bump.openedAt) < BUMP_TIMEOUT_MS) return;
      await github.closePull(owner, repo, bump.pr).catch(() => undefined);
      return this.failed(owner, repo, train, running, `version PR #${bump.pr}'s ${ci === "pending" ? "CI" : "train checks"} didn't finish in ${BUMP_TIMEOUT_MS / 3_600_000} h`);
    }
    if (ci === "failure") {
      await github.closePull(owner, repo, bump.pr).catch(() => undefined);
      return this.failed(owner, repo, train, running, `version PR #${bump.pr} failed CI`);
    }
    if (gate.state === "fail") {
      await github.comment(owner, repo, bump.pr, `❌ The repository's train checks failed on this version PR, so it won't merge:\n\n${gate.summary ?? ""}`).catch(() => undefined);
      await github.closePull(owner, repo, bump.pr).catch(() => undefined);
      return this.failed(owner, repo, train, running, `version PR #${bump.pr} failed the train checks (${gate.seconds ?? "?"}s; output on the PR)`);
    }
    try {
      await github.merge(owner, repo, bump.pr, bump.sha, `Android ${running.versionName} (${running.versionCode}): version for the Google Play release (#${bump.pr})`);
    } catch (error) {
      const message = (error as Error).message;
      // Every check seen so far is green, but a required one hasn't reported or finished yet (a job behind a
      // `needs:` or queued on a self-hosted runner): wait and try again until the version PR's deadline.
      if (MERGE_RACE.test(message) && this.now().getTime() - Date.parse(bump.openedAt) < BUMP_TIMEOUT_MS) return;
      await github.closePull(owner, repo, bump.pr).catch(() => undefined);
      return this.failed(owner, repo, train, running, `version PR #${bump.pr} couldn't merge: ${message.slice(0, 300)}`);
    }
    await this.dispatch(owner, repo, train, { ...running, bump: undefined, startedAt: this.now().toISOString() });
  }

  private async dispatch(owner: string, repo: string, train: PlayTrainConfig, running: Running): Promise<void> {
    const { github, store } = this.deps;
    const name = `${owner}/${repo}`;
    const { versionCode, versionName, isobotId } = running;
    const pending = running;
    const workflow = train.workflow ?? DEFAULT_WORKFLOW;
    try {
      await github.dispatchWorkflow!(owner, repo, workflow, await github.defaultBranch(owner, repo), {
        version_code: String(versionCode), version_name: versionName, release_notes: pending.notes.whatsNew.slice(0, 500), isobot_id: isobotId,
      });
    } catch (error) {
      // A missing or broken workflow isn't retried every pass: the work waits for the next train.
      this.set(owner, repo, "pending", null);
      this.set(owner, repo, "running", null);
      this.set(owner, repo, "last", this.now().toISOString());
      const why = (error as Error).message.slice(0, 500);
      store.event(null, "play_train", `${name} Android dispatch failed: ${why}`);
      await github.comment(owner, repo, pending.issue, `❌ Couldn't start \`${workflow}\`: ${why}\n\nThe changes stay queued for the next Play train in ${train.everyHours}h.`).catch(() => undefined);
      await this.deps.notifier.discord(`❌ **${name}** Play train couldn't start \`${workflow}\`: ${why.slice(0, 200)}`);
      return;
    }
    this.set(owner, repo, "running", running);
    this.set(owner, repo, "pending", null);
    this.set(owner, repo, "code", String(versionCode));
    store.event(null, "play_train", `${name} Android ${versionName} (${versionCode}) dispatched to ${workflow}`);
    await github.comment(owner, repo, pending.issue, `🏗 Dispatched \`${workflow}\` for **${versionName}** (version code ${versionCode}): it builds, signs and uploads to the internal track.`);
  }

  /** Follows a dispatched release run to its end. */
  private async follow(owner: string, repo: string, train: PlayTrainConfig, running: Running): Promise<void> {
    const { github } = this.deps;
    if (running.bump) return this.followBump(owner, repo, train, running);
    const now = this.now();
    const workflow = train.workflow ?? DEFAULT_WORKFLOW;
    let run: WorkflowRun | null = null;
    if (running.runId) {
      run = await github.workflowRun!(owner, repo, running.runId);
    } else {
      // A little before the dispatch: GitHub's clock and this Mac's can differ by a few seconds.
      const runs = await github.workflowRuns!(owner, repo, workflow, new Date(Date.parse(running.startedAt) - 120_000).toISOString());
      run = runs.find(r => r.name.includes(running.isobotId)) ?? null;
      if (run) this.set(owner, repo, "running", { ...running, runId: run.id, runUrl: run.url } satisfies Running);
      else if (now.getTime() - Date.parse(running.startedAt) > RUN_APPEAR_MS) {
        return this.failed(owner, repo, train, running, `the \`${workflow}\` run never showed up (does the workflow exist on the default branch?)`);
      }
    }
    if (!run || run.status !== "completed") {
      if (now.getTime() - Date.parse(running.startedAt) > RUN_TIMEOUT_MS) return this.failed(owner, repo, train, running, `the run took over ${RUN_TIMEOUT_MS / 3_600_000} h`, run?.url);
      return;
    }
    if (run.conclusion !== "success") {
      // The phone build reached the internal track (the contract's artifact exists) and something after it failed,
      // like Vox.md's Wear upload or listing sync: the release happened, so it counts, with a warning.
      const artifacts = await github.runArtifacts?.(owner, repo, run.id).catch(() => []) ?? [];
      if (!artifacts.includes(RELEASE_ARTIFACT)) return this.failed(owner, repo, train, running, `the run ended ${run.conclusion ?? "without a result"}`, run.url);
      return this.succeeded(owner, repo, train, running, run, `the run ended ${run.conclusion ?? "without a result"} after the upload`);
    }
    await this.succeeded(owner, repo, train, running, run);
  }

  private async succeeded(owner: string, repo: string, train: PlayTrainConfig, running: Running, run: WorkflowRun, warning?: string): Promise<void> {
    const { github, store } = this.deps;
    const name = `${owner}/${repo}`;
    const now = this.now();
    const build: PlayBuild = {
      versionCode: running.versionCode, versionName: running.versionName, sha: run.headSha, at: now.toISOString(), changes: running.changes,
      ...(running.hotfix?.length && train.fastLane ? { hotfix: running.hotfix } : {}),
    };
    const builds = this.cursor<PlayBuild[]>(owner, repo, "builds") ?? [];
    builds.push(build);
    this.set(owner, repo, "builds", builds.slice(-MAX_BUILD_HISTORY));
    this.set(owner, repo, "shipped", { sha: run.headSha, at: running.announcedAt } satisfies Shipped);
    this.set(owner, repo, "last", now.toISOString());
    this.set(owner, repo, "confirmed", "1");
    this.set(owner, repo, "running", null);
    for (const change of running.changes) {
      if (change.issue) await github.comment(owner, repo, change.issue, `🤖 On Google Play internal testing in Android ${running.versionName} (${running.versionCode}), #${running.issue}.`).catch(() => undefined);
    }
    await github.comment(owner, repo, running.issue, `✅ **${running.versionName}** (${running.versionCode}) is on the internal track: ${run.url}` +
      `${warning ? `\n\n⚠️ But ${warning}: check the jobs after the phone upload (Wear, listing, tag).` : ""}` +
      `${train.production ? (build.hotfix ? "\n\n🚑 It carries urgent fixes, so it goes to production next, without the soak." : "\n\nThe weekly production release picks it up once it has been out for a while.") : ""}`);
    await github.closeIssue(owner, repo, running.issue).catch(() => undefined);
    store.event(null, "play_train", `${name} Android ${running.versionName} (${running.versionCode}) on internal`);
    await this.deps.notifier.discord(`🤖 **${name}** Android ${running.versionName} (${running.versionCode}) is on Google Play internal testing with ${running.changes.length} change${running.changes.length === 1 ? "" : "s"}.` +
      `${warning ? ` ⚠️ ${warning}: ${run.url}` : ""}`);
  }

  private async failed(owner: string, repo: string, train: PlayTrainConfig, running: Running, why: string, url?: string): Promise<void> {
    const { github, store } = this.deps;
    const name = `${owner}/${repo}`;
    this.set(owner, repo, "running", null);
    this.set(owner, repo, "last", this.now().toISOString());
    store.event(null, "play_train", `${name} Android ${running.versionName} failed: ${why}`);
    await github.comment(owner, repo, running.issue, `❌ Android ${running.versionName} (${running.versionCode}) didn't reach Google Play: ${why}.${url ? ` Run: ${url}` : ""} ` +
      `The changes stay queued for the next Play train in ${train.everyHours}h.`).catch(() => undefined);
    await this.deps.notifier.discord(`❌ **${name}** Android ${running.versionName} didn't reach Google Play: ${why}. <https://github.com/${name}/issues/${running.issue}>`);
  }

  private async notesFor(owner: string, repo: string, train: PlayTrainConfig, changes: PlayChange[]): Promise<ReleaseNotes> {
    const jobs = changes.map(c => ({ title: c.title }));
    if (!this.deps.notes || !changes.length) return changes.length ? fallbackNotes(jobs) : { headline: "", items: [], whatsNew: "Bug fixes and improvements." };
    try {
      const input = await Promise.all(changes.map(async c => ({
        number: c.issue ?? c.pr, title: c.title,
        summary: this.deps.pullBody ? summaryText(await this.deps.pullBody(owner, repo, c.pr).catch(() => "")) : "",
      })));
      return cleanNotes(await this.deps.notes({ app: this.appName(train, repo), version: "Android", changes: input }));
    } catch (error) {
      console.warn(`[play-train] ${owner}/${repo}: release notes fell back to PR titles: ${(error as Error).message}`);
      return fallbackNotes(jobs);
    }
  }

  // ---- Production: internal → staged production rollout ----

  private settings(train: PlayTrainConfig) {
    return { ...PRODUCTION_DEFAULTS, ...train.production };
  }

  private async productionStep(owner: string, repo: string, train: PlayTrainConfig): Promise<void> {
    const { github, store } = this.deps;
    const labels = this.deps.config.labels;
    const name = `${owner}/${repo}`;
    const s = this.settings(train);
    const now = this.now();
    const pending = this.cursor<PendingPromotion>(owner, repo, "production-pending");
    if (pending) {
      const issue = await github.issue(owner, repo, pending.issue);
      if (issue.state === "closed" || issue.labels.some(l => l.toLowerCase() === labels.stop.toLowerCase())) {
        this.set(owner, repo, "production-pending", null);
        if (pending.fast) this.clearFast(owner, repo, pending.build.versionCode);
        await github.comment(owner, repo, pending.issue, `🛑 Not promoted. The build waits for the ${pending.fast ? "" : "next "}weekly production release.`).catch(() => undefined);
        return;
      }
      // No first-release approval: it promotes after the hold, or at once when the owner adds the ready label.
      const by = issue.labels.some(l => l.toLowerCase() === labels.ready.toLowerCase()) ? await github.labeledBy(owner, repo, pending.issue, labels.ready) : null;
      const goNow = by && await isOwnLogin(github, by);
      const hold = pending.fast ? (train.fastLane?.releaseHoldMinutes ?? FAST_RELEASE_HOLD_MINUTES) * 60_000 : s.holdHours * 3_600_000;
      if (!goNow && now.getTime() - Date.parse(pending.announcedAt) < hold) return;
      const everyone = Boolean(pending.fast) && issue.labels.some(l => l.toLowerCase() === labels.hotfix.toLowerCase());
      this.promoting.add(name);
      try {
        await this.promote(owner, repo, train, pending, everyone);
      } finally {
        this.promoting.delete(name);
      }
      return;
    }

    const builds = this.cursor<PlayBuild[]>(owner, repo, "builds") ?? [];
    if (!builds.length) return;
    // Nothing to decide before the weekly slot without an urgent build, so don't spend a Play edit on it.
    const slot = lastSlot(now, s.weekday, s.hour);
    const handled = store.cursor(playKey(owner, repo, "production-slot"));
    const slotHandled = Boolean(handled) && Date.parse(handled!) >= slot.getTime();
    if (slotHandled && !(train.fastLane && builds.some(b => b.hotfix?.length))) return;
    const production = await this.productionCode(train.packageName);
    const ahead = builds.filter(b => b.versionCode > production);
    if (ahead.length !== builds.length) this.set(owner, repo, "builds", ahead);
    let pick: PlayBuild | undefined;
    let fast: number[] | undefined;
    if (train.fastLane) {
      pick = [...ahead].reverse().find(b => b.hotfix?.length);
      if (pick) fast = [...new Set(ahead.filter(b => b.versionCode <= pick!.versionCode).flatMap(b => b.hotfix ?? []))];
    }
    if (!pick) {
      if (slotHandled) return;
      this.set(owner, repo, "production-slot", slot.toISOString());
      const cutoff = now.getTime() - s.minInternalHours * 3_600_000;
      pick = [...ahead].reverse().find(b => Date.parse(b.at) <= cutoff);
      if (!pick) {
        if (ahead.length) await this.deps.notifier.discord(`🤖 **${name}**: no Google Play production release this week; no internal build has been out ${s.minInternalHours} h yet. Next look: ${nextSlot(now, s.weekday, s.hour).toDateString()}.`);
        return;
      }
    }
    const covered = ahead.filter(b => b.versionCode <= pick!.versionCode);
    const changes = dedupeChanges(covered.flatMap(b => b.changes));
    const notes = await this.notesFor(owner, repo, train, changes);
    const pct = `${Math.round(s.userFraction * 100)}%`;
    const hold = fast ? `${train.fastLane?.releaseHoldMinutes ?? FAST_RELEASE_HOLD_MINUTES} min` : `${s.holdHours} h`;
    const list = changes.length ? changes.map(c => `- ${c.issue ? `#${c.issue} ` : ""}${c.title} (PR #${c.pr})${fast?.includes(c.issue ?? -1) ? " 🚑" : ""}`).join("\n") : "- (no tracked changes)";
    const when = `Promotes ${hold} after this issue was opened. Add \`${labels.stop}\` or close the issue to ${fast ? "leave it for the weekly release" : "skip this week"}, ` +
      `or \`${labels.ready}\` to promote it right away.`;
    const issue = await github.createIssue(owner, repo, `Release Android ${pick.versionName} to Google Play`,
      `## isobot ${fast ? "fast-lane " : "weekly "}Google Play release${fast ? " 🚑" : ""}\n\n` +
      `Internal build **${pick.versionName} (${pick.versionCode})** goes to production as a **staged rollout at ${pct}**; the Play rollout train moves it on ` +
      `(and halts it on new crashes).${fast ? ` It carries urgent fixes (${fast.map(n => `#${n}`).join(", ")}), so there's no ${s.minInternalHours} h soak.` : ""}\n\n` +
      `Changes since the last production release:\n\n${list}\n\n**What's new**\n\n${quote(notes.whatsNew)}\n\n` +
      `${fast ? `To send it to everyone at once instead of ${pct}, add \`${labels.hotfix}\` to this issue before it's promoted.\n\n` : ""}${when}`, []);
    this.set(owner, repo, "production-pending", { issue: issue.number, build: pick, changes, notes, announcedAt: now.toISOString(), ...(fast ? { fast } : {}) } satisfies PendingPromotion);
    store.event(null, "play_train", `${name} Android ${pick.versionName} production announced in #${issue.number}${fast ? " (fast lane)" : ""}`);
    await this.deps.notifier.discord(`${fast ? "🚑" : "🤖"} **${name}** Android ${pick.versionName} (${pick.versionCode}) is ${fast ? "taking the fast lane" : "this week's release"} to Google Play production at ${pct}. ` +
      `Promotes in ${hold} unless \`${labels.stop}\` lands on <${issue.url}>.` +
      `${fast ? ` Everyone at once instead? Add \`${labels.hotfix}\` to that issue.` : ""}`);
  }

  /** The newest version code on the production track (0 without one). */
  private async productionCode(pkg: string): Promise<number> {
    const g = this.deps.google;
    const edit = await this.openEdit(pkg);
    try {
      const t = await g.json(PUBLISHER_SCOPE, `${PUBLISHER}/${pkg}/edits/${edit.id}/tracks/production`) as { releases?: { versionCodes?: string[] }[] } | null;
      return Math.max(0, ...(t?.releases ?? []).flatMap(r => (r.versionCodes ?? []).map(Number)).filter(Number.isFinite));
    } finally {
      await g.json(PUBLISHER_SCOPE, `${PUBLISHER}/${pkg}/edits/${edit.id}`, { method: "DELETE" }).catch(() => undefined);
    }
  }

  /** Puts the build on production: a staged rollout beside the completed release users have, or everyone at once. */
  private async promote(owner: string, repo: string, train: PlayTrainConfig, pending: PendingPromotion, everyone: boolean): Promise<void> {
    const { github, store } = this.deps;
    const g = this.deps.google;
    const name = `${owner}/${repo}`;
    const pkg = train.packageName;
    const s = this.settings(train);
    const pct = `${Math.round(s.userFraction * 100)}%`;
    let saved = false;
    let wear: "promoted" | "missing" | null = null;
    try {
      const edit = await this.openEdit(pkg);
      const url = `${PUBLISHER}/${pkg}/edits/${edit.id}`;
      let committed = false;
      try {
        const t = await g.json(PUBLISHER_SCOPE, `${url}/tracks/production`) as { releases?: Record<string, unknown>[] } | null;
        // Users outside a staged rollout keep the completed release; superseded staged rollouts are dropped.
        const keep = everyone ? [] : (t?.releases ?? []).filter(r => r.status === "completed");
        const release = {
          name: pending.build.versionName, versionCodes: [String(pending.build.versionCode)],
          status: everyone ? "completed" : "inProgress", ...(everyone ? {} : { userFraction: s.userFraction }),
          releaseNotes: [{ language: "en-US", text: pending.notes.whatsNew.slice(0, 500) }],
        };
        await g.json(PUBLISHER_SCOPE, `${url}/tracks/production`, { method: "PUT", body: { track: "production", releases: [...keep, release] } });
        if (s.wearCodeOffset) wear = await this.promoteWear(url, pending, s.wearCodeOffset);
        try {
          await g.json(PUBLISHER_SCOPE, `${url}:commit`, { method: "POST" });
        } catch (error) {
          // Managed publishing: Play only saves the change until someone sends it for review.
          if (!/changesNotSentForReview/i.test((error as Error).message)) throw error;
          await g.json(PUBLISHER_SCOPE, `${url}:commit?changesNotSentForReview=true`, { method: "POST" });
          saved = true;
        }
        committed = true;
      } finally {
        if (!committed) await g.json(PUBLISHER_SCOPE, url, { method: "DELETE" }).catch(() => undefined);
      }
    } catch (error) {
      // Google's daily quota, not this release: it stays announced and goes once Google takes edits again.
      if (error instanceof PlayQuotaError) throw error;
      this.set(owner, repo, "production-pending", null);
      if (pending.fast) this.clearFast(owner, repo, pending.build.versionCode);
      const message = (error as Error).message.slice(0, 1500);
      store.event(null, "play_train", `${name} Android ${pending.build.versionName} promotion failed: ${message.slice(0, 200)}`);
      await github.comment(owner, repo, pending.issue, `❌ Couldn't promote ${pending.build.versionName} to production; the ${pending.fast ? "" : "next "}weekly release tries again.\n\n\`\`\`\n${message}\n\`\`\``).catch(() => undefined);
      await this.deps.notifier.discord(`❌ **${name}** Android ${pending.build.versionName} production promotion failed. <https://github.com/${name}/issues/${pending.issue}>`);
      return;
    }
    this.set(owner, repo, "production-pending", null);
    this.set(owner, repo, "production-confirmed", "1");
    const builds = this.cursor<PlayBuild[]>(owner, repo, "builds") ?? [];
    this.set(owner, repo, "builds", builds.filter(b => b.versionCode > pending.build.versionCode));
    const where = everyone ? "to **everyone**" : `as a staged rollout at **${pct}** (the Play rollout train moves it on)`;
    const review = (wear === "promoted" ? " The Wear OS build of this version goes to every watch with it." : "") +
      (wear === "missing" ? " ⚠️ Its Wear OS build isn't on the Wear internal track, so watches keep the version they have: check the release run's Wear upload." : "") +
      (saved ? " Play saved it but won't send it by itself (managed publishing, or the last submission was rejected): send it for review in Play Console." : " Google reviews it first.");
    if (this.deps.config.reporters) {
      // Play has no "live" to read while Google reviews the release: its reporters hear a day later (reporters.ts).
      recordRelease(store, owner, repo, pending.changes.flatMap(change => change.issue ? [change.issue] : []), {
        store: "play", version: pending.build.versionName, app: this.appName(train, repo), url: playUrl(train.packageName),
        liveAt: new Date(this.now().getTime() + PLAY_REVIEW_HOURS * 3_600_000).toISOString(), gradual: !everyone,
      }, this.now());
    }
    for (const change of pending.changes) {
      if (change.issue) await github.comment(owner, repo, change.issue, `🚀 Released on Google Play in Android ${pending.build.versionName} (#${pending.issue}), ${everyone ? "to everyone" : `starting at ${pct}`}.`).catch(() => undefined);
    }
    await github.comment(owner, repo, pending.issue, `🚀 ${pending.build.versionName} (${pending.build.versionCode}) is on production ${where}.${review}`);
    await github.closeIssue(owner, repo, pending.issue).catch(() => undefined);
    store.event(null, "play_train", `${name} Android ${pending.build.versionName} promoted to production${everyone ? " (everyone)" : ` at ${pct}`}`);
    await this.deps.notifier.discord(`${pending.fast ? "🚑" : "🚀"} **${name}** Android ${pending.build.versionName} (${pending.build.versionCode}) promoted to Google Play production ${where}.${review}`);
  }

  /**
   * Puts the Wear OS build of the phone version being promoted on `wear:production`, in the same edit. Always for
   * everyone: a staged one would leave the old watch build active, and Google rejects the phone release too while an
   * active watch build breaks a policy (Vox.md 3.0.11, December 2026).
   */
  private async promoteWear(edit: string, pending: PendingPromotion, offset: number): Promise<"promoted" | "missing"> {
    const g = this.deps.google;
    const code = String(pending.build.versionCode + offset);
    const track = (name: string) => `${edit}/tracks/${encodeURIComponent(name)}`;
    const internal = await g.json(PUBLISHER_SCOPE, track("wear:internal")) as { releases?: { versionCodes?: string[] }[] } | null;
    if (!internal?.releases?.some(r => r.versionCodes?.map(String).includes(code))) return "missing";
    await g.json(PUBLISHER_SCOPE, track("wear:production"), { method: "PUT", body: { track: "wear:production", releases: [{
      name: pending.build.versionName, versionCodes: [code], status: "completed",
      releaseNotes: [{ language: "en-US", text: pending.notes.whatsNew.slice(0, 500) }],
    }] } });
    return "promoted";
  }

  /** Drops the fast-lane mark from builds up to `code`: they wait for the weekly release instead. */
  private clearFast(owner: string, repo: string, code: number): void {
    const builds = this.cursor<PlayBuild[]>(owner, repo, "builds") ?? [];
    this.set(owner, repo, "builds", builds.map(b => {
      if (b.versionCode > code || !b.hotfix) return b;
      const { hotfix: _, ...rest } = b;
      return rest;
    }));
  }
}

function dedupeChanges(changes: PlayChange[]): PlayChange[] {
  const seen = new Set<number>();
  return changes.filter(c => !seen.has(c.pr) && Boolean(seen.add(c.pr)));
}

function quote(text: string): string {
  return text.split("\n").map(line => `> ${line}`).join("\n");
}
