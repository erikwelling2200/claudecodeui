import { useCallback, useEffect, useMemo, useRef, type RefObject } from 'react';

import type { ChatMessage } from '@/shared/types';

/** Rows whose centre is this close to the view's centre count as the prompt being looked at. */
const CENTER_TOLERANCE_PX = 4;

function renderedCenter(container: HTMLElement, message: ChatMessage): number | null {
  const element = container.querySelector<HTMLElement>(`[data-message-timestamp="${CSS.escape(String(message.timestamp))}"]`);
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  return rect.top + rect.height / 2;
}

/** A prompt the user typed, as opposed to a subagent's or another chat's message. */
export function isTypedPrompt(message: ChatMessage): boolean {
  return message.type === 'user' && !message.agentMessageFrom && Boolean(message.timestamp);
}

type PromptNavigationOptions = {
  chatMessages: ChatMessage[];
  scrollContainerRef: RefObject<HTMLElement | null>;
  revealMessage: (message: ChatMessage, highlight?: boolean) => void;
  /** Pages older messages in until one holds a prompt; false when there is none. */
  loadOlderUntilPrompt: () => Promise<boolean>;
};

/**
 * Steps the transcript to the previous or next prompt the user typed, measured from the centre of the view, which is
 * where a jump leaves its target. A prompt outside the rendered window has no row, so it is reached through the nearest
 * rendered one: stepping up past the first rendered prompt goes to the one just before it. Stepping up past the first
 * loaded prompt pages older messages in until one holds a prompt, then takes the step.
 */
export function usePromptNavigation({ chatMessages, scrollContainerRef, revealMessage, loadOlderUntilPrompt }: PromptNavigationOptions) {
  const prompts = useMemo(() => chatMessages.filter(isTypedPrompt), [chatMessages]);
  // The first loaded prompt the view stood on when an earlier step had to wait for the older pages.
  const pendingPreviousFromRef = useRef<ChatMessage | null>(null);

  const findPrevious = useCallback((): ChatMessage | undefined => {
    const container = scrollContainerRef.current;
    if (!container) return undefined;
    const view = container.getBoundingClientRect();
    const reference = view.top + view.height / 2;
    for (let index = prompts.length - 1; index >= 0; index -= 1) {
      const center = renderedCenter(container, prompts[index]);
      if (center === null) {
        // Everything from here back is outside the rendered window, so this is the closest earlier prompt.
        if (index < prompts.length - 1) return prompts[index];
        continue;
      }
      if (center < reference - CENTER_TOLERANCE_PX) return prompts[index];
    }
    return undefined;
  }, [prompts, scrollContainerRef]);

  const goToPrevious = useCallback(async () => {
    const target = findPrevious();
    if (target) {
      revealMessage(target, true);
      return;
    }
    if (prompts.length === 0 || pendingPreviousFromRef.current) return;
    pendingPreviousFromRef.current = prompts[0];
    if (!(await loadOlderUntilPrompt())) pendingPreviousFromRef.current = null;
  }, [findPrevious, loadOlderUntilPrompt, prompts, revealMessage]);

  // Once the older pages are in, the prompt before the one the view stood on is the step that was asked for.
  useEffect(() => {
    const from = pendingPreviousFromRef.current;
    if (!from) return;
    const index = prompts.findIndex((prompt) => prompt.timestamp === from.timestamp);
    if (index > 0) {
      pendingPreviousFromRef.current = null;
      revealMessage(prompts[index - 1], true);
    }
  }, [prompts, revealMessage]);

  const goToNext = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const view = container.getBoundingClientRect();
    const reference = view.top + view.height / 2;
    const target = prompts.find((prompt) => { const center = renderedCenter(container, prompt); return center !== null && center > reference + CENTER_TOLERANCE_PX; });
    if (target) revealMessage(target, true);
  }, [prompts, revealMessage, scrollContainerRef]);

  return { hasPrompts: prompts.length > 0, goToPrevious, goToNext };
}
