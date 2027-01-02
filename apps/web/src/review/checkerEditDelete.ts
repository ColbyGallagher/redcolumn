import { msg } from '@nb/i18n';
import { ServerClientError } from '../connect/client.ts';
import type {
  CheckerContent,
  CheckerHistoryEntry,
  CheckerItemKind,
  WorkflowItemKind,
  WorkflowItemSummary,
} from './releaseApi.ts';

/** Pure UI helpers for a checker's edit and delete before release, and for what the author is told. */

export function isCheckerItemKind(kind: WorkflowItemKind): kind is CheckerItemKind {
  return kind === 'issue' || kind === 'markup' || kind === 'response';
}

/** The field of an item a checker rewords, by the name the server uses. */
export function editFieldOf(kind: CheckerItemKind): 'title' | 'text' | 'body' {
  return kind === 'issue' ? 'title' : kind === 'markup' ? 'text' : 'body';
}

/** The request body for rewording an item to `value`. */
export function patchFor(kind: CheckerItemKind, value: string): { title?: string; text?: string; body?: string } {
  const field = editFieldOf(kind);
  return { [field]: value };
}

/** The wording in a history entry: whichever of the fields it holds, or empty. */
export function wordingIn(content: CheckerContent | undefined): string {
  if (!content) return '';
  return content.title ?? content.text ?? content.body ?? '';
}

/** Whether the item offers the checker's Edit button at all (it is then disabled while offline). */
export function showsCheckerEdit(item: Pick<WorkflowItemSummary, 'canCheckEdit' | 'deletedAt'>): boolean {
  return item.canCheckEdit === true && !item.deletedAt;
}

/** Whether the item offers the checker's Delete button at all (it is then disabled while offline). */
export function showsCheckerDelete(item: Pick<WorkflowItemSummary, 'canCheckDelete' | 'deletedAt'>): boolean {
  return item.canCheckDelete === true && !item.deletedAt;
}

export function canCheckerEdit(item: Pick<WorkflowItemSummary, 'canCheckEdit' | 'deletedAt'>, offline: boolean): boolean {
  return !offline && showsCheckerEdit(item);
}

export function canCheckerDelete(item: Pick<WorkflowItemSummary, 'canCheckDelete' | 'deletedAt'>, offline: boolean): boolean {
  return !offline && showsCheckerDelete(item);
}

export function checkerOfflineMessage(offline: boolean): string | null {
  return offline ? msg('Editing or deleting as a checker requires a connection to the server.') : null;
}

export type CheckerChange = 'deleted' | 'edited';

/** What, if anything, a checker did to an item before release: the author is shown this. */
export function checkerChangeOf(
  item: Pick<WorkflowItemSummary, 'deletedAt' | 'checkerEditCount'>,
): CheckerChange | null {
  if (item.deletedAt) return 'deleted';
  if ((item.checkerEditCount ?? 0) > 0) return 'edited';
  return null;
}

/** The badge text beside an item a checker changed. */
export function checkerBadgeLabel(
  item: Pick<WorkflowItemSummary, 'deletedAt' | 'deletedByCheckerName' | 'checkerEditCount'>,
  sides = true,
): string | null {
  const change = checkerChangeOf(item);
  if (change === 'deleted') {
    const name = item.deletedByCheckerName;
    if (!sides) return name ? msg('Removed by {name} as checker', { name }) : msg('Removed by a checker');
    return name ? msg('Removed by {name} before release', { name }) : msg('Removed by a checker before release');
  }
  if (change === 'edited') {
    return msg('{count, plural, one {Edited by a checker} other {Edited by a checker # times}}', {
      count: item.checkerEditCount ?? 0,
    });
  }
  return null;
}

/** The day a change was made, from the server's ISO time, or empty when it is not a time. */
export function formatChangeDate(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : '';
}

export interface HistoryRow {
  id: string;
  kind: 'edit' | 'delete';
  /** The heading for the change, naming who made it. */
  summary: string;
  date: string;
  /** The wording before the change. Null when the entry does not carry it. */
  original: string | null;
  /** The wording after an edit. Always null for a delete. */
  changed: string | null;
  note: string | null;
}

/** One history entry as the dialog shows it: the original, the change and who made it. */
export function describeHistoryEntry(entry: CheckerHistoryEntry, sides = true): HistoryRow {
  const name = entry.actor.name || msg('a checker');
  const isDelete = entry.type === 'check.delete';
  return {
    id: entry.id,
    kind: isDelete ? 'delete' : 'edit',
    summary: isDelete
      ? sides ? msg('Removed by {name} before release', { name }) : msg('Removed by {name} as checker', { name })
      : sides ? msg('Reworded by {name} before release', { name }) : msg('Reworded by {name} as checker', { name }),
    date: formatChangeDate(entry.at),
    original: entry.before ? wordingIn(entry.before) : null,
    changed: isDelete ? null : entry.after ? wordingIn(entry.after) : null,
    note: entry.note ?? null,
  };
}

/** Why a checker's edit, delete or history request failed, in words for the person who made it. */
export function describeCheckerError(err: unknown, sides = true): string {
  if (err instanceof ServerClientError) {
    if (err.status === 401) return msg('Your session has expired. Please sign in again.');
    if (err.status === 404) return msg('This item is no longer available to you.');
    if (err.status === 403 && err.code === 'only_author') return msg('Only the author can edit this.');
    if (err.status === 403) return msg('You are not a checker for this item.');
    if (err.status === 409 && err.code === 'rev_mismatch') {
      return msg('The item changed since you opened it. Close this and try again.');
    }
    if (err.status === 409) {
      return sides
        ? msg('This item can no longer be changed by a checker; it may already be released or deleted.')
        : msg('This item can no longer be changed by a checker; it may already be approved or deleted.');
    }
    if (err.status === 400) return msg('That change was not accepted. Check the wording and try again.');
    return msg('Request failed ({code}).', { code: err.code });
  }
  return msg('Could not reach the server. Check your connection and try again.');
}

/** The items in the overview a checker removed before release, which the author is still shown. */
export function removedByChecker(items: readonly WorkflowItemSummary[]): WorkflowItemSummary[] {
  return items.filter((item) => !!item.deletedAt);
}
