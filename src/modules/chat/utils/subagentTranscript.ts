import type { BackgroundTaskStatus, ChatMessage } from '@/shared/types';
import { readBackgroundTaskId, readBackgroundTaskStatus, resolveBackgroundTaskStatus } from '@/modules/chat/utils/backgroundTasks';
import { parseToolPayload } from '@/modules/chat/utils/messageTransforms';

/** The row of a tool call that spawned an agent. */
type SubagentRow = Pick<ChatMessage, 'toolInput' | 'toolResult' | 'subagent' | 'taskStatus' | 'subagentActivity' | 'timestamp'>;

/** The fields of the spawning call's input an agent card shows. */
export function readSubagentInput(toolInput: unknown): { subagentType: string; description: string; prompt: string } {
  const parsed = parseToolPayload(toolInput);
  const input = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  return {
    subagentType: String(input.subagent_type ?? ''),
    description: String(input.description ?? ''),
    prompt: String(input.prompt ?? ''),
  };
}

/**
 * Unwraps the block-array shape agent results sometimes arrive in
 * (`[{ type: 'text', text }]`) so the answer renders as markdown rather than
 * as JSON.
 */
export function readResultText(content: unknown): string {
  if (Array.isArray(content)) {
    return content
      .filter((part) => typeof part === 'object' && part !== null && (part as { type?: string }).type === 'text')
      .map((part) => String((part as { text?: string }).text ?? ''))
      .join('\n\n');
  }

  const text = typeof content === 'string' ? content : content == null ? '' : JSON.stringify(content);
  const trimmed = text.trim();
  if (trimmed.startsWith('[')) {
    try {
      return readResultText(JSON.parse(trimmed));
    } catch {
      return text;
    }
  }
  return text;
}

/**
 * True when the call's result is a background agent's launch acknowledgement.
 * The real answer of such an agent arrives later as a task notification, so
 * the result says nothing about whether the agent finished.
 */
export function isAsyncAgentLaunch(row: Pick<ChatMessage, 'toolResult'>): boolean {
  return Boolean((row.toolResult?.toolUseResult as { isAsync?: boolean } | undefined)?.isAsync);
}

/**
 * A spawned agent's status: what the server or the live stream reported, else
 * `completed` once a foreground agent's result is in, else `running`.
 */
export function readSubagentStatus(row: Pick<ChatMessage, 'toolResult' | 'subagent' | 'taskStatus'>): BackgroundTaskStatus {
  return resolveBackgroundTaskStatus(row.subagent?.status, row.taskStatus?.status)
    ?? (row.toolResult && !isAsyncAgentLaunch(row) ? 'completed' : 'running');
}

/**
 * Names an agent to show: by the call that launched it, or by the agent's own
 * id, which every SendMessage that resumed it carries too.
 */
export type SubagentTarget = { toolId?: string; taskId?: string };

/** The row of the call that launched the agent a target names, or null while no loaded row is it. */
export function findSubagentRow(messages: ChatMessage[], target: SubagentTarget): ChatMessage | null {
  const agentRows = messages.filter((message) => message.isSubagentContainer && message.toolId);
  return agentRows.find((message) => target.toolId && message.toolId === target.toolId)
    ?? agentRows.find((message) => target.taskId && readBackgroundTaskId(message) === target.taskId)
    ?? null;
}

/**
 * The id of the agent whose own transcript the viewer reads: a background agent, or one whose launch row is not loaded.
 * A foreground agent's steps are complete once its call returns, so its row is enough and this is null.
 */
export function readTranscriptAgentId(loadedRow: ChatMessage | null, target: SubagentTarget | null): string | null {
  if (!loadedRow) {
    return target?.taskId ?? null;
  }
  return isAsyncAgentLaunch(loadedRow) ? readBackgroundTaskId(loadedRow) ?? null : null;
}

/**
 * A loaded launch row with the steps from the agent's own transcript. The chat
 * refreshes only its newest page, so the steps on an older row stay as they were
 * when that page was read, and a resumed agent's steps never reach it.
 */
export function withTranscriptSteps(loadedRow: ChatMessage, transcriptRow: ChatMessage | null): ChatMessage {
  if (!transcriptRow?.subagent) {
    return loadedRow;
  }
  return {
    ...loadedRow,
    subagentActivity: transcriptRow.subagentActivity,
    subagent: { ...transcriptRow.subagent, ...loadedRow.subagent, activityCount: transcriptRow.subagent.activityCount },
  };
}

/**
 * The status of the agent's latest run. A resumed agent runs on the newest
 * SendMessage call addressed to it, so its launch row only knows how the first
 * run ended. A task the session reports as running settles it.
 */
export function readLatestSubagentStatus(agentRow: ChatMessage, messages: ChatMessage[], runningTaskIds: ReadonlySet<string>): BackgroundTaskStatus {
  const taskId = readBackgroundTaskId(agentRow);
  return (taskId && readAgentTaskStatus(taskId, messages, runningTaskIds, agentRow)) || readSubagentStatus(agentRow);
}

/** What the session's tasks, else its newest row addressed to the agent, say about an agent; undefined when neither does. */
export function readAgentTaskStatus(
  taskId: string,
  messages: ChatMessage[],
  runningTaskIds: ReadonlySet<string>,
  agentRow?: ChatMessage,
): BackgroundTaskStatus | undefined {
  if (runningTaskIds.has(taskId)) {
    return 'running';
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === agentRow) {
      break;
    }
    const status = message.isToolUse && readBackgroundTaskId(message) === taskId ? readBackgroundTaskStatus(message) : undefined;
    if (status) {
      return status;
    }
  }
  return undefined;
}

/**
 * The agent's run as chat transcript rows: the task it was given as the user
 * turn, its narration, reasoning and tool calls as assistant rows, and a
 * foreground agent's answer as the closing reply.
 */
export function buildSubagentTranscript(row: SubagentRow): ChatMessage[] {
  const { prompt } = readSubagentInput(row.toolInput);
  const rows: ChatMessage[] = [];
  if (prompt) {
    rows.push({ type: 'user', content: prompt, timestamp: row.timestamp });
  }

  for (const entry of row.subagentActivity ?? []) {
    const timestamp = entry.timestamp ?? row.timestamp;
    if (entry.kind === 'tool') {
      rows.push({
        type: 'assistant',
        content: '',
        timestamp,
        isToolUse: true,
        toolName: entry.toolName || 'UnknownTool',
        toolInput: typeof entry.toolInput === 'string' ? entry.toolInput : JSON.stringify(entry.toolInput ?? '', null, 2),
        toolId: entry.toolId,
        toolResult: entry.toolResult ?? null,
      });
    } else if (entry.content?.trim()) {
      rows.push({ type: 'assistant', content: entry.content, timestamp, isThinking: entry.kind === 'thinking' });
    }
  }

  const resultText = row.toolResult && !isAsyncAgentLaunch(row) ? readResultText(row.toolResult.content).trim() : '';
  if (resultText) {
    rows.push({ type: 'assistant', content: resultText, timestamp: row.toolResult?.timestamp ?? row.timestamp });
  }
  return rows;
}
