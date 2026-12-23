import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  abortClaudeSDKSession,
  acceptsClaudeSDKLiveTurn,
  closeAllClaudeSDKProcesses,
  listClaudeSDKBackgroundWork,
  queryClaudeSDK,
  releaseClaudeSDKIdleProcess,
  interruptClaudeSDKTurnForSteer,
  interruptClaudeSDKSelfStartedTurn,
  listClaudeSDKSelfStartedTurns,
  cancelClaudeSDKSteer,
  steerClaudeSDKTurn,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { claudeAccounts, claudeBilling } from '@/modules/usage/index.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';
import { waitFor } from '@/shared/tests/wait-for.js';

/**
 * A session's CLI process stays up between turns, whether or not background
 * work is outstanding, and every later turn goes into it as streaming input,
 * the way the CLI takes a new prompt: no interrupt, no new process, MCP
 * servers stay connected and any work keeps running and reporting. Options
 * only a launch can set still start a new process, and closing the chat lets
 * the process go. Driven with a scripted SDK stream through
 * `context.createQuery`, which also records what reaches the CLI's stdin.
 */

const NATIVE_ID = 'native-live-session';

type Scripted = {
  emit: (message: Record<string, unknown>) => void;
  end: () => void;
  released: () => boolean;
  /** Prompt texts the CLI has read from stdin, in order. */
  prompts: string[];
  /** The stdin messages behind `prompts`. */
  stdin: Array<Record<string, unknown>>;
  calls: string[];
  /** When set, `interrupt()` never answers, like a CLI too busy to read its control requests. */
  ignoreInterrupt: boolean;
  /** What `cancelAsyncMessage` answers: false once the CLI has dequeued the message. */
  cancelAccepted: boolean;
};

/**
 * Each query gets its own scripted stream; `emit` feeds the newest one (the
 * process the session is on), `end` ends them all, and `released` watches the
 * first process's stdin — the one held for the background work.
 */
function createScriptedQuery(): { createQuery: NonNullable<ProviderRuntimeContext['createQuery']>; script: Scripted; queries: () => number } {
  type Stream = { queue: Array<Record<string, unknown> | null>; wake: (() => void) | null; released: boolean };
  // The first stream exists before its query does, so a test can script it
  // while the run is still preparing.
  const streams: Stream[] = [{ queue: [], wake: null, released: false }];
  let queries = 0;
  const prompts: string[] = [];
  const stdin: Array<Record<string, unknown>> = [];
  const calls: string[] = [];
  const push = (stream: Stream, message: Record<string, unknown> | null) => {
    stream.queue.push(message);
    const wake = stream.wake;
    stream.wake = null;
    wake?.();
  };

  const script: Scripted = {
    emit: (message) => { push(streams[streams.length - 1]!, message); },
    end: () => { for (const stream of streams) push(stream, null); },
    released: () => Boolean(streams[0]?.released),
    prompts,
    stdin,
    calls,
    ignoreInterrupt: false,
    cancelAccepted: true,
  };

  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt }) => {
    if (queries > 0) {
      streams.push({ queue: [], wake: null, released: false });
    }
    queries += 1;
    const stream = streams[streams.length - 1]!;
    void (async () => {
      for await (const message of prompt) {
        if ('message' in (message as object)) prompts.push(String((message as { message: { content: unknown } }).message.content));
        stdin.push(message as Record<string, unknown>);
      }
      stream.released = true;
    })();

    const iterator = (async function* () {
      for (;;) {
        if (stream.queue.length === 0) {
          await new Promise<void>((resolve) => { stream.wake = resolve; });
          continue;
        }
        const next = stream.queue.shift();
        if (next === null || next === undefined) {
          return;
        }
        yield next;
      }
    })();

    return Object.assign(iterator, {
      interrupt: async () => {
        calls.push('interrupt');
        if (script.ignoreInterrupt) {
          await new Promise(() => {});
        }
      },
      stopTask: async (taskId: string) => { calls.push(`stopTask:${taskId}`); },
      cancelAsyncMessage: async (uuid: string) => {
        calls.push(`cancelAsyncMessage:${uuid}`);
        return script.cancelAccepted;
      },
      setModel: async (model?: string) => { calls.push(`setModel:${model}`); },
      setPermissionMode: async (mode: string) => { calls.push(`setPermissionMode:${mode}`); },
      close: () => { calls.push('close'); },
    });
  };

  return { createQuery, script, queries: () => queries };
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 25); });

const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({
  type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
});
const text = (value: string) => ({
  type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'text', text: value }] },
});
const taskStarted = (taskId: string, toolUseId: string) => ({
  type: 'system', subtype: 'task_started', session_id: NATIVE_ID, task_id: taskId, tool_use_id: toolUseId, description: `Task ${taskId}`, task_type: 'local_agent',
});
const taskNotification = (taskId: string, toolUseId: string, status: string) => ({
  type: 'system', subtype: 'task_notification', session_id: NATIVE_ID, task_id: taskId, tool_use_id: toolUseId, status, summary: `Task ${taskId} ${status}`, output_file: '',
});
const result = () => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'done', duration_ms: 1, num_turns: 1 });
// The CLI's receipt for a stdin message it took (--replay-user-messages).
const replayOf = (stdinMessage: Record<string, unknown> | undefined) => ({
  type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null, isReplay: true,
  uuid: stdinMessage?.uuid, message: stdinMessage?.message,
});
const STEER_ID = '0b5e6a58-6f0a-4c86-9a43-3f4a1b2c9d10';
const userTexts = (writer: Writer) => writer.sent.filter((message) => message.kind === 'text' && message.role === 'user');

