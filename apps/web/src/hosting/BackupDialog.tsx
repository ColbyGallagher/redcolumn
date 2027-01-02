// The backup screens of the hosting window (plan 6.3, 7.2, 7.3): one at a time, under the same heading
// and focus rules as the hosting screens.
import './hosting.css';
import { msg } from '@nb/i18n';
import { useEffect, useRef, useState } from 'react';
import type { DesktopBackupStatus, DesktopHostBridge, DesktopHostState } from '../desktop/host';
import { SetAside } from './AsideScreens';
import { BackupCheck, LeftOutFiles, UnknownBackups } from './BackupFix';
import { BackupFolder, type FolderStart } from './BackupFolder';
import { ErrorLine, folderText, useBackups, useRequest, whenText } from './backupParts';
import { nextBackup, problems, progressText, type WayOut } from './backupText';
import { Restore, Unfinished } from './RestoreScreens';

export type BackupPanel =
  | { at: 'home' | 'check' | 'files' | 'unknown' | 'restore' | 'unfinished' | 'aside' }
  | ({ at: 'folder' } & FolderStart);

function panelTitle(panel: BackupPanel): string {
  switch (panel.at) {
    case 'home':
      return msg('Backups');
    case 'folder':
      return panel.key ? msg('Recovery key') : msg('Set up backups');
    case 'check':
      return msg('Check backups');
    case 'files':
      return msg('Files left out of backups');
    case 'unknown':
      return msg('Backups that changed by themselves');
    case 'restore':
      return msg('Restore from a backup');
    case 'unfinished':
      return msg('Unfinished restore');
    case 'aside':
      return msg('Workspaces set aside');
  }
}

interface Props {
  bridge: DesktopHostBridge;
  state: DesktopHostState | null;
  panel: BackupPanel;
  onPanel: (panel: BackupPanel) => void;
  /** To the screen this one was opened from. */
  onBack: () => void;
  /** Leaves the backup screens for the hosting ones. */
  onLeave: () => void;
  onClose: () => void;
  /** Microsoft’s terms were agreed to in this window. */
  agreed: boolean;
}

export function BackupDialog({ bridge, state, panel, onPanel, onBack, onLeave, onClose, agreed }: Props) {
  const [status, refresh] = useBackups(bridge);
  const heading = useRef<HTMLHeadingElement>(null);
  const dialog = useRef<HTMLDivElement>(null);

  useEffect(() => {
    heading.current?.focus();
  }, [panel.at]);
  // A button that was pressed and is now gone or disabled leaves the focus on the page.
  useEffect(() => {
    const at = document.activeElement;
    if (!dialog.current?.contains(at) || at?.matches(':disabled')) heading.current?.focus();
  });

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        ref={dialog}
        className="modal host-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="host-title"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onClose();
        }}
      >
        <h3 id="host-title" ref={heading} tabIndex={-1}>
          {panelTitle(panel)}
        </h3>
        {!status && <p role="status">{msg('Loading…')}</p>}
        {status && panel.at === 'home' && <Home bridge={bridge} state={state} status={status} refresh={refresh} onPanel={onPanel} onLeave={onLeave} onClose={onClose} />}
        {status && panel.at === 'folder' && <BackupFolder bridge={bridge} status={status} refresh={refresh} start={panel} onDone={onBack} />}
        {status && panel.at === 'check' && <BackupCheck bridge={bridge} status={status} refresh={refresh} onBack={onBack} />}
        {status && panel.at === 'files' && <LeftOutFiles bridge={bridge} status={status} refresh={refresh} onBack={onBack} />}
        {status && panel.at === 'unknown' && <UnknownBackups bridge={bridge} status={status} refresh={refresh} onBack={onBack} />}
        {status && panel.at === 'restore' && <Restore bridge={bridge} status={status} refresh={refresh} agreed={agreed} restoring={state?.busy === 'restore'} onBack={state?.phase === 'not-set-up' ? onLeave : onBack} onLeave={onLeave} />}
        {status && panel.at === 'unfinished' && <Unfinished bridge={bridge} status={status} refresh={refresh} onBack={onBack} />}
        {status && panel.at === 'aside' && <SetAside bridge={bridge} onBack={onBack} />}
      </div>
    </div>
  );
}

interface HomeProps {
  bridge: DesktopHostBridge;
  state: DesktopHostState | null;
  status: DesktopBackupStatus;
  refresh: () => Promise<unknown>;
  onPanel: (panel: BackupPanel) => void;
  onLeave: () => void;
  onClose: () => void;
}

function nextText(status: DesktopBackupStatus, running: boolean): string {
  if (!running) return msg('The next backup is made when hosting is running.');
  const next = nextBackup(status.time, status.lastSuccess, new Date());
  return next === 'due' ? msg('A backup is due and will be made shortly.') : msg('Next backup: {time}', { time: whenText(next) });
}

