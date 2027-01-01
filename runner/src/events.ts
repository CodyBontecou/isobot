/**
 * Typed data carried by runner events (the `data` column of the events table), so tools can read a job's
 * history without parsing prose. Each type has a version `v`: change a shape by adding a new version, and keep
 * readers accepting the old ones, because the table keeps every event ever written.
 */
export type EventData =
  | { type: "state"; v: 1; from: string | null; to: string }
  | { type: "builder"; v: 1; round: string; ok: boolean }
  // `error`, `output` and `cause` (checkTriage.ts) were added later: the failed check's telling line, the end of its
  // output, and "setup" when it reads as the devices or the Mac rather than the change.
  | { type: "checks"; v: 1; passed: boolean; failed: string[]; error?: string; output?: string; cause?: "setup" }
  // A check that failed on its setup went back to the queue for fresh devices, without a builder round.
  | { type: "check_retry"; v: 1; attempt: number; reason: string }
  // A fix round changed nothing and met the same error, so the fix rounds ended.
  /** The runner reran a slow device test whose committed record was out of date (evidenceRun.ts). */
  | { type: "evidence_run"; v: 1; name: string; passed: boolean; minutes: number }
  | { type: "check_stuck"; v: 1; round: number; reason: string }
  // concerns and blockers were added later, so older review events lack them.
  // nits, preExisting and incremental came later still (docs/review.md).
  | { type: "review"; v: 1; round: number; verdict: "approve" | "request_changes"; confidence: number; risk: string; concerns?: string[]; blockers?: string[]; nits?: string[]; preExisting?: string[]; incremental?: boolean; deviceChecks?: number; final?: boolean }
  // The runner ran the change's e2e tests on the job's devices before a review (deviceChecks.ts).
  // `infra` (added later): failed tests whose output reads as the devices or the Mac, not the app (alarm.ts INFRA_SIGNATURES).
  | { type: "device_tests"; v: 1; passed: number; failed: string[]; refused: string[]; infra?: string[] }
  // Verifiers checked a review's concerns before a builder round (Pipeline.verifyConcerns).
  | { type: "verify"; v: 1; checked: number; rejected: number; verifiers: number }
  // The per-change security pass (prSecurity.ts).
  | { type: "security_review"; v: 1; findings: number; blocking: number; severities: string[] }
  // A finding the nightly security audit filed (security.ts), so a merge that touched its files can be linked to it.
  | { type: "finding"; v: 1; source: "security"; repo: string; files: string[]; severity: string; url: string }
  // A merged change went bad (outcomes.ts): reverted, labelled by the owner, or a security finding in its files.
  | { type: "bad_merge"; v: 1; repo: string; pr: number; kind: "reverted" | "labelled" | "security"; by: "isobot" | "owner"; evidence: string; held: boolean }
  | { type: "pr"; v: 1; number: number; files: number; lines: number }
  | { type: "ci"; v: 1; state: string; waitedMinutes: number }
  // GitHub CI failed and isobot read its errors (ciErrors.ts): a builder round to fix them, or the failed jobs run again
  // because only the CI machine failed. `key` is the same while the same errors keep coming back.
  | { type: "ci_fix"; v: 1; action: "fix" | "rerun"; round: number; sha: string; jobs: string[]; key: string }
  | { type: "gate"; v: 1; merge: boolean; reasons: string[] }
  // The build went badly wrong and stopped spending rounds; the PR went to the owner (alarm.ts).
  // `retry` (added later): instead of going to the owner, the job was put back for retry `retry` on fresh devices.
  | { type: "alarm"; v: 1; cause: "environment" | "approach"; reason: string; retry?: number }
  | { type: "blocked"; v: 1; on: string[] }
  // Content the gates refused, closed instead of left for the owner (Pipeline.drop).
  | { type: "dropped"; v: 1; reasons: string[] }
  // The builder found the issue already done on the default branch; it closed as completed (Pipeline.closeAlreadyDone).
  | { type: "already_done"; v: 1 }
  | { type: "duplicate"; v: 1; of: number }
  // Job devices that stopped mid-job and were booted again before checks (DeviceLease.revive).
  | { type: "devices_revived"; v: 1; devices: string[] }
  // GitHub refused a merge for a race (a required check not reported yet, a base that just moved); isobot waits for CI and tries again (Pipeline.retryRefusedMerge).
  | { type: "merge_retry"; v: 1; pr: number; attempt: number; reason: string }
  // An outside-originated change tripped the outside-change checks; a second reviewer from another model family judged it (tripwires.ts).
  | { type: "second_opinion"; v: 1; approve: boolean; model: string; summary: string; concerns: string[]; cost: number | null; tripwires: number }
  | { type: "second_opinion_failed"; v: 1; attempt: number; reason: string }
  /** The owner opened a Claude Code conversation about the job from the queue (claudeTab.ts); `sessionId` resumes it. */
  | { type: "claude_session"; v: 1; sessionId: string; mode: "fork" | "new" | "resume"; cwd: string }
  // The fast path took a dependency bump (fastLand.ts): no builder, review or device tests; GitHub CI on `sha` decides.
  | { type: "fast_land"; v: 1; sha: string; bumps: { name: string; from: string; to: string }[] }
  // The fast path let go of the job (a conflict, CI not passing); the full path takes it from here.
  | { type: "fast_land_fallback"; v: 1; reason: string }
  // One timed step of a release train's ship (train.ts shipSteps, then the archive and upload), for measuring where a ship's time goes.
  // `skipped`: the release gate didn't need to run, and why (gate.ts gateDecision).
  | { type: "train_step"; v: 1; repo: string; version: string; build: string; step: string; ok: boolean; ms: number; skipped?: string }
  | { type: "claim"; v: 1; runner: string; outcome: "won" | "lost" | "held_elsewhere" | "adopted" | "superseded" | "handed_back"; holder?: string }
  // One Claude call's usage (budget.ts Budget.record). Its job is in `jobId`, not the event's job, so calls don't crowd the job's timeline.
  | { type: "usage"; v: 1; call: string; engine: "claude"; model: string | null; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number; jobId?: string; repo?: string; duty?: string; severity?: string };

