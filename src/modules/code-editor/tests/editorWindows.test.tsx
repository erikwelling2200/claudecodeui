import assert from 'node:assert/strict';

import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { test, vi } from 'vitest';

import type { CodeEditorFile, CodeEditorTab, Project } from '@/shared/types';
import CodeEditorTabs from '@/modules/code-editor/CodeEditorTabs';
import { useEditorSidebar } from '@/modules/code-editor/hooks/useEditorSidebar';
import { loadEditorLayout, parseEditorLayout, serializeEditorLayout } from '@/modules/code-editor/utils/editorLayoutStorage';

const project = { projectId: 'p1', path: '/repo' } as Project;

const renderTabState = () => renderHook(() => useEditorSidebar({ selectedProject: project, isMobile: false }));

const openFiles = (result: { current: ReturnType<typeof useEditorSidebar> }, ...paths: string[]) => {
  for (const path of paths) act(() => { result.current.handleFileOpen(path); });
};

const windowOf = (result: { current: ReturnType<typeof useEditorSidebar> }) => (
  result.current.tabs.map((tab) => `${tab.file.name}@${tab.windowId}`)
);

test('moving a tab into a new window shows it there and hands the docked editor to its neighbour', () => {
  const { result } = renderTabState();
  openFiles(result, '/repo/a.txt', '/repo/b.txt');

  act(() => { result.current.handleMoveTab('p1|/repo/b.txt', 'w1', 0); });

  assert.deepEqual(windowOf(result), ['a.txt@main', 'b.txt@w1']);
  assert.deepEqual(result.current.windowIds, ['w1']);
  assert.equal(result.current.activeTabKeys.w1, 'p1|/repo/b.txt');
  assert.equal(result.current.activeTabKey, 'p1|/repo/a.txt');
});

test('a window that loses its last tab is dropped', () => {
  const { result } = renderTabState();
  openFiles(result, '/repo/a.txt');
  act(() => { result.current.handleMoveTab('p1|/repo/a.txt', 'w1', 0); });

  act(() => { result.current.handleMoveTab('p1|/repo/a.txt', 'main'); });

  assert.deepEqual(result.current.windowIds, []);
  assert.equal(result.current.activeTabKeys.w1, undefined);
  assert.equal(result.current.activeTabKey, 'p1|/repo/a.txt');
});

test('opening a file that is open in a window shows it there and brings that window forward', () => {
  const { result } = renderTabState();
  openFiles(result, '/repo/a.txt', '/repo/b.txt');
  act(() => { result.current.handleMoveTab('p1|/repo/a.txt', 'w1', 0); });
  act(() => { result.current.handleMoveTab('p1|/repo/b.txt', 'w1'); });

  openFiles(result, '/repo/a.txt');

  assert.equal(result.current.activeTabKeys.w1, 'p1|/repo/a.txt');
  assert.deepEqual(result.current.windowFocusRequest, { windowId: 'w1' });
  assert.equal(result.current.tabs.length, 2);
});

test('a window closed by the user closes its saved tabs and returns its unsaved ones', () => {
  const { result } = renderTabState();
  openFiles(result, '/repo/a.txt', '/repo/b.txt');
  act(() => { result.current.handleMoveTab('p1|/repo/a.txt', 'w1'); });
  act(() => { result.current.handleMoveTab('p1|/repo/b.txt', 'w1'); });
  act(() => { result.current.handleUnsavedChangesChange('p1|/repo/b.txt', true); });

  act(() => { result.current.handleWindowClosed('w1', 'closed'); });

  assert.deepEqual(windowOf(result), ['b.txt@main']);
  assert.equal(result.current.activeTabKey, 'p1|/repo/b.txt');
  assert.deepEqual(result.current.windowIds, []);
});

test('a window that never came back returns every tab', () => {
  const { result } = renderTabState();
  openFiles(result, '/repo/a.txt', '/repo/b.txt');
  act(() => { result.current.handleMoveTab('p1|/repo/a.txt', 'w1'); });
  act(() => { result.current.handleMoveTab('p1|/repo/b.txt', 'w1'); });

  act(() => { result.current.handleWindowClosed('w1', 'lost'); });

  assert.deepEqual(windowOf(result), ['a.txt@main', 'b.txt@main']);
});

test('the tabs and their windows survive a reload, diffs left out', () => {
  const first = renderTabState();
  act(() => { first.result.current.handleFileOpen('/repo/a.txt', { old_string: 'x', new_string: 'y' }); });
  openFiles(first.result, '/repo/b.txt');
  act(() => { first.result.current.handleMoveTab('p1|/repo/b.txt', 'w1'); });
  first.unmount();

  const restored = loadEditorLayout();
  assert.deepEqual(restored.windowIds, ['w1']);
  assert.equal(restored.tabs.find((tab) => tab.key === 'p1|/repo/a.txt')?.file.diffInfo, null);

  const second = renderTabState();
  assert.deepEqual(windowOf(second.result), ['a.txt@main', 'b.txt@w1']);
  assert.equal(second.result.current.activeTabKeys.w1, 'p1|/repo/b.txt');
});

test('a stored tab whose window is unknown lands in the docked editor', () => {
  const file: CodeEditorFile = { name: 'a.txt', path: '/repo/a.txt', projectId: 'p1' };
  const raw = serializeEditorLayout({ tabs: [{ key: 'k', file, gotoTarget: null, windowId: 'gone' }], activeTabKeys: {}, windowIds: [] });
  assert.equal(parseEditorLayout(raw).tabs[0].windowId, 'main');
  assert.deepEqual(parseEditorLayout('not json').tabs, []);
});

test('dropping a tab on the strip reorders it, counting without the dragged tab', () => {
  const file = (name: string): CodeEditorFile => ({ name, path: `/repo/${name}`, projectId: 'p1' });
  const tabs: CodeEditorTab[] = ['a.txt', 'b.txt', 'c.txt'].map((name) => ({ key: name, file: file(name), gotoTarget: null, windowId: 'main' }));
  const onMoveTab = vi.fn();
  render(
    <CodeEditorTabs tabs={tabs} windowId="main" activeTabKey="a.txt" dirtyTabKeys={new Set()} onActivateTab={() => undefined} onRequestCloseTab={() => undefined} onMoveTab={onMoveTab} />,
  );
  const [first, , last] = screen.getAllByRole('tab');
  const dataTransfer = { types: ['application/x-cloudcli-editor-tab'], setData: () => undefined, effectAllowed: '', dropEffect: '' };

  // jsdom's drag events carry no pointer position, so the drop lands on the left half of c.txt.
  fireEvent.dragStart(first, { dataTransfer });
  fireEvent.dragOver(last, { dataTransfer });
  fireEvent.drop(last, { dataTransfer });

  // Before c.txt (index 2), which is index 1 once a.txt is taken out.
  assert.deepEqual(onMoveTab.mock.calls, [['a.txt', 'main', 1]]);
});
