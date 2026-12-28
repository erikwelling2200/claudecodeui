import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';

import '@/modules/i18n';
import { SubagentPanel } from '@/modules/chat/tools/SubagentPanel';
import { BackgroundTasksStrip } from '@/modules/chat/transcript/BackgroundTasksStrip';
import SubagentTranscriptModal from '@/modules/chat/modals/SubagentTranscriptModal';
import { SubagentViewerContext } from '@/modules/chat/context/SubagentViewerContext';
import { buildSubagentTranscript, findSubagentRow, readLatestSubagentStatus } from '@/modules/chat/utils/subagentTranscript';
import { createCachedDiffCalculator } from '@/modules/chat/utils/messageTransforms';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatMessage, Project } from '@/shared/types';

const createDiff = createCachedDiffCalculator();

const agentRow = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({
  type: 'assistant',
  content: '',
  timestamp: '2026-12-21T10:00:00.000Z',
  isToolUse: true,
  isSubagentContainer: true,
  toolName: 'Agent',
  toolId: 'toolu_agent_1',
  toolInput: JSON.stringify({ subagent_type: 'Explore', description: 'Survey the repo', prompt: 'Find the router' }),
  subagent: { id: 'a1', type: 'Explore', description: 'Survey the repo', status: 'running' },
  subagentActivity: [
    { kind: 'text', content: 'Looking for the router now.', timestamp: '2026-12-21T10:00:01.000Z' },
    { kind: 'tool', toolId: 'toolu_grep', toolName: 'Grep', toolInput: { pattern: 'Router' }, timestamp: '2026-12-21T10:00:02.000Z' },
  ],
  ...overrides,
});

