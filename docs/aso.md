# ASO train

The ASO train follows each app's App Store search placement and proposes listing changes. It runs in the
[runner](runner.md) on the Mac, next to [ASO Tracker](https://github.com/CodyBontecou/aso-tracker), a local
app that measures App Store search. Code: `runner/src/aso.ts`.

1. **Measure (daily, ASO Tracker).** Each app in the tracker has `autoCheck: daily`, so the tracker checks every
   tracked phrase once a day, spacing out its requests to Apple. Each hour the runner reads each app's board and
   copies newly checked ranks into its own daily snapshot (`aso:<appId>:day:<date>` in `runner.sqlite`, kept 120 days).
   **Tracker health.** Each hourly pass first reads the tracker's `health` tool (aso-tracker#4) and checks it
   (`runner/src/asoHealth.ts`). These count as problems: a store with followed apps where no search has gone through
   in 26 h, or most of the last 24 h's searches were refused; a followed app with no finished check for a day past its
   schedule; a database over 3 GB; or a tracker that hasn't answered two passes in a row. The staff channel hears
   about problems once when they start or change, again daily while they last, and once when they clear (event
   `aso_tracker`). The state is the shared cursor `aso:tracker:health`. The board's ASO train row shows it in one
   line, and research is told when ranks may be days old. In December 2026 Apple refused the tracker's App Store
   searches for a week (Dec 15–21) without anyone noticing; when blocked, the tracker now pauses its scheduled checks
   (1 h, doubling to 12 h, aso-tracker#2).
2. **Report (weekly).** On `reportWeekday` the staff channel gets each app's report: how many phrases rank, how many
   are in the top 10 and top 50, the biggest gains and losses (weighted by demand) against the snapshot from a week
   earlier, and listing phrases that rank nowhere. The first report is a baseline. With [App Store
   analytics](analytics.md) on, it also carries the app's last 7 days from Apple (impressions, product page views,
   page → download conversion, new downloads, proceeds, the first-run paywall's trial and paid rates, paid
   subscriptions) against the 7 before, and research
   gets the same line, so a listing change is judged by conversion as well as by rank.
   With [Apple Ads](apple-ads.md) on, the app's ads week follows its report as a second message.
3. **Propose (every `researchEveryDays`).** After that week's report, a Claude run gets the app's current listing
   (refreshed from App Store Connect), its 150 highest-demand measured phrases, its previous proposal and a
   read-only checkout of the app. It drafts a name, subtitle, keyword field and promotional text, and lists new
   phrases worth measuring. The runner then measures the new phrases (`keywords_import`) and the draft itself
   (`audit.option.add`) through the tracker, and posts the exact diff with those measurements to the staff channel.

   **Measuring window.** After a name, subtitle or keyword change goes live on the App Store, research waits
   `measureDays` (default 18) before drafting again, so each change is judged on at least 14 full days of store
   numbers (Apple's reports lag about two days) and stays up about three weeks between weekly releases. Promotional
   text doesn't count, Google Play isn't covered, and an owner's draft (`aso <repo> set`) or
   `research --dry-run` still works at any time.

4. **Apply.** With `autonomy: "apply"` (Health.md, GitSync.md, Whereday, Vox.md), isobot applies its own proposals; with `propose` (Thumble, while it is new), an owner's ✅
   does. See [Applying a proposal](#applying-a-proposal).
5. **Learn.** Each applied change is kept (`aso:<appId>:history`). Once its version is live, the next research run
   sees how ranks moved since, so it keeps what worked and undoes what lost ground.

Only a proposal (applied on its own, or approved) writes to App Store Connect. Listing text, and the keyword field above all, is private
strategy, so it goes only to the private staff channel, never into GitHub issues: the app repositories are public.

## Applying a proposal

Research also reads the [growth loop](growth.md)'s note about the listing, when its weekly review left one.

With `autonomy: "apply"`, a proposal is applied as soon as it's measured, exactly as a ✅ would apply it, and the
staff channel gets the diff and what was written, for the record. A new weekly proposal replaces one whose fields
haven't gone live yet. Guards that hold either way: the brand stays at the start of the name, Apple's limits are
kept, every claim is checked against the app's code, and no other company's name is added to the name, subtitle or
keyword field (ones the live listing already has are kept).

With `propose`, a proposal's last message carries ✅ and 🛑. Every 5 minutes the runner reads them; only people on the staff chat's
allowlist (`ISOBOT_CHAT_USERS`) count.

- **✅** writes the promotional text to the live version at once (and to an editable version, if one exists), because
  it changes without review. The name, subtitle and keyword field need a new version: they wait until an App Store
  version is in Prepare for Submission (or rejected), then go onto that version's en-US localization and the
  editable app info, and go live with it. The staff channel hears what was written, and where.
- **🛑** dismisses the proposal. One nobody answers expires after 14 days. A new proposal replaces an unanswered one.
- While an approved proposal waits for a version, no new research runs, so nothing is drafted over it.
- The weekly App Store release (`runner/src/production.ts`) stages a version and submits it in the same pass, so
  the version is never in Prepare for Submission long enough for the poll to find it. The release train therefore
  hands the staged version to the ASO train before it sets What's New and submits: the waiting name, subtitle,
  keywords and extra locales go onto it there. A listing write that fails never holds the release; the ASO train
  posts the failure and keeps the draft for the next version. Whoever stages a version by hand can still run
  `aso <repo> apply` right after creating it.
- A failed write is posted once and retried on every poll. Writes go through the runner's `asc` (its App Store
  Connect key), never through ASO Tracker, whose key can't write.

### The owner's own draft

`aso <repo> set <draft.json>` writes a listing the owner decided on, through the same path: it's approved at
once, the promotional text goes live, and the rest waits for the next version like an approved proposal. Fields
the file leaves out stay as they are live; Apple's limits are checked first. Research doesn't draft over it until
it's live, even with `autonomy: "apply"`, and the next research run reads it, with its `note`, as the previous
proposal.

```jsonc
{
  "subtitle": "New subtitle here",
  "keywords": "word,another,third",
  "note": "Why, for the staff channel and the next research run",
  // More locales onto the same version. A storefront can read more than one locale (the US store also indexes
  // es-MX), so a second locale holds words the first has no room for. A missing locale is created, copying the
  // description, URLs and name from `copyFrom` (default: the draft's locale).
  "extraLocales": { "es-MX": { "subtitle": "Second subtitle", "keywords": "more,words,here" } }
}
```

### What "demand" means

ASO Tracker's demand (0-100) counts how many of the top 50 results use the phrase in their name or subtitle, plus a
boost when its stored autocomplete hints have the phrase. Without hints it measures competition, not searches. The
research prompt says so; judge a listing change by search impressions and installs, not by demand-weighted ranks.

### Stale ranks

ASO Tracker empties a phrase's cell when its latest check fails (Apple's rate limit above all). Research then uses
the newest rank in isobot's own day snapshots, dated, and tells the model how many phrases are stale and why, so
tracked-but-unmeasured phrases aren't read as untracked.

Proposals also warn when the keyword field has another company's name (Apple, Obsidian, GitHub…): App Review can
reject that under guideline 2.3.7.

## Configuration

```jsonc
// runner/config/isobot.json
"aso": {
  "cli": "~/dev/aso-tool/bin/aso.mjs",            // or an installed app's Contents/Resources/aso
  "appBinary": "~/dev/aso-tool/release/mac-arm64/ASO Tracker.app/Contents/MacOS/ASO Tracker",
  "appPath": "~/dev/aso-tool/release/mac-arm64/ASO Tracker.app/Contents/Resources/app.asar",
  "reportWeekday": 1, "researchEveryDays": 7, "measureDays": 18, "hours": [8, 22]
},
"repos": { "codybontecou/GitSync.md": { "aso": { "appId": "6758960270" } } }
```

Per app: `locale` (default `en-US`), `storefront` (default `us`), `notes` (brand, tone, phrases to keep) and
`autonomy`: `off`, `report` (snapshot and report only), `propose` (default; applied on an owner's ✅) or `apply`
(applied without asking), and `platform` (`IOS`, the default,
or `MAC_OS`) for where an approved proposal is written. Proposals always keep the brand at
the start of the name. A field over Apple's limit falls back to the current text.

`researchFrom` (`YYYY-MM-DD`) holds the App Store listing research until that day, for when someone is judging the
last change by hand. Owner drafts still apply, and Google Play isn't affected. A past date does nothing.

`mustKeep` lists phrases the listing must keep, enforced in code rather than asked of the model: wherever the live
text has one, a drafted field that drops it falls back to the live text (the staff message says which and why). It
is judged on the whole draft, so moving a phrase from one field to another is fine, and a plural counts. The prompt
names the phrases too. It applies to the fields the train writes (name, subtitle, keywords, promotional text; also
after ASO Tracker fits the keyword field) and, with `play.mustKeep` added, to the Play listing.

The tracker's background process runs under launchd (`~/Library/LaunchAgents/tech.isolated.aso-tracker.plist`,
log `~/Library/Logs/aso-tracker.log`), so daily checks continue after a reboot. The CLI starts the process itself
if it isn't running.

## Commands

```sh
npm run runner -- aso GitSync.md snapshot            # read the board into today's snapshot
npm run runner -- aso GitSync.md report              # post the weekly report now
npm run runner -- aso GitSync.md research --dry-run  # draft and measure a proposal; print it, post nothing
npm run runner -- aso GitSync.md pending             # the latest proposal and how far it got
npm run runner -- aso GitSync.md approve             # same as ✅ (also takes a proposal posted before ✅ existed)
npm run runner -- aso GitSync.md reject              # same as 🛑
npm run runner -- aso GitSync.md apply               # write an approved proposal now, e.g. right after creating a version
npm run runner -- aso GitSync.md set draft.json      # the owner's own draft (see above)
```

## Google Play

A repo's `aso.play` adds its Play app to the train as a second app, named by its package (`aso md.vox.android …`).
It goes through the same steps, with Play's differences:

- **Ranks**: ASO Tracker checks Play's web search daily (its Play support, aso-tracker#1). Play shows at most about
  30 apps per search, so a dash means "not among them", and Play publishes no demand estimate. The weekly report
  gets a separate Google Play section per app.
- **Phrases**: the first research finds no tracked Play phrases and seeds up to 40 from the App Store app's phrases
  with the most demand (same storefront, the listing's script only), measures them on Play, then drafts. Each run's
  `newPhrases` (up to 40) are added the same way. The App Store's demand for a phrase is shown as a hint.
- **Proposal**: title (30 characters), short description (80) and full description (4000) for one language
  (`language`, default `en-US`). Play has no keyword field. A field falls back to the live text when it's over the
  limit, drops the brand, adds another company's name (title and short description), uses words Play's metadata
  policy forbids there (#1, best, top, free, sale, calls to action, emoji, all caps), repeats a word enough to read
  as keyword stuffing, or drops a must-keep phrase the live text has. Every Play app always keeps the other devices
  and surfaces its listing describes (`PLAY_MUST_KEEP` in `listingKeep.ts`: Wear OS, complication, tile, Android
  Auto, Android TV, Google TV, tablet, Chromebook, widget), because Google wants the listing to describe each form
  factor the app ships to: in December 2026 it rejected Vox.md's Wear OS release after an ASO rewrite dropped the
  watch section. Only phrases the live listing has are held, so an app without a watch is not affected.
- **Apply**: an Android Publisher edit that patches only the changed fields and commits. It goes to Google's review
  and is live once approved (usually hours); no release is needed. A field changed in Play Console since the draft
  is left alone. Under managed publishing the commit is saved with `changesNotSentForReview` and the staff channel
  is told to send it from Publishing overview. A failed commit (e.g. while a release is in review) is posted once and
  retried every few minutes. Applied changes go into `aso:<package>:history`, and the next research sees their
  rank movement and Play Console numbers.
- **Repo copy**: with `repoListing` set, the next poll after an apply opens a PR in the app's repository that
  writes the live text to the listing files (only files that differ; `{locale}` in a path is the Play language),
  and merges it once CI passes. A failing CI is posted once and the PR stays open; closing it keeps the repo's text.
  A newer apply closes an unmerged sync PR and opens another. Release workflows upload the repo's listing
  (Health.md's production promotion does), so without this the next release puts the old text back. The PR carries
  only the live listing text, which is public on Play, never the research or rationale.
- **Credentials**: a Google service account (`aso.googleKey`, default `~/.config/isobot/play-isobot-aso.json`)
  invited in Play Console with store presence, app information and bulk
  reports, financial data, release and review-reply permissions. The key file never goes into a repo or a sandbox.

```jsonc
"aso": { …, "googleKey": "~/.config/isobot/play-isobot-aso.json", "playReportsBucket": "pubsite_prod_8478281120215349264" },
"repos": { "codybontecou/vox.md": { "aso": { "appId": "6758967337", "play": { "packageName": "md.vox.android" } } } }
```

`play` takes `packageName`, `language`, `notes` (default: the App Store notes), `mustKeep` (added to the App
Store's), `autonomy` (default: the App Store's) and `repoListing` (the repo's listing files, one per field:
`{ "title": "apps/android/play-console/listing/{locale}/title.txt", "shortDescription": …, "fullDescription": … }`).

## Store numbers in research

Each applied change in the research prompt carries its before/after store numbers: daily installs, page visits,
conversion and paid conversions over up to 28 days either side of the day it went live (App Store analytics, see
[analytics](analytics.md), or Play Console's reports). Fewer than 14 days after it, or fewer than 30 installs a side,
is labeled inconclusive.

## Apple endpoints, and running on Cloudflare

Ranks come from the App Store app's own search endpoint (`search.itunes.apple.com/WebObjects/MZStore.woa/wa/search`)
and its autocomplete (`MZSearchHints`). Apple doesn't document them. The documented iTunes Search API doesn't rank
results the way the App Store does. App details use the documented iTunes lookup API, listings the public
`apps.apple.com` pages, and owned listings the App Store Connect API.

A test on 2026-11-20 ran the tracker's own Apple client, unchanged, in a Cloudflare Worker (colo MIA) on 16 tracked
phrases in the US, DE and JP, at the same time as the Mac:

- The tracker's Apple code bundles for Workers as is. Workers' `fetch` rejects `redirect: "error"`, so it needs a small
  adapter (`redirect: "manual"`, failing on 3xx).
- About 30–55% of searches from the Worker got an empty HTTP 403 from Apple, at both 1.2 s and 4 s between requests,
  while the Mac got none. It looks like Apple blocks some of Cloudflare's shared outbound IPs rather than throttling
  our request rate. Retrying after 0.5 s got all 32 phrase searches through across two runs, at about 1.5 requests
  per phrase.
- When the Worker got an answer, it matched the Mac exactly: the same top 25 apps in the same order and the same
  rank for our apps, on every phrase.

So the measurement could move to a Worker or a Durable Object, with retries and alarm-driven batches. What's
left to port is the tracker's job queue and storage (Durable Object SQLite), and App Store Connect signing (WebCrypto).
Until then the Mac runs it.
