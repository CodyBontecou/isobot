import type { TriageItem } from "./builder.js";
import type { RunnerConfig } from "./config.js";
import type { GitHubApi } from "./github.js";
import type { Store } from "./store.js";
import { compareVersions, type AppStatus } from "./train.js";

/**
 * Reporter updates (docs/reporters.md): the people whose feedback became an isobot issue hear back once their change
 * is live in a store. Nothing is sent when feedback comes in, or when a change merges: only when the version that
 * carries it is out.
 *
 *   1. Triage records who reported each issue it files (and each later report of the same problem) in a private
 *      list beside the runner's state: never in the issue, which may be public.
 *   2. The release steps record which store version carries each issue: the App Store submission (the weekly
 *      production release, or a train that goes straight to App Review) and the Play production promotion. Release
 *      discovery (reporterDiscovery.ts) records the rest: any closed issue whose fix is in what's live now, however
 *      it shipped (a hand-made fix, a hand-submitted hotfix, a website deploy).
 *   3. This duty waits until that version is live, posts the updates it would send in the staff channel with a 🛑,
 *      and sends them `holdMinutes` later unless someone reacted 🛑.
 *
 * Each reporter hears once per store. Who reported what lives in shared cursors (the runner's own state, synced
 * between runners), keyed per issue; each kind of key has one writer, so runners leading different duties never
 * overwrite each other:
 *
 *   reporters:<owner>/<repo>/<n>                 who reported it (triage)
 *   reporters-release:<store>:<owner>/<repo>/<n> the version that carries it (the release steps)
 *   reporters-sent:<store>:<owner>/<repo>/<n>    the draft and what went out (this duty)
 *   reporters-note:… / reporters-built:…         discovery's one-time staff notes / hand-made builds' commits
 */

/** `web`: a website repo, live once a production deploy contains the fix. */
export type ReleaseStore = "appstore" | "play" | "web";
export type ReporterSource = "discord" | "email" | "appstore" | "github";

export interface Reporter {
  /** The triage item it came from (`discord:<id>`, `email:<account>:<uidValidity>:<uid>`, …). */
  item: string;
  source: ReporterSource;
  /** How they appear, for the staff channel only. */
  name: string;
  at: string;
  discord?: { channelId: string; messageId: string };
  /** Only where the mail is: the address and thread are read from the mailbox when the reply goes out. */
  email?: { account: string; uidValidity: string; uid: number };
  /** The public feed's review; App Store Connect's id differs, so it's found again by nickname and title. */
  appstore?: { appId: string; nickname: string; title: string };
  github?: { login: string };
  /** The issue it was reported on, when it was folded in from a duplicate (discovery): a GitHub reporter is answered there. */
  from?: number;
  /**
   * Reported after the issue was closed. If the fix was already live when isobot first looked, they most likely have it
   * and it didn't help, so they aren't told it's fixed (the triage digest flags the report instead).
   */
  afterClose?: boolean;
  /** Their report raised several things, each its own issue: this issue's part of it, so the update says which one is out. */
  about?: string;
}

export interface ReporterList {
  title: string;
  kind: "bug" | "feature" | "chore";
  reporters: Reporter[];
}

export interface Release {
  store: ReleaseStore;
  version: string;
  /** Display name: the train's launch name, or the repo. */
  app: string;
  /** Where to get it. */
  url: string;
  /** App Store: the app to ask whether the version is live. */
  appId?: string;
  platform?: string;
  /** Google Play and web: when it counts as live (Play has no "live" to read, so it waits for Google's review after promotion). */
  liveAt?: string;
  /** Rolls out gradually (phased release, staged rollout). */
  gradual?: boolean;
  /** Discovery guessed the fix from changes that mention the issue (nothing was linked): where the guess came from. */
  inferred?: string;
  /** Discovery found it already live the first time it looked, so it can't tell when it went out. */
  firstLook?: boolean;
  at: string;
}

