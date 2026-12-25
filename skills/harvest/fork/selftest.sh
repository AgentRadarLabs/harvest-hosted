#!/usr/bin/env bash
# Offline check of the fork kit: script syntax, settings, meeting URL validation, the generated command, no secrets.
# Launches nothing. Prints "selftest: PASS" or "selftest: FAIL".
set -euo pipefail
cd "$(dirname "$0")"
fail=0
bad() { echo "FAIL: $*"; fail=1; }
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
export TMPDIR="$tmp" NOTES_DIR="$tmp/meetings" PRINT_ONLY=1

if command -v shellcheck >/dev/null; then shellcheck ./*.sh || bad shellcheck
else echo "skip: shellcheck not installed"; fi
for f in ./*.sh; do bash -n "$f" || bad "syntax $f"; done
node -e '
const s = JSON.parse(require("fs").readFileSync("fork-settings.json", "utf8"));
if (s.disableAllHooks !== true) throw new Error("hooks must be off in the fork");
' || bad "fork-settings.json"

export REPORT_TO=test-main CLAUDE_CODE_SESSION_ID=00000000-0000-0000-0000-000000000000
unset FORK_FROM MODEL SESSION_NAME UNSET_ENV OWNER || true
for u in https://meet.google.com/abc-defg-hij "https://meet.google.com/abc-defg-hij?authuser=1" \
  https://zoom.us/j/1234567890 "https://us02web.zoom.us/j/12345678901?pwd=aBc.12" https://zoom.us/w/123456789 --dry \
  "https://teams.microsoft.com/l/meetup-join/19%3ameeting_AbC-123_xyz%40thread.v2/0?context=%7b%22Tid%22%3a%22a-1%22%7d" \
  "https://teams.microsoft.com/meet/2345678901234?p=AbC123&utm_source=x" https://teams.live.com/meet/9345678901234 \
  "https://teams.microsoft.com/dl/launcher/launcher.html?url=%2F_%23%2Fl%2Fmeetup-join%2F19%3ameeting_AbC123xyz%40thread.v2%2F0&type=meetup-join"; do
  bash meet-start.sh "$u" >/dev/null 2>&1 || bad "rejected good input $u"
done
for u in "" http://meet.google.com/abc-defg-hij https://meet.google.com.evil.io/abc-defg-hij \
  https://meet.google.com/abc-defg-hijk "https://meet.google.com/abc-defg-hij;rm -rf ~" https://zoom.us.evil.io/j/1234567890 \
  "https://zoom.us/j/1234567890?pwd=a b" https://teams.microsoft.com/l/meetup-join/x \
  https://teams.microsoft.com.evil.io/meet/2345678901234 https://teams.microsoft.com/meet/12 \
  "https://teams.microsoft.com/meet/2345678901234?p=a b" "https://teams.microsoft.com/meet/2345678901234?p=a;id" \
  "https://discord.com/channels/123456789012345678/123456789012345678"; do
  rc=0; bash meet-start.sh "$u" >/dev/null 2>&1 || rc=$?
  [ "$rc" -eq 2 ] || bad "accepted bad input '$u' (rc=$rc)"
done
expect_reject() { local rc=0; env "$@" bash meet-start.sh --dry >/dev/null 2>&1 || rc=$?; [ "$rc" -eq 2 ] || bad "accepted $*"; }
expect_reject SESSION_NAME='x;y'
expect_reject REPORT_TO=
expect_reject REPORT_TO=main
expect_reject CLAUDE_CODE_SESSION_ID=
# shellcheck disable=SC2016  # the literal $(id) is the attack being refused
expect_reject OWNER='a$(id)'
expect_reject MODEL='opus;id'
expect_reject UNSET_ENV='OK BAD;NAME'

out="$(bash meet-start.sh https://meet.google.com/abc-defg-hij)"
has() { grep -qF -- "$1" <<<"$out" || bad "$2"; }
has '--bg --resume 00000000-0000-0000-0000-000000000000 --fork-session' "not forked from the caller"
has 'CLAUDE_CODE_DISABLE_CRON=1' "crons not off"
has '--strict-mcp-config --mcp-config' "MCP not strict"
has '--setting-sources user --settings' "project settings not dropped"
has '--dangerously-load-development-channels server:harvest-hosted' "no Harvest channel"
has '-u HARVEST_TOKEN' "credential env reaches the fork"
has 'FORK of test-main (session 00000000-0000-0000-0000-000000000000)' "brief does not name the main session"
for m in 'JOB j1 read' 'JOB j1 write' 'RESULT j1 ok' 'RESULT j1 failed' 'RESULT j1 cancelled' 'NEWS now' 'NEWS when_idle' 'NEWS if_asked' 'CANCEL j1' 'STATE active' 'STATE waiting_room' 'STATE failed' 'STATE dry' 'FEEDBACK <id>' 'MEETING FINAL: '; do
  has "$m" "brief lacks the message '$m'"
  grep -qF -- "$m" ../SKILL.md || bad "SKILL.md lacks the message '$m'"
done
has 'state: "start"' "brief does not open jobs in Harvest"
has '{"tool": "update_job"}' "brief does not check that the server supports jobs"
has 'too_many_jobs' "brief does not say what an untracked job means"
has 'call turn_ended' "hooks are off and the brief does not end an unanswered turn"
has 'agent_model <your own model id>' "default model is not the caller's"
grep -q -- '--model' <<<"$out" && bad "a model is forced by default"
grep -q '__[A-Z_]*__' <<<"$out" && bad "unfilled brief placeholder"
out="$(MODEL='claude-opus-5-5[1m]' UNSET_ENV='MY_BOT_TOKEN' bash meet-start.sh --dry)"
has 'claude-opus-5-5\[1m\]' "MODEL not passed"
has 'CLAUDE_CODE_AUTO_COMPACT_WINDOW=1000000' "1M window not set for a [1m] model"
has '-u MY_BOT_TOKEN' "UNSET_ENV ignored"

# Secrets and personal data: tokens, keys, private keys, emails, phone numbers, UUIDs, long hex, home paths.
pat='hvst_(live|dev)_[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abpr]-|-----BEGIN|[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z.]{2,}|\+[0-9][0-9 ()-]{8,}[0-9]|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\b[0-9a-f]{12,}\b|/(Users|home)/[A-Za-z]'
if grep -rInE "$pat" --exclude=selftest.sh . ; then bad "secret-looking strings above"; fi

if [ "$fail" -ne 0 ]; then echo "selftest: FAIL"; exit 1; fi
echo "selftest: PASS"
