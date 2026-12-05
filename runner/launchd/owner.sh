#!/bin/sh
# The owner's helper (docs/owner-helper.md): answers cloud builders' requests for files on this Mac, in the OWNER's
# account. Run as yourself, not as isobot.
#   runner/launchd/owner.sh install     build, write owner.env if missing, start
#   runner/launchd/owner.sh uninstall   stop and remove (owner.env and grants.json are kept)
set -eu

LABEL="tech.isolated.isobot-owner"
RUNNER="$(cd "$(dirname "$0")/.." && pwd)"
STATE="${ISOBOT_OWNER_HOME:-$HOME/Library/Application Support/isobot-owner}"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

if [ "${1:-}" = "uninstall" ]; then
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Removed $LABEL. $STATE is kept."
  exit 0
fi
[ "${1:-}" = "install" ] || { sed -n 2,6p "$0"; exit 1; }

NODE="$(command -v node)" || { echo "node is not on PATH" >&2; exit 1; }
mkdir -p "$STATE" "$HOME/Library/LaunchAgents"
chmod 700 "$STATE"
if [ ! -f "$STATE/owner.env" ]; then
  cat > "$STATE/owner.env" <<ENV
# The owner's helper. Only these keys: it never reads the runner's runner.env.
ISOBOT_SANDBOX_URL=
# The sandbox Worker's RELAY_OWNER_TOKEN (not the Macs' RELAY_AGENT_TOKEN).
ISOBOT_RELAY_OWNER_TOKEN=
ISOBOT_DISCORD_BOT_TOKEN=
ISOBOT_DISCORD_CHANNEL_ID=
# Discord user ids whose 🔓 / 🚫 count, comma-separated.
ISOBOT_OWNER_DISCORD_IDS=
ENV
  chmod 600 "$STATE/owner.env"
  echo "Fill in $STATE/owner.env, then run this again." >&2
  exit 1
fi
chmod 600 "$STATE/owner.env"
(cd "$RUNNER" && npm ci --silent && npm run -s build)
sed -e "s#__NODE__#$NODE#g" -e "s#__RUNNER__#$RUNNER#g" -e "s#__STATE__#$STATE#g" "$RUNNER/launchd/$LABEL.plist" > "$PLIST"
plutil -lint "$PLIST" >/dev/null
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
i=0
while launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 && [ $i -lt 30 ]; do sleep 1; i=$((i + 1)); done
launchctl bootstrap "$DOMAIN" "$PLIST" || { sleep 3; launchctl bootstrap "$DOMAIN" "$PLIST"; }
echo "Installed $LABEL. Log: $STATE/owner.log"
