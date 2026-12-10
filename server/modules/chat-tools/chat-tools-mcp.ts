#!/usr/bin/env node
// Stdio MCP server `cloudcli-chat`: tools an agent uses on the chat it runs in, and to start new chats.
// Self-contained on purpose: it may run straight from source through tsx, where
// the `@/` path aliases do not resolve.

type JsonRpcRequest = {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
};

const apiUrl = (process.env.CLOUDCLI_CHAT_TOOLS_API_URL || 'http://127.0.0.1:3001/api/chat-tools-mcp').replace(/\/$/, '');
const apiToken = process.env.CLOUDCLI_CHAT_TOOLS_MCP_TOKEN || '';
// Set per chat turn by the provider runtime (AGENT_SESSION_ID_ENV in server/shared/utils.ts).
const sessionId = process.env.CLOUDCLI_SESSION_ID || '';

const tools = [
  {
    name: 'set_chat_name',
    description: 'Set the name of the current chat as shown in the CloudCLI sidebar. Use a short name of 2 or 3 words that says what the chat is about.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The new chat name, 2 or 3 words.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'get_comments',
    description: 'List the open review comment threads the user left on the plan of this chat, with each thread id, the quoted passage and every message so far.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'reply_to_comment',
    description: 'Reply in one review comment thread the user left on a plan or file. Answer the comment directly: say what you changed or will change, '
      + 'or ask what you need to know. Only the user resolves a thread.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'number', description: 'The thread id, as listed in "[thread <id>]".' },
        body: { type: 'string', description: 'The reply, in markdown.' },
      },
      required: ['threadId', 'body'],
    },
  },
  {
    name: 'start_chat',
    description: 'Start a new CloudCLI chat that runs the given message as its first turn, in auto permission mode and on the same provider as this chat. '
      + 'By default it is a thread of this chat, folded under it in the CloudCLI sidebar. It is a full chat the user can open and talk to, not a subagent. '
      + 'Returns as soon as the chat has started, without waiting for its answer.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'The first message. The new chat has no history, so it must stand alone.' },
        model: { type: 'string', description: 'Model for the new chat, as the model picker names it (e.g. "opus[1m]", "sonnet[1m]", "fable").' },
        effort: { type: 'string', description: 'Optional reasoning effort: "low", "medium", "high", "xhigh" or "max".' },
        projectPath: { type: 'string', description: 'Optional project folder. Defaults to the project this chat runs in.' },
        parentSessionId: { type: 'string', description: 'Optional session id of the chat to make this a thread of. Defaults to this chat. Threads are one level deep: a thread of a thread goes to its parent.' },
        topLevel: { type: 'boolean', description: 'Start an ordinary top-level chat instead of a thread.' },
      },
      required: ['message', 'model'],
    },
  },
  {
    name: 'resume_chat',
    description: 'Send a message to an existing CloudCLI chat that is no longer running, which resumes it with the message as its next turn, '
      + 'in auto permission mode and on the model it last ran with. Use it when SendMessage cannot reach a chat because its session has ended. '
      + 'The chat does not know who sent the message, so say so in it. Refused while the chat is running. '
      + 'Returns as soon as the turn has started, without waiting for its answer.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session id of the chat to resume.' },
        message: { type: 'string', description: 'The message to send.' },
      },
      required: ['sessionId', 'message'],
    },
  },
  {
    name: 'compact_chat',
    description: 'Compact the conversation of this chat, as the user would with /compact, to free up context during long work. '
      + 'It runs as the next turn, once your current turn has ended, so end your turn right after calling this. '
      + 'Pass continueWith to have a turn after the compaction that resumes the work; without it the chat waits for the user. '
      + 'Refused while the user has a message queued for this chat.',
    inputSchema: {
      type: 'object',
      properties: {
        instructions: { type: 'string', description: 'Optional instructions for the summary, as /compact takes them, e.g. "keep the list of failing tests".' },
        continueWith: {
          type: 'string',
          description: 'Optional message sent after the compaction. The compacted chat keeps only a summary, so say what to carry on with and where the state lives (plan file, branch).',
        },
      },
    },
  },
  {
    name: 'get_chat_threads',
    description: 'Show how this chat relates to other CloudCLI chats: its own session id and name, the chat it is a thread of (if any), '
      + 'and the threads of the top-level chat (for a thread: its sibling threads and itself), each with whether it is running. '
      + 'Message a running chat with SendMessage and one that is not running with resume_chat.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_worktree_locks',
    description: 'List the worktree locks this chat holds: per locked worktree its unit key, suffix and checkout paths. '
      + 'The unit key and suffix are what release_worktree_locks takes.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'release_worktree_locks',
    description: 'Release worktree locks this chat holds, so other chats can work in those checkouts. '
      + 'Pass unit and suffix to release one worktree, or all: true when you are done with every worktree. '
      + 'Only releases locks this chat holds; a lock another chat holds is left alone.',
    inputSchema: {
      type: 'object',
      properties: {
        unit: { type: 'string', description: 'Unit key as list_worktree_locks reports it, e.g. "group:<name>" or "repo:<path>".' },
        suffix: { type: 'string', description: 'Worktree suffix, the <x> of <repo>-<x>. "" is the main checkout.' },
        all: { type: 'boolean', description: 'Release every lock this chat holds.' },
      },
    },
  },
  {
    name: 'task_create',
    description: 'Add a task to the task list of the chat this agent runs in: the same list the TaskCreate/TaskUpdate tools keep and the CloudCLI sidebar shows beside the chat. '
      + 'Use it when those tools are not available to you (a background subagent has none), so the parent chat and the user can follow your progress. '
      + 'One task per call; it starts as pending. Returns the task id for task_update.',
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: 'A brief, specific title in imperative form, e.g. "Fix the login redirect".' },
        description: { type: 'string', description: 'What needs to be done, in enough detail to check it off.' },
        activeForm: { type: 'string', description: 'Optional present-continuous label shown while the task is in progress, e.g. "Fixing the login redirect".' },
      },
      required: ['subject', 'description'],
    },
  },
  {
    name: 'task_update',
    description: 'Change a task in the task list of the chat this agent runs in (see task_create): set it to in_progress when you start it and to completed once it is done and verified, or reword it.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'The task id, as task_create or task_list reports it.' },
        status: { type: 'string', enum: ['pending', 'in_progress', 'completed'], description: 'The new status.' },
        subject: { type: 'string', description: 'New title.' },
        description: { type: 'string', description: 'New description.' },
        activeForm: { type: 'string', description: 'New present-continuous label.' },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'task_list',
    description: 'List the tasks of the chat this agent runs in, with their id and status (see task_create).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_mcp_servers',
    description: 'List the MCP servers of this chat with their connection state (connected, failed, pending, needs-auth, disabled), error and tool count. '
      + 'Use it when an MCP tool fails with a closed or lost connection, to see whether its server dropped.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'reconnect_mcp_server',
    description: 'Reconnect one MCP server of this chat, e.g. after the program behind it restarted (a Unity Editor reload, a Blender restart) and its tools stopped answering. '
      + 'Waits for the attempt and returns the state of the server afterwards. If the program is still starting, wait a little and call it again.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The server name as list_mcp_servers reports it, i.e. the <server> of mcp__<server>__<tool>.' },
      },
      required: ['name'],
    },
  },
];

