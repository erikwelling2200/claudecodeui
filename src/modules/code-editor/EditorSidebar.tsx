import { memo, useCallback, useState, useEffect, useLayoutEffect, useRef } from 'react';
import type { MouseEvent, MutableRefObject, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import type { CodeEditorLookup, CodeEditorTab, CsharpLocation } from '@/shared/types';
import { useCloseOnBack } from '@/shared/hooks/useCloseOnBack';
import CodeEditor from '@/modules/code-editor/CodeEditor';
import CodeEditorLookupPanel from '@/modules/code-editor/CodeEditorLookupPanel';
import CodeEditorTabs from '@/modules/code-editor/CodeEditorTabs';
import { MAIN_EDITOR_WINDOW } from '@/modules/code-editor/utils/editorLayoutStorage';
import { EditorDocumentProvider } from '@/modules/code-editor/window/EditorDocumentContext';
import EditorWindowHost from '@/modules/code-editor/window/EditorWindowHost';
import { useEditorWindows } from '@/modules/code-editor/window/useEditorWindows';

type EditorSidebarProps = {
  tabs: CodeEditorTab[];
  // The tab each window shows, by window id.
  activeTabKeys: Record<string, string | null>;
  // The editor windows besides the docked editor.
  windowIds: string[];
  windowFocusRequest: { windowId: string } | null;
  dirtyTabKeys: ReadonlySet<string>;
  isMobile: boolean;
  editorExpanded: boolean;
  // The panel takes no room while hidden, but its tabs stay mounted so their buffers survive.
  editorHidden: boolean;
  editorWidth: number;
  resizeHandleRef: MutableRefObject<HTMLDivElement | null>;
  onResizeStart: (event: MouseEvent<HTMLDivElement>) => void;
  onActivateTab: (tabKey: string) => void;
  // Closes without asking; this component confirms a dirty tab first.
  onCloseTab: (tabKey: string) => void;
  onMoveTab: (tabKey: string, windowId: string, index?: number) => void;
  onWindowClosed: (windowId: string, reason: 'closed' | 'lost') => void;
  onToggleEditorExpand: () => void;
  // Reported per tab, so the tab strip can mark dirty files and closing one can ask first.
  onUnsavedChangesChange: (tabKey: string, hasUnsavedChanges: boolean) => void;
  projectPath?: string;
  // Forwarded to CodeEditor so go to definition and find references can open a file at a line and character.
  onOpenLocation?: (filePath: string, line: number, character: number) => void;
};

type EditorTabPaneProps = {
  tab: CodeEditorTab;
  // The element this tab renders into; it is moved between windows, so the editor inside is never remounted.
  container: HTMLDivElement;
  editorDocument: Document;
  isActive: boolean;
  isSidebar: boolean;
  isExpanded: boolean;
  onToggleExpand: (() => void) | null;
  // Only the active tab gets these; null for the rest keeps their memoised props unchanged.
  tabStrip: ReactNode;
  lookupPanel: ReactNode;
  projectPath?: string;
  onUnsavedChangesChange: (tabKey: string, hasUnsavedChanges: boolean) => void;
  onOpenInWindow: ((tabKey: string) => void) | null;
  onMoveToMainWindow: ((tabKey: string) => void) | null;
  onOpenLocation?: (filePath: string, line: number, character: number) => void;
  onLookup: (windowId: string, lookup: CodeEditorLookup | null) => void;
  onCloseLookup: () => boolean;
};

// One mounted editor per tab. Hidden tabs stay mounted so their buffers, undo history and scroll position
// survive switching; memoised so typing in one tab does not re-render the others.
const EditorTabPane = memo(function EditorTabPane({
  tab,
  container,
  editorDocument,
  isActive,
  isSidebar,
  isExpanded,
  onToggleExpand,
  tabStrip,
  lookupPanel,
  projectPath,
  onUnsavedChangesChange,
  onOpenInWindow,
  onMoveToMainWindow,
  onOpenLocation,
  onLookup,
  onCloseLookup,
}: EditorTabPaneProps) {
  const { key, windowId } = tab;
  const handleUnsavedChangesChange = useCallback(
    (hasUnsavedChanges: boolean) => onUnsavedChangesChange(key, hasUnsavedChanges),
    [key, onUnsavedChangesChange],
  );
  const handleOpenInWindow = useCallback(() => onOpenInWindow?.(key), [key, onOpenInWindow]);
  const handleMoveToMainWindow = useCallback(() => onMoveToMainWindow?.(key), [key, onMoveToMainWindow]);
  const handleLookup = useCallback((lookup: CodeEditorLookup | null) => onLookup(windowId, lookup), [onLookup, windowId]);

  return createPortal(
    <EditorDocumentProvider value={editorDocument}>
      <div className={isActive ? 'contents' : 'hidden'}>
        <CodeEditor
          file={tab.file}
          gotoTarget={tab.gotoTarget}
          isActive={isActive}
          onUnsavedChangesChange={handleUnsavedChangesChange}
          projectPath={projectPath}
          isSidebar={isSidebar}
          isExpanded={isExpanded}
          onToggleExpand={onToggleExpand}
          onOpenInWindow={onOpenInWindow ? handleOpenInWindow : null}
          onMoveToMainWindow={onMoveToMainWindow ? handleMoveToMainWindow : null}
          onOpenLocation={onOpenLocation}
          onLookup={handleLookup}
          onCloseLookup={onCloseLookup}
          tabStrip={tabStrip}
          lookupPanel={lookupPanel}
        />
      </div>
    </EditorDocumentProvider>,
    container,
  );
});

// Minimum width for the left content (file tree, chat, etc.)
const MIN_LEFT_CONTENT_WIDTH = 200;
// Minimum width for the editor sidebar
const MIN_EDITOR_WIDTH = 280;

// Window ids only have to be unique among one browser's open windows; `crypto.randomUUID` needs a secure context,
// which a server reached over plain http on the network is not.
const createWindowId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/**
 * Used by the project-workspace module to dock the code editor beside the workspace content, with drag-to-resize,
 * and to show the tabs moved into editor windows: browser windows this page draws into.
 *
 * Every tab renders into its own container element, which is moved into the slot of the window the tab is in, so a
 * tab moved between windows keeps its React tree and with it its unsaved buffer and undo history.
 */
export default function EditorSidebar({
  tabs,
  activeTabKeys,
  windowIds,
  windowFocusRequest,
  dirtyTabKeys,
  isMobile,
  editorExpanded,
  editorHidden,
  editorWidth,
  resizeHandleRef,
  onResizeStart,
  onActivateTab,
  onCloseTab,
  onMoveTab,
  onWindowClosed,
  onToggleEditorExpand,
  onUnsavedChangesChange,
  projectPath,
  onOpenLocation,
}: EditorSidebarProps) {
  const { t } = useTranslation('codeEditor');
  // The in-page floating layout, for a container too narrow to dock in.
  const [poppedOut, setPoppedOut] = useState(false);
  const [lookup, setLookup] = useState<{ windowId: string; lookup: CodeEditorLookup } | null>(null);
  const hasMainTabs = tabs.some((tab) => tab.windowId === MAIN_EDITOR_WINDOW);
  const containerRef = useRef<HTMLDivElement>(null);
  // Only the ceiling is state; the applied width is derived below. Holding a
  // second copy of the width meant every drag frame rendered twice, and keeping
  // `editorWidth` in this effect's dependencies rebuilt the ResizeObserver on
  // every one of those frames.
  const [maxEditorWidth, setMaxEditorWidth] = useState<number | null>(null);
  const [mainSlot, setMainSlot] = useState<HTMLDivElement | null>(null);
  const [windowSlots, setWindowSlots] = useState<Record<string, HTMLDivElement | null>>({});
  // Holds the containers of tabs whose window is not reachable at the moment, such as while it reloads.
  const parkingRef = useRef<HTMLDivElement | null>(null);
  const containersRef = useRef(new Map<string, HTMLDivElement>());
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;

  const getContainer = (tabKey: string) => {
    let container = containersRef.current.get(tabKey);
    if (!container) {
      container = document.createElement('div');
      container.className = 'contents';
      containersRef.current.set(tabKey, container);
    }
    return container;
  };

  // Its document is about to go away; the tabs wait in this page until it is back or they are moved elsewhere.
  const handleWindowDetaching = useCallback((windowId: string) => {
    for (const tab of tabsRef.current) {
      const container = containersRef.current.get(tab.key);
      if (tab.windowId === windowId && container && parkingRef.current) parkingRef.current.appendChild(container);
    }
  }, []);

  const { attachedWindows, openWindow } = useEditorWindows({ windowIds, onWindowDetaching: handleWindowDetaching, onWindowClosed });

  const handleSlotChange = useCallback((windowId: string, slot: HTMLDivElement | null) => {
    setWindowSlots((previous) => (previous[windowId] === slot ? previous : { ...previous, [windowId]: slot }));
  }, []);

  const getSlot = (windowId: string): HTMLDivElement | null => (
    windowId === MAIN_EDITOR_WINDOW ? mainSlot : attachedWindows[windowId] ? windowSlots[windowId] ?? null : null
  );

  // Every render, as a tab's window, or the slot that window draws, can change with any of them.
  useLayoutEffect(() => {
    for (const tab of tabs) {
      const target = getSlot(tab.windowId) ?? parkingRef.current;
      const container = getContainer(tab.key);
      if (target && container.parentNode !== target) target.appendChild(container);
    }
    for (const [tabKey, container] of containersRef.current) {
      if (tabs.some((tab) => tab.key === tabKey)) continue;
      container.remove();
      containersRef.current.delete(tabKey);
    }
  });

  // Track how much room the container can spare so the left content keeps at
  // least MIN_LEFT_CONTENT_WIDTH as the window resizes.
  useEffect(() => {
    if (!hasMainTabs || isMobile || poppedOut || editorHidden) return;

    const updateAvailableWidth = () => {
      if (!containerRef.current) return;
      const parentElement = containerRef.current.parentElement;
      if (!parentElement) return;

      const availableWidth = parentElement.clientWidth - MIN_LEFT_CONTENT_WIDTH;

      if (availableWidth < MIN_EDITOR_WIDTH) {
        // Not enough space - pop out the editor so user can still see everything
        setPoppedOut(true);
        return;
      }

      setMaxEditorWidth(availableWidth);
    };

    updateAvailableWidth();
    window.addEventListener('resize', updateAvailableWidth);

    // Also use ResizeObserver for more accurate detection
    const resizeObserver = new ResizeObserver(updateAvailableWidth);
    const parentEl = containerRef.current?.parentElement;
    if (parentEl) {
      resizeObserver.observe(parentEl);
    }

    return () => {
      window.removeEventListener('resize', updateAvailableWidth);
      resizeObserver.disconnect();
    };
  }, [hasMainTabs, isMobile, poppedOut, editorHidden]);

  const effectiveWidth = maxEditorWidth === null
    ? editorWidth
    : Math.min(editorWidth, maxEditorWidth);

  // The last docked tab leaving drops the floating layout, so the next file opens docked again; the lookup goes
  // with the last tab of its window.
  useEffect(() => {
    if (!hasMainTabs) setPoppedOut(false);
  }, [hasMainTabs]);
  useEffect(() => {
    if (lookup && !tabs.some((tab) => tab.windowId === lookup.windowId)) setLookup(null);
  }, [lookup, tabs]);

  // Stable identities keep the editors' keyboard shortcuts and C# layers from being rebuilt on every render.
  // Mirrors read by the stable callbacks below without re-creating them on every change.
  const dirtyTabKeysRef = useRef(dirtyTabKeys);
  const lookupRef = useRef(lookup);
  useEffect(() => {
    dirtyTabKeysRef.current = dirtyTabKeys;
    lookupRef.current = lookup;
  }, [dirtyTabKeys, lookup]);

  // Closing goes through the tab strip or the back button, so this is where a dirty tab asks first. Returns whether it closed.
  const handleRequestCloseTab = useCallback((tabKey: string): boolean => {
    if (dirtyTabKeysRef.current.has(tabKey) && !window.confirm(t('unsavedChanges.confirmClose', 'You have unsaved changes. Close this file and discard them?'))) return false;
    onCloseTab(tabKey);
    return true;
  }, [onCloseTab, t]);

  // On mobile the editor covers the whole screen, so the back button closes the file shown.
  const mainTabs = tabs.filter((tab) => tab.windowId === MAIN_EDITOR_WINDOW);
  useCloseOnBack({
    stateKey: 'openEditorFiles',
    openCount: isMobile ? mainTabs.length : 0,
    onBack: () => handleRequestCloseTab(activeTabKeys[MAIN_EDITOR_WINDOW] ?? mainTabs[mainTabs.length - 1].key),
  });

  // The window has to be opened inside the click, before the tab moves, or the popup blocker stops it.
  const handleOpenInWindow = useCallback((tabKey: string) => {
    const windowId = createWindowId();
    if (!openWindow(windowId)) {
      window.alert(t('window.blocked', 'The browser blocked the new window. Allow pop-ups for this site to open files in their own window.'));
      return;
    }
    onMoveTab(tabKey, windowId, 0);
  }, [onMoveTab, openWindow, t]);

  const handleMoveToMainWindow = useCallback((tabKey: string) => onMoveTab(tabKey, MAIN_EDITOR_WINDOW), [onMoveTab]);

  // The toggle lives in the workspace header; hiding a floating editor sends it back to the docked layout, hidden.
  useEffect(() => {
    if (editorHidden) setPoppedOut(false);
  }, [editorHidden]);

  const handleLookup = useCallback((windowId: string, nextLookup: CodeEditorLookup | null) => {
    setLookup(nextLookup ? { windowId, lookup: nextLookup } : null);
  }, []);

  const handleCloseLookup = useCallback(() => {
    if (!lookupRef.current) return false;
    setLookup(null);
    return true;
  }, []);

  const handleOpenLookupLocation = useCallback((location: CsharpLocation) => {
    onOpenLocation?.(location.filePath, location.line + 1, location.character);
  }, [onOpenLocation]);

  const isFloating = isMobile || poppedOut;
  const isHidden = editorHidden && !isFloating;

  const renderTabStrip = (windowId: string) => (
    <CodeEditorTabs
      tabs={tabs.filter((tab) => tab.windowId === windowId)}
      windowId={windowId}
      activeTabKey={activeTabKeys[windowId] ?? null}
      dirtyTabKeys={dirtyTabKeys}
      onActivateTab={onActivateTab}
      onRequestCloseTab={handleRequestCloseTab}
      onMoveTab={onMoveTab}
    />
  );

  const lookupPanel = lookup && (
    <CodeEditorLookupPanel lookup={lookup.lookup} onOpenLocation={handleOpenLookupLocation} onClose={handleCloseLookup} />
  );

  // Docked, the panel always has the one width the divider sets, whatever the main view or the open tab; a
  // flexible width would be sized partly by the active tab's content and change from tab to tab. Only the
  // expanded editor, which hides the main view, takes the whole row.
  const useFlexLayout = editorExpanded;

  // The resize handle sits in a fixed child slot, so dropping it never shifts the slot. `contents` makes the
  // wrappers give up their own boxes while the floating editor covers the viewport by itself.
  return (
    <>
      {hasMainTabs && (
        <div
          ref={containerRef}
          className={isFloating ? 'contents' : `flex h-full min-w-0 ${editorExpanded ? 'flex-1' : ''}`}
        >
          {!isFloating && !isHidden && !editorExpanded && (
            <div
              ref={resizeHandleRef}
              onMouseDown={onResizeStart}
              className="group relative w-1 flex-shrink-0 cursor-col-resize bg-gray-200 transition-colors hover:bg-blue-500 dark:bg-gray-700 dark:hover:bg-blue-600"
              title="Drag to resize"
            >
              <div className="absolute inset-y-0 left-1/2 w-1 -translate-x-1/2 bg-blue-500 opacity-0 transition-opacity group-hover:opacity-100 dark:bg-blue-600" />
            </div>
          )}

          <div
            ref={setMainSlot}
            className={isFloating
              ? 'contents'
              : isHidden
                ? 'hidden'
                : `h-full overflow-hidden border-l border-gray-200 dark:border-gray-700 ${useFlexLayout ? 'min-w-0 flex-1' : ''}`}
            style={isFloating || useFlexLayout ? undefined : { width: `${effectiveWidth}px`, minWidth: `${MIN_EDITOR_WIDTH}px` }}
          />
        </div>
      )}

      <div ref={parkingRef} hidden />

      {windowIds.map((windowId) => {
        const editorWindow = attachedWindows[windowId];
        if (!editorWindow) return null;
        const shownTab = tabs.find((tab) => tab.key === activeTabKeys[windowId]);
        return (
          <EditorWindowHost
            key={windowId}
            windowId={windowId}
            editorWindow={editorWindow}
            title={shownTab?.file.name ?? 'Editor'}
            focusRequest={windowFocusRequest}
            onSlotChange={handleSlotChange}
          />
        );
      })}

      {tabs.map((tab) => {
        const isMain = tab.windowId === MAIN_EDITOR_WINDOW;
        const isActive = tab.key === activeTabKeys[tab.windowId];
        const windowTabCount = isMain ? 0 : tabs.filter((candidate) => candidate.windowId === tab.windowId).length;
        return (
          <EditorTabPane
            key={tab.key}
            tab={tab}
            container={getContainer(tab.key)}
            editorDocument={getSlot(tab.windowId)?.ownerDocument ?? document}
            isActive={isActive}
            isSidebar={!isMain || !isFloating}
            isExpanded={isMain && !isFloating && editorExpanded}
            onToggleExpand={isMain && !isFloating ? onToggleEditorExpand : null}
            tabStrip={isActive ? renderTabStrip(tab.windowId) : null}
            lookupPanel={isActive && lookup?.windowId === tab.windowId ? lookupPanel : null}
            projectPath={projectPath}
            onUnsavedChangesChange={onUnsavedChangesChange}
            // A window's only tab has nowhere new to go; on a phone there are no windows to open.
            onOpenInWindow={isMobile || windowTabCount === 1 ? null : handleOpenInWindow}
            onMoveToMainWindow={isMain ? null : handleMoveToMainWindow}
            onOpenLocation={onOpenLocation}
            onLookup={handleLookup}
            onCloseLookup={handleCloseLookup}
          />
        );
      })}
    </>
  );
}
