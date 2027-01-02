import type { Markup } from '@nb/markup';

/**
 * The line width, in page points, a Tool Library tile draws a saved markup with at scale `k`. A line
 * keeps a readable on-screen width however far the shape is scaled down; no line stays none, so a
 * picture's or stamp's colour does not become a border the placed markup has not got.
 */
export function previewWidth(type: Markup['type'], width: number, k: number): number {
  if (!(width > 0)) return 0;
  const highlighter = type === 'highlighter';
  return Math.min(Math.max(width * k, highlighter ? 3 : 1), highlighter ? 10 : 3) / k;
}
