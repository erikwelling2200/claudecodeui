/**
 * Claude SDK Integration
 *
 * This module provides SDK-based integration with Claude using the @anthropic-ai/claude-agent-sdk.
 * It mirrors the interface of claude-cli.js but uses the SDK internally for better performance
 * and maintainability.
 *
 * Key features:
 * - Direct SDK integration without child processes
 * - Session management with abort capability
 * - Options mapping between CLI and SDK formats
 * - WebSocket message streaming
 */

import crypto from 'crypto';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

import { query } from '@anthropic-ai/claude-agent-sdk';
import type { ElicitationRequest, ElicitationResult, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

import { permissionExplainerService } from '@/modules/providers/services/permission-explainer.service.js';

import {
  appendFilesInputTag,
  buildClaudeUserContent,
  normalizeImageDescriptors
} from '@/shared/image-attachments.js';
import {
  CLAUDE_PREDEFINED_MODELS,
  CLAUDE_ULTRACODE_EFFORT
} from '@/modules/providers/list/claude/claude-models.provider.js';
import { isToolCallDenied } from '@/modules/providers/list/claude/claude-tool-permissions.js';
import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';
import {
  createNotificationEvent,
  notifyBackgroundWorkCompleted,
  notifyRunFailed,
  notifyRunStopped,
  notifyUserIfEnabled
} from '@/modules/notifications/index.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import { recordSessionBranchFromToolUse } from '@/modules/session-branches/index.js';
import { API_KEY_ACCOUNT_ID, applyClaudeBillingEnv, claudeAccounts, claudeBilling, claudeBillingAccountId } from '@/modules/usage/index.js';
import type { ClaudeBilling } from '@/modules/usage/index.js';
import {
  getReportedClaudeContextWindow,
  getReportedClaudeModelContextWindow,
  knownClaudeContextWindow,
  rememberClaudeContextWindow
} from '@/modules/providers/services/provider-token-usage.service.js';
import { appendPromptText, buildAgentSessionEnv, createCompleteMessage, createNormalizedMessage } from '@/shared/utils.js';
import type {
  AnyRecord,
  BackgroundTaskSummary,
  CacheWarmResult,
  LiveMcpServerStatus,
  LiveTurnTerms,
  ProviderModelsDefinition,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';

// The notifications module is still JavaScript, and its defaults (`dedupeKey = null`)
// infer as the only accepted types; this states the shape callers really pass.
const notificationEvent = createNotificationEvent as (event: AnyRecord) => unknown;

type ClaudeQuery = ReturnType<NonNullable<ProviderRuntimeContext['createQuery']>>;

/** The run's writer: the WebSocket writer adds a socket swap for reconnects. */
type ClaudeRuntimeWriter = ProviderRuntimeWriter & { updateWebSocket?(rawWs: unknown): void };

type ActiveSession = {
  instance: ClaudeQuery;
  startTime: number;
  status: 'active' | 'aborted';
  writer: ClaudeRuntimeWriter | null;
  releaseInput: (() => void) | null;
  // The run loop's handle for taking further turns into this process; set once
  // the query exists, carried across the mid-run re-registration.
  liveProcess: LiveProcess | null;
  /** Switches the live process and the run's own approval rules to another permission mode. */
  applyPermissionMode: ((permissionMode: string) => Promise<void>) | null;
};

/** A later turn as `queryClaudeSDK` prepared it, handed to the live process instead of a new query. */
type LiveTurnDelivery = {
  messages: unknown[];
  writer: ClaudeRuntimeWriter;
  sessionSummary: AnyRecord[string];
  /** The turn's own options, read only for the client-facing terms. */
  options: AnyRecord;
  /** The SDK options a new process would have been started with for this turn. */
  sdkOptions: AnyRecord;
  mcpServers: AnyRecord | null;
  providerSessionId: string | null;
  billing: ClaudeBilling;
};

/**
 * What a run loop exposes about its process once the query is up, so a later
 * turn on the same session can be pushed into it as streaming input rather
 * than replacing it — the way the CLI takes a new prompt while background
 * agents keep running.
 */
type LiveProcess = {
  /** The launch options the SDK cannot change on a running query. */
  terms: LiveTurnTerms;
  /** True while the process sits between turns with nothing in flight. */
  canTakeTurn(): boolean;
  /**
   * Pushes the turn into the process. Resolves null without touching the
   * process when it cannot take this turn (it moved on, or an option differs
   * in a way the SDK cannot apply live); the caller then starts a new one.
   * Otherwise resolves with a promise that settles when the turn ends.
   */
  deliverTurn(turn: LiveTurnDelivery): Promise<{ settled: Promise<void> } | null>;
  /**
   * Interrupts a turn that was delivered into the process without tearing
   * the process down: the turn settles on the `result` the interrupt ends it
   * with, and the process then waits for the next turn. The CLI's interrupt
   * stops the background tasks it has running (seen through SDK 0.3.165
   * against a real CLI); anything that survives keeps reporting. False when
   * the turn in flight is the one the process was started for, which an abort
   * stops as it always has.
   */
  interruptTurn(): Promise<boolean>;
  /**
   * Adds a user message to the turn in flight, the way the CLI takes a message
   * typed while it works: it reaches the model at the next tool boundary, or,
   * should the turn end first, runs as a turn of its own that the client sees
   * as part of this one. False when no turn is in flight.
   *
   * The client is told with `steer_pending` until the CLI takes it, and then
   * gets it as the user message it is, at that point in the turn.
   */
  steerTurn(messages: unknown[], steer: { steerId: string; content: string }): boolean;
  /**
   * Interrupts the turn in flight so a steered message still waiting goes in
   * at once: the CLI keeps the message and runs it next. False when the message
   * is not waiting (anymore).
   */
  interruptForSteer(steerId: string): Promise<boolean>;
  /**
   * Drops a steered message the CLI has not taken yet, and tells the client
   * with `steer_cancelled`. False when the CLI took it already.
   */
  cancelSteer(steerId: string): Promise<boolean>;
  /**
   * Makes a stop stick after its interrupt: kills the process at once when the
   * CLI did not acknowledge the interrupt, and otherwise when the turn in flight
   * has not ended within STOP_GRACE_MS. The run then ends without a word to
   * the client, which the stop already told.
   */
  ensureStopped(interrupted: boolean): void;
  /**
   * When the turn in flight is one the CLI started on its own (to report
   * background work that finished after the last `result`), the time it
   * started; null otherwise. No chat run exists for such a turn.
   */
  selfStartedTurnSince(): number | null;
  /**
   * Interrupts a turn the CLI started on its own. The process and any
   * background work it still runs stay up. False when no such turn is in
   * flight, or the CLI did not acknowledge the interrupt.
   */
  interruptSelfStartedTurn(): Promise<boolean>;
};

type ToolApprovalDecision = AnyRecord | null;

/** A pending approval's resolver, carrying the lookup fields getPendingApprovalsForSession reads. */
type ToolApprovalResolver = ((decision: ToolApprovalDecision) => void) & AnyRecord;

/**
 * A context-window reading. `used` is what the window holds; `total` is its size.
 */
type TokenBudget = {
  used: number;
  total: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheTokens?: number;
  breakdown: { input: number; output: number };
};

const activeSessions = new Map<string, ActiveSession>();
// Outstanding background tasks per live session, keyed like activeSessions. An
// entry lives exactly as long as the map entry it shadows: cleared when the
// session is removed, and reset when a newer run takes the key over.
const backgroundWork = createBackgroundWorkTracker();
const pendingToolApprovals = new Map<string, ToolApprovalResolver>();
// The claude.ai session URL of each live process with Remote Control on, keyed
// like activeSessions. The bridge runs inside the process and ends with it.
const remoteControlUrls = new Map<string, string>();
// Sessions cancelled via abort-session. The abort handler already sent the
// terminal `complete` (aborted: true) to the client, so the run loop must not
// emit a second one when its generator winds down.
const abortedSessionIds = new Set<string>();
// Sessions whose abort is still running. Interrupting takes seconds, and the
// stop can be asked for again in that window — from a second client, or from
// Escape pressed again — so the first request owns the interrupt and the rest
// report the stop that is already under way.
const abortsInFlight = new Set<string>();
// Query instances interrupted because a newer run took over their session id
// (see addSession). Their run loops must stay silent on wind-down: the map
// entry, the abort flag, and all client-facing events belong to the new run.
const supersededInstances = new WeakSet<ClaudeQuery>();
// Query instances killed because a stop's interrupt did not end their turn.
// Their run loops wind down like an aborted run: the stop already sent `complete`.
const killedInstances = new WeakSet<ClaudeQuery>();
// The latest stop per app session, numbered, so a run still starting up can
// tell a stop that arrived before it had a process to interrupt.
let stopCount = 0;
const lastStopBySession = new Map<string, number>();

// How long a stop waits for the CLI to acknowledge its interrupt, and then
// for the turn to actually end, before it kills the process instead.
const INTERRUPT_ACK_MS = 3000;
const STOP_GRACE_MS = 5000;

// How often a run not on the first subscription in the order looks whether a better one has room again.
const SUBSCRIPTION_CHECK_MS = 60_000;

/** Sends the CLI an interrupt; false when it fails or is not acknowledged within INTERRUPT_ACK_MS. */
async function requestInterrupt(instance: ClaudeQuery, sessionId: string | null): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      instance.interrupt().then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), INTERRUPT_ACK_MS); }),
    ]);
  } catch (error) {
    console.error(`Error interrupting session ${sessionId}:`, (error as Error)?.message || error);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const TOOL_APPROVAL_TIMEOUT_MS = parseInt(process.env.CLAUDE_TOOL_APPROVAL_TIMEOUT_MS ?? '', 10) || 15 * 60 * 1000;

// Passed to the spawned CLI as CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: how long, once
// its stdin has ended, it waits for still-running background *agents* before
// killing them.
//
// Stdin itself is never ended on a timer. A session's process stays up between
// turns for as long as the chat is open, so its MCP servers and background work
// survive and every later turn goes into it as streaming input (see LiveProcess).
// It is let go only when the chat is archived or deleted
// (`releaseClaudeSDKIdleProcess`), when a turn needs a process launched with other
// options (`releaseHeldSession`), on an abort of the turn it was started for, and
// at server shutdown (`closeAllClaudeSDKProcesses`). Ending stdin is what the CLI
// reads as "print wind-down", which also kills background *shells* after a short
// grace period.
const BG_WAIT_CEILING_MS = 30 * 60 * 1000;

const TOOLS_REQUIRING_INTERACTION = new Set(['AskUserQuestion', 'ExitPlanMode']);

// The mode that settles approval without ever calling `canUseTool`, so
// anything that has to reach the UI in it must be asked for from a PreToolUse
// hook instead. Auto mode still routes interactive tools to the callback.
const MODES_SKIPPING_CAN_USE_TOOL = new Set(['bypassPermissions']);

// Grace on top of the approval wait, so a hook's own timeout cannot fire first
// and deny a prompt the user is still reading.
const HOOK_TIMEOUT_GRACE_SECONDS = 30;

// A grant left behind by an approval the model never acted on must not sit
// there approving a matching call minutes later.
const ONE_SHOT_GRANT_TTL_MS = 2 * 60 * 1000;

/** A PreToolUse hook's verdict in the shape the SDK reads it from. */
function preToolUseDecision(
  permissionDecision: 'allow' | 'deny' | 'ask',
  permissionDecisionReason?: string,
) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision,
      ...(permissionDecisionReason ? { permissionDecisionReason } : {}),
    },
  };
}

/**
 * What a one-shot grant matches the model's retry on. A retried call gets a new
 * `tool_use_id`, so the grant keys on what the call does: its whole input,
 * less the model's free-text `description`, which is the part most likely to be
 * reworded on a retry and the only part that changes nothing. Every other field
 * counts — a retry that adds `dangerouslyDisableSandbox` or moves to the
 * background is not the call the user approved.
 */
function grantKey(toolName: string, input: unknown): string {
  let fields = input;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    // Sorted, since a retry need not list its fields in the same order.
    fields = Object.fromEntries(
      Object.entries(input as AnyRecord)
        .filter(([key]) => key !== 'description')
        .map(([key, value]) => [key, key === 'command' && typeof value === 'string' ? value.trim() : value])
        .sort(([a], [b]) => a.localeCompare(b)),
    );
  }
  try {
    return `${toolName}:${JSON.stringify(fields) ?? ''}`;
  } catch {
    return `${toolName}:<unserializable>`;
  }
}

/**
 * Tells the model that the call the classifier refused was approved by the
 * user. The CLI's own note after a `retry` only says the model "may retry",
 * next to a refusal that invites it to work around the call instead, and a
 * reworded retry misses the grant and goes back to the classifier.
 */
function approvedRetryInstruction(toolName: string, input: unknown): string {
  const command = (input as AnyRecord | null)?.command;
  const quoted = typeof command === 'string' ? `\n\n\`\`\`\n${command}\n\`\`\`` : '';
  return `The user approved the ${toolName} call the auto mode classifier just refused. Run that call again now with exactly the`
    + ` same input${quoted ? ', this command' : ''}, and do not work around it. Only the identical call is approved: a changed one`
    + ` goes back to the classifier.${quoted}`;
}

// An MCP server's request for input travels as a permission request under this
// name. It is not a tool the model can call: the name routes the request to the
// client's McpElicitation panel and keys it in the pending-approval list, so a
// page refresh replays it like any other prompt.
const MCP_ELICITATION_TOOL_NAME = 'McpElicitation';

/**
 * Turns the client's answer to an McpElicitation request into the MCP result.
 * The panel accepts with `updatedInput.content` and declines with a denial. No
 * answer at all (an abort, a closed run) is `cancel`, never an invented accept.
 */
function toElicitationResult(decision: ToolApprovalDecision, mode: ElicitationRequest['mode']): ElicitationResult {
  if (!decision || decision.cancelled) {
    return { action: 'cancel' };
  }
  if (!decision.allow) {
    return { action: 'decline' };
  }
  // A URL request is accepted without content: accepting is consent to open
  // the page, and the server learns the outcome from the page itself.
  if (mode === 'url') {
    return { action: 'accept' };
  }
  const content = (decision.updatedInput as AnyRecord | undefined)?.content;
  const fields: Record<string, string | number | boolean | string[]> = {};
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    for (const [key, value] of Object.entries(content as AnyRecord)) {
      // Form fields are flat primitives, or string lists for multi-select.
      const isPrimitive = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
      const isStringList = Array.isArray(value) && value.every((item) => typeof item === 'string');
      if (isPrimitive || isStringList) {
        fields[key] = value as string | number | boolean | string[];
      }
    }
  }
  return { action: 'accept', content: fields };
}

// Ultracode is a session-scoped setting rather than an SDK effort level: it pairs xhigh
// effort with standing dynamic-workflow orchestration, and the CLI only honours it when
// Workflows are enabled. The catalog offers it as an effort choice for the picker, so the
// selection is translated back into the two options the SDK actually understands here.
const ULTRACODE_SDK_EFFORT = 'xhigh';

function resolveClaudeEffort(
  model: string,
  effort: unknown,
  modelsDefinition: ProviderModelsDefinition = CLAUDE_PREDEFINED_MODELS,
): string | undefined {
  const selectedModel = modelsDefinition?.OPTIONS?.find((option) => option.value === model) || null;
  const allowedEfforts = selectedModel?.effort?.values
    ?.map((value) => value.value) || [];
  return typeof effort === 'string' && effort !== 'default' && allowedEfforts.includes(effort)
    ? effort
    : undefined;
}

/**
 * Writes the resolved effort choice onto the SDK options, expanding `ultracode` into the
 * xhigh effort level plus the session-scoped settings it requires.
 * @param {Object} sdkOptions - SDK options being built
 * @param {string|undefined} resolvedEffort - Catalog-validated effort selection
 */
function applyClaudeEffort(sdkOptions: AnyRecord, resolvedEffort: string | undefined) {
  if (!resolvedEffort) {
    return;
  }

  if (resolvedEffort !== CLAUDE_ULTRACODE_EFFORT) {
    sdkOptions.effort = resolvedEffort;
    return;
  }

  sdkOptions.effort = ULTRACODE_SDK_EFFORT;
  sdkOptions.settings = {
    ...(sdkOptions.settings || {}),
    ultracode: true,
    enableWorkflows: true
  };
}

