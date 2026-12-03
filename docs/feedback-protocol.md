# isobot feedback protocol (v1)

The Worker side of this contract is `cloudflare/src/feedback.ts`; the runner side `runner/src/feedback.ts`. This copy
is the server's: it differs from the widget repo's first draft in the runner routes (scoped by project) and a few
additions marked **(server)**. See [feedback.md](feedback.md) for how it runs and how to set it up.

The widget (`@isobot/feedback`) talks to the isobot Pi Worker at
`https://pi.isolated.tech/api/feedback`. The host site never shares a secret with the browser:
its server mints a short-lived **feedback token** for the people allowed to comment (B Line: Admins only).

```
Host site server ──mint token (HMAC, per-project secret)──▶ browser
Browser widget ──Bearer token, CORS──▶ Worker /api/feedback/*  ──stores──▶ FeedbackProject DO (+ R2 screenshots)
Runner (Mac mini) ──Pi token──▶ /api/feedback/pending ─▶ GitHub issue (isobot:proposed) / Claude answer
Runner ──▶ /api/feedback/runner/:project/comments/:id/status (proposed, building, preview, done, answered…)
Widget polls GET /comments and shows status + replies; client approves the preview in place.
```

## Feedback token

`v1.<payload>.<sig>` where `payload` is base64url(JSON) and `sig` is
base64url(HMAC-SHA256(secret, "v1." + payload)).

```jsonc
{
  "p": "bline",            // project id; selects the secret, repo, allowed origins
  "sub": "u_3f9a…",        // opaque, stable per person. NEVER an email or name (PII)
  "label": "Admin",        // optional display label shown in threads. Non-identifying.
  "role": "admin",         // only "admin" may comment in v1
  "iat": 1764720000,       // seconds
  "exp": 1764723600        // seconds; at most iat + 3600
}
```

The Worker rejects: bad signature (constant-time compare), unknown project, `exp` passed or more than
1 h after `iat`, `role` other than `admin`, or an `Origin` not in the project's allowed origins.

**(server)** Also refused: a project with no `FEEDBACK_SECRET_<ID>` (or one shorter than 16 characters), an `iat`
more than 5 minutes in the future, a `sub` that isn't 1–128 of `A–Z a–z 0–9 _ . : -` (so never an email), and a
`label` over 40 characters or containing `@`. Every token failure is `401 { "error": "unauthorized" }`, with CORS
headers when the Origin belongs to any configured project so the widget can read it.

Host helper: `import { mintFeedbackToken } from "@isobot/feedback/server"` (Web Crypto, runs in Node 20+,
Workers, Deno).

## Project config (Worker)

`FEEDBACK_PROJECTS` (JSON var) and one secret per project `FEEDBACK_SECRET_<ID uppercased>`:

```json
{ "bline": { "repo": "CodyBontecou/bline", "origins": ["https://bline-gby.pages.dev", "http://localhost:5173"], "redact": true } }
```

`redact: true` means the Worker refuses a screenshot whose `redaction.mode` is not `"wireframe"`
(`422 { "error": "redaction_required" }`). **(server)** `redact` defaults to true; project ids are
`[a-z][a-z0-9-]{0,31}`, origins exact `scheme://host[:port]` strings (no wildcards).

**(server) CORS.** A preflight (`OPTIONS`) from any configured project's origin gets `204` with
`Access-Control-Allow-Origin: <that exact origin>`, `Allow-Methods: GET, POST, OPTIONS`,
`Allow-Headers: Authorization, Content-Type` and `Vary: Origin`; any other origin, or none, gets `403`. Real
requests must carry an `Origin` from the token's own project (`403` otherwise).

**(server) Errors** are `{ "error": "<code>", "message": "…" }`: `400 invalid`, `401 unauthorized`, `403 origin` /
`not_author`, `404 not_found`, `409 client_id_taken` / `not_preview` / `not_withdrawable` / `withdrawn`,
`413 too_large`, `422 redaction_required`, `503 not_configured`.

## Widget routes (Bearer feedback token, CORS for allowed origins only)

### `POST /api/feedback/comments`

```jsonc
{
  "clientId": "9b1c…",           // UUID from the widget; idempotency key (same clientId → same comment)
  "kind": "bug" | "design" | "change" | "question",
  "text": "The Paid badge overlaps the date on narrow screens",   // ≤ 4000 chars
  "page": { "path": "/billing?period=2026-11", "title": "Billing", "viewport": { "w": 390, "h": 844 }, "dpr": 3 },
  "target": {                     // optional: the element the comment is pinned to
    "selector": "main > section.inv-list > div:nth-of-type(2) .badge",
    "tag": "span", "role": "status",
    "safeText": "Paid",           // only text from data-isobot-safe elements; otherwise omitted
    "rect": { "x": 212, "y": 340, "w": 48, "h": 20 },   // CSS px, relative to the viewport at capture time
    "testId": "invoice-status"    // data-testid / id when present
  },
  "drawing": { "strokes": [[[x, y], …], …], "w": 390, "h": 844 },   // optional, viewport CSS px
  "screenshot": "data:image/png;base64,…",   // optional, ≤ 1.5 MB decoded
  "redaction": { "mode": "wireframe", "safeTextOnly": true },
  "piiWarnings": ["phone"],       // what the widget's check flagged and the user chose to send anyway
  "userAgent": "…"
}
```

→ `201 { "comment": Comment }` (or `200` with the same comment for a repeated `clientId`).

