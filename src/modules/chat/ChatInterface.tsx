import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownIcon, ChevronDownIcon, ChevronUpIcon } from 'lucide-react';

import { useTasksSettings } from '@/modules/task-master';
import { usePaletteOpsRegister } from '@/modules/command-palette';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import PermissionContext from '@/modules/chat/context/PermissionContext';
import { MarkdownWorkspaceContext } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { TranscriptSessionContext } from '@/modules/chat/context/TranscriptSessionContext';
import { FindRevealContext } from '@/modules/chat/context/FindRevealContext';
import { ExpandThinkingContext } from '@/modules/chat/context/ExpandThinkingContext';
import { api } from '@/shared/api';
import { writeDraftText } from '@/shared/chatDrafts';
import { useSingleFolderProviders } from '@/shared/hooks/useProviderCapabilities';
import { getFolderName } from '@/shared/utils';
import type {
  ChatMessage,
  Project,
  ProjectSession,
  SessionEstablishedContext,
  SessionNavigationOptions,
  SessionPromptBookends,
} from '@/shared/types';
import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';
import { useScheduledMessages } from '@/modules/chat/composer/useScheduledMessages';
import type { ScheduleWhen } from '@/modules/chat/composer/useScheduledMessages';
import { useChatSessionState } from '@/modules/chat/hooks/useChatSessionState';
import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { useSessionPromptBookends } from '@/modules/chat/hooks/useSessionPromptBookends';
import { useChatFind } from '@/modules/chat/hooks/useChatFind';
import { usePromptNavigation } from '@/modules/chat/hooks/usePromptNavigation';
import { setCacheKeepalive, useCacheKeepalive } from '@/modules/chat/utils/cacheKeepalive';
import { setRemoteControlWanted, useRemoteControl } from '@/modules/chat/utils/remoteControl';
import {
  useProcessingSessions,
  useSessionProtectionActions,
} from '@/shared/context/SessionProtectionContext';
import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import ChatComposer from '@/modules/chat/composer/ChatComposer';
import ChatFindBar from '@/modules/chat/transcript/ChatFindBar';
import CommandResultModal from '@/modules/chat/modals/CommandResultModal';
import SubagentTranscriptModal from '@/modules/chat/modals/SubagentTranscriptModal';
import { SubagentViewerContext } from '@/modules/chat/context/SubagentViewerContext';
import { useSubagentTranscriptRow } from '@/modules/chat/hooks/useSubagentTranscriptRow';
import { findSubagentRow, readAgentTaskStatus, readLatestSubagentStatus, readTranscriptAgentId, withTranscriptSteps, type SubagentTarget } from '@/modules/chat/utils/subagentTranscript';

type ChatInterfaceProps = {
  isActive: boolean;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  onFileOpen?: (filePath: string, diffInfo?: any) => void;
  onNavigateToSession?: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  onSessionEstablished?: (sessionId: string, context: SessionEstablishedContext) => void;
  onShowSettings?: () => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  expandThinking?: boolean;
  onToggleExpandThinking?: () => void;
  sendByCtrlEnter?: boolean;
  stopByEscape?: boolean;
  externalMessageUpdate?: number;
  newSessionTrigger?: number;
  onTaskClick?: (...args: unknown[]) => void;
  onShowAllTasks?: (() => void) | null;
  /** Receives this chat's first and last user message whenever either changes, for the sidebar beside the chat. */
  onPromptBookendsChange?: (bookends: SessionPromptBookends) => void;
  /** A request to scroll to the user message sent at `timestamp`; each new object is a new request. */
  promptJumpRequest?: { timestamp: string } | null;
  /** The side panel's slot for the running background tasks; null while the panel is closed, which keeps them above the transcript. */
  backgroundTasksSlot?: HTMLElement | null;
  /** Whether the background tasks are drawn above the transcript while there is no slot; off on mobile, where they would cover it. */
  showBackgroundTasksStrip?: boolean;
};

/**
 * Used by the project-workspace module (via the chat barrel) to render a
 * project session's chat tab; it owns the session, provider, realtime and
 * composer state that ChatMessagesPane and ChatComposer render.
 */
