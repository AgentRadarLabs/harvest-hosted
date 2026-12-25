#!/usr/bin/env bash
# Fork the calling Claude Code session into a background session that joins one meeting via Harvest.
# Run it from the main session (Bash tool, run_in_background), in that session's working folder.
# Pattern and isolation rules by Vadym (harvest-meeting-agent); see README "Claude Code: join as a fork".
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
usage: meet-start.sh <meeting url> | --dry
       meeting url: https://meet.google.com/xxx-xxxx-xxx, a Zoom https://[sub.]zoom.us/j/<id> or /w/<id> link,
                    or a Microsoft Teams invite link (/l/meetup-join/..., /meet/<id>); put the link in quotes
env:   REPORT_TO  (required) the main session's own name: its row in ListAgents, never "main"
       FORK_FROM  (default $CLAUDE_CODE_SESSION_ID) session to fork, i.e. the caller
       OWNER (the person the main session works for)  SESSION_NAME (harvest-meet)
       MODEL (default: your Claude Code default model; pass your own model id, or e.g. claude-opus-5-5[1m] for a big session)
       PERMISSION_MODE (dontAsk; set bypassPermissions when YOUR session bypasses permission prompts: cross-session
         messages are held unless both sessions are in the same class)
       EFFORT (low)  NOTES_DIR (./meetings; keep it in a trusted folder)  UNSET_ENV (extra env names to drop, e.g. your own bot tokens)
       PRINT_ONLY=1 (print the command and first prompt, launch nothing)
EOF
  exit 2
}

