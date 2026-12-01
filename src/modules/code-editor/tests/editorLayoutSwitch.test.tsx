import assert from 'node:assert/strict';

import { useCallback, useEffect } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { test, vi } from 'vitest';

import type { CodeEditorFile, Project } from '@/shared/types';

/**
 * Regression guard for #870: `EditorSidebar` used to return a different root
 * element for the floating layout (mobile or popped out) than for the docked
 * one, so every switch unmounted `CodeEditor`, re-read the file from disk and
 * threw the unsaved buffer away without asking — reachable from the editor's
 * own pop-out button, from a container too narrow to split, and from the mobile
 * breakpoint. There is one editor element in one tree position now; only the
 * wrappers around it change. Moving a tab into an editor window moves its
 * container element, which keeps the tree as well.
 */

const readFile = vi.fn(async () => ({ ok: true, json: async () => ({ content: 'hello' }) }));
const saveFile = vi.fn(async () => ({ ok: true, json: async () => ({ success: true }) }));

vi.mock('@/shared/api', () => ({
  // Their reads carry no mtime, so this one never reports a change.
  api: { readFile, saveFile, statFile: async () => ({ json: async () => ({}) }) },
  readApiJson: async (response: { json: () => Promise<unknown> }) => response.json(),
}));

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: false, toggleDarkMode: () => undefined }),
}));

vi.mock('@uiw/react-codemirror', () => {
  function CodeMirrorStub({ value, onChange }: { value: string; onChange?: (value: string) => void }) {
    return (
      <textarea
        data-testid="editor"
        value={value}
        onChange={(event) => onChange?.(event.target.value)}
      />
    );
  }

  return { default: CodeMirrorStub };
});

// The header's open-in-window button; absent on mobile.
const OPEN_IN_WINDOW = 'Open in new window';
const hasOpenInWindow = () => screen.queryByTitle(OPEN_IN_WINDOW) !== null;

const { default: EditorSidebar } = await import('@/modules/code-editor/EditorSidebar');
const { useEditorSidebar } = await import('@/modules/code-editor/hooks/useEditorSidebar');

const file: CodeEditorFile = { name: 'a.txt', path: '/repo/a.txt', projectId: 'p1' };

// The width the sidebar's ResizeObserver/resize handler reads off the parent.
let containerWidth = 1400;

Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
  configurable: true,
  get: () => containerWidth,
});

globalThis.ResizeObserver = class {
  observe() {}

  unobserve() {}

  disconnect() {}
} as unknown as typeof ResizeObserver;

const onUnsavedChangesChange = vi.fn();

const sidebar = (isMobile: boolean, editorHidden = false) => (
  <div>
    <EditorSidebar
      tabs={[{ key: 'p1|/repo/a.txt', file, gotoTarget: null, windowId: 'main' }]}
      activeTabKeys={{ main: 'p1|/repo/a.txt' }}
      windowIds={[]}
      windowFocusRequest={null}
      dirtyTabKeys={new Set()}
      isMobile={isMobile}
      editorExpanded={false}
      editorHidden={editorHidden}
      editorWidth={600}
      resizeHandleRef={{ current: null }}
      onResizeStart={() => undefined}
      onActivateTab={() => undefined}
      onCloseTab={() => undefined}
      onMoveTab={() => undefined}
      onWindowClosed={() => undefined}
      onToggleEditorExpand={() => undefined}
      onUnsavedChangesChange={onUnsavedChangesChange}
      projectPath="/repo"
    />
  </div>
);

const renderSidebar = async (isMobile = false) => {
  containerWidth = 1400;
  const view = render(sidebar(isMobile));
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  await waitFor(() => assert.equal(editor.value, 'hello'));
  return { ...view, editor };
};

const typeInto = (editor: HTMLTextAreaElement, value: string) => {
  fireEvent.change(editor, { target: { value } });
};

/** The docked layout is the only one with a drag handle beside the editor. */
const isDocked = () => screen.queryByTitle('Drag to resize') !== null;