function createRequestId() {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return crypto.randomBytes(16).toString('hex');
}

type ToolApprovalWaitOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  onCancel?: (reason: string) => void;
  metadata?: AnyRecord;
};

function waitForToolApproval(requestId: string, options: ToolApprovalWaitOptions = {}): Promise<ToolApprovalDecision> {
  const { timeoutMs = TOOL_APPROVAL_TIMEOUT_MS, signal, onCancel, metadata } = options;

  return new Promise<ToolApprovalDecision>(resolve => {
    let settled = false;

    const finalize = (decision: ToolApprovalDecision) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(decision);
    };

    let timeout: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      pendingToolApprovals.delete(requestId);
      if (timeout) clearTimeout(timeout);
      if (signal && abortHandler) {
        signal.removeEventListener('abort', abortHandler);
      }
    };

    // timeoutMs 0 = wait indefinitely (interactive tools)
    if (timeoutMs > 0) {
      timeout = setTimeout(() => {
        onCancel?.('timeout');
        finalize(null);
      }, timeoutMs);
    }

    const abortHandler = () => {
      onCancel?.('cancelled');
      finalize({ cancelled: true });
    };

    if (signal) {
      if (signal.aborted) {
        onCancel?.('cancelled');
        finalize({ cancelled: true });
        return;
      }
      signal.addEventListener('abort', abortHandler, { once: true });
    }

    const resolver: ToolApprovalResolver = (decision) => {
      finalize(decision);
    };
    // Attach metadata for getPendingApprovalsForSession lookup
    if (metadata) {
      Object.assign(resolver, metadata);
    }
    pendingToolApprovals.set(requestId, resolver);
  });
}

function resolveToolApproval(requestId: string, decision: ToolApprovalDecision) {
  const resolver = pendingToolApprovals.get(requestId);
  if (resolver) {
    resolver(decision);
  }
}

/**
 * Environment for the spawned CLI. Forwards all host env vars (e.g. ANTHROPIC_BASE_URL);
 * since SDK 0.2.113, options.env replaces process.env instead of overlaying it.
 *
 * Claude Code turns the Artifact tools off for SDK-driven sessions unless
 * CLAUDE_CODE_ARTIFACT is set, so a session continued from this UI would lose them.
 * Default it on; a host value (e.g. CLAUDE_CODE_ARTIFACT=0) still wins.
 * The same holds for the other defaults: the todo/task tools, which newer models only get
 * with CLAUDE_CODE_ENABLE_TODO_TOOLS, no self-updating CLI, and the 1-hour prompt cache.
 *
 * @param {NodeJS.ProcessEnv} [hostEnv] - Environment to forward, `process.env` by default
 * @returns {NodeJS.ProcessEnv} Environment for the spawned CLI
 */
export function buildClaudeSdkEnv(hostEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    CLAUDE_CODE_ARTIFACT: '1',
    CLAUDE_CODE_ENABLE_TODO_TOOLS: '1',
    DISABLE_AUTOUPDATER: '1',
    ENABLE_PROMPT_CACHING_1H: '1',
    ...hostEnv,
    CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(BG_WAIT_CEILING_MS),
  };
}

/** The credential variables a launch env carries, so two launches can be compared on what they bill to. */
function readCredentialEnv(env: NodeJS.ProcessEnv | undefined): string {
  return JSON.stringify([env?.ANTHROPIC_API_KEY ?? null, env?.ANTHROPIC_AUTH_TOKEN ?? null, env?.CLAUDE_CODE_OAUTH_TOKEN ?? null]);
}

/** The subscription whose token a run is launched with; null on this PC's own login, which the CLI renews itself. */
function readTokenAccountId(billing: ClaudeBilling): string | null {
  return billing.mode === 'subscription' && billing.account.token ? billing.account.id : null;
}

// Tools plan mode lets through without a prompt, on top of the user's own allow list. Naming the chat changes nothing in
// the project, and every first message asks for it, so plan mode must not turn it into a prompt.
const PLAN_MODE_TOOLS = [
  'Read', 'Task', 'exit_plan_mode', 'TodoRead', 'TodoWrite', 'WebFetch', 'WebSearch',
  'mcp__cloudcli-chat__set_chat_name', 'mcp__cloudcli-chat__get_chat_threads',
  'mcp__cloudcli-chat__get_comments', 'mcp__cloudcli-chat__reply_to_comment',
];

const CLAUDE_PERMISSION_MODES = new Set(['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk']);

/**
 * The mode the SDK actually runs in for a requested mode. "Skip permissions" in
 * the tool settings overrides every mode except plan, which only reads.
 */
function resolveSdkPermissionMode(permissionMode: string | undefined, skipPermissions: boolean) {
  if (skipPermissions && permissionMode !== 'plan') {
    return 'bypassPermissions';
  }
  return permissionMode || 'default';
}

/**
 * Adds plan mode's tools to a run's allow list while the run is in plan mode,
 * and takes back out exactly the ones it added once it leaves. `granted`
 * remembers those, so a tool the user allowed themselves is never removed.
 */
function syncPlanModeTools(allowedTools: string[], granted: Set<string>, permissionMode: string | undefined) {
  if (permissionMode === 'plan') {
    for (const tool of PLAN_MODE_TOOLS) {
      if (!allowedTools.includes(tool)) {
        allowedTools.push(tool);
        granted.add(tool);
      }
    }
    return;
  }
  for (const tool of granted) {
    const index = allowedTools.indexOf(tool);
    if (index !== -1) {
      allowedTools.splice(index, 1);
    }
  }
  granted.clear();
}

/** Exported for the Providers tests; the runtime below is its only production caller. */
export function mapCliOptionsToSDK(options: AnyRecord = {}) {
  const {
    sessionId,
    providerSessionId,
    cwd,
    additionalDirectories,
    toolsSettings,
    permissionMode,
    effort,
    resumeAnchorId,
    resumeFromScratch,
    billing,
    noContext,
  } = options;

  const sdkOptions: AnyRecord = {};

  sdkOptions.env = { ...buildClaudeSdkEnv(), ...buildAgentSessionEnv(sessionId) };
  if (billing) {
    sdkOptions.env = applyClaudeBillingEnv(sdkOptions.env, billing as ClaudeBilling);
  }

  // Resolve the executable eagerly on Windows because the SDK uses raw child_process.spawn,
  // which does not reliably follow npm's shell wrappers like cross-spawn does.
  // When nothing resolves the option stays unset on purpose: the SDK then falls back to the
  // binary it ships, which beats handing it a bare `claude` that raw spawn can never launch.
  const claudeExecutablePath = resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH);
  if (claudeExecutablePath) {
    sdkOptions.pathToClaudeCodeExecutable = claudeExecutablePath;
  }

  if (cwd) {
    sdkOptions.cwd = cwd;
  }

  // The project's extra folders, so file tools may work there without a prompt.
  if (Array.isArray(additionalDirectories) && additionalDirectories.length > 0) {
    sdkOptions.additionalDirectories = additionalDirectories;
  }

  const settings = toolsSettings || {
    allowedTools: [],
    disallowedTools: [],
    skipPermissions: false
  };

  const sdkPermissionMode = resolveSdkPermissionMode(permissionMode, Boolean(settings.skipPermissions));
  if (sdkPermissionMode !== 'default') {
    sdkOptions.permissionMode = sdkPermissionMode;
  }
  // Only makes bypass available: without it the CLI refuses to switch a running process into bypass.
  sdkOptions.allowDangerouslySkipPermissions = true;

  // Plan mode's extra tools are added by the run itself, which has to be able
  // to take them back out when the mode changes mid-run.
  sdkOptions.allowedTools = [...(settings.allowedTools || [])];

  // Use the tools preset to make all default built-in tools available (including AskUserQuestion).
  // This was introduced in SDK 0.1.57. Omitting this preserves existing behavior (all tools available),
  // but being explicit ensures forward compatibility and clarity.
  sdkOptions.tools = { type: 'preset', preset: 'claude_code' };

  sdkOptions.disallowedTools = settings.disallowedTools || [];

  sdkOptions.model = options.model || CLAUDE_PREDEFINED_MODELS.DEFAULT;

  applyClaudeEffort(sdkOptions, resolveClaudeEffort(
    sdkOptions.model,
    effort,
    options.effortModels || CLAUDE_PREDEFINED_MODELS,
  ));

  sdkOptions.systemPrompt = {
    type: 'preset',
    preset: 'claude_code'
  };

  // A no-context chat reads no CLAUDE.md, settings file, hook or plugin.
  sdkOptions.settingSources = noContext ? [] : ['project', 'user', 'local'];

  // The SDK resumes with the provider-native session id, never the app id.
  // `resumeFromScratch` is set when the very first prompt of a conversation was
  // edited: there is nothing before it to resume through, so the turn has to
  // start the conversation over instead.
  if (providerSessionId && !resumeFromScratch) {
    sdkOptions.resume = providerSessionId;

    // Editing an already-sent message re-runs the conversation truncated just
    // before it. `resumeSessionAt` is inclusive of the uuid it names, so the
    // caller resolves the last row to KEEP and passes that — never the edited
    // turn itself, which would leave the original prompt in context.
    if (resumeAnchorId) {
      sdkOptions.resumeSessionAt = resumeAnchorId;
    }
  }

  return sdkOptions;
}

/**
 * Adds a session to the active sessions map
 * @param {string} sessionId - Session identifier
 * @param {Object} queryInstance - SDK query instance
 * @param {Object} writer - WebSocket writer for reconnect support
 * @param {Function} releaseInput - Closes the held stdin stream so the CLI can exit
 * @param {Object} liveProcess - The run loop's handle for later turns
 */
function addSession(
  sessionId: string,
  queryInstance: ClaudeQuery,
  writer: ClaudeRuntimeWriter | null = null,
  releaseInput: (() => void) | null = null,
  liveProcess: LiveProcess | null = null,
  applyPermissionMode: ((permissionMode: string) => Promise<void>) | null = null,
) {
  const existing = activeSessions.get(sessionId);
  // A different live instance under the same key means an earlier run was
  // superseded without being stopped (e.g. an abort that raced run setup and
  // found nothing to interrupt). Overwriting it here would strand its
  // generator forever — this map entry is the only handle for interrupting
  // it. Stop it directly rather than via abortClaudeSDKSession, whose
  // session-keyed abortedSessionIds flag would be consumed by the new run
  // and suppress its terminal `complete`.
  const superseding = Boolean(
    existing && existing.status === 'active' && existing.instance && existing.instance !== queryInstance
  );
  if (superseding && existing) {
    supersededInstances.add(existing.instance);
    Promise.resolve()
      .then(() => existing.instance.interrupt())
      .catch((error) => {
        console.error(`Error interrupting superseded run for session ${sessionId}:`, error?.message || error);
      });
    existing.releaseInput?.();
    // Whatever the superseded process had outstanding dies with it and will
    // never report, so the new run starts from an empty task set.
    backgroundWork.clear(sessionId);
    remoteControlUrls.delete(sessionId);
  }
  const carried = superseding ? null : existing;
  activeSessions.set(sessionId, {
    instance: queryInstance,
    startTime: carried?.startTime || Date.now(),
    status: 'active',
    writer,
    // Re-registered mid-run once the provider session id lands; keep the closer.
    releaseInput: releaseInput || carried?.releaseInput || null,
    liveProcess: liveProcess || carried?.liveProcess || null,
    applyPermissionMode: applyPermissionMode || carried?.applyPermissionMode || null,
  });
  // The history reader reports a background agent as running or stopped by
  // whether this entry exists, and the cached history does not see this map.
  sessionHistoryCache.invalidate(sessionId);
}

/**
 * Lets go of the process an earlier run left holding a session open, so the
 * next turn can take the session over.
 *
 * Closing stdin is not enough on its own: the CLI's wind-down waits for the
 * background agents the process still has going — for up to the ceiling it
 * was started with (BG_WAIT_CEILING_MS) — so an abandoned process with an
 * agent outstanding would run next to the process that replaced it for as
 * long as the agent does, both appending to the same session file. Stop the
 * tasks first, while stdin is still open: the SDK drops control requests
 * written after stdin has ended, which is also why the interrupt a later
 * supersede sends to this process cannot do the job.
 *
 * The stops are not awaited — each request is written to the CLI before this
 * returns, and a reply is only missing when the process has already gone.
 * @param {string} sessionId - Session identifier
 */
function releaseHeldSession(sessionId: string) {
  const held = getSession(sessionId);
  if (!held) {
    return;
  }
  for (const task of backgroundWork.outstanding(sessionId)) {
    // A stop that cannot be delivered changes nothing about what happens
    // next: the process is on its way out either way. Guard the synchronous
    // call too, so a failing stop can never skip the release below.
    try {
      Promise.resolve(held.instance?.stopTask?.(task.taskId)).catch(() => {});
    } catch {
      // Same as a rejected stop.
    }
  }
  held.releaseInput?.();
}

/**
 * Removes a session from the active sessions map
 * @param {string} sessionId - Session identifier
 */
function removeSession(sessionId: string) {
  activeSessions.delete(sessionId);
  // No process, no background work: anything still tracked was killed with it.
  backgroundWork.clear(sessionId);
  remoteControlUrls.delete(sessionId);
  // See addSession: a page cached while the process was up still says
  // `running` for any agent that never reported back.
  sessionHistoryCache.invalidate(sessionId);
}

/**
 * Gets a session from the active sessions map
 * @param {string} sessionId - Session identifier
 * @returns {Object|undefined} Session data or undefined
 */
function getSession(sessionId: string) {
  return activeSessions.get(sessionId);
}

/**
 * Gets all active session IDs
 * @returns {Array<string>} Array of active session IDs
 */
function getAllSessions() {
  return Array.from(activeSessions.keys());
}

/**
 * Transforms SDK messages to WebSocket format expected by frontend
 * @param {Object} sdkMessage - SDK message object
 * @returns {Object} Transformed message ready for WebSocket
 */
function transformMessage(sdkMessage: AnyRecord): AnyRecord {
  // Extract parent_tool_use_id for subagent tool grouping
  if (sdkMessage.parent_tool_use_id) {
    return {
      ...sdkMessage,
      parentToolUseId: sdkMessage.parent_tool_use_id
    };
  }
  return sdkMessage;
}

/**
 * True for the user bubble the SDK echoes for a subagent's own prompt.
 *
 * Subagent traffic carries `parent_tool_use_id`, so this echo lands in the main
 * thread and stacks a second copy of the prompt right below the Agent tool card
 * that already displays it. It also disappears on reload, because the transcript
 * keeps that turn in the subagent's sidechain rather than the session file.
 * @param {Object} message - Normalized message about to be sent to the client
 * @returns {boolean}
 */
export function isSubagentPromptEcho(message: AnyRecord | null | undefined) {
  return Boolean(message?.parentToolUseId) && message?.role === 'user' && message?.kind === 'text';
}

function readNumber(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The window a budget is measured against: the one the SDK reported for the
 * session's model when known, else the server-wide CONTEXT_WINDOW setting.
 * @param {number|null|undefined} reportedContextWindow - SDK-reported window
 * @returns {number} Context window in tokens
 */
function resolveContextWindow(reportedContextWindow?: number | null): number {
  if (typeof reportedContextWindow === 'number' && Number.isFinite(reportedContextWindow) && reportedContextWindow > 0) {
    return reportedContextWindow;
  }
  return parseInt(process.env.CONTEXT_WINDOW ?? '', 10) || 160000;
}

/**
 * Reads the context window the SDK measured for the model that served a turn.
 *
 * `result.modelUsage` has one entry per model the turn billed, subagents'
 * included, so the entry has to be the main thread's model. Its key is the id
 * the CLI requested, which for a 1M variant carries a `[1m]` suffix that the
 * assistant rows' `message.model` lacks (`claude-sonnet-5-5[1m]` vs
 * `claude-sonnet-5-5`); newer CLIs also state the bare id as `canonicalModel`.
 * @param {Object} sdkMessage - SDK stream message
 * @param {string|null} mainModel - `message.model` of the turn's main-thread assistant rows
 * @returns {number|null} The reported window, or null when there is none
 */
function readReportedContextWindow(sdkMessage: AnyRecord, mainModel: string | null): number | null {
  const modelUsage = sdkMessage?.type === 'result' ? sdkMessage.modelUsage : null;
  if (!modelUsage || typeof modelUsage !== 'object') {
    return null;
  }

  const reported = Object.entries(modelUsage as Record<string, AnyRecord>).filter(
    ([, modelData]) => modelData && typeof modelData === 'object' && readNumber(modelData.contextWindow) > 0
  );
  const exactMatch = reported.find(([modelKey]) => modelKey === mainModel);
  const variantMatch = reported.find(([modelKey, modelData]) => (
    Boolean(mainModel)
    && (modelData.canonicalModel === mainModel || modelKey.replace(/\[[^\]]*\]$/, '') === mainModel)
  ));
  // A turn that billed a single model was served by it, whatever it is called.
  const entry = exactMatch ?? variantMatch ?? (reported.length === 1 ? reported[0] : null);
  return entry ? readNumber(entry[1].contextWindow) : null;
}

