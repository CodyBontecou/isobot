import { ImapFlow } from "imapflow";
import { convert as htmlToText } from "html-to-text";
import { simpleParser, type ParsedMail } from "mailparser";
import type { Builder, TriageDecision, TriageItem } from "./builder.js";
import { configuredRepos, type AppStoreConfig, type ImapAccount, type RunnerConfig } from "./config.js";
import type { GitHubApi } from "./github.js";
import { CONTROLS, PROPOSAL_CONTROLS, type Notifier } from "./notify.js";
import type { Decisions } from "./decisions.js";
import { relatedIssues, type RelatedIssue } from "./issueHygiene.js";
import type { Store } from "./store.js";
import { LAYOUT_KEY, readKey, sentAt, type DiscordLayout, type DiscordRead } from "./discordRecords.js";
import { addReporters, reporterFor } from "./reporters.js";
import { stripHtmlComments } from "./htmlComments.js";

/** New inbound items since the last pass, plus the cursor moves to apply once triage succeeds. */
export interface Collected {
  items: TriageItem[];
  cursors: Record<string, string>;
}

/** Pulls new inbound items. First contact with a source only records where to start. */
export interface Source {
  name: string;
  collect(store: Store): Promise<Collected>;
}

const TRIAGE_CHUNK = 60;

interface DiscordChannel { id: string; name: string; type: number; parentId: string | null }
interface DiscordMessage {
  id: string; channelId: string; channelName: string;
  author: { id?: string; username?: string; displayName?: string };
  content: string; jumpUrl: string; createdAt: string;
  attachments?: { filename?: string; contentType?: string }[];
}

/** How many earlier messages, and how far back, a Discord item carries as context. Threads are one topic, so they reach further. */
const CONTEXT_MESSAGES = 8;
const CONTEXT_HOURS = { channel: 24, thread: 7 * 24 };
const CONTEXT_CHARS = 300;
/** How much of one person's run of messages triage reads. One Discord message is up to 4,000 characters. */
const REPORT_CHARS = 6000;
/** How many issues one item may become (config `maxProposalsPerItem`); voice notes have their own limit. */
const PROPOSALS_PER_ITEM = 5;
/** How many of a thread's issues are remembered. */
const THREAD_ISSUES = 10;
/** The thread issues were filed from → their URLs, space-separated, so later follow-ups in the thread aren't filed again. */
export const filedIssueKey = (thread: string) => `triage:discord-issue:${thread}`;

/** A Discord message as triage reads it: its text, mentions made readable, and what was attached. */
export function renderDiscordMessage(message: DiscordMessage, staff: Set<string>): string {
  const text = message.content.trim().replace(/<@!?(\d+)>/g, (_, id: string) => staff.has(id) ? "@developer" : "@member");
  const attached = (message.attachments ?? []).map(a => {
    const kind = a.contentType?.startsWith("video/") ? "video" : a.contentType?.startsWith("image/") ? "image" : "file";
    return `[attached ${kind}: ${String(a.filename ?? "").slice(0, 100)}]`;
  });
  return [text, ...attached].filter(Boolean).join(" ");
}

const authorKey = (message: DiscordMessage) => message.author.id ?? message.author.username ?? "";
const authorName = (message: DiscordMessage, staff: Set<string>) =>
  `${message.author.displayName ?? message.author.username ?? "unknown"}${message.author.id && staff.has(message.author.id) ? " (developer)" : ""}`;

const TEXT_TYPES = new Set([0, 5, 10, 11, 12]);
const THREAD_TYPES = new Set([10, 11, 12]);

/** Reads recent Discord messages through Pi's owner-authenticated history API. */
export class DiscordSource implements Source {
  name = "discord";

  constructor(
    private piUrl: string,
    private token: string,
    /** Discord category name (lowercase) → owner/repo. */
    private categories: Record<string, string>,
    private fetcher: typeof fetch = fetch,
    /** The developer's Discord user ids (the staff allowlist), so triage can tell their replies apart. */
    private staff: () => Promise<Set<string>> = async () => new Set(),
    /** Whether an app's channels are read; asked on every pass, so a switch applies from the next one. */
    private on: (repo: string) => boolean = () => true,
  ) {}

