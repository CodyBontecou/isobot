# Reporter updates

People whose feedback became an isobot issue hear back once the change is **live**: in a store, or on the website for a
website repo. Nothing is sent when feedback arrives, when a proposal is filed, or when its PR merges: only when the
version carrying it is out (`runner/src/reporters.ts`). That holds however the fix shipped: built by isobot, written by
hand or in a Claude session, or submitted by hand as a hotfix (release discovery, below).

| Reported through | How they hear | Notes |
| --- | --- | --- |
| Discord message (an app's category) | The bot replies to their message | Pings only them (`allowed_mentions`). The bot needs Send Messages in that channel. |
| Email (an IMAP account triage reads) | A reply in the same thread, to the sender only | From the account it came to, over SMTP with the same app password (Gmail: `smtp.gmail.com`; others: `ISOBOT_IMAP_SMTP_HOST`). |
| App Store review | A developer response on the review | Public; Apple emails the reviewer. Only for App Store releases. A review that already has a response (yours) is left alone. |
| GitHub issue someone else opened | A comment that @mentions them | Not for issues the owner or a bot opened. |
| Discord DM (`from-discord-dm`) | Not sent: the staff channel tells you to answer by hand | DMs are read from your own account, so isobot doesn't write as you. |
| Vox, Scrawl, Prompt Tree, crashes, security | Nothing | Your own notes, or nobody to tell. |

Each reporter hears **once per store**: an App Store release and a Google Play release are two updates, but only for a
store whose app the fix touched (an iOS-only fix is never announced as "fixed on Google Play"). The messages
are short English templates naming the app, version and store link, and say when a phased release or staged rollout
means automatic updates arrive over the next days.

## How it works

1. **Who reported it.** When triage files a proposal it records the item's reporter for that issue, plus any other
   items in the same batch the model folded into it (`alsoFrom`). Triage is also shown each repo's existing issues (issue hygiene): a report of the same problem is added to that
   issue as a comment (`sameAs`), and its reporter is recorded on that issue, open or closed: a closed issue's fix may
   not be out yet. A report on a closed issue is marked as such, and if the fix was already live when isobot first
   looked, that reporter isn't told it's fixed (they most likely have it and still see the problem; the triage digest
   flags the report instead). Who reported what never goes into an issue (repos
   may be public): it's kept in the runner's shared state, with emails reduced to where the mail is (account, UIDVALIDITY,
   UID). The address and thread are read from the mailbox when the reply goes out.
2. **Which version carries it.** The release steps record the issues they ship as isobot jobs: the weekly App Store
   release (production.ts) and a train that goes straight to App Review (train.ts) when they submit; the Play train
   when it promotes to production (playTrain.ts). Everything else is found by release discovery (below).
3. **Live.** The `reporters` duty asks App Store Connect for the version that is `READY_FOR_DISTRIBUTION` (at most
   every 20 minutes per app) until it is the release's version or a later one that replaced it. It asks for the live
   version, not the newest: while a later version waits for review, the one already live still counts. Play has no such state while Google
   reviews a release, so Play counts as live 24 hours after promotion. A version that isn't live after 30 days is
   dropped without updates.
4. **The hold.** The duty posts every update it's about to send in the staff channel, with the text, and a 🛑.
   `holdMinutes` later (default 60) it sends them, unless someone reacted 🛑, which drops them all. Without a Discord
   bot nothing can be held, so nothing is sent.
5. **Sending.** Each send is written down before it goes, so a crash mid-send never sends twice. A failed send is tried
   on the next two passes, then reported in the staff channel. A GitHub reporter is answered on the issue they filed,
   even when it was folded into another one.
6. **Late reporters.** Someone added after the update went out (a duplicate folded in later) still hears, if they
   reported before it went out: the store opens again and only they are drafted. Anyone who reported after it went out
   is skipped, as they likely still see the problem.

## Finding the release (discovery)

The release steps only know isobot's own jobs. So before each pass, the duty also looks for itself
(`runner/src/reporterDiscovery.ts`), for every issue with reporters that has no release recorded:

1. **The fix.** Once GitHub shows the issue closed as completed, the fix is the merge commit of each merged PR that
   closed it (`Fixes #n`), or the commit that closed it. If nothing is linked: the commits named with
   `reporters fixed-by`, else (a guess) the merged PRs and commits of the same repo that mention the issue and landed
   before it closed; the staff post then says where the guess came from, so a wrong one can be stopped with 🛑. An
   unlinked issue is asked about again every hour, so a PR linked later (`Fixes #n` added to a merged PR's
   description works) is picked up. Closed as not planned: settled, nobody hears.
   **Duplicates.** An issue closed as a duplicate of another (GitHub's duplicate mark, or a `Duplicate of #n` comment
   by the owner, a collaborator or a bot, which is how isobot's builder closes them) hands its reporters to that issue:
   they hear when it ships. A duplicate that doesn't say of which issue is said once in the staff channel and waits.
2. **Which app it touches.** Google Play only if the fix changed a path of the repo's `playTrain.paths`; the App Store
   unless every file it changed is under an `android/` folder. Otherwise that store is settled for the issue.
3. **What's live, from which commit** (read at most every 20 minutes per app):

   | Where | Live | Built from |
   | --- | --- | --- |
   | App Store (`train.appId`) | the `READY_FOR_DISTRIBUTION` version and its build | the TestFlight train's build history, then `reporters built-from`, then the tag `testflight/<version>-<build>`, `appstore/<version>`, `ios/v<version>` or `v<version>` |
   | Google Play (`playTrain`) | the newest production release Google has published (staged rollouts count, and say so) | `reporters built-from`, then the tag `android/v<version>` or `v<version>` |
   | Website (a repo with no app train, with `content.deploy` as a workflow or environment) | the latest successful production deploy | the deploy's commit |

4. **Carried?** If the live commit contains every fix commit, the release is recorded and steps 3–5 above take it from
   there: the updates are held for a 🛑, then sent.

Where isobot can't tell, it says so **once** in the staff channel rather than guessing:

- a live store build nothing traces to a commit (a build made and submitted by hand, without a tag). If you know the
  commit, `npm run runner -- reporters built-from <owner/repo> <appstore|play> <version> <commit>` and the next pass
  goes on; tagging the commit `appstore/<version>` works too;
- an issue closed with nothing linked and nothing mentioning it: add `Fixes #n` to the PR that fixed it, or
  `npm run runner -- reporters fixed-by <owner/repo#n> <commit | #PR>...`, or tell the reporters by hand;
- an issue closed as a duplicate of no named issue: comment `Duplicate of #n` on it;
- an issue in a repo with nothing to watch (no app train, no website deploy signal): tell them by hand.

An issue still not live 45 days after it closed is settled without updates.

State, in shared cursors (one writer per kind, so runners leading different duties never overwrite each other):

| Key | Written by | Holds |
| --- | --- | --- |
| `reporters:<owner>/<repo>/<n>` | triage | the issue's reporters |
| `reporters-release:<store>:<owner>/<repo>/<n>` | the release steps | the store version carrying it |
| `reporters-sent:<store>:<owner>/<repo>/<n>` | the `reporters` duty | the held draft and what went out (or why nothing will) |
| `reporters-built:<owner>/<repo>:<store>:<version>` | `reporters built-from` | the commit a hand-made build came from |
| `reporters-note:…` | the `reporters` duty | which one-time staff notes were posted, and which duplicates were folded (`folded:`) |
| `reporters-fix:<owner>/<repo>/<n>` | `reporters fixed-by` | the commits that fixed an issue nothing links |
| `reporters-seen:<store>:<owner>/<repo>/<n>` | the `reporters` duty | when discovery last saw the fix not yet live there |

## Configuration

```json
"reporters": {}
```

turns it on (and lets triage show the model the open issues). Options:

| Field | Default | |
| --- | --- | --- |
| `everyMinutes` | 15 | How often the duty looks. |
| `holdMinutes` | 60 | How long updates wait for a 🛑. |
| `sources` | all on | `{ "email": false }` turns one off: `discord`, `email`, `appstore`, `github`. |

The duty is `reporters` in `cloudDuties`, beside triage, which has the IMAP accounts and the Discord bot.

## Checking it

`npm run runner -- reporters` lists the releases still being followed, their reporters and where each stands.
`npm run runner -- reporters run` takes each one as far as it goes now (discovery included).
`npm run runner -- reporters live` shows, for every issue with reporters, its fix and per store what's live and whether
it carries the fix. It only reads.

Issues filed before this existed have no reporters recorded, so they get no updates.
