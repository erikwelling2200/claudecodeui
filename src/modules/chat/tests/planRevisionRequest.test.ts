import assert from 'node:assert/strict';

import { test } from 'vitest';

import { buildPlanRevisionMessage, parsePlanRevisionRequest } from '@/modules/chat/utils/planReview';

/**
 * A plan sent back for revision is stored as a rejected tool call. The
 * transcript reads it back into the user's reply and the comments that went
 * with it, and leaves real denials to the error row.
 */

const COMMENTS = 'Comments on the plan (reply to each with mcp__cloudcli-chat__reply_to_comment):\n'
  + '[thread 1] on "code 18"\n  user: keep the code the same\n'
  + '[thread 2] on "relay"\n  user: why?';

test('a reply with comments reads back as both', () => {
  const request = parsePlanRevisionRequest(buildPlanRevisionMessage('Drop step 4.', COMMENTS));
  assert.deepEqual(request, { reply: 'Drop step 4.', comments: COMMENTS, commentCount: 2 });
});

test('comments sent on their own show no reply', () => {
  const request = parsePlanRevisionRequest(buildPlanRevisionMessage('', COMMENTS));
  assert.equal(request?.reply, '');
  assert.equal(request?.commentCount, 2);
});

test('a plain reply has no comments', () => {
  assert.deepEqual(parsePlanRevisionRequest('Use the relay only.'), { reply: 'Use the relay only.', comments: '', commentCount: 0 });
});

test('a denial or timeout is not a revision request', () => {
  assert.equal(parsePlanRevisionRequest('User denied tool use'), null);
  assert.equal(parsePlanRevisionRequest('Permission request timed out'), null);
});