describe('the subagent transcript', () => {
  it('turns the agent run into chat rows: the task as the user turn, then narration and tool calls', () => {
    const rows = buildSubagentTranscript(agentRow());
    expect(rows.map((row) => [row.type, row.isToolUse ? row.toolName : row.content])).toEqual([
      ['user', 'Find the router'],
      ['assistant', 'Looking for the router now.'],
      ['assistant', 'Grep'],
    ]);
  });

  it('closes with a foreground agent answer, but not with a background agent launch acknowledgement', () => {
    const answered = buildSubagentTranscript(agentRow({ toolResult: { content: [{ type: 'text', text: 'It is in src/router.ts' }] } }));
    expect(answered.at(-1)?.content).toBe('It is in src/router.ts');

    const launched = buildSubagentTranscript(agentRow({ toolResult: { content: 'Async agent launched', toolUseResult: { isAsync: true } } }));
    expect(launched.at(-1)?.toolName).toBe('Grep');
  });

  it('opens from the agent card in the transcript', () => {
    const open = vi.fn();
    const row = agentRow();
    render(
      <SubagentViewerContext.Provider value={open}>
        <SubagentPanel toolId={row.toolId} toolInput={row.toolInput} subagent={row.subagent} activity={row.subagentActivity} createDiff={createDiff} />
      </SubagentViewerContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Survey the repo/ }));
    expect(open).toHaveBeenCalledWith({ toolId: 'toolu_agent_1' });
  });

  it('opens from the agent entry in the background-task list', () => {
    const open = vi.fn();
    const onReveal = vi.fn();
    render(
      <SubagentViewerContext.Provider value={open}>
        <BackgroundTasksStrip layout="panel" sessionId={null} sendMessage={() => {}} onReveal={onReveal} onLoadAll={() => {}} messages={[agentRow()]} />
      </SubagentViewerContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Survey the repo/ }));
    expect(open).toHaveBeenCalledWith({ toolId: 'toolu_agent_1' });
    expect(onReveal).not.toHaveBeenCalled();
  });

  it('opens the agent, not the SendMessage row, for an agent a SendMessage resumed', () => {
    const open = vi.fn();
    const onReveal = vi.fn();
    const agent = agentRow({
      subagent: { id: 'a1', type: 'Explore', description: 'Survey the repo', status: 'completed' },
      toolResult: { content: 'Async agent launched', toolUseResult: { isAsync: true, agentId: 'agent-7' } },
    });
    const resume: ChatMessage = {
      type: 'assistant',
      content: '',
      timestamp: '2026-12-21T10:05:00.000Z',
      isToolUse: true,
      toolName: 'SendMessage',
      toolId: 'toolu_send_1',
      taskStatus: { status: 'running', taskId: 'agent-7', description: 'Running git status' },
    };
    render(
      <SubagentViewerContext.Provider value={open}>
        <BackgroundTasksStrip layout="panel" sessionId={null} sendMessage={() => {}} onReveal={onReveal} onLoadAll={() => {}} messages={[agent, resume]} />
      </SubagentViewerContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Running git status/ }));
    const target = open.mock.calls[0]?.[0];
    expect(findSubagentRow([agent, resume], target)).toBe(agent);
    expect(onReveal).not.toHaveBeenCalled();
  });

  it('opens a resumed agent whose launch row is not loaded, without touching the chat', () => {
    const open = vi.fn();
    const onReveal = vi.fn();
    const onLoadAll = vi.fn();
    const resume: ChatMessage = {
      type: 'assistant', content: '', timestamp: '2026-12-21T10:05:00.000Z', isToolUse: true,
      toolName: 'SendMessage', toolId: 'toolu_send_1',
      taskStatus: { status: 'running', taskId: 'agent-7', taskType: 'local_agent', description: 'Running git status' },
    };
    render(
      <SubagentViewerContext.Provider value={open}>
        <BackgroundTasksStrip
          layout="panel"
          sessionId={null}
          sendMessage={() => {}}
          onReveal={onReveal}
          onLoadAll={onLoadAll}
          messages={[resume]}
          tasks={[{ taskId: 'agent-8', toolUseId: 'toolu_unloaded', taskType: 'local_agent', description: 'Audit the docs', startedAt: 1 }]}
        />
      </SubagentViewerContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Running git status/ }));
    fireEvent.click(screen.getByRole('button', { name: /Audit the docs/ }));
    expect(open.mock.calls).toEqual([
      [{ toolId: 'toolu_send_1', taskId: 'agent-7' }],
      [{ toolId: 'toolu_unloaded', taskId: 'agent-8' }],
    ]);
    expect(onReveal).not.toHaveBeenCalled();
    expect(onLoadAll).not.toHaveBeenCalled();
  });

  it('finds the agent by its own id when the entry names the SendMessage call that resumed it', () => {
    const agent = agentRow({ toolResult: { content: 'Async agent launched', toolUseResult: { isAsync: true, agentId: 'agent-7' } } });
    expect(findSubagentRow([agent], { toolId: 'toolu_send_9', taskId: 'agent-7' })).toBe(agent);
    expect(findSubagentRow([agent], { toolId: 'toolu_send_9' })).toBeNull();
  });

  it('reports the latest run of a resumed agent, not how its first run ended', () => {
    const agent = agentRow({
      subagent: { id: 'a1', type: 'general-purpose', status: 'failed' },
      toolResult: { content: 'Async agent launched', toolUseResult: { isAsync: true, agentId: 'agent-7' } },
    });
    const resume: ChatMessage = {
      type: 'assistant', content: '', timestamp: '2026-12-21T11:45:00.000Z', isToolUse: true,
      toolName: 'SendMessage', toolId: 'toolu_send_1', taskStatus: { status: 'completed', taskId: 'agent-7' },
    };
    expect(readLatestSubagentStatus(agent, [agent], new Set())).toBe('failed');
    expect(readLatestSubagentStatus(agent, [agent, resume], new Set())).toBe('completed');
    expect(readLatestSubagentStatus(agent, [agent, resume], new Set(['agent-7']))).toBe('running');
  });

  it('draws the run in the modal with the chat row components', () => {
    render(
      <UiPreferencesProvider>
      <SubagentTranscriptModal
        view={{ row: agentRow(), status: 'running' }}
        onClose={() => {}}
        createDiff={createDiff}
        showThinking
        selectedProject={{ name: 'p', fullPath: 'C:/p' } as unknown as Project}
        provider="claude"
      />
      </UiPreferencesProvider>,
    );
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Find the router');
    expect(dialog.textContent).toContain('Looking for the router now.');
    expect(dialog.querySelectorAll('.chat-message').length).toBeGreaterThanOrEqual(3);
  });
});
