import { formattingLocale, msg } from '@nb/i18n';
import type { InboxEntry } from '@nb/sync';
import { describeChange, describeRejection } from './syncText.ts';

/*
 * What a change the server refused said, for the person to read, keep or send on: the words in it,
 * and a note of what it was and why it was refused. Positions and styles are not words, so a
 * change that moved a markup says only that.
 */

/** The fields of a markup that hold words a person wrote. */
const WORDS = ['comment', 'text'] as const;

const words = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value : null);

/** The words in a markup's custom columns, one per line. */
function columnWords(fields: unknown): string[] {
  const lines: string[] = [];
  for (const value of Object.values((fields ?? {}) as Record<string, unknown>)) {
    const said = words(value);
    if (said) lines.push(msg('Column: {text}', { text: said }));
  }
  return lines;
}

/** The words in a refused change, one per line, each said by what they were. */
export function inboxWords(entry: Pick<InboxEntry, 'ops'>): string[] {
  const lines: string[] = [];
  for (const op of entry.ops) {
    const payload = op.payload as unknown as Record<string, unknown>;
    switch (op.type) {
      case 'markup.create': {
        const content = (payload.content ?? {}) as Record<string, unknown>;
        for (const key of WORDS) {
          const said = words(content[key]);
          if (said) lines.push(key === 'comment' ? msg('Comment: {text}', { text: said }) : msg('Text: {text}', { text: said }));
        }
        lines.push(...columnWords(content.fields));
        break;
      }
      case 'markup.patch': {
        const set = (payload.set ?? {}) as Record<string, unknown>;
        for (const key of WORDS) {
          const said = words(set[key]);
          if (said) lines.push(key === 'comment' ? msg('Comment: {text}', { text: said }) : msg('Text: {text}', { text: said }));
        }
        lines.push(...columnWords(payload.fields));
        break;
      }
      case 'response.create':
      case 'response.patch': {
        const said = words(payload.body);
        if (said) lines.push(msg('Reply: {text}', { text: said }));
        break;
      }
      case 'status.transition': {
        const said = words(payload.note);
        if (said) lines.push(msg('Status note: {text}', { text: said }));
        break;
      }
      case 'issue.create':
      case 'issue.patch': {
        const said = words(payload.title);
        if (said) lines.push(msg('Issue: {text}', { text: said }));
        break;
      }
      default:
        break;
    }
  }
  return lines;
}

const formatTime = (at: number) =>
  new Intl.DateTimeFormat(formattingLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(at));

/**
 * A refused change as text to keep or paste elsewhere: what it was, why it was refused, and the
 * words in it. A change with no words in it is given as its data, so nothing is lost by copying.
 */
export function inboxCopyText(entry: InboxEntry): string {
  const lines = [msg('A change that was not saved: {what}', { what: describeChange(entry) }), describeRejection(entry.reason, entry)];
  lines.push(msg('Refused {when}', { when: formatTime(entry.rejectedAt) }), '');
  const said = inboxWords(entry);
  lines.push(...(said.length ? said : [JSON.stringify(entry.ops.map((op) => ({ type: op.type, entityId: op.entityId, payload: op.payload })), null, 2)]));
  return lines.join('\n');
}
