import type { EventData } from "./events.js";
import type { RequestView } from "./owner.js";
import { changedJobs, changeText, dropSeen, markSeen, newestFirst, SEEN_KEEP_MS, trackChanges, type QueueChange } from "./queueChanges.js";
import { hyperlink, inline, markdownLines, sanitize, shortUrl } from "./queueMarkdown.js";
import { cut, NARROW, programStatus, queueLines, visibleWidth, type QueueJob, type QueueLine, type QueueSnapshot } from "./queue.js";
import { stripHtmlComments } from "./htmlComments.js";

/**
 * `runner queue --watch`: the queue as an interactive full-screen view. ↑/↓ (j/k) move a selection, Enter, Space or a
 * click/tap opens or closes a job's details under its row, and the view scrolls to keep the selection in sight. The
 * lines of a job's timeline are selectable too, and open the same way: everything kept about that event (exact time,
 * gaps, runner, its typed data, its whole text) unfolds under its line, in the queue, and folds away again. ↑/↓ read
 * through an open event taller than the screen before moving on. It re-reads the queue every few seconds; keys redraw
 * at once from the last read. What changed between reads (queueChanges.ts) is listed on top and its rows marked ✦ until
 * you've looked and moved on. An open job lists its Claude Code conversations (claudeTab.ts: yours, isobot's builder, a
 * new one); ⏎ or a click on one opens it in a new Rex tab, `o` opens the first and `n` a new one from anywhere in the job.
 * The pieces below are pure so they can be tested; runQueueTui wires them to the terminal.
 */

export interface TuiState {
  /** The selected item: a job's id, or an event's item key (eventKey), or null before the first draw. */
  selected: string | null;
  /** The open items: jobs' ids and events' item keys (an event shows while its job is open too). */
  expanded: Set<string>;
  /** First body line shown (the header stays put). */
  scroll: number;
}

export function initialState(): TuiState {
  return { selected: null, expanded: new Set(), scroll: 0 };
}

/**
 * A detail line under an expanded job; one with a ref is selectable and opens in place: an event's everything, or for
 * MORE_EVENTS the job's whole timeline.
 */
/** A line under an open job: `ref` makes it selectable (a timeline line); `lines` is how many lines it may wrap to (3). */
export type Detail = string | { text: string; ref?: string; lines?: number };

/** An event's item key: its job and its ref (eventRef), so selections survive refreshes. */
export function eventKey(jobId: string, ref: string): string {
  return `${jobId}\n${ref}`;
}

/** Refs of a job's conversation lines: CLAUDE_REF + the conversation's key (claudeTab.ts Conversation). They run, not open. */
export const CLAUDE_REF = "@claude:";

/** The ref of the "… N earlier" line: opening it shows the job's whole timeline instead of its recent events. */
export const MORE_EVENTS = "@more";

function jobOf(key: string): string {
  return key.split("\n")[0];
}

function refOf(key: string): string | null {
  return key.includes("\n") ? key.slice(key.indexOf("\n") + 1) : null;
}

/** A clickable span of a screen row (to = Infinity: the rest of the row). Keys are item keys. */
export interface Hit { row: number; from: number; to: number; key: string }

export interface Screen {
  /** Exactly `height` lines, each cut to the width. */
  lines: string[];
  /** What a click at a row and column hits. */
  hits: Hit[];
  /** The selectable items in order: jobs and the events of expanded jobs. */
  items: string[];
  /** Lines of the selected open event above and below the screen, when it's taller than the screen. */
  hidden: { above: number; below: number };
  /** The state after the draw: the selection fixed up and scrolled into view. */
  state: TuiState;
}

/** What an open event shows under its line. */
export interface InspectView {
  /** Where the event sits, e.g. "app#5 · event 3 of 18". */
  title: string;
  lines: string[];
  newer: string | null;
  older: string | null;
}

export interface RenderOptions {
  width: number;
  height: number;
  color?: boolean;
  /** A job's detail lines, shown under it while it's expanded; `all`: its whole timeline (MORE_EVENTS is open). */
  details: (job: QueueJob, all: boolean) => Detail[];
  /** Everything about one of the job's events (by ref), already wrapped to `width`; null when it's gone. */
  inspect?: (job: QueueJob, ref: string, width: number) => InspectView | null;
  footer?: string;
  /** The footer used below NARROW columns, where the long one would be cut. */
  shortFooter?: string;
  /** File requests waiting on the owner (owner.ts), pinned above the jobs with Approve / Deny buttons. */
  requests?: RequestBlock;
  /** What changed since the owner last looked (queueChanges.ts), listed above the jobs; each row opens its job. */
  changes?: QueueChange[];
  /** A line on what just happened (e.g. a Claude Code tab opened), shown in place of the footer. */
  status?: string;
}

/** The requests block: what's open, and what's happening to each (sharing…, or why it failed). */
export interface RequestBlock {
  views: RequestView[];
  status: Map<string, string>;
  /** Recent outcomes (shared, refused), shown for a while after the request is gone. */
  recent: string[];
}

/** A request's item key, and its buttons' keys. */
export const requestKey = (id: string) => `req:${id}`;
const APPROVE_LABEL = "[ Approve ]";
const DENY_LABEL = "[ Deny ]";
const BUTTON_INDENT = 6;