  private async get<T>(path: string): Promise<T> {
    const response = await this.fetcher(`${this.piUrl}/api/discord/${path}`, {
      headers: { Authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Discord history ${path.split("?")[0]} returned HTTP ${response.status}`);
    }
    return await response.json() as T;
  }

  repoForChannel(channel: DiscordChannel, byId: Map<string, DiscordChannel>): string | null {
    let current: DiscordChannel | undefined = channel;
    for (let depth = 0; current && depth < 3; depth++) {
      if (current.type === 4) return this.categories[current.name.toLowerCase()] ?? null;
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return null;
  }

  async collect(store: Store): Promise<Collected> {
    const { channels } = await this.get<{ channels: DiscordChannel[] }>("channels");
    const byId = new Map(channels.map(channel => [channel.id, channel]));
    const items: TriageItem[] = [];
    const cursors: Record<string, string> = {};
    let staff: Set<string> | null = null;
    // For `runner managed`. Kept with the cursors, so a pass whose triage fails doesn't count as read.
    const reads = new Map<string, { newest: string | null; failed: string[] }>();
    let guild: string | undefined;
    for (const channel of channels) {
      if (!TEXT_TYPES.has(channel.type)) continue;
      const repo = this.repoForChannel(channel, byId);
      if (!repo) continue;
      const key = `discord:${channel.id}`;
      if (!this.on(repo)) {
        // Switched back on, it starts from then: what was said meanwhile isn't triaged late.
        if (store.cursor(key) !== null) store.deleteCursor(key);
        continue;
      }
      const seen = reads.get(repo) ?? { newest: null, failed: [] };
      reads.set(repo, seen);
      const cursor = store.cursor(key);
      const fresh: DiscordMessage[] = [];
      // Everything read, older messages included: the context new ones are read against.
      const read: DiscordMessage[] = [];
      let before: string | undefined;
      for (let page = 0; page < 3; page++) {
        const query = new URLSearchParams({ channelId: channel.id, limit: "50", ...(before ? { beforeId: before } : {}) });
        let messages: DiscordMessage[];
        try {
          ({ messages } = await this.get<{ messages: DiscordMessage[] }>(`messages?${query}`));
        } catch (error) {
          console.warn(`[triage] discord #${channel.name}: ${(error as Error).message}`);
          seen.failed.push(channel.name);
          break;
        }
        guild ??= /\/channels\/(\d+)\//.exec(messages[0]?.jumpUrl ?? "")?.[1];
        const person = messages.find(m => m.author.username !== "isobot");
        if (person && (!seen.newest || BigInt(person.id) > BigInt(seen.newest))) seen.newest = person.id;
        if (!cursor) {
          // First pass: start from now instead of triaging the whole backlog.
          if (messages[0]) cursors[key] = messages[0].id;
          break;
        }
        read.push(...messages);
        const newer = messages.filter(message => BigInt(message.id) > BigInt(cursor));
        fresh.push(...newer);
        if (newer.length < messages.length || messages.length < 50) break;
        before = messages[messages.length - 1].id;
      }
      if (!cursor || fresh.length === 0) continue;
      cursors[key] = fresh.reduce((max, m) => BigInt(m.id) > BigInt(max) ? m.id : max, cursor);
      staff ??= await this.staff().catch(error => {
        console.warn(`[triage] discord staff list: ${(error as Error).message}`);
        return new Set<string>();
      });
      const isThread = THREAD_TYPES.has(channel.type);
      const parent = isThread && channel.parentId ? byId.get(channel.parentId) : undefined;
      const where = isThread ? `thread "${channel.name}"${parent ? ` in #${parent.name}` : ""}` : `#${channel.name}`;
      const filedIssue = isThread ? store.cursor(filedIssueKey(channel.id)) ?? undefined : undefined;
      const chronological = [...read].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
      // One person's run of new messages is one report: a video, then "this started with the latest TestFlight", then "still broken".
      const runs: DiscordMessage[][] = [];
      let last: DiscordMessage | null = null;
      for (const message of fresh.reverse()) {
        const usable = message.author.username !== "isobot" && Boolean(renderDiscordMessage(message, staff))
          && !store.isSeen("triage", `discord:${message.id}`);
        if (!usable) { last = null; continue; }
        if (last && authorKey(last) === authorKey(message)) runs[runs.length - 1].push(message);
        else runs.push([message]);
        last = message;
      }
      for (const run of runs) {
        const first = run[0];
        const since = Date.parse(first.createdAt) - (isThread ? CONTEXT_HOURS.thread : CONTEXT_HOURS.channel) * 3_600_000;
        const context = chronological
          .filter(m => BigInt(m.id) < BigInt(first.id) && !(Date.parse(m.createdAt) < since))
          .slice(-CONTEXT_MESSAGES)
          .map(m => `${authorName(m, staff!)}: ${renderDiscordMessage(m, staff!).slice(0, CONTEXT_CHARS) || "(no text)"}`)
          .join("\n");
        items.push({
          id: `discord:${first.id}`, source: "discord", repo, url: first.jumpUrl,
          author: first.author.displayName ?? first.author.username ?? "unknown",
          text: `[${where}] ${run.map(m => renderDiscordMessage(m, staff!)).join("\n").slice(0, REPORT_CHARS)}`,
          ...(context ? { context } : {}),
          ...(filedIssue ? { filedIssue } : {}),
          ...(run.length > 1 ? { seenIds: run.slice(1).map(m => `discord:${m.id}`) } : {}),
          ...(isThread ? { thread: channel.id } : {}),
        });
      }
    }
    const at = new Date().toISOString();
    let known: DiscordLayout | null = null;
    try { known = JSON.parse(store.cursor(LAYOUT_KEY) || "null") as DiscordLayout | null; } catch { /* written again below */ }
    guild ??= known?.guild;
    cursors[LAYOUT_KEY] = JSON.stringify({
      at, ...(guild ? { guild } : {}),
      sections: channels.filter(c => c.type === 4).map(s => ({
        name: s.name, channels: channels.filter(c => c.parentId === s.id && !THREAD_TYPES.has(c.type)).map(({ id, name }) => ({ id, name })),
      })),
    } satisfies DiscordLayout);
    for (const [repo, { newest, failed }] of reads) cursors[readKey(repo)] = JSON.stringify({ at, newest: newest && sentAt(newest), failed } satisfies DiscordRead);
    return { items, cursors };
  }
}

