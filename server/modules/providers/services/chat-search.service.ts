import fsp from 'node:fs/promises';
import path from 'node:path';

import { projectsDb, sessionsDb } from '@/modules/database/index.js';
import { ClaudeSessionsProvider, readSteeredPromptRow } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { chatSearchMetrics } from '@/modules/providers/services/chat-search-metrics.js';
import type { ChatSearchTiming } from '@/modules/providers/services/chat-search-metrics.js';

/**
 * Chat search: finds chats whose title or typed prompts contain the query.
 *
 * It matches the way in-chat find (Ctrl+F, "Prompts" scope) does: the whole query as one case-insensitive substring,
 * against text lowercased once and kept. The prompts are the rows the transcript shows as the user's own messages,
 * read through the provider's own normalizer, so a subagent's hand-back or another chat's message never counts.
 *
 * Every transcript's prompts are indexed in memory and kept current with one `stat` per file: a transcript that
 * grew is read only from where the index stopped, so a search after the first touches almost nothing on disk.
 */

type AnyRecord = Record<string, any>;
type SessionRow = ReturnType<typeof sessionsDb.getAllSessions>[number];

export type ChatSearchScope = 'active' | 'archived' | 'all';

type SnippetHighlight = { start: number; end: number };

export type ChatSearchPromptMatch = {
  snippet: string;
  highlights: SnippetHighlight[];
  timestamp: string | null;
  messageUuid: string | null;
};

export type ChatSearchHit = {
  sessionId: string;
  provider: string;
  projectId: string | null;
  projectPath: string | null;
  projectDisplayName: string;
  sessionTitle: string;
  titleHighlight: SnippetHighlight | null;
  parentSessionId: string | null;
  createdAt: string | null;
  lastActivity: string | null;
  /** The chat itself was archived. */
  isArchived: boolean;
  /** The chat's project was archived; the chat is hidden with it. */
  isProjectArchived: boolean;
  promptMatchCount: number;
  /** The newest matching prompts, at most MAX_SNIPPETS_PER_CHAT. */
  matches: ChatSearchPromptMatch[];
};

export type ChatSearchResponse = {
  query: string;
  scope: ChatSearchScope;
  sessions: ChatSearchHit[];
  /** Every matching chat, including those cut off by the limit. */
  totalSessions: number;
  timing: ChatSearchTiming;
};

type IndexedPrompt = {
  text: string;
  lower: string;
  timestamp: string | null;
  uuid: string | null;
};

type FileIndex = {
  provider: 'claude' | 'codex';
  size: number;
  mtimeMs: number;
  /** Bytes consumed so far: up to and including the last complete line. */
  offset: number;
  /** The first bytes of the file, to tell a rewritten transcript from one that only grew. */
  head: string;
  /** Prompts keyed by the provider session id on their line; Codex files hold one session, keyed by ''. */
  promptsBySessionId: Map<string, IndexedPrompt[]>;
  /** The session id of the last line that carried one, for Claude lines that do not. */
  lastSessionId: string;
  /** Codex repeats a prompt as an event and as a response item; each is indexed once. */
  codexFingerprints: Set<string>;
  checkedAt: number;
};

type RefreshStats = {
  filesChecked: number;
  filesParsed: number;
  filesAppended: number;
  bytesRead: number;
};

export const MIN_CHAT_SEARCH_QUERY_LENGTH = 2;
const MAX_SNIPPETS_PER_CHAT = 2;
const SNIPPET_LENGTH = 150;
const HEAD_BYTES = 256;
/** A file stat'ed this recently is trusted as is, so the searches of one burst of typing share one pass over the disk. */
const FRESH_MS = 1500;
const REFRESH_CONCURRENCY = 8;
const INDEXED_PROVIDERS = new Set(['claude', 'codex']);
const CODEX_INTERNAL_PREFIXES = ['<environment_context>', '<cwd>', '<user_instructions>'];