type Writer = { sent: NormalizedMessage[]; writer: never; completes: () => NormalizedMessage[] };
const createWriter = (): Writer => {
  const sent: NormalizedMessage[] = [];
  return {
    sent,
    writer: { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null } as never,
    completes: () => sent.filter((message) => message.kind === 'complete'),
  };
};

/**
 * Starts a session whose first turn ends, by default with a background agent
 * still running. Hands the test the pieces to send the next turn with, and
 * winds everything down afterwards.
 */
async function withHeldSession(
  sessionId: string,
  runTest: (context: {
    script: Scripted;
    queries: () => number;
    first: Writer;
    firstRun: Promise<void>;
    send: (command: string, options?: Record<string, unknown>) => { writer: Writer; run: Promise<void> };
  }) => Promise<void>,
  firstOptions: Record<string, unknown> = {},
  { withBackgroundAgent = true }: { withBackgroundAgent?: boolean } = {},
): Promise<void> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-live-turns-'));
  const { createQuery, script, queries } = createScriptedQuery();
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  let providerSessionId: string | null = null;
  const context: ProviderRuntimeContext = {
    // Like the session row: the native id is known once the first turn has it.
    resolveProviderSessionId: () => providerSessionId,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, id) => sessions.normalizeMessage(raw, id),
    isProviderInstalled: async () => true,
    // A raised prompt must never start a real, billed explainer run.
    explainToolCall: async () => null,
    createQuery,
  };

  const first = createWriter();
  const firstRun = queryClaudeSDK('start an agent', { sessionId, cwd, ...firstOptions }, first.writer, context);
  try {
    await settle();
    script.emit(init());
    if (withBackgroundAgent) {
      script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'sleep 60', subagent_type: 'general-purpose', run_in_background: true }));
      script.emit(taskStarted('a1', 'toolu_agent'));
    } else {
      script.emit(text('Hello.'));
    }
    script.emit(result());
    await waitFor(() => first.completes().length === 1);
    providerSessionId = NATIVE_ID;
    assert.equal(script.released(), false, 'the process stays up after the turn');

    await runTest({
      script,
      queries,
      first,
      firstRun,
      send: (command, options = {}) => {
        const writer = createWriter();
        return { writer, run: queryClaudeSDK(command, { sessionId, cwd, ...firstOptions, ...options }, writer.writer, context) };
      },
    });
  } finally {
    script.end();
    await firstRun;
    await rm(cwd, { recursive: true, force: true });
  }
}

test('a turn sent while background work runs goes into the live process', async () => {
  await withHeldSession('app-live-deliver', async ({ script, queries, first, send }) => {
    // The client is told, on the turn's end and in the running list, that the next turn can go in.
    assert.deepEqual(first.completes()[0]?.liveTurn, {
      effort: null, allowedTools: [], disallowedTools: [],
    });
    assert.ok(listClaudeSDKBackgroundWork().find((entry) => entry.sessionId === 'app-live-deliver')?.liveTurn);
    assert.equal(acceptsClaudeSDKLiveTurn('app-live-deliver', {}), true);

    const second = send('how is it going?');
    await waitFor(() => script.prompts.length === 2);
    assert.deepEqual(script.prompts, ['start an agent', 'how is it going?']);
    assert.equal(queries(), 1, 'no new process');
    assert.deepEqual(script.calls, [], 'nothing interrupted or stopped');
    assert.deepEqual(
      listClaudeSDKBackgroundWork().find((entry) => entry.sessionId === 'app-live-deliver')?.tasks.map((task) => task.taskId),
      ['a1'],
      'the agent is still tracked',
    );
    assert.equal(acceptsClaudeSDKLiveTurn('app-live-deliver', {}), false, 'a turn is in flight now');

    // The answer streams to the new turn's writer and completes it.
    script.emit(text('Still sleeping.'));
    script.emit(result());
    await second.run;
    assert.ok(second.writer.sent.some((message) => message.kind === 'text' && message.content === 'Still sleeping.'));
    assert.equal(second.writer.completes().length, 1);
    assert.equal(first.completes().length, 1, 'the first turn is not completed again');
    assert.equal(script.released(), false, 'still held: the agent has not reported');

    // The agent's report reaches the stream; the process stays up after it.
    script.emit(taskNotification('a1', 'toolu_agent', 'completed'));
    script.emit(text('The agent finished.'));
    script.emit(result());
    await waitFor(() => second.writer.sent.some((message) => message.kind === 'text' && message.content === 'The agent finished.'));
    await waitFor(() => second.writer.completes().length > 0, 'the turn has completed');
    assert.equal(second.writer.completes().length, 1);
    assert.equal(script.released(), false);
    assert.equal(acceptsClaudeSDKLiveTurn('app-live-deliver', {}), true);
  });
});

