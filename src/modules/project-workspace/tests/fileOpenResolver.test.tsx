import assert from 'node:assert/strict';

import { renderHook, waitFor } from '@testing-library/react';
import { test, vi } from 'vitest';

import type { ChatMessage, Project } from '@/shared/types';

/**
 * Regression guard: an absolute path must open the file it names.
 *
 * `findBestMatch` falls back to matching by filename, which is what makes bare
 * references like `foo.ts` work. Applied to an absolute path it silently
 * rewrote the reference: asking for `/home/user/.config/CLAUDE.md` opened the
 * project's own `CLAUDE.md` — a different file, with no error, indistinguishable
 * from the right one.
 */

const searchFiles = vi.fn();

vi.mock('@/shared/api', () => ({
  api: { searchFiles: (...args: unknown[]) => searchFiles(...args) },
}));

const { collectToolFilePaths, useFileOpenResolver } = await import('@/modules/project-workspace/hooks/useFileOpenResolver');

const ROOT = '/home/odoo/workspace/personal';
const project: Project = { projectId: 'p1', displayName: 'personal', fullPath: ROOT };

const projectFiles = [
  { name: 'CLAUDE.md', path: `${ROOT}/CLAUDE.md` },
  { name: 'foo.ts', path: `${ROOT}/src/foo.ts` },
];

// Answers like the server's index: by name, or by path when the query holds a slash.
const answerSearch = async (_projectId: string, query: string) => ({
  ok: true,
  json: async () => ({
    results: projectFiles.filter((file) => (query.includes('/') ? file.path : file.name).includes(query)),
  }),
});

const setup = () => {
  searchFiles.mockReset();
  searchFiles.mockImplementation(answerSearch);
  const onFileOpen = vi.fn();
  const { result } = renderHook(() => useFileOpenResolver(project, onFileOpen));
  return { resolve: result.current, onFileOpen };
};

test('an absolute path outside the project is passed through untouched', async () => {
  const { resolve, onFileOpen } = setup();
  resolve('/home/odoo/.claude/CLAUDE.md');
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.equal(onFileOpen.mock.calls[0][0], '/home/odoo/.claude/CLAUDE.md');
  // It does not even need a search, so no request goes out.
  assert.equal(searchFiles.mock.calls.length, 0);
});

test('an absolute path inside the project resolves to itself, as before', async () => {
  const { resolve, onFileOpen } = setup();
  resolve(`${ROOT}/src/foo.ts`);
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.equal(onFileOpen.mock.calls[0][0], `${ROOT}/src/foo.ts`);
});

test('partial references still match against the tree', async () => {
  const { resolve, onFileOpen } = setup();
  resolve('foo.ts');
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.equal(onFileOpen.mock.calls[0][0], `${ROOT}/src/foo.ts`);

  const second = setup();
  second.resolve('src/foo.ts');
  await waitFor(() => assert.equal(second.onFileOpen.mock.calls.length, 1));
  assert.equal(second.onFileOpen.mock.calls[0][0], `${ROOT}/src/foo.ts`);
});

test('the search runs in the worktrees of the chat the reference came from', async () => {
  searchFiles.mockReset();
  searchFiles.mockImplementation(answerSearch);
  const onFileOpen = vi.fn();
  const { result } = renderHook(() => useFileOpenResolver(project, onFileOpen, 'chat-1'));
  result.current('src/foo.ts');
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.equal(searchFiles.mock.calls[0][2].sessionId, 'chat-1');
});

test('diffInfo and line survive the absolute-path shortcut', async () => {
  const { resolve, onFileOpen } = setup();
  const diffInfo = { old_string: 'a', new_string: 'b' };
  resolve('/home/odoo/.claude/CLAUDE.md', diffInfo, 150);
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.deepEqual(onFileOpen.mock.calls[0].slice(1), [diffInfo, 150]);
});