const fileIndexes = new Map<string, FileIndex>();
const claudeNormalizer = new ClaudeSessionsProvider();

function claudePromptsFromLine(line: string): { sessionId: string | null; prompts: IndexedPrompt[] } | null {
  // Only user rows and steered (queued) prompts can hold a prompt; skipping the rest before JSON.parse is most of the speed.
  if (!line.includes('"type":"user"') && !line.includes('"queued_command"')) {
    return null;
  }

  let row: AnyRecord;
  try {
    row = JSON.parse(line) as AnyRecord;
  } catch {
    return null;
  }

  const sessionId = typeof row.sessionId === 'string' && row.sessionId ? row.sessionId : null;
  const userRow = row.type === 'attachment' ? readSteeredPromptRow(row) : row;
  if (!userRow || userRow.type !== 'user') {
    return { sessionId, prompts: [] };
  }

  const prompts: IndexedPrompt[] = [];
  for (const message of claudeNormalizer.normalizeMessage(userRow, null)) {
    if (message.role !== 'user' || message.kind !== 'text' || message.agentMessageFrom) {
      continue;
    }
    const text = typeof message.content === 'string' ? message.content.trim() : '';
    if (text) {
      prompts.push({
        text,
        lower: text.toLowerCase(),
        timestamp: typeof row.timestamp === 'string' ? row.timestamp : null,
        uuid: typeof row.uuid === 'string' ? row.uuid : null,
      });
    }
  }
  return { sessionId, prompts };
}

function extractCodexText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .map((item: AnyRecord) => ((item?.type === 'input_text' || item?.type === 'text') && typeof item.text === 'string' ? item.text : ''))
    .filter(Boolean)
    .join(' ');
}

function codexPromptFromLine(line: string): IndexedPrompt | null {
  if (!line.includes('"user_message"') && !line.includes('"role":"user"')) {
    return null;
  }

  let row: AnyRecord;
  try {
    row = JSON.parse(line) as AnyRecord;
  } catch {
    return null;
  }

  const payload = row.payload as AnyRecord | undefined;
  let text = '';
  if (row.type === 'event_msg' && payload?.type === 'user_message' && (!payload.kind || payload.kind === 'plain')) {
    text = typeof payload.message === 'string' ? payload.message : '';
  } else if (row.type === 'response_item' && payload?.type === 'message' && payload.role === 'user') {
    text = extractCodexText(payload.content);
  }

  text = text.trim();
  if (!text || CODEX_INTERNAL_PREFIXES.some((prefix) => text.startsWith(prefix))) {
    return null;
  }
  return { text, lower: text.toLowerCase(), timestamp: typeof row.timestamp === 'string' ? row.timestamp : null, uuid: null };
}

function addPrompts(index: FileIndex, sessionId: string, prompts: IndexedPrompt[]): void {
  if (prompts.length === 0) {
    return;
  }
  const list = index.promptsBySessionId.get(sessionId);
  if (list) {
    list.push(...prompts);
  } else {
    index.promptsBySessionId.set(sessionId, [...prompts]);
  }
}

function indexLines(index: FileIndex, text: string): void {
  for (const line of text.split('\n')) {
    if (!line) {
      continue;
    }

    if (index.provider === 'claude') {
      const parsed = claudePromptsFromLine(line);
      if (!parsed) {
        continue;
      }
      if (parsed.sessionId) {
        index.lastSessionId = parsed.sessionId;
      }
      addPrompts(index, parsed.sessionId ?? index.lastSessionId, parsed.prompts);
      continue;
    }

    const prompt = codexPromptFromLine(line);
    if (!prompt) {
      continue;
    }
    const fingerprint = prompt.lower;
    if (!index.codexFingerprints.has(fingerprint)) {
      index.codexFingerprints.add(fingerprint);
      addPrompts(index, '', [prompt]);
    }
  }
}