// The SDK's own MCP connect timeout is 30 s; a reconnect may take that and more.
const RECONNECT_TIMEOUT_MS = 90000;
const DEFAULT_TIMEOUT_MS = 15000;

type McpServerStatus = { name: string; status: string; error?: string; transport?: string; target?: string; toolCount: number };

function describeMcpServer(server: McpServerStatus): string {
  const where = [server.transport, server.target].filter(Boolean).join(' ');
  return `- ${server.name}: ${server.status}, ${server.toolCount} tool(s)${where ? ` (${where})` : ''}${server.error ? ` - ${server.error}` : ''}`;
}

type RelatedChat = { sessionId: string; name: string; running: boolean; archived: boolean };

function describeRelatedChat(chat: RelatedChat): string {
  const state = [chat.running ? 'running' : 'not running', chat.archived ? 'archived' : ''].filter(Boolean).join(', ');
  return `${chat.sessionId}${chat.name ? ` "${chat.name}"` : ''} (${state})`;
}

function formatChatThreads(result: { chat: RelatedChat; parent: RelatedChat | null; threads: RelatedChat[] }): string {
  const lines = [`This chat: ${describeRelatedChat(result.chat)}`];
  lines.push(result.parent ? `Thread of: ${describeRelatedChat(result.parent)}` : 'This is a top-level chat, not a thread of another chat.');
  const heading = result.parent ? 'Threads of that chat' : 'Threads of this chat';
  if (!result.threads.length) {
    lines.push(`${heading}: none.`);
  } else {
    const threadLines = result.threads.map((thread) => `- ${describeRelatedChat(thread)}${thread.sessionId === result.chat.sessionId ? ' (this chat)' : ''}`);
    lines.push(`${heading} (${result.threads.length}):`, ...threadLines);
  }
  return lines.join('\n');
}

