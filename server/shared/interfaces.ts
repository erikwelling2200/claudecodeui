import type {
  AnyRecord,
  BackgroundTaskSummary,
  CacheWarmResult,
  CsharpDocumentRequest,
  CsharpLanguageStatus,
  CliVersionProbe,
  LiveTurnTerms,
  LiveMcpServerStatus,
  FetchHistoryOptions,
  FetchHistoryResult,
  LLMProvider,
  McpScope,
  NormalizedMessage,
  ProviderSkill,
  ProviderSkillListOptions,
  ProviderAuthStatus,
  ProviderCurrentActiveModel,
  ProviderModelsDefinition,
  ProviderMcpServer,
  ProviderSkillCreateInput,
  ProviderSkillRemoveInput,
  ProviderRuntimeContext,
  ProviderRuntimePermissionGateway,
  ProviderRuntimeWriter,
  UpsertProviderMcpServerInput,
  SubagentTranscript,
  WorkflowAgentActivity,
} from '@/shared/types.js';

//----------------- PROVIDER CONTRACT INTERFACES ------------

/**
 * Live execution contract implemented by each provider SDK/CLI adapter.
 *
 * The provider registry owns this adapter as one facet of `IProvider`; runtime
 * execution context is supplied by the application service at call time.
 */
export interface IProviderRuntime {
  run(
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
    context: ProviderRuntimeContext,
  ): Promise<unknown>;
  abort(sessionId: string): boolean | Promise<boolean>;
  permissions?: ProviderRuntimePermissionGateway;
  /**
   * Sessions with background tasks still outstanding, whether or not their
   * turn has ended. Only a runtime that keeps its process open past a turn for
   * such work has anything to report; the others leave this undefined and the
   * running-sessions list falls back to chat runs alone.
   */
  listBackgroundWork?(): Array<{ sessionId: string; tasks: BackgroundTaskSummary[]; liveTurn?: LiveTurnTerms }>;
  /**
   * Sessions whose kept process is in a turn the CLI started on its own after
   * the last turn ended (background work reporting back). No chat run exists
   * for such a turn, so the running-sessions list learns of it only here.
   */
  listSelfStartedTurns?(): Array<{ sessionId: string; startedAt: number }>;
  /**
   * Interrupts a turn listed by `listSelfStartedTurns`, leaving the process and
   * its background work running. Resolves false when the session has no such
   * turn in flight or the interrupt was not acknowledged.
   */
  interruptSelfStartedTurn?(sessionId: string): Promise<boolean>;
  /**
   * Whether a turn with these `chat.send` options would be delivered into the
   * process the session keeps between turns, instead of replacing that process
   * (and stopping any background work). Only a runtime that can take a new
   * turn as streaming input implements it.
   */
  acceptsLiveTurn?(sessionId: string, options: AnyRecord): boolean;
  /**
   * Lets go of the process a session keeps between turns, when no turn is in
   * flight. Returns false when there is none, or a turn is running. Only a
   * runtime that keeps its process past a turn implements it.
   */
  releaseIdleProcess?(sessionId: string): boolean;
  /** Ends every process the runtime keeps, for server shutdown. */
  closeAll?(): void;
  /**
   * Stops one outstanding background task. Resolves false when the session has
   * no live process or that process is not tracking the task — it already
   * settled, or the id was never one of its own. Rejects when the stop does
   * not take, so the caller can report it (`TASK_STOP_FAILED`).
   */
  stopBackgroundTask?(sessionId: string, taskId: string): Promise<boolean>;
  /**
   * Switches the permission mode of the session's live process, so a mode the
   * user picks mid-turn governs the tool calls still to come in that turn.
   * Resolves false when the session has no live process or the mode is not one
   * the runtime knows; the next turn starts with the mode it is sent with anyway.
   */
  setPermissionMode?(sessionId: string, permissionMode: string): Promise<boolean>;
  /**
   * Starts or stops Remote Control in the session's live process. Resolves null
   * when the session has no live process; the next turn then starts it when it
   * is sent with `remoteControl: true`.
   */
  setRemoteControl?(sessionId: string, enabled: boolean): Promise<{ enabled: boolean; sessionUrl: string | null } | null>;
  /**
   * Sends a one-line prompt through a throwaway fork of the session that is never written to disk, so the API reads
   * the conversation from the prompt cache and restarts the cache's lifetime. `options` are those of the session's
   * last turn: a ping sent with other tools, model or folders would not match the cached prompt. Resolves null when
   * the session has nothing to resume yet.
   */
  warmCache?(sessionId: string, options: AnyRecord, context: ProviderRuntimeContext): Promise<CacheWarmResult | null>;
  /**
   * The MCP servers of the session's live process and how each is connected.
   * Resolves null when the session has no live process: its servers connect
   * with the next turn, so there is nothing to report until then.
   */
  listMcpServers?(sessionId: string): Promise<LiveMcpServerStatus[] | null>;
  /**
   * Reconnects one MCP server in the session's live process. Resolves false
   * when the session has no live process; rejects with the SDK's error when
   * the reconnect itself fails.
   */
  reconnectMcpServer?(sessionId: string, serverName: string): Promise<boolean>;
  /**
   * Starts the OAuth sign-in of one MCP server in the session's live process.
   * Resolves null when the session has no live process; `authUrl` is absent
   * when the server needed no sign-in after all.
   */
  authenticateMcpServer?(sessionId: string, serverName: string): Promise<{ authUrl?: string } | null>;
  /**
   * Completes a sign-in started by `authenticateMcpServer` with the URL the
   * provider redirected to, for a browser that could not reach the process's
   * localhost callback. Resolves false when the session has no live process.
   */
  submitMcpOAuthCallback?(sessionId: string, serverName: string, callbackUrl: string): Promise<boolean>;
  /**
   * Adds a user message to the session's turn in flight, so it reaches the
   * model at its next step instead of after the turn. `options` carries the
   * client's `steerId` for the message and the `images`, `files` and `cwd` a
   * `chat.send` turn gets. Resolves false when no turn is in flight that can
   * take it.
   */
  steerTurn?(sessionId: string, command: string, options: AnyRecord): Promise<boolean>;
  /**
   * Interrupts the session's turn so a steered message still waiting goes in at
   * once. Resolves false when that message is not waiting.
   */
  interruptForSteer?(sessionId: string, steerId: string): Promise<boolean>;
  /**
   * Drops a steered message the CLI has not taken yet. Resolves false when that
   * message is not waiting.
   */
  cancelSteer?(sessionId: string, steerId: string): Promise<boolean>;
}

