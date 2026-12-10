import type { CodeEditorTab } from '@/shared/types';

export const MAIN_EDITOR_WINDOW = 'main';

const STORAGE_KEY = 'cloudcli.editor.layout';

/** The open tabs, which window each is in and which one each window shows, as restored after a reload. */
export type EditorLayout = {
  tabs: CodeEditorTab[];
  activeTabKeys: Record<string, string | null>;
  // The editor windows besides the main page, by id.
  windowIds: string[];
};

export const EMPTY_EDITOR_LAYOUT: EditorLayout = { tabs: [], activeTabKeys: {}, windowIds: [] };

// Diffs come from a chat message and are not worth keeping; a restored diff tab shows the plain file.
export const serializeEditorLayout = (layout: EditorLayout): string => JSON.stringify({
  version: 1,
  tabs: layout.tabs.map((tab) => ({ key: tab.key, windowId: tab.windowId, file: { ...tab.file, diffInfo: null } })),
  activeTabKeys: layout.activeTabKeys,
  windowIds: layout.windowIds,
});

export const parseEditorLayout = (raw: string | null): EditorLayout => {
  if (!raw) return EMPTY_EDITOR_LAYOUT;
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.version !== 1 || !Array.isArray(parsed.tabs)) return EMPTY_EDITOR_LAYOUT;
    const windowIds: string[] = Array.isArray(parsed.windowIds) ? parsed.windowIds.filter((id: unknown) => typeof id === 'string') : [];
    const tabs: CodeEditorTab[] = parsed.tabs
      .filter((tab: { key?: unknown; file?: { path?: unknown } }) => typeof tab?.key === 'string' && typeof tab.file?.path === 'string')
      .map((tab: { key: string; windowId?: string; file: CodeEditorTab['file'] }) => ({
        key: tab.key,
        file: tab.file,
        gotoTarget: null,
        windowId: tab.windowId && windowIds.includes(tab.windowId) ? tab.windowId : MAIN_EDITOR_WINDOW,
      }));
    return {
      tabs,
      activeTabKeys: typeof parsed.activeTabKeys === 'object' && parsed.activeTabKeys ? parsed.activeTabKeys : {},
      windowIds: windowIds.filter((id) => tabs.some((tab) => tab.windowId === id)),
    };
  } catch {
    return EMPTY_EDITOR_LAYOUT;
  }
};

export const loadEditorLayout = (): EditorLayout => {
  try {
    return parseEditorLayout(localStorage.getItem(STORAGE_KEY));
  } catch {
    return EMPTY_EDITOR_LAYOUT;
  }
};

export const saveEditorLayout = (layout: EditorLayout) => {
  try {
    if (layout.tabs.length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, serializeEditorLayout(layout));
  } catch {
    // Storage full or blocked: the layout just is not restored.
  }
};
