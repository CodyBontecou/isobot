/**
 * Markdown without its HTML comments, as GitHub shows it: a comment opened at the start of a line and never closed
 * hides everything after it, so that goes too. Otherwise a prompt would carry text nobody sees on the issue page.
 * An unclosed `<!--` in the middle of a line is shown as plain text on GitHub, and stays.
 */
export function stripHtmlComments(markdown: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const open = markdown.indexOf("<!--", from);
    if (open < 0) return out + markdown.slice(from);
    const close = markdown.indexOf("-->", open + 4);
    if (close >= 0) {
      out += markdown.slice(from, open);
      from = close + 3;
      continue;
    }
    // Nothing closes from here on: cut at the first opener that starts a line (up to 3 spaces of indent).
    const rest = markdown.slice(from);
    const hidden = /^ {0,3}<!--/m.exec(rest);
    return out + (hidden ? rest.slice(0, hidden.index) : rest);
  }
}
