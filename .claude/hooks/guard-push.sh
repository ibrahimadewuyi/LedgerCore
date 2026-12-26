#!/usr/bin/env bash
# PreToolUse hook: exit 2 blocks the command. A guardrail against mistakes, not a security boundary.
input=$(cat)
cmd=$(printf '%s' "$input" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("tool_input",{}).get("command",""))') \
  || { echo "guard-push: could not read the command" >&2; exit 2; }
printf '%s' "$cmd" | grep -Eq '(^|[;&|[:space:]])git([[:space:]]+-[^[:space:]]+([[:space:]]+[^-][^[:space:]]*)?)*[[:space:]]+push([[:space:]]|$)' || exit 0

deny() { echo "Push blocked: $1" >&2; exit 2; }
cd "${CLAUDE_PROJECT_DIR:-.}" || deny "no project directory"
printf '%s' "$cmd" | grep -Eq '(--force|--mirror|--delete|--all|(^|[[:space:]])-[a-zA-Z]*f|[[:space:]]\+)' && deny "force, delete or bulk push"
printf '%s' "$cmd" | grep -Eq '([[:space:]:/])(main|master)([[:space:]]|$)' && deny "target is main"
branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null)
case "$branch" in feat/*) ;; *) deny "current branch '$branch' is not feat/*";; esac
[ "$(cat .claude/state/verified 2>/dev/null)" = "$(git rev-parse HEAD)" ] || deny "HEAD is not verified; run .claude/scripts/verify.sh"
exit 0
