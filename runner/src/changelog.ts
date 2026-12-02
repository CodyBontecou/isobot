import type { ChangeKind, ReleaseNotes } from "./launch.js";

/**
 * The in-app What's New file a train keeps current (train.changelog): a Keep a Changelog file the app bundles,
 * newest version first, `## [X.Y.Z]` or `## [X.Y.Z] - YYYY-MM-DD` headings with `### Added` / `### Changed` /
 * `### Fixed` sections of `- ` bullets. The app shows entries up to the version it runs, so the entry must carry
 * the version the train builds; the train picks that version itself, so it writes the entry from its notes.
 * An entry the owner already wrote for the version is kept as it is.
 */

/** Keep a Changelog sections, in the order they're written, for each kind of note. */
const SECTIONS: [ChangeKind, string][] = [["new", "Added"], ["improved", "Changed"], ["fixed", "Fixed"]];

/** `## [3.0.4] - 2026-11-21`, `## [3.0.5]`, `## 3.0.4`: the heading's version, as the app parsers read it. */
const VERSION_HEADING = /^##[ \t]+\[?[ \t]*(\d+(?:\.\d+)*)[ \t]*\]?(?:[ \t]+-[ \t]+.*)?[ \t]*$/;

/** Numeric, ignoring trailing zeros (3.0 == 3.0.0), like the apps and their CI checks. */
function versionKey(version: string): number[] {
  const parts = version.split(".").map(n => Number.parseInt(n, 10) || 0);
  while (parts.length > 1 && parts.at(-1) === 0) parts.pop();
  return parts;
}