function Home({ bridge, state, status, refresh, onPanel, onLeave, onClose }: HomeProps) {
  const { busy, error, run } = useRequest();
  const running = state?.phase === 'running' || state?.phase === 'backing-up';
  const found = problems(status);
  const [aside, setAside] = useState(false);
  useEffect(() => {
    void bridge.setAsideWorkspaces().then((answer) => setAside(answer.ok && answer.workspaces.length > 0), () => {});
  }, [bridge]);
  const backUp = () => void run(() => bridge.backUpNow()).then(refresh);

  const button = (way: WayOut, id: string) => {
    const make = (label: string, onClick: () => void) => (
      <button type="button" className="btn small" disabled={busy || status.running} onClick={onClick}>
        {label}
      </button>
    );
    // An update is waiting: once its cause is put right, hosting tries it again.
    if (id === 'update')
      return (
        <span className="host-row">
          {way === 'choose_folder' && make(msg('Choose folder…'), () => onPanel({ at: 'folder' }))}
          {way === 'files' && make(msg('See which files'), () => onPanel({ at: 'files' }))}
          {make(msg('Try again'), () => void bridge.retry().then(refresh, () => null))}
        </span>
      );
    // Before there is a folder, the button below does it.
    if (id === 'no_folder') return null;
    switch (way) {
      case 'choose_folder':
        return make(msg('Choose folder…'), () => onPanel({ at: 'folder' }));
      case 'replace_record':
        return make(msg('Choose folder…'), () => onPanel({ at: 'folder', replaceRecord: true }));
      case 'back_up':
      case 'again':
        return running && make(msg('Back up now'), backUp);
      case 'check':
        return make(msg('Check backups'), () => onPanel({ at: 'check' }));
      case 'files':
        return make(msg('See which files'), () => onPanel({ at: 'files' }));
      case 'unknown':
        return make(msg('See which backups'), () => onPanel({ at: 'unknown' }));
      case 'finish_restore':
        return make(msg('Finish the restore'), () => onPanel({ at: 'unfinished' }));
      case 'show_key':
        return status.recoveryKey === 'unconfirmed' && make(msg('Show the recovery key'), () => onPanel({ at: 'folder', key: true }));
      default:
        return null;
    }
  };

  return (
    <>
      {status.folder && (
        <ul className="host-facts">
          <li>{msg('Backups go to: {folder}', { folder: folderText(status.folder) })}</li>
          <li>{status.lastSuccess ? msg('Last backup: {time}', { time: whenText(status.lastSuccess) }) : msg('No backup has been made yet.')}</li>
          <li>{nextText(status, running)}</li>
        </ul>
      )}
      {status.running && (
        <>
          <p role="status">{progressText(status.progress)}</p>
          <progress className="host-progress" aria-label={msg('Backup')} {...(status.progress?.total ? { max: status.progress.total, value: status.progress.done ?? 0 } : {})} />
        </>
      )}
      {found.length > 0 && (
        <ul className="host-problems" aria-label={msg('Needs your attention')}>
          {found.map((problem) => (
            <li key={problem.id} className="host-warning">
              <span>{problem.text}</span>
              {button(problem.way, problem.id)}
            </li>
          ))}
        </ul>
      )}
      <ErrorLine code={error} />
      {status.folder && (
        <>
          <div className="host-row">
            <button type="button" className="btn primary" disabled={!running || busy || status.running} onClick={backUp}>
              {msg('Back up now')}
            </button>
            <button type="button" className="btn" disabled={busy || status.running} onClick={() => onPanel({ at: 'check' })}>
              {msg('Check backups')}
            </button>
            <button type="button" className="btn" disabled={busy || status.running} onClick={() => onPanel({ at: 'folder' })}>
              {msg('Change folder…')}
            </button>
          </div>
          {!running && <p className="host-hint">{msg('Backups are made only while hosting is running.')}</p>}
          {status.recoveryKey === 'confirmed' && (
            <p className="host-hint">{msg('You have confirmed your recovery key. redcolumn does not show it again. If it is lost, choose the folder again and make a new one.')}</p>
          )}
        </>
      )}
      <div className="host-row">
        <button type="button" className="btn" disabled={busy || status.running} onClick={() => onPanel({ at: 'restore' })}>
          {msg('Restore from a backup…')}
        </button>
        {aside && (
          <button type="button" className="btn" disabled={busy || status.running} onClick={() => onPanel({ at: 'aside' })}>
            {msg('Workspaces set aside…')}
          </button>
        )}
      </div>
      <div className="actions">
        <button type="button" className="btn" onClick={onClose}>
          {msg('Close')}
        </button>
        <button type="button" className="btn" onClick={onLeave}>
          {msg('Back to hosting')}
        </button>
        {!status.folder && (
          <button type="button" className="btn primary" onClick={() => onPanel({ at: 'folder' })}>
            {msg('Choose folder…')}
          </button>
        )}
      </div>
    </>
  );
}
