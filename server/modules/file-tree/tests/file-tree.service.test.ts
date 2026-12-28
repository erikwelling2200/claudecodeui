import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createFileTreeService } from '@/modules/file-tree/file-tree.service.js';
import type {
  FileTreeDirectoryEntry,
  FileTreeFileSystem,
  FileTreeServiceDependencies,
  FileTreeServices,
  FileTreeStats,
} from '@/shared/types.js';
import { AppError, resolveReadOnlyRootPath, validateWorkspacePath } from '@/shared/utils.js';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));

function createDirectoryEntry(name: string, directory: boolean): FileTreeDirectoryEntry {
  return {
    name,
    isDirectory: () => directory,
  };
}

/**
 * Adapts a path-keyed listing to the streaming directory contract so tests keep
 * describing directories as plain arrays.
 */
function createDirectoryReader(
  listDirectory: (directoryPath: string) => FileTreeDirectoryEntry[],
): FileTreeFileSystem['openDirectory'] {
  return async function* openDirectory(directoryPath) {
    yield* listDirectory(directoryPath);
  };
}

function createStats(directory: boolean, mode: number): FileTreeStats {
  return {
    size: directory ? 0 : 24,
    mtime: new Date('2026-01-02T03:04:05.000Z'),
    mode,
    isDirectory: () => directory,
    isSymbolicLink: () => false,
  };
}

function createFakeFileSystem(
  overrides: Partial<FileTreeFileSystem> = {},
): FileTreeFileSystem {
  const unexpectedOperation = async (): Promise<never> => {
    throw new Error('Unexpected File Tree filesystem operation');
  };

  return {
    access: unexpectedOperation,
    stat: unexpectedOperation,
    lstat: unexpectedOperation,
    openDirectory: () => ({
      [Symbol.asyncIterator]: () => ({ next: unexpectedOperation }),
    }),
    realpath: unexpectedOperation,
    readTextFile: unexpectedOperation,
    writeTextFile: unexpectedOperation,
    makeDirectory: unexpectedOperation,
    rename: unexpectedOperation,
    removeDirectory: unexpectedOperation,
    unlink: unexpectedOperation,
    copyFile: unexpectedOperation,
    createReadStream: () => Readable.from([]),
    ...overrides,
  };
}

const unusedContentSearch: FileTreeServiceDependencies['contentSearch'] = {
  search: async () => {
    throw new Error('Unexpected content search');
  },
};

const unusedFileIndex: FileTreeServiceDependencies['fileIndex'] = {
  warm: () => undefined,
  search: async () => {
    throw new Error('Unexpected file search');
  },
};

function createDependencies(
  fileSystem: FileTreeFileSystem,
  projectRoot: string,
): FileTreeServiceDependencies {
  return {
    fileSystem,
    projects: {
      getProjectFolderPathsById: async () => [projectRoot],
    },
    workspace: {
      rootPath: projectRoot,
      validatePath: async (candidatePath) => ({ valid: true, resolvedPath: candidatePath }),
      resolveReadOnlyRootPath: async () => null,
    },
    resolveMimeType: () => 'text/plain',
    fileSystemConcurrency: 4,
    fileIndex: unusedFileIndex,
    contentSearch: unusedContentSearch,
    logger: { error: () => undefined },
    revealInFileManager: () => undefined,
  };
}

test('listProjectFiles applies gitignore alongside hard directory exclusions', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const documentationDirectory = path.join(projectRoot, 'docs');
  const buildDocumentationDirectory = path.join(documentationDirectory, 'build');
  const gitDirectory = path.join(projectRoot, '.git');
  const nodeModulesDirectory = path.join(projectRoot, 'node_modules');
  const sourceDirectory = path.join(projectRoot, 'src');
  const readDirectories: string[] = [];
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    readTextFile: async (filePath) => {
      assert.equal(filePath, path.join(projectRoot, '.gitignore'));
      return '*.log';
    },
    openDirectory: createDirectoryReader((directoryPath) => {
      readDirectories.push(directoryPath);
      if (directoryPath === projectRoot) {
        return [
          createDirectoryEntry('.git', true),
          createDirectoryEntry('node_modules', true),
          createDirectoryEntry('README.md', false),
          createDirectoryEntry('docs', true),
          createDirectoryEntry('src', true),
        ];
      }
      if (directoryPath === documentationDirectory) {
        return [createDirectoryEntry('build', true)];
      }
      if (directoryPath === buildDocumentationDirectory) {
        return [createDirectoryEntry('foo.md', false)];
      }
      if (directoryPath === sourceDirectory) {
        return [createDirectoryEntry('index.ts', false)];
      }
      return [];
    }),
    lstat: async (candidatePath) => createStats(
      candidatePath === documentationDirectory
        || candidatePath === buildDocumentationDirectory
        || candidatePath === sourceDirectory
        || candidatePath === gitDirectory
        || candidatePath === nodeModulesDirectory,
      0o754,
    ),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  const tree = await service.listProjectFiles('project-1', { respectGitignore: true, depth: 10 });

  assert.deepEqual(tree.map((entry) => entry.name), ['docs', 'src', 'README.md']);
  const documentationEntry = tree[0];
  assert.deepEqual(documentationEntry?.children?.map((entry) => entry.name), ['build']);
  assert.deepEqual(documentationEntry?.children?.[0]?.children?.map((entry) => entry.name), ['foo.md']);
  const sourceEntry = tree[1];
  assert.ok(sourceEntry);
  assert.equal(sourceEntry.type, 'directory');
  assert.equal(sourceEntry.permissions, '754');
  assert.equal(sourceEntry.permissionsRwx, 'rwxr-xr--');
  assert.deepEqual(sourceEntry.children?.map((entry) => entry.name), ['index.ts']);
  assert.equal(readDirectories.includes(gitDirectory), false);
  assert.equal(readDirectories.includes(nodeModulesDirectory), false);
});

