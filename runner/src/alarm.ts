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
 */

/** Device-test runs in a row with nothing passing that trip the alarm. */
export const ALARM_DEVICE_RUNS = 2;
/** A review at or under this confidence trips the alarm on its own. */
export const ALARM_CONFIDENCE_FLOOR = 0.3;
/** Confidence that fell on each of the last two reviews trips the alarm once under this. */
export const ALARM_FALLING_UNDER = 0.5;
/** How many of the job's events the alarm reads. */
export const ALARM_EVENTS = 300;

export type AlarmCause = "environment" | "approach";

export interface Alarm {
  cause: AlarmCause;
  reason: string;
}

/** The gate reason an alarm leaves; PR pursuit treats it as the owner's (prPursuit.ts OWNER_ONLY). */
export const ALARM_GATE_PREFIX = "something looks badly wrong";

type EventRecord = { kind: string; data: EventData | null };

/** Why the job should stop and go to the owner, or null. `events` are the job's events, newest first. */
export function alarmFor(events: EventRecord[]): Alarm | null {
  const since = events.findIndex(e => e.data?.type === "alarm");
  const recent = since === -1 ? events : events.slice(0, since);

  const deviceRuns = recent.flatMap(e => e.data?.type === "device_tests" ? [e.data] : [])
    .filter(d => d.passed + d.failed.length > 0)
    .slice(0, ALARM_DEVICE_RUNS);
  if (deviceRuns.length === ALARM_DEVICE_RUNS && deviceRuns.every(d => d.passed === 0)) {
    const failed = [...new Set(deviceRuns.flatMap(d => d.failed))];
    return {
      cause: "environment",
      reason: `every device test failed in the last ${ALARM_DEVICE_RUNS} runs (${failed.length} test${failed.length === 1 ? "" : "s"}, ` +
        `${failed.slice(0, 4).map(t => t.split("/").at(-1)).join(", ")}${failed.length > 4 ? ", …" : ""}): ` +
        "when nothing passes, the test setup or the devices are likely broken, not just the change",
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

/** The one notice on the job card when the alarm trips. */
export function alarmNotice(alarm: Alarm): string {
  const where = alarm.cause === "environment"
    ? "This looks like the environment (the device tests or the devices they run on), not something another code round fixes."
    : "This looks like the approach: another round of the same won't fix it.";
  return `🚨 isobot stopped this build: ${alarm.reason}.\n${where}\nThe PR stays with you, and PR pursuit leaves it alone. A note sends it back to work with a fresh start.`;
}
