import type { Markup } from '@nb/markup';
import { isComment } from '../sheetsync/closeOut';

/*
 * What a document may write out as fact: an exported file, a report, a spreadsheet or a picture. A
 * server revision shows positions carried from an earlier one before anybody has checked them, and
 * none of those can say a position is only a suggestion.
 */

/**
 * `markups` without those whose position on the open revision nobody has confirmed. A file on this
 * device has no such positions, so its list comes back as it is.
 */
export function exportableMarkups(store: object | null | undefined, markups: Markup[]): Markup[] {
  const unconfirmed = (store as { unconfirmedPlacements?(): ReadonlySet<string> } | null | undefined)?.unconfirmedPlacements?.();
  return unconfirmed?.size ? markups.filter((m) => !unconfirmed.has(m.id)) : markups;
}

/**
 * How many open comments `exportableMarkups` leaves out of `markups`, so that a close-out does not
 * report them as closed or missing. `closed` holds the status ids that count as closed.
 */
export function openCommentsLeftOut(store: object | null | undefined, markups: Markup[], closed: ReadonlySet<string>): number {
  const listed = new Set(exportableMarkups(store, markups));
  return markups.filter((m) => !listed.has(m) && isComment(m) && !closed.has(m.status || 'none')).length;
}