/**
 * Builds a context-window budget from an Anthropic-shaped usage payload.
 *
 * `input_tokens + cache_read + cache_creation` is one request's whole prompt,
 * which is exactly what the context window holds at that moment.
 * @param {Object} messageUsage - Anthropic usage payload
 * @param {number|null} [reportedContextWindow] - SDK-reported window for the session's model
 * @returns {TokenBudget} Token budget object
 */
function buildTokenBudget(messageUsage: AnyRecord, reportedContextWindow?: number | null): TokenBudget {
  const directInputTokens = readNumber(messageUsage.input_tokens ?? messageUsage.inputTokens);
  const cacheCreationTokens = readNumber(messageUsage.cache_creation_input_tokens ?? messageUsage.cacheCreationInputTokens ?? messageUsage.cacheCreationTokens);
  const cacheReadTokens = readNumber(messageUsage.cache_read_input_tokens ?? messageUsage.cacheReadInputTokens ?? messageUsage.cacheReadTokens);
  const cacheTokens = cacheCreationTokens + cacheReadTokens;
  const inputTokens = directInputTokens + cacheTokens;
  const outputTokens = readNumber(messageUsage.output_tokens ?? messageUsage.outputTokens);
  const contextWindow = resolveContextWindow(reportedContextWindow);

  return {
    used: inputTokens + outputTokens,
    total: contextWindow,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cacheTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
  };
}

/**
 * Extracts the session's context-window usage from an SDK stream message.
 *
 * Only assistant messages describe the context window: each one reports the
 * prompt its own request carried. The turn-ending `result` is deliberately not
 * a source here — see `extractCumulativeTokenBudget`.
 * @param {Object} sdkMessage - SDK stream message
 * @param {number|null} [reportedContextWindow] - SDK-reported window for the session's model
 * @returns {TokenBudget|null} Token budget object or null
 */
function extractTokenBudget(sdkMessage: unknown, reportedContextWindow?: number | null): TokenBudget | null {
  if (!sdkMessage || typeof sdkMessage !== 'object') {
    return null;
  }

  // Subagent traffic (parent_tool_use_id set) reports the subagent's own
  // context window, not this session's — surfacing it makes the counter drop
  // to the subagent's number and bounce back on the next main-thread event.
  const message = sdkMessage as AnyRecord;
  if (message.parent_tool_use_id) {
    return null;
  }

  // Only assistant messages carry Anthropic-shaped usage. System
  // task_progress/task_notification events have a top-level `usage` too, but
  // shaped {total_tokens, tool_uses, duration_ms} — reading Anthropic keys
  // off it yields an all-zero budget that flashes "0" in the composer.
  if (message.type !== 'assistant') {
    return null;
  }

  const messageUsage = message.message?.usage;
  if (!messageUsage || typeof messageUsage !== 'object') {
    return null;
  }

  return buildTokenBudget(messageUsage, reportedContextWindow);
}

/**
 * Last-resort budget read from a turn's `result` message.
 *
 * `result.usage` and `result.modelUsage` are the turn's *bill*: every request
 * the turn made, summed, including each subagent's. A turn that made four
 * requests therefore reports roughly four times the context the conversation
 * actually holds, so publishing it made the counter leap at the end of a turn
 * and fall back on the next assistant message — worst with subagents running,
 * whose requests inflate the sum without ever entering this session's context.
 *
 * It is still the only usage an SDK build that reports none per assistant
 * message ever emits, so it stays available for the caller to use when a turn
 * produced no assistant budget at all.
 * @param {Object} sdkMessage - SDK stream message
 * @param {number|null} [reportedContextWindow] - SDK-reported window for the session's model
 * @returns {TokenBudget|null} Token budget object or null
 */
function extractCumulativeTokenBudget(rawMessage: unknown, reportedContextWindow?: number | null): TokenBudget | null {
  const sdkMessage = rawMessage as AnyRecord | null;
  if (!sdkMessage || typeof sdkMessage !== 'object' || sdkMessage.type !== 'result') {
    return null;
  }

  if (sdkMessage.usage && typeof sdkMessage.usage === 'object') {
    return buildTokenBudget(sdkMessage.usage, reportedContextWindow);
  }

  if (!sdkMessage.modelUsage || typeof sdkMessage.modelUsage !== 'object') {
    return null;
  }

  // Fallback for older SDK messages with only modelUsage
  const modelKey = Object.keys(sdkMessage.modelUsage)[0];
  const modelData = sdkMessage.modelUsage[modelKey];

  if (!modelData || typeof modelData !== 'object') {
    return null;
  }

  const inputTokens = readNumber(modelData.cumulativeInputTokens ?? modelData.inputTokens);
  const outputTokens = readNumber(modelData.cumulativeOutputTokens ?? modelData.outputTokens);
  const totalUsed = inputTokens + outputTokens;
  const contextWindow = resolveContextWindow(reportedContextWindow);

  return {
    used: totalUsed,
    total: contextWindow,
    inputTokens,
    outputTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
  };
}

// Tool calls that leave work running past the end of a turn. Bash and Agent only
// count when they are backgrounded; the rest defer or watch work by nature.
// Workflow belongs here rather than in a branch of its own: its input schema has
// no foreground option at all, so every call returns a task id immediately and
// reports back in a later turn.
const DEFERRED_WORK_TOOLS = new Set(['Monitor', 'ScheduleWakeup', 'CronCreate', 'TaskCreate', 'Workflow']);

/**
 * Detects tool calls that keep working after the turn's `result` arrives.
 *
 * The process stays up after every turn; this only decides whether a later
 * `result` is that work reporting back (for tools whose work emits no task
 * events, which the tracker would otherwise know about).
 *
 * Used by the providers module's tests, which pin the tool matching directly.
 *
 * @param {Object} sdkMessage - SDK stream message
 * @returns {boolean} True when the message launches work that outlives the turn
 */
export function startsBackgroundWork(sdkMessage: AnyRecord | null | undefined) {
  const content = sdkMessage?.message?.content;
  if (!Array.isArray(content)) {
    return false;
  }

  return content.some((block: AnyRecord | null) => {
    if (block?.type !== 'tool_use') {
      return false;
    }
    if (block.name === 'Bash') {
      return block.input?.run_in_background === true;
    }
    // A backgrounded subagent outlives the turn exactly like a backgrounded
    // Bash does, and reports back in a follow-up turn the same way.
    // Agents background by default — `run_in_background` is optional and only
    // an explicit `false` opts out — hence `!== false` rather than `=== true`.
    // A foreground agent must stay out of DEFERRED_WORK_TOOLS: it never pushes
    // a follow-up turn, so it would pin the process for the full ceiling.
    if (block.name === 'Agent') {
      return block.input?.run_in_background !== false;
    }
    return DEFERRED_WORK_TOOLS.has(block.name);
  });
}

// `task_updated` patch statuses after which a task is gone for good. `pending`,
// `running` and `paused` are still outstanding; `killed` is what the CLI
// writes when it stops a task itself (the task notification spells it
// `stopped`).
const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'killed']);

/**
 * Whether this message is a task the session's own turns launched finishing on its own, which the CLI then reports
 * in a turn it starts itself. A stopped task is left out: nothing promises that it gets a turn.
 */
export function reportsBackBetweenTurns(message: AnyRecord, outstanding: readonly BackgroundTaskSummary[]): boolean {
  if (message.type !== 'system' || message.subtype !== 'task_notification' || message.status === 'stopped') {
    return false;
  }
  return outstanding.some((task) => task.taskId === message.task_id && !task.nested);
}

/**
 * Tracks the background tasks each live session still has outstanding, folded
 * from the `system` task events the SDK stream already carries.
 *
 * `startsBackgroundWork` above only knows that a turn *launched* something
 * lasting; this knows what is still running and which task ids it answers to,
 * which is what the running-sessions list and a stop request need once the
 * turn's `result` has gone out and nothing else remembers the session is busy.
 *
 * Verified against a real query (SDK 0.3.165): `task_started` carries
 * `task_id`, `tool_use_id`, `task_type` and `description` for every agent,
 * workflow and backgrounded command (a foreground Bash emits nothing);
 * `task_notification` settles a task with any status; `task_updated` carries
 * only `task_id` and a patch, and is terminal when the patch's `status` is.
 * Housekeeping tasks the CLI starts on its own have no `tool_use_id` and are
 * not tracked — nothing in the transcript could show them.
 *
 * Exported so the folding can be driven with the four event shapes directly;
 * the runtime keeps one instance keyed like `activeSessions`.
 *
 */
export function createBackgroundWorkTracker() {
  const sessions = new Map<string, Map<string, BackgroundTaskSummary>>();
  /**
   * Tool-use ids the session's own turns issued. A task started for a call an
   * agent made inside its own transcript — a workflow agent's backgrounded
   * command, say — reaches this stream too, and nothing in the parent
   * transcript could show it; it is kept for stopping but flagged `nested`.
   */
  const ownToolUseIds = new Map<string, Set<string>>();

  const remove = (sessionKey: string, taskId: string) => {
    const tasks = sessions.get(sessionKey);
    if (!tasks) {
      return;
    }
    tasks.delete(taskId);
    if (tasks.size === 0) {
      sessions.delete(sessionKey);
    }
  };

  return {
    apply(sessionKey: string, message: AnyRecord | null | undefined) {
      if (message?.type === 'assistant' && !message.parent_tool_use_id) {
        const content = message.message?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block?.type === 'tool_use' && typeof block.id === 'string') {
              let ids = ownToolUseIds.get(sessionKey);
              if (!ids) {
                ids = new Set<string>();
                ownToolUseIds.set(sessionKey, ids);
              }
              ids.add(block.id);
            }
          }
        }
        return;
      }
      if (message?.type !== 'system' || typeof message.task_id !== 'string') {
        return;
      }
      switch (message.subtype) {
        case 'task_started': {
          if (typeof message.tool_use_id !== 'string') {
            return;
          }
          const task: BackgroundTaskSummary = {
            taskId: message.task_id,
            toolUseId: message.tool_use_id,
            taskType: message.task_type,
            description: message.description,
            startedAt: Date.now()
          };
          if (typeof message.workflow_name === 'string') {
            task.workflowName = message.workflow_name;
          }
          if (!ownToolUseIds.get(sessionKey)?.has(message.tool_use_id)) {
            task.nested = true;
          }
          let tasks = sessions.get(sessionKey);
          if (!tasks) {
            tasks = new Map<string, BackgroundTaskSummary>();
            sessions.set(sessionKey, tasks);
          }
          tasks.set(task.taskId, task);
          return;
        }
        case 'task_notification':
          remove(sessionKey, message.task_id);
          return;
        case 'task_updated':
          if (TERMINAL_TASK_STATUSES.has(message.patch?.status)) {
            remove(sessionKey, message.task_id);
          }
          return;
        default:
      }
    },

    hasOutstanding(sessionKey: string) {
      return sessions.has(sessionKey);
    },

    has(sessionKey: string, taskId: string) {
      return Boolean(sessions.get(sessionKey)?.has(taskId));
    },

    outstanding(sessionKey: string): BackgroundTaskSummary[] {
      return Array.from(sessions.get(sessionKey)?.values() ?? []);
    },

    clear(sessionKey: string) {
      sessions.delete(sessionKey);
      ownToolUseIds.delete(sessionKey);
    },

    list() {
      return Array.from(sessions, ([sessionId, tasks]) => ({
        sessionId,
        tasks: Array.from(tasks.values())
      }));
    }
  };
}

/**
 * Builds the SDK user messages for one turn.
 *
 * Always returns SDKUserMessage records rather than a bare string: a string
 * prompt makes the SDK flag the query as single-turn and close stdin the moment
 * the turn's `result` arrives, which kills the CLI's background tasks. Plain
 * text turns carry string content; turns with image attachments carry the
 * prompt text plus one base64 `image` block per attachment (read from the
 * global `~/.cloudcli/assets` folder).
 *
 * @param {string} command - User prompt
 * @param {Array} images - Image descriptors ({ path, name?, mimeType? })
 * @param {Array} files - Non-image attachment descriptors
 * @param {string} cwd - Project working directory attachment paths resolve against
 * @returns {Promise<Array<Object>>} SDKUserMessage records for the turn
 */
async function buildPromptMessages(command: string, images: unknown, files: unknown, cwd: string) {
  const promptWithFiles = appendFilesInputTag(command, files);
  const content = normalizeImageDescriptors(images).length === 0
    ? promptWithFiles
    : await buildClaudeUserContent(promptWithFiles, images, cwd);

  return [{
    type: 'user',
    message: {
      role: 'user',
      content
    },
    parent_tool_use_id: null,
    timestamp: new Date().toISOString()
  }];
}

/**
 * The CLI's stdin as a queue: yields the turn's prompt messages, then parks
 * until more are pushed or the stream is released.
 *
 * The SDK closes the CLI's stdin as soon as its input iterable is exhausted (and
 * immediately on `result` for string prompts). The CLI reads that EOF as the end
 * of the run and kills anything still going in the background, so the iterable
 * has to stay pending until we actually want the process gone. While it is
 * pending, a later turn pushed in here reaches the same process as streaming
 * input, with its background work still running.
 *
 * @param {Array<Object>} messages - SDKUserMessage records to send first
 * @returns Stream, a pusher (false once released) and the closer
 */
function createHeldPromptStream(messages: unknown[]) {
  const pending = [...messages];
  let released = false;
  let wake: (() => void) | null = null;
  const signal = () => {
    const resolve = wake;
    wake = null;
    resolve?.();
  };

  const stream = (async function* () {
    for (;;) {
      if (pending.length > 0) {
        yield pending.shift();
        continue;
      }
      if (released) {
        return;
      }
      // Keeps stdin open — the CLI stays alive until release() is called.
      await new Promise<void>((resolve) => { wake = resolve; });
    }
  })();

  return {
    stream,
    push(more: unknown[]) {
      if (released) {
        return false;
      }
      pending.push(...more);
      signal();
      return true;
    },
    release() {
      released = true;
      signal();
    },
  };
}

/**
 * Reads the launch terms a held process is measured against from a turn's
 * `chat.send` options — the same fields `mapCliOptionsToSDK` turns into the
 * CLI flags the SDK cannot change once the process is up.
 * @param {Object} options - The turn's options
 * @returns {LiveTurnTerms}
 */
function readLiveTurnTerms(options: AnyRecord): LiveTurnTerms {
  const settings = options.toolsSettings || {};
  return {
    effort: typeof options.effort === 'string' && options.effort !== 'default' ? options.effort : null,
    allowedTools: [...(settings.allowedTools || [])],
    disallowedTools: [...(settings.disallowedTools || [])],
  };
}

/**
 * Whether a turn with `next` terms behaves the same in a process launched
 * with `launch` terms. The model and every permission mode are applied
 * through the query's setters (bypass too, since every process is launched
 * with `allowDangerouslySkipPermissions`, and the permission callback grants
 * plan mode's tools to a process that switches into it); what is compared
 * here is what only a launch can set:
 * - effort, which the CLI takes as a flag,
 * - the tool lists, which the CLI enforces from its flags. Allowing more is
 *   fine: an added rule also lives in Claude's settings file, which the
 *   running CLI reloads, and until it does the call is merely asked about
 *   again. Allowing less, or changing what is denied, is not.
 *
 * The composer applies the same rule to the terms the server reports, so it
 * knows before sending whether a new process (and the existing dialog) is
 * needed.
 */
