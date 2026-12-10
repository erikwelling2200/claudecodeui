import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import { sessionBranchesDb, sessionsDb } from '@/modules/database/index.js';
import type { SessionBranch } from '@/shared/types.js';

const execFileAsync = promisify(execFile);

const FILE_EDITING_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

// What `git commit` (and cherry-pick, revert, amend) prints first: `[branch sha] subject`,
// or `[branch (root-commit) sha] subject`. A detached HEAD prints `[detached HEAD sha]`, which this skips.
const COMMIT_SUMMARY_PATTERN = /^\[([^\s\]]+)(?: \(root-commit\))? ([0-9a-f]{7,40})\]/gm;

// The folders a shell command points git at: `git -C <dir>` and `cd <dir>`, each bare or quoted.
const COMMAND_FOLDER_PATTERN = /(?:-C|(?:^|[;&|(]\s*)cd)\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|)]+))/g;

type ToolUse = {
  toolName: string;
  toolInput: unknown;
  toolResponse: unknown;
  /** The chat's working directory, which a relative path in a shell command starts from. */
  cwd: string;
};

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { windowsHide: true, timeout: 10000 });
  return stdout.trim();
}

/** The repository top level and checked-out branch of a folder, or null outside a repository or on a detached HEAD. */
async function readCheckout(folder: string): Promise<{ repo: string; branch: string } | null> {
  try {
    const [repo, branch] = (await git(folder, ['rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD'])).split(/\r?\n/);
    if (!repo || !branch || branch === 'HEAD') return null;
    return { repo: path.resolve(repo), branch };
  } catch {
    return null;
  }
}

/** A Git Bash path (`/c/Tools/x`) as the Windows path a native git understands. */
function toNativePath(folder: string): string {
  if (process.platform !== 'win32') return folder;
  const match = /^\/([a-zA-Z])(\/.*)?$/.exec(folder);
  return match ? `${match[1].toUpperCase()}:${match[2] ?? '/'}` : folder;
}

function readCommandFolders(command: string, cwd: string): string[] {
  const folders = [...command.matchAll(COMMAND_FOLDER_PATTERN)]
    .map((match) => toNativePath(match[1] ?? match[2] ?? match[3]))
    .map((folder) => path.resolve(cwd, folder));
  return [...new Set([...folders, cwd])];
}

function readShellOutput(toolResponse: unknown): string {
  if (typeof toolResponse === 'string') return toolResponse;
  const stdout = (toolResponse as { stdout?: unknown } | null)?.stdout;
  return typeof stdout === 'string' ? stdout : '';
}

/**
 * The repository a commit printed by a shell command landed in: the first
 * folder the command named (or the chat's directory) whose branch of that
 * name contains the commit.
 */
async function findCommitRepo(folders: string[], branch: string, sha: string): Promise<string | null> {
  for (const folder of folders) {
    try {
      await git(folder, ['merge-base', '--is-ancestor', sha, `refs/heads/${branch}`]);
      return path.resolve(await git(folder, ['rev-parse', '--show-toplevel']));
    } catch {
      // Not this folder's commit, or not a repository at all.
    }
  }
  return null;
}

async function readChangedCheckouts({ toolName, toolInput, toolResponse, cwd }: ToolUse): Promise<Array<{ repo: string; branch: string }>> {
  const input = (toolInput ?? {}) as Record<string, unknown>;

  if (FILE_EDITING_TOOLS.has(toolName)) {
    const filePath = input.file_path ?? input.notebook_path;
    if (typeof filePath !== 'string' || !filePath) return [];
    const checkout = await readCheckout(path.dirname(path.resolve(cwd, filePath)));
    return checkout ? [checkout] : [];
  }

  if (toolName === 'Bash' && typeof input.command === 'string' && /\bgit\b/.test(input.command)) {
    const commits = [...readShellOutput(toolResponse).matchAll(COMMIT_SUMMARY_PATTERN)];
    if (commits.length === 0) return [];
    const folders = readCommandFolders(input.command, cwd);
    const checkouts: Array<{ repo: string; branch: string }> = [];
    for (const [, branch, sha] of commits) {
      const repo = await findCommitRepo(folders, branch, sha);
      if (repo) checkouts.push({ repo, branch });
    }
    return checkouts;
  }

  return [];
}

/**
 * Records the repository and branch a finished tool call changed: the file an
 * edit tool wrote, or each commit a shell command printed. Used by the Claude
 * runtime's PostToolUse hook.
 *
 * @param sessionIdOrProviderSessionId the app session id when the run has one, else the id the CLI reported.
 */
export async function recordSessionBranchFromToolUse(sessionIdOrProviderSessionId: string, toolUse: ToolUse): Promise<void> {
  const checkouts = await readChangedCheckouts(toolUse);
  if (checkouts.length === 0) return;

  const row = sessionsDb.getSessionById(sessionIdOrProviderSessionId)
    ?? sessionsDb.getSessionByProviderSessionId(sessionIdOrProviderSessionId);
  if (!row) return;

  for (const { repo, branch } of checkouts) sessionBranchesDb.upsert(row.session_id, repo, branch);
}

/** The chat's repositories with the branch each was last changed on. Used by the session-branches route. */
export function getSessionBranches(sessionId: string): SessionBranch[] {
  return sessionBranchesDb.listBySession(sessionId);
}
