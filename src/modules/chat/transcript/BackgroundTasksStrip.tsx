import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { X } from 'lucide-react';

import type { BackgroundTaskSummary, ChatMessage } from '@/shared/types';
import {
  describeWorkflowAgent,
  findCurrentWorkflowAgent,
  listRunningBackgroundLaunches,
  ownBackgroundTasks,
  readBackgroundTaskId,
  readBackgroundTaskStatus,
} from '@/modules/chat/utils/backgroundTasks';
import { parseToolPayload } from '@/modules/chat/utils/messageTransforms';
import { parseWorkflowMeta } from '@/modules/chat/utils/workflowScriptMeta';
import { useOpenSubagent } from '@/modules/chat/context/SubagentViewerContext';
import { cn } from '@/shared/utils';

type BackgroundTasksStripProps = {
  /** `strip`: a wrapping row of chips above the transcript. `panel`: a titled list in the side panel beside the chat. */
  layout: 'strip' | 'panel';
  /** Every loaded row of the session, not the visible window: a task launched pages ago is still running. */
  messages: ChatMessage[];
  /**
   * The session's running tasks as the activity map has them — from the
   * running-sessions poll after a reload, or the rows themselves once the
   * turn ended. A task whose launch row is on a page not loaded yet has no
   * row to draw from and is listed from here, so it can still be stopped.
   */
  tasks?: BackgroundTaskSummary[];
  /** The session the tasks belong to, which `chat.stop-task` names; null before one exists. */
  sessionId: string | null;
  /** The chat websocket's send, for stopping a task. */
  sendMessage: (message: unknown) => void;
  /**
   * Brings a row into view. Owned by the pane's session state because the
   * row may sit outside the visible window or in an unmounted lazy row, so
   * it takes more than an element lookup to reach it.
   */
  onReveal: (message: ChatMessage) => void;
  /** Loads the rest of the transcript, for a task whose launch row is not loaded yet. */
  onLoadAll: () => void;
};

/** The one-line description the launch was given, as the card reads it. */
function readLaunchDescription(message: ChatMessage): string {
  if (message.workflow?.description) {
    return message.workflow.description;
  }
  const input = parseToolPayload(message.toolInput);
  const { description, script } = input && typeof input === 'object'
    ? (input as { description?: unknown; script?: unknown })
    : { description: undefined, script: undefined };
  if (typeof description === 'string' && description) {
    return description;
  }
  // The CLI sets a workflow's description in the script's `meta` header, not
  // in the tool input, and reports it back as the run's first summary.
  return typeof script === 'string' ? parseWorkflowMeta(script).description ?? '' : '';
}

/** What one running task's chip says: its kind, its name, and how far it has got. */
function describeTask(message: ChatMessage, t: TFunction) {
  const live = message.taskStatus;
  const name = message.toolName === 'Workflow'
    ? message.workflow?.name || live?.workflowName || ''
    : message.subagent?.description || live?.description || '';
  const kind = message.toolName === 'Workflow'
    ? t('workflow.title', 'Workflow')
    : message.toolName === 'Bash'
      ? t('workflow.backgroundCommand', 'Command')
      : message.toolName === 'Monitor'
        ? t('workflow.backgroundMonitor', 'Monitor')
        : t('workflow.backgroundAgent', 'Agent');

  // A workflow reports on each agent it spawned — "2/6 agents · audit:sidebar"
  // says how many have finished and the one it is on. Short of that, its own
  // summary, unless it merely restates the launch's description (a workflow's
  // progress opens with it) or the chip's name — that says nothing new and it
  // is long. An agent reports only what it has spent. The history-loaded agent
  // counts stand in for a workflow the live stream has not described yet.
  let agentsProgress = '';
  if (live?.agents?.length) {
    const finished = live.agents.filter((agent) => agent.state === 'done' || agent.state === 'failed').length;
    const current = findCurrentWorkflowAgent(live.agents);
    agentsProgress = t('workflow.agentsProgress', { finished, count: live.agents.length, defaultValue_one: '{{finished}}/{{count}} agent', defaultValue_other: '{{finished}}/{{count}} agents' });
    if (current) {
      agentsProgress += ` · ${describeWorkflowAgent(current)}`;
    }
  }
  const description = readLaunchDescription(message);
  const summary = live?.summary && live.summary !== description && live.summary !== name ? live.summary : '';
  const progress = agentsProgress
    || summary
    || (live?.usage ? `${live.usage.toolUses} ${live.usage.toolUses === 1 ? 'tool' : 'tools'}` : '')
    || (message.workflow && message.workflow.agentCounts.total > 0
      ? `${message.workflow.agentCounts.completed + message.workflow.agentCounts.failed}/${message.workflow.agentCounts.total}`
      : '');

  return { kind, name, progress };
}

/**
 * Rendered by chat's ChatMessagesPane, in the side panel beside the chat or,
 * while that is closed, above the transcript: one entry per background task —
 * workflow, agent or command — that is still running, stoppable from its ✕.
 * An agent opens its transcript when clicked; anything else scrolls to its
 * card. Renders nothing while nothing runs, which is most of the time.
 */