type WorktreeClaim = { unit: string; unitName?: string; suffix: string; repos: { path: string }[] };
type ReleasedLock = { unit: string; suffix: string; checkout: string };

function describeWorktree(unit: string, suffix: string, paths: string[]): string {
  return `${unit} ${suffix ? `worktree "${suffix}"` : 'main checkout'}: ${paths.join(', ')}`;
}

function formatClaims(claims: WorktreeClaim[]): string {
  if (!claims.length) return 'This chat holds no worktree locks.';
  const lines = claims.map((claim) => `- ${describeWorktree(claim.unit, claim.suffix, claim.repos.map((repo) => repo.path))}`);
  return `This chat holds ${claims.length} worktree lock(s):\n${lines.join('\n')}`;
}

/** The script reports one released lock per repo; this folds them back into one line per worktree. */
function formatReleased(released: ReleasedLock[]): string {
  if (!released.length) return 'This chat held no matching worktree lock, so nothing was released.';
  const worktrees = new Map<string, { unit: string; suffix: string; paths: string[] }>();
  for (const lock of released) {
    const id = `${lock.unit}\u0000${lock.suffix}`;
    if (!worktrees.has(id)) worktrees.set(id, { unit: lock.unit, suffix: lock.suffix, paths: [] });
    worktrees.get(id)!.paths.push(lock.checkout);
  }
  const lines = [...worktrees.values()].map((worktree) => `- ${describeWorktree(worktree.unit, worktree.suffix, worktree.paths)}`);
  return `Released ${worktrees.size} worktree(s):\n${lines.join('\n')}`;
}

type ChatTask = { id: string; subject: string; status: string; activeForm: string | null; blockedBy: string[] };

function describeTask(task: ChatTask): string {
  const blocked = task.blockedBy.length ? ` (blocked by ${task.blockedBy.map((id) => `#${id}`).join(', ')})` : '';
  return `#${task.id} [${task.status}] ${task.subject}${blocked}`;
}

