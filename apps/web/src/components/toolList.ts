/** `entries` with each tool kept once, in first-seen order (Pick Line is in both the markup and measure toolbars). */
export function distinctTools<T extends { tool: string }>(entries: readonly T[]): T[] {
  const seen = new Set<string>();
  return entries.filter((e) => (seen.has(e.tool) ? false : (seen.add(e.tool), true)));
}
