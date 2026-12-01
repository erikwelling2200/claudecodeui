#!/usr/bin/env bash
# Trial-applies every upstream commit that main does not have yet, one at a time, onto main in a throwaway
# worktree, and prints one line per commit: clean or CONFLICT(<files>), subject, size.
# Each commit is tried on its own against main, so a later commit can show conflicts that only come from an
# earlier upstream commit it builds on; read the list with that in mind.
#
# Usage: bash .claude/skills/upstream-sync/scripts/triage.sh [base-ref]   (base-ref defaults to main)
set -euo pipefail

base="${1:-main}"
repo="$(git rev-parse --show-toplevel)"
tmp="$(mktemp -d)"
cleanup() { git -C "$repo" worktree remove --force "$tmp" >/dev/null 2>&1 || true; rm -rf "$tmp"; git -C "$repo" worktree prune; }
trap cleanup EXIT

# No node_modules here: nothing is built or tested, only applied.
git -C "$repo" worktree add -q --detach "$tmp" "$base"
cd "$tmp"

for commit in $(git rev-list --reverse --no-merges --cherry-pick --right-only "$base...upstream/main"); do
  subject="$(git log -1 --format='%h %ad %s' --date=short "$commit" | cut -c1-110)"
  size="$(git show --shortstat --format= "$commit" | sed 's/ changed//;s/ insertions*(+)/+/;s/ deletions*(-)/-/')"
  if git cherry-pick -n "$commit" >/dev/null 2>&1; then
    result="clean"
  else
    result="CONFLICT($(git diff --name-only --diff-filter=U | tr '\n' ' ' | sed 's/ $//'))"
  fi
  git reset -q --hard HEAD
  git clean -qfd
  printf '%s | %s |%s\n' "$result" "$subject" "$size"
done