/** The block's lines: a title, then per request its row (selectable), the reason, what it would share, and its buttons. */
export function requestLines(block: RequestBlock, now: number, color: boolean): BodyLine[] {
  if (!block.views.length && !block.recent.length) return [];
  const bold = (t: string) => color ? `\x1b[1m${t}\x1b[22m` : t;
  const warn = (t: string) => color ? `\x1b[33m${t}\x1b[39m` : t;
  const faint = (t: string) => color ? `\x1b[2m${t}\x1b[22m` : t;
  const lines: BodyLine[] = [];
  const count = block.views.length;
  lines.push({ kind: "title", text: bold(count ? `🔐 Waiting on you · ${count} file request${count === 1 ? "" : "s"}` : "🔐 File requests") });
  for (const view of block.views) {
    const { grant, preview } = view;
    const key = requestKey(grant.id);
    const repo = grant.repo.split("/")[1] ?? grant.repo;
    lines.push({ kind: "row", key, text: `  ${bold(repo)} wants ${bold(grant.path)}` });
    lines.push({ kind: "note", key, text: `      “${grant.reason.replace(/\s+/g, " ").slice(0, 300)}”` });
    const what = "error" in preview ? warn(`can't be shared: ${preview.error}`)
      : `${preview.files.length} file(s), ${preview.bytes >= 1048576 ? `${(preview.bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(preview.bytes / 1024))} KB`}, read-only, this job only`;
    const visibility = view.visibility === "private" ? "" : warn(` · ${view.visibility === "public" ? "public repo" : "maybe public"}: what it copies into the change is public`);
    lines.push({ kind: "note", key, text: `      ${what}${visibility}` });
    for (const reason of view.sensitive) lines.push({ kind: "note", key, text: `      ${warn(`⚠️ sensitive: ${reason}`)}` });
    if (grant.state === "expired") lines.push({ kind: "note", key, text: `      ${faint(`asked ${ago(new Date(grant.created).toISOString(), new Date(now))}; the build moved on, so approving revises the job with it`)}` });
    const status = block.status.get(grant.id);
    if (status) {
      lines.push({ kind: "note", key, text: `${" ".repeat(BUTTON_INDENT)}${status}` });
    } else {
      const approve = "error" in preview ? null : APPROVE_LABEL;
      const deny = DENY_LABEL;
      const buttons: Button[] = [];
      let text = " ".repeat(BUTTON_INDENT);
      if (approve) {
        buttons.push({ from: text.length, to: text.length + approve.length, key: `${key}:approve` });
        text += `${approve}  `;
      }
      buttons.push({ from: text.length, to: text.length + deny.length, key: `${key}:deny` });
      text += deny;
      const shown = color
        ? text.replace(APPROVE_LABEL, `\x1b[1;30;42m${APPROVE_LABEL}\x1b[0m`).replace(DENY_LABEL, `\x1b[1;37;41m${DENY_LABEL}\x1b[0m`)
        : text;
      lines.push({ kind: "note", key, buttons, text: `${shown}${faint("   a / d")}` });
    }
    lines.push({ kind: "blank", text: "" });
  }
  for (const line of block.recent) lines.push({ kind: "note", text: `  ${faint(line)}` });
  if (block.recent.length) lines.push({ kind: "blank", text: "" });
  return lines;
}

interface Button { from: number; to: number; key: string }

/** The most changes listed; the rest are counted. */
const CHANGES_SHOWN = 6;

/**
 * The "what changed" block: a title, then the newest changes, one line each. A job's line carries its id, so a tap on
 * it opens the job and scrolls to it.
 */
export function changeLines(changes: QueueChange[], now: Date, color: boolean): BodyLine[] {
  if (!changes.length) return [];
  const bright = (t: string) => color ? `\x1b[1;93m${t}\x1b[22;39m` : t;
  const faint = (t: string) => color ? `\x1b[2m${t}\x1b[22m` : t;
  const lines: BodyLine[] = [{ kind: "blank", text: "" }];
  lines.push({ kind: "title", text: `${bright(`✦ What changed (${changes.length})`)}${faint("  since you last looked · c clears")}` });
  const list = newestFirst(changes);
  for (const change of list.slice(0, CHANGES_SHOWN)) {
    const when = faint(` · ${ago(change.at, now)}${change.title ? ` · ${change.title}` : ""}`);
    const text = `  ${bright("✦")} ${changeText(change)}${when}`;
    lines.push({ kind: "note", text, ...(change.ref ? { key: change.key } : {}) });
  }
  if (list.length > CHANGES_SHOWN) lines.push({ kind: "note", text: faint(`    and ${list.length - CHANGES_SHOWN} more`) });
  return lines;
}

/** How far a job's details, and an open event's lines under its timeline line, sit in from the edge. */
function indents(width: number): { details: number; event: number } {
  return width < NARROW ? { details: 4, event: 6 } : { details: 8, event: 12 };
}

/** A dark grey background (256-colour 236) for the selected row: a quiet bar, not the glare of reverse video. */
const SELECT_BG = "\x1b[48;5;236m";
const NO_BG = "\x1b[49m";

export function jobsInOrder(snap: QueueSnapshot): QueueJob[] {
  return [...snap.building, ...snap.queued, ...snap.failed, ...snap.waiting, ...(snap.needsYou?.jobs ?? []), ...(snap.prs?.jobs ?? [])];
}

/**
 * `inner`: a line of an open event, under the event's own line (not highlighted with it). `key`: a request's item key
 * (requestLines); `buttons`: clickable spans of the line.
 */
interface BodyLine extends Omit<QueueLine, "jobId"> { jobId?: string; ref?: string; inner?: boolean; key?: string; buttons?: Button[] }

