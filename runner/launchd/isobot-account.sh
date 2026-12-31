#!/bin/zsh
# Moves the Mac runner out of the owner's macOS account into a dedicated `isobot` account (docs/mac-account.md).
# The owner's home becomes unreadable to it (chmod 700), so cloud-written code that runs on this Mac (relay checks,
# simulators, uploads) can't see personal files, other repos' .env files, iCloud Drive or browser profiles.
#
#   sudo runner/launchd/isobot-account.sh create   # the account, auto-login, shared Android SDK (asks for a password)
#   runner/launchd/isobot-account.sh drain         # as the owner: stop taking new work, wait for running jobs, stop
#   sudo runner/launchd/isobot-account.sh copy     # runner.env, store, keys, tools → /Users/isobot
#   sudo runner/launchd/isobot-account.sh setup    # as isobot: clone, build, Claude Code, LaunchAgent
#   sudo runner/launchd/isobot-account.sh check    # as isobot: everything the runner needs is there; stop here if it isn't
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
REPO_URL=https://github.com/isolated-tech/isobot.git

say() { print -r -- $'\e[1m==>\e[0m '"$*"; }
need_root() { [ "$(id -u)" = 0 ] || { echo "run this step with sudo" >&2; exit 1; }; }
# From /: isobot can't read the folder this is run from.
as_isobot() { cd / && sudo -u "$ACCOUNT" -H env -i HOME="$NEW_HOME" USER="$ACCOUNT" PATH="$NEW_HOME/.local/bin:$NEW_HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" "$@"; }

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
  say "runner.env: every key, because this Mac leads every duty while the control container is off (docs/control.md)"
  { grep -vE '^(ASC_BYPASS_KEYCHAIN|ANDROID_HOME)=' "$OWNER_STATE/runner.env"; echo "ASC_BYPASS_KEYCHAIN=1"; echo "ANDROID_HOME=$SHARED_SDK"; } > "$NEW_STATE/runner.env"
  # Two keys name files in places isobot can't read: copy the files and point the keys at the copies.
  APP_DIR=$(sed -n 's/^ISOBOT_GITHUB_APP_DIR=//p' "$OWNER_STATE/runner.env"); APP_DIR=${APP_DIR/#\~/$OWNER_HOME}
  if [ -n "$APP_DIR" ]; then
    rsync -a --delete "$APP_DIR/" "$NEW_HOME/.config/isobot/github-app/"
    sed -i '' "s#^ISOBOT_GITHUB_APP_DIR=.*#ISOBOT_GITHUB_APP_DIR=$NEW_HOME/.config/isobot/github-app#" "$NEW_STATE/runner.env"
  fi
  ADS_KEY=$(sed -n 's/^ISOBOT_APPLE_ADS_KEY=//p' "$OWNER_STATE/runner.env"); ADS_KEY=${ADS_KEY/#\~/$OWNER_HOME}
  if [ -n "$ADS_KEY" ]; then
    cp "$ADS_KEY" "$NEW_HOME/.config/isobot/apple-ads.pem"
    sed -i '' "s#^ISOBOT_APPLE_ADS_KEY=.*#ISOBOT_APPLE_ADS_KEY=$NEW_HOME/.config/isobot/apple-ads.pem#" "$NEW_STATE/runner.env"
  fi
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
  say "tools: asc, scrawl, rg, the Rust toolchain, provisioning profiles, the ASO tracker, the isobot-api35 AVD template"
  for t in asc scrawl rg; do
    found=$(sudo -u "$OWNER" -i zsh -lc "whence -p $t" 2>/dev/null) || true
    [ -n "$found" ] || found="$OWNER_HOME/.local/bin/$t"
    if [ -x "$found" ]; then cp -L "$found" "$NEW_HOME/.local/bin/$t"; fi
  done
  if [ -d "$OWNER_HOME/.rustup" ]; then
    install -d "$NEW_HOME/.cargo"
    rsync -a "$OWNER_HOME/.rustup/" "$NEW_HOME/.rustup/"
    rsync -a "$OWNER_HOME/.cargo/bin" "$NEW_HOME/.cargo/"
    if [ -f "$OWNER_HOME/.cargo/config.toml" ]; then cp "$OWNER_HOME/.cargo/config.toml" "$NEW_HOME/.cargo/"; fi
    chown -R "$ACCOUNT" "$NEW_HOME/.rustup" "$NEW_HOME/.cargo"
  fi
  PROFILES="Library/Developer/Xcode/UserData/Provisioning Profiles"
  if [ -d "$OWNER_HOME/$PROFILES" ]; then
    as_isobot mkdir -p "$NEW_HOME/$PROFILES"
    rsync -a "$OWNER_HOME/$PROFILES/" "$NEW_HOME/$PROFILES/"
    chown -R "$ACCOUNT" "$NEW_HOME/$PROFILES"
  fi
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
  say "set up. Next: import the signing certificates (docs/mac-account.md), then sudo $0 check"
}

check() {
  need_root
  MISSING=0
  need() { if "${@:2}" >/dev/null 2>&1; then echo "ok       $1"; else echo "MISSING  $1"; MISSING=1; fi; }
  for t in node git jq rg cargo claude asc scrawl argent; do need "$t" as_isobot sh -c "command -v $t"; done
  need "runner.env" as_isobot test -r "$NEW_STATE/runner.env"
  need "store" as_isobot sqlite3 "$NEW_STATE/runner.sqlite" "select 1"
  need "GitHub App key" as_isobot test -r "$NEW_HOME/.config/isobot/github-app/private-key.pem"
  need "App Store Connect login" as_isobot env ASC_BYPASS_KEYCHAIN=1 asc apps list --limit 1
  need "Android SDK" as_isobot test -x "$SHARED_SDK/platform-tools/adb"
  need "LaunchAgent" as_isobot test -f "$NEW_HOME/Library/LaunchAgents/tech.isolated.isobot-runner.plist"
  need "distribution certificate" as_isobot sh -c "security find-identity -v -p codesigning | grep -q Distribution"
  need "development certificate" as_isobot sh -c "security find-identity -v -p codesigning | grep -q 'Apple Development'"
  if as_isobot test -r "$OWNER_HOME/dev"; then echo "OPEN     isobot can read $OWNER_HOME/dev"; MISSING=1; else echo "ok       your home is private"; fi
  [ "$MISSING" = 0 ] || { echo "Not ready: fix the lines above and run check again. Your own runner can still be started: runner/launchd/install.sh" >&2; exit 4; }
  say "ready. Next: $0 retire (as $OWNER), then reboot"
}

retire() {
  [ "$(id -un)" = "$OWNER" ] || { echo "run retire as $OWNER, without sudo" >&2; exit 1; }
  "$OWNER_HOME/dev/isobot/runner/launchd/install.sh" uninstall
  say "your runner is gone; its state stays in $OWNER_STATE as a backup. Reboot to start isobot's."
}

case "${1:-}" in
  create|drain|copy|setup|check|retire) "$1" ;;
  *) sed -n 2,13p "$0"; exit 1 ;;
esac
