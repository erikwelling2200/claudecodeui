import { Fragment, useEffect, useMemo } from 'react';
import { CheckSquare, Plus, Trash2 } from 'lucide-react';
import type { TFunction } from 'i18next';

import { Button } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { LLMProvider, Project, ProjectSession, SessionWithProvider, SidebarSessionSelection } from '@/shared/types';
import SidebarSessionItem from '@/modules/sidebar/SidebarSessionItem';
import { useCompactSidebar } from '@/modules/sidebar/hooks/useCompactSidebar';
import { useSessionPins } from '@/modules/sidebar/hooks/useSessionPins';
import { groupSessionThreads } from '@/modules/sidebar/utils/sidebarProjectFormatting';

type SidebarProjectSessionsProps = {
  project: Project;
  isExpanded: boolean;
  /** Adds this project's pins that are not on a loaded page; the Running tab passes only running sessions and leaves them out. */
  includeOffPagePins?: boolean;
  sessions: SessionWithProvider[];
  selectedSession: ProjectSession | null;
  initialSessionsLoaded: boolean;
  hasMoreSessions: boolean;
  isLoadingMoreSessions: boolean;
  activeSessions: ReadonlySet<string>;
  backgroundSessionIds: ReadonlySet<string>;
  attentionSessionIds: ReadonlySet<string>;
  unreadSessionIds: ReadonlySet<string>;
  currentTime: Date;
  /** The session being renamed, when it belongs to this project. */
  sessionRenameId: string | null;
  sessionRenameDraft: string;
  onRenameDraftChange: (draft: string) => void;
  onStartEditingSession: (projectId: string, sessionId: string, initialName: string) => void;
  onCancelEditingSession: () => void;
  onSaveEditingSession: (projectName: string, sessionId: string, summary: string, provider: LLMProvider) => void;
  onProjectSelect: (project: Project) => void;
  onSessionSelect: (session: SessionWithProvider, projectName: string) => void;
  onDeleteSession: (sessionId: string, sessionTitle: string) => void;
  onForkSession?: (session: SessionWithProvider) => void;
  onMarkSessionUnread?: (sessionId: string) => void;
  /** Archives the session at once, stopping every CLI process attached to it. Bound to a middle-click on the row. */
  onArchiveSessionNow: (sessionId: string) => void;
  onLoadMoreSessions: (projectId: string) => void;
  onNewSession: (project: Project) => void;
  /** The sessions ticked here, or null when this project's list is not in selection mode. */
  selectedSessionIds: ReadonlySet<string> | null;
  onSetSessionSelection: (selection: SidebarSessionSelection) => void;
  onToggleSessionSelected: (projectId: string, sessionId: string) => void;
  onCancelSessionSelection: () => void;
  onDeleteSelectedSessions: (sessionIds: string[]) => void;
  /** Parent sessions whose threads are folded out, across all projects. */
  expandedThreadParentIds: ReadonlySet<string>;
  onSetThreadsExpanded: (parentSessionId: string, expanded: boolean) => void;
  t: TFunction;
};

// The thread fold-out state handed to one row; primitives so the row's memo holds.
type ThreadRowProps = {
  threadCount: number;
  areThreadsExpanded: boolean;
  hasRunningThread: boolean;
};

// Handed to every thread row and to rows without threads.
const NO_THREADS: ThreadRowProps = { threadCount: 0, areThreadsExpanded: false, hasRunningThread: false };

function SessionListSkeleton() {
  return (
    <>
      {Array.from({ length: 3 }).map((_, index) => (
        <div key={index} className="rounded-md p-2">
          <div className="flex items-start gap-2">
            <div className="mt-0.5 h-3 w-3 animate-pulse rounded-full bg-muted" />
            <div className="flex-1 space-y-1">
              <div className="h-3 animate-pulse rounded bg-muted" style={{ width: `${60 + index * 15}%` }} />
              <div className="h-2 w-1/2 animate-pulse rounded bg-muted" />
            </div>
          </div>
        </div>
      ))}
    </>
  );
}

