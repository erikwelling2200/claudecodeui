import { memo, useMemo } from 'react';
import { Bot, CircleAlert, CircleCheck, CircleDashed, Maximize2 } from 'lucide-react';

import type { BackgroundTaskStatus, DiffLine, LiveTaskStatus, Project, SubagentActivity, SubagentInfo, ToolResult } from '@/shared/types';
import { cn } from '@/shared/utils';
import { SubagentTimeline } from '@/modules/chat/tools/SubagentTimeline';
import { useIsExportingTranscript } from '@/modules/chat/context/TranscriptRenderContext';
import { useOpenSubagent } from '@/modules/chat/context/SubagentViewerContext';
import { MarkdownContent } from '@/modules/chat/tools/ContentRenderers/MarkdownContent';
import { isAsyncAgentLaunch, readResultText, readSubagentInput, readSubagentStatus } from '@/modules/chat/utils/subagentTranscript';

type SubagentPanelProps = {
  /** Id of the call that spawned the agent, which the transcript modal is opened by. */
  toolId?: string;
  /** Raw tool input of the call that spawned the agent, used for the prompt. */
  toolInput: unknown;
  toolResult?: ToolResult | null;
  subagent?: SubagentInfo;
  /** The latest live word on a background agent, from the run's task events. */
  taskStatus?: LiveTaskStatus;
  activity?: SubagentActivity[];
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  selectedProject?: Project | null;
};

const STATUS_STYLES: Record<BackgroundTaskStatus, string> = {
  running: 'text-purple-600 dark:text-purple-300',
  completed: 'text-muted-foreground',
  failed: 'text-red-600 dark:text-red-400',
  stopped: 'text-muted-foreground/70',
};

/** Rendered by SubagentPanel and SubagentTranscriptModal: an agent's status, with its tool count once it is done. */
export function SubagentStatusLabel({ status, toolCount }: { status: BackgroundTaskStatus; toolCount: number }) {
  return (
    <span className={cn('flex flex-shrink-0 items-center gap-1 text-[11px]', STATUS_STYLES[status])}>
      {status === 'running' ? (
        <>
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-purple-500 dark:bg-purple-400" />
          running
        </>
      ) : status === 'failed' ? (
        <>
          <CircleAlert className="h-3 w-3" />
          failed
        </>
      ) : status === 'stopped' ? (
        // Neither a spinner nor a check mark: the agent never reported and
        // the process it ran in is gone, so there is no outcome to draw.
        <span title="The run ended before this agent reported back" className="flex items-center gap-1">
          <CircleDashed className="h-3 w-3" />
          no result
        </span>
      ) : (
        <>
          <CircleCheck className="h-3 w-3" />
          {toolCount > 0 ? `${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}` : 'done'}
        </>
      )}
    </span>
  );
}

/**
 * Rendered by chat's MessageComponent for any tool call that spawned a
 * subagent — Claude's `Agent`/`Task` and Codex's `spawn_agent` both normalize
 * to the same shape, so both render through this one panel.
 *
 * In a live chat the panel is one row that opens the agent's transcript in a
 * modal. An exported document has no one to click it, so there the run is
 * drawn inline beneath the row.
 */
export const SubagentPanel = memo(({
  toolId,
  toolInput,
  toolResult,
  subagent,
  taskStatus,
  activity,
  onFileOpen,
  createDiff,
  selectedProject,
}: SubagentPanelProps) => {
  const isExporting = useIsExportingTranscript();
  const openSubagent = useOpenSubagent();

  const parsedInput = useMemo(() => readSubagentInput(toolInput), [toolInput]);
  const entries = activity ?? [];
  const status = readSubagentStatus({ toolResult, subagent, taskStatus });
  const toolCount = entries.filter((entry) => entry.kind === 'tool').length;
  // Claude names its agent presets (Explore, Plan); Codex has none, so the
  // neutral label carries and the assigned nickname shows alongside it.
  const label = subagent?.type ?? parsedInput.subagentType;
  const nickname = subagent?.name && subagent.name !== subagent.type ? subagent.name : '';
  const description = subagent?.description ?? parsedInput.description;
  const open = !isExporting && openSubagent && toolId ? () => openSubagent({ toolId }) : null;

  const header = (
    <>
      <Bot className="h-3.5 w-3.5 flex-shrink-0 text-purple-500 dark:text-purple-400" />
      <span className="flex-shrink-0 font-medium text-foreground">{label || 'Agent'}</span>
      {description && (
        <>
          <span className="flex-shrink-0 text-[10px] text-muted-foreground/40">/</span>
          <span className="min-w-0 flex-1 truncate">{description}</span>
        </>
      )}
      {nickname && (
        <span className="flex-shrink-0 rounded bg-muted px-1 text-[10px] text-muted-foreground/70">{nickname}</span>
      )}
      <span className="ml-auto flex flex-shrink-0 items-center gap-2">
        <SubagentStatusLabel status={status} toolCount={toolCount} />
        {open && <Maximize2 className="h-3 w-3 opacity-0 transition-opacity group-hover/agent:opacity-100" />}
      </span>
    </>
  );

  return (
    <div className="my-1 border-l-2 border-l-purple-500 py-0.5 pl-3 dark:border-l-purple-400">
      {open ? (
        <button
          type="button"
          onClick={open}
          className="group/agent flex w-full select-none items-center gap-1.5 py-0.5 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          {header}
        </button>
      ) : (
        <div className="flex w-full items-center gap-1.5 py-0.5 text-xs text-muted-foreground">{header}</div>
      )}

      {isExporting && (
        <SubagentInlineRun
          model={subagent?.model}
          prompt={parsedInput.prompt}
          entries={entries}
          activityCount={subagent?.activityCount}
          resultText={toolResult && !isAsyncAgentLaunch({ toolResult }) ? readResultText(toolResult.content) : ''}
          onFileOpen={onFileOpen}
          createDiff={createDiff}
          selectedProject={selectedProject}
        />
      )}
    </div>
  );
});
SubagentPanel.displayName = 'SubagentPanel';

type SubagentInlineRunProps = {
  model?: string;
  prompt: string;
  entries: SubagentActivity[];
  activityCount?: number;
  resultText: string;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  selectedProject?: Project | null;
};

/** The agent's task, timeline and answer drawn beneath its row, for an exported document. */
function SubagentInlineRun({ model, prompt, entries, activityCount, resultText, onFileOpen, createDiff, selectedProject }: SubagentInlineRunProps) {
  return (
    <div className="mt-1.5 space-y-2 pl-[18px]">
      {model && <div className="text-[10px] uppercase tracking-wide text-muted-foreground/50">{model}</div>}

      {prompt && (
        <div className="rounded border border-border/40 bg-muted/40 p-2 text-xs text-muted-foreground">
          <div className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground/60">Task</div>
          <div className="whitespace-pre-wrap break-words">{prompt}</div>
        </div>
      )}

      <SubagentTimeline
        activity={entries}
        activityCount={activityCount}
        onFileOpen={onFileOpen}
        createDiff={createDiff}
        selectedProject={selectedProject}
      />

      {resultText && (
        <div className="rounded border border-border/40 bg-muted/30 p-2">
          <div className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground/60">Result</div>
          <MarkdownContent content={resultText} className="prose prose-sm max-w-none dark:prose-invert" />
        </div>
      )}
    </div>
  );
}