export const BackgroundTasksStrip = memo(({ layout, messages, tasks, sessionId, sendMessage, onReveal, onLoadAll }: BackgroundTasksStripProps) => {
  const { t } = useTranslation();
  const openSubagent = useOpenSubagent();
  const isPanel = layout === 'panel';
  const running = listRunningBackgroundLaunches(messages);
  // A loaded row that has a word on its task — settled or not — is the word;
  // a task whose row is not loaded, or is loaded without one (a backgrounded
  // command's launch row from history says nothing until the poll does), is
  // drawn from the map.
  const settledToolIds = new Set(
    messages.filter((message) => readBackgroundTaskStatus(message) !== undefined).map((message) => message.toolId),
  );
  const fromMap = ownBackgroundTasks(tasks ?? []).filter((task) => !settledToolIds.has(task.toolUseId));

  if (running.length === 0 && fromMap.length === 0) {
    return null;
  }

  // An agent's task carries the agent's id, and so does a SendMessage that resumed it: both lead to the agent's own row.
  const agentRows = messages.filter((message) => message.isSubagentContainer && message.toolId);
  const agentRowByTaskId = new Map(agentRows.map((message) => [readBackgroundTaskId(message), message]));
  const agentRowByToolId = new Map(agentRows.map((message) => [message.toolId, message]));
  const findAgentRow = (taskId: string | undefined, toolUseId: string | undefined) =>
    (toolUseId ? agentRowByToolId.get(toolUseId) : undefined) ?? (taskId ? agentRowByTaskId.get(taskId) : undefined);

  const itemClass = isPanel ? 'flex min-w-0 w-full items-center' : 'flex min-w-0 max-w-full items-center';
  const labelClass = cn('flex min-w-0 items-center gap-1.5 rounded px-1.5 py-0.5', isPanel ? 'flex-1' : 'max-w-xs');

  const list = (
    <div
      role="status"
      aria-label={t('workflow.backgroundTasks', 'Background tasks')}
      className={isPanel
        ? 'flex flex-col gap-0.5 text-xs text-muted-foreground'
        : 'flex max-w-full flex-wrap items-center gap-1.5 rounded-md border border-border/60 bg-background/95 px-2 py-1 text-[11px] text-muted-foreground shadow-sm backdrop-blur'}
    >
      {running.map((message) => {
        const { kind, name, progress } = describeTask(message, t);
        const taskId = readBackgroundTaskId(message);
        const agentRow = findAgentRow(taskId, message.toolId);
        const title = [kind, name, progress].filter(Boolean).join(' · ');
        return (
          <span key={message.toolId} className={itemClass}>
            <button
              type="button"
              onClick={() => (agentRow?.toolId && openSubagent ? openSubagent(agentRow.toolId) : onReveal(message))}
              title={title}
              className={cn(labelClass, 'text-left hover:bg-muted hover:text-foreground')}
            >
              <span className="h-1.5 w-1.5 flex-shrink-0 animate-pulse rounded-full bg-purple-500 dark:bg-purple-400" />
              <span className="flex-shrink-0 font-medium text-foreground">{kind}</span>
              {name && <span className="min-w-0 truncate">{name}</span>}
              {progress && <span className="min-w-0 truncate text-muted-foreground/70">· {progress}</span>}
            </button>
            {sessionId && taskId && (
              <button
                type="button"
                onClick={() => sendMessage({ type: 'chat.stop-task', sessionId, taskId })}
                aria-label={t('workflow.stopTask', 'Stop')}
                title={t('workflow.stopTask', 'Stop')}
                className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded text-muted-foreground/60 hover:bg-muted hover:text-destructive"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </span>
        );
      })}
      {fromMap.map((task) => {
        const kind = task.taskType === 'local_workflow'
          ? t('workflow.title', 'Workflow')
          : task.taskType === 'local_bash'
            ? t('workflow.backgroundCommand', 'Command')
            : t('workflow.backgroundAgent', 'Agent');
        const name = task.workflowName ?? task.description;
        const agentRow = findAgentRow(task.taskId, task.toolUseId);
        const label = (
          <>
            <span className="h-1.5 w-1.5 flex-shrink-0 animate-pulse rounded-full bg-purple-500 dark:bg-purple-400" />
            <span className="flex-shrink-0 font-medium text-foreground">{kind}</span>
            {name && <span className="min-w-0 truncate">{name}</span>}
          </>
        );
        return (
          <span key={task.taskId} className={itemClass}>
            {agentRow?.toolId && openSubagent ? (
              <button
                type="button"
                onClick={() => openSubagent(agentRow.toolId!)}
                title={[kind, name].filter(Boolean).join(' · ')}
                className={cn(labelClass, 'text-left hover:bg-muted hover:text-foreground')}
              >
                {label}
              </button>
            ) : task.nested ? (
              // Launched by one of the session's agents: its row is in that
              // agent's transcript, so no page of this one will ever hold it.
              <span
                title={`${[kind, name].filter(Boolean).join(' · ')} · ${t('workflow.taskOfAgent', 'Launched by one of this session\'s agents')}`}
                className={labelClass}
              >
                {label}
              </span>
            ) : (
              <button
                type="button"
                // An agent's modal opens by its launch call's id, so it shows as soon as the loaded history holds that row.
                onClick={() => {
                  if (task.taskType === 'local_agent' && openSubagent) openSubagent(task.toolUseId);
                  onLoadAll();
                }}
                title={`${[kind, name].filter(Boolean).join(' · ')} · ${t('workflow.taskRowNotLoaded', 'Launched earlier in this conversation; click to load it')}`}
                className={cn(labelClass, 'text-left hover:bg-muted hover:text-foreground')}
              >
                {label}
              </button>
            )}
            {sessionId && (
              <button
                type="button"
                onClick={() => sendMessage({ type: 'chat.stop-task', sessionId, taskId: task.taskId })}
                aria-label={t('workflow.stopTask', 'Stop')}
                title={t('workflow.stopTask', 'Stop')}
                className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded text-muted-foreground/60 hover:bg-muted hover:text-destructive"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </span>
        );
      })}
    </div>
  );

  if (!isPanel) {
    return list;
  }
  return (
    <section className="flex flex-col gap-1.5">
      <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {t('workflow.backgroundTasks', 'Background tasks')}
      </h2>
      {list}
    </section>
  );
});
BackgroundTasksStrip.displayName = 'BackgroundTasksStrip';
