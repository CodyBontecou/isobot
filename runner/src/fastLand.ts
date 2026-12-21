/**
 * The fast path for dependency bumps (Pipeline.fastLand). A Dependabot PR you land (`isobot:land`) whose every update is
 * a patch or minor version skips the builder, the reviewer and the device tests: GitHub CI on the PR, brought up to
 * date with the default branch, is the check, and the usual merge gates still decide. Anything this can't read
 * as patch/minor (a major, a 0.x minor, a commit SHA, a group whose list is cut short) takes the full path.
 *
 * Measured before (2026-12-20, 80 Dependabot jobs on the control runner): 185 builder rounds, 85 of them changing
 * nothing; 344 reviews; 44 rebuilds only to bring the branch up to date; 13.4 hours from claim to the end on average.
 * The same kind of PRs merged by hand that day took 2.5 to 51 minutes each, all of it CI.
 */

export interface Bump {
  name: string;
  from: string;
  to: string;
}

export type FastLandVerdict = { ok: true; bumps: Bump[] } | { ok: false; why: string };

/** "v1.2.3", "1.2", "2026.1.0-rc.1": its numeric core. Null for anything else (a commit SHA, a date tag, a word). */
function core(version: string): number[] | null {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+][0-9A-Za-z.-]+)?$/.exec(version);
  if (!m) return null;
  return [m[1], m[2] ?? "0", m[3] ?? "0"].map(Number);
}

/**
 * Whether `from` → `to` is a patch or minor update in semver's sense. Below 1.0 the minor is the breaking part
 * (0.22 → 0.23), and below 0.1 every change is; a downgrade or a pre-release target isn't counted as small.
 */
export function isMinorOrPatch(from: string, to: string): boolean {
  const a = core(from);
  const b = core(to);
  if (!a || !b) return false;
  if (/-/.test(to.replace(/^v/, ""))) return false;
  const [aMajor, aMinor, aPatch] = a;
  const [bMajor, bMinor, bPatch] = b;
  if (bMajor !== aMajor) return false;
  if (aMajor === 0 && bMinor !== aMinor) return false;
  if (aMajor === 0 && aMinor === 0 && bPatch !== aPatch) return false;
  // Not a downgrade.
  return bMinor > aMinor || (bMinor === aMinor && bPatch >= aPatch);
}

const VERSION = String.raw`v?\d[0-9A-Za-z.+-]*?`;
/** "Bump vite from 8.3.4 to 8.4.4" (a single update's title). */
const TITLE_BUMP = new RegExp(String.raw`\b[Bb]ump(?:s)?\s+(\S+)\s+from\s+(${VERSION})\s+to\s+(${VERSION})(?=\s|$|\.\s|\.$)`);
/** "Updates `vite` from 8.3.4 to 8.4.4" (one line per update in a group's body). */
const BODY_UPDATE = new RegExp(String.raw`Updates\s+\x60([^\x60]+)\x60\s+from\s+(${VERSION})\s+to\s+(${VERSION})(?=\s|$|\.\s|\.$)`, "g");
/** "| [vite](https://…) | `8.3.4` | `8.4.4` |" (a group's table, which survives when the body is cut short). */
const TABLE_ROW = /^\|\s*\[?([^\]|]+?)\]?(?:\([^)]*\))?\s*\|\s*\x60([^\x60]+)\x60\s*\|\s*\x60([^\x60]+)\x60\s*\|/gm;
/** "… with 8 updates" in a group's title. */
const GROUP_COUNT = /\bwith\s+(\d+)\s+updates?\b/i;

/** The updates a Dependabot PR makes, read from its title (one update) or its body (a group). */
export function dependabotBumps(title: string, body: string): Bump[] | null {
  const single = TITLE_BUMP.exec(title);
  if (single) return [{ name: single[1], from: single[2], to: single[3] }];
  const bumps: Bump[] = [];
  for (const m of body.matchAll(BODY_UPDATE)) bumps.push({ name: m[1], from: m[2], to: m[3] });
  for (const m of body.matchAll(TABLE_ROW)) bumps.push({ name: m[1].trim(), from: m[2], to: m[3] });
  return bumps.length ? bumps : null;
}

/** Whether this Dependabot PR may take the fast path, and if not, why. */
export function fastLandVerdict(title: string, body: string): FastLandVerdict {
  const bumps = dependabotBumps(title, body);
  if (!bumps) return { ok: false, why: "couldn't read which versions it updates" };
  const declared = GROUP_COUNT.exec(title);
  const names = new Set(bumps.map(b => b.name));
  // Dependabot cuts long group descriptions short: an update the body doesn't list can't be checked.
  if (declared && names.size < Number(declared[1])) return { ok: false, why: `the description lists ${names.size} of its ${declared[1]} updates` };
  const major = bumps.filter(b => !isMinorOrPatch(b.from, b.to));
  if (major.length) {
    const listed = major.slice(0, 3).map(b => `${b.name} ${b.from} → ${b.to}`).join(", ");
    return { ok: false, why: `not a patch or minor update: ${listed}${major.length > 3 ? ` and ${major.length - 3} more` : ""}` };
  }
  return { ok: true, bumps };
}
