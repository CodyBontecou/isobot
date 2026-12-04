# Coding engines

isobot's builder and reviewer can run on more than one coding agent. Each engine is a `Builder` with the same
prompts, rules, output schemas and parsers. Only how the agent is started differs, so swapping one is a config change.

| Engine | CLI | On a Mac | In a cloud Container |
| --- | --- | --- | --- |
| `claude` (default) | Claude Code (`claude -p`) | the runner's Claude login | the sandbox Worker's Claude token |
| `codex` | Codex CLI (`codex exec`) | isobot's own Codex login on your ChatGPT plan | the sandbox Worker's `OPENAI_API_KEY` |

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
  are tracked separately on the Mac (plans) and in the cloud (API keys).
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

## Codex in the cloud (API key)

In a build Container, Codex starts with a placeholder `CODEX_API_KEY`. The sandbox Worker replaces it with its
`OPENAI_API_KEY` secret on requests to `api.openai.com` and sends them through the AI Gateway
(`AI_GATEWAY_URL`), so the Container never holds the key. Add
`"OPENAI_API_KEY"` to the secrets file when you deploy the sandbox Worker (docs/cloud-builds.md). Without it, the Worker
refuses cloud Codex calls and those steps fail as temporary (the job retries later), so keep cloud repositories on
`claude` until the key is set. The Mac relay tools work with either engine.

## Output schemas

OpenAI's structured outputs are strict, so the Codex engine converts isobot's schemas (`strictSchema` in
`codex.ts`): every object is closed and lists all its properties, and optional ones become nullable. All five
schemas the builder uses (review, verify, security, triage, release notes) were checked against the API.

## Adding an engine

Write a `Builder` (see `CodexBuilder`). Reuse the exported prompts, rules, schemas and parsers from `builder.ts`,
and the shell tool from `openShellTool`. Then add the engine's name to `ENGINE_NAMES` and give it an entry in the
`builders` map in `main.ts`, for the Mac and for the cloud.
