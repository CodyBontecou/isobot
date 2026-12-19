import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BUILDER_RULES } from "./builder.js";
import { cleanPrDescription, MAX_PR_DESCRIPTION, PR_DESCRIPTION_FILE, readPrDescriptionFile, writePrDescriptionFile } from "./prDescription.js";

function workspace(): { dir: string; done: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), "isobot-prdesc-"));
  const dir = path.join(root, "ws");
  mkdirSync(path.join(dir, ".git"), { recursive: true });
  return { dir, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("cleanPrDescription trims, drops control characters and caps the length", () => {
  assert.equal(cleanPrDescription(null), null);
  assert.equal(cleanPrDescription("  \n\t "), null);
  assert.equal(cleanPrDescription("\r\nLine one\r\nLine\u0007 two\u0000\n"), "Line one\nLine two");
  const long = cleanPrDescription("x".repeat(MAX_PR_DESCRIPTION + 50))!;
  assert.ok(long.length < MAX_PR_DESCRIPTION + 100);
  assert.match(long, /cut at 30000 characters\)$/);
});

test("the builder's rules say where the description goes and not to reach for gh", () => {
  assert.ok(BUILDER_RULES.includes(PR_DESCRIPTION_FILE));
  assert.match(BUILDER_RULES, /never try `gh`/);
});

test("reads the description from the workspace's .git", () => {
  const { dir, done } = workspace();
  try {
    assert.equal(readPrDescriptionFile(dir), null, "no file, no description");
    writeFileSync(path.join(dir, PR_DESCRIPTION_FILE), "## Baseline\n\n| a | b |\n");
    assert.equal(readPrDescriptionFile(dir), "## Baseline\n\n| a | b |");
  } finally {
    done();
  }
});

test("never follows a symlink the builder planted, so the runner can't be made to post its own secrets", () => {
  const { dir, done } = workspace();
  try {
    const secret = path.join(path.dirname(dir), "runner.env");
    writeFileSync(secret, "ISOBOT_GITHUB_TOKEN=ghp_secret");
    symlinkSync(secret, path.join(dir, PR_DESCRIPTION_FILE));
    assert.equal(readPrDescriptionFile(dir), null);
  } finally {
    done();
  }
});

test("refuses a hard link to another file", () => {
  const { dir, done } = workspace();
  try {
    const secret = path.join(path.dirname(dir), "runner.env");
    writeFileSync(secret, "ISOBOT_GITHUB_TOKEN=ghp_secret");
    linkSync(secret, path.join(dir, PR_DESCRIPTION_FILE));
    assert.equal(readPrDescriptionFile(dir), null);
  } finally {
    done();
  }
});

test("refuses a .git that is a symlink elsewhere", () => {
  const root = mkdtempSync(path.join(tmpdir(), "isobot-prdesc-"));
  try {
    const elsewhere = path.join(root, "secrets");
    mkdirSync(elsewhere);
    writeFileSync(path.join(elsewhere, path.basename(PR_DESCRIPTION_FILE)), "private");
    const dir = path.join(root, "ws");
    mkdirSync(dir);
    symlinkSync(elsewhere, path.join(dir, ".git"));
    assert.equal(readPrDescriptionFile(dir), null);
    writePrDescriptionFile(dir, "overwrite");
    assert.equal(readFileSync(path.join(elsewhere, path.basename(PR_DESCRIPTION_FILE)), "utf8"), "private", "nothing written through it");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a FIFO in its place doesn't hang the read", () => {
  const { dir, done } = workspace();
  try {
    execFileSync("mkfifo", [path.join(dir, PR_DESCRIPTION_FILE)]);
    assert.equal(readPrDescriptionFile(dir), null);
  } finally {
    done();
  }
});

test("writing it back replaces a planted symlink instead of writing through it", () => {
  const { dir, done } = workspace();
  try {
    const target = path.join(path.dirname(dir), "target.txt");
    writeFileSync(target, "untouched");
    symlinkSync(target, path.join(dir, PR_DESCRIPTION_FILE));
    writePrDescriptionFile(dir, "Kept description");
    assert.equal(readFileSync(target, "utf8"), "untouched");
    assert.equal(readPrDescriptionFile(dir), "Kept description");
  } finally {
    done();
  }
});
