import { useMemo } from 'react';

import { api } from '@/shared/api';
import { usePastedFilePath } from '@/shared/hooks/usePastedFilePath';
import { useApiSource } from '@/modules/command-palette/hooks/useApiSource';
import type { FileSearchResult } from '@/shared/types';

export type FileResult = {
  path: string;
  name: string;
  // Named by a pasted path rather than found by the search, so the palette must not filter it out.
  pasted?: boolean;
};

const MAX_FILES = 500;

/** The project's files matching `search`, ranked by the server's file index, led by the file a pasted absolute path names. */
export function useFilesSource(projectId: string | undefined, search: string, enabled: boolean) {
  const files = useApiSource<FileResult, { results?: FileSearchResult[] }>({
    enabled: enabled && !!projectId,
    deps: [projectId, search],
    fetcher: (signal) => api.searchFiles(projectId!, search, { limit: MAX_FILES, type: 'file' }, { signal }),
    parse: (data) => (data.results ?? []).map((result) => ({ path: result.path, name: result.name })),
  });
  const pastedFile = usePastedFilePath(projectId, null, search, enabled);

  return useMemo(
    () => (pastedFile ? [{ ...pastedFile, pasted: true }, ...files.filter((file) => file.path !== pastedFile.path)] : files),
    [files, pastedFile],
  );
}
