/**
 * The leader's duties, and which lane leads each (docs/runner.md#lanes).
 *
 * Every duty that must run once across all runners has a name here. A duty named in `cloudDuties`
 * (runner/config/isobot.json) runs in the `cloud` lane, which the always-on control container leads while it's
 * up; every other duty runs in `main`, as before. Moving a duty is a one-line config change, so they move one at
 * a time and move back the same way.
 *
 * Some duties need a Mac and can never move: their `mac` says why. The config loader refuses them in
 * `cloudDuties`.
 */
import type { Lane } from "./leader.js";

export interface DutyInfo {
  /** What it does, for `runner doctor` and the config error. */
  what: string;
  /** Why it can only run on a Mac, if it can't run in the control container. */
  mac?: string;
}

export const DUTIES = {
  triage: { what: "triage of GitHub, Discord, Vox, email and App Store reviews" },
  chat: { what: "the staff chat and the board's agent dock" },
  board: { what: "the board's snapshot and its actions" },
  trains: { what: "release trains (TestFlight and App Store uploads)", mac: "uploads archive with xcodebuild and the Mac's signing keychain" },
  production: { what: "the weekly App Store release of a soaked TestFlight build" },
  "play-train": { what: "the Play release train" },
  content: { what: "the content train" },
  aso: { what: "the ASO train and its approvals", mac: "reads ranks with the ASO Tracker app (macOS, ~/dev/aso-tool)" },
  scrawl: { what: "Scrawl captures", mac: "bundles with the scrawl binary, which only exists for macOS" },
  handoff: { what: "the 💻 handoff into Herdr and the board's Open in Claude Code", mac: "opens conversations in Herdr and Rex on the owner's Mac" },
  analytics: { what: "App Store, sales and Play numbers" },
  crashes: { what: "the crash audit" },
  security: { what: "the security audit" },
  "failure-review": { what: "the nightly review of repeated check failures: fixes, and lessons for builders" },
  "site-audit": { what: "the weekly site audit" },
  "app-scan": { what: "the nightly scan of every app for areas it could add" },
  "e2e-nightly": { what: "the nightly e2e regression run", mac: "boots simulators and emulators on the Mac" },
  parity: { what: "the weekly iOS/Android feature parity audit" },
  growth: { what: "the growth loop: installs × proceeds per download, bets and their outcomes" },
  experiments: { what: "A/B experiments: results, decisions and new tests" },
  i18n: { what: "the nightly i18n train" },
  "job-review": { what: "the job board review" },
  outcomes: { what: "merge outcomes and the review eval" },
  artifacts: { what: "claude.ai artifacts for the board" },
  "play-rollout": { what: "Play staged rollouts" },
  "search-console": { what: "Search Console" },
  "apple-ads": { what: "Apple Ads campaigns within the weekly cap" },
  betas: { what: "beta posts" },
  reporters: { what: "updates to the people who reported a change, once it's live" },
  pricing: { what: "the pricing train" },
  "pr-sweep": { what: "the PR sweep" },
  "auto-retry": { what: "auto-retry of failed jobs" },
  "pr-pursuit": { what: "PR pursuit: held PRs back to work or closed" },
  "issue-sweep": { what: "the issue sweep: duplicates of fixed issues closed" },
  tree: { what: "Prompt Tree turns" },
} satisfies Record<string, DutyInfo>;

export type Duty = keyof typeof DUTIES;

export function isDuty(value: string): value is Duty {
  return Object.hasOwn(DUTIES, value);
}

/** The lane that leads `duty` under this config. */
export function laneOf(duty: Duty, cloudDuties: readonly string[] | undefined): Lane {
  return cloudDuties?.includes(duty) ? "cloud" : "main";
}

/** Config errors in `cloudDuties`: unknown names, and duties only a Mac can do. */
export function cloudDutyErrors(cloudDuties: unknown): string[] {
  if (cloudDuties === undefined) return [];
  if (!Array.isArray(cloudDuties) || !cloudDuties.every(d => typeof d === "string")) return ["cloudDuties must be a list of duty names"];
  const errors: string[] = [];
  for (const duty of cloudDuties as string[]) {
    if (!isDuty(duty)) errors.push(`cloudDuties: unknown duty "${duty}" (known: ${Object.keys(DUTIES).join(", ")})`);
    else if ((DUTIES[duty] as DutyInfo).mac) errors.push(`cloudDuties: "${duty}" needs a Mac: ${(DUTIES[duty] as DutyInfo).mac}`);
  }
  return errors;
}
