import { useCallback, useEffect, useRef, useState } from 'react';

const WINDOW_NAME_PREFIX = 'cloudcli-editor-';
const WINDOW_URL = '/editor-window.html';
const WINDOW_FEATURES = 'popup,width=1100,height=800';
// How long a window may stay unreachable (still loading, or reloading itself) before its tabs return to the docked editor.
const LOST_AFTER_MS = 5000;
const CLOSED_POLL_MS = 250;

// Set on the window by this hook and read by public/editor-window.html, which keeps asking to be attached while false.
type EditorWindowGlobals = Window & { __cloudcliAttached?: boolean; __cloudcliDetached?: () => void };

type UseEditorWindowsOptions = {
  windowIds: string[];
  // Called synchronously while a window's document is still alive, so its tabs can be moved out before it goes.
  onWindowDetaching: (windowId: string) => void;
  onWindowClosed: (windowId: string, reason: 'closed' | 'lost') => void;
};

/**
 * Owns the editor windows' browser windows. A window is reached through the message public/editor-window.html posts
 * to its opener, not through `window.open`'s return value: that message also arrives after this page reloads,
 * which is how a reload gets its windows back without opening new ones, which the popup blocker would stop.
 */
export const useEditorWindows = ({ windowIds, onWindowDetaching, onWindowClosed }: UseEditorWindowsOptions) => {
  const [attachedWindows, setAttachedWindows] = useState<Record<string, Window>>({});
  const attachedRef = useRef(attachedWindows);
  const windowIdsRef = useRef(windowIds);
  // Opened in this session and not yet attached; their ids are not in `windowIds` until the next render.
  const pendingIdsRef = useRef(new Set<string>());
  const callbacksRef = useRef({ onWindowDetaching, onWindowClosed });
  useEffect(() => {
    callbacksRef.current = { onWindowDetaching, onWindowClosed };
    windowIdsRef.current = windowIds;
  }, [onWindowClosed, onWindowDetaching, windowIds]);

  const updateAttached = useCallback((update: (previous: Record<string, Window>) => Record<string, Window>) => {
    attachedRef.current = update(attachedRef.current);
    setAttachedWindows(attachedRef.current);
  }, []);

  // Must run inside the click that asks for it, or the popup blocker stops it. Returns false when it was blocked.
  const openWindow = useCallback((windowId: string): boolean => {
    const opened = window.open(WINDOW_URL, `${WINDOW_NAME_PREFIX}${windowId}`, WINDOW_FEATURES);
    if (!opened) return false;
    pendingIdsRef.current.add(windowId);
    return true;
  }, []);

  useEffect(() => {
    const handleWindowGone = (windowId: string, editorWindow: Window) => {
      callbacksRef.current.onWindowDetaching(windowId);
      updateAttached(({ [windowId]: _gone, ...rest }) => rest);
      // A reload of the window itself announces it again; only a window that really closed loses its tabs.
      const startedAt = Date.now();
      const poll = window.setInterval(() => {
        if (attachedRef.current[windowId] || !windowIdsRef.current.includes(windowId) || Date.now() - startedAt > LOST_AFTER_MS) {
          window.clearInterval(poll);
        } else if (editorWindow.closed) {
          window.clearInterval(poll);
          callbacksRef.current.onWindowClosed(windowId, 'closed');
        }
      }, CLOSED_POLL_MS);
    };

    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.data?.type !== 'cloudcli:editor-window' || !event.source) return;
      const editorWindow = event.source as EditorWindowGlobals;
      const name = String(event.data.id ?? '');
      const windowId = name.startsWith(WINDOW_NAME_PREFIX) ? name.slice(WINDOW_NAME_PREFIX.length) : '';
      if (!windowIdsRef.current.includes(windowId) && !pendingIdsRef.current.has(windowId)) {
        // Left over from a layout that no longer has it.
        editorWindow.close();
        return;
      }
      if (attachedRef.current[windowId] === editorWindow) return;
      pendingIdsRef.current.delete(windowId);
      editorWindow.__cloudcliAttached = true;
      editorWindow.document.documentElement.setAttribute('data-attached', '');
      editorWindow.addEventListener('pagehide', () => handleWindowGone(windowId, editorWindow), { once: true });
      updateAttached((previous) => ({ ...previous, [windowId]: editorWindow }));
    };

    // What this page drew in the windows dies with it; they go back to asking until the reloaded page answers.
    const handlePageHide = () => {
      for (const editorWindow of Object.values(attachedRef.current) as EditorWindowGlobals[]) editorWindow.__cloudcliDetached?.();
    };

    window.addEventListener('message', handleMessage);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      window.removeEventListener('message', handleMessage);
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, [updateAttached]);

  // A window whose last tab left closes; one that never answered gives its tabs back.
  useEffect(() => {
    for (const [windowId, editorWindow] of Object.entries(attachedRef.current)) {
      if (windowIds.includes(windowId)) continue;
      updateAttached(({ [windowId]: _closed, ...rest }) => rest);
      editorWindow.close();
    }
    const missing = windowIds.filter((windowId) => !attachedWindows[windowId]);
    if (missing.length === 0) return undefined;
    const timer = window.setTimeout(() => {
      for (const windowId of missing) {
        if (attachedRef.current[windowId]) continue;
        pendingIdsRef.current.delete(windowId);
        callbacksRef.current.onWindowClosed(windowId, 'lost');
      }
    }, LOST_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [attachedWindows, updateAttached, windowIds]);

  return { attachedWindows, openWindow };
};
