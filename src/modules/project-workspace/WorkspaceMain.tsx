import React, { useCallback, useEffect, useRef, type Dispatch, type SetStateAction, useState } from 'react';

import { ChatInterface, SessionPromptsSection, togglePinnedMessage, usePinnedMessages } from '@/modules/chat';
import { FileTree } from '@/modules/file-tree';
import { StandaloneShell } from '@/modules/standalone-shell';
import { GitPanel } from '@/modules/git-panel';
import { PluginTabContent } from '@/modules/plugins';
import { BrowserUsePanel, useBrowserUseEnabled } from '@/modules/browser-use';
import { usePaletteOpsRegister } from '@/modules/command-palette';
import { api } from '@/shared/api';
import { TaskMasterPanel, useTaskMasterProjectSync, useTasksSettings } from '@/modules/task-master';
import { WorktreeClaimsSidebar, useSessionWorktrees } from '@/modules/worktree-claims';
import type { AppTab, ChatMessage, DirectoryRevealRequest, Project, ProjectSession, SessionEstablishedContext, SessionNavigationOptions, SessionPrompt, SessionPromptBookends, SettingsMainTab } from '@/shared/types';
import { useSetUiPreference, useUiPreferences } from '@/shared/context/UiPreferencesContext';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import { useFileOpenResolver, useFileReferenceResolver } from '@/modules/project-workspace/hooks/useFileOpenResolver';
import { EditorSidebar, MAIN_EDITOR_WINDOW, useEditorSidebar } from '@/modules/code-editor';
import ChatSidePanelHandle from '@/modules/project-workspace/ChatSidePanelHandle';
import WorkspaceHeader from '@/modules/project-workspace/WorkspaceHeader';
import WorkspaceStateView from '@/modules/project-workspace/WorkspaceStateView';
import WorkspaceErrorBoundary from '@/modules/project-workspace/WorkspaceErrorBoundary';

type WorkspaceMainProps = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  activeTab: AppTab;
  setActiveTab: Dispatch<SetStateAction<AppTab>>;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  isMobile: boolean;
  onMenuClick: () => void;
  isLoading: boolean;
  onNavigateToSession: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  onSessionEstablished: (sessionId: string, context: SessionEstablishedContext) => void;
  onShowSettings: (tab?: SettingsMainTab) => void;
  externalMessageUpdate: number;
  newSessionTrigger: number;
  /** Switches the app to another project — used by the git panel's Worktrees view. */
  onProjectSelect: (project: Project) => void;
  /** Silently re-syncs the sidebar project list after worktree projects change. */
  onProjectsRefresh: () => void;
  /** Persists a new title for a session; resolves false when the backend refuses it. Used by the header's inline rename. */
  onRenameSession: (sessionId: string, summary: string) => Promise<boolean>;
};

