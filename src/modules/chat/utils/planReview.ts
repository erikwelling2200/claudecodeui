import { api, readApiJson } from '@/shared/api';
import type { PendingPermissionRequest } from '@/shared/types';

/** Comment target kind of a chat's plan; its key is the chat's session id. */
export const PLAN_COMMENT_TARGET = 'plan';

export function isPlanTool(toolName: string): boolean {
  return toolName === 'ExitPlanMode' || toolName === 'exit_plan_mode';
}

export function isPlanRequest(request: PendingPermissionRequest): boolean {
  return isPlanTool(request.toolName);
}

/** The plan threads waiting for Claude (the user wrote last), as text for Claude, or ''. */
export async function readPlanCommentsForClaude(sessionId: string | null): Promise<string> {
  if (!sessionId) return '';
  const payload = await readApiJson<{ data: { text: string } }>(await api.comments.formatForClaude(PLAN_COMMENT_TARGET, sessionId, true));
  return payload.data.text;
}

const COMMENTS_ONLY_REVISION_REQUEST =
  'The user left comments on the plan. Reply to each thread, then revise the plan and call ExitPlanMode again.';
// What the plan card's Revise button sent before a revision could carry text.
const LEGACY_REVISION_REQUEST = 'User asked to revise the plan';
// Start of the comment block the server writes for Claude (comments.service.ts, formatForClaude).
const PLAN_COMMENTS_HEADER = 'Comments on the plan (';
// Denials that end a plan without asking for a revision (claude-runtime.provider.ts and the permission timeouts).
const PLAN_DENIALS_WITHOUT_REVISION = ['user denied tool use', 'tool disallowed by settings', 'permission request timed out', 'permission request cancelled'];

export type PlanRevisionRequest = {
  // What the user wrote; '' when they only sent comments.
  reply: string;
  // The comment block as Claude received it, or ''.
  comments: string;
  commentCount: number;
};

/** Reads a rejected plan's tool result back into the revision it asked for, or null when it was not a revision request. */
export function parsePlanRevisionRequest(content: string): PlanRevisionRequest | null {
  const text = content.trim();
  if (!text || PLAN_DENIALS_WITHOUT_REVISION.some((denial) => text.toLowerCase().includes(denial))) return null;
  const headerAt = text.startsWith(PLAN_COMMENTS_HEADER) ? 0 : text.indexOf(`\n\n${PLAN_COMMENTS_HEADER}`);
  const reply = (headerAt < 0 ? text : text.slice(0, headerAt)).trim();
  const comments = headerAt < 0 ? '' : text.slice(headerAt).trim();
  return {
    reply: reply === COMMENTS_ONLY_REVISION_REQUEST || reply === LEGACY_REVISION_REQUEST ? '' : reply,
    comments,
    commentCount: comments.match(/^\[thread \d+\]/gm)?.length ?? 0,
  };
}

/** The deny message for a plan the user wants changed: their reply, then the comments still waiting for Claude. */
export function buildPlanRevisionMessage(reply: string, comments: string): string {
  const request = reply.trim() || COMMENTS_ONLY_REVISION_REQUEST;
  return comments ? `${request}\n\n${comments}` : request;
}

/** The message that follows an approved plan: the composer text and the comments waiting for Claude, or '' when neither. */
export function buildPlanApprovalNote(note: string, comments: string): string {
  const parts = [note.trim()];
  if (comments) parts.push(`${comments}\n\nTake these into account while implementing the plan.`);
  return parts.filter(Boolean).join('\n\n');
}
