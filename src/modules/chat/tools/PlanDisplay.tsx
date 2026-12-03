import React, { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronsUpDown, FileText, MessagesSquare } from 'lucide-react';

import {
  Card,
  CardHeader,
  CardTitle,
  CardContent,
  CardFooter,
  Button,
  Collapsible,
  CollapsibleTrigger,
  CollapsibleContent,
  Shimmer,
} from '@/shared/ui';
import {
  CommentThreadList,
  SelectionCommentButton,
  isAwaitingClaude,
  useCommentHighlights,
  useCommentThreads,
} from '@/modules/comments';
import { usePermission } from '@/modules/chat/context/PermissionContext';
import { MarkdownContent } from '@/modules/chat/tools/ContentRenderers/MarkdownContent';
import { PLAN_COMMENT_TARGET, isPlanRequest } from '@/modules/chat/utils/planReview';

type PlanDisplayProps = {
  title: string;
  content: string;
  defaultOpen?: boolean;
  isStreaming?: boolean;
  showRawParameters?: boolean;
  rawContent?: string;
  toolName: string;
  toolId?: string;
};

/**
 * Rendered by chat's ToolRenderer for plan tools (ExitPlanMode), showing the
 * proposed plan inline with the review comments on it. Building or revising a
 * pending plan happens in the chat composer.
 */
export const PlanDisplay: React.FC<PlanDisplayProps> = ({
  title,
  content,
  defaultOpen = false,
  isStreaming = false,
  showRawParameters = false,
  rawContent,
  toolName: _toolName,
}) => {
  const { t } = useTranslation();
  const permissionCtx = usePermission();

  const pendingRequest = permissionCtx?.pendingPermissionRequests.find(isPlanRequest);
  // A plan awaiting approval has no tool result yet, but it is fully written.
  const isGenerating = isStreaming && !pendingRequest;
  const comments = useCommentThreads(PLAN_COMMENT_TARGET, permissionCtx?.planSessionId ?? null);
  const planRef = useRef<HTMLDivElement | null>(null);
  const [planElement, setPlanElement] = useState<HTMLDivElement | null>(null);
  const [activeThreadId, setActiveThreadId] = useState<number | null>(null);
  const { rangesById, threadAt } = useCommentHighlights(planElement, comments.threads, activeThreadId);
  const anchoredIds = new Set(rangesById.keys());
  // Every plan card of a chat shares its threads; an older card lists only those it holds the passage of.
  const shownThreads = pendingRequest ? comments.threads : comments.threads.filter((thread) => anchoredIds.has(thread.id));
  const awaitingCount = comments.threads.filter(isAwaitingClaude).length;
  const openCount = comments.threads.filter((thread) => thread.status === 'open').length;

  const handleAskClaude = () => {
    if (permissionCtx) void permissionCtx.revisePendingPlan('');
  };

  const handlePlanClick = (event: React.MouseEvent) => {
    if (window.getSelection()?.isCollapsed === false) return;
    const threadId = threadAt(event.clientX, event.clientY);
    if (threadId !== null) setActiveThreadId(threadId);
  };

  return (
    <Collapsible defaultOpen={defaultOpen}>
      <Card className="my-1 flex flex-col shadow-none">
        {/* Header — always visible */}
        <CardHeader className="flex flex-row items-start justify-between space-y-0 px-4 pb-0 pt-4">
          <div className="flex items-center gap-2">
            <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
            <CardTitle className="text-sm font-semibold">
              {isGenerating ? <Shimmer>{title}</Shimmer> : title}
            </CardTitle>
            {comments.threads.length > 0 && (
              <span className="text-xs text-muted-foreground">
                {t('chat:plan.commentCounts', {
                  open: openCount,
                  resolved: comments.threads.length - openCount,
                  defaultValue: '{{open}} open · {{resolved}} resolved',
                })}
              </span>
            )}
          </div>
          <CollapsibleTrigger className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground">
            <ChevronsUpDown className="h-4 w-4" />
            <span className="sr-only">Toggle plan</span>
          </CollapsibleTrigger>
        </CardHeader>

        {/* Collapsible content */}
        <CollapsibleContent>
          <CardContent className="px-4 pb-4 pt-3">
            {content ? (
              <div
                ref={(element) => {
                  planRef.current = element;
                  setPlanElement(element);
                }}
                onClick={handlePlanClick}
              >
                <MarkdownContent
                  content={content}
                  className="prose prose-sm max-w-none dark:prose-invert"
                />
              </div>
            ) : isGenerating ? (
              <div className="py-2">
                <Shimmer>Generating plan...</Shimmer>
              </div>
            ) : null}
            {content && !isGenerating && (
              <SelectionCommentButton containerRef={planRef} onCreate={comments.createThread} />
            )}

            {shownThreads.length > 0 && (
              <div className="mt-4 border-t border-border/40 pt-3">
                <CommentThreadList
                  threads={shownThreads}
                  anchoredIds={anchoredIds}
                  activeThreadId={activeThreadId}
                  onActivate={setActiveThreadId}
                  reply={comments.reply}
                  setStatus={comments.setStatus}
                  removeThread={comments.removeThread}
                />
              </div>
            )}

            {showRawParameters && rawContent && (
              <Collapsible className="mt-3">
                <CollapsibleTrigger className="flex items-center gap-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground">
                  <svg
                    className="h-2.5 w-2.5 flex-shrink-0 transition-transform duration-150 data-[state=open]:rotate-90"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                  </svg>
                  raw params
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <pre className="mt-1 overflow-hidden whitespace-pre-wrap break-words rounded border border-border/40 bg-muted p-2 font-mono text-[11px] text-muted-foreground">
                    {rawContent}
                  </pre>
                </CollapsibleContent>
              </Collapsible>
            )}
          </CardContent>
        </CollapsibleContent>

        {/* The decision itself is taken in the chat composer: a reply revises, its Build button approves. */}
        {pendingRequest && awaitingCount > 0 && (
          <CardFooter className="justify-end gap-2 border-t border-border/40 px-4 pb-3 pt-3">
            <Button size="sm" variant="outline" onClick={handleAskClaude}>
              <MessagesSquare />
              {t('chat:plan.askClaudeAboutComments', { count: awaitingCount, defaultValue: 'Ask Claude to read comments ({{count}})' })}
            </Button>
          </CardFooter>
        )}
      </Card>
    </Collapsible>
  );
};