function createEmptyIndex(provider: 'claude' | 'codex'): FileIndex {
  return {
    provider,
    size: 0,
    mtimeMs: 0,
    offset: 0,
    head: '',
    promptsBySessionId: new Map(),
    lastSessionId: '',
    codexFingerprints: new Set(),
    checkedAt: 0,
  };
}

/** Reads `[start, size)` of the file, indexes its complete lines and returns how many bytes it read. */
async function readAndIndex(handle: fsp.FileHandle, index: FileIndex, start: number, size: number): Promise<number> {
  const length = size - start;
  if (length <= 0) {
    return 0;
  }
  const buffer = Buffer.allocUnsafe(length);
  const { bytesRead } = await handle.read(buffer, 0, length, start);
  // A line still being written has no newline yet; it is read on the next pass, whole.
  const lastNewline = bytesRead > 0 ? buffer.lastIndexOf(0x0a, bytesRead - 1) : -1;
  if (lastNewline < 0) {
    return bytesRead;
  }
  indexLines(index, buffer.toString('utf8', 0, lastNewline));
  index.offset = start + lastNewline + 1;
  return bytesRead;
}

async function readHead(handle: fsp.FileHandle, size: number): Promise<string> {
  const length = Math.min(HEAD_BYTES, size);
  const buffer = Buffer.alloc(length);
  await handle.read(buffer, 0, length, 0);
  return buffer.toString('latin1');
}

/** Brings one transcript's index up to date, or drops it when the file is gone. */
async function refreshFileIndex(filePath: string, provider: 'claude' | 'codex', now: number, stats: RefreshStats): Promise<FileIndex | null> {
  const existing = fileIndexes.get(filePath);
  if (existing && now - existing.checkedAt < FRESH_MS) {
    return existing;
  }

  stats.filesChecked += 1;
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    fileIndexes.delete(filePath);
    return null;
  }

  if (existing && stat.size === existing.size && stat.mtimeMs === existing.mtimeMs) {
    existing.checkedAt = now;
    return existing;
  }

  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(filePath, 'r');
    const head = await readHead(handle, stat.size);
    const canAppend = existing && existing.provider === provider && stat.size >= existing.offset && head.startsWith(existing.head);

    const index = canAppend ? existing : createEmptyIndex(provider);
    stats.bytesRead += await readAndIndex(handle, index, index.offset, stat.size);
    if (canAppend) {
      stats.filesAppended += 1;
    } else {
      stats.filesParsed += 1;
    }

    index.head = head;
    index.size = stat.size;
    index.mtimeMs = stat.mtimeMs;
    index.checkedAt = now;
    fileIndexes.set(filePath, index);
    return index;
  } catch {
    fileIndexes.delete(filePath);
    return null;
  } finally {
    await handle?.close();
  }
}

async function forEachWithConcurrency<T>(items: T[], concurrency: number, work: (item: T) => Promise<void>, signal?: AbortSignal): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length && !signal?.aborted) {
      const item = items[next];
      next += 1;
      await work(item);
    }
  });
  await Promise.all(workers);
}

type ProjectInfo = { projectId: string | null; displayName: string; isArchived: boolean };

function createProjectResolver(): (projectPath: string | null) => ProjectInfo {
  const cache = new Map<string, ProjectInfo>();
  return (projectPath) => {
    if (!projectPath) {
      return { projectId: null, displayName: 'Unknown Project', isArchived: false };
    }
    let info = cache.get(projectPath);
    if (!info) {
      const row = projectsDb.getProjectPath(projectPath);
      info = {
        projectId: row?.project_id ?? null,
        displayName: row?.custom_project_name?.trim() || path.basename(projectPath) || projectPath,
        isArchived: Boolean(row?.isArchived),
      };
      cache.set(projectPath, info);
    }
    return info;
  };
}