export function render(snap: QueueSnapshot, state: TuiState, options: RenderOptions): Screen {
  const width = Math.max(40, options.width);
  const height = Math.max(6, options.height);
  const color = options.color ?? true;
  const all = queueLines(snap, { width, color, expanded: state.expanded, changed: changedJobs(options.changes ?? []) });
  const indent = indents(width);
  const header = all[0];
  const jobs = jobsInOrder(snap);
  const byId = new Map(jobs.map(job => [job.id, job]));
  const expanded = new Set([...state.expanded].filter(key => byId.has(jobOf(key)) || key.startsWith("more:")));

  // The body: the queue's lines, with each expanded job's details after its row (and note), and each open event's
  // everything after its timeline line.
  const body: BodyLine[] = [
    ...(options.requests ? requestLines(options.requests, Date.now(), color) : []),
    ...changeLines(options.changes ?? [], new Date(snap.at), color),
  ];
  const rest = all.slice(1);
  rest.forEach((line, i) => {
    body.push(line);
    const next = rest[i + 1];
    const lastOfJob = line.jobId && (!next || next.jobId !== line.jobId);
    if (lastOfJob && expanded.has(line.jobId!)) {
      const job = byId.get(line.jobId!)!;
      for (const detail of options.details(job, expanded.has(eventKey(job.id, MORE_EVENTS)))) {
        const text = typeof detail === "string" ? detail : detail.text;
        const ref = typeof detail === "string" ? undefined : detail.ref;
        const most = typeof detail === "string" ? undefined : detail.lines;
        // cut keeps a column for its ellipsis, so wrap one short of the edge.
        for (const piece of wrap(text, width - indent.details - 1, most)) body.push({ kind: "note", jobId: line.jobId, ref, text: cut(`${" ".repeat(indent.details)}${piece}`, width) });
        if (!ref || ref === MORE_EVENTS || !expanded.has(eventKey(job.id, ref)) || !options.inspect) continue;
        const view = options.inspect(job, ref, width - indent.event - 1);
        const inner = view ? view.lines : ["(this event is gone)"];
        for (const piece of inner) body.push({ kind: "note", jobId: line.jobId, ref, inner: true, text: cut(`${" ".repeat(indent.event)}${piece}`, width) });
        body.push({ kind: "note", jobId: line.jobId, ref, inner: true, text: "" });
      }
      body.push({ kind: "blank", jobId: line.jobId, text: "" });
    }
  });
  const keyOf = (line: BodyLine): string | null =>
    line.key ? line.key
    : line.kind === "row" ? line.jobId ?? null : line.kind === "note" && line.jobId ? (line.ref ? eventKey(line.jobId, line.ref) : line.jobId) : null;
  const items: string[] = [];
  for (const line of body) {
    const key = keyOf(line);
    if (key && (line.kind === "row" || line.ref) && items.at(-1) !== key) items.push(key);
  }

  // Keep the selection on the same item across refreshes; an event that's gone falls back to its job, a job that's
  // gone to the first.
  let selected = state.selected && items.includes(state.selected) ? state.selected
    : state.selected && byId.has(jobOf(state.selected)) ? jobOf(state.selected) : items[0] ?? null;

  // Scroll so the selected item, and as much of a job's details (or an event's everything) as fit, are on screen.
  const room = height - 3; // header, then the body, a blank line and the footer
  let scroll = state.scroll;
  const isEvent = Boolean(selected && refOf(selected));
  const rowAt = body.findIndex(line => keyOf(line) === selected && (isEvent || line.kind === "row"));
  let lastAt = rowAt;
  // An open event taller than the screen is read by scrolling through it, so it only has to be partly in view.
  let tall = false;
  if (rowAt !== -1) {
    if (isEvent) while (lastAt + 1 < body.length && keyOf(body[lastAt + 1]) === selected) lastAt++;
    else while (lastAt + 1 < body.length && body[lastAt + 1].jobId === selected) lastAt++;
    tall = isEvent && lastAt - rowAt + 1 > room;
    // Scrolling up to a row brings its section title and severity divider with it.
    let top = rowAt;
    while (!isEvent && top > 0 && (body[top - 1].kind === "group" || body[top - 1].kind === "title")) top--;
    if (tall) {
      // Until you've scrolled into it, it starts at the top; once its line is above the screen, the view stays put.
      if (lastAt < scroll || rowAt >= scroll) scroll = rowAt;
    } else {
      if (rowAt < scroll) scroll = Math.max(0, top);
      if (lastAt >= scroll + room) scroll = Math.min(rowAt, lastAt - room + 1);
    }
  }
  scroll = Math.max(0, Math.min(scroll, Math.max(0, body.length - room)));
  const hidden = tall ? { above: Math.max(0, scroll - rowAt), below: Math.max(0, lastAt - (scroll + room - 1)) } : { above: 0, below: 0 };

  const shown = body.slice(scroll, scroll + room);
  const lines: string[] = [cut(header.text, width)];
  const hits: Hit[] = [];
  for (const line of shown) {
    let text = cut(line.text, width);
    const key = keyOf(line);
    if (key && key === selected && (line.kind === "row" || line.ref) && !line.inner) text = highlight(text, width);
    for (const b of line.buttons ?? []) hits.push({ row: lines.length, from: b.from, to: b.to, key: b.key });
    if (key) hits.push({ row: lines.length, from: 0, to: Infinity, key });
    lines.push(text);
  }
  while (lines.length < height - 2) lines.push("");
  const more = body.length > room ? `  ${scroll + 1}–${Math.min(body.length, scroll + room)} of ${body.length} lines` : "";
  lines.push("");
  const footer = width < NARROW ? options.shortFooter ?? options.footer : options.footer;
  lines.push(options.status ? cut(options.status, width) : cut(dim(`${footer ?? ""}${more}`, color), width));
  return { lines, hits, items, hidden, state: { ...state, selected, expanded, scroll } };
}

/**
 * Word-wraps a plain detail line to `width`, continuing under its text (past a leading label or list marker). Lines
 * with escape sequences (links, styles) are left whole and cut by the caller; at most `max` lines per detail.
 */
