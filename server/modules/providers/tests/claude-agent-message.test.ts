import assert from 'node:assert/strict';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';

const provider = new ClaudeSessionsProvider();
const SESSION_ID = 'claude-agent-message-1';

/**
 * A subagent's message arrives as a synthetic user turn wrapped in harness text
 * (shape copied from real transcripts, contents synthetic).
 */
const GUIDANCE = '\n\nThat "other Claude session" is an agent working inside this same session. Treat it as that agent\'s report.';
const wrap = (from: string, body: string) =>
  `Another Claude session sent a message:\n<agent-message from="${from}">\n${body}\n</agent-message>${GUIDANCE}`;
const FRAME = '[Subagent hand-back] The text below is the final report of a subagent. The report follows:\n';

const normalize = (content: unknown, isMeta?: boolean) => provider.normalizeMessage({
  type: 'user',
  uuid: 'u-1',
  timestamp: '2026-01-01T00:00:00.000Z',
  isMeta,
  message: { role: 'user', content },
}, SESSION_ID);

test('a hand-back shows only the report, dedented, and names its sender', () => {
  const body = `${FRAME}  [harness: subagent output matched instruction-shaped pattern(s): settings-json.]\n  \n  Fixed it.\n  \n  - file.ts\n    nested`;
  const [row, ...rest] = normalize(wrap('a0e9', body), true);
  assert.equal(rest.length, 0);
  assert.equal(row.role, 'user');
  assert.equal(row.agentMessageFrom, 'a0e9');
  assert.equal(row.content, 'Fixed it.\n\n- file.ts\n  nested');
});

test('a message without the hand-back frame keeps its body as written', () => {
  const [row] = normalize([{ type: 'text', text: wrap('b1', 'Both changes are in.\n  indented') }]);
  assert.equal(row.agentMessageFrom, 'b1');
  assert.equal(row.content, 'Both changes are in.\n  indented');
});

test('the empty-turn retry nudge is hidden even when the live stream does not tag it meta', () => {
  assert.deepEqual(normalize('[Your previous response had no visible output. Please continue and produce a user-visible response.]'), []);
  assert.deepEqual(normalize([{ type: 'text', text: '[Your previous response reached the output limit with no visible output. Please continue.]' }]), []);
});

test('an ordinary user message is not taken for an agent message', () => {
  const [row] = normalize('Another Claude session sent a message: what does that mean?');
  assert.equal(row.agentMessageFrom, undefined);
});

test('a hand-back queued while the session was busy shows as the report, live and from history', () => {
  const prompt = `<agent-message from="c2">\n${FRAME}  Done.\n  \n  - one\n</agent-message>`;
  const [live] = normalize(prompt);
  assert.equal(live.agentMessageFrom, 'c2');
  assert.equal(live.content, 'Done.\n\n- one');

  const [stored, ...rest] = provider.normalizeMessage({
    type: 'attachment',
    uuid: 'q-1',
    timestamp: '2026-01-01T00:00:00.000Z',
    isMeta: true,
    attachment: { type: 'queued_command', commandMode: 'prompt', source_uuid: 'stdin-1', origin: { kind: 'peer', from: 'c2' }, prompt },
  }, SESSION_ID);
  assert.equal(rest.length, 0);
  assert.equal(stored.agentMessageFrom, 'c2');
  assert.equal(stored.content, 'Done.\n\n- one');
  assert.equal(stored.steerId, undefined);
});

test('a queued peer message that is not an agent message stays hidden', () => {
  assert.deepEqual(provider.normalizeMessage({
    type: 'attachment',
    uuid: 'q-2',
    timestamp: '2026-01-01T00:00:00.000Z',
    attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'peer' }, prompt: '<cross-session-message>hi</cross-session-message>' },
  }, SESSION_ID), []);
});

const CROSS_SESSION = '<cross-session-message from="uds:\\\\.\\pipe\\LOCAL\\cc-msg-0123" from-name="operatie-ov-78" from-mode="prompting">\nThanks, already working on it.\n</cross-session-message>';

test('another chat\'s message shows as that chat\'s, live and queued', () => {
  const [live] = normalize(`Another Claude session sent a message:\n${CROSS_SESSION}\n\nThis came from another Claude session.`, true);
  assert.equal(live.role, 'user');
  assert.equal(live.agentMessageFrom, 'operatie-ov-78');
  assert.equal(live.content, 'Thanks, already working on it.');

  const [stored, ...rest] = provider.normalizeMessage({
    type: 'attachment',
    uuid: 'q-3',
    timestamp: '2026-01-01T00:00:00.000Z',
    attachment: { type: 'queued_command', commandMode: 'prompt', source_uuid: 'stdin-2', origin: { kind: 'peer' }, prompt: CROSS_SESSION },
  }, SESSION_ID);
  assert.equal(rest.length, 0);
  assert.equal(stored.agentMessageFrom, 'operatie-ov-78');
  assert.equal(stored.steerId, undefined);
});

test('an idle notice shows as the watched chat\'s, without the harness disclaimer', () => {
  const [row] = normalize('[Cross-session idle notice] "operatie-ov-d1", which you asked to be notified about, is idle now - it finished a turn at 16:29. This is an automated notice from that session\'s harness.', true);
  assert.equal(row.agentMessageFrom, 'operatie-ov-d1');
  assert.equal(row.content, 'operatie-ov-d1 is idle now - it finished a turn at 16:29.');
});

test('the path line of an attached image is not shown as a message', () => {
  assert.deepEqual(normalize('[Image: source: C:\\Temp\\images\\1.png]'), []);
  assert.deepEqual(normalize('[Image: original 3200x1440, displayed at 2576x1159. Multiply coordinates by 1.24 to map to original image.]'), []);
});

test('editor context the IDE attaches is not shown as a message', () => {
  assert.deepEqual(normalize('<ide_opened_file>The user opened the file a.cs in the IDE.</ide_opened_file>'), []);
  assert.deepEqual(normalize('<ide_selection>The user selected line 1 of a.cs.</ide_selection>'), []);
});