function liveTurnTermsAccept(launch: LiveTurnTerms, next: LiveTurnTerms): boolean {
  const allowed = new Set(next.allowedTools);
  const denied = new Set(next.disallowedTools);
  return launch.effort === next.effort
    && launch.allowedTools.every((tool) => allowed.has(tool))
    && new Set(launch.disallowedTools).size === denied.size
    && launch.disallowedTools.every((tool) => denied.has(tool));
}

// How long a turn delivered after an interrupt waits for the interrupted
// turn's `result` before going in anyway. The result normally lands within
// moments; the wait only keeps it from being taken for the new turn's.
const INTERRUPT_SETTLE_MS = 5000;

// How long a turn whose `result` lands with a steered message still unread
// waits for the CLI to start that message as a turn of its own. The CLI starts
// it at once; the wait only keeps a message it dropped from holding the turn open.
const STEER_PICKUP_MS = 5000;

// The SDK's Query has this at runtime (0.3.165) but leaves it out of its typings.
type CancelAsyncMessageQuery = { cancelAsyncMessage(messageUuid: string): Promise<boolean> };

/**
 * Loads MCP server configurations from ~/.claude.json
 * @param {string} cwd - Current working directory for project-specific configs
 * @returns {Object|null} MCP servers object or null if none found
 */
async function loadMcpConfig(cwd: string | undefined): Promise<AnyRecord | null> {
  try {
    const claudeConfigPath = path.join(os.homedir(), '.claude.json');

    // Check if config file exists
    try {
      await fs.access(claudeConfigPath);
    } catch (error) {
      // File doesn't exist, return null
      // No config file
      return null;
    }

    // Read and parse config file
    let claudeConfig;
    try {
      const configContent = await fs.readFile(claudeConfigPath, 'utf8');
      claudeConfig = JSON.parse(configContent);
    } catch (error) {
      console.error('Failed to parse ~/.claude.json:', (error as Error).message);
      return null;
    }

    // Extract MCP servers (merge global and project-specific)
    let mcpServers: AnyRecord = {};

    // Add global MCP servers
    if (claudeConfig.mcpServers && typeof claudeConfig.mcpServers === 'object') {
      mcpServers = { ...claudeConfig.mcpServers };
      // Global MCP servers loaded
    }

    // Add/override with project-specific MCP servers
    if (claudeConfig.claudeProjects && cwd) {
      const projectConfig = claudeConfig.claudeProjects[cwd];
      if (projectConfig && projectConfig.mcpServers && typeof projectConfig.mcpServers === 'object') {
        mcpServers = { ...mcpServers, ...projectConfig.mcpServers };
        // Project MCP servers merged
      }
    }

    // Return null if no servers found
    if (Object.keys(mcpServers).length === 0) {
      return null;
    }
    return mcpServers;
  } catch (error) {
    console.error('Error loading MCP config:', (error as Error).message);
    return null;
  }
}

/**
 * Executes a Claude query using the SDK.
 *
 * A session's process stays up between turns, so a later turn is pushed into
 * it as streaming input (see LiveProcess): its MCP servers stay connected and
 * any background work keeps running. Edits and option changes the SDK cannot
 * apply to a running query still start a new process.
 * @param {string} command - User prompt/command
 * @param {Object} options - Query options
 * @param {Object} ws - WebSocket connection
 * @param {Object} context - Provider-scoped model, session, and auth lookups
 * @returns {Promise<void>}
 */
