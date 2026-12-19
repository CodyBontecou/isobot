# Apple Ads

The runner manages Apple Ads (Search Ads) for the apps through the Campaign Management API v5
(`runner/src/appleAds.ts`). Only Apple Ads for now. It runs on the leader, hourly.

## The cap

**$100 a week across every app.** The owner set it (`appleAds.weeklyCap`); isobot never raises it.

- A campaign's share is its daily budget × 7 (a campaign with only a lifetime budget counts the whole of it). The
  enabled campaigns of the whole org must add up to no more than the cap, other apps' campaigns included.
- Every pass (hourly) reads the campaigns and checks the cap. A **breach pauses every enabled campaign** and posts
  🚨 to the staff channel, whatever the autonomy. So does a budget that can't be checked: a campaign with no budget,
  or one in another currency than `appleAds.currency`.
- Every change isobot makes that could raise spend (a budget raise, enabling a campaign) is checked first against a
  fresh read of the campaigns, with the change applied. One that would go over is refused and logged. Pauses and
  cuts always may go ahead.
- After a breach, bring the budgets down in Apple Ads, then `npm run runner -- apple-ads enable <campaign id>`, which
  checks the cap before enabling.

## What isobot does on its own

Once a day, over the last `lookbackDays` (14) of data, within the cap:

| Change | When |
| --- | --- |
| Pause a keyword | it spent `pauseAfterSpend` ($20) with no installs |
| Pause an ad group | it spent 2 × that with no installs |
| Pause a campaign | it spent 3 × that with no installs |
| Cut a keyword's bid by a quarter (not below $0.10, at most once a week) | it spent $20 and its estimated cost per paying user is over `maxCostPerPayingUser` ($40); for an app with no paying users to estimate from, cost per install over `maxCostPerInstall` ($5) |
| Add an exact-match negative keyword to the ad group | a search term spent `negativeAfterSpend` ($5) with no installs |
| Shift a fifth of a campaign's daily budget to another (at most once a week, the total unchanged) | the worse campaign pays at least 1.5 × as much per paying user (or per install) as the best |

At most `maxChangesPerDay` (20) changes a day. A shift cuts first and raises second, so the total never goes up in
between; if the cut fails, the raise is skipped.

**Report-only first.** With `autonomy: "auto"`, nothing is changed for `reportOnlyDays` (7) after the first
successful read: the day's decisions are listed as "would change" in the report instead. `autonomy: "report"`
stays there. The cap is enforced in both.

## What needs the owner's OK

isobot proposes these in the weekly report and never makes them: new campaigns, new custom product pages, keyword
sets, and raising the cap (a config change).

- **Keyword sets**: the ASO train's newest measured phrases (US) with demand 20+ that rank outside the top 10 and
  aren't a keyword in the app's campaigns yet, most demand first.
- **Custom product pages**: an ad group with 20+ taps whose taps install at under half the app's rate, with its top
  keywords to build the page around.
- **A first campaign**, for an app with none, sized to what the cap has left.

## Success metric

Cost per paying user: spend ÷ paying users. Paying users are new paid subscriptions (subscription charges less
renewals) and lifetime unlocks from Apple's Sales reports ([analytics](analytics.md)). Apple Ads can't see purchases,
so they're estimates:

- an app's paying users from ads = its paying users × the ads' share of its first downloads that week;
- a keyword's or campaign's = its installs × the app's paid rate (paying users per first download over 28 days,
  known once the app has 20 downloads and a paying user in that time).

Cost per install is the secondary signal, and the fallback for an app without a paid rate.

## Report

On the ASO report's weekday (Monday), after its hours start:

- each app's ASO report is followed by its Apple Ads week: spend, installs, cost per install, paying users (est.)
  and cost per paying user for the 7 days to yesterday, every change isobot made, what it would change while
  report-only, and its proposals;
- the staff channel gets one summary: the week's spend, the weekly budgets against the cap, the mode, and each app's
  numbers.

Keyword lists are strategy, so they only go to the private staff channel. Each change is also a runner event
(`apple_ads_change`, `apple_ads_breach`).

## Setup

1. In Apple Ads, Account Settings → User Management, invite an API user with the **API Account Manager** role (it
   needs write access to pause and change budgets).
2. As that user, Account Settings → API: generate a key pair (`openssl ecparam -genkey -name prime256v1 -noout -out
   apple-ads.pem`, then upload the public key from `openssl ec -in apple-ads.pem -pubout`). Apple shows the client
   id, team id and key id.
3. Put the private key at `~/.config/isobot/apple-ads.pem` (outside every repository) and the ids in `runner.env`:

```sh
ISOBOT_APPLE_ADS_CLIENT_ID=SEARCHADS.…
ISOBOT_APPLE_ADS_TEAM_ID=SEARCHADS.…
ISOBOT_APPLE_ADS_KEY_ID=…
ISOBOT_APPLE_ADS_ORG_ID=…            # the org id, top right in Apple Ads
# ISOBOT_APPLE_ADS_KEY=~/.config/isobot/apple-ads.pem
```

Without the credentials, Apple Ads is off.

## Config

```json
"appleAds": {
  "weeklyCap": 100,
  "currency": "USD",
  "autonomy": "report",
  "reportOnlyDays": 7,
  "apps": ["6758967337", "6757763969", "6761960794", "6758960270"]
}
```

| Field | Meaning |
| --- | --- |
| `weeklyCap` | Required. The weekly budgets of all enabled campaigns together may not exceed it |
| `currency` | The org's currency (default `USD`) |
| `autonomy` | `off`, `report` (default: read, report, enforce the cap) or `auto` (also change things, after the report-only days) |
| `reportOnlyDays` | Days of report-only before `auto` acts, from the first read (default 7) |
| `apps` | App Store ids whose campaigns are managed, from `appStore.apps` (default all of them) |
| `lookbackDays`, `pauseAfterSpend`, `negativeAfterSpend`, `maxCostPerPayingUser`, `maxCostPerInstall`, `maxChangesPerDay` | The thresholds above |

## Commands

```sh
npm run runner -- apple-ads                  # mode, cap, every campaign and its budget, recent changes
npm run runner -- apple-ads run --dry-run    # today's decisions, printed; nothing changed
npm run runner -- apple-ads run              # check the cap and make today's changes now
npm run runner -- apple-ads report           # each app's week as the report shows it
npm run runner -- apple-ads pause <id>
npm run runner -- apple-ads enable <id>      # refused when it would break the cap
```

State in `runner.sqlite`: `appleAds:since` (first read), `appleAds:changes` (35 days), `appleAds:week:<appId>`,
`appleAds:would:<appId>`, `appleAds:decided`, `appleAds:report`, and cooldowns `appleAds:cut:<keyword>`,
`appleAds:shift`, `appleAds:neg:<adGroup>:<text>`.
