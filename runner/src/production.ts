import { areaOn, configuredRepos, policyFor, type ProductionConfig, type RunnerConfig, type TrainConfig } from "./config.js";
import { isOwnLogin, type GitHubApi } from "./github.js";
import { cleanNotes, fallbackNotes, launchMessage, summaryText, type ReleaseNotes, type ReleaseNotesInput, type WhatsNewTranslationInput } from "./launch.js";
import type { Notifier } from "./notify.js";
import { recordRelease } from "./reporters.js";
import type { Store } from "./store.js";
import type { GateRunner } from "./gate.js";
import { ensurePhasedRelease, ownerSkipsPhased, StepError, type AscResult } from "./phasedRelease.js";
import { BETA_DEAD_STATES, BETA_LIVE_STATES, compareVersions, isBusy, reservedVersion, trainKey, type AppStatus, type BetaBuild, type TrainRepo } from "./train.js";

/**
 * The weekly production release: the TestFlight train's builds go to the App Store once a week.
 *
 *   1. On `weekday` at `hour` (local), the newest TestFlight build that external testers have had for
 *      `minBetaHours`, and that is ahead of the App Store, is picked. Nothing in App Review may be open.
 *   2. A "Release x.y.z" issue announces it with every change since the last App Store release and the
 *      model-written What's New. `holdHours` later, unless it has the stop label or was closed, the runner
 *      stages the version from that build, turns on a 7-day phased release (and checks it exists), and
 *      submits it for App Review, releasing automatically once approved.
 *   3. With the train's `launch` set (and `announce` not off), the launch post goes out once the version is live.
 *
 * No build is made: the binary is the one testers had. Every release goes on its own after the hold; the owner's
 * ready label on the issue sends it at once, and the stop label (or closing the issue) skips it. A missed week (runner down, a version already in review)
 * catches up as soon as it can; a week with nothing soaked says so once and waits for the next.
 *
 * Fast lane (the train's `fastLane`): a TestFlight build the train marked as carrying urgent fixes doesn't wait for
 * the weekly slot or the beta soak. Once App Store Connect has processed it, a release issue announces it and,
 * `fastLane.releaseHoldMinutes` later, it is submitted the same way. The phased release stays on unless the owner
 * adds the hotfix label to that issue (phased release only slows automatic updates; a crash fix may need everyone).
 */

const CHECK_EVERY_MS = 5 * 60_000;
const DEFAULTS: Required<ProductionConfig> = { weekday: 2, hour: 10, minBetaHours: 48, holdHours: 4, announce: true };
const FAST_RELEASE_HOLD_MINUTES = 30;
/** A fast-lane build App Store Connect still can't find this long after upload is given up on (it waits for the week). */
const FAST_MISSING_HOURS = 6;
/** Locales per What's New translation call: a 39-locale app takes three calls, side by side. */
const LOCALES_PER_TRANSLATION = 13;
const EXPEDITE_URL = "https://developer.apple.com/contact/app-store/?topic=expedite";

export type { AscResult } from "./phasedRelease.js";

export interface ProductionDeps {
  config: RunnerConfig;
  store: Store;
  github: GitHubApi;
  notifier: Notifier;
  appStatus(appId: string, platform: string): Promise<AppStatus>;
  betaState(appId: string, platform: string, buildNumber: string): Promise<string | null>;
  /** Runs `asc` with these arguments (it changes App Store Connect). */
  asc(args: string[]): Promise<AscResult>;
  notes?(input: ReleaseNotesInput): Promise<ReleaseNotes>;
  /** What's New for the version's other locales. Without it, or for a locale it leaves out, that locale gets English. */
  translate?(input: WhatsNewTranslationInput): Promise<Record<string, string>>;
  pullBody?(owner: string, repo: string, number: number): Promise<string>;
  now?: () => Date;
  stopping?: () => boolean;
  /**
   * Puts the app's approved ASO listing draft (keywords, name, subtitle, extra locales; aso.ts) onto the version just staged, before
   * it's submitted: once submitted the version can't change, and staging copies the old listing. Returns a line for
   * the release log, or null with nothing to apply. A failure doesn't stop the release.
   */
  listing?(owner: string, repo: string): Promise<string | null>;
  /**
   * With `train.gate`: runs it on the release's build commit when a TestFlight build the release covers was never
   * gated (built before the gate was configured), in a checkout from `repo`. Without them such a release fails.
   */
  gate?: GateRunner;
  repo?(owner: string, repo: string): TrainRepo;
}