function buildSnippet(text: string, matchIndex: number, matchLength: number): { snippet: string; highlights: SnippetHighlight[] } {
  const half = Math.floor(SNIPPET_LENGTH / 2);
  const start = Math.max(0, matchIndex - half);
  const end = Math.min(text.length, matchIndex + matchLength + half);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < text.length ? '...' : '';
  const snippet = `${prefix}${text.slice(start, end).replace(/\s+/g, ' ')}${suffix}`;
  // Whitespace runs collapsed before the match shift it left; find it again in the snippet rather than compute it.
  const highlightStart = snippet.toLowerCase().indexOf(text.slice(matchIndex, matchIndex + matchLength).toLowerCase().replace(/\s+/g, ' '));
  return {
    snippet,
    highlights: highlightStart >= 0 ? [{ start: highlightStart, end: highlightStart + matchLength }] : [],
  };
}

type Candidate = {
  row: SessionRow;
  project: ProjectInfo;
  filePath: string | null;
};

function listCandidates(scope: ChatSearchScope): { candidates: Candidate[]; allFilePaths: Set<string> } {
  const resolveProject = createProjectResolver();
  const rows = [...sessionsDb.getAllSessions(), ...sessionsDb.getArchivedSessions()];
  const candidates: Candidate[] = [];
  const allFilePaths = new Set<string>();

  for (const row of rows) {
    const filePath = INDEXED_PROVIDERS.has(row.provider) && row.jsonl_path?.trim() ? path.resolve(row.jsonl_path.trim()) : null;
    if (filePath) {
      allFilePaths.add(filePath);
    }

    const project = resolveProject(row.project_path?.trim() || null);
    const hidden = row.isArchived === 1 || project.isArchived;
    if ((scope === 'active' && hidden) || (scope === 'archived' && !hidden)) {
      continue;
    }
    candidates.push({ row, project, filePath });
  }

  return { candidates, allFilePaths };
}

async function refreshIndexes(candidates: Candidate[], stats: RefreshStats, signal?: AbortSignal): Promise<void> {
  const files = new Map<string, 'claude' | 'codex'>();
  for (const candidate of candidates) {
    if (candidate.filePath) {
      files.set(candidate.filePath, candidate.row.provider as 'claude' | 'codex');
    }
  }
  const now = Date.now();
  await forEachWithConcurrency([...files], REFRESH_CONCURRENCY, async ([filePath, provider]) => {
    await refreshFileIndex(filePath, provider, now, stats);
  }, signal);
}

function promptsOf(candidate: Candidate): IndexedPrompt[] {
  const index = candidate.filePath ? fileIndexes.get(candidate.filePath) : undefined;
  if (!index) {
    return [];
  }
  if (index.provider === 'codex') {
    return index.promptsBySessionId.get('') ?? [];
  }
  return index.promptsBySessionId.get(candidate.row.provider_session_id || candidate.row.session_id) ?? [];
}

function matchCandidate(candidate: Candidate, needle: string, counters: { prompts: number }): ChatSearchHit | null {
  const { row, project } = candidate;
  const sessionTitle = row.custom_name?.trim() || row.session_id;
  const titleIndex = sessionTitle.toLowerCase().indexOf(needle);

  const prompts = promptsOf(candidate);
  counters.prompts += prompts.length;
  const matches: ChatSearchPromptMatch[] = [];
  let promptMatchCount = 0;
  for (let i = prompts.length - 1; i >= 0; i -= 1) {
    const matchIndex = prompts[i].lower.indexOf(needle);
    if (matchIndex < 0) {
      continue;
    }
    promptMatchCount += 1;
    if (matches.length < MAX_SNIPPETS_PER_CHAT) {
      matches.push({ ...buildSnippet(prompts[i].text, matchIndex, needle.length), timestamp: prompts[i].timestamp, messageUuid: prompts[i].uuid });
    }
  }

  if (titleIndex < 0 && promptMatchCount === 0) {
    return null;
  }

  return {
    sessionId: row.session_id,
    provider: row.provider,
    projectId: project.projectId,
    projectPath: row.project_path?.trim() || null,
    projectDisplayName: project.displayName,
    sessionTitle,
    titleHighlight: titleIndex >= 0 ? { start: titleIndex, end: titleIndex + needle.length } : null,
    parentSessionId: row.parent_session_id ?? null,
    createdAt: row.created_at ?? null,
    lastActivity: row.updated_at || row.created_at || null,
    isArchived: row.isArchived === 1,
    isProjectArchived: project.isArchived,
    promptMatchCount,
    matches,
  };
}

