import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { createFileTreeService } from '@/modules/file-tree/file-tree.service.js';
import type { FileSearchResult, FileTreeServiceDependencies } from '@/shared/types.js';

const projectRoot = path.resolve('session-files-project');
const outside = path.resolve('downloads', 'Supermarket redesign', 'supermarket-design.md');
const projectFile: FileSearchResult = {
  name: 'notes.md',
  path: path.join(projectRoot, 'notes.md'),
  relativePath: 'notes.md',
  type: 'file',
  rootPath: projectRoot,
  rootIndex: 0,
  matchRanges: [[0, 8]],
};

const createService = (listFilePaths: (sessionId: string) => Promise<string[]>, indexResults: FileSearchResult[] = []) => {
  const listed: string[] = [];
  const errors: string[] = [];
  const dependencies = {
    fileSystem: {},
    projects: { getProjectFolderPathsById: async () => [projectRoot] },
    workspace: {
      rootPath: projectRoot,
      validatePath: async (candidatePath: string) => ({ valid: true, resolvedPath: candidatePath }),
      resolveReadOnlyRootPath: async () => null,
    },
    resolveMimeType: () => 'text/plain',
    fileSystemConcurrency: 4,
    fileIndex: { warm: () => undefined, search: async () => ({ results: indexResults, truncated: false }) },
    contentSearch: { search: async () => ({ truncated: false }) },
    logger: { error: (message: string) => errors.push(message) },
    revealInFileManager: () => undefined,
    sessionToolFiles: {
      listFilePaths: async (sessionId: string) => {
        listed.push(sessionId);
        return listFilePaths(sessionId);
      },
    },
  } as unknown as FileTreeServiceDependencies;
  return { service: createFileTreeService(dependencies), listed, errors };
};

const search = (service: ReturnType<typeof createService>['service'], query: string, includeSessionFiles = true) =>
  service.searchProjectFiles('project-1', query, { limit: 100, type: 'file', sessionId: 'chat-1', includeSessionFiles });

test('a file outside the project that the chat used follows the project results', async () => {
  const { service } = createService(async () => [outside, path.resolve('elsewhere', 'other.md')], [projectFile]);

  const { results } = await search(service, 'supermarket-design.md');

  assert.deepEqual(results.map((result) => result.path), [projectFile.path, outside]);
  assert.equal(results[1].name, 'supermarket-design.md');
  assert.equal(results[1].rootIndex, -1);
});

test('a partial path matches on whole path segments only', async () => {
  const { service } = createService(async () => [outside]);

  assert.equal((await search(service, 'Supermarket redesign/supermarket-design.md')).results.length, 1);
  assert.equal((await search(service, 'design.md')).results.length, 0);
});

test('a file the project search already returned is not listed twice', async () => {
  const { service } = createService(async () => [projectFile.path], [projectFile]);

  assert.deepEqual((await search(service, 'notes.md')).results, [projectFile]);
});

test('without the flag the chat history is not read', async () => {
  const { service, listed } = createService(async () => [outside]);

  assert.deepEqual((await search(service, 'supermarket-design.md', false)).results, []);
  assert.deepEqual(listed, []);
});

test('a chat whose history cannot be read still gets the project results', async () => {
  const { service, errors } = createService(async () => {
    throw new Error('Session "chat-1" was not found.');
  }, [projectFile]);

  assert.deepEqual((await search(service, 'notes.md')).results, [projectFile]);
  assert.equal(errors.length, 1);
});
