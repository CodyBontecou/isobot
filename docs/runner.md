# isobot runner

The runner is isobot's always-on worker. It claims approved GitHub issues,
builds them with Claude Code in isolated git worktrees, verifies and reviews the
result, opens a PR, merges when policy allows, runs release steps, and triages
new Discord, GitHub, email and App Store review activity into proposals. Design:
[architecture.md](architecture.md).

## What happens to an issue

1. You add `isobot:ready` (or create a ticket with `@isobot` in Discord).
2. Within a minute the runner swaps it to `isobot:building` and comments, and queues it; queued work starts in
   [priority order](#priority-order). The comment carries
   the runner's claim lease (see [Two runners](#two-runners)). If the issue says it waits on
   others (see [Dependencies](#dependencies)), it stays claimed and builds once they're closed.
3. A Claude Code builder implements it on `isobot/<number>-<slug>` in a throwaway
   clone and commits. Its rules (`BUILDER_RULES`, builder.ts) include measuring first: a task about speed is timed
   before and after the change, and both numbers go in its summary and so in the PR.
4. The runner runs the repo's `checks`. Failures go back to the builder
   (up to `maxFixRounds`; setup failures retry on fresh devices first, see [review](review.md#one-build)).
5. A separate read-only Claude Code reviewer judges the diff, following the repo's
   `REVIEW.md`. Its Important concerns are checked by a verifier, then go back to the
   builder (up to `maxReviewRounds`); nits and pre-existing problems never cost a round.
   When the repo can merge, so does an approval that misses the merge bar (confidence
   below `minReviewConfidence`, or high risk): the builder gets the reviewer's concerns
   and another round, sharing the same `maxReviewRounds` budget. Changes that could merge
   without you and touch an attack surface get a security pass too. See [review.md](review.md).
6. The runner pushes and opens a PR with the summary, check results and review. The Summary is the builder's
   first summary, or the [PR description it wrote](#the-builders-pr-description) when it wrote one.
7. If every gate passes and the repo's autonomy is `merge`, it waits for GitHub
   CI, re-checks the gates, and squash-merges exactly the reviewed commit.
   Otherwise it labels `isobot:review` and explains why. The CI wait is a follow-up
   (below), so the build slot goes to the next job while CI runs.
8. After a merge (by isobot or by you): `release.onMerge` commands run, beside the loop, so a slow deploy
   never holds up the heartbeat, the board or new claims. One repo's releases run one at a time, in the order
   its merges were seen (an older deploy never lands after a newer one); different repos release in parallel.
   A self-update restart waits for running releases. If the repo has `release.onShip`, the issue waits for you
   to add `isobot:ship`.

Add `isobot:stop` at any time to stop. A failed issue gets `isobot:failed` and
a comment. To retry, reply `retry` (or "try again") in the job's Discord thread or on
the issue, run `npm run runner -- retry time.md#12`, or add `isobot:ready` again. On a pull request isobot is landing (a job keyed by the PR itself), retry and auto-retry add `isobot:land`
instead: discovery reads `isobot:ready` on issues only. It never claims a train's ship or release issue (App Store or Google Play; recognised by the heading the train writes at the top of its body): there `isobot:ready` is the train's go-ahead to ship at once, not a build.

## Setup on a Mac

```sh
npm ci --prefix runner
mkdir -p ~/Library/Application\ Support/isobot
cp runner/runner.env.example ~/Library/Application\ Support/isobot/runner.env
# fill in runner.env, then:
npm run runner -- doctor     # checks Claude Code, GitHub, Pi
npm run runner -- setup      # creates the isobot labels in each repo
npm run runner -- triage     # optional: one triage pass now
runner/launchd/install.sh    # run forever under launchd
```

The first triage pass of each source only records where to start, so isobot
doesn't propose your whole backlog.

## Operating it

| Command (`node runner/dist/main.js …` or `npm run runner -- …`) | Does |
| --- | --- |
| `status` | Whether the runner is alive (heartbeat), what it's building, pauses, recent jobs |
| `queue [--json \| --watch [seconds]]` | What's building, queued (in start order), waiting on CI or review, and failed in the last 48 h, on every runner. `--watch` redraws it and reports to the terminal tab ([in Rex](#the-queue-in-rex)) |
| `managed scan <owner/repo> [--json] [--test]` | What isobot can work out about an app, and what each area still needs ([Managed apps](#managed-apps)) |
| `managed [--json \| --watch [seconds]]` | Every app and site isobot manages, by area, with what needs you ([Managed apps](#managed-apps)) |
| `job <approve \| stop \| retry \| dismiss> <repo#n>` | The board's task buttons from the terminal: the same label change, on the job's timeline |
| `pause` / `resume` | Stop or restart claiming new work |
| `drain [minutes]` | Pause, then wait for running builds to finish (default 15 min); exits 3 if some still run |
| `handback` | With the runner stopped: give up this Mac's claims now, so another runner takes them over on its next pass |
| `once` | Build whatever is approved right now, then exit |
| `triage` | One triage pass, printed as JSON |
| `decisions [--days n] [--json]` | How the [decision model](#decision-model) agrees with isobot: severities it decided or left to Haiku, its shadow triage and auto-retry answers against what happened |
| `doctor` | Configuration, connectivity, sandbox and heartbeat checks |
| `say <repo#n> <text>` | Send isobot a note about a job, as if you'd replied in its Discord thread |
| `verify <repo#n>…` | Re-check open PRs that were left for you: their device checks become e2e tests the runner runs on job devices ([review.md](review.md#device-checks)) |
| `retry <repo#n> [note]` | Build an issue again (failed, merged, closed or stopped job, or one never built), optionally with a note for the builder |
| `inspect [repo#n] [--follow] [--json]` | Timeline of what isobot did, across jobs or for one, and what it will check next. `--follow` keeps printing new events |
| `grants [repo]` | Who may approve, stop, merge, chat and hand off, and each repo's merge rules, gathered from config and `runner.env` |
| `cloud-smoke <repo> [--checks]` | One real build in a Cloudflare build sandbox, never pushed ([cloud builds](cloud-builds.md)) |
| `aso <repo> snapshot \| report \| research [--dry-run]` | Read an app's ASO Tracker board, post its weekly rank report now, or draft and measure a listing proposal ([ASO train](aso.md)) |
| `aso <repo> pending \| approve \| reject \| apply` | Show, approve or dismiss an app's latest listing proposal, or write an approved one to App Store Connect now ([ASO train](aso.md#applying-a-proposal)) |
| `pricing [<repo \| package>] [status \| snapshot \| decide [--dry-run] \| revert \| pause \| resume]` | Each app's prices, bounds and changes; read the stores now; run a decision now; undo the newest change; or stop and restart decisions ([pricing train](pricing.md)) |
| `apple-ads [status \| run [--dry-run] \| report \| pause <id> \| enable <id>]` | [Apple Ads](apple-ads.md): campaigns and the cap; make or preview today's changes; the weekly report; pause or enable a campaign (cap-checked) |
| `search-console [run]` | Each [Search Console](search-console.md) entry and whether it's done; `run` reconciles every entry now |
| `prs [preview \| sweep]` | The last [PR sweep](#pull-request-sweep); `preview` sweeps now and changes nothing, `sweep` sweeps now |
| `ci <repo#pr \| run URL>` | The errors behind a PR's failing GitHub CI, or an Actions run's, as a builder gets them. Changes nothing |
| `release <repo#n>` | Run a merged job's `release.onMerge` again, e.g. one a restart interrupted. The running runner does it on its next pass |

### The queue in Rex

`runner/rex/isobot.lua` puts the queue in [Rex](https://www.superlogical.com/rex/docs). Load it from
`~/.config/rex/init.lua` and run `rex config reload`:

```lua
dofile(os.getenv("HOME") .. "/dev/isobot/runner/rex/isobot.lua")
```

It runs from the live checkout, so changes arrive with the runner's [self-update](#self-update). It adds five
command-palette actions (also `rex do <name>`, or bind a key with `rex.bind`):

| Action | Does |
| --- | --- |
| `isobot_queue`, **isobot: Queue** | Opens the "isobot queue" tab (`runner queue --watch`) in the isobot session, or shows it if it's open. ↑/↓ (or j/k, the wheel) select a job; Enter, Space or a click/tap opens its details under it (state, origin, runner, age, attempts, issue and PR links, the error, what it waits for, the issue's first lines, its recent timeline). The issue and an event's text are read as markdown: bold, italic and code show as styles, links show their text (a GitHub issue or PR as `repo#12`) and open on a tap, and a table becomes one line per row, its first cell in bold and each other cell after its column's name, so it fits a phone; again closes them, Esc closes all, ←/→ close or open the selected one. The timeline's lines open the same way, in place: ↓ walks into an open job's events, and Enter, Space, a click or → unfolds everything kept about that event under its line: its exact time (local and UTC), how long after the previous event and before the next, the runner that wrote it and its event id, its typed data field by field (a review's verdict, confidence, risk and every concern, blocker and nit; a gate's reasons; a CI wait) and its whole text, not cut to one line. Enter, a click or ← folds it away again (← once more closes the job). ↑/↓ read through an event taller than the screen before moving on. The timeline shows the last 6 events; its *… N earlier* line opens the job's whole history the same way. At the bottom, **Needs you** and **PRs need you** show what the board counts under those names (`queueNeeds.ts`): releases to confirm, reviews left to you, failures of any age and proposals to approve; and the PRs the last [sweep](#pull-request-sweep) left to you, with its reason. The totals are the board's and also sit in the header; an item already in a section above is counted, not listed twice, and a group of more than 6 folds to its first 5 (its *… N more* line opens it). They are read from GitHub every 2 min, one request per repository, and kept in `queue-needs.json`; `--json` only reads that file. The tab reports the runner's state ([Program Status](https://www.superlogical.com/rex/docs/build/program-status)): a spinner while something builds, blocked while paused, an error when the heartbeat stops. What changed between reads is kept until you've looked: a **✦ What changed** list on top (a job new to the queue, one that moved, e.g. *queued → building → failed*, got a PR or left the queue, and the runner pausing, resuming or going quiet), newest first, and a ✦ on each changed job's row; a tap on a change opens its job. The tab's status line names the newest unseen change, so the sidebar says what moved. The tab asks for focus reports: coming to it marks the changes seen, leaving it clears the seen ones (in a terminal without focus reports, a key or tap marks them seen and they go 10 min later); `c` clears them at once |
| `isobot_manage`, **isobot: Manage a Job…** | Pick a building, queued, failed or waiting job, then open its issue or PR (in the app you ran it from, via `client.url.open`), open it in Claude Code, follow its timeline in a tab, send isobot a note (`say`), build it again, stop it, or dismiss it (asks first). It loops so you can work through several; Esc ends it. `rex do isobot_manage job=owner/repo#n action=stop` skips the menus |
| `isobot_pause`, **isobot: Pause or Resume** | `runner pause` / `resume` on this Mac |
| `isobot_stores`, **isobot: Store Numbers** | Opens the "app stores" tab (`runner stores --watch 300`, runner/src/storesView.ts), or shows it if it's open: every app's App Store and Google Play numbers in one view, read from what the runner already keeps in runner.sqlite (the board's Growth series, `buildMetrics`), so it makes no store calls and reads in well under a second. **Money**: the newest day, 7/30/90 days against the period before, the month so far against the same days last month, the year, Apple MRR with paid and trial counts, Play active subscriptions, and a daily proceeds sparkline. **By app**: proceeds, downloads, subscriptions, trials and MRR per app and store. **Downloads**: page views/visitors, downloads, conversion, installs, removals, sessions, active devices, 30-day trend. **Subscriptions**: active plans and the last 28 days of Apple trial events (conversion, cancels, renewals, refunds). **Months**: both stores per month. Money is USD proceeds after the stores' cut; each store's windows end on its own newest report day, and a comparison is left out when the kept days (120) don't cover it. ↑/↓, wheel, Tab or 1–5 jump to a section, `p` cycles 7/30/90 days, `r` re-reads, `o` opens the board's Growth view. `runner stores --json` prints the same snapshot |
| `isobot_managed`, **isobot: Managed Apps** | Opens the "managed" tab (`runner managed --watch`), or shows it if it's open: which apps and sites isobot manages, and in which areas ([below](#managed-apps)) |

#### Managed apps

`runner managed --watch` (`runner/src/managedView.ts`) answers "what does isobot look after, and is it going well?".
The grid has a row per configured repository and a column per area: builds, App Store and Play releases, SEO, AEO (AI
answers), websites, ASO, pricing, growth, Apple Ads, security, crashes, parity, nightly e2e, translations, experiments,
the job board and Discord ([below](#discord-columns)). Tab turns it round: each area with the apps under it. The selected cell is spelled out at the bottom:
what isobot may do there, its last and next run, what it found, and what to do when it's stuck.

| Mark | Means |
| --- | --- |
| ● on | It acts, and it ran when it should |
| ◐ running now | A build or release is under way |
| ◌ watches only | It measures and reports but changes nothing (Apple Ads in `report`, a site with `perWeek: 0`) |
| ! needs you | A proposal waits for your ✅, a bet or a security step only you can do, merges paused after a bad one |
| ✕ failed | Its last run failed or found nothing to read, it's overdue, or it gave up (translation PRs failing CI). The area is still on |
| … no run yet | Set up, nothing recorded |
| ○ off | You switched it off; its setup is kept |
| ○ off, no setup yet | The app could have it; Space starts it |
| - | Can't be on here: the area is in the app's `never` list (Google Play for an app without Android), or the site has nothing for it to work on (A/B tests, a job board) |

Under 80 columns (a phone) the names get shorter and the grid scrolls sideways: swipe, `[` and `]`, or tap the
`‹ 1–5/21 ›` in its corner. The detail wraps instead of being cut, and the keys are buttons to tap.

Arrows, the wheel or a click select, `n` jumps to the next cell that needs a look, Enter or `o` opens its page, `b`
the board. What's managed comes from `runner/config/isobot.json`, and how it's going from the records the duties keep in
runner.sqlite, which every runner shares, so reading it makes no API calls. A new duty that works per
repository needs an entry in `AREAS` and its cell in `managedSnapshot`. `managed` alone prints both views; `--json` the
snapshot.

**Changing it from the tab** ([managedEdit.ts](../runner/src/managedEdit.ts)). Space takes the selected area
to its next mode for that app (on, watch, off) and `a` adds an app; both are only staged (`→ off`) until `s` saves them,
and `u` takes them back. A save is one pull request to `runner/config/isobot.json`, opened from `main` and merged by GitHub once
CI passes; the runners then pick it up like any config change. The tab follows it (one check a minute, bringing the
branch up to date if `main` moved) and one save has to merge before the next.

- **Off** is `"off": ["seo", "pricing"]` in the app's block, and its setup stays, so back on is one key. `policyFor`
  takes the switched-off blocks out, and duties that list repositories themselves ask `areaOn`: a new duty needs one or
  the other. ASO and pricing still read their numbers, because crashes and growth use them, but post and change nothing.
  A Play rollout already under way still finishes, or halts on
  crashes. Builds can't be switched off here.
- **Watch** is `"watch": ["seo", "aso"]`, for SEO, ASO and pricing: numbers and weekly reports, no changes. Apple Ads
  watch or act for the whole account (`appleAds.autonomy`), so per app they only switch off. SEO for a site whose
  `perWeek` is 0 already watches; switched on, it gets 1 piece a week.
  A site that only has Search Console (no `content` block) can't write pages yet, so there Space goes watch, off, then
  on, and on files a setup like the next point; it's on once you merge that PR.
- **An area that was never set up** goes on at once when it needs nothing else (growth for an app with pricing,
  translations). For the others Space asks for what you know (a site, a store id), and the save files an
  `isobot:ready` issue in this repository from your account: isobot writes the block and opens a PR **you** merge. The
  square shows `… add` meanwhile. The issue is public.
- **Adding an app** takes `owner/repo` or a GitHub link and [scans it](#managed-apps). It shows the test commands it worked out
  from the project's layout; on Enter they run on the default branch, in the checks' sandbox, and only those that pass are kept.
  Every area the scan is enough for is then set up in the same change ([appFill.ts](../runner/src/appFill.ts)): crashes on, pricing
  watching, and growth, parity, the site audit, nightly e2e and Discord updates written but off, so Space is enough later. Its App
  Store id goes in `appStore.apps`, which also brings in its store reviews and analytics. Space changes any of them before `s` saves.
  Releases, SEO and store listings still need their own setup. An app that's already managed is scanned the same way, for what it
  doesn't have yet. New apps start at `"autonomy": "pr"`: isobot opens PRs and you merge them. This repository is public, so a private
  app's name becomes public with it.

**Scanning an app** ([appScan.ts](../runner/src/appScan.ts)). `runner managed scan <owner/repo>` shows what isobot can work out
by itself: the store apps (an id in the code counts when the store account has an app with it), the site (a home page that names its own
address), StoreKit files, recorded tests, Discord channels and a test command, then which areas are ready and what the others need. It works
for apps that aren't managed yet, and changes nothing. `--json` prints the facts, `--test` runs the test commands too.

**The nightly scan** ([appRescan.ts](../runner/src/appRescan.ts), duty `app-scan`). With an `appScan` block, the lead runner scans every
managed app again once a night (`hours`, default `[1, 7]`), without a model call. An area it found something for and that isn't set up
shows `+ add`. Space adds it:

- When the scan is enough for the whole setup (crashes, pricing, parity, the site audit, nightly e2e, Discord updates), Space stages it
  on, or watching for pricing. Further presses go through its modes; "off" writes the setup without starting it, which also ends the
  suggestion. After the last mode it's a suggestion again.
- For the others (releases, SEO, store listings, Discord reading) Space asks as it always does, with the answer filled in.

Something an app didn't have on earlier nights is posted to isobot's Discord feed once. An app's first scan is the baseline: it shows here but isn't
posted. Suggestions follow the config, so one goes away when the area is set up, switched off or listed in `never`. When either store
account can't be read the night is tried again at the next look (20 min), and a repository that can't be read keeps its last good scan.
It doesn't notice a second store for an area that already runs for one, such as pricing set up for the App Store only.
`runner managed rescan [owner/repo]` scans now.

##### Discord columns

| Column | Shows | Switched off |
| --- | --- | --- |
| `#chan`, Discord channels | The app's category on the server and its channels. Needs you when `discordCategories` has no name that's on the server, such as after a rename: isobot then reads nothing there | Not a switch: channels are made on Discord, or by isobot when you ask in the staff chat |
| `#read`, Discord reading | When triage last read those channels, and how old the newest message from a person is | Triage skips them. Back on, it starts from then; what was said meanwhile isn't triaged |
| `#posts`, Discord updates | The last beta or App Store version posted in the updates channel, and the next one waiting | No beta or launch posts. The overview message still follows the App Store |
| `#about`, Discord overview | The version the [overview message](#app-overview-channel) shows | The message stays as it is |

Each triage pass records the server's layout and what it read, and the train and beta posts record what they posted
([discordRecords.ts](../runner/src/discordRecords.ts)), so the view asks Discord nothing. Space on a column that isn't set up
fills in the channel or category when the server has the usual one (`#updates`, `#overview`, a category named after the repository).

Tests that use the shipped config as a fixture load it with `loadSetup` (testing.ts), which ignores the switches, so
switching something off can't fail the CI it has to pass.

#### Claude Code conversations about a job

An open job in the queue lists its Claude Code conversations under **claude**, and ⏎ or a click on one opens it in a new
Rex tab; `o` opens the first and `n` a new one from anywhere in the job (on a timeline line, that event goes first). The
same from a shell: `runner claude <repo#n> [--new | --builder | --resume <session id>] [--list]`, **Open it in Claude
Code** in *Manage a Job…*, and **Claude** on the board ([board.md](board.md#open-in-claude-code)) ([claudeTab.ts](../runner/src/claudeTab.ts)). The list, in the order `o` picks:

- **Yours**, newest first: every conversation opened from here is logged on the job's timeline as a `claude_session`
  event with its session id, so you can come back to it. It's resumed as it is (`claude --resume`), in the directory it
  ran in, and if the runner recorded anything since it was last written (a review, CI, PR pursuit's decision) that goes
  in as the first message. One opened on the other Mac shows as *not on this Mac*.
- **isobot's builder**: when this Mac has its session (`~/.claude/projects/*/<id>.jsonl`), it's forked, so the builder's
  own stays as it was, with a first message that catches it up on everything recorded after it and says it's no longer
  the unattended builder. A cloud or MacBook build's session isn't here: it opens as a new one instead.
- **A new conversation**, given the issue, PR, branch, last error, what it waits on and the whole timeline (the newest
  ~40 KB). An issue isobot hasn't built (a proposed task on the board) gets the issue alone.

Forks and new ones get their own session id up front (`--session-id`), which is what makes them resumable. The context is
framed as data (it quotes the issue's author, reviewers and tools); Claude is asked to say where the job stands, and for
a PR that's still open, why it didn't merge on its own (review blockers, the gate's reasons, CI, PR pursuit) and what
would get it merged, then wait, and not to push, comment or relabel unless you ask. The tab opens in the job's workspace
when it's on disk and nothing is building in it, else `~/dev/<repo>`, else `~/dev`; it runs through your login shell with
your own Claude sign-in and none of the runner's tokens. `--print` shows the command and prompt instead of opening it.

Each job shows where its issue came from: `discord`, `discord dm`, `email`, `vox`, `app store`, `scrawl`, `tree` and
`chat` for what people sent in; `isobot` (the reviewer's follow-ups), `crash`, `security`, `failure review`, `site audit`, `seo`, `content`,
`pricing` and `release` for what isobot's own audits and trains filed; `github` for an issue opened on GitHub by the
owner (or a Claude session on their account), and `@login` for anyone else's. It's read from the issue once
([origin.ts](../runner/src/origin.ts)) and kept in `queue-origins.json` beside the runner's state.

Each job also shows a **severity** and its **age** (whole days since the GitHub issue was opened). Severity is
critical, high, medium or low. Where isobot already wrote it down, that's the answer ([severity.ts](../runner/src/severity.ts)):
the security audit's rating, a dependency issue's worst advisory, a crash (high; critical from 100 users), the hotfix
label (critical); content-train posts are low. Anything else is rated once by a small Claude call (Haiku, title,
labels and description only, no tools) that the open queue tab makes in the background, two at a time; `–` means not
rated yet, and `queue --watch --no-rate` skips it. With `OPENROUTER_API_KEY` set, the [decision model](#decision-model)
rates it first and the Haiku call runs only when Jev isn't sure. The details panel says which it was, with the
model's reason (Claude) or its level and probability (`Jev: high (p=0.82)`).

Each section is sorted by priority: most severe first (critical, high, medium, low, then not rated yet), with a divider
per severity and a bar in its colour on each row; within a severity, queued jobs stay in start order and the rest
oldest issue first. A queued job's number is its place in the order the runner starts them.

### Load governor

Each runner sizes its own work to how its Mac is being used ([governor.ts](../runner/src/governor.ts)). The Mac's
`ISOBOT_MAX_CONCURRENT_JOBS` (or `maxConcurrentJobs`) becomes a ceiling, reached only while nobody uses it. Every 15 s
the runner reads keyboard/mouse idle time, a Screen Sharing connection, the app in front (the App Store's Games
category, or `governor.games`), memory pressure and free memory, thermal throttling, CPU use, battery and free disk:

| Mode | When | Builds |
|---|---|---|
| away | no input for `idleMinutes` (10) | up to the ceiling, normal priority |
| working | input in the last 10 min | `working` (2), background priority |
| remote | someone connected over Screen Sharing | `remote` (1), background priority |
| gaming | a game in front | `gaming` (0 new); running builds carry on at background priority |
| busy | CPU > 85 % busy (averaged over 2 min), or macOS's memory-pressure warning | nothing new, but the limit holds: more start as soon as it calms down |
| strained | battery, < `minFreePercent` (25) % free, warm, < `minDiskGB` (100) GB disk | no new work; the limit drops |
| overloaded | memory pressure critical, < 10 % free, throttled below 70 %, a game with CPU > 80 %, or someone at the Mac with CPU > 95 % | running builds **paused** (SIGSTOP) until it clears |

The limit drops at once and climbs one build per `rampMinutes` (1) of quiet. A (re)start begins at what the Mac's
use says (the ceiling when it's idle), since the runner restarts after every update. A busy CPU doesn't lower it (an
idle Mac's own builds fill the CPU; one compile shouldn't cost minutes of ramping back), it only stops new starts. Running builds are never stopped to
shed load: they finish, at background priority (efficiency cores) while someone uses the Mac, or wait paused while
it's overloaded; paused time doesn't count against their timeouts. Background priority covers each build's own
processes, not simulators.

Job devices follow it too: the runner's device budget (`deviceBudget.ios` / `android`, or `ISOBOT_DEVICES_IOS` /
`ISOBOT_DEVICES_ANDROID`) is the ceiling while the Mac is away, and one of each otherwise, so devicepool's other slots
stay free for whoever sits down. Lowering it shuts nothing down: devices in use finish their job first. devicepool's
`background` share must allow the ceiling as well. Signals that can't be read count as harmless; if none can, the runner runs at its
ceiling as before. The queue view's header shows the mode, e.g. `away · 3/4 builds (idle 25 min)`. Turn it off with
`"governor": false` in the config or `ISOBOT_GOVERNOR=0` in a Mac's runner.env; tune it with a `governor` object
(`working`, `remote`, `gaming`, `idleMinutes`, `minFreePercent`, `minDiskGB`, `rampMinutes`, `games`).

Cloud builds (`executor: "cloudflare"`, [cloud-builds.md](cloud-builds.md)) sit outside all of this. They run in
their own Container and use next to nothing on the Mac, so they don't take its slots, the governor's limit or
`content.maxConcurrentJobs`: a queued cloud job starts right away, even while you're gaming or the Mac is strained.
Two limits remain: one content build and one issue build per repository at a time (two posts to one site would edit
the same shared files, while a fix shouldn't wait out a post that can take two hours), and
`maxCloudJobs` (default 8) across all repositories, as a cost backstop. Parity builds have their own, lower limit,
[`parity.maxBuilds`](parity.md#settings), and with [`parity.executor: "mac"`](parity.md#mac) they are local builds: they
take a slot and follow the governor.

### Priority order

The runner starts queued work in priority order ([priority.ts](../runner/src/priority.ts)), not first come first
served: revisions of an open PR with your notes first (you're waiting on them), then by severity (critical, high,
medium, low), then the oldest. Before it starts work it rates the runnable jobs it hasn't seen: by rule where isobot
wrote the severity down, else with the small model call above, waiting up to 45 s; a job still unrated after that
counts as medium for that pass. A queued job moves up one severity for each day it has waited, so low work still gets
built. Content work on this Mac keeps its own slots (`content.maxConcurrentJobs`) whatever its severity. Severities are kept in
`queue-origins.json`, shared with the queue view, so each issue is rated once.

### Token budget

isobot builds on your Claude subscription, and you use the same plan yourself. Its weekly limit resets at a fixed
time. Without a budget, low work (translations, posts, backlog) spends the week as fast as it arrives, and a crash fix
filed on day six waits for the reset. The budget ([budget.ts](../runner/src/budget.ts)) works out which severities may
start now:

- **What work costs.** Every Claude call on the subscription is recorded (`claude -p` reports its tokens and what
  they would cost at API prices) with the job, duty and severity it ran for, as a `usage` event. The
  [shared history](#sharing-the-lead-auto) carries these to every runner, the control container included. They stay out
  of job timelines and the board's event feed. Cloud sandbox builds are billed to the API key and aren't counted.
- **Where the week stands.** Every 15 min each runner asks for one token with `CLAUDE_CODE_OAUTH_TOKEN` and reads the
  week's use and reset time from the `anthropic-ratelimit-unified-7d-*` response headers. (The usage endpoint behind
  Claude Code's `/usage` needs a login scope that a `claude setup-token` token doesn't have.) Your own use is in that
  figure too.
- **The forecast.** From the last 28 days: what each severity spends per hour, and what a typical job of each costs,
  converted to a share of the week by this week's ratio of use to tracked dollars. Because your own use is in that
  ratio, the forecast errs on the side of holding back.
- **Reserves.** What isobot may still use is `1 − used − ownerShare × (time left / week)`: your share (20%) is kept
  free in proportion to the time left, since your use so far is already counted. A severity starts only if what's left,
  after the critical floor (5%), your chat/board/Prompt Tree work and every higher severity's forecast, covers a typical
  job of its own. Critical work and your own requests are never held, and revisions of a PR you commented on always
  start. Low and medium duties (content, i18n, site audit, job review, beta posts, ASO research, pricing, the review
  eval) wait the same way. A held job stays queued; it doesn't use up attempts.
- **Surplus.** In the last 24 h before the reset, when more than 5% is left beyond the forecast, everything starts and
  content gets one more slot at a time, because budget unused at the reset is lost.

With no reading from the last 90 min, no figure from Anthropic (it may leave it out while the week is under its first
warning), or less than 12 h of tracked use, nothing is held back. The usage-limit pause stays as the backstop.
`runner budget [--refresh]` shows the week, the forecast per class, and which severities are open. `status`, the
queue view's header and the staff chat's `status` tool show it in one line, and the queue marks each held job.
Settings live in `budget` in `runner/config/isobot.json`: `ownerShare`, `criticalFloor`, `surplusHours`,
`surplusMargin`, `lookbackDays`, `probeMinutes`, `enabled: false` (keep recording but hold nothing), and `duties`
(a duty's class, e.g. `{ "aso": "low" }`).

Changes go through the runner's CLI (`job`, `say`, `pause`, `resume`), so they're the same label changes the board
and Discord make. The queue lists every runner's jobs; pause and resume act on the Mac Rex runs on.

Logs: `~/Library/Application Support/isobot/logs/runner.log` (rotated at
10 MB, three kept). State: `runner.sqlite` and `heartbeat.json` beside it.
Workspaces are removed after each job and on start; clones in `repos/` are reused.

## Discord

With `ISOBOT_DISCORD_BOT_TOKEN` and `ISOBOT_DISCORD_CHANNEL_ID` in `runner.env` (the bridge's bot,
in your staff channel), each job gets **one status card** in the channel. The runner edits it as
the job moves (Build → Checks → Review → PR → Merge → Release → Ship), with fix and review rounds,
how long it's been running, and Issue / PR buttons. The detail goes in a **thread under the
card**: the builder's summaries, check results, the review verdict, why isobot left the merge to
you, release output. Runner-wide messages (started, cycle failing, usage-limit pause, triage
digests) stay in the channel. With only `ISOBOT_DISCORD_WEBHOOK_URL`, you get the old one-line
messages and no threads.

**One-click controls.** isobot adds reactions you can click (only allowlisted users count; the bridge
turns each into a label change with your GitHub token; ✅ and 🛑 are toggles and reacts 🏗️ or 👌 when it lands, 🚫 if the
issue is closed or stopped):

| React | On | Does |
| --- | --- | --- |
| ✅ start | triage digests, help-thread posts, job cards | adds `isobot:ready`; removing it before the runner claims the issue withdraws it |
| 🛑 stop | job cards (any message about one issue) | adds `isobot:stop` (and withdraws a pending `isobot:ready`). It's a toggle: un-clicking it while the stop is in place continues, like 🔁 |
| 🔁 continue | job cards | one-shot: lifts `isobot:stop`; on a failed or stopped job, adds `isobot:ready` to build it again |
| 🧹 clean up | triage digests, job cards | one-shot (un-clicking does nothing): adds `isobot:cleanup`: on its next pass the runner removes the issue's leftover workspaces, DerivedData and branch refs, strips isobot's labels, comments and closes the issue as not planned. An open PR is left alone. |

A digest with one proposal awaiting approval gets ✅ 🧹 on itself; with several, each gets a short
message of its own (the bridge only acts on messages about exactly one issue). A running build
notices 🛑 (or the 🛑 that 🧹 adds) at its merge gate, as with the label; the cleanup waits for it.

**💻 Continue on the Mac.** Job cards, posts in job threads, triage digests and proposals, other
channel notices and staff-chat answers also get a 💻. Tap it and the runner opens a new, focused tab in
your local Herdr, with Claude Code already in the conversation:

| Tapped on | Opens |
| --- | --- |
| a job card or a post in its thread | the builder's Claude session, resumed as a fork (`claude --resume <id> --fork-session`). It runs in the job's workspace when that's still on disk and nothing is building there; otherwise in the repo's local checkout, so it never edits files under a running builder |
| a staff-chat answer | that chat thread's session, resumed as a fork |
| anything else (a digest, a notice) | a new Claude Code session that gets the message as context, framed as data because digests quote other people, and waits for you |

The tab goes in the repo's Herdr workspace (matched by its checkout or its label, e.g. `health-md`), in
its checkout (or `~/dev/<repo>`); everything else goes to the `isobot` workspace in `~/dev`. A fork leaves
the original session alone, so the chat or build carries on in Discord as before. The runner does this, not
the bridge, because only the runner is on the Mac with Herdr: it polls the channels it put a 💻 in (one
request per channel every 8 seconds, every 30 or so once a channel has had no new 💻 for half an hour; messages that have scrolled past a channel's latest 100 are
checked a few at a time) and only acts on allowlisted users (`ISOBOT_CHAT_USERS`, as for the staff chat).
After opening the tab it takes your 💻 back off so the button is ready again; that needs **Manage
Messages** for the bot in those channels. Without it, un-react and react again to open another tab. If
Herdr isn't running, isobot reacts ⚠️ and logs why. It's on whenever the bot is configured and `herdr` is on the runner's PATH;
configure it under `handoff` in the runner config: `enabled: false`, `herdrBin`, `workspace` (default
`isobot`), `cwd` (default `~/dev`). `runner doctor` checks that Herdr answers. Cards posted before this
existed get their 💻 on their next update.

**Talking back.** Reply in a job's thread. The bridge relays replies from allowlisted users
(`ISOBOT_ALLOWED_USERS`, or the bot's owner) to the job's GitHub issue and reacts 📨. The runner
treats your comments on the issue as **notes**, wherever they came from: the thread, the issue
itself, or `npm run runner -- say time.md#12 "use the system font"`.

- **Before it builds**, what you wrote on the issue (a decision a proposal asked for, say) goes into the task the
  builder and the reviewer see, from isobot's newest proposal on. That holds on every runner, so a build another Mac
  takes over still has it.
- **While it builds**, a note goes to the builder (same Claude session) before the next check or
  review round, at most five per build. The task the reviewer sees includes your notes.
- **On an open PR**, a note queues a revision: the runner checks out the PR branch, resumes the
  builder's session with your note, re-runs checks and review, and updates the same PR. If the
  repo merges automatically, a note that hasn't been applied yet blocks the merge. Every
  revision first merges the newest main into the branch; on a conflict the builder resolves it
  (regenerating built files such as sitemaps) before the usual checks and review.
- **Left behind by main**: when another PR merges first and this one now conflicts, GitHub runs no
  CI on it and refuses the merge. Instead of counting that as missing CI, the runner queues a
  revision to merge main in, up to twice per job (`MAX_MAIN_ROUNDS`); after that the gate decides
  as usual.
- **Merge refused for a race**: when every gate passed but GitHub refuses the merge because a
  required check hasn't reported or finished yet ("is expected", "is in progress") or another PR
  merged into the base the same moment ("Base branch was modified"), the job goes back to waiting
  for CI and tries again 2 minutes later, up to 5 times per PR (`MAX_MERGE_RETRIES`), within the
  usual 90-minute CI limit (a repository that doesn't require CI only waits for checks still running). A repository that only merges up-to-date branches gets main merged in
  and a new build, as for a conflict. Any other refusal still goes to you.
- **After it's merged, closed or failed**, a note that starts with `retry`, "try again", "rebuild"
  or "build it again" builds the issue again: the runner adds `isobot:ready` itself and every note
  since the first approval goes to the builder ("try again, and use the system font" works; a bare
  "retry" isn't passed on). Any other note gets told how to continue. This covers jobs that
  finished in the last 48 hours; for older ones use `runner retry`. A retry never adds
  `isobot:auto`, so the issue keeps the autonomy it had.

Only comments written by your account (or `trustedAuthors`) count. The runner's own comments,
triage proposals and relays of community `#help` threads never do. The bridge posts with its
`GITHUB_TOKEN`, so that token must belong to you (or a `trustedAuthors` account); otherwise the
thread says the reply was ignored. Set `ISOBOT_RUNNER_CHANNEL_ID` on the bridge to only relay
from that channel.

## Staff chat

Mention isobot in the staff chat channel (`ISOBOT_CHAT_CHANNEL_ID` in `runner.env`; without it,
the job-card channel) and it answers in a thread. Mention it anywhere else in the server and it
reacts 💬 where you asked and answers in a new thread in the staff channel that pings you and links
back. Nothing is posted in public, contributor or support channels, because the answers can carry
private context (logs, private repositories, email triage). Whatever you replied to comes along, so
"@isobot is this a known bug?" in reply to a community message works. Keep
talking in that thread without mentioning it; each thread is one Claude Code session that
remembers the conversation. In the staff channel, replying to any of isobot's messages works like a
mention (reply to a job card to ask about that job), and so does talking in a thread you opened on
one of its posts, such as a triage summary: it answers in that thread, with the post as context. In
any other staff-channel thread, mention it and it joins there. Job-card threads are the exception:
replies there are notes to the build, so ask about a job by replying to its card instead.
Attach screenshots or logs and it reads them.

- **Ask anything:** status, what needs you, why a build failed or a gate refused a merge, what a
  PR changes. It reads jobs, issues, PRs and diffs, the runner log and repository policy, and it can
  check out any configured repository to read and grep the code. "Why does export crash?" gets an
  answer from the code.
- **Act:** it proposes actions and does nothing until you confirm. Each proposal is its own message
  spelling out exactly what will happen; react 👍 to run it or 👎 to cancel (proposals expire after
  24 hours). The runner, not the model, carries out the confirmed action:

  | Say | Proposal | On 👍 |
  |---|---|---|
  | "file this", "write the code for this" | create_issue (with build) | opens the issue; with build, adds `isobot:ready` and `isobot:auto`, so the usual build, checks, review and PR follow (and `ownerAutonomy` applies) |
  | "build #12", "try #12 again" | build | adds `isobot:ready` and `isobot:auto` |
  | "tell #12 to use the system font" | note | an owner note on the issue, same as replying in the job's thread |
  | "merge PR #40" | merge | squash-merges exactly the commit that was proposed, only if CI isn't failing or pending; release steps follow on the next pass |
  | "ship #12" | ship | adds `isobot:ship` to a job waiting to ship (App Store / Google Play step) |
  | "stop #12" / "pause" / "resume" | stop / pause / resume | the stop label, or pauses / resumes the whole runner |
  | "submit 3.0.1 for review", "reply to that review", "release it" | asc | runs the exact `asc …` command shown in the proposal |
  | "make a private #vox-inbox channel in staff", "add an overview channel to Whereday" | create_channel | creates it; inside a category it gets the category's permissions, `private` hides it from @everyone |
  | "add a THUMBLE category" | create_category | creates it, optionally private |
  | "rename #chat to #feedback", "move #updates into STAFF", "set the topic" | edit_channel | renames, sets the topic, or moves it; a moved channel takes its new category's permissions (the proposal says whether that's private) |
  | "give #vox-inbox a webhook" | create_webhook | creates it and saves its URL to `webhooks/<channel>-<name>.url` in the runner's home (mode 600), never posting it |

- **Changing isobot itself:** isobot's own code is a configured repository (`codybontecou/isobot`,
  autonomy `pr`, `ownerAutonomy` `merge`), so "let the issues tool read closed issues" or "add a tool
  for X" works like any other fix. isobot checks out its own code, proposes create_issue with build, and
  the builder opens a PR. Work that is yours (`isobot:auto` added by your account, which includes the
  nightly security issues it files and auto-approves) merges by itself once every gate passes; anything
  else waits for you (say "merge it" and approve). The live runner then [updates itself](#self-update)
  within about five minutes.

- **App Store Connect:** it reads App Store Connect with the runner's `asc` CLI (review and submission
  state, builds, TestFlight, customer reviews, metadata, sales and analytics) with `ASC_READ_ONLY=1`,
  so asc itself refuses any change. Changes are `asc` proposals: the confirmation shows the literal
  command, and only commands for versions, localizations, metadata, builds, build localizations,
  TestFlight, review, customer reviews, submit, release, release notes, in-app events and Xcode Cloud
  are allowed. Users, keys, signing, certificates, pricing and raw API calls are never allowed.
  Arguments starting with `@` (asc's `@file:` / `@env:` expansion) and flags that take files, paths or
  keys or switch profiles are refused, so text planted in an issue can't copy a local file or secret
  into App Store metadata. Builders and checks can't read `~/.asc` (asc's config); release and ship
  steps, which run unsandboxed, still can.

- **Discord server:** it lists the server's categories and channels (which are private, their
  topics and ids) and proposes the changes above. Every proposal is checked against the server as it
  is (duplicate names, missing or ambiguous channels; name one as `category/name` or by id) and
  checked again on 👍. A private channel can't be moved into a public category, where it would show to
  everyone. Nothing can be deleted, and roles, members and server settings are out of
  reach. Webhook URLs are runner secrets: `webhooks/` is off limits to builders, checks and the chat
  model like `runner.env`. The bot needs Manage Channels (and Manage Webhooks for webhooks); to make
  a private channel it must be able to see it, so give it Administrator or an allow on the category.

- **Daily check-in:** at `chat.checkInHour` (local time; 9 by default, `null` for none) the
  channel gets a summary of what needs you: PRs to review, jobs ready to ship, failures this week,
  proposals awaiting approval, and, with [App Store analytics](analytics.md) on, a line per app with
  its latest day's numbers, with the [crash audit](crashes.md) on, a **Crashes** section, and with the
  [security audit](security.md) on, a **Security** section. Nothing is posted on a day with nothing to say; an
  analytics flag (downloads jumping or dropping, a churn spike, reports that stopped arriving), a crash flag (a
  spike, a new crash group in the latest release) or a security flag (a leaked key to rotate, a critical finding,
  an audit that stopped running) counts as something to say.

Who can talk to it: `ISOBOT_CHAT_USERS` (comma-separated Discord user ids), else
`ISOBOT_ALLOWED_USERS`, else the bot application's owner. Everyone else is ignored, and only their
👍 counts. With the chat on, the bridge no longer turns mentions into tickets or answers anyone
else's mentions; ask the chat to file it instead. The model runs with Read, Grep and Glob limited to `chat/` in the runner's home
(checkouts and your uploads), plus isobot's own tools served from inside the runner on 127.0.0.1;
it never sees the runner's tokens, your other MCP servers or a shell. Everything it reads from
issues, reviews, email or code is treated as data, and because every action needs your 👍 on a
message that spells it out, text planted in an issue can at most suggest something you decline.

Configure it under `chat` in the runner config: `model` (default `sonnet`), `checkInHour`,
`maxConcurrent` (turns at once, default 2), `timeoutMinutes` (default 15), `maxTurns` (default 40),
`enabled: false` to switch it off. The bridge leaves mentions to the runner when its
`ISOBOT_CHAT_CHANNEL_ID` secret is set to the same channel id
(`npx --prefix bridge wrangler secret put ISOBOT_CHAT_CHANNEL_ID`). The bot needs View Channel,
Send Messages, Read Message History, Create Public Threads, Send Messages in Threads, Add
Reactions and Attach Files there, and View Channel, Read Message History and Add Reactions wherever
you want to mention it. The runner finds new messages by reading the server's channel list and active
threads every 5 seconds, then only the channels that changed.

## Self-update

With a `selfUpdate` block in the runner config, the runner keeps its own checkout (the folder holding
`runner/`, normally `~/dev/isobot`) on `origin/main`. Every five minutes (`everyMinutes`) it fetches.
When main has moved, it fast-forwards the checkout and runs `npm ci` wherever a `package-lock.json`
changed. If anything under `runner/` changed, it runs `npm --prefix runner run build`. It then runs
each `deploy` command whose folder changed (the shipped config deploys `board/` with
`npm --prefix board run deploy`) and posts what it did to Discord.

What changed is measured from what the runner last did, not from where the checkout was: dependencies and the
runner build from the commit it was built from (`runner/dist/.built-sha`), each deploy folder from the commit it was
last deployed from (`runner/dist/.deployed.json`). So a checkout someone pulled by hand still gets its `npm ci`,
build and board deploy, and a deploy that failed is tried again by the next merge. A folder with no record yet counts
as deployed with the runner's build.

A merge that changes only the runner's config (`runner/config/isobot.json`) skips the build and restart when it
touches only `repos` and `defaults` (adding a repository, changing a repo's checks, devices, notes or autonomy): the
runner loads and validates the new file and swaps those sections into the running config, posts "🔄 isobot applied
the config … without restarting", and builds keep starting. A build already running keeps the policy it started
with. A config that doesn't load is reported and the running config stays as it was until the next merge. A change
to any other section, or one that changes what startup wires (a repo's first Play listing creates the Play
publisher), goes through the build and restart below (`configChange` in `runner/src/config.ts`).

After a runner build, new builds wait and running ones finish. Once nothing is building and no
chat turn or triage pass is running (or after `maxWaitMinutes`, default 30, of waiting on those),
the runner says ♻️ and exits, and launchd starts the new build. A build that fails leaves the old
runner running, and is reported once. The next merge tries again. The runner leaves the checkout
alone if it has uncommitted changes, is on another branch, or has commits that aren't on
origin/main, and says so once. So don't work in `~/dev/isobot`; use a worktree (see AGENTS.md).
The Pi Worker, bridge, watchdog and sandbox Workers still deploy by hand.

## Follow-ups

Some steps wait on the outside world: GitHub CI on a PR, or another issue closing. The runner
doesn't sleep inside the build for those. It saves a follow-up in `runner.sqlite` (job, what to
check, when) and checks the ones that are due on every cycle. So:

- **A PR waiting for CI holds no build slot.** The job shows as `awaiting_ci`; the next job
  starts. CI is checked every 10 seconds, on its own clock rather than once per pass of the loop, so a PR merges within seconds of its CI passing. "No CI" is final after 5 minutes, and after 90
  minutes of pending the PR is left to you. When CI passes, a final review sees its results
  ([Review](review.md), step 7), the gates run again on the issue as it is then, and isobot
  merges (and releases) or hands the PR to you.
- **A restart loses nothing.** Follow-ups are in SQLite, so a runner restarted while a PR waits
  for CI carries on waiting instead of reviewing again.
- A follow-up that keeps erroring is retried every 5 minutes; after five non-temporary errors the
  job fails with the reason.

`status` and `inspect` list what's pending and when it's next checked. 🧹 or the stop label ends
a wait like it ends a build.

<a id="kept-builder-sessions"></a>
## Kept builder sessions

A builder's Claude Code session lives where the build ran, so the queue could fork it only on that Mac. Two copies outlive it, both for 30 days; there is no second store for cloud builds.

- **Cloud builds** already keep the Container's sessions in the sandbox Worker's R2 (`sessions.tgz`, [cloud-builds.md](cloud-builds.md)). Opening the builder on a Mac with `ISOBOT_SANDBOX_URL` and its token fetches that archive, takes the one session out of it and writes it to `~/.claude/projects/<cwd-slug>/<id>.jsonl`. It isn't redacted: it stays in the private R2 bucket behind the sandbox token.
- **MacBook builds** (local builds, which nothing else keeps): when a builder or revise step ends, the runner redacts the session (`redactSession`: `redact()` from `chatTools.ts` plus bearer tokens, private keys, Slack/AWS/Anthropic/Google keys and `*TOKEN=`-style assignments), gzips it and sends it to the watchdog (`POST /session/<token>?job=…&session=…`). It needs `ISOBOT_HEARTBEAT_URL` and a deployed watchdog. One session per job is kept (the latest); a save also drops sessions older than 30 days. A session over about 6 MB compressed isn't kept; a failed save is a `session_kept` event and never fails the build.

Opening a job's builder (`o` or its line in the queue, `runner claude`) with no local session file tries the cloud copy for a cloud repo, then the watchdog, then forks the fetched file as usual. The line says where it ran and where it's kept (cloud R2, or the watchdog with size and age) and that opening fetches it first. The cloud line isn't checked against R2 (no cheap way to ask), so after 30 days the fetch finds nothing and the builder opens as a new conversation seeded with the issue and timeline, as it does whenever no copy exists or a fetch fails. Codex builds (thread ids) aren't kept. The `o` order doesn't change.

<a id="store-mirror"></a>
## Store mirror

`runner.sqlite` holds everything a runner remembers: its jobs and their events, cursors, triage marks,
follow-ups and the effect ledger. On a Mac that file survives restarts. A runner in a Cloudflare Container
(the control container of the Cloudflare move) has a disk that doesn't, so with `ISOBOT_STORE_MIRROR=1` in
`runner.env` the runner keeps a durable copy in the watchdog's Durable Object SQLite, under its
`ISOBOT_RUNNER_ID`, at `ISOBOT_HEARTBEAT_URL`'s address and token (`/store/<token>`). The local file stays the
working copy: nothing in the runner waits on the network to write.

- **What is durable.** `jobs`, `cursors`, `events`, `seen`, `followups`, `effects` and the two outboxes
  (`shared_outbox`, `history_outbox`: what hasn't reached the shared state or the shared history yet). Not
  `peer_jobs` and `peer_events`, the other runners' history, which the watchdog has anyway and a restored runner
  fetches again. The list is `MIRROR_TABLES` in `runner/src/store.ts`; a new table is one line there.
- **How.** Triggers note every insert, update and delete on those tables in `mirror_journal` (table, primary
  key). Every 2 seconds, and 200 ms after any effect-ledger write, the runner sends each noted row's current
  values (or its deletion) and forgets the entries the watchdog stored, unless the row was written again
  meanwhile. A failed push stays journaled and is retried with backoff (up to a minute). On shutdown (SIGTERM,
  a self-update) the runner waits up to 5 seconds for the journal to empty before it exits.
- **The loss window.** A disk lost without a clean shutdown loses what was written in the last couple of
  seconds, or since the watchdog last answered. An effect is recorded as `started` before it runs, and that is
  sent at once, so a release or upload that ran just before the loss is almost always seen as `started` and
  handled like any interrupted effect. Event ids after a restore start 10,000 past the last restored one, so a
  lost event's id is never reused for a different one.
- **Restore rules.** `npm run runner -- run` with mirroring on looks at the store before anything opens it. If
  it is new (no jobs, no cursors, no events), it loads every row the watchdog has for this runner id, in one
  transaction, without journaling them again, then starts. A store with any state is never restored into, so
  turning the mirror on for a Mac's existing `runner.sqlite` is safe. If the watchdog can't be read, the runner
  doesn't start (it would triage, post and release again from nothing); launchd or the container restarts it.
  A runner id the watchdog has nothing for starts fresh. Two runners must never share a runner id: a new disk
  would restore the other one's jobs.
- **Turning it on** journals every write from then on and sends a full first copy of the store (on the next
  start). Turning it off stops journaling and forgets the journal; the watchdog's copy stays as it was, and
  turning it on again sends everything again.
- **Phase 3 relies on it.** The control container runs the runner with mirroring on and no persistent disk;
  every start is a restore.

`npm run runner -- store-mirror` prints the journal's backlog, the last successful push and how many rows of
each table the watchdog holds; `store-mirror seed` sends every row now; `store-mirror restore` fills a new,
empty `runner.sqlite` by hand (the runner does it itself at start). `doctor` shows the backlog and last push.
Deploy the watchdog (`npm run watchdog:deploy`) before turning it on: an older one answers 404, which the runner
logs once and keeps the rows journaled.

## Dependencies

Put a line in the issue body to make it wait on other issues:

```
Blocked by #12
Depends on codybontecou/health-md#7 and https://github.com/codybontecou/vox.md/issues/90
```

Lines starting `Blocked by`, `Depends on` or `Waits on` count (a list bullet or bold is fine);
other mentions of `#12` don't. When you approve such an issue, isobot claims it straight away
(state `blocked`, card "Waiting on another issue") and checks every 2 minutes. Once every issue
it names is closed, it queues the build. So you can approve a chain at once and each step
starts when the one before merges. Editing a blocker out of the issue takes effect on the next
check. An issue isobot can't read (wrong repo, no access) counts as still open, and the card
says so. A closed issue counts as done however it was closed.

## Two runners

Each runner has a name, `ISOBOT_RUNNER_ID` in `runner.env` (default: the host name). Its claim
comment carries a lease, `<!-- isobot:lease runner=<name> until=<time> -->`, valid for 15
minutes and renewed every few minutes while the job is queued, blocked, building or waiting for CI. A runner
that dies, sleeps or is switched off stops renewing, and its lease lapses.

- An issue with `isobot:building` and another runner's live lease is left alone: that runner
  removes the ready label and comments that `<name>` has it. Approve it again once that build is
  done.
- Two runners that claim the same approval at the same moment both post a lease, read the
  issue again, and the earlier comment wins; the other forgets its job. Each claim names the approval it answers
  (the `isobot:ready` or `isobot:land` label event, `<!-- isobot:claim-for=… -->`), so a claim that landed before
  the other runner even read the comments still counts against it (vox.md#406, 2026-12-17: control and the MacBook
  both took one PR and built it side by side). A live claim for an earlier approval doesn't.
- Only leases written by the runner's own GitHub account count, so nobody can block builds by
  pasting a marker.
- **A lapsed claim is taken over.** Every couple of minutes each runner looks for `isobot:building` issues
  (and `isobot:land` PRs) whose every lease has run out, and claims them with a ♻️ comment naming the runner
  that went quiet. One with an open PR continues from its pushed branch; one that never got that far is built
  again from the start, since its work so far is on the Mac that went away. Two runners adopting at once settle
  it like any claim race. A runner that offered a job to others and takes it back itself replaces its old claim
  comment instead of adding one. Issues with `isobot:stop`, `isobot:cleanup` or a fresh `isobot:ready` are left alone.
- **A Mac back from sleep checks before it acts.** A runner whose own lease ran out looks for a newer claim by
  another runner before it builds, renews, pushes or merges, and drops the job if there is one (`claim
  superseded` in the timeline). Nobody else took it? It renews and carries on.

This matters while moving to the Mac mini, or with a laptop and the mini both running. With
one runner it costs one extra comment read per claim and a comment edit every ~25 minutes per
long job.

**Only one runner may lead.** Leases cover builds, nothing else. Triage, the staff chat
and the board's agent dock, the 💻 handoff, the board feed, the release and weekly App Store trains,
the content, ASO, crash, security and Play rollout trains, the hourly store reads and the PR sweep all keep their
place in the runner's own `runner.sqlite` or poll Discord themselves, so a second runner doing them
would post every digest and answer every chat message twice, and could release twice. Give every
other runner `ISOBOT_RUNNER_ROLE=builder` in its `runner.env`, or run them all as `auto`
([Sharing the lead](#leader)), so any Mac can be switched off:

| | primary (default) | builder |
| --- | --- | --- |
| Claim and build approved issues, `isobot:land` PRs | ✅ | ✅ |
| Its own jobs through notes, CI, merge and `release.onMerge` | ✅ | ✅ |
| Job cards and threads in Discord | ✅ | ✅, no 💻 (that would open Herdr on its machine) |
| 🧹 cleanup | closes the issue, strips labels, purges its leftovers | purges its own leftovers only |
| Triage, staff chat, board and its dock, handoff, every train, store reads, PR sweep | ✅ | — |
| Self-update | ✅ | ✅ |
| Heartbeat to the watchdog | ✅ | leave `ISOBOT_HEARTBEAT_URL` unset: the watchdog watches one runner, and the primary's pings would hide a dead builder or the other way round (an `auto` runner sets it, and pings only while it leads) |

A builder that dies mid-job leaves its issue on `isobot:building` until its lease lapses (15 minutes); then
another runner takes it over by itself. `runner doctor` prints the role, and a builder announces itself as ``🟢 isobot runner `mini` started
(builds only)``. To move the primary from one Mac to another, see
[Moving the primary](#moving-the-primary): its `runner.sqlite` goes with it, and the old one becomes a
builder (or stops) before the new one starts.

### A Mac that comes and goes

A laptop beside the always-on mini runs as `auto` like the mini, without `ISOBOT_LEADER_PREFERRED`, so the mini
leads whenever it's up. In its `runner.env`:

- `ISOBOT_MAX_CONCURRENT_JOBS`, `ISOBOT_DEVICES_IOS`, `ISOBOT_DEVICES_ANDROID` set its own share over the shared
  config's `maxConcurrentJobs` and `deviceBudget`, so it leaves room for whatever else you run on it.
- `ISOBOT_PAUSE_ON_BATTERY=1`: unplugged, it claims, adopts and starts nothing new; running jobs carry on.

Switch it with `sh runner/launchd/switch.sh on | off [minutes] | status`. `off` pauses (`runner drain`), waits
for running builds to finish (15 minutes by default), stops the LaunchAgent, and hands any build still running
to the other runners at once (`runner handback`) instead of after its lease runs out. Closing the lid needs
none of that: the claims lapse and the mini takes them over within about 15 minutes. `on` builds, installs,
starts and resumes it.

A Mac that never boots a platform (`ISOBOT_DEVICES_ANDROID=0`, say) leaves work for repos whose `devices` need
it to the other runners: the issue keeps its approval untouched, and isn't taken over from a lapsed claim either.
With no runner that has the devices, it waits approved.

PRs waiting for you (`isobot:review`) stay with the runner that built them while it's off for a while (a night,
say): a note asking for changes is applied, and a merge or close recorded, once that Mac is back. What you merge
meanwhile still ships with the next train (above). `release.onMerge` and `isobot:ship` steps likewise run on the
Mac that built the job.

Once a runner hasn't been seen for 12 hours (the watchdog's last-seen time; one missing from it counts as away),
the runner leading PR pursuit checks every PR that runner left open or waiting for CI, every 30 minutes
(`adoptAwayPrs`):

- **Merged or closed on GitHub:** its row in the shared history says so, and it leaves the queue's *Waiting*
  list. Nothing else happens there: the merge's `release.onMerge` steps and the content publish wait for the
  runner that built it, which does them when it's back, as before.
- **Still open:** the leader takes the job over, with a ♻️ comment on the issue. From then on your notes on it
  (also the ones you left while the other Mac was away), PR pursuit and the PR sweep reach it on the leader.
  A job that was waiting for CI waits for you or for pursuit there: its CI wait was on the other Mac. When
  that Mac is back, it sees the takeover in the shared history and drops its copy.

<a id="leader"></a>
### Sharing the lead (`auto`)

With `ISOBOT_RUNNER_ROLE=auto` on every Mac, they all build, and one of them, the **leader**, also does
everything in the primary column above. Who leads is a lease in the watchdog Worker (the same
`ISOBOT_HEARTBEAT_URL`, which every auto runner needs). The leader renews it every 20 seconds; if its Mac
sleeps, goes offline or is switched off, the lease runs out after 90 seconds and the next runner to ask takes
over. Switch either Mac off and isobot carries on.

- **The handover keeps its place.** The leader's duties keep their place in cursors and triage marks. Every
  change goes to the watchdog as it is made, and a runner taking over first fetches what changed since it last
  led. Cursors about one job (their key holds `owner/repo#n`: cards, leases, notes) and the usage-limit pause
  stay on the Mac that has the job.
- **No overlap.** A leader that can't renew stops leading 25 seconds before its lease could run out, timed on
  its own clock, so it has stopped before anyone else can start. Every write carries the lease's epoch, and
  the watchdog refuses writes from a runner that no longer holds it. A duty already running when the lease
  is lost (a triage pass, a chat turn, a release under way) isn't stopped; what it writes after that stays on
  its Mac until it leads again. Losing the lease takes over a minute without reaching Cloudflare, which mostly
  means the Mac is asleep and the duty is stuck anyway. A release records which runner is shipping it, and a
  new leader doesn't start that release again for 6 hours (longer than any ship takes), so an upload still
  running on a Mac that lost the lead isn't repeated. After that, it counts as dead and the release starts over.
- **The always-on Mac leads when it's up.** Give it `ISOBOT_LEADER_PREFERRED=1`. While another runner leads,
  it asks for the lead, and the leader hands over between duties: no train, triage pass, store read or chat
  turn running. Discord gets `↪️ laptop handed the lead to mini` and `👑 mini took over from laptop`.
- **A paused runner hands the lead on.** `npm run runner -- pause` on the leader gives the lead to whoever
  asks next, once it's between duties, and it doesn't take the lead while paused. So pausing one Mac to
  drain it doesn't stop triage or the trains.
- **Shutdown hands over at once.** Stopping a leading runner (`launchd/install.sh uninstall`, SIGTERM) sends
  what's left and gives the lease up. A self-update restart keeps it, because it's back within the lease.
- **Only a leader sends the heartbeat** (of either lane, below), so the watchdog's alert means nobody leads.
- **💻 only on the leader's posts.** The leader watches for 💻, and a job's 💻 opens the session on the Mac
  that built it, so job cards and posts get one only from the runner that leads while it posts them.
- **Release trains take every runner's merges.** Only the leader runs trains, and a job lives in the
  `runner.sqlite` of the Mac that built it. So before announcing, the leader reads the repo's recently merged
  `isobot/<n>-…` PRs (every 30 minutes at most) and adds a job, already released, for each one it doesn't
  know: it starts a train and is in its notes like the leader's own work. A successful train records its commit in
  a shared cursor (`train:<repo>:shipped`), so work it already carried is marked shipped rather than shipped again
  when the Mac that built it leads later. Builders' merges count the same way.
- **Every runner knows every runner's history.** Each Mac keeps its jobs and events in its own
  `runner.sqlite`, and every minute it sends what changed to the watchdog (`/history/<token>`, under its runner
  id, no lease needed) and fetches the other runners' copies into `peer_jobs` and `peer_events`
  (`runner/src/history.ts`). The first sync sends every job and the last 30 days of events; the watchdog keeps
  events for 60 days and jobs for good. `status`, `inspect`, the staff chat, the board, metrics, the PR sweep,
  content research and the auto-retry read the merged view, where a job's most recently updated copy wins and
  another Mac's lines end in `@<runner>`. Peer copies are read-only: a Mac only builds, follows up and closes
  its own jobs. So a job that failed on the laptop is retried by the leader on the mini, a job the laptop
  already retried isn't retried again from the mini's stale copy, and the retry count is a shared cursor
  (`autoretry:<owner>/<repo>:<n>`) that moves with the lead.
- **Machine-bound extras don't move.** The Vox inbox (`agents-cron`), ASO Tracker and the Device Cloud
  preparer are LaunchAgents of their own; they stay on the Mac they're installed on.

`npm run runner -- shared` prints who leads, the shared state's version, and when each runner last asked.

**Switching to `auto`**, once, with the primary still running:

1. Deploy the watchdog (`npm run watchdog:deploy`). Runners sync history once it has the `/history` routes;
   with an older watchdog they log `deploy the watchdog` once and keep their changes queued.
2. On the primary: `npm run runner -- shared seed`. That loads its cursors and triage marks into the
   watchdog's empty copy; it refuses if the copy isn't empty. An auto runner never leads an empty copy, so a
   fresh Mac can't start triaging and releasing from scratch.
3. On the primary, set `ISOBOT_RUNNER_ROLE=auto` and restart it (`runner/launchd/install.sh`). It takes the
   lease and posts ``🟢 isobot runner `laptop` started (leads)``.
4. Only then, on the other Macs: `ISOBOT_RUNNER_ROLE=auto`, `ISOBOT_HEARTBEAT_URL` set (the same URL),
   `ISOBOT_LEADER_PREFERRED=1` on the always-on one, and restart. The preferred one takes the lead as soon as
   the leader is idle.

### Lanes

The leader's duties are split into two **lanes**, each its own lease in the watchdog: `main` and `cloud`.
`cloudDuties` in `runner/config/isobot.json` names the duties the `cloud` lane leads; every other duty stays in
`main`. The duty names are in `runner/src/duties.ts` (`triage`, `chat`, `board`, `content`, `analytics`,
`crashes`, `outcomes`, `auto-retry`, …).

- **Who asks for which.** An `auto` Mac asks for both lanes: `main` (preferred on the always-on Mac) and `cloud`
  as a fallback. The control container (`ISOBOT_RUNNER_ROLE=control`, [control.md](control.md)) asks only for
  `cloud`, preferred, so it takes that lane whenever it's up and never leads what only a Mac can do. With no
  control container, or with it down, the Macs lead both lanes and nothing changes from before lanes.
- **Moving a duty** is a config change that applies without a restart: add its name to `cloudDuties`, merge, and
  the lane that leads it changes on the next pass. Remove it to move it back. The loader refuses the duties that
  need a Mac: `trains` (xcodebuild archives and signing), `aso` (the ASO Tracker app), `scrawl`, `handoff` and
  `e2e-nightly` (simulators and emulators).
- **Shared state.** Both lanes write the same shared copy in the watchdog; a push is taken while the runner still
  holds any lane it names. The duties of different lanes write different cursors, so while two runners lead, each
  reads the other's writes every 20 seconds (`/shared?exclude=<itself>`) and has them when it takes that lane over.
  A write a runner makes to a lane it has just handed on loses to the new holder's.
- **Handovers are per lane.** `↪️ mini handed the cloud lane to control`, `👑 control took over the cloud lane
  from mini: outcomes, auto-retry run here now`. The chat, the board and the 💻 watch each run where their duty's
  lane is led.
- `npm run runner -- shared` shows each lane's holder and duties.

Deploy the watchdog before runners that know lanes: a runner only reads the other lane's writes once the
watchdog's claim replies name the lane, and until then it behaves as before.

### Moving the primary

1. On the old primary: `npm run runner -- pause`, wait until `status` shows nothing building
   and no job `awaiting_ci`, then `runner/launchd/install.sh uninstall`.
2. Copy `runner.sqlite` (after the runner has stopped, so the `-wal` is folded in) and `runner.env`
   to the new machine's runner home. Remove `ISOBOT_RUNNER_ROLE` there, or set it to `primary`.
3. Start the new primary (`runner/launchd/install.sh`), check `status` and `doctor`, and `resume`.
4. Bring the old machine back as a builder with a fresh `runner.sqlite` (move the old one aside),
   or leave it stopped.

## When things go wrong

**GitHub rate limit.** Every runner, the board refresh and `gh` share one account's 5,000 REST calls an hour, and the
runners poll every minute (labels per repository, each open PR's state and comments). Polling GETs are sent as
conditional requests (`runner/src/github.ts`): when nothing changed GitHub answers 304, which doesn't count against
the limit, and the cached response is used. The runner logs `[github] last hour: N requests, M answered "not modified"`
once an hour. `gh api rate_limit` shows what's left. When the limit is hit anyway, everything that polls fails until
the hour resets and carries on by itself.


- **Temporary problems** (network, GitHub outages, Claude overload) put the
  issue back in the queue with backoff (5 min, 15 min, 45 min, 2 h) and one
  comment; after five attempts it's marked `isobot:failed`.
- **A builder that changed nothing** ("the builder made no changes") stopped because it lacked information (no
  repro, no screen, no log), and the same build with the same input ends the same way. Auto-retry leaves it alone until
  the issue has something new: its title or text edited, or a comment that isn't isobot's own (a reply after isobot's
  failure report counts). It reads the issue again at most every 30 minutes; `status` and the queue say it "waits for new
  information". A `retry` comment or `runner retry` still rebuilds it at once.
- **Every build reads the report's private evidence** (`runner/src/evidence.ts`): the messages of each Discord thread or
  message that text by isobot or a trusted author (not relayed community text) links to (up to three), but only in the
  configured guild, under a `discordCategories` category mapped to the repository, never the staff, runner or job
  channels, and never a channel hidden from @everyone; with their images and a frame sheet of each screen
  recording (ffmpeg, eight frames), and the TestFlight tester's note a public crash issue leaves out (kept by the crash
  audit; its marker counts only in isobot's own text). The text goes into the builder's task under "Private evidence" (people as "Person 1", "Person 2", never
  their names); the images go in the workspace's `.git/isobot-evidence/`, where the builder opens them and nothing
  commits them. None of it goes on the issue, the PR or the repository. The timeline records what was found
  (`evidence` events), never its content. A PR isobot is landing (`isobot:land`) gets none.
- **GitHub CI's errors reach the builder** (`runner/src/ciErrors.ts`). A build sandbox can't reach GitHub, so the runner
  reads the failing jobs itself: the failed steps, their error lines and each job's log
  (`.git/isobot-evidence/ci-*.log`). A build gets them for the PR's head commit, whatever started the round (CI, your
  note, PR pursuit), and for up to two Actions runs its issue links to, so a nightly-failure issue comes with the errors.
  Only links written by you, isobot or a workflow count, never a fork's run. Logs go in the prompt as data, with tokens
  redacted.
- **CI that fails on a PR is fixed, not parked.** Once the commit's other jobs finish (at most 15 minutes, so one round
  sees every error), the job goes back to its builder, then through checks, review and CI again: up to three rounds per
  claim (`MAX_CI_FIX_ROUNDS`). It stops early when the same errors come back after a fix. Then the gate and PR pursuit
  decide as before, and pursuit's judge sees the errors too. When only the CI machine failed (lost network, a
  rate-limited download, a missing device gate), the failed jobs run again instead, once per commit; that needs the
  GitHub App's *Actions: write* permission, and without it the gate decides. The timeline shows `ci_fix` and `ci_errors`
  events. `runner ci <repo#pr | run URL>` prints what a builder would be told.
- **A builder that times out** returns no result, so the runner reads the session's Claude Code transcript
  (`~/.claude/projects/...`, in the Container for cloud builds) and adds where the time went to the failure: time in
  tools against time in the model, time per tool, the five longest steps and the step still running
  (`runner/src/buildTimeline.ts`). `inspect <job>` shows it; the status line keeps only the first line.
- **A failed job** (a timeout, five temporary problems in a row, a failed gate) is
  retried automatically: while nothing is queued that could start, the leader rebuilds it 1 h, 6 h and 24 h after each failure
  (three retries), with the last error posted as a note so the builder tries a different approach
  (`runner/src/autoRetry.ts`, at most two per 15-minute pass). A job queued behind another build of its repository
  (cloud builds run one content and one issue job per repository) or blocked on its dependencies doesn't count as queued here, or in PR pursuit
  below: it wouldn't start any sooner (`pendingWork` in `runner/src/store.ts`). It covers every runner's failed jobs (see
  [shared history](#sharing-the-lead-auto)). `status` shows when each failed job retries next, or that its retries
  are used up. Each runner marks its own failed or stopped jobs closed once their issue or PR was closed on GitHub.
  Stopped jobs with an open issue are never retried: stopping is your call. With `OPENROUTER_API_KEY` set, each
  retry also records the [decision model](#decision-model)'s guess at how it will go; that changes nothing.
- **A PR the gate left to you** (a score under the bar, a final-review blocker, open review or security concerns,
  failed checks, a merge GitHub refused) doesn't sit there either: PR pursuit (`runner/src/prPursuit.ts`, duty
  `pr-pursuit`) picks it up while nothing is queued that could start, at most two per 15-minute pass, 0.5 h, 2 h, 6 h, 12 h, 24 h and
  24 h after the job last changed (six rounds). A judge reads the issue, the gate's reasons and the job's history and
  decides:
  - **continue**: its instructions go on the issue as a note, so the runner revises the PR (main merged in, the
    builder's session resumed, checks, review, the gate, and the final review after CI where CI is required). It
    merges, or comes back for the next round.
  - **close** (won't do, can't be done, unsafe, obsolete, duplicate, already done): the PR and the issue close with
    the reason, and nothing waits on you. Only at confidence 0.8 or above; below that it goes on. Someone else's PR
    (`isobot:land`) is never closed: that goes to you instead.
  - **owner**: only you can settle it (your phone, data or accounts, money, a product call). It's left to you, with a
    comment saying why, until a note of yours sends it back to work.

  After the last round, `continue` isn't on offer: it closes or comes to you. Gate reasons only you can clear (a
  repository where people merge, the stop label, an untrusted author, protected paths, Prompt Tree turns) are never
  pursued, and a paused-merges hold waits. Such a hold leaves one `pursuit` event naming the reason, and `status` and
  the queue show it ("left to you by PR pursuit: …"); otherwise they show each PR's next round. The
  [alarm](review.md) is not one of them: the judge takes it. For device tests that fail everywhere (after their
  retries on fresh devices) it usually sends the builder to fix the tests or their setup; for a collapsed review it
  continues only with a materially different approach, and otherwise closes the PR (vox.md#519/#520/#523 and about
  15 collapsed reviews sat parked on the alarm, 2026-12-16).
  Policy holds are checked again on each pass, so a rule change reaches jobs already parked.
- **Device tests failing on the environment** (a simulator argent couldn't restart, the relay, no Mac, an install
  that never ran): when every device test failed and the failures carry those signatures, the [alarm](review.md)
  doesn't hand the PR to you. The job retries on fresh devices 30 minutes and then 2 hours later, keeping the
  builder's commit and its attempts, and goes to PR pursuit's judge if the run on fresh devices still has nothing
  passing after the second retry.
- **Claude usage limit**: all builds pause until the limit resets (or an hour),
  without using up attempts. `status` shows the pause. The [token budget](#token-budget) holds lower-severity work
  back before it comes to that.
- **Any temporary problem after the builder committed** keeps that commit: the retry runs checks and review on
  it again instead of building from scratch (`♻️ Trying again after a temporary problem`).
- **A job device that stopped mid-job** (an idle reaper, memory pressure, someone shutting it down): before every
  check run the runner asks each leased simulator and emulator whether it is still up, and boots whatever isn't.
  When checks fail and a device turns out to have gone under them, the checks run again on the revived device
  instead of sending the builder to fix code that isn't broken (no fix round used). After two such reruns the job
  retries later, keeping the builder's commit. The timeline shows `devices booted again`. The Mac's `devicepool`
  watchdog never reaps `isobot-job-*` AVDs or `isobot-*` simulators while the runner's heartbeat is fresh; the
  runner shuts its own idle devices down instead ([On demand, slim and budgeted](#on-demand-slim-and-budgeted)).
- **Already done**: a builder that finds the issue already done on the default branch (typically a crash fixed by
  other work and not yet released) makes no changes and says `Already done:` with the commit or code that does it.
  The issue then closes as completed with that explanation, instead of `isobot:failed`. Reopen it and comment
  `retry` if it isn't.
- **Duplicate**: the task lists the repository's other issues (open, or closed as fixed in the last 30 days). A
  builder that finds one of them already covers exactly this task makes no changes and says `Duplicate of #n:` with
  why. The issue then closes as a duplicate of #n, instead of `isobot:failed`. Only a listed issue counts, one that
  wasn't closed as not planned or a duplicate. See [One problem, one issue](#one-problem-one-issue).
- **Claude Code signed out**: treated as temporary; `doctor` says so.
- **Restart, crash or reboot**: launchd restarts the runner, and interrupted builds
  pick up where they were. On startup, before clearing workspaces, the runner commits
  whatever each interrupted build left uncommitted and queues it to continue from that
  commit: a builder that was mid-run resumes the same Claude Code session (its id is
  chosen and saved before the run starts) in the same workspace path; its devices boot again when it next needs them.
  A build that was in checks or review runs them again without rerunning the builder
  (a PR waiting for CI just keeps waiting: see [Follow-ups](#follow-ups)).
  Captures it already made are kept. A deliberate stop (SIGTERM) doesn't use up one of
  the job's attempts. If the workspace is gone (a reboot cleared it) or the session is,
  the build starts over from the task and the saved commit, or from scratch. A cloud build's work lives in its
  sandbox, which outlives the runner: a runner on a fresh disk (the control Container after a deploy) clones the
  repository first and takes the work in. When work can't be kept, the job's `interrupted` event says why. A kept commit lives only on the disk it was kept on: if a later deploy replaces that disk before the job
  restarts, the job revises its PR from the branch (or starts over) and the `interrupted` event says the commit is gone. So you can
  restart the runner to deploy a change without draining the queue first.
- **Job history**: a builder session that starts without its earlier conversation (a first build after a failure, a
  revision whose session is gone, e.g. a recycled cloud sandbox, or a build another runner took over) gets a brief of
  the job's earlier attempts, read from its events on every runner (`jobHistory.ts`): tests and checks that failed
  again and again (with the device tests' failure output), the last review's open concerns and the confidence trend,
  earlier concerns to recheck, restarts that threw work away, the last gate, pursuit verdict and failure, and what the
  builder last said it did (as a claim). It's capped at 5,000 characters, cut from the least useful end. A session
  that resumes doesn't get it again: it remembers its own rounds.
- **Restarts and side effects**: merges and release steps go in an effect ledger
  (`effects` in `runner.sqlite`), recorded before a step runs and after it finishes.
  - A build whose PR is already merged (isobot merged it just before a restart, or you
    merged it while a revision waited) isn't built again. It carries on from the merge,
    so there's never a second PR.
  - A release that never started after a merge runs on the next pass.
  - A release that was running when the runner stopped may have partly happened. It
    runs again by itself only if the repo sets `release.replaySafe`. Otherwise you get
    one comment, and it waits for `npm run runner -- release <repo#n>`.
  - A ship step a restart interrupted is never rerun by itself. You're told once, and
    adding `isobot:ship` again runs it.
  - A restart isn't reported as a failed release or ship step, or as GitHub refusing a
    merge.
- **The whole Mac goes away** (asleep, offline, powered off): the runner POSTs to
  `ISOBOT_HEARTBEAT_URL` every minute while it is healthy (last cycle succeeded, current
  one under 2 hours). The `watchdog/` Worker (`isobot-watchdog`, deploy with
  `npm run watchdog:deploy`) receives them at `/ping/<PING_TOKEN>` and posts to the
  runner's Discord webhook after 10 minutes of silence (`GRACE_MINUTES`), every 6 hours
  while it stays quiet, and once when pings resume. `GET /status/<PING_TOKEN>` shows the
  last ping. It runs on Cloudflare, so it still works when this Mac doesn't; any
  dead-man's-switch URL that accepts a POST works too. `doctor` sends a test ping.
- **Sleep**: while a build runs the runner holds a `caffeinate` assertion, so
  the Mac doesn't idle-sleep mid-build.

`npm run smoke --prefix runner` runs a complete build (real Claude Code, real
git, real checks) against a throwaway local repository and an in-memory GitHub,
which is the quickest way to confirm a new machine works.

## Configuring a repository

Edit `runner/config/isobot.json` (policy deliberately lives here, not in the
target repo):

```json
"codybontecou/time.md": {
  "autonomy": "merge",
  "checks": ["make test"],
  "notes": "SwiftUI app; run make lint before committing.",
  "release": {
    "onMerge": ["fastlane beta"],
    "onShip": ["fastlane release"]
  }
}
```

Release commands run on a clean checkout of the merge commit with the runner's
scrubbed environment, so tools that need credentials (App Store Connect API
keys, Wrangler) must find them in their own config on the machine.

Add `"replaySafe": true` under `release` when running `onMerge` twice on the
same commit is harmless, as with a Worker or site deploy. Then a release a
restart interrupted runs again by itself. Leave it off for anything that bumps
a build number or uploads a binary (TestFlight): a second upload of the same
build fails or duplicates.

Every configured repository currently runs at `"autonomy": "merge"` (set in
`defaults`): isobot merges any trusted issue once every gate passes. Issues
written by someone outside `trustedAuthors` still never merge without you.

### A repo that moves to another owner

Transferring a repo on GitHub (say `codybontecou/time.md` to `isolated-tech/time.md`) needs no change here: keep
its key in `isobot.json` as it is. GitHub redirects the old path for REST, GraphQL and git, so the jobs, PRs,
cursors and shared history isobot keeps under the old name stay valid. The GitHub App must be installed on the new
owner first: a redirected write needs that account's token, which `githubApp.ts` finds per repository (looked up
again every 30 minutes, so writes can fail for that long after a transfer). The two other places a redirect doesn't
cover are handled in `github.ts`: the PR lookup by branch filters on the repo's current owner (`head=<owner>:<branch>`
matches nothing with the old one), and a PR whose branch is in the same repo (same repo id) is reported under the
configured name instead of the new full name, so it isn't refused as a fork. Never create a new repo at the old
name: that ends GitHub's redirect.

## End to end for your own work

A repository can give your own work more autonomy than community reports with
`ownerAutonomy` (no repository needs it while `defaults.autonomy` is `merge`):

```json
"codybontecou/vox.md": { "autonomy": "pr", "ownerAutonomy": "merge", "checks": ["./scripts/test-project-contracts.sh"] }
```

Work counts as yours when the issue has `isobot:auto` **added by your account**.
The runner adds it to proposals it auto-approves from your Vox.md notes. Add it
yourself to an issue you write. A collaborator or bot adding it changes nothing,
and removing it at any point (or adding `isobot:stop`) drops back to `autonomy`.
Every merge gate still applies: runner checks, the reviewer, GitHub CI,
protected paths and unchanged issue text. `ownerAutonomy: "merge"` needs
checks, like `autonomy: "merge"`. After an automatic merge, `release.onMerge`
runs, and `release.onShip` still waits for `isobot:ship`.

## Discord messages

Each triage pass reads new messages in the channels and threads under the categories in
`discordCategories`. Triage reads them the way a person would, not one line at a time:

- **One person's run of new messages is one item.** A video, then "this started with the latest
  TestFlight", then "still broken" reach triage together, and every message in it is marked seen.
- **Context comes along.** Each item carries the messages just before it in that channel (8 at most,
  from the last 24 hours) or thread (from the last 7 days), oldest first. Replies from the people in
  the staff allowlist (`ISOBOT_CHAT_USERS`, else `ISOBOT_ALLOWED_USERS`, else the bot's owner) are
  marked `(developer)`, and mentions read `@developer` or `@member`.
- **Attachments count.** A message with only a video or screenshot reaches triage as
  `[attached video: name.mov]`; only messages with neither text nor attachments are skipped.
  Triage sees the file's name and type, not its contents.
- **One issue per thread.** When a proposal comes from a thread, the runner keeps its issue
  (`triage:discord-issue:<thread id>` in the shared cursors). Later follow-ups in that thread carry it as
  `filedIssue`, so they aren't filed again unless they describe a different problem.
- **Nobody is left waiting.** Triage also lists every Discord item where someone is waiting on you:
  a question or report with no reply from you in its context, or someone asking again. The digest
  shows them under 🙋 **Waiting on you**, with the issue already filed from that thread if there is one,
  whether or not triage proposed anything.

## Vox.md notes

Your own voice notes can feed triage directly. In Vox.md, make a capture preset
(e.g. **isobot**) with **Destination → Target → HTTP**:

- URL: `https://pi.isolated.tech/api/vox?mode=memory&conversation=isobot`
- Bearer Token: the raw `PROMPT_API_TOKEN` from `.env.prompt`

Use `mode=memory`: the note is stored without Pi running a model on it. Each
triage pass reads new notes from that conversation (the `vox` block in
`runner/config/isobot.json`), splits a rambling note into up to
`maxProposalsPerNote` concrete changes, and ignores errands, games and
open-ended ideas. `hints` tells the model how product names come out of
speech-to-text.

With `autoApprove: true`, proposals at or above `minAutoApproveConfidence`
(default 0.7) are filed as `isobot:ready` plus `isobot:auto` and build immediately; less certain
ones wait as `isobot:proposed`. Only the `vox` source can self-approve, and repo
autonomy still decides whether a PR merges. Add `isobot:stop` to cancel one.
Because the conversation exists only for isobot, the first pass takes notes that
were already there. Notes arrive at the next triage pass (`triageMinutes`).

## App Store reviews

`appStore` in `runner/config/isobot.json` maps App Store app ids to repositories and lists the
storefronts to read. Each triage pass reads Apple's public customer-reviews feed (newest 50 per
storefront; no App Store Connect key), so only reviews with written text show up, not bare star
ratings. The first pass only records where each storefront stands; after that every new review goes
to triage. Reviews of 3 stars or fewer, or any review describing a bug, crash or missing feature,
become proposals when they are concrete enough to act on; the Discord digest also lists every
review of 2 stars or fewer. Proposals in public repos never name the reviewer.

To add an app, find its id in its `apps.apple.com/.../id<digits>` link and add it under
`appStore.apps`. Replying to reviews would need an App Store Connect API key; the runner doesn't do it.

## Decision model

With `OPENROUTER_API_KEY` in `runner.env`, isobot also asks a decision model, TypeSafe's Jev through OpenRouter's
alpha Decisions endpoint ([jev.ts](../runner/src/jev.ts), [decisions.ts](../runner/src/decisions.ts)). Jev answers
fixed questions about a piece of text with probabilities in a few hundred milliseconds, for about $0.00003 a call;
it gives no reasons. Without the key nothing asks it and everything works as before.

| Where | Mode | Asked | Calls |
| --- | --- | --- | --- |
| [Severity](#the-queue-in-rex) | live, with fallback | a score over low, medium, high, critical, from the issue's repository, origin, labels, title and description (first 6,000 characters) | once per issue the rules don't rate |
| [Triage](#approval-by-scope) | shadow | per item, except Vox.md notes: `actionable` (should it become a proposal), `kind` (bug, feature, chore), `scope` (small, major), and `repo` among the configured repositories when the item came without one | once per inbound item |
| [Auto-retry](#when-things-go-wrong) | shadow | `retry_outcome`: worth_retrying, needs_owner, already_resolved or blocked_by_environment, from the issue title, the last error and the builder's last summary | once per automatic retry |

**Severity** uses Jev's answer when its confidence is at least `SEVERITY_MIN_CONFIDENCE` (0.6), taking the level
Jev finds most probable, not the probability-weighted score rounded: an answer split between low and critical
averages to medium, a level Jev gave little weight. Below that, or when the call fails, the Haiku call rates the
issue exactly as before, and its rating is stored beside Jev's answer so the two can be compared. 0.6 is a starting
point: with four levels a top level above 0.6 outweighs the other three together; raise it if `decisions` shows
Jev disagreeing with Haiku near the threshold.

**Shadow** means nothing reads the answers: Claude's triage and every retry go ahead unchanged, and the answers are
stored beside what happened so agreement can be measured before Jev decides anything there. Shadow calls run in
the background; nothing waits for them.

Every call has a 10 s timeout, at most three run at once per process, and a failure (a 429 included) is logged,
stored as the row's error and otherwise ignored; a triage item whose call failed is asked again on its next pass.
A user's own documents never leave their devices: Vox.md voice notes are never sent to Jev (`PRIVATE_SOURCES`), so they get no triage answers; inbound feedback (emails, GitHub issues, Discord messages, App Store reviews) is. Otherwise only text the matching Claude call already gets is sent, with token shapes redacted: never an item's author or
email address, item ids, or secrets. The key lives only in `runner.env`, which builders can't read, and like the
runner's other secrets it's never in a builder's or check's environment.

Answers are kept in `runner.sqlite`'s `decisions` table on the Mac that asked (one row per job's severity, triage
item and retry, with isobot's own decision in `baseline`). It's not mirrored, shared or sent to the board. Triage and
auto-retry run on the leader, so their rows are there. `npm run runner -- decisions [--days n] [--json]` reports:

- **Severity:** how many Jev decided, how many fell back to Haiku, and where Haiku decided, how often Jev's top level
  matched it (rows Jev decided have no Haiku rating to compare).
- **Triage:** how often `actionable` (p ≥ 0.5) matches Claude proposing the item, the mean `actionable` for items
  Claude proposed and ignored, and, where Claude proposed, how often `kind`, `scope` and `repo` match Claude's.
- **Auto-retry:** Jev's choice against what came of the retry, from the job as every runner last saw it: `landed`
  (a PR opened or merged), `failed again` (failed, or retried once more), `stopped`, `closed` or `in progress`.
  Agreement counts `worth_retrying` against `landed`, once the retry has settled.
- Calls, failures, cost and average latency.

## Approval by scope

Triage runs every `triageMinutes` (2): a pass collects what's new from each source and asks Claude only when
something arrived, so a bug report becomes an issue within a couple of minutes, and a quiet pass costs only the
sources' API polling.

Triage rates every proposal `small` or `major`. Small means a bug fix or a contained feature that
fits the app as it is; major means redesigns, new screens or flows, data-model changes, anything
touching purchases, sign-in, privacy, permissions, tracking, new services or dependencies, and
anything uncertain. With `autoApprove` set (sources, kinds and a minimum confidence), small
proposals are filed with `isobot:ready` and `isobot:auto` and go end to end; major ones always wait
for you to add `isobot:ready`. Your Vox.md notes follow `vox.autoApprove`, but major ones wait too.

A stranger's GitHub issue that isobot approved this way builds from isobot's own proposal comment,
never the reporter's text, so it may merge like your own work. Every merge gate still applies:
checks, the reviewer, protected paths, CI, and an unchanged issue.

## Release train

A repo with `train` in its policy ships merged isobot work to the App Store (or to TestFlight, below):

1. When merged jobs are waiting, the last train left at least `everyHours` ago, and no version is
   in App Review (`asc status`), the runner opens a **Ship x.y.z** issue listing the changes and
   their What's New text, and posts it to Discord.
2. `holdMinutes` later, unless that issue has `isobot:stop` or was closed, it runs `prepare`, then
   `asc publish appstore`: archive, upload, create the version, attach the build and What's New. Then it turns on a
   7-day phased release, reads it back, and only then submits the version for App Review
   ([phased release](#phased-release)). The version is the App Store's current one with the patch bumped; the build
   number is a UTC timestamp.
3. On success the commit is tagged `v<version>`, the jobs become `shipped`, their issues hear about
   it, and the ship issue closes. On failure the output goes on the ship issue and the work waits
   for the next train.

Every train ships after its hold, a repo's first one included; nothing waits for your approval. Add `isobot:ready` to a
ship issue to ship it right away, or `isobot:stop` (or close it) to hold it.

A ship issue that waits (a long hold, a version still in review) doesn't go stale: at most once an
hour the runner brings it up to date. When the default branch moved or more work merged, the train takes the new
commit, every waiting job, the version due now and fresh notes, rewrites the issue and comments what changed. The
hold timer and your `isobot:ready` stay.

### Timed steps

Each ship runs as named steps: `prepare` (one step per command, `prepare 1`, `prepare 2`, … when there are several),
the Expo steps below, the [release gate](#release-gate) when the train has one, then `archive and upload` (`asc
publish`; an Expo train splits it into `archive`, `verify archive`, `export` and `upload`). Each step is timed: a
`train_step` event (`{ repo, version, build, step, ok, ms }`, plus `skipped` with the reason for a gate that didn't need
to run) and a `[train]` log line per step, and the ship issue's last comment lists them (`Steps: install 41s · prebuild
12s · pods 1m 35s · archive 6m 10s · …`). A failed ship names the step it stopped at. Every step has `ISOBOT_VERSION`,
`ISOBOT_BUILD_NUMBER` and `ISOBOT_COMMIT` (the shipped commit) in its environment. The train's own files (the App
Store metadata, the archive and the IPA) live next to the checkout (`<checkout>.out`), not in it.

### Expo (React Native) apps

An Expo app's native project is made by `expo prebuild`, usually at build time (ios/ and android/ in .gitignore), and
prebuild writes app.json's version and build number into Info.plist as literals, so the archive's
`MARKETING_VERSION`/`CURRENT_PROJECT_VERSION` flags don't reach the app. Add `expo` to the train:

```json
"train": { "appId": "6826421489", "scheme": "Thumble", "expo": { "dir": "apps/mobile" }, "...": "..." }
```

Before the archive the ship then runs, as [timed steps](#timed-steps):

1. `install` at the repo root (where an npm workspace's lockfile is): `expo.install`, default `npm ci`;
2. the train's `prepare` commands, with node_modules in place and before the native project exists (e.g. the app's
   own source checks);
3. `prebuild` in `expo.dir`: `npx expo prebuild --platform ios --no-install` (skipped with `"prebuild": false`, for
   a bare React Native app whose ios/ is committed);
4. `version`: the release's version and build number into the app's Info.plist with `plutil` (`expo.infoPlist`,
   default `<dir>/ios/<scheme>/Info.plist`, where prebuild puts it);
5. `pods`: `pod install` in `<dir>/ios`.

Then the archive goes in steps of its own, so nothing is uploaded before it's checked:

6. `archive`: `asc xcode archive` of the workspace into `<checkout>.out/<scheme>.xcarchive`, with the release's
   `MARKETING_VERSION`/`CURRENT_PROJECT_VERSION`;
7. `verify archive`: the archived app's `CFBundleShortVersionString` and `CFBundleVersion` are the release's, and with
   `expo.provenance` (below) its Info.plist carries the shipped commit, tree and lockfile hash and the checkout is that
   commit. Any mismatch fails the ship here;
8. the [release gate](#release-gate), when the train has one and it's needed, with `ISOBOT_ARCHIVE_APP` set to the
   archived `.app`;
9. `export`: `asc xcode export` to an IPA; 10. `upload`: `asc publish` with `--ipa` (TestFlight group, Beta App Review,
   fast lane and App Store submission as for the other apps).

**Provenance.** An app whose config plugin embeds its source in Info.plist (Thumble's `with-release-provenance`) names
the environment variables prebuild reads and the Info.plist keys they become:

```json
"expo": { "dir": "apps/mobile", "provenance": {
  "env":   { "commit": "THUMBLE_RELEASE_COMMIT", "tree": "THUMBLE_RELEASE_TREE", "lock": "THUMBLE_RELEASE_LOCK_SHA256" },
  "plist": { "commit": "ThumbleSourceCommit", "tree": "ThumbleSourceTree", "lock": "ThumbleLockSHA256" } } }
```

`commit` is the shipped commit, `tree` its tree (`git rev-parse HEAD^{tree}`), `lock` the SHA-256 of `lockfile`
(repo-relative, default package-lock.json). The prebuild step gets them; `verify archive` checks them.

Without `project` or `workspace`, it archives `<dir>/ios/<scheme>.xcworkspace`. Signing works as for the other apps
(automatic signing with the team prebuild writes from `ios.appleTeamId`, in the runner Mac's keychain). The steps use a
UTF-8 locale, which Expo's CLI and CocoaPods need and a LaunchAgent doesn't have. app.json's version isn't
committed back: the App Store's version (bumped) is the train's, as for the other apps. For Google Play, see
[play-release-contract.md](play-release-contract.md#expo-apps).

### Release gate

`gate` runs the app's own release check before the upload, for example a smoke test of a Release build on a simulator.
It runs only when it's needed: when files under `paths` (prefixes) changed since the last commit that passed it.

```json
"gate": { "command": "node tools/mobile/ios-smoke.mjs --device \"$ISOBOT_IOS_SIMULATOR\" --output \"$ISOBOT_GATE_OUTPUT\" ${ISOBOT_ARCHIVE_APP:+--production-app \"$ISOBOT_ARCHIVE_APP\"}",
  "paths": ["apps/mobile/", "packages/controller/", "package-lock.json"], "device": "ios", "timeoutMinutes": 60 }
```

- **When.** The `gate` step runs when no pass is on record, when files under `paths` changed between the last passing
  commit and the shipped one, or on every ship without `paths`. Otherwise the step is skipped, and the ship issue
  says which pass covers the build (`gate skipped (no gated files changed since the last pass at abc123def456)`).
  It sits after `prepare` and, for Expo trains, after `verify archive`, so it can test the archived app; elsewhere it
  comes before `archive and upload`. A failing gate fails the ship before anything is uploaded.
- **Where.** It runs in the ship's checkout of the commit. The train keeps its own files outside that checkout, so a
  check that requires a clean source sees one; a train `changelog` entry is written into the checkout, though. Its
  environment has the step variables, `ISOBOT_GATE_OUTPUT` (an evidence folder under the runner's `logs/gate/`) and,
  after an Expo archive, `ISOBOT_ARCHIVE_APP`.
- **Device.** With `"device": "ios"`, the runner leases a simulator from the repo's `devices.ios` the way it does for
  jobs: an `isobot-gate-…` simulator inside `deviceBudget` and devicepool's background share, waiting up to an hour
  for a slot. The UDID is in `ISOBOT_IOS_SIMULATOR`, and the simulator is shut down and deleted afterwards.
- **Records.** Every run (commit, pass or fail, duration, `train` or `production`) goes to the `train:<repo>:gate` cursor
  (`gate.ts`), and each TestFlight build records the commit whose pass covers it.
- **Weekly release.** Before staging, the [weekly App Store release](#weekly-app-store-release) checks that every
  TestFlight build it covers was gated or covered. If one wasn't (it predates the gate), the gate runs on the release
  build's commit in a fresh checkout, without `ISOBOT_ARCHIVE_APP`, and a failure stops the release before App Store
  Connect is touched.

### Phased release

Every new App Store version isobot submits gets a 7-day phased release, turned on before it is submitted and never
after approval (a released version can't get one). The release train's App Store path and the weekly production
release share the step (`runner/src/phasedRelease.ts`): `asc versions phased-release create --version-id <id>`, then
`asc versions phased-release view --version-id <id>` must return a record with an id. `asc status`'s
`phasedRelease.configured` flag is never read (on 2026-11-17 it said true while none existed). If the phased release
can't be confirmed, nothing is submitted: the issue says which step failed and the work waits.

The one exception is an urgent fix, where you decide: on a release that carries `isobot:hotfix` fixes (the fast
lane), your own account adding `isobot:hotfix` to its release (or App Store ship) issue before it submits sends it to
everyone once approved. A label anyone else adds doesn't count, and on a release without urgent fixes the label does
nothing. TestFlight builds go to Beta App Review, not the App Store, so they have no phased release.

isobot submits only the platform a train names (`platform`, default iOS). GitSync.md, Health.md, Vox.md and
Whereday ship iOS through TestFlight and the weekly production release; their macOS App Store versions are submitted
outside isobot, so turning on their phased release stays yours there (`asc versions phased-release create`).

### TestFlight instead of the App Store

Add `testflight` to a train to send each build to external testers instead of App Review:

```json
"train": { "...": "...", "testflight": { "group": "Public beta", "joinUrl": "https://testflight.apple.com/join/XXXXXXXX" } }
```

Step 2 then runs `asc publish testflight`: archive, upload, add the build to that external group,
set What to Test (the same model-written text as What's New) and submit it for Beta App Review.
Nothing is submitted to App Review, so App Store state doesn't hold the train. A build still waiting
on Beta App Review holds the next one. The version is the App Store's current one with the patch
bumped, or the newest uploaded build's version if that is already ahead (an open 4.0.0 beta while
3.5.0 is live), so builds pile up under it until you release one yourself. Each build gets a timestamp build
number and a `testflight/<version>-<build>` tag. Testers get TestFlight's own update notification.

#### Reserved version lines

`reservedVersions` (on `train` and on `playTrain`) lists regular expressions for version lines another release
process owns. Health.md's family beta ships 4.90.x by hand from its `cloud` branch to its own TestFlight group and
Play closed track, so its trains have `"reservedVersions": ["^4\\.90\\."]`. On 2026-12-27, without it, both trains
took 4.90.x as the newest version and released main as 4.90.1. With it:

- The App Store/TestFlight train passes over a build on a reserved line when it looks for the newest uploaded build
  (`asc builds list`, newest upload first), and never bases its version on a reserved App Store version. A train
  announced on a reserved version is brought up to date before it ships, and is never shipped on it.
- The weekly App Store release never picks a TestFlight build on a reserved line; that build's changes are listed
  with the next build the train uploads after it, and it leaves the history once such a build is on the App Store.
- The Play train leaves reserved names out of Play's highest version name, so main keeps its own line. Version codes
  on every track still count (Play's are global, so the next code stays above the family beta's). It never adopts
  an internal-track build with a reserved name.

With `launch` set, the post goes out once the build reaches external testers (`IN_BETA_TESTING`),
titled as a beta, with `joinUrl` (the group's public link) in place of the App Store link. Without
`joinUrl` it tells existing testers to update. A rejected or expired build gets no post, and the
staff channel hears about it.

#### App overview channel

A repository's `overview` keeps one bot-owned message in the app's overview channel current (`runner/src/overviews.ts`),
with or without a release train: `channelId`, optional `description`, `links` (`[{ "label", "url" }]`), `name` and `appId`
(the last two default from `train` and `betas`). Every 30 minutes, with the beta posts, the runner reads the version on
sale on the App Store and builds the message: name, version, description, App Store link, `links`, and the other apps
with an overview. If it differs from the one that's up, it edits that message in place, so a config change shows up too. The
first time, or if the message was deleted when it next changes, it posts a new one. An app that isn't on the App Store
yet gets its message, and its place in the others' lists, once it is. A failure shows in `runner managed` and is tried again.
`npm run runner -- overviews` prints every message without posting; `overviews run` posts and edits them now.

GitSync.md, Health.md, Whereday and Vox.md trains ship to TestFlight, and their weekly production release
(below) puts the tested builds on the App Store. All four have the [fast lane](#fast-lane-for-urgent-fixes) for urgent fixes.

### Weekly App Store release

Add `production` to a TestFlight train to send its builds to the App Store once a week (`runner/src/production.ts`):

```json
"train": { "...": "...", "testflight": { "...": "..." }, "production": { "weekday": 2, "hour": 10, "minBetaHours": 48, "holdHours": 4 } }
```

1. On `weekday` (0 = Sunday, default Tuesday) at `hour` (local, default 10:00), the runner picks the newest TestFlight
   build the train uploaded that external testers have had for `minBetaHours` (default 48), that TestFlight still
   shows as installable, and whose version is ahead of the App Store. Nothing may be in App Review; if something is,
   or the runner was down, the week's release goes as soon as it can. With no such build, the staff channel hears
   so once and the week is skipped.
2. A **Release x.y.z to the App Store** issue lists every change since the last App Store release and the
   model-written What's New, and is posted to Discord.
3. `holdHours` later (default 4), unless the issue has `isobot:stop` or was closed, the runner stages the version
   from that exact build (no new archive: the binary is the one testers had), copying the live version's metadata
   and setting What's New in every locale, sets it to release once approved, **turns on a 7-day phased release and
   checks it exists**, then submits it for App Review. If the phased release can't be confirmed, nothing is submitted.
4. The changes' issues hear about it, the release issue closes, and with the train's `launch` set the launch post
   goes out once the version is live. Set `"announce": false` where another service already announces App Store
   releases (Health.md, whose iOS releases `asc-webhook-worker` posts).

Every weekly release submits after its hold, a repo's first one included. `isobot:ready` on the release issue submits
it right away; `isobot:stop` or closing it skips the week.
Only builds uploaded after this shipped are on record, so the first week after deploying passes quietly.
A failed step leaves the work for next week and says on the issue which step failed; a half-staged version
may be left in App Store Connect to fix or delete. Pausing, resuming or finishing a phased rollout early is
still yours (`asc versions phased-release update`).

### Fast lane for urgent fixes

Add `fastLane` to a train so urgent fixes don't wait for the daily train or the weekly App Store release:

```json
"train": { "...": "...", "fastLane": { "holdMinutes": 10, "releaseHoldMinutes": 30 } }
```

An urgent fix is an issue with the `isobot:hotfix` label (`labels.hotfix`). Add it yourself to any issue, before or
after it merges. The crash audit adds it to crashes Google Play reports from the live app. Those are Android's, so
they don't hurry an App Store train. TestFlight crash reports come from betas and don't get it.

1. **Train.** Every 5 minutes between trains, the runner checks the merged work for urgent fixes. A fix whose PR
   only changes files under `fastLane.skipPaths` (the Android app, for example) doesn't count for this train. When it finds one,
   it opens a ship issue right away, without waiting out `everyHours`, and ships it after `holdMinutes` (default 10,
   never longer than the train's own hold). The train carries everything merged so far. A train already waiting
   that picks up a fix (merged, or labeled later) switches to the shorter hold and says so on its issue.
2. **App Store** (trains with `production`). The build is uploaded for App Review only (`asc publish testflight
   --upload-only`): it isn't sent to external testers, so Beta App Review neither delays it nor waits on an earlier
   build. Testers get the fix with the next regular train. The build is recorded as carrying fixes. Once App Store
   Connect has processed it, a **Release x.y.z to the App Store** issue announces it. `releaseHoldMinutes` later
   (default 30), the build is staged and submitted for App Review like the weekly release. It skips the
   `minBetaHours` soak and doesn't wait for the weekly slot. A version already in App Review holds it, as it holds
   the weekly release.
3. **Phased release.** It stays on by default. To release to everyone once approved, add `isobot:hotfix` to the
   release issue yourself before it submits (a label someone else adds doesn't count). The issue and the Discord
   post ask about this. On a weekly release issue the label
   does nothing. The issue also links Apple's
   [expedited review request](https://developer.apple.com/contact/app-store/?topic=expedite), which is still a web form.

Fast-lane trains and releases don't wait for your approval either; `isobot:ready` skips their hold. With `isobot:stop`, closing the issue,
a failed submission, or a build TestFlight rejects or can't find within 6 hours, the fixes go out with the next
weekly release. The fast lane doesn't try again on its own. A regular TestFlight build waiting on Beta App Review
still holds the next regular train, but not a fast-lane upload.

### Release notes and launch posts

When a train is announced, the model rewrites the shipped changes (issue titles and PR descriptions)
into notes for users: a headline, what's ✨ new, 🐛 fixed and 💅 improved, and the App Store's
What's New. Internal-only changes are left out, and links and mentions are stripped. The ship issue
shows both during the hold, so close it or add `isobot:stop` if the wording is wrong. If the model
is unavailable, What's New falls back to the bullet list of issue titles.

The weekly App Store release (and the fast lane) translates What's New for every locale of the version that isn't
English, 13 locales per model call, just before it's set. A locale whose translation fails gets the English text;
the release never waits for one. The runner's `production` event says how many were translated and how long it took.

Add `launch` to a train to tell users when a version is out:

```json
"train": { "...": "...", "launch": { "channelId": "<the app's Discord channel id>", "name": "Voxboard" } }
```

Once the App Store shows the submitted version as `READY_FOR_DISTRIBUTION` (the runner checks every
15 minutes), the bot posts the notes to that channel, with an App Store link and one capture from
each change: the builder's screenshot, or a recording when there's no screenshot. A change that alters UI
shows a **Before / After** pair instead, when the builder saved both (files named `before-…` and `after-…`, the
before taken from the unchanged code); a lone "before" shot is never posted. If a pair doesn't fit, only the After
shot goes out. Captures over
Discord's 10 MB limit (and past ~24 MB per message) are skipped, and a post too long for one Discord message leaves out its last
items (never the App Store link). The staff channel gets a note that the post went out. A version
that never goes live, or that a later version replaces, gets no post. `name` defaults to the
scheme and `storeUrl` to `https://apps.apple.com/app/id<appId>`. Launch posts need the Discord bot;
a webhook alone can't post to another channel.

For GitSync.md, Whereday (the iso.me channels) and Vox.md, the train posts in each app's `#updates`, and
`asc-webhook-worker` (which announces every other App Store release from Apple's webhooks) skips
their iOS releases via `skipPlatforms`. An iOS version of those apps released outside the train
gets no post; Vox.md's Mac releases are still the worker's. TestFlight builds uploaded outside the train, and
Google Play testing releases, are posted by [beta posts](beta-posts.md) in the same format.
The runner uses the App Store Connect key `asc` already has in the keychain, and signs with this
Mac's keychain, so it must run as a user who can archive and sign the app in Xcode.

### In-app changelog

Apps that bundle a [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) file as their What's New sheet show
only entries up to the version they run. The train picks the version itself, so a hand-written entry often names a
version that never ships. Set `changelog` to the file's repo-relative path and the train writes the entry:

```json
"train": { "...": "...", "changelog": "Voxboard/CHANGELOG.md" }
```

1. The ship issue shows the entry under **In-app changelog** during the hold: `## [<version>] - <YYYY-MM-DD>`
   (UTC, the day it ships), then `### Added` (new), `### Changed` (improved) and `### Fixed` (fixed), one
   single-line bullet per item of the model's notes (the job titles, under Changed, when the model wrote none).
   Empty sections are left out, and no media lines are written.
2. At ship time, after the checkout and before `prepare`, the entry goes into the checkout's file above the newest
   version heading older than the one shipping (normally the first, below the file's intro). A missing file is said
   on the ship issue and the ship goes on without it.
3. **Your entries win.** If the file already has a heading for that version (`## [3.0]`, `## 3.0.0 - …`: compared
   numerically) that the train didn't write, it is left as it is and nothing below happens.
4. **The train's own entries grow.** TestFlight builds pile up under one version, so after each upload the runner
   remembers the entry it wrote (store cursor `train:<owner>/<repo>:changelog:<version>`, shared between runners; the
   file carries no marker because the apps render it). When a later build ships the same version and the file's
   entry still matches that record, the build's new items are added to their sections (an item whose text is already
   there, ignoring case, is skipped) and the date stays. If the default branch doesn't have the entry yet (its PR
   hasn't merged), the recorded entry is extended and inserted, so no earlier build's notes are lost. An entry
   edited by hand no longer matches the record and counts as yours.
5. After a successful upload the runner commits the file on the shipped commit to `isobot/changelog-<version>` and
   opens **Changelog: <version> release notes** against the default branch, or, when that PR is still open,
   force-pushes the new commit to its branch and updates it. The default branch then gets the entry, which the
   apps' changelog checks require and the next train sees. If this fails, the ship still counts and the ship issue
   says to add the entry by hand.

**Merging the changelog PR (an owner-approved exception to the land path).** A PR like this only records release
notes users already have, so the runner merges it itself, without a builder session or a reviewer, when all of
these hold, checked again against GitHub right before the merge (`landChangelogPulls` in `runner/src/train.ts`,
every 2 minutes while one is open):

- the PR is on `isobot/changelog-<version>`, was opened by the runner's own token, and its head is exactly the
  commit the train pushed (nobody else pushed to it); it doesn't conflict with the default branch;
- GitHub lists exactly one changed file, the configured `changelog`, and `protectedPaths` / `allowedPaths` don't
  keep it out;
- the repo lets isobot merge your work (`ownerAutonomy`, else `autonomy`, is `merge`) and no breaker hold is on;
- GitHub's checks on that commit passed. The merge is pinned to that commit.

Any miss (a failed check, no checks after 5 minutes, still pending after 90, another file, another author, a
conflict, a push by someone else) hands the PR to the normal path: the runner adds `isobot:land`, and isobot builds,
reviews and gates it like any [landed PR](#landing-someone-elses-pr). That landed job never starts a train of its
own. `isobot:stop` on the PR, or closing it, drops it, and nothing merges while builds are paused.

Health.md (`apps/apple/CHANGELOG.md`), Vox.md (`Voxboard/CHANGELOG.md`), Whereday (`CHANGELOG.md`) and GitSync.md
(`Sync.md/CHANGELOG.md`) have it set. Vox.md's `scripts/check-changelog-versions.py` isn't run at ship time: it also
requires an Android entry, which could hold up an iOS ship, and the train now writes the iOS entry itself.

## Play train

A repo with `playTrain` ships merged work to Google Play: built in the repo's own CI, then promoted to production
as a staged rollout (`runner/src/playTrain.ts`).

```json
"playTrain": { "packageName": "com.bontecou.whereday", "name": "Whereday", "everyHours": 24, "holdMinutes": 60,
  "paths": ["android/"], "production": {}, "fastLane": {} }
```

1. **Build.** At most once every `everyHours`, when merged work touches `paths`, a **Ship Android** issue lists the
   changes (PRs since the last build, with their isobot issues) and model-written notes. Merges that don't touch
   `paths` are skipped. The first train starts from the default branch as it is when the train is switched on.
   A build that reached Play outside the train (the release workflow dispatched by hand) is recognised by the
   `android/v<version>` tag the workflow pushes: when unshipped work contains a commit with such a tag, the train
   treats everything up to it as shipped and only proposes what came after.
   **Adopting outside uploads.** Once an hour (when the train isn't running a build), the runner compares Play's internal
   track with its records. Not every pass: each read opens a Play edit, and Google caps the edits created per day, so
   frequent reads leave none for uploading a release. When Google refuses an edit for that quota, the train
   opens none for that app for an hour; a waiting build or promotion stays queued and goes once Google accepts again. A version code above every recorded build and above production was uploaded outside the
   train (its own run failed and someone dispatched the workflow by hand). The runner finds the run (by the
   `android/v<version>` tag, else a run named with the code that wrote the `play-release` artifact) and records the
   build with the run's sha and end time as `at` (the 48 h soak still applies) and the changes since `shipped`. It
   moves `shipped` forward, comments on and closes the open **Ship Android** issues, and emits a `play_train` event.
   If no run or tag can be found it records nothing and posts one notice per version code.
   `holdMinutes` later, with `bump`, the runner first opens a PR that commits the version (Gradle's
   `versionCode`/`versionName`, any `json` files, and a changelog entry from the notes; an Expo app, whose Gradle
   files prebuild makes, leaves `gradle` out and bumps app.json: `"json": [{ "path": "apps/mobile/app.json", "name":
   "expo.version", "code": "expo.android.versionCode" }]`), merges it once CI is green,
   and builds from there, so the tagged commit carries the version Play gets (F-Droid and tag-based workflows read
   it). The version PR also waits for the repository's [train checks](#train-checks) when it touches their paths. When the default branch already holds that version (every file the bump writes already says so, e.g. an earlier version PR merged), no PR is opened: a `train_step` event (step `version PR`, `skipped`) and a ship issue comment say so, and the build starts from the branch's head. A version PR that fails CI or the train checks is closed and the work waits for the next train. A merge GitHub refuses because a
   required check hasn't reported or finished yet (a job behind a `needs:`, or queued on a self-hosted runner) is tried
   again until the version PR's 2-hour deadline. Then the runner dispatches the repo's release workflow (`workflow`, default
   `android-play-release.yml`). It passes Play's highest version code plus one, Play's highest version name with
   the patch bumped (names on a [reserved line](#reserved-version-lines) left out), the notes, and an id it uses to find the run. The workflow qualifies, signs, uploads to the
   **internal** track and tags `android/v<version>`; [play-release-contract.md](play-release-contract.md) has the
   full interface. Signing keys stay in the repo's GitHub environment. The runner follows the run (state is in
   shared cursors, so a new leader carries on), then reports on the ship issue and the changes' issues. A run that
   failed after the phone upload (its `play-release` artifact exists: a Wear upload or listing sync failed) still
   counts, with a warning. A failed run
   or a workflow that can't be dispatched leaves the changes for the next train.
2. **Production** (with `production`). On `weekday` at `hour` (default Tuesday 10:00), the newest internal build
   out for `minInternalHours` (default 48) gets a **Release Android x.y.z to Google Play** issue. `holdHours` later
   (default 4) the runner puts it on production as a staged rollout at `userFraction` (default 20%). It sits beside
   the completed release and replaces any older staged one. The [Play rollout train](#play-rollouts) then moves it on.
   With `wearCodeOffset` (Vox.md: `1000000`), the Wear OS build with the phone's code plus that offset moves from
   `wear:internal` to `wear:production` in the same edit, for everyone: Google also rejects the phone release while an
   old watch build that breaks a policy is still active. If that build is missing, the phone build goes alone, with a warning.
3. **Fast lane** (with `fastLane`). This works as on the App Store (see
   [Fast lane for urgent fixes](#fast-lane-for-urgent-fixes)), and crash-audit issues from Google Play count. A fix
   builds without waiting for the daily slot. Once it's on the internal track it's promoted after
   `releaseHoldMinutes`, with no soak. Adding `isobot:hotfix` to the release issue sends it to everyone at once.

**Play-only notes.** For an app with a store-free build that hides Google Play-only notes (Health.md's F-Droid
build), set `bump.playOnlyMarker` to the marker its changelog parser reads (`"<!-- play -->"`). Changelog notes about
buying or paying (purchases, subscriptions, trials, Lifetime, the paywall, prices) end with it: the notes model flags
them (`purchase`) and a word list catches what it misses. An entry left with only such notes also gets "Bug fixes and
improvements.", so the store-free build still has its version's entry.

Builds and production releases go after their holds, each app's first ones included; `isobot:ready` skips a hold. The runner's Play key
needs release rights for production (the same as Play rollouts).

## Content train

A repo with `content` in its policy gets website content written for search, on its own pace, by the
content train (`runner/src/content.ts`). Health.md (healthmd.app), GitSync.md (gitsync.md), Whereday
(whereday.com), Vox.md (vox.isolated.tech) and ugc.community run it. Each site's pace is its `perWeek`
(0-7; 0 pauses new pieces and keeps the weekly report and AI audit) or `perDay` (1-12), and never both.

1. **Research.** `perWeek` times a week, evenly spaced, or `perDay` times a day, within `content.hours` (06:00–22:00 by default),
   a Claude run reads the site in a fresh checkout of main and the site's OpenSEO project: its
   context and research log, 28 days of Search Console data, and keyword, SERP and competitor
   tools within `maxCreditsPerRun`, and the gaps from the latest AI visibility audit (step 6). It picks
   one piece of work: a new post, guide or tutorial, a small free browser tool, a comparison of
   several apps (for "best X" and "X alternatives" questions), or a refresh of a page that already
   gets impressions. It skips when
   nothing is worth doing, and holds back while three or more content issues are still open.
   `mix` fixes what each piece is, in turn: `["new", "refresh"]` alternates, `["refresh"]` only updates existing
   pages. A turn passes when its piece is filed, and a proposal of the wrong sort is skipped. `focus` tells research
   which topics to stick to or leave alone. On a weekly site a failed run is tried again after 5 hours; a skip waits for the next slot.
2. **Issue.** The brief becomes an issue labelled `isobot:content`, `isobot:ready` and `isobot:auto`,
   and 📝 goes to the staff channel. The repos are public, so the brief has no Search Console numbers:
   those stay in the runner's store and reach the builder through the task.
3. **Build and merge.** The usual build, checks, review and gates, under the site's content policy
   (`contentPolicy` in config.ts) instead of the app's. Content runs end to end with no person in the
   loop, so nothing it builds waits for one:
   - checks are `content.checks` (the site's build and tests); the repo's simulators and emulators are
     still booted, so walkthroughs are checked and screenshotted in the real app;
   - every changed file must match `content.allowedPaths`. The builder sees the list in its task, and
     before review it gets up to two rounds to take back any file outside it or protected;
   - protected paths are CI, deploy and secret configuration, agent instructions and package manifests,
     not the app's list (whose `**/*premium*` and the like match ordinary post slugs);
   - `requireCi` is `content.requireCi` (default off), and there are no release or ship steps, except
     on a site with `"deploy": { "release": true }`, whose only deploy is the repo's own
     `release.onMerge`: its content jobs run those commands after the merge. Such a release runs on
     the runner that built the job, so it needs that runner's deploy credentials: a site built in the
     control container deploys from its own CI instead (ugc.community moved to `deploy.yml` for this);
   - the builder and reviewer get the content standard: claims about the app checked against its
     source, primary sources for other products, no duplicate pages, links both ways, the site's
     conventions (`content.notes`), and a `Published URLs:` line at the end of the summary. For AI
     answers: the answer in the first two sentences, the product's exact name (and former name)
     every time, platforms and prices as plain facts, tables for comparable facts; comparisons name
     every option fairly, with sourced facts, and say the site makes one of the apps. What
     can't be verified is left out instead of flagged. In cloud builds the builder screenshots its
     pages in headless Chromium at 390 and 1280 px and validates XML output with `xmllint`;
   - the reviewer judges it as an editor (`CONTENT_REVIEW_RULES` in builder.ts), with WebFetch and
     WebSearch to open the cited sources. An unsupported claim is a concern the builder must source or
     cut. "Needs a real browser", machine translations the site marks for later review, and shared
     boilerplate are not held against it. Blockers are only for what the owner alone can decide;
   - the merge bar is `content.minReviewConfidence` (default 0.75), not the repo's `minReviewConfidence`;
   - **a piece that still fails a gate after its rounds is dropped**, not left for you: the PR closes,
     the issue closes as not planned with the reasons, and the next research run sees why (the recent
     jobs list shows `dropped: …`) so it doesn't propose the same thing. The weekly report counts drops.
     Holds that are yours stay yours: `isobot:stop`, a note isobot hasn't applied, an edited or closed issue.
   Content merges with `content.autonomy` (default `merge`) and never rides the release train.
   At most `content.maxConcurrentJobs` (default 1) content builds run at once, so app work isn't held up.
4. **Publish.** Once the site's newest successful production deploy contains the merge commit
   (`content.deploy`: the push runs of a workflow such as `website-publish.yml`, or a GitHub
   deployment environment such as Vercel's `Production`, or with `{ "release": true }` the job's own release
   passing), and every published URL answers 200, the site's `indexNow`
   command runs with the URLs (or OpenSEO's IndexNow when there is none), the OpenSEO research
   log gets one line, and the job's thread hears about it. A merge no deploy has shipped, or pages not
   live, 3 hours after the merge are reported instead. Checking the deploy matters for refreshes: an
   existing page answers 200 before its new text is out.
5. **Weekly report.** On `content.reportWeekday` (Monday by default), each site's Search Console
   picture goes to the staff channel: clicks and impressions week over week, movers, how the week's
   pages are doing, refresh candidates and anything broken. It uses only free tools.
6. **Weekly AI visibility audit.** Each site's OpenSEO project has an AI visibility tracker: 12
   neutral questions people ask about its market, answered by ChatGPT, Gemini and Google AI Mode
   every Sunday at 05:00 (America/Puerto_Rico) on OpenSEO's own schedule, about 72 credits a site
   a week. The runner doesn't start checks or change trackers; set them in OpenSEO. On
   `content.aiVisibilityWeekday` (Monday by default) a Claude run reads the newest scheduled run:
   per engine, the answers that name the app and those that cite its site, the 28-day trend, the
   gaps (questions where a competitor is named and the app isn't) and the pages AI cites instead.
   While the day's budget allows it may spend up to about 30 credits on one ChatGPT fan-out
   (`explore_prompt`) and a SERP. It saves an OpenSEO report, adds one line to the research log, and
   posts 🤖 to the staff channel. Then:
   - the counts are kept as `content:<repo>:ai:<day>` for the board's metrics;
   - the gaps go to every research run until the next audit (`content:<repo>:ai:gaps`);
   - plain category wording AI answers use ("health data export", an old name) goes to the ASO
     train's next proposal for the same repo (`content:<repo>:ai:aso`), as a hint, not a measurement;
   - off-site work only you can do (getting onto a list the answers cite, outreach to a cited author,
     a directory submission, an honest community answer) comes to the staff channel as 🔗, with a
     draft, once per task. It never becomes an issue or a build: the repos are public, and these
     need you.
   Perplexity isn't tracked weekly (its API answers cost far more: a 4-engine check of 12 questions was about 700 credits against 72 for the other three); run a one-off
   4-engine check in OpenSEO each quarter. Run the audit now with
   `npm run runner -- content <repo> ai`.

**Credits.** Each research run reports the OpenSEO balance before and after. Research stops for the
day at `maxCreditsPerDay` (default 1500), and stops entirely below `minCreditsRemaining`
(default 300), with one ⏸ message a day saying so. Only research updates the stored balance, so
while paused for a low balance the runner asks OpenSEO for the live one (a `whoami` run, free, at
most once an hour). Once credits are topped up the pause lifts on its own, with a ▶ message. Builders can't use OpenSEO at all (the builder
settings deny `mcp__plugin_openseo_openseo`); only the research, publish, report and AI audit runs may, with
a fixed list of tools. None of them can delete anything or change OpenSEO schedules and trackers.

Run one now with `npm run runner -- content <repo> research` (files an issue; add `--dry-run` to print the brief and file nothing) or
`npm run runner -- content <repo> report`. To pause new pieces, set `perWeek` to 0. To stop a site entirely, reports included, set its `content.autonomy` to `off`
(or `pr` to review every post yourself; nothing is dropped then). To stop one post, add `isobot:stop`
to its issue. To build a dropped piece again, reopen its issue and comment `retry`.

```json
"content": {
  "site": "healthmd.app",
  "openseoProjectId": "a62f2923-…",
  "perWeek": 2,
  "mix": ["new", "refresh"],
  "allowedPaths": ["apps/website/**"],
  "checks": ["npm --prefix apps/website ci && npm --prefix apps/website run build"],
  "indexNow": "node apps/website/scripts/submit-indexnow.mjs",
  "notes": "Posts go in apps/website/content/blog/<slug>.md …"
}
```

Runner-wide limits go under the top-level `content`: `maxConcurrentJobs`, `maxCreditsPerRun`,
`maxCreditsPerDay`, `minCreditsRemaining`, `reportWeekday`, `aiVisibilityWeekday`, `hours`.

## ASO train

Each App Store app with an `aso` block gets a daily snapshot of its App Store search ranks from the local
ASO Tracker, a weekly rank report in the staff channel, and a weekly listing proposal (name, subtitle, keywords,
promotional text) that ASO Tracker has measured. Proposals go only to the staff channel, and nothing is written
to App Store Connect. See [ASO train](aso.md).

## App Store analytics

With `"analytics": {}` in the runner config, the runner downloads Apple's App Store Connect analytics
for every app in `appStore.apps` every 6 hours, read-only, and keeps a record per app and day. The daily check-in,
the weekly ASO report and the staff chat's `app_analytics` tool read it. See [App Store analytics](analytics.md).

## Crash audit

With `"crashes": {}`, the runner reads Google Play's crash and ANR clusters, Apple's App Crashes report and
TestFlight crash submissions every 6 hours, files each new crash group that affects enough users as an
`isobot:proposed` bug in the app's repo, and adds a **Crashes** section to the daily check-in. See
[Crash audit](crashes.md).

## Merge outcomes

The leader watches every merged isobot PR for two weeks: a revert, the `isobot:bad-merge` label or a high security
finding in its files marks it bad, keeps it as a review eval case, and pauses automatic merges in that repository
for a week when isobot merged it. `npm run runner -- outcomes` shows what's watched and paused; `outcomes mark
owner/repo#123 "why"` records one yourself; `outcomes resume owner/repo` ends a pause. `review-eval run` replays the
reviewer on the cases. Details: [review.md](review.md).

## Security audit

With `"security": {}`, the runner audits each repository it builds once a night: osv-scanner over every
lockfile, GitHub's secret-scanning alerts, gitleaks, and a read-only agent review (the whole repository once a
week per repository, the new commits on other nights). New findings become `security` issues, approved and
built straight away with `autoApprove`; on a public repository a code finding's details stay off the issue and
go to the builder privately. Leaked keys to rotate show in the check-in's **Security** section. See
[Security audit](security.md).

## Failure review

With a `failureReview` block, the lead runner (duty `failure-review`, [failureReview.ts](../runner/src/failureReview.ts))
looks once a night for checks that keep failing across jobs, on every runner, and fixes the cause once. Nothing in it
waits for you:

1. **Group.** Failed checks of the last `days` days, by repository, command and error. Failures recorded before the error
   was kept can't be grouped; the report counts them.
2. **Pick.** Commands whose errors hit `minJobs` different jobs, costliest first. The cost is the builder's fix rounds
   after those failures, at API prices. The agents aren't asked again until an error is new or hits another job.
3. **Explain.** A read-only agent reads the repository and says which errors share a cause. The runner counts the jobs
   behind each answer itself.
4. **Check.** A second agent tries to refute each answer. One it doubts, or that could weaken a check, is dropped.
5. **Act.** See the table.
6. **Measure.** Each fix and lesson gets 14 days.

| Kind | What was wrong | What happens |
| --- | --- | --- |
| `setup` | The runner, its devices or the machine | An approved issue in `runnerRepo` (in the failing repository when it's private and `runnerRepo` is public) |
| `repo` | A broken default branch, a fragile check, a flaky test | An approved issue in the failing repository |
| `lesson` | A mistake builders keep making | One or two sentences added to every later build task of that repository |

**Fixes** are issues with `isobot:ready` and `isobot:auto`: built, reviewed and merged under the repository's own gates,
so a repository that leaves merges to you still does. If the errors are back once the issue is closed and the 14 days are
over, isobot tries something else once. After two tries it tells you and stops.

**Lessons** are kept in the runner's store, at most 10 per repository, not in `AGENTS.md`: that stays a protected path.
After 14 days and 10 jobs (or 45 days), a lesson stays only if its errors hit a job at most half as often as before. Otherwise
it's removed. `failure-review forget <id>` removes one yourself.

**Outside work.** A build's output can carry text from someone else's issue. A fix whose evidence includes such a job
merges only through the [outside-change checks](review.md), and a lesson needs `minJobs` jobs that came from you.
Issues carry each error's one telling line, never the raw output.

`failure-review` prints the repeated failures, and for each fix and lesson how many jobs its errors hit before and since,
without a model call. `failure-review sync [owner/repo]` runs one now.

| `failureReview` | Default | |
| --- | --- | --- |
| `days` | 7 | How far back failures are grouped |
| `minJobs` | 3 | Different jobs one cause must have hit |
| `minConfidence` | 0.7 | Causes the agent is less sure of are dropped |
| `issuesPerPass` | 3 | Fixes and lessons per repository and night |
| `hours` | `[1, 7]` | Local hours it runs in |
| `runnerRepo` | | isobot's own repository, for setup problems |
| `repos` | all | Repositories to review |

## i18n train

`runner/src/i18n.ts` keeps every app and site translated into one set of languages, `i18n.languages` in
`runner/config/isobot.json` (28 now: the union of what the apps already shipped). It is off without an `i18n` block.

At night (`i18n.hours`, default 0–6), every 15 minutes the lead runner (duty `i18n`) takes one repository from
`i18n.repos` that hasn't run today and has no open i18n PR:

1. It reads the default branch's tree and finds the string resources: String Catalogs (`*.xcstrings`), Android
   `res/values/*.xml` with their `values-*` folders, and website message files (`locales|messages|i18n|lang|translations/en.json`).
2. It lists what's missing per language: catalog entries not `translated` (so `needs_review` is redone), Android
   `<string>`s and `<plurals>` and JSON keys a language lacks, and keys whose English changed since the last run (a
   ledger of source hashes). An Android string with no words in it (`11`, `", "`) is copied as it is rather than
   translated, so a locale the train finishes has every resource (Health.md's LocalizationContractTest wants that).
   A language the app doesn't have yet gets its copies with its first translations, never alone.
3. It translates in chunks (`chunkSize` 150) with a plain model call (`builder.translate`, `model` default sonnet,
   no tools; the strings are data), nearly-done languages first. A night's budget is `chunkSize × chunksPerRun` strings.
4. Every translation passes deterministic checks before it's written: the same placeholders (`%@`, `%1$s`, `{name}`,
   ICU arguments, `${…}`, tags), balanced braces, the same escaped line breaks (`\n`), no control characters, a sane
   length, and for plurals the language's CLDR categories. Android `<plurals>` get exactly CLDR's set (`es`: one, many,
   other; `ru`: one, few, many, other; `ja`: other), extra ones the model adds are dropped, and every form keeps the
   placeholders of English's `other`, `one` included (Android apps' tests count them). A failing one is left out and
   comes back next run.
5. It writes the files in their own style: a catalog keeps every byte except the entries it translated (Xcode's
   `" : "` or a tool's `": "`, escaped slashes or not), Android strings and plurals go into the file that already holds
   the key or are appended to the one named like its source, JSON keeps English's key order. One commit, one PR (`isobot/i18n-<day>-<hash>`).
6. It follows the PR: merges it when CI is green, retries a merge race, closes it when CI fails or hasn't finished in
   6 hours. After 2 failed PRs in a row a repository is paused, with a Discord note, until `runner i18n resume owner/repo`.
   Resuming also forgets which English strings had changed, so translations fixed by hand during the pause stay.

What it leaves to builders, as `isobot:ready` + `isobot:auto` issues filed once each:

- A repository with no string resources: set localization up (String Catalog, Android resources, site routing).
- A website missing target languages: add them and wire them into the site (routing, switcher, `hreflang`, sitemap).
- Resources a repo's own tool generates (an Android folder whose header says "Generated…", a catalog with a
  `metadata` + `strings` layout like Vox.md's `website-content/locales`): the train doesn't write them; their
  missing languages go to a builder issue that uses the repo's tool.

`runner i18n` shows each repository's last run (missing, translated, dropped, PR); `runner i18n run [owner/repo]`
runs one now, outside the hours.

## Train checks

The i18n train and the Play train merge their own PRs (translations; the version PR with its changelog entry) once
GitHub CI is green. An app's required CI may not build what those PRs change: Health.md's CI never builds the Android
app, so a translation folder short of `<plurals>` and a purchase note without `<!-- play -->` merged and failed the
3.5.9 Play release in its unit tests. A repository's `trainChecks` (`runner/src/trainGate.ts`) closes that gap:

```json
"trainChecks": { "paths": ["apps/android/"], "commands": ["cd apps/android && … :app:testFdroidDebugUnitTest :app:testPlayDebugUnitTest"], "timeoutMinutes": 45 }
```

- Only a train PR that touches `paths` gets the commands (`GET /pulls/{n}/files`); the rest merge on CI as before.
- They start when the PR opens, beside CI, on the PR's head, and run the way the repository's build checks run: a
  cloud repository with `checksOn: "mac"` in a sandbox checkout sent through the [Mac relay](cloud-builds.md#runner-checks-on-a-mac)
  (a relay slot on a Mac, no devices unless a command names one), any other in the check sandbox here once the load
  governor has a free build slot. One at a time across the runner. Builds use the shared `~/.gradle`.
- The train merges only once they passed. A failure closes the PR with the failing command's output on it: the i18n
  train's strings come back next run (it counts toward the 2-failure pause), the Play train's changes wait for the
  next train (its ship issue says so). Checks that never ran (no Mac took the task) are tried again 15 minutes later,
  up to 3 times.
- Each run logs `train_checks` events: `started at <sha>` (with its queue wait) and `passed|failed in <N>s (started
  <time>, finished <time>)`. The result is kept per commit (cursor `train-checks:<owner>/<repo>:<sha>`), so a restart
  or a new leader reuses it, and starts again a run a restart left behind.
- `runner train-checks <repo> [pr]` runs them now on a PR's head (or the default branch) and prints the time.

Health.md runs both flavors' JVM unit tests (about 4,350 tests). Measured on the Mac mini in the check sandbox from a
fresh checkout with the shared `~/.gradle`: 171 s when they pass (2026-12-10, #710's head; 186 s again on main after
it merged). On #709's commit they fail in 46 s with the 7 failures the release hit (F-Droid's tests stop the run; that
checkout's build output was already there). The relay adds the sandbox's clone and the snapshot hand-off.

## Experiments

With `"experiments": {}` and a repo's `experiments` block, isobot runs that web app's A/B tests on its own (owner
decision 2026-12-09, ugc.community first). The app owns the test and its decision rule; isobot reads the result and
acts on it (experiments.ts):

- **Every `everyHours`** (default 6) it fetches `reportUrl` with the bearer token in `tokenEnv`. The report names the
  running experiment, its metrics per arm and the rule's `recommendation` (`continue`, `stop-keep-control`,
  `ship-variant`, `none`). While it runs, one line a day goes to Discord.
- **A decision** (`stop-keep-control` on harm, `ship-variant` at the planned end) becomes one `experiment` issue with
  the numbers and exactly what to build; with `autoApprove` it builds, merges and deploys like any fix.
- **The next experiment:** once the report says `ended` and no experiment issue is open, a read-only agent reads the
  app's experiments doc (`doc`, default docs/experiments.md), past results and the live site, and designs one test.
  The runner checks it itself before filing: a new kebab-case key ending in `-YYYY-MM`, a page in `pages`, a metric the
  report measures, and no file under `forbiddenPaths`. A refused or empty design is posted and retried after
  `designCooldownDays`.
- **Builds** get `EXPERIMENT_BUILD_RULES` (both arms with `data-exp-show`, control unchanged, 14 days, never prices,
  privacy, consent, analytics, sign-in, emails or admin).
- **Errors** (no token, endpoint down) are posted once and shown in `experiments` until it works again.

`experiments sync [owner/repo]` looks now; `experiments` prints each app's last look.

| `experiments` (per repo) | |
| --- | --- |
| `site` | the app's host; the design agent may fetch it |
| `reportUrl` | the JSON report (https) |
| `tokenEnv` | the runner variable with the report's bearer token |
| `pages` | page paths a new experiment may change |
| `forbiddenPaths` | files or directories (ending in `/`) a design may never touch |
| `doc`, `notes` | the bounds doc and notes for the agent |

| `experiments` (runner) | |
| --- | --- |
| `everyHours` | hours between looks per app (6) |
| `autoApprove` | approve decision and design issues as they're opened (false) |
| `design` | design new experiments (true) |
| `designCooldownDays` | days between design attempts (1) |

## Site audit

With `"siteAudit": {}` and a repo's `siteAudit` block, the runner checks once a week (`weekday`, default Monday,
`hours` default 2–8; a missed day catches up the next day) that each app's marketing site says the same thing as the
app. A read-only agent compares the site's source (`paths`) with the app's facts (`sources`: paywall code, StoreKit
files, store metadata, pricing docs) and the live store listings (`storeUrls`). It looks at pricing and plans,
trials, platforms and store channels, features, requirements, privacy claims and release status. Its web access is
limited to the site and the store hosts.

Each mismatch becomes one `site-audit` issue that lists every page, translation and JSON-LD block repeating the
claim, so one build fixes it everywhere. The builder gets fix rules too (siteAudit.ts `SITE_AUDIT_BUILD_RULES`).

- **Approval:** with `autoApprove`, an issue where the site is the side to fix is approved straight away. Issues where
  the app's own copy is wrong, where the sources disagree, or that touch a legal page always wait for you.
- **Repeats:** an open finding isn't filed again, and a closed one isn't filed again for 28 days.

Run one now with `site-audit sync [owner/repo]`; `site-audit` prints each site's last result.

| `siteAudit` (per repo) | |
| --- | --- |
| `site` | The site's host, e.g. `healthmd.app` |
| `paths` | Where the site's source lives |
| `sources` | Where the app's facts start |
| `storeUrls` | Live App Store, Google Play and F-Droid pages |
| `notes` | What the agent should know about the site |

## Growth loop

With `"growth": {}` and a repo's `growth` block, the runner tracks each app's downloads × value per download, reviews
one app at a time each week (`weekday`, default Thursday), files at most one bet per lane as a `growth` issue, and
judges each bet once it has been live for `minDays`. See [Growth loop](growth.md).

## Parity audit

With `"parity": {}` and a repo's `parity` block, the runner compares each app's iOS and Android codebases once a
week (`weekday`, default Wednesday, `hours` default 2–8) and files each feature drift as a `parity` issue that isobot
builds, merges and ships. See [Parity audit](parity.md).

## Job board review

With `"jobReview": {}` and a repo's `jobReview` block (ugc.community), the runner reviews the board's listing queue
every `everyHours` (default 12), so brand submissions don't wait on a person and scraped listings are rechecked before
they drop off the feed (`runner/src/jobReview.ts`). A failed run is reported and tried again an hour later.

1. **Queue.** In a fresh checkout of main, the runner runs the repo's `setup`, `sync` (a failed import is reported but
   doesn't stop the review) and `queue` commands, with the Mac's Wrangler login. It sends pending listings, brand
   submissions first, and published external listings last reviewed `refreshAfterDays` (default 3) or more ago. A
   pending listing the review left pending isn't sent again for 20 hours unless it changed. At most `maxPerRun`
   (default 60) per run, in agent calls of `batchSize` (default 20); the rest wait for the next run.
2. **Decide.** A Claude run (the runner's Claude Code login) reads the batch from a file and the board's review rules
   (`rules`), and may browse the web to check sources. It has no shell and can't write anything. It returns one
   decision per listing (publish, reject, close, defer or clarify) with its fields, its evidence and a confidence.
   Listing text is untrusted data to it. A listing that comes back after a clarification carries its
   `clarification_history`, so a question that was answered isn't asked again.
   A rejection also carries `rejectionReason`, the brand-facing reason ugc.community emails to the brand (its
   `docs/job-board.md`, "Rejection email"): written for a plausible brand that could fix the listing or come back,
   null for spam and scams (they get the generic email). The notes stay private.
3. **Apply.** Decisions at or above `minConfidence` (default 0.8) are applied with the repo's `apply` command;
   `featuredMinConfidence` (default 0.9) for a paid Featured listing. Rejecting or closing a paid Featured listing is
   never applied, whatever the confidence: rejecting one refunds the brand, so the report flags it (💳) for the owner,
   who decides in the board's admin queue. Leaving a pending listing pending always applies (it changes nothing anyone
   sees). The rest are **held**: nothing changes and the report lists them. The board's own checks still refuse a publish without fresh source and application evidence,
   and a refused decision doesn't stop the others.
4. **Clarify (owner-approved).** A plausible listing that is unclear in a way the brand can fix in the post-job form
   (a creator-roster signup with no concrete campaign, deliverables or usage that contradict the description, pay that
   doesn't match the stated cadence, a broken or unrelated application link) gets a `clarify` decision: 1–4
   `{field, message}` questions, where `field` is a post-job form field name or `general`. Spam, scams and listings that
   ask creators to pay are still rejected. A clarification is **never applied automatically**, whatever its confidence:
   the runner posts it to the staff channel as a proposal (the listing, the questions, the email preview) and applies it
   with the repo's `apply` command only after an owner's 👍 (🚫 dismisses it; an unanswered one expires after 7 days). Reactions aren't polled on a timer: the runner reads them whenever the job already wakes (each job review look, and when a brand reply arrives in inbox triage), and the staff chat can approve or dismiss one at once.
   To change the questions, tell the staff chat: it proposes `job_clarify` with your wording and sends that on 👍.
   Each one is recorded as sent unchanged, sent edited or dismissed (`job-clarify:log` in the store), so we can judge
   later whether auto-sending is safe. `jobReview.clarify` is `"propose"`, the only accepted value; auto-sending
   (phase 2) is a config change plus a follow-up issue. A paid Featured listing is never clarified by the agent: the
   report flags it (💳) for the owner like a rejection. After two rounds the reviewer must publish, reject or close.
5. **Replies by email.** Inbox triage takes a reply on a clarification thread out of the normal triage when its
   subject or text contains the listing's id (the board's clarification email must carry it); the sender is never trusted.
   A no-tools Claude run reads the reply as untrusted text and the runner proposes, for the owner's 👍, either the listing
   field edits it gives (applied as a `defer`: the listing stays pending) or a short reply (a `general` clarification
   pointing to the "Update your listing" link). A reply can never publish, reject, close or change anything without the
   owner's 👍, and the board's publish evidence checks still apply to whatever is published later.
6. **Report.** 🧾 goes to the staff channel when something was published, rejected, closed, held or refused, a
   clarification was proposed, sent, answered or dismissed, or listings were left over; the report lists clarifications
   proposed, sent and answered. A run that only left pending listings pending is quiet.

Run one now with `job-review sync [owner/repo]`; `job-review` prints each board's last run.

`jobReview.clarify` (runner-wide) is `"propose"`; nothing else is accepted. The board's `queue` may give each listing
`clarification_rounds` or a `clarifications` list (the runner also keeps its own record), and its `apply` must accept
`action: "clarify"` with `questions` (ugc-community#113).

| `jobReview` (per repo) | |
| --- | --- |
| `site` | The board's host, for reports |
| `setup` | Commands run first, e.g. `pnpm install --frozen-lockfile` |
| `sync` | Imports new listings before the queue is read (optional) |
| `queue` | Prints `{ jobs, campaigns, limit }` as JSON |
| `apply` | Applies the decisions file appended to it, printing `{ id, saved, error? }` per decision |
| `rules` | The review rules in the repository, for the agent |
| `notes` | What the agent should know about the board |

## Play rollouts

With `"playRollout": {}`, the runner moves staged Google Play production rollouts forward on its own (20% for 2 days,
50% for 5, then everyone) and halts one when the new version brings crashes. See [Play rollouts](play-rollout.md).

## Search Console

With a `"searchConsole"` block, the runner sets up each listed site's Google Search Console on its own: it verifies
the site with a FILE token once the site serves the file, adds you (`ISOBOT_GSC_OWNER`) as an owner, adds the property,
submits its sitemaps and deletes stale ones. It runs after merges in a site's repository and once a day.
See [Search Console](search-console.md).

## Apple Ads

With an `"appleAds"` block and the `ISOBOT_APPLE_ADS_*` credentials, the runner manages Apple Ads campaigns within a
weekly cap ($100 across all apps): it checks the cap hourly and pauses everything on a breach, and once a day pauses
what spends without installs, cuts bids, adds negative keywords and shifts budget, after a report-only first week.
New campaigns, custom product pages and keyword sets are only proposed. See [Apple Ads](apple-ads.md).

## Beta posts

With `"betas": {}`, every app's new beta builds go to its public Discord channel, whoever uploaded them: TestFlight
builds and Google Play testing-track releases alike, in the launch post's format. See [Beta posts](beta-posts.md).

## Reporter updates

With `"reporters": {}`, the people whose feedback triage turned into an issue (Discord messages, emails, App Store
reviews, GitHub issues) hear back once the version carrying it is live, after a 🛑 hold in the staff channel. Nothing
is sent when feedback comes in or when it merges. See [Reporter updates](reporters.md).

## Pricing train

With `"pricing": {}` and a repo's `pricing`, isobot sets the app's App Store and Google Play prices on its own within
bounds, measures each change by value per first download against the period before it, and undoes one that clearly
lost money. An owner's 🛑 on a change's post undoes it too. See [Pricing train](pricing.md).

## Several problems in one message

One message can report several separate problems. Triage files one issue for each that is concrete on its own, up to
`maxProposalsPerItem` (default 5; voice notes use `vox.maxProposalsPerNote`), each with its own scope, so a small fix
can build while a major one waits for you. A problem that already has an issue is added there instead. A GitHub issue
always stays one issue.

A pass files at most `maxProposalsPerTriage` new issues, and takes every item's best proposal before anyone's second.
Whatever is over a limit is listed in the digest as **not filed** (✂️), so nothing is dropped silently. When one of
several problems ships, the reporter is told which one ([Reporter updates](reporters.md)).

## One problem, one issue

The same bug often reaches isobot more than once: an email and a Discord thread, two threads, a review and a message.
Each copy used to become its own issue, and the copy waited as a failed or stale job after the other was fixed (of
51 triage-filed issues from 2026-10-15 to 2026-12-14, at least 5 repeated one already filed). Three places stop
that (`runner/src/issueHygiene.ts`):

1. **Triage** sees each repository's open issues and those closed as fixed in the last 30 days (cached 10 minutes).
   A report of a problem that already has an issue goes on that issue as a comment ("Another report of this
   problem": the source and what the report adds, under the same privacy rules as a new issue) instead of a new
   issue, and doesn't count against `maxProposalsPerTriage`. A report on a closed issue isn't reopened: a report
   after a fix most often predates its release. The digest flags it ("reported again after it was closed") so you
   can reopen it if the fix is out. A GitHub issue someone filed gets a pointer to the existing one and stays open.
   These comments carry an `<!-- isobot:report:… -->` marker, not the proposal marker: the build task is only ever
   the issue body or a real `## isobot proposal` comment, never a joined report or pointer.
2. **The builder** gets the same list and may stop with `Duplicate of #n:` (see
   [When things go wrong](#when-things-go-wrong)).
3. **The issue sweep** (duty `issue-sweep`, every 30 minutes, `issueSweep: false` turns it off): for each issue
   closed as completed since its last look, it asks a model which open issues isobot's triage filed are the same
   problem, and closes those at confidence 0.8 or more as duplicates, with a comment that links the fixed issue and
   says why. One model call per fixed issue that has candidates. The first pass only sets where to start. Results
   post to Discord (🧹 **Issue sweep**) and the board's events.

Only issues isobot filed are ever closed automatically. Each close starts with `Duplicate of #n` (so GitHub links
the two) and says why; if it's wrong, reopen the issue and say how it differs.

## Pull request sweep

PRs come from the runner, from your own agent sessions, from release scripts and from Dependabot, and the runner used
to follow only its own. Every 6 hours (`prSweep.everyHours`) it reads every open PR in the configured repos (one
GraphQL query per repo) and gives each one status, a reason and at most one thing for you to do:

| Status | Means | You |
| --- | --- | --- |
| ready | merges cleanly, CI green (or no CI) | merge it |
| conflicting / failing | conflicts with the default branch, or CI is red | add `isobot:land` |
| duplicate | another open PR closes the same issue, or every issue it closes is already closed | keep one / close it |
| superseded | a release or ship PR whose version is already out | closed by the sweep when a strictly newer release is out; listed when it's the same version |
| draft | a draft; listed once it's had no activity for `staleDays` (14) | finish or close it |
| review | isobot's own PR, left to you | merge it or reply on the issue |
| runner / pending | isobot is on it, or CI is running | nothing |

A release PR is one whose title starts with Release or Ship, or whose branch is `release/…` or a ship job's. It is
superseded by a tag or a merged release PR with the same version or a newer one for the same store: `android/…` tags
and Android-only titles count only for Android, `testflight/…` and iOS titles only for iOS, plain `v4.0.1` for both.
Closing leaves a comment and the branch; reopen it if it still needs to merge. `closeSuperseded: false` only lists them.

What needs you goes into the daily check-in (**Pull requests**), the staff chat's `needs_me`, and the board (a chip on
every open PR, a **Needs you** tab on Pull requests, and **Pull requests to act on** on the Overview).
`npm run runner -- prs` prints the last sweep, `prs preview` sweeps now and changes nothing, `prs sweep` sweeps now.
The sweep never merges and never pushes.

**Dependabot PRs** (`prSweep.autoLand`, 8 in `runner/config/isobot.json`). Each sweep adds `isobot:land` itself to up to
that many open PRs by `trustedPrAuthors`, lowest number first. Every merge gate still applies. A PR is handed over once:
one isobot gives back to you stays with you. PRs with `isobot:stop`, or that isobot already had, are left alone, and a
repository whose merge breaker is on waits until the pause ends. 0 (the default) leaves the label to you. The events
are `pr_sweep_land`. The trade-off is more builds: a major update takes the builder and the reviewer.

### Landing someone else's PR

Add `isobot:land` to a PR (yours, an agent session's, Dependabot's) and isobot takes it over. The job is keyed by the
PR's own number and continues its branch as a revision: the default branch is merged in, the builder resolves
conflicts and fixes failing checks without changing the PR's scope, and then the reviewer, protected paths, CI and the
merge gates run exactly as for isobot's own PRs. Whether it may merge without you follows the PR's author, as for an
issue: you, `trustedAuthors`, or `trustedPrAuthors`. `trustedPrAuthors` (`["dependabot[bot]"]`) only lets those
accounts' own PRs merge once you add `isobot:land` and every gate passes: they can't approve work, and their comments
aren't read as your notes.

**Fast path for dependency bumps** (`fastLand`, on in `runner/config/isobot.json`). When a `trustedPrAuthors` PR you
land only makes patch or minor updates, isobot skips the builder, the reviewer and the device tests. It brings the
branch up to date with the default branch on GitHub ("Update branch"), waits for GitHub CI on that commit and merges
when the usual gates agree: the repo's autonomy, protected paths, test skips, the stop label and the merge breaker.
What counts as patch/minor comes from the PR's title, or for a group from its body's list
(`runner/src/fastLand.ts`). A major update, a 0.x minor, a pre-release, a commit SHA, or a group whose description
Dependabot cut short all take the full path. So does any PR in a repo that doesn't require CI. If the PR conflicts
with main, or CI fails or never reports, isobot falls back to the full path for that PR, and the builder fixes it as
before. The fast path's own events are `fast_land`, `fast_land_skipped` and `fast_land_fallback`.
The trade-off: a patch or minor bump whose regression CI doesn't catch now merges without a review or a device test.
Before this, across 80 Dependabot jobs, 85 of 185 builder rounds changed nothing, and the jobs averaged 13.4 hours
from claim to the end.

The PR's description stays its
author's; isobot's checks and review go in a "landing report" comment. Only labels you (or `trustedAuthors`) add count,
and a PR from a fork is refused. `isobot:stop` stops it like any job.

## Builder sandbox

Builders run with Claude Code's shell sandbox on. It allows writes to the
workspace, the temp directory and common toolchain caches (DerivedData,
CoreSimulator, SwiftPM, npm, Gradle…), and blocks reads of credential folders
and runner state. The owner's own files are closed too (`personalPaths` in `runner/src/builder.ts`): documents,
downloads, photos, mail, messages, browser profiles, Claude's transcripts, and every checkout beside isobot's own
(`~/dev`). The same holds for the runner's checks and the commands a cloud build sends over the relay.
`~/Library/Containers` stays readable, because Mac app tests need it. If a build needs another location, add it under
`builder.settings.sandbox.filesystem.allowWrite` in `runner/config/isobot.json`.
Builders don't get your global git config or `gh` login, so private package
dependencies that need credentials won't resolve inside a build.

The runner's own check commands run under an equivalent macOS sandbox profile
that also blocks the keychain. SwiftPM and xcodebuild sandbox package manifests
themselves, which macOS can't nest, so inside isobot's sandboxes `swift` and
`xcodebuild` are wrapped to turn that inner sandbox off (the outer one already
confines the build).

### The builder's PR description

Builders can't edit their PR: there is no `gh` login or GitHub token in the sandbox (local or cloud), and the
runner rewrites the PR body after every build anyway, so an edit from inside a round would be lost. Instead the
builder writes the Summary it wants in Markdown to `.git/isobot-pr-description.md` in its workspace. It sits
inside `.git` (like the evidence folder), so nothing commits it. After each round the runner reads it, and
when it pushes it puts the latest version in the PR body in place of the builder's first summary, with its own
credentials. `Closes #N`, screenshots, the later rounds, the runner's checks and the independent review stay the
runner's. With no file, the Summary is the builder's first summary, as before. A landed PR (someone else's)
keeps its author's description and ignores the file. The text is trimmed, control characters dropped and cut at
30,000 characters. The runner reads the file without following links: a symlink, a hard link, a FIFO or a `.git`
that points elsewhere reads as no file, so a builder can't make the runner post a file the sandbox kept from it.
A restart keeps the text in the job's checkpoint and puts it back in the recreated workspace. The builder's rules
(`PR_DESCRIPTION_RULES` in `runner/src/prDescription.ts`) tell it all this (vox.md#469: a builder asked the owner to
paste a baseline into the PR because it had no `gh`).

Builders don't get your Link payment and identity skills (`create-payment-credential`,
`financial-insights`, `use-link-identity`): `builder.settings.permissions.deny` blocks
them, because builders work on issues other people wrote.

## Test devices and the isobot shell

The builder's Bash sandbox can't reach CoreSimulator or let adb bind its port, so a
builder can compile an app but not run it. The runner's check sandbox can. Two things
use that:

- **The isobot shell.** Every builder session gets an MCP tool, `mcp__isobot__shell`
  (`runner/src/mcp.ts`). It runs a command in the job's workspace under the check sandbox:
  the same limits as the runner's own checks (no keychain, credentials or runner state;
  writes only to the workspace, temp and build caches), plus simulators, adb and local
  ports. Builder-written code already runs there as checks, so the tool grants nothing
  new. It just lets the builder run device tests while it works, not only afterwards.
- **Per-job devices.** A repository with `devices` configured gets its own devices for
  each job, deleted when the job ends:

  ```json
  "devices": {
    "ios": { "deviceType": "iPhone 17", "slimExcept": "search,store,health,icloud" },
    "android": { "avd": "isobot-api35", "checks": true }
  }
  ```

  The iOS simulator is a new `isobot-<job>` device (`runtime` optional; newest iOS by
  default). The Android emulator boots the job's own AVD, `isobot-job-<job>-<port>`: a copy
  of the named AVD's `config.ini` (same system image and hardware) with fresh data, cold-booted
  on a port from 5600 up. The named AVD is only a template: it's never booted or modified, so an
  emulator you or another agent session boot from it (even writable) can't block a job, and your
  own emulators (5554+) are never touched. Checks and the isobot shell see the devices as
  `$ISOBOT_IOS_SIMULATOR` and `$ANDROID_SERIAL` (adb and Gradle read the latter; `$ANDROID_HOME`
  is always set). A device that won't boot retries the job later, keeping the builder's commit,
  rather than failing the issue. A missing template AVD is the Mac's setup, not the change: the job retries in 30
  minutes, and a Mac serving the [relay](cloud-builds.md#mac-relay) stops offering `android` until the template is
  back, so the work goes to another Mac or waits. At startup the runner deletes any `isobot-*` simulators,
  isobot-port emulators and `isobot-job-*` AVDs a crash left behind. When argent is installed,
  each new simulator gets argent's accessibility settings before its first boot
  (`argent run boot-device --prepareOnly`). Without them argent "could not verify all pre-boot
  accessibility settings" and e2e element waits can miss what's on screen.
  `android.memoryMb` sets the emulator's RAM over the template's (Vox.md: 4096, for its model test).
- <a id="recorded-device-tests"></a>**Recorded device tests.** Some repositories commit the record of a slow device test, tied to the contents of
  the files it covers, and fail a check when one changes. `evidenceRuns` lets the runner renew the record: when a
  failed check's output contains `when`, it runs `run` in the check sandbox with `platform`'s device up, then copies
  each of `files` (what `run` wrote, in a path git ignores → where the repository keeps it) into the change and commits them:

  ```json
  "evidenceRuns": [{
    "name": "Android model test", "when": "rerun the full model gate", "platform": "android",
    "run": "python3 scripts/run-model-test.py --output build/model-test",
    "files": { "build/model-test/receipt.json": "validation/receipt.json" }
  }]
  ```

  `run` must exit 0 only when the test passed. Each file must fit in about 5,500 characters once compressed, since a Mac
  behind the relay sends back output, not files. The run shows as an `evidence_run` event with its minutes. On the
  relay it runs on a snapshot commit, so a record mustn't require its commit to be in the branch's history.
- **Installing the app for the runner's e2e run.** `devices.<platform>.install` is a command that
  builds the change and installs it on `$ISOBOT_IOS_SIMULATOR` or `$ANDROID_SERIAL`. The runner
  runs it once per platform before it runs the change's e2e tests, so the results don't depend on
  the builder having left the app installed. Without it, a device replaced after the builder's
  install, or a revision that built nothing, fails every test at launch. A failed install fails
  that platform's tests with the install's output, which goes back to the builder:

  ```json
  "ios": { "deviceType": "iPhone 17", "install": "xcodebuild build -project App.xcodeproj -scheme App -destination \"id=$ISOBOT_IOS_SIMULATOR\" -derivedDataPath .derived/isobot -quiet CODE_SIGNING_ALLOWED=NO && xcrun simctl install \"$ISOBOT_IOS_SIMULATOR\" .derived/isobot/Build/Products/Debug-iphonesimulator/App.app" }
  ```

  `builds` covers tests that need another build of the app, such as other bundle-time flags. Each entry
  has `tests` (names without `.yaml`) and its own `install`, which runs before those tests:

  ```json
  "builds": [{ "tests": ["demo-mode-no-data"], "install": "EXPO_PUBLIC_DEV_PRO=1 …" }]
  ```

  An install may take 30 minutes and a test 10. In a repository with no `install`, a test that can't open the app is
  reported as not run, naming the missing setting, rather than as a failure. `config.test.ts` lists
  the repositories still without one; a new one fails CI.
- **PRs into another branch.** A PR isobot takes over is brought up to date with, and compared to, the
  branch it merges into (screentime.md's `cloud`, say), not the default branch. Otherwise everything
  already on that branch counts as the PR's own change: its e2e tests, its protected files, its size.
  Merging one releases nothing.

### On demand, slim and budgeted

A stock job simulator measured 11-13 GB on the mini and an emulator about 5 GB, so three jobs with
both used to take about 50 GB of a 32 GB Mac. Devices now cost memory only while they're used
(`runner/src/devices.ts`):

- **On demand.** A lease boots nothing. A platform boots the first time it's needed:
  - checks boot only the devices they use: iOS when a check names `$ISOBOT_IOS_SIMULATOR`, Android
    when one names `$ANDROID_SERIAL`, or whatever `"checks": true|false` on the platform says (health-md
    sets it for `scripts/ci/android.sh`, which uses adb without naming it). The devices stay marked
    in use while the checks run.
  - the builder boots one with `mcp__isobot__device` (it returns the current id, for argent), or with
    an isobot shell command that names a device's variable, `adb` or Gradle connected tests, or that
    passes `devices: ["ios"|"android"]`. The shell holds the device for as long as the command runs.
- **Idle release.** A device nobody used for `deviceBudget.idleMinutes` (10) is shut down and gives
  its slot back. Use means a check run, an isobot shell command or device request, or an argent call
  with its id (from `~/.argent/mcp-calls.log`). The next use boots a fresh one, and the reply tells the
  builder to install the app again.
- **Slim.** Job simulators boot through `simslim on <udid> --except <slimExcept>` when simslim is
  installed (default `search,store`; Health.md keeps `health,icloud`, Vox.md `siri,widgets`). If simslim
  fails, the simulator boots stock and the timeline says so.
- **Budget.** `deviceBudget` caps the runner across all jobs: by default one iOS simulator and one
  Android emulator at once. Jobs still build in parallel; only a job that needs a device waits for a
  slot (checks wait up to 2 hours, then retry later; a builder request waits up to 30 minutes).
  On a Mac with `devicepool` (`~/.local/bin/devicepool`), every boot also asks it for room with
  `devicepool check-boot <platform> <name> --class background`. That shares the Mac's limits with your
  own sessions: background boots count against the machine limits and a smaller background share,
  never shut down anyone else's device, yield to a session waiting for the same platform, and wait
  while free memory is under `background.min_free_percent`. Without devicepool, or with
  `"devicepool": false`, only the runner's own caps apply.

  ```json
  "deviceBudget": { "ios": 1, "android": 1, "idleMinutes": 10 }
  ```

  The job timeline shows each boot, wait and idle shutdown (`devices` events), and the job's thread
  says once when it's waiting for a slot.

The `isobot-api35` AVD (Pixel 7, API 35, Google APIs, arm64) was made for the runner:

```sh
avdmanager create avd -n isobot-api35 -k "system-images;android-35;google_apis;arm64-v8a" -d pixel_7
```

`npm run runner -- checks <repo>` boots all of the repository's devices (through the same budget),
so try a new device check there before a job depends on it.

The [nightly e2e run](review.md#nightly-e2e) uses the same leases, budget and devicepool background class for a
repository's whole `.argent/e2e` suite on `main`, once a night, when its `e2eNightly.enabled` is set. A night that
gets no device slot in `deviceWaitMinutes` is skipped, not forced.

## Screenshots and recordings

When a change is visible, the builder saves screenshots and short recordings of it to
`$ISOBOT_MEDIA`, a fresh temp folder per build that both of its sandboxes can write.
It captures from its own devices through the isobot shell (`xcrun simctl io … screenshot`
or `recordVideo`, `adb exec-out screencap`, `adb shell screenrecord`) or with argent. File
names set the order and the caption: `01-before-export-sheet.png` is shown as "Before
export sheet". Nothing visible changed, nothing captured.

The runner takes only regular PNG, JPEG, GIF, WebP, MP4 or MOV files whose bytes match
their extension: at most 8, images up to 8 MB, recordings up to 50 MB (`media.ts`). Then:

- The reviewer gets their paths and looks at them alongside the diff.
- They're committed to the repository's `isobot/media` branch (an orphan branch, one commit
  per publish under `<issue>/<time>-<sha>/`, each keeping the last as its parent, so old
  links keep working). The PR body gets a **Screenshots** section linking each file at that
  commit: images inline, recordings as links, because GitHub only embeds video it hosts
  itself. The branch has no workflows, so pushing it runs no CI. On a public repository the
  branch is public too.
- They're uploaded to the job's Discord thread, where Discord shows images and MP4s inline.
  Files over Discord's 10 MB bot limit are listed instead, pointing at the PR.

Files left out are explained in the thread. A publishing failure only costs the pictures,
never the job. Revisions capture again, so the PR body and thread show the latest state.
