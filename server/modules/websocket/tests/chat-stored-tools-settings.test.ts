import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { chatToolsService } from '@/modules/chat-tools/index.js';
import { closeConnection, getConnection, initializeDatabase, sessionsDb, userPreferencesDb } from '@/modules/database/index.js';
import { runDetachedChatTurn } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';

/**
 * A turn the server starts on its own (the automatic continue after a usage limit, a scheduled message, resume_chat)
 * has no composer to send the user's tool rules. It runs under the rules stored for the user all the same: otherwise
 * its process ignores the user's denied tools, and every later composer turn, which does carry them, is refused as a
 * live turn of that process.
 */

const USER_ID = 1;
const SESSION_ID = 'stored-tools-session';
const STORED = { allowedTools: ['Read'], disallowedTools: ['Bash(sudo:*)'], skipPermissions: false };

type RunCall = { command: string; options: Record<string, unknown> };

async function withServer(runTest: (runs: RunCall[]) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-stored-tools-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  await chatToolsService.updateSettings({ appendMode: 'off' });
  getConnection().prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)').run(USER_ID, 'tester', 'hash');
  const now = new Date().toISOString();
  sessionsDb.createSession(SESSION_ID, 'claude', tempDirectory, 'Stored tools', now, now, path.join(tempDirectory, 'none.jsonl'));

  const runs: RunCall[] = [];
  try {
    await runTest(runs);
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

const recordingRuntime = (runs: RunCall[]) => ({
  hasRuntime: () => true,
  run: async (_provider: string, command: string, options: Record<string, unknown>) => {
    runs.push({ command, options });
  },
}) as never;

test('a server-started turn runs under the tool rules stored for the user', async () => {
  await withServer(async (runs) => {
    userPreferencesDb.savePreferences(USER_ID, { claudePermissions: STORED });

    const result = await runDetachedChatTurn(
      { sessionId: SESSION_ID, userId: USER_ID, content: 'continue', options: { effort: 'medium', permissionMode: 'auto' } },
      { runtime: recordingRuntime(runs) },
    );

    assert.equal(result.error, null);
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0].options.toolsSettings, STORED);
  });
});

test('tool rules sent with the turn win over the stored ones', async () => {
  await withServer(async (runs) => {
    userPreferencesDb.savePreferences(USER_ID, { claudePermissions: STORED });
    const sent = { allowedTools: ['Edit'], disallowedTools: [], skipPermissions: true };

    await runDetachedChatTurn(
      { sessionId: SESSION_ID, userId: USER_ID, content: 'queued', options: { toolsSettings: sent } },
      { runtime: recordingRuntime(runs) },
    );

    assert.deepEqual(runs[0].options.toolsSettings, sent);
  });
});

test('a user who never set tool rules gets none, as before', async () => {
  await withServer(async (runs) => {
    await runDetachedChatTurn(
      { sessionId: SESSION_ID, userId: USER_ID, content: 'continue', options: {} },
      { runtime: recordingRuntime(runs) },
    );

    assert.equal('toolsSettings' in runs[0].options, false);
  });
});
