import { CACHE_TTL_MS, cacheExpiresAt } from '@/modules/cache-keepalive/index.js';
import { scheduledMessagesDb, sessionsDb } from '@/modules/database/index.js';
import type { ScheduledMessageRow, ScheduledMessageTrigger } from '@/modules/database/index.js';
import { readUsageLimits } from '@/modules/usage/index.js';
import { WS_OPEN_STATE, chatRunRegistry, connectedClients } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';

/** How far ahead a message may be scheduled. Beyond this it is almost certainly a mistake. */
const MAX_SCHEDULE_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;
const MAX_CONTENT_LENGTH = 100_000;
/** A cache-expiry message goes this long before the cache runs out, so its turn still reads it. */
export const CACHE_EXPIRY_LEAD_MS = 2 * 60_000;
/** A usage-reset message waits this long past the reported reset, so it lands in the new window. */
const USAGE_RESET_GRACE_MS = 60_000;
const TRIGGERS: ScheduledMessageTrigger[] = ['time', 'cache_expiry', 'usage_reset'];

export type ScheduledMessage = {
  id: string;
  sessionId: string;
  content: string;
  options: Record<string, unknown>;
  scheduledFor: string;
  trigger: ScheduledMessageTrigger;
  status: ScheduledMessageRow['status'];
  failureReason: string | null;
  createdAt: string;
};

function readOptions(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    // A corrupt options blob must not stop the message from being sent.
    return {};
  }
}

/**
 * Tells every open chat socket that one session's scheduled messages changed,
 * so a composer showing that session's banner reads the list again.
 *
 * Called on every change: scheduled, cancelled, sent and failed. Without it the
 * banner was only read when the session was opened, so a message the
 * dispatcher had sent stayed on screen as still scheduled until a reload, and
 * so did one scheduled or cancelled in another tab or on another device.
 *
 * The frame names the session and nothing else. Each client reads the list
 * again through the authenticated per-user GET, so no message content travels
 * over the broadcast, and a client showing another session ignores it.
 *
 * Exported for this module's dispatcher, which sends and fails messages from a
 * timer with no request to answer. Never throws: the dispatcher calls it right
 * after claiming messages it still has to send.
 */
export function announceScheduledMessagesChanged(sessionId: string): void {
  const frame = JSON.stringify({
    kind: 'scheduled_messages_changed',
    sessionId,
    timestamp: new Date().toISOString(),
  });

  connectedClients.forEach((client) => {
    if (client.readyState !== WS_OPEN_STATE) {
      return;
    }
    try {
      client.send(frame);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ScheduledMessages] Failed to announce a change', { sessionId, error: message });
    }
  });
}

export function toScheduledMessage(row: ScheduledMessageRow): ScheduledMessage {
  return {
    id: row.id,
    sessionId: row.session_id,
    content: row.content,
    options: readOptions(row.options),
    scheduledFor: row.scheduled_for,
    trigger: row.trigger_kind,
    status: row.status,
    failureReason: row.failure_reason,
    createdAt: row.created_at,
  };
}

/**
 * When a cache-expiry message goes: two minutes before the chat's cache runs out. A turn still running counts as
 * touching the cache now; the dispatcher moves the message again once that turn settles.
 */
export function cacheExpirySendTime(sessionId: string, now = Date.now()): Date | null {
  const expiresAt = chatRunRegistry.isProcessing(sessionId) ? now + CACHE_TTL_MS : cacheExpiresAt(sessionId);
  if (expiresAt === null || expiresAt - CACHE_EXPIRY_LEAD_MS <= now) return null;
  return new Date(expiresAt - CACHE_EXPIRY_LEAD_MS);
}

/** When a usage-reset message goes: just after the plan's current session window resets. */
export function usageResetSendTime(now = Date.now()): Date | null {
  const resetsAt = readUsageLimits().find((limit) => limit.kind === 'session')?.resetsAt ?? 0;
  return resetsAt > now ? new Date(resetsAt + USAGE_RESET_GRACE_MS) : null;
}