function elapsed(since: number): number {
  return Math.round((performance.now() - since) * 10) / 10;
}

export type ChatSearchInput = {
  query: string;
  scope: ChatSearchScope;
  limit: number;
  /** Which part of the UI asked, recorded with the timing. */
  source: string;
  signal?: AbortSignal;
};

export async function searchChats({ query, scope, limit, source, signal }: ChatSearchInput): Promise<ChatSearchResponse> {
  const started = performance.now();
  const needle = query.trim().toLowerCase();
  const stats: RefreshStats = { filesChecked: 0, filesParsed: 0, filesAppended: 0, bytesRead: 0 };

  const { candidates, allFilePaths } = listCandidates(scope);
  for (const cachedPath of fileIndexes.keys()) {
    if (!allFilePaths.has(cachedPath)) {
      fileIndexes.delete(cachedPath);
    }
  }

  await refreshIndexes(candidates, stats, signal);
  const refreshMs = elapsed(started);

  const matchStarted = performance.now();
  const counters = { prompts: 0 };
  const hits: ChatSearchHit[] = [];
  if (needle.length >= MIN_CHAT_SEARCH_QUERY_LENGTH) {
    for (const candidate of candidates) {
      const hit = matchCandidate(candidate, needle, counters);
      if (hit) {
        hits.push(hit);
      }
    }
  }
  hits.sort((left, right) => new Date(right.lastActivity ?? 0).getTime() - new Date(left.lastActivity ?? 0).getTime());
  const matchMs = elapsed(matchStarted);

  const timing: ChatSearchTiming = {
    totalMs: elapsed(started),
    refreshMs,
    matchMs,
    sessionsSearched: candidates.length,
    promptsSearched: counters.prompts,
    ...stats,
  };
  chatSearchMetrics.record({ ...timing, at: new Date().toISOString(), source, scope, queryLength: needle.length, resultCount: hits.length });
  if (stats.filesParsed > 20 || timing.totalMs > 500) {
    console.log(`[chat-search] ${source}/${scope}: ${hits.length} chats in ${timing.totalMs} ms (index ${refreshMs} ms, ${stats.filesParsed} files parsed, ${Math.round(stats.bytesRead / 1024)} KiB read; match ${matchMs} ms)`);
  }

  return { query: needle, scope, sessions: hits.slice(0, limit), totalSessions: hits.length, timing };
}

/** Builds the prompt index in the background, so the first search after a start does not pay for reading every transcript. */
export async function warmChatSearchIndex(): Promise<void> {
  const started = performance.now();
  const stats: RefreshStats = { filesChecked: 0, filesParsed: 0, filesAppended: 0, bytesRead: 0 };
  const { candidates } = listCandidates('all');
  await refreshIndexes(candidates, stats);
  const timing: ChatSearchTiming = {
    totalMs: elapsed(started),
    refreshMs: elapsed(started),
    matchMs: 0,
    sessionsSearched: candidates.length,
    promptsSearched: 0,
    ...stats,
  };
  chatSearchMetrics.record({ ...timing, at: new Date().toISOString(), source: 'warmup', scope: 'all', queryLength: 0, resultCount: 0 });
  console.log(`[chat-search] Index warmed: ${stats.filesParsed} transcripts, ${Math.round(stats.bytesRead / 1024 / 1024)} MiB in ${timing.totalMs} ms`);
}