export type EventType = EventData["type"];

/** One line for a timeline, from an event's typed data, or its prose when it has none (older events). */
export function describeEvent(kind: string, detail: string | null, data: EventData | null): string {
  if (!data) return detail ? `${kind}: ${firstLine(detail)}` : kind;
  switch (data.type) {
    case "state": return `${data.from ?? "new"} → ${data.to}${detail ? ` (${firstLine(detail)})` : ""}`;
    case "builder": return `builder ${data.round}${data.ok ? "" : " (did not finish cleanly)"}`;
    case "checks": return data.passed ? "checks passed" : `checks failed${data.cause ? ` on their ${data.cause}` : ""}: ${data.failed.join(", ") || "(unknown)"}${data.error ? ` (${data.error})` : ""}`;
    case "check_retry": return `🔁 check retry ${data.attempt} on fresh devices: ${firstLine(data.reason)}`;
    case "evidence_run": return `🧪 ${data.name} ${data.passed ? "passed; its record is renewed" : "failed"} (${data.minutes} min)`;
    case "check_stuck": return `fix rounds ended after round ${data.round}: nothing changed and the same error came back (${firstLine(data.reason)})`;
    case "review": return `review ${data.final ? "after CI" : data.round}: ${data.verdict} · confidence ${data.confidence.toFixed(2)} · risk ${data.risk}${data.blockers?.length ? ` · ${data.blockers.length} for you` : ""}`;
    case "finding": return `${data.source} finding (${data.severity}) in ${data.repo}: ${data.files.slice(0, 3).join(", ")}`;
    case "device_tests": return `device tests: ${data.passed} passed${data.failed.length ? `, failed ${data.failed.join(", ")}` : ""}${data.refused.length ? `, refused ${data.refused.join(", ")}` : ""}`;
    case "verify": return `verifiers dropped ${data.rejected} of ${data.checked} concerns`;
    case "security_review": return `security pass: ${data.findings} findings, ${data.blocking} blocking`;
    case "bad_merge": return `bad merge: ${data.repo}#${data.pr} ${data.kind} (${data.evidence})${data.held ? "; automatic merges paused" : ""}`;
    case "pr": return `PR #${data.number} (${data.files} files, ${data.lines} lines)`;
    case "ci": return `CI ${data.state} after ${data.waitedMinutes} min`;
    case "ci_fix": return data.action === "rerun" ? `CI machine failed, running again: ${data.jobs.join(", ")}` : `fixing CI, round ${data.round}: ${data.jobs.join(", ")}`;
    case "gate": return data.merge ? "gate: merge" : `gate: left to you (${data.reasons.join("; ")})`;
    case "alarm": return data.retry ? `🔁 environment retry ${data.retry} on fresh devices: ${firstLine(data.reason)}` : `🚨 stopped (${data.cause}): ${firstLine(data.reason)}`;
    case "blocked": return `waiting on ${data.on.join(", ")}`;
    case "dropped": return `dropped: ${data.reasons.join("; ")}`;
    case "already_done": return "already done on the default branch: closed";
    case "duplicate": return `duplicate of #${data.of}: closed`;
    case "second_opinion": return `Second reviewer (${data.model}) ${data.approve ? "cleared" : "didn't clear"} the outside-change checks (${data.tripwires} found): ${firstLine(data.summary)}`;
    case "second_opinion_failed": return `Second reviewer unavailable, try ${data.attempt} (${firstLine(data.reason)})`;
    case "merge_retry": return `GitHub refused merging PR #${data.pr} for now (${firstLine(data.reason)}); retry ${data.attempt}`;
    case "devices_revived": return `devices booted again: ${data.devices.join("; ")}`;
    case "usage": return `${data.call}${data.duty ? ` (${data.duty})` : ""}: ${data.model ?? "claude"}, ${data.inputTokens + data.cacheReadTokens + data.cacheWriteTokens} in / ${data.outputTokens} out, $${data.costUsd.toFixed(2)}`;
    case "claude_session": return `${data.mode === "resume" ? "you resumed your Claude Code conversation" : data.mode === "fork" ? "you opened the builder's session (forked) in Claude Code" : "you opened a new Claude Code conversation"} in ${data.cwd}`;
    case "fast_land": return `⚡ fast path: ${data.bumps.length} patch/minor update${data.bumps.length === 1 ? "" : "s"}, waiting for GitHub CI on ${data.sha.slice(0, 12)}`;
    case "fast_land_fallback": return `⚡ fast path let go: ${firstLine(data.reason)}; full path from here`;
    case "train_step": return `${data.repo} ${data.version} (${data.build}) ${data.step} ${data.skipped ? `skipped: ${data.skipped}` : `${data.ok ? "ok" : "failed"} in ${(data.ms / 1000).toFixed(0)}s`}`;
    case "claim": return `claim ${data.outcome.replaceAll("_", " ")} by ${data.runner}${data.holder ? ` (held by ${data.holder})` : ""}`;
  }
}

function firstLine(text: string): string {
  return text.split("\n")[0].slice(0, 160);
}
