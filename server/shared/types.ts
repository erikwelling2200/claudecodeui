import type { IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';

//----------------- HTTP RESPONSE SHAPES ------------
/**
 * Canonical success envelope used by backend APIs that return a structured payload.
 *
 * Use this for route handlers that need a stable `success/data` shape so frontend
 * consumers can parse responses consistently across endpoints.
 */
export type ApiSuccessShape<TData = unknown> = {
  success: true;
  data: TData;
};

/**
 * Generic plain-object record used when parsing loosely typed JSON payloads.
 *
 * Use this only after runtime shape checks, not as a replacement for validated
 * domain models.
 */
export type AnyRecord = Record<string, any>;

// ---------------------------
//----------------- WEBSOCKET TRANSPORT TYPES ------------
/**
 * Minimal websocket client contract used by backend broadcaster services.
 *
 * Any transport object added to `connectedClients` must implement these two
 * members so shared services can safely send JSON strings and check whether the
 * socket is still open before broadcasting.
 */
export type RealtimeClientConnection = {
  readyState: number;
  send(data: string): void;
};

/**
 * Authenticated user payload attached to websocket upgrade requests.
 *
 * Platform and OSS auth flows currently use either `id` or `userId`; both are
 * represented here so websocket handlers can resolve a stable writer user id.
 */
export type AuthenticatedWebSocketUser = {
  id?: string | number;
  userId?: string | number;
  username?: string;
  [key: string]: unknown;
};

/**
 * HTTP upgrade request shape after websocket authentication succeeds.
 *
 * `verifyClient` populates `request.user` with the authenticated payload, and
 * downstream websocket handlers rely on this extended request type.
 */
export type AuthenticatedWebSocketRequest = IncomingMessage & {
  user?: AuthenticatedWebSocketUser;
};

// ---------------------------
//----------------- PROVIDER MESSAGE MODEL ------------
/**
 * Providers supported by the unified server runtime.
 *
 * Use this as the source of truth whenever a function or payload needs to identify
 * a specific LLM integration.
 */
export type LLMProvider = 'claude' | 'codex' | 'cursor' | 'opencode';

/**
 * One selectable model row in a provider model catalog.
 */
export type ProviderModelOption = {
  value: string;
  label: string;
  description?: string;
  /** Stable SQLite row id used only by model-management actions. */
  recordId?: number;
  /** True for user-created rows; false for immutable CloudCLI defaults. */
  isCustom?: boolean;
  effort?: {
    default?: string;
    values: {
      value: string;
      description?: string;
    }[];
  };
};

/**
 * Provider model catalog returned by `GET /api/providers/:provider/models`.
 */
export type ProviderModelsDefinition = {
  OPTIONS: ProviderModelOption[];
  DEFAULT: string;
  /**
   * Reasoning-effort levels a custom entry of this catalog may declare, weakest
   * first; empty for providers without effort support. The Providers service
   * sets it on merged catalogs from the capability matrix, so the model
   * library offers the same levels on every machine. Adapter catalogs omit it.
   */
  EFFORT_LEVELS?: string[];
  /**
   * The user's "use only my models" flag for this provider, set by the
   * Providers service on merged catalogs. While it is true and at least one
   * custom model exists, `OPTIONS` holds only custom models and `DEFAULT` is
   * the first of them; with no custom models the built-ins are listed anyway.
   * Adapter catalogs omit it.
   */
  CUSTOM_MODELS_ONLY?: boolean;
};

/**
 * One persisted custom-model row in the provider model library.
 *
 * Provider modules use this shape at the database boundary. Predefined models
 * never use this type because they remain source-controlled in provider
 * adapters. `modelId` is sent to the provider runtime, while `model` is the
 * user-supplied display name shown in pickers.
 */
export type CustomProviderModelRecord = {
  recordId: number;
  provider: LLMProvider;
  modelId: string;
  model: string;
  sortOrder: number;
  /** NULL for rows that never declared effort levels, including pre-existing rows. */
  effort: CustomProviderModelEffort | null;
};

/**
 * Reasoning-effort levels a user declared for one custom model.
 *
 * `values` holds unique, non-empty level ids drawn from the levels the
 * provider's predefined models declare, and is never empty (an empty
 * declaration is stored as NULL). `default`, when present, is one of `values`
 * and documents the level the provider applies when the composer sends
 * `Default`, mirroring `ProviderModelOption['effort'].default`.
 */
export type CustomProviderModelEffort = {
  values: string[];
  default?: string;
};

/**
 * User-editable values accepted when creating or changing a custom model.
 *
 * `id` must be the exact provider-facing model identifier and cannot contain
 * whitespace. `model` is a concise display name. The provider is supplied by
 * the route path so a row can never be moved across providers accidentally.
 */
export type CustomProviderModelInput = {
  id: string;
  model: string;
  /**
   * Optional reasoning-effort declaration. `undefined` leaves stored metadata
   * untouched on update (and stores none on create) so clients that predate
   * effort metadata keep working; `null` clears it.
   */
  effort?: CustomProviderModelEffort | null;
};

// ---------------------------
//----------------- PROVIDER ACTIVE MODEL TYPES ------------
/**
 * Provider-neutral result for the model that is actively driving a session or
 * provider runtime at the time of lookup.
 *
 * `model` must always be populated. Provider adapters should use the
 * provider-specific lookup method requested by the caller, and only fall back
 * to the provider catalog `DEFAULT` value when the active model cannot be read.
 * `isFallback` marks that case, so a session really running on the catalog
 * default can be told apart from a lookup that found nothing.
 */
export type ProviderCurrentActiveModel = {
  model: string;
  isFallback?: boolean;
};

/**
 * Where a resolved session model came from.
 *
 * `session` means the app has recorded a model for this session (the user
 * picked one, or the session has been sent on at least once) and that value is
 * authoritative. `provider` means the session predates any app-recorded model
 * and the value was read back from the provider's own session state — the case
 * for sessions started directly in a provider CLI. `default` means neither was
 * available and the catalog default is standing in.
 *
 * Routes surface this so the frontend can tell a real selection apart from a
 * placeholder without re-deriving the precedence chain.
 */
export type ProviderSessionModelSource = 'session' | 'provider' | 'default';

/**
 * The model one session runs with, its persisted reasoning effort when one has
 * been recorded, and where the model answer came from.
 *
 * Returned by `providerModelsService.resolveSessionModel` and used by the
 * `/models`, `/cost` and `/status` commands, the active-model route, and the
 * composer's model picker so every surface agrees on one answer.
 */
export type ProviderSessionModel = {
  provider: LLMProvider;
  sessionId: string | null;
  model: string;
  /** NULL means this session has not recorded an effort choice yet. */
  effort: string | null;
  source: ProviderSessionModelSource;
};

/**
 * Message/event variants emitted by provider adapters and normalized transports.
 *
 * Keep this union in sync with event kinds produced by provider session adapters.
 */
export type MessageKind =
  | 'text'
  | 'tool_use'
  | 'tool_result'
  | 'thinking'
  | 'stream_delta'
  | 'stream_end'
  | 'error'
  | 'complete'
  | 'status'
  | 'permission_request'
  | 'permission_resolved'
  // One sentence on what a pending call would do, from a query of its own.
  | 'permission_explanation'
  | 'permission_cancelled'
  | 'session_created'
  | 'history_truncated'
  | 'task_notification'
  | 'task_status'
  // A message sent mid-turn that the CLI has not taken into the turn yet.
  | 'steer_pending'
  // A message sent mid-turn that was dropped before the CLI took it.
  | 'steer_cancelled'
  // Remote Control started or stopped in the session's process, or failed to start.
  | 'remote_control';

/**
 * Event kinds added by the chat gateway layer on top of provider message kinds.
 *
 * These are app-level realtime events (subscription acks, sidebar deltas,
 * project loading progress, protocol failures, scheduled-message changes) that
 * are not produced by any provider adapter. Together with `MessageKind` they
 * form the complete set of `kind` values a websocket client can receive, so
 * the frontend only ever needs one kind-based switch.
 */
export type GatewayEventKind =
  | 'chat_subscribed'
  | 'session_upserted'
  | 'loading_progress'
  | 'protocol_error'
  | 'scheduled_messages_changed'
  // A chat moved to another worktree; clients showing it read its folders again.
  | 'session_worktrees_changed'
  // A comment thread changed; clients showing its document read the threads again.
  | 'comments_changed'
  // A `chat.steer` no turn could take; the sender sends it another way.
  | 'steer_declined';

/**
 * Complete set of `kind` values emitted to websocket clients.
 *
 * Every server-to-client websocket frame carries a `kind` from this union.
 * Provider runtimes emit `MessageKind` values; gateway services emit
 * `GatewayEventKind` values.
 */
export type ServerEventKind = MessageKind | GatewayEventKind;

/** The owning project as it appears inside a `session_upserted` delta. */
export type SessionUpsertedProject = {
  projectId: string;
  path: string;
  fullPath: string;
  displayName: string;
  isStarred: boolean;
};

/**
 * The `session_upserted` sidebar delta, built only by
 * `modules/websocket/services/session-upsert-broadcast.service.ts`.
 *
 * Typed rather than assembled as an untyped object literal because the payload
 * used to be built in two places and silently drifted apart: one copy set
 * `providerSessionId` and the other did not, and nothing could detect it.
 *
 * `providerSessionId` is how a client recognises that a row it is currently
 * showing has been merged into its canonical app-session row, so it is always
 * present — `null` only while the provider has not reported an id yet.
 */
export type SessionUpsertedEvent = {
  kind: 'session_upserted';
  sessionId: string;
  providerSessionId: string | null;
  provider: LLMProvider;
  session: {
    id: string;
    summary: string;
    messageCount: number;
    lastActivity: string;
    /** The session this one is a thread of; null for a top-level chat. */
    parentSessionId: string | null;
    /** The chat's prompt cache is kept warm; live changes arrive as `cache_keepalive` events. */
    cacheKeepalive: boolean;
  };
  project: SessionUpsertedProject | null;
  timestamp: string;
};

//----------------- SESSION PINS ------------

/**
 * A visible pinned session joined to its owning project by the Database module.
 * Providers converts it to a sidebar summary without reading transcripts or
 * depending on project pagination. IDs are stable app IDs. The database returns
 * these records most recent activity first. Nullable project fields support
 * sessions whose project was removed. The `parent_*` fields describe the chat a
 * pinned thread belongs to, and are null unless that chat is active in the same project.
 */
export type SessionPinRecord = {
  session_id: string;
  /** The session this one is a thread of; null for a top-level chat. */
  parent_session_id: string | null;
  provider: LLMProvider;
  project_id: string | null;
  project_path: string | null;
  custom_project_name: string | null;
  custom_name: string | null;
  last_activity: string | null;
  parent_provider: LLMProvider | null;
  parent_custom_name: string | null;
  parent_last_activity: string | null;
};

// ---------------------------

/**
 * Provider-neutral message envelope used in REST responses and realtime channels.
 *
 * Every provider-specific message must be converted into this shape before being
 * emitted outside provider-specific modules.
 */
/**
 * A compaction, as the transcript records it.
 *
 * `running` is the status the CLI sends when it starts compacting, `done` the
 * boundary it sends when it has, `failed` a compaction that did not finish.
 * The token counts and duration only come with a boundary.
 */
export type CompactionInfo = {
  phase: 'running' | 'done' | 'failed';
  /** Whether the user asked for it or the context window did. */
  trigger?: 'manual' | 'auto';
  /** Tokens the conversation held before and after, when the boundary reports them. */
  preTokens?: number;
  postTokens?: number;
  durationMs?: number;
  error?: string | null;
};

export type NormalizedMessage = {
  id: string;
  /**
   * The provider's own identifier for the transcript row this message came
   * from, when the provider has stable per-row identity (today: Claude's
   * `uuid`). It is what "edit this message" and "fork from here" address, so it
   * has to survive a reload — never a value this app synthesized.
   */
  transcriptAnchorId?: string;
  /**
   * Names a message sent while a turn ran: on `steer_pending` while it waits for
   * the CLI to take it, and on the user `text` the turn shows once it has.
   */
  steerId?: string;
  sessionId: string;
  timestamp: string;
  provider: LLMProvider;
  kind: MessageKind;
  /**
   * Monotonic per-run sequence number assigned by the chat run registry when a
   * live event is forwarded to the websocket. History messages loaded over
   * REST do not carry it. Clients use it with `chat.subscribe` to replay only
   * the live events they missed across websocket reconnects.
   */
  seq?: number;
  role?: 'user' | 'assistant';
  content?: string;
  /**
   * The model that produced this assistant message, as the provider reported
   * it on the transcript row (today: Claude's `message.model`, e.g.
   * `claude-opus-5`). Absent on user turns — no provider records which model a
   * request went out with — and absent when the provider named a placeholder
   * such as `<synthetic>`, so a locally-fabricated notice is never labelled
   * with a model it did not run on.
   */
  model?: string;
  /**
   * Optional display-oriented metadata used by providers that need to expose
   * richer transcript artifacts without introducing a brand-new message kind.
   *
   * Current Claude usage:
   * - local slash commands expose parsed command fields
   * - compact summaries are flagged so the UI can treat them differently later
   */
  displayText?: string;
  commandName?: string;
  commandMessage?: string;
  commandArgs?: string;
  isLocalCommand?: boolean;
  isLocalCommandStdout?: boolean;
  isCompactSummary?: boolean;
  /** Id of the subagent or teammate that sent this user-role row; the user did not type it. */
  agentMessageFrom?: string;
  /** Claude session id of the other chat that sent this row, when it is a chat and not a subagent. */
  agentMessageSessionId?: string;
  /** Set on the row that stands in for a compaction, so the UI can draw it as one. */
  compact?: CompactionInfo;
  images?: unknown;
  /** Non-image files attached to a user turn after provider history normalization. */
  files?: unknown;
  toolName?: string;
  toolInput?: unknown;
  toolId?: string;
  toolResult?: {
    content?: string;
    isError?: boolean;
    toolUseResult?: unknown;
    /** When the result was recorded, so the transcript can show how long the call took. */
    timestamp?: string;
  };
  isError?: boolean;
  text?: string;
  tokens?: number;
  canInterrupt?: boolean;
  requestId?: string;
  input?: unknown;
  context?: unknown;
  reason?: string;
  newSessionId?: string;
  status?: string;
  summary?: string;
  tokenBudget?: unknown;
  /**
   * Timeline of everything a subagent did, attached to the `tool_use` that
   * spawned it. Present for Claude `Agent`/`Task` calls and Codex
   * `spawn_agent` calls; absent for every other tool.
   */
  subagentTools?: SubagentActivity[];
  /** Identity and lifecycle of the subagent this `tool_use` spawned. */
  subagent?: SubagentInfo;
  /** The workflow run this `tool_use` launched, read from its journal on disk. */
  workflow?: WorkflowInfo;
  /** Stored memory the reply drew on, when the provider reports it. */
  memoryCitations?: MemoryCitation[];
  toolUseResult?: unknown;
  sequence?: number;
  rowid?: number;
  /**
   * `task_status` fields: one lifecycle event of a background task the live
   * run is tracking. `taskId` is the provider's task handle; `toolUseId` names
   * the call that launched it and is absent on `updated`, which the SDK keys by
   * task id alone. `status` and `summary` above carry the event's own.
   */
  event?: 'started' | 'progress' | 'updated' | 'notification';
  taskId?: string;
  toolUseId?: string;
  taskType?: string;
  workflowName?: string;
  description?: string;
  usage?: TaskUsage;
  outputFile?: string;
  /** A workflow's `progress` only: where each agent the run spawned stands. */
  agents?: WorkflowAgentProgress[];
  [key: string]: unknown;
};

/**
 * What a background task has spent so far, as the CLI reports it on
 * `task_progress` and `task_notification`.
 */
export type TaskUsage = {
  totalTokens: number;
  toolUses: number;
  durationMs: number;
};

/**
 * One background task a live session still has outstanding — a spawned
 * agent, a workflow run or a backgrounded command — as the runtime tracks it
 * from the stream's `task_started` until the event that settles it.
 *
 * `taskId` is the handle a stop request names; `toolUseId` is the call that
 * launched it, which is how the client pairs the task with its card.
 * `startedAt` is the server clock at `task_started`, so a session whose turn
 * has ended can still report how long its work has been going.
 */
export type BackgroundTaskSummary = {
  taskId: string;
  toolUseId: string;
  taskType: string;
  description: string;
  workflowName?: string;
  startedAt: number;
  /**
   * The task was launched by a subagent or workflow agent, not by the
   * session's own turn: its `toolUseId` names a call in that agent's
   * transcript, so no card in this session's transcript matches it. Listed so
   * it can still be stopped; not counted as the session's own work.
   */
  nested?: boolean;
};

/**
 * One MCP server as a session's live process sees it right now, for the `/mcp`
 * view. `status` is the SDK's connection state; `error` is set when it is
 * `failed`. `transport` and `target` (URL or command line) come from the
 * server's config and are absent when the SDK does not report one, as for an
 * in-process SDK server. `toolCount` is only meaningful while connected.
 */
export type LiveMcpServerStatus = {
  name: string;
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled';
  error?: string;
  scope?: string;
  transport?: string;
  target?: string;
  serverVersion?: string;
  toolCount: number;
};

/**
 * What a held Claude process was launched with, in the vocabulary of the
 * `chat.send` options, for a session whose turn has ended while its
 * background work keeps the process open. Present only while that process can
 * take the next turn as streaming input instead of being replaced.
 *
 * These are the options the SDK cannot change on a running query (the model
 * and the permission mode it can). A turn may be delivered into the
 * live process when its options satisfy the rule the Claude runtime applies
 * (`liveTurnTermsAccept`), which the composer mirrors:
 * - `effort` equal (unset and `default` both read as null),
 * - `allowedTools` containing every tool listed here,
 * - `disallowedTools` the same set.
 * Any other turn starts a new process, which stops the background work. The
 * running-sessions list and the turn's `complete` carry this so the composer
 * can tell the two cases apart before sending.
 */
export type LiveTurnTerms = {
  effort: string | null;
  allowedTools: string[];
  disallowedTools: string[];
};

/**
 * Where one agent of a running workflow stands, as the SDK reports it on the
 * run's `task_progress` events.
 *
 * An entry the script has queued but not yet started has no `agentId` and is
 * identified by `index` alone; once the agent runs, `agentId` names the
 * transcript it writes. `lastToolName` and `lastToolSummary` are the agent's
 * own latest tool call — unlike the event's task-level `last_tool_name`, which
 * for a workflow is the current agent's label.
 */
export type WorkflowAgentProgress = {
  index: number;
  label?: string;
  /** The title of the script phase the agent runs under, when it has one. */
  phase?: string;
  agentId?: string;
  model?: string;
  state: 'queued' | 'running' | 'done' | 'failed';
  startedAt?: number;
  lastToolName?: string;
  lastToolSummary?: string;
  promptPreview?: string;
  tokens?: number;
  toolCalls?: number;
  durationMs?: number;
  resultPreview?: string;
};

/**
 * One workflow agent's recorded timeline, read from its transcript on demand
 * when the card is opened — the SDK never streams an agent's own rows to the
 * parent session, so this is the only way to see what it did.
 *
 * `activityCount` is the full length of the timeline; `activity` is capped
 * for transport like a subagent's `subagentTools`.
 */
export type WorkflowAgentActivity = {
  agent: {
    id: string;
    label?: string;
    model?: string;
    status: 'running' | 'completed' | 'failed' | 'stopped';
  };
  activity: SubagentActivity[];
  activityCount: number;
};

/**
 * One agent's run, read on demand from the agent's own transcript by its id.
 * It carries no status: the transcript cannot say whether the agent is done,
 * so the caller takes that from the session's background tasks.
 *
 * `activity` is capped for transport like a subagent's `subagentTools`;
 * `activityCount` is the full length.
 */
export type SubagentTranscript = {
  id: string;
  type?: string;
  description?: string;
  model?: string;
  /** The task the agent was launched with. */
  prompt?: string;
  startedAt?: string;
  activity: SubagentActivity[];
  activityCount: number;
};

/**
 * One agent a workflow run spawned, as its journal records it.
 *
 * `label` and `phase` are whatever the script passed when it spawned the
 * agent; older scripts passed neither. An agent with a `started` record and no
 * `result` or `failed` one is still running as far as the journal knows.
 */
export type WorkflowAgentInfo = {
  id: string;
  label?: string;
  phase?: string;
  /** `stopped` is an agent the journal never settled although the run itself has — abandoned by a stop or a resume that re-ran the step. */
  status: 'running' | 'completed' | 'failed' | 'stopped';
};

/**
 * A `Workflow` tool call's run, attached to the `tool_use` that launched it.
 *
 * `status` follows the same rule as a background agent's: the task
 * notification's word when one exists, else `running` only while the process
 * that launched it is still up, else `stopped`. The agent list and counts come
 * from `<transcriptDir>/journal.jsonl`; both are empty when the run left no
 * journal behind (a fork copies only the parent's transcript).
 */
export type WorkflowInfo = {
  runId: string;
  name: string;
  description?: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  agents: WorkflowAgentInfo[];
  agentCounts: { total: number; completed: number; failed: number; running: number; stopped: number };
  scriptPath?: string;
};

/**
 * One stored memory an assistant reply drew on.
 *
 * Codex appends these to a reply that used its memory files, naming the file
 * and line range it read plus a short note on what it took from there. The
 * transcript shows them as a footnote so a memory-derived claim is traceable
 * rather than arriving as an unattributed assertion.
 */
export type MemoryCitation = {
  /** File and line range that was read, e.g. `MEMORY.md:137-142`. */
  source: string;
  /** What the reply took from that range, when the provider states it. */
  note?: string;
};

/**
 * One entry in a subagent's recorded timeline.
 *
 * Providers store a subagent's work in a separate transcript (Claude:
 * `<session>/subagents/agent-<id>.jsonl`; Codex: a sibling rollout keyed by
 * `agent_thread_id`). Both are flattened into this shape so the transcript can
 * replay a subagent's run with the same renderers the main thread uses.
 *
 * `kind` decides which fields matter: `tool` uses the tool fields, `text` and
 * `thinking` use `content`. Consumers must not assume tool fields exist on the
 * text kinds.
 */
export type SubagentActivity = {
  kind: 'tool' | 'text' | 'thinking';
  timestamp?: string;
  /** Tool-call identity; only set when `kind` is `tool`. */
  toolId?: string;
  toolName?: string;
  toolInput?: unknown;
  toolResult?: { content?: string; isError?: boolean; timestamp?: string } | null;
  /** Message body; only set when `kind` is `text` or `thinking`. */
  content?: string;
};

/**
 * Identity and lifecycle of one spawned subagent, normalized across providers.
 *
 * `status` is `running` until the call that spawned the agent resolves. After
 * that it is whatever the provider reported — Claude's task notification
 * carries one — and `completed` when the provider reported nothing. A failed
 * tool call *inside* the agent is not a failed agent, so it is never inferred
 * from the transcript. A background agent whose session process ended before
 * it reported is `stopped`: no outcome exists and none is coming.
 */
export type SubagentInfo = {
  /** Provider-native agent id — Claude `agentId`, Codex `agent_thread_id`. */
  id: string;
  /** Human-facing label: Claude's agent type, or Codex's assigned nickname. */
  name?: string;
  /** Agent type/preset when the provider records one (Claude `agentType`). */
  type?: string;
  /** One-line task summary shown in the collapsed header. */
  description?: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  /** Model the subagent ran on, when the provider records it. */
  model?: string;
  /**
   * How many activities the agent actually recorded. It exceeds
   * `subagentTools.length` when a long run was truncated for transport, which
   * lets the UI say so instead of silently showing a partial timeline.
   */
  activityCount?: number;
};

/**
 * Output gateway shared by WebSocket and SSE provider runs.
 *
 * Runtime adapters only depend on this structural surface, which keeps them
 * independent from the transport that ultimately delivers normalized events.
 */
export type ProviderRuntimeWriter = {
  send(data: unknown): void;
  setSessionId?(sessionId: string): void;
  userId?: string | number | null;
  isWebSocketWriter?: boolean;
};

export type ProviderPermissionDecision = {
  allow: boolean;
  updatedInput?: unknown;
  message?: string;
  rememberEntry?: unknown;
  /** Permission mode the session switches to as the call is allowed; only a plan approval uses it. */
  permissionMode?: string;
};

export type ProviderRuntimePermissionGateway = {
  resolve(requestId: string, decision: ProviderPermissionDecision): void;
  listPending(sessionId: string): Array<{ requestId: string }>;
};

/**
 * Provider-scoped application capabilities supplied to a runtime for one run.
 *
 * Keeping these lookups outside concrete SDK/CLI adapters prevents the
 * adapters from importing services that resolve back through providerRegistry.
 */
/** Token counts of a cache-warming ping, from the API's usage report for that one request. */
export type CacheWarmResult = {
  /** Tokens served from the prompt cache: the conversation the ping kept warm. */
  cacheReadTokens: number;
  /** Tokens written to the cache; close to the whole conversation when the cache had already expired. */
  cacheWriteTokens: number;
  inputTokens: number;
};

export type ProviderRuntimeContext = {
  resolveProviderSessionId(sessionId: string | null | undefined): string | null;
  resolveResumeModel(
    sessionId: string | undefined,
    requestedModel?: string | null,
  ): Promise<string | undefined>;
  getProviderModels(): Promise<ProviderModelsDefinition>;
  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[];
  isProviderInstalled(): Promise<boolean>;
  /**
   * Builds the SDK query for a run. Production leaves this unset and the
   * runtime uses the SDK's own; tests supply a scripted stream so the hold
   * and background-work paths can be driven without a CLI process.
   */
  createQuery?: (input: { prompt: AsyncIterable<unknown>; options: AnyRecord }) => AsyncIterable<unknown> & {
    // Newer SDKs resolve interrupt() with a control response; callers only await it.
    interrupt(): Promise<unknown>;
    stopTask?(taskId: string): Promise<void>;
    setModel?(model?: string): Promise<void>;
    setPermissionMode?(mode: string): Promise<void>;
    mcpServerStatus?(): Promise<AnyRecord[]>;
    reconnectMcpServer?(serverName: string): Promise<void>;
    mcpAuthenticate?(serverName: string, redirectUri?: string): Promise<AnyRecord>;
    mcpSubmitOAuthCallbackUrl?(serverName: string, callbackUrl: string): Promise<AnyRecord>;
    close?(): void;
  };
  /**
   * Writes the one-sentence description shown under a permission prompt.
   * Production leaves this unset and the runtime uses the explainer service,
   * which spawns a model query of its own; tests replace it so raising a
   * prompt never starts a real, billed CLI run.
   */
  explainToolCall?: (call: { toolName: string; input: unknown }) => Promise<string | null>;
};

export type ProviderRunFunction = (
  command: string,
  options: AnyRecord,
  writer: ProviderRuntimeWriter,
) => Promise<unknown>;

/**
 * Shared options used to fetch historical provider messages.
 *
 * Consumers should pass provider-specific lookup hints (`projectPath`) only
 * when the selected provider requires them.
 *
 * `providerSessionId` is the provider-native session id from the sessions
 * index (transcript file name / provider database key). Provider adapters
 * must use it — never the app-facing session id they were called with — when
 * matching transcript rows on disk, because app-created sessions use an
 * app-allocated id that the provider has never seen.
 */
export type FetchHistoryOptions = {
  projectPath?: string;
  limit?: number | null;
  offset?: number;
  providerSessionId?: string;
};

/**
 * Standardized response payload returned from provider history readers.
 *
 * Use this as the contract for APIs that return paginated conversation history.
 */
export type FetchHistoryResult = {
  messages: NormalizedMessage[];
  total: number;
  hasMore: boolean;
  offset: number;
  limit: number | null;
  tokenUsage?: unknown;
};

// ---------------------------
//----------------- PROVIDER SKILL TYPES ------------
/**
 * Scope where a provider skill definition was discovered.
 *
 * Provider skill adapters should use this to describe the origin of each
 * skill markdown file without leaking provider-specific folder names into route
 * contracts. `repo` is used for Codex repository lookup locations, while
 * `project` is used for providers that treat workspace-local skills as project
 * scoped.
 */
export type ProviderSkillScope = 'user' | 'project' | 'plugin' | 'repo' | 'admin' | 'system';

/**
 * Shared input accepted by provider skill listing operations.
 *
 * Routes pass `workspacePath` when a caller wants project/repository skills for
 * a specific folder. Providers should fall back to the backend process cwd when
 * this option is omitted.
 */
export type ProviderSkillListOptions = {
  workspacePath?: string;
};

/**
 * One supporting file bundled with an uploaded provider skill.
 *
 * `relativePath` is resolved below the installed skill directory and must never
 * be absolute or contain traversal segments. Text files may use `utf8`; binary
 * scripts and assets should use `base64` so JSON transport does not corrupt
 * their bytes.
 */
export type ProviderSkillCreateFile = {
  relativePath: string;
  content: string;
  encoding: 'utf8' | 'base64';
};

/**
 * One skill markdown payload submitted for provider-managed installation.
 *
 * `content` is the raw markdown body that will be written to `SKILL.md`.
 * `directoryName` lets callers control the target folder name explicitly when
 * they want stable filesystem paths that differ from the markdown front matter
 * `name` field. `fileName` is optional upload metadata used only as a final
 * fallback when no directory name or front matter name is present. `files`
 * carries scripts, references, and other files from a complete skill folder.
 */
export type ProviderSkillCreateEntry = {
  content: string;
  directoryName?: string;
  fileName?: string;
  files?: ProviderSkillCreateFile[];
};

/**
 * Shared input accepted by provider skill creation operations.
 *
 * The service layer batches multiple skill definitions in one request. Each
 * entry can contain only markdown or a complete skill folder.
 */
export type ProviderSkillCreateInput = {
  entries: ProviderSkillCreateEntry[];
};

export type ProviderSkillRemoveInput = {
  directoryName: string;
};

/**
 * Normalized skill record returned by provider skill adapters.
 *
 * The `command` value is the exact invocation text the selected provider expects
 * for this skill. Claude plugin skills use a namespaced command such as
 * `/plugin-name:skill-name`, while Codex skills use the `$skill-name` form.
 * `sourcePath` points to the skill markdown file that produced the record so
 * callers can distinguish duplicate skill names across scopes. `managed` is set
 * when the skill lives in the provider's writable user skill folder, the only
 * place `removeSkill` and the editor's save can reach.
 */
export type ProviderSkill = {
  provider: LLMProvider;
  name: string;
  description: string;
  command: string;
  scope: ProviderSkillScope;
  sourcePath: string;
  pluginName?: string;
  pluginId?: string;
  managed?: boolean;
};

/**
 * Internal source descriptor consumed by shared provider skill discovery logic.
 *
 * Concrete provider adapters build these records from their native lookup rules.
 * The shared skills provider then scans `rootDir` for child skill markdown files
 * and uses `commandForSkill` or `commandPrefix` to produce the provider-specific
 * invocation command. Set `recursive` only when a provider stores skills under
 * arbitrary nested folders below the source root.
 */
export type ProviderSkillSource = {
  scope: ProviderSkillScope;
  rootDir: string;
  recursive?: boolean;
  commandPrefix?: '/' | '$';
  commandForSkill?: (skillName: string) => string;
  pluginName?: string;
  pluginId?: string;
};

// ---------------------------
//----------------- SHARED ERROR TYPES ------------
/**
 * Optional metadata used when constructing application-level errors.
 *
 * `statusCode` should reflect the HTTP response status, while `code` identifies
 * the stable machine-readable error category.
 */
export type AppErrorOptions = {
  code?: string;
  statusCode?: number;
  details?: unknown;
};

// ---------------------------
//----------------- MCP TYPES ------------
/**
 * Scope where an MCP server definition is stored and resolved.
 *
 * `user` is global for a user account, `local` is provider-local, and `project`
 * is tied to a specific project path.
 */
export type McpScope = 'user' | 'local' | 'project';

/**
 * Transport protocol used by an MCP server definition.
 */
export type McpTransport = 'stdio' | 'http' | 'sse';

/**
 * Normalized MCP server model exposed to frontend and route handlers.
 *
 * Provider adapters should map provider-native config to this structure before
 * returning results.
 */
export type ProviderMcpServer = {
  provider: LLMProvider;
  name: string;
  scope: McpScope;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  envVars?: string[];
  bearerTokenEnvVar?: string;
  envHttpHeaders?: Record<string, string>;
};

/**
 * Payload for create/update MCP server operations.
 *
 * Routes and services should accept this type, validate it, and then persist it
 * through provider-specific MCP repositories.
 */
export type UpsertProviderMcpServerInput = {
  name: string;
  scope?: McpScope;
  transport: McpTransport;
  workspacePath?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  envVars?: string[];
  bearerTokenEnvVar?: string;
  envHttpHeaders?: Record<string, string>;
};

// ---------------------------
//----------------- PROVIDER AUTH TYPES ------------
/**
 * Records that an API-key style credential is taking precedence over a
 * still-valid subscription login in `~/.claude/.credentials.json`.
 *
 * Claude Code always prefers `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` over
 * the OAuth login written by `claude /login`, so when both exist every request
 * is billed to the key (pay-as-you-go) rather than the subscription — usually
 * without the user realising it. The Claude auth provider fills this in so the
 * settings UI can say which variable won and where it was found; the fix
 * differs per source (unset the variable and restart the server for
 * `process_env`, edit the `env` block of `~/.claude/settings.json` for
 * `settings_file`). It is never set when the login in the credentials file is
 * missing or expired, because then nothing is being bypassed.
 */
export type ProviderAuthSubscriptionOverride = {
  /** The environment variable Claude Code is using instead of the login. */
  variable: 'ANTHROPIC_API_KEY' | 'ANTHROPIC_AUTH_TOKEN';
  /** Where that variable was found: the server process env or the settings.json env block. */
  source: 'process_env' | 'settings_file';
  /** Email recorded in the credentials file for the bypassed login, when known. */
  subscriptionEmail: string | null;
};

/**
 * Authentication status result returned by provider health checks.
 *
 * This shape is consumed by settings/status endpoints to report installation and
 * credential state for each provider.
 */
export type ProviderAuthStatus = {
  installed: boolean;
  provider: LLMProvider;
  /**
   * Version of the CLI the provider runs, as its `--version` printed it
   * (`2.1.295`, `2026.07.20-8cc9c0b`), or null when it is not installed or
   * printed no version.
   */
  installedVersion: string | null;
  authenticated: boolean;
  email: string | null;
  method: string | null;
  error?: string;
  /**
   * Present only when `method` is `api_key` and a valid subscription login is
   * being bypassed; see ProviderAuthSubscriptionOverride. Omitted otherwise so
   * existing consumers that never look for it are unaffected.
   */
  subscriptionOverride?: ProviderAuthSubscriptionOverride;
};

/**
 * What running a CLI's `--version` revealed, as returned by `probeCliVersion`.
 *
 * `installed` says only that the command could be started (or started and was
 * too slow to answer); it ignores the exit code, which is reported separately
 * for callers that also require a clean exit. `version` is null whenever the
 * command did not exit 0 or printed nothing that looks like a version.
 */
export type CliVersionProbe = {
  installed: boolean;
  exitCode: number | null;
  version: string | null;
};

// ---------------------------
//----------------- SHARED DATABASE CREDENTIAL TYPES ------------
/**
 * Safe credential view returned by credential listing APIs.
 *
 * This intentionally excludes the raw credential secret while still exposing
 * metadata needed for UI rendering and management operations.
 */
export type CredentialPublicRow = {
  id: number;
  credential_name: string;
  credential_type: string;
  description: string | null;
  created_at: string;
  is_active: number;
};

/**
 * Result returned after creating a credential record.
 *
 * Use this return shape when callers need the created id and display metadata,
 * but must never receive the stored secret value.
 */
export type CreateCredentialResult = {
  id: number | bigint;
  credentialName: string;
  credentialType: string;
};

// ---------------------------
//----------------- CHAT DRAFT QUEUE TYPES ------------
/**
 * A chat message queued to be sent when its session is next idle, in the shape
 * the composer submits it and `session_drafts.queued_message` stores it.
 *
 * `content` is the message text, `attachments` the JSON-safe descriptors
 * returned by POST /api/assets/files, and `options` the composer's send options
 * (model, effort, permission mode, ...) captured when it was queued. A session
 * has at most one: a message queued while another is waiting is merged into it
 * by the drafts repository. The User module accepts it, the Database module
 * stores and merges it, and the Scheduled Messages dispatcher sends it (read
 * through `readQueuedChatMessage`). `then` is queued once this message's turn
 * has finished, so a slash command such as `/compact` can be followed by a
 * turn of its own.
 */
export type QueuedChatMessage = {
  content: string;
  options?: Record<string, unknown>;
  attachments: unknown[];
  then?: QueuedChatMessage;
};

// ---------------------------
//----------------- PROJECT PERSISTENCE TYPES ------------
/**
 * Canonical project row shape returned by the projects repository.
 *
 * Use this type whenever backend services need to pass around one database
 * project record without leaking raw SQL row typing across modules.
 */
export type ProjectRepositoryRow = {
  project_id: string;
  project_path: string;
  custom_project_name: string | null;
  isStarred: number;
  isArchived: number;
};

/**
 * Result category returned by `projectsDb.createProjectPath`.
 *
 * `created` means a fresh row was inserted, `reactivated_archived` means an
 * existing archived path was accepted and updated, and `active_conflict` means
 * an already-active path blocked project creation.
 */
export type CreateProjectPathOutcome =
  | 'created'
  | 'reactivated_archived'
  | 'active_conflict';

/**
 * Structured result returned by project-path upsert operations.
 *
 * Services should use this result to decide whether a request succeeded,
 * should return a conflict, or needs follow-up retrieval of row metadata.
 */
export type CreateProjectPathResult = {
  outcome: CreateProjectPathOutcome;
  project: ProjectRepositoryRow | null;
};

/**
 * Validation result for user-supplied workspace/project paths.
 *
 * `resolvedPath` is present only when validation succeeds. `error` is present
 * only when validation fails and is suitable for user-facing diagnostics.
 */
export type WorkspacePathValidationResult = {
  valid: boolean;
  resolvedPath?: string;
  error?: string;
};

/**
 * Filesystem and git capabilities the project-folder validator needs.
 *
 * Production wires `validateWorkspacePath`, a directory stat and
 * `git -C <outer> check-ignore -q <inner>`; the Projects create/update flow and
 * the one-time folder import share the defaults, and tests inject fakes so no
 * real directory or repository is needed.
 */
export type ProjectFolderValidationDependencies = {
  validatePath(folderPath: string): Promise<WorkspacePathValidationResult>;
  isDirectory(folderPath: string): Promise<boolean>;
  /** Whether git in `outerFolder` ignores `innerFolder`; `false` when `outerFolder` is not a repository. */
  isIgnoredByGit(outerFolder: string, innerFolder: string): Promise<boolean>;
};

// ---------------------------
//----------------- GIT COMMAND EXECUTION AND WORKTREE MANAGEMENT ------------
/**
 * Captured output of one completed `git` invocation.
 *
 * Returned by `GitCommandRunner` and `GitProcessRunner` implementations so the
 * git and worktree services can read both streams without caring about
 * process plumbing.
 */
export type GitCommandResult = {
  stdout: string;
  stderr: string;
};

/**
 * Executes `git <args>` inside `cwd` and resolves with the captured output.
 *
 * All worktree services receive their git access through this contract so
 * tests can inject a fake runner instead of spawning real processes. The
 * promise must reject (with `stderr` attached when available) on a non-zero
 * exit code.
 */
export type GitCommandRunner = (args: string[], cwd: string) => Promise<GitCommandResult>;

/**
 * Executes `command args...` inside `options.cwd` and resolves with the captured output.
 *
 * This is the `spawnAsync` shape the Git routes module injects into its typed
 * services (branch deletion, branch compare) so their tests can substitute a
 * fake runner. Like `GitCommandRunner`, the promise must reject on a non-zero
 * exit code, with `stderr` attached to the error when available.
 */
export type GitProcessRunner = (
  command: string,
  args: string[],
  options: { cwd: string },
) => Promise<GitCommandResult>;

/**
 * One entry parsed from `git worktree list --porcelain`.
 *
 * This is the raw repository-level view (path/HEAD/branch/flags) before any
 * enrichment with project links or ahead/behind counts. `branch` is null for
 * detached-HEAD worktrees.
 */
export type WorktreePorcelainEntry = {
  path: string;
  headSha: string | null;
  branch: string | null;
  isDetached: boolean;
  isLocked: boolean;
  isPrunable: boolean;
};

/**
 * Fully enriched worktree row served to the UI.
 *
 * Extends the porcelain entry with everything the Worktrees panel renders:
 * dirty-file count, ahead/behind relative to the base branch (the branch
 * checked out in the main worktree), last-commit metadata, and the CloudCLI
 * project row linked to the worktree directory (if one was registered).
 */
export type WorktreeDescriptor = {
  path: string;
  branch: string | null;
  headSha: string | null;
  isMain: boolean;
  isCurrent: boolean;
  isLocked: boolean;
  isDetached: boolean;
  changedFileCount: number;
  ahead: number;
  behind: number;
  lastCommitSubject: string | null;
  lastCommitDate: string | null;
  linkedProjectId: string | null;
  linkedProjectArchived: boolean;
};

/**
 * Response payload of `GET /api/worktrees`.
 *
 * `baseBranch` is the branch checked out in the main worktree — the merge
 * target offered by the UI. `worktrees` always lists the main worktree first.
 */
export type WorktreeListResult = {
  repositoryRoot: string;
  baseBranch: string | null;
  worktrees: WorktreeDescriptor[];
};

// ---------------------------
//----------------- WORKTREE SERVICE INPUTS AND RESULTS ------------
/**
 * Input accepted by the worktree-listing workflow.
 *
 * `projectPath` may point at the main checkout or any linked worktree. The
 * service uses Git to resolve the complete repository-level worktree list.
 */
export type ListWorktreesInput = {
  projectPath: string;
};

/**
 * Input accepted when creating a linked Git worktree.
 *
 * `branch` is checked out when it already exists, otherwise it is created from
 * `baseBranch`. When `baseBranch` is omitted, the main worktree branch is used.
 */
export type CreateWorktreeInput = {
  projectPath: string;
  branch: string;
  baseBranch?: string | null;
};

/**
 * Result of successfully creating a linked Git worktree.
 *
 * `createdBranch` distinguishes a new branch from an existing branch checkout,
 * allowing API clients to accurately describe what Git changed.
 */
export type CreateWorktreeResult = {
  worktreePath: string;
  branch: string;
  createdBranch: boolean;
};

/**
 * Result of atomically creating and registering a worktree for project use.
 *
 * The Worktrees application service compensates the Git creation if project
 * registration fails, so routes only receive this shape after both steps pass.
 */
export type CreateAndOpenWorktreeResult = CreateWorktreeResult & {
  project: WorktreeProjectView;
};

/**
 * Input accepted when registering an existing worktree as a CloudCLI project.
 *
 * The service verifies that `worktreePath` belongs to the repository containing
 * `projectPath` before it creates or restores any project record.
 */
export type OpenWorktreeInput = {
  projectPath: string;
  worktreePath: string;
};

/**
 * Project view returned after a worktree is opened in CloudCLI.
 *
 * This deliberately mirrors the project-selection payload used by the Projects
 * module so the frontend can switch to the worktree without another lookup.
 */
export type WorktreeProjectView = {
  projectId: string;
  path: string;
  fullPath: string;
  displayName: string;
  isStarred: boolean;
  sessions: [];
  sessionMeta: { hasMore: false; total: 0 };
};

/**
 * Input accepted when removing a linked Git worktree.
 *
 * `force` permits removal with local changes. `deleteBranch` requests
 * best-effort branch cleanup after the worktree directory is removed.
 */
export type RemoveWorktreeInput = {
  projectPath: string;
  worktreePath: string;
  force?: boolean;
  deleteBranch?: boolean;
};

/**
 * Result of removing a linked Git worktree.
 *
 * `archivalError` reports best-effort project archival failure after Git has
 * already removed the worktree, allowing callers to represent partial success.
 */
export type RemoveWorktreeResult = {
  removedPath: string;
  branch: string | null;
  branchDeleted: boolean;
  archivedProjectId: string | null;
  archivalError: string | null;
};

/**
 * Input accepted when merging a linked worktree into the main worktree branch.
 *
 * The service verifies both worktrees are clean, supports squash and regular
 * merges, and may remove the source worktree after a successful merge.
 */
export type MergeWorktreeInput = {
  projectPath: string;
  worktreePath: string;
  squash?: boolean;
  message?: string | null;
  removeAfterMerge?: boolean;
};

/**
 * Result of a completed worktree merge.
 *
 * `removedWorktree` is populated only when post-merge removal succeeds.
 * `cleanupError` reports failed optional removal without misrepresenting the
 * already-completed merge as a failure.
 */
export type MergeWorktreeResult = {
  mergedBranch: string;
  targetBranch: string;
  squash: boolean;
  removedWorktree: RemoveWorktreeResult | null;
  cleanupError: string | null;
};

// ---------------------------
//----------------- WORKTREE MODULE DEPENDENCY CONTRACTS ------------
/**
 * Filesystem capability required by the Worktrees module.
 *
 * Production wiring checks the real filesystem; unit tests provide a small
 * deterministic fake so worktree creation never touches developer directories.
 */
export type WorktreeFileSystem = {
  pathExists(candidatePath: string): Promise<boolean>;
};

/**
 * Project-management boundary consumed by Worktrees workflows.
 *
 * The Worktrees module uses this contract instead of importing Database or
 * Projects internals. Production adapters delegate through those modules'
 * `index.ts` barrels, while unit tests supply in-memory functions.
 */
export type WorktreeProjectGateway = {
  getProjectPathById(projectId: string): string | null;
  getProjectByPath(projectPath: string): ProjectRepositoryRow | null;
  createProject(input: {
    projectPath: string;
    customName: string;
  }): Promise<{
    outcome: 'created' | 'reactivated_archived';
    project: { projectId: string };
  }>;
  restoreProject(projectId: string): void | Promise<void>;
  archiveProject(projectId: string): void | Promise<void>;
};

/**
 * Complete application-service surface used by the Worktrees HTTP router.
 *
 * Routes parse transport values and call these functions; they do not import
 * repositories, filesystem adapters, Git runners, or individual service files.
 */
export type WorktreeServices = {
  resolveProjectPath(projectId: string): string;
  list(input: ListWorktreesInput): Promise<WorktreeListResult>;
  create(input: CreateWorktreeInput): Promise<CreateWorktreeResult>;
  createAndOpen(input: CreateWorktreeInput): Promise<CreateAndOpenWorktreeResult>;
  open(input: OpenWorktreeInput): Promise<WorktreeProjectView>;
  merge(input: MergeWorktreeInput): Promise<MergeWorktreeResult>;
  remove(input: RemoveWorktreeInput): Promise<RemoveWorktreeResult>;
};

// ---------------------------
//----------------- WORKTREE CLAIMS MODULE CONTRACTS ------------
/**
 * A set of repositories that are worked on together: a chat writing in one of
 * them claims the same worktree (same folder suffix) of all of them. `repos`
 * holds main-checkout paths, which are project folders. Stored in
 * `~/.claude/worktree-groups.json`, where the worktree-lock hook reads it.
 */
export type LockstepGroup = {
  name: string;
  repos: string[];
};

/** A project's lockstep groups together with the folders they may be built from. */
export type ProjectLockstepGroups = {
  folders: string[];
  groups: LockstepGroup[];
};

/** Input for adding a worktree to a lockstep group or a single repository. */
export type CreateGroupWorktreeInput = {
  projectId: string;
  /** Group name, or the main-checkout path of a repository in no group. */
  unit: string;
  /** Folder suffix of the new worktree: `C:/x/Repo` gets `C:/x/Repo-<suffix>`. */
  suffix: string;
  /** Suffix of the worktree whose HEAD and ignored files are copied; '' is the main checkout. */
  from: string;
};

/**
 * Progress of a background worktree creation, as the find-worktree script
 * writes it. `state` is absent while the script has not reported yet.
 */
export type GroupWorktreeJob = {
  jobId: string;
  state?: 'running' | 'done' | 'failed';
  step?: string;
  error?: string;
  updatedAt?: string;
  [key: string]: unknown;
};

/**
 * Worktree-claims application services consumed by the routes. Listings and
 * claims are passed through as the find-worktree script reports them, so the
 * hook, the agents' skill and this UI read worktrees the same way.
 */
export type WorktreeClaimsServices = {
  getGroups(projectId: string): Promise<ProjectLockstepGroups>;
  saveGroups(projectId: string, groups: LockstepGroup[]): Promise<ProjectLockstepGroups>;
  listWorktrees(projectId: string): Promise<unknown>;
  startCreate(input: CreateGroupWorktreeInput): Promise<{ jobId: string }>;
  readJob(jobId: string): Promise<GroupWorktreeJob | null>;
  listClaims(sessionId: string): Promise<unknown>;
  release(unitKey: string, suffix: string): Promise<unknown>;
  getSessionWorktrees(sessionId: string): Promise<SessionWorktree[]>;
};

/** One repository of a lock unit: its main checkout and the checkout a chat was granted. */
export type SessionWorktreeCheckout = {
  repo: string;
  path: string;
};

/**
 * The worktree a chat works in for one lock unit, recorded when the
 * worktree-lock hook grants it a claim and kept after the lock expires. A
 * chat with no record for a unit works in its main checkout.
 */
export type SessionWorktree = {
  sessionId: string;
  unitKey: string;
  unitName: string;
  /** '' names the main checkout. */
  suffix: string;
  checkouts: SessionWorktreeCheckout[];
  claimedAt: string;
  updatedAt: string;
};

/** A claim as the worktree-lock hook reports it to the app. */
export type SessionWorktreeClaim = {
  unitKey: string;
  unitName: string;
  suffix: string;
  checkouts: SessionWorktreeCheckout[];
};

/** A project folder mapped onto the checkout a chat works in. */
export type SessionFolder = {
  /** The folder the chat reads and writes: the worktree variant, or `mainPath` when the chat is on main. */
  path: string;
  mainPath: string;
  suffix: string;
  unitKey: string | null;
};

//----------------- SESSION BRANCHES ------------

/**
 * The branch a chat last edited a file or committed on in one repository, as
 * the Claude runtime records it after each Edit/Write or `git commit`. Listed
 * in the chat's side panel, and kept after the chat's worktree lock is released.
 */
export type SessionBranch = {
  /** Top level of the repository (or linked worktree) the change was made in. */
  repo: string;
  branch: string;
};

// ---------------------------

export type SessionTaskStatus = 'pending' | 'in_progress' | 'completed';

/** One task of a chat's task list, as the CLI stores it on disk. */
export type SessionTask = {
  id: string;
  subject: string;
  description: string;
  activeForm: string | null;
  status: SessionTaskStatus;
  owner: string | null;
  blockedBy: string[];
};

export type SessionTasksServices = {
  listTasks(sessionId: string): Promise<SessionTask[]>;
  createTask(sessionId: string, input: { subject: string; description: string; activeForm?: string }): Promise<SessionTask>;
  updateTask(sessionId: string, taskId: string, update: { subject?: string; description?: string; activeForm?: string; status?: SessionTaskStatus }): Promise<SessionTask>;
};

// ---------------------------
//----------------- FILE TREE MODULE CONTRACTS ------------
/**
 * One filesystem item returned by the File Tree API.
 *
 * The service populates metadata without following symlinks and recursively
 * attaches `children` only while the requested depth permits traversal. The
 * frontend uses the absolute `path` as the stable identifier for editor and
 * file-operation requests.
 */
export type FileTreeNode = {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size: number;
  modified: string | null;
  permissions: string;
  permissionsRwx: string;
  isSymlink?: boolean;
  /**
   * Set on the top-level node of each folder when a project has several
   * folders; such a node is never renamed or deleted through the API.
   */
  isProjectRoot?: true;
  /** A project folder that is missing on disk; its `children` are empty. */
  isUnavailable?: true;
  /**
   * Set on a project-root node when the chat shown works in a worktree of
   * that folder. `missing` means the worktree folder does not exist and the
   * node lists the main checkout instead.
   */
  worktree?: FileTreeWorktreeInfo;
  /** Absent on a directory whose contents were not listed (below the requested depth). */
  children?: FileTreeNode[];
};

export type FileTreeWorktreeInfo = {
  suffix: string;
  branch: string | null;
  mainPath: string;
  missing?: true;
};

/**
 * Minimal directory-entry shape required during File Tree traversal.
 *
 * Production adapts Node `Dirent` objects to this structural contract. Tests
 * provide small handwritten entries and therefore never read real directories.
 */
export type FileTreeDirectoryEntry = {
  name: string;
  isDirectory(): boolean;
};

/**
 * Minimal file-stat shape used for tree metadata and delete decisions.
 *
 * The numeric mode is converted to octal and rwx strings for the UI. `lstat`
 * supplies symlink state while `stat` is used when deciding file versus folder
 * deletion behavior.
 */
export type FileTreeStats = {
  size: number;
  mtime: Date;
  mode: number;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
};

/**
 * Complete filesystem capability injected into File Tree services.
 *
 * The production composition root delegates these operations to Node's fs
 * APIs. Unit tests provide deterministic path-keyed fakes so service tests
 * cannot inspect, write, rename, or delete developer files.
 */
export type FileTreeFileSystem = {
  access(candidatePath: string): Promise<void>;
  stat(candidatePath: string): Promise<FileTreeStats>;
  lstat(candidatePath: string): Promise<FileTreeStats>;
  openDirectory(directoryPath: string): AsyncIterable<FileTreeDirectoryEntry>;
  realpath(candidatePath: string): Promise<string>;
  readTextFile(filePath: string): Promise<string>;
  writeTextFile(filePath: string, content: string): Promise<void>;
  makeDirectory(directoryPath: string, recursive: boolean): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  removeDirectory(directoryPath: string): Promise<void>;
  unlink(filePath: string): Promise<void>;
  copyFile(sourcePath: string, destinationPath: string): Promise<void>;
  createReadStream(filePath: string): Readable;
};

/**
 * Project lookup boundary consumed by File Tree workflows.
 *
 * File Tree services resolve DB-assigned project ids through this contract and
 * never import the Database module or its repositories directly. The result is
 * `[primary, ...extra folders]`, or `null` when the project does not exist.
 */
export type FileTreeProjectGateway = {
  getProjectFolderPathsById(projectId: string): string[] | null | Promise<string[] | null>;
};

/**
 * Workspace validation boundary used by filesystem browsing and folder creation.
 *
 * The injected validator enforces the configured workspace root and resolves
 * symlinks before the File Tree service exposes or mutates paths.
 */
export type FileTreeWorkspaceGateway = {
  rootPath: string;
  validatePath(candidatePath: string): Promise<WorkspacePathValidationResult>;
  /**
   * Resolves a path readable outside the workspace root — the system temp
   * directory and the Claude projects directory — or `null` when it is not
   * one. Read-only: the write policy is `validatePath` and it does not consult
   * this.
   */
  resolveReadOnlyRootPath(candidatePath: string): Promise<string | null>;
};

/**
 * Uploaded-file record passed from the Multer transport adapter into the File
 * Tree service.
 *
 * Transport-specific field names are normalized so upload workflows do not
 * depend on Express or Multer types.
 */
export type FileTreeUploadedFile = {
  originalName: string;
  temporaryPath: string;
  size: number;
  mimeType: string;
};

/**
 * Logger boundary for expected File Tree diagnostics.
 *
 * Production delegates to the server console. Unit tests use no-op or captured
 * loggers and never patch the global console singleton.
 */
export type FileTreeLogger = {
  error(message: string, error?: unknown): void;
};

/** One file or directory found by a project file search. */
export type FileSearchResult = {
  name: string;
  /** Absolute, with the platform's separators, like `FileTreeNode.path`. */
  path: string;
  /** Relative to `rootPath`, always with `/`. */
  relativePath: string;
  type: 'file' | 'directory';
  /** The project folder the entry belongs to. */
  rootPath: string;
  /** Position of `rootPath` among the project's folders; 0 is the primary folder. */
  rootIndex: number;
  /** The characters of `relativePath` the query matched, as `[start, end)` ranges. */
  matchRanges: Array<[number, number]>;
};

/** In-memory file index the File Tree service searches instead of walking the disk. */
export type FileTreeFileIndex = {
  /** Starts indexing these folders in the background so a first search does not wait. */
  warm(folderPaths: string[]): void;
  /** An empty query matches every entry, in index order. */
  search(
    folderPaths: string[],
    query: string,
    options: { limit: number; type: 'file' | 'any' },
  ): Promise<{ results: FileSearchResult[]; truncated: boolean }>;
};

export type FileTreeFileIndexDependencies = {
  /** Every non-ignored file under the folder, relative to it, with `/` separators. */
  listFiles(folderPath: string): Promise<string[]>;
  /**
   * Reports each change under the folder with its path relative to the folder
   * (`null` when the platform does not say which), until the returned function
   * is called. `onError` means the watcher stopped by itself.
   */
  watchFolder(folderPath: string, onChange: (relativePath: string | null) => void, onError: () => void): () => void;
  readTextFile(filePath: string): Promise<string>;
  logger: FileTreeLogger;
};

/**
 * One line of a project file that matched a content search.
 *
 * `character` points into the whole line and is what the editor jumps to;
 * `highlights` point into `snippet`, which is the line cut down to a window
 * around the first match so a minified file cannot send megabytes per result.
 */
export type FileContentMatch = {
  /** Absolute, with the platform's separators, like `FileTreeNode.path`. */
  path: string;
  /** Relative to `rootPath`, always with `/`. */
  relativePath: string;
  /** The project folder the file belongs to. */
  rootPath: string;
  /** Position of `rootPath` among the project's folders; 0 is the primary folder. */
  rootIndex: number;
  /** 1-based line number. */
  line: number;
  /** 0-based UTF-16 offset of the first match within the line. */
  character: number;
  snippet: string;
  /** Matched ranges within `snippet`, end exclusive. */
  highlights: Array<{ start: number; end: number }>;
};

/**
 * What a content search looks for besides the query itself.
 *
 * `globs` are ripgrep globs (`*.cs` to include, `!*.meta` to exclude).
 * `rootIndexes` picks project folders by their position in the project's
 * folder list, so a client can never name a folder outside the project;
 * absent means every folder.
 */
export type FileContentSearchOptions = {
  regex: boolean;
  globs: string[];
  /** The search stops once this many matching lines were reported. */
  limit: number;
  rootIndexes?: number[];
  sessionId?: string;
};

/**
 * How a running content search reports back: matches arrive in batches while
 * the search is still going, and aborting `signal` ends it early.
 */
export type FileContentSearchRun = {
  signal: AbortSignal;
  onMatches(matches: FileContentMatch[]): void;
};

/** Content search over project folders, injected into the File Tree service. */
export type FileTreeContentSearch = {
  /** `truncated` is true when the search stopped at `options.limit` with more to find. */
  search(
    folderPaths: string[],
    query: string,
    options: FileContentSearchOptions,
    run: FileContentSearchRun,
  ): Promise<{ truncated: boolean }>;
};

export type FileTreeContentSearchDependencies = {
  /**
   * Runs ripgrep with `args` inside `folderPath` and hands over its standard
   * output as whole lines, a batch per chunk read. Aborting `signal` kills the
   * process. Resolves once it exited; `errorOutput` is what it wrote to
   * standard error.
   */
  runRipgrep(
    folderPath: string,
    args: string[],
    run: { signal: AbortSignal; onLines(lines: string[]): void },
  ): Promise<{ exitCode: number | null; errorOutput: string }>;
};

/**
 * Required production dependencies for the File Tree application service.
 *
 * Filesystem, project lookup, workspace policy, MIME detection, concurrency,
 * and logging are all explicit so service construction has no hidden process,
 * repository, or machine-wide defaults.
 */
/** What the caller asks of the operating system's folder dialog. */
export type NativeFolderPickerRequest = {
  multiple?: boolean;
  initialPath?: string;
  title?: string;
};

/**
 * The operating system's own folder dialog, opened on the machine the server
 * runs on. `pick` resolves to the selected absolute paths, or to null when the
 * user cancels.
 */
export type NativeFolderPicker = {
  isAvailable(): boolean;
  pick(request: NativeFolderPickerRequest): Promise<string[] | null>;
};

export type FileTreeServiceDependencies = {
  fileSystem: FileTreeFileSystem;
  projects: FileTreeProjectGateway;
  workspace: FileTreeWorkspaceGateway;
  resolveMimeType(filePath: string): string;
  fileSystemConcurrency: number;
  fileIndex: FileTreeFileIndex;
  contentSearch: FileTreeContentSearch;
  logger: FileTreeLogger;
  /** The OS folder dialog; absent in deployments where the server has no desktop session. */
  nativeFolderPicker?: NativeFolderPicker;
  /** Shows the entry in the host's file manager (Explorer, Finder), selected. */
  revealInFileManager(targetPath: string): void;
  /** Maps project folders onto the worktrees a chat works in; absent in deployments without worktree tracking. */
  sessionFolders?: {
    mapFolders(folders: string[], sessionId: string): SessionFolder[];
  };
  /**
   * Resolves an absolute path inside a provider's user skill folder or the
   * audit directory, or `null` when it is in neither. Those files are readable
   * and writable from every project, so skills and audits can be edited in the
   * editor; absent in tests that do not need it.
   */
  editableFiles?: {
    resolveEditablePath(targetPath: string): Promise<string | null>;
  };
  /** The absolute paths a chat's tools and its subagents' tools read or wrote, newest first; absent in tests that do not need it. */
  sessionToolFiles?: {
    listFilePaths(sessionId: string): Promise<string[]>;
  };
};

/**
 * Complete File Tree application-service surface consumed by HTTP routes.
 *
 * Routes parse transport inputs and call these methods; they never resolve
 * project repositories, validate filesystem ownership, or perform filesystem
 * mutations themselves.
 */
export type FileTreeServices = {
  browseWorkspace(inputPath: string | null): Promise<{
    path: string;
    suggestions: Array<{ path: string; name: string; type: 'directory' }>;
  }>;
  createWorkspaceFolder(folderPath: string): Promise<{ success: true; path: string }>;
  /**
   * Opens the OS folder dialog on the server's machine. `available` is false
   * where there is no dialog to open, which is the client's cue to fall back
   * to the in-app folder browser.
   */
  pickFoldersNatively(request: NativeFolderPickerRequest): Promise<{
    available: boolean;
    cancelled: boolean;
    paths: string[];
  }>;
  /**
   * Every method takes an optional `sessionId`: the chat whose worktrees the
   * project's folders are read through (see `SessionFolder`). Without it the
   * folders are the main checkouts.
   */
  /** `modifiedAt` is the file's mtime in milliseconds, taken before the read, for comparing with `statFile`. */
  readTextFile(projectId: string, filePath: string, sessionId?: string): Promise<{ content: string; path: string; modifiedAt: number }>;
  /** The mtime (milliseconds) and size of a file resolved like `readTextFile`; the editor polls it to notice outside changes. */
  statFile(projectId: string, filePath: string, sessionId?: string): Promise<{ path: string; modifiedAt: number; size: number }>;
  openFile(projectId: string, filePath: string, sessionId?: string): Promise<{ contentType: string; stream: Readable }>;
  /** The full path a possibly relative reference names, resolved the way `readTextFile` resolves it. */
  resolveFilePath(projectId: string, filePath: string, sessionId?: string): Promise<{ path: string; exists: boolean }>;
  /** Opens the host's file manager with the entry selected. */
  revealFile(projectId: string, filePath: string, sessionId?: string): Promise<{ path: string }>;
  saveTextFile(projectId: string, filePath: string, content: string, sessionId?: string): Promise<{
    success: true;
    path: string;
    message: string;
  }>;
  /**
   * The project's top level, `depth` directory levels deep (1 lists only the
   * entries of each folder). A multi-folder project gets one node per folder.
   */
  listProjectFiles(
    projectId: string,
    options?: { respectGitignore: boolean; depth?: number; sessionId?: string },
  ): Promise<FileTreeNode[]>;
  /** The contents of each directory in `paths`, `depth` levels deep, keyed by the path as requested. */
  listDirectoryChildren(
    projectId: string,
    paths: string[],
    options: { respectGitignore: boolean; depth: number; sessionId?: string },
  ): Promise<Record<string, FileTreeNode[]>>;
  /**
   * With `includeSessionFiles` and a `sessionId`, the files that chat's tools used whose path ends in `query` follow the
   * project's results, so a chat's link to a file outside the project still resolves. Their `rootIndex` is -1.
   */
  searchProjectFiles(
    projectId: string,
    query: string,
    options: { limit: number; type: 'file' | 'any'; sessionId?: string; includeSessionFiles?: boolean },
  ): Promise<{ results: FileSearchResult[]; truncated: boolean }>;
  /** Searches inside the project's files; matches are reported through `run` while it runs. */
  searchProjectFileContents(
    projectId: string,
    query: string,
    options: FileContentSearchOptions,
    run: FileContentSearchRun,
  ): Promise<{ truncated: boolean }>;
  createEntry(input: {
    projectId: string;
    parentPath: string;
    type: 'file' | 'directory';
    name: string;
    sessionId?: string;
  }): Promise<{ success: true; path: string; name: string; type: 'file' | 'directory'; message: string }>;
  renameEntry(input: { projectId: string; oldPath: string; newName: string; sessionId?: string }): Promise<{
    success: true;
    oldPath: string;
    newPath: string;
    newName: string;
    message: string;
  }>;
  deleteEntry(input: { projectId: string; targetPath: string; sessionId?: string }): Promise<{
    success: true;
    path: string;
    type: 'file' | 'directory';
    message: string;
  }>;
  storeUploadedFiles(input: {
    projectId: string;
    targetPath: string;
    relativePaths: string[];
    requestedFileCount: number;
    files: FileTreeUploadedFile[];
    sessionId?: string;
  }): Promise<{
    success: true;
    files: Array<{ name: string; path: string; size: number; mimeType: string }>;
    uploadedCount: number;
    requestedFileCount: number;
    targetPath: string;
    message: string;
  }>;
};

// ---------------------------
//----------------- VOICE MODULE CONTRACTS ------------
/**
 * Per-request voice settings parsed from authenticated HTTP headers.
 *
 * The Voice routes create this value from the optional `x-voice-*` headers and
 * pass it to the Voice service. Empty values mean "use the server-configured
 * default"; the backend base URL is intentionally absent because clients must
 * never control the server's outbound destination.
 */
export type VoiceRequestOverrides = {
  apiKey?: string;
  sttModel?: string;
  ttsModel?: string;
  ttsVoice?: string;
  ttsFormat?: string;
};

/**
 * Uploaded audio accepted by the Voice transcription service.
 *
 * Routes translate Multer's transport-specific file object into this minimal
 * shape so the service does not depend on Express or Multer types.
 */
export type VoiceAudioUpload = {
  bytes: Buffer;
  mimeType: string;
  fileName: string;
};

/**
 * Successful speech payload returned by the Voice service.
 *
 * The route copies `contentType` to the client response and pipes `body`
 * without buffering the complete synthesized audio in application memory.
 */
export type VoiceSpeechPayload = {
  contentType: string;
  body: ReadableStream<Uint8Array> | null;
};

/**
 * Explicit service result used by Voice routes instead of transport-aware
 * exceptions.
 *
 * Services return `ok: false` with the exact client status/message for expected
 * backend, validation, and timeout failures. Routes only translate the result
 * into HTTP output, while unexpected programming errors still reject normally.
 */
export type VoiceServiceResult<TValue> =
  | { ok: true; value: TValue }
  | { ok: false; status: number; error: string };

/**
 * Complete application-service surface consumed by the Voice HTTP router.
 *
 * The composition root supplies a concrete implementation with environment
 * configuration and an injected outbound HTTP adapter. Unit tests use the same
 * contract with handwritten fetch fakes and never patch global state.
 */
export type VoiceService = {
  getHealth(): { configured: boolean };
  transcribe(input: {
    audio: VoiceAudioUpload;
    overrides: VoiceRequestOverrides;
  }): Promise<VoiceServiceResult<{ text: string }>>;
  synthesizeSpeech(input: {
    text: string;
    overrides: VoiceRequestOverrides;
  }): Promise<VoiceServiceResult<VoiceSpeechPayload>>;
};

// ---------------------------
//----------------- CLI MODULE CONTRACTS ------------
/**
 * Output boundary used by the CLI and Sandbox services.
 *
 * Production wiring delegates to the real console. Unit tests collect these
 * calls in arrays, which keeps command assertions deterministic and avoids
 * monkey-patching the global console singleton.
 */
export type CliOutput = {
  log(message?: string): void;
  error(message?: string): void;
};

/**
 * Minimal synchronous filesystem surface shared by CLI status reporting and
 * sandbox workspace validation.
 *
 * The production composition root adapts Node's filesystem module. Tests supply
 * path-keyed fakes, so service tests never inspect or modify the real machine.
 */
export type CliFileSystem = {
  pathExists(filePath: string): boolean;
  getFileStats(filePath: string): { size: number; modifiedAt: Date };
};

/**
 * Mutable environment view owned by the CLI application.
 *
 * CLI options update this object before the server starts. Production passes
 * `process.env`; tests pass a plain record to verify option precedence without
 * changing process-wide environment state.
 */
export type CliEnvironment = Record<string, string | undefined>;

/**
 * Package metadata displayed by CLI help, status, version, and update commands.
 *
 * The composition root reads this once from the application package file and
 * injects only the fields the service needs.
 */
export type CliPackageMetadata = {
  version: string;
  homepage?: string;
  bugsUrl?: string;
};

/**
 * Executable CLI application returned by the CLI composition root.
 *
 * The thin executable entrypoint passes `process.argv` arguments to `run` and
 * copies the returned code to `process.exitCode`. Tests invoke the same method
 * directly with isolated dependencies.
 */
export type CliApplication = {
  run(argumentsList: string[]): Promise<number>;
};

/**
 * Sandbox command service consumed by the top-level CLI command dispatcher.
 *
 * Keeping this behind one required dependency lets CLI tests use a tiny fake,
 * while focused Sandbox tests exercise subprocess and filesystem behavior with
 * their own handwritten adapters.
 */
export type SandboxCommandService = {
  execute(argumentsList: string[]): Promise<number>;
};

// ---------------------------
//----------------- CHAT TOOLS SETTINGS TYPES ------------
/**
 * Which user messages get the configured text appended before they reach the
 * provider: none, only the first message of a chat, or every message.
 */
export type ChatToolsAppendMode = 'off' | 'first' | 'every';

/**
 * Server-wide settings of the chat-tools module, stored in `app_config`.
 * The chat-tools service reads and writes them; its routes parse request
 * bodies into a partial of this shape.
 */
export type ChatToolsSettings = {
  appendMode: ChatToolsAppendMode;
  /** Instructions appended to a user message; blank text appends nothing. */
  appendText: string;
  /** Whether the `cloudcli-chat` MCP server (the `set_chat_name` tool) is registered with every provider. */
  renameToolEnabled: boolean;
};

// ---------------------------
//----------------- CSHARP LANGUAGE MODULE CONTRACTS ------------
/**
 * Load state of the Roslyn language server behind one `.sln`, as the code editor shows it.
 * `starting` and `loading` both mean the semantic layer is not there yet; `unavailable` means no
 * solution was found and `notInstalled` no Roslyn install, so the editor keeps only its syntactic coloring.
 */
export type CsharpLanguageServerState = 'starting' | 'loading' | 'ready' | 'failed' | 'unavailable' | 'notInstalled';

/**
 * Where the language server for a `.cs` file stands. `solutionPath` is null when no `.sln` was found
 * above the file; `message` explains a `failed` or `unavailable` state. `semanticRevision` goes up each
 * time Roslyn says earlier semantic tokens are out of date, such as when analysis that was still partial
 * at load completes, so an editor re-fetches its tokens when it changes.
 */
export type CsharpLanguageStatus = {
  state: CsharpLanguageServerState;
  solutionPath: string | null;
  message: string | null;
  semanticRevision: number;
};

/**
 * One `.cs` document as the editor holds it right now. The text is the editor buffer, not the file on
 * disk, so results stay correct for unsaved edits. Line and character are 0-based UTF-16 positions, the
 * same units as the language server protocol and JavaScript strings.
 */
export type CsharpDocumentRequest = {
  filePath: string;
  text: string;
};

/** A {@link CsharpDocumentRequest} plus the caret position the definition or references lookup starts at. */
export type CsharpPositionRequest = CsharpDocumentRequest & {
  line: number;
  character: number;
};

/**
 * One classified identifier from Roslyn's semantic tokens, already decoded from the protocol's
 * relative encoding. `type` is Roslyn's token type name, such as `class`, `struct`, `method` or `parameter`.
 */
export type CsharpSemanticToken = {
  line: number;
  character: number;
  length: number;
  type: string;
};

/**
 * Whether a reference reads or writes the symbol, as Roslyn's document highlights classify it. A
 * definition lookup, and a reference Roslyn calls neither (such as a type name), carries null.
 */
export type CsharpReferenceAccess = 'read' | 'write' | null;

/**
 * One definition or reference location. `preview` is the trimmed source line, so a references list
 * can show context without reading every file. Line and character are 0-based.
 */
export type CsharpLocation = {
  filePath: string;
  line: number;
  character: number;
  preview: string;
  access: CsharpReferenceAccess;
};

/**
 * Semantic results answer only once the solution is loaded; until then they carry the current status so
 * the editor can keep its loading indicator up and ask again.
 */
export type CsharpSemanticResult<TValue> = {
  status: CsharpLanguageStatus;
  result: TValue | null;
};

/**
 * The C# language service consumed by the csharp-language routes. Each call finds the `.sln` above the
 * file, starts its Roslyn server on first use and reuses it after that.
 */
export type CsharpLanguageServices = {
  getStatus(filePath: string): Promise<CsharpLanguageStatus>;
  getSemanticTokens(request: CsharpDocumentRequest): Promise<CsharpSemanticResult<CsharpSemanticToken[]>>;
  findDefinition(request: CsharpPositionRequest): Promise<CsharpSemanticResult<CsharpLocation[]>>;
  findReferences(request: CsharpPositionRequest): Promise<CsharpSemanticResult<CsharpLocation[]>>;
};

/**
 * Which Roslyn language server the code editor uses, and the state of CloudCLI's own copy of it.
 * `source` is `environment` for `ROSLYN_LANGUAGE_SERVER_PATH`, `cloudcli` for the copy installed from settings,
 * `editorExtension` for one bundled with the C# extension of VS Code or Cursor, and null when there is none.
 * `missingRuntime` names the .NET runtime the installed copy needs when no such runtime is on this machine.
 */
export type CsharpServerInstallStatus = {
  source: 'environment' | 'cloudcli' | 'editorExtension' | null;
  executablePath: string | null;
  installedVersion: string | null;
  missingRuntime: string | null;
  installing: boolean;
  error: string | null;
};

export type CsharpServerInstallServices = {
  getInstallStatus(): Promise<CsharpServerInstallStatus>;
  /** Starts downloading the newest Roslyn language server; resolves once the download has started, not finished. */
  startInstall(): Promise<CsharpServerInstallStatus>;
};

// ----------------- COMMENTS ------------

/**
 * Where a comment thread sits in its document, as the quoted passage plus a
 * little text on either side to tell repeated passages apart.
 */
export type CommentAnchor = {
  exact: string;
  prefix: string;
  suffix: string;
};

export type CommentAuthor = 'user' | 'claude';

export type CommentThreadStatus = 'open' | 'resolved';

export type CommentMessage = {
  id: number;
  author: CommentAuthor;
  body: string;
  createdAt: string;
};

/** A review thread on a document: 'plan' (keyed by session id) or 'file' (keyed by absolute path). */
export type CommentThread = {
  id: number;
  targetKind: string;
  targetKey: string;
  anchor: CommentAnchor;
  status: CommentThreadStatus;
  createdAt: string;
  updatedAt: string;
  messages: CommentMessage[];
};
