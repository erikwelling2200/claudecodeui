import { type MouseEvent, type PointerEvent, useCallback, useEffect, useRef, useState } from 'react';

import { cn } from '@/shared/utils';
import {
  DOUBLE_CLICK_SCALE,
  DRAG_THRESHOLD_PX,
  IDENTITY,
  MIN_SCALE,
  type ZoomTransform,
  clampPan,
  pinchZoom,
  wheelZoomFactor,
  zoomAt,
} from '@/shared/ui/zoomTransform';

type ZoomableImageProps = {
  src: string;
  alt: string;
  /** Classes for the viewport, which must have a size of its own (e.g. `h-full w-full`). */
  className?: string;
  imageClassName?: string;
  onImageClick?: (event: MouseEvent<HTMLImageElement>) => void;
};

/**
 * An image that zooms toward the cursor on scroll or pinch and pans by dragging
 * once zoomed. Double-click toggles between fit and a close-up. Clicks that end a
 * drag do not reach the caller, so a drag never closes a surrounding lightbox.
 * Used by chat's ImageLightbox, file-tree's ImageViewer and the code editor's
 * media preview.
 */
export function ZoomableImage({ src, alt, className, imageClassName, onImageClick }: ZoomableImageProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  // Keyed by src so a new image opens at fit size without resetting state from an effect.
  const [stored, setStored] = useState<{ src: string; transform: ZoomTransform }>({ src, transform: IDENTITY });
  const transform = stored.src === src ? stored.transform : IDENTITY;
  const setTransform = useCallback((next: ZoomTransform | ((current: ZoomTransform) => ZoomTransform)) => {
    setStored((previous) => {
      const current = previous.src === src ? previous.transform : IDENTITY;
      return { src, transform: typeof next === 'function' ? next(current) : next };
    });
  }, [src]);
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number; moved: boolean } | null>(null);
  // The fingers on the image, by pointer id; two of them pinch.
  const touchesRef = useRef(new Map<number, { x: number; y: number }>());
  const suppressClickRef = useRef(false);

  const clampToElements = useCallback((next: ZoomTransform): ZoomTransform => {
    const viewport = viewportRef.current;
    const image = imageRef.current;
    if (!viewport || !image) {
      return next;
    }
    // offsetWidth is the laid-out size before the CSS transform is applied.
    return clampPan(next, { width: image.offsetWidth, height: image.offsetHeight }, { width: viewport.clientWidth, height: viewport.clientHeight });
  }, []);

  const pointFromCentre = useCallback((clientX: number, clientY: number) => {
    const rect = viewportRef.current!.getBoundingClientRect();
    return { x: clientX - (rect.left + rect.width / 2), y: clientY - (rect.top + rect.height / 2) };
  }, []);

  // React registers wheel listeners as passive, which cannot preventDefault the page scroll or the browser's pinch zoom.
  useEffect(() => {
    const viewport = viewportRef.current!;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const point = pointFromCentre(event.clientX, event.clientY);
      setTransform((current) => clampToElements(zoomAt(current, current.scale * wheelZoomFactor(event), point)));
    };
    viewport.addEventListener('wheel', handleWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', handleWheel);
  }, [clampToElements, pointFromCentre, setTransform]);

  const zoomed = transform.scale > MIN_SCALE;

  const startDrag = (pointerId: number, clientX: number, clientY: number, moved: boolean) => {
    dragRef.current = { pointerId, startX: clientX, startY: clientY, originX: transform.x, originY: transform.y, moved };
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    // A touch drag ends without a click, so its suppression must not reach the next tap.
    suppressClickRef.current = false;
    if (event.pointerType === 'touch') {
      touchesRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (touchesRef.current.size > 1) {
        dragRef.current = null;
        setDragging(true);
        return;
      }
    }
    if (!zoomed || event.button !== 0) {
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    startDrag(event.pointerId, event.clientX, event.clientY, false);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const touches = touchesRef.current;
    if (touches.has(event.pointerId)) {
      const before = [...touches.values()].map((touch) => pointFromCentre(touch.x, touch.y));
      touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (touches.size === 2) {
        const after = [...touches.values()].map((touch) => pointFromCentre(touch.x, touch.y));
        setTransform((current) => clampToElements(pinchZoom(current, [before[0], before[1]], [after[0], after[1]])));
        return;
      }
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) {
      return;
    }
    drag.moved = true;
    setDragging(true);
    setTransform((current) => clampToElements({ scale: current.scale, x: drag.originX + dx, y: drag.originY + dy }));
  };

  const handlePointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    const touches = touchesRef.current;
    if (touches.delete(event.pointerId) && !dragRef.current) {
      const [remaining] = touches;
      // The finger left after a pinch goes on panning from where it is.
      if (touches.size === 1 && zoomed) startDrag(remaining[0], remaining[1].x, remaining[1].y, true);
      else if (touches.size === 0) setDragging(false);
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    suppressClickRef.current = drag.moved;
    dragRef.current = null;
    setDragging(false);
  };

  const handleClickCapture = (event: MouseEvent<HTMLDivElement>) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      event.stopPropagation();
    }
  };

  const handleDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (zoomed) {
      setTransform(IDENTITY);
      return;
    }
    const point = pointFromCentre(event.clientX, event.clientY);
    setTransform((current) => clampToElements(zoomAt(current, DOUBLE_CLICK_SCALE, point)));
  };

  return (
    <div
      ref={viewportRef}
      className={cn(
        'relative flex touch-none select-none items-center justify-center overflow-hidden',
        zoomed && (dragging ? 'cursor-grabbing' : 'cursor-grab'),
        className,
      )}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onClickCapture={handleClickCapture}
      onDoubleClick={handleDoubleClick}
    >
      <img
        ref={imageRef}
        src={src}
        alt={alt}
        draggable={false}
        onClick={onImageClick}
        style={{ transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})` }}
        className={cn('max-h-full max-w-full object-contain', !dragging && 'transition-transform duration-75 ease-out', imageClassName)}
      />
    </div>
  );
}
