import assert from 'node:assert/strict';
import test from 'node:test';

import { createFetchWithDeadline } from '../fetch-with-deadline.js';

test('a complete answer is passed on', async () => {
  const fetch = createFetchWithDeadline(async () => new Response('{"a":1}', { status: 201, headers: { 'x-test': 'yes' } }), 1000);
  const response = await fetch('https://example.test');
  assert.deepEqual([response.status, response.headers.get('x-test'), await response.json()], [201, 'yes', { a: 1 }]);
});

test('a request that never settles, even when aborted, is rejected at the deadline', async () => {
  const fetch = createFetchWithDeadline(() => new Promise<Response>(() => undefined), 20);
  await assert.rejects(fetch('https://example.test'), /No complete answer/);
});

test('a body that never finishes is rejected at the deadline', async () => {
  const fetch = createFetchWithDeadline(async () => new Response(new ReadableStream({})), 20);
  await assert.rejects(fetch('https://example.test'), /No complete answer/);
});

test('an answer without a body is passed on', async () => {
  const fetch = createFetchWithDeadline(async () => new Response(null, { status: 204 }), 1000);
  assert.equal((await fetch('https://example.test')).status, 204);
});