test('a model or permission mode change is applied to the live process', async () => {
  await withHeldSession('app-live-setters', async ({ script, queries, send }) => {
    const second = send('switch', { model: 'opus', permissionMode: 'acceptEdits' });
    await waitFor(() => script.prompts.length === 2);
    assert.equal(queries(), 1);
    assert.deepEqual(script.calls, ['setPermissionMode:acceptEdits', 'setModel:opus']);
    script.emit(result());
    await second.run;
  });
});

test('a turn may allow more tools than the launch, but not fewer, and keep the launch effort', async () => {
  await withHeldSession('app-live-tools', async () => {
    assert.equal(acceptsClaudeSDKLiveTurn('app-live-tools', { toolsSettings: { allowedTools: ['Read', 'Bash(git:*)'], disallowedTools: [] } }), true);
    assert.equal(acceptsClaudeSDKLiveTurn('app-live-tools', { toolsSettings: { allowedTools: [], disallowedTools: [] } }), false);
    assert.equal(acceptsClaudeSDKLiveTurn('app-live-tools', { toolsSettings: { allowedTools: ['Read'], disallowedTools: ['Write'] } }), false);
    assert.equal(acceptsClaudeSDKLiveTurn('app-live-tools', { effort: 'high', toolsSettings: { allowedTools: ['Read'] } }), false);
  }, { toolsSettings: { allowedTools: ['Read'], disallowedTools: [] } });
});

test('any permission mode goes into the live process, plan and bypass included', async () => {
  await withHeldSession('app-live-modes', async () => {
    for (const permissionMode of ['default', 'auto', 'acceptEdits', 'plan', 'bypassPermissions']) {
      assert.equal(acceptsClaudeSDKLiveTurn('app-live-modes', { permissionMode }), true, permissionMode);
    }
    assert.equal(acceptsClaudeSDKLiveTurn('app-live-modes', { toolsSettings: { skipPermissions: true } }), true, 'skip permissions');
  }, { permissionMode: 'plan' });
});

test('a turn that leaves plan mode for bypass switches the live process', async () => {
  await withHeldSession('app-live-bypass', async ({ script, queries, send }) => {
    const second = send('build it', { permissionMode: 'bypassPermissions' });
    await waitFor(() => script.prompts.length === 2);
    assert.equal(queries(), 1, 'no new process');
    assert.deepEqual(script.calls, ['setPermissionMode:bypassPermissions']);
    script.emit(result());
    await second.run;
  }, { permissionMode: 'plan' });
});

test('an option only a launch can set starts a new process, as before', async () => {
  await withHeldSession('app-live-fallback', async ({ script, queries, send }) => {
    const second = send('think harder', { effort: 'high' });
    await waitFor(() => queries() === 2);
    // Its agent stopped, then the process interrupted and let go.
    assert.deepEqual(script.calls, ['stopTask:a1', 'interrupt'], 'the held process is stopped and replaced');
    assert.equal(script.released(), true);
    script.emit(result());
    // A fresh process stays up until its stream ends.
    script.end();
    await second.run;
  });
});

test('an edit resumes partway in a new process', async () => {
  await withHeldSession('app-live-edit', async ({ script, queries, send }) => {
    const second = send('edited', { resumeAnchorId: 'row-1' });
    await waitFor(() => queries() === 2);
    assert.equal(script.prompts.includes('edited'), true, 'the new process reads it, not the held one');
    assert.equal(script.released(), true);
    script.emit(result());
    script.end();
    await second.run;
  });
});

test('an interrupted delivered turn settles on its own result, and work that survives keeps the process', async () => {
  await withHeldSession('app-live-abort', async ({ script, send }) => {
    const second = send('long question');
    await waitFor(() => script.prompts.length === 2);

    assert.equal(await abortClaudeSDKSession('app-live-abort'), true);
    assert.deepEqual(script.calls, ['interrupt']);
    assert.equal(script.released(), false, 'the process stays for the agent');

    // The interrupted turn winds down with a result; the abort already completed it.
    script.emit(result());
    await second.run;
    assert.equal(second.writer.completes().length, 0, 'the chat handler sends the aborted complete, not the runtime');
    assert.equal(script.released(), false);
    assert.equal(acceptsClaudeSDKLiveTurn('app-live-abort', {}), true, 'and it can take the next turn');

    const third = send('another');
    await waitFor(() => script.prompts.length === 3);
    script.emit(result());
    await third.run;
    assert.equal(third.writer.completes().length, 1);
  });
});

test('an interrupt that stops the background work leaves the process up for the next turn', async () => {
  // What the real CLI does: its interrupt stops the running tasks too, then
  // ends the turn with an `error_during_execution` result.
  await withHeldSession('app-live-abort-stops', async ({ script, send }) => {
    const second = send('long question');
    await waitFor(() => script.prompts.length === 2);

    assert.equal(await abortClaudeSDKSession('app-live-abort-stops'), true);
    script.emit(taskNotification('a1', 'toolu_agent', 'stopped'));
    assert.equal(script.released(), false, 'not while the interrupted turn is still winding down');
    script.emit({ ...result(), subtype: 'error_during_execution' });
    await second.run;
    assert.equal(script.released(), false);
    assert.deepEqual(listClaudeSDKBackgroundWork().filter((entry) => entry.sessionId === 'app-live-abort-stops'), []);
    assert.equal(acceptsClaudeSDKLiveTurn('app-live-abort-stops', {}), true);
  });
});

