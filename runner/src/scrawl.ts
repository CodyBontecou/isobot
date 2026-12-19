import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline as streamPipeline } from "node:stream/promises";
import { MAX_IMAGE_BYTES, MAX_VIDEO_BYTES } from "./media.js";

/**
 * Scrawl captures from the owner's phones become isobot issues (docs/scrawl.md). ScrawlKit in each app uploads the
 * recording to the Pi Worker (`/api/scrawl/ingest`), which keeps it in R2. Here the runner picks up what's pending,
 * builds the `.scrawl` bundle with the `scrawl` CLI (keyframes, contact sheet, transcript), publishes the images on
 * the app repo's `isobot/media` branch, opens the issue as ready, and tells the Worker it's done so the movie is
 * deleted there. Only the owner's paired phones hold the upload token, so a capture counts as the owner's own ticket.
 */

export interface ScrawlConfig {
  /** Default true when this block is present. */
  enabled?: boolean;
  /** App bundle ID (longest case-insensitive prefix wins) → owner/repo the issue goes to. */
  apps: Record<string, string>;
  /** Default 60. */
  pollSeconds?: number;
  /** The scrawl CLI; default ~/.local/bin/scrawl, then /opt/homebrew/bin/scrawl, then `scrawl` on PATH. */
  bin?: string;
  /** Default true: Claude writes the issue title from the narration. false: the first sentence said. */
  claudeTitles?: boolean;
  /** Default 7: keyframes shown on the issue besides the contact sheet. */
  maxFrames?: number;
}

export interface PendingCapture {
  id: string;
  bundleId: string;
  app: string;
  recordedAt: string;
  receivedAt: string;
  duration: number | null;
  recordingBytes: number;
}

export interface ScrawlDeps {
  config: ScrawlConfig;
  piUrl: string;
  piToken: string;
  /** Where bundles are kept: <home>/scrawl/<id>/capture.scrawl. */
  home: string;
  labels: string[];
  createIssue(owner: string, repo: string, title: string, body: string, labels: string[]): Promise<{ number: number; url: string }>;
  /** Pushes files on the repo's isobot/media branch (after syncing its clone) and returns a URL per name. */
  publishMedia(owner: string, repo: string, prefix: string, files: { file: string; name: string }[], message: string): Promise<Record<string, string>>;
  /** Writes the title from the summary (Claude, builder.scrawlTitle). Without it, or when it fails, the first sentence said is used. */
  title?: (input: { app: string; summary: string }) => Promise<string>;
  /** Runs the scrawl CLI. */
  runScrawl(bin: string, args: string[], cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }>;
  fetcher?: typeof fetch;
  log?: (line: string) => void;
}

const ID = /^[0-9a-f]{32}$/;

/** The configured repo for an app: the longest bundle-ID prefix that matches, ignoring case. */
export function repoForApp(apps: Record<string, string>, bundleId: string): string | null {
  const id = bundleId.toLowerCase();
  let best: [string, string] | null = null;
  for (const [prefix, repo] of Object.entries(apps)) {
    const p = prefix.toLowerCase();
    if ((id === p || id.startsWith(p)) && (!best || p.length > best[0].length)) best = [p, repo];
  }
  return best?.[1] ?? null;
}

export function scrawlBin(config: ScrawlConfig, home = homedir()): string {
  if (config.bin) return config.bin.replace(/^~(?=\/)/, home);
  for (const candidate of [path.join(home, ".local", "bin", "scrawl"), "/opt/homebrew/bin/scrawl"]) {
    if (existsSync(candidate)) return candidate;
  }
  return "scrawl";
}

/** The narration as one line, from summary.md's keyframe lines: `- #1 (0:04) [tapped] “words”`. */
export function narration(summary: string): string {
  const quotes = [...summary.matchAll(/“([^”]*)”/g)].map(m => m[1].trim()).filter(Boolean);
  return quotes.join(" ").replace(/\s+/g, " ").trim();
}

/** "Whereday: The slider is not working as expected" from the first sentence said. */
export function issueTitle(app: string, summary: string): string {
  const said = narration(summary);
  const sentence = said.match(/^.+?[.!?](?=\s|$)/)?.[0] ?? said;
  let text = sentence.replace(/[.!?]+$/, "").trim();
  if (text.length > 90) text = `${text.slice(0, 90).replace(/\s+\S*$/, "")}…`;
  return text ? `${app}: ${text[0].toUpperCase()}${text.slice(1)}` : `${app}: Scrawl capture`;
}

