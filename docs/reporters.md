# Reporter updates

People whose feedback became an isobot issue hear back once the change is **live** in a store. Nothing is sent when
feedback arrives, when a proposal is filed, or when its PR merges: only when the version carrying it is out
(`runner/src/reporters.ts`).

| Reported through | How they hear | Notes |
| --- | --- | --- |
| Discord message (an app's category) | The bot replies to their message | Pings only them (`allowed_mentions`). The bot needs Send Messages in that channel. |
| Email (an IMAP account triage reads) | A reply in the same thread, to the sender only | From the account it came to, over SMTP with the same app password (Gmail: `smtp.gmail.com`; others: `ISOBOT_IMAP_SMTP_HOST`). |
| App Store review | A developer response on the review | Public; Apple emails the reviewer. Only for App Store releases. A review that already has a response (yours) is left alone. |
| GitHub issue someone else opened | A comment that @mentions them | Not for issues the owner or a bot opened. |
| Discord DM (`from-discord-dm`) | Not sent: the staff channel tells you to answer by hand | DMs are read from your own account, so isobot doesn't write as you. |
| Vox, Scrawl, Prompt Tree, crashes, security | Nothing | Your own notes, or nobody to tell. |

Each reporter hears **once per store**: an App Store release and a Google Play release are two updates. The messages
are short English templates naming the app, version and store link, and say when a phased release or staged rollout
means automatic updates arrive over the next days.

## How it works

1. **Who reported it.** When triage files a proposal it records the item's reporter for that issue, plus any other
   items in the same batch the model folded into it (`alsoFrom`). Triage is also shown each repo's existing issues (issue hygiene): a report of the same problem is added to that
   issue as a comment (`sameAs`), and its reporter is recorded on that issue when it is open (a closed one is already
   out, so its reporters would never hear). Who reported what never goes into an issue (repos
   may be public): it's kept in the runner's shared state, with emails reduced to where the mail is (account, UIDVALIDITY,
   UID). The address and thread are read from the mailbox when the reply goes out.
2. **Which version carries it.** The release steps record each issue's version: the weekly App Store release
   (production.ts) and a train that goes straight to App Review (train.ts) when they submit; the Play train when it
   promotes to production (playTrain.ts).
3. **Live.** The `reporters` duty asks App Store Connect (`asc status`, at most every 20 minutes per app) until the
   version, or a later one that replaced it, is `READY_FOR_DISTRIBUTION`. Play has no such state while Google
   reviews a release, so Play counts as live 24 hours after promotion. A version that isn't live after 30 days is
   dropped without updates.
4. **The hold.** The duty posts every update it's about to send in the staff channel, with the text, and a 🛑.
   `holdMinutes` later (default 60) it sends them, unless someone reacted 🛑, which drops them all. Without a Discord
   bot nothing can be held, so nothing is sent.
5. **Sending.** Each send is written down before it goes, so a crash mid-send never sends twice. A failed send is tried
   on the next two passes, then reported in the staff channel.

State, in shared cursors (one writer per kind, so runners leading different duties never overwrite each other):

| Key | Written by | Holds |
| --- | --- | --- |
| `reporters:<owner>/<repo>/<n>` | triage | the issue's reporters |
| `reporters-release:<store>:<owner>/<repo>/<n>` | the release steps | the store version carrying it |
| `reporters-sent:<store>:<owner>/<repo>/<n>` | the `reporters` duty | the held draft and what went out |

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
`npm run runner -- reporters run` takes each one as far as it goes now.

Issues filed before this existed have no reporters recorded, so they get no updates.
