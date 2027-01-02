// Choosing the backup folder, then the recovery key: shown, kept by the person, and confirmed by typing
// its last group (plan 6.2 step 3, 7.2). The key is on screen only until then.
import { FormField } from '../connect/FormField';
import { msg } from '@nb/i18n';
import { useEffect, useState } from 'react';
import type { DesktopBackupStatus, DesktopFolderLabel, DesktopHostBridge } from '../desktop/host';
import { ErrorLine, folderText, useRequest } from './backupParts';
import { problems } from './backupText';

export interface FolderStart {
  /** The key that has not been confirmed yet is shown, without choosing a folder. */
  key?: boolean;
  /** Replaces the record of the backups that cannot be used. */
  replaceRecord?: boolean;
  /** Part of setting up: it can be put off. */
  setup?: boolean;
}

interface Props {
  bridge: DesktopHostBridge;
  status: DesktopBackupStatus;
  refresh: () => Promise<unknown>;
  start: FolderStart;
  /** Finished, or put off. */
  onDone: () => void;
}

export function BackupFolder({ bridge, status, refresh, start, onDone }: Props) {
  const [step, setStep] = useState<'choose' | 'key' | 'done'>(start.key ? 'key' : 'choose');
  /** The folder held backups already, or a key was confirmed before. */
  const [needsKey, setNeedsKey] = useState(false);
  const [chosen, setChosen] = useState<DesktopFolderLabel | null>(null);
  const [typed, setTyped] = useState('');
  /** Ticked: the backups made with the key that was never confirmed may be lost. */
  const [accepted, setAccepted] = useState(false);
  const { busy, error, setRefusal, run } = useRequest();

  const use = async (choices: { recoveryKey?: string; newRecoveryKey?: boolean; loseKey?: boolean }) => {
    setAccepted(false);
    const done = await run(async () => {
      const answer = await bridge.useBackupFolder({ ...choices, ...(start.replaceRecord && { replaceDamagedState: true }) });
      if (!answer.ok && answer.code === 'recovery_key_needed') setNeedsKey(true);
      return answer;
    });
    const now = await refresh();
    if (done) setStep((now as DesktopBackupStatus).recoveryKey === 'unconfirmed' ? 'key' : 'done');
  };

  const choose = async () => {
    setRefusal(null);
    const label = await bridge.chooseBackupFolder().catch(() => null);
    if (!label) return;
    setChosen(label);
    setNeedsKey(false);
    await use({});
  };

  // The warnings about where the folder is, and nothing else: the rest is on the backup screen.
  const where = problems(status).filter((p) => p.id === 'same_drive' || p.id === 'away');
  const warnings = where.map((p) => (
    <p key={p.id} className="host-warning">
      {p.text}
    </p>
  ));

  if (step === 'key')
    return (
      <RecoveryKey bridge={bridge} refresh={refresh} onConfirmed={() => setStep('done')} onLater={onDone} onFolder={() => setStep('choose')}>
        {status.folder && <p>{msg('Backups go to: {folder}', { folder: folderText(status.folder) })}</p>}
        {warnings}
      </RecoveryKey>
    );

  if (step === 'done')
    return (
      <>
        <p role="status">{msg('Backups are set up. redcolumn makes one every day while it is hosting.')}</p>
        {status.folder && <p>{msg('Backups go to: {folder}', { folder: folderText(status.folder) })}</p>}
        {warnings}
        <div className="actions">
          {where.length > 0 && (
            <button type="button" className="btn" onClick={() => setStep('choose')}>
              {msg('Choose another folder')}
            </button>
          )}
          <button type="button" className="btn primary" onClick={onDone}>
            {msg('Done')}
          </button>
        </div>
      </>
    );

  return (
    <>
      <p>{msg('A backup is a copy of everything hosted here, so that you can get it back if this computer is lost or breaks.')}</p>
      <p>{msg('Choose where to keep the copies: a drive you can unplug, or a folder on the network.')}</p>
      {chosen && <p>{msg('Chosen: {folder}', { folder: folderText(chosen) })}</p>}
      {/* Asking for the key is not a failure: the field below says what to do. */}
      <ErrorLine code={error === 'recovery_key_needed' || error === 'recovery_key_unconfirmed' ? null : error} />
      {error === 'recovery_key_unconfirmed' && (
        <div className="host-choices">
          <p className="host-warning" role="alert">
            {msg('Backups have been made with a recovery key that you have not confirmed, and its only copy is on this computer. With a new key in its place, those backups can never be opened. To keep them, confirm that key first.')}
          </p>
          <label className="host-check">
            <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />
            <span>{msg('Replace the key. I understand that those backups can never be opened.')}</span>
          </label>
          <div className="host-row">
            <button type="button" className="btn" disabled={busy || !accepted} onClick={() => void use({ newRecoveryKey: true, loseKey: true })}>
              {msg('Replace the recovery key')}
            </button>
          </div>
        </div>
      )}
      {needsKey && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void use({ recoveryKey: typed });
          }}
        >
          <FormField
            className="host-field"
            id="backup-key"
            label={msg('Recovery key')}
            autoComplete="off"
            spellCheck={false}
            value={typed}
            onChange={setTyped}
            hint={msg('Type the key you kept. If you do not have it, make a new one: backups already in that folder then need the new key.')}
          />
          <div className="actions">
            <button type="button" className="btn" disabled={busy} onClick={() => void use({ newRecoveryKey: true })}>
              {msg('Make a new recovery key')}
            </button>
            <button type="submit" className="btn primary" disabled={busy || !typed.trim()}>
              {msg('Use this key')}
            </button>
          </div>
        </form>
      )}
      {busy && <p role="status">{msg('Setting up the folder…')}</p>}
      <div className="actions">
        <button type="button" className="btn" onClick={onDone}>
          {start.setup ? msg('Later') : msg('Back')}
        </button>
        <button type="button" className={needsKey ? 'btn' : 'btn primary'} disabled={busy} onClick={() => void choose()}>
          {msg('Choose folder…')}
        </button>
      </div>
    </>
  );
}

