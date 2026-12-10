import { getConnection } from '@/modules/database/connection.js';
import type { CommentAnchor, CommentAuthor, CommentThread, CommentThreadStatus } from '@/shared/types.js';

type ThreadRow = {
  id: number;
  target_kind: string;
  target_key: string;
  anchor_json: string;
  status: CommentThreadStatus;
  created_at: string;
  updated_at: string;
};

type MessageRow = {
  id: number;
  thread_id: number;
  author: CommentAuthor;
  body: string;
  created_at: string;
};

function toThread(row: ThreadRow, messages: MessageRow[]): CommentThread {
  return {
    id: row.id,
    targetKind: row.target_kind,
    targetKey: row.target_key,
    anchor: JSON.parse(row.anchor_json) as CommentAnchor,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messages: messages.map((message) => ({ id: message.id, author: message.author, body: message.body, createdAt: message.created_at })),
  };
}

export const commentsDb = {
  /** Every thread on one document with its messages, oldest first. */
  listThreads(targetKind: string, targetKey: string): CommentThread[] {
    const db = getConnection();
    const threads = db
      .prepare('SELECT * FROM comment_threads WHERE target_kind = ? AND target_key = ? ORDER BY id')
      .all(targetKind, targetKey) as ThreadRow[];
    if (threads.length === 0) return [];

    const messages = db
      .prepare(
        `SELECT comment_messages.* FROM comment_messages
         INNER JOIN comment_threads ON comment_threads.id = comment_messages.thread_id
         WHERE comment_threads.target_kind = ? AND comment_threads.target_key = ?
         ORDER BY comment_messages.id`
      )
      .all(targetKind, targetKey) as MessageRow[];
    return threads.map((thread) => toThread(thread, messages.filter((message) => message.thread_id === thread.id)));
  },

  getThread(threadId: number): CommentThread | null {
    const db = getConnection();
    const thread = db.prepare('SELECT * FROM comment_threads WHERE id = ?').get(threadId) as ThreadRow | undefined;
    if (!thread) return null;
    const messages = db.prepare('SELECT * FROM comment_messages WHERE thread_id = ? ORDER BY id').all(threadId) as MessageRow[];
    return toThread(thread, messages);
  },

  /** Creates a thread together with its first message. */
  createThread(targetKind: string, targetKey: string, anchor: CommentAnchor, author: CommentAuthor, body: string): number {
    const db = getConnection();
    return db.transaction(() => {
      const result = db
        .prepare('INSERT INTO comment_threads (target_kind, target_key, anchor_json) VALUES (?, ?, ?)')
        .run(targetKind, targetKey, JSON.stringify(anchor));
      const threadId = Number(result.lastInsertRowid);
      db.prepare('INSERT INTO comment_messages (thread_id, author, body) VALUES (?, ?, ?)').run(threadId, author, body);
      return threadId;
    })();
  },

  addMessage(threadId: number, author: CommentAuthor, body: string): void {
    const db = getConnection();
    db.transaction(() => {
      db.prepare('INSERT INTO comment_messages (thread_id, author, body) VALUES (?, ?, ?)').run(threadId, author, body);
      db.prepare('UPDATE comment_threads SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(threadId);
    })();
  },

  setStatus(threadId: number, status: CommentThreadStatus): void {
    getConnection()
      .prepare('UPDATE comment_threads SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(status, threadId);
  },

  deleteThread(threadId: number): void {
    getConnection().prepare('DELETE FROM comment_threads WHERE id = ?').run(threadId);
  },
};
