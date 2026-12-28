import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { projectsDb, sessionPinsDb, sessionsDb } from '@/modules/database/index.js';
import { broadcastSessionUpserted, chatRunRegistry } from '@/modules/websocket/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { killClaudeCliProcesses, listBusyClaudeCliSessions } from '@/modules/providers/services/claude-cli-liveness.service.js';
import { sessionSynchronizerService } from '@/modules/providers/services/session-synchronizer.service.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import { collectToolFilePaths } from '@/modules/providers/shared/tool-file-paths.js';
import type {
  BackgroundTaskSummary,
  FetchHistoryOptions,
  FetchHistoryResult,
  LiveTurnTerms,
  LLMProvider,
  NormalizedMessage,
  SubagentTranscript,
  WorkflowAgentActivity,
} from '@/shared/types.js';
import { AppError, sliceTailPage } from '@/shared/utils.js';

/**
 * One session the running-sessions poll reports as busy.
 *
 * A chat run in progress is listed as before. A session whose turn has ended
 * but whose background tasks are still outstanding is listed with
 * `background: true` and `canInterrupt: false`: the composer stays usable
 * (the runtime accepts a new turn while the work runs) and there is no run to
 * abort — a task is stopped by id through `chat.stop-task` instead. `tasks`
 * rides along on both kinds whenever the session has any.
 *
 * A turn driven outside CloudCLI — the Claude CLI in the Shell view, or a
 * terminal the user opened themselves — is listed the same way, with
 * `canInterrupt: false` because there is no run here to abort, and a
 * `statusText` saying where the work is happening.
 */
type RunningSessionEntry = {
  sessionId: string;
  provider: LLMProvider;
  startedAt: number;
  lastSeq: number;
  background?: true;
  canInterrupt?: false;
  statusText?: string;
  tasks?: BackgroundTaskSummary[];
  /** Set while the next turn can go into the process holding `tasks`; see LiveTurnTerms. */
  liveTurn?: LiveTurnTerms;
  /** Request ids of the permission prompts and questions waiting for the user; absent when there are none. */
  pendingPromptIds?: string[];
};

type CreateAppSessionResult = {
  sessionId: string;
  provider: LLMProvider;
  projectPath: string;
  sessionName: string;
};

type ArchivedSessionListItem = {
  sessionId: string;
  provider: LLMProvider;
  projectId: string | null;
  projectPath: string | null;
  projectDisplayName: string;
  sessionTitle: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isProjectArchived: boolean;
};

type RecentSessionListItem = Pick<
  ArchivedSessionListItem,
  'sessionId' | 'provider' | 'projectId' | 'projectDisplayName' | 'sessionTitle' | 'lastActivity'
>;

/** A pinned thread's parent chat, so Projects can fold the thread under it when the parent is not on a loaded page. */
type PinnedThreadParent = Pick<RecentSessionListItem, 'sessionId' | 'provider' | 'sessionTitle' | 'lastActivity'>;

type PinnedSessionListItem = RecentSessionListItem & {
  parentSessionId: string | null;
  threadParent: PinnedThreadParent | null;
};

// SQLite's CURRENT_TIMESTAMP is UTC without a zone; the client parses ISO times.
const toIsoTimestamp = (timestamp: string | null): string | null => (
  timestamp && /^\d{4}-\d{2}-\d{2} \d{2}:/.test(timestamp) ? `${timestamp.replace(' ', 'T')}Z` : timestamp
);

type RecentSessionsPage = {
  conversations: RecentSessionListItem[];
  total: number;
  hasMore: boolean;
};

type SessionDetails = {
  /** Canonical app-facing session id (may differ from the looked-up id when a provider-native id was given). */
  sessionId: string;
  provider: LLMProvider;
  summary: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isArchived: boolean;
  project: {
    projectId: string;
    path: string;
    fullPath: string;
    displayName: string;
    isStarred: boolean;
    isArchived: boolean;
  } | null;
};

const MAX_CLOUDCLI_SESSION_NAME_WORDS = 4;

function buildCloudCliSessionName(initialMessage: string): string {
  const words = initialMessage.trim().split(/\s+/).filter(Boolean);
  return words.slice(0, MAX_CLOUDCLI_SESSION_NAME_WORDS).join(' ') || 'Untitled Session';
}

