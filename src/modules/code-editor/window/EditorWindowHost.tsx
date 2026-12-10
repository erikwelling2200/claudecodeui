import { useCallback, useEffect } from 'react';
import { createPortal } from 'react-dom';

type EditorWindowHostProps = {
  windowId: string;
  editorWindow: Window;
  title: string;
  // A new object each time a file opened elsewhere is shown in this window.
  focusRequest: { windowId: string } | null;
  // Receives the element this window's tab containers are moved into.
  onSlotChange: (windowId: string, slot: HTMLDivElement | null) => void;
};

// The main page's stylesheets, kept in step as Vite swaps them during development.
const mirrorStylesheets = (target: Document) => {
  const clones = new Map<Element, Element>();
  const sync = () => {
    const sources = Array.from(document.head.querySelectorAll('style, link[rel="stylesheet"]'));
    for (const [source, clone] of clones) {
      if (sources.includes(source)) continue;
      clone.remove();
      clones.delete(source);
    }
    for (const source of sources) {
      const clone = clones.get(source);
      if (!clone) {
        const created = target.importNode(source, true);
        target.head.appendChild(created);
        clones.set(source, created);
      } else if (clone.textContent !== source.textContent) {
        clone.textContent = source.textContent;
      }
    }
  };
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(document.head, { childList: true, subtree: true, characterData: true });
  return () => {
    observer.disconnect();
    for (const clone of clones.values()) clone.remove();
  };
};

// The theme lives on <html>: the dark class and the appearance variables.
const mirrorRootAttributes = (target: Document) => {
  const sync = () => {
    target.documentElement.className = document.documentElement.className;
    target.documentElement.style.cssText = document.documentElement.style.cssText;
  };
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
  return () => observer.disconnect();
};

/** Rendered by EditorSidebar for each attached editor window: styles it like the main page and gives it a slot for its tabs. */
export default function EditorWindowHost({ windowId, editorWindow, title, focusRequest, onSlotChange }: EditorWindowHostProps) {
  const target = editorWindow.document;

  useEffect(() => {
    const stopStylesheets = mirrorStylesheets(target);
    const stopRootAttributes = mirrorRootAttributes(target);
    return () => {
      stopStylesheets();
      stopRootAttributes();
    };
  }, [target]);

  useEffect(() => {
    target.title = title;
  }, [target, title]);

  useEffect(() => {
    if (focusRequest?.windowId === windowId) editorWindow.focus();
  }, [editorWindow, focusRequest, windowId]);

  const slotRef = useCallback((slot: HTMLDivElement | null) => onSlotChange(windowId, slot), [onSlotChange, windowId]);

  const root = target.getElementById('root');
  if (!root) return null;
  return createPortal(
    <div ref={slotRef} className="flex h-full w-full flex-col bg-background text-foreground" />,
    root,
  );
}
