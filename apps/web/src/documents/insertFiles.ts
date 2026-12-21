import type { PageOp } from '@nb/pdf-core';

/**
 * Page operations that insert `count` documents (sources 0 to count - 1) at page index `at`, in
 * source order: source 0's pages first. `at` past the last page appends.
 *
 * Each insert at a fixed index pushes what is there along, so the sources go in back to front;
 * appended ones each land past the last page, so they go in front to back.
 */
export function insertFileOps(count: number, at: number): PageOp[] {
  const ops = Array.from({ length: count }, (_, source) => ({ type: 'insert' as const, source, at }));
  return at === Number.MAX_SAFE_INTEGER ? ops : ops.reverse();
}
