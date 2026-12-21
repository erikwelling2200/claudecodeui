import { createContext, useContext } from 'react';

/**
 * Opens the transcript modal of the agent a tool call spawned, by that call's
 * tool id. ChatInterface owns the modal; the agent cards in the transcript and
 * the background-task list in the side panel open it from wherever they are
 * rendered. Null outside a live chat (an exported document), where an agent
 * card shows its run inline instead.
 */
export const SubagentViewerContext = createContext<((toolId: string) => void) | null>(null);

export function useOpenSubagent(): ((toolId: string) => void) | null {
  return useContext(SubagentViewerContext);
}
