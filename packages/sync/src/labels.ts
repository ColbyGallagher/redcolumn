/*
 * The words for an undo step, or for a change the server refused. This package says what the change
 * did; the app supplies the wording, so that it can be translated. English is the default.
 */

/** What a change did. `count` is how many markups it did it to. */
export type ChangeSummary =
  | { kind: 'add' | 'delete' | 'restore' | 'move' | 'edit' | 'editField'; count: number }
  | { kind: 'replace' | 'setStatus' | 'statusKept' | 'reply' | 'replyKept' | 'check' | 'uncheck' | 'other' };

export type ChangeLabeller = (change: ChangeSummary) => string;

export const englishChangeLabel: ChangeLabeller = (change) => {
  const markups = (verb: string, count: number) => (count === 1 ? `${verb} markup` : `${verb} ${count} markups`);
  switch (change.kind) {
    case 'add':
      return markups('Add', change.count);
    case 'delete':
      return markups('Delete', change.count);
    case 'restore':
      return markups('Restore', change.count);
    case 'move':
      return markups('Move', change.count);
    case 'edit':
      return markups('Edit', change.count);
    case 'editField':
      return change.count === 1 ? 'Edit field' : markups('Edit', change.count);
    case 'replace':
      return 'Replace markup';
    case 'setStatus':
      return 'Set status';
    case 'statusKept':
      return 'Set status (cannot be undone)';
    case 'reply':
      return 'Reply';
    case 'replyKept':
      return 'Reply (cannot be undone)';
    case 'check':
      return 'Check markup';
    case 'uncheck':
      return 'Uncheck markup';
    case 'other':
      return 'Edit';
  }
};
