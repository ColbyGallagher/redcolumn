import { useEffect, useReducer } from 'react';

/**
 * Re-renders the component whenever the viewer's view moves (pan, zoom, page, rotation), for
 * boxes placed over the drawing in screen coordinates (the text, cell and field editors).
 */
export function useViewChange(viewer: { onViewFollow(listener: () => void): () => void } | null | undefined): void {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => viewer?.onViewFollow(bump), [viewer]);
}
