import path from 'node:path';

import type { WebSocket } from 'ws';

import { chatToolsService } from '@/modules/chat-tools/index.js';
import { projectsDb, sessionsDb, userPreferencesDb } from '@/modules/database/index.js';
import { providerModelsService, sessionPermissionModeService, sessionsService } from '@/modules/providers/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import {
  getGlobalImageAssetsDir,
  isImageAttachmentDescriptor,
  normalizeAttachmentDescriptors,
  type ChatAttachmentDescriptor,
} from '@/shared/image-attachments.js';
import type {
  AnyRecord,
  AuthenticatedWebSocketRequest,
  CacheWarmResult,
  LLMProvider,
  ProviderPermissionDecision,
  ProviderRuntimeWriter,
} from '@/shared/types.js';
import { createNormalizedMessage, listExistingDirectories, parseIncomingJsonObject } from '@/shared/utils.js';

/**
 * Trust boundary for client-supplied image attachments: chat.send options come
 * straight from the browser, and the provider runtimes read the referenced
 * files off disk (Claude base64-encodes them into the prompt). Only images
 * that live directly inside the global upload store (`~/.cloudcli/assets`,
 * where POST /api/assets/images puts them) are allowed through — anything
 * else (absolute paths elsewhere, traversal, subdirectories) is dropped.
 *
 * Exported for tests; `assetsRootOverride` exists only for them.
 */
export function filterAttachmentsToUploadStore(
  attachments: unknown,
  assetsRootOverride?: string,
): ChatAttachmentDescriptor[] {
  const assetsRoot = path.resolve(assetsRootOverride ?? getGlobalImageAssetsDir());

  return normalizeAttachmentDescriptors(attachments).filter((descriptor) => {
    // Relative paths are anchored in the store; absolute ones must already be in it.
    const resolved = path.resolve(assetsRoot, descriptor.path);
    const relative = path.relative(assetsRoot, resolved);
    const isDirectChild =
      relative.length > 0 &&
      !relative.startsWith('..') &&
      !path.isAbsolute(relative) &&
      !relative.includes(path.sep) &&
      !relative.includes('/');

    if (!isDirectChild) {
      console.warn(`[Chat] Dropping attachment outside the upload store: ${descriptor.path}`);
    }
    return isDirectChild;
  });
}

/** Backward-compatible image filter consumed by existing websocket tests. */
export function filterImagesToUploadStore(
  images: unknown,
  assetsRootOverride?: string,
): ChatAttachmentDescriptor[] {
  return filterAttachmentsToUploadStore(images, assetsRootOverride);
}

/**
 * The project's extra folders a run may work in, looked up by the session's
 * own project path rather than the client-supplied `cwd`, so a client cannot
 * widen what the agent can reach. Folders gone from disk are left out, because
 * the provider CLIs refuse to start on a missing directory.
 */
async function resolveRunAdditionalDirectories(projectPath: string | null): Promise<string[]> {
  if (!projectPath) {
    return [];
  }
  return listExistingDirectories(projectsDb.getAdditionalFolderPathsByProjectPath(projectPath));
}

/** Application boundary for dispatching provider runs and approvals. */
export type ProviderRuntimeGateway = {
  hasRuntime(provider: string): boolean;
  run(
    provider: LLMProvider,
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
  ): Promise<unknown>;
  abort(provider: LLMProvider, sessionId: string): Promise<boolean>;
  stopBackgroundTask(provider: LLMProvider, sessionId: string, taskId: string): Promise<boolean>;
  setPermissionMode(provider: LLMProvider, sessionId: string, permissionMode: string): Promise<boolean>;
  /** Starts or stops Remote Control in the session's live process; null when it has none. */
  setRemoteControl(provider: LLMProvider, sessionId: string, enabled: boolean): Promise<{ enabled: boolean; sessionUrl: string | null } | null>;
  /** Pings the session's prompt cache through a fork that is never saved; null when the runtime cannot. */
  warmCache(provider: LLMProvider, sessionId: string, options: AnyRecord): Promise<CacheWarmResult | null>;
  /** Adds a message to the session's turn in flight; false when none can take it. */
  steerTurn(provider: LLMProvider, sessionId: string, command: string, options: AnyRecord): Promise<boolean>;
  /** Interrupts the turn in flight for a message still waiting to go into it; false when it is not waiting. */
  interruptForSteer(provider: LLMProvider, sessionId: string, steerId: string): Promise<boolean>;
  /** Drops a message still waiting to go into the turn in flight; false when it is not waiting. */
  cancelSteer(provider: LLMProvider, sessionId: string, steerId: string): Promise<boolean>;
  /** Whether a provider runtime still holds background work for the session after its turn ended. */
  hasBackgroundWork(sessionId: string): boolean;
  /** Interrupts a turn the provider's kept process started on its own; false when none is in flight. */
  interruptSelfStartedTurn(sessionId: string): Promise<boolean>;
  /** Whether a turn with these options goes into the process the session keeps between turns. */
  acceptsLiveTurn(sessionId: string, options: AnyRecord): boolean;
  /** Lets go of the process a session keeps between turns when no turn is in flight; false when there is none. */
  releaseIdleProcess(sessionId: string): boolean;
  resolveToolApproval(requestId: string, payload: ProviderPermissionDecision): void;
  getPendingApprovalsForSession(sessionId: string): unknown[];
};

