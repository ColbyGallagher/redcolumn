import { PUNCH_KINDS, punchColumnIds, stepStatus, type CustomColumn, type MarkupStatusDef, type PunchKind } from '@nb/markup';

/**
 * The Punch commands' logic that needs no browser: the Markups list filter that shows open items
 * (of one trade), and the statuses the status keys step to.
 */

/**
 * The Markups list's column filters that show the open items of a kind, of one trade when given
 * (see `matchesFilter`: `=` is exact, `<>` excludes).
 */
export function openItemsFilter(columns: readonly CustomColumn[], kind: PunchKind, trade: string): Record<string, string> {
  const tradeId = punchColumnIds(columns).trade;
  return {
    subject: `=${PUNCH_KINDS[kind].subject}`,
    status: '<>Closed',
    ...(trade && tradeId ? { [`custom:${tradeId}`]: `=${trade}` } : {}),
  };
}

/** Each markup's next (or previous) status, for those that change; empty when the document has no statuses to step through. */
export function steppedStatuses(markups: readonly { id: string; status: string }[], statuses: readonly MarkupStatusDef[], by: 1 | -1): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of markups) {
    const next = stepStatus(statuses, m.status, by);
    if (next && next !== m.status) out.set(m.id, next);
  }
  return out;
}
