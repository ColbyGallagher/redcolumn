// "Stop hosting on this computer…": keep the data or delete it all, and what either leaves behind.
import { msg } from '@nb/i18n';
import { useEffect, useState } from 'react';
import type { DesktopHostBridge, DesktopHostRemovalInfo, DesktopHostState } from '../desktop/host';
import { whenText } from './backupParts';
import { forgetOwnServer, settleOwnServer } from './ownEntry';
import { firewallText, loseKeyLabel, sameComputerName } from './removeText';
import { setOnlyThisComputer } from './onlyThisComputer';
import { refusalText } from './SetupScreens';

interface Props {
  bridge: DesktopHostBridge;
  /** Other people connected now. */
  people: number;
  onCancel: () => void;
  onRemoved: (state: DesktopHostState, data: 'keep' | 'delete') => void;
  /** To the screen that shows the recovery key and has it confirmed, and back. */
  onShowKey: () => void;
  /** While it runs the window stays, so that what it answers is seen. */
  onBusy: (busy: boolean) => void;
}

export function Remove({ bridge, people, onCancel, onRemoved, onShowKey, onBusy }: Props) {
  const [info, setInfo] = useState<DesktopHostRemovalInfo | null>(null);
  const [data, setData] = useState<'keep' | 'delete'>('keep');
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [lose, setLose] = useState(false);

  useEffect(() => {
    void bridge.removalInfo().then(setInfo, () => setError(refusalText('unexpected')));
  }, [bridge]);

  const named = !!info?.name && sameComputerName(typed, info.name);
  const atRisk = info?.key === 'unconfirmed' || !!info?.asideKey;
  const ready = !!info && (data === 'keep' || (named && (!atRisk || lose)));

  const remove = async () => {
    if (!info || !ready || busy) return;
    setBusy(true);
    onBusy(true);
    setError('');
    try {
      // While the server still runs, so that unsent work can reach it.
      if (info.server && !(await settleOwnServer(info.server))) return;
      const answer = await bridge.removeHosting(data === 'keep' ? { data } : { data, name: typed, ...(atRisk && lose && { loseKey: true as const }) });
      if (answer.refused) return setError(refusalText(answer.refused));
      setOnlyThisComputer(false);
      if (info.server) await forgetOwnServer(info.server).catch((err: unknown) => console.warn('Could not remove the server from the list:', err));
      onRemoved(answer, data);
    } catch {
      setError(refusalText('unexpected'));
    } finally {
      onBusy(false);
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void remove();
      }}
    >
      {people > 0 && (
        <p className="host-warning">
          {msg('{count, plural, one {# other person is connected and will be disconnected.} other {# other people are connected and will be disconnected.}}', { count: people })}
        </p>
      )}
      <fieldset className="host-choices" disabled={busy}>
        <legend>{msg('What happens to what is hosted here?')}</legend>
        <label className="host-check">
          <input type="radio" name="host-remove" checked={data === 'keep'} onChange={() => setData('keep')} />
          <span>{msg('Keep the data')}</span>
        </label>
        <p className="host-hint">{msg('Hosting is turned off. The data stays on this computer, and you can host it again from the first screen. Only this computer can use it then, until you let others connect again.')}</p>
        <label className="host-check">
          <input type="radio" name="host-remove" checked={data === 'delete'} onChange={() => setData('delete')} />
          <span>{msg('Delete everything')}</span>
        </label>
        <p className="host-hint">{msg('Deletes the hosted projects and files, anything set aside, and the database program. It cannot be got back.')}</p>
      </fieldset>
      {data === 'delete' && info && (
        <>
          {info.folderAway && info.lastBackup ? (
            <p className="host-warning">{msg('The backup folder cannot be reached now, so the backups there cannot be checked. The last one redcolumn made was on {when}.', { when: whenText(info.lastBackup) })}</p>
          ) : (
            <p className={info.lastBackup ? undefined : 'host-warning'}>
              {info.lastBackup ? msg('Last backup: {when}', { when: whenText(info.lastBackup) }) : msg('There is no backup. What is deleted is gone for good.')}
            </p>
          )}
          <p>{msg('Backups in the folder you chose are never deleted.')}</p>
          {info.key === 'unconfirmed' && (
            <>
              <p className="host-warning">{msg('You have not confirmed your recovery key. Its only copy is on this computer: if you delete it, the backups could never be opened again.')}</p>
              <button type="button" className="btn small" disabled={busy} onClick={onShowKey}>
                {msg('Show the recovery key')}
              </button>
            </>
          )}
          {info.asideKey && <p className="host-warning">{msg('A workspace set aside holds the only copy of the recovery key for its backups. To keep those backups, put it back first and confirm the key.')}</p>}
          {atRisk && (
            <label className="host-check">
              <input type="checkbox" checked={lose} disabled={busy} onChange={(e) => setLose(e.target.checked)} />
              <span>{loseKeyLabel()}</span>
            </label>
          )}
          {info.name && (
            <label className="host-field">
              <span>{msg('To delete everything, type this computer’s name: {name}', { name: info.name })}</span>
              <input type="text" value={typed} disabled={busy} autoComplete="off" spellCheck={false} onChange={(e) => setTyped(e.target.value)} />
            </label>
          )}
        </>
      )}
      <p className="host-hint">{firewallText()}</p>
      {error && (
        <p className="host-error" role="alert">
          {error}
        </p>
      )}
      {busy && <p role="status">{msg('Removing hosting…')}</p>}
      <div className="actions">
        <button type="button" className="btn" autoFocus disabled={busy} onClick={onCancel}>
          {msg('Cancel')}
        </button>
        <button type="submit" className="btn primary" disabled={!ready || busy}>
          {data === 'keep' ? msg('Stop hosting here') : msg('Delete everything')}
        </button>
      </div>
    </form>
  );
}
