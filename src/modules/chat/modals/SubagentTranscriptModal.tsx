import { memo, useLayoutEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Bot, X } from 'lucide-react';

import type { BackgroundTaskStatus, ChatMessage, DiffLine, LLMProvider, Project } from '@/shared/types';
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { groupConsecutiveTools, isToolGroupItem } from '@/modules/chat/utils/toolGrouping';
import { getIntrinsicMessageKey } from '@/modules/chat/utils/messageKeys';
import { buildSubagentTranscript, readSubagentInput } from '@/modules/chat/utils/subagentTranscript';
import { useLazyRowObserver } from '@/modules/chat/hooks/useLazyRowObserver';
import { TranscriptSessionContext } from '@/modules/chat/context/TranscriptSessionContext';
import { SubagentStatusLabel } from '@/modules/chat/tools/SubagentPanel';
import LazyMessageRow from '@/modules/chat/transcript/LazyMessageRow';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import ToolGroupContainer from '@/modules/chat/transcript/ToolGroupContainer';

type SubagentTranscriptModalProps = {
  /**
   * The tool call that spawned the agent, read fresh from the chat on every render so a running agent's steps stream in,
   * and the status of the agent's latest run, which for a resumed agent is not on that row. A null row is still being
   * read, or could not be when `error` says why. Null closes the modal.
   */
  view: { row: ChatMessage; status: BackgroundTaskStatus } | { row: null; error: string | null } | null;
  onClose: () => void;
  createDiff: (oldStr: string, newStr: string) => DiffLine[];
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  selectedProject: Project;
  provider: LLMProvider;
};

/** How many of the newest rows mount with real content on open; the rest mount as they scroll into view. */
const INITIAL_MOUNTED_TAIL_ROWS = 30;
/** Within this many pixels of the bottom, a new step keeps the view pinned to the bottom. */
const STICK_TO_BOTTOM_PX = 80;

// Pins and similar affordances address the parent chat's session; this transcript is not one of its rows.
const NO_SESSION = { sessionId: null };

const getRowKey = (message: ChatMessage): string => getIntrinsicMessageKey(message) ?? 'message-generated';

/**
 * Rendered by ChatInterface: one agent's run as a chat transcript, drawn by the
 * same row components as the chat itself, in a modal.
 */
