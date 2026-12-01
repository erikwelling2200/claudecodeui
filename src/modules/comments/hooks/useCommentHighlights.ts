import { useCallback, useEffect, useId, useState } from 'react';

import { findAnchorRange } from '@/modules/comments/anchoring';
import type { CommentThread } from '@/shared/types';

const THREAD_HIGHLIGHT_NAME = 'comment-thread';
const ACTIVE_HIGHLIGHT_NAME = 'comment-thread-active';

// CSS highlights are global per name, so each document view registers its ranges here and all are painted together.
const rangesByView = new Map<string, { all: Range[]; active: Range[] }>();

function supportsHighlights(): boolean {
  return typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined';
}

function repaint(): void {
  if (!supportsHighlights()) return;
  const views = [...rangesByView.values()];
  CSS.highlights.set(THREAD_HIGHLIGHT_NAME, new Highlight(...views.flatMap((view) => view.all)));
  CSS.highlights.set(ACTIVE_HIGHLIGHT_NAME, new Highlight(...views.flatMap((view) => view.active)));
}

/**
 * Paints the open threads' passages inside the container and reports where
 * each thread's passage is; a thread missing from the map has lost its passage.
 * Takes the element rather than a ref so it repaints when the container mounts.
 * The DOM is never modified, so it works over any renderer, react-markdown included.
 */
export function useCommentHighlights(
  container: HTMLElement | null,
  threads: CommentThread[],
  activeThreadId: number | null,
): { rangesById: Map<number, Range>; threadAt: (x: number, y: number) => number | null } {
  const viewId = useId();
  const [rangesById, setRangesById] = useState<Map<number, Range>>(new Map());

  useEffect(() => {
    if (!container) return;

    const paint = () => {
      const next = new Map<number, Range>();
      for (const thread of threads) {
        const range = findAnchorRange(container, thread.anchor);
        if (range) next.set(thread.id, range);
      }
      const open = threads.filter((thread) => thread.status === 'open' && next.has(thread.id));
      rangesByView.set(viewId, {
        all: open.map((thread) => next.get(thread.id) as Range),
        active: open.filter((thread) => thread.id === activeThreadId).map((thread) => next.get(thread.id) as Range),
      });
      repaint();
      setRangesById(next);
    };

    paint();
    // The renderer may replace its text nodes (a plan still streaming, a re-render), which detaches the ranges.
    const observer = new MutationObserver(paint);
    observer.observe(container, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      rangesByView.delete(viewId);
      repaint();
    };
  }, [activeThreadId, container, threads, viewId]);

  const threadAt = useCallback((x: number, y: number): number | null => {
    for (const [threadId, range] of rangesById) {
      for (const rect of range.getClientRects()) {
        if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return threadId;
      }
    }
    return null;
  }, [rangesById]);

  return { rangesById, threadAt };
}
