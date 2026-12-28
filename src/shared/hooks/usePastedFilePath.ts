import { useEffect, useState } from 'react';

import { api } from '@/shared/api';
import { getFolderName } from '@/shared/utils';

export type PastedFile = {
  path: string;
  name: string;
};

const isAbsolutePath = (value: string): boolean => /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(value);

/**
 * The absolute path a pasted search query names, or null when it names none. Accepts the quoted form
 * Windows' "Copy as path" produces and `file://` links.
 */
export function parsePastedPath(query: string): string | null {
  let value = query.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
  if (/^file:\/\//i.test(value)) {
    value = decodeURI(value.replace(/^file:\/\/(localhost)?/i, '')).replace(/^\/([A-Za-z]:)/, '$1');
  }
  return isAbsolutePath(value) ? value : null;
}

/**
 * The file a pasted absolute path names, once the server confirms it can read it. Searches only cover
 * the project's folders, so this is how a file elsewhere on the machine still shows up as a result.
 */
export function usePastedFilePath(projectId: string | undefined, sessionId: string | null, query: string, enabled: boolean): PastedFile | null {
  // Keyed by the path it answers, so a stale answer is never shown for the next query.
  const [answer, setAnswer] = useState<{ pastedPath: string; file: PastedFile } | null>(null);
  const pastedPath = enabled && projectId ? parsePastedPath(query) : null;

  useEffect(() => {
    if (!pastedPath || !projectId) return;

    const controller = new AbortController();
    api.statFile(projectId, pastedPath, sessionId)
      .then(async (response) => {
        if (!response.ok) return;
        const body = (await response.json()) as { path: string };
        if (!controller.signal.aborted) setAnswer({ pastedPath, file: { path: body.path, name: getFolderName(body.path) } });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) console.error('Error checking pasted file path:', error);
      });

    return () => controller.abort();
  }, [projectId, sessionId, pastedPath]);

  return answer && answer.pastedPath === pastedPath ? answer.file : null;
}
