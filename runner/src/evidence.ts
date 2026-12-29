import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { CRASH_MARKER, crashContextKey, crashNoteKey } from "./crashes.js";
import type { DiscordMessage } from "./discordApi.js";
import type { Store } from "./store.js";

/**
 * Private evidence for a build: what a person saw, which the public issue only points at. A report filed from
 * Discord links to a thread whose screenshots and screen recording show the bug; a TestFlight crash on a public
 * repository leaves the tester's note out of the issue. Without them a builder can't tell which screen broke or
 * what the tester did, and stops with "the builder made no changes" (vox.md#457 and #459, 2026-12-09).
 *
 * At build time the runner reads them itself (the build sandbox can't reach Discord or App Store Connect): the
 * messages and the tester's note go into the builder's task, and images (plus a frame sheet of each video) go in
 * the workspace's `.git/isobot-evidence/`, where the builder can open them and git never commits them. None of it
 * goes on the issue, the PR or the repository. People are named "Person 1", "Person 2": never their names.
 */

export interface EvidenceFile {
  name: string;
  data: Buffer;
}

export interface Evidence {
  /** Markdown for the builder's task. */
  text: string;
  files: EvidenceFile[];
}

export interface EvidenceDeps {
  store: Pick<Store, "cursor">;
  /** The configured Discord guild's id (null when unknown: then no channel is read). */
  guildId?: () => Promise<string | null>;
  /** Discord category name (any case) → owner/repo (`discordCategories`): only channels under one mapped to the build's repo are read. */
  categories?: Record<string, string>;
  /** Channels never read: the staff, runner and job channels. */
  blocked?: string[];
  /** Discord REST (discordApi.ts); without it Discord links are left as they are. */
  discord?: { request<T = unknown>(method: string, route: string): Promise<T> } | null;
  /** Downloads an attachment; null when it fails or is over `maxBytes`. */
  download?(url: string, maxBytes: number): Promise<Buffer | null>;
  /** A contact sheet of a video's frames (PNG), or null without ffmpeg. */
  frames?(video: Buffer, name: string): Promise<Buffer | null>;
}

interface Place { id: string; type: number; name?: string; guild_id?: string; parent_id?: string | null; permission_overwrites?: { id: string; deny: string }[] }
const VIEW_CHANNEL = 1024n;
const THREADS = new Set([10, 11, 12]);

/**
 * Whether a linked channel may be read for this repository: in the configured guild, under a category mapped to the
 * repo (a thread through its parent), not one of isobot's own channels, and visible to @everyone.
 */
export async function readable(deps: EvidenceDeps, channelId: string, repo: string): Promise<boolean> {
  try {
    const guild = await deps.guildId?.();
    if (!guild || !deps.discord) return false;
    const blocked = new Set(deps.blocked ?? []);
    const chain: Place[] = [];
    let id: string | null | undefined = channelId;
    for (let depth = 0; id && depth < 3; depth++) {
      if (blocked.has(id)) return false;
      const place: Place = await deps.discord.request<Place>("GET", `/channels/${id}`);
      if (place.guild_id !== guild) return false;
      chain.push(place);
      id = place.parent_id;
    }
    // chain: the channel, [its thread parent,] its category.
    const category = chain[chain.length - 1];
    if (chain.length < 2 || category.type !== 4 || chain.slice(0, -1).some(c => c.type === 4)) return false;
    if (chain.length === 3 && !THREADS.has(chain[0].type)) return false;
    const mapped = (deps.categories ?? {})[category.name?.toLowerCase() ?? ""];
    if (!mapped || mapped.toLowerCase() !== repo.toLowerCase()) return false;
    return !chain.some(c => {
      const everyone = c.permission_overwrites?.find(o => o.id === guild);
      return everyone ? (BigInt(everyone.deny) & VIEW_CHANNEL) !== 0n : false;
    });
  } catch {
    return false;
  }
}

/** Where the files go in a workspace: inside `.git`, so the builder can read them and nothing commits them. */
export const EVIDENCE_DIR = ".git/isobot-evidence";

const LINK = /https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d+)\/(\d+)(?:\/(\d+))?/g;
const MAX_LINKS = 3;
const MAX_FILES = 8;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const MAX_TEXT = 8000;
const IMAGE = /^image\/(png|jpe?g|gif|webp)$/i;

export interface DiscordLink {
  channel: string;
  message: string | null;
}

/** Discord channel, thread and message links in the given texts (callers pass only trusted ones), each once, at most a few. */
export function discordLinks(texts: string[]): DiscordLink[] {
  const seen = new Map<string, DiscordLink>();
  for (const text of texts) {
    for (const m of text.matchAll(LINK)) {
      const link = { channel: m[2], message: m[3] ?? null };
      const key = `${link.channel}/${link.message ?? ""}`;
      if (!seen.has(key)) seen.set(key, link);
    }
  }
  // A thread link covers the messages linked inside it.
  const threads = new Set([...seen.values()].filter(l => !l.message).map(l => l.channel));
  return [...seen.values()].filter(l => !l.message || !threads.has(l.channel)).slice(0, MAX_LINKS);
}

/** TestFlight crash submissions named by the crash audit's marker. */
export function crashSubmissions(texts: string[]): string[] {
  const marker = new RegExp(`${CRASH_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}testflight:[^:\\s]+:([A-Za-z0-9_-]+) -->`, "g");
  return [...new Set(texts.flatMap(t => [...t.matchAll(marker)].map(m => m[1])))];
}

const safeName = (name: string) => name.replace(/[^\w.-]+/g, "_").slice(-80);

