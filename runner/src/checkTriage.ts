import { redact } from "./chatTools.js";
import type { EventData } from "./events.js";
import type { CheckReport } from "./policy.js";

/**
 * What a failed runner check says about the setup before it costs a builder round.
 *
 * Health.md's Android check failed 67 times in 25 jobs on all runners (2026-11-22 to 2027-01-01). Of the 39 failures on
 * the Mac mini, none was traced to the change being built: mostly no emulator attached, then a leftover app signed with another key. Each one still went
 * to the builder, up to three times per build, and one builder rewrote the check script to get around it. So:
 * - a failure with a setup signature goes back to the queue for fresh devices first (checkRetry), a bounded number
 *   of times, and only then to the builder;
 * - a fix round that changed nothing and met the same error ends the fix rounds (checkKey);
 * - the error is kept on the `checks` event (checkEvent), so causes can be counted later.
 */

/** Setup problems, as they read in a check's output. Narrow on purpose: a match delays the job. */
const SETUP_SIGNATURES: RegExp[] = [
  // The relay's own error line (cloud.ts relayChecks): no Mac or device slot, a missing AVD, a lost connection.
  /^relay: /m,
  /^the relay check didn't report/m,
  // health-md scripts/ci/android.sh, started without a device.
  /ANDROID_SERIAL: Select exactly one already booted CI device/,
  // An app left on the device by an earlier step, signed with another debug key.
  /INSTALL_FAILED_UPDATE_INCOMPATIBLE/,
];

/** Retries on fresh devices per failing stretch, and how long each waits. Over the 10 idle minutes a Mac keeps a job's devices. */
export const CHECK_RETRY_MS = [15 * 60_000, 60 * 60_000];
/** Most characters of a failed check's output kept on its event. */
export const CHECK_ERROR_MAX = 1500;

const failedCheck = (report: CheckReport) => report.results.find(r => !r.ok);

/** Whether the failed check reads as the devices or the Mac rather than the change. */
export function setupFailure(report: CheckReport): boolean {
  const failed = failedCheck(report);
  return Boolean(failed && SETUP_SIGNATURES.some(signature => signature.test(failed.output)));
}

const ERROR_LINE = /error|fail|exception|denied|not found|cannot|timed out|assert|panicked|select exactly one/i;

/** The failed check's most telling line, for a timeline. */
function errorLine(output: string): string {
  const lines = output.split("\n").map(l => l.trim()).filter(Boolean);
  return lines.find(l => SETUP_SIGNATURES.some(s => s.test(l))) ?? lines.find(l => /^(e: |error\b)/i.test(l)) ?? lines.find(l => ERROR_LINE.test(l)) ?? lines.at(-1) ?? "";
}

/** The same for the same command and errors, whatever the times, line numbers and hashes; "" when nothing failed. */
export function checkKey(report: CheckReport): string {
  const failed = failedCheck(report);
  if (!failed) return "";
  const lines = failed.output.split("\n").map(l => l.replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,}\b/gi, "#").replace(/\d+/g, "#").trim()).filter(Boolean);
  const errors = lines.filter(l => ERROR_LINE.test(l));
  return [failed.command, ...new Set(errors.length ? errors : lines.slice(-15))].join("\n");
}

/** The `checks` event for a report: what failed, its last output with token shapes removed, and whether it was the setup. */
export function checkEvent(report: CheckReport): Extract<EventData, { type: "checks" }> {
  const failed = failedCheck(report);
  return {
    type: "checks", v: 1, passed: report.passed, failed: report.results.filter(r => !r.ok).map(r => r.command),
    // Redacted before cutting, so a cut can't leave part of a token that no longer matches.
    ...(failed ? { error: redact(errorLine(failed.output)).slice(0, 300), output: redact(failed.output).slice(-CHECK_ERROR_MAX) } : {}),
    ...(setupFailure(report) ? { cause: "setup" as const } : {}),
  };
}

/**
 * The next retry on fresh devices for a setup failure, or null when it isn't one or the retries are used up.
 * `events` are the job's, newest first. Passing checks end the count.
 */
export function checkRetry(report: CheckReport, events: { data: EventData | null }[]): { attempt: number; delayMs: number } | null {
  if (!setupFailure(report)) return null;
  let done = 0;
  for (const { data } of events) {
    if (data?.type === "checks" && data.passed) break;
    if (data?.type === "check_retry") done++;
  }
  return done < CHECK_RETRY_MS.length ? { attempt: done + 1, delayMs: CHECK_RETRY_MS[done] } : null;
}

/** The job's line when a check goes back for fresh devices. */
export function checkRetryNotice(report: CheckReport, retry: { attempt: number; delayMs: number }): string {
  const event = checkEvent(report);
  return `🔁 A runner check failed on its setup, not on the change: ${event.error}\nisobot tries again on fresh devices in ` +
    `${Math.round(retry.delayMs / 60_000)} minutes (retry ${retry.attempt} of ${CHECK_RETRY_MS.length}), keeping the builder's commit.`;
}
