import type { EventData } from "./events.js";

/**
 * The alarm: a build that is going badly wrong stops spending rounds and goes to the owner.
 *
 * More rounds help a change that is converging. They don't help when every device test fails round after round
 * (the test setup or the environment is broken, not the change), or when the reviewer's confidence collapses
 * (the approach is wrong). vox.md#385 (2026-12-06) ran 8 builder rounds over 5 builds with every device test
 * failing and confidence ending at 0.20; PR pursuit had sent it back to work in between.
 *
 * Judged over the job's whole history on every runner, not one build: a restart or a pursuit round starts a new
 * build and would reset per-build counters. Evidence from before the job's last alarm doesn't count again, so the
 * owner's note after an alarm gets a fresh start.
 *
 * An environment alarm whose failures carry infra signatures (a simulator that wouldn't restart, the relay, an
 * install that never ran) is retried on fresh devices first (environmentRetry), and goes to the owner only when the
 * retries are used up.
 */

/** Device-test runs in a row with nothing passing that trip the alarm. */
export const ALARM_DEVICE_RUNS = 2;
/** A review at or under this confidence trips the alarm on its own. */
export const ALARM_CONFIDENCE_FLOOR = 0.3;
/** Confidence that fell on each of the last two reviews trips the alarm once under this. */
export const ALARM_FALLING_UNDER = 0.5;
/** How many of the job's events the alarm reads. */
export const ALARM_EVENTS = 300;

/**
 * An environment alarm whose failures read as the devices or the Mac (INFRA_SIGNATURES) doesn't go to the owner
 * at first: the job goes back to the queue and runs checks, device tests and review again on fresh devices, keeping
 * the builder's commit and without using one of its attempts. This many times, then it goes to the owner.
 */
export const ALARM_ENV_RETRIES = 2;
/** How long each of those retries waits: time for an idle reaper, a busy Mac or a missing template to clear. */
export const ALARM_ENV_RETRY_MS = [30 * 60_000, 2 * 60 * 60_000];

/**
 * Failure output that is about the test setup, not the app: a simulator argent couldn't restart, the relay or a
 * Mac that couldn't take the test, an install that never ran, a simulator booted without argent's settings, an
 * emulator that couldn't boot. (vox.md#415, 2026-12-08: one `restart-app failed` handed a gate:merge PR to the
 * owner. MacBook-Pro, the same day: every Android test failed on "relay: the template AVD isobot-api35 doesn't exist".)
 */
export const INFRA_SIGNATURES: RegExp[] = [
  /restart-app failed/i,
  /(^|\n|\s)relay: /,
  /waited \d+ minutes? for a Mac/i,
  /Not run: the runner couldn't build and install/,
  /could not verify all pre-boot accessibility settings/i,
  /template AVD \S+ doesn't exist/,
  /didn't finish booting/,
  /no (?:iOS simulator|Android emulator) slot freed up|no room for an? (?:iOS simulator|Android emulator) on this Mac/,
];

/** Whether a device test's failure output reads as the environment rather than the app. */
export function infraFailure(output: string): boolean {
  return INFRA_SIGNATURES.some(signature => signature.test(output));
}

export type AlarmCause = "environment" | "approach";

export interface Alarm {
  cause: AlarmCause;
  reason: string;
  /** Environment only: every run that tripped it had a failure with an infra signature (worth a retry on fresh devices). */
  infra?: boolean;
}

/**
 * The gate reason an alarm leaves. PR pursuit treats an approach alarm as the owner's (prPursuit.ts OWNER_ONLY); an
 * environment alarm (ENVIRONMENT_ALARM) goes to pursuit's judge, since broken device tests are rarely the owner's call.
 */
export const ALARM_GATE_PREFIX = "something looks badly wrong";
/** How an environment alarm's reason starts. */
export const ENVIRONMENT_ALARM = "every device test failed";

type EventRecord = { kind: string; detail?: string | null; data: EventData | null };

/** Whether a device_tests event had a failure that reads as the environment: its `infra` list, or (older events) its detail. */
function infraRun(event: EventRecord): boolean {
  if (event.data?.type !== "device_tests") return false;
  if (event.data.infra) return event.data.infra.length > 0;
  return infraFailure(event.detail ?? "");
}

