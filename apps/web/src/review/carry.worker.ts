/// <reference lib="webworker" />
import { inkMask, type CommentGeometry, type PageAlignInput, type PlacementSuggestion } from '@nb/align';
import { alignComments } from './carryAlign.ts';

export interface RenderedPage {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface CarryWorkRequest {
  old: RenderedPage;
  cur: RenderedPage;
  /** The pages' sizes in points, the pixels per point of both renderings, and their words. */
  page: Omit<PageAlignInput, 'oldMask' | 'newMask'>;
  comments: CommentGeometry[];
}

export type CarryWorkResult = { results: PlacementSuggestion[]; error?: undefined } | { results?: undefined; error: string };

/** Aligning two large sheets takes seconds, so it runs off the main thread. One request per worker. */
self.onmessage = (e: MessageEvent<CarryWorkRequest>) => {
  // A dedicated worker hears only the page that started it, whose messages carry an empty origin.
  if (e.origin && e.origin !== self.location.origin) return;
  const { old, cur, page, comments } = e.data;
  try {
    const results = alignComments(
      { ...page, oldMask: inkMask(old.rgba, old.width, old.height), newMask: inkMask(cur.rgba, cur.width, cur.height) },
      comments,
    );
    self.postMessage({ results } satisfies CarryWorkResult);
  } catch (err) {
    self.postMessage({ error: err instanceof Error ? err.message : String(err) } satisfies CarryWorkResult);
  }
};
