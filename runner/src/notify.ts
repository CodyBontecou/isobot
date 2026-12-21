import { readFileSync } from "node:fs";
import { DISCORD_MAX_BYTES, mb, type MediaFile } from "./media.js";
import type { HandoffWatch } from "./handoff.js";
import type { Job, Store } from "./store.js";

/** Every job card's footer starts with this; the bridge and the staff chat recognize cards by it. */
export const CARD_FOOTER = "Reply in the thread";

/**
 * Posts runner activity to Discord.
 *
 * With a bot token and channel, each job gets one status card in the channel that is edited as the
 * job moves, plus a thread under it for the detail. Owner replies in that thread reach the runner
 * through the GitHub issue (the bridge relays them), so the thread doubles as a conversation.
 * With only a webhook, job updates fall back to one-line channel messages. With neither, it's silent.
 */
export interface NotifierOptions {
  webhookUrl?: string;
  bot?: { token: string; channelId: string };
  /** Keeps each job's card and thread ids across restarts. Without one, ids live in memory. */
  store?: Pick<Store, "cursor" | "setCursor">;
  /** Optional link to the job in isobot's UI; `{id}` is replaced with the URL-encoded job id. */
  jobUrl?: string;
  /** Records posts that get a 💻 (Herdr handoff); without it nothing gets one. */
  handoff?: Pick<HandoffWatch, "add">;
  /**
   * auto role: whether 💻 works from this runner right now. Only the leader watches for it, and a job's 💻 opens
   * the session on the Mac that built it, so posts get one only while this runner leads.
   */
  handoffActive?: () => boolean;
  fetcher?: typeof fetch;
}

export interface UploadFile {
  name: string;
  data: Uint8Array;
  description: string;
}

export type Phase =
  | "queued" | "blocked" | "devices" | "implementing" | "revising" | "checking" | "fixing" | "reviewing" | "addressing"
  | "pushing" | "ci" | "waiting" | "merged" | "releasing" | "released" | "releaseFailed"
  | "ship" | "shipping" | "shipped" | "shipFailed" | "retrying" | "paused" | "failed" | "stopped" | "cleaned" | "closed";

type Mark = "active" | "wait" | "done" | "fail" | "stop";
type Step = "Build" | "Checks" | "Review" | "PR" | "Merge" | "Release" | "Ship";

const PHASES: Record<Phase, { label: string; emoji: string; step: Step | "done" | null; mark: Mark }> = {
  queued: { label: "Queued", emoji: "⏳", step: "Build", mark: "wait" },
  blocked: { label: "Waiting on another issue", emoji: "⛓", step: "Build", mark: "wait" },
  devices: { label: "Booting test devices", emoji: "📱", step: "Build", mark: "active" },
  implementing: { label: "Implementing", emoji: "🔨", step: "Build", mark: "active" },
  revising: { label: "Revising with your note", emoji: "💬", step: "Build", mark: "active" },
  checking: { label: "Running checks", emoji: "🧪", step: "Checks", mark: "active" },
  fixing: { label: "Fixing failed checks", emoji: "🔧", step: "Checks", mark: "active" },
  reviewing: { label: "Independent review", emoji: "🔍", step: "Review", mark: "active" },
  addressing: { label: "Addressing review", emoji: "✏️", step: "Review", mark: "active" },
  pushing: { label: "Opening the PR", emoji: "📤", step: "PR", mark: "active" },
  ci: { label: "Waiting for GitHub CI", emoji: "⏱", step: "Merge", mark: "active" },
  waiting: { label: "Waiting for you", emoji: "👀", step: "Merge", mark: "wait" },
  merged: { label: "Merged", emoji: "✅", step: "done", mark: "done" },
  releasing: { label: "Releasing", emoji: "📦", step: "Release", mark: "active" },
  released: { label: "Released", emoji: "📦", step: "done", mark: "done" },
  releaseFailed: { label: "Release failed", emoji: "❌", step: "Release", mark: "fail" },
  ship: { label: "Ready to ship: add the ship label", emoji: "🛳", step: "Ship", mark: "wait" },
  shipping: { label: "Shipping", emoji: "🚀", step: "Ship", mark: "active" },
  shipped: { label: "Shipped", emoji: "🚀", step: "done", mark: "done" },
  shipFailed: { label: "Ship step failed", emoji: "❌", step: "Ship", mark: "fail" },
  retrying: { label: "Retrying after a temporary problem", emoji: "⏳", step: null, mark: "wait" },
  paused: { label: "Paused: Claude usage limit", emoji: "⏸", step: null, mark: "wait" },
  failed: { label: "Failed", emoji: "⚠️", step: null, mark: "fail" },
  stopped: { label: "Stopped", emoji: "⏹", step: null, mark: "stop" },
  cleaned: { label: "Dismissed and cleaned up", emoji: "🧹", step: null, mark: "stop" },
  closed: { label: "PR closed without merging", emoji: "⏹", step: null, mark: "stop" },
};

