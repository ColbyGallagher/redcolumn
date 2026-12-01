const PDF_EXT = /\.pdf$/i;
const DELIMITER = /[-_ ./\\]/;
const MIN_COMMON_PREFIX = 6;
const MIDDLE_MIN_LENGTH = 14;
const MIDDLE_TAIL_LENGTH = 8;

/** Drops a trailing `.pdf` extension (case-insensitive) for tab display while keeping non-PDF extensions like `.ifc`. */
export function stripPdfExtension(name: string): string {
  if (!PDF_EXT.test(name)) return name;
  const stem = name.slice(0, -4);
  return stem.length > 0 ? stem : name;
}

/**
 * Longest shared prefix across 2+ tab display names, snapped back to a clean delimiter
 * (`-`, `_`, space, `.`, `/`, `\`) so drawing codes like `S101` / `S102` are never split mid-token.
 * Returns `''` when the shared prefix is too short to help or would leave any tab blank.
 */
export function commonTabPrefix(displayNames: readonly string[]): string {
  const first = displayNames[0];
  if (first === undefined || displayNames.length < 2) return '';
  let lcp = first;
  for (let i = 1; i < displayNames.length; i++) {
    const other = displayNames[i] ?? '';
    let j = 0;
    const limit = Math.min(lcp.length, other.length);
    while (j < limit && lcp[j] === other[j]) j++;
    lcp = lcp.slice(0, j);
    if (lcp.length < MIN_COMMON_PREFIX) return '';
  }

  // Try delimiter boundaries from longest to shortest until every name keeps a non-empty suffix.
  for (let end = lcp.length; end >= MIN_COMMON_PREFIX; end--) {
    const ch = lcp[end - 1];
    if (!ch || !DELIMITER.test(ch)) continue;
    const candidate = lcp.slice(0, end);
    if (displayNames.every((n) => n.slice(end).trim().length > 0)) return candidate;
  }
  return '';
}

/** Formats a single tab's visible label: removes `.pdf` and optionally elides the shared prefix. */
export function formatTabLabel(name: string, commonPrefix = ''): string {
  const display = stripPdfExtension(name);
  if (commonPrefix && display.startsWith(commonPrefix) && display.length > commonPrefix.length) {
    return `…${display.slice(commonPrefix.length)}`;
  }
  return display;
}

/** Splits a long label into `[head, tail]` for CSS middle-ellipsis truncation, or `null` if short enough. */
export function splitMiddleLabel(label: string, tailLength = MIDDLE_TAIL_LENGTH): [string, string] | null {
  const minLength = Math.max(MIDDLE_MIN_LENGTH, tailLength + 6);
  if (label.length <= minLength) return null;
  return [label.slice(0, -tailLength), label.slice(-tailLength)];
}

/** Moves `fromId` into `toId`'s position in a list (no-op if either id is missing or identical). */
export function reorderById<T>(items: readonly T[], idOf: (item: T) => string, fromId: string, toId: string): T[] {
  if (fromId === toId) return [...items];
  const fromIdx = items.findIndex((x) => idOf(x) === fromId);
  const toIdx = items.findIndex((x) => idOf(x) === toId);
  if (fromIdx < 0 || toIdx < 0) return [...items];
  const next = [...items];
  const moved = next.splice(fromIdx, 1)[0];
  if (moved !== undefined) next.splice(toIdx, 0, moved);
  return next;
}
