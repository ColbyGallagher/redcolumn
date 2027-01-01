import { msg } from '@nb/i18n';
import type { StatusDef } from '@nb/ops';
import type { HistoryEntry } from './historyApi.ts';

/** The words the history panel uses for one change. */

export interface HistoryLine {
  id: string;
  at: number;
  /** What happened, with who did it. */
  text: string;
  /** What was said, when the change said something: a reply, or the note of a status change. */
  quote: string | null;
  /** Made offline, then sent: when the author made it. */
  madeAt: number | null;
}

const str = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

/** A name for a person the project no longer lists. */
const whoOf = (entry: HistoryEntry): string => entry.actor.name ?? msg('Someone who has left the project');

/**
 * The entries as lines. A placement made with its markup says nothing more than the markup's
 * making, so it is left out; so is a placement taken off or put back with one.
 */
export function historyLines(entries: readonly HistoryEntry[], statuses: readonly StatusDef[]): HistoryLine[] {
  const statusName = (id: unknown): string => {
    const key = str(id);
    return key === null ? msg('none') : (statuses.find((s) => s.id === key)?.name ?? key);
  };
  const madeWith = new Set(entries.filter((e) => e.type === 'markup.create').map((e) => `${e.markupId}:${e.actor.userId}`));
  const lines: HistoryLine[] = [];
  for (const entry of entries) {
    const name = whoOf(entry);
    const { detail } = entry;
    let text: string | null = null;
    let quote: string | null = null;
    switch (entry.type) {
      case 'markup.create':
        text = msg('{name} added a markup', { name });
        break;
      case 'markup.patch': {
        text = msg('{name} changed a markup', { name });
        const before = str(detail.before);
        const after = str(detail.after);
        if (before && after) quote = msg('Was: “{before}” → “{after}”', { before, after });
        else if (before) quote = msg('Was: “{before}”', { before });
        else if (after) quote = after;
        break;
      }
      case 'markup.delete': {
        text = msg('{name} deleted a markup', { name });
        const before = str(detail.before);
        if (before) quote = msg('Was: “{before}”', { before });
        break;
      }
      case 'markup.restore':
        text = msg('{name} restored a markup', { name });
        break;
      case 'placement.patch':
        text = msg('{name} moved or reshaped a markup', { name });
        break;
      case 'placement.create':
        if (!madeWith.has(`${entry.markupId}:${entry.actor.userId}`)) text = msg('{name} placed a markup on this revision', { name });
        break;
      case 'issue.create':
        text = msg('{name} raised an issue, set to {status}', { name, status: statusName(detail.status) });
        break;
      case 'issue.number':
        text = msg('The issue was numbered {number}', { number: String(detail.number ?? '') });
        break;
      case 'issue.patch':
        if (detail.checked === true) text = msg('{name} checked the issue', { name });
        else if (detail.checked === false) text = msg('{name} unchecked the issue', { name });
        else text = msg('{name} retitled the issue', { name });
        break;
      case 'issue.link':
        text = msg('{name} linked a markup to the issue', { name });
        break;
      case 'issue.unlink':
        text = msg('{name} took a markup off the issue', { name });
        break;
      case 'status.transition':
        text =
          detail.from === null || detail.from === undefined
            ? msg('{name} set the status to {to}', { name, to: statusName(detail.to) })
            : msg('{name} changed the status from {from} to {to}', { name, from: statusName(detail.from), to: statusName(detail.to) });
        quote = str(detail.note);
        break;
      case 'response.create':
        // What a deleted reply said is not sent, so there is nothing to show of it.
        if (detail.deleted === true) text = detail.inReplyTo ? msg('{name} replied to a reply (since deleted)', { name }) : msg('{name} replied (since deleted)', { name });
        else text = detail.inReplyTo ? msg('{name} replied to a reply', { name }) : msg('{name} replied', { name });
        quote = str(detail.body);
        break;
      case 'response.patch':
        text = detail.deleted === true ? msg('{name} edited a reply (since deleted)', { name }) : msg('{name} edited a reply', { name });
        quote = str(detail.body);
        break;
      case 'response.delete':
        text = msg('{name} deleted a reply', { name });
        break;
      case 'response.restore':
        text = msg('{name} restored a reply', { name });
        break;
      default:
        break;
    }
    if (text === null) continue;
    lines.push({ id: entry.id, at: entry.at, text, quote, madeAt: entry.clientTime !== null && entry.clientTime < entry.at - 60_000 ? entry.clientTime : null });
  }
  return lines;
}
