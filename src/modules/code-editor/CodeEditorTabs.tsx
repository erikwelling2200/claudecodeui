import { useEffect, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { useTranslation } from 'react-i18next';

import type { CodeEditorTab } from '@/shared/types';

type CodeEditorTabsProps = {
  // This window's tabs only.
  tabs: CodeEditorTab[];
  windowId: string;
  activeTabKey: string | null;
  dirtyTabKeys: ReadonlySet<string>;
  onActivateTab: (tabKey: string) => void;
  // Asks before discarding a dirty tab; the owner decides.
  onRequestCloseTab: (tabKey: string) => void;
  // Puts a tab, from this strip or another window's, before this window's tab at `index`.
  onMoveTab: (tabKey: string, windowId: string, index: number) => void;
};

const TAB_DRAG_TYPE = 'application/x-cloudcli-editor-tab';

// Every window's strip runs in the main page's script, so the dragged tab is shared here rather than read back from
// the drag data, which browsers only expose on drop.
let draggedTab: { key: string; windowId: string; index: number } | null = null;

/** Rendered by CodeEditor, above the active file, from the tabs EditorSidebar keeps: one per open file in its window. */
export default function CodeEditorTabs({ tabs, windowId, activeTabKey, dirtyTabKeys, onActivateTab, onRequestCloseTab, onMoveTab }: CodeEditorTabsProps) {
  const { t } = useTranslation('codeEditor');
  const activeTabRef = useRef<HTMLDivElement | null>(null);
  // Where a dragged tab would land: before the tab at this index, or after the last one at `tabs.length`.
  const [dropIndex, setDropIndex] = useState<number | null>(null);

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!draggedTab || !event.dataTransfer.types.includes(TAB_DRAG_TYPE)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    const tabElement = (event.target as HTMLElement).closest<HTMLElement>('[data-tab-index]');
    if (!tabElement) {
      setDropIndex(tabs.length);
      return;
    }
    const rect = tabElement.getBoundingClientRect();
    const index = Number(tabElement.dataset.tabIndex);
    setDropIndex(event.clientX > rect.left + rect.width / 2 ? index + 1 : index);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!draggedTab || dropIndex === null) return;
    event.preventDefault();
    // The index counts this window's tabs without the dragged one, which may sit before the drop point.
    const index = draggedTab.windowId === windowId && draggedTab.index < dropIndex ? dropIndex - 1 : dropIndex;
    onMoveTab(draggedTab.key, windowId, index);
    draggedTab = null;
    setDropIndex(null);
  };

  // A tab opened off-screen, such as by go to definition, scrolls into view.
  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeTabKey]);

  return (
    <div
      role="tablist"
      className="flex flex-shrink-0 overflow-x-auto border-b border-border bg-muted/40 text-xs [scrollbar-width:thin]"
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropIndex(null);
      }}
    >
      {tabs.map((tab, index) => {
        const isActive = tab.key === activeTabKey;
        const isDirty = dirtyTabKeys.has(tab.key);
        const dropMarker = dropIndex === index
          ? ' shadow-[inset_2px_0_0_hsl(var(--primary))]'
          : dropIndex === tabs.length && index === tabs.length - 1 ? ' shadow-[inset_-2px_0_0_hsl(var(--primary))]' : '';
        return (
          <div
            key={tab.key}
            ref={isActive ? activeTabRef : undefined}
            data-tab-index={index}
            draggable
            onDragStart={(event) => {
              draggedTab = { key: tab.key, windowId, index };
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData(TAB_DRAG_TYPE, tab.key);
              event.dataTransfer.setData('text/plain', tab.file.path);
            }}
            onDragEnd={() => {
              draggedTab = null;
              setDropIndex(null);
            }}
            role="tab"
            aria-selected={isActive}
            tabIndex={0}
            title={tab.file.path}
            onClick={() => onActivateTab(tab.key)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') onActivateTab(tab.key);
            }}
            // Middle-click closes, as in VS Code.
            onAuxClick={(event) => {
              if (event.button === 1) onRequestCloseTab(tab.key);
            }}
            onMouseDown={(event) => {
              if (event.button === 1) event.preventDefault();
            }}
            className={`group flex max-w-[220px] flex-shrink-0 cursor-pointer items-center gap-1.5 border-r border-border py-1.5 pl-3 pr-1.5 ${
              isActive
                ? 'bg-background text-foreground shadow-[inset_0_-2px_0_hsl(var(--primary))]'
                : 'text-muted-foreground hover:bg-muted hover:text-foreground'
            }${dropMarker}`}
          >
            <span className="truncate">{tab.file.name}</span>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onRequestCloseTab(tab.key);
              }}
              className="relative flex h-4 w-4 flex-shrink-0 items-center justify-center rounded hover:bg-muted-foreground/20"
              title={t('tabs.close')}
              aria-label={`${t('tabs.close')} ${tab.file.name}`}
            >
              {isDirty && (
                <span aria-hidden="true" className="absolute h-2 w-2 rounded-full bg-current group-hover:hidden" />
              )}
              <svg
                aria-hidden="true"
                className={`h-3 w-3 ${isDirty ? 'hidden group-hover:block' : isActive ? '' : 'invisible group-hover:visible'}`}
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        );
      })}
    </div>
  );
}