function SubagentTranscriptModal({ view, onClose, ...rest }: SubagentTranscriptModalProps) {
  const { t } = useTranslation();
  return (
    <Dialog open={view !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex h-[min(92dvh,56rem)] w-[calc(100vw-1rem)] max-w-5xl flex-col overflow-hidden rounded-2xl border-border/80 bg-background p-0 shadow-2xl sm:w-[min(94vw,64rem)]">
        {view?.row === null && (
          <>
            <DialogTitle>{t('workflow.backgroundAgent', 'Agent')}</DialogTitle>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="absolute right-4 top-3 flex h-7 w-7 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
            <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground">
              {view.error
                ? t('workflow.agentTimelineUnavailable', 'Steps unavailable: {{reason}}', { reason: view.error })
                : t('workflow.agentTimelineLoading', 'Reading the agent\'s steps…')}
            </div>
          </>
        )}
        {view?.row && <SubagentTranscript row={view.row} status={view.status} onClose={onClose} {...rest} />}
      </DialogContent>
    </Dialog>
  );
}

type SubagentTranscriptProps = Omit<SubagentTranscriptModalProps, 'view'> & { row: ChatMessage; status: BackgroundTaskStatus };

function SubagentTranscript({ row, status, onClose, createDiff, onFileOpen, showRawParameters, showThinking, selectedProject, provider }: SubagentTranscriptProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const lazyRows = useLazyRowObserver(scrollRef);
  const input = useMemo(() => readSubagentInput(row.toolInput), [row.toolInput]);
  const rows = useMemo(
    () => buildSubagentTranscript(row),
    [row.toolInput, row.toolResult, row.subagentActivity, row.timestamp], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const items = useMemo(() => groupConsecutiveTools(rows, Boolean(showThinking)), [rows, showThinking]);

  const subagent = row.subagent;
  const activity = row.subagentActivity ?? [];
  const toolCount = activity.filter((entry) => entry.kind === 'tool').length;
  const untransmittedCount = Math.max(0, (subagent?.activityCount ?? activity.length) - activity.length);
  const label = subagent?.type ?? input.subagentType;
  const description = subagent?.description ?? input.description;
  const nickname = subagent?.name && subagent.name !== subagent.type ? subagent.name : '';

  // Opens at the newest step, and follows new steps while the reader stays at the bottom.
  const isAtBottomRef = useRef(true);
  useLayoutEffect(() => {
    const element = scrollRef.current!;
    if (isAtBottomRef.current) element.scrollTop = element.scrollHeight;
  }, [items]);

  let prevMessage: ChatMessage | null = null;
  return (
    <TranscriptSessionContext.Provider value={NO_SESSION}>
      <DialogTitle>{[label || 'Agent', description].filter(Boolean).join(' / ')}</DialogTitle>
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-3 text-sm">
        <Bot className="h-4 w-4 flex-shrink-0 text-purple-500 dark:text-purple-400" />
        <span className="flex-shrink-0 font-medium text-foreground">{label || 'Agent'}</span>
        {description && <span className="min-w-0 truncate text-muted-foreground">{description}</span>}
        {nickname && <span className="flex-shrink-0 rounded bg-muted px-1 text-[11px] text-muted-foreground/70">{nickname}</span>}
        <span className="ml-auto flex flex-shrink-0 items-center gap-3">
          {subagent?.model && <span className="text-[11px] text-muted-foreground/60">{subagent.model}</span>}
          <SubagentStatusLabel status={status} toolCount={toolCount} />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-7 w-7 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </span>
      </div>

      <div
        ref={scrollRef}
        onScroll={(event) => {
          const element = event.currentTarget;
          isAtBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < STICK_TO_BOTTOM_PX;
        }}
        className="chat-messages-pane min-h-0 flex-1 overflow-y-auto overflow-x-hidden py-4 [overflow-anchor:none]"
      >
        <div className="mx-auto w-full chat-content-width space-y-3 px-4 sm:space-y-4">
          {untransmittedCount > 0 && (
            <div className="text-center text-[11px] text-muted-foreground/60">
              {untransmittedCount} earlier {untransmittedCount === 1 ? 'step is' : 'steps are'} not included
            </div>
          )}
          {items.map((item, index) => {
            const initiallyNearViewport = index >= items.length - INITIAL_MOUNTED_TAIL_ROWS;
            const itemPrev = prevMessage;
            if (isToolGroupItem(item)) {
              prevMessage = item.messages[item.messages.length - 1] ?? prevMessage;
              const rowKey = `tool-group-${getRowKey(item.messages[0])}-${index}`;
              return (
                <LazyMessageRow key={rowKey} rowKey={rowKey} lazyRows={lazyRows} timestamp={item.timestamp} initiallyNearViewport={initiallyNearViewport}>
                  <ToolGroupContainer
                    group={item}
                    prevMessage={itemPrev}
                    createDiff={createDiff}
                    getMessageKey={getRowKey}
                    onFileOpen={onFileOpen}
                    showRawParameters={showRawParameters}
                    showThinking={showThinking}
                    selectedProject={selectedProject}
                    provider={provider}
                  />
                </LazyMessageRow>
              );
            }
            prevMessage = item;
            const rowKey = `${getRowKey(item)}-${index}`;
            return (
              <LazyMessageRow key={rowKey} rowKey={rowKey} lazyRows={lazyRows} timestamp={item.timestamp} initiallyNearViewport={initiallyNearViewport}>
                <MessageComponent
                  message={item}
                  prevMessage={itemPrev}
                  createDiff={createDiff}
                  onFileOpen={onFileOpen}
                  showRawParameters={showRawParameters}
                  showThinking={showThinking}
                  selectedProject={selectedProject}
                  provider={provider}
                />
              </LazyMessageRow>
            );
          })}
          {items.length === 0 && (
            <div className="py-8 text-center text-sm text-muted-foreground">{status === 'running' ? 'Starting…' : 'No steps recorded'}</div>
          )}
        </div>
      </div>
    </TranscriptSessionContext.Provider>
  );
}

export default memo(SubagentTranscriptModal);