/** Open GitHub issues nobody has triaged: no isobot label yet. */
export class GitHubSource implements Source {
  name = "github";

  /** `repos` is read on every pass, so a reloaded config's repositories are collected from the next one. */
  constructor(private github: GitHubApi, private repos: () => { owner: string; repo: string }[], private isobotLabels: string[]) {}

  async collect(store: Store): Promise<Collected> {
    const items: TriageItem[] = [];
    const cursors: Record<string, string> = {};
    const known = new Set(this.isobotLabels.map(label => label.toLowerCase()));
    for (const { owner, repo } of this.repos()) {
      const key = `github:${owner}/${repo}`.toLowerCase();
      const cursor = store.cursor(key);
      const now = new Date().toISOString();
      if (!cursor) {
        cursors[key] = now;
        continue;
      }
      try {
        // `since` is "updated since", so older issues with new activity come back; `seen` filters repeats.
        const issues = await this.github.openIssues(owner, repo, cursor);
        cursors[key] = now;
        for (const issue of issues) {
          if (issue.labels.some(label => known.has(label.toLowerCase()))) continue;
          const id = `github:${owner}/${repo}#${issue.number}`.toLowerCase();
          if (store.isSeen("triage", id)) continue;
          items.push({
            id, source: "github", repo: `${owner}/${repo}`, url: issue.url, author: issue.author,
            text: `${issue.title}\n\n${stripHtmlComments(issue.body).slice(0, 3000)}`,
          });
        }
      } catch (error) {
        console.warn(`[triage] github ${owner}/${repo}: ${(error as Error).message}`);
      }
    }
    return { items, cursors };
  }
}

/** New mail in one IMAP mailbox (e.g. Gmail with an app password). Read-only: never marks mail as seen. */
export class EmailSource implements Source {
  name: string;

  constructor(private imap: ImapAccount) {
    this.name = `email ${imap.user}`;
  }

  async collect(store: Store): Promise<Collected> {
    const client = new ImapFlow({
      host: this.imap.host, port: this.imap.port, secure: true, logger: false,
      auth: { user: this.imap.user, pass: this.imap.password },
    });
    await client.connect();
    const items: TriageItem[] = [];
    const cursors: Record<string, string> = {};
    try {
      const mailbox = await client.mailboxOpen(this.imap.mailbox, { readOnly: true });
      const key = `email:${this.imap.user}:${this.imap.mailbox}:${mailbox.uidValidity}`;
      const cursor = store.cursor(key);
      const latest = Math.max(0, Number(mailbox.uidNext) - 1);
      if (!cursor) {
        cursors[key] = String(latest);
        return { items, cursors };
      }
      if (latest <= Number(cursor)) return { items, cursors };
      // At most 100 messages per pass; the cursor stops at the last one read, so the rest come next time.
      const last = Math.min(latest, Number(cursor) + 100);
      const range = `${Number(cursor) + 1}:${last}`;
      // On Gmail, a search narrows the range to what matches the account's query.
      const uids = this.imap.query ? await client.search({ uid: range, gmraw: this.imap.query }, { uid: true }) : null;
      const wanted = uids === null ? range : (uids || []).filter(uid => uid > Number(cursor) && uid <= last).join(",");
      if (wanted) {
        for await (const message of client.fetch(wanted, { uid: true, source: true }, { uid: true })) {
          if (message.uid <= Number(cursor) || message.uid > last) continue;
          const id = `email:${this.imap.user.toLowerCase()}:${mailbox.uidValidity}:${message.uid}`;
          if (!message.source || store.isSeen("triage", id)) continue;
          const parsed = await simpleParser(message.source.subarray(0, 256 * 1024));
          const from = parsed.from?.value?.[0];
          items.push({
            id, source: "email", repo: null, url: null,
            author: from ? `${from.name ?? ""} <${from.address ?? ""}>`.trim() : "unknown",
            text: `Subject: ${parsed.subject ?? "(none)"}\n\n${emailBody(parsed).slice(0, 3000)}`,
          });
        }
      }
      cursors[key] = String(last);
    } finally {
      await client.logout().catch(() => undefined);
    }
    return { items, cursors };
  }
}

/**
 * An email's readable text. Many clients (Apple Mail forwarding a receipt, for one) send only an HTML
 * part, and mailparser leaves `text` empty for those: triage then saw a bare subject and ignored a
 * real support request. Without a plain-text part the HTML is converted, links and images left out.
 */
export function emailBody(parsed: Pick<ParsedMail, "text" | "html">): string {
  const text = parsed.text?.trim();
  if (text) return text;
  if (!parsed.html) return "";
  return htmlToText(parsed.html, {
    wordwrap: false,
    selectors: [
      { selector: "a", options: { ignoreHref: true } },
      { selector: "img", format: "skip" },
    ],
  }).replace(/\n{3,}/g, "\n\n").trim();
}

interface VoxNote { sequence: number; id: string; mode: string; receivedAt?: string }

const VOX_NOTE_CHARS = 8000;

