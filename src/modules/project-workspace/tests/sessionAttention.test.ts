import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { test } from 'vitest';

import { useSessionAttention } from '@/modules/project-workspace/hooks/useSessionAttention';
import type { PendingPromptMap } from '@/shared/types';

const SESSION = 'session-1';

const setup = (initial: Array<[string, string]> = []) => {
  const { result, rerender } = renderHook(({ polled }: { polled: PendingPromptMap }) => useSessionAttention(polled), {
    initialProps: { polled: new Map(initial) as PendingPromptMap },
  });
  return {
    poll: (prompts: Array<[string, string]>) => rerender({ polled: new Map(prompts) }),
    emit: (kind: string, requestId?: string) => act(() => result.current.handleAttentionEvent(SESSION, { kind, requestId })),
    waiting: () => result.current.attentionSessionIds.has(SESSION),
  };
};

test('a prompt only the poll knows about flags the session until the poll drops it', () => {
  const { poll, waiting } = setup();
  assert.equal(waiting(), false);
  poll([['r1', SESSION]]);
  assert.equal(waiting(), true);
  poll([]);
  assert.equal(waiting(), false);
});

test('answering one of several prompts keeps the session flagged', () => {
  const { emit, waiting } = setup();
  emit('permission_request', 'r1');
  emit('permission_request', 'r2');
  emit('permission_resolved', 'r1');
  assert.equal(waiting(), true);
  emit('permission_cancelled', 'r2');
  assert.equal(waiting(), false);
});

test('an answered prompt is not flagged again by a poll that still lists it', () => {
  const { poll, emit, waiting } = setup([['r1', SESSION]]);
  emit('permission_resolved', 'r1');
  poll([['r1', SESSION]]);
  assert.equal(waiting(), false);
});

test('a poll sent before the prompt arrived does not clear it', () => {
  const { poll, emit, waiting } = setup([['other', 'session-2']]);
  emit('permission_request', 'r1');
  poll([]);
  assert.equal(waiting(), true);
});

test('a turn ending keeps the prompt of a background agent the server still lists', () => {
  const { poll, emit, waiting } = setup([['r1', SESSION]]);
  emit('complete');
  assert.equal(waiting(), true);
  poll([]);
  assert.equal(waiting(), false);
});