function clock(ms: number): string {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

interface BundleInfo {
  durationMs?: number;
  source?: string;
  device?: { name?: string; system?: string; app?: string; appVersion?: string; appShortVersion?: string };
}

/** A model-written title made safe for an issue: one line, no quotes or trailing period, at most 80 characters. */
export function cleanTitle(app: string, title: string): string | null {
  let text = title.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "").replace(/[.!]+$/, "").trim();
  const prefix = `${app}:`;
  if (text.toLowerCase().startsWith(prefix.toLowerCase())) text = text.slice(prefix.length).trim();
  if (!text) return null;
  if (text.length > 80) text = `${text.slice(0, 80).replace(/\s+\S*$/, "")}…`;
  return `${app}: ${text[0].toUpperCase()}${text.slice(1)}`;
}

export function issueBody(input: {
  capture: PendingCapture; summary: string; info: BundleInfo; bundleDir: string;
  sheetUrl?: string; frames: { name: string; url: string }[]; videoUrl?: string; home?: string;
}): string {
  const { capture, info } = input;
  const device = info.device ?? {};
  const version = device.appShortVersion ? ` ${device.appShortVersion}${device.appVersion ? ` (${device.appVersion})` : ""}` : "";
  const duration = info.durationMs ? clock(info.durationMs) : capture.duration ? clock(capture.duration * 1000) : null;
  const where = [device.name ?? (info.source === "android" ? "Android" : "Phone"), device.system].filter(Boolean).join(", ");
  // summary.md's first line names the bundle's folder and the second says to open the images; the issue says both its own way.
  const lines = input.summary.split("\n");
  const rest = lines.slice(lines[0]?.startsWith("[scrawl") ? 1 : 0).filter(l => !/^Open contact-sheet\.png/.test(l)).join("\n").trim();
  const local = input.home && input.bundleDir.startsWith(input.home) ? `~${input.bundleDir.slice(input.home.length)}` : input.bundleDir;
  return [
    `<!-- isobot:scrawl ${capture.id} -->`,
    `Scrawl capture from **${capture.app}${version}** on ${where}${duration ? ` · ${duration}` : ""} · recorded ${capture.recordedAt}.`,
    "The owner recorded this on their phone: the narration is what they said, and the red marks and taps are on the images. Look at the contact sheet and keyframes before changing anything.",
    ...(input.sheetUrl ? ["", `![Contact sheet](${input.sheetUrl})`] : []),
    "", "## Narration", "", rest || "_(nothing was said)_",
    ...(input.frames.length ? ["", "## Keyframes", "", "<details><summary>Full-size keyframes</summary>", "",
      ...input.frames.map(f => `![${f.name}](${f.url})`), "", "</details>"] : []),
    ...(input.videoUrl ? ["", `Recording: [recording.mp4](${input.videoUrl})`] : []),
    "", `Bundle on the runner Mac: \`${local}\` (\`scrawl zoom <bundle> --at 0:12\` makes a dense sheet around a moment; \`scrawl frames <bundle> --from 0:02 --to 0:07\` pulls a range).`,
  ].join("\n");
}

export class ScrawlIntake {
  private warned = new Set<string>();

  constructor(private deps: ScrawlDeps) {}

  private log(line: string): void { (this.deps.log ?? console.log)(`[scrawl] ${line}`); }