**(server)** `clientId` is 8–64 of `A–Z a–z 0–9 _ -`. A `clientId` already used by another person (`sub`) is
`409 client_id_taken`. `page.path` must start with `/`. The screenshot must be a PNG (signature checked). A drawing
holds at most 200 strokes and 20 000 points. `piiWarnings` entries are short lowercase names (`[a-z_]{1,32}`, at
most 10). Unknown fields are dropped.

### `GET /api/feedback/comments?path=/billing`

Comments of this project, newest first (all paths when `path` is omitted), max 200 →
`{ "comments": Comment[] }`. Screenshots are not included. **(server)** `path` matches the comment's
`page.path` without its query string.

### `POST /api/feedback/comments/:id/replies` `{ "text": "…", "piiWarnings": ["phone"] }` → `{ "comment": Comment }`

A follow-up from the client. It sets `needsRunner: true` so the runner sees it (posts it on the issue, or answers it).
Any admin of the project may reply. **(server)** `piiWarnings` (optional) works as on a comment and is kept on the
message, so a flagged follow-up is never sent to Claude either. Replying to a withdrawn comment is `409`.

### `POST /api/feedback/comments/:id/approve` → `{ "comment": Comment }`

Only when `status === "preview"` (`409 not_preview` otherwise). Any admin of the project may approve. Sets
`status: "approved"` and `needsRunner: true`.

### `POST /api/feedback/comments/:id/withdraw` → `{ "comment": Comment }`

The author withdraws an unanswered comment (`received` or `proposed`) → `status: "withdrawn"`. Only the author
(the token's `sub`) may (`403 not_author`). **(server)** With an issue open it sets `needsRunner` so the runner notes
the withdrawal on the issue; the runner can't change a withdrawn comment's status afterwards.

## Runner routes (Pi / ISOBOT token, no CORS)

The token is the runner's `ISOBOT_PI_TOKEN` (the Worker's `ISOBOT_API_TOKEN` or `PROMPT_API_TOKEN`), as for
`/api/scrawl/pending`. A feedback token never reaches these. **(server)** The per-comment routes carry the project,
because each project's comments live in their own Durable Object and comment ids don't name it:

- `GET /api/feedback/pending` → `{ "comments": (Comment & { project, repo })[] }`, every comment with `needsRunner: true`
  (at most 100 per project, oldest first), across every configured project.
- `GET /api/feedback/runner/:project/comments/:id/screenshot` → the PNG (404 if none).
- `POST /api/feedback/runner/:project/comments/:id/status`
  ```jsonc
  { "status": "proposed", "issueUrl": "…", "prUrl": "…", "previewUrl": "…",
    "reply": "Text shown to the client as isobot's reply", "handled": true, "seen": 3 }
  ```
  `handled: true` clears `needsRunner`. Every field optional except at least one of them (`seen` alone doesn't count).
  `status` may be anything but `withdrawn`; `issueUrl` must be a GitHub issue URL, `prUrl` a GitHub PR URL,
  `previewUrl` an `https` URL. **(server)** `seen` is how many messages the runner read before acting: if a client
  reply landed after that, `needsRunner` stays true so the reply isn't lost. Without `seen`, all current messages
  count as seen.

## Comment

```jsonc
{
  "id": "fb_…", "clientId": "…", "project": "bline", "author": { "sub": "u_…", "label": "Admin" },
  "kind": "bug", "text": "…", "page": { … }, "target": { … }, "hasScreenshot": true,
  "status": "received" | "answered" | "proposed" | "building" | "preview" | "approved" | "done" | "declined" | "withdrawn",
  "issueUrl": null, "prUrl": null, "previewUrl": null,
  "messages": [ { "from": "client" | "isobot", "text": "…", "at": "ISO" } ],   // first message = the comment text
  "needsRunner": true, "createdAt": "ISO", "updatedAt": "ISO"
}
```

**(server)** A Comment also has `drawing` (or null), `redaction` (or null) and `piiWarnings` (`[]` when none), and a
message may have `piiWarnings`. The runner's view (`/pending`, `/status`) adds `userAgent` and `runnerSeen` (how
many messages the runner has handled; new client replies are `messages.slice(runnerSeen)`); the widget never sees them.

## Status flow

- `question` → runner answers (Claude, read-only in the repo checkout) → `answered`. A follow-up reply re-queues it.
- `bug` / `design` / `change` → runner opens an issue labelled `isobot:proposed` (owner approves) → `proposed`.
  Owner adds `isobot:ready` → runner builds → `building` → PR open (+ preview deploy if the repo has one) → `preview`.
  Client approves in the widget → `approved` (runner comments "Client approved the preview" on the PR).
  Owner merges → `done`. Owner closes the issue → `declined`.

## Privacy (B Line contract: no PII into AI tools)

- Screenshots are **wireframes**: the widget never rasterises page pixels. It draws boxes, borders, and
  backgrounds of visible elements and draws text only for elements inside `[data-isobot-safe]`. Every other text
  run becomes a grey bar; images and canvases become hatched boxes unless marked safe; inputs are always bars.
- `target.safeText` follows the same rule. Selectors avoid attribute values other than `id`, `data-testid`,
  and class names.
- `[data-isobot-private]` subtrees are drawn as one solid block (no structure).
- The comment text is checked in the browser for emails, phone numbers, street addresses and dates of birth;
  the user must edit or explicitly confirm. The flags go along so the runner can hold the comment
  (B Line: a flagged comment is posted to the issue with a warning and the runner does not answer it with Claude).
- Query strings are dropped from `page.path` unless the host passes `keepQuery: true`.