/** Why the job should stop and go to the owner, or null. `events` are the job's events, newest first. */
export function alarmFor(events: EventRecord[]): Alarm | null {
  const since = events.findIndex(e => e.data?.type === "alarm");
  const recent = since === -1 ? events : events.slice(0, since);
  // Right after an environment retry, the first run on fresh devices is the evidence: the two before it were seen.
  const last = since === -1 ? null : events[since].data;
  const needed = last?.type === "alarm" && last.retry ? 1 : ALARM_DEVICE_RUNS;

  const deviceEvents = recent.filter(e => e.data?.type === "device_tests" && e.data.passed + e.data.failed.length > 0).slice(0, needed);
  const deviceRuns = deviceEvents.flatMap(e => e.data?.type === "device_tests" ? [e.data] : []);
  if (deviceRuns.length === needed && deviceRuns.every(d => d.passed === 0)) {
    const failed = [...new Set(deviceRuns.flatMap(d => d.failed))];
    const runs = needed === 1 ? "the run on fresh devices" : `the last ${needed} runs`;
    return {
      cause: "environment",
      reason: `${ENVIRONMENT_ALARM} in ${runs} (${failed.length} test${failed.length === 1 ? "" : "s"}, ` +
        `${failed.slice(0, 4).map(t => t.split("/").at(-1)).join(", ")}${failed.length > 4 ? ", …" : ""}): ` +
        "when nothing passes, the test setup or the devices are likely broken, not just the change",
      infra: deviceEvents.every(infraRun),
    };
  }

  // Newest first; the final review after CI judges a different question (blockers CI settled), so it's left out.
  const confidences = recent.flatMap(e => e.data?.type === "review" && !e.data.final ? [e.data.confidence] : []);
  if (confidences.length && confidences[0] <= ALARM_CONFIDENCE_FLOOR) {
    return { cause: "approach", reason: `the reviewer's confidence fell to ${confidences[0].toFixed(2)}: more rounds of the same approach aren't working` };
  }
  if (confidences.length >= 3) {
    const [now, before, first] = confidences;
    if (now < before && before < first && now < ALARM_FALLING_UNDER) {
      return { cause: "approach", reason: `the reviewer's confidence fell on each of the last two reviews (${[first, before, now].map(c => c.toFixed(2)).join(" → ")})` };
    }
  }
  return null;
}

/**
 * Whether an alarm should send the job back for another try on fresh devices instead of to the owner: an
 * environment alarm with infra signatures, while fewer than ALARM_ENV_RETRIES retries have run since the job last
 * went to the owner. Returns the retry's number and how long it waits, or null.
 */
export function environmentRetry(alarm: Alarm, events: EventRecord[]): { attempt: number; delayMs: number } | null {
  if (alarm.cause !== "environment" || !alarm.infra) return null;
  let done = 0;
  for (const e of events) {
    if (e.data?.type !== "alarm") continue;
    // An alarm that went to the owner ends the count: their note gives the job a fresh start.
    if (!e.data.retry) break;
    done++;
  }
  if (done >= ALARM_ENV_RETRIES) return null;
  return { attempt: done + 1, delayMs: ALARM_ENV_RETRY_MS[Math.min(done, ALARM_ENV_RETRY_MS.length - 1)] };
}

/** The job card's line when an environment alarm retries instead of stopping. */
export function retryNotice(alarm: Alarm, retry: { attempt: number; delayMs: number }): string {
  return `🔁 ${alarm.reason}.
The failures look like the devices or the Mac, not the change, so isobot tries again on fresh devices in ` +
    `${Math.round(retry.delayMs / 60_000)} minutes (retry ${retry.attempt} of ${ALARM_ENV_RETRIES}), keeping the builder's commit, instead of handing it to you.`;
}

/** The one notice on the job card when the alarm trips. */
export function alarmNotice(alarm: Alarm): string {
  const where = alarm.cause === "environment"
    ? "This looks like the environment (the device tests or the devices they run on), not something another code round fixes."
    : "This looks like the approach: another round of the same won't fix it.";
  return `🚨 isobot stopped this build: ${alarm.reason}.\n${where}\nThe PR stays with you, and PR pursuit leaves it alone. A note sends it back to work with a fresh start.`;
}
