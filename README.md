# isobot

The Discord Gateway bridge runs in Cloudflare Containers; the Pi agent runs in
Workers and Durable Objects. See [bridge deployment](bridge/README.md).

Discord assistant for isolated.tech. Mention isobot in a reply or a thread to
turn a comment into a GitHub issue. Tagged bug/feature posts in mapped `#help`
forums also become issues, and comments and issue state mirror both ways.

The [runner](docs/runner.md) is isobot's always-on worker on a Mac: it triages
Discord, GitHub and email into proposals, and builds approved issues with Claude
Code through review, merge and release. See [architecture](docs/architecture.md). The [board](docs/board.md) at
bot.isolated.tech shows its queue, schedule, activity and GitHub work in one place.

The ticket agent uses Cloudflare's [Pi harness example](https://github.com/cloudflare/agents/tree/main/examples/next/harnesses/pi).
`PiHarness` runs Pi Durable on SQLite-backed Durable Objects, with Workers AI
(`@cf/moonshotai/kimi-k2.7-code`) by default or an eligible ChatGPT plan after
OAuth sign-in and model selection, a tool registry, and lifecycle recovery. One
Isobot object owns each Discord message's ticket. The Discord Gateway and
existing forum/GitHub synchronization run in a Cloudflare Container using discord.js.

The deployed Worker is https://pi.isolated.tech. `/health` is public;
conversation, chat, workspace, resource, and Vox APIs accept owner browser
sessions, scoped account API tokens, or the dedicated `PROMPT_API_TOKEN` and
bridge’s `ISOBOT_API_TOKEN`. Browser mutations require the session CSRF token.
See [GitHub login and token setup](docs/github-login.md). Other bot
API routes require the bridge token. ChatGPT management routes require the separate
`CHATGPT_ADMIN_TOKEN`. The original
first-agent playground remains available at authenticated `POST /api/ask` and
has no GitHub tools.

## Send an HTTPS prompt

```sh
source .env.prompt
curl --fail-with-body https://pi.isolated.tech/api/prompt \
  -H "Authorization: Bearer $PROMPT_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"Say hello!","conversation":"terminal"}'
```

The JSON response contains `text`, `status`, `conversation`, and `requestId`.
The same conversation retains history. Supply an optional `requestId` to retry
a turn safely. See [the prompt API](docs/prompt-api.md) for the full contract.

Vox.md capture presets can send their existing HTTP JSON directly to
`/api/vox?mode=prompt&conversation=vox` for instructions, or
`/api/vox?mode=memory&conversation=vox` to save reference notes. Both preserve
original Markdown and metadata; Pi can search and read saved memory. See
[Vox setup and Markdown exports](docs/vox-integration.md).

Scrawl recordings from the debug builds of the apps (hold three fingers, talk, draw, send) go to
`/api/scrawl` and become ready issues with their keyframes attached. See [Scrawl captures](docs/scrawl.md).

Clients comment on their own site through the isobot feedback widget (`@isobot/feedback`): pinned comments with a
redacted wireframe screenshot go to `/api/feedback`, become proposed issues (or read-only answers to questions), and
the widget shows their progress back. See [isobot feedback](docs/feedback.md).

The Prompt Tree app keeps every prompt sent to a coding agent as a node in a tree under `/api/tree`; sent turns
become isobot builds on their own `tree/<tree>/<node>` branches, left as PRs for you. See [Prompt Tree](docs/prompt-tree.md).

Open [the Pi console](https://pi.isolated.tech/console?conversation=vox)
to chat with Pi, edit shared files, browse saved captures, and inspect agent
usage and Cloudflare pricing. Sign in with GitHub when configured, or connect
with your existing Vox bearer token. See [the console guide](docs/console.md).
The native iPhone and iPad client shares those conversations and files; see
[iOS setup and authentication](docs/ios.md).
Run `npm run agent:logs` for live Worker/Durable Object logs. See
[conversation and log inspection](docs/agent-inspection.md).

Pi can also use a ChatGPT subscription through OAuth. Run `npm run chatgpt -- login`
after provisioning its administrator token, then select an account model. See
[ChatGPT connection and model selection](docs/chatgpt.md).

## Develop and deploy

```sh
npm ci
npm --prefix cloudflare ci
npm run typecheck
npm run agent:typecheck
npm test
```

Copy `.env.example` to `.env` for the Discord bridge. Set `GITHUB_TOKEN` and
`ISOBOT_API_TOKEN` with Wrangler secrets for the Worker (never commit values):

```sh
cd cloudflare
npx wrangler secret put GITHUB_TOKEN
npx wrangler secret put ISOBOT_API_TOKEN
npm run deploy
```

Deploy the Discord bridge with `npm run bridge:deploy` after configuring the
bridge Worker secrets. See [Container operations](bridge/README.md). Keep the old
Fly machine stopped. GitHub webhooks use
`https://isobot.isolated.tech/gh/webhook`;
`npm run webhooks:register` migrates existing Fly hooks in place.

## Discord history from Pi

The owner prompt agent can now search indexed Discord history and read message
context. See [Discord history through Pi](docs/discord-history.md) for usage,
permissions, coverage and API details.

## Ticket workflow

The bridge checks the Discord owner/team allowlist and resolves the channel's
repository from `src/config/repos.json`. It submits the message ID, source
comment, request, and recent context to `POST /api/tickets`, then polls
`GET /api/tickets/{messageId}`. Pi calls `create_github_issue` and
`reply_in_discord`; the reply tool saves content for the bridge to deliver.
Vague comments produce a clarification instead of an issue.

The issue tool fixes the destination to a mapped repository, appends the
original quote, source URL and unique event marker, and adds `isobot:ready` so
the [runner](docs/runner.md) builds it: these tickets come only from the owner
allowlist. Forum posts, which anyone can create, get `isobot:proposed` instead
and wait for the owner's approval.
Pi submissions deduplicate by message ID. Issue creation is marked unsafe for
automatic replay and checks GitHub's REST listing for its marker on retries.
GitHub does not provide atomic issue-creation idempotency, so an ambiguous
in-flight request still has a small duplicate risk. Generated Discord replies
use nonce enforcement and disable mentions.

Authenticated callers can pass `dryRun: true` in a ticket request to exercise
Pi and its tools with a preview URL without writing a GitHub issue or sending
a Discord message. Poll previews at `GET /api/tickets/{messageId}?dryRun=true`. Preview sessions
are isolated from production tickets and are immutable for their message ID;
use a fresh ID for another preview. Pi Durable and PiHarness are experimental APIs, pinned
in `cloudflare/package.json`.

The Worker records production tickets in a durable delivery inbox before
submitting them to Pi. The bridge checks that inbox on startup and every 30
seconds, resumes unfinished operations, and acknowledges successful Discord
replies. A Container restart therefore preserves pending delivery. Inaccessible or
deleted source messages remain pending for investigation. A crash after Discord
accepts a reply but before acknowledgment can duplicate delivery after Discord’s
nonce window expires.

See [Discord bridge configuration and limits](docs/discord-bridge.md). Existing
forum and sync handlers keep their current dedupe limits.

See [deployment validation](docs/deployment.md) for the deployed versions and checks.


## In-app support

The dedicated support service, isolated Pi operations, private Discord relay and support-chat Codex dispatcher are described in [support deployment notes](docs/support.md). The v1 API uses separate service, Discord bridge and task callback credentials. No live support resources are created by running the deterministic test suite.
