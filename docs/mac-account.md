# The isobot macOS account

The Mac runner runs in its own macOS account, `isobot`, not in the owner's. While the control container is off
([control](control.md)), the Mac leads every duty, including triage, chat and store reports. It also runs code a
builder wrote (Xcode checks, simulators, uploads), so the account it runs in decides what that code could reach.

| | Owner's account (before) | `isobot` account |
| --- | --- | --- |
| Owner's files (`~/dev` and its `.env` files, iCloud Drive, browser profiles, `~/.claude`) | readable: Seatbelt only denied a list of credential folders | unreadable: the owner's home is `chmod 700` |
| Keychain | the owner's, denied by Seatbelt | its own, with nothing personal in it |
| Credentials in runner.env | everything the runner uses | the same keys: the Mac leads every duty. Trim them if the control container leads again |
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
sudo runner/launchd/isobot-account.sh copy     # runner.env, runner.sqlite (same runner id), GitHub App, asc, Google and Apple Ads keys,
                                               # asc, scrawl, rg, Rust, provisioning profiles, ~/dev/aso-tool, the isobot-api35 AVD template
sudo runner/launchd/isobot-account.sh setup    # as isobot: clone to /Users/isobot/dev/isobot, Claude Code, build, LaunchAgent
# import the signing certificates (below)
sudo runner/launchd/isobot-account.sh check    # lists anything missing; go on only when it says ready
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
- **Uploads** have nothing from your keychain, so do this before `check`: log in to the isobot account once, and
  import the Apple Development, iPhone Distribution and 3rd Party Mac Developer certificates (exported from your
  Keychain Access as .p12) into its login keychain. Allow `codesign` to use them. Delete the .p12 files after.
- **Devices**: simulators belong to the account that made them. isobot's runner makes its own `isobot-*`
  simulators and `isobot-job-*` AVDs, counted by devicepool as before.
- **Self-update** pulls `/Users/isobot/dev/isobot`. The owner's `~/dev/isobot` becomes an ordinary checkout.

Until `retire`, going back is `runner/launchd/install.sh` in your own account. After it: `sudo sysadminctl -autologin set -userName <you> -password -`, then `runner/launchd/install.sh` in your
own account. The store in your account is the state from before the move.