test('listProjectFiles excludes gitignored entries only when requested', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const cacheDirectory = path.join(projectRoot, 'cache');
  const sourceDirectory = path.join(projectRoot, 'src');
  const readDirectories: string[] = [];
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    readTextFile: async (filePath) => {
      assert.equal(filePath, path.join(projectRoot, '.gitignore'));
      return ['*.log', '!keep.log', 'cache/', 'src/generated.ts'].join('\n');
    },
    openDirectory: createDirectoryReader((directoryPath) => {
      readDirectories.push(directoryPath);
      if (directoryPath === projectRoot) {
        return [
          createDirectoryEntry('.gitignore', false),
          createDirectoryEntry('cache', true),
          createDirectoryEntry('ignored.log', false),
          createDirectoryEntry('keep.log', false),
          createDirectoryEntry('src', true),
        ];
      }
      if (directoryPath === cacheDirectory) {
        return [createDirectoryEntry('cached.txt', false)];
      }
      if (directoryPath === sourceDirectory) {
        return [
          createDirectoryEntry('generated.ts', false),
          createDirectoryEntry('index.ts', false),
        ];
      }
      return [];
    }),
    lstat: async (candidatePath) => createStats(
      candidatePath === cacheDirectory || candidatePath === sourceDirectory,
      0o644,
    ),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  const tree = await service.listProjectFiles('project-1', { respectGitignore: true, depth: 10 });

  assert.deepEqual(tree.map((entry) => entry.name), ['src', '.gitignore', 'keep.log']);
  assert.deepEqual(tree[0]?.children?.map((entry) => entry.name), ['index.ts']);
  assert.equal(readDirectories.includes(cacheDirectory), false);
});

test('listProjectFiles falls back to conventional directory names when no gitignore exists', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const documentationDirectory = path.join(projectRoot, 'docs');
  const buildDocumentationDirectory = path.join(documentationDirectory, 'build');
  const nodeModulesDirectory = path.join(projectRoot, 'node_modules');
  const readDirectories: string[] = [];
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    readTextFile: async () => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
    openDirectory: createDirectoryReader((directoryPath) => {
      readDirectories.push(directoryPath);
      if (directoryPath === projectRoot) {
        return [
          createDirectoryEntry('debug.log', false),
          createDirectoryEntry('docs', true),
          createDirectoryEntry('node_modules', true),
        ];
      }
      if (directoryPath === documentationDirectory) {
        return [
          createDirectoryEntry('build', true),
          createDirectoryEntry('guide.md', false),
        ];
      }
      if (directoryPath === buildDocumentationDirectory) {
        return [createDirectoryEntry('generated.md', false)];
      }
      return [];
    }),
    lstat: async (candidatePath) => createStats(candidatePath === documentationDirectory, 0o644),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  const tree = await service.listProjectFiles('project-1', { respectGitignore: true, depth: 10 });

  assert.deepEqual(tree.map((entry) => entry.name), ['docs', 'debug.log']);
  assert.deepEqual(tree[0]?.children?.map((entry) => entry.name), ['guide.md']);
  assert.equal(readDirectories.includes(nodeModulesDirectory), false);
  assert.equal(readDirectories.includes(buildDocumentationDirectory), false);
});

test('listProjectFiles lists a directory of any size in full', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    openDirectory: createDirectoryReader((directoryPath) => directoryPath === projectRoot
      ? Array.from({ length: 25_000 }, (_, index) => createDirectoryEntry(`file-${index}.txt`, false))
      : []),
    lstat: async () => createStats(false, 0o644),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  const tree = await service.listProjectFiles('project-1');

  assert.equal(tree.length, 25_000);
});