/**
 * Stops the processes the app runs for one app session (chat runs, held
 * provider processes, Shell ptys). Lives in the websocket module, which imports
 * this module, so `server/index.ts` hands it over through `setAppSessionProcessStopper`.
 */
type AppSessionProcessStopper = (sessionId: string) => Promise<boolean>;

let appSessionProcessStopper: AppSessionProcessStopper | null = null;

// A stopped CLI can still flush its last transcript line; the archive waits until the file goes quiet.
const TRANSCRIPT_QUIET_PERIOD = 1000;
const TRANSCRIPT_SETTLE_TIMEOUT = 5000;
const TRANSCRIPT_POLL_INTERVAL = 200;

/**
 * Resolves once the file's modification time has not changed for the quiet
 * period, or the timeout passed. A missing file counts as settled.
 */
async function waitForFileToSettle(filePath: string): Promise<void> {
  const deadline = Date.now() + TRANSCRIPT_SETTLE_TIMEOUT;
  let lastModified: number | null = null;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    let modified: number;
    try {
      modified = (await fsp.stat(filePath)).mtimeMs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw error;
    }

    if (modified !== lastModified) {
      lastModified = modified;
      quietSince = Date.now();
    } else if (Date.now() - quietSince >= TRANSCRIPT_QUIET_PERIOD) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, TRANSCRIPT_POLL_INTERVAL));
  }
}

/**
 * Removes one file if it exists.
 */
