import { useEffect, useRef } from 'react';

type UseCloseOnBackOptions = {
  /** Names this consumer's marker in `history.state`, so two consumers never read each other's entries. */
  stateKey: string;
  /** How many things a back press can close right now; 0 leaves the back button alone. */
  openCount: number;
  /** Closes the topmost one. Returns false when it stayed open, e.g. because the user kept unsaved changes. */
  onBack: () => boolean;
};

const readDepth = (stateKey: string): number => Number(window.history.state?.[stateKey] ?? 0);

// The router keeps its own fields in `history.state`; they are carried along so it sees the same location.
const pushDepth = (stateKey: string, depth: number) => window.history.pushState({ ...window.history.state, [stateKey]: depth }, '');

/**
 * Makes the back button close an overlay instead of leaving the page. Every open item has a history entry of its
 * own, numbered in `history.state`, so the entries survive a reload along with the items.
 * Used by code-editor for the files open on mobile, by file-tree for its image viewer and by chat's image lightbox.
 */
export function useCloseOnBack({ stateKey, openCount, onBack }: UseCloseOnBackOptions) {
  const latestRef = useRef({ openCount, onBack });
  useEffect(() => {
    latestRef.current = { openCount, onBack };
  });

  // Entries follow the items: opening adds one, closing by any other way than the back button removes one.
  useEffect(() => {
    const depth = readDepth(stateKey);
    if (depth > openCount) window.history.go(openCount - depth);
    for (let next = depth + 1; next <= openCount; next += 1) pushDepth(stateKey, next);
  }, [stateKey, openCount]);

  useEffect(() => {
    const handlePopState = () => {
      const depth = readDepth(stateKey);
      const { openCount: count, onBack: close } = latestRef.current;
      if (depth < count && !close()) pushDepth(stateKey, depth + 1);
      // The forward button reached the entry of something already closed.
      else if (depth > count) window.history.go(count - depth);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [stateKey]);
}