test('listProjectFiles reads only as many levels as requested', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const levelOne = path.join(projectRoot, 'one');
  const levelTwo = path.join(levelOne, 'two');
  const readDirectories: string[] = [];
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    openDirectory: createDirectoryReader((directoryPath) => {
      readDirectories.push(directoryPath);
      if (directoryPath === projectRoot) return [createDirectoryEntry('one', true)];
      if (directoryPath === levelOne) return [createDirectoryEntry('two', true)];
      if (directoryPath === levelTwo) return [createDirectoryEntry('three.txt', false)];
      return [];
    }),
    lstat: async (candidatePath) => createStats(candidatePath !== path.join(levelTwo, 'three.txt'), 0o755),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  const tree = await service.listProjectFiles('project-1', { respectGitignore: false, depth: 2 });

  assert.deepEqual(tree[0].children?.map((node) => node.name), ['two']);
  // Below the requested depth a directory is listed without contents, not as empty.
  assert.equal(tree[0].children?.[0].children, undefined);
  assert.deepEqual(readDirectories, [projectRoot, levelOne]);
});

test('readTextFile rejects traversal before invoking the filesystem adapter', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const readPaths: string[] = [];
  const fileSystem = createFakeFileSystem({
    readTextFile: async (filePath) => {
      readPaths.push(filePath);
      return 'should not be read';
    },
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  await assert.rejects(
    service.readTextFile('project-1', '../secret.txt'),
    (error: unknown) => error instanceof AppError
      && error.code === 'PATH_OUTSIDE_PROJECT'
      && error.statusCode === 403,
  );
  assert.deepEqual(readPaths, []);
});

test('readTextFile reports a directory as a client error, not a 500', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const fileSystem = createFakeFileSystem({
    stat: async () => createStats(true, 0o755),
    readTextFile: async () => {
      const error = new Error('EISDIR: illegal operation on a directory, read');
      (error as NodeJS.ErrnoException).code = 'EISDIR';
      throw error;
    },
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  await assert.rejects(
    service.readTextFile('project-1', 'decisions'),
    (error: unknown) => error instanceof AppError
      && error.code === 'EISDIR'
      && error.statusCode === 400
      && error.message === 'Path is a directory, not a file',
  );
});

test('createEntry performs filesystem mutation only through the injected adapter', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const targetPath = path.join(projectRoot, 'notes.txt');
  const writtenFiles: Array<{ filePath: string; content: string }> = [];
  const fileSystem = createFakeFileSystem({
    access: async (candidatePath) => {
      if (candidatePath === targetPath) {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
    },
    writeTextFile: async (filePath, content) => {
      writtenFiles.push({ filePath, content });
    },
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  const result = await service.createEntry({
    projectId: 'project-1',
    parentPath: projectRoot,
    type: 'file',
    name: 'notes.txt',
  });

  assert.equal(result.path, targetPath);
  assert.deepEqual(writtenFiles, [{ filePath: targetPath, content: '' }]);
});

/**
 * Builds the service against the real filesystem and the real workspace policy,
 * which is the only way to exercise the read-only roots: the whole guarantee
 * rests on `realpath` resolving symlinks before the comparison.
 */
function createRealFileSystemService(
  projectRoot: string,
  workspaceRoot = projectRoot,
  additionalFolders: string[] = [],
  sessionFolders?: FileTreeServiceDependencies['sessionFolders'],
  revealInFileManager: FileTreeServiceDependencies['revealInFileManager'] = () => undefined,
): FileTreeServices {
  return createFileTreeService({
    ...createRealFileSystemDependencies(projectRoot, workspaceRoot, additionalFolders, revealInFileManager),
    ...(sessionFolders ? { sessionFolders } : {}),
  });
}

function createRealFileSystemDependencies(
  projectRoot: string,
  workspaceRoot = projectRoot,
  additionalFolders: string[] = [],
  revealInFileManager: FileTreeServiceDependencies['revealInFileManager'] = () => undefined,
): FileTreeServiceDependencies {
  return {
    fileSystem: {
      access: (candidatePath) => fsPromises.access(candidatePath),
      stat: (candidatePath) => fsPromises.stat(candidatePath),
      lstat: (candidatePath) => fsPromises.lstat(candidatePath),
      openDirectory: async function* (directoryPath) {
        yield* await fsPromises.opendir(directoryPath);
      },
      realpath: (candidatePath) => fsPromises.realpath(candidatePath),
      readTextFile: (filePath) => fsPromises.readFile(filePath, 'utf8'),
      writeTextFile: (filePath, content) => fsPromises.writeFile(filePath, content, 'utf8'),
      async makeDirectory(directoryPath, recursive) {
        await fsPromises.mkdir(directoryPath, { recursive });
      },
      rename: (oldPath, newPath) => fsPromises.rename(oldPath, newPath),
      async removeDirectory(directoryPath) {
        await fsPromises.rm(directoryPath, { recursive: true, force: true });
      },
      unlink: (filePath) => fsPromises.unlink(filePath),
      copyFile: (source, destination) => fsPromises.copyFile(source, destination),
      createReadStream: (filePath) => createReadStream(filePath),
    },
    projects: { getProjectFolderPathsById: async () => [projectRoot, ...additionalFolders] },
    workspace: {
      rootPath: workspaceRoot,
      validatePath: (candidatePath) => validateWorkspacePath(candidatePath),
      resolveReadOnlyRootPath: (candidatePath) => resolveReadOnlyRootPath(candidatePath),
    },
    resolveMimeType: () => 'text/plain',
    fileSystemConcurrency: 4,
    fileIndex: unusedFileIndex,
    contentSearch: unusedContentSearch,
    logger: { error: () => undefined },
    revealInFileManager,
  };
}

test('a skill file outside the project is saved when the skill-file policy allows it', async () => {
  const projectRoot = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-project-'));
  const skillsRoot = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-skills-'));

  try {
    const skillPath = path.join(skillsRoot, 'mine', 'SKILL.md');
    const otherPath = path.join(skillsRoot, 'other.md');
    await fsPromises.mkdir(path.dirname(skillPath));
    await fsPromises.writeFile(skillPath, 'old', 'utf8');
    await fsPromises.writeFile(otherPath, 'untouched', 'utf8');

    const service = createFileTreeService({
      ...createRealFileSystemDependencies(projectRoot),
      editableFiles: { resolveEditablePath: async (targetPath) => (targetPath === skillPath ? skillPath : null) },
    });

    await service.saveTextFile('project-1', skillPath, 'new');
    assert.equal(await fsPromises.readFile(skillPath, 'utf8'), 'new');
    assert.equal((await service.readTextFile('project-1', skillPath)).content, 'new');

    await assert.rejects(
      service.saveTextFile('project-1', otherPath, 'overwritten'),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    assert.equal(await fsPromises.readFile(otherPath, 'utf8'), 'untouched');
  } finally {
    await fsPromises.rm(projectRoot, { recursive: true, force: true });
    await fsPromises.rm(skillsRoot, { recursive: true, force: true });
  }
});

test('a read carries the mtime that statFile reports, and statFile sees a later write', async () => {
  const projectRoot = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-project-'));

  try {
    const filePath = path.join(projectRoot, 'a.txt');
    await fsPromises.writeFile(filePath, 'one', 'utf8');
    await fsPromises.utimes(filePath, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    const service = createFileTreeService(createRealFileSystemDependencies(projectRoot));

    const read = await service.readTextFile('project-1', 'a.txt');
    assert.equal(read.modifiedAt, Date.parse('2026-01-01T00:00:00Z'));
    assert.deepEqual(await service.statFile('project-1', 'a.txt'), { path: filePath, modifiedAt: read.modifiedAt, size: 3 });

    await fsPromises.writeFile(filePath, 'three', 'utf8');
    const changed = await service.statFile('project-1', 'a.txt');
    assert.notEqual(changed.modifiedAt, read.modifiedAt);
    assert.equal(changed.size, 5);

    await assert.rejects(service.statFile('project-1', 'missing.txt'), (error: unknown) => (error as AppError).statusCode === 404);
  } finally {
    await fsPromises.rm(projectRoot, { recursive: true, force: true });
  }
});

test('the temp directory can be browsed and read, but never written to', async () => {
  const temporaryDirectory = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-tmp-'));
  const projectRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-project-'));

  try {
    // The shape a task notification quotes: an agent's output file written to
    // the system temp directory, outside every project.
    await fsPromises.mkdir(path.join(temporaryDirectory, 'tasks'));
    const outputPath = path.join(temporaryDirectory, 'tasks', 'agent.output');
    await fsPromises.writeFile(outputPath, 'what the agent found', 'utf8');

    const service = createRealFileSystemService(projectRoot);

    const browsed = await service.browseWorkspace(temporaryDirectory);
    assert.deepEqual(browsed.suggestions.map((entry) => entry.name), ['tasks']);

    const opened = await service.readTextFile('project-1', outputPath);
    assert.equal(opened.content, 'what the agent found');

    const streamed = await service.openFile('project-1', outputPath);
    streamed.stream.destroy();

    // Read-only means read-only: nothing may be created or changed there.
    await assert.rejects(
      service.saveTextFile('project-1', outputPath, 'overwritten'),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    await assert.rejects(
      service.createWorkspaceFolder(path.join(temporaryDirectory, 'new-folder')),
      (error: unknown) => (error as AppError).code === 'INVALID_WORKSPACE_PATH',
    );
    await assert.rejects(
      service.createEntry({
        projectId: 'project-1',
        parentPath: path.join(temporaryDirectory, 'tasks'),
        type: 'file',
        name: 'planted.txt',
      }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    await assert.rejects(
      service.renameEntry({ projectId: 'project-1', oldPath: outputPath, newName: 'renamed.output' }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    const uploadedTemporaryPath = path.join(projectRoot, 'upload.tmp');
    await fsPromises.writeFile(uploadedTemporaryPath, 'upload', 'utf8');
    await assert.rejects(
      service.storeUploadedFiles({
        projectId: 'project-1',
        targetPath: path.join(temporaryDirectory, 'tasks'),
        relativePaths: [],
        requestedFileCount: 1,
        files: [{ originalName: 'upload.txt', temporaryPath: uploadedTemporaryPath, size: 6, mimeType: 'text/plain' }],
      }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    await assert.rejects(
      service.deleteEntry({ projectId: 'project-1', targetPath: outputPath }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    assert.deepEqual(await fsPromises.readdir(path.join(temporaryDirectory, 'tasks')), ['agent.output']);
    assert.equal(await fsPromises.readFile(outputPath, 'utf8'), 'what the agent found');
  } finally {
    await fsPromises.rm(temporaryDirectory, { recursive: true, force: true });
    await fsPromises.rm(projectRoot, { recursive: true, force: true });
  }
});

test('reading through a symlink out of the temp directory is still refused', async () => {
  const temporaryDirectory = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-tmp-'));
  const projectRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-project-'));
  // The link target has to sit under no read-only root. Beside this file is
  // deterministic; a directory under `$HOME` lands under `/tmp` whenever a
  // test run isolates its home there, and the Claude projects directory is a
  // read-only root too.
  const outsideDirectory = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-outside-'));

  try {
    assert.equal(await resolveReadOnlyRootPath(outsideDirectory), null);
    await fsPromises.writeFile(path.join(outsideDirectory, 'secret.txt'), 'secret', 'utf8');
    // A junction is a directory link Windows creates without privileges; the
    // type is ignored elsewhere, where this is a plain symlink.
    await fsPromises.symlink(outsideDirectory, path.join(temporaryDirectory, 'escape'), 'junction');

    const service = createRealFileSystemService(projectRoot);
    await assert.rejects(
      service.readTextFile('project-1', path.join(temporaryDirectory, 'escape', 'secret.txt')),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
  } finally {
    await fsPromises.rm(temporaryDirectory, { recursive: true, force: true });
    await fsPromises.rm(projectRoot, { recursive: true, force: true });
    await fsPromises.rm(outsideDirectory, { recursive: true, force: true });
  }
});

test('a file in another folder of the workspace can be read, but never written to', async () => {
  // Both sit beside this file, outside every read-only root, for the reason
  // given in the symlink test above.
  const workspaceRoot = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-workspace-'));
  const projectRoot = path.join(workspaceRoot, 'project');
  const siblingDirectory = path.join(workspaceRoot, '.runs', 'run-1');
  const outsideDirectory = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-outside-'));

  try {
    await fsPromises.mkdir(projectRoot);
    await fsPromises.mkdir(siblingDirectory, { recursive: true });
    const reportPath = path.join(siblingDirectory, 'report.md');
    await fsPromises.writeFile(reportPath, 'what the run found', 'utf8');
    await fsPromises.writeFile(path.join(outsideDirectory, 'secret.txt'), 'secret', 'utf8');
    // A junction, so Windows needs no privileges for it (see above).
    await fsPromises.symlink(outsideDirectory, path.join(workspaceRoot, 'escape'), 'junction');

    const service = createRealFileSystemService(projectRoot, workspaceRoot);

    const opened = await service.readTextFile('project-1', reportPath);
    assert.equal(opened.content, 'what the run found');
    const streamed = await service.openFile('project-1', reportPath);
    streamed.stream.destroy();

    await assert.rejects(
      service.saveTextFile('project-1', reportPath, 'overwritten'),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    await assert.rejects(
      service.deleteEntry({ projectId: 'project-1', targetPath: reportPath }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    assert.equal(await fsPromises.readFile(reportPath, 'utf8'), 'what the run found');

    // A link inside the workspace does not open what lies outside it.
    await assert.rejects(
      service.readTextFile('project-1', path.join(workspaceRoot, 'escape', 'secret.txt')),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
  } finally {
    await fsPromises.rm(workspaceRoot, { recursive: true, force: true });
    await fsPromises.rm(outsideDirectory, { recursive: true, force: true });
  }
});

type MultiFolderLayout = {
  primary: string;
  shared: string;
  otherShared: string;
  nested: string;
  missing: string;
  outside: string;
  service: FileTreeServices;
};

/**
 * A project of five folders on the real filesystem: the primary (which
 * gitignores `Packages/`), a folder nested in it under `Packages`, two folders
 * that are both named `Shared`, and one that does not exist. The workspace
 * root is the primary alone, so reaching the other folders relies on them
 * being project folders.
 */
async function withMultiFolderProject(runTest: (layout: MultiFolderLayout) => Promise<void>): Promise<void> {
  const base = await fsPromises.realpath(await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-folders-')));
  const primary = path.join(base, 'primary');
  const nested = path.join(primary, 'Packages', 'Nested');
  const shared = path.join(base, 'libs', 'Shared');
  const otherShared = path.join(base, 'apps', 'Shared');
  const missing = path.join(base, 'missing');
  await fsPromises.mkdir(path.join(primary, 'src'), { recursive: true });
  await fsPromises.mkdir(nested, { recursive: true });
  await fsPromises.mkdir(shared, { recursive: true });
  await fsPromises.mkdir(otherShared, { recursive: true });
  await fsPromises.writeFile(path.join(primary, '.gitignore'), 'Packages/\n');
  await fsPromises.writeFile(path.join(primary, 'src', 'index.ts'), '');
  await fsPromises.writeFile(path.join(primary, 'Packages', 'loose.txt'), '');
  await fsPromises.writeFile(path.join(nested, 'nested.txt'), '');
  await fsPromises.writeFile(path.join(shared, 'shared.txt'), 'shared');
  await fsPromises.writeFile(path.join(otherShared, 'other.txt'), 'other');

  try {
    await runTest({
      primary,
      shared,
      otherShared,
      nested,
      missing,
      outside: path.join(base, 'outside.txt'),
      service: createRealFileSystemService(primary, primary, [shared, nested, otherShared, missing]),
    });
  } finally {
    await fsPromises.rm(base, { recursive: true, force: true });
  }
}

function assertFileTreeError(code: string, statusCode = 403) {
  return (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, code);
    assert.equal(error.statusCode, statusCode);
    return true;
  };
}

test('listProjectFiles shows each folder of a multi-folder project as a top-level node', async () => {
  await withMultiFolderProject(async ({ primary, shared, otherShared, nested, missing, service }) => {
    const tree = await service.listProjectFiles('project-1', { respectGitignore: false, depth: 10 });

    assert.deepEqual(
      tree.map((node) => ({ name: node.name, path: node.path, isProjectRoot: node.isProjectRoot })),
      [
        { name: 'primary', path: primary, isProjectRoot: true },
        { name: 'libs/Shared', path: shared, isProjectRoot: true },
        { name: 'Nested', path: nested, isProjectRoot: true },
        { name: 'apps/Shared', path: otherShared, isProjectRoot: true },
        { name: 'missing', path: missing, isProjectRoot: true },
      ],
    );
    assert.ok(tree.every((node) => node.type === 'directory'));

    // Without gitignore filtering `Packages` is listed, but the nested project
    // folder inside it appears only as its own top-level node.
    const packages = tree[0].children?.find((node) => node.name === 'Packages');
    assert.deepEqual(packages?.children?.map((node) => node.name), ['loose.txt']);
    assert.deepEqual(tree[2].children?.map((node) => node.name), ['nested.txt']);
    assert.deepEqual(tree[1].children?.map((node) => node.name), ['shared.txt']);

    assert.equal(tree[4].isUnavailable, true);
    assert.deepEqual(tree[4].children, []);
    assert.equal(tree[0].isUnavailable, undefined);
  });
});

test('listProjectFiles applies each folder its own gitignore', async () => {
  await withMultiFolderProject(async ({ service }) => {
    const tree = await service.listProjectFiles('project-1', { respectGitignore: true, depth: 10 });

    assert.deepEqual(tree[0].children?.map((node) => node.name), ['src', '.gitignore']);
    assert.deepEqual(tree[1].children?.map((node) => node.name), ['shared.txt']);
  });
});

test('listDirectoryChildren lists each requested directory with its own folder rules', async () => {
  await withMultiFolderProject(async ({ primary, shared, nested, service }) => {
    const packages = path.join(primary, 'Packages');
    const listings = await service.listDirectoryChildren('project-1', [path.join(primary, 'src'), packages, shared, nested], {
      respectGitignore: false,
      depth: 1,
    });

    assert.deepEqual(listings[path.join(primary, 'src')].map((node) => node.name), ['index.ts']);
    // The nested project folder stays out of the folder it sits in.
    assert.deepEqual(listings[packages].map((node) => node.name), ['loose.txt']);
    assert.deepEqual(listings[shared].map((node) => node.name), ['shared.txt']);
    assert.deepEqual(listings[nested].map((node) => node.name), ['nested.txt']);
  });
});

test('listDirectoryChildren refuses a directory outside the project folders', async () => {
  await withMultiFolderProject(async ({ outside, service }) => {
    await assert.rejects(
      service.listDirectoryChildren('project-1', [path.dirname(outside)], { respectGitignore: false, depth: 1 }),
      assertFileTreeError('PATH_OUTSIDE_PROJECT'),
    );
  });
});

test('writes reach every project folder, and relative paths stay in the primary', async () => {
  await withMultiFolderProject(async ({ primary, shared, otherShared, outside, service }) => {
    const saved = await service.saveTextFile('project-1', path.join(shared, 'saved.txt'), 'saved');
    assert.equal(saved.path, path.join(shared, 'saved.txt'));
    assert.equal(await fsPromises.readFile(path.join(shared, 'saved.txt'), 'utf8'), 'saved');

    const relative = await service.saveTextFile('project-1', 'relative.txt', 'relative');
    assert.equal(relative.path, path.join(primary, 'relative.txt'));

    const created = await service.createEntry({ projectId: 'project-1', parentPath: otherShared, type: 'file', name: 'made.txt' });
    assert.equal(created.path, path.join(otherShared, 'made.txt'));

    const read = await service.readTextFile('project-1', path.join(otherShared, 'other.txt'));
    assert.equal(read.content, 'other');

    await assert.rejects(service.saveTextFile('project-1', outside, 'nope'), assertFileTreeError('PATH_OUTSIDE_PROJECT'));
    await assert.rejects(service.saveTextFile('project-1', '../outside.txt', 'nope'), assertFileTreeError('PATH_OUTSIDE_PROJECT'));
  });
});

test('a project folder itself can be neither renamed nor deleted', async () => {
  await withMultiFolderProject(async ({ primary, shared, nested, service }) => {
    for (const folder of [primary, shared, nested]) {
      await assert.rejects(
        service.renameEntry({ projectId: 'project-1', oldPath: folder, newName: 'renamed' }),
        assertFileTreeError('PROJECT_ROOT_RENAME_FORBIDDEN'),
      );
      await assert.rejects(
        service.deleteEntry({ projectId: 'project-1', targetPath: folder }),
        assertFileTreeError('PROJECT_ROOT_DELETE_FORBIDDEN'),
      );
    }
    await fsPromises.access(nested);

    const renamed = await service.renameEntry({
      projectId: 'project-1',
      oldPath: path.join(shared, 'shared.txt'),
      newName: 'renamed.txt',
    });
    assert.equal(renamed.newPath, path.join(shared, 'renamed.txt'));
  });
});

test('files can be uploaded onto an extra project folder', async () => {
  await withMultiFolderProject(async ({ shared, service }) => {
    const temporaryPath = path.join(os.tmpdir(), `file-tree-upload-${process.pid}-${Date.now()}`);
    await fsPromises.writeFile(temporaryPath, 'uploaded');

    const result = await service.storeUploadedFiles({
      projectId: 'project-1',
      targetPath: shared,
      relativePaths: [],
      requestedFileCount: 1,
      files: [{ originalName: 'upload.txt', temporaryPath, size: 8, mimeType: 'text/plain' }],
    });

    assert.equal(result.uploadedCount, 1);
    assert.equal(result.targetPath, shared);
    assert.equal(await fsPromises.readFile(path.join(shared, 'upload.txt'), 'utf8'), 'uploaded');
  });
});

test('a relative path is found in whichever project folder has it', async () => {
  await withMultiFolderProject(async ({ primary, shared, service }) => {
    // Quoted by an agent relative to the folder it worked in, not the primary.
    const read = await service.readTextFile('project-1', 'shared.txt');
    assert.equal(read.path, path.join(shared, 'shared.txt'));
    assert.equal(read.content, 'shared');

    // Saving over it lands on the file that was read, not on a copy in the primary.
    const saved = await service.saveTextFile('project-1', 'shared.txt', 'changed');
    assert.equal(saved.path, path.join(shared, 'shared.txt'));
    assert.equal(await fsPromises.readFile(path.join(shared, 'shared.txt'), 'utf8'), 'changed');

    // A primary file still wins over a same-named one elsewhere, and a file nowhere is still not found.
    assert.equal((await service.readTextFile('project-1', 'src/index.ts')).path, path.join(primary, 'src', 'index.ts'));
    await assert.rejects(service.readTextFile('project-1', 'nowhere.txt'), assertFileTreeError('ENOENT', 404));
  });
});

/**
 * A chat parked in the `alt` worktree of the primary folder: the folders it
 * reads through are `primary-alt` (a linked worktree on branch `feature`), while
 * `shared` stays on main. The chat `chat-gone` names a worktree that does not exist.
 */
async function withWorktreeProject(
  runTest: (layout: { primary: string; primaryAlt: string; shared: string; service: FileTreeServices }) => Promise<void>,
): Promise<void> {
  const base = await fsPromises.realpath(await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-worktrees-')));
  const primary = path.join(base, 'primary');
  const primaryAlt = path.join(base, 'primary-alt');
  const shared = path.join(base, 'shared');
  const gitDirectory = path.join(primary, '.git', 'worktrees', 'primary-alt');
  await fsPromises.mkdir(gitDirectory, { recursive: true });
  await fsPromises.mkdir(primaryAlt, { recursive: true });
  await fsPromises.mkdir(shared, { recursive: true });
  await fsPromises.writeFile(path.join(primary, 'main.txt'), 'main');
  await fsPromises.writeFile(path.join(primaryAlt, 'alt.txt'), 'alt');
  await fsPromises.writeFile(path.join(primaryAlt, '.git'), `gitdir: ${gitDirectory}\n`);
  await fsPromises.writeFile(path.join(gitDirectory, 'HEAD'), 'ref: refs/heads/feature\n');
  await fsPromises.writeFile(path.join(shared, 'shared.txt'), 'shared');

  const sessionFolders: FileTreeServiceDependencies['sessionFolders'] = {
    mapFolders: (folders, sessionId) => folders.map((folder) => {
      if (folder !== primary) return { path: folder, mainPath: folder, suffix: '', unitKey: null };
      const suffix = sessionId === 'chat-gone' ? 'gone' : 'alt';
      return { path: path.join(base, `primary-${suffix}`), mainPath: folder, suffix, unitKey: `repo:${primary}` };
    }),
  };
  try {
    await runTest({ primary, primaryAlt, shared, service: createRealFileSystemService(primary, primary, [shared], sessionFolders) });
  } finally {
    await fsPromises.rm(base, { recursive: true, force: true });
  }
}

test('with a chat parked in a worktree, the tree lists that worktree under the main folder name', async () => {
  await withWorktreeProject(async ({ primary, primaryAlt, shared, service }) => {
    const tree = await service.listProjectFiles('project-1', { respectGitignore: false, depth: 2, sessionId: 'chat-alt' });

    assert.deepEqual(
      tree.map((node) => ({ name: node.name, path: node.path, worktree: node.worktree })),
      [
        { name: 'primary', path: primaryAlt, worktree: { suffix: 'alt', branch: 'feature', mainPath: primary } },
        { name: 'shared', path: shared, worktree: undefined },
      ],
    );
    assert.deepEqual(tree[0].children?.map((node) => node.name), ['alt.txt']);

    // Without a chat, the same project reads the main checkouts as before.
    const plain = await service.listProjectFiles('project-1', { respectGitignore: false, depth: 2 });
    assert.equal(plain[0].path, primary);
    assert.equal(plain[0].worktree, undefined);
  });
});

test('with a chat parked in a worktree, reads and writes go to that worktree', async () => {
  await withWorktreeProject(async ({ primary, primaryAlt, service }) => {
    assert.equal((await service.readTextFile('project-1', 'alt.txt', 'chat-alt')).path, path.join(primaryAlt, 'alt.txt'));
    const saved = await service.saveTextFile('project-1', 'new.txt', 'new', 'chat-alt');
    assert.equal(saved.path, path.join(primaryAlt, 'new.txt'));
    // The worktree folder is a project folder for this chat, and the main checkout is not.
    assert.equal((await service.readTextFile('project-1', path.join(primaryAlt, 'alt.txt'), 'chat-alt')).content, 'alt');
    await assert.rejects(
      service.saveTextFile('project-1', path.join(primary, 'main.txt'), 'x', 'chat-alt'),
      assertFileTreeError('PATH_OUTSIDE_PROJECT'),
    );
    // Without the chat, the worktree is outside the project.
    await assert.rejects(
      service.saveTextFile('project-1', path.join(primaryAlt, 'alt.txt'), 'x'),
      assertFileTreeError('PATH_OUTSIDE_PROJECT'),
    );
  });
});

test('a worktree that does not exist falls back to the main checkout, marked missing', async () => {
  await withWorktreeProject(async ({ primary, service }) => {
    const tree = await service.listProjectFiles('project-1', { respectGitignore: false, depth: 1, sessionId: 'chat-gone' });
    assert.equal(tree[0].path, primary);
    assert.deepEqual(tree[0].worktree, { suffix: 'gone', branch: null, mainPath: primary, missing: true });
    assert.deepEqual(tree[0].children?.map((node) => node.name), ['main.txt']);
  });
});

test('a relative reference resolves to the full path in whichever project folder has it', async () => {
  const projectRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-resolve-'));
  const secondFolder = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-resolve-second-'));
  try {
    await fsPromises.mkdir(path.join(secondFolder, 'src'));
    await fsPromises.writeFile(path.join(secondFolder, 'src', 'only-here.ts'), '');
    const service = createRealFileSystemService(projectRoot, path.dirname(projectRoot), [secondFolder]);

    const found = await service.resolveFilePath('project-1', 'src/only-here.ts');
    assert.deepEqual(found, { path: path.join(secondFolder, 'src', 'only-here.ts'), exists: true });

    const missing = await service.resolveFilePath('project-1', 'src/nowhere.ts');
    assert.deepEqual(missing, { path: path.join(projectRoot, 'src', 'nowhere.ts'), exists: false });
  } finally {
    await fsPromises.rm(projectRoot, { recursive: true, force: true });
    await fsPromises.rm(secondFolder, { recursive: true, force: true });
  }
});

test('revealing a file hands its full path to the file manager, and a missing one is a 404', async () => {
  const projectRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-reveal-'));
  try {
    await fsPromises.writeFile(path.join(projectRoot, 'notes.md'), '');
    const revealed: string[] = [];
    const service = createRealFileSystemService(projectRoot, projectRoot, [], undefined, (target) => revealed.push(target));

    assert.deepEqual(await service.revealFile('project-1', 'notes.md'), { path: path.join(projectRoot, 'notes.md') });
    assert.deepEqual(revealed, [path.join(projectRoot, 'notes.md')]);

    await assert.rejects(service.revealFile('project-1', 'gone.md'), (error: AppError) => error.statusCode === 404);
    assert.equal(revealed.length, 1);
  } finally {
    await fsPromises.rm(projectRoot, { recursive: true, force: true });
  }
});