function compare(a: string, b: string): number {
  const pa = versionKey(a), pb = versionKey(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/** The versions the file has entries for, in file order. */
export function changelogVersions(text: string): string[] {
  return text.split("\n").map(line => VERSION_HEADING.exec(line.replace(/\r$/, ""))?.[1]).filter((v): v is string => Boolean(v));
}

export function hasChangelogEntry(text: string, version: string): boolean {
  return changelogVersions(text).some(v => compare(v, version) === 0);
}

/**
 * The entry for a version: dated heading, then Added, Changed and Fixed with one single-line bullet per item.
 * Empty sections are left out; with no items at all there is nothing to write (null).
 */
export function changelogEntry(version: string, date: string, items: ReleaseNotes["items"]): string | null {
  const sections = SECTIONS.flatMap(([kind, title]) => {
    const bullets = items.filter(item => item.kind === kind)
      .map(item => item.text.replace(/\s+/g, " ").trim())
      // A leading "#" or "- " would turn a bullet into a heading or a nested list in the app's parser.
      .map(text => text.replace(/^(?:(?:#+|[-*+>])\s+)+/, "").trim())
      .filter(Boolean)
      .map(text => `- ${text}`);
    return bullets.length ? [`### ${title}\n${bullets.join("\n")}`] : [];
  });
  return sections.length ? `## [${version}] - ${date}\n\n${sections.join("\n\n")}\n` : null;
}

/**
 * The file with `entry` for `version` added, or null when it needs no change: it already has a heading for that
 * version (the owner's notes win), or there's no entry to add. The entry goes above the first version heading
 * older than `version` (normally the first one, below the file's intro), so the file stays newest first even when
 * the owner wrote notes ahead for a later version; with no older heading it goes after the last entry.
 */
export function withChangelogEntry(text: string, version: string, entry: string | null): string | null {
  if (!entry || hasChangelogEntry(text, version)) return null;
  const lines = text.split("\n");
  const at = lines.findIndex(line => {
    const v = VERSION_HEADING.exec(line.replace(/\r$/, ""))?.[1];
    return v !== undefined && compare(v, version) < 0;
  });
  const block = entry.replace(/\n+$/, "").split("\n");
  if (at >= 0) {
    lines.splice(at, 0, ...block, "");
    return lines.join("\n");
  }
  const body = text.replace(/\s+$/, "");
  return `${body}${body ? "\n\n" : ""}${block.join("\n")}\n`;
}

/** Today's date in UTC, for the entry's heading. */
export function changelogDate(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** Any level-2 heading ends an entry. */
const ENTRY_END = /^##[ \t]/;

/** The lines of the version's entry, [start, end), or null when the file has none. */
function entryRange(lines: string[], version: string): [number, number] | null {
  const start = lines.findIndex(line => {
    const v = VERSION_HEADING.exec(line.replace(/\r$/, ""))?.[1];
    return v !== undefined && compare(v, version) === 0;
  });
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !ENTRY_END.test(lines[end])) end++;
  while (end > start + 1 && !lines[end - 1].trim()) end--;
  return [start, end];
}

/** The version's entry as it stands in the file (heading through its last non-blank line), or null. */
export function changelogEntryText(text: string, version: string): string | null {
  const lines = text.split("\n");
  const range = entryRange(lines, version);
  return range ? `${lines.slice(range[0], range[1]).join("\n").replace(/\r/g, "")}\n` : null;
}

/** Whether two entries say the same thing, ignoring line endings and trailing whitespace. */
export function sameEntry(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/\r/g, "").split("\n").map(line => line.trimEnd()).join("\n").trim();
  return norm(a) === norm(b);
}

/**
 * The entry with the items it doesn't have yet added under their sections (a section it lacks is added in
 * Added, Changed, Fixed order). An item counts as present when any bullet in the entry has the same text,
 * ignoring case. The heading, and so its date, stays.
 */
export function extendChangelogEntry(entry: string, items: ReleaseNotes["items"]): string {
  const fresh = changelogEntry("0", "0", items);
  if (!fresh) return entry;
  const lines = entry.replace(/\n+$/, "").split("\n");
  const have = new Set(lines.filter(line => line.startsWith("- ")).map(line => line.slice(2).trim().toLowerCase()));
  for (const [, title] of SECTIONS) {
    const bullets = fresh.split("\n### ").find(block => block.startsWith(`${title}\n`))?.split("\n").slice(1)
      .filter(line => line.startsWith("- ") && !have.has(line.slice(2).trim().toLowerCase())) ?? [];
    if (!bullets.length) continue;
    bullets.forEach(line => have.add(line.slice(2).trim().toLowerCase()));
    const at = lines.findIndex(line => line.trim() === `### ${title}`);
    if (at >= 0) {
      let end = at + 1;
      while (end < lines.length && !/^#{2,3}[ \t]/.test(lines[end])) end++;
      while (end > at + 1 && !lines[end - 1].trim()) end--;
      lines.splice(end, 0, ...bullets);
      continue;
    }
    // A missing section goes before the first section that comes after it in the order, else at the end.
    const later = SECTIONS.slice(SECTIONS.findIndex(([, t]) => t === title) + 1).map(([, t]) => `### ${t}`);
    const next = lines.findIndex(line => later.includes(line.trim()));
    if (next >= 0) lines.splice(next, 0, `### ${title}`, ...bullets, "");
    else lines.push("", `### ${title}`, ...bullets);
  }
  return `${lines.join("\n")}\n`;
}

/** The file with the version's entry replaced by `entry` (the file must have one). */
export function replaceChangelogEntry(text: string, version: string, entry: string): string {
  const lines = text.split("\n");
  const range = entryRange(lines, version);
  if (!range) throw new Error(`no entry for ${version}`);
  lines.splice(range[0], range[1] - range[0], ...entry.replace(/\n+$/, "").split("\n"));
  return lines.join("\n");
}

export type ChangelogPlan =
  /** The owner's entry (never the train's, or the train's edited by hand): the file is left alone. */
  | { action: "owner"; entry: string }
  /** Nothing to write: no items, or the train's entry already has every one. */
  | { action: "none"; entry: string | null }
  /** The file gets `text`, holding `entry`; `extended` when it adds to an entry the train wrote before. */
  | { action: "write"; entry: string; text: string; extended: boolean };

/**
 * What a ship does to the changelog. `recorded` is the entry the train last wrote for this version (a store
 * cursor, since the file itself carries no marker). An entry in the file that matches it is the train's and gets
 * new items added; any other entry is the owner's. Without an entry in the file (the PR carrying the train's
 * earlier entry hasn't merged yet), the recorded entry is extended and inserted, so no earlier build's notes are lost.
 */
export function planChangelog(text: string, version: string, date: string, items: ReleaseNotes["items"], recorded: string | null): ChangelogPlan {
  const existing = changelogEntryText(text, version);
  if (existing) {
    if (!recorded || !sameEntry(existing, recorded)) return { action: "owner", entry: existing };
    const entry = extendChangelogEntry(existing, items);
    return sameEntry(entry, existing) ? { action: "none", entry: existing }
      : { action: "write", entry, text: replaceChangelogEntry(text, version, entry), extended: true };
  }
  const entry = recorded ? extendChangelogEntry(recorded, items) : changelogEntry(version, date, items);
  const next = withChangelogEntry(text, version, entry);
  return entry && next !== null ? { action: "write", entry, text: next, extended: Boolean(recorded) } : { action: "none", entry: null };
}
