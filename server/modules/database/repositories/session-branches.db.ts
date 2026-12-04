import { getConnection } from '@/modules/database/connection.js';
import type { SessionBranch } from '@/shared/types.js';

export const sessionBranchesDb = {
  /** The chat's repositories with the branch each was last changed on, by folder. */
  listBySession(sessionId: string): SessionBranch[] {
    return getConnection()
      .prepare('SELECT repo_path AS repo, branch FROM session_branches WHERE session_id = ? ORDER BY repo_path')
      .all(sessionId) as SessionBranch[];
  },

  /** Records the branch a chat changed a repository on, replacing the one recorded before. */
  upsert(sessionId: string, repo: string, branch: string): void {
    getConnection().prepare(
      `INSERT INTO session_branches (session_id, repo_path, branch, updated_at)
       VALUES (?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(session_id, repo_path) DO UPDATE SET
         branch = excluded.branch,
         updated_at = CURRENT_TIMESTAMP`
    ).run(sessionId, repo, branch);
  },
};
