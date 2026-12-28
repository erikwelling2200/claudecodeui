import type { TFunction } from 'i18next';

import type { BackgroundTaskStatus, BackgroundTaskSummary, ChatMessage, LiveTurnTerms, QueuedSendOptions, WorkflowAgentProgress } from '@/shared/types';

/**
 * Settles one background task's status from its two sources.
 *
 * The backend's word comes from the history load and settles the task for
 * good once it says anything but `running`: a notification it folded, or a
 * launch whose process is gone. Short of that the live stream is fresher — a
 * `task_notification` lands there before the next history refresh — and the
 * backend's `running` is only what stands when no live event has arrived.
 * Reading the live word first instead let a task the backend knew was
 * orphaned keep spinning on a stale `running` from a run that had ended.
 */
export function resolveBackgroundTaskStatus(
  serverStatus: BackgroundTaskStatus | undefined,
  liveStatus: BackgroundTaskStatus | undefined,
): BackgroundTaskStatus | undefined {
  if (serverStatus && serverStatus !== 'running') {
    return serverStatus;
  }
  return liveStatus ?? serverStatus;
}

/**
 * The status of the background task a transcript row launched, for rows that
 * launched one: a workflow (via `workflow`), an agent (via `subagent`) or any
 * call the live stream reported on (via `taskStatus`). Undefined for a row
 * that launched nothing.
 */
export function readBackgroundTaskStatus(message: ChatMessage): BackgroundTaskStatus | undefined {
  return resolveBackgroundTaskStatus(message.workflow?.status ?? message.subagent?.status, message.taskStatus?.status);
}

/**
 * The id a row's background task can be addressed by: what the live stream
 * named it, else what the launch acknowledgement reported — `taskId` for an
 * agent or workflow, the shell's `backgroundTaskId` for a backgrounded
 * command. Undefined when neither has named it.
 */
export function readBackgroundTaskId(message: ChatMessage): string | undefined {
  if (message.taskStatus?.taskId) {
    return message.taskStatus.taskId;
  }
  // A workflow's acknowledgement names its task; a backgrounded command's
  // names it `backgroundTaskId`; a background agent's carries only `agentId`,
  // which is the same id the SDK's task events use for it.
  const acknowledgement = message.toolResult?.toolUseResult as { taskId?: unknown; backgroundTaskId?: unknown; agentId?: unknown } | undefined;
  const acknowledged = acknowledgement?.taskId ?? acknowledgement?.backgroundTaskId ?? acknowledgement?.agentId;
  return typeof acknowledged === 'string' && acknowledged ? acknowledged : undefined;
}

/** A tool call that launched a background task; its id is what the task's events are keyed by. */
type BackgroundLaunchRow = ChatMessage & { toolId: string };

/** The tool calls in a transcript whose background task is still running, in transcript order. */
export function listRunningBackgroundLaunches(messages: ChatMessage[]): BackgroundLaunchRow[] {
  return messages.filter(
    (message): message is BackgroundLaunchRow =>
      Boolean(message.isToolUse && message.toolId) && readBackgroundTaskStatus(message) === 'running',
  );
}

/** The SDK's task type for what a tool launched, when no live event has said. */
const TASK_TYPE_BY_TOOL: Record<string, string> = { Workflow: 'local_workflow', Bash: 'local_bash' };

/**
 * The background tasks a transcript still has running, in the shape the
 * activity map holds them: what a session shows as background work once its
 * turn ends, until the running-sessions poll reports on it. The rows are the
 * ones the strip lists, minus any whose task nothing has named — those the
 * poll alone can report, and nothing here could stop.
 */
export function collectRunningBackgroundTasks(messages: ChatMessage[]): BackgroundTaskSummary[] {
  const tasks: BackgroundTaskSummary[] = [];
  for (const message of listRunningBackgroundLaunches(messages)) {
    const taskId = readBackgroundTaskId(message);
    if (!taskId) {
      continue;
    }
    const live = message.taskStatus;
    const workflowName = live?.workflowName ?? message.workflow?.name;
    tasks.push({
      taskId,
      toolUseId: message.toolId,
      taskType: live?.taskType ?? TASK_TYPE_BY_TOOL[message.toolName ?? ''] ?? 'local_agent',
      description: live?.description ?? message.subagent?.description ?? '',
      ...(workflowName ? { workflowName } : {}),
      // The call is the launch: the SDK's start event follows it within the
      // same second.
      startedAt: new Date(message.timestamp).getTime(),
    });
  }
  return tasks;
}

