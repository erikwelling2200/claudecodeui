import { useCallback, useMemo, type RefObject } from 'react';

import type { ChatMessage } from '@/shared/types';

/** Rows whose centre is this close to the view's centre count as the prompt being looked at. */
const CENTER_TOLERANCE_PX = 4;

function renderedCenter(container: HTMLElement, message: ChatMessage): number | null {
  const element = container.querySelector<HTMLElement>(`[data-message-timestamp="${CSS.escape(String(message.timestamp))}"]`);
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  return rect.top + rect.height / 2;
}

/**
 * Steps the transcript to the previous or next prompt the user typed, measured from the centre of the view, which is
 * where a jump leaves its target. A prompt outside the rendered window has no row, so it is reached through the nearest
 * rendered one: stepping up past the first rendered prompt goes to the one just before it.
 */
export function usePromptNavigation(
  chatMessages: ChatMessage[],
  scrollContainerRef: RefObject<HTMLElement | null>,
  revealMessage: (message: ChatMessage, highlight?: boolean) => void,
) {
  const prompts = useMemo(
    () => chatMessages.filter((message) => message.type === 'user' && !message.agentMessageFrom && message.timestamp),
    [chatMessages],
  );

  const step = useCallback((direction: -1 | 1) => {
    const container = scrollContainerRef.current;
    if (!container || prompts.length === 0) return;
    const view = container.getBoundingClientRect();
    const reference = view.top + view.height / 2;
    const centers = prompts.map((prompt) => renderedCenter(container, prompt));

    let target: ChatMessage | undefined;
    if (direction === -1) {
      for (let index = prompts.length - 1; index >= 0; index -= 1) {
        const center = centers[index];
        if (center === null) {
          // Everything from here back is outside the rendered window, so this is the closest earlier prompt.
          if (index < prompts.length - 1 && centers[index + 1] !== null) { target = prompts[index]; break; }
          continue;
        }
        if (center < reference - CENTER_TOLERANCE_PX) { target = prompts[index]; break; }
      }
    } else {
      target = prompts.find((_, index) => { const center = centers[index]; return center !== null && center > reference + CENTER_TOLERANCE_PX; });
    }

    if (target) revealMessage(target, true);
  }, [prompts, revealMessage, scrollContainerRef]);

  const goToPrevious = useCallback(() => step(-1), [step]);
  const goToNext = useCallback(() => step(1), [step]);

  return { hasPrompts: prompts.length > 0, goToPrevious, goToNext };
}