test('a stopped turn the CLI does not end is killed, without a second complete or an error', async () => {
  await withHeldSession('app-live-abort-stuck', async ({ script, queries, send }) => {
    const second = send('long question');
    await waitFor(() => script.prompts.length === 2);

    assert.equal(await abortClaudeSDKSession('app-live-abort-stuck'), true);
    assert.deepEqual(script.calls, ['interrupt']);
    assert.equal(acceptsClaudeSDKLiveTurn('app-live-abort-stuck', {}), false, 'not while the stopped turn may still be killed');

    // The CLI keeps working instead of ending the turn.
    script.emit(text('Still going.'));
    await waitFor(() => script.calls.includes('close'), 'the process is killed', 10_000);
    script.end();
    await second.run;
    assert.equal(second.writer.completes().length, 0, 'the chat handler sends the aborted complete, not the runtime');
    assert.equal(second.writer.sent.some((message) => message.kind === 'error'), false);

    const third = send('another');
    await waitFor(() => queries() === 2, 'the next turn starts a new process');
    script.emit(result());
    script.end();
    await third.run;
    assert.equal(third.writer.completes().length, 1);
  });
});

test('a turn the CLI starts itself is listed and interrupted in place, keeping the process', async () => {
  await withHeldSession('app-self-started', async ({ script }) => {
    const listed = () => listClaudeSDKSelfStartedTurns().filter((turn) => turn.sessionId === 'app-self-started');
    assert.equal(await interruptClaudeSDKSelfStartedTurn('app-self-started'), false, 'nothing to stop between turns');

    // The agent finishes and the CLI starts a turn to report it; the session is busy from the notification on, so it
    // never shows idle before that turn's first output.
    script.emit(taskNotification('a1', 'toolu_agent', 'completed'));
    await waitFor(() => listed().length === 1);
    script.emit(text('The agent finished.'));
    await settle();
    assert.equal(listed().length, 1);

    assert.equal(await interruptClaudeSDKSelfStartedTurn('app-self-started'), true);
    assert.deepEqual(script.calls, ['interrupt']);
    script.emit({ ...result(), subtype: 'error_during_execution' });
    await waitFor(() => listed().length === 0);
    assert.equal(script.released(), false, 'the process stays up');
    assert.equal(acceptsClaudeSDKLiveTurn('app-self-started', {}), true);
  });
});

test('a stop the CLI never acknowledges kills the process at once', async () => {
  await withHeldSession('app-live-abort-deaf', async ({ script, send }) => {
    const second = send('long question');
    await waitFor(() => script.prompts.length === 2);
    script.ignoreInterrupt = true;

    assert.equal(await abortClaudeSDKSession('app-live-abort-deaf'), true);
    assert.deepEqual(script.calls, ['interrupt', 'close']);
    script.end();
    await second.run;
    assert.equal(second.writer.completes().length, 0);
  });
});

