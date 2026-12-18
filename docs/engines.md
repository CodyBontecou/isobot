# Coding engines

isobot's builder and reviewer can run on more than one coding agent. Each engine is a `Builder` with the same
prompts, rules, output schemas and parsers. Only how the agent is started differs, so swapping one is a config change.

| Engine | CLI | On a Mac | In a cloud Container |
| --- | --- | --- | --- |
| `claude` (default) | Claude Code (`claude -p`) | the runner's Claude login | the Worker's Claude subscription token (or `ANTHROPIC_API_KEY`) |
| `codex` | Codex CLI (`codex exec`) | isobot's own Codex login on your ChatGPT plan | the Worker's own login on your ChatGPT plan (or `OPENAI_API_KEY`) |

## Choosing

```json
"builder": {
  "kind": "claude",
  "engine": "codex",        // builds (implement, revise); default `kind`
  "reviewer": "claude",     // review, verify, security pass; default the build engine
  "codex": { "model": "gpt-5.5", "effort": "high" }
},
"repos": {
  "codybontecou/whereday": { "engine": "claude", "reviewer": "codex" }
}
```

- A repository's `engine` and `reviewer` win over `builder.engine` and `builder.reviewer`.
- A different reviewer engine gives the change a second opinion from another model.
- Codex is only offered, even as a fallback, when the `builder.codex` block is there (it may be `{}`).
- Triage, chat, the trains' agent runs (`agentJson`), Scrawl titles and tree diffs stay on Claude Code. Their tool
  lists are Claude Code's.

## When an engine isn't available

Each step goes to its role's engine (`runner/src/engines.ts`). If that engine can't take it, the step goes to the
other engine and the job's timeline says why. That happens when the engine isn't set up, isn't allowed for this
repository, or is over its usage limit.

- **Usage limits:** an engine that hits its limit is skipped by every job until the limit resets. Builds pause
  only when every engine is over its limit. So Claude and Codex together give more room than either alone. Limits
  are tracked separately for the Macs and the cloud (each has its own logins).
- **Sessions don't move between engines.** A revision on another engine starts a fresh session in the same
  workspace, with the whole task and the feedback. The same happens when a Codex session is gone.

## Codex on a Mac (ChatGPT plan)

OpenAI allows ChatGPT-plan sign-in for "trusted private automation". It asks that it isn't used for public or
open-source repositories, and that one login isn't shared across machines or concurrent jobs. So:

- **Its own login per Mac.** isobot uses its own `CODEX_HOME` (`<isobot home>/codex`, or `ISOBOT_CODEX_HOME`), never
  your `~/.codex`. Sign it in once on each Mac:
  `CODEX_HOME="$HOME/Library/Application Support/isobot/codex" codex login --device-auth`.
  `npm run runner -- doctor` checks it.
- **Private repositories only.** Local Codex is skipped for public repositories, and Claude takes those jobs.
- **Confinement.** The whole Codex process runs inside the runner's check sandbox (`sandbox.ts`), with Codex's own
  sandbox off (Seatbelt can't be applied twice):
  - no keychain, credential folders or runner state;
  - writes only to the workspace, temp, build caches and its `CODEX_HOME`;
  - the keychain services stay blocked, and Codex gets TLS roots from `/etc/ssl/cert.pem` (`CODEX_CA_CERTIFICATE`)
    instead;
  - its isobot shell tool runs commands directly in that same confinement.

  Like a Claude builder, it can reach its own model login and the network, and nothing else of yours.
- **Reviewers.** Codex reads code with its shell, so a Codex reviewer runs in the same confinement and is told to
  change nothing. A Claude reviewer instead gets read-only tools and no network.

## Codex in the cloud (ChatGPT plan)

Cloud Codex runs on your ChatGPT plan too, through one login that only the sandbox Worker holds:

- **Signing in.** Run `npm run runner -- codex-cloud-login` once, on any Mac.
  - It makes a login just for the Worker (`codex login --device-auth` in a folder nothing else uses), so your own
    Codex and the Macs' isobot logins stay as they are.
  - It hands the login to the Worker, which renews it once there. That proves renewal works, and it makes the copy
    on the Mac stale. Then it deletes the Mac's copy.
  - From then on the `CodexLogin` Durable Object (`sandbox/src/codexLogin.ts`) is the login's only holder. It renews
    the access token shortly before it expires, and at least every 5 days.
- **What a Container gets.** A placeholder `auth.json`: tokens that are valid nowhere, with your real account id
  (Codex checks it against the account list). Codex uses its own provider for `chatgpt.com/backend-api/codex`,
  streaming over plain HTTPS rather than a WebSocket.
- **What the Worker forwards.** On requests to `chatgpt.com/backend-api/codex/…` and `/wham/…` (the model API, and the
  usage and workspace checks), it puts in the real token and account. It refuses:
  - the rest of the ChatGPT API, such as conversations, plugins and settings;
  - any renewal attempt from a Container.
- **Private repositories only.** OpenAI allows ChatGPT-plan automation for private work. The runner gives a public
  repository's Codex steps to Claude, and the Worker refuses them as well, checking each repository with GitHub.
- **Without a login,** the Worker falls back to `OPENAI_API_KEY` if it has one (a placeholder `CODEX_API_KEY` that it
  swaps for the key, through AI Gateway when `AI_GATEWAY_URL` is set). If it has neither, cloud Codex steps go to
  Claude.

`npm run runner -- doctor` shows the login's account and when the Worker last renewed it, or the renewal error.
Test it with `npm run runner -- cloud-smoke <repo> --codex`.

This relies on how the Codex CLI handles its login and its ChatGPT endpoint. The image pins its version
(`sandbox/Dockerfile`), so recheck with `cloud-smoke --codex` after raising it.

## Output schemas

OpenAI's structured outputs are strict, so the Codex engine converts isobot's schemas (`strictSchema` in
`codex.ts`): every object is closed and lists all its properties, and optional ones become nullable. All five
schemas the builder uses (review, verify, security, triage, release notes) were checked against the API.

## Adding an engine

Write a `Builder` (see `CodexBuilder`). Reuse the exported prompts, rules, schemas and parsers from `builder.ts`,
and the shell tool from `openShellTool`. Then add the engine's name to `ENGINE_NAMES` and give it an entry in the
`builders` map in `main.ts`, for the Mac and for the cloud.
