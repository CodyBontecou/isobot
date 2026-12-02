import assert from "node:assert/strict";
import { test } from "node:test";
import { changelogDate, changelogEntry, changelogEntryText, changelogVersions, extendChangelogEntry, hasChangelogEntry, planChangelog, withChangelogEntry } from "./changelog.js";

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

const TRAIN_ENTRY = "## [2.0.4] - 2026-12-01\n\n### Added\n- Start recording with one tap\n\n### Fixed\n- Lock screen captures no longer stop early\n";

test("the version's entry is read up to the next version heading", () => {
  const file = withChangelogEntry(FILE, "2.0.4", TRAIN_ENTRY)!;
  assert.equal(changelogEntryText(file, "2.0.4"), TRAIN_ENTRY);
  assert.equal(changelogEntryText(file, "2.0.2"), "## [2.0.2]\n\n### Fixed\n- Exports no longer stop early.\n");
  assert.equal(changelogEntryText(file, "9.9"), null);
});

test("extending adds missing items to their sections, skips ones already there (any case), and keeps the date", () => {
  const extended = extendChangelogEntry(TRAIN_ENTRY, [
    { kind: "new", text: "START recording with one tap" },
    { kind: "fixed", text: "Exports finish on slow networks" },
    { kind: "improved", text: "Transcripts load faster" },
    { kind: "new", text: "Widgets" },
  ]);
  assert.equal(extended, "## [2.0.4] - 2026-12-01\n\n### Added\n- Start recording with one tap\n- Widgets\n\n### Changed\n- Transcripts load faster\n\n" +
    "### Fixed\n- Lock screen captures no longer stop early\n- Exports finish on slow networks\n");
  assert.equal(extendChangelogEntry(TRAIN_ENTRY, [{ kind: "fixed", text: "lock screen captures no longer stop early" }]), TRAIN_ENTRY);
  assert.equal(extendChangelogEntry("## [1.0.1] - 2026-12-01\n\n### Added\n- A\n", [{ kind: "fixed", text: "B" }]),
    "## [1.0.1] - 2026-12-01\n\n### Added\n- A\n\n### Fixed\n- B\n", "a missing last section goes at the end");
  assert.equal(extendChangelogEntry("## [1.0.1] - 2026-12-01\n\n### Fixed\n- B\n", [{ kind: "new", text: "A" }]),
    "## [1.0.1] - 2026-12-01\n\n### Added\n- A\n\n### Fixed\n- B\n", "a missing earlier section goes before the later ones");
});

test("planning: new entry, the train's own entry extended, the recorded entry re-added, owner and hand-edited entries kept", () => {
  const items = [{ kind: "fixed" as const, text: "Exports finish on slow networks" }];
  const fresh = planChangelog(FILE, "2.0.4", "2026-12-02", items, null);
  assert.equal(fresh.action, "write");
  assert.ok(fresh.action === "write" && !fresh.extended && fresh.entry.startsWith("## [2.0.4] - 2026-12-02"));

  const onMain = withChangelogEntry(FILE, "2.0.4", TRAIN_ENTRY)!;
  const extended = planChangelog(onMain, "2.0.4", "2026-12-09", items, TRAIN_ENTRY);
  assert.ok(extended.action === "write" && extended.extended);
  assert.equal(extended.action === "write" && extended.text, onMain.replace("early\n", "early\n- Exports finish on slow networks\n"));
  assert.ok(extended.action === "write" && extended.entry.startsWith("## [2.0.4] - 2026-12-01"), "the date stays");

  const pending = planChangelog(FILE, "2.0.4", "2026-12-09", items, TRAIN_ENTRY);
  assert.ok(pending.action === "write" && pending.extended, "main lacks the entry (its PR is open): the recorded one comes back, extended");
  assert.equal(pending.action === "write" && changelogEntryText(pending.text, "2.0.4"), extended.action === "write" && extended.entry);

  assert.deepEqual(planChangelog(onMain, "2.0.4", "2026-12-09", [{ kind: "new", text: "start recording with one tap" }], TRAIN_ENTRY),
    { action: "none", entry: TRAIN_ENTRY });
  assert.equal(planChangelog(onMain, "2.0.4", "2026-12-09", items, null).action, "owner", "never recorded: the owner's");
  const edited = onMain.replace("- Start recording with one tap", "- Recording now starts with one tap");
  assert.equal(planChangelog(edited, "2.0.4", "2026-12-09", items, TRAIN_ENTRY).action, "owner", "edited by hand: the owner's");
  assert.equal(planChangelog(onMain.replaceAll("\n", "\r\n"), "2.0.4", "2026-12-09", items, TRAIN_ENTRY).action, "write", "line endings don't count as edits");
  assert.deepEqual(planChangelog(FILE, "2.0.4", "2026-12-02", [], null), { action: "none", entry: null });
});
