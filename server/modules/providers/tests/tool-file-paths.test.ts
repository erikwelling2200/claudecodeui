import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { collectToolFilePaths } from '@/modules/providers/shared/tool-file-paths.js';
import type { NormalizedMessage } from '@/shared/types.js';

const plan = path.resolve('downloads', 'plan.md');
const older = path.resolve('downloads', 'old', 'plan.md');
const notebook = path.resolve('notes', 'run.ipynb');

const call = (fields: Partial<NormalizedMessage>): NormalizedMessage => ({
  id: `m-${Math.random()}`,
  sessionId: 'chat-1',
  timestamp: '2026-12-21T00:00:00.000Z',
  provider: 'claude',
  kind: 'tool_use',
  ...fields,
} as NormalizedMessage);

test('paths come newest first, each once, from the chat and from its subagents', () => {
  const paths = collectToolFilePaths([
    call({ toolName: 'Read', toolInput: { file_path: older } }),
    call({
      toolName: 'Agent',
      toolInput: { prompt: 'Build step 3' },
      subagentTools: [
        { kind: 'text', content: 'Reading the plan.' },
        { kind: 'tool', toolName: 'NotebookEdit', toolInput: { notebook_path: notebook } },
        { kind: 'tool', toolName: 'Edit', toolInput: { file_path: plan } },
      ],
    }),
    call({ toolName: 'Write', toolInput: JSON.stringify({ file_path: plan }) }),
  ]);

  assert.deepEqual(paths, [plan, notebook, older]);
});

test('relative paths, other inputs and unreadable JSON add nothing', () => {
  const paths = collectToolFilePaths([
    call({ toolName: 'Read', toolInput: { file_path: 'relative/plan.md' } }),
    call({ toolName: 'Bash', toolInput: { command: 'cat plan.md' } }),
    call({ toolName: 'Edit', toolInput: '{not json' }),
    call({ kind: 'text', content: 'plan.md' }),
  ]);

  assert.deepEqual(paths, []);
});
