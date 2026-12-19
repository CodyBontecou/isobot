import type { GitHubApi } from "./github.js";

/**
 * The owner's App Store rule (docs/runner.md, "Phased release"): every new App Store version isobot submits goes out
 * with a 7-day phased release, turned on before it is submitted, never after approval (a released version can't
 * get one). It counts only when `asc versions phased-release view` returns a record with an id: `asc status`'s
 * `phasedRelease.configured` flag said true on 2026-11-17 while none existed, so it is never read.
 *
 * The one exception is an urgent fix the owner chose to send to everyone: the release carries urgent fixes and the
 * owner's own account put the hotfix label on its release (or ship) issue. Anything else submits phased or not at all.
 */

export interface AscResult {
  ok: boolean;
  stdout: string;
  output: string;
}

/** Runs `asc` with these arguments (it changes App Store Connect). */
export type Asc = (args: string[]) => Promise<AscResult>;

/** A step that failed, with asc's output, for the release issue. */
export class StepError extends Error {
  constructor(readonly step: string, readonly detail: string) {
    super(`${step}: ${detail}`);
  }
}

function json(text: string): { data?: unknown } | null {
  try { return JSON.parse(text) as { data?: unknown }; } catch { return null; }
}

/** The version's phased release id, or null when it has none (or asc couldn't say). */
export async function phasedReleaseId(asc: Asc, versionId: string): Promise<string | null> {
  const result = await asc(["versions", "phased-release", "view", "--version-id", versionId, "--output", "json"]).catch(() => null);
  if (!result?.ok) return null;
  const data = json(result.stdout)?.data as { id?: unknown } | { id?: unknown }[] | undefined;
  const id = Array.isArray(data) ? data[0]?.id : data?.id;
  return typeof id === "string" && id.trim() ? id : null;
}

/**
 * Turns on the version's 7-day phased release unless it has one, then reads it back. Throws a StepError when it
 * can't be confirmed, so the caller never submits without it.
 */
export async function ensurePhasedRelease(asc: Asc, versionId: string, log: string[] = []): Promise<string> {
  const existing = await phasedReleaseId(asc, versionId);
  if (existing) return existing;
  const args = ["versions", "phased-release", "create", "--version-id", versionId, "--output", "json"];
  log.push(`$ asc ${args.join(" ")}`);
  const created = await asc(args);
  if (!created.ok) throw new StepError("turn on phased release", created.output.trim().slice(-2500));
  const id = await phasedReleaseId(asc, versionId);
  // Never submit without it: once released, a version can't get a phased release.
  if (!id) throw new StepError("check phased release", "the phased release didn't show up after creating it");
  return id;
}

/**
 * Whether the owner chose to skip the phased release for this urgent release: it carries urgent fixes and the owner's
 * own account (the token's, as for `isobot:ready`) added the hotfix label to its issue. A label someone else added
 * doesn't count.
 */
export async function ownerSkipsPhased(github: Pick<GitHubApi, "labeledBy" | "viewer">, owner: string, repo: string, issue: number,
  labels: string[], hotfixLabel: string, urgent: boolean): Promise<boolean> {
  if (!urgent || !labels.some(l => l.toLowerCase() === hotfixLabel.toLowerCase())) return false;
  const by = await github.labeledBy(owner, repo, issue, hotfixLabel).catch(() => null);
  return Boolean(by) && by!.toLowerCase() === (await github.viewer()).toLowerCase();
}

export interface SubmitInput {
  appId: string;
  platform: string;
  version: string;
  buildNumber: string;
  /** False only for an urgent release the owner chose to send to everyone (ownerSkipsPhased). */
  phased: boolean;
}

/**
 * Submits an App Store version that already has its build attached (the release train's `asc publish appstore`
 * without `--submit`): finds the build and the version, turns on and confirms the phased release, then submits it
 * for App Review. Any failed step throws a StepError and nothing is submitted.
 */
export async function submitWithPhasedRelease(asc: Asc, input: SubmitInput, log: string[] = []): Promise<{ versionId: string; buildId: string; phasedId: string | null }> {
  const call = async (step: string, args: string[]): Promise<string> => {
    log.push(`$ asc ${args.join(" ").slice(0, 300)}`);
    const result = await asc(args);
    if (!result.ok) throw new StepError(step, result.output.trim().slice(-2500));
    return result.stdout;
  };
  const builds = json(await call("find the build", ["builds", "list", "--app", input.appId, "--build-number", input.buildNumber, "--platform", input.platform, "--output", "json"]));
  const buildId = (builds?.data as { id?: string }[] | undefined)?.[0]?.id;
  if (!buildId) throw new StepError("find the build", `App Store Connect has no build ${input.buildNumber}`);
  const versions = json(await call("find the version", ["versions", "list", "--app", input.appId, "--platform", input.platform, "--version", input.version, "--output", "json"]));
  const versionId = (versions?.data as { id?: string }[] | undefined)?.[0]?.id;
  if (!versionId) throw new StepError("find the version", `App Store Connect has no ${input.platform} version ${input.version}`);
  const phasedId = input.phased ? await ensurePhasedRelease(asc, versionId, log) : null;
  await call("submit for review", ["review", "submit", "--app", input.appId, "--version-id", versionId, "--build-id", buildId, "--platform", input.platform, "--confirm", "--output", "json"]);
  return { versionId, buildId, phasedId };
}
