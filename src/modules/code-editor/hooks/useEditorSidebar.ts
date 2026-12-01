import { useCallback, useEffect, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { useTranslation } from 'react-i18next';

import type { CodeEditorDiffInfo, CodeEditorFile, CodeEditorTab, Project } from '@/shared/types';
import { MAIN_EDITOR_WINDOW, loadEditorLayout, saveEditorLayout } from '@/modules/code-editor/utils/editorLayoutStorage';

type UseEditorSidebarOptions = {
  selectedProject: Project | null;
  // The chat a file is opened from; its worktrees are where a relative path is read and saved.
  sessionId?: string | null;
  isMobile: boolean;
  initialWidth?: number;
};

// One key per file per project, so the same file opened by a relative and an absolute path, or with either
// slash, lands in one tab. Windows paths compare case-insensitively.
const getTabKey = (filePath: string, projectId: string | undefined, projectPath: string | undefined) => {
  const isAbsolute = /^([a-zA-Z]:[\\/]|[\\/])/.test(filePath);
  const absolutePath = isAbsolute || !projectPath ? filePath : `${projectPath.replace(/[\\/]+$/, '')}/${filePath}`;
  const normalizedPath = absolutePath.replace(/\\/g, '/');
  return `${projectId ?? ''}|${/^[a-zA-Z]:\//.test(normalizedPath) ? normalizedPath.toLowerCase() : normalizedPath}`;
};

export const useEditorSidebar = ({
  selectedProject,
  sessionId = null,
  isMobile,
  initialWidth = 600,
}: UseEditorSidebarOptions) => {
  const { t } = useTranslation('codeEditor');
  // Read once: the tabs, and the editor windows they were in, come back after a reload.
  const [initialLayout] = useState(loadEditorLayout);
  const [tabs, setTabs] = useState<CodeEditorTab[]>(initialLayout.tabs);
  // The tab each window shows, by window id; MAIN_EDITOR_WINDOW is the docked editor.
  const [activeTabKeys, setActiveTabKeys] = useState<Record<string, string | null>>(initialLayout.activeTabKeys);
  const [windowIds, setWindowIds] = useState<string[]>(initialLayout.windowIds);
  // Set when opening a file shows its tab in an editor window, so that window comes to the front; a new object each time.
  const [windowFocusRequest, setWindowFocusRequest] = useState<{ windowId: string } | null>(null);
  const [dirtyTabKeys, setDirtyTabKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [editorWidth, setEditorWidth] = useState(initialWidth);
  const [editorExpanded, setEditorExpanded] = useState(false);
  // Hidden keeps every tab mounted, so the buffers survive until the panel is shown again.
  const [editorHidden, setEditorHidden] = useState(false);
  const [isResizing, setIsResizing] = useState(false);
  const resizeHandleRef = useRef<HTMLDivElement | null>(null);
  // Mirrors of the state, so the handlers can read it without re-creating themselves on every change, which
  // keeps them stable for the memoised chat and tree consumers. The handlers write them first, so a second call
  // in the same tick sees the first one's result.
  const tabsRef = useRef<CodeEditorTab[]>(tabs);
  const dirtyTabKeysRef = useRef<ReadonlySet<string>>(dirtyTabKeys);
  const activeTabKeysRef = useRef(activeTabKeys);
  const windowIdsRef = useRef(windowIds);

  useEffect(() => {
    tabsRef.current = tabs;
    dirtyTabKeysRef.current = dirtyTabKeys;
    activeTabKeysRef.current = activeTabKeys;
    windowIdsRef.current = windowIds;
  }, [tabs, dirtyTabKeys, activeTabKeys, windowIds]);

  useEffect(() => {
    saveEditorLayout({ tabs, activeTabKeys, windowIds });
  }, [tabs, activeTabKeys, windowIds]);

  const activeTabKey = activeTabKeys[MAIN_EDITOR_WINDOW] ?? null;
  const editingFile = tabs.find((tab) => tab.key === activeTabKey)?.file ?? null;

  const commit = useCallback((nextTabs: CodeEditorTab[], nextActiveTabKeys: Record<string, string | null>, nextWindowIds: string[]) => {
    tabsRef.current = nextTabs;
    activeTabKeysRef.current = nextActiveTabKeys;
    windowIdsRef.current = nextWindowIds;
    setTabs(nextTabs);
    setActiveTabKeys(nextActiveTabKeys);
    setWindowIds(nextWindowIds);
    if (!nextTabs.some((tab) => tab.windowId === MAIN_EDITOR_WINDOW)) {
      setEditorExpanded(false);
      setEditorHidden(false);
    }
  }, []);

  const handleUnsavedChangesChange = useCallback((tabKey: string, hasUnsavedChanges: boolean) => {
    setDirtyTabKeys((previous) => {
      if (previous.has(tabKey) === hasUnsavedChanges) return previous;
      const next = new Set(previous);
      if (hasUnsavedChanges) next.add(tabKey);
      else next.delete(tabKey);
      dirtyTabKeysRef.current = next;
      return next;
    });
  }, []);

  // Opens the file in its own tab, or switches to the tab it already has, in whichever window that is. Returns
  // whether it was opened, i.e. false when the user kept an unsaved buffer, so callers can skip follow-ups such
  // as switching tabs.
  const handleFileOpen = useCallback(
    (
      filePath: string,
      diffInfo: CodeEditorDiffInfo | null = null,
      line: number | null = null,
      character: number | null = null,
    ): boolean => {
      const projectId = selectedProject?.projectId;
      const key = getTabKey(filePath, projectId, selectedProject?.path);
      const gotoTarget = line ? { line, ...(character !== null ? { character } : {}) } : null;
      const existingTab = tabsRef.current.find((tab) => tab.key === key);

      // A diff payload, or leaving one, reloads the tab's buffer, so that asks like closing does.
      const reloadsBuffer = existingTab !== undefined && Boolean(existingTab.file.diffInfo || diffInfo);
      if (
        reloadsBuffer
        && dirtyTabKeysRef.current.has(key)
        // No inline fallback here on purpose: CodeEditor's `requestClose` owns
        // the one for this key, and two copies would eventually disagree.
        && !window.confirm(t('unsavedChanges.confirmClose'))
      ) {
        return false;
      }

      const normalizedPath = filePath.replace(/\\/g, '/');
      const file: CodeEditorFile = {
        name: normalizedPath.split('/').pop() || filePath,
        path: filePath,
        // DB projectId is forwarded to the editor so it can read/save files
        // via `/api/file-tree/projects/:projectId/file` endpoints.
        projectId,
        sessionId,
        diffInfo,
      };

      const previousTabs = tabsRef.current;
      const windowId = existingTab?.windowId ?? MAIN_EDITOR_WINDOW;
      let nextTabs: CodeEditorTab[];
      if (existingTab) {
        nextTabs = previousTabs.map((tab) => (tab.key !== key ? tab : {
          ...tab,
          file: reloadsBuffer ? file : tab.file,
          gotoTarget: gotoTarget ?? (reloadsBuffer ? null : tab.gotoTarget),
        }));
      } else {
        // A new tab opens right of the active one, as in VS Code.
        const activeIndex = previousTabs.findIndex((tab) => tab.key === activeTabKeysRef.current[MAIN_EDITOR_WINDOW]);
        nextTabs = [...previousTabs];
        nextTabs.splice(activeIndex + 1, 0, { key, file, gotoTarget, windowId });
      }
      commit(nextTabs, { ...activeTabKeysRef.current, [windowId]: key }, windowIdsRef.current);
      if (windowId === MAIN_EDITOR_WINDOW) setEditorHidden(false);
      else setWindowFocusRequest({ windowId });
      return true;
    },
    [commit, selectedProject?.projectId, selectedProject?.path, sessionId, t],
  );

  const handleActivateTab = useCallback((tabKey: string) => {
    const tab = tabsRef.current.find((candidate) => candidate.key === tabKey);
    if (!tab) return;
    commit(tabsRef.current, { ...activeTabKeysRef.current, [tab.windowId]: tabKey }, windowIdsRef.current);
  }, [commit]);

  // Takes tabs out of their windows: a window's shown tab passes to its right neighbour, or the left one at the
  // end, as in VS Code, and an editor window left without tabs is dropped.
  const withoutTabs = useCallback((removedKeys: ReadonlySet<string>) => {
    const previousTabs = tabsRef.current;
    const nextTabs = previousTabs.filter((tab) => !removedKeys.has(tab.key));
    const nextWindowIds = windowIdsRef.current.filter((windowId) => nextTabs.some((tab) => tab.windowId === windowId));
    const nextActiveTabKeys: Record<string, string | null> = {};
    for (const [windowId, shownKey] of Object.entries(activeTabKeysRef.current)) {
      if (windowId !== MAIN_EDITOR_WINDOW && !nextWindowIds.includes(windowId)) continue;
      if (!shownKey || !removedKeys.has(shownKey)) {
        nextActiveTabKeys[windowId] = shownKey;
        continue;
      }
      const before = previousTabs.filter((tab) => tab.windowId === windowId);
      const removedIndex = before.findIndex((tab) => tab.key === shownKey);
      const remaining = before.filter((tab) => !removedKeys.has(tab.key));
      nextActiveTabKeys[windowId] = remaining[Math.min(removedIndex, remaining.length - 1)]?.key ?? null;
    }
    return { nextTabs, nextActiveTabKeys, nextWindowIds };
  }, []);

  // Closes without asking; the callers (the editor's own close, the tab strip) confirm a dirty buffer first.
  const handleCloseTab = useCallback((tabKey: string) => {
    if (!tabsRef.current.some((tab) => tab.key === tabKey)) return;
    const { nextTabs, nextActiveTabKeys, nextWindowIds } = withoutTabs(new Set([tabKey]));
    commit(nextTabs, nextActiveTabKeys, nextWindowIds);
  }, [commit, withoutTabs]);

  // Moves a tab into a window, a new one included, before the tab at `index` of that window's strip or last, and
  // shows it there.
  const handleMoveTab = useCallback((tabKey: string, windowId: string, index = Number.POSITIVE_INFINITY) => {
    const movedTab = tabsRef.current.find((tab) => tab.key === tabKey);
    if (!movedTab) return;
    const { nextTabs: others, nextActiveTabKeys, nextWindowIds } = withoutTabs(new Set([tabKey]));
    const targetTabs = others.filter((tab) => tab.windowId === windowId);
    const anchor = targetTabs[index];
    const lastTarget = targetTabs[targetTabs.length - 1];
    const insertAt = anchor ? others.indexOf(anchor) : lastTarget ? others.indexOf(lastTarget) + 1 : others.length;
    const nextTabs = [...others];
    nextTabs.splice(insertAt, 0, { ...movedTab, windowId });
    const keptWindowIds = windowId === MAIN_EDITOR_WINDOW || nextWindowIds.includes(windowId) ? nextWindowIds : [...nextWindowIds, windowId];
    commit(nextTabs, { ...nextActiveTabKeys, [windowId]: tabKey }, keptWindowIds);
    if (windowId === MAIN_EDITOR_WINDOW) setEditorHidden(false);
  }, [commit, withoutTabs]);

  // An editor window went away. Closed by the user, its saved tabs close with it and its unsaved ones come back to
  // the docked editor, as nothing can ask while a window closes. Lost (it never reconnected after a reload), every
  // tab comes back.
  const handleWindowClosed = useCallback((windowId: string, reason: 'closed' | 'lost') => {
    if (!windowIdsRef.current.includes(windowId)) return;
    const windowTabs = tabsRef.current.filter((tab) => tab.windowId === windowId);
    const keptKeys = new Set(windowTabs.filter((tab) => reason === 'lost' || dirtyTabKeysRef.current.has(tab.key)).map((tab) => tab.key));
    const nextTabs = tabsRef.current
      .filter((tab) => tab.windowId !== windowId || keptKeys.has(tab.key))
      .map((tab) => (keptKeys.has(tab.key) ? { ...tab, windowId: MAIN_EDITOR_WINDOW } : tab));
    const nextActiveTabKeys = { ...activeTabKeysRef.current };
    const shownKey = nextActiveTabKeys[windowId];
    delete nextActiveTabKeys[windowId];
    if (!nextActiveTabKeys[MAIN_EDITOR_WINDOW] && keptKeys.size > 0) {
      nextActiveTabKeys[MAIN_EDITOR_WINDOW] = shownKey && keptKeys.has(shownKey) ? shownKey : [...keptKeys][0];
    }
    commit(nextTabs, nextActiveTabKeys, windowIdsRef.current.filter((id) => id !== windowId));
  }, [commit]);

  const handleToggleEditorExpand = useCallback(() => {
    setEditorExpanded((previous) => !previous);
  }, []);

  const handleToggleEditorHidden = useCallback(() => {
    setEditorHidden((previous) => !previous);
  }, []);

  const handleResizeStart = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (isMobile) {
        return;
      }

      setIsResizing(true);
      event.preventDefault();
    },
    [isMobile],
  );

  useEffect(() => {
    if (!isResizing) {
      return undefined;
    }

    // `editorWidth` is read by WorkspaceMain, so every commit re-renders the
    // whole workspace including the chat transcript. A high-polling-rate mouse
    // fires several mousemove events per frame, so the width is coalesced to one
    // commit per frame — the same visual result for a fraction of the renders.
    let pendingWidth: number | null = null;
    let frameHandle: number | null = null;

    const commitPendingWidth = () => {
      frameHandle = null;
      if (pendingWidth !== null) {
        setEditorWidth(pendingWidth);
        pendingWidth = null;
      }
    };

    const handleMouseMove = (event: globalThis.MouseEvent) => {
      // Get the main container (parent of EditorSidebar's parent) that contains both left content and editor
      const editorContainer = resizeHandleRef.current?.parentElement;
      const mainContainer = editorContainer?.parentElement;
      if (!mainContainer) {
        return;
      }

      const containerRect = mainContainer.getBoundingClientRect();
      // Calculate new editor width: distance from mouse to right edge of main container
      const newWidth = containerRect.right - event.clientX;

      const minWidth = 300;
      const maxWidth = containerRect.width * 0.8;

      if (newWidth >= minWidth && newWidth <= maxWidth) {
        pendingWidth = newWidth;
        if (frameHandle === null) {
          frameHandle = requestAnimationFrame(commitPendingWidth);
        }
      }
    };

    const handleMouseUp = () => {
      setIsResizing(false);
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    return () => {
      if (frameHandle !== null) {
        cancelAnimationFrame(frameHandle);
      }
      // Land on the last position the pointer reached rather than the last
      // frame that happened to commit.
      commitPendingWidth();
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [isResizing]);

  return {
    tabs,
    // The tab the docked editor shows; `activeTabKeys` has every window's.
    activeTabKey,
    activeTabKeys,
    windowIds,
    windowFocusRequest,
    dirtyTabKeys,
    editingFile,
    editorWidth,
    // The expanded editor hides the main view, so a hidden editor never reports expanded; the flag itself
    // survives so showing the editor again restores the width it had.
    editorExpanded: editorExpanded && !editorHidden,
    editorHidden,
    resizeHandleRef,
    handleFileOpen,
    handleActivateTab,
    handleCloseTab,
    handleMoveTab,
    handleWindowClosed,
    handleToggleEditorExpand,
    handleToggleEditorHidden,
    handleResizeStart,
    handleUnsavedChangesChange,
  };
};