async function queryClaudeSDK(
  command: string,
  options: AnyRecord = {},
  ws: ClaudeRuntimeWriter,
  context: ProviderRuntimeContext,
): Promise<void> {
  const { sessionId } = options;
  // Callers pass the stable app session id; the SDK only understands the
  // provider-native id recorded on the session row.
  const providerSessionId = context.resolveProviderSessionId(sessionId);
  // Provider-native id as the SDK reports it (starts as the resume id, or is
  // captured from the stream for brand-new sessions).
  let capturedSessionId = providerSessionId;
  let sessionCreatedSent = false;
  // Process-map key: the app session id when the caller supplied one, else
  // the provider-native id once captured (legacy/direct API callers).
  const sessionKey = () => sessionId || capturedSessionId || null;
  // Launches the process with no prompt and leaves it waiting between turns, for
  // a chat whose first message comes in later, possibly through Remote Control.
  const startIdle = options.startIdle === true;

  // The turn this process is serving. A later turn delivered into the process
  // takes these over: its events, permission prompts and notifications go to
  // its own writer, and the next `result` is the one that completes it.
  let turnWriter: ClaudeRuntimeWriter = ws;
  let turnSessionSummary = options.sessionSummary;
  // Ends the run promise of a delivered turn; set while one is in flight.
  let settleDeliveredTurn: (() => void) | null = null;
  // A delivered turn the user interrupted: the abort already completed it for
  // the client, and the next `result` is that turn winding down.
  let deliveredTurnInterrupted = false;
  let interruptSettled: Promise<void> | null = null;
  let resolveInterruptSettled: (() => void) | null = null;
  // Called by the next `result`, or by the run ending: what a stop waits on
  // before it kills the process.
  const turnEndListeners = new Set<() => void>();
  const signalTurnEnd = () => {
    for (const listener of turnEndListeners) {
      listener();
    }
    turnEndListeners.clear();
  };
  // A stop counted after this mark arrived while this run was still starting up.
  const stopMarkAtStart = sessionId ? lastStopBySession.get(sessionId) : undefined;
  const stoppedWhileStarting = () => Boolean(sessionId) && lastStopBySession.get(sessionId) !== stopMarkAtStart;

  const emitNotification = (event: unknown) => {
    notifyUserIfEnabled({
      userId: turnWriter?.userId || null,
      event
    });
  };

  // Closes the held stdin stream so the CLI can wind down. Replaced once the
  // stream exists; the finally block calls it no matter how the run ends.
  let releasePromptStream: () => void = () => {};
  // Pushes a later turn into the held stdin stream; false once it is closed.
  let pushPrompt: (messages: unknown[]) => boolean = () => false;
  let promptReleased = false;
  // True from a turn's `result` until the next turn is pushed in: the process
  // is up with nothing in flight and can take the next turn.
  let betweenTurns = false;
  // The client is told the turn is over as soon as `result` lands; the process
  // stays up for the next one.
  let turnCompleteSent = false;
  // Set when a turn starts background work, cleared when the next `result`
  // arrives.
  let backgroundWorkPending = false;
  // Set when the stream reports a task starting during this turn. Task events
  // are the exact word on what is still running, so when the turn produced
  // any, the tracker decides; `startsBackgroundWork` is the fallback
  // for tools that emit none (Monitor, ScheduleWakeup, CronCreate, TaskCreate)
  // and for an SDK that does not report tasks at all.
  let sawTaskEventThisTurn = false;
  // True while the turn that ended left background work going, so a later
  // `result` can be recognised as that work reporting back.
  let heldForBackgroundWork = false;
  // When the CLI started a turn of its own between turns (a background task
  // reporting back); cleared by that turn's `result` or a delivered turn.
  let selfStartedTurnSince: number | null = null;
  // Set once a turn publishes a budget read from an assistant message, so the
  // turn-ending `result` is only mined for usage when nothing better arrived.
  let assistantBudgetSent = false;
  // The window the SDK reported for this session's model (a resumed session
  // starts from the one its last run reported), the model the main thread's
  // assistant rows name, and the budget last published — re-sent with the
  // right total when the turn's `result` is the first to state the window.
  let reportedContextWindow: number | null = getReportedClaudeContextWindow(providerSessionId) ?? null;
  let mainThreadModel: string | null = null;
  let lastSentTokenBudget: TokenBudget | null = null;

  // Uuids of the user messages this run pushed into the CLI. The CLI echoes
  // each one back once it takes it (--replay-user-messages); the client already
  // shows them, so the echo is a receipt and is not forwarded.
  const ownPromptUuids = new Set<string>();
  // Steered messages the CLI has not taken yet. A `result` that lands while one
  // waits does not end the turn, because the CLI runs that message next.
  const pendingSteers = new Set<string>();
  let steerPickupTimer: ReturnType<typeof setTimeout> | null = null;
  const trackPrompt = (messages: unknown[], uuid?: string): AnyRecord[] => messages.map((message, index) => {
    const messageUuid = index === 0 && uuid ? uuid : crypto.randomUUID();
    ownPromptUuids.add(messageUuid);
    return { ...(message as AnyRecord), uuid: messageUuid };
  });

  // Steered messages the server wrote rather than the user; the client never shows them.
  const hiddenSteerUuids = new Set<string>();
  // Instructions for a turn that opens with a skill. Appended to the command they
  // would reach the skill as its arguments, so they are steered in once it runs.
  const followUpInstruction = typeof options.followUpInstruction === 'string' ? options.followUpInstruction.trim() : '';
  const slashCommandName = /^\/(\S+)/.exec(command.trimStart())?.[1] ?? null;
  let commandIsSkill = false;
  let followUpSent = !followUpInstruction || !slashCommandName;
  const steerHiddenPrompt = (text: string) => {
    const steered = trackPrompt([{
      type: 'user',
      message: { role: 'user', content: appendPromptText('', text) },
      parent_tool_use_id: null,
      timestamp: new Date().toISOString(),
    }]).map((message): AnyRecord => ({ ...message, priority: 'next' }));
    if (!pushPrompt(steered)) {
      return;
    }
    for (const message of steered) {
      pendingSteers.add(message.uuid);
      hiddenSteerUuids.add(message.uuid);
    }
  };

  // Marks the process as between turns once a turn is over, and notes whether
  // that turn left background work going. The process stays up either way.
  //
  // Work started during this turn, or work from an earlier turn that has not
  // settled yet (a follow-up turn reports one task in while another is still
  // going), is still running and reports back in a follow-up turn the CLI
  // pushes. When the turn reported its tasks, the tracker is the whole truth:
  // an Agent call without `run_in_background` is scored as background by
  // `startsBackgroundWork`, but the CLI runs it in the foreground and it has
  // settled before this `result`.
  const settleBetweenTurns = () => {
    const stillOutstanding = backgroundWork.hasOutstanding(sessionKey()!);
    heldForBackgroundWork = sawTaskEventThisTurn ? stillOutstanding : backgroundWorkPending || stillOutstanding;
    backgroundWorkPending = false;
    sawTaskEventThisTurn = false;
    betweenTurns = true;
    selfStartedTurnSince = null;
  };

  // Ends a delivered turn's run promise, and an interrupt's wait for the
  // interrupted turn to wind down.
  const settleTurn = () => {
    deliveredTurnInterrupted = false;
    const settle = settleDeliveredTurn;
    settleDeliveredTurn = null;
    settle?.();
    const settled = resolveInterruptSettled;
    resolveInterruptSettled = null;
    interruptSettled = null;
    settled?.();
  };

  // Hoisted above the try so the catch's cleanup can tell whether this run
  // still owns the activeSessions entry (or was superseded by a newer run).
  let queryInstance: ClaudeQuery | null = null;
  // Looks for a subscription earlier in the order than the one this run bills to.
  let subscriptionBackTimer: ReturnType<typeof setInterval> | null = null;
  let stopFollowingToken: (() => void) | null = null;

  try {
    const resolvedModel = await context.resolveResumeModel(sessionId, options.model);
    let effortModels: ProviderModelsDefinition = CLAUDE_PREDEFINED_MODELS;
    try {
      effortModels = await context.getProviderModels();
    } catch (error) {
      console.warn('[Claude SDK] Unable to load provider models for effort validation:', error);
    }

    const billing = claudeBilling.resolve();
    const sdkOptions = mapCliOptionsToSDK({
      ...options,
      providerSessionId,
      model: resolvedModel || options.model,
      effortModels,
      billing,
    });
    reportedContextWindow ??= getReportedClaudeModelContextWindow(sdkOptions.model) ?? knownClaudeContextWindow(sdkOptions.model);
    const planModeGrants = new Set<string>();
    syncPlanModeTools(sdkOptions.allowedTools, planModeGrants, options.permissionMode);
    // The echo of a steered message is the only word on whether the CLI took it
    // inside the running turn or will run it as a turn of its own.
    sdkOptions.extraArgs = { ...(sdkOptions.extraArgs || {}), 'replay-user-messages': null };

    const mcpServers = await loadMcpConfig(options.cwd);
    if (mcpServers) {
      sdkOptions.mcpServers = mcpServers;
    }

    // Every turn uses streaming input so stdin stays open past the turn's
    // `result`. The message list is reusable, but each query attempt needs its
    // own stream because an async generator cannot be replayed once consumed.
    const promptMessages = startIdle ? [] : await buildPromptMessages(command, options.images, options.files, options.cwd);

    // A process this session left running for its background work takes the
    // turn as streaming input when it can, so that work keeps going. An edit
    // resumes the transcript partway, which only a new process can do.
    if (stoppedWhileStarting()) {
      return;
    }
    const heldSession = sessionKey() ? getSession(sessionKey()!) : undefined;
    if (heldSession?.liveProcess && startIdle) {
      throw new Error('This chat already has a running Claude process.');
    }
    if (heldSession?.liveProcess && !options.resumeAnchorId && !options.resumeFromScratch) {
      const delivery = await heldSession.liveProcess.deliverTurn({
        messages: promptMessages,
        writer: ws,
        sessionSummary: options.sessionSummary,
        options,
        sdkOptions,
        mcpServers,
        providerSessionId,
        billing,
      });
      if (delivery) {
        await delivery.settled;
        return;
      }
    }

    // From here to the session's registration nothing awaits, so a stop that
    // misses this check finds the new process to interrupt.
    if (stoppedWhileStarting()) {
      return;
    }

    // A new turn supersedes any earlier one still holding this session's process
    // open, so held runs cannot stack up across a conversation.
    if (sessionKey()) {
      releaseHeldSession(sessionKey()!);
    }

    // Tool calls this run denied from its own deny list, so the
    // PermissionDenied hook can tell its own verdict from the classifier's;
    // one-shot grants for a refused call the user then allowed, waiting for the
    // model's retry; and the tool-use ids that have already had a dialog, so
    // one call never produces two.
    const selfDeniedToolUses = new Set<string>();
    const oneShotGrants = new Map<string, number>();
    const answeredToolUses = new Set<string>();

    /** Spends a grant; one the model never took up expires instead of approving a later call. */
    const takeOneShotGrant = (key: string): boolean => {
      const grantedAt = oneShotGrants.get(key);
      if (grantedAt === undefined) {
        return false;
      }
      oneShotGrants.delete(key);
      return Date.now() - grantedAt <= ONE_SHOT_GRANT_TTL_MS;
    };

    /**
     * Asks the user about one tool call and waits for the answer, taking a rule
     * the user chose to remember off this run's deny list. Shared by
     * the `canUseTool` callback and the PermissionDenied hook, so a prompt
     * behaves the same whichever of them raised it.
     *
     * How long it waits belongs to the call: an interactive tool waits for as
     * long as the user takes, anything else for the usual approval window.
     */
    const askUserAboutTool = async (
      toolName: string,
      input: unknown,
      toolUseId: string,
      signal?: AbortSignal,
    ): Promise<ToolApprovalDecision> => {
      const waitOptions = { signal, timeoutMs: TOOLS_REQUIRING_INTERACTION.has(toolName) ? 0 : undefined };
      // The prompt and its answer stay with the turn that asked, even if a
      // later turn takes the process over while it waits.
      const writer = turnWriter;
      const requestId = createRequestId();
      writer.send(createNormalizedMessage({ kind: 'permission_request', requestId, toolName, input, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
      emitNotification(notificationEvent({
        provider: 'claude',
        sessionId: sessionId || capturedSessionId || null,
        kind: 'action_required',
        code: 'permission.required',
        meta: { toolName, sessionName: turnSessionSummary },
        severity: 'warning',
        requiresUserAction: true,
        dedupeKey: `claude:permission:${sessionId || capturedSessionId || 'none'}:${requestId}`
      }));

      // Described after the prompt is already on screen, by a query of its own
      // rather than by this agent, and never waited on: the dialog is usable
      // whether or not a sentence arrives. A question or a plan approval is
      // not a call to judge, so it is not described.
      const explainToolCall = context.explainToolCall ?? permissionExplainerService.explain;
      void (TOOLS_REQUIRING_INTERACTION.has(toolName) ? Promise.resolve(null) : explainToolCall({ toolName, input })).then((explanation) => {
        if (explanation) {
          // Kept with the pending approval, so a tab that subscribes later gets it in its replay.
          const resolver = pendingToolApprovals.get(requestId);
          if (resolver) resolver._explanation = explanation;
          writer.send(createNormalizedMessage({ kind: 'permission_explanation', requestId, explanation, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
        }
      }).catch((error: unknown) => {
        // The writer may already be closed by the time a sentence arrives.
        console.warn('[Claude] Could not deliver a tool-call description:', (error as Error)?.message || error);
      });

      const decision = await waitForToolApproval(requestId, {
        timeoutMs: waitOptions.timeoutMs,
        signal: waitOptions.signal,
        metadata: {
          // Keyed by the app session id so `chat.subscribe` can look pending
          // approvals up directly; provider id only for legacy callers.
          _sessionId: sessionId || capturedSessionId || null,
          _toolName: toolName,
          _input: input,
          _receivedAt: new Date(),
        },
        onCancel: (reason: string) => {
          writer.send(createNormalizedMessage({ kind: 'permission_cancelled', requestId, reason, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
        }
      });

      // The call has had its dialog, whether it was answered, timed out or
      // was cancelled, so the PermissionDenied hook does not open a second one.
      if (toolUseId) {
        answeredToolUses.add(toolUseId);
      }

      if (!decision || decision.cancelled) {
        return decision;
      }

      // A client answered. Announce it on the run stream so the replay buffer
      // and every other attached tab drop the prompt — resolving happens over
      // the inbound socket only, so without this a mid-run page refresh
      // replays the `permission_request` with nothing to retract it and the
      // already-answered prompt resurrects.
      writer.send(createNormalizedMessage({ kind: 'permission_resolved', requestId, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));

      // The remembered rule itself is written to Claude's settings file by the
      // client, and the running CLI picks it up from there. All this run has to
      // do is stop refusing it.
      if (decision.allow && decision.rememberEntry && typeof decision.rememberEntry === 'string'
        && Array.isArray(sdkOptions.disallowedTools)) {
        sdkOptions.disallowedTools = sdkOptions.disallowedTools.filter((entry: string) => entry !== decision.rememberEntry);
      }

      return decision;
    };

    // The PermissionDenied hook waits on a person, so its timeout has to outlast
    // the approval wait itself; the SDK takes hook timeouts in seconds.
    const approvalHookTimeoutSeconds = Math.ceil(TOOL_APPROVAL_TIMEOUT_MS / 1000) + HOOK_TIMEOUT_GRACE_SECONDS;

    sdkOptions.hooks = {
      // Runs before the permission-mode step. It never allows a call on the
      // strength of an allow rule: the CLI already holds those rules and judges
      // them with its own matcher, which is stricter than this app's and, in
      // auto mode, drops the rules that would bypass the classifier. An `allow`
      // from here would outrank both. What it does allow is a single call the
      // user approved after the classifier refused it.
      PreToolUse: [{
        matcher: '',
        hooks: [async (input: AnyRecord) => {
          const toolName = typeof input?.tool_name === 'string' ? input.tool_name : '';
          const toolUseId = typeof input?.tool_use_id === 'string' ? input.tool_use_id : '';
          const toolInput = input?.tool_input;
          if (!toolName) {
            return {};
          }

          // Interactive tools have to reach the UI. In the modes that settle
          // approval before `canUseTool`, asking is what gets them there.
          if (TOOLS_REQUIRING_INTERACTION.has(toolName)) {
            return MODES_SKIPPING_CAN_USE_TOOL.has(sdkOptions.permissionMode)
              ? preToolUseDecision('ask')
              : {};
          }

          if (takeOneShotGrant(grantKey(toolName, toolInput))) {
            return preToolUseDecision('allow');
          }

          // Denying is the safe side: matching wider than the CLI can only
          // refuse more, never let anything through.
          if (isToolCallDenied(sdkOptions.disallowedTools || [], toolName, toolInput)) {
            if (toolUseId) {
              selfDeniedToolUses.add(toolUseId);
            }
            return preToolUseDecision('deny', 'Tool disallowed by settings');
          }

          return {};
        }]
      }],
      // Where a refused call is put back to the user. Measured against CLI
      // 2.1.314: when the auto-mode classifier refuses a call, this is the only
      // hook that fires — neither PermissionRequest nor `canUseTool` sees it.
      //
      // `retry` cannot run the call; it tells the model it may try again. What
      // makes the attempt succeed is the one-shot grant below: the retried call
      // passes PreToolUse first, and an `allow` there outranks the classifier.
      // Both halves were observed end to end. It still rests on the model
      // taking the retry up and re-sending the same command; the grant ignores
      // the free-text description it may reword, but not the command itself.
      // A hidden steered message tells the model both, with the command quoted.
      //
      // A call this run has already shown a dialog for is not asked about twice.
      PermissionDenied: [{
        matcher: '',
        timeout: approvalHookTimeoutSeconds,
        hooks: [async (input: AnyRecord, _toolUseId: string | undefined, hookOptions?: { signal?: AbortSignal }) => {
          if (sdkOptions.permissionMode !== 'auto') {
            return {};
          }

          const toolName = typeof input?.tool_name === 'string' ? input.tool_name : '';
          const toolUseId = typeof input?.tool_use_id === 'string' ? input.tool_use_id : '';
          const toolInput = input?.tool_input;
          if (!toolName) {
            return {};
          }

          // This run's own deny list said no, so the user already decided.
          if (toolUseId && selfDeniedToolUses.delete(toolUseId)) {
            return {};
          }

          if (toolUseId && answeredToolUses.has(toolUseId)) {
            return {};
          }

          const decision = await askUserAboutTool(toolName, toolInput, toolUseId, hookOptions?.signal);
          if (!decision?.allow) {
            return {};
          }

          // Granted whether or not the user also chose to remember a rule: a
          // remembered rule reaches the CLI with the next process, and is often
          // narrower than the call anyway (`Bash(cd:*)` for `cd x && git push`).
          // The grant is spent by the retry or expires after a short while.
          oneShotGrants.set(grantKey(toolName, toolInput), Date.now());
          steerHiddenPrompt(approvedRetryInstruction(toolName, toolInput));
          return { hookSpecificOutput: { hookEventName: 'PermissionDenied', retry: true } };
        }]
      }],
      // Not awaited: reading the branch runs git, and the turn should not wait on the sidebar.
      PostToolUse: [{
        matcher: 'Edit|MultiEdit|Write|NotebookEdit|Bash',
        hooks: [async (input: AnyRecord) => {
          const sessionKeyForBranch = sessionId || capturedSessionId;
          if (sessionKeyForBranch && typeof input?.tool_name === 'string') {
            recordSessionBranchFromToolUse(sessionKeyForBranch, {
              toolName: input.tool_name,
              toolInput: input.tool_input,
              toolResponse: input.tool_response,
              cwd: typeof input.cwd === 'string' ? input.cwd : sdkOptions.cwd || process.cwd(),
            }).catch((error: unknown) => console.warn('[SessionBranches] Could not record a branch:', error));
          }
          return {};
        }]
      }],
      Notification: [{
        matcher: '',
        hooks: [async (input: AnyRecord) => {
          const message = typeof input?.message === 'string' ? input.message : 'Claude requires your attention.';
          // Notifications are app-facing, so they carry the app session id.
          emitNotification(notificationEvent({
            provider: 'claude',
            sessionId: sessionId || capturedSessionId || null,
            kind: 'action_required',
            code: 'agent.notification',
            meta: { message, sessionName: turnSessionSummary },
            severity: 'warning',
            requiresUserAction: true,
            dedupeKey: `claude:hook:notification:${sessionId || capturedSessionId || 'none'}:${message}`
          }));
          return {};
        }]
      }]
    };

    // An MCP server asking the person for input mid-call ("elicitation"). The
    // CLI declares form and URL elicitation support to every server, and without
    // this callback the SDK answers each request with `decline` itself — the
    // server is told a person refused when nobody was shown anything. The
    // request takes the permission round trip so it reaches every attached tab,
    // survives a refresh and raises a notification. There is no timeout here:
    // the server keeps its own, and an abort arrives through the signal.
    // An unattended run (the agent API, commit-message generation) has nobody to
    // show the form to, so it leaves the callback unset: the SDK then declines
    // at once, rather than the run waiting on an answer that cannot come.
    if (!options.unattended) {
      sdkOptions.onElicitation = async (request: ElicitationRequest, elicitationOptions: { signal: AbortSignal }) => {
        // The form and its answer stay with the turn that asked.
        const writer = turnWriter;
        const requestId = createRequestId();
        const input = {
          serverName: request.serverName,
          message: request.message,
          mode: request.mode ?? 'form',
          requestedSchema: request.requestedSchema,
          url: request.url,
          elicitationId: request.elicitationId,
          title: request.title,
          displayName: request.displayName,
          description: request.description,
        };
        const serverLabel = request.displayName || request.serverName;
        writer.send(createNormalizedMessage({ kind: 'permission_request', requestId, toolName: MCP_ELICITATION_TOOL_NAME, input, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
        emitNotification(notificationEvent({
          provider: 'claude',
          sessionId: sessionId || capturedSessionId || null,
          kind: 'action_required',
          code: 'agent.notification',
          meta: { message: `${serverLabel} asks: ${request.message}`, sessionName: turnSessionSummary },
          severity: 'warning',
          requiresUserAction: true,
          dedupeKey: `claude:elicitation:${sessionId || capturedSessionId || 'none'}:${requestId}`
        }));

        const decision = await waitForToolApproval(requestId, {
          timeoutMs: 0,
          signal: elicitationOptions?.signal,
          metadata: {
            _sessionId: sessionId || capturedSessionId || null,
            _toolName: MCP_ELICITATION_TOOL_NAME,
            _input: input,
            _receivedAt: new Date(),
          },
          onCancel: (reason: string) => {
            writer.send(createNormalizedMessage({ kind: 'permission_cancelled', requestId, reason, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
          }
        });
        if (decision && !decision.cancelled) {
          // Same as canUseTool: retract the answered prompt on every attached tab.
          writer.send(createNormalizedMessage({ kind: 'permission_resolved', requestId, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
        }
        return toElicitationResult(decision, request.mode);
      };
    }

    // `bypassPermissions` settles approval without ever reaching this
    // callback, and in auto mode the classifier answers most calls before it.
    // The hooks above cover both: PreToolUse applies the deny list ahead of
    // the mode and asks for the interactive tools, and PermissionDenied puts
    // a refused call back to the user.
    sdkOptions.canUseTool = async (toolName: string, input: unknown, callOptions?: { signal?: AbortSignal; toolUseID?: string }) => {
      const requiresInteraction = TOOLS_REQUIRING_INTERACTION.has(toolName);

      if (!requiresInteraction) {
        if (sdkOptions.permissionMode === 'bypassPermissions') {
          return { behavior: 'allow', updatedInput: input };
        }

        const isDisallowed = isToolCallDenied(sdkOptions.disallowedTools || [], toolName, input);
        if (isDisallowed) {
          return { behavior: 'deny', message: 'Tool disallowed by settings' };
        }

        // Never allowed here on the strength of an allow rule: a call only
        // reaches this callback once the CLI has judged it against those same
        // rules and chosen to ask, and the CLI's own per-command checks refuse
        // things a rule's prefix covers (a `cat` of a network share, which
        // would send the user's credentials to that host). The exception is
        // plan mode's own tools: the CLI asks about them in plan mode even
        // when an allow rule names them, and a running process that switches
        // into plan mode was not launched with them.
        if (planModeGrants.has(toolName) || (sdkOptions.permissionMode === 'plan' && PLAN_MODE_TOOLS.includes(toolName))) {
          return { behavior: 'allow', updatedInput: input };
        }
      }

      const decision = await askUserAboutTool(toolName, input, callOptions?.toolUseID ?? '', callOptions?.signal);
      if (!decision) {
        return { behavior: 'deny', message: 'Permission request timed out' };
      }

      if (decision.cancelled) {
        return { behavior: 'deny', message: 'Permission request cancelled' };
      }

      // An approved plan leaves plan mode for the mode the user builds in, in
      // the same step that lets the plan through, so the CLI cannot reset it.
      if (decision.allow && toolName === 'ExitPlanMode' && CLAUDE_PERMISSION_MODES.has(decision.permissionMode)) {
        const sdkPermissionMode = resolveSdkPermissionMode(decision.permissionMode, Boolean(options.toolsSettings?.skipPermissions));
        sdkOptions.permissionMode = sdkPermissionMode;
        syncPlanModeTools(sdkOptions.allowedTools, planModeGrants, decision.permissionMode);
        return {
          behavior: 'allow',
          updatedInput: decision.updatedInput ?? input,
          updatedPermissions: [{ type: 'setMode', mode: sdkPermissionMode, destination: 'session' }],
        };
      }

      if (decision.allow) {
        return { behavior: 'allow', updatedInput: decision.updatedInput ?? input };
      }

      return { behavior: 'deny', message: decision.message ?? 'User denied tool use' };
    };

    // Changes when the running process is moved to another subscription.
    let tokenAccountId = readTokenAccountId(billing);
    // The token may have been renewed, and so revoked, since the billing was resolved.
    const currentToken = tokenAccountId ? claudeAccounts.token(tokenAccountId) : null;
    if (currentToken) {
      sdkOptions.env = { ...sdkOptions.env, CLAUDE_CODE_OAUTH_TOKEN: currentToken };
    }

    // The SDK's own `query`, unless the caller supplies one (tests script the
    // stream to drive the hold logic below without a CLI process).
    const createQuery = context.createQuery ?? query;
    const ownPromptMessages = trackPrompt(promptMessages);
    let heldPrompt = createHeldPromptStream(ownPromptMessages);
    releasePromptStream = () => {
      promptReleased = true;
      heldPrompt.release();
    };
    pushPrompt = (messages) => heldPrompt.push(messages);
    try {
      queryInstance = createQuery({
        prompt: heldPrompt.stream as AsyncIterable<SDKUserMessage>,
        options: sdkOptions
      });
    } catch (hookError) {
      // Older/newer SDK versions may not accept hook shapes yet.
      // Keep notification behavior operational via runtime events even if hook registration fails.
      console.warn('Failed to initialize Claude query with hooks, retrying without hooks:', (hookError as Error)?.message || hookError);
      delete sdkOptions.hooks;
      // Discard the abandoned stream and build a fresh one for the retry.
      heldPrompt.release();
      heldPrompt = createHeldPromptStream(ownPromptMessages);
      queryInstance = createQuery({
        prompt: heldPrompt.stream as AsyncIterable<SDKUserMessage>,
        options: sdkOptions
      });
    }
    const instance = queryInstance;

    // What the process was launched with that no setter can change; a later
    // turn is measured against it for as long as the process lives.
    const launchTerms = readLiveTurnTerms(options);
    const launchEffort = sdkOptions.effort;
    const launchSettings = JSON.stringify(sdkOptions.settings ?? null);
    const launchMcpServers = JSON.stringify(sdkOptions.mcpServers ?? null);
    const launchCwd = sdkOptions.cwd ?? null;
    const launchCredential = readCredentialEnv(sdkOptions.env);
    // The CLI applies this stdin message to its own environment without a turn, so its next request, and those of its
    // subagents, use the new token.
    const pushToken = (accessToken: string) => {
      pushPrompt([{ type: 'update_environment_variables', variables: { CLAUDE_CODE_OAUTH_TOKEN: accessToken } }]);
    };
    if (tokenAccountId) {
      stopFollowingToken = claudeAccounts.onTokenChange((accountId, accessToken) => {
        if (accountId !== tokenAccountId) return;
        pushToken(accessToken);
      });
    }
    // Whether this process bills to an API key: launched on one, or handed one by settings.json, which the CLI
    // reads itself and the env cannot override. The CLI states its source on `init`.
    let billedToKey = billing.mode === 'api_key';
    // The CLI's running cost total for this process, so each `result` records only what its turn added.
    let lastCostTotal = providerSessionId && launchCwd ? claudeBilling.restoredCostTotal(launchCwd, providerSessionId) : 0;
    // The plan's last word on its limits in this process; the limit message itself carries no reset time.
    let lastRateLimitInfo: AnyRecord | null = null;
    // The subscription this process bills to, or `api` for the key; a key from settings.json counts once `init` names it.
    let launchAccount = claudeBillingAccountId(billing);
    // Whether this process can be moved to the subscription `target` bills to without a restart: both have a token.
    const canMoveTo = (target: ClaudeBilling) => !billedToKey && tokenAccountId !== null && readTokenAccountId(target) !== null;
    // Moves the running process, its subagents included, to the subscription `target` bills to.
    const moveTo = (target: ClaudeBilling) => {
      if (target.mode !== 'subscription' || !target.account.token || target.account.id === tokenAccountId) return;
      tokenAccountId = target.account.id;
      launchAccount = target.account.id;
      // The last word on limits was about the account this process has left.
      lastRateLimitInfo = null;
      // Renewed since `target` was resolved, its token there is revoked.
      pushToken(claudeAccounts.token(target.account.id) ?? target.account.token);
    };
    // Main-thread tool calls without a result yet. A process waits for none to be running before it stops for a
    // better subscription, so a build or a test run is never cut off.
    const runningToolUses = new Set<string>();
    // Set once a subscription earlier in the order has room; from then on every main-thread message checks again.
    let subscriptionBackDue = false;
    let subscriptionBackSent = false;
    // Reports a better subscription back once this process's turn is between tool calls. Between turns nothing is
    // spent, and the next turn starts a process on that subscription by itself.
    const checkSubscriptionBack = () => {
      if (!subscriptionBackDue || subscriptionBackSent || !launchAccount || betweenTurns || turnCompleteSent || runningToolUses.size > 0) return;
      const key = sessionKey();
      if (!key || backgroundWork.hasOutstanding(key)) return;
      subscriptionBackSent = true;
      claudeBilling.noteSubscriptionBack(key, launchAccount);
    };
    // A plan's window resets on its own clock and a usage reading can show it before any run is rejected, so the
    // order is looked at again every minute rather than at one known reset.
    subscriptionBackTimer = setInterval(() => {
      if (subscriptionBackDue || !launchAccount || !claudeBilling.betterAccountAvailable(launchAccount)) return;
      const target = claudeBilling.resolve();
      if (canMoveTo(target)) {
        const key = sessionKey();
        // An idle process spends nothing, and its next turn starts one with the other account's connectors.
        if (!betweenTurns || (key && backgroundWork.hasOutstanding(key))) moveTo(target);
        return;
      }
      subscriptionBackDue = true;
      checkSubscriptionBack();
    }, SUBSCRIPTION_CHECK_MS);
    subscriptionBackTimer.unref?.();

    // True while the process is between turns, or winding down an interrupted
    // one that a delivered turn may wait out.
    const takesTurnOnceSettled = () => {
      const key = sessionKey();
      return Boolean(
        key
        && (capturedSessionId || startIdle)
        && (betweenTurns || deliveredTurnInterrupted)
        && !promptReleased
        && !abortedSessionIds.has(key)
        && getSession(key)?.instance === instance
      );
    };

    const liveProcess: LiveProcess = {
      terms: launchTerms,

      // A process that has not ended a stopped turn yet may be killed any moment.
      canTakeTurn: () => takesTurnOnceSettled() && turnEndListeners.size === 0,

      deliverTurn: async (turn) => {
        if (!takesTurnOnceSettled()) {
          return null;
        }
        const next = turn.sdkOptions;
        const sameLaunch = liveTurnTermsAccept(launchTerms, readLiveTurnTerms(turn.options))
          && (next.cwd ?? null) === launchCwd
          && next.effort === launchEffort
          && JSON.stringify(next.settings ?? null) === launchSettings
          && JSON.stringify(turn.mcpServers ?? null) === launchMcpServers
          && (!turn.providerSessionId || turn.providerSessionId === capturedSessionId)
          // A billing switch needs a new process, unless that would end background work still running in this one; then
          // the process is moved to the other subscription. Where it cannot be moved it stays as it is, except on a
          // subscription at its limit: that cannot reach the model at all, so the process is replaced anyway.
          // Renewed tokens are pushed into this process, so on the same subscription it already has the current one.
          && ((tokenAccountId !== null ? readTokenAccountId(turn.billing) === tokenAccountId : readCredentialEnv(next.env) === launchCredential)
            || (backgroundWork.hasOutstanding(sessionKey()!) && (canMoveTo(turn.billing) || !(launchAccount && claudeBilling.accountBlocked(launchAccount)))));
        if (!sameLaunch) {
          return null;
        }

        const nextPermissionMode = next.permissionMode || 'default';
        const changesPermissionMode = nextPermissionMode !== (sdkOptions.permissionMode || 'default');
        const changesModel = next.model !== sdkOptions.model;
        if ((changesPermissionMode && !instance.setPermissionMode) || (changesModel && !instance.setModel)) {
          return null;
        }

        // A turn sent right after an interrupt waits for the interrupted
        // turn's `result`, or it would be taken for this turn's.
        if (interruptSettled) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            interruptSettled,
            new Promise<void>((resolve) => { timer = setTimeout(resolve, INTERRUPT_SETTLE_MS); }),
          ]);
          clearTimeout(timer);
        }

        try {
          if (changesPermissionMode) {
            await instance.setPermissionMode!(nextPermissionMode);
          }
          if (changesModel) {
            await instance.setModel!(next.model);
          }
        } catch (error) {
          console.warn('[Claude SDK] Could not apply the new turn\'s options to the live process:', (error as Error)?.message || error);
          return null;
        }

        // Everything from here on is synchronous, so the process cannot be
        // let go between this check and the push.
        if (!liveProcess.canTakeTurn()) {
          return null;
        }

        sdkOptions.permissionMode = next.permissionMode;
        sdkOptions.model = next.model;
        // What a new process would have been given; the launch's own lists are
        // contained in it (liveTurnTermsAccept), so the CLI's flags agree.
        sdkOptions.allowedTools = [...(next.allowedTools || [])];
        sdkOptions.disallowedTools = [...(next.disallowedTools || [])];
        planModeGrants.clear();
        syncPlanModeTools(sdkOptions.allowedTools, planModeGrants, turn.options.permissionMode);

        // The turn takes the process over until its own `result`.
        settleTurn();
        betweenTurns = false;
        // The turn's `result` may be the self-started one's; this turn owns it now.
        selfStartedTurnSince = null;
        heldForBackgroundWork = false;
        backgroundWorkPending = false;
        sawTaskEventThisTurn = false;
        turnCompleteSent = false;
        turnWriter = turn.writer;
        turnSessionSummary = turn.sessionSummary;
        const entry = getSession(sessionKey()!);
        if (entry) {
          // Reconnects swap the socket on the writer of the turn in flight.
          entry.writer = turn.writer;
        }
        if (typeof turn.writer.setSessionId === 'function') {
          turn.writer.setSessionId(capturedSessionId!);
        }

        const settled = new Promise<void>((resolve) => { settleDeliveredTurn = resolve; });
        if (canMoveTo(turn.billing)) moveTo(turn.billing);
        pushPrompt(trackPrompt(turn.messages));
        return { settled };
      },

      steerTurn: (messages, steer) => {
        const key = sessionKey();
        if (
          !key
          || betweenTurns
          || turnCompleteSent
          || deliveredTurnInterrupted
          || promptReleased
          || abortedSessionIds.has(key)
          || getSession(key)?.instance !== instance
          || ownPromptUuids.has(steer.steerId)
        ) {
          return false;
        }
        // `next` is the CLI's own priority for a message typed mid-turn.
        const steered = trackPrompt(messages, steer.steerId).map((message): AnyRecord => ({ ...message, priority: 'next' }));
        if (!pushPrompt(steered)) {
          return false;
        }
        for (const message of steered) {
          pendingSteers.add(message.uuid);
        }
        turnWriter.send(createNormalizedMessage({
          kind: 'steer_pending',
          steerId: steer.steerId,
          content: steer.content,
          sessionId: capturedSessionId || sessionId || null,
          provider: 'claude',
        }));
        return true;
      },

      interruptForSteer: async (steerId) => {
        if (!pendingSteers.has(steerId) || turnCompleteSent) {
          return false;
        }
        await instance.interrupt();
        return true;
      },

      cancelSteer: async (steerId) => {
        if (!pendingSteers.has(steerId) || turnCompleteSent) {
          return false;
        }
        const cancelled = await (instance as unknown as CancelAsyncMessageQuery).cancelAsyncMessage(steerId);
        if (!cancelled || !pendingSteers.delete(steerId)) {
          return false;
        }
        ownPromptUuids.delete(steerId);
        turnWriter.send(createNormalizedMessage({
          kind: 'steer_cancelled',
          steerId,
          sessionId: capturedSessionId || sessionId || null,
          provider: 'claude',
        }));
        // A `result` held for this message has nothing left to wait for.
        if (pendingSteers.size === 0 && steerPickupTimer) {
          clearTimeout(steerPickupTimer);
          steerPickupTimer = null;
          settleBetweenTurns();
          completeTurn();
          settleTurn();
        }
        return true;
      },

      interruptTurn: async () => {
        if (!settleDeliveredTurn || turnCompleteSent) {
          return false;
        }
        // The abort completes the turn for the client; the interrupted turn's
        // own `result` must not complete it a second time.
        turnCompleteSent = true;
        deliveredTurnInterrupted = true;
        pendingSteers.clear();
        interruptSettled = new Promise<void>((resolve) => { resolveInterruptSettled = resolve; });
        // The interrupted turn normally ends with a `result`, which settles it
        // and puts the process between turns; one that does not is killed.
        liveProcess.ensureStopped(await requestInterrupt(instance, sessionKey()));
        return true;
      },

      ensureStopped: (interrupted) => {
        const kill = () => {
          console.warn(`[Claude SDK] Session ${sessionKey()} did not stop when interrupted; killing its process.`);
          killedInstances.add(instance);
          instance.close?.();
        };
        if (!interrupted) {
          kill();
          return;
        }
        if (betweenTurns) {
          return;
        }
        const timer = setTimeout(() => {
          turnEndListeners.delete(onTurnEnd);
          kill();
        }, STOP_GRACE_MS);
        const onTurnEnd = () => clearTimeout(timer);
        turnEndListeners.add(onTurnEnd);
      },

      selfStartedTurnSince: () => selfStartedTurnSince,

      interruptSelfStartedTurn: async () => {
        if (selfStartedTurnSince === null || promptReleased) {
          return false;
        }
        return requestInterrupt(instance, sessionKey());
      },
    };

    // canUseTool reads the mode and allow list from sdkOptions, so they change
    // together with the process; otherwise a switch to bypass would still prompt.
    const runQuery = queryInstance;
    const applyPermissionMode = async (permissionMode: string) => {
      const sdkPermissionMode = resolveSdkPermissionMode(permissionMode, Boolean(options.toolsSettings?.skipPermissions));
      await runQuery.setPermissionMode!(sdkPermissionMode);
      sdkOptions.permissionMode = sdkPermissionMode;
      syncPlanModeTools(sdkOptions.allowedTools, planModeGrants, permissionMode);
    };

    // Tells the client the turn is over; the process stays up for the next one.
    const completeTurn = () => {
      turnCompleteSent = true;
      turnWriter.send({
        ...createCompleteMessage({ provider: 'claude', sessionId: capturedSessionId || sessionId || null, exitCode: 0 }),
        // Tells the composer the next turn can go into this process.
        ...(liveProcess.canTakeTurn() ? { liveTurn: launchTerms } : {}),
      });
      notifyRunStopped({
        userId: turnWriter?.userId || null,
        provider: 'claude',
        sessionId: sessionId || capturedSessionId || null,
        sessionName: turnSessionSummary,
        stopReason: 'completed'
      });
    };

    // Completes a turn whose `result` was held for a steered message the CLI
    // never started.
    const stopWaitingForSteers = () => {
      steerPickupTimer = null;
      if (pendingSteers.size === 0 || turnCompleteSent) {
        return;
      }
      pendingSteers.clear();
      settleBetweenTurns();
      completeTurn();
      settleTurn();
    };

    // Starts Remote Control once the process is registered under its session,
    // when the turn that launched it asked for it.
    let remoteControlRequested = options.remoteControl === true;
    const startRequestedRemoteControl = () => {
      const key = sessionKey();
      if (!remoteControlRequested || !key) {
        return;
      }
      remoteControlRequested = false;
      setClaudeSDKRemoteControl(key, true)
        .catch((error: unknown): RemoteControlState => ({ enabled: false, sessionUrl: null, error: (error as Error)?.message || String(error) }))
        .then((state) => {
          if (state) {
            turnWriter.send(createRemoteControlMessage(key, state));
          }
        });
    };

    // Track the query instance for abort capability
    if (sessionKey()) {
      addSession(sessionKey()!, queryInstance, ws, releasePromptStream, liveProcess, applyPermissionMode);
      startRequestedRemoteControl();
    }

    // An idle launch has no turn of its own: it ends at once and leaves the process ready for the next.
    if (startIdle) {
      settleBetweenTurns();
      turnCompleteSent = true;
      turnWriter.send({
        ...createCompleteMessage({ provider: 'claude', sessionId: sessionId || null, exitCode: 0 }),
        ...(liveProcess.canTakeTurn() ? { liveTurn: launchTerms } : {}),
      });
    }

    // Process streaming messages
    console.log('Starting async generator loop for session:', capturedSessionId || 'NEW');
    for await (const rawMessage of queryInstance) {
      const message = rawMessage as AnyRecord;
      // Capture session ID from first message
      // An idle process reports its id from startup hooks before any transcript exists; recording that id
      // would leave the chat resuming a conversation the CLI never wrote.
      if (message.session_id && !capturedSessionId && !(startIdle && message.type === 'system')) {

        capturedSessionId = message.session_id;
        addSession(sessionKey()!, queryInstance, turnWriter, releasePromptStream, liveProcess, applyPermissionMode);
        startRequestedRemoteControl();

        // Set session ID on writer
        if (turnWriter.setSessionId && typeof turnWriter.setSessionId === 'function') {
          turnWriter.setSessionId(capturedSessionId!);
        }

        // Send session-created event only once for sessions with nothing to resume
        if (!providerSessionId && !sessionCreatedSent) {
          sessionCreatedSent = true;
          turnWriter.send(createNormalizedMessage({ kind: 'session_created', newSessionId: capturedSessionId, sessionId: capturedSessionId, provider: 'claude' }));
        }
      } else {
        // session_id already captured
      }

      if (message.type === 'user' && message.isReplay && ownPromptUuids.delete(message.uuid)) {
        if (pendingSteers.delete(message.uuid)) {
          // Shown where the model read it. The `local_` id lets the client
          // retire it for the transcript's own row once that is loaded.
          const delivered = hiddenSteerUuids.delete(message.uuid) ? [] : context.normalizeMessage({
            type: 'user',
            uuid: message.uuid,
            timestamp: new Date().toISOString(),
            message: message.message,
          }, capturedSessionId || sessionId || null);
          delivered.forEach((row, index) => {
            turnWriter.send({ ...row, id: `local_steer_${message.uuid}_${index}`, steerId: message.uuid });
          });
          if (pendingSteers.size === 0 && steerPickupTimer) {
            clearTimeout(steerPickupTimer);
            steerPickupTimer = null;
          }
        }
        continue;
      }

      // Main-thread output while no turn of ours is in flight is the CLI working
      // on a turn it started itself; a subagent's output carries its parent tool.
      if (
        betweenTurns
        && selfStartedTurnSince === null
        && (message.type === 'assistant' || message.type === 'stream_event')
        && !message.parent_tool_use_id
      ) {
        selfStartedTurnSince = Date.now();
      }

      // Transform and normalize message via adapter
      const transformedMessage = transformMessage(message);
      const sid = capturedSessionId || sessionId || null;

      // Use adapter to normalize SDK events into NormalizedMessage[]
      const normalized = context.normalizeMessage(transformedMessage, sid);
      for (const msg of normalized) {
        // Preserve parentToolUseId from SDK wrapper for subagent tool grouping
        if (transformedMessage.parentToolUseId && !msg.parentToolUseId) {
          msg.parentToolUseId = transformedMessage.parentToolUseId;
        }
        if (isSubagentPromptEcho(msg)) {
          continue;
        }
        turnWriter.send(msg);
      }

      if (
        message.type === 'assistant'
        && !message.parent_tool_use_id
        && typeof message.message?.model === 'string'
        && message.message.model !== '<synthetic>'
      ) {
        mainThreadModel = message.message.model;
      }

      // Only a turn's `result` states the window of the model that served it.
      const turnContextWindow = readReportedContextWindow(message, mainThreadModel);
      const contextWindowChanged = Boolean(turnContextWindow) && turnContextWindow !== reportedContextWindow;
      if (turnContextWindow) {
        reportedContextWindow = turnContextWindow;
        rememberClaudeContextWindow(message.session_id || capturedSessionId, turnContextWindow, sdkOptions.model);
        if (contextWindowChanged && sessionKey()) {
          // A history page cached before this turn ended carries the old total.
          sessionHistoryCache.invalidate(sessionKey());
        }
      }

      // Extract and send token budget updates from assistant usage payloads,
      // falling back to the turn's cumulative bill only for SDK builds that
      // report no per-assistant usage at all.
      let tokenBudgetData = extractTokenBudget(message, reportedContextWindow)
        || (assistantBudgetSent ? null : extractCumulativeTokenBudget(message, reportedContextWindow));
      if (
        !tokenBudgetData
        && turnContextWindow
        && lastSentTokenBudget
        && lastSentTokenBudget.total !== turnContextWindow
      ) {
        // The reading stands; only the window it is measured against was wrong.
        tokenBudgetData = { ...(lastSentTokenBudget as TokenBudget), total: turnContextWindow };
      }
      if (tokenBudgetData) {
        if (message.type === 'assistant') {
          assistantBudgetSent = true;
        }
        lastSentTokenBudget = tokenBudgetData;
        turnWriter.send(createNormalizedMessage({ kind: 'status', text: 'token_budget', tokenBudget: tokenBudgetData, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
      }

      if (startsBackgroundWork(message)) {
        backgroundWorkPending = true;
      }
      if (message.type === 'system' && message.subtype === 'task_started') {
        sawTaskEventThisTurn = true;
      }
      // The CLI answers a task of its own finishing between turns with a turn that reports it, so the session is busy
      // from here on; waiting for that turn's first output would show it idle in between.
      if (
        betweenTurns
        && selfStartedTurnSince === null
        && reportsBackBetweenTurns(message, backgroundWork.outstanding(sessionKey()!))
      ) {
        selfStartedTurnSince = Date.now();
      }
      backgroundWork.apply(sessionKey()!, message);

      if (message.type === 'system' && message.subtype === 'init' && typeof message.apiKeySource === 'string') {
        billedToKey ||= !['none', 'oauth'].includes(message.apiKeySource);
        if (billedToKey) launchAccount = API_KEY_ACCOUNT_ID;
      }
      if (message.type === 'system' && message.subtype === 'init' && Array.isArray(message.skills)) {
        commandIsSkill = message.skills.includes(slashCommandName);
      }
      // A built-in CLI command never reaches the model, so only a skill gets the follow-up.
      if (!followUpSent && commandIsSkill && message.type === 'assistant' && !message.parent_tool_use_id) {
        followUpSent = true;
        steerHiddenPrompt(followUpInstruction);
      }
      if (message.type === 'rate_limit_event' && !billedToKey) {
        lastRateLimitInfo = message.rate_limit_info ?? lastRateLimitInfo;
        claudeBilling.noteRateLimit(message.rate_limit_info, launchAccount ?? undefined);
      }
      // The plan's limit reaches the stream as a synthetic assistant message ("You've hit your 5-hour limit").
      if (message.type === 'assistant' && message.error === 'rate_limit' && !message.parent_tool_use_id && !billedToKey) {
        claudeBilling.noteLimitHit(lastRateLimitInfo, sessionKey(), launchAccount ?? undefined);
      }
      if (!message.parent_tool_use_id && Array.isArray(message.message?.content)) {
        for (const block of message.message.content) {
          if (message.type === 'assistant' && block?.type === 'tool_use') runningToolUses.add(block.id);
          if (message.type === 'user' && block?.type === 'tool_result') runningToolUses.delete(block.tool_use_id);
        }
      }
      if (message.type === 'result') {
        runningToolUses.clear();
      } else if (!message.parent_tool_use_id && (message.type === 'assistant' || message.type === 'user')) {
        checkSubscriptionBack();
      }
      if (message.type === 'assistant' && billedToKey) {
        claudeBilling.recordUsage(message.message, sessionId || capturedSessionId || null);
      }
      if (message.type === 'result' && billedToKey && typeof message.total_cost_usd === 'number') {
        claudeBilling.recordSpend(message.total_cost_usd - lastCostTotal, sessionId || capturedSessionId || null);
        lastCostTotal = message.total_cost_usd;
      }

      if (message.type === 'result') {
        signalTurnEnd();
        // The turn is done as far as the client is concerned.
        const abortPending = sessionKey() ? abortedSessionIds.has(sessionKey()) : false;
        const completesTurn = !turnCompleteSent && !abortPending;
        // The CLI runs a steered message it did not take within this turn as
        // a turn of its own, which the client sees as the rest of this one.
        if (completesTurn && pendingSteers.size > 0) {
          if (!steerPickupTimer) {
            steerPickupTimer = setTimeout(stopWaitingForSteers, STEER_PICKUP_MS);
            steerPickupTimer.unref?.();
          }
          continue;
        }
        // A result after the turn already reported complete means the work we
        // held the process open for has finished and pushed a follow-up turn
        // — the last of it, when nothing else is still running.
        const reportsBackgroundWorkDone = !completesTurn
          && heldForBackgroundWork
          && !abortPending
          && !backgroundWork.hasOutstanding(sessionKey()!);

        settleBetweenTurns();

        if (completesTurn) {
          completeTurn();
        } else if (reportsBackgroundWorkDone) {
          notifyBackgroundWorkCompleted({
            userId: turnWriter?.userId || null,
            provider: 'claude',
            sessionId: sessionId || capturedSessionId || null,
            sessionName: turnSessionSummary
          });
        }
        // A delivered turn's run ends with its `result` (after the `complete`
        // above), as does an interrupt's wait for it.
        settleTurn();
      }
    }

    // Clean up session on completion — only while this run still owns the map
    // entry. A superseding run may have replaced it, and deleting here would
    // strand that run.
    if (sessionKey() && getSession(sessionKey()!)?.instance === queryInstance) {
      removeSession(sessionKey()!);
    }

    // A superseded run winds down silently: the map entry, the abort flag,
    // and all client-facing events belong to the run that replaced it.
    const superseded = supersededInstances.has(queryInstance);

    // Send the terminal completion event — skipped for aborted runs, whose
    // terminal `complete` (aborted: true) was already sent by abort-session, and
    // for runs that already reported completion when their `result` arrived.
    const wasAborted = (!superseded && sessionKey() ? abortedSessionIds.delete(sessionKey()!) : false)
      || killedInstances.has(queryInstance);
    if (!turnCompleteSent && !superseded) {
      turnCompleteSent = true;
      if (!wasAborted) {
        turnWriter.send(createCompleteMessage({ provider: 'claude', sessionId: capturedSessionId || sessionId || null, exitCode: 0 }));
      }
      notifyRunStopped({
        userId: turnWriter?.userId || null,
        provider: 'claude',
        sessionId: sessionId || capturedSessionId || null,
        sessionName: turnSessionSummary,
        stopReason: wasAborted ? 'aborted' : 'completed'
      });
    }
    // Complete

  } catch (error) {
    console.error('SDK query error:', error);

    // Clean up session on error — only while this run still owns the map entry
    // (a superseding run may have replaced it).
    if (sessionKey() && getSession(sessionKey()!)?.instance === queryInstance) {
      removeSession(sessionKey()!);
    }

    if (queryInstance && supersededInstances.has(queryInstance)) {
      // Interrupted because a newer run took over this session id; that run
      // owns the abort flag and all further client-facing events.
      return;
    }

    const wasAborted = (sessionKey() ? abortedSessionIds.delete(sessionKey()!) : false)
      || Boolean(queryInstance && killedInstances.has(queryInstance));
    if (wasAborted) {
      // The abort already produced the terminal complete; a generator throw
      // caused by interrupt() or close() is expected noise, not a user-facing error.
      return;
    }

    // Check if Claude CLI is installed for a clearer error message
    const installed = await context.isProviderInstalled();
    const errorContent = !installed
      ? 'Claude Code is not installed. Please install it first: https://docs.anthropic.com/en/docs/claude-code'
      : (error as Error).message;

    // Send error to WebSocket, then the terminal complete. A run that already
    // reported completion and then failed during its post-turn hold still
    // surfaces the error, but must not emit a second terminal complete.
    turnWriter.send(createNormalizedMessage({ kind: 'error', content: errorContent, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
    if (!turnCompleteSent) {
      turnWriter.send(createCompleteMessage({ provider: 'claude', sessionId: capturedSessionId || sessionId || null, exitCode: 1 }));
    }
    notifyRunFailed({
      userId: turnWriter?.userId || null,
      provider: 'claude',
      sessionId: sessionId || capturedSessionId || null,
      sessionName: turnSessionSummary,
      error
    });
  } finally {
    if (steerPickupTimer) {
      clearTimeout(steerPickupTimer);
    }
    if (subscriptionBackTimer) {
      clearInterval(subscriptionBackTimer);
    }
    stopFollowingToken?.();
    // Always close stdin — otherwise an aborted or failed run leaves the CLI
    // process (and its MCP servers) alive until the server exits.
    releasePromptStream();
    // A turn delivered into this process ends with it.
    settleTurn();
    signalTurnEnd();
  }
}

/**
 * Aborts an active SDK session
 * @param {string} sessionId - Session identifier
 * @returns {boolean} True if session was aborted, false if not found
 */
async function abortClaudeSDKSession(sessionId: string) {
  // A run still starting up has no process to interrupt yet; it checks this
  // before launching one.
  lastStopBySession.set(sessionId, ++stopCount);

  if (abortsInFlight.has(sessionId)) {
    return true;
  }

  const session = getSession(sessionId);

  if (!session) {
    console.log(`Session ${sessionId} not found`);
    return false;
  }

  abortsInFlight.add(sessionId);
  try {
    // A turn delivered into a live process is interrupted in place and settles
    // on its own `result`; see LiveProcess.interruptTurn.
    if (await session.liveProcess?.interruptTurn()) {
      return true;
    }

    console.log(`Aborting SDK session: ${sessionId}`);

    // Mark before interrupting so the run loop knows not to emit its own
    // terminal complete (the abort handler sends the aborted one).
    abortedSessionIds.add(sessionId);

    const interrupted = await requestInterrupt(session.instance, sessionId);

    // Release the held stdin stream; without this the CLI stays up for the rest
    // of the post-turn hold even though the user cancelled.
    session.releaseInput?.();
    session.status = 'aborted';
    removeSession(sessionId);

    if (session.liveProcess) {
      session.liveProcess.ensureStopped(interrupted);
    } else if (!interrupted) {
      killedInstances.add(session.instance);
      session.instance.close?.();
    }
    return true;
  } finally {
    abortsInFlight.delete(sessionId);
  }
}

/**
 * Sessions whose background tasks are still outstanding, with the tasks.
 *
 * A session stays here after its turn's `result` for as long as the work is
 * outstanding — which is exactly the window in which nothing else (the chat
 * run registry marks the run completed at `result`) knows the session is
 * still busy. A process with nothing outstanding is idle and not listed.
 */
function listClaudeSDKBackgroundWork(): Array<{
  sessionId: string;
  tasks: BackgroundTaskSummary[];
  liveTurn?: LiveTurnTerms;
}> {
  return backgroundWork.list().map((entry) => {
    const liveProcess = getSession(entry.sessionId)?.liveProcess;
    return liveProcess?.canTakeTurn() ? { ...entry, liveTurn: liveProcess.terms } : entry;
  });
}

/** Sessions whose process is in a turn the CLI started itself, with when it started; see LiveProcess.selfStartedTurnSince. */
function listClaudeSDKSelfStartedTurns(): Array<{ sessionId: string; startedAt: number }> {
  const turns: Array<{ sessionId: string; startedAt: number }> = [];
  for (const [sessionId, session] of activeSessions) {
    const startedAt = session.liveProcess?.selfStartedTurnSince();
    if (typeof startedAt === 'number') {
      turns.push({ sessionId, startedAt });
    }
  }
  return turns;
}

/** Interrupts the session's turn the CLI started itself, as LiveProcess.interruptSelfStartedTurn. */
async function interruptClaudeSDKSelfStartedTurn(sessionId: string): Promise<boolean> {
  return Boolean(await getSession(sessionId)?.liveProcess?.interruptSelfStartedTurn());
}

/**
 * Whether a turn with these options would go into the session's held process
 * rather than replace it. Checks the client-facing terms only; the run itself
 * also compares what the server resolves (cwd, MCP servers, the effort the
 * model allows) and starts a new process should one of those differ.
 * @param {string} sessionId - Session identifier
 * @param {Object} options - The turn's `chat.send` options
 * @returns {boolean}
 */
function acceptsClaudeSDKLiveTurn(sessionId: string, options: AnyRecord): boolean {
  const liveProcess = getSession(sessionId)?.liveProcess;
  return Boolean(liveProcess?.canTakeTurn() && liveTurnTermsAccept(liveProcess.terms, readLiveTurnTerms(options)));
}

// The model reads a message taken mid-turn inside a tool loop, and left to
// itself often answers it only in its thinking, which the user sees collapsed:
// across 440 such messages in local transcripts, 154 got a visible reply. A
// softer ask ("not only in your thinking") was still answered in thinking.
const STEER_REPLY_INSTRUCTION = 'The user sent this while you were working. The user cannot see your thinking. '
  + 'Before any further tool call, write a text reply to this message that the user can read, then continue.';

/**
 * Adds a message to the session's turn in flight, as LiveProcess.steerTurn.
 * @param {string} sessionId - Session identifier
 * @param {string} command - The message text
 * @param {Object} options - `steerId`, and the `images`, `files` and `cwd` a `chat.send` turn gets
 * @returns {Promise<boolean>} False when the session has no turn in flight
 */
async function steerClaudeSDKTurn(sessionId: string, command: string, options: AnyRecord) {
  const liveProcess = getSession(sessionId)?.liveProcess;
  if (!liveProcess || typeof options.steerId !== 'string') {
    return false;
  }
  const prompt = appendPromptText(command, STEER_REPLY_INSTRUCTION);
  const messages = await buildPromptMessages(prompt, options.images, options.files, options.cwd);
  return liveProcess.steerTurn(messages, { steerId: options.steerId, content: command });
}

/**
 * Interrupts a session's turn for a steered message still waiting, as
 * LiveProcess.interruptForSteer.
 * @param {string} sessionId - Session identifier
 * @param {string} steerId - The id the message was steered with
 * @returns {Promise<boolean>} False when the message is not waiting
 */
async function interruptClaudeSDKTurnForSteer(sessionId: string, steerId: string) {
  return Boolean(await getSession(sessionId)?.liveProcess?.interruptForSteer(steerId));
}

/**
 * Drops a session's steered message the CLI has not taken yet, as
 * LiveProcess.cancelSteer.
 * @param {string} sessionId - Session identifier
 * @param {string} steerId - The id the message was steered with
 * @returns {Promise<boolean>} False when the message is not waiting
 */
async function cancelClaudeSDKSteer(sessionId: string, steerId: string) {
  return Boolean(await getSession(sessionId)?.liveProcess?.cancelSteer(steerId));
}

/**
 * Lets go of the process a session keeps between turns, when no turn is in
 * flight: its background tasks are stopped and stdin is ended, so the CLI and
 * its MCP servers exit. A session with a turn running is left alone; the
 * caller aborts that first if it means to.
 *
 * Used by the providers module's sessions service when a chat is archived or
 * deleted, and by the websocket module's session-process stopper.
 * @param {string} sessionId - Session identifier
 * @returns {boolean} True when a process was let go
 */
function releaseClaudeSDKIdleProcess(sessionId: string): boolean {
  if (!getSession(sessionId)?.liveProcess?.canTakeTurn()) {
    return false;
  }
  releaseHeldSession(sessionId);
  return true;
}

/**
 * Ends every session process at once, for server shutdown. `close()` kills the
 * CLI subprocess (and with it its MCP servers) synchronously, which is what a
 * shutdown about to exit needs; ending stdin would leave the CLI waiting for
 * its background agents with nobody listening.
 */
function closeAllClaudeSDKProcesses(): void {
  for (const [sessionId, session] of activeSessions) {
    try {
      session.instance.close?.();
    } catch (error) {
      console.error(`Error closing the Claude process for session ${sessionId}:`, (error as Error)?.message || error);
    }
    session.releaseInput?.();
  }
}

/**
 * Stops one outstanding background task through the SDK, which then emits a
 * `task_notification` with status `stopped` — the same event that drops the
 * task from the tracker and settles its card.
 *
 * The CLI acknowledges `stop_task` even when it stops nothing (seen with a
 * Monitor task, CLI 2.1.318), so the stop only counts once the task has left
 * the tracker; otherwise this throws and the user hears the stop failed.
 * @param {string} sessionId - Session identifier
 * @param {string} taskId - The task's `task_id` as reported on `task_started`
 * @param {number} confirmMs - How long to wait for the task to settle
 * @returns {Promise<boolean>} False when no live process is tracking the task
 */
// A repeated ✕ joins the stop under way instead of sending stop_task again.
const pendingTaskStops = new Map<string, Promise<boolean>>();

function stopClaudeSDKTask(sessionId: string, taskId: string, confirmMs = 5000): Promise<boolean> {
  const key = `${sessionId}\u0000${taskId}`;
  const pending = pendingTaskStops.get(key);
  if (pending) return pending;
  const stop = runClaudeSDKTaskStop(sessionId, taskId, confirmMs)
    .finally(() => pendingTaskStops.delete(key));
  pendingTaskStops.set(key, stop);
  return stop;
}

async function runClaudeSDKTaskStop(sessionId: string, taskId: string, confirmMs: number): Promise<boolean> {
  const session = getSession(sessionId);
  const stopTask = session?.instance?.stopTask;
  if (!session || !stopTask || !backgroundWork.has(sessionId, taskId)) {
    return false;
  }
  // Not awaited: the CLI may answer late or never, and the task leaving the
  // tracker is what counts, so one deadline covers both waits.
  let answered = false;
  let failed = false;
  let failure: unknown;
  stopTask.call(session.instance, taskId).then(
    () => { answered = true; },
    (error: unknown) => { answered = true; failed = true; failure = error; },
  );
  const deadline = Date.now() + confirmMs;
  while (backgroundWork.has(sessionId, taskId)) {
    if (failed) {
      throw failure;
    }
    if (Date.now() >= deadline) {
      throw new Error(answered
        ? `Claude Code acknowledged the stop, but background task "${taskId}" is still running.`
        : `Claude Code did not answer the stop of background task "${taskId}".`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

/**
 * Switches a live session to another permission mode, for the tool calls still
 * to come in its current turn.
 * @param {string} sessionId - Session identifier
 * @param {string} permissionMode - One of the SDK's permission modes
 * @returns {Promise<boolean>} False when no live process holds the session, or the mode is unknown
 */
async function setClaudeSDKPermissionMode(sessionId: string, permissionMode: string) {
  const session = getSession(sessionId);
  if (!session?.applyPermissionMode || session.status !== 'active' || !CLAUDE_PERMISSION_MODES.has(permissionMode)) {
    return false;
  }
  await session.applyPermissionMode(permissionMode);
  return true;
}

/** Whether a session's live process runs a Remote Control bridge, and where claude.ai shows it. */
type RemoteControlState = { enabled: boolean; sessionUrl: string | null; error?: string };

// The SDK's Query has this at runtime (0.3.165) but leaves it out of its typings.
type RemoteControlQuery = {
  enableRemoteControl?(enabled: boolean, name?: string): Promise<{ session_url?: string } | undefined>;
};

function createRemoteControlMessage(sessionId: string, state: RemoteControlState) {
  return createNormalizedMessage({ kind: 'remote_control', sessionId, provider: 'claude', ...state });
}

/**
 * Starts or stops Remote Control in a session's live process, so the chat can
 * be followed and driven from claude.ai or the Claude app.
 * @param {string} sessionId - Session identifier
 * @param {boolean} enabled - Whether the bridge should run
 * @returns {Promise<RemoteControlState|null>} Null when no live process holds the session
 */
async function setClaudeSDKRemoteControl(sessionId: string, enabled: boolean): Promise<RemoteControlState | null> {
  const session = getSession(sessionId);
  if (!session || session.status !== 'active') {
    return null;
  }
  const instance = session.instance as unknown as RemoteControlQuery;
  if (!instance.enableRemoteControl) {
    throw new Error('This Claude Agent SDK version cannot start Remote Control.');
  }
  const response = await instance.enableRemoteControl(enabled);
  if (enabled && response?.session_url) {
    remoteControlUrls.set(sessionId, response.session_url);
  } else {
    remoteControlUrls.delete(sessionId);
  }
  return { enabled, sessionUrl: remoteControlUrls.get(sessionId) ?? null };
}

/** Reduces the SDK's per-server status to what the `/mcp` view shows; env vars and headers stay on the server. */
function toLiveMcpServerStatus(server: AnyRecord): LiveMcpServerStatus {
  const config = (server.config ?? {}) as AnyRecord;
  const commandLine = typeof config.command === 'string'
    ? [config.command, ...(Array.isArray(config.args) ? config.args : [])].join(' ')
    : undefined;
  const target = typeof config.url === 'string' ? config.url : commandLine;
  const transport = typeof config.type === 'string' ? config.type : (commandLine ? 'stdio' : undefined);
  return {
    name: String(server.name),
    status: server.status,
    ...(server.error ? { error: String(server.error) } : {}),
    ...(server.scope ? { scope: String(server.scope) } : {}),
    ...(transport ? { transport } : {}),
    ...(target ? { target } : {}),
    ...(server.serverInfo?.version ? { serverVersion: String(server.serverInfo.version) } : {}),
    toolCount: Array.isArray(server.tools) ? server.tools.length : 0,
  };
}

/**
 * Lists the MCP servers of a session's live process with their connection state.
 * @param {string} sessionId - Session identifier
 * @returns {Promise<LiveMcpServerStatus[]|null>} Null when no live process holds the session
 */
async function listClaudeSDKMcpServers(sessionId: string): Promise<LiveMcpServerStatus[] | null> {
  const session = getSession(sessionId);
  if (!session || session.status !== 'active') {
    return null;
  }
  const servers = await session.instance.mcpServerStatus!();
  return servers.map(toLiveMcpServerStatus).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Reconnects one MCP server in a session's live process. Throws the SDK's error when the reconnect fails.
 * @param {string} sessionId - Session identifier
 * @param {string} serverName - The server's configured name
 * @returns {Promise<boolean>} False when no live process holds the session
 */
async function reconnectClaudeSDKMcpServer(sessionId: string, serverName: string): Promise<boolean> {
  const session = getSession(sessionId);
  if (!session || session.status !== 'active') {
    return false;
  }
  await session.instance.reconnectMcpServer!(serverName);
  return true;
}

/**
 * Starts an MCP server's OAuth sign-in in a session's live process. The CLI listens for the redirect on a
 * localhost port of its own and reconnects the server once it lands.
 * @param {string} sessionId - Session identifier
 * @param {string} serverName - The server's configured name
 * @returns {Promise<{authUrl?: string}|null>} Null when no live process holds the session
 */
async function authenticateClaudeSDKMcpServer(sessionId: string, serverName: string): Promise<{ authUrl?: string } | null> {
  const session = getSession(sessionId);
  if (!session || session.status !== 'active') {
    return null;
  }
  const result = await session.instance.mcpAuthenticate!(serverName);
  return typeof result?.authUrl === 'string' ? { authUrl: result.authUrl } : {};
}

/**
 * Hands the redirect URL of a sign-in started by authenticateClaudeSDKMcpServer to the live process.
 * @param {string} sessionId - Session identifier
 * @param {string} serverName - The server's configured name
 * @param {string} callbackUrl - The full URL the identity provider redirected to
 * @returns {Promise<boolean>} False when no live process holds the session
 */
async function submitClaudeSDKMcpOAuthCallback(sessionId: string, serverName: string, callbackUrl: string): Promise<boolean> {
  const session = getSession(sessionId);
  if (!session || session.status !== 'active') {
    return false;
  }
  await session.instance.mcpSubmitOAuthCallbackUrl!(serverName, callbackUrl);
  return true;
}

/**
 * Checks if an SDK session is currently active
 * @param {string} sessionId - Session identifier
 * @returns {boolean} True if session is active
 */
function isClaudeSDKSessionActive(sessionId: string) {
  const session = getSession(sessionId);
  return Boolean(session && session.status === 'active');
}

/**
 * When the run behind a session started, or null when no run is up.
 *
 * The history reader uses this to tell a background agent launched by the
 * live process (still able to report back) from one launched by an earlier
 * process that has since exited (never will): a launch row older than the
 * live run cannot belong to it.
 * @param {string} sessionId - Session identifier
 * @returns {number|null} Epoch milliseconds the live run started, or null
 */
function getClaudeSDKSessionStartTime(sessionId: string) {
  const session = getSession(sessionId);
  return session && session.status === 'active' ? session.startTime : null;
}

/**
 * Gets all active SDK session IDs
 * @returns {Array<string>} Array of active session IDs
 */
function getActiveClaudeSDKSessions() {
  return getAllSessions();
}

/**
 * Get pending tool approvals for a specific session.
 * @param {string} sessionId - The session ID
 * @returns {Array} Array of pending permission request objects
 */
function getPendingApprovalsForSession(sessionId: string) {
  const pending: Array<AnyRecord & { requestId: string }> = [];
  for (const [requestId, resolver] of pendingToolApprovals.entries()) {
    if (resolver._sessionId === sessionId) {
      pending.push({
        requestId,
        toolName: resolver._toolName || 'UnknownTool',
        input: resolver._input,
        context: resolver._context,
        explanation: resolver._explanation,
        sessionId,
        receivedAt: resolver._receivedAt || new Date(),
      });
    }
  }
  return pending;
}

const CACHE_WARM_PROMPT = 'Reply with only the word: ok';

/**
 * Pings the session's prompt cache (see `IProviderRuntime.warmCache`). The fork is built exactly like a turn of the
 * session, since any difference in model, tools or system prompt misses the cache. Hooks are off so a plugin's
 * SessionStart output is not appended to every ping, and any tool call is refused.
 */
async function warmClaudeSDKCache(sessionId: string, options: AnyRecord, context: ProviderRuntimeContext): Promise<CacheWarmResult | null> {
  const providerSessionId = context.resolveProviderSessionId(sessionId);
  if (!providerSessionId) return null;

  const resolvedModel = await context.resolveResumeModel(sessionId, options.model);
  let effortModels: ProviderModelsDefinition = CLAUDE_PREDEFINED_MODELS;
  try {
    effortModels = await context.getProviderModels();
  } catch (error) {
    console.warn('[Claude SDK] Unable to load provider models for effort validation:', error);
  }
  const sdkOptions = mapCliOptionsToSDK({
    ...options,
    sessionId,
    providerSessionId,
    model: resolvedModel || options.model,
    effortModels,
    billing: claudeBilling.resolve(),
  });
  const mcpServers = await loadMcpConfig(options.cwd);
  if (mcpServers) {
    sdkOptions.mcpServers = mcpServers;
  }
  sdkOptions.forkSession = true;
  sdkOptions.persistSession = false;
  sdkOptions.maxTurns = 1;
  sdkOptions.settings = { ...(sdkOptions.settings || {}), disableAllHooks: true };
  sdkOptions.canUseTool = async () => ({ behavior: 'deny', message: 'This is a cache-warming ping. Answer without tools.' });

  async function* prompt() {
    yield { type: 'user', message: { role: 'user', content: CACHE_WARM_PROMPT }, parent_tool_use_id: null, session_id: providerSessionId } as SDKUserMessage;
  }
  const createQuery = context.createQuery ?? query;
  let usage: AnyRecord | null = null;
  for await (const message of createQuery({ prompt: prompt(), options: sdkOptions }) as AsyncIterable<AnyRecord>) {
    if (message.type === 'result') {
      usage = (message.usage ?? null) as AnyRecord | null;
    }
  }
  if (!usage) {
    throw new Error('The ping ended without a result.');
  }
  return {
    cacheReadTokens: Number(usage.cache_read_input_tokens) || 0,
    cacheWriteTokens: Number(usage.cache_creation_input_tokens) || 0,
    inputTokens: Number(usage.input_tokens) || 0,
  };
}

/**
 * Reconnect a session's WebSocketWriter to a new raw WebSocket.
 * Called when client reconnects (e.g. page refresh) while SDK is still running.
 * @param {string} sessionId - The session ID
 * @param {Object} newRawWs - The new raw WebSocket connection
 * @returns {boolean} True if writer was successfully reconnected
 */
function reconnectSessionWriter(sessionId: string, newRawWs: unknown) {
  const session = getSession(sessionId);
  if (!session?.writer?.updateWebSocket) return false;
  session.writer.updateWebSocket(newRawWs);
  console.log(`[RECONNECT] Writer swapped for session ${sessionId}`);
  return true;
}

export const claudeRuntime = {
  run: queryClaudeSDK,
  abort: abortClaudeSDKSession,
  permissions: {
    resolve: resolveToolApproval,
    listPending: getPendingApprovalsForSession,
  },
  listBackgroundWork: listClaudeSDKBackgroundWork,
  listSelfStartedTurns: listClaudeSDKSelfStartedTurns,
  interruptSelfStartedTurn: interruptClaudeSDKSelfStartedTurn,
  stopBackgroundTask: stopClaudeSDKTask,
  acceptsLiveTurn: acceptsClaudeSDKLiveTurn,
  setPermissionMode: setClaudeSDKPermissionMode,
  setRemoteControl: setClaudeSDKRemoteControl,
  warmCache: warmClaudeSDKCache,
  listMcpServers: listClaudeSDKMcpServers,
  reconnectMcpServer: reconnectClaudeSDKMcpServer,
  authenticateMcpServer: authenticateClaudeSDKMcpServer,
  submitMcpOAuthCallback: submitClaudeSDKMcpOAuthCallback,
  steerTurn: steerClaudeSDKTurn,
  interruptForSteer: interruptClaudeSDKTurnForSteer,
  cancelSteer: cancelClaudeSDKSteer,
  releaseIdleProcess: releaseClaudeSDKIdleProcess,
  closeAll: closeAllClaudeSDKProcesses,
};

// Export public API
export {
  queryClaudeSDK,
  abortClaudeSDKSession,
  listClaudeSDKBackgroundWork,
  listClaudeSDKSelfStartedTurns,
  interruptClaudeSDKSelfStartedTurn,
  stopClaudeSDKTask,
  acceptsClaudeSDKLiveTurn,
  setClaudeSDKPermissionMode,
  setClaudeSDKRemoteControl,
  steerClaudeSDKTurn,
  interruptClaudeSDKTurnForSteer,
  cancelClaudeSDKSteer,
  releaseClaudeSDKIdleProcess,
  closeAllClaudeSDKProcesses,
  isClaudeSDKSessionActive,
  getClaudeSDKSessionStartTime,
  getActiveClaudeSDKSessions,
  resolveToolApproval,
  getPendingApprovalsForSession,
  reconnectSessionWriter,
  extractTokenBudget,
  extractCumulativeTokenBudget
};