function resolveSendTime(sessionId: string, trigger: ScheduledMessageTrigger, scheduledFor: string | undefined): Date {
  if (trigger === 'cache_expiry') {
    const at = cacheExpirySendTime(sessionId);
    if (!at) {
      throw new AppError('This chat has no cache that expires more than two minutes from now.', {
        code: 'NO_CACHE_EXPIRY',
        statusCode: 409,
      });
    }
    return at;
  }
  if (trigger === 'usage_reset') {
    const at = usageResetSendTime();
    if (!at) {
      throw new AppError('No upcoming session usage reset is known.', {
        code: 'NO_USAGE_RESET',
        statusCode: 409,
      });
    }
    return at;
  }

  const at = new Date(scheduledFor ?? '');
  if (Number.isNaN(at.getTime())) {
    throw new AppError('scheduledFor must be an ISO timestamp.', {
      code: 'INVALID_SCHEDULE_TIME',
      statusCode: 400,
    });
  }
  return at;
}

export const scheduledMessagesService = {
  /**
   * Records a message to send to a session later.
   *
   * The time is taken as an absolute instant, so the schedule does not move if
   * the user changes time zone — or schedules from a phone and is on a laptop
   * when it fires. A `trigger` other than `time` ignores `scheduledFor` and
   * works the time out on the server.
   */
  schedule(input: {
    userId: number;
    sessionId: string;
    content: string;
    options?: unknown;
    scheduledFor?: string;
    trigger?: string;
  }): ScheduledMessage {
    const content = input.content.trim();
    if (!content) {
      throw new AppError('A scheduled message needs some text.', {
        code: 'CONTENT_REQUIRED',
        statusCode: 400,
      });
    }
    if (content.length > MAX_CONTENT_LENGTH) {
      throw new AppError('That message is too long to schedule.', {
        code: 'CONTENT_TOO_LONG',
        statusCode: 400,
      });
    }

    if (!sessionsDb.getSessionById(input.sessionId)) {
      throw new AppError(`Session "${input.sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const trigger = (input.trigger ?? 'time') as ScheduledMessageTrigger;
    if (!TRIGGERS.includes(trigger)) {
      throw new AppError(`Unknown trigger "${input.trigger}".`, {
        code: 'INVALID_SCHEDULE_TRIGGER',
        statusCode: 400,
      });
    }

    const scheduledFor = resolveSendTime(input.sessionId, trigger, input.scheduledFor);
    if (scheduledFor.getTime() - Date.now() > MAX_SCHEDULE_AHEAD_MS) {
      throw new AppError('That is too far in the future to schedule.', {
        code: 'SCHEDULE_TOO_FAR_AHEAD',
        statusCode: 400,
      });
    }

    const scheduled = toScheduledMessage(scheduledMessagesDb.create({
      userId: input.userId,
      sessionId: input.sessionId,
      content,
      options: input.options ?? {},
      scheduledFor,
      trigger,
    }));
    announceScheduledMessagesChanged(scheduled.sessionId);
    return scheduled;
  },

  listForSession(userId: number, sessionId: string): ScheduledMessage[] {
    return scheduledMessagesDb.listForSession(userId, sessionId).map(toScheduledMessage);
  },

  /** When each trigger would send right now, for the composer's menu; null where it cannot be used. */
  triggerTimes(sessionId: string): { cacheExpiry: string | null; usageReset: string | null } {
    return {
      cacheExpiry: cacheExpirySendTime(sessionId)?.toISOString() ?? null,
      usageReset: usageResetSendTime()?.toISOString() ?? null,
    };
  },

  listPending(userId: number): ScheduledMessage[] {
    return scheduledMessagesDb.listPendingForUser(userId).map(toScheduledMessage);
  },

  /** Cancels a pending message, or dismisses a failed one. */
  cancel(userId: number, id: string): void {
    const sessionId = scheduledMessagesDb.cancel(userId, id);
    if (!sessionId) {
      throw new AppError('That message has already been sent or cancelled.', {
        code: 'SCHEDULED_MESSAGE_NOT_PENDING',
        statusCode: 409,
      });
    }
    announceScheduledMessagesChanged(sessionId);
  },
};
