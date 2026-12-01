import { api, readApiJson } from '@/shared/api';
import type { PendingPermissionRequest } from '@/shared/types';

/** Comment target kind of a chat's plan; its key is the chat's session id. */
export const PLAN_COMMENT_TARGET = 'plan';

export function isPlanRequest(request: PendingPermissionRequest): boolean {
  return request.toolName === 'ExitPlanMode' || request.toolName === 'exit_plan_mode';
}

/** The plan threads waiting for Claude (the user wrote last), as text for Claude, or ''. */
export async function readPlanCommentsForClaude(sessionId: string | null): Promise<string> {
  if (!sessionId) return '';
  const payload = await readApiJson<{ data: { text: string } }>(await api.comments.formatForClaude(PLAN_COMMENT_TARGET, sessionId, true));
  return payload.data.text;
}

/** The deny message for a plan the user wants changed: their reply, then the comments still waiting for Claude. */
export function buildPlanRevisionMessage(reply: string, comments: string): string {
  const request = reply.trim()
    || 'The user left comments on the plan. Reply to each thread, then revise the plan and call ExitPlanMode again.';
  return comments ? `${request}\n\n${comments}` : request;
}

/** The message that follows an approved plan: the composer text and the comments waiting for Claude, or '' when neither. */
export function buildPlanApprovalNote(note: string, comments: string): string {
  const parts = [note.trim()];
  if (comments) parts.push(`${comments}\n\nTake these into account while implementing the plan.`);
  return parts.filter(Boolean).join('\n\n');
}
