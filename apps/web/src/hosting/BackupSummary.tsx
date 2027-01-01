// The lines about backups on the hosting screens: the warning until they are set up and whenever
// something is wrong, and Back up now.
import { msg } from '@nb/i18n';
import type { DesktopHostBridge, DesktopHostState } from '../desktop/host';
import type { BackupPanel } from './BackupDialog';
import { ErrorLine, useBackups, useRequest, whenText } from './backupParts';
import { problems, progressText } from './backupText';

interface Props {
  bridge: DesktopHostBridge;
  state: DesktopHostState;
  onOpen: (panel: BackupPanel) => void;
}

export function BackupSummary({ bridge, state, onOpen }: Props) {
  const [status, refresh] = useBackups(bridge);
  const { busy, error, run } = useRequest();
  if (!status) return null;
  const worst = problems(status)[0];
  const running = state.phase === 'running' || state.phase === 'backing-up';
  return (
    <div className="host-backups">
      {status.folder && <p>{status.lastSuccess ? msg('Last backup: {time}', { time: whenText(status.lastSuccess) }) : msg('No backup has been made yet.')}</p>}
      {worst && <p className="host-warning">{worst.text}</p>}
      {status.running && <p role="status">{progressText(status.progress)}</p>}
      <ErrorLine code={error} />
      <div className="host-row">
        <button type="button" className="btn small" onClick={() => onOpen({ at: status.folder ? 'home' : 'folder' })}>
          {status.folder ? msg('Backups…') : msg('Set up backups…')}
        </button>
        {status.folder && running && (
          <button type="button" className="btn small" aria-disabled={busy || status.running} onClick={() => !busy && !status.running && void run(() => bridge.backUpNow()).then(refresh)}>
            {msg('Back up now')}
          </button>
        )}
      </div>
    </div>
  );
}
