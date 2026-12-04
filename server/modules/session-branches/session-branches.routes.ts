import express from 'express';

import { getSessionBranches } from '@/modules/session-branches/services/session-branches.service.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

function readSessionId(value: unknown): string {
  const sessionId = typeof value === 'string' ? value.trim() : '';
  if (!sessionId) {
    throw new AppError('session is required', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  return sessionId;
}

/** Session-branches router, mounted by the server entrypoint at `/api/session-branches`: per repository, the branch a chat last changed. */
export const sessionBranchesRoutes = express.Router();

sessionBranchesRoutes.get('/', asyncHandler(async (req, res) => {
  res.json(createApiSuccessResponse({ branches: getSessionBranches(readSessionId(req.query.session)) }));
}));
