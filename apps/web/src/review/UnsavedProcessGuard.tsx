import { msg } from '@nb/i18n';
import { useEffect, useRef } from 'react';
import { askSaveChanges } from '../components/UnsavedChangesDialog';
import { holdUnsaved } from './unsavedProcess';

export interface UnsavedProcessGuardProps {
  changed: boolean;
  /** Why the edits cannot be saved as they stand, or null. */
  refused: string | null;
  /** A save is being made, or waits for the person to confirm it. */
  busy: boolean;
  save: () => void;
}

/** Holds the page while its edits are not saved, and asks what to do with them when something would take it away. */
export function UnsavedProcessGuard({ changed, refused, busy, save }: UnsavedProcessGuardProps) {
  const latest = useRef({ refused, save });
  latest.current = { refused, save };
  const saving = useRef<((saved: boolean) => void) | null>(null);

  // A save asked for on the way out has ended: the page goes only if nothing is left unsaved.
  useEffect(() => {
    if (busy) return;
    saving.current?.(!changed);
    saving.current = null;
  }, [busy, changed]);
  useEffect(() => () => saving.current?.(false), []);

  useEffect(() => {
    if (!changed) return;
    return holdUnsaved({
      mayLeave: async () => {
        const why = latest.current.refused;
        const choice = await askSaveChanges('', {
          text: why === null ? msg('The review process has changes that are not saved.') : msg('The review process has changes that cannot be saved as they stand: {reason}', { reason: why }),
          save: why === null ? msg('Save changes') : null,
          discard: msg('Discard'),
          cancel: msg('Stay'),
        });
        if (choice !== 'save') return choice === 'discard';
        return new Promise<boolean>((resolve) => {
          saving.current = resolve;
          latest.current.save();
        });
      },
    });
  }, [changed]);
  return null;
}
