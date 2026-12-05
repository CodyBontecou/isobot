/**
 * Markdown for the queue view (queueTui.ts): an issue's description and an event's text, as terminal lines. Inline
 * marks become styles (bold, italic, code, strikethrough), links become OSC 8 hyperlinks that show only their text
 * (a bare GitHub issue or PR link shows as `repo#12`), and a table, too wide for a phone, becomes one line per row:
 * its first cell in bold, then each other cell after its column's name. Without colour the marks are dropped and a
 * link keeps its URL in brackets. Lines are not wrapped here: queueTui's wrap breaks them, never inside a link.
 */

const BOLD = ["\x1b[1m", "\x1b[22m"];
const DIM = ["\x1b[2m", "\x1b[22m"];
const ITALIC = ["\x1b[3m", "\x1b[23m"];
const STRIKE = ["\x1b[9m", "\x1b[29m"];
const CODE = ["\x1b[36m", "\x1b[39m"];

/** Control characters an issue's text could carry into the terminal (escape sequences of its own); tabs become spaces. */
export function sanitize(text: string): string {
  return text.replace(/\t/g, "  ").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

/** What a link shows: a GitHub issue or PR as `repo#12`, anything else as its host and path, cut to 40 columns. */
export function shortUrl(url: string): string {
  const gh = /^https?:\/\/github\.com\/[^/]+\/([^/]+)\/(?:issues|pull)\/(\d+)\/?(?:[?#].*)?$/i.exec(url);
  if (gh) return `${gh[1]}#${gh[2]}`;
  const bare = url.replace(/^https?:\/\/(?:www\.)?/i, "").replace(/\/$/, "");
  return bare.length > 40 ? `${bare.slice(0, 39)}…` : bare;
}

export function hyperlink(url: string, text: string, color: boolean): string {
  if (!color) return text === url ? url : `${text} (${url})`;
  // A URL with a control character or a space would end the escape early; show it as text then.
  if (/[\s\x00-\x1f\x7f]/.test(url)) return text;
  return `\x1b]8;;${url}\x1b\\\x1b[4m${text}\x1b[24m\x1b]8;;\x1b\\`;
}

const INLINE = new RegExp([
  /`([^`]+)`/.source, // 1 code
  /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/.source, // 2 text, 3 url
  /<(https?:\/\/[^>\s]+)>/.source, // 4 autolink
  /(https?:\/\/[^\s<>()\]`"']*[^\s<>()\]`"'.,;:!?*_])/.source, // 5 bare url
  /\*\*(?=\S)(.+?)(?<=\S)\*\*/.source, // 6 bold
  /(?<![\w])__(?=\S)(.+?)(?<=\S)__(?![\w])/.source, // 7 bold
  /~~(?=\S)(.+?)(?<=\S)~~/.source, // 8 strike
  /(?<![\w*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\w*])/.source, // 9 italic
  /(?<![\w_])_(?=[^\s_])(.+?)(?<=[^\s_])_(?![\w_])/.source, // 10 italic
  /<br\s*\/?>/.source, // a line break inside a table cell
  /<\/?(?:b|i|em|strong|code|kbd|p|span|details|summary|u|s)(?:\s[^>]*)?>/.source, // tags shown as plain text
].join("|"), "gi");

/** One line's inline marks as styles and links (or as plain text, without colour). */
export function inline(text: string, color: boolean): string {
  const style = (pair: string[], s: string) => color ? `${pair[0]}${s}${pair[1]}` : s;
  return text.replace(INLINE, (whole, code, text, url, auto, bare, bold, bold2, strike, em, em2) => {
    if (code !== undefined) return color ? style(CODE, code) : `\`${code}\``;
    if (url !== undefined) return hyperlink(url, inline(text, false).replace(/`/g, ""), color);
    if (auto !== undefined) return hyperlink(auto, color ? shortUrl(auto) : auto, color);
    if (bare !== undefined) return hyperlink(bare, color ? shortUrl(bare) : bare, color);
    if (bold !== undefined || bold2 !== undefined) return style(BOLD, inline(bold ?? bold2, color));
    if (strike !== undefined) return style(STRIKE, inline(strike, color));
    if (em !== undefined || em2 !== undefined) return style(ITALIC, inline(em ?? em2, color));
    return /^<br/i.test(whole) ? " " : "";
  });
}

const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function cells(row: string): string[] {
  // Split on pipes that aren't escaped (\|) and aren't inside a code span.
  const out: string[] = [];
  let cell = "";
  let code = false;
  const inner = row.trim().replace(/^\|/, "").replace(/\|$/, "");
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === "\\" && inner[i + 1] === "|") { cell += "|"; i++; continue; }
    if (c === "`") code = !code;
    if (c === "|" && !code) { out.push(cell.trim()); cell = ""; continue; }
    cell += c;
  }
  out.push(cell.trim());
  return out;
}

/**
 * Markdown source lines as terminal lines, one per source line (a table row stays one line). Headings are bold, list
 * markers become bullets, quotes get a bar, fenced code keeps its text in the code colour without the fences.
 */
export function markdownLines(source: string[], color: boolean): string[] {
  const style = (pair: string[], s: string) => color ? `${pair[0]}${s}${pair[1]}` : s;
  const out: string[] = [];
  let fence = false;
  for (let i = 0; i < source.length; i++) {
    const line = sanitize(source[i]);
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue; }
    if (fence) { out.push(style(CODE, line)); continue; }

    if (TABLE_ROW.test(line)) {
      // A header row is one followed by the |---|---| rule; a table without one has no column names.
      const header = TABLE_RULE.test(source[i + 1] ?? "") ? cells(line) : null;
      if (header) i++;
      else out.push(tableRow(cells(line), null, color));
      while (i + 1 < source.length && TABLE_ROW.test(source[i + 1]) && !TABLE_RULE.test(source[i + 1])) {
        out.push(tableRow(cells(sanitize(source[++i])), header, color));
      }
      continue;
    }
    if (TABLE_RULE.test(line) && line.includes("|")) continue;

    const heading = /^\s*#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) { out.push(style(BOLD, inline(heading[1], color))); continue; }
    const quote = /^(\s*)>\s?(.*)$/.exec(line);
    if (quote) { out.push(`${quote[1]}${style(DIM, "│")} ${inline(quote[2], color)}`); continue; }
    const task = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (task) { out.push(`${task[1]}${task[2] === " " ? "☐" : "☑"} ${inline(task[3], color)}`); continue; }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (bullet) { out.push(`${bullet[1]}• ${inline(bullet[2], color)}`); continue; }
    out.push(inline(line, color));
  }
  return out;
}

/** A table row on one line: `• first  Column value · Column value`, empty cells left out. */
function tableRow(row: string[], header: string[] | null, color: boolean): string {
  const dim = (s: string) => color ? `${DIM[0]}${s}${DIM[1]}` : s;
  const [first, ...rest] = row;
  const parts = rest
    .map((cell, i) => ({ cell, name: header?.[i + 1] ? inline(header[i + 1], false) : "" }))
    .filter(({ cell }) => cell && cell !== "-" && cell !== "—")
    // A no-break space keeps a column's name whole and its "·" off the start of a line when the row wraps.
    .map(({ cell, name }) => `${name ? `${dim(name.toLowerCase().replace(/ /g, "\u00a0"))} ` : ""}${inline(cell, color)}`);
  const lead = color ? `${BOLD[0]}${inline(first ?? "", color)}${BOLD[1]}` : inline(first ?? "", color);
  return `• ${lead}${parts.length ? `  ${parts.join(dim("\u00a0· "))}` : ""}`;
}