test('a stop that arrives while a run is still starting up keeps it from launching', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-live-turns-'));
  const { createQuery, script, queries } = createScriptedQuery();
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  let resumeModelAsked: () => void = () => {};
  const asked = new Promise<void>((resolve) => { resumeModelAsked = resolve; });
  let answerResumeModel: () => void = () => {};
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: () => {
      resumeModelAsked();
      return new Promise((resolve) => { answerResumeModel = () => resolve(undefined); });
    },
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, id) => sessions.normalizeMessage(raw, id),
    isProviderInstalled: async () => true,
    explainToolCall: async () => null,
    createQuery,
  };
  try {
    const writer = createWriter();
    const run = queryClaudeSDK('hello', { sessionId: 'app-stop-starting', cwd }, writer.writer, context);
    await asked;
    assert.equal(await abortClaudeSDKSession('app-stop-starting'), false, 'no process to interrupt yet');
    answerResumeModel();
    await run;
    assert.equal(queries(), 0, 'no process launched');
    assert.equal(writer.completes().length, 0);

    // The stop belongs to that run only: the next one launches.
    const next = createWriter();
    const nextRun = queryClaudeSDK('hello again', { sessionId: 'app-stop-starting', cwd }, next.writer, { ...context, resolveResumeModel: async () => undefined });
    await waitFor(() => queries() === 1);
    script.emit(init());
    script.emit(result());
    script.end();
    await nextRun;
    assert.equal(next.completes().length, 1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('a delivered turn whose work has all reported leaves the process up', async () => {
  await withHeldSession('app-live-release', async ({ script, send }) => {
    const second = send('anything new?');
    await waitFor(() => script.prompts.length === 2);
    script.emit(taskNotification('a1', 'toolu_agent', 'completed'));
    script.emit(text('Yes, it finished.'));
    script.emit(result());
    await second.run;
    await settle();
    assert.equal(script.released(), false);
    assert.ok(second.writer.completes()[0]?.liveTurn, 'the next turn can still go in');
  });
});

test('a turn with no background work leaves the process up, and the next turn goes into it', async () => {
  await withHeldSession('app-live-idle', async ({ script, queries, first, send }) => {
    assert.ok(first.completes()[0]?.liveTurn);
    assert.deepEqual(listClaudeSDKBackgroundWork().filter((entry) => entry.sessionId === 'app-live-idle'), [], 'idle, not busy');

    const second = send('and now?');
    await waitFor(() => script.prompts.length === 2);
    script.emit(text('Now this.'));
    script.emit(result());
    await second.run;
    assert.equal(queries(), 1, 'one process for both turns');
    assert.deepEqual(script.calls, []);
    assert.equal(script.released(), false);
  }, {}, { withBackgroundAgent: false });
});

test('closing the chat lets the idle process go', async () => {
  await withHeldSession('app-live-close', async ({ script, firstRun }) => {
    assert.equal(releaseClaudeSDKIdleProcess('app-live-close'), true);
    await waitFor(() => script.released());
    script.end();
    await firstRun;
    assert.equal(releaseClaudeSDKIdleProcess('app-live-close'), false, 'nothing left to close');
    assert.equal(acceptsClaudeSDKLiveTurn('app-live-close', {}), false);
  }, {}, { withBackgroundAgent: false });
});

test('closing the chat stops its background work before letting the process go', async () => {
  await withHeldSession('app-live-close-work', async ({ script }) => {
    assert.equal(releaseClaudeSDKIdleProcess('app-live-close-work'), true);
    assert.deepEqual(script.calls, ['stopTask:a1']);
    await waitFor(() => script.released());
  });
});

test('closing the chat leaves a turn in flight alone', async () => {
  await withHeldSession('app-live-close-busy', async ({ script, send }) => {
    const second = send('busy');
    await waitFor(() => script.prompts.length === 2);
    assert.equal(releaseClaudeSDKIdleProcess('app-live-close-busy'), false);
    assert.equal(script.released(), false);
    script.emit(result());
    await second.run;
  }, {}, { withBackgroundAgent: false });
});

test('server shutdown closes every session process', async () => {
  await withHeldSession('app-live-shutdown', async ({ script }) => {
    closeAllClaudeSDKProcesses();
    assert.deepEqual(script.calls, ['close']);
    await waitFor(() => script.released());
  }, {}, { withBackgroundAgent: false });
});

test('a message steered into the turn in flight reaches the CLI and the turn completes once', async () => {
  await withHeldSession('app-steer-inline', async ({ script, first, send }) => {
    // The CLI's receipt for the first prompt is not shown a second time.
    script.emit(replayOf(script.stdin[0]));

    const second = send('run the tests');
    await waitFor(() => script.prompts.length === 2);
    assert.equal(await steerClaudeSDKTurn('app-steer-inline', 'only the unit tests', { steerId: STEER_ID }), true);
    await waitFor(() => script.prompts.length === 3);
    assert.match(script.prompts[2] ?? '', /^only the unit tests\n\n<cloudcli_appended>\n.*text reply/s, 'with the ask to answer visibly');
    assert.equal(script.stdin[2]?.priority, 'next', 'taken the way the CLI takes a message typed mid-turn');
    assert.equal(script.stdin[2]?.uuid, STEER_ID, 'the CLI echoes it back under the client\'s id');
    const pending = second.writer.sent.filter((message) => message.kind === 'steer_pending');
    assert.deepEqual(pending.map((message) => [message.steerId, message.content]), [[STEER_ID, 'only the unit tests']]);

    // Taken at the next tool boundary, inside the same turn.
    script.emit(replayOf(script.stdin[1]));
    script.emit(toolUse('toolu_bash', 'Bash', { command: 'npm test' }));
    script.emit(replayOf(script.stdin[2]));
    script.emit(text('Unit tests pass.'));
    script.emit(result());
    await second.run;
    assert.equal(second.writer.completes().length, 1);
    assert.deepEqual(userTexts(first), []);
    // Only the steered message is shown, where the model read it: after the
    // tool call and before the answer it led to.
    const rows = second.writer.sent.filter((message) => message.kind === 'text' || message.kind === 'tool_use');
    assert.deepEqual(rows.map((message) => [message.kind, message.role ?? null, message.content ?? null]), [
      ['tool_use', null, null],
      ['text', 'user', 'only the unit tests'],
      ['text', 'assistant', 'Unit tests pass.'],
    ]);
    assert.equal(userTexts(second.writer)[0]?.steerId, STEER_ID);
    assert.ok(userTexts(second.writer)[0]?.id.startsWith('local_'), 'retired for the transcript row once that loads');
    assert.equal(acceptsClaudeSDKLiveTurn('app-steer-inline', {}), true);
  }, {}, { withBackgroundAgent: false });
});

test('a steered message the turn ended before taking keeps the turn open until it has run', async () => {
  await withHeldSession('app-steer-after', async ({ script, send }) => {
    const second = send('summarise');
    await waitFor(() => script.prompts.length === 2);
    assert.equal(await steerClaudeSDKTurn('app-steer-after', 'in Dutch', { steerId: STEER_ID }), true);
    await waitFor(() => script.prompts.length === 3);

    script.emit(text('Summary.'));
    script.emit(result());
    await settle();
    assert.equal(second.writer.completes().length, 0, 'the CLI runs the steered message next');
    assert.equal(acceptsClaudeSDKLiveTurn('app-steer-after', {}), false);

    script.emit(replayOf(script.stdin[2]));
    script.emit(text('Samenvatting.'));
    script.emit(result());
    await second.run;
    assert.equal(second.writer.completes().length, 1);
    assert.ok(second.writer.sent.some((message) => message.kind === 'text' && message.content === 'Samenvatting.'));
  }, {}, { withBackgroundAgent: false });
});

test('a turn whose steered message the CLI never starts completes after a short wait', async () => {
  await withHeldSession('app-steer-dropped', async ({ script, send }) => {
    const second = send('summarise');
    await waitFor(() => script.prompts.length === 2);
    assert.equal(await steerClaudeSDKTurn('app-steer-dropped', 'in Dutch', { steerId: STEER_ID }), true);
    script.emit(result());
    await settle();
    assert.equal(second.writer.completes().length, 0);
    // The runtime's wait does not keep the process alive; this one does.
    let keepAlive: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([second.run, new Promise((resolve) => { keepAlive = setTimeout(resolve, 10_000); })]);
    clearTimeout(keepAlive);
    assert.equal(second.writer.completes().length, 1);
    assert.equal(acceptsClaudeSDKLiveTurn('app-steer-dropped', {}), true);
  }, {}, { withBackgroundAgent: false });
});

test('nothing is steered into a session with no turn in flight', async () => {
  await withHeldSession('app-steer-idle', async ({ script }) => {
    assert.equal(await steerClaudeSDKTurn('app-steer-idle', 'hello?', { steerId: STEER_ID }), false);
    assert.equal(await steerClaudeSDKTurn('app-steer-unknown', 'hello?', { steerId: STEER_ID }), false);
    await settle();
    assert.equal(script.prompts.length, 1);
  }, {}, { withBackgroundAgent: false });
});

test('sending a pending message now interrupts the step, and the turn runs on with the message', async () => {
  await withHeldSession('app-steer-now', async ({ script, send }) => {
    const second = send('run the slow tests');
    await waitFor(() => script.prompts.length === 2);
    assert.equal(await steerClaudeSDKTurn('app-steer-now', 'stop, run only one', { steerId: STEER_ID }), true);
    await waitFor(() => script.prompts.length === 3);
    assert.equal(await interruptClaudeSDKTurnForSteer('app-steer-now', crypto.randomUUID()), false, 'only for a message that waits');

    assert.equal(await interruptClaudeSDKTurnForSteer('app-steer-now', STEER_ID), true);
    assert.deepEqual(script.calls, ['interrupt']);

    // The interrupted step ends; the CLI then runs the message it kept.
    script.emit({ ...result(), subtype: 'error_during_execution' });
    await settle();
    assert.equal(second.writer.completes().length, 0, 'the turn goes on with the message');
    script.emit(replayOf(script.stdin[2]));
    script.emit(text('Running one.'));
    script.emit(result());
    await second.run;
    assert.equal(second.writer.completes().length, 1);
    assert.deepEqual(userTexts(second.writer).map((message) => message.content), ['stop, run only one']);
    assert.equal(await interruptClaudeSDKTurnForSteer('app-steer-now', STEER_ID), false, 'taken already');
  }, {}, { withBackgroundAgent: false });
});

test('a cancelled pending message is dropped from the CLI, and a held turn completes at once', async () => {
  await withHeldSession('app-steer-cancel', async ({ script, send }) => {
    const second = send('summarise');
    await waitFor(() => script.prompts.length === 2);
    assert.equal(await steerClaudeSDKTurn('app-steer-cancel', 'in Dutch', { steerId: STEER_ID }), true);
    await waitFor(() => script.prompts.length === 3);
    assert.equal(await cancelClaudeSDKSteer('app-steer-cancel', crypto.randomUUID()), false, 'only for a message that waits');

    // The turn's result is held for the waiting message.
    script.emit(text('Summary.'));
    script.emit(result());
    await settle();
    assert.equal(second.writer.completes().length, 0);

    assert.equal(await cancelClaudeSDKSteer('app-steer-cancel', STEER_ID), true);
    assert.deepEqual(script.calls, [`cancelAsyncMessage:${STEER_ID}`]);
    const cancelled = second.writer.sent.filter((message) => message.kind === 'steer_cancelled');
    assert.deepEqual(cancelled.map((message) => message.steerId), [STEER_ID]);
    await second.run;
    assert.equal(second.writer.completes().length, 1);
    assert.deepEqual(userTexts(second.writer), [], 'never shown as sent');
    assert.equal(acceptsClaudeSDKLiveTurn('app-steer-cancel', {}), true);
    assert.equal(await cancelClaudeSDKSteer('app-steer-cancel', STEER_ID), false, 'gone already');
  }, {}, { withBackgroundAgent: false });
});

test('a pending message the CLI already took cannot be cancelled', async () => {
  await withHeldSession('app-steer-cancel-late', async ({ script, send }) => {
    const second = send('summarise');
    await waitFor(() => script.prompts.length === 2);
    assert.equal(await steerClaudeSDKTurn('app-steer-cancel-late', 'in Dutch', { steerId: STEER_ID }), true);
    await waitFor(() => script.prompts.length === 3);

    script.cancelAccepted = false;
    assert.equal(await cancelClaudeSDKSteer('app-steer-cancel-late', STEER_ID), false);
    assert.ok(!second.writer.sent.some((message) => message.kind === 'steer_cancelled'));

    script.emit(replayOf(script.stdin[2]));
    script.emit(text('Samenvatting.'));
    script.emit(result());
    await second.run;
    assert.deepEqual(userTexts(second.writer).map((message) => message.content), ['in Dutch']);
  }, {}, { withBackgroundAgent: false });
});

/** Runs a chat's first turn as `command` with a follow-up instruction, until the turn completes. */
async function runFirstTurnWithFollowUp(
  sessionId: string,
  command: string,
  scriptTurn: (script: Scripted) => Promise<void>,
): Promise<{ script: Scripted; writer: Writer }> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-live-turns-'));
  const { createQuery, script } = createScriptedQuery();
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, id) => sessions.normalizeMessage(raw, id),
    isProviderInstalled: async () => true,
    explainToolCall: async () => null,
    createQuery,
  };
  const writer = createWriter();
  const run = queryClaudeSDK(command, { sessionId, cwd, followUpInstruction: 'Name this chat.' }, writer.writer, context);
  try {
    await settle();
    await scriptTurn(script);
    await waitFor(() => writer.completes().length === 1);
  } finally {
    script.end();
    await run;
    await rm(cwd, { recursive: true, force: true });
  }
  return { script, writer };
}

