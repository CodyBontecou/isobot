import type { EventData } from "./events.js";
import { cut, programStatus, queueLines, visibleWidth, type QueueJob, type QueueLine, type QueueSnapshot } from "./queue.js";

/**
 * `runner queue --watch`: the queue as an interactive full-screen view. ↑/↓ (j/k) move a selection, Enter, Space or a
 * click/tap opens or closes a job's details under its row, and the view scrolls to keep the selection in sight. The
 * lines of a job's timeline are selectable too: Enter or a click on one opens the event inspector, a full-screen view
 * of everything kept about that event (exact time, gaps, runner, its typed data, its whole text), where ←/→ step
 * through the job's history and Esc goes back. `c` opens the selected job (or the inspected event) in Claude Code in a
 * new Rex tab (claudeTab.ts). It re-reads the queue every few seconds; keys redraw at once from the
 * last read. The pieces below are pure so they can be tested; runQueueTui wires them to the terminal.
 */

export interface TuiState {
  /** The selected item: a job's id, or an event's item key (eventKey), or null before the first draw. */
  selected: string | null;
  expanded: Set<string>;
  /** First body line shown (the header stays put). */
  scroll: number;
  /** The event open in the inspector (an item key), or null for the queue. */
  inspect: string | null;
  /** First inspector line shown. */
  inspectScroll: number;
}

export function initialState(): TuiState {
  return { selected: null, expanded: new Set(), scroll: 0, inspect: null, inspectScroll: 0 };
}

/**
 * A detail line under an expanded job; one with a ref is an event, selectable and openable in the inspector, and one
 * with an action is a link a click runs (not selectable: its key works anywhere in the job).
 */
export type Detail = string | { text: string; ref: string } | { text: string; action: "claude" };

/** An event's item key: its job and its ref (eventRef), so selections survive refreshes. */
export function eventKey(jobId: string, ref: string): string {
  return `${jobId}\n${ref}`;
}

function jobOf(key: string): string {
  return key.split("\n")[0];
}

function refOf(key: string): string | null {
  return key.includes("\n") ? key.slice(key.indexOf("\n") + 1) : null;
}

/** A clickable span of a screen row (to = Infinity: the rest of the row). Keys are item keys, @back/@newer/@older/@claude, or @claude:<job id>. */
export interface Hit { row: number; from: number; to: number; key: string }

export interface Screen {
  /** Exactly `height` lines, each cut to the width. */
  lines: string[];
  /** What a click at a row and column hits. */
  hits: Hit[];
  /** The selectable items in order: jobs and the events of expanded jobs. */
  items: string[];
  /** In the inspector: the refs of the newer and older events of the same job. */
  nav: { newer: string | null; older: string | null } | null;
  /** The state after the draw: the selection fixed up and scrolled into view. */
  state: TuiState;
}

/** What the inspector shows for one event. */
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
  /** A job's detail lines, shown under it while it's expanded. */
  details: (job: QueueJob) => Detail[];
  /** The inspector's view of one of the job's events (by ref), already wrapped to `width`; null when it's gone. */
  inspect?: (job: QueueJob, ref: string, width: number) => InspectView | null;
  footer?: string;
  inspectFooter?: string;
  /** A passing message (what a key did), shown instead of the footer. */
  status?: string | null;
}

/** A dark grey background (256-colour 236) for the selected row: a quiet bar, not the glare of reverse video. */
const SELECT_BG = "\x1b[48;5;236m";
const NO_BG = "\x1b[49m";

export function jobsInOrder(snap: QueueSnapshot): QueueJob[] {
  return [...snap.building, ...snap.queued, ...snap.failed, ...snap.waiting];
}

interface BodyLine extends QueueLine { ref?: string; action?: string }

