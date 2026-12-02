import assert from "node:assert/strict";
import { test } from "node:test";
import { changelogDate, changelogEntry, changelogVersions, hasChangelogEntry, withChangelogEntry } from "./changelog.js";

const FILE = `# Changelog

What changed in the app. There is no \`## [Unreleased]\` section. An entry can carry media:

    - The change.
      ![clip](clip.mp4 "video")

## [2.0.3] - 2026-11-21

### Added
- Check in from Apple Watch.

## [2.0.2]

### Fixed
- Exports no longer stop early.
`;

const ITEMS = [
  { kind: "fixed" as const, text: "Lock screen captures no longer stop early" },
  { kind: "new" as const, text: "Start recording\nwith one tap" },
  { kind: "improved" as const, text: "Faster sync" },
];

test("an entry has a dated heading, then Added, Changed and Fixed, one single-line bullet per item", () => {
  assert.equal(changelogEntry("2.0.4", "2026-12-02", ITEMS),
    "## [2.0.4] - 2026-12-02\n\n### Added\n- Start recording with one tap\n\n### Changed\n- Faster sync\n\n### Fixed\n- Lock screen captures no longer stop early\n");
});

test("empty sections are left out, list and heading markers are stripped, no items means no entry", () => {
  assert.equal(changelogEntry("1.0.1", "2026-12-02", [{ kind: "fixed", text: "- ## Crash on launch" }, { kind: "fixed", text: "  " }]),
    "## [1.0.1] - 2026-12-02\n\n### Fixed\n- Crash on launch\n");
  assert.equal(changelogEntry("1.0.1", "2026-12-02", []), null);
  assert.equal(changelogEntry("1.0.1", "2026-12-02", [{ kind: "new", text: " " }]), null);
});

test("the entry goes above the newest version heading, below the intro, with no media lines", () => {
  const entry = changelogEntry("2.0.4", "2026-12-02", ITEMS);
  const next = withChangelogEntry(FILE, "2.0.4", entry)!;
  assert.ok(next.startsWith(FILE.slice(0, FILE.indexOf("## [2.0.3]"))), "the intro is untouched");
  assert.equal(next, FILE.replace("## [2.0.3]", `${entry}\n## [2.0.3]`));
  assert.deepEqual(changelogVersions(next), ["2.0.4", "2.0.3", "2.0.2"]);
  const added = next.slice(next.indexOf("## [2.0.4]"), next.indexOf("## [2.0.3]"));
  assert.ok(!/^[ \t]+\S/m.test(added), "no indented (media) lines");
});

test("an existing entry for the version is kept, matching numerically with or without brackets", () => {
  const entry = changelogEntry("2.0.3", "2026-12-02", ITEMS);
  assert.equal(withChangelogEntry(FILE, "2.0.3", entry), null);
  assert.equal(withChangelogEntry(FILE, "2.0.3.0", entry), null);
  const plain = "# Changelog\n\n## 3.0 - 2026-11-01\n\n### Fixed\n- x\n";
  assert.ok(hasChangelogEntry(plain, "3.0.0"));
  assert.equal(withChangelogEntry(plain, "3.0.0", changelogEntry("3.0.0", "2026-12-02", ITEMS)), null);
  assert.ok(!hasChangelogEntry(plain, "3.0.1"));
  assert.ok(!hasChangelogEntry("## [Unreleased]\n", "1.0"));
});

test("adding is idempotent", () => {
  const entry = changelogEntry("2.0.4", "2026-12-02", ITEMS);
  const once = withChangelogEntry(FILE, "2.0.4", entry)!;
  assert.equal(withChangelogEntry(once, "2.0.4", entry), null);
});

test("an entry the owner wrote ahead for a later version stays on top; a file with no entries gets one at the end", () => {
  const ahead = FILE.replace("## [2.0.3]", "## [3.0.0]\n\n### Added\n- Big things\n\n## [2.0.3]");
  const next = withChangelogEntry(ahead, "2.0.4", changelogEntry("2.0.4", "2026-12-02", ITEMS))!;
  assert.deepEqual(changelogVersions(next), ["3.0.0", "2.0.4", "2.0.3", "2.0.2"]);
  assert.equal(withChangelogEntry("# Changelog\n\nIntro.\n", "1.0.1", "## [1.0.1] - 2026-12-02\n\n### Fixed\n- x\n"),
    "# Changelog\n\nIntro.\n\n## [1.0.1] - 2026-12-02\n\n### Fixed\n- x\n");
  assert.equal(withChangelogEntry(FILE, "2.0.4", null), null);
});

test("the date is UTC", () => {
  assert.equal(changelogDate(new Date("2026-12-02T23:30:00-08:00")), "2026-12-03");
});
