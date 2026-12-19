# Owner grants: files on your Mac, when you approve them in the queue

isobot's builders work in Cloudflare containers, and what runs on the Mac runs in the `isobot` account
([mac-account.md](mac-account.md)). Neither can read your files. When a job does need something of yours (a design
file, a sibling project, a dataset an issue names), the builder asks, and you answer in your `isobot queue` tab in Rex.

```
builder (sandbox) ── request_files(path, reason) ──▶ relay hub (grants)  ◀── isobot queue (your account, Rex)
        ▲                                                  │                 🔐 Waiting on you  [ Approve ] [ Deny ]
        └── _granted/<id>/  (read-only, git-excluded) ◀── R2 copy ◀──────── copied and uploaded on Approve
```

1. A builder in a repository with `"ownerGrants": true` calls `mcp__isobot__request_files` with a path under your home
   (`~/…`) and a reason. It waits up to 30 minutes for your answer.
2. The request appears at the top of `isobot queue --watch`: the repository (with a warning if it's public), the path,
   the builder's reason, and how many files and MB would be shared. The Rex tab shows it's waiting on you (program
   status `blocked`, kind `permission`).
3. **Sensitive items aren't refused: they're flagged.** A path in a keys or settings folder (`~/.ssh`, `~/.asc`,
   `~/Library`, `~/.config`, `~/.claude`, and the agents' deny list), a link that leads outside your home, and every
   file that looks like a secret or key (`.env*`, `.p8`, `.p12`, `.pem`, `.key`, keystores, provisioning profiles,
   credential files) are listed under ⚠️ before you decide. Approve shares them too.
   The copy is also scanned **by content** with gitleaks (`brew install gitleaks`, already on the Macs). It finds a
   token pasted into a `.py` file or a private key in a `.txt`, and each finding is listed as
   `secret found: <rule> in <file>:<line>`. The secret itself is never shown. Without gitleaks the request says it
   wasn't scanned.
4. Click or tap **[ Approve ]** or **[ Deny ]**, or select the request and press `a` or `d`. Approve copies the path
   again, here, in your account. If a new secret file has appeared, or a new secret is found inside a file, since it
   was shown, it refuses and shows the request again. The copy leaves out `.git`, `node_modules`, build folders and links, and is capped at 200 MB or
   20,000 files. It's uploaded for that one job.
5. The builder gets it read-only in `_granted/<id>/`, which is in `.git/info/exclude`. The runner refuses to push a
   change with anything under `_granted/`, even force-added.
6. **Approving late still unblocks the job.** If the builder stopped waiting, the request stays in the queue for 7
   days marked as moved on. Approving it queues the job's PR for a revision, and the builder asks again for the same
   path, which now arrives at once.
7. Requests and copies are deleted 7 days after they were made.

Approving happens in the queue process, in your account. It runs no agent and no repository code: it reads the path,
tars it and uploads it with the relay's **owner** token (`RELAY_OWNER_TOKEN`). That token is separate from the Macs'
`RELAY_AGENT_TOKEN`, so the `isobot` account can't approve or upload anything.

## Set it up

```sh
# 1. The owner token, on the sandbox Worker.
token=$(openssl rand -hex 32)
printf %s "$token" | (cd sandbox && npx wrangler secret put RELAY_OWNER_TOKEN)
# 2. As yourself, not as isobot:
mkdir -p ~/Library/Application\ Support/isobot-owner && chmod 700 ~/Library/Application\ Support/isobot-owner
printf 'ISOBOT_SANDBOX_URL=%s\nISOBOT_RELAY_OWNER_TOKEN=%s\n' "<sandbox URL>" "$token" > ~/Library/Application\ Support/isobot-owner/owner.env
chmod 600 ~/Library/Application\ Support/isobot-owner/owner.env
# 3. Turn it on per repository, or for all in defaults: "ownerGrants": true in runner/config/isobot.json.
```

Requests show in any `isobot queue --watch` started in your account. Without `owner.env` the queue shows none.
