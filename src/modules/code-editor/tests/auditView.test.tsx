import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { AuditDocument, CodeEditorFile, CommentAnchor, CommentThread } from '@/shared/types';

const createAudit = (): AuditDocument => ({
  version: 1,
  title: 'Audit of demo',
  sessionId: 'chat-1',
  repo: 'C:/repo',
  findings: [
    { id: 'L1', severity: 'low', title: 'Small thing' },
    { id: 'H1', severity: 'high', title: 'Big thing', locations: [{ file: 'src/a.cs', line: 12 }], steps: ['Do it'] },
  ],
});

let disk = '';
const saveFile = vi.fn(async (_project: string, _path: string, content: string) => {
  disk = content;
  return { ok: true, json: async () => ({ success: true }) };
});
const sendMessage = vi.fn(async (_sessionId: string, _content: string) => ({ ok: true, status: 202, json: async () => ({}) }));

let threads: CommentThread[] = [];
const respond = (data: unknown) => ({ json: async () => ({ data }) });

vi.mock('@/shared/context/WebSocketContext', () => {
  const socket = { subscribe: () => () => undefined };
  return { useWebSocket: () => socket };
});

vi.mock('@/shared/api', () => ({
  api: {
    readFile: async () => ({ json: async () => ({ content: disk }) }),
    saveFile,
    statFile: async () => ({ json: async () => ({}) }),
    chatTools: { sendMessage },
    comments: {
      list: async (_kind: string, key: string) => respond({ threads: structuredClone(threads.filter((thread) => thread.targetKey === key)) }),
      createThread: async (targetKind: string, targetKey: string, anchor: CommentAnchor, body: string) => {
        const thread: CommentThread = { id: threads.length + 1, targetKind, targetKey, anchor, status: 'open', createdAt: '', updatedAt: '', messages: [{ id: 1, author: 'user', body, createdAt: '' }] };
        threads.push(thread);
        return respond({ thread });
      },
      reply: async (threadId: number, body: string) => {
        const { messages } = threads.find((thread) => thread.id === threadId)!;
        messages.push({ id: messages.length + 1, author: 'user', body, createdAt: '' });
        return respond({});
      },
      remove: async (threadId: number) => {
        threads = threads.filter((thread) => thread.id !== threadId);
        return respond({});
      },
    },
  },
  readApiJson: async (response: { json: () => Promise<unknown> }) => response.json(),
}));

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: false, toggleDarkMode: () => undefined }),
}));

// Outside the app no translations are loaded, and i18next then leaves placeholders in the default texts unfilled.
const translate = (key: string, fallback?: unknown, values: Record<string, unknown> = {}) => (
  typeof fallback === 'string' ? fallback.replace(/{{(\w+)}}/g, (_match, name: string) => String(values[name])) : key
);
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));

vi.mock('@uiw/react-codemirror', () => ({ default: ({ value }: { value: string }) => <textarea data-testid="editor" value={value} readOnly /> }));

const { default: CodeEditor } = await import('@/modules/code-editor/CodeEditor');

const file: CodeEditorFile = { name: 'demo.audit', path: 'C:/repo/.audits/demo.audit', projectId: 'p1' };
const onDisk = (id: string) => (JSON.parse(disk) as AuditDocument).findings.find((finding) => finding.id === id)!;
const card = (id: string) => within(screen.getByRole('region', { name: id }));