/** The floating layout is the modal one: a full-viewport overlay. */
const isFloating = (container: HTMLElement) => container.querySelector('.fixed.inset-0') !== null;

// Everything a layout switch must not destroy, in one assertion.
const assertBufferSurvived = () => {
  assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'hello edited');
  assert.ok(screen.getByLabelText('Unsaved changes'), 'the dirty dot is still shown');
  assert.equal(readFile.mock.calls.length, 1, 'the file was not re-read from disk');
  assert.deepEqual(onUnsavedChangesChange.mock.calls.at(-1), ['p1|/repo/a.txt', true]);
};

// The real tab state, so moving a tab between windows goes through useEditorSidebar.
function StatefulSidebar() {
  const editor = useEditorSidebar({ selectedProject: { projectId: 'p1', path: '/repo' } as Project, isMobile: false });
  const { handleFileOpen, handleUnsavedChangesChange } = editor;
  useEffect(() => {
    handleFileOpen('/repo/a.txt');
  }, [handleFileOpen]);
  // Stable, as the real owner's is: a new callback per render would re-run the editor's report effect forever.
  const reportUnsavedChanges = useCallback((tabKey: string, dirty: boolean) => {
    handleUnsavedChangesChange(tabKey, dirty);
    onUnsavedChangesChange(tabKey, dirty);
  }, [handleUnsavedChangesChange]);
  return (
    <div>
      <EditorSidebar
        tabs={editor.tabs}
        activeTabKeys={editor.activeTabKeys}
        windowIds={editor.windowIds}
        windowFocusRequest={editor.windowFocusRequest}
        dirtyTabKeys={editor.dirtyTabKeys}
        isMobile={false}
        editorExpanded={editor.editorExpanded}
        editorHidden={editor.editorHidden}
        editorWidth={600}
        resizeHandleRef={editor.resizeHandleRef}
        onResizeStart={editor.handleResizeStart}
        onActivateTab={editor.handleActivateTab}
        onCloseTab={editor.handleCloseTab}
        onMoveTab={editor.handleMoveTab}
        onWindowClosed={editor.handleWindowClosed}
        onToggleEditorExpand={editor.handleToggleEditorExpand}
        onUnsavedChangesChange={reportUnsavedChanges}
        projectPath="/repo"
      />
    </div>
  );
}

// An iframe stands in for the popup: a real second window and document, which the editor window page would be.
const createFakeEditorWindow = () => {
  const frame = document.createElement('iframe');
  document.body.appendChild(frame);
  const editorWindow = frame.contentWindow as Window;
  editorWindow.document.body.innerHTML = '<div id="root"></div>';
  return editorWindow;
};

test('open in new window moves the tab there with its unsaved buffer, and back again', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const editorWindow = createFakeEditorWindow();
  let windowName = '';
  vi.spyOn(window, 'open').mockImplementation((_url, name) => {
    windowName = String(name);
    return editorWindow;
  });

  render(<StatefulSidebar />);
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  await waitFor(() => assert.equal(editor.value, 'hello'));
  typeInto(editor, 'hello edited');

  fireEvent.click(screen.getByTitle(OPEN_IN_WINDOW));
  assert.match(windowName, /^cloudcli-editor-/);
  // The editor window page announces itself once loaded.
  act(() => {
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'cloudcli:editor-window', id: windowName },
      origin: window.location.origin,
      source: editorWindow,
    }));
  });

  await waitFor(() => assert.ok(editorWindow.document.querySelector('[data-testid="editor"]')));
  const movedEditor = editorWindow.document.querySelector<HTMLTextAreaElement>('[data-testid="editor"]')!;
  assert.equal(movedEditor, editor, 'the same element moved, nothing was remounted');
  assert.equal(movedEditor.value, 'hello edited');
  assert.equal(readFile.mock.calls.length, 1, 'the file was not re-read from disk');
  assert.equal(isDocked(), false, 'the docked panel went with its last tab');
  assert.equal(editorWindow.document.title, 'a.txt');

  fireEvent.click(editorWindow.document.querySelector<HTMLElement>('[title="Move to main window"]')!);
  await waitFor(() => assert.ok(isDocked()));
  assertBufferSurvived();
  assert.equal(confirm.mock.calls.length, 0);
});

