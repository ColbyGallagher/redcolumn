import { formattingLocale, msg } from '@nb/i18n';
import '../connect/connect.css';
import { Retry } from '../connect/Retry';
import type { ServerWorkspace } from './serverWorkspace';
import { tryServer } from './tryServer';
import { useServerWorkspace } from './useServerWorkspace';
import { useServerName, useUnreachableText } from './useUnreachableText';
import './review.css';

/** Says the server cannot be reached and what is shown is the copy this device kept, from when. */
export function OfflineNotice({ workspace }: { workspace: ServerWorkspace }) {
  const { offline } = useServerWorkspace(workspace);
  const unreachable = useUnreachableText(workspace);
  const server = useServerName(workspace);
  if (!offline) return null;
  const when = new Intl.DateTimeFormat(formattingLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(offline.since));
  return (
    <div className="server-offline" role="status" data-testid="offline-notice">
      <span>
        {msg('Offline. Showing the copy saved on this device on {when}. It may be out of date, and changes to projects wait until the server can be reached.', { when })}{' '}
        {unreachable}
      </span>
      <Retry attemptKey={workspace.storageKey} server={server} label={msg('Reconnect')} className="btn small" work={() => tryServer(workspace, 'reconnect')} />
    </div>
  );
}
