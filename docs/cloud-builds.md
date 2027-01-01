# Cloud builds

A repository or content site with `"executor": "cloudflare"` builds in a Container on
Cloudflare instead of on the runner's Mac. The heavy part of a job runs there: the clone,
Claude Code, `npm ci` and the site build. The runner stays where it is and keeps every
decision: it claims the issue, reads the builder's commits back, diffs them, runs the gates,
pushes and merges exactly as for a local build.

This is the first step of moving isobot off the Mac. It suits work that only needs Linux, such
as the content train's site builds. App builds that need Xcode, simulators or emulators stay
local.

```
 runner (Mac)                                  isobot-sandbox Worker (Cloudflare)
 claim · gates · push · merge                  one Durable Object + Container per job
   │  start, run command, read/write file  ──▶  /workspace/<job>: clone, claude -p, checks
   │  ◀── git bundle of the builder's commits        │
   ▼                                                  ▼  outbound HTTP (all of it) goes through
 bare clone: diff, ahead, push                     the Worker, which adds credentials
```

## Turn all of it off

`"cloudBuilds": false` at the top of `runner/config/isobot.json` (set since 2027-01-01: the Containers cost too much)
builds everything on the Macs, whatever a repository's or site's `executor` says, new apps included:

- Each Mac takes jobs up to its own limit, under the load governor and the token budget ([runner.md](runner.md#load-governor)).
- `ISOBOT_BUILDS=auto` and `=parity` both mean "on": there is no cloud to leave the rest to. `off` still means off.
- The control container builds nothing, even while it leads as the backup. With every Mac away, jobs wait for one.
- Running cloud builds finish first: the runner restarts onto the new setting once they're done. A PR started in the
  cloud carries on from its branch on a Mac, in a fresh builder session with the job's history.
- Builder-written code, and code from outside contributions, then runs on the Macs, in their check sandbox instead of
  a throwaway Container.

Remove the line (or set `true`) to go back: the `executor` settings are still in the file.

## What changes for a cloud job

- **No Mac slots.** A cloud job doesn't count against the Mac's build slots or the load governor, so the
  content sites build side by side: one content job and one issue job per repository at a time (a fix doesn't
  wait behind a post), `maxCloudJobs` (default 8) in all, `parity.maxBuilds` for [parity](parity.md) builds
  ([runner.md](runner.md#load-governor)).
- **No devices.** The Container is Linux, so `devices` are skipped. Content builds fall back
  to tracing a walkthrough through the source instead of running it on a simulator (the
  content rules already say so). This is also where most of a content job's RAM went on the Mac.
- **No screenshots or recordings.** The builder can't write to the Mac's `$ISOBOT_MEDIA`.
  It can still check its own pages: the image has headless Chromium (screenshots it reads back
  itself) and `xmllint`. Changing the image means redeploying the sandbox Worker.
- **Checks run in the Container.** They have to work on Linux with Node 26, Python 3 and git.
  All the content sites' checks do.
- **The builder can't push.** git reads the job's own repository through the Worker, which adds
  a read token for that repository only and refuses `git-receive-pack`. The runner pushes the
  commit it reviewed, as before.
- **The PR description goes back as a file.** The builder writes the Summary it wants to
  `.git/isobot-pr-description.md`; the runner reads it from the Container after each round and puts it in the PR
  body with its own credentials ([runner.md](runner.md#the-builders-pr-description)). There is no `gh` login or
  GitHub API token in the Container, and none is needed for this.
- **No credentials in the Container.** Claude Code starts with a placeholder token, and the
  Worker replaces it on requests to `api.anthropic.com`. Every other host gets no credentials.
  Plain HTTP is refused. The builder has the rest of the internet over HTTPS, as a local build
  does, so content can be checked against primary sources.
- **Restarts.** The Container keeps running when the Mac or runner restarts. On the next start,
  the runner stops what was running there, commits what the builder left, and resumes the same
  Claude Code session in the same Container. If the Container is gone (idle 30 minutes or
  evicted), the job starts over from the commit the runner kept, which is uploaded as a bundle.
- **What outlives a Container and the runner's disk.** After every builder round (each `capture`) and before a
  Container is destroyed, the runner keeps the sandbox's Claude Code sessions (`/root/.claude/projects`, as
  `sessions.tgz`) and the job's newest work (a bundle on top of `main`, `commit.bundle`) with the sandbox Worker:
  `PUT /keep/<sandbox>/<file>`, in R2 under `keep/` in the `isobot-relay` bucket, never on GitHub (transcripts
  carry private evidence). A new Container for the job gets its sessions back, so a revision days later (a PR
  behind main, a pursuit round) resumes its builder instead of starting a fresh session (vox.md#394). A runner
  whose disk a deploy replaced brings a commit it kept after a restart back from the bundle (health-md#781,
  vox.md#406). Keeping is best effort: a failure is logged, and the job falls back to a fresh session with the
  history brief, or to its PR branch. Kept files expire 30 days after the job's last save (an R2 lifecycle rule:
  `npx wrangler r2 bucket lifecycle add isobot-relay keep-expiry keep/ --expire-days 30`).
- **GitHub throttling.** GitHub sometimes answers the sandbox's clone (or the checkout that fetches
  a partial clone's files) with `429`, even with the Worker's token, because Cloudflare's egress is
  shared. The runner retries in place after 30 s and 2 min, then requeues the job with the usual
  backoff instead of failing it. git's `returned error: 429` and `5xx` count as temporary anywhere.
  A clone that still fails takes its Container with it, so the requeued attempt starts clean; and a
  workspace that was never made (a Container that outlived a failed clone) reads as no workspace, so
  the job clones again instead of stopping at a command the Container can't start there.

## Turn it on for a site

```json
"codybontecou/health-md": {
  "content": { "executor": "cloudflare", "...": "..." }
}
```

`executor` also works at the repository level for ordinary issues, for repositories whose
checks need no Apple tooling.

## Set up the sandbox Worker

The Worker is `sandbox/` (`isobot-sandbox`). Deploying builds its image, so Docker (or Colima)
must be running.

1. Model credentials, billed as API usage:
   - `ANTHROPIC_API_KEY` for Claude Code (console.anthropic.com).
   - `OPENAI_API_KEY` for Codex, if any cloud repository uses it (docs/engines.md).

   Create the AI Gateway named in `AI_GATEWAY_URL` (`sandbox/wrangler.jsonc`) once, in the dashboard
   (AI → AI Gateway → Create, name `isobot`). Model requests then show up there with their cost, and its caching,
   rate limits and logs apply. If you turn on its authentication, add the gateway's token as `AI_GATEWAY_TOKEN`.
   The Containers only ever hold placeholders: the Worker sends the real keys from its own secrets.

   (Older setups used `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, the subscription. It's still read when
   `ANTHROPIC_API_KEY` isn't set, and it goes straight to Anthropic, not through the gateway.)
2. Pick an API token for the runner: `openssl rand -hex 32`.
3. Use a GitHub token that can read the repositories isobot builds. A fine-grained,
   read-only token is enough, because the Worker never pushes.
4. Deploy:

   ```sh
   cd sandbox
   npm ci
   jq -n --arg s "$SANDBOX_API_TOKEN" --arg a "$ANTHROPIC_API_KEY" --arg o "$OPENAI_API_KEY" \
     --arg g "$GITHUB_READ_TOKEN" --arg r "$RELAY_AGENT_TOKEN" \
     '{SANDBOX_API_TOKEN:$s, ANTHROPIC_API_KEY:$a, OPENAI_API_KEY:$o, GITHUB_TOKEN:$g, RELAY_AGENT_TOKEN:$r}' > .secrets.json
   npx wrangler deploy --secrets-file .secrets.json
   rm .secrets.json
   ```

5. In `runner.env`, set `ISOBOT_SANDBOX_URL` (the Worker's workers.dev URL) and
   `ISOBOT_SANDBOX_TOKEN` (the API token).
6. Run `npm run runner -- doctor` (it checks the Worker and the token), then
   `npm run runner -- cloud-smoke health-md --checks`. That runs one real build in a sandbox:
   clone, Claude Code, the site's content checks, and the commit back into a throwaway clone.
   It never pushes.

`INSTANCE_TYPE` in `sandbox/wrangler.jsonc` sets the Container size: a preset name, or a custom size as
`{ "vcpu", "memoryMib", "diskMb" }`. It is 4 vCPU, 6 GiB and 20 GB (`standard-4` with half the memory).
Checks are CPU-bound: on `standard-2`'s single vCPU, ugc.community's install, lint, tests and `cf:build` took about
8 minutes. Cloudflare bills Container CPU by use, so the same work costs about the same on more vCPUs; memory and
disk are billed by size for as long as the Container runs, including while a build waits on a model or a device.
If a build runs out of memory, set `"INSTANCE_TYPE": "standard-4"` and redeploy.
`node scripts/measure-containers.mjs` prints what the Containers cost per day.

## Files on the owner's Mac

With `"ownerGrants": true` a cloud builder also gets `mcp__isobot__request_files`: it asks for a path under the
owner's home, the owner approves or denies it in their `isobot queue` tab in Rex, and an approved copy appears
read-only in `_granted/<id>/` for that job only. See [owner grants](owner-helper.md).

## Mac relay

A cloud builder works on Linux, so it can't run `xcodebuild`, a simulator or an emulator. For repositories with
`"macRelay": true` it gets the same `mcp__isobot__shell` and `mcp__isobot__device` tools a local build has, but
their commands run on a Mac that is connected to the relay:

```
 build Container                      isobot-sandbox Worker                         Mac (runner)
 relay-mcp.mjs  ── snapshot bundle ──▶ Outbound: names the job ── RelayHub DO ◀── WebSocket (outbound)
  shell / device ── task, poll ───────▶  R2: isobot-relay           queue,       ──▶ checkout of the snapshot,
                 ◀── exit + output ────                              per-Mac        check sandbox, job devices
                                                                     slots
```

- **The workspace goes over as a snapshot.** Each call commits the whole workspace (uncommitted and untracked
  files included, ignored ones not) onto a scratch ref without touching the builder's index or HEAD, and uploads a git
  bundle on top of the commit the job started from. An unchanged workspace is the same commit and isn't sent twice.
- **The Mac keeps a checkout per job** (`work/<owner>/<repo>/relay__<job>`), moved to each new snapshot with its
  ignored files (dependencies, build output) kept, so builds stay incremental. Commands run under the runner's
  check sandbox with the job's own devices, exactly like a local build's shell tool. Changes a command makes on the
  Mac don't come back: the builder edits in the Container and runs the command again.
- **A job sticks to its Mac** while that Mac is connected, because its checkout and devices are there. Otherwise a
  task goes to the least busy Mac that has what it needs (`xcode`, `ios`, `android`; a Mac offers a platform its
  device budget can boot, and `android` only while every template AVD the `macRelay` repositories name in
  `devices.android.avd`, or `isobot-api35` when none does, exists on it). The Mac checks again every 5 minutes and
  after a task fails, and reconnects with what it offers when that changes, logging `[relay] capabilities changed
  (-android): not offering android: the template AVD … doesn't exist on this Mac`. Its running tasks carry on. A task waits up to 30 minutes for one. A Mac that disconnects gets 2 minutes to come back
  and say what it's still running; after that its tasks are queued again (twice at most).
- **No credentials cross.** The Container calls the Worker's own host; its outbound handler answers, naming the job
  from the Container it serves, so a sandbox can only submit and read its own tasks. Macs authenticate with
  `RELAY_AGENT_TOKEN`; a Mac only runs tasks for repositories its own config marks `macRelay`.
- **Waiting doesn't eat the build's time.** The hub adds up each job's waiting: time in the queue for a Mac,
  plus the time the Mac reports for the checkout and for waiting for and booting devices (`setupMs`). When a cloud
  builder session reaches its timeout, the runner asks `GET /relay/jobs/:name` and moves the deadline by what the
  job waited during that session, up to one more timeout's worth, as a Mac build leaves device waits out
  (`PauseClock`). A timeout then reads "timed out after 60 minutes (plus N waiting for devices)".
- **Ending.** When the runner removes a cloud workspace it ends the relay job: the Mac releases the devices and
  deletes the checkout, and the job's snapshots leave R2. Jobs idle for 3 hours end anyway.

Set it up:

1. Create the bucket once: `cd sandbox && npx wrangler r2 bucket create isobot-relay`.
2. Pick an agent token (`openssl rand -hex 32`) and add `"RELAY_AGENT_TOKEN"` to the secrets file when you deploy
   (above). `RELAY_HOST` in `sandbox/wrangler.jsonc` must be the Worker's own host name.
3. On each Mac that should serve it, set `ISOBOT_RELAY_AGENT_TOKEN` (and `ISOBOT_RELAY_SLOTS`, default 1) in
   `runner.env` and restart the runner. `npm run runner -- doctor` lists the connected Macs.
4. Set `"macRelay": true` on a repository with `"executor": "cloudflare"`. That gives its builder the tools.
5. For repositories whose runner checks need a Mac (Xcode, simulators, emulators), also set `"checksOn": "mac"`.

### Runner checks on a Mac

With `"checksOn": "mac"`, a cloud job's gate checks (the repository's `checks`, after each build and revision) go
through the relay too. Each check is one relay task: the relay script in the job's Container snapshots the
workspace as the builder left it and waits for the result. So the Mac checks exactly the tree the reviewer reads
and the runner pushes. The check gets the job's devices (`$ISOBOT_IOS_SIMULATOR`, `$ANDROID_SERIAL`) and up to 90
minutes, as on a Mac, plus up to 30 minutes in the queue. The Mac boots the devices a command names
(`$ISOBOT_IOS_SIMULATOR`, `$ANDROID_SERIAL`, `adb`, connected Gradle tests) and the ones the repository's `devices`
mark `checks: true`, for a script that uses a device without saying so on its command line. A content job on the same repository checks its site in
the sandbox, because content checks are Linux builds.

If no Mac is connected, the check fails after the queue limit with "no connected Mac", and the job retries like
any other failed check. So flip a repository to `checksOn: "mac"` only once a Mac shows up in
`npm run runner -- doctor`.

## Before relying on it

- Cloud builds bill model usage to the API keys, not to your Claude or ChatGPT plans. Set a spending limit on
  each key, and watch the gateway's dashboard for the first week.
- Container time costs money. Every job holds a Container for the length of its build. Watch
  the first week's usage in the Cloudflare dashboard before moving more repositories over.
