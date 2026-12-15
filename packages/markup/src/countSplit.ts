import type { Markup, Point } from './model';

/** What a split leaves behind: the original count's remaining points, and the new count taking the rest. */
export type CountSplit = { keep: Point[]; moved: Markup };

/**
 * The item numbers (0-based) a Split Count from Here moves: the chosen item and every one after
 * it. None when the chosen item is the first (nothing would stay) or does not exist.
 */
export function itemsFrom(m: Markup, index: number): number[] {
  if (m.type !== 'count' || !Number.isInteger(index) || index < 1 || index >= m.points.length) return [];
  return Array.from({ length: m.points.length - index }, (_, i) => index + i);
}

/**
 * Splits a count in two: the items at `indices` go to a new count (id `id`, made at `now`) that
 * looks like the original (style, symbol, subject, layer, comment and fields, but not its group or replies); the rest stay, in
 * order. Both keep the click order, so each renumbers from 1. Null when the split would leave
 * either count empty, or `m` is not a count. The original is not changed.
 */
export function splitCount(m: Markup, indices: Iterable<number>, id: string, now: number): CountSplit | null {
  if (m.type !== 'count') return null;
  const chosen = new Set([...indices].filter((i) => Number.isInteger(i) && i >= 0 && i < m.points.length));
  if (chosen.size === 0 || chosen.size === m.points.length) return null;
  const take = (want: boolean) => m.points.filter((_, i) => chosen.has(i) === want).map((p): Point => [p[0], p[1]]);
  return {
    keep: take(false),
    moved: { ...structuredClone(m), id, points: take(true), groupId: undefined, replies: undefined, createdAt: now, modifiedAt: now },
  };
}

/**
 * The points left after taking the items at `indices` (0-based) out of a count, in click order so
 * the rest renumber from 1. Null when `m` is not a count, no listed item exists, or every item
 * would go (deleting the whole count covers that).
 */
export function removeCountItems(m: Markup, indices: Iterable<number>): Point[] | null {
  if (m.type !== 'count') return null;
  const gone = new Set([...indices].filter((i) => Number.isInteger(i) && i >= 0 && i < m.points.length));
  if (gone.size === 0 || gone.size === m.points.length) return null;
  return m.points.filter((_, i) => !gone.has(i)).map((p): Point => [p[0], p[1]]);
}
