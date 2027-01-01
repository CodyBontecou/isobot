# Review

How isobot reviews a change before it merges, and how it learns from merges that went wrong. The goal is the
least owner time per change that doesn't raise the bad-merge rate. Most changes should settle in one review,
merge without you when the repository allows it, and rarely come back.

Code: `runner/src/builder.ts` (reviewer, verifiers), `pipeline.ts` (the loop), `policy.ts` (the gate),
`prSecurity.ts` (security pass), `outcomes.ts` (bad merges, the breaker), `reviewEval.ts` (the eval),
`reviewMetrics.ts` (the board's Review view), `tripwires.ts` (changes that came from outside).

## One build

1. **Checks.** The repository's runner checks pass, or failures go back to the builder (`maxFixRounds`), sorted first
   (`checkTriage.ts`):
   - A failure of the setup rather than the change (the relay found no Mac or emulator slot, no device was attached, a
     leftover app is signed with another key; `SETUP_SIGNATURES`) goes back to the queue for fresh devices, 15 minutes
     and then 1 hour later, keeping the builder's commit and its attempts. After two retries it goes to the builder.
   - A fix round that changed nothing and met the same error ends the fix rounds. The gate still holds the PR on the
     failed check.
   - The `checks` event keeps the error, the end of the output and `cause: "setup"`, so causes can be counted:
     `SELECT json_extract(data, '$.cause'), count(*) FROM events WHERE kind = 'checks' AND detail = 'failed' GROUP BY 1`.

   Health.md's Android check is why: 67 failures in 25 jobs (to 2027-01-01). Of the 39 on the Mac mini, none was traced
   to the change being built; the others weren't looked into.
   - A check that says a committed record of a slow device test is out of date (`evidenceRuns`, `evidenceRun.ts`) makes
     the runner run that test on the commit, on the job's device, and commit the new record: at most 4 times per build,
     with no builder round. If the test itself fails, its output goes to the builder like any failed check. The gates
     are the same: the checks run again on the new commit. See [Recorded device tests](runner.md#recorded-device-tests).
2. **Review.** A read-only reviewer judges the change and sorts what it finds:
   - **Important** (`concerns`): problems this change introduces that the builder can fix. Each names the file and
     line, and the class of bug with every place it occurs, so one round fixes all of them. Only these earn a round.
   - **Device checks** (`deviceChecks`): what running the app would confirm and reading the code can't. Ones a
     simulator or emulator can show go back to the builder as e2e tests ([Device checks](#device-checks)); ones that
     need real hardware, your own data or a store account go to you.
   - **Needs you** (`blockers`): what neither code nor a test device can settle (a product decision, a question for
     the reporter, risk from the change's size). They go to you.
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

   Rounds carry across builds of the same job: a rebuild (after a restart, another runner taking the job over, a
   pursuit round or a retry) starts from the job's last review, so its first reviewer checks what was raised instead
   of judging from scratch, and the stalled-confidence stop counts the earlier builds' reviews too (`jobHistory.ts`;
   the final review after CI isn't a round). The `maxReviewRounds` budget is still per build.

   **The alarm** (`alarm.ts`) stops a build that is going badly wrong rather than spending more rounds on it. It
   reads the job's whole history on every runner, since a restart or a pursuit round starts a new build:
   - the change's device tests had nothing passing in the last 2 runs: likely the test setup or the devices, not
     just the change (*environment*);
   - a review at confidence 0.30 or under, or confidence that fell on each of the last two reviews and is under
     0.50 (*approach*). The final review after CI doesn't count.

   An *environment* alarm whose failing runs each carry an infra signature (`restart-app failed`, `relay: …`,
   `waited … for a Mac`, `Not run: the runner couldn't build and install`, `could not verify all pre-boot
   accessibility settings`, a missing template AVD, an emulator that didn't boot, no device slot; `INFRA_SIGNATURES`)
   doesn't go to you at first. The job goes back to the queue for fresh devices, 30 minutes and then 2 hours later,
   keeping the builder's commit and without using one of its attempts; the retry runs checks, device tests and the
   review again, with no builder round. It posts one 🔁 line and records an `alarm` event with `retry`. After a retry
   the first run on fresh devices is enough evidence: nothing passing again, on infra signatures, retries (2 retries at most), then the alarm
   goes to you as below. Failures that read as the app (an element never showed up) go to you as before.
   vox.md#415 (2026-12-08), a gate:merge PR handed over for one `restart-app failed`, is why.

   Otherwise it records an `alarm` event and posts one 🚨 notice saying what looks wrong and which of the two it looks like.
   No more rounds: the PR is pushed and the gate holds it ("something looks badly wrong: …"). PR pursuit's judge
   then decides: fix the tests or their setup, try a materially different approach, close it, or (for a product
   call) leave it to you. A note from you sends it back to work, and evidence from before the alarm doesn't count
   again. vox.md#385 (2026-12-06), 8 rounds with every device test failing and confidence ending at 0.20, is why.
5. **Security pass.** On a change the review would let merge, in a repository that can merge without you, a
   separate agent looks for holes the change adds (`prSecurity.ts`). With `review.security: "auto"` it runs when the
   change touches server, worker, webhook, auth, storage or manifest files, or adds lines that handle requests,
   tokens, shell, files, URLs or WebViews. `"always"` runs it on every code change; docs-only changes never get it.
   Findings at `review.securityMinSeverity` (high) or above go back to the builder as a round, and while any is
   open the merge is yours.
6. **Gate.** As before (checks, confidence, risk, protected paths, tests, trusted author, CI), plus open security
   findings and the repository's breaker.
7. **Final review, after CI** (repositories with `requireCi`). A review before the push can't see GitHub CI, so it
   isn't the last word there:
   - The reviewer is told CI runs next and is waited for, so it doesn't mark a change down for tests only CI runs
     (an e2e or visual suite) and never makes "CI must pass" a blocker.
   - The gate before CI leaves an approval's confidence, risk and blockers to the final review, as long as it has no
     open concerns. A change request or open concerns still go to you right away, with the score among the reasons.
   - Once CI passes on the reviewed commit, a fresh reviewer gets the change, each CI job's result and the earlier
     review. It decides each earlier blocker again: one CI settled is left out, one it didn't is listed again. Its
     verdict replaces the earlier one, and the gate runs again on it: it merges, or the PR goes to you with its
     reasons. **Any blocker the final review lists goes to you, whatever the score**, so a blocker is cleared only
     by a reviewer that saw CI and dropped it. Failed or missing CI goes to you without a final review. A merge
     GitHub refused and retries doesn't review again.

   - **An approval at 0.90 or higher with no blockers is final once CI passes** (`FINAL_REVIEW_SKIP_CONFIDENCE`):
     no second reviewer, the gate runs on the earlier review, and the job's log says "final review skipped". It
     saved ~45 s on a one-line fix that approved at 0.93 and again at 0.96 (owner's decision, 2026-12-07).

   Every other PR in such a repository gets one: one more reviewer call, after CI and outside the build slot. It
   came from a dependency update that approved at 0.78 "until the CI e2e run passes", went to the owner, and sat
   there after CI passed.

## Changes that came from outside

isobot merges some work that started as someone else's words without you: a Discord message, an email, an App Store
review or a stranger's GitHub issue that triage approved as small (`autoApprove`), and a stranger's issue that isobot
replaced with its own proposal. Such a message can be written to steer the models. Triage has no tools and the
builder only sees isobot's spec, but the spec is still model output, and the reviewer and the security pass are
models too. So the gate adds two things that a crafted message can't talk its way past (`runner/src/tripwires.ts`):

1. **Outside-change checks.** Fixed code reads the diff for what a harmful change needs, and nothing else decides
   which of these it finds:
   - a host the change adds (`https://…`, `wss://…`), except well-known ones (`www.w3.org`, store links…) and reserved
     test domains;
   - dependency files and lockfiles; entitlements, `Info.plist`, privacy manifests and Android manifests; CI, build
     and deploy config (`.github/`, Fastlane, EAS, Wrangler, Vercel, `.env`…); files about sign-in, secrets or
     purchases (by name: auth, oauth, token, keychain, purchase, paywall, storekit, billing, subscription…);
   - added code that makes network calls, reads secrets or the keychain, runs code (`eval`, `child_process`,
     `evaluateJavaScript`…), asks for a permission, changes Xcode signing or capabilities, or carries an encoded blob.

   Line checks count what the change adds on net, so moving code around trips nothing. Tests, docs, translations and
   store listings don't count. A false alarm only costs a second review.
2. **A second reviewer** when a check trips: a model from another family (`outside.reviewModel`, on OpenRouter with
   `OPENROUTER_API_KEY`). It gets the diff, the checks that tripped and isobot's spec, **never the outsider's
   message**, and is told to clear the change only if every flagged part is needed for the spec and harmless. It is
   asked once per commit; the answer is in the job's timeline and the job thread.
   - It clears it: the change merges as usual.
   - It doesn't: the PR goes to you with its concerns. PR pursuit leaves it to you.
   - It can't be reached: the merge waits an hour and asks again; after 6 failures it goes to you.
   - No key, or a diff too large for it: the PR goes to you.

A per-repository cap keeps a flood of crafted messages from stacking changes: at most `outside.mergesPerDay`
outside-originated changes (3) merge on their own in 24 hours. The rest wait for the window, then merge without you.

What counts as outside: triage's Discord, email, App Store and GitHub sources (even though isobot opens those issues
on your account), issues labelled `from-discord-dm`, any issue whose author isn't you or in `trustedAuthors`, and
[failure review](runner.md#failure-review) fixes whose evidence includes such work.
Your own issues, Vox.md notes, Scrawl, chat, crash and security findings, the trains and isobot's follow-ups aren't.

Releases already keep outside changes from reaching everyone at once: only you or the crash audit's live-app crashes
add `isobot:hotfix`, so they ship with the daily TestFlight train and the weekly App Store release (48 hours of beta,
then a 7-day phased release), and `onShip` still waits for your `isobot:ship`.

## Device checks

Before device checks, "only a real device can confirm this" was a blocker, so the PR waited for you even when a job
simulator could have shown it (`runner/src/deviceChecks.ts`, `pipeline.ts`).

1. The reviewer lists each device check as a claim with a platform (`ios`, `android`, `web`) and `physical`: true when
   it needs real hardware (camera, a real HealthKit history, real iCloud sync, push), your own data or account, or a
   store purchase.
2. **Device round.** Checks that aren't physical, on a platform the repository's `devices` give the job, go back to
   the builder: one argent e2e test per check in `.argent/e2e/<name>.yaml`, with a `requires:` platform and a check
   step for each claim, run on its own job device until it passes. Each test gets the app into its state by itself
   on a fresh install (no onboarding or system folder picker left to a person); where the app can't, the builder
   adds a debug-only launch argument for it. A device round happens with or without a review
   round (it rides along with one when there are concerns too) and has its own budget, `review.deviceRounds` (2).
   A round after a review that runs out of builder time (a review or device round) doesn't fail the job: its
   half-made edits are dropped, the commit the review saw stands, no more rounds start, and the gate decides on that
   review. What the round was addressing is unverified, so the PR is left to you (or PR pursuit), never merged
   on its own (event `round_timeout`). whereday#179 failed twice, each
   time in the device round right after an approval, and lost the approved work both times.
3. **The runner's run.** Before every review of a new commit, the runner runs the e2e tests the change adds or edits
   itself: `argent e2e run <test> --platform <p> --device "$ISOBOT_IOS_SIMULATOR"` (or `$ANDROID_SERIAL`) under the
   check sandbox, with only that platform's device held. The reviewer gets the results as the runner's evidence, not
   the builder's account, reads each test to judge whether it really checks the claim, and drops checks it settles.
   A cloud build (`executor: "cloudflare"` with `macRelay`) runs them on a Mac through the relay instead: the test
   comes from the commit, and it runs in the Mac's check sandbox on the job's relay devices, the ones the builder
   installed the app on. Failure evidence stays in that Mac's checkout of the job (`.isobot-e2e`).
4. **Refused tests.** Without `argent link`, argent's tool-server runs `script:` steps outside the sandbox, and
   `run:` fragments and `e2e-execute` reach other files. The runner refuses tests with any of these, or with a device
   id, and says so; test names must be argent-safe (`[A-Za-z0-9_-]`). Tests for a physical phone, named
   `ios-device-*.yaml` (argent's `requires:` can't say "physical device"), are refused too: job devices are
   simulators. Refused tests are reported as not run, never as failures, so they don't count toward the alarm. At most 6 tests run per review, 10 minutes each.
5. **What's left.** The PR lists the runner's runs and any device checks still open under **Device checks for you**,
   with the command that runs the change's iOS tests on your phone (`argent e2e run … --device "$(myphone id)"`).
   Physical devices are never used by the runner.

Web checks (`platform: web`) stay with you for now: the website repositories have no job devices.

`npm run runner -- verify <repo#n>…` sends a PR that was left for you through this: it notes the issue, which queues
a revision (merge main, review again), and that review's device checks get device rounds.

## Nightly e2e

A PR's device round runs only the tests that PR adds or edits, so a change that breaks an older test isn't seen until
someone runs it. The nightly run fills that gap (`runner/src/nightlyE2e.ts`): once a night, each repository with
`e2eNightly.enabled` gets its whole `.argent/e2e` suite run on `main`. It is off by default.

1. **When.** At the repository's `hour` (local, default 3). It may start up to 4 hours later when another repository's
   run is still going (one at a time, since they share the devices); after that the night is missed. Stagger the
   hours of repositories with long suites. The leader runs it (`e2e-nightly` duty, Mac only).
2. **Devices.** The runner's own job devices, leased as `isobot-nightly-<repo>` through the same `deviceBudget` and
   `devicepool check-boot --class background` gate as builds: it counts against the background share, never shuts
   down anyone's device and yields to an interactive session waiting for one. A platform that gets no slot within
   `deviceWaitMinutes` (30) sits the night out: the feed says so, the issue is left as it was, and the next night
   tries again. Physical devices are never used.
3. **Setup.** A fresh device has no app, so the repository's `setup` commands (isobot config, per platform) build
   `main` and install it, in the checkout under the check sandbox with `$ISOBOT_IOS_SIMULATOR` / `$ANDROID_SERIAL`.
   A failed setup counts as a failure and that platform's tests don't run. Keep build output inside the checkout (`-derivedDataPath
   .derived/nightly`): the checkout is deleted after the run, while Xcode's default DerivedData would keep a new
   folder for every night's checkout path. All tests share that install, so `beforeEach` (same shape) runs before
   every test: use it to clear the app's data (`argent run clear-app-data`), or one test's leftovers fail the next.
   One that fails is logged and the test still runs.
4. **Tests.** Every test under `.argent/e2e` (nested folders too, not `fixtures/` or `suite.config.yaml`) whose
   `requires:` names one of the run's platforms, each on its own, exactly as a PR's: `argent e2e run <test>
   --platform <p> --device "$ISOBOT_IOS_SIMULATOR"` under the check sandbox, with the same refusals (`script:` steps,
   `run:` fragments, `e2e-execute`, device ids). A refused test is listed, not failed. Tests for other targets
   (chromium, macos) are left out, and so are those named in `skip` (file names without `.yaml`, `*` matches any part):
   the ones a fresh simulator can never pass, such as those that need a physical phone or a paired Mac. Each test gets `testTimeoutMinutes` (10); tests not reached within `maxMinutes`
   (180, setup included) are listed as not run.
5. **Results.** A night with failures opens one issue per repository labelled `e2e-nightly` (or updates the open one:
   new title and body, plus a comment when the set of failing tests changed). It lists each failure with its output
   tail and the commands that reproduce it on your own simulator or emulator. The first night where every test that
   ran passed (none skipped or cut off) comments and closes it. Triage leaves the issue alone; add `isobot:ready` to
   have isobot build a fix. Each night posts one line to the staff channel and records an `e2e_nightly` event.
   Failure screenshots stay on the runner Mac under the temp directory (`isobot-e2e-nightly/<owner>-<repo>/<night>`,
   the last 7 nights), outside the checkout; the feed line names the folder.

```json
"codybontecou/health-md": {
  "e2eNightly": {
    "enabled": true,
    "platforms": ["ios"],
    "hour": 3,
    "testTimeoutMinutes": 10,
    "maxMinutes": 180,
    "deviceWaitMinutes": 30,
    "setup": {
      "ios": ["xcodebuild build -project … -scheme … -configuration Debug -destination \"id=$ISOBOT_IOS_SIMULATOR\" -derivedDataPath .derived/nightly",
              "xcrun simctl install \"$ISOBOT_IOS_SIMULATOR\" .derived/nightly/Build/Products/Debug-iphonesimulator/….app"]
    },
    "beforeEach": {
      "ios": ["argent run clear-app-data --udid \"$ISOBOT_IOS_SIMULATOR\" --bundleId …"]
    }
  }
}
```

`npm run runner -- e2e-nightly run <owner/repo>` runs a night now (same devices, same issue); `e2e-nightly` prints
each repository's last night.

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
| `deviceRounds` | 2 | Device rounds per build; 0 sends every device check to you |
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

The `outside` block (changes that came from outside):

| Field | Default | |
| --- | --- | --- |
| `reviewModel` | `openai/gpt-6.2-sol` | The second reviewer's OpenRouter model; pick another family than the builder's |
| `mergesPerDay` | 3 | Outside-originated merges per repository in 24 hours; 0: they all go to you |

## Writing a REVIEW.md

Keep it short and specific to the repository: what failure looks like there (data that must never leave the
device, flows that must keep working offline, the purchase path), paths the reviewer can skip (generated code,
vendored libraries), and anything it keeps getting wrong. When the reviewer raises the same false concern again
and again, the fix goes here (or into a lint rule or test), not into one PR's thread.
