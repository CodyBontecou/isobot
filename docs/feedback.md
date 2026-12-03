# isobot feedback from clients' sites

A client leaves a comment on their own site: pinned to an element, with a redacted wireframe screenshot and an
optional drawing. isobot turns a bug, design note or change request into a **proposed** issue for you to approve,
answers a question from the code (read-only), and shows its progress back in the widget until the change is merged.
The wire contract is in [feedback-protocol.md](feedback-protocol.md). The widget itself (`@isobot/feedback`) lives
in its own repo.

```
Client's browser (widget)             Pi Worker (pi.isolated.tech)              Runner (Mac mini, leader)
pin · draw · wireframe ──Bearer──▶   /api/feedback/comments                    ◀──poll── /api/feedback/pending
token from the host site,  CORS      FeedbackProject DO per project (SQLite)   bug/design/change → screenshot on isobot/media,
GET /comments shows status            screenshots → R2 isobot-scrawl/feedback/  issue "<Project>: …" isobot:proposed
                                      ◀── /api/feedback/runner/:project/…/status question → Claude, read-only → answered
                                                                                issue ready/building → PR → merged/closed
                                                                                → building · preview · done · declined
```

## How it works

1. **Host site.** Its server mints a short-lived feedback token (`v1.<payload>.<sig>`, HMAC-SHA256 with the
   project's secret, at most an hour) for the people allowed to comment: on B Line, Admins only. The token names
   the project and an opaque, stable `sub` per person, never an email or name.
2. **Worker** (`cloudflare/src/feedback.ts`). The widget calls `/api/feedback/*` cross-origin. Preflights are
   answered for any configured project's origins; a real request must carry a valid token and come from one of its
   own project's origins (exact match, reflected, `Vary: Origin`). Unknown projects and projects without a secret
   fail closed. Comments and their threads live in a SQLite Durable Object per project (`FeedbackProject`, named by
   the project id); the widget's `clientId` makes a resend return the same comment. Screenshots (PNG data URLs,
   at most 1.5 MB) go to the existing `SCRAWL` R2 bucket under `feedback/<project>/<id>.png`; a project with
   `redact: true` refuses anything but a wireframe. Only the author may withdraw a comment; any admin of the
   project may reply or approve a preview.
3. **Runner** (`runner/src/feedback.ts`). Every `feedback.pollSeconds` (default 60), while it leads, the runner
   lists `/api/feedback/pending` with its Pi token and maps each project to a repo through `feedback.projects`
   (an unmapped project is logged once and waits). For each comment:
   - **bug / design / change**: downloads the screenshot, publishes it on the repo's `isobot/media` branch (as PR
     screenshots are), and opens `<Project>: <first sentence>` labelled `isobot:proposed`. The body has the
     client's text (quoted, as untrusted), the page path, the pinned element's test id and selector, the kind, the
     screenshot (noted as a redacted wireframe), a hidden `<!-- isobot:feedback <project> <id> -->` marker, and a
     ⚠ warning when the widget flagged possible personal details. It then posts `proposed` with the issue URL and
     the reply "Logged as a proposed change; Cody will review it."
   - **question**: Claude answers it in a throwaway checkout of the repo's default branch with only Read, Grep
     and Glob (`builder.agentJson`, as the ASO and security agents run), no writes, no shell, project settings not
     loaded. The answer goes back as `answered`. When Claude says the question needs you (it's really a change),
     the answer is sent and a proposed issue labelled `question` is opened too. A question the widget flagged for
     personal details is **never** sent to Claude: it becomes a proposed `question` issue with the warning, and
     the client is told you'll answer. Three failed answers in a row also hand it to you as an issue.
   - **client replies** on a comment with an issue become an issue comment; a reply on an answered question is
     answered again (or goes to an issue if flagged). **Approved** previews get "Client approved the preview" on
     the PR, once. A **withdrawn** comment gets a note on its issue.
   - Each status call says how many messages the runner read (`seen`), so a reply that lands meanwhile stays queued.
4. **Status sync.** The runner remembers each comment's issue (shared cursors `feedback:link:<project>:<id>`, so
   another leader carries on) and every `feedback.syncSeconds` (default 300) reads the issue: `isobot:ready` or
   `isobot:building` → `building`, `isobot:review` → `preview` with the PR URL, closed as completed → `done`, closed
   as not planned → `declined`. The widget never goes backwards (a revision after approval stays `approved`).
   Nothing reports a `previewUrl` yet: B Line has no per-PR preview deploys.

Nothing a client sends builds by itself: you add `isobot:ready`, and the repo's policy decides the rest. B Line
(`CodyBontecou/bline`) is configured with `autonomy: "pr"` (never merges on its own), no CI requirement and no
release steps, so a merge never deploys it.

## Privacy

B Line's contract forbids personal data in AI tools, so the design keeps it out:

- Screenshots are wireframes drawn by the widget, never page pixels; text appears only for elements marked
  `data-isobot-safe`. The Worker refuses a non-wireframe screenshot for a `redact: true` project.
- The widget checks comment text for emails, phone numbers, addresses and dates of birth. A flagged comment or
  reply carries `piiWarnings`; the runner then warns on the issue and never sends it to Claude. Remove the details
  before you mark such an issue ready, because the builder reads the issue.
- Tokens hold an opaque `sub` and a non-identifying label. The Worker refuses a `sub` or label with `@`.
- Issues in a client's repo stay private with the repo; the screenshot is on its `isobot/media` branch.

## Setup

One time, from `cloudflare/`. The `FEEDBACK_PROJECTS` var is in `wrangler.jsonc`; each project needs its secret,
which the host site's server holds too:

```sh
printf 'FEEDBACK_SECRET_BLINE=%s\n' "$(openssl rand -hex 32)" >> ../.env.feedback   # git-ignored
grep FEEDBACK_SECRET_BLINE ../.env.feedback | cut -d= -f2 | npx wrangler secret put FEEDBACK_SECRET_BLINE
# give the same value to B Line's server (the secret its mintFeedbackToken uses), then:
npm run deploy
```

The deploy adds the `FeedbackProject` Durable Object (migration `v9`). The runner needs `ISOBOT_PI_URL` and
`ISOBOT_PI_TOKEN` (it has them for triage and Scrawl), a GitHub token that can write issues in the client's repo,
and the `feedback` block in `runner/config/isobot.json`:

```json
"feedback": { "pollSeconds": 60, "projects": { "bline": "CodyBontecou/bline" } }
```

A project entry can be `{ "repo": "owner/repo", "name": "B Line" }` to set the issue title prefix (default: the id
capitalised). Add a new project in both places: `FEEDBACK_PROJECTS` (repo, origins, redact) with its secret on the
Worker, and `feedback.projects` on the runner. For proposed issues to build, the repo also needs an entry in `repos`.

## Checking it

```sh
source .env.prompt
curl -fsS -H "Authorization: Bearer $PROMPT_API_TOKEN" https://pi.isolated.tech/api/feedback/pending
# a preflight from the client's site:
curl -si -X OPTIONS -H "Origin: https://bline-gby.pages.dev" -H "Access-Control-Request-Method: POST" \
  https://pi.isolated.tech/api/feedback/comments | head -5
```

The runner logs `[feedback] <project>/<id> → <issue url>`, `… answered`, `… proposed → building`, and
`… failed, retrying next poll` when GitHub, Claude or the Worker fails.
