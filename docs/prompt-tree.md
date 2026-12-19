# Prompt Tree

Prompt Tree is an app (Expo, its own repo) where every prompt you send a coding agent stays a node in a tree.
Turns chain parent → child, a turn can have several children (branches you're trying side by side), and a tree can
have several roots: a root holds the "soul" text and a design system, and replaying a path under a new root builds the
same software again with different values. The app talks only to the Pi Worker; isobot's runner builds what you send.

```
App (iOS / Android / web)            Pi Worker (pi.isolated.tech)              Runner (Mac mini)
trees + nodes, record ──HTTPS──▶    /api/tree/*  → PromptTree DO (SQLite)    ◀──poll── /api/tree/pending
voice note ──────────────────────▶  R2 isobot-prompt-tree, Whisper → body     claim → issue: isobot:ready + isobot:auto
send ────────────────────────────▶  status: queued                            pipeline builds on the parent's branch,
poll every 5 s while active ◀─────  status, log, response, PR                 pushes tree/<tree>/<node>, PR → parent's
                                    ◀──────────────────────────────────────  log lines, done (PR, commit, summary)
```

The app's contract (routes, fields, rules, trace and file formats) is `docs/api.md` in the Prompt Tree repo.

## How it works

1. **App → Worker** (`cloudflare/src/tree.ts`, `tree-model.ts`). Everything under `/api/tree/*` goes to one SQLite
   Durable Object (`PromptTree`, instance `primary`), so a send or a claim is atomic. The app's routes take the
   GitHub sign-in's account token or the pairing token (`TREE_API_TOKEN`). The Worker enforces the data rules: only draft turns (and roots) change their
   prompt, parent, source or design (anything else is `409 not_editable`, and the app makes a sibling that `revises`
   it); only childless draft turns can be deleted; a turn is sent only from `draft` or `failed`, with a prompt, in a
   tree that has a `repo`. A replay makes a new root and one queued turn per prompt on the path (`<id>-<root>`, e.g.
   `t3b-r2`), each the child of the last.
2. **Voice notes.** `PUT …/nodes/:node/audio` stores the recording in the `isobot-prompt-tree` R2 bucket
   (`audio/<tree>/<node>.m4a|webm`). When the node's body is empty, Workers AI Whisper
   (`@cf/openai/whisper-large-v3-turbo`, the Worker's `AI` binding) writes it. If Whisper fails, the recording is kept
   and the body stays empty for you to type.
3. **Runner intake** (`runner/src/tree.ts`, `TreeIntake`). Every `tree.pollSeconds` (default 15), while it leads, the
   runner lists `/api/tree/pending` with its Pi token. The app's token can't read that queue. A turn is pending once
   its parent is a root or a built turn; a one-shot replay comes as one entry for its last turn, with the whole path in
   the trace. For each entry the runner:
   - checks the tree's `repo` is one isobot builds (in `repos` in `runner/config/isobot.json`, not `off`). If not,
     the node fails with the reason;
   - writes `claimed.json` under `~/Library/Application Support/isobot/tree/<tree>/<node>/<attempt>/`, claims the
     node (`running`), and opens the issue `<Tree>: <turn label>` labelled `isobot:ready` and `isobot:auto` (only
     your app holds the token, so a sent turn counts as your own ticket). A failed turn sent again goes back to its
     issue if it's still open;
   - writes `issue.json` beside it. A crash between the claim and the issue is finished on the next poll from
     `claimed.json`; once `issue.json` exists no turn gets a second issue.
4. **Build.** The issue body is the trace with a hidden marker,
   `<!-- isobot:tree <tree>/<node> base=<baseRef> -->`. For an issue with that marker the pipeline
   (`runner/src/pipeline.ts`):
   - builds from `baseRef`: the parent turn's branch, or the tree's `baseBranch` under a root;
   - pushes `tree/<tree>/<node>` and opens the PR against `baseRef`;
   - **never merges it**, whatever the repo's autonomy: sibling turns are alternatives, so you choose which to merge.
     The gate adds that reason and the PR waits as `isobot:review`. Notes on the issue revise the PR as usual;
   - runs no `release.onMerge` when you merge a tree PR into a turn's branch (only a merge into the default branch
     releases).
5. **Reporting** (`TreeReporter`, on whichever runner builds it). The job's card updates (claimed, building, checks,
   review, pushing, retrying) become lines in the node's `log`. When the PR is opened (or updated by a revision) the
   node gets `done` with `status: built`, `run` (issue, branch, commit, PR) and `response`, the builder's summary from
   the PR. A failure, a stop or "nothing to change" gets `status: failed` with the reason. Results are written to
   `tree-outbox/` first and sent again on the next poll if the Worker was unreachable.
6. **Replays.** A replay turn's result also gets a `diff`: a few `+ ` / `- ` / `  ` lines comparing its response
   with the replayed turn's. Claude writes them (no tools, both summaries are data); set `tree.claudeDiffs: false`
   for a plain line diff, which is also the fallback.

## Privacy

