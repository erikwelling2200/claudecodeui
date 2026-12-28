import express from 'express';
import type { Request } from 'express';

import { chatToolsService } from '@/modules/chat-tools/chat-tools.service.js';
import type { ChatToolsSettings } from '@/shared/types.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

function readSettingsChanges(body: unknown): Partial<ChatToolsSettings> {
  const record = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const changes: Partial<ChatToolsSettings> = {};
  if (record.appendMode !== undefined) changes.appendMode = record.appendMode as ChatToolsSettings['appendMode'];
  if (record.appendText !== undefined) {
    if (typeof record.appendText !== 'string') {
      throw new AppError('appendText must be a string', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    }
    changes.appendText = record.appendText;
  }
  if (record.renameToolEnabled !== undefined) {
    if (typeof record.renameToolEnabled !== 'boolean') {
      throw new AppError('renameToolEnabled must be a boolean', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    }
    changes.renameToolEnabled = record.renameToolEnabled;
  }
  return changes;
}

/** Settings of the chat-tools module and messages the user sends to a chat from outside its composer, behind the app's JWT authentication. */
export const chatToolsRoutes = express.Router();

chatToolsRoutes.get('/settings', asyncHandler(async (_req, res) => {
  res.json(createApiSuccessResponse(chatToolsService.getSettings()));
}));

chatToolsRoutes.put('/settings', asyncHandler(async (req, res) => {
  res.json(createApiSuccessResponse(await chatToolsService.updateSettings(readSettingsChanges(req.body))));
}));

function readRequiredText(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AppError(`${name} is required`, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  return value.trim();
}

chatToolsRoutes.post('/messages', asyncHandler(async (req, res) => {
  const userId = Number((req as Request & { user?: { id?: number | string } }).user?.id);
  if (!Number.isInteger(userId)) {
    throw new AppError('Authenticated user is required.', { code: 'USER_REQUIRED', statusCode: 401 });
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  res.status(202).json(createApiSuccessResponse(await chatToolsService.sendUserMessage(userId, {
    sessionId: readRequiredText(body.sessionId, 'sessionId'),
    content: readRequiredText(body.content, 'content'),
  })));
}));
