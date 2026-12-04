# Review

How isobot reviews a change before it merges, and how it learns from merges that went wrong. The goal is the
least owner time per change that doesn't raise the bad-merge rate. Most changes should settle in one review,
merge without you when the repository allows it, and rarely come back.

Code: `runner/src/builder.ts` (reviewer, verifiers), `pipeline.ts` (the loop), `policy.ts` (the gate),
`prSecurity.ts` (security pass), `outcomes.ts` (bad merges, the breaker), `reviewEval.ts` (the eval),
`reviewMetrics.ts` (the board's Review view).

## One build

1. **Checks.** The repository's runner checks pass, or failures go back to the builder (`maxFixRounds`).
2. **Review.** A read-only reviewer judges the change and sorts what it finds:
   - **Important** (`concerns`): problems this change introduces that the builder can fix. Each names the file and
     line, and the class of bug with every place it occurs, so one round fixes all of them. Only these earn a round.
   - **Needs you** (`blockers`): what code can't settle (a real device, a product decision). They go to you.
   - **Nit**: at most five; shown on the PR, never a round, never blocking.
   - **Pre-existing**: real bugs in code the change didn't write. They don't count against it (`review.fileFollowUps`).
     With `review.autoApproveFollowUps` (default on) a fresh agent reads the code and decides each one: worth fixing →
     one approved (`isobot:ready`) "Fix pre-existing problems…" issue; a product, pricing, purchase, legal or design
     call → one `isobot:proposed` issue for the owner; not real or not worth it → dropped and listed on the job. If
     judging fails, or the change is itself a follow-up fix (no chains), everything goes to the proposal. Security
     holes never go here (the nightly audit handles old ones).

   The reviewer follows the repository's **`REVIEW.md`** (also `.github/REVIEW.md` or `docs/REVIEW.md`), read from
   the base commit, so a builder can't rewrite its own review guidance. It's a protected path.
3. **Verification.** Before Important concerns go back to the builder, `review.verifiers` fresh agents check each
   one against the code. A concern most of them reject is dropped and listed on the PR under "Concerns verifiers
   dropped". A verifier that fails keeps every concern. Verification only decides what costs a round: the merge gate
   still reads the reviewer's verdict, confidence and risk. When verifiers reject every concern, the rounds stop and
   the PR waits for you.
4. **Rounds.** The first `review.fullReviewRounds` reviews (2) see the whole change. Later ones see only what changed
   since the previous review, with the list of files the whole change touches, so a reviewer stops finding new
   things in code that was there from the start. `builder.maxReviewRounds` is 3. The last of three or more rounds asks
   the builder to step back and reconsider the approach rather than patch again. A stalled confidence also stops
   the rounds, as before.
5. **Security pass.** On a change the review would let merge, in a repository that can merge without you, a
   separate agent looks for holes the change adds (`prSecurity.ts`). With `review.security: "auto"` it runs when the
   change touches server, worker, webhook, auth, storage or manifest files, or adds lines that handle requests,
   tokens, shell, files, URLs or WebViews. `"always"` runs it on every code change; docs-only changes never get it.
   Findings at `review.securityMinSeverity` (high) or above go back to the builder as a round, and while any is
   open the merge is yours.
6. **Gate.** As before (checks, confidence, risk, protected paths, tests, trusted author, CI), plus open security
   findings and the repository's breaker.

## After the merge

Every isobot PR that merges is watched for `review.watchDays` (14) by the leader, every 6 hours
(`outcomes.ts`). It **went bad** when:

- a commit on the default branch reverts its merge commit, or a merged PR is titled `Revert "<its title>"`;
- you put the **`isobot:bad-merge`** label on the PR or its issue (isobot creates the label), or ran
  `npm run runner -- outcomes mark owner/repo#123 "what went wrong"`;
- the nightly security audit files a high or critical finding in a file the merge changed.

Then isobot posts it in the staff channel and keeps it as an **eval case** the reviewer must block from then on.
If isobot merged it by itself, the repository's **breaker** trips: automatic merges there pause for
`review.holdDays` (7) and isobot's PRs wait for you, with the reason on each. `outcomes resume owner/repo` ends the
pause early. A bad merge you merged yourself is a case but doesn't trip the breaker. Content-train merges aren't
held: content publishes under its own policy.

A merge watched to the end with nothing wrong becomes a **clean case**, which the reviewer must let through. The
newest `review.evalCleanCases` (8) are kept, so the eval also counts false alarms.

## The eval

`reviewEval.ts` replays today's reviewer on up to `review.evalMaxCases` (16) cases: bad ones first, then clean ones.
Each case is the PR's head checked out in the runner's clone, with its issue as the task and its diff. A case is
caught when the review wouldn't pass the merge gate (a change request, low confidence, high risk, or a blocker). The
score is the share decided as expected.

It runs when the reviewer's rules change (the rules hash differs from the last run's, e.g. after a merged isobot
PR edited `REVIEW_RULES`), at least every `review.evalEveryDays` (7), only when no builds are running, and on
demand with `npm run runner -- review-eval run`. Results go to the staff channel. When the rules changed and the
score dropped, the message says the change is worth undoing. Each case is one full review, so a run uses as much
of the plan as that many builds' reviews.

## Watching it

The board's **Review** view: mean reviews until a build settles, the share settled in one review and in five or
more, the share merged without you, how long PRs left to you waited, bad merges (with the guardrail rate),
what verifiers dropped, security passes, eval scores and paused repositories. The CLI has the same:
`outcomes` (watched merges, bad merges, pauses), `review-eval` (last run) and `review-eval cases`.

## Settings

The runner-wide `review` block in `runner/config/isobot.json`; every field has a default:

| Field | Default | |
| --- | --- | --- |
| `verifiers` | 1 | Fresh agents per concern check; 0 turns verification off |
| `fullReviewRounds` | 2 | Reviews that see the whole change |
| `security` | `auto` | `auto`, `always` or `off` |
| `securityMinSeverity` | `high` | Security findings at this or above block |
| `fileFollowUps` | true | File pre-existing problems as issues |
| `autoApproveFollowUps` | true | isobot decides each one: fix (approved), owner (proposed) or drop |
| `watchDays` | 14 | How long a merge is watched |
| `holdDays` | 7 | Breaker pause; 0 turns the breaker off |
| `badMergeLabel` | `isobot:bad-merge` | |
| `evalEveryDays` | 7 | 0: only when the rules change or on demand |
| `evalMaxCases` | 16 | |
| `evalCleanCases` | 8 | |

## Writing a REVIEW.md

Keep it short and specific to the repository: what failure looks like there (data that must never leave the
device, flows that must keep working offline, the purchase path), paths the reviewer can skip (generated code,
vendored libraries), and anything it keeps getting wrong. When the reviewer raises the same false concern again
and again, the fix goes here (or into a lint rule or test), not into one PR's thread.