All the app repos are public, and so are their issues: **every prompt you send becomes a public issue**, with the
whole trace (the root's soul text and every earlier prompt on the path) and the builder's summary on the PR. Send only
what you're happy to publish; keep personal details out of prompts and soul text. Drafts, recordings and the
transcripts of turns you never send stay on the Worker. Recordings are never put on GitHub.

## Setup

One time, from `cloudflare/`:

```sh
npx wrangler r2 bucket create isobot-prompt-tree
openssl rand -hex 32 > ../.env.tree.tmp && printf 'TREE_API_TOKEN=%s\n' "$(cat ../.env.tree.tmp)" > ../.env.tree && rm ../.env.tree.tmp
grep TREE_API_TOKEN ../.env.tree | cut -d= -f2 | npx wrangler secret put TREE_API_TOKEN
npm run deploy
```

The deploy adds the `PromptTree` Durable Object (migration `v8`) and the `TREE_AUDIO` bucket binding; create the
bucket first or the deploy fails.

The runner needs `ISOBOT_PI_URL` and `ISOBOT_PI_TOKEN` (it has them for Discord triage) and, on the runner that leads,
the `tree` block in `runner/config/isobot.json`:

```json
"tree": { "enabled": true, "pollSeconds": 15 }
```

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | The leader takes sent turns in. Every runner reports the tree jobs it builds either way. |
| `pollSeconds` | `15` | How often the leader asks for sent turns (5–3600). |
| `claudeDiffs` | `true` | Claude compares a replay with the turn it replays; `false` for a plain line diff. |

A change to the block takes a runner restart. Each tree's `repo` must be one of the configured `repos`.

Pair the app by opening its link on the phone (AirDrop it, or paste it into Notes and tap it):

```sh
node scripts/tree-link.mjs      # prompttree://pair?url=https%3A%2F%2Fpi.isolated.tech&token=…
```

**Revoking.** Put a new `TREE_API_TOKEN` and pair again. The old token then gets `401`.

**Sign in with GitHub.** The app opens on a sign-in screen and uses isobot's GitHub login
([github-login.md](github-login.md#prompt-tree)), restricted to the owner's GitHub ID like the console. Sign-in ends
with an account API token named `Prompt Tree (web)`, `Prompt Tree (iPhone)` or `Prompt Tree (Android)` (read/write,
90 days), listed and revocable with the other tokens in the console; the app's Sign Out revokes it
(`DELETE /api/auth/token`). The tree's app routes take any owner account token: read scope for `GET`/`HEAD`, write
for the rest. The runner's routes (`/api/tree/pending`, `/api/tree/runs/*`) never take one. The pairing link above
keeps working as the manual fallback.

**Web app.** The app's web build runs on Cloudflare Pages at `https://prompt-tree.pages.dev` and calls this Worker
from another origin. `TREE_ALLOWED_ORIGINS` in `cloudflare/wrangler.jsonc` lists the origins that get CORS headers
(the Pages site, its preview deploys `https://*.prompt-tree.pages.dev`, and `http://localhost:8081` for
`expo start --web`). Native apps don't send an Origin and aren't affected. The same list gets CORS on
`/api/auth/native/exchange` and `/api/auth/token`, and only these origins may redeem a `prompttree-web` sign-in code.

## Checking it

```sh
source .env.tree
curl -fsS -H "Authorization: Bearer $TREE_API_TOKEN" https://pi.isolated.tech/api/tree/health
curl -fsS -H "Authorization: Bearer $TREE_API_TOKEN" https://pi.isolated.tech/api/tree/trees
source .env.prompt
curl -fsS -H "Authorization: Bearer $PROMPT_API_TOKEN" https://pi.isolated.tech/api/tree/pending
```

The runner logs `[tree] <tree>/<node> → <issue url>` for each turn it takes in, `[tree] <tree>/<node> → built` (or
`failed`) when the result reaches the node, and `[tree] … retrying` when GitHub or the Worker fails.

## Differences from the app's api.md

- `GET /api/tree/pending` entries also carry `attempt` (1 for the first send, 2 after a failed turn is sent again),
  which the runner uses to keep each send's markers apart.
- `GET /api/tree/trees/:tree/nodes/:node` returns `{ node }` (not in api.md; handy for polling one node).
- A node's `audio` is set only by uploading a recording; a PUT with `audio: null` on a draft drops it, and any other
  `audio` value is ignored. Accepted upload types also include `audio/x-m4a` and `audio/aac`. `X-Duration-Sec` is
  optional (0 when missing).
- Errors use the codes `unauthorized`, `auth_unavailable` (503, the account store didn't answer), `not_found`, `invalid`, `invalid_json`, `cycle`, `not_editable`,
  `not_deletable`, `has_children`, `not_sendable`, `no_repo`, `empty_prompt`, `not_queued`, `not_running`,
  `unsupported_type` and `too_large`.
- `done` also accepts a node that is already `built` or `failed` (a revised PR reports again; the newest wins), and
  a `failed` one-shot replay marks the whole path failed, like `built` does.
- A new tree's `active` starts as `{ "tree": "root" }`.
