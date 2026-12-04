import { cut, programStatus, queueLines, visibleWidth, type QueueJob, type QueueLine, type QueueSnapshot } from "./queue.js";

/**
 * `runner queue --watch`: the queue as an interactive full-screen view. ↑/↓ (j/k) move a selection, Enter, Space or a
 * click/tap opens or closes a job's details under its row, and the view scrolls to keep the selection in sight. It
 * re-reads the queue every few seconds; keys redraw at once from the last read. The pieces below are pure so they
 * can be tested; runQueueTui wires them to the terminal.
 */

export interface TuiState {
  /** The selected job's id, or null before the first draw. */
  selected: string | null;
  expanded: Set<string>;
  /** First body line shown (the header stays put). */
  scroll: number;
}

export function initialState(): TuiState {
  return { selected: null, expanded: new Set(), scroll: 0 };
}

export interface Screen {
  /** Exactly `height` lines, each cut to the width. */
  lines: string[];
  /** For each screen row, the job it belongs to (for clicks). */
  jobAt: (string | null)[];
  /** The state after the draw: the selection fixed up and scrolled into view. */
  state: TuiState;
}

export interface RenderOptions {
  width: number;
  height: number;
  color?: boolean;
  /** A job's detail lines, shown under it while it's expanded. */
  details: (job: QueueJob) => string[];
  footer?: string;
}

const INVERSE = "\x1b[7m";
const NO_INVERSE = "\x1b[27m";

export function jobsInOrder(snap: QueueSnapshot): QueueJob[] {
  return [...snap.building, ...snap.queued, ...snap.failed, ...snap.waiting];
}

export function render(snap: QueueSnapshot, state: TuiState, options: RenderOptions): Screen {
  const width = Math.max(40, options.width);
  const height = Math.max(6, options.height);
  const color = options.color ?? true;
  const all = queueLines(snap, { width, color });
  const header = all[0];
  const jobs = jobsInOrder(snap);
  const byId = new Map(jobs.map(job => [job.id, job]));

  // Keep the selection on the same job across refreshes; when it's gone, take the first.
  let selected = state.selected && byId.has(state.selected) ? state.selected : jobs[0]?.id ?? null;
  const expanded = new Set([...state.expanded].filter(id => byId.has(id)));

  // The body: the queue's lines, with each expanded job's details after its row (and note).
  const body: QueueLine[] = [];
  const rest = all.slice(1);
  rest.forEach((line, i) => {
    let text = line.text;
    if (line.kind === "row" && line.jobId && expanded.has(line.jobId)) text = mark(text, "▾");
    body.push({ ...line, text });
    const next = rest[i + 1];
    const lastOfJob = line.jobId && (!next || next.jobId !== line.jobId);
    if (lastOfJob && expanded.has(line.jobId!)) {
      for (const detail of options.details(byId.get(line.jobId!)!)) {
        // cut keeps a column for its ellipsis, so wrap one short of the edge.
        for (const piece of wrap(detail, width - 8)) body.push({ kind: "note", jobId: line.jobId, text: cut(`       ${piece}`, width) });
      }
      body.push({ kind: "blank", jobId: line.jobId, text: "" });
    }
  });

  // Scroll so the selected row, and as much of its details as fit, are on screen.
  const room = height - 3; // header, then the body, a blank line and the footer
  let scroll = state.scroll;
  const rowAt = body.findIndex(line => line.kind === "row" && line.jobId === selected);
  if (rowAt !== -1) {
    let lastAt = rowAt;
    while (lastAt + 1 < body.length && body[lastAt + 1].jobId === selected) lastAt++;
    if (rowAt < scroll) scroll = Math.max(0, body[rowAt - 1]?.kind === "title" ? rowAt - 1 : rowAt);
    if (lastAt >= scroll + room) scroll = Math.min(rowAt, lastAt - room + 1);
  }
  scroll = Math.max(0, Math.min(scroll, Math.max(0, body.length - room)));

  const shown = body.slice(scroll, scroll + room);
  const lines: string[] = [cut(header.text, width)];
  const jobAt: (string | null)[] = [null];
  for (const line of shown) {
    let text = cut(line.text, width);
    if (line.kind === "row" && line.jobId === selected) text = highlight(text, width);
    lines.push(text);
    jobAt.push(line.kind === "row" || line.kind === "note" ? line.jobId ?? null : null);
  }
  while (lines.length < height - 2) { lines.push(""); jobAt.push(null); }
  const more = body.length > room ? `  ${scroll + 1}–${Math.min(body.length, scroll + room)} of ${body.length} lines` : "";
  lines.push("");
  jobAt.push(null);
  lines.push(cut(dim(`${options.footer ?? ""}${more}`, color), width));
  jobAt.push(null);
  return { lines, jobAt, state: { selected, expanded, scroll } };
}

