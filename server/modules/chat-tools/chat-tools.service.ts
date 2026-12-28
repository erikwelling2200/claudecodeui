import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { appConfigDb, sessionDraftsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { providerMcpService, providerRuntimeService, sessionPermissionModeService, sessionsService } from '@/modules/providers/index.js';
import { dispatchQueuedMessages } from '@/modules/scheduled-messages/index.js';
import { broadcastRemoteControl, broadcastSessionUpserted, chatRunRegistry, readStoredToolsSettings, runDetachedChatTurn } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import type { ChatToolsAppendMode, ChatToolsSettings, LiveMcpServerStatus, LLMProvider, ProviderMcpServer } from '@/shared/types.js';
import { AGENT_AUDIT_DIR_ENV, AGENT_SESSION_ID_ENV, AppError, appendPromptText, findServerRoot, getAuditDirectory, getModuleDirectory, mayRegisterUserMcp, setAgentParentSessionResolver, setAgentSessionEnvExtras } from '@/shared/utils.js';

const require = createRequire(import.meta.url);
const moduleDirectory = getModuleDirectory(import.meta.url);

const SETTINGS_KEY = 'chat_tools_settings';
const MCP_TOKEN_KEY = 'chat_tools_mcp_token';
const MCP_SERVER_NAME = 'cloudcli-chat';
const MCP_START_TIMEOUT_MS = 15000;
const MAX_CHAT_NAME_LENGTH = 80;

const DEFAULT_APPEND_TEXT = 'Before you start on this message, name this chat: call the `set_chat_name` tool (MCP server `cloudcli-chat`) '
  + 'with a name of 2 or 3 words that says what this chat is about. Then carry on with the message as normal.';

const DEFAULT_SETTINGS: ChatToolsSettings = {
  appendMode: 'first',
  appendText: DEFAULT_APPEND_TEXT,
  renameToolEnabled: true,
};

const APPEND_MODES: ChatToolsAppendMode[] = ['off', 'first', 'every'];

type McpRuntime = Pick<typeof providerRuntimeService, 'listMcpServers' | 'reconnectMcpServer'>;
type ActivityRuntime = Pick<ProviderRuntimeGateway, 'hasBackgroundWork'>;

/** One chat as `get_chat_threads` reports it. */
type RelatedChat = { sessionId: string; name: string; running: boolean; archived: boolean };

function readSettings(): ChatToolsSettings {
  const raw = appConfigDb.get(SETTINGS_KEY);
  if (!raw) return DEFAULT_SETTINGS;
  try {
    return { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<ChatToolsSettings>) };
  } catch (error) {
    console.warn('[ChatTools] Stored settings are not valid JSON, using defaults:', error instanceof Error ? error.message : error);
    return DEFAULT_SETTINGS;
  }
}

function getOrCreateMcpToken(): string {
  const existing = appConfigDb.get(MCP_TOKEN_KEY);
  if (existing) return existing;
  const token = randomBytes(32).toString('hex');
  appConfigDb.set(MCP_TOKEN_KEY, token);
  return token;
}

/**
 * The compiled build ships `chat-tools-mcp.js` beside this file; a server
 * running from source through tsx only has the `.ts`, which node runs with the
 * tsx loader.
 *
 * `tsx --tsconfig server/tsconfig.json` hands that relative path to every child
 * process in TSX_TSCONFIG_PATH. The agent CLI passes it on to this MCP server,
 * which starts in the chat's project folder, where the relative path does not
 * exist and tsx exits before the handshake. An absolute path overrides it.
 */
function getMcpCommand(): { command: string; args: string[]; env: Record<string, string> } {
  const compiledScript = path.join(moduleDirectory, 'chat-tools-mcp.js');
  if (fs.existsSync(compiledScript)) {
    return { command: process.execPath, args: [compiledScript], env: {} };
  }
  const tsxLoader = pathToFileURL(require.resolve('tsx')).href;
  return {
    command: process.execPath,
    args: ['--import', tsxLoader, path.join(moduleDirectory, 'chat-tools-mcp.ts')],
    env: { TSX_TSCONFIG_PATH: path.join(findServerRoot(moduleDirectory), 'tsconfig.json') },
  };
}