type ChatWebSocketDependencies = {
  /** Central dispatcher for every provider SDK/CLI runtime. */
  runtime: ProviderRuntimeGateway;
};

/**
 * Extracts the authenticated request user id in the formats currently produced
 * by platform and OSS auth code paths.
 */
function readRequestUserId(
  request: AuthenticatedWebSocketRequest | undefined
): string | number | null {
  const user = request?.user;
  if (!user) {
    return null;
  }

  if (typeof user.id === 'string' || typeof user.id === 'number') {
    return user.id;
  }

  if (typeof user.userId === 'string' || typeof user.userId === 'number') {
    return user.userId;
  }

  return null;
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WS_OPEN_STATE) {
    ws.send(JSON.stringify(payload));
  }
}

/**
 * Reports a protocol-level failure to the requesting client.
 *
 * Protocol errors deliberately use their own `kind` (instead of the provider
 * `error` message kind) so the frontend can distinguish "your request was
 * invalid" from "the model run produced an error" without inspecting text.
 */
function sendProtocolError(
  ws: WebSocket,
  code: string,
  error: string,
  sessionId?: string,
  extra: AnyRecord = {}
): void {
  sendJson(ws, {
    kind: 'protocol_error',
    code,
    error,
    sessionId: sessionId ?? null,
    timestamp: new Date().toISOString(),
    ...extra,
  });
}

function readRequiredSessionId(data: AnyRecord): string | null {
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
  return sessionId.length > 0 ? sessionId : null;
}

/**
 * Handles `chat.send`: resolves the session row (provider, project path, and
 * provider-native id all come from the database — never from the client),
 * registers the run, and dispatches to the provider runtime.
 */
async function handleChatSend(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.send');
  if (!resolved) {
    return;
  }

  await dispatchRun(ws, userId, resolved.sessionId, resolved.session, data, dependencies);
}

type ResolvedSendTarget = {
  sessionId: string;
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;
  provider: LLMProvider;
};

/**
 * Shared front half of `chat.send` and `chat.edit-send`: the session row and
 * provider come from the database, never from the client.
 */
function resolveSendTarget(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  frameName: string,
): ResolvedSendTarget | null {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', `${frameName} requires a sessionId.`);
    return null;
  }

  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    sendProtocolError(
      ws,
      'SESSION_NOT_FOUND',
      `Session "${sessionId}" was not found. Create it via POST /api/providers/sessions first.`,
      sessionId
    );
    return null;
  }

  const provider = session.provider as LLMProvider;
  if (!dependencies.runtime.hasRuntime(provider)) {
    sendProtocolError(ws, 'UNSUPPORTED_PROVIDER', `Provider "${provider}" is not available.`, sessionId);
    return null;
  }

  return { sessionId, session, provider };
}

/** The attachments of a send's options that live in the upload store, each once. */
function readVerifiedAttachments(clientOptions: AnyRecord): ChatAttachmentDescriptor[] {
  const attachmentCandidates = [
    ...normalizeAttachmentDescriptors(clientOptions.images),
    ...normalizeAttachmentDescriptors(clientOptions.files),
    ...normalizeAttachmentDescriptors(clientOptions.attachments),
  ];
  const verifiedAttachments = filterAttachmentsToUploadStore(attachmentCandidates);
  return verifiedAttachments.filter(
    (descriptor, index, all) => all.findIndex((candidate) => candidate.path === descriptor.path) === index,
  );
}

const STEER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readSteerId(data: AnyRecord): string | null {
  return typeof data.steerId === 'string' && STEER_ID_PATTERN.test(data.steerId) ? data.steerId : null;
}

/**
 * Handles `chat.steer`: a message sent while the session's turn is running.
 * It goes into that turn, so the model reads it at its next step; the runtime
 * reports it as `steer_pending` until then. When no turn can take it (the run
 * ended meanwhile, or the provider cannot add to a turn), the sender is told
 * with `steer_declined` and sends it the way it would otherwise have gone.
 */
async function handleChatSteer(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.steer');
  if (!resolved) {
    return;
  }
  const { sessionId, session, provider } = resolved;
  const steerId = readSteerId(data);
  if (!steerId) {
    sendProtocolError(ws, 'STEER_ID_REQUIRED', 'chat.steer requires a steerId that is a UUID.', sessionId);
    return;
  }

  const clientOptions = (data.options ?? {}) as AnyRecord;
  const command = typeof data.content === 'string' ? data.content : '';
  const attachments = readVerifiedAttachments(clientOptions);
  const steered = chatRunRegistry.isProcessing(sessionId) && await dependencies.runtime.steerTurn(provider, sessionId, command, {
    steerId,
    images: attachments.filter(isImageAttachmentDescriptor),
    files: attachments.filter((descriptor) => !isImageAttachmentDescriptor(descriptor)),
    cwd: clientOptions.cwd ?? session.project_path ?? undefined,
  });
  if (!steered) {
    sendJson(ws, { kind: 'steer_declined', sessionId, steerId, timestamp: new Date().toISOString() });
  }
}

