import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionBranchesDb, sessionsDb } from '@/modules/database/index.js';
import { recordSessionBranchFromToolUse } from '@/modules/session-branches/index.js';

const SESSION_ID = 'branch-session';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
}

/** Runs a test against a fresh database and a git repository on branch `feature`, with a second folder outside any repository. */
async function withRepository(runTest: (repo: string, outside: string) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await realpath(await mkdtemp(path.join(tmpdir(), 'session-branches-')));
  const repo = path.join(tempDirectory, 'repo');
  const outside = path.join(tempDirectory, 'outside');
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    execFileSync('git', ['init', '-q', outside]);
    await rm(path.join(outside, '.git'), { recursive: true, force: true });
    await writeFile(path.join(repo, 'a.txt'), 'a');
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-q', '-m', 'first');
    git(repo, 'switch', '-q', '-c', 'feature');
    sessionsDb.createAppSession(SESSION_ID, 'claude', repo, 'Branch session');
    await runTest(repo, outside);
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('an edit records the branch checked out in the edited file\'s repository', async () => {
  await withRepository(async (repo) => {
    await recordSessionBranchFromToolUse(SESSION_ID, {
      toolName: 'Edit',
      toolInput: { file_path: path.join(repo, 'a.txt') },
      toolResponse: {},
      cwd: repo,
    });
    assert.deepEqual(sessionBranchesDb.listBySession(SESSION_ID), [{ repo: path.resolve(repo), branch: 'feature' }]);
  });
});

test('a commit printed by a shell command records its branch in the repository the command named', async () => {
  await withRepository(async (repo, outside) => {
    await writeFile(path.join(repo, 'b.txt'), 'b');
    git(repo, 'add', 'b.txt');
    const output = git(repo, 'commit', '-m', 'second');
    git(repo, 'switch', '-q', 'main');

    await recordSessionBranchFromToolUse(SESSION_ID, {
      toolName: 'Bash',
      toolInput: { command: `git -C "${repo}" commit -m second` },
      toolResponse: { stdout: output },
      cwd: outside,
    });
    assert.deepEqual(sessionBranchesDb.listBySession(SESSION_ID), [{ repo: path.resolve(repo), branch: 'feature' }]);
  });
});

test('nothing is recorded outside a repository or for a command that made no commit', async () => {
  await withRepository(async (repo, outside) => {
    await recordSessionBranchFromToolUse(SESSION_ID, {
      toolName: 'Write',
      toolInput: { file_path: path.join(outside, 'c.txt') },
      toolResponse: {},
      cwd: outside,
    });
    await recordSessionBranchFromToolUse(SESSION_ID, {
      toolName: 'Bash',
      toolInput: { command: 'git status' },
      toolResponse: { stdout: 'On branch feature' },
      cwd: repo,
    });
    assert.deepEqual(sessionBranchesDb.listBySession(SESSION_ID), []);
  });
});