interface KeyProps {
  bridge: DesktopHostBridge;
  refresh: () => Promise<unknown>;
  onConfirmed: () => void;
  onLater: () => void;
  onFolder: () => void;
  children: React.ReactNode;
}

function RecoveryKey({ bridge, refresh, onConfirmed, onLater, onFolder, children }: KeyProps) {
  const [key, setKey] = useState<string | null>(null);
  const [group, setGroup] = useState('');
  const [said, setSaid] = useState('');
  const { busy, error, setRefusal, run } = useRequest();

  useEffect(() => {
    void run(() => bridge.recoveryKey()).then((answer) => answer && setKey(answer.key));
  }, [bridge, run]);

  const copy = () =>
    void navigator.clipboard.writeText(key!).then(
      () => setSaid(msg('Copied.')),
      () => setSaid(msg('It could not be copied. Select it and copy it yourself.')),
    );

  const save = async () => {
    setSaid('');
    const answer = await run(() => bridge.saveRecoveryKey());
    if (answer?.saved) setSaid(msg('Saved.'));
  };

  const confirm = async () => {
    setRefusal(null);
    if (await run(() => bridge.confirmRecoveryKey(group))) {
      await refresh();
      onConfirmed();
    }
  };

  return (
    <>
      {children}
      <p>{msg('This is your recovery key. You need it to restore your backups on another computer.')}</p>
      <p className="host-warning">{msg('Keep it somewhere safe, away from the backups. Nobody can recover it for you, and without it the backups cannot be opened.')}</p>
      {key && <p className="host-key">{key}</p>}
      <div className="host-row">
        <button type="button" className="btn" disabled={!key} onClick={copy}>
          {msg('Copy')}
        </button>
        <button type="button" className="btn" disabled={!key || busy} onClick={() => void save()}>
          {msg('Save as a text file…')}
        </button>
        <span role="status">{said}</span>
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void confirm();
        }}
      >
        <FormField className="host-field" id="backup-group" label={msg('To show that you have kept it, type its last group')} autoComplete="off" spellCheck={false} value={group} onChange={setGroup} />
        <ErrorLine code={error} />
        <div className="actions">
          <button type="button" className="btn" onClick={onLater}>
            {msg('Later')}
          </button>
          <button type="button" className="btn" onClick={onFolder}>
            {msg('Choose another folder')}
          </button>
          <button type="submit" className="btn primary" disabled={busy || !group.trim()}>
            {msg('Confirm')}
          </button>
        </div>
      </form>
    </>
  );
}
