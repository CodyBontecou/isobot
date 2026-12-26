# The isobot macOS account

The Mac runner runs in its own macOS account, `isobot`, not in the owner's. Since the control container leads
every duty that doesn't need a Mac ([control](control.md)), what's left on the Mac is the relay agent (Xcode
checks, simulators and emulators for cloud builds), the upload trains, ASO, Scrawl and the content train. Some of that runs code a
cloud builder wrote, so the account it runs in decides what that code could reach.

| | Owner's account (before) | `isobot` account |
| --- | --- | --- |
| Owner's files (`~/dev` and its `.env` files, iCloud Drive, browser profiles, `~/.claude`) | readable: Seatbelt only denied a list of credential folders | unreadable: the owner's home is `chmod 700` |
| Keychain | the owner's, denied by Seatbelt | its own, with nothing personal in it |
| Credentials in runner.env | everything: IMAP passwords, Search Console, chat… | only what Mac duties need (`KEEP` in `runner/launchd/isobot-account.sh`) |
| App Store Connect key | the owner's keychain | `~/.asc/config.json` + `~/.asc/keys/AuthKey.p8` (`ASC_BYPASS_KEYCHAIN=1`) |
| 💻 handoff into Herdr | on | dropped (owner's choice, 2026-12-05): `"handoff": { "enabled": false }` |

macOS file permissions are the boundary here. The Seatbelt profile and Claude Code's sandbox stay in place as
extra layers.

## Moving the runner

`runner/launchd/isobot-account.sh`, from the owner's checkout. You can run each step again:

```sh
sudo runner/launchd/isobot-account.sh create   # account (asks for its password), auto-login as isobot, _developer,
                                               # owner + isobot homes chmod 700, Android SDK → /Users/Shared/android-sdk
runner/launchd/isobot-account.sh drain         # owner's runner: pause, wait for builds (up to 4 h), stop
sudo runner/launchd/isobot-account.sh copy     # Mac-only runner.env keys, runner.sqlite (same runner id), asc + Google keys,
                                               # scrawl, ~/dev/aso-tool, the isobot-api35 AVD template
sudo runner/launchd/isobot-account.sh setup    # as isobot: clone to /Users/isobot/dev/isobot, Claude Code, build, LaunchAgent
runner/launchd/isobot-account.sh retire        # remove the owner's LaunchAgent (its state stays as a backup)
sudo reboot                                    # isobot logs in by itself; its runner starts
```

After the reboot:

- **Your session** isn't logged in until you log in (Screen Sharing or at the Mac), so the Rex server,
  agents-cron tasks and Chrome tasks wait for you. This is the owner's choice: isobot comes back on its own.
- `node /Users/isobot/dev/isobot/runner/dist/main.js status` only works as isobot. From your account use the
  board, or `npm run runner -- shared`, which reads the watchdog.
- **The content train** needs OpenSEO, which logs in only through Claude Code's OAuth: log in to the isobot account
  once, run `claude`, and approve OpenSEO under `/mcp`.
- **Uploads** have nothing from your keychain. If the first TestFlight upload from isobot fails at signing, export the distribution certificate from your
  keychain as a .p12 and `security import` it into isobot's login keychain.
- **Devices**: simulators belong to the account that made them. isobot's runner makes its own `isobot-*`
  simulators and `isobot-job-*` AVDs, counted by devicepool as before.
- **Self-update** pulls `/Users/isobot/dev/isobot`. The owner's `~/dev/isobot` becomes an ordinary checkout.

To go back: `sudo sysadminctl -autologin set -userName <you> -password -`, then `runner/launchd/install.sh` in your
own account. The store in your account is the state from before the move.
