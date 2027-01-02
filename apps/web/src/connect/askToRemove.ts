import { msg } from '@nb/i18n';
import { askConfirm } from '../components/AskText';

/** Asks before a server is taken out of the list: its sign-in goes with it. */
export function askToRemove(server: string): Promise<boolean> {
  return askConfirm(
    msg('Remove server'),
    msg('Remove {server} from this computer? To use it again you may need to sign in again, or ask for a new invite.', { server }),
    msg('Remove'),
  );
}