/**
 * Word-wraps a plain detail line to `width`, continuing under its text (past a leading label or list marker). Lines
 * with escape sequences (links, styles) are left whole and cut by the caller; at most `max` lines per detail.
 */
export function wrap(text: string, width: number, max = 3): string[] {
  if (text.includes("\x1b") || text.length <= width || width < 20) return [text];
  const indent = " ".repeat(Math.min(12, /^\s*(?:[-*]\s+|\d+\.\s+)?/.exec(text)![0].length));
  const out: string[] = [];
  let rest = text;
  while (rest.length > 0 && out.length < max) {
    const room = out.length ? width - indent.length : width;
    if (rest.length <= room) { out.push(out.length ? indent + rest : rest); rest = ""; break; }
    let at = rest.lastIndexOf(" ", room);
    if (at < room / 2) at = room;
    out.push(out.length ? indent + rest.slice(0, at) : rest.slice(0, at));
    rest = rest.slice(at).trimStart();
  }
  if (rest) out[out.length - 1] = `${out[out.length - 1].slice(0, Math.max(0, width - 1))}…`;
  return out;
}

/** Puts `symbol` in a row's first column (the lead is right-aligned, so it starts with a space). */
function mark(text: string, symbol: string): string {
  return text.startsWith(" ") ? `${symbol}${text.slice(1)}` : text;
}

