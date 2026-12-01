import express from 'express';

import { commentsService } from '@/modules/comments/comments.service.js';
import type { CommentAnchor, CommentThreadStatus } from '@/shared/types.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

function readRequiredString(value: unknown, name: string): string {
  const parsed = typeof value === 'string' ? value.trim() : '';
  if (!parsed) {
    throw new AppError(`${name} is required`, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  return parsed;
}

function readThreadId(value: unknown): number {
  const threadId = Number(value);
  if (!Number.isInteger(threadId) || threadId <= 0) {
    throw new AppError('thread id must be a positive integer', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  return threadId;
}

function readAnchor(value: unknown): CommentAnchor {
  const anchor = (value ?? {}) as Record<string, unknown>;
  if (typeof anchor.exact !== 'string' || !anchor.exact.trim()) {
    throw new AppError('anchor.exact is required', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  return {
    exact: anchor.exact,
    prefix: typeof anchor.prefix === 'string' ? anchor.prefix : '',
    suffix: typeof anchor.suffix === 'string' ? anchor.suffix : '',
  };
}

function readStatus(value: unknown): CommentThreadStatus {
  if (value !== 'open' && value !== 'resolved') {
    throw new AppError('status must be open or resolved', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  return value;
}

/** Review threads on a document, written by the user from the app. */
export const commentsRoutes = express.Router();

commentsRoutes.get('/', asyncHandler(async (req, res) => {
  const threads = commentsService.listThreads(readRequiredString(req.query.kind, 'kind'), readRequiredString(req.query.key, 'key'));
  res.json(createApiSuccessResponse({ threads }));
}));

commentsRoutes.get('/format', asyncHandler(async (req, res) => {
  const text = commentsService.formatForClaude(readRequiredString(req.query.kind, 'kind'), readRequiredString(req.query.key, 'key'), {
    awaitingOnly: req.query.awaitingOnly === 'true',
  });
  res.json(createApiSuccessResponse({ text }));
}));

commentsRoutes.post('/threads', asyncHandler(async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const thread = commentsService.createThread(
    readRequiredString(body.targetKind, 'targetKind'),
    readRequiredString(body.targetKey, 'targetKey'),
    readAnchor(body.anchor),
    readRequiredString(body.body, 'body'),
  );
  res.json(createApiSuccessResponse({ thread }));
}));

commentsRoutes.post('/threads/:id/messages', asyncHandler(async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const thread = commentsService.addMessage(readThreadId(req.params.id), 'user', readRequiredString(body.body, 'body'));
  res.json(createApiSuccessResponse({ thread }));
}));

commentsRoutes.patch('/threads/:id', asyncHandler(async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const thread = commentsService.setStatus(readThreadId(req.params.id), readStatus(body.status));
  res.json(createApiSuccessResponse({ thread }));
}));

commentsRoutes.delete('/threads/:id', asyncHandler(async (req, res) => {
  commentsService.deleteThread(readThreadId(req.params.id));
  res.json(createApiSuccessResponse({ deleted: true }));
}));