  private async api(pathname: string, init: RequestInit = {}): Promise<Response> {
    const response = await (this.deps.fetcher ?? fetch)(`${this.deps.piUrl}${pathname}`, {
      ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${this.deps.piToken}` },
      signal: AbortSignal.timeout(10 * 60_000),
    });
    if (!response.ok) throw new Error(`${init.method ?? "GET"} ${pathname} → HTTP ${response.status}`);
    return response;
  }

  async pending(): Promise<PendingCapture[]> {
    const body = await (await this.api("/api/scrawl/pending")).json() as { captures?: PendingCapture[] };
    return (body.captures ?? []).filter(c => ID.test(c.id));
  }

  private async download(id: string, name: "timeline.json" | "recording.mp4", file: string, bytes?: number): Promise<void> {
    if (existsSync(file) && (bytes === undefined || statSync(file).size === bytes)) return;
    const response = await this.api(`/api/scrawl/captures/${id}/${name}`);
    if (!response.body) throw new Error(`${name} had no body`);
    const partial = `${file}.partial`;
    await streamPipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), createWriteStream(partial));
    renameSync(partial, file);
  }

  /** Every pending capture with a configured app becomes one issue. Returns the issue URLs created. */
  async poll(): Promise<string[]> {
    const created: string[] = [];
    for (const capture of await this.pending()) {
      try {
        const url = await this.process(capture);
        if (url) created.push(url);
      } catch (error) {
        this.log(`${capture.id} (${capture.bundleId}) failed, retrying next poll: ${(error as Error).message}`);
      }
    }
    return created;
  }

  async process(capture: PendingCapture): Promise<string | null> {
    const target = repoForApp(this.deps.config.apps, capture.bundleId);
    if (!target) {
      if (!this.warned.has(capture.bundleId)) this.log(`no repo for ${capture.bundleId}; add it to scrawl.apps in the runner config (capture ${capture.id} waits)`);
      this.warned.add(capture.bundleId);
      return null;
    }
    const [owner, repo] = target.split("/");
    const dir = path.join(this.deps.home, "scrawl", capture.id);
    mkdirSync(dir, { recursive: true });
    const marker = path.join(dir, "issue.json");
    // An issue made before a crash (or before the done call failed) is never made twice.
    if (existsSync(marker)) {
      const { url } = JSON.parse(readFileSync(marker, "utf8")) as { url: string };
      await this.done(capture.id, url);
      return null;
    }

    const timeline = path.join(dir, "timeline.json");
    const movie = path.join(dir, "recording.mp4");
    await this.download(capture.id, "timeline.json", timeline);
    await this.download(capture.id, "recording.mp4", movie, capture.recordingBytes);

    const bundleDir = path.join(dir, "capture.scrawl");
    const summaryFile = path.join(bundleDir, "summary.md");
    if (!existsSync(summaryFile)) {
      const bin = scrawlBin(this.deps.config);
      const result = await this.deps.runScrawl(bin, ["import", movie, "--timeline", timeline, "--out", bundleDir], dir);
      if (result.code !== 0 || !existsSync(summaryFile)) {
        throw new Error(`scrawl import failed (${result.code}): ${(result.stderr || result.stdout).trim().slice(-500)}`);
      }
    }
    const summary = readFileSync(summaryFile, "utf8");
    let info: BundleInfo = {};
    try { info = JSON.parse(readFileSync(path.join(bundleDir, "scrawl.json"), "utf8")) as BundleInfo; } catch { /* the summary is enough */ }

    const files: { file: string; name: string }[] = [];
    const sheet = path.join(bundleDir, "contact-sheet.png");
    if (existsSync(sheet) && statSync(sheet).size <= MAX_IMAGE_BYTES) files.push({ file: sheet, name: "contact-sheet.png" });
    const framesDir = path.join(bundleDir, "frames");
    const frameNames = existsSync(framesDir) ? readdirSync(framesDir).filter(n => /^frame-\d+\.png$/.test(n)).sort() : [];
    const maxFrames = this.deps.config.maxFrames ?? 7;
    for (const name of frameNames.slice(0, maxFrames)) {
      const file = path.join(framesDir, name);
      if (statSync(file).size <= MAX_IMAGE_BYTES) files.push({ file, name });
    }
    if (statSync(movie).size <= MAX_VIDEO_BYTES) files.push({ file: movie, name: "recording.mp4" });
    const urls = await this.deps.publishMedia(owner, repo, `scrawl/${capture.id}`, files, `Scrawl capture ${capture.id} from ${capture.app}`);

    const body = issueBody({
      capture, summary, info, bundleDir, home: homedir(),
      sheetUrl: urls["contact-sheet.png"],
      frames: frameNames.slice(0, maxFrames).filter(n => urls[n]).map(n => ({ name: n, url: urls[n] })),
      videoUrl: urls["recording.mp4"],
    });
    let title = issueTitle(capture.app, summary);
    if (this.deps.title) {
      try {
        title = cleanTitle(capture.app, await this.deps.title({ app: capture.app, summary })) ?? title;
      } catch (error) {
        this.log(`${capture.id}: title from Claude failed, using the first sentence: ${(error as Error).message}`);
      }
    }
    const issue = await this.deps.createIssue(owner, repo, title, body, this.deps.labels);
    writeFileSync(marker, JSON.stringify({ number: issue.number, url: issue.url, repo: target }));
    this.log(`${capture.id} → ${issue.url}`);
    await this.done(capture.id, issue.url);
    return issue.url;
  }

  private async done(id: string, issueUrl: string): Promise<void> {
    await this.api(`/api/scrawl/captures/${id}/done`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ issueUrl }),
    });
  }
}
