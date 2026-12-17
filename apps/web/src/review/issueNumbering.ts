import { msg } from '@nb/i18n';
import { issueTempCode } from '@nb/ops';

/*
 * How an issue's number is shown. In a project with more than one side an issue has no project
 * number until it first crosses a wall (is released to another side); until then it carries a
 * temporary label worked out from its id, so the draft can be told apart without taking a number
 * from the project's run. Once released it is numbered, and the number never changes.
 */

/** The temporary label of an issue that has no number yet, such as "Draft-3F9A". */
export function issueTempLabel(id: string): string {
  return msg('Draft-{code}', { code: issueTempCode(id) });
}

/**
 * An issue's number as shown, "#12" (or "12" with `plain`, for the cells of a register file), or the
 * temporary label while it has none.
 */
export function formatIssueNumber(number: number | null, id: string, style: 'hash' | 'plain' = 'hash'): string {
  if (number === null) return issueTempLabel(id);
  return style === 'hash' ? `#${number}` : String(number);
}

/** What a register row shows for its issue: the number or temporary label, or nothing for a row without an issue. */
export function registerIssueLabel(
  entry: { issueId: string | null; issueNumber: number | null },
  style: 'hash' | 'plain' = 'hash',
): string {
  return entry.issueId === null ? '' : formatIssueNumber(entry.issueNumber, entry.issueId, style);
}

interface PreviewNumbering {
  kind: string;
  id: string;
  title: string | null;
  issueNumber?: number | null;
  willBeNumbered?: boolean;
}

/** The name of an item in the release preview: an issue leads with its number or temporary label. */
export function previewItemName(item: PreviewNumbering): string {
  const title = item.title || '';
  if (item.kind !== 'issue') return title || item.id;
  const label = formatIssueNumber(item.issueNumber ?? null, item.id);
  return title ? msg('{label} {title}', { label, title }) : label;
}

/** A note on an issue the release will number, or null when there is nothing to say. */
export function previewNumberingNote(item: PreviewNumbering): string | null {
  return item.kind === 'issue' && item.willBeNumbered ? msg('Will be numbered when released') : null;
}

interface ResultNumbering {
  kind: string;
  id: string;
  ok: boolean;
  rev?: number;
  number?: number | null;
}

/** What a released item's result says: the version, and for an issue the number it now has. */
export function describeReleaseSuccess(result: ResultNumbering): string {
  if (result.kind === 'issue' && typeof result.number === 'number') {
    return result.rev !== undefined
      ? msg('Version v{rev} released as {label}', { rev: result.rev, label: formatIssueNumber(result.number, result.id) })
      : msg('Released as {label}', { label: formatIssueNumber(result.number, result.id) });
  }
  return result.rev !== undefined ? msg('Version v{rev} released', { rev: result.rev }) : msg('Released');
}
