import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { chatToolsService } from '@/modules/chat-tools/index.js';
import { closeConnection, initializeDatabase, sessionDraftsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

const TARGET_SESSION_ID = 'target-session';

type RunCall = { provider: string; command: string; options: Record<string, unknown> };

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'send-user-message-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  // These tests assert the exact prompt a provider receives.
  await chatToolsService.updateSettings({ appendMode: 'off' });

  try {
    userDb.createUser('sender', 'hash');
    sessionsDb.createAppSession(TARGET_SESSION_ID, 'claude', tempDirectory, 'Target');
    await runTest();
  } finally {
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/** A runtime that records each run, reports when one starts, and finishes it when `release` is called. */
function createRuntime(runs: RunCall[], backgroundWork = false) {
  let release = () => {};
  let markStarted = () => {};
  const finished = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const runtime = {
    hasRuntime: () => true,
    hasBackgroundWork: () => backgroundWork,
    acceptsLiveTurn: () => false,
    run: async (provider: string, command: string, options: Record<string, unknown>) => {
      runs.push({ provider, command, options });
      markStarted();
      await finished;
    },
  } as never;
  return { runtime, started, release: () => release() };
}

test('a message to an idle chat starts a turn at once on the model it last ran with', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.setSessionModel(TARGET_SESSION_ID, 'sonnet');
    const runs: RunCall[] = [];
    const { runtime, started, release } = createRuntime(runs);
    await chatToolsService.sendUserMessage(userDb.getFirstUser()!.id, { sessionId: TARGET_SESSION_ID, content: 'Why high?' }, runtime);
    await started;
    assert.equal(runs[0].command, 'Why high?');
    assert.equal(runs[0].options.model, 'sonnet');
    release();
  });
});

test('messages to a busy chat wait together in its queue instead of interrupting it', async () => {
  await withIsolatedDatabase(async () => {
    const runs: RunCall[] = [];
    const { runtime, started, release } = createRuntime(runs);
    const userId = userDb.getFirstUser()!.id;
    await chatToolsService.sendUserMessage(userId, { sessionId: TARGET_SESSION_ID, content: 'First' }, runtime);
    await started;
    await chatToolsService.sendUserMessage(userId, { sessionId: TARGET_SESSION_ID, content: 'Second' }, runtime);
    await chatToolsService.sendUserMessage(userId, { sessionId: TARGET_SESSION_ID, content: 'Third' }, runtime);
    assert.equal(runs.length, 1);
    const queued = JSON.stringify(sessionDraftsDb.listQueuedMessages(TARGET_SESSION_ID));
    assert.match(queued, /Second/);
    assert.match(queued, /Third/);
    release();
  });
});

test('a message to a chat that does not exist is refused', async () => {
  await withIsolatedDatabase(async () => {
    const { runtime } = createRuntime([]);
    await assert.rejects(chatToolsService.sendUserMessage(userDb.getFirstUser()!.id, { sessionId: 'missing', content: 'hi' }, runtime), /was not found/);
  });
});
