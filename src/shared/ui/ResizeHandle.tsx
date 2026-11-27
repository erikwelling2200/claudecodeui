import { useCallback, useEffect, useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';

import { SIDEBAR_WIDTH_KEYBOARD_STEP } from '@/shared/hooks/useSidebarWidth';

type ResizeHandleProps = {
  /** The panel edge the handle sits on; on the left edge, dragging left widens the panel. */
  edge: 'left' | 'right';
  width: number;
  min: number;
  max: number;
  /** `persist: false` while dragging; the width is written once, on release. */
  onResize: (width: number, persist?: boolean) => void;
  onReset: () => void;
  ariaLabel: string;
};

/**
 * Vertical drag handle on the edge of a `relative` panel. Pointer capture keeps the drag alive when the cursor
 * leaves the 4px handle; arrow keys step the width and Home or a double click resets it.
 */
export function ResizeHandle({ edge, width, min, max, onResize, onReset, ariaLabel }: ResizeHandleProps) {
  const direction = edge === 'right' ? 1 : -1;
  // Drag origin; null while no resize is in progress.
  const originRef = useRef<{ pointerX: number; width: number } | null>(null);
  const frameRef = useRef<number | null>(null);
  const pendingWidthRef = useRef<number>(width);

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    originRef.current = { pointerX: event.clientX, width };
    pendingWidthRef.current = width;
    document.body.style.userSelect = 'none';
  }, [width]);

  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = originRef.current;
    if (!origin) return;

    pendingWidthRef.current = origin.width + direction * (event.clientX - origin.pointerX);
    if (frameRef.current !== null) return;
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null;
      onResize(pendingWidthRef.current, false);
    });
  }, [direction, onResize]);

  const handlePointerEnd = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!originRef.current) return;
    originRef.current = null;

    if (frameRef.current !== null) {
      window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    document.body.style.userSelect = '';
    onResize(pendingWidthRef.current);
  }, [onResize]);

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      const sign = event.key === 'ArrowRight' ? 1 : -1;
      onResize(width + sign * direction * SIDEBAR_WIDTH_KEYBOARD_STEP);
    } else if (event.key === 'Home') {
      event.preventDefault();
      onReset();
    }
  }, [direction, onReset, onResize, width]);

  // A drag cut short by an unmount (going mobile, closing the panel) never gets its pointerup.
  useEffect(() => () => {
    if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
    document.body.style.userSelect = '';
  }, []);

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={ariaLabel}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      className={`absolute inset-y-0 z-10 w-1 cursor-col-resize hover:bg-primary/40 focus-visible:bg-primary/60 focus-visible:outline-none ${
        edge === 'right' ? '-right-0.5' : '-left-0.5'
      }`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onDoubleClick={onReset}
      onKeyDown={handleKeyDown}
    />
  );
}