interface PendingRelease {
  issue: number;
  version: string;
  build: string;
  /** The App Store version the release copies its metadata from. */
  from: string | null;
  /** The newest TestFlight build (by upload time) the release covers; it and older ones are dropped on success. */
  through: string;
  jobs: BetaBuild["jobs"];
  notes: ReleaseNotes;
  announcedAt: string;
  /** A fast-lane release: the urgent fixes (issue numbers) it carries. */
  fast?: number[];
}

export function productionSettings(train: TrainConfig): Required<ProductionConfig> {
  return { ...DEFAULTS, ...train.production };
}

/** The most recent local `weekday` `hour`:00 at or before `now`. */
export function lastSlot(now: Date, weekday: number, hour: number): Date {
  const slot = new Date(now);
  slot.setHours(hour, 0, 0, 0);
  slot.setDate(slot.getDate() - ((now.getDay() - weekday + 7) % 7));
  if (slot.getTime() > now.getTime()) slot.setDate(slot.getDate() - 7);
  return slot;
}

/** The next local `weekday` `hour`:00 after `now`. */
export function nextSlot(now: Date, weekday: number, hour: number): Date {
  const slot = lastSlot(now, weekday, hour);
  slot.setDate(slot.getDate() + 7);
  return slot;
}

export class ProductionRelease {
  private running = new Set<string>();
  private lastBusyNote = new Map<string, number>();
  private lastCheck = new Map<string, number>();

