import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ChangeEvent,
  ClipboardEvent,
  Dispatch,
  FormEvent,
  KeyboardEvent,
  MouseEvent,
  SetStateAction,
  TouchEvent,
} from 'react';
import { useDropzone } from 'react-dropzone';
import { useTranslation } from 'react-i18next';

import { api, ApiRequestError } from '@/shared/api';
import {
  MAX_CHAT_ATTACHMENT_COUNT,
  MAX_CHAT_ATTACHMENT_SIZE_BYTES,
  PROVIDER_PERMISSION_PREFERENCE_KEYS,
} from '@/shared/constants';
import { readUserPreference } from '@/shared/userSettings';
import type { AttachmentRejection, BackgroundSendChoice, BackgroundSendPrompt, CommandModalPayload, CostCommandData, HelpCommandData, MarkSessionProcessing, McpCommandData, ModelCommandData, QueuedDraft, SessionActivityMap, StatusCommandData,QueuedSendOptions,ChatAttachment,ChatMessage,PendingPermissionRequest,PermissionMode,SessionEstablishedContext,Project,ProjectSession,LLMProvider,SlashCommand } from '@/shared/types';
import { grantClaudeToolPermission } from '@/modules/chat/utils/chatPermissions';
import { uploadAttachmentFiles } from '@/modules/chat/utils/uploadAttachmentFiles';
import {
  appendQueuedMessage,
  clearQueuedMessage,
  hydrateChatDrafts,
  readDraftText,
  readQueuedMessage,
  subscribeToChatDrafts,
  writeDraftText,
} from '@/shared/chatDrafts';
import { escapeRegExp } from '@/modules/chat/utils/chatFormatting';
import {
  buildPlanApprovalNote,
  buildPlanRevisionMessage,
  isPlanRequest,
  readPlanCommentsForClaude,
} from '@/modules/chat/utils/planReview';
import { describeBackgroundTask, describeLiveTurnMismatch, findLiveTurnMismatch, ownBackgroundTasks } from '@/modules/chat/utils/backgroundTasks';
import type { LiveTurnMismatch } from '@/modules/chat/utils/backgroundTasks';
import {
  addPendingSteer,
  markPendingSteerCancelling,
  markPendingSteerInterrupting,
  onPendingSteerDeclined,
  usePendingSteers,
} from '@/modules/chat/utils/pendingSteers';
import { useFileMentions } from '@/modules/chat/hooks/useFileMentions';
import { useInputHistory } from '@/modules/chat/hooks/useInputHistory';
import { useSlashCommands } from '@/modules/chat/hooks/useSlashCommands';
import { readRemoteControlWanted, setRemoteControlWanted } from '@/modules/chat/utils/remoteControl';
import { writeSessionPermissionMode } from '@/modules/chat/utils/permissionModeStorage';

const NO_PERMISSION_REQUESTS: PendingPermissionRequest[] = [];
const NO_FILES: File[] = [];
const NO_PERMISSION_MODES: PermissionMode[] = [];

type UseChatComposerStateArgs = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  provider: LLMProvider;
  permissionMode: PermissionMode | string;
  cyclePermissionMode: () => void;
  resolvePermissionModeForProvider: (provider: LLMProvider, requestedMode: PermissionMode | string) => PermissionMode;
  /**
   * Model every send and command carries: the open session's model when there
   * is one, otherwise the user's per-provider selection.
   */
  currentProviderModel: string;
  currentProviderEffort: string;
  isLoading: boolean;
  processingSessions?: SessionActivityMap;
  canAbortSession: boolean;
  tokenBudget: Record<string, unknown> | null;
  sendMessage: (message: unknown) => void;
  sendByCtrlEnter?: boolean;
  stopByEscape?: boolean;
  onSessionProcessing?: MarkSessionProcessing;
  /**
   * Invoked with the freshly allocated session id when the user sends the
   * first message of a brand-new conversation. The backend allocates the id
   * via POST /api/providers/sessions BEFORE the websocket send, so the id is
   * stable for the conversation's whole lifetime — the consumer navigates to
   * /session/:id and records it as the current session.
   */
  onSessionEstablished?: (sessionId: string, context: SessionEstablishedContext) => void;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  scrollToBottom: () => void;
  addMessage: (msg: ChatMessage) => void;
  setIsUserScrolledUp: (isScrolledUp: boolean) => void;
  pendingPermissionRequests?: PendingPermissionRequest[];
  setPendingPermissionRequests: Dispatch<SetStateAction<PendingPermissionRequest[]>>;
  // The modes a plan can be built in, and how to switch to one; without them a plan builds in the current mode.
  availablePermissionModes?: PermissionMode[];
  selectPermissionMode?: (mode: PermissionMode, options?: { applyToLiveTurn?: boolean }) => void;
};

type MentionableFile = {
  name: string;
  path: string;
};

type CommandExecutionResult = {
  type: 'builtin' | 'custom';
  action?: string;
  data?: any;
  content?: string;
  hasBashCommands?: boolean;
  hasFileIncludes?: boolean;
};





type SubmitOptions = {
  /**
   * Send the text as a chat message even when it starts with "/" (or is
   * "help"). Set only for the re-submit of a custom command's expanded body:
   * like the Claude Code CLI, that body is never read as a command again, so a
   * body that opens with its own or another command's name cannot loop or
   * run that command instead of being sent.
   */
  skipCommandInterception?: boolean;
  /** The text did not come from the composer, so what the user is typing there stays. */
  leaveComposer?: boolean;
};

const COMPACT_COMMAND = '/compact';

const createFakeSubmitEvent = () => {
  return { preventDefault: () => undefined } as unknown as FormEvent<HTMLFormElement>;
};


/**
 * A v4 UUID for a steered message or attachment upload request. The id becomes the message's transcript
 * uuid, so it must be a real one. `crypto.randomUUID` only exists in secure
 * contexts, and the app is often opened over plain http on a LAN address
 * (a phone on the same network), so this falls back to `getRandomValues`.
 */