export function render(snap: QueueSnapshot, state: TuiState, options: RenderOptions): Screen {
  const width = Math.max(40, options.width);
  const height = Math.max(6, options.height);
  const color = options.color ?? true;
  const all = queueLines(snap, { width, color, expanded: state.expanded });
  const header = all[0];
  const jobs = jobsInOrder(snap);
  const byId = new Map(jobs.map(job => [job.id, job]));
  const expanded = new Set([...state.expanded].filter(id => byId.has(id)));

  // The inspector, while its event is still there.
  if (state.inspect && options.inspect) {
    const job = byId.get(jobOf(state.inspect));
    const view = job && options.inspect(job, refOf(state.inspect) ?? "", width - 4);
    if (job && view) return renderInspector(header.text, view, { ...state, expanded }, width, height, color, options.status ?? options.inspectFooter);
  }

  // The body: the queue's lines, with each expanded job's details after its row (and note).
  const body: BodyLine[] = [];
  const rest = all.slice(1);
  rest.forEach((line, i) => {
    body.push(line);
    const next = rest[i + 1];
    const lastOfJob = line.jobId && (!next || next.jobId !== line.jobId);
    if (lastOfJob && expanded.has(line.jobId!)) {
      for (const detail of options.details(byId.get(line.jobId!)!)) {
        const text = typeof detail === "string" ? detail : detail.text;
        const ref = typeof detail === "string" || !("ref" in detail) ? undefined : detail.ref;
        const action = typeof detail !== "string" && "action" in detail ? detail.action : undefined;
        // cut keeps a column for its ellipsis, so wrap one short of the edge.
        for (const piece of wrap(text, width - 9)) body.push({ kind: "note", jobId: line.jobId, ref, action, text: cut(`        ${piece}`, width) });
      }
      body.push({ kind: "blank", jobId: line.jobId, text: "" });
    }
  });
  const keyOf = (line: BodyLine): string | null =>
    line.kind === "row" ? line.jobId ?? null : line.kind === "note" && line.jobId ? (line.ref ? eventKey(line.jobId, line.ref) : line.jobId) : null;
  const items: string[] = [];
  for (const line of body) {
    const key = keyOf(line);
    if (key && (line.kind === "row" || line.ref) && items.at(-1) !== key) items.push(key);
  }

  // Keep the selection on the same item across refreshes; an event that's gone falls back to its job, a job that's
  // gone to the first.
  let selected = state.selected && items.includes(state.selected) ? state.selected
    : state.selected && byId.has(jobOf(state.selected)) ? jobOf(state.selected) : jobs[0]?.id ?? null;

  // Scroll so the selected item, and as much of a job's details as fit, are on screen.
  const room = height - 3; // header, then the body, a blank line and the footer
  let scroll = state.scroll;
  const isEvent = Boolean(selected && refOf(selected));
  const rowAt = body.findIndex(line => keyOf(line) === selected && (isEvent || line.kind === "row"));
  if (rowAt !== -1) {
    let lastAt = rowAt;
    if (isEvent) while (lastAt + 1 < body.length && keyOf(body[lastAt + 1]) === selected) lastAt++;
    else while (lastAt + 1 < body.length && body[lastAt + 1].jobId === selected) lastAt++;
    // Scrolling up to a row brings its section title and severity divider with it.
    let top = rowAt;
    while (!isEvent && top > 0 && (body[top - 1].kind === "group" || body[top - 1].kind === "title")) top--;
    if (rowAt < scroll) scroll = Math.max(0, top);
    if (lastAt >= scroll + room) scroll = Math.min(rowAt, lastAt - room + 1);
  }
  scroll = Math.max(0, Math.min(scroll, Math.max(0, body.length - room)));

  const shown = body.slice(scroll, scroll + room);
  const lines: string[] = [cut(header.text, width)];
  const hits: Hit[] = [];
  for (const line of shown) {
    let text = cut(line.text, width);
    const key = keyOf(line);
    if (key && key === selected && (line.kind === "row" || line.ref)) text = highlight(text, width);
    if (line.action && line.jobId) hits.push({ row: lines.length, from: 0, to: Infinity, key: `@${line.action}:${line.jobId}` });
    else if (key) hits.push({ row: lines.length, from: 0, to: Infinity, key });
    lines.push(text);
  }
  while (lines.length < height - 2) lines.push("");
  const more = body.length > room ? `  ${scroll + 1}–${Math.min(body.length, scroll + room)} of ${body.length} lines` : "";
  lines.push("");
  lines.push(cut(options.status ?? dim(`${options.footer ?? ""}${more}`, color), width));
  return { lines, hits, items, nav: null, state: { ...state, selected, expanded, scroll } };
}