/**
 * Handles `chat.steer-now`: interrupts the running turn so a message waiting to
 * go into it is taken at once. The CLI keeps the message and runs it next.
 */
async function handleChatSteerNow(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  const steerId = readSteerId(data);
  if (!sessionId || !steerId) {
    sendProtocolError(ws, 'STEER_ID_REQUIRED', 'chat.steer-now requires a sessionId and a steerId.', sessionId ?? undefined);
    return;
  }
  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    sendProtocolError(ws, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`, sessionId);
    return;
  }
  // False when the message went in meanwhile, which is what was asked for.
  await dependencies.runtime.interruptForSteer(session.provider as LLMProvider, sessionId, steerId);
}

/**
 * Handles `chat.steer-cancel`: drops a message waiting to go into the running
 * turn. The runtime confirms with `steer_cancelled`; when the CLI took the
 * message already, it arrives as the user message it is.
 */
async function handleChatSteerCancel(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  const steerId = readSteerId(data);
  if (!sessionId || !steerId) {
    sendProtocolError(ws, 'STEER_ID_REQUIRED', 'chat.steer-cancel requires a sessionId and a steerId.', sessionId ?? undefined);
    return;
  }
  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    sendProtocolError(ws, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`, sessionId);
    return;
  }
  await dependencies.runtime.cancelSteer(session.provider as LLMProvider, sessionId, steerId);
}

/**
 * Registers the run and hands the turn to the provider runtime.
 *
 * `extraRuntimeOptions` is how an edited message asks the provider to resume
 * partway instead of continuing from the tip; a normal send passes nothing.
 */
const turnDispatchedListeners = new Set<(sessionId: string, provider: LLMProvider, options: AnyRecord) => void>();

/**
 * Fired when a turn is handed to its provider runtime, with the options it runs with. The cache keepalive keeps the
 * last ones per chat, because a ping only hits the cache when it is sent exactly like the chat's own turns.
 */
export function onTurnDispatched(listener: (sessionId: string, provider: LLMProvider, options: AnyRecord) => void): () => void {
  turnDispatchedListeners.add(listener);
  return () => {
    turnDispatchedListeners.delete(listener);
  };
}

/**
 * The tool rules the user set for a provider (`claudePermissions` and the like), which the composer sends with every
 * turn as `toolsSettings`. Null when the user never set any or there is no user to read them for.
 */
export function readStoredToolsSettings(userId: string | number | null, provider: LLMProvider): AnyRecord | null {
  const numericUserId = Number(userId);
  if (!Number.isInteger(numericUserId) || numericUserId <= 0) {
    return null;
  }
  const stored = userPreferencesDb.getPreferences(numericUserId)[`${provider}Permissions`];
  return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored as AnyRecord : null;
}