/**
 * Main provider contract for CLI and SDK integrations.
 *
 * Each concrete provider owns its MCP/auth handlers plus the provider-specific
 * logic for converting native events/history into the app's normalized shape.
 */
export interface IProvider {
  readonly id: LLMProvider;
  readonly runtime: IProviderRuntime;
  readonly models: IProviderModels;
  readonly mcp: IProviderMcp;
  readonly auth: IProviderAuth;
  readonly skills: IProviderSkills;
  readonly sessions: IProviderSessions;
  readonly sessionSynchronizer: IProviderSessionSynchronizer;
  /**
   * Transcript branching. Present only for providers that can materialise a
   * prefix of one conversation as an independent, resumable provider session;
   * its absence is what makes "fork session" unavailable.
   */
  readonly fork?: IProviderFork;
}

// ---------------------------
//----------------- PROVIDER FORK INTERFACE ------------
/**
 * Transcript-branching contract for one provider.
 */
export interface IProviderFork {
  /**
   * Copies a session's transcript, up to and including `upToAnchorId` (the
   * whole conversation when omitted), into a brand-new provider session.
   *
   * Returns the new provider-native id and the path of the artifact it wrote,
   * so the caller can insert the database row before the filesystem watcher
   * notices the file and indexes it as an unrelated session.
   */
  forkSession(input: {
    providerSessionId: string;
    jsonlPath: string;
    /** The session's working directory — how providers scope a session lookup. */
    projectPath: string;
    upToAnchorId?: string;
    title?: string;
  }): Promise<{ providerSessionId: string; jsonlPath: string }>;
}

