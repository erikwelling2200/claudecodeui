import { createContext, useContext } from 'react';

import type { SubagentTarget } from '@/modules/chat/utils/subagentTranscript';

/**
 * Opens the transcript modal of an agent, named by its launch call or by the
 * agent's own id. ChatInterface owns the modal; the agent cards in the transcript and
 * the background-task list in the side panel open it from wherever they are
 * rendered. Null outside a live chat (an exported document), where an agent
 * card shows its run inline instead.
 */
export const SubagentViewerContext = createContext<((target: SubagentTarget) => void) | null>(null);

export function useOpenSubagent(): ((target: SubagentTarget) => void) | null {
  return useContext(SubagentViewerContext);
}
