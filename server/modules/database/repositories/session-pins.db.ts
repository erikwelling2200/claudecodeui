import { getConnection } from '@/modules/database/connection.js';
import type { SessionPinRecord } from '@/shared/types.js';

/** Providers uses this repository to persist each authenticated user's session pins. */
export const sessionPinsDb = {
  /**
   * Visible pins, most recent activity first, independent of recent-session pages; archived items stay hidden until
   * restored. A pinned thread carries its parent when that parent is active in the same project.
   */
  list(userId: number): SessionPinRecord[] {
    return getConnection().prepare(`
      SELECT sessions.session_id, sessions.provider, sessions.project_path, sessions.parent_session_id,
             projects.project_id, projects.custom_project_name, sessions.custom_name,
             COALESCE(sessions.updated_at, sessions.created_at) AS last_activity,
             parent.provider AS parent_provider, parent.custom_name AS parent_custom_name,
             COALESCE(parent.updated_at, parent.created_at) AS parent_last_activity
      FROM session_pins
      JOIN sessions ON sessions.session_id = session_pins.session_id
      LEFT JOIN projects ON projects.project_path = sessions.project_path
      LEFT JOIN sessions AS parent ON parent.session_id = sessions.parent_session_id
        AND parent.isArchived = 0 AND parent.project_path = sessions.project_path
      WHERE session_pins.user_id = ? AND sessions.isArchived = 0
        AND COALESCE(projects.isArchived, 0) = 0
      ORDER BY datetime(COALESCE(sessions.updated_at, sessions.created_at)) DESC, session_pins.pin_id DESC
    `).all(userId) as SessionPinRecord[];
  },

  /** Pinning an already pinned session changes nothing. */
  setPinned(userId: number, sessionId: string, isPinned: boolean): void {
    const db = getConnection();
    if (isPinned) {
      db.prepare(`
        INSERT INTO session_pins (user_id, session_id) VALUES (?, ?)
        ON CONFLICT(user_id, session_id) DO NOTHING
      `).run(userId, sessionId);
    } else {
      db.prepare('DELETE FROM session_pins WHERE user_id = ? AND session_id = ?')
        .run(userId, sessionId);
    }
  },
};