/** Reads everything the issue points at. Null when there's nothing; a source that can't be read is noted, not thrown. */
export async function gatherEvidence(deps: EvidenceDeps, source: { repo: string; linkTexts: string[]; crashTexts: string[] }): Promise<Evidence | null> {
  const { linkTexts: texts } = source;
  const sections: string[] = [];
  const files: EvidenceFile[] = [];
  for (const id of crashSubmissions(source.crashTexts)) {
    const note = deps.store.cursor(crashNoteKey(id));
    if (note) sections.push(`### TestFlight tester's note (crash submission ${id})\n> ${note.replace(/\n/g, "\n> ")}`);
    const context = deps.store.cursor(crashContextKey(id));
    if (context) sections.push(`### Device when it crashed (crash submission ${id})\n${context.split("\n").map(l => `- ${l}`).join("\n")}`);
  }
  const people = new Map<string, string>();
  const person = (m: DiscordMessage) => {
    if (m.author.bot) return "isobot (bot)";
    if (!people.has(m.author.id)) people.set(m.author.id, `Person ${people.size + 1}`);
    return people.get(m.author.id)!;
  };
  if (deps.discord) {
    let n = 0;
    for (const link of discordLinks(texts)) {
      if (!(await readable(deps, link.channel, source.repo))) continue;
      let messages: DiscordMessage[];
      try {
        const query = link.message ? `around=${link.message}&limit=15` : "limit=30";
        messages = (await deps.discord.request<DiscordMessage[]>("GET", `/channels/${link.channel}/messages?${query}`)) ?? [];
      } catch (error) {
        sections.push(`### Discord ${link.message ? "message" : "thread"} ${link.channel}\n(couldn't be read: ${(error as Error).message.slice(0, 160)})`);
        continue;
      }
      const lines: string[] = [];
      for (const m of [...messages].sort((a, b) => a.timestamp.localeCompare(b.timestamp))) {
        const parts = [m.content.trim().slice(0, 1500)];
        for (const a of m.attachments ?? []) {
          const type = a.content_type ?? "";
          const video = type.startsWith("video/");
          if (files.length >= MAX_FILES || !(IMAGE.test(type) || video) || !deps.download) {
            parts.push(`[attachment: ${a.filename}${type ? `, ${type}` : ""}, not downloaded]`);
            continue;
          }
          const data = await deps.download(a.url, video ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES).catch(() => null);
          if (!data) {
            parts.push(`[attachment: ${a.filename}, couldn't be downloaded]`);
            continue;
          }
          n++;
          if (video) {
            const sheet = await deps.frames?.(data, a.filename).catch(() => null) ?? null;
            if (!sheet) {
              parts.push(`[screen recording: ${a.filename}; no frames could be taken from it]`);
              continue;
            }
            const name = `${String(n).padStart(2, "0")}-${safeName(a.filename)}-frames.png`;
            files.push({ name, data: sheet });
            parts.push(`[screen recording: ${a.filename}; frames in time order, left to right then down: ${EVIDENCE_DIR}/${name}]`);
          } else {
            const name = `${String(n).padStart(2, "0")}-${safeName(a.filename)}`;
            files.push({ name, data });
            parts.push(`[image: ${EVIDENCE_DIR}/${name}]`);
          }
        }
        const text = parts.filter(Boolean).join(" ");
        if (text) lines.push(`- ${m.timestamp.slice(0, 16).replace("T", " ")} UTC, ${person(m)}: ${text.replace(/\n+/g, " ")}`);
      }
      if (lines.length) sections.push(`### Discord ${link.message ? "conversation around the linked message" : "thread"}, oldest first\n${lines.join("\n")}`);
    }
  }
  if (!sections.length) return null;
  let text = sections.join("\n\n");
  if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}\n…(cut)`;
  return { text, files };
}

/** The task section: the evidence, and how to treat it. */
export function evidenceSection(evidence: Evidence, filesPlaced: boolean): string {
  return [
    "## Private evidence from the report (keep out of the repository, commits, PR and summary text)",
    "isobot read the sources this issue points at. Open every image listed with Read before deciding what's wrong: " +
      "they show what the reporter saw. Quote nothing personal from here anywhere public; describe the problem in your own words.",
    "A report can raise several problems, and each gets its own issue: fix only what this issue asks for, and leave the rest of the report alone.",
    ...(evidence.files.length && !filesPlaced ? ["(The images couldn't be put in the workspace this time; work from the text.)"] : []),
    evidence.text,
  ].join("\n\n");
}

/** Downloads with a size cap. */
export async function downloadCapped(url: string, maxBytes: number, fetcher: typeof fetch = fetch): Promise<Buffer | null> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > maxBytes) {
    await response.body?.cancel();
    return null;
  }
  const data = Buffer.from(await response.arrayBuffer());
  return data.length > maxBytes ? null : data;
}

const exec = promisify(execFile);

/** Eight frames spread over a video, tiled 4×2 into one PNG, with ffmpeg; null when ffmpeg isn't there or fails. */
export async function ffmpegFrames(video: Buffer, name: string): Promise<Buffer | null> {
  const dir = mkdtempSync(path.join(tmpdir(), "isobot-frames-"));
  try {
    const input = path.join(dir, `in${path.extname(name) || ".mov"}`);
    const output = path.join(dir, "sheet.png");
    writeFileSync(input, video);
    const probe = await exec("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", input], { timeout: 30_000 });
    const duration = Math.max(0.5, Number(probe.stdout.trim()) || 8);
    const fps = (8 / duration).toFixed(3);
    await exec("ffmpeg", ["-loglevel", "error", "-i", input, "-vf", `fps=${fps},scale=360:-2,tile=4x2`, "-frames:v", "1", "-y", output], { timeout: 120_000 });
    return readFileSync(output);
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
