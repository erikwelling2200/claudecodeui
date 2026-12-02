import assert from 'node:assert/strict';
import test from 'node:test';

import { buildAgentSessionEnv, setAgentParentSessionResolver } from '@/shared/utils.js';

const parents: Record<string, string> = { thread: 'parent' };
setAgentParentSessionResolver(sessionId => parents[sessionId] ?? null);

test('a top-level chat is its own family', () => {
  const env = buildAgentSessionEnv('parent');
  assert.equal(env.CLOUDCLI_SESSION_ID, 'parent');
  assert.equal(env.CLOUDCLI_CHAT_FAMILY, 'parent');
});

test('a thread carries the family of the chat it is a thread of', () => {
  const env = buildAgentSessionEnv('thread');
  assert.equal(env.CLOUDCLI_SESSION_ID, 'thread');
  assert.equal(env.CLOUDCLI_CHAT_FAMILY, 'parent');
});

test('no app session id adds nothing', () => {
  assert.deepEqual(buildAgentSessionEnv(undefined), {});
});
