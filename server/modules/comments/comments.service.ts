import { commentsDb } from '@/modules/database/index.js';
import { WS_OPEN_STATE, connectedClients } from '@/modules/websocket/index.js';
import type { CommentAnchor, CommentAuthor, CommentThread, CommentThreadStatus } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

const MAX_QUOTE_LENGTH_FOR_CLAUDE = 300;

/** Tells every open socket that a document's threads changed; a client showing it reads them again. */
function announceCommentsChanged(targetKind: string, targetKey: string): void {
  const frame = JSON.stringify({ kind: 'comments_changed', targetKind, targetKey, timestamp: new Date().toISOString() });
  connectedClients.forEach((client) => {
    if (client.readyState !== WS_OPEN_STATE) return;
    try {
      client.send(frame);
    } catch (error) {
      console.error('[Comments] Failed to announce a change', { targetKind, targetKey, error: error instanceof Error ? error.message : String(error) });
    }
  });
}

function requireThread(threadId: number): CommentThread {
  const thread = commentsDb.getThread(threadId);
  if (!thread) {
    throw new AppError(`Comment thread ${threadId} does not exist`, { code: 'COMMENT_THREAD_NOT_FOUND', statusCode: 404 });
  }
  return thread;
}

function quoteForClaude(anchor: CommentAnchor): string {
  const exact = anchor.exact.replace(/\s+/g, ' ').trim();
  return exact.length > MAX_QUOTE_LENGTH_FOR_CLAUDE ? `${exact.slice(0, MAX_QUOTE_LENGTH_FOR_CLAUDE)}…` : exact;
}

function formatThread(thread: CommentThread): string {
  const lines = [`[thread ${thread.id}] on "${quoteForClaude(thread.anchor)}"`];
  for (const message of thread.messages) {
    lines.push(`  ${message.author}: ${message.body.replace(/\n/g, '\n    ')}`);
  }
  return lines.join('\n');
}

/** Whether the user wrote last in an open thread, so it waits for Claude. */
export function isAwaitingClaude(thread: CommentThread): boolean {
  return thread.status === 'open' && thread.messages.at(-1)?.author === 'user';
}

export const commentsService = {
  listThreads(targetKind: string, targetKey: string): CommentThread[] {
    return commentsDb.listThreads(targetKind, targetKey);
  },

  createThread(targetKind: string, targetKey: string, anchor: CommentAnchor, body: string): CommentThread {
    const threadId = commentsDb.createThread(targetKind, targetKey, anchor, 'user', body);
    announceCommentsChanged(targetKind, targetKey);
    return requireThread(threadId);
  },

  addMessage(threadId: number, author: CommentAuthor, body: string): CommentThread {
    const thread = requireThread(threadId);
    commentsDb.addMessage(threadId, author, body);
    // A new comment from the user reopens a thread they had resolved.
    if (author === 'user' && thread.status === 'resolved') commentsDb.setStatus(threadId, 'open');
    announceCommentsChanged(thread.targetKind, thread.targetKey);
    return requireThread(threadId);
  },

  setStatus(threadId: number, status: CommentThreadStatus): CommentThread {
    const thread = requireThread(threadId);
    commentsDb.setStatus(threadId, status);
    announceCommentsChanged(thread.targetKind, thread.targetKey);
    return requireThread(threadId);
  },

  deleteThread(threadId: number): void {
    const thread = requireThread(threadId);
    commentsDb.deleteThread(threadId);
    announceCommentsChanged(thread.targetKind, thread.targetKey);
  },

  /**
   * The open threads of a document as plain text for Claude, or '' when there
   * are none. With `awaitingOnly`, only threads where the user wrote last.
   */
  formatForClaude(targetKind: string, targetKey: string, options: { awaitingOnly: boolean }): string {
    const threads = commentsDb.listThreads(targetKind, targetKey)
      .filter((thread) => (options.awaitingOnly ? isAwaitingClaude(thread) : thread.status === 'open'));
    if (threads.length === 0) return '';
    return [
      `Comments on the ${targetKind} (reply to each with mcp__cloudcli-chat__reply_to_comment):`,
      ...threads.map(formatThread),
    ].join('\n');
  },
};