async function dispatchRun(
  ws: WebSocket | null,
  userId: string | number | null,
  sessionId: string,
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  extraRuntimeOptions: AnyRecord = {},
  beforeRun?: (run: NonNullable<ReturnType<typeof chatRunRegistry.startRun>>) => void | Promise<void>,
): Promise<{ started: boolean; error: string | null }> {
  const provider = session.provider as LLMProvider;
  // Resolved before the run is reserved, so a failed lookup cannot leave a
  // reserved run behind that nothing completes.
  const additionalDirectories = await resolveRunAdditionalDirectories(session.project_path);

  const run = chatRunRegistry.startRun({
    appSessionId: sessionId,
    provider,
    providerSessionId: session.provider_session_id,
    connection: ws,
    userId,
  });

  if (!run) {
    if (ws) {
      sendProtocolError(
        ws,
        'RUN_IN_PROGRESS',
        `Session "${sessionId}" already has a run in progress.`,
        sessionId
      );
    }
    return { started: false, error: 'A run is already in progress for this session.' };
  }

  const clientOptions = (data.options ?? {}) as AnyRecord;
  // A session without a provider id has not run its first turn yet. Editing the
  // first message also restarts from scratch, but the chat already had its first turn.
  const isFirstMessage = !session.provider_session_id && !extraRuntimeOptions.resumeFromScratch;
  const content = typeof data.content === 'string' ? data.content : '';
  const noContext = Boolean(session.no_context);
  const command = noContext ? content : chatToolsService.appendToPrompt(content, isFirstMessage, session.parent_session_id);
  const followUpInstruction = noContext ? null : chatToolsService.followUpForSlashCommand(content, isFirstMessage, session.parent_session_id);

  // Record what this turn runs with so reopening the session later restores the
  // same model and reasoning effort, and so the resume path has a
  // session-scoped model answer to use.
  if (typeof clientOptions.model === 'string' && clientOptions.model.trim()) {
    providerModelsService.setSessionModel(provider, sessionId, clientOptions.model);
  }
  if (typeof clientOptions.effort === 'string' && clientOptions.effort.trim()) {
    providerModelsService.setSessionEffort(provider, sessionId, clientOptions.effort);
  }
  if (typeof clientOptions.permissionMode === 'string') {
    sessionPermissionModeService.record(provider, sessionId, clientOptions.permissionMode);
  }

  if (clientOptions.remoteControl === true) {
    sessionsDb.setSessionRemoteControl(sessionId, true);
  }

  const uniqueAttachments = readVerifiedAttachments(clientOptions);
  // A turn no composer sent (an automatic continue, a scheduled message, resume_chat) runs under the same tool rules
  // as a typed one. A process launched without them would also refuse every later composer turn as a live turn.
  const toolsSettings = clientOptions.toolsSettings ?? readStoredToolsSettings(userId, provider);

  // The provider runtimes receive the stable app session id. When their
  // CLI/SDK needs the provider-native id for resume, they resolve it from the
  // session row themselves (sessionsService.resolveProviderSessionId).
  // Brand-new sessions have no provider id yet, so the runtime starts fresh
  // and announces one, which the gateway writer captures and maps back to the
  // app session id.
  const runtimeOptions: AnyRecord = {
    ...clientOptions,
    ...extraRuntimeOptions,
    ...(toolsSettings ? { toolsSettings } : {}),
    // Attachments are re-validated server-side: only direct children of the
    // global upload store may reach provider runtimes or their file tools.
    attachments: uniqueAttachments,
    images: uniqueAttachments.filter(isImageAttachmentDescriptor),
    files: uniqueAttachments.filter((descriptor) => !isImageAttachmentDescriptor(descriptor)),
    sessionId,
    cwd: clientOptions.cwd ?? session.project_path ?? undefined,
    projectPath: session.project_path ?? clientOptions.projectPath,
    additionalDirectories,
    // The recorded choice also covers turns no composer sent, such as a thread's first turn.
    remoteControl: clientOptions.remoteControl === true || Boolean(session.remote_control),
    noContext,
    ...(followUpInstruction ? { followUpInstruction } : {}),
  };

  // A composer shows its own message the moment it sends; a turn the server
  // started has no composer, so its message goes out with the stream. The
  // `local_` id lets the client retire it once the transcript's own row loads.
  if (!ws) {
    run.writer.send(createNormalizedMessage({
      id: `local_server_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      kind: 'text',
      role: 'user',
      content,
      images: runtimeOptions.images.length > 0 ? runtimeOptions.images : undefined,
      files: runtimeOptions.files.length > 0 ? runtimeOptions.files : undefined,
      sessionId,
      provider,
    }));
  }

  let failure: string | null = null;
  try {
    // Runs only now that the session is reserved, because an edit rewinds the
    // conversation here and a rewind for a run that was never admitted cannot
    // be taken back. Inside the try so a rewind that throws still releases the
    // run instead of leaving the session processing forever.
    await beforeRun?.(run);
    for (const listener of turnDispatchedListeners) {
      listener(sessionId, provider, runtimeOptions);
    }
    await dependencies.runtime.run(provider, command, runtimeOptions, run.writer);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    console.error(`[Chat] Provider runtime "${provider}" failed`, { sessionId, error: failure });
  } finally {
    // Safety net: a runtime that crashed (or resolved) without emitting its
    // terminal `complete` would otherwise leave the session stuck in
    // "processing" forever on every connected client. Scoped to THIS run —
    // a queued message can start the session's next run before this promise
    // settles, and the session-keyed completeRun would kill that new run.
    chatRunRegistry.completeRunIfCurrent(run, { exitCode: 1 });
  }

  return { started: true, error: failure };
}

/**
 * Handles `chat.edit-send`: replaces an already-sent message and everything
 * after it with a new turn.
 *
 * Nothing is deleted. The provider resumes the conversation partway and
 * appends the replacement, so the abandoned attempt stays in the transcript
 * file and is simply no longer part of the live conversation — the same shape
 * Claude Code's rewind and Codex's fork-with-cut-point produce.
 */
async function handleChatEditSend(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.edit-send');
  if (!resolved) {
    return;
  }

  const { sessionId, session, provider } = resolved;
  const anchorId = typeof data.anchorId === 'string' ? data.anchorId.trim() : '';
  if (!anchorId) {
    sendProtocolError(ws, 'ANCHOR_REQUIRED', 'chat.edit-send requires the anchorId of the message being replaced.', sessionId);
    return;
  }

  let resumeThroughId: string | null;
  try {
    const anchor = await sessionsService.resolveEditAnchor(sessionId, anchorId);
    if (!anchor) {
      sendProtocolError(
        ws,
        'EDIT_NOT_SUPPORTED',
        `Provider "${provider}" cannot replace an already-sent message.`,
        sessionId
      );
      return;
    }
    if (!anchor.found) {
      sendProtocolError(ws, 'ANCHOR_NOT_FOUND', 'That message is no longer in the transcript.', sessionId);
      return;
    }
    resumeThroughId = anchor.resumeThroughId;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendProtocolError(ws, 'ANCHOR_LOOKUP_FAILED', `Could not read the transcript: ${message}`, sessionId);
    return;
  }

  // Providers split here on what their runtime can do. Claude resumes its
  // transcript partway, so the anchor rides along as a run option. Codex
  // cannot — a thread only grows — so the conversation is rewound on disk and
  // the run that follows is an ordinary resume of whatever the session then
  // points at. Which of the two applies is decided here; the rewind itself
  // waits until the run has actually been admitted.
  const rewinds = sessionsService.providerRewindsForEdit(sessionId);

  await dispatchRun(
    ws,
    userId,
    sessionId,
    session,
    data,
    dependencies,
    // `null` is meaningful: the edited turn was the first prompt, so the
    // conversation starts over instead of resuming.
    rewinds
      ? {}
      : { resumeAnchorId: resumeThroughId ?? undefined, resumeFromScratch: resumeThroughId === null },
    async (run) => {
      // Emitted through the run's writer so it is sequenced and replayed like
      // any other event — a second tab watching this session has to truncate
      // too.
      //
      // Before the rewind, not after it. A rewind that has to branch spawns a
      // process and waits on a JSON-RPC round trip, and holding the frame
      // until that came back left the message the user had just edited away
      // sitting on screen for about a second — the very flicker this feature
      // exists to avoid. Announcing first is safe because a rewind that fails
      // still ends the run, and the terminal `complete` makes every client
      // re-read the transcript, which puts back anything that turned out not
      // to have been replaced after all.
      run.writer.send({
        kind: 'history_truncated',
        provider,
        sessionId,
        anchorId,
      });

      if (rewinds) {
        try {
          await sessionsService.rewindSessionForEdit(sessionId, resumeThroughId);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          sendProtocolError(ws, 'EDIT_REWIND_FAILED', `Could not rewind the conversation: ${message}`, sessionId);
          // Ends the run before the provider is asked to continue a
          // conversation that was not rewound after all.
          throw error;
        }
      }
    },
  );
}

/**
 * Handles `chat.abort`: cancels the run for one app session and emits the
 * terminal `complete` on its behalf (runtimes skip their own complete for
 * aborted runs, and the registry drops any duplicate).
 */
async function handleChatAbort(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.abort requires a sessionId.');
    return;
  }

  const run = chatRunRegistry.getRun(sessionId);
  if (!run || run.status !== 'running') {
    // A turn the CLI started itself has no run; it ends on its own `result`.
    if (!await dependencies.runtime.interruptSelfStartedTurn(sessionId)) {
      sendProtocolError(ws, 'NO_ACTIVE_RUN', `Session "${sessionId}" has no active run.`, sessionId);
    }
    return;
  }

  const success = await dependencies.runtime.abort(run.provider, sessionId);

  chatRunRegistry.completeRun(sessionId, {
    exitCode: success ? 0 : 1,
    aborted: true,
  });
}

/**
 * Handles `chat.stop-task`: stops one background task of a session — an
 * agent, a workflow or a backgrounded command that is still going after its
 * turn ended. Unlike `chat.abort` there is no run to consult: the task lives
 * in the provider's held process, which is the only thing that can stop it.
 * The provider then reports the task as stopped on the session's stream, so
 * nothing is echoed back here on success.
 */
async function handleChatStopTask(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.stop-task requires a sessionId.');
    return;
  }

  const taskId = typeof data.taskId === 'string' ? data.taskId.trim() : '';
  if (!taskId) {
    sendProtocolError(ws, 'TASK_ID_REQUIRED', 'chat.stop-task requires a taskId.', sessionId);
    return;
  }

  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    sendProtocolError(ws, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`, sessionId);
    return;
  }

  let stopped: boolean;
  try {
    stopped = await dependencies.runtime.stopBackgroundTask(
      session.provider as LLMProvider,
      sessionId,
      taskId,
    );
  } catch (error) {
    // The stop did not take (task still running, or the CLI could not be reached): say so instead of leaving the ✕ silent.
    console.warn(`[chat] Stopping background task ${taskId} of ${sessionId} failed:`, error);
    sendProtocolError(ws, 'TASK_STOP_FAILED', error instanceof Error ? error.message : String(error), sessionId, { taskId });
    return;
  }
  if (!stopped) {
    sendProtocolError(
      ws,
      'NO_SUCH_TASK',
      `Session "${sessionId}" has no running background task "${taskId}".`,
      sessionId,
      // Names the task so the client can settle a chip whose end it missed.
      { taskId },
    );
  }
}

/**
 * Handles `chat.set-permission-mode`: records a mode the user picked on the
 * session and applies it to the session's live process, so it governs the rest
 * of the turn already running. `applyToLiveTurn: false` only records it, for a
 * switch that already travels with something else, such as a plan approval.
 * A session with no live process is not an error: its next `chat.send` carries
 * the mode anyway, so nothing is echoed back either way.
 */
async function handleChatSetPermissionMode(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.set-permission-mode requires a sessionId.');
    return;
  }

  const permissionMode = typeof data.permissionMode === 'string' ? data.permissionMode.trim() : '';
  if (!permissionMode) {
    sendProtocolError(ws, 'PERMISSION_MODE_REQUIRED', 'chat.set-permission-mode requires a permissionMode.', sessionId);
    return;
  }

  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    sendProtocolError(ws, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`, sessionId);
    return;
  }

  sessionPermissionModeService.record(session.provider as LLMProvider, sessionId, permissionMode);
  if (data.applyToLiveTurn === false) {
    return;
  }
  await dependencies.runtime.setPermissionMode(session.provider as LLMProvider, sessionId, permissionMode);
}

/** Sends a `remote_control` event for one session to every connected client. */
export function broadcastRemoteControl(sessionId: string, provider: string, state: AnyRecord): void {
  const payload = JSON.stringify({ kind: 'remote_control', sessionId, provider, timestamp: new Date().toISOString(), ...state });
  connectedClients.forEach((client) => {
    if (client.readyState === WS_OPEN_STATE) {
      client.send(payload);
    }
  });
}

/**
 * Handles `chat.mark-read`: a client has the session on screen, so every other client drops its unread dot.
 * Unread state itself lives in the clients; the server only relays this.
 */
function handleChatMarkRead(ws: WebSocket, data: AnyRecord): void {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.mark-read requires a sessionId.');
    return;
  }

  const payload = JSON.stringify({ kind: 'session_read', sessionId, timestamp: new Date().toISOString() });
  connectedClients.forEach((client) => {
    if (client !== ws && client.readyState === WS_OPEN_STATE) {
      client.send(payload);
    }
  });
}

/**
 * Handles `chat.set-remote-control`: records the choice for the session and
 * each of its threads, starts or stops Remote Control in their live processes,
 * and reports each to every client with a `remote_control` event. A session
 * with no live process starts the bridge with its next turn.
 */
async function handleChatSetRemoteControl(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.set-remote-control requires a sessionId.');
    return;
  }

  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    sendProtocolError(ws, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`, sessionId);
    return;
  }

  const enabled = data.enabled === true;
  const threadIds = [...sessionsDb.getThreadSessionIds(sessionId, false), ...sessionsDb.getThreadSessionIds(sessionId, true)];
  await Promise.all([sessionId, ...threadIds].map(async (id) => {
    sessionsDb.setSessionRemoteControl(id, enabled);
    let state: AnyRecord;
    try {
      state = (await dependencies.runtime.setRemoteControl(session.provider as LLMProvider, id, enabled)) ?? { enabled, sessionUrl: null };
    } catch (error) {
      state = { enabled: false, sessionUrl: null, error: (error as Error)?.message || String(error) };
      sessionsDb.setSessionRemoteControl(id, false);
    }
    broadcastRemoteControl(id, session.provider, state);
  }));
}