const createSteerMessageId = (): string => {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const isImageAttachment = (attachment: ChatAttachment) => {
  if (attachment.mimeType?.startsWith('image/')) return true;
  return /\.(gif|jpe?g|png|svg|webp)$/i.test(attachment.path || attachment.name || '');
};

const restoreQueuedDraft = (sessionKey: string): QueuedDraft | null => {
  const saved = readQueuedMessage(sessionKey);
  return saved
    ? {
        content: saved.content,
        attachments: [],
        uploadedAttachments: saved.attachments ?? saved.images,
        options: saved.options,
      }
    : null;
};

// Whether the card already shows this stored queued message. Send options are
// not compared: the card does not show them.
const showsQueuedMessage = (card: QueuedDraft, stored: QueuedDraft): boolean => (
  card.content === stored.content
  && JSON.stringify(card.uploadedAttachments ?? []) === JSON.stringify(stored.uploadedAttachments ?? [])
);

// Whether a stored queued message is the card's message with more added after
// it (by this tab or another one), rather than a different message: only then
// do the card's browser files still belong to it. A card holds browser files
// only for attachments it uploaded, and every upload gets its own descriptor,
// so the stored message must start with the card's descriptors.
const extendsQueuedMessage = (card: QueuedDraft, stored: QueuedDraft): boolean => {
  const cardUploads = card.uploadedAttachments ?? [];
  const storedUploads = stored.uploadedAttachments ?? [];
  return JSON.stringify(storedUploads.slice(0, cardUploads.length)) === JSON.stringify(cardUploads);
};

const getNotificationSessionSummary = (
  selectedSession: ProjectSession | null,
  fallbackInput: string,
): string | null => {
  const sessionSummary = selectedSession?.summary || selectedSession?.name || selectedSession?.title;
  if (typeof sessionSummary === 'string' && sessionSummary.trim()) {
    const normalized = sessionSummary.replace(/\s+/g, ' ').trim();
    return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
  }

  const normalizedFallback = fallbackInput.replace(/\s+/g, ' ').trim();
  if (!normalizedFallback) {
    return null;
  }

  return normalizedFallback.length > 80 ? `${normalizedFallback.slice(0, 77)}...` : normalizedFallback;
};

/**
 * Enter that CONFIRMS an IME candidate must not also submit.
 *
 * `event.isComposing` alone is not enough: Safari fires `compositionend` BEFORE the confirming
 * Enter's `keydown`, so the flag is already `false` by the time the handler runs. Chrome and
 * Firefox fire it after, which is why the naive guard looks correct on those two and the bug
 * reads as Safari-only. A tight window after `compositionend` covers it — that sequence is
 * synchronous (microseconds), while a human pressing Enter a second time takes >= 100ms and
 * never lands inside it.
 */
const SAFARI_IME_RACE_WINDOW_MS = 30;

/**
 * A phone or tablet types through an on-screen keyboard: its return key is
 * labelled "new line", and Shift+Enter — the desktop combination for a newline
 * in Enter-to-send mode — cannot be typed on it at all. `(pointer: coarse)`
 * marks exactly those primary inputs; a touch laptop keeps its fine primary
 * pointer and with it the desktop Enter behaviour.
 */
function isSoftKeyboardEnvironment(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(pointer: coarse)').matches;
}

/** The composer's input state machine — text, drafts, sending, queueing and the keyboard handling around them; used by ChatInterface. */
export function useChatComposerState({
  selectedProject,
  selectedSession,
  currentSessionId,
  provider,
  permissionMode,
  cyclePermissionMode,
  resolvePermissionModeForProvider,
  currentProviderModel,
  currentProviderEffort,
  isLoading,
  processingSessions,
  canAbortSession,
  tokenBudget,
  sendMessage,
  sendByCtrlEnter,
  stopByEscape,
  onSessionProcessing,
  onSessionEstablished,
  onFileOpen,
  onShowSettings,
  scrollToBottom,
  addMessage,
  setIsUserScrolledUp,
  pendingPermissionRequests = NO_PERMISSION_REQUESTS,
  setPendingPermissionRequests,
  availablePermissionModes = NO_PERMISSION_MODES,
  selectPermissionMode,
}: UseChatComposerStateArgs) {
  const { t } = useTranslation('chat');
  // The composer text together with the chat scope it belongs to. They are one
  // state rather than a value plus a ref because they have to move in lockstep:
  // on a session switch there is one commit where the scope has already changed
  // while the text has not, and anything that persisted the text in that commit
  // would write the previous session's message into the new session's draft.
  // A ref cannot express this — React evaluates a state updater eagerly, so a
  // ref set inside one is already ahead by the time the effects run.
  //
  // Restored synchronously from the draft mirror so a reload shows what was
  // being typed on the first paint rather than after the drafts request lands.
  /**
   * The already-sent message the composer is currently replacing, or null.
   *
   * Holds the anchor rather than the message, because that is all the send
   * needs and it keeps a stale message object from being captured while the
   * transcript refreshes underneath the composer.
   */
  const [editingAnchorId, setEditingAnchorId] = useState<string | null>(null);

  const [inputState, setInputState] = useState<{ scope: string | null; value: string }>(() => {
    if (typeof window === 'undefined') {
      return { scope: null, value: '' };
    }
    const initialScope = selectedSession?.id || currentSessionId
      || (selectedProject ? `project:${selectedProject.projectId}` : null);
    return {
      scope: initialScope,
      value: initialScope ? readDraftText(initialScope) : '',
    };
  });
  const input = inputState.value;
  // Attached files per chat scope, like the text drafts. Browser File objects cannot be
  // stored, so these live only as long as the page.
  const [attachedFilesByScope, setAttachedFilesByScope] = useState<ReadonlyMap<string, File[]>>(() => new Map());
  // Files the latest attach attempt refused. They never become attachments, so
  // the composer lists them in their own notice; without it a refused file just
  // vanishes from a multi-file pick.
  const [attachmentRejections, setAttachmentRejections] = useState<AttachmentRejection[]>([]);
  const [isTextareaExpanded, setIsTextareaExpanded] = useState(false);
  // The project whose next new chat starts without context, so the switch is off in every other project.
  // The server stores the choice on the session it creates.
  const [noContextProjectId, setNoContextProjectId] = useState<string | null>(null);
  const [commandModalPayload, setCommandModalPayload] = useState<CommandModalPayload | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const inputHighlightRef = useRef<HTMLDivElement>(null);
  const textareaLineHeightRef = useRef<number | null>(null);
  const lastAutosizedInputRef = useRef<string | null>(null);
  const handleSubmitRef = useRef<
    ((
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: QueuedDraft,
      submitOptions?: SubmitOptions,
    ) => Promise<void>) | null
  >(null);
  const inputValueRef = useRef(input);
  const selectedProjectId = selectedProject?.projectId;
  const noContext = noContextProjectId !== null && noContextProjectId === selectedProjectId;
  const setNoContext = useCallback((enabled: boolean) => {
    setNoContextProjectId(enabled ? selectedProjectId ?? null : null);
  }, [selectedProjectId]);
  // Prefer the stable backend-allocated id (selectedSession.id) but fall back
  // to currentSessionId for a just-established session that hasn't been
  // handed back to the parent's `selectedSession` prop yet.
  const sessionKey = selectedSession?.id || currentSessionId || null;
  // The chat scope a draft belongs to: the open session, or the project for a
  // chat that has not been sent yet and so has no session id. Drafts used to be
  // keyed by project alone, so every session in a project shared one draft.
  const draftScope = sessionKey ?? (selectedProjectId ? `project:${selectedProjectId}` : null);
  const draftScopeRef = useRef(draftScope);
  draftScopeRef.current = draftScope;
  const attachedFiles = attachedFilesByScope.get(draftScope ?? '') ?? NO_FILES;

  const updateAttachedFilesIn = useCallback((scope: string, next: SetStateAction<File[]>) => {
    setAttachedFilesByScope((previous) => {
      const current = previous.get(scope) ?? NO_FILES;
      const files = typeof next === 'function' ? next(current) : next;
      if (files === current) {
        return previous;
      }
      const updated = new Map(previous);
      if (files.length > 0) {
        updated.set(scope, files);
      } else {
        updated.delete(scope);
      }
      return updated;
    });
  }, []);

  // Acts on the chat open at call time, not at render time.
  const setAttachedFiles = useCallback<Dispatch<SetStateAction<File[]>>>((next) => {
    updateAttachedFilesIn(draftScopeRef.current ?? '', next);
  }, [updateAttachedFilesIn]);

  // A message that went out takes its files out of whichever chat holds them by now.
  const removeAttachedFiles = useCallback((sent: File[]) => {
    if (sent.length === 0) {
      return;
    }
    setAttachedFilesByScope((previous) => {
      const updated = new Map<string, File[]>();
      for (const [scope, files] of previous) {
        const kept = files.filter((file) => !sent.includes(file));
        if (kept.length > 0) {
          updated.set(scope, kept.length === files.length ? files : kept);
        }
      }
      return updated;
    });
  }, []);
  // Composition is tracked on `window` in the capture phase rather than on the textarea, so a
  // composition that starts in one field and ends after focus moves still closes cleanly.
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);

  useEffect(() => {
    const onStart = () => {
      isComposingRef.current = true;
    };
    const onEnd = () => {
      isComposingRef.current = false;
      lastCompositionEndAtRef.current = performance.now();
    };
    // `blur` does not bubble, but a capture-phase listener on `window` still sees it on the way
    // down — otherwise a composition abandoned by clicking away would stay open forever.
    const onBlur = () => {
      isComposingRef.current = false;
    };
    window.addEventListener('compositionstart', onStart, true);
    window.addEventListener('compositionend', onEnd, true);
    window.addEventListener('blur', onBlur, true);
    return () => {
      window.removeEventListener('compositionstart', onStart, true);
      window.removeEventListener('compositionend', onEnd, true);
      window.removeEventListener('blur', onBlur, true);
    };
  }, []);

  const setInput = useCallback<Dispatch<SetStateAction<string>>>((next) => {
    setInputState((previous) => ({
      scope: draftScopeRef.current,
      value: typeof next === 'function' ? next(previous.value) : next,
    }));
  }, []);
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;

  // Recall writes go through the same pair of stores a send reads: the state
  // (for the render) and inputValueRef (so an immediate Enter submits the
  // recalled text, not a stale value).
  const setInputFromHistory = useCallback((value: string) => {
    setInput(value);
    inputValueRef.current = value;
  }, [setInput]);
  const { recordSentMessage, handleHistoryKeyDown } = useInputHistory({
    setInput: setInputFromHistory,
    textareaRef,
    scope: draftScope,
  });

  const [queuedDraft, setQueuedDraft] = useState<QueuedDraft | null>(() => {
    if (typeof window === 'undefined' || !sessionKey) {
      return null;
    }
    return restoreQueuedDraft(sessionKey);
  });
  // Which session the in-memory `queuedDraft` belongs to, so editing or
  // deleting the card clears that session's queued message. On a session
  // switch there is one commit where `sessionKey` already points at the new
  // session while `queuedDraft` still holds the old session's draft.
  const queuedDraftSessionRef = useRef<string | null>(sessionKey);
  // The session a message sent mid-turn goes into.
  const steerSessionId = selectedSession?.id || currentSessionId || null;

  const handleBuiltInCommand = useCallback(
    (result: CommandExecutionResult) => {
      const { action, data } = result;
      switch (action) {
        case 'help':
          setCommandModalPayload({
            kind: 'help',
            data: (data || {}) as HelpCommandData,
          });
          break;

        case 'models':
          setCommandModalPayload({
            kind: 'models',
            data: (data || {}) as ModelCommandData,
          });
          break;

        case 'cost': {
          setCommandModalPayload({
            kind: 'cost',
            data: (data || {}) as CostCommandData,
          });
          break;
        }

        case 'status': {
          setCommandModalPayload({
            kind: 'status',
            data: (data || {}) as StatusCommandData,
          });
          break;
        }

        case 'mcp':
          setCommandModalPayload({
            kind: 'mcp',
            data: (data || {}) as McpCommandData,
          });
          break;

        case 'memory':
          if (data.error) {
            addMessage({
              type: 'assistant',
              content: `Warning: ${data.message}`,
              timestamp: Date.now(),
            });
          } else {
            addMessage({
              type: 'assistant',
              content: `${data.message}\n\nPath: \`${data.path}\``,
              timestamp: Date.now(),
            });
            if (data.exists && onFileOpen) {
              onFileOpen(data.path);
            }
          }
          break;

        case 'config':
          onShowSettings?.();
          break;

        default:
          console.warn('Unknown built-in command action:', action);
      }
    },
    [onFileOpen, onShowSettings, addMessage],
  );

  const closeCommandModal = useCallback(() => {
    setCommandModalPayload(null);
  }, []);

  const handleCustomCommand = useCallback(async (result: CommandExecutionResult) => {
    const { content, hasBashCommands } = result;

    if (hasBashCommands) {
      const confirmed = window.confirm(
        'This command contains bash commands that will be executed. Do you want to proceed?',
      );
      if (!confirmed) {
        addMessage({
          type: 'assistant',
          content: 'Command execution cancelled',
          timestamp: Date.now(),
        });
        return;
      }
    }

    const commandContent = content || '';
    setInput(commandContent);
    inputValueRef.current = commandContent;

    // Defer submit to next tick so the command text is reflected in UI before dispatching.
    // The expanded body is the message itself: it skips slash-command interception.
    setTimeout(() => {
      if (handleSubmitRef.current) {
        handleSubmitRef.current(createFakeSubmitEvent(), undefined, { skipCommandInterception: true });
      }
    }, 0);
  }, [addMessage]);

  const executeCommand = useCallback(
    async (command: SlashCommand, rawInput?: string, options?: { preserveInput?: boolean }) => {
      if (!command || !selectedProject) {
        return;
      }

      try {
        const effectiveInput = rawInput ?? input;
        // Everything typed after the command name is its argument text, line
        // breaks included (`[\s\S]`, unlike `.`), trimmed as the Claude Code CLI
        // does. `$ARGUMENTS` gets it verbatim; `$1`, `$2`, … get its tokens.
        // The name must open the input and end at whitespace or the end: a pick
        // from the slash menu passes the whole composer, where the name may
        // appear later or inside a longer word ("see /echo2 …" has no arguments).
        const commandMatch = effectiveInput
          .trimStart()
          .match(new RegExp(`^${escapeRegExp(command.name)}(?=\\s|$)([\\s\\S]*)`));
        const rawArgs = commandMatch ? commandMatch[1].trim() : '';
        const args = rawArgs ? rawArgs.split(/\s+/) : [];

        // The `/api/commands/execute` context sends `projectId` now instead of
        // a folder-derived project name; the path is still included verbatim.
        const context = {
          projectPath: selectedProject.fullPath || selectedProject.path,
          projectId: selectedProject.projectId,
          sessionId: currentSessionId || selectedSession?.id || null,
          provider,
          model: currentProviderModel,
          tokenUsage: tokenBudget,
        };

        const response = await api.commands.execute({
          commandName: command.name,
          commandPath: command.path,
          args,
          rawArgs,
          context,
        });

        if (!response.ok) {
          let errorMessage = `Failed to execute command (${response.status})`;
          try {
            const errorData = await response.json();
            errorMessage = errorData?.message || errorData?.error || errorMessage;
          } catch {
            // Ignore JSON parse failures and use fallback message.
          }
          throw new Error(errorMessage);
        }

        const result = (await response.json()) as CommandExecutionResult;
        if (result.type === 'builtin') {
          handleBuiltInCommand(result);
          if (!options?.preserveInput) {
            setInput('');
            inputValueRef.current = '';
          }
        } else if (result.type === 'custom') {
          await handleCustomCommand(result);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.error('Error executing command:', error);
        addMessage({
          type: 'assistant',
          content: `Error executing command: ${message}`,
          timestamp: Date.now(),
        });
      }
    },
    [
      currentProviderModel,
      currentSessionId,
      handleBuiltInCommand,
      handleCustomCommand,
      input,
      provider,
      selectedProject,
      selectedSession?.id,
      addMessage,
      tokenBudget,
    ],
  );

  const showCostModal = useCallback(() => {
    executeCommand(
      {
        name: '/cost',
        description: 'Display token usage information',
        namespace: 'builtin',
        metadata: { type: 'builtin' },
      } as SlashCommand,
      '/cost',
      { preserveInput: true },
    );
  }, [executeCommand]);

  const {
    slashCommands,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    handleCommandInputChange,
    handleCommandMenuKeyDown,
  } = useSlashCommands({
    selectedProject,
    provider,
    input,
    setInput,
    textareaRef,
    onExecuteCommand: executeCommand,
  });

  const {
    showFileDropdown,
    filteredFiles,
    selectedFileIndex,
    renderInputWithMentions,
    selectFile,
    setCursorPosition,
    handleFileMentionsKeyDown,
  } = useFileMentions({
    selectedProject,
    sessionId: selectedSession?.id ?? null,
    input,
    setInput,
    textareaRef,
  });

  const syncInputOverlayScroll = useCallback((target: HTMLTextAreaElement) => {
    if (!inputHighlightRef.current || !target) {
      return;
    }
    inputHighlightRef.current.scrollTop = target.scrollTop;
    inputHighlightRef.current.scrollLeft = target.scrollLeft;
  }, []);

  const resizeTextarea = useCallback((target: HTMLTextAreaElement) => {
    // Collapsing the textarea to measure it would shrink the composer for one forced layout, which grows the
    // transcript above it and clamps its scroll position up; holding the body's height keeps the transcript still.
    const body = target.parentElement;
    if (body) body.style.height = `${body.offsetHeight}px`;
    target.style.height = 'auto';
    const nextHeight = Math.max(22, target.scrollHeight);
    target.style.height = `${nextHeight}px`;
    if (body) body.style.height = '';

    let lineHeight = textareaLineHeightRef.current;
    if (!lineHeight) {
      lineHeight = parseInt(window.getComputedStyle(target).lineHeight);
      textareaLineHeightRef.current = Number.isFinite(lineHeight) ? lineHeight : 24;
    }

    const expanded = nextHeight > (textareaLineHeightRef.current || 24) * 2;
    setIsTextareaExpanded((previous) => previous === expanded ? previous : expanded);
    lastAutosizedInputRef.current = target.value;
  }, []);

  // Picker, drag-and-drop and paste all come through here, so the size and count
  // limits are checked in one place and every refused file is reported. Each
  // attempt replaces the notice, so it always describes the latest one.
  const handleAttachmentFiles = useCallback((files: File[]) => {
    const accepted: File[] = [];
    const rejections: AttachmentRejection[] = [];
    let freeSlots = Math.max(0, MAX_CHAT_ATTACHMENT_COUNT - attachedFiles.length);

    files.forEach((file) => {
      if (!file || typeof file !== 'object') {
        console.warn('Invalid file object:', file);
        return;
      }
      const fileName = file.name || 'Unknown file';
      if (file.size > MAX_CHAT_ATTACHMENT_SIZE_BYTES) {
        rejections.push({ fileName, reason: 'too-large' });
        return;
      }
      if (freeSlots === 0) {
        rejections.push({ fileName, reason: 'too-many' });
        return;
      }
      freeSlots -= 1;
      accepted.push(file);
    });

    setAttachmentRejections(rejections);
    if (accepted.length > 0) {
      setAttachedFiles((previous) => [...previous, ...accepted]);
    }
  }, [attachedFiles]);

  const dismissAttachmentRejections = useCallback(() => {
    setAttachmentRejections([]);
  }, []);

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const items = Array.from(event.clipboardData.items);

      // One call for the whole paste: the free-slot count is read once per call,
      // so attaching the images one by one would let a paste overfill the composer.
      const pastedImages = items
        .filter((item) => item.type.startsWith('image/'))
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null);
      if (pastedImages.length > 0) {
        handleAttachmentFiles(pastedImages);
        return;
      }

      if (items.length === 0 && event.clipboardData.files.length > 0) {
        const files = Array.from(event.clipboardData.files);
        const imageFiles = files.filter((file) => file.type.startsWith('image/'));
        if (imageFiles.length > 0) {
          handleAttachmentFiles(imageFiles);
        }
      }
    },
    [handleAttachmentFiles],
  );

  // No `maxSize` / `maxFiles` here: react-dropzone would set those files aside
  // before `onDrop` (and `maxFiles` refuses the whole drop, not just the extra
  // files), so `handleAttachmentFiles` applies both limits itself and reports them.
  const { getRootProps, getInputProps, isDragActive, open } = useDropzone({
    onDrop: (acceptedFiles) => handleAttachmentFiles(acceptedFiles),
    noClick: true,
    noKeyboard: true,
  });

  // Snapshot of everything `chat.send` needs beyond the text itself. Built at
  // send time for immediate sends and at queue time for queued ones, so a
  // queued message keeps the provider settings it was composed under even if
  // it is later dispatched outside this composer (app-level auto-send).
  const buildSendOptions = useCallback((currentInput: string): QueuedSendOptions => {
    const getToolsSettings = () => readUserPreference(
      PROVIDER_PERMISSION_PREFERENCE_KEYS[provider],
      {
        allowedTools: [],
        disallowedTools: [],
        skipPermissions: false,
      },
    );

    const toolsSettings = getToolsSettings();

    return {
      model: currentProviderModel,
      effort: currentProviderEffort,
      permissionMode: resolvePermissionModeForProvider(provider, permissionMode),
      toolsSettings,
      skipPermissions: toolsSettings?.skipPermissions || false,
      sessionSummary: getNotificationSessionSummary(selectedSession, currentInput),
      // Started by the server when this turn launches the chat's process.
      ...(provider === 'claude' && readRemoteControlWanted(selectedSession?.id ?? null) ? { remoteControl: true } : {}),
    };
  }, [
    currentProviderEffort,
    currentProviderModel,
    permissionMode,
    provider,
    resolvePermissionModeForProvider,
    selectedSession,
  ]);

  // Read at send time through a ref: the map changes on every poll, and a
  // submit handler rebuilt that often would re-render the whole composer.
  const processingSessionsRef = useRef(processingSessions);
  useEffect(() => {
    processingSessionsRef.current = processingSessions;
  }, [processingSessions]);

  // Sending over background work asks first. The dialog is rendered by the
  // composer; the submit awaits the user's choice through this resolver.
  const [backgroundSendPrompt, setBackgroundSendPrompt] = useState<BackgroundSendPrompt | null>(null);
  const backgroundSendResolverRef = useRef<((choice: BackgroundSendChoice) => void) | null>(null);

  const askBeforeSendingOverBackgroundWork = useCallback(
    (work: string[], reason: string) => new Promise<BackgroundSendChoice>((resolve) => {
      // Only one prompt at a time: a stale one is answered "cancel".
      backgroundSendResolverRef.current?.('cancel');
      backgroundSendResolverRef.current = resolve;
      setBackgroundSendPrompt({ work, reason });
    }),
    [],
  );

  const resolveBackgroundSendPrompt = useCallback((choice: BackgroundSendChoice) => {
    const resolve = backgroundSendResolverRef.current;
    backgroundSendResolverRef.current = null;
    setBackgroundSendPrompt(null);
    resolve?.(choice);
  }, []);

  // An unmounted composer cannot answer; let the pending submit finish.
  useEffect(() => () => {
    backgroundSendResolverRef.current?.('cancel');
    backgroundSendResolverRef.current = null;
  }, []);

  // Persist a message to send "when this finishes" and show it as the queued
  // card. Used while a turn is in flight and when the user chooses to queue
  // behind background work. Attachments must already be uploaded.
  //
  // A session has one queued turn. A message queued while another is still
  // waiting is added after it rather than replacing it, so a burst of
  // follow-ups all reach the provider, in order, as that turn. The server
  // does the append against what it has stored, and the card shows what it
  // returns: exactly what will be sent.
  //
  // The composer empties when the message is taken, as it does for a direct
  // send, not when the server answers: what the user types during that round
  // trip is the next follow-up and must not be erased with this one. If the
  // server refuses the message, it goes back into the composer, in front of
  // anything typed since, and the composer says so, rather than showing a card
  // nothing will send.
  //
  // `fromComposer: false` queues a message that already left the composer (a
  // mid-turn message the server could not take), so the composer is left as it is.
  const queueMessage = useCallback(
    async (durableDraft: QueuedDraft, queuedSessionKey: string | null, { fromComposer = true } = {}) => {
      const queuedFromOpenComposer = fromComposer
        && (!queuedSessionKey || sessionKeyRef.current === queuedSessionKey);
      if (fromComposer) {
        removeAttachedFiles(durableDraft.attachments);
      }
      if (queuedFromOpenComposer) {
        setInput('');
        inputValueRef.current = '';
        setAttachmentRejections([]);
        resetCommandMenuState();
        setIsTextareaExpanded(false);
        if (textareaRef.current) {
          textareaRef.current.style.height = 'auto';
        }
        if (draftScopeRef.current) {
          writeDraftText(draftScopeRef.current, '');
        }
      } else if (queuedSessionKey && readDraftText(queuedSessionKey) === durableDraft.content) {
        // The user changed sessions during the upload. The composer they left
        // still holds the text as its draft: clear it, or going back and
        // pressing Enter would queue the same message a second time.
        writeDraftText(queuedSessionKey, '');
      }

      let queuedCard = durableDraft;
      let appendedToEarlierMessage = false;
      if (queuedSessionKey) {
        try {
          const { queuedMessage, appended } = await appendQueuedMessage(queuedSessionKey, {
            content: durableDraft.content,
            options: durableDraft.options,
            attachments: durableDraft.uploadedAttachments,
          });
          appendedToEarlierMessage = appended;
          queuedCard = {
            content: queuedMessage.content,
            attachments: durableDraft.attachments,
            uploadedAttachments: queuedMessage.attachments,
            options: queuedMessage.options,
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('Failed to queue message:', error);
          addMessage({
            type: 'error',
            // A slash command is refused by design, and the reason is said in
            // the user's language; any other failure shows the server's text.
            content: error instanceof ApiRequestError && error.code === 'QUEUED_MESSAGE_NOT_COMBINABLE'
              ? t('input.queue.notCombinable')
              : `Failed to queue message: ${message}`,
            timestamp: new Date(),
          });
          const withTypedSince = (typedSince: string) => (
            [durableDraft.content, typedSince].filter((part) => part.trim()).join('\n\n')
          );
          // The message's files go back to the chat it was queued for, open or not.
          updateAttachedFilesIn(queuedSessionKey, (current) => [...durableDraft.attachments, ...current]);
          if (sessionKeyRef.current === queuedSessionKey) {
            const restored = withTypedSince(inputValueRef.current);
            setInput(restored);
            inputValueRef.current = restored;
            if (draftScopeRef.current) {
              writeDraftText(draftScopeRef.current, restored);
            }
          } else {
            writeDraftText(queuedSessionKey, withTypedSince(readDraftText(queuedSessionKey)));
          }
          return;
        }
      }

      // Recorded under the session the message was queued FOR, and before
      // the session-switch return below — the queued text must be
      // recallable even when it dispatches without this composer.
      recordSentMessage(durableDraft.content, queuedSessionKey);

      // The server owns dispatch after persistence. If the user changed
      // sessions meanwhile, the durable record is already enough; do not
      // attach its UI card to the newly opened composer.
      if (queuedSessionKey && sessionKeyRef.current !== queuedSessionKey) {
        return;
      }

      queuedDraftSessionRef.current = queuedSessionKey;
      // The browser files of the messages queued before this one stay with
      // the card, so editing it brings all of them back into the composer;
      // not when the earlier one was already sent and this one queued alone.
      setQueuedDraft((previous) => ({
        ...queuedCard,
        attachments: appendedToEarlierMessage && previous && extendsQueuedMessage(previous, queuedCard)
          ? [...previous.attachments, ...queuedCard.attachments]
          : queuedCard.attachments,
      }));
    },
    [addMessage, recordSentMessage, removeAttachedFiles, resetCommandMenuState, setInput, t, updateAttachedFilesIn],
  );

  // Empties the composer and its saved draft once a message has gone out. The upload and
  // session allocation before that can outlast a chat switch, so `scope` is the chat the
  // message was typed in, and the chat open by then keeps its text.
  const clearComposerAfterSend = useCallback(
    (scope: string | null, targetSessionId: string | null, text: string, sentAttachments: File[]) => {
      removeAttachedFiles(sentAttachments);
      // A brand-new chat moves from its project scope to its allocated session id meanwhile.
      const stillOpen = draftScopeRef.current === scope || (!!targetSessionId && draftScopeRef.current === targetSessionId);
      if (!stillOpen) {
        // The chat left keeps text the user went back and edited during the upload.
        if (scope && readDraftText(scope) === text) {
          writeDraftText(scope, '');
        }
        return;
      }
      if (scope) {
        writeDraftText(scope, '');
      }
      setInput('');
      inputValueRef.current = '';
      resetCommandMenuState();
      setAttachmentRejections([]);
      setIsTextareaExpanded(false);

      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto';
      }
    },
    [removeAttachedFiles, resetCommandMenuState, setInput],
  );

  const handlePermissionDecision = useCallback(
    (
      requestIds: string | string[],
      decision: { allow?: boolean; message?: string; rememberEntry?: string | null; updatedInput?: unknown; permissionMode?: PermissionMode },
    ) => {
      const ids = Array.isArray(requestIds) ? requestIds : [requestIds];
      const validIds = ids.filter(Boolean);
      if (validIds.length === 0) {
        return;
      }

      validIds.forEach((requestId) => {
        sendMessage({
          type: 'chat.permission-response',
          requestId,
          allow: Boolean(decision?.allow),
          updatedInput: decision?.updatedInput,
          message: decision?.message,
          rememberEntry: decision?.rememberEntry,
          permissionMode: decision?.permissionMode,
        });
      });

      setPendingPermissionRequests((previous) =>
        previous.filter((request) => !validIds.includes(request.requestId)),
      );
    },
    [sendMessage, setPendingPermissionRequests],
  );

  const pendingPlanRequest = useMemo(
    () => pendingPermissionRequests.find(isPlanRequest) ?? null,
    [pendingPermissionRequests],
  );

  // A message for the running turn that did not come from the composer box; it shows as pending until Claude reads it.
  const sendSteerNote = useCallback((content: string) => {
    if (!steerSessionId) throw new Error('Cannot send a message mid-turn without a session');
    const options = buildSendOptions(content);
    const steerId = createSteerMessageId();
    addPendingSteer({
      steerId,
      sessionId: steerSessionId,
      content,
      attachmentCount: 0,
      resend: { content, attachments: [], uploadedAttachments: [], options },
    });
    sendMessage({ type: 'chat.steer', sessionId: steerSessionId, steerId, content, options: { ...options, attachments: [] } });
  }, [buildSendOptions, sendMessage, steerSessionId]);

  const reportPlanCommentsError = useCallback((error: unknown) => {
    addMessage({
      type: 'error',
      content: `Could not read the plan comments: ${error instanceof Error ? error.message : String(error)}`,
      timestamp: new Date(),
    });
  }, [addMessage]);

  /** Sends the pending plan back for revision with the user's reply and the comments waiting for Claude. */
  const revisePendingPlan = useCallback(async (reply: string): Promise<boolean> => {
    if (!pendingPlanRequest) return false;
    let comments: string;
    try {
      comments = await readPlanCommentsForClaude(steerSessionId);
    } catch (error) {
      reportPlanCommentsError(error);
      return false;
    }
    handlePermissionDecision(pendingPlanRequest.requestId, { allow: false, message: buildPlanRevisionMessage(reply, comments) });
    return true;
  }, [handlePermissionDecision, pendingPlanRequest, reportPlanCommentsError, steerSessionId]);

  /**
   * Approves the pending plan and builds it in auto mode, where the provider offers it. An approval carries no
   * text, so the composer text and the comments waiting for Claude follow as a message Claude reads next.
   */
  const buildPendingPlan = useCallback(async () => {
    if (!pendingPlanRequest) return;
    const note = inputValueRef.current;
    const scope = draftScopeRef.current;
    let comments: string;
    try {
      comments = await readPlanCommentsForClaude(steerSessionId);
    } catch (error) {
      reportPlanCommentsError(error);
      return;
    }
    const buildMode = availablePermissionModes.includes('auto') && selectPermissionMode ? 'auto' : undefined;
    if (buildMode) {
      selectPermissionMode?.(buildMode, { applyToLiveTurn: false });
    }
    handlePermissionDecision(pendingPlanRequest.requestId, { allow: true, permissionMode: buildMode });
    const approvalNote = buildPlanApprovalNote(note, comments);
    if (approvalNote) sendSteerNote(approvalNote);
    if (note.trim()) clearComposerAfterSend(scope, steerSessionId, note, []);
  }, [
    availablePermissionModes,
    clearComposerAfterSend,
    handlePermissionDecision,
    pendingPlanRequest,
    reportPlanCommentsError,
    selectPermissionMode,
    sendSteerNote,
    steerSessionId,
  ]);

  const submitMessage = useCallback(
    async (
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: QueuedDraft,
      submitOptions?: SubmitOptions,
    ) => {
      event.preventDefault();
      const currentInput = queuedSubmission?.content ?? inputValueRef.current;
      const currentAttachments = queuedSubmission?.attachments ?? attachedFiles;
      const previouslyUploadedAttachments = queuedSubmission?.uploadedAttachments ?? [];
      if (
        (
          !currentInput.trim()
          && currentAttachments.length === 0
          && previouslyUploadedAttachments.length === 0
        )
        || !selectedProject
      ) {
        return;
      }
      // The chat this send belongs to: the upload and session allocation below can outlast a
      // chat switch, and the cleanup at the end must not empty whichever chat is open by then.
      const submittedScope = draftScopeRef.current;

      // While a plan waits for approval, a reply asks for a revised plan. Attachments stay in the composer.
      if (pendingPlanRequest && !queuedSubmission && !currentInput.trimStart().startsWith('/')) {
        if (await revisePendingPlan(currentInput)) {
          clearComposerAfterSend(submittedScope, steerSessionId, currentInput, []);
        }
        return;
      }

      // A turn is already in flight: stash this message instead of sending it.
      // Upload attached files now so the queued record contains durable image
      // descriptors that can be sent even if another session is open later.
      if (isLoading) {
        // A run can restart in the tiny gap between scheduling and flushing a
        // queued submission. Put the same durable draft back without uploading
        // its files again.
        if (queuedSubmission) {
          queuedDraftSessionRef.current = sessionKey;
          setQueuedDraft(queuedSubmission);
          return;
        }

        const queuedOptions = buildSendOptions(currentInput);
        const queuedSessionKey = sessionKey;
        let uploadedAttachments: unknown[] = [];
        try {
          uploadedAttachments = await uploadAttachmentFiles(currentAttachments, createSteerMessageId());
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('Queued file upload failed:', error);
          addMessage({
            type: 'error',
            content: `Failed to upload files: ${message}`,
            timestamp: new Date(),
          });
          return;
        }

        // Claude reads a message sent mid-turn at its next step, as in the CLI.
        // It shows as pending until then, and as the user message it is from
        // the point the model read it. A slash command is a turn of its own and
        // an edit rewinds the conversation, so those still wait for the turn,
        // as does a turn this app cannot interrupt: one a Claude CLI process
        // it does not drive is running, which it cannot add a message to either.
        const runsHere = processingSessionsRef.current?.get(steerSessionId ?? '')?.canInterrupt !== false;
        if (provider === 'claude' && steerSessionId && runsHere && !editingAnchorId && !currentInput.trimStart().startsWith('/')) {
          const steerId = createSteerMessageId();
          addPendingSteer({
            steerId,
            sessionId: steerSessionId,
            content: currentInput,
            attachmentCount: uploadedAttachments.length,
            resend: { content: currentInput, attachments: currentAttachments, uploadedAttachments, options: queuedOptions },
          });
          sendMessage({
            type: 'chat.steer',
            sessionId: steerSessionId,
            steerId,
            content: currentInput,
            options: { ...queuedOptions, attachments: uploadedAttachments },
          });
          recordSentMessage(currentInput, steerSessionId);
          clearComposerAfterSend(submittedScope, steerSessionId, currentInput, currentAttachments);
          return;
        }

        await queueMessage({
          content: currentInput,
          attachments: currentAttachments,
          uploadedAttachments,
          options: queuedOptions,
        }, queuedSessionKey);
        return;
      }

      // Intercept slash commands only when "/" is the first input character.
      // Also accept exact "help" as a convenience alias for users who expect CLI-style help.
      const commandInput = currentInput.trimEnd();
      const isHelpAlias = commandInput.trim().toLowerCase() === 'help';
      if (!submitOptions?.skipCommandInterception && (commandInput.startsWith('/') || isHelpAlias)) {
        // The name ends at the first whitespace of any kind, so "/cmd" followed
        // by a line break still runs /cmd (the Claude Code CLI splits the same way).
        const firstWhitespace = commandInput.search(/\s/);
        const commandName = isHelpAlias
          ? '/help'
          : firstWhitespace > 0 ? commandInput.slice(0, firstWhitespace) : commandInput;
        const matchedCommand =
          slashCommands.find((cmd: SlashCommand) => cmd.name === commandName) ||
          (commandName === '/help'
            ? ({
                name: '/help',
                description: 'Show help documentation for Claude Code',
                namespace: 'builtin',
                metadata: { type: 'builtin' },
              } as SlashCommand)
            : undefined);
        if (matchedCommand && matchedCommand.type !== 'skill') {
          executeCommand(matchedCommand, isHelpAlias ? '/help' : commandInput);
          recordSentMessage(currentInput);
          setInput('');
          inputValueRef.current = '';
          setAttachedFiles([]);
          setAttachmentRejections([]);
          resetCommandMenuState();
          setIsTextareaExpanded(false);
          if (textareaRef.current) {
            textareaRef.current.style.height = 'auto';
          }
          return;
        }
      }

      const messageContent = currentInput;

      let uploadedAttachments = previouslyUploadedAttachments;
      if (uploadedAttachments.length === 0 && currentAttachments.length > 0) {
        try {
          uploadedAttachments = await uploadAttachmentFiles(currentAttachments, createSteerMessageId());
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('File upload failed:', error);
          addMessage({
            type: 'error',
            content: `Failed to upload files: ${message}`,
            timestamp: new Date(),
          });
          return;
        }
      }

      const resolvedProjectPath = selectedProject.fullPath || selectedProject.path || '';
      const sessionSummary = getNotificationSessionSummary(selectedSession, currentInput);

      // The conversation always has a stable backend-allocated session id
      // BEFORE the first websocket send: brand-new chats allocate one here
      // via the session gateway. There is no client-visible session-id
      // handoff later — this id stays valid for the conversation's lifetime.
      let targetSessionId = selectedSession?.id || currentSessionId || null;
      if (!targetSessionId) {
        let createdSessionName = sessionSummary;
        try {
          const response = await api.providers.createSession({
            provider,
            projectPath: resolvedProjectPath,
            initialMessage: messageContent,
            noContext: provider === 'claude' && noContext,
          });
          if (!response.ok) {
            throw new Error(`Failed to create session (${response.status})`);
          }
          const body = await response.json();
          targetSessionId = body?.data?.sessionId || null;
          // A blank server name would leave the session unlabeled, so the local
          // summary stays the fallback unless a real name comes back.
          const returnedSessionName = typeof body?.data?.sessionName === 'string'
            ? body.data.sessionName.trim()
            : '';
          if (returnedSessionName) {
            createdSessionName = returnedSessionName;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.error('Session creation failed:', error);
          addMessage({
            type: 'error',
            content: `Failed to start a new session: ${message}`,
            timestamp: new Date(),
          });
          return;
        }

        if (!targetSessionId) {
          addMessage({
            type: 'error',
            content: 'Failed to start a new session: no session id returned.',
            timestamp: new Date(),
          });
          return;
        }

        setNoContextProjectId(null);
        // Before the navigation below, which reads the new chat's mode from its own key.
        writeSessionPermissionMode(targetSessionId, resolvePermissionModeForProvider(provider, permissionMode));
        onSessionEstablished?.(targetSessionId, {
          provider,
          project: selectedProject,
          summary: createdSessionName,
        });
      }

      // When the process a session's background work runs under can take the
      // turn, the turn goes into it and the work keeps running. Otherwise the
      // new turn replaces that process: the agents, workflows and commands it
      // still has going are stopped, or finish where nothing is listening.
      // Sending is then the user's call, but not one to make for them — and
      // queueing behind the work, which the server holds until it finishes,
      // is the safe alternative.
      const backgroundActivity = processingSessionsRef.current?.get(targetSessionId);
      // An edit resumes the conversation partway, which only a new process does.
      const liveTurnMismatch: LiveTurnMismatch | null = !backgroundActivity?.background
        ? null
        : editingAnchorId
          ? { kind: 'edit' }
          : !backgroundActivity.liveTurn
            ? { kind: 'noLiveProcess' }
            : findLiveTurnMismatch(backgroundActivity.liveTurn, queuedSubmission?.options ?? buildSendOptions(currentInput));
      if (liveTurnMismatch) {
        const work = ownBackgroundTasks(backgroundActivity?.tasks ?? [])
          .map((task) => describeBackgroundTask(task, t));
        const choice = await askBeforeSendingOverBackgroundWork(work, describeLiveTurnMismatch(liveTurnMismatch, t));
        if (choice === 'cancel') {
          return;
        }
        if (choice === 'queue') {
          if (queuedSubmission) {
            queuedDraftSessionRef.current = sessionKey;
            setQueuedDraft(queuedSubmission);
            return;
          }
          // Attachments were uploaded above; queue the same descriptors.
          await queueMessage({
            content: currentInput,
            attachments: currentAttachments,
            uploadedAttachments,
            options: buildSendOptions(currentInput),
          }, targetSessionId);
          return;
        }
      }

      const attachmentRecords = uploadedAttachments as ChatAttachment[];
      const userMessage: ChatMessage = {
        type: 'user',
        content: currentInput,
        images: attachmentRecords.filter(isImageAttachment),
        files: attachmentRecords.filter((attachment) => !isImageAttachment(attachment)),
        timestamp: new Date(),
        // Tags this echo as the replacement, so the truncation the server
        // broadcasts a moment later cuts the turns being replaced without
        // taking the message the user just sent with them.
        ...(editingAnchorId ? { replacesAnchorId: editingAnchorId } : {}),
      };

      addMessage(userMessage);
      // Mark this request as processing in the per-session activity map (the
      // single source of truth the indicator derives from). The id is always
      // concrete at this point — no pending placeholder exists anymore.
      onSessionProcessing?.(targetSessionId, {
        statusText: null,
        canInterrupt: true,
      });

      setIsUserScrolledUp(false);
      setTimeout(() => scrollToBottom(), 100);

      // One message shape for every provider. The backend resolves the
      // provider, project path, and provider-native resume id from the
      // session row; `options` only carries composer-level preferences.
      const sendOptions = queuedSubmission?.options ?? buildSendOptions(messageContent);
      if (typeof sendOptions.permissionMode === 'string') {
        writeSessionPermissionMode(targetSessionId, sendOptions.permissionMode);
      }
      sendMessage({
        // Replacing an already-sent message is its own frame: it changes the
        // shape of the conversation, so it gets validated separately and can
        // report why it was refused.
        type: editingAnchorId ? 'chat.edit-send' : 'chat.send',
        sessionId: targetSessionId,
        ...(editingAnchorId ? { anchorId: editingAnchorId } : {}),
        content: messageContent,
        options: {
          ...sendOptions,
          attachments: uploadedAttachments,
        },
      });
      // Only this send's edit: an edit begun in another chat during the upload stays.
      setEditingAnchorId((current) => (current === editingAnchorId ? null : current));

      // Recorded under the (possibly just-allocated) session id, so the first
      // message of a new chat lands in the history of the session the user is
      // navigated to. Queued drafts were recorded when they were queued; the
      // consecutive-duplicate check keeps this second call a no-op.
      recordSentMessage(currentInput, targetSessionId);
      if (!submitOptions?.leaveComposer) {
        clearComposerAfterSend(submittedScope, targetSessionId, currentInput, currentAttachments);
      }
    },
    [
      selectedSession,
      askBeforeSendingOverBackgroundWork,
      attachedFiles,
      buildSendOptions,
      clearComposerAfterSend,
      currentSessionId,
      editingAnchorId,
      steerSessionId,
      executeCommand,
      isLoading,
      noContext,
      onSessionProcessing,
      onSessionEstablished,
      pendingPlanRequest,
      permissionMode,
      provider,
      queueMessage,
      revisePendingPlan,
      resolvePermissionModeForProvider,
      recordSentMessage,
      resetCommandMenuState,
      scrollToBottom,
      selectedProject,
      sendMessage,
      sessionKey,
      addMessage,
      setIsUserScrolledUp,
      slashCommands,
      t,
    ],
  );

  // Chat scopes with a submit still awaiting its upload or, for a brand-new
  // chat, its session id. The composer does not change until that returns (the
  // text stays, send stays enabled), so on a slow server the user submits
  // again — and each extra submit of a new chat allocated its own session and
  // sent it the same first message.
  const submittingScopesRef = useRef(new Set<string>());

  const handleSubmit = useCallback(
    async (
      event: FormEvent<HTMLFormElement> | MouseEvent | TouchEvent | KeyboardEvent<HTMLTextAreaElement>,
      queuedSubmission?: QueuedDraft,
      submitOptions?: SubmitOptions,
    ) => {
      const scope = draftScopeRef.current ?? '';
      if (submittingScopesRef.current.has(scope)) {
        // Still cancel the event: an ignored form submit must not reload the page.
        event.preventDefault();
        return;
      }
      submittingScopesRef.current.add(scope);
      try {
        await submitMessage(event, queuedSubmission, submitOptions);
      } finally {
        submittingScopesRef.current.delete(scope);
      }
    },
    [submitMessage],
  );

  useEffect(() => {
    handleSubmitRef.current = handleSubmit;
  }, [handleSubmit]);

  // Sends `/compact` as a message, which the provider's CLI runs as its own compaction, without
  // touching the composer. During a turn it is queued behind it: a slash command is a turn of its own.
  const compactConversation = useCallback(() => {
    if (!selectedSession?.id && !currentSessionId) {
      throw new Error('There is no conversation to compact yet.');
    }
    const draft: QueuedDraft = {
      content: COMPACT_COMMAND,
      attachments: [],
      uploadedAttachments: [],
      options: buildSendOptions(COMPACT_COMMAND),
    };
    if (isLoading) {
      void queueMessage(draft, sessionKey, { fromComposer: false });
      return;
    }
    void handleSubmit(createFakeSubmitEvent(), draft, { skipCommandInterception: true, leaveComposer: true });
  }, [buildSendOptions, currentSessionId, handleSubmit, isLoading, queueMessage, selectedSession?.id, sessionKey]);

  // The VPS dispatcher owns sending. While the card is visible, periodically
  // reconcile it with the server, so the UI notices when the server claims it
  // or another tab adds to it.
  useEffect(() => {
    if (!sessionKey || !queuedDraft) {
      return;
    }
    let cancelled = false;
    const reconcile = async () => {
      await hydrateChatDrafts();
      if (!cancelled && !readQueuedMessage(sessionKey)) {
        queuedDraftSessionRef.current = sessionKey;
        setQueuedDraft(null);
      }
      // Another tab may have added to the queued message; the card shows what
      // will be sent, so it follows the server's copy.
      const stored = cancelled ? null : restoreQueuedDraft(sessionKey);
      if (stored) {
        setQueuedDraft((card) => {
          if (!card || showsQueuedMessage(card, stored)) {
            return card;
          }
          // This tab's browser files stay with its part of the message, so
          // editing the card still brings them back into the composer.
          return extendsQueuedMessage(card, stored) ? { ...stored, attachments: card.attachments } : stored;
        });
      }
    };
    const timer = setInterval(() => void reconcile(), 5_000);
    // A hidden tab's timers are throttled (to about once a minute after a few
    // minutes), so its card can be far behind; catch up as soon as it is shown.
    const reconcileWhenShown = () => {
      if (document.visibilityState === 'visible') {
        void reconcile();
      }
    };
    document.addEventListener('visibilitychange', reconcileWhenShown);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', reconcileWhenShown);
    };
  }, [queuedDraft, sessionKey]);

  // Editing or deleting the card takes the message off the server's queue at
  // once, before the dispatcher's next poll can send it.
  const editQueuedDraft = useCallback(() => {
    if (!queuedDraft) {
      return;
    }
    if (queuedDraftSessionRef.current) {
      clearQueuedMessage(queuedDraftSessionRef.current);
    }
    setQueuedDraft(null);
    setInput(queuedDraft.content);
    inputValueRef.current = queuedDraft.content;
    setAttachedFiles(queuedDraft.attachments);
    textareaRef.current?.focus();
  }, [queuedDraft]);

  const deleteQueuedDraft = useCallback(() => {
    if (queuedDraftSessionRef.current) {
      clearQueuedMessage(queuedDraftSessionRef.current);
    }
    setQueuedDraft(null);
  }, []);

  const pendingSteers = usePendingSteers(steerSessionId);

  // Interrupts the step Claude is on, so a pending message goes in at once.
  const sendPendingSteerNow = useCallback((steerId: string) => {
    if (!steerSessionId) {
      return;
    }
    markPendingSteerInterrupting(steerId);
    sendMessage({ type: 'chat.steer-now', sessionId: steerSessionId, steerId });
  }, [sendMessage, steerSessionId]);

  // Drops a pending message before Claude reads it. The card goes once the
  // server confirms; when Claude took it already, it shows up as sent instead.
  const cancelPendingSteer = useCallback((steerId: string) => {
    if (!steerSessionId) {
      return;
    }
    markPendingSteerCancelling(steerId);
    sendMessage({ type: 'chat.steer-cancel', sessionId: steerSessionId, steerId });
  }, [sendMessage, steerSessionId]);

  // A message the server could not add to a turn (it ended just before, or it
  // is not one this server runs) is queued, as any message sent while the chat
  // is busy was before mid-turn sending: the server sends it once the chat is idle.
  useEffect(() => onPendingSteerDeclined((steer) => {
    if (steer.resend) {
      void queueMessage(steer.resend, steer.sessionId, { fromComposer: false });
    }
  }), [queueMessage]);

  // A voice transcript either fills the input (to edit before sending) or, when the
  // user tapped "stop and send", is submitted straight away. Mirror the value into
  // inputValueRef synchronously so handleSubmit reads the new text, not the stale state.
  const handleVoiceTranscript = useCallback((text: string, send?: boolean) => {
    const base = inputValueRef.current.trim();
    const next = base ? `${base} ${text}` : text;
    setInput(next);
    inputValueRef.current = next;
    if (send) handleSubmitRef.current?.(createFakeSubmitEvent());
  }, [setInput]);

  useEffect(() => {
    inputValueRef.current = input;
  }, [input]);

  // Swap in the open scope's draft, and pick up one that arrives from another
  // device with the hydrated drafts.
  useEffect(() => {
    if (!draftScope) {
      return;
    }

    const restoreDraft = () => {
      const savedInput = readDraftText(draftScope);
      setInputState((previous) => {
        if (previous.scope === draftScope && previous.value === savedInput) {
          return previous;
        }
        inputValueRef.current = savedInput;
        return { scope: draftScope, value: savedInput };
      });
    };

    restoreDraft();
    return subscribeToChatDrafts(restoreDraft);
  }, [draftScope]);

  // Only persist text that was typed for the scope it is about to be written
  // to; see the inputState declaration for why the scope travels with the text.
  useEffect(() => {
    if (!draftScope || inputState.scope !== draftScope) {
      return;
    }
    writeDraftText(draftScope, inputState.value);
  }, [inputState, draftScope]);

  // The card is never written back to storage: the server owns the queued
  // message, and this page's copy of it may already be out of date (sent, or
  // added to from another tab). Queueing appends on the server; editing and
  // deleting clear it there.

  // Switching sessions swaps in that session's queued draft. Browser File
  // objects are local to the mounted composer, while their already-uploaded
  // descriptors restore from storage and remain sendable.
  useEffect(() => {
    queuedDraftSessionRef.current = sessionKey;
    if (!sessionKey) {
      setQueuedDraft(null);
      return;
    }
    setQueuedDraft(restoreQueuedDraft(sessionKey));
  }, [sessionKey]);

  useEffect(() => {
    if (!textareaRef.current) {
      return;
    }
    if (lastAutosizedInputRef.current === input) {
      return;
    }
    // Re-run for restored drafts and programmatic input changes. User typing is
    // already resized in onInput, so this avoids doing the same forced layout twice.
    resizeTextarea(textareaRef.current);
  }, [input, resizeTextarea]);

  useEffect(() => {
    if (!textareaRef.current || input.trim()) {
      return;
    }
    textareaRef.current.style.height = 'auto';
    setIsTextareaExpanded(false);
  }, [input]);

  const handleInputChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      const newValue = event.target.value;
      const cursorPos = event.target.selectionStart;

      setInput(newValue);
      inputValueRef.current = newValue;
      setCursorPosition(cursorPos);

      if (!newValue.trim()) {
        event.target.style.height = 'auto';
        setIsTextareaExpanded(false);
        resetCommandMenuState();
        return;
      }

      handleCommandInputChange(newValue, cursorPos);
    },
    [handleCommandInputChange, resetCommandMenuState, setCursorPosition],
  );

  // The session an abort has been asked for and not yet seen end. Interrupting
  // takes seconds, and each extra request starts its own interrupt against the
  // same run, so the one in flight is what the next press is measured against.
  const [stoppingSessionId, setStoppingSessionId] = useState<string | null>(null);

  const handleAbortSession = useCallback(() => {
    if (!canAbortSession) {
      return;
    }

    const targetSessionId = selectedSession?.id || currentSessionId || null;
    if (!targetSessionId) {
      console.warn('Abort requested but no session ID is available.');
      return;
    }

    if (stoppingSessionId === targetSessionId) {
      return;
    }
    setStoppingSessionId(targetSessionId);

    // The backend resolves the provider from the session row, so no provider
    // field is needed here.
    sendMessage({
      type: 'chat.abort',
      sessionId: targetSessionId,
    });
  }, [canAbortSession, currentSessionId, selectedSession?.id, sendMessage, stoppingSessionId]);

  // The run ending — aborted or finished on its own — is what reopens the stop.
  useEffect(() => {
    if (!canAbortSession) {
      setStoppingSessionId(null);
    }
  }, [canAbortSession]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (handleCommandMenuKeyDown(event)) {
        return;
      }

      if (handleFileMentionsKeyDown(event)) {
        return;
      }

      if (handleHistoryKeyDown(event)) {
        return;
      }

      // Escape interrupts the running turn, the way it does in the CLI, for
      // those who turn the preference on. The dropdown handlers above consume
      // it first, so an open menu closes instead.
      if (event.key === 'Escape' && stopByEscape && canAbortSession) {
        event.preventDefault();
        // A held key repeats; one press is one interrupt.
        if (!event.repeat) {
          handleAbortSession();
        }
        return;
      }

      if (event.key === 'Tab' && !showFileDropdown && !showCommandMenu) {
        event.preventDefault();
        cyclePermissionMode();
        return;
      }

      if (event.key === 'Enter') {
        const endedJustNow =
          performance.now() - lastCompositionEndAtRef.current < SAFARI_IME_RACE_WINDOW_MS;
        if (event.nativeEvent.isComposing || isComposingRef.current || endedJustNow) {
          return;
        }

        // Builds a waiting plan; with Ctrl+Enter already the send key, Shift is added to tell the two apart.
        if (pendingPlanRequest && (event.ctrlKey || event.metaKey) && event.shiftKey === Boolean(sendByCtrlEnter)) {
          event.preventDefault();
          void buildPendingPlan();
          return;
        }

        if ((event.ctrlKey || event.metaKey) && !event.shiftKey) {
          event.preventDefault();
          handleSubmit(event);
        } else if (
          !event.shiftKey
          && !event.ctrlKey
          && !event.metaKey
          && !sendByCtrlEnter
          // Submitting on plain Enter strands the newline on a soft keyboard:
          // the return key is the only Enter, and no Shift exists to combine
          // with it. The send button still submits.
          && !isSoftKeyboardEnvironment()
        ) {
          event.preventDefault();
          handleSubmit(event);
        }
      }
    },
    [
      canAbortSession,
      cyclePermissionMode,
      buildPendingPlan,
      handleAbortSession,
      handleCommandMenuKeyDown,
      handleFileMentionsKeyDown,
      handleHistoryKeyDown,
      handleSubmit,
      pendingPlanRequest,
      sendByCtrlEnter,
      stopByEscape,
      showCommandMenu,
      showFileDropdown,
    ],
  );

  const handleTextareaClick = useCallback(
    (event: MouseEvent<HTMLTextAreaElement>) => {
      setCursorPosition(event.currentTarget.selectionStart);
    },
    [setCursorPosition],
  );

  const handleTextareaInput = useCallback(
    (event: FormEvent<HTMLTextAreaElement>) => {
      const target = event.currentTarget;
      resizeTextarea(target);
      setCursorPosition(target.selectionStart);
      syncInputOverlayScroll(target);
    },
    [resizeTextarea, setCursorPosition, syncInputOverlayScroll],
  );

  const handleGrantToolPermission = useCallback(
    (suggestion: { entry: string; toolName: string }) => {
      if (!suggestion || provider !== 'claude') {
        return { success: false };
      }
      return grantClaudeToolPermission(suggestion.entry);
    },
    [provider],
  );

  const [isInputFocused, setIsInputFocused] = useState(false);

  const handleInputFocusChange = useCallback(
    (focused: boolean) => {
      setIsInputFocused(focused);
    },
    [],
  );

  /** Loads an already-sent message back into the composer to be replaced. */
  const beginEditMessage = useCallback((message: ChatMessage) => {
    if (!message.transcriptAnchorId) return;
    setEditingAnchorId(message.transcriptAnchorId);
    setInput(message.content || '');
    inputValueRef.current = message.content || '';
    textareaRef.current?.focus();
  }, [setInput]);

  const cancelEditMessage = useCallback(() => {
    setEditingAnchorId(null);
    setInput('');
    inputValueRef.current = '';
  }, [setInput]);

  // Turning Remote Control on in a chat with no session yet starts the chat right
  // away, so its first message can be written on claude.ai instead of here.
  const startRemoteControlChat = useCallback(async () => {
    if (!selectedProject || provider !== 'claude') {
      return;
    }
    let sessionId: string | null = null;
    let sessionName = '';
    try {
      const response = await api.providers.createSession({
        provider,
        projectPath: selectedProject.fullPath || selectedProject.path || '',
        initialMessage: '',
        noContext,
      });
      if (!response.ok) {
        throw new Error(`Failed to create session (${response.status})`);
      }
      const body = await response.json();
      sessionId = body?.data?.sessionId || null;
      sessionName = typeof body?.data?.sessionName === 'string' ? body.data.sessionName : '';
      if (!sessionId) {
        throw new Error('no session id returned.');
      }
    } catch (error) {
      addMessage({
        type: 'error',
        content: `Failed to start a Remote Control chat: ${error instanceof Error ? error.message : 'Unknown error'}`,
        timestamp: new Date(),
      });
      return;
    }

    setNoContextProjectId(null);
    const options = buildSendOptions('');
    setRemoteControlWanted(sessionId, true);
    if (typeof options.permissionMode === 'string') {
      writeSessionPermissionMode(sessionId, options.permissionMode);
    }
    onSessionEstablished?.(sessionId, { provider, project: selectedProject, summary: sessionName });
    sendMessage({ type: 'chat.start-remote-control', sessionId, options: { ...options, remoteControl: true } });
  }, [addMessage, buildSendOptions, noContext, onSessionEstablished, provider, selectedProject, sendMessage]);

  return {
    startRemoteControlChat,
    noContext,
    setNoContext,
    input,
    setInput,
    editingAnchorId,
    beginEditMessage,
    cancelEditMessage,
    textareaRef,
    inputHighlightRef,
    isTextareaExpanded,
    slashCommandsCount,
    filteredCommands,
    frequentCommands,
    commandQuery,
    showCommandMenu,
    selectedCommandIndex,
    resetCommandMenuState,
    handleCommandSelect,
    handleToggleCommandMenu,
    showFileDropdown,
    filteredFiles: filteredFiles as MentionableFile[],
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
    openAttachmentPicker: open,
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
    isStoppingSession: stoppingSessionId !== null
      && stoppingSessionId === (selectedSession?.id || currentSessionId || null),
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
  };
}