export interface SentRecord {
  /** `sending` is written before the send, so a crash mid-send is never sent twice. */
  status: "sending" | "sent" | "answered" | "stopped" | "failed" | "skipped";
  at: string;
  detail?: string;
}

export interface Outbox {
  /** The version live in the store: the release's, or a later one that replaced it. */
  live?: string;
  checkedAt?: string;
  draft?: { channelId: string; messageId: string; at: string; items: string[] };
  sent: Record<string, SentRecord>;
  /** Nothing more to send for this release. */
  done?: boolean;
  /** Failed sends so far, per item, while they're still being tried. */
  tries?: Record<string, number>;
  /** A Discord DM issue: the owner answers by hand, told once it's live. */
  dm?: boolean;
  /** Settled with no updates, and why (discovery: not planned, or never live). */
  gaveUp?: string;
  /**
   * Who reported before this time is told; anyone later reported with it already out (likely still seeing the problem),
   * and isn't. The first draft's time, or the release record's for one settled with nobody to tell.
   */
  cutoff?: string;
  /** The release it settled with, so a reporter added later (a folded duplicate) can still hear about it. */
  release?: Release;
}

export interface ReportersSettings {
  /** How often the duty looks. Default 15. */
  everyMinutes?: number;
  /** How long updates wait in the staff channel for a 🛑. Default 60. */
  holdMinutes?: number;
  /** Turn one source off: `{ "email": false }`. All on by default. */
  sources?: Partial<Record<ReporterSource, boolean>>;
}

const LIST = "reporters:";
const RELEASE = "reporters-release:";
const SENT = "reporters-sent:";
const DEFAULT_EVERY_MINUTES = 15;
const DEFAULT_HOLD_MINUTES = 60;
/** How long to wait for Google's review after a Play promotion before calling it live. */
export const PLAY_REVIEW_HOURS = 24;
/** A version that isn't live after this long never will be (rejected, dropped): its updates are dropped. */
const GIVE_UP_DAYS = 30;
/** How often to ask App Store Connect whether a version is live, per app. */
const STATUS_EVERY_MS = 20 * 60_000;
const MAX_ATTEMPTS = 3;
export const DM_LABEL = "from-discord-dm";

function issueKey(owner: string, repo: string, number: number): string {
  return `${owner}/${repo}/${number}`.toLowerCase();
}

function parseKey(key: string): { owner: string; repo: string; number: number } | null {
  const match = /^([^/]+)\/([^/]+)\/(\d+)$/.exec(key);
  return match ? { owner: match[1], repo: match[2], number: Number(match[3]) } : null;
}

