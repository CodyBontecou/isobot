#!/bin/sh
# Switches this Mac's runner on or off without stranding its work, for a Mac that comes and goes (a laptop
# beside the always-on mini). Run it with sh, like install.sh:
#   sh runner/launchd/switch.sh on            build, install and start, taking work again
#   sh runner/launchd/switch.sh off [minutes] stop taking work, let running builds finish (default 15 min), stop;
#                                             builds still running then are handed to another runner at once
#   sh runner/launchd/switch.sh status
# A Mac that just sleeps or loses Wi-Fi needs none of this: its claims lapse after 15 minutes and another runner
# takes the work over (docs/runner.md, "Two runners").
set -eu

LABEL="tech.isolated.isobot-runner"
LAUNCHD="$(cd "$(dirname "$0")" && pwd)"
RUNNER="$(cd "$LAUNCHD/.." && pwd)"
DOMAIN="gui/$(id -u)"
LOCK="${ISOBOT_HOME:-$HOME/Library/Application Support/isobot}/runner.lock"
runner() { node "$RUNNER/dist/main.js" "$@"; }

case "${1:-status}" in
  on)
    sh "$LAUNCHD/install.sh"
    # `off` left it paused; a fresh start takes work again.
    runner resume
    ;;
  off)
    minutes="${2:-15}"
    drained=yes
    if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
      runner drain "$minutes" || drained=no
    fi
    pid="$(cat "$LOCK" 2>/dev/null || true)"
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    # bootout returns while the runner is still stopping (it hands the lead on and flushes its store first), and
    # `handback` refuses to run until the process holding the lock is gone.
    # A zombie (exited, not yet reaped) no longer holds the lock, so it doesn't count as running.
    alive() { kill -0 "$1" 2>/dev/null && case "$(ps -o stat= -p "$1" 2>/dev/null)" in Z*) return 1 ;; esac; }
    i=0
    while [ -n "$pid" ] && alive "$pid" && [ $i -lt 30 ]; do sleep 1; i=$((i + 1)); done
    rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
    # The killed builds keep their work on this Mac; another runner takes the issues over from GitHub.
    [ "$drained" = yes ] || runner handback
    echo "isobot runner off"
    ;;
  status)
    if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then echo on; runner status | head -1; else echo off; fi
    ;;
  *)
    echo "usage: sh runner/launchd/switch.sh on | off [minutes] | status" >&2
    exit 2
    ;;
esac
