# Growth loop

The ASO, pricing, content and ads trains each move one part of what an app earns. The growth loop owns the result:

**value per day = first downloads × value per first download**

Value per download is the [pricing train's measure](pricing.md#how-it-works): lifetime proceeds plus what each new
subscription is expected to pay, after the store's fee. Free downloads that never pay don't count for much, and
neither does a harder paywall that costs more downloads than it earns. Code: `runner/src/growth.ts`.

## How it works

1. **Score.** For each app and store: the last 28 days against the 28 before, split into what downloads did and what
   value per download did, and marked when the change is within the app's normal swings. Apple Ads' cost per install is set against what a download brings, so paid installs that
   lose money are flagged. The staff channel gets every app's score once a week, before the first review.
2. **Review (weekly, per app).** From `weekday` on, inside `hours`, one app per look (every 20 minutes). A read-only
   agent gets 8 weeks of each funnel step, prices and subscription events, listing changes, every earlier bet with its
   verdict, the lessons so far, and the other apps' scores and lessons. It names the bottleneck and proposes bets.
3. **Build.** A bet becomes a `growth` issue in the app's repository. With `autoApprove`, isobot builds, reviews,
   merges and ships it like other approved work. The builder gets `GROWTH_BUILD_RULES` (one change, no dark patterns,
   no tracking, no price or paywall changes on the side).
4. **Measure.** The clock starts the day the version that carries it is live: isobot's release records say which version, and
   App Store Connect says when it's out. Google Play counts from Google's review, plus 7 days for a staged rollout. After
   `minDays` (28) and `minDownloads` (150), or at `maxDays` (56), the bet's metric is compared with the same number of days
   before, with the pricing train's bootstrap: **better** or **worse** needs 80% of resamples, anything else is
   **unclear**. Value per day over the same windows is reported beside it.
5. **Reflect.** The next review reads the verdict against what was expected, rewrites the app's lessons (at most 12),
   and proposes undoing a bet that made things worse.

## One change at a time

Each app and store has two lanes, and each lane has one bet in flight:

| Lane | Metrics |
| --- | --- |
| installs | `downloads`, `search` (App Store), `pageConversion` |
| proceeds | `trialRate`, `trialPaid` (App Store), `value` |

Prices move the proceeds lane too, so it takes turns with the pricing train: no proceeds bet while a price change is
being measured, no price decision while a live proceeds bet is, and the pricing train goes first after each verdict
(for up to 8 days). A price change, listing change or other bet that still lands inside a bet's windows is named in its
verdict, and the review treats that verdict as weak.

A bet that isn't live 45 days after its approval stops holding its lane.

## What it may do on its own

| Lever | Who decides |
| --- | --- |
| `onboarding`, `activation`, `retention`, `rating-prompt`, `referral` | isobot (with `autoApprove`) |
| `store-assets`, `paywall`, `offer` (trials, free limits, products), `ads` | the owner: the issue waits as `isobot:proposed`, at most 3 per app |
| Listing text and keywords | the [ASO train](aso.md): the review leaves it a note |
| Prices | the [pricing train](pricing.md): the review leaves it a note |

Close an issue as **not planned** to turn an idea down for good. `isobot:stop` cancels a build.

## Private numbers

The app repositories are public. An issue carries only the problem and what to build; the numbers, the reasoning, the
expected effect, verdicts and lessons go to the staff channel and the runner's store. The runner checks each issue's
text for money, percentages and counts of downloads, trials, customers and the like, and doesn't file one that has
any. The isobot repository is public too: keep business figures out of `growth.notes`.

## Limits

- Volumes are small, so many verdicts will be unclear. The review is told the smallest change each metric can show, so
  it favours bets big enough to see.
- `trialPaid` counts trials on the day they end, so the first week after a change still holds trials that began before it.
- It compares before with after, not two groups at once: a season, a feature by Apple or press moves it too.
- Apple's numbers stop at the store and StoreKit. What people do between install and trial isn't measured, and the apps
  stay without in-app analytics.
- A bet shipped outside isobot's release steps has no release record: tell it with `growth live`.

## Configuration

```jsonc
// runner/config/isobot.json; every field is optional, these are the defaults except autoApprove (false)
"growth": { "autoApprove": true, "weekday": 4, "hours": [2, 8], "minConfidence": 0.5, "minDays": 28, "maxDays": 56, "minDownloads": 150 },
"repos": { "owner/app": { "pricing": { … }, "growth": { "notes": "…" } } }
```

An app needs a `pricing` block (`"autonomy": "report"` is enough), which defines its stores and its value per download.
`repos` limits the loop to some of the apps with a block.

## Commands

```sh
npm run runner -- growth                                     # scores, bets, failures
npm run runner -- growth review owner/app --dry-run          # what a review reads and proposes; files nothing
npm run runner -- growth review owner/app                    # review now
npm run runner -- growth track                               # move bets along now
npm run runner -- growth live owner/app 123 2027-01-15       # bet #123 went live that day
```

State in `runner.sqlite` cursors: `growth:bets:<repo>`, `growth:lessons:<repo>`, `growth:brief:<repo>`,
`growth:last:<repo>` (with the seconds the review took), `growth:week:<repo>`, `growth:tracked:<repo>` and
`growth:error:<repo>:<step>`. Events: `growth_review` (with its duration), `growth_issue`, `growth_live`,
`growth_outcome`, `growth_dropped`, `growth_error`.

## Cost

One agent run per app a week on the builder's Claude login (budget class medium), plus the builds: at most one
self-approved bet per app, store and lane at a time.