/**
 * One-click controls the owner gets as reactions; the bridge acts on them (keep in sync with
 * src/discord/approval.ts). A job card offers stop, continue and clean up; a proposal start and clean up.
 */
export const CONTROLS = { start: "✅", stop: "🛑", continue: "🔁", cleanup: "🧹" } as const;
/** Moves the conversation into a tab of the owner's local Herdr. The runner acts on it, not the bridge (handoff.ts). */
export const HANDOFF = "💻";
export const CARD_CONTROLS = [CONTROLS.stop, CONTROLS.continue, CONTROLS.cleanup];
export const PROPOSAL_CONTROLS = [CONTROLS.start, CONTROLS.cleanup];

const COLORS: Record<Mark, number> = { active: 0xfbca04, wait: 0x1d76db, done: 0x2ea043, fail: 0xd1242f, stop: 0x6e7781 };
const ICONS: Record<Mark, string> = { active: "🔄", wait: "👀", done: "✅", fail: "❌", stop: "⏹" };
const FINAL = new Set<Phase>(["merged", "released", "shipped", "failed", "stopped", "cleaned", "closed", "releaseFailed", "shipFailed"]);

/** Everything the card shows; persisted per job so a restarted runner keeps editing the same card. */
export interface Card {
  channelId?: string;
  messageId?: string;
  threadId?: string;
  title: string;
  issueUrl: string;
  prUrl?: string;
  phase: Phase;
  /** The step the job last worked on, kept so a failure is shown where it happened. */
  step: Step | "done";
  detail?: string;
  /** Steps after Merge that this repository has (Release, Ship). */
  extraSteps: Step[];
  startedAt: string;
  finishedAt?: string;
  fixRounds: number;
  reviewRounds: number;
  notes: number;
  /** The card carries a 💻 (cards posted before handoff existed get one on their next update). */
  handoff?: boolean;
}

export type CardUpdate = Partial<Pick<Card, "phase" | "detail" | "prUrl" | "extraSteps" | "fixRounds" | "reviewRounds" | "notes" | "title">>;

const API = "https://discord.com/api/v10";

export class Notifier {
  private memory = new Map<string, string>();
  private fetcher: typeof fetch;

  constructor(private options: NotifierOptions = {}) {
    this.fetcher = options.fetcher ?? fetch;
  }

  /** The 💻 watch, while posts should get a 💻. */
  private get watch(): Pick<HandoffWatch, "add"> | undefined {
    return this.options.handoff && (this.options.handoffActive?.() ?? true) ? this.options.handoff : undefined;
  }

  /** Whether job cards and threads are available (bot mode). */
  get threads(): boolean {
    return Boolean(this.options.bot);
  }

  /**
   * A channel-level message (runner started, triage digest, usage pause). `reactions` are added as
   * one-click controls; only a bot can add them, so a webhook posts the text alone. Returns where a bot
   * posted it (null for a webhook or a failed post).
   */
  async discord(content: string, reactions: readonly string[] = [], { handoff = true } = {}): Promise<{ channelId: string; messageId: string } | null> {
    if (this.options.bot) {
      const { channelId } = this.options.bot;
      try {
        const posted = await this.bot("POST", `/channels/${channelId}/messages`, message(content)) as { id: string };
        if (handoff && this.watch) this.watch!.add(channelId, posted.id, { kind: "message" });
        await this.react(channelId, posted.id, handoff && this.watch ? [...reactions, HANDOFF] : reactions);
        return { channelId, messageId: posted.id };
      } catch (error) {
        warn(error);
      }
    } else if (this.options.webhookUrl) {
      await this.webhook(content);
    }
    return null;
  }

  /**
   * Moves a job's card and optionally posts `post` in its thread. `headline` is the one-line channel
   * message used instead when there is only a webhook.
   */
  async job(job: Pick<Job, "id" | "owner" | "repo" | "number" | "title">, update: CardUpdate, post?: string, headline?: string): Promise<void> {
    if (!this.options.bot) {
      if (headline && this.options.webhookUrl) await this.webhook(headline);
      return;
    }
    try {
      const card = this.apply(this.load(job) ?? newCard(job), update);
      await this.publish(job, card);
      if (post && card.threadId) await this.threadPost(job, card.threadId, post);
    } catch (error) {
      warn(error);
    }
  }