test('a chat opening with a skill gets its follow-up steered in, unseen, once the skill runs', async () => {
  const { script, writer } = await runFirstTurnWithFollowUp('app-follow-up-skill', '/changefied:timesheet last week', async (script) => {
    await waitFor(() => script.prompts.length === 1);
    script.emit({ ...init(), skills: ['changefied:timesheet'] });
    await settle();
    assert.equal(script.prompts.length, 1, 'nothing goes in before the skill runs');
    script.emit(toolUse('toolu_read', 'Read', { file_path: 'a.txt' }));
    await waitFor(() => script.prompts.length === 2);
    script.emit(replayOf(script.stdin[1]));
    script.emit(text('Done.'));
    script.emit(result());
  });
  assert.equal(script.prompts[0], '/changefied:timesheet last week', 'the command reaches the CLI as typed');
  assert.match(script.prompts[1] ?? '', /^\s*<cloudcli_appended>\nName this chat\.\n<\/cloudcli_appended>$/);
  assert.equal(script.stdin[1]?.priority, 'next');
  assert.deepEqual(userTexts(writer), [], 'never shown as a message');
  assert.ok(!writer.sent.some((message) => message.kind === 'steer_pending'));
});

test('a built-in command gets no follow-up, since it never reaches the model', async () => {
  const { script } = await runFirstTurnWithFollowUp('app-follow-up-builtin', '/compact', async (script) => {
    script.emit({ ...init(), skills: ['changefied:timesheet'] });
    script.emit(text('Compacted.'));
    script.emit(result());
  });
  assert.deepEqual(script.prompts, ['/compact']);
});

