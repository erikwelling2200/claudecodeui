---
name: upstream-sync
description: Bring fixes and improvements from upstream (siteboon/claudecodeui) into this fork without a full merge. Lists what upstream added since the last sync, trial-applies each commit, takes the clear-cut ones, asks about the ambiguous ones, cherry-picks where that applies and re-implements a fix on the fork's own code where that is easier, then records upstream as reviewed with `git merge -s ours upstream/main`. Use when the user invokes /upstream-sync, or asks whether upstream has anything worth taking, to sync with upstream, or to pull in upstream fixes.
---

# Sync fixes from upstream

This fork carries well over a hundred commits of its own, many in the same core files upstream keeps changing (the
Claude runtime, the chat WebSocket service, the composer, the sidebar). A full `git merge upstream/main` conflicts in
dozens of files, mostly over features this fork does not use. So upstream is taken **selectively**, and each sync ends
with a `-s ours` merge that tells git "everything up to here has been reviewed". The next sync then sees only what
upstream added after it.

The cost of that marker: git treats skipped commits as merged. A later real merge will not bring them in; take one
afterwards only by cherry-picking it explicitly.

## 1. Set up

1. `git fetch origin && git fetch upstream`. The `upstream` remote is `https://github.com/siteboon/claudecodeui.git`;
   add it if it is missing.
2. Pick a worktree with the `find-worktree` skill and create a branch `upstream-sync` from `main` there. Never work on
   `main` directly: the server in daily use runs from the main checkout.
3. Check that the worktree has `node_modules` (`ls node_modules/.bin/tsc`), and run `npm install` if not. Tests and
   typecheck need it.

## 2. Triage

```bash
git log --no-merges --cherry-pick --right-only --format='%h %ad %s' --date=short main...upstream/main
bash .claude/skills/upstream-sync/scripts/triage.sh
```

The script applies each new upstream commit on its own to `main` in a temporary worktree, prints `clean` or
`CONFLICT(<files>)` with its size, and removes the worktree afterwards. Each commit is tried alone, so a conflict can
come from an earlier upstream commit it builds on rather than from the fork.

For every commit, read its message and, where it is not obvious, its diff (`git show <sha>`), then put it in one
bucket:

**Take without asking** (clear-cut):
- A bug fix in code this fork runs: chat, composer, transcript, sidebar, file tree, code editor, Claude runtime,
  permissions, scheduled/queued messages, auth, server security.
- A small improvement to a feature the fork already has, which does not change a behaviour the fork chose differently.

**Skip without asking** (list them in the report, one line each):
- Release bumps (`chore(release)`), CHANGELOG, version numbers.
- Providers other than Claude (OpenCode, Codex, Cursor, Gemini): the fork's user runs Claude only.
- Translations other than English, desktop packaging, plugin listings, docs for features the fork lacks.
- Fixes for something the fork already solved its own way. Check before assuming: `git log --oneline -i --grep=<keyword> main`,
  then read the fork's code at that spot.
- Fixes to code the fork removed or replaced (for example a layout the fork gave a fixed width).

**Ask** (`AskUserQuestion`, multiSelect, a short description per commit saying what it does and what taking it costs):
- New features, and anything that changes UX or behaviour visibly.
- Anything that overlaps a fork feature with a different design (steering and queueing, archive/delete, threads, the
  model list, permission modes, file links).
- Ports that are large compared to their benefit (roughly: more than a few hundred lines of conflict work).

Ask once, with all ambiguous commits batched (up to 4 questions of up to 4 options each), and give a recommendation per
commit. Do not ask about the clear-cut ones.

## 3. Apply

Work oldest first, so later commits find what they build on.

- **Clean**: `git cherry-pick -x <sha>`.
- **Conflict, fork code still has the same shape**: resolve it keeping both sides' intent. Where the fork renamed or
  restructured something, write the upstream change in the fork's terms (its helpers, its props, its `turnWriter`
  rather than `ws`, and so on).
- **Conflict, fork code is structurally different**: re-implement the fix on the fork's code instead of forcing the
  patch. Abort the cherry-pick, make the change by hand, and commit it with upstream's subject and a body that says
  `Ported from upstream <full sha>.` plus one line on what differs. If the same bug exists on another fork-only path
  (for example the fork's own steer path), fix it there too.
- **Already covered once you look closer**: `git cherry-pick --skip` and note why in the report.

For every commit that conflicted, add a line under `(cherry picked from commit ...)` saying what was adapted.

Tests that come with a commit:
- Keep them and make them pass against the fork. Fit them to the fork's props and components; drop an assertion only
  where the fork deliberately differs (say so in the commit), never to make a real failure go away.
- Leave out tests of features the fork does not have (`git rm` a test file deleted in the fork and modified upstream).
- Run the targeted tests after each commit: `npx vitest run <files>` for the client,
  `npx tsx --tsconfig server/tsconfig.json --test <files>` for the server, plus `npm run typecheck`.

### Traps met in this repo

- **The pre-commit hook (lint-staged) fails with `fatal: Needed a single revision` when unstaged changes sit next to
  staged ones** in a linked worktree. Copy the unstaged files to the scratchpad, `git checkout -- <them>`, commit, copy
  them back. Do not use `git stash` for this: the stash list is shared across every worktree, and other chats' stashes
  live in it.
- **When `git cherry-pick --continue` fails on a hook, the cherry-pick is over but everything stays staged.** The next
  `git commit` then takes the whole commit's files under whatever message you give it. Run `git status` before every
  commit after a failed continue.
- **commitlint limits body lines to 100 characters.** Check a message with `npx commitlint --edit <file>` before
  committing; upstream's own messages pass.
- **A new dependency in `package.json`** (upstream added `ajv-formats` once) has to be installed in the main checkout
  before `npm run build:client` there, or the build fails.
- **The full suites are slow.** Run them once at the end, in the background with a long timeout: the server suite takes
  about 10 minutes, the client suite longer. A failure is only caused by the sync if it does not also fail on `main`;
  check the test's files against `git diff --name-only main...HEAD` before blaming the sync.

## 4. Record and roll out

1. Record upstream as reviewed, on the sync branch:
   ```bash
   git merge -s ours upstream/main -m "chore(upstream): record upstream/main as reviewed up to $(git rev-parse --short upstream/main)

   Fixes taken from it are in the commits before this one; everything else was deliberately skipped.
   Next time, git log main..upstream/main lists only what upstream added after this point."
   ```
   (End the message with the commit attribution line.) This must come **after** the last cherry-pick, and it must name
   the same `upstream/main` the triage looked at: do not fetch upstream between triage and this step.
2. `git merge main` into the sync branch (main may have moved), then `npm run typecheck`.
3. In the main checkout: `git merge --ff-only upstream-sync`. If `origin/main` is ahead, merge it in too, then
   `git push origin main`. Delete the `upstream-sync` branch afterwards and leave the sync worktree detached.
4. Make it live, as the project `CLAUDE.md` says: `npm run build:client` when `src/` changed (tell the user to
   hard-reload), and **ask** before restarting the server when `server/` or `shared/` changed.
5. Check: `git log --oneline main..upstream/main` now prints nothing.

## 5. Report

Lead with what changed for the user. Then, grouped:
- **Taken**: one line per commit, what it fixes, and whether it was cherry-picked, adapted or re-implemented.
- **Skipped**: one line per group (releases, other providers, translations) and one per individually skipped fix with
  the reason (already covered by fork commit `<sha>`, code no longer exists, ...).
- **Asked and declined**: one line each, so they can be taken later by sha.
- Test results with numbers, and any failure that was already there on `main`.
- Whether a server restart is still pending.
