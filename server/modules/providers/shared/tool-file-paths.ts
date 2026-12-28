import path from 'node:path';

import type { NormalizedMessage } from '@/shared/types.js';

const TOOL_PATH_KEYS = ['file_path', 'notebook_path'] as const;

/** Some providers send a tool's input as JSON text rather than an object. */
function readToolInput(input: unknown): Record<string, unknown> | null {
  if (typeof input === 'string') {
    try {
      const parsed: unknown = JSON.parse(input);
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }
  return input && typeof input === 'object' ? input as Record<string, unknown> : null;
}

/**
 * The absolute file paths the transcript's tools and its subagents' tools read or wrote, newest use first, each once.
 * A subagent's steps count only as far as the history carries them (its newest steps).
 */
export function collectToolFilePaths(messages: NormalizedMessage[]): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const addPathsOf = (toolInput: unknown) => {
    const input = readToolInput(toolInput);
    if (!input) return;
    for (const key of TOOL_PATH_KEYS) {
      const value = input[key];
      if (typeof value !== 'string') continue;
      const filePath = value.trim();
      if (!path.isAbsolute(filePath) || seen.has(filePath)) continue;
      seen.add(filePath);
      paths.push(filePath);
    }
  };
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    // A delegating chat often never opens a file itself; only the subagents it starts do.
    const activity = message.subagentTools ?? [];
    for (let step = activity.length - 1; step >= 0; step -= 1) addPathsOf(activity[step].toolInput);
    addPathsOf(message.toolInput);
  }
  return paths;
}