function renderInspector(header: string, view: InspectView, state: TuiState, width: number, height: number, color: boolean, footer = ""): Screen {
  // A bar of tappable links, then the event's lines scrolled.
  const parts: { text: string; key: string | null }[] = [
    { text: "‹ queue", key: "@back" },
    { text: "← newer", key: view.newer ? "@newer" : null },
    { text: "older →", key: view.older ? "@older" : null },
    { text: "⌁ open in Claude Code", key: "@claude" },
  ];
  const hits: Hit[] = [];
  let bar = "  ";
  let column = 2;
  for (const part of parts) {
    if (part.key) hits.push({ row: 1, from: column, to: column + part.text.length, key: part.key });
    bar += (part.key ? part.text : dim(part.text, color)) + "    ";
    column += part.text.length + 4;
  }
  bar += dim(view.title, color);

  const room = height - 5; // header, bar, rule, then the body, a blank line and the footer
  const scroll = Math.max(0, Math.min(state.inspectScroll, Math.max(0, view.lines.length - room)));
  const lines = [cut(header, width), cut(bar, width), dim("  " + "─".repeat(Math.max(0, width - 4)), color)];
  for (const line of view.lines.slice(scroll, scroll + room)) lines.push(cut(`  ${line}`, width));
  while (lines.length < height - 2) lines.push("");
  const more = view.lines.length > room ? `  ${scroll + 1}–${Math.min(view.lines.length, scroll + room)} of ${view.lines.length} lines` : "";
  lines.push("");
  lines.push(cut(footer.includes("\x1b") ? footer : dim(`${footer}${more}`, color), width));
  return { lines, hits, items: [], nav: { newer: view.newer, older: view.older }, state: { ...state, inspectScroll: scroll } };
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
  | { type: "key"; key: "up" | "down" | "left" | "right" | "pageup" | "pagedown" | "home" | "end" | "toggle" | "collapse" | "back" | "quit" | "refresh" | "claude" | "other" }
  | { type: "click"; row: number; column: number }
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
    else if (c === "c") key("claude");
    else key("other");
    i++;
  }
  return out;
}

/** What apply asks the terminal to do: quit, re-read, or open an item (a job id or event key) in Claude Code. */
export type Effect = "quit" | "refresh" | { claude: string } | null;

/** The last screen's map, which apply reads for clicks, movement and the inspector's neighbours. */
export interface Layout {
  items: string[];
  hits: Hit[];
  nav: Screen["nav"];
  /** Items (or lines, in the inspector) a page key moves. */
  page: number;
}

export function layoutOf(screen: Screen, page: number): Layout {
  return { items: screen.items, hits: screen.hits, nav: screen.nav, page };
}

/** What a key, click or wheel turn does to the state. */
export function apply(state: TuiState, input: Input, layout: Layout): { state: TuiState; effect: Effect } {
  if (input.type === "key" && input.key === "quit") return { state, effect: "quit" };
  if (input.type === "key" && input.key === "refresh") return { state, effect: "refresh" };
  if (input.type === "key" && input.key === "claude") {
    const target = state.inspect ?? state.selected;
    return { state, effect: target ? { claude: target } : null };
  }
  const hit = input.type === "click"
    ? layout.hits.find(h => h.row === input.row && input.column >= h.from && input.column < h.to)?.key ?? null
    : null;

  if (state.inspect) {
    const jobId = jobOf(state.inspect);
    const back = (): TuiState => ({ ...state, selected: state.inspect, inspect: null, inspectScroll: 0 });
    const go = (ref: string | null | undefined): TuiState => ref ? { ...state, inspect: eventKey(jobId, ref), inspectScroll: 0 } : state;
    const scrollBy = (n: number): TuiState => ({ ...state, inspectScroll: Math.max(0, state.inspectScroll + n) });
    if (input.type === "click") {
      if (hit === "@back") return { state: back(), effect: null };
      if (hit === "@newer") return { state: go(layout.nav?.newer), effect: null };
      if (hit === "@older") return { state: go(layout.nav?.older), effect: null };
      if (hit === "@claude") return { state, effect: { claude: state.inspect } };
      return { state, effect: null };
    }
    if (input.type === "wheel") return { state: scrollBy(input.delta * 3), effect: null };
    switch (input.key) {
      case "up": return { state: scrollBy(-1), effect: null };
      case "down": return { state: scrollBy(1), effect: null };
      case "pageup": return { state: scrollBy(-layout.page), effect: null };
      case "pagedown": return { state: scrollBy(layout.page), effect: null };
      case "home": return { state: { ...state, inspectScroll: 0 }, effect: null };
      case "end": return { state: { ...state, inspectScroll: Number.MAX_SAFE_INTEGER }, effect: null };
      case "left": return { state: go(layout.nav?.newer), effect: null };
      case "right": return { state: go(layout.nav?.older), effect: null };
      case "collapse": case "back": case "toggle": return { state: back(), effect: null };
      default: return { state, effect: null };
    }
  }

  const items = layout.items;
  const at = state.selected ? items.indexOf(state.selected) : -1;
  const move = (to: number): TuiState => items.length ? { ...state, selected: items[Math.max(0, Math.min(items.length - 1, to))] } : state;
  const open = (key: string | null): TuiState => {
    if (!key) return state;
    // An event opens the inspector; a job opens or closes its details.
    if (refOf(key)) return { ...state, selected: key, inspect: key, inspectScroll: 0 };
    const expanded = new Set(state.expanded);
    if (expanded.has(key)) expanded.delete(key);
    else expanded.add(key);
    return { ...state, selected: key, expanded };
  };
  const setOpen = (on: boolean): TuiState => {
    if (!state.selected) return state;
    const id = jobOf(state.selected);
    const expanded = new Set(state.expanded);
    if (on) expanded.add(id);
    else expanded.delete(id);
    return { ...state, selected: id, expanded };
  };
  if (input.type === "click" && hit?.startsWith("@claude:")) {
    const id = hit.slice("@claude:".length);
    return { state: { ...state, selected: id }, effect: { claude: id } };
  }
  if (input.type === "click") return { state: open(hit), effect: null };
  if (input.type === "wheel") return { state: move(Math.max(0, at) + input.delta), effect: null };
  switch (input.key) {
    case "up": return { state: move(at - 1), effect: null };
    case "down": return { state: move(at + 1), effect: null };
    case "pageup": return { state: move(at - layout.page), effect: null };
    case "pagedown": return { state: move(at + layout.page), effect: null };
    case "home": return { state: move(0), effect: null };
    case "end": return { state: move(items.length - 1), effect: null };
    case "toggle": return { state: open(state.selected), effect: null };
    case "left": case "back": return { state: setOpen(false), effect: null };
    case "right": return { state: state.selected && refOf(state.selected) ? open(state.selected) : setOpen(true), effect: null };
    case "collapse": return { state: { ...state, selected: state.selected && jobOf(state.selected), expanded: new Set() }, effect: null };
    default: return { state, effect: null };
  }
}

