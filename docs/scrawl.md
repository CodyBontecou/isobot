# Scrawl captures from your phone

Hold three fingers on a debug build of one of your apps, talk through the problem, draw on it, and send. The
recording becomes a ready isobot issue in that app's repo, with the contact sheet, keyframes and recording
attached, and the runner starts building it.

```
Phone (ScrawlKit)                 Pi Worker (pi.isolated.tech)        Runner (Mac mini)
three-finger capture ──HTTPS──▶  /api/scrawl/ingest → R2   ◀──poll── /api/scrawl/pending
durable outbox, retries          answers "Sent to isobot"            scrawl import → .scrawl bundle
                                                                     isobot/media branch ← images, mp4
                                 /done: movie deleted   ◀────────── issue: isobot:ready + isobot:auto
```

## How it works

1. **Phone.** The setup link points the app's ScrawlKit at `https://pi.isolated.tech/api/scrawl`. An `https`
   URL puts ScrawlKit in its durable-outbox mode: the recording is saved on the phone first, uploaded on a
   background session, and retried with backoff until a 2xx, so it works away from home and survives the app
   being killed. HTTPS recordings are capped at 3 minutes (`.appFrames`) and 95 MB.
2. **Worker** (`cloudflare/src/scrawl.ts`). `GET /api/scrawl/health` and `POST /api/scrawl/ingest` take the
   pairing token (`SCRAWL_INGEST_TOKEN`). The body is ScrawlKit's frame (a 4-byte big-endian timeline length,
   the timeline JSON, the MP4). The movie goes straight to the `isobot-scrawl` R2 bucket without being held in
   memory. The capture id is a hash of the bundle ID and `recordedAt`, so a resend after a lost reply is a
   duplicate. The reply `{ delivered: true, state: "sent", sessionTitle: "isobot" }` makes the strip say
   "Sent to isobot". A bad frame gets a 4xx, which the phone keeps as a permanent failure with Share.
3. **Runner** (`runner/src/scrawl.ts`). Every `scrawl.pollSeconds` (default 60), while it leads, the runner lists
   `/api/scrawl/pending` with its Pi token. The pairing token can't read this queue. For each capture it:
   - maps the bundle ID to a repo through `scrawl.apps` (longest case-insensitive prefix). An unmapped app is
     logged once and waits;
   - downloads the pair to `~/Library/Application Support/isobot/scrawl/<id>/` and runs
     `scrawl import recording.mp4 --timeline timeline.json --out capture.scrawl` (keyframes, contact sheet,
     transcript);
   - publishes the contact sheet, up to `scrawl.maxFrames` (default 7) keyframes and the recording (under
     50 MB) on the repo's `isobot/media` branch, the same way PR screenshots are published;
   - asks Claude (no tools, the summary only) for a short title and opens the issue `<App>: <title>`. Set
     `scrawl.claudeTitles: false` to use the first sentence said instead, which is also the fallback when Claude
     fails. The issue has the narration from `summary.md`, the images, the
     recording link and the bundle's path on the runner. It is labelled `isobot:ready` and `isobot:auto`,
     because only your paired phones hold the token, so a capture counts as your own ticket;
   - writes `issue.json` beside the bundle, then posts `/api/scrawl/captures/<id>/done`. The Worker deletes
     the movie and timeline and keeps a small meta record, so a late resend still dedupes. If `done` fails, the
     next poll finds `issue.json` and only retries `done`, so no capture ever gets two issues.

The bundle stays on the runner, so a builder (or you) can run `scrawl zoom <bundle> --at 0:12` or
`scrawl frames` for a closer look.

## Privacy

All the app repos are public. The images and recording on the issue are public too, and so is the narration.
Record only what you're happy to publish: sample data, not your real health data, location history or screen time. To keep
one private, discard it on the strip instead of sending.

## Setup

One time, from `cloudflare/`:

```sh
npx wrangler r2 bucket create isobot-scrawl
openssl rand -hex 32 > ../.env.scrawl.tmp && printf 'SCRAWL_INGEST_TOKEN=%s\n' "$(cat ../.env.scrawl.tmp)" > ../.env.scrawl && rm ../.env.scrawl.tmp
grep SCRAWL_INGEST_TOKEN ../.env.scrawl | cut -d= -f2 | npx wrangler secret put SCRAWL_INGEST_TOKEN
npm run deploy
```

The runner needs `ISOBOT_PI_URL` and `ISOBOT_PI_TOKEN` (it has them for Discord triage), the `scrawl` CLI
(`~/.local/bin/scrawl`, or `scrawl.bin` in the config) and the `scrawl` block in `runner/config/isobot.json`.

Pair each phone app by opening its link on the phone (AirDrop it, or paste it into Notes and tap it):

```sh
node scripts/scrawl-link.mjs            # every app
node scripts/scrawl-link.mjs isome      # one app
```

| App | Scheme | Bundle ID |
| --- | --- | --- |
| Health.md iOS | `healthmd` | `com.codybontecou.obsidianhealth` |
| Whereday iOS | `isome` | `com.bontecou.isome` |
| Whereday Android | `wheredayscrawl` | `com.bontecou.whereday` |
| GitSync.md iOS | `syncmd` | `bontecou.Sync-md` |
| GitSync.md Android | `syncmdscrawl` | `com.bontecou.syncmd(.debug)` |
| Vox.md iOS | `voxboard` | `bontecou.Voxboard` |
| Vox.md Android | `voxscrawl` | `md.vox.android` |
| screentime.md iOS and Android | `screentimescrawl` | `tech.isolated.screentime` |
| Thumble iOS | `thumble` | `com.thumble.ios` |
| Thumble Android | `thumblescrawl` | `com.thumble.android` |

Only debug builds include ScrawlKit. screentime.md is an Expo app: its debug builds get ScrawlKit only when
prebuilt with `SCREENTIME_SCRAWL=1` (screentime.md `docs/scrawl.md`), and one link pairs either platform. Opening a new link replaces the Mac pairing: that app's captures then go
to isobot instead of the Mac's Scrawl/herdr. To go back, open a `scrawl link --scheme <scheme>` link from the
Mac; to unpair, open `<scheme>://scrawl?reset=1`.

**Revoking.** Put a new `SCRAWL_INGEST_TOKEN` and re-pair. Phones holding the old token get 401, which shows
"Scrawl link expired" and keeps their recordings until a new link is opened.

## Checking it

```sh
source .env.scrawl
curl -fsS -H "Authorization: Bearer $SCRAWL_INGEST_TOKEN" https://pi.isolated.tech/api/scrawl/health
source .env.prompt
curl -fsS -H "Authorization: Bearer $PROMPT_API_TOKEN" https://pi.isolated.tech/api/scrawl/pending
```

The runner logs `[scrawl] <id> → <issue url>` for each capture, and `[scrawl] … failed, retrying next poll`
when the import or GitHub fails.
