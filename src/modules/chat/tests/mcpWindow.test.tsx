import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import CommandResultModal from '@/modules/chat/modals/CommandResultModal';

type ConfigEntry = { name: string; scope: string; transport: string; url: string };

// The config files and the running process, as the fake API below serves them.
let configured: ConfigEntry[] = [];
let live: Array<{ name: string; status: string; scope: string; toolCount: number }> = [];
let isLive = true;

const okJson = (data: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data }) });

vi.mock('@/shared/api', () => ({
  readApiJson: async (response: { json: () => Promise<unknown> }) => response.json(),
  api: {
    providers: {
      sessionMcpStatus: () => okJson({ live: isLive, servers: isLive ? live : [] }),
      mcpServers: (_provider: string, { scope }: { scope: string }) => okJson({ servers: configured.filter((entry) => entry.scope === scope) }),
      saveMcpServer: (_provider: string, payload: ConfigEntry) => {
        configured = [...configured, payload];
        return okJson({ server: payload });
      },
      deleteMcpServer: (_provider: string, name: string, { scope }: { scope: string }) => {
        configured = configured.filter((entry) => entry.name !== name || entry.scope !== scope);
        return okJson({ removed: true });
      },
    },
  },
}));

const PROJECT = { projectId: 'p1', displayName: 'Demo', fullPath: '/demo' };
let onClose = vi.fn();

const renderWindow = (sessionId: string | null = 's1') => render(
  <CommandResultModal
    payload={{ kind: 'mcp', data: { provider: 'claude', sessionId } }}
    onClose={onClose}
    providerModelCatalog={{}}
    providerModelActions={{} as never}
    activeProvider="claude"
    activeProviderModel="default"
    currentSessionId={sessionId}
    selectedProject={PROJECT}
    onSelectProviderModel={async () => ({ scope: 'default', model: 'default' })}
  />,
);

beforeEach(() => {
  onClose = vi.fn();
  isLive = true;
  configured = [
    { name: 'planner', scope: 'user', transport: 'http', url: 'https://example.com/planner' },
    { name: 'cloudcli-chat', scope: 'user', transport: 'http', url: 'http://localhost/chat' },
  ];
  live = [
    { name: 'planner', status: 'connected', scope: 'dynamic', toolCount: 3 },
    { name: 'cloudcli-chat', status: 'connected', scope: 'dynamic', toolCount: 1 },
    { name: 'claude.ai Notion', status: 'connected', scope: 'claudeai', toolCount: 2 },
  ];
});

afterEach(() => {
  vi.restoreAllMocks();
});

test('removes a configured server, and offers that for no managed server or claude.ai connector', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  renderWindow();
  const removeButton = await screen.findByRole('button', { name: 'Remove planner' });
  assert.equal(screen.getAllByRole('button', { name: /^Remove / }).length, 1);

  fireEvent.click(removeButton);
  await screen.findByText('Disconnects with the next message');
  assert.deepEqual(configured.map((entry) => entry.name), ['cloudcli-chat']);
  assert.equal(screen.queryByRole('button', { name: 'Remove planner' }), null);
});

test('adds a server, which is listed as not started until the process is replaced', async () => {
  renderWindow();
  fireEvent.click(await screen.findByRole('button', { name: 'Add server' }));
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'http' } });
  const [nameInput, urlInput] = [...document.querySelectorAll<HTMLInputElement>('[data-escape-layer] input')];
  fireEvent.change(nameInput, { target: { value: 'docs' } });
  fireEvent.change(document.querySelector('[data-escape-layer] input[type="url"]') ?? urlInput, { target: { value: 'https://example.com/docs' } });
  fireEvent.submit(document.querySelector('[data-escape-layer] form')!);

  await screen.findByText('docs');
  await screen.findByText('Connects with the next message');
  assert.equal(document.querySelector('[data-escape-layer]'), null);
});

test('Escape closes only the add form', async () => {
  renderWindow();
  fireEvent.click(await screen.findByRole('button', { name: 'Add server' }));
  assert.ok(document.querySelector('[data-escape-layer]'));
  fireEvent.keyDown(document.body, { key: 'Escape' });
  await waitFor(() => assert.equal(document.querySelector('[data-escape-layer]'), null));
  assert.equal(onClose.mock.calls.length, 0);
});

test('a chat without a process still lists and offers to add servers', async () => {
  isLive = false;
  renderWindow();
  await screen.findByText(/This chat has no running process/);
  await screen.findByRole('button', { name: 'Add server' });
  await waitFor(() => assert.ok(screen.getAllByText('Not started').length > 0));
});