  /** Posts in a job's thread without touching the card. Does nothing if the job has no thread yet. */
  async say(job: Pick<Job, "id">, post: string): Promise<void> {
    const card = this.load(job);
    if (!this.options.bot || !card?.threadId) return;
    await this.threadPost(job, card.threadId, post).catch(warn);
  }

  /** A post in a job's thread; with handoff on, it gets a 💻 that opens the job's session. */
  private async threadPost(job: Pick<Job, "id">, threadId: string, post: string): Promise<void> {
    const posted = await this.bot("POST", `/channels/${threadId}/messages`, message(post)) as { id: string } | null;
    if (posted?.id && this.watch) {
      this.watch!.add(threadId, posted.id, { kind: "job", jobId: job.id });
      await this.react(threadId, posted.id, [HANDOFF]);
    }
  }

  /**
   * Uploads screenshots/recordings into a job's thread, where Discord shows them inline. Files over
   * Discord's bot limit are named instead (the PR has them). Does nothing without a thread.
   */
  async media(job: Pick<Job, "id">, text: string, files: MediaFile[]): Promise<void> {
    const card = this.load(job);
    if (!this.options.bot || !card?.threadId || files.length === 0) return;
    const fits = files.filter(f => f.bytes <= DISCORD_MAX_BYTES).slice(0, 10);
    const tooBig = files.filter(f => f.bytes > DISCORD_MAX_BYTES).map(f => `${f.caption} (${mb(f.bytes)}, too big for Discord; it's on the PR)`);
    const content = [text, ...fits.map((f, i) => `${i + 1}. ${f.caption}`), ...tooBig.map(line => `- ${line}`)].join("\n");
    try {
      await this.upload(card.threadId, content, fits.map(f => ({ name: f.name, data: readFileSync(f.file), description: f.caption })));
    } catch (error) {
      warn(error);
    }
  }

  /** True when the runner can post to channels other than its own (a bot, not just a webhook). */
  get canPost(): boolean {
    return Boolean(this.options.bot);
  }

  /**
   * Posts to any channel the bot can write to (e.g. an app's public release channel), with up to
   * ten attachments. Throws, so the caller can retry later; without a bot it does nothing.
   */
  async post(channelId: string, content: string, files: UploadFile[] = []): Promise<void> {
    if (!this.options.bot) return;
    await this.upload(channelId, content, files.slice(0, 10));
  }

  /**
   * Edits the bot's message `messageId` in the channel, or posts a new one when there is none (or it was deleted).
   * Files, when given, replace the message's attachments; without them the old ones stay. Returns the message's id.
   */
  async upsert(channelId: string, content: string, files: UploadFile[], messageId?: string): Promise<string | null> {
    if (!this.options.bot) return null;
    const list = files.slice(0, 10);
    if (messageId) {
      const form = new FormData();
      form.append("payload_json", JSON.stringify({
        ...message(content),
        ...(list.length ? { attachments: list.map((f, i) => ({ id: i, filename: f.name, description: f.description.slice(0, 1024) })) } : {}),
      }));
      list.forEach((f, i) => form.append(`files[${i}]`, new Blob([f.data]), f.name));
      const response = await this.fetcher(`${API}/channels/${channelId}/messages/${messageId}`, {
        method: "PATCH",
        headers: { Authorization: `Bot ${this.options.bot.token}`, "User-Agent": "isobot-runner (https://github.com, 0.1)" },
        body: form,
        signal: AbortSignal.timeout(120_000),
      });
      if (response.ok) { await response.body?.cancel(); return messageId; }
      if (response.status !== 404) throw new Error(`Discord edit returned HTTP ${response.status}: ${(await response.text().catch(() => "")).slice(0, 200)}`);
      await response.body?.cancel();
    }
    return this.upload(channelId, content, list);
  }

  private async upload(channelId: string, content: string, files: UploadFile[]): Promise<string | null> {
    const form = new FormData();
    form.append("payload_json", JSON.stringify({
      ...message(content),
      attachments: files.map((f, i) => ({ id: i, filename: f.name, description: f.description.slice(0, 1024) })),
    }));
    files.forEach((f, i) => form.append(`files[${i}]`, new Blob([f.data]), f.name));
    const response = await this.fetcher(`${API}/channels/${channelId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bot ${this.options.bot!.token}`, "User-Agent": "isobot-runner (https://github.com, 0.1)" },
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(`Discord upload returned HTTP ${response.status}: ${(await response.text().catch(() => "")).slice(0, 200)}`);
    const id = ((await response.json().catch(() => null)) as { id?: unknown } | null)?.id;
    return typeof id === "string" ? id : null;
  }