/** Where and how an agent-side process (the MCP server, the CLI's hooks) reaches this instance's chat-tools API. */
function buildAgentApiEnv(): Record<string, string> {
  const port = process.env.SERVER_PORT || process.env.PORT || '3001';
  return {
    CLOUDCLI_CHAT_TOOLS_MCP_TOKEN: getOrCreateMcpToken(),
    CLOUDCLI_CHAT_TOOLS_API_URL: `http://127.0.0.1:${port}/api/chat-tools-mcp`,
  };
}

function buildMcpServerInput() {
  const { command, args, env } = getMcpCommand();
  return {
    name: MCP_SERVER_NAME,
    scope: 'user' as const,
    transport: 'stdio' as const,
    command,
    args,
    env: { ...env, ...buildAgentApiEnv() },
    // Codex starts MCP servers with a minimal environment; this passes the chat's id through.
    envVars: [AGENT_SESSION_ID_ENV],
  };
}

async function registerMcp(): Promise<void> {
  const results = await providerMcpService.addMcpServerToAllProviders(buildMcpServerInput());
  for (const failed of results.filter((result) => !result.created)) {
    console.warn(`[ChatTools] Could not register the ${MCP_SERVER_NAME} MCP server with ${failed.provider}: ${failed.error}`);
  }
}

/** True when a provider's entry starts this instance's MCP server: same command and arguments, and every env value it sets. */
export function isSameMcpRegistration(server: ProviderMcpServer | null, input: ReturnType<typeof buildMcpServerInput>): boolean {
  if (!server || server.command !== input.command) return false;
  if (JSON.stringify(server.args ?? []) !== JSON.stringify(input.args)) return false;
  return Object.entries(input.env).every(([key, value]) => server.env?.[key] === value);
}

/**
 * Reads the providers' own configs rather than a record of the last write, because another CloudCLI instance on
 * this machine may have overwritten the shared entry since. A provider whose config cannot be read is skipped:
 * registering would fail there too.
 */
async function isRegisteredInEveryProvider(): Promise<boolean> {
  const input = buildMcpServerInput();
  const found = await providerMcpService.findMcpServerInAllProviders({ name: MCP_SERVER_NAME, scope: 'user' });
  return found.every(({ server, error }) => error !== undefined || isSameMcpRegistration(server, input));
}

/**
 * Launches the MCP server the way an agent CLI does (inherited environment,
 * a folder outside this repo) and waits for its `initialize` answer.
 * Resolves with null when it answered, or with the reason it did not.
 */
function checkMcpStarts(input: ReturnType<typeof buildMcpServerInput>): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(input.command, input.args, {
      windowsHide: true,
      cwd: os.homedir(),
      env: { ...process.env, ...input.env, [AGENT_SESSION_ID_ENV]: 'startup-check' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const finish = (reason: string | null) => {
      clearTimeout(timer);
      child.kill();
      resolve(reason);
    };
    const timer = setTimeout(() => finish(`no answer within ${MCP_START_TIMEOUT_MS} ms. ${stderr.trim()}`), MCP_START_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
      if (stdout.includes('"result"')) finish(null);
    });
    child.stderr.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-2000); });
    child.on('error', (error) => finish(error.message));
    child.on('exit', (code) => finish(`exited with code ${code} before answering. ${stderr.trim()}`));
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
  });
}

async function unregisterMcp(): Promise<void> {
  await providerMcpService.removeMcpServerFromAllProviders({ name: MCP_SERVER_NAME, scope: 'user' });
}

function parseAppendMode(value: unknown): ChatToolsAppendMode {
  if (!APPEND_MODES.includes(value as ChatToolsAppendMode)) {
    throw new AppError(`appendMode must be one of ${APPEND_MODES.join(', ')}`, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  return value as ChatToolsAppendMode;
}

function getSessionProvider(sessionId: string): LLMProvider {
  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    throw new AppError(`Session "${sessionId}" was not found.`, { code: 'SESSION_NOT_FOUND', statusCode: 404 });
  }
  return session.provider as LLMProvider;
}

function describeChat(sessionId: string, runtime: ActivityRuntime): RelatedChat {
  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    throw new AppError(`Session "${sessionId}" was not found.`, { code: 'SESSION_NOT_FOUND', statusCode: 404 });
  }
  return {
    sessionId,
    name: session.custom_name?.trim() || '',
    running: chatRunRegistry.isProcessing(sessionId) || runtime.hasBackgroundWork(sessionId),
    archived: session.isArchived === 1,
  };
}

/**
 * The first turn of a thread names its parent chat, so the thread's agent knows
 * whom it works for without having to ask.
 */