/**
 * Handles `chat.start-remote-control`: launches a Claude process for a chat that
 * has not run a turn yet, with Remote Control on and no prompt, so its first
 * message can come from claude.ai as well as from the composer.
 */
async function handleChatStartRemoteControl(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.start-remote-control');
  if (!resolved) {
    return;
  }
  const { sessionId, session, provider } = resolved;
  if (provider !== 'claude') {
    sendProtocolError(ws, 'UNSUPPORTED_PROVIDER', 'Remote Control is only available for Claude chats.', sessionId);
    return;
  }
  if (session.provider_session_id) {
    sendProtocolError(ws, 'SESSION_ALREADY_STARTED', 'chat.start-remote-control only starts a chat that has not run a turn yet.', sessionId);
    return;
  }

  sessionsDb.setSessionRemoteControl(sessionId, true);
  broadcastRemoteControl(sessionId, provider, { enabled: true, sessionUrl: null });
  const options = { ...((data.options ?? {}) as AnyRecord), remoteControl: true };
  const result = await dispatchRun(ws, userId, sessionId, session, { content: '', options }, dependencies, { startIdle: true });
  if (result.error) {
    sessionsDb.setSessionRemoteControl(sessionId, false);
    broadcastRemoteControl(sessionId, provider, { enabled: false, sessionUrl: null, error: result.error });
  }
}