export function wrap(text: string, width: number, max = 3): string[] {
  if (text.includes("\x1b")) return wrapStyled(text, width, max);
  if (text.length <= width || width < 20) return [text];
  const indent = " ".repeat(Math.min(12, /^\s*(?:[-*•☐☑]\s+|\d+\.\s+)?/.exec(text)![0].length));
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

/**
 * wrap for a line with styles and links: it breaks at spaces, never inside a link, and a style that runs across a break
 * is closed at the end of the line and opened again on the next. Continuation lines go under the text past the leading
 * spaces. A word too long for a line (a link) gets a line of its own, for the caller to cut.
 */
function wrapStyled(text: string, width: number, max: number): string[] {
  if (visibleWidth(text) <= width || width < 20) return [text];
  const indent = " ".repeat(Math.min(12, /^ */.exec(text)![0].length + 2));
  // Where a line may break: the string index of each space outside a link, its visible column and the styles open there.
  const breaks: { at: number; column: number; styles: string }[] = [];
  const escape = /^(?:\x1b\[[0-9;]*[A-Za-z]|\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\))/;
  let inLink = false;
  let styles: string[] = [];
  let column = 0;
  for (let i = 0; i < text.length;) {
    const m = escape.exec(text.slice(i));
    if (m) {
      const seq = m[0];
      if (seq.startsWith("\x1b]8;")) inLink = !/^\x1b\]8;[^;]*;(?:\x07|\x1b\\)$/.test(seq);
      else if (seq.endsWith("m")) styles = sgr(styles, seq);
      i += seq.length;
      continue;
    }
    if (text[i] === " " && !inLink && column > indent.length) breaks.push({ at: i, column, styles: styles.join("") });
    column++;
    i++;
  }
  const out: string[] = [];
  let from = 0;
  let startColumn = 0;
  let reopen = "";
  const piece = (to?: number) => `${out.length ? indent + reopen : ""}${text.slice(from, to)}`;
  while (out.length < max - 1) {
    const room = out.length ? width - indent.length : width;
    if (visibleWidth(text.slice(from)) <= room) break;
    const after = breaks.filter(b => b.at > from);
    const fits = after.filter(b => b.column - startColumn <= room);
    const b = fits.at(-1) ?? after[0];
    if (!b) break;
    out.push(`${piece(b.at)}${b.styles ? "\x1b[0m" : ""}`);
    from = b.at + 1;
    startColumn = b.column + 1;
    reopen = b.styles;
  }
  out.push(piece());
  return out;
}

/** The SGR styles still open after `seq`: a reset closes what it names (22 bold/dim, 39 colour…), 0 closes all. */
function sgr(open: string[], seq: string): string[] {
  const code = seq.slice(2, -1);
  const n = Number(code.split(";")[0] || 0);
  if (n === 0) return [];
  const closes: Record<number, (c: number) => boolean> = {
    22: c => c === 1 || c === 2, 23: c => c === 3, 24: c => c === 4, 27: c => c === 7,
    39: c => (c >= 30 && c <= 38) || (c >= 90 && c <= 97), 49: c => (c >= 40 && c <= 48) || (c >= 100 && c <= 107),
  };
  const close = closes[n];
  if (close) return open.filter(s => !close(Number(s.slice(2, -1).split(";")[0])));
  return [...open, seq];
}

/** The whole row on a dark grey background, out to the edge, so it reads as a selection bar. */
function highlight(text: string, width: number): string {
  const pad = Math.max(0, width - visibleWidth(text));
  // Styles inside the row end with their own resets, never a full reset, so the background carries through.
  return `${SELECT_BG}${text.replaceAll("\x1b[0m", `\x1b[0m${SELECT_BG}`)}${" ".repeat(pad)}${NO_BG}`;
}

function dim(text: string, on: boolean): string {
  return on && text ? `\x1b[2m${text}\x1b[22m` : text;
}

// ── Input ────────────────────────────────────────────────────────────────────

export type Input =
  | { type: "key"; key: "up" | "down" | "left" | "right" | "pageup" | "pagedown" | "home" | "end" | "toggle" | "collapse" | "back" | "quit" | "refresh" | "approve" | "deny" | "clear" | "claude" | "claudeNew" | "other" }
  | { type: "click"; row: number; column: number }
  /** The terminal's focus reports (mode 1004): the owner came to the tab or left it. */
  | { type: "focus"; in: boolean }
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
      const column = Number(mouse[2]) - 1;
      const row = Number(mouse[3]) - 1;
      if (mouse[4] === "M" && (button & 64) === 64) out.push({ type: "wheel", delta: (button & 1) ? 1 : -1 });
      else if (mouse[4] === "M" && (button & 3) === 0 && (button & 32) === 0) out.push({ type: "click", row, column });
      i += mouse[0].length;
      continue;
    }
    const csi = /^\x1b(\[|O)([\d;]*)([A-Za-z~])/.exec(rest);
    if (csi) {
      const [, , params, final] = csi;
      if (final === "A") key("up");
      else if (final === "B") key("down");
      else if (final === "C") key("right");
      else if (final === "D") key("left");
      else if ((final === "I" || final === "O") && !params && rest[1] === "[") out.push({ type: "focus", in: final === "I" });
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
    else if (c === "h" || c === "[") key("left");
    else if (c === "l" || c === "]") key("right");
    else if (c === "g") key("home");
    else if (c === "G") key("end");
    else if (c === "\r" || c === "\n" || c === " ") key("toggle");
    else if (c === "\x7f" || c === "\b") key("back");
    else if (c === "q" || c === "\x03") key("quit");
    else if (c === "r") key("refresh");
    else if (c === "a") key("approve");
    else if (c === "d") key("deny");
    else if (c === "c") key("clear");
    else if (c === "o") key("claude");
    else if (c === "n") key("claudeNew");
    else key("other");
    i++;
  }
  return out;
}

/**
 * `clear`: drop the "what changed" list. `request`: Approve or Deny was pressed on a file request (requestLines).
 * `claude`: open a job's conversation in Claude Code: a conversation's key, or "best" (bestConversation); `focus` is
 * the event that was selected, to put first.
 */
export type Effect = "quit" | "refresh" | "clear" | { request: string; action: "approve" | "deny" }
  | { claude: string; conversation: string; focus: string | null } | null;

/** The last screen's map, which apply reads for clicks, movement and reading through a tall open event. */
export interface Layout {
  items: string[];
  hits: Hit[];
  /** Lines of the selected open event out of view above and below (Screen.hidden). */
  hidden?: Screen["hidden"];
  /** Items (or lines, inside a tall event) a page key moves. */
  page: number;
}

