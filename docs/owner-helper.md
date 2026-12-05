# The owner's helper: files on your Mac, only when you say so

isobot's builders work in Cloudflare containers, and what runs on the Mac runs in the `isobot` account
([mac-account.md](mac-account.md)). Neither can read your files. When a job does need something of yours (a design
file, a sibling project, a dataset an issue names), the builder asks and you decide, per job.

```
builder (sandbox) ── request_files(path, reason) ──▶ relay hub (grants table) ◀── polls ── owner's helper (your account)
        ▲                                                   │                                  │ asks in Discord: 🔓 / 🚫
        └── _granted/<id>/  (read-only, git-excluded) ◀── R2 copy ◀── filtered tar.gz on 🔓 ──┘
```

1. A builder in a repository with `"ownerGrants": true` calls `mcp__isobot__request_files` with a path under your home
   (`~/…`) and a reason. The call waits for your answer, up to 30 minutes.
2. The helper (`runner/src/owner.ts`, a LaunchAgent in **your** account) sees the request. It resolves the path and
   refuses it right away if it's outside your home, behind a link that leaves it, or in a folder that's never shared:
   `~/.ssh`, `~/Library`, `~/.config`, `~/.claude`, keychains and every folder on the agents' deny list. Otherwise it
   posts in the job channel: the repository (with a warning if it's public), the path, the builder's reason, and how
   many files and MB would be shared.
3. You react 🔓 to share or 🚫 to refuse. Only reactions from `ISOBOT_OWNER_DISCORD_IDS` count, and 🚫 wins.
4. On 🔓 the helper copies the path again, leaving out `.env*`, keys and certificates (`.pem`, `.p8`, `.p12`, `.key`,
   keystores, provisioning profiles), credential files, `.git`, `node_modules` and build folders, symlinks, and anything
   over 200 MB or 20,000 files. It uploads the tar.gz for that job only.
5. The builder gets it read-only in `_granted/<id>/`, which is listed in `.git/info/exclude`. The runner refuses to push
   a change that contains anything under `_granted/`, even if it was force-added.
6. The copy and the record are deleted when the job ends. An unanswered request expires after 30 minutes, and the
   builder carries on without it.

The helper runs no agent and no repository code. It holds only its own `owner.env`: the sandbox URL, the relay's
**owner** token (`RELAY_OWNER_TOKEN`, separate from the Macs' `RELAY_AGENT_TOKEN`, so the `isobot` account can't
approve or upload anything), the Discord bot token and channel, and your Discord id.

## Set it up

```sh
# 1. The owner token, on the sandbox Worker (keep a copy for step 2).
openssl rand -hex 32 | tee /dev/stderr | (cd sandbox && npx wrangler secret put RELAY_OWNER_TOKEN)
# 2. As yourself, not as isobot: writes ~/Library/Application Support/isobot-owner/owner.env the first time; fill it in, run again.
runner/launchd/owner.sh install
# 3. Turn it on per repository, or for all in defaults: "ownerGrants": true in runner/config/isobot.json.
```

Log: `~/Library/Application Support/isobot-owner/owner.log`. Stop it: `runner/launchd/owner.sh uninstall`.
The helper runs from the checkout it was installed from: after pulling a change to it, run `owner.sh install` again.