async function callChatToolsApi(toolName: string, input: Record<string, unknown>, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<unknown> {
  if (!apiToken) {
    throw new Error('CLOUDCLI_CHAT_TOOLS_MCP_TOKEN is not configured.');
  }
  if (!sessionId) {
    throw new Error('This chat was not started from CloudCLI, so there is no chat to act on (CLOUDCLI_SESSION_ID is not set).');
  }

  const response = await fetch(`${apiUrl}/tools/${encodeURIComponent(toolName)}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...input, sessionId }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await response.json() as { success?: boolean; data?: unknown; error?: { message?: string } | string };
  if (!response.ok || data.success === false) {
    const message = typeof data.error === 'string' ? data.error : data.error?.message;
    throw new Error(message || `CloudCLI request failed (${response.status})`);
  }
  return data.data;
}

async function callTool(name: string, args: Record<string, unknown>) {
  try {
    switch (name) {
      case 'set_chat_name': {
        const result = await callChatToolsApi(name, { name: args.name }) as { summary?: string };
        return { content: [{ type: 'text', text: `Chat renamed to "${result?.summary ?? args.name}".` }] };
      }
      case 'get_comments': {
        const result = await callChatToolsApi(name, {}) as { text: string };
        return { content: [{ type: 'text', text: result.text || 'The plan of this chat has no open comments.' }] };
      }
      case 'reply_to_comment': {
        await callChatToolsApi(name, { threadId: args.threadId, body: args.body });
        return { content: [{ type: 'text', text: `Replied in thread ${args.threadId}.` }] };
      }
      case 'start_chat': {
        const input = { message: args.message, model: args.model, effort: args.effort, projectPath: args.projectPath, parentSessionId: args.parentSessionId, topLevel: args.topLevel };
        const result = await callChatToolsApi(name, input) as { sessionId: string; projectPath: string; parentSessionId: string | null };
        const placement = result.parentSessionId ? `as a thread of ${result.parentSessionId}` : 'as a top-level chat';
        return { content: [{ type: 'text', text: `Started chat ${result.sessionId} in ${result.projectPath} ${placement}.` }] };
      }
      case 'resume_chat': {
        const result = await callChatToolsApi(name, { targetSessionId: args.sessionId, message: args.message }) as { sessionId: string };
        return { content: [{ type: 'text', text: `Resumed chat ${result.sessionId} with the message.` }] };
      }
      case 'compact_chat': {
        const result = await callChatToolsApi(name, { instructions: args.instructions, continueWith: args.continueWith }) as { queued: string; continueWith: boolean };
        const after = result.continueWith ? ', followed by your continueWith message' : '';
        return { content: [{ type: 'text', text: `Queued "${result.queued}"${after}. It runs once this turn ends, so end your turn now.` }] };
      }
      case 'get_chat_threads': {
        const result = await callChatToolsApi(name, {}) as { chat: RelatedChat; parent: RelatedChat | null; threads: RelatedChat[] };
        return { content: [{ type: 'text', text: formatChatThreads(result) }] };
      }
      case 'list_worktree_locks': {
        const result = await callChatToolsApi(name, {}) as { claims: WorktreeClaim[] };
        return { content: [{ type: 'text', text: formatClaims(result.claims) }] };
      }
      case 'release_worktree_locks': {
        const result = await callChatToolsApi(name, { unit: args.unit, suffix: args.suffix, all: args.all }) as { released: ReleasedLock[] };
        return { content: [{ type: 'text', text: formatReleased(result.released) }] };
      }
      case 'task_create': {
        const result = await callChatToolsApi(name, { subject: args.subject, description: args.description, activeForm: args.activeForm }) as { task: ChatTask };
        return { content: [{ type: 'text', text: `Task #${result.task.id} created: ${result.task.subject}` }] };
      }
      case 'task_update': {
        const input = { taskId: args.taskId, status: args.status, subject: args.subject, description: args.description, activeForm: args.activeForm };
        const result = await callChatToolsApi(name, input) as { task: ChatTask };
        return { content: [{ type: 'text', text: `Updated: ${describeTask(result.task)}` }] };
      }
      case 'task_list': {
        const result = await callChatToolsApi(name, {}) as { tasks: ChatTask[] };
        return { content: [{ type: 'text', text: result.tasks.length ? result.tasks.map(describeTask).join('\n') : 'This chat has no tasks.' }] };
      }
      case 'list_mcp_servers': {
        const result = await callChatToolsApi(name, {}) as { servers: McpServerStatus[] };
        const lines = result.servers.map(describeMcpServer);
        return { content: [{ type: 'text', text: lines.length ? `MCP servers of this chat:\n${lines.join('\n')}` : 'This chat has no MCP servers.' }] };
      }
      case 'reconnect_mcp_server': {
        const result = await callChatToolsApi(name, { name: args.name }, RECONNECT_TIMEOUT_MS) as { server: McpServerStatus | null };
        if (!result.server) return { content: [{ type: 'text', text: `Reconnected "${args.name}", but it no longer shows in the server list.` }] };
        const isError = result.server.status !== 'connected';
        return { isError, content: [{ type: 'text', text: `Reconnect of "${args.name}" done. Now:\n${describeMcpServer(result.server)}` }] };
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] };
  }
}

async function handleMessage(message: JsonRpcRequest) {
  switch (message.method) {
    case 'initialize':
      return { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'cloudcli-chat', version: '1.0.0' } };
    case 'tools/list':
      return { tools };
    case 'tools/call': {
      const params = message.params || {};
      const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
      return callTool(String(params.name || ''), args);
    }
    case 'ping':
      return {};
    default:
      if (message.method.startsWith('notifications/')) return undefined;
      throw new Error(`Unsupported method: ${message.method}`);
  }
}

// MCP stdio transport: newline-delimited JSON-RPC, one message per line.
function writeMessage(message: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let newlineIndex: number;
  while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
    const rawMessage = buffer.slice(0, newlineIndex).trim();
    buffer = buffer.slice(newlineIndex + 1);
    if (!rawMessage) continue;

    void (async () => {
      let request: JsonRpcRequest;
      try {
        request = JSON.parse(rawMessage) as JsonRpcRequest;
      } catch (error) {
        writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: String(error) } });
        return;
      }
      try {
        const result = await handleMessage(request);
        if (request.id !== undefined) writeMessage({ jsonrpc: '2.0', id: request.id, result });
      } catch (error) {
        if (request.id !== undefined) {
          writeMessage({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } });
        }
      }
    })();
  }
});