export function layoutOf(screen: Screen, page: number): Layout {
  return { items: screen.items, hits: screen.hits, hidden: screen.hidden, page };
}

/** What a key, click or wheel turn does to the state. */
export function apply(state: TuiState, input: Input, layout: Layout): { state: TuiState; effect: Effect } {
  if (input.type === "key" && input.key === "quit") return { state, effect: "quit" };
  if (input.type === "key" && input.key === "refresh") return { state, effect: "refresh" };
  if (input.type === "key" && input.key === "clear") return { state, effect: "clear" };
  if (input.type === "focus") return { state, effect: null };
  const hit = input.type === "click"
    ? layout.hits.find(h => h.row === input.row && input.column >= h.from && input.column < h.to)?.key ?? null
    : null;


  const items = layout.items;
  const at = state.selected ? items.indexOf(state.selected) : -1;
  const move = (to: number): TuiState => items.length ? { ...state, selected: items[Math.max(0, Math.min(items.length - 1, to))] } : state;
  // Inside a tall open event, ↑/↓ (and the wheel) scroll through it before moving to the next item.
  const above = layout.hidden?.above ?? 0;
  const below = layout.hidden?.below ?? 0;
  const step = (delta: number, lines: number): TuiState =>
    delta > 0 && below > 0 ? { ...state, scroll: state.scroll + Math.min(below, lines) }
      : delta < 0 && above > 0 ? { ...state, scroll: Math.max(0, state.scroll - Math.min(above, lines)) }
        : move(at + delta);
  // A job opens or closes its details; an event its everything, under its line.
  const open = (key: string | null): TuiState => {
    if (!key) return state;
    const expanded = new Set(state.expanded);
    if (expanded.has(key)) expanded.delete(key);
    else expanded.add(key);
    return { ...state, selected: key, expanded };
  };
  // ← closes the selected event if it's open, else its job; → opens the selected item.
  const setOpen = (on: boolean): TuiState => {
    if (!state.selected) return state;
    const expanded = new Set(state.expanded);
    if (on) { expanded.add(state.selected); return { ...state, expanded }; }
    if (refOf(state.selected) && expanded.has(state.selected)) { expanded.delete(state.selected); return { ...state, expanded }; }
    const id = jobOf(state.selected);
    expanded.delete(id);
    return { ...state, selected: id, expanded };
  };
  const button = hit && /^req:(.+):(approve|deny)$/.exec(hit);
  if (button) return { state: { ...state, selected: requestKey(button[1]) }, effect: { request: button[1], action: button[2] as "approve" | "deny" } };
  if (input.type === "key" && (input.key === "approve" || input.key === "deny")) {
    const id = state.selected?.startsWith("req:") ? state.selected.slice(4) : null;
    return { state, effect: id ? { request: id, action: input.key } : null };
  }
  if (input.type === "click" && hit?.startsWith("req:")) return { state: { ...state, selected: hit }, effect: null };
  // A conversation line runs: it opens a tab rather than unfolding.
  const conversation = (key: string | null) => key && refOf(key)?.startsWith(CLAUDE_REF) ? refOf(key)!.slice(CLAUDE_REF.length) : null;
  if (input.type === "click" && conversation(hit)) return { state: { ...state, selected: hit }, effect: { claude: jobOf(hit!), conversation: conversation(hit)!, focus: null } };
  if (input.type === "key" && input.key === "toggle" && conversation(state.selected)) {
    return { state, effect: { claude: jobOf(state.selected!), conversation: conversation(state.selected)!, focus: null } };
  }
  if (input.type === "key" && (input.key === "claude" || input.key === "claudeNew")) {
    if (!state.selected || /^(?:req|more):/.test(state.selected)) return { state, effect: null };
    const ref = refOf(state.selected);
    const focus = ref && !ref.startsWith("@") ? ref : null;
    const which = input.key === "claudeNew" ? "new" : conversation(state.selected) ?? "best";
    return { state, effect: { claude: jobOf(state.selected), conversation: which, focus } };
  }
  if (input.type === "click") return { state: open(hit), effect: null };
  if (input.type === "wheel") return { state: step(input.delta, 3), effect: null };
  switch (input.key) {
    case "up": return { state: step(-1, Math.max(1, layout.page - 2)), effect: null };
    case "down": return { state: step(1, Math.max(1, layout.page - 2)), effect: null };
    case "pageup": return { state: move(at - layout.page), effect: null };
    case "pagedown": return { state: move(at + layout.page), effect: null };
    case "home": return { state: move(0), effect: null };
    case "end": return { state: move(items.length - 1), effect: null };
    case "toggle": return { state: open(state.selected), effect: null };
    case "left": case "back": return { state: setOpen(false), effect: null };
    case "right": return { state: setOpen(true), effect: null };
    case "collapse": return { state: { ...state, selected: state.selected && jobOf(state.selected), expanded: new Set() }, effect: null };
    default: return { state, effect: null };
  }
}

// ── The terminal ─────────────────────────────────────────────────────────────

export interface TuiOptions {
  snapshot: () => Promise<QueueSnapshot>;
  details: (job: QueueJob, all: boolean) => Detail[];
  /** Everything about one of a job's events, shown under its line when it's open; without it, they don't open. */
  inspect?: (job: QueueJob, ref: string, width: number) => InspectView | null;
  /** Called when a job is expanded, e.g. to fetch its issue; `redraw` shows what it found. */
  onExpand?: (job: QueueJob, redraw: () => void) => void;
  /** Opens a job's conversation in Claude Code (Effect `claude`); resolves to a line for the status, rejects with why not. */
  onClaude?: (job: QueueJob, conversation: string, focus: string | null) => Promise<string>;
  seconds: number;
  /** File requests (owner.ts): read with each refresh, answered from the buttons. Without it, none show. */
  requests?: {
    read(): Promise<RequestView[]>;
    approve(id: string): Promise<string>;
    deny(id: string): Promise<void>;
  };
}

