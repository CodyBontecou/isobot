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
