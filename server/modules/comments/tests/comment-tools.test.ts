import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import { chatToolsMcpRoutes, chatToolsService } from '@/modules/chat-tools/index.js';
import { commentsService } from '@/modules/comments/index.js';
import { closeConnection, initializeDatabase } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

const SESSION_ID = 'comment-tools-caller';

/** Runs the MCP routes on an ephemeral port over a fresh database, the way the server mounts them. */
async function withMcpServer(run: (baseUrl: string) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'comment-tools-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  const app = express().use(express.json()).use('/api/chat-tools-mcp', chatToolsMcpRoutes);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = error instanceof AppError ? error.statusCode : 500;
    res.status(status).json({ success: false, error: { message: error instanceof Error ? error.message : String(error) } });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await fs.rm(tempDirectory, { recursive: true, force: true });
  }
}

async function callTool(baseUrl: string, tool: string, body: Record<string, unknown>): Promise<{ status: number; data: any }> {
  const response = await fetch(`${baseUrl}/api/chat-tools-mcp/tools/${tool}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${chatToolsService.getMcpToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: SESSION_ID, ...body }),
  });
  return { status: response.status, data: await response.json() };
}

const anchor = (exact: string) => ({ exact, prefix: '', suffix: '' });

test('Claude reads the plan comments, replies, and only threads waiting for it are sent again', async () => {
  await withMcpServer(async (baseUrl) => {
    const first = commentsService.createThread('plan', SESSION_ID, anchor('Add a table'), 'Why a new table?');
    const second = commentsService.createThread('plan', SESSION_ID, anchor('Build the client'), 'Also rebuild dist.');
    commentsService.createThread('plan', 'another-chat', anchor('Elsewhere'), 'Not this chat.');

    const listed = await callTool(baseUrl, 'get_comments', {});
    assert.match(listed.data.data.text, new RegExp(`\\[thread ${first.id}\\] on "Add a table"\\n  user: Why a new table\\?`));
    assert.match(listed.data.data.text, /Also rebuild dist\./);
    assert.doesNotMatch(listed.data.data.text, /Not this chat/);

    const replied = await callTool(baseUrl, 'reply_to_comment', { threadId: first.id, body: 'It keeps threads apart from messages.' });
    assert.equal(replied.status, 200);
    assert.deepEqual(commentsService.listThreads('plan', SESSION_ID)[0].messages.map((message) => message.author), ['user', 'claude']);

    // Answered by Claude, so no longer waiting; the other thread still is.
    const awaiting = commentsService.formatForClaude('plan', SESSION_ID, { awaitingOnly: true });
    assert.doesNotMatch(awaiting, /Why a new table/);
    assert.match(awaiting, new RegExp(`\\[thread ${second.id}\\]`));

    // A resolved thread is not sent, and the user commenting again reopens it.
    commentsService.setStatus(second.id, 'resolved');
    assert.equal(commentsService.formatForClaude('plan', SESSION_ID, { awaitingOnly: true }), '');
    assert.equal(commentsService.addMessage(second.id, 'user', 'One more thing.').status, 'open');
  });
});

test('a reply to a thread that does not exist is refused', async () => {
  await withMcpServer(async (baseUrl) => {
    const replied = await callTool(baseUrl, 'reply_to_comment', { threadId: 999, body: 'Hello' });
    assert.equal(replied.status, 404);
    assert.match(replied.data.error.message, /999 does not exist/);
  });
});