/**
 * Handles `chat.subscribe`: for each requested session, reports whether a run
 * is processing, re-attaches the live stream to this socket, replays missed
 * events (seq > lastSeq), and includes pending permission requests.
 *
 * This single message replaces the old `check-session-status`,
 * `get-pending-permissions`, and Claude-only writer reconnect flows.
 */
function handleChatSubscribe(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): void {
  const targets = Array.isArray(data.sessions) ? data.sessions : [];

  for (const target of targets) {
    if (!target || typeof target !== 'object') {
      continue;
    }

    const sessionId = typeof (target as AnyRecord).sessionId === 'string'
      ? ((target as AnyRecord).sessionId as string).trim()
      : '';
    if (!sessionId) {
      continue;
    }

    const lastSeqRaw = (target as AnyRecord).lastSeq;
    const lastSeq = typeof lastSeqRaw === 'number' && Number.isFinite(lastSeqRaw)
      ? Math.max(0, Math.floor(lastSeqRaw))
      : 0;

    const run = chatRunRegistry.getRun(sessionId);
    const isProcessing = chatRunRegistry.isProcessing(sessionId);

    // Future live events for this run should land on the socket that asked —
    // this is what makes mid-stream page refreshes work for all providers.
    // A session whose turn ended but whose background work is still going
    // keeps producing events through the same writer (task progress, the
    // turn the CLI pushes when a task reports), so a tab opened during that
    // work attaches too; the registry keeps the run while the work lasts.
    if (isProcessing || dependencies.runtime.hasBackgroundWork(sessionId)) {
      chatRunRegistry.attachConnection(sessionId, ws);
    }

    // Pending approvals are tracked under the app session id inside the
    // Claude runtime, so they can be looked up directly.
    const pendingPermissions = dependencies.runtime.getPendingApprovalsForSession(sessionId);

    sendJson(ws, {
      kind: 'chat_subscribed',
      sessionId,
      isProcessing,
      lastSeq: run?.lastSeq ?? 0,
      pendingPermissions,
      timestamp: new Date().toISOString(),
    });

    // Replay only for RUNNING runs, strictly after the ack. Completed runs
    // are fully persisted to the provider transcript and served over REST —
    // replaying them (e.g. after a page reload where the client's lastSeq is
    // 0) would duplicate messages the history fetch already returned.
    if (isProcessing) {
      for (const event of chatRunRegistry.replayEvents(sessionId, lastSeq)) {
        sendJson(ws, event);
      }
    }
  }
}

