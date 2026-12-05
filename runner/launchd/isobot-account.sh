#!/bin/zsh
# Moves the Mac runner out of the owner's macOS account into a dedicated `isobot` account (docs/mac-account.md).
# The owner's home becomes unreadable to it (chmod 700), so cloud-written code that runs on this Mac (relay checks,
# simulators, uploads) can't see personal files, other repos' .env files, iCloud Drive or browser profiles.
#
#   sudo runner/launchd/isobot-account.sh create   # the account, auto-login, shared Android SDK (asks for a password)
#   runner/launchd/isobot-account.sh drain         # as the owner: stop taking new work, wait for running jobs, stop
#   sudo runner/launchd/isobot-account.sh copy     # runner.env (Mac-only keys), store, keys, tools → /Users/isobot
#   sudo runner/launchd/isobot-account.sh setup    # as isobot: clone, build, Claude Code, LaunchAgent
#   runner/launchd/isobot-account.sh retire        # as the owner: remove the owner's runner LaunchAgent
# Then reboot: isobot logs in by itself and its runner starts. Every step can be run again.
set -eu

ACCOUNT=isobot
NEW_HOME=/Users/$ACCOUNT
OWNER=${ISOBOT_OWNER:-${SUDO_USER:-$USER}}
OWNER_HOME=$(dscl . -read "/Users/$OWNER" NFSHomeDirectory | awk '{print $2}')
OWNER_STATE="$OWNER_HOME/Library/Application Support/isobot"
NEW_STATE="$NEW_HOME/Library/Application Support/isobot"
SHARED_SDK=/Users/Shared/android-sdk
REPO_URL=https://github.com/CodyBontecou/isobot.git
# The keys a Mac runner still needs once the control container leads every other duty (docs/control.md):
# GitHub, Discord job cards, Pi (Scrawl), the watchdog, the build sandbox and relay, the board, Claude, its own limits.
# Not copied: IMAP passwords, Search Console owner, the chat channel, the App Store vendor number.
KEEP='^(ISOBOT_GITHUB_TOKEN|ISOBOT_PI_URL|ISOBOT_PI_TOKEN|ISOBOT_DISCORD_WEBHOOK_URL|ISOBOT_DISCORD_BOT_TOKEN|ISOBOT_DISCORD_CHANNEL_ID|ISOBOT_HEARTBEAT_URL|ISOBOT_SANDBOX_URL|ISOBOT_SANDBOX_TOKEN|ISOBOT_BOARD_URL|ISOBOT_BOARD_TOKEN|ISOBOT_RUNNER_ID|ISOBOT_RUNNER_ROLE|ISOBOT_LEADER_PREFERRED|CLAUDE_CODE_OAUTH_TOKEN|ISOBOT_MAX_CONCURRENT_JOBS|ISOBOT_RELAY_AGENT_TOKEN|ISOBOT_RELAY_SLOTS|ISOBOT_DEVICES_IOS|ISOBOT_DEVICES_ANDROID|ISOBOT_PAUSE_ON_BATTERY|ISOBOT_BUILDS)='

say() { print -P "%B==>%b $*"; }
need_root() { [ "$(id -u)" = 0 ] || { echo "run this step with sudo" >&2; exit 1; }; }
as_isobot() { sudo -u "$ACCOUNT" -H env -i HOME="$NEW_HOME" USER="$ACCOUNT" PATH="$NEW_HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" "$@"; }

create() {
  need_root
  if id "$ACCOUNT" >/dev/null 2>&1; then
    say "account $ACCOUNT exists"
  else
    print -n "Password for the new $ACCOUNT account (store it in your password manager): "; read -rs PW; print
    sysadminctl -addUser "$ACCOUNT" -fullName "isobot" -shell /bin/zsh -home "$NEW_HOME" -password "$PW"
    createhomedir -c -u "$ACCOUNT" >/dev/null
    say "auto-login as $ACCOUNT (your own session then starts when you log in)"
    sysadminctl -autologin set -userName "$ACCOUNT" -password "$PW"
    unset PW
  fi
  # Simulators, Instruments and xcodebuild test without a password prompt.
  dseditgroup -o edit -a "$ACCOUNT" -t user _developer
  DevToolsSecurity -enable >/dev/null
  chmod 700 "$NEW_HOME" "$OWNER_HOME"
  say "home folders are private: $(stat -f '%Sp %N' "$OWNER_HOME") / $(stat -f '%Sp %N' "$NEW_HOME")"
  # The Android SDK was in the owner's home, which isobot can no longer read: move it to a shared place, link it back.
  if [ -d "$OWNER_HOME/Library/Android/sdk" ] && [ ! -L "$OWNER_HOME/Library/Android/sdk" ]; then
    say "moving the Android SDK to $SHARED_SDK"
    mv "$OWNER_HOME/Library/Android/sdk" "$SHARED_SDK"
    ln -s "$SHARED_SDK" "$OWNER_HOME/Library/Android/sdk"
    chown -h "$OWNER" "$OWNER_HOME/Library/Android/sdk"
  fi
  [ -d "$SHARED_SDK" ] && chmod -R a+rX "$SHARED_SDK"
}

drain() {
  [ "$(id -un)" = "$OWNER" ] || { echo "run drain as $OWNER, without sudo" >&2; exit 1; }
  # Pause, wait up to 4 h for running builds, then stop (the plist stays until retire, in case you go back).
  node "$OWNER_HOME/dev/isobot/runner/dist/main.js" drain 240 || { echo "still building; run drain again later" >&2; exit 3; }
  launchctl bootout "gui/$(id -u)/tech.isolated.isobot-runner" 2>/dev/null || true
  say "your runner is stopped. Next: sudo $0 copy"
}