// ── The terminal ─────────────────────────────────────────────────────────────

export interface TuiOptions {
  snapshot: () => Promise<QueueSnapshot>;
  details: (job: QueueJob) => Detail[];
  /** The inspector's view of one of a job's events; without it, timeline lines aren't openable. */
  inspect?: (job: QueueJob, ref: string, width: number) => InspectView | null;
  /** Called when a job is expanded, e.g. to fetch its issue; `redraw` shows what it found. */
  onExpand?: (job: QueueJob, redraw: () => void) => void;
  /** `c` or a click on "open in Claude Code": opens the job (and the event, by ref, if one's in view); says what opened. */
  onClaude?: (job: QueueJob, ref: string | null) => Promise<string>;
  seconds: number;
}

export async function runQueueTui(options: TuiOptions): Promise<void> {
  const out = process.stdout;
  const input = process.stdin;
  let state = initialState();
  let snap: QueueSnapshot | null = null;
  let error: string | null = null;
  let layout: Layout = { items: [], hits: [], nav: null, page: 1 };
  let reading = false;
  let status: { text: string; until: number } | null = null;
  const claudeKey = options.onClaude ? " · c: open in Claude Code" : "";
  const footer = `↑↓ select · ⏎ or click: details, or a timeline line's everything${claudeKey} · esc: close all · q quits · every ${options.seconds}s`;
  const inspectFooter = `←→ newer/older event · ↑↓ scroll${claudeKey} · esc or ⌫: back to the queue · q quits`;
  const say = (text: string, ok: boolean) => {
    status = { text: `\x1b[${ok ? 32 : 31}m${text}\x1b[39m`, until: Date.now() + 8000 };
    draw();
    setTimeout(draw, 8100);
  };
  const openInClaude = (key: string) => {
    if (!options.onClaude || !snap) return;
    const id = key.split("\n")[0];
    const job = jobsInOrder(snap).find(j => j.id === id);
    if (!job) return;
    say(`opening ${job.repo}#${job.number} in Claude Code…`, true);
    options.onClaude(job, refOf(key))
      .then(text => say(text, true))
      .catch(error => say(`couldn't open Claude Code: ${(error as Error).message.split("\n")[0]}`, false));
  };

  const draw = () => {
    const width = out.columns ?? 120;
    const height = out.rows ?? 40;
    if (!snap) {
      out.write(`\x1b[H\x1b[2J${error ? `couldn't read the queue: ${error}` : "reading the queue…"}`);
      return;
    }
    if (status && Date.now() > status.until) status = null;
    const screen = render(snap, state, { width, height, color: true, details: options.details, inspect: options.inspect, footer, inspectFooter, status: status?.text ?? null });
    state = screen.state;
    layout = layoutOf(screen, Math.max(1, height - 6));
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
        for (const event of parseInput(chunk.toString())) {
          const before = state.expanded;
          const result = apply(state, event, layout);
          state = result.state;
          if (result.effect === "quit") return quit();
          if (result.effect === "refresh") void refresh();
          if (result.effect && typeof result.effect === "object") openInClaude(result.effect.claude);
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
  /** How many events the job has in all, when there are more than `events`. */
  totalEvents?: number;
  /** Pending follow-ups, in words (inspect.ts followUpLines). */
  followUps: string[];
  /** The issue's description: lines, "loading", or an error message. */
  issue: string[] | "loading" | { error: string };
  /** The job's full last error, if any. */
  lastError: string | null;
  attempts: number;
  color?: boolean;
  /** Show the "open in Claude Code" link. */
  claude?: boolean;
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
  if (d.claude) lines.push({ text: `${label("talk  ")} ⌁ open in Claude Code ${label("(c, or click: a new Rex tab that knows this job)")}`, action: "claude" });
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
  if (d.events.length) lines.push(label(d.events.some(e => e.ref) ? "recent  (select one, ⏎ or click: everything about it)" : "recent"));
  for (const e of d.events) {
    const text = `  ${label(clockOf(e.at))} ${e.text}${e.runner ? label(` @${e.runner}`) : ""}`;
    lines.push(e.ref ? { text, ref: e.ref } : text);
  }
  if (d.totalEvents && d.totalEvents > d.events.length) lines.push(label(`  … ${d.totalEvents - d.events.length} earlier (open one, then → for older)`));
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

function linkOf(url: string, color: boolean): string {
  return color ? `\x1b]8;;${url}\x1b\\\x1b[4m${url}\x1b[24m\x1b]8;;\x1b\\` : url;
}

// ── The event inspector ──────────────────────────────────────────────────────

/** One stored event, as the inspector reads it (Store.historyEventRecords). */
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
  /** One line for the event (events.ts describeEvent). */
  describe: (event: InspectEvent) => string;
}

/**
 * Everything kept about one of a job's events, for the inspector: when (exact, and the gaps to its neighbours), where,
 * what (its typed data, field by field, lists in full) and its whole text. `events` is the job's history, newest first.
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
  const bold = (s: string) => color ? `\x1b[1m${s}\x1b[22m` : s;
  const links = (s: string) => color ? s.replace(/https?:\/\/[^\s)>\]`"']+/g, url => linkOf(url, true)) : s;
  const lines: string[] = [];
  // A label column, then text wrapped under itself.
  const field = (name: string, text: string) => {
    const pad = `${name.padEnd(8)} `;
    fill(text, width - pad.length).forEach((piece, i) => lines.push(`${i ? " ".repeat(pad.length) : label(pad)}${links(piece)}`));
  };
  const at = Date.parse(event.at);

  lines.push(bold(event.kind));
  for (const piece of fill(o.describe(event), width)) lines.push(links(piece));
  lines.push("");
  field("when", `${longTime(event.at)} · ${ago(event.at, o.now)}`);
  field("", event.at);
  if (older) field("prev", `${older.kind}, ${span(at - Date.parse(older.at))} earlier`);
  if (newer) field("next", `${newer.kind}, ${span(Date.parse(newer.at) - at)} later`);
  field("runner", event.runner ? `${event.runner} (from its shared history)` : "this Mac");
  field("event", `#${event.id} in ${event.runner ? `${event.runner}'s` : "this Mac's"} events table · ${index + 1} of ${events.length} for this job${events.length >= 500 ? "+" : ""}`);
  field("job", `${job.id} · now ${job.state.replace("_", " ")}`);
  field("issue", job.issueUrl);
  if (job.prUrl) field("PR", job.prUrl);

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
    for (const raw of event.detail.replace(/\r/g, "").split("\n")) {
      if (!raw.trim()) { if (lines.at(-1) !== "") lines.push(""); continue; }
      const indent = /^\s*(?:[-*]\s+|\d+\.\s+)?/.exec(raw)![0].length;
      fill(raw.trimEnd(), width - 2, Math.min(indent, 12)).forEach(piece => lines.push(`  ${links(piece)}`));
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
