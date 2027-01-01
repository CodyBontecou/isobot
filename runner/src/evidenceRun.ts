import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import type { Platform } from "./devices.js";
import type { CheckReport } from "./policy.js";

/**
 * Recorded evidence the runner renews itself.
 *
 * Some repositories commit the record of a slow device test, tied to the contents of the files it covers, and fail their
 * checks when one of those files changes until the test is run again (vox.md's Android model test). Builders can't
 * finish that run in their sandbox, and must not edit the record by hand, so each such change used to spend every fix
 * round on it: 95 failed checks and 65 fix rounds in 10 vox.md jobs (2026-12-07 to 2026-12-29).
 *
 * So when a failed check says the record is out of date, the runner runs the test on the commit being built, on the
 * job's device, and commits the new record. A test that fails goes to the builder like any other failed check.
 */
export interface EvidenceRun {
  /** What it is, for the timeline and the commit, e.g. "Android model test". */
  name: string;
  /** Text in a failed check's output that means the record is out of date. */
  when: string;
  /** Runs the test in a checkout of the commit, in the check sandbox. Exit 0 only when it passed. */
  run: string;
  /** The job device it needs up. */
  platform?: Platform;
  /** What `run` writes (a path git ignores) → where the repository keeps it. Small text files: see MAX_ENCODED. */
  files: Record<string, string>;
  /** Default 60. */
  timeoutMinutes?: number;
}

/** Evidence runs per build: a review round can change a covered file again, and a device test can flake. */
export const MAX_EVIDENCE_RUNS = 4;
export const EVIDENCE_TIMEOUT_MINUTES = 60;
/** A check report keeps the last 6,000 characters of a command's output, and the file comes back through it. */
const MAX_ENCODED = 5_500;
const MAX_FILE_BYTES = 256 * 1024;

/** The evidence a failed check says is out of date, or null. */
export function evidenceFor(runs: EvidenceRun[] | undefined, report: CheckReport): EvidenceRun | null {
  const failed = report.results.find(r => !r.ok);
  return failed ? runs?.find(e => failed.output.includes(e.when)) ?? null : null;
}

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** Prints one file so it survives the trip: a Mac's relay checkout sends back output, never files. */
export function readCommand(file: string): string {
  const f = quote(file);
  return `test -f ${f} && printf '<isobot-file %s ' "$(shasum -a 256 < ${f} | cut -d' ' -f1)" && gzip -9nc < ${f} | base64 | tr -d '\\n' && printf '>\\n'`;
}

/** The file readCommand printed. Throws when it was cut or changed on the way. */
export function parseFile(output: string, file: string): Buffer {
  const match = /<isobot-file ([0-9a-f]{64}) ([A-Za-z0-9+/=]+)>/.exec(output);
  if (!match) throw new Error(`${file} didn't come back whole (it must fit in ${MAX_ENCODED} characters, compressed)`);
  const data = gunzipSync(Buffer.from(match[2], "base64"), { maxOutputLength: MAX_FILE_BYTES });
  if (createHash("sha256").update(data).digest("hex") !== match[1]) throw new Error(`${file} changed on its way back`);
  return data;
}

/** Runs the test, then reads back its files. `files` is null when the run failed; `report` then says how. */
export async function runEvidence(evidence: EvidenceRun, exec: (command: string, timeoutMs: number) => Promise<CheckReport>): Promise<{ report: CheckReport; files: { path: string; data: Buffer }[] | null }> {
  const report = await exec(evidence.run, (evidence.timeoutMinutes ?? EVIDENCE_TIMEOUT_MINUTES) * 60_000);
  if (!report.passed) return { report, files: null };
  const files: { path: string; data: Buffer }[] = [];
  for (const [from, to] of Object.entries(evidence.files)) {
    const read = await exec(readCommand(from), 5 * 60_000);
    if (!read.passed) return { report: read, files: null };
    try {
      files.push({ path: to, data: parseFile(read.results[0]?.output ?? "", from) });
    } catch (error) {
      return { report: { ...read, passed: false, results: [{ command: evidence.run, ok: false, output: (error as Error).message }] }, files: null };
    }
  }
  return { report, files };
}