test('an idle launch waits between turns with no prompt, and its first turn goes into it', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-live-turns-'));
  const { createQuery, script, queries } = createScriptedQuery();
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, id) => sessions.normalizeMessage(raw, id),
    isProviderInstalled: async () => true,
    explainToolCall: async () => null,
    createQuery,
  };

  const idle = createWriter();
  const idleRun = queryClaudeSDK('', { sessionId: 'app-idle', cwd, startIdle: true }, idle.writer, context);
  try {
    await waitFor(() => idle.completes().length === 1);
    assert.ok(idle.completes()[0]?.liveTurn, 'the composer may send into the process');
    assert.deepEqual(script.prompts, [], 'nothing went to stdin');
    assert.equal(acceptsClaudeSDKLiveTurn('app-idle', {}), true);

    // Startup hooks name a session before any transcript exists; that id is not recorded.
    script.emit({ type: 'system', subtype: 'hook_started', session_id: NATIVE_ID });
    await settle();
    assert.ok(!idle.sent.some((message) => message.kind === 'session_created'));

    const writer = createWriter();
    const firstTurn = queryClaudeSDK('hello', { sessionId: 'app-idle', cwd }, writer.writer, context);
    await waitFor(() => script.prompts.length === 1);
    assert.deepEqual(script.prompts, ['hello']);
    assert.equal(queries(), 1, 'no new process');

    script.emit(init());
    script.emit(text('Hi.'));
    script.emit(result());
    await firstTurn;
    assert.ok(writer.sent.some((message) => message.kind === 'session_created'));
    assert.equal(writer.completes().length, 1);
    assert.equal(idle.completes().length, 1, 'the idle launch is not completed again');
  } finally {
    script.end();
    await idleRun;
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a renewed subscription token reaches the running process, which then takes the next turn", async (t) => {
  let token = 'token-1';
  const listeners = new Set<(id: string, accessToken: string) => void>();
  t.mock.method(claudeBilling, 'resolve', () => ({ mode: 'subscription', account: { id: 'plan', label: 'plan', token } }));
  t.mock.method(claudeAccounts, 'token', () => token);
  t.mock.method(claudeAccounts, 'onTokenChange', (listener: (id: string, accessToken: string) => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  });
  const renew = (id: string, accessToken: string) => { for (const listener of listeners) listener(id, accessToken); };
  const updates = (script: Scripted) => script.stdin.filter((message) => message.type === 'update_environment_variables');

  await withHeldSession('app-live-token', async ({ script, queries, send }) => {
    renew('another-plan', 'other-token');
    token = 'token-2';
    renew('plan', token);
    await waitFor(() => updates(script).length > 0);
    assert.deepEqual(updates(script), [{ type: 'update_environment_variables', variables: { CLAUDE_CODE_OAUTH_TOKEN: 'token-2' } }]);

    const second = send('go on');
    await waitFor(() => script.prompts.includes('go on'));
    assert.equal(queries(), 1, 'no new process for the renewed token');
    script.emit(result());
    await second.run;
  }, {}, { withBackgroundAgent: false });

  assert.equal(listeners.size, 0, 'an ended process stops listening');
});

