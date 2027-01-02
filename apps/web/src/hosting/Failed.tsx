import { msg } from '@nb/i18n';
import { useEffect, useState } from 'react';
import type { DesktopHostRemovalInfo, DesktopHostState } from '../desktop/host';
import type { BackupPanel } from './BackupDialog';
import { codeSaying, type WayOut } from './backupText';
import { failureReason } from './failures';
import { leftText } from './removeText';

/** The backup screen where what stopped an update is put right, and its button. `null`: none of them. */
function fixFor(way: WayOut): { panel: BackupPanel; label: string } | null {
  switch (way) {
    case 'choose_folder':
    // Away or full: another folder is the other way on.
    case 'back_up':
      return { panel: { at: 'folder' }, label: msg('Choose a backup folder…') };
    case 'replace_record':
      return { panel: { at: 'folder', replaceRecord: true }, label: msg('Choose a backup folder…') };
    case 'files':
      return { panel: { at: 'files' }, label: msg('See which files') };
    default:
      return null;
  }
}

export function Failed({ failure, updateRefused, onPanel, busy, onRetry, onOpenLogs, onBackups, onClose, removalInfo }: { failure: NonNullable<DesktopHostState['failure']>; updateRefused?: string; onPanel: (panel: BackupPanel) => void; busy: boolean; onRetry: () => void; onOpenLogs: () => void; onBackups: () => void; onClose: () => void; removalInfo: () => Promise<DesktopHostRemovalInfo> }) {
  const removing = failure.code === 'removal_unfinished';
  const why = updateRefused ? codeSaying(updateRefused) : null;
  const fix = why && fixFor(why.way);
  const [left, setLeft] = useState<DesktopHostRemovalInfo['left']>([]);
  // Looked at again after each try.
  useEffect(() => {
    if (removing && !busy) void removalInfo().then((info) => setLeft(info.left), () => {});
  }, [removing, busy, removalInfo]);
  return (
    <>
      <p className="host-error" role="alert">
        {why ? msg('This version of redcolumn has to update your data, and it could not back it up first, so nothing has been changed.') : failureReason(failure.code)}
      </p>
      {why && <p>{why.text}</p>}
      {removing && left.length > 0 && (
        <>
          <p>{msg('Still on this computer:')}</p>
          <ul className="host-facts">
            {left.map((kind) => (
              <li key={kind}>{leftText(kind)}</li>
            ))}
          </ul>
        </>
      )}
      <details className="host-details">
        <summary>{msg('Details')}</summary>
        <p>{msg('Code for support: {code}', { code: failure.code })}</p>
      </details>
      <div className="actions">
        <button type="button" className="btn" onClick={onClose}>
          {msg('Close')}
        </button>
        <button type="button" className="btn" onClick={onOpenLogs}>
          {msg('Open logs')}
        </button>
        {!removing && !fix && (
          <button type="button" className="btn" onClick={onBackups}>
            {msg('Backups…')}
          </button>
        )}
        {fix && (
          <button type="button" className="btn" onClick={() => onPanel(fix.panel)}>
            {fix.label}
          </button>
        )}
        {failure.canRetry && (
          <button type="button" className="btn primary" disabled={busy} onClick={onRetry}>
            {msg('Try again')}
          </button>
        )}
      </div>
    </>
  );
}