async function removeFileIfExists(filePath: string): Promise<boolean> {
  try {
    await fsp.unlink(filePath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/**
 * Archive rows need a stable project label even when the owning project is not
 * part of the active sidebar payload. This lightweight resolver keeps the
 * archive API self-contained while still matching the project's stored display
 * name when one exists.
 */
function resolveProjectDisplayName(
  projectPath: string | null,
  customProjectName: string | null | undefined,
): string {
  const trimmedCustomName = typeof customProjectName === 'string' ? customProjectName.trim() : '';
  if (trimmedCustomName.length > 0) {
    return trimmedCustomName;
  }

  if (!projectPath) {
    return 'Unknown Project';
  }

  return path.basename(projectPath) || projectPath;
}

/**
 * Application service for provider-backed session message operations.
 *
 * Callers pass a provider id and this service resolves the concrete provider
 * class, keeping normalization/history call sites decoupled from implementation
 * file layout.
 */
export const sessionsService = {
  /**
   * Lists provider ids that can load session history and normalize live messages.
   */
  listProviderIds(): LLMProvider[] {
    return providerRegistry.listProviders().map((provider) => provider.id);
  },

  /**
   * Returns app-facing ids for provider runs that are currently processing,
   * plus every session whose background work outlived its turn.
   *
   * This is intentionally status-only: callers that only need sidebar activity
   * indicators should not attach to chat streams or request replayed messages.
   */
  async listRunningSessions(): Promise<RunningSessionEntry[]> {
    const entries: RunningSessionEntry[] = chatRunRegistry.listRunningRuns();
    const runningById = new Map(entries.map((entry) => [entry.sessionId, entry]));

    // A turn the CLI started itself in a process CloudCLI keeps is a response
    // in flight like any run, and `chat.abort` interrupts it.
    for (const provider of providerRegistry.listProviders()) {
      for (const { sessionId, startedAt } of provider.runtime.listSelfStartedTurns?.() ?? []) {
        if (runningById.has(sessionId)) {
          continue;
        }
        entries.push({
          sessionId,
          provider: provider.id,
          startedAt,
          lastSeq: chatRunRegistry.getRun(sessionId)?.lastSeq ?? 0,
        });
        runningById.set(sessionId, entries[entries.length - 1]);
      }
    }

    for (const provider of providerRegistry.listProviders()) {
      for (const { sessionId, tasks, liveTurn } of provider.runtime.listBackgroundWork?.() ?? []) {
        const running = runningById.get(sessionId);
        if (running) {
          running.tasks = tasks;
          continue;
        }
        entries.push({
          sessionId,
          provider: provider.id,
          startedAt: Math.min(...tasks.map((task) => task.startedAt)),
          // The completed run stays in the registry for a while, and a client
          // that subscribes with its lastSeq replays the tail it missed.
          lastSeq: chatRunRegistry.getRun(sessionId)?.lastSeq ?? 0,
          background: true,
          canInterrupt: false,
          tasks,
          ...(liveTurn ? { liveTurn } : {}),
        });
        // The process holding this work reports itself busy in the CLI registry too.
        runningById.set(sessionId, entries[entries.length - 1]);
      }
    }

    // The chat-run registry only knows about turns CloudCLI drives itself, so
    // without this a session working under the Claude CLI — including one
    // CloudCLI spawned for its own Shell view — looks idle. A session already
    // listed above keeps its richer entry.
    for (const live of await listBusyClaudeCliSessions()) {
      const session = sessionsDb.getSessionByProviderSessionId(live.providerSessionId);
      if (!session || runningById.has(session.session_id)) {
        continue;
      }

      entries.push({
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        startedAt: live.startedAt,
        lastSeq: chatRunRegistry.getRun(session.session_id)?.lastSeq ?? 0,
        // There is no run here to abort: the turn belongs to a CLI process
        // CloudCLI does not own, so it can be reported but not interrupted.
        canInterrupt: false,
        statusText: 'Running in the Claude CLI',
      });
      runningById.set(session.session_id, entries[entries.length - 1]);
    }

    // A run nobody has open streams its prompts to no one, so this list is how the sidebar learns it is waiting.
    const providers = providerRegistry.listProviders();
    for (const entry of entries) {
      const pending = providers.flatMap((provider) => provider.runtime.permissions?.listPending(entry.sessionId) ?? []);
      if (pending.length > 0) {
        entry.pendingPromptIds = pending.map(({ requestId }) => requestId);
      }
    }

    return entries;
  },

  /**
   * Returns the active conversation feed in true global activity order.
   */
  listRecentSessions(limit: number, offset: number): RecentSessionsPage {
    const page = sessionsDb.getRecentSessionsPage(limit, offset);
    const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();
    const conversations = page.sessions.map((session) => {
      const projectPath = session.project_path?.trim() ? session.project_path : null;
      let project = null;

      if (projectPath) {
        if (!projectCache.has(projectPath)) {
          projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
        }
        project = projectCache.get(projectPath) ?? null;
      }

      return {
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        projectId: project?.project_id ?? null,
        projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        lastActivity: session.updated_at ?? session.created_at ?? null,
      };
    });

    return {
      conversations,
      total: page.total,
      hasMore: offset + conversations.length < page.total,
    };
  },

  /** The sidebar's Projects and Conversations views use the same per-user pin list. */
  listPinnedSessions(userId: number): PinnedSessionListItem[] {
    return sessionPinsDb.list(userId).map((session) => ({
      sessionId: session.session_id,
      provider: session.provider,
      projectId: session.project_id,
      projectDisplayName: resolveProjectDisplayName(session.project_path, session.custom_project_name),
      sessionTitle: session.custom_name?.trim() || session.session_id,
      lastActivity: toIsoTimestamp(session.last_activity),
      parentSessionId: session.parent_session_id,
      threadParent: session.parent_session_id && session.parent_provider ? {
        sessionId: session.parent_session_id,
        provider: session.parent_provider,
        sessionTitle: session.parent_custom_name?.trim() || session.parent_session_id,
        lastActivity: toIsoTimestamp(session.parent_last_activity),
      } : null,
    }));
  },

  /** Pinning is idempotent and never changes session activity or project starring. */
  setSessionPinned(userId: number, sessionId: string, isPinned: boolean): PinnedSessionListItem[] {
    if (isPinned) {
      const session = sessionsDb.getSessionById(sessionId);
      if (!session) {
        throw new AppError('Session was not found.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
      }
      const project = session.project_path ? projectsDb.getProjectPath(session.project_path) : null;
      if (session.isArchived || project?.isArchived) {
        throw new AppError('Restore the archived session or project before pinning.', {
          code: 'SESSION_ARCHIVED', statusCode: 409,
        });
      }
    }
    sessionPinsDb.setPinned(userId, sessionId, isPinned);
    return this.listPinnedSessions(userId);
  },

  /**
   * Resolves the provider-native session id a runtime needs for resume.
   *
   * Callers hand provider runtimes the stable app session id; the provider
   * CLIs/SDKs only understand their own native id, which lives on the session
   * row. Ids without a row are assumed to be provider-native already (direct
   * API callers that reference sessions the watcher has not indexed yet).
   */
  resolveProviderSessionId(sessionId: string | null | undefined): string | null {
    if (!sessionId) {
      return null;
    }

    const session = sessionsDb.getSessionById(sessionId);
    return session ? session.provider_session_id : sessionId;
  },

  /**
   * Normalizes one provider-native event into frontend session message events.
   */
  normalizeMessage(
    providerName: string,
    raw: unknown,
    sessionId: string | null,
  ): NormalizedMessage[] {
    return providerRegistry.resolveProvider(providerName).sessions.normalizeMessage(raw, sessionId);
  },

  /**
   * Allocates a stable app-facing session id before any provider run happens.
   *
   * This is the entry point of the session gateway: the frontend calls this
   * (via `POST /api/providers/sessions`) when the user starts a brand-new
   * chat, navigates to the returned id immediately, and the id never changes
   * for the lifetime of the conversation. The provider-native id is mapped to
   * this row later, when the provider runtime announces it mid-run. Its title
   * comes directly from the first visible CloudCLI message and is limited to
   * four whole words before any provider-owned storage exists.
   * With `parentSessionId` the new chat is a thread of that session. With
   * `noContext` it runs without CLAUDE.md, settings and appended instructions.
   */
  createAppSession(
    provider: LLMProvider,
    projectPath: string,
    initialMessage: string,
    parentSessionId?: string,
    noContext = false,
  ): CreateAppSessionResult {
    const normalizedProjectPath = projectPath.trim();
    if (!normalizedProjectPath) {
      throw new AppError('projectPath is required.', {
        code: 'PROJECT_PATH_REQUIRED',
        statusCode: 400,
      });
    }

    const sessionId = randomUUID();
    const sessionName = buildCloudCliSessionName(initialMessage);
    sessionsDb.createAppSession(sessionId, provider, normalizedProjectPath, sessionName, parentSessionId, noContext);

    return {
      sessionId,
      provider,
      projectPath: normalizedProjectPath,
      sessionName,
    };
  },

  /**
   * Branches a session into an independent one containing its conversation up
   * to and including `upToAnchorId`, or up to but excluding the user message
   * `beforeAnchorId` (the whole thing when neither is given).
   *
   * The source is left completely untouched — this is the "try two approaches"
   * action, not a destructive one.
   */
  async forkSessionById(
    sessionId: string,
    options: { upToAnchorId?: string; beforeAnchorId?: string; title?: string } = {},
  ): Promise<CreateAppSessionResult> {
    const source = sessionsDb.getSessionById(sessionId);
    if (!source) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = source.provider as LLMProvider;
    const fork = providerRegistry.resolveProvider(provider).fork;
    if (!fork) {
      throw new AppError(`Sessions cannot be forked for provider "${provider}".`, {
        code: 'FORK_NOT_SUPPORTED',
        statusCode: 409,
      });
    }

    // A session that has never run has no transcript to copy, so there is
    // nothing a fork of it could resume from.
    if (!source.provider_session_id || !source.jsonl_path) {
      throw new AppError('This session has not produced a transcript yet.', {
        code: 'FORK_SOURCE_NOT_READY',
        statusCode: 409,
      });
    }

    let upToAnchorId = options.upToAnchorId;
    if (options.beforeAnchorId) {
      // The same cut an edit of that message makes: a fork that kept the
      // message would end on a prompt nobody answered.
      const anchor = await sessionsService.resolveEditAnchor(sessionId, options.beforeAnchorId);
      if (!anchor?.found) {
        throw new AppError('That message is not in this session\'s transcript.', {
          code: 'FORK_ANCHOR_NOT_FOUND',
          statusCode: 404,
        });
      }
      if (!anchor.resumeThroughId) {
        throw new AppError('Nothing precedes this message, so a fork before it would be empty.', {
          code: 'FORK_NOTHING_BEFORE',
          statusCode: 409,
        });
      }
      upToAnchorId = anchor.resumeThroughId;
    }

    const sessionName = options.title?.trim()
      || `${source.custom_name?.trim() || 'Session'} (fork)`;

    const forked = await fork.forkSession({
      providerSessionId: source.provider_session_id,
      jsonlPath: source.jsonl_path,
      projectPath: source.project_path ?? '',
      upToAnchorId,
      title: sessionName,
    });

    const forkSessionId = randomUUID();
    sessionsDb.createForkedSession({
      sessionId: forkSessionId,
      provider,
      projectPath: source.project_path ?? '',
      customName: sessionName,
      providerSessionId: forked.providerSessionId,
      jsonlPath: forked.jsonlPath,
      forkedFromSessionId: sessionId,
      // A fork that silently dropped to the catalog default would answer
      // differently from the conversation it was branched from.
      model: source.model,
      effort: source.effort,
      noContext: Boolean(source.no_context),
    });

    await broadcastSessionUpserted(forkSessionId);

    return {
      sessionId: forkSessionId,
      provider,
      projectPath: source.project_path ?? '',
      sessionName,
    };
  },

  /**
   * Resolves the provider-native id only for an explicit user copy action.
   * Normal session payloads continue to expose only the stable app id.
   */
  getProviderSessionId(sessionId: string): string {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (!session.provider_session_id) {
      throw new AppError('This session ID is not available yet.', {
        code: 'PROVIDER_SESSION_ID_NOT_AVAILABLE',
        statusCode: 409,
      });
    }

    return session.provider_session_id;
  },

  /**
   * Fetches persisted history by app session id.
   *
   * Provider and provider-specific lookup hints are resolved from the indexed
   * session metadata in the database. The provider adapter receives the
   * provider-native session id (the one written into transcripts on disk),
   * and every returned message is remapped back to the app session id so
   * provider ids never reach the frontend.
   */
  /**
   * Resolves where a conversation must resume from so that one already-sent
   * message, and everything after it, is replaced.
   *
   * Returns `null` when the provider cannot do this at all, which is how the
   * chat gateway knows to refuse the request rather than silently sending the
   * edit as a new message at the end of the conversation.
   */
  async resolveEditAnchor(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null } | null> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    if (!sessions.resolveEditAnchor) {
      return null;
    }

    return sessions.resolveEditAnchor(sessionId, anchorId);
  },

  /**
   * Whether editing a message on this session's provider means rewinding it on
   * disk first, rather than handing the anchor to the runtime as a resume
   * option.
   *
   * Answering this without doing anything is the point: the rewind moves the
   * session onto a different provider transcript and cannot be undone, so the
   * gateway has to know which shape the run takes before it commits to one.
   */
  providerRewindsForEdit(sessionId: string): boolean {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    return Boolean(providerRegistry.resolveProvider(session.provider as LLMProvider).sessions.rewindSession);
  },

  /**
   * Rewinds a session on disk so `keepThroughId` is the last row it holds.
   *
   * Only call this once the run is admitted — see `providerRewindsForEdit`.
   */
  async rewindSessionForEdit(sessionId: string, keepThroughId: string | null): Promise<void> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    await sessions.rewindSession?.(sessionId, keepThroughId);
  },

  async fetchHistory(
    sessionId: string,
    options: Pick<FetchHistoryOptions, 'limit' | 'offset'> = {},
  ): Promise<FetchHistoryResult> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    // App-created sessions that never produced a provider transcript yet
    // (e.g. first message still streaming) simply have no history.
    if (!session.provider_session_id) {
      return {
        messages: [],
        total: 0,
        hasMore: false,
        offset: options.offset ?? 0,
        limit: options.limit ?? null,
      };
    }

    const provider = session.provider as LLMProvider;
    const providerSessions = providerRegistry.resolveProvider(provider).sessions;
    const providerSessionId = session.provider_session_id;
    const projectPath = session.project_path ?? '';
    const requestedLimit = options.limit ?? null;
    const requestedOffset = options.offset ?? 0;

    // Claude and Codex history readers parse `jsonl_path` itself, so a page
    // can be sliced from the stat-validated full-transcript cache instead of
    // re-parsing the whole file per request. Cursor and OpenCode read their
    // messages from elsewhere (store.db / shared SQLite), so that file's stat
    // says nothing about their history — they stay on the direct path.
    const transcriptPath = provider === 'claude' || provider === 'codex'
      ? session.jsonl_path
      : null;
    const fullHistory = await sessionHistoryCache.getFullHistory({
      sessionId,
      transcriptPath,
      loadFull: () => providerSessions.fetchHistory(sessionId, {
        limit: null,
        offset: 0,
        projectPath,
        providerSessionId,
      }),
    });

    let result: FetchHistoryResult;
    if (fullHistory) {
      // Providers slice with this same helper, so a cached page is identical
      // to what a direct `(limit, offset)` read would have returned.
      const { page, hasMore } = sliceTailPage(fullHistory.messages, requestedLimit, Math.max(0, requestedOffset));
      result = {
        ...fullHistory,
        messages: page,
        hasMore,
        offset: requestedOffset,
        limit: requestedLimit,
      };
    } else {
      result = await providerSessions.fetchHistory(sessionId, {
        limit: requestedLimit,
        offset: requestedOffset,
        projectPath,
        providerSessionId,
      });
    }

    return {
      ...result,
      messages: result.messages.map((message) => ({
        ...message,
        sessionId,
      })),
    };
  },

  /**
   * The absolute file paths the chat's tools and its subagents' tools read or wrote, newest use first. Read from the
   * cached full history, so a chat that was just shown costs no re-parse.
   */
  async listToolFilePaths(sessionId: string): Promise<string[]> {
    const { messages } = await sessionsService.fetchHistory(sessionId);
    return collectToolFilePaths(messages);
  },

  /**
   * Reads what one agent of a workflow run did, for the card that opened it.
   *
   * Not found covers both a provider that spawns no workflow agents and a run
   * that left no transcript for this agent: either way there is nothing to
   * show, and the card says so in one line.
   */
  async readWorkflowAgentActivity(sessionId: string, runId: string, agentId: string): Promise<WorkflowAgentActivity> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    const activity = await sessions.readWorkflowAgentActivity?.(sessionId, runId, agentId);
    if (!activity) {
      throw new AppError(`Workflow agent "${agentId}" was not found.`, {
        code: 'WORKFLOW_AGENT_NOT_FOUND',
        statusCode: 404,
      });
    }

    return activity;
  },

  /** Reads one agent's run by the agent's id, for a transcript whose launch row the client has not loaded. */
  async readSubagentTranscript(sessionId: string, agentId: string): Promise<SubagentTranscript> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    const transcript = await sessions.readSubagentTranscript?.(sessionId, agentId);
    if (!transcript) {
      throw new AppError(`Agent "${agentId}" was not found.`, {
        code: 'SUBAGENT_NOT_FOUND',
        statusCode: 404,
      });
    }

    return transcript;
  },

  /**
   * Resolves one session (by app id, falling back to the provider-native id)
   * to its metadata plus the owning project.
   *
   * This backs deep links like `/session/:sessionId`: the frontend's paginated
   * project payloads only carry each project's first session page, so a
   * session opened directly by URL may not be present client-side at all —
   * this lookup is the authoritative way to learn which project owns it.
   */
  getSessionDetailsById(sessionId: string): SessionDetails {
    const session =
      sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const projectPath = session.project_path?.trim() ? session.project_path : null;
    const project = projectPath ? projectsDb.getProjectPath(projectPath) : null;

    return {
      sessionId: session.session_id,
      provider: session.provider as LLMProvider,
      summary: session.custom_name?.trim() || '',
      createdAt: session.created_at ?? null,
      updatedAt: session.updated_at ?? null,
      lastActivity: session.updated_at ?? session.created_at ?? null,
      isArchived: Boolean(session.isArchived),
      project: project && projectPath
        ? {
            projectId: project.project_id,
            path: projectPath,
            fullPath: projectPath,
            displayName: resolveProjectDisplayName(projectPath, project.custom_project_name),
            isStarred: Boolean(project.isStarred),
            isArchived: Boolean(project.isArchived),
          }
        : null,
    };
  },

  /**
   * Returns archived sessions with enough project metadata for the sidebar to
   * group, filter, open, and restore them without a per-row follow-up query.
   */
  listArchivedSessions(): ArchivedSessionListItem[] {
    const archivedSessions = sessionsDb.getArchivedSessions();
    const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();

    return archivedSessions.map((session) => {
      const projectPath = session.project_path?.trim() ? session.project_path : null;
      let project = null;

      if (projectPath) {
        if (!projectCache.has(projectPath)) {
          projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
        }
        project = projectCache.get(projectPath) ?? null;
      }

      return {
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        projectId: project?.project_id ?? null,
        projectPath,
        projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        createdAt: session.created_at ?? null,
        updatedAt: session.updated_at ?? null,
        lastActivity: session.updated_at ?? session.created_at ?? null,
        isProjectArchived: Boolean(project?.isArchived),
      };
    });
  },

  /**
   * Archives or permanently deletes one persisted session row by id.
   *
   * Soft-delete mirrors the project behavior by toggling `isArchived` so the
   * row disappears from active lists but remains restorable, and archives the
   * session's threads with it (`threadSessionIds`). Force-delete optionally
   * removes the transcript file before deleting the database row; it leaves
   * threads alone, which then show as top-level chats.
   */
  async deleteOrArchiveSessionById(
    sessionId: string,
    options: {
      force?: boolean;
      deletedFromDisk?: boolean;
      /** Stop every CLI process attached to the session first, and let its transcript settle. */
      stopProcesses?: boolean;
    } = {},
  ): Promise<{ sessionId: string; action: 'archived' | 'deleted'; deletedFromDisk: boolean; threadSessionIds: string[] }> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const threadSessionIds = options.force ? [] : sessionsDb.getThreadSessionIds(sessionId, false);
    for (const closingSessionId of [sessionId, ...threadSessionIds]) {
      if (options.stopProcesses) {
        await sessionsService.stopSessionProcesses(closingSessionId);
      } else {
        // A closed chat does not keep its CLI process (and MCP servers) alive.
        // A turn still running is left to finish, as a plain archive always has.
        for (const provider of providerRegistry.listProviders()) {
          provider.runtime.releaseIdleProcess?.(closingSessionId);
        }
      }
    }

    if (!options.force) {
      for (const archivingSessionId of [sessionId, ...threadSessionIds]) {
        sessionsDb.updateSessionIsArchived(archivingSessionId, true);
      }
      return {
        sessionId,
        action: 'archived',
        deletedFromDisk: false,
        threadSessionIds,
      };
    }

    let removedFromDisk = false;
    if (options.deletedFromDisk) {
      // Every file the conversation has lived in, not just the one the row
      // points at now: editing a message on a provider that rewinds by
      // branching moves the session onto a copy and leaves the earlier
      // transcript behind. Deleting only the current one would leave the
      // replaced turns on disk, and unreachable through the app.
      const transcripts = [
        ...(session.jsonl_path ? [session.jsonl_path] : []),
        ...sessionsDb.getSupersededTranscriptPaths(sessionId),
      ];
      for (const transcript of transcripts) {
        removedFromDisk = (await removeFileIfExists(transcript)) || removedFromDisk;
      }
    }

    sessionsDb.clearSupersededProviderSessions(sessionId);
    const deleted = sessionsDb.deleteSessionById(sessionId);
    if (!deleted) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    return {
      sessionId,
      action: 'deleted',
      deletedFromDisk: removedFromDisk,
      threadSessionIds,
    };
  },

  /**
   * Installs the websocket module's stopper for app-owned session processes.
   * Called once from `server/index.ts` at startup.
   */
  setAppSessionProcessStopper(stopper: AppSessionProcessStopper): void {
    appSessionProcessStopper = stopper;
  },

  /**
   * Stops every process attached to one session, then re-indexes its
   * transcript once the file has gone quiet. Re-indexing before the archive
   * flag is set matters: the indexer un-archives a session whose transcript
   * is newer than the row, and an interrupted CLI writes one last line.
   */
  async stopSessionProcesses(sessionId: string): Promise<void> {
    if (!appSessionProcessStopper) {
      throw new AppError('No session process stopper is installed.', {
        code: 'SESSION_PROCESS_STOPPER_MISSING',
        statusCode: 500,
      });
    }

    let stopped = await appSessionProcessStopper(sessionId);

    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (session.provider === 'claude' && session.provider_session_id) {
      stopped = (await killClaudeCliProcesses(session.provider_session_id)) > 0 || stopped;
    }

    if (stopped && session.jsonl_path) {
      await waitForFileToSettle(session.jsonl_path);
      await sessionSynchronizerService.synchronizeProviderFile(session.provider as LLMProvider, session.jsonl_path);
    }
  },

  /**
   * Restores one archived session back into the active sidebar lists, with
   * its archived threads.
   */
  async restoreSessionById(sessionId: string): Promise<{ sessionId: string; isArchived: false }> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    for (const restoringSessionId of [sessionId, ...sessionsDb.getThreadSessionIds(sessionId, true)]) {
      sessionsDb.updateSessionIsArchived(restoringSessionId, false);
      // Lets every open sidebar list the session again without a full refetch.
      await broadcastSessionUpserted(restoringSessionId);
    }
    return { sessionId, isArchived: false };
  },

  /**
   * Renames one session by id without requiring the caller to pass provider.
   */
  renameSessionById(sessionId: string, summary: string): { sessionId: string; summary: string } {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    sessionsDb.updateSessionCustomName(sessionId, summary);
    return { sessionId, summary };
  },
};
