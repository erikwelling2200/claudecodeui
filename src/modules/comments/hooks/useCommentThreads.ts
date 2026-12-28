import { useCallback, useEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { CommentAnchor, CommentThread, CommentThreadStatus } from '@/shared/types';

export type CommentThreadsApi = {
  threads: CommentThread[];
  createThread: (anchor: CommentAnchor, body: string) => Promise<CommentThread>;
  reply: (threadId: number, body: string) => Promise<void>;
  setStatus: (threadId: number, status: CommentThreadStatus) => Promise<void>;
  removeThread: (threadId: number) => Promise<void>;
};

/**
 * The comment threads on one document. Read on mount and again whenever the
 * server announces a change to that document (`comments_changed`), which is
 * also how a reply Claude writes through its MCP tool shows up.
 */
export function useCommentThreads(targetKind: string, targetKey: string | null): CommentThreadsApi {
  const { subscribe } = useWebSocket();
  const [threads, setThreads] = useState<CommentThread[]>([]);
  const latestRequestRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!targetKey) {
      setThreads([]);
      return;
    }
    const request = ++latestRequestRef.current;
    try {
      const payload = await readApiJson<{ data: { threads: CommentThread[] } }>(await api.comments.list(targetKind, targetKey));
      if (request === latestRequestRef.current) setThreads(payload.data.threads);
    } catch (error) {
      console.error('Failed to load comment threads:', error);
    }
  }, [targetKind, targetKey]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => subscribe((event) => {
    if (event.kind === 'websocket_reconnected'
      || (event.kind === 'comments_changed' && event.targetKind === targetKind && event.targetKey === targetKey)) {
      void refresh();
    }
  }), [refresh, subscribe, targetKind, targetKey]);

  // Every write refreshes on its own too, so the author's change shows even if the announcement is lost.
  const createThread = useCallback(async (anchor: CommentAnchor, body: string) => {
    if (!targetKey) throw new Error('Cannot comment on a document without a key');
    const payload = await readApiJson<{ data: { thread: CommentThread } }>(await api.comments.createThread(targetKind, targetKey, anchor, body));
    await refresh();
    return payload.data.thread;
  }, [refresh, targetKind, targetKey]);

  const reply = useCallback(async (threadId: number, body: string) => {
    await readApiJson(await api.comments.reply(threadId, body));
    await refresh();
  }, [refresh]);

  const setStatus = useCallback(async (threadId: number, status: CommentThreadStatus) => {
    await readApiJson(await api.comments.setStatus(threadId, status));
    await refresh();
  }, [refresh]);

  const removeThread = useCallback(async (threadId: number) => {
    await readApiJson(await api.comments.remove(threadId));
    await refresh();
  }, [refresh]);

  return { threads, createThread, reply, setStatus, removeThread };
}

/** Whether the user wrote last in an open thread, so it waits for Claude. */
export function isAwaitingClaude(thread: CommentThread): boolean {
  return thread.status === 'open' && thread.messages.at(-1)?.author === 'user';
}