beforeEach(() => {
  disk = JSON.stringify(createAudit());
  threads = [];
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test('findings start undecided, and clicking the selected option clears it again', async () => {
  render(<CodeEditor file={file} />);
  await screen.findByText('Big thing');
  assert.deepEqual(screen.getAllByRole('region').map((region) => region.getAttribute('aria-label')), ['H1', 'L1']);
  assert.ok(screen.getAllByRole('button', { pressed: false }).length >= 6);

  fireEvent.click(card('H1').getByRole('button', { name: 'Fix' }));
  await waitFor(() => assert.equal(onDisk('H1').decision, 'fix'));
  fireEvent.click(await card('H1').findByRole('button', { name: 'Fix', pressed: true }));
  await waitFor(() => assert.equal(onDisk('H1').decision, null));
  assert.equal(onDisk('L1').decision, undefined);
});

test('a decision keeps an edit the agent made to the file since it was loaded', async () => {
  render(<CodeEditor file={file} />);
  await screen.findByText('Big thing');
  const edited = createAudit();
  edited.findings[1].title = 'Narrowed thing';
  disk = JSON.stringify(edited);

  fireEvent.click(card('H1').getByRole('button', { name: 'Skip' }));
  await screen.findByText('Narrowed thing');
  assert.equal(onDisk('H1').title, 'Narrowed thing');
  assert.equal(onDisk('H1').decision, 'skip');
});

test('decisions are sent with their comments, once, and again after a change', async () => {
  render(<CodeEditor file={file} />);
  await screen.findByText('Big thing');
  fireEvent.click(card('H1').getByRole('button', { name: 'Comment' }));
  const comment = card('H1').getByRole('textbox', { name: 'Comment' });
  fireEvent.change(comment, { target: { value: 'Keep it friendly' } });
  fireEvent.blur(comment);

  fireEvent.click(await screen.findByRole('button', { name: 'Send decisions (1)' }));
  await screen.findByRole('button', { name: 'Send decisions (0)' });
  const [sessionId, message] = sendMessage.mock.calls[0];
  assert.equal(sessionId, 'chat-1');
  assert.match(message, /Post as a PR comment:\n- H1: Big thing\n {2}My comment: Keep it friendly/);
  assert.match(message, /C:\/repo\/\.audits\/demo\.audit/);
  assert.doesNotMatch(message, /L1/);

  fireEvent.click(card('H1').getByRole('button', { name: 'Fix' }));
  await screen.findByRole('button', { name: 'Send decisions (1)' });
});

test('a question becomes a thread on the finding and is sent; replies go to the same thread', async () => {
  render(<CodeEditor file={file} />);
  await screen.findByText('Big thing');
  const field = card('H1').getByRole('textbox', { name: 'Ask a question' });
  fireEvent.change(field, { target: { value: 'Why high?' } });
  fireEvent.click(card('H1').getByRole('button', { name: 'Ask' }));
  await card('H1').findByText('Waiting for an answer');
  await waitFor(() => assert.equal((field as HTMLTextAreaElement).value, ''));
  assert.equal(threads[0].targetKey, 'C:/repo/.audits/demo.audit#H1');
  assert.match(sendMessage.mock.calls[0][1], /finding H1[\s\S]*\[thread 1\] on "Big thing"\n {2}user: Why high\?/);
  assert.equal(card('L1').queryByText('Why high?'), null);

  const replyField = card('H1').getAllByRole('textbox').find((element) => !element.getAttribute('aria-label'))!;
  fireEvent.change(replyField, { target: { value: 'And on mobile?' } });
  fireEvent.click(card('H1').getByRole('button', { name: 'comments.reply' }));
  await waitFor(() => assert.equal(threads[0].messages.length, 2));
  assert.match(sendMessage.mock.calls[1][1], /\[thread 1\][\s\S]*And on mobile\?/);
});

test('a question that cannot be sent leaves no thread behind and stays in its field', async () => {
  sendMessage.mockRejectedValueOnce(new Error('Chat is gone'));
  render(<CodeEditor file={file} />);
  await screen.findByText('Big thing');
  const field = card('H1').getByRole('textbox', { name: 'Ask a question' });
  fireEvent.change(field, { target: { value: 'Why?' } });
  fireEvent.click(card('H1').getByRole('button', { name: 'Ask' }));
  await screen.findByText('Chat is gone');
  assert.equal(threads.length, 0);
  assert.equal((field as HTMLTextAreaElement).value, 'Why?');
});

test('a file that is no audit says why, and its text stays reachable', async () => {
  disk = '{"title": "x"}';
  render(<CodeEditor file={file} />);
  await screen.findByText('The file has no "findings" list.');
  fireEvent.click(screen.getByTitle('Show as text'));
  assert.equal((screen.getByTestId('editor') as HTMLTextAreaElement).value, disk);
});

test('a file that cannot be loaded shows the reason, not a JSON error', async () => {
  disk = '// Error loading file: File not found\n// File: demo.audit';
  render(<CodeEditor file={file} />);
  await screen.findByText('Error loading file: File not found');
});
