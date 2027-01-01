# The control container

isobot's runner, always on, on Cloudflare. It is the same runner the Macs run (`runner/`), started by the
`isobot-control` Worker (`control/`) in a Linux Container as `ISOBOT_RUNNER_ROLE=control`. The Macs become the
places isobot *runs things* (Xcode, simulators, devices, App Store uploads, the ASO tracker), not where it
decides what to do.

```
 isobot-control Worker            Container (Linux)                         watchdog Worker
 cron every minute ─ start ─────▶ runner, role control ── lease: cloud ───▶ lanes, shared state,
 /restart after a deploy          leads cloudDuties                          job history, store mirror
                                  builds (ISOBOT_BUILDS=on)      ▲
                                    │ cloud builds                │ lease: main (+ cloud while the container is away)
                                    ▼                             │
                                  isobot-sandbox ── relay ──▶ Mac (auto): main-lane duties, Xcode checks, devices
```

## Phases

The move happens in steps, each one reversible by a config change.

1. **Cloud builds** (done): every repository builds in the build sandbox; Apple checks reach a Mac through the
   relay ([cloud-builds.md](cloud-builds.md)).
2. **The store survives a fresh disk**: the runner's SQLite store is mirrored to the watchdog's Durable Object
   SQLite, and a runner on an empty disk restores from it ([runner.md](runner.md#store-mirror)).
3. **The control container leads, one duty at a time**: `cloudDuties` moves duties to the `cloud` lane, which the
   container leads while it's up ([lanes](runner.md#lanes)). Start with duties that need nothing but GitHub
   and the store, then the ones that need more secrets (below).
4. **The Macs keep only what needs a Mac**: the container builds (`ISOBOT_BUILDS=on` in its `RUNNER_ENV`), the
   Macs stop claiming new builds (`ISOBOT_BUILDS=off` in their runner.env) and keep the `main` lane (the duties
   only a Mac can do) and the relay agent. GitHub Actions is the CI gate and deploys the Workers on merge
   (`.github/workflows/deploy-cloud.yml`), which also rolls the container onto the new runner.

## What stays on a Mac

| Duty | Why |
| --- | --- |
| `trains` (TestFlight / App Store uploads) | `asc publish` archives with xcodebuild and signs with the Mac's keychain |
| `aso` | ranks come from the ASO Tracker app (macOS, `~/dev/aso-tool`) |
| `scrawl` | the `scrawl` binary exists only for macOS |
| `handoff` (💻) | opens conversations in Herdr on the owner's Mac |
| Apple checks, simulators, emulators | through the relay, from cloud builds (`checksOn: "mac"`) |

The config loader refuses these in `cloudDuties`. `production` (the weekly App Store release) only calls App Store
Connect's API, so it can move once `asc` has a credentials file in the container (below).

## What a duty needs in the container

Since 2026-12-05 every duty that doesn't need a Mac is in `cloudDuties`, except `content` (below).

| Duty | Needs, in `RUNNER_ENV` / `RUNNER_FILES` |
| --- | --- |
| `auto-retry`, `pr-sweep`, `outcomes` | nothing beyond the base (GitHub token, Claude token for the review eval) |
| `search-console`, `play-rollout`, `play-train` | the Google service account JSON as a file (`.config/isobot/play-isobot-aso.json`) |
| `security` | `osv-scanner` and `gitleaks`, in the image (pinned to the Macs' versions) |
| `failure-review`, `site-audit`, `parity`, `growth` | Claude |
| `experiments` | Claude; each app's report token (ugc.community: `UGC_EXPERIMENTS_TOKEN`, in `RUNNER_ENV_EXTRA`) |
| `triage` | Pi URL/token (Discord, Vox), IMAP passwords, Claude, `asc` for App Store reviews |
| `chat`, `board` | Discord bot token, chat channel, board URL/token; chat's App Store tools need `asc` |
| `analytics`, `crashes`, `betas`, `pricing`, `production` | `asc` (in the image) with `.asc/config.json` + `.asc/keys/AuthKey.p8` as files and `ASC_BYPASS_KEYCHAIN=1`; `ASC_VENDOR_NUMBER`; the Google key |
| `artifacts` | the Claude OAuth token |
| `tree` | Pi URL/token. Its claim markers are store cursors (`tree:intake:*`), so they come back with the store mirror |
| `content` | **stays on a Mac for now**: its research and publish steps use the OpenSEO MCP, which logs in only by OAuth through Claude Code's keychain (no API key) |

`.config/isobot` is on the agents' deny list (`defaultDenyPaths`), like `.asc`, so builders and agents can't read
these key files.

The base `RUNNER_ENV`: `ISOBOT_GITHUB_TOKEN`, `ISOBOT_HEARTBEAT_URL` (the watchdog, for the lease and the store
mirror), `CLAUDE_CODE_OAUTH_TOKEN`, `ISOBOT_DISCORD_BOT_TOKEN` and `ISOBOT_DISCORD_CHANNEL_ID` (job cards and
handover messages), and for builds `ISOBOT_SANDBOX_URL` and `ISOBOT_SANDBOX_TOKEN`. `boot.mjs` fixes the role
(`control`), the runner id (`control` unless set) and `ISOBOT_STORE_MIRROR=1`.

A secret can't be read back, so adding a key to `RUNNER_ENV` means retyping all of it. Put single keys in the optional
`RUNNER_ENV_EXTRA` secret instead; its lines go after `RUNNER_ENV`'s (later lines win):
`printf 'OPENROUTER_API_KEY=…\n' | npx wrangler secret put RUNNER_ENV_EXTRA`, then `POST /restart/<token>`. The
container has `OPENROUTER_API_KEY` this way (the decision model and the second reviewer for outside changes).
It also has `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` this way (a D1-only token), for ugc-community's job
review: the container has no Wrangler login, and a board's `jobReview.env` names are the only runner variables its
commands see past the scrubbed environment. `RUNNER_ENV_EXTRA` is one secret, so `secret put` replaces all of it:
write every key it should hold each time.

Any secret named `RUNNER_ENV_<NAME>` works the same way (appended after `RUNNER_ENV`, in name order), and
`RUNNER_FILES_<NAME>` secrets are merged into `RUNNER_FILES` (later names win a path; one that isn't a JSON object
is skipped and logged). So a new group of keys gets its own secrets and nothing else is retyped. The GitHub App
(isobot's own rate limit, see `runner/runner.env.example`) uses them:

- `RUNNER_ENV_GITHUB_APP`: `ISOBOT_GITHUB_APP_DIR=/home/isobot/.config/isobot/github-apps/isobot` and
  `ISOBOT_OWNER_LOGIN=CodyBontecou`.
- `RUNNER_FILES_GITHUB_APP`: `app.json` and `private-key.pem` under `.config/isobot/github-apps/isobot/`
  (`.config/isobot` is on the agents' deny list).

The container holds these credentials itself, unlike a build sandbox, whose Worker adds them on the way out. The
runner's agents and builders still get a scrubbed environment and Claude Code's sandbox (bubblewrap on Linux),
as on a Mac: the doctor checks bubblewrap at every start and its report is the first thing in the log.
Cloudflare gives the Container's user Docker's default capabilities as ambient ones, which bubblewrap refuses, so
`boot.mjs` starts the runner with them dropped (`setpriv --inh-caps=-all --ambient-caps=-all`); user namespaces
are available, so the sandbox then works in full.

## Set it up

1. Deploy the watchdog first (lanes and the store mirror live there): `npm run watchdog:deploy`.
2. Pick an API token: `openssl rand -hex 32`. Write the container's runner.env (a Mac's, minus Mac paths) and,
   if needed, the key files:

   ```sh
   cd control
   npm ci
   files=$(jq -n --arg g "$(base64 < ~/.config/isobot/play-isobot-aso.json)" '{".config/isobot/play-isobot-aso.json": $g}')
   jq -n --arg t "$CONTROL_API_TOKEN" --rawfile e control.env --arg f "$files" \
     '{CONTROL_API_TOKEN: $t, RUNNER_ENV: $e, RUNNER_FILES: $f}' > .secrets.json
   npx wrangler deploy --secrets-file .secrets.json
   rm .secrets.json control.env
   ```

   Deploying builds the image, so Docker (or Colima) must be running. The first deploy of a new container application can end with "settings were not fully
   applied": run the same deploy again.
3. Within a minute the cron starts the container. `curl https://isobot-control.<account>.workers.dev/status/$CONTROL_API_TOKEN`
   shows it, and `…/logs/$CONTROL_API_TOKEN?tail=200` the runner's output, with the doctor's report first (the
   Container keeps its last 2000 lines in memory; they're gone after a restart). `npm run runner -- shared` on a Mac
   shows `control` holding the `cloud` lane (with nothing in it yet: it idles).
4. Move the first duty: add `"cloudDuties": ["auto-retry"]` to `runner/config/isobot.json` and merge. Watch it
   for a day (Discord: `👑 control took over the cloud lane`), then add the next.
5. For deploys on merge, add the repository secrets `CLOUDFLARE_API_TOKEN` and `CONTROL_API_TOKEN`. Until then the
   deploy workflow skips, and you deploy by hand.

## Phase 4: hand building over

Once the duties you want are in the cloud lane and a few days have gone by without trouble:

1. Add `ISOBOT_BUILDS=on` to the container's `RUNNER_ENV` and redeploy. It claims approved issues beside the Macs
   (claim leases keep them apart). Its cloud builds run Apple checks through the relay like any other.
2. Set `ISOBOT_BUILDS=off` in each Mac's runner.env and restart them. They finish the jobs they have, then only
   lead `main` and serve the relay. A job of theirs that needs a build again (a note on a PR waiting for you,
   `runner verify`) is handed off: the Mac labels the issue `isobot:building`, lets its claim lapse and stops
   renewing it, and a runner that builds takes it over on its next pass, continuing the same PR branch. The Mac
   drops its copy once the new claim shows up.
3. To go back, flip the two settings again.

`ISOBOT_BUILDS=parity` is in between: that Mac builds only the parity audit's issues, which `parity.executor: "mac"`
keeps off the cloud ([parity](parity.md#mac)), and still hands everything else to a runner that builds.

<a id="standby"></a>
## Standby: the container as a backup

A Container bills its memory for as long as it's up: always on, 6 GiB is about $39 a month (measured 2026-12-26,
with the CPU at 2-7%). In **standby** the Macs do its work and it runs only when none of them leads.

```sh
gh workflow run control-mode.yml -f mode=standby   # a backup for the Macs
gh workflow run control-mode.yml -f mode=always    # back to the cloud: always on (the default)
gh workflow run control-mode.yml                   # only look: mode, running, why
```

The mode lives in the control Worker, so a deploy doesn't change it. Give the always-on Mac `ISOBOT_BUILDS=auto` first: it
builds only parity work while the container leads the `cloud` lane and everything once it has been away for 3 minutes
(builds still run in cloud sandboxes where the repository says so), so the one switch moves both.

- **Going off.** The container restarts knowing it's a backup. Once a Mac has held the `main` lane for 10 minutes it
  takes nothing new, hands on its queue and the `cloud` lane, waits for running builds and CI, and exits. The lane
  goes to the Mac with `ISOBOT_LEADER_PREFERRED` before any other. PRs it left open are followed up by the leader
  15-45 minutes later.
- **Coming up.** The Worker's cron asks the watchdog every minute who leads. After 5 minutes without anyone (15 if the
  watchdog doesn't answer) it starts the container, which restores its store from the mirror and takes over.
  When a Mac leads again, it goes off as above.
- **Switching back** to `always` starts it at once; it takes the `cloud` lane as soon as the Mac is between duties.
- **What moves to the Mac** meanwhile: the cloud lane's agents (triage, chat, nightly audits, reviews), and with them
  the outside text they read, in Claude Code's sandbox as before phase 3.

## Restarts and updates

- The cron starts the runner if it isn't running. Five starts in 30 minutes count as a crash loop: then it starts
  at most every 10 minutes, and `status` says so.
- A deploy doesn't restart a running Container, and for a while the Durable Object that runs it is still the old
  version, which would start the old image again. `POST /restart/<token>` stops the runner gracefully (SIGTERM: it
  sends its last changes and hands the `cloud` lane to a Mac), resets the Durable Object onto the deployed version,
  and starts the new image from there; it answers with the running and the deployed image, which must match. The
  deploy workflow calls it after each control deploy and fails if they don't. A restart doesn't count toward the
  crash-loop brake.
- The container doesn't self-update (`selfUpdate` is off for the control role): a merge reaches it through the
  deploy workflow.
- Its disk is gone after a restart. The store comes back from the mirror; bare clones and work folders are
  rebuilt as jobs need them, and cloud builds that were running resume in their own sandboxes: the restarted
  runner clones the repository (or fetches the commit the workspace started from) before it takes each sandbox's
  work in, so a deploy mid-build costs the build a few minutes, not its progress. If work is lost anyway, the job's
  `interrupted` event in `inspect` or the queue says why (the Container's log doesn't survive the restart).
