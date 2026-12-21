import { useCallback } from 'react';

import { api } from '@/shared/api';
import type { ChatMessage, FileSearchResult, Project } from '@/shared/types';

type FlatFile = {
  name: string;
  path: string;
};

// `diffInfo` is intentionally `any` so this resolver can wrap editor handlers
// that expect a concrete diff payload type as well as generic callers.
type OnFileOpen = (filePath: string, diffInfo?: any, line?: number | null) => void;

const normalize = (value: string): string => value.replace(/\\/g, '/');

// Backslashes are already normalized above, so a Windows path arrives as
// `C:/…`; counting it as absolute lets a Windows server resolve it as-is and a
// POSIX one answer an honest 404 instead of opening some other file.
const isAbsoluteRef = (value: string): boolean => /^(\/|[A-Za-z]:\/)/.test(value);

// References inside chat messages are often bare basenames (`foo.ts`) or partial
// paths (`utils/foo.ts`) rather than full paths, so match by path suffix and
// fall back to filename equality.
const findBestMatch = (files: FlatFile[], ref: string): string | null => {
  const target = normalize(ref).replace(/^\.\//, '').replace(/^\/+/, '');
  if (!target) {
    return null;
  }

  const suffixMatch = files.find((file) => {
    const filePath = normalize(file.path);
    return filePath === target || filePath.endsWith(`/${target}`);
  });
  if (suffixMatch) {
    return suffixMatch.path;
  }

  const base = target.split('/').pop() || target;
  return files.find((file) => file.name === base)?.path ?? null;
};

// Enough to hold every same-named candidate in all but pathological projects.
const SEARCH_LIMIT = 1000;

const TOOL_PATH_KEYS = ['file_path', 'notebook_path'] as const;

const readToolInput = (input: unknown): Record<string, unknown> | null => {
  if (typeof input === 'string') {
    try {
      const parsed: unknown = JSON.parse(input);
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }
  return input && typeof input === 'object' ? input as Record<string, unknown> : null;
};

/**
 * The absolute file paths the chat's tools read or wrote, its subagents' included, newest first, so a match prefers
 * the latest use. Exported for tests.
 */
export const collectToolFilePaths = (messages: ChatMessage[]): FlatFile[] => {
  const seen = new Set<string>();
  const files: FlatFile[] = [];
  const addPathsOf = (toolInput: unknown) => {
    const input = readToolInput(toolInput);
    if (!input) return;
    for (const key of TOOL_PATH_KEYS) {
      const value = input[key];
      if (typeof value !== 'string') continue;
      const filePath = normalize(value).trim();
      if (!isAbsoluteRef(filePath) || seen.has(filePath)) continue;
      seen.add(filePath);
      files.push({ name: filePath.split('/').pop() || filePath, path: filePath });
    }
  };
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    // A delegating chat often never opens a file itself; only the subagents it starts do.
    const activity = message.subagentActivity ?? [];
    for (let step = activity.length - 1; step >= 0; step -= 1) addPathsOf(activity[step].toolInput);
    addPathsOf(message.toolInput);
  }
  return files;
};

/**
 * Resolves a possibly bare/partial file reference to the project file it most
 * likely names, through the server's project file search. A reference nothing
 * matches comes back as it was, normalized.
 */
export function useFileReferenceResolver(
  selectedProject: Project | null | undefined,
  // The chat the reference came from: the search runs in the worktrees that chat works in.
  sessionId: string | null = null,
  // The chat's whole transcript; a reference no project file matches is looked up among the files its tools used.
  loadTranscript: (() => Promise<ChatMessage[]>) | null = null,
): (filePath: string) => Promise<string> {
  const projectId = selectedProject?.projectId;
  // The search matches the reference as a path when it holds a slash, otherwise by name,
  // so every file `findBestMatch` could pick is among the results.
  const searchFiles = useCallback(async (ref: string): Promise<FlatFile[]> => {
    if (!projectId) {
      return [];
    }
    try {
      const searchQuery = ref.replace(/^\.\//, '').replace(/^\/+/, '');
      const response = await api.searchFiles(projectId, searchQuery, { limit: SEARCH_LIMIT, type: 'file', sessionId });
      if (!response.ok) {
        return [];
      }
      const body = (await response.json()) as { results: FileSearchResult[] };
      return body.results.map((result) => ({ name: result.name, path: result.path }));
    } catch {
      return [];
    }
  }, [projectId, sessionId]);

  return useCallback(async (filePath: string) => {
    // Normalized once and used for every outcome: a reference picked up from
    // link text can carry surrounding whitespace, which the API would take as
    // part of the filename and answer with a 404.
    const ref = normalize(filePath).trim();
    // An absolute path already names one exact file: matching it against the
    // tree can only send it somewhere else — `/home/user/.config/NOTES.md`
    // used to fall through to the filename match and silently open the
    // project's own `NOTES.md`. A path that exists is unaffected; one that no
    // longer does now reports that instead of opening a same-named file.
    if (isAbsoluteRef(ref)) {
      return ref;
    }
    const projectMatch = findBestMatch(await searchFiles(ref), ref);
    if (projectMatch) {
      return projectMatch;
    }
    // A file outside the project, such as a plan in Downloads, is still one the chat itself opened by its full path.
    const transcript = loadTranscript ? await loadTranscript().catch(() => []) : [];
    return findBestMatch(collectToolFilePaths(transcript), ref) ?? ref;
  }, [searchFiles, loadTranscript]);
}

/**
 * Wraps an `onFileOpen` handler so a possibly bare/partial file reference is
 * resolved through `useFileReferenceResolver` before the file is opened in the
 * in-app editor.
 */
export function useFileOpenResolver(
  selectedProject: Project | null | undefined,
  onFileOpen: OnFileOpen,
  sessionId: string | null = null,
  loadTranscript: (() => Promise<ChatMessage[]>) | null = null,
): OnFileOpen {
  const resolveReference = useFileReferenceResolver(selectedProject, sessionId, loadTranscript);
  return useCallback(
    (filePath: string, diffInfo?: any, line?: number | null) => {
      void resolveReference(filePath).then((resolved) => onFileOpen(resolved, diffInfo, line));
    },
    [resolveReference, onFileOpen],
  );
}
