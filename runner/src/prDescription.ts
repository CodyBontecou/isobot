/**
 * The builder's own PR description (vox.md#469): a builder can't edit its PR (no `gh` login, no GitHub token in its
 * sandbox), and the runner writes the PR body after every build anyway. So the builder writes the Summary it wants to
 * a file inside the workspace's `.git` (never committed), and the runner puts it in the body it opens or updates, with
 * its own credentials. Closes #N, screenshots, checks and the review stay the runner's.
 */

import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, rmSync, writeSync } from "node:fs";
import path from "node:path";

/** Relative to the workspace. Inside `.git`, like the evidence folder, so nothing commits it. */
export const PR_DESCRIPTION_FILE = ".git/isobot-pr-description.md";

/** GitHub caps a PR body at 65,536 characters; the runner's own sections need the rest. */
export const MAX_PR_DESCRIPTION = 30_000;

/** The builder's file as the PR's Summary, or null when it wrote none (or only whitespace). */
export function cleanPrDescription(text: string | null | undefined): string | null {
  if (!text) return null;
  // Control characters (other than tab and newline) have no place in Markdown and can hide text from a reader.
  const clean = text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
  if (!clean) return null;
  return clean.length > MAX_PR_DESCRIPTION ? `${clean.slice(0, MAX_PR_DESCRIPTION).trimEnd()}\n\n(cut at ${MAX_PR_DESCRIPTION} characters)` : clean;
}

/** For BUILDER_RULES: how the builder sets what its PR says. */
export const PR_DESCRIPTION_RULES = [
  "- The runner opens or updates the PR and writes its description: your final summary becomes the description's Summary, under `Closes #N`, with the runner's checks and the independent review after it. " +
    `To write that Summary yourself (when the task or a note asks for something in the PR description, such as results or a baseline, or when your final message is not what a reader of the PR needs), write it in Markdown to \`${PR_DESCRIPTION_FILE}\` with the shell (e.g. \`cat > ${PR_DESCRIPTION_FILE} <<'EOF'\`). ` +
    "It is never committed. The runner uses it in place of your summary, as it stands when the build ends, so rewrite the whole file whenever it changes, and keep it about the whole change, not just the latest round. " +
    "There is no GitHub login here and you don't need one: never try `gh`, the API or a token to edit the PR, and never ask the owner to paste text into it.",
].join("\n");

/** Larger than any description worth reading: the file is cut to MAX_PR_DESCRIPTION anyway. */
const MAX_READ_BYTES = 256 * 1024;

/**
 * The workspace's `.git` folder, or null when it isn't a real folder right there. The builder controls the workspace:
 * a `.git` that is a symlink (or a gitfile) could point the runner, which runs unsandboxed, at its own secrets.
 */
function gitDir(dir: string): string | null {
  try {
    const root = realpathSync(dir);
    const git = realpathSync(path.join(dir, ".git"));
    return git === path.join(root, ".git") ? git : null;
  } catch {
    return null;
  }
}

/**
 * Reads a local workspace's description file (git.ts). Never follows a symlink and reads only a regular file with no
 * other names, so a builder can't make the runner post a file it may not read itself (runner.env, a key) on a PR.
 */
export function readPrDescriptionFile(dir: string): string | null {
  const git = gitDir(dir);
  if (!git) return null;
  let fd: number;
  try {
    // O_NONBLOCK: a FIFO in its place must not hang the build.
    fd = openSync(path.join(git, path.basename(PR_DESCRIPTION_FILE)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    // A hard link (nlink > 1) could be a second name for a file the builder's sandbox keeps it from reading.
    if (!stat.isFile() || stat.nlink !== 1) return null;
    const buffer = Buffer.alloc(Math.min(stat.size, MAX_READ_BYTES));
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return cleanPrDescription(buffer.subarray(0, read).toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

/** Puts a kept description back in a recreated local workspace (a resume after a restart), never through a symlink. */
export function writePrDescriptionFile(dir: string, text: string): void {
  const git = gitDir(dir);
  if (!git) return;
  const file = path.join(git, path.basename(PR_DESCRIPTION_FILE));
  rmSync(file, { force: true });
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}
