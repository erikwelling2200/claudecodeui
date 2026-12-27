import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { useCloseOnBack } from '@/shared/hooks/useCloseOnBack';

const depth = () => window.history.state?.files ?? 0;

const goBack = async () => {
  await act(async () => {
    const popped = new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }));
    window.history.back();
    await popped;
  });
};

const renderBack = (openCount: number, onBack: () => boolean) => renderHook(
  ({ count }) => useCloseOnBack({ stateKey: 'files', openCount: count, onBack }),
  { initialProps: { count: openCount } },
);

beforeEach(() => window.history.pushState({ idx: 3 }, ''));

test('back closes one open item at a time and keeps the router state', async () => {
  const onBack = vi.fn(() => true);
  const { rerender } = renderBack(2, onBack);
  assert.deepEqual(window.history.state, { idx: 3, files: 2 });

  await goBack();
  assert.equal(onBack.mock.calls.length, 1);
  rerender({ count: 1 });
  assert.equal(depth(), 1);

  await goBack();
  assert.equal(onBack.mock.calls.length, 2);
  rerender({ count: 0 });
  assert.deepEqual(window.history.state, { idx: 3 });
});

test('closing another way takes the history entry away without closing anything more', async () => {
  const onBack = vi.fn(() => true);
  const { rerender } = renderBack(1, onBack);
  rerender({ count: 0 });
  await waitFor(() => assert.equal(depth(), 0));
  assert.equal(onBack.mock.calls.length, 0);
});

test('an item that stays open keeps its history entry', async () => {
  renderBack(1, () => false);
  await goBack();
  assert.equal(depth(), 1);
});