/**
 * Handles `chat.permission-response`: forwards a tool-approval decision to the
 * pending approval resolver (Claude is the only provider with interactive
 * approvals today, but the message is intentionally provider-neutral).
 */
function handlePermissionResponse(data: AnyRecord, dependencies: ChatWebSocketDependencies): void {
  if (typeof data.requestId !== 'string' || data.requestId.length === 0) {
    return;
  }

  dependencies.runtime.resolveToolApproval(data.requestId, {
    allow: Boolean(data.allow),
    updatedInput: data.updatedInput,
    message: typeof data.message === 'string' ? data.message : undefined,
    rememberEntry: data.rememberEntry,
    permissionMode: typeof data.permissionMode === 'string' ? data.permissionMode : undefined,
  });
}

/**
 * Handles authenticated chat websocket messages used by the main chat panel.
 *
 * Inbound protocol (client to server):
 * - `chat.send`                { sessionId, content, options? }
 * - `chat.steer`               { sessionId, steerId, content, options? }  (a message for the turn in flight)
 * - `chat.steer-now`           { sessionId, steerId }  (interrupt the turn so that message goes in at once)
 * - `chat.steer-cancel`        { sessionId, steerId }  (drop that message before the CLI takes it)
 * - `chat.abort`               { sessionId }
 * - `chat.stop-task`           { sessionId, taskId }
 * - `chat.set-permission-mode` { sessionId, permissionMode, applyToLiveTurn? }
 * - `chat.subscribe`           { sessions: [{ sessionId, lastSeq? }] }
 * - `chat.mark-read`           { sessionId }  (relayed to the other clients as `session_read`)
 * - `chat.permission-response` { requestId, allow, updatedInput?, message?, rememberEntry?, permissionMode? }
 *
 * Outbound protocol (server to client): every frame is `kind`-based — either
 * a provider `NormalizedMessage` (with `seq`) or a gateway event
 * (`chat_subscribed`, `session_upserted`, `loading_progress`,
 * `protocol_error`).
 */
/**
 * Runs a turn for a session with no client attached.
 *
 * Used by scheduled messages, which fire from a timer: there is no socket to
 * report errors to and no audience to stream to. The run is registered exactly
 * like an interactive one, so anyone who opens the session while it is going
 * subscribes and replays it from the start, and the session shows as busy
 * everywhere in the meantime.
 *
 * Resolves when the provider run settles. Returns false when the session has
 * gone away or is busy without `interruptActiveRun`, which the caller reports
 * on the schedule.
 */
export async function runDetachedChatTurn(
  input: {
    sessionId: string;
    userId: string | number | null;
    content: string;
    options?: AnyRecord;
    /**
     * Aborts a run already in progress instead of refusing to start. A
     * scheduled message sets this: the user picked the time knowing it might
     * land mid-run, so the timer outranks whatever is running.
     */
    interruptActiveRun?: boolean;
  },
  dependencies: ChatWebSocketDependencies,
): Promise<{ started: boolean; error: string | null }> {
  const session = sessionsDb.getSessionById(input.sessionId);
  if (!session) {
    return { started: false, error: 'The session no longer exists.' };
  }

  const provider = session.provider as LLMProvider;
  if (!dependencies.runtime.hasRuntime(provider)) {
    return { started: false, error: `Provider "${provider}" is not available.` };
  }

  const activeRun = chatRunRegistry.getRun(input.sessionId);
  if (activeRun && activeRun.status === 'running') {
    if (!input.interruptActiveRun) {
      return { started: false, error: 'A run was already in progress for this session.' };
    }
    // Same shape as `chat.abort`: cancel the provider run and emit the
    // terminal `complete` on its behalf, so every watching client sees the
    // interrupted run end before this turn's stream begins. The interrupted
    // run's own dispatch settles later through completeRunIfCurrent, which is
    // scoped to that run and cannot touch the one started here.
    const aborted = await dependencies.runtime.abort(activeRun.provider, input.sessionId);
    chatRunRegistry.completeRun(input.sessionId, {
      exitCode: aborted ? 0 : 1,
      aborted: true,
    });
  }

  return dispatchRun(
    null,
    input.userId,
    input.sessionId,
    session,
    { sessionId: input.sessionId, content: input.content, options: input.options ?? {} },
    dependencies,
  );
}