const OUTSIDE = 'C:/Users/me/Downloads/Supermarket redesign/supermarket-design.md';
const transcript = [
  { type: 'assistant', timestamp: 1, isToolUse: true, toolName: 'Read', toolInput: { file_path: 'C:\\Users\\me\\Downloads\\old\\supermarket-design.md' } },
  { type: 'assistant', timestamp: 2, isToolUse: true, toolName: 'Edit', toolInput: JSON.stringify({ file_path: OUTSIDE }) },
  { type: 'assistant', timestamp: 3, isToolUse: true, toolName: 'Bash', toolInput: { command: 'ls' } },
] as ChatMessage[];

const setupWithTranscript = (messages: ChatMessage[]) => {
  searchFiles.mockReset();
  searchFiles.mockImplementation(answerSearch);
  const onFileOpen = vi.fn();
  const loadTranscript = vi.fn(async () => messages);
  const { result } = renderHook(() => useFileOpenResolver(project, onFileOpen, 'chat-1', loadTranscript));
  return { resolve: result.current, onFileOpen, loadTranscript };
};

test('a bare name outside the project opens the newest file of that name the chat used', async () => {
  const { resolve, onFileOpen } = setupWithTranscript(transcript);
  resolve('supermarket-design.md');
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.equal(onFileOpen.mock.calls[0][0], OUTSIDE);
});

test('a project file wins over the transcript, which is then not loaded', async () => {
  const { resolve, onFileOpen, loadTranscript } = setupWithTranscript([
    { type: 'assistant', timestamp: 1, isToolUse: true, toolName: 'Read', toolInput: { file_path: '/elsewhere/foo.ts' } },
  ] as ChatMessage[]);
  resolve('foo.ts');
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.equal(onFileOpen.mock.calls[0][0], `${ROOT}/src/foo.ts`);
  assert.equal(loadTranscript.mock.calls.length, 0);
});

test('a name neither the project nor the transcript holds comes back as it was', async () => {
  const { resolve, onFileOpen } = setupWithTranscript(transcript);
  resolve('missing.md');
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.equal(onFileOpen.mock.calls[0][0], 'missing.md');
});

test('collectToolFilePaths keeps absolute paths only, newest first, once each', () => {
  const paths = collectToolFilePaths([
    ...transcript,
    { type: 'assistant', timestamp: 4, isToolUse: true, toolName: 'Read', toolInput: { file_path: 'relative/x.md' } },
    { type: 'assistant', timestamp: 5, isToolUse: true, toolName: 'Read', toolInput: { file_path: OUTSIDE } },
  ] as ChatMessage[]).map((file) => file.path);
  assert.deepEqual(paths, [OUTSIDE, 'C:/Users/me/Downloads/old/supermarket-design.md']);
});

test('a file only a subagent opened is found through the subagent tool calls', async () => {
  const { resolve, onFileOpen } = setupWithTranscript([
    {
      type: 'assistant',
      timestamp: 1,
      isToolUse: true,
      toolName: 'Agent',
      toolInput: { prompt: 'Build step 3' },
      subagentActivity: [
        { kind: 'text', content: 'Reading the plan.' },
        { kind: 'tool', toolName: 'Read', toolInput: { file_path: OUTSIDE } },
      ],
    },
  ] as ChatMessage[]);
  resolve('supermarket-design.md');
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.equal(onFileOpen.mock.calls[0][0], OUTSIDE);
});

test('surrounding whitespace never reaches the API as part of the path', async () => {
  const { resolve, onFileOpen } = setup();
  resolve('  /home/odoo/.claude/CLAUDE.md ');
  await waitFor(() => assert.equal(onFileOpen.mock.calls.length, 1));
  assert.equal(onFileOpen.mock.calls[0][0], '/home/odoo/.claude/CLAUDE.md');

  const second = setup();
  second.resolve('nope.ts ');
  await waitFor(() => assert.equal(second.onFileOpen.mock.calls.length, 1));
  assert.equal(second.onFileOpen.mock.calls[0][0], 'nope.ts');
});