copy() {
  need_root
  id "$ACCOUNT" >/dev/null 2>&1 || { echo "run create first" >&2; exit 1; }
  if pgrep -u "$OWNER" -f "isobot/runner/dist/main.js run" >/dev/null; then
    echo "the owner's runner is still running: run drain first (or launchctl bootout gui/$(id -u "$OWNER")/tech.isolated.isobot-runner)" >&2; exit 1
  fi
  install -d -o "$ACCOUNT" -m 700 "$NEW_STATE" "$NEW_STATE/logs" "$NEW_HOME/.asc" "$NEW_HOME/.asc/keys" "$NEW_HOME/.config" "$NEW_HOME/.config/isobot" "$NEW_HOME/.local" "$NEW_HOME/.local/bin" "$NEW_HOME/dev" "$NEW_HOME/.android" "$NEW_HOME/.android/avd"
  say "runner.env: Mac-only keys"
  { grep -E "$KEEP" "$OWNER_STATE/runner.env"; echo "ASC_BYPASS_KEYCHAIN=1"; echo "ANDROID_HOME=$SHARED_SDK"; } > "$NEW_STATE/runner.env"
  say "store: a consistent copy of runner.sqlite (same runner id, so its leases and jobs carry on)"
  [ -f "$NEW_STATE/runner.sqlite" ] || sqlite3 "$OWNER_STATE/runner.sqlite" ".backup '$NEW_STATE/runner.sqlite'"
  for f in queue-origins.json heartbeat.json; do [ -f "$OWNER_STATE/$f" ] && cp "$OWNER_STATE/$f" "$NEW_STATE/"; done
  say "App Store Connect key (config file, no keychain) and the Google service account"
  ASC_TMP=$(mktemp -d)
  sudo -u "$OWNER" asc auth export-to-config --confirm --config "$ASC_TMP/config.json" --private-key-dir "$ASC_TMP" >/dev/null
  cp "$ASC_TMP"/*.p8 "$NEW_HOME/.asc/keys/AuthKey.p8"
  jq --arg k "$NEW_HOME/.asc/keys/AuthKey.p8" '.private_key_path = $k | .keys |= map(.private_key_path = $k)' "$ASC_TMP/config.json" > "$NEW_HOME/.asc/config.json"
  rm -rf "$ASC_TMP"
  cp "$OWNER_HOME/.config/isobot/play-isobot-aso.json" "$NEW_HOME/.config/isobot/"
  say "tools: scrawl, the ASO tracker, the isobot-api35 AVD template"
  [ -x "$OWNER_HOME/.local/bin/scrawl" ] && cp -L "$OWNER_HOME/.local/bin/scrawl" "$NEW_HOME/.local/bin/scrawl"
  [ -d "$OWNER_HOME/dev/aso-tool" ] && rsync -a --delete --exclude node_modules/.cache "$OWNER_HOME/dev/aso-tool/" "$NEW_HOME/dev/aso-tool/"
  if [ -f "$OWNER_HOME/.android/avd/isobot-api35.ini" ]; then
    rsync -a "$OWNER_HOME/.android/avd/isobot-api35.avd/config.ini" "$NEW_HOME/.android/avd/isobot-api35.avd/"
    sed "s#$OWNER_HOME/.android#$NEW_HOME/.android#g" "$OWNER_HOME/.android/avd/isobot-api35.ini" > "$NEW_HOME/.android/avd/isobot-api35.ini"
  fi
  chown -R "$ACCOUNT" "$NEW_STATE" "$NEW_HOME/.asc" "$NEW_HOME/.config" "$NEW_HOME/.local" "$NEW_HOME/dev" "$NEW_HOME/.android"
  chmod 600 "$NEW_STATE/runner.env" "$NEW_HOME/.asc/config.json" "$NEW_HOME/.asc/keys/AuthKey.p8" "$NEW_HOME/.config/isobot/play-isobot-aso.json"
  say "copied. Next: sudo $0 setup"
}

setup() {
  need_root
  say "isobot's checkout of this repository (its runner updates it itself after merges)"
  if [ -d "$NEW_HOME/dev/isobot/.git" ]; then as_isobot git -C "$NEW_HOME/dev/isobot" pull -q --ff-only
  else as_isobot git clone -q "$REPO_URL" "$NEW_HOME/dev/isobot"; fi
  say "Claude Code for isobot (its runner uses CLAUDE_CODE_OAUTH_TOKEN from runner.env)"
  as_isobot sh -c 'command -v claude >/dev/null || curl -fsSL https://claude.ai/install.sh | bash' >/dev/null
  say "build and write the LaunchAgent; it starts at isobot's next login"
  as_isobot sh -c "cd '$NEW_HOME/dev/isobot/runner' && ISOBOT_LAUNCHD_NO_START=1 ./launchd/install.sh"
  as_isobot node "$NEW_HOME/dev/isobot/runner/dist/main.js" doctor || true
  say "set up. Next: $0 retire (as $OWNER), then reboot"
}

retire() {
  [ "$(id -un)" = "$OWNER" ] || { echo "run retire as $OWNER, without sudo" >&2; exit 1; }
  "$OWNER_HOME/dev/isobot/runner/launchd/install.sh" uninstall
  say "your runner is gone; its state stays in $OWNER_STATE as a backup. Reboot to start isobot's."
}

case "${1:-}" in
  create|drain|copy|setup|retire) "$1" ;;
  *) sed -n 2,12p "$0"; exit 1 ;;
esac