/** `1m 5s`, the way the CLI prints a task's elapsed time. */
export function formatTaskDuration(durationMs: number): string {
  const seconds = Math.round(durationMs / 1_000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/**
 * The agent a running workflow is on: the running one it spawned last, by
 * the SDK's start time. Undefined between agents and before the first.
 */
export function findCurrentWorkflowAgent(agents: WorkflowAgentProgress[] | undefined): WorkflowAgentProgress | undefined {
  let current: WorkflowAgentProgress | undefined;
  for (const agent of agents ?? []) {
    if (agent.state === 'running' && (!current || (agent.startedAt ?? 0) >= (current.startedAt ?? 0))) {
      current = agent;
    }
  }
  return current;
}

/**
 * What to call a workflow agent: the label the script gave it, else the head
 * of its prompt, else its id — and for a queued slot with none of those, its
 * place in the run.
 */
export function describeWorkflowAgent(agent: Pick<WorkflowAgentProgress, 'index' | 'label' | 'agentId' | 'promptPreview'>): string {
  if (agent.label) {
    return agent.label;
  }
  const promptHead = agent.promptPreview?.split('\n', 1)[0]?.trim();
  if (promptHead) {
    return promptHead.length > 80 ? `${promptHead.slice(0, 79)}…` : promptHead;
  }
  return agent.agentId ?? `#${agent.index + 1}`;
}

/**
 * The tasks a session runs for itself. A workflow agent's own backgrounded
 * commands are listed too (so they can be stopped), but they are that agent's
 * business; the session's work is the workflow. Only when nothing but nested
 * tasks remain are they what is running.
 */
export function ownBackgroundTasks(allTasks: BackgroundTaskSummary[]): BackgroundTaskSummary[] {
  const own = allTasks.filter((task) => !task.nested);
  return own.length > 0 ? own : allTasks;
}

/** One background task by kind and name: "Workflow audit", "Agent Survey the repo", "Command npm test". */
export function describeBackgroundTask(task: BackgroundTaskSummary, t: TFunction): string {
  switch (task.taskType) {
    case 'local_workflow':
      return t('claudeStatus.backgroundTask.workflow', { name: task.workflowName ?? task.description, defaultValue: 'Workflow {{name}}' });
    case 'local_bash':
      return t('claudeStatus.backgroundTask.command', { description: task.description, defaultValue: 'Command {{description}}' });
    default:
      return t('claudeStatus.backgroundTask.agent', { description: task.description, defaultValue: 'Agent {{description}}' });
  }
}

const readToolList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

/** Why a send cannot go into the process holding a session's background work. */
export type LiveTurnMismatch =
  | { kind: 'edit' }
  | { kind: 'noLiveProcess' }
  | { kind: 'effort'; launched: string | null; requested: string | null }
  | { kind: 'allowedToolsRemoved'; tools: string[] }
  | { kind: 'deniedToolsChanged'; added: string[]; removed: string[] };

/**
 * What stops a send with these options from going into the process holding a
 * session's background work, or null when it goes in and the work keeps running.
 *
 * Mirrors the server's rule for the terms it reports (`liveTurnTermsAccept`):
 * the model and the permission mode can change on a running process; effort
 * cannot, and the tool lists may only allow more and must deny the same.
 */
export function findLiveTurnMismatch(terms: LiveTurnTerms, options: QueuedSendOptions): LiveTurnMismatch | null {
  const toolsSettings = (options.toolsSettings ?? {}) as Record<string, unknown>;
  const effort = typeof options.effort === 'string' && options.effort !== 'default' ? options.effort : null;
  if (terms.effort !== effort) {
    return { kind: 'effort', launched: terms.effort, requested: effort };
  }

  const allowed = new Set(readToolList(toolsSettings.allowedTools));
  const removedAllowed = terms.allowedTools.filter((tool) => !allowed.has(tool));
  if (removedAllowed.length > 0) {
    return { kind: 'allowedToolsRemoved', tools: removedAllowed };
  }

  const denied = new Set(readToolList(toolsSettings.disallowedTools));
  const launchedDenied = new Set(terms.disallowedTools);
  const added = [...denied].filter((tool) => !launchedDenied.has(tool));
  const removed = [...launchedDenied].filter((tool) => !denied.has(tool));
  if (added.length > 0 || removed.length > 0) {
    return { kind: 'deniedToolsChanged', added, removed };
  }

  return null;
}

/** One sentence for the send-over-background-work prompt saying why the send needs a new process. */
export function describeLiveTurnMismatch(mismatch: LiveTurnMismatch, t: TFunction): string {
  switch (mismatch.kind) {
    case 'edit':
      return t('claudeStatus.backgroundTask.prompt.reason.edit', { defaultValue: 'Editing an earlier message needs a new process.' });
    case 'noLiveProcess':
      return t('claudeStatus.backgroundTask.prompt.reason.noLiveProcess', {
        defaultValue: 'The process running this work cannot take a new message right now.',
      });
    case 'effort':
      return t('claudeStatus.backgroundTask.prompt.reason.effort', {
        launched: mismatch.launched ?? 'default',
        requested: mismatch.requested ?? 'default',
        defaultValue: 'The process was started with effort {{launched}}, and this message uses {{requested}}.',
      });
    case 'allowedToolsRemoved':
      return t('claudeStatus.backgroundTask.prompt.reason.allowedToolsRemoved', {
        count: mismatch.tools.length,
        tools: mismatch.tools.slice(0, 3).join(', '),
        defaultValue: 'The process was started allowing {{count}} tools this message does not allow: {{tools}}.',
      });
    case 'deniedToolsChanged':
      return t('claudeStatus.backgroundTask.prompt.reason.deniedToolsChanged', {
        added: mismatch.added.length,
        removed: mismatch.removed.length,
        tools: [...mismatch.added, ...mismatch.removed].slice(0, 3).join(', '),
        defaultValue: 'This message denies other tools than the process was started with ({{added}} more, {{removed}} fewer): {{tools}}.',
      });
  }
}