function read<T>(store: Store, key: string): T | null {
  const raw = store.cursor(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** Who can be told about an item, or null (the owner's own notes, a GitHub issue the owner opened, a bot). */
export function reporterFor(item: TriageItem, repoOwner: string, now = new Date()): Reporter | null {
  const base = { item: item.id, name: item.author, at: now.toISOString() };
  if (item.source === "discord") {
    const match = /\/channels\/[^/]+\/(\d+)\/(\d+)/.exec(item.url ?? "");
    return match ? { ...base, source: "discord", discord: { channelId: match[1], messageId: match[2] } } : null;
  }
  if (item.source === "email") {
    const match = /^email:(.+):(\d+):(\d+)$/.exec(item.id);
    return match ? { ...base, source: "email", email: { account: match[1], uidValidity: match[2], uid: Number(match[3]) } } : null;
  }
  if (item.source === "appstore") {
    if (!item.review) return null;
    return { ...base, source: "appstore", appstore: { appId: item.review.appId, nickname: item.author, title: item.review.title } };
  }
  if (item.source === "github") {
    const login = item.author;
    if (!login || login.toLowerCase() === repoOwner.toLowerCase() || login.endsWith("[bot]")) return null;
    return { ...base, source: "github", github: { login } };
  }
  return null;
}

/** Adds reporters to an issue's list (triage); one entry per item. */
export function addReporters(store: Store, owner: string, repo: string, number: number, issue: { title: string; kind: ReporterList["kind"] }, reporters: Reporter[]): number {
  if (!reporters.length) return 0;
  const key = LIST + issueKey(owner, repo, number);
  const list = read<ReporterList>(store, key) ?? { title: issue.title, kind: issue.kind, reporters: [] };
  const known = new Set(list.reporters.map(r => r.item));
  const fresh = reporters.filter(r => !known.has(r.item));
  if (!fresh.length) return 0;
  list.reporters.push(...fresh);
  store.setCursor(key, JSON.stringify(list));
  reopenFor(store, owner, repo, number, fresh);
  return fresh.length;
}

/** When the update went out for a settled outbox: its cutoff, or (older records) its first send. */
function cutoffOf(outbox: Outbox): string | undefined {
  if (outbox.cutoff) return outbox.cutoff;
  const times = Object.values(outbox.sent).filter(s => s.status !== "skipped").map(s => s.at).sort();
  return times[0];
}

/**
 * A reporter added after a store settled (a duplicate folded in, a report on a closed issue) still hears about that
 * release if they reported before it went out: the store is opened again, and the next pass drafts only for them.
 */
function reopenFor(store: Store, owner: string, repo: string, number: number, fresh: Reporter[]): void {
  for (const kind of ["appstore", "play", "web"] as const) {
    const key = `${kind}:${issueKey(owner, repo, number)}`;
    const outbox = read<Outbox>(store, SENT + key);
    if (!outbox?.done || outbox.gaveUp) continue;
    const cutoff = cutoffOf(outbox);
    if (!cutoff || !fresh.some(r => r.at <= cutoff)) continue;
    if (outbox.release) store.setCursor(RELEASE + key, JSON.stringify(outbox.release));
    // Without the release kept (records older than this), discovery finds it again.
    store.setCursor(SENT + key, JSON.stringify({ ...outbox, done: false, draft: undefined, cutoff } satisfies Outbox));
  }
}

export function reportersOf(store: Store, owner: string, repo: string, number: number): ReporterList | null {
  return read<ReporterList>(store, LIST + issueKey(owner, repo, number));
}

/** Every issue with recorded reporters (release discovery walks these). */
export function trackedIssues(store: Store): { owner: string; repo: string; number: number; list: ReporterList }[] {
  return store.cursorsWithPrefix(LIST).flatMap(({ key, value }) => {
    const issue = parseKey(key.slice(LIST.length));
    if (!issue) return [];
    try {
      return [{ ...issue, list: JSON.parse(value) as ReporterList }];
    } catch {
      return [];
    }
  });
}

/** An issue's release record for one store, and whether that store is settled (sent, dropped, or given up). */
export function releaseOf(store: Store, kind: ReleaseStore, owner: string, repo: string, number: number): { release: Release | null; done: boolean } {
  const key = `${kind}:${issueKey(owner, repo, number)}`;
  return { release: read<Release>(store, RELEASE + key), done: Boolean(read<Outbox>(store, SENT + key)?.done) };
}

/** The release that carries an issue, settled or not; null while none is recorded, or when it never went live. */
export function shippedIn(store: Pick<Store, "cursor">, kind: ReleaseStore, owner: string, repo: string, number: number): Release | null {
  const key = `${kind}:${issueKey(owner, repo, number)}`;
  const outbox = read<Outbox>(store as Store, SENT + key);
  return read<Release>(store as Store, RELEASE + key) ?? (outbox?.gaveUp ? null : outbox?.release ?? null);
}

/** Settles a store for an issue without any updates (discovery: closed as not planned, or never went live). */
export function closeOutStore(store: Store, kind: ReleaseStore, owner: string, repo: string, number: number, detail: string): void {
  const key = `${kind}:${issueKey(owner, repo, number)}`;
  const outbox = read<Outbox>(store, SENT + key) ?? { sent: {} };
  store.setCursor(SENT + key, JSON.stringify({ ...outbox, done: true, draft: undefined, gaveUp: detail } satisfies Outbox));
  store.deleteCursor(RELEASE + key);
}

export function storeName(kind: ReleaseStore): string {
  return kind === "appstore" ? "the App Store" : kind === "play" ? "Google Play" : "the website";
}

/**
 * Records that `numbers` ship in a store version (the release steps). Every issue is recorded, not only those with
 * a list: a Discord DM issue has none, and gets a note to answer by hand. A later version replaces an earlier one.
 */
export function recordRelease(store: Store, owner: string, repo: string, numbers: number[], release: Omit<Release, "at">, now = new Date()): void {
  for (const number of new Set(numbers)) {
    const key = `${RELEASE}${release.store}:${issueKey(owner, repo, number)}`;
    const earlier = read<Release>(store, key);
    if (earlier && compareVersions(earlier.version, release.version) > 0) continue;
    store.setCursor(key, JSON.stringify({ ...release, at: now.toISOString() } satisfies Release));
  }
}

/** The App Store or Play name and link for an app's release record. */
export function playUrl(packageName: string): string {
  return `https://play.google.com/store/apps/details?id=${packageName}`;
}

/** What one reporter is told. Plain and short; it's in the staff channel first. */
export function updateText(reporter: Reporter, kind: ReporterList["kind"], release: Release, version: string): string {
  // The first words of a sentence, up to "is": one thing, or which of the several they brought up.
  const one = (single: string) => reporter.about ? `One of the things you brought up ("${reporter.about}")` : single;
  const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
  const what = kind === "bug" ? `${one("The problem you reported")} is fixed in` : kind === "feature" ? `${one("What you asked for")} is in` : `${one("The change you suggested")} is in`;
  if (release.store === "web") {
    // A site has no version to name: it's live at its address.
    const fixed = kind === "bug" ? `${one("The problem you reported")} is fixed` : kind === "feature" ? `${one("What you asked for")} is live` : `${one("The change you suggested")} is live`;
    switch (reporter.source) {
      case "github":
        return `@${reporter.github!.login} ${lowerFirst(fixed)} on ${release.app}: ${release.url}\n\nThanks for reporting it!`;
      case "email":
        return `Hi,\n\n${fixed} on ${release.app}: ${release.url}\n\nThanks for taking the time to write in.\n\nCody`;
      default:
        return `${fixed} on ${release.app}: <${release.url}> Thanks for reporting it!`;
    }
  }
  const where = storeName(release.store);
  const gradual = release.gradual
    ? release.store === "appstore"
      ? " Automatic updates reach everyone over the next week; updating by hand in the App Store gets it now."
      : " It's rolling out over the next few days."
    : "";
  switch (reporter.source) {
    case "appstore":
      return `Thanks for the review! ${what} ${release.app} ${version}, out now.${gradual}`;
    case "github":
      return `@${reporter.github!.login} ${lowerFirst(what)} ${release.app} ${version}, out now on ${where}: ${release.url}${gradual}\n\nThanks for reporting it!`;
    case "email":
      return `Hi,\n\n${what} ${release.app} ${version}, which is out now on ${where}: ${release.url}\n${gradual ? `\n${gradual.trim()}\n` : ""}\nThanks for taking the time to write in.\n\nCody`;
    default:
      return `${what} ${release.app} ${version}, out now on ${where}: <${release.url}>${gradual} Thanks for reporting it!`;
  }
}

export interface ReportersDeps {
  config: Pick<RunnerConfig, "reporters">;
  store: Store;
  github: Pick<GitHubApi, "issue" | "comment">;
  /** A staff-channel message; with reactions, its controls. Returns where it went (null: no bot). */
  notify(text: string, reactions?: readonly string[]): Promise<{ channelId: string; messageId: string } | null>;
  /** Whether a person (not the bot) reacted 🛑 on a staff message. */
  stopped(channelId: string, messageId: string): Promise<boolean>;
  appStatus(appId: string, platform: string): Promise<AppStatus>;
  /** A reply to a Discord message that pings only its author. */
  discordReply?(channelId: string, messageId: string, content: string): Promise<void>;
  /** A reply in the email's thread, to its sender. */
  emailReply?(email: NonNullable<Reporter["email"]>, text: string): Promise<void>;
  /** A developer response to an App Store review: `answered` if it already has one (left alone). */
  appStoreReply?(review: NonNullable<Reporter["appstore"]>, text: string): Promise<"sent" | "answered" | "missing">;
  /** Release discovery (reporterDiscovery.ts): records releases the release steps didn't, before each pass. */
  discover?(): Promise<string[]>;
  now?: () => Date;
}

const STOP = "🛑";

export class ReporterUpdates {
  private statuses = new Map<string, { at: number; status: AppStatus }>();

  constructor(private deps: ReportersDeps) {}

  enabled(): boolean {
    return Boolean(this.deps.config.reporters);
  }

  everyMs(): number {
    return (this.deps.config.reporters?.everyMinutes ?? DEFAULT_EVERY_MINUTES) * 60_000;
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private sourceOn(source: ReporterSource): boolean {
    if (this.deps.config.reporters?.sources?.[source] === false) return false;
    if (source === "discord") return Boolean(this.deps.discordReply);
    if (source === "email") return Boolean(this.deps.emailReply);
    if (source === "appstore") return Boolean(this.deps.appStoreReply);
    return true;
  }

  /** Releases still being followed, for `runner reporters`. */
  pending(): { key: string; release: Release; outbox: Outbox; list: ReporterList | null }[] {
    const { store } = this.deps;
    return store.cursorsWithPrefix(RELEASE).flatMap(({ key, value }) => {
      let release: Release;
      try {
        release = JSON.parse(value) as Release;
      } catch {
        return [];
      }
      const rest = key.slice(RELEASE.length);
      const issue = rest.slice(rest.indexOf(":") + 1);
      const outbox = read<Outbox>(store, SENT + rest) ?? { sent: {} };
      return outbox.done ? [] : [{ key: rest, release, outbox, list: read<ReporterList>(store, LIST + issue) }];
    });
  }

  /** One pass: each followed release moves on as far as it can. Returns what happened, a line each. */
  async tick(): Promise<string[]> {
    const lines: string[] = [];
    if (this.deps.discover) {
      try {
        lines.push(...await this.deps.discover());
      } catch (error) {
        lines.push(`discovery failed: ${(error as Error).message}`);
      }
    }
    for (const entry of this.pending()) {
      try {
        const line = await this.step(entry.key, entry.release, entry.outbox, entry.list);
        if (line) lines.push(line);
      } catch (error) {
        lines.push(`${entry.key}: ${(error as Error).message}`);
      }
    }
    return lines;
  }

  private save(key: string, outbox: Outbox): void {
    this.deps.store.setCursor(SENT + key, JSON.stringify(outbox));
  }

  private finish(key: string, outbox: Outbox, release?: Release): void {
    this.save(key, { ...outbox, done: true, draft: undefined, ...release ? { release, cutoff: outbox.cutoff ?? release.at } : {} });
    this.deps.store.deleteCursor(RELEASE + key);
  }

  private async step(key: string, release: Release, outbox: Outbox, list: ReporterList | null): Promise<string | null> {
    const issue = parseKey(key.slice(key.indexOf(":") + 1))!;
    const name = `${issue.owner}/${issue.repo}#${issue.number}`;
    const now = this.now();

    if (!list?.reporters.length) {
      // Nobody triage knows of. A Discord DM issue is the owner's to answer: they hear when it's live.
      if (!outbox.dm) {
        const labels = (await this.deps.github.issue(issue.owner, issue.repo, issue.number)).labels.map(l => l.toLowerCase());
        if (!labels.includes(DM_LABEL)) {
          this.finish(key, outbox, release);
          return null;
        }
        outbox.dm = true;
        this.save(key, outbox);
      }
      const live = await this.liveVersion(release, outbox, now);
      if (!live) return this.expire(key, release, outbox, now, name);
      await this.deps.notify(`💬 **${name}** came from a Discord DM and is out now in ${release.app} ${live} (${where(release)}). ` +
        `Let them know by hand: <https://github.com/${issue.owner}/${issue.repo}/issues/${issue.number}>`);
      this.finish(key, { ...outbox, live }, release);
      return `${name}: DM reporter left to the owner`;
    }

    const live = await this.liveVersion(release, outbox, now);
    if (!live) return this.expire(key, release, outbox, now, name);
    outbox.live = live;

    // Reported with the fix already out: telling them it's fixed would be wrong (they likely still see it).
    for (const r of list.reporters) {
      if (outbox.sent[r.item]) continue;
      const late = outbox.cutoff && r.at > outbox.cutoff ? "reported after the update went out"
        : r.afterClose && release.firstLook ? "reported after the issue was closed, with the fix already live"
        : null;
      if (late) outbox.sent[r.item] = { status: "skipped", at: now.toISOString(), detail: late };
    }
    // App Store reviewers hear about App Store releases only; everyone else about each store once.
    const due = list.reporters.filter(r => !outbox.sent[r.item] && (r.source !== "appstore" || release.store === "appstore") && this.sourceOn(r.source));
    const draft = outbox.draft;
    if (!draft) {
      if (!due.length) {
        this.finish(key, outbox, release);
        return null;
      }
      const hold = this.deps.config.reporters?.holdMinutes ?? DEFAULT_HOLD_MINUTES;
      const text = [
        `📨 **${name}** is out in ${release.app} ${live} (${where(release)}). ` +
        `In ${hold} min isobot tells the ${due.length === 1 ? "person who reported it" : `${due.length} people who reported it`}; react ${STOP} to send nothing.`,
        ...release.inferred ? [`⚠️ Nothing was linked to the issue as its fix; isobot took it from ${release.inferred}, which mention it. If that isn't the fix, react ${STOP}.`] : [],
        ...due.map(r => `**${via(r)}** (${r.name}${r.from ? `, from #${r.from}` : ""}):\n${quote(updateText(r, list.kind, release, live))}`),
      ].join("\n\n");
      const posted = await this.deps.notify(text.slice(0, 1990), [STOP]);
      if (!posted) {
        // No bot to hold it with: nothing is sent unseen.
        for (const r of due) outbox.sent[r.item] = { status: "skipped", at: now.toISOString(), detail: "no Discord bot for the hold" };
        this.finish(key, outbox, release);
        return `${name}: skipped, no staff channel`;
      }
      this.save(key, { ...outbox, cutoff: outbox.cutoff ?? now.toISOString(), draft: { ...posted, at: now.toISOString(), items: due.map(r => r.item) } });
      return `${name}: ${due.length} update${due.length === 1 ? "" : "s"} held for ${hold} min`;
    }

    const hold = (this.deps.config.reporters?.holdMinutes ?? DEFAULT_HOLD_MINUTES) * 60_000;
    if (now.getTime() - Date.parse(draft.at) < hold) return null;
    const items = new Set(draft.items);
    const held = list.reporters.filter(r => items.has(r.item) && !outbox.sent[r.item]);
    if (await this.deps.stopped(draft.channelId, draft.messageId)) {
      for (const r of held) outbox.sent[r.item] = { status: "stopped", at: now.toISOString() };
      this.save(key, { ...outbox, draft: undefined });
      return `${name}: stopped by 🛑`;
    }
    const results: string[] = [];
    let retry = false;
    const tries = outbox.tries ?? {};
    for (const reporter of held) {
      outbox.sent[reporter.item] = { status: "sending", at: this.now().toISOString() };
      this.save(key, outbox);
      try {
        const status = await this.send(reporter, updateText(reporter, list.kind, release, live), issue);
        outbox.sent[reporter.item] = { status, at: this.now().toISOString() };
        delete tries[reporter.item];
        results.push(`${via(reporter)}: ${status}`);
      } catch (error) {
        const detail = (error as Error).message.slice(0, 300);
        tries[reporter.item] = (tries[reporter.item] ?? 0) + 1;
        if (tries[reporter.item] < MAX_ATTEMPTS) {
          // Known not sent: tried again next pass.
          delete outbox.sent[reporter.item];
          retry = true;
        } else {
          outbox.sent[reporter.item] = { status: "failed", at: this.now().toISOString(), detail };
          delete tries[reporter.item];
          await this.deps.notify(`⚠️ Couldn't tell ${reporter.name} (${via(reporter)}) that ${name} is out: ${detail}`);
        }
        results.push(`${via(reporter)}: failed (${detail})`);
      }
      outbox.tries = tries;
      this.save(key, outbox);
    }
    // A retry keeps the draft (its 🛑 still counts); otherwise the next pass drafts anyone added since, or finishes.
    if (!retry) this.save(key, { ...outbox, draft: undefined });
    return `${name}: ${results.join(", ")}`;
  }

  private async send(reporter: Reporter, text: string, issue: { owner: string; repo: string; number: number }): Promise<SentRecord["status"]> {
    switch (reporter.source) {
      case "discord":
        await this.deps.discordReply!(reporter.discord!.channelId, reporter.discord!.messageId, text);
        return "sent";
      case "email":
        await this.deps.emailReply!(reporter.email!, text);
        return "sent";
      case "appstore": {
        const result = await this.deps.appStoreReply!(reporter.appstore!, text);
        if (result === "missing") throw new Error("the review isn't in App Store Connect (deleted, or not found by nickname and title)");
        return result;
      }
      case "github":
        // On the issue they filed: their own, when it was folded into this one as a duplicate.
        await this.deps.github.comment(issue.owner, issue.repo, filedOn(reporter, issue), text);
        return "sent";
    }
  }

  /** The live version carrying the release, once there is one. */
  private async liveVersion(release: Release, outbox: Outbox, now: Date): Promise<string | null> {
    if (outbox.live) return outbox.live;
    if (release.store !== "appstore") return Date.parse(release.liveAt ?? release.at) <= now.getTime() ? release.version : null;
    if (!release.appId) return null;
    const statusKey = `${release.appId}:${release.platform ?? "IOS"}`;
    let cached = this.statuses.get(statusKey);
    if (!cached || now.getTime() - cached.at >= STATUS_EVERY_MS) {
      cached = { at: now.getTime(), status: await this.deps.appStatus(release.appId, release.platform ?? "IOS") };
      this.statuses.set(statusKey, cached);
    }
    const { version, state } = cached.status;
    // A later version that replaced it (a rejection, a fast-lane fix) carries the change too.
    return version && state === "READY_FOR_DISTRIBUTION" && compareVersions(version, release.version) >= 0 ? version : null;
  }

  private expire(key: string, release: Release, outbox: Outbox, now: Date, name: string): string | null {
    if (now.getTime() - Date.parse(release.at) < GIVE_UP_DAYS * 86_400_000) return null;
    this.finish(key, { ...outbox, gaveUp: "never went live" });
    return `${name}: ${release.app} ${release.version} never went live in ${GIVE_UP_DAYS} days; no updates`;
  }
}

/** The issue a GitHub reporter filed: the number in their item when it's this repo, else where they were folded from, else this one. */
export function filedOn(reporter: Reporter, issue: { owner: string; repo: string; number: number }): number {
  const match = /^github:([^/]+)\/([^#]+)#(\d+)$/.exec(reporter.item);
  if (match && `${match[1]}/${match[2]}`.toLowerCase() === `${issue.owner}/${issue.repo}`.toLowerCase()) return Number(match[3]);
  return reporter.from ?? issue.number;
}

function where(release: Release): string {
  return release.store === "appstore" ? "App Store" : release.store === "play" ? "Google Play" : "website";
}

function via(r: Reporter): string {
  return r.source === "appstore" ? "App Store review reply" : r.source === "email" ? "email reply" : r.source === "github" ? "GitHub comment" : "Discord reply";
}

function quote(text: string): string {
  return text.split("\n").map(line => `> ${line}`).join("\n");
}