/**
 * Client frame ids received recently, with when. A client re-sends a frame whose
 * receipt it never saw, so the same id can arrive twice; the second copy is
 * acknowledged again but not handled. Process-wide because the re-send comes
 * over a new socket.
 */
const receivedClientFrameIds = new Map<string, number>();
const CLIENT_FRAME_ID_TTL_MS = 30 * 60 * 1000;
const CLIENT_FRAME_ID_LIMIT = 2000;

function readClientMessageId(data: AnyRecord): string | null {
  const id = data.clientMessageId;
  return typeof id === 'string' && id.length > 0 && id.length <= 64 ? id : null;
}

/** Records the id and tells whether it was new. */
function rememberClientFrameId(id: string): boolean {
  const now = Date.now();
  const seenAt = receivedClientFrameIds.get(id);
  if (seenAt !== undefined && now - seenAt < CLIENT_FRAME_ID_TTL_MS) {
    return false;
  }
  receivedClientFrameIds.set(id, now);
  // Map iteration is insertion order, so the oldest ids go first.
  for (const [oldId, oldSeenAt] of receivedClientFrameIds) {
    if (receivedClientFrameIds.size <= CLIENT_FRAME_ID_LIMIT && now - oldSeenAt < CLIENT_FRAME_ID_TTL_MS) break;
    receivedClientFrameIds.delete(oldId);
  }
  return true;
}

/** Test hook: forgets every received frame id. */
export function clearReceivedClientFrameIds(): void {
  receivedClientFrameIds.clear();
}

export function handleChatConnection(
  ws: WebSocket,
  request: AuthenticatedWebSocketRequest,
  dependencies: ChatWebSocketDependencies
): void {
  console.log('[INFO] Chat WebSocket connected');
  connectedClients.add(ws);
  // Tells the client this gateway confirms frames that carry a clientMessageId,
  // so it may keep them until confirmed. A client that never sees this must not
  // wait for receipts, or it would re-send every message to an older server.
  sendJson(ws, { kind: 'gateway_features', clientFrameReceipts: true });

  const userId = readRequestUserId(request);

  ws.on('message', async (rawMessage) => {
    try {
      const parsed = parseIncomingJsonObject(rawMessage);
      if (!parsed) {
        throw new Error('Invalid websocket payload');
      }

      const data = parsed as AnyRecord;
      const messageType = typeof data.type === 'string' ? data.type : '';

      // Acknowledged on arrival, before handling, so a frame that ends in a
      // protocol error still counts as delivered and is not sent again.
      const clientMessageId = readClientMessageId(data);
      if (clientMessageId) {
        sendJson(ws, { kind: 'client_frame_received', clientMessageId });
        if (!rememberClientFrameId(clientMessageId)) {
          return;
        }
      }

      switch (messageType) {
        case 'chat.edit-send':
          await handleChatEditSend(ws, userId, data, dependencies);
          return;
        case 'chat.send':
          await handleChatSend(ws, userId, data, dependencies);
          return;
        case 'chat.steer':
          await handleChatSteer(ws, data, dependencies);
          return;
        case 'chat.steer-now':
          await handleChatSteerNow(ws, data, dependencies);
          return;
        case 'chat.steer-cancel':
          await handleChatSteerCancel(ws, data, dependencies);
          return;
        case 'chat.abort':
          await handleChatAbort(ws, data, dependencies);
          return;
        case 'chat.stop-task':
          await handleChatStopTask(ws, data, dependencies);
          return;
        case 'chat.set-permission-mode':
          await handleChatSetPermissionMode(ws, data, dependencies);
          return;
        case 'chat.set-remote-control':
          await handleChatSetRemoteControl(ws, data, dependencies);
          return;
        case 'chat.start-remote-control':
          await handleChatStartRemoteControl(ws, userId, data, dependencies);
          return;
        case 'chat.subscribe':
          handleChatSubscribe(ws, data, dependencies);
          return;
        case 'chat.mark-read':
          handleChatMarkRead(ws, data);
          return;
        case 'chat.permission-response':
          handlePermissionResponse(data, dependencies);
          return;
        default:
          sendProtocolError(ws, 'UNKNOWN_MESSAGE_TYPE', `Unknown message type "${messageType}".`);
          return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ERROR] Chat WebSocket error:', message);
      sendProtocolError(ws, 'INTERNAL_ERROR', message);
    }
  });

  ws.on('close', () => {
    console.log('[INFO] Chat client disconnected');
    connectedClients.delete(ws);
  });
}
