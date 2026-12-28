import { useCallback, useEffect, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { MessageSquarePlus } from 'lucide-react';

import { createQuoteAnchor } from '@/modules/comments/anchoring';
import { CommentComposer } from '@/modules/comments/CommentComposer';
import type { CommentAnchor } from '@/shared/types';

type SelectionCommentButtonProps = {
  containerRef: RefObject<HTMLElement | null>;
  onCreate: (anchor: CommentAnchor, body: string) => Promise<unknown>;
};

type Draft = { range: Range; anchor: CommentAnchor | null };

const POPOVER_WIDTH = 288;

function positionBelow(range: Range): { top: number; left: number } {
  const rects = range.getClientRects();
  const last = rects[rects.length - 1] ?? range.getBoundingClientRect();
  return {
    top: last.bottom + 6,
    left: Math.max(8, Math.min(last.right - 16, window.innerWidth - POPOVER_WIDTH - 8)),
  };
}

/**
 * Floating "Comment" button for text selected inside the container, which
 * opens a small composer anchored to the selection.
 */
export function SelectionCommentButton({ containerRef, onCreate }: SelectionCommentButtonProps) {
  const { t } = useTranslation('common');
  const [selection, setSelection] = useState<Range | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [, setScrollTick] = useState(0);

  useEffect(() => {
    // The button waits for the drag to end: shown under the pointer mid-drag, it would pull the
    // selection out of the container and across the whole page until the pointer moved on.
    let isPointerDown = false;

    const readSelection = () => {
      const current = window.getSelection();
      const container = containerRef.current;
      if (!current || current.isCollapsed || current.rangeCount === 0 || !container) {
        setSelection(null);
        return;
      }
      const range = current.getRangeAt(0);
      setSelection(container.contains(range.commonAncestorContainer) && range.toString().trim() ? range.cloneRange() : null);
    };
    const handleSelectionChange = () => {
      if (isPointerDown) setSelection(null);
      else readSelection();
    };
    const handlePointerDown = () => {
      isPointerDown = true;
    };
    const handlePointerUp = () => {
      isPointerDown = false;
      readSelection();
    };

    document.addEventListener('selectionchange', handleSelectionChange);
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('pointerup', handlePointerUp, true);
    return () => {
      document.removeEventListener('selectionchange', handleSelectionChange);
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('pointerup', handlePointerUp, true);
    };
  }, [containerRef]);

  // The popover is fixed to the viewport, so it follows the passage when the chat scrolls.
  useEffect(() => {
    if (!selection && !draft) return;
    const handleScroll = () => setScrollTick((tick) => tick + 1);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', handleScroll);
    return () => {
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', handleScroll);
    };
  }, [selection, draft]);

  const openDraft = useCallback(() => {
    const container = containerRef.current;
    if (!selection || !container) return;
    setDraft({ range: selection, anchor: createQuoteAnchor(container, selection) });
    window.getSelection()?.removeAllRanges();
  }, [containerRef, selection]);

  const submit = useCallback(async (body: string) => {
    if (!draft?.anchor) return;
    await onCreate(draft.anchor, body);
    setDraft(null);
  }, [draft, onCreate]);

  if (draft) {
    const { top, left } = positionBelow(draft.range);
    return createPortal(
      <div
        className="fixed z-50 rounded-lg border border-border bg-popover p-2 shadow-lg"
        style={{ top, left, width: POPOVER_WIDTH }}
      >
        <CommentComposer
          autoFocus
          submitLabel={t('comments.add', { defaultValue: 'Comment' })}
          onSubmit={submit}
          onCancel={() => setDraft(null)}
        />
      </div>,
      document.body,
    );
  }

  if (!selection) return null;
  const { top, left } = positionBelow(selection);
  return createPortal(
    <button
      type="button"
      // Keeps the selection alive until the click lands.
      onMouseDown={(event) => event.preventDefault()}
      onClick={openDraft}
      className="fixed z-50 inline-flex items-center gap-1 rounded-md border border-border bg-popover px-2 py-1 text-xs font-medium text-foreground shadow-md hover:bg-accent"
      style={{ top, left }}
    >
      <MessageSquarePlus className="h-3.5 w-3.5" />
      {t('comments.add', { defaultValue: 'Comment' })}
    </button>,
    document.body,
  );
}