function threadNote(parentSessionId: string): string {
  const parentName = sessionsDb.getSessionById(parentSessionId)?.custom_name?.trim();
  return `This chat is a thread of the CloudCLI chat ${parentSessionId}${parentName ? ` ("${parentName}")` : ''}. `
    + 'Call `get_chat_threads` (MCP server `cloudcli-chat`) to see that chat and its other threads.';
}

/** The text appended to a turn's prompt: the thread note on a thread's first turn, then the configured text the append mode covers. */
function appendedTextFor(isFirstMessage: boolean, parentSessionId: string | null): string {
  const { appendMode, appendText } = readSettings();
  const parts: string[] = [];
  if (isFirstMessage && parentSessionId) parts.push(threadNote(parentSessionId));
  if (appendMode === 'every' || (appendMode === 'first' && isFirstMessage)) parts.push(appendText.trim());
  return parts.filter(Boolean).join('\n\n');
}

/** The runtime keeps no process for the chat, or cannot report its MCP servers (only Claude can). */
function noLiveProcessError(sessionId: string): AppError {
  return new AppError(`Chat "${sessionId}" has no live process whose MCP servers can be managed.`, { code: 'NO_LIVE_PROCESS', statusCode: 409 });
}

// chatToolsService: used by the chat-tools routes (settings, and the MCP tools
// that rename, start and resume chats and reconnect their MCP servers), by the websocket module's chat dispatch to
// append text to prompts, and by the server entrypoint to register the MCP
// server at startup.
export const chatToolsService = {
  getSettings(): ChatToolsSettings & { defaultAppendText: string } {
    return { ...readSettings(), defaultAppendText: DEFAULT_APPEND_TEXT };
  },

  async updateSettings(changes: Partial<ChatToolsSettings>): Promise<ChatToolsSettings & { defaultAppendText: string }> {
    const current = readSettings();
    const next: ChatToolsSettings = {
      appendMode: changes.appendMode === undefined ? current.appendMode : parseAppendMode(changes.appendMode),
      appendText: typeof changes.appendText === 'string' ? changes.appendText : current.appendText,
      renameToolEnabled: typeof changes.renameToolEnabled === 'boolean' ? changes.renameToolEnabled : current.renameToolEnabled,
    };
    appConfigDb.set(SETTINGS_KEY, JSON.stringify(next));

    if (mayRegisterUserMcp()) {
      if (next.renameToolEnabled && !current.renameToolEnabled) await registerMcp();
      if (!next.renameToolEnabled && current.renameToolEnabled) await unregisterMcp();
    }
    return this.getSettings();
  },

  /**
   * Registers the MCP server with every provider when the rename tool is on and
   * a provider's entry is missing or starts something else (another port, a move
   * between source and compiled builds, or another CloudCLI instance's server).
   */
  async ensureMcpRegistered(): Promise<void> {
    // The worktree-lock hook posts claims to this API from inside the CLI, with or without the MCP server registered.
    setAgentSessionEnvExtras({ ...buildAgentApiEnv(), [AGENT_AUDIT_DIR_ENV]: getAuditDirectory() });
    setAgentParentSessionResolver(sessionId => sessionsDb.getSessionById(sessionId)?.parent_session_id ?? null);
    if (!readSettings().renameToolEnabled) return;
    if (!mayRegisterUserMcp()) {
      console.log(`[ChatTools] CLOUDCLI_REGISTER_USER_MCP=false: leaving the ${MCP_SERVER_NAME} MCP entry to the main instance.`);
      return;
    }
    if (!(await isRegisteredInEveryProvider())) await registerMcp();

    const failure = await this.checkMcpStarts();
    if (failure) console.error(`[ChatTools] The ${MCP_SERVER_NAME} MCP server does not start, so agents cannot use set_chat_name: ${failure}`);
  },

  /** Starts the registered MCP command once, as an agent would; null when it answered the handshake. */
  checkMcpStarts(): Promise<string | null> {
    return checkMcpStarts(buildMcpServerInput());
  },

  /**
   * Returns the prompt with the configured text appended, when the append mode
   * covers this message. `isFirstMessage` is true for the turn that starts a
   * chat's conversation; on a thread's first turn (`parentSessionId` set) a note
   * naming its parent chat is appended too, whatever the mode. Slash commands are
   * left alone, because the CLI would read the appended text as the command's
   * arguments; see {@link followUpForSlashCommand}.
   */
  appendToPrompt(prompt: string, isFirstMessage: boolean, parentSessionId: string | null = null): string {
    if (prompt.trimStart().startsWith('/')) return prompt;
    return appendPromptText(prompt, appendedTextFor(isFirstMessage, parentSessionId));
  },

  /**
   * The text {@link appendToPrompt} would append, for a slash command, worded to be
   * steered into the command's turn once it runs; null when nothing is due.
   */
  followUpForSlashCommand(prompt: string, isFirstMessage: boolean, parentSessionId: string | null = null): string | null {
    if (!prompt.trimStart().startsWith('/')) return null;
    const text = appendedTextFor(isFirstMessage, parentSessionId);
    if (!text) return null;
    return `This note comes from the app, not from the user. ${text} `
      + 'Then go on with the command you are running from where you left off: this is not a new request.';
  },

  getMcpToken(): string {
    return getOrCreateMcpToken();
  },

  /** Renames a chat on an agent's request and pushes the new name to every open sidebar. */
  async setChatName(sessionId: string, name: string): Promise<{ sessionId: string; summary: string }> {
    const summary = name.replace(/\s+/g, ' ').trim();
    if (!summary) {
      throw new AppError('name is required', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    }
    if (summary.length > MAX_CHAT_NAME_LENGTH) {
      throw new AppError(`name is longer than ${MAX_CHAT_NAME_LENGTH} characters`, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    }

    const result = sessionsService.renameSessionById(sessionId, summary);
    await broadcastSessionUpserted(sessionId);
    return result;
  },

  /**
   * The calling chat, the chat it is a thread of (null for a top-level chat) and
   * the threads of the top-level chat. For a thread that list holds its sibling
   * threads and itself, since threads are one level deep.
   */
  getChatThreads(sessionId: string, runtime: ActivityRuntime = providerRuntimeService): { chat: RelatedChat; parent: RelatedChat | null; threads: RelatedChat[] } {
    const chat = describeChat(sessionId, runtime);
    const parentSessionId = sessionsDb.getSessionById(sessionId)?.parent_session_id ?? null;
    const parent = parentSessionId ? describeChat(parentSessionId, runtime) : null;
    const rootSessionId = parentSessionId ?? sessionId;
    const threadIds = [...sessionsDb.getThreadSessionIds(rootSessionId, false), ...sessionsDb.getThreadSessionIds(rootSessionId, true)];
    return { chat, parent, threads: threadIds.map((id) => describeChat(id, runtime)) };
  },

  /** The MCP servers of the calling chat's live process, with their connection state. */
  async listMcpServers(sessionId: string, runtime: McpRuntime = providerRuntimeService): Promise<{ servers: LiveMcpServerStatus[] }> {
    const servers = await runtime.listMcpServers(getSessionProvider(sessionId), sessionId);
    if (!servers) throw noLiveProcessError(sessionId);
    return { servers };
  },

  /**
   * Reconnects one MCP server of the calling chat's live process, e.g. after the
   * program behind it restarted. Resolves once the SDK has tried, with the
   * server's state afterwards; a failed reconnect throws the SDK's reason.
   * `cloudcli-chat` itself is refused, because restarting it would drop the
   * very tool call that asked for it.
   */
  async reconnectMcpServer(sessionId: string, serverName: string, runtime: McpRuntime = providerRuntimeService): Promise<{ server: LiveMcpServerStatus | null }> {
    if (serverName === MCP_SERVER_NAME) {
      throw new AppError(`${MCP_SERVER_NAME} cannot reconnect itself from one of its own tool calls.`, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    }
    const provider = getSessionProvider(sessionId);
    let reconnected: boolean;
    try {
      reconnected = await runtime.reconnectMcpServer(provider, sessionId, serverName);
    } catch (error) {
      throw new AppError(`Reconnecting "${serverName}" failed: ${error instanceof Error ? error.message : String(error)}`, { code: 'MCP_RECONNECT_FAILED', statusCode: 502 });
    }
    if (!reconnected) throw noLiveProcessError(sessionId);
    const servers = await runtime.listMcpServers(provider, sessionId);
    return { server: servers?.find((server) => server.name === serverName) ?? null };
  },

  /**
   * Starts a new chat on an agent's request, with the same provider as the
   * calling chat and in its project unless another folder is named. By default
   * the new chat is a thread of the calling chat; `parentSessionId` names
   * another parent, and `topLevel` starts an ordinary chat instead. Threads are
   * one level deep, so a thread asked of a thread goes to that thread's parent.
   * The first turn runs detached, like a scheduled message, so it does not wait
   * for the new chat's answer; the chat shows in every open sidebar right away.
   */
  async startChat(
    callerSessionId: string,
    input: { message: string; model: string; effort?: string; projectPath?: string; parentSessionId?: string; topLevel?: boolean },
    runtime: ProviderRuntimeGateway = providerRuntimeService,
  ): Promise<{ sessionId: string; projectPath: string; parentSessionId: string | null }> {
    const caller = sessionsDb.getSessionById(callerSessionId);
    if (!caller) {
      throw new AppError(`Session "${callerSessionId}" was not found.`, { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    }

    let parentSessionId: string | undefined;
    let projectPath = input.projectPath ?? caller.project_path ?? '';
    if (!input.topLevel) {
      const requestedParent = input.parentSessionId ? sessionsDb.getSessionById(input.parentSessionId) : caller;
      if (!requestedParent) {
        throw new AppError(`Session "${input.parentSessionId}" was not found.`, { code: 'SESSION_NOT_FOUND', statusCode: 404 });
      }
      parentSessionId = requestedParent.parent_session_id ?? requestedParent.session_id;

      // The sidebar folds a thread only under a parent in the same project folder, so a thread takes its parent's folder.
      const parentProjectPath = sessionsDb.getSessionById(parentSessionId)?.project_path ?? '';
      if (input.projectPath && path.resolve(input.projectPath) !== path.resolve(parentProjectPath)) {
        throw new AppError(
          `A thread runs in its parent's project folder (${parentProjectPath}). Use topLevel: true to start a chat in ${input.projectPath}.`,
          { code: 'THREAD_PROJECT_MISMATCH', statusCode: 400 },
        );
      }
      projectPath = parentProjectPath;
    }

    const created = sessionsService.createAppSession(caller.provider as LLMProvider, projectPath, input.message, parentSessionId);
    await broadcastSessionUpserted(created.sessionId);

    // A thread follows its parent's Remote Control; its first turn starts the bridge.
    if (parentSessionId && sessionsDb.getSessionById(parentSessionId)?.remote_control) {
      sessionsDb.setSessionRemoteControl(created.sessionId, true);
      broadcastRemoteControl(created.sessionId, created.provider, { enabled: true, sessionUrl: null });
    }

    // 'auto' is a Claude permission mode; other providers keep their own default.
    const options = { model: input.model, effort: input.effort, ...(created.provider === 'claude' ? { permissionMode: 'auto' } : {}) };
    const userId = userDb.getFirstUser()?.id ?? null;
    void runDetachedChatTurn({ sessionId: created.sessionId, userId, content: input.message, options }, { runtime })
      .then((result) => {
        if (result.error) console.error(`[ChatTools] The chat started by session ${callerSessionId} failed: ${result.error}`);
      })
      .catch((error: unknown) => {
        console.error(`[ChatTools] The chat started by session ${callerSessionId} failed:`, error instanceof Error ? error.message : error);
      });

    return { sessionId: created.sessionId, projectPath: created.projectPath, parentSessionId: parentSessionId ?? null };
  },

  /**
   * Sends a message to an existing chat that is not running, which resumes its
   * conversation with that message as the next turn. The turn runs detached, on
   * the model and effort the chat last ran with, so this returns without waiting
   * for the answer. A chat that is running is refused: its agent is reachable
   * through SendMessage, and a new turn would cut off the one in flight.
   */
  async resumeChat(
    callerSessionId: string,
    input: { targetSessionId: string; message: string },
    runtime: ProviderRuntimeGateway = providerRuntimeService,
  ): Promise<{ sessionId: string; projectPath: string | null }> {
    const target = sessionsDb.getSessionById(input.targetSessionId);
    if (!target) {
      throw new AppError(`Session "${input.targetSessionId}" was not found.`, { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    }
    // 'auto' is a Claude permission mode; other providers keep their own default.
    const options = {
      ...(target.model ? { model: target.model } : {}),
      ...(target.effort ? { effort: target.effort } : {}),
      ...(target.provider === 'claude' ? { permissionMode: 'auto' } : {}),
    };
    const userId = userDb.getFirstUser()?.id ?? null;
    // The turn runs under the user's stored tool rules, so the live-process check has to compare those.
    const toolsSettings = readStoredToolsSettings(userId, target.provider as LLMProvider);
    const liveTurnOptions = toolsSettings ? { ...options, toolsSettings } : options;
    if (chatRunRegistry.isProcessing(target.session_id) || (runtime.hasBackgroundWork(target.session_id) && !runtime.acceptsLiveTurn(target.session_id, liveTurnOptions))) {
      throw new AppError(`Chat "${target.session_id}" is still running. Message it with SendMessage instead.`, { code: 'SESSION_BUSY', statusCode: 409 });
    }

    void runDetachedChatTurn({ sessionId: target.session_id, userId, content: input.message, options }, { runtime })
      .then((result) => {
        if (result.error) console.error(`[ChatTools] The chat resumed by session ${callerSessionId} failed: ${result.error}`);
      })
      .catch((error: unknown) => {
        console.error(`[ChatTools] The chat resumed by session ${callerSessionId} failed:`, error instanceof Error ? error.message : error);
      });

    return { sessionId: target.session_id, projectPath: target.project_path };
  },

  /**
   * Sends a message the user wrote outside the composer (the audit view's questions and decisions) to a chat. It joins
   * the chat's queue, so it starts at once when the chat is idle and otherwise goes when the running work is done.
   */
  async sendUserMessage(
    userId: number,
    input: { sessionId: string; content: string },
    runtime: ProviderRuntimeGateway = providerRuntimeService,
  ): Promise<{ sessionId: string }> {
    const session = sessionsDb.getSessionById(input.sessionId);
    if (!session) {
      throw new AppError(`Session "${input.sessionId}" was not found.`, { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    }
    const provider = session.provider as LLMProvider;
    const permissionMode = await sessionPermissionModeService.resolve(provider, session.session_id);
    const toolsSettings = readStoredToolsSettings(userId, provider);
    const options = {
      ...(session.model ? { model: session.model } : {}),
      ...(session.effort ? { effort: session.effort } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(toolsSettings ? { toolsSettings } : {}),
    };
    if (!sessionDraftsDb.appendQueuedMessage(userId, session.session_id, { content: input.content, options, attachments: [] })) {
      throw new AppError('A slash command is queued for this chat, and this message cannot share a turn with it.', { code: 'QUEUE_OCCUPIED', statusCode: 409 });
    }
    // Resolves only when the whole turn is over, so it is not awaited.
    void dispatchQueuedMessages(runtime, session.session_id).catch((error: unknown) => {
      console.error(`[ChatTools] Sending a queued message to session ${session.session_id} failed:`, error instanceof Error ? error.message : error);
    });
    return { sessionId: session.session_id };
  },

  /**
   * Queues `/compact` as the calling chat's next turn, the way the composer
   * queues a message: it runs once the current turn has finished. `continueWith` is
   * queued as the turn after it, in the chat's permission mode, so the agent
   * resumes its work on the compacted context. Refused while the user has a
   * message queued, which a slash command cannot share a turn with.
   */
  async compactChat(sessionId: string, input: { instructions?: string; continueWith?: string }): Promise<{ queued: string; continueWith: boolean }> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    }
    if (session.provider !== 'claude') {
      throw new AppError(`Compacting is only supported for Claude chats, not ${session.provider}.`, { code: 'UNSUPPORTED_PROVIDER', statusCode: 400 });
    }
    const userId = userDb.getFirstUser()?.id;
    if (userId === undefined) {
      throw new AppError('CloudCLI has no user to queue the message for.', { code: 'NO_USER', statusCode: 409 });
    }

    const options = { ...(session.model ? { model: session.model } : {}), ...(session.effort ? { effort: session.effort } : {}) };
    const command = `/compact${input.instructions ? ` ${input.instructions}` : ''}`;
    const permissionMode = await sessionPermissionModeService.resolve('claude', sessionId);
    const then = input.continueWith
      ? { content: input.continueWith, options: { ...options, ...(permissionMode ? { permissionMode } : {}) }, attachments: [] }
      : undefined;

    const result = sessionDraftsDb.appendQueuedMessage(userId, sessionId, { content: command, options, attachments: [], ...(then ? { then } : {}) });
    if (!result) {
      throw new AppError('The user has a message queued for this chat, and /compact cannot share a turn with it.', { code: 'QUEUE_OCCUPIED', statusCode: 409 });
    }
    return { queued: command, continueWith: Boolean(then) };
  },
};