function ChatInterface({
  isActive,
  selectedProject,
  selectedSession,
  ws,
  sendMessage,
  onFileOpen,
  onNavigateToSession,
  onSessionEstablished,
  onShowSettings,
  showRawParameters,
  showThinking,
  expandThinking = false,
  onToggleExpandThinking,
  sendByCtrlEnter,
  stopByEscape,
  externalMessageUpdate,
  newSessionTrigger,
  onShowAllTasks,
  onPromptBookendsChange,
  promptJumpRequest,
  backgroundTasksSlot = null,
  showBackgroundTasksStrip = true,
}: ChatInterfaceProps) {
  const { tasksEnabled, isTaskMasterInstalled } = useTasksSettings();
  const { subscribe } = useWebSocket();
  const { t } = useTranslation('chat');
  const processingSessions = useProcessingSessions();
  const {
    markSessionProcessing: onSessionProcessing,
    markSessionIdle: onSessionIdle,
    markSessionBackground: onSessionBackground,
    getSessionActivity,
  } = useSessionProtectionActions();

  const sessionStore = useSessionStore();
  const streamTimerRef = useRef<number | null>(null);
  const accumulatedStreamRef = useRef('');
  // When each session's `chat.subscribe` was last sent; idle acks older than
  // a later local request are discarded as stale.
  const statusCheckSentAtRef = useRef(new Map<string, number>());
  // Highest live `seq` observed per session. Written by the realtime handler
  // on every sequenced frame, read whenever a `chat.subscribe` is sent so the
  // server replays only the events this client actually missed.
  const lastSeqRef = useRef(new Map<string, number>());

  const resetStreamingState = useCallback(() => {
    if (streamTimerRef.current) {
      clearTimeout(streamTimerRef.current);
      streamTimerRef.current = null;
    }
    accumulatedStreamRef.current = '';
  }, []);

  const {
    provider,
    setProvider,
    providerModels,
    setStoredProviderModel,
    currentProviderEffort,
    currentProviderEffortOptions,
    currentProviderModel,
    currentProviderModelOptions,
    permissionMode,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    availablePermissionModes,
    selectPermissionMode,
    cyclePermissionMode,
    providerModelCatalog,
    providerModelsLoading,
    providerModelActions,
    selectProviderModel,
    selectProviderEffort,
    resolvePermissionModeForProvider,
    supportsMessageEditing,
    supportsSessionForking,
  } = useChatProviderState({
    selectedSession,
    selectedProject,
    sendMessage,
  });

  const {
    chatMessages,
    addMessage,
    sessionActivity,
    isProcessing,
    canAbortSession,
    currentSessionId,
    setCurrentSessionId,
    isLoadingSessionMessages,
    isLoadingMoreMessages,
    hasMoreMessages,
    totalMessages,
    isUserScrolledUp,
    setIsUserScrolledUp,
    tokenBudget,
    setTokenBudget,
    visibleMessageCount,
    visibleMessages,
    loadEarlierMessages,
    revealMessage,
    ensureMessageRendered,
    jumpToPrompt,
    loadAllMessages,
    loadOlderUntilPrompt,
    loadFullTranscript,
    allMessagesLoaded,
    isLoadingAllMessages,
    loadAllJustFinished,
    showLoadAllOverlay,
    createDiff,
    scrollContainerRef,
    scrollToBottom,
    scrollToBottomAndReset,
    handleScroll,
    requestLatestMessages,
  } = useChatSessionState({
    isActive,
    selectedProject,
    selectedSession,
    ws,
    sendMessage,
    externalMessageUpdate,
    newSessionTrigger,
    processingSessions,
    onSessionIdle,
    resetStreamingState,
    statusCheckSentAtRef,
    lastSeqRef,
    sessionStore,
  });

  const chatRootRef = useRef<HTMLDivElement>(null);
  const chatFind = useChatFind({
    isActive,
    rootRef: chatRootRef,
    scrollContainerRef,
    chatMessages,
    loadFullTranscript,
    ensureMessageRendered,
    sessionId: selectedSession?.id ?? null,
  });

  const promptBookends = useSessionPromptBookends({
    sessionId: selectedSession?.id ?? null,
    chatMessages,
    hasMoreMessages,
  });

  useEffect(() => {
    onPromptBookendsChange?.(promptBookends);
  }, [promptBookends, onPromptBookendsChange]);

  useEffect(() => {
    if (promptJumpRequest) jumpToPrompt(promptJumpRequest.timestamp);
    // Only a new request jumps; `jumpToPrompt` changes with every message.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [promptJumpRequest]);

  // Brand-new conversation: the composer allocated a stable session id via
  // the session gateway before the first send. Record it locally and put it
  // in the URL — this id never changes again, so there is no later handoff.
  const handleSessionEstablished = useCallback<NonNullable<ChatInterfaceProps['onSessionEstablished']>>((sessionId, context) => {
    setCurrentSessionId(sessionId);
    onSessionEstablished?.(sessionId, context);
    onNavigateToSession?.(sessionId);
  }, [setCurrentSessionId, onSessionEstablished, onNavigateToSession]);

  const {
    input,
    setInput,
    textareaRef,
    inputHighlightRef,
    isTextareaExpanded,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    showFileDropdown,
    filteredFiles,
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    attachedFiles,
    setAttachedFiles,
    attachmentRejections,
    dismissAttachmentRejections,
    getRootProps,
    getInputProps,
    isDragActive,
    openAttachmentPicker,
    handleSubmit,
    backgroundSendPrompt,
    resolveBackgroundSendPrompt,
    queuedDraft,
    editQueuedDraft,
    deleteQueuedDraft,
    pendingSteers,
    sendPendingSteerNow,
    cancelPendingSteer,
    handleVoiceTranscript,
    handleInputChange,
    handleKeyDown,
    handlePaste,
    handleTextareaClick,
    handleTextareaInput,
    syncInputOverlayScroll,
    handleAbortSession,
    isStoppingSession,
    handlePermissionDecision,
    pendingPlanRequest,
    revisePendingPlan,
    buildPendingPlan,
    handleGrantToolPermission,
    handleInputFocusChange,
    isInputFocused,
    commandModalPayload,
    closeCommandModal,
    showCostModal,
    compactConversation,
    editingAnchorId,
    beginEditMessage,
    cancelEditMessage,
    startRemoteControlChat,
    noContext,
    setNoContext,
  } = useChatComposerState({
    selectedProject,
    selectedSession,
    currentSessionId,
    provider,
    permissionMode,
    cyclePermissionMode,
    currentProviderModel,
    currentProviderEffort,
    isLoading: isProcessing,
    processingSessions,
    canAbortSession,
    tokenBudget,
    sendMessage,
    sendByCtrlEnter,
    stopByEscape,
    onSessionProcessing,
    onSessionEstablished: handleSessionEstablished,
    onFileOpen,
    onShowSettings,
    scrollToBottom,
    addMessage,
    setIsUserScrolledUp,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    availablePermissionModes,
    selectPermissionMode,
    resolvePermissionModeForProvider,
  });

  // On WebSocket reconnect, request a bounded persisted-tail sync (deferred
  // while Chat is hidden), then re-subscribe — the
  // `chat_subscribed` ack restores or clears the activity indicator, replays
  // missed live events, and re-attaches a still-running stream to this socket.
  const handleWebSocketReconnect = useCallback(async () => {
    if (!selectedProject || !selectedSession) return;
    await requestLatestMessages(selectedSession.id, isActive);
    statusCheckSentAtRef.current.set(selectedSession.id, Date.now());
    sendMessage({
      type: 'chat.subscribe',
      sessions: [{
        sessionId: selectedSession.id,
        lastSeq: lastSeqRef.current.get(selectedSession.id) ?? 0,
      }],
    });
  }, [isActive, requestLatestMessages, selectedProject, selectedSession, sendMessage]);

  useChatRealtimeHandlers({
    isActive,
    subscribe,
    provider,
    selectedSession,
    currentSessionId,
    setTokenBudget,
    pendingPermissionRequests,
    setPendingPermissionRequests,
    streamTimerRef,
    accumulatedStreamRef,
    lastSeqRef,
    statusCheckSentAtRef,
    onSessionProcessing,
    onSessionIdle,
    onSessionBackground,
    getSessionActivity,
    onWebSocketReconnect: handleWebSocketReconnect,
    requestLatestMessages,
    sessionStore,
  });

  // Lets other modules (the quick settings Commands tab) hand text to the
  // composer: append it after a separating space, then focus the textarea with
  // the caret at the end once React has rendered the new value.
  const insertComposerText = useCallback((text: string) => {
    setInput((previous) => {
      const separator = previous && !/\s$/.test(previous) ? ' ' : '';
      return `${previous}${separator}${text}`;
    });
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) {
        return;
      }
      textarea.focus();
      const caretPosition = textarea.value.length;
      textarea.setSelectionRange(caretPosition, caretPosition);
    });
  }, [setInput, textareaRef]);

  usePaletteOpsRegister({ insertComposerText });

  useEffect(() => {
    return () => {
      resetStreamingState();
    };
  }, [resetStreamingState]);

  /**
   * Branches the conversation into a new session that ends just before this
   * message, opens it, and leaves the message in its composer to be rewritten.
   * The session being viewed is left exactly as it was.
   */
  const handleForkFromMessage = useCallback(async (message: ChatMessage) => {
    const anchorId = message.transcriptAnchorId;
    const sourceSessionId = selectedSession?.id;
    if (!anchorId || !sourceSessionId) return;

    try {
      const response = await api.forkSession(sourceSessionId, { beforeAnchorId: anchorId });
      const payload = await response.json();
      const forkedSessionId = payload?.data?.sessionId;
      if (!response.ok || typeof forkedSessionId !== 'string') {
        throw new Error(payload?.message || `HTTP ${response.status}`);
      }
      writeDraftText(forkedSessionId, message.content || '');
      onNavigateToSession?.(forkedSessionId);
    } catch (error) {
      console.error('Error forking session:', error);
    }
  }, [onNavigateToSession, selectedSession?.id]);

  const { scheduledMessages, schedule: scheduleMessage, cancel: cancelScheduledMessage, loadTriggerTimes } =
    useScheduledMessages(currentSessionId || selectedSession?.id || null, subscribe);

  /**
   * Hands the composer's current text to the server to send later, and clears
   * the box as a send would — the message has left the composer either way.
   */
  const handleScheduleMessage = useCallback(async (when: ScheduleWhen) => {
    const content = input.trim();
    if (!content) return;

    const scheduled = await scheduleMessage({
      content,
      when,
      options: { model: currentProviderModel, effort: currentProviderEffort, permissionMode },
    });
    if (scheduled) {
      setInput('');
    }
  }, [currentProviderEffort, currentProviderModel, input, permissionMode, scheduleMessage, setInput]);

  const permissionContextValue = useMemo(() => ({
    pendingPermissionRequests,
    handlePermissionDecision,
    planSessionId: selectedSession?.id || currentSessionId || null,
    revisePendingPlan,
  }), [pendingPermissionRequests, handlePermissionDecision, selectedSession?.id, currentSessionId, revisePendingPlan]);

  // Lets markdown image paths in the transcript resolve against this project.
  const markdownWorkspaceValue = useMemo(() => ({
    projectId: selectedProject?.projectId ?? null,
  }), [selectedProject?.projectId]);

  // Lets a workflow card fetch its agents' timelines for this session.
  const transcriptSessionValue = useMemo(() => ({ sessionId: currentSessionId }), [currentSessionId]);

  const remoteControlSessionId = currentSessionId || selectedSession?.id || null;
  const remoteControl = useRemoteControl(remoteControlSessionId);
  // A process that is up switches now; otherwise the next turn starts it. A chat
  // without a session is started on the spot.
  const handleToggleRemoteControl = useCallback(() => {
    if (!remoteControlSessionId) {
      void startRemoteControlChat();
      return;
    }
    const wanted = !remoteControl.wanted;
    setRemoteControlWanted(remoteControlSessionId, wanted);
    sendMessage({ type: 'chat.set-remote-control', sessionId: remoteControlSessionId, enabled: wanted });
  }, [remoteControl.wanted, remoteControlSessionId, sendMessage, startRemoteControlChat]);

  const cacheKeepalive = useCacheKeepalive(provider === 'claude' ? remoteControlSessionId : null);
  const handleToggleCacheKeepalive = useCallback(() => {
    if (!remoteControlSessionId || !cacheKeepalive) return;
    setCacheKeepalive(remoteControlSessionId, !cacheKeepalive.enabled).catch((error: unknown) => {
      console.error(error);
    });
  }, [cacheKeepalive, remoteControlSessionId]);

  // A composer pick becomes the default for new chats and, when a session is
  // open, is recorded against that session so reopening it restores this model.
  const handleSelectComposerModel = useCallback(async (model: string) => {
    try {
      await selectProviderModel(provider, model, currentSessionId || selectedSession?.id || null);
    } catch (error) {
      console.error('Error changing the active session model:', error);
    }
  }, [currentSessionId, provider, selectProviderModel, selectedSession?.id]);

  const handleSelectComposerEffort = useCallback(async (effort: string) => {
    try {
      await selectProviderEffort(provider, effort, currentSessionId || selectedSession?.id || null);
    } catch (error) {
      console.error('Error changing the active session reasoning effort:', error);
    }
  }, [currentSessionId, provider, selectProviderEffort, selectedSession?.id]);

  // Mirrors ChatComposer's own visibility check so the message pane can
  // reserve enough bottom space to keep the floating status tab from
  // overlapping the last message.
  const promptNavigation = usePromptNavigation({ chatMessages, scrollContainerRef, revealMessage, loadOlderUntilPrompt });

  // The agent whose transcript modal is open, and the session it belongs to, so switching chats closes it. Its row is
  // looked up on every render so a running agent's steps stream into the modal.
  const subagentSessionId = currentSessionId || selectedSession?.id || null;
  const [openedSubagent, setOpenedSubagent] = useState<{ sessionId: string | null; target: SubagentTarget } | null>(null);
  const openSubagent = useCallback((target: SubagentTarget) => setOpenedSubagent({ sessionId: subagentSessionId, target }), [subagentSessionId]);
  const closeSubagent = useCallback(() => setOpenedSubagent(null), []);
  const openSubagentTarget = openedSubagent?.sessionId === subagentSessionId ? openedSubagent.target : null;
  const runningTaskIds = useMemo(() => new Set((sessionActivity?.tasks ?? []).map((task) => task.taskId)), [sessionActivity?.tasks]);
  const loadedSubagentRow = openSubagentTarget ? findSubagentRow(chatMessages, openSubagentTarget) : null;
  const transcriptAgentId = readTranscriptAgentId(loadedSubagentRow, openSubagentTarget);
  const isTranscriptAgentRunning = transcriptAgentId !== null && (loadedSubagentRow
    ? readLatestSubagentStatus(loadedSubagentRow, chatMessages, runningTaskIds)
    : readAgentTaskStatus(transcriptAgentId, chatMessages, runningTaskIds)) === 'running';
  const subagentTranscript = useSubagentTranscriptRow(subagentSessionId, transcriptAgentId, isTranscriptAgentRunning);
  const openSubagentRow = loadedSubagentRow ? withTranscriptSteps(loadedSubagentRow, subagentTranscript.row) : subagentTranscript.row;
  const subagentView = openSubagentRow
    ? { row: openSubagentRow, status: readLatestSubagentStatus(openSubagentRow, chatMessages, runningTaskIds) }
    : transcriptAgentId ? { row: null, error: subagentTranscript.error } : null;

  const hasActivityIndicator = Boolean(sessionActivity && pendingPermissionRequests.length === 0);
  const singleFolderProviders = useSingleFolderProviders();

  const selectedProviderLabel =
    provider === 'cursor'
      ? t('messageTypes.cursor')
      : provider === 'codex'
        ? t('messageTypes.codex')
        : provider === 'opencode'
            ? t('messageTypes.opencode', { defaultValue: 'OpenCode' })
          : t('messageTypes.claude');

  // A provider without extra-folder support runs in the primary folder only;
  // the composer names that folder when the project has others it cannot see.
  const primaryOnlyFolderName = selectedProject
    && (selectedProject.additionalFolders?.length ?? 0) > 0
    && singleFolderProviders.has(provider)
    ? getFolderName(selectedProject.fullPath)
    : null;

  if (!selectedProject) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-center text-muted-foreground">
          <p className="text-sm">
            {t('projectSelection.startChatWithProvider', {
              provider: selectedProviderLabel,
              defaultValue: 'Select a project to start chatting with {{provider}}',
            })}
          </p>
        </div>
      </div>
    );
  }


  return (
    <PermissionContext.Provider value={permissionContextValue}>
    <SubagentViewerContext.Provider value={openSubagent}>
      <div ref={chatRootRef} className="flex h-full min-h-0 flex-col">
        <div className="relative flex min-h-0 flex-1 flex-col">
        {chatFind.isOpen && (
          <ChatFindBar
            inputRef={chatFind.inputRef}
            query={chatFind.query}
            onQueryChange={chatFind.setQuery}
            scope={chatFind.scope}
            onScopeChange={chatFind.setScope}
            matchCount={chatFind.matchCount}
            currentMatchNumber={chatFind.currentMatchNumber}
            isLoadingTranscript={chatFind.isLoadingTranscript}
            onNext={chatFind.goToNext}
            onPrevious={chatFind.goToPrevious}
            onClose={chatFind.close}
          />
        )}
        <MarkdownWorkspaceContext.Provider value={markdownWorkspaceValue}>
          <TranscriptSessionContext.Provider value={transcriptSessionValue}>
          <ExpandThinkingContext.Provider value={expandThinking}>
          <FindRevealContext.Provider value={chatFind.revealStore}>
            <ChatMessagesPane
              scrollContainerRef={scrollContainerRef}
              // Not redundant with the `scroll` listener. A first page is 20 rows,
              // tool results fold into their calls, and the "load earlier" link is
              // hidden while more pages exist — so a short transcript is often not
              // scrollable at all and never emits `scroll`. Wheel and touch are
              // then the only way to reach the top pager or the "load all" overlay.
              onWheel={handleScroll}
              onTouchMove={handleScroll}
              isLoadingSessionMessages={isLoadingSessionMessages}
              isProcessing={isProcessing}
              hasActivityIndicator={hasActivityIndicator}
              chatMessages={chatMessages}
              selectedSession={selectedSession}
              currentSessionId={currentSessionId}
              provider={provider}
              setProvider={setProvider}
              textareaRef={textareaRef}
              providerModels={providerModels}
              setProviderModel={setStoredProviderModel}
              providerModelCatalog={providerModelCatalog}
              providerModelActions={providerModelActions}
              providerModelsLoading={providerModelsLoading}
              tasksEnabled={tasksEnabled}
              isTaskMasterInstalled={isTaskMasterInstalled}
              onShowAllTasks={onShowAllTasks}
              setInput={setInput}
              noContext={provider === 'claude' && !remoteControlSessionId ? noContext : null}
              onNoContextChange={setNoContext}
              isLoadingMoreMessages={isLoadingMoreMessages}
              hasMoreMessages={hasMoreMessages}
              totalMessages={totalMessages}
              sessionMessagesCount={chatMessages.length}
              visibleMessageCount={visibleMessageCount}
              visibleMessages={visibleMessages}
              loadEarlierMessages={loadEarlierMessages}
              revealMessage={revealMessage}
              backgroundTasksSlot={backgroundTasksSlot}
              showBackgroundTasksStrip={showBackgroundTasksStrip}
              backgroundTasks={sessionActivity?.tasks}
              sendMessage={sendMessage}
              loadAllMessages={loadAllMessages}
              allMessagesLoaded={allMessagesLoaded}
              isLoadingAllMessages={isLoadingAllMessages}
              loadAllJustFinished={loadAllJustFinished}
              showLoadAllOverlay={showLoadAllOverlay}
              createDiff={createDiff}
              onFileOpen={onFileOpen}
              onShowSettings={onShowSettings}
              onGrantToolPermission={handleGrantToolPermission}
              showRawParameters={showRawParameters}
              showThinking={showThinking}
              selectedProject={selectedProject}
              // Editing replaces the turn and everything after it, so it is only
              // offered when the session is idle — a half-truncated transcript with
              // a live stream writing into it is not recoverable.
              onEditMessage={supportsMessageEditing && !isProcessing ? beginEditMessage : undefined}
              onForkFromMessage={supportsSessionForking ? handleForkFromMessage : undefined}
              onLoadFullTranscript={loadFullTranscript}
            />
          </FindRevealContext.Provider>
          </ExpandThinkingContext.Provider>
          </TranscriptSessionContext.Provider>
        </MarkdownWorkspaceContext.Provider>
        </div>

        <div className="relative flex-shrink-0">
          {isUserScrolledUp && chatMessages.length > 0 && (
            <div className="pointer-events-none absolute -top-11 left-0 right-0 z-20 flex justify-center">
              <button
                type="button"
                onClick={scrollToBottomAndReset}
                aria-label={t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
                className="pointer-events-auto flex h-8 w-8 items-center justify-center rounded-full border border-border/50 bg-card text-muted-foreground shadow-sm transition-all duration-200 hover:bg-accent hover:text-foreground"
                title={t('input.scrollToBottom', { defaultValue: 'Scroll to bottom' })}
              >
                <ArrowDownIcon className="h-4 w-4" aria-hidden />
              </button>
            </div>
          )}
          {promptNavigation.hasPrompts && (
            <div className="absolute -top-[4.75rem] right-8 z-20 flex flex-col gap-1">
              {([
                ['previousPrompt', 'Previous prompt', promptNavigation.goToPrevious, ChevronUpIcon],
                ['nextPrompt', 'Next prompt', promptNavigation.goToNext, ChevronDownIcon],
              ] as const).map(([key, fallback, onClick, Icon]) => (
                <button
                  key={key}
                  type="button"
                  onClick={onClick}
                  aria-label={t(`input.${key}`, { defaultValue: fallback })}
                  title={t(`input.${key}`, { defaultValue: fallback })}
                  className="flex h-8 w-8 items-center justify-center rounded-full border border-border/50 bg-card text-muted-foreground shadow-sm transition-colors duration-200 hover:bg-accent hover:text-foreground"
                >
                  <Icon className="h-4 w-4" aria-hidden />
                </button>
              ))}
            </div>
          )}

          <ChatComposer
          pendingPermissionRequests={pendingPermissionRequests}
          handlePermissionDecision={handlePermissionDecision}
          handleGrantToolPermission={handleGrantToolPermission}
          hasPendingPlan={pendingPlanRequest !== null}
          onBuildPlan={buildPendingPlan}
          activity={sessionActivity}
          isLoading={isProcessing}
          canAbortSession={canAbortSession}
          onAbortSession={handleAbortSession}
          isStoppingSession={isStoppingSession}
          stopByEscape={stopByEscape}
          permissionMode={permissionMode}
          availablePermissionModes={availablePermissionModes}
          onSelectPermissionMode={selectPermissionMode}
          providerLabel={selectedProviderLabel}
          primaryOnlyFolderName={primaryOnlyFolderName}
          effort={currentProviderEffort}
          availableEffortOptions={currentProviderEffortOptions}
          onSelectEffort={handleSelectComposerEffort}
          model={currentProviderModel}
          availableModelOptions={currentProviderModelOptions}
          onSelectModel={handleSelectComposerModel}
          modelsLoading={providerModelsLoading}
          tokenBudget={tokenBudget}
          onShowTokenUsage={showCostModal}
          onCompactConversation={provider === 'claude' && (selectedSession?.id || currentSessionId) ? compactConversation : undefined}
          isEditingSentMessage={Boolean(editingAnchorId)}
          onCancelEditMessage={cancelEditMessage}
          scheduledMessages={scheduledMessages}
          onScheduleMessage={handleScheduleMessage}
          onLoadScheduleTriggerTimes={loadTriggerTimes}
          onCancelScheduledMessage={cancelScheduledMessage}
          onToggleCommandMenu={handleToggleCommandMenu}
          remoteControl={provider === 'claude' ? remoteControl : null}
          onToggleRemoteControl={handleToggleRemoteControl}
          cacheKeepalive={cacheKeepalive}
          onToggleCacheKeepalive={handleToggleCacheKeepalive}
          expandThinking={showThinking && onToggleExpandThinking ? expandThinking : null}
          onToggleExpandThinking={onToggleExpandThinking}
          onSubmit={handleSubmit}
          isDragActive={isDragActive}
          queuedDraft={queuedDraft}
          backgroundSendPrompt={backgroundSendPrompt}
          onResolveBackgroundSendPrompt={resolveBackgroundSendPrompt}
          onEditQueuedDraft={editQueuedDraft}
          onDeleteQueuedDraft={deleteQueuedDraft}
          pendingSteers={pendingSteers}
          onSendPendingSteerNow={sendPendingSteerNow}
          onCancelPendingSteer={cancelPendingSteer}
          attachedFiles={attachedFiles}
          onRemoveAttachment={(index) =>
            setAttachedFiles((previous) =>
              previous.filter((_, currentIndex) => currentIndex !== index),
            )
          }
          onReplaceAttachment={(index, file) =>
            setAttachedFiles((previous) =>
              previous.map((current, currentIndex) => (currentIndex === index ? file : current)),
            )
          }
          attachmentRejections={attachmentRejections}
          onDismissAttachmentRejections={dismissAttachmentRejections}
          showFileDropdown={showFileDropdown}
          filteredFiles={filteredFiles}
          selectedFileIndex={selectedFileIndex}
          onSelectFile={selectFile}
          filteredCommands={filteredCommands}
          selectedCommandIndex={selectedCommandIndex}
          onCommandSelect={handleCommandSelect}
          onCloseCommandMenu={resetCommandMenuState}
          isCommandMenuOpen={showCommandMenu}
          frequentCommands={commandQuery ? [] : frequentCommands}
          getRootProps={getRootProps as (...args: unknown[]) => Record<string, unknown>}
          getInputProps={getInputProps as (...args: unknown[]) => Record<string, unknown>}
          openAttachmentPicker={openAttachmentPicker}
          inputHighlightRef={inputHighlightRef}
          renderInputWithMentions={renderInputWithMentions}
          textareaRef={textareaRef}
          input={input}
          onVoiceTranscript={handleVoiceTranscript}
          onInputChange={handleInputChange}
          onTextareaClick={handleTextareaClick}
          onTextareaKeyDown={handleKeyDown}
          onTextareaPaste={handlePaste}
          onTextareaScrollSync={syncInputOverlayScroll}
          onTextareaInput={handleTextareaInput}
          isInputFocused={isInputFocused}
          onInputFocusChange={handleInputFocusChange}
          placeholder={t('input.placeholder', { provider: selectedProviderLabel })}
          isTextareaExpanded={isTextareaExpanded}
          sendByCtrlEnter={sendByCtrlEnter}
        />
        </div>
      </div>

      <CommandResultModal
        payload={commandModalPayload}
        onClose={closeCommandModal}
        providerModelCatalog={providerModelCatalog}
        providerModelActions={providerModelActions}
        activeProvider={provider}
        activeProviderModel={currentProviderModel}
        currentSessionId={currentSessionId || selectedSession?.id || null}
        selectedProject={selectedProject}
        onSelectProviderModel={selectProviderModel}
      />

      <MarkdownWorkspaceContext.Provider value={markdownWorkspaceValue}>
        <ExpandThinkingContext.Provider value={expandThinking}>
          <SubagentTranscriptModal
            view={subagentView}
            onClose={closeSubagent}
            createDiff={createDiff}
            onFileOpen={onFileOpen}
            showRawParameters={showRawParameters}
            showThinking={showThinking}
            selectedProject={selectedProject}
            provider={provider}
          />
        </ExpandThinkingContext.Provider>
      </MarkdownWorkspaceContext.Provider>
    </SubagentViewerContext.Provider>
    </PermissionContext.Provider>
  );
}

export default React.memo(ChatInterface);
