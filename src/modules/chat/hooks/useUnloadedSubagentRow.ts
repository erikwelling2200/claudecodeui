import { useEffect, useMemo, useState } from 'react';

import type { ChatMessage, SubagentActivity } from '@/shared/types';
import { api, readApiJson } from '@/shared/api';

/** What the subagent route answers with. */
type SubagentTranscriptPayload = {
  id: string;
  type?: string;
  description?: string;
  model?: string;
  prompt?: string;
  startedAt?: string;
  activity: SubagentActivity[];
  activityCount: number;
};

const POLL_MS = 3_000;

/**
 * The launch row of an agent whose real one is on a page the chat has not
 * loaded, built from the agent's own transcript. Reading that file instead of
 * loading the chat's history leaves the chat's window and scroll position alone.
 * Re-read while the agent runs, since its steps do not reach the chat's rows.
 *
 * `agentId` null means there is nothing to read. `row` is null until the first
 * read lands; `error` says why there is none.
 */
export function useUnloadedSubagentRow(sessionId: string | null, agentId: string | null, isRunning: boolean): { row: ChatMessage | null; error: string | null } {
  // The last read and the agent it was for, so another agent never shows it. A failed re-read keeps the steps already shown.
  const [loaded, setLoaded] = useState<{ key: string; transcript?: SubagentTranscriptPayload; error?: string } | null>(null);
  const key = sessionId && agentId ? `${sessionId}/${agentId}` : null;

  useEffect(() => {
    if (!sessionId || !agentId || !key) return;
    let cancelled = false;
    let nextRead: ReturnType<typeof setTimeout> | undefined;

    const read = async () => {
      try {
        const { data } = await readApiJson<{ data: SubagentTranscriptPayload }>(await api.subagentTranscript(sessionId, agentId));
        if (cancelled) return;
        setLoaded({ key, transcript: data });
      } catch (error) {
        if (cancelled) return;
        setLoaded((previous) => (previous?.key === key && previous.transcript
          ? previous
          : { key, error: error instanceof Error ? error.message : String(error) }));
      }
      if (isRunning) nextRead = setTimeout(read, POLL_MS);
    };
    void read();

    return () => {
      cancelled = true;
      clearTimeout(nextRead);
    };
  }, [sessionId, agentId, key, isRunning]);

  const current = loaded?.key === key ? loaded : null;
  const transcript = current?.transcript;
  const row = useMemo<ChatMessage | null>(() => transcript ? {
    type: 'assistant',
    content: '',
    timestamp: transcript.startedAt ?? '',
    isToolUse: true,
    isSubagentContainer: true,
    toolName: 'Agent',
    toolInput: JSON.stringify({ subagent_type: transcript.type, description: transcript.description, prompt: transcript.prompt }),
    // The shape of a background launch's acknowledgement, which is where a loaded row names its agent.
    toolResult: { content: '', isError: false, toolUseResult: { isAsync: true, agentId: transcript.id } },
    subagent: {
      id: transcript.id,
      type: transcript.type,
      description: transcript.description,
      model: transcript.model,
      activityCount: transcript.activityCount,
      // Only stands when neither the session's tasks nor its rows have a word on the agent, so nothing runs it any more.
      status: 'completed',
    },
    subagentActivity: transcript.activity,
  } : null, [transcript]);

  return { row, error: current?.error ?? null };
}