  constructor(private deps: ProductionDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** Repos with a weekly production release. */
  repos(): { name: string; train: TrainConfig }[] {
    return configuredRepos(this.deps.config)
      .map(({ owner, repo }) => ({ name: `${owner}/${repo}`, train: policyFor(this.deps.config, `${owner}/${repo}`).train }))
      .filter((r): r is { name: string; train: TrainConfig } => Boolean(r.train?.production && r.train.testflight));
  }

  /** Whether a release is being submitted (a leader hands over only when none is). */
  busy(): boolean {
    return this.running.size > 0;
  }

  /** One pass over every repo with a production release. Submissions run in the background; the promises are for tests. */
  async tick(): Promise<Promise<void>[]> {
    const started: Promise<void>[] = [];
    for (const { name, train } of this.repos()) {
      if (this.running.has(name)) continue;
      // Weekly work with hour-long holds: a look every few minutes is plenty, and spares App Store Connect.
      const at = this.now().getTime();
      if (at - (this.lastCheck.get(name) ?? -Infinity) < CHECK_EVERY_MS) continue;
      this.lastCheck.set(name, at);
      const [owner, repo] = name.split("/");
      try {
        const submit = await this.step(owner, repo, train);
        if (submit) {
          this.running.add(name);
          started.push(submit().catch(error => console.warn(`[production] ${name}: ${(error as Error).message}`)).finally(() => this.running.delete(name)));
        }
      } catch (error) {
        console.warn(`[production] ${name}: ${(error as Error).message}`);
      }
    }
    return started;
  }

  private async step(owner: string, repo: string, train: TrainConfig): Promise<(() => Promise<void>) | null> {
    const { store, github } = this.deps;
    const labels = this.deps.config.labels;
    const settings = productionSettings(train);
    const name = `${owner}/${repo}`;
    const platform = train.platform ?? "IOS";
    const pendingKey = trainKey(owner, repo, "production-pending");
    const raw = store.cursor(pendingKey);
    const pending = raw ? JSON.parse(raw) as PendingRelease : null;
    const now = this.now();

    if (!pending) {
      if (train.fastLane && await this.fastStep(owner, repo, train)) return null;
      const slot = lastSlot(now, settings.weekday, settings.hour);
      const handled = store.cursor(trainKey(owner, repo, "production-slot"));
      if (handled && Date.parse(handled) >= slot.getTime()) return null;
      const status = await this.deps.appStatus(train.appId, platform);
      if (isBusy(status)) {
        this.busyNote(name, status);
        return null;
      }
      const markHandled = () => store.setCursor(trainKey(owner, repo, "production-slot"), slot.toISOString());
      if (store.cursor(trainKey(owner, repo, "betas")) === null) {
        // Builds from before this existed aren't on record (nor their changes): start with the next one.
        markHandled();
        return null;
      }
      const reserved = reservedVersion(train.reservedVersions);
      const history = this.history(owner, repo, status.version, reserved);
      const cutoff = now.getTime() - settings.minBetaHours * 3_600_000;
      let pick: BetaBuild | null = null;
      for (const entry of [...history].reverse()) {
        // A build on a reserved line (one the train took before `reservedVersions` was set) never goes to the App Store;
        // its changes are in the later builds, so they're listed with the one picked after it.
        if (Date.parse(entry.at) > cutoff || reserved(entry.version)) continue;
        const state = await this.deps.betaState(train.appId, platform, entry.build);
        if (state && BETA_LIVE_STATES.has(state)) { pick = entry; break; }
      }
      markHandled();
      if (!pick) {
        const next = nextSlot(now, settings.weekday, settings.hour);
        await this.deps.notifier.discord(`📦 **${name}**: no weekly App Store release. ${history.length
          ? `No TestFlight build ahead of ${status.version ?? "the App Store"} has been with external testers for ${settings.minBetaHours} h yet.`
          : `Nothing has gone to TestFlight since ${status.version ?? "the last release"}.`} Next look: ${next.toDateString()}.`);
        return null;
      }
      const covered = history.filter(entry => Date.parse(entry.at) <= Date.parse(pick!.at));
      const jobs = dedupe(covered.flatMap(entry => entry.jobs));
      const notes = await this.notesFor(owner, repo, train, pick.version, jobs);
      const list = jobs.length ? jobs.map(job => `- #${job.number} ${job.title}${job.prNumber ? ` (PR #${job.prNumber})` : ""}`).join("\n") : "- (no tracked changes)";
      const soaked = Math.floor((now.getTime() - Date.parse(pick.at)) / 3_600_000);
      const when = `Submits ${settings.holdHours} h after this issue was opened. Add \`${labels.stop}\` or close the issue to skip this week, ` +
        `or \`${labels.ready}\` to submit it right away.`;
      const issue = await github.createIssue(owner, repo, `Release ${pick.version} to the App Store`,
        `## isobot weekly App Store release\n\n` +
        `TestFlight build **${pick.version} (${pick.build})**, with external testers for ${soaked} h, goes to App Review and is released ` +
        `on its own once approved, with a **7-day phased release**. App Store now: ${status.version ?? "nothing"}.\n\n` +
        `Changes since the last App Store release:\n\n${list}\n\n**What's New**\n\n${quote(notes.whatsNew)}\n\n${when}`, []);
      const next: PendingRelease = {
        issue: issue.number, version: pick.version, build: pick.build, from: status.version, through: pick.build, jobs, notes, announcedAt: now.toISOString(),
      };
      store.setCursor(pendingKey, JSON.stringify(next));
      store.event(null, "production", `${name} ${pick.version} (build ${pick.build}) announced in #${issue.number}`);
      await this.deps.notifier.discord(`📦 **${name} ${pick.version}** (build ${pick.build}) is this week's App Store release: ${jobs.length} change${jobs.length === 1 ? "" : "s"}. ` +
        `Goes to App Review in ${settings.holdHours} h unless \`${labels.stop}\` lands on <${issue.url}>`);
      return null;
    }

    const issue = await github.issue(owner, repo, pending.issue);
    if (issue.state === "closed" || issue.labels.some(l => l.toLowerCase() === labels.stop.toLowerCase())) {
      store.setCursor(pendingKey, "");
      if (pending.fast) this.clearFast(owner, repo, pending.through);
      const left = pending.fast ? "Not sent in the fast lane. The changes wait for the weekly release." : "Skipped this week. The changes stay queued for next week's release.";
      await github.comment(owner, repo, pending.issue, `🛑 ${left}`).catch(() => undefined);
      await this.deps.notifier.discord(`🛑 ${name} ${pending.version} ${pending.fast ? "fast-lane" : ""} App Store release skipped; ${pending.fast ? "the weekly release" : "next week's"} picks up the changes.`.replace("  ", " "));
      return null;
    }
    // No first-release approval: it goes after the hold, or at once when the owner adds the ready label.
    const by = issue.labels.some(l => l.toLowerCase() === labels.ready.toLowerCase())
      ? await github.labeledBy(owner, repo, pending.issue, labels.ready) : null;
    const goNow = by && await isOwnLogin(github, by);
    if (!goNow && now.getTime() - Date.parse(pending.announcedAt) < this.holdMs(train, pending)) return null;
    const status = await this.deps.appStatus(train.appId, platform);
    if (isBusy(status)) {
      this.busyNote(name, status);
      return null;
    }
    if (status.version && compareVersions(status.version, pending.version) >= 0) {
      store.setCursor(pendingKey, "");
      await github.comment(owner, repo, pending.issue, `ℹ️ The App Store already has ${status.version}, so ${pending.version} isn't submitted.`).catch(() => undefined);
      await github.closeIssue(owner, repo, pending.issue, "not_planned").catch(() => undefined);
      return null;
    }
    // Only an urgent (fast-lane) release, and only on the owner's own hotfix label (phasedRelease.ts).
    const everyone = await ownerSkipsPhased(github, owner, repo, pending.issue, issue.labels, labels.hotfix, Boolean(pending.fast));
    return () => this.submit(owner, repo, train, pending, !everyone);
  }

  private holdMs(train: TrainConfig, pending: Pick<PendingRelease, "fast">): number {
    return pending.fast
      ? (train.fastLane?.releaseHoldMinutes ?? FAST_RELEASE_HOLD_MINUTES) * 60_000
      : productionSettings(train).holdHours * 3_600_000;
  }

  /**
   * The fast lane, while no release is pending: announces the newest TestFlight build carrying urgent fixes as soon as
   * App Store Connect has processed it. True when it handled this pass (announced, or is waiting on Apple), so the
   * weekly release doesn't run; false when there's no such build.
   */
  private async fastStep(owner: string, repo: string, train: TrainConfig): Promise<boolean> {
    const { store, github } = this.deps;
    const labels = this.deps.config.labels;
    const name = `${owner}/${repo}`;
    const platform = train.platform ?? "IOS";
    const all = JSON.parse(store.cursor(trainKey(owner, repo, "betas")) || "[]") as BetaBuild[];
    if (!all.some(entry => entry.hotfix?.length)) return false;
    const status = await this.deps.appStatus(train.appId, platform);
    if (isBusy(status)) {
      this.busyNote(name, status);
      return true;
    }
    const reserved = reservedVersion(train.reservedVersions);
    const history = this.history(owner, repo, status.version, reserved);
    const pick = [...history].reverse().find(entry => entry.hotfix?.length && !reserved(entry.version));
    if (!pick) return false;
    const now = this.now();
    const state = await this.deps.betaState(train.appId, platform, pick.build);
    const lost = !state && now.getTime() - Date.parse(pick.at) > FAST_MISSING_HOURS * 3_600_000;
    if ((state && BETA_DEAD_STATES.has(state)) || lost) {
      this.clearFast(owner, repo, pick.build);
      await this.deps.notifier.discord(`⚠️ **${name} ${pick.version}** (build ${pick.build}) can't take the fast lane to the App Store: ` +
        `${state ? `TestFlight says ${state}` : "App Store Connect doesn't show it"}. Its fixes wait for the weekly release.`);
      return true;
    }
    // Still processing: App Review needs a processed build.
    if (!state || state === "PROCESSING") return true;

    const covered = history.filter(entry => Date.parse(entry.at) <= Date.parse(pick.at));
    const jobs = dedupe(covered.flatMap(entry => entry.jobs));
    const fixes = dedupeNumbers(covered.flatMap(entry => entry.hotfix ?? []));
    const notes = await this.notesFor(owner, repo, train, pick.version, jobs);
    const holdMinutes = train.fastLane?.releaseHoldMinutes ?? FAST_RELEASE_HOLD_MINUTES;
    const list = jobs.map(job => `- #${job.number} ${job.title}${job.prNumber ? ` (PR #${job.prNumber})` : ""}${fixes.includes(job.number) ? " 🚑" : ""}`).join("\n");
    const when = `Submits ${holdMinutes} min after this issue was opened. Add \`${labels.stop}\` or close the issue to leave it for the weekly release, ` +
      `or \`${labels.ready}\` to submit it right away.`;
    const issue = await github.createIssue(owner, repo, `Release ${pick.version} to the App Store`,
      `## isobot fast-lane App Store release 🚑\n\n` +
      `TestFlight build **${pick.version} (${pick.build})** carries urgent fixes (${fixes.map(n => `#${n}`).join(", ")}), so it goes to App Review now: ` +
      `no ${productionSettings(train).minBetaHours} h beta soak, no weekly slot. App Store now: ${status.version ?? "nothing"}.\n\n` +
      `Changes since the last App Store release:\n\n${list}\n\n**What's New**\n\n${quote(notes.whatsNew)}\n\n` +
      `**Phased release:** on by default (7 days). It only slows automatic updates; new downloads and manual updates get the fix at once. ` +
      `To release it to everyone as soon as it's approved, add \`${labels.hotfix}\` to this issue before it submits.\n\n` +
      `For a fix that can't wait for normal review, ask Apple for an expedited review once it's submitted: ${EXPEDITE_URL}\n\n${when}`, []);
    const next: PendingRelease = {
      issue: issue.number, version: pick.version, build: pick.build, from: status.version, through: pick.build, jobs, notes,
      announcedAt: now.toISOString(), fast: fixes,
    };
    store.setCursor(trainKey(owner, repo, "production-pending"), JSON.stringify(next));
    store.event(null, "production", `${name} ${pick.version} (build ${pick.build}) announced in #${issue.number} (fast lane)`);
    await this.deps.notifier.discord(`🚑 **${name} ${pick.version}** (build ${pick.build}) takes the fast lane to the App Store for ${fixes.map(n => `#${n}`).join(", ")}. ` +
      `Goes to App Review in ${holdMinutes} min with a 7-day phased release unless \`${labels.stop}\` lands on <${issue.url}>. ` +
      `Skip the phased release? Add \`${labels.hotfix}\` to that issue.`);
    return true;
  }

  /** Drops the fast-lane mark from builds up to `through`: their fixes wait for the weekly release instead. */
  private clearFast(owner: string, repo: string, through: string): void {
    const key = trainKey(owner, repo, "betas");
    const history = JSON.parse(this.deps.store.cursor(key) || "[]") as BetaBuild[];
    const last = history.find(entry => entry.build === through);
    const cutoff = last ? Date.parse(last.at) : Infinity;
    this.deps.store.setCursor(key, JSON.stringify(history.map(entry => {
      if (Date.parse(entry.at) > cutoff || !entry.hotfix) return entry;
      const { hotfix: _, ...rest } = entry;
      return rest;
    })));
  }

  /**
   * TestFlight builds not yet on the App Store, oldest first. Builds at or below the App Store version are dropped, and
   * so is a build on a reserved line uploaded before the newest of those (a release after it carried its changes).
   */
  private history(owner: string, repo: string, appStoreVersion: string | null, reserved: (version: string) => boolean = () => false): BetaBuild[] {
    const key = trainKey(owner, repo, "betas");
    const all = JSON.parse(this.deps.store.cursor(key) || "[]") as BetaBuild[];
    const released = (entry: BetaBuild) => !reserved(entry.version) && Boolean(appStoreVersion) && compareVersions(entry.version, appStoreVersion!) <= 0;
    const releasedUntil = Math.max(-Infinity, ...all.filter(released).map(entry => Date.parse(entry.at)));
    const ahead = all.filter(entry => reserved(entry.version) ? Date.parse(entry.at) > releasedUntil : !released(entry));
    if (ahead.length !== all.length) this.deps.store.setCursor(key, JSON.stringify(ahead));
    return ahead.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }

  private async notesFor(owner: string, repo: string, train: TrainConfig, version: string, jobs: BetaBuild["jobs"]): Promise<ReleaseNotes> {
    if (!this.deps.notes || jobs.length === 0) return jobs.length ? fallbackNotes(jobs) : { headline: "", items: [], whatsNew: "Bug fixes and improvements." };
    try {
      const changes = await Promise.all(jobs.map(async job => ({
        number: job.number, title: job.title,
        summary: job.prNumber && this.deps.pullBody ? summaryText(await this.deps.pullBody(owner, repo, job.prNumber).catch(() => "")) : "",
      })));
      return cleanNotes(await this.deps.notes({ app: train.launch?.name ?? train.scheme, version, changes }));
    } catch (error) {
      console.warn(`[production] ${owner}/${repo} ${version}: release notes fell back to job titles: ${(error as Error).message}`);
      return fallbackNotes(jobs);
    }
  }

  /**
   * What's New for each locale that isn't English, a few locales per model call. It never holds a release: a batch
   * that fails, or a locale the model skips, keeps the English text.
   */
  private async translations(name: string, train: TrainConfig, pending: PendingRelease, text: string, locales: string[], log: string[]): Promise<Record<string, string>> {
    const translate = this.deps.translate;
    const wanted = [...new Set(locales)].filter(locale => locale && !/^en(-|$)/.test(locale));
    if (!translate || !wanted.length) return {};
    const started = Date.now();
    const batches: string[][] = [];
    for (let i = 0; i < wanted.length; i += LOCALES_PER_TRANSLATION) batches.push(wanted.slice(i, i + LOCALES_PER_TRANSLATION));
    const results = await Promise.all(batches.map(async batch => {
      try {
        return await translate({ app: train.launch?.name ?? train.scheme, text, locales: batch });
      } catch (error) {
        console.warn(`[production] ${name} ${pending.version}: What's New stays English for ${batch.join(", ")}: ${(error as Error).message}`);
        return {};
      }
    }));
    const out: Record<string, string> = Object.assign({}, ...results);
    const missing = wanted.filter(locale => !out[locale]);
    const line = `What's New translated for ${wanted.length - missing.length} of ${wanted.length} locales in ${Math.round((Date.now() - started) / 1000)} s${missing.length ? ` (English for ${missing.join(", ")})` : ""}`;
    log.push(line);
    this.deps.store.event(null, "production", `${name} ${pending.version}: ${line}`);
    return out;
  }

  /** Stage, phased release, submit. Any failed step stops it; the work waits for next week. */
  private async submit(owner: string, repo: string, train: TrainConfig, pending: PendingRelease, phased = true): Promise<void> {
    const { store, github } = this.deps;
    const name = `${owner}/${repo}`;
    const platform = train.platform ?? "IOS";
    const asc = this.deps.asc;
    const log: string[] = [];
    const call = async (step: string, args: string[]): Promise<string> => {
      const result = await asc(args);
      log.push(`$ asc ${args.filter(a => !a.includes("\n")).join(" ").slice(0, 300)}`);
      if (!result.ok) throw new StepError(step, result.output.trim().slice(-2500));
      return result.stdout;
    };
    // Reads after "submitted for App Review".
    const rollout = phased ? " with a 7-day phased release" : ", released to everyone once approved (no phased release)";
    await github.comment(owner, repo, pending.issue, `🏗 Staging ${pending.version} from TestFlight build ${pending.build}${phased ? ", with a 7-day phased release," : " (no phased release)"} and submitting it for App Review.`);
    store.event(null, "production", `${name} ${pending.version} submitting`);
    try {
      if (train.gate) await this.ensureGate(owner, repo, train, pending, log);
      const builds = json(await call("find the build", ["builds", "list", "--app", train.appId, "--build-number", pending.build, "--platform", platform, "--output", "json"]));
      const buildId = builds?.data?.[0]?.id as string | undefined;
      if (!buildId) throw new StepError("find the build", `App Store Connect has no build ${pending.build}`);
      const stage = ["release", "stage", "--app", train.appId, "--version", pending.version, "--build-id", buildId, "--platform", platform, "--confirm", "--output", "json"];
      if (pending.from) stage.push("--copy-metadata-from", pending.from, "--exclude-fields", "whatsNew");
      await call("stage the version", stage);
      const versions = json(await call("find the version", ["versions", "list", "--app", train.appId, "--platform", platform, "--version", pending.version, "--output", "json"]));
      const versionId = versions?.data?.[0]?.id as string | undefined;
      if (!versionId) throw new StepError("find the version", `App Store Connect has no ${platform} version ${pending.version}`);
      // Before What's New, so a locale the listing adds (es-MX, say) gets What's New too.
      if (this.deps.listing) {
        try {
          const line = await this.deps.listing(owner, repo);
          if (line) log.push(`listing: ${line.slice(0, 300)}`);
        } catch (error) {
          log.push(`listing not applied: ${(error as Error).message.slice(0, 300)}`);
          store.event(null, "production", `${name} ${pending.version}: ASO listing not applied: ${(error as Error).message.slice(0, 200)}`);
        }
      }
      const locales = json(await call("read localizations", ["localizations", "list", "--version", versionId, "--output", "json"]));
      const rows = (locales?.data ?? []) as { id: string; attributes?: { locale?: string } }[];
      const english = pending.notes.whatsNew.slice(0, 4000);
      const translated = await this.translations(name, train, pending, english, rows.map(loc => loc.attributes?.locale ?? ""), log);
      for (const loc of rows) {
        const text = translated[loc.attributes?.locale ?? ""] ?? english;
        await call("set What's New", ["localizations", "update", "--id", loc.id, "--whats-new", text, "--output", "json"]);
      }
      await call("release after approval", ["versions", "update", "--version-id", versionId, "--release-type", "AFTER_APPROVAL", "--output", "json"]);
      // Created and read back, or nothing is submitted (phasedRelease.ts).
      if (phased) await ensurePhasedRelease(asc, versionId, log);
      await call("submit for review", ["review", "submit", "--app", train.appId, "--version-id", versionId, "--build-id", buildId, "--platform", platform, "--confirm", "--output", "json"]);
    } catch (error) {
      if (this.deps.stopping?.()) return;
      store.setCursor(trainKey(owner, repo, "production-pending"), "");
      // A failed fast lane isn't retried every few minutes: its fixes wait for the weekly release.
      if (pending.fast) this.clearFast(owner, repo, pending.through);
      const step = error instanceof StepError ? error.step : "submit";
      const detail = error instanceof StepError ? error.detail : (error as Error).message;
      store.event(null, "production", `${name} ${pending.version} failed at: ${step}`);
      await github.comment(owner, repo, pending.issue,
        `❌ Couldn't ${step}; ${pending.version} isn't in review. A half-staged version may be left in App Store Connect; ` +
        `fix or delete it, and ${pending.fast ? "the weekly release" : "next week's release"} tries again.\n\n\`\`\`\n${[...log, detail].join("\n").slice(-3500)}\n\`\`\``);
      await this.deps.notifier.discord(`❌ **${name} ${pending.version}** App Store release failed (${step}). Details: <https://github.com/${name}/issues/${pending.issue}>`);
      return;
    }
    store.setCursor(trainKey(owner, repo, "production-pending"), "");
    store.setCursor(trainKey(owner, repo, "production-confirmed"), "1");
    store.setCursor(trainKey(owner, repo, "production-last"), this.now().toISOString());
    const historyKey = trainKey(owner, repo, "betas");
    const history = JSON.parse(store.cursor(historyKey) || "[]") as BetaBuild[];
    const through = history.find(entry => entry.build === pending.through);
    store.setCursor(historyKey, JSON.stringify(through ? history.filter(entry => Date.parse(entry.at) > Date.parse(through.at)) : history));
    if (train.launch && productionSettings(train).announce) {
      store.setCursor(trainKey(owner, repo, "launch-appstore"), JSON.stringify({
        version: pending.version, notes: pending.notes, jobs: pending.jobs.map(job => ({ number: job.number, prNumber: job.prNumber })),
      }));
    }
    for (const job of pending.jobs) {
      await github.comment(owner, repo, job.number, `🚀 In App Review for the App Store in ${pending.version} (#${pending.issue})${rollout}.`).catch(() => undefined);
    }
    if (this.deps.config.reporters) {
      recordRelease(store, owner, repo, pending.jobs.map(job => job.number), {
        store: "appstore", version: pending.version, app: train.launch?.name ?? train.scheme,
        url: train.launch?.storeUrl ?? `https://apps.apple.com/app/id${train.appId}`, appId: train.appId, platform, gradual: phased,
      }, this.now());
    }
    const preview = train.launch && productionSettings(train).announce && areaOn(this.deps.config, name, "discordPosts") ? `\n\nThe launch post goes out when it's live:\n\n${quote(launchMessage(train.launch.name ?? train.scheme, pending.version, pending.notes, train.launch.storeUrl ?? `https://apps.apple.com/app/id${train.appId}`))}` : "";
    const expedite = pending.fast ? `\n\nTo ask Apple for an expedited review: ${EXPEDITE_URL}` : "";
    await github.comment(owner, repo, pending.issue, `🚀 ${pending.version} (build ${pending.build}) is submitted for App Review${rollout}; it releases once approved.${preview}${expedite}`);
    await github.closeIssue(owner, repo, pending.issue);
    store.event(null, "production", `${name} ${pending.version} submitted for App Review (build ${pending.build})`);
    await this.deps.notifier.discord(`${pending.fast ? "🚑" : "🚀"} **${name} ${pending.version}** (build ${pending.build}) submitted for App Review${rollout}; ` +
      `${pending.jobs.length} change${pending.jobs.length === 1 ? "" : "s"}. Check crashes on days 1–2.`);
  }

  /**
   * The gate before App Review: every TestFlight build the release covers must have passed it or been covered by a pass
   * (train.ts records which). Otherwise it runs now on the release's build commit; a failure stops the release.
   */
  private async ensureGate(owner: string, repo: string, train: TrainConfig, pending: PendingRelease, log: string[]): Promise<void> {
    const { store } = this.deps;
    const key = trainKey(owner, repo, "betas");
    const history = JSON.parse(store.cursor(key) || "[]") as BetaBuild[];
    const through = history.find(entry => entry.build === pending.through);
    const cutoff = through ? Date.parse(through.at) : Infinity;
    const covered = history.filter(entry => Date.parse(entry.at) <= cutoff);
    const ungated = covered.filter(entry => !entry.gate);
    if (!ungated.length) {
      log.push(`gate: every build is covered (${[...new Set(covered.map(entry => entry.gate!.slice(0, 12)))].join(", ") || "none"})`);
      return;
    }
    const build = history.find(entry => entry.build === pending.build);
    if (!build?.sha) throw new StepError("pass the release gate", `build ${pending.build} has no recorded commit, so the gate can't run on it; ship a new TestFlight build`);
    if (!this.deps.gate || !this.deps.repo) throw new StepError("pass the release gate", "this runner can't run the release gate");
    const git = this.deps.repo(owner, repo);
    const workspace = `gate__${pending.version}-${pending.build}`;
    const started = Date.now();
    let result: { ok: boolean; output: string };
    try {
      const dir = await git.checkoutAt(build.sha, workspace);
      result = await this.deps.gate.run(owner, repo, train.gate!, { sha: build.sha, dir, trigger: "production", version: pending.version, build: pending.build,
        env: { ISOBOT_VERSION: pending.version, ISOBOT_BUILD_NUMBER: pending.build, ISOBOT_COMMIT: build.sha } });
    } finally {
      await git.removeWorkspace(workspace).catch(() => undefined);
    }
    const took = Date.now() - started;
    const name = `${owner}/${repo}`;
    store.event(null, "train_step", `${name} ${pending.version} production gate ${result.ok ? "ok" : "failed"} in ${Math.round(took / 1000)}s`,
      { type: "train_step", v: 1, repo: name, version: pending.version, build: pending.build, step: "production gate", ok: result.ok, ms: took });
    log.push(`gate: ran at ${build.sha.slice(0, 12)} for ${ungated.map(entry => entry.build).join(", ")}: ${result.ok ? "passed" : "failed"} in ${Math.round(took / 1000)}s`);
    if (!result.ok) throw new StepError("pass the release gate", result.output.trim().slice(-2500));
    store.setCursor(key, JSON.stringify(history.map(entry => Date.parse(entry.at) <= cutoff && !entry.gate ? { ...entry, gate: build.sha } : entry)));
  }

  private busyNote(name: string, status: AppStatus): void {
    const last = this.lastBusyNote.get(name) ?? 0;
    if (Date.now() - last < 6 * 3_600_000) return;
    this.lastBusyNote.set(name, Date.now());
    console.log(`[production] ${name}: waiting, App Store version ${status.version} is ${status.state}`);
  }
}


function json(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function dedupe(jobs: BetaBuild["jobs"]): BetaBuild["jobs"] {
  const seen = new Set<string>();
  return jobs.filter(job => !seen.has(job.id) && Boolean(seen.add(job.id)));
}

function dedupeNumbers(numbers: number[]): number[] {
  return [...new Set(numbers)];
}

function quote(text: string): string {
  return text.split("\n").map(line => `> ${line}`).join("\n");
}