/**
 * The owner's Vox.md captures: a Vox preset with an HTTP destination posts each note to one Pi
 * conversation (`/api/vox?mode=memory&conversation=…`), and this reads that conversation's archive.
 * The conversation exists only for isobot, so unlike the other sources the first pass takes
 * everything already there: notes sent before the runner was set up still count.
 */
export class VoxSource implements Source {
  name = "vox";

  constructor(
    private piUrl: string,
    private token: string,
    private conversation: string,
    private fetcher: typeof fetch = fetch,
  ) {}

  private async get(path: string): Promise<Response> {
    const response = await this.fetcher(`${this.piUrl}${path}`, {
      headers: { Authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Vox notes ${path.split("?")[0]} returned HTTP ${response.status}`);
    }
    return response;
  }

  async collect(store: Store): Promise<Collected> {
    const key = `vox:${this.conversation}`;
    const cursor = Number(store.cursor(key) ?? "0");
    const fresh: VoxNote[] = [];
    let before: number | undefined;
    // Newest first; stop at the cursor. Five pages of 100 is far more than a triage interval holds.
    for (let page = 0; page < 5; page++) {
      const query = new URLSearchParams({ conversation: this.conversation, limit: "100", ...(before ? { before: String(before) } : {}) });
      const { items, nextCursor } = await (await this.get(`/api/notes?${query}`)).json() as { items: VoxNote[]; nextCursor?: number };
      const newer = items.filter(note => note.sequence > cursor);
      fresh.push(...newer);
      if (newer.length < items.length || nextCursor === undefined) break;
      before = nextCursor;
    }
    if (fresh.length === 0) return { items: [], cursors: {} };
    const items: TriageItem[] = [];
    for (const note of fresh.reverse()) {
      const id = `vox:${note.id.toLowerCase()}`;
      if (store.isSeen("triage", id)) continue;
      // A failed read throws, so the cursor stays put and the note comes back next pass.
      const query = new URLSearchParams({ conversation: this.conversation });
      const markdown = await (await this.get(`/api/notes/${encodeURIComponent(note.id)}.md?${query}`)).text();
      if (!markdown.trim()) continue;
      items.push({
        id, source: "vox", repo: null, url: null, author: "owner",
        text: `[Vox.md voice note${note.receivedAt ? `, ${note.receivedAt}` : ""}]\n\n${markdown.slice(0, VOX_NOTE_CHARS)}`,
      });
    }
    return { items, cursors: { [key]: String(Math.max(...fresh.map(note => note.sequence))) } };
  }
}

interface FeedLabel { label?: string }
interface FeedEntry {
  id?: FeedLabel; title?: FeedLabel; content?: FeedLabel; updated?: FeedLabel;
  author?: { name?: FeedLabel }; "im:rating"?: FeedLabel; "im:version"?: FeedLabel;
}

const REVIEW_CHARS = 3000;

/**
 * App Store reviews from Apple's public customer-reviews feed (newest 50 per storefront, no API
 * key). The cursor per app and storefront is the highest review id seen; review ids only grow.
 * First contact only records where to start, like the other sources.
 */
export class AppStoreSource implements Source {
  name = "appstore";

  constructor(private config: AppStoreConfig, private fetcher: typeof fetch = fetch) {}

  async collect(store: Store): Promise<Collected> {
    const items: TriageItem[] = [];
    const cursors: Record<string, string> = {};
    const jobs = Object.entries(this.config.apps).flatMap(([app, repo]) => this.config.countries.map(country => ({ app, repo, country })));
    await Promise.all(jobs.map(async ({ app, repo, country }) => {
      const key = `appstore:${app}:${country}`;
      const cursor = store.cursor(key);
      let entries: FeedEntry[];
      try {
        entries = await this.reviews(app, country);
      } catch (error) {
        console.warn(`[triage] appstore ${app}/${country}: ${(error as Error).message}`);
        return;
      }
      const ids = entries.map(e => e.id?.label ?? "").filter(id => /^\d+$/.test(id));
      const newest = ids.reduce((max, id) => (BigInt(id) > BigInt(max) ? id : max), cursor ?? "0");
      if (newest !== cursor) cursors[key] = newest;
      if (cursor === null) return;
      for (const entry of entries) {
        const reviewId = entry.id?.label ?? "";
        if (!/^\d+$/.test(reviewId) || BigInt(reviewId) <= BigInt(cursor)) continue;
        const id = `appstore:${reviewId}`;
        if (store.isSeen("triage", id)) continue;
        const rating = Number(entry["im:rating"]?.label);
        const meta = [`${rating}/5 stars`, entry["im:version"]?.label && `version ${entry["im:version"].label}`, country.toUpperCase(), entry.updated?.label].filter(Boolean).join(", ");
        items.push({
          id, source: "appstore", repo, rating, review: { appId: app, title: entry.title?.label ?? "" },
          url: `https://apps.apple.com/${country}/app/id${app}?see-all=reviews`,
          author: entry.author?.name?.label ?? "App Store reviewer",
          text: `[App Store review, ${meta}]\n\n${entry.title?.label ?? ""}\n\n${(entry.content?.label ?? "").slice(0, REVIEW_CHARS)}`,
        });
      }
    }));
    items.sort((a, b) => (BigInt(a.id.split(":")[1]) < BigInt(b.id.split(":")[1]) ? -1 : 1));
    return { items, cursors };
  }

  private async reviews(app: string, country: string): Promise<FeedEntry[]> {
    const response = await this.fetcher(`https://itunes.apple.com/${country}/rss/customerreviews/page=1/id=${app}/sortby=mostrecent/json`, {
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const feed = (await response.json() as { feed?: { entry?: FeedEntry | FeedEntry[] } }).feed;
    const entries = feed?.entry === undefined ? [] : Array.isArray(feed.entry) ? feed.entry : [feed.entry];
    // Older feed versions put the app itself first; it has no rating.
    return entries.filter(entry => entry["im:rating"]);
  }
}

export interface TriageDeps {
  config: RunnerConfig;
  store: Store;
  github: GitHubApi;
  builder: Builder;
  notifier: Notifier;
  sources: Source[];
  /** The decision model's shadow (decisions.ts): asked beside Claude, never acted on. Null or absent: off. */
  decisions?: Decisions | null;
  /**
   * Takes out the emails that reply on a job board clarification (matched by the listing reference, not the sender),
   * proposes for the owner's approval what they ask for, and returns the items still to triage (jobReview.ts handleReplies).
   */
  jobReview?: { handleReplies(items: TriageItem[]): Promise<TriageItem[]> };
}

export interface TriageReport {
  items: number;
  proposals: Proposal[];
  digest: string;
}

interface Proposal { title: string; url: string; approved: boolean; number: number; /** Added to this existing issue, not filed anew. */ sameAs?: { number: number; state: "open" | "closed" } }

/** Each repository's issue list for triage, reused for a few minutes: triage runs every couple of minutes. */
const issueCache = new Map<string, { at: number; list: RelatedIssue[] }>();
const ISSUE_CACHE_MS = 10 * 60_000;
/** For tests: forget the cached issue lists. */
export function clearIssueCache(): void { issueCache.clear(); }

/** One triage pass: collect → decide (model) → propose (GitHub issues awaiting the owner's approval) → digest. */
export async function triage(deps: TriageDeps): Promise<TriageReport> {
  const items: TriageItem[] = [];
  const cursors: Record<string, string> = {};
  for (const source of deps.sources) {
    try {
      const collected = await source.collect(deps.store);
      items.push(...collected.items);
      Object.assign(cursors, collected.cursors);
    } catch (error) {
      console.warn(`[triage] source ${source.name} failed: ${(error as Error).message}`);
    }
  }
  const commitCursors = () => { for (const [key, value] of Object.entries(cursors)) deps.store.setCursor(key, value); };
  if (deps.jobReview && items.length) {
    try {
      const rest = await deps.jobReview.handleReplies(items);
      const kept = new Set(rest.map(i => i.id));
      // A claimed reply is handled (or reported) there: it never reaches the general triage, and isn't read twice.
      for (const item of items) if (!kept.has(item.id)) deps.store.markSeen("triage", item.id);
      items.splice(0, items.length, ...rest);
    } catch (error) {
      console.warn(`[triage] job replies: ${(error as Error).message}`);
    }
  }
  if (items.length === 0) {
    commitCursors();
    return { items: 0, proposals: [], digest: "" };
  }

  const repos = configuredRepos(deps.config).map(r => `${r.owner}/${r.repo}`);
  const publicRepos: string[] = [];
  for (const name of repos) {
    const [owner, repo] = name.split("/");
    // Unknown visibility is treated as public: the safer assumption for what a proposal may contain.
    if (await deps.github.isPublic(owner, repo).catch(() => true)) publicRepos.push(name);
  }
  const byId = new Map(items.map(item => [item.id, item]));
  // Shadow only: Jev answers about each item in the background while Claude triages; nothing here waits for it.
  try {
    deps.decisions?.triageShadow(items, repos);
  } catch (error) {
    console.warn(`[triage] jev shadow: ${(error as Error).message}`);
  }
  // What's already filed, so a report of a known problem joins its issue (issueHygiene.ts) instead of opening another:
  // the repositories the items name, or every one when an item names none (email, voice notes). Content-train issues
  // aren't reports, and short summaries keep the prompt small (~230 issues across the repos on 2026-12-14).
  const issues: Record<string, RelatedIssue[]> = {};
  const named = items.map(item => item.repo);
  for (const name of new Set(named.some(r => !r) ? repos : named as string[])) {
    const [owner, repo] = name.split("/");
    const cached = issueCache.get(name.toLowerCase());
    if (cached && Date.now() - cached.at < ISSUE_CACHE_MS) { issues[name] = cached.list; continue; }
    try {
      issues[name] = await relatedIssues(deps.github, owner, repo, new Date(), undefined, { skipLabels: [deps.config.labels.content], summaryChars: 120 });
      issueCache.set(name.toLowerCase(), { at: Date.now(), list: issues[name] });
    } catch (error) {
      console.warn(`[triage] existing issues of ${name}: ${(error as Error).message}`);
    }
  }
  const proposals: TriageReport["proposals"] = [];
  const digests: string[] = [];
  // People waiting on the owner's reply, so a report nobody answered is never just ignored.
  const waiting: { item: TriageItem; note: string }[] = [];
  const labels = deps.config.labels;
  let budget = deps.config.maxProposalsPerTriage;
  // Proposals over a limit: their items are marked seen, so the digest names them or nobody would know.
  const leftOut: TriageDecision[] = [];

  // If a chunk fails, cursors stay put and the next pass retries; `seen` marks keep finished items from repeating.
  for (let start = 0; start < items.length; start += TRIAGE_CHUNK) {
    const chunk = items.slice(start, start + TRIAGE_CHUNK);
    const result = await deps.builder.triage({ items: chunk, repos, publicRepos, maxProposals: Math.max(budget, 0), hints: deps.config.vox?.hints, issues });
    if (result.digest) digests.push(result.digest);
    try {
      deps.decisions?.recordTriage(chunk, result.decisions);
    } catch (error) {
      console.warn(`[triage] jev shadow: ${(error as Error).message}`);
    }
    const { chosen, over } = chooseProposals(result.decisions, byId, deps.config);
    leftOut.push(...over);
    // Someone who reported several problems is told which one is out, not that "the problem" is fixed.
    const issuesOf = new Map<string, number>();
    for (const d of chosen) for (const id of new Set([d.id, ...(d.alsoFrom ?? [])])) issuesOf.set(id, (issuesOf.get(id) ?? 0) + 1);
    const several = new Set([...issuesOf].filter(([, count]) => count > 1).map(([id]) => id));
    for (const decision of chosen) {
      const item = byId.get(decision.id)!;
      try {
        const isPublic = publicRepos.some(r => r.toLowerCase() === decision.repo!.toLowerCase());
        const existing = decision.sameAs ? issues[Object.keys(issues).find(r => r.toLowerCase() === decision.repo!.toLowerCase()) ?? ""]?.find(i => i.number === decision.sameAs) : undefined;
        // Adding to an issue isn't new work: it doesn't use up the pass's proposals.
        if (!existing && budget <= 0) {
          leftOut.push(decision);
          continue;
        }
        const proposal = existing ? await addToIssue(deps, decision, item, isPublic, existing) : await propose(deps, decision, item, isPublic);
        proposals.push(proposal);
        if (existing) deps.store.event(null, "triage_joined", `${decision.repo}#${existing.number}: another report (${item.source}) added instead of a new issue`);
        if (item.thread) rememberThreadIssue(deps.store, item.thread, proposal.url);
        if (!existing) budget--;
        // A report on a closed issue is recorded too: its fix may not be out yet. If it already was, the reporters duty
        // doesn't tell them it's fixed (marked afterClose); the digest flags the report instead.
        if (deps.config.reporters) record(deps, decision, existing?.number ?? proposal.number, [item, ...(decision.alsoFrom ?? []).map(id => byId.get(id)).filter((i): i is TriageItem => Boolean(i))], existing?.state === "closed", several);
      } catch (error) {
        console.warn(`[triage] proposal for ${decision.id} failed: ${(error as Error).message}`);
      }
    }
    // Only Discord: email and App Store questions have their own answering paths.
    for (const entry of result.waiting ?? []) if (byId.get(entry.id)?.source === "discord") waiting.push({ item: byId.get(entry.id)!, note: entry.note });
    for (const item of chunk) for (const id of [item.id, ...(item.seenIds ?? [])]) deps.store.markSeen("triage", id);
  }
  commitCursors();
  deps.store.event(null, "triage", `${items.length} items, ${proposals.length} proposals`);
  // The model sometimes writes its newlines escaped; Discord would show a literal "\n".
  const result = { digest: digests.join("\n\n").replace(/\\n/g, "\n") };
  // With a bot, each proposal awaiting approval gets ✅/🧹 reactions: on the digest when it is the
  // only issue the digest links (the bridge only acts on messages about exactly one issue), else on
  // a short message of its own.
  const unapproved = proposals.filter(p => !p.approved && !p.sameAs);
  const filed = (item: TriageItem) => item.thread ? deps.store.cursor(filedIssueKey(item.thread)) : null;
  const controls = deps.notifier.threads;

  const lowReviews = items.filter(item => item.source === "appstore" && (item.rating ?? 5) <= 2);
  const lines = [
    `🗂 **isobot triage**: ${items.length} new item${items.length === 1 ? "" : "s"}, ${proposals.length} proposal${proposals.length === 1 ? "" : "s"}.`,
    ...proposals.map(p => p.sameAs
      ? `• 🔗 ${p.sameAs.state === "closed" ? "⚠️ reported again after it was closed: " : "another report of "}${p.title} <${p.url}>${p.sameAs.state === "closed" ? " (check the fix is released; reopen it if not)" : ""}`
      : `• ${p.approved ? "🏗 " : ""}${p.title} <${p.url}>`),
    ...(lowReviews.length ? [`⚠️ ${lowReviews.length} App Store review${lowReviews.length === 1 ? "" : "s"} at 2 stars or fewer:`] : []),
    ...lowReviews.map(r => `• ${"★".repeat(r.rating ?? 0)} ${r.repo}: ${r.text.split("\n\n")[1]?.slice(0, 80) || "(no title)"} <${r.url}>`),
    ...(waiting.length ? [`🙋 **Waiting on you** (no reply yet):`] : []),
    ...waiting.map(w => `• ${w.item.repo ?? w.item.source}: ${w.note || "asked something"} <${w.item.url ?? ""}>${filed(w.item) ? ` (filed: ${filed(w.item)!.split(" ").map(url => `<${url}>`).join(", ")})` : ""}`),
    ...(leftOut.length ? [`✂️ Over the limit, so **not filed** (file by hand if wanted):`] : []),
    ...leftOut.slice(0, 10).map(d => `• ${d.repo}: ${d.title}${byId.get(d.id)?.url && byId.get(d.id)?.source !== "email" ? ` (from <${byId.get(d.id)!.url}>)` : ""}`),
    ...(leftOut.length > 10 ? [`• and ${leftOut.length - 10} more`] : []),
    ...(proposals.some(p => p.approved) ? [`🏗 = rated small and queued to build, merge and ship; add \`${labels.stop}\` to cancel one.`] : []),
    ...(unapproved.length ? [controls
      ? `${proposals.some(p => p.approved) ? "The rest are" : "This is"} major or less certain: react ${CONTROLS.start} to have isobot build it, or ${CONTROLS.cleanup} to dismiss it (or add \`${labels.ready}\` on GitHub).`
      : `The rest are major or less certain: add \`${labels.ready}\`, or react ✅ in the issue's Discord help thread, to have isobot build one.`] : []),
    result.digest,
  ];
  const digest = lines.filter(Boolean).join("\n");
  const onDigest = controls && unapproved.length === 1 && issueUrls(digest).size === 1;
  await deps.notifier.discord(digest, onDigest ? PROPOSAL_CONTROLS : []);
  if (controls && !onDigest) {
    for (const p of unapproved) await deps.notifier.discord(`🗳 **${p.title}** <${p.url}>`, PROPOSAL_CONTROLS);
  }
  return { items: items.length, proposals, digest: result.digest };
}

/**
 * The decisions to act on, and those over an item's limit. One message can report several unrelated problems, and each
 * becomes its own issue (or a comment on the issue it repeats); a GitHub issue stays one, since the proposal goes on
 * that issue itself. Every item's best proposal comes before anyone's second, so one long message can't use up the
 * pass's budget ahead of other people's reports.
 */
export function chooseProposals(decisions: TriageDecision[], items: Map<string, TriageItem>, config: Pick<RunnerConfig, "vox" | "maxProposalsPerItem">): { chosen: TriageDecision[]; over: TriageDecision[] } {
  const perItem = new Map<string, number>();
  const joined = new Set<string>();
  const ranked: { decision: TriageDecision; turn: number }[] = [];
  const over: TriageDecision[] = [];
  for (const decision of decisions.filter(d => d.action === "propose").sort((a, b) => b.confidence - a.confidence)) {
    const item = items.get(decision.id)!;
    // An item from a known repository stays there, whatever the (untrusted) text persuaded the model.
    if (item.repo && item.repo.toLowerCase() !== decision.repo?.toLowerCase()) decision.repo = item.repo;
    if (decision.sameAs) {
      // Two points of one message on the same existing issue: one comment.
      const key = `${item.id} ${decision.repo!.toLowerCase()}#${decision.sameAs}`;
      if (joined.has(key)) continue;
      joined.add(key);
    }
    const allowed = item.source === "vox" ? config.vox?.maxProposalsPerNote ?? 3
      : item.source === "github" ? 1
      : config.maxProposalsPerItem ?? PROPOSALS_PER_ITEM;
    const turn = perItem.get(item.id) ?? 0;
    if (turn >= allowed) {
      over.push(decision);
      continue;
    }
    perItem.set(item.id, turn + 1);
    ranked.push({ decision, turn });
  }
  // A stable sort: within a turn, the most confident still comes first.
  return { chosen: ranked.sort((a, b) => a.turn - b.turn).map(r => r.decision), over };
}

/** Adds an issue to those filed from a thread. */
function rememberThreadIssue(store: Store, thread: string, url: string): void {
  const known = (store.cursor(filedIssueKey(thread)) ?? "").split(" ").filter(u => u && u !== url);
  store.setCursor(filedIssueKey(thread), [...known, url].slice(-THREAD_ISSUES).join(" "));
}

/**
 * Whether a proposal skips the approval click. Only work triage rated "small" ever does; the owner's
 * Vox notes follow vox.autoApprove, everything else autoApprove (sources, kinds, confidence).
 */
export function autoApproves(config: Pick<RunnerConfig, "vox" | "autoApprove">, item: TriageItem, decision: TriageDecision): boolean {
  if (decision.scope !== "small") return false;
  if (item.source === "vox") {
    const vox = config.vox;
    return vox?.autoApprove === true && decision.confidence >= (vox.minAutoApproveConfidence ?? 0.7);
  }
  const auto = config.autoApprove;
  return Boolean(auto) && (auto!.sources as string[]).includes(item.source) && auto!.kinds.includes(decision.kind) && decision.confidence >= auto!.minConfidence;
}

async function propose(deps: TriageDeps, decision: TriageDecision, item: TriageItem, isPublic: boolean): Promise<Proposal> {
  const [owner, repo] = decision.repo!.split("/");
  const labels = deps.config.labels;
  const kindLabel = decision.kind === "bug" ? "bug" : decision.kind === "feature" ? "enhancement" : null;
  const approved = autoApproves(deps.config, item, decision);
  const next = approved
    ? `Rated a small ${decision.kind}, so it was approved automatically; add \`${labels.stop}\` to cancel it.`
    : decision.scope === "major"
      ? `Rated a major change, so it waits for you: add \`${labels.ready}\` (or react ✅ in its Discord help thread) to approve a build.`
      : `Add \`${labels.ready}\` (or react ✅ in its Discord help thread) to approve a build.`;
  const footer = `\n\n---\n<sub>Proposed by isobot triage (${decision.scope}, confidence ${decision.confidence.toFixed(2)}): ${decision.reason}. ${next}</sub>\n<!-- isobot:triage:${item.id} -->`;
  if (item.source === "github") {
    const number = Number(item.id.split("#")[1]);
    await deps.github.comment(owner, repo, number, `## isobot proposal\n\n${decision.spec}${footer}`);
    await deps.github.addLabels(owner, repo, number, approved ? [labels.ready, labels.auto] : [labels.proposed]);
    return { title: decision.title, url: item.url!, approved, number };
  }
  // Public repos never get who said it; email links and senders never leave the runner.
  const who = isPublic ? "" : ` from ${item.author}`;
  const link = item.url && item.source !== "email" ? `: ${item.url}` : "";
  const source = item.source === "vox" ? "\n\n**Source:** the owner's Vox.md voice note"
    : item.source === "appstore" ? `\n\n**Source:** App Store review (${item.rating}/5 stars)${link}`
    : `\n\n**Source:** ${item.source} message${who}${link}`;
  const issue = await deps.github.createIssue(owner, repo, decision.title, `${decision.spec}${source}${footer}`,
    [...(approved ? [labels.ready, labels.auto] : [labels.proposed]), ...(kindLabel ? [kindLabel] : [])]);
  return { title: decision.title, url: issue.url, approved, number: issue.number };
}

/** Records who reported `number` (reporters.ts), so they hear back once it's out. Returns how many were new. */
function record(deps: TriageDeps, decision: TriageDecision, number: number, items: TriageItem[], afterClose = false, several: Set<string> = new Set()): number {
  const [owner, repo] = decision.repo!.split("/");
  const reporters = items.map(item => reporterFor(item, owner)).filter((r): r is NonNullable<typeof r> => Boolean(r))
    .map(r => ({ ...r, ...afterClose ? { afterClose: true } : {}, ...several.has(r.item) ? { about: decision.title } : {} }));
  try {
    return addReporters(deps.store, owner, repo, number, { title: decision.title, kind: decision.kind }, reporters);
  } catch (error) {
    console.warn(`[triage] couldn't record reporters of ${decision.repo}#${number}: ${(error as Error).message}`);
    return 0;
  }
}

/**
 * A report of a problem that already has an issue: it goes on that issue as a comment (the source, and what this
 * report adds), so one issue collects every report. A closed issue isn't reopened here: a report after a fix most
 * often predates its release, and the digest flags it for the owner. A GitHub issue someone filed gets a pointer to
 * the existing one, and stays open for the owner to close.
 */
async function addToIssue(deps: TriageDeps, decision: TriageDecision, item: TriageItem, isPublic: boolean, existing: RelatedIssue): Promise<Proposal> {
  const [owner, repo] = decision.repo!.split("/");
  const marker = `<!-- isobot:report:${item.id} -->`;
  const url = `https://github.com/${owner}/${repo}/issues/${existing.number}`;
  if (item.source === "github") {
    const number = Number(item.id.split("#")[1]);
    if (number !== existing.number) {
      await deps.github.comment(owner, repo, number,
        `This looks like the same problem as #${existing.number}${existing.state === "closed" ? ", which was closed as fixed" : ""}. Follow that issue for updates; if this is different, say how.
${marker}`);
    }
    return { title: `${decision.title} (#${number} → #${existing.number})`, url: item.url ?? url, approved: false, number: existing.number, sameAs: { number: existing.number, state: existing.state } };
  }
  const who = isPublic ? "" : ` from ${item.author}`;
  const link = item.url && item.source !== "email" ? `: ${item.url}` : "";
  const source = item.source === "vox" ? "the owner's Vox.md voice note"
    : item.source === "appstore" ? `an App Store review (${item.rating}/5 stars)${link}`
    : `${item.source === "email" ? "an" : "a"} ${item.source} message${who}${link}`;
  const after = existing.state === "closed" ? "\n\nThis report came in after the issue was closed. If the fix is already released, it may not have worked: reopen this issue." : "";
  await deps.github.comment(owner, repo, existing.number,
    `## Another report of this problem\n\nFrom ${source}.${decision.spec.trim() ? `\n\n${decision.spec.trim()}` : ""}${after}\n\n<sub>Added by isobot triage instead of a new issue (confidence ${decision.confidence.toFixed(2)}): ${decision.reason}</sub>\n${marker}`);
  return { title: decision.title, url, approved: false, number: existing.number, sameAs: { number: existing.number, state: existing.state } };
}

/** The distinct GitHub issues a message links, as the bridge counts them. */
function issueUrls(text: string): Set<string> {
  return new Set([...text.matchAll(/https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/g)].map(m => m[0].toLowerCase()));
}