URL="${1:-}"; [ $# -eq 1 ] || usage
S="${SESSION_NAME:-harvest-meet}"
MAIN_ID="${FORK_FROM:-${CLAUDE_CODE_SESSION_ID:-}}"   # captured before the launch unsets it
MAIN="${REPORT_TO:-}"
OWNER="${OWNER:-the person $MAIN works for}"
MODEL="${MODEL:-}"
D="$(cd "$(dirname "$0")" && pwd)"

[[ "$S" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "SESSION_NAME: letters, digits, _ and - only" >&2; exit 2; }
[[ "$MAIN" =~ ^[A-Za-z0-9_.-]+$ && "$MAIN" != main ]] || { echo "REPORT_TO missing: set it to the main session's own name (run ListAgents in the main session, copy its own row's name)" >&2; exit 2; }
[[ "$MAIN_ID" =~ ^[A-Za-z0-9-]+$ ]] || { echo "no session to fork: run this from the main Claude Code session (CLAUDE_CODE_SESSION_ID is empty) or set FORK_FROM" >&2; exit 2; }
[[ "$OWNER" =~ ^[A-Za-z0-9_.\'\ -]+$ ]] || { echo "OWNER: letters, digits, spaces and _ . ' - only" >&2; exit 2; }
[[ -z "$MODEL" || "$MODEL" =~ ^[A-Za-z0-9._-]+(\[1m\])?$ ]] || { echo "MODEL: a model id or alias, optionally ending in [1m]" >&2; exit 2; }
PERMISSION_MODE="${PERMISSION_MODE:-dontAsk}"
[[ "$PERMISSION_MODE" = dontAsk || "$PERMISSION_MODE" = bypassPermissions ]] || { echo "PERMISSION_MODE: dontAsk or bypassPermissions" >&2; exit 2; }
[[ "${EFFORT:-low}" =~ ^[a-z]+$ ]] || { echo "EFFORT: a single word such as low" >&2; exit 2; }

# Paths Claude itself reads: native form (C:/... under Git Bash on Windows, unchanged elsewhere).
native() { (cd "$1" && { pwd -W 2>/dev/null || pwd; }); }
W="$(native "$PWD")"
# STATE (outside the project) holds the launch files and the fork id; the fork's own material goes to
# SCRATCH under NOTES_DIR, which must be in a trusted folder: background sessions refuse an untrusted --add-dir.
STATE_POSIX="${TMPDIR:-/tmp}/$S"
NOTES_POSIX="${NOTES_DIR:-$PWD/meetings}"
mkdir -p "$STATE_POSIX" "$NOTES_POSIX/$S-files"
STATE="$(native "$STATE_POSIX")"; NOTES="$(native "$NOTES_POSIX")"; SCRATCH="$NOTES/$S-files"

model_id="${MODEL%\[1m\]}"
# Teams invite links: the long form, the short form with a passcode, and the launcher page Outlook wraps the long form in.
teams_url='^https://teams\.(microsoft\.com|live\.com|cloud\.microsoft)/(l/meetup-join/19(:|%3[Aa])meeting_[A-Za-z0-9_-]+(@|%40)thread\.(v2|skype|tacv2)(/[0-9]+)?|meet/[0-9]{9,17}|dl/launcher/launcher\.html)([?][A-Za-z0-9=_.&%:@/+~-]*)?$'
if [ "$URL" = --dry ]; then
  TASK="DRY CHECK, do not join any meeting: confirm the harvest-hosted tools are visible, call list_sessions once, run ListAgents and CronList (create/delete nothing; say if the cron tool is missing), then report the MCP servers you have, the job count, the session list and agent names to $MAIN via SendMessage (first line: STATE dry) and stop."
elif [[ "$URL" =~ ^https://meet\.google\.com/[a-z]{3}-[a-z]{4}-[a-z]{3}([?][A-Za-z0-9=_.\&-]*)?$ \
     || "$URL" =~ ^https://([a-z0-9-]+\.)?zoom\.us/[jw]/[0-9]{9,12}([?][A-Za-z0-9=_.\&-]*)?$ \
     || "$URL" =~ $teams_url ]]; then
  TASK="Join this meeting via Harvest: $URL
Follow the Harvest skill: list_sessions once, join_meeting async=true (agent_model ${model_id:-<your own model id>}), poll get_join_status every 5-10 s up to 210 s, continue only at active. Report STATE active, STATE waiting_room or STATE failed to $MAIN via SendMessage."
else usage; fi

# The brief names the main session, its id and the owner, so the fork knows exactly whom it works for.
shopt -u patsub_replacement 2>/dev/null || true   # bash 5.2+: keep "&" literal; bash 3.2 has no such option
brief="$(<"$D/fork-brief.md")"
brief="${brief//__MAIN__/$MAIN}"; brief="${brief//__MAIN_ID__/$MAIN_ID}"; brief="${brief//__OWNER__/$OWNER}"
brief="${brief//__SESSION__/$S}"; brief="${brief//__SCRATCH__/$SCRATCH}"; brief="${brief//__NOTES_DIR__/$NOTES}"

# Isolation: only the Harvest MCP (strict), user settings only (no project hooks/plugins), all hooks off,
# no session/channel env or bot tokens (add yours with UNSET_ENV), crons off (the fork inherits the main
# session's session-only crons). Full system prompt rendered fresh (no snapshot of the main session's).
unset_env=(CLAUDECODE CLAUDE_CODE_SESSION_ID CLAUDE_CODE_CHILD_SESSION CLAUDE_CODE_CHILD_NOTES_DIR
  CLAUDE_CODE_MESSAGING_SOCKET CLAUDE_CODE_MESSAGING_TOKEN CLAUDE_CODE_SESSION_ATTENDED CLAUDE_PID CLAUDE_EFFORT
  CLAUDE_CODE_SUBAGENT_MODEL HARVEST_TOKEN TELEGRAM_BOT_TOKEN DISCORD_BOT_TOKEN SLACK_BOT_TOKEN)
read -ra extra <<<"${UNSET_ENV:-}"
for v in ${extra[@]+"${extra[@]}"}; do [[ "$v" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || { echo "UNSET_ENV: env names only" >&2; exit 2; }; done
unset_env+=(${extra[@]+"${extra[@]}"})
set_env=(ENABLE_TOOL_SEARCH=true CLAUDE_CODE_DISABLE_CRON=1)
model_args=()
if [ -n "$MODEL" ]; then
  unset_env+=(ANTHROPIC_MODEL); model_args=(--model "$MODEL")
  [[ "$MODEL" == *"[1m]" ]] && set_env+=(CLAUDE_CODE_AUTO_COMPACT_WINDOW=1000000)
fi
envargs=(); for v in "${unset_env[@]}"; do envargs+=(-u "$v"); done
args=(--bg --resume "$MAIN_ID" --fork-session -n "$S" ${model_args[@]+"${model_args[@]}"}
  --append-system-prompt-file "$STATE/fork-brief.md"
  --strict-mcp-config --mcp-config "$STATE/mcp.json" --setting-sources user --settings "$(native "$D")/fork-settings.json"
  --dangerously-load-development-channels server:harvest-hosted
  --permission-mode "$PERMISSION_MODE")
# dontAsk never prompts (nobody watches a background session): only these tools run, the rest is denied, so
# lookups and writes go to the main session as the brief says. Slides and notes may be written to the notes folder.
rule_path="$(sed -E 's#^([A-Za-z]):/#/\1/#' <<<"$NOTES")"   # permission rules: //abs/path, //c/... on Windows
[ "$PERMISSION_MODE" = dontAsk ] && args+=(--allowedTools "mcp__harvest-hosted__*,ToolSearch,Read,Glob,Grep,ListAgents,SendMessage,Agent,Write(/$rule_path/**),Edit(/$rule_path/**)")
case "$NOTES/" in "$W"/*) ;; *) args+=(--add-dir "$NOTES") ;; esac
# Older Claude Code has no system prompt snapshot, so nothing to turn off there.
cli_help="$(claude --help 2>/dev/null || true)"
if grep -q -- --system-prompt-snapshot <<<"$cli_help"; then args+=(--system-prompt-snapshot off); fi
args+=(--effort "${EFFORT:-low}")   # last: --allowedTools and --add-dir take several values and would eat the prompt
FIRST="$brief

$TASK"

if [ "${PRINT_ONLY:-0}" = 1 ]; then
  printf '%q ' env "${envargs[@]}" "${set_env[@]}" claude "${args[@]}" '<first prompt>'; printf '\n\n%s\n' "$FIRST"; exit 0
fi

for c in claude node; do command -v "$c" >/dev/null || { echo "$c not on PATH" >&2; exit 1; }; done
grep -q -- '--bg' <<<"$cli_help" || { echo "this Claude Code has no background sessions (--bg): run 'claude update'" >&2; exit 1; }
BRIDGE="${HARVEST_BRIDGE:-}"
for b in "$D/../channel-bridge.mjs" "$D/../../../scripts/channel-bridge.bundle.mjs"; do [ -n "$BRIDGE" ] || { [ -f "$b" ] && BRIDGE="$b"; }; done
[ -f "$BRIDGE" ] || { echo "Harvest bridge not found next to the skill: reinstall Harvest" >&2; exit 1; }
[ -f "${HARVEST_CONFIG_PATH:-$HOME/.harvest-hosted/config.json}" ] || { echo "no saved Harvest credential: run register.mjs import-env or device-start first" >&2; exit 1; }
[ ! -f "$STATE_POSIX/fork-id" ] || { echo "exists: $S (id $(cat "$STATE_POSIX/fork-id")); stop it with meet-stop.sh" >&2; exit 1; }

printf '%s\n' "$brief" >"$STATE_POSIX/fork-brief.md"
# The fork's only MCP server: the installed Harvest bridge, started exactly as the installer registers it.
node -e 'const p=require("path");console.log(JSON.stringify({mcpServers:{"harvest-hosted":{type:"stdio",command:process.execPath,args:[p.resolve(process.argv[1]),"--url","https://tryharvest.ai/mcp"]}}}))' \
  "$BRIDGE" >"$STATE_POSIX/mcp.json"

# --bg returns at once and prints the background session id; forking a big transcript continues in the background.
out="$(env "${envargs[@]}" "${set_env[@]}" claude "${args[@]}" "$FIRST" 2>&1)" || { echo "claude --bg failed: $out" >&2; exit 1; }
id="$(grep -oE 'backgrounded[^0-9a-f]*[0-9a-f]{6,}' <<<"$out" | grep -oE '[0-9a-f]{6,}$' | head -1 || true)"
[ -n "$id" ] || { echo "could not read the background session id from: $out" >&2; exit 1; }
printf '%s\n' "$id" >"$STATE_POSIX/fork-id"
echo "launched $S (background id $id; watch: claude logs $id, attach: claude attach $id)"