  /** Forgets a job's card, so the next update starts a new card and thread (a fresh approval). */
  reset(job: Pick<Job, "id">): void {
    this.save(job.id, null);
  }

  card(job: Pick<Job, "id">): Card | null {
    return this.load(job);
  }

  private apply(card: Card, update: CardUpdate): Card {
    const next: Card = { ...card, ...Object.fromEntries(Object.entries(update).filter(([, v]) => v !== undefined)) };
    if (update.phase) {
      const step = PHASES[update.phase].step;
      if (step) next.step = step;
      // A new phase replaces the old detail unless the caller gave one.
      if (update.detail === undefined) delete next.detail;
      if (FINAL.has(update.phase)) next.finishedAt ??= new Date().toISOString();
      else delete next.finishedAt;
    }
    return next;
  }

  private async publish(job: Pick<Job, "id" | "number" | "title" | "repo">, card: Card): Promise<void> {
    const { channelId } = this.options.bot!;
    const body = { ...renderCard(card, this.jobLink(job.id)), allowed_mentions: { parse: [] } };
    if (card.messageId && card.channelId) {
      try {
        await this.bot("PATCH", `/channels/${card.channelId}/messages/${card.messageId}`, body);
        if (this.watch && !card.handoff) {
          this.watch!.add(card.channelId, card.messageId, { kind: "job", jobId: job.id });
          await this.react(card.channelId, card.messageId, [HANDOFF]);
          card.handoff = true;
        }
        this.save(job.id, card);
        return;
      } catch (error) {
        // The card was deleted by hand: start a new one rather than going quiet.
        if ((error as DiscordError).status !== 404) throw error;
      }
    }
    const created = await this.bot("POST", `/channels/${channelId}/messages`, body) as { id: string };
    card.channelId = channelId;
    card.messageId = created.id;
    this.save(job.id, card);
    const thread = await this.bot("POST", `/channels/${channelId}/messages/${created.id}/threads`, {
      name: threadName(job), auto_archive_duration: 10080,
    }) as { id: string };
    card.threadId = thread.id;
    this.save(job.id, card);
    await this.bot("POST", `/channels/${thread.id}/messages`, message(
      `Following ${card.issueUrl}\nReply here to talk to isobot about this job: your replies go to the builder ` +
      `(during a build, or as a revision of an open PR). Comments on the issue and \`npm run runner -- say\` work the same way.\n` +
      `React on the card: ${CONTROLS.stop} stop (un-click to continue) · ${CONTROLS.continue} build again after a failure or stop · ${CONTROLS.cleanup} dismiss and clean up` +
      `${this.watch ? ` · ${HANDOFF} continue the builder's session in a Herdr tab on the Mac` : ""}.`,
    ));
    if (this.watch) {
      this.watch!.add(channelId, created.id, { kind: "job", jobId: job.id });
      card.handoff = true;
      this.save(job.id, card);
    }
    await this.react(channelId, created.id, this.watch ? [...CARD_CONTROLS, HANDOFF] : CARD_CONTROLS);
  }

  /** Adds the bot's reactions in order, so they show up as buttons. A failed one is only logged. */
  private async react(channelId: string, messageId: string, emojis: readonly string[]): Promise<void> {
    for (const emoji of emojis) {
      await this.bot("PUT", `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`, undefined).catch(warn);
    }
  }

  private jobLink(id: string): string | undefined {
    return this.options.jobUrl?.replaceAll("{id}", encodeURIComponent(id));
  }

  private load(job: Pick<Job, "id">): Card | null {
    const raw = this.options.store ? this.options.store.cursor(`discord:${job.id}`) : this.memory.get(job.id);
    if (!raw) return null;
    try { return JSON.parse(raw) as Card; } catch { return null; }
  }

  private save(id: string, card: Card | null): void {
    const raw = card ? JSON.stringify(card) : "";
    if (this.options.store) this.options.store.setCursor(`discord:${id}`, raw);
    else this.memory.set(id, raw);
  }