/** Rendered by ProjectMainRegion to show the selected project's active tab: chat, files, shell, git, tasks, browser or a plugin. */
function WorkspaceMain({
  selectedProject,
  selectedSession,
  activeTab,
  setActiveTab,
  ws,
  sendMessage,
  isMobile,
  onMenuClick,
  isLoading,
  onNavigateToSession,
  onSessionEstablished,
  onShowSettings,
  externalMessageUpdate,
  newSessionTrigger,
  onProjectSelect,
  onProjectsRefresh,
  onRenameSession,
}: WorkspaceMainProps) {
  const preferences = useUiPreferences();
  const { showRawParameters, showThinking, expandThinking, sendByCtrlEnter, stopByEscape, chatSidePanelOpen } = preferences;
  const setPreference = useSetUiPreference();
  // On mobile the side panel covers the chat, so it starts closed there instead of following the synced preference.
  const [mobileSidePanelOpen, setMobileSidePanelOpen] = useState(false);
  const isSidePanelOpen = isMobile ? mobileSidePanelOpen : chatSidePanelOpen;
  const toggleSidePanel = useCallback(() => {
    if (isMobile) setMobileSidePanelOpen((open) => !open);
    else setPreference('chatSidePanelOpen', !chatSidePanelOpen);
  }, [isMobile, setPreference, chatSidePanelOpen]);
  const toggleExpandThinking = useCallback(() => setPreference('expandThinking', !expandThinking), [setPreference, expandThinking]);

  const { tasksEnabled, isTaskMasterInstalled } = useTasksSettings();
  const browserUseEnabled = useBrowserUseEnabled();

  useTaskMasterProjectSync(selectedProject);
  // The folder an in-chat `path/` reference asked to reveal. Held as an object
  // so that re-clicking the same folder is a new request the tree acts on.
  const [revealDirectory, setRevealDirectory] = useState<DirectoryRevealRequest | null>(null);

  // The chat's first and last user message, reported up by the chat so the sidebar beside it can quote them.
  const [promptBookends, setPromptBookends] = useState<SessionPromptBookends>({ first: null, last: null });
  // The sidebar's latest "scroll to this message" click, handed down to the chat; a new object per click.
  const [promptJumpRequest, setPromptJumpRequest] = useState<{ timestamp: string } | null>(null);
  const jumpToPrompt = useCallback((timestamp: string) => setPromptJumpRequest({ timestamp }), []);
  const sessionId = selectedSession?.id ?? null;
  const pinnedMessages = usePinnedMessages(sessionId);
  // The side panel's element the chat portals its running background tasks into.
  const [backgroundTasksSlot, setBackgroundTasksSlot] = useState<HTMLDivElement | null>(null);
  // The files tab, the editor and file links follow the worktrees this chat works in.
  const { subscribe } = useWebSocket();
  const { revision: worktreeRevision } = useSessionWorktrees(sessionId, subscribe);
  const unpinMessage = useCallback((prompt: SessionPrompt) => { if (sessionId) togglePinnedMessage(sessionId, prompt); }, [sessionId]);

  const shouldShowTasksTab = Boolean(tasksEnabled && isTaskMasterInstalled);
  const shouldShowBrowserTab = browserUseEnabled;

  const {
    tabs: editorTabs,
    activeTabKeys: activeEditorTabKeys,
    windowIds: editorWindowIds,
    windowFocusRequest: editorWindowFocusRequest,
    dirtyTabKeys: dirtyEditorTabKeys,
    editorWidth,
    editorExpanded,
    editorHidden,
    resizeHandleRef,
    handleFileOpen,
    handleActivateTab: handleActivateEditorTab,
    handleCloseTab: handleCloseEditorTab,
    handleMoveTab: handleMoveEditorTab,
    handleWindowClosed: handleEditorWindowClosed,
    handleToggleEditorExpand,
    handleToggleEditorHidden,
    handleResizeStart,
    handleUnsavedChangesChange,
  } = useEditorSidebar({
    selectedProject,
    sessionId,
    isMobile,
  });

  // A ref, not state: it is read only when a link is clicked, so handing it up need not re-render this tree.
  const transcriptLoaderRef = useRef<(() => Promise<ChatMessage[]>) | null>(null);
  const setTranscriptLoader = useCallback((load: (() => Promise<ChatMessage[]>) | null) => { transcriptLoaderRef.current = load; }, []);
  const loadTranscript = useCallback(() => transcriptLoaderRef.current?.() ?? Promise.resolve([]), []);

  // Resolves bare/partial file references (e.g. links inside chat messages) to
  // real project files before opening them in the in-app editor.
  const resolvedFileOpen = useFileOpenResolver(selectedProject, handleFileOpen, sessionId, loadTranscript);
  const resolveFileReference = useFileReferenceResolver(selectedProject, sessionId, loadTranscript);

  useEffect(() => {
    if (!shouldShowTasksTab && activeTab === 'tasks') {
      setActiveTab('chat');
    }
  }, [shouldShowTasksTab, activeTab, setActiveTab]);

  useEffect(() => {
    if (!shouldShowBrowserTab && activeTab === 'browser') {
      setActiveTab('chat');
    }
  }, [shouldShowBrowserTab, activeTab, setActiveTab]);

  // Stable so React.memo(ChatInterface) can bail out: an inline arrow here made
  // every WorkspaceMain render re-render the whole chat tree, including during
  // an editor-divider drag.
  const showAllTasks = useCallback(() => {
    setActiveTab('tasks');
  }, [setActiveTab]);

  const openFile = useCallback((filePath: string) => {
    if (handleFileOpen(filePath)) {
      setActiveTab('files');
    }
  }, [handleFileOpen, setActiveTab]);

  // Go to definition and find references in the editor; stable so the editor keeps its C# layer across renders.
  const handleOpenLocation = useCallback((filePath: string, line: number, character: number) => {
    handleFileOpen(filePath, null, line, character);
  }, [handleFileOpen]);

  // Opens the editor side panel in place, keeping the current tab (e.g. chat).
  const openFileInEditor = useCallback((filePath: string, line?: number | null) => {
    resolvedFileOpen(filePath, undefined, line);
  }, [resolvedFileOpen]);

  // Directories cannot be read as text: reveal them in the file tree instead.
  const openDirectory = useCallback((directoryPath: string) => {
    setActiveTab('files');
    setRevealDirectory({ path: directoryPath });
  }, [setActiveTab]);

  const projectId = selectedProject?.projectId;
  const resolveFilePath = useCallback(async (filePath: string) => {
    const reference = await resolveFileReference(filePath);
    if (!projectId) {
      return reference;
    }
    const response = await api.resolveFilePath(projectId, reference, sessionId);
    if (!response.ok) {
      throw new Error(`Could not resolve ${reference} (HTTP ${response.status})`);
    }
    return ((await response.json()) as { path: string }).path;
  }, [resolveFileReference, projectId, sessionId]);

  const revealFile = useCallback(async (filePath: string) => {
    if (!projectId) {
      throw new Error('No project is open to reveal the file in.');
    }
    const response = await api.revealFile(projectId, await resolveFileReference(filePath), sessionId);
    if (!response.ok) {
      throw new Error(`Could not reveal ${filePath} (HTTP ${response.status})`);
    }
  }, [resolveFileReference, projectId, sessionId]);

  // Stable arguments keep usePaletteOpsRegister's effect from tearing down and
  // rewriting the whole palette registry on every render.
  usePaletteOpsRegister({ openFile, openFileInEditor, openDirectory, resolveFilePath, revealFile });

  if (isLoading) {
    return <WorkspaceStateView mode="loading" isMobile={isMobile} onMenuClick={onMenuClick} />;
  }

  if (!selectedProject) {
    return <WorkspaceStateView mode="empty" isMobile={isMobile} onMenuClick={onMenuClick} />;
  }

  return (
    <div className="flex h-full flex-col">
      <WorkspaceHeader
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        selectedProject={selectedProject}
        selectedSession={selectedSession}
        shouldShowTasksTab={shouldShowTasksTab}
        shouldShowBrowserTab={shouldShowBrowserTab}
        isMobile={isMobile}
        onMenuClick={onMenuClick}
        onRenameSession={onRenameSession}
        editorToggle={editorTabs.some((tab) => tab.windowId === MAIN_EDITOR_WINDOW) ? { hidden: editorHidden, onToggle: handleToggleEditorHidden } : null}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className={`flex min-h-0 min-w-[200px] flex-col overflow-hidden ${editorExpanded ? 'hidden' : ''} flex-1`}>
          <div className={`h-full ${activeTab === 'chat' ? 'flex' : 'hidden'}`}>
            <div className="relative h-full min-w-0 flex-1">
              <WorkspaceErrorBoundary showDetails>
                <ChatInterface
                  isActive={activeTab === 'chat'}
                  selectedProject={selectedProject}
                  selectedSession={selectedSession}
                  ws={ws}
                  sendMessage={sendMessage}
                  onFileOpen={handleFileOpen}
                  onNavigateToSession={onNavigateToSession}
                  onSessionEstablished={onSessionEstablished}
                  onShowSettings={onShowSettings}
                  showRawParameters={showRawParameters}
                  showThinking={showThinking}
                  expandThinking={expandThinking}
                  onToggleExpandThinking={toggleExpandThinking}
                  sendByCtrlEnter={sendByCtrlEnter}
                  stopByEscape={stopByEscape}
                  externalMessageUpdate={externalMessageUpdate}
                  newSessionTrigger={newSessionTrigger}
                  onShowAllTasks={tasksEnabled ? showAllTasks : null}
                  onPromptBookendsChange={setPromptBookends}
                  onTranscriptLoaderChange={setTranscriptLoader}
                  promptJumpRequest={promptJumpRequest}
                  backgroundTasksSlot={isSidePanelOpen ? backgroundTasksSlot : null}
                />
              </WorkspaceErrorBoundary>
              <ChatSidePanelHandle isOpen={isSidePanelOpen} isMobile={isMobile} onToggle={toggleSidePanel} />
            </div>
            {isSidePanelOpen && (
              <WorktreeClaimsSidebar sessionId={sessionId} overlay={isMobile} footer={<div ref={setBackgroundTasksSlot} className="empty:hidden" />}>
                {(promptBookends.first || promptBookends.last || pinnedMessages.length > 0) && (
                  <SessionPromptsSection bookends={promptBookends} pinned={pinnedMessages} onJump={jumpToPrompt} onUnpin={unpinMessage} />
                )}
              </WorktreeClaimsSidebar>
            )}
          </div>

          {activeTab === 'files' && (
            <div className="h-full overflow-hidden">
              <FileTree
                selectedProject={selectedProject}
                sessionId={sessionId}
                worktreeRevision={worktreeRevision}
                onFileOpen={handleFileOpen}
                revealDirectory={revealDirectory}
              />
            </div>
          )}

          {activeTab === 'shell' && (
            <div className="h-full w-full overflow-hidden">
              <StandaloneShell
                project={selectedProject}
                session={selectedSession}
                showHeader={false}
                isActive={activeTab === 'shell'}
              />
            </div>
          )}

          {activeTab === 'git' && (
            <div className="h-full overflow-hidden">
              <GitPanel
                selectedProject={selectedProject}
                isMobile={isMobile}
                onFileOpen={handleFileOpen}
                onProjectSelect={onProjectSelect}
                onProjectsRefresh={onProjectsRefresh}
              />
            </div>
          )}

          {shouldShowTasksTab && <TaskMasterPanel isVisible={activeTab === 'tasks'} />}

          {shouldShowBrowserTab && activeTab === 'browser' && (
            <div className="h-full overflow-hidden">
              <BrowserUsePanel isVisible={activeTab === 'browser'} onShowSettings={onShowSettings} />
            </div>
          )}

          {activeTab.startsWith('plugin:') && (
            <div className="h-full overflow-hidden">
              <PluginTabContent
                pluginName={activeTab.replace('plugin:', '')}
                selectedProject={selectedProject}
                selectedSession={selectedSession}
              />
            </div>
          )}
        </div>

        <EditorSidebar
          tabs={editorTabs}
          activeTabKeys={activeEditorTabKeys}
          windowIds={editorWindowIds}
          windowFocusRequest={editorWindowFocusRequest}
          dirtyTabKeys={dirtyEditorTabKeys}
          isMobile={isMobile}
          editorExpanded={editorExpanded}
          editorHidden={editorHidden}
          editorWidth={editorWidth}
          resizeHandleRef={resizeHandleRef}
          onResizeStart={handleResizeStart}
          onActivateTab={handleActivateEditorTab}
          onCloseTab={handleCloseEditorTab}
          onMoveTab={handleMoveEditorTab}
          onWindowClosed={handleEditorWindowClosed}
          onToggleEditorExpand={handleToggleEditorExpand}
          onUnsavedChangesChange={handleUnsavedChangesChange}
          projectPath={selectedProject.path}
          onOpenLocation={handleOpenLocation}
        />
      </div>
    </div>
  );
}

export default React.memo(WorkspaceMain);
