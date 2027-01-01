import { msg } from '@nb/i18n';

/** Why something already released to another side cannot be changed (`edit`) or deleted (`delete`). */
export const releaseHoldMessage = (hold: 'edit' | 'delete'): string =>
  hold === 'edit'
    ? msg('Already sent to another side, and this project does not allow it to be changed.')
    : msg('Already sent to another side, so it cannot be deleted.');