test('a container too narrow to split pops the editor out without losing edits', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { container, editor } = await renderSidebar();

  typeInto(editor, 'hello edited');

  // Below MIN_LEFT_CONTENT_WIDTH + MIN_EDITOR_WIDTH the sidebar pops out by itself.
  containerWidth = 300;
  act(() => { window.dispatchEvent(new Event('resize')); });

  await waitFor(() => assert.ok(isFloating(container)));
  assertBufferSurvived();
  assert.equal(confirm.mock.calls.length, 0);

  // Widening again leaves the editor floating (it always has), and the text is
  // still there either way.
  containerWidth = 1400;
  act(() => { window.dispatchEvent(new Event('resize')); });
  assertBufferSurvived();
});

test('crossing the mobile breakpoint in both directions keeps the unsaved buffer', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { container, editor, rerender } = await renderSidebar();

  typeInto(editor, 'hello edited');

  // Window narrowed past 768px: the workspace reports mobile.
  rerender(sidebar(true));
  await waitFor(() => assert.ok(isFloating(container)));
  assert.equal(isDocked(), false);
  assertBufferSurvived();

  // ...and widened back to desktop, which docks the editor again.
  rerender(sidebar(false));
  await waitFor(() => assert.ok(isDocked()));
  assert.equal(isFloating(container), false);
  assertBufferSurvived();
  assert.ok(hasOpenInWindow());

  assert.equal(confirm.mock.calls.length, 0);
});

test('an editor opened on mobile is floating from the start', async () => {
  const { container } = await renderSidebar(true);

  assert.ok(isFloating(container));
  assert.equal(isDocked(), false);
  assert.equal(hasOpenInWindow(), false);
});

test('the docked panel keeps one width whichever tab is active', async () => {
  containerWidth = 1400;
  const otherFile: CodeEditorFile = { name: 'b.txt', path: '/repo/b.txt', projectId: 'p1' };
  const tabs = [
    { key: 'p1|/repo/a.txt', file, gotoTarget: null, windowId: 'main' },
    { key: 'p1|/repo/b.txt', file: otherFile, gotoTarget: null, windowId: 'main' },
  ];
  const renderWithActive = (activeTabKey: string) => (
    <div>
      <EditorSidebar
        tabs={tabs}
        activeTabKeys={{ main: activeTabKey }}
        windowIds={[]}
        windowFocusRequest={null}
        dirtyTabKeys={new Set()}
        isMobile={false}
        editorExpanded={false}
        editorHidden={false}
        editorWidth={600}
        resizeHandleRef={{ current: null }}
        onResizeStart={() => undefined}
        onActivateTab={() => undefined}
        onCloseTab={() => undefined}
        onMoveTab={() => undefined}
        onWindowClosed={() => undefined}
        onToggleEditorExpand={() => undefined}
        onUnsavedChangesChange={() => undefined}
        projectPath="/repo"
      />
    </div>
  );
  const panelWidth = (container: HTMLElement) => container.querySelector<HTMLElement>('.border-l')?.style.width;

  const { container, rerender } = render(renderWithActive('p1|/repo/a.txt'));
  assert.equal(panelWidth(container), '600px');

  rerender(renderWithActive('p1|/repo/b.txt'));
  assert.equal(panelWidth(container), '600px');
});

test('hiding the docked editor takes it off screen and keeps the unsaved buffer', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { container, editor, rerender } = await renderSidebar();
  typeInto(editor, 'hello edited');

  rerender(sidebar(false, true));
  assert.equal(isDocked(), false, 'no drag handle beside a hidden panel');
  assert.ok(container.querySelector('.hidden [data-testid="editor"]'), 'the editor is still mounted, only hidden');

  rerender(sidebar(false, false));
  assert.ok(isDocked());
  assertBufferSurvived();
});
