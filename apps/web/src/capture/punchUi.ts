import { PUNCH_KINDS, punchColumnIds, punchKindOf, punchStatusChoices, stepStatus, type CustomColumn, type MarkupStatusDef, type PunchKind } from '@nb/markup';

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
export function steppedStatuses(markups: readonly { id: string; status: string; subject?: string }[], statuses: readonly MarkupStatusDef[], by: 1 | -1): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of markups) {
    const next = stepStatus(statusChoicesFor([m], statuses), m.status, by);
    if (next && next !== m.status) out.set(m.id, next);
  }
  return out;
}

/**
 * The statuses offered for some markups (Set Status, the Status column and Properties): punch items
 * and RFIs get the punch set only (Open, In Progress, Ready for Review, Closed), not the review set
 * (Accepted, Rejected...) beside it. A status a markup already has stays offered.
 */
export function statusChoicesFor(markups: readonly { status: string; subject?: string }[], statuses: readonly MarkupStatusDef[]): MarkupStatusDef[] {
  if (!markups.length || !markups.every((m) => punchKindOf(m))) return [...statuses];
  const choices = punchStatusChoices(statuses);
  const kept = statuses.filter((s) => !choices.includes(s) && markups.some((m) => m.status === s.id));
  return [...choices, ...kept];
}

/** How much of the drawing a punch report snapshot shows: this many times the item's size, at least MIN wide. */
const CONTEXT_FACTOR = 8;
/** Points: about five inches of sheet, so a small flag still shows the room it is in. */
const MIN_CONTEXT_W = 360;
/** The report's snapshot box is 4:3 (220 x 165 pt). */
const SNAPSHOT_ASPECT = 4 / 3;

/**
 * The part of the page a punch report snapshot shows: centred on the item, several times its size
 * (never less than a few inches of sheet), in the report box's 4:3 shape, kept on the page.
 */
export function punchSnapshotRegion(b: { x: number; y: number; w: number; h: number }, page: { w: number; h: number }): { x: number; y: number; w: number; h: number } {
  let w = Math.max(b.w * CONTEXT_FACTOR, b.h * CONTEXT_FACTOR * SNAPSHOT_ASPECT, MIN_CONTEXT_W);
  let h = w / SNAPSHOT_ASPECT;
  // A page smaller than the region: the whole page (still 4:3 where it can be).
  if (w > page.w) {
    w = page.w;
    h = Math.min(page.h, w / SNAPSHOT_ASPECT);
  }
  if (h > page.h) {
    h = page.h;
    w = Math.min(page.w, h * SNAPSHOT_ASPECT);
  }
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  const x = Math.min(Math.max(0, cx - w / 2), page.w - w);
  const y = Math.min(Math.max(0, cy - h / 2), page.h - h);
  return { x, y, w, h };
}