/** Two subscriptions with a token each; `use` picks the one runs go to and `blocked` the ones at a limit. */
function mockTwoPlans(t: TestContext) {
  const state = { use: 'second', blocked: [] as string[] };
  const interrupted: string[] = [];
  t.mock.method(claudeBilling, 'resolve', () => ({ mode: 'subscription', account: { id: state.use, label: state.use, token: `token-${state.use}` } }));
  t.mock.method(claudeBilling, 'betterAccountAvailable', (id: string) => id === 'second' && state.use === 'first');
  t.mock.method(claudeBilling, 'accountBlocked', (id: string) => state.blocked.includes(id));
  t.mock.method(claudeBilling, 'noteSubscriptionBack', (sessionId: string) => { interrupted.push(sessionId); });
  t.mock.method(claudeAccounts, 'token', (id: string) => `token-${id}`);
  return { state, interrupted };
}
const pushedTokens = (script: Scripted) => script.stdin
  .filter((message) => message.type === 'update_environment_variables')
  .map((message) => (message.variables as Record<string, string>).CLAUDE_CODE_OAUTH_TOKEN);

test('a process with background work moves to a subscription earlier in the order without a restart', async (t) => {
  const { state, interrupted } = mockTwoPlans(t);
  const noted = t.mock.method(claudeBilling, 'noteRateLimit', () => {});
  t.mock.timers.enable({ apis: ['setInterval'] });
  await withHeldSession('app-live-move', async ({ script, queries, send }) => {
    t.mock.timers.tick(60_000);
    await settle();
    assert.deepEqual(pushedTokens(script), [], 'nothing better yet');

    state.use = 'first';
    t.mock.timers.tick(60_000);
    await waitFor(() => pushedTokens(script).length > 0);
    t.mock.timers.tick(60_000);
    await settle();
    assert.deepEqual(pushedTokens(script), ['token-first'], 'moved once');
    assert.deepEqual([interrupted, script.calls], [[], []], 'the running work is not interrupted');

    script.emit({ type: 'rate_limit_event', session_id: NATIVE_ID, rate_limit_info: { status: 'allowed' } });
    await waitFor(() => noted.mock.callCount() === 1);
    assert.equal((noted.mock.calls[0]!.arguments as unknown[])[1], 'first', 'limits now count for the new subscription');

    // Back on the launch's own subscription, the process still has to be handed that token again.
    state.use = 'second';
    const second = send('go on');
    await waitFor(() => script.prompts.includes('go on'));
    assert.deepEqual(pushedTokens(script), ['token-first', 'token-second']);
    assert.equal(queries(), 1);
    script.emit(result());
    await second.run;
  });
});

test('a turn moves a process whose subscription is at its limit instead of ending its background work', async (t) => {
  const { state } = mockTwoPlans(t);
  await withHeldSession('app-live-move-blocked', async ({ script, queries, send }) => {
    state.use = 'first';
    state.blocked = ['second'];
    const second = send('go on');
    await waitFor(() => script.prompts.includes('go on'));
    assert.equal(queries(), 1, 'the agent keeps its process');
    const order = script.stdin.slice(-2).map((message) => message.type);
    assert.deepEqual(order, ['update_environment_variables', 'user'], 'the token goes in before the prompt');
    script.emit(result());
    await second.run;
  });
});

test('an idle process is left on its subscription until its next turn starts a new one', async (t) => {
  const { state } = mockTwoPlans(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  await withHeldSession('app-live-move-idle', async ({ script }) => {
    state.use = 'first';
    t.mock.timers.tick(60_000);
    await settle();
    assert.deepEqual(pushedTokens(script), []);
    assert.equal(acceptsClaudeSDKLiveTurn('app-live-move-idle', {}), true);
  }, {}, { withBackgroundAgent: false });
});
