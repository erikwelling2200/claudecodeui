import { useCallback, useSyncExternalStore } from 'react';

import type { SessionPrompt } from '@/shared/types';
import {
  readUserPreference,
  refreshUserPreference,
  subscribeToUserPreferences,
  writeUserPreference,
} from '@/shared/userSettings';

/**
 * Messages the user pinned in a chat, listed in the sidebar beside it. Stored as the `pinnedMessages` user preference,
 * a map from session id to that chat's pins, so they follow the user from one device to another. A pin is identified by
 * its message's timestamp, which is also what the sidebar's jump back to it resolves.
 */

// The sidebar shows three lines of a pin, so a long reply needs only its start stored.
const MAX_PIN_TEXT_LENGTH = 2000;
const EMPTY: SessionPrompt[] = [];

type PinsBySession = Record<string, SessionPrompt[]>;

function readAllPins(): PinsBySession {
  return readUserPreference<PinsBySession>('pinnedMessages', {});
}

export function readPinnedMessages(sessionId: string): SessionPrompt[] {
  return readAllPins()[sessionId] ?? EMPTY;
}

function writePinnedMessages(sessionId: string, pins: SessionPrompt[]) {
  const all = { ...readAllPins(), [sessionId]: pins };
  if (!pins.length) delete all[sessionId];
  writeUserPreference('pinnedMessages', all);
}

/** Pins the message, or unpins it when a pin with the same timestamp exists. Pins stay in transcript order. */
export function togglePinnedMessage(sessionId: string, message: SessionPrompt) {
  const pins = readPinnedMessages(sessionId);
  if (pins.some((pin) => pin.timestamp === message.timestamp)) {
    writePinnedMessages(sessionId, pins.filter((pin) => pin.timestamp !== message.timestamp));
    return;
  }
  const pin = { text: message.text.slice(0, MAX_PIN_TEXT_LENGTH), timestamp: message.timestamp };
  const sorted = [...pins, pin].sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
  writePinnedMessages(sessionId, sorted);
}

// Picks up pins made on another device while this page sat in the background.
function refreshOnReturn() {
  if (document.visibilityState !== 'visible') return;
  refreshUserPreference('pinnedMessages').catch((error: unknown) => console.error('Failed to refresh pinned messages:', error));
}

function subscribe(listener: () => void) {
  const unsubscribe = subscribeToUserPreferences(listener);
  document.addEventListener('visibilitychange', refreshOnReturn);
  return () => {
    unsubscribe();
    document.removeEventListener('visibilitychange', refreshOnReturn);
  };
}

/** The pins of `sessionId`, re-rendering on every change; empty for a chat without a session yet. */
export function usePinnedMessages(sessionId: string | null): SessionPrompt[] {
  const getSnapshot = useCallback(() => (sessionId ? readPinnedMessages(sessionId) : EMPTY), [sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot);
}
