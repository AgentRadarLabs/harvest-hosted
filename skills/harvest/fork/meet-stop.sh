#!/usr/bin/env bash
# Stop the meeting fork started by meet-start.sh (after it sent MEETING FINAL). Stops only that background session.
S="${SESSION_NAME:-harvest-meet}"
[[ "$S" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "SESSION_NAME: letters, digits, _ and - only" >&2; exit 2; }
f="${TMPDIR:-/tmp}/$S/fork-id"
[ -f "$f" ] || { echo "not running"; exit 0; }
id="$(cat "$f")"
[[ "$id" =~ ^[0-9a-f]+$ ]] || { echo "bad id in $f" >&2; exit 1; }
claude stop "$id" >/dev/null 2>&1 || echo "already stopped: $id"
rm -f "$f" && echo "stopped $S ($id)"
