import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import { useSubagentTranscriptRow } from '@/modules/chat/hooks/useSubagentTranscriptRow';
import { buildSubagentTranscript, readLatestSubagentStatus, readTranscriptAgentId, withTranscriptSteps } from '@/modules/chat/utils/subagentTranscript';
import type { ChatMessage } from '@/shared/types';
import { api } from '@/shared/api';

const answer = (steps: string[]) => new Response(JSON.stringify({
  success: true,
  data: {
    id: 'agent-7', type: 'general-purpose', description: 'Fix prone', prompt: 'Fix the prone animation.', startedAt: '2026-12-27T09:27:00.000Z',
    activity: steps.map((content) => ({ kind: 'text', content })), activityCount: steps.length,
  },
}), { status: 200, headers: { 'Content-Type': 'application/json' } });

const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('useSubagentTranscriptRow', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('reads a running agent again until it stops, with one last read at the end', async () => {
    const read = vi.spyOn(api, 'subagentTranscript').mockImplementation(async () => answer(Array.from({ length: read.mock.calls.length }, (_, i) => `step ${i + 1}`)));
    const { result, rerender } = renderHook(({ running }) => useSubagentTranscriptRow('session-1', 'agent-7', running), { initialProps: { running: true } });
    expect(result.current).toEqual({ row: null, error: null });

    await flush();
    expect(buildSubagentTranscript(result.current.row!).map((row) => row.content)).toEqual(['Fix the prone animation.', 'step 1']);
    expect(readLatestSubagentStatus(result.current.row!, [], new Set(['agent-7']))).toBe('running');
    await flush(3_000);
    expect(result.current.row?.subagentActivity).toHaveLength(2);

    rerender({ running: false });
    await flush();
    await flush(30_000);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('says why there is nothing to show, and never shows one agent as another', async () => {
    const read = vi.spyOn(api, 'subagentTranscript').mockImplementation(async () => answer(['step']));
    const { result, rerender } = renderHook(({ id }: { id: string | null }) => useSubagentTranscriptRow('session-1', id, false), { initialProps: { id: 'agent-7' as string | null } });
    await flush();
    expect(result.current.row).not.toBeNull();

    read.mockRejectedValue(new Error('gone'));
    rerender({ id: 'agent-8' });
    expect(result.current.row).toBeNull();
    await flush();
    expect(result.current).toEqual({ row: null, error: 'gone' });
    rerender({ id: null });
    expect(result.current).toEqual({ row: null, error: null });
  });

  it('replaces the outdated steps on a loaded background launch, and leaves a foreground agent to its row', async () => {
    vi.spyOn(api, 'subagentTranscript').mockImplementation(async () => answer(['step 1', 'step 2']));
    const loaded: ChatMessage = {
      type: 'assistant', timestamp: '2026-12-27T09:27:00.000Z', isToolUse: true, isSubagentContainer: true, toolId: 'call-1',
      toolResult: { content: '', isError: false, toolUseResult: { isAsync: true, agentId: 'agent-7' } },
      subagent: { id: 'agent-7', status: 'completed', activityCount: 1 },
      subagentActivity: [{ kind: 'tool', toolId: 'bash-1', toolName: 'Bash', toolInput: { command: 'sleep 420' } }],
    };
    expect(readTranscriptAgentId(loaded, { toolId: 'call-1' })).toBe('agent-7');
    expect(readTranscriptAgentId({ ...loaded, toolResult: { content: 'done', isError: false } }, { toolId: 'call-1' })).toBeNull();

    const { result } = renderHook(() => useSubagentTranscriptRow('session-1', 'agent-7', false));
    expect(withTranscriptSteps(loaded, result.current.row)).toBe(loaded);
    await flush();
    const row = withTranscriptSteps(loaded, result.current.row);
    expect(row.subagentActivity?.map((step) => step.content)).toEqual(['step 1', 'step 2']);
    expect(row.subagent).toMatchObject({ status: 'completed', activityCount: 2 });
    expect(row.toolId).toBe('call-1');
  });
});