// ---------------------------
//----------------- PROVIDER MODEL INTERFACE ------------
/**
 * Model catalog contract for one provider.
 *
 * Implementations supply CloudCLI's curated predefined models and can inspect
 * provider-native session state. The Providers service merges these immutable
 * source-controlled definitions with user-created SQLite rows at read time.
 */
export interface IProviderModels {
  /**
   * Returns the curated predefined catalog owned by this provider adapter.
   */
  getSupportedModels(): Promise<ProviderModelsDefinition>;

  /**
   * Reads the model the provider itself believes one session is running with.
   *
   * Only consulted for sessions the app has never recorded a model for — a
   * session started directly in the provider CLI, for example. Selecting a
   * model in the app is persisted on the session row instead, so adapters here
   * are read-only and must fall back to the catalog default when the
   * provider-specific lookup finds nothing.
   */
  getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel>;

  /**
   * Reads the permission mode the provider recorded for one session's last
   * prompt, or null when it keeps no such record. Only consulted for sessions
   * the app has not recorded a mode for yet.
   */
  getSessionPermissionMode?(sessionId: string): Promise<string | null>;
}

// ---------------------------
//----------------- PROVIDER AUTH INTERFACE ------------
/**
 * Auth contract for one provider.
 *
 * Implementations should return a complete installation/authentication status
 * without throwing for normal "not installed" or "not authenticated" states.
 */
export interface IProviderAuth {
  /**
   * Checks whether the provider is installed and has usable credentials.
   */
  getStatus(): Promise<ProviderAuthStatus>;
  /**
   * Runs `--version` on the CLI this provider's chats use: the same check
   * `getStatus()` reports as `installed` and `installedVersion`, without the
   * credential lookup (which can take seconds). The providers module's CLI
   * update service reads versions through it.
   */
  checkInstalled(): CliVersionProbe;
}

// ---------------------------
//----------------- PROVIDER SKILLS INTERFACE ------------
/**
 * Skills contract for one provider.
 *
 * Implementations discover provider-native skill markdown locations and return
 * normalized skill records with the exact command syntax expected by that
 * provider. Each skill is read from a `SKILL.md` file under its skill directory.
 */
export interface IProviderSkills {
  /**
   * Lists all skills visible to this provider for the optional workspace.
   */
  listSkills(options?: ProviderSkillListOptions): Promise<ProviderSkill[]>;

  /**
   * Writes one or more global user-scoped skills for this provider.
   *
   * Implementations should install the supplied markdown entries into the
   * provider's writable user skill folder and return the normalized skill
   * records that were written.
   */
  addSkills(input: ProviderSkillCreateInput): Promise<ProviderSkill[]>;

  removeSkill(
    input: ProviderSkillRemoveInput,
  ): Promise<{ removed: boolean; provider: LLMProvider; directoryName: string }>;

  /**
   * The provider's writable user skill folder, or `null` when it has none.
   * Files below it may be edited in place.
   */
  getManagedSkillRoot(): Promise<string | null>;
}

// ---------------------------
//----------------- PROVIDER MCP INTERFACE ------------
/**
 * MCP contract for one provider.
 *
 * Implementations must map provider-native MCP config formats to shared
 * `ProviderMcpServer` records used by routes and frontend state.
 */
export interface IProviderMcp {
  listServers(options?: { workspacePath?: string }): Promise<Record<McpScope, ProviderMcpServer[]>>;
  listServersForScope(scope: McpScope, options?: { workspacePath?: string }): Promise<ProviderMcpServer[]>;
  upsertServer(input: UpsertProviderMcpServerInput): Promise<ProviderMcpServer>;
  removeServer(
    input: { name: string; scope?: McpScope; workspacePath?: string },
  ): Promise<{ removed: boolean; provider: LLMProvider; name: string; scope: McpScope }>;
}

// ---------------------------
//----------------- PROVIDER SESSION INTERFACE ------------
/**
 * Session/history contract for one provider.
 *
 * Implementations normalize provider-specific events and message history into
 * shared transport shapes consumed by API routes and realtime streams.
 */
