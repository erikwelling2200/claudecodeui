import assert from 'node:assert/strict';

import { test } from 'vitest';

import { clampPan, pinchZoom, wheelZoomFactor, zoomAt } from '@/shared/ui/zoomTransform';

const viewport = { width: 800, height: 600 };
const image = { width: 400, height: 300 };

test('zoomAt keeps the pixel under the cursor in place', () => {
  const cursor = { x: 100, y: -50 };
  const start = { scale: 1, x: 0, y: 0 };
  const next = zoomAt(start, 3, cursor);

  // The image-local point under the cursor is (cursor - translate) / scale; it must not move.
  assert.deepEqual({ x: (cursor.x - start.x) / start.scale, y: (cursor.y - start.y) / start.scale }, { x: (cursor.x - next.x) / next.scale, y: (cursor.y - next.y) / next.scale });
});

test('zoomAt clamps the scale to the fit size and the maximum', () => {
  assert.equal(zoomAt({ scale: 2, x: 0, y: 0 }, 0.1, { x: 0, y: 0 }).scale, 1);
  assert.equal(zoomAt({ scale: 2, x: 0, y: 0 }, 999, { x: 0, y: 0 }).scale, 20);
});

test('clampPan snaps back to centre at fit size', () => {
  assert.deepEqual(clampPan({ scale: 1, x: 120, y: -40 }, image, viewport), { scale: 1, x: 0, y: 0 });
});

test('clampPan keeps a zoomed image covering the viewport', () => {
  // 4x makes the image 1600x1200, so it may shift at most (1600-800)/2 and (1200-600)/2.
  assert.deepEqual(clampPan({ scale: 4, x: 5000, y: -5000 }, image, viewport), { scale: 4, x: 400, y: -300 });
});

test('clampPan keeps a still-small image inside the viewport', () => {
  // 1.5x makes the image 600x450, leaving (800-600)/2 and (600-450)/2 of room.
  assert.deepEqual(clampPan({ scale: 1.5, x: -500, y: 500 }, image, viewport), { scale: 1.5, x: -100, y: 75 });
});

test('a touchpad pinch zooms much faster per pixel than the wheel, a ctrl+wheel notch does not jump', () => {
  assert.ok(Math.abs(wheelZoomFactor({ deltaY: -10, ctrlKey: true }) - Math.exp(0.1)) < 1e-9);
  assert.equal(wheelZoomFactor({ deltaY: -100, ctrlKey: true }), wheelZoomFactor({ deltaY: -100, ctrlKey: false }));
});

test('pinchZoom scales by the finger spread and follows their midpoint', () => {
  const next = pinchZoom({ scale: 1, x: 0, y: 0 }, [{ x: -50, y: 0 }, { x: 50, y: 0 }], [{ x: -90, y: 20 }, { x: 110, y: 20 }]);
  assert.deepEqual(next, { scale: 2, x: 10, y: 20 });
});
