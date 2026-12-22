import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { PendingPromptMap, ServerEvent } from '@/shared/types';

/** Stands in for the request id of an event that carries none. */
const sessionPromptKey = (sessionId: string) => `session:${sessionId}`;

/**
 * Which sessions have a prompt waiting for the user.
 *
 * Realtime events are immediate but only reach a tab attached to the session's run, and a chat started by another
 * chat, a schedule or before a page reload has no such tab. The running-sessions poll covers those. Only what changed
 * between two polls is applied, so a slow poll cannot undo an event that arrived after it was sent.
 */
export function useSessionAttention(polledPrompts: PendingPromptMap) {
  const [prompts, setPrompts] = useState<PendingPromptMap>(new Map());
  const polledPromptsRef = useRef<PendingPromptMap>(new Map());

  useEffect(() => {
    const previousPoll = polledPromptsRef.current;
    polledPromptsRef.current = polledPrompts;

    const added = [...polledPrompts].filter(([requestId]) => !previousPoll.has(requestId));
    const removed = [...previousPoll.keys()].filter((requestId) => !polledPrompts.has(requestId));
    if (added.length === 0 && removed.length === 0) {
      return;
    }

    setPrompts((previous) => {
      const next = new Map([...previous, ...added]);
      removed.forEach((requestId) => next.delete(requestId));
      return next;
    });
  }, [polledPrompts]);

  const clearSessionAttention = useCallback((sessionId: string) => {
    setPrompts((previous) => new Map([...previous].filter(([, owner]) => owner !== sessionId)));
  }, []);

  const handleAttentionEvent = useCallback((sessionId: string, event: ServerEvent) => {
    const requestId = typeof event.requestId === 'string' && event.requestId ? event.requestId : null;

    if (event.kind === 'permission_request') {
      setPrompts((previous) => new Map(previous).set(requestId ?? sessionPromptKey(sessionId), sessionId));
    } else if (event.kind === 'permission_resolved' || event.kind === 'permission_cancelled') {
      setPrompts((previous) => new Map([...previous].filter(([id, owner]) => (requestId ? id !== requestId : owner !== sessionId))));
    } else if (event.kind === 'complete') {
      // A background agent's prompt outlives the turn; the poll drops it once it is settled.
      setPrompts((previous) => new Map([...previous].filter(([id, owner]) => owner !== sessionId || polledPromptsRef.current.has(id))));
    }
  }, []);

  const membershipKey = [...new Set(prompts.values())].sort().join('\u0000');
  const attentionSessionIds = useMemo<ReadonlySet<string>>(
    () => new Set(membershipKey ? membershipKey.split('\u0000') : []),
    [membershipKey],
  );

  return { attentionSessionIds, clearSessionAttention, handleAttentionEvent };
}
