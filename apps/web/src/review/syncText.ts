import { msg } from '@nb/i18n';
import type { ChangeSummary, ConnectionState, InboxEntry, ServerRejection } from '@nb/sync';

/** The words the sync status bar uses, and those for a server document's undo steps. */

/** A step as Undo History lists it. */
export function changeLabel(change: ChangeSummary): string {
  switch (change.kind) {
    case 'add':
      return msg('{count, plural, one {Add markup} other {Add # markups}}', { count: change.count });
    case 'delete':
      return msg('{count, plural, one {Delete markup} other {Delete # markups}}', { count: change.count });
    case 'restore':
      return msg('{count, plural, one {Restore markup} other {Restore # markups}}', { count: change.count });
    case 'move':
      return msg('{count, plural, one {Move markup} other {Move # markups}}', { count: change.count });
    case 'edit':
      return msg('{count, plural, one {Edit markup} other {Edit # markups}}', { count: change.count });
    case 'editField':
      return msg('{count, plural, one {Edit field} other {Edit # markups}}', { count: change.count });
    case 'replace':
      return msg('Replace markup');
    case 'setStatus':
      return msg('Set status');
    case 'statusKept':
      return msg('Set status (cannot be undone)');
    case 'reply':
      return msg('Reply');
    case 'replyKept':
      return msg('Reply (cannot be undone)');
    case 'check':
      return msg('Check markup');
    case 'uncheck':
      return msg('Uncheck markup');
    case 'other':
      return msg('Edit');
  }
}

export type SyncState = 'synced' | 'pending' | 'offline' | 'connecting' | 'revoked' | 'update' | 'signed-out';

export function syncSummary(connection: ConnectionState, pending: number, sessionEnded: boolean): { state: SyncState; text: string } {
  if (sessionEnded) return { state: 'signed-out', text: msg('Signed out. Sign in again in the Collaborate panel to carry on.') };
  if (connection === 'revoked') return { state: 'revoked', text: msg('Your access to this document was removed.') };
  if (connection === 'update_required') return { state: 'update', text: msg('The server was updated. Reload to carry on.') };
  if (connection === 'connected') {
    return pending
      ? { state: 'pending', text: msg('{count} pending', { count: pending }) }
      : { state: 'synced', text: msg('Synced') };
  }
  if (connection === 'disconnected') {
    return {
      state: 'offline',
      text: pending ? msg('Offline · {count} pending', { count: pending }) : msg('Offline'),
    };
  }
  return { state: 'connecting', text: pending ? msg('Connecting… {count} pending', { count: pending }) : msg('Connecting…') };
}

export function describeChange(entry: Pick<InboxEntry, 'ops'>): string {
  const types = new Set(entry.ops.map((op) => op.type));
  if (types.has('markup.create')) return msg('New markup.');
  if (types.has('markup.delete') || types.has('placement.delete')) return msg('Delete.');
  if (types.has('markup.restore') || types.has('placement.restore')) return msg('Restore.');
  if (types.has('markup.patch')) return msg('Change to a markup.');
  if (types.has('placement.patch') || types.has('placement.create')) return msg('Move or reshape.');
  if (types.has('response.create')) return msg('Reply.');
  if (types.has('response.patch')) return msg('Change to a reply.');
  if (types.has('response.delete') || types.has('response.restore')) return msg('Delete a reply.');
  if (types.has('status.transition')) return msg('Status change.');
  if (types.has('issue.patch')) return msg('Checkmark.');
  if (types.has('issue.create') || types.has('issue.link')) return msg('Status change.');
  return msg('Change.');
}

/**
 * Whether a refused change can be sent again as it was. A status, or what raises an issue, is
 * decided again by the person who set it, looking at what is there now.
 */
export const canRetry = (entry: Pick<InboxEntry, 'ops'>): boolean =>
  // A reply is made again on the markup's issue as it is, so it can follow someone else raising it.
  entry.ops.some((op) => op.type === 'response.create') ||
  !entry.ops.some((op) => op.type === 'status.transition' || op.type === 'issue.create' || op.type === 'issue.link');

export function describeRejection(reason: ServerRejection, entry?: Pick<InboxEntry, 'ops'>): string {
  switch (reason.code) {
    case 'conflict':
      if (entry?.ops.some((op) => op.type === 'response.create')) return msg('Someone else raised this issue first. Try again to add your reply to it.');
      return reason.conflicts.some((c) => c.kind === 'issue' && c.groups.includes('status'))
        ? msg('Someone else set the status first. Set it again if you still want to.')
        : msg('Someone else changed the same thing first.');
    case 'forbidden':
      return msg('You do not have permission to make this change.');
    case 'deleted':
    case 'not_found':
      return msg('The markup is no longer there.');
    case 'dependency_rejected':
    case 'batch_rejected':
      return msg('It depended on another change that was not saved.');
    case 'invalid':
      return reason.message === 'Too large to send' ? msg('It is too large to send.') : msg('The server could not accept it.');
    default:
      return msg('The server could not accept it.');
  }
}