  private async bot(method: string, route: string, body: unknown, retried = false): Promise<unknown> {
    const response = await this.fetcher(`${API}${route}`, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bot ${this.options.bot!.token}`, "User-Agent": "isobot-runner (https://github.com, 0.1)" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 429 && !retried) {
      const wait = Number((await response.json().catch(() => ({})) as { retry_after?: number }).retry_after ?? 1);
      if (wait <= 10) {
        await new Promise(resolve => setTimeout(resolve, wait * 1000));
        return this.bot(method, route, body, true);
      }
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw Object.assign(new Error(`Discord ${method} ${route.replace(/\d{15,}/g, ":id")} returned HTTP ${response.status}: ${text.slice(0, 200)}`), { status: response.status }) as DiscordError;
    }
    return response.status === 204 ? null : response.json();
  }

  private async webhook(content: string): Promise<void> {
    try {
      const response = await this.fetcher(this.options.webhookUrl!, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...message(content), username: "isobot runner" }),
        signal: AbortSignal.timeout(15_000),
      });
      await response.body?.cancel();
      if (!response.ok) console.warn(`[notify] Discord webhook returned HTTP ${response.status}`);
    } catch (error) {
      warn(error);
    }
  }
}

interface DiscordError extends Error { status: number }

function warn(error: unknown): void {
  console.warn("[notify] Discord:", (error as Error).message);
}

/** Never ping anyone from automated output. */
function message(content: string): { content: string; allowed_mentions: { parse: never[] } } {
  return { content: content.length > 1900 ? `${content.slice(0, 1899)}…` : content, allowed_mentions: { parse: [] } };
}

function newCard(job: Pick<Job, "owner" | "repo" | "number" | "title">): Card {
  return {
    title: job.title, issueUrl: `https://github.com/${job.owner}/${job.repo}/issues/${job.number}`,
    phase: "queued", step: "Build", extraSteps: [], startedAt: new Date().toISOString(), fixRounds: 0, reviewRounds: 0, notes: 0,
  };
}

function threadName(job: Pick<Job, "repo" | "number" | "title">): string {
  const name = `${job.repo}#${job.number} · ${job.title}`;
  return name.length > 100 ? `${name.slice(0, 99)}…` : name;
}

const unix = (iso: string) => Math.floor(Date.parse(iso) / 1000);

/** The card as a Discord message body: one embed and link buttons. Pure, for tests. */
export function renderCard(card: Card, jobUrl?: string): { content: string; embeds: unknown[]; components: unknown[] } {
  const phase = PHASES[card.phase];
  const steps: Step[] = ["Build", "Checks", "Review", "PR", "Merge", ...card.extraSteps];
  const at = card.step === "done" ? steps.length : Math.max(0, steps.indexOf(card.step));
  const track = steps.map((step, i) => `${i < at ? "✅" : i === at ? ICONS[phase.mark] : "▫️"} ${step}`).join(" → ");
  const counts = [
    card.fixRounds ? `${card.fixRounds} fix round${card.fixRounds === 1 ? "" : "s"}` : "",
    card.reviewRounds ? `${card.reviewRounds} review round${card.reviewRounds === 1 ? "" : "s"}` : "",
    card.notes ? `${card.notes} note${card.notes === 1 ? "" : "s"} from you` : "",
  ].filter(Boolean);
  const timing = card.finishedAt
    ? `Finished <t:${unix(card.finishedAt)}:R> after ${duration(Date.parse(card.finishedAt) - Date.parse(card.startedAt))}`
    : `Started <t:${unix(card.startedAt)}:R>`;
  const title = `#${card.issueUrl.split("/").pop()} · ${card.title}`;
  const repo = card.issueUrl.split("/").slice(3, 5).join("/");
  const buttons = [
    { type: 2, style: 5, label: "Issue", url: card.issueUrl },
    ...(card.prUrl ? [{ type: 2, style: 5, label: "Pull request", url: card.prUrl }] : []),
    ...(jobUrl ? [{ type: 2, style: 5, label: "Open in isobot", url: jobUrl }] : []),
  ];
  return {
    content: "",
    embeds: [{
      title: title.length > 256 ? `${title.slice(0, 255)}…` : title,
      url: card.issueUrl,
      color: COLORS[phase.mark],
      author: { name: repo },
      description: [
        `**${phase.emoji} ${phase.label}**${card.detail ? `\n${card.detail.slice(0, 600)}` : ""}`,
        track,
        [timing, ...counts].join(" · "),
      ].join("\n\n"),
      footer: { text: card.finishedAt ? `${CARD_FOOTER} to follow up` : `${CARD_FOOTER} to steer this build` },
    }],
    components: [{ type: 1, components: buttons }],
  };
}

function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