/**
 * What the tab tells Rex: waiting on the owner while a file request is open, otherwise the queue's own status; with the
 * newest change the owner hasn't seen yet, so the tab's line says what moved, not only how things stand.
 */
export function tabStatus(snap: QueueSnapshot, open: number, changes: QueueChange[] = []): string {
  const unseen = newestFirst(changes).filter(c => !c.seen);
  if (!open && unseen.length) {
    const status = programStatus(snap);
    const state = /state=(\w+)/.exec(status)![1];
    const msg = `✦ ${changeText(unseen[0]).replace(/\s+/g, " ")}${unseen.length > 1 ? ` (+${unseen.length - 1} more)` : ""}`;
    return `\x1b]7501;state=${state}:app=isobot:msg=${Buffer.from(msg, "utf8").toString("base64")}\x1b\\`;
  }
  if (!open) return programStatus(snap);
  const msg = `${open} file request${open === 1 ? "" : "s"} waiting for you`;
  return `\x1b]7501;state=blocked:kind=permission:app=isobot:msg=${Buffer.from(msg, "utf8").toString("base64")}\x1b\\`;
}

export async function runQueueTui(options: TuiOptions): Promise<void> {
  const out = process.stdout;
  const input = process.stdin;
  let state = initialState();
  let snap: QueueSnapshot | null = null;
  let error: string | null = null;
  let layout: Layout = { items: [], hits: [], page: 1 };
  let reading = false;
  const block: RequestBlock = { views: [], status: new Map(), recent: [] };
  // What changed since the owner last looked. `focused` follows the terminal's focus reports; it stays null in a
  // terminal that sends none, and then a key or tap is what says they looked.
  let changes: QueueChange[] = [];
  let focused: boolean | null = null;
  const footer = `${options.requests ? "a/d or click: approve/deny a file request · " : ""}${options.onClaude ? "o: open in Claude Code · n: new Claude chat · " : ""}c: clear changes · ↑↓ select · ⏎ or click: open/close a job or a timeline line · ←→ close/open · esc: close all · q quits · every ${options.seconds}s · palette: "isobot: Manage a Job…"`;
  const shortFooter = `${options.requests ? "tap: open/close, approve/deny" : "tap: open/close"}${options.onClaude ? " · o Claude" : ""} · c clears ✦ · q quits`;
  // A line on the last Claude Code open, shown in place of the footer for a while.
  let status: string | undefined;
  let statusTimer: NodeJS.Timeout | undefined;
  const say = (line: string) => {
    status = line;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => { status = undefined; draw(); }, 12_000);
    draw();
  };
  const openClaude = (jobId: string, conversation: string, focus: string | null) => {
    const job = snap && jobsInOrder(snap).find(j => j.id === jobId);
    if (!job || !options.onClaude) return;
    say(`opening ${job.id.replace(/^[^/]+\//, "")} in Claude Code…`);
    options.onClaude(job, conversation, focus).then(say, e => say(`couldn't open it: ${(e as Error).message.split("\n")[0]}`));
  };

  const draw = () => {
    const width = out.columns ?? 120;
    const height = out.rows ?? 40;
    if (!snap) {
      out.write(`\x1b[H\x1b[2J${error ? `couldn't read the queue: ${error}` : "reading the queue…"}`);
      return;
    }
    const screen = render(snap, state, { width, height, color: true, details: options.details, inspect: options.inspect, footer, shortFooter, requests: options.requests ? block : undefined, changes, status });
    state = screen.state;
    layout = layoutOf(screen, Math.max(1, height - 3));
    // Overwrite in place (no clear), so a redraw doesn't flicker.
    out.write(`\x1b[H${screen.lines.map(line => `${line}\x1b[K`).join("\r\n")}\x1b[J${tabStatus(snap, block.views.length, changes)}`);
  };
  const refresh = async () => {
    if (reading) return;
    reading = true;
    try {
      const next = await options.snapshot();
      const now = new Date();
      changes = trackChanges(snap, next, changes);
      // Watching while it changed counts as seeing it; without focus reports, seen ones go after a while.
      if (focused) changes = markSeen(changes, now);
      if (focused === null) changes = dropSeen(changes, now, SEEN_KEEP_MS);
      snap = next;
      error = null;
      if (options.requests) {
        try {
          block.views = await options.requests.read();
        } catch (e) {
          block.recent = [`couldn't read file requests: ${(e as Error).message}`];
        }
      }
    } catch (e) {
      error = (e as Error).message;
    } finally {
      reading = false;
    }
    draw();
  };

  /** Approve or Deny: runs in the background, the block shows progress and the outcome. */
  const answer = (id: string, action: "approve" | "deny") => {
    const view = block.views.find(v => v.grant.id === id);
    if (!view || !options.requests || block.status.has(id)) return;
    const what = `${view.grant.repo.split("/")[1] ?? view.grant.repo}: ${view.grant.path}`;
    block.status.set(id, action === "approve" ? "sharing…" : "refusing…");
    draw();
    const done = (line: string) => {
      block.status.delete(id);
      block.views = block.views.filter(v => v.grant.id !== id);
      block.recent = [line, ...block.recent].slice(0, 3);
      setTimeout(() => { block.recent = block.recent.filter(l => l !== line); draw(); }, 5 * 60_000);
      draw();
    };
    (action === "approve" ? options.requests.approve(id).then(result => done(`✓ ${what}: ${result}`))
      : options.requests.deny(id).then(() => done(`✗ ${what}: refused`)))
      .catch(e => { block.status.set(id, `failed: ${(e as Error).message} (r to refresh)`); setTimeout(() => { block.status.delete(id); draw(); }, 30_000); draw(); });
  };

  // Alternate screen, hidden cursor, mouse clicks and wheel (SGR reports), focus reports.
  out.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h\x1b[?1004h");
  let timer: NodeJS.Timeout | undefined;
  await new Promise<void>(resolve => {
    const quit = () => {
      clearInterval(timer);
      out.write("\x1b]7501;state=clear\x1b\\\x1b[?1004l\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l");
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
        for (const event of parseInput(chunk.toString())) {
          // Coming to the tab, a key or a tap: the owner has seen the changes. Leaving it: the seen ones go.
          if (event.type === "focus") focused = event.in;
          if (event.type === "focus" && !event.in) changes = dropSeen(changes, new Date());
          else changes = markSeen(changes, new Date());
          const before = state.expanded;
          const result = apply(state, event, layout);
          state = result.state;
          if (result.effect === "quit") return quit();
          if (result.effect === "refresh") void refresh();
          if (result.effect === "clear") changes = [];
          if (result.effect && typeof result.effect === "object" && "claude" in result.effect) openClaude(result.effect.claude, result.effect.conversation, result.effect.focus);
          else if (result.effect && typeof result.effect === "object") answer(result.effect.request, result.effect.action);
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
  events: { at: string; text: string; runner: string | null; ref?: string }[];
  /** How many events the job has in all; more than `events` gets a "… N earlier" line that opens the rest. */
  totalEvents?: number;
  /** `events` is the whole timeline because the "… N earlier" line is open: it then offers to show fewer. */
  showingAll?: boolean;
  /** Pending follow-ups, in words (inspect.ts followUpLines). */
  followUps: string[];
  /** The issue's description: lines, "loading", or an error message. */
  issue: string[] | "loading" | { error: string };
  /** The job's full last error, if any. */
  lastError: string | null;
  attempts: number;
  /** The job's Claude Code conversations (claudeTab.ts conversations), each a line that opens it; none: no list. */
  conversations?: { key: string; text: string }[];
  color?: boolean;
}

/** The lines shown under an expanded job. Links are OSC 8 hyperlinks, so they open on the device you're looking at. */
export function jobDetails(job: QueueJob, d: DetailInputs): Detail[] {
  const color = d.color ?? true;
  const label = (s: string) => color ? `\x1b[2m${s}\x1b[22m` : s;
  const link = (url: string) => linkOf(url, color);
  const lines: Detail[] = [];
  const facts = [
    job.state.replace("_", " "),
    `from ${job.origin ?? "?"}`,
    ...(job.group ? [] : [job.runner ? `on ${job.runner}` : "on this Mac"]),
    `opened ${ago(job.openedAt, d.now)}`,
    `updated ${ago(job.updatedAt, d.now)}`,
    ...(d.attempts ? [`${d.attempts} attempt${d.attempts === 1 ? "" : "s"}`] : []),
    ...(job.kind !== "issue" ? [job.kind] : []),
  ];
  lines.push(facts.join(" · "));
  if (job.severity) {
    const why = job.severityBy === "claude" ? `rated by Claude${job.severityWhy ? `: ${job.severityWhy}` : ""}`
      : job.severityBy === "jev" ? job.severityWhy || "rated by Jev" : "from the issue";
    lines.push(`${label("severity")} ${job.severity} ${label(`(${why})`)}`);
  } else lines.push(label("severity not rated yet"));
  lines.push(`${label(job.kind === "pr" ? "PR    " : "issue ")} ${color ? hyperlink(job.issueUrl, shortUrl(job.issueUrl), true) : job.issueUrl}`);
  if (job.prUrl && job.prUrl !== job.issueUrl) lines.push(`${label("PR    ")} ${color ? hyperlink(job.prUrl, shortUrl(job.prUrl), true) : job.prUrl}`);
  if (d.lastError) {
    const errorLines = d.lastError.split("\n").map(l => l.trim()).filter(Boolean).slice(0, 4);
    errorLines.forEach((l, i) => lines.push(`${label(i ? "      " : "error ")} ${l}`));
  }
  for (const f of d.followUps) lines.push(`${label("next  ")} ${f}`);
  if (d.conversations?.length) {
    lines.push(label("claude  (⏎ or click: open in a new tab · o: the first · n: a new one)"));
    for (const c of d.conversations) lines.push({ text: `  ⌁ ${c.text}`, ref: `${CLAUDE_REF}${c.key}`, lines: 1 });
  }
  if (d.issue === "loading") lines.push(label("reading the issue…"));
  else if (Array.isArray(d.issue)) {
    if (d.issue.length) lines.push(label("about"));
    for (const l of markdownLines(d.issue, color)) lines.push({ text: `  ${l}`, lines: ISSUE_LINE_WRAP });
  } else lines.push(label(`couldn't read the issue: ${d.issue.error}`));
  if (d.events.length) lines.push(label(d.events.some(e => e.ref) ? `${d.showingAll ? "timeline" : "recent"}  (select one, ⏎ or click: open or close everything about it)` : "recent"));
  for (const e of d.events) {
    const text = `  ${label(clockOf(e.at))} ${inline(sanitize(e.text), color)}${e.runner ? label(` @${e.runner}`) : ""}`;
    lines.push(e.ref ? { text, ref: e.ref } : text);
  }
  if (d.totalEvents && d.totalEvents > d.events.length) lines.push({ text: label(`  … ${d.totalEvents - d.events.length} earlier  (⏎ or click: show them)`), ref: MORE_EVENTS });
  else if (d.showingAll) lines.push({ text: label("  … show only the recent ones"), ref: MORE_EVENTS });
  return lines;
}

/** How many lines one line of an issue's description may wrap to: a table row of advisories runs long. */
const ISSUE_LINE_WRAP = 8;

/**
 * The first lines of an issue's description worth reading, still markdown (jobDetails renders them): no HTML comments,
 * footers, images, rules or blank lines. A table's rule line doesn't count toward `max`.
 */
export function issueSummary(body: string | null, max = 14): string[] {
  const text = stripHtmlComments(body ?? "")
    .replace(/<sub>[\s\S]*?<\/sub>/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/<img[^>]*>/g, "");
  const lines = sanitize(text).split("\n").map(l => l.replace(/\s+$/, ""))
    .filter(l => l.trim() && !/^(?:-{3,}|\*{3,}|_{3,})$/.test(l.trim()));
  const out: string[] = [];
  let kept = 0;
  for (const l of lines) {
    if (kept >= max) { out.push("…"); break; }
    out.push(l.slice(0, 2000));
    if (!/^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l) || !l.includes("|")) kept++;
  }
  return out;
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

function linkOf(url: string, color: boolean): string {
  return color ? `\x1b]8;;${url}\x1b\\\x1b[4m${url}\x1b[24m\x1b]8;;\x1b\\` : url;
}

// ── An open event ────────────────────────────────────────────────────────────

/** One stored event, as an open event reads it (Store.historyEventRecords). */
export interface InspectEvent {
  /** Its row id in the events table of the runner that wrote it. */
  id: number;
  at: string;
  kind: string;
  detail: string | null;
  data: EventData | null;
  /** The peer runner that wrote it, or null for this Mac. */
  runner: string | null;
}

/** An event's ref, unique across runners: ids are per runner. */
export function eventRef(event: { id: number; runner: string | null }): string {
  return `${event.runner ?? ""}#${event.id}`;
}

export interface InspectOptions {
  now: Date;
  width: number;
  color?: boolean;
}

/**
 * Everything kept about one of a job's events, shown under its timeline line when it's open: when (exact, and the gaps
 * to its neighbours), where, what (its typed data, field by field, lists in full) and its whole text. `events` is the
 * job's history, newest first. It sits inside the job's details, so it doesn't repeat the job's issue and PR.
 */
export function eventInspector(job: QueueJob, events: InspectEvent[], ref: string, o: InspectOptions): InspectView | null {
  const index = events.findIndex(e => eventRef(e) === ref);
  if (index === -1) return null;
  const event = events[index];
  const newer = events[index - 1] ?? null;
  const older = events[index + 1] ?? null;
  const color = o.color ?? true;
  const width = Math.max(30, o.width);
  const label = (s: string) => color ? `\x1b[2m${s}\x1b[22m` : s;
  const links = (s: string) => color ? s.replace(/https?:\/\/[^\s)>\]`"']+/g, url => linkOf(url, true)) : s;
  const lines: string[] = [];
  // A label column, then text wrapped under itself.
  const field = (name: string, text: string) => {
    const pad = `${name.padEnd(8)} `;
    fill(text, width - pad.length).forEach((piece, i) => lines.push(`${i ? " ".repeat(pad.length) : label(pad)}${links(piece)}`));
  };
  const at = Date.parse(event.at);

  field("kind", event.kind);
  field("when", `${longTime(event.at)} · ${ago(event.at, o.now)}`);
  field("", event.at);
  if (older) field("prev", `${older.kind}, ${span(at - Date.parse(older.at))} earlier`);
  if (newer) field("next", `${newer.kind}, ${span(Date.parse(newer.at) - at)} later`);
  field("runner", event.runner ? `${event.runner} (from its shared history)` : "this Mac");
  field("event", `#${event.id} in ${event.runner ? `${event.runner}'s` : "this Mac's"} events table · ${index + 1} of ${events.length} for this job${events.length >= 500 ? "+" : ""}`);

  if (event.data) {
    lines.push("", `${label("data")}  ${label(`(${event.data.type} v${event.data.v})`)}`);
    for (const [key, value] of Object.entries(event.data)) {
      if (key === "type" || key === "v" || value === undefined) continue;
      const name = humanize(key);
      if (Array.isArray(value)) {
        if (!value.length) { lines.push(`  ${label(name.padEnd(14))} none`); continue; }
        lines.push(`  ${label(`${name} (${value.length})`)}`);
        for (const item of value) {
          fill(typeof item === "string" ? item : JSON.stringify(item), width - 6).forEach((piece, i) => lines.push(`    ${i ? "  " : "- "}${links(piece)}`));
        }
      } else {
        const text = typeof value === "boolean" ? (value ? "yes" : "no") : typeof value === "object" ? JSON.stringify(value) : String(value);
        const pad = `  ${name.padEnd(14)} `;
        fill(text, width - pad.length).forEach((piece, i) => lines.push(`${i ? " ".repeat(pad.length) : label(pad)}${links(piece)}`));
      }
    }
  }

  lines.push("");
  if (event.detail) {
    lines.push(label(`text  (${event.detail.length} characters${event.detail.length >= 4000 ? ", cut at 4000 when kept" : ""})`));
    const raw = event.detail.replace(/\r/g, "").split("\n").map(l => l.trimEnd());
    for (const line of markdownLines(raw, color)) {
      if (!visibleWidth(line)) { if (lines.at(-1) !== "") lines.push(""); continue; }
      for (const piece of wrap(line, width - 2, Infinity)) lines.push(`  ${piece}`);
    }
  } else lines.push(label("no text"));
  return { title: `${job.id.replace(/^[^/]+\//, "")} · event ${index + 1} of ${events.length}`, lines, newer: newer && eventRef(newer), older: older && eventRef(older) };
}

/** Word-wraps plain text to `width` with no line limit; continuation lines get `indent` spaces. */
export function fill(text: string, width: number, indent = 0): string[] {
  if (text.length <= width) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length) {
    const lead = out.length ? " ".repeat(indent) : "";
    const room = Math.max(10, width - lead.length);
    if (rest.length <= room) { out.push(lead + rest); break; }
    let at = rest.lastIndexOf(" ", room);
    if (at < room / 2) at = room;
    out.push(lead + rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  return out;
}

function humanize(key: string): string {
  return key.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
}

function longTime(iso: string): string {
  return new Date(iso).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short" });
}

/** A duration in words: "42 s", "3 min", "2 h 5 min", "3 days 4 h". */
export function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const days = Math.floor(h / 24);
  return h % 24 ? `${days} days ${h % 24} h` : `${days} days`;
}