/** The whole row in reverse video, out to the edge, so it reads as a selection bar. */
function highlight(text: string, width: number): string {
  const pad = Math.max(0, width - visibleWidth(text));
  // Styles inside the row end with their own resets, never a full reset, so the reverse video carries through.
  return `${INVERSE}${text.replaceAll("\x1b[0m", `\x1b[0m${INVERSE}`)}${" ".repeat(pad)}${NO_INVERSE}`;
}

function dim(text: string, on: boolean): string {
  return on && text ? `\x1b[2m${text}\x1b[22m` : text;
}

// ── Input ────────────────────────────────────────────────────────────────────

export type Input =
  | { type: "key"; key: "up" | "down" | "pageup" | "pagedown" | "home" | "end" | "toggle" | "collapse" | "quit" | "refresh" | "other" }
  | { type: "click"; row: number }
  | { type: "wheel"; delta: number };

/** Splits what the terminal sent into keys, clicks and wheel turns (SGR mouse reports). */
export function parseInput(data: string): Input[] {
  const out: Input[] = [];
  let i = 0;
  const key = (k: Extract<Input, { type: "key" }>["key"]) => out.push({ type: "key", key: k });
  while (i < data.length) {
    const rest = data.slice(i);
    const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(rest);
    if (mouse) {
      const button = Number(mouse[1]);
      const row = Number(mouse[3]) - 1;
      if (mouse[4] === "M" && (button & 64) === 64) out.push({ type: "wheel", delta: (button & 1) ? 1 : -1 });
      else if (mouse[4] === "M" && (button & 3) === 0 && (button & 32) === 0) out.push({ type: "click", row });
      i += mouse[0].length;
      continue;
    }
    const csi = /^\x1b(\[|O)([\d;]*)([A-Za-z~])/.exec(rest);
    if (csi) {
      const [, , params, final] = csi;
      if (final === "A") key("up");
      else if (final === "B") key("down");
      else if (final === "H") key("home");
      else if (final === "F") key("end");
      else if (final === "~" && params === "5") key("pageup");
      else if (final === "~" && params === "6") key("pagedown");
      else if (final === "~" && (params === "1" || params === "7")) key("home");
      else if (final === "~" && (params === "4" || params === "8")) key("end");
      else key("other");
      i += csi[0].length;
      continue;
    }
    const c = data[i];
    if (c === "\x1b") key("collapse");
    else if (c === "k") key("up");
    else if (c === "j") key("down");
    else if (c === "g") key("home");
    else if (c === "G") key("end");
    else if (c === "\r" || c === "\n" || c === " ") key("toggle");
    else if (c === "q" || c === "\x03") key("quit");
    else if (c === "r") key("refresh");
    else key("other");
    i++;
  }
  return out;
}

export type Effect = "quit" | "refresh" | null;

/** What a key, click or wheel turn does to the state. `jobAt` is the last screen's row map, for clicks. */
export function apply(state: TuiState, input: Input, jobs: string[], jobAt: (string | null)[], page: number): { state: TuiState; effect: Effect } {
  const at = state.selected ? jobs.indexOf(state.selected) : -1;
  const move = (to: number): TuiState => jobs.length ? { ...state, selected: jobs[Math.max(0, Math.min(jobs.length - 1, to))] } : state;
  const toggle = (id: string | null): TuiState => {
    if (!id) return state;
    const expanded = new Set(state.expanded);
    if (expanded.has(id)) expanded.delete(id);
    else expanded.add(id);
    return { ...state, selected: id, expanded };
  };
  if (input.type === "click") return { state: toggle(jobAt[input.row] ?? null), effect: null };
  if (input.type === "wheel") return { state: move(Math.max(0, at) + input.delta), effect: null };
  switch (input.key) {
    case "up": return { state: move(at - 1), effect: null };
    case "down": return { state: move(at + 1), effect: null };
    case "pageup": return { state: move(at - page), effect: null };
    case "pagedown": return { state: move(at + page), effect: null };
    case "home": return { state: move(0), effect: null };
    case "end": return { state: move(jobs.length - 1), effect: null };
    case "toggle": return { state: toggle(state.selected), effect: null };
    case "collapse": return { state: { ...state, expanded: new Set() }, effect: null };
    case "quit": return { state, effect: "quit" };
    case "refresh": return { state, effect: "refresh" };
    default: return { state, effect: null };
  }
}

// ── The terminal ─────────────────────────────────────────────────────────────

export interface TuiOptions {
  snapshot: () => Promise<QueueSnapshot>;
  details: (job: QueueJob) => string[];
  /** Called when a job is expanded, e.g. to fetch its issue; `redraw` shows what it found. */
  onExpand?: (job: QueueJob, redraw: () => void) => void;
  seconds: number;
}

export async function runQueueTui(options: TuiOptions): Promise<void> {
  const out = process.stdout;
  const input = process.stdin;
  let state = initialState();
  let snap: QueueSnapshot | null = null;
  let error: string | null = null;
  let jobAt: (string | null)[] = [];
  let reading = false;
  const footer = `↑↓ select · ⏎ or click: details · esc: close all · q quits · every ${options.seconds}s · palette: "isobot: Manage a Job…"`;

  const draw = () => {
    const width = out.columns ?? 120;
    const height = out.rows ?? 40;
    if (!snap) {
      out.write(`\x1b[H\x1b[2J${error ? `couldn't read the queue: ${error}` : "reading the queue…"}`);
      return;
    }
    const screen = render(snap, state, { width, height, color: true, details: options.details, footer });
    state = screen.state;
    jobAt = screen.jobAt;
    // Overwrite in place (no clear), so a redraw doesn't flicker.
    out.write(`\x1b[H${screen.lines.map(line => `${line}\x1b[K`).join("\r\n")}\x1b[J${programStatus(snap)}`);
  };
  const refresh = async () => {
    if (reading) return;
    reading = true;
    try {
      snap = await options.snapshot();
      error = null;
    } catch (e) {
      error = (e as Error).message;
    } finally {
      reading = false;
    }
    draw();
  };

  // Alternate screen, hidden cursor, mouse clicks and wheel (SGR reports).
  out.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h");
  let timer: NodeJS.Timeout | undefined;
  await new Promise<void>(resolve => {
    const quit = () => {
      clearInterval(timer);
      out.write("\x1b]7501;state=clear\x1b\\\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l");
      if (input.isTTY) input.setRawMode(false);
      input.pause();
      resolve();
    };
    if (input.isTTY) {
      input.setRawMode(true);
      input.resume();
      input.on("data", chunk => {
        if (!snap) {
          if (parseInput(chunk.toString()).some(i => i.type === "key" && i.key === "quit")) quit();
          return;
        }
        const jobs = jobsInOrder(snap);
        const ids = jobs.map(job => job.id);
        for (const event of parseInput(chunk.toString())) {
          const before = state.expanded;
          const result = apply(state, event, ids, jobAt, Math.max(1, (out.rows ?? 40) - 6));
          state = result.state;
          if (result.effect === "quit") return quit();
          if (result.effect === "refresh") void refresh();
          for (const id of state.expanded) {
            if (!before.has(id)) {
              const job = jobs.find(j => j.id === id);
              if (job) options.onExpand?.(job, draw);
            }
          }
        }
        draw();
      });
    }
    process.once("SIGINT", quit);
    process.once("SIGTERM", quit);
    out.on("resize", draw);
    draw();
    void refresh();
    timer = setInterval(() => void refresh(), options.seconds * 1000);
  });
}

// ── Details ──────────────────────────────────────────────────────────────────

export interface DetailInputs {
  now: Date;
  /** The job's events, newest first (Store.historyEvents), already described in words. */
  events: { at: string; text: string; runner: string | null }[];
  /** Pending follow-ups, in words (inspect.ts followUpLines). */
  followUps: string[];
  /** The issue's description: lines, "loading", or an error message. */
  issue: string[] | "loading" | { error: string };
  /** The job's full last error, if any. */
  lastError: string | null;
  attempts: number;
  color?: boolean;
}

/** The lines shown under an expanded job. Links are OSC 8 hyperlinks, so they open on the device you're looking at. */
export function jobDetails(job: QueueJob, d: DetailInputs): string[] {
  const color = d.color ?? true;
  const label = (s: string) => color ? `\x1b[2m${s}\x1b[22m` : s;
  const link = (url: string) => color ? `\x1b]8;;${url}\x1b\\\x1b[4m${url}\x1b[24m\x1b]8;;\x1b\\` : url;
  const lines: string[] = [];
  const facts = [
    job.state.replace("_", " "),
    `from ${job.origin ?? "?"}`,
    job.runner ? `on ${job.runner}` : "on this Mac",
    `opened ${ago(job.openedAt, d.now)}`,
    `updated ${ago(job.updatedAt, d.now)}`,
    ...(d.attempts ? [`${d.attempts} attempt${d.attempts === 1 ? "" : "s"}`] : []),
    ...(job.kind !== "issue" ? [job.kind] : []),
  ];
  lines.push(facts.join(" · "));
  if (job.severity) {
    const why = job.severityBy === "claude" ? `rated by Claude${job.severityWhy ? `: ${job.severityWhy}` : ""}` : "from the issue";
    lines.push(`${label("severity")} ${job.severity} ${label(`(${why})`)}`);
  } else lines.push(label("severity not rated yet"));
  lines.push(`${label("issue ")} ${link(job.issueUrl)}`);
  if (job.prUrl) lines.push(`${label("PR    ")} ${link(job.prUrl)}`);
  if (d.lastError) {
    const errorLines = d.lastError.split("\n").map(l => l.trim()).filter(Boolean).slice(0, 4);
    errorLines.forEach((l, i) => lines.push(`${label(i ? "      " : "error ")} ${l}`));
  }
  for (const f of d.followUps) lines.push(`${label("next  ")} ${f}`);
  if (d.issue === "loading") lines.push(label("reading the issue…"));
  else if (Array.isArray(d.issue)) {
    if (d.issue.length) lines.push(label("about"));
    for (const l of d.issue) lines.push(`  ${l}`);
  } else lines.push(label(`couldn't read the issue: ${d.issue.error}`));
  if (d.events.length) lines.push(label("recent"));
  for (const e of d.events) lines.push(`  ${label(clockOf(e.at))} ${e.text}${e.runner ? label(` @${e.runner}`) : ""}`);
  return lines;
}

/** The first lines of an issue's description worth reading: no HTML comments, footers, images or blank lines. */
export function issueSummary(body: string | null, max = 6): string[] {
  const text = (body ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<sub>[\s\S]*?<\/sub>/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/<img[^>]*>/g, "");
  const lines = text.split("\n").map(l => l.replace(/^#+\s*/, "").replace(/\s+$/, ""))
    .filter(l => l.trim() && !/^-{3,}$/.test(l.trim()));
  return lines.slice(0, max).map(l => l.slice(0, 300)).concat(lines.length > max ? ["…"] : []);
}

function ago(iso: string, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 60_000));
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

function clockOf(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
}