export interface IProviderSessions {
  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[];
  fetchHistory(sessionId: string, options?: FetchHistoryOptions): Promise<FetchHistoryResult>;

  /**
   * Resolves where a conversation must resume from so that the turn identified
   * by `anchorId`, and everything after it, is replaced.
   *
   * `resumeThroughId` is the last transcript row to KEEP — resuming is
   * inclusive of it — or `null` when the edited turn is the first prompt and
   * the conversation should start over. `found` is false when `anchorId` is not
   * in the transcript, which the caller must report rather than guess at.
   *
   * Implemented only by providers whose transcripts have stable per-row
   * identity; its absence is what makes "edit this message" unavailable.
   */
  resolveEditAnchor?(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null }>;

  /**
   * Rewinds the session so `keepThroughId` is the last row of its
   * conversation, and points the session at whatever provider session now
   * holds it. `null` keeps nothing: the conversation starts over.
   *
   * Implemented only by providers whose runtime cannot resume a transcript
   * partway and have to branch instead. Codex is one — it has no
   * resume-at-a-row, so the rewind is a `thread/fork` that leaves the pre-edit
   * thread on disk and moves the session onto the copy. Providers that can
   * resume partway leave this undefined, and the anchor is handed to their
   * runtime as a resume option instead; that is the difference the edit
   * gateway branches on.
   */
  rewindSession?(sessionId: string, keepThroughId: string | null): Promise<void>;

  /**
   * Reads what one agent of a workflow run did, from the transcript the run
   * wrote for it, with the status its journal gives it. Returns `null` when the
   * run left no transcript for that agent.
   *
   * Implemented only by providers whose runtime spawns workflow agents; its
   * absence is what makes an agent's timeline unavailable in the card.
   */
  readWorkflowAgentActivity?(
    sessionId: string,
    runId: string,
    agentId: string,
  ): Promise<WorkflowAgentActivity | null>;

  /**
   * Reads one agent the session spawned by the agent's own id, without reading
   * the session's history. Returns `null` when the agent left no transcript.
   *
   * Implemented only by providers that keep a transcript file per agent.
   */
  readSubagentTranscript?(sessionId: string, agentId: string): Promise<SubagentTranscript | null>;
}

// ---------------------------
//----------------- PROVIDER SESSION SYNCHRONIZER INTERFACE ------------
/**
 * Session indexing contract for one provider.
 *
 * Implementations scan provider-specific session artifacts on disk and upsert
 * normalized session metadata into the database. The service layer uses this
 * interface for both full rescans and single-file incremental sync triggered
 * by filesystem watcher events.
 */
export interface IProviderSessionSynchronizer {
  /**
   * Scans provider session artifacts and upserts discovered sessions into DB.
   */
  synchronize(since?: Date): Promise<number>;

  /**
   * Parses and upserts one provider artifact file without running a full scan.
   */
  synchronizeFile(filePath: string): Promise<string | null>;
}

// ---------------------------
//----------------- CSHARP LANGUAGE SERVER INTERFACE ------------

/**
 * One running Roslyn language server for one solution, implemented by `RoslynLanguageServer` in the
 * csharp-language module and consumed by that module's service, which keeps one per `.sln`. Tests replace
 * it with a fake so the service's decoding and lifetime logic run without spawning .NET.
 */
export interface ICsharpLanguageServer {
  readonly solutionPath: string;
  /** Load state; `ready` once Roslyn reports that every project of the solution is loaded. */
  getStatus(): CsharpLanguageStatus;
  /** Roslyn's semantic token type names, indexed by the type numbers its semantic tokens carry. */
  getSemanticTokenTypes(): string[];
  /** Opens the document in the server, or replaces its text when the editor buffer changed since the last call. */
  syncDocument(document: CsharpDocumentRequest): void;
  /** Sends one protocol request and resolves with its raw result; rejects on a protocol error or timeout. */
  request(method: string, params: unknown): Promise<unknown>;
  /** Stops the server process. The instance is unusable afterwards. */
  dispose(): void;
}
