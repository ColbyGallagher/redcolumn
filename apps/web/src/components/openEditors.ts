import { useEffect, useRef } from 'react';

/**
 * The editors open over a page. Closing a document's second window moves its editor to the app's
 * window, which mounts a new one from the stored text: what is being typed has to be kept first.
 * No blur event does that when a window closes.
 */
const editors = new Set<() => void>();

export function useCommitOnRequest(commit: () => void) {
  const latest = useRef(commit);
  latest.current = commit;
  useEffect(() => {
    const run = () => latest.current();
    editors.add(run);
    return () => void editors.delete(run);
  }, []);
}

export function commitOpenEditors() {
  for (const run of [...editors]) run();
}