/** Rendered by SidebarProjectItem to show an expanded project's sessions, delegating each row to SidebarSessionItem. */
export default function SidebarProjectSessions({
  project,
  isExpanded,
  includeOffPagePins = true,
  sessions,
  selectedSession,
  initialSessionsLoaded,
  hasMoreSessions,
  isLoadingMoreSessions,
  activeSessions,
  backgroundSessionIds,
  attentionSessionIds,
  unreadSessionIds,
  currentTime,
  sessionRenameId,
  sessionRenameDraft,
  onRenameDraftChange,
  onStartEditingSession,
  onCancelEditingSession,
  onSaveEditingSession,
  onProjectSelect,
  onSessionSelect,
  onDeleteSession,
  onForkSession,
  onMarkSessionUnread,
  onArchiveSessionNow,
  onLoadMoreSessions,
  onNewSession,
  selectedSessionIds,
  onSetSessionSelection,
  onToggleSessionSelected,
  onCancelSessionSelection,
  onDeleteSelectedSessions,
  expandedThreadParentIds,
  onSetThreadsExpanded,
  t,
}: SidebarProjectSessionsProps) {
  const isCompact = useCompactSidebar();
  const pins = useSessionPins();
  const pinnedIds = pins?.pinnedIds;
  const pinnedSessions = pins?.sessions;
  // `sessions` is a cached array per project, so this regroups only when the
  // project's sessions or the pins actually change.
  const sessionGroups = useMemo(() => {
    const loadedIds = new Set(sessions.map((session) => session.id));
    // Pins beyond the loaded page join the list without changing page offsets. A pinned thread brings its parent along,
    // so it folds under it as it would on a loaded page.
    const offPageSessions: SessionWithProvider[] = [];
    const addOffPage = (session: SessionWithProvider) => {
      if (loadedIds.has(session.id)) return;
      loadedIds.add(session.id);
      offPageSessions.push(session);
    };
    for (const pin of includeOffPagePins ? pinnedSessions ?? [] : []) {
      if (pin.projectId !== project.projectId) continue;
      if (pin.threadParent) {
        const parent = pin.threadParent;
        addOffPage({
          id: parent.sessionId, summary: parent.sessionTitle, __provider: parent.provider,
          __projectId: project.projectId, lastActivity: parent.lastActivity ?? undefined, parentSessionId: null,
        });
      }
      addOffPage({
        id: pin.sessionId, summary: pin.sessionTitle, __provider: pin.provider,
        __projectId: project.projectId, lastActivity: pin.lastActivity ?? undefined, parentSessionId: pin.parentSessionId,
      });
    }
    return groupSessionThreads(offPageSessions.length > 0 ? [...sessions, ...offPageSessions] : sessions, pinnedIds);
  }, [sessions, project.projectId, includeOffPagePins, pinnedSessions, pinnedIds]);
  const selectedSessionId = selectedSession?.id ?? null;
  const selectedThreadParentId = useMemo(
    () =>
      selectedSessionId
        ? sessionGroups.find(({ threads }) => threads.some((thread) => thread.id === selectedSessionId))
          ?.session.id ?? null
        : null,
    [selectedSessionId, sessionGroups],
  );

  // Folds out the parent of the open thread so the open chat is always in view.
  // Runs only when the selection or its parent changes, so a parent the user
  // folds back in afterwards stays folded.
  useEffect(() => {
    if (selectedThreadParentId) {
      onSetThreadsExpanded(selectedThreadParentId, true);
    }
  }, [onSetThreadsExpanded, selectedSessionId, selectedThreadParentId]);

  if (!isExpanded) {
    return null;
  }

  const hasSessions = sessions.length > 0;
  const isSelecting = selectedSessionIds !== null;
  // A session with a response in flight cannot be deleted — the same rule the
  // row's options menu applies — so it is not selectable either.
  const isSessionRunning = (session: SessionWithProvider) =>
    activeSessions.has(session.id) && !backgroundSessionIds.has(session.id);
  const areThreadsExpanded = (parentSessionId: string) => expandedThreadParentIds.has(parentSessionId);
  // Only rows on screen can be ticked: threads folded away under their parent
  // are not, so a bulk delete never takes a row the user cannot see.
  const visibleSessions = sessionGroups.flatMap(({ session, threads }) =>
    areThreadsExpanded(session.id) ? [session, ...threads] : [session],
  );
  const selectableSessionIds = visibleSessions
    .filter((session) => !isSessionRunning(session))
    .map((session) => session.id);
  // Re-derived from the selectable rows rather than read straight off the
  // selection, so a row that started running after it was ticked drops out of
  // the count, the button and the ids the confirmation is opened with.
  const effectiveSelectedIds = selectedSessionIds
    ? selectableSessionIds.filter((sessionId) => selectedSessionIds.has(sessionId))
    : [];
  const checkedSessionIds = new Set(effectiveSelectedIds);
  const allLoadedSelected =
    selectableSessionIds.length > 0 && effectiveSelectedIds.length === selectableSessionIds.length;
  // With more sessions on the server than on screen, the button only reaches the
  // loaded rows, so it offers "Select all loaded" rather than a "Select all" it
  // could not honour. Once those rows are ticked it flips to "Clear" either way.
  const selectAllLabel = allLoadedSelected
    ? t('sessions.clearSelection')
    : hasMoreSessions
      ? t('sessions.selectAllLoaded')
      : t('sessions.selectAll');

  const renderSessionRow = (session: SessionWithProvider, threadProps: ThreadRowProps) => (
    <SidebarSessionItem
      key={session.id}
      project={project}
      session={session}
      selectedSession={selectedSession}
      isProcessing={isSessionRunning(session)}
      hasBackgroundWork={backgroundSessionIds.has(session.id)}
      needsAttention={attentionSessionIds.has(session.id)}
      hasUnreadOutput={unreadSessionIds.has(session.id)}
      currentTime={currentTime}
      onRenameDraftChange={onRenameDraftChange}
      isEditing={session.id === sessionRenameId}
      renameDraft={session.id === sessionRenameId ? sessionRenameDraft : ''}
      onStartEditingSession={onStartEditingSession}
      onCancelEditingSession={onCancelEditingSession}
      onSaveEditingSession={onSaveEditingSession}
      onProjectSelect={onProjectSelect}
      onSessionSelect={onSessionSelect}
      onDeleteSession={onDeleteSession}
      onForkSession={onForkSession}
      onMarkSessionUnread={onMarkSessionUnread}
      onArchiveSessionNow={onArchiveSessionNow}
      isSelecting={isSelecting}
      isChecked={checkedSessionIds.has(session.id)}
      onToggleSessionSelected={onToggleSessionSelected}
      threadCount={threadProps.threadCount}
      areThreadsExpanded={threadProps.areThreadsExpanded}
      hasRunningThread={threadProps.hasRunningThread}
      onSetThreadsExpanded={onSetThreadsExpanded}
      t={t}
    />
  );

  return (
    <div className="ml-3 space-y-1 border-l border-border pl-3">
      {isCompact ? (
        <div className="px-3 pb-1 pt-1">
          <button
            className="flex h-8 w-full items-center justify-center gap-2 rounded-md bg-primary text-xs font-medium text-primary-foreground transition-all duration-150 hover:bg-primary/90 active:scale-[0.98]"
            onClick={() => {
              onProjectSelect(project);
              onNewSession(project);
            }}
          >
            <Plus className="h-3 w-3" />
            {t('sessions.newSession')}
          </button>
        </div>
      ) : (
        <Button
          variant="default"
          size="sm"
          className="flex h-8 w-full justify-start gap-2 bg-primary text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          onClick={() => onNewSession(project)}
        >
          <Plus className="h-3 w-3" />
          {t('sessions.newSession')}
        </Button>
      )}

      {(isSelecting || (initialSessionsLoaded && selectableSessionIds.length > 0)) && (
        <div className={cn('space-y-1', isCompact && 'px-3')}>
          {isSelecting ? (
            <>
              {/* Wraps rather than clips: at the narrowest sidebar width a long
                  translated "Select all loaded" leaves no room for Cancel. */}
              <div className="flex flex-wrap items-center justify-between gap-1">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() =>
                    onSetSessionSelection({
                      projectId: project.projectId,
                      sessionIds: new Set(allLoadedSelected ? [] : selectableSessionIds),
                    })
                  }
                  disabled={selectableSessionIds.length === 0}
                >
                  {selectAllLabel}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                  onClick={onCancelSessionSelection}
                >
                  {t('actions.cancel')}
                </Button>
              </div>
              <Button
                variant="destructive"
                size="sm"
                className="h-8 w-full justify-center gap-2 bg-red-600 text-xs font-medium text-white hover:bg-red-700"
                onClick={() => onDeleteSelectedSessions(effectiveSelectedIds)}
                disabled={effectiveSelectedIds.length === 0}
              >
                <Trash2 className="h-3 w-3" />
                {t('sessions.deleteSelected', { count: effectiveSelectedIds.length })}
              </Button>
            </>
          ) : (
            <div className="flex justify-end">
              <Button
                variant="ghost"
                size="sm"
                className="h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
                onClick={() =>
                  onSetSessionSelection({ projectId: project.projectId, sessionIds: new Set() })
                }
              >
                <CheckSquare className="h-3 w-3" />
                {t('sessions.select')}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* A page emptied by deleting every loaded row still has sessions behind
          it on the server, so it keeps its "Load more" instead of "No sessions". */}
      {!initialSessionsLoaded ? (
        <SessionListSkeleton />
      ) : !hasSessions && !hasMoreSessions ? (
        <div className="px-3 py-2 text-left">
          <p className="text-xs text-muted-foreground">{t('sessions.noSessions')}</p>
        </div>
      ) : (
        <>
          {sessionGroups.map(({ session, threads }) => {
            const threadsExpanded = threads.length > 0 && areThreadsExpanded(session.id);
            return (
              <Fragment key={session.id}>
                {renderSessionRow(session, {
                  threadCount: threads.length,
                  areThreadsExpanded: threadsExpanded,
                  hasRunningThread: threads.some(isSessionRunning),
                })}
                {threadsExpanded && (
                  <div className="ml-3 space-y-1 border-l border-border/60 pl-2">
                    {threads.map((thread) => renderSessionRow(thread, NO_THREADS))}
                  </div>
                )}
              </Fragment>
            );
          })}

          {hasMoreSessions && (
            <Button
              variant="ghost"
              size="sm"
              className="h-8 w-full justify-center text-xs text-muted-foreground hover:text-foreground"
              onClick={() => onLoadMoreSessions(project.projectId)}
              disabled={isLoadingMoreSessions}
            >
              {isLoadingMoreSessions ? t('sessions.loadingSessions') : 'Load more sessions'}
            </Button>
          )}
        </>
      )}
    </div>
  );
}
